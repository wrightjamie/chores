import { DateTime } from 'luxon';
import { getSetting } from '../db/index.js';
import { rateOccurrenceByParent } from '../domain/occurrences.js';
import {
  computeOccurrenceScore,
  computeWeeklyScore,
  DEFAULT_BONUS_POINTS_PER_STAR,
  DEFAULT_LATE_MULTIPLIER,
  formatBonusRate,
  isOccurrenceCompletedLate,
  isValidRating,
  parseBonusPointsPerStar,
  parseLateMultiplier,
  resolveBonusPointsPerStar,
} from '../domain/ratings.js';
import { getWeekKey } from '../domain/weeks.js';
import { logEvent } from './events.js';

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
 * Read the configured late completion multiplier from settings (default 0.5).
 * @param {import('better-sqlite3').Database} db
 */
export function getLateMultiplier(db) {
  return parseLateMultiplier(getSetting(db, 'late_multiplier', null), DEFAULT_LATE_MULTIPLIER);
}

/**
 * Read the configured global bonus points per star from settings (default 0.1).
 * @param {import('better-sqlite3').Database} db
 */
export function getBonusPointsPerStar(db) {
  return parseBonusPointsPerStar(
    getSetting(db, 'bonus_points_per_star', null),
    DEFAULT_BONUS_POINTS_PER_STAR
  );
}

/**
 * Compute UTC ISO bounds [weekStartIso, weekEndIso] for a Europe/London week (Mon 00:00 -> Sun 23:59:59.999).
 * @param {DateTime} nowDt
 * @param {string} [tz]
 * @param {string | null} [weekMondayStr]
 */
export function getWeekBoundsIso(nowDt, tz = 'Europe/London', weekMondayStr = null) {
  const monday = weekMondayStr
    ? DateTime.fromISO(weekMondayStr, { zone: tz }).startOf('day')
    : nowDt.setZone(tz).startOf('week');
  const mondayStr = monday.toISODate();
  return {
    weekMondayStr: mondayStr,
    weekStartIso: monday.startOf('day').toUTC().toISO(),
    weekEndIso: monday.plus({ days: 6 }).endOf('day').toUTC().toISO(),
  };
}

/**
 * Compute a member's weekly score and list of completed items this week (for rating/re-rating).
 * @param {import('better-sqlite3').Database} db
 * @param {ReturnType<import('../clock.js').createClock>} clock
 * @param {number} memberId
 * @param {{ weekMondayStr?: string | null }} [options]
 */
export function getMemberWeeklyScore(db, clock, memberId, { weekMondayStr = null } = {}) {
  const nowDt = clock.now();
  const nowIso = clock.nowIso();
  const lateMultiplier = getLateMultiplier(db);
  const bonusPointsPerStar = getBonusPointsPerStar(db);
  const bounds = getWeekBoundsIso(nowDt, clock.tz, weekMondayStr);

  const occurrences = db
    .prepare(
      `SELECT o.*, c.description AS chore_description,
              c.bonus_points_per_star AS chore_bonus_points_per_star
       FROM occurrences o
       LEFT JOIN chores c ON c.id = o.chore_id
       WHERE o.member_id = ?
         AND (
           (o.is_bonus = 0 AND o.due_at >= ? AND o.due_at <= ?)
           OR (o.is_bonus = 1 AND o.status = 'done' AND o.done_at >= ? AND o.done_at <= ?)
         )
       ORDER BY COALESCE(o.done_at, o.due_at) DESC, o.id DESC`
    )
    .all(memberId, bounds.weekStartIso, bounds.weekEndIso, bounds.weekStartIso, bounds.weekEndIso);

  const score = computeWeeklyScore({
    occurrences,
    nowIso,
    weekStartIso: bounds.weekStartIso,
    weekEndIso: bounds.weekEndIso,
    lateMultiplier,
    bonusPointsPerStar,
  });

  const weeklyDoneItems = occurrences
    .filter((o) => o.status === 'done')
    .map((o) => ({
      ...o,
      score: computeOccurrenceScore(o, lateMultiplier, bonusPointsPerStar),
      bonusRateText: formatBonusRate(resolveBonusPointsPerStar(o, bonusPointsPerStar)),
      dueHuman: formatShortTime(o.due_at, clock.tz, nowDt),
      doneHuman: o.done_at ? formatShortTime(o.done_at, clock.tz, nowDt) : '',
    }));

  return {
    ...score,
    lateMultiplier,
    bonusPointsPerStar,
    weekMondayStr: bounds.weekMondayStr,
    weeklyDoneItems,
  };
}

/**
 * Batch-compute weekly scores for multiple members (used by /admin Family Status & API v1).
 * @param {import('better-sqlite3').Database} db
 * @param {ReturnType<import('../clock.js').createClock>} clock
 * @param {number[]} memberIds
 */
export function getMembersWeeklyScores(db, clock, memberIds) {
  const result = new Map();
  if (!memberIds || memberIds.length === 0) return result;

  const nowDt = clock.now();
  const nowIso = clock.nowIso();
  const lateMultiplier = getLateMultiplier(db);
  const bonusPointsPerStar = getBonusPointsPerStar(db);
  const weekMondayStr = getWeekKey(nowDt, clock.tz);
  const bounds = getWeekBoundsIso(nowDt, clock.tz, weekMondayStr);

  const placeholders = memberIds.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT o.*, c.bonus_points_per_star AS chore_bonus_points_per_star
       FROM occurrences o
       LEFT JOIN chores c ON c.id = o.chore_id
       WHERE o.member_id IN (${placeholders})
         AND (
           (o.is_bonus = 0 AND o.due_at >= ? AND o.due_at <= ?)
           OR (o.is_bonus = 1 AND o.status = 'done' AND o.done_at >= ? AND o.done_at <= ?)
         )`
    )
    .all(
      ...memberIds,
      bounds.weekStartIso,
      bounds.weekEndIso,
      bounds.weekStartIso,
      bounds.weekEndIso
    );

  const byMember = new Map();
  for (const id of memberIds) byMember.set(id, []);
  for (const row of rows) {
    if (!byMember.has(row.member_id)) byMember.set(row.member_id, []);
    byMember.get(row.member_id).push(row);
  }

  for (const id of memberIds) {
    const score = computeWeeklyScore({
      occurrences: byMember.get(id) || [],
      nowIso,
      weekStartIso: bounds.weekStartIso,
      weekEndIso: bounds.weekEndIso,
      lateMultiplier,
      bonusPointsPerStar,
    });
    result.set(id, {
      ...score,
      lateMultiplier,
      bonusPointsPerStar,
      weekMondayStr: bounds.weekMondayStr,
    });
  }

  return result;
}

/**
 * Fetch this week's completed occurrences that do not yet have a star rating.
 * @param {import('better-sqlite3').Database} db
 * @param {ReturnType<import('../clock.js').createClock>} clock
 * @param {{ limit?: number }} [options]
 */
export function getUnratedCompletedOccurrences(db, clock, { limit = 50 } = {}) {
  const nowDt = clock.now();
  const lateMultiplier = getLateMultiplier(db);
  const bonusPointsPerStar = getBonusPointsPerStar(db);
  const bounds = getWeekBoundsIso(nowDt, clock.tz);

  const rows = db
    .prepare(
      `SELECT o.*,
              m.display_name AS member_name,
              m.avatar_emoji AS member_emoji,
              c.description AS chore_description,
              c.bonus_points_per_star AS chore_bonus_points_per_star
       FROM occurrences o
       JOIN members m ON m.id = o.member_id
       LEFT JOIN chores c ON c.id = o.chore_id
       WHERE o.status = 'done'
         AND o.rating IS NULL
         AND (
           (o.is_bonus = 0 AND o.due_at >= ? AND o.due_at <= ?)
           OR (o.is_bonus = 1 AND o.done_at >= ? AND o.done_at <= ?)
         )
       ORDER BY o.done_at ASC, o.id ASC
       LIMIT ?`
    )
    .all(bounds.weekStartIso, bounds.weekEndIso, bounds.weekStartIso, bounds.weekEndIso, limit);

  return rows.map((o) => ({
    ...o,
    isLate: isOccurrenceCompletedLate(o),
    lateMultiplier,
    bonusRateText: formatBonusRate(resolveBonusPointsPerStar(o, bonusPointsPerStar)),
    dueHuman: formatShortTime(o.due_at, clock.tz, nowDt),
    doneHuman: o.done_at ? formatShortTime(o.done_at, clock.tz, nowDt) : '',
  }));
}

/**
 * Parent rates or re-rates a completed occurrence (1..5 stars).
 * @param {import('better-sqlite3').Database} db
 * @param {ReturnType<import('../clock.js').createClock>} clock
 * @param {{ occurrenceId: number, parentMember: object, rating: number | string }} params
 */
export function rateOccurrence(db, clock, { occurrenceId, parentMember, rating }) {
  if (!parentMember || parentMember.role !== 'parent') {
    return { ok: false, statusCode: 403, error: 'Parent role required' };
  }
  if (!isValidRating(rating)) {
    return { ok: false, statusCode: 400, error: 'Rating must be an integer between 1 and 5' };
  }

  const occ = db
    .prepare(
      `SELECT o.*, c.bonus_points_per_star AS chore_bonus_points_per_star
       FROM occurrences o
       LEFT JOIN chores c ON c.id = o.chore_id
       WHERE o.id = ?`
    )
    .get(occurrenceId);
  if (!occ) {
    return { ok: false, statusCode: 404, error: 'Occurrence not found' };
  }
  if (occ.status !== 'done') {
    return { ok: false, statusCode: 409, error: 'Only completed occurrences can be rated' };
  }

  const patch = rateOccurrenceByParent(occ, parentMember.id, Number(rating), clock.nowIso());
  const tx = db.transaction(() => {
    db.prepare(
      `UPDATE occurrences
       SET rating = ?, rated_by = ?, rated_at = ?
       WHERE id = ?`
    ).run(patch.rating, patch.rated_by, patch.rated_at, occ.id);

    logEvent(db, clock, {
      actor: parentMember.username,
      type: 'occurrence_rated',
      memberId: occ.member_id,
      occurrenceId: occ.id,
      data: {
        rating: patch.rating,
        previousRating: occ.rating ?? null,
        isBonus: Number(occ.is_bonus) === 1,
      },
    });
  });
  tx();

  const updated = db
    .prepare(
      `SELECT o.*, c.bonus_points_per_star AS chore_bonus_points_per_star
       FROM occurrences o
       LEFT JOIN chores c ON c.id = o.chore_id
       WHERE o.id = ?`
    )
    .get(occ.id);
  const lateMultiplier = getLateMultiplier(db);
  const bonusPointsPerStar = getBonusPointsPerStar(db);
  return {
    ok: true,
    occurrence: updated,
    score: computeOccurrenceScore(updated, lateMultiplier, bonusPointsPerStar),
  };
}
