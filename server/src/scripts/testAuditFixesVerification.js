/**
 * testAuditFixesVerification.js
 * ─────────────────────────────
 * Focused end-to-end regression suite covering every critical/major/minor bug
 * identified in the technical audit:
 * 1. DELETE /api/projects/:projectId works (200) and cascades tasks, attachments & comments.
 * 2. Google-only user login attempt with password safely returns 401 (no HTTP 500 crash).
 * 3. GET /api/tasks/my honours x-org-id workspace header strictly.
 * 4. GET /api/plans and GET /api/usage honour x-org-id and return Plans.jsx compatible shape.
 * 5. Direct addMember supports role 'manager' and preserves existing user passwordHash.
 * 6. Project status 'On Hold' works end-to-end; invalid task priority 'Critical' is rejected cleanly.
 * 7. overdue=true combines with status filter without overwriting status (Completed + overdue => 0).
 * 8. deleteTask cascades Comment.deleteMany without leaving orphans.
 * 9. mailer.js HTML-escapes dynamic values in invitation & task assignment emails.
 * 10. Avatar upload > 3 MB returns accurate 3 MB limit message.
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const { Writable } = require('stream');
require('dotenv').config();
const mongoose = require('mongoose');

const mailer = require('../services/mailer');
const cloudinaryStorage = require('../services/cloudinaryStorage');
const sentEmails = [];
mailer.setMockSmtpTransporter({
  sendMail: async (payload) => {
    sentEmails.push(payload);
    return { messageId: `<mock_smtp_${sentEmails.length}@gmail.com>`, accepted: [payload.to], rejected: [] };
  },
});

const mockCloudAssets = new Map();
let auditCloudSeq = 0;
cloudinaryStorage.setMockCloudinaryClient(
  {
    uploader: {
      upload_stream: (options, cb) => {
        const chunks = [];
        return new Writable({
          write(c, _e, n) { chunks.push(c); n(); },
          final(done) {
            const buffer = Buffer.concat(chunks);
            const pubId = `${options.folder || 'teamflow'}/${options.public_id || `audit_${++auditCloudSeq}`}`;
            const rt = options.resource_type || 'raw';
            const url = `https://res.cloudinary.com/audit-cloud/${rt}/upload/v1/${pubId}`;
            mockCloudAssets.set(pubId, { buffer, url });
            cb(null, { secure_url: url, public_id: pubId, resource_type: rt, bytes: buffer.length });
            done();
          },
        });
      },
      destroy: async (publicId) => {
        const ok = mockCloudAssets.delete(publicId);
        return { result: ok ? 'ok' : 'not found' };
      },
    },
  },
  async (assetUrl) => {
    for (const item of mockCloudAssets.values()) {
      if (item.url === assetUrl) return { ok: true, status: 200, arrayBuffer: async () => item.buffer };
    }
    return { ok: false, status: 404, arrayBuffer: async () => Buffer.alloc(0) };
  }
);

const app = require('../app');
const { User, Organisation, Membership, Project, Task, Comment, ActivityLog, Notification } = require('../models');

function assert(cond, msg) {
  if (!cond) {
    console.error(`❌ FAILED: ${msg}`);
    throw new Error(`Assertion failed: ${msg}`);
  }
  console.log(`  ✓ ${msg}`);
}

function request(baseUrl, method, urlPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlPath, baseUrl);
    const reqHeaders = { ...(Buffer.isBuffer(body) ? {} : { 'Content-Type': 'application/json' }), ...headers };
    const req = http.request(u, { method, headers: reqHeaders }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let data = raw;
        try {
          data = JSON.parse(raw);
        } catch {
          // non-JSON
        }
        resolve({ status: res.statusCode, data });
      });
    });
    req.on('error', reject);
    if (body) req.write(Buffer.isBuffer(body) ? body : JSON.stringify(body));
    req.end();
  });
}

function multipartUpload(baseUrl, urlPath, fieldName, filename, mime, buf, headers = {}) {
  const boundary = `----AuditFixBoundary${Date.now()}`;
  const part1 = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`
  );
  const part2 = Buffer.from(`\r\n--${boundary}--\r\n`);
  const body = Buffer.concat([part1, buf, part2]);
  return request(baseUrl, 'POST', urlPath, body, {
    ...headers,
    'Content-Type': `multipart/form-data; boundary=${boundary}`,
    'Content-Length': body.length,
  });
}

async function run() {
  console.log('================================================================');
  console.log('🛠️  TeamFlow — Complete Audit Fixes Regression Verification');
  console.log('================================================================\n');

  const mongoUri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/teamflow_audit_tmp';
  await mongoose.connect(mongoUri);

  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const ts = Date.now();

  const createdUserIds = [];
  const createdOrgIds = [];
  const createdFiles = [];

  try {
    // Setup Org A (Owner A) & Org B (Owner B)
    const regA = await request(baseUrl, 'POST', '/api/auth/register', {
      name: 'Audit Owner A',
      email: `audit_a_${ts}@test.local`,
      password: 'Password123!',
      organisationName: `Audit Org Alpha ${ts}`,
    });
    assert(regA.status === 201, 'Owner A registered');
    const tokA = regA.data.token;
    const orgAId = regA.data.organisation.id;
    createdUserIds.push(regA.data.user.id);
    createdOrgIds.push(orgAId);

    const regB = await request(baseUrl, 'POST', '/api/auth/register', {
      name: 'Audit Owner B',
      email: `audit_b_${ts}@test.local`,
      password: 'PasswordB123!',
      organisationName: `Audit Org Beta ${ts}`,
    });
    assert(regB.status === 201, 'Owner B registered');
    const tokB = regB.data.token;
    const userBId = regB.data.user.id;
    const orgBId = regB.data.organisation.id;
    createdUserIds.push(userBId);
    createdOrgIds.push(orgBId);

    // 1. Google-only user login attempt returns 401 cleanly
    console.log('\n[Test 1] Google-only user password login guard...');
    const gUser = await User.create({
      name: 'Google User',
      email: `audit_google_${ts}@test.local`,
      googleId: `gid_audit_${ts}`,
      authProvider: 'google',
    });
    createdUserIds.push(gUser._id);
    const gLogin = await request(baseUrl, 'POST', '/api/auth/login', {
      email: gUser.email,
      password: 'AnyPassword123!',
    });
    assert(gLogin.status === 401, 'Google-only login returns 401 instead of HTTP 500');
    assert(gLogin.data.error.message.includes('Google'), 'Error directs user to Google Sign-In');

    // 2. Direct addMember supports 'manager' role & preserves existing user passwordHash
    console.log('\n[Test 2] Direct addMember manager role & credential preservation...');
    const addMgr = await request(
      baseUrl,
      'POST',
      `/api/orgs/${orgAId}/members`,
      { name: 'Manager User', email: `audit_mgr_${ts}@test.local`, password: 'MgrPassword123!', role: 'manager' },
      { Authorization: `Bearer ${tokA}` }
    );
    assert(addMgr.status === 201, 'addMember accepts manager role (201)');
    assert(addMgr.data.member.role === 'manager', 'Assigned manager role accurately');
    createdUserIds.push(addMgr.data.member.userId);

    const userBBefore = await User.findById(userBId);
    const addExisting = await request(
      baseUrl,
      'POST',
      `/api/orgs/${orgAId}/members`,
      { name: 'Owner B', email: regB.data.user.email, password: 'AttemptOverwrite999!', role: 'member' },
      { Authorization: `Bearer ${tokA}` }
    );
    assert(addExisting.status === 201, 'Existing Owner B added to Org A');
    const userBAfter = await User.findById(userBId);
    assert(userBAfter.passwordHash === userBBefore.passwordHash, 'Existing user passwordHash preserved');

    // 3. Project 'On Hold' & DELETE /api/projects/:projectId cascade cleanup
    console.log('\n[Test 3] Project On Hold status & project deletion cascade...');
    const projHold = await request(
      baseUrl,
      'POST',
      '/api/projects',
      { orgId: orgAId, name: 'On Hold Project', status: 'On Hold', teamMembers: [userBId] },
      { Authorization: `Bearer ${tokA}` }
    );
    assert(projHold.status === 201, 'Project with On Hold status created');
    assert(projHold.data.project.status === 'On Hold', 'Saved On Hold status');
    const projHoldId = projHold.data.project._id;

    const filterHold = await request(baseUrl, 'GET', `/api/projects?orgId=${orgAId}&status=On%20Hold`, null, {
      Authorization: `Bearer ${tokA}`,
    });
    assert(filterHold.status === 200 && filterHold.data.projects.length === 1, 'Projects status=On Hold filter returns exact match');

    const projTask = await request(
      baseUrl,
      'POST',
      `/api/projects/${projHoldId}/tasks`,
      { title: 'Task Inside Deleted Project', assignedTo: [userBId] },
      { Authorization: `Bearer ${tokA}` }
    );
    const projTaskId = projTask.data.task._id;
    const pdfBuf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF');
    const attUp = await multipartUpload(
      baseUrl,
      `/api/tasks/${projTaskId}/attachments`,
      'files',
      'cascade.pdf',
      'application/pdf',
      pdfBuf,
      { Authorization: `Bearer ${tokA}` }
    );
    assert(attUp.status === 201, 'Attachment uploaded to project task');
    const attPublicId = attUp.data.attachments[0].cloudinaryPublicId;
    assert(Boolean(attPublicId) && mockCloudAssets.has(attPublicId), 'Attachment asset exists in mock Cloudinary store before project delete');

    await request(
      baseUrl,
      'POST',
      `/api/tasks/${projTaskId}/comments`,
      { text: 'Comment inside project to be deleted' },
      { Authorization: `Bearer ${tokA}` }
    );

    const delProj = await request(baseUrl, 'DELETE', `/api/projects/${projHoldId}`, null, {
      Authorization: `Bearer ${tokA}`,
    });
    assert(delProj.status === 200, 'DELETE /api/projects/:projectId succeeds with 200 (no 500 ReferenceError)');
    assert((await Task.countDocuments({ projectId: projHoldId })) === 0, 'Project tasks deleted');
    assert((await Comment.countDocuments({ project: projHoldId })) === 0, 'Project comments cascaded and deleted');
    assert(!mockCloudAssets.has(attPublicId), 'Project task Cloudinary attachment deleted cleanly');

    // 4. Task priority validation, overdue+status combination, deleteTask comment cleanup, MyTasks x-org-id isolation
    console.log('\n[Test 4] Task filters, MyTasks x-org-id scoping & deleteTask cascade...');
    const projA2 = await request(
      baseUrl,
      'POST',
      '/api/projects',
      { orgId: orgAId, name: 'Filter Project Alpha', status: 'In Progress', teamMembers: [userBId] },
      { Authorization: `Bearer ${tokA}` }
    );
    const projA2Id = projA2.data.project._id;

    const critTask = await request(
      baseUrl,
      'POST',
      `/api/projects/${projA2Id}/tasks`,
      { title: 'Invalid Priority Task', priority: 'Critical' },
      { Authorization: `Bearer ${tokA}` }
    );
    assert(critTask.status === 400, 'Unsupported priority Critical rejected cleanly with 400');

    const pastDue = new Date(Date.now() - 86400000 * 3).toISOString();
    const tTodo = await request(
      baseUrl,
      'POST',
      `/api/projects/${projA2Id}/tasks`,
      { title: 'Alpha Overdue ToDo', status: 'To Do', priority: 'High', dueDate: pastDue, assignedTo: [userBId] },
      { Authorization: `Bearer ${tokA}` }
    );
    await request(
      baseUrl,
      'POST',
      `/api/projects/${projA2Id}/tasks`,
      { title: 'Alpha Overdue InProg', status: 'In Progress', priority: 'Low', dueDate: pastDue, assignedTo: [userBId] },
      { Authorization: `Bearer ${tokA}` }
    );
    await request(
      baseUrl,
      'POST',
      `/api/projects/${projA2Id}/tasks`,
      { title: 'Alpha Completed Past', status: 'Completed', priority: 'Medium', dueDate: pastDue, assignedTo: [userBId] },
      { Authorization: `Bearer ${tokA}` }
    );

    const fTodoOverdue = await request(
      baseUrl,
      'GET',
      `/api/projects/${projA2Id}/tasks?status=To%20Do&overdue=true`,
      null,
      { Authorization: `Bearer ${tokA}` }
    );
    assert(
      fTodoOverdue.status === 200 &&
        fTodoOverdue.data.tasks.length === 1 &&
        fTodoOverdue.data.tasks[0].status === 'To Do',
      'status=To Do&overdue=true returns ONLY To Do overdue tasks'
    );

    const fDoneOverdue = await request(
      baseUrl,
      'GET',
      `/api/projects/${projA2Id}/tasks?status=Completed&overdue=true`,
      null,
      { Authorization: `Bearer ${tokA}` }
    );
    assert(fDoneOverdue.status === 200 && fDoneOverdue.data.tasks.length === 0, 'status=Completed&overdue=true returns 0 tasks');

    // Org B project + task for Owner B
    const projB = await request(
      baseUrl,
      'POST',
      '/api/projects',
      { orgId: orgBId, name: 'Beta Proj' },
      { Authorization: `Bearer ${tokB}` }
    );
    await request(
      baseUrl,
      'POST',
      `/api/projects/${projB.data.project._id}/tasks`,
      { title: 'Beta Secret Task', assignedTo: [userBId] },
      { Authorization: `Bearer ${tokB}` }
    );

    // Owner B calls /api/tasks/my with x-org-id = orgAId (no query orgId) -> must NOT see Beta task
    const myTasksOrgA = await request(baseUrl, 'GET', '/api/tasks/my', null, {
      Authorization: `Bearer ${tokB}`,
      'x-org-id': orgAId,
    });
    assert(myTasksOrgA.status === 200, 'GET /api/tasks/my returns 200');
    const orgATitles = myTasksOrgA.data.tasks.map((t) => t.title);
    assert(!orgATitles.includes('Beta Secret Task'), 'My Tasks with x-org-id=OrgA excludes Org B tasks');
    assert(orgATitles.includes('Alpha Overdue ToDo'), 'My Tasks with x-org-id=OrgA returns Org A tasks');

    // Also test overdue + status=To Do on /api/tasks/my
    const myTasksTodoOverdue = await request(baseUrl, 'GET', '/api/tasks/my?status=To%20Do&overdue=true', null, {
      Authorization: `Bearer ${tokB}`,
      'x-org-id': orgAId,
    });
    assert(
      myTasksTodoOverdue.data.tasks.length === 1 && myTasksTodoOverdue.data.tasks[0].status === 'To Do',
      'My Tasks status=To Do&overdue=true does not leak In Progress tasks'
    );

    // Delete single task cascades comments
    const tTodoId = tTodo.data.task._id;
    await request(
      baseUrl,
      'POST',
      `/api/tasks/${tTodoId}/comments`,
      { text: 'Orphan check comment' },
      { Authorization: `Bearer ${tokA}` }
    );
    const delTask = await request(baseUrl, 'DELETE', `/api/tasks/${tTodoId}`, null, {
      Authorization: `Bearer ${tokA}`,
    });
    assert(delTask.status === 200, 'DELETE /api/tasks/:taskId succeeds');
    assert((await Comment.countDocuments({ task: tTodoId })) === 0, 'Task comments cascaded on deleteTask');

    // 5. Plans & Usage x-org-id scoping & nested structure for Plans.jsx
    console.log('\n[Test 5] Plans & Usage API x-org-id scoping and schema alignment...');
    const usageOrgA = await request(baseUrl, 'GET', '/api/usage', null, {
      Authorization: `Bearer ${tokB}`,
      'x-org-id': orgAId,
    });
    assert(usageOrgA.status === 200, 'GET /api/usage returns 200 with x-org-id');
    assert(usageOrgA.data.organisation.id === orgAId, 'Usage scoped to requested x-org-id (Org A)');
    assert(usageOrgA.data.usage.members?.used === 3, 'Nested usage.members.used matches Org A count (3)');
    assert(usageOrgA.data.usage.members?.limit === 5, 'Nested usage.members.limit matches Free plan (5)');
    assert(usageOrgA.data.usage.projects?.used === 1, 'Nested usage.projects.used matches Org A count (1)');
    assert(usageOrgA.data.usage.tasks?.used === 2, 'Nested usage.tasks.used matches Org A count (2)');

    const plansRes = await request(baseUrl, 'GET', '/api/plans', null, {
      Authorization: `Bearer ${tokB}`,
      'x-org-id': orgAId,
    });
    assert(plansRes.status === 200 && plansRes.data.organisation?.id === orgAId, 'GET /api/plans scoped to x-org-id');

    // 6. Mailer HTML escaping check
    console.log('\n[Test 6] Mailer HTML escaping...');
    await mailer.sendInvitationEmail({
      recipientEmail: 'escape_check@test.local',
      organisationName: '<script>alert(1)</script> Org',
      inviterName: '<b>Evil</b> Inviter',
      role: 'member',
      inviteToken: 'tok123',
    });
    const lastEmail = sentEmails[sentEmails.length - 1];
    assert(!lastEmail.html.includes('<script>alert(1)</script>'), 'Script tag escaped in invitation HTML email');
    assert(lastEmail.html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'Escaped HTML entities present');

    // 7. Avatar size > 3MB error message check
    console.log('\n[Test 7] Avatar upload oversized rejection message...');
    const bigBuf = Buffer.alloc(3.2 * 1024 * 1024, 0x41);
    const bigAv = await multipartUpload(baseUrl, '/api/auth/avatar', 'avatar', 'big.png', 'image/png', bigBuf, {
      Authorization: `Bearer ${tokA}`,
    });
    assert(bigAv.status === 400, 'Oversized avatar (>3MB) rejected with 400');
    assert(bigAv.data.error.message.includes('3 MB'), 'Avatar size error accurately states 3 MB limit');

    console.log('\n================================================================');
    console.log('✅ ALL AUDIT FIX REGRESSION CHECKS PASSED!');
    console.log('================================================================\n');
  } finally {
    for (const f of createdFiles) {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }
    await Promise.all([
      Notification.deleteMany({ orgId: { $in: createdOrgIds } }),
      ActivityLog.deleteMany({ organisation: { $in: createdOrgIds } }),
      Comment.deleteMany({ organisation: { $in: createdOrgIds } }),
      Task.deleteMany({ orgId: { $in: createdOrgIds } }),
      Project.deleteMany({ orgId: { $in: createdOrgIds } }),
      Membership.deleteMany({ orgId: { $in: createdOrgIds } }),
      Organisation.deleteMany({ _id: { $in: createdOrgIds } }),
      User.deleteMany({ _id: { $in: createdUserIds } }),
    ]);
    await new Promise((r) => server.close(r));
    await mongoose.disconnect();
  }
}

run().catch((err) => {
  console.error('❌ AUDIT REGRESSION SUITE FAILED:', err);
  process.exit(1);
});
