import { z } from 'zod';
import { DEFAULT_TZ, toZoneDateTime } from './weeks.js';

const hhmmRegex = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const triggerDeadlineSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('immediate'),
  }),
  z.object({
    mode: z.literal('minutes'),
    value: z.number().int().min(1).max(1440),
  }),
  z.object({
    mode: z.literal('time'),
    value: z.string().regex(hhmmRegex, 'Invalid HH:MM time'),
  }),
]);

/**
 * Parse and validate trigger deadline_json.
 * @param {string | object} input
 */
export function parseTriggerDeadline(input) {
  const raw = typeof input === 'string' ? JSON.parse(input) : input;
  return triggerDeadlineSchema.parse(raw);
}

/**
 * Compute live_at DateTime from firedAt + warningMinutes.
 * @param {import('luxon').DateTime | string} firedAt
 * @param {number} warningMinutes
 * @param {string} [tz]
 */
export function computeTriggerLiveAt(firedAt, warningMinutes = 0, tz = DEFAULT_TZ) {
  const dt = toZoneDateTime(firedAt, tz);
  return dt.plus({ minutes: Math.max(0, Number(warningMinutes) || 0) });
}

/**
 * Resolve the due_at DateTime for a trigger run going live at `liveAt`.
 * - immediate: due_at == live_at
 * - minutes: due_at == live_at + value minutes
 * - time: HH:MM today in Europe/London, or tomorrow if that time has already passed (<= live_at)
 *
 * @param {import('luxon').DateTime | string} liveAt
 * @param {string | object} deadlineInput
 * @param {string} [tz]
 */
export function resolveTriggerDeadline(liveAt, deadlineInput, tz = DEFAULT_TZ) {
  const liveDt = toZoneDateTime(liveAt, tz);
  const deadline = parseTriggerDeadline(deadlineInput);

  if (deadline.mode === 'immediate') {
    return liveDt;
  }
  if (deadline.mode === 'minutes') {
    return liveDt.plus({ minutes: deadline.value });
  }

  const [hour, minute] = deadline.value.split(':').map(Number);
  let target = liveDt.set({ hour, minute, second: 0, millisecond: 0 });
  if (target.toMillis() <= liveDt.toMillis()) {
    target = target.plus({ days: 1 });
  }
  return target;
}
