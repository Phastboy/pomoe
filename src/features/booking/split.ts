import { ApiError } from '../../errors'

function invalid(message: string): never {
  throw new ApiError(422, 'INVALID_SPLIT', message)
}

// The payer order breaks ties. No payer identities or payment state are needed.
export function previewSplit(amountMinor: number, input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    invalid('Send a split method and payer count or weights.')
  const { method, people, weights } = input as Record<string, unknown>
  const field = method === 'even' ? 'people' : 'weights'
  if (Object.keys(input).some(key => key !== 'method' && key !== field))
    invalid('Send only method and people for even splits, or method and weights for other splits.')
  let values: number[]
  if (method === 'even') {
    if (typeof people !== 'number' || !Number.isInteger(people) || people < 2 || people > 20)
      invalid('Choose 2 to 20 payers.')
    values = Array(people).fill(1)
  } else {
    if (method !== 'amount' && method !== 'units' && method !== 'percent')
      invalid('Choose even, amount, units or percent.')
    if (!Array.isArray(weights) || weights.length < 2 || weights.length > 20 ||
        !weights.every(value => Number.isSafeInteger(value) && value > 0))
      invalid('Provide 2 to 20 positive integer weights.')
    values = weights
  }
  if (!Number.isSafeInteger(amountMinor) || amountMinor < values.length)
    invalid('Each payer must owe at least one minor unit.')
  const total = BigInt(amountMinor)
  const divisor = values.reduce((sum, value) => sum + BigInt(value), 0n)
  if (method === 'amount' && divisor !== total) invalid('Amounts in kobo must match the quote.')
  if (method === 'percent' && divisor !== 10000n) invalid('Percentages must total 10000 basis points.')

  // Exact products avoid losing kobo even when individual inputs fit in a Number.
  const products = values.map(value => total * BigInt(value))
  const sharesMinor = products.map(product => Number(product / divisor))
  const remaining = amountMinor - sharesMinor.reduce((sum, share) => sum + share, 0)
  const ranked = products.map((product, index) => ({ index, remainder: product % divisor }))
    .sort((a, b) => a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1)
  for (const { index } of ranked.slice(0, remaining)) sharesMinor[index]!++
  if (sharesMinor.includes(0)) invalid('Each payer must owe at least one minor unit.')
  return { method, sharesMinor } as const
}
