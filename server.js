const path = require('path');
const http = require('http');
const { randomUUID } = require('crypto');
const express = require('express');
const cors = require('cors');
const { readDb } = require('./src/db');
const { authRoutes } = require('./src/routes/authRoutes');
const { userRoutes } = require('./src/routes/userRoutes');
const { gigRoutes } = require('./src/routes/gigRoutes');
const { orderRoutes } = require('./src/routes/orderRoutes');
const { chatRoutes } = require('./src/routes/chatRoutes');
const { aiRoutes } = require('./src/routes/aiRoutes');
const { createNotifyRoutes } = require('./src/routes/notifyRoutes');
const { requestMeta } = require('./src/middleware/requestMeta');
const { securityHeaders } = require('./src/middleware/securityHeaders');
const { createRateLimiter } = require('./src/middleware/rateLimit');
const { notFound, errorHandler } = require('./src/middleware/errorMiddleware');
const { seedDatabaseIfNeeded } = require('./src/services/seedService');

const app = express();
const server = http.createServer(app);
const IS_VERCEL = process.env.VERCEL === '1';
const IS_MAIN_MODULE = require.main === module;
const ENABLE_SOCKET_RUNTIME = !IS_VERCEL && IS_MAIN_MODULE;
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const API_BODY_LIMIT = process.env.API_BODY_LIMIT || '1mb';
const SHUTDOWN_TIMEOUT_MS = Math.max(3000, Number(process.env.SHUTDOWN_TIMEOUT_MS || 10000));
const ALLOWED_ORIGINS = new Set(
  String(process.env.CORS_ORIGINS || 'http://127.0.0.1:5500,http://localhost:5500,http://127.0.0.1:3000,http://localhost:3000')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean),
);

let isShuttingDown = false;
let bootstrapPromise = null;
const API_ALIAS_PATHS = ['/auth', '/users', '/gigs', '/orders', '/chat', '/ai', '/notify', '/health', '/ready'];

const ROOM_HISTORY_LIMIT = 200;
const ROOM_MAX_COUNT = Math.max(500, Number(process.env.ROOM_MAX_COUNT || 5000));
const ROOM_TTL_MS = Math.max(5 * 60 * 1000, Number(process.env.ROOM_TTL_MS || 3 * 24 * 60 * 60 * 1000));
const ROOM_PRUNE_INTERVAL_MS = Math.max(60 * 1000, Number(process.env.ROOM_PRUNE_INTERVAL_MS || 10 * 60 * 1000));
const CHAT_RATE_WINDOW_MS = Math.max(1000, Number(process.env.CHAT_RATE_WINDOW_MS || 10000));
const CHAT_RATE_LIMIT_MESSAGES = Math.max(5, Number(process.env.CHAT_RATE_LIMIT_MESSAGES || 30));

if (!global.__UZWORK_PROCESS_GUARDS__) {
  global.__UZWORK_PROCESS_GUARDS__ = true;
  process.on('unhandledRejection', (error) => {
    // eslint-disable-next-line no-console
    console.error('[process] unhandledRejection:', error);
  });
  process.on('uncaughtException', (error) => {
    // eslint-disable-next-line no-console
    console.error('[process] uncaughtException:', error);
  });
}

function createNoopIo() {
  const chain = {
    emit() {
      return undefined;
    },
  };

  return {
    to() {
      return chain;
    },
    local: chain,
    engine: { clientsCount: 0 },
    on() {
      return undefined;
    },
  };
}

const io = (() => {
  if (!ENABLE_SOCKET_RUNTIME) {
    return createNoopIo();
  }

  // eslint-disable-next-line global-require
  const { Server } = require('socket.io');
  return new Server(server, {
    cors: {
      origin(origin, callback) {
        if (!origin || isOriginAllowed(origin)) {
          callback(null, true);
          return;
        }
        callback(new Error(`Socket CORS: origin ruxsat etilmagan (${origin})`));
      },
      methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    },
    transports: ['websocket', 'polling'],
    perMessageDeflate: false,
    maxHttpBufferSize: 1e6,
    pingInterval: 25000,
    pingTimeout: 20000,
  });
})();

const roomStore = new Map();
const socketRateState = new Map();

function normalizeOrigin(origin) {
  if (typeof origin !== 'string' || !origin.trim()) {
    return '';
  }

  try {
    const normalized = new URL(origin).origin;
    return normalized;
  } catch (error) {
    return '';
  }
}

function isPrivateNetworkHostname(hostname) {
  if (typeof hostname !== 'string' || !hostname.trim()) {
    return false;
  }

  const host = hostname.trim().toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]') {
    return true;
  }

  if (host.endsWith('.local') || host.endsWith('.lan')) {
    return true;
  }

  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!ipv4Match) {
    return false;
  }

  const parts = ipv4Match.slice(1).map((value) => Number(value));
  if (parts.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) {
    return false;
  }

  const [first, second] = parts;
  if (first === 10 || first === 127) {
    return true;
  }
  if (first === 192 && second === 168) {
    return true;
  }
  if (first === 172 && second >= 16 && second <= 31) {
    return true;
  }
  return false;
}

function isOriginAllowed(origin) {
  const normalized = normalizeOrigin(origin);
  if (!normalized) {
    return false;
  }

  let parsedOrigin;
  try {
    parsedOrigin = new URL(normalized);
  } catch (error) {
    return false;
  }

  if (ALLOWED_ORIGINS.has(normalized)) {
    return true;
  }

  // allow all vercel preview/prod domains if requested
  if (/\.vercel\.app$/i.test(parsedOrigin.hostname)) {
    return true;
  }

  // allow localhost/LAN origins on any port for Live Server and same-network testing
  if (isPrivateNetworkHostname(parsedOrigin.hostname)) {
    return true;
  }

  return false;
}

function normalizeRoomId(value) {
  if (typeof value !== 'string') {
    return '';
  }

  const safeValue = value.trim().toLowerCase();
  if (!safeValue || safeValue.length > 120) {
    return '';
  }

  if (!/^[a-z0-9:_-]+$/.test(safeValue)) {
    return '';
  }

  return safeValue;
}

function normalizeSender(value) {
  if (typeof value !== 'string') {
    return 'Anonymous';
  }

  const safeValue = value.trim().slice(0, 70);
  return safeValue || 'Anonymous';
}

function normalizeSenderId(value) {
  if (typeof value !== 'string') {
    return '';
  }

  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '')
    .slice(0, 32);
}

function normalizeUserRoomId(value) {
  if (typeof value !== 'string') {
    return '';
  }

  const safeValue = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 64);

  return safeValue;
}

function normalizeText(value) {
  if (typeof value !== 'string') {
    return '';
  }

  return value.trim().slice(0, 1200);
}

function normalizeMessageId(value) {
  if (typeof value !== 'string') {
    return '';
  }

  return value.trim();
}

function normalizeTimestamp(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return Date.now();
  }
  return Math.round(numeric);
}

function parseDirectRoomParticipants(roomId) {
  const directMatch = /^dm:([a-z0-9_]{4,32}):([a-z0-9_]{4,32})$/.exec(roomId);
  if (!directMatch) {
    return [];
  }

  return [directMatch[1], directMatch[2]];
}

function getOrCreateRoomState(roomId) {
  const existingState = roomStore.get(roomId);
  if (existingState) {
    return existingState;
  }

  const createdState = {
    messages: [],
    lastActivity: Date.now(),
  };
  roomStore.set(roomId, createdState);
  return createdState;
}

function getRoomHistory(roomId) {
  const roomState = getOrCreateRoomState(roomId);
  roomState.lastActivity = Date.now();
  return roomState.messages;
}

function touchRoom(roomId, timestamp = Date.now()) {
  const roomState = getOrCreateRoomState(roomId);
  roomState.lastActivity = Number(timestamp) || Date.now();
}

function pruneRoomStore() {
  const now = Date.now();

  roomStore.forEach((state, roomId) => {
    if (now - state.lastActivity > ROOM_TTL_MS) {
      roomStore.delete(roomId);
    }
  });

  if (roomStore.size <= ROOM_MAX_COUNT) {
    return;
  }

  const sortedByActivity = [...roomStore.entries()]
    .sort((first, second) => first[1].lastActivity - second[1].lastActivity);

  const removeCount = roomStore.size - ROOM_MAX_COUNT;
  for (let index = 0; index < removeCount; index += 1) {
    const entry = sortedByActivity[index];
    if (!entry) {
      break;
    }
    roomStore.delete(entry[0]);
  }
}

function isRateLimited(socketId) {
  const now = Date.now();
  const existing = socketRateState.get(socketId);

  if (!existing || now - existing.windowStart > CHAT_RATE_WINDOW_MS) {
    socketRateState.set(socketId, {
      windowStart: now,
      count: 1,
    });
    return false;
  }

  if (existing.count >= CHAT_RATE_LIMIT_MESSAGES) {
    return true;
  }

  existing.count += 1;
  socketRateState.set(socketId, existing);
  return false;
}

function ensureBootstrapped() {
  if (!bootstrapPromise) {
    bootstrapPromise = seedDatabaseIfNeeded();
  }
  return bootstrapPromise;
}

function isApiLikePath(pathName) {
  if (typeof pathName !== 'string' || !pathName) {
    return false;
  }

  if (pathName === '/api' || pathName.startsWith('/api/')) {
    return true;
  }

  return API_ALIAS_PATHS.some((alias) => pathName === alias || pathName.startsWith(`${alias}/`));
}

function sendIndexFile(req, res, next) {
  const indexPath = path.join(__dirname, 'index.html');
  res.sendFile(indexPath, (error) => {
    if (!error) {
      return;
    }

    if (IS_VERCEL) {
      res.status(404).send('Not found');
      return;
    }

    next(error);
  });
}

if (ENABLE_SOCKET_RUNTIME) {
  io.on('connection', (socket) => {
    socket.data.usernames = new Set();

    // eslint-disable-next-line no-console
    console.log(`[socket] connected: ${socket.id}`);

    if (isShuttingDown) {
      socket.disconnect(true);
      return;
    }

    socket.on('joinRoom', (payload = {}) => {
      const roomId = normalizeRoomId(payload.roomId);
      if (!roomId) {
        return;
      }

      const directParticipants = parseDirectRoomParticipants(roomId);
      if (directParticipants.length === 2) {
        const allowed = directParticipants.some((username) => socket.data.usernames.has(username));
        if (!allowed) {
          socket.emit('chatError', { code: 'forbidden_room' });
          return;
        }
      }

      socket.join(roomId);
      const history = getRoomHistory(roomId);
      socket.emit('roomHistory', {
        roomId,
        messages: history,
      });
    });

    socket.on('joinUserRoom', (payload = {}) => {
      const userId = normalizeUserRoomId(payload.userId);
      if (!userId) {
        return;
      }

      socket.join(`user:${userId}`);
      const safeUsername = normalizeSenderId(userId);
      if (safeUsername.length >= 4) {
        socket.data.usernames.add(safeUsername);
      }
    });

    socket.on('sendMessage', (payload = {}) => {
      if (isRateLimited(socket.id)) {
        socket.emit('chatError', { code: 'rate_limit' });
        return;
      }

      const roomId = normalizeRoomId(payload.roomId);
      const text = normalizeText(payload.text);
      const messageId = normalizeMessageId(payload.id) || randomUUID();
      const timestamp = normalizeTimestamp(payload.timestamp);
      const senderId = normalizeSenderId(payload.senderId);

      if (!roomId || !text) {
        return;
      }

      const directParticipants = parseDirectRoomParticipants(roomId);
      if (directParticipants.length === 2) {
        if (!senderId || !directParticipants.includes(senderId)) {
          socket.emit('chatError', { code: 'forbidden_sender' });
          return;
        }
      }

      const message = {
        id: messageId,
        roomId,
        sender: normalizeSender(payload.sender),
        senderId,
        text,
        timestamp,
        editedAt: 0,
      };

      const history = getRoomHistory(roomId);
      history.push(message);
      if (history.length > ROOM_HISTORY_LIMIT) {
        history.shift();
      }
      touchRoom(roomId, timestamp);

      io.to(roomId).emit('receiveMessage', message);

      if (directParticipants.length === 2) {
        const noticePayload = {
          ...message,
          participants: directParticipants,
        };

        directParticipants.forEach((username) => {
          io.to(`user:${username}`).emit('directMessageNotice', noticePayload);
        });
      }
    });

    socket.on('editMessage', (payload = {}) => {
      const roomId = normalizeRoomId(payload.roomId);
      const messageId = normalizeMessageId(payload.messageId);
      const text = normalizeText(payload.text);
      const sender = normalizeSender(payload.sender);
      const senderId = normalizeSenderId(payload.senderId);

      if (!roomId || !messageId || !text) {
        return;
      }

      const history = getRoomHistory(roomId);
      const targetMessage = history.find((message) => message.id === messageId);
      if (!targetMessage) {
        return;
      }

      const senderMatched = targetMessage.senderId
        ? targetMessage.senderId === senderId
        : targetMessage.sender === sender;
      if (!senderMatched) {
        return;
      }

      targetMessage.text = text;
      targetMessage.editedAt = Date.now();
      touchRoom(roomId, targetMessage.editedAt);

      io.to(roomId).emit('messageEdited', {
        roomId,
        messageId,
        text: targetMessage.text,
        editedAt: targetMessage.editedAt,
      });
    });

    socket.on('deleteMessage', (payload = {}) => {
      const roomId = normalizeRoomId(payload.roomId);
      const messageId = normalizeMessageId(payload.messageId);
      const sender = normalizeSender(payload.sender);
      const senderId = normalizeSenderId(payload.senderId);

      if (!roomId || !messageId) {
        return;
      }

      const history = getRoomHistory(roomId);
      const messageIndex = history.findIndex((message) => message.id === messageId);
      if (messageIndex < 0) {
        return;
      }

      const senderMatched = history[messageIndex].senderId
        ? history[messageIndex].senderId === senderId
        : history[messageIndex].sender === sender;
      if (!senderMatched) {
        return;
      }

      history.splice(messageIndex, 1);
      touchRoom(roomId);
      io.to(roomId).emit('messageDeleted', {
        roomId,
        messageId,
      });
    });

    socket.on('disconnect', (reason) => {
      socketRateState.delete(socket.id);
      // eslint-disable-next-line no-console
      console.log(`[socket] disconnected: ${socket.id} (${reason})`);
    });
  });

  const pruneInterval = setInterval(pruneRoomStore, ROOM_PRUNE_INTERVAL_MS);
  if (typeof pruneInterval.unref === 'function') {
    pruneInterval.unref();
  }
}

app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use((req, res, next) => {
  const pathName = typeof req.path === 'string' ? req.path : '';
  const shouldBootstrap = isApiLikePath(pathName) || pathName.startsWith('/socket.io/');
  if (!shouldBootstrap) {
    next();
    return;
  }

  ensureBootstrapped()
    .then(() => next())
    .catch((error) => next(error));
});

app.use(requestMeta);
app.use(securityHeaders);
app.use(cors({
  origin(origin, callback) {
    if (!origin) {
      callback(null, true);
      return;
    }

    if (isOriginAllowed(origin)) {
      callback(null, true);
      return;
    }

    const corsError = new Error(`CORS: origin ruxsat etilmagan (${origin})`);
    corsError.statusCode = 403;
    callback(corsError);
  },
  methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-Id'],
}));
app.use(express.json({ limit: API_BODY_LIMIT }));
app.use(express.urlencoded({ extended: false, limit: API_BODY_LIMIT }));

const globalApiLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: Math.max(30, Number(process.env.API_RATE_LIMIT_MAX || 300)),
  message: "Juda ko'p so'rov yuborildi, birozdan keyin urinib ko'ring",
});

const authApiLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: Math.max(5, Number(process.env.AUTH_RATE_LIMIT_MAX || 40)),
  message: "Login/Register so'rovlari limiti oshdi, keyinroq urinib ko'ring",
  keyFn: (req) => `${req.ip}:${String(req.body?.email || '').toLowerCase()}`,
});

app.use('/api', globalApiLimiter);
app.use('/api/auth', authApiLimiter);

app.get('/api/health', (req, res) => {
  const activeSockets = io && io.engine && Number.isFinite(io.engine.clientsCount)
    ? io.engine.clientsCount
    : 0;

  res.status(200).json({
    status: 'ok',
    service: 'uzwork',
    uptimeSec: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
    websocket: {
      rooms: roomStore.size,
      activeSockets,
    },
  });
});

if (IS_VERCEL) {
  app.get('/health', (req, res) => {
    const activeSockets = io && io.engine && Number.isFinite(io.engine.clientsCount)
      ? io.engine.clientsCount
      : 0;

    res.status(200).json({
      status: 'ok',
      service: 'uzwork',
      uptimeSec: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
      websocket: {
        rooms: roomStore.size,
        activeSockets,
      },
    });
  });
}

app.get('/api/ready', async (req, res) => {
  if (isShuttingDown) {
    return res.status(503).json({
      status: 'shutting_down',
    });
  }

  try {
    await readDb();
    return res.status(200).json({
      status: 'ready',
    });
  } catch (error) {
    return res.status(503).json({
      status: 'not_ready',
    });
  }
});

if (IS_VERCEL) {
  app.get('/ready', async (req, res) => {
    if (isShuttingDown) {
      return res.status(503).json({
        status: 'shutting_down',
      });
    }

    try {
      await readDb();
      return res.status(200).json({
        status: 'ready',
      });
    } catch (error) {
      return res.status(503).json({
        status: 'not_ready',
      });
    }
  });
}

app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/gigs', gigRoutes);
app.use('/api/orders', orderRoutes);
app.use('/api/chat', chatRoutes);
app.use('/api/ai', aiRoutes);
app.use('/api/notify', createNotifyRoutes(io));

if (IS_VERCEL) {
  app.use('/auth', authRoutes);
  app.use('/users', userRoutes);
  app.use('/gigs', gigRoutes);
  app.use('/orders', orderRoutes);
  app.use('/chat', chatRoutes);
  app.use('/ai', aiRoutes);
  app.use('/notify', createNotifyRoutes(io));
}

// Some browser extensions probe Vercel-internal project endpoints on current origin.
// Return 204 to keep local/dev console clean instead of noisy 404 logs.
app.all(['/api/v2/projects/*', '/api/v9/projects/*'], (req, res) => {
  res.status(204).end();
});

const staticFolders = ['js', 'screens', 'widgets', 'styles', 'data', 'models', 'l10n'];
staticFolders.forEach((folderName) => {
  app.use(`/${folderName}`, express.static(path.join(__dirname, folderName)));
});

app.get('/', (req, res) => {
  if (IS_VERCEL) {
    res.redirect(307, '/index.html');
    return;
  }
  sendIndexFile(req, res, () => {});
});

app.get('*', (req, res, next) => {
  if (isApiLikePath(req.path)) {
    return next();
  }

  if (IS_VERCEL) {
    if (req.path === '/index.html') {
      return sendIndexFile(req, res, next);
    }
    return res.redirect(307, '/index.html');
  }

  return sendIndexFile(req, res, next);
});

app.use(notFound);
app.use(errorHandler);

module.exports = app;

function shutdown(signal) {
  if (isShuttingDown) {
    return;
  }

  isShuttingDown = true;
  // eslint-disable-next-line no-console
  console.log(`[server] ${signal} received, graceful shutdown boshlandi...`);

  io.local.emit('serverNotice', {
    type: 'shutdown',
    message: 'Server qayta ishga tushmoqda',
    at: Date.now(),
  });

  const forceTimer = setTimeout(() => {
    // eslint-disable-next-line no-console
    console.error('[server] graceful shutdown timeout, force exit');
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);

  if (typeof forceTimer.unref === 'function') {
    forceTimer.unref();
  }

  server.close((error) => {
    clearTimeout(forceTimer);
    if (error) {
      // eslint-disable-next-line no-console
      console.error('[server] close error:', error);
      process.exit(1);
      return;
    }

    // eslint-disable-next-line no-console
    console.log('[server] shutdown completed');
    process.exit(0);
  });
}

if (ENABLE_SOCKET_RUNTIME) {
  ensureBootstrapped()
    .then(() => {
      server.listen(PORT, HOST, () => {
        // eslint-disable-next-line no-console
        console.log(`UZWORK server running on http://${HOST}:${PORT}`);
      });
    })
    .catch((error) => {
      // eslint-disable-next-line no-console
      console.error('Failed to bootstrap server:', error);
      process.exit(1);
    });

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}
