import { DateTime } from 'luxon';
import { computeMemberLockState } from '../domain/locks.js';
import { isDateInHoliday } from '../domain/holidays.js';
import { getWeekKey } from '../domain/weeks.js';

/**
 * Require authenticated member; redirects to /login for HTML requests, 401 for JSON/API.
 */
export async function requireAuth(request, reply) {
  if (!request.member) {
    const wantsJson =
      request.url.startsWith('/api/') ||
      request.url.endsWith('.json') ||
      request.headers.accept?.includes('application/json');
    if (wantsJson) {
      return reply.code(401).send({ error: 'Authentication required' });
    }
    return reply.redirect(`/login?next=${encodeURIComponent(request.url)}`);
  }
}

/**
 * Require role === 'parent'. Returns 403 for non-parents.
 */
export async function requireParent(request, reply) {
  if (!request.member) {
    return requireAuth(request, reply);
  }
  if (request.member.role !== 'parent') {
    const wantsJson =
      request.url.startsWith('/api/') ||
      request.url.endsWith('.json') ||
      request.headers.accept?.includes('application/json');
    if (wantsJson) {
      return reply.code(403).send({ error: 'Parent role required' });
    }
    return reply.code(403).view('error.eta', {
      title: 'Access Denied',
      message: 'Only parents can access this page.',
      statusCode: 403,
    });
  }
}

/**
 * Verify Origin or Referer matches Host on JSON fetch POSTs (defense-in-depth alongside SameSite=Lax).
 */
export async function verifyOriginHost(request, reply) {
  const secFetchSite = request.headers['sec-fetch-site'];
  if (secFetchSite === 'cross-site') {
    return reply.code(403).send({ error: 'Cross-site request blocked' });
  }
  const host = request.headers['x-forwarded-host'] || request.headers.host;
  const origin = request.headers.origin;
  const referer = request.headers.referer;

  if (origin && host) {
    try {
      const originHost = new URL(origin).host;
      if (originHost !== host) {
        return reply.code(403).send({ error: 'Origin mismatch' });
      }
    } catch {
      return reply.code(403).send({ error: 'Invalid Origin' });
    }
  } else if (referer && host) {
    try {
      const refererHost = new URL(referer).host;
      if (refererHost !== host) {
        return reply.code(403).send({ error: 'Referer mismatch' });
      }
    } catch {
      return reply.code(403).send({ error: 'Invalid Referer' });
    }
  }
}

/**
 * Format an ISO timestamp in Europe/London for human display.
 */
export function formatDueHuman(isoStr, tz = 'Europe/London', nowDt = null) {
  if (!isoStr) return '';
  const dt = DateTime.fromISO(isoStr, { zone: tz });
  const timeStr =
    dt.minute === 0 ? dt.toFormat('ha').toLowerCase() : dt.toFormat('h:mma').toLowerCase();
  if (nowDt && dt.hasSame(nowDt, 'day')) {
    return `Today ${timeStr}`;
  }
  return `${dt.toFormat('ccc d LLL')} ${timeStr}`;
}

/**
 * Format a YYYY-MM-DD date string nicely (e.g. "Mon 21 Dec").
 */
export function formatDateHuman(dateStr, tz = 'Europe/London') {
  if (!dateStr) return '';
  return DateTime.fromISO(dateStr, { zone: tz }).toFormat('ccc d LLL');
}

/**
 * Build the complete member view summary (ring counts, overdue, dueToday, waiting, thisWeek, doneToday).
 */
export function buildMemberSummary(db, clock, member) {
  const nowDt = clock.now();
  const nowIso = clock.nowIso();
  const todayStartIso = nowDt.startOf('day').toUTC().toISO();
  const todayEndIso = nowDt.endOf('day').toUTC().toISO();
  const weekMondayStr = getWeekKey(nowDt, clock.tz);
  const weekEndIso = DateTime.fromISO(weekMondayStr, { zone: clock.tz })
    .endOf('week')
    .toUTC()
    .toISO();

  const allOccs = db
    .prepare(
      `SELECT o.*, c.assignment_json
       FROM occurrences o
       JOIN chores c ON c.id = o.chore_id
       WHERE o.member_id = ?
         AND (o.status IN ('open', 'pending_approval') OR (o.status = 'done' AND o.done_at >= ?))
       ORDER BY o.due_at ASC, o.id ASC`
    )
    .all(member.id, todayStartIso);

  const override = db.prepare('SELECT * FROM overrides WHERE member_id = ?').get(member.id);
  const lockInfo = computeMemberLockState({ member, occurrences: allOccs, override, nowIso });

  const overdue = [];
  const dueToday = [];
  const waitingCheck = [];
  const thisWeek = [];
  const doneToday = [];

  for (const occ of allOccs) {
    const appeared = occ.appears_at <= nowIso;
    const isDueTodayOrEarlier = occ.due_at <= todayEndIso;
    const isInThisWeek = occ.due_at <= weekEndIso;

    if (occ.status === 'pending_approval' && appeared) {
      waitingCheck.push({
        ...occ,
        dueHuman: formatDueHuman(occ.due_at, clock.tz, nowDt),
        isOverdue: occ.due_at <= nowIso,
      });
    } else if (occ.status === 'open' && appeared) {
      if (occ.due_at <= nowIso) {
        overdue.push({ ...occ, dueHuman: formatDueHuman(occ.due_at, clock.tz, nowDt) });
      } else if (isDueTodayOrEarlier) {
        dueToday.push({ ...occ, dueHuman: formatDueHuman(occ.due_at, clock.tz, nowDt) });
      } else if (isInThisWeek) {
        thisWeek.push({ ...occ, dueHuman: formatDueHuman(occ.due_at, clock.tz, nowDt) });
      }
    } else if (occ.status === 'done' && occ.done_at && occ.done_at >= todayStartIso) {
      const doneMs = Date.parse(occ.done_at);
      const canUndo =
        Number(occ.requires_approval) === 0 && clock.nowMillis() - doneMs <= 10 * 60 * 1000;
      doneToday.push({
        ...occ,
        doneHuman: formatDueHuman(occ.done_at, clock.tz, nowDt),
        canUndo,
      });
    }
  }

  // Ring counts for this week's appeared/current chores
  const outstandingCount = overdue.length + dueToday.length + waitingCheck.length + thisWeek.length;
  const totalForRing = outstandingCount + doneToday.length;

  const nextThisWeekDue = thisWeek.length > 0 ? thisWeek[0].dueHuman : null;

  return {
    lockInfo,
    outstandingCount,
    totalForRing,
    overdue,
    dueToday,
    waitingCheck,
    thisWeek,
    nextThisWeekDue,
    doneToday,
  };
}

/**
 * Find active holidays of each type for today.
 */
export function getActiveHolidaysSummary(db, clock) {
  const todayStr = clock.now().toISODate();
  const all = db.prepare('SELECT * FROM holidays ORDER BY start_date ASC, id ASC').all();
  const activeSchool =
    all.find((h) => h.type === 'school_holiday' && isDateInHoliday(todayStr, h)) || null;
  const activePause =
    all.find((h) => h.type === 'chore_pause' && isDateInHoliday(todayStr, h)) || null;
  return { todayStr, all, activeSchool, activePause };
}
