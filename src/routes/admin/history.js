import { formatDueHuman, requireParent } from '../helpers.js';

export function registerAdminHistoryRoutes(app, { db, clock }) {
  app.get('/admin/history', { preHandler: requireParent }, async (request, reply) => {
    const typeFilter = String(request.query?.type || '').trim();
    const memberFilter = request.query?.member_id ? Number(request.query.member_id) : null;

    const where = [];
    const params = [];
    if (typeFilter) {
      where.push('e.type = ?');
      params.push(typeFilter);
    }
    if (memberFilter) {
      where.push('e.member_id = ?');
      params.push(memberFilter);
    }

    const sql = `
      SELECT e.*, m.display_name AS member_name
      FROM events e
      LEFT JOIN members m ON m.id = e.member_id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY e.id DESC
      LIMIT 200
    `;

    const events = db
      .prepare(sql)
      .all(...params)
      .map((e) => ({
        ...e,
        atHuman: formatDueHuman(e.at, clock.tz),
      }));

    const members = db
      .prepare('SELECT id, display_name FROM members ORDER BY sort_order ASC')
      .all();
    const eventTypes = db
      .prepare('SELECT DISTINCT type FROM events ORDER BY type ASC')
      .all()
      .map((r) => r.type);

    return reply.view('admin/history.eta', {
      title: 'Audit History',
      events,
      members,
      eventTypes,
      typeFilter,
      memberFilter,
    });
  });
}
