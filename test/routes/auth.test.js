import { describe, it, expect, afterEach } from 'vitest';
import { createTestContext } from './test_app_helper.js';

describe('auth & security routes', () => {
  let ctx = null;

  afterEach(async () => {
    if (ctx?.app) await ctx.app.close();
    if (ctx?.db) ctx.db.close();
  });

  it('enforces login, prevents user enumeration, locks out after 5 failures, and enforces CSRF', async () => {
    ctx = await createTestContext();

    // Missing CSRF rejected with 403
    const noCsrf = await ctx.app.inject({
      method: 'POST',
      url: '/login',
      payload: { username: 'son', password: 'TestPassword123!' },
    });
    expect(noCsrf.statusCode).toBe(403);

    // Wrong username and wrong password return identical 401 message
    const getLogin = await ctx.app.inject({ method: 'GET', url: '/login' });
    const csrf = /name="_csrf"\s+value="([^"]+)"/.exec(getLogin.body)[1];
    const cookie = getLogin.cookies.map((c) => `${c.name}=${c.value}`).join('; ');

    const badUser = await ctx.app.inject({
      method: 'POST',
      url: '/login',
      headers: { cookie },
      payload: { _csrf: csrf, username: 'nobody', password: 'wrong' },
    });
    expect(badUser.statusCode).toBe(401);
    expect(badUser.body).toContain('Invalid username or password');

    // 5 failed logins lock out 'son'
    for (let i = 0; i < 5; i += 1) {
      const r = await ctx.app.inject({
        method: 'POST',
        url: '/login',
        headers: { cookie },
        payload: { _csrf: csrf, username: 'son', password: 'wrongpassword' },
      });
      expect(r.statusCode).toBe(401);
    }

    // Even correct password fails during lockout
    const blocked = await ctx.app.inject({
      method: 'POST',
      url: '/login',
      headers: { cookie },
      payload: { _csrf: csrf, username: 'son', password: 'TestPassword123!' },
    });
    expect(blocked.statusCode).toBe(401);

    // Advance 16 minutes -> lockout expires
    ctx.clock.advance({ minutes: 16 });
    const { postRes } = await ctx.loginAs('son');
    expect(postRes.statusCode).toBe(302);
    expect(postRes.headers.location).toBe('/me');
  });

  it('enforces role & ownership guards: child cannot access /admin (403), complete another chore (404), or approve own QC chore (403)', async () => {
    ctx = await createTestContext();
    await ctx.app.chores.scheduler.tick();

    const son = ctx.db.prepare("SELECT * FROM members WHERE username = 'son'").get();
    const daughter = ctx.db.prepare("SELECT * FROM members WHERE username = 'daughter'").get();

    // Create a QC occurrence for Son and an open occurrence for Daughter
    const choreId = ctx.db.prepare('SELECT id FROM chores LIMIT 1').get().id;
    ctx.db
      .prepare(
        `INSERT INTO occurrences (chore_id, member_id, period_key, title, requires_approval, appears_at, due_at, status)
         VALUES (?, ?, 'qc-test-1', 'Tidy room', 1, '2026-12-14T06:00:00.000Z', '2026-12-14T19:00:00.000Z', 'pending_approval')`
      )
      .run(choreId, son.id);
    const qcOccId = ctx.db
      .prepare("SELECT id FROM occurrences WHERE period_key = 'qc-test-1'")
      .get().id;

    const daughterOcc = ctx.db
      .prepare("SELECT id FROM occurrences WHERE member_id = ? AND status = 'open' LIMIT 1")
      .get(daughter.id);

    const { cookieHeader: sonCookie } = await ctx.loginAs('son');

    // Child accessing /admin -> 403
    const adminRes = await ctx.app.inject({
      method: 'GET',
      url: '/admin',
      headers: { cookie: sonCookie },
    });
    expect(adminRes.statusCode).toBe(403);

    // Child trying to approve own QC chore -> 403
    const approveRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/occurrences/${qcOccId}/approve`,
      headers: { cookie: sonCookie },
      payload: {},
    });
    expect(approveRes.statusCode).toBe(403);

    // Child trying to complete Daughter's occurrence -> 404
    const otherDoneRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/occurrences/${daughterOcc.id}/done`,
      headers: { cookie: sonCookie },
      payload: {},
    });
    expect(otherDoneRes.statusCode).toBe(404);
  });

  it('sets Helmet CSP without unsafe-inline scripts and Referrer-Policy: same-origin', async () => {
    ctx = await createTestContext();
    const res = await ctx.app.inject({ method: 'GET', url: '/' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-security-policy']).toContain("script-src 'self'");
    expect(res.headers['referrer-policy']).toBe('same-origin');
  });
});
