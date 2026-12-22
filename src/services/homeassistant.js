import { getSetting } from '../db/index.js';
import { computeMemberLockState } from '../domain/locks.js';
import { logEvent } from './events.js';
import { notifyUnlocked, notifyWebhookFailing } from './notifications.js';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Post a JSON payload to the Home Assistant webhook URL with exponential backoff retry.
 * @param {string} url
 * @param {object} payload
 * @param {{ fetchImpl?: typeof fetch, retryDelaysMs?: number[] }} [options]
 */
async function postWithRetry(url, payload, { fetchImpl = fetch, retryDelaysMs = [250, 750] } = {}) {
  let lastError = null;
  const maxAttempts = retryDelaysMs.length + 1;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) {
        return { ok: true, status: res.status };
      }
      lastError = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastError = err;
    }

    if (attempt < retryDelaysMs.length && retryDelaysMs[attempt] > 0) {
      await sleep(retryDelaysMs[attempt]);
    }
  }

  return { ok: false, error: lastError?.message || 'Webhook delivery failed' };
}

const syncQueues = new WeakMap();

/**
 * Load open/pending occurrences and overrides for a set of member IDs using two bounded queries.
 * @param {import('better-sqlite3').Database} db
 * @param {number[]} memberIds
 */
export function loadLockStateInputs(db, memberIds) {
  const occurrencesByMember = new Map();
  const overridesByMember = new Map();
  if (!memberIds || memberIds.length === 0) {
    return { occurrencesByMember, overridesByMember };
  }

  for (const id of memberIds) {
    occurrencesByMember.set(id, []);
    overridesByMember.set(id, null);
  }

  const placeholders = memberIds.map(() => '?').join(', ');
  const occurrences = db
    .prepare(
      `SELECT * FROM occurrences
       WHERE status IN ('open', 'pending_approval')
         AND member_id IN (${placeholders})
       ORDER BY due_at ASC, id ASC`
    )
    .all(...memberIds);

  for (const occ of occurrences) {
    occurrencesByMember.get(occ.member_id)?.push(occ);
  }

  const overrides = db
    .prepare(`SELECT * FROM overrides WHERE member_id IN (${placeholders})`)
    .all(...memberIds);

  for (const ov of overrides) {
    overridesByMember.set(ov.member_id, ov);
  }

  return { occurrencesByMember, overridesByMember };
}

/**
 * Recompute lock states for all (or selected) ha_key members, update lock_state table,
 * send Home Assistant webhook on change or reconciliation interval, and send unlock notifications.
 * Serialized per database instance so concurrent scheduler ticks and route actions cannot interleave.
 *
 * @param {import('better-sqlite3').Database} db
 * @param {ReturnType<import('../clock.js').createClock>} clock
 * @param {{
 *   config?: { HA_WEBHOOK_URL?: string, LOCK_RECONCILE_MINUTES?: number },
 *   pushService?: ReturnType<import('./push.js').createPushService> | null,
 *   fetchImpl?: typeof fetch,
 *   forceReconcile?: boolean,
 *   memberIds?: number[] | null,
 *   retryDelaysMs?: number[],
 * }} [options]
 */
export function recomputeAndSyncLocks(db, clock, options = {}) {
  const prev = syncQueues.get(db) || Promise.resolve();
  const next = prev.catch(() => {}).then(() => runRecomputeAndSyncLocks(db, clock, options));
  syncQueues.set(db, next);
  return next;
}

async function runRecomputeAndSyncLocks(
  db,
  clock,
  {
    config = {},
    pushService = null,
    fetchImpl = fetch,
    forceReconcile = false,
    memberIds = null,
    retryDelaysMs = [250, 750],
  } = {}
) {
  const nowIso = clock.nowIso();
  const webhookUrl = config.HA_WEBHOOK_URL || getSetting(db, 'ha_webhook_url', '');
  const reconcileMinutes = Number(config.LOCK_RECONCILE_MINUTES || 5);

  const members = db
    .prepare('SELECT * FROM members WHERE ha_key IS NOT NULL ORDER BY sort_order ASC, id ASC')
    .all()
    .filter((m) => !memberIds || memberIds.includes(m.id));

  const targetIds = members.map((m) => m.id);
  const { occurrencesByMember, overridesByMember } = loadLockStateInputs(db, targetIds);
  const lockRows = db.prepare('SELECT * FROM lock_state').all();
  const lockStateMap = new Map(lockRows.map((r) => [r.member_id, r]));

  const upsertLockState = db.prepare(
    `INSERT INTO lock_state (member_id, locked, overdue_count, changed_at, last_sent_at, last_result)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(member_id) DO UPDATE SET
       locked = excluded.locked,
       overdue_count = excluded.overdue_count,
       changed_at = excluded.changed_at,
       last_sent_at = excluded.last_sent_at,
       last_result = excluded.last_result`
  );

  const results = [];

  for (const member of members) {
    const occurrences = occurrencesByMember.get(member.id) || [];
    const override = overridesByMember.get(member.id) || null;
    const prevState = lockStateMap.get(member.id) || null;

    const computed = computeMemberLockState({ member, occurrences, override, nowIso });
    const prevLocked = prevState ? prevState.locked === 1 : false;
    const prevOverdue = prevState ? prevState.overdue_count : 0;

    const lockTransition = prevLocked !== computed.locked;
    const changed = !prevState || lockTransition || prevOverdue !== computed.overdue;
    const unlockedTransition = prevState && prevLocked && !computed.locked;

    const reconcileDue =
      forceReconcile ||
      !prevState?.last_sent_at ||
      Date.parse(nowIso) - Date.parse(prevState.last_sent_at) >= reconcileMinutes * 60 * 1000;

    const changedAt = !prevState || lockTransition ? nowIso : prevState.changed_at;

    let lastSentAt = prevState?.last_sent_at || null;
    let lastResult = prevState?.last_result || null;

    if ((changed || reconcileDue) && webhookUrl) {
      const payload = {
        member: member.ha_key,
        locked: computed.locked,
        overdue: computed.overdue,
        outstanding: computed.outstanding,
        reason: computed.reason,
        ha_actions: computed.ha_actions,
      };
      const delivery = await postWithRetry(webhookUrl, payload, { fetchImpl, retryDelaysMs });
      lastSentAt = nowIso;
      if (delivery.ok) {
        lastResult = `OK (${delivery.status})`;
      } else {
        lastResult = `ERROR: ${delivery.error}`;
        logEvent(db, clock, {
          actor: 'system',
          type: 'ha_webhook_failed',
          memberId: member.id,
          data: { error: delivery.error },
        });
        if (
          pushService &&
          (!prevState?.last_result || !prevState.last_result.startsWith('ERROR:'))
        ) {
          await notifyWebhookFailing(pushService, delivery.error);
        }
      }
    }

    upsertLockState.run(
      member.id,
      computed.locked ? 1 : 0,
      computed.overdue,
      changedAt,
      lastSentAt,
      lastResult
    );

    if (lockTransition) {
      logEvent(db, clock, {
        actor: 'system',
        type: computed.locked ? 'member_locked' : 'member_unlocked',
        memberId: member.id,
        data: { reason: computed.reason, overdue: computed.overdue },
      });
    }

    if (unlockedTransition && pushService) {
      await notifyUnlocked(pushService, member.id);
    }

    results.push({
      memberId: member.id,
      ha_key: member.ha_key,
      ...computed,
      changed,
      last_sent_at: lastSentAt,
      last_result: lastResult,
    });
  }

  return results;
}
