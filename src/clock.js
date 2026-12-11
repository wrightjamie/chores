import { DateTime } from 'luxon';

/**
 * Create a controllable clock for Europe/London (or configured TZ).
 * All "now" access in the app goes through this clock so tests can freeze/advance time.
 * @param {{ tz?: string, fixed?: string | Date | DateTime | null }} [options]
 */
export function createClock({ tz = 'Europe/London', fixed = null } = {}) {
  let fixedMs = null;

  function toMs(value) {
    if (value == null) return null;
    if (DateTime.isDateTime(value)) return value.toMillis();
    if (value instanceof Date) return value.getTime();
    if (typeof value === 'number') return value;
    if (typeof value === 'string') {
      const dt = DateTime.fromISO(value, { zone: tz });
      if (!dt.isValid) {
        throw new Error(`Invalid ISO date string for clock: ${value}`);
      }
      return dt.toMillis();
    }
    throw new Error(`Unsupported clock value: ${String(value)}`);
  }

  if (fixed != null) {
    fixedMs = toMs(fixed);
  }

  return {
    tz,
    now() {
      const ms = fixedMs ?? Date.now();
      return DateTime.fromMillis(ms, { zone: tz });
    },
    nowUtc() {
      const ms = fixedMs ?? Date.now();
      return DateTime.fromMillis(ms, { zone: 'utc' });
    },
    nowIso() {
      const ms = fixedMs ?? Date.now();
      return DateTime.fromMillis(ms, { zone: 'utc' }).toISO();
    },
    nowMillis() {
      return fixedMs ?? Date.now();
    },
    setFixed(value) {
      fixedMs = toMs(value);
    },
    advance(durationObj) {
      const base = this.now();
      fixedMs = base.plus(durationObj).toMillis();
    },
    reset() {
      fixedMs = null;
    },
  };
}

export const systemClock = createClock();
