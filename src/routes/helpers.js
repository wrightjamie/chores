import { DateTime } from 'luxon';
import { parseAssignment } from '../domain/assignment.js';
import { computeMemberLockState } from '../domain/locks.js';
import { isDateInHoliday } from '../domain/holidays.js';
import { canUndoByMember } from '../domain/occurrences.js';
import {
  computeOccurrenceScore,
  formatBonusRate,
  resolveBonusPointsPerStar,
} from '../domain/ratings.js';
import { getWeekKey } from '../domain/weeks.js';
import { getAvailableBonusOffersForMember } from '../services/bonus.js';
import {
  getBonusPointsPerStar,
  getLateMultiplier,
  getMemberWeeklyScore,
} from '../services/ratings.js';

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
 * Create a preHandler that verifies Sec-Fetch-Site, Origin, or Referer matches Host on JSON fetch POSTs
 * (defense-in-depth alongside SameSite=Lax). Only trusts X-Forwarded-Host when TRUST_PROXY is true.
 * @param {{ TRUST_PROXY?: boolean }} [config]
 */
export function createVerifyOriginHost(config = {}) {
  const trustProxy = Boolean(config.TRUST_PROXY);
  return async function verifyOriginHostHandler(request, reply) {
    const secFetchSite = request.headers['sec-fetch-site'];
    if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
      return reply.code(403).send({ error: 'Cross-site request blocked' });
    }

    const rawForwarded = trustProxy ? request.headers['x-forwarded-host'] : null;
    const expectedHost = rawForwarded
      ? String(rawForwarded).split(',')[0].trim().toLowerCase()
      : String(request.headers.host || '')
          .trim()
          .toLowerCase();

    const origin = request.headers.origin;
    if (origin) {
      if (origin === 'null') {
        return reply.code(403).send({ error: 'Origin mismatch' });
      }
      try {
        const originHost = new URL(origin).host.toLowerCase();
        if (expectedHost && originHost !== expectedHost) {
          return reply.code(403).send({ error: 'Origin mismatch' });
        }
      } catch {
        return reply.code(403).send({ error: 'Invalid Origin' });
      }
      return;
    }

    const referer = request.headers.referer;
    if (referer) {
      try {
        const refererHost = new URL(referer).host.toLowerCase();
        if (expectedHost && refererHost !== expectedHost) {
          return reply.code(403).send({ error: 'Origin mismatch' });
        }
      } catch {
        return reply.code(403).send({ error: 'Invalid Referer' });
      }
    }
  };
}

/**
 * Default verifyOriginHost (does not trust X-Forwarded-Host).
 */
export const verifyOriginHost = createVerifyOriginHost({ TRUST_PROXY: false });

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
 * Build the complete member view summary (ring counts, overdue, dueToday, waiting, thisWeek,
 * doneToday, claimedBonus, availableBonusOffers, weeklyScore).
 */
export function buildMemberSummary(db, clock, member) {
  const nowDt = clock.now();
  const nowIso = clock.nowIso();
  const nowMillis = clock.nowMillis();
  const todayStartIso = nowDt.startOf('day').toUTC().toISO();
  const todayEndIso = nowDt.endOf('day').toUTC().toISO();
  const weekMondayStr = getWeekKey(nowDt, clock.tz);
  const weekEndIso = DateTime.fromISO(weekMondayStr, { zone: clock.tz })
    .endOf('week')
    .toUTC()
    .toISO();

  const lateMultiplier = getLateMultiplier(db);
  const bonusPointsPerStar = getBonusPointsPerStar(db);
  const weeklyScore = getMemberWeeklyScore(db, clock, member.id);
  const availableBonusOffers = getAvailableBonusOffersForMember(db, clock, member);

  const allOccs = db
    .prepare(
      `SELECT o.*, c.assignment_json, c.description AS chore_description,
              c.bonus_points_per_star AS chore_bonus_points_per_star
       FROM occurrences o
       JOIN chores c ON c.id = o.chore_id
       WHERE o.member_id = ?
         AND (o.status IN ('open', 'pending_approval') OR (o.status = 'done' AND o.done_at >= ?))
       ORDER BY o.due_at ASC, o.id ASC`
    )
    .all(member.id, todayStartIso);

  const override = db.prepare('SELECT * FROM overrides WHERE member_id = ?').get(member.id);
  const lockInfo = computeMemberLockState({ member, occurrences: allOccs, override, nowIso });

  const hasNextOccStmt = db.prepare(
    'SELECT 1 FROM occurrences WHERE chore_id = ? AND id > ? LIMIT 1'
  );

  const overdue = [];
  const dueToday = [];
  const waitingCheck = [];
  const thisWeek = [];
  const doneToday = [];
  const claimedBonus = [];

  for (const occ of allOccs) {
    const appeared = occ.appears_at <= nowIso;
    const isBonus = Number(occ.is_bonus) === 1;
    const isDueTodayOrEarlier = occ.due_at <= todayEndIso;
    const isInThisWeek = occ.due_at <= weekEndIso;

    if (isBonus && occ.status === 'open') {
      claimedBonus.push({
        ...occ,
        bonusRateText: formatBonusRate(resolveBonusPointsPerStar(occ, bonusPointsPerStar)),
        dueHuman: formatDueHuman(occ.due_at, clock.tz, nowDt),
      });
    } else if (occ.status === 'pending_approval' && appeared) {
      waitingCheck.push({
        ...occ,
        bonusRateText: isBonus
          ? formatBonusRate(resolveBonusPointsPerStar(occ, bonusPointsPerStar))
          : null,
        dueHuman: formatDueHuman(occ.due_at, clock.tz, nowDt),
        isOverdue: !isBonus && occ.due_at <= nowIso,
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
      let isAlternate = false;
      try {
        isAlternate = parseAssignment(occ.assignment_json).type === 'alternate';
      } catch {
        isAlternate = false;
      }
      const hasNextAlternateOccurrence =
        isAlternate && Number(occ.requires_approval) === 0
          ? Boolean(hasNextOccStmt.get(occ.chore_id, occ.id))
          : false;
      const canUndo = canUndoByMember(occ, nowMillis, {
        isAlternate,
        hasNextAlternateOccurrence,
      }).allowed;
      doneToday.push({
        ...occ,
        doneHuman: formatDueHuman(occ.done_at, clock.tz, nowDt),
        canUndo,
        score: computeOccurrenceScore(occ, lateMultiplier, bonusPointsPerStar),
        lateMultiplier,
      });
    }
  }

  // Ring counts for this week's required appeared/current chores (bonus chores excluded)
  const regularWaitingCount = waitingCheck.filter((o) => Number(o.is_bonus) !== 1).length;
  const regularDoneTodayCount = doneToday.filter((o) => Number(o.is_bonus) !== 1).length;
  const outstandingCount = overdue.length + dueToday.length + regularWaitingCount + thisWeek.length;
  const totalForRing = outstandingCount + regularDoneTodayCount;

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
    claimedBonus,
    availableBonusOffers,
    weeklyScore,
    lateMultiplier,
    bonusPointsPerStar,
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
