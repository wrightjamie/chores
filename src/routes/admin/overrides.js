import { logEvent } from '../../services/events.js';
import { formatDueHuman, requireParent } from '../helpers.js';

export function registerAdminOverridesRoutes(app, { db, clock, lockSyncFn }) {
  app.get('/admin/overrides', { preHandler: requireParent }, async (_request, reply) => {
    const members = db
      .prepare('SELECT * FROM members WHERE ha_key IS NOT NULL ORDER BY sort_order ASC, id ASC')
      .all();
    const overrides = db.prepare('SELECT * FROM overrides').all();
    const map = new Map(overrides.map((o) => [o.member_id, o]));

    return reply.view('admin/overrides.eta', {
      title: 'Device Lock Overrides',
      members: members.map((m) => {
        const ov = map.get(m.id) || null;
        return {
          ...m,
          override: ov
            ? {
                ...ov,
                expiresHuman: ov.expires_at ? formatDueHuman(ov.expires_at, clock.tz) : 'No expiry',
              }
            : null,
        };
      }),
    });
  });

  app.post(
    '/admin/overrides',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      const b = request.body || {};
      const memberId = Number(b.member_id);
      const mode = b.mode === 'force_lock' ? 'force_lock' : 'force_unlock';

      let expiresAt = null;
      if (b.expires_minutes) {
        expiresAt = clock
          .nowUtc()
          .plus({ minutes: Number(b.expires_minutes) })
          .toISO();
      } else if (b.expires_time) {
        const [h, m] = String(b.expires_time).split(':').map(Number);
        let target = clock.now().set({ hour: h, minute: m, second: 0, millisecond: 0 });
        if (target.toMillis() <= clock.nowMillis()) {
          target = target.plus({ days: 1 });
        }
        expiresAt = target.toUTC().toISO();
      }

      db.prepare(
        `INSERT INTO overrides (member_id, mode, expires_at, set_by, set_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(member_id) DO UPDATE SET
           mode = excluded.mode,
           expires_at = excluded.expires_at,
           set_by = excluded.set_by,
           set_at = excluded.set_at`
      ).run(memberId, mode, expiresAt, request.member.id, clock.nowIso());

      logEvent(db, clock, {
        actor: request.member.username,
        type: 'override_set',
        memberId,
        data: { mode, expiresAt },
      });

      if (lockSyncFn) await lockSyncFn([memberId]);
      return reply.redirect('/admin/overrides');
    }
  );

  app.post(
    '/admin/overrides/:memberId/clear',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      const memberId = Number(request.params.memberId);
      db.prepare('DELETE FROM overrides WHERE member_id = ?').run(memberId);
      logEvent(db, clock, {
        actor: request.member.username,
        type: 'override_cleared',
        memberId,
      });
      if (lockSyncFn) await lockSyncFn([memberId]);
      return reply.redirect('/admin/overrides');
    }
  );
}
