import { DateTime } from 'luxon';

export const HEX_COLOUR_REGEX = /^#[0-9a-fA-F]{6}$/;
export const HHMM_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/;
export const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
export const USERNAME_REGEX = /^[a-z0-9_.-]+$/;

/**
 * Check whether a value is a strict 6-digit hex colour (#rrggbb).
 * @param {unknown} val
 */
export function isValidHexColour(val) {
  return typeof val === 'string' && HEX_COLOUR_REGEX.test(val.trim());
}

/**
 * Return a trimmed valid 6-digit hex colour or fallback.
 * @param {unknown} val
 * @param {string} [fallback]
 */
export function sanitizeHexColour(val, fallback = '#3b82f6') {
  return isValidHexColour(val) ? val.trim() : fallback;
}

/**
 * Check whether a value is a strict 24-hour HH:MM time string.
 * @param {unknown} val
 */
export function isValidHHMM(val) {
  return typeof val === 'string' && HHMM_REGEX.test(val);
}

/**
 * Check whether a value is a calendar-valid YYYY-MM-DD ISO date string.
 * @param {unknown} val
 */
export function isValidIsoDate(val) {
  if (typeof val !== 'string' || !ISO_DATE_REGEX.test(val)) return false;
  const dt = DateTime.fromISO(val, { zone: 'utc' });
  return dt.isValid && dt.toISODate() === val;
}

/**
 * Check whether a value is a positive safe integer.
 * @param {unknown} val
 */
export function isPositiveInt(val) {
  return Number.isInteger(val) && val > 0;
}

/**
 * Check whether an error is a SQLite UNIQUE constraint violation.
 * @param {any} err
 */
export function isSqliteUniqueError(err) {
  return (
    err?.code === 'SQLITE_CONSTRAINT_UNIQUE' ||
    (typeof err?.message === 'string' && err.message.includes('UNIQUE constraint failed'))
  );
}
