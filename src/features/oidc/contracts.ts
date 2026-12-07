export type OidcConfig = {
  issuer: string
  clientId: string
  clientSecret: string
  redirectUri: string
}

export type OidcPending = {
  state: string
  verifier: string
  nonce: string
  staffId: string | null
  returnTo: string
  expiresAt: Date
}

export type OidcClaims = {
  iss: string
  sub: string
  email: string
  emailVerified: boolean
}

export interface OidcStore {
  createPending(pending: OidcPending): Promise<void>
  consumePending(state: string): Promise<OidcPending | null>
  link(input: { iss: string; sub: string; staffId: string; email: string }): Promise<'ok' | 'conflict'>
  unlink(staffId: string, iss: string): Promise<void>
}
