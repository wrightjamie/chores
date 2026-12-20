import { describe, it, expect } from 'vitest';
import {
  isNotificationHeld,
  shouldPauseChoreOnDate,
  shouldPauseOccurrenceWindow,
  computeHolidayEndDateFromReturnDate,
  computeReturnDateFromEndDate,
  computeEndDateUntilNextMonday,
} from '../../src/domain/holidays.js';

describe('holidays & school hours domain', () => {
  const quietHours = { start: '21:00', end: '06:30' };
  const schoolHours = { days: [1, 2, 3, 4, 5], start: '08:30', end: '15:30' };

  it('holds non-critical alerts during quiet hours (overnight wrap)', () => {
    expect(isNotificationHeld({ nowDt: '2026-12-14T22:00:00', quietHours, schoolHours })).toBe(
      true
    );
    expect(isNotificationHeld({ nowDt: '2026-12-15T06:00:00', quietHours, schoolHours })).toBe(
      true
    );
    expect(isNotificationHeld({ nowDt: '2026-12-15T06:30:00', quietHours, schoolHours })).toBe(
      false
    );
  });

  it('holds non-critical alerts during weekday school hours for attends_school=1 unless school_holiday active', () => {
    // Monday 10:00
    expect(
      isNotificationHeld({
        nowDt: '2026-12-14T10:00:00',
        memberAttendsSchool: 1,
        quietHours,
        schoolHours,
        holidays: [],
      })
    ).toBe(true);

    // Parent (attends_school=0) is not held
    expect(
      isNotificationHeld({
        nowDt: '2026-12-14T10:00:00',
        memberAttendsSchool: 0,
        quietHours,
        schoolHours,
        holidays: [],
      })
    ).toBe(false);

    // School holiday active -> bypasses suppression
    expect(
      isNotificationHeld({
        nowDt: '2026-12-14T10:00:00',
        memberAttendsSchool: 1,
        quietHours,
        schoolHours,
        holidays: [{ type: 'school_holiday', start_date: '2026-12-14', end_date: '2026-12-18' }],
      })
    ).toBe(false);

    // Critical alerts never held
    expect(
      isNotificationHeld({
        nowDt: '2026-12-14T10:00:00',
        critical: true,
        memberAttendsSchool: 1,
        quietHours,
        schoolHours,
      })
    ).toBe(false);
  });

  it('pauses chores according to chore_pause and school_holiday flags, never pausing trigger chores', () => {
    const holidays = [{ type: 'school_holiday', start_date: '2026-12-14', end_date: '2026-12-14' }];
    expect(
      shouldPauseChoreOnDate(
        { pause_on_holiday: 1, pause_on_school_holiday: 0 },
        '2026-12-14',
        holidays
      )
    ).toBe(false);
    expect(
      shouldPauseChoreOnDate(
        { pause_on_holiday: 1, pause_on_school_holiday: 1 },
        '2026-12-14',
        holidays
      )
    ).toBe(true);

    const pauseHolidays = [{ type: 'chore_pause', start_date: '2026-12-14', end_date: null }];
    expect(
      shouldPauseChoreOnDate(
        { pause_on_holiday: 1, schedule_type: 'daily' },
        '2026-12-25',
        pauseHolidays
      )
    ).toBe(true);
    expect(
      shouldPauseChoreOnDate(
        { pause_on_holiday: 1, schedule_type: 'trigger' },
        '2026-12-25',
        pauseHolidays
      )
    ).toBe(false);
  });

  it('pauses in-progress weekly occurrence windows when a mid-week chore_pause overlaps due date or today', () => {
    const midWeekPause = [
      { type: 'chore_pause', start_date: '2026-12-15', end_date: '2026-12-18' },
    ];
    // Weekly chore appeared Mon 14 Dec, due Thu 17 Dec; today is Tue 15 Dec
    expect(
      shouldPauseOccurrenceWindow(
        { pause_on_holiday: 1, schedule_type: 'every_n_weeks' },
        '2026-12-14',
        '2026-12-17',
        '2026-12-15',
        midWeekPause
      )
    ).toBe(true);

    // Trigger chore is never auto-paused
    expect(
      shouldPauseOccurrenceWindow(
        { pause_on_holiday: 1, schedule_type: 'trigger' },
        '2026-12-14',
        '2026-12-17',
        '2026-12-15',
        midWeekPause
      )
    ).toBe(false);

    // Non-overlapping pause next week does not cancel this week's chore
    const nextWeekPause = [
      { type: 'chore_pause', start_date: '2026-12-21', end_date: '2026-12-27' },
    ];
    expect(
      shouldPauseOccurrenceWindow(
        { pause_on_holiday: 1, schedule_type: 'every_n_weeks' },
        '2026-12-14',
        '2026-12-17',
        '2026-12-15',
        nextWeekPause
      )
    ).toBe(false);
  });

  it('converts return-to-school date to inclusive end_date and back', () => {
    expect(computeHolidayEndDateFromReturnDate('2026-12-21')).toBe('2026-12-20');
    expect(computeReturnDateFromEndDate('2026-12-20')).toBe('2026-12-21');
    expect(computeReturnDateFromEndDate(null)).toBeNull();
  });

  it('computes inclusive end_date until next Monday across weekdays and Sunday', () => {
    // Mon 2026-12-14 -> Sun 2026-12-20
    expect(computeEndDateUntilNextMonday('2026-12-14T10:00:00')).toBe('2026-12-20');
    // Wed 2026-12-16 -> Sun 2026-12-20
    expect(computeEndDateUntilNextMonday('2026-12-16T10:00:00')).toBe('2026-12-20');
    // Fri 2026-12-18 -> Sun 2026-12-20
    expect(computeEndDateUntilNextMonday('2026-12-18T10:00:00')).toBe('2026-12-20');
    // Sun 2026-12-20 -> Sun 2026-12-20
    expect(computeEndDateUntilNextMonday('2026-12-20T10:00:00')).toBe('2026-12-20');
  });
});
