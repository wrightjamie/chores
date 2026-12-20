import { DateTime } from 'luxon';
import { DEFAULT_TZ, toZoneDateTime } from './weeks.js';

/**
 * Check if a YYYY-MM-DD date falls within a holiday's inclusive [start_date, end_date].
 * When end_date is null, the holiday is open-ended ("until resumed").
 * @param {string} dateStr
 * @param {{ start_date: string, end_date?: string | null }} holiday
 */
export function isDateInHoliday(dateStr, holiday) {
  if (!holiday || !holiday.start_date) return false;
  if (dateStr < holiday.start_date) return false;
  if (holiday.end_date != null && dateStr > holiday.end_date) return false;
  return true;
}

/**
 * Filter holidays active on `dateStr`.
 * @param {string} dateStr
 * @param {Array<{ type: string, start_date: string, end_date?: string | null }>} holidays
 */
export function getActiveHolidays(dateStr, holidays) {
  return holidays.filter((h) => isDateInHoliday(dateStr, h));
}

/**
 * Whether a chore should be paused on `dateStr` given active holidays.
 * Trigger chores are never auto-paused by holidays (parents fire them explicitly).
 * @param {{ pause_on_holiday?: number | boolean, pause_on_school_holiday?: number | boolean, schedule_type?: string }} chore
 * @param {string} dateStr
 * @param {Array<{ type: string, start_date: string, end_date?: string | null }>} holidays
 */
export function shouldPauseChoreOnDate(chore, dateStr, holidays) {
  if (chore.schedule_type === 'trigger') return false;
  const active = getActiveHolidays(dateStr, holidays);
  for (const h of active) {
    if (h.type === 'chore_pause' && Number(chore.pause_on_holiday ?? 1) === 1) {
      return true;
    }
    if (h.type === 'school_holiday' && Number(chore.pause_on_school_holiday ?? 0) === 1) {
      return true;
    }
  }
  return false;
}

/**
 * Whether an open occurrence spanning [appearsDateStr, dueDateStr] should be paused
 * given active holidays and `todayStr`. Trigger chores are never auto-paused.
 *
 * @param {{ pause_on_holiday?: number | boolean, pause_on_school_holiday?: number | boolean, schedule_type?: string }} chore
 * @param {string} appearsDateStr YYYY-MM-DD
 * @param {string} dueDateStr YYYY-MM-DD
 * @param {string} todayStr YYYY-MM-DD
 * @param {Array<{ type: string, start_date: string, end_date?: string | null }>} holidays
 */
export function shouldPauseOccurrenceWindow(chore, appearsDateStr, dueDateStr, todayStr, holidays) {
  if (chore.schedule_type === 'trigger') return false;
  if (shouldPauseChoreOnDate(chore, appearsDateStr, holidays)) return true;
  if (shouldPauseChoreOnDate(chore, dueDateStr, holidays)) return true;
  if (appearsDateStr <= todayStr && todayStr <= dueDateStr) {
    if (shouldPauseChoreOnDate(chore, todayStr, holidays)) return true;
  }
  return false;
}

/**
 * Convert HH:MM string to minutes since midnight.
 * @param {string} hhmm
 */
export function timeToMinutes(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

/**
 * Check if `dt` falls within [start, end) time window. Supports overnight wrap (e.g. 21:00 -> 06:30).
 * @param {import('luxon').DateTime | string} inputDt
 * @param {string} startHHMM
 * @param {string} endHHMM
 * @param {string} [tz]
 */
export function isInTimeWindow(inputDt, startHHMM, endHHMM, tz = DEFAULT_TZ) {
  const dt = toZoneDateTime(inputDt, tz);
  const mins = dt.hour * 60 + dt.minute;
  const start = timeToMinutes(startHHMM);
  const end = timeToMinutes(endHHMM);

  if (start === end) return false;
  if (start < end) {
    return mins >= start && mins < end;
  }
  // Overnight wrap (e.g. 21:00 -> 06:30)
  return mins >= start || mins < end;
}

/**
 * Check if `dt` is inside quiet hours (default 21:00 - 06:30).
 * @param {import('luxon').DateTime | string} inputDt
 * @param {{ start: string, end: string }} quietHours
 * @param {string} [tz]
 */
export function isInQuietHours(
  inputDt,
  quietHours = { start: '21:00', end: '06:30' },
  tz = DEFAULT_TZ
) {
  if (!quietHours?.start || !quietHours?.end) return false;
  return isInTimeWindow(inputDt, quietHours.start, quietHours.end, tz);
}

/**
 * Check if `dt` is inside weekday school hours (default Mon-Fri 08:30 - 15:30).
 * @param {import('luxon').DateTime | string} inputDt
 * @param {{ days?: number[], start: string, end: string }} schoolHours
 * @param {string} [tz]
 */
export function isInSchoolHours(
  inputDt,
  schoolHours = { days: [1, 2, 3, 4, 5], start: '08:30', end: '15:30' },
  tz = DEFAULT_TZ
) {
  const dt = toZoneDateTime(inputDt, tz);
  const days = schoolHours?.days ?? [1, 2, 3, 4, 5];
  if (!days.includes(dt.weekday)) return false;
  return isInTimeWindow(dt, schoolHours.start, schoolHours.end, tz);
}

/**
 * Determine whether a notification should be held right now.
 * Critical notifications (trigger warnings, trigger live, parent completion/QC alerts,
 * QC approve/reject, unlock, webhook failure) are NEVER held.
 * Non-critical alerts (appear, reminder, overdue) are held during quiet hours,
 * and during weekday school hours for members with attends_school = 1 unless a school_holiday is active.
 *
 * @param {{
 *   nowDt: import('luxon').DateTime | string,
 *   critical?: boolean,
 *   memberAttendsSchool?: boolean | number,
 *   quietHours?: { start: string, end: string },
 *   schoolHours?: { days?: number[], start: string, end: string },
 *   holidays?: Array<{ type: string, start_date: string, end_date?: string | null }>,
 *   tz?: string,
 * }} params
 */
export function isNotificationHeld({
  nowDt,
  critical = false,
  memberAttendsSchool = false,
  quietHours = { start: '21:00', end: '06:30' },
  schoolHours = { days: [1, 2, 3, 4, 5], start: '08:30', end: '15:30' },
  holidays = [],
  tz = DEFAULT_TZ,
}) {
  if (critical) return false;

  const dt = toZoneDateTime(nowDt, tz);
  if (isInQuietHours(dt, quietHours, tz)) {
    return true;
  }

  if (Number(memberAttendsSchool) === 1) {
    const todayStr = dt.toISODate();
    const hasSchoolHoliday = holidays.some(
      (h) => h.type === 'school_holiday' && isDateInHoliday(todayStr, h)
    );
    if (!hasSchoolHoliday && isInSchoolHours(dt, schoolHours, tz)) {
      return true;
    }
  }

  return false;
}

/**
 * Convert a "Return to school on..." date (exclusive) to inclusive end_date = returnDate - 1 day.
 * @param {string} returnDateStr YYYY-MM-DD
 */
export function computeHolidayEndDateFromReturnDate(returnDateStr) {
  const dt = DateTime.fromISO(returnDateStr, { zone: 'utc' });
  if (!dt.isValid) throw new Error(`Invalid returnDateStr: ${returnDateStr}`);
  return dt.minus({ days: 1 }).toISODate();
}

/**
 * Convert an inclusive holiday end_date to the display "returns on" date = end_date + 1 day.
 * @param {string | null} endDateStr
 */
export function computeReturnDateFromEndDate(endDateStr) {
  if (!endDateStr) return null;
  const dt = DateTime.fromISO(endDateStr, { zone: 'utc' });
  if (!dt.isValid) return null;
  return dt.plus({ days: 1 }).toISODate();
}

/**
 * Compute inclusive end_date (upcoming Sunday) so the pause/holiday runs until next Monday.
 * Mon (1) -> +6 days (Sun), Tue (2) -> +5 days, ..., Sun (7) -> +0 days (today).
 * @param {import('luxon').DateTime | string} inputDt
 * @param {string} [tz]
 */
export function computeEndDateUntilNextMonday(inputDt, tz = DEFAULT_TZ) {
  const dt = toZoneDateTime(inputDt, tz).startOf('day');
  const daysToNextMonday = 8 - dt.weekday;
  return dt.plus({ days: daysToNextMonday - 1 }).toISODate();
}
