export const MAX_TRADE_NOTE_LENGTH = 200;

/**
 * An occurrence is tradeable only when it is open, has appeared, and is strictly NOT overdue.
 * @param {{ status: string, appears_at: string, due_at: string } | null | undefined} occ
 * @param {string} nowIso
 */
export function isOccurrenceTradeable(occ, nowIso) {
  return Boolean(occ && occ.status === 'open' && occ.appears_at <= nowIso && occ.due_at > nowIso);
}

/**
 * Validate a new trade proposal between two family members.
 * Supports two-way swaps (requestedOcc provided) and one-way favours (requestedOcc null).
 *
 * @param {{
 *   fromMember: { id: number } | null | undefined,
 *   toMember: { id: number } | null | undefined,
 *   offeredOcc: object | null | undefined,
 *   requestedOcc?: object | null,
 *   note?: string,
 *   nowIso: string,
 * }} params
 */
export function validateTradeProposal({
  fromMember,
  toMember,
  offeredOcc,
  requestedOcc = null,
  note = '',
  nowIso,
}) {
  if (!fromMember || !toMember) {
    return { ok: false, error: 'Please choose a valid family member to trade with.' };
  }
  if (fromMember.id === toMember.id) {
    return { ok: false, error: 'You cannot trade a chore with yourself.' };
  }
  if (!offeredOcc || offeredOcc.member_id !== fromMember.id) {
    return { ok: false, error: 'You can only offer one of your own chores.' };
  }
  if (!isOccurrenceTradeable(offeredOcc, nowIso)) {
    return { ok: false, error: 'Only open, non-overdue chores can be traded.' };
  }

  if (requestedOcc) {
    if (requestedOcc.member_id !== toMember.id) {
      return { ok: false, error: 'The requested chore must belong to the person you chose.' };
    }
    if (requestedOcc.id === offeredOcc.id) {
      return { ok: false, error: 'Cannot trade a chore for itself.' };
    }
    if (!isOccurrenceTradeable(requestedOcc, nowIso)) {
      return { ok: false, error: 'The requested chore must be open and not overdue.' };
    }
    if (
      offeredOcc.chore_id === requestedOcc.chore_id &&
      offeredOcc.period_key === requestedOcc.period_key
    ) {
      return {
        ok: false,
        error: 'Both chores are the same task for the same period, so swapping them has no effect.',
      };
    }
  }

  const cleanNote = String(note || '').trim();
  if (cleanNote.length > MAX_TRADE_NOTE_LENGTH) {
    return {
      ok: false,
      error: `Note must be ${MAX_TRADE_NOTE_LENGTH} characters or fewer.`,
    };
  }

  return { ok: true, note: cleanNote };
}

/**
 * Validate whether `actorMember` can accept `trade` right now.
 * Flags `expired: true` if either occurrence was completed, cancelled, reassigned, or became overdue.
 *
 * @param {{
 *   trade: object | null | undefined,
 *   actorMember: { id: number } | null | undefined,
 *   offeredOcc: object | null | undefined,
 *   requestedOcc?: object | null,
 *   nowIso: string,
 * }} params
 */
export function validateTradeAcceptance({
  trade,
  actorMember,
  offeredOcc,
  requestedOcc = null,
  nowIso,
}) {
  if (!trade) {
    return { ok: false, statusCode: 404, error: 'Trade offer not found.' };
  }
  if (!actorMember || actorMember.id !== trade.to_member_id) {
    return { ok: false, statusCode: 403, error: 'Only the recipient can accept this trade.' };
  }
  if (trade.status !== 'pending') {
    return { ok: false, statusCode: 409, error: `This trade is already ${trade.status}.` };
  }

  if (
    !offeredOcc ||
    offeredOcc.member_id !== trade.from_member_id ||
    !isOccurrenceTradeable(offeredOcc, nowIso)
  ) {
    return {
      ok: false,
      expired: true,
      statusCode: 409,
      error: 'This trade expired because the offered chore is no longer available or is overdue.',
    };
  }

  if (trade.requested_occurrence_id) {
    if (
      !requestedOcc ||
      requestedOcc.member_id !== trade.to_member_id ||
      !isOccurrenceTradeable(requestedOcc, nowIso)
    ) {
      return {
        ok: false,
        expired: true,
        statusCode: 409,
        error:
          'This trade expired because your requested chore is no longer available or is overdue.',
      };
    }
  }

  return { ok: true };
}
