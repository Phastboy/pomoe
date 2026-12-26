import { expect, test } from 'bun:test'
import { previewSplit } from '../../src/features/booking/split'

test('split preserves kobo and assigns equal remainders in payer order', () => {
  expect(previewSplit(101, { method: 'even', people: 3 }).sharesMinor).toEqual([34, 34, 33])
  expect(previewSplit(101, { method: 'units', weights: [2, 1] }).sharesMinor).toEqual([67, 34])
  expect(previewSplit(101, { method: 'amount', weights: [1, 100] }).sharesMinor).toEqual([1, 100])
  expect(previewSplit(101, { method: 'percent', weights: [1250, 8750] }).sharesMinor).toEqual([13, 88])
  const max = Number.MAX_SAFE_INTEGER
  expect(previewSplit(99, { method: 'units', weights: [max - 1, max] }).sharesMinor).toEqual([49, 50])
  for (let people = 2; people <= 20; people++) {
    const shares = previewSplit(1234567, { method: 'even', people }).sharesMinor
    expect(shares.reduce((a, b) => a + b, 0)).toBe(1234567)
    expect(Math.max(...shares) - Math.min(...shares)).toBeLessThanOrEqual(1)
  }
})

test('reject invalid totals, empty shares and malformed requests', () => {
  for (const input of [null, {}, { method: 'even', people: 1 }, { method: 'even', people: 21 },
    { method: 'amount', weights: [50, 49] }, { method: 'percent', weights: [50, 50] },
    { method: 'units', weights: [1, 1000] }, { method: 'units', weights: [0, 1] },
    { method: 'units', weights: [1.1, 2] }, { method: 'units', weights: ['1', 2] }])
    expect(() => previewSplit(100, input)).toThrow()
})

test('reject ambiguous payer counts and unexpected participant details', () => {
  for (const input of [
    { method: 'units', people: 3, weights: [1, 2] },
    { method: 'even', people: 2, weights: [1, 2] },
    { method: 'amount', weights: [50, 50], names: ['A', 'B'] },
  ]) expect(() => previewSplit(100, input)).toThrow('Send only')
})
