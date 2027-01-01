ALTER TABLE chores ADD COLUMN bonus_expiry_minutes INTEGER NULL CHECK(bonus_expiry_minutes IS NULL OR (bonus_expiry_minutes >= 5 AND bonus_expiry_minutes <= 1440));

CREATE TABLE bonus_offers_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chore_id INTEGER NOT NULL REFERENCES chores(id) ON DELETE CASCADE,
  opened_by TEXT NOT NULL,
  opened_at TEXT NOT NULL,
  expires_at TEXT NULL,
  status TEXT NOT NULL CHECK(status IN ('open', 'claimed', 'completed', 'cancelled', 'expired')) DEFAULT 'open',
  claimed_by INTEGER NULL REFERENCES members(id) ON DELETE SET NULL,
  claimed_at TEXT NULL,
  cancelled_at TEXT NULL,
  expired_at TEXT NULL
);

INSERT INTO bonus_offers_new (
  id, chore_id, opened_by, opened_at, expires_at, status, claimed_by, claimed_at, cancelled_at, expired_at
)
SELECT
  id, chore_id, opened_by, opened_at, NULL, status, claimed_by, claimed_at, cancelled_at, NULL
FROM bonus_offers;

DROP TABLE bonus_offers;
ALTER TABLE bonus_offers_new RENAME TO bonus_offers;

CREATE INDEX IF NOT EXISTS idx_bonus_offers_status ON bonus_offers(status, opened_at DESC);
CREATE INDEX IF NOT EXISTS idx_bonus_offers_chore ON bonus_offers(chore_id, status);
CREATE INDEX IF NOT EXISTS idx_bonus_offers_expires ON bonus_offers(status, expires_at);
