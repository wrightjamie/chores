import { DateTime } from 'luxon';
import { z } from 'zod';
import { parseAssignment, resolvePreviewAssignees } from './assignment.js';
import { getActiveHolidays, shouldPauseChoreOnDate } from './holidays.js';
import { DEFAULT_TZ, getWeekDates, getWeekIndex, positiveMod } from './weeks.js';

const hhmmRegex = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const dailyScheduleSchema = z.object({
  type: z.literal('daily'),
  days: z.array(z.number().int().min(1).max(7)).min(1),
  appears: z.string().regex(hhmmRegex, 'Invalid HH:MM time'),
  due: z.string().regex(hhmmRegex, 'Invalid HH:MM time'),
});

export const everyNWeeksScheduleSchema = z.object({
  type: z.literal('every_n_weeks'),
  interval: z.number().int().min(1).max(52),
  week_offset: z.number().int().min(0),
  appears: z.object({
    day: z.number().int().min(1).max(7),
    time: z.string().regex(hhmmRegex, 'Invalid HH:MM time'),
  }),
  due: z.object({
    day: z.number().int().min(1).max(7),
    time: z.string().regex(hhmmRegex, 'Invalid HH:MM time'),
  }),
});

export const triggerScheduleSchema = z.object({
  type: z.literal('trigger'),
});

export const bonusScheduleSchema = z.object({
  type: z.literal('bonus'),
});

export const scheduleSchema = z
  .discriminatedUnion('type', [
    dailyScheduleSchema,
    everyNWeeksScheduleSchema,
    triggerScheduleSchema,
    bonusScheduleSchema,
  ])
  .superRefine((s, ctx) => {
    if (s.type === 'daily' && s.appears > s.due) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Daily schedule appears time must be <= due time',
      });
    }
    if (s.type === 'every_n_weeks') {
      if (s.week_offset >= s.interval) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'week_offset must be < interval',
        });
      }
      if (!(
        s.appears.day < s.due.day ||
        (s.appears.day === s.due.day && s.appears.time <= s.due.time)
      )) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'every_n_weeks appears must be <= due',
        });
      }
    }
  });

/**
 * Parse and validate a chore's schedule_json.
 * @param {string | object} input
 */
export function parseSchedule(input) {
  const raw = typeof input === 'string' ? JSON.parse(input) : input;
  return scheduleSchema.parse(raw);
}

/**
 * Resolve a local YYYY-MM-DD + HH:MM in Europe/London to a Luxon DateTime.
 * @param {string} dateStr
 * @param {string} hhmm
 * @param {string} [tz]
 */
export function resolveLocalTime(dateStr, hhmm, tz = DEFAULT_TZ) {
  const [hour, minute] = hhmm.split(':').map(Number);
  const dt = DateTime.fromISO(dateStr, { zone: tz }).set({
    hour,
    minute,
    second: 0,
    millisecond: 0,
  });
  if (!dt.isValid) {
    throw new Error(`Invalid local time ${dateStr} ${hhmm} in ${tz}`);
  }
  return dt;
}

/**
 * Generate occurrence windows for a single week (Monday -> Sunday) starting at `fromDateStr` (default Monday).
 * Each returned item has: { periodKey, dateStr, appearsAt (UTC ISO), dueAt (UTC ISO), appearsDt, dueDt }.
 *
 * @param {object} schedule
 * @param {string} weekMondayStr YYYY-MM-DD
 * @param {string} anchorMondayStr YYYY-MM-DD
 * @param {string | null} [fromDateStr] YYYY-MM-DD inclusive lower bound (e.g. today)
 * @param {string} [tz]
 */
export function generateScheduleWindowsForWeek(
  schedule,
  weekMondayStr,
  anchorMondayStr,
  fromDateStr = null,
  tz = DEFAULT_TZ
) {
  const parsed = parseSchedule(schedule);
  if (parsed.type === 'trigger' || parsed.type === 'bonus') {
    return [];
  }

  const weekDates = getWeekDates(weekMondayStr, tz);

  if (parsed.type === 'daily') {
    const daySet = new Set(parsed.days);
    const windows = [];
    for (let i = 0; i < weekDates.length; i += 1) {
      const weekday = i + 1; // 1 = Mon .. 7 = Sun
      const dateStr = weekDates[i];
      if (!daySet.has(weekday)) continue;
      if (fromDateStr && dateStr < fromDateStr) continue;

      const appearsDt = resolveLocalTime(dateStr, parsed.appears, tz);
      const dueDt = resolveLocalTime(dateStr, parsed.due, tz);
      windows.push({
        periodKey: dateStr,
        dateStr,
        appearsDt,
        dueDt,
        appearsAt: appearsDt.toUTC().toISO(),
        dueAt: dueDt.toUTC().toISO(),
      });
    }
    return windows;
  }

  // every_n_weeks
  const weekIndex = getWeekIndex(weekMondayStr, anchorMondayStr, tz);
  if (positiveMod(weekIndex - parsed.week_offset, parsed.interval) !== 0) {
    return [];
  }

  const appearsDateStr = weekDates[parsed.appears.day - 1];
  const dueDateStr = weekDates[parsed.due.day - 1];

  // For weekly/fortnightly chores, if `fromDateStr` is still within the active week (<= Sunday)
  // we still generate this week's occurrence even if appears day (e.g. Monday) has passed,
  // unless dueDateStr itself is in a prior week (impossible within Mon-Sun).
  const weekSundayStr = weekDates[6];
  if (fromDateStr && fromDateStr > weekSundayStr) {
    return [];
  }

  const appearsDt = resolveLocalTime(appearsDateStr, parsed.appears.time, tz);
  const dueDt = resolveLocalTime(dueDateStr, parsed.due.time, tz);

  return [
    {
      periodKey: weekMondayStr,
      dateStr: appearsDateStr,
      appearsDt,
      dueDt,
      appearsAt: appearsDt.toUTC().toISO(),
      dueAt: dueDt.toUTC().toISO(),
    },
  ];
}

/**
 * Preview occurrences for the next `numWeeks` weeks (used by /admin/chores).
 * @param {object} schedule
 * @param {string} startMondayStr
 * @param {string} anchorMondayStr
 * @param {number} [numWeeks]
 * @param {string} [tz]
 */
export function previewChoreNextWeeks(
  schedule,
  startMondayStr,
  anchorMondayStr,
  numWeeks = 4,
  tz = DEFAULT_TZ
) {
  const parsed = parseSchedule(schedule);
  if (parsed.type === 'trigger' || parsed.type === 'bonus') return [];

  const startMonday = DateTime.fromISO(startMondayStr, { zone: tz }).startOf('day');
  const results = [];
  for (let w = 0; w < numWeeks; w += 1) {
    const mondayDt = startMonday.plus({ weeks: w });
    const mondayStr = mondayDt.toISODate();
    const weekIndex = getWeekIndex(mondayStr, anchorMondayStr, tz);
    const windows = generateScheduleWindowsForWeek(parsed, mondayStr, anchorMondayStr, null, tz);
    for (const win of windows) {
      results.push({ ...win, weekMondayStr: mondayStr, weekIndex });
    }
  }
  return results;
}

/**
 * Build a multi-week integrated family chore grid with calendar days on rows and members as columns.
 * Multi-day weekly/fortnightly chores are placed on their due day with a `from <Day>` note.
 *
 * @param {{
 *   chores: Array<object>,
 *   members: Array<object>,
 *   holidays?: Array<{ type: string, label: string, start_date: string, end_date?: string | null }>,
 *   occurrencesByChoreId?: Map<number, Array<{ period_key: string, member_id: number, status: string }>>,
 *   startMondayStr: string,
 *   anchorMondayStr: string,
 *   todayStr: string,
 *   rotaOffset?: number,
 *   numWeeks?: number,
 *   tz?: string,
 * }} params
 */
export function buildFamilyScheduleGrid({
  chores,
  members,
  holidays = [],
  occurrencesByChoreId = new Map(),
  startMondayStr,
  anchorMondayStr,
  todayStr,
  rotaOffset = 0,
  numWeeks = 10,
  tz = DEFAULT_TZ,
}) {
  const startMondayDt = DateTime.fromISO(startMondayStr, { zone: tz }).startOf('day');
  const startYear = startMondayDt.year;
  const days = [];
  const weeks = [];

  for (let w = 0; w < numWeeks; w += 1) {
    const weekMondayDt = startMondayDt.plus({ weeks: w });
    const weekMondayStr = weekMondayDt.toISODate();
    const weekDateFmt = weekMondayDt.year !== startYear ? 'd LLL yyyy' : 'd LLL';
    const weekLabel = `Week ${w + 1} · w/c ${weekMondayDt.toFormat(weekDateFmt)}`;
    const weekDays = [];

    for (let d = 0; d < 7; d += 1) {
      const dt = weekMondayDt.plus({ days: d });
      const dateStr = dt.toISODate();
      const activeHolidays = getActiveHolidays(dateStr, holidays).map((h) => ({
        type: h.type,
        label: h.label,
      }));
      const dayObj = {
        dateStr,
        dayShort: dt.toFormat('ccc'),
        dateShort: dt.toFormat('d LLL'),
        dateLabel: dt.toFormat('ccc d LLL'),
        weekNumber: w + 1,
        weekMondayStr,
        weekLabel,
        isWeekStart: d === 0,
        isToday: dateStr === todayStr,
        isPast: dateStr < todayStr,
        isWeekend: dt.weekday >= 6,
        holidays: activeHolidays,
        cellsByKey: new Map(),
      };
      days.push(dayObj);
      weekDays.push(dayObj);
    }

    weeks.push({
      weekNumber: w + 1,
      weekMondayStr,
      weekLabel,
      days: weekDays,
    });
  }

  const dayMap = new Map(days.map((d) => [d.dateStr, d]));
  const assignedMemberIds = new Set();
  let hasAnyChild = false;
  let scheduledChoreCount = 0;

  for (const chore of chores) {
    if (Number(chore.active ?? 1) !== 1 || Number(chore.is_bonus ?? 0) === 1) continue;

    let schedule;
    let assignment;
    try {
      schedule = parseSchedule(chore.schedule_json);
      assignment = parseAssignment(chore.assignment_json);
    } catch {
      continue;
    }
    if (schedule.type === 'trigger' || schedule.type === 'bonus') continue;

    scheduledChoreCount += 1;

    const rawWindows = previewChoreNextWeeks(
      schedule,
      startMondayStr,
      anchorMondayStr,
      numWeeks,
      tz
    );
    if (rawWindows.length === 0) continue;

    const existingByPeriodKey = new Map();
    const occRows = assignment.type === 'alternate' ? occurrencesByChoreId.get(chore.id) || [] : [];
    if (assignment.type === 'alternate') {
      const rawWindowKeys = new Set(rawWindows.map((win) => win.periodKey));
      for (const row of occRows) {
        if (rawWindowKeys.has(row.period_key) && !existingByPeriodKey.has(row.period_key)) {
          existingByPeriodKey.set(row.period_key, {
            member_id: row.member_id,
            status: row.status,
          });
        }
      }
    }

    const activeWindows = rawWindows.filter(
      (win) =>
        existingByPeriodKey.has(win.periodKey) ||
        !shouldPauseChoreOnDate({ ...chore, schedule_type: schedule.type }, win.dateStr, holidays)
    );
    if (activeWindows.length === 0) continue;

    let hasPriorOpenAlternate = false;
    if (assignment.type === 'alternate') {
      const firstPeriodKey = activeWindows[0].periodKey;
      hasPriorOpenAlternate = occRows.some(
        (r) =>
          (r.status === 'open' || r.status === 'pending_approval') && r.period_key < firstPeriodKey
      );
    }

    const assigneeSets = resolvePreviewAssignees(assignment, activeWindows, {
      scheduleType: schedule.type,
      rotaOffset,
      rotationIndex: chore.rotation_index ?? 0,
      existingByPeriodKey,
      hasPriorOpenAlternate,
      todayStr,
    });

    for (let idx = 0; idx < activeWindows.length; idx += 1) {
      const win = activeWindows[idx];
      const dueDateStr = win.dueDt.toISODate();
      const targetDay = dayMap.get(dueDateStr);
      if (!targetDay) continue;

      const note = win.dateStr !== dueDateStr ? `from ${win.appearsDt.toFormat('ccc')}` : null;
      const item = {
        choreId: chore.id,
        title: chore.title,
        icon: chore.icon || '✅',
        note,
        scheduleType: schedule.type,
      };

      if (assignment.type === 'any_child') {
        const list = targetDay.cellsByKey.get('any_child') || [];
        list.push(item);
        targetDay.cellsByKey.set('any_child', list);
        hasAnyChild = true;
      } else {
        for (const memberId of assigneeSets[idx]) {
          const key = String(memberId);
          const list = targetDay.cellsByKey.get(key) || [];
          list.push(item);
          targetDay.cellsByKey.set(key, list);
          assignedMemberIds.add(memberId);
        }
      }
    }
  }

  let includedMembers = members.filter((m) => m.role === 'child' || assignedMemberIds.has(m.id));
  if (includedMembers.length === 0) {
    includedMembers = members;
  }

  const columns = includedMembers.map((m) => ({
    key: String(m.id),
    memberId: m.id,
    label: m.display_name,
    emoji: m.avatar_emoji || '',
    totalCount: 0,
  }));
  if (hasAnyChild) {
    columns.push({
      key: 'any_child',
      memberId: null,
      label: 'Any child',
      emoji: '🙋',
      totalCount: 0,
    });
  }

  for (const day of days) {
    day.cells = columns.map((col, colIdx) => {
      const items = day.cellsByKey.get(col.key) || [];
      columns[colIdx].totalCount += items.length;
      return items;
    });
    delete day.cellsByKey;
  }

  const lastDayDt = startMondayDt.plus({ days: numWeeks * 7 - 1 });
  const rangeFmt = startMondayDt.year !== lastDayDt.year ? 'ccc d LLL yyyy' : 'ccc d LLL';
  const rangeLabel = `${startMondayDt.toFormat(rangeFmt)} – ${lastDayDt.toFormat(rangeFmt)}`;

  return {
    columns,
    days,
    weeks,
    rangeLabel,
    scheduledChoreCount,
    numWeeks,
  };
}
