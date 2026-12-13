import fs from 'node:fs';

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

const VALID_BUMP_TYPES = new Set(['major', 'minor', 'patch']);

const CONVENTIONAL_HEADER_RE =
  /^(major|minor|patch|feat|feature|fix|bugfix|chore|docs|refactor|perf|style|test|build|ci|revert)(\([^)\r\n]+\))?!?:\s+\S+/i;

const BRACKET_TAG_RE = /\[(major|breaking|minor|feat|feature|patch|fix|bugfix)\]/i;

const MERGE_OR_REVERT_RE = /^(Merge|Revert)\b/i;

/**
 * Read and validate the package version from a package.json file path.
 * @param {string | URL} pkgPath
 * @returns {string}
 */
export function readPackageVersion(pkgPath) {
  const raw = fs.readFileSync(pkgPath, 'utf8');
  const parsed = JSON.parse(raw);
  if (!parseSemver(parsed.version)) {
    throw new Error(`Invalid package.json version: ${String(parsed.version)}`);
  }
  return parsed.version;
}

export const APP_VERSION = readPackageVersion(new URL('../../package.json', import.meta.url));

/**
 * Parse a strict MAJOR.MINOR.PATCH version string.
 * @param {string} versionStr
 * @returns {{ major: number, minor: number, patch: number } | null}
 */
export function parseSemver(versionStr) {
  if (typeof versionStr !== 'string') {
    return null;
  }
  const match = SEMVER_RE.exec(versionStr);
  if (!match) {
    return null;
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

/**
 * Compare two strict SemVer strings (-1, 0, 1).
 * @param {string} a
 * @param {string} b
 * @returns {-1 | 0 | 1}
 */
export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    throw new Error(`Invalid SemVer comparison: "${String(a)}" vs "${String(b)}"`);
  }
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  return 0;
}

/**
 * Increment a strict SemVer string by 'major', 'minor', or 'patch'.
 * @param {string} versionStr
 * @param {'major' | 'minor' | 'patch'} bumpType
 * @returns {string}
 */
export function incrementSemver(versionStr, bumpType) {
  const parsed = parseSemver(versionStr);
  if (!parsed) {
    throw new Error(`Invalid SemVer string: ${String(versionStr)}`);
  }
  if (!VALID_BUMP_TYPES.has(bumpType)) {
    throw new Error(`Invalid bump type "${String(bumpType)}". Expected major, minor, or patch.`);
  }
  if (bumpType === 'major') {
    return `${parsed.major + 1}.0.0`;
  }
  if (bumpType === 'minor') {
    return `${parsed.major}.${parsed.minor + 1}.0`;
  }
  return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`;
}

/**
 * Strip git `#` comment lines from a commit message and normalize line endings.
 * @param {string} rawMessage
 * @returns {string}
 */
export function stripGitComments(rawMessage) {
  return String(rawMessage || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((line) => !line.startsWith('#'))
    .join('\n')
    .trim();
}

/**
 * Determine the SemVer bump type implied by a commit message.
 * @param {string} rawMessage
 * @returns {'major' | 'minor' | 'patch'}
 */
export function detectCommitBump(rawMessage) {
  const cleaned = stripGitComments(rawMessage);
  const subject = (cleaned.split('\n')[0] || '').trim();

  if (
    /^major(\([^)\r\n]+\))?!?:\s+/i.test(subject) ||
    /^[a-z]+(\([^)\r\n]+\))?!:\s+/i.test(subject) ||
    /\[(major|breaking)\]/i.test(subject) ||
    /^BREAKING[ -]CHANGE:\s+\S+/m.test(cleaned)
  ) {
    return 'major';
  }

  if (
    /^(feat|feature|minor)(\([^)\r\n]+\))?:\s+/i.test(subject) ||
    /\[(minor|feat|feature)\]/i.test(subject)
  ) {
    return 'minor';
  }

  return 'patch';
}

/**
 * Validate that a commit message explicitly indicates its change type for SemVer bumping.
 * @param {string} rawMessage
 * @returns {{ valid: true, bump: 'major' | 'minor' | 'patch' } | { valid: false, error: string }}
 */
export function validateCommitMessage(rawMessage) {
  const cleaned = stripGitComments(rawMessage);
  if (!cleaned) {
    return { valid: false, error: 'Commit message cannot be empty.' };
  }

  const subject = cleaned.split('\n')[0].trim();
  const isValid =
    MERGE_OR_REVERT_RE.test(subject) ||
    CONVENTIONAL_HEADER_RE.test(subject) ||
    BRACKET_TAG_RE.test(subject);

  if (!isValid) {
    return {
      valid: false,
      error: [
        'Commit message must specify a change type so the version increments automatically:',
        '  • Bug fix / patch (0.0.X):  fix: <summary>  |  chore: <summary>  |  <summary> [patch]',
        '  • Minor feature (0.X.0):    feat: <summary> |  minor: <summary>  |  <summary> [minor]',
        '  • Full / major (X.0.0):     feat!: <summary> | major: <summary> | BREAKING CHANGE: | [major]',
      ].join('\n'),
    };
  }

  return { valid: true, bump: detectCommitBump(cleaned) };
}

/**
 * Update the top-level `"version"` in a package.json string while preserving formatting.
 * @param {string} rawJson
 * @param {string} nextVersion
 * @returns {string}
 */
export function updatePackageJsonContent(rawJson, nextVersion) {
  if (!parseSemver(nextVersion)) {
    throw new Error(`Invalid SemVer target version: ${String(nextVersion)}`);
  }
  const parsed = JSON.parse(rawJson);
  const updated = rawJson.replace(/^(\s*"version":\s*)"[^"]+"/m, `$1"${nextVersion}"`);
  try {
    const check = JSON.parse(updated);
    if (check.version === nextVersion) {
      return updated;
    }
  } catch {
    // Fallback below
  }
  return `${JSON.stringify({ ...parsed, version: nextVersion }, null, 2)}\n`;
}

/**
 * Update root and `packages[""]` `"version"` in a package-lock.json string while preserving formatting.
 * @param {string} rawJson
 * @param {string} nextVersion
 * @returns {string}
 */
export function updatePackageLockContent(rawJson, nextVersion) {
  if (!parseSemver(nextVersion)) {
    throw new Error(`Invalid SemVer target version: ${String(nextVersion)}`);
  }
  const parsed = JSON.parse(rawJson);
  let updated = rawJson.replace(/^(\s*"version":\s*)"[^"]+"/m, `$1"${nextVersion}"`);
  updated = updated.replace(
    /("packages":\s*\{\s*"":\s*\{[^}]*?"version":\s*)"[^"]+"/,
    `$1"${nextVersion}"`
  );
  try {
    const check = JSON.parse(updated);
    const rootOk = check.version === nextVersion;
    const pkgOk = !check.packages?.[''] || check.packages[''].version === nextVersion;
    if (rootOk && pkgOk) {
      return updated;
    }
  } catch {
    // Fallback below
  }
  const nextObj = { ...parsed, version: nextVersion };
  if (nextObj.packages && nextObj.packages['']) {
    nextObj.packages = {
      ...nextObj.packages,
      '': { ...nextObj.packages[''], version: nextVersion },
    };
  }
  return `${JSON.stringify(nextObj, null, 2)}\n`;
}
