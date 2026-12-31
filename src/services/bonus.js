import { DateTime } from 'luxon';
import { isMemberEligibleForAssignment } from '../domain/assignment.js';
import { formatBonusRate, resolveBonusPointsPerStar } from '../domain/ratings.js';
import { logEvent } from './events.js';
import { notifyBonusOfferOpened } from './notifications.js';
import { getBonusPointsPerStar } from './ratings.js';

function formatShortTime(isoStr, tz = 'Europe/London', nowDt = null) {
  if (!isoStr) return '';
  const dt = DateTime.fromISO(isoStr, { zone: tz });
  const timeStr =
    dt.minute === 0 ? dt.toFormat('ha').toLowerCase() : dt.toFormat('h:mma').toLowerCase();
  if (nowDt && dt.hasSame(nowDt, 'day')) {
    return `Today ${timeStr}`;
  }
  return `${dt.toFormat('ccc d LLL')} ${timeStr}`;
}

/**
 * Open an on-demand bonus chore offer so eligible children can claim it.
 */
export async function openBonusOffer(db, clock, { choreId, openedBy, pushService = null }) {
  const chore = db.prepare('SELECT * FROM chores WHERE id = ? AND active = 1').get(choreId);
  if (!chore || Number(chore.is_bonus) !== 1) {
    return { ok: false, statusCode: 404, error: 'Active bonus chore not found' };
  }

  const nowIso = clock.nowIso();
  let offerId;
  const tx = db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO bonus_offers (chore_id, opened_by, opened_at, status)
         VALUES (?, ?, ?, 'open')`
      )
      .run(chore.id, String(openedBy), nowIso);
    offerId = Number(info.lastInsertRowid);

    logEvent(db, clock, {
      actor: String(openedBy),
      type: 'bonus_offer_opened',
      data: { offerId, choreId: chore.id, title: chore.title },
    });
  });
  tx();

  const offer = db.prepare('SELECT * FROM bonus_offers WHERE id = ?').get(offerId);

  if (pushService) {
    const members = db.prepare('SELECT * FROM members').all();
    const eligibleMembers = members.filter((m) => {
      try {
        return isMemberEligibleForAssignment(chore.assignment_json, m);
      } catch {
        return false;
      }
    });
    if (eligibleMembers.length > 0) {
      const effectiveRate = resolveBonusPointsPerStar(chore, getBonusPointsPerStar(db));
      await notifyBonusOfferOpened(db, clock, pushService, {
        chore,
        offerId,
        eligibleMembers,
        bonusPointsPerStar: effectiveRate,
      });
    }
  }

  return { ok: true, offer, chore };
}

/**
 * Atomically claim an open bonus offer (first-come-first-served) and create a bonus occurrence.
 */
export function claimBonusOffer(db, clock, { offerId, member }) {
  if (!member) {
    return { ok: false, statusCode: 401, error: 'Authentication required' };
  }

  const row = db
    .prepare(
      `SELECT bo.*, c.title, c.description, c.icon, c.assignment_json, c.requires_approval, c.active
       FROM bonus_offers bo
       JOIN chores c ON c.id = bo.chore_id
       WHERE bo.id = ?`
    )
    .get(offerId);

  if (!row) {
    return { ok: false, statusCode: 404, error: 'Bonus offer not found' };
  }

  let eligible = false;
  try {
    eligible = isMemberEligibleForAssignment(row.assignment_json, member);
  } catch {
    eligible = false;
  }
  if (!eligible) {
    return { ok: false, statusCode: 403, error: 'You are not eligible for this bonus chore' };
  }

  if (row.status !== 'open') {
    return { ok: false, statusCode: 409, error: 'This bonus chore has already been claimed' };
  }

  const nowDt = clock.now();
  const nowIso = clock.nowIso();
  const dueAtIso = nowDt.endOf('day').toUTC().toISO();
  const periodKey = `bonus_offer:${row.id}`;

  let result;
  const tx = db.transaction(() => {
    const claimed = db
      .prepare(
        `UPDATE bonus_offers
         SET status = 'claimed', claimed_by = ?, claimed_at = ?
         WHERE id = ? AND status = 'open'`
      )
      .run(member.id, nowIso, row.id);

    if (claimed.changes === 0) {
      result = { ok: false, statusCode: 409, error: 'This bonus chore has already been claimed' };
      return;
    }

    const occInfo = db
      .prepare(
        `INSERT INTO occurrences (
           chore_id, member_id, period_key, trigger_run_id,
           title, icon, overdue_impacts_json, overdue_ha_action, requires_approval,
           appears_at, due_at, status, notified_appear_at,
           is_bonus, bonus_offer_id
         ) VALUES (?, ?, ?, NULL, ?, ?, '[]', NULL, ?, ?, ?, 'open', ?, 1, ?)`
      )
      .run(
        row.chore_id,
        member.id,
        periodKey,
        row.title,
        row.icon,
        row.requires_approval ? 1 : 0,
        nowIso,
        dueAtIso,
        nowIso,
        row.id
      );

    const occurrenceId = Number(occInfo.lastInsertRowid);
    logEvent(db, clock, {
      actor: member.username,
      type: 'bonus_offer_claimed',
      memberId: member.id,
      occurrenceId,
      data: { offerId: row.id, choreId: row.chore_id, title: row.title },
    });

    result = {
      ok: true,
      offer: db.prepare('SELECT * FROM bonus_offers WHERE id = ?').get(row.id),
      occurrence: db.prepare('SELECT * FROM occurrences WHERE id = ?').get(occurrenceId),
    };
  });
  tx();

  return result;
}

/**
 * Release a claimed bonus offer back to 'open' while its occurrence is still 'open'.
 * Allowed for the claiming member or any parent.
 */
export function unclaimBonusOffer(db, clock, { offerId, actorMember }) {
  const offer = db.prepare('SELECT * FROM bonus_offers WHERE id = ?').get(offerId);
  if (!offer) {
    return { ok: false, statusCode: 404, error: 'Bonus offer not found' };
  }
  if (actorMember.role !== 'parent' && offer.claimed_by !== actorMember.id) {
    return { ok: false, statusCode: 404, error: 'Bonus offer not found' };
  }
  if (offer.status !== 'claimed') {
    return { ok: false, statusCode: 409, error: 'Bonus offer is not currently claimed' };
  }

  const occ = db
    .prepare('SELECT * FROM occurrences WHERE bonus_offer_id = ? ORDER BY id DESC LIMIT 1')
    .get(offer.id);

  if (occ && occ.status !== 'open') {
    return {
      ok: false,
      statusCode: 409,
      error: 'Cannot release a bonus chore after it has been submitted or completed',
    };
  }

  const tx = db.transaction(() => {
    if (occ) {
      db.prepare('DELETE FROM occurrences WHERE id = ?').run(occ.id);
    }
    db.prepare(
      `UPDATE bonus_offers
       SET status = 'open', claimed_by = NULL, claimed_at = NULL
       WHERE id = ?`
    ).run(offer.id);

    logEvent(db, clock, {
      actor: actorMember.username,
      type: 'bonus_offer_unclaimed',
      memberId: offer.claimed_by,
      data: { offerId: offer.id, choreId: offer.chore_id },
    });
  });
  tx();

  return { ok: true, offer: db.prepare('SELECT * FROM bonus_offers WHERE id = ?').get(offer.id) };
}

/**
 * Cancel an open or claimed bonus offer (parent-only).
 */
export function cancelBonusOffer(db, clock, { offerId, parentMember }) {
  if (!parentMember || parentMember.role !== 'parent') {
    return { ok: false, statusCode: 403, error: 'Parent role required' };
  }

  const offer = db.prepare('SELECT * FROM bonus_offers WHERE id = ?').get(offerId);
  if (!offer) {
    return { ok: false, statusCode: 404, error: 'Bonus offer not found' };
  }
  if (offer.status !== 'open' && offer.status !== 'claimed') {
    return { ok: false, statusCode: 409, error: 'Bonus offer can no longer be cancelled' };
  }

  const nowIso = clock.nowIso();
  const tx = db.transaction(() => {
    db.prepare(
      `UPDATE bonus_offers
       SET status = 'cancelled', cancelled_at = ?
       WHERE id = ?`
    ).run(nowIso, offer.id);

    db.prepare(
      `UPDATE occurrences
       SET status = 'cancelled', cancel_reason = 'bonus_cancelled'
       WHERE bonus_offer_id = ? AND status IN ('open', 'pending_approval')`
    ).run(offer.id);

    logEvent(db, clock, {
      actor: parentMember.username,
      type: 'bonus_offer_cancelled',
      memberId: offer.claimed_by,
      data: { offerId: offer.id, choreId: offer.chore_id },
    });
  });
  tx();

  return { ok: true, offer: db.prepare('SELECT * FROM bonus_offers WHERE id = ?').get(offer.id) };
}

/**
 * Get all currently open bonus offers that the given member is eligible to claim.
 */
export function getAvailableBonusOffersForMember(db, member) {
  if (!member) return [];
  const globalRate = getBonusPointsPerStar(db);
  const rows = db
    .prepare(
      `SELECT bo.*, c.title, c.description, c.icon, c.assignment_json, c.requires_approval,
              c.bonus_points_per_star
       FROM bonus_offers bo
       JOIN chores c ON c.id = bo.chore_id
       WHERE bo.status = 'open' AND c.active = 1
       ORDER BY bo.opened_at ASC, bo.id ASC`
    )
    .all();

  return rows
    .filter((row) => {
      try {
        return isMemberEligibleForAssignment(row.assignment_json, member);
      } catch {
        return false;
      }
    })
    .map((row) => {
      const effectiveBonusPointsPerStar = resolveBonusPointsPerStar(row, globalRate);
      return {
        ...row,
        effectiveBonusPointsPerStar,
        bonusRateText: formatBonusRate(effectiveBonusPointsPerStar),
      };
    });
}

/**
 * Get all active (open or claimed) bonus offers for the parent dashboard.
 */
export function getActiveBonusOffersForAdmin(db, clock) {
  const nowDt = clock.now();
  const globalRate = getBonusPointsPerStar(db);
  return db
    .prepare(
      `SELECT bo.*,
              c.title,
              c.description,
              c.icon,
              c.requires_approval,
              c.bonus_points_per_star,
              m.display_name AS claimed_by_name,
              m.avatar_emoji AS claimed_by_emoji,
              o.id AS occurrence_id,
              o.status AS occurrence_status
       FROM bonus_offers bo
       JOIN chores c ON c.id = bo.chore_id
       LEFT JOIN members m ON m.id = bo.claimed_by
       LEFT JOIN occurrences o ON o.bonus_offer_id = bo.id
       WHERE bo.status IN ('open', 'claimed')
       ORDER BY bo.id DESC`
    )
    .all()
    .map((r) => {
      const effectiveBonusPointsPerStar = resolveBonusPointsPerStar(r, globalRate);
      return {
        ...r,
        effectiveBonusPointsPerStar,
        bonusRateText: formatBonusRate(effectiveBonusPointsPerStar),
        openedHuman: formatShortTime(r.opened_at, clock.tz, nowDt),
        claimedHuman: r.claimed_at ? formatShortTime(r.claimed_at, clock.tz, nowDt) : null,
      };
    });
}
