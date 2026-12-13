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
});
