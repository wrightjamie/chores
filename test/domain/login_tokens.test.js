import { describe, expect, it } from 'vitest';
import {
  buildQrLoginUrl,
  formatLoginCode,
  isLoginTokenActive,
  isValidLoginCodeFormat,
  LOGIN_CODE_ALPHABET,
  normalizeLoginCode,
} from '../../src/domain/login_tokens.js';

describe('login_tokens domain', () => {
  it('normalizes and formats 6-character sign-in codes cleanly', () => {
    expect(normalizeLoginCode('k7m-4p2')).toBe('K7M4P2');
    expect(normalizeLoginCode('  k7m 4p2  ')).toBe('K7M4P2');
    expect(formatLoginCode('k7m4p2')).toBe('K7M-4P2');
    expect(formatLoginCode('k7m - 4p2')).toBe('K7M-4P2');
    expect(formatLoginCode('ab12')).toBe('AB12');
  });

  it('validates code format against the unambiguous 32-char alphabet', () => {
    expect(LOGIN_CODE_ALPHABET).toHaveLength(32);
    expect(isValidLoginCodeFormat('K7M-4P2')).toBe(true);
    expect(isValidLoginCodeFormat('k7m 4p2')).toBe(true);
    expect(isValidLoginCodeFormat('K7M4P')).toBe(false);
    expect(isValidLoginCodeFormat('K7M4P22')).toBe(false);
    // Excludes ambiguous chars 0, O, 1, I (keeps 32 chars so crypto byte % 32 has zero bias)
    expect(isValidLoginCodeFormat('000000')).toBe(false);
    expect(isValidLoginCodeFormat('OOO222')).toBe(false);
    expect(isValidLoginCodeFormat('111222')).toBe(false);
    expect(isValidLoginCodeFormat('III222')).toBe(false);
    expect(isValidLoginCodeFormat('LLL222')).toBe(true);
  });

  it('checks token active state using unused + strict future expiry', () => {
    const nowIso = '2026-12-14T10:00:00.000Z';
    expect(
      isLoginTokenActive({ used_at: null, expires_at: '2026-12-14T10:05:00.000Z' }, nowIso)
    ).toBe(true);
    expect(
      isLoginTokenActive({ used_at: null, expires_at: '2026-12-14T10:00:00.000Z' }, nowIso)
    ).toBe(false);
    expect(
      isLoginTokenActive({ used_at: null, expires_at: '2026-12-14T09:59:59.000Z' }, nowIso)
    ).toBe(false);
    expect(
      isLoginTokenActive(
        { used_at: '2026-12-14T09:58:00.000Z', expires_at: '2026-12-14T10:05:00.000Z' },
        nowIso
      )
    ).toBe(false);
    expect(isLoginTokenActive(null, nowIso)).toBe(false);
  });

  it('builds absolute QR login URLs without double slashes', () => {
    expect(buildQrLoginUrl('https://chores.example.com/', 'abc_123')).toBe(
      'https://chores.example.com/login/qr/abc_123'
    );
    expect(buildQrLoginUrl('https://chores.example.com', 'tok/en')).toBe(
      'https://chores.example.com/login/qr/tok%2Fen'
    );
  });
});
