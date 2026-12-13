CREATE TABLE IF NOT EXISTS push_test_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  sent_by_member_id INTEGER NULL REFERENCES members(id) ON DELETE SET NULL,
  sent_at TEXT NOT NULL,
  devices_sent INTEGER NOT NULL DEFAULT 0,
  devices_deleted INTEGER NOT NULL DEFAULT 0,
  response TEXT NULL CHECK(response IN ('yes', 'no')),
  responded_at TEXT NULL,
  responded_via TEXT NULL CHECK(responded_via IN ('notification', 'app'))
);

CREATE INDEX IF NOT EXISTS idx_push_test_logs_member_sent ON push_test_logs(member_id, sent_at DESC);
CREATE INDEX IF NOT EXISTS idx_push_test_logs_sent_at ON push_test_logs(sent_at DESC);
