// M4, tail-lamp lenses that look like crumpled foil (#584): the scatter of the baked vertex normals over each rear lamp
// lens. Unit tests (`fairLensNormals`, test/hero-mesh.mjs) show the fairing smooths a synthetic crumpled lens; this
// reads the normals the bake wrote. Per vertex of a rear lamp (LAMP layer, sub-roles RL and RR) the angle to the mean
// normal of the vertices it reaches over the lens's own triangles within `RADIUS` cells (the way `fairLensNormals`
// reaches them); the gate is the median of those angles, which ribs and creases (a few vertices) do not move and
// crumple (most of them) does.
//
// Neighbours are reached over triangles, not by distance: the first version took every vertex of the sub-role within
// 3 cells, and a lens with stacked or moulded layers (the patrol's twin rings and inner slats, 2,100 vertices against
// the others' 300-750) counted the far side of a wall, an inner sheet a cell behind the outer one, as scatter. That read
// 17 degrees on the patrol's faired lens and did not fall below 16 under any fairing strength (radius 8 to 12, facing 50
// to 89 degrees, 3 to 6 passes: 16.5-21.6), while the lens fairing took the crumpled lens from 49 to 17. Reached over
// triangles, a crease-split wall is its own neighbourhood and the walls do not mix.
import { readBake } from './hms-read.ts'
import { HERO_SUBROLES } from '../../page/hero-limits.mjs'
import { gateOutPath, plotSamples } from './shell.ts'
import type { HmsMesh } from '../shapes.ts'
import type { Gate } from './run.ts'

const RADIUS = 3
/**
 * The median angle at most 6 degrees. Baked rear lenses on 2026-12-05/06, reached over triangles: every current car
 * reads at most 0.6 (patrol 0.1, Richter 0.5, Steiner 0.6, Pious 0.4, Rove 0.3, Furia 0.0, Adler 0.5, Polygon 0.1) and
 * the crumpled ones before the lens fairing 12.3-15.5 (patrol 15.5, Steiner 12.7, Richter 12.3). Half way between
 * 0.6 and 12.3, with the unit test's crumpled dome (15.5 on an indexed grid) above it.
 */
export const MAX_MEDIAN_DEG = 6

/** How far the lens normals scatter, in degrees. `vertices` is how many were read. */
export interface LensScatter { vertices: number; medianDeg: number; p90Deg: number }

/** `{ vertices, medianDeg, p90Deg, scattered: [vertex ids over the limit] }` over the rear lamp vertices of a decoded mesh. */
export function measureLenses(mesh: Pick<HmsMesh, 'triangles' | 'indices' | 'layer' | 'sub' | 'positions' | 'normals'>): LensScatter & { scattered: number[] } {
  const subs: number[] = [HERO_SUBROLES.LAMP.RL, HERO_SUBROLES.LAMP.RR]
  // Every vertex of a lens, and those it shares a triangle with: each of them is a key too.
  const adj = new Map<number, Set<number>>()
  for (let t = 0; t < mesh.triangles; t++) {
    const ids = [mesh.indices[t * 3], mesh.indices[t * 3 + 1], mesh.indices[t * 3 + 2]]
    if (mesh.layer[ids[0]] !== 4 || !subs.includes(mesh.sub[ids[0]])) continue
    for (const a of ids) {
      let set = adj.get(a)
      if (!set) adj.set(a, set = new Set())
      for (const b of ids) if (b !== a) set.add(b)
    }
  }
  const P = mesh.positions, N = mesh.normals, dev: { v: number; deg: number }[] = []
  for (const v of adj.keys()) {
    const near = [v], seen = new Set(near)
    for (let k = 0; k < near.length; k++) {
      for (const j of adj.get(near[k])!) {
        if (seen.has(j)) continue
        seen.add(j)
        if (Math.hypot(P[j * 3] - P[v * 3], P[j * 3 + 1] - P[v * 3 + 1], P[j * 3 + 2] - P[v * 3 + 2]) <= RADIUS) near.push(j)
      }
    }
    let sx = 0, sy = 0, sz = 0
    for (const u of near) { sx += N[u * 3]; sy += N[u * 3 + 1]; sz += N[u * 3 + 2] }
    const l = Math.hypot(sx, sy, sz) || 1
    dev.push({ v, deg: (Math.acos(Math.min(1, (sx * N[v * 3] + sy * N[v * 3 + 1] + sz * N[v * 3 + 2]) / l)) * 180) / Math.PI })
  }
  const sorted = [...dev].sort((a, b) => a.deg - b.deg), q = (p: number) => sorted[Math.floor(p * (sorted.length - 1))]?.deg ?? 0
  return { vertices: dev.length, medianDeg: +q(0.5).toFixed(2), p90Deg: +q(0.9).toFixed(2), scattered: dev.filter((d) => d.deg > MAX_MEDIAN_DEG).map((d) => d.v) }
}

export const gate: Gate<'bake', LensScatter> = {
  id: 'lens-crumple',
  defects: ['M4'],
  reads: 'bake',
  // Blocking: reached over triangles it fails the old crumpled patrol, Steiner and Richter bakes (12.3-15.5) and every current car reads 0.6 or less, so there is no unviewed fail left.
  blocking: true,
  async run({ id, bakeDir }) {
    const bake = readBake(bakeDir, id)
    if (!bake) return { status: 'unmeasured', measure: null, limit: MAX_MEDIAN_DEG, where: null, note: `no baked hero mesh for ${id} in ${bakeDir}` }
    const m = measureLenses(bake.mesh)
    if (!m.vertices) return { status: 'unmeasured', measure: null, limit: MAX_MEDIAN_DEG, where: null, note: `${id} has no rear lamp lens (LAMP sub-roles RL, RR)` }
    const { scattered, ...measure } = m
    if (m.medianDeg <= MAX_MEDIAN_DEG) return { status: 'pass', measure, limit: MAX_MEDIAN_DEG, where: null, note: '' }
    const mesh = bake.mesh, mark = new Uint8Array(scattered.length ? mesh.layer.length : 0)
    for (const v of scattered) mark[v] = 1
    const s = { n: scattered.length, x: Float32Array.from(scattered, (v) => mesh.positions[v * 3]), y: Float32Array.from(scattered, (v) => mesh.positions[v * 3 + 1]), z: Float32Array.from(scattered, (v) => mesh.positions[v * 3 + 2]), layer: new Uint8Array(scattered.length).fill(4) }
    const where = await plotSamples(await gateOutPath(`lens-crumple-${id}.png`), s, { view: 'x', mid: 40, scale: 8 })
    return { status: 'fail', measure, limit: MAX_MEDIAN_DEG, where, note: `rear lens normals scatter ${m.medianDeg} degrees at the median (limit ${MAX_MEDIAN_DEG}), ${m.p90Deg} at the 90th percentile` }
  },
}
