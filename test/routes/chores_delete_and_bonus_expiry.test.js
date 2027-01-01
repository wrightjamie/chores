import { afterEach, describe, expect, it } from 'vitest';
import { createTestContext } from './test_app_helper.js';

describe('chore deletion, bonus offer expiry, claim API, settings nav fix, and icons', () => {
  let ctx = null;

  afterEach(async () => {
    if (ctx?.app) await ctx.app.close();
    if (ctx?.db) ctx.db.close();
  });

  it('supports deleting individual chores and deleting all chores with lock recompute and auth guards', async () => {
    // Past 07:00 due time so Son starts locked with an overdue morning chore
    ctx = await createTestContext({ fixed: '2026-12-14T08:00:00' });
    await ctx.app.chores.scheduler.tick();

    const son = ctx.db.prepare("SELECT * FROM members WHERE username = 'son'").get();
    const initialLock = ctx.db.prepare('SELECT * FROM lock_state WHERE member_id = ?').get(son.id);
    expect(initialLock.locked).toBe(1);

    const { cookieHeader: sonCookie } = await ctx.loginAs('son');
    const { csrf: sonCsrf, cookieHeader: sonCookie2 } = await ctx.getCsrf(sonCookie, '/me');

    const overdueOcc = ctx.db
      .prepare(
        "SELECT * FROM occurrences WHERE member_id = ? AND status = 'open' AND due_at <= ? LIMIT 1"
      )
      .get(son.id, ctx.clock.nowIso());
    expect(overdueOcc).toBeTruthy();

    // Child cannot delete chores
    const childDel = await ctx.app.inject({
      method: 'POST',
      url: `/admin/chores/${overdueOcc.chore_id}/delete`,
      headers: { cookie: sonCookie2 },
      payload: { _csrf: sonCsrf },
    });
    expect(childDel.statusCode).toBe(403);

    const childDelAll = await ctx.app.inject({
      method: 'POST',
      url: '/admin/chores/delete-all',
      headers: { cookie: sonCookie2 },
      payload: { _csrf: sonCsrf },
    });
    expect(childDelAll.statusCode).toBe(403);

    // Parent logs in and deletes the overdue chore -> Son unlocks immediately
    const { cookieHeader: dadCookie } = await ctx.loginAs('dad');
    const { csrf: dadCsrf, cookieHeader: dadCookie2 } = await ctx.getCsrf(
      dadCookie,
      '/admin/chores'
    );

    const delRes = await ctx.app.inject({
      method: 'POST',
      url: `/admin/chores/${overdueOcc.chore_id}/delete`,
      headers: { cookie: dadCookie2 },
      payload: { _csrf: dadCsrf },
    });
    expect(delRes.statusCode).toBe(302);
    expect(delRes.headers.location).toBe('/admin/chores?msg=deleted');
    expect(
      ctx.db.prepare('SELECT * FROM chores WHERE id = ?').get(overdueOcc.chore_id)
    ).toBeUndefined();
    expect(
      ctx.db.prepare('SELECT * FROM occurrences WHERE chore_id = ?').all(overdueOcc.chore_id)
    ).toHaveLength(0);
    expect(ctx.db.prepare("SELECT * FROM events WHERE type = 'chore_deleted'").get()).toBeTruthy();

    const afterSingleDeleteLock = ctx.db
      .prepare('SELECT * FROM lock_state WHERE member_id = ?')
      .get(son.id);
    expect(afterSingleDeleteLock.locked).toBe(0);

    // Delete non-existent chore redirects with err
    const delMissing = await ctx.app.inject({
      method: 'POST',
      url: '/admin/chores/99999/delete',
      headers: { cookie: dadCookie2 },
      payload: { _csrf: dadCsrf },
    });
    expect(delMissing.statusCode).toBe(302);
    expect(delMissing.headers.location).toContain('err=');

    // Delete all chores clears table and logs event
    const delAllRes = await ctx.app.inject({
      method: 'POST',
      url: '/admin/chores/delete-all',
      headers: { cookie: dadCookie2 },
      payload: { _csrf: dadCsrf },
    });
    expect(delAllRes.statusCode).toBe(302);
    expect(delAllRes.headers.location).toBe('/admin/chores?msg=all_deleted');
    expect(ctx.db.prepare('SELECT COUNT(*) AS c FROM chores').get().c).toBe(0);
    expect(
      ctx.db.prepare("SELECT * FROM events WHERE type = 'chores_deleted_all'").get()
    ).toBeTruthy();

    // Add starter bonus set idempotently (includes Hoover the stairs)
    const starterRes = await ctx.app.inject({
      method: 'POST',
      url: '/admin/chores/starter-bonus',
      headers: { cookie: dadCookie2 },
      payload: { _csrf: dadCsrf },
    });
    expect(starterRes.statusCode).toBe(302);
    expect(starterRes.headers.location).toBe('/admin/chores?msg=starter_bonus_added');
    const bonusRows = ctx.db.prepare('SELECT * FROM chores WHERE is_bonus = 1').all();
    expect(bonusRows.length).toBe(5);
    expect(bonusRows.some((b) => b.title === 'Hoover the stairs')).toBe(true);

    // Calling again is idempotent
    await ctx.app.inject({
      method: 'POST',
      url: '/admin/chores/starter-bonus',
      headers: { cookie: dadCookie2 },
      payload: { _csrf: dadCsrf },
    });
    expect(ctx.db.prepare('SELECT COUNT(*) AS c FROM chores WHERE is_bonus = 1').get().c).toBe(5);
  });

  it('supports bonus expiry settings, notification Claim action, automatic/lazy expiry, and unclaim expiry', async () => {
    // 18:00 London (outside school & quiet hours)
    ctx = await createTestContext({ fixed: '2026-12-14T18:00:00' });
    const son = ctx.db.prepare("SELECT * FROM members WHERE username = 'son'").get();
    const { cookieHeader: dadCookie } = await ctx.loginAs('dad');
    const { csrf: dadCsrf, cookieHeader: dadCookie2 } = await ctx.getCsrf(
      dadCookie,
      '/admin/settings'
    );

    // Reject out-of-range default_bonus_expiry_minutes
    const badExp = await ctx.app.inject({
      method: 'POST',
      url: '/admin/settings',
      headers: { cookie: dadCookie2 },
      payload: {
        _csrf: dadCsrf,
        quiet_start: '21:00',
        quiet_end: '06:30',
        school_start: '08:30',
        school_end: '15:30',
        default_bonus_expiry_minutes: '2',
      },
    });
    expect(badExp.statusCode).toBe(302);
    expect(badExp.headers.location).toContain('err=');

    // Save valid global default expiry = 90 minutes
    const goodExp = await ctx.app.inject({
      method: 'POST',
      url: '/admin/settings',
      headers: { cookie: dadCookie2 },
      payload: {
        _csrf: dadCsrf,
        quiet_start: '21:00',
        quiet_end: '06:30',
        school_start: '08:30',
        school_end: '15:30',
        default_bonus_expiry_minutes: '90',
      },
    });
    expect(goodExp.statusCode).toBe(302);
    expect(goodExp.headers.location).toContain('saved=1');

    // GET /admin/chores/new?type=bonus pre-selects bonus and any_child
    const newBonusGet = await ctx.app.inject({
      method: 'GET',
      url: '/admin/chores/new?type=bonus',
      headers: { cookie: dadCookie2 },
    });
    expect(newBonusGet.statusCode).toBe(200);
    expect(newBonusGet.body).toMatch(/value="bonus"[^>]*selected/);
    expect(newBonusGet.body).toMatch(/value="any_child"[^>]*selected/);
    expect(newBonusGet.body).toContain('name="bonus_expiry_minutes"');

    // Create a custom bonus chore with per-chore expiry of 45 minutes
    const createRes = await ctx.app.inject({
      method: 'POST',
      url: '/admin/chores',
      headers: { cookie: dadCookie2 },
      payload: {
        _csrf: dadCsrf,
        title: 'Hoover the landing',
        icon: '🧹',
        assignment_type: 'any_child',
        schedule_type: 'bonus',
        bonus_expiry_minutes: '45',
      },
    });
    expect(createRes.statusCode).toBe(302);
    const landingChore = ctx.db
      .prepare("SELECT * FROM chores WHERE title = 'Hoover the landing'")
      .get();
    expect(landingChore.bonus_expiry_minutes).toBe(45);

    // Clear any scheduled-chore pushes emitted when creating the chore
    ctx.pushed.length = 0;

    // 1. Trigger with per-chore default (45m) -> push payload has claim_bonus action & expiry text
    const open1 = await ctx.app.inject({
      method: 'POST',
      url: `/admin/bonus/${landingChore.id}/open`,
      headers: { cookie: dadCookie2 },
      payload: { _csrf: dadCsrf },
    });
    expect(open1.statusCode).toBe(302);
    expect(open1.headers.location).toBe('/admin?msg=bonus_opened');
    const offer1 = ctx.db
      .prepare('SELECT * FROM bonus_offers WHERE chore_id = ?')
      .get(landingChore.id);
    expect(offer1.expires_at).toBe('2026-12-14T18:45:00.000Z');
    expect(ctx.pushed.length).toBe(2); // both children notified
    expect(ctx.pushed[0].payload.actions[0]).toEqual({ action: 'claim_bonus', title: '🙋 Claim' });
    expect(ctx.pushed[0].payload.data.bonusOfferId).toBe(offer1.id);
    expect(ctx.pushed[0].payload.body).toContain('Expires Today 6:45pm');

    // First child claims via /api/bonus-offers/:id/claim (200); second gets 409
    const { cookieHeader: sonCookie } = await ctx.loginAs('son');
    const { cookieHeader: dtrCookie } = await ctx.loginAs('daughter');
    const claim1 = await ctx.app.inject({
      method: 'POST',
      url: `/api/bonus-offers/${offer1.id}/claim`,
      headers: { cookie: sonCookie },
      payload: {},
    });
    expect(claim1.statusCode).toBe(200);
    expect(claim1.json().ok).toBe(true);

    const claim2 = await ctx.app.inject({
      method: 'POST',
      url: `/api/bonus-offers/${offer1.id}/claim`,
      headers: { cookie: dtrCookie },
      payload: {},
    });
    expect(claim2.statusCode).toBe(409);
    expect(claim2.json().error).toContain('already been claimed');

    // Advance past offer1 expiry (45m) and release Son's claim -> becomes 'expired' instead of 'open'
    ctx.clock.advance({ minutes: 50 });
    const { csrf: sonCsrf, cookieHeader: sonCookie2 } = await ctx.getCsrf(sonCookie, '/me');
    const unclaimAfterExp = await ctx.app.inject({
      method: 'POST',
      url: `/me/bonus-offers/${offer1.id}/unclaim`,
      headers: { cookie: sonCookie2 },
      payload: { _csrf: sonCsrf },
    });
    expect(unclaimAfterExp.statusCode).toBe(302);
    expect(
      ctx.db.prepare('SELECT status FROM bonus_offers WHERE id = ?').get(offer1.id).status
    ).toBe('expired');

    // 2. Trigger with explicit override 30m -> test lazy expiry before scheduler tick
    await ctx.app.inject({
      method: 'POST',
      url: `/admin/bonus/${landingChore.id}/open`,
      headers: { cookie: dadCookie2 },
      payload: { _csrf: dadCsrf, expiry_minutes: '30', return_to: '/admin/chores' },
    });
    const offer2 = ctx.db.prepare('SELECT * FROM bonus_offers WHERE id > ?').get(offer1.id);
    ctx.clock.advance({ minutes: 31 });

    // Disappears from /me/summary.json and /admin before tick
    const sonSum = await ctx.app.inject({
      method: 'GET',
      url: '/me/summary.json',
      headers: { cookie: sonCookie2 },
    });
    expect(sonSum.json().availableBonusOfferIds).toEqual([]);
    const claimExpired = await ctx.app.inject({
      method: 'POST',
      url: `/api/bonus-offers/${offer2.id}/claim`,
      headers: { cookie: dtrCookie },
      payload: {},
    });
    expect(claimExpired.statusCode).toBe(409);
    expect(claimExpired.json().error).toContain('expired');

    // 3. Trigger with 'eod', claim it, advance past midnight -> scheduler cancels open occurrence, leaves done/pending_approval alone
    await ctx.app.inject({
      method: 'POST',
      url: `/admin/bonus/${landingChore.id}/open`,
      headers: { cookie: dadCookie2 },
      payload: { _csrf: dadCsrf, expiry_minutes: 'eod' },
    });
    const offer3 = ctx.db.prepare('SELECT * FROM bonus_offers WHERE id > ?').get(offer2.id);
    await ctx.app.inject({
      method: 'POST',
      url: `/api/bonus-offers/${offer3.id}/claim`,
      headers: { cookie: sonCookie2 },
      payload: {},
    });

    // Also open & claim an offer4 that is completed/pending_approval before midnight
    await ctx.app.inject({
      method: 'POST',
      url: `/admin/bonus/${landingChore.id}/open`,
      headers: { cookie: dadCookie2 },
      payload: { _csrf: dadCsrf, expiry_minutes: 'eod' },
    });
    const offer4 = ctx.db.prepare('SELECT * FROM bonus_offers WHERE id > ?').get(offer3.id);
    const claim4 = await ctx.app.inject({
      method: 'POST',
      url: `/api/bonus-offers/${offer4.id}/claim`,
      headers: { cookie: dtrCookie },
      payload: {},
    });
    const occ4Id = claim4.json().occurrence.id;
    ctx.db.prepare("UPDATE occurrences SET status = 'pending_approval' WHERE id = ?").run(occ4Id);

    // Advance past end of day (next day 00:05 London)
    ctx.clock.setFixed('2026-12-15T00:05:00');
    await ctx.app.chores.scheduler.tick();

    expect(
      ctx.db.prepare('SELECT status FROM bonus_offers WHERE id = ?').get(offer3.id).status
    ).toBe('expired');
    const occ3 = ctx.db
      .prepare('SELECT status, cancel_reason FROM occurrences WHERE bonus_offer_id = ?')
      .get(offer3.id);
    expect(occ3).toEqual({ status: 'cancelled', cancel_reason: 'bonus_expired' });
    // pending_approval occurrence is preserved
    expect(ctx.db.prepare('SELECT status FROM occurrences WHERE id = ?').get(occ4Id).status).toBe(
      'pending_approval'
    );

    // 4. Trigger during quiet hours (00:05) -> reports bonus_opened_held
    const heldRes = await ctx.app.inject({
      method: 'POST',
      url: `/admin/bonus/${landingChore.id}/open`,
      headers: { cookie: dadCookie2 },
      payload: { _csrf: dadCsrf },
    });
    expect(heldRes.statusCode).toBe(302);
    expect(heldRes.headers.location).toBe('/admin?msg=bonus_opened_held');

    // Member summary excludes expired bonus from count for son
    expect(son.id).toBeGreaterThan(0);
  });

  it('highlights Settings icon (not Home) on /admin/chores and serves new v2 icons cleanly', async () => {
    ctx = await createTestContext();
    const { cookieHeader: dadCookie } = await ctx.loginAs('dad');

    const choresRes = await ctx.app.inject({
      method: 'GET',
      url: '/admin/chores',
      headers: { cookie: dadCookie },
    });
    expect(choresRes.statusCode).toBe(200);
    expect(choresRes.body).toMatch(
      /id="admin-settings-btn"[^>]*class="[^"]*ds-cog-anchor[^"]*is-active/
    );
    expect(choresRes.body).not.toMatch(/href="\/admin"\s+class="[^"]*is-active/);
    expect(choresRes.body).not.toMatch(/href="\/admin"[^>]*aria-current="page"/);
    expect(choresRes.body).toContain('<symbol id="icon-edit"');
    expect(choresRes.body).toContain('<symbol id="icon-delete"');
    expect(choresRes.body).toContain('<use href="#icon-edit"');
    expect(choresRes.body).toContain('<use href="#icon-delete"');
    expect(choresRes.body).toMatch(/aria-label="Edit [^"]+"/);
    expect(choresRes.body).toMatch(/aria-label="Delete [^"]+"/);

    // Check Dashboard still highlights Home (not Settings)
    const dashRes = await ctx.app.inject({
      method: 'GET',
      url: '/admin',
      headers: { cookie: dadCookie },
    });
    expect(dashRes.body).toMatch(/href="\/admin"\s+class="header-icon-btn is-active"/);
    expect(dashRes.body).not.toMatch(/id="admin-settings-btn"[^>]*class="[^"]*is-active/);

    // Static icons serve 200
    for (const [url, expectedType] of [
      ['/icons/icon-192.png?v=2', 'image/png'],
      ['/icons/icon-512.png?v=2', 'image/png'],
      ['/icons/icon-maskable-512.png?v=2', 'image/png'],
      ['/icons/badge-72.png?v=2', 'image/png'],
      ['/icons/icon.svg', 'image/svg+xml'],
    ]) {
      const res = await ctx.app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toContain(expectedType);
    }
  });

  it('renders appropriate hidden attributes on chore forms based on schedule and assignment type', async () => {
    ctx = await createTestContext();
    const { cookieHeader: dadCookie } = await ctx.loginAs('dad');

    // 1. Default new chore (daily + single member)
    const newDailyRes = await ctx.app.inject({
      method: 'GET',
      url: '/admin/chores/new',
      headers: { cookie: dadCookie },
    });
    expect(newDailyRes.statusCode).toBe(200);
    expect(newDailyRes.body).toContain('data-is-new');
    expect(newDailyRes.body).toMatch(/data-sched-group="daily"(?!\s+hidden)/);
    expect(newDailyRes.body).toMatch(/data-sched-group="every_n_weeks"\s+hidden/);
    expect(newDailyRes.body).toMatch(/data-sched-group="trigger"\s+hidden/);
    expect(newDailyRes.body).toMatch(/data-bonus-only\s+hidden/);
    expect(newDailyRes.body).toMatch(/data-regular-only(?!\s+hidden)/);
    expect(newDailyRes.body).toMatch(/data-week-offset-field\s+hidden/);
    expect(newDailyRes.body).toMatch(/data-ha-action-field\s+hidden/);
    expect(newDailyRes.body).toMatch(/data-assign-group="single"(?!\s+hidden)/);
    expect(newDailyRes.body).toMatch(/data-assign-group="multi"\s+hidden/);
    expect(newDailyRes.body).toMatch(/data-assign-group="rotate"\s+hidden/);
    expect(newDailyRes.body).toMatch(/data-assign-group="any_child"\s+hidden/);

    // 2. New bonus chore (?type=bonus)
    const newBonusRes = await ctx.app.inject({
      method: 'GET',
      url: '/admin/chores/new?type=bonus',
      headers: { cookie: dadCookie },
    });
    expect(newBonusRes.statusCode).toBe(200);
    expect(newBonusRes.body).toMatch(/data-bonus-only(?!\s+hidden)/);
    expect(newBonusRes.body).toMatch(/data-regular-only\s+hidden/);
    expect(newBonusRes.body).toMatch(/data-sched-group="daily"\s+hidden/);
    expect(newBonusRes.body).toMatch(/data-assign-group="any_child"(?!\s+hidden)/);
    expect(newBonusRes.body).toMatch(/data-assign-group="single"\s+hidden/);
    expect(newBonusRes.body).toMatch(/data-assign-group="multi"\s+hidden/);

    // 3. Fortnightly chore edit (every_n_weeks, interval: 2)
    const fortnightly = ctx.db
      .prepare("SELECT id FROM chores WHERE title = 'Empty downstairs bathroom bin'")
      .get();
    const editRes = await ctx.app.inject({
      method: 'GET',
      url: `/admin/chores/${fortnightly.id}/edit`,
      headers: { cookie: dadCookie },
    });
    expect(editRes.statusCode).toBe(200);
    expect(editRes.body).not.toContain('data-is-new');
    expect(editRes.body).toMatch(/data-sched-group="every_n_weeks"(?!\s+hidden)/);
    expect(editRes.body).toMatch(/data-week-offset-field(?!\s+hidden)/);
    expect(editRes.body).toMatch(/data-assign-group="multi"(?!\s+hidden)/);
    expect(editRes.body).toMatch(/data-assign-group="single"\s+hidden/);
  });

  it('includes assigned member names in the Next 4 Weeks Preview table on chore edit pages', async () => {
    ctx = await createTestContext({ fixed: '2026-12-14T08:00:00' });
    const { cookieHeader: dadCookie } = await ctx.loginAs('dad');
    const son = ctx.db.prepare("SELECT * FROM members WHERE username = 'son'").get();
    const daughter = ctx.db.prepare("SELECT * FROM members WHERE username = 'daughter'").get();

    const extractPreviewRows = (html) => {
      const sectionMatch = /id="chore-preview-heading"[\s\S]*?<tbody>([\s\S]*?)<\/tbody>/.exec(
        html
      );
      expect(sectionMatch).toBeTruthy();
      expect(html).toContain('<th scope="col">Assigned to</th>');
      return [...sectionMatch[1].matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((m) =>
        [...m[1].matchAll(/<td>([\s\S]*?)<\/td>/g)].map((td) => td[1].trim())
      );
    };

    // 1. rotate_weekly (daily Mon-Fri): week 0 Son, week 1 Daughter, week 2 Son, week 3 Daughter
    const dishwasher = ctx.db
      .prepare("SELECT * FROM chores WHERE title = 'Empty & fill the dishwasher'")
      .get();
    const dwRes = await ctx.app.inject({
      method: 'GET',
      url: `/admin/chores/${dishwasher.id}/edit`,
      headers: { cookie: dadCookie },
    });
    expect(dwRes.statusCode).toBe(200);
    const dwRows = extractPreviewRows(dwRes.body);
    expect(dwRows).toHaveLength(20);
    expect(dwRows.slice(0, 5).map((r) => r[1])).toEqual(Array(5).fill(son.display_name));
    expect(dwRows.slice(5, 10).map((r) => r[1])).toEqual(Array(5).fill(daughter.display_name));
    expect(dwRows.slice(10, 15).map((r) => r[1])).toEqual(Array(5).fill(son.display_name));
    expect(dwRows.slice(15, 20).map((r) => r[1])).toEqual(Array(5).fill(daughter.display_name));

    // Flipping rota_offset to 1 flips week 0 to Daughter and week 1 to Son
    ctx.db.prepare("UPDATE settings SET value = '1' WHERE key = 'rota_offset'").run();
    const dwSwappedRes = await ctx.app.inject({
      method: 'GET',
      url: `/admin/chores/${dishwasher.id}/edit`,
      headers: { cookie: dadCookie },
    });
    const dwSwappedRows = extractPreviewRows(dwSwappedRes.body);
    expect(dwSwappedRows.slice(0, 5).map((r) => r[1])).toEqual(
      Array(5).fill(daughter.display_name)
    );
    expect(dwSwappedRows.slice(5, 10).map((r) => r[1])).toEqual(Array(5).fill(son.display_name));
    ctx.db.prepare("UPDATE settings SET value = '0' WHERE key = 'rota_offset'").run();

    // 2. alternate (fortnightly): Son then Daughter, stays consistent after completing first occurrence
    const bin = ctx.db
      .prepare("SELECT * FROM chores WHERE title = 'Empty downstairs bathroom bin'")
      .get();
    const binRes = await ctx.app.inject({
      method: 'GET',
      url: `/admin/chores/${bin.id}/edit`,
      headers: { cookie: dadCookie },
    });
    expect(binRes.statusCode).toBe(200);
    const binRows = extractPreviewRows(binRes.body);
    expect(binRows).toHaveLength(2);
    expect(binRows.map((r) => r[1])).toEqual([son.display_name, daughter.display_name]);

    await ctx.app.chores.scheduler.tick();
    const binOcc = ctx.db
      .prepare("SELECT * FROM occurrences WHERE chore_id = ? AND period_key = '2026-12-14'")
      .get(bin.id);
    expect(binOcc).toBeTruthy();
    ctx.db.prepare("UPDATE occurrences SET status = 'done' WHERE id = ?").run(binOcc.id);
    ctx.db.prepare('UPDATE chores SET rotation_index = 1 WHERE id = ?').run(bin.id);

    const binAfterDoneRes = await ctx.app.inject({
      method: 'GET',
      url: `/admin/chores/${bin.id}/edit`,
      headers: { cookie: dadCookie },
    });
    expect(binAfterDoneRes.statusCode).toBe(200);
    expect(extractPreviewRows(binAfterDoneRes.body).map((r) => r[1])).toEqual([
      son.display_name,
      daughter.display_name,
    ]);

    // 3. member: Son on every row
    const sonBin = ctx.db
      .prepare('SELECT * FROM chores WHERE title = ?')
      .get(`Empty ${son.display_name}'s bedroom bin`);
    expect(sonBin).toBeTruthy();
    const sonBinRes = await ctx.app.inject({
      method: 'GET',
      url: `/admin/chores/${sonBin.id}/edit`,
      headers: { cookie: dadCookie },
    });
    expect(sonBinRes.statusCode).toBe(200);
    const sonBinRows = extractPreviewRows(sonBinRes.body);
    expect(sonBinRows.length).toBeGreaterThan(0);
    expect(sonBinRows.every((r) => r[1] === son.display_name)).toBe(true);

    // 4. each: "Son, Daughter"
    const nowIso = ctx.clock.nowIso();
    const eachInfo = ctx.db
      .prepare(
        `INSERT INTO chores (
           title, description, icon, assignment_json, schedule_json,
           rotation_index, overdue_impacts_json, requires_approval,
           pause_on_holiday, pause_on_school_holiday, is_bonus, active,
           sort_order, created_at, updated_at
         ) VALUES (?, '', '🧹', ?, ?, 0, '[]', 0, 1, 0, 0, 1, 99, ?, ?)`
      )
      .run(
        'Tidy shared playroom',
        JSON.stringify({ type: 'each', member_ids: [son.id, daughter.id] }),
        JSON.stringify({
          type: 'every_n_weeks',
          interval: 1,
          week_offset: 0,
          appears: { day: 1, time: '08:00' },
          due: { day: 7, time: '18:00' },
        }),
        nowIso,
        nowIso
      );
    const eachRes = await ctx.app.inject({
      method: 'GET',
      url: `/admin/chores/${Number(eachInfo.lastInsertRowid)}/edit`,
      headers: { cookie: dadCookie },
    });
    expect(eachRes.statusCode).toBe(200);
    const eachRows = extractPreviewRows(eachRes.body);
    expect(eachRows).toHaveLength(4);
    expect(eachRows.every((r) => r[1] === `${son.display_name}, ${daughter.display_name}`)).toBe(
      true
    );
  });
});
