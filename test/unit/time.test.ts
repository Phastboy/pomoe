import { expect, test } from 'bun:test'
import {
  addDays, isDate, localDateInZone, localTimeLabel, localTimeToUtc, nightsBetween, validTimeZone,
} from '../../src/domain/time'

test('converts whole local hours to UTC for a fixed-offset property', () => {
  const result = localTimeToUtc('2027-05-10', '18:00', 'Africa/Lagos')
  expect(result.ok).toBe(true)
  if (!result.ok) return
  expect(result.utc.toISOString()).toBe('2027-05-10T17:00:00.000Z')
  expect(result.localLabel).toBe('2027-05-10 18:00 (Africa/Lagos)')
})

test('rejects nonexistent and ambiguous London wall-clock times across DST', () => {
  expect(localTimeToUtc('2027-03-28', '01:00', 'Europe/London')).toEqual({
    ok: false, reason: 'nonexistent',
  })
  expect(localTimeToUtc('2027-10-31', '01:00', 'Europe/London')).toEqual({
    ok: false, reason: 'ambiguous',
  })
  const afterSpringForward = localTimeToUtc('2027-03-28', '03:00', 'Europe/London')
  expect(afterSpringForward.ok).toBe(true)
  if (afterSpringForward.ok)
    expect(afterSpringForward.utc.toISOString()).toBe('2027-03-28T02:00:00.000Z')
})

test('rejects malformed dates, times and time zones', () => {
  expect(localTimeToUtc('2027-02-30', '10:00', 'Africa/Lagos')).toEqual({ ok: false, reason: 'invalid' })
  expect(localTimeToUtc('2027-05-10', '24:00', 'Africa/Lagos')).toEqual({ ok: false, reason: 'invalid' })
  expect(localTimeToUtc('2027-05-10', '10:60', 'Africa/Lagos')).toEqual({ ok: false, reason: 'invalid' })
  expect(localTimeToUtc('2027-05-10', '10:00', 'Not/AZone')).toEqual({ ok: false, reason: 'invalid' })
})

test('counts local stay nights across a DST boundary without losing a day', () => {
  expect(nightsBetween('2027-03-27', '2027-03-29')).toBe(2)
  expect(nightsBetween('2027-05-10', '2027-05-11')).toBe(1)
  expect(nightsBetween('2027-05-10', '2027-05-10')).toBeNull()
  expect(nightsBetween('2027-05-11', '2027-05-10')).toBeNull()
  expect(nightsBetween('2027-02-29', '2027-03-02')).toBeNull()
  expect(addDays('2027-03-27', 2)).toBe('2027-03-29')
  expect(addDays('2027-12-31', 1)).toBe('2028-01-01')
})

test('validates calendar dates and formats property-local values', () => {
  expect(isDate('2027-05-10')).toBe(true)
  expect(isDate('2028-02-29')).toBe(true)
  expect(isDate('2027-02-29')).toBe(false)
  expect(isDate('2027-5-10')).toBe(false)
  expect(validTimeZone('Europe/London')).toBe(true)
  expect(validTimeZone('Europe/Nowhere')).toBe(false)
  expect(localDateInZone('2027-05-10T23:30:00.000Z', 'Africa/Lagos')).toBe('2027-05-11')
  expect(localDateInZone('2027-03-28T00:30:00.000Z', 'Europe/London')).toBe('2027-03-28')
  expect(localTimeLabel('2027-05-10T17:00:00.000Z', 'Africa/Lagos')).toBe('18:00')
})
