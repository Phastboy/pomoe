import type { SQL } from 'bun'
import { Elysia } from 'elysia'
import { localTimeToUtc } from '../../domain/time'
import { badge, escape, field, formatDateTime, json, money, page, textarea } from '../../html'
import { can, currentSession, forbidden, readForm, verifyCsrf, type Session } from '../auth'

type EventSession = {
  id: string
  title: string
  description: string
  location: string
  time_zone: string
  starts_at: Date
  ends_at: Date
  capacity: number
  price_minor: number
  publication_state: 'draft' | 'published' | 'cancelled'
}

type PublicEvent = EventSession & { operator_name: string }
type AdmissionTicket = { id: string; admitted_at: Date | null }

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const redirect = (location: string) => new Response(null, { status: 303, headers: { location } })

function publicEvent(event: PublicEvent) {
  return {
    id: event.id,
    title: event.title,
    description: event.description,
    location: event.location,
    operatorName: event.operator_name,
    timeZone: event.time_zone,
    startsAt: event.starts_at.toISOString(),
    endsAt: event.ends_at.toISOString(),
    capacity: event.capacity,
    priceMinor: event.price_minor,
    currency: 'NGN' as const,
  }
}

function workspace(session: Session, title: string, content: string, status = 200) {
  return page({
    title, content, status, active: 'events', noindex: true, staffName: session.staffName,
    operatorName: session.operatorName, role: session.role, csrf: session.csrf,
  }, status)
}

function csrfInput(session: Session) {
  return `<input type="hidden" name="_csrf" value="${escape(session.csrf)}">`
}

function admissionPage(session: Session, eventId: string, outcome?: { message: string; status: number; code?: string }) {
  const path = `/events/${eventId}/admission`
  const status = outcome?.status ?? 200
  return workspace(session, 'Event admission', `<section class="panel narrow stack">
    <h1>Event admission</h1>
    ${outcome ? `<p class="alert ${status >= 400 ? 'alert-error' : 'alert-info'}" role="${status >= 400 ? 'alert' : 'status'}">${escape(outcome.message)}</p>` : ''}
    ${outcome?.code ? `<form method="post" action="${path}/admit">
      ${csrfInput(session)}<input type="hidden" name="code" value="${escape(outcome.code)}">
      <button type="submit" class="button primary">Admit guest</button>
    </form>` : ''}
    <form method="post" action="${path}/inspect" class="stack">
      ${csrfInput(session)}
      <div class="field">
        <label for="ticket-code">Ticket code</label>
        <input id="ticket-code" name="code" type="text" required maxlength="16"
          autocomplete="off" autocapitalize="characters" spellcheck="false" enterkeyhint="go">
      </div>
      <button type="submit" class="button secondary">Inspect ticket</button>
    </form>
    <a href="/events/${eventId}">Back to event</a>
  </section>`, status)
}

async function findAdmissionTicket(db: SQL, session: Session, eventId: string, code: string, lock = false) {
  const [ticket] = await db<AdmissionTicket[]>`
    SELECT t.id, a.admitted_at FROM event_ticket t
    JOIN event_session e ON e.id = t.event_id
    JOIN operator op ON op.id = e.operator_id
    JOIN event_ticket_order o ON o.id = t.order_id AND o.event_id = e.id
    LEFT JOIN event_ticket_admission a ON a.ticket_id = t.id
    WHERE e.id = ${eventId}::uuid AND e.operator_id = ${session.operatorId}::uuid AND op.approved
      AND e.publication_state = 'published' AND o.state = 'issued'
      AND o.payment_state = 'paid' AND t.ticket_code = ${code}
    ${lock ? db`FOR UPDATE OF o` : db``}`
  return ticket
}

function eventForm(session: Session, values: Record<string, string> = {}, error?: string) {
  return workspace(session, 'Create event', `<section class="panel narrow">
    <h1>Create event</h1>
    <p class="muted">Set one session and a maximum number of attendees.</p>
    ${error ? `<p role="alert" class="alert alert-error">${escape(error)}</p>` : ''}
    <form method="post" action="/events" class="stack">
      ${csrfInput(session)}
      ${field({ name: 'title', label: 'Event title', value: values.title ?? '', required: true })}
      ${textarea({ name: 'description', label: 'Description', value: values.description ?? '', required: true })}
      ${field({ name: 'location', label: 'Public event location', value: values.location ?? '', required: true })}
      ${field({ name: 'timeZone', label: 'Time zone', value: values.timeZone ?? 'Africa/Lagos', required: true,
        help: 'Use an IANA time zone such as Africa/Lagos.' })}
      ${field({ name: 'startDate', label: 'Start date', type: 'date', value: values.startDate ?? '', required: true })}
      ${field({ name: 'startTime', label: 'Start time', type: 'time', value: values.startTime ?? '', required: true })}
      ${field({ name: 'endDate', label: 'End date', type: 'date', value: values.endDate ?? '', required: true })}
      ${field({ name: 'endTime', label: 'End time', type: 'time', value: values.endTime ?? '', required: true })}
      ${field({ name: 'capacity', label: 'Maximum attendees', type: 'number', min: 1, max: 10000,
        step: 1, value: values.capacity ?? '', required: true })}
      ${field({ name: 'price', label: 'Price per attendee (NGN)', type: 'number', min: 0.01,
        max: 21474836.47, step: 0.01, value: values.price ?? '', required: true })}
      <button type="submit" class="button primary">Save draft</button>
      <a href="/events" class="button secondary">Back to events</a>
    </form>
  </section>`, error ? 422 : 200)
}

export function events(db: SQL) {
  async function admission(request: Request, eventId: string, action: 'open' | 'inspect' | 'admit') {
    const session = await currentSession(db, request)
    if (!session) return redirect('/sign-in')
    if (!can(session, 'event.admit')) return forbidden()
    const [event] = uuidPattern.test(eventId) ? await db`
      SELECT e.id FROM event_session e JOIN operator o ON o.id = e.operator_id
      WHERE e.id = ${eventId}::uuid AND e.operator_id = ${session.operatorId}::uuid
        AND e.publication_state = 'published' AND o.approved` : []
    if (!event) return workspace(session, 'Event unavailable', '<h1>Event unavailable</h1>', 404)
    if (action === 'open') return admissionPage(session, eventId)

    const form = await readForm(request).catch(() => null)
    if (!form || !await verifyCsrf(session, form)) return forbidden('Request denied')
    const code = form.code?.trim().toUpperCase() ?? ''
    const unavailable = { status: 404, message: 'This ticket is unavailable for this event.' }
    const alreadyAdmitted = { status: 409, message: 'This ticket has already been used.' }
    if (!/^TKT-[0-9A-F]{12}$/.test(code))
      return admissionPage(session, eventId, { status: 422, message: 'Enter the ticket code shown in Haven.' })
    if (action === 'inspect') {
      const ticket = await findAdmissionTicket(db, session, eventId, code)
      return admissionPage(session, eventId, !ticket ? unavailable : ticket.admitted_at ? alreadyAdmitted
        : { status: 200, message: 'Ticket valid. Admit the guest when they enter.', code })
    }

    const result = await db.begin(async tx => {
      const ticket = await findAdmissionTicket(tx, session, eventId, code, true)
      if (!ticket) return unavailable
      const [admitted] = await tx`
        INSERT INTO event_ticket_admission (ticket_id) VALUES (${ticket.id}::uuid)
        ON CONFLICT (ticket_id) DO NOTHING RETURNING ticket_id`
      if (!admitted) return alreadyAdmitted
      await tx`INSERT INTO audit_event (operator_id, actor_staff_id, actor_role, action, target_type, target_id)
        VALUES (${session.operatorId}::uuid, ${session.staffId}::uuid, ${session.role},
          'event.ticket_admitted', 'event_ticket', ${ticket.id}::uuid)`
      return { status: 200, message: 'Guest admitted.' }
    })
    return admissionPage(session, eventId, result)
  }

  return new Elysia({ name: 'event-publishing' })
    .get('/api/v1/catalog/events', async () => {
      const rows = await db<PublicEvent[]>`
        SELECT e.*, o.display_name AS operator_name
        FROM event_session e JOIN operator o ON o.id = e.operator_id
        WHERE o.approved AND e.publication_state = 'published' AND e.starts_at > now()
        ORDER BY e.starts_at, e.id LIMIT 50
      `
      return json({ events: rows.map(publicEvent) })
    })
    .get('/api/v1/catalog/events/:id', async ({ params }) => {
      if (!uuidPattern.test(params.id)) return json({ error: 'Event unavailable' }, 404)
      const [event] = await db<PublicEvent[]>`
        SELECT e.*, o.display_name AS operator_name
        FROM event_session e JOIN operator o ON o.id = e.operator_id
        WHERE e.id = ${params.id}::uuid AND o.approved
          AND e.publication_state = 'published' AND e.starts_at > now()
      `
      return event ? json({ event: publicEvent(event) }) : json({ error: 'Event unavailable' }, 404)
    })
    .get('/events', async ({ request }) => {
      const session = await currentSession(db, request)
      if (!session) return redirect('/sign-in')
      if (!can(session, 'event.edit') && !can(session, 'event.admit')) return forbidden()
      const rows = await db<EventSession[]>`
        SELECT * FROM event_session WHERE operator_id = ${session.operatorId}::uuid
        ORDER BY starts_at DESC, id DESC LIMIT 100
      `
      return workspace(session, 'Events', `<section class="page-heading">
        <div><h1>Events</h1><p class="muted">Manage event sessions and attendee capacity.</p></div>
        ${can(session, 'event.edit') ? '<a class="button primary" href="/events/new">Create event</a>' : ''}
      </section><div class="stack">${rows.map(event => `<article class="panel">
        <h2><a href="/events/${event.id}">${escape(event.title)}</a></h2>
        <p>${escape(formatDateTime(event.starts_at, event.time_zone))} · ${escape(event.location)}</p>
        ${badge(event.publication_state)} <span>${event.capacity} spots · ${escape(money(event.price_minor))} per attendee</span>
      </article>`).join('') || '<p>No events yet.</p>'}</div>`)
    })
    .get('/events/new', async ({ request }) => {
      const session = await currentSession(db, request)
      if (!session) return redirect('/sign-in')
      return can(session, 'event.edit') ? eventForm(session) : forbidden()
    })
    .post('/events', async ({ request }) => {
      const session = await currentSession(db, request)
      if (!session) return redirect('/sign-in')
      if (!can(session, 'event.edit')) return forbidden()
      const values = await readForm(request).catch(() => null)
      if (!values || !await verifyCsrf(session, values)) return forbidden('Request denied')
      const title = values.title?.trim() ?? ''
      const description = values.description?.trim() ?? ''
      const location = values.location?.trim() ?? ''
      const timeZone = values.timeZone?.trim() ?? ''
      if (!title || title.length > 160 || !description || description.length > 2000 || !location || location.length > 300)
        return eventForm(session, values, 'Enter a title, description and public event location within 160, 2,000 and 300 characters.')
      const start = localTimeToUtc(values.startDate ?? '', values.startTime ?? '', timeZone)
      const end = localTimeToUtc(values.endDate ?? '', values.endTime ?? '', timeZone)
      if (!start.ok || !end.ok || start.utc.getTime() <= Date.now() || end.utc <= start.utc)
        return eventForm(session, values, 'Choose valid local times in a recognized time zone. Start in the future and end after the start.')
      const capacity = Number(values.capacity)
      const price = /^(\d{1,8})(?:\.(\d{1,2}))?$/.exec(values.price ?? '')
      const priceMinor = price ? Number(price[1]) * 100 + Number((price[2] ?? '').padEnd(2, '0')) : 0
      if (!Number.isInteger(capacity) || capacity < 1 || capacity > 10000 || priceMinor < 1 || priceMinor > 2147483647)
        return eventForm(session, values, 'Enter a whole capacity from 1 to 10,000 and a positive price in naira.')
      const [event] = await db<{ id: string }[]>`
        INSERT INTO event_session (operator_id, title, description, location, time_zone, starts_at, ends_at, capacity, price_minor)
        SELECT id, ${title}, ${description}, ${location}, ${timeZone}, ${start.utc}, ${end.utc}, ${capacity}, ${priceMinor}
        FROM operator WHERE id = ${session.operatorId}::uuid AND approved
        RETURNING id
      `
      return event ? redirect('/events/' + event.id) : forbidden()
    })
    .get('/events/:id', async ({ request, params }) => {
      const session = await currentSession(db, request)
      if (!session) return redirect('/sign-in')
      if (!can(session, 'event.edit') && !can(session, 'event.admit')) return forbidden()
      const [event] = uuidPattern.test(params.id) ? await db<EventSession[]>`
        SELECT * FROM event_session WHERE id = ${params.id}::uuid AND operator_id = ${session.operatorId}::uuid
      ` : []
      if (!event) return workspace(session, 'Event unavailable', '<h1>Event unavailable</h1>', 404)
      return workspace(session, event.title, `<section class="panel stack">
        <div><h1>${escape(event.title)}</h1>${badge(event.publication_state)}</div>
        <p>${escape(event.description)}</p>
        <p>${escape(event.location)} · ${escape(formatDateTime(event.starts_at, event.time_zone))} to
          ${escape(formatDateTime(event.ends_at, event.time_zone))}</p>
        <p>Maximum attendees ${event.capacity} · ${escape(money(event.price_minor))} per attendee</p>
        ${event.publication_state === 'draft' && can(session, 'event.publish')
          ? `<form method="post" action="/events/${event.id}/publish">
              ${csrfInput(session)}<button type="submit" class="button primary">Publish event</button>
            </form>` : ''}
        ${event.publication_state === 'published' && can(session, 'event.admit')
          ? `<a class="button primary" href="/events/${event.id}/admission">Event admission</a>` : ''}
        <a href="/events">Back to events</a>
      </section>`)
    })
    .post('/events/:id/publish', async ({ request, params }) => {
      const session = await currentSession(db, request)
      if (!session) return redirect('/sign-in')
      if (!can(session, 'event.publish')) return forbidden()
      const values = await readForm(request).catch(() => null)
      if (!values || !await verifyCsrf(session, values)) return forbidden('Request denied')
      if (!uuidPattern.test(params.id)) return workspace(session, 'Event unavailable', '<h1>Event unavailable</h1>', 404)
      const [event] = await db<{ id: string }[]>`
        WITH published AS (
          UPDATE event_session e SET publication_state = 'published' FROM operator o
          WHERE e.id = ${params.id}::uuid AND e.operator_id = ${session.operatorId}::uuid
            AND o.id = e.operator_id AND o.approved AND e.starts_at > now() AND e.publication_state = 'draft'
          RETURNING e.id, e.operator_id
        )
        INSERT INTO audit_event (operator_id, actor_staff_id, actor_role, action, target_type, target_id)
        SELECT operator_id, ${session.staffId}::uuid, ${session.role}, 'event.published', 'event_session', id FROM published
        RETURNING target_id AS id
      `
      if (event) return redirect('/events/' + event.id)
      return workspace(session, 'Event unavailable', '<h1>Event unavailable to publish</h1>', 404)
    })
    .get('/events/:id/admission', ({ request, params }) => admission(request, params.id, 'open'))
    .post('/events/:id/admission/inspect', ({ request, params }) => admission(request, params.id, 'inspect'))
    .post('/events/:id/admission/admit', ({ request, params }) => admission(request, params.id, 'admit'))
}
