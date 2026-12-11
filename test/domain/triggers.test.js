import { describe, it, expect } from 'vitest';
import { computeTriggerLiveAt, resolveTriggerDeadline } from '../../src/domain/triggers.js';

describe('triggers domain', () => {
  it('computes live_at from fired_at + warning_minutes', () => {
    const live = computeTriggerLiveAt('2026-12-14T18:00:00', 2);
    expect(live.toFormat('HH:mm')).toBe('18:02');
  });

  it('resolves immediate, minutes, and time deadlines', () => {
    const liveAt = '2026-12-14T18:02:00';
    expect(resolveTriggerDeadline(liveAt, { mode: 'immediate' }).toFormat('HH:mm')).toBe('18:02');
    expect(resolveTriggerDeadline(liveAt, { mode: 'minutes', value: 45 }).toFormat('HH:mm')).toBe(
      '18:47'
    );
    // 20:00 today hasn't passed at 18:02
    const sameDay = resolveTriggerDeadline(liveAt, { mode: 'time', value: '20:00' });
    expect(sameDay.toISODate()).toBe('2026-12-14');
    expect(sameDay.toFormat('HH:mm')).toBe('20:00');
    // 17:00 already passed at 18:02 -> rolls to tomorrow
    const nextDay = resolveTriggerDeadline(liveAt, { mode: 'time', value: '17:00' });
    expect(nextDay.toISODate()).toBe('2026-12-15');
    expect(nextDay.toFormat('HH:mm')).toBe('17:00');
  });
});
