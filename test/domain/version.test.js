import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  APP_VERSION,
  compareSemver,
  detectCommitBump,
  incrementSemver,
  parseSemver,
  stripGitComments,
  updatePackageJsonContent,
  updatePackageLockContent,
  validateCommitMessage,
} from '../../src/domain/version.js';

const HOOKS_DIR = path.resolve(process.cwd(), '.githooks');

describe('version domain helpers', () => {
  it('parses, compares, and increments strict SemVer strings', () => {
    expect(parseSemver(APP_VERSION)).not.toBeNull();
    expect(parseSemver('1.2.3')).toEqual({ major: 1, minor: 2, patch: 3 });
    expect(parseSemver('0.0.0')).toEqual({ major: 0, minor: 0, patch: 0 });
    expect(parseSemver('v1.2.3')).toBeNull();
    expect(parseSemver('1.2')).toBeNull();
    expect(parseSemver('01.2.3')).toBeNull();

    expect(compareSemver('1.0.0', '1.0.0')).toBe(0);
    expect(compareSemver('1.0.0', '1.0.1')).toBe(-1);
    expect(compareSemver('1.2.0', '1.1.9')).toBe(1);
    expect(compareSemver('2.0.0', '1.9.9')).toBe(1);
    expect(() => compareSemver('bad', '1.0.0')).toThrow();

    expect(incrementSemver('1.2.3', 'patch')).toBe('1.2.4');
    expect(incrementSemver('1.2.3', 'minor')).toBe('1.3.0');
    expect(incrementSemver('1.2.3', 'major')).toBe('2.0.0');
    expect(() => incrementSemver('bad', 'patch')).toThrow();
    expect(() => incrementSemver('1.2.3', 'bogus')).toThrow();
  });

  it('validates commit messages, strips git comments, and classifies bump types', () => {
    expect(validateCommitMessage('')).toEqual({
      valid: false,
      error: 'Commit message cannot be empty.',
    });
    expect(validateCommitMessage('quick tweak').valid).toBe(false);
    expect(validateCommitMessage('# comment only\n').valid).toBe(false);

    expect(validateCommitMessage('fix: handle DST edge case')).toEqual({
      valid: true,
      bump: 'patch',
    });
    expect(validateCommitMessage('chore(deps): bump vitest')).toEqual({
      valid: true,
      bump: 'patch',
    });
    expect(validateCommitMessage('Resolve login bug [patch]')).toEqual({
      valid: true,
      bump: 'patch',
    });

    expect(validateCommitMessage('feat: add parent approval filter')).toEqual({
      valid: true,
      bump: 'minor',
    });
    expect(validateCommitMessage('feat(ui): simplify trigger cards')).toEqual({
      valid: true,
      bump: 'minor',
    });
    expect(validateCommitMessage('minor: add quick pause button')).toEqual({
      valid: true,
      bump: 'minor',
    });
    expect(validateCommitMessage('Add weekly summary [minor]')).toEqual({
      valid: true,
      bump: 'minor',
    });

    expect(validateCommitMessage('feat!: overhaul API v2')).toEqual({
      valid: true,
      bump: 'major',
    });
    expect(validateCommitMessage('fix(api)!: change status schema')).toEqual({
      valid: true,
      bump: 'major',
    });
    expect(validateCommitMessage('major: v2 release')).toEqual({
      valid: true,
      bump: 'major',
    });
    expect(validateCommitMessage('Redesign chores schema [major]')).toEqual({
      valid: true,
      bump: 'major',
    });
    expect(
      validateCommitMessage('feat: update schema\n\nBREAKING CHANGE: drops legacy column')
    ).toEqual({
      valid: true,
      bump: 'major',
    });

    expect(validateCommitMessage('Merge pull request #12 from feat/x')).toEqual({
      valid: true,
      bump: 'patch',
    });
    expect(validateCommitMessage('Revert "feat: something"')).toEqual({
      valid: true,
      bump: 'patch',
    });

    const msgWithComment = [
      'fix: minor wording tweak',
      '# Please enter the commit message for your changes.',
      '# BREAKING CHANGE: this comment must be ignored',
    ].join('\n');
    expect(stripGitComments(msgWithComment)).toBe('fix: minor wording tweak');
    expect(detectCommitBump(msgWithComment)).toBe('patch');
  });

  it('updates package.json and package-lock.json preserving formatting', () => {
    const pkg = '{\n  "name": "chores",\n  "version": "1.0.0",\n  "private": true\n}\n';
    expect(updatePackageJsonContent(pkg, '1.2.3')).toBe(
      '{\n  "name": "chores",\n  "version": "1.2.3",\n  "private": true\n}\n'
    );

    const lock = [
      '{',
      '  "name": "chores",',
      '  "version": "1.0.0",',
      '  "lockfileVersion": 3,',
      '  "packages": {',
      '    "": {',
      '      "name": "chores",',
      '      "version": "1.0.0"',
      '    },',
      '    "node_modules/eta": {',
      '      "version": "3.5.0"',
      '    }',
      '  }',
      '}',
      '',
    ].join('\n');
    const updatedLock = updatePackageLockContent(lock, '1.2.3');
    const parsed = JSON.parse(updatedLock);
    expect(parsed.version).toBe('1.2.3');
    expect(parsed.packages[''].version).toBe('1.2.3');
    expect(parsed.packages['node_modules/eta'].version).toBe('3.5.0');
  });
});

describe('git hooks end-to-end version automation', () => {
  const tmpDirs = [];

  afterEach(() => {
    while (tmpDirs.length > 0) {
      fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
    }
  });

  function git(cwd, args, opts = {}) {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      ...opts,
    }).trim();
  }

  function createTempRepo() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chores-ver-test-'));
    tmpDirs.push(dir);

    git(dir, ['init']);
    git(dir, ['config', 'user.name', 'Test User']);
    git(dir, ['config', 'user.email', 'test@example.com']);
    git(dir, ['config', 'core.hooksPath', HOOKS_DIR]);

    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'chores', version: '1.0.0', private: true }, null, 2) + '\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'package-lock.json'),
      JSON.stringify(
        {
          name: 'chores',
          version: '1.0.0',
          lockfileVersion: 3,
          packages: {
            '': { name: 'chores', version: '1.0.0' },
          },
        },
        null,
        2
      ) + '\n',
      'utf8'
    );

    git(dir, ['add', 'package.json', 'package-lock.json']);
    git(dir, ['commit', '-m', 'chore: initial commit']);
    return dir;
  }

  function readCommittedVersions(dir) {
    const pkg = JSON.parse(git(dir, ['show', 'HEAD:package.json']));
    const lock = JSON.parse(git(dir, ['show', 'HEAD:package-lock.json']));
    const diskPkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const diskLock = JSON.parse(fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8'));
    return {
      headPkg: pkg.version,
      headLock: lock.version,
      headLockRootPkg: lock.packages[''].version,
      diskPkg: diskPkg.version,
      diskLock: diskLock.version,
    };
  }

  it('rejects unstructured messages and auto-increments patch, minor, major, amend, and partial commits', () => {
    const dir = createTempRepo();
    expect(readCommittedVersions(dir).headPkg).toBe('1.0.0');
    expect(git(dir, ['rev-list', '--count', 'HEAD'])).toBe('1');

    // Unstructured message is rejected by commit-msg hook
    const bad = spawnSync('git', ['commit', '--allow-empty', '-m', 'missing prefix'], {
      cwd: dir,
      encoding: 'utf8',
    });
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toContain('Commit message must specify a change type');

    // Patch bump (fix:)
    git(dir, ['commit', '--allow-empty', '-m', 'fix: bug fix']);
    expect(git(dir, ['rev-list', '--count', 'HEAD'])).toBe('2');
    expect(readCommittedVersions(dir)).toEqual({
      headPkg: '1.0.1',
      headLock: '1.0.1',
      headLockRootPkg: '1.0.1',
      diskPkg: '1.0.1',
      diskLock: '1.0.1',
    });

    // Minor bump (feat:)
    git(dir, ['commit', '--allow-empty', '-m', 'feat: new feature']);
    expect(git(dir, ['rev-list', '--count', 'HEAD'])).toBe('3');
    expect(readCommittedVersions(dir)).toEqual({
      headPkg: '1.1.0',
      headLock: '1.1.0',
      headLockRootPkg: '1.1.0',
      diskPkg: '1.1.0',
      diskLock: '1.1.0',
    });

    // Major bump (feat!:)
    git(dir, ['commit', '--allow-empty', '-m', 'feat!: major release']);
    expect(git(dir, ['rev-list', '--count', 'HEAD'])).toBe('4');
    expect(readCommittedVersions(dir)).toEqual({
      headPkg: '2.0.0',
      headLock: '2.0.0',
      headLockRootPkg: '2.0.0',
      diskPkg: '2.0.0',
      diskLock: '2.0.0',
    });

    // Amending the commit does not double-bump
    git(dir, ['commit', '--amend', '--no-edit']);
    expect(git(dir, ['rev-list', '--count', 'HEAD'])).toBe('4');
    expect(readCommittedVersions(dir).headPkg).toBe('2.0.0');

    // Partial commit (--only) preserves other staged and unstaged changes
    fs.writeFileSync(path.join(dir, 'a.txt'), 'a1\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'b1\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'c.txt'), 'c1\n', 'utf8');
    git(dir, ['add', 'a.txt', 'b.txt', 'c.txt']);
    git(dir, ['commit', '-m', 'fix: seed files']);
    expect(git(dir, ['rev-list', '--count', 'HEAD'])).toBe('5');
    expect(readCommittedVersions(dir).headPkg).toBe('2.0.1');

    fs.writeFileSync(path.join(dir, 'a.txt'), 'a2\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'b2\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'c.txt'), 'c2\n', 'utf8');
    git(dir, ['add', 'b.txt']);
    git(dir, ['commit', '--only', 'a.txt', '-m', 'fix: partial']);

    expect(git(dir, ['rev-list', '--count', 'HEAD'])).toBe('6');
    expect(readCommittedVersions(dir)).toEqual({
      headPkg: '2.0.2',
      headLock: '2.0.2',
      headLockRootPkg: '2.0.2',
      diskPkg: '2.0.2',
      diskLock: '2.0.2',
    });
    expect(git(dir, ['show', 'HEAD:a.txt'])).toBe('a2');
    expect(git(dir, ['show', 'HEAD:b.txt'])).toBe('b1');
    expect(git(dir, ['diff', '--cached', '--name-only'])).toBe('b.txt');
    expect(git(dir, ['diff', '--name-only'])).toBe('c.txt');
  });
});
