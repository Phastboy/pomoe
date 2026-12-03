export type PlacePoint = { label: string; latitude: number; longitude: number }

export function placePoint(label: unknown, latitude: unknown, longitude: unknown): PlacePoint | undefined {
  if (typeof label !== 'string' || !label.trim() || label.trim().length > 300) return undefined
  if (typeof latitude !== 'number' || !Number.isFinite(latitude) || Math.abs(latitude) > 90 ||
      typeof longitude !== 'number' || !Number.isFinite(longitude) || Math.abs(longitude) > 180) return undefined
  return { label: label.trim(), latitude, longitude }
}

export function submittedPoint(label: string, latitude: string, longitude: string) {
  if (!latitude.trim() || !longitude.trim()) return undefined
  return placePoint(label, Number(latitude), Number(longitude))
}

export function geoapifyLocationSearch(key: string | undefined, request = fetch) {
  if (!key?.trim()) return undefined
  const apiKey = key.trim()
  return async (text: string): Promise<PlacePoint[]> => {
    const search = text.trim()
    if (search.length < 3 || search.length > 200) return []
    const url = new URL('https://api.geoapify.com/v1/geocode/search')
    url.search = new URLSearchParams({ text: search, format: 'json', limit: '5', apiKey }).toString()
    const response = await request(url, { signal: AbortSignal.timeout(3000), redirect: 'error' })
    if (!response.ok) throw new Error('Place lookup unavailable')
    const payload: unknown = await response.json()
    if (!payload || typeof payload !== 'object' || !('results' in payload) || !Array.isArray(payload.results))
      throw new Error('Place lookup unavailable')
    return payload.results.slice(0, 5).flatMap((candidate: unknown) => {
      if (!candidate || typeof candidate !== 'object') return []
      const result = candidate as Record<string, unknown>
      const point = placePoint(result['formatted'], result['lat'], result['lon'])
      return point ? [point] : []
    })
  }
}
