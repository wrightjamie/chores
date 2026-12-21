CREATE TABLE IF NOT EXISTS chore_trades (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  to_member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  offered_occurrence_id INTEGER NOT NULL REFERENCES occurrences(id) ON DELETE CASCADE,
  requested_occurrence_id INTEGER NULL REFERENCES occurrences(id) ON DELETE CASCADE,
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK(status IN ('pending', 'accepted', 'declined', 'cancelled', 'expired')) DEFAULT 'pending',
  created_at TEXT NOT NULL,
  resolved_at TEXT NULL
);

CREATE INDEX IF NOT EXISTS idx_chore_trades_to_status ON chore_trades(to_member_id, status);
CREATE INDEX IF NOT EXISTS idx_chore_trades_from_status ON chore_trades(from_member_id, status);
CREATE INDEX IF NOT EXISTS idx_chore_trades_offered_status ON chore_trades(offered_occurrence_id, status);
CREATE INDEX IF NOT EXISTS idx_chore_trades_requested_status ON chore_trades(requested_occurrence_id, status);
