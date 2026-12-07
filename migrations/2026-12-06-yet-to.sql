-- 2026-12-06: the [yet-to] model (Simon's rendition rules).
-- Steps 2-4 are born [yet-to]; the flag on the record is THE key for
-- the checkout card's READ-only vs Actionable rendition. A user's
-- action is one-chance and non-revertible: acting flips the step out
-- of [yet-to] for good.
-- step3/step4: 'pending' becomes 'yet-to'.
-- step2: records whose incident never chose a path were wrongly born
-- 'NDA-neutral' (which means "chose the Engagement directly"); they
-- become 'yet-to'. New records are born step2='yet-to' in code.
UPDATE checkout_records SET step3 = 'yet-to' WHERE step3 = 'pending';
UPDATE checkout_records SET step4 = 'yet-to' WHERE step4 = 'pending';
UPDATE checkout_records SET step2 = 'yet-to' WHERE step2 = 'NDA-neutral'
  AND incident_id IN (SELECT id FROM incidents WHERE path IS NULL);
