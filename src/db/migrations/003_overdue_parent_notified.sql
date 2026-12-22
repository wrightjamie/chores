ALTER TABLE occurrences ADD COLUMN notified_overdue_parents_at TEXT NULL;

UPDATE occurrences
SET notified_overdue_parents_at = notified_overdue_at
WHERE notified_overdue_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_occurrences_status_appears_due
  ON occurrences(status, appears_at, due_at);
