export const MIN_RATING = 1;
export const MAX_RATING = 5;
export const DEFAULT_LATE_MULTIPLIER = 0.5;
export const DEFAULT_BONUS_POINTS_PER_STAR = 0.1;
export const BONUS_POINTS_PER_STAR = DEFAULT_BONUS_POINTS_PER_STAR;
export const MAX_BONUS_POINTS_PER_STAR = 5;

/**
 * Round a number to at most 2 decimal places (avoiding floating point noise).
 * @param {number} n
 */
export function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

/**
 * Format a numeric score for display: null -> '—', 4 -> '4.0', 4.5 -> '4.5', 4.25 -> '4.25'.
 * @param {number | null | undefined} val
 */
export function formatScore(val) {
  if (val == null || !Number.isFinite(Number(val))) return '—';
  const rounded = round2(Number(val));
  const fixed2 = rounded.toFixed(2);
  if (fixed2.endsWith('00')) return rounded.toFixed(1);
  if (fixed2.endsWith('0')) return rounded.toFixed(1);
  return fixed2;
}

/**
 * Format a bonus-points-per-star rate concisely (e.g. 0.1 -> '0.1', 0.25 -> '0.25', 1 -> '1').
 * @param {number | null | undefined} val
 */
export function formatBonusRate(val) {
  if (val == null || !Number.isFinite(Number(val))) return String(DEFAULT_BONUS_POINTS_PER_STAR);
  return String(round2(Number(val)));
}

/**
 * Validate whether a raw input represents a valid late multiplier in [0, 1].
 * Rejects empty strings, null, booleans, NaN, Infinity, or out-of-range values.
 * @param {unknown} raw
 */
export function isValidLateMultiplier(raw) {
  if (raw === null || raw === undefined || typeof raw === 'boolean') return false;
  if (typeof raw === 'string' && raw.trim() === '') return false;
  const num = Number(raw);
  return Number.isFinite(num) && num >= 0 && num <= 1;
}

/**
 * Parse a late multiplier setting value safely, falling back to default (0.5).
 * @param {unknown} raw
 * @param {number} [fallback]
 */
export function parseLateMultiplier(raw, fallback = DEFAULT_LATE_MULTIPLIER) {
  return isValidLateMultiplier(raw) ? round2(Number(raw)) : fallback;
}

/**
 * Validate whether a raw input represents a valid bonus points per star value in [0, 5].
 * Rejects empty strings, null, booleans, NaN, Infinity, or out-of-range values.
 * @param {unknown} raw
 */
export function isValidBonusPointsPerStar(raw) {
  if (raw === null || raw === undefined || typeof raw === 'boolean') return false;
  if (typeof raw === 'string' && raw.trim() === '') return false;
  const num = Number(raw);
  return Number.isFinite(num) && num >= 0 && num <= MAX_BONUS_POINTS_PER_STAR;
}

/**
 * Parse a bonus points per star setting value safely, falling back to default (0.1).
 * @param {unknown} raw
 * @param {number} [fallback]
 */
export function parseBonusPointsPerStar(raw, fallback = DEFAULT_BONUS_POINTS_PER_STAR) {
  return isValidBonusPointsPerStar(raw) ? round2(Number(raw)) : fallback;
}

/**
 * Resolve the effective bonus points per star for a chore or occurrence,
 * preferring a per-chore override over the global setting.
 * @param {{ chore_bonus_points_per_star?: unknown, bonus_points_per_star?: unknown } | null | undefined} item
 * @param {number} [globalRate]
 */
export function resolveBonusPointsPerStar(item, globalRate = DEFAULT_BONUS_POINTS_PER_STAR) {
  const override = item?.chore_bonus_points_per_star ?? item?.bonus_points_per_star;
  if (isValidBonusPointsPerStar(override)) {
    return round2(Number(override));
  }
  return parseBonusPointsPerStar(globalRate, DEFAULT_BONUS_POINTS_PER_STAR);
}

/**
 * Validate whether a value is an integer star rating from 1 to 5.
 * @param {unknown} val
 */
export function isValidRating(val) {
  if (val === null || val === undefined || typeof val === 'boolean') return false;
  if (typeof val === 'string' && val.trim() === '') return false;
  const num = Number(val);
  return Number.isInteger(num) && num >= MIN_RATING && num <= MAX_RATING;
}

/**
 * Determine whether a completed/submitted occurrence was finished after its due_at deadline.
 * Bonus chores never incur late penalties.
 * Standard chores use `done_at`; QC chores (`requires_approval = 1`) use `submitted_at || done_at`.
 * Completing at exact `due_at` counts as on time.
 *
 * @param {{ is_bonus?: number | boolean, requires_approval?: number | boolean, due_at?: string | null, submitted_at?: string | null, done_at?: string | null }} occ
 */
export function isOccurrenceCompletedLate(occ) {
  if (!occ || Number(occ.is_bonus) === 1) return false;
  if (!occ.due_at) return false;
  const completedAt =
    Number(occ.requires_approval) === 1 ? occ.submitted_at || occ.done_at : occ.done_at;
  if (!completedAt) return false;
  const dueMs = Date.parse(occ.due_at);
  const completedMs = Date.parse(completedAt);
  if (Number.isNaN(dueMs) || Number.isNaN(completedMs)) return false;
  return completedMs > dueMs;
}

/**
 * Compute the effective score or bonus boost of a single occurrence.
 * @param {{ is_bonus?: number | boolean, requires_approval?: number | boolean, due_at?: string | null, submitted_at?: string | null, done_at?: string | null, rating?: number | null, chore_bonus_points_per_star?: number | null, bonus_points_per_star?: number | null }} occ
 * @param {number} [lateMultiplier]
 * @param {number} [globalBonusPointsPerStar]
 */
export function computeOccurrenceScore(
  occ,
  lateMultiplier = DEFAULT_LATE_MULTIPLIER,
  globalBonusPointsPerStar = DEFAULT_BONUS_POINTS_PER_STAR
) {
  const isBonus = Number(occ?.is_bonus) === 1;
  const isLate = isOccurrenceCompletedLate(occ);
  const mult = parseLateMultiplier(lateMultiplier, DEFAULT_LATE_MULTIPLIER);
  const bonusRate = isBonus ? resolveBonusPointsPerStar(occ, globalBonusPointsPerStar) : null;
  const rated = isValidRating(occ?.rating);
  const rating = rated ? Number(occ.rating) : null;

  if (!rated) {
    return {
      rated: false,
      rating: null,
      isLate,
      isBonus,
      bonusPointsPerStar: bonusRate,
      effectiveScore: null,
      bonusBoost: null,
    };
  }

  if (isBonus) {
    return {
      rated: true,
      rating,
      isLate: false,
      isBonus: true,
      bonusPointsPerStar: bonusRate,
      effectiveScore: rating,
      bonusBoost: round2(rating * bonusRate),
    };
  }

  const effectiveScore = isLate ? round2(rating * mult) : rating;
  return {
    rated: true,
    rating,
    isLate,
    isBonus: false,
    bonusPointsPerStar: null,
    effectiveScore,
    bonusBoost: null,
  };
}

/**
 * Compute a member's weekly score across Mon 00:00 -> Sun 23:59:59 (Europe/London).
 *
 * Rules:
 * - Regular rated `done` chores (with `due_at` in `[weekStartIso, weekEndIso]`) enter the average
 *   with `rating` (or `rating * lateMultiplier` if late).
 * - Regular unrated `done` chores are excluded from the average until rated (`unratedCount`).
 * - Regular `open` chores with `appears_at <= nowIso`, `due_at <= nowIso`, and `due_at` in
 *   `[weekStartIso, weekEndIso]` count as `0★` in the average (`overdueZeroCount`).
 * - `pending_approval`, `excused`, `cancelled`, and not-yet-due `open` chores do not count as 0.
 * - Bonus `done` chores (`is_bonus = 1`) with `done_at` in `[weekStartIso, weekEndIso]` never
 *   enter the denominator, never count as overdue/late, and add `rating * effectiveBonusRate` to
 *   the base average (uncapped; may exceed `5.0`).
 *
 * @param {{
 *   occurrences: Array<object>,
 *   nowIso: string,
 *   weekStartIso: string,
 *   weekEndIso: string,
 *   lateMultiplier?: number,
 *   bonusPointsPerStar?: number,
 * }} params
 */
export function computeWeeklyScore({
  occurrences = [],
  nowIso,
  weekStartIso,
  weekEndIso,
  lateMultiplier = DEFAULT_LATE_MULTIPLIER,
  bonusPointsPerStar = DEFAULT_BONUS_POINTS_PER_STAR,
}) {
  const mult = parseLateMultiplier(lateMultiplier, DEFAULT_LATE_MULTIPLIER);
  const globalBonusRate = parseBonusPointsPerStar(
    bonusPointsPerStar,
    DEFAULT_BONUS_POINTS_PER_STAR
  );
  const nowMs = Date.parse(nowIso);
  const weekStartMs = Date.parse(weekStartIso);
  const weekEndMs = Date.parse(weekEndIso);

  let regularSum = 0;
  let regularCount = 0;
  let ratedCount = 0;
  let unratedCount = 0;
  let overdueZeroCount = 0;
  let lateCount = 0;
  let bonusBoostSum = 0;
  let bonusCount = 0;

  for (const occ of occurrences) {
    const isBonus = Number(occ.is_bonus) === 1;

    if (isBonus) {
      if (occ.status === 'done') {
        const doneMs = occ.done_at ? Date.parse(occ.done_at) : NaN;
        const inWeek = !Number.isNaN(doneMs) && doneMs >= weekStartMs && doneMs <= weekEndMs;
        if (inWeek) {
          if (isValidRating(occ.rating)) {
            const rate = resolveBonusPointsPerStar(occ, globalBonusRate);
            bonusBoostSum += Number(occ.rating) * rate;
            bonusCount += 1;
          } else {
            unratedCount += 1;
          }
        }
      }
      continue;
    }

    const dueMs = occ.due_at ? Date.parse(occ.due_at) : NaN;
    const dueInWeek = !Number.isNaN(dueMs) && dueMs >= weekStartMs && dueMs <= weekEndMs;
    if (!dueInWeek) continue;

    if (occ.status === 'done') {
      if (isValidRating(occ.rating)) {
        const s = computeOccurrenceScore(occ, mult, globalBonusRate);
        regularSum += s.effectiveScore;
        regularCount += 1;
        ratedCount += 1;
        if (s.isLate) lateCount += 1;
      } else {
        unratedCount += 1;
      }
    } else if (occ.status === 'open') {
      const appearsMs = occ.appears_at ? Date.parse(occ.appears_at) : NaN;
      if (!Number.isNaN(appearsMs) && appearsMs <= nowMs && dueMs <= nowMs) {
        regularCount += 1;
        overdueZeroCount += 1;
      }
    }
  }

  const baseAverage = regularCount > 0 ? round2(regularSum / regularCount) : null;
  const bonusBoost = round2(bonusBoostSum);
  const finalScore = baseAverage !== null ? round2(baseAverage + bonusBoost) : null;
  const meterValue = finalScore !== null ? Math.min(MAX_RATING, Math.max(0, finalScore)) : 0;

  return {
    finalScore,
    baseAverage,
    bonusBoost,
    bonusCount,
    ratedCount,
    unratedCount,
    overdueZeroCount,
    lateCount,
    regularCount,
    meterValue,
  };
}
