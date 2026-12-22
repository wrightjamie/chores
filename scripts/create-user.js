#!/usr/bin/env node
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { loadConfig } from '../src/config.js';
import { createClock } from '../src/clock.js';
import { openDatabase } from '../src/db/index.js';
import { isValidHexColour, USERNAME_REGEX } from '../src/domain/validation.js';
import { hashPassword, validatePasswordForRole } from '../src/services/auth.js';
import { logEvent } from '../src/services/events.js';

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      args[key] = next;
      i += 1;
    } else {
      args[key] = 'true';
    }
  }
  return args;
}

async function promptHidden(question) {
  if (!input.isTTY || typeof input.setRawMode !== 'function') {
    const rl = readline.createInterface({ input, output });
    try {
      const answer = await rl.question(question);
      return answer.trim();
    } finally {
      rl.close();
    }
  }

  return new Promise((resolve, reject) => {
    const wasRaw = Boolean(input.isRaw);
    let value = '';
    output.write(question);
    input.setRawMode(true);
    input.resume();
    input.setEncoding('utf8');

    const cleanup = () => {
      input.removeListener('data', onData);
      input.setRawMode(wasRaw);
      input.pause();
    };

    const onData = (chunk) => {
      for (const ch of String(chunk)) {
        if (ch === '\r' || ch === '\n') {
          output.write('\n');
          cleanup();
          resolve(value.trim());
          return;
        }
        if (ch === '\u0003') {
          // Ctrl+C
          output.write('\n');
          cleanup();
          reject(new Error('Cancelled'));
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          value = value.slice(0, -1);
        } else if (ch >= ' ') {
          value += ch;
        }
      }
    };

    input.on('data', onData);
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const role = args.role || 'parent';
  if (role !== 'parent' && role !== 'child') {
    console.error('Error: --role must be "parent" or "child"');
    process.exit(1);
  }

  const username = (args.username || '').trim().toLowerCase();
  if (!username) {
    console.error(
      'Usage: node scripts/create-user.js --role parent --username dad [--display-name Dad] [--password ...] [--ha-key ...]'
    );
    process.exit(1);
  }
  if (!USERNAME_REGEX.test(username)) {
    console.error(
      'Error: --username must contain only letters, numbers, dots, underscores, or hyphens'
    );
    process.exit(1);
  }

  const displayName = args['display-name'] || username.charAt(0).toUpperCase() + username.slice(1);
  const haKey = args['ha-key'] ? args['ha-key'].trim() : null;
  const attendsSchool =
    args['attends-school'] != null ? Number(args['attends-school']) : role === 'child' ? 1 : 0;
  const notifyOnCompletion =
    args['notify-on-completion'] != null
      ? Number(args['notify-on-completion'])
      : role === 'parent'
        ? 1
        : 0;
  const colour = args.colour || (role === 'parent' ? '#6366f1' : '#3b82f6');
  if (!isValidHexColour(colour)) {
    console.error('Error: --colour must be a valid 6-digit hex colour (e.g. #4f46e5)');
    process.exit(1);
  }
  const avatarEmoji = args.emoji || (role === 'parent' ? '🧑' : '🧒');

  let password = args.password;
  if (!password) {
    if (!process.stdin.isTTY) {
      console.error('Error: --password is required when stdin is not a TTY');
      process.exit(1);
    }
    password = await promptHidden(
      `Enter password for ${username} (min ${role === 'parent' ? 12 : 8} chars): `
    );
  }

  const check = validatePasswordForRole(password, role);
  if (!check.valid) {
    console.error(`Error: ${check.message}`);
    process.exit(1);
  }

  const config = loadConfig();
  const clock = createClock({ tz: config.TZ });
  const db = openDatabase(config.DATABASE_PATH, { tz: config.TZ, now: clock.now() });

  try {
    const existing = db.prepare('SELECT id FROM members WHERE lower(username) = ?').get(username);
    const passwordHash = await hashPassword(password);

    if (existing) {
      db.prepare(
        `UPDATE members
         SET display_name = ?, role = ?, password_hash = ?, ha_key = ?,
             attends_school = ?, notify_on_completion = ?, colour = ?, avatar_emoji = ?
         WHERE id = ?`
      ).run(
        displayName,
        role,
        passwordHash,
        haKey,
        attendsSchool,
        notifyOnCompletion,
        colour,
        avatarEmoji,
        existing.id
      );
      logEvent(db, clock, {
        actor: 'cli:create-user',
        type: 'member_updated',
        memberId: existing.id,
        data: { username, role },
      });
      console.log(`Updated ${role} user "${username}" (id=${existing.id}).`);
    } else {
      const info = db
        .prepare(
          `INSERT INTO members (
             username, display_name, role, password_hash, ha_key,
             attends_school, notify_on_completion, colour, avatar_emoji, sort_order, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          username,
          displayName,
          role,
          passwordHash,
          haKey,
          attendsSchool,
          notifyOnCompletion,
          colour,
          avatarEmoji,
          role === 'child' ? 10 : 20,
          clock.nowIso()
        );
      logEvent(db, clock, {
        actor: 'cli:create-user',
        type: 'member_created',
        memberId: Number(info.lastInsertRowid),
        data: { username, role },
      });
      console.log(`Created ${role} user "${username}" (id=${info.lastInsertRowid}).`);
    }
  } finally {
    db.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
