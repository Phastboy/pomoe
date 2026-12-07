import { createHash, randomBytes } from 'node:crypto'
import type { SQL } from 'bun'
import { Elysia } from 'elysia'
import { escape, field, page } from '../html'
import type { Config } from '../config'
import type { OidcClaims } from './oidc/contracts'

export const SESSION_COOKIE = 'vs_operator_session'

export type Role = 'owner' | 'manager' | 'front_desk'
export type Session = {
  tokenHash: string
  staffId: string
  operatorId: string
  csrf: string
  staffName: string
  operatorName: string
  role: Role
}

type SessionRow = {
  token_hash: string; staff_id: string; operator_id: string; csrf_token: string
  staff_name: string; operator_name: string; role: Role
}

export function hashToken(token: string) {
  return createHash('sha256').update(token).digest('hex')
}

export function randomToken() {
  return randomBytes(32).toString('base64url')
}

function cookieValue(request: Request, name: string) {
  const match = new RegExp(`(?:^|;\\s*)${name}=([^;]*)`).exec(request.headers.get('cookie') ?? '')
  return match?.[1] ?? ''
}

export async function currentSession(db: SQL, request: Request, config: Config): Promise<Session | null> {
  const token = cookieValue(request, SESSION_COOKIE)
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(token)) return null
  const [row] = await db<SessionRow[]>`
    SELECT s.token_hash, s.staff_id, s.operator_id, s.csrf_token,
           st.display_name AS staff_name, o.display_name AS operator_name, m.role
    FROM operator_session s
    JOIN staff st ON st.id = s.staff_id
    JOIN operator o ON o.id = s.operator_id
    JOIN membership m ON m.operator_id = s.operator_id AND m.staff_id = s.staff_id
    WHERE s.token_hash = ${hashToken(token)} AND s.expires_at > now() AND m.revoked_at IS NULL AND o.approved
      AND (s.oidc_iss = ${config.oidc?.issuer ?? null}
        OR (s.oidc_iss IS NULL AND ${config.oidcMigrationEnabled}))
  `
  if (!row) return null
  return {
    tokenHash: row.token_hash,
    staffId: row.staff_id,
    operatorId: row.operator_id,
    csrf: row.csrf_token,
    staffName: row.staff_name,
    operatorName: row.operator_name,
    role: row.role,
  }
}

export const capabilities = {
  owner: ['finance.read', 'team.manage', 'listing.publish', 'listing.edit', 'availability.edit', 'booking.read',
    'booking.arrival', 'booking.cancel', 'audit.read', 'event.edit', 'event.publish', 'event.admit', 'event.cancel'] as const,
  manager: ['finance.read', 'listing.edit', 'availability.edit', 'booking.read', 'booking.arrival', 'booking.cancel',
    'audit.read', 'event.edit', 'event.admit', 'event.cancel'] as const,
  front_desk: ['booking.read', 'booking.arrival', 'event.admit'] as const,
}

export type Capability = (typeof capabilities)[Role][number]

export function can(session: Session, capability: Capability) {
  return (capabilities[session.role] as readonly Capability[]).includes(capability)
}

export function forbidden(title = 'Access denied') {
  return page({
    title,
    content: `<section class="panel narrow"><h1>${escape(title)}</h1>
      <p>Your current operator role does not permit this action.</p>
      <p><a class="button secondary" href="/today">Return to Today</a></p></section>`,
    active: 'none', status: 403, noindex: true,
  }, 403)
}

export async function verifyCsrf(session: Session, form: Record<string, string>) {
  return form._csrf === session.csrf
}

export async function readForm(request: Request): Promise<Record<string, string>> {
  const contentType = request.headers.get('content-type') ?? ''
  if (!contentType.includes('application/x-www-form-urlencoded'))
    throw new Error('Expected a form submission')
  const form = await request.formData()
  const fields: Record<string, string> = {}
  for (const [key, value] of form.entries()) if (typeof value === 'string') fields[key] = value
  return fields
}

function signInContent(havenOffersUrl: string, message = '', values: Record<string, string> = {}) {
  return `<section class="sign-in-card">
      <p class="eyebrow">Operator workspace</p>
      <h1>Link your existing Pomoe account</h1>
      <p class="muted">Use your current staff credentials during setup, then link Your ID from Account.</p>
      ${message ? `<div class="alert alert-error" role="alert">${escape(message)}</div>` : ''}
      <form method="post" action="/sign-in/local" class="stack">
        ${field({ name: 'email', label: 'Work email', type: 'email', value: values.email ?? '', required: true, autocomplete: 'username' })}
        ${field({ name: 'password', label: 'Password', type: 'password', required: true, autocomplete: 'current-password' })}
        <button type="submit" class="button primary">Sign in</button>
      </form>
      <p class="fine-print">Visitors looking for a venue or short stay should <a href="${escape(havenOffersUrl)}">open Haven</a>.</p>
    </section>`
}

type StaffRow = { id: string; email: string; display_name: string; password_hash: string | null; operator_id: string; role: Role; approved: boolean }

type StaffMembership = { id: string; operator_id: string; role: Role }

async function issueSession(db: SQL, config: Config, staff: StaffMembership, identity?: OidcClaims) {
  const token = randomToken()
  await db`
    INSERT INTO operator_session (token_hash, staff_id, operator_id, csrf_token, expires_at, oidc_iss, oidc_sub)
    VALUES (${hashToken(token)}, ${staff.id}, ${staff.operator_id}, ${randomToken()}, now() + interval '7 days',
      ${identity?.iss ?? null}, ${identity?.sub ?? null})
  `
  await db`INSERT INTO audit_event (operator_id, actor_staff_id, actor_role, action, target_type, detail)
    VALUES (${staff.operator_id}, ${staff.id}, ${staff.role}, 'session.sign_in', 'staff',
      ${db.json({ method: identity ? 'your-id' : 'password-migration' })}::jsonb)`
  const response = new Response(null, { status: 303, headers: { location: identity ? '/' : '/account', 'cache-control': 'no-store' } })
  const secure = config.publicUrl.startsWith('https:') ? '; Secure' : ''
  response.headers.set('set-cookie', `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800${secure}`)
  return response
}

export async function startStaffSession(db: SQL, config: Config, identity: OidcClaims) {
  if (identity.iss !== config.oidc?.issuer) return null
  return db.begin(async tx => {
    const [staff] = await tx<StaffMembership[]>`
      SELECT l.staff_id AS id, m.operator_id, m.role
      FROM staff_oidc_link l
      JOIN membership m ON m.staff_id = l.staff_id AND m.revoked_at IS NULL
      JOIN operator o ON o.id = m.operator_id AND o.approved
      WHERE l.iss = ${identity.iss} AND l.sub = ${identity.sub}
      ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'manager' THEN 1 ELSE 2 END, m.created_at, m.operator_id
      LIMIT 1 FOR SHARE OF l, m, o
    `
    return staff ? issueSession(tx, config, staff, identity) : null
  })
}

export function authRoutes(db: SQL, config: Config) {
  const havenOffersUrl = new URL('/offers?category=venues', config.returnUrl).href
  return new Elysia({ name: 'operator-auth' })
    .get('/sign-in/local', ({ request }) => {
      if (!config.oidcMigrationEnabled) return new Response(null, { status: 404 })
      const url = new URL(request.url)
      return page({
        title: 'Operator sign in',
        active: 'none',
        content: signInContent(havenOffersUrl, url.searchParams.get('error') === 'invalid' ? 'Check your email and password.' : ''),
      })
    })
    .post('/sign-in/local', async ({ request }) => {
      if (!config.oidcMigrationEnabled) return new Response(null, { status: 404 })
      const form = await readForm(request)
      const email = (form.email ?? '').trim().toLowerCase()
      const password = form.password ?? ''
      const [staff] = await db<StaffRow[]>`
        SELECT st.id, st.email, st.display_name, st.password_hash, m.operator_id, m.role, o.approved
        FROM staff st
        JOIN membership m ON m.staff_id = st.id AND m.revoked_at IS NULL
        JOIN operator o ON o.id = m.operator_id
        WHERE st.email = ${email}
        ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'manager' THEN 1 ELSE 2 END, m.created_at
        LIMIT 1
      `
      if (!staff?.password_hash || !(await Bun.password.verify(password, staff.password_hash))) {
        return new Response(null, { status: 303, headers: { location: '/sign-in/local?error=invalid' } })
      }
      if (!staff.approved) {
        return page({
          title: 'Operator unavailable',
          active: 'none',
          content: `<section class="sign-in-card"><h1>This operator is not approved for the pilot</h1>
            <p>Ask the pilot owner to approve the operator before using the workspace.</p></section>`,
        }, 403)
      }
      return db.begin(tx => issueSession(tx, config, staff))
    })
    .get('/signed-out', () => page({
      title: 'Signed out', active: 'none', noindex: true,
      content: '<section class="sign-in-card"><h1>Signed out</h1><p><a class="button primary" href="/sign-in">Sign in with Your ID</a></p></section>',
    }))
    .post('/sign-out', async ({ request }) => {
      const session = await currentSession(db, request, config)
      if (session) {
        const form = await readForm(request)
        if (!(await verifyCsrf(session, form))) return forbidden()
        await db`DELETE FROM operator_session WHERE token_hash = ${session.tokenHash}`
      }
      const response = new Response(null, { status: 303, headers: { location: '/signed-out', 'cache-control': 'no-store' } })
      response.headers.set('set-cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${config.publicUrl.startsWith('https:') ? '; Secure' : ''}`)
      return response
    })
}
