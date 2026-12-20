import {
  computeHolidayEndDateFromReturnDate,
  computeReturnDateFromEndDate,
} from '../../domain/holidays.js';
import { logEvent } from '../../services/events.js';
import { formatDateHuman, requireParent } from '../helpers.js';

export function registerAdminHolidaysRoutes(app, { db, clock, scheduler }) {
  app.get('/admin/holidays', { preHandler: requireParent }, async (_request, reply) => {
    const todayStr = clock.now().toISODate();
    const holidays = db
      .prepare('SELECT * FROM holidays ORDER BY start_date DESC, id DESC')
      .all()
      .map((h) => ({
        ...h,
        startHuman: formatDateHuman(h.start_date, clock.tz),
        endHuman: h.end_date ? formatDateHuman(h.end_date, clock.tz) : 'Until resumed',
        returnHuman: h.end_date
          ? formatDateHuman(computeReturnDateFromEndDate(h.end_date), clock.tz)
          : null,
        isActive: h.start_date <= todayStr && (!h.end_date || h.end_date >= todayStr),
      }));

    return reply.view('admin/holidays.eta', {
      title: 'Holidays & Pauses',
      holidays,
      todayStr,
    });
  });

  app.post(
    '/admin/holidays',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      const b = request.body || {};
      const type = b.type === 'chore_pause' ? 'chore_pause' : 'school_holiday';
      const label =
        String(b.label || '').trim() ||
        (type === 'school_holiday' ? 'School holiday' : 'Chore pause');
      const startDate = String(b.start_date || clock.now().toISODate());

      let endDate = null;
      try {
        if (b.return_date) {
          endDate = computeHolidayEndDateFromReturnDate(String(b.return_date));
        } else if (b.end_date) {
          endDate = String(b.end_date);
        }
      } catch {
        return reply.redirect('/admin/holidays');
      }

      db.prepare(
        'INSERT INTO holidays (type, label, start_date, end_date, created_by) VALUES (?, ?, ?, ?, ?)'
      ).run(type, label, startDate, endDate, request.member.id);

      logEvent(db, clock, {
        actor: request.member.username,
        type: 'holiday_created',
        data: { type, label, startDate, endDate },
      });
      if (scheduler) await scheduler.tick();
      return reply.redirect('/admin/holidays');
    }
  );

  app.post(
    '/admin/holidays/:id/delete',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      const id = Number(request.params.id);
      db.prepare('DELETE FROM holidays WHERE id = ?').run(id);
      logEvent(db, clock, {
        actor: request.member.username,
        type: 'holiday_deleted',
        data: { id },
      });
      if (scheduler) await scheduler.tick();
      return reply.redirect('/admin/holidays');
    }
  );
}
