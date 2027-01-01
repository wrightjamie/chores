import { describe, it, expect } from 'vitest';
import {
  resolveAssignees,
  resolvePreviewAssignees,
  computeWeeklyWeekOffset,
  computeAlternateRotationIndex,
  resolveCurrentTurnMemberId,
  nextRotationIndex,
  prevRotationIndex,
  isMemberEligibleForAssignment,
} from '../../src/domain/assignment.js';

describe('assignment domain', () => {
  it('resolves member and each assignments', () => {
    expect(resolveAssignees({ type: 'member', member_id: 3 })).toEqual([3]);
    expect(resolveAssignees({ type: 'each', member_ids: [3, 4, 3] })).toEqual([3, 4]);
  });

  it('supports any_child assignment and eligibility checks', () => {
    const anyChild = { type: 'any_child' };
    expect(resolveAssignees(anyChild, { childMemberIds: [3, 4, 3] })).toEqual([3, 4]);
    expect(isMemberEligibleForAssignment(anyChild, { id: 3, role: 'child' })).toBe(true);
    expect(isMemberEligibleForAssignment(anyChild, { id: 1, role: 'parent' })).toBe(false);
    expect(
      isMemberEligibleForAssignment({ type: 'member', member_id: 3 }, { id: 3, role: 'child' })
    ).toBe(true);
    expect(
      isMemberEligibleForAssignment({ type: 'member', member_id: 3 }, { id: 4, role: 'child' })
    ).toBe(false);
    expect(
      isMemberEligibleForAssignment({ type: 'each', member_ids: [3, 4] }, { id: 4, role: 'child' })
    ).toBe(true);
  });

  it('alternate does not advance or duplicate while open/pending_approval exists', () => {
    const assignment = { type: 'alternate', member_ids: [3, 4] };
    expect(
      resolveAssignees(assignment, { rotationIndex: 0, hasOpenAlternateOccurrence: false })
    ).toEqual([3]);
    expect(
      resolveAssignees(assignment, { rotationIndex: 0, hasOpenAlternateOccurrence: true })
    ).toEqual([]);

    const nextIdx = nextRotationIndex(0, 2);
    expect(nextIdx).toBe(1);
    expect(
      resolveAssignees(assignment, { rotationIndex: nextIdx, hasOpenAlternateOccurrence: false })
    ).toEqual([4]);
    expect(prevRotationIndex(0, 2)).toBe(1);
  });

  it('rotate_weekly uses week_index + week_offset + rota_offset and supports swap', () => {
    const assignment = { type: 'rotate_weekly', member_ids: [3, 4], week_offset: 0 };
    expect(resolveAssignees(assignment, { weekIndex: 0, rotaOffset: 0 })).toEqual([3]);
    expect(resolveAssignees(assignment, { weekIndex: 1, rotaOffset: 0 })).toEqual([4]);
    // Swap weekly rota: rotaOffset += 1 flips week 0 from 3 to 4
    expect(resolveAssignees(assignment, { weekIndex: 0, rotaOffset: 1 })).toEqual([4]);
  });

  describe('resolvePreviewAssignees', () => {
    const weeklyWindows = [
      { periodKey: '2026-12-14', dateStr: '2026-12-14', weekIndex: 0 },
      { periodKey: '2026-12-21', dateStr: '2026-12-21', weekIndex: 1 },
      { periodKey: '2026-12-28', dateStr: '2026-12-28', weekIndex: 2 },
    ];

    it('resolves member, each, and any_child across preview windows', () => {
      expect(resolvePreviewAssignees({ type: 'member', member_id: 3 }, weeklyWindows)).toEqual([
        [3],
        [3],
        [3],
      ]);
      expect(
        resolvePreviewAssignees({ type: 'each', member_ids: [3, 4, 3] }, weeklyWindows)
      ).toEqual([
        [3, 4],
        [3, 4],
        [3, 4],
      ]);
      expect(resolvePreviewAssignees({ type: 'any_child' }, weeklyWindows)).toEqual([[], [], []]);
    });

    it('resolves rotate_weekly respecting weekIndex, week_offset, and rotaOffset', () => {
      const assignment = { type: 'rotate_weekly', member_ids: [3, 4], week_offset: 1 };
      expect(resolvePreviewAssignees(assignment, weeklyWindows, { rotaOffset: 0 })).toEqual([
        [4],
        [3],
        [4],
      ]);
      expect(resolvePreviewAssignees(assignment, weeklyWindows, { rotaOffset: 1 })).toEqual([
        [3],
        [4],
        [3],
      ]);
    });

    it('resolves alternate from a fresh rotationIndex', () => {
      const assignment = { type: 'alternate', member_ids: [3, 4] };
      expect(resolvePreviewAssignees(assignment, weeklyWindows, { rotationIndex: 0 })).toEqual([
        [3],
        [4],
        [3],
      ]);
    });

    it('keeps open alternate occurrence and advances projected next turns', () => {
      const assignment = { type: 'alternate', member_ids: [3, 4] };
      const existingByPeriodKey = new Map([['2026-12-14', { member_id: 3, status: 'open' }]]);
      expect(
        resolvePreviewAssignees(assignment, weeklyWindows, {
          rotationIndex: 0,
          existingByPeriodKey,
        })
      ).toEqual([[3], [4], [3]]);
    });

    it('keeps done alternate occurrence without skipping a turn when rotationIndex already advanced', () => {
      const assignment = { type: 'alternate', member_ids: [3, 4] };
      const existingByPeriodKey = new Map([['2026-12-14', { member_id: 3, status: 'done' }]]);
      expect(
        resolvePreviewAssignees(assignment, weeklyWindows, {
          rotationIndex: 1,
          existingByPeriodKey,
        })
      ).toEqual([[3], [4], [3]]);
    });

    it('advances alternate turn offset when hasPriorOpenAlternate is true', () => {
      const assignment = { type: 'alternate', member_ids: [3, 4] };
      expect(
        resolvePreviewAssignees(assignment, weeklyWindows, {
          rotationIndex: 0,
          hasPriorOpenAlternate: true,
        })
      ).toEqual([[4], [3], [4]]);
    });

    it('skips past unscheduled daily alternate slots without shifting future turns, while keeping every_n_weeks Monday windows', () => {
      const assignment = { type: 'alternate', member_ids: [3, 4] };
      const mondayToWed = [
        { periodKey: '2026-12-14', dateStr: '2026-12-14', weekIndex: 0 },
        { periodKey: '2026-12-15', dateStr: '2026-12-15', weekIndex: 0 },
        { periodKey: '2026-12-16', dateStr: '2026-12-16', weekIndex: 0 },
      ];
      expect(
        resolvePreviewAssignees(assignment, mondayToWed, {
          scheduleType: 'daily',
          rotationIndex: 0,
          todayStr: '2026-12-16',
        })
      ).toEqual([[], [], [3]]);

      expect(
        resolvePreviewAssignees(assignment, [weeklyWindows[0], weeklyWindows[1]], {
          scheduleType: 'every_n_weeks',
          rotationIndex: 0,
          todayStr: '2026-12-16',
        })
      ).toEqual([[3], [4]]);
    });
  });

  describe('rotation picker helpers', () => {
    it('computeWeeklyWeekOffset round-trips with resolveAssignees across weekIndex and rotaOffset values', () => {
      const memberIds = [3, 4, 5];
      for (const weekIndex of [-2, 0, 1, 5]) {
        for (const rotaOffset of [-1, 0, 1, 2]) {
          for (const target of memberIds) {
            const weekOffset = computeWeeklyWeekOffset(memberIds, target, {
              weekIndex,
              rotaOffset,
            });
            expect(
              resolveAssignees(
                { type: 'rotate_weekly', member_ids: memberIds, week_offset: weekOffset },
                { weekIndex, rotaOffset }
              )
            ).toEqual([target]);
          }
        }
      }
      expect(computeWeeklyWeekOffset([], 3, { weekIndex: 1, rotaOffset: 1 })).toBe(0);
      expect(computeWeeklyWeekOffset([3, 4], 99, { weekIndex: 1, rotaOffset: 1 })).toBe(0);
    });

    it('computeAlternateRotationIndex returns member index or 0 fallback', () => {
      expect(computeAlternateRotationIndex([3, 4, 5], 3)).toBe(0);
      expect(computeAlternateRotationIndex([3, 4, 5], 4)).toBe(1);
      expect(computeAlternateRotationIndex([3, 4, 5], 5)).toBe(2);
      expect(computeAlternateRotationIndex([3, 4], 99)).toBe(0);
      expect(computeAlternateRotationIndex([], 3)).toBe(0);
    });

    it('resolveCurrentTurnMemberId handles rotate_weekly, alternate, and non-turn types', () => {
      expect(
        resolveCurrentTurnMemberId(
          { type: 'rotate_weekly', member_ids: [3, 4], week_offset: 1 },
          { weekIndex: 0, rotaOffset: 0 }
        )
      ).toBe(4);
      expect(
        resolveCurrentTurnMemberId({ type: 'alternate', member_ids: [3, 4] }, { rotationIndex: 3 })
      ).toBe(4);
      expect(resolveCurrentTurnMemberId({ type: 'member', member_id: 3 })).toBeNull();
      expect(resolveCurrentTurnMemberId({ type: 'each', member_ids: [3, 4] })).toBeNull();
      expect(resolveCurrentTurnMemberId({ type: 'any_child' })).toBeNull();
    });
  });
});
