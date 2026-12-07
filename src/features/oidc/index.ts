import type { SQL } from 'bun'
import { Elysia } from 'elysia'
import type { Config } from '../../config'
import { escape, page } from '../../html'
import { currentSession, startStaffSession } from '../auth'
import { completeAuthorization, startAuthorization } from './service'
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
    active: 'none',
    status,
    noindex: true,
    content: `<section class="panel narrow"><h1>${escape(title)}</h1>
      <p role="alert">${escape(message)}</p>
      <p><a class="button secondary" href="/sign-in">Try again</a></p></section>`,
  }, status)
}

export function oidcRoutes(db: SQL, config: Config) {
  const oidc = config.oidc
  const store = postgresOidcStore(db)
  const secure = config.publicUrl.startsWith('https:')
  const clearState = cookieHeader(STATE_COOKIE, '', 0, secure)

  async function begin() {
    if (!oidc) return errorPage('Sign-in unavailable', 'Your ID sign-in is not configured for this workspace.', 503)
    try {
      const { pending, url } = await startAuthorization(oidc)
      await store.createPending(pending)
      const response = redirect(url)
      response.headers.append('set-cookie', cookieHeader(STATE_COOKIE, pending.state, 600, secure))
      return response
    } catch (error) {
      console.error('Pomoe could not start Your ID sign-in', error instanceof Error ? error.name : 'Unknown error')
      return errorPage('Sign-in unavailable', 'We could not connect to Your ID. Try again shortly.', 503)
    }
  }

  return new Elysia({ name: 'staff-oidc' })
    .get('/sign-in', async ({ request }) => {
      const session = await currentSession(db, request, config)
      if (session) return redirect('/')
      return begin()
    })
    .get('/auth/oidc/callback', async ({ request }) => {
      if (!oidc) return errorPage('Sign-in unavailable', 'Your ID sign-in is not configured for this workspace.', 503)
      const url = new URL(request.url)
      const code = url.searchParams.get('code')
      const state = url.searchParams.get('state')
      const browserState = cookieValue(request, STATE_COOKIE)
      if (url.searchParams.get('error') || !code || !state || !browserState || state !== browserState)
        return errorPage('Sign-in failed', 'The issuer response did not match this browser session. Start sign-in again.', 400)
      const pending = await store.consumePending(state)
      if (!pending)
        return errorPage('Sign-in failed', 'This attempt expired or was already used. Start sign-in again.', 400)
      function finished(response: Response) {
        response.headers.append('set-cookie', clearState)
        return response
      }
      let claims
      try {
        claims = await completeAuthorization(oidc, url, pending)
      } catch (error) {
        console.error('Pomoe could not verify Your ID sign-in', error instanceof Error ? error.name : 'Unknown error')
        return finished(errorPage('Sign-in failed', 'The issuer response could not be verified. Start again.', 400))
      }
      const response = await startStaffSession(db, config, claims)
      return finished(response ?? errorPage('Workspace access required',
        'This Your ID account has no active Pomoe staff access. Contact your operator to get access.', 403))
    })
}
