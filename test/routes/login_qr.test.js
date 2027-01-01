import { afterEach, describe, expect, it } from 'vitest';
import { createTestContext } from './test_app_helper.js';

describe('one-time QR / 6-character child sign-in and chores table actions fix', () => {
  let ctx = null;

  afterEach(async () => {
    if (ctx?.app) await ctx.app.close();
    if (ctx?.db) ctx.db.close();
  });

  it('supports parent QR/code generation, rejects unauthorized/parent targets, and invalidates prior tokens', async () => {
    ctx = await createTestContext({ fixed: '2026-12-14T10:00:00' });
    const son = ctx.db.prepare("SELECT * FROM members WHERE username = 'son'").get();
    const dad = ctx.db.prepare("SELECT * FROM members WHERE username = 'dad'").get();

    const { cookieHeader: dadCookie } = await ctx.loginAs('dad');
    const { csrf: dadCsrf, cookieHeader: dadCookie2 } = await ctx.getCsrf(
      dadCookie,
      '/admin/members'
    );
    const { cookieHeader: sonCookie } = await ctx.loginAs('son');
    const { csrf: sonCsrf, cookieHeader: sonCookie2 } = await ctx.getCsrf(sonCookie, '/me');

    // Child cannot generate QR codes
    const childAttempt = await ctx.app.inject({
      method: 'POST',
      url: `/admin/members/${son.id}/login-qr`,
      headers: { cookie: sonCookie2, accept: 'application/json' },
      payload: { _csrf: sonCsrf },
    });
    expect(childAttempt.statusCode).toBe(403);

    // Parent target is rejected with 400
    const parentTarget = await ctx.app.inject({
      method: 'POST',
      url: `/admin/members/${dad.id}/login-qr`,
      headers: { cookie: dadCookie2, accept: 'application/json' },
      payload: { _csrf: dadCsrf },
    });
    expect(parentTarget.statusCode).toBe(400);
    expect(parentTarget.json().ok).toBe(false);

    // Parent generates QR + code as JSON
    const gen1 = await ctx.app.inject({
      method: 'POST',
      url: `/admin/members/${son.id}/login-qr`,
      headers: { cookie: dadCookie2, accept: 'application/json' },
      payload: { _csrf: dadCsrf },
    });
    expect(gen1.statusCode).toBe(200);
    expect(gen1.headers['cache-control']).toBe('no-store');
    const body1 = gen1.json();
    expect(body1.ok).toBe(true);
    expect(body1.qrDataUrl).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(body1.qrUrl).toContain('/login/qr/');
    expect(body1.code).toMatch(/^[A-HJ-NP-Z2-9]{3}-[A-HJ-NP-Z2-9]{3}$/);

    // Generating again invalidates the first token & returns HTML fallback without JSON Accept
    const gen2 = await ctx.app.inject({
      method: 'POST',
      url: `/admin/members/${son.id}/login-qr`,
      headers: { cookie: dadCookie2 },
      payload: { _csrf: dadCsrf },
    });
    expect(gen2.statusCode).toBe(200);
    expect(gen2.headers['content-type']).toContain('text/html');
    expect(gen2.body).toContain('Sign-in QR for');
    expect(gen2.body).toContain('data:image/svg+xml;base64,');

    const unusedCount = ctx.db
      .prepare('SELECT COUNT(*) AS cnt FROM login_tokens WHERE member_id = ? AND used_at IS NULL')
      .get(son.id).cnt;
    expect(unusedCount).toBe(1);

    // First QR URL is no longer valid
    const firstToken = body1.qrUrl.split('/login/qr/')[1];
    const checkOld = await ctx.app.inject({
      method: 'GET',
      url: `/login/qr/${firstToken}`,
    });
    expect(checkOld.statusCode).toBe(200);
    expect(checkOld.body).toContain('Link Expired or Used');
  });

  it('keeps QR token valid across repeated GETs, consumes atomically on POST with 90-day cookie, and blocks reuse', async () => {
    ctx = await createTestContext({ fixed: '2026-12-14T10:00:00' });
    const son = ctx.db.prepare("SELECT * FROM members WHERE username = 'son'").get();
    const { cookieHeader: dadCookie } = await ctx.loginAs('dad');
    const { csrf: dadCsrf, cookieHeader: dadCookie2 } = await ctx.getCsrf(
      dadCookie,
      '/admin/members'
    );

    const gen = await ctx.app.inject({
      method: 'POST',
      url: `/admin/members/${son.id}/login-qr`,
      headers: { cookie: dadCookie2, accept: 'application/json' },
      payload: { _csrf: dadCsrf },
    });
    const { qrUrl, code } = gen.json();
    const rawToken = qrUrl.split('/login/qr/')[1];

    // Two GET requests must NOT consume the token (link prefetch protection)
    const get1 = await ctx.app.inject({ method: 'GET', url: `/login/qr/${rawToken}` });
    expect(get1.statusCode).toBe(200);
    expect(get1.headers['cache-control']).toBe('no-store');
    expect(get1.headers['referrer-policy']).toBe('no-referrer');
    expect(get1.body).toContain(`Sign in as ${son.display_name}`);

    const get2 = await ctx.app.inject({ method: 'GET', url: `/login/qr/${rawToken}` });
    expect(get2.statusCode).toBe(200);
    expect(get2.body).toContain(`Sign in as ${son.display_name}`);

    const csrfMatch = /name="_csrf"\s+value="([^"]+)"/.exec(get2.body);
    const anonCookies = get2.cookies.map((c) => `${c.name}=${c.value}`).join('; ');

    // POST consumes token and sets 90-day persistent HttpOnly cookie
    const postRes = await ctx.app.inject({
      method: 'POST',
      url: `/login/qr/${rawToken}`,
      headers: { cookie: anonCookies },
      payload: { _csrf: csrfMatch[1] },
    });
    expect(postRes.statusCode).toBe(302);
    expect(postRes.headers.location).toBe('/me');
    const setCookieHeader = String(postRes.headers['set-cookie']);
    expect(setCookieHeader).toContain('HttpOnly');
    expect(setCookieHeader).toContain('Max-Age=7776000');

    const sidCookie = postRes.cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    const meRes = await ctx.app.inject({
      method: 'GET',
      url: '/me',
      headers: { cookie: sidCookie },
    });
    expect(meRes.statusCode).toBe(200);
    expect(meRes.body).toContain(son.display_name);

    // Reusing QR token fails with 410
    const replayQr = await ctx.app.inject({
      method: 'POST',
      url: `/login/qr/${rawToken}`,
      headers: { cookie: anonCookies },
      payload: { _csrf: csrfMatch[1] },
    });
    expect(replayQr.statusCode).toBe(410);

    // Paired 6-character code is also already consumed
    const { csrf: codeCsrf, cookieHeader: codeCookies } = await ctx.getCsrf('', '/login/code');
    const replayCode = await ctx.app.inject({
      method: 'POST',
      url: '/login/code',
      headers: { cookie: codeCookies },
      payload: { _csrf: codeCsrf, code },
    });
    expect(replayCode.statusCode).toBe(401);
  });

  it('redeems normalized 6-character codes, enforces expiry + pruning, revokes unused tokens on session revoke, and allows blank child password', async () => {
    ctx = await createTestContext({ fixed: '2026-12-14T10:00:00' });
    const son = ctx.db.prepare("SELECT * FROM members WHERE username = 'son'").get();
    const { cookieHeader: dadCookie } = await ctx.loginAs('dad');
    const { csrf: dadCsrf, cookieHeader: dadCookie2 } = await ctx.getCsrf(
      dadCookie,
      '/admin/members'
    );

    // 1. Blank child password succeeds (auto-generated), blank parent password rejected
    const addChildRes = await ctx.app.inject({
      method: 'POST',
      url: '/admin/members',
      headers: { cookie: dadCookie2 },
      payload: {
        _csrf: dadCsrf,
        username: 'kiddo',
        display_name: 'Kiddo',
        role: 'child',
        password: '',
        attends_school: '1',
      },
    });
    expect(addChildRes.statusCode).toBe(302);
    expect(addChildRes.headers.location).toBe('/admin/members?msg=created');

    const addParentRes = await ctx.app.inject({
      method: 'POST',
      url: '/admin/members',
      headers: { cookie: dadCookie2 },
      payload: {
        _csrf: dadCsrf,
        username: 'guardian',
        display_name: 'Guardian',
        role: 'parent',
        password: '',
      },
    });
    expect(addParentRes.statusCode).toBe(302);
    expect(addParentRes.headers.location).toContain('err=');

    // 2. Redeem 6-character code entered lowercase with spaces/dashes
    const gen1 = await ctx.app.inject({
      method: 'POST',
      url: `/admin/members/${son.id}/login-qr`,
      headers: { cookie: dadCookie2, accept: 'application/json' },
      payload: { _csrf: dadCsrf },
    });
    const { code } = gen1.json();
    const messyCode = `  ${code.toLowerCase().replace('-', ' ')}  `;

    const { csrf: codeCsrf, cookieHeader: codeCookies } = await ctx.getCsrf('', '/login/code');
    const codeRes = await ctx.app.inject({
      method: 'POST',
      url: '/login/code',
      headers: { cookie: codeCookies },
      payload: { _csrf: codeCsrf, code: messyCode },
    });
    expect(codeRes.statusCode).toBe(302);
    expect(codeRes.headers.location).toBe('/me');
    expect(String(codeRes.headers['set-cookie'])).toContain('Max-Age=7776000');

    // Invalid code re-renders 401 with valid CSRF token for retry
    const badCode = await ctx.app.inject({
      method: 'POST',
      url: '/login/code',
      headers: { cookie: codeCookies },
      payload: { _csrf: codeCsrf, code: 'BAD-222' },
    });
    expect(badCode.statusCode).toBe(401);
    expect(badCode.body).toMatch(/name="_csrf"\s+value="[^"]+"/);

    // 3. Expiry after 11 minutes + scheduler pruning
    const gen2 = await ctx.app.inject({
      method: 'POST',
      url: `/admin/members/${son.id}/login-qr`,
      headers: { cookie: dadCookie2, accept: 'application/json' },
      payload: { _csrf: dadCsrf },
    });
    const expiredCode = gen2.json().code;
    ctx.clock.advance({ minutes: 11 });

    const expRes = await ctx.app.inject({
      method: 'POST',
      url: '/login/code',
      headers: { cookie: codeCookies },
      payload: { _csrf: codeCsrf, code: expiredCode },
    });
    expect(expRes.statusCode).toBe(401);

    await ctx.app.chores.scheduler.tick();
    expect(
      ctx.db
        .prepare('SELECT COUNT(*) AS cnt FROM login_tokens WHERE expires_at <= ?')
        .get(ctx.clock.nowIso()).cnt
    ).toBe(0);

    // 4. Revoke sessions also deletes pending unused login tokens
    await ctx.app.inject({
      method: 'POST',
      url: `/admin/members/${son.id}/login-qr`,
      headers: { cookie: dadCookie2, accept: 'application/json' },
      payload: { _csrf: dadCsrf },
    });
    expect(
      ctx.db
        .prepare('SELECT COUNT(*) AS cnt FROM login_tokens WHERE member_id = ? AND used_at IS NULL')
        .get(son.id).cnt
    ).toBe(1);

    await ctx.app.inject({
      method: 'POST',
      url: `/admin/members/${son.id}/revoke-sessions`,
      headers: { cookie: dadCookie2 },
      payload: { _csrf: dadCsrf },
    });
    expect(
      ctx.db
        .prepare('SELECT COUNT(*) AS cnt FROM login_tokens WHERE member_id = ? AND used_at IS NULL')
        .get(son.id).cnt
    ).toBe(0);
  });

  it('wraps chores table action buttons inside a div within td.chore-actions-col', async () => {
    ctx = await createTestContext({ fixed: '2026-12-14T08:00:00' });
    const { cookieHeader: dadCookie } = await ctx.loginAs('dad');
    const res = await ctx.app.inject({
      method: 'GET',
      url: '/admin/chores',
      headers: { cookie: dadCookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toMatch(/<td[^>]*class="[^"]*actions-cell/);
    expect(res.body).toContain('<td class="chore-actions-col">');
    expect(res.body).toContain('<div class="actions-cell chore-actions">');
  });
});
