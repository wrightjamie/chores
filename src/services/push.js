import webpush from 'web-push';

/**
 * Create a Web Push service wrapper.
 * Automatically deletes subscriptions that return 404 or 410.
 *
 * @param {import('better-sqlite3').Database} db
 * @param {ReturnType<import('../clock.js').createClock>} clock
 * @param {{
 *   vapidPublicKey?: string,
 *   vapidPrivateKey?: string,
 *   vapidSubject?: string,
 *   sender?: (sub: object, payload: string) => Promise<any>,
 *   logger?: { warn?: Function, error?: Function },
 * }} [options]
 */
export function createPushService(
  db,
  clock,
  {
    vapidPublicKey = '',
    vapidPrivateKey = '',
    vapidSubject = 'mailto:admin@example.com',
    sender = null,
    logger = console,
  } = {}
) {
  const configured = Boolean(vapidPublicKey && vapidPrivateKey);

  if (configured && !sender) {
    webpush.setVapidDetails(
      vapidSubject || 'mailto:admin@example.com',
      vapidPublicKey,
      vapidPrivateKey
    );
  }

  const sendFn =
    sender ||
    ((sub, payloadStr) => {
      if (!configured) {
        return Promise.resolve({ skipped: true });
      }
      return webpush.sendNotification(
        {
          endpoint: sub.endpoint,
          keys: { p256dh: sub.p256dh, auth: sub.auth },
        },
        payloadStr
      );
    });

  return {
    isConfigured() {
      return configured || Boolean(sender);
    },

    saveSubscription(memberId, subscription, userAgent = null) {
      const nowIso = clock.nowIso();
      db.prepare(
        `INSERT INTO push_subscriptions (member_id, endpoint, p256dh, auth, user_agent, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(endpoint) DO UPDATE SET
           member_id = excluded.member_id,
           p256dh = excluded.p256dh,
           auth = excluded.auth,
           user_agent = excluded.user_agent`
      ).run(
        memberId,
        subscription.endpoint,
        subscription.keys.p256dh,
        subscription.keys.auth,
        userAgent ? String(userAgent).slice(0, 255) : null,
        nowIso
      );
    },

    removeSubscription(memberId, endpoint) {
      db.prepare('DELETE FROM push_subscriptions WHERE member_id = ? AND endpoint = ?').run(
        memberId,
        endpoint
      );
    },

    async sendPushToMember(memberId, payload) {
      const subs = db.prepare('SELECT * FROM push_subscriptions WHERE member_id = ?').all(memberId);
      if (subs.length === 0) return { sent: 0, deleted: 0 };

      const payloadStr = JSON.stringify(payload);
      let sent = 0;
      let deleted = 0;

      for (const sub of subs) {
        try {
          const res = await sendFn(sub, payloadStr);
          if (!res?.skipped) {
            db.prepare('UPDATE push_subscriptions SET last_ok_at = ? WHERE id = ?').run(
              clock.nowIso(),
              sub.id
            );
            sent += 1;
          }
        } catch (err) {
          const status = err?.statusCode;
          if (status === 404 || status === 410) {
            db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(sub.id);
            deleted += 1;
          } else {
            logger?.warn?.({ err: err?.message, status, subId: sub.id }, 'Web Push send failed');
          }
        }
      }

      return { sent, deleted };
    },

    async sendPushToParents(payload, { onlyNotifyOnCompletion = false } = {}) {
      const sql = onlyNotifyOnCompletion
        ? "SELECT id FROM members WHERE role = 'parent' AND notify_on_completion = 1"
        : "SELECT id FROM members WHERE role = 'parent'";
      const parents = db.prepare(sql).all();
      let sent = 0;
      let deleted = 0;
      for (const p of parents) {
        const res = await this.sendPushToMember(p.id, payload);
        sent += res.sent;
        deleted += res.deleted;
      }
      return { sent, deleted };
    },
  };
}
