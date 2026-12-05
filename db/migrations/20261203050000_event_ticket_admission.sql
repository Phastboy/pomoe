-- migrate:up

CREATE TABLE event_ticket_admission (
    ticket_id UUID PRIMARY KEY REFERENCES event_ticket(id),
    admitted_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

-- migrate:down

DROP TABLE event_ticket_admission;
