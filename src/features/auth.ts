import { createHash, randomBytes } from 'node:crypto'
import type { SQL } from 'bun'
import { Elysia } from 'elysia'
import { escape, field, page } from '../html'
import type { Config } from '../config'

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

export async function currentSession(db: SQL, request: Request): Promise<Session | null> {
  const token = cookieValue(request, SESSION_COOKIE)
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(token)) return null
  const [row] = await db<SessionRow[]>`
    SELECT s.token_hash, s.staff_id, s.operator_id, s.csrf_token,
           st.display_name AS staff_name, o.display_name AS operator_name, m.role
    FROM operator_session s
    JOIN staff st ON st.id = s.staff_id
    JOIN operator o ON o.id = s.operator_id
    JOIN membership m ON m.operator_id = s.operator_id AND m.staff_id = s.staff_id
    WHERE s.token_hash = ${hashToken(token)} AND s.expires_at > now() AND m.revoked_at IS NULL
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
      <h1>Sign in to manage venues and stays</h1>
      <p class="muted">Guest discovery and checkout stay in Haven. This workspace is for approved operators only.</p>
      ${message ? `<div class="alert alert-error" role="alert">${escape(message)}</div>` : ''}
      <form method="post" action="/sign-in" class="stack">
        ${field({ name: 'email', label: 'Work email', type: 'email', value: values.email ?? '', required: true, autocomplete: 'username' })}
        ${field({ name: 'password', label: 'Password', type: 'password', required: true, autocomplete: 'current-password' })}
        <button type="submit" class="button primary">Sign in</button>
      </form>
      <p class="fine-print">Visitors looking for a venue or short stay should <a href="${escape(havenOffersUrl)}">open Haven</a>.</p>
    </section>`
}

type StaffRow = { id: string; email: string; display_name: string; password_hash: string; operator_id: string; role: Role; approved: boolean }

export function authRoutes(db: SQL, config: Config) {
  const havenOffersUrl = new URL('/offers?category=venues', config.returnUrl).href
  return new Elysia({ name: 'operator-auth' })
    .get('/sign-in', ({ request }) => {
      const url = new URL(request.url)
      return page({
        title: 'Operator sign in',
        active: 'none',
        content: signInContent(havenOffersUrl, url.searchParams.get('error') === 'invalid' ? 'Check your email and password.' : ''),
      })
    })
    .post('/sign-in', async ({ request }) => {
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
      if (!staff || !(await Bun.password.verify(password, staff.password_hash))) {
        return new Response(null, { status: 303, headers: { location: '/sign-in?error=invalid' } })
      }
      if (!staff.approved) {
        return page({
          title: 'Operator unavailable',
          active: 'none',
          content: `<section class="sign-in-card"><h1>This operator is not approved for the pilot</h1>
            <p>Ask the pilot owner to approve the operator before using the workspace.</p></section>`,
        }, 403)
      }
      const token = randomToken()
      const csrf = randomToken()
      await db`
        INSERT INTO operator_session (token_hash, staff_id, operator_id, csrf_token, expires_at)
        VALUES (${hashToken(token)}, ${staff.id}, ${staff.operator_id}, ${csrf}, now() + interval '7 days')
      `
      await db`INSERT INTO audit_event (operator_id, actor_staff_id, actor_role, action, target_type, detail)
        VALUES (${staff.operator_id}, ${staff.id}, ${staff.role}, 'session.sign_in', 'staff', ${db.json({ email })}::jsonb)`
      const response = new Response(null, { status: 303, headers: { location: '/' } })
      const secure = config.publicUrl.startsWith('https:') ? '; Secure' : ''
      response.headers.set('set-cookie',
        `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800${secure}`)
      return response
    })
    .post('/sign-out', async ({ request }) => {
      const session = await currentSession(db, request)
      if (session) {
        const form = await readForm(request)
        if (await verifyCsrf(session, form))
          await db`DELETE FROM operator_session WHERE token_hash = ${session.tokenHash}`
      }
      const response = new Response(null, { status: 303, headers: { location: '/sign-in' } })
      response.headers.set('set-cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`)
      return response
    })
}
