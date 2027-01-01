CREATE TABLE login_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  created_by INTEGER NULL REFERENCES members(id) ON DELETE SET NULL,
  token_hash TEXT NOT NULL UNIQUE,
  code_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  used_at TEXT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_login_tokens_member ON login_tokens(member_id);
CREATE INDEX idx_login_tokens_expires ON login_tokens(expires_at);
