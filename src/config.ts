import type { OidcConfig } from './features/oidc/contracts'

export type EnvSource = Record<string, string | undefined>

export type Config = {
  nodeEnv: 'development' | 'test' | 'production'
  host: string
  port: number
  databaseUrl: string
  publicUrl: string
  serviceToken: string
  returnUrl: string
  eventReturnUrl: string
  holdMinutes: number
  quoteMinutes: number
  seedPassword: string
  /** Optional shared issuer for explicit staff identity linking. */
  oidc: OidcConfig | undefined
  geoapifyApiKey?: string | undefined
}

const loopback = new Set(['localhost', '127.0.0.1', '[::1]'])

function required(source: EnvSource, key: string, fallback?: string): string {
  const value = source[key]?.trim() || fallback
  if (!value) throw new Error(`${key} is required`)
  return value
}

function readPort(value: string | undefined): number {
  const port = value === undefined ? 3200 : Number(value)
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('PORT must be an integer between 1 and 65535')
  return port
}

function readUrl(value: string, key: string): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error(`${key} must be an absolute URL`)
  }
  if (url.username || url.password) throw new Error(`${key} must not contain credentials`)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback.has(url.hostname)))
    throw new Error(`${key} requires HTTPS or a loopback HTTP origin`)
  return url.href
}

function readToken(value: string): string {
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(value))
    throw new Error('SERVICE_TOKEN must be a 43-128 character base64url secret')
  return value
}

function readMinutes(value: string | undefined, fallback: number, key: string): number {
  if (value === undefined) return fallback
  const minutes = Number(value)
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440)
    throw new Error(`${key} must be an integer between 1 and 1440 minutes`)
  return minutes
}

function readOidc(source: EnvSource, publicUrl: string): OidcConfig | undefined {
  const issuer = source.POMOE_OIDC_ISSUER?.trim()
  const clientId = source.POMOE_OIDC_CLIENT_ID?.trim()
  const clientSecret = source.POMOE_OIDC_CLIENT_SECRET?.trim()
  const redirectUri = source.POMOE_OIDC_REDIRECT_URI?.trim()
  const values = [issuer, clientId, clientSecret, redirectUri]
  if (values.every(value => !value)) return undefined
  if (values.some(value => !value))
    throw new Error('Configure all POMOE_OIDC_ISSUER, POMOE_OIDC_CLIENT_ID, POMOE_OIDC_CLIENT_SECRET and POMOE_OIDC_REDIRECT_URI settings together')
  const issuerUrl = new URL(issuer!)
  const redirectUrl = new URL(redirectUri!)
  if ((issuerUrl.protocol !== 'http:' && issuerUrl.protocol !== 'https:') || issuerUrl.username || issuerUrl.password)
    throw new Error('Configure an HTTP OIDC issuer origin without credentials')
  if (redirectUrl.origin !== new URL(publicUrl).origin ||
    (redirectUrl.protocol !== 'http:' && redirectUrl.protocol !== 'https:'))
    throw new Error('POMOE_OIDC_REDIRECT_URI must belong to the configured Pomoe public origin')
  return { issuer: issuer!, clientId: clientId!, clientSecret: clientSecret!, redirectUri: redirectUri! }
}

export function loadConfig(source: EnvSource = Bun.env): Config {
  const port = readPort(source.PORT)
  const nodeEnv = source.NODE_ENV === 'production' || source.NODE_ENV === 'test'
    ? source.NODE_ENV : 'development'
  if (source.LIVE_SALES_ENABLED === 'true' || source.LIVE_SALES_ENABLED === '1')
    throw new Error('Live sales are disabled for this pilot')
  return {
    nodeEnv,
    host: source.HOST?.trim() || '127.0.0.1',
    port,
    databaseUrl: required(source, 'DATABASE_URL',
      'postgresql://postgres@127.0.0.1:5432/venues_and_stays'),
    publicUrl: readUrl(source.PUBLIC_URL || `http://localhost:${port}`, 'PUBLIC_URL'),
    serviceToken: readToken(required(source, 'SERVICE_TOKEN')),
    returnUrl: readUrl(required(source, 'HAVEN_SANDBOX_RETURN_URL',
      'http://localhost:3101/venues/checkout'), 'HAVEN_SANDBOX_RETURN_URL'),
    eventReturnUrl: readUrl(required(source, 'HAVEN_EVENT_RETURN_URL',
      'http://localhost:3101/events/checkout'), 'HAVEN_EVENT_RETURN_URL'),
    holdMinutes: readMinutes(source.HOLD_MINUTES, 15, 'HOLD_MINUTES'),
    quoteMinutes: readMinutes(source.QUOTE_MINUTES, 10, 'QUOTE_MINUTES'),
    seedPassword: source.SEED_PASSWORD || 'haven-demo-password',
    oidc: readOidc(source, source.PUBLIC_URL || `http://localhost:${port}`),
    geoapifyApiKey: source.GEOAPIFY_API_KEY?.trim() || undefined,
  }
}

export function assertRuntimeConfig(config: Config): void {
  if (!config.databaseUrl) throw new Error('DATABASE_URL is required')
  if (config.nodeEnv === 'production' && !config.publicUrl.startsWith('https:'))
    throw new Error('Production requires an HTTPS PUBLIC_URL')
}
