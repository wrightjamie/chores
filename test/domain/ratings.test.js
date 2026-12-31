import { describe, it, expect } from 'vitest';
import { DateTime } from 'luxon';
import {
  computeOccurrenceScore,
  computeWeeklyScore,
  formatBonusRate,
  formatScore,
  isOccurrenceCompletedLate,
  isValidBonusPointsPerStar,
  isValidLateMultiplier,
  isValidRating,
  parseBonusPointsPerStar,
  parseLateMultiplier,
  resolveBonusPointsPerStar,
} from '../../src/domain/ratings.js';
import { getWeekBoundsIso } from '../../src/services/ratings.js';

describe('ratings domain', () => {
  it('validates ratings and late multipliers strictly', () => {
    expect(isValidRating(1)).toBe(true);
    expect(isValidRating(5)).toBe(true);
    expect(isValidRating('3')).toBe(true);
    expect(isValidRating(0)).toBe(false);
    expect(isValidRating(6)).toBe(false);
    expect(isValidRating(3.5)).toBe(false);
    expect(isValidRating('')).toBe(false);
    expect(isValidRating(null)).toBe(false);
    expect(isValidRating(true)).toBe(false);

    expect(isValidLateMultiplier(0)).toBe(true);
    expect(isValidLateMultiplier(0.5)).toBe(true);
    expect(isValidLateMultiplier(1)).toBe(true);
    expect(isValidLateMultiplier('0.75')).toBe(true);
    expect(isValidLateMultiplier(-0.1)).toBe(false);
    expect(isValidLateMultiplier(1.01)).toBe(false);
    expect(isValidLateMultiplier('')).toBe(false);
    expect(isValidLateMultiplier(null)).toBe(false);
    expect(isValidLateMultiplier(false)).toBe(false);
    expect(isValidLateMultiplier(NaN)).toBe(false);

    expect(parseLateMultiplier('0.75')).toBe(0.75);
    expect(parseLateMultiplier('bad', 0.5)).toBe(0.5);

    expect(isValidBonusPointsPerStar(0)).toBe(true);
    expect(isValidBonusPointsPerStar(0.1)).toBe(true);
    expect(isValidBonusPointsPerStar('0.25')).toBe(true);
    expect(isValidBonusPointsPerStar(5)).toBe(true);
    expect(isValidBonusPointsPerStar(-0.1)).toBe(false);
    expect(isValidBonusPointsPerStar(5.1)).toBe(false);
    expect(isValidBonusPointsPerStar('')).toBe(false);
    expect(isValidBonusPointsPerStar(null)).toBe(false);
    expect(isValidBonusPointsPerStar(NaN)).toBe(false);

    expect(parseBonusPointsPerStar('0.25')).toBe(0.25);
    expect(parseBonusPointsPerStar('bad', 0.1)).toBe(0.1);
    expect(formatBonusRate(0.1)).toBe('0.1');
    expect(formatBonusRate(0.25)).toBe('0.25');
    expect(formatBonusRate(1)).toBe('1');
    expect(resolveBonusPointsPerStar({ bonus_points_per_star: null }, 0.2)).toBe(0.2);
    expect(resolveBonusPointsPerStar({ bonus_points_per_star: 0.35 }, 0.2)).toBe(0.35);
    expect(resolveBonusPointsPerStar({ chore_bonus_points_per_star: 0 }, 0.2)).toBe(0);
  });

  it('formats scores cleanly', () => {
    expect(formatScore(null)).toBe('—');
    expect(formatScore(undefined)).toBe('—');
    expect(formatScore(4)).toBe('4.0');
    expect(formatScore(4.5)).toBe('4.5');
    expect(formatScore(4.25)).toBe('4.25');
    expect(formatScore(5.4)).toBe('5.4');
  });

  it('detects on-time vs late completion accurately for standard, QC, and bonus chores', () => {
    const dueAt = '2026-12-14T07:00:00.000Z';

    // Exact due_at counts as on time
    expect(
      isOccurrenceCompletedLate({
        is_bonus: 0,
        requires_approval: 0,
        due_at: dueAt,
        done_at: dueAt,
      })
    ).toBe(false);

    // 1 second after due_at is late
    expect(
      isOccurrenceCompletedLate({
        is_bonus: 0,
        requires_approval: 0,
        due_at: dueAt,
        done_at: '2026-12-14T07:00:01.000Z',
      })
    ).toBe(true);

    // QC chore uses submitted_at, not late parent approval done_at
    expect(
      isOccurrenceCompletedLate({
        is_bonus: 0,
        requires_approval: 1,
        due_at: dueAt,
        submitted_at: '2026-12-14T06:55:00.000Z',
        done_at: '2026-12-14T18:00:00.000Z',
      })
    ).toBe(false);

    // QC chore submitted late is late
    expect(
      isOccurrenceCompletedLate({
        is_bonus: 0,
        requires_approval: 1,
        due_at: dueAt,
        submitted_at: '2026-12-14T07:10:00.000Z',
        done_at: '2026-12-14T18:00:00.000Z',
      })
    ).toBe(true);

    // Bonus chores are never late
    expect(
      isOccurrenceCompletedLate({
        is_bonus: 1,
        requires_approval: 0,
        due_at: dueAt,
        done_at: '2026-12-14T23:59:00.000Z',
      })
    ).toBe(false);
  });

  it('applies customizable late multipliers and global/per-chore bonus boost per star', () => {
    const lateOcc = {
      is_bonus: 0,
      requires_approval: 0,
      due_at: '2026-12-14T07:00:00.000Z',
      done_at: '2026-12-14T08:00:00.000Z',
      rating: 4,
    };

    expect(computeOccurrenceScore(lateOcc, 0.5).effectiveScore).toBe(2);
    expect(computeOccurrenceScore(lateOcc, 0.75).effectiveScore).toBe(3);
    expect(computeOccurrenceScore(lateOcc, 0).effectiveScore).toBe(0);
    expect(computeOccurrenceScore(lateOcc, 1).effectiveScore).toBe(4);

    const bonusOcc = {
      is_bonus: 1,
      due_at: '2026-12-14T07:00:00.000Z',
      done_at: '2026-12-14T20:00:00.000Z',
      rating: 4,
    };
    const bonusScore = computeOccurrenceScore(bonusOcc, 0.5);
    expect(bonusScore.isLate).toBe(false);
    expect(bonusScore.bonusBoost).toBe(0.4);
    expect(bonusScore.bonusPointsPerStar).toBe(0.1);

    // Custom global rate
    const globalCustom = computeOccurrenceScore(bonusOcc, 0.5, 0.2);
    expect(globalCustom.bonusBoost).toBe(0.8);
    expect(globalCustom.bonusPointsPerStar).toBe(0.2);

    // Per-chore override beats global rate
    const overrideScore = computeOccurrenceScore(
      { ...bonusOcc, chore_bonus_points_per_star: 0.25 },
      0.5,
      0.2
    );
    expect(overrideScore.bonusBoost).toBe(1);
    expect(overrideScore.bonusPointsPerStar).toBe(0.25);
  });

  it('computes weekly score with overdue 0★, unrated exclusions, late penalty, and uncapped bonus boost', () => {
    const weekStartIso = '2026-12-14T00:00:00.000Z';
    const weekEndIso = '2026-12-20T23:59:59.999Z';
    const nowIso = '2026-12-15T12:00:00.000Z';

    const occurrences = [
      // Rated on-time: 5★
      {
        status: 'done',
        is_bonus: 0,
        requires_approval: 0,
        appears_at: '2026-12-14T06:00:00.000Z',
        due_at: '2026-12-14T07:00:00.000Z',
        done_at: '2026-12-14T06:45:00.000Z',
        rating: 5,
      },
      // Rated late: 4★ * 0.5 = 2★
      {
        status: 'done',
        is_bonus: 0,
        requires_approval: 0,
        appears_at: '2026-12-15T06:00:00.000Z',
        due_at: '2026-12-15T07:00:00.000Z',
        done_at: '2026-12-15T07:30:00.000Z',
        rating: 4,
      },
      // Unrated done -> excluded from average, counted in unratedCount
      {
        status: 'done',
        is_bonus: 0,
        requires_approval: 0,
        appears_at: '2026-12-15T06:00:00.000Z',
        due_at: '2026-12-15T07:00:00.000Z',
        done_at: '2026-12-15T06:50:00.000Z',
        rating: null,
      },
      // Overdue open -> counts as 0★
      {
        status: 'open',
        is_bonus: 0,
        appears_at: '2026-12-15T06:00:00.000Z',
        due_at: '2026-12-15T07:00:00.000Z',
      },
      // Pending approval (even if past due) -> excluded
      {
        status: 'pending_approval',
        is_bonus: 0,
        appears_at: '2026-12-15T06:00:00.000Z',
        due_at: '2026-12-15T07:00:00.000Z',
      },
      // Excused / cancelled / future open -> excluded
      {
        status: 'excused',
        is_bonus: 0,
        appears_at: '2026-12-14T06:00:00.000Z',
        due_at: '2026-12-14T07:00:00.000Z',
      },
      {
        status: 'cancelled',
        is_bonus: 0,
        appears_at: '2026-12-14T06:00:00.000Z',
        due_at: '2026-12-14T07:00:00.000Z',
      },
      {
        status: 'open',
        is_bonus: 0,
        appears_at: '2026-12-16T06:00:00.000Z',
        due_at: '2026-12-16T07:00:00.000Z',
      },
      // Bonus chore rated 1★ -> still BOOSTS by +0.1 (never lowers average)
      {
        status: 'done',
        is_bonus: 1,
        due_at: '2026-12-14T23:59:59.000Z',
        done_at: '2026-12-15T10:00:00.000Z',
        rating: 1,
      },
      // Previous week occurrence -> ignored
      {
        status: 'done',
        is_bonus: 0,
        due_at: '2026-12-13T20:00:00.000Z',
        done_at: '2026-12-13T19:00:00.000Z',
        rating: 1,
      },
    ];

    const res = computeWeeklyScore({
      occurrences,
      nowIso,
      weekStartIso,
      weekEndIso,
      lateMultiplier: 0.5,
    });

    // Regular items: [5, 2, 0] -> avg = 7 / 3 = 2.33
    expect(res.ratedCount).toBe(2);
    expect(res.lateCount).toBe(1);
    expect(res.overdueZeroCount).toBe(1);
    expect(res.unratedCount).toBe(1);
    expect(res.baseAverage).toBe(2.33);
    expect(res.bonusCount).toBe(1);
    expect(res.bonusBoost).toBe(0.1);
    expect(res.finalScore).toBe(2.43);

    // Mixed global rate (0.2) + per-chore override (0.25)
    const mixed = computeWeeklyScore({
      occurrences: [
        {
          status: 'done',
          is_bonus: 0,
          due_at: '2026-12-14T07:00:00.000Z',
          done_at: '2026-12-14T06:50:00.000Z',
          rating: 4,
        },
        {
          status: 'done',
          is_bonus: 1,
          done_at: '2026-12-14T18:00:00.000Z',
          rating: 3,
          chore_bonus_points_per_star: null,
        },
        {
          status: 'done',
          is_bonus: 1,
          done_at: '2026-12-15T18:00:00.000Z',
          rating: 2,
          chore_bonus_points_per_star: 0.25,
        },
      ],
      nowIso,
      weekStartIso,
      weekEndIso,
      lateMultiplier: 0.5,
      bonusPointsPerStar: 0.2,
    });
    // 3 * 0.2 = 0.6, 2 * 0.25 = 0.5 -> total boost 1.1 -> final 4.0 + 1.1 = 5.1
    expect(mixed.baseAverage).toBe(4);
    expect(mixed.bonusBoost).toBe(1.1);
    expect(mixed.finalScore).toBe(5.1);
  });

  it('allows bonus boost to exceed 5.0 and banks boost when baseAverage is null', () => {
    const weekStartIso = '2026-12-14T00:00:00.000Z';
    const weekEndIso = '2026-12-20T23:59:59.999Z';
    const nowIso = '2026-12-15T12:00:00.000Z';

    const boosted = computeWeeklyScore({
      occurrences: [
        {
          status: 'done',
          is_bonus: 0,
          due_at: '2026-12-14T07:00:00.000Z',
          done_at: '2026-12-14T06:50:00.000Z',
          rating: 5,
        },
        {
          status: 'done',
          is_bonus: 1,
          done_at: '2026-12-14T19:00:00.000Z',
          rating: 5,
        },
      ],
      nowIso,
      weekStartIso,
      weekEndIso,
    });
    expect(boosted.baseAverage).toBe(5);
    expect(boosted.bonusBoost).toBe(0.5);
    expect(boosted.finalScore).toBe(5.5);
    expect(boosted.meterValue).toBe(5);

    const banked = computeWeeklyScore({
      occurrences: [
        {
          status: 'done',
          is_bonus: 1,
          done_at: '2026-12-14T19:00:00.000Z',
          rating: 4,
        },
      ],
      nowIso,
      weekStartIso,
      weekEndIso,
    });
    expect(banked.baseAverage).toBeNull();
    expect(banked.bonusBoost).toBe(0.4);
    expect(banked.finalScore).toBeNull();
  });

  it('uses Europe/London Mon-Sun bounds properly across BST/GMT', () => {
    // Sun 2026-03-29 23:30 BST == 2026-03-29T22:30:00.000Z (still in week starting Mon 2026-03-23)
    const sunLate = DateTime.fromISO('2026-03-29T23:30:00', { zone: 'Europe/London' });
    const bounds = getWeekBoundsIso(sunLate, 'Europe/London');
    expect(bounds.weekMondayStr).toBe('2026-03-23');
    expect(bounds.weekStartIso).toBe('2026-03-23T00:00:00.000Z');
    // End of Sun 29 Mar in BST (UTC+1) is 22:59:59.999Z
    expect(bounds.weekEndIso).toBe('2026-03-29T22:59:59.999Z');
  });
});
