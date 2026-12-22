import { IANAZone } from 'luxon';
import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  TZ: z
    .string()
    .min(1)
    .default('Europe/London')
    .refine((tz) => IANAZone.isValidZone(tz), 'TZ must be a valid IANA timezone'),
  PUBLIC_URL: z.string().url().default('http://localhost:3000'),
  TRUST_PROXY: z
    .union([z.boolean(), z.coerce.number(), z.string()])
    .transform((v) => v === true || v === 1 || v === '1' || v === 'true')
    .default(false),
  DATABASE_PATH: z.string().min(1).default('./data/chores.db'),
  SESSION_SECRET: z
    .string()
    .default('dev-insecure-session-secret-change-me-in-production-32bytes')
    .refine((val) => val.length >= 16, 'SESSION_SECRET must be at least 16 characters'),
  VAPID_PUBLIC_KEY: z.string().optional().default(''),
  VAPID_PRIVATE_KEY: z.string().optional().default(''),
  VAPID_SUBJECT: z.string().optional().default('mailto:admin@example.com'),
  HA_WEBHOOK_URL: z.string().optional().default(''),
  LOCK_RECONCILE_MINUTES: z.coerce.number().int().min(1).max(1440).default(5),
  BACKUP_KEEP_DAYS: z.coerce.number().int().min(1).max(365).default(14),
});

/**
 * Validate and normalize environment variables into an immutable app config.
 * @param {Record<string, string | undefined>} [env]
 */
export function loadConfig(env = process.env) {
  const parsed = envSchema.parse(env);

  if (parsed.NODE_ENV === 'production' && (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32)) {
    throw new Error('SESSION_SECRET must be set to at least 32 characters in production');
  }

  const publicUrl = parsed.PUBLIC_URL.replace(/\/+$/, '');
  const cookieSecure = publicUrl.startsWith('https://') || parsed.NODE_ENV === 'production';

  return Object.freeze({
    ...parsed,
    PUBLIC_URL: publicUrl,
    COOKIE_SECURE: cookieSecure,
    SESSION_COOKIE_NAME: cookieSecure ? '__Host-sid' : 'sid',
  });
}
