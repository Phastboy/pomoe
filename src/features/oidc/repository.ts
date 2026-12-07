import type { SQL } from 'bun'
import type { OidcPending, OidcStore } from './contracts'

/** Issuer-scoped subjects are durable; the provider email is display metadata only. */
export function postgresOidcStore(db: SQL): OidcStore {
  return {
    async createPending(pending: OidcPending) {
      await db`DELETE FROM staff_oidc_pending WHERE expires_at < now()`
      await db`INSERT INTO staff_oidc_pending
        (state, code_verifier, nonce, staff_id, return_to, expires_at)
        VALUES (${pending.state}, ${pending.verifier}, ${pending.nonce}, ${pending.staffId},
          ${pending.returnTo}, ${pending.expiresAt})`
    },
    async consumePending(state: string) {
      const [row] = await db<{
        state: string; code_verifier: string; nonce: string; staff_id: string | null; return_to: string
      }[]>`DELETE FROM staff_oidc_pending WHERE state = ${state} AND expires_at > now()
        RETURNING state, code_verifier, nonce, staff_id, return_to`
      if (!row) return null
      return {
        state: row.state, verifier: row.code_verifier, nonce: row.nonce,
        staffId: row.staff_id, returnTo: row.return_to, expiresAt: new Date(),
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
    async unlink(staffId, iss) {
      await db`DELETE FROM staff_oidc_link WHERE staff_id = ${staffId} AND iss = ${iss}`
    },
  }
}
