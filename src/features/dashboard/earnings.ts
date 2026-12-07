import type { SQL } from 'bun'
import { localDateInZone } from '../../domain/time'

export const statusLabels = {
  verified: 'Verified',
  pending: 'Pending',
  refunded: 'Refunded',
  review: 'Needs review',
  unsuccessful: 'Unsuccessful',
  closed: 'Closed unpaid',
}
export type CheckoutStatus = keyof typeof statusLabels
export type CheckoutRow = {
  id: string; event_id: string | null; kind: 'venue' | 'stay' | 'event'
  reference: string; title: string; day: string; status: CheckoutStatus; amount: string
}

export const workspaceTimeZone = 'Africa/Lagos'
const dayMs = 86_400_000
export function shiftDay(day: string, delta: number) {
  return new Date(Date.parse(day + 'T00:00:00Z') + delta * dayMs).toISOString().slice(0, 10)
}

export function overviewQuery(url: URL, now: Date) {
  const days = url.searchParams.get('days') === '14' ? 14 : 7
  const candidate = url.searchParams.get('status')
  const status = candidate && Object.hasOwn(statusLabels, candidate) ? candidate as CheckoutStatus : null
  const rawPage = Number(url.searchParams.get('page'))
  const page = Number.isSafeInteger(rawPage) && rawPage > 0 && rawPage <= Math.floor(Number.MAX_SAFE_INTEGER / 20) ? rawPage : 1
  const to = localDateInZone(now, workspaceTimeZone)
  const from = shiftDay(to, -days)
  return { days, status, page, from, to, previousFrom: shiftDay(from, -days) }
}

export type OverviewQuery = ReturnType<typeof overviewQuery>
type OverviewRow = {
  daily: { day: string; verified: string; refunded: string; payout: string }[]
  statuses: { status: CheckoutStatus; count: string }[]
  checkouts: CheckoutRow[]
  published: boolean
}

export async function readOverview(db: SQL, operator: string, query: OverviewQuery) {
  const [row] = await db<OverviewRow[]>`
    WITH dates AS (
      SELECT ${query.from}::date::timestamp AT TIME ZONE 'Africa/Lagos' AS current_start,
             ${query.previousFrom}::date::timestamp AT TIME ZONE 'Africa/Lagos' AS previous_start,
             ${query.to}::date::timestamp AT TIME ZONE 'Africa/Lagos' AS period_end
    ), records AS (
      SELECT b.id, NULL::uuid AS event_id, b.kind, b.reference, r.title,
        b.created_at, b.inventory_state AS inventory, b.hold_expires_at,
        CASE WHEN b.payment_state = 'unknown' THEN 'unknown' ELSE COALESCE(a.state, b.payment_state) END AS payment,
        CASE WHEN f.state = 'refunded' THEN 'refunded'
             WHEN f.state = 'needs_attention' THEN 'review'
             WHEN f.state IN ('requested', 'processing') THEN 'pending' END AS refund,
        CASE WHEN a.state = 'paid' THEN a.verified_at END AS verified_at, a.amount_minor AS paid,
        CASE WHEN f.state = 'refunded' THEN f.completed_at END AS refunded_at, f.amount_minor AS refunded,
        CASE WHEN p.state = 'paid' THEN p.paid_at END AS payout_at, p.amount_minor AS payout,
        b.amount_minor AS amount
      FROM reservation b JOIN resource r ON r.id = b.resource_id
      LEFT JOIN payment_attempt a ON a.reservation_id = b.id
      LEFT JOIN refund_request f ON f.reservation_id = b.id
      LEFT JOIN operator_payout p ON p.reservation_id = b.id AND p.operator_id = b.operator_id
      WHERE b.operator_id = ${operator}::uuid
      UNION ALL
      SELECT o.id, e.id, 'event', o.reference, e.title,
        o.created_at, CASE WHEN e.publication_state = 'cancelled' THEN 'cancelled' ELSE o.state END,
        o.hold_expires_at, COALESCE(a.state, o.payment_state),
        CASE f.state WHEN 'processed' THEN 'refunded' WHEN 'failed' THEN 'review' WHEN 'pending' THEN 'pending' END,
        CASE WHEN a.state = 'paid' THEN a.verified_at END, a.amount_minor,
        CASE WHEN f.state = 'processed' THEN f.updated_at END, f.amount_minor,
        a.simulated_payout_at, a.amount_minor, o.amount_minor
      FROM event_session e JOIN event_ticket_order o ON o.event_id = e.id
      LEFT JOIN event_payment_attempt a ON a.order_id = o.id AND a.environment = 'test'
      LEFT JOIN event_refund f ON f.order_id = o.id AND f.payment_id = a.id
      WHERE e.operator_id = ${operator}::uuid
    ), totals AS (
      SELECT (m.at AT TIME ZONE 'Africa/Lagos')::date::text AS day,
        COALESCE(sum(m.amount) FILTER (WHERE m.kind = 'verified'), 0)::text AS verified,
        COALESCE(sum(m.amount) FILTER (WHERE m.kind = 'refunded'), 0)::text AS refunded,
        COALESCE(sum(m.amount) FILTER (WHERE m.kind = 'payout'), 0)::text AS payout
      FROM records r CROSS JOIN dates d
      CROSS JOIN LATERAL (VALUES ('verified', r.verified_at, r.paid),
        ('refunded', r.refunded_at, r.refunded), ('payout', r.payout_at, r.payout)) m(kind, at, amount)
      WHERE m.at >= d.previous_start AND m.at < d.period_end
      GROUP BY day
    ), checkout_status AS (
      SELECT id, event_id, kind, reference, title, created_at,
        (created_at AT TIME ZONE 'Africa/Lagos')::date::text AS day, amount::text,
        CASE WHEN refund IS NOT NULL THEN refund
             WHEN inventory = 'reconciliation' OR payment = 'unknown' THEN 'review'
             WHEN verified_at IS NOT NULL THEN 'verified'
             WHEN payment = 'failed' THEN 'unsuccessful'
             WHEN payment = 'paid' THEN 'pending'
             WHEN inventory = 'cancelled' OR (inventory = 'held' AND hold_expires_at <= now()) THEN 'closed'
             ELSE 'pending' END AS status
      FROM records r CROSS JOIN dates d
      WHERE created_at >= d.current_start AND created_at < d.period_end
    ), status_counts AS (
      SELECT status, count(*)::text AS count FROM checkout_status GROUP BY status
    ), selected AS (
      SELECT * FROM checkout_status WHERE ${query.status}::text IS NULL OR status = ${query.status}::text
      ORDER BY created_at DESC, id DESC, kind ASC LIMIT 20 OFFSET ${(query.page - 1) * 20}
    )
    SELECT
      COALESCE((SELECT jsonb_agg(t ORDER BY day) FROM totals t), '[]'::jsonb) AS daily,
      COALESCE((SELECT jsonb_agg(s) FROM status_counts s), '[]'::jsonb) AS statuses,
      COALESCE((SELECT jsonb_agg(s ORDER BY created_at DESC, id DESC, kind ASC) FROM selected s), '[]'::jsonb) AS checkouts,
      (EXISTS (SELECT 1 FROM resource WHERE operator_id = ${operator}::uuid AND publication_state = 'published') OR
       EXISTS (SELECT 1 FROM event_session WHERE operator_id = ${operator}::uuid AND publication_state = 'published')) AS published`
  return row!
}
