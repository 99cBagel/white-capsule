-- Universal checkout_session_record (plan v3, approved 2026-12-06).
-- One record per checkout session, created at the 3-digit confirm;
-- the checkout page's recall image is painted from this record alone.
-- Also drops mail_log (/replymail retired in the same build).
-- Run ONCE against D1 `white-capsule` BEFORE deploying the Worker code.

CREATE TABLE IF NOT EXISTS checkout_records (
  incident_id INTEGER PRIMARY KEY,
  created_at INTEGER,
  ip TEXT,
  user_agent TEXT,
  email TEXT,
  code TEXT,
  step2 TEXT DEFAULT 'NDA-neutral',
  step3 TEXT DEFAULT 'pending',
  case_id TEXT,
  case_key TEXT,
  step4 TEXT DEFAULT 'pending',
  access_endpoint TEXT,
  updated_at INTEGER
);

-- Backfill existing confirmed incidents into the same shape.
-- (case_key stays NULL for old cases: keys were never stored in plaintext.)
INSERT OR IGNORE INTO checkout_records
  (incident_id, created_at, ip, user_agent, email, code, step2, step3, case_id, case_key, step4, access_endpoint, updated_at)
SELECT
  i.id,
  i.confirmed_at,
  '',
  '',
  i.email,
  i.project_code,
  CASE WHEN i.path = 'A' AND i.nda_status = 'returned' THEN 'NDA-completed'
       WHEN i.path = 'A' THEN 'NDA-in-Process'
       ELSE 'NDA-neutral' END,
  CASE WHEN i.consent_tier = 1 THEN 'agreement-tier1'
       WHEN i.consent_tier = 2 THEN 'agreement-tier2'
       ELSE 'pending' END,
  c.case_id,
  NULL,
  CASE WHEN c.id IS NOT NULL THEN 'deposit-succeeded' ELSE 'pending' END,
  CASE WHEN c.case_id IS NOT NULL THEN 'https://' || c.case_id || '.keeg.uk/' ELSE NULL END,
  CAST(strftime('%s', 'now') AS INTEGER) * 1000
FROM incidents i
LEFT JOIN cases c ON c.incident_id = i.id
WHERE i.status = 'confirmed';

DROP TABLE IF EXISTS mail_log;
