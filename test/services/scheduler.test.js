import { describe, it, expect } from 'vitest';
import { createClock } from '../../src/clock.js';
import { openDatabase } from '../../src/db/index.js';
import { createScheduler } from '../../src/services/scheduler.js';
import { completeOccurrence, fireTrigger, swapWeeklyRota } from '../../src/services/occurrences.js';
import { seedDatabase } from '../../scripts/seed.js';

describe('scheduler & occurrences integration', () => {
  it('generates idempotent occurrences for a seeded week, respects alternate & rota swap, and promotes triggers', async () => {
    const clock = createClock({ fixed: '2026-12-14T06:05:00' }); // Monday 06:05 Europe/London
    const db = openDatabase(':memory:', { tz: clock.tz, now: clock.now() });
    await seedDatabase(db, clock, { defaultPassword: 'TestPassword123!' });

    const scheduler = createScheduler(db, clock, { config: { LOCK_RECONCILE_MINUTES: 5 } });
    await scheduler.tick();
    const firstCount = db.prepare('SELECT COUNT(*) AS c FROM occurrences').get().c;
    expect(firstCount).toBeGreaterThan(0);

    // Second tick is completely idempotent
    await scheduler.tick();
    const secondCount = db.prepare('SELECT COUNT(*) AS c FROM occurrences').get().c;
    expect(secondCount).toBe(firstCount);

    // Check alternate chore ("Empty living room bin"): only 1 open occurrence exists (for Son)
    const binChore = db.prepare("SELECT * FROM chores WHERE title = 'Empty living room bin'").get();
    const binOccs = db.prepare('SELECT * FROM occurrences WHERE chore_id = ?').all(binChore.id);
    expect(binOccs).toHaveLength(1);
    const son = db.prepare("SELECT * FROM members WHERE username = 'son'").get();
    const daughter = db.prepare("SELECT * FROM members WHERE username = 'daughter'").get();
    expect(binOccs[0].member_id).toBe(son.id);

    // Complete Son's turn -> advances rotation_index to 1 (Daughter)
    await completeOccurrence(db, clock, { occurrenceId: binOccs[0].id, actorMember: son });
    const updatedBinChore = db.prepare('SELECT * FROM chores WHERE id = ?').get(binChore.id);
    expect(updatedBinChore.rotation_index).toBe(1);

    // Advance to next week -> generates for Daughter
    clock.setFixed('2026-12-21T06:05:00');
    await scheduler.tick();
    const nextWeekBin = db
      .prepare("SELECT * FROM occurrences WHERE chore_id = ? AND status = 'open'")
      .all(binChore.id);
    expect(nextWeekBin).toHaveLength(1);
    expect(nextWeekBin[0].member_id).toBe(daughter.id);

    // Swap weekly rota reassigns open rotate_weekly occurrences this week
    const dishwasherChore = db
      .prepare("SELECT * FROM chores WHERE title = 'Empty & fill the dishwasher'")
      .get();
    const beforeSwap = db
      .prepare(
        "SELECT DISTINCT member_id FROM occurrences WHERE chore_id = ? AND status = 'open' AND period_key >= '2026-12-21'"
      )
      .all(dishwasherChore.id);
    expect(beforeSwap).toHaveLength(1);
    const originalAssignee = beforeSwap[0].member_id;

    await swapWeeklyRota(db, clock, { actor: 'dad' });
    const afterSwap = db
      .prepare(
        "SELECT DISTINCT member_id FROM occurrences WHERE chore_id = ? AND status = 'open' AND period_key >= '2026-12-21'"
      )
      .all(dishwasherChore.id);
    expect(afterSwap).toHaveLength(1);
    expect(afterSwap[0].member_id).not.toBe(originalAssignee);

    // Fire Dinner trigger (2 min warning) -> pending, then advance 2 min -> live
    const fired = await fireTrigger(db, clock, { slug: 'dinner', firedBy: 'dad' });
    expect(fired.ok).toBe(true);
    expect(fired.run.status).toBe('pending');

    clock.advance({ minutes: 2 });
    await scheduler.tick();
    const liveRun = db.prepare('SELECT * FROM trigger_runs WHERE id = ?').get(fired.run.id);
    expect(liveRun.status).toBe('live');

    const dinnerOccs = db
      .prepare('SELECT * FROM occurrences WHERE trigger_run_id = ?')
      .all(fired.run.id);
    expect(dinnerOccs).toHaveLength(2);

    db.close();
  });

  it('cancels open non-trigger occurrences during chore_pause but keeps trigger runs working', async () => {
    const clock = createClock({ fixed: '2026-12-14T08:00:00' });
    const db = openDatabase(':memory:', { tz: clock.tz, now: clock.now() });
    await seedDatabase(db, clock, { defaultPassword: 'TestPassword123!' });
    const scheduler = createScheduler(db, clock);
    await scheduler.tick();

    // Fire dinner trigger immediately during holiday
    await fireTrigger(db, clock, {
      slug: 'dinner',
      firedBy: 'dad',
      warningMinutesOverride: 0,
    });

    // Start chore_pause
    db.prepare(
      "INSERT INTO holidays (type, label, start_date, end_date) VALUES ('chore_pause', 'Half term', '2026-12-14', '2026-12-20')"
    ).run();
    await scheduler.tick();

    const openNonTrigger = db
      .prepare(
        "SELECT COUNT(*) AS c FROM occurrences WHERE status = 'open' AND trigger_run_id IS NULL"
      )
      .get().c;
    expect(openNonTrigger).toBe(0);

    const openTrigger = db
      .prepare(
        "SELECT COUNT(*) AS c FROM occurrences WHERE status = 'open' AND trigger_run_id IS NOT NULL"
      )
      .get().c;
    expect(openTrigger).toBe(2);

    db.close();
  });

  it('coalesces explicit tick() while running and prunes expired sessions', async () => {
    const clock = createClock({ fixed: '2026-12-14T08:00:00' });
    const db = openDatabase(':memory:', { tz: clock.tz, now: clock.now() });
    await seedDatabase(db, clock, { defaultPassword: 'TestPassword123!' });
    const son = db.prepare("SELECT * FROM members WHERE username = 'son'").get();

    // Seed one expired session and one active session
    db.prepare(
      `INSERT INTO sessions (id, member_id, created_at, last_seen_at, expires_at, persistent)
       VALUES ('expired-sid', ?, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', 1),
              ('active-sid', ?, '2026-12-14T07:00:00.000Z', '2026-12-14T07:00:00.000Z', '2026-12-28T00:00:00.000Z', 1)`
    ).run(son.id, son.id);

    let releaseFetch;
    const fetchStarted = new Promise((resolve) => {
      releaseFetch = resolve;
    });
    let unblockFetch;
    const fetchGate = new Promise((resolve) => {
      unblockFetch = resolve;
    });
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      if (calls === 1) {
        releaseFetch();
        await fetchGate;
      }
      return { ok: true, status: 200 };
    };

    const scheduler = createScheduler(db, clock, {
      config: { HA_WEBHOOK_URL: 'http://ha.local/hook', LOCK_RECONCILE_MINUTES: 5 },
      fetchImpl,
    });

    const firstTick = scheduler.tick();
    await fetchStarted;

    // Insert a chore_pause while the first tick is waiting on webhook I/O
    db.prepare(
      "INSERT INTO holidays (type, label, start_date, end_date) VALUES ('chore_pause', 'In-flight pause', '2026-12-14', '2026-12-20')"
    ).run();

    // Explicit follow-up tick() must NOT be skipped; skipIfRunning tick() must skip
    const skipped = await scheduler.tick({ skipIfRunning: true });
    expect(skipped.skipped).toBe(true);

    const followUp = scheduler.tick();
    unblockFetch();

    const [r1, r2] = await Promise.all([firstTick, followUp]);
    expect(r1.skipped).toBe(false);
    expect(r2.skipped).toBe(false);

    // Follow-up tick cancelled open non-trigger occurrences created during tick 1
    const remainingOpen = db
      .prepare(
        "SELECT COUNT(*) AS c FROM occurrences WHERE status = 'open' AND trigger_run_id IS NULL"
      )
      .get().c;
    expect(remainingOpen).toBe(0);

    // Expired session pruned, active session kept
    const sessionIds = db
      .prepare('SELECT id FROM sessions')
      .all()
      .map((r) => r.id);
    expect(sessionIds).toEqual(['active-sid']);

    db.close();
  });
});
