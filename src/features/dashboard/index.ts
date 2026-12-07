import { overviewQuery, readOverview } from './earnings'
import { overviewContent } from './overview-page'
import type { SQL } from 'bun'
import { Elysia } from 'elysia'
import type { Config } from '../../config'
import { ApiError } from '../../errors'
import { geoapifyLocationSearch, submittedPoint, type PlacePoint } from '../location/places'
import { addDays, isDate, localDateInZone, localTimeLabel, localTimeToUtc, nightsBetween } from '../../domain/time'
import {
  badge, escape, field, formatDate, formatDateTime, money, page, textarea, type PageOptions,
} from '../../html'
import {
  can, currentSession, forbidden, readForm, verifyCsrf, type Capability, type Session,
} from '../auth'

type ReservationRow = {
  id: string; reference: string; kind: 'venue' | 'stay'; buyer_ref: string; guest_name: string | null
  guest_count: number; starts_at: Date | null; ends_at: Date | null; check_in: string | null
  check_out: string | null; time_zone: string; amount_minor: number; currency: string
  inventory_state: string; payment_state: string; fulfilment_state: string; refund_state: string
  hold_expires_at: Date; confirmed_at: Date | null; cancelled_at: Date | null
  cancellation_reason: string | null; arrived_at: Date | null; created_at: Date
  resource_id: string; resource_title: string; resource_kind: 'venue' | 'stay'; capacity: number
  city: string; property_name: string; arrival_address: string; arrival_instructions: string
}

type ListingRow = {
  id: string; kind: 'venue' | 'stay'; title: string; description: string; capacity: number
  photo_urls: string[]; accessibility: string; publication_state: 'draft' | 'published'
  discovery_label: string | null; discovery_latitude: number | null; discovery_longitude: number | null
  discovery_precision: 'exact' | 'approximate' | null
  property_name: string; city: string; time_zone: string; public_location: string
  price_minor: number; currency: string; basis: 'hour' | 'night'; rate_version: number
  updated_at: Date
}

type BlockRow = {
  id: string; resource_id: string; reason: string; venue_period_start: Date | null
  venue_period_end: Date | null; stay_period_start: string | null; stay_period_end: string | null
  resource_title: string; created_at: Date; staff_name: string | null
}

type AuditRow = {
  id: number; action: string; target_type: string; target_id: string | null; reason: string | null
  actor_role: string | null; staff_name: string | null; created_at: Date; detail: unknown
}

type MemberRow = {
  id: string; staff_id: string; email: string; staff_name: string; role: string
  revoked_at: Date | null; created_at: Date
}

const reservationSelect = `
  SELECT res.*, r.title AS resource_title, r.kind AS resource_kind, r.capacity,
         p.name AS property_name, p.city, p.arrival_address, p.arrival_instructions
  FROM reservation res
  JOIN resource r ON r.id = res.resource_id
  JOIN property p ON p.id = r.property_id
`

function iso(value: Date | string | null) {
  return value ? new Date(value).toISOString() : null
}

function dateOnly(value: Date | string | null) {
  return value ? (value instanceof Date ? value.toISOString() : String(value)).slice(0, 10) : null
}

function normalizeReservation(row: ReservationRow): ReservationRow {
  return { ...row, check_in: dateOnly(row.check_in), check_out: dateOnly(row.check_out) }
}

function stateTone(state: string) {
  if (['confirmed', 'refunded', 'paid', 'published', 'arrived', 'completed'].includes(state)) return 'good' as const
  if (['cancelled', 'failed', 'blocked', 'needs_attention'].includes(state)) return 'bad' as const
  if (['held', 'pending', 'requested', 'processing', 'reconciliation', 'draft'].includes(state)) return 'warn' as const
  return 'neutral' as const
}

function scheduleLabel(row: ReservationRow) {
  if (row.kind === 'venue' && row.starts_at && row.ends_at)
    return `${formatDate(row.starts_at, row.time_zone)} · ${localTimeLabel(row.starts_at, row.time_zone)}–${localTimeLabel(row.ends_at, row.time_zone)}`
  if (row.check_in && row.check_out)
    return `${formatDate(row.check_in)} → ${formatDate(row.check_out)} · ${nightsBetween(row.check_in, row.check_out)} night(s)`
  return 'Schedule unavailable'
}

function refundLabel(state: string) {
  return ({ refunded: 'Refund processed', requested: 'Refund requested', processing: 'Refund processing',
    needs_attention: 'Refund needs attention' } as Record<string, string>)[state] ?? 'Refund ' + state.replaceAll('_', ' ')
}

function bookingStatus(row: ReservationRow) {
  const label = row.fulfilment_state === 'arrived' ? 'Guest arrived' :
    row.inventory_state === 'reconciliation' ? 'Payment needs review' : 'Booking ' + row.inventory_state
  return badge(label, stateTone(row.fulfilment_state === 'arrived' ? 'arrived' : row.inventory_state))
}

function bookingQuery(q: string) {
  return q ? '?' + new URLSearchParams({ q }).toString() : ''
}

function reservationCard(row: ReservationRow, q = '') {
  const issues = row.inventory_state === 'reconciliation' || row.refund_state === 'needs_attention'
  return `<article class="booking-row${issues ? ' needs-attention' : ''}">
    <div class="booking-identity">
      <h3>${escape(row.resource_title)}</h3>
      <p>${escape(row.guest_name ?? 'Haven guest')} · ${row.guest_count} guest${row.guest_count === 1 ? '' : 's'}</p>
      <p class="muted">${escape(row.reference)} · ${escape(scheduleLabel(row))}</p>
    </div>
    <div class="booking-status">
      <strong class="booking-amount">${escape(money(row.amount_minor, row.currency))}</strong>
      <div class="row-statuses">
        ${bookingStatus(row)}
        ${row.refund_state !== 'none' ? badge(refundLabel(row.refund_state), stateTone(row.refund_state))
          : badge('Payment ' + row.payment_state, stateTone(row.payment_state))}
      </div>
    </div>
    <a class="button secondary" href="/bookings/${escape(row.id + bookingQuery(q))}" aria-label="Open booking for ${escape(row.guest_name ?? row.resource_title)}">Open booking</a>
  </article>`
}

function shell(session: Session, options: Omit<PageOptions, 'staffName' | 'operatorName' | 'role' | 'csrf'>) {
  return page({
    ...options,
    staffName: session.staffName,
    operatorName: session.operatorName,
    role: session.role,
    csrf: session.csrf,
  }, options.status)
}

async function loadReservations(db: SQL, operatorId: string, where = db`TRUE`) {
  const rows = await db<ReservationRow[]>`${db.unsafe(reservationSelect)}
    WHERE res.operator_id = ${operatorId} AND ${where}
    ORDER BY COALESCE(res.starts_at::timestamptz, res.check_in::timestamp AT TIME ZONE res.time_zone) DESC, res.created_at DESC
    LIMIT 100
  `
  return rows.map(normalizeReservation)
}

async function loadReservation(db: SQL, operatorId: string, id: string) {
  const [row] = await db<ReservationRow[]>`${db.unsafe(reservationSelect)}
    WHERE res.operator_id = ${operatorId} AND res.id = ${id}::uuid`
  return row ? normalizeReservation(row) : null
}

async function loadListing(db: SQL, operatorId: string, id: string) {
  const [row] = await db<ListingRow[]>`
    SELECT r.id, r.kind, r.title, r.description, r.capacity, r.photo_urls, r.accessibility,
           r.publication_state, r.discovery_label, r.discovery_latitude, r.discovery_longitude, r.discovery_precision,
           p.name AS property_name, p.city, p.time_zone, p.public_location,
           rate.price_minor, rate.currency, rate.basis, rate.version AS rate_version, r.updated_at
    FROM resource r JOIN property p ON p.id = r.property_id
    JOIN LATERAL (SELECT price_minor, currency, basis, version FROM resource_rate
      WHERE resource_id = r.id ORDER BY version DESC LIMIT 1) rate ON true
    WHERE r.operator_id = ${operatorId} AND r.id = ${id}::uuid
  `
  return row ?? null
}

async function loadListings(db: SQL, operatorId: string) {
  return db<ListingRow[]>`
    SELECT r.id, r.kind, r.title, r.description, r.capacity, r.photo_urls, r.accessibility,
           r.publication_state, r.discovery_label, r.discovery_latitude, r.discovery_longitude, r.discovery_precision,
           p.name AS property_name, p.city, p.time_zone, p.public_location,
           rate.price_minor, rate.currency, rate.basis, rate.version AS rate_version, r.updated_at
    FROM resource r JOIN property p ON p.id = r.property_id
    JOIN LATERAL (SELECT price_minor, currency, basis, version FROM resource_rate
      WHERE resource_id = r.id ORDER BY version DESC LIMIT 1) rate ON true
    WHERE r.operator_id = ${operatorId}
    ORDER BY r.kind, r.title
  `
}

async function audit(db: SQL, session: Session, action: string, targetType: string, targetId: string | null,
  options: { reason?: string; detail?: unknown } = {}) {
  await db`INSERT INTO audit_event (operator_id, actor_staff_id, actor_role, action, target_type, target_id, reason, detail)
    VALUES (${session.operatorId}, ${session.staffId}, ${session.role}, ${action}, ${targetType},
      ${targetId}, ${options.reason ?? null}, ${db.json(options.detail ?? {})}::jsonb)`
}

function errorPanel(message: string, backHref = '/') {
  return `<section class="panel narrow"><h1>Action not completed</h1>
    <p role="alert">${escape(message)}</p><p><a class="button secondary" href="${escape(backHref)}">Go back</a></p></section>`
}

type ListingLookup = { query: string; results: PlacePoint[]; selected?: PlacePoint | undefined; notice?: string | undefined }

function listingForm(row: ListingRow, session: Session, options: {
  error?: string
  notice?: string
  lookup?: ListingLookup
  draft?: Record<string, string>
} = {}) {
  const publish = can(session, 'listing.publish')
  const draft = options.draft
  const savedPrecision = row.discovery_precision ?? (row.kind === 'stay' ? 'approximate' : 'exact')
  const precision = draft?.discoveryPrecision === 'approximate' || draft?.discoveryPrecision === 'exact'
    ? draft.discoveryPrecision : savedPrecision
  const selected = options.lookup?.selected
  const draftLabel = draft?.discoveryLabel ?? row.discovery_label ?? ''
  const publicLabel = selected
    ? precision === 'approximate' ? draftLabel || row.public_location : selected.label
    : draftLabel
  return `<section class="page-heading">
    <div><p class="eyebrow">${escape(row.property_name)} · ${escape(row.city)}</p>
      <h1>${escape(row.title)}</h1><p class="muted">${row.kind === 'venue' ? 'Bookable venue' : 'Bookable stay'} · ${escape(row.time_zone)}</p></div>
    ${badge(row.publication_state, stateTone(row.publication_state))}
  </section>
  ${options.error ? `<div class="alert alert-error" role="alert">${escape(options.error)}</div>` : ''}
  ${options.notice ? `<div class="alert alert-success" role="status">${escape(options.notice)}</div>` : ''}
  <div class="two-column">
    <section class="panel">
      <h2 id="listing-details">Listing details</h2>
      <form method="post" action="/listings/${escape(row.id)}" class="stack" aria-labelledby="listing-details">
        <input type="hidden" name="_csrf" value="${escape(session.csrf)}">
        ${field({ name: 'title', label: 'Title', value: draft?.title ?? row.title, required: true, max: 120 })}
        ${textarea({ name: 'description', label: 'Description', value: draft?.description ?? row.description, rows: 6, required: true })}
        ${field({ name: 'capacity', label: 'Capacity', value: draft?.capacity ?? String(row.capacity), type: 'number', min: 1, max: 10000, required: true })}
        ${field({ name: 'price', label: `Price per ${row.basis} (NGN)`, value: draft?.price ?? (row.price_minor / 100).toFixed(2), type: 'number', min: 1, step: 0.01, required: true })}
        ${field({ name: 'photo', label: 'Photo path', value: draft?.photo ?? row.photo_urls[0] ?? '', help: 'Use a local /media path or an owner-approved HTTPS image.' })}
        ${textarea({ name: 'accessibility', label: 'Accessibility details', value: draft?.accessibility ?? row.accessibility, rows: 3 })}
        ${options.lookup ? locationLookup(options.lookup) : ''}
        ${field({ name: 'discoveryLabel', label: 'Public discovery label', value: publicLabel, max: 300, help: 'For private stays use a neighbourhood or landmark. Leave the label and both coordinates blank to remove the point.' })}
        <div class="field-row">
          ${field({ name: 'discoveryLatitude', label: 'Discovery latitude', value: selected ? String(selected.latitude) : draft?.discoveryLatitude ?? String(row.discovery_latitude ?? '') })}
          ${field({ name: 'discoveryLongitude', label: 'Discovery longitude', value: selected ? String(selected.longitude) : draft?.discoveryLongitude ?? String(row.discovery_longitude ?? '') })}
        </div>
        <div class="field">
          <label for="field-discoveryPrecision">Coordinate precision</label>
          <select id="field-discoveryPrecision" name="discoveryPrecision">
            <option value="exact"${precision === 'exact' ? ' selected' : ''}>Exact map point</option>
            <option value="approximate"${precision === 'approximate' ? ' selected' : ''}>Approximate area (recommended for private stays)</option>
          </select>
          <p class="field-help">Exact arrival addresses remain private until a reservation is confirmed.</p>
        </div>
        <p class="fine-print">Saving a new price creates rate version ${row.rate_version + 1}. Existing reservations keep their snapshot.</p>
        <button type="submit" class="button primary">Save listing</button>
      </form>
      ${publish ? `<form method="post" action="/listings/${escape(row.id)}/${row.publication_state === 'published' ? 'unpublish' : 'publish'}" class="inline-form">
        <input type="hidden" name="_csrf" value="${escape(session.csrf)}">
        <button type="submit" class="button ${row.publication_state === 'published' ? 'secondary' : 'primary'}">
          ${row.publication_state === 'published' ? 'Unpublish from Haven' : 'Publish to Haven'}
        </button>
      </form>` : '<p class="muted">Only an owner can change publication.</p>'}
    </section>
    <aside class="panel">
      <h2>Guest preview</h2>
      ${row.photo_urls[0] ? `<img class="listing-photo" src="${escape(row.photo_urls[0])}" alt="${escape(row.title)}">` : '<div class="listing-photo photo-placeholder">No photo</div>'}
      <p class="preview-price">${escape(money(row.price_minor, row.currency))} <span>per ${row.basis}</span></p>
      <p>${escape(row.description)}</p>
      <dl class="detail-list">
        <div><dt>Capacity</dt><dd>${row.capacity} guests</dd></div>
        <div><dt>Public location</dt><dd>${escape(row.public_location)}</dd></div>
        ${row.discovery_label && row.discovery_latitude !== null && row.discovery_longitude !== null ? `<div><dt>Discovery point</dt><dd>${escape(row.discovery_label)} (${escape(savedPrecision)})</dd></div>` : ''}
        <div><dt>Rate version</dt><dd>${row.rate_version}</dd></div>
      </dl>
      ${row.accessibility ? `<h3>Accessibility</h3><p>${escape(row.accessibility)}</p>` : ''}
    </aside>
  </div>`
}

function locationLookup(lookup: ListingLookup) {
  return `<search aria-label="Find listing map point">
    ${field({ name: 'place', label: 'Address or landmark', value: lookup.query, type: 'search', max: 200 })}
    <button type="submit" name="findPlace" value="1" formnovalidate class="button secondary">Find map point</button>
    <p class="field-help"><a href="https://www.geoapify.com/">Geoapify</a> · <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a></p>
    ${lookup.notice ? `<p role="status">${escape(lookup.notice)}</p>` : ''}
    ${lookup.results.length ? `<ul>${lookup.results.map(result => {
      const point = new URLSearchParams({ label: result.label, lat: String(result.latitude), lon: String(result.longitude) })
      return `<li><button type="submit" name="placePoint" value="${escape(point.toString())}" formnovalidate class="button secondary">Use ${escape(result.label)}</button></li>`
    }).join('')}</ul>` : ''}
  </search>`
}

export function dashboard(db: SQL, config: Config, searchPlaces = geoapifyLocationSearch(config.geoapifyApiKey)) {
  const requireSession = async (request: Request) => currentSession(db, request)

  const renderListing = (row: ListingRow, session: Session, options: Parameters<typeof listingForm>[2] = {}) =>
    listingForm(row, session, {
      ...options,
      ...(searchPlaces && can(session, 'listing.edit')
        ? { lookup: options.lookup ?? { query: options.draft?.place ?? '', results: [] } }
        : {}),
    })

  return new Elysia({ name: 'operator-dashboard' })
    .get('/', async ({ request }) => {
      const session = await requireSession(request)
      if (!session) return new Response(null, { status: 303, headers: { location: '/sign-in' } })
      if (!can(session, 'finance.read')) return new Response(null, { status: 303, headers: { location: '/today' } })
      const url = new URL(request.url)
      const query = overviewQuery(url, new Date())
      try {
        const data = await readOverview(db, session.operatorId, query)
        return shell(session, { title: 'Overview', active: 'overview', noindex: true,
          content: overviewContent(data, query, session.operatorName) })
      } catch (error) {
        console.warn('Operator Overview unavailable', error instanceof Error ? error.name : 'Unknown error')
        return shell(session, { title: 'Overview', active: 'overview', status: 503, noindex: true,
          content: errorPanel('Payment activity is unavailable. Try again in a moment.', '/' + url.search) })
      }
    })
    .get('/today', async ({ request }) => {
      const session = await requireSession(request)
      if (!session) return new Response(null, { status: 303, headers: { location: '/sign-in' } })
      const today = localDateInZone(new Date(), 'Africa/Lagos')
      const rows = await loadReservations(db, session.operatorId)
      const todays = rows.filter(row => row.kind === 'venue'
        ? row.starts_at && localDateInZone(row.starts_at, row.time_zone) === localDateInZone(new Date(), row.time_zone)
        : row.check_in === localDateInZone(new Date(), row.time_zone))
      const arrivals = todays.filter(row => row.kind === 'stay' && row.fulfilment_state === 'confirmed')
      const sessions = todays.filter(row => row.kind === 'venue' && ['confirmed', 'arrived'].includes(row.fulfilment_state))
      const issues = rows.filter(row => ['reconciliation', 'needs_attention'].includes(row.inventory_state)
        || ['needs_attention'].includes(row.refund_state)
        || (row.inventory_state === 'held' && new Date(row.hold_expires_at).getTime() < Date.now() + 5 * 60_000))
      const content = `<section class="page-heading">
        <div><p class="eyebrow">${formatDate(today)} · ${escape(session.operatorName)}</p>
          <h1>Today at a glance</h1><p class="muted">Arrivals, upcoming sessions and work that needs a decision.</p></div>
        <a class="button secondary" href="/calendar">Open calendar</a>
      </section>
      ${issues.length ? `<section class="panel attention-panel">
        <h2>Needs attention</h2>
        <div class="booking-list">${issues.map(row => `<article class="booking-row needs-attention">
          <div><p class="eyebrow">${escape(row.reference)} · ${escape(row.resource_title)}</p>
            <h3>${escape(row.inventory_state === 'reconciliation' ? 'Payment needs reconciliation' : 'Booking needs review')}</h3>
            <p>${escape(scheduleLabel(row))}</p></div>
          ${badge(row.inventory_state, stateTone(row.inventory_state))}
          <a class="button secondary" href="/bookings/${escape(row.id)}">Review</a>
        </article>`).join('')}</div>
      </section>` : ''}
      <div class="summary-grid">
        <section class="panel"><p class="summary-number">${arrivals.length}</p><h2>Stay arrivals</h2>
          ${arrivals.length ? arrivals.map(row => `<p><a href="/bookings/${escape(row.id)}">${escape(row.reference)}</a> · ${escape(row.resource_title)}</p>`).join('') : '<p class="muted">No stay arrivals due today.</p>'}
        </section>
        <section class="panel"><p class="summary-number">${sessions.length}</p><h2>Venue sessions</h2>
          ${sessions.length ? sessions.map(row => `<p><a href="/bookings/${escape(row.id)}">${escape(row.reference)}</a> · ${escape(reservationTime(row))}</p>`).join('') : '<p class="muted">No venue sessions today.</p>'}
        </section>
        <section class="panel"><p class="summary-number">${rows.filter(row => row.inventory_state === 'held').length}</p><h2>Active holds</h2>
          <p class="muted">Unpaid holds release automatically after ${config.holdMinutes} minutes.</p>
        </section>
      </div>
      <section class="panel"><div class="section-heading"><h2>Latest bookings</h2><a href="/bookings">All bookings</a></div>
        ${rows.slice(0, 6).map(row => reservationCard(row)).join('') || '<p class="muted">No bookings yet.</p>'}
      </section>`
      return shell(session, { title: 'Today', active: 'today', content })
    })
    .get('/calendar', async ({ request }) => {
      const session = await requireSession(request)
      if (!session) return new Response(null, { status: 303, headers: { location: '/sign-in' } })
      const url = new URL(request.url)
      const requested = url.searchParams.get('date') ?? ''
      const date = isDate(requested) ? requested : localDateInZone(new Date(), 'Africa/Lagos')
      const listings = await loadListings(db, session.operatorId)
      const reservations = await loadReservations(db, session.operatorId)
      const blocks = await db<BlockRow[]>`
        SELECT b.*, lower(b.venue_period) AS venue_period_start, upper(b.venue_period) AS venue_period_end,
               lower(b.stay_period)::text AS stay_period_start, upper(b.stay_period)::text AS stay_period_end,
               r.title AS resource_title, st.display_name AS staff_name
        FROM resource_block b JOIN resource r ON r.id = b.resource_id
        LEFT JOIN staff st ON st.id = b.created_by
        WHERE b.operator_id = ${session.operatorId}
        ORDER BY b.created_at DESC
      `
      const dayRows = reservations.filter(row => row.kind === 'venue'
        ? row.starts_at && localDateInZone(row.starts_at, row.time_zone) === date
        : row.check_in && row.check_out && row.check_in <= date && date < row.check_out)
      const dayBlocks = blocks.filter(block => block.resource_id && (block.venue_period_start
        ? localDateInZone(block.venue_period_start, listings.find(item => item.id === block.resource_id)?.time_zone ?? 'UTC') === date
        : block.stay_period_start && block.stay_period_end && block.stay_period_start <= date && date < block.stay_period_end))
      const content = `<section class="page-heading">
        <div><p class="eyebrow">Availability</p><h1>${formatDate(date)}</h1>
          <p class="muted">Reservations and operator blocks by resource.</p></div>
        <nav class="date-nav" aria-label="Calendar dates">
          <a class="button secondary" href="/calendar?date=${addDays(date, -1)}">← Previous</a>
          <a class="button secondary" href="/calendar?date=${localDateInZone(new Date(), 'Africa/Lagos')}">Today</a>
          <a class="button secondary" href="/calendar?date=${addDays(date, 1)}">Next →</a>
        </nav>
      </section>
      ${url.searchParams.get('error') ? `<div class="alert alert-error" role="alert">${escape(url.searchParams.get('error')!)}</div>` : ''}
      <div class="calendar-grid">
        ${listings.map(listing => {
          const rows = dayRows.filter(row => row.resource_id === listing.id)
          const blockRows = dayBlocks.filter(block => block.resource_id === listing.id)
          return `<section class="panel calendar-resource">
            <div class="section-heading"><div><p class="eyebrow">${escape(listing.property_name)}</p><h2>${escape(listing.title)}</h2></div>
              ${badge(listing.publication_state, stateTone(listing.publication_state))}</div>
            <div class="timeline">
              ${rows.map(row => `<div class="timeline-item booking">
                <span class="timeline-time">${row.kind === 'venue' && row.starts_at && row.ends_at
                  ? escape(localTimeLabel(row.starts_at, row.time_zone) + '–' + localTimeLabel(row.ends_at, row.time_zone))
                  : 'Stay'}</span>
                <div><a href="/bookings/${escape(row.id)}">${escape(row.reference)}</a>
                  <p>${escape(row.guest_name ?? 'Haven guest')} · ${badge(row.fulfilment_state, stateTone(row.fulfilment_state))}</p></div>
              </div>`).join('')}
              ${blockRows.map(block => `<div class="timeline-item block">
                <span class="timeline-time">${block.venue_period_start ? escape(localTimeLabel(block.venue_period_start, listing.time_zone)) : 'Dates'}</span>
                <div><strong>${escape(block.reason)}</strong><p>Operator block${block.staff_name ? ' · ' + escape(block.staff_name) : ''}</p></div>
              </div>`).join('')}
              ${!rows.length && !blockRows.length ? '<p class="muted">Nothing scheduled.</p>' : ''}
            </div>
            ${can(session, 'availability.edit') ? `<details class="block-form">
              <summary>Add a block</summary>
              <form method="post" action="/calendar/blocks" class="stack compact">
                <input type="hidden" name="_csrf" value="${escape(session.csrf)}">
                <input type="hidden" name="resourceId" value="${escape(listing.id)}">
                <input type="hidden" name="date" value="${escape(date)}">
                ${listing.kind === 'venue' ? `<div class="field-row">
                  ${field({ name: 'start', label: 'Start', type: 'time', value: '09:00', required: true })}
                  ${field({ name: 'end', label: 'End', type: 'time', value: '10:00', required: true })}
                </div>` : `<div class="field-row">
                  ${field({ name: 'checkIn', label: 'Block from', type: 'date', value: date, required: true })}
                  ${field({ name: 'checkOut', label: 'Block until', type: 'date', value: addDays(date, 1), required: true })}
                </div>`}
                ${field({ name: 'reason', label: 'Reason', required: true, max: 200 })}
                <button type="submit" class="button primary">Add block</button>
              </form>
            </details>` : ''}
          </section>`
        }).join('')}
      </div>`
      return shell(session, { title: 'Calendar', active: 'calendar', content })
    })
    .post('/calendar/blocks', async ({ request }) => {
      const session = await requireSession(request)
      if (!session) return new Response(null, { status: 303, headers: { location: '/sign-in' } })
      if (!can(session, 'availability.edit')) return forbidden()
      const form = await readForm(request)
      if (!(await verifyCsrf(session, form))) return forbidden('Request denied')
      const listing = await loadListing(db, session.operatorId, form.resourceId ?? '')
      if (!listing) return shell(session, { title: 'Block not created', active: 'calendar',
        content: errorPanel('That listing is not available to this operator.', '/calendar') })
      const reason = (form.reason ?? '').trim()
      if (!reason) return new Response(null, { status: 303, headers: { location: '/calendar?date=' + (form.date ?? '') + '&error=' + encodeURIComponent('Enter a block reason.') } })
      try {
        await db.begin(async tx => {
          await tx`SELECT id FROM resource WHERE id = ${listing.id}::uuid FOR UPDATE`
          await tx`DELETE FROM occupancy WHERE resource_id = ${listing.id}::uuid AND kind = 'hold' AND expires_at <= now()`
          let blockId = ''
          if (listing.kind === 'venue') {
            const start = localTimeToUtc(form.date ?? '', form.start ?? '', listing.time_zone)
            const end = localTimeToUtc(form.date ?? '', form.end ?? '', listing.time_zone)
            if (!start.ok || !end.ok || end.utc <= start.utc)
              throw new ApiError(422, 'INVALID_TIME', 'Choose a valid, unambiguous start and end time.')
            const [overlap] = await tx`
              SELECT 1 FROM occupancy
              WHERE resource_id = ${listing.id}::uuid
                AND venue_period && tstzrange(${start.utc}, ${end.utc}, '[)')
                AND (expires_at IS NULL OR expires_at > now())
              LIMIT 1
            `
            if (overlap)
              throw new ApiError(409, 'BLOCK_CONFLICT', 'That block overlaps an active hold or confirmed reservation.')
            const [row] = await tx<{ id: string }[]>`
              INSERT INTO resource_block (operator_id, resource_id, reason, venue_period, created_by)
              VALUES (${session.operatorId}, ${listing.id}, ${reason}, tstzrange(${start.utc}, ${end.utc}, '[)'), ${session.staffId})
              RETURNING id
            `
            blockId = row!.id
            await tx`INSERT INTO occupancy (resource_id, kind, block_id, venue_period)
              VALUES (${listing.id}, 'block', ${blockId}, tstzrange(${start.utc}, ${end.utc}, '[)'))`
          } else {
            const nights = nightsBetween(form.checkIn ?? '', form.checkOut ?? '')
            if (!nights) throw new ApiError(422, 'INVALID_DATES', 'Choose valid stay block dates.')
            const [overlap] = await tx`
              SELECT 1 FROM occupancy
              WHERE resource_id = ${listing.id}::uuid
                AND stay_period && daterange(${form.checkIn}, ${form.checkOut}, '[)')
                AND (expires_at IS NULL OR expires_at > now())
              LIMIT 1
            `
            if (overlap)
              throw new ApiError(409, 'BLOCK_CONFLICT', 'That block overlaps an active hold or confirmed reservation.')
            const [row] = await tx<{ id: string }[]>`
              INSERT INTO resource_block (operator_id, resource_id, reason, stay_period, created_by)
              VALUES (${session.operatorId}, ${listing.id}, ${reason}, daterange(${form.checkIn}, ${form.checkOut}, '[)'), ${session.staffId})
              RETURNING id
            `
            blockId = row!.id
            await tx`INSERT INTO occupancy (resource_id, kind, block_id, stay_period)
              VALUES (${listing.id}, 'block', ${blockId}, daterange(${form.checkIn}, ${form.checkOut}, '[)'))`
          }
          await audit(tx, session, 'availability.block_created', 'resource_block', blockId,
            { reason, detail: { resourceId: listing.id } })
        })
      } catch (error) {
        const message = error instanceof ApiError ? error.message
          : error instanceof Error && error.message.includes('occupancy_')
            ? 'That block overlaps an active hold or confirmed reservation.'
            : 'The block could not be created.'
        return new Response(null, { status: 303, headers: { location: '/calendar?date=' + encodeURIComponent(form.date ?? '') + '&error=' + encodeURIComponent(message) } })
      }
      return new Response(null, { status: 303, headers: { location: '/calendar?date=' + encodeURIComponent(form.date ?? '') } })
    })
    .get('/listings', async ({ request }) => {
      const session = await requireSession(request)
      if (!session) return new Response(null, { status: 303, headers: { location: '/sign-in' } })
      const listings = await loadListings(db, session.operatorId)
      const content = `<section class="page-heading">
        <div><p class="eyebrow">Inventory</p><h1>Listings</h1><p class="muted">Draft and published resources for ${escape(session.operatorName)}.</p></div>
      </section>
      <div class="listing-grid">
        ${listings.map(listing => `<article class="listing-card">
          ${listing.photo_urls[0] ? `<img src="${escape(listing.photo_urls[0])}" alt="${escape(listing.title)}">` : '<div class="listing-photo photo-placeholder">No photo</div>'}
          <div class="listing-card-body">
            <div class="section-heading"><h2>${escape(listing.title)}</h2>${badge(listing.publication_state, stateTone(listing.publication_state))}</div>
            <p class="muted">${listing.kind === 'venue' ? 'Venue' : 'Stay'} · ${escape(listing.property_name)} · ${escape(listing.city)}</p>
            <p class="preview-price">${escape(money(listing.price_minor, listing.currency))} <span>per ${listing.basis}</span></p>
            <p>${escape(listing.description)}</p>
            <a class="button secondary" href="/listings/${escape(listing.id)}">Manage listing</a>
          </div>
        </article>`).join('') || '<p class="muted">No listings.</p>'}
      </div>`
      return shell(session, { title: 'Listings', active: 'listings', content })
    })
    .get('/listings/:id', async ({ params, request }) => {
      const session = await requireSession(request)
      if (!session) return new Response(null, { status: 303, headers: { location: '/sign-in' } })
      const listing = await loadListing(db, session.operatorId, params.id)
      if (!listing) return shell(session, { title: 'Listing unavailable', active: 'listings', status: 404,
        content: errorPanel('This listing is not available to your operator.', '/listings') })
      return shell(session, { title: listing.title, active: 'listings', content: renderListing(listing, session) })
    })
    .post('/listings/:id', async ({ params, request }) => {
      const session = await requireSession(request)
      if (!session) return new Response(null, { status: 303, headers: { location: '/sign-in' } })
      if (!can(session, 'listing.edit')) return forbidden()
      const form = await readForm(request)
      if (!(await verifyCsrf(session, form))) return forbidden('Request denied')
      const listing = await loadListing(db, session.operatorId, params.id)
      if (!listing) return shell(session, { title: 'Listing unavailable', active: 'listings', status: 404,
        content: errorPanel('This listing is not available to your operator.', '/listings') })
      const respond = (options: Parameters<typeof listingForm>[2], status = 200) =>
        shell(session, { title: listing.title, active: 'listings', status,
          content: renderListing(listing, session, { ...options, draft: form }) })
      if (form.findPlace === '1' || form.placePoint !== undefined) {
        if (!searchPlaces) return forbidden()
        const query = (form.place ?? '').trim().slice(0, 200)
        if (form.placePoint !== undefined) {
          const point = new URLSearchParams(form.placePoint)
          const selected = submittedPoint(point.get('label') ?? '', point.get('lat') ?? '', point.get('lon') ?? '')
          return respond({ lookup: { query, results: [], selected, notice: selected
            ? 'Review the public coordinates and precision, then save the listing.'
            : 'Choose a valid place or enter coordinates.' } }, selected ? 200 : 422)
        }
        if (query.length < 3) return respond({ lookup: { query, results: [], notice: 'Enter at least three characters.' } })
        try {
          const results = await searchPlaces(query)
          return respond({ lookup: { query, results, notice: results.length ? undefined
            : 'No matching places. Try another address or enter coordinates.' } })
        } catch {
          return respond({ lookup: { query, results: [], notice: 'Place lookup is temporarily unavailable. You can enter coordinates.' } })
        }
      }
      const title = (form.title ?? '').trim()
      const description = (form.description ?? '').trim()
      const capacity = Number(form.capacity)
      const price = Number(form.price)
      if (title.length < 3 || title.length > 120) return respond({ error: 'Enter a title between 3 and 120 characters.' })
      if (description.length < 10 || description.length > 4000) return respond({ error: 'Enter a description between 10 and 4,000 characters.' })
      if (!Number.isInteger(capacity) || capacity < 1 || capacity > 10000) return respond({ error: 'Capacity must be a whole number between 1 and 10,000.' })
      const priceMinor = Math.round(price * 100)
      if (!Number.isSafeInteger(priceMinor) || priceMinor < 100) return respond({ error: 'Enter a price of at least ₦1.00.' })
      const photo = (form.photo ?? '').trim()
      if (photo && !photo.startsWith('/media/') && !/^https:\/\//.test(photo))
        return respond({ error: 'Use a local /media path or an approved HTTPS image URL.' })
      const discoveryLabel = (form.discoveryLabel ?? '').trim()
      const latRaw = (form.discoveryLatitude ?? '').trim()
      const lonRaw = (form.discoveryLongitude ?? '').trim()
      const precisionRaw = (form.discoveryPrecision ?? '').trim()
      let nextLabel: string | null = null
      let nextLat: number | null = null
      let nextLon: number | null = null
      let nextPrecision: 'exact' | 'approximate' | null = null
      if (discoveryLabel || latRaw || lonRaw) {
        if (!discoveryLabel || discoveryLabel.length > 300 || /[\u0000-\u001f\u007f-\u009f]/.test(discoveryLabel))
          return respond({ error: 'Enter a public discovery label of up to 300 characters.' }, 422)
        const lat = latRaw === '' ? NaN : Number(latRaw)
        const lon = lonRaw === '' ? NaN : Number(lonRaw)
        if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lon) || lon < -180 || lon > 180)
          return respond({ error: 'Enter both discovery latitude (-90 to 90) and longitude (-180 to 180).' }, 422)
        if (precisionRaw !== 'exact' && precisionRaw !== 'approximate')
          return respond({ error: 'Choose exact or approximate discovery precision.' }, 422)
        nextLabel = discoveryLabel
        nextLat = lat
        nextLon = lon
        nextPrecision = precisionRaw
      }
      const rateChanged = priceMinor !== listing.price_minor
      await db.begin(async tx => {
        await tx`UPDATE resource SET title = ${title}, description = ${description},
          capacity = ${capacity}, accessibility = ${(form.accessibility ?? '').trim().slice(0, 1000)},
          photo_urls = ${tx.array(photo ? [photo] : [], 'TEXT')},
          discovery_label = ${nextLabel}, discovery_latitude = ${nextLat},
          discovery_longitude = ${nextLon}, discovery_precision = ${nextPrecision},
          updated_at = now()
          WHERE id = ${listing.id}::uuid AND operator_id = ${session.operatorId}`
        if (rateChanged) {
          await tx`INSERT INTO resource_rate (resource_id, version, price_minor, currency, basis)
            VALUES (${listing.id}, ${listing.rate_version + 1}, ${priceMinor}, 'NGN', ${listing.basis})`
        }
        await audit(tx, session, 'listing.updated', 'resource', listing.id,
          { detail: { rateChanged, priceMinor, rateVersion: rateChanged ? listing.rate_version + 1 : listing.rate_version, discoveryPrecision: nextPrecision } })
      })
      const fresh = await loadListing(db, session.operatorId, listing.id)
      return shell(session, { title: fresh!.title, active: 'listings',
        content: renderListing(fresh!, session, { notice: 'Listing saved.' }) })
    })
    .post('/listings/:id/publish', async ({ params, request }) => {
      const session = await requireSession(request)
      if (!session) return new Response(null, { status: 303, headers: { location: '/sign-in' } })
      if (!can(session, 'listing.publish')) return forbidden()
      const form = await readForm(request)
      if (!(await verifyCsrf(session, form))) return forbidden('Request denied')
      const listing = await loadListing(db, session.operatorId, params.id)
      if (!listing) return shell(session, { title: 'Listing unavailable', active: 'listings', status: 404,
        content: errorPanel('This listing is not available to your operator.', '/listings') })
      await db.begin(async tx => {
        await tx`UPDATE resource SET publication_state = 'published', updated_at = now()
          WHERE id = ${listing.id}::uuid AND operator_id = ${session.operatorId}`
        await audit(tx, session, 'listing.published', 'resource', listing.id)
      })
      return new Response(null, { status: 303, headers: { location: '/listings/' + listing.id } })
    })
    .post('/listings/:id/unpublish', async ({ params, request }) => {
      const session = await requireSession(request)
      if (!session) return new Response(null, { status: 303, headers: { location: '/sign-in' } })
      if (!can(session, 'listing.publish')) return forbidden()
      const form = await readForm(request)
      if (!(await verifyCsrf(session, form))) return forbidden('Request denied')
      const listing = await loadListing(db, session.operatorId, params.id)
      if (!listing) return shell(session, { title: 'Listing unavailable', active: 'listings', status: 404,
        content: errorPanel('This listing is not available to your operator.', '/listings') })
      await db.begin(async tx => {
        await tx`UPDATE resource SET publication_state = 'draft', updated_at = now()
          WHERE id = ${listing.id}::uuid AND operator_id = ${session.operatorId}`
        await audit(tx, session, 'listing.unpublished', 'resource', listing.id)
      })
      return new Response(null, { status: 303, headers: { location: '/listings/' + listing.id } })
    })
    .get('/bookings', async ({ request }) => {
      const session = await requireSession(request)
      if (!session) return new Response(null, { status: 303, headers: { location: '/sign-in' } })
      const url = new URL(request.url)
      const q = (url.searchParams.get('q') ?? '').trim()
      const rows = await loadReservations(db, session.operatorId,
        q ? db`(res.reference ILIKE ${'%' + q + '%'} OR res.buyer_ref ILIKE ${'%' + q + '%'}
          OR COALESCE(res.guest_name, '') ILIKE ${'%' + q + '%'} OR r.title ILIKE ${'%' + q + '%'})` : db`TRUE`)
      const content = `<section class="page-heading">
        <div><p class="eyebrow">Fulfilment</p><h1>Bookings</h1><p class="muted">Find a guest reservation and check the next action.</p></div>
      </section>
      <form method="get" action="/bookings" class="panel search-form booking-search" role="search">
        <label for="booking-search">Search bookings</label>
        <input id="booking-search" name="q" value="${escape(q)}" placeholder="Reference, guest or listing">
        <button type="submit" class="button primary">Search</button>
      </form>
      <section class="panel"><div class="booking-list">
        ${rows.map(row => reservationCard(row, q)).join('') || '<p class="muted">No bookings match this operator and search.</p>'}
      </div></section>`
      return shell(session, { title: 'Bookings', active: 'bookings', content })
    })
    .get('/bookings/:id', async ({ params, request }) => {
      const session = await requireSession(request)
      if (!session) return new Response(null, { status: 303, headers: { location: '/sign-in' } })
      const row = await loadReservation(db, session.operatorId, params.id)
      if (!row) return shell(session, { title: 'Booking unavailable', active: 'bookings', status: 404,
        content: errorPanel('This booking is not available to your operator.', '/bookings') })
      const [refund] = await db<{ state: string; amount_minor: number; attempts: number; provider_evidence: unknown }[]>`
        SELECT state, amount_minor, attempts, provider_evidence FROM refund_request WHERE reservation_id = ${row.id}
      `
      const trail = await db<AuditRow[]>`
        SELECT a.*, st.display_name AS staff_name FROM audit_event a LEFT JOIN staff st ON st.id = a.actor_staff_id
        WHERE a.operator_id = ${session.operatorId}
          AND ((a.target_type = 'reservation' AND a.target_id = ${row.id}::uuid)
            OR a.target_id = ${row.resource_id}::uuid)
        ORDER BY a.created_at DESC LIMIT 30
      `
      const q = (new URL(request.url).searchParams.get('q') ?? '').trim()
      const search = bookingQuery(q)
      const detailPath = '/bookings/' + row.id
      const listPath = '/bookings' + search
      const active = row.inventory_state === 'confirmed' && row.fulfilment_state === 'confirmed'
      const canArrival = active && can(session, 'booking.arrival')
      const canCancel = can(session, 'booking.cancel') && row.fulfilment_state !== 'arrived' &&
        row.fulfilment_state !== 'cancelled' && row.inventory_state !== 'cancelled'
      const cancelled = row.inventory_state === 'cancelled'
      const reconcile = row.inventory_state === 'reconciliation'
      const refundState = refund?.state ?? row.refund_state
      const headline = refundState !== 'none' ? refundLabel(refundState)
        : cancelled ? 'Booking cancelled'
        : reconcile ? 'Payment needs review'
        : row.fulfilment_state === 'arrived' ? 'Arrival confirmed'
        : active ? (canArrival ? 'Ready for arrival' : 'Booking confirmed')
        : 'Awaiting payment verification'
      const guidance = refundState === 'refunded' ? 'The refund is recorded. This booking is closed.'
        : refundState === 'needs_attention' ? 'Check the provider evidence and audit trail before advising the guest.'
        : refundState !== 'none' ? 'Check the current refund status before advising the guest.'
        : cancelled ? (row.payment_state === 'paid' ? 'The guest can request a refund in Haven.' : 'No verified payment to refund.')
        : reconcile ? 'Payment was verified after the hold expired. Direct the guest to Haven for a refund.'
        : row.fulfilment_state === 'arrived' ? 'No further arrival action is needed.'
        : active ? (canArrival ? 'Confirm arrival when the guest checks in.' : 'Staff with arrival permission can check in the guest.')
        : 'Wait for verified payment before confirming arrival.'
      const actions = canArrival ? `<form method="post" action="${escape(detailPath + '/arrival' + search)}">
        <input type="hidden" name="_csrf" value="${escape(session.csrf)}">
        <button type="submit" class="button primary">Confirm arrival</button>
      </form>` : ''
      const eventLabels: Record<string, string> = {
        'refund.refunded': 'Refund processed', 'refund.requested': 'Refund requested',
        'booking.cancelled': 'Booking cancelled', 'booking.arrival_confirmed': 'Arrival confirmed',
        'reservation.confirmed': 'Booking confirmed', 'reservation.hold_created': 'Hold created',
      }
      const content = `<section class="page-heading">
        <div><p class="eyebrow">${escape(row.reference)} · ${escape(row.property_name)}</p>
          <h1>${escape(row.resource_title)}</h1><p class="muted">${escape(scheduleLabel(row))}</p></div>
        <a class="button secondary" href="${escape(listPath)}">Back to bookings</a>
      </section>
      <div class="booking-workspace">
        <section class="panel booking-next" aria-labelledby="booking-next-title">
          <div>
            <div class="row-statuses">${bookingStatus(row)}${row.payment_state === 'paid' ? badge('Payment verified', 'good') : ''}</div>
            <h2 id="booking-next-title">${escape(headline)}</h2>
            <p>${escape(guidance)}</p>
          </div>
          ${refund ? `<div class="refund-total"><span>Refund amount</span><strong>${escape(money(refund.amount_minor, row.currency))}</strong></div>` : actions}
        </section>
        <section class="panel booking-reservation">
          <h2>Reservation</h2>
          <dl class="detail-list">
            <div><dt>Guest</dt><dd>${escape(row.guest_name ?? 'Haven guest')}</dd></div>
            <div><dt>Guests</dt><dd>${row.guest_count}</dd></div>
            <div><dt>Schedule</dt><dd>${escape(scheduleLabel(row))}</dd></div>
            <div><dt>Booking total</dt><dd>${escape(money(row.amount_minor, row.currency))}</dd></div>
            ${row.inventory_state === 'held' ? `<div><dt>Hold expires</dt><dd>${escape(formatDateTime(row.hold_expires_at, row.time_zone))}</dd></div>` : ''}
            ${row.cancelled_at ? `<div><dt>Cancellation</dt><dd>${escape(row.cancellation_reason ?? 'No reason recorded')}</dd></div>` : ''}
          </dl>
          ${!cancelled && !reconcile ? `<h3>Arrival details</h3><p>${escape(row.arrival_address)}</p><p>${escape(row.arrival_instructions)}</p>` : ''}
          ${canCancel ? `<details class="booking-secondary"><summary>Cancel booking</summary><form method="post" action="${escape(detailPath + '/cancel' + search)}" class="stack cancel-form">
            <input type="hidden" name="_csrf" value="${escape(session.csrf)}">
            ${field({ name: 'reason', label: 'Cancellation reason', required: true, max: 500, help: 'The guest can request a refund in Haven after a paid booking is cancelled.' })}
            <button type="submit" class="button danger">Cancel reservation</button>
          </form></details>` : ''}
          <details class="booking-secondary"><summary>Booking reference and buyer ID</summary><p>${escape(row.reference)}</p><p>${escape(row.buyer_ref)}</p></details>
        </section>
        <section class="panel booking-history">
          <h2>Activity</h2>
          <ol class="audit-list">
            ${trail.map(event => `<li><p><strong>${escape(eventLabels[event.action] ?? event.action.replace(/[._]/g, ' '))}</strong></p>
              <p class="muted">${escape(formatDateTime(event.created_at, row.time_zone))} · ${escape(event.staff_name ?? 'Haven guest')}${event.reason ? ' · ' + escape(event.reason) : ''}</p></li>`).join('') || '<li class="muted">No activity recorded.</li>'}
          </ol>
          ${refund ? `<details class="booking-secondary"><summary>Refund evidence</summary><p>Attempts: ${refund.attempts}</p>${refund.provider_evidence ? `<pre>${escape(JSON.stringify(refund.provider_evidence, null, 2))}</pre>` : ''}</details>` : ''}
        </section>
      </div>`
      return shell(session, { title: row.reference, active: 'bookings', content })
    })
    .post('/bookings/:id/arrival', async ({ params, request }) => {
      const session = await requireSession(request)
      if (!session) return new Response(null, { status: 303, headers: { location: '/sign-in' } })
      if (!can(session, 'booking.arrival')) return forbidden()
      const form = await readForm(request)
      if (!(await verifyCsrf(session, form))) return forbidden('Request denied')
      const result = await db.begin(async tx => {
        const [row] = await tx<ReservationRow[]>`${tx.unsafe(reservationSelect)}
          WHERE res.operator_id = ${session.operatorId} AND res.id = ${params.id}::uuid FOR UPDATE OF res`
        if (!row) throw new ApiError(404, 'RESERVATION_NOT_FOUND', 'Booking not found.')
        if (row.inventory_state === 'cancelled' || row.fulfilment_state === 'cancelled')
          throw new ApiError(409, 'ARRIVAL_BLOCKED', 'This reservation is cancelled and cannot arrive.')
        if (row.inventory_state !== 'confirmed')
          throw new ApiError(409, 'ARRIVAL_NOT_READY', 'Arrival can only be confirmed after payment verification.')
        if (row.fulfilment_state === 'arrived') return { already: true }
        await tx`UPDATE reservation SET fulfilment_state = 'arrived', arrived_at = now(), updated_at = now()
          WHERE id = ${row.id}`
        await audit(tx, session, 'booking.arrival_confirmed', 'reservation', row.id)
        return { already: false }
      }).catch(error => {
        if (error instanceof ApiError) return error
        throw error
      })
      if (result instanceof ApiError)
        return shell(session, { title: 'Arrival not confirmed', active: 'bookings', status: result.status,
          content: errorPanel(result.message, '/bookings/' + params.id) })
      return new Response(null, { status: 303, headers: { location: '/bookings/' + params.id + bookingQuery(new URL(request.url).searchParams.get('q') ?? '') } })
    })
    .post('/bookings/:id/cancel', async ({ params, request }) => {
      const session = await requireSession(request)
      if (!session) return new Response(null, { status: 303, headers: { location: '/sign-in' } })
      if (!can(session, 'booking.cancel')) return forbidden()
      const form = await readForm(request)
      if (!(await verifyCsrf(session, form))) return forbidden('Request denied')
      const reason = (form.reason ?? '').trim()
      if (!reason) return shell(session, { title: 'Cancellation not completed', active: 'bookings',
        content: errorPanel('Enter a cancellation reason.', '/bookings/' + params.id) })
      const outcome = await db.begin(async tx => {
        const [row] = await tx<ReservationRow[]>`${tx.unsafe(reservationSelect)}
          WHERE res.operator_id = ${session.operatorId} AND res.id = ${params.id}::uuid FOR UPDATE OF res`
        if (!row) throw new ApiError(404, 'RESERVATION_NOT_FOUND', 'Booking not found.')
        if (row.fulfilment_state === 'arrived')
          throw new ApiError(409, 'CANCELLATION_BLOCKED', 'An arrived booking cannot be cancelled here.')
        if (row.inventory_state === 'cancelled' || row.fulfilment_state === 'cancelled') return { already: true }
        await tx`UPDATE reservation SET inventory_state = 'cancelled', fulfilment_state = 'cancelled',
          cancelled_at = now(), cancellation_reason = ${reason}, updated_at = now() WHERE id = ${row.id}`
        await tx`DELETE FROM occupancy WHERE reservation_id = ${row.id}`
        await audit(tx, session, 'booking.cancelled', 'reservation', row.id, {
          reason, detail: { previousInventoryState: row.inventory_state },
        })
        return { already: false }
      }).catch(error => {
        if (error instanceof ApiError) return error
        throw error
      })
      if (outcome instanceof ApiError)
        return shell(session, { title: 'Cancellation not completed', active: 'bookings', status: outcome.status,
          content: errorPanel(outcome.message, '/bookings/' + params.id) })
      return new Response(null, { status: 303, headers: { location: '/bookings/' + params.id + bookingQuery(new URL(request.url).searchParams.get('q') ?? '') } })
    })
    .get('/account', async ({ request }) => {
      const session = await requireSession(request)
      if (!session) return new Response(null, { status: 303, headers: { location: '/sign-in' } })
      const url = new URL(request.url)
      const [link] = config.oidc
        ? await db<{ email: string }[]>`
            SELECT email FROM staff_oidc_link WHERE staff_id = ${session.staffId} AND iss = ${config.oidc.issuer}
          `
        : []
      const notice = url.searchParams.get('linked') ? 'Shared sign-in linked.'
        : url.searchParams.get('unlinked') ? 'Shared sign-in removed.' : ''
      const content = `<section class="page-heading"><div><p class="eyebrow">Access</p><h1>Your account</h1>
        <p class="muted">${escape(session.staffName)} · ${escape(session.operatorName)}</p></div></section>
      ${notice ? `<div class="alert alert-success" role="status">${escape(notice)}</div>` : ''}
      <section class="panel narrow">
        <h2>Shared sign-in</h2>
        <p>Link the same shared account you use to sign in to Haven. Haven matches the issuer and subject
          to route listing inquiries to you; the email address is shown for recognition only.</p>
        ${!config.oidc ? `<div class="alert alert-info" role="status">Shared sign-in is not configured for this Pomoe instance.</div>`
          : link ? `<dl class="detail-list"><div><dt>Linked identity</dt><dd>${escape(link.email)}</dd></div></dl>
            <form method="post" action="/account/oidc/unlink" class="stack compact">
              <input type="hidden" name="_csrf" value="${escape(session.csrf)}">
              <button type="submit" class="button danger">Remove shared sign-in</button>
            </form>`
          : `<form method="post" action="/account/oidc/link" class="stack compact">
              <input type="hidden" name="_csrf" value="${escape(session.csrf)}">
              <p class="muted">You will be sent to the shared issuer, then returned here.</p>
              <button type="submit" class="button primary">Link shared sign-in</button>
            </form>`}
      </section>`
      return shell(session, { title: 'Account', active: 'account', content })
    })
    .get('/team', async ({ request }) => {
      const session = await requireSession(request)
      if (!session) return new Response(null, { status: 303, headers: { location: '/sign-in' } })
      if (!can(session, 'team.manage')) return forbidden()
      const url = new URL(request.url)
      const members = await db<MemberRow[]>`
        SELECT m.id, m.staff_id, st.email, st.display_name AS staff_name, m.role, m.revoked_at, m.created_at
        FROM membership m JOIN staff st ON st.id = m.staff_id
        WHERE m.operator_id = ${session.operatorId} ORDER BY m.role, st.display_name
      `
      const [settings] = await db<{ inquiry_recipient_staff_id: string | null }[]>`
        SELECT inquiry_recipient_staff_id FROM operator WHERE id = ${session.operatorId}
      `
      const links = config.oidc
        ? await db<{ staff_id: string; email: string }[]>`
            SELECT l.staff_id, l.email FROM staff_oidc_link l
            JOIN membership m ON m.staff_id = l.staff_id
            WHERE m.operator_id = ${session.operatorId} AND l.iss = ${config.oidc.issuer}
          `
        : []
      const linkByStaff = new Map(links.map(link => [link.staff_id, link.email]))
      const activeMembers = members.filter(member => !member.revoked_at)
      const recipient = settings?.inquiry_recipient_staff_id ?? null
      const notice = url.searchParams.get('recipient') === 'saved' ? 'Inquiry recipient saved.' : ''
      const recipientOption = (member: MemberRow) => {
        const linked = linkByStaff.get(member.staff_id)
        return `<label class="recipient-option" for="recipient-${escape(member.staff_id)}">
          <input id="recipient-${escape(member.staff_id)}" type="radio" name="staffId"
            value="${escape(member.staff_id)}"${recipient === member.staff_id ? ' checked' : ''}>
          <span><strong>${escape(member.staff_name)}</strong> · ${escape(member.role.replace('_', ' '))}
            ${linked ? badge('shared sign-in linked', 'good') : badge('shared sign-in not linked', 'warn')}
            <span class="muted">${escape(member.email)}</span></span>
        </label>`
      }
      const content = `<section class="page-heading"><div><p class="eyebrow">Access</p><h1>Team</h1>
        <p class="muted">Owner, manager and front-desk capabilities are enforced by the server.</p></div></section>
      ${notice ? `<div class="alert alert-success" role="status">${escape(notice)}</div>` : ''}
      <section class="panel">
        <h2>Inquiry recipient</h2>
        <p>Haven sends questions about every published ${escape(session.operatorName)} listing to one active
          staff member. Direct booking stays available when no recipient is reachable.</p>
        ${!config.oidc ? `<div class="alert alert-info" role="status">Shared sign-in is not configured, so Haven
          cannot route inquiries yet. Choose a recipient and ask staff to link their shared sign-in from Account.</div>` : ''}
        <form method="post" action="/team/inquiries/recipient" class="stack">
          <input type="hidden" name="_csrf" value="${escape(session.csrf)}">
          <fieldset class="recipient-list">
            <legend>Send listing inquiries to</legend>
            <label class="recipient-option" for="recipient-none">
              <input id="recipient-none" type="radio" name="staffId" value=""${recipient === null ? ' checked' : ''}>
              <span><strong>No one</strong> · keep direct booking only</span>
            </label>
            ${activeMembers.map(recipientOption).join('')}
          </fieldset>
          <p class="field-help">The recipient must keep an active membership. Revoking access stops new inquiries
            immediately. Each staff member links their own shared sign-in from <a href="/account">Account</a>.</p>
          <button type="submit" class="button primary">Save recipient</button>
        </form>
      </section>
      <section class="panel"><table class="data-table">
        <thead><tr><th>Staff</th><th>Role</th><th>Status</th><th>Shared sign-in</th><th><span class="visually-hidden">Action</span></th></tr></thead>
        <tbody>${members.map(member => `<tr>
          <td data-label="Staff"><strong>${escape(member.staff_name)}</strong><br><span class="muted">${escape(member.email)}</span></td>
          <td data-label="Role">${escape(member.role.replace('_', ' '))}</td>
          <td data-label="Status">${member.revoked_at ? badge('revoked', 'bad') : badge('active', 'good')}</td>
          <td data-label="Shared sign-in">${linkByStaff.has(member.staff_id)
            ? escape(linkByStaff.get(member.staff_id)!) : '<span class="muted">Not linked</span>'}</td>
          <td data-label="Action">${member.staff_id === session.staffId ? '<span class="muted">You</span>'
            : `<form method="post" action="/team/${escape(member.id)}/${member.revoked_at ? 'restore' : 'revoke'}">
                <input type="hidden" name="_csrf" value="${escape(session.csrf)}">
                <button type="submit" class="button ${member.revoked_at ? 'secondary' : 'danger'}">${member.revoked_at ? 'Restore access' : 'Revoke access'}</button>
              </form>`}</td>
        </tr>`).join('')}</tbody>
      </table></section>`
      return shell(session, { title: 'Team', active: 'team', content })
    })
    .post('/team/inquiries/recipient', async ({ request }) => {
      const session = await requireSession(request)
      if (!session) return new Response(null, { status: 303, headers: { location: '/sign-in' } })
      if (!can(session, 'team.manage')) return forbidden()
      const form = await readForm(request)
      if (!(await verifyCsrf(session, form))) return forbidden('Request denied')
      const staffId = (form.staffId ?? '').trim()
      if (staffId) {
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(staffId))
          return shell(session, { title: 'Recipient not saved', active: 'team',
            content: errorPanel('Choose an active member of this operator.', '/team') })
        const [member] = await db<{ staff_id: string }[]>`
          SELECT staff_id FROM membership
          WHERE operator_id = ${session.operatorId} AND staff_id = ${staffId}::uuid AND revoked_at IS NULL
        `
        if (!member) return shell(session, { title: 'Recipient not saved', active: 'team',
          content: errorPanel('Choose an active member of this operator.', '/team') })
      }
      await db.begin(async tx => {
        await tx`UPDATE operator SET inquiry_recipient_staff_id = ${staffId || null}
          WHERE id = ${session.operatorId}`
        await audit(tx, session, staffId ? 'inquiry.recipient_selected' : 'inquiry.recipient_cleared',
          'operator', session.operatorId, { detail: { staffId: staffId || null } })
      })
      return new Response(null, { status: 303, headers: { location: '/team?recipient=saved' } })
    })
    .post('/team/:id/:action', async ({ params, request }) => {
      const session = await requireSession(request)
      if (!session) return new Response(null, { status: 303, headers: { location: '/sign-in' } })
      if (!can(session, 'team.manage')) return forbidden()
      const form = await readForm(request)
      if (!(await verifyCsrf(session, form))) return forbidden('Request denied')
      if (params.action !== 'revoke' && params.action !== 'restore') return forbidden('Unknown action')
      const [member] = await db<MemberRow[]>`
        SELECT m.id, m.staff_id, st.email, st.display_name AS staff_name, m.role, m.revoked_at, m.created_at
        FROM membership m JOIN staff st ON st.id = m.staff_id
        WHERE m.id = ${params.id}::uuid AND m.operator_id = ${session.operatorId}
      `
      if (!member) return shell(session, { title: 'Team member unavailable', active: 'team', status: 404,
        content: errorPanel('That team member is not available to this operator.', '/team') })
      if (member.staff_id === session.staffId)
        return shell(session, { title: 'Access not changed', active: 'team',
          content: errorPanel('You cannot revoke your own owner access.', '/team') })
      await db.begin(async tx => {
        if (params.action === 'revoke')
          await tx`UPDATE membership SET revoked_at = now() WHERE id = ${member.id} AND revoked_at IS NULL`
        else
          await tx`UPDATE membership SET revoked_at = NULL WHERE id = ${member.id}`
        await tx`DELETE FROM operator_session WHERE staff_id = ${member.staff_id} AND operator_id = ${session.operatorId}`
        await audit(tx, session, params.action === 'revoke' ? 'team.access_revoked' : 'team.access_restored',
          'membership', member.id, { detail: { staffId: member.staff_id, role: member.role } })
      })
      return new Response(null, { status: 303, headers: { location: '/team' } })
    })
    .get('/audit', async ({ request }) => {
      const session = await requireSession(request)
      if (!session) return new Response(null, { status: 303, headers: { location: '/sign-in' } })
      if (!can(session, 'audit.read')) return forbidden()
      const rows = await db<AuditRow[]>`
        SELECT a.*, st.display_name AS staff_name FROM audit_event a LEFT JOIN staff st ON st.id = a.actor_staff_id
        WHERE a.operator_id = ${session.operatorId} ORDER BY a.created_at DESC LIMIT 100
      `
      const content = `<section class="page-heading"><div><p class="eyebrow">Accountability</p><h1>Audit trail</h1>
        <p class="muted">Actor, operator, time, action and reason for scoped changes.</p></div></section>
      <section class="panel"><table class="data-table">
        <thead><tr><th>When</th><th>Actor</th><th>Action</th><th>Target</th><th>Reason</th></tr></thead>
        <tbody>${rows.map(row => `<tr>
          <td data-label="When">${escape(formatDateTime(row.created_at, 'Africa/Lagos'))}</td>
          <td data-label="Actor">${escape(row.staff_name ?? 'Haven guest')}${row.actor_role ? `<br><span class="muted">${escape(row.actor_role)}</span>` : ''}</td>
          <td data-label="Action">${escape(row.action)}</td>
          <td data-label="Target">${escape(row.target_type)}${row.target_id ? '<br><code>' + escape(row.target_id) + '</code>' : ''}</td>
          <td data-label="Reason">${escape(row.reason ?? '—')}</td>
        </tr>`).join('') || '<tr><td colspan="5">No audit entries.</td></tr>'}</tbody>
      </table></section>`
      return shell(session, { title: 'Audit', active: 'audit', content })
    })
    .get('*', ({ request }) => {
      const path = new URL(request.url).pathname
      return page({ title: 'Not found', active: 'none', status: 404, noindex: true,
        content: `<section class="panel narrow"><h1>Page not found</h1><p>${escape(path)} is not available in this workspace.</p>
          <p><a class="button secondary" href="/today">Return to Today</a></p></section>` }, 404)
    })
}

function reservationTime(row: ReservationRow) {
  if (row.kind === 'venue' && row.starts_at && row.ends_at)
    return `${localTimeLabel(row.starts_at, row.time_zone)}–${localTimeLabel(row.ends_at, row.time_zone)}`
  return scheduleLabel(row)
}
