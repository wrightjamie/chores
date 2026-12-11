import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, afterEach } from 'vitest';
import { createClock } from '../../src/clock.js';
import { openDatabase } from '../../src/db/index.js';
import { runBackup } from '../../src/services/backup.js';

describe('backup service', () => {
  let tmpDir = null;

  afterEach(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('creates a VACUUM INTO backup and prunes backups older than keepDays', () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chores-backup-'));
    const dbPath = path.join(tmpDir, 'chores.db');
    const clock = createClock({ fixed: '2026-12-14T03:00:00' });
    const db = openDatabase(dbPath, { tz: clock.tz, now: clock.now() });

    const backupDir = path.join(tmpDir, 'backups');
    fs.mkdirSync(backupDir, { recursive: true });
    const oldFile = path.join(backupDir, 'chores-2026-11-01.db');
    fs.writeFileSync(oldFile, 'old');

    const res = runBackup(db, clock, { databasePath: dbPath, keepDays: 14 });
    expect(res.created).toBe(true);
    expect(fs.existsSync(res.targetFile)).toBe(true);
    expect(fs.existsSync(oldFile)).toBe(false);
    expect(res.pruned).toContain('chores-2026-11-01.db');

    db.close();
  });
});
