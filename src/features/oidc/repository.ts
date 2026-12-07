import type { SQL } from 'bun'
import type { OidcPending, OidcStore } from './contracts'

/** Issuer-scoped subjects are durable; the provider email is display metadata only. */
export function postgresOidcStore(db: SQL): OidcStore {
  return {
    async createPending(pending: OidcPending) {
      await db`DELETE FROM staff_oidc_pending WHERE expires_at < now()`
      await db`INSERT INTO staff_oidc_pending
        (state, code_verifier, nonce, expires_at)
        VALUES (${pending.state}, ${pending.verifier}, ${pending.nonce}, ${pending.expiresAt})`
    },
    async consumePending(state: string) {
      const [row] = await db<{
        state: string; code_verifier: string; nonce: string; expires_at: Date
      }[]>`DELETE FROM staff_oidc_pending WHERE state = ${state} AND expires_at > now()
        RETURNING state, code_verifier, nonce, expires_at`
      if (!row) return null
      return {
        state: row.state, verifier: row.code_verifier, nonce: row.nonce,
        expiresAt: row.expires_at,
      }
    },
    async link({ iss, sub, staffId, email }) {
      return db.begin(async tx => {
        const [inserted] = await tx<{ staff_id: string }[]>`
          INSERT INTO staff_oidc_link (iss, sub, staff_id, email)
          VALUES (${iss}, ${sub}, ${staffId}, ${email})
          ON CONFLICT DO NOTHING RETURNING staff_id`
        if (inserted) return 'ok'
        // After a concurrent insert wins either uniqueness check, only the
        // exact same subject and staff pair is a successful retry.
        const [existing] = await tx<{ staff_id: string }[]>`
          SELECT staff_id FROM staff_oidc_link WHERE iss = ${iss} AND sub = ${sub} AND staff_id = ${staffId}`
        return existing ? 'ok' : 'conflict'
      })
    },
  }
}
