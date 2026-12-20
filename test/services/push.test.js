import { describe, it, expect } from 'vitest';
import { createClock } from '../../src/clock.js';
import { openDatabase } from '../../src/db/index.js';
import { createPushService } from '../../src/services/push.js';
import {
  processDueNotifications,
  recordTestPushResponse,
  sendTestPush,
} from '../../src/services/notifications.js';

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

  it('sends test push with Yes/No actions and records response idempotently', async () => {
    const clock = createClock({ fixed: '2026-12-14T18:00:00' });
    const db = openDatabase(':memory:', { tz: clock.tz, now: clock.now() });

    db.prepare(
      `INSERT INTO members (username, display_name, role, password_hash, created_at)
       VALUES ('dad', 'Dad', 'parent', 'hash', ?)`
    ).run(clock.nowIso());
    db.prepare(
      `INSERT INTO members (username, display_name, role, password_hash, created_at)
       VALUES ('son', 'Son', 'child', 'hash', ?)`
    ).run(clock.nowIso());

    const dad = db.prepare("SELECT * FROM members WHERE username = 'dad'").get();
    const son = db.prepare("SELECT * FROM members WHERE username = 'son'").get();

    // 1. Unconfigured pushService
    const unconfiguredPush = createPushService(db, clock);
    const unconfRes = await sendTestPush(db, clock, unconfiguredPush, {
      targetMember: son,
      actorMember: dad,
    });
    expect(unconfRes.ok).toBe(false);
    expect(unconfRes.reason).toBe('not_configured');

    // 2. Configured pushService with no subscriptions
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

    const noSubRes = await sendTestPush(db, clock, pushService, {
      targetMember: son,
      actorMember: dad,
    });
    expect(noSubRes.ok).toBe(false);
    expect(noSubRes.reason).toBe('no_subscriptions');
    expect(db.prepare('SELECT COUNT(*) AS cnt FROM push_test_logs').get().cnt).toBe(0);

    // 3. Expired subscription (410) cleans up subscription and placeholder log row
    pushService.saveSubscription(son.id, {
      endpoint: 'https://push.example/expired',
      keys: { p256dh: 'p256', auth: 'auth' },
    });
    fail410 = true;
    const expiredRes = await sendTestPush(db, clock, pushService, {
      targetMember: son,
      actorMember: dad,
    });
    expect(expiredRes.ok).toBe(false);
    expect(expiredRes.reason).toBe('subscriptions_expired');
    expect(expiredRes.deleted).toBe(1);
    expect(db.prepare('SELECT COUNT(*) AS cnt FROM push_test_logs').get().cnt).toBe(0);

    // 4. Successful send creates log row, audit event, and Yes/No payload actions
    fail410 = false;
    pushService.saveSubscription(son.id, {
      endpoint: 'https://push.example/sub-ok',
      keys: { p256dh: 'p256', auth: 'auth' },
    });

    const okRes = await sendTestPush(db, clock, pushService, {
      targetMember: son,
      actorMember: dad,
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.sent).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0].payload.actions).toEqual([
      { action: 'test_yes', title: '✅ Yes' },
      { action: 'test_no', title: '❌ No' },
    ]);
    expect(sent[0].payload.data.testPushId).toBe(okRes.testPushId);
    expect(sent[0].payload.data.url).toBe(`/me?test_push=${okRes.testPushId}`);

    const sentEvent = db.prepare("SELECT * FROM events WHERE type = 'push_test_sent'").get();
    expect(sentEvent).toBeTruthy();

    // 5. Validation & authorization checks on recordTestPushResponse
    expect(
      recordTestPushResponse(db, clock, {
        testPushId: okRes.testPushId,
        actorMember: son,
        response: 'maybe',
      }).statusCode
    ).toBe(400);

    expect(
      recordTestPushResponse(db, clock, {
        testPushId: 9999,
        actorMember: son,
        response: 'yes',
      }).statusCode
    ).toBe(404);

    expect(
      recordTestPushResponse(db, clock, {
        testPushId: okRes.testPushId,
        actorMember: dad,
        response: 'yes',
      }).statusCode
    ).toBe(403);

    // 6. First response is recorded; second call preserves first response
    const firstResp = recordTestPushResponse(db, clock, {
      testPushId: okRes.testPushId,
      actorMember: son,
      response: 'yes',
      via: 'notification',
    });
    expect(firstResp.ok).toBe(true);
    expect(firstResp.alreadyRecorded).toBe(false);
    expect(firstResp.record.response).toBe('yes');
    expect(firstResp.record.responded_via).toBe('notification');

    const secondResp = recordTestPushResponse(db, clock, {
      testPushId: okRes.testPushId,
      actorMember: son,
      response: 'no',
      via: 'app',
    });
    expect(secondResp.ok).toBe(true);
    expect(secondResp.alreadyRecorded).toBe(true);
    expect(secondResp.record.response).toBe('yes');
    expect(secondResp.record.responded_via).toBe('notification');

    const respEvent = db.prepare("SELECT * FROM events WHERE type = 'push_test_responded'").get();
    expect(respEvent).toBeTruthy();

    db.close();
  });

  it('notifies all parents for QC submissions and sends parent-only overdue alerts during school hours', async () => {
    const { notifyQcSubmitted } = await import('../../src/services/notifications.js');
    // Tuesday 10:00 (inside child school hours)
    const clock = createClock({ fixed: '2026-12-15T10:00:00' });
    const db = openDatabase(':memory:', { tz: clock.tz, now: clock.now() });

    db.prepare(
      `INSERT INTO members (username, display_name, role, password_hash, attends_school, notify_on_completion, created_at)
       VALUES ('mum', 'Mum', 'parent', 'hash', 0, 0, ?)`
    ).run(clock.nowIso());
    db.prepare(
      `INSERT INTO members (username, display_name, role, password_hash, attends_school, created_at)
       VALUES ('son', 'Son', 'child', 'hash', 1, ?)`
    ).run(clock.nowIso());
    const mum = db.prepare("SELECT * FROM members WHERE username = 'mum'").get();
    const son = db.prepare("SELECT * FROM members WHERE username = 'son'").get();

    const sent = [];
    const pushService = createPushService(db, clock, {
      sender: async (sub, payloadStr) => {
        sent.push({ endpoint: sub.endpoint, payload: JSON.parse(payloadStr) });
      },
    });
    pushService.saveSubscription(mum.id, {
      endpoint: 'https://push.example/mum',
      keys: { p256dh: 'p256', auth: 'auth' },
    });
    pushService.saveSubscription(son.id, {
      endpoint: 'https://push.example/son',
      keys: { p256dh: 'p256', auth: 'auth' },
    });

    await notifyQcSubmitted(pushService, son, { id: 101, title: 'Tidy bedroom' });
    expect(sent).toHaveLength(1);
    expect(sent[0].endpoint).toBe('https://push.example/mum');
    expect(sent[0].payload.title).toContain('Check needed');

    // Overdue chore with notify_parents only should still alert Mum during Son's school hours
    db.prepare(
      `INSERT INTO chores (title, assignment_json, schedule_json, created_at, updated_at)
       VALUES ('Music practice', '{"type":"member","member_id":2}', '{"type":"daily","days":[2],"appears":"06:00","due":"09:00"}', ?, ?)`
    ).run(clock.nowIso(), clock.nowIso());
    const choreId = db.prepare('SELECT id FROM chores LIMIT 1').get().id;
    db.prepare(
      `INSERT INTO occurrences (
         chore_id, member_id, period_key, title, overdue_impacts_json, appears_at, due_at, status, notified_appear_at
       ) VALUES (?, ?, '2026-12-15', 'Music practice', '["notify_parents"]', '2026-12-15T06:00:00.000Z', '2026-12-15T09:00:00.000Z', 'open', ?)`
    ).run(choreId, son.id, clock.nowIso());

    sent.length = 0;
    await processDueNotifications(db, clock, pushService);
    expect(sent).toHaveLength(1);
    expect(sent[0].endpoint).toBe('https://push.example/mum');
    expect(sent[0].payload.title).toContain('Overdue');

    db.close();
  });
});
