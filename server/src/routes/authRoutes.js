const express = require('express');
const {
  register,
  login,
  googleAuth,
  getMe,
  logout,
  uploadUserAvatar,
  serveAvatar,
  updateProfile,
} = require('../controllers/authController');
const { requireAuth } = require('../middleware/authMiddleware');
const { registerValidation, loginValidation } = require('../middleware/validators');
const { uploadAvatar } = require('../middleware/uploadMiddleware');
const { authRateLimiter } = require('../middleware/rateLimiter');

const router = express.Router();

// Public credential/auth endpoints (rate limited against brute-force/credential stuffing)
router.post('/register', authRateLimiter, registerValidation, register);
router.post('/login', authRateLimiter, loginValidation, login);
router.post('/google', authRateLimiter, googleAuth);
router.post('/logout', logout);

// Public route to view/stream user avatar images safely
router.get('/avatar/:filename', serveAvatar);

// Protected routes
router.get('/me', requireAuth, getMe);
router.patch('/profile', requireAuth, updateProfile);
router.post('/avatar', requireAuth, uploadAvatar.single('avatar'), uploadUserAvatar);

module.exports = router;
