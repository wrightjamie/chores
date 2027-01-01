import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { DateTime } from 'luxon';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.join(__dirname, 'migrations');

/**
 * Open SQLite database, configure WAL/pragmas, run pending SQL migrations,
 * and ensure default settings exist.
 * @param {string} dbPath
 * @param {{ tz?: string, now?: DateTime }} [options]
 */
export function openDatabase(dbPath, { tz = 'Europe/London', now = null } = {}) {
  const isMemory = dbPath === ':memory:';
  if (!isMemory) {
    const dir = path.dirname(path.resolve(dbPath));
    fs.mkdirSync(dir, { recursive: true });
  }

  let db;
  try {
    db = new Database(dbPath);
  } catch (err) {
    if (err?.code === 'SQLITE_CANTOPEN') {
      const uid = typeof process.getuid === 'function' ? process.getuid() : 'n/a';
      const gid = typeof process.getgid === 'function' ? process.getgid() : 'n/a';
      console.error(
        `SQLite unable to open database at "${path.resolve(dbPath)}" (uid=${uid}, gid=${gid}): ${err.message}`
      );
    }
    throw err;
  }
  db.pragma('foreign_keys = ON');
  if (!isMemory) {
    db.pragma('journal_mode = WAL');
  }
  db.pragma('busy_timeout = 5000');

  runMigrations(db);
  ensureDefaultSettings(db, { tz, now });

  return db;
}

/**
 * Run all unapplied .sql migrations in src/db/migrations in lexical order.
 * @param {import('better-sqlite3').Database} db
 */
export function runMigrations(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);

  const applied = new Set(
    db
      .prepare('SELECT name FROM schema_migrations')
      .all()
      .map((r) => r.name)
  );

  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const pending = files.filter((f) => !applied.has(f));
  if (pending.length === 0) return;

  const insertMigration = db.prepare(
    'INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)'
  );

  db.pragma('foreign_keys = OFF');
  try {
    for (const file of pending) {
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
      const tx = db.transaction(() => {
        db.exec(sql);
        insertMigration.run(file, new Date().toISOString());
      });
      tx();
    }
  } finally {
    db.pragma('foreign_keys = ON');
  }

  const fkErrors = db.pragma('foreign_key_check');
  if (fkErrors.length > 0) {
    throw new Error(`Foreign key check failed after migrations: ${JSON.stringify(fkErrors)}`);
  }
}

/**
 * Seed default settings keys if missing.
 * @param {import('better-sqlite3').Database} db
 * @param {{ tz?: string, now?: DateTime }} [options]
 */
export function ensureDefaultSettings(db, { tz = 'Europe/London', now = null } = {}) {
  const ref = now ?? DateTime.now().setZone(tz);
  const mondayStr = ref.startOf('week').toISODate();

  const defaults = {
    rota_anchor_monday: mondayStr,
    rota_offset: '0',
    quiet_hours: JSON.stringify({ start: '21:00', end: '06:30' }),
    school_hours: JSON.stringify({ days: [1, 2, 3, 4, 5], start: '08:30', end: '15:30' }),
    ha_webhook_url: '',
    late_multiplier: '0.5',
    bonus_points_per_star: '0.1',
    default_bonus_expiry_minutes: '120',
  };

  const upsert = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  const tx = db.transaction(() => {
    for (const [key, value] of Object.entries(defaults)) {
      upsert.run(key, value);
    }
  });
  tx();
}

/**
 * Read a setting value from the settings table.
 * @param {import('better-sqlite3').Database} db
 * @param {string} key
 * @param {string | null} [fallback]
 */
export function getSetting(db, key, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

/**
 * Read and JSON-parse a setting value.
 * @param {import('better-sqlite3').Database} db
 * @param {string} key
 * @param {any} fallback
 */
export function getJsonSetting(db, key, fallback) {
  const raw = getSetting(db, key, null);
  if (raw == null) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/**
 * Write a setting value.
 * @param {import('better-sqlite3').Database} db
 * @param {string} key
 * @param {string} value
 */
export function setSetting(db, key, value) {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, String(value));
}
