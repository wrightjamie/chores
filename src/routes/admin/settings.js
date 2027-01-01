import { getJsonSetting, getSetting, setSetting } from '../../db/index.js';
import { isValidBonusExpiryMinutes, parseBonusExpiryMinutes } from '../../domain/bonus.js';
import {
  isValidBonusPointsPerStar,
  isValidLateMultiplier,
  parseBonusPointsPerStar,
  parseLateMultiplier,
} from '../../domain/ratings.js';
import { isValidHHMM, isValidIsoDate } from '../../domain/validation.js';
import { logEvent } from '../../services/events.js';
import { sendTestPush } from '../../services/notifications.js';
import { formatDueHuman, requireParent } from '../helpers.js';

export function registerAdminSettingsRoutes(app, { db, clock, pushService }) {
  app.get('/admin/settings', { preHandler: requireParent }, async (request, reply) => {
    const quietHours = getJsonSetting(db, 'quiet_hours', { start: '21:00', end: '06:30' });
    const schoolHours = getJsonSetting(db, 'school_hours', {
      days: [1, 2, 3, 4, 5],
      start: '08:30',
      end: '15:30',
    });
    const rotaAnchorMonday = getSetting(db, 'rota_anchor_monday', '');
    const rotaOffset = getSetting(db, 'rota_offset', '0');
    const lateMultiplier = parseLateMultiplier(getSetting(db, 'late_multiplier', '0.5'));
    const bonusPointsPerStar = parseBonusPointsPerStar(
      getSetting(db, 'bonus_points_per_star', '0.1')
    );
    const defaultBonusExpiryMinutes = parseBonusExpiryMinutes(
      getSetting(db, 'default_bonus_expiry_minutes', '120')
    );

    const rawMembers = db
      .prepare(
        'SELECT id, display_name, avatar_emoji, role FROM members ORDER BY role ASC, sort_order ASC, id ASC'
      )
      .all();
    const subCountRows = db
      .prepare('SELECT member_id, COUNT(*) AS cnt FROM push_subscriptions GROUP BY member_id')
      .all();
    const subCountMap = new Map(subCountRows.map((r) => [r.member_id, r.cnt]));
    const members = rawMembers.map((m) => ({
      ...m,
      pushSubCount: subCountMap.get(m.id) || 0,
    }));

    const pushTests = db
      .prepare(
        `SELECT p.*, r.display_name AS recipient_name, r.avatar_emoji AS recipient_emoji,
                s.display_name AS sender_name
         FROM push_test_logs p
         JOIN members r ON r.id = p.member_id
         LEFT JOIN members s ON s.id = p.sent_by_member_id
         ORDER BY p.id DESC
         LIMIT 20`
      )
      .all()
      .map((row) => ({
        ...row,
        sentAtHuman: formatDueHuman(row.sent_at, clock.tz, clock.now()),
        respondedAtHuman: row.responded_at
          ? formatDueHuman(row.responded_at, clock.tz, clock.now())
          : null,
      }));

    return reply.view('admin/settings.eta', {
      title: 'Settings',
      quietHours,
      schoolHours,
      rotaAnchorMonday,
      rotaOffset,
      lateMultiplier,
      bonusPointsPerStar,
      defaultBonusExpiryMinutes,
      saved: request.query?.saved === '1',
      errorMsg: request.query?.err ? String(request.query.err) : null,
      pushConfigured: Boolean(pushService?.isConfigured()),
      hasPushSub: (subCountMap.get(request.member.id) || 0) > 0,
      members,
      pushTests,
      pushMsg: request.query?.push_msg ? String(request.query.push_msg) : null,
      pushErr: request.query?.push_err ? String(request.query.push_err) : null,
    });
  });

  app.post(
    '/admin/settings',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      const b = request.body || {};
      const quietStart = String(b.quiet_start || '21:00').trim();
      const quietEnd = String(b.quiet_end || '06:30').trim();
      const schoolStart = String(b.school_start || '08:30').trim();
      const schoolEnd = String(b.school_end || '15:30').trim();
      const rawDays = Array.isArray(b.school_days)
        ? b.school_days
        : b.school_days
          ? [b.school_days]
          : [1, 2, 3, 4, 5];
      const schoolDays = rawDays.map(Number).filter((d) => Number.isInteger(d) && d >= 1 && d <= 7);

      if (
        !isValidHHMM(quietStart) ||
        !isValidHHMM(quietEnd) ||
        !isValidHHMM(schoolStart) ||
        !isValidHHMM(schoolEnd)
      ) {
        return reply.redirect('/admin/settings?err=Times+must+be+valid+HH:MM+values');
      }

      const anchorMonday =
        b.rota_anchor_monday !== undefined ? String(b.rota_anchor_monday).trim() : '';
      if (anchorMonday && !isValidIsoDate(anchorMonday)) {
        return reply.redirect('/admin/settings?err=Anchor+Monday+must+be+a+valid+date');
      }

      const hasRotaOffset = b.rota_offset !== undefined && String(b.rota_offset).trim() !== '';
      const rotaOffset = hasRotaOffset ? Number(b.rota_offset) : null;
      if (hasRotaOffset && !Number.isInteger(rotaOffset)) {
        return reply.redirect('/admin/settings?err=Rota+offset+must+be+a+whole+number');
      }

      const hasLateMultiplier =
        b.late_multiplier !== undefined && String(b.late_multiplier).trim() !== '';
      if (hasLateMultiplier && !isValidLateMultiplier(b.late_multiplier)) {
        return reply.redirect(
          '/admin/settings?err=Late+completion+multiplier+must+be+between+0+and+1'
        );
      }

      const hasBonusRate =
        b.bonus_points_per_star !== undefined && String(b.bonus_points_per_star).trim() !== '';
      if (hasBonusRate && !isValidBonusPointsPerStar(b.bonus_points_per_star)) {
        return reply.redirect('/admin/settings?err=Bonus+score+per+star+must+be+between+0+and+5');
      }

      const hasBonusExpiry =
        b.default_bonus_expiry_minutes !== undefined &&
        String(b.default_bonus_expiry_minutes).trim() !== '';
      if (hasBonusExpiry && !isValidBonusExpiryMinutes(b.default_bonus_expiry_minutes)) {
        return reply.redirect(
          '/admin/settings?err=Default+bonus+expiry+must+be+between+5+and+1440+minutes'
        );
      }

      const tx = db.transaction(() => {
        setSetting(db, 'quiet_hours', JSON.stringify({ start: quietStart, end: quietEnd }));
        setSetting(
          db,
          'school_hours',
          JSON.stringify({ days: schoolDays, start: schoolStart, end: schoolEnd })
        );
        if (anchorMonday) {
          setSetting(db, 'rota_anchor_monday', anchorMonday);
        }
        if (hasRotaOffset) {
          setSetting(db, 'rota_offset', String(rotaOffset));
        }
        if (hasLateMultiplier) {
          setSetting(db, 'late_multiplier', String(parseLateMultiplier(b.late_multiplier)));
        }
        if (hasBonusRate) {
          setSetting(
            db,
            'bonus_points_per_star',
            String(parseBonusPointsPerStar(b.bonus_points_per_star))
          );
        }
        if (hasBonusExpiry) {
          setSetting(
            db,
            'default_bonus_expiry_minutes',
            String(parseBonusExpiryMinutes(b.default_bonus_expiry_minutes))
          );
        }

        logEvent(db, clock, {
          actor: request.member.username,
          type: 'settings_updated',
        });
      });
      tx();

      return reply.redirect('/admin/settings?saved=1');
    }
  );

  app.post(
    '/admin/settings/test-push',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      const targetId = Number(request.body?.member_id) || request.member.id;
      const targetMember = db.prepare('SELECT * FROM members WHERE id = ?').get(targetId);
      if (!targetMember) {
        return reply.redirect('/admin/settings?push_err=Member+not+found');
      }

      const res = await sendTestPush(db, clock, pushService, {
        targetMember,
        actorMember: request.member,
      });
      if (!res.ok) {
        return reply.redirect(`/admin/settings?push_err=${encodeURIComponent(res.error)}`);
      }
      return reply.redirect(
        `/admin/settings?push_msg=${encodeURIComponent(`Test push sent to ${targetMember.display_name} (${res.sent} device${res.sent === 1 ? '' : 's'}).`)}`
      );
    }
  );
}
