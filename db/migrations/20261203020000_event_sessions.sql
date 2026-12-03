-- migrate:up

CREATE TABLE event_session (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    operator_id UUID NOT NULL REFERENCES operator(id),
    title TEXT NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 160),
    description TEXT NOT NULL CHECK (length(btrim(description)) BETWEEN 1 AND 2000),
    location TEXT NOT NULL CHECK (length(btrim(location)) BETWEEN 1 AND 300),
    time_zone TEXT NOT NULL CHECK (length(time_zone) BETWEEN 1 AND 80),
    starts_at TIMESTAMPTZ NOT NULL,
    ends_at TIMESTAMPTZ NOT NULL CHECK (ends_at > starts_at),
    capacity INTEGER NOT NULL CHECK (capacity BETWEEN 1 AND 10000),
    price_minor INTEGER NOT NULL CHECK (price_minor > 0),
    publication_state TEXT NOT NULL DEFAULT 'draft' CHECK (publication_state IN ('draft', 'published', 'cancelled')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_event_session_operator ON event_session(operator_id, starts_at, id);
CREATE INDEX idx_event_session_catalog ON event_session(starts_at, id) WHERE publication_state = 'published';

-- migrate:down

DROP TABLE event_session;
