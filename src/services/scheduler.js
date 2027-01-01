import { runBackup } from './backup.js';
import { expireBonusOffers } from './bonus.js';
import { recomputeAndSyncLocks } from './homeassistant.js';
import { processDueNotifications } from './notifications.js';
import {
  applyHolidaysToOpenOccurrences,
  generateOccurrencesForCurrentWeek,
  promotePendingTriggerRuns,
} from './occurrences.js';

/**
 * Create the 60s re-entrancy-guarded scheduler loop.
 * Executes Section 8 steps 1-7 on each tick.
 */
export function createScheduler(
  db,
  clock,
  { config = {}, pushService = null, fetchImpl = fetch, logger = console } = {}
) {
  let running = false;
  let pending = null;
  let timer = null;
  let lastTickAt = null;
  let lastBackupDate = null;

  async function executeOnce({ forceReconcile = false } = {}) {
    const nowIso = clock.nowIso();

    // 1. Expire overrides whose expires_at has passed, prune expired sessions, and expire bonus offers
    db.prepare('DELETE FROM overrides WHERE expires_at IS NOT NULL AND expires_at <= ?').run(
      nowIso
    );
    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(nowIso);
    db.prepare('DELETE FROM login_tokens WHERE expires_at <= ?').run(nowIso);
    expireBonusOffers(db, clock);

    // 2. Apply active holidays
    applyHolidaysToOpenOccurrences(db, clock);

    // 3. Generate daily and every_n_weeks occurrences for today through Sunday
    generateOccurrencesForCurrentWeek(db, clock);

    // 4. Promote pending trigger runs whose live_at <= now
    await promotePendingTriggerRuns(db, clock, {
      pushService,
      lockSyncFn: null, // step 6 handles lock recompute for all ha_key members
    });

    // 5. Send due notifications (appear, reminder, overdue)
    if (pushService) {
      await processDueNotifications(db, clock, pushService);
    }

    // 6. Recompute lock state & sync HA webhook
    await recomputeAndSyncLocks(db, clock, {
      config,
      pushService,
      fetchImpl,
      forceReconcile,
    });

    // Nightly backup check (once per day after 02:00 London time)
    const nowDt = clock.now();
    const todayStr = nowDt.toISODate();
    if (
      config.DATABASE_PATH &&
      config.DATABASE_PATH !== ':memory:' &&
      nowDt.hour >= 2 &&
      lastBackupDate !== todayStr
    ) {
      try {
        runBackup(db, clock, {
          databasePath: config.DATABASE_PATH,
          keepDays: config.BACKUP_KEEP_DAYS ?? 14,
        });
        lastBackupDate = todayStr;
      } catch (err) {
        logger?.error?.({ err: err?.message }, 'Nightly backup failed');
      }
    }

    // 7. Write heartbeat for /healthz
    lastTickAt = clock.nowMillis();
    return { skipped: false, lastTickAt };
  }

  async function tick({ forceReconcile = false, skipIfRunning = false } = {}) {
    if (running) {
      if (skipIfRunning) {
        return { skipped: true };
      }
      if (!pending) {
        let resolve;
        let reject;
        const promise = new Promise((res, rej) => {
          resolve = res;
          reject = rej;
        });
        pending = { forceReconcile: Boolean(forceReconcile), promise, resolve, reject };
      } else if (forceReconcile) {
        pending.forceReconcile = true;
      }
      return pending.promise;
    }

    running = true;
    try {
      let result;
      try {
        result = await executeOnce({ forceReconcile });
      } catch (err) {
        logger?.error?.({ err: err?.message, stack: err?.stack }, 'Scheduler tick error');
        // Drain any queued follow-up ticks before rethrowing the first error
        while (pending) {
          const next = pending;
          pending = null;
          try {
            const followUp = await executeOnce({ forceReconcile: next.forceReconcile });
            next.resolve(followUp);
          } catch (nextErr) {
            logger?.error?.(
              { err: nextErr?.message, stack: nextErr?.stack },
              'Scheduler tick error'
            );
            next.reject(nextErr);
          }
        }
        throw err;
      }

      while (pending) {
        const next = pending;
        pending = null;
        try {
          const followUp = await executeOnce({ forceReconcile: next.forceReconcile });
          next.resolve(followUp);
        } catch (nextErr) {
          logger?.error?.({ err: nextErr?.message, stack: nextErr?.stack }, 'Scheduler tick error');
          next.reject(nextErr);
        }
      }

      return result;
    } finally {
      running = false;
    }
  }

  function start(intervalMs = 60_000) {
    tick({ forceReconcile: true, skipIfRunning: true }).catch((err) => {
      logger?.error?.({ err: err?.message }, 'Initial scheduler tick failed');
    });
    timer = setInterval(() => {
      tick({ forceReconcile: false, skipIfRunning: true }).catch((err) => {
        logger?.error?.({ err: err?.message }, 'Scheduled tick failed');
      });
    }, intervalMs);
    if (timer.unref) timer.unref();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function getLastTickAt() {
    return lastTickAt;
  }

  return {
    tick,
    start,
    stop,
    getLastTickAt,
  };
}
