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

The command creates an approved workspace and its owner atomically. It refuses
an existing staff email or issuer subject.

## Existing staff

Existing staff with a Your ID link sign in as usual. For an unlinked staff
member, verify the Your ID identity using step 2, then use the existing Pomoe
staff UUID to link the identity from the same trusted admin shell:

```sh
bun --no-env-file scripts/link-staff.ts   'pomoe-staff-uuid' 'your-id-subject' 'staff@example.com'
```

This attaches the identity to the existing staff account and its memberships.
Your ID is the only operator sign-in. The deployment migration deletes legacy
password hashes and sessions that were issued through Pomoe's local sign-in.
