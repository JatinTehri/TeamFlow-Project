const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { Readable } = require('stream');
const cloudinary = require('../config/cloudinary');
const { isCloudinaryConfigured, configureCloudinary } = require('../config/cloudinary');

const AVATAR_FOLDER = 'teamflow/avatars';
const TASK_ATTACHMENT_FOLDER = 'teamflow/task-attachments';
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

let mockCloudinaryClient = null;
let mockFetchHandler = null;

/**
 * Inject a mock Cloudinary SDK client for automated tests without network calls.
 * Pass null to restore the real Cloudinary client.
 */
const setMockCloudinaryClient = (client, fetchHandler = null) => {
  mockCloudinaryClient = client;
  mockFetchHandler = fetchHandler;
};

const getActiveClient = () => {
  if (mockCloudinaryClient) {
    return mockCloudinaryClient;
  }
  configureCloudinary();
  return cloudinary;
};

const ensureCloudinaryAvailable = () => {
  if (!mockCloudinaryClient && !isCloudinaryConfigured()) {
    const err = new Error('Cloud file storage is not configured on the server.');
    err.statusCode = 503;
    throw err;
  }
};

/**
 * Determines the Cloudinary resource_type ('image' or 'raw') from MIME type / extension.
 * Documents (PDF, DOC, DOCX, XLS, XLSX) use 'raw' so original binary bytes & extensions
 * are preserved and downloadable without rasterization or PDF delivery restrictions.
 */
const getResourceTypeForFile = (mimeType = '', originalName = '') => {
  const ext = path.extname(originalName || '').toLowerCase();
  const normalizedMime = String(mimeType || '').toLowerCase();
  if (normalizedMime.startsWith('image/') || IMAGE_EXTENSIONS.has(ext)) {
    return 'image';
  }
  return 'raw';
};

/**
 * Generates a unique collision-safe public_id suffix.
 * For raw files, preserves the sanitized extension so raw URLs retain format context.
 */
const buildUniquePublicId = (prefix, originalName, resourceType) => {
  const ext = path.extname(originalName || '').toLowerCase().replace(/[^a-z0-9.]/g, '');
  const randomHash = crypto.randomBytes(12).toString('hex');
  const timestamp = Date.now();
  if (resourceType === 'raw' && ext) {
    return `${prefix}_${timestamp}_${randomHash}${ext}`;
  }
  return `${prefix}_${timestamp}_${randomHash}`;
};

/**
 * Uploads an in-memory Buffer to Cloudinary via upload_stream.
 */
const uploadBufferToCloudinary = (buffer, options = {}) => {
  ensureCloudinaryAvailable();

  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    const err = new Error('Uploaded file buffer is empty.');
    err.statusCode = 400;
    throw err;
  }

  const client = getActiveClient();

  return new Promise((resolve, reject) => {
    const uploadStream = client.uploader.upload_stream(options, (error, result) => {
      if (error) {
        const wrapped = new Error(error.message || 'Cloudinary upload failed.');
        wrapped.statusCode = error.http_code && error.http_code >= 400 && error.http_code < 600
          ? error.http_code
          : 502;
        return reject(wrapped);
      }

      if (!result || !result.secure_url || !result.public_id) {
        const wrapped = new Error('Cloudinary upload returned an incomplete response.');
        wrapped.statusCode = 502;
        return reject(wrapped);
      }

      return resolve({
        url: result.secure_url,
        publicId: result.public_id,
        resourceType: result.resource_type || options.resource_type || 'raw',
        bytes: result.bytes,
      });
    });

    Readable.from(buffer).pipe(uploadStream);
  });
};

/**
 * Uploads a user profile avatar buffer to Cloudinary folder `teamflow/avatars`.
 */
const uploadAvatarBuffer = async ({ buffer, originalName, mimeType }) => {
  const publicIdName = buildUniquePublicId('avatar', originalName, 'image');
  return uploadBufferToCloudinary(buffer, {
    folder: AVATAR_FOLDER,
    public_id: publicIdName,
    resource_type: 'image',
    type: 'upload',
    overwrite: false,
    use_filename: false,
    // Keep uploads safe; let frontend render responsively
    context: mimeType ? `mime=${mimeType}` : undefined,
  });
};

/**
 * Uploads a task attachment buffer to Cloudinary folder `teamflow/task-attachments`.
 */
const uploadTaskAttachmentBuffer = async ({ buffer, originalName, mimeType }) => {
  const resourceType = getResourceTypeForFile(mimeType, originalName);
  const publicIdName = buildUniquePublicId('att', originalName, resourceType);

  return uploadBufferToCloudinary(buffer, {
    folder: TASK_ATTACHMENT_FOLDER,
    public_id: publicIdName,
    resource_type: resourceType,
    type: 'upload',
    overwrite: false,
    use_filename: false,
  });
};

/**
 * Safely deletes a single Cloudinary asset by database-stored publicId & resourceType.
 * Never throws so caller cleanup/DB operations remain resilient; logs warnings on error.
 */
const deleteCloudinaryAsset = async (publicId, resourceType = 'raw') => {
  if (!publicId || typeof publicId !== 'string') {
    return { deleted: false, skipped: true };
  }

  if (!mockCloudinaryClient && !isCloudinaryConfigured()) {
    console.warn('[Cloudinary Cleanup Warning] Skipping delete; Cloudinary not configured.');
    return { deleted: false, skipped: true };
  }

  const client = getActiveClient();

  try {
    const res = await client.uploader.destroy(publicId, {
      resource_type: resourceType || 'raw',
      invalidate: true,
    });
    const ok = res?.result === 'ok' || res?.result === 'not found';
    if (!ok) {
      console.warn(`[Cloudinary Delete Warning] Asset ${publicId} returned result: ${res?.result}`);
    }
    return { deleted: Boolean(ok), result: res?.result };
  } catch (err) {
    console.warn(`[Cloudinary Delete Error] Could not delete asset ${publicId}:`, err.message);
    return { deleted: false, error: err.message };
  }
};

/**
 * Deletes multiple Cloudinary assets safely in parallel (used for rollback, task delete, project delete).
 */
const deleteCloudinaryAssets = async (assets = []) => {
  if (!Array.isArray(assets) || assets.length === 0) return [];
  const valid = assets.filter((a) => a && a.publicId);
  if (valid.length === 0) return [];

  return Promise.allSettled(
    valid.map((a) => deleteCloudinaryAsset(a.publicId, a.resourceType || 'raw'))
  );
};

/**
 * Cleans up all physical attachments (both Cloudinary and legacy local-disk files)
 * belonging to a list of Task attachment subdocuments.
 */
const cleanupAttachmentFiles = async (attachments = [], localUploadDir = '') => {
  if (!Array.isArray(attachments) || attachments.length === 0) return { deletedCount: 0 };

  let deletedCount = 0;
  const cloudinaryBatch = [];

  for (const att of attachments) {
    if (!att) continue;

    if (att.cloudinaryPublicId) {
      cloudinaryBatch.push({
        publicId: att.cloudinaryPublicId,
        resourceType:
          att.cloudinaryResourceType ||
          getResourceTypeForFile(att.mimeType, att.originalName),
      });
    }

    if (att.storedName && localUploadDir) {
      const safeFilename = path.basename(att.storedName);
      const filePath = path.join(localUploadDir, safeFilename);
      try {
        if (fs.existsSync(filePath)) {
          fs.unlinkSync(filePath);
          deletedCount++;
        }
      } catch (fsErr) {
        console.warn('[Attachment Cleanup Warning] Could not delete legacy local file:', fsErr.message);
      }
    }
  }

  if (cloudinaryBatch.length > 0) {
    const results = await deleteCloudinaryAssets(cloudinaryBatch);
    for (const r of results) {
      if (r.status === 'fulfilled' && r.value?.deleted) {
        deletedCount++;
      }
    }
  }

  return { deletedCount };
};

/**
 * Fetches a Cloudinary asset server-side so Express can stream it with
 * authorization, Content-Type, Content-Disposition, and nosniff headers.
 */
const fetchCloudinaryAsset = async (assetUrl) => {
  if (!assetUrl || typeof assetUrl !== 'string') {
    const err = new Error('Cloudinary asset URL is missing.');
    err.statusCode = 404;
    throw err;
  }

  if (mockFetchHandler) {
    return mockFetchHandler(assetUrl);
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(assetUrl);
  } catch {
    const err = new Error('Invalid attachment storage URL.');
    err.statusCode = 502;
    throw err;
  }

  if (!['https:', 'http:'].includes(parsedUrl.protocol)) {
    const err = new Error('Unsupported attachment storage protocol.');
    err.statusCode = 502;
    throw err;
  }

  const response = await fetch(parsedUrl.toString());
  if (!response.ok) {
    const err = new Error(
      response.status === 404
        ? 'Attachment file could not be found in cloud storage.'
        : 'Failed to retrieve attachment from cloud storage.'
    );
    err.statusCode = response.status === 404 ? 404 : 502;
    throw err;
  }

  return response;
};

module.exports = {
  AVATAR_FOLDER,
  TASK_ATTACHMENT_FOLDER,
  getResourceTypeForFile,
  uploadAvatarBuffer,
  uploadTaskAttachmentBuffer,
  deleteCloudinaryAsset,
  deleteCloudinaryAssets,
  cleanupAttachmentFiles,
  fetchCloudinaryAsset,
  setMockCloudinaryClient,
};
