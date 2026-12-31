import { describe, it, expect } from 'vitest';
import {
  generateScheduleWindowsForWeek,
  parseSchedule,
  previewChoreNextWeeks,
} from '../../src/domain/schedule.js';

describe('schedule domain', () => {
  it('generates weekday-only daily chores from today through Sunday', () => {
    const schedule = {
      type: 'daily',
      days: [1, 2, 3, 4, 5],
      appears: '06:00',
      due: '07:00',
    };
    // Wednesday 2026-12-16 -> should generate Wed, Thu, Fri only (not Mon/Tue, not Sat/Sun)
    const windows = generateScheduleWindowsForWeek(
      schedule,
      '2026-12-14',
      '2026-12-14',
      '2026-12-16'
    );
    expect(windows.map((w) => w.periodKey)).toEqual(['2026-12-16', '2026-12-17', '2026-12-18']);
    expect(windows[0].appearsDt.toFormat('HH:mm')).toBe('06:00');
    expect(windows[0].dueDt.toFormat('HH:mm')).toBe('07:00');
  });

  it('allows appears == due (overdue the moment it appears)', () => {
    const schedule = {
      type: 'daily',
      days: [1],
      appears: '07:00',
      due: '07:00',
    };
    const parsed = parseSchedule(schedule);
    expect(parsed.appears).toBe('07:00');

    expect(() =>
      parseSchedule({ type: 'daily', days: [1], appears: '08:00', due: '07:00' })
    ).toThrow();
  });

  it('generates every_n_weeks with interval and week_offset', () => {
    const schedule = {
      type: 'every_n_weeks',
      interval: 2,
      week_offset: 1,
      appears: { day: 1, time: '00:00' },
      due: { day: 4, time: '19:00' },
    };
    const anchor = '2026-12-14'; // week_index 0

    // Week 0: (0 - 1) mod 2 = 1 != 0 -> inactive
    expect(generateScheduleWindowsForWeek(schedule, '2026-12-14', anchor)).toHaveLength(0);

    // Week 1: (1 - 1) mod 2 = 0 -> active
    const w1 = generateScheduleWindowsForWeek(schedule, '2026-12-21', anchor);
    expect(w1).toHaveLength(1);
    expect(w1[0].periodKey).toBe('2026-12-21');
    expect(w1[0].dueDt.toISODate()).toBe('2026-12-24');
    expect(w1[0].dueDt.toFormat('HH:mm')).toBe('19:00');
  });

  it('resolves DST changeover local times accurately in Europe/London', () => {
    // 2026-03-29 is DST start (BST = UTC+1)
    // Week starting 2026-03-23 has Thu 2026-03-26 (GMT, UTC+0) and Sun 2026-03-29 (BST, UTC+1 after 01:00)
    const schedule = {
      type: 'daily',
      days: [1, 7],
      appears: '06:00',
      due: '19:00',
    };
    const windows = generateScheduleWindowsForWeek(schedule, '2026-03-23', '2026-03-23');
    // Monday 2026-03-23 06:00 GMT == 06:00 UTC
    expect(windows[0].appearsAt).toBe('2026-03-23T06:00:00.000Z');
    // Sunday 2026-03-29 06:00 BST == 05:00 UTC
    expect(windows[1].appearsAt).toBe('2026-03-29T05:00:00.000Z');

    // Fall back: 2026-10-25 (GMT resumes at 02:00 BST -> 01:00 GMT)
    const fallWindows = generateScheduleWindowsForWeek(schedule, '2026-10-19', '2026-10-19');
    // Mon 2026-10-19 06:00 BST == 05:00 UTC
    expect(fallWindows[0].appearsAt).toBe('2026-10-19T05:00:00.000Z');
    // Sun 2026-10-25 06:00 GMT == 06:00 UTC
    expect(fallWindows[1].appearsAt).toBe('2026-10-25T06:00:00.000Z');
  });

  it('previews next 4 weeks and returns empty for trigger and bonus chores', () => {
    expect(previewChoreNextWeeks({ type: 'trigger' }, '2026-12-14', '2026-12-14', 4)).toEqual([]);
    expect(previewChoreNextWeeks({ type: 'bonus' }, '2026-12-14', '2026-12-14', 4)).toEqual([]);
    expect(generateScheduleWindowsForWeek({ type: 'bonus' }, '2026-12-14', '2026-12-14')).toEqual(
      []
    );
    const preview = previewChoreNextWeeks(
      {
        type: 'every_n_weeks',
        interval: 2,
        week_offset: 0,
        appears: { day: 1, time: '00:00' },
        due: { day: 4, time: '19:00' },
      },
      '2026-12-14',
      '2026-12-14',
      4
    );
    expect(preview.map((p) => p.weekMondayStr)).toEqual(['2026-12-14', '2026-12-28']);
  });
});
