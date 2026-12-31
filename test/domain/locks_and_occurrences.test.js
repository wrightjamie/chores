import { describe, it, expect } from 'vitest';
import { computeMemberLockState } from '../../src/domain/locks.js';
import {
  markDoneByMember,
  canUndoByMember,
  approveByParent,
  rateOccurrenceByParent,
  rejectByParent,
  excuseByParent,
} from '../../src/domain/occurrences.js';

describe('locks and occurrences domain', () => {
  const child = { id: 3, ha_key: 'son' };
  const parent = { id: 1, ha_key: null };
  const nowIso = '2026-12-14T08:00:00.000Z';

  it('locks only when ha_key is set and an overdue occurrence has ha_lock_devices impact', () => {
    const overdueNonLocking = {
      id: 1,
      member_id: 3,
      title: 'Casual todo',
      status: 'open',
      appears_at: '2026-12-14T06:00:00.000Z',
      due_at: '2026-12-14T07:00:00.000Z',
      overdue_impacts_json: JSON.stringify(['notify_assignee']),
      overdue_ha_action: null,
    };
    const state1 = computeMemberLockState({
      member: child,
      occurrences: [overdueNonLocking],
      nowIso,
    });
    expect(state1.locked).toBe(false);
    expect(state1.overdue).toBe(1);

    const overdueLocking = {
      ...overdueNonLocking,
      id: 2,
      title: 'Dishwasher',
      overdue_impacts_json: JSON.stringify(['ha_lock_devices', 'ha_webhook']),
      overdue_ha_action: 'flash_hall_light',
    };
    const state2 = computeMemberLockState({
      member: child,
      occurrences: [overdueLocking],
      nowIso,
    });
    expect(state2.locked).toBe(true);
    expect(state2.reason).toBe('Dishwasher');
    expect(state2.ha_actions).toEqual(['flash_hall_light']);

    // Parent without ha_key is never locked
    const parentState = computeMemberLockState({
      member: parent,
      occurrences: [overdueLocking],
      nowIso,
    });
    expect(parentState.locked).toBe(false);

    // Bonus chore never locks or counts as overdue/outstanding even if past due
    const bonusOverdue = {
      ...overdueLocking,
      id: 99,
      is_bonus: 1,
    };
    const bonusState = computeMemberLockState({
      member: child,
      occurrences: [bonusOverdue],
      nowIso,
    });
    expect(bonusState.locked).toBe(false);
    expect(bonusState.overdue).toBe(0);
    expect(bonusState.outstanding).toBe(0);
  });

  it('keeps pending_approval locked while overdue until parent approves', () => {
    const pendingOcc = {
      id: 10,
      member_id: 3,
      title: 'Tidy bedroom',
      status: 'pending_approval',
      appears_at: '2026-12-14T06:00:00.000Z',
      due_at: '2026-12-14T07:00:00.000Z',
      overdue_impacts_json: JSON.stringify(['ha_lock_devices']),
    };
    const state = computeMemberLockState({
      member: child,
      occurrences: [pendingOcc],
      nowIso,
    });
    expect(state.locked).toBe(true);
    expect(state.pending_approval).toBe(1);
  });

  it('respects force_unlock and force_lock overrides and expiry', () => {
    const overdueLocking = {
      id: 2,
      member_id: 3,
      title: 'Dishwasher',
      status: 'open',
      appears_at: '2026-12-14T06:00:00.000Z',
      due_at: '2026-12-14T07:00:00.000Z',
      overdue_impacts_json: JSON.stringify(['ha_lock_devices']),
    };

    expect(
      computeMemberLockState({
        member: child,
        occurrences: [overdueLocking],
        override: { mode: 'force_unlock', expires_at: '2026-12-14T10:00:00.000Z' },
        nowIso,
      }).locked
    ).toBe(false);

    // Expired override falls back to normal rule
    expect(
      computeMemberLockState({
        member: child,
        occurrences: [overdueLocking],
        override: { mode: 'force_unlock', expires_at: '2026-12-14T07:30:00.000Z' },
        nowIso,
      }).locked
    ).toBe(true);

    // force_lock locks even with no overdue chores
    expect(
      computeMemberLockState({
        member: child,
        occurrences: [],
        override: { mode: 'force_lock', expires_at: null },
        nowIso,
      }).locked
    ).toBe(true);
  });

  it('handles standard vs requires_approval transitions, ratings, and 10-minute undo', () => {
    const std = markDoneByMember({ status: 'open', requires_approval: 0 }, nowIso, 'app');
    expect(std.status).toBe('done');

    const doneMs = Date.parse(nowIso);
    expect(
      canUndoByMember({ status: 'done', requires_approval: 0, done_at: nowIso }, doneMs + 5 * 60000)
        .allowed
    ).toBe(true);
    expect(
      canUndoByMember(
        { status: 'done', requires_approval: 0, done_at: nowIso, rating: 4 },
        doneMs + 60000
      )
    ).toEqual({ allowed: false, reason: 'already_rated' });
    expect(
      canUndoByMember(
        { status: 'done', requires_approval: 0, done_at: nowIso },
        doneMs + 11 * 60000
      ).allowed
    ).toBe(false);
    expect(
      canUndoByMember({ status: 'done', requires_approval: 0, done_at: nowIso }, doneMs + 1000, {
        isAlternate: true,
        hasNextAlternateOccurrence: true,
      }).allowed
    ).toBe(false);

    const qc = markDoneByMember({ status: 'open', requires_approval: 1 }, nowIso, 'app');
    expect(qc.status).toBe('pending_approval');

    const approved = approveByParent({ status: 'pending_approval' }, 1, nowIso);
    expect(approved.status).toBe('done');
    expect(approved.approved_by).toBe(1);
    expect(approved.rating).toBeUndefined();

    const approvedRated = approveByParent({ status: 'pending_approval' }, 1, nowIso, 4);
    expect(approvedRated.rating).toBe(4);
    expect(approvedRated.rated_by).toBe(1);
    expect(() => approveByParent({ status: 'pending_approval' }, 1, nowIso, 9)).toThrow();

    const rated = rateOccurrenceByParent({ status: 'done' }, 1, 5, nowIso);
    expect(rated).toEqual({ rating: 5, rated_by: 1, rated_at: nowIso });
    expect(() => rateOccurrenceByParent({ status: 'open' }, 1, 5, nowIso)).toThrow();

    const rejected = rejectByParent({ status: 'pending_approval' }, nowIso, 'Still messy');
    expect(rejected.status).toBe('open');
    expect(rejected.rejection_reason).toBe('Still messy');

    expect(excuseByParent({ status: 'open' }).status).toBe('excused');
  });
});
