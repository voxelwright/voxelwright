// A-exh, exhaust tips out of round or coarse (#584): each tip's rear lip on the baked car, fitted with a circle in the
// rear view. Two measures: the facet sag, how far the middle of an edge falls inside the fitted circle as a share of
// its radius (a regular N-gon has all its vertices on the circle, so a vertex fit alone would call a coarse tip
// perfect), and the ovalness, the spread of the vertices' distance from the centre. Tips are the chrome faces on the
// rear bumper facing rearward.
import { readBake } from './hms-read.ts'
import { gateOutPath, plotSamples, sampleSurface } from './shell.ts'
import { HERO_PART_ID } from '../../page/hero-limits.mjs'
import type { HmsMesh, Vec3 } from '../shapes.ts'
import type { Gate } from './run.ts'

/**
 * Limits: a 16-segment tip (the builder's default, `buildHeroExhaustTips`) sags 1.9% of its radius and was judged
 * coarse in the 2026-12-05 patrol review; a tip passes with at most 1% (a 23-gon or finer) and 3% ovalness. The
 * half-float quantisation of positions near the tip (about 0.06 cells at x 2-4, 0.002 at the lip) stays under 0.5%.
 */
export const EXHAUST_LIMITS = Object.freeze({ maxSag: 0.01, maxOvalness: 0.03, minRadiusCells: 0.8 })

/** Least-squares circle through [[y, z], ...] (Kasa). */
function fit(points: readonly [y: number, z: number][]) {
  let sy = 0, sz = 0, syy = 0, szz = 0, syz = 0, sy3 = 0, sz3 = 0, syz2 = 0, szy2 = 0
  const n = points.length
  for (const [y, z] of points) { sy += y; sz += z; syy += y * y; szz += z * z; syz += y * z; sy3 += y * y * y; sz3 += z * z * z; syz2 += y * z * z; szy2 += z * y * y }
  const a1 = 2 * (sy * sy - n * syy), b1 = 2 * (sy * sz - n * syz), a2 = b1, b2 = 2 * (sz * sz - n * szz)
  const c1 = syy * sy - n * (sy3 + syz2) + sy * (szz), c2 = szz * sz - n * (sz3 + szy2) + sz * syy
  const det = a1 * b2 - a2 * b1
  const cy = (c1 * b2 - c2 * b1) / det, cz = (a1 * c2 - a2 * c1) / det
  const r = points.reduce((s, [y, z]) => s + Math.hypot(y - cy, z - cz), 0) / n
  return { cy, cz, r }
}

/** An exhaust tip's rear lip: its middle up and across, its radius (cells), and how far it is from a circle, as shares of that radius. */
export interface ExhaustTip { y: number; z: number; r: number; vertices: number; sag: number; ovalness: number }

/** The tips of a decoded mesh: `{ y, z, r, vertices, sag, ovalness }` each. */
export function measureTips(mesh: Pick<HmsMesh, 'triangles' | 'indices' | 'triLayer' | 'triPart' | 'positions' | 'normals'>): ExhaustTip[] {
  // Rear-facing chrome lip faces on the rear bumper, their vertices welded by position and grouped by the triangles
  // that join them: one group per tip.
  // `pos` is up, across and along.
  const parent = new Map<string, string>(), pos = new Map<string, Vec3>()
  const key = (v: number) => `${Math.round(mesh.positions[v * 3] * 256)},${Math.round(mesh.positions[v * 3 + 1] * 256)},${Math.round(mesh.positions[v * 3 + 2] * 256)}`
  // Every key that is put in points at itself or at another one that is in.
  const find = (k: string) => { let r = k; while (parent.get(r) !== r) r = parent.get(r)!; parent.set(k, r); return r }
  for (let t = 0; t < mesh.triangles; t++) {
    if (mesh.triLayer[t] !== 3 || mesh.triPart[t] !== HERO_PART_ID.REAR_BUMPER) continue
    const ks: string[] = []
    for (let k = 0; k < 3; k++) {
      const v = mesh.indices[t * 3 + k]
      if (mesh.normals[v * 3] > -0.9) continue
      const kk = key(v)
      if (!parent.has(kk)) { parent.set(kk, kk); pos.set(kk, [mesh.positions[v * 3 + 1], mesh.positions[v * 3 + 2], mesh.positions[v * 3]]) }
      ks.push(kk)
    }
    for (let i = 1; i < ks.length; i++) parent.set(find(ks[i]), find(ks[0]))
  }
  const byRoot = new Map<string, Vec3[]>()
  for (const k of parent.keys()) { const r = find(k); if (!byRoot.has(r)) byRoot.set(r, []); byRoot.get(r)!.push(pos.get(k)!) }
  // Twin tips touch and join into one group (the patrol's figure eight): a group much wider than tall is two tips.
  const groups: Vec3[][] = []
  for (const g of byRoot.values()) {
    const zs = g.map((p) => p[1]), ys = g.map((p) => p[0]), w = Math.max(...zs) - Math.min(...zs), h = Math.max(...ys) - Math.min(...ys), cut = (Math.max(...zs) + Math.min(...zs)) / 2
    if (h > 0 && w / h > 1.6) groups.push(g.filter((p) => p[1] <= cut + 0.05), g.filter((p) => p[1] >= cut - 0.05))
    else groups.push(g)
  }
  const tips: ExhaustTip[] = []
  for (const g of groups) {
    if (g.length < 8) continue
    // The lip's two rings: the outer ring is the vertices farthest from the centroid.
    const cy = g.reduce((s, p) => s + p[0], 0) / g.length, cz = g.reduce((s, p) => s + p[1], 0) / g.length
    const rs = g.map((p) => Math.hypot(p[0] - cy, p[1] - cz)), rmax = Math.max(...rs)
    const outer = g.filter((_, i) => rs[i] > rmax * 0.85)
    const c = fit(outer.map((p) => [p[0], p[1]]))
    if (c.r < EXHAUST_LIMITS.minRadiusCells) continue
    const ang = outer.map((p) => ({ a: Math.atan2(p[1] - c.cz, p[0] - c.cy), d: Math.hypot(p[0] - c.cy, p[1] - c.cz) })).sort((a, b) => a.a - b.a)
    let sag = 0
    for (let i = 0; i < ang.length; i++) {
      const a = ang[i], b = ang[(i + 1) % ang.length]
      const gap = (b.a - a.a + 2 * Math.PI) % (2 * Math.PI)
      sag = Math.max(sag, 1 - Math.cos(gap / 2) * (Math.min(a.d, b.d) / c.r))
    }
    const ds = ang.map((a) => a.d)
    tips.push({ y: +c.cy.toFixed(2), z: +c.cz.toFixed(2), r: +c.r.toFixed(3), vertices: outer.length, sag: +sag.toFixed(4), ovalness: +((Math.max(...ds) - Math.min(...ds)) / c.r).toFixed(4) })
  }
  return tips
}

export const gate: Gate<'bake', ExhaustTip[]> = {
  id: 'exhaust-round',
  defects: ['A-exh'],
  reads: 'bake',
  // Report-only: a 1% facet sag on a 4 cm tip is under 1 mm, not visible.
  blocking: false,
  async run({ id, bakeDir }) {
    const bake = readBake(bakeDir, id)
    if (!bake) return { status: 'unmeasured', measure: null, limit: EXHAUST_LIMITS, where: null, note: `no baked hero mesh for ${id} in ${bakeDir}` }
    const tips = measureTips(bake.mesh)
    if (!tips.length) return { status: 'unmeasured', measure: [], limit: EXHAUST_LIMITS, where: null, note: `${id} has no exhaust tip on its rear bumper` }
    const bad = tips.filter((t) => t.sag > EXHAUST_LIMITS.maxSag || t.ovalness > EXHAUST_LIMITS.maxOvalness)
    if (!bad.length) return { status: 'pass', measure: tips, limit: EXHAUST_LIMITS, where: null, note: '' }
    const keep = new Uint8Array(bake.mesh.triangles)
    for (let t = 0; t < bake.mesh.triangles; t++) keep[t] = bake.mesh.triLayer[t] === 3 && bake.mesh.triPart[t] === HERO_PART_ID.REAR_BUMPER ? 1 : 0
    const s = sampleSurface(bake.mesh, keep, 0.1)
    const where = await plotSamples(await gateOutPath(`exhaust-round-${id}.png`), s, { view: 'x', mid: 0, scale: 12, marks: bad.map((t) => ({ a: t.z, b: t.y, r: t.r * 1.3 })) })
    return { status: 'fail', measure: tips, limit: EXHAUST_LIMITS, where, note: `${bad.length} of ${tips.length} tips: ${bad.map((t) => `${t.vertices} facets, sag ${(t.sag * 100).toFixed(1)}% of radius, ovalness ${(t.ovalness * 100).toFixed(1)}%`).join('; ')}` }
  },
}
