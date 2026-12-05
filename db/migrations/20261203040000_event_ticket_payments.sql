-- migrate:up

-- Extend held allocations with the payment and ticket records Haven tracks.
ALTER TABLE event_ticket_order
    ADD COLUMN reference TEXT,
    ADD COLUMN payment_state TEXT NOT NULL DEFAULT 'pending'
        CHECK (payment_state IN ('pending', 'paid', 'failed')),
    ADD COLUMN payment_url TEXT,
    ADD COLUMN confirmed_at TIMESTAMPTZ,
    ADD COLUMN updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

-- Existing rows predate the public reference; derive a stable one before the
-- unique constraint lands.
UPDATE event_ticket_order
SET reference = 'EV-' || upper(substr(replace(id::text, '-', ''), 1, 10))
WHERE reference IS NULL;

ALTER TABLE event_ticket_order
    ALTER COLUMN reference SET NOT NULL,
    ADD CONSTRAINT event_ticket_order_reference_key UNIQUE (reference);

CREATE TABLE event_payment_attempt (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id UUID NOT NULL REFERENCES event_ticket_order(id),
    provider_reference TEXT NOT NULL UNIQUE,
    provider_token_hash TEXT NOT NULL,
    amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
    currency TEXT NOT NULL DEFAULT 'NGN',
    environment TEXT NOT NULL DEFAULT 'test',
    state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'paid', 'failed')),
    paid_at TIMESTAMPTZ,
    verified_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (order_id)
);

CREATE TABLE event_ticket (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id UUID NOT NULL UNIQUE REFERENCES event_ticket_order(id),
    event_id UUID NOT NULL REFERENCES event_session(id),
    attendee_ref TEXT NOT NULL,
    ticket_code TEXT NOT NULL UNIQUE,
    issued_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_event_ticket_event ON event_ticket(event_id);

-- Provider callbacks are recorded once per attempt and event key so replays
-- cannot double-issue or double-fail a payment.
CREATE TABLE event_provider_event (
    id BIGSERIAL PRIMARY KEY,
    attempt_id UUID NOT NULL REFERENCES event_payment_attempt(id),
    event_key TEXT NOT NULL,
    event_type TEXT NOT NULL,
    payload JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (attempt_id, event_key)
);

-- migrate:down

DROP TABLE event_provider_event;
DROP TABLE event_ticket;
DROP TABLE event_payment_attempt;

ALTER TABLE event_ticket_order
    DROP CONSTRAINT event_ticket_order_reference_key,
    DROP COLUMN updated_at,
    DROP COLUMN confirmed_at,
    DROP COLUMN payment_url,
    DROP COLUMN payment_state,
    DROP COLUMN reference;
