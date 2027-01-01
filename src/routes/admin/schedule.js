import { getSetting } from '../../db/index.js';
import { buildFamilyScheduleGrid } from '../../domain/schedule.js';
import { getWeekKey } from '../../domain/weeks.js';
import { requireParent } from '../helpers.js';

export function registerAdminScheduleRoutes(app, { db, clock }) {
  app.get('/admin/schedule', { preHandler: requireParent }, async (_request, reply) => {
    const members = db.prepare('SELECT * FROM members ORDER BY role ASC, sort_order ASC').all();
    const chores = db
      .prepare(
        'SELECT * FROM chores WHERE active = 1 AND is_bonus = 0 ORDER BY sort_order ASC, id ASC'
      )
      .all();
    const holidays = db.prepare('SELECT * FROM holidays ORDER BY start_date ASC').all();

    const occRows = db
      .prepare(
        `SELECT chore_id, period_key, member_id, status
         FROM occurrences
         WHERE status != 'cancelled'
         ORDER BY CASE WHEN status IN ('open', 'pending_approval') THEN 0 ELSE 1 END, id DESC`
      )
      .all();

    const occurrencesByChoreId = new Map();
    for (const row of occRows) {
      let list = occurrencesByChoreId.get(row.chore_id);
      if (!list) {
        list = [];
        occurrencesByChoreId.set(row.chore_id, list);
      }
      list.push(row);
    }

    const nowDt = clock.now();
    const todayStr = nowDt.toISODate();
    const startMondayStr = getWeekKey(nowDt, clock.tz);
    const anchorMondayStr = getSetting(db, 'rota_anchor_monday', startMondayStr);
    const rotaOffset = Number(getSetting(db, 'rota_offset', '0')) || 0;

    const grid = buildFamilyScheduleGrid({
      chores,
      members,
      holidays,
      occurrencesByChoreId,
      startMondayStr,
      anchorMondayStr,
      todayStr,
      rotaOffset,
      numWeeks: 10,
      tz: clock.tz,
    });

    return reply.view('admin/schedule.eta', {
      title: '10-Week Schedule',
      ...grid,
    });
  });
}
