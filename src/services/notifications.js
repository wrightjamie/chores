import { DateTime } from 'luxon';
import { getJsonSetting } from '../db/index.js';
import { isNotificationHeld } from '../domain/holidays.js';
import { parseImpacts } from '../domain/locks.js';
import { parseSchedule } from '../domain/schedule.js';

/**
 * Load quiet_hours, school_hours, and holidays once for notification evaluation.
 */
function getSuppressionContext(db, clock) {
  const quietHours = getJsonSetting(db, 'quiet_hours', { start: '21:00', end: '06:30' });
  const schoolHours = getJsonSetting(db, 'school_hours', {
    days: [1, 2, 3, 4, 5],
    start: '08:30',
    end: '15:30',
  });
  const holidays = db.prepare('SELECT * FROM holidays').all();
  return {
    nowDt: clock.now(),
    nowIso: clock.nowIso(),
    quietHours,
    schoolHours,
    holidays,
    tz: clock.tz,
  };
}

/**
 * Format a due_at UTC ISO string as a friendly local time/day string in Europe/London.
 */
function formatDueShort(dueAtIso, tz = 'Europe/London') {
  const dt = DateTime.fromISO(dueAtIso, { zone: tz });
  const hourStr =
    dt.minute === 0 ? dt.toFormat('ha').toLowerCase() : dt.toFormat('h:mma').toLowerCase();
  return `${dt.toFormat('ccc')} ${hourStr}`;
}

/**
 * Process due non-critical notifications (appear, reminder, overdue) for all members,
 * respecting quiet hours and weekday school hours (unless school_holiday active).
 * Marks notified_*_at columns so nothing sends twice.
 *
 * @param {import('better-sqlite3').Database} db
 * @param {ReturnType<import('../clock.js').createClock>} clock
 * @param {ReturnType<import('./push.js').createPushService>} pushService
 */
export async function processDueNotifications(db, clock, pushService) {
  const ctx = getSuppressionContext(db, clock);
  const { nowDt, nowIso, quietHours, schoolHours, holidays, tz } = ctx;
  const members = db.prepare('SELECT * FROM members').all();
  const memberMap = new Map(members.map((m) => [m.id, m]));

  // 1. Appear notifications (batched per member, separated into daily vs weekly)
  const unnotifiedAppeared = db
    .prepare(
      `SELECT o.*, c.schedule_json
       FROM occurrences o
       JOIN chores c ON c.id = o.chore_id
       WHERE o.status = 'open'
         AND o.trigger_run_id IS NULL
         AND o.appears_at <= ?
         AND o.notified_appear_at IS NULL
       ORDER BY o.due_at ASC`
    )
    .all(nowIso);

  const byMember = new Map();
  for (const occ of unnotifiedAppeared) {
    if (!byMember.has(occ.member_id)) byMember.set(occ.member_id, []);
    byMember.get(occ.member_id).push(occ);
  }

  for (const [memberId, occs] of byMember.entries()) {
    const member = memberMap.get(memberId);
    if (!member) continue;
    if (
      isNotificationHeld({
        nowDt,
        critical: false,
        memberAttendsSchool: member.attends_school,
        quietHours,
        schoolHours,
        holidays,
        tz,
      })
    ) {
      continue;
    }

    const dailyOccs = [];
    const weeklyOccs = [];
    for (const occ of occs) {
      let type = 'daily';
      try {
        type = parseSchedule(occ.schedule_json).type;
      } catch {
        type = 'daily';
      }
      if (type === 'every_n_weeks') weeklyOccs.push(occ);
      else dailyOccs.push(occ);
    }

    const totalOutstanding = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM occurrences
         WHERE member_id = ? AND status IN ('open', 'pending_approval') AND appears_at <= ?`
      )
      .get(memberId, nowIso).cnt;

    if (dailyOccs.length > 0) {
      const first = dailyOccs[0];
      const payload = {
        title: '☀️ Morning chores',
        body:
          dailyOccs.length === 1
            ? `${first.title} · ${totalOutstanding} outstanding`
            : `${first.title} + ${dailyOccs.length - 1} more · ${totalOutstanding} outstanding`,
        tag: 'appear',
        renotify: true,
        data: {
          url: '/me',
          occurrenceId: dailyOccs.length === 1 ? first.id : null,
          actionType: dailyOccs.length === 1 ? 'done' : null,
        },
        actions:
          dailyOccs.length === 1
            ? [
                { action: 'done', title: '✅ Done' },
                { action: 'open', title: 'Open' },
              ]
            : [{ action: 'open', title: 'Open' }],
      };
      await pushService.sendPushToMember(memberId, payload);
      const markAppear = db.prepare('UPDATE occurrences SET notified_appear_at = ? WHERE id = ?');
      for (const o of dailyOccs) markAppear.run(nowIso, o.id);
    }

    if (weeklyOccs.length > 0) {
      const first = weeklyOccs[0];
      const payload = {
        title: `🗑️ This week: ${weeklyOccs.length} chore${weeklyOccs.length > 1 ? 's' : ''} due ${formatDueShort(first.due_at, tz)}`,
        body: weeklyOccs.map((o) => o.title).join(', '),
        tag: 'appear-weekly',
        data: { url: '/me' },
        actions: [{ action: 'open', title: 'Open' }],
      };
      await pushService.sendPushToMember(memberId, payload);
      const markAppear = db.prepare('UPDATE occurrences SET notified_appear_at = ? WHERE id = ?');
      for (const o of weeklyOccs) markAppear.run(nowIso, o.id);
    }
  }

  // 2. Reminders (reminder_minutes_before)
  const reminderCandidates = db
    .prepare(
      `SELECT o.*, c.reminder_minutes_before
       FROM occurrences o
       JOIN chores c ON c.id = o.chore_id
       WHERE o.status = 'open'
         AND c.reminder_minutes_before IS NOT NULL
         AND o.notified_reminder_at IS NULL
         AND o.appears_at <= ?
         AND o.due_at > ?`
    )
    .all(nowIso, nowIso);

  for (const occ of reminderCandidates) {
    const member = memberMap.get(occ.member_id);
    if (!member) continue;
    const triggerAt = DateTime.fromISO(occ.due_at, { zone: 'utc' })
      .minus({ minutes: occ.reminder_minutes_before })
      .toISO();
    if (triggerAt > nowIso) continue;
    if (
      isNotificationHeld({
        nowDt,
        critical: false,
        memberAttendsSchool: member.attends_school,
        quietHours,
        schoolHours,
        holidays,
        tz,
      })
    ) {
      continue;
    }

    const dueTimeStr = DateTime.fromISO(occ.due_at, { zone: tz }).toFormat('h:mma').toLowerCase();
    await pushService.sendPushToMember(member.id, {
      title: `⏰ Due at ${dueTimeStr}: ${occ.title}`,
      body: 'Tap Done when finished.',
      tag: `reminder-${occ.id}`,
      data: { url: '/me', occurrenceId: occ.id, actionType: 'done' },
      actions: [
        { action: 'done', title: '✅ Done' },
        { action: 'open', title: 'Open' },
      ],
    });
    db.prepare('UPDATE occurrences SET notified_reminder_at = ? WHERE id = ?').run(nowIso, occ.id);
  }

  // 3. Overdue notifications (notify_assignee & notify_parents)
  const overdueCandidates = db
    .prepare(
      `SELECT * FROM occurrences
       WHERE status IN ('open', 'pending_approval')
         AND appears_at <= ?
         AND due_at <= ?
         AND notified_overdue_at IS NULL`
    )
    .all(nowIso, nowIso);

  const overdueByMember = new Map();
  for (const occ of overdueCandidates) {
    if (!overdueByMember.has(occ.member_id)) overdueByMember.set(occ.member_id, []);
    overdueByMember.get(occ.member_id).push(occ);
  }

  for (const [memberId, occs] of overdueByMember.entries()) {
    const member = memberMap.get(memberId);
    if (!member) continue;
    const heldForMember = isNotificationHeld({
      nowDt,
      critical: false,
      memberAttendsSchool: member.attends_school,
      quietHours,
      schoolHours,
      holidays,
      tz,
    });

    const assigneeNotifyList = occs.filter((o) =>
      parseImpacts(o.overdue_impacts_json).includes('notify_assignee')
    );
    const parentsNotifyList = occs.filter((o) =>
      parseImpacts(o.overdue_impacts_json).includes('notify_parents')
    );

    // If held for assignee during school/quiet hours, defer assignee push until window ends
    if (heldForMember && assigneeNotifyList.length > 0) {
      continue;
    }

    if (assigneeNotifyList.length > 0) {
      const hasLock = assigneeNotifyList.some(
        (o) => member.ha_key && parseImpacts(o.overdue_impacts_json).includes('ha_lock_devices')
      );
      const prefix = hasLock ? '🔒' : '⏰';
      const first = assigneeNotifyList[0];
      await pushService.sendPushToMember(memberId, {
        title: `${prefix} Overdue: ${assigneeNotifyList.length} chore${assigneeNotifyList.length > 1 ? 's' : ''}`,
        body:
          assigneeNotifyList.length === 1
            ? first.title
            : `${first.title} + ${assigneeNotifyList.length - 1} more`,
        tag: `overdue-${memberId}`,
        requireInteraction: true,
        renotify: true,
        data: {
          url: '/me',
          occurrenceId: assigneeNotifyList.length === 1 ? first.id : null,
          actionType: assigneeNotifyList.length === 1 ? 'done' : null,
        },
        actions:
          assigneeNotifyList.length === 1
            ? [
                { action: 'done', title: '✅ Done' },
                { action: 'open', title: 'Open' },
              ]
            : [{ action: 'open', title: 'Open' }],
      });
    }

    if (parentsNotifyList.length > 0) {
      for (const occ of parentsNotifyList) {
        await pushService.sendPushToParents(
          {
            title: `⏰ Overdue: ${member.display_name} — ${occ.title}`,
            body: 'Due deadline passed.',
            tag: `parent-overdue-${occ.id}`,
            data: { url: '/admin' },
            actions: [{ action: 'open', title: 'Open' }],
          },
          { onlyNotifyOnCompletion: false }
        );
      }
    }

    const markOverdue = db.prepare('UPDATE occurrences SET notified_overdue_at = ? WHERE id = ?');
    for (const o of occs) {
      markOverdue.run(nowIso, o.id);
    }
  }
}

export async function notifyTriggerWarning(pushService, memberIds, trigger) {
  const payload = {
    title:
      trigger.warning_title ||
      `${trigger.icon} ${trigger.name} in ${trigger.warning_minutes} minutes!`,
    body: trigger.warning_body || 'Get ready now.',
    tag: `trigger-warn-${trigger.slug}`,
    renotify: true,
    requireInteraction: true,
    vibrate: [300, 100, 300, 100, 600],
    data: { url: '/me' },
  };
  for (const id of memberIds) {
    await pushService.sendPushToMember(id, payload);
  }
}

export async function notifyTriggerLive(pushService, memberId, trigger, occs) {
  if (occs.length === 0) return;
  const first = occs[0];
  await pushService.sendPushToMember(memberId, {
    title: `${trigger.icon} ${trigger.name}: ${occs.length === 1 ? first.title : `${occs.length} chores`}`,
    body: occs.map((o) => o.title).join(', '),
    tag: `trigger-live-${trigger.slug}`,
    requireInteraction: true,
    renotify: true,
    data: {
      url: '/me',
      occurrenceId: occs.length === 1 ? first.id : null,
      actionType: occs.length === 1 ? 'done' : null,
    },
    actions:
      occs.length === 1
        ? [
            { action: 'done', title: '✅ Done' },
            { action: 'open', title: 'Open' },
          ]
        : [{ action: 'open', title: 'Open' }],
  });
}

export async function notifyStandardCompletion(pushService, member, occ) {
  await pushService.sendPushToParents(
    {
      title: `✅ ${member.display_name} completed: ${occ.title}`,
      body: 'Marked done.',
      tag: `completed-${occ.id}`,
      data: { url: '/admin' },
      actions: [{ action: 'open', title: 'Open' }],
    },
    { onlyNotifyOnCompletion: true }
  );
}

export async function notifyQcSubmitted(pushService, member, occ) {
  await pushService.sendPushToParents(
    {
      title: `👀 Check needed: ${member.display_name} — ${occ.title}`,
      body: 'Tap Approve if it looks good.',
      tag: `qc-${occ.id}`,
      requireInteraction: true,
      renotify: true,
      data: { url: '/admin', occurrenceId: occ.id, actionType: 'approve' },
      actions: [
        { action: 'approve', title: '✅ Approve' },
        { action: 'open', title: 'Open' },
      ],
    },
    { onlyNotifyOnCompletion: true }
  );
}

export async function notifyQcApproved(pushService, memberId, occ) {
  await pushService.sendPushToMember(memberId, {
    title: `🎉 Approved: ${occ.title}`,
    body: 'Great job!',
    tag: `qc-approved-${occ.id}`,
    data: { url: '/me' },
    actions: [{ action: 'open', title: 'Open' }],
  });
}

export async function notifyQcRejected(pushService, memberId, occ, reason) {
  await pushService.sendPushToMember(memberId, {
    title: `🔄 Needs another look: ${occ.title}`,
    body: reason || 'Please check with a parent.',
    tag: `qc-rejected-${occ.id}`,
    requireInteraction: true,
    data: { url: '/me' },
    actions: [{ action: 'open', title: 'Open' }],
  });
}

export async function notifyUnlocked(pushService, memberId) {
  await pushService.sendPushToMember(memberId, {
    title: '🎉 All done: devices unlocked',
    body: 'No overdue chores remaining.',
    tag: `unlocked-${memberId}`,
    data: { url: '/me' },
  });
}

export async function notifyWebhookFailing(pushService, errorMessage) {
  await pushService.sendPushToParents(
    {
      title: '⚠️ Home Assistant unreachable',
      body: errorMessage || 'Failed to deliver lock state webhook.',
      tag: 'ha-webhook-fail',
      data: { url: '/admin' },
      actions: [{ action: 'open', title: 'Open' }],
    },
    { onlyNotifyOnCompletion: false }
  );
}
