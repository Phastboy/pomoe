-- migrate:up
DELETE FROM operator_session WHERE oidc_iss IS NULL;
ALTER TABLE operator_session ALTER COLUMN oidc_iss SET NOT NULL, ALTER COLUMN oidc_sub SET NOT NULL;
ALTER TABLE staff DROP COLUMN password_hash;
DELETE FROM staff_oidc_pending WHERE staff_id IS NOT NULL;
ALTER TABLE staff_oidc_pending DROP COLUMN staff_id, DROP COLUMN return_to;

-- migrate:down
ALTER TABLE staff ADD COLUMN password_hash TEXT;
DELETE FROM staff_oidc_pending;
ALTER TABLE staff_oidc_pending
  ADD COLUMN staff_id UUID REFERENCES staff(id) ON DELETE CASCADE,
  ADD COLUMN return_to TEXT NOT NULL CHECK (char_length(return_to) BETWEEN 1 AND 1000);
ALTER TABLE operator_session ALTER COLUMN oidc_iss DROP NOT NULL, ALTER COLUMN oidc_sub DROP NOT NULL;
