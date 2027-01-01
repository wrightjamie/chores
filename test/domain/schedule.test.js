import { describe, it, expect } from 'vitest';
import {
  buildFamilyScheduleGrid,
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

  describe('buildFamilyScheduleGrid', () => {
    const members = [
      { id: 1, display_name: 'Dad', role: 'parent', avatar_emoji: '👨' },
      { id: 2, display_name: 'Mum', role: 'parent', avatar_emoji: '👩' },
      { id: 3, display_name: 'Son', role: 'child', avatar_emoji: '👦' },
      { id: 4, display_name: 'Daughter', role: 'child', avatar_emoji: '👧' },
    ];

    it('builds 10 weeks / 70 calendar days with isToday, isPast, and cross-year rangeLabel', () => {
      const grid = buildFamilyScheduleGrid({
        chores: [],
        members,
        startMondayStr: '2026-12-14',
        anchorMondayStr: '2026-12-14',
        todayStr: '2026-12-16',
        numWeeks: 10,
      });

      expect(grid.weeks).toHaveLength(10);
      expect(grid.days).toHaveLength(70);
      expect(grid.days[0].dateStr).toBe('2026-12-14');
      expect(grid.days[0].isPast).toBe(true);
      expect(grid.days[0].isToday).toBe(false);
      expect(grid.days[2].dateStr).toBe('2026-12-16');
      expect(grid.days[2].isToday).toBe(true);
      expect(grid.days[2].isPast).toBe(false);
      expect(grid.days[5].isWeekend).toBe(true);
      expect(grid.days[69].dateStr).toBe('2027-02-21');
      expect(grid.rangeLabel).toBe('Mon 14 Dec 2026 – Sun 21 Feb 2027');
      expect(grid.weeks[3].weekLabel).toBe('Week 4 · w/c 4 Jan 2027');
    });

    it('places multi-day weekly chores on due day with from-day note and daily chores without note', () => {
      const chores = [
        {
          id: 10,
          title: 'Take out bin',
          icon: '🗑️',
          active: 1,
          is_bonus: 0,
          rotation_index: 0,
          pause_on_holiday: 1,
          pause_on_school_holiday: 0,
          assignment_json: JSON.stringify({ type: 'member', member_id: 3 }),
          schedule_json: JSON.stringify({
            type: 'every_n_weeks',
            interval: 1,
            week_offset: 0,
            appears: { day: 1, time: '07:00' },
            due: { day: 4, time: '19:00' },
          }),
        },
        {
          id: 11,
          title: 'Tidy shoes',
          icon: '👟',
          active: 1,
          is_bonus: 0,
          rotation_index: 0,
          pause_on_holiday: 1,
          pause_on_school_holiday: 0,
          assignment_json: JSON.stringify({ type: 'member', member_id: 4 }),
          schedule_json: JSON.stringify({
            type: 'daily',
            days: [1],
            appears: '06:00',
            due: '07:00',
          }),
        },
      ];

      const grid = buildFamilyScheduleGrid({
        chores,
        members,
        startMondayStr: '2026-12-14',
        anchorMondayStr: '2026-12-14',
        todayStr: '2026-12-14',
        numWeeks: 2,
      });

      const mon = grid.days.find((d) => d.dateStr === '2026-12-14');
      const thu = grid.days.find((d) => d.dateStr === '2026-12-17');
      expect(mon.cells[0]).toEqual([]);
      expect(mon.cells[1]).toEqual([
        expect.objectContaining({ choreId: 11, title: 'Tidy shoes', note: null }),
      ]);
      expect(thu.cells[0]).toEqual([
        expect.objectContaining({ choreId: 10, title: 'Take out bin', note: 'from Mon' }),
      ]);
    });

    it('handles rotate_weekly (with rotaOffset) and alternate (respecting done/open occurrences)', () => {
      const chores = [
        {
          id: 20,
          title: 'Dishwasher',
          icon: '🍽️',
          active: 1,
          is_bonus: 0,
          rotation_index: 0,
          pause_on_holiday: 1,
          pause_on_school_holiday: 0,
          assignment_json: JSON.stringify({
            type: 'rotate_weekly',
            member_ids: [3, 4],
            week_offset: 0,
          }),
          schedule_json: JSON.stringify({
            type: 'daily',
            days: [1],
            appears: '06:00',
            due: '07:00',
          }),
        },
        {
          id: 21,
          title: 'Bathroom bin',
          icon: '🧺',
          active: 1,
          is_bonus: 0,
          rotation_index: 1,
          pause_on_holiday: 1,
          pause_on_school_holiday: 0,
          assignment_json: JSON.stringify({ type: 'alternate', member_ids: [3, 4] }),
          schedule_json: JSON.stringify({
            type: 'every_n_weeks',
            interval: 1,
            week_offset: 0,
            appears: { day: 1, time: '07:00' },
            due: { day: 4, time: '19:00' },
          }),
        },
      ];

      const occurrencesByChoreId = new Map([
        [21, [{ period_key: '2026-12-14', member_id: 3, status: 'done' }]],
      ]);

      const grid = buildFamilyScheduleGrid({
        chores,
        members,
        occurrencesByChoreId,
        startMondayStr: '2026-12-14',
        anchorMondayStr: '2026-12-14',
        todayStr: '2026-12-14',
        rotaOffset: 1,
        numWeeks: 2,
      });

      // rotate_weekly flipped by rotaOffset=1: week 1 -> Daughter, week 2 -> Son
      const mon1 = grid.days.find((d) => d.dateStr === '2026-12-14');
      const mon2 = grid.days.find((d) => d.dateStr === '2026-12-21');
      expect(mon1.cells[1].map((c) => c.title)).toEqual(['Dishwasher']);
      expect(mon2.cells[0].map((c) => c.title)).toEqual(['Dishwasher']);

      // alternate keeps done Son on week 1, next is Daughter on week 2 (rotation_index=1)
      const thu1 = grid.days.find((d) => d.dateStr === '2026-12-17');
      const thu2 = grid.days.find((d) => d.dateStr === '2026-12-24');
      expect(thu1.cells[0].map((c) => c.title)).toEqual(['Bathroom bin']);
      expect(thu2.cells[1].map((c) => c.title)).toEqual(['Bathroom bin']);
    });

    it('pauses chores during holidays without skipping alternate turns', () => {
      const chores = [
        {
          id: 30,
          title: 'Hoover stairs',
          icon: '🧹',
          active: 1,
          is_bonus: 0,
          rotation_index: 0,
          pause_on_holiday: 1,
          pause_on_school_holiday: 0,
          assignment_json: JSON.stringify({ type: 'alternate', member_ids: [3, 4] }),
          schedule_json: JSON.stringify({
            type: 'every_n_weeks',
            interval: 1,
            week_offset: 0,
            appears: { day: 1, time: '07:00' },
            due: { day: 4, time: '19:00' },
          }),
        },
      ];
      const holidays = [
        {
          type: 'chore_pause',
          label: 'Away on holiday',
          start_date: '2026-12-21',
          end_date: '2026-12-27',
        },
      ];

      const grid = buildFamilyScheduleGrid({
        chores,
        members,
        holidays,
        startMondayStr: '2026-12-14',
        anchorMondayStr: '2026-12-14',
        todayStr: '2026-12-14',
        numWeeks: 3,
      });

      const thu1 = grid.days.find((d) => d.dateStr === '2026-12-17');
      const thu2 = grid.days.find((d) => d.dateStr === '2026-12-24');
      const thu3 = grid.days.find((d) => d.dateStr === '2026-12-31');

      expect(thu1.cells[0].map((c) => c.title)).toEqual(['Hoover stairs']);
      expect(thu2.holidays).toEqual([{ type: 'chore_pause', label: 'Away on holiday' }]);
      expect(thu2.cells[0]).toEqual([]);
      expect(thu2.cells[1]).toEqual([]);
      // Week 3 gets Daughter (did NOT skip over holiday week)
      expect(thu3.cells[1].map((c) => c.title)).toEqual(['Hoover stairs']);
    });

    it('includes assigned parents and any_child column only when needed, and ignores inactive/bonus/trigger chores', () => {
      const chores = [
        {
          id: 40,
          title: 'Parent chore',
          icon: '☕',
          active: 1,
          is_bonus: 0,
          assignment_json: JSON.stringify({ type: 'member', member_id: 1 }),
          schedule_json: JSON.stringify({
            type: 'daily',
            days: [1],
            appears: '07:00',
            due: '08:00',
          }),
        },
        {
          id: 41,
          title: 'Shared task',
          icon: '✨',
          active: 1,
          is_bonus: 0,
          assignment_json: JSON.stringify({ type: 'any_child' }),
          schedule_json: JSON.stringify({
            type: 'daily',
            days: [2],
            appears: '07:00',
            due: '18:00',
          }),
        },
        {
          id: 42,
          title: 'Inactive chore',
          active: 0,
          is_bonus: 0,
          assignment_json: JSON.stringify({ type: 'member', member_id: 2 }),
          schedule_json: JSON.stringify({
            type: 'daily',
            days: [1],
            appears: '07:00',
            due: '08:00',
          }),
        },
        {
          id: 43,
          title: 'Bonus chore',
          active: 1,
          is_bonus: 1,
          assignment_json: JSON.stringify({ type: 'any_child' }),
          schedule_json: JSON.stringify({ type: 'bonus' }),
        },
        {
          id: 44,
          title: 'Trigger chore',
          active: 1,
          is_bonus: 0,
          assignment_json: JSON.stringify({ type: 'member', member_id: 2 }),
          schedule_json: JSON.stringify({ type: 'trigger' }),
        },
      ];

      const grid = buildFamilyScheduleGrid({
        chores,
        members,
        startMondayStr: '2026-12-14',
        anchorMondayStr: '2026-12-14',
        todayStr: '2026-12-14',
        numWeeks: 1,
      });

      expect(grid.scheduledChoreCount).toBe(2);
      expect(grid.columns.map((c) => c.label)).toEqual(['Dad', 'Son', 'Daughter', 'Any child']);
      expect(grid.columns.map((c) => c.totalCount)).toEqual([1, 0, 0, 1]);
    });
  });
});
