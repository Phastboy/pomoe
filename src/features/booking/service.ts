import { previewSplit } from './split'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { SQL } from 'bun'
import type { Config } from '../../config'
import { ApiError } from '../../errors'
import { hashToken, randomToken } from '../auth'
import type { PolicySnapshot, PublicResource, Quote, ResourceKind } from './contracts'
import { PILOT_POLICY } from './contracts'
import { isDate, localDateInZone, localTimeToUtc, nightsBetween, validTimeZone } from '../../domain/time'

type ResourceRow = {
  id: string; operator_id: string; kind: ResourceKind; title: string; description: string; capacity: number
  photo_urls: string[]; accessibility: string; operator_name: string; city: string
  public_location: string; discovery_label: string | null; discovery_latitude: number | null
  discovery_longitude: number | null; discovery_precision: 'exact' | 'approximate' | null
  time_zone: string; price_minor: number; currency: 'NGN'
  basis: 'hour' | 'night'; rate_version: number
}

type QuoteRow = {
  id: string; resource_id: string; kind: ResourceKind; guest_count: number
  starts_at: Date | null; ends_at: Date | null; check_in: string | null; check_out: string | null
  time_zone: string; rate_id: string; rate_version: number; amount_minor: number
  currency: 'NGN'; breakdown: Quote['breakdown']; expires_at: Date
  split_preview: Quote['splitPreview'] | null
}

type ReservationRow = {
  id: string; reference: string; quote_id: string; resource_id: string; operator_id: string
  kind: ResourceKind; buyer_ref: string; proof_hash: string; guest_name: string | null
  guest_count: number; starts_at: Date | null; ends_at: Date | null; check_in: string | null
  check_out: string | null; time_zone: string; rate_id: string; rate_version: number
  amount_minor: number; currency: 'NGN'; policy_snapshot: PolicySnapshot
  split_preview: Quote['splitPreview'] | null
  inventory_state: string; payment_state: string; fulfilment_state: string; refund_state: string
  hold_expires_at: Date; confirmed_at: Date | null; cancelled_at: Date | null
  cancellation_reason: string | null; arrived_at: Date | null; created_at: Date
  resource_title: string; resource_kind: ResourceKind; operator_name: string
  city: string; public_location: string; arrival_address: string; arrival_instructions: string
  photo_urls: string[]; capacity: number
}

type AttemptRow = {
  id: string; reservation_id: string; provider_reference: string; return_url: string
  amount_minor: number; currency: string; environment: string; state: string
  paid_at: Date | null; verified_at: Date | null
}

type RefundRow = {
  id: string; reservation_id: string; original_payment_ref: string; amount_minor: number
  currency: string; reason: string; state: string; attempts: number
  provider_evidence: unknown; created_at: Date; updated_at: Date; completed_at: Date | null
}

/** PostgreSQL DATE columns arrive as Date objects; the public API is date-only. */
function dateOnly(value: Date | string | null): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10)
}

export function publicResource(row: ResourceRow): PublicResource {
  const hasPoint = row.discovery_label !== null
    && row.discovery_latitude !== null
    && row.discovery_longitude !== null
    && (row.discovery_precision === 'exact' || row.discovery_precision === 'approximate')
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    description: row.description,
    capacity: row.capacity,
    operatorName: row.operator_name,
    city: row.city,
    publicLocation: row.public_location,
    ...(hasPoint ? {
      discoveryPoint: {
        label: row.discovery_label!,
        latitude: row.discovery_precision === 'approximate' ? Math.round(Number(row.discovery_latitude) * 100) / 100 : Number(row.discovery_latitude),
        longitude: row.discovery_precision === 'approximate' ? Math.round(Number(row.discovery_longitude) * 100) / 100 : Number(row.discovery_longitude),
        precision: row.discovery_precision!,
      },
    } : {}),
    timeZone: row.time_zone,
    photoUrls: row.photo_urls ?? [],
    accessibility: row.accessibility,
    priceBasis: row.basis,
    priceMinor: row.price_minor,
    currency: row.currency,
    rateVersion: row.rate_version,
  }
}

const publicResourceSelect = `
  SELECT r.id, r.operator_id, r.kind, r.title, r.description, r.capacity, r.photo_urls, r.accessibility,
         r.discovery_label, r.discovery_latitude, r.discovery_longitude, r.discovery_precision,
         o.display_name AS operator_name, p.city, p.public_location, p.time_zone,
         rate.price_minor, rate.currency, rate.basis, rate.version AS rate_version
  FROM resource r
  JOIN operator o ON o.id = r.operator_id AND o.approved
  JOIN property p ON p.id = r.property_id
  JOIN LATERAL (
    SELECT price_minor, currency, basis, version FROM resource_rate
    WHERE resource_id = r.id ORDER BY version DESC LIMIT 1
  ) rate ON true
  WHERE r.publication_state = 'published'
`

export async function listPublicResources(db: SQL, filters: { kind?: string; q?: string; limit?: number; after?: string }) {
  const limit = Math.min(Math.max(filters.limit ?? 20, 1), 50)
  const kind = filters.kind === 'venue' || filters.kind === 'stay' ? filters.kind : null
  const q = filters.q?.trim() || null
  const after = filters.after?.trim() || null
  const rows = await db<ResourceRow[]>`
    WITH visible AS (${db.unsafe(publicResourceSelect)})
    SELECT * FROM visible
    WHERE (${kind}::text IS NULL OR kind = ${kind})
      AND (${q}::text IS NULL OR title ILIKE ${'%' + (q ?? '') + '%'} OR public_location ILIKE ${'%' + (q ?? '') + '%'} OR operator_name ILIKE ${'%' + (q ?? '') + '%'})
      AND (${after}::text IS NULL OR id > ${after}::uuid)
    ORDER BY id LIMIT ${limit}
  `
  return {
    resources: rows.map(publicResource),
    nextCursor: rows.length === limit ? rows[rows.length - 1]?.id ?? null : null,
  }
}

export async function getPublicResource(db: SQL, id: string): Promise<PublicResource | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null
  const rows = await db<ResourceRow[]>`WITH visible AS (${db.unsafe(publicResourceSelect)})
    SELECT * FROM visible WHERE id = ${id}::uuid`
  return rows[0] ? publicResource(rows[0]) : null
}

async function loadResource(db: SQL, id: string, lock = false): Promise<ResourceRow> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ApiError(404, 'RESOURCE_NOT_FOUND', 'Resource unavailable.')
  if (lock) {
    const [locked] = await db<{ id: string }[]>`
      SELECT r.id FROM resource r JOIN operator o ON o.id = r.operator_id AND o.approved
      WHERE r.id = ${id}::uuid AND r.publication_state = 'published' FOR UPDATE OF r
    `
    if (!locked) throw new ApiError(404, 'RESOURCE_NOT_FOUND', 'Resource unavailable.')
  }
  const rows = await db<ResourceRow[]>`WITH visible AS (${db.unsafe(publicResourceSelect)})
    SELECT * FROM visible WHERE id = ${id}::uuid`
  const row = rows[0]
  if (!row) throw new ApiError(404, 'RESOURCE_NOT_FOUND', 'Resource unavailable.')
  return row
}

function quotePayload(row: QuoteRow): Quote {
  return {
    id: row.id,
    resourceId: row.resource_id,
    kind: row.kind,
    guestCount: row.guest_count,
    startsAt: row.starts_at?.toISOString() ?? null,
    endsAt: row.ends_at?.toISOString() ?? null,
    checkIn: dateOnly(row.check_in),
    checkOut: dateOnly(row.check_out),
    timeZone: row.time_zone,
    rateVersion: row.rate_version,
    amountMinor: row.amount_minor,
    currency: row.currency,
    breakdown: row.breakdown,
    ...(row.split_preview ? { splitPreview: row.split_preview } : {}),
    policy: PILOT_POLICY,
    expiresAt: row.expires_at.toISOString(),
  }
}

async function hasOverlap(db: SQL, resource: ResourceRow, startsAt?: Date, endsAt?: Date, checkIn?: string, checkOut?: string) {
  if (resource.kind === 'venue') {
    const [row] = await db`
      SELECT 1 FROM occupancy
      WHERE resource_id = ${resource.id} AND venue_period && tstzrange(${startsAt}, ${endsAt}, '[)')
        AND (expires_at IS NULL OR expires_at > now())
      LIMIT 1
    `
    return Boolean(row)
  }
  const [row] = await db`
    SELECT 1 FROM occupancy
    WHERE resource_id = ${resource.id} AND stay_period && daterange(${checkIn}, ${checkOut}, '[)')
      AND (expires_at IS NULL OR expires_at > now())
    LIMIT 1
  `
  return Boolean(row)
}

export type QuoteInput = {
  split?: unknown
  resourceId: string
  kind: ResourceKind
  guestCount: number
  date?: string
  start?: string
  end?: string
  checkIn?: string
  checkOut?: string
}

export async function createQuote(db: SQL, config: Config, input: QuoteInput): Promise<Quote> {
  if (!Number.isInteger(input.guestCount) || input.guestCount < 1)
    throw new ApiError(422, 'INVALID_GUEST_COUNT', 'Enter a guest count of at least one.')
  const resource = await loadResource(db, input.resourceId)
  if (resource.kind !== input.kind)
    throw new ApiError(422, 'KIND_MISMATCH', 'The resource kind does not match this request.')
  if (input.guestCount > resource.capacity)
    throw new ApiError(409, 'CAPACITY_EXCEEDED', `This ${resource.kind} accepts up to ${resource.capacity} guests.`)

  let startsAt: Date | undefined
  let endsAt: Date | undefined
  let checkIn: string | undefined
  let checkOut: string | undefined
  let units: number
  if (resource.kind === 'venue') {
    if (!input.date || !input.start || !input.end)
      throw new ApiError(422, 'INVALID_TIME', 'Choose a date, start time and end time.')
    if (!validTimeZone(resource.time_zone))
      throw new ApiError(500, 'INVALID_TIME_ZONE', 'The property time zone is invalid.')
    const start = localTimeToUtc(input.date, input.start, resource.time_zone)
    const end = localTimeToUtc(input.date, input.end, resource.time_zone)
    if (!start.ok || !end.ok)
      throw new ApiError(409, 'AMBIGUOUS_LOCAL_TIME',
        'That local time is ambiguous or does not exist because of a clock change. Choose another slot.')
    startsAt = start.utc
    endsAt = end.utc
    if (endsAt <= startsAt)
      throw new ApiError(422, 'INVALID_TIME', 'The end time must be after the start time.')
    if (input.start.endsWith(':00') === false || input.end.endsWith(':00') === false)
      throw new ApiError(422, 'INVALID_TIME', 'Venue slots use whole hours.')
    const hours = (endsAt.getTime() - startsAt.getTime()) / 3600_000
    if (!Number.isInteger(hours) || hours < 1)
      throw new ApiError(422, 'INVALID_TIME', 'Venue slots use whole hours.')
    if (startsAt.getTime() <= Date.now())
      throw new ApiError(409, 'SLOT_IN_PAST', 'Choose a future slot.')
    units = hours
  } else {
    if (!input.checkIn || !input.checkOut)
      throw new ApiError(422, 'INVALID_DATES', 'Choose check-in and checkout dates.')
    units = nightsBetween(input.checkIn, input.checkOut) ?? 0
    if (!units)
      throw new ApiError(422, 'INVALID_DATES', 'Checkout must be after check-in.')
    if (input.checkIn < localDateInZone(new Date(), resource.time_zone))
      throw new ApiError(409, 'STAY_IN_PAST', 'Choose a future check-in date.')
    checkIn = input.checkIn
    checkOut = input.checkOut
  }

  if (await hasOverlap(db, resource, startsAt, endsAt, checkIn, checkOut))
    throw new ApiError(409, 'UNAVAILABLE', 'That time is no longer available.')

  const amountMinor = resource.price_minor * units
  const splitPreview = input.split === undefined ? undefined : previewSplit(amountMinor, input.split)
  const breakdown = {
    unit: resource.basis,
    units,
    unitAmountMinor: resource.price_minor,
    totalMinor: amountMinor,
  }
  const expiresAt = new Date(Date.now() + config.quoteMinutes * 60_000)
  const [row] = await db<QuoteRow[]>`
    INSERT INTO quote (
      resource_id, kind, guest_count, starts_at, ends_at, check_in, check_out, time_zone,
      rate_id, rate_version, amount_minor, currency, breakdown, expires_at, split_preview
    ) VALUES (
      ${resource.id}, ${resource.kind}, ${input.guestCount}, ${startsAt ?? null}, ${endsAt ?? null},
      ${checkIn ?? null}, ${checkOut ?? null}, ${resource.time_zone},
      (SELECT id FROM resource_rate WHERE resource_id = ${resource.id} ORDER BY version DESC LIMIT 1),
      ${resource.rate_version}, ${amountMinor}, ${resource.currency}, ${db.json(breakdown)}::jsonb, ${expiresAt},
      ${splitPreview ? JSON.stringify(splitPreview) : null}::text::jsonb
    ) RETURNING *
  `
  if (!row) throw new ApiError(500, 'QUOTE_FAILED', 'The quote could not be created.')
  return quotePayload(row)
}

function reservationPayload(row: ReservationRow, attempt: AttemptRow | null, refund: RefundRow | null, config: Config) {
  const confirmed = row.inventory_state === 'confirmed' || row.fulfilment_state === 'arrived'
  return {
    reservation: {
      id: row.id,
      reference: row.reference,
      resourceId: row.resource_id,
      resourceTitle: row.resource_title,
      resourceKind: row.resource_kind,
      operatorName: row.operator_name,
      kind: row.kind,
      guestCount: row.guest_count,
      guestName: row.guest_name,
      startsAt: row.starts_at?.toISOString() ?? null,
      endsAt: row.ends_at?.toISOString() ?? null,
      checkIn: dateOnly(row.check_in),
      checkOut: dateOnly(row.check_out),
      timeZone: row.time_zone,
      city: row.city,
      publicLocation: row.public_location,
      photoUrls: row.photo_urls ?? [],
      amountMinor: row.amount_minor,
      currency: row.currency,
      rateVersion: row.rate_version,
      policy: row.policy_snapshot,
      ...(row.split_preview ? { splitPreview: row.split_preview } : {}),
      inventoryState: row.inventory_state,
      paymentState: row.payment_state,
      fulfilmentState: row.fulfilment_state,
      refundState: row.refund_state,
      holdExpiresAt: row.hold_expires_at.toISOString(),
      confirmedAt: row.confirmed_at?.toISOString() ?? null,
      cancelledAt: row.cancelled_at?.toISOString() ?? null,
      cancellationReason: row.cancellation_reason,
      arrivedAt: row.arrived_at?.toISOString() ?? null,
      createdAt: row.created_at.toISOString(),
      ...(confirmed ? {
        arrival: {
          address: row.arrival_address,
          instructions: row.arrival_instructions,
        },
      } : {}),
    },
    payment: attempt ? {
      id: attempt.id,
      provider: 'simulated',
      providerReference: attempt.provider_reference,
      state: attempt.state,
      amountMinor: attempt.amount_minor,
      currency: attempt.currency,
      environment: attempt.environment,
      paidAt: attempt.paid_at?.toISOString() ?? null,
      verifiedAt: attempt.verified_at?.toISOString() ?? null,
      checkoutUrl: new URL(`/sandbox/pay/${attempt.id}`, config.publicUrl).href,
    } : null,
    refund: refund ? {
      id: refund.id,
      state: refund.state,
      amountMinor: refund.amount_minor,
      currency: refund.currency,
      attempts: refund.attempts,
      reason: refund.reason,
      originalPaymentReference: refund.original_payment_ref,
      providerEvidence: refund.provider_evidence,
      completedAt: refund.completed_at?.toISOString() ?? null,
    } : null,
  }
}

const reservationSelect = `
  SELECT res.*, r.title AS resource_title, r.kind AS resource_kind, r.photo_urls, r.capacity,
         o.display_name AS operator_name, p.city, p.public_location,
         p.arrival_address, p.arrival_instructions, q.split_preview
  FROM reservation res
  JOIN quote q ON q.id = res.quote_id
  JOIN resource r ON r.id = res.resource_id
  JOIN operator o ON o.id = res.operator_id
  JOIN property p ON p.id = r.property_id
`

export type CreateReservationInput = {
  quoteId: string
  buyerRef: string
  guestName?: string | null | undefined
  idempotencyKey: string
  proof: string
}

export async function createReservation(db: SQL, config: Config, input: CreateReservationInput) {
  if (!/^[0-9a-f-]{36}$/i.test(input.quoteId))
    throw new ApiError(422, 'INVALID_QUOTE', 'Quote ID is invalid.')
  if (!input.buyerRef.trim() || input.buyerRef.length > 200)
    throw new ApiError(422, 'INVALID_BUYER', 'A Haven buyer reference is required.')
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(input.proof))
    throw new ApiError(422, 'INVALID_PROOF', 'A reservation proof is required.')
  if (!/^[A-Za-z0-9:_-]{16,128}$/.test(input.idempotencyKey))
    throw new ApiError(422, 'INVALID_IDEMPOTENCY_KEY', 'A valid idempotency key is required.')
  const scope = 'haven:reservation:' + input.buyerRef
  const requestHash = createHash('sha256').update(JSON.stringify({
    quoteId: input.quoteId, buyerRef: input.buyerRef, guestName: input.guestName ?? '',
  })).digest('hex')

  return db.begin(async tx => {
    await tx`INSERT INTO idempotency_key (scope, key, request_hash)
      VALUES (${scope}, ${input.idempotencyKey}, ${requestHash}) ON CONFLICT DO NOTHING`
    const [keyRow] = await tx<{ request_hash: string; response: unknown }[]>`
      SELECT request_hash, response FROM idempotency_key
      WHERE scope = ${scope} AND key = ${input.idempotencyKey} FOR UPDATE
    `
    if (!keyRow) throw new ApiError(500, 'IDEMPOTENCY_FAILED', 'The request could not be recorded.')
    if (keyRow.request_hash !== requestHash)
      throw new ApiError(409, 'IDEMPOTENCY_CONFLICT', 'This idempotency key was used for a different request.')
    if (keyRow.response) return keyRow.response

    const [quote] = await tx<QuoteRow[]>`SELECT * FROM quote WHERE id = ${input.quoteId}::uuid`
    if (!quote) throw new ApiError(404, 'QUOTE_NOT_FOUND', 'Quote not found.')
    if (quote.expires_at.getTime() <= Date.now())
      throw new ApiError(409, 'QUOTE_EXPIRED', 'This quote has expired. Request a fresh quote.')
    const resource = await loadResource(tx, quote.resource_id, true)
    if (resource.kind !== quote.kind)
      throw new ApiError(409, 'QUOTE_STALE', 'The resource changed. Request a fresh quote.')
    if (quote.guest_count > resource.capacity) {
      throw new ApiError(409, 'CAPACITY_EXCEEDED', `This ${resource.kind} accepts up to ${resource.capacity} guests.`)
    }
    const [currentRate] = await tx<{ version: number }[]>`
      SELECT version FROM resource_rate WHERE resource_id = ${resource.id} ORDER BY version DESC LIMIT 1
    `
    if (!currentRate || currentRate.version !== quote.rate_version)
      throw new ApiError(409, 'RATE_CHANGED', 'The rate changed. Request a fresh quote before continuing.')

    await tx`DELETE FROM occupancy WHERE resource_id = ${resource.id} AND kind = 'hold' AND expires_at <= now()`
    if (await hasOverlap(tx, resource, quote.starts_at ?? undefined, quote.ends_at ?? undefined,
      quote.check_in ?? undefined, quote.check_out ?? undefined))
      throw new ApiError(409, 'UNAVAILABLE', 'That time was taken before the hold completed.')

    const id = randomUUID()
    const reference = 'VS-' + id.replaceAll('-', '').slice(0, 8).toUpperCase()
    const holdExpiresAt = new Date(Date.now() + config.holdMinutes * 60_000)
    const [reservation] = await tx<ReservationRow[]>`
      INSERT INTO reservation (
        id, reference, quote_id, resource_id, operator_id, kind, buyer_ref, proof_hash, guest_name,
        guest_count, starts_at, ends_at, check_in, check_out, time_zone, rate_id, rate_version,
        amount_minor, currency, policy_snapshot, hold_expires_at
      ) VALUES (
        ${id}, ${reference}, ${quote.id}, ${resource.id}, ${resource.operator_id},
        ${quote.kind}, ${input.buyerRef}, ${hashToken(input.proof)}, ${input.guestName?.trim() || null},
        ${quote.guest_count}, ${quote.starts_at}, ${quote.ends_at}, ${quote.check_in}, ${quote.check_out},
        ${quote.time_zone}, ${quote.rate_id}, ${quote.rate_version}, ${quote.amount_minor}, ${quote.currency},
        ${tx.json(PILOT_POLICY)}::jsonb, ${holdExpiresAt}
      ) RETURNING *
    `
    if (!reservation) throw new ApiError(500, 'RESERVATION_FAILED', 'The reservation could not be created.')
    if (quote.kind === 'venue') {
      await tx`INSERT INTO occupancy (resource_id, kind, reservation_id, venue_period, expires_at)
        VALUES (${resource.id}, 'hold', ${reservation.id},
          tstzrange(${quote.starts_at}, ${quote.ends_at}, '[)'), ${holdExpiresAt})`
    } else {
      await tx`INSERT INTO occupancy (resource_id, kind, reservation_id, stay_period, expires_at)
        VALUES (${resource.id}, 'hold', ${reservation.id},
          daterange(${quote.check_in}, ${quote.check_out}, '[)'), ${holdExpiresAt})`
    }

    const attemptId = randomUUID()
    const providerToken = randomToken()
    const providerReference = 'SIM-' + attemptId.replaceAll('-', '').slice(0, 12).toUpperCase()
    const [attempt] = await tx<AttemptRow[]>`
      INSERT INTO payment_attempt (
        id, reservation_id, provider_reference, return_url, amount_minor, currency, environment,
        provider_token_hash
      ) VALUES (
        ${attemptId}, ${reservation.id}, ${providerReference}, ${config.returnUrl},
        ${quote.amount_minor}, ${quote.currency}, 'test', ${hashToken(providerToken)}
      ) RETURNING *
    `
    await tx`INSERT INTO audit_event (operator_id, action, target_type, target_id, detail)
      VALUES (${reservation.operator_id}, 'reservation.hold_created', 'reservation', ${reservation.id},
        ${tx.json({ reference, buyerRef: input.buyerRef })}::jsonb)`

    const [joined] = await tx<ReservationRow[]>`${tx.unsafe(reservationSelect)} WHERE res.id = ${reservation.id}`
    if (!joined) throw new ApiError(500, 'RESERVATION_FAILED', 'The reservation could not be loaded.')
    const response = {
      ...reservationPayload(joined, attempt ?? null, null, config),
      paymentUrl: new URL(`/sandbox/pay/${attemptId}?token=${providerToken}`, config.publicUrl).href,
    }
    await tx`UPDATE idempotency_key SET response = ${tx.json(response)}::jsonb
      WHERE scope = ${scope} AND key = ${input.idempotencyKey}`
    return response
  })
}

async function loadReservation(db: SQL, id: string, lock = false): Promise<ReservationRow> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ApiError(404, 'RESERVATION_NOT_FOUND', 'Booking not found.')
  const lockClause = lock ? ' FOR UPDATE OF res' : ''
  const [row] = await db<ReservationRow[]>`${db.unsafe(reservationSelect)}
    WHERE res.id = ${id}::uuid${db.unsafe(lockClause)}`
  if (!row) throw new ApiError(404, 'RESERVATION_NOT_FOUND', 'Booking not found.')
  return row
}

async function authorize(db: SQL, id: string, proof: string, lock = false) {
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(proof))
    throw new ApiError(401, 'BUYER_BINDING_REQUIRED', 'A valid booking proof is required.')
  const row = await loadReservation(db, id, lock)
  if (row.proof_hash !== hashToken(proof))
    throw new ApiError(403, 'BUYER_MISMATCH', 'This booking belongs to another guest.')
  return row
}

async function applyPaymentState(tx: SQL, row: ReservationRow, attempt: AttemptRow) {
  if (attempt.state !== 'paid') {
    if (attempt.state === 'failed')
      await tx`UPDATE reservation SET payment_state = 'failed', updated_at = now() WHERE id = ${row.id}`
    return
  }
  await tx`UPDATE payment_attempt SET verified_at = COALESCE(verified_at, now())
    WHERE id = ${attempt.id}`
  if (row.inventory_state === 'confirmed' || row.inventory_state === 'cancelled' ||
      row.inventory_state === 'completed' || row.fulfilment_state === 'arrived') {
    await tx`UPDATE reservation SET payment_state = 'paid', updated_at = now() WHERE id = ${row.id}`
    return
  }
  if (row.inventory_state === 'held' && row.hold_expires_at.getTime() > Date.now()) {
    const [hold] = await tx<{ id: string }[]>`
      SELECT id FROM occupancy WHERE reservation_id = ${row.id} AND kind = 'hold' FOR UPDATE
    `
    if (hold) {
      await tx`UPDATE occupancy SET kind = 'reservation', expires_at = NULL WHERE id = ${hold.id}`
      await tx`UPDATE reservation SET inventory_state = 'confirmed', payment_state = 'paid',
        fulfilment_state = 'confirmed', confirmed_at = now(), updated_at = now()
        WHERE id = ${row.id}`
      await tx`INSERT INTO operator_payout (reservation_id, operator_id, amount_minor, currency, state, paid_at)
        VALUES (${row.id}, ${row.operator_id}, ${row.amount_minor}, ${row.currency}, 'paid', now())
        ON CONFLICT (reservation_id) DO NOTHING`
      await tx`INSERT INTO audit_event (operator_id, action, target_type, target_id, detail)
        VALUES (${row.operator_id}, 'reservation.confirmed', 'reservation', ${row.id},
          ${tx.json({ amountMinor: row.amount_minor })}::jsonb)`
      return
    }
  }
  // A verified payment that can no longer hold the original inventory must never
  // displace another guest. Keep the money visible and route it to reconciliation.
  await tx`UPDATE reservation SET inventory_state = 'reconciliation', payment_state = 'paid',
    fulfilment_state = 'blocked', updated_at = now()
    WHERE id = ${row.id} AND inventory_state <> 'reconciliation'`
  await tx`INSERT INTO audit_event (operator_id, action, target_type, target_id, detail)
    VALUES (${row.operator_id}, 'payment.reconciliation_required', 'reservation', ${row.id},
      ${tx.json({ providerReference: attempt.provider_reference })}::jsonb)`
}

export async function refreshReservation(db: SQL, config: Config, id: string, proof: string) {
  return db.begin(async tx => {
    const row = await authorize(tx, id, proof, true)
    const [attempt] = await tx<AttemptRow[]>`SELECT * FROM payment_attempt WHERE reservation_id = ${row.id} FOR UPDATE`
    if (attempt) await applyPaymentState(tx, row, attempt)
    // Expiration is evaluated on every read even if no cleanup job ran.
    await tx`DELETE FROM occupancy WHERE resource_id = ${row.resource_id} AND kind = 'hold' AND expires_at <= now()`
    if (attempt?.state !== 'paid' && row.inventory_state === 'held' && row.hold_expires_at.getTime() <= Date.now()) {
      await tx`UPDATE reservation SET inventory_state = 'cancelled', fulfilment_state = 'cancelled',
        cancellation_reason = COALESCE(cancellation_reason, 'hold_expired'), cancelled_at = COALESCE(cancelled_at, now()),
        updated_at = now() WHERE id = ${row.id}`
    }
    const fresh = await loadReservation(tx, id)
    const [freshAttempt] = await tx<AttemptRow[]>`SELECT * FROM payment_attempt WHERE reservation_id = ${id}`
    const [refund] = await tx<RefundRow[]>`SELECT * FROM refund_request WHERE reservation_id = ${id}`
    const payload = reservationPayload(fresh, freshAttempt ?? null, refund ?? null, config)
    if (!fresh.split_preview || fresh.inventory_state !== 'held') return payload
    const shareInvitations = await tx<{ position: number; generation: number; revoked: boolean }[]>`
      SELECT DISTINCT ON (position) position, generation, revoked_at IS NOT NULL AS revoked
      FROM reservation_share_invite WHERE reservation_id = ${id}
      ORDER BY position, generation DESC
    `
    return { ...payload, shareInvitations }
  })
}

export async function reservationStatus(db: SQL, config: Config, id: string, proof: string) {
  return refreshReservation(db, config, id, proof)
}

export async function requestRefund(db: SQL, config: Config, id: string, proof: string, reason: string) {
  return db.begin(async tx => {
    const row = await authorize(tx, id, proof, true)
    const [existing] = await tx<RefundRow[]>`SELECT * FROM refund_request WHERE reservation_id = ${row.id}`
    if (existing) {
      const [attempt] = await tx<AttemptRow[]>`SELECT * FROM payment_attempt WHERE reservation_id = ${row.id}`
      return reservationPayload(row, attempt ?? null, existing, config)
    }
    if (row.payment_state !== 'paid')
      throw new ApiError(409, 'REFUND_NOT_ELIGIBLE', 'Only a verified payment can be refunded.')
    if (row.inventory_state !== 'cancelled' && row.inventory_state !== 'reconciliation')
      throw new ApiError(409, 'REFUND_NOT_ELIGIBLE',
        'The pilot refund policy applies after an operator cancellation or a reconciliation case.')
    const [attempt] = await tx<AttemptRow[]>`SELECT * FROM payment_attempt WHERE reservation_id = ${row.id}`
    if (!attempt) throw new ApiError(409, 'REFUND_NOT_ELIGIBLE', 'The original payment is unavailable.')
    const cleanReason = reason.trim().slice(0, 500) || 'Operator cancellation'
    const [refund] = await tx<RefundRow[]>`
      INSERT INTO refund_request (reservation_id, original_payment_ref, amount_minor, currency, reason)
      VALUES (${row.id}, ${attempt.provider_reference}, ${row.amount_minor}, ${row.currency}, ${cleanReason})
      RETURNING *
    `
    await tx`UPDATE reservation SET refund_state = 'requested', updated_at = now() WHERE id = ${row.id}`
    await tx`INSERT INTO audit_event (operator_id, action, target_type, target_id, reason, detail)
      VALUES (${row.operator_id}, 'refund.requested', 'reservation', ${row.id}, ${cleanReason},
        ${tx.json({ amountMinor: row.amount_minor, originalPaymentReference: attempt.provider_reference })}::jsonb)`
    const fresh = await loadReservation(tx, row.id)
    return reservationPayload(fresh, attempt, refund ?? null, config)
  })
}

export async function refreshRefund(db: SQL, config: Config, id: string, proof: string) {
  return db.begin(async tx => {
    const row = await authorize(tx, id, proof, true)
    const [refund] = await tx<RefundRow[]>`SELECT * FROM refund_request WHERE reservation_id = ${row.id} FOR UPDATE`
    if (!refund) throw new ApiError(404, 'REFUND_NOT_FOUND', 'No refund request exists for this booking.')
    if (refund.state !== 'refunded') {
      const providerRefundId = 'SIMREFUND-' + refund.id.replaceAll('-', '').slice(0, 12).toUpperCase()
      const evidence = {
        provider: 'simulated',
        environment: 'test',
        providerRefundId,
        originalPaymentReference: refund.original_payment_ref,
        amountMinor: refund.amount_minor,
        currency: refund.currency,
        status: 'processed',
        processedAt: new Date().toISOString(),
        note: 'Operator payout had already settled; the platform fronted this refund.',
      }
      await tx`UPDATE refund_request SET state = 'refunded', attempts = attempts + 1,
        provider_evidence = ${tx.json(evidence)}::jsonb, completed_at = now(), updated_at = now()
        WHERE id = ${refund.id} AND state <> 'refunded'`
      await tx`UPDATE reservation SET refund_state = 'refunded', updated_at = now() WHERE id = ${row.id}`
      await tx`INSERT INTO audit_event (operator_id, action, target_type, target_id, detail)
        VALUES (${row.operator_id}, 'refund.refunded', 'reservation', ${row.id},
          ${tx.json(evidence)}::jsonb)`
      refund.state = 'refunded'
      refund.attempts += 1
      refund.provider_evidence = evidence
      refund.completed_at = new Date()
    }
    const [attempt] = await tx<AttemptRow[]>`SELECT * FROM payment_attempt WHERE reservation_id = ${row.id}`
    const fresh = await loadReservation(tx, row.id)
    return reservationPayload(fresh, attempt ?? null, refund, config)
  })
}

export async function prepareShareInvite(db: SQL, id: string, proof: string, position: number, token: string, replacesGeneration?: number) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token) || !Number.isInteger(position) || position < 1 || position > 20)
    throw new ApiError(422, 'INVALID_SHARE_INVITE', 'Send a payer position and a dedicated invitation token.')
  if (replacesGeneration !== undefined && (!Number.isInteger(replacesGeneration) ||
    replacesGeneration < 1 || replacesGeneration >= 2_147_483_647))
    throw new ApiError(422, 'INVALID_SHARE_INVITE', 'Choose a valid invitation generation.')
  if (token === proof) throw new ApiError(422, 'INVALID_SHARE_INVITE', 'Use a separate invitation token.')
  return db.begin(async tx => {
    const row = await authorize(tx, id, proof, true)
    if (row.inventory_state !== 'held' || row.hold_expires_at.getTime() <= Date.now())
      throw new ApiError(409, 'SHARE_INVITE_CLOSED', 'The booking hold is no longer open.')
    const amountMinor = row.split_preview?.sharesMinor[position - 1]
    if (amountMinor === undefined) throw new ApiError(404, 'SHARE_NOT_FOUND', 'No share at that position.')
    const digest = hashToken(token)
    const generation = (replacesGeneration ?? 0) + 1
    const [latest] = await tx<{ generation: number; revoked_at: Date | null }[]>`
      SELECT generation, revoked_at FROM reservation_share_invite
      WHERE reservation_id=${row.id} AND position=${position}
      ORDER BY generation DESC LIMIT 1`
    if (replacesGeneration !== undefined &&
      (!latest || (latest.generation !== generation &&
        (latest.generation !== replacesGeneration || !latest.revoked_at))))
      throw new ApiError(409, 'SHARE_INVITE_GENERATION_CONFLICT', 'The specified invitation cannot be replaced.')
    if (latest?.generation !== generation) {
      await tx`INSERT INTO reservation_share_invite(reservation_id, position, generation, token_hash)
        VALUES (${row.id}, ${position}, ${generation}, ${digest}) ON CONFLICT DO NOTHING`
    }
    const [invite] = await tx<{ token_hash: string; revoked_at: Date | null }[]>`
      SELECT token_hash, revoked_at FROM reservation_share_invite
      WHERE reservation_id=${row.id} AND position=${position} AND generation=${generation}`
    if (invite?.revoked_at) throw new ApiError(409, 'SHARE_INVITE_REVOKED', 'This invitation was revoked.')
    if (invite?.token_hash !== digest) throw new ApiError(409, 'SHARE_INVITE_EXISTS', 'This token or share is already assigned.')
    return { position, amountMinor, currency: row.currency, expiresAt: row.hold_expires_at.toISOString(),
      ...(replacesGeneration !== undefined ? { generation } : {}) }
  })
}

export async function readShareInvite(db: SQL, token: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token))
    throw new ApiError(404, 'SHARE_NOT_FOUND', 'Share unavailable.')
  const [row] = await db<{ position: number; amount: number; currency: string; expires: Date }[]>`
    SELECT i.position, (q.split_preview->'sharesMinor'->>(i.position - 1))::double precision AS amount,
      r.currency, r.hold_expires_at AS expires
    FROM reservation_share_invite i JOIN reservation r ON r.id=i.reservation_id JOIN quote q ON q.id=r.quote_id
    WHERE i.token_hash=${hashToken(token)} AND i.revoked_at IS NULL AND r.inventory_state='held' AND r.hold_expires_at > statement_timestamp()`
  if (!row) throw new ApiError(404, 'SHARE_NOT_FOUND', 'Share unavailable.')
  return { position: row.position, amountMinor: row.amount, currency: row.currency, expiresAt: row.expires.toISOString() }
}


export async function revokeShareInvite(db: SQL, id: string, proof: string, position: number, generation = 1) {
  if (!Number.isInteger(position) || position < 1 || position > 20)
    throw new ApiError(422, 'INVALID_SHARE_INVITE', 'Choose a payer position from 1 to 20.')
  if (!Number.isInteger(generation) || generation < 1 || generation > 2_147_483_647)
    throw new ApiError(422, 'INVALID_SHARE_INVITE', 'Choose a valid invitation generation.')
  await db.begin(async tx => {
    const row = await authorize(tx, id, proof, true)
    const [invite] = await tx`UPDATE reservation_share_invite SET revoked_at=coalesce(revoked_at, statement_timestamp())
      WHERE reservation_id=${row.id} AND position=${position} AND generation=${generation} RETURNING 1`
    if (!invite) throw new ApiError(404, 'SHARE_NOT_FOUND', 'No invitation at that position.')
  })
}
