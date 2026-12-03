-- migrate:up

-- Hold writers lock the event_session row before counting the live allocations.
CREATE TABLE event_ticket_order (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id UUID NOT NULL REFERENCES event_session(id),
    buyer_ref TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    proof_hash TEXT NOT NULL,
    amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
    state TEXT NOT NULL DEFAULT 'held' CHECK (state IN ('held', 'issued', 'cancelled', 'reconciliation')),
    hold_expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (buyer_ref, idempotency_key)
);

CREATE INDEX idx_event_ticket_order_inventory ON event_ticket_order(event_id, state, hold_expires_at);

-- migrate:down

DROP TABLE event_ticket_order;
