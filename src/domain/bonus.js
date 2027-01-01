import { DateTime } from 'luxon';

export const DEFAULT_BONUS_EXPIRY_MINUTES = 120;
export const MIN_BONUS_EXPIRY_MINUTES = 5;
export const MAX_BONUS_EXPIRY_MINUTES = 1440;

/**
 * Validate whether raw input is an integer number of minutes in [5, 1440].
 * Rejects null, undefined, booleans, empty strings, floats, and out-of-range values.
 * @param {unknown} raw
 */
export function isValidBonusExpiryMinutes(raw) {
  if (raw === null || raw === undefined || typeof raw === 'boolean') return false;
  if (typeof raw === 'string' && raw.trim() === '') return false;
  const num = Number(raw);
  return (
    Number.isInteger(num) && num >= MIN_BONUS_EXPIRY_MINUTES && num <= MAX_BONUS_EXPIRY_MINUTES
  );
}

/**
 * Parse a bonus expiry minutes value safely, falling back to default (120).
 * @param {unknown} raw
 * @param {number} [fallback]
 */
export function parseBonusExpiryMinutes(raw, fallback = DEFAULT_BONUS_EXPIRY_MINUTES) {
  return isValidBonusExpiryMinutes(raw) ? Number(raw) : fallback;
}

/**
 * Resolve the effective expiry minutes for a bonus chore, preferring per-chore override
 * over the global default setting.
 * @param {{ bonus_expiry_minutes?: unknown } | null | undefined} chore
 * @param {number} [globalMinutes]
 */
export function resolveBonusExpiryMinutes(chore, globalMinutes = DEFAULT_BONUS_EXPIRY_MINUTES) {
  if (isValidBonusExpiryMinutes(chore?.bonus_expiry_minutes)) {
    return Number(chore.bonus_expiry_minutes);
  }
  return parseBonusExpiryMinutes(globalMinutes, DEFAULT_BONUS_EXPIRY_MINUTES);
}

/**
 * Compute UTC ISO expiration timestamp for a newly opened bonus offer.
 * `expirySpec` may be `'eod'` (end of local day, clamped to at least +5m from now)
 * or a minutes value (5..1440).
 * @param {DateTime} nowDt
 * @param {string | number | null | undefined} expirySpec
 * @param {string} [tz]
 */
export function computeBonusExpiresAt(nowDt, expirySpec, tz = 'Europe/London') {
  if (expirySpec === 'eod') {
    const eod = nowDt.setZone(tz).endOf('day');
    const minDt = nowDt.plus({ minutes: MIN_BONUS_EXPIRY_MINUTES });
    return (eod < minDt ? minDt : eod).toUTC().toISO();
  }
  const mins = parseBonusExpiryMinutes(expirySpec, DEFAULT_BONUS_EXPIRY_MINUTES);
  return nowDt.toUTC().plus({ minutes: mins }).toISO();
}

/**
 * Compute UTC ISO due_at timestamp for a claimed bonus occurrence.
 * Uses the later of end-of-local-day and the offer's expires_at so a child who claims
 * near midnight or with a longer expiry still has time to finish it.
 * @param {DateTime} nowDt
 * @param {string | null | undefined} [offerExpiresAtIso]
 * @param {string} [tz]
 */
export function computeClaimedBonusDueAt(nowDt, offerExpiresAtIso = null, tz = 'Europe/London') {
  const endOfDayDt = nowDt.setZone(tz).endOf('day').toUTC();
  if (offerExpiresAtIso) {
    const expDt = DateTime.fromISO(offerExpiresAtIso, { zone: 'utc' });
    if (expDt.isValid && expDt > endOfDayDt) {
      return expDt.toISO();
    }
  }
  return endOfDayDt.toISO();
}

/**
 * Determine whether a bonus offer has expired as of `nowIso`.
 * @param {{ status?: string, expires_at?: string | null } | null | undefined} offer
 * @param {string} nowIso
 */
export function isBonusOfferExpired(offer, nowIso) {
  if (!offer) return false;
  if (offer.status === 'expired') return true;
  if (offer.expires_at) {
    const expMs = Date.parse(offer.expires_at);
    const nowMs = Date.parse(nowIso);
    if (Number.isFinite(expMs) && Number.isFinite(nowMs)) {
      return expMs <= nowMs;
    }
  }
  return false;
}

/**
 * Format an expiry duration in minutes cleanly (e.g. 30 -> "30m", 60 -> "1h", 90 -> "1h 30m").
 * @param {number | string | null | undefined} minutes
 */
export function formatExpiryDuration(minutes) {
  const total = parseBonusExpiryMinutes(minutes, DEFAULT_BONUS_EXPIRY_MINUTES);
  const hours = Math.floor(total / 60);
  const mins = total % 60;
  if (hours === 0) return `${mins}m`;
  if (mins === 0) return `${hours}h`;
  return `${hours}h ${mins}m`;
}
