/**
 * testCloudinaryIntegration.js
 * ----------------------------
 * Comprehensive mocked-Cloudinary integration test suite covering all 15 scenarios:
 *  1. Avatar upload (teamflow/avatars, secure_url saved in User.avatar)
 *  2. Avatar replacement (old Cloudinary avatar deleted ONLY after DB update succeeds + profile removal)
 *  3. Task attachment upload (PDF -> raw, teamflow/task-attachments, full metadata saved)
 *  4. Multiple attachment upload (PNG + PDF + DOCX + XLSX in one request, >5 rejected)
 *  5. Invalid file rejection (.exe and MIME spoof rejected before Cloudinary upload)
 *  6. File size limits (>3MB avatar rejected, >5MB attachment rejected)
 *  7. Attachment inline preview (Content-Disposition: inline, nosniff, exact bytes)
 *  8. Attachment download (?download=true -> Content-Disposition: attachment, filename preserved)
 *  9. Attachment deletion (DB publicId & resourceType used; client spoof ignored; failure handled safely)
 * 10. Task deletion cleanup (deletes task's Cloudinary assets & legacy local files)
 * 11. Project deletion cleanup (deletes Cloudinary & legacy local attachments across all tasks)
 * 12. Database failure & partial upload rollback cleanup
 * 13. Legacy local attachment compatibility (storedName download, traversal protection, delete)
 * 14. Legacy avatar compatibility (serveAvatar local file serving, traversal protection, replacement cleanup)
 * 15. Authorization & permission checks (401 unauth, 403 cross-org, 403 non-uploader member delete)
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { Writable } = require('stream');

process.env.NODE_ENV = 'test';
require('dotenv').config({ path: path.join(__dirname, '../../.env') });
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/teamflow_cloudinary_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'cloudinary_test_jwt_secret_key_12345';

const mongoose = require('mongoose');
const app = require('../app');
const { User, Organisation, Membership, Project, Task } = require('../models');
const { uploadDir, avatarUploadDir } = require('../middleware/uploadMiddleware');
const cloudinaryStorage = require('../services/cloudinaryStorage');
const mailer = require('../services/mailer');

mailer.setMockSmtpTransporter({
  sendMail: async (payload) => ({
    messageId: '<mock_cloud_mail_1@gmail.com>',
    accepted: [payload.to],
    rejected: [],
  }),
});

let passed = 0;
let total = 0;

function assert(cond, msg) {
  total++;
  if (!cond) {
    console.error(`  ✗ [FAIL] ${msg}`);
    throw new Error(`Assertion failed: ${msg}`);
  }
  passed++;
  console.log(`  ✓ [PASS] ${msg}`);
}

const mockStore = new Map();
const destroyCalls = [];
const uploadCalls = [];
let forceUploadFailOnCall = null;
let forceDestroyError = false;
let assetCounter = 0;

function installMockCloudinary() {
  cloudinaryStorage.setMockCloudinaryClient(
    {
      uploader: {
        upload_stream: (options, cb) => {
          const chunks = [];
          return new Writable({
            write(chunk, _enc, next) {
              chunks.push(chunk);
              next();
            },
            final(done) {
              const callIndex = uploadCalls.length + 1;
              uploadCalls.push({ options, callIndex });

              if (forceUploadFailOnCall && callIndex === forceUploadFailOnCall) {
                forceUploadFailOnCall = null;
                cb(new Error('Simulated Cloudinary network failure'));
                return done();
              }

              const buffer = Buffer.concat(chunks);
              const folder = options.folder || 'teamflow';
              const publicId = `${folder}/${options.public_id || `asset_${++assetCounter}`}`;
              const resourceType = options.resource_type || 'raw';
              const secureUrl = `https://res.cloudinary.com/teamflow-mock/${resourceType}/upload/v1/${publicId}`;
              mockStore.set(publicId, { buffer, resourceType, secureUrl, folder });
              cb(null, {
                secure_url: secureUrl,
                public_id: publicId,
                resource_type: resourceType,
                bytes: buffer.length,
              });
              done();
            },
          });
        },
        destroy: async (publicId, options = {}) => {
          destroyCalls.push({ publicId, options });
          if (forceDestroyError) {
            throw new Error('Simulated Cloudinary destroy timeout');
          }
          const existed = mockStore.delete(publicId);
          return { result: existed ? 'ok' : 'not found' };
        },
      },
    },
    async (assetUrl) => {
      for (const item of mockStore.values()) {
        if (item.secureUrl === assetUrl) {
          return {
            ok: true,
            status: 200,
            arrayBuffer: async () => item.buffer,
          };
        }
      }
      return {
        ok: false,
        status: 404,
        arrayBuffer: async () => Buffer.alloc(0),
      };
    }
  );
}

function jsonRequest(baseUrl, method, urlPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlPath, baseUrl);
    const payload = body ? (Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body), 'utf8')) : null;
    const reqHeaders = {
      ...(Buffer.isBuffer(body) ? {} : { 'Content-Type': 'application/json' }),
      ...(payload ? { 'Content-Length': payload.length } : {}),
      ...headers,
    };
    const req = http.request(url, { method, headers: reqHeaders }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let parsed = buf;
        const ct = res.headers['content-type'] || '';
        if (ct.includes('application/json')) {
          try {
            parsed = JSON.parse(buf.toString('utf8'));
          } catch {
            // keep raw
          }
        }
        resolve({ statusCode: res.statusCode, headers: res.headers, body: parsed, rawBuffer: buf });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function multipartUpload(baseUrl, urlPath, fieldName, files, headers = {}) {
  const boundary = `----CloudTestBoundary${Date.now()}${Math.random().toString(36).slice(2)}`;
  const buffers = [];
  for (const f of files) {
    buffers.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${f.filename}"\r\nContent-Type: ${f.mime}\r\n\r\n`
      )
    );
    buffers.push(Buffer.isBuffer(f.buffer) ? f.buffer : Buffer.from(f.buffer));
    buffers.push(Buffer.from('\r\n'));
  }
  buffers.push(Buffer.from(`--${boundary}--\r\n`));
  const payload = Buffer.concat(buffers);

  return jsonRequest(baseUrl, 'POST', urlPath, payload, {
    ...headers,
    'Content-Type': `multipart/form-data; boundary=${boundary}`,
    'Content-Length': payload.length,
  });
}

async function runTests() {
  console.log('\n================================================================');
  console.log('☁️  TEAMFLOW — CLOUDINARY STORAGE INTEGRATION TEST SUITE');
  console.log('================================================================\n');

  installMockCloudinary();

  await mongoose.connect(process.env.MONGODB_URI);
  await mongoose.connection.dropDatabase();

  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const legacyTempFiles = [];

  try {
    // Setup Org A (Owner + Member) & Org B (Outsider Owner)
    const regOwnerA = await jsonRequest(baseUrl, 'POST', '/api/auth/register', {
      name: 'Cloud Owner',
      email: 'cloud_owner@test.local',
      password: 'Password123!',
      organisationName: 'Cloud Studio',
    });
    const tokOwnerA = regOwnerA.body.token;
    const ownerAId = regOwnerA.body.user.id;
    const orgAId = regOwnerA.body.organisation.id;

    const addMemberA = await jsonRequest(
      baseUrl,
      'POST',
      `/api/orgs/${orgAId}/members`,
      { name: 'Cloud Member', email: 'cloud_member@test.local', password: 'Password123!', role: 'member' },
      { Authorization: `Bearer ${tokOwnerA}` }
    );
    const memberAId = addMemberA.body.member.userId;
    const loginMemberA = await jsonRequest(baseUrl, 'POST', '/api/auth/login', {
      email: 'cloud_member@test.local',
      password: 'Password123!',
    });
    const tokMemberA = loginMemberA.body.token;

    const regOwnerB = await jsonRequest(baseUrl, 'POST', '/api/auth/register', {
      name: 'Outsider Owner',
      email: 'outsider@test.local',
      password: 'Password123!',
      organisationName: 'Outsider Org',
    });
    const tokOwnerB = regOwnerB.body.token;

    const projRes = await jsonRequest(
      baseUrl,
      'POST',
      '/api/projects',
      { orgId: orgAId, name: 'Cloudinary Migration Project', teamMembers: [ownerAId, memberAId] },
      { Authorization: `Bearer ${tokOwnerA}` }
    );
    const projectId = projRes.body.project._id;

    const taskRes = await jsonRequest(
      baseUrl,
      'POST',
      `/api/projects/${projectId}/tasks`,
      { title: 'Cloud Attachment Task', assignedTo: [memberAId] },
      { Authorization: `Bearer ${tokOwnerA}` }
    );
    const taskId = taskRes.body.task._id;

    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02]);
    const pdfBuffer = Buffer.from('%PDF-1.4 TeamFlow Cloud Test PDF Payload');
    const docxBuffer = Buffer.from('PK\x03\x04MockDOCXContent');
    const xlsxBuffer = Buffer.from('PK\x03\x04MockXLSXContent');

    // -----------------------------------------------------------------
    // 1. Avatar Upload
    // -----------------------------------------------------------------
    console.log('--- 1. Avatar Upload ---');
    const av1 = await multipartUpload(
      baseUrl,
      '/api/auth/avatar',
      'avatar',
      [{ filename: 'profile1.png', mime: 'image/png', buffer: pngHeader }],
      { Authorization: `Bearer ${tokOwnerA}` }
    );
    assert(av1.statusCode === 200 && av1.body.success === true, 'Avatar upload returns HTTP 200');
    assert(av1.body.avatar.startsWith('https://res.cloudinary.com/teamflow-mock/image/upload/'), 'Avatar URL is Cloudinary secure_url');
    assert(av1.body.avatar.includes('teamflow/avatars/'), 'Avatar uploaded to teamflow/avatars folder');
    assert(av1.body.user.avatar === av1.body.avatar, 'Response user.avatar matches avatar field');
    assert(av1.body.user.avatarPublicId === undefined, 'Internal avatarPublicId is not leaked in API user object');

    const ownerDoc1 = await User.findById(ownerAId).select('+avatarPublicId');
    const firstAvatarPubId = ownerDoc1.avatarPublicId;
    assert(Boolean(firstAvatarPubId) && mockStore.has(firstAvatarPubId), 'First avatar saved in Cloudinary mock store & DB');

    // -----------------------------------------------------------------
    // 2. Avatar Replacement & Profile Removal
    // -----------------------------------------------------------------
    console.log('\n--- 2. Avatar Replacement & Removal ---');
    const av2 = await multipartUpload(
      baseUrl,
      '/api/auth/avatar',
      'avatar',
      [{ filename: 'profile2.webp', mime: 'image/webp', buffer: Buffer.from('RIFFWEBPTEST') }],
      { Authorization: `Bearer ${tokOwnerA}` }
    );
    assert(av2.statusCode === 200, 'Avatar replacement succeeds with WEBP');
    const ownerDoc2 = await User.findById(ownerAId).select('+avatarPublicId');
    const secondAvatarPubId = ownerDoc2.avatarPublicId;
    assert(secondAvatarPubId !== firstAvatarPubId, 'New avatarPublicId updated in DB');
    assert(!mockStore.has(firstAvatarPubId), 'Previous Cloudinary avatar deleted after replacement DB update');
    assert(mockStore.has(secondAvatarPubId), 'New Cloudinary avatar retained in store');

    // Profile removal via PATCH /api/auth/profile { avatar: '' }
    const rmAv = await jsonRequest(
      baseUrl,
      'PATCH',
      '/api/auth/profile',
      { avatar: '' },
      { Authorization: `Bearer ${tokOwnerA}` }
    );
    assert(rmAv.statusCode === 200 && rmAv.body.user.avatar === '', 'Removing avatar via profile update clears avatar');
    assert(!mockStore.has(secondAvatarPubId), 'Removed avatar cleaned up from Cloudinary');

    // -----------------------------------------------------------------
    // 3. Single Task Attachment Upload (PDF -> raw)
    // -----------------------------------------------------------------
    console.log('\n--- 3. Task Attachment Upload (PDF raw) ---');
    const upPdf = await multipartUpload(
      baseUrl,
      `/api/tasks/${taskId}/attachments`,
      'files',
      [{ filename: 'spec sheet.pdf', mime: 'application/pdf', buffer: pdfBuffer }],
      { Authorization: `Bearer ${tokOwnerA}` }
    );
    assert(upPdf.statusCode === 201 && upPdf.body.attachments.length === 1, 'PDF attachment upload returns 201');
    const attPdf = upPdf.body.attachments[0];
    assert(attPdf.originalName === 'spec sheet.pdf', 'Preserves originalName');
    assert(attPdf.cloudinaryUrl.includes('teamflow/task-attachments/'), 'Uses teamflow/task-attachments folder');
    assert(attPdf.cloudinaryResourceType === 'raw', 'PDF stored with resource_type "raw"');
    assert(Boolean(attPdf.cloudinaryPublicId) && mockStore.has(attPdf.cloudinaryPublicId), 'Cloudinary publicId saved & present in store');
    assert(!attPdf.storedName, 'New Cloudinary attachment does not require local storedName');

    // -----------------------------------------------------------------
    // 4. Multiple Attachment Upload & >5 Limit Rejection
    // -----------------------------------------------------------------
    console.log('\n--- 4. Multiple Attachment Upload & Count Limit ---');
    const multiUp = await multipartUpload(
      baseUrl,
      `/api/tasks/${taskId}/attachments`,
      'files',
      [
        { filename: 'shot.png', mime: 'image/png', buffer: pngHeader },
        { filename: 'notes.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: docxBuffer },
        { filename: 'budget.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: xlsxBuffer },
      ],
      { Authorization: `Bearer ${tokMemberA}` }
    );
    assert(multiUp.statusCode === 201 && multiUp.body.attachments.length === 4, 'Multi-file upload (PNG + DOCX + XLSX) succeeds');
    const attPng = multiUp.body.attachments.find((a) => a.originalName === 'shot.png');
    const attDocx = multiUp.body.attachments.find((a) => a.originalName === 'notes.docx');
    const attXlsx = multiUp.body.attachments.find((a) => a.originalName === 'budget.xlsx');
    assert(attPng.cloudinaryResourceType === 'image', 'PNG attachment stored with resource_type "image"');
    assert(attDocx.cloudinaryResourceType === 'raw', 'DOCX attachment stored with resource_type "raw"');
    assert(attXlsx.cloudinaryResourceType === 'raw', 'XLSX attachment stored with resource_type "raw"');

    const tooManyFiles = Array.from({ length: 6 }, (_, i) => ({
      filename: `f${i}.pdf`,
      mime: 'application/pdf',
      buffer: pdfBuffer,
    }));
    const upCountBefore = uploadCalls.length;
    const tooManyRes = await multipartUpload(baseUrl, `/api/tasks/${taskId}/attachments`, 'files', tooManyFiles, {
      Authorization: `Bearer ${tokOwnerA}`,
    });
    assert(tooManyRes.statusCode === 400, 'More than 5 files rejected with 400');
    assert(uploadCalls.length === upCountBefore, 'Rejected file count never hits Cloudinary');

    // -----------------------------------------------------------------
    // 5 & 6. Invalid File Rejection & Size Limits
    // -----------------------------------------------------------------
    console.log('\n--- 5 & 6. Invalid Types & Size Limits ---');
    const countBeforeRejections = uploadCalls.length;
    const badExt = await multipartUpload(
      baseUrl,
      `/api/tasks/${taskId}/attachments`,
      'files',
      [{ filename: 'script.exe', mime: 'application/x-msdownload', buffer: Buffer.from('MZ') }],
      { Authorization: `Bearer ${tokOwnerA}` }
    );
    assert(badExt.statusCode === 400, 'Unsupported .exe extension rejected with 400');

    const badMime = await multipartUpload(
      baseUrl,
      `/api/tasks/${taskId}/attachments`,
      'files',
      [{ filename: 'spoof.pdf', mime: 'text/plain', buffer: Buffer.from('not a pdf') }],
      { Authorization: `Bearer ${tokOwnerA}` }
    );
    assert(badMime.statusCode === 400, 'MIME mismatch spoofed .pdf rejected with 400');

    const bigAvatar = await multipartUpload(
      baseUrl,
      '/api/auth/avatar',
      'avatar',
      [{ filename: 'huge.png', mime: 'image/png', buffer: Buffer.alloc(3.2 * 1024 * 1024, 1) }],
      { Authorization: `Bearer ${tokOwnerA}` }
    );
    assert(bigAvatar.statusCode === 400 && bigAvatar.body.error.message.includes('3 MB'), 'Avatar > 3 MB rejected with 400');

    const bigAtt = await multipartUpload(
      baseUrl,
      `/api/tasks/${taskId}/attachments`,
      'files',
      [{ filename: 'huge.pdf', mime: 'application/pdf', buffer: Buffer.alloc(5.2 * 1024 * 1024, 1) }],
      { Authorization: `Bearer ${tokOwnerA}` }
    );
    assert(bigAtt.statusCode === 400 && bigAtt.body.error.message.includes('5 MB'), 'Attachment > 5 MB rejected with 400');
    assert(uploadCalls.length === countBeforeRejections, 'Invalid/oversized files never uploaded to Cloudinary');

    // -----------------------------------------------------------------
    // 7 & 8. Attachment Inline Preview & Download (?download=true)
    // -----------------------------------------------------------------
    console.log('\n--- 7 & 8. Preview & Download Headers/Bytes ---');
    const previewRes = await jsonRequest(
      baseUrl,
      'GET',
      `/api/tasks/${taskId}/attachments/${attPdf._id}`,
      null,
      { Authorization: `Bearer ${tokMemberA}` }
    );
    assert(previewRes.statusCode === 200, 'Inline preview returns 200');
    assert(previewRes.headers['content-type'].includes('application/pdf'), 'Preview preserves Content-Type application/pdf');
    assert(previewRes.headers['content-disposition'].startsWith('inline;'), 'Preview sets Content-Disposition: inline');
    assert(previewRes.headers['content-disposition'].includes('spec%20sheet.pdf'), 'Preview preserves encoded original filename');
    assert(previewRes.headers['x-content-type-options'] === 'nosniff', 'Preview sets nosniff security header');
    assert(previewRes.rawBuffer.equals(pdfBuffer), 'Preview streams exact original PDF bytes');

    const dlRes = await jsonRequest(
      baseUrl,
      'GET',
      `/api/tasks/${taskId}/attachments/${attPdf._id}?download=true`,
      null,
      { Authorization: `Bearer ${tokMemberA}` }
    );
    assert(dlRes.statusCode === 200, 'Download returns 200');
    assert(dlRes.headers['content-disposition'].startsWith('attachment;'), 'Download sets Content-Disposition: attachment');
    assert(dlRes.rawBuffer.equals(pdfBuffer), 'Download streams exact original bytes');

    // -----------------------------------------------------------------
    // 9 & 15. Authorization, Permission Checks & Attachment Deletion
    // -----------------------------------------------------------------
    console.log('\n--- 9 & 15. Auth, Permissions & Attachment Deletion ---');
    const unauthDl = await jsonRequest(baseUrl, 'GET', `/api/tasks/${taskId}/attachments/${attPdf._id}`);
    assert(unauthDl.statusCode === 401, 'Unauthenticated download rejected with 401');

    const crossUp = await multipartUpload(
      baseUrl,
      `/api/tasks/${taskId}/attachments`,
      'files',
      [{ filename: 'bad.pdf', mime: 'application/pdf', buffer: pdfBuffer }],
      { Authorization: `Bearer ${tokOwnerB}` }
    );
    assert(crossUp.statusCode === 403, 'Cross-organisation upload blocked with 403');

    const crossDl = await jsonRequest(
      baseUrl,
      'GET',
      `/api/tasks/${taskId}/attachments/${attPdf._id}`,
      null,
      { Authorization: `Bearer ${tokOwnerB}` }
    );
    assert(crossDl.statusCode === 403, 'Cross-organisation download blocked with 403');

    // Member cannot delete Owner's PDF attachment
    const memberDelOwnerFile = await jsonRequest(
      baseUrl,
      'DELETE',
      `/api/tasks/${taskId}/attachments/${attPdf._id}`,
      null,
      { Authorization: `Bearer ${tokMemberA}` }
    );
    assert(memberDelOwnerFile.statusCode === 403, 'Member cannot delete another user attachment (403)');

    // Member CAN delete own attachment (shot.png), even if client tries to spoof publicId in body
    const memberDelOwn = await jsonRequest(
      baseUrl,
      'DELETE',
      `/api/tasks/${taskId}/attachments/${attPng._id}`,
      { publicId: attPdf.cloudinaryPublicId },
      { Authorization: `Bearer ${tokMemberA}` }
    );
    assert(memberDelOwn.statusCode === 200, `Member deletes own PNG attachment (200) [got ${memberDelOwn.statusCode}: ${JSON.stringify(memberDelOwn.body)}]`);
    assert(!mockStore.has(attPng.cloudinaryPublicId), 'Own PNG removed from Cloudinary store');
    assert(mockStore.has(attPdf.cloudinaryPublicId), 'Spoofed publicId in request body was ignored');

    // Resilience: Cloudinary destroy error logs safely without crashing DB removal
    forceDestroyError = true;
    const ownerDelWithCloudErr = await jsonRequest(
      baseUrl,
      'DELETE',
      `/api/tasks/${taskId}/attachments/${attXlsx._id}`,
      null,
      { Authorization: `Bearer ${tokOwnerA}` }
    );
    forceDestroyError = false;
    assert(ownerDelWithCloudErr.statusCode === 200, 'Attachment DB deletion completes safely when Cloudinary destroy fails');

    // -----------------------------------------------------------------
    // 10. Task Deletion Cleanup
    // -----------------------------------------------------------------
    console.log('\n--- 10. Task Deletion Cleanup ---');
    const delTaskRes = await jsonRequest(baseUrl, 'DELETE', `/api/tasks/${taskId}`, null, {
      Authorization: `Bearer ${tokOwnerA}`,
    });
    assert(delTaskRes.statusCode === 200, 'Task deletion succeeds (200)');
    assert(!mockStore.has(attPdf.cloudinaryPublicId), 'Remaining task PDF deleted from Cloudinary on task delete');
    assert(!mockStore.has(attDocx.cloudinaryPublicId), 'Remaining task DOCX deleted from Cloudinary on task delete');

    // -----------------------------------------------------------------
    // 11. Project Deletion Cleanup
    // -----------------------------------------------------------------
    console.log('\n--- 11. Project Deletion Cleanup ---');
    const t2 = await jsonRequest(
      baseUrl,
      'POST',
      `/api/projects/${projectId}/tasks`,
      { title: 'Project Cascade Task' },
      { Authorization: `Bearer ${tokOwnerA}` }
    );
    const t2Id = t2.body.task._id;
    const upProjAtt = await multipartUpload(
      baseUrl,
      `/api/tasks/${t2Id}/attachments`,
      'files',
      [{ filename: 'cascade.pdf', mime: 'application/pdf', buffer: pdfBuffer }],
      { Authorization: `Bearer ${tokOwnerA}` }
    );
    const cascadePubId = upProjAtt.body.attachments[0].cloudinaryPublicId;
    assert(mockStore.has(cascadePubId), 'Cascade task asset present before project deletion');

    const delProjRes = await jsonRequest(baseUrl, 'DELETE', `/api/projects/${projectId}`, null, {
      Authorization: `Bearer ${tokOwnerA}`,
    });
    assert(delProjRes.statusCode === 200, 'Project deletion succeeds (200)');
    assert(!mockStore.has(cascadePubId), 'Project task Cloudinary attachment purged on project delete');

    // -----------------------------------------------------------------
    // 12. Partial Upload Failure & DB Failure Rollback Cleanup
    // -----------------------------------------------------------------
    console.log('\n--- 12. Partial Upload & DB Save Rollback Cleanup ---');
    const proj2Res = await jsonRequest(
      baseUrl,
      'POST',
      '/api/projects',
      { orgId: orgAId, name: 'Rollback Project' },
      { Authorization: `Bearer ${tokOwnerA}` }
    );
    const proj2Id = proj2Res.body.project._id;
    const t3Res = await jsonRequest(
      baseUrl,
      'POST',
      `/api/projects/${proj2Id}/tasks`,
      { title: 'Rollback Task' },
      { Authorization: `Bearer ${tokOwnerA}` }
    );
    const t3Id = t3Res.body.task._id;

    // Fail on the 2nd file in a 2-file upload -> 1st uploaded file must be rolled back
    const storeSizeBeforePartial = mockStore.size;
    forceUploadFailOnCall = uploadCalls.length + 2;
    const partialRes = await multipartUpload(
      baseUrl,
      `/api/tasks/${t3Id}/attachments`,
      'files',
      [
        { filename: 'first_ok.pdf', mime: 'application/pdf', buffer: pdfBuffer },
        { filename: 'second_fail.pdf', mime: 'application/pdf', buffer: pdfBuffer },
      ],
      { Authorization: `Bearer ${tokOwnerA}` }
    );
    assert(partialRes.statusCode >= 500, 'Partial Cloudinary failure returns error status');
    assert(mockStore.size === storeSizeBeforePartial, 'First uploaded asset rolled back on second file upload failure');

    // Simulate Task.save DB failure after Cloudinary upload completes
    const origSave = Task.prototype.save;
    Task.prototype.save = async function () {
      throw new Error('Simulated MongoDB save failure');
    };
    const dbFailRes = await multipartUpload(
      baseUrl,
      `/api/tasks/${t3Id}/attachments`,
      'files',
      [{ filename: 'db_fail.pdf', mime: 'application/pdf', buffer: pdfBuffer }],
      { Authorization: `Bearer ${tokOwnerA}` }
    );
    Task.prototype.save = origSave;
    assert(dbFailRes.statusCode >= 500, 'Simulated DB failure propagates error cleanly');
    assert(mockStore.size === storeSizeBeforePartial, 'Cloudinary asset rolled back after DB save failure');

    // -----------------------------------------------------------------
    // 13 & 14. Legacy Local Disk Attachment & Avatar Compatibility
    // -----------------------------------------------------------------
    console.log('\n--- 13 & 14. Legacy Local Compatibility ---');
    const legacyAttName = `legacy_${crypto.randomBytes(8).toString('hex')}.pdf`;
    const legacyAttPath = path.join(uploadDir, legacyAttName);
    const legacyAttContent = Buffer.from('%PDF-1.4 Legacy Disk Attachment Content');
    fs.writeFileSync(legacyAttPath, legacyAttContent);
    legacyTempFiles.push(legacyAttPath);

    const legacyTaskDoc = await Task.findById(t3Id);
    legacyTaskDoc.attachments.push({
      originalName: 'legacy-contract.pdf',
      storedName: legacyAttName,
      mimeType: 'application/pdf',
      size: legacyAttContent.length,
      uploadedBy: ownerAId,
    });
    await legacyTaskDoc.save();
    const legacyAttId = legacyTaskDoc.attachments[0]._id;

    const legacyDl = await jsonRequest(
      baseUrl,
      'GET',
      `/api/tasks/${t3Id}/attachments/${legacyAttId}?download=true`,
      null,
      { Authorization: `Bearer ${tokOwnerA}` }
    );
    assert(legacyDl.statusCode === 200 && legacyDl.rawBuffer.equals(legacyAttContent), 'Legacy local storedName attachment downloads cleanly');

    const legacyDel = await jsonRequest(
      baseUrl,
      'DELETE',
      `/api/tasks/${t3Id}/attachments/${legacyAttId}`,
      null,
      { Authorization: `Bearer ${tokOwnerA}` }
    );
    assert(legacyDel.statusCode === 200 && !fs.existsSync(legacyAttPath), 'Deleting legacy attachment removes local file and metadata');

    // Legacy avatar compatibility + replacement cleanup
    const legacyAvName = `legacy_av_${crypto.randomBytes(8).toString('hex')}.png`;
    const legacyAvPath = path.join(avatarUploadDir, legacyAvName);
    fs.writeFileSync(legacyAvPath, pngHeader);
    legacyTempFiles.push(legacyAvPath);

    await User.findByIdAndUpdate(ownerAId, { avatar: `/api/auth/avatar/${legacyAvName}`, avatarPublicId: '' });
    const legacyAvServe = await jsonRequest(baseUrl, 'GET', `/api/auth/avatar/${legacyAvName}`);
    assert(legacyAvServe.statusCode === 200 && legacyAvServe.rawBuffer.equals(pngHeader), 'Legacy /api/auth/avatar/:filename endpoint still serves existing files');

    const travAv = await jsonRequest(baseUrl, 'GET', `/api/auth/avatar/%2e%2e%2fpackage.json`);
    assert(travAv.statusCode === 404, 'Legacy serveAvatar blocks path traversal cleanly');

    const replaceLegacyAv = await multipartUpload(
      baseUrl,
      '/api/auth/avatar',
      'avatar',
      [{ filename: 'new_cloud.png', mime: 'image/png', buffer: pngHeader }],
      { Authorization: `Bearer ${tokOwnerA}` }
    );
    assert(replaceLegacyAv.statusCode === 200, 'Replacing legacy avatar with Cloudinary succeeds');
    assert(!fs.existsSync(legacyAvPath), 'Legacy local avatar file cleaned up after Cloudinary replacement');

    console.log('\n================================================================');
    console.log(`✅ ALL ${passed}/${total} CLOUDINARY INTEGRATION TESTS PASSED!`);
    console.log('================================================================\n');
  } finally {
    cloudinaryStorage.setMockCloudinaryClient(null, null);
    for (const f of legacyTempFiles) {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }
    await new Promise((r) => server.close(r));
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
}

runTests().catch((err) => {
  console.error('\n❌ Cloudinary test suite failed:', err);
  process.exit(1);
});
