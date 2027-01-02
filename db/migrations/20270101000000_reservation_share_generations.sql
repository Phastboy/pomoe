-- migrate:up
ALTER TABLE reservation_share_invite
  ADD COLUMN generation integer NOT NULL DEFAULT 1 CHECK (generation > 0),
  DROP CONSTRAINT reservation_share_invite_pkey,
  ADD PRIMARY KEY (reservation_id, position, generation);

CREATE UNIQUE INDEX reservation_share_invite_active
  ON reservation_share_invite (reservation_id, position) WHERE revoked_at IS NULL;

-- migrate:down
DO $$ BEGIN RAISE EXCEPTION 'Invitation generations must remain reserved'; END $$;
