import type { DeliveryLand } from './types.ts'

export const M = 10 // 10 world cells per metre

// Materials that must NEVER be chosen as a customer drop-off spot: air/unloaded (0), water (5), asphalt road (6), steel rails/bridges (12), building roofs (14).
const NON_SIDEWALK_MATS = new Set([0, 5, 6, 12, 14])

/** True when (xM, zM) sits on walkable non-road ground (sidewalk/plaza/yard) with clear headroom and street-level grade. */
export function isSidewalkGround(land: DeliveryLand, xM: number, zM: number, refY?: number): boolean {
  const cx = Math.round(xM * M)
  const cz = Math.round(zM * M)
  const mat = land.top_at(cx, cz) & 15
  if (NON_SIDEWALK_MATS.has(mat)) return false
  const g = land.ground_at(cx, cz)
  if (!Number.isFinite(g) || g <= -200 || g > 5000) return false
  const f = land.feet_at(cx, cz)
  if (f - g > 20) return false
  if (refY !== undefined && Math.abs(g - refY) > 35) return false
  for (const dy of [4, 10, 16]) {
    const wk = land.world_kind(cx, g + dy, cz) & 15
    if (wk !== 0 && wk !== 13) return false
  }
  return true
}

function hasCurbBuffer(land: DeliveryLand, xM: number, zM: number, bufM = 0.6): boolean {
  for (const [dx, dz] of [[bufM, 0], [-bufM, 0], [0, bufM], [0, -bufM]]) {
    const m = land.top_at(Math.round((xM + dx) * M), Math.round((zM + dz) * M)) & 15
    if (m === 6 || m === 12 || m === 5) return false
  }
  return true
}

/**
 * Resolves a customer drop-off point off the asphalt carriageway onto a verified walkable sidewalk/curb.
 * Returns null if the underlying terrain tile is not loaded yet so the caller can retry once streamed.
 */
export function findSidewalkDropoff(
  land: DeliveryLand,
  xM: number,
  zM: number,
  perpX = 1,
  perpZ = 0,
): { x: number; z: number; snapped: boolean } | null {
  const cx = Math.round(xM * M)
  const cz = Math.round(zM * M)
  const g0 = land.ground_at(cx, cz)
  const m0 = land.top_at(cx, cz) & 15
  if (!Number.isFinite(g0) || g0 <= -200 || (g0 === 0 && m0 === 0)) return null

  const refY = g0
  if (isSidewalkGround(land, xM, zM, refY) && hasCurbBuffer(land, xM, zM, 0.5)) {
    return { x: Math.round(xM * 10) / 10, z: Math.round(zM * 10) / 10, snapped: false }
  }

  const pLen = Math.hypot(perpX, perpZ)
  const nx = pLen > 1e-4 ? perpX / pLen : 1
  const nz = pLen > 1e-4 ? perpZ / pLen : 0
  const tx = -nz, tz = nx

  let fallbackX: number | null = null
  let fallbackZ: number | null = null
  const tryPoint = (px: number, pz: number, stepDirX = 0, stepDirZ = 0): { x: number; z: number; snapped: boolean } | null => {
    if (!isSidewalkGround(land, px, pz, refY)) return null
    if (fallbackX === null) { fallbackX = px; fallbackZ = pz }
    if (hasCurbBuffer(land, px, pz, 0.6)) {
      // Step slightly deeper onto the sidewalk if still clear so customer stands comfortably off the curb lip
      const deeperX = px + stepDirX * 0.6
      const deeperZ = pz + stepDirZ * 0.6
      if ((stepDirX || stepDirZ) && isSidewalkGround(land, deeperX, deeperZ, refY) && hasCurbBuffer(land, deeperX, deeperZ, 0.6)) {
        return { x: Math.round(deeperX * 10) / 10, z: Math.round(deeperZ * 10) / 10, snapped: true }
      }
      return { x: Math.round(px * 10) / 10, z: Math.round(pz * 10) / 10, snapped: true }
    }
    return null
  }

  // 1. Step laterally away from the road centerline along perpendicular (with small along-street offsets if a driveway/pole blocks)
  for (const along of [0, 3.0, -3.0, 6.0, -6.0]) {
    for (let dist = 0.8; dist <= 16.0; dist += 0.6) {
      for (const side of [1, -1]) {
        const hit = tryPoint(xM + tx * along + nx * side * dist, zM + tz * along + nz * side * dist, nx * side, nz * side)
        if (hit) return hit
      }
    }
  }

  // 2. Radial fallback search up to 22 m for wide avenues / plazas / intersections
  for (let rad = 1.2; rad <= 22.0; rad += 1.0) {
    for (let a = 0; a < 16; a++) {
      const ang = (a * Math.PI * 2) / 16
      const dx = Math.cos(ang), dz = Math.sin(ang)
      const hit = tryPoint(xM + dx * rad, zM + dz * rad, dx, dz)
      if (hit) return hit
    }
  }

  if (fallbackX !== null && fallbackZ !== null) {
    return { x: Math.round(fallbackX * 10) / 10, z: Math.round(fallbackZ * 10) / 10, snapped: true }
  }
  return { x: Math.round(xM * 10) / 10, z: Math.round(zM * 10) / 10, snapped: false }
}
