import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  can, capabilities, hashToken, randomToken, verifyCsrf, type Capability, type Session,
} from '../../src/features/auth'

const session: Session = {
  tokenHash: 'hash',
  staffId: 'staff',
  operatorId: 'operator',
  csrf: 'csrf-token',
  staffName: 'Adaeze',
  operatorName: 'Lagos Terrace Collection',
  role: 'owner',
}

test('server capabilities keep owner, manager and front desk bounded', () => {
  expect(capabilities.owner).toContain('team.manage')
  expect(capabilities.owner).toContain('listing.publish')
  expect(capabilities.manager).toContain('listing.edit')
  expect(capabilities.manager).toContain('booking.cancel')
  expect(capabilities.manager).not.toContain('team.manage')
  expect(capabilities.manager).not.toContain('listing.publish')
  expect(capabilities.front_desk).toEqual(['booking.read', 'booking.arrival', 'event.admit'])
  expect(can(session, 'team.manage')).toBe(true)
  expect(can({ ...session, role: 'manager' }, 'booking.cancel')).toBe(true)
  expect(can({ ...session, role: 'manager' }, 'team.manage')).toBe(false)
  expect(can({ ...session, role: 'front_desk' }, 'booking.arrival')).toBe(true)
  expect(can({ ...session, role: 'front_desk' }, 'booking.cancel')).toBe(false)
  expect(can({ ...session, role: 'front_desk' }, 'listing.edit')).toBe(false)
})

test('tokens are opaque, URL-safe and hashed at rest', () => {
  const first = randomToken()
  const second = randomToken()
  expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/)
  expect(first).not.toBe(second)
  expect(hashToken('abc')).toBe(createHash('sha256').update('abc').digest('hex'))
  expect(hashToken(first)).not.toContain(first)
})

test('CSRF comparison is exact and form sessions carry a capability list', () => {
  expect(verifyCsrf(session, { _csrf: 'csrf-token' })).resolves.toBe(true)
  expect(verifyCsrf(session, { _csrf: 'csrf-token ' })).resolves.toBe(false)
  expect(verifyCsrf(session, {})).resolves.toBe(false)
  const roles: Array<[Session['role'], Capability[]]> = [
    ['owner', ['team.manage', 'listing.publish', 'booking.cancel']],
    ['manager', ['listing.edit', 'booking.cancel']],
    ['front_desk', ['booking.read', 'booking.arrival']],
  ]
  for (const [role, expected] of roles)
    for (const capability of expected) expect(capabilities[role]).toContain(capability)
})
