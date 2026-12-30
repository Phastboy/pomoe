-- migrate:up
CREATE TABLE reservation_share_invite (
  reservation_id uuid NOT NULL REFERENCES reservation(id) ON DELETE CASCADE,
  position integer NOT NULL CHECK (position BETWEEN 1 AND 20),
  token_hash text NOT NULL UNIQUE,
  PRIMARY KEY (reservation_id, position)
);

-- migrate:down
DROP TABLE reservation_share_invite;
