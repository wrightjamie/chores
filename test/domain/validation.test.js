import { describe, it, expect } from 'vitest';
import {
  isPositiveInt,
  isSqliteUniqueError,
  isValidHHMM,
  isValidHexColour,
  isValidIsoDate,
  sanitizeHexColour,
  USERNAME_REGEX,
} from '../../src/domain/validation.js';

describe('validation domain helpers', () => {
  it('validates and sanitizes strict 6-digit hex colours', () => {
    expect(isValidHexColour('#4f46e5')).toBe(true);
    expect(isValidHexColour(' #00FFAA ')).toBe(true);
    expect(isValidHexColour('#fff')).toBe(false);
    expect(isValidHexColour('red')).toBe(false);
    expect(isValidHexColour('#000000; } body { display: none }')).toBe(false);
    expect(isValidHexColour(null)).toBe(false);

    expect(sanitizeHexColour('#123456')).toBe('#123456');
    expect(sanitizeHexColour('#123456; color: red', '#abcdef')).toBe('#abcdef');
  });

  it('validates 24-hour HH:MM strings', () => {
    expect(isValidHHMM('00:00')).toBe(true);
    expect(isValidHHMM('08:30')).toBe(true);
    expect(isValidHHMM('23:59')).toBe(true);
    expect(isValidHHMM('24:00')).toBe(false);
    expect(isValidHHMM('8:30')).toBe(false);
    expect(isValidHHMM('12:60')).toBe(false);
    expect(isValidHHMM('')).toBe(false);
  });

  it('validates calendar-real YYYY-MM-DD ISO dates', () => {
    expect(isValidIsoDate('2026-12-22')).toBe(true);
    expect(isValidIsoDate('2024-02-29')).toBe(true);
    expect(isValidIsoDate('2026-02-29')).toBe(false);
    expect(isValidIsoDate('2026-02-31')).toBe(false);
    expect(isValidIsoDate('2026-13-01')).toBe(false);
    expect(isValidIsoDate('22-12-2026')).toBe(false);
    expect(isValidIsoDate('2026-12-22T00:00:00Z')).toBe(false);
  });

  it('validates usernames, positive ints, and SQLite unique errors', () => {
    expect(USERNAME_REGEX.test('dad_1.test-user')).toBe(true);
    expect(USERNAME_REGEX.test('Dad User')).toBe(false);
    expect(USERNAME_REGEX.test('a/b')).toBe(false);

    expect(isPositiveInt(1)).toBe(true);
    expect(isPositiveInt(0)).toBe(false);
    expect(isPositiveInt(-3)).toBe(false);
    expect(isPositiveInt(1.5)).toBe(false);
    expect(isPositiveInt('1')).toBe(false);

    expect(isSqliteUniqueError({ code: 'SQLITE_CONSTRAINT_UNIQUE' })).toBe(true);
    expect(isSqliteUniqueError(new Error('UNIQUE constraint failed: members.ha_key'))).toBe(true);
    expect(isSqliteUniqueError(new Error('other error'))).toBe(false);
  });
});
