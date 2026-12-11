#!/usr/bin/env node
import crypto from 'node:crypto';
import { loadConfig } from '../src/config.js';
import { systemClock } from '../src/clock.js';
import { openDatabase, setSetting } from '../src/db/index.js';
import { getWeekKey } from '../src/domain/weeks.js';
import { hashPassword } from '../src/services/auth.js';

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
      `${crypto.randomBytes(9).toString('base64url')}!1`;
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

  const sonId = memberIds.son;
  const daughterId = memberIds.daughter;
  const impacts = JSON.stringify(['notify_assignee', 'ha_lock_devices']);

  function upsertChore({
    title,
    description = '',
    icon = '✅',
    assignment,
    schedule,
    sortOrder = 0,
  }) {
    const existing = db.prepare('SELECT id FROM chores WHERE title = ?').get(title);
    if (existing) return existing.id;
    const info = db
      .prepare(
        `INSERT INTO chores (
           title, description, icon, assignment_json, schedule_json,
           rotation_index, overdue_impacts_json, requires_approval,
           pause_on_holiday, pause_on_school_holiday, active, sort_order, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 0, ?, 0, 1, 0, 1, ?, ?, ?)`
      )
      .run(
        title,
        description,
        icon,
        JSON.stringify(assignment),
        JSON.stringify(schedule),
        impacts,
        sortOrder,
        nowIso,
        nowIso
      );
    return Number(info.lastInsertRowid);
  }

  // Daily chores (Mon-Fri, appears 06:00, due 07:00)
  const dailySchedule = {
    type: 'daily',
    days: [1, 2, 3, 4, 5],
    appears: '06:00',
    due: '07:00',
  };

  upsertChore({
    title: 'Empty & fill the dishwasher',
    icon: '🍽️',
    assignment: { type: 'rotate_weekly', member_ids: [sonId, daughterId], week_offset: 0 },
    schedule: dailySchedule,
    sortOrder: 10,
  });

  upsertChore({
    title: 'Take out the recycling',
    icon: '♻️',
    assignment: { type: 'rotate_weekly', member_ids: [sonId, daughterId], week_offset: 1 },
    schedule: dailySchedule,
    sortOrder: 20,
  });

  // Household bins (appears Mon 00:00, due Thu 19:00)
  const binSchedule = (interval, weekOffset) => ({
    type: 'every_n_weeks',
    interval,
    week_offset: weekOffset,
    appears: { day: 1, time: '00:00' },
    due: { day: 4, time: '19:00' },
  });

  const bins = [
    ['Empty living room bin', 1, 0, [sonId, daughterId], 30],
    ["Empty parents' bedroom bin", 1, 0, [daughterId, sonId], 31],
    ['Empty downstairs bathroom bin', 2, 0, [sonId, daughterId], 32],
    ['Empty main bathroom bin', 2, 0, [daughterId, sonId], 33],
    ['Empty ensuite bin', 2, 1, [sonId, daughterId], 34],
    ["Empty Dad's office bin", 2, 1, [daughterId, sonId], 35],
    ["Empty Mum's office bin", 2, 0, [sonId, daughterId], 36],
  ];

  for (const [title, interval, offset, pair, sortOrder] of bins) {
    upsertChore({
      title,
      icon: '🗑️',
      assignment: { type: 'alternate', member_ids: pair },
      schedule: binSchedule(interval, offset),
      sortOrder,
    });
  }

  // Own bedroom bins
  upsertChore({
    title: "Empty Son's bedroom bin",
    icon: '🗑️',
    assignment: { type: 'member', member_id: sonId },
    schedule: binSchedule(1, 0),
    sortOrder: 40,
  });

  upsertChore({
    title: "Empty Daughter's bedroom bin",
    icon: '🗑️',
    assignment: { type: 'member', member_id: daughterId },
    schedule: binSchedule(1, 0),
    sortOrder: 41,
  });

  // Trigger "Dinner" + trigger chores
  const fillDishwasherId = upsertChore({
    title: 'Fill the dishwasher',
    icon: '🍽️',
    assignment: { type: 'rotate_weekly', member_ids: [sonId, daughterId], week_offset: 0 },
    schedule: { type: 'trigger' },
    sortOrder: 50,
  });

  const cleanTableId = upsertChore({
    title: 'Clean the table',
    icon: '🧽',
    assignment: { type: 'rotate_weekly', member_ids: [sonId, daughterId], week_offset: 1 },
    schedule: { type: 'trigger' },
    sortOrder: 51,
  });

  let dinnerTrigger = db.prepare("SELECT id FROM triggers WHERE slug = 'dinner'").get();
  if (!dinnerTrigger) {
    const info = db
      .prepare(
        `INSERT INTO triggers (
           slug, name, icon, warning_minutes, warning_title, warning_body,
           deadline_json, notify_parents, active, sort_order
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, 1)`
      )
      .run(
        'dinner',
        'Dinner',
        '🍽️',
        2,
        '🍽️ Dinner in 2 minutes!',
        'Come down now. Devices pause when dinner starts.',
        JSON.stringify({ mode: 'immediate' })
      );
    dinnerTrigger = { id: Number(info.lastInsertRowid) };
  }

  const insertTriggerItem = db.prepare(
    'INSERT OR IGNORE INTO trigger_items (trigger_id, chore_id, sort_order) VALUES (?, ?, ?)'
  );
  insertTriggerItem.run(dinnerTrigger.id, fillDishwasherId, 1);
  insertTriggerItem.run(dinnerTrigger.id, cleanTableId, 2);

  return { memberIds, generatedPasswords };
}

// Run when invoked directly from CLI
const isDirect = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'));

if (isDirect) {
  const config = loadConfig();
  const db = openDatabase(config.DATABASE_PATH, { tz: config.TZ, now: systemClock.now() });
  try {
    const res = await seedDatabase(db, systemClock);
    console.log('Seed complete. Members:', res.memberIds);
    if (Object.keys(res.generatedPasswords).length > 0) {
      console.log('Generated starter passwords (save these or reset in /admin/members):');
      for (const [user, pwd] of Object.entries(res.generatedPasswords)) {
        console.log(`  ${user}: ${pwd}`);
      }
    }
  } finally {
    db.close();
  }
}
