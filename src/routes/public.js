import { authenticate, deleteSession } from '../services/auth.js';
import { computeMemberLockState } from '../domain/locks.js';
import { logEvent } from '../services/events.js';
import { hasAnyMembers } from '../services/setup.js';

export function registerPublicRoutes(app, { db, clock, config, scheduler }) {
  // GET / — Home screen: grouped children / parents tiles
  app.get('/', async (request, reply) => {
    if (!hasAnyMembers(db)) {
      return reply.redirect('/setup');
    }
    const members = db
      .prepare('SELECT * FROM members ORDER BY role ASC, sort_order ASC, id ASC')
      .all();

    const nowIso = clock.nowIso();
    const lockMap = new Map();
    if (request.member) {
      // Show lock badge ONLY if logged in on this device (Section 6)
      for (const m of members) {
        if (!m.ha_key) continue;
        const occs = db.prepare('SELECT * FROM occurrences WHERE member_id = ?').all(m.id);
        const override = db.prepare('SELECT * FROM overrides WHERE member_id = ?').get(m.id);
        lockMap.set(
          m.id,
          computeMemberLockState({ member: m, occurrences: occs, override, nowIso })
        );
      }
    }

    const children = members
      .filter((m) => m.role === 'child')
      .map((m) => ({ ...m, lockState: lockMap.get(m.id) || null }));
    const parents = members
      .filter((m) => m.role === 'parent')
      .map((m) => ({ ...m, lockState: lockMap.get(m.id) || null }));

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

      const cookieOpts = {
        path: '/',
        httpOnly: true,
        secure: config.COOKIE_SECURE,
        sameSite: 'lax',
      };
      if (result.persistent && result.ttlSeconds) {
        cookieOpts.maxAge = result.ttlSeconds;
      }
      reply.setCookie(config.SESSION_COOKIE_NAME, result.rawToken, cookieOpts);

      // Safe local redirect check
      const safeNext =
        typeof next === 'string' && next.startsWith('/') && !next.startsWith('//') ? next : null;
      const dest = safeNext || (result.member.role === 'parent' ? '/admin' : '/me');
      return reply.redirect(dest);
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
      return reply.code(503).send({ ok: false, error: 'db_unreachable', detail: err.message });
    }

    const lastTick = scheduler?.getLastTickAt?.();
    const nowMs = clock.nowMillis();
    const maxStaleMs = 3 * 60 * 1000;
    const schedulerOk = lastTick == null || nowMs - lastTick <= maxStaleMs;

    if (!schedulerOk) {
      return reply.code(503).send({
        ok: false,
        error: 'scheduler_stale',
        lastTickAt: lastTick,
      });
    }

    return reply.send({ ok: true, lastTickAt: lastTick });
  });
}
