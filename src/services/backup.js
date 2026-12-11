import fs from 'node:fs';
import path from 'node:path';

/**
 * Create a daily SQLite backup using VACUUM INTO and prune backups older than `keepDays`.
 * Skips silently for `:memory:` databases.
 *
 * @param {import('better-sqlite3').Database} db
 * @param {ReturnType<import('../clock.js').createClock>} clock
 * @param {{ databasePath: string, keepDays?: number }} options
 */
export function runBackup(db, clock, { databasePath, keepDays = 14 }) {
  if (!databasePath || databasePath === ':memory:') {
    return { skipped: true, reason: 'in-memory' };
  }

  const backupDir = path.join(path.dirname(path.resolve(databasePath)), 'backups');
  fs.mkdirSync(backupDir, { recursive: true });

  const todayStr = clock.now().toISODate();
  const targetFile = path.join(backupDir, `chores-${todayStr}.db`);

  let created = false;
  if (!fs.existsSync(targetFile)) {
    const escapedPath = targetFile.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escapedPath}'`);
    created = true;
  }

  const cutoffDate = clock.now().minus({ days: keepDays }).toISODate();
  const pruned = [];
  for (const entry of fs.readdirSync(backupDir)) {
    const match = /^chores-(\d{4}-\d{2}-\d{2})\.db$/.exec(entry);
    if (!match) continue;
    if (match[1] < cutoffDate) {
      fs.unlinkSync(path.join(backupDir, entry));
      pruned.push(entry);
    }
  }

  return { skipped: false, created, targetFile, pruned };
}
