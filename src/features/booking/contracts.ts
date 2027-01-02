export type ResourceKind = 'venue' | 'stay'

export type DiscoveryPrecision = 'exact' | 'approximate'

export type DiscoveryPoint = {
  label: string
  latitude: number
  longitude: number
  precision: DiscoveryPrecision
}

export type PublicResource = {
  id: string
  kind: ResourceKind
  title: string
  description: string
  capacity: number
  operatorName: string
  city: string
  publicLocation: string
  discoveryPoint?: DiscoveryPoint
  timeZone: string
  photoUrls: string[]
  accessibility: string
  priceBasis: 'hour' | 'night'
  priceMinor: number
  currency: 'NGN'
  rateVersion: number
}

export type Quote = {
  splitPreview?: { method: 'even' | 'amount' | 'units' | 'percent'; sharesMinor: number[] }
  id: string
  resourceId: string
  kind: ResourceKind
  guestCount: number
  startsAt: string | null
  endsAt: string | null
  checkIn: string | null
  checkOut: string | null
  timeZone: string
  rateVersion: number
  amountMinor: number
  currency: 'NGN'
  breakdown: {
    unit: 'hour' | 'night'
    units: number
    unitAmountMinor: number
    totalMinor: number
  }
  policy: PolicySnapshot
  expiresAt: string
}

export type PolicySnapshot = {
  version: string
  operatorCancellation: 'full_refund'
  guestCancellation: 'operator_cancellation_only'
  summary: string
}

export const PILOT_POLICY: PolicySnapshot = {
  version: 'pilot-2026-12-03',
  operatorCancellation: 'full_refund',
  guestCancellation: 'operator_cancellation_only',
  summary: 'Full refund if the operator cancels. Guest refund requests are available after an operator cancellation or a payment that needs reconciliation. Live payments are disabled.',
}
