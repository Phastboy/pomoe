export const escape = Bun.escapeHTML

export function money(amountMinor: number, currency = 'NGN') {
  return new Intl.NumberFormat('en-NG', { style: 'currency', currency }).format(amountMinor / 100)
}

export function formatDateTime(value: string | Date, timeZone: string) {
  return new Intl.DateTimeFormat('en-NG', {
    timeZone, dateStyle: 'medium', timeStyle: 'short',
  }).format(new Date(value))
}

export function formatDate(value: string | Date, timeZone = 'UTC') {
  return new Intl.DateTimeFormat('en-NG', {
    timeZone, dateStyle: 'medium',
  }).format(value instanceof Date ? value : new Date(`${value}T12:00:00Z`))
}

export type PageOptions = {
  title: string
  content: string
  active?: 'overview' | 'today' | 'calendar' | 'listings' | 'events' | 'bookings' | 'team' | 'audit' | 'account' | 'none'
  staffName?: string
  operatorName?: string
  role?: string
  csrf?: string
  status?: number
  noindex?: boolean
  backHref?: string
}

function navItem(active: PageOptions['active'], key: NonNullable<PageOptions['active']>, href: string, label: string) {
  return `<a class="workspace-nav-link${active === key ? ' is-active' : ''}" href="${href}"${active === key ? ' aria-current="page"' : ''}>${label}</a>`
}

export function documentPage(options: PageOptions) {
  const signedIn = Boolean(options.staffName)
  const nav = signedIn ? `<header class="workspace-header">
    <a class="workspace-brand" href="/"><span class="workspace-mark" aria-hidden="true">VS</span><span>Venues &amp; Stays</span></a>
    <p class="workspace-operator">${escape(options.operatorName ?? '')}<span>${escape((options.role ?? '').replace('_', ' '))}</span></p>
    <nav class="workspace-nav" aria-label="Workspace">
      ${options.role === 'owner' || options.role === 'manager' ? navItem(options.active, 'overview', '/', 'Overview') : ''}
      ${navItem(options.active, 'today', '/today', 'Today')}
      ${navItem(options.active, 'calendar', '/calendar', 'Calendar')}
      ${navItem(options.active, 'listings', '/listings', 'Listings')}
      ${navItem(options.active, 'events', '/events', 'Events')}
      ${navItem(options.active, 'bookings', '/bookings', 'Bookings')}
      ${navItem(options.active, 'team', '/team', 'Team')}
      ${navItem(options.active, 'audit', '/audit', 'Audit')}
      ${navItem(options.active, 'account', '/account', 'Account')}
    </nav>
    <form method="post" action="/sign-out" class="workspace-sign-out">
      <input type="hidden" name="_csrf" value="${escape(options.csrf ?? '')}">
      <button type="submit" class="link-button">Sign out</button>
    </form>
  </header>` : ''
  const back = options.backHref
    ? `<a class="workspace-back" href="${escape(options.backHref)}">← Back</a>` : ''
  return `<!doctype html>
<html lang="en">
<head>
<meta name="color-scheme" content="light dark">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(options.title)} · Venues &amp; Stays</title>
${options.noindex ? '<meta name="robots" content="noindex">' : ''}
<link rel="stylesheet" href="/style.css">
</head>
<body class="${signedIn ? 'workspace' : 'public-entry'}">
<a class="skip-link" href="#main">Skip to content</a>
${nav}
<main id="main" class="workspace-main">
${back}
${options.content}
</main>
<footer class="workspace-footer"><p>Local sandbox · Live sales disabled</p><p>Operator workspace by Venues &amp; Stays</p></footer>
</body>
</html>`
}

export function page(options: PageOptions, status = 200) {
  return new Response(documentPage(options), {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  })
}

export function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

export function field(options: {
  name: string; label: string; value?: string; type?: string; required?: boolean
  min?: number; max?: number; step?: number; help?: string; error?: string; autocomplete?: string
}) {
  const id = `field-${options.name}`
  const describedBy = options.error ? ` aria-describedby="${id}-error" aria-invalid="true"` : ''
  return `<div class="field">
  <label for="${id}">${escape(options.label)}</label>
  <input id="${id}" name="${escape(options.name)}" type="${options.type ?? 'text'}" value="${escape(options.value ?? '')}"
    ${options.required ? ' required' : ''}
    ${options.min !== undefined ? ` min="${options.min}"` : ''}
    ${options.max !== undefined ? ` max="${options.max}"` : ''}
    ${options.step !== undefined ? ` step="${options.step}"` : ''}
    ${options.autocomplete ? ` autocomplete="${escape(options.autocomplete)}"` : ''}${describedBy}>
  ${options.help ? `<p class="field-help">${escape(options.help)}</p>` : ''}
  ${options.error ? `<p class="field-error" id="${id}-error">${escape(options.error)}</p>` : ''}
</div>`
}

export function textarea(options: {
  name: string; label: string; value?: string; required?: boolean; rows?: number; help?: string
}) {
  const id = `field-${options.name}`
  return `<div class="field">
  <label for="${id}">${escape(options.label)}</label>
  <textarea id="${id}" name="${escape(options.name)}" rows="${options.rows ?? 4}"${options.required ? ' required' : ''}>${escape(options.value ?? '')}</textarea>
  ${options.help ? `<p class="field-help">${escape(options.help)}</p>` : ''}
</div>`
}

export function badge(text: string, tone: 'neutral' | 'good' | 'warn' | 'bad' = 'neutral') {
  return `<span class="status-badge status-${tone}">${escape(text.replaceAll('_', ' '))}</span>`
}
