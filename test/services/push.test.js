import { describe, it, expect } from 'vitest';
import { createClock } from '../../src/clock.js';
import { openDatabase } from '../../src/db/index.js';
import { createPushService } from '../../src/services/push.js';
import { processDueNotifications } from '../../src/services/notifications.js';

describe('push & notifications service', () => {
  it('deletes 404/410 subscriptions and respects school_hours + school_holiday override', async () => {
    // Monday 10:00 (inside school hours)
    const clock = createClock({ fixed: '2026-12-14T10:00:00' });
    const db = openDatabase(':memory:', { tz: clock.tz, now: clock.now() });

    db.prepare(
      `INSERT INTO members (username, display_name, role, password_hash, attends_school, created_at)
       VALUES ('son', 'Son', 'child', 'hash', 1, ?)`
    ).run(clock.nowIso());
    const son = db.prepare("SELECT * FROM members WHERE username = 'son'").get();

    const sent = [];
    let fail410 = false;
    const pushService = createPushService(db, clock, {
      sender: async (sub, payloadStr) => {
        if (fail410) {
          const err = new Error('Gone');
          err.statusCode = 410;
          throw err;
        }
        sent.push({ endpoint: sub.endpoint, payload: JSON.parse(payloadStr) });
      },
    });

    pushService.saveSubscription(son.id, {
      endpoint: 'https://push.example/sub1',
      keys: { p256dh: 'p256', auth: 'auth' },
    });

    db.prepare(
      `INSERT INTO chores (title, assignment_json, schedule_json, created_at, updated_at)
       VALUES ('Dishwasher', '{"type":"member","member_id":1}', '{"type":"daily","days":[1],"appears":"06:00","due":"19:00"}', ?, ?)`
    ).run(clock.nowIso(), clock.nowIso());
    const choreId = db.prepare('SELECT id FROM chores LIMIT 1').get().id;

    db.prepare(
      `INSERT INTO occurrences (
         chore_id, member_id, period_key, title, overdue_impacts_json, appears_at, due_at, status
       ) VALUES (?, ?, '2026-12-14', 'Dishwasher', '["notify_assignee"]', '2026-12-14T06:00:00.000Z', '2026-12-14T19:00:00.000Z', 'open')`
    ).run(choreId, son.id);

    // Held during school hours
    await processDueNotifications(db, clock, pushService);
    expect(sent).toHaveLength(0);

    // Add school_holiday -> delivers immediately
    db.prepare(
      "INSERT INTO holidays (type, label, start_date, end_date) VALUES ('school_holiday', 'Inset day', '2026-12-14', '2026-12-14')"
    ).run();
    await processDueNotifications(db, clock, pushService);
    expect(sent).toHaveLength(1);
    expect(sent[0].payload.title).toContain('Morning chores');

    // Second call does not resend (notified_appear_at set)
    await processDueNotifications(db, clock, pushService);
    expect(sent).toHaveLength(1);

    // 410 Gone deletes subscription
    fail410 = true;
    await pushService.sendPushToMember(son.id, { title: 'Test' });
    const remaining = db.prepare('SELECT * FROM push_subscriptions').all();
    expect(remaining).toHaveLength(0);

    db.close();
  });
});
