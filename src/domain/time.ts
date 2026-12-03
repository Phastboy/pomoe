const datePattern = /^(\d{4})-(\d{2})-(\d{2})$/
const timePattern = /^([01]\d|2[0-3]):([0-5]\d)$/

type Parts = { year: number; month: number; day: number; hour: number; minute: number; second: number }

function zoneParts(ms: number, timeZone: string): Parts {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(ms))
  const value = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find(part => part.type === type)?.value ?? '0')
  return {
    year: value('year'), month: value('month'), day: value('day'),
    hour: value('hour'), minute: value('minute'), second: value('second'),
  }
}

function offsetAt(ms: number, timeZone: string): number {
  const p = zoneParts(ms, timeZone)
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - ms
}

function sameWallClock(p: Parts, year: number, month: number, day: number, hour: number, minute: number) {
  return p.year === year && p.month === month && p.day === day && p.hour === hour && p.minute === minute
}

export function validTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format()
    return true
  } catch {
    return false
  }
}

export type LocalTimeResult =
  | { ok: true; utc: Date; localLabel: string }
  | { ok: false; reason: 'invalid' | 'nonexistent' | 'ambiguous' }

export function localTimeToUtc(date: string, time: string, timeZone: string): LocalTimeResult {
  const dateMatch = datePattern.exec(date)
  const timeMatch = timePattern.exec(time)
  if (!dateMatch || !timeMatch || !validTimeZone(timeZone) || !isDate(date))
    return { ok: false, reason: 'invalid' }
  const year = Number(dateMatch[1])
  const month = Number(dateMatch[2])
  const day = Number(dateMatch[3])
  const hour = Number(timeMatch[1])
  const minute = Number(timeMatch[2])
  const wall = Date.UTC(year, month - 1, day, hour, minute, 0)
  if (Number.isNaN(wall)) return { ok: false, reason: 'invalid' }

  const offsets = new Set([
    offsetAt(wall - 36 * 3600_000, timeZone),
    offsetAt(wall, timeZone),
    offsetAt(wall + 36 * 3600_000, timeZone),
  ])
  const matches = new Set<number>()
  for (const offset of offsets) {
    let candidate = wall - offset
    for (let i = 0; i < 3; i += 1) candidate = wall - offsetAt(candidate, timeZone)
    if (sameWallClock(zoneParts(candidate, timeZone), year, month, day, hour, minute)) matches.add(candidate)
  }
  if (matches.size === 0) return { ok: false, reason: 'nonexistent' }
  if (matches.size > 1) return { ok: false, reason: 'ambiguous' }
  return {
    ok: true,
    utc: new Date([...matches][0]!),
    localLabel: `${date} ${time} (${timeZone})`,
  }
}

export function isDate(value: string): boolean {
  const match = datePattern.exec(value)
  if (!match) return false
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])))
  return date.toISOString().slice(0, 10) === value
}

export function nightsBetween(checkIn: string, checkOut: string): number | null {
  if (!isDate(checkIn) || !isDate(checkOut) || checkOut <= checkIn) return null
  return Math.round((Date.parse(checkOut + 'T00:00:00Z') - Date.parse(checkIn + 'T00:00:00Z')) / 86400_000)
}

export function addDays(date: string, days: number): string {
  const value = new Date(Date.parse(date + 'T00:00:00Z') + days * 86400_000)
  return value.toISOString().slice(0, 10)
}

export function localDateInZone(value: string | Date, timeZone: string): string {
  const date = value instanceof Date ? value : new Date(value)
  return new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date)
}

export function localTimeLabel(value: string | Date, timeZone: string) {
  return new Intl.DateTimeFormat('en-NG', {
    timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(value instanceof Date ? value : new Date(value))
}
