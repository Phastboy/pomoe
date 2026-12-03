import type { SQL } from 'bun'
import { Elysia } from 'elysia'
import type { Config } from '../../config'
import { ApiError, apiErrorResponse } from '../../errors'
import { json } from '../../html'
import { hashToken } from '../auth'
import { readJson, requireService, stringField } from '../booking'

type Order = {
  id: string
  event_id: string
  proof_hash: string
  amount_minor: number
  state: 'held' | 'issued' | 'cancelled' | 'reconciliation'
  hold_expires_at: Date
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const proofPattern = /^[A-Za-z0-9_-]{43,128}$/

function receipt(order: Order) {
  return {
    id: order.id,
    eventId: order.event_id,
    state: order.state === 'held' && order.hold_expires_at.getTime() <= Date.now() ? 'expired' : order.state,
    amountMinor: order.amount_minor,
    currency: 'NGN' as const,
    holdExpiresAt: order.hold_expires_at.toISOString(),
  }
}

export function eventInventory(db: SQL, config: Config) {
  return new Elysia({ name: 'event-ticket-orders' })
    .onError(({ error }) => apiErrorResponse(error))
    .post('/api/v1/haven/sandbox/events/:eventId/orders', async ({ request, params }) => {
      requireService(request, config)
      if (!uuidPattern.test(params.eventId)) throw new ApiError(404, 'EVENT_NOT_FOUND', 'Event unavailable.')
      const body = await readJson(request)
      const buyer = stringField(body, 'buyerRef', { max: 128 })
      const key = stringField(body, 'idempotencyKey', { max: 128 })
      const proof = stringField(body, 'proof', { max: 128 })
      const amount = body.amountMinor
      if (!proofPattern.test(proof) || typeof amount !== 'number' || !Number.isInteger(amount) || amount < 1)
        throw new ApiError(422, 'INVALID_ORDER', 'A booking proof and an accepted ticket price are required.')
      const hash = hashToken(proof)

      function retry(order: Order) {
        if (order.event_id !== params.eventId.toLowerCase() || order.amount_minor !== amount || order.proof_hash !== hash)
          throw new ApiError(409, 'ORDER_CONFLICT', 'This request key is already bound to another order.')
        return json({ order: receipt(order) })
      }

      return db.begin(async tx => {
        const [event] = await tx<{ id: string; capacity: number; price_minor: number; available: boolean; starts_at: Date }[]>`
          SELECT e.id, e.capacity, e.price_minor, e.starts_at,
            (o.approved AND e.publication_state = 'published' AND e.starts_at > now()) AS available
          FROM event_session e JOIN operator o ON o.id = e.operator_id
          WHERE e.id = ${params.eventId}::uuid FOR UPDATE OF e
        `
        const [prior] = await tx<Order[]>`
          SELECT * FROM event_ticket_order WHERE buyer_ref = ${buyer} AND idempotency_key = ${key}
        `
        if (prior) return retry(prior)
        if (!event?.available) throw new ApiError(404, 'EVENT_NOT_FOUND', 'Event unavailable.')
        if (event.price_minor !== amount)
          throw new ApiError(409, 'PRICE_CHANGED', 'The ticket price changed. Review the current price.')
        const [inventory] = await tx<{ allocated: number }[]>`
          SELECT count(*)::int AS allocated FROM event_ticket_order WHERE event_id = ${event.id}::uuid
            AND (state = 'issued' OR (state = 'held' AND hold_expires_at > now()))
        `
        if (inventory!.allocated >= event.capacity) throw new ApiError(409, 'SOLD_OUT', 'All spots are currently allocated.')
        const [held] = await tx<Order[]>`
          INSERT INTO event_ticket_order (event_id, buyer_ref, idempotency_key, proof_hash, amount_minor, hold_expires_at)
          VALUES (${event.id}::uuid, ${buyer}, ${key}, ${hash}, ${event.price_minor},
            least(${event.starts_at}, now() + ${config.holdMinutes} * interval '1 minute'))
          ON CONFLICT (buyer_ref, idempotency_key) DO NOTHING RETURNING *
        `
        if (held) return json({ order: receipt(held) }, 201)
        const [existing] = await tx<Order[]>`
          SELECT * FROM event_ticket_order WHERE buyer_ref = ${buyer} AND idempotency_key = ${key}
        `
        return retry(existing!)
      })
    })
    .get('/api/v1/haven/sandbox/event-orders/:id', async ({ request, params }) => {
      requireService(request, config)
      const proof = request.headers.get('x-event-order-proof') ?? ''
      if (!uuidPattern.test(params.id) || !proofPattern.test(proof))
        throw new ApiError(404, 'ORDER_NOT_FOUND', 'Event order unavailable.')
      const [order] = await db<Order[]>`
        SELECT * FROM event_ticket_order WHERE id = ${params.id}::uuid AND proof_hash = ${hashToken(proof)}
      `
      if (!order) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Event order unavailable.')
      return json({ order: receipt(order) })
    })
}
