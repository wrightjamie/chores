import { isValidRating } from './ratings.js';

export const UNDO_WINDOW_MINUTES = 10;

/**
 * Pure state transition when a member ticks an occurrence as done.
 * Standard chore (requires_approval = 0) -> status = 'done'
 * Quality-control chore (requires_approval = 1) -> status = 'pending_approval'
 *
 * @param {{ status: string, requires_approval: number | boolean }} occ
 * @param {string} nowIso
 * @param {'app' | 'notification'} [via]
 */
export function markDoneByMember(occ, nowIso, via = 'app') {
  if (occ.status !== 'open') {
    throw new Error(`Cannot mark occurrence done from status "${occ.status}"`);
  }

  if (Number(occ.requires_approval) === 1) {
    return {
      status: 'pending_approval',
      submitted_at: nowIso,
      submitted_via: via,
      rejected_at: null,
      rejection_reason: null,
    };
  }

  return {
    status: 'done',
    done_at: nowIso,
    done_via: via,
  };
}

/**
 * Determine whether a member can undo a standard chore completion.
 * Allowed within 10 minutes; blocked if already rated or if alternate next occurrence already generated.
 *
 * @param {{ status: string, requires_approval: number | boolean, done_at: string | null, rating?: number | null }} occ
 * @param {number} nowMillis
 * @param {{ isAlternate?: boolean, hasNextAlternateOccurrence?: boolean }} [options]
 */
export function canUndoByMember(
  occ,
  nowMillis,
  { isAlternate = false, hasNextAlternateOccurrence = false } = {}
) {
  if (occ.status !== 'done') return { allowed: false, reason: 'not_done' };
  if (Number(occ.requires_approval) === 1) return { allowed: false, reason: 'requires_approval' };
  if (occ.rating != null) return { allowed: false, reason: 'already_rated' };
  if (!occ.done_at) return { allowed: false, reason: 'no_done_at' };

  const doneMs = Date.parse(occ.done_at);
  if (Number.isNaN(doneMs) || nowMillis - doneMs > UNDO_WINDOW_MINUTES * 60 * 1000) {
    return { allowed: false, reason: 'window_expired' };
  }

  if (isAlternate && hasNextAlternateOccurrence) {
    return { allowed: false, reason: 'next_alternate_exists' };
  }

  return { allowed: true, reason: null };
}

/**
 * Pure state transition when a parent approves a pending_approval (or open) occurrence.
 * Optionally accepts a 1-5 star rating.
 * @param {{ status: string }} occ
 * @param {number} parentId
 * @param {string} nowIso
 * @param {number | null} [rating]
 */
export function approveByParent(occ, parentId, nowIso, rating = null) {
  if (occ.status !== 'pending_approval' && occ.status !== 'open') {
    throw new Error(`Cannot approve occurrence from status "${occ.status}"`);
  }
  const patch = {
    status: 'done',
    done_at: nowIso,
    done_via: 'parent_approve',
    approved_by: parentId,
    approved_at: nowIso,
  };
  if (rating !== null && rating !== undefined && rating !== '') {
    if (!isValidRating(rating)) {
      throw new Error('Rating must be an integer between 1 and 5');
    }
    patch.rating = Number(rating);
    patch.rated_by = parentId;
    patch.rated_at = nowIso;
  }
  return patch;
}

/**
 * Pure state transition when a parent rates (or re-rates) a completed occurrence.
 * @param {{ status: string }} occ
 * @param {number} parentId
 * @param {number} rating
 * @param {string} nowIso
 */
export function rateOccurrenceByParent(occ, parentId, rating, nowIso) {
  if (occ.status !== 'done') {
    throw new Error(`Cannot rate occurrence in status "${occ.status}"`);
  }
  if (!isValidRating(rating)) {
    throw new Error('Rating must be an integer between 1 and 5');
  }
  return {
    rating: Number(rating),
    rated_by: parentId,
    rated_at: nowIso,
  };
}

/**
 * Pure state transition when a parent rejects a pending_approval occurrence.
 * @param {{ status: string }} occ
 * @param {string} nowIso
 * @param {string | null} [reason]
 */
export function rejectByParent(occ, nowIso, reason = null) {
  if (occ.status !== 'pending_approval') {
    throw new Error(`Cannot reject occurrence from status "${occ.status}"`);
  }
  return {
    status: 'open',
    rejected_at: nowIso,
    rejection_reason: reason ? reason.trim() : null,
  };
}

/**
 * Pure state transition when a parent excuses an occurrence.
 * @param {{ status: string }} occ
 */
export function excuseByParent(occ) {
  if (occ.status !== 'open' && occ.status !== 'pending_approval') {
    throw new Error(`Cannot excuse occurrence from status "${occ.status}"`);
  }
  return {
    status: 'excused',
  };
}
