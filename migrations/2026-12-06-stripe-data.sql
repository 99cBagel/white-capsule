-- 2026-12-06: Stripe data on the checkout record (Simon's word: "at
-- the time of Stripe success, update Stripe data to the Checkout
-- card"). Written by the deposit-return at the moment the payment is
-- verified: session id, payment intent, amount actually paid (cents),
-- currency, and the payment link used. Shown read-only in /admin.
ALTER TABLE checkout_records ADD COLUMN stripe_session TEXT;
ALTER TABLE checkout_records ADD COLUMN stripe_payment_intent TEXT;
ALTER TABLE checkout_records ADD COLUMN stripe_amount INTEGER;
ALTER TABLE checkout_records ADD COLUMN stripe_currency TEXT;
ALTER TABLE checkout_records ADD COLUMN stripe_link TEXT;
