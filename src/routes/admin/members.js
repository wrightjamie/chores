import crypto from 'node:crypto';
import QRCode from 'qrcode';
import { buildQrLoginUrl } from '../../domain/login_tokens.js';
import { isSqliteUniqueError, isValidHexColour, USERNAME_REGEX } from '../../domain/validation.js';
import {
  createOneTimeLoginToken,
  hashPassword,
  revokeMemberSessions,
  unlockMemberAccount,
  validatePasswordForRole,
} from '../../services/auth.js';
import { logEvent } from '../../services/events.js';
import { sendTestPush } from '../../services/notifications.js';
import { buildMemberSummary, formatDueHuman, requireParent } from '../helpers.js';

export function registerAdminMembersRoutes(app, { db, clock, config, pushService }) {
  // No-JS fallback for member-switcher dropdown
  app.get('/admin/members/chores', { preHandler: requireParent }, async (request, reply) => {
    const memberId = Number(request.query?.member_id);
    if (!memberId) return reply.redirect('/admin');
    return reply.redirect(`/admin/members/${memberId}/chores`);
  });

  // Dedicated per-member chores view for parents
  app.get('/admin/members/:id/chores', { preHandler: requireParent }, async (request, reply) => {
    const targetId = Number(request.params.id);
    const targetMember = db.prepare('SELECT * FROM members WHERE id = ?').get(targetId);
    if (!targetMember) {
      return reply.code(404).view('error.eta', {
        title: 'Member Not Found',
        message: 'That family member was not found.',
        statusCode: 404,
      });
    }

    const allMembers = db
      .prepare(
        'SELECT id, display_name, avatar_emoji, role FROM members ORDER BY role ASC, sort_order ASC, id ASC'
      )
      .all();
    const summary = buildMemberSummary(db, clock, targetMember);
    const lockRow = db.prepare('SELECT * FROM lock_state WHERE member_id = ?').get(targetMember.id);

    return reply.view('admin/member-chores.eta', {
      title: `${targetMember.display_name} — Chores`,
      targetMember,
      allMembers,
      summary,
      weeklyScore: summary.weeklyScore,
      lateMultiplier: summary.lateMultiplier,
      lastResult: lockRow?.last_result || null,
      lastSentAt: lockRow?.last_sent_at
        ? formatDueHuman(lockRow.last_sent_at, clock.tz, clock.now())
        : null,
      errorMsg: request.query?.err ? String(request.query.err) : null,
    });
  });

  app.get('/admin/members', { preHandler: requireParent }, async (request, reply) => {
    const rawMembers = db
      .prepare('SELECT * FROM members ORDER BY role ASC, sort_order ASC, id ASC')
      .all();

    const subCountRows = db
      .prepare('SELECT member_id, COUNT(*) AS cnt FROM push_subscriptions GROUP BY member_id')
      .all();
    const subCountMap = new Map(subCountRows.map((r) => [r.member_id, r.cnt]));

    const testRows = db
      .prepare(
        `SELECT p.*
         FROM push_test_logs p
         JOIN (SELECT member_id, MAX(id) AS max_id FROM push_test_logs GROUP BY member_id) latest
           ON latest.max_id = p.id`
      )
      .all();
    const latestTestMap = new Map();
    for (const row of testRows) {
      latestTestMap.set(row.member_id, {
        ...row,
        sentAtHuman: formatDueHuman(row.sent_at, clock.tz, clock.now()),
        respondedAtHuman: row.responded_at
          ? formatDueHuman(row.responded_at, clock.tz, clock.now())
          : null,
      });
    }

    const members = rawMembers.map((m) => ({
      ...m,
      pushSubCount: subCountMap.get(m.id) || 0,
      lastPushTest: latestTestMap.get(m.id) || null,
    }));

    return reply.view('admin/members.eta', {
      title: 'Family Members',
      members,
      pushConfigured: Boolean(pushService?.isConfigured()),
      errorMsg: request.query?.err ? String(request.query.err) : null,
      flashMsg: request.query?.msg ? String(request.query.msg) : null,
      pushMsg: request.query?.push_msg ? String(request.query.push_msg) : null,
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
      const rawPassword = String(b.password || '');
      const password =
        role === 'child' && rawPassword === ''
          ? crypto.randomBytes(18).toString('base64url')
          : rawPassword;
      const haKey = String(b.ha_key || '').trim() || null;
      const colourRaw = String(b.colour || '').trim();
      const colour = colourRaw || '#3b82f6';
      const sortOrderRaw =
        b.sort_order === undefined || b.sort_order === '' ? 0 : Number(b.sort_order);

      if (!username || !displayName) {
        return reply.redirect('/admin/members?err=Username+and+display+name+required');
      }
      if (!USERNAME_REGEX.test(username)) {
        return reply.redirect(
          '/admin/members?err=Username+must+contain+only+letters,+numbers,+dots,+underscores,+or+hyphens'
        );
      }
      if (colourRaw && !isValidHexColour(colourRaw)) {
        return reply.redirect('/admin/members?err=Colour+must+be+a+valid+hex+colour');
      }
      if (!Number.isInteger(sortOrderRaw)) {
        return reply.redirect('/admin/members?err=Sort+order+must+be+a+whole+number');
      }

      const pwdCheck = validatePasswordForRole(password, role);
      if (!pwdCheck.valid) {
        return reply.redirect(`/admin/members?err=${encodeURIComponent(pwdCheck.message)}`);
      }

      const existing = db.prepare('SELECT id FROM members WHERE lower(username) = ?').get(username);
      if (existing) {
        return reply.redirect('/admin/members?err=Username+already+exists');
      }
      if (haKey) {
        const dupHa = db.prepare('SELECT id FROM members WHERE ha_key = ?').get(haKey);
        if (dupHa) {
          return reply.redirect('/admin/members?err=HA+Key+already+in+use');
        }
      }

      const hash = await hashPassword(password);
      let info;
      try {
        info = db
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
            colour,
            String(b.avatar_emoji || '🙂'),
            sortOrderRaw,
            clock.nowIso()
          );
      } catch (err) {
        if (isSqliteUniqueError(err)) {
          return reply.redirect('/admin/members?err=Username+or+HA+Key+already+exists');
        }
        throw err;
      }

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
      const displayName =
        b.display_name === undefined ? existing.display_name : String(b.display_name).trim();
      const role = b.role === 'parent' ? 'parent' : 'child';
      const haKey = String(b.ha_key || '').trim() || null;
      const colourRaw = b.colour === undefined ? '' : String(b.colour).trim();
      const colour = colourRaw || existing.colour;
      const sortOrderRaw =
        b.sort_order === undefined || b.sort_order === ''
          ? existing.sort_order
          : Number(b.sort_order);

      if (!displayName) {
        return reply.redirect('/admin/members?err=Display+name+is+required');
      }
      if (colourRaw && !isValidHexColour(colourRaw)) {
        return reply.redirect('/admin/members?err=Colour+must+be+a+valid+hex+colour');
      }
      if (!Number.isInteger(sortOrderRaw)) {
        return reply.redirect('/admin/members?err=Sort+order+must+be+a+whole+number');
      }
      if (haKey) {
        const dupHa = db
          .prepare('SELECT id FROM members WHERE ha_key = ? AND id != ?')
          .get(haKey, id);
        if (dupHa) {
          return reply.redirect('/admin/members?err=HA+Key+already+in+use');
        }
      }

      try {
        db.prepare(
          `UPDATE members SET
             display_name = ?, role = ?, ha_key = ?, attends_school = ?,
             notify_on_completion = ?, colour = ?, avatar_emoji = ?, sort_order = ?
           WHERE id = ?`
        ).run(
          displayName,
          role,
          haKey,
          b.attends_school ? 1 : 0,
          b.notify_on_completion ? 1 : 0,
          colour,
          String(b.avatar_emoji || existing.avatar_emoji),
          sortOrderRaw,
          id
        );
      } catch (err) {
        if (isSqliteUniqueError(err)) {
          return reply.redirect('/admin/members?err=HA+Key+already+in+use');
        }
        throw err;
      }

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

  app.post(
    '/admin/members/:id/test-push',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      const id = Number(request.params.id);
      const targetMember = db.prepare('SELECT * FROM members WHERE id = ?').get(id);
      if (!targetMember) {
        return reply.redirect('/admin/members?err=Member+not+found');
      }

      const res = await sendTestPush(db, clock, pushService, {
        targetMember,
        actorMember: request.member,
      });
      if (!res.ok) {
        return reply.redirect(`/admin/members?err=${encodeURIComponent(res.error)}`);
      }
      return reply.redirect(
        `/admin/members?push_msg=${encodeURIComponent(`Test push sent to ${targetMember.display_name} (${res.sent} device${res.sent === 1 ? '' : 's'})`)}`
      );
    }
  );

  app.post(
    '/admin/members/:id/login-qr',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      const id = Number(request.params.id);
      const wantsJson = String(request.headers.accept || '').includes('application/json');
      const res = createOneTimeLoginToken(db, clock, {
        memberId: id,
        createdByMember: request.member,
      });

      reply.header('Cache-Control', 'no-store');
      if (!res.ok) {
        if (wantsJson) {
          return reply.code(res.statusCode || 400).send({ ok: false, error: res.error });
        }
        return reply.redirect(`/admin/members?err=${encodeURIComponent(res.error)}`);
      }

      const qrUrl = buildQrLoginUrl(config.PUBLIC_URL, res.rawToken);
      const svg = await QRCode.toString(qrUrl, {
        type: 'svg',
        margin: 2,
        errorCorrectionLevel: 'M',
        color: { dark: '#0f172a', light: '#ffffff' },
      });
      const qrDataUrl = `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;

      const payload = {
        ok: true,
        memberId: res.member.id,
        memberName: res.member.display_name,
        memberEmoji: res.member.avatar_emoji,
        qrDataUrl,
        qrUrl,
        code: res.formattedCode,
        expiresAt: res.expiresAt,
        ttlMinutes: res.ttlMinutes,
      };

      if (wantsJson) {
        return reply.send(payload);
      }

      return reply.view('admin/member-login-qr.eta', {
        title: `Sign-in QR — ${res.member.display_name}`,
        ...payload,
        expiresAtHuman: formatDueHuman(res.expiresAt, clock.tz, clock.now()),
      });
    }
  );
}
