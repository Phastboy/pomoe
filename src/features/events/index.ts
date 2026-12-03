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
}
