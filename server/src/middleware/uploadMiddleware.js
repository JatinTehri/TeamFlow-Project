const multer = require('multer');
const path = require('path');
const fs = require('fs');

// Legacy uploads directory paths retained for backwards-compatible local file serving/cleanup
const uploadDir = path.join(__dirname, '../../uploads/task-attachments');
const avatarUploadDir = path.join(__dirname, '../../uploads/avatars');

// Ensure legacy upload directories exist when filesystem is writable
for (const dir of [uploadDir, avatarUploadDir]) {
  try {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  } catch (err) {
    console.warn('[UploadMiddleware] Could not initialize local legacy directory:', err.message);
  }
}

// Maximum file sizes
const MAX_FILE_SIZE = 5 * 1024 * 1024; // 5 MB for attachments
const MAX_AVATAR_SIZE = 3 * 1024 * 1024; // 3 MB for avatar pictures

// Allowed file extensions and corresponding MIME types
const ALLOWED_MIME_TYPES = new Map([
  ['.pdf', ['application/pdf']],
  ['.png', ['image/png']],
  ['.jpg', ['image/jpeg', 'image/jpg']],
  ['.jpeg', ['image/jpeg', 'image/jpg']],
  ['.doc', ['application/msword']],
  ['.docx', ['application/vnd.openxmlformats-officedocument.wordprocessingml.document']],
  ['.xls', ['application/vnd.ms-excel']],
  ['.xlsx', ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet']],
]);

// Allowed image formats for avatars
const ALLOWED_AVATAR_MIMES = new Map([
  ['.png', ['image/png']],
  ['.jpg', ['image/jpeg', 'image/jpg']],
  ['.jpeg', ['image/jpeg', 'image/jpg']],
  ['.webp', ['image/webp']],
]);

// In-memory storage for task attachments & avatars uploaded to Cloudinary
const storage = multer.memoryStorage();
const avatarStorage = multer.memoryStorage();

// File filter validating both extension and MIME type
const fileFilter = (req, file, cb) => {
  const ext = path.extname(file.originalname).toLowerCase();

  if (!ALLOWED_MIME_TYPES.has(ext)) {
    const error = new Error(`Unsupported file type: ${ext}. Allowed formats: PDF, PNG, JPG/JPEG, DOC/DOCX, XLS/XLSX.`);
    error.statusCode = 400;
    return cb(error, false);
  }

  const validMimes = ALLOWED_MIME_TYPES.get(ext);
  if (!validMimes.includes(file.mimetype)) {
    const error = new Error(`File MIME type mismatch (${file.mimetype} for ${ext}). File rejected.`);
    error.statusCode = 400;
    return cb(error, false);
  }

  cb(null, true);
};

// Avatar filter validating image extension and MIME type
const avatarFileFilter = (req, file, cb) => {
  const ext = path.extname(file.originalname).toLowerCase();

  if (!ALLOWED_AVATAR_MIMES.has(ext)) {
    const error = new Error(`Unsupported image type: ${ext}. Allowed formats: PNG, JPG, JPEG, WEBP.`);
    error.statusCode = 400;
    return cb(error, false);
  }

  const validMimes = ALLOWED_AVATAR_MIMES.get(ext);
  if (!validMimes.includes(file.mimetype)) {
    const error = new Error(`Image MIME type mismatch (${file.mimetype} for ${ext}). File rejected.`);
    error.statusCode = 400;
    return cb(error, false);
  }

  cb(null, true);
};

// Configure Multer instance (max 5 files per request, 5MB limit each)
const uploadTaskAttachment = multer({
  storage,
  limits: {
    fileSize: MAX_FILE_SIZE,
    files: 5,
  },
  fileFilter,
});

// Configure Multer instance for avatar images (max 1 file, 3MB limit)
const uploadAvatar = multer({
  storage: avatarStorage,
  limits: {
    fileSize: MAX_AVATAR_SIZE,
    files: 1,
  },
  fileFilter: avatarFileFilter,
});

module.exports = {
  uploadTaskAttachment,
  uploadAvatar,
  uploadDir,
  avatarUploadDir,
  MAX_FILE_SIZE,
  MAX_AVATAR_SIZE,
};
