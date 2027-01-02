-- migrate:up
ALTER TABLE reservation_share_invite ADD COLUMN revoked_at timestamptz;

-- migrate:down
DO $$ BEGIN RAISE EXCEPTION 'Revoked invitation records must remain revoked'; END $$;
