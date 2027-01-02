import { afterAll, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { SQL } from 'bun'
import { createApp } from '../../src/app'
import { loadConfig } from '../../src/config'
import { startStaffSession } from '../../src/features/auth'

const databaseUrl = process.env.VENUES_TEST_DATABASE_URL ?? process.env.DATABASE_URL
const serviceToken = 'local-sandbox-service-token-0123456789abcdefghijkl'
const issuer = 'https://booking-staff.test'
const origin = 'http://localhost:3200'

const venueA = '0a200000-0000-4000-8000-000000000001'
const stayA = '0a200000-0000-4000-8000-000000000002'
const draftA = '0a200000-0000-4000-8000-000000000003'
const venueB = '0b200000-0000-4000-8000-000000000001'
const stayB = '0b200000-0000-4000-8000-000000000002'
const eventA = '0a600000-0000-4000-8000-000000000001'
const draftEventA = '0a600000-0000-4000-8000-000000000002'
const eventC = '0c600000-0000-4000-8000-000000000001'

const db = new SQL(databaseUrl ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 10 })
const config = loadConfig({
  DATABASE_URL: databaseUrl,
  SERVICE_TOKEN: serviceToken,
  PUBLIC_URL: origin,
  POMOE_OIDC_ISSUER: issuer,
  POMOE_OIDC_CLIENT_ID: 'pomoe-booking-test',
  POMOE_OIDC_CLIENT_SECRET: 'test-client-secret',
  POMOE_OIDC_REDIRECT_URI: origin + '/auth/oidc/callback',
  HAVEN_SANDBOX_RETURN_URL: 'http://localhost:3101/venues/checkout',
  QUOTE_MINUTES: '10',
  HOLD_MINUTES: '15',
})
const app = createApp(db, config, async query => query === 'Pilot address'
  ? [{ label: 'Guest entrance, Victoria Island', latitude: 6.43, longitude: 3.427 }]
  : [])

let confirmedVenueReservation = ''

type Json = Record<string, any>

function service(extra: Record<string, string> = {}) {
  return { authorization: 'Bearer ' + serviceToken, 'content-type': 'application/json', ...extra }
}

async function call(path: string, init: RequestInit = {}) {
  return app.fetch(new Request(origin + path, init))
}

async function body(response: Response): Promise<Json> {
  return response.json() as Promise<Json>
}

async function postJson(path: string, value: unknown, headers: Record<string, string> = service()) {
  return call(path, { method: 'POST', headers, body: JSON.stringify(value) })
}

function proof() {
  return randomBytes(32).toString('base64url')
}

async function quote(value: Json) {
  const response = await postJson('/api/v1/haven/sandbox/quotes', value)
  return { response, payload: await body(response) }
}

async function hold(quoteId: string, guestName = 'Haven Guest') {
  const buyerRef = crypto.randomUUID()
  const reservationProof = proof()
  const idempotencyKey = crypto.randomUUID()
  const request = { quoteId, buyerRef, guestName, idempotencyKey, proof: reservationProof }
  const response = await postJson('/api/v1/haven/sandbox/reservations', request)
  const payload = await body(response)
  return { response, payload, request, buyerRef, idempotencyKey, proof: reservationProof }
}

function paymentParts(paymentUrl: string) {
  const url = new URL(paymentUrl)
  return {
    id: url.pathname.split('/').pop()!,
    token: url.searchParams.get('token')!,
    path: url.pathname + url.search,
  }
}

async function payProvider(paymentUrl: string, action: 'pay' | 'fail' = 'pay') {
  const parts = paymentParts(paymentUrl)
  return call(`/sandbox/pay/${parts.id}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token: parts.token, action }).toString(),
  })
}

function eventPaymentParts(paymentUrl: string) {
  const url = new URL(paymentUrl)
  return {
    id: url.pathname.split('/').pop()!,
    token: url.searchParams.get('token')!,
    path: url.pathname + url.search,
  }
}

async function payEventProvider(paymentUrl: string, action: 'pay' | 'fail' = 'pay') {
  const parts = eventPaymentParts(paymentUrl)
  return call(`/sandbox/event-pay/${parts.id}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token: parts.token, action }).toString(),
  })
}

async function eventOrderStatus(orderId: string, orderProof: string) {
  const response = await call(`/api/v1/haven/sandbox/event-orders/${orderId}`, {
    headers: service({ 'x-event-order-proof': orderProof }),
  })
  return { response, payload: await body(response) }
}

async function eventOrderConfirm(orderId: string, orderProof: string) {
  const response = await call(`/api/v1/haven/sandbox/event-orders/${orderId}/confirm`, {
    method: 'POST', headers: service({ 'x-event-order-proof': orderProof }),
  })
  return { response, payload: await body(response) }
}

function eventOrderInput(buyerRef = 'haven-buyer-' + crypto.randomUUID()) {
  return {
    buyerRef,
    idempotencyKey: crypto.randomUUID(),
    proof: proof(),
    amountMinor: 250_050,
  }
}

async function status(reservationId: string, reservationProof: string) {
  const response = await call(`/api/v1/haven/sandbox/reservations/${reservationId}`, {
    headers: service({ 'x-reservation-proof': reservationProof }),
  })
  return { response, payload: await body(response) }
}

async function signIn(email: string) {
  const sub = email
  await db`INSERT INTO staff_oidc_link (iss, sub, staff_id, email)
    SELECT ${issuer}, ${sub}, id, email FROM staff WHERE email = ${email}
    ON CONFLICT (iss, sub) DO NOTHING`
  const response = await startStaffSession(db, config, { iss: issuer, sub, email, emailVerified: true })
  return { response, cookie: response?.headers.get('set-cookie')?.split(';')[0] ?? '' }
}

async function csrf(cookie: string, path: string) {
  const response = await call(path, { headers: { cookie } })
  const html = await response.text()
  const match = /name="_csrf" value="([^"]+)"/.exec(html)
  if (!match) throw new Error(`No CSRF token on ${path}`)
  return match[1]!
}

function form(values: Record<string, string>) {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(values).toString(),
  }
}

afterAll(async () => {
  await db.close()
})

test.skipIf(!databaseUrl)('health, service authentication and catalog isolation are enforced', async () => {
  const health = await call('/health')
  expect(health.status).toBe(200)
  expect(await body(health)).toEqual({ status: 'ok', liveSales: false })

  const unauthenticated = await postJson('/api/v1/haven/sandbox/quotes', {
    resourceId: venueA, kind: 'venue', guestCount: 1, date: '2027-07-01', start: '10:00', end: '11:00',
  }, {})
  expect(unauthenticated.status).toBe(401)
  expect((await body(unauthenticated)).error.code).toBe('SERVICE_UNAUTHORIZED')

  const wrongToken = await postJson('/api/v1/haven/sandbox/quotes', {}, {
    authorization: 'Bearer wrong-token', 'content-type': 'application/json',
  })
  expect(wrongToken.status).toBe(401)

  const catalog = await call('/api/v1/catalog/resources')
  expect(catalog.status).toBe(200)
  expect(catalog.headers.get('cache-control')).toBe('no-store')
  const listed = (await body(catalog)).resources as Json[]
  expect(listed.map(resource => resource.id).sort()).toEqual([venueA, stayA, venueB, stayB].sort())
  expect(listed.some(resource => resource.id === draftA)).toBe(false)

  const venues = await body(await call('/api/v1/catalog/resources?kind=venue'))
  expect(venues.resources.map((resource: Json) => resource.id).sort()).toEqual([venueA, venueB].sort())
  const search = await body(await call('/api/v1/catalog/resources?q=Amber'))
  expect(search.resources.map((resource: Json) => resource.title)).toEqual(['The Amber Room'])
  const paged = await body(await call('/api/v1/catalog/resources?limit=2'))
  expect(paged.resources).toHaveLength(2)
  expect(typeof paged.nextCursor).toBe('string')

  expect((await call('/api/v1/catalog/resources/' + draftA)).status).toBe(404)
  expect((await call('/api/v1/catalog/resources/0c200000-0000-4000-8000-000000000001')).status).toBe(404)
  expect((await call('/api/v1/catalog/resources/not-a-uuid')).status).toBe(404)

  const events = await body(await call('/api/v1/catalog/events'))
  expect(events.events.map((event: Json) => event.id)).toEqual([eventA])
  expect(events.events[0]).toMatchObject({
    title: 'Lagos Terrace Live', capacity: 40, priceMinor: 250_050,
    operatorName: 'Lagos Terrace Collection', currency: 'NGN',
  })
  expect((await call('/api/v1/catalog/events/' + eventA)).status).toBe(200)
  expect((await call('/api/v1/catalog/events/' + draftEventA)).status).toBe(404)
  expect((await call('/api/v1/catalog/events/' + eventC)).status).toBe(404)
  expect((await call('/api/v1/catalog/events/not-a-uuid')).status).toBe(404)
})

test.skipIf(!databaseUrl)('venue and stay previews use the server price without changing checkout', async () => {
  const venue = { resourceId: venueA, kind: 'venue', guestCount: 8, date: '2027-07-05', start: '18:00', end: '21:00' }
  const priced = await quote({ ...venue, amountMinor: 1, split: { method: 'even', people: 2 } })
  expect(priced.payload.quote.splitPreview.sharesMinor).toEqual([3_750_000, 3_750_000])
  const invalid = await quote({ ...venue, split: { method: 'amount', weights: [1, 2] } })
  expect(invalid.response.status).toBe(422)
  expect(invalid.payload.error.code).toBe('INVALID_SPLIT')
  const ambiguous = await quote({ ...venue, split: { method: 'units', people: 3, weights: [1, 2] } })
  expect(ambiguous.response.status).toBe(422)
  expect(ambiguous.payload.error.code).toBe('INVALID_SPLIT')
  const stay = await quote({
    resourceId: stayA, kind: 'stay', guestCount: 2, checkIn: '2027-09-10', checkOut: '2027-09-13',
    split: { method: 'units', weights: [1, 2] },
  })
  expect(stay.payload.quote.splitPreview.sharesMinor).toEqual([8_500_000, 17_000_000])
  const reserved = await hold(stay.payload.quote.id)
  expect(reserved.response.status).toBe(201)
  expect(reserved.payload.reservation.splitPreview).toEqual(stay.payload.quote.splitPreview)
  expect(reserved.payload.reservation.amountMinor).toBe(25_500_000)
  const recovered = await status(reserved.payload.reservation.id, reserved.proof)
  expect(recovered.payload.reservation.splitPreview).toEqual(stay.payload.quote.splitPreview)
  const id = reserved.payload.reservation.id
  const path = '/api/v1/haven/sandbox/reservations/' + id + '/share-invites'
  const token = proof()
  const input = { position: 2, token }
  const authorize = service({ 'x-reservation-proof': reserved.proof })
  expect((await postJson(path, input, service({ 'x-reservation-proof': proof() }))).status).toBe(403)
  expect((await postJson(path, { ...input, token: reserved.proof }, authorize)).status).toBe(422)
  const invites = await Promise.all([postJson(path, input, authorize), postJson(path, input, authorize)])
  for (const result of invites) expect(result.status).toBe(201)
  expect((await postJson(path, { ...input, token: proof() }, authorize)).status).toBe(409)
  const lookup = (token: string) => postJson('/api/v1/haven/sandbox/share-invites/lookup', { token })
  expect(await body(await lookup(token))).toEqual({ invite: { position: 2, currency: 'NGN',
    amountMinor: 17_000_000, expiresAt: reserved.payload.reservation.holdExpiresAt } })
  expect((await lookup(proof())).status).toBe(404)
  const revoke = (headers = authorize) => postJson(path + '/revoke', { position: 2 }, headers)
  expect((await revoke(service({ 'x-reservation-proof': proof() }))).status).toBe(403)
  expect((await lookup(token)).status).toBe(200)
  expect(await body(await revoke())).toEqual({ revoked: true })
  expect(await body(await revoke())).toEqual({ revoked: true })
  expect((await lookup(token)).status).toBe(404)
  expect((await postJson(path, input, authorize)).status).toBe(409)
  const another = proof()
  expect((await postJson(path, { position: 1, token: another }, authorize)).status).toBe(201)
  const replacement = { position: 2, token: proof(), replacesGeneration: 1 }
  const replace = (input = replacement, headers = authorize) => postJson(path, input, headers)
  expect((await replace(replacement, service({ 'x-reservation-proof': proof() }))).status).toBe(403)
  expect((await replace({ ...replacement, position: 1 })).status).toBe(409)
  const competing = { ...replacement, token: proof() }
  const results = await Promise.all([replace(), replace(competing)])
  expect(results.map(result => result.status).sort()).toEqual([201, 409])
  const winner = results[0]!.status === 201 ? replacement : competing
  const loser = winner === replacement ? competing : replacement
  expect(await body(await replace(winner))).toEqual({ invite: { position: 2, generation: 2,
    currency: 'NGN', amountMinor: 17_000_000, expiresAt: reserved.payload.reservation.holdExpiresAt } })
  expect((await revoke()).status).toBe(200)
  expect((await lookup(winner.token)).status).toBe(200)
  const organizerStatus = await status(id, reserved.proof)
  expect(organizerStatus.payload.shareInvitations).toEqual([
    { position: 1, generation: 1, revoked: false },
    { position: 2, generation: 2, revoked: false },
  ])
  expect(JSON.stringify(organizerStatus.payload)).not.toContain(winner.token)
  expect((await status(id, proof())).response.status).toBe(403)
  expect((await lookup(loser.token)).status).toBe(404)
  expect((await lookup(token)).status).toBe(404)
  expect((await lookup(another)).status).toBe(200)
  expect((await postJson(path + '/revoke', { position: 2, generation: 2 }, authorize)).status).toBe(200)
  expect((await replace(winner)).status).toBe(409)
  expect((await status(id, reserved.proof)).payload.shareInvitations[1])
    .toEqual({ position: 2, generation: 2, revoked: true })
  expect((await replace({ ...replacement, replacesGeneration: 2, token })).status).toBe(409)
  await db`UPDATE reservation SET hold_expires_at=now() - interval '1 second' WHERE id=${id}`
  expect((await replace({ ...replacement, replacesGeneration: 2 })).status).toBe(409)
  expect((await lookup(another)).status).toBe(404)
})

test.skipIf(!databaseUrl)('a venue quote is held, paid idempotently and confirmed with arrival details', async () => {
  const priced = await quote({
    resourceId: venueA, kind: 'venue', guestCount: 8, date: '2027-07-05', start: '18:00', end: '21:00',
  })
  expect(priced.payload.quote).not.toHaveProperty('splitPreview')
  expect(priced.response.status).toBe(200)
  expect(priced.payload.quote).toMatchObject({
    resourceId: venueA,
    kind: 'venue',
    guestCount: 8,
    startsAt: '2027-07-05T17:00:00.000Z',
    endsAt: '2027-07-05T20:00:00.000Z',
    amountMinor: 7_500_000,
    currency: 'NGN',
    rateVersion: 1,
  })
  expect(priced.payload.quote.breakdown).toEqual({
    unit: 'hour', units: 3, unitAmountMinor: 2_500_000, totalMinor: 7_500_000,
  })
  expect(priced.payload.quote.policy.operatorCancellation).toBe('full_refund')

  const held = await hold(priced.payload.quote.id, 'Ada Okafor')
  expect(held.response.status).toBe(201)
  const reservation = held.payload.reservation
  confirmedVenueReservation = reservation.id
  expect(reservation).toMatchObject({
    resourceTitle: 'The Amber Room',
    inventoryState: 'held',
    paymentState: 'pending',
    fulfilmentState: 'awaiting_payment',
    refundState: 'none',
    guestName: 'Ada Okafor',
  })
  expect(reservation.reference).toMatch(/^VS-[0-9A-F]{8}$/)
  expect(held.payload.payment.state).toBe('pending')
  expect(held.payload.paymentUrl).toContain('/sandbox/pay/')
  expect(held.payload.paymentUrl).toContain('token=')

  const replay = await postJson('/api/v1/haven/sandbox/reservations', held.request)
  expect(replay.status).toBe(201)
  expect((await body(replay)).reservation.id).toBe(reservation.id)
  const conflict = await postJson('/api/v1/haven/sandbox/reservations', {
    ...held.request, guestName: 'Someone Else',
  })
  expect(conflict.status).toBe(409)
  expect((await body(conflict)).error.code).toBe('IDEMPOTENCY_CONFLICT')

  const parts = paymentParts(held.payload.paymentUrl)
  const paymentPage = await call(parts.path)
  expect(paymentPage.status).toBe(200)
  const paymentHtml = await paymentPage.text()
  expect(paymentHtml).toContain('Simulated payment')
  expect(paymentHtml).toContain('₦75,000.00')

  const checkout = new URL(held.payload.paymentUrl)
  const attemptId = checkout.pathname.split('/').pop()!
  for (const actions of [[], ['unknown'], ['pay', 'fail']]) {
    const fields = new URLSearchParams({ token: checkout.searchParams.get('token')! })
    for (const action of actions) fields.append('action', action)
    const rejected = await call(checkout.pathname, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: fields.toString(),
    })
    expect(rejected.status).toBe(400)
  }
  expect(await db`SELECT 1 FROM provider_event WHERE attempt_id = ${attemptId}::uuid`).toHaveLength(0)

  const paid = await payProvider(held.payload.paymentUrl)
  expect(await db`SELECT event_key, event_type FROM provider_event WHERE attempt_id = ${attemptId}::uuid`)
    .toEqual([{ event_key: 'provider-approved', event_type: 'pay' }])
  expect(paid.status).toBe(200)
  expect(await paid.text()).toContain('Payment paid')

  const confirmed = await status(reservation.id, held.proof)
  expect(confirmed.response.status).toBe(200)
  expect(confirmed.payload.reservation).toMatchObject({
    inventoryState: 'confirmed',
    paymentState: 'paid',
    fulfilmentState: 'confirmed',
    refundState: 'none',
  })
  expect(confirmed.payload.reservation.confirmedAt).toBeTruthy()
  expect(confirmed.payload.reservation.arrival.address).toContain('Victoria Island')
  expect(confirmed.payload.payment.state).toBe('paid')
  expect(confirmed.payload.payment.verifiedAt).toBeTruthy()

  const impostor = await status(reservation.id, proof())
  expect(impostor.response.status).toBe(403)
  expect(impostor.payload.error.code).toBe('BUYER_MISMATCH')
})

test.skipIf(!databaseUrl)('an overnight stay is confirmed, then manager cancellation exposes a refund after payout', async () => {
  const priced = await quote({
    resourceId: stayA, kind: 'stay', guestCount: 2, checkIn: '2027-08-10', checkOut: '2027-08-13',
  })
  expect(priced.response.status).toBe(200)
  expect(priced.payload.quote).toMatchObject({
    checkIn: '2027-08-10', checkOut: '2027-08-13', amountMinor: 25_500_000,
  })
  expect(priced.payload.quote.breakdown.units).toBe(3)
  const held = await hold(priced.payload.quote.id, 'Bisi Adeyemi')
  expect(held.response.status).toBe(201)
  const reservationId = held.payload.reservation.id as string
  expect((await payProvider(held.payload.paymentUrl)).status).toBe(200)
  const confirmed = await status(reservationId, held.proof)
  expect(confirmed.payload.reservation.inventoryState).toBe('confirmed')
  expect(confirmed.payload.reservation.arrival.address).toContain('Victoria Island')

  const [payout] = await db`
    SELECT state, amount_minor FROM operator_payout WHERE reservation_id = ${reservationId}::uuid
  ` as Array<{ state: string; amount_minor: number }>
  expect(payout).toEqual({ state: 'paid', amount_minor: 25_500_000 })

  const frontDesk = await signIn('frontdesk@lagos-terrace.test')
  expect(frontDesk.response?.status).toBe(303)
  const frontDeskCsrf = await csrf(frontDesk.cookie, '/bookings/' + reservationId)
  const denied = await call(`/bookings/${reservationId}/cancel`, {
    ...form({ _csrf: frontDeskCsrf, reason: 'Front desk should not cancel' }),
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: frontDesk.cookie },
  })
  expect(denied.status).toBe(403)
  const stillConfirmed = await status(reservationId, held.proof)
  expect(stillConfirmed.payload.reservation.inventoryState).toBe('confirmed')

  const manager = await signIn('manager@lagos-terrace.test')
  expect(manager.response?.status).toBe(303)
  const managerCsrf = await csrf(manager.cookie, '/bookings/' + reservationId)
  const cancelled = await call(`/bookings/${reservationId}/cancel`, {
    ...form({ _csrf: managerCsrf, reason: 'Venue maintenance overrun' }),
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: manager.cookie },
  })
  expect(cancelled.status).toBe(303)
  expect(cancelled.headers.get('location')).toBe('/bookings/' + reservationId)

  const cancelledArrival = await call(`/bookings/${reservationId}/arrival`, {
    ...form({ _csrf: await csrf(manager.cookie, '/bookings/' + reservationId) }),
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: manager.cookie },
  })
  expect(cancelledArrival.status).toBe(409)
  expect(await cancelledArrival.text()).toContain('This reservation is cancelled and cannot arrive.')

  const cancelledStatus = await status(reservationId, held.proof)
  expect(cancelledStatus.payload.reservation.inventoryState).toBe('cancelled')
  expect(cancelledStatus.payload.reservation.cancellationReason).toBe('Venue maintenance overrun')
  expect(cancelledStatus.payload.reservation.cancelledAt).toBeTruthy()

  const requested = await call(`/api/v1/haven/sandbox/reservations/${reservationId}/refund-requests`, {
    method: 'POST', headers: service({ 'x-reservation-proof': held.proof }),
    body: JSON.stringify({ reason: 'Operator cancelled the stay' }),
  })
  expect(requested.status).toBe(201)
  const requestedPayload = await body(requested)
  expect(requestedPayload.refund.state).toBe('requested')
  expect(requestedPayload.refund.attempts).toBe(0)
  expect(requestedPayload.reservation.refundState).toBe('requested')

  const refunded = await call(`/api/v1/haven/sandbox/reservations/${reservationId}/refund-requests/refresh`, {
    method: 'POST', headers: service({ 'x-reservation-proof': held.proof }),
  })
  expect(refunded.status).toBe(200)
  const refundedPayload = await body(refunded)
  expect(refundedPayload.refund.state).toBe('refunded')
  expect(refundedPayload.refund.attempts).toBe(1)
  expect(refundedPayload.refund.providerEvidence.status).toBe('processed')
  expect(refundedPayload.refund.providerEvidence.originalPaymentReference)
    .toBe(refundedPayload.payment.providerReference)
  expect(refundedPayload.reservation.refundState).toBe('refunded')

  const replay = await call(`/api/v1/haven/sandbox/reservations/${reservationId}/refund-requests`, {
    method: 'POST', headers: service({ 'x-reservation-proof': held.proof }),
    body: JSON.stringify({ reason: 'Replay' }),
  })
  expect(replay.status).toBe(201)
  const replayed = await body(replay)
  expect(replayed.refund.id).toBe(refundedPayload.refund.id)
  expect(replayed.refund.attempts).toBe(1)

  const [refundCount] = await db`
    SELECT count(*)::int AS count FROM refund_request WHERE reservation_id = ${reservationId}::uuid
  ` as Array<{ count: number }>
  expect(refundCount!.count).toBe(1)
  const [payoutAfter] = await db`
    SELECT state FROM operator_payout WHERE reservation_id = ${reservationId}::uuid
  ` as Array<{ state: string }>
  expect(payoutAfter!.state).toBe('paid')
})

test.skipIf(!databaseUrl)('operator roles and publication are enforced by the server', async () => {
  const unapproved = await signIn('owner@unapproved-arena.test')
  expect(unapproved.response).toBeNull()
  const revoked = await signIn('revoked@lagos-terrace.test')
  expect(revoked.response).toBeNull()

  const frontDesk = await signIn('frontdesk@lagos-terrace.test')
  expect((await call('/team', { headers: { cookie: frontDesk.cookie } })).status).toBe(403)
  expect((await call('/audit', { headers: { cookie: frontDesk.cookie } })).status).toBe(403)
  expect((await call('/listings', { headers: { cookie: frontDesk.cookie } })).status).toBe(200)

  const manager = await signIn('manager@lagos-terrace.test')
  expect((await call('/team', { headers: { cookie: manager.cookie } })).status).toBe(403)
  expect((await call('/audit', { headers: { cookie: manager.cookie } })).status).toBe(200)
  expect((await call('/bookings', { headers: { cookie: manager.cookie } })).status).toBe(200)

  const owner = await signIn('owner@lagos-terrace.test')
  expect((await call('/team', { headers: { cookie: owner.cookie } })).status).toBe(200)
  expect((await call('/team', { headers: { cookie: 'vs_operator_session=' + 'x'.repeat(43) } })).status)
    .toBe(303)

  const ownerCsrf = await csrf(owner.cookie, '/listings/' + draftA)
  const published = await call(`/listings/${draftA}/publish`, {
    ...form({ _csrf: ownerCsrf }),
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: owner.cookie },
  })
  expect(published.status).toBe(303)
  const publicAfterPublish = await body(await call('/api/v1/catalog/resources'))
  expect(publicAfterPublish.resources.some((resource: Json) => resource.id === draftA)).toBe(true)

  const refreshedCsrf = await csrf(owner.cookie, '/listings/' + draftA)
  const unpublished = await call(`/listings/${draftA}/unpublish`, {
    ...form({ _csrf: refreshedCsrf }),
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: owner.cookie },
  })
  expect(unpublished.status).toBe(303)
  const publicAfterUnpublish = await body(await call('/api/v1/catalog/resources'))
  expect(publicAfterUnpublish.resources.some((resource: Json) => resource.id === draftA)).toBe(false)
})

test.skipIf(!databaseUrl)('blocked inventory is rejected while adjacent slots remain bookable', async () => {
  const manager = await signIn('manager@lagos-terrace.test')
  const token = await csrf(manager.cookie, '/calendar')
  const blocked = await call('/calendar/blocks', {
    ...form({ _csrf: token, resourceId: venueA, date: '2027-07-20', start: '09:00', end: '11:00',
      reason: 'Private maintenance' }),
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: manager.cookie },
  })
  expect(blocked.status).toBe(303)

  const overlapping = await quote({
    resourceId: venueA, kind: 'venue', guestCount: 2, date: '2027-07-20', start: '10:00', end: '12:00',
  })
  expect(overlapping.response.status).toBe(409)
  expect(overlapping.payload.error.code).toBe('UNAVAILABLE')

  const adjacent = await quote({
    resourceId: venueA, kind: 'venue', guestCount: 2, date: '2027-07-20', start: '11:00', end: '12:00',
  })
  expect(adjacent.response.status).toBe(200)
  expect(adjacent.payload.quote.amountMinor).toBe(2_500_000)

  const frontDesk = await signIn('frontdesk@lagos-terrace.test')
  const denied = await call('/calendar/blocks', {
    ...form({ _csrf: await csrf(frontDesk.cookie, '/bookings/' + confirmedVenueReservation),
      resourceId: venueA, date: '2027-07-22', start: '09:00', end: '10:00', reason: 'No capability' }),
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: frontDesk.cookie },
  })
  expect(denied.status).toBe(403)
})

test.skipIf(!databaseUrl)('concurrent holds serialize per resource and only one wins', async () => {
  const slot = { resourceId: venueA, kind: 'venue', guestCount: 2,
    date: '2027-09-01', start: '10:00', end: '12:00' }
  const [first, second] = await Promise.all([quote(slot), quote(slot)])
  expect(first.response.status).toBe(200)
  expect(second.response.status).toBe(200)

  const [left, right] = await Promise.all([
    hold(first.payload.quote.id, 'Guest One'),
    hold(second.payload.quote.id, 'Guest Two'),
  ])
  expect([left.response.status, right.response.status].sort()).toEqual([201, 409])
  const winner = left.response.status === 201 ? left : right
  const loser = left.response.status === 409 ? left : right
  expect(loser.payload.error.code).toBe('UNAVAILABLE')
  expect((await status(winner.payload.reservation.id, winner.proof)).payload.reservation.inventoryState)
    .toBe('held')

  const [occupancy] = await db`
    SELECT count(*)::int AS count FROM occupancy
    WHERE resource_id = ${venueA}::uuid AND kind = 'hold'
      AND venue_period && tstzrange('2027-09-01T09:00:00Z', '2027-09-01T11:00:00Z', '[)')
  ` as Array<{ count: number }>
  expect(occupancy!.count).toBe(1)
})

test.skipIf(!databaseUrl)('stale venue and stay links cannot record provider events', async () => {
  for (const input of [
    { resourceId: venueA, kind: 'venue', guestCount: 2, date: '2027-09-13', start: '10:00', end: '11:00' },
    { resourceId: stayA, kind: 'stay', guestCount: 2, checkIn: '2027-09-13', checkOut: '2027-09-15' },
  ]) {
    const priced = await quote(input)
    const held = await hold(priced.payload.quote.id)
    const { paymentUrl, reservation } = held.payload
    const link = paymentParts(paymentUrl)
    expect((await call(link.path)).status).toBe(200)
    if (input.kind === 'venue') {
      await db`UPDATE reservation SET hold_expires_at = now() - interval '1 minute' WHERE id = ${reservation.id}::uuid`
    } else {
      await db`UPDATE occupancy SET expires_at = now() - interval '1 minute' WHERE reservation_id = ${reservation.id}::uuid`
    }
    for (const response of [await call(link.path), await payProvider(paymentUrl), await payProvider(paymentUrl, 'fail')]) {
      expect(response.status).toBe(409)
      const html = await response.text()
      expect(html).toContain('Return to Haven')
      expect(html).not.toContain('Pay test amount')
    }
    const [attempt] = await db`SELECT state FROM payment_attempt WHERE id = ${link.id}::uuid`
    expect(attempt.state).toBe('pending')
    expect(await db`SELECT 1 FROM provider_event WHERE attempt_id = ${link.id}::uuid`).toHaveLength(0)
  }
})

test.skipIf(!databaseUrl)('a verified payment after hold expiry reconciles without displacing inventory', async () => {
  const priced = await quote({
    resourceId: venueA, kind: 'venue', guestCount: 2, date: '2027-09-10', start: '10:00', end: '11:00',
  })
  const held = await hold(priced.payload.quote.id, 'Late Guest')
  const reservationId = held.payload.reservation.id as string
  expect((await payProvider(held.payload.paymentUrl)).status).toBe(200)
  await db`UPDATE reservation SET hold_expires_at = now() - interval '1 minute'
    WHERE id = ${reservationId}::uuid`

  const reconciled = await status(reservationId, held.proof)
  expect(reconciled.payload.reservation).toMatchObject({
    inventoryState: 'reconciliation', paymentState: 'paid', fulfilmentState: 'blocked',
  })
  expect(reconciled.payload.reservation.arrival).toBeUndefined()

  const manager = await signIn('manager@lagos-terrace.test')
  const arrival = await call(`/bookings/${reservationId}/arrival`, {
    ...form({ _csrf: await csrf(manager.cookie, '/bookings/' + reservationId) }),
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: manager.cookie },
  })
  expect(arrival.status).toBe(409)
  expect(await arrival.text()).toContain('Arrival can only be confirmed after payment verification.')

  const [occupied] = await db`
    SELECT count(*)::int AS count FROM occupancy
    WHERE reservation_id = ${reservationId}::uuid AND kind = 'reservation'
  ` as Array<{ count: number }>
  expect(occupied!.count).toBe(0)

  const requested = await call(`/api/v1/haven/sandbox/reservations/${reservationId}/refund-requests`, {
    method: 'POST', headers: service({ 'x-reservation-proof': held.proof }),
    body: JSON.stringify({ reason: 'Payment reconciled after hold expiry' }),
  })
  expect(requested.status).toBe(201)
  const refunded = await call(`/api/v1/haven/sandbox/reservations/${reservationId}/refund-requests/refresh`, {
    method: 'POST', headers: service({ 'x-reservation-proof': held.proof }),
  })
  expect((await body(refunded)).refund.state).toBe('refunded')
})

test.skipIf(!databaseUrl)('failed payments and stale rates cannot confirm a reservation', async () => {
  const priced = await quote({
    resourceId: venueA, kind: 'venue', guestCount: 2, date: '2027-09-20', start: '10:00', end: '11:00',
  })
  const held = await hold(priced.payload.quote.id, 'Declined Guest')
  expect((await payProvider(held.payload.paymentUrl, 'fail')).status).toBe(200)
  const failed = await status(held.payload.reservation.id, held.proof)
  expect(failed.payload.reservation).toMatchObject({
    inventoryState: 'held', paymentState: 'failed', fulfilmentState: 'awaiting_payment',
  })
  const ineligible = await call(
    `/api/v1/haven/sandbox/reservations/${held.payload.reservation.id}/refund-requests`,
    { method: 'POST', headers: service({ 'x-reservation-proof': held.proof }), body: '{}' },
  )
  expect(ineligible.status).toBe(409)
  expect((await body(ineligible)).error.code).toBe('REFUND_NOT_ELIGIBLE')

  const stale = await quote({
    resourceId: venueA, kind: 'venue', guestCount: 2, date: '2027-09-25', start: '10:00', end: '11:00',
  })
  expect(stale.response.status).toBe(200)
  await db`INSERT INTO resource_rate (resource_id, version, price_minor, currency, basis)
    VALUES (${venueA}::uuid, 2, 2600000, 'NGN', 'hour')
    ON CONFLICT (resource_id, version) DO NOTHING`
  const rejected = await hold(stale.payload.quote.id, 'Stale Guest')
  expect(rejected.response.status).toBe(409)
  expect(rejected.payload.error.code).toBe('RATE_CHANGED')
})

test.skipIf(!databaseUrl)('time, capacity and kind validation fail before any reservation exists', async () => {
  const past = await quote({
    resourceId: venueA, kind: 'venue', guestCount: 1, date: '2020-01-01', start: '10:00', end: '11:00',
  })
  expect(past.response.status).toBe(409)
  expect(past.payload.error.code).toBe('SLOT_IN_PAST')

  const wrongKind = await quote({
    resourceId: venueA, kind: 'stay', guestCount: 1, checkIn: '2027-10-01', checkOut: '2027-10-02',
  })
  expect(wrongKind.response.status).toBe(422)
  expect(wrongKind.payload.error.code).toBe('KIND_MISMATCH')

  const tooMany = await quote({
    resourceId: venueA, kind: 'venue', guestCount: 121, date: '2027-10-01', start: '10:00', end: '11:00',
  })
  expect(tooMany.response.status).toBe(409)
  expect(tooMany.payload.error.code).toBe('CAPACITY_EXCEEDED')

  const dst = await quote({
    resourceId: venueB, kind: 'venue', guestCount: 2, date: '2027-03-28', start: '01:00', end: '03:00',
  })
  expect(dst.response.status).toBe(409)
  expect(dst.payload.error.code).toBe('AMBIGUOUS_LOCAL_TIME')

  const stay = await quote({
    resourceId: stayB, kind: 'stay', guestCount: 2, checkIn: '2027-03-27', checkOut: '2027-03-29',
  })
  expect(stay.response.status).toBe(200)
  expect(stay.payload.quote.breakdown.units).toBe(2)
  expect(stay.payload.quote.amountMinor).toBe(24_000_000)

  const invalidRange = await quote({
    resourceId: venueA, kind: 'venue', guestCount: 1, date: '2027-10-01', start: '12:00', end: '11:00',
  })
  expect(invalidRange.response.status).toBe(422)
  expect(invalidRange.payload.error.code).toBe('INVALID_TIME')
})

test.skipIf(!databaseUrl)('overlapping operator blocks are rejected and discovery points validate bounds and precision', async () => {
  const manager = await signIn('manager@lagos-terrace.test')
  const priced = await quote({
    resourceId: venueA, kind: 'venue', guestCount: 2, date: '2027-10-15', start: '14:00', end: '16:00',
  })
  expect(priced.response.status).toBe(200)
  const held = await hold(priced.payload.quote.id, 'Overlap Test Guest')
  expect(held.response.status).toBe(201)

  const blockCsrf = await csrf(manager.cookie, '/calendar')
  const conflictingBlock = await call('/calendar/blocks', {
    ...form({
      _csrf: blockCsrf,
      resourceId: venueA,
      date: '2027-10-15',
      start: '15:00',
      end: '17:00',
      reason: 'Conflicting maintenance',
    }),
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: manager.cookie },
  })
  expect(conflictingBlock.status).toBe(303)
  expect(decodeURIComponent(conflictingBlock.headers.get('location') ?? '')).toContain('overlaps an active hold or confirmed reservation')

  const [blocksCount] = await db`
    SELECT count(*)::int AS count FROM resource_block
    WHERE resource_id = ${venueA}::uuid AND reason = 'Conflicting maintenance'
  ` as Array<{ count: number }>
  expect(blocksCount!.count).toBe(0)

  const catalog = await body(await call('/api/v1/catalog/resources'))
  const amber = (catalog.resources as Json[]).find(r => r.id === venueA)
  const palm = (catalog.resources as Json[]).find(r => r.id === stayA)
  expect(amber?.discoveryPoint).toEqual({
    label: 'Victoria Island, Lagos', latitude: 6.4281, longitude: 3.4219, precision: 'exact',
  })
  expect(palm?.discoveryPoint).toEqual({
    label: 'Victoria Island area, Lagos', latitude: 6.43, longitude: 3.43, precision: 'approximate',
  })

  const listing = '/listings/' + stayA
  const draft = {
    _csrf: await csrf(manager.cookie, listing),
    place: 'Pilot address',
    title: 'Draft Palm Suite',
    description: 'An unsaved description for the Palm Suite.',
    price: '86000.00',
    discoveryPrecision: 'approximate',
  }
  const postListing = (values: Record<string, string>) => call(listing, {
    ...form(values),
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: manager.cookie },
  })
  const search = await postListing({ ...draft, findPlace: '1' })
  expect(search.status).toBe(200)
  const searchHtml = await search.text()
  expect(searchHtml).toContain('Use Guest entrance, Victoria Island')
  const choice = searchHtml.match(/name="placePoint" value="([^"]+)"/)?.[1]?.replaceAll('&amp;', '&')
  expect(choice).toBeDefined()
  const selected = await postListing({ ...draft, placePoint: choice! })
  expect(selected.status).toBe(200)
  const chosen = await selected.text()
  for (const html of [searchHtml, chosen]) {
    expect(html).toContain('value="Draft Palm Suite"')
    expect(html).toContain('An unsaved description for the Palm Suite.')
    expect(html).toContain('value="86000.00"')
  }
  expect(chosen).toContain('value="3.427"')
  expect(chosen).toContain('value="Victoria Island area, Lagos"')
  expect(chosen).not.toContain('value="Guest entrance, Victoria Island"')
  const untouched = await body(await call('/api/v1/catalog/resources/' + stayA))
  expect(untouched.resource.discoveryPoint.label).toBe('Victoria Island area, Lagos')

  const listingCsrf = await csrf(manager.cookie, listing)
  const badLat = await call('/listings/' + stayA, {
    ...form({
      _csrf: listingCsrf,
      title: 'Palm Suite',
      description: 'A quiet garden suite with a king bed, linen sofa and a private terrace.',
      capacity: '4',
      price: '85000.00',
      photo: '/media/palm-suite.svg',
      accessibility: 'Ground-floor suite.',
      discoveryLabel: 'Victoria Island area, Lagos',
      discoveryLatitude: '95',
      discoveryLongitude: '3.425',
      discoveryPrecision: 'approximate',
    }),
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: manager.cookie },
  })
  expect(badLat.status).toBe(422)
  const validationHtml = await badLat.text()
  expect(validationHtml).toContain('Enter both discovery latitude')
  expect(validationHtml).toContain('Find map point')

  const cleared = await call('/listings/' + stayA, {
    ...form({
      _csrf: await csrf(manager.cookie, '/listings/' + stayA),
      title: 'Palm Suite',
      description: 'A quiet garden suite with a king bed, linen sofa and a private terrace.',
      capacity: '4',
      price: '85000.00',
      photo: '/media/palm-suite.svg',
      accessibility: 'Ground-floor suite.',
      discoveryLabel: '',
      discoveryLatitude: '',
      discoveryLongitude: '',
      discoveryPrecision: 'approximate',
    }),
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: manager.cookie },
  })
  expect(cleared.status).toBe(200)
  expect(await cleared.text()).toContain('Find map point')
  const clearedCatalog = await body(await call('/api/v1/catalog/resources/' + stayA))
  expect(clearedCatalog.resource.discoveryPoint).toBeUndefined()

  // Restore seeded discovery point on stayA so catalog fixtures remain consistent.
  await call('/listings/' + stayA, {
    ...form({
      _csrf: await csrf(manager.cookie, '/listings/' + stayA),
      title: 'Palm Suite',
      description: 'A quiet garden suite with a king bed, linen sofa and a private terrace. Nightly rate includes breakfast and a late checkout on request.',
      capacity: '4',
      price: '85000.00',
      photo: '/media/palm-suite.svg',
      accessibility: 'Ground-floor suite with a step-free shower and widened doorway.',
      discoveryLabel: 'Victoria Island area, Lagos',
      discoveryLatitude: '6.43',
      discoveryLongitude: '3.425',
      discoveryPrecision: 'approximate',
    }),
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: manager.cookie },
  })
})

test.skipIf(!databaseUrl)('operators can draft an event with a cap and only approved owners can publish it', async () => {
  const owner = await signIn('owner@lagos-terrace.test')
  const manager = await signIn('manager@lagos-terrace.test')
  const otherOwner = await signIn('owner@kensington-mews.test')
  const frontDesk = await signIn('frontdesk@lagos-terrace.test')
  const unapprovedOwner = await signIn('owner@unapproved-arena.test')
  const formValues = {
    title: 'Pilot general admission',
    description: 'One independent event session.',
    location: 'Victoria Island, Lagos',
    timeZone: 'Africa/Lagos',
    startDate: '2035-03-02',
    startTime: '17:00',
    endDate: '2035-03-02',
    endTime: '19:00',
    capacity: '8',
    price: '2500.50',
  }
  const save = (cookie: string, token: string, values = formValues) => call('/events', {
    ...form({ ...values, _csrf: token }),
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
  })
  const managerCsrf = await csrf(manager.cookie, '/events/new')
  expect(await (await call('/events/new', { headers: { cookie: manager.cookie } })).text())
    .toContain('Maximum attendees')
  expect((await save(manager.cookie, 'forged')).status).toBe(403)
  expect((await save(manager.cookie, managerCsrf, { ...formValues, capacity: '0' })).status).toBe(422)
  const invalid = await save(manager.cookie, managerCsrf, { ...formValues, capacity: '' })
  expect(invalid.status).toBe(422)
  expect(await invalid.text()).toContain('whole capacity from 1 to 10,000')
  expect((await save(frontDesk.cookie, 'unused')).status).toBe(403)
  expect(unapprovedOwner.response).toBeNull()

  const drafted = await save(manager.cookie, managerCsrf)
  expect(drafted.status).toBe(303)
  const path = drafted.headers.get('location')!
  const id = path.split('/').at(-1)!
  const catalogPath = '/api/v1/catalog/events/' + id
  expect((await call(catalogPath)).status).toBe(404)
  expect((await call(path, { headers: { cookie: otherOwner.cookie } })).status).toBe(404)
  expect(await (await call(path, { headers: { cookie: frontDesk.cookie } })).text()).toContain('Maximum attendees 8')

  async function publish(cookie: string) {
    return call(path + '/publish', {
      ...form({ _csrf: await csrf(cookie, '/events') }),
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
    })
  }

  expect((await publish(manager.cookie)).status).toBe(403)
  expect((await publish(otherOwner.cookie)).status).toBe(404)
  expect((await publish(owner.cookie)).status).toBe(303)
  expect((await body(await call(catalogPath))).event).toMatchObject({
    id, title: formValues.title, capacity: 8, priceMinor: 250050,
    startsAt: '2035-03-02T16:00:00.000Z', operatorName: 'Lagos Terrace Collection',
  })
  const catalog = await body(await call('/api/v1/catalog/events'))
  expect(catalog.events.map((item: Json) => item.id)).toContain(id)
})

test.skipIf(!databaseUrl)('exactly one buyer can hold the last event spot and expiry makes it available again', async () => {
  const [event] = await db<{ id: string }[]>`
    INSERT INTO event_session (operator_id, title, description, location, time_zone, starts_at, ends_at,
      capacity, price_minor, publication_state)
    SELECT id, 'One-spot event', 'Last spot test', 'Victoria Island', 'Africa/Lagos',
      now() + interval '2 days', now() + interval '2 days 2 hours', 1, 100000, 'published'
    FROM operator WHERE display_name = 'Lagos Terrace Collection' RETURNING id
  `
  const path = `/api/v1/haven/sandbox/events/${event!.id}/orders`
  const orderInput = () => ({
    buyerRef: randomBytes(32).toString('base64url'), idempotencyKey: crypto.randomUUID(),
    proof: proof(), amountMinor: 100000,
  })
  const first = orderInput()
  const second = orderInput()
  expect((await postJson(path, first, { 'content-type': 'application/json' })).status).toBe(401)
  expect((await postJson(path, { ...first, amountMinor: 1 })).status).toBe(409)
  const [left, right] = await Promise.all([postJson(path, first), postJson(path, second)])
  expect([left.status, right.status].sort()).toEqual([201, 409])
  const winner = left.status === 201 ? first : second
  const loser = left.status === 409 ? first : second
  const held = (await body(left.status === 201 ? left : right)).order
  expect((await body(left.status === 409 ? left : right)).error.code).toBe('SOLD_OUT')
  const orderPath = '/api/v1/haven/sandbox/event-orders/' + held.id
  expect((await call(orderPath, { headers: service({ 'x-event-order-proof': loser.proof }) })).status).toBe(404)
  expect((await call(orderPath, { headers: service({ 'x-event-order-proof': winner.proof }) })).status).toBe(200)
  expect((await body(await postJson(path, winner))).order.id).toBe(held.id)
  expect((await postJson(path, { ...winner, proof: loser.proof })).status).toBe(409)

  await db`UPDATE event_ticket_order SET hold_expires_at = now() - interval '1 minute' WHERE id = ${held.id}::uuid`
  expect((await body(await postJson(path, winner))).order.state).toBe('expired')
  const next = await postJson(path, loser)
  expect(next.status).toBe(201)
  const nextId = (await body(next)).order.id
  await db`UPDATE event_ticket_order SET state = 'issued', hold_expires_at = now() - interval '1 minute'
    WHERE id = ${nextId}::uuid`
  const full = await postJson(path, orderInput())
  expect((await body(full)).error.code).toBe('SOLD_OUT')
})

test.skipIf(!databaseUrl)('a paid event order issues exactly one ticket and replays safely', async () => {
  const path = `/api/v1/haven/sandbox/events/${eventA}/orders`
  const input = eventOrderInput()
  const created = await postJson(path, input)
  expect(created.status).toBe(201)
  const createdPayload = await body(created)
  const order = createdPayload.order
  expect(order).toMatchObject({
    eventId: eventA, state: 'held', paymentState: 'pending', amountMinor: 250_050, currency: 'NGN',
  })
  expect(order.reference).toMatch(/^EV-[0-9A-F]{10}$/)
  expect(createdPayload.payment).toMatchObject({ provider: 'simulated', state: 'pending', amountMinor: 250_050 })
  expect(createdPayload.paymentUrl).toContain('/sandbox/event-pay/')
  expect(createdPayload.paymentUrl).toContain('token=')

  const replay = await postJson(path, input)
  expect(replay.status).toBe(200)
  expect((await body(replay)).order.id).toBe(order.id)
  const conflict = await postJson(path, { ...input, proof: proof() })
  expect(conflict.status).toBe(409)
  expect((await body(conflict)).error.code).toBe('ORDER_CONFLICT')
  const duplicateBuyer = await postJson(path, eventOrderInput(input.buyerRef))
  expect(duplicateBuyer.status).toBe(409)
  expect((await body(duplicateBuyer)).error.code).toBe('BUYER_ALREADY_ALLOCATED')

  const impostor = await eventOrderStatus(order.id, proof())
  expect(impostor.response.status).toBe(404)
  expect((await eventOrderConfirm(order.id, proof())).response.status).toBe(404)

  const paymentPage = await call(eventPaymentParts(createdPayload.paymentUrl).path)
  expect(paymentPage.status).toBe(200)
  const paymentHtml = await paymentPage.text()
  expect(paymentHtml).toContain('Simulated event payment')
  expect(paymentHtml).toContain('Lagos Terrace Live')
  expect(paymentHtml).toContain('₦2,500.50')

  const paid = await payEventProvider(createdPayload.paymentUrl)
  expect(paid.status).toBe(200)
  expect(await paid.text()).toContain('Payment paid')

  const verified = await eventOrderStatus(order.id, input.proof)
  expect(verified.response.status).toBe(200)
  expect(verified.payload.order).toMatchObject({ state: 'issued', paymentState: 'paid' })
  expect(verified.payload.order.confirmedAt).toBeTruthy()
  expect(verified.payload.payment.state).toBe('paid')
  expect(verified.payload.payment.verifiedAt).toBeTruthy()
  expect(verified.payload.ticket.code).toMatch(/^TKT-[0-9A-F]{12}$/)
  expect(verified.payload.ticket.eventId).toBe(eventA)

  const confirmed = await eventOrderConfirm(order.id, input.proof)
  expect(confirmed.response.status).toBe(200)
  expect(confirmed.payload.ticket.id).toBe(verified.payload.ticket.id)
  const repeated = await eventOrderConfirm(order.id, input.proof)
  expect(repeated.response.status).toBe(200)
  expect(repeated.payload.ticket.id).toBe(verified.payload.ticket.id)

  const [tickets] = await db`
    SELECT count(*)::int AS count FROM event_ticket WHERE order_id = ${order.id}::uuid
  ` as Array<{ count: number }>
  expect(tickets!.count).toBe(1)
})

test.skipIf(!databaseUrl)('a failed event payment never issues a ticket or confirms', async () => {
  const path = `/api/v1/haven/sandbox/events/${eventA}/orders`
  const input = eventOrderInput()
  const created = await body(await postJson(path, input))
  const declined = await payEventProvider(created.paymentUrl, 'fail')
  expect(declined.status).toBe(200)
  expect(await declined.text()).toContain('Payment failed')

  const failed = await eventOrderStatus(created.order.id, input.proof)
  expect(failed.response.status).toBe(200)
  expect(failed.payload.order).toMatchObject({ state: 'held', paymentState: 'failed' })
  expect(failed.payload.payment.state).toBe('failed')
  expect(failed.payload.ticket).toBeNull()

  const denied = await eventOrderConfirm(created.order.id, input.proof)
  expect(denied.response.status).toBe(409)
  expect(denied.payload.error.code).toBe('PAYMENT_NOT_VERIFIED')
  const [tickets] = await db`
    SELECT count(*)::int AS count FROM event_ticket WHERE order_id = ${created.order.id}::uuid
  ` as Array<{ count: number }>
  expect(tickets!.count).toBe(0)
})

test.skipIf(!databaseUrl)('a paid event order after hold expiry reconciles without a ticket or displacement', async () => {
  const [event] = await db<{ id: string }[]>`
    INSERT INTO event_session (operator_id, title, description, location, time_zone, starts_at, ends_at,
      capacity, price_minor, publication_state)
    SELECT id, 'Expiry event', 'Paid after expiry test', 'Victoria Island', 'Africa/Lagos',
      now() + interval '3 days', now() + interval '3 days 2 hours', 1, 100000, 'published'
    FROM operator WHERE display_name = 'Lagos Terrace Collection' RETURNING id
  `
  const path = `/api/v1/haven/sandbox/events/${event!.id}/orders`
  const input = { ...eventOrderInput(), amountMinor: 100_000 }
  const created = await body(await postJson(path, input))
  expect(created.order.state).toBe('held')
  expect((await payEventProvider(created.paymentUrl)).status).toBe(200)
  await db`UPDATE event_ticket_order SET hold_expires_at = now() - interval '1 minute'
    WHERE id = ${created.order.id}::uuid`

  const reconciled = await eventOrderStatus(created.order.id, input.proof)
  expect(reconciled.response.status).toBe(200)
  expect(reconciled.payload.order).toMatchObject({ state: 'reconciliation', paymentState: 'paid' })
  expect(reconciled.payload.ticket).toBeNull()
  const confirmed = await eventOrderConfirm(created.order.id, input.proof)
  expect(confirmed.response.status).toBe(200)
  expect(confirmed.payload.order.state).toBe('reconciliation')
  expect(confirmed.payload.ticket).toBeNull()

  const [tickets] = await db`
    SELECT count(*)::int AS count FROM event_ticket WHERE order_id = ${created.order.id}::uuid
  ` as Array<{ count: number }>
  expect(tickets!.count).toBe(0)

  // The reconciled payment must not keep the expired spot from the next buyer.
  const next = await postJson(path, { ...eventOrderInput(), amountMinor: 100_000 })
  expect(next.status).toBe(201)
})

test.skipIf(!databaseUrl)('an operator account buys a ticket without losing operator access', async () => {
  const owner = await signIn('owner@lagos-terrace.test')
  expect(owner.response?.status).toBe(303)
  expect((await call('/team', { headers: { cookie: owner.cookie } })).status).toBe(200)
  expect((await call('/events', { headers: { cookie: owner.cookie } })).status).toBe(200)

  // Haven sends its signed-in account reference as the buyer reference, so the
  // operator buys under the same account instead of a second shadow identity.
  const buyerRef = 'operator-account:owner@lagos-terrace.test'
  const input = eventOrderInput(buyerRef)
  const created = await body(await postJson(`/api/v1/haven/sandbox/events/${eventA}/orders`, input))
  expect((await payEventProvider(created.paymentUrl)).status).toBe(200)
  const confirmed = await eventOrderConfirm(created.order.id, input.proof)
  expect(confirmed.response.status).toBe(200)
  expect(confirmed.payload.ticket).toBeTruthy()
  expect(confirmed.payload.ticket.eventId).toBe(eventA)

  const [stored] = await db<{ buyer_ref: string }[]>`
    SELECT buyer_ref FROM event_ticket_order WHERE id = ${created.order.id}::uuid
  `
  expect(stored!.buyer_ref).toBe(buyerRef)
  expect((await call('/team', { headers: { cookie: owner.cookie } })).status).toBe(200)
  expect((await call('/events', { headers: { cookie: owner.cookie } })).status).toBe(200)
  expect((await call('/events/new', { headers: { cookie: owner.cookie } })).status).toBe(200)
})

test.skipIf(!databaseUrl)('staff can inspect a paid ticket without using it and admit the guest only once', async () => {
  const input = eventOrderInput()
  const created = await body(await postJson(`/api/v1/haven/sandbox/events/${eventA}/orders`, input))
  expect((await payEventProvider(created.paymentUrl)).status).toBe(200)
  const { payload } = await eventOrderConfirm(created.order.id, input.proof)
  const ticket = payload.ticket
  const station = `/events/${eventA}/admission`
  const desk = await signIn('frontdesk@lagos-terrace.test')
  const other = await signIn('owner@kensington-mews.test')
  const token = await csrf(desk.cookie, station)
  const submit = (action: string, cookie = desk.cookie, csrfToken = token) => call(station + '/' + action, {
    ...form({ _csrf: csrfToken, code: ticket.code }),
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
  })

  expect((await call(station)).status).toBe(303)
  expect((await submit('inspect', other.cookie)).status).toBe(404)
  expect((await submit('admit', other.cookie)).status).toBe(404)
  expect((await submit('admit', desk.cookie, 'invalid')).status).toBe(403)
  for (let count = 0; count < 2; count += 1) {
    const inspection = await submit('inspect')
    expect(inspection.status).toBe(200)
    expect(inspection.headers.get('cache-control')).toBe('no-store')
    expect(await inspection.text()).toContain('Admit guest')
  }
  expect(await db`SELECT 1 FROM event_ticket_admission WHERE ticket_id = ${ticket.id}::uuid`).toHaveLength(0)
  const scans = await Promise.all([submit('admit'), submit('admit')])
  expect(scans.map(response => response.status).sort()).toEqual([200, 409])
  expect(await scans.find(response => response.status === 200)!.text()).toContain('Guest admitted')
  const used = await submit('inspect')
  expect(used.status).toBe(409)
  expect(await used.text()).toContain('already been used')
  expect(await db`SELECT 1 FROM event_ticket_admission WHERE ticket_id = ${ticket.id}::uuid`).toHaveLength(1)
  const audit = await db`
    SELECT actor_role FROM audit_event WHERE target_id = ${ticket.id}::uuid AND action = 'event.ticket_admitted'`
  expect(audit).toEqual([{ actor_role: 'front_desk' }])
})

test.skipIf(!databaseUrl)('event cancellation stops sales and admission and refunds each paid order once after payout', async () => {
  const orderPath = `/api/v1/haven/sandbox/events/${eventA}/orders`
  const openOrder = async () => {
    const input = eventOrderInput()
    const response = await postJson(orderPath, input)
    expect(response.status).toBe(201)
    const payload = await body(response) as { order: { id: string }; paymentUrl: string }
    return { input, ...payload }
  }
  const paid = await openOrder()
  const unpaid = await openOrder()
  expect((await payEventProvider(paid.paymentUrl)).status).toBe(200)
  const issued = await eventOrderConfirm(paid.order.id, paid.input.proof)
  expect(issued.response.status).toBe(200)
  const [before] = await db`SELECT simulated_payout_at FROM event_payment_attempt WHERE order_id = ${paid.order.id}::uuid`
  expect(before.simulated_payout_at).toBeInstanceOf(Date)
  const manager = await signIn('manager@lagos-terrace.test')
  const frontDesk = await signIn('frontdesk@lagos-terrace.test')
  const other = await signIn('owner@kensington-mews.test')
  const eventPath = `/events/${eventA}`
  const managerCsrf = await csrf(manager.cookie, eventPath)
  const deskCsrf = await csrf(frontDesk.cookie, eventPath)
  const submit = (action: string, cookie = manager.cookie, token = managerCsrf) => call(eventPath + '/management/' + action, {
    ...form({ _csrf: token, reason: 'The event cannot go ahead.' }),
    headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
  })
  expect((await submit('cancel', frontDesk.cookie, deskCsrf)).status).toBe(403)
  expect((await submit('cancel', other.cookie, await csrf(other.cookie, '/events'))).status).toBe(404)
  expect((await submit('cancel', manager.cookie, 'invalid')).status).toBe(403)
  const cancelled = await Promise.all([submit('cancel'), submit('cancel')])
  expect(cancelled.map(response => response.status)).toEqual([303, 303])
  expect((await call(`/api/v1/catalog/events/${eventA}`)).status).toBe(404)
  expect((await postJson(orderPath, eventOrderInput())).status).toBe(404)
  expect((await call(eventPath + '/admission', { headers: { cookie: frontDesk.cookie } })).status).toBe(404)
  for (const booking of [paid, unpaid]) {
    const replay = await postJson(orderPath, booking.input)
    expect(replay.status).toBe(200)
    const payload = await body(replay)
    expect(payload.order).toMatchObject({ id: booking.order.id, state: 'cancelled' })
    expect(payload).not.toHaveProperty('paymentUrl')
  }
  const returnLink = `href="${config.eventReturnUrl}?booking=${unpaid.order.id}"`
  for (const response of [await call(eventPaymentParts(unpaid.paymentUrl).path), await payEventProvider(unpaid.paymentUrl)]) {
    expect(response.status).toBe(409)
    expect(await response.text()).toContain(returnLink)
  }
  const unpaidStatus = await eventOrderStatus(unpaid.order.id, unpaid.input.proof)
  expect(unpaidStatus.payload).toMatchObject({ order: { state: 'cancelled' }, ticket: null, refund: null })
  const readPaid = async () => (await eventOrderStatus(paid.order.id, paid.input.proof)).payload
  expect(await readPaid()).toMatchObject({
    order: { state: 'cancelled', paymentState: 'paid' }, ticket: null,
    cancellationReason: 'The event cannot go ahead.', refund: { state: 'pending', amountMinor: 250_050 },
  })
  expect((await submit('fail')).status).toBe(303)
  expect((await readPaid()).refund.state).toBe('failed')
  expect((await submit('retry')).status).toBe(303)
  expect((await readPaid()).refund.state).toBe('pending')
  const processed = await Promise.all([submit('process'), submit('process')])
  expect(processed.map(response => response.status)).toEqual([303, 303])
  expect((await readPaid()).refund.state).toBe('processed')
  expect((await submit('fail')).status).toBe(303)
  expect((await readPaid()).refund.state).toBe('processed')
  expect(await db`SELECT order_id FROM event_refund WHERE order_id = ${paid.order.id}::uuid`).toHaveLength(1)
  const [after] = await db`SELECT simulated_payout_at FROM event_payment_attempt WHERE order_id = ${paid.order.id}::uuid`
  expect(after.simulated_payout_at).toEqual(before.simulated_payout_at)
})

test.skipIf(!databaseUrl)('the financial Overview combines sandbox records and scopes drill-down to the workspace', async () => {
  const [owner, desk, other] = await Promise.all([
    signIn('owner@lagos-terrace.test'), signIn('frontdesk@lagos-terrace.test'), signIn('owner@kensington-mews.test'),
  ])
  expect((await call('/')).headers.get('location')).toBe('/sign-in')
  const deskHome = await call('/?status=verified', { headers: { cookie: desk.cookie } })
  expect(deskHome.headers.get('location')).toBe('/today')
  const today = await call('/today', { headers: { cookie: desk.cookie } })
  expect(await today.text()).toContain('Today at a glance')

  const [event] = await db<{ id: string }[]>`
    INSERT INTO event_session (operator_id, title, description, location, time_zone,
      starts_at, ends_at, capacity, price_minor, publication_state)
    SELECT operator_id, 'Overview event', description, location, time_zone,
      now() + interval '2 months', now() + interval '2 months 2 hours', 10, price_minor, 'published'
    FROM event_session WHERE id = ${eventA}::uuid RETURNING id`
  const path = '/api/v1/haven/sandbox/events/' + event!.id + '/orders'
  const input = eventOrderInput()
  const ticket = await body(await postJson(path, input))
  expect((await payEventProvider(ticket.paymentUrl)).status).toBe(200)
  expect((await eventOrderConfirm(ticket.order.id, input.proof)).response.status).toBe(200)
  const pending = await body(await postJson(path, eventOrderInput()))
  const old = await body(await postJson(path, eventOrderInput()))
  const expired = await body(await postJson(path, eventOrderInput()))

  const stayDay = new Date(Date.now() + 120 * 86_400_000).toISOString().slice(0, 10)
  const endDay = new Date(Date.now() + 122 * 86_400_000).toISOString().slice(0, 10)
  const { payload: quoted } = await quote({ kind: 'stay', resourceId: stayA, guestCount: 2, checkIn: stayDay, checkOut: endDay })
  const stay = await hold(quoted.quote.id)
  expect((await payProvider(stay.payload.paymentUrl)).status).toBe(200)
  const paidStay = await status(stay.payload.reservation.id, stay.proof)
  expect(paidStay.payload.reservation.paymentState).toBe('paid')

  const [dates] = await db<{ current_day: Date; earlier_day: Date }[]>`
    SELECT date_trunc('day', now() AT TIME ZONE 'Africa/Lagos') AT TIME ZONE 'Africa/Lagos' - interval '12 hours' AS current_day,
           date_trunc('day', now() AT TIME ZONE 'Africa/Lagos') AT TIME ZONE 'Africa/Lagos' - interval '9 days' AS earlier_day`
  const at = dates!.current_day
  await db.begin(async tx => {
    await tx`UPDATE reservation SET created_at = ${at} WHERE id = ${stay.payload.reservation.id}::uuid`
    await tx`UPDATE payment_attempt SET verified_at = ${at} WHERE reservation_id = ${stay.payload.reservation.id}::uuid`
    await tx`UPDATE operator_payout SET paid_at = ${at} WHERE reservation_id = ${stay.payload.reservation.id}::uuid`
    await tx`UPDATE event_ticket_order SET created_at = ${at} WHERE id IN
      (${ticket.order.id}::uuid, ${pending.order.id}::uuid, ${expired.order.id}::uuid)`
    await tx`UPDATE event_ticket_order SET created_at = ${dates!.earlier_day} WHERE id = ${old.order.id}::uuid`
    await tx`UPDATE event_ticket_order SET hold_expires_at = ${at} WHERE id = ${expired.order.id}::uuid`
    await tx`UPDATE event_payment_attempt SET verified_at = ${at}, simulated_payout_at = ${at}
      WHERE order_id = ${ticket.order.id}::uuid`
    await tx`INSERT INTO event_refund (order_id, payment_id, amount_minor, state, updated_at)
      SELECT order_id, id, amount_minor, 'processed', ${at} FROM event_payment_attempt WHERE order_id = ${ticket.order.id}::uuid`
  })

  const overview = (params: string, cookie = owner.cookie) => call('/?' + params, { headers: { cookie } })
  const refunded = await overview('days=7&status=refunded')
  const refundedBody = await refunded.text()
  expect(refunded.status).toBe(200)
  expect(refunded.headers.get('cache-control')).toBe('no-store')
  expect(refundedBody).toContain('Refunded checkouts')
  expect(refundedBody).toContain(ticket.order.reference)
  expect(refundedBody).toContain('/events/' + event!.id)
  expect(refundedBody).toContain('Settlement unverified')
  expect(refundedBody).toContain('Test refunds processed</h2>\n      <strong>₦2,500.50')
  expect(refundedBody).not.toContain(stay.payload.reservation.reference)

  const verified = await (await overview('days=7&status=verified')).text()
  expect(verified).toContain('/bookings/' + stay.payload.reservation.id)
  expect(verified).not.toContain(ticket.order.reference)
  const currentPending = await (await overview('days=7&status=pending')).text()
  expect(currentPending).toContain(pending.order.reference)
  expect(currentPending).not.toContain(old.order.reference)
  expect(currentPending).not.toContain(expired.order.reference)
  expect(await (await overview('days=14&status=pending')).text()).toContain(old.order.reference)
  expect(await (await overview('days=7&status=closed')).text()).toContain(expired.order.reference)
  const foreign = await (await overview('days=14&status=refunded&operatorId=0a000000-0000-4000-8000-000000000001', other.cookie)).text()
  expect(foreign).not.toContain(ticket.order.reference)
  expect(foreign).toContain('No checkouts in this view.')
})
