CREATE TABLE IF NOT EXISTS members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('parent', 'child')),
  password_hash TEXT NOT NULL,
  ha_key TEXT NULL UNIQUE,
  attends_school INTEGER NOT NULL DEFAULT 1,
  notify_on_completion INTEGER NOT NULL DEFAULT 0,
  colour TEXT NOT NULL DEFAULT '#3b82f6',
  avatar_emoji TEXT NOT NULL DEFAULT '🙂',
  sort_order INTEGER NOT NULL DEFAULT 0,
  failed_logins INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  persistent INTEGER NOT NULL DEFAULT 1,
  user_agent TEXT NULL,
  ip TEXT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_member_id ON sessions(member_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS api_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  scopes TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT NULL
);

CREATE TABLE IF NOT EXISTS chores (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  icon TEXT NOT NULL DEFAULT '✅',
  assignment_json TEXT NOT NULL,
  schedule_json TEXT NOT NULL,
  rotation_index INTEGER NOT NULL DEFAULT 0,
  overdue_impacts_json TEXT NOT NULL DEFAULT '["notify_assignee","ha_lock_devices"]',
  overdue_ha_action TEXT NULL,
  requires_approval INTEGER NOT NULL DEFAULT 0,
  reminder_minutes_before INTEGER NULL,
  pause_on_holiday INTEGER NOT NULL DEFAULT 1,
  pause_on_school_holiday INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS triggers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  icon TEXT NOT NULL DEFAULT '🔔',
  warning_minutes INTEGER NOT NULL DEFAULT 0,
  warning_title TEXT NOT NULL DEFAULT '',
  warning_body TEXT NOT NULL DEFAULT '',
  deadline_json TEXT NOT NULL,
  notify_parents INTEGER NOT NULL DEFAULT 1,
  active INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS trigger_items (
  trigger_id INTEGER NOT NULL REFERENCES triggers(id) ON DELETE CASCADE,
  chore_id INTEGER NOT NULL REFERENCES chores(id) ON DELETE CASCADE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (trigger_id, chore_id)
);

CREATE TABLE IF NOT EXISTS trigger_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trigger_id INTEGER NOT NULL REFERENCES triggers(id) ON DELETE CASCADE,
  fired_by TEXT NOT NULL,
  fired_at TEXT NOT NULL,
  live_at TEXT NOT NULL,
  deadline_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending', 'live', 'ended', 'cancelled'))
);

CREATE INDEX IF NOT EXISTS idx_trigger_runs_status_live ON trigger_runs(status, live_at);

CREATE TABLE IF NOT EXISTS occurrences (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chore_id INTEGER NOT NULL REFERENCES chores(id) ON DELETE CASCADE,
  member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  period_key TEXT NOT NULL,
  trigger_run_id INTEGER NULL REFERENCES trigger_runs(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  icon TEXT NOT NULL DEFAULT '✅',
  overdue_impacts_json TEXT NOT NULL DEFAULT '["notify_assignee","ha_lock_devices"]',
  overdue_ha_action TEXT NULL,
  requires_approval INTEGER NOT NULL DEFAULT 0,
  appears_at TEXT NOT NULL,
  due_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('open', 'pending_approval', 'done', 'excused', 'cancelled')) DEFAULT 'open',
  submitted_at TEXT NULL,
  submitted_via TEXT NULL,
  done_at TEXT NULL,
  done_via TEXT NULL,
  approved_by INTEGER NULL REFERENCES members(id) ON DELETE SET NULL,
  approved_at TEXT NULL,
  rejected_at TEXT NULL,
  rejection_reason TEXT NULL,
  cancel_reason TEXT NULL,
  notified_appear_at TEXT NULL,
  notified_reminder_at TEXT NULL,
  notified_overdue_at TEXT NULL,
  UNIQUE(chore_id, member_id, period_key)
);

CREATE INDEX IF NOT EXISTS idx_occurrences_member_status_due ON occurrences(member_id, status, due_at);
CREATE INDEX IF NOT EXISTS idx_occurrences_appears_at ON occurrences(appears_at);
CREATE INDEX IF NOT EXISTS idx_occurrences_chore_status ON occurrences(chore_id, status);
CREATE INDEX IF NOT EXISTS idx_occurrences_trigger_run ON occurrences(trigger_run_id);

CREATE TABLE IF NOT EXISTS holidays (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL CHECK(type IN ('school_holiday', 'chore_pause')),
  label TEXT NOT NULL,
  start_date TEXT NOT NULL,
  end_date TEXT NULL,
  created_by INTEGER NULL REFERENCES members(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_holidays_type_dates ON holidays(type, start_date, end_date);

CREATE TABLE IF NOT EXISTS overrides (
  member_id INTEGER PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK(mode IN ('force_unlock', 'force_lock')),
  expires_at TEXT NULL,
  set_by INTEGER NULL REFERENCES members(id) ON DELETE SET NULL,
  set_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS lock_state (
  member_id INTEGER PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE,
  locked INTEGER NOT NULL DEFAULT 0,
  overdue_count INTEGER NOT NULL DEFAULT 0,
  changed_at TEXT NOT NULL,
  last_sent_at TEXT NULL,
  last_result TEXT NULL
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  user_agent TEXT NULL,
  created_at TEXT NOT NULL,
  last_ok_at TEXT NULL
);

CREATE INDEX IF NOT EXISTS idx_push_subscriptions_member ON push_subscriptions(member_id);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  type TEXT NOT NULL,
  member_id INTEGER NULL REFERENCES members(id) ON DELETE SET NULL,
  occurrence_id INTEGER NULL REFERENCES occurrences(id) ON DELETE SET NULL,
  data_json TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_events_at ON events(at);
CREATE INDEX IF NOT EXISTS idx_events_type ON events(type);
