ALTER TABLE chores ADD COLUMN is_bonus INTEGER NOT NULL DEFAULT 0;
ALTER TABLE chores ADD COLUMN bonus_points_per_star REAL NULL CHECK(bonus_points_per_star IS NULL OR (bonus_points_per_star >= 0 AND bonus_points_per_star <= 5));

CREATE TABLE IF NOT EXISTS bonus_offers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chore_id INTEGER NOT NULL REFERENCES chores(id) ON DELETE CASCADE,
  opened_by TEXT NOT NULL,
  opened_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('open', 'claimed', 'completed', 'cancelled')) DEFAULT 'open',
  claimed_by INTEGER NULL REFERENCES members(id) ON DELETE SET NULL,
  claimed_at TEXT NULL,
  cancelled_at TEXT NULL
);

CREATE INDEX IF NOT EXISTS idx_bonus_offers_status ON bonus_offers(status, opened_at DESC);
CREATE INDEX IF NOT EXISTS idx_bonus_offers_chore ON bonus_offers(chore_id, status);

ALTER TABLE occurrences ADD COLUMN is_bonus INTEGER NOT NULL DEFAULT 0;
ALTER TABLE occurrences ADD COLUMN bonus_offer_id INTEGER NULL REFERENCES bonus_offers(id) ON DELETE SET NULL;
ALTER TABLE occurrences ADD COLUMN rating INTEGER NULL CHECK(rating IS NULL OR (rating >= 1 AND rating <= 5));
ALTER TABLE occurrences ADD COLUMN rated_by INTEGER NULL REFERENCES members(id) ON DELETE SET NULL;
ALTER TABLE occurrences ADD COLUMN rated_at TEXT NULL;

CREATE INDEX IF NOT EXISTS idx_occurrences_bonus_offer ON occurrences(bonus_offer_id);
CREATE INDEX IF NOT EXISTS idx_occurrences_member_due ON occurrences(member_id, due_at);
CREATE INDEX IF NOT EXISTS idx_occurrences_rating_queue ON occurrences(status, rating, done_at);
