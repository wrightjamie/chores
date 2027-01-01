import crypto from 'node:crypto';
import { setSetting } from '../db/index.js';
import { isValidHexColour, USERNAME_REGEX } from '../domain/validation.js';
import { getWeekKey } from '../domain/weeks.js';
import { hashPassword, sha256Hex, validatePasswordForRole } from './auth.js';
import { logEvent } from './events.js';

/**
 * Return true if at least one member row exists in the database.
 * @param {import('better-sqlite3').Database} db
 */
export function hasAnyMembers(db) {
  return Boolean(db.prepare('SELECT 1 FROM members LIMIT 1').get());
}

/**
 * Seed selectable starter chore sets and Dinner trigger for the given child members.
 * Safe and idempotent; skips child-assigned chores cleanly if `children` is empty.
 *
 * @param {import('better-sqlite3').Database} db
 * @param {ReturnType<import('../clock.js').createClock>} clock
 * @param {{
 *   children: Array<{ id: number, display_name: string }>,
 *   includeDaily?: boolean,
 *   includeHouseholdBins?: boolean,
 *   includeBedroomBins?: boolean,
 *   includeDinnerTrigger?: boolean,
 *   includeBonusChores?: boolean,
 * }} options
 */
export function seedStarterChores(
  db,
  clock,
  {
    children = [],
    includeDaily = true,
    includeHouseholdBins = true,
    includeBedroomBins = true,
    includeDinnerTrigger = true,
    includeBonusChores = false,
  } = {}
) {
  const nowIso = clock.nowIso();
  const childIds = children.map((c) => c.id);
  const impacts = JSON.stringify(['notify_assignee', 'ha_lock_devices']);

  function upsertChore({
    title,
    description = '',
    icon = '✅',
    assignment,
    schedule,
    isBonus = 0,
    bonusExpiryMinutes = null,
    overdueImpactsJson = impacts,
    sortOrder = 0,
  }) {
    const existing = db.prepare('SELECT id FROM chores WHERE title = ?').get(title);
    if (existing) return existing.id;
    const info = db
      .prepare(
        `INSERT INTO chores (
           title, description, icon, assignment_json, schedule_json,
           rotation_index, overdue_impacts_json, requires_approval,
           pause_on_holiday, pause_on_school_holiday, is_bonus, bonus_expiry_minutes,
           active, sort_order, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 0, ?, 0, 1, 0, ?, ?, 1, ?, ?, ?)`
      )
      .run(
        title,
        description,
        icon,
        JSON.stringify(assignment),
        JSON.stringify(schedule),
        overdueImpactsJson,
        isBonus ? 1 : 0,
        bonusExpiryMinutes,
        sortOrder,
        nowIso,
        nowIso
      );
    return Number(info.lastInsertRowid);
  }

  if (childIds.length > 0) {
    const rotatedIds = [...childIds];
    const reversedIds = childIds.length > 1 ? [...childIds].reverse() : [...childIds];

    if (includeDaily) {
      const dailySchedule = {
        type: 'daily',
        days: [1, 2, 3, 4, 5],
        appears: '06:00',
        due: '07:00',
      };

      upsertChore({
        title: 'Empty & fill the dishwasher',
        description:
          '5★: Clean items put away neatly, dirty items stacked properly, door closed.\n3★: Mostly done, a few items left out.\n1★: Started but incomplete.',
        icon: '🍽️',
        assignment: { type: 'rotate_weekly', member_ids: rotatedIds, week_offset: 0 },
        schedule: dailySchedule,
        sortOrder: 10,
      });

      upsertChore({
        title: 'Take out the recycling',
        description:
          '5★: All recycling sorted, emptied into the right outside bin, and box returned.\n3★: Emptied but box left out or mixed items.\n1★: Only partially emptied.',
        icon: '♻️',
        assignment: {
          type: 'rotate_weekly',
          member_ids: rotatedIds,
          week_offset: childIds.length > 1 ? 1 : 0,
        },
        schedule: dailySchedule,
        sortOrder: 20,
      });
    }

    const binSchedule = (interval, weekOffset) => ({
      type: 'every_n_weeks',
      interval,
      week_offset: weekOffset,
      appears: { day: 1, time: '00:00' },
      due: { day: 4, time: '19:00' },
    });

    if (includeHouseholdBins) {
      const bins = [
        ['Empty living room bin', 1, 0, rotatedIds, 30],
        ["Empty parents' bedroom bin", 1, 0, reversedIds, 31],
        ['Empty downstairs bathroom bin', 2, 0, rotatedIds, 32],
        ['Empty main bathroom bin', 2, 0, reversedIds, 33],
        ['Empty ensuite bin', 2, 1, rotatedIds, 34],
        ["Empty Dad's office bin", 2, 1, reversedIds, 35],
        ["Empty Mum's office bin", 2, 0, rotatedIds, 36],
      ];

      for (const [title, interval, offset, pair, sortOrder] of bins) {
        upsertChore({
          title,
          description:
            '5★: Bin emptied to outside wheelie bin, fresh liner fitted, and bin put back.\n3★: Emptied without a fresh liner.\n1★: Left overflowing or bag left indoors.',
          icon: '🗑️',
          assignment: { type: 'alternate', member_ids: pair },
          schedule: binSchedule(interval, offset),
          sortOrder,
        });
      }
    }

    if (includeBedroomBins) {
      children.forEach((child, idx) => {
        upsertChore({
          title: `Empty ${child.display_name}'s bedroom bin`,
          description:
            '5★: Emptied to outside bin, new liner fitted, and tidy around the bin.\n3★: Emptied without a new liner.\n1★: Bag left inside or only partially emptied.',
          icon: '🗑️',
          assignment: { type: 'member', member_id: child.id },
          schedule: binSchedule(1, 0),
          sortOrder: 40 + idx,
        });
      });
    }

    if (includeDinnerTrigger) {
      const fillDishwasherId = upsertChore({
        title: 'Fill the dishwasher',
        description:
          '5★: All dinner dishes loaded neatly, tablet added if full, sink cleared.\n3★: Most items loaded, a few left on side.\n1★: Partial load only.',
        icon: '🍽️',
        assignment: { type: 'rotate_weekly', member_ids: rotatedIds, week_offset: 0 },
        schedule: { type: 'trigger' },
        sortOrder: 50,
      });

      const cleanTableId = upsertChore({
        title: 'Clean the table',
        description:
          '5★: Table cleared, crumbs swept, wiped clean with spray, chairs tucked in.\n3★: Cleared and wiped, crumbs or chairs missed.\n1★: Cleared only.',
        icon: '🧽',
        assignment: {
          type: 'rotate_weekly',
          member_ids: rotatedIds,
          week_offset: childIds.length > 1 ? 1 : 0,
        },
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
    }
  }

  if (includeBonusChores) {
    const starterBonus = [
      {
        title: 'Wash up the pans after dinner',
        description:
          '5★: All pans washed in hot soapy water, no grease left, dried and put away, sink wiped.\n3★: Washed cleanly and left neatly on the draining rack.\n1★: Needs re-washing or still greasy.',
        icon: '🍳',
        bonusExpiryMinutes: 120,
        sortOrder: 90,
      },
      {
        title: 'Hoover the stairs',
        description:
          '5★: Stairs and landing hoovered thoroughly including edges and corners, hoover put away.\n3★: Mostly hoovered with some edges or corners missed.\n1★: Incomplete or bits left behind.',
        icon: '🧹',
        bonusExpiryMinutes: 120,
        sortOrder: 91,
      },
      {
        title: 'Wipe down the kitchen counters',
        description:
          '5★: Items moved, counters wiped clean and dry, crumbs cleared, cloth rinsed.\n3★: Wiped around items with a few crumbs left.\n1★: Only partially wiped.',
        icon: '🧽',
        bonusExpiryMinutes: 60,
        sortOrder: 92,
      },
      {
        title: 'Tidy shoes & coats in the hallway',
        description:
          '5★: All shoes paired on the rack, coats hung on pegs, hallway floor clear.\n3★: Mostly tidy with a couple of stray items.\n1★: Still cluttered.',
        icon: '👟',
        bonusExpiryMinutes: 60,
        sortOrder: 93,
      },
      {
        title: 'Wash or vacuum the car',
        description:
          '5★: Thorough clean inside or out, mats shaken, rubbish cleared, equipment put away.\n3★: Good tidy with minor spots missed.\n1★: Rushed or incomplete.',
        icon: '🚗',
        bonusExpiryMinutes: 240,
        sortOrder: 94,
      },
    ];

    for (const item of starterBonus) {
      upsertChore({
        title: item.title,
        description: item.description,
        icon: item.icon,
        assignment: { type: 'any_child' },
        schedule: { type: 'bonus' },
        isBonus: 1,
        bonusExpiryMinutes: item.bonusExpiryMinutes,
        overdueImpactsJson: '[]',
        sortOrder: item.sortOrder,
      });
    }
  }
}

/**
 * Complete initial one-time setup when no members exist yet.
 * Creates the primary parent, optional family members, and selected starter chores,
 * and signs the primary parent in with a persistent 30-day session.
 */
export async function completeInitialSetup(
  db,
  clock,
  { primaryParent, extraMembers = [], starterSets = {}, ip = null, userAgent = null }
) {
  if (hasAnyMembers(db)) {
    return { ok: false, statusCode: 403, error: 'Setup has already been completed' };
  }

  const pUser = String(primaryParent?.username || '')
    .trim()
    .toLowerCase();
  const pName = String(primaryParent?.display_name || '').trim() || pUser;
  const pPwd = String(primaryParent?.password || '');
  const pColourRaw = String(primaryParent?.colour || '').trim();
  const pColour = pColourRaw || '#4f46e5';

  if (!pUser || !USERNAME_REGEX.test(pUser)) {
    return {
      ok: false,
      statusCode: 400,
      error: 'Parent username must contain only letters, numbers, dots, underscores, or hyphens.',
    };
  }
  if (pColourRaw && !isValidHexColour(pColourRaw)) {
    return {
      ok: false,
      statusCode: 400,
      error: 'Colour must be a valid hex value (e.g. #4f46e5).',
    };
  }
  const pCheck = validatePasswordForRole(pPwd, 'parent');
  if (!pCheck.valid) {
    return { ok: false, statusCode: 400, error: pCheck.message };
  }

  const seenUsernames = new Set([pUser]);
  const seenHaKeys = new Set();
  const normalizedExtras = [];

  for (const m of extraMembers) {
    const username = String(m.username || '')
      .trim()
      .toLowerCase();
    const displayName = String(m.display_name || '').trim();
    const role = m.role === 'parent' ? 'parent' : 'child';
    const password = String(m.password || '');
    const haKey = String(m.ha_key || '').trim() || null;
    const colourRaw = String(m.colour || '').trim();
    const colour = colourRaw || (role === 'parent' ? '#7c3aed' : '#0284c7');

    if (!username || !displayName) {
      return {
        ok: false,
        statusCode: 400,
        error: 'Each selected family member must have a username and display name.',
      };
    }
    if (!USERNAME_REGEX.test(username)) {
      return {
        ok: false,
        statusCode: 400,
        error: `Username "${username}" contains invalid characters.`,
      };
    }
    if (colourRaw && !isValidHexColour(colourRaw)) {
      return {
        ok: false,
        statusCode: 400,
        error: 'Colour must be a valid hex value (e.g. #4f46e5).',
      };
    }
    if (seenUsernames.has(username)) {
      return { ok: false, statusCode: 400, error: `Duplicate username "${username}".` };
    }
    seenUsernames.add(username);

    if (haKey) {
      if (seenHaKeys.has(haKey)) {
        return { ok: false, statusCode: 400, error: `Duplicate Home Assistant key "${haKey}".` };
      }
      seenHaKeys.add(haKey);
    }

    const pwdCheck = validatePasswordForRole(password, role);
    if (!pwdCheck.valid) {
      return { ok: false, statusCode: 400, error: `${displayName}: ${pwdCheck.message}` };
    }

    normalizedExtras.push({
      username,
      display_name: displayName,
      role,
      password,
      ha_key: haKey,
      attends_school: role === 'child' ? 1 : 0,
      notify_on_completion: role === 'parent' ? 1 : 0,
      colour,
      avatar_emoji: String(m.avatar_emoji || (role === 'parent' ? '👩' : '🧒')),
    });
  }

  // Hash all passwords before opening the SQLite transaction
  const primaryHash = await hashPassword(pPwd);
  const extraHashes = await Promise.all(normalizedExtras.map((m) => hashPassword(m.password)));

  const nowIso = clock.nowIso();
  const mondayStr = getWeekKey(clock.now(), clock.tz);

  const rawToken = crypto.randomBytes(32).toString('base64url');
  const hashedSessionId = sha256Hex(rawToken);
  const ttlDays = 30;
  const expiresAt = clock.nowUtc().plus({ days: ttlDays }).toISO();

  let createdParent;
  const tx = db.transaction(() => {
    if (hasAnyMembers(db)) {
      throw new Error('ALREADY_INITIALIZED');
    }

    setSetting(db, 'rota_anchor_monday', mondayStr);
    setSetting(db, 'rota_offset', '0');

    const insertMember = db.prepare(
      `INSERT INTO members (
         username, display_name, role, password_hash, ha_key,
         attends_school, notify_on_completion, colour, avatar_emoji, sort_order, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    const pInfo = insertMember.run(
      pUser,
      pName,
      'parent',
      primaryHash,
      null,
      0,
      1,
      pColour,
      String(primaryParent?.avatar_emoji || '👨'),
      10,
      nowIso
    );
    const parentId = Number(pInfo.lastInsertRowid);
    createdParent = db.prepare('SELECT * FROM members WHERE id = ?').get(parentId);

    const createdChildren = [];
    normalizedExtras.forEach((m, idx) => {
      const sortOrder = m.role === 'child' ? 1 + idx : 11 + idx;
      const info = insertMember.run(
        m.username,
        m.display_name,
        m.role,
        extraHashes[idx],
        m.ha_key,
        m.attends_school,
        m.notify_on_completion,
        m.colour,
        m.avatar_emoji,
        sortOrder,
        nowIso
      );
      if (m.role === 'child') {
        createdChildren.push({ id: Number(info.lastInsertRowid), display_name: m.display_name });
      }
    });

    seedStarterChores(db, clock, {
      children: createdChildren,
      includeDaily: Boolean(starterSets.includeDaily),
      includeHouseholdBins: Boolean(starterSets.includeHouseholdBins),
      includeBedroomBins: Boolean(starterSets.includeBedroomBins),
      includeDinnerTrigger: Boolean(starterSets.includeDinnerTrigger),
      includeBonusChores: Boolean(starterSets.includeBonusChores),
    });

    db.prepare(
      `INSERT INTO sessions (id, member_id, created_at, last_seen_at, expires_at, persistent, user_agent, ip)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?)`
    ).run(
      hashedSessionId,
      parentId,
      nowIso,
      nowIso,
      expiresAt,
      userAgent ? String(userAgent).slice(0, 255) : null,
      ip ? String(ip).slice(0, 64) : null
    );

    logEvent(db, clock, {
      actor: pUser,
      type: 'initial_setup_completed',
      memberId: parentId,
      data: { extraMembersCount: normalizedExtras.length, starterSets },
    });
  });

  try {
    tx();
  } catch (err) {
    if (err.message === 'ALREADY_INITIALIZED') {
      return { ok: false, statusCode: 403, error: 'Setup has already been completed' };
    }
    throw err;
  }

  return {
    ok: true,
    member: createdParent,
    rawToken,
    ttlSeconds: ttlDays * 86400,
  };
}
