-- migrate:up

ALTER TABLE event_session ADD COLUMN cancellation_reason TEXT;
ALTER TABLE event_payment_attempt ADD COLUMN simulated_payout_at TIMESTAMPTZ;

CREATE TABLE event_refund (
    order_id UUID PRIMARY KEY REFERENCES event_ticket_order(id),
    payment_id UUID NOT NULL UNIQUE REFERENCES event_payment_attempt(id),
    amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
    state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'processed', 'failed')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- migrate:down

DROP TABLE event_refund;
ALTER TABLE event_payment_attempt DROP COLUMN simulated_payout_at;
ALTER TABLE event_session DROP COLUMN cancellation_reason;
