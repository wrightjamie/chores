import crypto from 'node:crypto';
import { Algorithm, hash as argon2Hash, verify as argon2Verify } from '@node-rs/argon2';
import { logEvent } from './events.js';

// Precomputed dummy argon2id hash used when username is not found so login timing
// remains uniform and prevents user enumeration.
const DUMMY_HASH =
  '$argon2id$v=19$m=19456,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

export const MAX_FAILED_ATTEMPTS = 5;
export const BASE_LOCKOUT_MINUTES = 15;
export const MAX_LOCKOUT_MINUTES = 24 * 60;
export const SESSION_TOUCH_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Validate password minimum length by role.
 * Children: 8 chars, Parents: 12 chars.
 * @param {string} password
 * @param {'parent' | 'child'} role
 */
export function validatePasswordForRole(password, role) {
  const min = role === 'parent' ? 12 : 8;
  if (typeof password !== 'string' || password.length < min) {
    return { valid: false, message: `Password must be at least ${min} characters for ${role}s` };
  }
  return { valid: true, message: null };
}

/**
 * Hash a password with Argon2id.
 * @param {string} password
 */
export async function hashPassword(password) {
  return argon2Hash(password, {
    algorithm: Algorithm.Argon2id,
    memoryCost: 19456,
    timeCost: 2,
    parallelism: 1,
  });
}

/**
 * Verify password against stored hash.
 * @param {string} storedHash
 * @param {string} password
 */
export async function verifyPassword(storedHash, password) {
  try {
    return await argon2Verify(storedHash, password);
  } catch {
    return false;
  }
}

/**
 * Hash a session ID or API token with SHA-256 hex.
 * @param {string} raw
 */
export function sha256Hex(raw) {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

/**
 * Authenticate a member by username & password.
 * Enforces per-account lockout (5 failures -> 15m, doubling per failure up to 24h)
 * and prevents user enumeration.
 *
 * @param {import('better-sqlite3').Database} db
 * @param {ReturnType<import('../clock.js').createClock>} clock
 * @param {{ username: string, password: string, keepSignedIn?: boolean, ip?: string | null, userAgent?: string | null }} params
 */
export async function authenticate(
  db,
  clock,
  { username, password, keepSignedIn = true, ip = null, userAgent = null }
) {
  const cleanUser = String(username || '')
    .trim()
    .toLowerCase();
  const nowIso = clock.nowIso();
  const member = db.prepare('SELECT * FROM members WHERE lower(username) = ?').get(cleanUser);

  if (!member) {
    // Constant-time mitigation
    await verifyPassword(DUMMY_HASH, password || '');
    return { ok: false, error: 'Invalid username or password' };
  }

  if (member.locked_until && member.locked_until > nowIso) {
    await verifyPassword(DUMMY_HASH, password || '');
    logEvent(db, clock, {
      actor: member.username,
      type: 'login_blocked_lockout',
      memberId: member.id,
      data: { ip },
    });
    return { ok: false, error: 'Invalid username or password' };
  }

  const valid = await verifyPassword(member.password_hash, password || '');
  if (!valid) {
    const failTx = db.transaction(() => {
      const current = db.prepare('SELECT failed_logins FROM members WHERE id = ?').get(member.id);
      const failedCount = (current?.failed_logins || 0) + 1;
      let lockedUntil = null;
      if (failedCount >= MAX_FAILED_ATTEMPTS) {
        const exponent = failedCount - MAX_FAILED_ATTEMPTS;
        const lockoutMinutes = Math.min(
          MAX_LOCKOUT_MINUTES,
          BASE_LOCKOUT_MINUTES * Math.pow(2, exponent)
        );
        lockedUntil = clock.nowUtc().plus({ minutes: lockoutMinutes }).toISO();
      }

      db.prepare('UPDATE members SET failed_logins = ?, locked_until = ? WHERE id = ?').run(
        failedCount,
        lockedUntil,
        member.id
      );

      logEvent(db, clock, {
        actor: member.username,
        type: 'login_failed',
        memberId: member.id,
        data: { failedCount, lockedUntil, ip },
      });
    });
    failTx.immediate();

    return { ok: false, error: 'Invalid username or password' };
  }

  // Success: reset failed_logins & locked_until, create session
  const rawToken = crypto.randomBytes(32).toString('base64url');
  const hashedId = sha256Hex(rawToken);
  const ttlDays = member.role === 'parent' ? 30 : 90;
  const expiresAt = keepSignedIn
    ? clock.nowUtc().plus({ days: ttlDays }).toISO()
    : clock.nowUtc().plus({ hours: 24 }).toISO();

  const successTx = db.transaction(() => {
    db.prepare('UPDATE members SET failed_logins = 0, locked_until = NULL WHERE id = ?').run(
      member.id
    );

    db.prepare(
      `INSERT INTO sessions (id, member_id, created_at, last_seen_at, expires_at, persistent, user_agent, ip)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      hashedId,
      member.id,
      nowIso,
      nowIso,
      expiresAt,
      keepSignedIn ? 1 : 0,
      userAgent ? String(userAgent).slice(0, 255) : null,
      ip ? String(ip).slice(0, 64) : null
    );

    logEvent(db, clock, {
      actor: member.username,
      type: 'login_success',
      memberId: member.id,
      data: { persistent: Boolean(keepSignedIn), ip },
    });
  });
  successTx();

  return {
    ok: true,
    member,
    rawToken,
    persistent: Boolean(keepSignedIn),
    ttlSeconds: keepSignedIn ? ttlDays * 86400 : null,
  };
}

/**
 * Look up a session by raw cookie token, verify expiry, and slide expires_at.
 * @param {import('better-sqlite3').Database} db
 * @param {ReturnType<import('../clock.js').createClock>} clock
 * @param {string | undefined} rawToken
 */
export function getSession(db, clock, rawToken) {
  if (!rawToken || typeof rawToken !== 'string') return null;
  const hashedId = sha256Hex(rawToken);
  const nowIso = clock.nowIso();

  const row = db
    .prepare(
      `SELECT s.id AS sid, s.member_id, s.last_seen_at, s.expires_at, s.persistent,
              m.id, m.username, m.display_name, m.role, m.ha_key, m.attends_school,
              m.notify_on_completion, m.colour, m.avatar_emoji, m.sort_order
       FROM sessions s
       JOIN members m ON m.id = s.member_id
       WHERE s.id = ?`
    )
    .get(hashedId);

  if (!row) return null;
  if (row.expires_at <= nowIso) {
    db.prepare('DELETE FROM sessions WHERE id = ?').run(hashedId);
    return null;
  }

  const lastSeenMs = row.last_seen_at ? Date.parse(row.last_seen_at) : NaN;
  const shouldRefresh =
    !row.last_seen_at ||
    Number.isNaN(lastSeenMs) ||
    clock.nowMillis() - lastSeenMs >= SESSION_TOUCH_INTERVAL_MS;
  const ttlDays = row.role === 'parent' ? 30 : 90;
  const ttlSeconds = row.persistent === 1 ? ttlDays * 86400 : null;

  if (shouldRefresh) {
    const newExpiry =
      row.persistent === 1
        ? clock.nowUtc().plus({ days: ttlDays }).toISO()
        : clock.nowUtc().plus({ hours: 24 }).toISO();

    db.prepare('UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE id = ?').run(
      nowIso,
      newExpiry,
      hashedId
    );
  }

  return {
    refreshed: shouldRefresh,
    ttlSeconds,
    session: { id: row.sid, member_id: row.member_id, persistent: row.persistent === 1 },
    member: {
      id: row.id,
      username: row.username,
      display_name: row.display_name,
      role: row.role,
      ha_key: row.ha_key,
      attends_school: row.attends_school,
      notify_on_completion: row.notify_on_completion,
      colour: row.colour,
      avatar_emoji: row.avatar_emoji,
      sort_order: row.sort_order,
    },
  };
}

/**
 * Delete a single session by raw token.
 * @param {import('better-sqlite3').Database} db
 * @param {string | undefined} rawToken
 */
export function deleteSession(db, rawToken) {
  if (!rawToken) return;
  db.prepare('DELETE FROM sessions WHERE id = ?').run(sha256Hex(rawToken));
}

/**
 * Revoke all sessions for a member.
 * @param {import('better-sqlite3').Database} db
 * @param {number} memberId
 */
export function revokeMemberSessions(db, memberId) {
  db.prepare('DELETE FROM sessions WHERE member_id = ?').run(memberId);
}

/**
 * Clear failed_logins and locked_until for a member.
 * @param {import('better-sqlite3').Database} db
 * @param {number} memberId
 */
export function unlockMemberAccount(db, memberId) {
  db.prepare('UPDATE members SET failed_logins = 0, locked_until = NULL WHERE id = ?').run(
    memberId
  );
}

/**
 * Create a scoped API token; returns the plaintext token once.
 * @param {import('better-sqlite3').Database} db
 * @param {ReturnType<import('../clock.js').createClock>} clock
 * @param {{ name: string, scopes: string }} params
 */
export function createApiToken(db, clock, { name, scopes }) {
  const rawToken = `chores_${crypto.randomBytes(24).toString('hex')}`;
  const tokenHash = sha256Hex(rawToken);
  const info = db
    .prepare('INSERT INTO api_tokens (name, token_hash, scopes, created_at) VALUES (?, ?, ?, ?)')
    .run(name, tokenHash, scopes, clock.nowIso());

  return { id: Number(info.lastInsertRowid), name, scopes, rawToken };
}

/**
 * Verify a bearer API token and check it holds `requiredScope`.
 * Updates last_used_at on success.
 * @param {import('better-sqlite3').Database} db
 * @param {ReturnType<import('../clock.js').createClock>} clock
 * @param {string | undefined} authHeader
 * @param {string} requiredScope
 */
export function verifyApiToken(db, clock, authHeader, requiredScope) {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const rawToken = authHeader.slice('Bearer '.length).trim();
  if (!rawToken) return null;

  const tokenHash = sha256Hex(rawToken);
  const row = db.prepare('SELECT * FROM api_tokens WHERE token_hash = ?').get(tokenHash);
  if (!row) return null;

  const scopes = row.scopes
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (requiredScope && !scopes.includes(requiredScope)) {
    return null;
  }

  db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(clock.nowIso(), row.id);
  return row;
}

/**
 * Revoke (delete) an API token.
 * @param {import('better-sqlite3').Database} db
 * @param {number} tokenId
 */
export function revokeApiToken(db, tokenId) {
  db.prepare('DELETE FROM api_tokens WHERE id = ?').run(tokenId);
}
