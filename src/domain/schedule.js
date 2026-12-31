import { DateTime } from 'luxon';
import { z } from 'zod';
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
