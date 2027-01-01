import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { DateTime } from 'luxon';
import { describe, expect, it } from 'vitest';
import { runMigrations } from '../../src/db/index.js';
import {
  computeBonusExpiresAt,
  computeClaimedBonusDueAt,
  DEFAULT_BONUS_EXPIRY_MINUTES,
  formatExpiryDuration,
  isBonusOfferExpired,
  isValidBonusExpiryMinutes,
  parseBonusExpiryMinutes,
  resolveBonusExpiryMinutes,
} from '../../src/domain/bonus.js';

describe('bonus expiry domain helpers', () => {
  it('validates and parses bonus expiry minutes strictly within 5..1440', () => {
    expect(isValidBonusExpiryMinutes(5)).toBe(true);
    expect(isValidBonusExpiryMinutes(120)).toBe(true);
    expect(isValidBonusExpiryMinutes('60')).toBe(true);
    expect(isValidBonusExpiryMinutes(1440)).toBe(true);

    expect(isValidBonusExpiryMinutes(4)).toBe(false);
    expect(isValidBonusExpiryMinutes(1441)).toBe(false);
    expect(isValidBonusExpiryMinutes(30.5)).toBe(false);
    expect(isValidBonusExpiryMinutes('')).toBe(false);
    expect(isValidBonusExpiryMinutes('   ')).toBe(false);
    expect(isValidBonusExpiryMinutes(null)).toBe(false);
    expect(isValidBonusExpiryMinutes(undefined)).toBe(false);
    expect(isValidBonusExpiryMinutes(true)).toBe(false);
    expect(isValidBonusExpiryMinutes(NaN)).toBe(false);

    expect(parseBonusExpiryMinutes('45')).toBe(45);
    expect(parseBonusExpiryMinutes('bad')).toBe(DEFAULT_BONUS_EXPIRY_MINUTES);
    expect(parseBonusExpiryMinutes(null, 90)).toBe(90);

    expect(resolveBonusExpiryMinutes({ bonus_expiry_minutes: 30 }, 120)).toBe(30);
    expect(resolveBonusExpiryMinutes({ bonus_expiry_minutes: null }, 180)).toBe(180);
    expect(resolveBonusExpiryMinutes({}, 'bad')).toBe(DEFAULT_BONUS_EXPIRY_MINUTES);
  });

  it('computes expires_at for fixed minutes and eod (with near-midnight clamp)', () => {
    const afternoon = DateTime.fromISO('2026-12-14T16:00:00', { zone: 'Europe/London' });
    expect(computeBonusExpiresAt(afternoon, 90, 'Europe/London')).toBe('2026-12-14T17:30:00.000Z');
    expect(computeBonusExpiresAt(afternoon, 'eod', 'Europe/London')).toBe(
      '2026-12-14T23:59:59.999Z'
    );

    const nearMidnight = DateTime.fromISO('2026-12-14T23:58:00', { zone: 'Europe/London' });
    expect(computeBonusExpiresAt(nearMidnight, 'eod', 'Europe/London')).toBe(
      '2026-12-15T00:03:00.000Z'
    );

    // BST check (Europe/London = UTC+1)
    const bst = DateTime.fromISO('2026-07-10T18:00:00', { zone: 'Europe/London' });
    expect(computeBonusExpiresAt(bst, 60, 'Europe/London')).toBe('2026-07-10T18:00:00.000Z');
    expect(computeBonusExpiresAt(bst, 'eod', 'Europe/London')).toBe('2026-07-10T22:59:59.999Z');
  });

  it('computes claimed due_at as the later of end-of-day and offer expires_at', () => {
    const nowDt = DateTime.fromISO('2026-12-14T18:00:00', { zone: 'Europe/London' });
    expect(computeClaimedBonusDueAt(nowDt, '2026-12-14T20:00:00.000Z', 'Europe/London')).toBe(
      '2026-12-14T23:59:59.999Z'
    );
    expect(computeClaimedBonusDueAt(nowDt, '2026-12-15T12:00:00.000Z', 'Europe/London')).toBe(
      '2026-12-15T12:00:00.000Z'
    );
    expect(computeClaimedBonusDueAt(nowDt, null, 'Europe/London')).toBe('2026-12-14T23:59:59.999Z');
  });

  it('detects expired offers and formats durations cleanly', () => {
    expect(isBonusOfferExpired({ status: 'expired' }, '2026-12-14T10:00:00.000Z')).toBe(true);
    expect(
      isBonusOfferExpired(
        { status: 'open', expires_at: '2026-12-14T10:00:00.000Z' },
        '2026-12-14T10:00:00.000Z'
      )
    ).toBe(true);
    expect(
      isBonusOfferExpired(
        { status: 'open', expires_at: '2026-12-14T10:01:00.000Z' },
        '2026-12-14T10:00:00.000Z'
      )
    ).toBe(false);
    expect(
      isBonusOfferExpired({ status: 'open', expires_at: null }, '2026-12-14T10:00:00.000Z')
    ).toBe(false);

    expect(formatExpiryDuration(30)).toBe('30m');
    expect(formatExpiryDuration(60)).toBe('1h');
    expect(formatExpiryDuration(90)).toBe('1h 30m');
    expect(formatExpiryDuration(120)).toBe('2h');
    expect(formatExpiryDuration(1440)).toBe('24h');
  });
});

describe('migration 005_bonus_offer_expiry.sql', () => {
  it('rebuilds bonus_offers cleanly from 004 without breaking occurrences foreign keys', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    db.exec(`
      CREATE TABLE schema_migrations (
        name TEXT PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
    `);

    const migrationsDir = path.resolve(process.cwd(), 'src/db/migrations');
    for (const file of [
      '001_init.sql',
      '002_push_tests.sql',
      '003_overdue_parent_notified.sql',
      '004_ratings_and_bonus.sql',
    ]) {
      db.exec(fs.readFileSync(path.join(migrationsDir, file), 'utf8'));
      db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(
        file,
        '2026-12-14T00:00:00.000Z'
      );
    }

    // Seed existing data referencing bonus_offers
    db.prepare(
      `INSERT INTO members (username, display_name, role, password_hash, created_at)
       VALUES ('son', 'Son', 'child', 'hash', '2026-12-14T00:00:00.000Z')`
    ).run();
    const sonId = db.prepare("SELECT id FROM members WHERE username = 'son'").get().id;
    db.prepare(
      `INSERT INTO chores (title, assignment_json, schedule_json, is_bonus, created_at, updated_at)
       VALUES ('Hoover stairs', '{"type":"any_child"}', '{"type":"bonus"}', 1, '2026-12-14T00:00:00.000Z', '2026-12-14T00:00:00.000Z')`
    ).run();
    const choreId = db.prepare('SELECT id FROM chores LIMIT 1').get().id;
    db.prepare(
      `INSERT INTO bonus_offers (chore_id, opened_by, opened_at, status, claimed_by, claimed_at)
       VALUES (?, 'dad', '2026-12-14T10:00:00.000Z', 'claimed', ?, '2026-12-14T10:05:00.000Z')`
    ).run(choreId, sonId);
    const offerId = db.prepare('SELECT id FROM bonus_offers LIMIT 1').get().id;
    db.prepare(
      `INSERT INTO occurrences (
         chore_id, member_id, period_key, title, appears_at, due_at, status, is_bonus, bonus_offer_id
       ) VALUES (?, ?, 'bonus_offer:1', 'Hoover stairs', '2026-12-14T10:05:00.000Z', '2026-12-14T23:59:59.999Z', 'open', 1, ?)`
    ).run(choreId, sonId, offerId);

    // Apply migration 005 via runMigrations
    runMigrations(db);

    const occ = db.prepare('SELECT bonus_offer_id FROM occurrences LIMIT 1').get();
    expect(occ.bonus_offer_id).toBe(offerId);

    // New status 'expired' and columns exist
    db.prepare(
      `UPDATE bonus_offers SET status = 'expired', expired_at = '2026-12-14T12:00:00.000Z' WHERE id = ?`
    ).run(offerId);
    const updatedOffer = db
      .prepare('SELECT status, expires_at, expired_at FROM bonus_offers WHERE id = ?')
      .get(offerId);
    expect(updatedOffer).toEqual({
      status: 'expired',
      expires_at: null,
      expired_at: '2026-12-14T12:00:00.000Z',
    });

    expect(db.pragma('foreign_key_check')).toEqual([]);
    db.close();
  });
});
