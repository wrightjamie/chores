import {
  authenticate,
  deleteSession,
  inspectOneTimeLoginToken,
  redeemOneTimeLoginCode,
  redeemOneTimeLoginToken,
} from '../services/auth.js';
import { APP_VERSION } from '../domain/version.js';
import { logEvent } from '../services/events.js';
import { hasAnyMembers } from '../services/setup.js';

function getSessionCookieOpts(config, result) {
  const cookieOpts = {
    path: '/',
    httpOnly: true,
    secure: config.COOKIE_SECURE,
    sameSite: 'lax',
  };
  if (result.persistent && result.ttlSeconds) {
    cookieOpts.maxAge = result.ttlSeconds;
  }
  return cookieOpts;
}

function setSessionCookie(reply, config, result) {
  reply.setCookie(
    config.SESSION_COOKIE_NAME,
    result.rawToken,
    getSessionCookieOpts(config, result)
  );
}

function replaceExistingSessionIfPresent(db, request, config) {
  const existingToken = request.cookies?.[config.SESSION_COOKIE_NAME];
  if (existingToken) {
    deleteSession(db, existingToken);
  }
}

export function registerPublicRoutes(app, { db, clock, config, scheduler }) {
  // GET / — Home screen: grouped children / parents tiles (or redirect if already signed in)
  app.get('/', async (request, reply) => {
    if (!hasAnyMembers(db)) {
      return reply.redirect('/setup');
    }
    if (request.member) {
      return reply.redirect(request.member.role === 'parent' ? '/admin' : '/me');
    }
    const members = db
      .prepare('SELECT * FROM members ORDER BY role ASC, sort_order ASC, id ASC')
      .all();

    const children = members.filter((m) => m.role === 'child');
    const parents = members.filter((m) => m.role === 'parent');

    return reply.view('home.eta', {
      title: 'Chores',
      children,
      parents,
    });
  });

  // GET /login
  app.get('/login', async (request, reply) => {
    if (!hasAnyMembers(db)) {
      return reply.redirect('/setup');
    }
    const prefillUsername = String(request.query?.u || '').trim();
    const nextUrl = String(request.query?.next || '');
    const errorMsg = request.query?.err ? 'Invalid username or password' : null;
    if (request.member && !prefillUsername) {
      return reply.redirect(request.member.role === 'parent' ? '/admin' : '/me');
    }
    return reply.view('login.eta', {
      title: 'Sign in',
      prefillUsername,
      nextUrl,
      errorMsg,
    });
  });

  // POST /login (rate-limited 10/min per IP)
  app.post(
    '/login',
    {
      config: {
        rateLimit: {
          max: 10,
          timeWindow: '1 minute',
        },
      },
      preValidation: app.csrfProtection,
    },
    async (request, reply) => {
      const { username, password, keep_signed_in: keepSignedInRaw, next } = request.body || {};
      const keepSignedIn =
        keepSignedInRaw === 'on' || keepSignedInRaw === '1' || keepSignedInRaw === true;

      const result = await authenticate(db, clock, {
        username,
        password,
        keepSignedIn,
        ip: request.ip,
        userAgent: request.headers['user-agent'],
      });

      if (!result.ok) {
        return reply.code(401).view('login.eta', {
          title: 'Sign in',
          prefillUsername: String(username || '').trim(),
          nextUrl: String(next || ''),
          errorMsg: result.error,
        });
      }

      setSessionCookie(reply, config, result);

      // Safe local redirect check
      const safeNext =
        typeof next === 'string' && next.startsWith('/') && !next.startsWith('//') ? next : null;
      const dest = safeNext || (result.member.role === 'parent' ? '/admin' : '/me');
      return reply.redirect(dest);
    }
  );

  // GET /login/qr/:token — Read-only confirmation page (never consumes on GET)
  app.get(
    '/login/qr/:token',
    {
      config: {
        rateLimit: {
          max: 20,
          timeWindow: '1 minute',
        },
      },
    },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      reply.header('Referrer-Policy', 'no-referrer');
      if (!hasAnyMembers(db)) {
        return reply.redirect('/setup');
      }
      const res = inspectOneTimeLoginToken(db, clock, request.params.token);
      return reply.view('login-qr.eta', {
        title: 'Quick Sign In',
        valid: res.ok,
        targetMember: res.ok ? res.member : null,
        rawToken: request.params.token,
        errorMsg: res.ok ? null : res.error,
      });
    }
  );

  // POST /login/qr/:token — Atomically consumes token and starts 90-day child session
  app.post(
    '/login/qr/:token',
    {
      config: {
        rateLimit: {
          max: 10,
          timeWindow: '1 minute',
        },
      },
      preValidation: app.csrfProtection,
    },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      reply.header('Referrer-Policy', 'no-referrer');
      const res = redeemOneTimeLoginToken(db, clock, {
        rawToken: request.params.token,
        ip: request.ip,
        userAgent: request.headers['user-agent'],
      });
      if (!res.ok) {
        return reply.code(410).view('login-qr.eta', {
          title: 'Quick Sign In',
          valid: false,
          targetMember: null,
          rawToken: '',
          errorMsg: res.error,
        });
      }
      replaceExistingSessionIfPresent(db, request, config);
      setSessionCookie(reply, config, res);
      return reply.redirect('/me');
    }
  );

  // GET /login/code — 6-character code sign-in screen (great for iOS Home Screen PWAs)
  app.get('/login/code', async (request, reply) => {
    if (!hasAnyMembers(db)) {
      return reply.redirect('/setup');
    }
    if (request.member) {
      return reply.redirect(request.member.role === 'parent' ? '/admin' : '/me');
    }
    return reply.view('login-code.eta', {
      title: 'Sign in with Code',
      codeValue: '',
      errorMsg: null,
    });
  });

  // POST /login/code — Atomically consumes 6-character code and starts 90-day child session
  app.post(
    '/login/code',
    {
      config: {
        rateLimit: {
          max: 10,
          timeWindow: '1 minute',
        },
      },
      preValidation: app.csrfProtection,
    },
    async (request, reply) => {
      const res = redeemOneTimeLoginCode(db, clock, {
        code: request.body?.code,
        ip: request.ip,
        userAgent: request.headers['user-agent'],
      });
      if (!res.ok) {
        return reply.code(401).view('login-code.eta', {
          title: 'Sign in with Code',
          codeValue: String(request.body?.code || '').trim(),
          errorMsg: res.error,
        });
      }
      replaceExistingSessionIfPresent(db, request, config);
      setSessionCookie(reply, config, res);
      return reply.redirect('/me');
    }
  );

  // POST /logout
  app.post('/logout', { preValidation: app.csrfProtection }, async (request, reply) => {
    const rawToken = request.cookies?.[config.SESSION_COOKIE_NAME];
    if (rawToken) {
      deleteSession(db, rawToken);
    }
    if (request.member) {
      logEvent(db, clock, {
        actor: request.member.username,
        type: 'logout',
        memberId: request.member.id,
      });
    }
    reply.clearCookie(config.SESSION_COOKIE_NAME, {
      path: '/',
      httpOnly: true,
      secure: config.COOKIE_SECURE,
      sameSite: 'lax',
    });
    return reply.redirect('/');
  });

  // GET /healthz — liveness: DB reachable & scheduler ticked in last 3 minutes
  app.get('/healthz', async (_request, reply) => {
    try {
      db.prepare('SELECT 1').get();
    } catch (err) {
      return reply
        .code(503)
        .send({ ok: false, version: APP_VERSION, error: 'db_unreachable', detail: err.message });
    }

    const lastTick = scheduler?.getLastTickAt?.();
    const nowMs = clock.nowMillis();
    const maxStaleMs = 3 * 60 * 1000;
    const schedulerOk = lastTick == null || nowMs - lastTick <= maxStaleMs;

    if (!schedulerOk) {
      return reply.code(503).send({
        ok: false,
        version: APP_VERSION,
        error: 'scheduler_stale',
        lastTickAt: lastTick,
      });
    }

    return reply.send({ ok: true, version: APP_VERSION, lastTickAt: lastTick });
  });
}
