-- migrate:up

-- Concurrency invariant: every writer that inserts into `occupancy` first takes
-- `SELECT ... FOR UPDATE` on the owning `resource` row in the same transaction.
-- Reservation holds and operator blocks therefore serialize per resource before
-- the overlap check, which prevents double booking without requiring the
-- btree_gist contrib extension. Range (GiST) indexes below keep the overlap
-- reads bounded; they are not the correctness mechanism.
-- `gen_random_uuid()` is built into supported PostgreSQL releases.

CREATE TABLE operator (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    display_name  TEXT NOT NULL,
    approved      BOOLEAN NOT NULL DEFAULT FALSE,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE staff (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email         TEXT NOT NULL UNIQUE,
    display_name  TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT staff_email_folded CHECK (email = lower(email))
);

CREATE TABLE membership (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    operator_id UUID NOT NULL REFERENCES operator(id) ON DELETE CASCADE,
    staff_id    UUID NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
    role        TEXT NOT NULL CHECK (role IN ('owner', 'manager', 'front_desk')),
    revoked_at  TIMESTAMPTZ,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (operator_id, staff_id)
);

CREATE TABLE operator_session (
    token_hash   TEXT PRIMARY KEY,
    staff_id     UUID NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
    operator_id  UUID NOT NULL REFERENCES operator(id) ON DELETE CASCADE,
    csrf_token   TEXT NOT NULL,
    expires_at   TIMESTAMPTZ NOT NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_operator_session_staff ON operator_session(staff_id);

CREATE TABLE property (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    operator_id          UUID NOT NULL REFERENCES operator(id) ON DELETE CASCADE,
    name                 TEXT NOT NULL,
    city                 TEXT NOT NULL,
    time_zone            TEXT NOT NULL,
    public_location      TEXT NOT NULL,
    arrival_address      TEXT NOT NULL,
    arrival_instructions TEXT NOT NULL,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_property_operator ON property(operator_id);

CREATE TABLE resource (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    operator_id       UUID NOT NULL REFERENCES operator(id) ON DELETE CASCADE,
    property_id       UUID NOT NULL REFERENCES property(id) ON DELETE CASCADE,
    kind              TEXT NOT NULL CHECK (kind IN ('venue', 'stay')),
    title             TEXT NOT NULL,
    description       TEXT NOT NULL DEFAULT '',
    capacity          INTEGER NOT NULL CHECK (capacity > 0 AND capacity <= 10000),
    photo_urls        TEXT[] NOT NULL DEFAULT '{}',
    accessibility     TEXT NOT NULL DEFAULT '',
    publication_state TEXT NOT NULL DEFAULT 'draft' CHECK (publication_state IN ('draft', 'published')),
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_resource_operator ON resource(operator_id);
CREATE INDEX idx_resource_public ON resource(kind, title) WHERE publication_state = 'published';

CREATE TABLE resource_rate (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    resource_id UUID NOT NULL REFERENCES resource(id) ON DELETE CASCADE,
    version     INTEGER NOT NULL CHECK (version > 0),
    price_minor INTEGER NOT NULL CHECK (price_minor > 0),
    currency    CHAR(3) NOT NULL DEFAULT 'NGN' CHECK (currency = 'NGN'),
    basis       TEXT NOT NULL CHECK (basis IN ('hour', 'night')),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (resource_id, version)
);
CREATE INDEX idx_resource_rate_current ON resource_rate(resource_id, version DESC);

CREATE TABLE resource_block (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    operator_id UUID NOT NULL REFERENCES operator(id) ON DELETE CASCADE,
    resource_id UUID NOT NULL REFERENCES resource(id) ON DELETE CASCADE,
    reason      TEXT NOT NULL,
    venue_period TSTZRANGE,
    stay_period  DATERANGE,
    created_by  UUID REFERENCES staff(id),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK ((venue_period IS NOT NULL) <> (stay_period IS NOT NULL)),
    CHECK (NOT isempty(COALESCE(venue_period, 'empty'::tstzrange)) OR NOT isempty(COALESCE(stay_period, 'empty'::daterange)))
);

CREATE TABLE quote (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    resource_id  UUID NOT NULL REFERENCES resource(id) ON DELETE CASCADE,
    kind         TEXT NOT NULL CHECK (kind IN ('venue', 'stay')),
    guest_count  INTEGER NOT NULL CHECK (guest_count > 0),
    starts_at    TIMESTAMPTZ,
    ends_at      TIMESTAMPTZ,
    check_in     DATE,
    check_out    DATE,
    time_zone    TEXT NOT NULL,
    rate_id      UUID NOT NULL REFERENCES resource_rate(id),
    rate_version INTEGER NOT NULL,
    amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
    currency     CHAR(3) NOT NULL CHECK (currency = 'NGN'),
    breakdown    JSONB NOT NULL,
    expires_at   TIMESTAMPTZ NOT NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (
        (kind = 'venue' AND starts_at IS NOT NULL AND ends_at IS NOT NULL AND check_in IS NULL AND check_out IS NULL)
        OR
        (kind = 'stay' AND check_in IS NOT NULL AND check_out IS NOT NULL AND starts_at IS NULL AND ends_at IS NULL)
    )
);

CREATE TABLE reservation (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    reference           TEXT NOT NULL UNIQUE,
    quote_id            UUID NOT NULL REFERENCES quote(id),
    resource_id         UUID NOT NULL REFERENCES resource(id),
    operator_id         UUID NOT NULL REFERENCES operator(id),
    kind                TEXT NOT NULL CHECK (kind IN ('venue', 'stay')),
    buyer_ref           TEXT NOT NULL,
    proof_hash          TEXT NOT NULL,
    guest_name          TEXT,
    guest_count         INTEGER NOT NULL,
    starts_at           TIMESTAMPTZ,
    ends_at             TIMESTAMPTZ,
    check_in            DATE,
    check_out           DATE,
    time_zone           TEXT NOT NULL,
    rate_id             UUID NOT NULL REFERENCES resource_rate(id),
    rate_version        INTEGER NOT NULL,
    amount_minor        INTEGER NOT NULL CHECK (amount_minor > 0),
    currency            CHAR(3) NOT NULL CHECK (currency = 'NGN'),
    policy_snapshot     JSONB NOT NULL,
    inventory_state     TEXT NOT NULL DEFAULT 'held'
        CHECK (inventory_state IN ('held', 'confirmed', 'cancelled', 'reconciliation', 'completed')),
    payment_state       TEXT NOT NULL DEFAULT 'pending'
        CHECK (payment_state IN ('pending', 'paid', 'failed', 'unknown')),
    fulfilment_state    TEXT NOT NULL DEFAULT 'awaiting_payment'
        CHECK (fulfilment_state IN ('awaiting_payment', 'confirmed', 'cancelled', 'blocked', 'arrived')),
    refund_state        TEXT NOT NULL DEFAULT 'none'
        CHECK (refund_state IN ('none', 'requested', 'processing', 'refunded', 'needs_attention')),
    hold_expires_at     TIMESTAMPTZ NOT NULL,
    confirmed_at        TIMESTAMPTZ,
    cancelled_at        TIMESTAMPTZ,
    cancellation_reason TEXT,
    arrived_at          TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (
        (kind = 'venue' AND starts_at IS NOT NULL AND ends_at IS NOT NULL AND check_in IS NULL AND check_out IS NULL)
        OR
        (kind = 'stay' AND check_in IS NOT NULL AND check_out IS NOT NULL AND starts_at IS NULL AND ends_at IS NULL)
    )
);
CREATE INDEX idx_reservation_operator_created ON reservation(operator_id, created_at DESC);
CREATE INDEX idx_reservation_resource ON reservation(resource_id, created_at DESC);
CREATE INDEX idx_reservation_buyer ON reservation(buyer_ref);

CREATE TABLE payment_attempt (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    reservation_id      UUID NOT NULL UNIQUE REFERENCES reservation(id) ON DELETE CASCADE,
    provider            TEXT NOT NULL DEFAULT 'simulated',
    provider_reference  TEXT NOT NULL UNIQUE,
    return_url          TEXT NOT NULL,
    amount_minor        INTEGER NOT NULL,
    currency            CHAR(3) NOT NULL,
    environment         TEXT NOT NULL DEFAULT 'test' CHECK (environment = 'test'),
    state               TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'paid', 'failed')),
    provider_token_hash TEXT NOT NULL,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    paid_at             TIMESTAMPTZ,
    verified_at         TIMESTAMPTZ
);

CREATE TABLE provider_event (
    id         BIGSERIAL PRIMARY KEY,
    attempt_id UUID NOT NULL REFERENCES payment_attempt(id) ON DELETE CASCADE,
    event_key  TEXT NOT NULL,
    event_type TEXT NOT NULL,
    payload    JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (attempt_id, event_key)
);

CREATE TABLE occupancy (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    resource_id    UUID NOT NULL REFERENCES resource(id) ON DELETE CASCADE,
    kind           TEXT NOT NULL CHECK (kind IN ('hold', 'reservation', 'block')),
    reservation_id UUID REFERENCES reservation(id) ON DELETE CASCADE,
    block_id       UUID REFERENCES resource_block(id) ON DELETE CASCADE,
    venue_period   TSTZRANGE,
    stay_period    DATERANGE,
    expires_at     TIMESTAMPTZ,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK ((venue_period IS NOT NULL) <> (stay_period IS NOT NULL)),
    CHECK (kind <> 'hold' OR (reservation_id IS NOT NULL AND expires_at IS NOT NULL)),
    CHECK (kind <> 'reservation' OR (reservation_id IS NOT NULL AND expires_at IS NULL)),
    CHECK (kind <> 'block' OR (block_id IS NOT NULL AND reservation_id IS NULL AND expires_at IS NULL))
);
CREATE INDEX idx_occupancy_venue_period ON occupancy USING gist (venue_period);
CREATE INDEX idx_occupancy_stay_period ON occupancy USING gist (stay_period);
CREATE INDEX idx_occupancy_expiry ON occupancy(expires_at) WHERE kind = 'hold';
CREATE INDEX idx_occupancy_reservation ON occupancy(reservation_id);

CREATE TABLE operator_payout (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    reservation_id UUID NOT NULL UNIQUE REFERENCES reservation(id) ON DELETE CASCADE,
    operator_id    UUID NOT NULL REFERENCES operator(id),
    amount_minor   INTEGER NOT NULL,
    currency       CHAR(3) NOT NULL,
    state          TEXT NOT NULL DEFAULT 'paid' CHECK (state IN ('paid', 'reversed')),
    paid_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE refund_request (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    reservation_id          UUID NOT NULL UNIQUE REFERENCES reservation(id) ON DELETE CASCADE,
    original_payment_ref    TEXT NOT NULL,
    amount_minor            INTEGER NOT NULL,
    currency                CHAR(3) NOT NULL,
    reason                  TEXT NOT NULL,
    state                   TEXT NOT NULL DEFAULT 'requested'
        CHECK (state IN ('requested', 'processing', 'refunded', 'needs_attention')),
    attempts                INTEGER NOT NULL DEFAULT 0,
    provider_evidence       JSONB,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at            TIMESTAMPTZ
);
CREATE INDEX idx_refund_state ON refund_request(state, created_at);

CREATE TABLE audit_event (
    id             BIGSERIAL PRIMARY KEY,
    operator_id    UUID NOT NULL REFERENCES operator(id) ON DELETE CASCADE,
    actor_staff_id UUID REFERENCES staff(id),
    actor_role     TEXT,
    action         TEXT NOT NULL,
    target_type    TEXT NOT NULL,
    target_id      UUID,
    reason         TEXT,
    detail         JSONB NOT NULL DEFAULT '{}',
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_audit_operator_created ON audit_event(operator_id, created_at DESC);
CREATE INDEX idx_audit_target ON audit_event(target_type, target_id);

CREATE TABLE idempotency_key (
    scope        TEXT NOT NULL,
    key          TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    response     JSONB,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (scope, key)
);

-- migrate:down

DROP TABLE IF EXISTS idempotency_key;
DROP TABLE IF EXISTS audit_event;
DROP TABLE IF EXISTS refund_request;
DROP TABLE IF EXISTS operator_payout;
DROP TABLE IF EXISTS occupancy;
DROP TABLE IF EXISTS provider_event;
DROP TABLE IF EXISTS payment_attempt;
DROP TABLE IF EXISTS reservation;
DROP TABLE IF EXISTS quote;
DROP TABLE IF EXISTS resource_block;
DROP TABLE IF EXISTS resource_rate;
DROP TABLE IF EXISTS resource;
DROP TABLE IF EXISTS property;
DROP TABLE IF EXISTS operator_session;
DROP TABLE IF EXISTS membership;
DROP TABLE IF EXISTS staff;
DROP TABLE IF EXISTS operator;
