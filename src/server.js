import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyCsrf from '@fastify/csrf-protection';
import fastifyFormbody from '@fastify/formbody';
import fastifyHelmet from '@fastify/helmet';
import fastifyRateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import fastifyView from '@fastify/view';
import { Eta } from 'eta';

import { createClock } from './clock.js';
import { loadConfig } from './config.js';
import { openDatabase } from './db/index.js';
import { APP_VERSION } from './domain/version.js';
import { registerAdminRoutes } from './routes/admin/index.js';
import { registerApiRoutes } from './routes/api.js';
import { registerMeRoutes } from './routes/me.js';
import { registerPublicRoutes } from './routes/public.js';
import { registerSetupRoutes } from './routes/setup.js';
import { getSession } from './services/auth.js';
import { recomputeAndSyncLocks } from './services/homeassistant.js';
import { createPushService } from './services/push.js';
import { createScheduler } from './services/scheduler.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VIEWS_DIR = path.join(__dirname, 'views');
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

const STATIC_SYSTEM_PATHS = new Set([
  '/healthz',
  '/favicon.ico',
  '/styles.css',
  '/app.js',
  '/sw.js',
  '/manifest.webmanifest',
  '/offline.html',
]);

function isStaticOrSystemPath(pathname) {
  return (
    STATIC_SYSTEM_PATHS.has(pathname) ||
    pathname.startsWith('/icons/') ||
    pathname.startsWith('/api/v1/')
  );
}

/**
 * Build and configure the Fastify application instance.
 * Accepts optional overrides for testing (in-memory DB, mocked clock, pushService, fetchImpl).
 */
export async function buildApp({
  config = loadConfig(),
  db = null,
  clock = null,
  pushService = null,
  fetchImpl = fetch,
  startScheduler = false,
  logger = true,
} = {}) {
  const effectiveClock = clock || createClock({ tz: config.TZ });
  const ownsDb = !db;
  const database =
    db || openDatabase(config.DATABASE_PATH, { tz: config.TZ, now: effectiveClock.now() });

  const app = Fastify({
    trustProxy: config.TRUST_PROXY,
    logger:
      logger === false
        ? false
        : {
            level: config.NODE_ENV === 'production' ? 'info' : 'debug',
            redact: ['req.headers.authorization', 'req.headers.cookie'],
          },
  });

  const push =
    pushService ||
    createPushService(database, effectiveClock, {
      vapidPublicKey: config.VAPID_PUBLIC_KEY,
      vapidPrivateKey: config.VAPID_PRIVATE_KEY,
      vapidSubject: config.VAPID_SUBJECT,
      logger: app.log,
    });

  const lockSyncFn = (memberIds = null) =>
    recomputeAndSyncLocks(database, effectiveClock, {
      config,
      pushService: push,
      fetchImpl,
      forceReconcile: false,
      memberIds,
    });

  const scheduler = createScheduler(database, effectiveClock, {
    config,
    pushService: push,
    fetchImpl,
    logger: app.log,
  });

  // Core plugins
  await app.register(fastifyCookie, {
    secret: config.SESSION_SECRET,
  });

  await app.register(fastifyFormbody);

  await app.register(fastifyRateLimit, {
    global: false,
  });

  await app.register(fastifyHelmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", (_req, res) => `'nonce-${res.cspNonce}'`],
        imgSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        manifestSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        frameAncestors: ["'none'"],
        formAction: ["'self'"],
      },
    },
    referrerPolicy: { policy: 'same-origin' },
    hsts: config.COOKIE_SECURE ? { maxAge: 31536000, includeSubDomains: true } : false,
  });

  await app.register(fastifyCsrf, {
    cookieOpts: {
      path: '/',
      httpOnly: true,
      secure: config.COOKIE_SECURE,
      sameSite: 'lax',
    },
    getToken: (req) => req.body?._csrf || req.headers['x-csrf-token'],
  });

  await app.register(fastifyStatic, {
    root: PUBLIC_DIR,
    prefix: '/',
    index: false,
    decorateReply: false,
  });

  const eta = new Eta({ views: VIEWS_DIR, cache: config.NODE_ENV === 'production' });
  await app.register(fastifyView, {
    engine: { eta },
    root: VIEWS_DIR,
    layout: 'layout.eta',
    defaultContext: { appVersion: APP_VERSION, tz: effectiveClock.tz },
  });

  // Per-request CSP nonce, session resolution, and template locals
  app.addHook('onRequest', async (request, reply) => {
    const nonce = crypto.randomBytes(16).toString('base64');
    request.cspNonce = nonce;
    reply.raw.cspNonce = nonce;

    const pathname = request.url.split('?')[0];
    if (isStaticOrSystemPath(pathname)) {
      request.member = null;
      request.session = null;
      reply.locals = {
        member: null,
        cspNonce: nonce,
        currentPath: pathname,
        myOutstandingCount: 0,
        myOverdueCount: 0,
        publicUrl: config.PUBLIC_URL,
        vapidPublicKey: config.VAPID_PUBLIC_KEY || '',
        appVersion: APP_VERSION,
        tz: effectiveClock.tz,
        csrfToken: '',
      };
      return;
    }

    const rawSid = request.cookies?.[config.SESSION_COOKIE_NAME];
    const resolved = getSession(database, effectiveClock, rawSid);
    request.member = resolved ? resolved.member : null;
    request.session = resolved ? resolved.session : null;

    if (resolved?.refreshed && resolved.session.persistent && resolved.ttlSeconds) {
      reply.setCookie(config.SESSION_COOKIE_NAME, rawSid, {
        path: '/',
        httpOnly: true,
        secure: config.COOKIE_SECURE,
        sameSite: 'lax',
        maxAge: resolved.ttlSeconds,
      });
    }

    let myOutstandingCount = 0;
    let myOverdueCount = 0;
    if (request.member && !pathname.startsWith('/api/') && !pathname.endsWith('.json')) {
      const nowIso = effectiveClock.nowIso();
      const row = database
        .prepare(
          `SELECT
             COUNT(*) AS outstanding,
             SUM(CASE WHEN due_at <= ? THEN 1 ELSE 0 END) AS overdue
           FROM occurrences
           WHERE member_id = ? AND is_bonus = 0 AND status IN ('open', 'pending_approval') AND appears_at <= ?`
        )
        .get(nowIso, request.member.id, nowIso);
      myOutstandingCount = row?.outstanding || 0;
      myOverdueCount = row?.overdue || 0;
    }

    reply.locals = {
      member: request.member,
      cspNonce: nonce,
      currentPath: pathname,
      myOutstandingCount,
      myOverdueCount,
      publicUrl: config.PUBLIC_URL,
      vapidPublicKey: config.VAPID_PUBLIC_KEY || '',
      appVersion: APP_VERSION,
      tz: effectiveClock.tz,
      csrfToken: '',
    };
  });

  app.addHook('preHandler', async (request, reply) => {
    // Generate CSRF token for non-API HTML routes (including POST handlers that re-render views)
    const pathname = request.url.split('?')[0];
    if (
      !isStaticOrSystemPath(pathname) &&
      !pathname.startsWith('/api/') &&
      !pathname.endsWith('.json')
    ) {
      reply.locals.csrfToken = reply.generateCsrf();
    }
  });

  function ensureErrorCsrf(reply) {
    try {
      if (reply.locals && !reply.locals.csrfToken) {
        reply.locals.csrfToken = reply.generateCsrf();
      }
    } catch {
      // ignore if CSRF secret cannot be set on this response
    }
  }

  // Error handler for CSRF and unexpected errors
  app.setErrorHandler((err, request, reply) => {
    if (err.code === 'FST_CSRF_INVALID_TOKEN' || err.code === 'FST_CSRF_MISSING_SECRET') {
      ensureErrorCsrf(reply);
      return reply.code(403).view('error.eta', {
        title: 'Security Check Failed',
        message: 'Invalid or expired form token. Please go back, refresh, and try again.',
        statusCode: 403,
      });
    }
    if (err.statusCode === 429) {
      ensureErrorCsrf(reply);
      return reply.code(429).view('error.eta', {
        title: 'Too Many Requests',
        message: 'Too many sign-in attempts. Please wait a minute and try again.',
        statusCode: 429,
      });
    }
    app.log.error({ err }, 'Unhandled error');
    const status = err.statusCode || 500;
    if (request.url.startsWith('/api/')) {
      return reply
        .code(status)
        .send({ error: status >= 500 ? 'Internal server error' : err.message });
    }
    ensureErrorCsrf(reply);
    return reply.code(status).view('error.eta', {
      title: 'Error',
      message: status >= 500 ? 'Something went wrong.' : err.message,
      statusCode: status,
    });
  });

  // Register routes
  registerSetupRoutes(app, { db: database, clock: effectiveClock, config, scheduler });
  registerPublicRoutes(app, { db: database, clock: effectiveClock, config, scheduler });
  registerMeRoutes(app, { db: database, clock: effectiveClock, pushService: push, lockSyncFn });
  registerAdminRoutes(app, {
    db: database,
    clock: effectiveClock,
    config,
    pushService: push,
    lockSyncFn,
    scheduler,
  });
  registerApiRoutes(app, {
    db: database,
    clock: effectiveClock,
    config,
    pushService: push,
    lockSyncFn,
  });

  if (startScheduler) {
    scheduler.start(60_000);
  }

  app.addHook('onClose', async () => {
    scheduler.stop();
    if (ownsDb) {
      database.close();
    }
  });

  app.decorate('chores', {
    db: database,
    clock: effectiveClock,
    scheduler,
    pushService: push,
    config,
  });
  return app;
}

// Start server when run directly
const isDirect =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirect) {
  const config = loadConfig();
  const app = await buildApp({ config, startScheduler: true });

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, 'Shutting down gracefully');
    try {
      await app.close();
      process.exit(0);
    } catch (err) {
      app.log.error({ err }, 'Error during graceful shutdown');
      process.exit(1);
    }
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  try {
    await app.listen({ port: config.PORT, host: '0.0.0.0' });
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
}
