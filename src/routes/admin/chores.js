import { DateTime } from 'luxon';
import { getSetting } from '../../db/index.js';
import { parseAssignment, resolvePreviewAssignees } from '../../domain/assignment.js';
import {
  formatExpiryDuration,
  isValidBonusExpiryMinutes,
  parseBonusExpiryMinutes,
  resolveBonusExpiryMinutes,
} from '../../domain/bonus.js';
import { VALID_OVERDUE_IMPACTS } from '../../domain/locks.js';
import {
  formatBonusRate,
  isValidBonusPointsPerStar,
  parseBonusPointsPerStar,
  resolveBonusPointsPerStar,
} from '../../domain/ratings.js';
import { parseSchedule, previewChoreNextWeeks } from '../../domain/schedule.js';
import { getWeekKey } from '../../domain/weeks.js';
import { getDefaultBonusExpiryMinutes } from '../../services/bonus.js';
import { logEvent } from '../../services/events.js';
import { deactivateChoreFutureOccurrences } from '../../services/occurrences.js';
import { getBonusPointsPerStar } from '../../services/ratings.js';
import { seedStarterChores } from '../../services/setup.js';
import { requireParent } from '../helpers.js';

function formatAssignmentLabel(assignment, memberMap) {
  if (!assignment) return '';
  if (assignment.type === 'any_child') return 'Any child';
  if (assignment.type === 'member') {
    return memberMap.get(assignment.member_id) || `Member #${assignment.member_id}`;
  }
  const names = (assignment.member_ids || []).map((id) => memberMap.get(id) || `#${id}`).join(', ');
  if (assignment.type === 'each') return names ? `Each: ${names}` : 'Each';
  if (assignment.type === 'alternate') return names ? `Alternate: ${names}` : 'Alternate';
  if (assignment.type === 'rotate_weekly') {
    return names ? `Rotate weekly: ${names}` : 'Rotate weekly';
  }
  return assignment.type;
}

function formatPreviewAssignee(assignment, memberIds, memberMap) {
  if (assignment?.type === 'any_child') return 'Any child';
  if (!memberIds || memberIds.length === 0) return '—';
  return memberIds.map((id) => memberMap.get(id) || `Member #${id}`).join(', ');
}

function buildChorePreview(db, clock, chore, members) {
  const schedule = parseSchedule(chore.schedule_json);
  const assignment = parseAssignment(chore.assignment_json);
  const nowDt = clock.now();
  const todayStr = nowDt.toISODate();
  const startMonday = getWeekKey(nowDt, clock.tz);
  const anchorMonday = getSetting(db, 'rota_anchor_monday', startMonday);
  const rotaOffset = Number(getSetting(db, 'rota_offset', '0')) || 0;

  const windows = previewChoreNextWeeks(schedule, startMonday, anchorMonday, 4, clock.tz);
  if (windows.length === 0) return [];

  const memberMap = new Map(members.map((m) => [m.id, m.display_name]));
  const existingByPeriodKey = new Map();
  let hasPriorOpenAlternate = false;

  if (assignment.type === 'alternate') {
    const windowKeys = new Set(windows.map((w) => w.periodKey));
    const firstPeriodKey = windows[0].periodKey;
    const rows = db
      .prepare(
        `SELECT period_key, member_id, status
         FROM occurrences
         WHERE chore_id = ? AND status != 'cancelled'
         ORDER BY CASE WHEN status IN ('open', 'pending_approval') THEN 0 ELSE 1 END, id DESC`
      )
      .all(chore.id);

    for (const row of rows) {
      if (windowKeys.has(row.period_key) && !existingByPeriodKey.has(row.period_key)) {
        existingByPeriodKey.set(row.period_key, {
          member_id: row.member_id,
          status: row.status,
        });
      }
      if (
        (row.status === 'open' || row.status === 'pending_approval') &&
        row.period_key < firstPeriodKey
      ) {
        hasPriorOpenAlternate = true;
      }
    }
  }

  const assigneeSets = resolvePreviewAssignees(assignment, windows, {
    scheduleType: schedule.type,
    rotaOffset,
    rotationIndex: chore.rotation_index ?? 0,
    existingByPeriodKey,
    hasPriorOpenAlternate,
    todayStr,
  });

  return windows.map((w, idx) => ({
    date: DateTime.fromISO(w.dateStr, { zone: clock.tz }).toFormat('ccc d LLL'),
    assignee: formatPreviewAssignee(assignment, assigneeSets[idx], memberMap),
    appears: w.appearsDt.toFormat('ccc d LLL HH:mm'),
    due: w.dueDt.toFormat('ccc d LLL HH:mm'),
  }));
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
  } else if (assignmentType === 'any_child') {
    assignment = { type: 'any_child' };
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
  } else if (scheduleType === 'bonus') {
    schedule = { type: 'bonus' };
  } else {
    schedule = { type: 'trigger' };
  }
  parseSchedule(schedule);

  const isBonus = schedule.type === 'bonus' ? 1 : 0;

  let bonusPointsPerStar = null;
  let bonusExpiryMinutes = null;
  if (isBonus) {
    const rawRate = body.bonus_points_per_star;
    if (rawRate !== undefined && rawRate !== null && String(rawRate).trim() !== '') {
      if (!isValidBonusPointsPerStar(rawRate)) {
        throw new Error('Bonus score per star must be between 0 and 5');
      }
      bonusPointsPerStar = parseBonusPointsPerStar(rawRate);
    }

    const rawExpiry = body.bonus_expiry_minutes;
    if (rawExpiry !== undefined && rawExpiry !== null && String(rawExpiry).trim() !== '') {
      if (!isValidBonusExpiryMinutes(rawExpiry)) {
        throw new Error('Bonus expiry must be a whole number of minutes between 5 and 1440');
      }
      bonusExpiryMinutes = parseBonusExpiryMinutes(rawExpiry);
    }
  }

  const rawImpacts = Array.isArray(body.overdue_impacts)
    ? body.overdue_impacts
    : body.overdue_impacts
      ? [body.overdue_impacts]
      : [];
  const overdueImpacts = isBonus ? [] : rawImpacts.filter((i) => VALID_OVERDUE_IMPACTS.includes(i));
  const overdueHaAction = isBonus ? null : String(body.overdue_ha_action || '').trim() || null;
  const requiresApproval = body.requires_approval ? 1 : 0;
  const reminderMinutesBefore =
    !isBonus && body.reminder_minutes_before !== undefined && body.reminder_minutes_before !== ''
      ? Number(body.reminder_minutes_before)
      : null;
  const pauseOnHoliday = isBonus ? 0 : body.pause_on_holiday ? 1 : 0;
  const pauseOnSchoolHoliday = isBonus ? 0 : body.pause_on_school_holiday ? 1 : 0;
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
    isBonus,
    bonusPointsPerStar,
    bonusExpiryMinutes,
    sortOrder,
  };
}

export function registerAdminChoresRoutes(app, { db, clock, scheduler }) {
  app.get('/admin/chores', { preHandler: requireParent }, async (request, reply) => {
    const chores = db
      .prepare('SELECT * FROM chores ORDER BY active DESC, sort_order ASC, id ASC')
      .all();
    const members = db.prepare('SELECT id, display_name FROM members').all();
    const memberMap = new Map(members.map((m) => [m.id, m.display_name]));
    const globalBonusPointsPerStar = getBonusPointsPerStar(db);
    const globalBonusExpiryMinutes = getDefaultBonusExpiryMinutes(db);
    const globalBonusExpiryLabel = formatExpiryDuration(globalBonusExpiryMinutes);

    const enriched = chores.map((c) => {
      const assignment = JSON.parse(c.assignment_json);
      const schedule = JSON.parse(c.schedule_json);
      const impacts = JSON.parse(c.overdue_impacts_json);
      const effectiveBonusRate = resolveBonusPointsPerStar(c, globalBonusPointsPerStar);
      const effectiveExpiryMinutes = resolveBonusExpiryMinutes(c, globalBonusExpiryMinutes);
      return {
        ...c,
        assignment,
        assignmentLabel: formatAssignmentLabel(assignment, memberMap),
        schedule,
        impacts,
        memberMap,
        bonusRateText: formatBonusRate(effectiveBonusRate),
        effectiveExpiryMinutes,
        expiryLabel: formatExpiryDuration(effectiveExpiryMinutes),
      };
    });

    const regularChores = enriched.filter((c) => Number(c.is_bonus) !== 1);
    const bonusChores = enriched.filter((c) => Number(c.is_bonus) === 1);

    return reply.view('admin/chores.eta', {
      title: 'Manage Chores',
      chores: enriched,
      regularChores,
      bonusChores,
      memberMap,
      globalBonusPointsPerStar,
      globalBonusExpiryMinutes,
      globalBonusExpiryLabel,
      flashMsg: request.query?.msg ? String(request.query.msg) : null,
      errorMsg: request.query?.err ? String(request.query.err) : null,
    });
  });

  app.get('/admin/chores/new', { preHandler: requireParent }, async (request, reply) => {
    const members = db.prepare('SELECT * FROM members ORDER BY role ASC, sort_order ASC').all();
    const defaultBonus = request.query?.type === 'bonus';
    const globalBonusExpiryMinutes = getDefaultBonusExpiryMinutes(db);
    return reply.view('admin/chore-form.eta', {
      title: defaultBonus ? 'New Bonus Chore' : 'New Chore',
      chore: null,
      defaultBonus,
      members,
      preview: [],
      globalBonusPointsPerStar: getBonusPointsPerStar(db),
      globalBonusExpiryMinutes,
      globalBonusExpiryLabel: formatExpiryDuration(globalBonusExpiryMinutes),
      errorMsg: null,
    });
  });

  app.post(
    '/admin/chores',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      const members = db.prepare('SELECT * FROM members ORDER BY role ASC, sort_order ASC').all();
      const globalBonusPointsPerStar = getBonusPointsPerStar(db);
      const globalBonusExpiryMinutes = getDefaultBonusExpiryMinutes(db);
      const defaultBonus = request.body?.schedule_type === 'bonus';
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
               is_bonus, bonus_points_per_star, bonus_expiry_minutes,
               active, sort_order, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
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
            data.isBonus,
            data.bonusPointsPerStar,
            data.bonusExpiryMinutes,
            data.sortOrder,
            nowIso,
            nowIso
          );

        logEvent(db, clock, {
          actor: request.member.username,
          type: 'chore_created',
          data: {
            choreId: Number(info.lastInsertRowid),
            title: data.title,
            isBonus: data.isBonus,
            bonusPointsPerStar: data.bonusPointsPerStar,
            bonusExpiryMinutes: data.bonusExpiryMinutes,
          },
        });
        if (scheduler) await scheduler.tick();
        return reply.redirect('/admin/chores');
      } catch (err) {
        return reply.code(400).view('admin/chore-form.eta', {
          title: defaultBonus ? 'New Bonus Chore' : 'New Chore',
          chore: null,
          defaultBonus,
          members,
          preview: [],
          globalBonusPointsPerStar,
          globalBonusExpiryMinutes,
          globalBonusExpiryLabel: formatExpiryDuration(globalBonusExpiryMinutes),
          errorMsg: err.message,
        });
      }
    }
  );

  app.post(
    '/admin/chores/delete-all',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      let count = 0;
      const tx = db.transaction(() => {
        count = db.prepare('SELECT COUNT(*) AS cnt FROM chores').get().cnt;
        db.prepare('DELETE FROM chores').run();
        logEvent(db, clock, {
          actor: request.member.username,
          type: 'chores_deleted_all',
          data: { count },
        });
      });
      tx();
      if (scheduler) await scheduler.tick();
      return reply.redirect('/admin/chores?msg=all_deleted');
    }
  );

  app.post(
    '/admin/chores/starter-bonus',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      seedStarterChores(db, clock, {
        children: [],
        includeDaily: false,
        includeHouseholdBins: false,
        includeBedroomBins: false,
        includeDinnerTrigger: false,
        includeBonusChores: true,
      });
      logEvent(db, clock, {
        actor: request.member.username,
        type: 'starter_bonus_chores_added',
      });
      return reply.redirect('/admin/chores?msg=starter_bonus_added');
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
    const schedule = JSON.parse(chore.schedule_json);
    const globalBonusExpiryMinutes = getDefaultBonusExpiryMinutes(db);
    const preview = buildChorePreview(db, clock, chore, members);

    return reply.view('admin/chore-form.eta', {
      title: `Edit ${chore.title}`,
      chore: {
        ...chore,
        assignment: JSON.parse(chore.assignment_json),
        schedule,
        impacts: JSON.parse(chore.overdue_impacts_json),
      },
      defaultBonus: false,
      members,
      preview,
      globalBonusPointsPerStar: getBonusPointsPerStar(db),
      globalBonusExpiryMinutes,
      globalBonusExpiryLabel: formatExpiryDuration(globalBonusExpiryMinutes),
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
      const globalBonusPointsPerStar = getBonusPointsPerStar(db);
      const globalBonusExpiryMinutes = getDefaultBonusExpiryMinutes(db);
      try {
        const data = parseChoreFormBody(request.body || {});
        if (!data.title) throw new Error('Title is required');
        db.prepare(
          `UPDATE chores SET
             title = ?, description = ?, icon = ?, assignment_json = ?, schedule_json = ?,
             overdue_impacts_json = ?, overdue_ha_action = ?, requires_approval = ?,
             reminder_minutes_before = ?, pause_on_holiday = ?, pause_on_school_holiday = ?,
             is_bonus = ?, bonus_points_per_star = ?, bonus_expiry_minutes = ?,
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
          data.isBonus,
          data.bonusPointsPerStar,
          data.bonusExpiryMinutes,
          data.sortOrder,
          clock.nowIso(),
          id
        );
        logEvent(db, clock, {
          actor: request.member.username,
          type: 'chore_updated',
          data: {
            choreId: id,
            title: data.title,
            isBonus: data.isBonus,
            bonusPointsPerStar: data.bonusPointsPerStar,
            bonusExpiryMinutes: data.bonusExpiryMinutes,
          },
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
          defaultBonus: false,
          members,
          preview: buildChorePreview(db, clock, existing, members),
          globalBonusPointsPerStar,
          globalBonusExpiryMinutes,
          globalBonusExpiryLabel: formatExpiryDuration(globalBonusExpiryMinutes),
          errorMsg: err.message,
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

  app.post(
    '/admin/chores/:id/delete',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      const id = Number(request.params.id);
      const chore = db.prepare('SELECT * FROM chores WHERE id = ?').get(id);
      if (!chore) {
        return reply.redirect('/admin/chores?err=Chore+not+found');
      }
      const tx = db.transaction(() => {
        db.prepare('DELETE FROM chores WHERE id = ?').run(id);
        logEvent(db, clock, {
          actor: request.member.username,
          type: 'chore_deleted',
          data: { choreId: id, title: chore.title, isBonus: chore.is_bonus },
        });
      });
      tx();
      if (scheduler) await scheduler.tick();
      return reply.redirect('/admin/chores?msg=deleted');
    }
  );
}
