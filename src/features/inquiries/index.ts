import type { SQL } from 'bun'
import { Elysia } from 'elysia'
import type { Config } from '../../config'
import { ApiError, apiErrorResponse } from '../../errors'
import { json } from '../../html'
import { requireService } from '../booking'

export type InquiryListingKind = 'venue' | 'stay' | 'event'

export type InquiryRoute = {
  operatorId: string
  recipient: { issuer: string; subject: string }
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Resolves the operator-owned recipient from current state. The listing must be
 * published, the operator approved, the recipient still an active member and
 * the recipient identity linked to the shared issuer.
 */
export async function resolveInquiryRoute(
  db: SQL,
  kind: InquiryListingKind,
  id: string,
  issuer: string,
): Promise<InquiryRoute | null> {
  const [row] = kind === 'event'
    ? await db<{ operator_id: string; iss: string; sub: string }[]>`
        SELECT e.operator_id, l.iss, l.sub
        FROM event_session e
        JOIN operator o ON o.id = e.operator_id
        JOIN membership m ON m.operator_id = o.id
          AND m.staff_id = o.inquiry_recipient_staff_id AND m.revoked_at IS NULL
        JOIN staff_oidc_link l ON l.staff_id = m.staff_id AND l.iss = ${issuer}
        WHERE e.id = ${id}::uuid AND e.publication_state = 'published'
          AND e.starts_at > now() AND o.approved
        LIMIT 1`
    : await db<{ operator_id: string; iss: string; sub: string }[]>`
        SELECT r.operator_id, l.iss, l.sub
        FROM resource r
        JOIN operator o ON o.id = r.operator_id
        JOIN membership m ON m.operator_id = o.id
          AND m.staff_id = o.inquiry_recipient_staff_id AND m.revoked_at IS NULL
        JOIN staff_oidc_link l ON l.staff_id = m.staff_id AND l.iss = ${issuer}
        WHERE r.id = ${id}::uuid AND r.kind = ${kind}
          AND r.publication_state = 'published' AND o.approved
        LIMIT 1`
  if (!row) return null
  return { operatorId: row.operator_id, recipient: { issuer: row.iss, subject: row.sub } }
}

/** Trusted server-to-server route endpoint used by Haven. */
export function inquiryRouting(db: SQL, config: Config) {
  return new Elysia({ name: 'inquiry-routing' })
    .onError(({ error }) => apiErrorResponse(error))
    .get('/api/v1/haven/listing-inquiries/route', async ({ request }) => {
      requireService(request, config)
      const url = new URL(request.url)
      const kind = url.searchParams.get('kind') ?? ''
      const id = url.searchParams.get('id') ?? ''
      if ((kind !== 'venue' && kind !== 'stay' && kind !== 'event') || !uuidPattern.test(id))
        throw new ApiError(422, 'INVALID_ROUTE_QUERY', 'A valid listing kind and id are required.')
      const route = config.oidc
        ? await resolveInquiryRoute(db, kind, id, config.oidc.issuer)
        : null
      return json({ route })
    })
}
