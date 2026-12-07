import { afterAll, expect, test } from 'bun:test'
import { SQL } from 'bun'
import { createApp } from '../../src/app'
import { loadConfig } from '../../src/config'
import { postgresOidcStore } from '../../src/features/oidc/repository'

const databaseUrl = process.env.VENUES_TEST_DATABASE_URL ?? process.env.DATABASE_URL
const serviceToken = 'local-sandbox-service-token-0123456789abcdefghijkl'
const password = process.env.SEED_PASSWORD || 'haven-demo-password'
const origin = 'http://localhost:3200'
const issuer = 'https://auth.sandbox.test'

const operatorA = '0a000000-0000-4000-8000-000000000001'
const venueA = '0a200000-0000-4000-8000-000000000001'
const stayA = '0a200000-0000-4000-8000-000000000002'
const draftA = '0a200000-0000-4000-8000-000000000003'
const venueC = '0c200000-0000-4000-8000-000000000001'
const ownerA = '0a400000-0000-4000-8000-000000000001'
const managerA = '0a400000-0000-4000-8000-000000000002'
const managerMembershipA = '0a500000-0000-4000-8000-000000000002'

const db = new SQL(databaseUrl ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 10 })
const config = loadConfig({
  DATABASE_URL: databaseUrl,
  SERVICE_TOKEN: serviceToken,
  PUBLIC_URL: origin,
  POMOE_OIDC_MIGRATION_ENABLED: 'true',
  HAVEN_SANDBOX_RETURN_URL: 'http://localhost:3101/venues/checkout',
  POMOE_OIDC_ISSUER: issuer,
  POMOE_OIDC_CLIENT_ID: 'pomoe-test',
  POMOE_OIDC_CLIENT_SECRET: 'test-client-secret',
  POMOE_OIDC_REDIRECT_URI: origin + '/auth/oidc/callback',
})
const app = createApp(db, config, async () => [])

type Json = Record<string, any>

async function call(path: string, init: RequestInit = {}) {
  return app.fetch(new Request(origin + path, init))
}

async function body(response: Response): Promise<Json> {
  return response.json() as Promise<Json>
}

async function route(kind: string, id: string, token = serviceToken) {
  const response = await call(`/api/v1/haven/listing-inquiries/route?kind=${kind}&id=${id}`, {
    headers: token ? { authorization: 'Bearer ' + token } : {},
  })
  return { response, payload: await body(response) }
}

async function signIn(email: string) {
  const response = await call('/sign-in/local', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ email, password }).toString(),
  })
  return { response, cookie: response.headers.get('set-cookie')?.split(';')[0] ?? '' }
}

async function csrf(cookie: string, path: string) {
  const response = await call(path, { headers: { cookie } })
  const html = await response.text()
  const match = /name="_csrf" value="([^"]+)"/.exec(html)
  if (!match) throw new Error(`No CSRF token on ${path}`)
  return match[1]!
}

function form(cookie: string, values: Record<string, string> = {}) {
  return {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(values).toString(),
  }
}

async function link(staffId: string, subject: string) {
  await db`INSERT INTO staff_oidc_link (iss, sub, staff_id, email)
    VALUES (${issuer}, ${subject}, ${staffId}, ${subject + '@example.test'})
    ON CONFLICT (iss, sub) DO NOTHING`
}

afterAll(async () => {
  await db.close()
})

test.skipIf(!databaseUrl)('route lookup requires the trusted service credential and a valid listing key', async () => {
  const missing = await route('venue', venueA, '')
  expect(missing.response.status).toBe(401)
  expect(missing.payload.error.code).toBe('SERVICE_UNAUTHORIZED')

  const wrong = await route('venue', venueA, 'wrong-token')
  expect(wrong.response.status).toBe(401)

  const invalidKind = await route('hotel', venueA)
  expect(invalidKind.response.status).toBe(422)
  expect(invalidKind.payload.error.code).toBe('INVALID_ROUTE_QUERY')

  const invalidId = await route('venue', 'not-a-uuid')
  expect(invalidId.response.status).toBe(422)
})

test.skipIf(!databaseUrl)('only published listings of approved operators with a linked active recipient resolve', async () => {
  const before = await route('venue', venueA)
  expect(before.response.status).toBe(200)
  expect(before.payload).toEqual({ route: null })

  await link(ownerA, 'owner-a')
  const venue = await route('venue', venueA)
  expect(venue.response.status).toBe(200)
  expect(venue.payload.route).toEqual({
    operatorId: operatorA,
    recipient: { issuer, subject: 'owner-a' },
  })

  const stay = await route('stay', stayA)
  expect(stay.payload.route).toEqual(venue.payload.route)
  expect((await route('venue', stayA)).payload.route).toBeNull()
  expect((await route('stay', draftA)).payload.route).toBeNull()
  expect((await route('venue', venueC)).payload.route).toBeNull()
  expect((await route('event', '0a600000-0000-4000-8000-0000000000ff')).payload.route).toBeNull()
})

test.skipIf(!databaseUrl)('published future events resolve through the same operator recipient', async () => {
  const routingEvent = crypto.randomUUID()
  try {
    await db`INSERT INTO event_session
        (id, operator_id, title, description, location, time_zone, starts_at, ends_at, capacity, price_minor, publication_state)
      VALUES (${routingEvent}, ${operatorA}, 'Haven Routing Session', 'A test session for inquiry routing.',
        'Victoria Island', 'Africa/Lagos', now() + interval '30 days', now() + interval '30 days 2 hours',
        40, 1_500_000, 'published')`
    await link(ownerA, 'owner-a')
    const published = await route('event', routingEvent)
    expect(published.payload.route).toEqual({
      operatorId: operatorA,
      recipient: { issuer, subject: 'owner-a' },
    })
    await db`UPDATE event_session SET publication_state = 'draft' WHERE id = ${routingEvent}`
    expect((await route('event', routingEvent)).payload.route).toBeNull()
  } finally {
    await db`DELETE FROM event_session WHERE id = ${routingEvent}`
  }
})

test.skipIf(!databaseUrl)('owners choose one active recipient and other roles cannot change it', async () => {
  const owner = await signIn('owner@lagos-terrace.test')
  const manager = await signIn('manager@lagos-terrace.test')
  const token = await csrf(owner.cookie, '/team')
  const page = await call('/team', { headers: { cookie: owner.cookie } })
  const html = await page.text()
  expect(html).toContain('Inquiry recipient')
  expect(html).toContain('Send listing inquiries to')

  const denied = await call('/team/inquiries/recipient', form(manager.cookie, {
    _csrf: await csrf(manager.cookie, '/'), staffId: managerA,
  }))
  expect(denied.status).toBe(403)

  await link(managerA, 'manager-a')
  const saved = await call('/team/inquiries/recipient', form(owner.cookie, { _csrf: token, staffId: managerA }))
  expect(saved.status).toBe(303)
  expect(saved.headers.get('location')).toBe('/team?recipient=saved')
  const selected = await route('venue', venueA)
  expect(selected.payload.route.recipient.subject).toBe('manager-a')

  const restored = await call('/team/inquiries/recipient', form(owner.cookie, { _csrf: token, staffId: ownerA }))
  expect(restored.status).toBe(303)
  expect((await route('venue', venueA)).payload.route.recipient.subject).toBe('owner-a')
})

test.skipIf(!databaseUrl)('revoking the recipient membership stops new inquiries immediately', async () => {
  const operatorId = crypto.randomUUID()
  const staffId = crypto.randomUUID()
  const propertyId = crypto.randomUUID()
  const resourceId = crypto.randomUUID()
  const membershipId = crypto.randomUUID()
  const subject = 'revoked-recipient'
  try {
    await db.begin(async tx => {
      await tx`INSERT INTO staff (id, email, display_name, password_hash)
        VALUES (${staffId}, ${subject + '@example.test'}, 'Routing Recipient',
          ${await Bun.password.hash(password, { algorithm: 'argon2id' })})`
      await tx`INSERT INTO operator (id, display_name, approved, inquiry_recipient_staff_id)
        VALUES (${operatorId}, 'Routing Revocation Test', true, ${staffId})`
      await tx`INSERT INTO membership (id, operator_id, staff_id, role)
        VALUES (${membershipId}, ${operatorId}, ${staffId}, 'owner')`
      await tx`INSERT INTO property (id, operator_id, name, city, time_zone, public_location,
          arrival_address, arrival_instructions)
        VALUES (${propertyId}, ${operatorId}, 'Routing Property', 'Lagos', 'Africa/Lagos',
          'Victoria Island', 'Private arrival address', 'Test instructions')`
      await tx`INSERT INTO resource (id, operator_id, property_id, kind, title, description,
          capacity, publication_state)
        VALUES (${resourceId}, ${operatorId}, ${propertyId}, 'venue', 'Routing Hall',
          'A published venue used to prove recipient revocation.', 10, 'published')`
    })
    await db`INSERT INTO staff_oidc_link (iss, sub, staff_id, email)
      VALUES (${issuer}, ${subject}, ${staffId}, ${subject + '@example.test'})`

    expect((await route('venue', resourceId)).payload.route).toMatchObject({
      operatorId, recipient: { issuer, subject },
    })

    await db`UPDATE membership SET revoked_at = now() WHERE id = ${membershipId}`
    expect((await route('venue', resourceId)).payload.route).toBeNull()
  } finally {
    await db`DELETE FROM operator WHERE id = ${operatorId}`
  }
})

test.skipIf(!databaseUrl)('a linked subject cannot be shared by two staff members', async () => {
  const store = postgresOidcStore(db)
  const staffId = crypto.randomUUID()
  try {
    await db`INSERT INTO staff (id, email, display_name, password_hash)
      VALUES (${staffId}, ${'conflict-' + staffId + '@example.test'}, 'Conflict Staff',
        ${await Bun.password.hash(password, { algorithm: 'argon2id' })})`
    await link(ownerA, 'owner-a')
    expect(await store.link({ iss: issuer, sub: 'owner-a', staffId, email: 'conflict@example.test' }))
      .toBe('conflict')
    expect(await store.link({ iss: issuer, sub: 'unique-' + staffId, staffId, email: 'unique@example.test' }))
      .toBe('ok')
    await store.unlink(staffId, issuer)
    const [remaining] = await db<{ count: number }[]>`
      SELECT count(*)::int AS count FROM staff_oidc_link WHERE staff_id = ${staffId}`
    expect(remaining!.count).toBe(0)
  } finally {
    await db`DELETE FROM staff WHERE id = ${staffId}`
  }
})

test.skipIf(!databaseUrl)('concurrent identity linking returns conflict for either uniqueness constraint', async () => {
  const store = postgresOidcStore(db)
  const identity = (iss: string, sub: string, staffId: string) => ({ iss, sub, staffId, email: 'synthetic@example.test' })
  const sameSubject = 'https://subject-race.example.test'
  const sameStaff = 'https://staff-race.example.test'
  try {
    for (const [first, second] of [
      [identity(sameSubject, 'subject', ownerA), identity(sameSubject, 'subject', managerA)],
      [identity(sameStaff, 'first', ownerA), identity(sameStaff, 'second', ownerA)],
    ] as const) {
      const results = await Promise.all([store.link(first), store.link(second)])
      expect(results.toSorted()).toEqual(['conflict', 'ok'])
      const winner = results[0] === 'ok' ? first : second
      const loser = results[0] === 'ok' ? second : first
      expect(await store.link(winner)).toBe('ok')
      expect(await store.link(loser)).toBe('conflict')
    }
  } finally {
    await db`DELETE FROM staff_oidc_link WHERE iss IN (${sameSubject}, ${sameStaff})`
  }
})

test.skipIf(!databaseUrl)('the account page exposes shared sign-in linking to the signed-in staff member', async () => {
  const owner = await signIn('owner@lagos-terrace.test')
  const page = await call('/account', { headers: { cookie: owner.cookie } })
  const html = await page.text()
  expect(page.status).toBe(200)
  expect(html).toContain('Shared sign-in')
  expect(html).toContain('owner-a@example.test')
  expect(html).toContain('Remove shared sign-in')
})
