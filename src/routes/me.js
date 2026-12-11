import { completeOccurrence, undoOccurrence } from '../services/occurrences.js';
import { buildMemberSummary, formatDueHuman, requireAuth } from './helpers.js';

export function registerMeRoutes(app, { db, clock, pushService, lockSyncFn }) {
  // GET /me
  app.get('/me', { preHandler: requireAuth }, async (request, reply) => {
    const summary = buildMemberSummary(db, clock, request.member);
    const hasPushSub = Boolean(
      db
        .prepare('SELECT 1 FROM push_subscriptions WHERE member_id = ? LIMIT 1')
        .get(request.member.id)
    );

    return reply.view('me.eta', {
      title: `${request.member.display_name} — Chores`,
      summary,
      hasPushSub,
      undoId: request.query?.undo ? Number(request.query.undo) : null,
      flashMsg: request.query?.msg ? String(request.query.msg) : null,
    });
  });

  // GET /me/summary.json — polled every 20s while page is visible
  app.get('/me/summary.json', { preHandler: requireAuth }, async (request, reply) => {
    const summary = buildMemberSummary(db, clock, request.member);
    return reply.send({
      outstandingCount: summary.outstandingCount,
      totalForRing: summary.totalForRing,
      locked: summary.lockInfo.locked,
      overdue: summary.lockInfo.overdue,
      pendingApproval: summary.waitingCheck.length,
    });
  });

  // POST /me/occurrences/:id/done (works without JS via form POST)
  app.post(
    '/me/occurrences/:id/done',
    { preHandler: requireAuth, preValidation: app.csrfProtection },
    async (request, reply) => {
      const occurrenceId = Number(request.params.id);
      const res = await completeOccurrence(db, clock, {
        occurrenceId,
        actorMember: request.member,
        via: 'app',
        pushService,
        lockSyncFn,
      });

      if (!res.ok) {
        return reply.code(res.statusCode).view('error.eta', {
          title: 'Error',
          message: res.error,
          statusCode: res.statusCode,
        });
      }

      const undoParam =
        res.occurrence.status === 'done' ? `?undo=${res.occurrence.id}` : '?msg=sent_for_check';
      return reply.redirect(`/me${undoParam}`);
    }
  );

  // POST /me/occurrences/:id/undo (works without JS via form POST)
  app.post(
    '/me/occurrences/:id/undo',
    { preHandler: requireAuth, preValidation: app.csrfProtection },
    async (request, reply) => {
      const occurrenceId = Number(request.params.id);
      const res = await undoOccurrence(db, clock, {
        occurrenceId,
        actorMember: request.member,
        lockSyncFn,
      });

      if (!res.ok) {
        return reply.code(res.statusCode).view('error.eta', {
          title: 'Cannot undo',
          message: res.error,
          statusCode: res.statusCode,
        });
      }
      return reply.redirect('/me');
    }
  );

  // GET /me/history — last 14 days
  app.get('/me/history', { preHandler: requireAuth }, async (request, reply) => {
    const cutoffIso = clock.now().minus({ days: 14 }).toUTC().toISO();
    const rows = db
      .prepare(
        `SELECT * FROM occurrences
         WHERE member_id = ? AND appears_at >= ?
         ORDER BY appears_at DESC, id DESC
         LIMIT 200`
      )
      .all(request.member.id, cutoffIso)
      .map((o) => ({
        ...o,
        dueHuman: formatDueHuman(o.due_at, clock.tz),
        doneHuman: o.done_at ? formatDueHuman(o.done_at, clock.tz) : null,
      }));

    return reply.view('me-history.eta', {
      title: 'My History (14 days)',
      rows,
    });
  });
}
