import { formatDueHuman } from '../routes/helpers.js';
import { validateTradeAcceptance, validateTradeProposal } from '../domain/trades.js';
import { logEvent } from './events.js';
import { notifyTradeAccepted, notifyTradeDeclined, notifyTradeProposed } from './notifications.js';

/**
 * Check if moving `occ` to `targetMemberId` would violate UNIQUE(chore_id, member_id, period_key).
 */
function hasPeriodConflict(db, occ, targetMemberId) {
  return Boolean(
    db
      .prepare(
        'SELECT 1 FROM occurrences WHERE chore_id = ? AND member_id = ? AND period_key = ? AND id != ?'
      )
      .get(occ.chore_id, targetMemberId, occ.period_key, occ.id)
  );
}

/**
 * Propose a chore swap or one-way favour between two members.
 */
export async function proposeTrade(
  db,
  clock,
  {
    fromMember,
    toMemberId,
    offeredOccurrenceId,
    requestedOccurrenceId = null,
    note = '',
    pushService = null,
  }
) {
  const nowIso = clock.nowIso();
  const toMember = db.prepare('SELECT * FROM members WHERE id = ?').get(Number(toMemberId));
  const offeredOcc = db
    .prepare('SELECT * FROM occurrences WHERE id = ?')
    .get(Number(offeredOccurrenceId));
  const requestedOcc =
    requestedOccurrenceId != null &&
    requestedOccurrenceId !== '' &&
    Number(requestedOccurrenceId) > 0
      ? db.prepare('SELECT * FROM occurrences WHERE id = ?').get(Number(requestedOccurrenceId))
      : null;

  const check = validateTradeProposal({
    fromMember,
    toMember,
    offeredOcc,
    requestedOcc,
    note,
    nowIso,
  });
  if (!check.ok) {
    return { ok: false, statusCode: 400, error: check.error };
  }

  const existingPending = db
    .prepare(
      `SELECT id FROM chore_trades
       WHERE from_member_id = ? AND offered_occurrence_id = ? AND status = 'pending'`
    )
    .get(fromMember.id, offeredOcc.id);
  if (existingPending) {
    return {
      ok: false,
      statusCode: 409,
      error: 'You already have a pending trade offer for that chore.',
    };
  }

  if (hasPeriodConflict(db, offeredOcc, toMember.id)) {
    return {
      ok: false,
      statusCode: 409,
      error: `${toMember.display_name} already has that same chore for this period.`,
    };
  }
  if (requestedOcc && hasPeriodConflict(db, requestedOcc, fromMember.id)) {
    return {
      ok: false,
      statusCode: 409,
      error: 'You already have that same chore for this period.',
    };
  }

  const info = db
    .prepare(
      `INSERT INTO chore_trades (
         from_member_id, to_member_id, offered_occurrence_id, requested_occurrence_id,
         note, status, created_at
       ) VALUES (?, ?, ?, ?, ?, 'pending', ?)`
    )
    .run(
      fromMember.id,
      toMember.id,
      offeredOcc.id,
      requestedOcc ? requestedOcc.id : null,
      check.note,
      nowIso
    );
  const tradeId = Number(info.lastInsertRowid);

  logEvent(db, clock, {
    actor: fromMember.username,
    type: 'trade_proposed',
    memberId: toMember.id,
    occurrenceId: offeredOcc.id,
    data: {
      tradeId,
      fromMemberId: fromMember.id,
      toMemberId: toMember.id,
      offeredOccurrenceId: offeredOcc.id,
      requestedOccurrenceId: requestedOcc ? requestedOcc.id : null,
      note: check.note,
    },
  });

  if (pushService) {
    await notifyTradeProposed(pushService, toMember.id, {
      fromName: fromMember.display_name,
      offeredTitle: offeredOcc.title,
      requestedTitle: requestedOcc ? requestedOcc.title : null,
      note: check.note,
      tradeId,
    });
  }

  const trade = db.prepare('SELECT * FROM chore_trades WHERE id = ?').get(tradeId);
  return { ok: true, trade };
}

/**
 * Accept a pending trade offer. Swaps both occurrences atomically (or transfers the offered one
 * for a one-way favour), cancels competing pending trades, logs the event, and syncs locks.
 */
export async function acceptTrade(
  db,
  clock,
  { tradeId, actorMember, pushService = null, lockSyncFn = null }
) {
  const nowIso = clock.nowIso();
  let outcome = null;

  const tx = db.transaction(() => {
    const trade = db.prepare('SELECT * FROM chore_trades WHERE id = ?').get(Number(tradeId));
    const offeredOcc = trade
      ? db.prepare('SELECT * FROM occurrences WHERE id = ?').get(trade.offered_occurrence_id)
      : null;
    const requestedOcc =
      trade && trade.requested_occurrence_id
        ? db.prepare('SELECT * FROM occurrences WHERE id = ?').get(trade.requested_occurrence_id)
        : null;

    const check = validateTradeAcceptance({
      trade,
      actorMember,
      offeredOcc,
      requestedOcc,
      nowIso,
    });
    if (!check.ok) {
      if (check.expired && trade?.status === 'pending') {
        db.prepare("UPDATE chore_trades SET status = 'expired', resolved_at = ? WHERE id = ?").run(
          nowIso,
          trade.id
        );
        logEvent(db, clock, {
          actor: 'system',
          type: 'trade_expired',
          memberId: trade.from_member_id,
          occurrenceId: trade.offered_occurrence_id,
          data: { tradeId: trade.id },
        });
      }
      outcome = { ok: false, statusCode: check.statusCode, error: check.error };
      return;
    }

    if (hasPeriodConflict(db, offeredOcc, trade.to_member_id)) {
      outcome = {
        ok: false,
        statusCode: 409,
        error: 'You already have that same chore for this period.',
      };
      return;
    }
    if (requestedOcc && hasPeriodConflict(db, requestedOcc, trade.from_member_id)) {
      outcome = {
        ok: false,
        statusCode: 409,
        error: 'The other person already has your chore for this period.',
      };
      return;
    }

    db.prepare('UPDATE occurrences SET member_id = ? WHERE id = ?').run(
      trade.to_member_id,
      offeredOcc.id
    );
    if (requestedOcc) {
      db.prepare('UPDATE occurrences SET member_id = ? WHERE id = ?').run(
        trade.from_member_id,
        requestedOcc.id
      );
    }

    db.prepare("UPDATE chore_trades SET status = 'accepted', resolved_at = ? WHERE id = ?").run(
      nowIso,
      trade.id
    );

    // Cancel any other pending trades touching either occurrence
    if (requestedOcc) {
      db.prepare(
        `UPDATE chore_trades
         SET status = 'cancelled', resolved_at = ?
         WHERE status = 'pending' AND id != ?
           AND (
             offered_occurrence_id IN (?, ?)
             OR requested_occurrence_id IN (?, ?)
           )`
      ).run(nowIso, trade.id, offeredOcc.id, requestedOcc.id, offeredOcc.id, requestedOcc.id);
    } else {
      db.prepare(
        `UPDATE chore_trades
         SET status = 'cancelled', resolved_at = ?
         WHERE status = 'pending' AND id != ?
           AND (offered_occurrence_id = ? OR requested_occurrence_id = ?)`
      ).run(nowIso, trade.id, offeredOcc.id, offeredOcc.id);
    }

    logEvent(db, clock, {
      actor: actorMember.username,
      type: 'trade_accepted',
      memberId: trade.from_member_id,
      occurrenceId: offeredOcc.id,
      data: {
        tradeId: trade.id,
        fromMemberId: trade.from_member_id,
        toMemberId: trade.to_member_id,
        offeredOccurrenceId: offeredOcc.id,
        requestedOccurrenceId: requestedOcc ? requestedOcc.id : null,
        note: trade.note,
      },
    });

    outcome = {
      ok: true,
      trade: db.prepare('SELECT * FROM chore_trades WHERE id = ?').get(trade.id),
      offeredOcc,
      requestedOcc,
    };
  });

  tx();

  if (!outcome?.ok) {
    return outcome;
  }

  if (pushService) {
    await notifyTradeAccepted(pushService, outcome.trade.from_member_id, {
      toName: actorMember.display_name,
      offeredTitle: outcome.offeredOcc.title,
      requestedTitle: outcome.requestedOcc ? outcome.requestedOcc.title : null,
      tradeId: outcome.trade.id,
    });
  }

  if (lockSyncFn) {
    await lockSyncFn([outcome.trade.from_member_id, outcome.trade.to_member_id]);
  }

  return outcome;
}

/**
 * Decline a pending trade offer (recipient only).
 */
export async function declineTrade(db, clock, { tradeId, actorMember, pushService = null }) {
  const trade = db.prepare('SELECT * FROM chore_trades WHERE id = ?').get(Number(tradeId));
  if (!trade) {
    return { ok: false, statusCode: 404, error: 'Trade offer not found.' };
  }
  if (actorMember.id !== trade.to_member_id) {
    return { ok: false, statusCode: 403, error: 'Only the recipient can decline this trade.' };
  }
  if (trade.status !== 'pending') {
    return { ok: false, statusCode: 409, error: `This trade is already ${trade.status}.` };
  }

  const nowIso = clock.nowIso();
  db.prepare("UPDATE chore_trades SET status = 'declined', resolved_at = ? WHERE id = ?").run(
    nowIso,
    trade.id
  );

  const offeredOcc = db
    .prepare('SELECT title FROM occurrences WHERE id = ?')
    .get(trade.offered_occurrence_id);
  const requestedOcc = trade.requested_occurrence_id
    ? db.prepare('SELECT title FROM occurrences WHERE id = ?').get(trade.requested_occurrence_id)
    : null;

  logEvent(db, clock, {
    actor: actorMember.username,
    type: 'trade_declined',
    memberId: trade.from_member_id,
    occurrenceId: trade.offered_occurrence_id,
    data: { tradeId: trade.id },
  });

  if (pushService) {
    await notifyTradeDeclined(pushService, trade.from_member_id, {
      toName: actorMember.display_name,
      offeredTitle: offeredOcc?.title || 'Chore',
      requestedTitle: requestedOcc?.title || null,
      tradeId: trade.id,
    });
  }

  return { ok: true, trade: db.prepare('SELECT * FROM chore_trades WHERE id = ?').get(trade.id) };
}

/**
 * Cancel a pending trade offer (proposer or parent).
 */
export function cancelTrade(db, clock, { tradeId, actorMember }) {
  const trade = db.prepare('SELECT * FROM chore_trades WHERE id = ?').get(Number(tradeId));
  if (!trade) {
    return { ok: false, statusCode: 404, error: 'Trade offer not found.' };
  }
  if (actorMember.id !== trade.from_member_id && actorMember.role !== 'parent') {
    return { ok: false, statusCode: 403, error: 'You cannot cancel this trade offer.' };
  }
  if (trade.status !== 'pending') {
    return { ok: false, statusCode: 409, error: `This trade is already ${trade.status}.` };
  }

  const nowIso = clock.nowIso();
  db.prepare("UPDATE chore_trades SET status = 'cancelled', resolved_at = ? WHERE id = ?").run(
    nowIso,
    trade.id
  );

  logEvent(db, clock, {
    actor: actorMember.username,
    type: 'trade_cancelled',
    memberId: trade.from_member_id,
    occurrenceId: trade.offered_occurrence_id,
    data: { tradeId: trade.id },
  });

  return { ok: true, trade: db.prepare('SELECT * FROM chore_trades WHERE id = ?').get(trade.id) };
}

/**
 * Mark pending trades as expired if either involved occurrence is no longer open,
 * changed owner, or has passed its due_at deadline.
 */
export function expireStaleTrades(db, clock) {
  const nowIso = clock.nowIso();
  const pending = db
    .prepare(
      `SELECT t.id, t.from_member_id, t.to_member_id, t.offered_occurrence_id, t.requested_occurrence_id,
              o1.status AS off_status, o1.due_at AS off_due, o1.member_id AS off_member,
              o2.status AS req_status, o2.due_at AS req_due, o2.member_id AS req_member
       FROM chore_trades t
       JOIN occurrences o1 ON o1.id = t.offered_occurrence_id
       LEFT JOIN occurrences o2 ON o2.id = t.requested_occurrence_id
       WHERE t.status = 'pending'`
    )
    .all();

  const expireStmt = db.prepare(
    "UPDATE chore_trades SET status = 'expired', resolved_at = ? WHERE id = ?"
  );

  let expired = 0;
  const tx = db.transaction(() => {
    for (const row of pending) {
      const offeredInvalid =
        row.off_status !== 'open' || row.off_due <= nowIso || row.off_member !== row.from_member_id;
      const requestedInvalid =
        row.requested_occurrence_id != null &&
        (row.req_status !== 'open' || row.req_due <= nowIso || row.req_member !== row.to_member_id);
      if (offeredInvalid || requestedInvalid) {
        expireStmt.run(nowIso, row.id);
        expired += 1;
      }
    }
  });
  tx();
  return expired;
}

/**
 * Load incoming/outgoing pending trades and tradable partner chores for `/me`.
 */
export function getMemberTradesContext(db, clock, member) {
  expireStaleTrades(db, clock);
  const nowDt = clock.now();
  const nowIso = clock.nowIso();

  const incomingPending = db
    .prepare(
      `SELECT t.*,
              fm.display_name AS from_name, fm.avatar_emoji AS from_emoji,
              o1.title AS offered_title, o1.icon AS offered_icon, o1.due_at AS offered_due_at,
              o2.title AS requested_title, o2.icon AS requested_icon, o2.due_at AS requested_due_at
       FROM chore_trades t
       JOIN members fm ON fm.id = t.from_member_id
       JOIN occurrences o1 ON o1.id = t.offered_occurrence_id
       LEFT JOIN occurrences o2 ON o2.id = t.requested_occurrence_id
       WHERE t.to_member_id = ? AND t.status = 'pending'
       ORDER BY t.id DESC`
    )
    .all(member.id)
    .map((r) => ({
      ...r,
      offeredDueHuman: formatDueHuman(r.offered_due_at, clock.tz, nowDt),
      requestedDueHuman: r.requested_due_at
        ? formatDueHuman(r.requested_due_at, clock.tz, nowDt)
        : null,
    }));

  const outgoingPending = db
    .prepare(
      `SELECT t.*,
              tm.display_name AS to_name, tm.avatar_emoji AS to_emoji,
              o1.title AS offered_title, o1.icon AS offered_icon, o1.due_at AS offered_due_at,
              o2.title AS requested_title, o2.icon AS requested_icon, o2.due_at AS requested_due_at
       FROM chore_trades t
       JOIN members tm ON tm.id = t.to_member_id
       JOIN occurrences o1 ON o1.id = t.offered_occurrence_id
       LEFT JOIN occurrences o2 ON o2.id = t.requested_occurrence_id
       WHERE t.from_member_id = ? AND t.status = 'pending'
       ORDER BY t.id DESC`
    )
    .all(member.id)
    .map((r) => ({
      ...r,
      offeredDueHuman: formatDueHuman(r.offered_due_at, clock.tz, nowDt),
      requestedDueHuman: r.requested_due_at
        ? formatDueHuman(r.requested_due_at, clock.tz, nowDt)
        : null,
    }));

  const pendingOfferedIds = new Set(outgoingPending.map((t) => t.offered_occurrence_id));

  const otherMembers = db
    .prepare(
      'SELECT id, display_name, avatar_emoji, role FROM members WHERE id != ? ORDER BY role ASC, sort_order ASC, id ASC'
    )
    .all(member.id);

  const partnerOccStmt = db.prepare(
    `SELECT id, title, icon, due_at
     FROM occurrences
     WHERE member_id = ? AND status = 'open' AND appears_at <= ? AND due_at > ?
     ORDER BY due_at ASC, id ASC`
  );

  const partners = otherMembers.map((p) => ({
    ...p,
    occurrences: partnerOccStmt.all(p.id, nowIso, nowIso).map((o) => ({
      ...o,
      dueHuman: formatDueHuman(o.due_at, clock.tz, nowDt),
    })),
  }));

  return {
    incomingPending,
    outgoingPending,
    pendingOfferedIds,
    partners,
  };
}
