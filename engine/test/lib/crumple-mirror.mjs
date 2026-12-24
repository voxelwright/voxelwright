// The crumple of `engine/page/vehicle-damage-wgsl.ts`, word for word on the CPU: what a vertex takes from the crash grid,
// the fold of its panel and the plates. `vehicle-damage-crumple.mjs` holds it against the shader on a GPU, so the checks
// that move whole car meshes with it (`crumple-winding.mjs`) read what is drawn.
export const clamp = (x, lo, hi) => Math.min(Math.max(x, lo), hi)
export const fract = (x) => x - Math.floor(x)
export const smoothstep = (e0, e1, x) => { const t = clamp((x - e0) / (e1 - e0), 0, 1); return t * t * (3 - 2 * t) }

export function isRigid(boneIdx, partId) {
  const wheelBone = (boneIdx >= 3 && boneIdx <= 10) || (boneIdx >= 16 && boneIdx <= 19)
  const cabinBone = boneIdx >= 11 && boneIdx <= 15
  const rigidPart = partId === 10 || (partId >= 24 && partId <= 35)
  return wheelBone || cabinBone || rigidPart
}

export function withPanelFold(q, gridVal, partId, boneIdx, extent) {
  const disp = [gridVal[0], gridVal[1], gridVal[2]]
  const isHood = partId === 3 || boneIdx === 22
  const isFrontNose = partId === 1 || partId === 12 || boneIdx === 20 || boneIdx === 24
  if (isHood || isFrontNose) {
    const strain = clamp(gridVal[3], 0, 1)
    const uLong = clamp(q[0] / Math.max(extent[0], 1e-4), 0, 1)
    const uHeight = clamp(q[1] / Math.max(extent[1], 1e-4), 0, 1)
    const uLat = Math.abs(q[2] / Math.max(extent[2], 1e-4) - 0.5) * 2
    const frontalPush = clamp(-gridVal[0] / Math.max(extent[0] * 0.08, 1), 0, 1)
    const pushGate = smoothstep(0.03, 0.25, frontalPush)
    const frontGate = smoothstep(0.45, 0.58, uLong) * pushGate
    const frontDrive = clamp(frontalPush * 0.70 + strain * 0.35, 0, 1) * frontGate
    const latProfile = 1 - 0.28 * uLat * uLat
    if (isHood && frontDrive > 1e-5) {
      const hoodSpan = clamp((uLong - 0.56) / 0.40, 0, 1)
      const tent = Math.sin(hoodSpan * 3.14159265)
      const tent2 = tent * tent
      const vFoldRidge = tent2 * (0.65 + 0.35 * tent2)
      disp[1] += extent[1] * 0.12 * vFoldRidge * latProfile * frontDrive
    }
    if (isFrontNose && frontDrive > 1e-5) {
      const noseSpan = smoothstep(0.72, 0.96, uLong)
      disp[0] -= extent[0] * 0.018 * noseSpan * latProfile * frontDrive
      disp[1] += extent[1] * 0.025 * (smoothstep(0.28, 0.62, uHeight) - 0.35) * noseSpan * frontDrive
    }
  }
  return disp
}

const tri = (x) => Math.abs(fract(x) * 2 - 1)
export function plates(a, b) {
  const t0 = tri(a * 0.0355 + b * 0.0155), t1 = tri(b * 0.0465 - a * 0.019 + 0.30 * t0)
  return t0 * 0.55 + t1 * 0.45
}
/** `vehicleDamageFacets`: what the plates add to the grid's push. */
export function facets(q, g, extent) {
  const [x, y, z] = [Math.abs(g[0]), Math.abs(g[1]), Math.abs(g[2])], went = Math.hypot(x, y, z)
  if (went <= 1e-4) return [0, 0, 0]
  const top = plates(q[0], q[2]), flank = plates(q[0], q[1]), dent = 1 / (1 + went / 3)
  const held = 0.42 / (1 + went / 4) * (x * x * plates(q[1], q[2]) + y * y * top + z * z * flank) / (went * went)
  const lateral = clamp(q[2] / Math.max(extent[2], 1e-4) * 2 - 1, -1, 1)
  return [-g[0] * held, -g[1] * held - (x + z) * 0.30 * top * dent, -g[2] * held - x * 0.22 * flank * lateral * dent]
}
/** `vehicleDamageScrape`. */
export function scrape(q, g) {
  const fold = smoothstep(0.62, 0.86, Math.max(plates(q[1], q[2]), plates(q[0], q[2])))
  return smoothstep(1.2, 5.0, Math.hypot(g[0], g[1], g[2])) * (0.20 + 0.45 * fold)
}
/** The whole displacement a vertex takes: the fold of its panel and the plates. */
export function crumpled(q, gridVal, partId, boneIdx, extent) {
  const f = facets(q, gridVal, extent)
  return withPanelFold(q, gridVal, partId, boneIdx, extent).map((v, a) => v + f[a])
}
