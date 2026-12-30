-- migrate:up
ALTER TABLE quote ADD COLUMN split_preview jsonb
  CHECK (split_preview IS NULL OR jsonb_typeof(split_preview) = 'object');

-- migrate:down
ALTER TABLE quote DROP COLUMN split_preview;
