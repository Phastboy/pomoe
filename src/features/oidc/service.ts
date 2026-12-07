import {
  allowInsecureRequests,
  authorizationCodeGrant,
  buildAuthorizationUrl,
  calculatePKCECodeChallenge,
  discovery,
  enableNonRepudiationChecks,
  randomNonce,
  randomPKCECodeVerifier,
  randomState,
  type Configuration,
} from 'openid-client'
import type { OidcClaims, OidcConfig, OidcPending } from './contracts'

/** Discovery is cached per issuer/client; no network call happens at import time. */
const configurations = new Map<string, Promise<Configuration>>()

function configuredClient(config: OidcConfig): Promise<Configuration> {
  const key = `${config.issuer}\u0000${config.clientId}`
  let pending = configurations.get(key)
  if (!pending) {
    const insecure = config.issuer.startsWith('http://')
    pending = discovery(new URL(config.issuer), config.clientId, config.clientSecret, undefined,
      { execute: insecure ? [allowInsecureRequests, enableNonRepudiationChecks] : [enableNonRepudiationChecks] })
    configurations.set(key, pending)
    pending.catch(() => configurations.delete(key))
  }
  return pending
}

export function safeReturnTo(raw: string | undefined): string {
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return '/account'
  return raw
}

/** Starts sign-in or binds an explicit link to the signed-in staff account. */
export async function startAuthorization(
  config: OidcConfig,
  staffId: string | null,
): Promise<{ pending: OidcPending; url: string }> {
  const client = await configuredClient(config)
  const verifier = randomPKCECodeVerifier()
  const codeChallenge = await calculatePKCECodeChallenge(verifier)
  const state = randomState()
  const nonce = randomNonce()
  const url = buildAuthorizationUrl(client, {
    redirect_uri: config.redirectUri,
    scope: 'openid email',
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    state,
    nonce,
  }).href
  return {
    pending: {
      state, verifier, nonce, staffId, returnTo: staffId ? '/account' : '/',
      expiresAt: new Date(Date.now() + 10 * 60 * 1000),
    },
    url,
  }
}

/** openid-client verifies signature, audience, expiry, nonce and state. */
export async function completeAuthorization(
  config: OidcConfig,
  currentUrl: URL,
  pending: OidcPending,
): Promise<OidcClaims> {
  const client = await configuredClient(config)
  const redirectOrigin = new URL(config.redirectUri)
  currentUrl.protocol = redirectOrigin.protocol
  currentUrl.host = redirectOrigin.host
  const tokens = await authorizationCodeGrant(client, currentUrl, {
    pkceCodeVerifier: pending.verifier,
    expectedState: pending.state,
    expectedNonce: pending.nonce,
    idTokenExpected: true,
  }, { redirect_uri: config.redirectUri })
  const claims = tokens.claims()
  if (!claims) throw new Error('Issuer returned no ID token claims')
  if (claims.iss !== config.issuer) throw new Error('ID token issuer mismatch')
  if (typeof claims.sub !== 'string' || !claims.sub) throw new Error('ID token subject missing')
  if (typeof claims.email !== 'string' || !claims.email) throw new Error('ID token email missing')
  if (claims.email_verified !== true) throw new Error('Issuer email is not verified')
  return { iss: claims.iss, sub: claims.sub, email: claims.email, emailVerified: true }
}
