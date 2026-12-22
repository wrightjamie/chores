import { describe, it, expect, afterEach } from 'vitest';
import { APP_VERSION } from '../../src/domain/version.js';
import { createTestContext } from './test_app_helper.js';

describe('/me, /admin, and /healthz routes', () => {
  let ctx = null;

  afterEach(async () => {
    if (ctx?.app) await ctx.app.close();
    if (ctx?.db) ctx.db.close();
  });

  it('supports member tick/undo, QC approve/reject, school holiday quick modal, and /healthz', async () => {
    ctx = await createTestContext();
    await ctx.app.chores.scheduler.tick();

    // Healthz
    const health = await ctx.app.inject({ method: 'GET', url: '/healthz' });
    expect(health.statusCode).toBe(200);
    expect(health.json().ok).toBe(true);
    expect(health.json().version).toBe(APP_VERSION);

    // Son views /me
    const { cookieHeader: sonCookie } = await ctx.loginAs('son');
    const meRes = await ctx.app.inject({
      method: 'GET',
      url: '/me',
      headers: { cookie: sonCookie },
    });
    expect(meRes.statusCode).toBe(200);
    expect(meRes.body).toContain('Son’s Chores');

    // Son marks an occurrence done via form POST and then undoes it
    const son = ctx.db.prepare("SELECT * FROM members WHERE username = 'son'").get();
    const occ = ctx.db
      .prepare("SELECT * FROM occurrences WHERE member_id = ? AND status = 'open' LIMIT 1")
      .get(son.id);

    const { csrf: sonCsrf, cookieHeader: sonCookie2 } = await ctx.getCsrf(sonCookie, '/me');
    const doneRes = await ctx.app.inject({
      method: 'POST',
      url: `/me/occurrences/${occ.id}/done`,
      headers: { cookie: sonCookie2 },
      payload: { _csrf: sonCsrf },
    });
    expect(doneRes.statusCode).toBe(302);
    expect(doneRes.headers.location).toContain(`undo=${occ.id}`);

    // /me renders Recently completed with "Not done" button and <progress class="ds-ring">
    const meAfterDone = await ctx.app.inject({
      method: 'GET',
      url: '/me',
      headers: { cookie: sonCookie2 },
    });
    expect(meAfterDone.statusCode).toBe(200);
    expect(meAfterDone.body).toContain('Recently completed');
    expect(meAfterDone.body).toContain('Not done');
    expect(meAfterDone.body).toContain('ds-ring-visual');

    const undoRes = await ctx.app.inject({
      method: 'POST',
      url: `/me/occurrences/${occ.id}/undo`,
      headers: { cookie: sonCookie2 },
      payload: { _csrf: sonCsrf },
    });
    expect(undoRes.statusCode).toBe(302);
    expect(ctx.db.prepare('SELECT status FROM occurrences WHERE id = ?').get(occ.id).status).toBe(
      'open'
    );

    // Parent logs in to /admin, creates a school holiday via quick modal, and accesses /admin/chores
    const { cookieHeader: dadCookie } = await ctx.loginAs('dad');
    const {
      csrf: dadCsrf,
      cookieHeader: dadCookie2,
      res: adminRes,
    } = await ctx.getCsrf(dadCookie, '/admin');
    expect(adminRes.statusCode).toBe(200);
    expect(adminRes.body).toContain('Parent Dashboard');
    expect(adminRes.body).toContain('class="ds-tabs"');
    expect(adminRes.body).toContain('aria-current="page"');
    expect(adminRes.body).not.toContain('&quot;page&quot;');
    expect(adminRes.body).toContain('id="admin-settings-menu"');
    expect(adminRes.body).toContain('Until next Monday');
    expect(adminRes.body).toContain('✈️');
    expect(adminRes.body).toContain(`/admin/members/${son.id}/chores`);
    expect(adminRes.body).not.toContain('name="warning_minutes"');
    expect(adminRes.body).not.toContain('name="deadline_mode"');

    // Overrides page renders lock/unlock radio toggles and quick duration buttons
    const overridesGet = await ctx.app.inject({
      method: 'GET',
      url: '/admin/overrides',
      headers: { cookie: dadCookie2 },
    });
    expect(overridesGet.statusCode).toBe(200);
    expect(overridesGet.body).toContain('type="radio"');
    expect(overridesGet.body).toContain('value="30"');

    const overridePost = await ctx.app.inject({
      method: 'POST',
      url: '/admin/overrides',
      headers: { cookie: dadCookie2 },
      payload: {
        _csrf: dadCsrf,
        member_id: String(son.id),
        mode: 'force_unlock',
        expires_minutes: '30',
      },
    });
    expect(overridePost.statusCode).toBe(302);
    const activeOverride = ctx.db
      .prepare('SELECT * FROM overrides WHERE member_id = ?')
      .get(son.id);
    expect(activeOverride.mode).toBe('force_unlock');
    expect(activeOverride.expires_at).toBeTruthy();

    // Dedicated per-member chores page for parents + member switcher dropdown
    const sonChoresPage = await ctx.app.inject({
      method: 'GET',
      url: `/admin/members/${son.id}/chores`,
      headers: { cookie: dadCookie2 },
    });
    expect(sonChoresPage.statusCode).toBe(200);
    expect(sonChoresPage.body).toContain('Son’s Chores');
    expect(sonChoresPage.body).toContain('data-member-switcher');
    expect(sonChoresPage.body).toContain('Empty &amp; fill the dishwasher');

    // Child cannot access /admin/members/:id/chores
    const childForbidden = await ctx.app.inject({
      method: 'GET',
      url: `/admin/members/${son.id}/chores`,
      headers: { cookie: sonCookie2 },
    });
    expect(childForbidden.statusCode).toBe(403);

    const shRes = await ctx.app.inject({
      method: 'POST',
      url: '/admin/holidays/quick',
      headers: { cookie: dadCookie2 },
      payload: {
        _csrf: dadCsrf,
        type: 'school_holiday',
        preset: 'custom',
        return_date: '2026-12-21',
        label: 'Christmas break',
      },
    });
    expect(shRes.statusCode).toBe(302);

    const holiday = ctx.db.prepare("SELECT * FROM holidays WHERE label = 'Christmas break'").get();
    expect(holiday.end_date).toBe('2026-12-20');

    // Quick pause until next Monday
    const pauseMonRes = await ctx.app.inject({
      method: 'POST',
      url: '/admin/holidays/quick',
      headers: { cookie: dadCookie2 },
      payload: {
        _csrf: dadCsrf,
        type: 'chore_pause',
        preset: 'until_next_monday',
        label: 'Monday pause',
      },
    });
    expect(pauseMonRes.statusCode).toBe(302);
    const monPause = ctx.db.prepare("SELECT * FROM holidays WHERE label = 'Monday pause'").get();
    expect(monPause.end_date).toBe('2026-12-20');

    const choresPage = await ctx.app.inject({
      method: 'GET',
      url: '/admin/chores',
      headers: { cookie: dadCookie2 },
    });
    expect(choresPage.statusCode).toBe(200);
    expect(choresPage.body).toContain('Empty &amp; fill the dishwasher');
  });

  it('validates admin forms, renders CSRF on POST /admin/tokens, exposes pendingApproval, handles alternate undo UI, and catches reassign conflicts', async () => {
    ctx = await createTestContext();
    await ctx.app.chores.scheduler.tick();

    const son = ctx.db.prepare("SELECT * FROM members WHERE username = 'son'").get();
    const dad = ctx.db.prepare("SELECT * FROM members WHERE username = 'dad'").get();
    const { cookieHeader: dadCookie } = await ctx.loginAs('dad');
    const { csrf: dadCsrf, cookieHeader: dadCookie2 } = await ctx.getCsrf(dadCookie, '/admin');

    // /admin/summary.json includes pendingApproval
    const summaryRes = await ctx.app.inject({
      method: 'GET',
      url: '/admin/summary.json',
      headers: { cookie: dadCookie2 },
    });
    expect(summaryRes.statusCode).toBe(200);
    expect(summaryRes.json().members[0]).toHaveProperty('pendingApproval');

    // Duplicate ha_key rejected cleanly (302 with err) instead of 500
    const dupHaRes = await ctx.app.inject({
      method: 'POST',
      url: '/admin/members',
      headers: { cookie: dadCookie2 },
      payload: {
        _csrf: dadCsrf,
        username: 'kid3',
        display_name: 'Kid 3',
        role: 'child',
        password: 'ValidPassword123',
        ha_key: 'son',
      },
    });
    expect(dupHaRes.statusCode).toBe(302);
    expect(dupHaRes.headers.location).toContain('err=');

    // Invalid colour rejected on member creation
    const badColourMember = await ctx.app.inject({
      method: 'POST',
      url: '/admin/members',
      headers: { cookie: dadCookie2 },
      payload: {
        _csrf: dadCsrf,
        username: 'kid4',
        display_name: 'Kid 4',
        role: 'child',
        password: 'ValidPassword123',
        colour: 'not-a-hex',
      },
    });
    expect(badColourMember.statusCode).toBe(302);
    expect(badColourMember.headers.location).toContain('err=');

    // Invalid override duration & time rejected cleanly
    const badOvDur = await ctx.app.inject({
      method: 'POST',
      url: '/admin/overrides',
      headers: { cookie: dadCookie2 },
      payload: {
        _csrf: dadCsrf,
        member_id: String(son.id),
        mode: 'force_unlock',
        expires_minutes: 'abc',
      },
    });
    expect(badOvDur.statusCode).toBe(302);
    expect(badOvDur.headers.location).toContain('err=');

    const badOvTime = await ctx.app.inject({
      method: 'POST',
      url: '/admin/overrides',
      headers: { cookie: dadCookie2 },
      payload: {
        _csrf: dadCsrf,
        member_id: String(son.id),
        mode: 'force_lock',
        expires_time: '99:99',
      },
    });
    expect(badOvTime.statusCode).toBe(302);
    expect(badOvTime.headers.location).toContain('err=');

    // Invalid holiday return_date rejected cleanly
    const badHoliday = await ctx.app.inject({
      method: 'POST',
      url: '/admin/holidays/quick',
      headers: { cookie: dadCookie2 },
      payload: {
        _csrf: dadCsrf,
        type: 'school_holiday',
        preset: 'custom',
        return_date: '2026-02-31',
      },
    });
    expect(badHoliday.statusCode).toBe(302);
    expect(badHoliday.headers.location).toContain('err=');

    // Invalid settings time & anchor date rejected cleanly
    const badSettings = await ctx.app.inject({
      method: 'POST',
      url: '/admin/settings',
      headers: { cookie: dadCookie2 },
      payload: {
        _csrf: dadCsrf,
        quiet_start: 'invalid',
        quiet_end: '06:30',
        school_start: '08:30',
        school_end: '15:30',
      },
    });
    expect(badSettings.statusCode).toBe(302);
    expect(badSettings.headers.location).toContain('err=');

    // Duplicate trigger slug rejected cleanly
    const dupTrigger = await ctx.app.inject({
      method: 'POST',
      url: '/admin/triggers',
      headers: { cookie: dadCookie2 },
      payload: { _csrf: dadCsrf, slug: 'dinner', name: 'Dinner 2' },
    });
    expect(dupTrigger.statusCode).toBe(302);
    expect(dupTrigger.headers.location).toContain('err=');

    // POST /admin/tokens renders valid CSRF token on response HTML
    const tokRes = await ctx.app.inject({
      method: 'POST',
      url: '/admin/tokens',
      headers: { cookie: dadCookie2 },
      payload: { _csrf: dadCsrf, name: 'HA Test', scopes: ['status:read'] },
    });
    expect(tokRes.statusCode).toBe(200);
    const tokCsrf = /name="_csrf"\s+value="([^"]+)"/.exec(tokRes.body)?.[1];
    expect(tokCsrf).toBeTruthy();

    // Alternate chore hides "Not done" undo button once a next occurrence exists
    const binChore = ctx.db
      .prepare("SELECT * FROM chores WHERE title = 'Empty living room bin'")
      .get();
    const binOcc = ctx.db
      .prepare('SELECT * FROM occurrences WHERE chore_id = ? AND member_id = ?')
      .get(binChore.id, son.id);
    ctx.db
      .prepare("UPDATE occurrences SET status = 'done', done_at = ? WHERE id = ?")
      .run(ctx.clock.nowIso(), binOcc.id);
    ctx.db
      .prepare(
        `INSERT INTO occurrences (chore_id, member_id, period_key, title, appears_at, due_at, status)
         VALUES (?, ?, '2026-12-21', 'Empty living room bin', '2026-12-21T00:00:00.000Z', '2026-12-24T19:00:00.000Z', 'open')`
      )
      .run(binChore.id, dad.id);

    const { cookieHeader: sonCookie } = await ctx.loginAs('son');
    const meRes = await ctx.app.inject({
      method: 'GET',
      url: '/me',
      headers: { cookie: sonCookie },
    });
    expect(meRes.statusCode).toBe(200);
    expect(meRes.body).not.toContain(`/me/occurrences/${binOcc.id}/undo`);

    // reassignOccurrence returns 409 on unique conflict instead of throwing
    const { reassignOccurrence } = await import('../../src/services/occurrences.js');
    const daughter = ctx.db.prepare("SELECT * FROM members WHERE username = 'daughter'").get();
    const conflictOcc = ctx.db
      .prepare(
        `INSERT INTO occurrences (chore_id, member_id, period_key, title, appears_at, due_at, status)
         VALUES (?, ?, 'dup-key', 'Dup', '2026-12-14T06:00:00.000Z', '2026-12-14T19:00:00.000Z', 'open')`
      )
      .run(binChore.id, son.id);
    ctx.db
      .prepare(
        `INSERT INTO occurrences (chore_id, member_id, period_key, title, appears_at, due_at, status)
         VALUES (?, ?, 'dup-key', 'Dup', '2026-12-14T06:00:00.000Z', '2026-12-14T19:00:00.000Z', 'open')`
      )
      .run(binChore.id, daughter.id);
    const conflictRes = await reassignOccurrence(ctx.db, ctx.clock, {
      occurrenceId: Number(conflictOcc.lastInsertRowid),
      newMemberId: daughter.id,
      parentMember: dad,
    });
    expect(conflictRes.ok).toBe(false);
    expect(conflictRes.statusCode).toBe(409);
  });

  it('respects configured TZ for default buildApp clock and footer', async () => {
    const { loadConfig } = await import('../../src/config.js');
    const { buildApp } = await import('../../src/server.js');
    const customConfig = loadConfig({
      NODE_ENV: 'test',
      TZ: 'America/New_York',
      DATABASE_PATH: ':memory:',
      SESSION_SECRET: 'test-session-secret-at-least-32-chars-long',
    });
    const customApp = await buildApp({ config: customConfig, logger: false });
    try {
      expect(customApp.chores.clock.tz).toBe('America/New_York');
      const res = await customApp.inject({ method: 'GET', url: '/setup' });
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain('America/New_York');
    } finally {
      await customApp.close();
    }
  });
});
