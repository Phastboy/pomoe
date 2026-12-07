# Grant first-time Pomoe operator access

Register Pomoe as a client of the shared Your ID issuer, set the four
`POMOE_OIDC_*` client settings from `.env.example`, and apply the startup
migrations to the target Pomoe database.

1. Ask the operator to sign in to Your ID with their intended email. They can
   create a Your ID account through the email verification flow. Pomoe shows
   **Workspace access required** until a platform administrator grants access.
2. After approving the operator, resolve their verified account in the same
   Your ID issuer configured for Pomoe. In the trusted issuer database, look up
   `issuer.users.id` using a parameterized query for the verified email and
   require `email_verified_at IS NOT NULL`. The ID is the OIDC subject.
3. From a trusted admin shell with the target Pomoe deployment environment,
   including an explicit `DATABASE_URL`, run:

   ```sh
   bun --no-env-file scripts/provision-operator.ts \
     'your-id-subject' 'owner@example.com' 'Owner Name' 'Workspace Name'
   ```

4. Ask the operator to sign in again at Pomoe using that Your ID account.

The command creates an approved workspace and passwordless owner atomically.
It refuses an existing staff email or issuer subject. Keep
`POMOE_OIDC_MIGRATION_ENABLED` disabled for first-time owners. That flag is only
for linking legacy Pomoe staff who already have a password.
