const dotenv = require('dotenv');

// Load environment variables from .env file before anything else
dotenv.config();

const { validateEnv } = require('./config/env');
// Validate critical environment variables immediately on startup
validateEnv();

const app = require('./app');
const connectDB = require('./config/db');

const PORT = parseInt(process.env.PORT, 10) || 5000;
const HOST = process.env.HOST || '0.0.0.0';

let isStarting = false;
let serverInstance = null;

/**
 * Start the TeamFlow Backend Server
 */
const startServer = async () => {
  // Prevent accidental duplicate startup
  if (isStarting || (serverInstance && serverInstance.listening)) {
    console.warn('[TeamFlow Server] Server is already running or in the process of starting. Skipping duplicate startServer() call.');
    return serverInstance;
  }
  isStarting = true;

  try {
    // 1. Establish connection to MongoDB
    await connectDB();

    // 2. Start HTTP listener and wait until listening is confirmed
    serverInstance = app.listen(PORT, HOST);

    // 3. Robust error handler for port conflict & startup errors
    serverInstance.on('error', (err) => {
      isStarting = false;
      if (err.code === 'EADDRINUSE') {
        console.error('\n=============================================================');
        console.error(`❌ [TeamFlow Server] PORT CONFLICT: Port ${PORT} is already in use.`);
        console.error('=============================================================');
        console.error(`Another process is already listening on port ${PORT}.`);
        console.error('\nTo identify and stop the conflicting process:');
        console.error(`  1. In PowerShell: Get-NetTCPConnection -LocalPort ${PORT} | Select-Object OwningProcess`);
        console.error(`     Or in Command Prompt: netstat -ano | findstr :${PORT}`);
        console.error(`  2. Stop the conflicting process: taskkill /F /PID <PID>`);
        console.error(`  3. Alternatively, configure a different port in server/.env (e.g. PORT=5001)\n`);
        if (process.env.NODE_ENV !== 'test') {
          process.exit(1);
        }
      } else {
        console.error('\n❌ [TeamFlow Server] Startup error:', err.message);
        if (process.env.NODE_ENV !== 'test') {
          process.exit(1);
        }
      }
    });

    await new Promise((resolve, reject) => {
      serverInstance.once('listening', () => {
        console.log(`[TeamFlow Server] Running in ${process.env.NODE_ENV || 'development'} mode`);
        console.log(`[TeamFlow Server] Local API URL:    http://localhost:${PORT}`);
        console.log(`[TeamFlow Server] Bound to:         ${HOST}:${PORT}`);
        console.log(`[TeamFlow Server] Health check:     http://localhost:${PORT}/healthz`);
        isStarting = false;
        resolve(serverInstance);
      });
      serverInstance.once('error', (err) => {
        reject(err);
      });
    });

    // 4. Graceful shutdown handlers
    const handleShutdown = (signal) => {
      console.log(`\n[TeamFlow Server] Received ${signal}. Shutting down gracefully...`);
      if (serverInstance) {
        serverInstance.close(() => {
          console.log('[TeamFlow Server] HTTP server closed.');
          process.exit(0);
        });
      } else {
        process.exit(0);
      }
    };

    process.on('SIGINT', () => handleShutdown('SIGINT'));
    process.on('SIGTERM', () => handleShutdown('SIGTERM'));

    return serverInstance;
  } catch (err) {
    isStarting = false;
    console.error('❌ [TeamFlow Server] Failed to initialize server:', err.message);
    process.exit(1);
  }
};

// Start automatically when invoked directly from command line
if (require.main === module) {
  startServer();
}

module.exports = { startServer, app };
