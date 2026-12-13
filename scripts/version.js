import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  compareSemver,
  detectCommitBump,
  incrementSemver,
  parseSemver,
  readPackageVersion,
  updatePackageJsonContent,
  updatePackageLockContent,
  validateCommitMessage,
} from '../src/domain/version.js';

function getRepoRoot() {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return process.cwd();
  }
}

function runGit(args, { cwd, env = process.env } = {}) {
  return execFileSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function tryGitShow(repoRoot, revSpec) {
  const res = spawnSync('git', ['show', revSpec], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return res.status === 0 ? res.stdout : null;
}

function writeUpdatedManifests(repoRoot, nextVersion) {
  const pkgPath = path.join(repoRoot, 'package.json');
  const pkgRaw = fs.readFileSync(pkgPath, 'utf8');
  fs.writeFileSync(pkgPath, updatePackageJsonContent(pkgRaw, nextVersion), 'utf8');

  const lockPath = path.join(repoRoot, 'package-lock.json');
  const hasLock = fs.existsSync(lockPath);
  if (hasLock) {
    const lockRaw = fs.readFileSync(lockPath, 'utf8');
    fs.writeFileSync(lockPath, updatePackageLockContent(lockRaw, nextVersion), 'utf8');
  }
  return hasLock;
}

function cmdCurrent(repoRoot) {
  const version = readPackageVersion(path.join(repoRoot, 'package.json'));
  process.stdout.write(`${version}\n`);
}

function cmdBump(repoRoot, bumpType) {
  if (!bumpType) {
    process.stderr.write('Usage: node scripts/version.js bump <major|minor|patch>\n');
    process.exit(1);
  }
  const current = readPackageVersion(path.join(repoRoot, 'package.json'));
  const next = incrementSemver(current, bumpType);
  writeUpdatedManifests(repoRoot, next);
  process.stdout.write(`${next}\n`);
}

function cmdCommitMsg(filePath) {
  if (process.env.CHORES_SKIP_VERSION_HOOK === '1') {
    return;
  }
  if (!filePath) {
    process.stderr.write('Missing commit message file path.\n');
    process.exit(1);
  }
  const raw = fs.readFileSync(path.resolve(process.cwd(), filePath), 'utf8');
  const result = validateCommitMessage(raw);
  if (!result.valid) {
    process.stderr.write(`\n${result.error}\n\n`);
    process.exit(1);
  }
}

function cmdPostCommit(repoRoot) {
  if (process.env.CHORES_SKIP_VERSION_HOOK === '1') {
    return;
  }

  const gitDirRaw = runGit(['rev-parse', '--git-dir'], { cwd: repoRoot });
  const gitDir = path.resolve(repoRoot, gitDirRaw);
  if (
    fs.existsSync(path.join(gitDir, 'rebase-merge')) ||
    fs.existsSync(path.join(gitDir, 'rebase-apply'))
  ) {
    return;
  }

  const parentPkgRaw = tryGitShow(repoRoot, 'HEAD~1:package.json');
  const headPkgRaw = tryGitShow(repoRoot, 'HEAD:package.json');
  if (!parentPkgRaw || !headPkgRaw) {
    return;
  }

  let parentVersion;
  let headVersion;
  try {
    parentVersion = JSON.parse(parentPkgRaw).version;
    headVersion = JSON.parse(headPkgRaw).version;
  } catch {
    return;
  }

  if (!parseSemver(parentVersion) || !parseSemver(headVersion)) {
    return;
  }

  const commitMessage = runGit(['log', '-1', '--format=%B', 'HEAD'], { cwd: repoRoot });
  const bump = detectCommitBump(commitMessage);
  const expectedVersion = incrementSemver(parentVersion, bump);

  const headLockRaw = tryGitShow(repoRoot, 'HEAD:package-lock.json');
  let lockMatches = true;
  if (headLockRaw) {
    try {
      const headLock = JSON.parse(headLockRaw);
      lockMatches =
        headLock.version === headVersion &&
        (!headLock.packages?.[''] || headLock.packages[''].version === headVersion);
    } catch {
      lockMatches = false;
    }
  }

  if (compareSemver(headVersion, expectedVersion) >= 0 && lockMatches) {
    return;
  }

  const targetVersion =
    compareSemver(headVersion, expectedVersion) >= 0 ? headVersion : expectedVersion;

  const diffCached = spawnSync('git', ['diff', '--cached', '--quiet'], {
    cwd: repoRoot,
    stdio: 'ignore',
  });
  const hasOtherStagedChanges = diffCached.status === 1;

  const hasLock = writeUpdatedManifests(repoRoot, targetVersion);
  const filesToAdd = ['package.json', ...(hasLock ? ['package-lock.json'] : [])];

  if (!hasOtherStagedChanges) {
    runGit(['add', '--', ...filesToAdd], { cwd: repoRoot });
    runGit(['commit', '--amend', '--no-edit', '--no-verify'], {
      cwd: repoRoot,
      env: { ...process.env, CHORES_SKIP_VERSION_HOOK: '1' },
    });
  } else {
    const tmpIndex = path.join(os.tmpdir(), `chores-idx-${process.pid}-${Date.now()}`);
    try {
      const tmpEnv = { ...process.env, GIT_INDEX_FILE: tmpIndex };
      runGit(['read-tree', 'HEAD'], { cwd: repoRoot, env: tmpEnv });
      runGit(['add', '--', ...filesToAdd], { cwd: repoRoot, env: tmpEnv });
      runGit(['commit', '--amend', '--no-edit', '--no-verify'], {
        cwd: repoRoot,
        env: { ...tmpEnv, CHORES_SKIP_VERSION_HOOK: '1' },
      });
    } finally {
      fs.rmSync(tmpIndex, { force: true });
    }
    runGit(['reset', '-q', 'HEAD', '--', ...filesToAdd], { cwd: repoRoot });
  }

  process.stdout.write(`[version] Bumped v${parentVersion} -> v${targetVersion} (${bump})\n`);
}

function cmdCheck(repoRoot, { requireBump = false } = {}) {
  const pkgPath = path.join(repoRoot, 'package.json');
  const currentVersion = readPackageVersion(pkgPath);

  const lockPath = path.join(repoRoot, 'package-lock.json');
  if (fs.existsSync(lockPath)) {
    const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    if (
      lock.version !== currentVersion ||
      (lock.packages?.[''] && lock.packages[''].version !== currentVersion)
    ) {
      process.stderr.write(
        `package-lock.json version (${lock.version}) is out of sync with package.json (${currentVersion}).\n`
      );
      process.exit(1);
    }
  }

  if (requireBump) {
    const parentPkgRaw = tryGitShow(repoRoot, 'HEAD~1:package.json');
    if (parentPkgRaw) {
      const parentVersion = JSON.parse(parentPkgRaw).version;
      const headCommitMsg = runGit(['log', '-1', '--format=%B', 'HEAD'], { cwd: repoRoot });
      const bump = detectCommitBump(headCommitMsg);
      const expectedVersion = incrementSemver(parentVersion, bump);
      if (compareSemver(currentVersion, expectedVersion) < 0) {
        process.stderr.write(
          `Version bump required: expected at least v${expectedVersion} (${bump} bump from v${parentVersion}), found v${currentVersion}.\n`
        );
        process.exit(1);
      }
    }
  }

  process.stdout.write(`Version check passed: v${currentVersion}\n`);
}

function cmdCiSync(repoRoot) {
  const pkgPath = path.join(repoRoot, 'package.json');
  let currentVersion = readPackageVersion(pkgPath);

  const parentPkgRaw = tryGitShow(repoRoot, 'HEAD~1:package.json');
  if (parentPkgRaw) {
    const parentVersion = JSON.parse(parentPkgRaw).version;
    if (parseSemver(parentVersion)) {
      const headCommitMsg = runGit(['log', '-1', '--format=%B', 'HEAD'], { cwd: repoRoot });
      const bump = detectCommitBump(headCommitMsg);
      const expectedVersion = incrementSemver(parentVersion, bump);

      if (compareSemver(currentVersion, expectedVersion) < 0) {
        const hasLock = writeUpdatedManifests(repoRoot, expectedVersion);
        const filesToAdd = ['package.json', ...(hasLock ? ['package-lock.json'] : [])];

        runGit(['config', 'user.name', 'github-actions[bot]'], { cwd: repoRoot });
        runGit(['config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com'], {
          cwd: repoRoot,
        });
        runGit(['add', '--', ...filesToAdd], { cwd: repoRoot });
        runGit(
          ['commit', '--no-verify', '-m', `chore(release): bump version to v${expectedVersion}`],
          {
            cwd: repoRoot,
            env: { ...process.env, CHORES_SKIP_VERSION_HOOK: '1' },
          }
        );
        runGit(['push', 'origin', 'HEAD:main'], { cwd: repoRoot });
        currentVersion = expectedVersion;
        process.stdout.write(`[ci-sync] Committed v${currentVersion} bump to main\n`);
      }
    }
  }

  cmdCheck(repoRoot, { requireBump: false });

  runGit(['fetch', '--tags', 'origin'], { cwd: repoRoot });
  const tagName = `v${currentVersion}`;
  const tagCheck = spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/tags/${tagName}`], {
    cwd: repoRoot,
    stdio: 'ignore',
  });
  if (tagCheck.status !== 0) {
    runGit(['tag', tagName], { cwd: repoRoot });
    runGit(['push', 'origin', `refs/tags/${tagName}`], { cwd: repoRoot });
    process.stdout.write(`[ci-sync] Created and pushed tag ${tagName}\n`);
  } else {
    process.stdout.write(`[ci-sync] Tag ${tagName} already exists\n`);
  }
}

const [, , subcommand, ...args] = process.argv;
const repoRoot = getRepoRoot();

switch (subcommand) {
  case 'current':
    cmdCurrent(repoRoot);
    break;
  case 'bump':
    cmdBump(repoRoot, args[0]);
    break;
  case 'commit-msg':
    cmdCommitMsg(args[0]);
    break;
  case 'post-commit':
    cmdPostCommit(repoRoot);
    break;
  case 'check':
    cmdCheck(repoRoot, { requireBump: args.includes('--require-bump') });
    break;
  case 'ci-sync':
    cmdCiSync(repoRoot);
    break;
  default:
    process.stderr.write(
      'Usage: node scripts/version.js <current|bump|commit-msg|post-commit|check|ci-sync>\n'
    );
    process.exit(1);
}
