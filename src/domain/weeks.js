import { DateTime } from 'luxon';

export const DEFAULT_TZ = 'Europe/London';

/**
 * Positive modulo: always returns 0 .. m-1 even for negative n.
 * @param {number} n
 * @param {number} m
 */
export function positiveMod(n, m) {
  return ((n % m) + m) % m;
}

/**
 * Normalize a DateTime or ISO string to a Luxon DateTime in the given timezone.
 * @param {DateTime | string} input
 * @param {string} [tz]
 */
export function toZoneDateTime(input, tz = DEFAULT_TZ) {
  if (DateTime.isDateTime(input)) {
    return input.setZone(tz);
  }
  const dt = DateTime.fromISO(input, { zone: tz });
  if (!dt.isValid) {
    throw new Error(`Invalid date/time: ${String(input)}`);
  }
  return dt;
}

/**
 * Return the Monday 00:00:00 of the week containing `input` in Europe/London.
 * Week runs Monday 00:00 -> Sunday 23:59:59.
 * @param {DateTime | string} input
 * @param {string} [tz]
 */
export function getWeekMonday(input, tz = DEFAULT_TZ) {
  const dt = toZoneDateTime(input, tz);
  return dt.startOf('week');
}

/**
 * Return YYYY-MM-DD of Monday for the week containing `input`.
 * @param {DateTime | string} input
 * @param {string} [tz]
 */
export function getWeekKey(input, tz = DEFAULT_TZ) {
  return getWeekMonday(input, tz).toISODate();
}

/**
 * Compute whole weeks since `anchorMondayStr` (YYYY-MM-DD).
 * Uses UTC calendar-day arithmetic so DST 23h/25h days and 53-week years never drift.
 * @param {DateTime | string} input
 * @param {string} anchorMondayStr
 * @param {string} [tz]
 */
export function getWeekIndex(input, anchorMondayStr, tz = DEFAULT_TZ) {
  const mondayStr = getWeekKey(input, tz);
  const mondayUtc = DateTime.fromISO(mondayStr, { zone: 'utc' });
  const anchorUtc = DateTime.fromISO(anchorMondayStr, { zone: 'utc' });
  if (!anchorUtc.isValid) {
    throw new Error(`Invalid anchorMondayStr: ${anchorMondayStr}`);
  }
  const diffDays = Math.round(mondayUtc.diff(anchorUtc, 'days').days);
  return Math.floor(diffDays / 7);
}

/**
 * Return all 7 YYYY-MM-DD dates (Mon..Sun) for a week starting on `mondayStr`.
 * @param {string} mondayStr
 * @param {string} [tz]
 */
export function getWeekDates(mondayStr, tz = DEFAULT_TZ) {
  const start = DateTime.fromISO(mondayStr, { zone: tz }).startOf('day');
  if (!start.isValid) {
    throw new Error(`Invalid mondayStr: ${mondayStr}`);
  }
  const dates = [];
  for (let i = 0; i < 7; i += 1) {
    dates.push(start.plus({ days: i }).toISODate());
  }
  return dates;
}
