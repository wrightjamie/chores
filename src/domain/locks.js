export const VALID_OVERDUE_IMPACTS = [
  'notify_assignee',
  'notify_parents',
  'ha_lock_devices',
  'ha_webhook',
];

/**
 * Parse overdue_impacts_json safely into a string array.
 * @param {string | string[] | null | undefined} input
 * @returns {string[]}
 */
export function parseImpacts(input) {
  if (Array.isArray(input)) {
    return input.filter((x) => VALID_OVERDUE_IMPACTS.includes(x));
  }
  if (!input) return [];
  try {
    const parsed = JSON.parse(input);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x) => VALID_OVERDUE_IMPACTS.includes(x));
  } catch {
    return [];
  }
}

/**
 * An occurrence is outstanding if it has appeared and is open or pending_approval.
 * Bonus chores never count as outstanding for locks or required counts.
 * @param {{ status: string, appears_at: string, is_bonus?: number | boolean }} occ
 * @param {string} nowIso
 */
export function isOccurrenceOutstanding(occ, nowIso) {
  if (Number(occ.is_bonus) === 1) return false;
  return (occ.status === 'open' || occ.status === 'pending_approval') && occ.appears_at <= nowIso;
}

/**
 * An occurrence is overdue if status IN ('open', 'pending_approval') and appears_at <= now and due_at <= now.
 * Bonus chores never become overdue or lock devices.
 * @param {{ status: string, appears_at: string, due_at: string, is_bonus?: number | boolean }} occ
 * @param {string} nowIso
 */
export function isOccurrenceOverdue(occ, nowIso) {
  if (Number(occ.is_bonus) === 1) return false;
  return (
    (occ.status === 'open' || occ.status === 'pending_approval') &&
    occ.appears_at <= nowIso &&
    occ.due_at <= nowIso
  );
}

/**
 * Evaluate the exact Section 3 locking rule and Home Assistant payload fields for a member.
 *
 * locked(member) =
 *   member.ha_key IS NOT NULL
 *   AND NOT override.force_unlock(member)
 *   AND ( override.force_lock(member)
 *         OR EXISTS occurrence o WHERE o.member_id = member.id
 *                                AND 'ha_lock_devices' IN o.overdue_impacts_json
 *                                AND o.status IN ('open', 'pending_approval')
 *                                AND o.appears_at <= now
 *                                AND o.due_at <= now )
 *
 * @param {{
 *   member: { id: number, ha_key: string | null },
 *   occurrences: Array<object>,
 *   override?: { mode: 'force_unlock' | 'force_lock', expires_at?: string | null } | null,
 *   nowIso: string,
 * }} params
 */
export function computeMemberLockState({ member, occurrences, override = null, nowIso }) {
  const activeOverride =
    override && (!override.expires_at || override.expires_at > nowIso) ? override : null;

  const outstandingList = occurrences.filter((o) => isOccurrenceOutstanding(o, nowIso));
  const overdueList = occurrences.filter((o) => isOccurrenceOverdue(o, nowIso));
  const pendingApprovalCount = occurrences.filter(
    (o) => o.status === 'pending_approval' && o.appears_at <= nowIso
  ).length;

  const lockingOverdue = overdueList.filter((o) =>
    parseImpacts(o.overdue_impacts_json).includes('ha_lock_devices')
  );

  const haActions = [];
  for (const occ of overdueList) {
    if (parseImpacts(occ.overdue_impacts_json).includes('ha_webhook') && occ.overdue_ha_action) {
      if (!haActions.includes(occ.overdue_ha_action)) {
        haActions.push(occ.overdue_ha_action);
      }
    }
  }

  let nextDueAt = null;
  for (const occ of outstandingList) {
    if (!nextDueAt || occ.due_at < nextDueAt) {
      nextDueAt = occ.due_at;
    }
  }

  let locked = false;
  let reason = 'All clear';

  if (member.ha_key) {
    if (activeOverride?.mode === 'force_unlock') {
      locked = false;
      reason = 'Unlocked by parent override';
    } else if (activeOverride?.mode === 'force_lock') {
      locked = true;
      reason = 'Locked by parent override';
    } else if (lockingOverdue.length > 0) {
      locked = true;
      reason = lockingOverdue[0].title;
    }
  }

  return {
    ha_key: member.ha_key ?? null,
    locked,
    outstanding: outstandingList.length,
    overdue: overdueList.length,
    pending_approval: pendingApprovalCount,
    next_due_at: nextDueAt,
    reason,
    ha_actions: haActions,
  };
}
