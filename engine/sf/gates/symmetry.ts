// m4, one-sided mesh (#584): the baked shell against its own mirror about its mid plane, three ways:
//   surface    paint and glass, point by point: the 95th percentile of the distance from each sample's mirror image to
//              the nearest same-layer sample (what a lopsided panel or a dented side reads as);
//   silhouette the side view's left half against its right half, 1-cell bins;
//   area       per layer, the area on one side against the other in 8-cell mirrored boxes (a perforated grille or a
//              lamp on one side only; a lattice or bar pattern may sit offset, so its points are never compared one
//              to one, only its area).
// Reads the baked exterior (`heroMesh`), shell triangles only (no liners, cabin or bolt-ons).
import { readBake } from './hms-read.ts'
import type { HmsMesh } from '../shapes.ts'
import type { Gate } from './run.ts'
import type { PlotOptions, PointGrid, SurfaceSamples } from './shell.ts'
import { LAYER_NAME, boundsOf, gateOutPath, plotSamples, pointGrid, sampleSurface, shellTriangles } from './shell.ts'

/** Sample spacing in cells of the bake's fine grid (2.5 cm each on a 4.6 m car). */
const STEP = 0.6
/** The mirror search radius in cells; a sample with none this near is capped at it. */
const MIRROR_RADIUS = 3
/** Mirrored box edge (cells) of the area comparison and the fewest samples a box needs. */
const BOX = 8, BOX_MIN = 60

/**
 * Pass limits. The reference is a perfect mirror, so each is the source gate's rail, or twice the hand-built Richter's
 * reading:
 *   p95        source-gate's symmetry rail (1 cell; symmetrised splits read .31); bakes of the eight cars: .37-.63
 *              except the Furia 2.09;
 *   silhouette source-gate's rail (.02); the eight cars read .004-.016;
 *   area       twice the Richter K3's worst layer (.056 on glass, chrome .009, lamps .042) rounded to .10; a layer's
 *              area on one side and the other differing by more than a tenth is a lopsided part, not noise.
 */
/**
 * Layers whose area must mirror. Chrome and badge plates carry lettering and emblems (the steiner's rear script, the
 * patrol's front crest), which are no mirror images, so they are reported and never gated.
 */
export const MIRRORED_LAYERS = Object.freeze(['paint', 'glass', 'trim', 'lamp'])
export const SYMMETRY_LIMITS = Object.freeze({ maxP95Cells: 1, maxSilhouetteMismatch: 0.02, maxLayerImbalance: 0.1 })

/** A pair of mirrored boxes: how much their areas differ, as a share of both, and where. Cells; across is from the car's middle. */
export interface BoxImbalance { imbalance: number; at: number[] }
/** One layer against its mirror. No worst box when none has samples enough. */
export interface LayerSymmetry { samples: number; imbalance: number; worstBox: BoxImbalance | null }
export interface Symmetry {
  /** Where the car's middle is across. Cells. */
  mid: number
  samples: number
  p95Cells: number
  silhouetteMismatch: number
  /** By the layer's name. */
  layers: Record<string, LayerSymmetry>
}

/** The mirror measures of a decoded mesh (`decodeHms`). */
export function measureSymmetry(mesh: HmsMesh): Symmetry & { _s: SurfaceSamples } {
  const keep = shellTriangles(mesh)
  const { min, max } = boundsOf(mesh, keep)
  const mid = (min[2] + max[2]) / 2
  const s = sampleSurface(mesh, keep, STEP)
  const grids = new Map<number, PointGrid>()
  const gridOf = (l: number) => grids.get(l) ?? (grids.set(l, pointGrid(s, l, 1.5)), grids.get(l)!)
  const dist: number[] = []
  for (let n = 0; n < s.n; n++) {
    if (s.layer[n] > 1) continue
    const d = gridOf(s.layer[n]).near(s.x[n], s.y[n], 2 * mid - s.z[n], MIRROR_RADIUS)
    dist.push(d === Infinity ? MIRROR_RADIUS : d)
  }
  dist.sort((a, b) => a - b)
  const p95 = dist[Math.floor(0.95 * (dist.length - 1))] ?? 0
  const halves = [new Set<number>(), new Set<number>()]
  for (let n = 0; n < s.n; n++) halves[s.z[n] > mid ? 1 : 0].add(Math.floor(s.x[n]) * 4096 + Math.floor(s.y[n]))
  let both = 0, either = 0
  for (const k of halves[0]) { either++; if (halves[1].has(k)) both++ }
  for (const k of halves[1]) if (!halves[0].has(k)) either++
  const silhouetteMismatch = 1 - both / either
  // Area per layer in mirrored boxes: the same (x, y, |z - mid|) box, left and right.
  const layers: Symmetry['layers'] = {}
  for (let l = 0; l < LAYER_NAME.length; l++) {
    if (l === 5) continue
    const boxes = new Map<string, { n: number[]; x: number; y: number; z: number }>()
    for (let n = 0; n < s.n; n++) {
      if (s.layer[n] !== l) continue
      const k = `${Math.floor(s.x[n] / BOX)},${Math.floor(s.y[n] / BOX)},${Math.floor(Math.abs(s.z[n] - mid) / BOX)}`
      let r = boxes.get(k)
      if (!r) boxes.set(k, r = { n: [0, 0], x: 0, y: 0, z: 0 })
      r.n[s.z[n] > mid ? 1 : 0]++; r.x += s.x[n]; r.y += s.y[n]; r.z += Math.abs(s.z[n] - mid)
    }
    let diff = 0, total = 0, worst: BoxImbalance | null = null
    for (const r of boxes.values()) {
      const t = r.n[0] + r.n[1]
      diff += Math.abs(r.n[0] - r.n[1]); total += t
      if (t >= BOX_MIN) { const im = Math.abs(r.n[0] - r.n[1]) / t; if (!worst || im > worst.imbalance) worst = { imbalance: +im.toFixed(2), at: [r.x / t, r.y / t, r.z / t].map((v) => +v.toFixed(1)) } }
    }
    if (total) layers[LAYER_NAME[l]] = { samples: total, imbalance: +(diff / total).toFixed(3), worstBox: worst }
  }
  return { mid, samples: s.n, p95Cells: +p95.toFixed(3), silhouetteMismatch: +silhouetteMismatch.toFixed(4), layers, _s: s }
}

export const gate: Gate<'bake', Symmetry> = {
  id: 'symmetry',
  defects: ['m4'],
  reads: 'bake',
  // Report-only: its fails on Pious, Adler and Furia (lamp imbalance, Furia paint p95) were not viewed at full size; promote when a crop confirms them.
  blocking: false,
  async run({ id, bakeDir }) {
    const bake = readBake(bakeDir, id)
    if (!bake) return { status: 'unmeasured', measure: null, limit: SYMMETRY_LIMITS, where: null, note: `no baked hero mesh for ${id} in ${bakeDir}` }
    const { _s: s, ...m } = measureSymmetry(bake.mesh)
    const faults: string[] = []
    if (m.p95Cells > SYMMETRY_LIMITS.maxP95Cells) faults.push(`paint and glass sit ${m.p95Cells} cells from their mirror at the 95th percentile (limit ${SYMMETRY_LIMITS.maxP95Cells})`)
    if (m.silhouetteMismatch > SYMMETRY_LIMITS.maxSilhouetteMismatch) faults.push(`side silhouettes differ over ${m.silhouetteMismatch} of their area (limit ${SYMMETRY_LIMITS.maxSilhouetteMismatch})`)
    const marks: NonNullable<PlotOptions['marks']> = []
    for (const [name, l] of Object.entries(m.layers)) if (MIRRORED_LAYERS.includes(name) && l.imbalance > SYMMETRY_LIMITS.maxLayerImbalance) {
      faults.push(`${name} area differs ${l.imbalance} between left and right (limit ${SYMMETRY_LIMITS.maxLayerImbalance}); worst ${l.worstBox ? `${l.worstBox.imbalance} at x ${l.worstBox.at[0]}, y ${l.worstBox.at[1]}` : 'n/a'}`)
      if (l.worstBox) marks.push({ a: l.worstBox.at[2], b: l.worstBox.at[1], r: BOX / 2 }, { a: -l.worstBox.at[2], b: l.worstBox.at[1], r: BOX / 2 })
    }
    const where = faults.length ? await plotSamples(await gateOutPath(`symmetry-${id}-front.png`), s, { view: 'x', mid: m.mid, marks }) : null
    return { status: faults.length ? 'fail' : 'pass', measure: m, limit: SYMMETRY_LIMITS, where, note: faults.join('; ') }
  },
}
