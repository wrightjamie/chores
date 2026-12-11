import http from 'node:http';
import { describe, it, expect, afterEach } from 'vitest';
import { createClock } from '../../src/clock.js';
import { openDatabase } from '../../src/db/index.js';
import { recomputeAndSyncLocks } from '../../src/services/homeassistant.js';

describe('Home Assistant webhook integration', () => {
  let server = null;

  afterEach(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
      server = null;
    }
  });

  it('POSTs lock state to mock HTTP server on change, retries failures, and notifies on unlock', async () => {
    const received = [];
    let failNext = true;

    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        if (failNext) {
          failNext = false;
          res.writeHead(502);
          res.end('Bad Gateway');
          return;
        }
        received.push(JSON.parse(body));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      });
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const webhookUrl = `http://127.0.0.1:${port}/api/webhook/test`;

    const clock = createClock({ fixed: '2026-12-14T08:00:00' });
    const db = openDatabase(':memory:', { tz: clock.tz, now: clock.now() });

    db.prepare(
      `INSERT INTO members (username, display_name, role, password_hash, ha_key, created_at)
       VALUES ('son', 'Son', 'child', 'hash', 'son', ?)`
    ).run(clock.nowIso());
    const son = db.prepare("SELECT * FROM members WHERE username = 'son'").get();

    db.prepare(
      `INSERT INTO chores (title, assignment_json, schedule_json, created_at, updated_at)
       VALUES ('Dishwasher', '{"type":"member","member_id":1}', '{"type":"daily","days":[1],"appears":"06:00","due":"07:00"}', ?, ?)`
    ).run(clock.nowIso(), clock.nowIso());
    const choreId = db.prepare('SELECT id FROM chores LIMIT 1').get().id;

    db.prepare(
      `INSERT INTO occurrences (
         chore_id, member_id, period_key, title, overdue_impacts_json, appears_at, due_at, status
       ) VALUES (?, ?, '2026-12-14', 'Dishwasher', '["ha_lock_devices"]', '2026-12-14T06:00:00.000Z', '2026-12-14T07:00:00.000Z', 'open')`
    ).run(choreId, son.id);

    const sentPushes = [];
    const mockPush = {
      async sendPushToMember(memberId, payload) {
        sentPushes.push({ memberId, payload });
        return { sent: 1, deleted: 0 };
      },
      async sendPushToParents() {
        return { sent: 0, deleted: 0 };
      },
    };

    // First sync: 1st attempt returns 502, retry succeeds -> locked: true
    await recomputeAndSyncLocks(db, clock, {
      config: { HA_WEBHOOK_URL: webhookUrl, LOCK_RECONCILE_MINUTES: 5 },
      pushService: mockPush,
      retryDelaysMs: [10],
    });

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      member: 'son',
      locked: true,
      overdue: 1,
      outstanding: 1,
      reason: 'Dishwasher',
    });

    // Complete occurrence -> unlock transition sends webhook & unlock push
    db.prepare("UPDATE occurrences SET status = 'done', done_at = ?").run(clock.nowIso());
    await recomputeAndSyncLocks(db, clock, {
      config: { HA_WEBHOOK_URL: webhookUrl, LOCK_RECONCILE_MINUTES: 5 },
      pushService: mockPush,
      retryDelaysMs: [10],
    });

    expect(received).toHaveLength(2);
    expect(received[1].locked).toBe(false);
    expect(sentPushes.some((p) => p.payload.title.includes('devices unlocked'))).toBe(true);

    db.close();
  });
});
