import { randomUUID } from 'node:crypto'
import type { SQL } from 'bun'
import { Elysia } from 'elysia'
import type { Config } from '../../config'
import { ApiError, apiErrorResponse } from '../../errors'
import { escape, json, money, page } from '../../html'
import { hashToken, randomToken } from '../auth'
import { readJson, requireService, stringField } from '../booking'

type Order = {
  id: string
  reference: string
  event_id: string
  buyer_ref: string
  proof_hash: string
  amount_minor: number
  state: 'held' | 'issued' | 'cancelled' | 'reconciliation'
  payment_state: 'pending' | 'paid' | 'failed'
  hold_expires_at: Date
  payment_url: string | null
  confirmed_at: Date | null
}

type Attempt = {
  id: string
  order_id: string
  provider_reference: string
  provider_token_hash: string
  amount_minor: number
  currency: string
  environment: string
  state: 'pending' | 'paid' | 'failed'
  paid_at: Date | null
  verified_at: Date | null
  return_url?: string
}

type Ticket = {
  id: string
  order_id: string
  event_id: string
  ticket_code: string
  issued_at: Date
}

type PaymentRow = Attempt & { active_hold: boolean; event_title: string; order_reference: string; event_return_url: string; publication_state: string }

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const proofPattern = /^[A-Za-z0-9_-]{43,128}$/

function receipt(order: Order) {
  return {
    id: order.id,
    reference: order.reference,
    eventId: order.event_id,
    state: order.state === 'held' && order.hold_expires_at.getTime() <= Date.now() ? 'expired' : order.state,
    amountMinor: order.amount_minor,
    currency: 'NGN' as const,
    holdExpiresAt: order.hold_expires_at.toISOString(),
    paymentState: order.payment_state,
    confirmedAt: order.confirmed_at?.toISOString() ?? null,
  }
}

function paymentPayload(attempt: Attempt, config: Config) {
  return {
    id: attempt.id,
    provider: 'simulated' as const,
    providerReference: attempt.provider_reference,
    state: attempt.state,
    amountMinor: attempt.amount_minor,
    currency: attempt.currency,
    environment: attempt.environment,
    paidAt: attempt.paid_at?.toISOString() ?? null,
    verifiedAt: attempt.verified_at?.toISOString() ?? null,
    checkoutUrl: new URL(`/sandbox/event-pay/${attempt.id}`, config.publicUrl).href,
  }
}

function ticketPayload(ticket: Ticket) {
  return {
    id: ticket.id,
    orderId: ticket.order_id,
    eventId: ticket.event_id,
    code: ticket.ticket_code,
    issuedAt: ticket.issued_at.toISOString(),
  }
}

async function ticketFor(tx: SQL, orderId: string): Promise<Ticket | undefined> {
  const [ticket] = await tx<Ticket[]>`SELECT * FROM event_ticket WHERE order_id = ${orderId}::uuid`
  return ticket
}

async function syncOrder(tx: SQL, order: Order, config: Config) {
  // Allocation and issuance serialize on the same event, including at expiry.
  const [event] = await tx<{ publication_state: string; cancellation_reason: string | null }[]>`
    SELECT publication_state, cancellation_reason FROM event_session WHERE id = ${order.event_id}::uuid FOR UPDATE`
  const [attempt] = await tx<Attempt[]>`
    SELECT * FROM event_payment_attempt WHERE order_id = ${order.id}::uuid FOR UPDATE
  `
  if (event?.publication_state === 'cancelled') {
    const [refund] = await tx<{ state: string; amount_minor: number }[]>`
      SELECT state, amount_minor FROM event_refund WHERE order_id = ${order.id}::uuid`
    return {
      order: receipt({ ...order, state: 'cancelled', payment_state: attempt?.state ?? order.payment_state }),
      payment: attempt ? paymentPayload(attempt, config) : null,
      ticket: null,
      cancellationReason: event.cancellation_reason,
      refund: refund ? { state: refund.state, amountMinor: refund.amount_minor } : null,
    }
  }
  let ticket = await ticketFor(tx, order.id)
  if (attempt?.state === 'paid') {
    await tx`UPDATE event_payment_attempt SET verified_at = COALESCE(verified_at, now())
      WHERE id = ${attempt.id}::uuid`
    if (!ticket) {
      const [deadline] = await tx<{ active: boolean }[]>`
        SELECT ${order.hold_expires_at}::timestamptz > clock_timestamp() AS active`
      if (order.state === 'held' && deadline?.active) {
        const ticketCode = 'TKT-' + randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase()
        const [issued] = await tx<Ticket[]>`
          INSERT INTO event_ticket (order_id, event_id, attendee_ref, ticket_code)
          VALUES (${order.id}::uuid, ${order.event_id}::uuid, ${order.buyer_ref}, ${ticketCode})
          ON CONFLICT (order_id) DO NOTHING RETURNING *
        `
        ticket = issued ?? await ticketFor(tx, order.id)
        if (ticket) {
          await tx`UPDATE event_payment_attempt SET simulated_payout_at = COALESCE(simulated_payout_at, now())
            WHERE id = ${attempt.id}::uuid`
          await tx`UPDATE event_ticket_order SET state = 'issued', payment_state = 'paid',
            confirmed_at = COALESCE(confirmed_at, now()), updated_at = now()
            WHERE id = ${order.id}::uuid`
          await tx`INSERT INTO audit_event (operator_id, action, target_type, target_id, detail)
            SELECT e.operator_id, 'event.ticket_issued', 'event_ticket_order', ${order.id}::uuid,
              ${tx.json({ reference: order.reference, ticketId: ticket.id })}::jsonb
            FROM event_session e WHERE e.id = ${order.event_id}::uuid`
        }
      } else if (order.state !== 'reconciliation') {
        // A verified payment that cannot keep its original spot never displaces
        // another attendee. Keep the money visible and route it to reconciliation.
        await tx`UPDATE event_ticket_order SET state = 'reconciliation', payment_state = 'paid',
          updated_at = now() WHERE id = ${order.id}::uuid`
        await tx`INSERT INTO audit_event (operator_id, action, target_type, target_id, detail)
          SELECT e.operator_id, 'event.payment_reconciliation_required', 'event_ticket_order',
            ${order.id}::uuid, ${tx.json({ reference: order.reference })}::jsonb
          FROM event_session e WHERE e.id = ${order.event_id}::uuid`
      }
    } else {
      await tx`UPDATE event_ticket_order SET payment_state = 'paid', updated_at = now()
        WHERE id = ${order.id}::uuid AND payment_state <> 'paid'`
    }
  } else if (attempt?.state === 'failed') {
    await tx`UPDATE event_ticket_order SET payment_state = 'failed', updated_at = now()
      WHERE id = ${order.id}::uuid AND payment_state = 'pending'`
  }
  const [fresh] = await tx<Order[]>`SELECT * FROM event_ticket_order WHERE id = ${order.id}::uuid`
  const [freshAttempt] = await tx<Attempt[]>`
    SELECT * FROM event_payment_attempt WHERE order_id = ${order.id}::uuid
  `
  ticket = await ticketFor(tx, order.id)
  return {
    order: receipt(fresh!),
    payment: freshAttempt ? paymentPayload(freshAttempt, config) : null,
    ticket: ticket ? ticketPayload(ticket) : null,
  }
}

function returnToHaven(returnUrl: string, orderId: string) {
  const url = new URL(returnUrl)
  url.searchParams.set('booking', orderId)
  return `<p><a class="button secondary" href="${escape(url.href)}">Return to Haven</a></p>`
}

function eventPaymentPage(row: PaymentRow, token: string, message = '', status = 200) {
  if (row.publication_state === 'cancelled') return cancelledPaymentPage(row.event_return_url, row.order_id)
  if (row.state === 'pending' && !row.active_hold)
    return page({
      title: 'Ticket hold unavailable', active: 'none', noindex: true,
      content: `<section class="panel narrow"><h1>Ticket hold unavailable</h1>
        <p>This hold is no longer active. Return to Haven to check your booking.</p>
        ${returnToHaven(row.event_return_url, row.order_id)}</section>`,
    }, 409)
  return page({
    title: 'Simulated event payment',
    active: 'none',
    noindex: true,
    content: `<section class="panel narrow payment-sandbox">
      <p class="eyebrow">Sandbox provider · test environment</p>
      <h1>${escape(row.event_title)}</h1>
      <p class="payment-amount">${escape(money(row.amount_minor, row.currency))}</p>
      <p>Order reference <code>${escape(row.order_reference)}</code></p>
      <p class="muted">This page simulates an external provider. It does not accept live money and the platform cannot use it as proof of identity.</p>
      ${message ? `<div class="alert alert-info" role="status">${escape(message)}</div>` : ''}
      ${row.state === 'pending' ? `<form method="post" action="/sandbox/event-pay/${escape(row.id)}" class="stack">
        <input type="hidden" name="token" value="${escape(token)}">
        <button type="submit" name="action" value="pay" class="button primary">Pay test amount</button>
        <button type="submit" name="action" value="fail" class="button secondary">Simulate failure</button>
      </form>` : `<div class="alert ${row.state === 'paid' ? 'alert-success' : 'alert-error'}">
        <p>Payment ${escape(row.state)}.</p>
      </div>`}
      ${returnToHaven(row.event_return_url, row.order_id)}
    </section>`,
  }, status)
}

function cancelledPaymentPage(returnUrl: string, orderId: string) {
  return page({ title: 'Event cancelled', active: 'none', noindex: true,
    content: `<section class="panel narrow"><h1>Event cancelled</h1>
      <p>Open your booking in Haven for the latest refund status.</p>
      ${returnToHaven(returnUrl, orderId)}</section>` }, 409)
}

async function loadPayment(db: SQL, id: string, config: Config): Promise<PaymentRow | undefined> {
  const [row] = await db<PaymentRow[]>`
    SELECT a.*, (o.state = 'held' AND o.hold_expires_at > clock_timestamp()) AS active_hold,
      e.title AS event_title, e.publication_state, o.reference AS order_reference,
      ${config.eventReturnUrl} AS event_return_url
    FROM event_payment_attempt a
    JOIN event_ticket_order o ON o.id = a.order_id
    JOIN event_session e ON e.id = o.event_id
    WHERE a.id = ${id}::uuid
  `
  return row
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

      async function retry(tx: SQL, order: Order, cancelled: boolean) {
        if (order.event_id !== params.eventId.toLowerCase() || order.amount_minor !== amount || order.proof_hash !== hash)
          throw new ApiError(409, 'ORDER_CONFLICT', 'This request key is already bound to another order.')
        const [attempt] = await tx<Attempt[]>`
          SELECT * FROM event_payment_attempt WHERE order_id = ${order.id}::uuid
        `
        return json({
          order: receipt(cancelled ? { ...order, state: 'cancelled', payment_state: attempt?.state ?? order.payment_state } : order),
          payment: attempt ? paymentPayload(attempt, config) : null,
          ...(!cancelled && order.payment_url ? { paymentUrl: order.payment_url } : {}),
        })
      }

      return db.begin(async tx => {
        const [event] = await tx<{ id: string; capacity: number; price_minor: number; available: boolean; starts_at: Date; cancelled: boolean }[]>`
          SELECT e.id, e.capacity, e.price_minor, e.starts_at, e.publication_state = 'cancelled' AS cancelled,
            (o.approved AND e.publication_state = 'published' AND e.starts_at > now()) AS available
          FROM event_session e JOIN operator o ON o.id = e.operator_id
          WHERE e.id = ${params.eventId}::uuid FOR UPDATE OF e
        `
        const [prior] = await tx<Order[]>`
          SELECT * FROM event_ticket_order WHERE buyer_ref = ${buyer} AND idempotency_key = ${key}
        `
        if (prior) return retry(tx, prior, event?.cancelled ?? false)
        if (!event?.available) throw new ApiError(404, 'EVENT_NOT_FOUND', 'Event unavailable.')
        if (event.price_minor !== amount)
          throw new ApiError(409, 'PRICE_CHANGED', 'The ticket price changed. Review the current price.')
        const [inventory] = await tx<{ allocated: number; buyer_allocated: boolean }[]>`
          WITH cutoff AS MATERIALIZED (SELECT clock_timestamp() AS checked_at)
          SELECT count(*)::int AS allocated, COALESCE(bool_or(buyer_ref = ${buyer}), false) AS buyer_allocated
          FROM event_ticket_order CROSS JOIN cutoff WHERE event_id = ${event.id}::uuid
            AND (state = 'issued' OR (state = 'held' AND hold_expires_at > cutoff.checked_at))
        `
        if (inventory!.buyer_allocated)
          throw new ApiError(409, 'BUYER_ALREADY_ALLOCATED', 'You already have a hold or ticket for this event. Open it in Haven Bookings.')
        if (inventory!.allocated >= event.capacity) throw new ApiError(409, 'SOLD_OUT', 'All spots are currently allocated.')
        const id = randomUUID()
        const reference = 'EV-' + id.replaceAll('-', '').slice(0, 10).toUpperCase()
        const [held] = await tx<Order[]>`
          INSERT INTO event_ticket_order (id, reference, event_id, buyer_ref, idempotency_key, proof_hash,
            amount_minor, hold_expires_at)
          VALUES (${id}::uuid, ${reference}, ${event.id}::uuid, ${buyer}, ${key}, ${hash}, ${event.price_minor},
            least(${event.starts_at}, clock_timestamp() + ${config.holdMinutes} * interval '1 minute'))
          ON CONFLICT (buyer_ref, idempotency_key) DO NOTHING RETURNING *
        `
        if (!held) {
          const [existing] = await tx<Order[]>`
            SELECT * FROM event_ticket_order WHERE buyer_ref = ${buyer} AND idempotency_key = ${key}
          `
          return retry(tx, existing!, event.cancelled)
        }
        const attemptId = randomUUID()
        const providerToken = randomToken()
        const providerReference = 'SIM-' + attemptId.replaceAll('-', '').slice(0, 12).toUpperCase()
        const paymentUrl = new URL(`/sandbox/event-pay/${attemptId}?token=${providerToken}`, config.publicUrl).href
        const [attempt] = await tx<Attempt[]>`
          INSERT INTO event_payment_attempt (id, order_id, provider_reference, provider_token_hash,
            amount_minor, currency, environment)
          VALUES (${attemptId}::uuid, ${held.id}::uuid, ${providerReference}, ${hashToken(providerToken)},
            ${held.amount_minor}, 'NGN', 'test')
          RETURNING *
        `
        const [stored] = await tx<Order[]>`
          UPDATE event_ticket_order SET payment_url = ${paymentUrl}, updated_at = now()
          WHERE id = ${held.id}::uuid RETURNING *
        `
        return json({
          order: receipt(stored!),
          payment: attempt ? paymentPayload(attempt, config) : null,
          paymentUrl,
        }, 201)
      })
    })
    .get('/api/v1/haven/sandbox/event-orders/:id', async ({ request, params }) => {
      requireService(request, config)
      const proof = request.headers.get('x-event-order-proof') ?? ''
      if (!uuidPattern.test(params.id) || !proofPattern.test(proof))
        throw new ApiError(404, 'ORDER_NOT_FOUND', 'Event order unavailable.')
      return db.begin(async tx => {
        const [order] = await tx<Order[]>`
          SELECT * FROM event_ticket_order WHERE id = ${params.id}::uuid AND proof_hash = ${hashToken(proof)}
          FOR NO KEY UPDATE
        `
        if (!order) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Event order unavailable.')
        return json(await syncOrder(tx, order, config))
      })
    })
    .post('/api/v1/haven/sandbox/event-orders/:id/confirm', async ({ request, params }) => {
      requireService(request, config)
      const proof = request.headers.get('x-event-order-proof') ?? ''
      if (!uuidPattern.test(params.id) || !proofPattern.test(proof))
        throw new ApiError(404, 'ORDER_NOT_FOUND', 'Event order unavailable.')
      return db.begin(async tx => {
        const [order] = await tx<Order[]>`
          SELECT * FROM event_ticket_order WHERE id = ${params.id}::uuid AND proof_hash = ${hashToken(proof)}
          FOR NO KEY UPDATE
        `
        if (!order) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Event order unavailable.')
        const result = await syncOrder(tx, order, config)
        if (!result.ticket && result.order.state !== 'reconciliation' && result.order.state !== 'cancelled')
          throw new ApiError(409, 'PAYMENT_NOT_VERIFIED', 'The test payment has not been verified yet.')
        return json(result)
      })
    })
    .get('/sandbox/event-pay/:id', async ({ params, request }) => {
      if (!uuidPattern.test(params.id))
        return page({ title: 'Payment unavailable', active: 'none', noindex: true,
          content: '<section class="panel narrow"><h1>Payment unavailable</h1><p>Return to Haven and open the original booking.</p></section>' }, 404)
      const row = await loadPayment(db, params.id, config)
      const token = new URL(request.url).searchParams.get('token') ?? ''
      if (!row || row.provider_token_hash !== hashToken(token))
        return page({ title: 'Payment unavailable', active: 'none', noindex: true, status: 404,
          content: '<section class="panel narrow"><h1>Payment unavailable</h1><p>Return to Haven and open the original booking.</p></section>' }, 404)
      return eventPaymentPage(row, token)
    })
    .post('/sandbox/event-pay/:id', async ({ params, request }) => {
      const form = await request.formData()
      const token = String(form.get('token') ?? '')
      const actions = form.getAll('action')
      const action = actions[0]
      if (!uuidPattern.test(params.id))
        return page({ title: 'Payment unavailable', active: 'none', noindex: true,
          content: '<section class="panel narrow"><h1>Payment unavailable</h1><p>Return to Haven and open the original booking.</p></section>' }, 404)
      return db.begin(async tx => {
        const [event] = await tx<{ publication_state: string; order_id: string }[]>`
          SELECT e.publication_state, o.id AS order_id FROM event_session e
          JOIN event_ticket_order o ON o.event_id = e.id
          JOIN event_payment_attempt a ON a.order_id = o.id
          WHERE a.id = ${params.id}::uuid AND a.provider_token_hash = ${hashToken(token)}
          FOR UPDATE OF e`
        if (event?.publication_state === 'cancelled') return cancelledPaymentPage(config.eventReturnUrl, event.order_id)
        const [attempt] = await tx<Attempt[]>`
          SELECT * FROM event_payment_attempt WHERE id = ${params.id}::uuid FOR UPDATE
        `
        if (!attempt || attempt.provider_token_hash !== hashToken(token))
          return page({ title: 'Payment unavailable', active: 'none', noindex: true,
            content: '<section class="panel narrow"><h1>Payment unavailable</h1><p>Return to Haven and open the original booking.</p></section>' }, 404)
        if (actions.length !== 1 || (action !== 'pay' && action !== 'fail'))
          return page({ title: 'Invalid payment action', active: 'none', noindex: true,
            content: '<section class="panel narrow"><h1>Invalid payment action</h1><p>Return to Haven and reopen your booking to try again.</p></section>' }, 400)
        if (attempt.state === 'pending') {
          // Read the deadline after waiting for the event and attempt locks.
          const current = await loadPayment(tx, attempt.id, config)
          if (!current) throw new Error('Locked event payment unavailable')
          if (!current.active_hold) return eventPaymentPage(current, token)
          const eventKey = action === 'fail' ? 'provider-declined' : 'provider-approved'
          await tx`INSERT INTO event_provider_event (attempt_id, event_key, event_type, payload)
            VALUES (${attempt.id}::uuid, ${eventKey}, ${action}, ${tx.json({ environment: 'test' })}::jsonb)
            ON CONFLICT (attempt_id, event_key) DO NOTHING`
          if (action === 'pay') {
            await tx`UPDATE event_payment_attempt SET state = 'paid', paid_at = now()
              WHERE id = ${attempt.id}::uuid AND state = 'pending'`
          } else if (action === 'fail') {
            await tx`UPDATE event_payment_attempt SET state = 'failed'
              WHERE id = ${attempt.id}::uuid AND state = 'pending'`
          }
        }
        const row = await loadPayment(tx, attempt.id, config)
        return eventPaymentPage(row ?? ({ ...attempt } as PaymentRow), token,
          'Provider event recorded. Return to Haven to verify it.')
      })
    })
}
