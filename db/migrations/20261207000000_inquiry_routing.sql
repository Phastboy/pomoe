-- migrate:up
-- Operator-owned inquiry routing. An operator selects one active staff member
-- to receive Haven listing inquiries. The durable recipient identity is the
-- issuer-scoped subject from the shared sign-in provider; email is metadata.
CREATE TABLE staff_oidc_link (
    iss       TEXT NOT NULL CHECK (char_length(iss) BETWEEN 1 AND 1000),
    sub       TEXT NOT NULL CHECK (char_length(sub) BETWEEN 1 AND 255),
    staff_id  UUID NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
    email     TEXT NOT NULL CHECK (char_length(email) BETWEEN 1 AND 254),
    linked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (iss, sub),
    UNIQUE (iss, staff_id)
);

CREATE TABLE staff_oidc_pending (
    state         TEXT PRIMARY KEY CHECK (char_length(state) BETWEEN 1 AND 255),
    code_verifier TEXT NOT NULL CHECK (char_length(code_verifier) BETWEEN 43 AND 128),
    nonce         TEXT NOT NULL CHECK (char_length(nonce) BETWEEN 1 AND 255),
    staff_id      UUID NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
    return_to     TEXT NOT NULL CHECK (char_length(return_to) BETWEEN 1 AND 1000),
    expires_at    TIMESTAMPTZ NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_staff_oidc_pending_expiry ON staff_oidc_pending(expires_at);

ALTER TABLE operator
    ADD COLUMN inquiry_recipient_staff_id UUID REFERENCES staff(id) ON DELETE SET NULL;

-- migrate:down
ALTER TABLE operator DROP COLUMN inquiry_recipient_staff_id;
DROP TABLE staff_oidc_pending;
DROP TABLE staff_oidc_link;
