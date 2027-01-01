import { DateTime } from 'luxon';
import { getSetting, setSetting } from '../db/index.js';
import {
  nextRotationIndex,
  parseAssignment,
  prevRotationIndex,
  resolveAssignees,
} from '../domain/assignment.js';
import { shouldPauseChoreOnDate } from '../domain/holidays.js';
import {
  approveByParent,
  canUndoByMember,
  excuseByParent,
  markDoneByMember,
  rejectByParent,
} from '../domain/occurrences.js';
import { generateScheduleWindowsForWeek, parseSchedule } from '../domain/schedule.js';
import {
  computeTriggerLiveAt,
  parseTriggerDeadline,
  resolveTriggerDeadline,
} from '../domain/triggers.js';
import { getWeekIndex, getWeekKey } from '../domain/weeks.js';
import { logEvent } from './events.js';
import {
  notifyQcApproved,
  notifyQcRejected,
  notifyQcSubmitted,
  notifyStandardCompletion,
  notifyTriggerLive,
  notifyTriggerWarning,
} from './notifications.js';

/**
 * Generate idempotent occurrences for today through Sunday of the current week.
 * Respects active holidays and alternate non-duplication.
 *
 * @param {import('better-sqlite3').Database} db
 * @param {ReturnType<import('../clock.js').createClock>} clock
 */
export function generateOccurrencesForCurrentWeek(db, clock) {
  const nowDt = clock.now();
  const todayStr = nowDt.toISODate();
  const weekMondayStr = getWeekKey(nowDt, clock.tz);
  const anchorMondayStr = getSetting(db, 'rota_anchor_monday', weekMondayStr);
  const rotaOffset = Number(getSetting(db, 'rota_offset', '0')) || 0;
  const weekIndex = getWeekIndex(nowDt, anchorMondayStr, clock.tz);

  const holidays = db.prepare('SELECT * FROM holidays').all();
  const chores = db
    .prepare('SELECT * FROM chores WHERE active = 1 ORDER BY sort_order ASC, id ASC')
    .all();

  const insertOcc = db.prepare(
    `INSERT INTO occurrences (
       chore_id, member_id, period_key, trigger_run_id,
       title, icon, overdue_impacts_json, overdue_ha_action, requires_approval,
       appears_at, due_at, status
     ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 'open')
     ON CONFLICT(chore_id, member_id, period_key) DO NOTHING`
  );

  const checkOpenAlt = db.prepare(
    `SELECT 1 FROM occurrences
     WHERE chore_id = ? AND status IN ('open', 'pending_approval')
     LIMIT 1`
  );

  let insertedCount = 0;

  const tx = db.transaction(() => {
    for (const chore of chores) {
      let schedule;
      let assignment;
      try {
        schedule = parseSchedule(chore.schedule_json);
        assignment = parseAssignment(chore.assignment_json);
      } catch {
        continue;
      }
      if (
        schedule.type === 'trigger' ||
        schedule.type === 'bonus' ||
        Number(chore.is_bonus) === 1
      ) {
        continue;
      }

      const windows = generateScheduleWindowsForWeek(
        schedule,
        weekMondayStr,
        anchorMondayStr,
        todayStr,
        clock.tz
      );

      for (const win of windows) {
        if (
          shouldPauseChoreOnDate({ ...chore, schedule_type: schedule.type }, win.dateStr, holidays)
        ) {
          continue;
        }

        const hasOpenAlt =
          assignment.type === 'alternate' ? Boolean(checkOpenAlt.get(chore.id)) : false;

        const memberIds = resolveAssignees(assignment, {
          weekIndex,
          rotaOffset,
          rotationIndex: chore.rotation_index,
          hasOpenAlternateOccurrence: hasOpenAlt,
        });

        for (const memberId of memberIds) {
          const info = insertOcc.run(
            chore.id,
            memberId,
            win.periodKey,
            chore.title,
            chore.icon,
            chore.overdue_impacts_json,
            chore.overdue_ha_action,
            chore.requires_approval,
            win.appearsAt,
            win.dueAt
          );
          if (info.changes > 0) insertedCount += 1;
        }
      }
    }
  });

  tx();
  return insertedCount;
}

/**
 * Cancel open non-trigger occurrences that fall under an active chore_pause or
 * pause_on_school_holiday school_holiday.
 *
 * @param {import('better-sqlite3').Database} db
 * @param {ReturnType<import('../clock.js').createClock>} clock
 */
export function applyHolidaysToOpenOccurrences(db, clock) {
  const nowDt = clock.now();
  const todayStr = nowDt.toISODate();
  const holidays = db.prepare('SELECT * FROM holidays').all();
  if (holidays.length === 0) return 0;

  const openOccs = db
    .prepare(
      `SELECT o.id, o.appears_at, c.pause_on_holiday, c.pause_on_school_holiday, c.schedule_json
       FROM occurrences o
       JOIN chores c ON c.id = o.chore_id
       WHERE o.status = 'open' AND o.trigger_run_id IS NULL AND o.is_bonus = 0`
    )
    .all();

  const cancelStmt = db.prepare(
    "UPDATE occurrences SET status = 'cancelled', cancel_reason = 'holiday' WHERE id = ?"
  );

  let cancelled = 0;
  const tx = db.transaction(() => {
    for (const occ of openOccs) {
      let scheduleType = 'daily';
      try {
        scheduleType = parseSchedule(occ.schedule_json).type;
      } catch {
        scheduleType = 'daily';
      }
      const occDateStr = DateTime.fromISO(occ.appears_at, { zone: clock.tz }).toISODate();
      // Only cancel occurrences for today or future dates if paused
      const checkDate = occDateStr < todayStr ? todayStr : occDateStr;
      if (shouldPauseChoreOnDate({ ...occ, schedule_type: scheduleType }, checkDate, holidays)) {
        // Only cancel if holiday is active on occDateStr itself
        if (shouldPauseChoreOnDate({ ...occ, schedule_type: scheduleType }, occDateStr, holidays)) {
          cancelStmt.run(occ.id);
          cancelled += 1;
        }
      }
    }
  });
  tx();
  return cancelled;
}

/**
 * Delete future, not-yet-appeared occurrences when a chore is deactivated.
 * Leave history alone.
 */
export function deactivateChoreFutureOccurrences(db, clock, choreId) {
  const nowIso = clock.nowIso();
  return db
    .prepare("DELETE FROM occurrences WHERE chore_id = ? AND status = 'open' AND appears_at > ?")
    .run(choreId, nowIso).changes;
}

/**
 * Reassign a chore's open occurrences to `newMemberId`, skipping rows where the target
 * member already has an occurrence for the same period_key (unique constraint).
 * Must be called inside an existing transaction if atomicity with caller updates is required.
 *
 * @param {import('better-sqlite3').Database} db
 * @param {ReturnType<import('../clock.js').createClock>} clock
 * @param {number} choreId
 * @param {number} newMemberId
 * @param {{ scope?: 'current_week' | 'all' }} [options]
 * @returns {number}
 */
export function reassignChoreOpenOccurrences(
  db,
  clock,
  choreId,
  newMemberId,
  { scope = 'current_week' } = {}
) {
  let openOccs;
  if (scope === 'all') {
    openOccs = db
      .prepare(
        `SELECT id, member_id, period_key
         FROM occurrences
         WHERE chore_id = ? AND status = 'open'`
      )
      .all(choreId);
  } else {
    const weekMondayStr = getWeekKey(clock.now(), clock.tz);
    const weekStartIso = DateTime.fromISO(weekMondayStr, { zone: clock.tz })
      .startOf('week')
      .toUTC()
      .toISO();
    const weekEndIso = DateTime.fromISO(weekMondayStr, { zone: clock.tz })
      .endOf('week')
      .toUTC()
      .toISO();
    openOccs = db
      .prepare(
        `SELECT id, member_id, period_key
         FROM occurrences
         WHERE chore_id = ? AND status = 'open'
           AND appears_at >= ? AND appears_at <= ?`
      )
      .all(choreId, weekStartIso, weekEndIso);
  }

  const findConflict = db.prepare(
    'SELECT id FROM occurrences WHERE chore_id = ? AND member_id = ? AND period_key = ?'
  );
  const updateMember = db.prepare('UPDATE occurrences SET member_id = ? WHERE id = ?');

  let reassigned = 0;
  for (const occ of openOccs) {
    if (occ.member_id === newMemberId) continue;
    if (findConflict.get(choreId, newMemberId, occ.period_key)) continue;
    updateMember.run(newMemberId, occ.id);
    reassigned += 1;
  }
  return reassigned;
}

/**
 * Swap weekly rota: increment rota_offset by 1, reassign this week's open rotate_weekly
 * occurrences, and recompute locks.
 */
export async function swapWeeklyRota(db, clock, { actor, lockSyncFn = null } = {}) {
  const nowDt = clock.now();
  const weekMondayStr = getWeekKey(nowDt, clock.tz);
  const anchorMondayStr = getSetting(db, 'rota_anchor_monday', weekMondayStr);
  const weekIndex = getWeekIndex(nowDt, anchorMondayStr, clock.tz);
  const currentOffset = Number(getSetting(db, 'rota_offset', '0')) || 0;
  const newOffset = currentOffset + 1;

  const weekStartIso = DateTime.fromISO(weekMondayStr, { zone: clock.tz })
    .startOf('week')
    .toUTC()
    .toISO();
  const weekEndIso = DateTime.fromISO(weekMondayStr, { zone: clock.tz })
    .endOf('week')
    .toUTC()
    .toISO();

  const affectedMemberIds = new Set();

  const tx = db.transaction(() => {
    setSetting(db, 'rota_offset', String(newOffset));

    const openOccs = db
      .prepare(
        `SELECT o.id, o.chore_id, o.member_id, o.period_key, c.assignment_json
         FROM occurrences o
         JOIN chores c ON c.id = o.chore_id
         WHERE o.status = 'open'
           AND o.appears_at >= ?
           AND o.appears_at <= ?`
      )
      .all(weekStartIso, weekEndIso);

    const updateMember = db.prepare('UPDATE occurrences SET member_id = ? WHERE id = ?');

    for (const occ of openOccs) {
      let assignment;
      try {
        assignment = parseAssignment(occ.assignment_json);
      } catch {
        continue;
      }
      if (assignment.type !== 'rotate_weekly') continue;
      const [newMemberId] = resolveAssignees(assignment, {
        weekIndex,
        rotaOffset: newOffset,
      });
      if (newMemberId && newMemberId !== occ.member_id) {
        affectedMemberIds.add(occ.member_id);
        affectedMemberIds.add(newMemberId);
        // Check if target member already has an occurrence for this period_key (unique constraint)
        const existing = db
          .prepare(
            'SELECT id FROM occurrences WHERE chore_id = ? AND member_id = ? AND period_key = ?'
          )
          .get(occ.chore_id, newMemberId, occ.period_key);
        if (!existing) {
          updateMember.run(newMemberId, occ.id);
        }
      }
    }

    logEvent(db, clock, {
      actor,
      type: 'rota_swapped',
      data: { oldOffset: currentOffset, newOffset },
    });
  });

  tx();

  if (lockSyncFn) {
    await lockSyncFn();
  }

  return { oldOffset: currentOffset, newOffset };
}

/**
 * Advance alternate rotation_index if the chore uses `alternate` assignment.
 */
function advanceAlternateIfNeeded(db, choreId) {
  const chore = db
    .prepare('SELECT id, assignment_json, rotation_index FROM chores WHERE id = ?')
    .get(choreId);
  if (!chore) return;
  try {
    const assignment = parseAssignment(chore.assignment_json);
    if (assignment.type === 'alternate') {
      const nextIdx = nextRotationIndex(chore.rotation_index, assignment.member_ids.length);
      db.prepare('UPDATE chores SET rotation_index = ? WHERE id = ?').run(nextIdx, chore.id);
    }
  } catch {
    // ignore invalid assignment
  }
}

/**
 * Mark an occurrence done by its assigned member (or parent).
 * Handles standard vs quality-control (requires_approval), alternate advancement,
 * parent notifications, and immediate lock recompute.
 */
export async function completeOccurrence(
  db,
  clock,
  { occurrenceId, actorMember, via = 'app', pushService = null, lockSyncFn = null }
) {
  const occ = db.prepare('SELECT * FROM occurrences WHERE id = ?').get(occurrenceId);
  if (!occ) {
    return { ok: false, statusCode: 404, error: 'Occurrence not found' };
  }
  if (actorMember.role !== 'parent' && occ.member_id !== actorMember.id) {
    // Prevent enumeration/cross-member tampering: 404 as specified in Section 9
    return { ok: false, statusCode: 404, error: 'Occurrence not found' };
  }
  if (occ.status !== 'open') {
    return { ok: false, statusCode: 409, error: 'Occurrence is not open' };
  }

  const nowIso = clock.nowIso();
  const patch = markDoneByMember(occ, nowIso, via);

  const tx = db.transaction(() => {
    if (patch.status === 'pending_approval') {
      db.prepare(
        `UPDATE occurrences
         SET status = 'pending_approval',
             submitted_at = ?,
             submitted_via = ?,
             rejected_at = NULL,
             rejection_reason = NULL
         WHERE id = ?`
      ).run(patch.submitted_at, patch.submitted_via, occ.id);
      logEvent(db, clock, {
        actor: actorMember.username,
        type: 'occurrence_submitted',
        memberId: occ.member_id,
        occurrenceId: occ.id,
        data: { via },
      });
    } else {
      db.prepare(
        `UPDATE occurrences
         SET status = 'done', done_at = ?, done_via = ?
         WHERE id = ?`
      ).run(patch.done_at, patch.done_via, occ.id);
      if (occ.bonus_offer_id) {
        db.prepare(
          "UPDATE bonus_offers SET status = 'completed' WHERE id = ? AND status = 'claimed'"
        ).run(occ.bonus_offer_id);
      }
      advanceAlternateIfNeeded(db, occ.chore_id);
      logEvent(db, clock, {
        actor: actorMember.username,
        type: 'occurrence_done',
        memberId: occ.member_id,
        occurrenceId: occ.id,
        data: { via },
      });
    }
  });
  tx();

  const updated = db.prepare('SELECT * FROM occurrences WHERE id = ?').get(occ.id);
  const assignee = db.prepare('SELECT * FROM members WHERE id = ?').get(occ.member_id);

  if (pushService && assignee) {
    if (updated.status === 'pending_approval') {
      await notifyQcSubmitted(pushService, assignee, updated);
    } else {
      await notifyStandardCompletion(pushService, assignee, updated);
    }
  }

  if (lockSyncFn) {
    await lockSyncFn([occ.member_id]);
  }

  return { ok: true, occurrence: updated };
}

/**
 * Undo a standard chore completion within 10 minutes.
 */
export async function undoOccurrence(db, clock, { occurrenceId, actorMember, lockSyncFn = null }) {
  const occ = db.prepare('SELECT * FROM occurrences WHERE id = ?').get(occurrenceId);
  if (!occ) {
    return { ok: false, statusCode: 404, error: 'Occurrence not found' };
  }
  if (actorMember.role !== 'parent' && occ.member_id !== actorMember.id) {
    return { ok: false, statusCode: 404, error: 'Occurrence not found' };
  }

  const chore = db.prepare('SELECT * FROM chores WHERE id = ?').get(occ.chore_id);
  let isAlternate = false;
  let memberCount = 0;
  if (chore) {
    try {
      const assignment = parseAssignment(chore.assignment_json);
      if (assignment.type === 'alternate') {
        isAlternate = true;
        memberCount = assignment.member_ids.length;
      }
    } catch {
      // ignore
    }
  }

  const hasNextAlternateOccurrence = isAlternate
    ? Boolean(
        db
          .prepare('SELECT 1 FROM occurrences WHERE chore_id = ? AND id > ? LIMIT 1')
          .get(occ.chore_id, occ.id)
      )
    : false;

  const check = canUndoByMember(occ, clock.nowMillis(), {
    isAlternate,
    hasNextAlternateOccurrence,
  });

  if (!check.allowed) {
    return { ok: false, statusCode: 409, error: `Cannot undo (${check.reason})` };
  }

  const tx = db.transaction(() => {
    db.prepare(
      "UPDATE occurrences SET status = 'open', done_at = NULL, done_via = NULL WHERE id = ?"
    ).run(occ.id);

    if (occ.bonus_offer_id) {
      db.prepare(
        "UPDATE bonus_offers SET status = 'claimed' WHERE id = ? AND status = 'completed'"
      ).run(occ.bonus_offer_id);
    }

    if (isAlternate && chore) {
      const prevIdx = prevRotationIndex(chore.rotation_index, memberCount);
      db.prepare('UPDATE chores SET rotation_index = ? WHERE id = ?').run(prevIdx, chore.id);
    }

    logEvent(db, clock, {
      actor: actorMember.username,
      type: 'occurrence_undone',
      memberId: occ.member_id,
      occurrenceId: occ.id,
    });
  });
  tx();

  if (lockSyncFn) {
    await lockSyncFn([occ.member_id]);
  }

  return { ok: true, occurrence: db.prepare('SELECT * FROM occurrences WHERE id = ?').get(occ.id) };
}

/**
 * Parent approves a pending_approval (or open) occurrence, optionally awarding a 1-5 star rating.
 */
export async function approveOccurrence(
  db,
  clock,
  { occurrenceId, parentMember, rating = null, pushService = null, lockSyncFn = null }
) {
  if (parentMember.role !== 'parent') {
    return { ok: false, statusCode: 403, error: 'Parent role required' };
  }
  const occ = db.prepare('SELECT * FROM occurrences WHERE id = ?').get(occurrenceId);
  if (!occ) {
    return { ok: false, statusCode: 404, error: 'Occurrence not found' };
  }
  if (occ.status !== 'pending_approval' && occ.status !== 'open') {
    return { ok: false, statusCode: 409, error: 'Occurrence cannot be approved in current state' };
  }

  let patch;
  try {
    patch = approveByParent(occ, parentMember.id, clock.nowIso(), rating);
  } catch (err) {
    return { ok: false, statusCode: 400, error: err.message };
  }
  const tx = db.transaction(() => {
    if (patch.rating !== undefined) {
      db.prepare(
        `UPDATE occurrences
         SET status = 'done', done_at = ?, done_via = ?, approved_by = ?, approved_at = ?,
             rating = ?, rated_by = ?, rated_at = ?
         WHERE id = ?`
      ).run(
        patch.done_at,
        patch.done_via,
        patch.approved_by,
        patch.approved_at,
        patch.rating,
        patch.rated_by,
        patch.rated_at,
        occ.id
      );
    } else {
      db.prepare(
        `UPDATE occurrences
         SET status = 'done', done_at = ?, done_via = ?, approved_by = ?, approved_at = ?
         WHERE id = ?`
      ).run(patch.done_at, patch.done_via, patch.approved_by, patch.approved_at, occ.id);
    }
    if (occ.bonus_offer_id) {
      db.prepare(
        "UPDATE bonus_offers SET status = 'completed' WHERE id = ? AND status = 'claimed'"
      ).run(occ.bonus_offer_id);
    }
    advanceAlternateIfNeeded(db, occ.chore_id);
    logEvent(db, clock, {
      actor: parentMember.username,
      type: 'occurrence_approved',
      memberId: occ.member_id,
      occurrenceId: occ.id,
      data: patch.rating !== undefined ? { rating: patch.rating } : {},
    });
  });
  tx();

  const updated = db.prepare('SELECT * FROM occurrences WHERE id = ?').get(occ.id);
  if (pushService) {
    await notifyQcApproved(pushService, occ.member_id, updated);
  }
  if (lockSyncFn) {
    await lockSyncFn([occ.member_id]);
  }

  return { ok: true, occurrence: updated };
}

/**
 * Parent rejects a pending_approval occurrence with an optional reason.
 */
export async function rejectOccurrence(
  db,
  clock,
  { occurrenceId, parentMember, reason = null, pushService = null, lockSyncFn = null }
) {
  if (parentMember.role !== 'parent') {
    return { ok: false, statusCode: 403, error: 'Parent role required' };
  }
  const occ = db.prepare('SELECT * FROM occurrences WHERE id = ?').get(occurrenceId);
  if (!occ) {
    return { ok: false, statusCode: 404, error: 'Occurrence not found' };
  }
  if (occ.status !== 'pending_approval') {
    return { ok: false, statusCode: 409, error: 'Occurrence is not pending approval' };
  }

  const patch = rejectByParent(occ, clock.nowIso(), reason);
  db.prepare(
    `UPDATE occurrences
     SET status = 'open', rejected_at = ?, rejection_reason = ?
     WHERE id = ?`
  ).run(patch.rejected_at, patch.rejection_reason, occ.id);

  logEvent(db, clock, {
    actor: parentMember.username,
    type: 'occurrence_rejected',
    memberId: occ.member_id,
    occurrenceId: occ.id,
    data: { reason: patch.rejection_reason },
  });

  const updated = db.prepare('SELECT * FROM occurrences WHERE id = ?').get(occ.id);
  if (pushService) {
    await notifyQcRejected(pushService, occ.member_id, updated, patch.rejection_reason);
  }
  if (lockSyncFn) {
    await lockSyncFn([occ.member_id]);
  }

  return { ok: true, occurrence: updated };
}

/**
 * Parent excuses an occurrence (advances alternate, does not lock).
 */
export async function excuseOccurrence(
  db,
  clock,
  { occurrenceId, parentMember, lockSyncFn = null }
) {
  if (parentMember.role !== 'parent') {
    return { ok: false, statusCode: 403, error: 'Parent role required' };
  }
  const occ = db.prepare('SELECT * FROM occurrences WHERE id = ?').get(occurrenceId);
  if (!occ) {
    return { ok: false, statusCode: 404, error: 'Occurrence not found' };
  }
  if (occ.status !== 'open' && occ.status !== 'pending_approval') {
    return { ok: false, statusCode: 409, error: 'Occurrence cannot be excused' };
  }

  excuseByParent(occ);
  const tx = db.transaction(() => {
    db.prepare("UPDATE occurrences SET status = 'excused' WHERE id = ?").run(occ.id);
    advanceAlternateIfNeeded(db, occ.chore_id);
    logEvent(db, clock, {
      actor: parentMember.username,
      type: 'occurrence_excused',
      memberId: occ.member_id,
      occurrenceId: occ.id,
    });
  });
  tx();

  if (lockSyncFn) {
    await lockSyncFn([occ.member_id]);
  }

  return { ok: true };
}

/**
 * Parent reassigns an open occurrence to another member.
 */
export async function reassignOccurrence(
  db,
  clock,
  { occurrenceId, newMemberId, parentMember, lockSyncFn = null }
) {
  if (parentMember.role !== 'parent') {
    return { ok: false, statusCode: 403, error: 'Parent role required' };
  }
  const occ = db.prepare('SELECT * FROM occurrences WHERE id = ?').get(occurrenceId);
  if (!occ) {
    return { ok: false, statusCode: 404, error: 'Occurrence not found' };
  }
  if (occ.status !== 'open' && occ.status !== 'pending_approval') {
    return { ok: false, statusCode: 409, error: 'Occurrence cannot be reassigned' };
  }
  const targetMember = db.prepare('SELECT id FROM members WHERE id = ?').get(newMemberId);
  if (!targetMember) {
    return { ok: false, statusCode: 404, error: 'Member not found' };
  }
  const oldMemberId = occ.member_id;
  if (oldMemberId === newMemberId) return { ok: true, occurrence: occ };

  const conflict = db
    .prepare(
      'SELECT id FROM occurrences WHERE chore_id = ? AND member_id = ? AND period_key = ? AND id != ?'
    )
    .get(occ.chore_id, newMemberId, occ.period_key, occ.id);
  if (conflict) {
    return { ok: false, statusCode: 409, error: 'Target member already has this occurrence' };
  }

  const tx = db.transaction(() => {
    db.prepare('UPDATE occurrences SET member_id = ? WHERE id = ?').run(newMemberId, occ.id);
    logEvent(db, clock, {
      actor: parentMember.username,
      type: 'occurrence_reassigned',
      memberId: newMemberId,
      occurrenceId: occ.id,
      data: { oldMemberId, newMemberId },
    });
  });
  tx();

  if (lockSyncFn) {
    await lockSyncFn([oldMemberId, newMemberId]);
  }

  return { ok: true, occurrence: db.prepare('SELECT * FROM occurrences WHERE id = ?').get(occ.id) };
}

/**
 * Resolve which member IDs are targeted by a trigger's items right now.
 */
function resolveTriggerTargets(db, clock, triggerId) {
  const nowDt = clock.now();
  const weekMondayStr = getWeekKey(nowDt, clock.tz);
  const anchorMondayStr = getSetting(db, 'rota_anchor_monday', weekMondayStr);
  const rotaOffset = Number(getSetting(db, 'rota_offset', '0')) || 0;
  const weekIndex = getWeekIndex(nowDt, anchorMondayStr, clock.tz);

  const items = db
    .prepare(
      `SELECT c.* FROM trigger_items ti
       JOIN chores c ON c.id = ti.chore_id
       WHERE ti.trigger_id = ? AND c.active = 1
       ORDER BY ti.sort_order ASC, c.id ASC`
    )
    .all(triggerId);

  const checkOpenAlt = db.prepare(
    "SELECT 1 FROM occurrences WHERE chore_id = ? AND status IN ('open', 'pending_approval') LIMIT 1"
  );

  const assignments = [];
  const allMemberIds = new Set();

  for (const chore of items) {
    let assignment;
    try {
      assignment = parseAssignment(chore.assignment_json);
    } catch {
      continue;
    }
    const hasOpenAlt =
      assignment.type === 'alternate' ? Boolean(checkOpenAlt.get(chore.id)) : false;
    const memberIds = resolveAssignees(assignment, {
      weekIndex,
      rotaOffset,
      rotationIndex: chore.rotation_index,
      hasOpenAlternateOccurrence: hasOpenAlt,
    });
    for (const id of memberIds) allMemberIds.add(id);
    assignments.push({ chore, memberIds });
  }

  return { assignments, allMemberIds: [...allMemberIds] };
}

/**
 * Fire a trigger by slug. If a pending run exists, restarts its countdown (cancels old pending).
 * If warning_minutes == 0, promotes immediately to live.
 */
export async function fireTrigger(
  db,
  clock,
  {
    slug,
    firedBy,
    warningMinutesOverride = null,
    deadlineOverride = null,
    pushService = null,
    lockSyncFn = null,
  }
) {
  const trigger = db.prepare('SELECT * FROM triggers WHERE slug = ? AND active = 1').get(slug);
  if (!trigger) {
    return { ok: false, statusCode: 404, error: 'Trigger not found' };
  }

  const warningMinutes =
    warningMinutesOverride != null
      ? Math.max(0, Number(warningMinutesOverride) || 0)
      : trigger.warning_minutes;
  const deadline = deadlineOverride
    ? parseTriggerDeadline(deadlineOverride)
    : parseTriggerDeadline(trigger.deadline_json);

  const firedAtDt = clock.now();
  const firedAtIso = firedAtDt.toUTC().toISO();
  const liveAtDt = computeTriggerLiveAt(firedAtDt, warningMinutes, clock.tz);
  const liveAtIso = liveAtDt.toUTC().toISO();

  let runId;
  const tx = db.transaction(() => {
    // Firing while a run is pending restarts the countdown
    db.prepare(
      "UPDATE trigger_runs SET status = 'cancelled' WHERE trigger_id = ? AND status = 'pending'"
    ).run(trigger.id);

    const info = db
      .prepare(
        `INSERT INTO trigger_runs (trigger_id, fired_by, fired_at, live_at, deadline_json, status)
         VALUES (?, ?, ?, ?, ?, 'pending')`
      )
      .run(trigger.id, String(firedBy), firedAtIso, liveAtIso, JSON.stringify(deadline));

    runId = Number(info.lastInsertRowid);
    logEvent(db, clock, {
      actor: String(firedBy),
      type: 'trigger_fired',
      data: { slug, runId, warningMinutes, deadline },
    });
  });
  tx();

  if (warningMinutes > 0 && pushService) {
    const { allMemberIds } = resolveTriggerTargets(db, clock, trigger.id);
    if (allMemberIds.length > 0) {
      await notifyTriggerWarning(pushService, allMemberIds, {
        ...trigger,
        warning_minutes: warningMinutes,
      });
    }
  }

  if (warningMinutes === 0) {
    await promotePendingTriggerRuns(db, clock, { pushService, lockSyncFn });
  }

  const run = db.prepare('SELECT * FROM trigger_runs WHERE id = ?').get(runId);
  return { ok: true, trigger, run };
}

/**
 * Promote pending trigger_runs whose live_at <= now: create occurrences and set status = 'live'.
 */
export async function promotePendingTriggerRuns(
  db,
  clock,
  { pushService = null, lockSyncFn = null } = {}
) {
  const nowIso = clock.nowIso();
  const pendingRuns = db
    .prepare(
      `SELECT tr.*, t.slug, t.name, t.icon
       FROM trigger_runs tr
       JOIN triggers t ON t.id = tr.trigger_id
       WHERE tr.status = 'pending' AND tr.live_at <= ?
       ORDER BY tr.live_at ASC`
    )
    .all(nowIso);

  if (pendingRuns.length === 0) return 0;

  const insertOcc = db.prepare(
    `INSERT INTO occurrences (
       chore_id, member_id, period_key, trigger_run_id,
       title, icon, overdue_impacts_json, overdue_ha_action, requires_approval,
       appears_at, due_at, status, notified_appear_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)
     ON CONFLICT(chore_id, member_id, period_key) DO NOTHING`
  );

  const affectedMembers = new Set();
  const liveNotifications = [];

  for (const run of pendingRuns) {
    const { assignments } = resolveTriggerTargets(db, clock, run.trigger_id);
    const liveAtDt = DateTime.fromISO(run.live_at, { zone: clock.tz });
    const dueAtDt = resolveTriggerDeadline(liveAtDt, run.deadline_json, clock.tz);
    const appearsAtIso = liveAtDt.toUTC().toISO();
    const dueAtIso = dueAtDt.toUTC().toISO();
    const periodKey = `trigger_run:${run.id}`;

    const createdByMember = new Map();

    const tx = db.transaction(() => {
      for (const { chore, memberIds } of assignments) {
        for (const memberId of memberIds) {
          const info = insertOcc.run(
            chore.id,
            memberId,
            periodKey,
            run.id,
            chore.title,
            chore.icon,
            chore.overdue_impacts_json,
            chore.overdue_ha_action,
            chore.requires_approval,
            appearsAtIso,
            dueAtIso,
            nowIso
          );
          if (info.changes > 0) {
            affectedMembers.add(memberId);
            if (!createdByMember.has(memberId)) createdByMember.set(memberId, []);
            createdByMember.get(memberId).push({
              id: Number(info.lastInsertRowid),
              title: chore.title,
            });
          }
        }
      }

      db.prepare("UPDATE trigger_runs SET status = 'live' WHERE id = ?").run(run.id);
      logEvent(db, clock, {
        actor: 'system',
        type: 'trigger_live',
        data: { runId: run.id, slug: run.slug },
      });
    });
    tx();

    if (pushService) {
      for (const [memberId, occs] of createdByMember.entries()) {
        liveNotifications.push({ memberId, run, occs });
      }
    }
  }

  if (pushService) {
    for (const item of liveNotifications) {
      await notifyTriggerLive(pushService, item.memberId, item.run, item.occs);
    }
  }

  if (lockSyncFn && affectedMembers.size > 0) {
    await lockSyncFn([...affectedMembers]);
  }

  return pendingRuns.length;
}

/**
 * Cancel a pending trigger run (e.g. by slug or run id).
 */
export function cancelPendingTriggerRun(
  db,
  clock,
  { runId = null, slug = null, actor = 'system' }
) {
  let run;
  if (runId) {
    run = db.prepare("SELECT * FROM trigger_runs WHERE id = ? AND status = 'pending'").get(runId);
  } else if (slug) {
    run = db
      .prepare(
        `SELECT tr.* FROM trigger_runs tr
         JOIN triggers t ON t.id = tr.trigger_id
         WHERE t.slug = ? AND tr.status = 'pending'
         ORDER BY tr.id DESC LIMIT 1`
      )
      .get(slug);
  }
  if (!run) return { ok: false, statusCode: 404, error: 'No pending trigger run found' };

  db.prepare("UPDATE trigger_runs SET status = 'cancelled' WHERE id = ?").run(run.id);
  logEvent(db, clock, {
    actor,
    type: 'trigger_cancelled',
    data: { runId: run.id },
  });
  return { ok: true, runId: run.id };
}

/**
 * End a live trigger run early: cancels its open occurrences and recomputes locks.
 */
export async function endLiveTriggerRun(db, clock, { runId, actor = 'system', lockSyncFn = null }) {
  const run = db.prepare("SELECT * FROM trigger_runs WHERE id = ? AND status = 'live'").get(runId);
  if (!run) return { ok: false, statusCode: 404, error: 'No live trigger run found' };

  const affected = db
    .prepare(
      "SELECT DISTINCT member_id FROM occurrences WHERE trigger_run_id = ? AND status = 'open'"
    )
    .all(run.id)
    .map((r) => r.member_id);

  const tx = db.transaction(() => {
    db.prepare(
      "UPDATE occurrences SET status = 'cancelled', cancel_reason = 'trigger_ended' WHERE trigger_run_id = ? AND status = 'open'"
    ).run(run.id);
    db.prepare("UPDATE trigger_runs SET status = 'ended' WHERE id = ?").run(run.id);
    logEvent(db, clock, {
      actor,
      type: 'trigger_ended',
      data: { runId: run.id },
    });
  });
  tx();

  if (lockSyncFn && affected.length > 0) {
    await lockSyncFn(affected);
  }

  return { ok: true, runId: run.id };
}
