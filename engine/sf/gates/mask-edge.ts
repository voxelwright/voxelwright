// M3 / M1, sawtooth on the paint/trim mask (#584): the rocker's trim strip seen from each side, read from the baked
// per-pixel surface mask (`heroSurfaceMask`) through the shell's UVs. A clean sill or rocker border is a smooth curve;
// a torn strip or a sawtooth leaves teeth, small pieces of the border that a 0.75 cell opening and closing removes
// (`edge-roughness.ts`). Only the rocker band is read: between the axles, in the lowest 12 cells. The front lip's
// sawtooth (M3 on the front view) and the lower fascia's fang (M1) are not covered.
import { writeFileSync } from 'node:fs'
import { writePng } from '../detail.ts'
import { deviationPieces, maskDeviation } from './edge-roughness.ts'
import type { MaskDeviation } from './edge-roughness.ts'
import type { Bytes, HmsMesh, Mask } from '../shapes.ts'
import { readBake } from './hms-read.ts'
import { gateOutPath } from './shell.ts'
import { paintSideView, readSurfaceMask } from './paint-view.ts'
import type { CarSide, SideView, SurfaceMask } from './paint-view.ts'
import type { Gate } from './run.ts'

/** Raster pixels per cell, the smoothing radius (cells) and the smallest tooth (square cells). */
const PX = 8, SMOOTH = 0.75, MIN_TOOTH = 0.12
/** The rocker band: from this share of the car's length to that, and this many cells up from the shell's lowest point. */
const BAND = Object.freeze({ from: 0.32, to: 0.62, up: 12 })
/**
 * At most this many teeth per side in the band. Read off the baked cars' rocker crops (2026-12-06): the Steiner's torn
 * strip reads 3 and 4 (the open M3), the Polygon's triangular peaks 5 and 2, the Rove's spikes 3; the Patrol, Richter,
 * Pious and Adler read 0 and the Furia 0 and 1.
 */
export const MAX_TEETH = 2

/** The teeth of a rocker's border: how many, and where each is along and up. Cells. */
export interface RockerTeeth { teeth: number; at: number[][] }
/** One side's rocker as it was read. `known` is where the shell is drawn and `trim` where it is trim; `x0` to `x1` is the band. Cells. */
export interface RockerSide extends RockerTeeth { view: SideView; known: Mask; trim: Mask; m: MaskDeviation; x0: number; x1: number }

export function measureRocker(mesh: HmsMesh, mask: SurfaceMask): Record<CarSide, RockerSide> {
  // The loop fills in both sides.
  const sides = {} as Record<CarSide, RockerSide>
  for (const side of ['right', 'left'] as const) {
    const v = paintSideView(mesh, mask, { side, scale: PX })
    const known = Uint8Array.from(v.owner, (o, p) => (o >= 0 && v.A[p] > 128 ? 1 : 0)), trim = Uint8Array.from(v.R, (r) => (r > 128 ? 1 : 0))
    const m = maskDeviation(trim, known, v.W, v.H, Math.round(SMOOTH * PX))
    const L = v.W / PX, x0 = BAND.from * L, x1 = BAND.to * L
    const teeth = deviationPieces(m.dev, v.W, v.H, PX, { minCells: MIN_TOOTH }).filter((q) => q.x >= x0 && q.x <= x1 && q.y <= BAND.up)
    sides[side] = { teeth: teeth.length, at: teeth.map((q) => [+(q.x + v.min[0] / 1).toFixed(1), +(q.y + v.min[1]).toFixed(1)]), view: v, known, trim, m, x0, x1 }
  }
  return sides
}

async function overlay(file: string, sides: Record<CarSide, RockerSide>) {
  const pieces: { W: number; H: number; img: Bytes; name: string }[] = []
  for (const [name, s] of Object.entries(sides)) {
    const v = s.view, W = Math.round((s.x1 - s.x0) * PX), H = BAND.up * PX, img = new Uint8Array(W * H * 4)
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const p = y * v.W + x + Math.round(s.x0 * PX), o = ((H - 1 - y) * W + x) * 4
      if (!s.known[p]) { img.set([20, 20, 30, 255], o); continue }
      img.set(s.trim[p] ? [200, 40, 40, 255] : [60, 180, 80, 255], o)
      if (s.m.dev[p]) img.set([255, 230, 0, 255], o)
    }
    pieces.push({ W, H, img, name })
  }
  const W = Math.max(...pieces.map((p) => p.W)), H = pieces.reduce((n, p) => n + p.H + 4, 0), out = new Uint8Array(W * H * 4).fill(255)
  let y0 = 0
  for (const p of pieces) { for (let y = 0; y < p.H; y++) out.set(p.img.subarray(y * p.W * 4, (y + 1) * p.W * 4), (y0 + y) * W * 4); y0 += p.H + 4 }
  writeFileSync(file, writePng(W, H, out))
  return file
}

export const gate: Gate<'bake', Record<string, RockerTeeth>> = {
  id: 'mask-edge',
  defects: ['M3', 'M1'],
  reads: 'bake',
  // Blocking: the Steiner rocker is real, and the Rove and Polygon fail crops were viewed.
  blocking: true,
  async run({ id, bakeDir }) {
    const bake = readBake(bakeDir, id)
    if (!bake) return { status: 'unmeasured', measure: null, limit: MAX_TEETH, where: null, note: `no baked hero mesh for ${id} in ${bakeDir}` }
    const mask = readSurfaceMask(bakeDir, bake.record)
    if (!mask) return { status: 'unmeasured', measure: null, limit: MAX_TEETH, where: null, note: `${id} has no surface mask (heroSurfaceMask)` }
    const sides = measureRocker(bake.mesh, mask)
    const measure = Object.fromEntries(Object.entries(sides).map(([k, s]) => [k, { teeth: s.teeth, at: s.at }]))
    const worst = Math.max(sides.right.teeth, sides.left.teeth)
    if (worst <= MAX_TEETH) return { status: 'pass', measure, limit: MAX_TEETH, where: null, note: '' }
    return { status: 'fail', measure, limit: MAX_TEETH, where: await overlay(await gateOutPath(`mask-edge-${id}-rocker.png`), sides), note: `the rocker's paint/trim border has ${sides.right.teeth} teeth on the right and ${sides.left.teeth} on the left (limit ${MAX_TEETH} each)` }
  },
}
