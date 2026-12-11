import { createClock } from '../../src/clock.js';
import { loadConfig } from '../../src/config.js';
import { openDatabase } from '../../src/db/index.js';
import { buildApp } from '../../src/server.js';
import { seedDatabase } from '../../scripts/seed.js';

export async function createTestContext({ fixed = '2026-12-14T08:00:00' } = {}) {
  const clock = createClock({ fixed });
  const db = openDatabase(':memory:', { tz: clock.tz, now: clock.now() });
  await seedDatabase(db, clock, { defaultPassword: 'TestPassword123!' });

  const config = loadConfig({
    NODE_ENV: 'test',
    PORT: '3000',
    TZ: 'Europe/London',
    PUBLIC_URL: 'http://localhost:3000',
    DATABASE_PATH: ':memory:',
    SESSION_SECRET: 'test-session-secret-at-least-32-chars-long',
    LOCK_RECONCILE_MINUTES: '5',
    BACKUP_KEEP_DAYS: '14',
  });

  const pushed = [];
  const pushService = {
    isConfigured: () => true,
    saveSubscription: () => {},
    removeSubscription: () => {},
    async sendPushToMember(memberId, payload) {
      pushed.push({ memberId, payload });
      return { sent: 1, deleted: 0 };
    },
    async sendPushToParents(payload) {
      pushed.push({ parents: true, payload });
      return { sent: 1, deleted: 0 };
    },
  };

  const app = await buildApp({
    config,
    db,
    clock,
    pushService,
    startScheduler: false,
    logger: false,
  });

  async function loginAs(username, password = 'TestPassword123!') {
    const getRes = await app.inject({ method: 'GET', url: '/login' });
    const csrfMatch = /name="_csrf"\s+value="([^"]+)"/.exec(getRes.body);
    const csrf = csrfMatch?.[1] || '';
    const cookies = getRes.cookies.map((c) => `${c.name}=${c.value}`).join('; ');

    const postRes = await app.inject({
      method: 'POST',
      url: '/login',
      headers: { cookie: cookies },
      payload: { _csrf: csrf, username, password, keep_signed_in: 'on' },
    });

    const jar = new Map();
    for (const c of getRes.cookies) jar.set(c.name, c.value);
    for (const c of postRes.cookies) jar.set(c.name, c.value);
    const cookieHeader = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');

    return { postRes, cookieHeader };
  }

  async function getCsrf(cookieHeader, url = '/me') {
    const res = await app.inject({ method: 'GET', url, headers: { cookie: cookieHeader } });
    const csrfMatch = /name="_csrf"\s+value="([^"]+)"/.exec(res.body);
    const jar = new Map();
    if (cookieHeader) {
      for (const part of cookieHeader.split(';')) {
        const [k, ...rest] = part.trim().split('=');
        if (k) jar.set(k, rest.join('='));
      }
    }
    for (const c of res.cookies) jar.set(c.name, c.value);
    return {
      csrf: csrfMatch?.[1] || '',
      cookieHeader: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; '),
      res,
    };
  }

  return { app, db, clock, config, pushed, loginAs, getCsrf };
}
