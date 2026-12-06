// M4, tail-lamp lenses that look like crumpled foil (#584): the scatter of the baked vertex normals over each rear lamp
// lens. Unit tests (`fairLensNormals`, test/hero-mesh.mjs) show the fairing smooths a synthetic crumpled lens; this
// reads the normals the bake wrote. Per vertex of a rear lamp (LAMP layer, sub-roles RL and RR) the angle to the mean
// normal of the same lens's vertices within `RADIUS` cells; the gate is the median of those angles, which ribs and
// creases (a few vertices) do not move and crumple (most of them) does.
import { readBake } from './hms-read.mjs'
import { HERO_SUBROLES } from '../../page/hero-limits.mjs'
import { gateOutPath, plotSamples } from './shell.mjs'

const RADIUS = 3
/**
 * The median angle at most 12 degrees. Baked rear lenses on 2026-12-05/06: smooth ones read the Richter 5.1, Pious 2.8,
 * Adler 3.3 and the Polygon's earlier bake 0.9; crumpled ones the patrol before the lens fairing 49 and the Steiner
 * before it 32. Half way between smooth (at most 5.1) and crumpled (at least 32), with the unit test's 2 degrees
 * for a faired lens inside its outline as the floor.
 */
export const MAX_MEDIAN_DEG = 12

/** `{ vertices, medianDeg, p90Deg, worst: [vertex ids] }` over the rear lamp vertices of a decoded mesh. */
export function measureLenses(mesh) {
  const subs = [HERO_SUBROLES.LAMP.RL, HERO_SUBROLES.LAMP.RR], idx = []
  for (let v = 0; v < mesh.layer.length; v++) if (mesh.layer[v] === 4 && subs.includes(mesh.sub[v])) idx.push(v)
  const cell = RADIUS, grid = new Map(), key = (i, j, k) => `${i},${j},${k}`
  for (const v of idx) {
    const k = key(Math.floor(mesh.positions[v * 3] / cell), Math.floor(mesh.positions[v * 3 + 1] / cell), Math.floor(mesh.positions[v * 3 + 2] / cell))
    let l = grid.get(k)
    if (!l) grid.set(k, l = [])
    l.push(v)
  }
  const dev = []
  for (const v of idx) {
    const x = mesh.positions[v * 3], y = mesh.positions[v * 3 + 1], z = mesh.positions[v * 3 + 2]
    let sx = 0, sy = 0, sz = 0
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (let k = -1; k <= 1; k++) {
      const l = grid.get(key(Math.floor(x / cell) + i, Math.floor(y / cell) + j, Math.floor(z / cell) + k))
      if (!l) continue
      for (const u of l) {
        if (mesh.sub[u] !== mesh.sub[v] || Math.hypot(mesh.positions[u * 3] - x, mesh.positions[u * 3 + 1] - y, mesh.positions[u * 3 + 2] - z) > RADIUS) continue
        sx += mesh.normals[u * 3]; sy += mesh.normals[u * 3 + 1]; sz += mesh.normals[u * 3 + 2]
      }
    }
    const l = Math.hypot(sx, sy, sz) || 1
    dev.push({ v, deg: (Math.acos(Math.min(1, (sx * mesh.normals[v * 3] + sy * mesh.normals[v * 3 + 1] + sz * mesh.normals[v * 3 + 2]) / l)) * 180) / Math.PI })
  }
  const sorted = [...dev].sort((a, b) => a.deg - b.deg), q = (p) => sorted[Math.floor(p * (sorted.length - 1))]?.deg ?? 0
  return { vertices: idx.length, medianDeg: +q(0.5).toFixed(2), p90Deg: +q(0.9).toFixed(2), scattered: dev.filter((d) => d.deg > MAX_MEDIAN_DEG).map((d) => d.v) }
}

export const gate = {
  id: 'lens-crumple',
  defects: ['M4'],
  reads: 'bake',
  // Report-only: the limit is the lane's own midpoint and its fails on the current cars were not viewed.
  blocking: false,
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
