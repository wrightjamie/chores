import { parseTriggerDeadline } from '../../domain/triggers.js';
import { isSqliteUniqueError } from '../../domain/validation.js';
import { logEvent } from '../../services/events.js';
import { requireParent } from '../helpers.js';

function parseDeadlineFromBody(body) {
  const mode = String(body.deadline_mode || 'immediate');
  if (mode === 'minutes') {
    return parseTriggerDeadline({ mode: 'minutes', value: Number(body.deadline_minutes || 45) });
  }
  if (mode === 'time') {
    return parseTriggerDeadline({ mode: 'time', value: String(body.deadline_time || '20:00') });
  }
  return parseTriggerDeadline({ mode: 'immediate' });
}

export function registerAdminTriggersRoutes(app, { db, clock }) {
  app.get('/admin/triggers', { preHandler: requireParent }, async (request, reply) => {
    const triggers = db.prepare('SELECT * FROM triggers ORDER BY sort_order ASC, id ASC').all();
    const triggerChores = db
      .prepare('SELECT * FROM chores WHERE active = 1 ORDER BY sort_order ASC, id ASC')
      .all()
      .filter((c) => {
        try {
          return JSON.parse(c.schedule_json).type === 'trigger';
        } catch {
          return false;
        }
      });

    const itemsRows = db.prepare('SELECT * FROM trigger_items ORDER BY sort_order ASC').all();
    const itemsByTrigger = new Map();
    for (const r of itemsRows) {
      if (!itemsByTrigger.has(r.trigger_id)) itemsByTrigger.set(r.trigger_id, []);
      itemsByTrigger.get(r.trigger_id).push(r.chore_id);
    }

    return reply.view('admin/triggers.eta', {
      title: 'Manage Triggers',
      triggers: triggers.map((t) => ({
        ...t,
        deadline: JSON.parse(t.deadline_json),
        choreIds: itemsByTrigger.get(t.id) || [],
      })),
      triggerChores,
      errorMsg: request.query?.err ? String(request.query.err) : null,
    });
  });

  app.post(
    '/admin/triggers',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      const b = request.body || {};
      const slug = String(b.slug || '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, '-');
      const name = String(b.name || '').trim();
      if (!slug || !name) {
        return reply.redirect('/admin/triggers?err=Slug+and+name+are+required');
      }

      const existing = db.prepare('SELECT id FROM triggers WHERE slug = ?').get(slug);
      if (existing) {
        return reply.redirect('/admin/triggers?err=Trigger+slug+already+exists');
      }

      let deadline;
      try {
        deadline = parseDeadlineFromBody(b);
      } catch {
        return reply.redirect('/admin/triggers?err=Invalid+deadline+configuration');
      }

      const rawItems = Array.isArray(b.chore_ids) ? b.chore_ids : b.chore_ids ? [b.chore_ids] : [];
      try {
        const tx = db.transaction(() => {
          const info = db
            .prepare(
              `INSERT INTO triggers (
                 slug, name, icon, warning_minutes, warning_title, warning_body,
                 deadline_json, notify_parents, active, sort_order
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`
            )
            .run(
              slug,
              name,
              String(b.icon || '🔔').trim() || '🔔',
              Math.max(0, Number(b.warning_minutes || 0)),
              String(b.warning_title || '').trim(),
              String(b.warning_body || '').trim(),
              JSON.stringify(deadline),
              b.notify_parents ? 1 : 0,
              Number(b.sort_order || 0)
            );

          const triggerId = Number(info.lastInsertRowid);
          const insertItem = db.prepare(
            'INSERT OR IGNORE INTO trigger_items (trigger_id, chore_id, sort_order) VALUES (?, ?, ?)'
          );
          rawItems.map(Number).forEach((choreId, idx) => {
            if (choreId) insertItem.run(triggerId, choreId, idx);
          });

          logEvent(db, clock, {
            actor: request.member.username,
            type: 'trigger_created',
            data: { triggerId, slug },
          });
        });
        tx();
      } catch (err) {
        if (isSqliteUniqueError(err)) {
          return reply.redirect('/admin/triggers?err=Trigger+slug+already+exists');
        }
        throw err;
      }

      return reply.redirect('/admin/triggers');
    }
  );

  app.post(
    '/admin/triggers/:id',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      const id = Number(request.params.id);
      const existing = db.prepare('SELECT id FROM triggers WHERE id = ?').get(id);
      if (!existing) {
        return reply.redirect('/admin/triggers?err=Trigger+not+found');
      }

      const b = request.body || {};
      const name = String(b.name || '').trim();
      if (!name) {
        return reply.redirect('/admin/triggers?err=Trigger+name+is+required');
      }

      let deadline;
      try {
        deadline = parseDeadlineFromBody(b);
      } catch {
        return reply.redirect('/admin/triggers?err=Invalid+deadline+configuration');
      }

      const rawItems = Array.isArray(b.chore_ids) ? b.chore_ids : b.chore_ids ? [b.chore_ids] : [];
      const tx = db.transaction(() => {
        db.prepare(
          `UPDATE triggers SET
             name = ?, icon = ?, warning_minutes = ?, warning_title = ?, warning_body = ?,
             deadline_json = ?, notify_parents = ?, active = ?
           WHERE id = ?`
        ).run(
          name,
          String(b.icon || '🔔').trim() || '🔔',
          Math.max(0, Number(b.warning_minutes || 0)),
          String(b.warning_title || '').trim(),
          String(b.warning_body || '').trim(),
          JSON.stringify(deadline),
          b.notify_parents ? 1 : 0,
          b.active ? 1 : 0,
          id
        );

        db.prepare('DELETE FROM trigger_items WHERE trigger_id = ?').run(id);
        const insertItem = db.prepare(
          'INSERT OR IGNORE INTO trigger_items (trigger_id, chore_id, sort_order) VALUES (?, ?, ?)'
        );
        rawItems.map(Number).forEach((choreId, idx) => {
          if (choreId) insertItem.run(id, choreId, idx);
        });

        logEvent(db, clock, {
          actor: request.member.username,
          type: 'trigger_updated',
          data: { triggerId: id },
        });
      });
      tx();

      return reply.redirect('/admin/triggers');
    }
  );
}
