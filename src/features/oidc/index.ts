import type { SQL } from 'bun'
import { Elysia } from 'elysia'
import type { Config } from '../../config'
import { escape, page } from '../../html'
import { currentSession, readForm, verifyCsrf } from '../auth'
import { completeLink, safeReturnTo, startLink } from './service'
import { postgresOidcStore } from './repository'

const STATE_COOKIE = 'pomoe_oidc_state'

function cookieValue(request: Request, name: string): string | undefined {
  const match = new RegExp(`(?:^|;\\s*)${name}=([^;]*)`).exec(request.headers.get('cookie') ?? '')
  return match?.[1]
}

function cookieHeader(name: string, value: string, maxAge: number, secure: boolean) {
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`
}

function redirect(location: string): Response {
  return new Response(null, { status: 303, headers: { location, 'cache-control': 'no-store' } })
}

function errorPage(title: string, message: string, status: number) {
  return page({
    title,
    active: 'account',
    status,
    noindex: true,
    content: `<section class="panel narrow"><h1>${escape(title)}</h1>
      <p role="alert">${escape(message)}</p>
      <p><a class="button secondary" href="/account">Back to account</a></p></section>`,
  }, status)
}

/**
 * Explicit shared-issuer linking for existing staff. Password sign-in is
 * unchanged; linking only makes the staff member reachable from Haven.
 */
export function oidcRoutes(db: SQL, config: Config) {
  const plugin = new Elysia({ name: 'staff-oidc' })
  if (!config.oidc) return plugin
  const oidc = config.oidc
  const store = postgresOidcStore(db)
  const secure = config.publicUrl.startsWith('https:')
  const clearState = cookieHeader(STATE_COOKIE, '', 0, secure)

  return plugin
    .post('/account/oidc/link', async ({ request }) => {
      const session = await currentSession(db, request)
      if (!session) return redirect('/sign-in')
      const form = await readForm(request)
      if (!(await verifyCsrf(session, form))) return errorPage('Request denied',
        'Reload the account page and try again.', 403)
      const { pending, url } = await startLink(oidc, session.staffId)
      await store.createPending(pending)
      const response = redirect(url)
      response.headers.append('set-cookie', cookieHeader(STATE_COOKIE, pending.state, 600, secure))
      return response
    })
    .post('/account/oidc/unlink', async ({ request }) => {
      const session = await currentSession(db, request)
      if (!session) return redirect('/sign-in')
      const form = await readForm(request)
      if (!(await verifyCsrf(session, form))) return errorPage('Request denied',
        'Reload the account page and try again.', 403)
      await store.unlink(session.staffId, oidc.issuer)
      return redirect('/account?unlinked=1')
    })
    .get('/auth/oidc/callback', async ({ request }) => {
      const url = new URL(request.url)
      const code = url.searchParams.get('code')
      const state = url.searchParams.get('state')
      const browserState = cookieValue(request, STATE_COOKIE)
      if (url.searchParams.get('error') || !code || !state || !browserState || state !== browserState)
        return errorPage('Sign-in failed',
          'The issuer response did not match this browser session. Start again from your account.', 400)
      const pending = await store.consumePending(state)
      if (!pending)
        return errorPage('Sign-in failed',
          'This linking attempt expired or was already used. Start again from your account.', 400)
      const session = await currentSession(db, request)
      if (!session || session.staffId !== pending.staffId)
        return errorPage('Sign-in failed',
          'Your operator session ended or changed during linking. Sign in and try again.', 403)
      let claims
      try {
        claims = await completeLink(oidc, url, pending)
      } catch (error) {
        console.error('pomoe completeLink failed', error)
        return errorPage('Sign-in failed',
          'The issuer response could not be verified. Start again from your account.', 400)
      }
      const linked = await store.link({
        iss: claims.iss, sub: claims.sub, staffId: session.staffId, email: claims.email,
      })
      if (linked === 'conflict')
        return errorPage('Sign-in already linked',
          'That issuer identity or this staff account is already linked to a different account.', 409)
      const response = redirect(safeReturnTo(pending.returnTo) + '?linked=1')
      response.headers.append('set-cookie', clearState)
      return response
    })
}
