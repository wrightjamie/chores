import { createApiToken, revokeApiToken } from '../../services/auth.js';
import { logEvent } from '../../services/events.js';
import { formatDueHuman, requireParent } from '../helpers.js';

export function registerAdminTokensRoutes(app, { db, clock }) {
  app.get('/admin/tokens', { preHandler: requireParent }, async (_request, reply) => {
    const tokens = db
      .prepare('SELECT id, name, scopes, created_at, last_used_at FROM api_tokens ORDER BY id DESC')
      .all()
      .map((t) => ({
        ...t,
        createdHuman: formatDueHuman(t.created_at, clock.tz),
        lastUsedHuman: t.last_used_at ? formatDueHuman(t.last_used_at, clock.tz) : 'Never',
      }));

    return reply.view('admin/tokens.eta', {
      title: 'API Tokens',
      tokens,
      newToken: null,
    });
  });

  app.post(
    '/admin/tokens',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      const b = request.body || {};
      const name = String(b.name || 'Home Assistant').trim();
      const rawScopes = Array.isArray(b.scopes) ? b.scopes : b.scopes ? [b.scopes] : [];
      const scopes = rawScopes.filter(Boolean).join(',') || 'status:read,triggers:fire';

      const created = createApiToken(db, clock, { name, scopes });
      logEvent(db, clock, {
        actor: request.member.username,
        type: 'api_token_created',
        data: { name, scopes },
      });

      const tokens = db
        .prepare(
          'SELECT id, name, scopes, created_at, last_used_at FROM api_tokens ORDER BY id DESC'
        )
        .all()
        .map((t) => ({
          ...t,
          createdHuman: formatDueHuman(t.created_at, clock.tz),
          lastUsedHuman: t.last_used_at ? formatDueHuman(t.last_used_at, clock.tz) : 'Never',
        }));

      return reply.view('admin/tokens.eta', {
        title: 'API Tokens',
        tokens,
        newToken: created.rawToken,
      });
    }
  );

  app.post(
    '/admin/tokens/:id/revoke',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      const id = Number(request.params.id);
      revokeApiToken(db, id);
      logEvent(db, clock, {
        actor: request.member.username,
        type: 'api_token_revoked',
        data: { id },
      });
      return reply.redirect('/admin/tokens');
    }
  );
}
