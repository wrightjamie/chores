import { describe, it, expect, afterEach } from 'vitest';
import { APP_VERSION } from '../../src/domain/version.js';
import { createApiToken } from '../../src/services/auth.js';
import { createTestContext } from './test_app_helper.js';

describe('/api/v1/* bearer token routes', () => {
  let ctx = null;

  afterEach(async () => {
    if (ctx?.app) await ctx.app.close();
    if (ctx?.db) ctx.db.close();
  });

  it('exposes /api/v1/status and allows firing & cancelling triggers with scoped tokens', async () => {
    ctx = await createTestContext();
    await ctx.app.chores.scheduler.tick();

    const readTok = createApiToken(ctx.db, ctx.clock, {
      name: 'HA Status',
      scopes: 'status:read',
    });
    const fireTok = createApiToken(ctx.db, ctx.clock, {
      name: 'HA Trigger',
      scopes: 'triggers:fire',
    });

    // Unauthorized without token
    const unauth = await ctx.app.inject({ method: 'GET', url: '/api/v1/status' });
    expect(unauth.statusCode).toBe(401);

    // Status with status:read token
    const statusRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/status',
      headers: { authorization: `Bearer ${readTok.rawToken}` },
    });
    expect(statusRes.statusCode).toBe(200);
    const body = statusRes.json();
    expect(body.version).toBe(APP_VERSION);
    expect(body.members).toHaveLength(2);
    expect(body.members.map((m) => m.ha_key)).toEqual(['son', 'daughter']);

    // Read-only token cannot fire trigger
    const forbiddenFire = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/triggers/dinner/fire',
      headers: { authorization: `Bearer ${readTok.rawToken}` },
    });
    expect(forbiddenFire.statusCode).toBe(401);

    // Fire trigger with triggers:fire token
    const fireRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/triggers/dinner/fire',
      headers: { authorization: `Bearer ${fireTok.rawToken}` },
      payload: { warning_minutes: 2, deadline: { mode: 'immediate' } },
    });
    expect(fireRes.statusCode).toBe(200);
    expect(fireRes.json().run.status).toBe('pending');

    // Cancel pending run
    const cancelRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/triggers/dinner/cancel',
      headers: { authorization: `Bearer ${fireTok.rawToken}` },
    });
    expect(cancelRes.statusCode).toBe(200);
    expect(cancelRes.json().ok).toBe(true);
  });
});
