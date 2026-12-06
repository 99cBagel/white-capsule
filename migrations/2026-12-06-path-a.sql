-- Path A (NDA-first fork) + case key + Stripe receipt binding.
-- Run ONCE against D1 `white-capsule` BEFORE deploying the Worker code
-- that reads these columns (wrangler d1 execute --remote).
-- Draft 2026-12-06 — not yet run.

ALTER TABLE incidents ADD COLUMN path TEXT;
ALTER TABLE incidents ADD COLUMN nda_status TEXT;
ALTER TABLE incidents ADD COLUMN fork_tier INTEGER;
ALTER TABLE incidents ADD COLUMN sticker_hash TEXT;
ALTER TABLE incidents ADD COLUMN sticker_issued_at INTEGER;
ALTER TABLE incidents ADD COLUMN sticker_used_at INTEGER;
ALTER TABLE incidents ADD COLUMN sticker_used_ip TEXT;
ALTER TABLE incidents ADD COLUMN sticker_used_ua TEXT;

ALTER TABLE cases ADD COLUMN case_key_hash TEXT;
