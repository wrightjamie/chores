import { afterEach, describe, expect, it } from 'vitest';
import { createTestContext } from './test_app_helper.js';

describe('GET /admin/schedule integrated 10-week schedule page', () => {
  let ctx = null;

  afterEach(async () => {
    if (ctx?.app) await ctx.app.close();
    if (ctx?.db) ctx.db.close();
  });

  it('redirects unauthenticated requests and rejects children with 403', async () => {
    ctx = await createTestContext({ fixed: '2026-12-14T08:00:00' });

    const anonRes = await ctx.app.inject({ method: 'GET', url: '/admin/schedule' });
    expect(anonRes.statusCode).toBe(302);
    expect(anonRes.headers.location).toContain('/login');

    const { cookieHeader: sonCookie } = await ctx.loginAs('son');
    const childRes = await ctx.app.inject({
      method: 'GET',
      url: '/admin/schedule',
      headers: { cookie: sonCookie },
    });
    expect(childRes.statusCode).toBe(403);
  });

  it('renders 10 weeks / 70 days, highlights Schedule tab, shows member columns, respects rota swap and holidays', async () => {
    ctx = await createTestContext({ fixed: '2026-12-14T08:00:00' });
    const son = ctx.db.prepare("SELECT * FROM members WHERE username = 'son'").get();
    const daughter = ctx.db.prepare("SELECT * FROM members WHERE username = 'daughter'").get();
    const dad = ctx.db.prepare("SELECT * FROM members WHERE username = 'dad'").get();
    const mum = ctx.db.prepare("SELECT * FROM members WHERE username = 'mum'").get();
    const dishwasher = ctx.db
      .prepare("SELECT * FROM chores WHERE title = 'Empty & fill the dishwasher'")
      .get();
    const bin = ctx.db
      .prepare("SELECT * FROM chores WHERE title = 'Empty downstairs bathroom bin'")
      .get();
    const { cookieHeader: dadCookie } = await ctx.loginAs('dad');

    const extractDayRow = (html, dateStr) => {
      const m = new RegExp(`data-date="${dateStr}"[^>]*>([\\s\\S]*?)<\\/tr>`).exec(html);
      expect(m, `expected day row for ${dateStr}`).toBeTruthy();
      return m[1];
    };
    const extractCells = (rowHtml) =>
      [...rowHtml.matchAll(/<td class="schedule-cell">([\s\S]*?)<\/td>/g)].map((m) => m[1]);

    const res = await ctx.app.inject({
      method: 'GET',
      url: '/admin/schedule',
      headers: { cookie: dadCookie },
    });
    expect(res.statusCode).toBe(200);

    // Nav highlights Schedule tab and Home icon (not Settings cog)
    expect(res.body).toMatch(/href="\/admin\/schedule"[^>]*aria-current="page"/);
    expect(res.body).toMatch(/href="\/admin"\s+class="header-icon-btn is-active"/);
    expect(res.body).not.toMatch(/id="admin-settings-btn"[^>]*class="[^"]*is-active/);

    // 10 week rows and 70 day rows
    expect([...res.body.matchAll(/class="schedule-week-row"/g)]).toHaveLength(10);
    expect([...res.body.matchAll(/data-date="\d{4}-\d{2}-\d{2}"/g)]).toHaveLength(70);

    // Header columns include Son & Daughter, omit unassigned parents
    const theadMatch = /<thead>([\s\S]*?)<\/thead>/.exec(res.body);
    expect(theadMatch).toBeTruthy();
    expect(theadMatch[1]).toContain(son.display_name);
    expect(theadMatch[1]).toContain(daughter.display_name);
    expect(theadMatch[1]).not.toContain(dad.display_name);
    expect(theadMatch[1]).not.toContain(mum.display_name);

    // Dishwasher rotates weekly: Son in week 1 (2026-12-14), Daughter in week 2 (2026-12-21)
    const mon1Cells = extractCells(extractDayRow(res.body, '2026-12-14'));
    expect(mon1Cells[0]).toContain('Empty &amp; fill the dishwasher');
    expect(mon1Cells[0]).toContain(`/admin/chores/${dishwasher.id}/edit`);
    expect(mon1Cells[1]).not.toContain('Empty &amp; fill the dishwasher');

    const mon2Cells = extractCells(extractDayRow(res.body, '2026-12-21'));
    expect(mon2Cells[0]).not.toContain('Empty &amp; fill the dishwasher');
    expect(mon2Cells[1]).toContain('Empty &amp; fill the dishwasher');

    // Fortnightly bin appears on Thursday due days with "from Mon"
    const thu1Cells = extractCells(extractDayRow(res.body, '2026-12-17'));
    expect(thu1Cells[0]).toContain('Empty downstairs bathroom bin');
    expect(thu1Cells[0]).toContain('from Mon');
    expect(thu1Cells[0]).toContain(`/admin/chores/${bin.id}/edit`);
    expect(thu1Cells[1]).not.toContain('Empty downstairs bathroom bin');

    const thu3Cells = extractCells(extractDayRow(res.body, '2026-12-31'));
    expect(thu3Cells[0]).not.toContain('Empty downstairs bathroom bin');
    expect(thu3Cells[1]).toContain('Empty downstairs bathroom bin');
    expect(thu3Cells[1]).toContain('from Mon');

    // Excludes on-demand bonus & trigger chores
    expect(res.body).not.toContain('Hoover the stairs');
    expect(res.body).not.toContain('Lay the table for dinner');

    // rota_offset = 1 swaps weekly rotation columns immediately
    ctx.db.prepare("UPDATE settings SET value = '1' WHERE key = 'rota_offset'").run();
    const swappedRes = await ctx.app.inject({
      method: 'GET',
      url: '/admin/schedule',
      headers: { cookie: dadCookie },
    });
    const swappedMon1Cells = extractCells(extractDayRow(swappedRes.body, '2026-12-14'));
    expect(swappedMon1Cells[0]).not.toContain('Empty &amp; fill the dishwasher');
    expect(swappedMon1Cells[1]).toContain('Empty &amp; fill the dishwasher');
    ctx.db.prepare("UPDATE settings SET value = '0' WHERE key = 'rota_offset'").run();

    // Adding a Week 2 chore_pause displays holiday tag and pauses chores
    ctx.db
      .prepare(
        "INSERT INTO holidays (type, label, start_date, end_date) VALUES ('chore_pause', 'Christmas Break', '2026-12-21', '2026-12-27')"
      )
      .run();
    const holidayRes = await ctx.app.inject({
      method: 'GET',
      url: '/admin/schedule',
      headers: { cookie: dadCookie },
    });
    const mon2HolidayRow = extractDayRow(holidayRes.body, '2026-12-21');
    expect(mon2HolidayRow).toContain('Christmas Break');
    const mon2HolidayCells = extractCells(mon2HolidayRow);
    expect(mon2HolidayCells[0]).not.toContain('Empty &amp; fill the dishwasher');
    expect(mon2HolidayCells[1]).not.toContain('Empty &amp; fill the dishwasher');
  });
});
