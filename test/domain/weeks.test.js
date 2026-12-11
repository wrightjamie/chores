import { describe, it, expect } from 'vitest';
import { DateTime } from 'luxon';
import {
  getWeekMonday,
  getWeekKey,
  getWeekIndex,
  getWeekDates,
  positiveMod,
} from '../../src/domain/weeks.js';

describe('weeks domain', () => {
  it('computes Monday 00:00 in Europe/London across week', () => {
    const wed = DateTime.fromISO('2026-12-16T14:30:00', { zone: 'Europe/London' });
    const sun = DateTime.fromISO('2026-12-20T23:59:59', { zone: 'Europe/London' });
    const mon = DateTime.fromISO('2026-12-21T00:00:00', { zone: 'Europe/London' });

    expect(getWeekKey(wed)).toBe('2026-12-14');
    expect(getWeekKey(sun)).toBe('2026-12-14');
    expect(getWeekKey(mon)).toBe('2026-12-21');
    expect(getWeekMonday(wed).hour).toBe(0);
    expect(getWeekMonday(wed).minute).toBe(0);
  });

  it('handles DST spring forward (last Sunday of March 2026) and fall back (last Sunday of October 2026) without week_index drift', () => {
    // 2026-03-29 is spring forward (clocks go forward 01:00 -> 02:00)
    // 2026-10-25 is fall back (clocks go back 02:00 -> 01:00)
    const anchor = '2026-01-05';
    const beforeSpring = getWeekIndex('2026-03-23T12:00:00', anchor);
    const springWeek = getWeekIndex('2026-03-29T22:00:00', anchor);
    const afterSpring = getWeekIndex('2026-03-30T08:00:00', anchor);

    expect(springWeek).toBe(beforeSpring);
    expect(afterSpring).toBe(beforeSpring + 1);

    const beforeFall = getWeekIndex('2026-10-19T12:00:00', anchor);
    const fallSunday = getWeekIndex('2026-10-25T23:00:00', anchor);
    const afterFall = getWeekIndex('2026-10-26T08:00:00', anchor);

    expect(fallSunday).toBe(beforeFall);
    expect(afterFall).toBe(beforeFall + 1);
  });

  it('does not break across 53-week years (2026 has 53 ISO weeks, 2027-W01 starts 2027-01-04)', () => {
    const anchor = '2026-12-14';
    expect(getWeekIndex('2026-12-28T10:00:00', anchor)).toBe(2);
    // 2026-12-28 is ISO week 53 of 2026; 2027-01-04 is ISO week 1 of 2027
    expect(getWeekIndex('2027-01-04T10:00:00', anchor)).toBe(3);
    // Parity strictly alternates 2 -> 3 (unlike ISO week parity which would be 53%2=1 -> 1%2=1)
    expect(getWeekIndex('2027-01-04T10:00:00', anchor) % 2).not.toBe(
      getWeekIndex('2026-12-28T10:00:00', anchor) % 2
    );
  });

  it('supports negative week_index before anchor and positiveMod', () => {
    expect(getWeekIndex('2026-12-07T10:00:00', '2026-12-14')).toBe(-1);
    expect(positiveMod(-1, 2)).toBe(1);
    expect(positiveMod(-3, 2)).toBe(1);
  });

  it('returns 7 dates Mon..Sun for getWeekDates', () => {
    expect(getWeekDates('2026-12-14')).toEqual([
      '2026-12-14',
      '2026-12-15',
      '2026-12-16',
      '2026-12-17',
      '2026-12-18',
      '2026-12-19',
      '2026-12-20',
    ]);
  });
});
