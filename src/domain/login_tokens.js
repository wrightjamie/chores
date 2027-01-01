export const LOGIN_TOKEN_TTL_MINUTES = 10;
export const LOGIN_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const LOGIN_CODE_LENGTH = 6;

const VALID_CODE_REGEX = new RegExp(`^[${LOGIN_CODE_ALPHABET}]{${LOGIN_CODE_LENGTH}}$`);

/**
 * Strip whitespace and hyphens and uppercase a 6-character sign-in code.
 * @param {string} input
 */
export function normalizeLoginCode(input) {
  return String(input || '')
    .replace(/[\s-]+/g, '')
    .toUpperCase();
}

/**
 * Format a sign-in code for display as XXX-XXX.
 * @param {string} input
 */
export function formatLoginCode(input) {
  const normalized = normalizeLoginCode(input);
  if (normalized.length !== LOGIN_CODE_LENGTH) return normalized;
  return `${normalized.slice(0, 3)}-${normalized.slice(3)}`;
}

/**
 * Check whether `input` normalizes to a valid 6-character code from the unambiguous alphabet.
 * @param {string} input
 */
export function isValidLoginCodeFormat(input) {
  return VALID_CODE_REGEX.test(normalizeLoginCode(input));
}

/**
 * Check whether a login_tokens row is unused and unexpired at `nowIso`.
 * @param {{ used_at?: string | null, expires_at?: string | null } | null | undefined} row
 * @param {string} nowIso
 */
export function isLoginTokenActive(row, nowIso) {
  return Boolean(row && !row.used_at && row.expires_at && row.expires_at > nowIso);
}

/**
 * Build the absolute QR sign-in URL for a raw one-time token.
 * @param {string} publicUrl
 * @param {string} rawToken
 */
export function buildQrLoginUrl(publicUrl, rawToken) {
  const base = String(publicUrl || '').replace(/\/+$/, '');
  return `${base}/login/qr/${encodeURIComponent(rawToken)}`;
}
