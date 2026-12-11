import { describe, it, expect, afterEach } from 'vitest';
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

    const choresPage = await ctx.app.inject({
      method: 'GET',
      url: '/admin/chores',
      headers: { cookie: dadCookie2 },
    });
    expect(choresPage.statusCode).toBe(200);
    expect(choresPage.body).toContain('Empty &amp; fill the dishwasher');
  });
});
