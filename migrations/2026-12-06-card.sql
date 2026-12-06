-- 2026-12-06: the checkout card (Simon's rule: every client email
-- carries the checkout card URL, so the client can check the status
-- of their interest or order at any time).
-- incidents.card_hash: SHA-256 of the card code. The code itself is
-- derived, never stored: HMAC(RESEND_API_KEY, 'card.<incident_id>'),
-- so every sender can rebuild the URL for its incident at any time.
-- The card code resolves in the recall as a READ-ONLY arrival (the
-- session code keeps the live steps; the card only ever shows).
ALTER TABLE incidents ADD COLUMN card_hash TEXT;
