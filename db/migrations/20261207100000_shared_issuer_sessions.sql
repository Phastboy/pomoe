-- migrate:up
-- A null staff ID starts a regular sign-in. Linking still binds the pending
-- interaction to the currently authenticated staff member.
ALTER TABLE staff_oidc_pending ALTER COLUMN staff_id DROP NOT NULL;

-- Existing password sessions remain identifiable during the linking window.
-- Deleting an issuer link also invalidates the sessions issued from it.
ALTER TABLE operator_session
    ADD COLUMN oidc_iss TEXT,
    ADD COLUMN oidc_sub TEXT,
    ADD CONSTRAINT operator_session_oidc_link
      FOREIGN KEY (oidc_iss, oidc_sub) REFERENCES staff_oidc_link (iss, sub)
      MATCH FULL ON DELETE CASCADE;

CREATE INDEX idx_operator_session_oidc_link ON operator_session(oidc_iss, oidc_sub)
    WHERE oidc_iss IS NOT NULL;

-- migrate:down
DELETE FROM operator_session WHERE oidc_iss IS NOT NULL;
ALTER TABLE operator_session DROP CONSTRAINT operator_session_oidc_link,
    DROP COLUMN oidc_iss, DROP COLUMN oidc_sub;
DELETE FROM staff_oidc_pending WHERE staff_id IS NULL;
ALTER TABLE staff_oidc_pending ALTER COLUMN staff_id SET NOT NULL;
