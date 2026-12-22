import { isPositiveInt, isValidHHMM } from '../../domain/validation.js';
import { logEvent } from '../../services/events.js';
import { formatDueHuman, requireParent } from '../helpers.js';

export function registerAdminOverridesRoutes(app, { db, clock, lockSyncFn }) {
  app.get('/admin/overrides', { preHandler: requireParent }, async (request, reply) => {
    const members = db
      .prepare('SELECT * FROM members WHERE ha_key IS NOT NULL ORDER BY sort_order ASC, id ASC')
      .all();
    const overrides = db.prepare('SELECT * FROM overrides').all();
    const map = new Map(overrides.map((o) => [o.member_id, o]));

    return reply.view('admin/overrides.eta', {
      title: 'Device Lock Overrides',
      errorMsg: request.query?.err ? String(request.query.err) : null,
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
      if (!isPositiveInt(memberId)) {
        return reply.redirect('/admin/overrides?err=Invalid+member');
      }
      const member = db.prepare('SELECT id FROM members WHERE id = ?').get(memberId);
      if (!member) {
        return reply.redirect('/admin/overrides?err=Member+not+found');
      }

      const mode = b.mode === 'force_lock' ? 'force_lock' : 'force_unlock';

      let expiresAt = null;
      if (b.expires_minutes !== undefined && String(b.expires_minutes).trim() !== '') {
        const minutes = Number(b.expires_minutes);
        if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080) {
          return reply.redirect('/admin/overrides?err=Invalid+duration');
        }
        expiresAt = clock.nowUtc().plus({ minutes }).toISO();
      } else if (b.expires_time !== undefined && String(b.expires_time).trim() !== '') {
        const timeStr = String(b.expires_time).trim();
        if (!isValidHHMM(timeStr)) {
          return reply.redirect('/admin/overrides?err=Invalid+expiry+time');
        }
        const [h, m] = timeStr.split(':').map(Number);
        let target = clock.now().set({ hour: h, minute: m, second: 0, millisecond: 0 });
        if (!target.isValid) {
          return reply.redirect('/admin/overrides?err=Invalid+expiry+time');
        }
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
