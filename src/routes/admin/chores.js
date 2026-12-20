import { DateTime } from 'luxon';
import { getSetting } from '../../db/index.js';
import { parseAssignment } from '../../domain/assignment.js';
import { VALID_OVERDUE_IMPACTS } from '../../domain/locks.js';
import { parseSchedule, previewChoreNextWeeks } from '../../domain/schedule.js';
import { getWeekKey } from '../../domain/weeks.js';
import { logEvent } from '../../services/events.js';
import {
  deactivateChoreFutureOccurrences,
  syncOpenOccurrencesForChore,
} from '../../services/occurrences.js';
import { requireParent } from '../helpers.js';

function formatErrorMessage(err) {
  if (Array.isArray(err?.issues) && err.issues.length > 0) {
    return err.issues.map((i) => i.message).join('; ');
  }
  return err?.message || 'Invalid chore settings';
}

function parseChoreFormBody(body) {
  const title = String(body.title || '').trim();
  const description = String(body.description || '').trim();
  const icon = String(body.icon || '✅').trim() || '✅';

  const assignmentType = String(body.assignment_type || 'member');
  const memberId = Number(body.member_id);
  const rawMemberIds = Array.isArray(body.member_ids)
    ? body.member_ids
    : body.member_ids
      ? [body.member_ids]
      : [];
  const memberIds = rawMemberIds.map(Number).filter((n) => Number.isInteger(n) && n > 0);

  let assignment;
  if (assignmentType === 'member') {
    assignment = { type: 'member', member_id: memberId };
  } else if (assignmentType === 'rotate_weekly') {
    assignment = {
      type: 'rotate_weekly',
      member_ids: memberIds,
      week_offset: Number(body.assign_week_offset || 0),
    };
  } else {
    assignment = { type: assignmentType, member_ids: memberIds };
  }
  parseAssignment(assignment);

  const scheduleType = String(body.schedule_type || 'daily');
  let schedule;
  if (scheduleType === 'daily') {
    const rawDays = Array.isArray(body.days) ? body.days : body.days ? [body.days] : [];
    const days = rawDays.map(Number).filter((d) => d >= 1 && d <= 7);
    schedule = {
      type: 'daily',
      days,
      appears: String(body.daily_appears || '06:00'),
      due: String(body.daily_due || '07:00'),
    };
  } else if (scheduleType === 'every_n_weeks') {
    schedule = {
      type: 'every_n_weeks',
      interval: Number(body.interval || 1),
      week_offset: Number(body.week_offset || 0),
      appears: {
        day: Number(body.weekly_appears_day || 1),
        time: String(body.weekly_appears_time || '00:00'),
      },
      due: {
        day: Number(body.weekly_due_day || 4),
        time: String(body.weekly_due_time || '19:00'),
      },
    };
  } else {
    schedule = { type: 'trigger' };
  }
  parseSchedule(schedule);

  const rawImpacts = Array.isArray(body.overdue_impacts)
    ? body.overdue_impacts
    : body.overdue_impacts
      ? [body.overdue_impacts]
      : [];
  const overdueImpacts = rawImpacts.filter((i) => VALID_OVERDUE_IMPACTS.includes(i));
  const overdueHaAction = String(body.overdue_ha_action || '').trim() || null;
  const requiresApproval = body.requires_approval ? 1 : 0;
  const rawReminder =
    body.reminder_minutes_before !== undefined && body.reminder_minutes_before !== ''
      ? Number(body.reminder_minutes_before)
      : null;
  if (
    rawReminder !== null &&
    (!Number.isInteger(rawReminder) || rawReminder < 0 || rawReminder > 1440)
  ) {
    throw new Error('Reminder minutes must be a whole number between 0 and 1440');
  }
  const reminderMinutesBefore = rawReminder;
  const pauseOnHoliday = body.pause_on_holiday ? 1 : 0;
  const pauseOnSchoolHoliday = body.pause_on_school_holiday ? 1 : 0;
  const sortOrder = Number(body.sort_order || 0);

  return {
    title,
    description,
    icon,
    assignmentJson: JSON.stringify(assignment),
    scheduleJson: JSON.stringify(schedule),
    overdueImpactsJson: JSON.stringify(overdueImpacts),
    overdueHaAction,
    requiresApproval,
    reminderMinutesBefore,
    pauseOnHoliday,
    pauseOnSchoolHoliday,
    sortOrder,
  };
}

export function registerAdminChoresRoutes(app, { db, clock, scheduler }) {
  app.get('/admin/chores', { preHandler: requireParent }, async (_request, reply) => {
    const chores = db
      .prepare('SELECT * FROM chores ORDER BY active DESC, sort_order ASC, id ASC')
      .all();
    const members = db.prepare('SELECT id, display_name FROM members').all();
    const memberMap = new Map(members.map((m) => [m.id, m.display_name]));

    const enriched = chores.map((c) => {
      const assignment = JSON.parse(c.assignment_json);
      const schedule = JSON.parse(c.schedule_json);
      const impacts = JSON.parse(c.overdue_impacts_json);
      return { ...c, assignment, schedule, impacts, memberMap };
    });

    return reply.view('admin/chores.eta', {
      title: 'Manage Chores',
      chores: enriched,
      memberMap,
    });
  });

  app.get('/admin/chores/new', { preHandler: requireParent }, async (_request, reply) => {
    const members = db.prepare('SELECT * FROM members ORDER BY role ASC, sort_order ASC').all();
    return reply.view('admin/chore-form.eta', {
      title: 'New Chore',
      chore: null,
      members,
      preview: [],
      errorMsg: null,
    });
  });

  app.post(
    '/admin/chores',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      const members = db.prepare('SELECT * FROM members ORDER BY role ASC, sort_order ASC').all();
      try {
        const data = parseChoreFormBody(request.body || {});
        if (!data.title) throw new Error('Title is required');
        const nowIso = clock.nowIso();
        const info = db
          .prepare(
            `INSERT INTO chores (
               title, description, icon, assignment_json, schedule_json,
               overdue_impacts_json, overdue_ha_action, requires_approval,
               reminder_minutes_before, pause_on_holiday, pause_on_school_holiday,
               active, sort_order, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
          )
          .run(
            data.title,
            data.description,
            data.icon,
            data.assignmentJson,
            data.scheduleJson,
            data.overdueImpactsJson,
            data.overdueHaAction,
            data.requiresApproval,
            data.reminderMinutesBefore,
            data.pauseOnHoliday,
            data.pauseOnSchoolHoliday,
            data.sortOrder,
            nowIso,
            nowIso
          );

        logEvent(db, clock, {
          actor: request.member.username,
          type: 'chore_created',
          data: { choreId: Number(info.lastInsertRowid), title: data.title },
        });
        if (scheduler) await scheduler.tick();
        return reply.redirect('/admin/chores');
      } catch (err) {
        return reply.code(400).view('admin/chore-form.eta', {
          title: 'New Chore',
          chore: null,
          members,
          preview: [],
          errorMsg: formatErrorMessage(err),
        });
      }
    }
  );

  app.get('/admin/chores/:id/edit', { preHandler: requireParent }, async (request, reply) => {
    const chore = db.prepare('SELECT * FROM chores WHERE id = ?').get(Number(request.params.id));
    if (!chore) {
      return reply
        .code(404)
        .view('error.eta', { title: 'Not Found', message: 'Chore not found', statusCode: 404 });
    }
    const members = db.prepare('SELECT * FROM members ORDER BY role ASC, sort_order ASC').all();
    const startMonday = getWeekKey(clock.now(), clock.tz);
    const anchorMonday = getSetting(db, 'rota_anchor_monday', startMonday);
    const schedule = JSON.parse(chore.schedule_json);
    const preview = previewChoreNextWeeks(schedule, startMonday, anchorMonday, 4, clock.tz).map(
      (w) => ({
        date: DateTime.fromISO(w.dateStr, { zone: clock.tz }).toFormat('ccc d LLL'),
        appears: w.appearsDt.toFormat('ccc d LLL HH:mm'),
        due: w.dueDt.toFormat('ccc d LLL HH:mm'),
      })
    );

    return reply.view('admin/chore-form.eta', {
      title: `Edit ${chore.title}`,
      chore: {
        ...chore,
        assignment: JSON.parse(chore.assignment_json),
        schedule,
        impacts: JSON.parse(chore.overdue_impacts_json),
      },
      members,
      preview,
      errorMsg: null,
    });
  });

  app.post(
    '/admin/chores/:id',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      const id = Number(request.params.id);
      const existing = db.prepare('SELECT * FROM chores WHERE id = ?').get(id);
      if (!existing) {
        return reply
          .code(404)
          .view('error.eta', { title: 'Not Found', message: 'Chore not found', statusCode: 404 });
      }
      const members = db.prepare('SELECT * FROM members ORDER BY role ASC, sort_order ASC').all();
      try {
        const data = parseChoreFormBody(request.body || {});
        if (!data.title) throw new Error('Title is required');
        db.prepare(
          `UPDATE chores SET
             title = ?, description = ?, icon = ?, assignment_json = ?, schedule_json = ?,
             overdue_impacts_json = ?, overdue_ha_action = ?, requires_approval = ?,
             reminder_minutes_before = ?, pause_on_holiday = ?, pause_on_school_holiday = ?,
             sort_order = ?, updated_at = ?
           WHERE id = ?`
        ).run(
          data.title,
          data.description,
          data.icon,
          data.assignmentJson,
          data.scheduleJson,
          data.overdueImpactsJson,
          data.overdueHaAction,
          data.requiresApproval,
          data.reminderMinutesBefore,
          data.pauseOnHoliday,
          data.pauseOnSchoolHoliday,
          data.sortOrder,
          clock.nowIso(),
          id
        );
        const updatedChore = db.prepare('SELECT * FROM chores WHERE id = ?').get(id);
        syncOpenOccurrencesForChore(db, clock, updatedChore);
        logEvent(db, clock, {
          actor: request.member.username,
          type: 'chore_updated',
          data: { choreId: id, title: data.title },
        });
        if (scheduler) await scheduler.tick();
        return reply.redirect('/admin/chores');
      } catch (err) {
        return reply.code(400).view('admin/chore-form.eta', {
          title: `Edit ${existing.title}`,
          chore: {
            ...existing,
            assignment: JSON.parse(existing.assignment_json),
            schedule: JSON.parse(existing.schedule_json),
            impacts: JSON.parse(existing.overdue_impacts_json),
          },
          members,
          preview: [],
          errorMsg: formatErrorMessage(err),
        });
      }
    }
  );

  app.post(
    '/admin/chores/:id/toggle',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      const id = Number(request.params.id);
      const chore = db.prepare('SELECT * FROM chores WHERE id = ?').get(id);
      if (chore) {
        const nextActive = chore.active === 1 ? 0 : 1;
        db.prepare('UPDATE chores SET active = ?, updated_at = ? WHERE id = ?').run(
          nextActive,
          clock.nowIso(),
          id
        );
        if (nextActive === 0) {
          deactivateChoreFutureOccurrences(db, clock, id);
        }
        logEvent(db, clock, {
          actor: request.member.username,
          type: nextActive === 1 ? 'chore_activated' : 'chore_deactivated',
          data: { choreId: id },
        });
        if (scheduler) await scheduler.tick();
      }
      return reply.redirect('/admin/chores');
    }
  );
}
