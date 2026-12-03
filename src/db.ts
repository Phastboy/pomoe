import { SQL } from 'bun'

/** PostgreSQL edge adapter; the connection is constructed once at composition time. */
export function createDb(url: string) {
  return new SQL(url, { max: 10 })
}
