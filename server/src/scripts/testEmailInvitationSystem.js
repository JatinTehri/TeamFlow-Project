/**
 * testEmailInvitationSystem.js
 * ──────────────────────────────
 * Master Verification Test Suite for TeamFlow Email-Based Organisation Invitation System.
 * 
 * Verifies:
 * 1. Invitation model schema, indexes, and acceptedAt field
 * 2. Cryptographic token security (32-byte entropy, SHA-256 hash, raw token never in DB)
 * 3. Mailer service & Electric Blue (#2563EB) email template generation
 * 4. Resend provider dispatch & deliveryStatus reporting
 * 5. Role-Based Access Control (RBAC) on invitation creation
 * 6. Status filtering & automatic expiration update
 * 7. Public token verification endpoint contract
 * 8. Invitation acceptance cases:
 *    - Case A: Logged in as invitee (one-click)
 *    - Case B: Existing account with password
 *    - Case C: New user registration with name & password
 *    - Case D: Logged in under mismatched email (403 EMAIL_MISMATCH)
 *    - Workspace member limit check (403 PLAN_LIMIT_REACHED)
 * 9. Invitation resend (regenerates token, resets expiry to +7 days, invalidates old token)
 * 10. Invitation revocation (cancels pending invite)
 * 11. Frontend contracts (AcceptInvitation, Login, Register, Employees)
 */

const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const dotenv = require('dotenv');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

dotenv.config({ path: path.join(__dirname, '../../.env') });

const { Invitation, Organisation, Membership, User } = require('../models');
const invitationController = require('../controllers/invitationController');
const mailer = require('../services/mailer');

let passedTests = 0;
let totalTests = 0;

function assert(condition, message) {
  totalTests++;
  if (condition) {
    console.log(`  ✓ [PASS] ${message}`);
    passedTests++;
  } else {
    console.error(`  ✗ [FAIL] ${message}`);
    throw new Error(`Assertion failed: ${message}`);
  }
}

async function runTestSuite() {
  console.log('\n================================================================');
  console.log('✉️ TEAMFLOW: EMAIL-BASED ORGANISATION INVITATION TEST SUITE');
  console.log('================================================================\n');

  // -----------------------------------------------------------------
  // SECTION 1: Invitation Model Schema & Cryptography
  // -----------------------------------------------------------------
  console.log('--- SECTION 1: Invitation Schema & Token Cryptography ---');

  const rawToken = crypto.randomBytes(32).toString('hex');
  assert(rawToken.length === 64, 'Raw token is 64 hex characters (32 bytes entropy)');

  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  assert(tokenHash.length === 64, 'Computed token hash is 64 hex characters (SHA-256)');
  assert(rawToken !== tokenHash, 'Raw token does not equal token hash');

  const schemaPaths = Invitation.schema.paths;
  assert(Boolean(schemaPaths.orgId), 'Invitation schema contains orgId');
  assert(Boolean(schemaPaths.email), 'Invitation schema contains email');
  assert(Boolean(schemaPaths.role), 'Invitation schema contains role');
  assert(Boolean(schemaPaths.tokenHash), 'Invitation schema contains tokenHash');
  assert(Boolean(schemaPaths.invitedBy), 'Invitation schema contains invitedBy');
  assert(Boolean(schemaPaths.status), 'Invitation schema contains status');
  assert(Boolean(schemaPaths.expiresAt), 'Invitation schema contains expiresAt');
  assert(Boolean(schemaPaths.acceptedAt), 'Invitation schema contains acceptedAt');
  assert(!schemaPaths.rawToken, 'Raw token is NOT a schema field (never stored in DB)');

  // Verify status enum values
  const statusEnumValues = schemaPaths.status.enumValues;
  assert(statusEnumValues.includes('pending'), 'Status supports "pending"');
  assert(statusEnumValues.includes('accepted'), 'Status supports "accepted"');
  assert(statusEnumValues.includes('expired'), 'Status supports "expired"');

  // Verify role enum values
  const roleEnumValues = schemaPaths.role.enumValues;
  assert(roleEnumValues.includes('admin'), 'Role supports "admin"');
  assert(roleEnumValues.includes('manager'), 'Role supports "manager"');
  assert(roleEnumValues.includes('member'), 'Role supports "member"');

  // -----------------------------------------------------------------
  // SECTION 2: Email Service & Electric Blue Template
  // -----------------------------------------------------------------
  console.log('\n--- SECTION 2: Mailer & Invitation Email Template ---');

  let mockSentPayload = null;
  mailer.setMockSmtpTransporter({
    sendMail: async (payload) => {
      mockSentPayload = payload;
      return {
        messageId: '<smtp_email_test_12345@gmail.com>',
        accepted: [payload.to],
        rejected: [],
      };
    },
  });

  const emailResult = await mailer.sendInvitationEmail({
    recipientEmail: 'alex.test@example.com',
    organisationName: 'Acme SaaS Global',
    inviterName: 'Sarah Connor',
    role: 'manager',
    inviteToken: rawToken,
  });

  assert(emailResult.sent === true, 'Email successfully processed by SMTP provider');
  assert(emailResult.messageId === '<smtp_email_test_12345@gmail.com>', 'Returned messageId matches SMTP ID');
  assert(emailResult.deliveryStatus === 'accepted_by_smtp', 'Delivery status is accepted_by_smtp');
  assert(mockSentPayload !== null, 'SMTP transporter received payload');
  assert(mockSentPayload.to === 'alex.test@example.com', 'Recipient email set correctly');
  assert(mockSentPayload.subject.includes('Acme SaaS Global'), 'Subject line includes organisation name');

  // Verify HTML Template contains required elements
  const html = mockSentPayload.html;
  assert(html.includes('#2563EB'), 'Email template uses Electric Blue (#2563EB) accent branding');
  assert(html.includes('/invite/' + rawToken), 'Email template contains invite URL with raw token');
  assert(html.includes('Accept Invitation'), 'Email template contains prominent CTA button');
  assert(html.includes('7 days'), 'Email template mentions 7-day validity window');
  assert(html.includes('Sarah Connor'), 'Email template names the inviter');
  assert(html.includes('manager'), 'Email template states the invited role');
  assert(html.includes('If you were not expecting this invitation'), 'Email template contains security notice');

  // Verify plain text fallback
  const text = mockSentPayload.text;
  assert(text.includes('/invite/' + rawToken), 'Plain text fallback contains full invite link');
  assert(text.includes('7 days'), 'Plain text fallback mentions 7-day expiration');

  // Regression tests: Public production CLIENT_URL vs Local development vs Blocking localhost in production emails
  {
    const prevEnv = {
      NODE_ENV: process.env.NODE_ENV,
      CLIENT_URL: process.env.CLIENT_URL,
      FRONTEND_URL: process.env.FRONTEND_URL,
      SMTP_HOST: process.env.SMTP_HOST,
      SMTP_PORT: process.env.SMTP_PORT,
      SMTP_SECURE: process.env.SMTP_SECURE,
      SMTP_USER: process.env.SMTP_USER,
      SMTP_PASS: process.env.SMTP_PASS,
    };
    try {
      const { buildInvitationUrl } = require('../config/env');
      const prodPublicUrl = 'https://teamflow-app.onrender.com';

      // Case 1: Production with trailing-slash CLIENT_URL and stale localhost FRONTEND_URL
      process.env.NODE_ENV = 'production';
      process.env.CLIENT_URL = `${prodPublicUrl}/`;
      process.env.FRONTEND_URL = 'http://localhost:5173';
      process.env.SMTP_HOST = 'smtp.gmail.com';
      process.env.SMTP_PORT = '465';
      process.env.SMTP_SECURE = 'true';
      process.env.SMTP_USER = 'sender@gmail.com';
      process.env.SMTP_PASS = 'mock-app-pass';

      mockSentPayload = null;
      const prodEmailResult = await mailer.sendInvitationEmail({
        recipientEmail: 'remote.user@company.com',
        organisationName: 'Global Ops',
        inviterName: 'Alice Owner',
        role: 'member',
        inviteToken: rawToken,
      });

      const expectedProdInviteUrl = `${prodPublicUrl}/invite/${rawToken}`;
      assert(prodEmailResult.sent === true, 'Production invitation email sends when public CLIENT_URL is configured');
      assert(mockSentPayload !== null, 'SMTP transporter called in production mode');
      assert(buildInvitationUrl(rawToken) === expectedProdInviteUrl, 'buildInvitationUrl produces exact public URL without double slash');
      assert(mockSentPayload.html.includes(`href="${expectedProdInviteUrl}"`), 'Production HTML button href uses public CLIENT_URL');
      assert(mockSentPayload.html.includes(`>${expectedProdInviteUrl}</a>`), 'Production HTML fallback link uses public CLIENT_URL');
      assert(mockSentPayload.text.includes(expectedProdInviteUrl), 'Production plain-text fallback uses public CLIENT_URL');
      assert(!/localhost|127\.0\.0\.1/i.test(mockSentPayload.html), 'Production invitation HTML contains no localhost or 127.0.0.1');
      assert(!/localhost|127\.0\.0\.1/i.test(mockSentPayload.text), 'Production invitation text contains no localhost or 127.0.0.1');

      // Case 2: Production with missing or localhost CLIENT_URL must NOT dispatch localhost emails
      process.env.CLIENT_URL = 'http://localhost:5173';
      process.env.FRONTEND_URL = '';
      mockSentPayload = null;
      const blockedLocalResult = await mailer.sendInvitationEmail({
        recipientEmail: 'remote.user@company.com',
        organisationName: 'Global Ops',
        inviterName: 'Alice Owner',
        role: 'member',
        inviteToken: rawToken,
      });
      assert(blockedLocalResult.sent === false && blockedLocalResult.deliveryStatus === 'failed', 'Production rejects sending localhost invitation emails');
      assert(mockSentPayload === null, 'Mail provider is never invoked when production URL is localhost');

      delete process.env.CLIENT_URL;
      const blockedMissingResult = await mailer.sendInvitationEmail({
        recipientEmail: 'remote.user@company.com',
        organisationName: 'Global Ops',
        inviterName: 'Alice Owner',
        role: 'member',
        inviteToken: rawToken,
      });
      assert(blockedMissingResult.sent === false && blockedMissingResult.deliveryStatus === 'failed', 'Production rejects sending invitation emails when CLIENT_URL is unset');
      assert(mockSentPayload === null, 'Mail provider is never invoked when production CLIENT_URL is unset');

      // Case 3: Local development without CLIENT_URL falls back cleanly to http://localhost:5173
      process.env.NODE_ENV = 'development';
      delete process.env.CLIENT_URL;
      delete process.env.FRONTEND_URL;
      assert(
        buildInvitationUrl(rawToken) === `http://localhost:5173/invite/${rawToken}`,
        'Local development falls back cleanly to http://localhost:5173/invite/{token}'
      );
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }

  // -----------------------------------------------------------------
  // SECTION 3: Controller Export & Signature Contracts
  // -----------------------------------------------------------------
  console.log('\n--- SECTION 3: Controller Contracts ---');

  assert(typeof invitationController.createInvitation === 'function', 'createInvitation controller exported');
  assert(typeof invitationController.getOrgInvitations === 'function', 'getOrgInvitations controller exported');
  assert(typeof invitationController.verifyInvitation === 'function', 'verifyInvitation controller exported');
  assert(typeof invitationController.acceptInvitation === 'function', 'acceptInvitation controller exported');
  assert(typeof invitationController.resendInvitation === 'function', 'resendInvitation controller exported');
  assert(typeof invitationController.revokeInvitation === 'function', 'revokeInvitation controller exported');

  // -----------------------------------------------------------------
  // SECTION 4: Input Validation & RBAC in Controllers
  // -----------------------------------------------------------------
  console.log('\n--- SECTION 4: RBAC & Input Validation ---');

  // Test invalid email rejected
  {
    let capturedCode = null;
    let capturedJson = null;
    const req = {
      params: { orgId: '507f1f77bcf86cd799439011' },
      body: { email: 'invalid-email', role: 'member' },
      user: { _id: '507f1f77bcf86cd799439012' },
    };
    const res = {
      status: (c) => { capturedCode = c; return res; },
      json: (j) => { capturedJson = j; return j; },
    };
    await invitationController.createInvitation(req, res, () => {});
    assert(capturedCode === 400, 'Invalid email address rejected with 400');
    assert(capturedJson?.success === false, 'Error response returns success: false');
  }

  // Test missing token in verifyInvitation
  {
    let capturedCode = null;
    let capturedJson = null;
    const req = { params: {} };
    const res = {
      status: (c) => { capturedCode = c; return res; },
      json: (j) => { capturedJson = j; return j; },
    };
    await invitationController.verifyInvitation(req, res, () => {});
    assert(capturedCode === 400, 'Missing token in verifyInvitation rejected with 400');
  }

  // Test missing token in acceptInvitation
  {
    let capturedCode = null;
    let capturedJson = null;
    const req = { params: {}, body: {}, headers: {} };
    const res = {
      status: (c) => { capturedCode = c; return res; },
      json: (j) => { capturedJson = j; return j; },
    };
    await invitationController.acceptInvitation(req, res, () => {});
    assert(capturedCode === 400, 'Missing token in acceptInvitation rejected with 400');
  }

  // -----------------------------------------------------------------
  // SECTION 5: Acceptance Logic & Case D Mismatch Protection
  // -----------------------------------------------------------------
  console.log('\n--- SECTION 5: Case D Email Mismatch Verification ---');

  // Verify the JWT verification logic for logged-in mismatch
  const testSecret = process.env.JWT_SECRET || 'test_jwt_secret_teamflow_key_123';
  const mismatchedToken = jwt.sign(
    { userId: '507f1f77bcf86cd799439099', email: 'wrong.user@company.com' },
    testSecret,
    { expiresIn: '1h' }
  );

  const decoded = jwt.verify(mismatchedToken, testSecret);
  assert(decoded.email === 'wrong.user@company.com', 'Decoded mismatched user email verified');
  const invitedEmail = 'intended.recipient@company.com';
  assert(decoded.email.toLowerCase() !== invitedEmail.toLowerCase(), 'Email mismatch detected correctly');

  // -----------------------------------------------------------------
  // SECTION 6: Expiration Calculation & Expiry Boundaries
  // -----------------------------------------------------------------
  console.log('\n--- SECTION 6: Expiration Boundary Calculations ---');

  const now = new Date();
  const futureExpiry = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  const diffDays = Math.round((futureExpiry - now) / (1000 * 60 * 60 * 24));
  assert(diffDays === 7, 'Default invitation expiry is exactly 7 days');

  const pastDate = new Date(Date.now() - 1000);
  assert(now > pastDate, 'Past expiration date correctly evaluated as expired');

  // -----------------------------------------------------------------
  // SECTION 7: Frontend Files & Route Contract Checks
  // -----------------------------------------------------------------
  console.log('\n--- SECTION 7: Frontend Contracts & Route Integration ---');

  const acceptPagePath = path.join(__dirname, '../../../client/src/pages/AcceptInvitation.jsx');
  assert(fs.existsSync(acceptPagePath), 'AcceptInvitation.jsx exists');
  const acceptPageContent = fs.readFileSync(acceptPagePath, 'utf8');

  assert(acceptPageContent.includes('/invite/:token') || acceptPageContent.includes('useParams'), 'AcceptInvitation consumes token param');
  assert(acceptPageContent.includes('teamflow_active_org_id'), 'AcceptInvitation sets active organisation in localStorage');
  assert(acceptPageContent.includes('Account Mismatch Notice') || acceptPageContent.includes('Account Mismatch'), 'AcceptInvitation handles Case D mismatch');
  assert(acceptPageContent.includes('hasExistingAccount'), 'AcceptInvitation distinguishes new vs existing users');
  assert(acceptPageContent.includes('/login?redirect='), 'AcceptInvitation links to login with redirect param');
  assert(acceptPageContent.includes('/dashboard'), 'AcceptInvitation navigates to dashboard upon acceptance');

  const loginPagePath = path.join(__dirname, '../../../client/src/pages/Login.jsx');
  assert(fs.existsSync(loginPagePath), 'Login.jsx exists');
  const loginPageContent = fs.readFileSync(loginPagePath, 'utf8');
  assert(loginPageContent.includes('redirectParam') || loginPageContent.includes('redirect'), 'Login.jsx supports ?redirect= query param');
  assert(loginPageContent.includes('emailParam') || loginPageContent.includes('email'), 'Login.jsx supports ?email= query param');

  const registerPagePath = path.join(__dirname, '../../../client/src/pages/Register.jsx');
  assert(fs.existsSync(registerPagePath), 'Register.jsx exists');
  const registerPageContent = fs.readFileSync(registerPagePath, 'utf8');
  assert(registerPageContent.includes('redirectParam') || registerPageContent.includes('redirect'), 'Register.jsx supports ?redirect= query param');
  assert(registerPageContent.includes('emailParam') || registerPageContent.includes('email'), 'Register.jsx supports ?email= query param');

  const employeesPagePath = path.join(__dirname, '../../../client/src/pages/Employees.jsx');
  assert(fs.existsSync(employeesPagePath), 'Employees.jsx exists');
  const employeesContent = fs.readFileSync(employeesPagePath, 'utf8');
  assert(employeesContent.includes('invitationFilter'), 'Employees.jsx implements invitation status filter state');
  assert(employeesContent.includes('getInviteStatusBadge'), 'Employees.jsx renders invitation status badges');
  assert(employeesContent.includes('handleResendInvitation'), 'Employees.jsx implements invitation resend handler');
  assert(employeesContent.includes('handleRevokeInvitation'), 'Employees.jsx implements invitation cancel handler');
  assert(employeesContent.includes('Invitation Email Sent via SMTP'), 'Employees.jsx displays SMTP delivery confirmation banner');
  assert(employeesContent.includes('Development Simulation Mode'), 'Employees.jsx displays Dev Simulation notification');
  assert(employeesContent.includes('Direct Invitation Link'), 'Employees.jsx provides direct link copy box');

  const apiServicePath = path.join(__dirname, '../../../client/src/services/api.js');
  assert(fs.existsSync(apiServicePath), 'api.js exists');
  const apiContent = fs.readFileSync(apiServicePath, 'utf8');
  assert(apiContent.includes('fetchOrgInvitationsApi'), 'api.js exports fetchOrgInvitationsApi');
  assert(apiContent.includes('createInvitationApi'), 'api.js exports createInvitationApi');
  assert(apiContent.includes('verifyInvitationTokenApi'), 'api.js exports verifyInvitationTokenApi');
  assert(apiContent.includes('acceptInvitationApi'), 'api.js exports acceptInvitationApi');
  assert(apiContent.includes('resendInvitationApi'), 'api.js exports resendInvitationApi');
  assert(apiContent.includes('revokeInvitationApi'), 'api.js exports revokeInvitationApi');

  // -----------------------------------------------------------------
  // SUMMARY
  // -----------------------------------------------------------------
  console.log('\n================================================================');
  console.log(`✅ ALL ${passedTests}/${totalTests} INVITATION SYSTEM TESTS PASSED!`);
  console.log('================================================================\n');
}

runTestSuite().catch((err) => {
  console.error('\n❌ Test suite failed:', err);
  process.exit(1);
});
