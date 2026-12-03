-- migrate:up

ALTER TABLE resource
    ADD COLUMN discovery_label TEXT,
    ADD COLUMN discovery_latitude DOUBLE PRECISION,
    ADD COLUMN discovery_longitude DOUBLE PRECISION,
    ADD COLUMN discovery_precision TEXT CHECK (discovery_precision IN ('exact', 'approximate')),
    ADD CONSTRAINT resource_discovery_point_check CHECK (
        (
            discovery_label IS NULL
            AND discovery_latitude IS NULL
            AND discovery_longitude IS NULL
            AND discovery_precision IS NULL
        ) OR (
            discovery_label IS NOT NULL
            AND length(btrim(discovery_label)) BETWEEN 1 AND 300
            AND discovery_latitude IS NOT NULL
            AND discovery_latitude >= -90 AND discovery_latitude <= 90
            AND discovery_longitude IS NOT NULL
            AND discovery_longitude >= -180 AND discovery_longitude <= 180
            AND discovery_precision IS NOT NULL
        )
    );

-- migrate:down

ALTER TABLE resource
    DROP CONSTRAINT IF EXISTS resource_discovery_point_check,
    DROP COLUMN IF EXISTS discovery_precision,
    DROP COLUMN IF EXISTS discovery_longitude,
    DROP COLUMN IF EXISTS discovery_latitude,
    DROP COLUMN IF EXISTS discovery_label;
