import { expect, test } from 'bun:test'
import { safeReturnTo } from '../../src/features/oidc/service'

test('linking returns only to a local account path', () => {
  expect(safeReturnTo('/account')).toBe('/account')
  expect(safeReturnTo('/account?linked=1')).toBe('/account?linked=1')
  expect(safeReturnTo(undefined)).toBe('/account')
  expect(safeReturnTo('https://evil.example.test')).toBe('/account')
  expect(safeReturnTo('//evil.example.test')).toBe('/account')
  expect(safeReturnTo('/\\evil.example.test')).toBe('/account')
})
