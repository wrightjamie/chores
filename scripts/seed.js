#!/usr/bin/env node
import crypto from 'node:crypto';
import { loadConfig } from '../src/config.js';
import { createClock, systemClock } from '../src/clock.js';
import { openDatabase, setSetting } from '../src/db/index.js';
import { getWeekKey } from '../src/domain/weeks.js';
import { hashPassword } from '../src/services/auth.js';
import { seedStarterChores } from '../src/services/setup.js';

/**
 * Idempotent Section 13 seed script.
 * Can be called from CLI (`node scripts/seed.js`) or imported in tests (`seedDatabase(db, clock)`).
 */
export async function seedDatabase(db, clock = systemClock, { defaultPassword = null } = {}) {
  const nowIso = clock.nowIso();
  const mondayStr = getWeekKey(clock.now(), clock.tz);

  // Settings
  setSetting(db, 'rota_anchor_monday', mondayStr);
  setSetting(db, 'rota_offset', '0');
  setSetting(db, 'quiet_hours', JSON.stringify({ start: '21:00', end: '06:30' }));
  setSetting(
    db,
    'school_hours',
    JSON.stringify({ days: [1, 2, 3, 4, 5], start: '08:30', end: '15:30' })
  );

  // Starter members (Section 13)
  const starterMembers = [
    {
      username: 'dad',
      display_name: 'Dad',
      role: 'parent',
      ha_key: null,
      attends_school: 0,
      notify_on_completion: 1,
      colour: '#4f46e5',
      avatar_emoji: '👨',
      sort_order: 10,
    },
    {
      username: 'mum',
      display_name: 'Mum',
      role: 'parent',
      ha_key: null,
      attends_school: 0,
      notify_on_completion: 1,
      colour: '#7c3aed',
      avatar_emoji: '👩',
      sort_order: 11,
    },
    {
      username: 'son',
      display_name: 'Son',
      role: 'child',
      ha_key: 'son',
      attends_school: 1,
      notify_on_completion: 0,
      colour: '#0284c7',
      avatar_emoji: '👦',
      sort_order: 1,
    },
    {
      username: 'daughter',
      display_name: 'Daughter',
      role: 'child',
      ha_key: 'daughter',
      attends_school: 1,
      notify_on_completion: 0,
      colour: '#db2777',
      avatar_emoji: '👧',
      sort_order: 2,
    },
  ];

  const generatedPasswords = {};
  const memberIds = {};

  for (const m of starterMembers) {
    const existing = db.prepare('SELECT id FROM members WHERE username = ?').get(m.username);
    if (existing) {
      memberIds[m.username] = existing.id;
      continue;
    }
    const pwd =
      defaultPassword ||
      process.env.SEED_DEFAULT_PASSWORD ||
      crypto.randomBytes(12).toString('base64url');
    generatedPasswords[m.username] = pwd;
    const hash = await hashPassword(pwd);
    const info = db
      .prepare(
        `INSERT INTO members (
           username, display_name, role, password_hash, ha_key,
           attends_school, notify_on_completion, colour, avatar_emoji, sort_order, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        m.username,
        m.display_name,
        m.role,
        hash,
        m.ha_key,
        m.attends_school,
        m.notify_on_completion,
        m.colour,
        m.avatar_emoji,
        m.sort_order,
        nowIso
      );
    memberIds[m.username] = Number(info.lastInsertRowid);
  }

  seedStarterChores(db, clock, {
    children: [
      { id: memberIds.son, display_name: 'Son' },
      { id: memberIds.daughter, display_name: 'Daughter' },
    ],
    includeDaily: true,
    includeHouseholdBins: true,
    includeBedroomBins: true,
    includeDinnerTrigger: true,
    includeBonusChores: true,
  });

  return { memberIds, generatedPasswords };
}

// Run when invoked directly from CLI
const isDirect = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'));

if (isDirect) {
  const config = loadConfig();
  const clock = createClock({ tz: config.TZ });
  const db = openDatabase(config.DATABASE_PATH, { tz: config.TZ, now: clock.now() });
  try {
    const res = await seedDatabase(db, clock);
    console.log('Seed complete. Members:', res.memberIds);
    if (Object.keys(res.generatedPasswords).length > 0) {
      console.log('Starter passwords (change these in /admin/members before public deployment):');
      for (const [user, pwd] of Object.entries(res.generatedPasswords)) {
        console.log(`  ${user}: ${pwd}`);
      }
    }
  } finally {
    db.close();
  }
}
