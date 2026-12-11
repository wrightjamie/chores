/**
 * Append an audit event to the events table.
 * @param {import('better-sqlite3').Database} db
 * @param {import('../clock.js').createClock} clock
 * @param {{ actor: string, type: string, memberId?: number | null, occurrenceId?: number | null, data?: object }} event
 */
export function logEvent(
  db,
  clock,
  { actor, type, memberId = null, occurrenceId = null, data = {} }
) {
  db.prepare(
    'INSERT INTO events (at, actor, type, member_id, occurrence_id, data_json) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(clock.nowIso(), actor, type, memberId, occurrenceId, JSON.stringify(data));
}
