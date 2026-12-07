-- 2026-12-06: the Path A operator notice email is removed from the
-- loop (Simon's word). Its payload moves to the master record: the
-- sticker URL is kept on the checkout record so /admin can show it
-- (the operator pastes it into the A4 signed-NDA return by hand).
-- NDA status flips move to the /admin Step 2 dropdown.
ALTER TABLE checkout_records ADD COLUMN sticker TEXT;
