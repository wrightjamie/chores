import { runBackup } from './backup.js';
import { recomputeAndSyncLocks } from './homeassistant.js';
import { processDueNotifications } from './notifications.js';
import {
  applyHolidaysToOpenOccurrences,
  generateOccurrencesForCurrentWeek,
  promotePendingTriggerRuns,
} from './occurrences.js';
import { expireStaleTrades } from './trades.js';

/**
 * Delete expired sessions, audit events older than 90 days, and push test logs older than 30 days.
 * @param {import('better-sqlite3').Database} db
 * @param {ReturnType<import('../clock.js').createClock>} clock
 */
export function pruneOldRecords(db, clock) {
  const nowDt = clock.now();
  const nowIso = nowDt.toUTC().toISO();
  const eventsCutoff = nowDt.minus({ days: 90 }).toUTC().toISO();
  const pushTestsCutoff = nowDt.minus({ days: 30 }).toUTC().toISO();

  const sessions = db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(nowIso).changes;
  const events = db.prepare('DELETE FROM events WHERE at < ?').run(eventsCutoff).changes;
  const pushTests = db
    .prepare('DELETE FROM push_test_logs WHERE sent_at < ?')
    .run(pushTestsCutoff).changes;

  return { sessions, events, pushTests };
}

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
  let timer = null;
  let lastTickAt = null;
  let lastBackupDate = null;
  let lastPruneDate = null;

  async function tick({ forceReconcile = false } = {}) {
    if (running) {
      return { skipped: true };
    }
    running = true;
    try {
      const nowIso = clock.nowIso();

      // 1. Expire overrides whose expires_at has passed
      db.prepare('DELETE FROM overrides WHERE expires_at IS NOT NULL AND expires_at <= ?').run(
        nowIso
      );

      // 2. Apply active holidays
      applyHolidaysToOpenOccurrences(db, clock);

      // 3. Generate daily and every_n_weeks occurrences for today through Sunday
      generateOccurrencesForCurrentWeek(db, clock);

      // 3b. Expire pending chore trades whose occurrences are no longer open or became overdue
      expireStaleTrades(db, clock);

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

      // Nightly backup & housekeeping check (once per day after 02:00 local time)
      const nowDt = clock.now();
      const todayStr = nowDt.toISODate();
      if (nowDt.hour >= 2 && lastPruneDate !== todayStr) {
        try {
          pruneOldRecords(db, clock);
          lastPruneDate = todayStr;
        } catch (err) {
          logger?.error?.({ err: err?.message }, 'Nightly record pruning failed');
        }
      }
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
    } catch (err) {
      logger?.error?.({ err: err?.message, stack: err?.stack }, 'Scheduler tick error');
      throw err;
    } finally {
      running = false;
    }
  }

  function start(intervalMs = 60_000) {
    tick({ forceReconcile: true }).catch((err) => {
      logger?.error?.({ err: err?.message }, 'Initial scheduler tick failed');
    });
    timer = setInterval(() => {
      tick({ forceReconcile: false }).catch((err) => {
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
