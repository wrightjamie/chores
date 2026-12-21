import { describe, it, expect, afterEach } from 'vitest';
import { createTestContext } from './test_app_helper.js';

describe('chore trading routes & workflows', () => {
  let ctx = null;

  afterEach(async () => {
    if (ctx?.app) await ctx.app.close();
    if (ctx?.db) ctx.db.close();
  });

  function insertOpenOcc(choreId, memberId, periodKey, title, dueAtIso) {
    const info = ctx.db
      .prepare(
        `INSERT INTO occurrences (
           chore_id, member_id, period_key, title, icon, appears_at, due_at, status
         ) VALUES (?, ?, ?, ?, '🧹', '2026-12-14T06:00:00.000Z', ?, 'open')`
      )
      .run(choreId, memberId, periodKey, title, dueAtIso);
    return Number(info.lastInsertRowid);
  }

  it('supports two-way chore swaps, notifications, audit events, and competing trade cancellation', async () => {
    ctx = await createTestContext({ fixed: '2026-12-14T08:00:00' });
    const son = ctx.db.prepare("SELECT * FROM members WHERE username = 'son'").get();
    const daughter = ctx.db.prepare("SELECT * FROM members WHERE username = 'daughter'").get();
    const mum = ctx.db.prepare("SELECT * FROM members WHERE username = 'mum'").get();

    const chores = ctx.db.prepare('SELECT id FROM chores ORDER BY id ASC LIMIT 3').all();
    const sonOccId = insertOpenOcc(
      chores[0].id,
      son.id,
      'swap-1',
      'Empty dishwasher',
      '2026-12-14T19:00:00.000Z'
    );
    const daughterOccId = insertOpenOcc(
      chores[1].id,
      daughter.id,
      'swap-2',
      'Empty bins',
      '2026-12-14T19:00:00.000Z'
    );
    const mumOccId = insertOpenOcc(
      chores[2].id,
      mum.id,
      'swap-3',
      'Water plants',
      '2026-12-14T19:00:00.000Z'
    );

    const { cookieHeader: sonCookie } = await ctx.loginAs('son');
    const { csrf: sonCsrf, cookieHeader: sonCookie2 } = await ctx.getCsrf(sonCookie, '/me');

    // Propose swap: Son offers dishwasher for Daughter's bins
    const proposeRes = await ctx.app.inject({
      method: 'POST',
      url: '/me/trades',
      headers: { cookie: sonCookie2 },
      payload: {
        _csrf: sonCsrf,
        to_member_id: String(daughter.id),
        offered_occurrence_id: String(sonOccId),
        requested_occurrence_id: String(daughterOccId),
        note: 'Swap please?',
      },
    });
    expect(proposeRes.statusCode).toBe(302);
    expect(proposeRes.headers.location).toContain('trade_msg=');

    const trade = ctx.db.prepare('SELECT * FROM chore_trades ORDER BY id DESC LIMIT 1').get();
    expect(trade.status).toBe('pending');
    expect(ctx.pushed.some((p) => p.memberId === daughter.id)).toBe(true);

    // Competing pending trade from Mum requesting Son's dishwasher
    const { cookieHeader: mumCookie } = await ctx.loginAs('mum');
    const { csrf: mumCsrf, cookieHeader: mumCookie2 } = await ctx.getCsrf(mumCookie, '/me');
    await ctx.app.inject({
      method: 'POST',
      url: '/me/trades',
      headers: { cookie: mumCookie2 },
      payload: {
        _csrf: mumCsrf,
        to_member_id: String(son.id),
        offered_occurrence_id: String(mumOccId),
        requested_occurrence_id: String(sonOccId),
      },
    });
    const competing = ctx.db
      .prepare('SELECT * FROM chore_trades WHERE from_member_id = ?')
      .get(mum.id);
    expect(competing.status).toBe('pending');

    // Proposer (Son) cannot accept own trade
    const selfAccept = await ctx.app.inject({
      method: 'POST',
      url: `/me/trades/${trade.id}/accept`,
      headers: { cookie: sonCookie2 },
      payload: { _csrf: sonCsrf },
    });
    expect(selfAccept.headers.location).toContain('trade_err=');

    // Daughter sees incomingTradesCount = 1 in summary JSON
    const { cookieHeader: daughterCookie } = await ctx.loginAs('daughter');
    const summaryRes = await ctx.app.inject({
      method: 'GET',
      url: '/me/summary.json',
      headers: { cookie: daughterCookie },
    });
    expect(summaryRes.statusCode).toBe(200);
    expect(summaryRes.json().incomingTradesCount).toBe(1);

    // Third party (Mum) cannot accept or decline Daughter's trade
    const mumAccept = await ctx.app.inject({
      method: 'POST',
      url: `/me/trades/${trade.id}/accept`,
      headers: { cookie: mumCookie2 },
      payload: { _csrf: mumCsrf },
    });
    expect(mumAccept.headers.location).toContain('trade_err=');

    const mumDecline = await ctx.app.inject({
      method: 'POST',
      url: `/me/trades/${trade.id}/decline`,
      headers: { cookie: mumCookie2 },
      payload: { _csrf: mumCsrf },
    });
    expect(mumDecline.headers.location).toContain('trade_err=');

    // Daughter accepts swap
    const { csrf: daughterCsrf, cookieHeader: daughterCookie2 } = await ctx.getCsrf(
      daughterCookie,
      '/me'
    );
    const acceptRes = await ctx.app.inject({
      method: 'POST',
      url: `/me/trades/${trade.id}/accept`,
      headers: { cookie: daughterCookie2 },
      payload: { _csrf: daughterCsrf },
    });
    expect(acceptRes.statusCode).toBe(302);
    expect(acceptRes.headers.location).toContain('trade_msg=');

    // Occurrences swapped atomically
    expect(
      ctx.db.prepare('SELECT member_id FROM occurrences WHERE id = ?').get(sonOccId).member_id
    ).toBe(daughter.id);
    expect(
      ctx.db.prepare('SELECT member_id FROM occurrences WHERE id = ?').get(daughterOccId).member_id
    ).toBe(son.id);

    // Competing pending trade auto-cancelled
    expect(
      ctx.db.prepare('SELECT status FROM chore_trades WHERE id = ?').get(competing.id).status
    ).toBe('cancelled');

    // Push notifications sent to both recipient (on propose) and proposer (on accept)
    expect(ctx.pushed.some((p) => p.memberId === son.id)).toBe(true);

    // Audit events logged
    const eventTypes = ctx.db
      .prepare('SELECT type FROM events')
      .all()
      .map((r) => r.type);
    expect(eventTypes).toContain('trade_proposed');
    expect(eventTypes).toContain('trade_accepted');
  });

  it('supports one-way favours with a note, blocks overdue trades, expires stale trades, and allows cancel/decline', async () => {
    ctx = await createTestContext({ fixed: '2026-12-14T08:00:00' });
    const son = ctx.db.prepare("SELECT * FROM members WHERE username = 'son'").get();
    const daughter = ctx.db.prepare("SELECT * FROM members WHERE username = 'daughter'").get();
    const choreId = ctx.db.prepare('SELECT id FROM chores LIMIT 1').get().id;

    const favourOccId = insertOpenOcc(
      choreId,
      son.id,
      'favour-1',
      'Dishwasher empty',
      '2026-12-14T19:00:00.000Z'
    );
    const overdueOccId = insertOpenOcc(
      choreId,
      son.id,
      'overdue-1',
      'Late task',
      '2026-12-14T07:00:00.000Z'
    );
    const expireOccId = insertOpenOcc(
      choreId,
      son.id,
      'expire-1',
      'Soon due task',
      '2026-12-14T09:00:00.000Z'
    );

    const { cookieHeader: sonCookie } = await ctx.loginAs('son');
    const { csrf: sonCsrf, cookieHeader: sonCookie2 } = await ctx.getCsrf(sonCookie, '/me');

    // Overdue chore cannot be proposed
    const overdueRes = await ctx.app.inject({
      method: 'POST',
      url: '/me/trades',
      headers: { cookie: sonCookie2 },
      payload: {
        _csrf: sonCsrf,
        to_member_id: String(daughter.id),
        offered_occurrence_id: String(overdueOccId),
      },
    });
    expect(overdueRes.headers.location).toContain('trade_err=');

    // One-way favour with chocolate bar note
    const favourRes = await ctx.app.inject({
      method: 'POST',
      url: '/me/trades',
      headers: { cookie: sonCookie2 },
      payload: {
        _csrf: sonCsrf,
        to_member_id: String(daughter.id),
        offered_occurrence_id: String(favourOccId),
        note: "I'll give you my chocolate bar!",
      },
    });
    expect(favourRes.headers.location).toContain('trade_msg=');
    const favourTrade = ctx.db
      .prepare('SELECT * FROM chore_trades WHERE offered_occurrence_id = ?')
      .get(favourOccId);

    // Daughter sees the chocolate bar note on /me before accepting
    const { cookieHeader: daughterCookie } = await ctx.loginAs('daughter');
    const {
      csrf: daughterCsrf,
      cookieHeader: daughterCookie2,
      res: daughterMe,
    } = await ctx.getCsrf(daughterCookie, '/me');
    expect(daughterMe.body).toContain('chocolate bar');

    // Daughter accepts favour -> occurrence moves to Daughter
    const acceptFavour = await ctx.app.inject({
      method: 'POST',
      url: `/me/trades/${favourTrade.id}/accept`,
      headers: { cookie: daughterCookie2 },
      payload: { _csrf: daughterCsrf },
    });
    expect(acceptFavour.headers.location).toContain('trade_msg=');
    expect(
      ctx.db.prepare('SELECT member_id FROM occurrences WHERE id = ?').get(favourOccId).member_id
    ).toBe(daughter.id);

    // Propose another trade, then advance clock past due_at -> expires and cannot be accepted
    await ctx.app.inject({
      method: 'POST',
      url: '/me/trades',
      headers: { cookie: sonCookie2 },
      payload: {
        _csrf: sonCsrf,
        to_member_id: String(daughter.id),
        offered_occurrence_id: String(expireOccId),
      },
    });
    const expiringTrade = ctx.db
      .prepare('SELECT * FROM chore_trades WHERE offered_occurrence_id = ?')
      .get(expireOccId);

    ctx.clock.setFixed('2026-12-14T10:00:00');
    const acceptExpired = await ctx.app.inject({
      method: 'POST',
      url: `/me/trades/${expiringTrade.id}/accept`,
      headers: { cookie: daughterCookie2 },
      payload: { _csrf: daughterCsrf },
    });
    expect(acceptExpired.headers.location).toContain('trade_err=');
    expect(
      ctx.db.prepare('SELECT status FROM chore_trades WHERE id = ?').get(expiringTrade.id).status
    ).toBe('expired');

    // Fresh trade for cancel and decline checks
    const cancelOccId = insertOpenOcc(
      choreId,
      son.id,
      'cancel-1',
      'Cancel task',
      '2026-12-14T19:00:00.000Z'
    );
    await ctx.app.inject({
      method: 'POST',
      url: '/me/trades',
      headers: { cookie: sonCookie2 },
      payload: {
        _csrf: sonCsrf,
        to_member_id: String(daughter.id),
        offered_occurrence_id: String(cancelOccId),
      },
    });
    const cancelTradeRow = ctx.db
      .prepare('SELECT * FROM chore_trades WHERE offered_occurrence_id = ?')
      .get(cancelOccId);
    const cancelRes = await ctx.app.inject({
      method: 'POST',
      url: `/me/trades/${cancelTradeRow.id}/cancel`,
      headers: { cookie: sonCookie2 },
      payload: { _csrf: sonCsrf },
    });
    expect(cancelRes.headers.location).toContain('trade_msg=');
    expect(
      ctx.db.prepare('SELECT status FROM chore_trades WHERE id = ?').get(cancelTradeRow.id).status
    ).toBe('cancelled');

    // Decline flow
    await ctx.app.inject({
      method: 'POST',
      url: '/me/trades',
      headers: { cookie: sonCookie2 },
      payload: {
        _csrf: sonCsrf,
        to_member_id: String(daughter.id),
        offered_occurrence_id: String(cancelOccId),
      },
    });
    const declineTradeRow = ctx.db
      .prepare("SELECT * FROM chore_trades WHERE offered_occurrence_id = ? AND status = 'pending'")
      .get(cancelOccId);
    const declineRes = await ctx.app.inject({
      method: 'POST',
      url: `/me/trades/${declineTradeRow.id}/decline`,
      headers: { cookie: daughterCookie2 },
      payload: { _csrf: daughterCsrf },
    });
    expect(declineRes.headers.location).toContain('trade_msg=');
    expect(
      ctx.db.prepare('SELECT status FROM chore_trades WHERE id = ?').get(declineTradeRow.id).status
    ).toBe('declined');
  });
});
