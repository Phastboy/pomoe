import { afterAll, expect, test } from 'bun:test'
import { SQL } from 'bun'
import { createApp } from '../../src/app'
import { loadConfig } from '../../src/config'
import { startStaffSession } from '../../src/features/auth'
import { provisionOperator } from '../../src/features/oidc/provisioning'

const databaseUrl = process.env.VENUES_TEST_DATABASE_URL ?? process.env.DATABASE_URL
const db = new SQL(databaseUrl ?? 'postgresql://unused@127.0.0.1:1/unused')
const origin = 'http://localhost:3200'
const issuer = 'https://issuer.staff-sign-in.test'
const staffId = '0a400000-0000-4000-8000-000000000001'
const env = {
  DATABASE_URL: databaseUrl,
  SERVICE_TOKEN: 'local-sandbox-service-token-0123456789abcdefghijkl',
  PUBLIC_URL: origin,
  POMOE_OIDC_ISSUER: issuer,
  POMOE_OIDC_CLIENT_ID: 'pomoe-test',
  POMOE_OIDC_CLIENT_SECRET: 'test-client-secret',
  POMOE_OIDC_REDIRECT_URI: origin + '/auth/oidc/callback',
}
const config = loadConfig(env)
const app = createApp(db, config)
const migrationApp = createApp(db, loadConfig({ ...env, POMOE_OIDC_MIGRATION_ENABLED: 'true' }))
const call = (path: string, init: RequestInit = {}) => app.fetch(new Request(origin + path, init))

afterAll(async () => { await db.close() })

test.skipIf(!databaseUrl)('Your ID is the default and unconfigured sign-in fails with an HTML error', async () => {
  const missingIssuer = createApp(db, loadConfig({
    DATABASE_URL: databaseUrl,
    SERVICE_TOKEN: env.SERVICE_TOKEN,
    PUBLIC_URL: origin,
  }))
  const response = await missingIssuer.fetch(new Request(origin + '/sign-in'))
  expect(response.status).toBe(503)
  expect(await response.text()).toContain('Sign-in unavailable')
  expect((await call('/sign-in/local')).status).toBe(404)
  expect((await call('/sign-in/local', { method: 'POST' })).status).toBe(404)
  expect((await call('/account/oidc/link', { method: 'POST' })).status).toBe(404)
  expect((await call('/auth/oidc/callback?state=unused&code=unused')).status).toBe(400)
})

test.skipIf(!databaseUrl)('shared sign-in requires the exact staff identity and unlinking revokes its session', async () => {
  const claims = { iss: issuer, sub: 'linked-owner', email: 'owner@example.test', emailVerified: true as const }
  await db`INSERT INTO staff_oidc_link (iss, sub, staff_id, email)
    VALUES (${claims.iss}, ${claims.sub}, ${staffId}, ${claims.email})`
  try {
    expect(await startStaffSession(db, config, { ...claims, sub: 'haven-only' })).toBeNull()
    expect(await startStaffSession(db, config, { ...claims, iss: 'https://elsewhere.test' })).toBeNull()
    const response = await startStaffSession(db, config, claims)
    expect(response?.headers.get('location')).toBe('/')
    const cookie = response?.headers.get('set-cookie')?.split(';')[0] ?? ''
    expect(cookie).toMatch(/^vs_operator_session=/)
    expect((await call('/team', { headers: { cookie } })).status).toBe(200)
    const account = await call('/account', { headers: { cookie } })
    expect(await account.text()).not.toContain('Remove shared sign-in')

    await db`DELETE FROM staff_oidc_link WHERE iss = ${claims.iss} AND sub = ${claims.sub}`
    expect((await call('/team', { headers: { cookie } })).headers.get('location')).toBe('/sign-in')
    expect(await startStaffSession(db, config, claims)).toBeNull()
  } finally {
    await db`DELETE FROM staff_oidc_link WHERE iss = ${claims.iss} AND sub = ${claims.sub}`
  }
})

test.skipIf(!databaseUrl)('the temporary local session works only while migration is enabled', async () => {
  const login = await migrationApp.fetch(new Request(origin + '/sign-in/local', {
    method: 'POST',
    body: new URLSearchParams({
      email: 'owner@lagos-terrace.test',
      password: process.env.SEED_PASSWORD || 'haven-demo-password',
    }),
  }))
  expect(login.headers.get('location')).toBe('/account')
  const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? ''
  expect(cookie).toMatch(/^vs_operator_session=/)
  expect((await migrationApp.fetch(new Request(origin + '/account', { headers: { cookie } }))).status).toBe(200)
  expect((await call('/account', { headers: { cookie } })).headers.get('location')).toBe('/sign-in')
})

test.skipIf(!databaseUrl)('approved first-time operators can use Your ID without a Pomoe password', async () => {
  const input = {
    issuer, subject: 'new-operator-subject', email: 'new-operator@example.test',
    staffName: 'New Operator', workspace: 'New Operator Workspace',
  }
  const claims = { iss: issuer, sub: input.subject, email: input.email, emailVerified: true as const }
  expect(await startStaffSession(db, config, claims)).toBeNull()

  const operatorId = await provisionOperator(db, input)
  try {
    const [staff] = await db<{ password_hash: string | null; role: string }[]>`
      SELECT s.password_hash, m.role
      FROM staff s JOIN membership m ON m.staff_id = s.id
      WHERE s.email = ${input.email} AND m.operator_id = ${operatorId}`
    expect(staff).toEqual({ password_hash: null, role: 'owner' })
    await expect(provisionOperator(db, input)).rejects.toThrow('already uses this email')
    const anotherEmail = { ...input, email: 'different-new-operator@example.test' }
    await expect(provisionOperator(db, anotherEmail)).rejects.toThrow('already linked')
    expect(await db`SELECT 1 FROM staff WHERE email = ${anotherEmail.email}`).toHaveLength(0)
    expect(await db`SELECT 1 FROM operator WHERE display_name = ${input.workspace}`).toHaveLength(1)

    const login = await startStaffSession(db, config, claims)
    expect(login?.status).toBe(303)
    const cookie = login?.headers.get('set-cookie')?.split(';')[0] ?? ''
    expect((await call('/team', { headers: { cookie } })).status).toBe(200)
  } finally {
    await db`DELETE FROM operator WHERE id = ${operatorId}`
    await db`DELETE FROM staff WHERE email = ${input.email}`
  }
})
