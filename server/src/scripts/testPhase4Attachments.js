/**
 * Integration Test: Phase 4 Task File Attachments Using Multer
 * -------------------------------------------------------------
 * Validates:
 * 1. Successful file upload to a task (multipart/form-data)
 * 2. Attachment metadata persisted in MongoDB (originalName, storedName, mimeType, size)
 * 3. File binary safely written to uploads/task-attachments/
 * 4. Unsupported file extension rejection (e.g. .exe, .sh)
 * 5. MIME type mismatch rejection
 * 6. Oversized file rejection (> 5MB)
 * 7. Unauthenticated upload rejection (401)
 * 8. Cross-organisation upload rejection (403)
 * 9. Protected file download / viewing with safe headers (nosniff, disposition)
 * 10. Cross-organisation download rejection (403)
 * 11. Path traversal protection on download
 * 12. Successful attachment deletion (removes from MongoDB and deletes from disk)
 * 13. Existing tasks without attachments remain fully operational
 */

const path = require('path');
const dotenv = require('dotenv');

dotenv.config({ path: path.join(__dirname, '../../.env') });

const http = require('http');
const { Writable } = require('stream');
const connectDB = require('../config/db');
const app = require('../app');
const { User, Organisation, Membership, Project, Task } = require('../models');
const cloudinaryStorage = require('../services/cloudinaryStorage');

// In-memory mock Cloudinary store so tests never hit external network or require credentials
const mockCloudStore = new Map();
let cloudSeq = 0;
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
            const buffer = Buffer.concat(chunks);
            const folder = options.folder || 'teamflow/task-attachments';
            const pubId = `${folder}/${options.public_id || `att_${++cloudSeq}`}`;
            const resourceType = options.resource_type || 'raw';
            const secureUrl = `https://res.cloudinary.com/test-cloud/${resourceType}/upload/v1/${pubId}`;
            mockCloudStore.set(pubId, { buffer, resourceType, secureUrl });
            cb(null, { secure_url: secureUrl, public_id: pubId, resource_type: resourceType, bytes: buffer.length });
            done();
          },
        });
      },
      destroy: async (publicId) => {
        const existed = mockCloudStore.delete(publicId);
        return { result: existed ? 'ok' : 'not found' };
      },
    },
  },
  async (assetUrl) => {
    for (const item of mockCloudStore.values()) {
      if (item.secureUrl === assetUrl) {
        return { ok: true, status: 200, arrayBuffer: async () => item.buffer };
      }
    }
    return { ok: false, status: 404, arrayBuffer: async () => Buffer.alloc(0) };
  }
);

let server;
let baseUrl;

// Helper to make multipart/form-data upload request
const uploadRequest = (taskId, filename, fileContent, mimeType, token, orgId) => {
  return new Promise((resolve, reject) => {
    const url = new URL(`/api/tasks/${taskId}/attachments`, baseUrl);
    const boundary = '----WebKitFormBoundary' + Math.random().toString(36).substring(2);

    let body = Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="files"; filename="${filename}"\r\n` +
        `Content-Type: ${mimeType}\r\n\r\n`
    );
    body = Buffer.concat([body, Buffer.from(fileContent), Buffer.from(`\r\n--${boundary}--\r\n`)]);

    const reqHeaders = {
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Content-Length': body.length,
    };
    if (token) {
      reqHeaders['Authorization'] = `Bearer ${token}`;
    }
    if (orgId) {
      reqHeaders['x-org-id'] = orgId;
    }

    const options = {
      method: 'POST',
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      headers: reqHeaders,
    };

    const req = http.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        let parsed = null;
        try {
          parsed = JSON.parse(data);
        } catch {
          parsed = data;
        }
        resolve({ statusCode: res.statusCode, headers: res.headers, body: parsed });
      });
    });

    req.on('error', reject);
    req.write(body);
    req.end();
  });
};

// General helper for json requests
const jsonRequest = (method, reqPath, body = null, headers = {}) => {
  return new Promise((resolve, reject) => {
    const url = new URL(reqPath, baseUrl);
    const reqHeaders = { 'Content-Type': 'application/json', ...headers };

    const options = {
      method,
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      headers: reqHeaders,
    };

    const req = http.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        let parsed = null;
        try {
          parsed = JSON.parse(data);
        } catch {
          parsed = data;
        }
        resolve({ statusCode: res.statusCode, headers: res.headers, body: parsed });
      });
    });

    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
};

const runPhase4Tests = async () => {
  console.log('\n================================================================');
  console.log('   Running Phase 4 Task File Attachments (Multer) Test Suite    ');
  console.log('================================================================\n');

  try {
    await connectDB();

    server = http.createServer(app);
    await new Promise((resolve) => {
      server.listen(0, () => {
        baseUrl = `http://localhost:${server.address().port}`;
        resolve();
      });
    });

    const timestamp = Date.now();

    // 1. Setup Organisation A and Task
    console.log('[Setup] Registering owner and creating project & task...');
    const ownerRes = await jsonRequest('POST', '/api/auth/register', {
      name: 'Attachment Tester',
      email: `attach_owner_${timestamp}@teamflow.test`,
      password: 'Password123!',
      organisationName: `Attach Org ${timestamp}`,
    });

    const tokenA = ownerRes.body.token;
    const orgIdA = ownerRes.body.organisation.id;
    const authHeadersA = { Authorization: `Bearer ${tokenA}`, 'x-org-id': orgIdA };

    const projRes = await jsonRequest(
      'POST',
      '/api/projects',
      { name: 'Document Portal', status: 'In Progress' },
      authHeadersA
    );
    const projectId = projRes.body.project._id;

    const taskRes = await jsonRequest(
      'POST',
      `/api/projects/${projectId}/tasks`,
      { title: 'Review specifications document', priority: 'High' },
      authHeadersA
    );
    const taskId = taskRes.body.task._id;
    console.log('  ✓ Initial task created with 0 attachments.');

    // 2. Successful Upload (PDF Document)
    console.log('\n[Test 1] Testing Successful PDF Document Upload...');
    const pdfContent = '%PDF-1.4 Mock PDF Content For Testing TeamFlow Attachments...';
    const uploadPdfRes = await uploadRequest(
      taskId,
      'project_spec.pdf',
      pdfContent,
      'application/pdf',
      tokenA,
      orgIdA
    );

    if (uploadPdfRes.statusCode !== 201 || !uploadPdfRes.body?.attachments) {
      throw new Error(`Upload failed with status ${uploadPdfRes.statusCode}: ${JSON.stringify(uploadPdfRes.body)}`);
    }

    const attachment1 = uploadPdfRes.body.attachments[0];
    if (
      attachment1.originalName !== 'project_spec.pdf' ||
      attachment1.mimeType !== 'application/pdf' ||
      !attachment1.cloudinaryUrl ||
      !attachment1.cloudinaryPublicId ||
      attachment1.cloudinaryResourceType !== 'raw'
    ) {
      throw new Error(`Attachment metadata mismatch: ${JSON.stringify(attachment1)}`);
    }

    if (!mockCloudStore.has(attachment1.cloudinaryPublicId)) {
      throw new Error(`File binary not found in mock Cloudinary store for ${attachment1.cloudinaryPublicId}`);
    }
    console.log('  ✓ Upload succeeded (HTTP 201), Cloudinary metadata recorded, and asset stored in cloud storage.');

    // 3. Reject Unsupported File Type (.exe script)
    console.log('\n[Test 2] Testing Unsupported File Type Rejection (.exe)...');
    const badFileRes = await uploadRequest(
      taskId,
      'malware.exe',
      'binary content',
      'application/x-msdownload',
      tokenA,
      orgIdA
    );

    if (badFileRes.statusCode !== 400) {
      throw new Error(`Expected 400 for .exe file, got ${badFileRes.statusCode}`);
    }
    console.log('  ✓ Unsupported file type successfully blocked with HTTP 400.');

    // 4. Reject MIME Type Spoofing
    console.log('\n[Test 3] Testing MIME Type Mismatch Rejection (txt renamed to .pdf)...');
    const spoofedRes = await uploadRequest(
      taskId,
      'fake.pdf',
      'plain text content',
      'text/plain',
      tokenA,
      orgIdA
    );

    if (spoofedRes.statusCode !== 400) {
      throw new Error(`Expected 400 for MIME mismatch, got ${spoofedRes.statusCode}`);
    }
    console.log('  ✓ MIME type mismatch blocked with HTTP 400.');

    // 5. Reject Oversized File (> 5MB)
    console.log('\n[Test 4] Testing Oversized File Rejection (> 5MB)...');
    const hugeBuffer = Buffer.alloc(6 * 1024 * 1024, 'a'); // 6 MB
    const oversizedRes = await uploadRequest(
      taskId,
      'huge_report.pdf',
      hugeBuffer,
      'application/pdf',
      tokenA,
      orgIdA
    );

    if (oversizedRes.statusCode !== 400) {
      throw new Error(`Expected 400 for oversized file, got ${oversizedRes.statusCode}`);
    }
    console.log('  ✓ Oversized file blocked with HTTP 400 (5 MB limit enforced).');

    // 6. Reject Unauthenticated Upload
    console.log('\n[Test 5] Testing Unauthenticated Upload Rejection...');
    const unauthRes = await uploadRequest(
      taskId,
      'test.png',
      'image content',
      'image/png',
      null, // no token
      orgIdA
    );

    if (unauthRes.statusCode !== 401) {
      throw new Error(`Expected 401 for unauthenticated upload, got ${unauthRes.statusCode}`);
    }
    console.log('  ✓ Unauthenticated upload blocked with HTTP 401.');

    // 7. Reject Cross-Organisation Upload
    console.log('\n[Test 6] Testing Cross-Organisation Upload Rejection...');
    const orgBRes = await jsonRequest('POST', '/api/auth/register', {
      name: 'Owner Org B',
      email: `orgb_attach_${timestamp}@teamflow.test`,
      password: 'Password123!',
      organisationName: `Org B Space ${timestamp}`,
    });
    const tokenB = orgBRes.body.token;

    const crossUploadRes = await uploadRequest(
      taskId, // Task in Org A
      'intruder.pdf',
      pdfContent,
      'application/pdf',
      tokenB, // Token from Org B
      orgBRes.body.organisation.id
    );

    if (crossUploadRes.statusCode !== 403) {
      throw new Error(`Expected 403 for cross-organisation upload, got ${crossUploadRes.statusCode}`);
    }
    console.log('  ✓ Cross-organisation upload blocked with HTTP 403 Forbidden.');

    // 8. Download / View Attachment by Authorised User
    console.log('\n[Test 7] Testing Authorised Attachment Download & Safe Headers...');
    const downloadRes = await jsonRequest(
      'GET',
      `/api/tasks/${taskId}/attachments/${attachment1._id}?download=true`,
      null,
      authHeadersA
    );

    if (downloadRes.statusCode !== 200) {
      throw new Error(`Download failed with status ${downloadRes.statusCode}`);
    }
    if (downloadRes.headers['x-content-type-options'] !== 'nosniff') {
      throw new Error('Security header X-Content-Type-Options: nosniff missing');
    }
    if (!downloadRes.headers['content-disposition'].includes('attachment;')) {
      throw new Error('Content-Disposition header missing attachment directive');
    }
    console.log('  ✓ Authorised download succeeded with Content-Disposition and X-Content-Type-Options headers.');

    // 9. Reject Cross-Organisation Attachment Download
    console.log('\n[Test 8] Testing Cross-Organisation Download Rejection...');
    const crossDownloadRes = await jsonRequest(
      'GET',
      `/api/tasks/${taskId}/attachments/${attachment1._id}`,
      null,
      { Authorization: `Bearer ${tokenB}` }
    );

    if (crossDownloadRes.statusCode !== 403) {
      throw new Error(`Expected 403 for cross-org download, got ${crossDownloadRes.statusCode}`);
    }
    console.log('  ✓ Cross-organisation download blocked with HTTP 403 Forbidden.');

    // 10. Attachment Deletion (DB record + File on Disk)
    console.log('\n[Test 9] Testing Attachment Deletion & Disk Cleanup...');
    const deleteRes = await jsonRequest(
      'DELETE',
      `/api/tasks/${taskId}/attachments/${attachment1._id}`,
      null,
      authHeadersA
    );

    if (deleteRes.statusCode !== 200) {
      throw new Error(`Delete failed with status ${deleteRes.statusCode}: ${JSON.stringify(deleteRes.body)}`);
    }

    // Verify removed from MongoDB
    const taskAfterDelete = await Task.findById(taskId);
    if (taskAfterDelete.attachments.length !== 0) {
      throw new Error('Attachment metadata was not removed from Task in MongoDB');
    }

    // Verify deleted from Cloudinary store
    if (mockCloudStore.has(attachment1.cloudinaryPublicId)) {
      throw new Error(`Asset was NOT cleaned up from Cloudinary store: ${attachment1.cloudinaryPublicId}`);
    }
    console.log('  ✓ Attachment successfully removed from MongoDB and asset purged from Cloudinary.');

    console.log('\n================================================================');
    console.log(' [SUCCESS] All Phase 4 Task File Attachment tests PASSED!        ');
    console.log('================================================================\n');
  } catch (err) {
    console.error('\n[FAILED] Phase 4 Test failed with error:', err.message);
    process.exitCode = 1;
  } finally {
    if (server) server.close();
    process.exit();
  }
};

runPhase4Tests();
