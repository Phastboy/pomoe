import { escape } from '../../html'
import { shiftDay, statusLabels, type CheckoutStatus, type OverviewQuery, type readOverview } from './earnings'

type Overview = Awaited<ReturnType<typeof readOverview>>
const number = new Intl.NumberFormat('en-NG')
const percent = new Intl.NumberFormat('en-NG', { style: 'percent', maximumFractionDigits: 1 })
const shortDate = new Intl.DateTimeFormat('en-GB', { month: 'short', day: 'numeric', timeZone: 'UTC' })
const weekday = new Intl.DateTimeFormat('en-GB', { weekday: 'short', timeZone: 'UTC' })
const date = (day: string) => new Date(day + 'T00:00:00Z')
const money = (amount: bigint) => '₦' + number.format(amount / 100n) +
  (amount % 100n === 0n ? '' : '.' + String(amount % 100n).padStart(2, '0'))
const sum = (amounts: bigint[]) => amounts.reduce((total, amount) => total + amount, 0n)

function overviewLink(days: number, status: CheckoutStatus | null = null, page = 1, anchor = '') {
  const params = new URLSearchParams({ days: String(days) })
  if (status) params.set('status', status)
  if (page > 1) params.set('page', String(page))
  return escape('/?' + params + anchor)
}

function compare(paid: bigint, previous: bigint) {
  if (previous === 0n) return paid === 0n ? 'No verified payments in either period' : 'No verified payments in the previous period'
  if (paid === previous) return 'Same as the previous period'
  return (paid > previous ? 'Up ' : 'Down ') + percent.format(Math.abs(Number(paid - previous) / Number(previous))) + ' vs. the previous period'
}

function trend(current: bigint[], previous: bigint[], query: OverviewQuery) {
  const peak = [...current, ...previous].reduce((highest, amount) => amount > highest ? amount : highest, 0n)
  if (peak === 0n) return ''
  const step = 560 / current.length
  const bars = current.map((amount, index) => [previous[index]!, amount].map((value, series) => {
    const height = Number(value * 1600n / peak) / 10
    return `<rect class="overview-bar-${series}" x="${index * step + step * (.16 + series * .35)}"
      y="${176 - height}" width="${step * .29}" height="${height}" rx="3"/>`
  }).join('')).join('')
  const dates = current.map((_, index) => date(shiftDay(query.from, index)))
  return `<figure class="panel overview-trend" aria-labelledby="overview-trend">
    <figcaption><h2 id="overview-trend">Payment trend</h2><p class="muted">Verified test payments by day</p></figcaption>
    <div class="overview-key"><span><i class="overview-bar-0"></i> Previous period</span><span><i class="overview-bar-1"></i> Selected period</span>
      <span class="overview-peak">Peak day ${money(peak)}</span></div>
    <svg viewBox="0 0 560 182" aria-hidden="true">${bars}</svg>
    <div class="overview-days" aria-hidden="true">${dates.map(day => `<span>${query.days === 7 ? weekday.format(day) : day.getUTCDate()}</span>`).join('')}</div>
    <details><summary>View daily amounts</summary><table><thead><tr><th>Date</th><th>Verified</th><th>Previous date</th><th>Verified</th></tr></thead>
      <tbody>${dates.map((day, index) => `<tr><th scope="row">${shortDate.format(day)}</th><td>${money(current[index]!)}</td>
        <td>${shortDate.format(date(shiftDay(query.previousFrom, index)))}</td><td>${money(previous[index]!)}</td></tr>`).join('')}</tbody></table></details>
  </figure>`
}

function statusChart(counts: Map<CheckoutStatus, bigint>, total: bigint, query: OverviewQuery) {
  const caption = '<h2 id="overview-status">Payment status</h2>'
  if (total === 0n) return `<section class="panel">${caption}<p class="muted">No checkouts started in this period.</p></section>`
  let offset = 0
  const slices: string[] = []
  const labels: string[] = []
  for (const status of Object.keys(statusLabels) as CheckoutStatus[]) {
    const count = counts.get(status) ?? 0n
    if (count === 0n && !['verified', 'pending', 'refunded'].includes(status)) continue
    const share = Number(count) / Number(total)
    const length = share * 100
    if (count > 0n) {
      slices.push(`<circle class="overview-tone-${status}" cx="50" cy="50" r="40" pathLength="100"
        stroke-dasharray="${length} ${100 - length}" stroke-dashoffset="${-offset}"/>`)
      offset += length
    }
    labels.push(`<div><dt><i class="overview-tone-${status}" aria-hidden="true"></i>
      <a href="${overviewLink(query.days, status, 1, '#checkouts')}"${query.status === status ? ' aria-current="true"' : ''}>${statusLabels[status]}</a></dt>
      <dd><strong>${number.format(count)}</strong> <span class="muted">${count > 0n && share < 0.001 ? '&lt;0.1%' : percent.format(share)}</span></dd></div>`)
  }
  return `<figure class="panel overview-status" aria-labelledby="overview-status">
    <figcaption>${caption}<p class="muted">Current status of checkouts started in this period</p></figcaption>
    <div class="overview-status-body"><div class="overview-ring">
      <svg viewBox="0 0 100 100" aria-hidden="true"><g transform="rotate(-90 50 50)">${slices.join('')}</g></svg>
      <div><strong>${number.format(total)}</strong><span>Checkouts</span></div></div>
      <dl>${labels.join('')}</dl></div>
  </figure>`
}

export function overviewContent(data: Overview, query: OverviewQuery, operatorName: string) {
  const { from, to, previousFrom, days, status, page } = query
  const daily = new Map(data.daily.map(row => [row.day, row]))
  const series = (start: string) => Array.from({ length: days }, (_, index) => BigInt(daily.get(shiftDay(start, index))?.verified ?? 0))
  const current = series(from)
  const previous = series(previousFrom)
  const paid = sum(current)
  const selected = data.daily.filter(row => row.day >= from)
  const refunded = sum(selected.map(row => BigInt(row.refunded)))
  const payout = sum(selected.map(row => BigInt(row.payout)))
  const counts = new Map(data.statuses.map(row => [row.status, BigInt(row.count)]))
  const total = sum([...counts.values()])
  const matching = status ? counts.get(status) ?? 0n : total
  const kindLabel = { venue: 'Venue booking', stay: 'Stay booking', event: 'Event order' }
  const heading = status ? statusLabels[status] + ' checkouts' : 'Recent checkouts'
  const statusAnchor = '#checkouts'
  const card = (title: string, value: string, detail: string, primary = false) =>
    `<section class="panel overview-card${primary ? ' overview-primary' : ''}"><h2>${title}</h2>
      <strong>${value}</strong><p>${detail}</p></section>`
  return `<div class="operator-overview">
    <header class="page-heading">
      <div><p class="muted overview-operator">${escape(operatorName)}</p><h1>Overview</h1>
        <p class="muted">Sandbox activity · through the last complete day</p></div>
      <div class="overview-period">
        <p class="muted">${shortDate.formatRange(date(from), date(shiftDay(to, -1)))} · WAT</p>
        <nav aria-label="Reporting period">${[7, 14].map(length => `<a class="button secondary"
          href="${overviewLink(length, status, 1, status ? statusAnchor : '')}"${length === days ? ' aria-current="page"' : ''}>${length} days</a>`).join('')}</nav>
      </div>
    </header>
    <div class="overview-cards" aria-label="Payment summary">
      ${card('Verified payments', money(paid), compare(paid, sum(previous)), true)}
      ${card('Test refunds processed', money(refunded), 'Simulated refunds completed in this period')}
      ${card('Simulated payouts', money(payout), 'Test allocations to your workspace')}
      ${card('Money received', 'Settlement unverified', 'Bank settlement evidence is unavailable')}
    </div>
    <div class="overview-panels">
      ${trend(current, previous, query) || `<section class="panel"><h2>No verified payments in this period</h2>
        <p class="muted">${data.published ? 'Verified payments will appear here after a checkout is confirmed.'
          : 'Review your listings or create an event so people can book through Haven.'}</p>
        <div class="overview-actions"><a class="button ${data.published ? 'primary' : 'secondary'}" href="/listings">Review listings</a>
          ${data.published ? '<a class="button secondary" href="/events">Review events</a>'
            : '<a class="button primary" href="/events/new">Create event</a>'}</div></section>`}
      <div class="overview-side">
        ${statusChart(counts, total, query)}
        <section class="panel"><h2>Needs attention</h2>
          ${counts.get('review') ? `<p><a href="${overviewLink(days, 'review', 1, statusAnchor)}">${number.format(counts.get('review')!)} to review from this period</a></p>`
            : '<p class="muted">No payment or refund exceptions from this period.</p>'}
          <a href="/today">Open today’s operations</a>
        </section>
      </div>
    </div>
    <section class="panel overview-checkouts" id="checkouts" tabindex="-1">
      <div class="section-heading"><h2>${heading}</h2>${status ? `<a href="${overviewLink(days, null, 1, statusAnchor)}">All statuses</a>` : ''}</div>
      ${matching > 0n ? `<p class="muted">${number.format(matching)} checkouts in this view</p>` : '<p class="muted">No checkouts in this view.</p>'}
      ${data.checkouts.length ? `<ul class="overview-rows">${data.checkouts.map(row => `<li><div>
        <strong>${escape(row.title)}</strong><p class="muted">${kindLabel[row.kind]} · ${escape(row.reference)} · ${shortDate.format(date(row.day))}</p>
        <p class="overview-row-status">${statusLabels[row.status]}</p></div><strong>${money(BigInt(row.amount))}</strong>
        <a class="button secondary" href="${row.event_id ? '/events/' + escape(row.event_id) : '/bookings/' + escape(row.id)}"
          aria-label="${row.event_id ? 'Open event for ' : 'Open booking '}${escape(row.reference)}">${row.event_id ? 'Open event' : 'Open booking'}</a></li>`).join('')}</ul>` : ''}
      ${page > 1 || matching > BigInt(page) * 20n ? `<nav class="overview-pagination" aria-label="Checkout pages">
        ${page > 1 ? `<a href="${overviewLink(days, status, page - 1, statusAnchor)}">Previous page</a>` : ''}
        ${matching > BigInt(page) * 20n ? `<a href="${overviewLink(days, status, page + 1, statusAnchor)}">Next page</a>` : ''}</nav>` : ''}
    </section>
  </div>`
}
