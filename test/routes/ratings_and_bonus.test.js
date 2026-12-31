import { describe, it, expect, afterEach } from 'vitest';
import { createApiToken } from '../../src/services/auth.js';
import { createTestContext } from './test_app_helper.js';

describe('ratings, criteria, late multiplier, weekly score, and bonus chores routes', () => {
  let ctx = null;

  afterEach(async () => {
    if (ctx?.app) await ctx.app.close();
    if (ctx?.db) ctx.db.close();
  });

  it('supports criteria descriptions, editable late multiplier, rating/re-rating, QC inline rating, and API v1 weekly_score', async () => {
    // Monday 2026-12-14 06:30 London (before 07:00 due time)
    ctx = await createTestContext({ fixed: '2026-12-14T06:30:00' });
    await ctx.app.chores.scheduler.tick();

    const son = ctx.db.prepare("SELECT * FROM members WHERE username = 'son'").get();
    const { cookieHeader: dadCookie } = await ctx.loginAs('dad');
    const { csrf: dadCsrf, cookieHeader: dadCookie2 } = await ctx.getCsrf(dadCookie, '/admin');

    // Update late_multiplier in /admin/settings (reject invalid > 1, accept 0.5)
    const badMult = await ctx.app.inject({
      method: 'POST',
      url: '/admin/settings',
      headers: { cookie: dadCookie2 },
      payload: {
        _csrf: dadCsrf,
        quiet_start: '21:00',
        quiet_end: '06:30',
        school_start: '08:30',
        school_end: '15:30',
        school_days: ['1', '2', '3', '4', '5'],
        late_multiplier: '1.5',
      },
    });
    expect(badMult.statusCode).toBe(302);
    expect(badMult.headers.location).toContain('err=');

    const goodMult = await ctx.app.inject({
      method: 'POST',
      url: '/admin/settings',
      headers: { cookie: dadCookie2 },
      payload: {
        _csrf: dadCsrf,
        quiet_start: '21:00',
        quiet_end: '06:30',
        school_start: '08:30',
        school_end: '15:30',
        school_days: ['1', '2', '3', '4', '5'],
        late_multiplier: '0.5',
      },
    });
    expect(goodMult.statusCode).toBe(302);
    expect(goodMult.headers.location).toContain('saved=1');

    // Create a new daily QC chore with star criteria for Son
    const createRes = await ctx.app.inject({
      method: 'POST',
      url: '/admin/chores',
      headers: { cookie: dadCookie2 },
      payload: {
        _csrf: dadCsrf,
        title: 'Make bed',
        description: '5★: Duvet smooth, pillows neat.\n3★: Pulled up roughly.',
        icon: '🛏️',
        assignment_type: 'member',
        member_id: String(son.id),
        schedule_type: 'daily',
        days: ['1'],
        daily_appears: '06:00',
        daily_due: '07:00',
        requires_approval: '1',
      },
    });
    expect(createRes.statusCode).toBe(302);

    const bedOcc = ctx.db
      .prepare("SELECT * FROM occurrences WHERE title = 'Make bed' AND member_id = ?")
      .get(son.id);
    expect(bedOcc).toBeTruthy();

    // Son views /me and sees Star criteria disclosure
    const { cookieHeader: sonCookie } = await ctx.loginAs('son');
    const {
      csrf: sonCsrf,
      cookieHeader: sonCookie2,
      res: meRes,
    } = await ctx.getCsrf(sonCookie, '/me');
    expect(meRes.statusCode).toBe(200);
    expect(meRes.body).toContain('Star criteria');
    expect(meRes.body).toContain('Duvet smooth, pillows neat.');

    // Son submits QC chore on time (06:30 <= 07:00)
    await ctx.app.inject({
      method: 'POST',
      url: `/me/occurrences/${bedOcc.id}/done`,
      headers: { cookie: sonCookie2 },
      payload: { _csrf: sonCsrf },
    });

    // Advance past 07:00 so dishwasher is overdue (counts as 0★)
    ctx.clock.setFixed('2026-12-14T08:00:00');

    // Parent approves Make bed with 5★ inline rating
    const approveRes = await ctx.app.inject({
      method: 'POST',
      url: `/admin/occurrences/${bedOcc.id}/approve`,
      headers: { cookie: dadCookie2 },
      payload: { _csrf: dadCsrf, rating: '5' },
    });
    expect(approveRes.statusCode).toBe(302);

    // Check API v1 status exposes weekly_score: (5 + 0) / 2 = 2.5
    const tok = createApiToken(ctx.db, ctx.clock, { name: 'HA', scopes: 'status:read' });
    const status1 = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/status',
      headers: { authorization: `Bearer ${tok.rawToken}` },
    });
    const sonStatus1 = status1.json().members.find((m) => m.ha_key === 'son');
    expect(sonStatus1.weekly_score).toBe(2.5);

    // Son completes overdue dishwasher late (at 08:00 > 07:00)
    const dishwasherOcc = ctx.db
      .prepare(
        "SELECT * FROM occurrences WHERE title = 'Empty & fill the dishwasher' AND member_id = ? AND period_key = '2026-12-14'"
      )
      .get(son.id);
    await ctx.app.inject({
      method: 'POST',
      url: `/me/occurrences/${dishwasherOcc.id}/done`,
      headers: { cookie: sonCookie2 },
      payload: { _csrf: sonCsrf },
    });

    // Appears in /admin Rate Completed Chores queue as Late
    const adminRes = await ctx.app.inject({
      method: 'GET',
      url: '/admin',
      headers: { cookie: dadCookie2 },
    });
    expect(adminRes.body).toContain('Rate Completed Chores');
    expect(adminRes.body).toContain('Late (×0.5)');

    // Parent rates late dishwasher 4★ -> effective 2.0★ -> weekly avg = (5 + 2) / 2 = 3.5
    const rateRes = await ctx.app.inject({
      method: 'POST',
      url: `/admin/occurrences/${dishwasherOcc.id}/rate`,
      headers: { cookie: dadCookie2 },
      payload: { _csrf: dadCsrf, rating: '4', return_to: `/admin/members/${son.id}/chores` },
    });
    expect(rateRes.statusCode).toBe(302);
    expect(rateRes.headers.location).toBe(`/admin/members/${son.id}/chores`);

    // Child can no longer undo rated chore
    const undoBlocked = await ctx.app.inject({
      method: 'POST',
      url: `/me/occurrences/${dishwasherOcc.id}/undo`,
      headers: { cookie: sonCookie2 },
      payload: { _csrf: sonCsrf },
    });
    expect(undoBlocked.statusCode).toBe(409);

    // Check /me/history shows rating and late penalty
    const histRes = await ctx.app.inject({
      method: 'GET',
      url: '/me/history',
      headers: { cookie: sonCookie2 },
    });
    expect(histRes.statusCode).toBe(200);
    expect(histRes.body).toContain('4★ → 2.0★ (late)');
    expect(histRes.body).toContain('3.5★');

    // Parent re-rates dishwasher to 2★ -> effective 1.0★ -> weekly avg = (5 + 1) / 2 = 3.0
    await ctx.app.inject({
      method: 'POST',
      url: `/admin/occurrences/${dishwasherOcc.id}/rate`,
      headers: { cookie: dadCookie2 },
      payload: { _csrf: dadCsrf, rating: '2' },
    });

    const summaryRes = await ctx.app.inject({
      method: 'GET',
      url: '/me/summary.json',
      headers: { cookie: sonCookie2 },
    });
    expect(summaryRes.json().weeklyScore.finalScore).toBe(3);

    // Backward-compatible QC approval without rating still works
    const qcChore = ctx.db
      .prepare(
        "INSERT INTO chores (title, assignment_json, schedule_json, requires_approval, created_at, updated_at) VALUES ('QC Unrated', ?, ?, 1, ?, ?)"
      )
      .run(
        JSON.stringify({ type: 'member', member_id: son.id }),
        JSON.stringify({ type: 'daily', days: [1], appears: '06:00', due: '07:00' }),
        ctx.clock.nowIso(),
        ctx.clock.nowIso()
      );
    const qcOcc = ctx.db
      .prepare(
        "INSERT INTO occurrences (chore_id, member_id, period_key, title, requires_approval, appears_at, due_at, status) VALUES (?, ?, '2026-12-14', 'QC Unrated', 1, ?, ?, 'pending_approval')"
      )
      .run(Number(qcChore.lastInsertRowid), son.id, ctx.clock.nowIso(), ctx.clock.nowIso());
    const approveNoRating = await ctx.app.inject({
      method: 'POST',
      url: `/admin/occurrences/${Number(qcOcc.lastInsertRowid)}/approve`,
      headers: { cookie: dadCookie2 },
      payload: { _csrf: dadCsrf },
    });
    expect(approveNoRating.statusCode).toBe(302);
    expect(
      ctx.db
        .prepare('SELECT status, rating FROM occurrences WHERE id = ?')
        .get(Number(qcOcc.lastInsertRowid))
    ).toEqual({ status: 'done', rating: null });
  });

  it('supports full on-demand bonus chore lifecycle and boosts weekly score above 5.0', async () => {
    ctx = await createTestContext({ fixed: '2026-12-14T18:00:00' });
    const son = ctx.db.prepare("SELECT * FROM members WHERE username = 'son'").get();
    const bonusChore = ctx.db
      .prepare("SELECT * FROM chores WHERE title = 'Wash up the pans after dinner'")
      .get();
    expect(bonusChore).toBeTruthy();
    expect(bonusChore.is_bonus).toBe(1);

    const { cookieHeader: dadCookie } = await ctx.loginAs('dad');
    const { csrf: dadCsrf, cookieHeader: dadCookie2 } = await ctx.getCsrf(dadCookie, '/admin');

    // Give Son a single 5★ regular chore this week so we can prove score exceeds 5.0
    const regChore = ctx.db
      .prepare("SELECT * FROM chores WHERE title = 'Take out the recycling'")
      .get();
    ctx.db
      .prepare(
        `INSERT INTO occurrences (
           chore_id, member_id, period_key, title, appears_at, due_at, status, done_at, rating
         ) VALUES (?, ?, '2026-12-14', 'Take out the recycling', '2026-12-14T06:00:00.000Z', '2026-12-14T07:00:00.000Z', 'done', '2026-12-14T06:45:00.000Z', 5)`
      )
      .run(regChore.id, son.id);

    // Parent opens bonus chore offer
    const openRes = await ctx.app.inject({
      method: 'POST',
      url: `/admin/bonus/${bonusChore.id}/open`,
      headers: { cookie: dadCookie2 },
      payload: { _csrf: dadCsrf },
    });
    expect(openRes.statusCode).toBe(302);
    const offer = ctx.db
      .prepare('SELECT * FROM bonus_offers WHERE chore_id = ?')
      .get(bonusChore.id);
    expect(offer.status).toBe('open');

    // Both children can see it; Son claims it
    const { cookieHeader: sonCookie } = await ctx.loginAs('son');
    const { cookieHeader: dtrCookie } = await ctx.loginAs('daughter');
    const {
      csrf: sonCsrf,
      cookieHeader: sonCookie2,
      res: sonMe,
    } = await ctx.getCsrf(sonCookie, '/me');
    const { csrf: dtrCsrf, cookieHeader: dtrCookie2 } = await ctx.getCsrf(dtrCookie, '/me');
    expect(sonMe.body).toContain('Wash up the pans after dinner');

    const sonClaim = await ctx.app.inject({
      method: 'POST',
      url: `/me/bonus-offers/${offer.id}/claim`,
      headers: { cookie: sonCookie2 },
      payload: { _csrf: sonCsrf },
    });
    expect(sonClaim.statusCode).toBe(302);

    // Daughter attempting to claim the already-claimed offer gets 409 (JSON)
    const dtrClaimConflict = await ctx.app.inject({
      method: 'POST',
      url: `/me/bonus-offers/${offer.id}/claim`,
      headers: { cookie: dtrCookie2, accept: 'application/json' },
      payload: { _csrf: dtrCsrf },
    });
    expect(dtrClaimConflict.statusCode).toBe(409);

    // Son releases it -> Daughter claims it
    const sonUnclaim = await ctx.app.inject({
      method: 'POST',
      url: `/me/bonus-offers/${offer.id}/unclaim`,
      headers: { cookie: sonCookie2 },
      payload: { _csrf: sonCsrf },
    });
    expect(sonUnclaim.statusCode).toBe(302);

    const dtrClaimOk = await ctx.app.inject({
      method: 'POST',
      url: `/me/bonus-offers/${offer.id}/claim`,
      headers: { cookie: dtrCookie2 },
      payload: { _csrf: dtrCsrf },
    });
    expect(dtrClaimOk.statusCode).toBe(302);

    // Wait—also test cancelling a second offer opened by parent
    await ctx.app.inject({
      method: 'POST',
      url: `/admin/bonus/${bonusChore.id}/open`,
      headers: { cookie: dadCookie2 },
      payload: { _csrf: dadCsrf },
    });
    const offer2 = ctx.db.prepare('SELECT * FROM bonus_offers WHERE id > ?').get(offer.id);
    const cancelRes = await ctx.app.inject({
      method: 'POST',
      url: `/admin/bonus-offers/${offer2.id}/cancel`,
      headers: { cookie: dadCookie2 },
      payload: { _csrf: dadCsrf },
    });
    expect(cancelRes.statusCode).toBe(302);
    expect(
      ctx.db.prepare('SELECT status FROM bonus_offers WHERE id = ?').get(offer2.id).status
    ).toBe('cancelled');

    // Parent releases Daughter's claim so Son can claim & complete it
    await ctx.app.inject({
      method: 'POST',
      url: `/admin/bonus-offers/${offer.id}/unclaim`,
      headers: { cookie: dadCookie2 },
      payload: { _csrf: dadCsrf },
    });
    await ctx.app.inject({
      method: 'POST',
      url: `/me/bonus-offers/${offer.id}/claim`,
      headers: { cookie: sonCookie2 },
      payload: { _csrf: sonCsrf },
    });

    const bonusOcc = ctx.db
      .prepare('SELECT * FROM occurrences WHERE bonus_offer_id = ?')
      .get(offer.id);
    expect(bonusOcc.is_bonus).toBe(1);

    // Son completes the bonus chore
    await ctx.app.inject({
      method: 'POST',
      url: `/me/occurrences/${bonusOcc.id}/done`,
      headers: { cookie: sonCookie2 },
      payload: { _csrf: sonCsrf },
    });
    expect(
      ctx.db.prepare('SELECT status FROM bonus_offers WHERE id = ?').get(offer.id).status
    ).toBe('completed');

    // Parent rates bonus chore 4★ -> boosts Son from 5.0 to 5.4 (uncapped!)
    await ctx.app.inject({
      method: 'POST',
      url: `/admin/occurrences/${bonusOcc.id}/rate`,
      headers: { cookie: dadCookie2 },
      payload: { _csrf: dadCsrf, rating: '4' },
    });

    const sonSummary = await ctx.app.inject({
      method: 'GET',
      url: '/me/summary.json',
      headers: { cookie: sonCookie2 },
    });
    expect(sonSummary.json().weeklyScore.baseAverage).toBe(5);
    expect(sonSummary.json().weeklyScore.bonusBoost).toBe(0.4);
    expect(sonSummary.json().weeklyScore.finalScore).toBe(5.4);

    // /me renders 5.4★ with boosted highlight class
    const sonMeAfter = await ctx.app.inject({
      method: 'GET',
      url: '/me',
      headers: { cookie: sonCookie2 },
    });
    expect(sonMeAfter.body).toContain('5.4★');
    expect(sonMeAfter.body).toContain('is-boosted');
  });

  it('supports adjustable global and per-chore bonus score per star', async () => {
    ctx = await createTestContext({ fixed: '2026-12-14T06:30:00' });
    const son = ctx.db.prepare("SELECT * FROM members WHERE username = 'son'").get();
    const { cookieHeader: dadCookie } = await ctx.loginAs('dad');
    const { csrf: dadCsrf, cookieHeader: dadCookie2 } = await ctx.getCsrf(dadCookie, '/admin');

    // Out-of-range global bonus_points_per_star rejected
    const badGlobal = await ctx.app.inject({
      method: 'POST',
      url: '/admin/settings',
      headers: { cookie: dadCookie2 },
      payload: {
        _csrf: dadCsrf,
        quiet_start: '21:00',
        quiet_end: '06:30',
        school_start: '08:30',
        school_end: '15:30',
        school_days: ['1', '2', '3', '4', '5'],
        bonus_points_per_star: '6',
      },
    });
    expect(badGlobal.statusCode).toBe(302);
    expect(badGlobal.headers.location).toContain('err=');

    // Valid global bonus_points_per_star = 0.2
    const goodGlobal = await ctx.app.inject({
      method: 'POST',
      url: '/admin/settings',
      headers: { cookie: dadCookie2 },
      payload: {
        _csrf: dadCsrf,
        quiet_start: '21:00',
        quiet_end: '06:30',
        school_start: '08:30',
        school_end: '15:30',
        school_days: ['1', '2', '3', '4', '5'],
        bonus_points_per_star: '0.2',
      },
    });
    expect(goodGlobal.statusCode).toBe(302);
    expect(goodGlobal.headers.location).toContain('saved=1');

    // Seed a single 4★ regular chore for Son
    const regChore = ctx.db
      .prepare("SELECT * FROM chores WHERE title = 'Take out the recycling'")
      .get();
    ctx.db
      .prepare(
        `INSERT INTO occurrences (
           chore_id, member_id, period_key, title, appears_at, due_at, status, done_at, rating
         ) VALUES (?, ?, '2026-12-14', 'Take out the recycling', '2026-12-14T06:00:00.000Z', '2026-12-14T07:00:00.000Z', 'done', '2026-12-14T06:45:00.000Z', 4)`
      )
      .run(regChore.id, son.id);

    // Starter bonus chore inherits global 0.2 -> 3★ gives +0.6 (total 4.6)
    const starterBonus = ctx.db
      .prepare("SELECT * FROM chores WHERE title = 'Wash up the pans after dinner'")
      .get();
    await ctx.app.inject({
      method: 'POST',
      url: `/admin/bonus/${starterBonus.id}/open`,
      headers: { cookie: dadCookie2 },
      payload: { _csrf: dadCsrf },
    });
    const offer1 = ctx.db
      .prepare('SELECT * FROM bonus_offers WHERE chore_id = ?')
      .get(starterBonus.id);

    const { cookieHeader: sonCookie } = await ctx.loginAs('son');
    const {
      csrf: sonCsrf,
      cookieHeader: sonCookie2,
      res: sonMeOpen,
    } = await ctx.getCsrf(sonCookie, '/me');
    expect(sonMeOpen.body).toContain('+0.2★ per star');

    await ctx.app.inject({
      method: 'POST',
      url: `/me/bonus-offers/${offer1.id}/claim`,
      headers: { cookie: sonCookie2 },
      payload: { _csrf: sonCsrf },
    });
    const occ1 = ctx.db
      .prepare('SELECT * FROM occurrences WHERE bonus_offer_id = ?')
      .get(offer1.id);
    await ctx.app.inject({
      method: 'POST',
      url: `/me/occurrences/${occ1.id}/done`,
      headers: { cookie: sonCookie2 },
      payload: { _csrf: sonCsrf },
    });
    await ctx.app.inject({
      method: 'POST',
      url: `/admin/occurrences/${occ1.id}/rate`,
      headers: { cookie: dadCookie2 },
      payload: { _csrf: dadCsrf, rating: '3' },
    });

    const summary1 = await ctx.app.inject({
      method: 'GET',
      url: '/me/summary.json',
      headers: { cookie: sonCookie2 },
    });
    expect(summary1.json().weeklyScore.bonusBoost).toBe(0.6);
    expect(summary1.json().weeklyScore.finalScore).toBe(4.6);

    // Create a bonus chore with a per-chore override of 0.25
    const createBonusRes = await ctx.app.inject({
      method: 'POST',
      url: '/admin/chores',
      headers: { cookie: dadCookie2 },
      payload: {
        _csrf: dadCsrf,
        title: 'Clean the car',
        icon: '🚗',
        assignment_type: 'any_child',
        schedule_type: 'bonus',
        bonus_points_per_star: '0.25',
      },
    });
    expect(createBonusRes.statusCode).toBe(302);
    const carChore = ctx.db.prepare("SELECT * FROM chores WHERE title = 'Clean the car'").get();
    expect(carChore.bonus_points_per_star).toBe(0.25);

    const choresList = await ctx.app.inject({
      method: 'GET',
      url: '/admin/chores',
      headers: { cookie: dadCookie2 },
    });
    expect(choresList.body).toContain('(+0.25★/star)');
    expect(choresList.body).toContain('(+0.2★/star)');

    // Complete & rate the per-chore override bonus chore (2★ * 0.25 = +0.5 -> total boost 1.1, final 5.1)
    await ctx.app.inject({
      method: 'POST',
      url: `/admin/bonus/${carChore.id}/open`,
      headers: { cookie: dadCookie2 },
      payload: { _csrf: dadCsrf },
    });
    const offer2 = ctx.db.prepare('SELECT * FROM bonus_offers WHERE chore_id = ?').get(carChore.id);
    const adminPage = await ctx.app.inject({
      method: 'GET',
      url: '/admin',
      headers: { cookie: dadCookie2 },
    });
    expect(adminPage.body).toContain('+0.25★ per star');

    await ctx.app.inject({
      method: 'POST',
      url: `/me/bonus-offers/${offer2.id}/claim`,
      headers: { cookie: sonCookie2 },
      payload: { _csrf: sonCsrf },
    });
    const occ2 = ctx.db
      .prepare('SELECT * FROM occurrences WHERE bonus_offer_id = ?')
      .get(offer2.id);
    await ctx.app.inject({
      method: 'POST',
      url: `/me/occurrences/${occ2.id}/done`,
      headers: { cookie: sonCookie2 },
      payload: { _csrf: sonCsrf },
    });
    await ctx.app.inject({
      method: 'POST',
      url: `/admin/occurrences/${occ2.id}/rate`,
      headers: { cookie: dadCookie2 },
      payload: { _csrf: dadCsrf, rating: '2' },
    });

    const summary2 = await ctx.app.inject({
      method: 'GET',
      url: '/me/summary.json',
      headers: { cookie: sonCookie2 },
    });
    expect(summary2.json().weeklyScore.bonusBoost).toBe(1.1);
    expect(summary2.json().weeklyScore.finalScore).toBe(5.1);

    // Clear the per-chore override -> falls back to global 0.2 (2★ * 0.2 = +0.4 -> boost 1.0, final 5.0)
    const clearOverrideRes = await ctx.app.inject({
      method: 'POST',
      url: `/admin/chores/${carChore.id}`,
      headers: { cookie: dadCookie2 },
      payload: {
        _csrf: dadCsrf,
        title: 'Clean the car',
        icon: '🚗',
        assignment_type: 'any_child',
        schedule_type: 'bonus',
        bonus_points_per_star: '',
      },
    });
    expect(clearOverrideRes.statusCode).toBe(302);
    expect(
      ctx.db.prepare('SELECT bonus_points_per_star FROM chores WHERE id = ?').get(carChore.id)
        .bonus_points_per_star
    ).toBeNull();

    const summary3 = await ctx.app.inject({
      method: 'GET',
      url: '/me/summary.json',
      headers: { cookie: sonCookie2 },
    });
    expect(summary3.json().weeklyScore.bonusBoost).toBe(1);
    expect(summary3.json().weeklyScore.finalScore).toBe(5);
  });
});
