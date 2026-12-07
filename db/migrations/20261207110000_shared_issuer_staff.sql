-- migrate:up
ALTER TABLE staff ALTER COLUMN password_hash DROP NOT NULL;

-- migrate:down
-- A blank hash cannot authenticate and preserves passwordless staff records.
UPDATE staff SET password_hash = '' WHERE password_hash IS NULL;
ALTER TABLE staff ALTER COLUMN password_hash SET NOT NULL;
