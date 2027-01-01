import { DateTime } from 'luxon';
import { getSetting } from '../db/index.js';
import { isMemberEligibleForAssignment } from '../domain/assignment.js';
import {
  computeBonusExpiresAt,
  computeClaimedBonusDueAt,
  DEFAULT_BONUS_EXPIRY_MINUTES,
  isBonusOfferExpired,
  isValidBonusExpiryMinutes,
  parseBonusExpiryMinutes,
  resolveBonusExpiryMinutes,
} from '../domain/bonus.js';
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
 * Read the configured global default bonus offer expiry in minutes (default 120).
 * @param {import('better-sqlite3').Database} db
 */
export function getDefaultBonusExpiryMinutes(db) {
  return parseBonusExpiryMinutes(
    getSetting(db, 'default_bonus_expiry_minutes', null),
    DEFAULT_BONUS_EXPIRY_MINUTES
  );
}

/**
 * Open an on-demand bonus chore offer so eligible children can claim it.
 */
export async function openBonusOffer(
  db,
  clock,
  { choreId, openedBy, expiryMinutes = null, pushService = null }
) {
  const chore = db.prepare('SELECT * FROM chores WHERE id = ? AND active = 1').get(choreId);
  if (!chore || Number(chore.is_bonus) !== 1) {
    return { ok: false, statusCode: 404, error: 'Active bonus chore not found' };
  }

  let resolvedExpiry;
  if (expiryMinutes === 'eod') {
    resolvedExpiry = 'eod';
  } else if (
    expiryMinutes !== null &&
    expiryMinutes !== undefined &&
    String(expiryMinutes).trim() !== ''
  ) {
    if (!isValidBonusExpiryMinutes(expiryMinutes)) {
      return {
        ok: false,
        statusCode: 400,
        error: 'Expiry must be a whole number of minutes between 5 and 1440',
      };
    }
    resolvedExpiry = Number(expiryMinutes);
  } else {
    resolvedExpiry = resolveBonusExpiryMinutes(chore, getDefaultBonusExpiryMinutes(db));
  }

  const nowDt = clock.now();
  const nowIso = clock.nowIso();
  const expiresAtIso = computeBonusExpiresAt(nowDt, resolvedExpiry, clock.tz);

  let offerId;
  const tx = db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO bonus_offers (chore_id, opened_by, opened_at, expires_at, status)
         VALUES (?, ?, ?, ?, 'open')`
      )
      .run(chore.id, String(openedBy), nowIso, expiresAtIso);
    offerId = Number(info.lastInsertRowid);

    logEvent(db, clock, {
      actor: String(openedBy),
      type: 'bonus_offer_opened',
      data: { offerId, choreId: chore.id, title: chore.title, expiresAt: expiresAtIso },
    });
  });
  tx();

  const offer = db.prepare('SELECT * FROM bonus_offers WHERE id = ?').get(offerId);

  let notificationResult = { sentMembers: 0, heldMembers: 0, sentDevices: 0 };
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
      notificationResult = await notifyBonusOfferOpened(db, clock, pushService, {
        chore,
        offerId,
        eligibleMembers,
        bonusPointsPerStar: effectiveRate,
        expiresAtIso,
      });
    }
  }

  return { ok: true, offer, chore, notificationResult };
}

/**
 * Expire unclaimed open bonus offers past `expires_at` and claimed uncompleted bonus offers
 * whose occurrence `due_at` has passed. Leaves `pending_approval` and `done` occurrences intact.
 */
export function expireBonusOffers(db, clock) {
  const nowIso = clock.nowIso();
  let expiredOpenCount = 0;
  let expiredClaimedCount = 0;

  const tx = db.transaction(() => {
    const openExpired = db
      .prepare(
        `SELECT id, chore_id FROM bonus_offers
         WHERE status = 'open' AND expires_at IS NOT NULL AND expires_at <= ?`
      )
      .all(nowIso);

    const markOfferExpired = db.prepare(
      `UPDATE bonus_offers
       SET status = 'expired', expired_at = ?
       WHERE id = ? AND status IN ('open', 'claimed')`
    );

    for (const row of openExpired) {
      const info = markOfferExpired.run(nowIso, row.id);
      if (info.changes > 0) {
        expiredOpenCount += 1;
        logEvent(db, clock, {
          actor: 'system',
          type: 'bonus_offer_expired',
          data: { offerId: row.id, choreId: row.chore_id, reason: 'unclaimed_timeout' },
        });
      }
    }

    const claimedExpired = db
      .prepare(
        `SELECT bo.id AS offer_id, bo.chore_id, bo.claimed_by, o.id AS occurrence_id
         FROM bonus_offers bo
         JOIN occurrences o ON o.bonus_offer_id = bo.id
         WHERE bo.status = 'claimed' AND o.status = 'open' AND o.due_at <= ?`
      )
      .all(nowIso);

    const cancelOcc = db.prepare(
      `UPDATE occurrences
       SET status = 'cancelled', cancel_reason = 'bonus_expired'
       WHERE id = ? AND status = 'open'`
    );

    for (const row of claimedExpired) {
      const info = markOfferExpired.run(nowIso, row.offer_id);
      cancelOcc.run(row.occurrence_id);
      if (info.changes > 0) {
        expiredClaimedCount += 1;
        logEvent(db, clock, {
          actor: 'system',
          type: 'bonus_offer_expired',
          memberId: row.claimed_by,
          occurrenceId: row.occurrence_id,
          data: { offerId: row.offer_id, choreId: row.chore_id, reason: 'claimed_timeout' },
        });
      }
    }
  });
  tx();

  return { expiredOpenCount, expiredClaimedCount };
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

  const nowDt = clock.now();
  const nowIso = clock.nowIso();

  if (row.status === 'expired' || (row.status === 'open' && isBonusOfferExpired(row, nowIso))) {
    if (row.status === 'open') {
      db.prepare(
        `UPDATE bonus_offers
         SET status = 'expired', expired_at = COALESCE(expired_at, ?)
         WHERE id = ? AND status = 'open'`
      ).run(nowIso, row.id);
    }
    return { ok: false, statusCode: 409, error: 'This bonus chore offer has expired' };
  }

  if (row.status !== 'open') {
    return { ok: false, statusCode: 409, error: 'This bonus chore has already been claimed' };
  }

  const dueAtIso = computeClaimedBonusDueAt(nowDt, row.expires_at, clock.tz);
  const periodKey = `bonus_offer:${row.id}`;

  let result;
  const tx = db.transaction(() => {
    const claimed = db
      .prepare(
        `UPDATE bonus_offers
         SET status = 'claimed', claimed_by = ?, claimed_at = ?
         WHERE id = ? AND status = 'open' AND (expires_at IS NULL OR expires_at > ?)`
      )
      .run(member.id, nowIso, row.id, nowIso);

    if (claimed.changes === 0) {
      const current = db
        .prepare('SELECT status, expires_at FROM bonus_offers WHERE id = ?')
        .get(row.id);
      if (current?.status === 'expired' || isBonusOfferExpired(current, nowIso)) {
        result = { ok: false, statusCode: 409, error: 'This bonus chore offer has expired' };
      } else {
        result = { ok: false, statusCode: 409, error: 'This bonus chore has already been claimed' };
      }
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
 * Release a claimed bonus offer back to 'open' (or 'expired' if its expiry time has passed)
 * while its occurrence is still 'open'. Allowed for the claiming member or any parent.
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

  const nowIso = clock.nowIso();
  const expired = isBonusOfferExpired(offer, nowIso);

  const tx = db.transaction(() => {
    if (occ) {
      db.prepare('DELETE FROM occurrences WHERE id = ?').run(occ.id);
    }
    if (expired) {
      db.prepare(
        `UPDATE bonus_offers
         SET status = 'expired', claimed_by = NULL, claimed_at = NULL, expired_at = ?
         WHERE id = ?`
      ).run(nowIso, offer.id);
    } else {
      db.prepare(
        `UPDATE bonus_offers
         SET status = 'open', claimed_by = NULL, claimed_at = NULL
         WHERE id = ?`
      ).run(offer.id);
    }

    logEvent(db, clock, {
      actor: actorMember.username,
      type: 'bonus_offer_unclaimed',
      memberId: offer.claimed_by,
      data: { offerId: offer.id, choreId: offer.chore_id, expired },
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
 * Get all currently open (non-expired) bonus offers that the given member is eligible to claim.
 * Accepts `(db, clock, member)` or legacy `(db, member)`.
 */
export function getAvailableBonusOffersForMember(db, clockOrMember, maybeMember = null) {
  const hasClock = maybeMember !== null;
  const clock = hasClock ? clockOrMember : null;
  const member = hasClock ? maybeMember : clockOrMember;
  if (!member) return [];

  const tz = clock?.tz || 'Europe/London';
  const nowDt = clock ? clock.now() : DateTime.now().setZone(tz);
  const nowIso = clock ? clock.nowIso() : nowDt.toUTC().toISO();
  const nowMillis = clock ? clock.nowMillis() : nowDt.toMillis();

  const globalRate = getBonusPointsPerStar(db);
  const rows = db
    .prepare(
      `SELECT bo.*, c.title, c.description, c.icon, c.assignment_json, c.requires_approval,
              c.bonus_points_per_star
       FROM bonus_offers bo
       JOIN chores c ON c.id = bo.chore_id
       WHERE bo.status = 'open' AND c.active = 1
         AND (bo.expires_at IS NULL OR bo.expires_at > ?)
       ORDER BY bo.opened_at ASC, bo.id ASC`
    )
    .all(nowIso);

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
        expiresHuman: row.expires_at ? formatShortTime(row.expires_at, tz, nowDt) : null,
        secondsUntilExpiry: row.expires_at
          ? Math.max(0, Math.round((Date.parse(row.expires_at) - nowMillis) / 1000))
          : null,
      };
    });
}

/**
 * Get all active (non-expired open or claimed) bonus offers for the parent dashboard.
 */
export function getActiveBonusOffersForAdmin(db, clock) {
  const nowDt = clock.now();
  const nowIso = clock.nowIso();
  const nowMillis = clock.nowMillis();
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
       WHERE (bo.status = 'open' AND (bo.expires_at IS NULL OR bo.expires_at > ?))
          OR bo.status = 'claimed'
       ORDER BY bo.id DESC`
    )
    .all(nowIso)
    .map((r) => {
      const effectiveBonusPointsPerStar = resolveBonusPointsPerStar(r, globalRate);
      return {
        ...r,
        effectiveBonusPointsPerStar,
        bonusRateText: formatBonusRate(effectiveBonusPointsPerStar),
        openedHuman: formatShortTime(r.opened_at, clock.tz, nowDt),
        claimedHuman: r.claimed_at ? formatShortTime(r.claimed_at, clock.tz, nowDt) : null,
        expiresHuman: r.expires_at ? formatShortTime(r.expires_at, clock.tz, nowDt) : null,
        secondsUntilExpiry: r.expires_at
          ? Math.max(0, Math.round((Date.parse(r.expires_at) - nowMillis) / 1000))
          : null,
      };
    });
}
