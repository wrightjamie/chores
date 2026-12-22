import { describe, it, expect, afterEach } from 'vitest';
import { createClock } from '../../src/clock.js';
import { loadConfig } from '../../src/config.js';
import { openDatabase } from '../../src/db/index.js';
import { buildApp } from '../../src/server.js';

describe('first-time /setup wizard', () => {
  let app = null;
  let db = null;

  afterEach(async () => {
    if (app) await app.close();
    if (db) db.close();
  });

  async function buildEmptyApp() {
    const clock = createClock({ fixed: '2026-12-14T08:00:00' });
    db = openDatabase(':memory:', { tz: clock.tz, now: clock.now() });
    const config = loadConfig({
      NODE_ENV: 'test',
      PORT: '3000',
      TZ: 'Europe/London',
      PUBLIC_URL: 'http://localhost:3000',
      DATABASE_PATH: ':memory:',
      SESSION_SECRET: 'test-session-secret-at-least-32-chars-long',
    });
    app = await buildApp({ config, db, clock, startScheduler: false, logger: false });
    return { app, db, clock };
  }

  it('redirects / and /login to /setup when no users exist, completes setup, and locks /setup afterwards', async () => {
    await buildEmptyApp();

    const homeRes = await app.inject({ method: 'GET', url: '/' });
    expect(homeRes.statusCode).toBe(302);
    expect(homeRes.headers.location).toBe('/setup');

    const loginRes = await app.inject({ method: 'GET', url: '/login' });
    expect(loginRes.statusCode).toBe(302);
    expect(loginRes.headers.location).toBe('/setup');

    const setupGet = await app.inject({ method: 'GET', url: '/setup' });
    expect(setupGet.statusCode).toBe(200);
    expect(setupGet.body).toContain('First-Time Setup');

    const csrf = /name="_csrf"\s+value="([^"]+)"/.exec(setupGet.body)[1];
    const cookie = setupGet.cookies.map((c) => `${c.name}=${c.value}`).join('; ');

    // Rejects weak parent password (<12 chars)
    const weakRes = await app.inject({
      method: 'POST',
      url: '/setup',
      headers: { cookie },
      payload: {
        _csrf: csrf,
        parent_username: 'dad',
        parent_display_name: 'Dad',
        parent_password: 'short',
      },
    });
    expect(weakRes.statusCode).toBe(400);
    expect(weakRes.body).toContain('at least 12 characters');
    expect(db.prepare('SELECT COUNT(*) AS c FROM members').get().c).toBe(0);
    const retryCsrf = /name="_csrf"\s+value="([^"]+)"/.exec(weakRes.body)?.[1];
    expect(retryCsrf).toBeTruthy();

    // Rejects invalid hex colour
    const badColourRes = await app.inject({
      method: 'POST',
      url: '/setup',
      headers: { cookie },
      payload: {
        _csrf: retryCsrf,
        parent_username: 'dad',
        parent_display_name: 'Dad',
        parent_password: 'DadPassword123!',
        parent_colour: '#000; } body { color: red',
      },
    });
    expect(badColourRes.statusCode).toBe(400);
    expect(badColourRes.body).toContain('valid hex');

    // Valid setup with 1 parent + 2 children + starter chore sets (using CSRF token from re-rendered 400 page)
    const okRes = await app.inject({
      method: 'POST',
      url: '/setup',
      headers: { cookie },
      payload: {
        _csrf: retryCsrf,
        parent_username: 'dad',
        parent_display_name: 'Dad',
        parent_password: 'DadPassword123!',
        extra_enabled: ['0', '1'],
        extra_username: ['son', 'daughter'],
        extra_display_name: ['Son', 'Daughter'],
        extra_role: ['child', 'child'],
        extra_password: ['SonPass1', 'DaughterPass1'],
        extra_ha_key: ['son', 'daughter'],
        extra_emoji: ['👦', '👧'],
        extra_colour: ['#0284c7', '#db2777'],
        seed_daily: '1',
        seed_household_bins: '1',
        seed_bedroom_bins: '1',
        seed_dinner_trigger: '1',
      },
    });
    expect(okRes.statusCode).toBe(302);
    expect(okRes.headers.location).toBe('/admin');

    expect(db.prepare('SELECT COUNT(*) AS c FROM members').get().c).toBe(3);
    expect(db.prepare('SELECT COUNT(*) AS c FROM chores').get().c).toBe(13);
    expect(db.prepare('SELECT COUNT(*) AS c FROM triggers').get().c).toBe(1);

    // Signed-in parent can immediately view /admin
    const jar = new Map();
    for (const c of setupGet.cookies) jar.set(c.name, c.value);
    for (const c of okRes.cookies) jar.set(c.name, c.value);
    const sessionCookie = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');

    const adminRes = await app.inject({
      method: 'GET',
      url: '/admin',
      headers: { cookie: sessionCookie },
    });
    expect(adminRes.statusCode).toBe(200);
    expect(adminRes.body).toContain('Parent Dashboard');

    // Subsequent GET /setup redirects away and POST /setup returns 403
    const postLockGet = await app.inject({ method: 'GET', url: '/setup' });
    expect(postLockGet.statusCode).toBe(302);
    expect(postLockGet.headers.location).toBe('/login');

    const postLockPost = await app.inject({
      method: 'POST',
      url: '/setup',
      headers: { cookie },
      payload: {
        _csrf: csrf,
        parent_username: 'hacker',
        parent_display_name: 'Hacker',
        parent_password: 'HackerPassword123!',
      },
    });
    expect(postLockPost.statusCode).toBe(403);
  });
});
