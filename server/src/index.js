import 'dotenv/config';
import express from 'express';
import http from 'http';
import { Server } from 'socket.io';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import apiRoutes from './routes/index.js';
import { prisma } from './config/db.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { extractRawToken } from './middleware/auth.js';
import { validateSession } from './services/sessionService.js';
import { runCleanupJob } from './jobs/cleanupJob.js';
import { logger } from './utils/logger.js';

const app = express();
const server = http.createServer(app);

// Enable trust proxy for Render / Cloudflare reverse proxy headers
app.set('trust proxy', 1);

const parseAllowedOrigins = () => {
  const custom = (process.env.CORS_ALLOWED_ORIGINS || process.env.CLIENT_URL || process.env.FRONTEND_URL || '')
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  return Array.from(new Set([
    ...custom,
    'http://localhost:5173',
    'http://127.0.0.1:5173',
    'https://localhost',
    'capacitor://localhost'
  ]));
};

const allowedOrigins = parseAllowedOrigins();

const corsOptions = {
  origin: (origin, callback) => {
    // Allow non-browser clients (curl, server-to-server, native mobile) with no Origin header
    if (!origin) return callback(null, true);
    const normalized = origin.trim().replace(/\/+$/, '');
    if (allowedOrigins.includes(normalized)) {
      return callback(null, true);
    }
    logger.warn(`Blocked disallowed CORS origin: ${normalized}`);
    const err = new Error('Not allowed by CORS');
    err.statusCode = 403;
    return callback(err, false);
  },
  credentials: true,
  exposedHeaders: ['Content-Range', 'Accept-Ranges', 'Content-Length']
};

const io = new Server(server, {
  cors: corsOptions
});

// Production Security Headers
app.use(helmet({
  contentSecurityPolicy: false, // API-only JSON server; configure CSP on frontend host
  crossOriginEmbedderPolicy: false
}));

// CORS Configuration
app.use(cors(corsOptions));

app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.use(cookieParser());

// Authentication Rate Limiting (Brute Force & Token Enumeration Protection)
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: parseInt(process.env.LOGIN_RATE_LIMIT_MAX || '20', 10),
  message: {
    success: false,
    error: {
      code: 'RATE_LIMIT_EXCEEDED',
      message: 'Too many authentication attempts. Please try again in a few minutes.'
    }
  },
  standardHeaders: true,
  legacyHeaders: false
});

// Streaming / Download Rate Limiting (yt-dlp Resource Protection)
const streamLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: parseInt(process.env.STREAM_RATE_LIMIT_MAX || '120', 10),
  message: {
    success: false,
    error: {
      code: 'RATE_LIMIT_EXCEEDED',
      message: 'Too many stream requests. Please try again shortly.'
    }
  },
  standardHeaders: true,
  legacyHeaders: false
});

// General API Rate Limiting
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: parseInt(process.env.RATE_LIMIT_MAX_REQUESTS || '400', 10),
  message: {
    success: false,
    error: {
      code: 'RATE_LIMIT_EXCEEDED',
      message: 'Too many requests, please try again later.'
    }
  },
  standardHeaders: true,
  legacyHeaders: false
});

// Health & Root Status Endpoints
app.get('/', (req, res) => {
  res.json({
    status: 'ok',
    service: 'Musicfy API Server',
    version: '1.0.0',
    endpoints: {
      health: '/health',
      api: '/api'
    }
  });
});

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'Musicfy API',
    timestamp: new Date().toISOString()
  });
});

// Apply strict rate limits to all sensitive auth endpoints
const strictAuthPaths = [
  '/api/auth/login',
  '/api/auth/register',
  '/api/auth/forgot-password',
  '/api/auth/reset-password',
  '/api/auth/verify-email',
  '/api/auth/resend-verification',
  '/api/auth/change-password'
];
strictAuthPaths.forEach((p) => app.use(p, authLimiter));

// Apply stream rate limits
app.use('/api/music/stream', streamLimiter);
app.use('/api/music/download', streamLimiter);

// Mount API routes cleanly on /api only (no duplicate root mount)
app.use('/api', apiLimiter, apiRoutes);

// Authenticated Socket.io Real-time Social Listener
io.use(async (socket, next) => {
  try {
    const rawToken =
      socket.handshake.auth?.token ||
      extractRawToken({ headers: socket.handshake.headers || {} });
    if (!rawToken) {
      return next(new Error('UNAUTHORIZED'));
    }
    const user = await validateSession(rawToken);
    if (!user) {
      return next(new Error('UNAUTHORIZED'));
    }
    socket.data.user = {
      id: user.id,
      username: user.username,
      avatar: user.avatar
    };
    return next();
  } catch (err) {
    return next(new Error('UNAUTHORIZED'));
  }
});

io.on('connection', (socket) => {
  socket.on('user_listening', (data) => {
    if (!data || !data.track || typeof data.track !== 'object') return;
    const { id, title, artistName, thumbnail } = data.track;
    if (typeof id !== 'string' || typeof title !== 'string') return;
    // Never trust client-supplied user identity; derive from authenticated session
    socket.broadcast.emit('friend_activity', {
      user: socket.data.user,
      track: {
        id: id.slice(0, 32),
        title: title.slice(0, 200),
        artistName: typeof artistName === 'string' ? artistName.slice(0, 120) : '',
        thumbnail: typeof thumbnail === 'string' && thumbnail.startsWith('https://') ? thumbnail.slice(0, 500) : null
      },
      timestamp: new Date().toISOString()
    });
  });
});

// 404 Catch-All & Global Error Handling Middleware
app.use((req, res) => {
  notFoundHandler(req, res);
});
app.use(errorHandler);

const PORT = process.env.PORT || 5000;
let cleanupTimer = null;

server.listen(PORT, () => {
  logger.info(`Musicfy API Server running on http://localhost:${PORT}`);
  // Run cleanup job every 24 hours (never run destructive seed automatically on boot)
  cleanupTimer = setInterval(runCleanupJob, 24 * 60 * 60 * 1000);
  if (cleanupTimer.unref) cleanupTimer.unref();
});

const shutdown = async (signal) => {
  logger.info(`Received ${signal}, shutting down gracefully...`);
  if (cleanupTimer) clearInterval(cleanupTimer);
  server.close(async () => {
    await prisma.$disconnect().catch(() => {});
    process.exit(0);
  });
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
