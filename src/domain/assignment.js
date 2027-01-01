import { z } from 'zod';
import { positiveMod } from './weeks.js';

export const assignmentSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('member'),
    member_id: z.number().int().positive(),
  }),
  z.object({
    type: z.literal('each'),
    member_ids: z.array(z.number().int().positive()).min(1),
  }),
  z.object({
    type: z.literal('alternate'),
    member_ids: z.array(z.number().int().positive()).min(1),
  }),
  z.object({
    type: z.literal('rotate_weekly'),
    member_ids: z.array(z.number().int().positive()).min(1),
    week_offset: z.number().int().default(0),
  }),
  z.object({
    type: z.literal('any_child'),
  }),
]);

/**
 * Parse and validate assignment_json.
 * @param {string | object} input
 */
export function parseAssignment(input) {
  const raw = typeof input === 'string' ? JSON.parse(input) : input;
  return assignmentSchema.parse(raw);
}

/**
 * Resolve which member IDs should receive an occurrence.
 * For `alternate`, if `hasOpenAlternateOccurrence` is true, returns `[]` so we do not
 * advance or generate a duplicate open occurrence.
 *
 * @param {string | object} assignmentInput
 * @param {{
 *   weekIndex?: number,
 *   rotaOffset?: number,
 *   rotationIndex?: number,
 *   hasOpenAlternateOccurrence?: boolean,
 *   childMemberIds?: number[],
 * }} [ctx]
 * @returns {number[]}
 */
export function resolveAssignees(
  assignmentInput,
  {
    weekIndex = 0,
    rotaOffset = 0,
    rotationIndex = 0,
    hasOpenAlternateOccurrence = false,
    childMemberIds = [],
  } = {}
) {
  const assignment = parseAssignment(assignmentInput);

  switch (assignment.type) {
    case 'member':
      return [assignment.member_id];
    case 'each':
      return [...new Set(assignment.member_ids)];
    case 'any_child':
      return [...new Set(childMemberIds)];
    case 'alternate': {
      if (hasOpenAlternateOccurrence) {
        return [];
      }
      const len = assignment.member_ids.length;
      return [assignment.member_ids[positiveMod(rotationIndex, len)]];
    }
    case 'rotate_weekly': {
      const len = assignment.member_ids.length;
      const idx = positiveMod(weekIndex + assignment.week_offset + rotaOffset, len);
      return [assignment.member_ids[idx]];
    }
  }
}

/**
 * Resolve predicted assignee member IDs for each preview window.
 *
 * @param {string | object} assignmentInput
 * @param {Array<{ periodKey: string, dateStr: string, weekIndex?: number }>} windows
 * @param {{
 *   scheduleType?: string | null,
 *   rotaOffset?: number,
 *   rotationIndex?: number,
 *   existingByPeriodKey?: Map<string, { member_id: number, status: string }>,
 *   hasPriorOpenAlternate?: boolean,
 *   todayStr?: string | null,
 * }} [options]
 * @returns {number[][]}
 */
export function resolvePreviewAssignees(
  assignmentInput,
  windows,
  {
    scheduleType = null,
    rotaOffset = 0,
    rotationIndex = 0,
    existingByPeriodKey = new Map(),
    hasPriorOpenAlternate = false,
    todayStr = null,
  } = {}
) {
  const assignment = parseAssignment(assignmentInput);
  let alternateTurnOffset = hasPriorOpenAlternate ? 1 : 0;

  return windows.map((win) => {
    switch (assignment.type) {
      case 'member':
      case 'each':
        return resolveAssignees(assignment);
      case 'rotate_weekly':
        return resolveAssignees(assignment, { weekIndex: win.weekIndex ?? 0, rotaOffset });
      case 'any_child':
        return [];
      case 'alternate': {
        const existing = existingByPeriodKey.get(win.periodKey);
        if (existing) {
          if (existing.status === 'open' || existing.status === 'pending_approval') {
            alternateTurnOffset += 1;
          }
          return [existing.member_id];
        }
        if (scheduleType === 'daily' && todayStr && win.dateStr < todayStr) {
          return [];
        }
        const memberIds = resolveAssignees(assignment, {
          rotationIndex: rotationIndex + alternateTurnOffset,
          hasOpenAlternateOccurrence: false,
        });
        alternateTurnOffset += 1;
        return memberIds;
      }
    }
  });
}

/**
 * Check whether a member is eligible to claim/receive a chore with the given assignment.
 * @param {string | object} assignmentInput
 * @param {{ id: number, role?: string }} member
 */
export function isMemberEligibleForAssignment(assignmentInput, member) {
  if (!member) return false;
  const assignment = parseAssignment(assignmentInput);
  switch (assignment.type) {
    case 'any_child':
      return member.role === 'child';
    case 'member':
      return assignment.member_id === member.id;
    case 'each':
    case 'alternate':
    case 'rotate_weekly':
      return assignment.member_ids.includes(member.id);
    default:
      return false;
  }
}

/**
 * Compute next rotation_index for an alternate chore upon completion/excuse.
 * @param {number} currentRotationIndex
 * @param {number} memberCount
 */
export function nextRotationIndex(currentRotationIndex, memberCount) {
  if (memberCount <= 0) return 0;
  return positiveMod(currentRotationIndex + 1, memberCount);
}

/**
 * Compute previous rotation_index for an alternate chore upon undo.
 * @param {number} currentRotationIndex
 * @param {number} memberCount
 */
export function prevRotationIndex(currentRotationIndex, memberCount) {
  if (memberCount <= 0) return 0;
  return positiveMod(currentRotationIndex - 1, memberCount);
}

/**
 * Compute rotate_weekly week_offset so `targetMemberId` is assigned for the given week.
 *
 * @param {number[]} memberIds
 * @param {number} targetMemberId
 * @param {{ weekIndex?: number, rotaOffset?: number }} [ctx]
 * @returns {number}
 */
export function computeWeeklyWeekOffset(
  memberIds,
  targetMemberId,
  { weekIndex = 0, rotaOffset = 0 } = {}
) {
  if (!Array.isArray(memberIds) || memberIds.length === 0) return 0;
  const targetIdx = memberIds.indexOf(targetMemberId);
  if (targetIdx === -1) return 0;
  return positiveMod(targetIdx - weekIndex - rotaOffset, memberIds.length);
}

/**
 * Compute alternate rotation_index so `targetMemberId` is up next.
 *
 * @param {number[]} memberIds
 * @param {number} targetMemberId
 * @returns {number}
 */
export function computeAlternateRotationIndex(memberIds, targetMemberId) {
  if (!Array.isArray(memberIds) || memberIds.length === 0) return 0;
  const targetIdx = memberIds.indexOf(targetMemberId);
  return targetIdx === -1 ? 0 : targetIdx;
}

/**
 * Resolve the member ID currently scheduled for a turn-based assignment (`rotate_weekly` or `alternate`).
 *
 * @param {string | object} assignmentInput
 * @param {{ weekIndex?: number, rotaOffset?: number, rotationIndex?: number }} [ctx]
 * @returns {number | null}
 */
export function resolveCurrentTurnMemberId(
  assignmentInput,
  { weekIndex = 0, rotaOffset = 0, rotationIndex = 0 } = {}
) {
  const assignment = parseAssignment(assignmentInput);
  if (assignment.type === 'rotate_weekly') {
    return resolveAssignees(assignment, { weekIndex, rotaOffset })[0] ?? null;
  }
  if (assignment.type === 'alternate') {
    return (
      resolveAssignees(assignment, { rotationIndex, hasOpenAlternateOccurrence: false })[0] ?? null
    );
  }
  return null;
}
