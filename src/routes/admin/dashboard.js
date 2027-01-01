import { getSetting } from '../../db/index.js';
import { formatExpiryDuration, resolveBonusExpiryMinutes } from '../../domain/bonus.js';
import {
  computeEndDateUntilNextMonday,
  computeHolidayEndDateFromReturnDate,
  computeReturnDateFromEndDate,
} from '../../domain/holidays.js';
import { computeMemberLockState } from '../../domain/locks.js';
import {
  formatBonusRate,
  formatScore,
  isOccurrenceCompletedLate,
  resolveBonusPointsPerStar,
} from '../../domain/ratings.js';
import { isValidIsoDate } from '../../domain/validation.js';
import {
  cancelBonusOffer,
  getActiveBonusOffersForAdmin,
  getDefaultBonusExpiryMinutes,
  openBonusOffer,
  unclaimBonusOffer,
} from '../../services/bonus.js';
import { logEvent } from '../../services/events.js';
import { loadLockStateInputs } from '../../services/homeassistant.js';
import {
  approveOccurrence,
  cancelPendingTriggerRun,
  completeOccurrence,
  endLiveTriggerRun,
  excuseOccurrence,
  fireTrigger,
  reassignOccurrence,
  rejectOccurrence,
  swapWeeklyRota,
} from '../../services/occurrences.js';
import {
  getBonusPointsPerStar,
  getLateMultiplier,
  getMembersWeeklyScores,
  getUnratedCompletedOccurrences,
  rateOccurrence,
} from '../../services/ratings.js';
import {
  formatDateHuman,
  formatDueHuman,
  getActiveHolidaysSummary,
  requireParent,
} from '../helpers.js';

function safeReturnTo(raw, fallback = '/admin') {
  const val = String(raw || '').trim();
  return val.startsWith('/') && !val.startsWith('//') ? val : fallback;
}

function formatTriggerSummary(t) {
  const warnPart = t.warning_minutes > 0 ? `${t.warning_minutes} min warning` : 'No warning';
  let deadlinePart = 'Immediate';
  try {
    const d = JSON.parse(t.deadline_json);
    if (d.mode === 'minutes') deadlinePart = `+${d.value} min`;
    else if (d.mode === 'time') deadlinePart = `Due ${d.value}`;
  } catch {
    // keep default
  }
  return `${warnPart} · ${deadlinePart}`;
}

function buildAdminDashboardData(db, clock) {
  const nowDt = clock.now();
  const nowIso = clock.nowIso();

  const members = db
    .prepare('SELECT * FROM members ORDER BY role ASC, sort_order ASC, id ASC')
    .all();
  const memberIds = members.map((m) => m.id);
  const { occurrencesByMember, overridesByMember } = loadLockStateInputs(db, memberIds);
  const lockRows = db.prepare('SELECT * FROM lock_state').all();
  const lockStateMap = new Map(lockRows.map((r) => [r.member_id, r]));
  const lateMultiplier = getLateMultiplier(db);
  const bonusPointsPerStar = getBonusPointsPerStar(db);
  const weeklyScoresByMember = getMembersWeeklyScores(db, clock, memberIds);

  const memberCards = members.map((m) => {
    const occs = occurrencesByMember.get(m.id) || [];
    const override = overridesByMember.get(m.id) || null;
    const computed = computeMemberLockState({ member: m, occurrences: occs, override, nowIso });
    const ls = lockStateMap.get(m.id);
    const isLockedOut = Boolean(m.locked_until && m.locked_until > nowIso);
    const weeklyScore = weeklyScoresByMember.get(m.id) || {
      finalScore: null,
      baseAverage: null,
      bonusBoost: 0,
      overdueZeroCount: 0,
      unratedCount: 0,
      meterValue: 0,
    };
    return {
      ...m,
      computed,
      weeklyScore,
      weeklyScoreText: formatScore(weeklyScore.finalScore),
      lastSentAt: ls?.last_sent_at ? formatDueHuman(ls.last_sent_at, clock.tz, nowDt) : null,
      lastResult: ls?.last_result || null,
      override:
        override && (!override.expires_at || override.expires_at > nowIso) ? override : null,
      isLockedOut,
      lockedUntilHuman: isLockedOut ? formatDueHuman(m.locked_until, clock.tz, nowDt) : null,
    };
  });

  const qcQueue = db
    .prepare(
      `SELECT o.*, m.display_name AS member_name, m.avatar_emoji AS member_emoji,
              c.description AS chore_description,
              c.bonus_points_per_star AS chore_bonus_points_per_star
       FROM occurrences o
       JOIN members m ON m.id = o.member_id
       LEFT JOIN chores c ON c.id = o.chore_id
       WHERE o.status = 'pending_approval'
       ORDER BY o.submitted_at ASC, o.id ASC`
    )
    .all()
    .map((o) => ({
      ...o,
      isLate: isOccurrenceCompletedLate(o),
      bonusRateText:
        Number(o.is_bonus) === 1
          ? formatBonusRate(resolveBonusPointsPerStar(o, bonusPointsPerStar))
          : null,
      submittedHuman: formatDueHuman(o.submitted_at, clock.tz, nowDt),
      dueHuman: formatDueHuman(o.due_at, clock.tz, nowDt),
    }));

  const unratedQueue = getUnratedCompletedOccurrences(db, clock);

  const globalBonusExpiryMinutes = getDefaultBonusExpiryMinutes(db);
  const globalBonusExpiryLabel = formatExpiryDuration(globalBonusExpiryMinutes);

  const bonusChores = db
    .prepare(
      'SELECT * FROM chores WHERE active = 1 AND is_bonus = 1 ORDER BY sort_order ASC, id ASC'
    )
    .all()
    .map((c) => {
      const effectiveExpiryMinutes = resolveBonusExpiryMinutes(c, globalBonusExpiryMinutes);
      return {
        ...c,
        bonusRateText: formatBonusRate(resolveBonusPointsPerStar(c, bonusPointsPerStar)),
        effectiveExpiryMinutes,
        expiryLabel: formatExpiryDuration(effectiveExpiryMinutes),
      };
    });
  const activeBonusOffers = getActiveBonusOffersForAdmin(db, clock);

  const triggers = db
    .prepare('SELECT * FROM triggers WHERE active = 1 ORDER BY sort_order ASC, id ASC')
    .all()
    .map((t) => ({ ...t, summaryText: formatTriggerSummary(t) }));
  const activeRuns = db
    .prepare(
      `SELECT tr.*, t.slug, t.name, t.icon
       FROM trigger_runs tr
       JOIN triggers t ON t.id = tr.trigger_id
       WHERE tr.status IN ('pending', 'live')
       ORDER BY tr.id DESC`
    )
    .all()
    .map((r) => ({
      ...r,
      liveAtHuman: formatDueHuman(r.live_at, clock.tz, nowDt),
      secondsRemaining: Math.max(0, Math.round((Date.parse(r.live_at) - clock.nowMillis()) / 1000)),
    }));

  const { todayStr, activeSchool, activePause } = getActiveHolidaysSummary(db, clock);
  const oneWeekEndStr = nowDt.plus({ days: 6 }).toISODate();
  const nextMondayEndStr = computeEndDateUntilNextMonday(nowDt, clock.tz);
  const schoolReturnHuman = activeSchool?.end_date
    ? formatDateHuman(computeReturnDateFromEndDate(activeSchool.end_date), clock.tz)
    : null;
  const pauseReturnHuman = activePause?.end_date
    ? formatDateHuman(computeReturnDateFromEndDate(activePause.end_date), clock.tz)
    : null;

  const rotaOffset = Number(getSetting(db, 'rota_offset', '0')) || 0;

  return {
    memberCards,
    qcQueue,
    unratedQueue,
    bonusChores,
    activeBonusOffers,
    globalBonusExpiryMinutes,
    globalBonusExpiryLabel,
    lateMultiplier,
    triggers,
    activeRuns,
    todayStr,
    oneWeekEndStr,
    nextMondayEndStr,
    activeSchool,
    schoolReturnHuman,
    activePause,
    pauseReturnHuman,
    rotaOffset,
  };
}

export function registerAdminDashboardRoutes(
  app,
  { db, clock, pushService, lockSyncFn, scheduler }
) {
  app.get('/admin', { preHandler: requireParent }, async (request, reply) => {
    const data = buildAdminDashboardData(db, clock);
    return reply.view('admin/dashboard.eta', {
      title: 'Parent Dashboard',
      ...data,
      flashMsg: request.query?.msg ? String(request.query.msg) : null,
      errorMsg: request.query?.err ? String(request.query.err) : null,
    });
  });

  app.get('/admin/summary.json', { preHandler: requireParent }, async (_request, reply) => {
    const data = buildAdminDashboardData(db, clock);
    return reply.send({
      qcCount: data.qcQueue.length,
      unratedCount: data.unratedQueue.length,
      activeBonusOffersSig: data.activeBonusOffers
        .map((o) => `${o.id}:${o.status}:${o.claimed_by || ''}`)
        .join(','),
      activeRuns: data.activeRuns.map((r) => ({
        id: r.id,
        slug: r.slug,
        status: r.status,
        secondsRemaining: r.secondsRemaining,
      })),
      members: data.memberCards.map((m) => ({
        id: m.id,
        locked: m.computed.locked,
        outstanding: m.computed.outstanding,
        overdue: m.computed.overdue,
        pendingApproval: m.computed.pending_approval,
        weeklyScore: m.weeklyScore.finalScore,
        weeklyScoreText: m.weeklyScoreText,
        lastResult: m.lastResult,
      })),
    });
  });

  // QC & Occurrence parent actions
  app.post(
    '/admin/occurrences/:id/approve',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      const rawRating = request.body?.rating;
      const rating =
        rawRating !== undefined && rawRating !== null && String(rawRating).trim() !== ''
          ? Number(rawRating)
          : null;
      const res = await approveOccurrence(db, clock, {
        occurrenceId: Number(request.params.id),
        parentMember: request.member,
        rating,
        pushService,
        lockSyncFn,
      });
      if (!res.ok) {
        return reply.redirect(
          `${safeReturnTo(request.body?.return_to)}${safeReturnTo(request.body?.return_to).includes('?') ? '&' : '?'}err=${encodeURIComponent(res.error)}`
        );
      }
      return reply.redirect(safeReturnTo(request.body?.return_to));
    }
  );

  app.post(
    '/admin/occurrences/:id/rate',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      const back = safeReturnTo(request.body?.return_to);
      const res = rateOccurrence(db, clock, {
        occurrenceId: Number(request.params.id),
        parentMember: request.member,
        rating: request.body?.rating,
      });
      if (!res.ok) {
        const sep = back.includes('?') ? '&' : '?';
        return reply.redirect(`${back}${sep}err=${encodeURIComponent(res.error)}`);
      }
      return reply.redirect(back);
    }
  );

  app.post(
    '/admin/occurrences/:id/reject',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      await rejectOccurrence(db, clock, {
        occurrenceId: Number(request.params.id),
        parentMember: request.member,
        reason: request.body?.reason || null,
        pushService,
        lockSyncFn,
      });
      return reply.redirect(safeReturnTo(request.body?.return_to));
    }
  );

  app.post(
    '/admin/occurrences/:id/done',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      await completeOccurrence(db, clock, {
        occurrenceId: Number(request.params.id),
        actorMember: request.member,
        via: 'app',
        pushService,
        lockSyncFn,
      });
      return reply.redirect(safeReturnTo(request.body?.return_to));
    }
  );

  app.post(
    '/admin/occurrences/:id/excuse',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      await excuseOccurrence(db, clock, {
        occurrenceId: Number(request.params.id),
        parentMember: request.member,
        lockSyncFn,
      });
      return reply.redirect(safeReturnTo(request.body?.return_to));
    }
  );

  app.post(
    '/admin/occurrences/:id/reassign',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      const newMemberId = Number(request.body?.member_id);
      if (newMemberId) {
        await reassignOccurrence(db, clock, {
          occurrenceId: Number(request.params.id),
          newMemberId,
          parentMember: request.member,
          lockSyncFn,
        });
      }
      return reply.redirect('/admin');
    }
  );

  // Bonus offers (parent-opened on-demand chores)
  app.post(
    '/admin/bonus/:choreId/open',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      const back = safeReturnTo(request.body?.return_to, '/admin');
      const sep = back.includes('?') ? '&' : '?';
      const rawExpiry = request.body?.expiry_minutes;
      const expiryMinutes =
        rawExpiry !== undefined && rawExpiry !== null && String(rawExpiry).trim() !== ''
          ? String(rawExpiry).trim()
          : null;
      const res = await openBonusOffer(db, clock, {
        choreId: Number(request.params.choreId),
        openedBy: request.member.username,
        expiryMinutes,
        pushService,
      });
      if (!res.ok) {
        return reply.redirect(`${back}${sep}err=${encodeURIComponent(res.error)}`);
      }
      const heldOnly =
        res.notificationResult &&
        res.notificationResult.sentMembers === 0 &&
        res.notificationResult.heldMembers > 0;
      const msg = heldOnly ? 'bonus_opened_held' : 'bonus_opened';
      return reply.redirect(`${back}${sep}msg=${msg}`);
    }
  );

  app.post(
    '/admin/bonus-offers/:id/unclaim',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      const res = unclaimBonusOffer(db, clock, {
        offerId: Number(request.params.id),
        actorMember: request.member,
      });
      if (!res.ok) {
        return reply.redirect(`/admin?err=${encodeURIComponent(res.error)}`);
      }
      return reply.redirect('/admin');
    }
  );

  app.post(
    '/admin/bonus-offers/:id/cancel',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      const res = cancelBonusOffer(db, clock, {
        offerId: Number(request.params.id),
        parentMember: request.member,
      });
      if (!res.ok) {
        return reply.redirect(`/admin?err=${encodeURIComponent(res.error)}`);
      }
      return reply.redirect('/admin');
    }
  );

  // Fire trigger from dashboard
  app.post(
    '/admin/triggers/:slug/fire',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      const warningOverride =
        request.body?.warning_minutes !== undefined && request.body.warning_minutes !== ''
          ? Number(request.body.warning_minutes)
          : null;
      const deadlineMode = request.body?.deadline_mode;
      let deadlineOverride = null;
      if (deadlineMode === 'immediate') {
        deadlineOverride = { mode: 'immediate' };
      } else if (deadlineMode === 'minutes' && request.body?.deadline_minutes) {
        deadlineOverride = { mode: 'minutes', value: Number(request.body.deadline_minutes) };
      } else if (deadlineMode === 'time' && request.body?.deadline_time) {
        deadlineOverride = { mode: 'time', value: String(request.body.deadline_time) };
      }

      try {
        await fireTrigger(db, clock, {
          slug: request.params.slug,
          firedBy: request.member.username,
          warningMinutesOverride: warningOverride,
          deadlineOverride,
          pushService,
          lockSyncFn,
        });
      } catch {
        return reply.redirect('/admin?err=Invalid+trigger+options');
      }
      return reply.redirect('/admin');
    }
  );

  app.post(
    '/admin/trigger-runs/:id/cancel',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      cancelPendingTriggerRun(db, clock, {
        runId: Number(request.params.id),
        actor: request.member.username,
      });
      return reply.redirect('/admin');
    }
  );

  app.post(
    '/admin/trigger-runs/:id/end',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      await endLiveTriggerRun(db, clock, {
        runId: Number(request.params.id),
        actor: request.member.username,
        lockSyncFn,
      });
      return reply.redirect('/admin');
    }
  );

  // Swap weekly rota
  app.post(
    '/admin/rota/swap',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      await swapWeeklyRota(db, clock, {
        actor: request.member.username,
        lockSyncFn,
      });
      return reply.redirect('/admin?msg=rota_swapped');
    }
  );

  // Quick School holiday / Chore pause modal handler
  app.post(
    '/admin/holidays/quick',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      const type = request.body?.type === 'chore_pause' ? 'chore_pause' : 'school_holiday';
      const preset = String(request.body?.preset || '1d');
      const todayDt = clock.now();
      const startDate = todayDt.toISODate();
      let endDate = startDate;

      if (preset === '1d') {
        endDate = startDate;
      } else if (preset === '1w') {
        endDate = todayDt.plus({ days: 6 }).toISODate();
      } else if (preset === 'until_next_monday') {
        endDate = computeEndDateUntilNextMonday(todayDt, clock.tz);
      } else if (preset === 'until_resumed' && type === 'chore_pause') {
        endDate = null;
      } else if (preset === 'custom') {
        const returnDate = String(request.body?.return_date || '').trim();
        if (!isValidIsoDate(returnDate)) {
          return reply.redirect('/admin?err=Please+select+a+valid+return+date');
        }
        endDate = computeHolidayEndDateFromReturnDate(returnDate);
        if (endDate < startDate) endDate = startDate;
      }

      const label =
        String(request.body?.label || '').trim() ||
        (type === 'school_holiday' ? 'School holiday' : 'Chore pause');

      db.prepare(
        'INSERT INTO holidays (type, label, start_date, end_date, created_by) VALUES (?, ?, ?, ?, ?)'
      ).run(type, label, startDate, endDate, request.member.id);

      logEvent(db, clock, {
        actor: request.member.username,
        type: 'holiday_created',
        data: { type, label, startDate, endDate },
      });

      if (scheduler) {
        await scheduler.tick();
      }
      return reply.redirect('/admin');
    }
  );

  app.post(
    '/admin/holidays/:id/end-early',
    { preHandler: requireParent, preValidation: app.csrfProtection },
    async (request, reply) => {
      const id = Number(request.params.id);
      const yesterday = clock.now().minus({ days: 1 }).toISODate();
      const holiday = db.prepare('SELECT * FROM holidays WHERE id = ?').get(id);
      if (holiday) {
        if (holiday.start_date > yesterday) {
          db.prepare('DELETE FROM holidays WHERE id = ?').run(id);
        } else {
          db.prepare('UPDATE holidays SET end_date = ? WHERE id = ?').run(yesterday, id);
        }
        logEvent(db, clock, {
          actor: request.member.username,
          type: 'holiday_ended_early',
          data: { id },
        });
        if (scheduler) {
          await scheduler.tick();
        }
      }
      return reply.redirect('/admin');
    }
  );
}
