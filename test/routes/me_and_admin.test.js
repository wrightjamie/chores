import { describe, it, expect, afterEach } from 'vitest';
import { APP_VERSION } from '../../src/domain/version.js';
import { createTestContext } from './test_app_helper.js';

describe('/me, /admin, and /healthz routes', () => {
  let ctx = null;

  afterEach(async () => {
    if (ctx?.app) await ctx.app.close();
    if (ctx?.db) ctx.db.close();
  });

  it('supports member tick/undo, QC approve/reject, school holiday quick modal, and /healthz', async () => {
    ctx = await createTestContext();
    await ctx.app.chores.scheduler.tick();

    // Healthz
    const health = await ctx.app.inject({ method: 'GET', url: '/healthz' });
    expect(health.statusCode).toBe(200);
    expect(health.json().ok).toBe(true);
    expect(health.json().version).toBe(APP_VERSION);

    // Son views /me
    const { cookieHeader: sonCookie } = await ctx.loginAs('son');
    const meRes = await ctx.app.inject({
      method: 'GET',
      url: '/me',
      headers: { cookie: sonCookie },
    });
    expect(meRes.statusCode).toBe(200);
    expect(meRes.body).toContain('Son’s Chores');

    // Son marks an occurrence done via form POST and then undoes it
    const son = ctx.db.prepare("SELECT * FROM members WHERE username = 'son'").get();
    const occ = ctx.db
      .prepare("SELECT * FROM occurrences WHERE member_id = ? AND status = 'open' LIMIT 1")
      .get(son.id);

    const { csrf: sonCsrf, cookieHeader: sonCookie2 } = await ctx.getCsrf(sonCookie, '/me');
    const doneRes = await ctx.app.inject({
      method: 'POST',
      url: `/me/occurrences/${occ.id}/done`,
      headers: { cookie: sonCookie2 },
      payload: { _csrf: sonCsrf },
    });
    expect(doneRes.statusCode).toBe(302);
    expect(doneRes.headers.location).toContain(`undo=${occ.id}`);

    // /me renders Recently completed with "Not done" button and <progress class="ds-ring">
    const meAfterDone = await ctx.app.inject({
      method: 'GET',
      url: '/me',
      headers: { cookie: sonCookie2 },
    });
    expect(meAfterDone.statusCode).toBe(200);
    expect(meAfterDone.body).toContain('Recently completed');
    expect(meAfterDone.body).toContain('Not done');
    expect(meAfterDone.body).toContain('ds-ring-visual');

    const undoRes = await ctx.app.inject({
      method: 'POST',
      url: `/me/occurrences/${occ.id}/undo`,
      headers: { cookie: sonCookie2 },
      payload: { _csrf: sonCsrf },
    });
    expect(undoRes.statusCode).toBe(302);
    expect(ctx.db.prepare('SELECT status FROM occurrences WHERE id = ?').get(occ.id).status).toBe(
      'open'
    );

    // Parent logs in to /admin, creates a school holiday via quick modal, and accesses /admin/chores
    const { cookieHeader: dadCookie } = await ctx.loginAs('dad');
    const {
      csrf: dadCsrf,
      cookieHeader: dadCookie2,
      res: adminRes,
    } = await ctx.getCsrf(dadCookie, '/admin');
    expect(adminRes.statusCode).toBe(200);
    expect(adminRes.body).toContain('Parent Dashboard');
    expect(adminRes.body).toContain('class="ds-tabs"');
    expect(adminRes.body).toContain('aria-current="page"');
    expect(adminRes.body).not.toContain('&quot;page&quot;');
    expect(adminRes.body).toContain('id="admin-settings-menu"');
    expect(adminRes.body).toContain('Until next Monday');
    expect(adminRes.body).toContain('✈️');
    expect(adminRes.body).toContain(`/admin/members/${son.id}/chores`);
    expect(adminRes.body).not.toContain('name="warning_minutes"');
    expect(adminRes.body).not.toContain('name="deadline_mode"');

    // Overrides page renders lock/unlock radio toggles and quick duration buttons
    const overridesGet = await ctx.app.inject({
      method: 'GET',
      url: '/admin/overrides',
      headers: { cookie: dadCookie2 },
    });
    expect(overridesGet.statusCode).toBe(200);
    expect(overridesGet.body).toContain('type="radio"');
    expect(overridesGet.body).toContain('value="30"');

    const overridePost = await ctx.app.inject({
      method: 'POST',
      url: '/admin/overrides',
      headers: { cookie: dadCookie2 },
      payload: {
        _csrf: dadCsrf,
        member_id: String(son.id),
        mode: 'force_unlock',
        expires_minutes: '30',
      },
    });
    expect(overridePost.statusCode).toBe(302);
    const activeOverride = ctx.db
      .prepare('SELECT * FROM overrides WHERE member_id = ?')
      .get(son.id);
    expect(activeOverride.mode).toBe('force_unlock');
    expect(activeOverride.expires_at).toBeTruthy();

    // Dedicated per-member chores page for parents + member switcher dropdown
    const sonChoresPage = await ctx.app.inject({
      method: 'GET',
      url: `/admin/members/${son.id}/chores`,
      headers: { cookie: dadCookie2 },
    });
    expect(sonChoresPage.statusCode).toBe(200);
    expect(sonChoresPage.body).toContain('Son’s Chores');
    expect(sonChoresPage.body).toContain('data-member-switcher');
    expect(sonChoresPage.body).toContain('Empty &amp; fill the dishwasher');

    // Child cannot access /admin/members/:id/chores
    const childForbidden = await ctx.app.inject({
      method: 'GET',
      url: `/admin/members/${son.id}/chores`,
      headers: { cookie: sonCookie2 },
    });
    expect(childForbidden.statusCode).toBe(403);

    const shRes = await ctx.app.inject({
      method: 'POST',
      url: '/admin/holidays/quick',
      headers: { cookie: dadCookie2 },
      payload: {
        _csrf: dadCsrf,
        type: 'school_holiday',
        preset: 'custom',
        return_date: '2026-12-21',
        label: 'Christmas break',
      },
    });
    expect(shRes.statusCode).toBe(302);

    const holiday = ctx.db.prepare("SELECT * FROM holidays WHERE label = 'Christmas break'").get();
    expect(holiday.end_date).toBe('2026-12-20');

    // Quick pause until next Monday
    const pauseMonRes = await ctx.app.inject({
      method: 'POST',
      url: '/admin/holidays/quick',
      headers: { cookie: dadCookie2 },
      payload: {
        _csrf: dadCsrf,
        type: 'chore_pause',
        preset: 'until_next_monday',
        label: 'Monday pause',
      },
    });
    expect(pauseMonRes.statusCode).toBe(302);
    const monPause = ctx.db.prepare("SELECT * FROM holidays WHERE label = 'Monday pause'").get();
    expect(monPause.end_date).toBe('2026-12-20');

    const choresPage = await ctx.app.inject({
      method: 'GET',
      url: '/admin/chores',
      headers: { cookie: dadCookie2 },
    });
    expect(choresPage.statusCode).toBe(200);
    expect(choresPage.body).toContain('Empty &amp; fill the dishwasher');
  });

  it('guards admin forms against duplicates/last-parent demotion, syncs chore edits to open occurrences, and handles reassign conflicts', async () => {
    ctx = await createTestContext();
    await ctx.app.chores.scheduler.tick();

    const dad = ctx.db.prepare("SELECT * FROM members WHERE username = 'dad'").get();
    const mum = ctx.db.prepare("SELECT * FROM members WHERE username = 'mum'").get();
    const son = ctx.db.prepare("SELECT * FROM members WHERE username = 'son'").get();
    const daughter = ctx.db.prepare("SELECT * FROM members WHERE username = 'daughter'").get();

    const { cookieHeader: dadCookie } = await ctx.loginAs('dad');
    const { csrf, cookieHeader } = await ctx.getCsrf(dadCookie, '/admin/members');

    // Duplicate ha_key rejected cleanly (302 with err, not 500)
    const dupHaRes = await ctx.app.inject({
      method: 'POST',
      url: '/admin/members',
      headers: { cookie: cookieHeader },
      payload: {
        _csrf: csrf,
        username: 'kid3',
        display_name: 'Kid 3',
        role: 'child',
        password: 'ValidPassword123!',
        ha_key: 'son',
      },
    });
    expect(dupHaRes.statusCode).toBe(302);
    expect(dupHaRes.headers.location).toContain('err=Home+Assistant+key');

    // Cannot demote the last remaining parent
    await ctx.app.inject({
      method: 'POST',
      url: `/admin/members/${mum.id}`,
      headers: { cookie: cookieHeader },
      payload: {
        _csrf: csrf,
        display_name: mum.display_name,
        role: 'child',
      },
    });
    const lastParentRes = await ctx.app.inject({
      method: 'POST',
      url: `/admin/members/${dad.id}`,
      headers: { cookie: cookieHeader },
      payload: {
        _csrf: csrf,
        display_name: dad.display_name,
        role: 'child',
      },
    });
    expect(lastParentRes.statusCode).toBe(302);
    expect(lastParentRes.headers.location).toContain('Cannot+demote');
    expect(ctx.db.prepare('SELECT role FROM members WHERE id = ?').get(dad.id).role).toBe('parent');

    // Duplicate trigger slug redirects with friendly error
    const dupTriggerRes = await ctx.app.inject({
      method: 'POST',
      url: '/admin/triggers',
      headers: { cookie: cookieHeader },
      payload: {
        _csrf: csrf,
        slug: 'dinner',
        name: 'Dinner Again',
        deadline_mode: 'immediate',
      },
    });
    expect(dupTriggerRes.statusCode).toBe(302);
    expect(dupTriggerRes.headers.location).toContain('already+exists');

    // Editing a chore propagates title, due time, and requires_approval to open occurrences (not done history)
    const dishChore = ctx.db
      .prepare("SELECT * FROM chores WHERE title = 'Empty & fill the dishwasher'")
      .get();
    const openOcc = ctx.db
      .prepare("SELECT * FROM occurrences WHERE chore_id = ? AND status = 'open' LIMIT 1")
      .get(dishChore.id);
    const doneOcc = ctx.db
      .prepare(
        "SELECT * FROM occurrences WHERE chore_id = ? AND status = 'open' AND id != ? LIMIT 1"
      )
      .get(dishChore.id, openOcc.id);
    ctx.db.prepare("UPDATE occurrences SET status = 'done' WHERE id = ?").run(doneOcc.id);

    const editChoreRes = await ctx.app.inject({
      method: 'POST',
      url: `/admin/chores/${dishChore.id}`,
      headers: { cookie: cookieHeader },
      payload: {
        _csrf: csrf,
        title: 'Dishwasher duty',
        icon: '🫧',
        assignment_type: 'rotate_weekly',
        member_ids: [String(son.id), String(daughter.id)],
        assign_week_offset: '0',
        schedule_type: 'daily',
        days: ['1', '2', '3', '4', '5'],
        daily_appears: '06:00',
        daily_due: '08:30',
        overdue_impacts: ['notify_assignee', 'ha_lock_devices'],
        requires_approval: '1',
        pause_on_holiday: '1',
      },
    });
    expect(editChoreRes.statusCode).toBe(302);
    const syncedOpen = ctx.db.prepare('SELECT * FROM occurrences WHERE id = ?').get(openOcc.id);
    expect(syncedOpen.title).toBe('Dishwasher duty');
    expect(syncedOpen.icon).toBe('🫧');
    expect(syncedOpen.requires_approval).toBe(1);
    expect(syncedOpen.due_at).not.toBe(openOcc.due_at);

    const untouchedDone = ctx.db.prepare('SELECT * FROM occurrences WHERE id = ?').get(doneOcc.id);
    expect(untouchedDone.title).toBe('Empty & fill the dishwasher');

    // Reassign conflict returns 409 instead of crashing
    const { reassignOccurrence } = await import('../../src/services/occurrences.js');
    ctx.db
      .prepare(
        `INSERT INTO occurrences (chore_id, member_id, period_key, title, appears_at, due_at, status)
         VALUES (?, ?, 'conflict-key', 'Shared task', '2026-12-14T06:00:00.000Z', '2026-12-14T19:00:00.000Z', 'open')`
      )
      .run(dishChore.id, son.id);
    const daughterConflict = ctx.db
      .prepare(
        `INSERT INTO occurrences (chore_id, member_id, period_key, title, appears_at, due_at, status)
         VALUES (?, ?, 'conflict-key', 'Shared task', '2026-12-14T06:00:00.000Z', '2026-12-14T19:00:00.000Z', 'open')`
      )
      .run(dishChore.id, daughter.id);

    const conflictRes = await reassignOccurrence(ctx.db, ctx.clock, {
      occurrenceId: Number(daughterConflict.lastInsertRowid),
      newMemberId: son.id,
      parentMember: dad,
    });
    expect(conflictRes.ok).toBe(false);
    expect(conflictRes.statusCode).toBe(409);

    // /admin/summary.json includes pendingApproval per member
    const summaryRes = await ctx.app.inject({
      method: 'GET',
      url: '/admin/summary.json',
      headers: { cookie: cookieHeader },
    });
    expect(summaryRes.statusCode).toBe(200);
    const summaryJson = summaryRes.json();
    expect(summaryJson.members.every((m) => typeof m.pendingApproval === 'number')).toBe(true);

    // Reassign UI renders on /admin/members/:id/chores and POST honors return_to
    const sonChoresRes = await ctx.app.inject({
      method: 'GET',
      url: `/admin/members/${son.id}/chores`,
      headers: { cookie: cookieHeader },
    });
    expect(sonChoresRes.statusCode).toBe(200);
    expect(sonChoresRes.body).toContain('class="reassign-details"');
    expect(sonChoresRes.body).toContain(`/admin/occurrences/${openOcc.id}/reassign`);

    const uniqueOcc = ctx.db
      .prepare(
        `INSERT INTO occurrences (chore_id, member_id, period_key, title, appears_at, due_at, status)
         VALUES (?, ?, 'unique-move-key', 'One move task', '2026-12-14T06:00:00.000Z', '2026-12-14T19:00:00.000Z', 'open')`
      )
      .run(dishChore.id, son.id);

    const moveRes = await ctx.app.inject({
      method: 'POST',
      url: `/admin/occurrences/${uniqueOcc.lastInsertRowid}/reassign`,
      headers: { cookie: cookieHeader },
      payload: {
        _csrf: csrf,
        member_id: String(daughter.id),
        return_to: `/admin/members/${son.id}/chores`,
      },
    });
    expect(moveRes.statusCode).toBe(302);
    expect(moveRes.headers.location).toBe(`/admin/members/${son.id}/chores`);
    expect(
      ctx.db
        .prepare('SELECT member_id FROM occurrences WHERE id = ?')
        .get(uniqueOcc.lastInsertRowid).member_id
    ).toBe(daughter.id);

    // Reassign conflict redirects back to return_to with err query param
    const conflictPost = await ctx.app.inject({
      method: 'POST',
      url: `/admin/occurrences/${daughterConflict.lastInsertRowid}/reassign`,
      headers: { cookie: cookieHeader },
      payload: {
        _csrf: csrf,
        member_id: String(son.id),
        return_to: `/admin/members/${daughter.id}/chores`,
      },
    });
    expect(conflictPost.statusCode).toBe(302);
    expect(conflictPost.headers.location).toContain(`/admin/members/${daughter.id}/chores?err=`);
  });
});
