import { getJsonSetting, getSetting, setSetting } from '../../db/index.js';
import { logEvent } from '../../services/events.js';
import { requireParent } from '../helpers.js';

export function registerAdminSettingsRoutes(app, { db, clock }) {
  app.get('/admin/settings', { preHandler: requireParent }, async (request, reply) => {
    const quietHours = getJsonSetting(db, 'quiet_hours', { start: '21:00', end: '06:30' });
    const schoolHours = getJsonSetting(db, 'school_hours', {
      days: [1, 2, 3, 4, 5],
      start: '08:30',
      end: '15:30',
    });
    const rotaAnchorMonday = getSetting(db, 'rota_anchor_monday', '');
    const rotaOffset = getSetting(db, 'rota_offset', '0');

    return reply.view('admin/settings.eta', {
      title: 'Settings',
      quietHours,
      schoolHours,
      rotaAnchorMonday,
      rotaOffset,
      saved: request.query?.saved === '1',
    });
  });

  app.post(
    '/admin/settings',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      const b = request.body || {};
      const quietStart = String(b.quiet_start || '21:00');
      const quietEnd = String(b.quiet_end || '06:30');
      const schoolStart = String(b.school_start || '08:30');
      const schoolEnd = String(b.school_end || '15:30');
      const rawDays = Array.isArray(b.school_days)
        ? b.school_days
        : b.school_days
          ? [b.school_days]
          : [1, 2, 3, 4, 5];
      const schoolDays = rawDays.map(Number).filter((d) => d >= 1 && d <= 7);

      setSetting(db, 'quiet_hours', JSON.stringify({ start: quietStart, end: quietEnd }));
      setSetting(
        db,
        'school_hours',
        JSON.stringify({ days: schoolDays, start: schoolStart, end: schoolEnd })
      );
      if (b.rota_anchor_monday) {
        setSetting(db, 'rota_anchor_monday', String(b.rota_anchor_monday));
      }
      if (b.rota_offset !== undefined && b.rota_offset !== '') {
        setSetting(db, 'rota_offset', String(Number(b.rota_offset) || 0));
      }

      logEvent(db, clock, {
        actor: request.member.username,
        type: 'settings_updated',
      });
      return reply.redirect('/admin/settings?saved=1');
    }
  );
}
