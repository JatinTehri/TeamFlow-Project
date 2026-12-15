const crypto = require('crypto');
const nodemailer = require('nodemailer');
const { getClientUrl, buildInvitationUrl } = require('../config/env');

/**
 * Escape HTML special characters before interpolating user/org/project data into HTML emails.
 */
const escapeHtml = (value) => {
  if (value === undefined || value === null) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
};

/**
 * mailer.js
 * ─────────
 * Email notification service for TeamFlow powered by Nodemailer + SMTP (Gmail SMTP in production).
 * Handles task assignment alerts and workspace invitation emails.
 *
 * Delivery Behavior:
 * 1. SMTP / Nodemailer when SMTP credentials (SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS) are configured.
 * 2. Development console simulation fallback when SMTP is not configured.
 *
 * Rules:
 * - Non-blocking: failures never break or roll back business transactions (e.g. invitation creation).
 * - Security: SMTP credentials and raw invitation tokens are never leaked to logs.
 * - Consistent return structure across all delivery channels.
 */

// Cached Nodemailer transporter instance to reuse connections cleanly
let smtpTransporter = null;
let lastSmtpSignature = null;

// Mock hook for deterministic automated testing
let mockSmtpTransporter = null;

/**
 * Parses current SMTP environment configuration cleanly.
 */
const getSmtpConfig = () => {
  const host = (process.env.SMTP_HOST || '').trim();
  const port = Number(process.env.SMTP_PORT);
  const hasExplicitSecure =
    process.env.SMTP_SECURE !== undefined && String(process.env.SMTP_SECURE).trim() !== '';
  const secure = hasExplicitSecure
    ? String(process.env.SMTP_SECURE).trim().toLowerCase() === 'true'
    : port === 465;
  const user = (process.env.SMTP_USER || '').trim();
  const pass = process.env.SMTP_PASS || '';

  return { host, port, secure, user, pass };
};

/**
 * Check if SMTP credentials are configured.
 */
const isSmtpConfigured = () => {
  const { host, port, user, pass } = getSmtpConfig();
  return Boolean(host && Number.isFinite(port) && port > 0 && user && pass);
};

/**
 * Resolve sender identity from EMAIL_FROM / SMTP_FROM / SMTP_USER.
 */
const getFromAddress = () => {
  const explicitFrom = (process.env.EMAIL_FROM || process.env.SMTP_FROM || '').trim();
  if (explicitFrom) return explicitFrom;

  const smtpUser = (process.env.SMTP_USER || '').trim();
  if (smtpUser) return `TeamFlow <${smtpUser}>`;

  return 'TeamFlow <no-reply@teamflow.local>';
};

/**
 * Get or initialize reusable Nodemailer SMTP transporter.
 */
const getSmtpTransporter = () => {
  if (mockSmtpTransporter) {
    return mockSmtpTransporter;
  }
  if (!isSmtpConfigured()) return null;

  const { host, port, secure, user, pass } = getSmtpConfig();
  const passHash = crypto.createHash('sha256').update(pass).digest('hex');
  const configSignature = `${host}:${port}:${secure}:${user}:${passHash}`;

  if (smtpTransporter && lastSmtpSignature === configSignature) {
    return smtpTransporter;
  }

  try {
    smtpTransporter = nodemailer.createTransport({
      host,
      port,
      secure,
      auth: {
        user,
        pass,
      },
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 15000,
    });
    lastSmtpSignature = configSignature;
    return smtpTransporter;
  } catch (err) {
    console.error('[Mailer] Could not initialize SMTP transporter:', err.message);
    return null;
  }
};

/**
 * Verify SMTP server connectivity & authentication without sending an email.
 */
const verifySmtpConnection = async () => {
  const transporter = getSmtpTransporter();
  if (!transporter) {
    return { verified: false, reason: 'SMTP_NOT_CONFIGURED' };
  }
  if (typeof transporter.verify !== 'function') {
    return { verified: true };
  }
  try {
    await transporter.verify();
    return { verified: true };
  } catch (err) {
    console.error('[Mailer] SMTP verification failed:', err.message);
    return { verified: false, reason: err.message };
  }
};

/**
 * Set mock SMTP transporter for unit & integration testing.
 */
const setMockSmtpTransporter = (mockTransporter) => {
  mockSmtpTransporter = mockTransporter;
  if (!mockTransporter) {
    smtpTransporter = null;
    lastSmtpSignature = null;
  }
};

/**
 * Send an email message via Nodemailer SMTP (or dev console simulation when unconfigured).
 *
 * @param {Object} options
 * @param {string|string[]} options.to - Recipient email address(es)
 * @param {string} options.subject - Subject line
 * @param {string} options.text - Plain text content
 * @param {string} [options.html] - Optional HTML formatted content
 * @returns {Promise<{ sent: boolean, reason?: string, messageId?: string, deliveryStatus: string, provider: string }>}
 */
const sendMail = async ({ to, subject, text, html }) => {
  // 1. SMTP / Nodemailer (when SMTP configuration exists or mock transporter is provided)
  if (isSmtpConfigured() || mockSmtpTransporter) {
    const transporter = getSmtpTransporter();
    const from = getFromAddress();

    if (!transporter) {
      return {
        sent: false,
        reason: 'Could not initialize SMTP transporter.',
        deliveryStatus: 'failed',
        provider: 'smtp',
      };
    }

    try {
      const info = await transporter.sendMail({
        from,
        to,
        subject,
        text,
        html: html || (text ? text.replace(/\n/g, '<br />') : undefined),
      });

      const rejectedList = Array.isArray(info?.rejected) ? info.rejected : [];
      const acceptedList = Array.isArray(info?.accepted) ? info.accepted : [];

      if (rejectedList.length > 0 && acceptedList.length === 0) {
        console.error(`[Mailer] SMTP server rejected recipient ${to}`);
        return {
          sent: false,
          reason: 'Recipient email address was rejected by the SMTP server.',
          deliveryStatus: 'failed',
          provider: 'smtp',
        };
      }

      if (!info?.messageId) {
        console.error(`[Mailer] SMTP server returned no messageId for ${to}`);
        return {
          sent: false,
          reason: 'SMTP server did not confirm message acceptance.',
          deliveryStatus: 'failed',
          provider: 'smtp',
        };
      }

      console.log(`[Mailer] Email accepted by SMTP for ${to} (MessageId: ${info.messageId})`);
      return {
        sent: true,
        messageId: info.messageId,
        deliveryStatus: 'accepted_by_smtp',
        provider: 'smtp',
      };
    } catch (error) {
      const codeSuffix = error?.code ? ` (${error.code})` : '';
      console.error(`[Mailer] Failed to send email via SMTP to ${to}${codeSuffix}:`, error.message);
      return {
        sent: false,
        reason: error.message || 'SMTP delivery failed',
        deliveryStatus: 'failed',
        provider: 'smtp',
      };
    }
  }

  // 2. Development Console Simulation Fallback (when SMTP credentials are absent)
  const fallbackFrom = getFromAddress();
  const safeConsoleBody = typeof text === 'string'
    ? text.replace(/(\/invite\/)[a-zA-Z0-9_-]+/g, '$1[REDACTED_TOKEN]')
    : '';

  console.log('\n--------------------------------------------------------------');
  console.log('📨 [TeamFlow Mailer (Dev Mode - SMTP Not Configured)]');
  console.log(`To:      ${to}`);
  console.log(`From:    ${fallbackFrom}`);
  console.log(`Subject: ${subject}`);
  console.log('Body:');
  console.log(safeConsoleBody);
  console.log('--------------------------------------------------------------\n');

  return {
    sent: false,
    reason: 'SMTP_NOT_CONFIGURED',
    deliveryStatus: 'simulated_dev_log',
    provider: 'simulated',
  };
};

/**
 * Send task assignment notification to an employee.
 */
const sendTaskAssignmentEmail = async ({
  recipientEmail,
  recipientName,
  taskTitle,
  projectName,
  taskDescription = '',
  dueDate = null,
  priority = 'Medium',
  taskId,
  projectId,
}) => {
  const clientUrl = getClientUrl() || 'http://localhost:5173';
  const taskUrl = `${clientUrl}/projects/${projectId}?task=${taskId}`;
  const formattedDueDate = dueDate ? new Date(dueDate).toISOString().split('T')[0] : 'None set';

  const subject = `New task assigned to you — ${taskTitle}`;

  const text = `Hello ${recipientName || 'Team Member'},

You have been assigned to the following task in TeamFlow:

Project:     ${projectName}
Task:        ${taskTitle}
Priority:    ${priority}
Due Date:    ${formattedDueDate}
${taskDescription ? `Description: ${taskDescription}\n` : ''}
Please log in to TeamFlow to view the task and update its status as you work.

Open Task: ${taskUrl}

Regards,
TeamFlow`;

  const safeRecipientName = escapeHtml(recipientName || 'Team Member');
  const safeProjectName = escapeHtml(projectName);
  const safeTaskTitle = escapeHtml(taskTitle);
  const safePriority = escapeHtml(priority);
  const safeDueDate = escapeHtml(formattedDueDate);
  const safeDescription = taskDescription ? escapeHtml(taskDescription) : '';
  const safeTaskUrl = escapeHtml(taskUrl);

  const html = `
<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1px solid #E2E8F0; border-radius: 12px; color: #1E202A;">
  <div style="border-bottom: 2px solid #5B4BDB; padding-bottom: 12px; margin-bottom: 20px;">
    <h2 style="color: #5B4BDB; margin: 0; font-size: 20px;">TeamFlow</h2>
  </div>

  <p style="font-size: 15px; margin-bottom: 16px;">Hello <strong>${safeRecipientName}</strong>,</p>

  <p style="font-size: 14px; color: #475569; margin-bottom: 20px;">You have been assigned to the following task:</p>

  <div style="background-color: #F8FAFC; border: 1px solid #E2E8F0; border-radius: 8px; padding: 16px; margin-bottom: 24px;">
    <p style="margin: 6px 0; font-size: 14px;"><strong>Project:</strong> ${safeProjectName}</p>
    <p style="margin: 6px 0; font-size: 14px;"><strong>Task:</strong> ${safeTaskTitle}</p>
    <p style="margin: 6px 0; font-size: 14px;"><strong>Priority:</strong> <span style="display: inline-block; padding: 2px 8px; border-radius: 12px; font-size: 12px; background: #EEEDFD; color: #5B4BDB; font-weight: 600;">${safePriority}</span></p>
    <p style="margin: 6px 0; font-size: 14px;"><strong>Due Date:</strong> ${safeDueDate}</p>
    ${safeDescription ? `<p style="margin: 6px 0; font-size: 14px;"><strong>Description:</strong> ${safeDescription}</p>` : ''}
  </div>

  <p style="font-size: 14px; color: #475569; margin-bottom: 24px;">Please log in to TeamFlow to view the task and update its status as you make progress.</p>

  <div style="margin-bottom: 24px;">
    <a href="${safeTaskUrl}" style="background-color: #5B4BDB; color: #ffffff; padding: 10px 20px; border-radius: 8px; text-decoration: none; font-size: 14px; font-weight: 600; display: inline-block;">Open Task in TeamFlow</a>
  </div>

  <hr style="border: none; border-top: 1px solid #E2E8F0; margin: 24px 0;" />
  <p style="font-size: 12px; color: #94A3B8; margin: 0;">Regards,<br /><strong>TeamFlow SaaS</strong></p>
</div>`;

  return sendMail({
    to: recipientEmail,
    subject,
    text,
    html,
  });
};

/**
 * Send workspace invitation email to a prospective employee.
 */
const sendInvitationEmail = async ({
  recipientEmail,
  organisationName,
  inviterName,
  role,
  inviteToken,
}) => {
  let inviteUrl;
  try {
    inviteUrl = buildInvitationUrl(inviteToken, { allowLocalhostInProduction: false });
  } catch (configError) {
    console.error('[Mailer] Refusing to send invitation email with invalid production URL:', configError.message);
    return {
      sent: false,
      provider: 'configuration',
      reason: configError.message,
      deliveryStatus: 'failed',
    };
  }

  const subject = `You've been invited to join ${organisationName} on TeamFlow`;

  const text = `Hello,

${inviterName || 'An administrator'} has invited you to join ${organisationName} on TeamFlow as a ${role}.

Click the button below to accept the invitation and join the workspace:

${inviteUrl}

This invitation expires in 7 days.

If you were not expecting this invitation, you can ignore this email.

Regards,
TeamFlow Team`;

  const safeInviterName = escapeHtml(inviterName || 'An administrator');
  const safeOrgName = escapeHtml(organisationName);
  const safeRole = escapeHtml(role);
  const safeInviteUrl = escapeHtml(inviteUrl);

  const html = `
<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 28px; border: 1px solid #E2E8F0; border-radius: 16px; background-color: #FFFFFF; color: #0F172A;">
  <div style="border-bottom: 2px solid #2563EB; padding-bottom: 16px; margin-bottom: 24px; display: flex; align-items: center;">
    <h2 style="color: #2563EB; margin: 0; font-size: 22px; font-weight: 800; letter-spacing: -0.5px;">TeamFlow</h2>
  </div>

  <p style="font-size: 15px; font-weight: 600; color: #0F172A; margin-bottom: 14px;">Hello,</p>

  <p style="font-size: 14px; line-height: 1.6; color: #334155; margin-bottom: 20px;">
    <strong>${safeInviterName}</strong> has invited you to join <strong>${safeOrgName}</strong> on TeamFlow as a <strong>${safeRole}</strong>.
  </p>

  <p style="font-size: 14px; color: #475569; margin-bottom: 24px;">
    Click the button below to accept the invitation and join the workspace:
  </p>

  <div style="margin-bottom: 28px;">
    <a href="${safeInviteUrl}" style="background-color: #2563EB; color: #ffffff; padding: 13px 26px; border-radius: 10px; text-decoration: none; font-size: 14px; font-weight: 700; display: inline-block; box-shadow: 0 2px 4px rgba(37,99,235,0.2);">Accept Invitation</a>
  </div>

  <div style="background-color: #F8FAFC; border: 1px solid #E2E8F0; border-radius: 10px; padding: 14px; margin-bottom: 24px;">
    <p style="font-size: 12px; color: #64748B; margin: 0 0 6px 0;">If the button above does not work, copy and paste this link into your browser:</p>
    <a href="${safeInviteUrl}" style="font-size: 11px; color: #2563EB; word-break: break-all;">${safeInviteUrl}</a>
  </div>

  <p style="font-size: 12px; color: #64748B; margin-bottom: 8px;">
    This invitation expires in 7 days.
  </p>
  <p style="font-size: 12px; color: #94A3B8; margin-bottom: 24px;">
    If you were not expecting this invitation, you can ignore this email.
  </p>

  <hr style="border: none; border-top: 1px solid #E2E8F0; margin: 24px 0;" />
  <p style="font-size: 12px; color: #64748B; margin: 0;">
    Regards,<br />
    <strong style="color: #0F172A;">TeamFlow Team</strong>
  </p>
</div>`;

  return sendMail({
    to: recipientEmail,
    subject,
    text,
    html,
  });
};

module.exports = {
  sendMail,
  sendTaskAssignmentEmail,
  sendInvitationEmail,
  isSmtpConfigured,
  getSmtpConfig,
  getSmtpTransporter,
  verifySmtpConnection,
  getFromAddress,
  setMockSmtpTransporter,
};
