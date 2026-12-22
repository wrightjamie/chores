import {
  computeHolidayEndDateFromReturnDate,
  computeReturnDateFromEndDate,
} from '../../domain/holidays.js';
import { isValidIsoDate } from '../../domain/validation.js';
import { logEvent } from '../../services/events.js';
import { formatDateHuman, requireParent } from '../helpers.js';

export function registerAdminHolidaysRoutes(app, { db, clock, scheduler }) {
  app.get('/admin/holidays', { preHandler: requireParent }, async (request, reply) => {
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
      errorMsg: request.query?.err ? String(request.query.err) : null,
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
      const startDate = String(b.start_date || clock.now().toISODate()).trim();
      if (!isValidIsoDate(startDate)) {
        return reply.redirect('/admin/holidays?err=Invalid+start+date');
      }

      let endDate = null;
      if (b.return_date !== undefined && String(b.return_date).trim() !== '') {
        const returnDate = String(b.return_date).trim();
        if (!isValidIsoDate(returnDate)) {
          return reply.redirect('/admin/holidays?err=Invalid+return+date');
        }
        endDate = computeHolidayEndDateFromReturnDate(returnDate);
      } else if (b.end_date !== undefined && String(b.end_date).trim() !== '') {
        const rawEnd = String(b.end_date).trim();
        if (!isValidIsoDate(rawEnd)) {
          return reply.redirect('/admin/holidays?err=Invalid+end+date');
        }
        endDate = rawEnd;
      }

      if (endDate && endDate < startDate) {
        return reply.redirect('/admin/holidays?err=End+date+must+be+on+or+after+start+date');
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
