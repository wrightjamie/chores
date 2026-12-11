import { describe, it, expect } from 'vitest';
import {
  resolveAssignees,
  nextRotationIndex,
  prevRotationIndex,
} from '../../src/domain/assignment.js';

describe('assignment domain', () => {
  it('resolves member and each assignments', () => {
    expect(resolveAssignees({ type: 'member', member_id: 3 })).toEqual([3]);
    expect(resolveAssignees({ type: 'each', member_ids: [3, 4, 3] })).toEqual([3, 4]);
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
});
