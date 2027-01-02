import { createHash, timingSafeEqual } from 'node:crypto'
import type { SQL } from 'bun'
import { Elysia } from 'elysia'
import type { Config } from '../../config'
import { ApiError, apiErrorResponse } from '../../errors'
import { escape, money, page } from '../../html'
import { hashToken } from '../auth'
import {
  createQuote, createReservation, getPublicResource, listPublicResources,
  refreshRefund, requestRefund, reservationStatus, prepareShareInvite, readShareInvite, revokeShareInvite,
} from './service'
import type { ResourceKind } from './contracts'

type JsonRecord = Record<string, unknown>

export async function readJson(request: Request): Promise<JsonRecord> {
  let value: unknown
  try {
    value = await request.json()
  } catch {
    throw new ApiError(400, 'INVALID_JSON', 'Send a JSON object.')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new ApiError(400, 'INVALID_JSON', 'Send a JSON object.')
  return value as JsonRecord
}

export function stringField(body: JsonRecord, name: string, options?: { max?: number; optional?: false }): string
export function stringField(body: JsonRecord, name: string, options: { max?: number; optional: true }): string | undefined
export function stringField(body: JsonRecord, name: string, options: { max?: number; optional?: boolean } = {}) {
  const value = body[name]
  if (value === undefined || value === null) {
    if (options.optional) return undefined
    throw new ApiError(422, 'INVALID_REQUEST', `${name} is required.`)
  }
  if (typeof value !== 'string' || !value.trim() || value.length > (options.max ?? 500))
    throw new ApiError(422, 'INVALID_REQUEST', `${name} is invalid.`)
  return value.trim()
}

function integerField(body: JsonRecord, name: string) {
  const value = body[name]
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 10000)
    throw new ApiError(422, 'INVALID_REQUEST', `${name} is invalid.`)
  return value as number
}

function serviceAuthorized(request: Request, config: Config) {
  const actual = createHash('sha256').update(request.headers.get('authorization') ?? '').digest()
  const expected = createHash('sha256').update('Bearer ' + config.serviceToken).digest()
  return timingSafeEqual(actual, expected)
}

export function requireService(request: Request, config: Config) {
  if (!serviceAuthorized(request, config))
    throw new ApiError(401, 'SERVICE_UNAUTHORIZED', 'A trusted Haven service credential is required.')
}

function proofHeader(request: Request) {
  return request.headers.get('x-reservation-proof') ?? ''
}

export function bookingApi(db: SQL, config: Config) {
  return new Elysia({ name: 'booking-api' })
    .onError(({ error }) => apiErrorResponse(error))
    .get('/api/v1/catalog/resources', async ({ request }) => {
      const url = new URL(request.url)
      const result = await listPublicResources(db, {
        ...(url.searchParams.get('kind') ? { kind: url.searchParams.get('kind')! } : {}),
        ...(url.searchParams.get('q') ? { q: url.searchParams.get('q')! } : {}),
        ...(url.searchParams.get('after') ? { after: url.searchParams.get('after')! } : {}),
        limit: Number(url.searchParams.get('limit') ?? 20),
      })
      return Response.json(result, { headers: { 'cache-control': 'no-store' } })
    })
    .get('/api/v1/catalog/resources/:id', async ({ params }) => {
      const resource = await getPublicResource(db, params.id)
      if (!resource) throw new ApiError(404, 'RESOURCE_NOT_FOUND', 'Resource unavailable.')
      return Response.json({ resource }, { headers: { 'cache-control': 'no-store' } })
    })
    .post('/api/v1/haven/sandbox/quotes', async ({ request }) => {
      requireService(request, config)
      const body = await readJson(request)
      const kind = stringField(body, 'kind')
      if (kind !== 'venue' && kind !== 'stay')
        throw new ApiError(422, 'INVALID_REQUEST', 'kind must be venue or stay.')
      const quote = await createQuote(db, config, {
        split: body.split,
        resourceId: stringField(body, 'resourceId'),
        kind: kind as ResourceKind,
        guestCount: integerField(body, 'guestCount'),
        ...(body.date !== undefined ? { date: stringField(body, 'date', { max: 10 }) } : {}),
        ...(body.start !== undefined ? { start: stringField(body, 'start', { max: 5 }) } : {}),
        ...(body.end !== undefined ? { end: stringField(body, 'end', { max: 5 }) } : {}),
        ...(body.checkIn !== undefined ? { checkIn: stringField(body, 'checkIn', { max: 10 }) } : {}),
        ...(body.checkOut !== undefined ? { checkOut: stringField(body, 'checkOut', { max: 10 }) } : {}),
      })
      return Response.json({ quote }, { headers: { 'cache-control': 'no-store' } })
    })
    .post('/api/v1/haven/sandbox/reservations', async ({ request }) => {
      requireService(request, config)
      const body = await readJson(request)
      const result = await createReservation(db, config, {
        quoteId: stringField(body, 'quoteId'),
        buyerRef: stringField(body, 'buyerRef'),
        ...(body.guestName !== undefined ? { guestName: stringField(body, 'guestName', { optional: true }) } : {}),
        idempotencyKey: stringField(body, 'idempotencyKey', { max: 128 }),
        proof: stringField(body, 'proof'),
      })
      return Response.json(result, { status: 201, headers: { 'cache-control': 'no-store' } })
    })
    .get('/api/v1/haven/sandbox/reservations/:id', async ({ params, request }) => {
      requireService(request, config)
      return Response.json(await reservationStatus(db, config, params.id, proofHeader(request)),
        { headers: { 'cache-control': 'no-store' } })
    })
    .post('/api/v1/haven/sandbox/reservations/:id/share-invites', async ({ params, request }) => {
      requireService(request, config)
      const body = await readJson(request)
      const invite = await prepareShareInvite(db, params.id, proofHeader(request),
        integerField(body, 'position'), stringField(body, 'token', { max: 43 }),
        body.replacesGeneration === undefined ? undefined : integerField(body, 'replacesGeneration'))
      return Response.json({ invite }, { status: 201, headers: { 'cache-control': 'no-store' } })
    })
    .post('/api/v1/haven/sandbox/reservations/:id/share-invites/revoke', async ({ params, request }) => {
      requireService(request, config)
      const body = await readJson(request)
      await revokeShareInvite(db, params.id, proofHeader(request), integerField(body, 'position'),
        body.generation === undefined ? undefined : integerField(body, 'generation'))
      return Response.json({ revoked: true }, { headers: { 'cache-control': 'no-store' } })
    })
    .post('/api/v1/haven/sandbox/share-invites/lookup', async ({ request }) => {
      requireService(request, config)
      const body = await readJson(request)
      const invite = await readShareInvite(db, stringField(body, 'token', { max: 43 }))
      return Response.json({ invite }, { headers: { 'cache-control': 'no-store' } })
    })
    .post('/api/v1/haven/sandbox/reservations/:id/refund-requests', async ({ params, request }) => {
      requireService(request, config)
      const body = await readJson(request)
      const reason = body.reason === undefined ? 'Operator cancellation'
        : stringField(body, 'reason', { max: 500 })
      return Response.json(await requestRefund(db, config, params.id, proofHeader(request), reason),
        { status: 201, headers: { 'cache-control': 'no-store' } })
    })
    .post('/api/v1/haven/sandbox/reservations/:id/refund-requests/refresh', async ({ params, request }) => {
      requireService(request, config)
      return Response.json(await refreshRefund(db, config, params.id, proofHeader(request)),
        { headers: { 'cache-control': 'no-store' } })
    })
    .get('/health', () => Response.json({ status: 'ok', liveSales: false }))
}

type AttemptRow = {
  id: string; reservation_id: string; provider_reference: string; return_url: string
  amount_minor: number; currency: string; environment: string; state: string
  provider_token_hash: string; paid_at: Date | null
}

function paymentPage(attempt: AttemptRow, token: string, message = '', status = 200) {
  return page({
    title: 'Simulated payment',
    active: 'none',
    noindex: true,
    content: `<section class="panel narrow payment-sandbox">
      <p class="eyebrow">Sandbox provider · test environment</p>
      <h1>${escape(money(attempt.amount_minor, attempt.currency))}</h1>
      <p>Provider reference <code>${escape(attempt.provider_reference)}</code></p>
      <p class="muted">This page simulates an external provider. It does not accept live money and the platform cannot use it as proof of identity.</p>
      ${message ? `<div class="alert alert-info" role="status">${escape(message)}</div>` : ''}
      ${attempt.state === 'pending' ? `<form method="post" action="/sandbox/pay/${escape(attempt.id)}" class="stack">
        <input type="hidden" name="token" value="${escape(token)}">
        <button type="submit" name="action" value="pay" class="button primary">Pay test amount</button>
        <button type="submit" name="action" value="fail" class="button secondary">Simulate failure</button>
      </form>` : `<div class="alert ${attempt.state === 'paid' ? 'alert-success' : 'alert-error'}">
        <p>Payment ${escape(attempt.state)}.</p>
      </div>`}
      <p><a class="button secondary" href="${escape(attempt.return_url)}?booking=${encodeURIComponent(attempt.reservation_id)}">Return to Haven</a></p>
    </section>`,
  }, status)
}

async function hasActiveHold(db: SQL, reservationId: string) {
  const [hold] = await db`
    SELECT 1 FROM reservation r
    JOIN occupancy o ON o.reservation_id = r.id AND o.resource_id = r.resource_id
    WHERE r.id = ${reservationId}::uuid AND r.inventory_state = 'held' AND o.kind = 'hold'
      AND r.hold_expires_at > clock_timestamp() AND o.expires_at > clock_timestamp()
  `
  return Boolean(hold)
}

function inactiveHoldPage(attempt: AttemptRow) {
  return page({
    title: 'Booking hold unavailable', active: 'none', noindex: true,
    content: `<section class="panel narrow"><h1>Booking hold unavailable</h1>
      <p>This hold is no longer active. Check availability again before paying.</p>
      <a class="button secondary" href="${escape(attempt.return_url)}?booking=${encodeURIComponent(attempt.reservation_id)}">Return to Haven</a>
    </section>`,
  }, 409)
}

export function simulatedProvider(db: SQL) {
  return new Elysia({ name: 'simulated-provider' })
    .get('/sandbox/pay/:id', async ({ params, request }) => {
      const url = new URL(request.url)
      const token = url.searchParams.get('token') ?? ''
      const [attempt] = await db<AttemptRow[]>`SELECT * FROM payment_attempt WHERE id = ${params.id}::uuid`
      if (!attempt || attempt.provider_token_hash !== hashToken(token))
        return page({ title: 'Payment unavailable', active: 'none', noindex: true, status: 404,
          content: '<section class="panel narrow"><h1>Payment unavailable</h1><p>Return to Haven and open the original booking.</p></section>' }, 404)
      if (attempt.state === 'pending' && !await hasActiveHold(db, attempt.reservation_id))
        return inactiveHoldPage(attempt)
      return paymentPage(attempt, token)
    })
    .post('/sandbox/pay/:id', async ({ params, request }) => {
      const form = await request.formData()
      const token = String(form.get('token') ?? '')
      const actions = form.getAll('action')
      const action = actions[0]
      return db.begin(async tx => {
        // Match refreshReservation's reservation-before-attempt lock order.
        await tx`SELECT r.id FROM reservation r JOIN payment_attempt a ON a.reservation_id = r.id
          WHERE a.id = ${params.id}::uuid AND a.provider_token_hash = ${hashToken(token)} FOR UPDATE OF r`
        const [attempt] = await tx<AttemptRow[]>`
          SELECT * FROM payment_attempt WHERE id = ${params.id}::uuid FOR UPDATE
        `
        if (!attempt || attempt.provider_token_hash !== hashToken(token))
          return page({ title: 'Payment unavailable', active: 'none', noindex: true,
            content: '<section class="panel narrow"><h1>Payment unavailable</h1><p>Return to Haven and open the original booking.</p></section>' }, 404)
        if (actions.length !== 1 || (action !== 'pay' && action !== 'fail'))
          return page({ title: 'Invalid payment action', active: 'none', noindex: true,
            content: '<section class="panel narrow"><h1>Invalid payment action</h1><p>Return to Haven and reopen your booking to try again.</p></section>' }, 400)
        if (attempt.state === 'pending') {
          if (!await hasActiveHold(tx, attempt.reservation_id)) return inactiveHoldPage(attempt)
          const eventKey = action === 'fail' ? 'provider-declined' : 'provider-approved'
          await tx`INSERT INTO provider_event (attempt_id, event_key, event_type, payload)
            VALUES (${attempt.id}, ${eventKey}, ${action}, ${tx.json({ environment: 'test' })}::jsonb)
            ON CONFLICT (attempt_id, event_key) DO NOTHING`
          if (action === 'pay') {
            await tx`UPDATE payment_attempt SET state = 'paid', paid_at = now()
              WHERE id = ${attempt.id} AND state = 'pending'`
          } else if (action === 'fail') {
            await tx`UPDATE payment_attempt SET state = 'failed'
              WHERE id = ${attempt.id} AND state = 'pending'`
          }
        }
        const [fresh] = await tx<AttemptRow[]>`SELECT * FROM payment_attempt WHERE id = ${attempt.id}`
        return paymentPage(fresh ?? attempt, token, 'Provider event recorded. Return to Haven to verify it.')
      })
    })
}
