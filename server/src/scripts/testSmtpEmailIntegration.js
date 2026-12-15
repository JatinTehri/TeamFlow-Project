/**
 * testSmtpEmailIntegration.js
 * ---------------------------
 * Comprehensive verification suite for Nodemailer + Gmail SMTP email delivery
 * and end-to-end invitation workflow resilience:
 *
 * 1. SMTP transporter configuration (smtp.gmail.com, port 465, SMTP_SECURE=true, EMAIL_FROM).
 * 2. Successful email delivery via mocked Nodemailer transporter.
 * 3. SMTP delivery failure & recipient rejection handling (never claims delivered).
 * 4. Missing SMTP environment variables -> safe simulated_dev_log without token leaks.
 * 5. Correct invitation URL generation (${CLIENT_URL}/invite/${token}) across HTML & text.
 * 6. Invitation token remains valid & copy-link fallback works even when SMTP delivery fails.
 * 7. Invitation expiration enforcement.
 * 8. Invitation acceptance, workspace membership creation & role assignment.
 */

const path = require('path');
const http = require('http');
const crypto = require('crypto');

process.env.NODE_ENV = 'test';
require('dotenv').config({ path: path.join(__dirname, '../../.env') });
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/teamflow_smtp_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'smtp_test_jwt_secret_key_12345';

const mongoose = require('mongoose');
const nodemailer = require('nodemailer');
const app = require('../app');
const mailer = require('../services/mailer');
const { Invitation, Membership } = require('../models');

let passedTests = 0;
let totalTests = 0;

function assert(condition, message) {
  totalTests++;
  if (!condition) {
    console.error(`  ✗ [FAIL] ${message}`);
    throw new Error(`Assertion failed: ${message}`);
  }
  passedTests++;
  console.log(`  ✓ [PASS] ${message}`);
}

function jsonRequest(baseUrl, method, urlPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlPath, baseUrl);
    const payload = body ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const reqHeaders = {
      'Content-Type': 'application/json',
      ...(payload ? { 'Content-Length': payload.length } : {}),
      ...headers,
    };
    const req = http.request(url, { method, headers: reqHeaders }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed = raw;
        try {
          parsed = JSON.parse(raw);
        } catch {
          // keep raw
        }
        resolve({ statusCode: res.statusCode, headers: res.headers, body: parsed });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function runTests() {
  console.log('\n======================================================');
  console.log('🧪 TeamFlow — Nodemailer + Gmail SMTP Test Suite');
  console.log('======================================================\n');

  const originalEnv = { ...process.env };
  await mongoose.connect(process.env.MONGODB_URI);
  await mongoose.connection.dropDatabase();

  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // -----------------------------------------------------------------
    // TEST 1: Real Nodemailer Transporter Configuration (Gmail SMTP)
    // -----------------------------------------------------------------
    console.log('--- TEST 1: Gmail SMTP Transporter Configuration ---');
    mailer.setMockSmtpTransporter(null);
    process.env.SMTP_HOST = 'smtp.gmail.com';
    process.env.SMTP_PORT = '465';
    process.env.SMTP_SECURE = 'true';
    process.env.SMTP_USER = 'teamflow.sender@gmail.com';
    process.env.SMTP_PASS = 'abcd efgh ijkl mnop';
    process.env.EMAIL_FROM = 'TeamFlow <teamflow.sender@gmail.com>';

    const smtpConfig = mailer.getSmtpConfig();
    assert(mailer.isSmtpConfigured() === true, 'isSmtpConfigured detects valid Gmail SMTP variables');
    assert(smtpConfig.host === 'smtp.gmail.com', 'SMTP host is smtp.gmail.com');
    assert(smtpConfig.port === 465, 'SMTP port is 465');
    assert(smtpConfig.secure === true, 'SMTP secure flag is true');
    assert(mailer.getFromAddress() === 'TeamFlow <teamflow.sender@gmail.com>', 'EMAIL_FROM resolved accurately');

    const transporter = mailer.getSmtpTransporter();
    assert(transporter && typeof transporter.sendMail === 'function', 'Nodemailer transporter created cleanly');
    assert(transporter.options?.host === 'smtp.gmail.com', 'Transporter configured with smtp.gmail.com');
    assert(transporter.options?.port === 465, 'Transporter configured with port 465');
    assert(transporter.options?.secure === true, 'Transporter configured with SSL secure=true');
    assert(nodemailer.createTransport !== undefined, 'Nodemailer SDK loaded');

    // -----------------------------------------------------------------
    // TEST 2: Successful Email Delivery (Mocked Transporter)
    // -----------------------------------------------------------------
    console.log('\n--- TEST 2: Mocked Gmail SMTP Success ---');
    let capturedPayload = null;
    mailer.setMockSmtpTransporter({
      verify: async () => true,
      sendMail: async (payload) => {
        capturedPayload = payload;
        return {
          messageId: '<gmail_test_msg_001@smtp.gmail.com>',
          accepted: [payload.to],
          rejected: [],
        };
      },
    });

    const verifyRes = await mailer.verifySmtpConnection();
    assert(verifyRes.verified === true, 'verifySmtpConnection succeeds on valid transporter');

    const rawToken = crypto.randomBytes(32).toString('hex');
    process.env.CLIENT_URL = 'https://teamflow-web.onrender.com';
    const okRes = await mailer.sendInvitationEmail({
      recipientEmail: 'new.hire@company.com',
      organisationName: 'Apex Engineering',
      inviterName: 'Elena Owner',
      role: 'admin',
      inviteToken: rawToken,
    });

    const expectedUrl = `https://teamflow-web.onrender.com/invite/${rawToken}`;
    assert(okRes.sent === true, 'sendInvitationEmail reports sent=true on SMTP acceptance');
    assert(okRes.provider === 'smtp', 'Provider is "smtp"');
    assert(okRes.deliveryStatus === 'accepted_by_smtp', 'deliveryStatus is "accepted_by_smtp"');
    assert(okRes.messageId === '<gmail_test_msg_001@smtp.gmail.com>', 'Message ID captured from SMTP response');
    assert(capturedPayload.from === 'TeamFlow <teamflow.sender@gmail.com>', 'Uses configured EMAIL_FROM sender');
    assert(capturedPayload.html.includes(`href="${expectedUrl}"`), 'HTML Accept button uses CLIENT_URL/invite/token');
    assert(capturedPayload.text.includes(expectedUrl), 'Plain-text fallback uses exact same invite URL');
    assert(capturedPayload.html.includes('7 days') && capturedPayload.text.includes('7 days'), 'Includes 7-day expiration notice');

    // -----------------------------------------------------------------
    // TEST 3: SMTP Connection / Auth / Rejection Failures
    // -----------------------------------------------------------------
    console.log('\n--- TEST 3: SMTP Delivery Failures ---');
    mailer.setMockSmtpTransporter({
      sendMail: async () => {
        const err = new Error('535-5.7.8 Username and Password not accepted');
        err.code = 'EAUTH';
        throw err;
      },
    });
    const authFailRes = await mailer.sendMail({
      to: 'user@example.com',
      subject: 'Auth failure test',
      text: 'Test body',
    });
    assert(authFailRes.sent === false, 'SMTP auth failure returns sent=false');
    assert(authFailRes.deliveryStatus === 'failed', 'SMTP auth failure sets deliveryStatus="failed"');
    assert(authFailRes.provider === 'smtp', 'Provider remains "smtp" on failure');
    assert(authFailRes.reason.includes('535-5.7.8'), 'Failure reason preserved safely');

    mailer.setMockSmtpTransporter({
      sendMail: async (payload) => ({
        messageId: '<rejected_msg@gmail.com>',
        accepted: [],
        rejected: [payload.to],
      }),
    });
    const rejectedRes = await mailer.sendMail({
      to: 'bounced@example.com',
      subject: 'Rejected recipient test',
      text: 'Test body',
    });
    assert(rejectedRes.sent === false && rejectedRes.deliveryStatus === 'failed', 'SMTP rejected recipient never claims sent');

    // -----------------------------------------------------------------
    // TEST 4: Missing SMTP Environment Variables
    // -----------------------------------------------------------------
    console.log('\n--- TEST 4: Missing SMTP Env Fallback ---');
    mailer.setMockSmtpTransporter(null);
    delete process.env.SMTP_HOST;
    delete process.env.SMTP_PORT;
    delete process.env.SMTP_USER;
    delete process.env.SMTP_PASS;
    delete process.env.EMAIL_FROM;

    assert(mailer.isSmtpConfigured() === false, 'isSmtpConfigured returns false when env vars are missing');
    assert(mailer.getSmtpTransporter() === null, 'getSmtpTransporter returns null when unconfigured');

    const simRes = await mailer.sendInvitationEmail({
      recipientEmail: 'dev@example.com',
      organisationName: 'Local Org',
      inviterName: 'Dev Owner',
      role: 'member',
      inviteToken: rawToken,
    });
    assert(simRes.sent === false, 'Simulation fallback never falsely marks email as sent');
    assert(simRes.deliveryStatus === 'simulated_dev_log', 'deliveryStatus is "simulated_dev_log"');
    assert(simRes.reason === 'SMTP_NOT_CONFIGURED', 'Reason is SMTP_NOT_CONFIGURED');

    // -----------------------------------------------------------------
    // TEST 5-10: End-to-End Invitation Workflow When SMTP Delivery Fails
    // -----------------------------------------------------------------
    console.log('\n--- TEST 5-10: Invite Creation on SMTP Failure, Copy Link, Expiry & Acceptance ---');
    const regOwner = await jsonRequest(baseUrl, 'POST', '/api/auth/register', {
      name: 'SMTP Audit Owner',
      email: 'smtp_owner@test.local',
      password: 'Password123!',
      organisationName: 'SMTP Corp',
    });
    assert(regOwner.statusCode === 201, 'Owner registered');
    const ownerToken = regOwner.body.token;
    const orgId = regOwner.body.organisation.id;

    // Force SMTP delivery failure during POST /invitations
    process.env.SMTP_HOST = 'smtp.gmail.com';
    process.env.SMTP_PORT = '465';
    process.env.SMTP_SECURE = 'true';
    process.env.SMTP_USER = 'teamflow.sender@gmail.com';
    process.env.SMTP_PASS = 'mock-app-pass';
    process.env.CLIENT_URL = 'https://teamflow-web.onrender.com';
    mailer.setMockSmtpTransporter({
      sendMail: async () => {
        throw new Error('ETIMEDOUT: Gmail SMTP connection timed out');
      },
    });

    const inviteCreateRes = await jsonRequest(
      baseUrl,
      'POST',
      `/api/orgs/${orgId}/invitations`,
      { email: 'invitee_smtp@test.local', role: 'manager' },
      { Authorization: `Bearer ${ownerToken}` }
    );

    assert(inviteCreateRes.statusCode === 201, 'Invitation still created (201) when SMTP fails');
    assert(inviteCreateRes.body.emailSent === false, 'Response accurately reports emailSent=false on SMTP failure');
    assert(inviteCreateRes.body.emailDelivery?.deliveryStatus === 'failed', 'Response includes emailDelivery failed status');
    assert(Boolean(inviteCreateRes.body.inviteToken), 'Raw inviteToken returned for manual copy-link fallback');
    assert(
      inviteCreateRes.body.inviteUrl === `https://teamflow-web.onrender.com/invite/${inviteCreateRes.body.inviteToken}`,
      'Copy-link inviteUrl uses configured CLIENT_URL cleanly even on SMTP failure'
    );

    // Verify token works & acceptance creates membership with invited manager role
    const verifyInviteRes = await jsonRequest(
      baseUrl,
      'GET',
      `/api/invitations/${inviteCreateRes.body.inviteToken}`
    );
    assert(verifyInviteRes.statusCode === 200 && verifyInviteRes.body.valid === true, 'Invite token created during SMTP failure verifies cleanly');
    assert(verifyInviteRes.body.role === 'manager', 'Verified role matches invited manager role');

    const acceptRes = await jsonRequest(
      baseUrl,
      'POST',
      `/api/invitations/${inviteCreateRes.body.inviteToken}/accept`,
      { name: 'Joined Manager', password: 'Password123!' }
    );
    assert(acceptRes.statusCode === 200, 'Invitee can accept invitation via fallback link');
    assert(acceptRes.body.organisation?.role === 'manager', 'Joined user assigned exact invited "manager" role');

    const membershipDoc = await Membership.findOne({ orgId, userId: acceptRes.body.user.id });
    assert(Boolean(membershipDoc) && membershipDoc.role === 'manager', 'Membership document saved with role="manager"');

    // Verify expired invitation rejection still enforced
    const expiredRawToken = crypto.randomBytes(32).toString('hex');
    const expiredTokenHash = crypto.createHash('sha256').update(expiredRawToken).digest('hex');
    await Invitation.create({
      orgId,
      email: 'expired_smtp@test.local',
      role: 'member',
      tokenHash: expiredTokenHash,
      invitedBy: regOwner.body.user.id,
      status: 'pending',
      expiresAt: new Date(Date.now() - 60000),
    });

    const expiredVerify = await jsonRequest(baseUrl, 'GET', `/api/invitations/${expiredRawToken}`);
    assert(expiredVerify.statusCode === 400, 'Expired invitation still rejected cleanly with 400');

    console.log('\n======================================================');
    console.log(`✅ ALL ${passedTests}/${totalTests} SMTP EMAIL TESTS PASSED!`);
    console.log('======================================================\n');
  } finally {
    mailer.setMockSmtpTransporter(null);
    for (const k of Object.keys(process.env)) {
      if (!(k in originalEnv)) delete process.env[k];
    }
    Object.assign(process.env, originalEnv);
    await new Promise((r) => server.close(r));
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
}

runTests().catch((err) => {
  console.error('\n❌ SMTP email test suite failed:', err);
  process.exit(1);
});
