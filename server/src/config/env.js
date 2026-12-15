/**
 * Environment Configuration and Validation
 * ----------------------------------------
 * Validates that all mission-critical environment variables are defined.
 * Fails fast with a helpful, descriptive error message if any are missing.
 * Prevents insecure defaults (such as hardcoded JWT secrets) in production.
 */

const requiredEnvVars = [
  'MONGODB_URI',
  'JWT_SECRET',
];

const LOCALHOST_URL_REGEX = /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?(\/|$)/i;

const normalizeBaseUrl = (value) =>
  typeof value === 'string' ? value.trim().replace(/\/+$/, '') : '';

const isLocalhostUrl = (url) => LOCALHOST_URL_REGEX.test(normalizeBaseUrl(url));

/**
 * Resolves the configured frontend base URL.
 * Prioritizes CLIENT_URL (project standard), falling back to FRONTEND_URL.
 * In development/test, defaults to http://localhost:5173 if unset.
 */
const getClientUrl = ({ allowLocalhostInProduction = true } = {}) => {
  const clientUrl = normalizeBaseUrl(process.env.CLIENT_URL);
  const frontendUrl = normalizeBaseUrl(process.env.FRONTEND_URL);
  const isProd = process.env.NODE_ENV === 'production';

  let resolved = '';
  if (clientUrl && !isLocalhostUrl(clientUrl)) {
    resolved = clientUrl;
  } else if (frontendUrl && !isLocalhostUrl(frontendUrl)) {
    resolved = frontendUrl;
  } else {
    resolved = clientUrl || frontendUrl || (isProd ? '' : 'http://localhost:5173');
  }

  if (isProd && !allowLocalhostInProduction) {
    if (!resolved) {
      throw new Error(
        'CLIENT_URL must be configured to a public frontend URL in production for invitation links.'
      );
    }
    if (isLocalhostUrl(resolved)) {
      throw new Error(
        'CLIENT_URL cannot point to localhost or 127.0.0.1 in production emails.'
      );
    }
  }

  return resolved;
};

/**
 * Builds an invitation acceptance link using the configured CLIENT_URL.
 */
const buildInvitationUrl = (token, options = {}) => {
  const baseUrl = getClientUrl(options);
  if (!baseUrl) {
    return `/invite/${token}`;
  }
  return `${baseUrl}/invite/${token}`;
};

const validateEnv = () => {
  const missing = [];

  for (const envVar of requiredEnvVars) {
    if (!process.env[envVar] || process.env[envVar].trim() === '') {
      missing.push(envVar);
    }
  }

  if (missing.length > 0) {
    console.error('\n======================================================');
    console.error(' [CRITICAL ERROR] Missing required environment variables:');
    missing.forEach((v) => console.error(`   - ${v}`));
    console.error(' Please define these in your server/.env file.');
    console.error(' Refer to server/.env.example for guidance.');
    console.error('======================================================\n');
    process.exit(1);
  }

  // Security check: Block insecure placeholder secrets in production
  if (
    process.env.NODE_ENV === 'production' &&
    process.env.JWT_SECRET.includes('teamflow_super_secret')
  ) {
    console.error('\n======================================================');
    console.error(' [SECURITY ERROR] Insecure JWT_SECRET detected in production!');
    console.error(' Please set a strong, unique JWT_SECRET in server/.env.');
    console.error('======================================================\n');
    process.exit(1);
  }

  if (process.env.NODE_ENV === 'production') {
    try {
      getClientUrl({ allowLocalhostInProduction: false });
    } catch (err) {
      console.warn(`\n[Config Warning] ${err.message}\n`);
    }
  }
};

module.exports = {
  validateEnv,
  getClientUrl,
  buildInvitationUrl,
  isLocalhostUrl,
  normalizeBaseUrl,
};
