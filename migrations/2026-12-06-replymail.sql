-- /replymail send log (also carries failed-auth attempts for rate limiting).
-- Run ONCE against D1 `white-capsule` BEFORE deploying the Worker code
-- that reads it. Draft 2026-12-06 — not yet run.

CREATE TABLE IF NOT EXISTS mail_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  case_id TEXT,
  to_email TEXT,
  subject TEXT,
  test INTEGER DEFAULT 0,
  status TEXT,
  ip TEXT,
  created_at INTEGER
);
