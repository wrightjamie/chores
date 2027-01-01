import { z } from 'zod';
import { computeMemberLockState } from '../domain/locks.js';
import { APP_VERSION } from '../domain/version.js';
import { verifyApiToken } from '../services/auth.js';
import { claimBonusOffer } from '../services/bonus.js';
import { loadLockStateInputs } from '../services/homeassistant.js';
import { recordTestPushResponse } from '../services/notifications.js';
import {
  approveOccurrence,
  cancelPendingTriggerRun,
  completeOccurrence,
  fireTrigger,
  undoOccurrence,
} from '../services/occurrences.js';
import { getMembersWeeklyScores, rateOccurrence } from '../services/ratings.js';
import { createVerifyOriginHost, requireAuth, requireParent } from './helpers.js';

const subscribeSchema = z.object({
  endpoint: z.string().url(),
  keys: z.object({
    p256dh: z.string().min(1),
    auth: z.string().min(1),
  }),
});

const testPushRespondSchema = z.object({
  response: z.enum(['yes', 'no']),
  via: z.enum(['notification', 'app']).optional(),
});

const rateBodySchema = z.object({
  rating: z.coerce.number().int().min(1).max(5),
});

const fireBodySchema = z
  .object({
    warning_minutes: z.number().int().min(0).max(120).optional(),
    deadline: z
      .union([
        z.object({ mode: z.literal('immediate') }),
        z.object({ mode: z.literal('minutes'), value: z.number().int().min(1).max(1440) }),
        z.object({
          mode: z.literal('time'),
          value: z.string().regex(/^([01]\d|2[0-3]):([0-5]\d)$/),
        }),
      ])
      .optional(),
  })
  .optional();

export function registerApiRoutes(app, { db, clock, config, pushService, lockSyncFn }) {
  const verifyOrigin = createVerifyOriginHost(config);

  // VAPID public key for browser push subscription
  app.get('/api/push/vapid-public-key', { preHandler: requireAuth }, async (_request, reply) => {
    return reply.send({ publicKey: config.VAPID_PUBLIC_KEY || '' });
  });

  // POST /api/push/subscribe
  app.post(
    '/api/push/subscribe',
    { preHandler: [requireAuth, verifyOrigin] },
    async (request, reply) => {
      const parsed = subscribeSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Invalid push subscription' });
      }
      pushService.saveSubscription(
        request.member.id,
        parsed.data,
        request.headers['user-agent'] || null
      );
      return reply.send({ ok: true });
    }
  );

  // POST /api/push/unsubscribe
  app.post(
    '/api/push/unsubscribe',
    { preHandler: [requireAuth, verifyOrigin] },
    async (request, reply) => {
      const endpoint = request.body?.endpoint;
      if (typeof endpoint === 'string' && endpoint) {
        pushService.removeSubscription(request.member.id, endpoint);
      }
      return reply.send({ ok: true });
    }
  );

  // POST /api/push/tests/:id/respond — used by SW notification Yes/No actions
  app.post(
    '/api/push/tests/:id/respond',
    { preHandler: [requireAuth, verifyOrigin] },
    async (request, reply) => {
      const parsed = testPushRespondSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Invalid response' });
      }
      const res = recordTestPushResponse(db, clock, {
        testPushId: Number(request.params.id),
        actorMember: request.member,
        response: parsed.data.response,
        via: parsed.data.via || 'notification',
      });
      if (!res.ok) {
        return reply.code(res.statusCode).send({ error: res.error });
      }
      return reply.send({ ok: true, alreadyRecorded: res.alreadyRecorded, testPush: res.record });
    }
  );

  // POST /api/occurrences/:id/done — used by SW notification action & progressive enhancement
  app.post(
    '/api/occurrences/:id/done',
    { preHandler: [requireAuth, verifyOrigin] },
    async (request, reply) => {
      const occurrenceId = Number(request.params.id);
      const via = request.body?.via === 'notification' ? 'notification' : 'app';
      const res = await completeOccurrence(db, clock, {
        occurrenceId,
        actorMember: request.member,
        via,
        pushService,
        lockSyncFn,
      });
      if (!res.ok) {
        return reply.code(res.statusCode).send({ error: res.error });
      }
      return reply.send({ ok: true, occurrence: res.occurrence });
    }
  );

  // POST /api/occurrences/:id/undo — progressive enhancement toast undo
  app.post(
    '/api/occurrences/:id/undo',
    { preHandler: [requireAuth, verifyOrigin] },
    async (request, reply) => {
      const occurrenceId = Number(request.params.id);
      const res = await undoOccurrence(db, clock, {
        occurrenceId,
        actorMember: request.member,
        lockSyncFn,
      });
      if (!res.ok) {
        return reply.code(res.statusCode).send({ error: res.error });
      }
      return reply.send({ ok: true, occurrence: res.occurrence });
    }
  );

  // POST /api/occurrences/:id/approve — parent-only (used by SW ✅ Approve action)
  app.post(
    '/api/occurrences/:id/approve',
    { preHandler: [requireParent, verifyOrigin] },
    async (request, reply) => {
      const occurrenceId = Number(request.params.id);
      const rawRating = request.body?.rating;
      const rating =
        rawRating !== undefined && rawRating !== null && String(rawRating).trim() !== ''
          ? Number(rawRating)
          : null;
      const res = await approveOccurrence(db, clock, {
        occurrenceId,
        parentMember: request.member,
        rating,
        pushService,
        lockSyncFn,
      });
      if (!res.ok) {
        return reply.code(res.statusCode).send({ error: res.error });
      }
      return reply.send({ ok: true, occurrence: res.occurrence });
    }
  );

  // POST /api/occurrences/:id/rate — parent-only JSON rating endpoint
  app.post(
    '/api/occurrences/:id/rate',
    { preHandler: [requireParent, verifyOrigin] },
    async (request, reply) => {
      const parsed = rateBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Rating must be an integer between 1 and 5' });
      }
      const res = rateOccurrence(db, clock, {
        occurrenceId: Number(request.params.id),
        parentMember: request.member,
        rating: parsed.data.rating,
      });
      if (!res.ok) {
        return reply.code(res.statusCode).send({ error: res.error });
      }
      return reply.send({ ok: true, occurrence: res.occurrence, score: res.score });
    }
  );

  // POST /api/bonus-offers/:id/claim — used by SW notification 🙋 Claim action
  app.post(
    '/api/bonus-offers/:id/claim',
    { preHandler: [requireAuth, verifyOrigin] },
    async (request, reply) => {
      const res = claimBonusOffer(db, clock, {
        offerId: Number(request.params.id),
        member: request.member,
      });
      if (!res.ok) {
        return reply.code(res.statusCode).send({ error: res.error });
      }
      return reply.send({ ok: true, offer: res.offer, occurrence: res.occurrence });
    }
  );

  // ---- Home Assistant / External API v1 (Bearer token) ----

  // GET /api/v1/status (token scope: status:read)
  app.get('/api/v1/status', async (request, reply) => {
    const token = verifyApiToken(db, clock, request.headers.authorization, 'status:read');
    if (!token) {
      return reply.code(401).send({ error: 'Invalid or missing API token' });
    }

    const nowIso = clock.nowIso();
    const members = db
      .prepare('SELECT * FROM members WHERE ha_key IS NOT NULL ORDER BY sort_order ASC, id ASC')
      .all();

    const memberIds = members.map((m) => m.id);
    const { occurrencesByMember, overridesByMember } = loadLockStateInputs(db, memberIds);
    const weeklyScores = getMembersWeeklyScores(db, clock, memberIds);

    const result = members.map((m) => {
      const occs = occurrencesByMember.get(m.id) || [];
      const override = overridesByMember.get(m.id) || null;
      const state = computeMemberLockState({ member: m, occurrences: occs, override, nowIso });
      const score = weeklyScores.get(m.id);
      return {
        ha_key: state.ha_key,
        locked: state.locked,
        outstanding: state.outstanding,
        overdue: state.overdue,
        pending_approval: state.pending_approval,
        next_due_at: state.next_due_at,
        weekly_score: score ? score.finalScore : null,
      };
    });

    return reply.send({ version: APP_VERSION, members: result });
  });

  // POST /api/v1/triggers/:slug/fire (token scope: triggers:fire)
  app.post('/api/v1/triggers/:slug/fire', async (request, reply) => {
    const token = verifyApiToken(db, clock, request.headers.authorization, 'triggers:fire');
    if (!token) {
      return reply.code(401).send({ error: 'Invalid or missing API token' });
    }

    const parsed = fireBodySchema.safeParse(request.body || undefined);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid trigger options' });
    }

    const res = await fireTrigger(db, clock, {
      slug: request.params.slug,
      firedBy: `api:${token.name}`,
      warningMinutesOverride: parsed.data?.warning_minutes ?? null,
      deadlineOverride: parsed.data?.deadline ?? null,
      pushService,
      lockSyncFn,
    });

    if (!res.ok) {
      return reply.code(res.statusCode).send({ error: res.error });
    }
    return reply.send({ ok: true, run: res.run });
  });

  // POST /api/v1/triggers/:slug/cancel (token scope: triggers:fire)
  app.post('/api/v1/triggers/:slug/cancel', async (request, reply) => {
    const token = verifyApiToken(db, clock, request.headers.authorization, 'triggers:fire');
    if (!token) {
      return reply.code(401).send({ error: 'Invalid or missing API token' });
    }

    const res = cancelPendingTriggerRun(db, clock, {
      slug: request.params.slug,
      actor: `api:${token.name}`,
    });
    if (!res.ok) {
      return reply.code(res.statusCode).send({ error: res.error });
    }
    return reply.send({ ok: true, runId: res.runId });
  });
}
