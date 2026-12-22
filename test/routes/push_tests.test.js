import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, afterEach } from 'vitest';
import { createTestContext } from './test_app_helper.js';

describe('push test trigger & Yes/No acknowledgement routes', () => {
  let ctx = null;

  afterEach(async () => {
    if (ctx?.app) await ctx.app.close();
    if (ctx?.db) ctx.db.close();
  });

  it('supports parent & member test triggers, in-app Yes/No fallback, SW API response, and admin results table', async () => {
    ctx = await createTestContext();
    const son = ctx.db.prepare("SELECT * FROM members WHERE username = 'son'").get();
    const dad = ctx.db.prepare("SELECT * FROM members WHERE username = 'dad'").get();

    // Give son 1 push subscription so /admin/members shows 1 device and enables the button
    ctx.db
      .prepare(
        `INSERT INTO push_subscriptions (member_id, endpoint, p256dh, auth, created_at)
         VALUES (?, 'https://push.example/son-1', 'p256', 'auth', ?)`
      )
      .run(son.id, ctx.clock.nowIso());

    const { cookieHeader: dadCookie } = await ctx.loginAs('dad');
    const { cookieHeader: sonCookie } = await ctx.loginAs('son');

    // Child is forbidden from parent test-push endpoints
    const { csrf: sonAdminCsrf } = await ctx.getCsrf(sonCookie, '/me');
    const childMembersTest = await ctx.app.inject({
      method: 'POST',
      url: `/admin/members/${son.id}/test-push`,
      headers: { cookie: sonCookie },
      payload: { _csrf: sonAdminCsrf },
    });
    expect(childMembersTest.statusCode).toBe(403);

    const childSettingsTest = await ctx.app.inject({
      method: 'POST',
      url: '/admin/settings/test-push',
      headers: { cookie: sonCookie },
      payload: { _csrf: sonAdminCsrf, member_id: String(son.id) },
    });
    expect(childSettingsTest.statusCode).toBe(403);

    // Parent views /admin/members and sends a test push to son
    const {
      csrf: dadCsrf,
      cookieHeader: dadCookie2,
      res: membersPage,
    } = await ctx.getCsrf(dadCookie, '/admin/members');
    expect(membersPage.statusCode).toBe(200);
    expect(membersPage.body).toContain('1 device');
    expect(membersPage.body).toContain('Send Test Push');

    const sendFromMembers = await ctx.app.inject({
      method: 'POST',
      url: `/admin/members/${son.id}/test-push`,
      headers: { cookie: dadCookie2 },
      payload: { _csrf: dadCsrf },
    });
    expect(sendFromMembers.statusCode).toBe(302);
    expect(sendFromMembers.headers.location).toContain('/admin/members?push_msg=');
    expect(ctx.pushed).toHaveLength(1);
    const firstTestId = ctx.pushed[0].payload.data.testPushId;
    expect(ctx.pushed[0].payload.actions).toEqual([
      { action: 'test_yes', title: '✅ Yes' },
      { action: 'test_no', title: '❌ No' },
    ]);

    // Son views /me -> sees pending test notification Yes/No prompt and responds via in-app form
    const {
      csrf: sonCsrf,
      cookieHeader: sonCookie2,
      res: meRes,
    } = await ctx.getCsrf(sonCookie, '/me');
    expect(meRes.statusCode).toBe(200);
    expect(meRes.body).toContain('Send test push');
    expect(meRes.body).toContain(`/me/push/tests/${firstTestId}/respond`);
    expect(meRes.body).toContain(`data-test-push-respond="${firstTestId}"`);
    expect(meRes.body).toContain('id="install-banner"');

    const appRespondRes = await ctx.app.inject({
      method: 'POST',
      url: `/me/push/tests/${firstTestId}/respond`,
      headers: { cookie: sonCookie2 },
      payload: { _csrf: sonCsrf, response: 'no' },
    });
    expect(appRespondRes.statusCode).toBe(302);
    expect(appRespondRes.headers.location).toContain('No');

    const logAfterApp = ctx.db
      .prepare('SELECT * FROM push_test_logs WHERE id = ?')
      .get(firstTestId);
    expect(logAfterApp.response).toBe('no');
    expect(logAfterApp.responded_via).toBe('app');

    // Son triggers self-test from /me
    const selfTestRes = await ctx.app.inject({
      method: 'POST',
      url: '/me/push/test',
      headers: { cookie: sonCookie2 },
      payload: { _csrf: sonCsrf },
    });
    expect(selfTestRes.statusCode).toBe(302);
    expect(selfTestRes.headers.location).toContain('/me?push_msg=');
    expect(ctx.pushed).toHaveLength(2);
    const secondTestId = ctx.pushed[1].payload.data.testPushId;

    // Unauthenticated API respond returns 401
    const unauthApi = await ctx.app.inject({
      method: 'POST',
      url: `/api/push/tests/${secondTestId}/respond`,
      payload: { response: 'yes', via: 'notification' },
    });
    expect(unauthApi.statusCode).toBe(401);

    // Invalid response returns 400
    const badApi = await ctx.app.inject({
      method: 'POST',
      url: `/api/push/tests/${secondTestId}/respond`,
      headers: { cookie: sonCookie2 },
      payload: { response: 'invalid' },
    });
    expect(badApi.statusCode).toBe(400);

    // Wrong member (dad) returns 403
    const wrongMemberApi = await ctx.app.inject({
      method: 'POST',
      url: `/api/push/tests/${secondTestId}/respond`,
      headers: { cookie: dadCookie2 },
      payload: { response: 'yes', via: 'notification' },
    });
    expect(wrongMemberApi.statusCode).toBe(403);

    // Son responds via SW API endpoint
    const okApi = await ctx.app.inject({
      method: 'POST',
      url: `/api/push/tests/${secondTestId}/respond`,
      headers: { cookie: sonCookie2 },
      payload: { response: 'yes', via: 'notification' },
    });
    expect(okApi.statusCode).toBe(200);
    expect(okApi.json().ok).toBe(true);
    expect(okApi.json().testPush.response).toBe('yes');
    expect(okApi.json().testPush.responded_via).toBe('notification');

    // Parent triggers from /admin/settings and sees Recent Test Results table
    const { csrf: settingsCsrf, cookieHeader: dadCookie3 } = await ctx.getCsrf(
      dadCookie2,
      '/admin/settings'
    );
    const settingsSend = await ctx.app.inject({
      method: 'POST',
      url: '/admin/settings/test-push',
      headers: { cookie: dadCookie3 },
      payload: { _csrf: settingsCsrf, member_id: String(dad.id) },
    });
    expect(settingsSend.statusCode).toBe(302);
    expect(settingsSend.headers.location).toContain('/admin/settings?push_msg=');

    const settingsGet = await ctx.app.inject({
      method: 'GET',
      url: '/admin/settings',
      headers: { cookie: dadCookie3 },
    });
    expect(settingsGet.statusCode).toBe(200);
    expect(settingsGet.body).toContain('Push Notification Testing');
    expect(settingsGet.body).toContain('Recent Test Results');
    expect(settingsGet.body).toContain('✅ Yes');
    expect(settingsGet.body).toContain('❌ No');
    expect(settingsGet.body).toContain('⏳ Pending');

    // Service worker closes test notifications on response rather than spawning a lingering notification
    const swSource = fs.readFileSync(path.resolve(process.cwd(), 'public/sw.js'), 'utf8');
    expect(swSource).toContain('getNotifications({ tag: `test-push-${payloadData.testPushId}` })');
    expect(swSource).not.toContain('Response recorded:');
    expect(swSource).toContain('caches.delete(key)');
  });
});
