/**
 * Where on Earth a latitude and longitude are, as the world's cells have it (bay/earth.py `frame_of`, which this
 * must agree with): the frame is a UTM zone and the northing (a multiple of 250 km) that z is counted south from,
 * so that cells stay small numbers near any place; x is east of the zone's middle. Cells are 10 cm.
 */
export function place(lat: number, lon: number): { frame: string; x: number; z: number } {
  const zone = Math.floor((lon + 180) / 6) + 1, a = 6378137, f = 1 / 298.257223563, n = f / (2 - f), rad = Math.PI / 180
  const A = (a / (1 + n)) * (1 + n ** 2 / 4 + n ** 4 / 64), alpha = [n / 2 - (2 * n ** 2) / 3 + (5 * n ** 3) / 16, (13 * n ** 2) / 48 - (3 * n ** 3) / 5, (61 * n ** 3) / 240]
  const phi = lat * rad, lam = (lon - (zone * 6 - 183)) * rad, e = (2 * Math.sqrt(n)) / (1 + n)
  const t = Math.sinh(Math.atanh(Math.sin(phi)) - e * Math.atanh(e * Math.sin(phi))), xi = Math.atan(t / Math.cos(lam)), eta = Math.atanh(Math.sin(lam) / Math.sqrt(1 + t * t))
  let east = eta, north = xi
  alpha.forEach((c, j) => { east += c * Math.cos(2 * (j + 1) * xi) * Math.sinh(2 * (j + 1) * eta); north += c * Math.sin(2 * (j + 1) * xi) * Math.cosh(2 * (j + 1) * eta) })
  const E = 0.9996 * A * east, N = 0.9996 * A * north + (lat < 0 ? 10_000_000 : 0), top = Math.ceil(N / 250_000) * 250
  return { frame: `${zone}${lat < 0 ? 's' : 'n'}${top}`, x: Math.round(E * 10), z: Math.round((top * 1000 - N) * 10) }
}
/** Inverse of `place`: world cell coordinates (x, z) in `frame` back to WGS84 latitude & longitude. */
export function latLon(x: number, z: number, frame: string): { lat: number; lon: number } | null {
  const m = /^(\d{1,2})([ns])(\d+)$/.exec(frame)
  if (!m) return null
  const zone = Number(m[1]), south = m[2] === 's', top = Number(m[3])
  const E = x / 10, N = top * 1000 - z / 10 - (south ? 10_000_000 : 0)
  const a = 6378137, f = 1 / 298.257223563, n = f / (2 - f), k0 = 0.9996
  const A = (a / (1 + n)) * (1 + n ** 2 / 4 + n ** 4 / 64)
  const beta = [n / 2 - (2 * n ** 2) / 3 + (37 * n ** 3) / 96, n ** 2 / 48 + n ** 3 / 15, (17 * n ** 3) / 480]
  const delta = [2 * n - (2 * n ** 2) / 3 - 2 * n ** 3, (7 * n ** 2) / 3 - (8 * n ** 3) / 5, (56 * n ** 3) / 15]
  const xi = N / (k0 * A), eta = E / (k0 * A)
  let xiP = xi, etaP = eta
  beta.forEach((b, j) => { const k = 2 * (j + 1); xiP -= b * Math.sin(k * xi) * Math.cosh(k * eta); etaP -= b * Math.cos(k * xi) * Math.sinh(k * eta) })
  const chi = Math.asin(Math.max(-1, Math.min(1, Math.sin(xiP) / Math.cosh(etaP))))
  let phi = chi
  delta.forEach((d, j) => { phi += d * Math.sin(2 * (j + 1) * chi) })
  const lam = Math.atan2(Math.sinh(etaP), Math.cos(xiP))
  return { lat: Math.round((phi * 180 / Math.PI) * 1e6) / 1e6, lon: Math.round(((zone * 6 - 183) + lam * 180 / Math.PI) * 1e6) / 1e6 }
}
