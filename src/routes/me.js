import { recordTestPushResponse, sendTestPush } from '../services/notifications.js';
import { completeOccurrence, undoOccurrence } from '../services/occurrences.js';
import {
  acceptTrade,
  cancelTrade,
  declineTrade,
  getMemberTradesContext,
  proposeTrade,
} from '../services/trades.js';
import { buildMemberSummary, formatDueHuman, requireAuth } from './helpers.js';

export function registerMeRoutes(app, { db, clock, pushService, lockSyncFn }) {
  // GET /me
  app.get('/me', { preHandler: requireAuth }, async (request, reply) => {
    const summary = buildMemberSummary(db, clock, request.member);
    const trades = getMemberTradesContext(db, clock, request.member);
    const hasPushSub = Boolean(
      db
        .prepare('SELECT 1 FROM push_subscriptions WHERE member_id = ? LIMIT 1')
        .get(request.member.id)
    );

    const requestedTestId = request.query?.test_push ? Number(request.query.test_push) : null;
    let pendingTestRow = null;
    let pushMsg = request.query?.push_msg ? String(request.query.push_msg) : null;

    if (Number.isInteger(requestedTestId) && requestedTestId > 0) {
      const row = db
        .prepare('SELECT * FROM push_test_logs WHERE id = ? AND member_id = ?')
        .get(requestedTestId, request.member.id);
      if (row && row.response === null) {
        pendingTestRow = row;
      } else if (row && row.response !== null && !pushMsg) {
        pushMsg = `Response already recorded (${row.response === 'yes' ? 'Yes' : 'No'}).`;
      }
    } else {
      const cutoffIso = clock.now().minus({ hours: 24 }).toUTC().toISO();
      pendingTestRow = db
        .prepare(
          `SELECT * FROM push_test_logs
           WHERE member_id = ? AND response IS NULL AND sent_at >= ?
           ORDER BY id DESC LIMIT 1`
        )
        .get(request.member.id, cutoffIso);
    }

    const pendingTestPush = pendingTestRow
      ? {
          ...pendingTestRow,
          sentAtHuman: formatDueHuman(pendingTestRow.sent_at, clock.tz, clock.now()),
        }
      : null;

    return reply.view('me.eta', {
      title: `${request.member.display_name} — Chores`,
      summary,
      trades,
      hasPushSub,
      pushConfigured: Boolean(pushService?.isConfigured()),
      pendingTestPush,
      pushMsg,
      pushErr: request.query?.push_err ? String(request.query.push_err) : null,
      tradeMsg: request.query?.trade_msg ? String(request.query.trade_msg) : null,
      tradeErr: request.query?.trade_err ? String(request.query.trade_err) : null,
      undoId: request.query?.undo ? Number(request.query.undo) : null,
      flashMsg: request.query?.msg ? String(request.query.msg) : null,
    });
  });

  // POST /me/trades — propose a chore swap or one-way favour
  app.post(
    '/me/trades',
    { preHandler: requireAuth, preValidation: app.csrfProtection },
    async (request, reply) => {
      const b = request.body || {};
      const res = await proposeTrade(db, clock, {
        fromMember: request.member,
        toMemberId: Number(b.to_member_id),
        offeredOccurrenceId: Number(b.offered_occurrence_id),
        requestedOccurrenceId: b.requested_occurrence_id ? Number(b.requested_occurrence_id) : null,
        note: String(b.note || ''),
        pushService,
      });
      if (!res.ok) {
        return reply.redirect(`/me?trade_err=${encodeURIComponent(res.error)}`);
      }
      return reply.redirect('/me?trade_msg=Trade+offer+sent!');
    }
  );

  // POST /me/trades/:id/accept
  app.post(
    '/me/trades/:id/accept',
    { preHandler: requireAuth, preValidation: app.csrfProtection },
    async (request, reply) => {
      const res = await acceptTrade(db, clock, {
        tradeId: Number(request.params.id),
        actorMember: request.member,
        pushService,
        lockSyncFn,
      });
      if (!res.ok) {
        return reply.redirect(`/me?trade_err=${encodeURIComponent(res.error)}`);
      }
      return reply.redirect('/me?trade_msg=Trade+accepted!+Your+chores+have+been+updated.');
    }
  );

  // POST /me/trades/:id/decline
  app.post(
    '/me/trades/:id/decline',
    { preHandler: requireAuth, preValidation: app.csrfProtection },
    async (request, reply) => {
      const res = await declineTrade(db, clock, {
        tradeId: Number(request.params.id),
        actorMember: request.member,
        pushService,
      });
      if (!res.ok) {
        return reply.redirect(`/me?trade_err=${encodeURIComponent(res.error)}`);
      }
      return reply.redirect('/me?trade_msg=Trade+offer+declined.');
    }
  );

  // POST /me/trades/:id/cancel
  app.post(
    '/me/trades/:id/cancel',
    { preHandler: requireAuth, preValidation: app.csrfProtection },
    async (request, reply) => {
      const res = cancelTrade(db, clock, {
        tradeId: Number(request.params.id),
        actorMember: request.member,
      });
      if (!res.ok) {
        return reply.redirect(`/me?trade_err=${encodeURIComponent(res.error)}`);
      }
      return reply.redirect('/me?trade_msg=Trade+offer+cancelled.');
    }
  );

  // POST /me/push/test — send a test push to the signed-in member's devices
  app.post(
    '/me/push/test',
    { preHandler: requireAuth, preValidation: app.csrfProtection },
    async (request, reply) => {
      const res = await sendTestPush(db, clock, pushService, {
        targetMember: request.member,
        actorMember: request.member,
      });
      if (!res.ok) {
        return reply.redirect(`/me?push_err=${encodeURIComponent(res.error)}`);
      }
      return reply.redirect(
        `/me?push_msg=${encodeURIComponent(`Test push sent to ${res.sent} device${res.sent === 1 ? '' : 's'}.`)}`
      );
    }
  );

  // POST /me/push/tests/:id/respond — in-app fallback for Yes/No confirmation
  app.post(
    '/me/push/tests/:id/respond',
    { preHandler: requireAuth, preValidation: app.csrfProtection },
    async (request, reply) => {
      const response = String(request.body?.response || '');
      const res = recordTestPushResponse(db, clock, {
        testPushId: Number(request.params.id),
        actorMember: request.member,
        response,
        via: 'app',
      });
      if (!res.ok) {
        return reply.redirect(`/me?push_err=${encodeURIComponent(res.error)}`);
      }
      const label = res.record.response === 'yes' ? 'Yes' : 'No';
      const msg = res.alreadyRecorded
        ? `Response already recorded (${label}).`
        : `Test notification response recorded (${label}).`;
      return reply.redirect(`/me?push_msg=${encodeURIComponent(msg)}`);
    }
  );

  // GET /me/summary.json — polled every 20s while page is visible
  app.get('/me/summary.json', { preHandler: requireAuth }, async (request, reply) => {
    const summary = buildMemberSummary(db, clock, request.member);
    const trades = getMemberTradesContext(db, clock, request.member);
    return reply.send({
      outstandingCount: summary.outstandingCount,
      totalForRing: summary.totalForRing,
      locked: summary.lockInfo.locked,
      overdue: summary.lockInfo.overdue,
      pendingApproval: summary.waitingCheck.length,
      incomingTradesCount: trades.incomingPending.length,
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
