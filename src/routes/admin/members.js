import {
  hashPassword,
  revokeMemberSessions,
  unlockMemberAccount,
  validatePasswordForRole,
} from '../../services/auth.js';
import { logEvent } from '../../services/events.js';
import { requireParent } from '../helpers.js';

export function registerAdminMembersRoutes(app, { db, clock }) {
  app.get('/admin/members', { preHandler: requireParent }, async (request, reply) => {
    const members = db
      .prepare('SELECT * FROM members ORDER BY role ASC, sort_order ASC, id ASC')
      .all();
    return reply.view('admin/members.eta', {
      title: 'Family Members',
      members,
      errorMsg: request.query?.err ? String(request.query.err) : null,
      flashMsg: request.query?.msg ? String(request.query.msg) : null,
    });
  });

  app.post(
    '/admin/members',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      const b = request.body || {};
      const username = String(b.username || '')
        .trim()
        .toLowerCase();
      const displayName = String(b.display_name || '').trim();
      const role = b.role === 'parent' ? 'parent' : 'child';
      const password = String(b.password || '');
      const haKey = String(b.ha_key || '').trim() || null;

      if (!username || !displayName) {
        return reply.redirect('/admin/members?err=Username+and+display+name+required');
      }

      const pwdCheck = validatePasswordForRole(password, role);
      if (!pwdCheck.valid) {
        return reply.redirect(`/admin/members?err=${encodeURIComponent(pwdCheck.message)}`);
      }

      const existing = db.prepare('SELECT id FROM members WHERE username = ?').get(username);
      if (existing) {
        return reply.redirect('/admin/members?err=Username+already+exists');
      }

      const hash = await hashPassword(password);
      const info = db
        .prepare(
          `INSERT INTO members (
             username, display_name, role, password_hash, ha_key,
             attends_school, notify_on_completion, colour, avatar_emoji, sort_order, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          username,
          displayName,
          role,
          hash,
          haKey,
          b.attends_school ? 1 : 0,
          b.notify_on_completion ? 1 : 0,
          String(b.colour || '#3b82f6'),
          String(b.avatar_emoji || '🙂'),
          Number(b.sort_order || 0),
          clock.nowIso()
        );

      logEvent(db, clock, {
        actor: request.member.username,
        type: 'member_created',
        memberId: Number(info.lastInsertRowid),
        data: { username, role },
      });
      return reply.redirect('/admin/members?msg=created');
    }
  );

  app.post(
    '/admin/members/:id',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      const id = Number(request.params.id);
      const existing = db.prepare('SELECT * FROM members WHERE id = ?').get(id);
      if (!existing) return reply.redirect('/admin/members');

      const b = request.body || {};
      const role = b.role === 'parent' ? 'parent' : 'child';
      const haKey = String(b.ha_key || '').trim() || null;

      db.prepare(
        `UPDATE members SET
           display_name = ?, role = ?, ha_key = ?, attends_school = ?,
           notify_on_completion = ?, colour = ?, avatar_emoji = ?, sort_order = ?
         WHERE id = ?`
      ).run(
        String(b.display_name || existing.display_name).trim(),
        role,
        haKey,
        b.attends_school ? 1 : 0,
        b.notify_on_completion ? 1 : 0,
        String(b.colour || existing.colour),
        String(b.avatar_emoji || existing.avatar_emoji),
        Number(b.sort_order ?? existing.sort_order),
        id
      );

      logEvent(db, clock, {
        actor: request.member.username,
        type: 'member_updated',
        memberId: id,
      });
      return reply.redirect('/admin/members?msg=updated');
    }
  );

  app.post(
    '/admin/members/:id/password',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      const id = Number(request.params.id);
      const member = db.prepare('SELECT * FROM members WHERE id = ?').get(id);
      if (!member) return reply.redirect('/admin/members');

      const newPassword = String(request.body?.password || '');
      const check = validatePasswordForRole(newPassword, member.role);
      if (!check.valid) {
        return reply.redirect(`/admin/members?err=${encodeURIComponent(check.message)}`);
      }

      const hash = await hashPassword(newPassword);
      db.prepare('UPDATE members SET password_hash = ? WHERE id = ?').run(hash, id);
      revokeMemberSessions(db, id);

      logEvent(db, clock, {
        actor: request.member.username,
        type: 'member_password_reset',
        memberId: id,
      });
      return reply.redirect('/admin/members?msg=password_reset');
    }
  );

  app.post(
    '/admin/members/:id/revoke-sessions',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      const id = Number(request.params.id);
      revokeMemberSessions(db, id);
      logEvent(db, clock, {
        actor: request.member.username,
        type: 'member_sessions_revoked',
        memberId: id,
      });
      return reply.redirect('/admin/members?msg=sessions_revoked');
    }
  );

  app.post(
    '/admin/members/:id/unlock',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      const id = Number(request.params.id);
      unlockMemberAccount(db, id);
      logEvent(db, clock, {
        actor: request.member.username,
        type: 'member_account_unlocked',
        memberId: id,
      });
      return reply.redirect('/admin/members?msg=unlocked');
    }
  );
}
