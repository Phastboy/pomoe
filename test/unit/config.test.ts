import { expect, test } from 'bun:test'
import { assertRuntimeConfig, loadConfig } from '../../src/config'

const token = 'a'.repeat(43)

function source(overrides: Record<string, string | undefined> = {}) {
  return {
    DATABASE_URL: 'postgresql://postgres@127.0.0.1:5432/venues_and_stays',
    SERVICE_TOKEN: token,
    ...overrides,
  }
}

test('loads safe development defaults and trims configured origins', () => {
  const config = loadConfig(source())
  expect(config.nodeEnv).toBe('development')
  expect(config.host).toBe('127.0.0.1')
  expect(config.port).toBe(3200)
  expect(config.publicUrl).toBe('http://localhost:3200/')
  expect(config.returnUrl).toBe('http://localhost:3101/venues/checkout')
  expect(config.holdMinutes).toBe(15)
  expect(config.quoteMinutes).toBe(10)
  expect(config.seedPassword).toBe('haven-demo-password')
  expect(loadConfig(source({ PUBLIC_URL: 'https://operator.example.test' })).publicUrl)
    .toBe('https://operator.example.test/')
})

test('refuses live sales and unsafe or incomplete secrets', () => {
  expect(() => loadConfig(source({ LIVE_SALES_ENABLED: 'true' }))).toThrow('Live sales are disabled')
  expect(() => loadConfig(source({ LIVE_SALES_ENABLED: '1' }))).toThrow('Live sales are disabled')
  expect(() => loadConfig(source({ SERVICE_TOKEN: '' }))).toThrow('SERVICE_TOKEN is required')
  expect(() => loadConfig(source({ SERVICE_TOKEN: 'short' }))).toThrow('43-128 character base64url')
  expect(() => loadConfig(source({ SERVICE_TOKEN: 'a'.repeat(43) + '!' }))).toThrow('base64url')
  expect(configWith({ LIVE_SALES_ENABLED: 'false' }).serviceToken).toBe(token)
})

function configWith(overrides: Record<string, string | undefined>) {
  return loadConfig(source(overrides))
}

test('validates ports, origins and hold windows', () => {
  expect(() => loadConfig(source({ PORT: '0' }))).toThrow('PORT must be an integer')
  expect(() => loadConfig(source({ PORT: '65536' }))).toThrow('PORT must be an integer')
  expect(() => loadConfig(source({ PORT: 'abc' }))).toThrow('PORT must be an integer')
  expect(() => loadConfig(source({ PUBLIC_URL: 'http://operator.example.test' }))).toThrow('loopback HTTP')
  expect(() => loadConfig(source({ PUBLIC_URL: 'ftp://localhost:3200' }))).toThrow('loopback HTTP')
  expect(() => loadConfig(source({ PUBLIC_URL: 'http://user:pass@localhost:3200' }))).toThrow('credentials')
  expect(() => loadConfig(source({ HAVEN_SANDBOX_RETURN_URL: 'http://haven.example.test/checkout' })))
    .toThrow('loopback HTTP')
  expect(() => loadConfig(source({ HOLD_MINUTES: '0' }))).toThrow('HOLD_MINUTES')
  expect(() => loadConfig(source({ HOLD_MINUTES: '1441' }))).toThrow('HOLD_MINUTES')
  expect(() => loadConfig(source({ QUOTE_MINUTES: '1.5' }))).toThrow('QUOTE_MINUTES')
  expect(loadConfig(source({ HOLD_MINUTES: '30', QUOTE_MINUTES: '5' })).holdMinutes).toBe(30)
})

test('requires HTTPS in production and falls back unknown environments to development', () => {
  const insecure = loadConfig(source({ NODE_ENV: 'production' }))
  expect(insecure.nodeEnv).toBe('production')
  expect(() => assertRuntimeConfig(insecure)).toThrow('HTTPS PUBLIC_URL')
  expect(() => assertRuntimeConfig(loadConfig(source({
    NODE_ENV: 'production', PUBLIC_URL: 'https://operator.example.test',
  })))).not.toThrow()
  expect(loadConfig(source({ NODE_ENV: 'staging' })).nodeEnv).toBe('development')
})

test('loads optional shared-issuer linking only when all settings are present', () => {
  expect(loadConfig(source()).oidc).toBeUndefined()
  const oidc = {
    POMOE_OIDC_ISSUER: 'https://auth.example.test',
    POMOE_OIDC_CLIENT_ID: 'pomoe',
    POMOE_OIDC_CLIENT_SECRET: 'secret',
    POMOE_OIDC_REDIRECT_URI: 'http://localhost:3200/auth/oidc/callback',
  }
  expect(loadConfig(source(oidc)).oidc).toEqual({
    issuer: 'https://auth.example.test', clientId: 'pomoe', clientSecret: 'secret',
    redirectUri: 'http://localhost:3200/auth/oidc/callback',
  })
  expect(() => loadConfig(source({ POMOE_OIDC_ISSUER: 'https://auth.example.test' })))
    .toThrow('Configure all POMOE_OIDC')
  expect(() => loadConfig(source({ ...oidc, POMOE_OIDC_REDIRECT_URI: 'http://other.example.test/callback' })))
    .toThrow('POMOE_OIDC_REDIRECT_URI')
  expect(() => loadConfig(source({ ...oidc, POMOE_OIDC_ISSUER: 'ftp://auth.example.test' })))
    .toThrow('POMOE_OIDC_ISSUER requires HTTPS or a loopback HTTP origin')
  expect(() => loadConfig(source({ ...oidc, POMOE_OIDC_ISSUER: 'http://auth.example.test' })))
    .toThrow('POMOE_OIDC_ISSUER requires HTTPS or a loopback HTTP origin')
  expect(() => loadConfig(source({ ...oidc, POMOE_OIDC_ISSUER: 'https://user:secret@auth.example.test' })))
    .toThrow('POMOE_OIDC_ISSUER must not contain credentials')
  expect(loadConfig(source({ ...oidc, POMOE_OIDC_ISSUER: 'http://127.0.0.1:4100' })).oidc?.issuer)
    .toBe('http://127.0.0.1:4100')
})
