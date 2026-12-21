import { describe, it, expect } from 'vitest';
import {
  isOccurrenceTradeable,
  MAX_TRADE_NOTE_LENGTH,
  validateTradeAcceptance,
  validateTradeProposal,
} from '../../src/domain/trades.js';

describe('chore trades domain rules', () => {
  const nowIso = '2026-12-14T08:00:00.000Z';
  const son = { id: 1 };
  const daughter = { id: 2 };
  const dad = { id: 3 };

  const sonOpenOcc = {
    id: 10,
    chore_id: 100,
    member_id: son.id,
    period_key: '2026-12-14',
    status: 'open',
    appears_at: '2026-12-14T06:00:00.000Z',
    due_at: '2026-12-14T19:00:00.000Z',
  };

  const daughterOpenOcc = {
    id: 20,
    chore_id: 200,
    member_id: daughter.id,
    period_key: '2026-12-14',
    status: 'open',
    appears_at: '2026-12-14T06:00:00.000Z',
    due_at: '2026-12-14T19:00:00.000Z',
  };

  it('considers only appeared, open, strictly non-overdue occurrences tradeable', () => {
    expect(isOccurrenceTradeable(sonOpenOcc, nowIso)).toBe(true);
    expect(isOccurrenceTradeable({ ...sonOpenOcc, status: 'done' }, nowIso)).toBe(false);
    expect(isOccurrenceTradeable({ ...sonOpenOcc, status: 'pending_approval' }, nowIso)).toBe(
      false
    );
    expect(isOccurrenceTradeable({ ...sonOpenOcc, due_at: nowIso }, nowIso)).toBe(false);
    expect(
      isOccurrenceTradeable({ ...sonOpenOcc, due_at: '2026-12-14T07:59:59.000Z' }, nowIso)
    ).toBe(false);
    expect(
      isOccurrenceTradeable({ ...sonOpenOcc, appears_at: '2026-12-14T09:00:00.000Z' }, nowIso)
    ).toBe(false);
  });

  it('validates proposals for swaps, favours, and rejections', () => {
    // Valid two-way swap
    expect(
      validateTradeProposal({
        fromMember: son,
        toMember: daughter,
        offeredOcc: sonOpenOcc,
        requestedOcc: daughterOpenOcc,
        note: '  Swap please!  ',
        nowIso,
      })
    ).toEqual({ ok: true, note: 'Swap please!' });

    // Valid one-way favour with note
    expect(
      validateTradeProposal({
        fromMember: son,
        toMember: daughter,
        offeredOcc: sonOpenOcc,
        requestedOcc: null,
        note: "I'll give you my chocolate bar!",
        nowIso,
      })
    ).toEqual({ ok: true, note: "I'll give you my chocolate bar!" });

    // Self-trade rejected
    expect(
      validateTradeProposal({
        fromMember: son,
        toMember: son,
        offeredOcc: sonOpenOcc,
        nowIso,
      }).ok
    ).toBe(false);

    // Wrong owner for offered chore
    expect(
      validateTradeProposal({
        fromMember: son,
        toMember: daughter,
        offeredOcc: daughterOpenOcc,
        nowIso,
      }).ok
    ).toBe(false);

    // Overdue offered chore rejected
    expect(
      validateTradeProposal({
        fromMember: son,
        toMember: daughter,
        offeredOcc: { ...sonOpenOcc, due_at: '2026-12-14T07:00:00.000Z' },
        nowIso,
      }).ok
    ).toBe(false);

    // Overdue requested chore rejected
    expect(
      validateTradeProposal({
        fromMember: son,
        toMember: daughter,
        offeredOcc: sonOpenOcc,
        requestedOcc: { ...daughterOpenOcc, due_at: '2026-12-14T07:00:00.000Z' },
        nowIso,
      }).ok
    ).toBe(false);

    // Same chore & same period rejected
    expect(
      validateTradeProposal({
        fromMember: son,
        toMember: daughter,
        offeredOcc: sonOpenOcc,
        requestedOcc: { ...daughterOpenOcc, chore_id: sonOpenOcc.chore_id },
        nowIso,
      }).ok
    ).toBe(false);

    // Note > MAX_TRADE_NOTE_LENGTH rejected
    expect(
      validateTradeProposal({
        fromMember: son,
        toMember: daughter,
        offeredOcc: sonOpenOcc,
        note: 'x'.repeat(MAX_TRADE_NOTE_LENGTH + 1),
        nowIso,
      }).ok
    ).toBe(false);
  });

  it('validates acceptance permissions, status, and expiry', () => {
    const trade = {
      id: 1,
      from_member_id: son.id,
      to_member_id: daughter.id,
      offered_occurrence_id: sonOpenOcc.id,
      requested_occurrence_id: daughterOpenOcc.id,
      status: 'pending',
    };

    expect(
      validateTradeAcceptance({
        trade,
        actorMember: daughter,
        offeredOcc: sonOpenOcc,
        requestedOcc: daughterOpenOcc,
        nowIso,
      })
    ).toEqual({ ok: true });

    // Only recipient can accept
    expect(
      validateTradeAcceptance({
        trade,
        actorMember: son,
        offeredOcc: sonOpenOcc,
        requestedOcc: daughterOpenOcc,
        nowIso,
      }).statusCode
    ).toBe(403);
    expect(
      validateTradeAcceptance({
        trade,
        actorMember: dad,
        offeredOcc: sonOpenOcc,
        requestedOcc: daughterOpenOcc,
        nowIso,
      }).statusCode
    ).toBe(403);

    // Non-pending trade rejected
    expect(
      validateTradeAcceptance({
        trade: { ...trade, status: 'declined' },
        actorMember: daughter,
        offeredOcc: sonOpenOcc,
        requestedOcc: daughterOpenOcc,
        nowIso,
      }).statusCode
    ).toBe(409);

    // Expired if offered chore became overdue or done
    const expOffered = validateTradeAcceptance({
      trade,
      actorMember: daughter,
      offeredOcc: { ...sonOpenOcc, due_at: '2026-12-14T07:59:00.000Z' },
      requestedOcc: daughterOpenOcc,
      nowIso,
    });
    expect(expOffered.ok).toBe(false);
    expect(expOffered.expired).toBe(true);
    expect(expOffered.statusCode).toBe(409);

    // Expired if requested chore completed before acceptance
    const expReq = validateTradeAcceptance({
      trade,
      actorMember: daughter,
      offeredOcc: sonOpenOcc,
      requestedOcc: { ...daughterOpenOcc, status: 'done' },
      nowIso,
    });
    expect(expReq.ok).toBe(false);
    expect(expReq.expired).toBe(true);
    expect(expReq.statusCode).toBe(409);
  });
});
