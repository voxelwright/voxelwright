// The body shell of a decoded baked car and points sampled over it, for the geometry gates (#584).
import { HERO_FLAG_DOUBLE_SIDED, MODULAR_PART_START } from '../../page/hero-limits.mjs'
import type { Bytes, Floats, HmsMesh, Mask, Vec3 } from '../shapes.ts'

/** Layer names by HMS1 layer byte. */
export const LAYER_NAME = ['paint', 'glass', 'trim', 'chrome', 'lamp', 'cabin', 'badge']

/**
 * A triangle is the car's outside shell unless it is double-sided (liners, rims, flanges), the cabin (layer 5) or a
 * bolt-on or modular part (ids 16 and up: mirrors, spoiler, antenna, exhaust tips, badges).
 * Gives 1 for each shell triangle.
 */
export function shellTriangles(mesh: Pick<HmsMesh, 'triangles' | 'indices' | 'flags' | 'triLayer' | 'triPart'>, { bolts = false }: { bolts?: boolean } = {}): Mask {
  const out = new Uint8Array(mesh.triangles)
  for (let t = 0; t < mesh.triangles; t++) {
    const a = mesh.indices[t * 3]
    if (mesh.flags[a] & HERO_FLAG_DOUBLE_SIDED) continue
    if (mesh.triLayer[t] === 5) continue
    if (!bolts && mesh.triPart[t] >= MODULAR_PART_START) continue
    out[t] = 1
  }
  return out
}

/** Which triangles to read, a value for each one. Null: all of them. */
export type KeepTriangles = ArrayLike<number> | null

/** The bounds `{ min, max }` of the vertices of the triangles `keep` selects. */
export function boundsOf(mesh: Pick<HmsMesh, 'triangles' | 'indices' | 'positions'>, keep: KeepTriangles): { min: Vec3; max: Vec3 } {
  const min: Vec3 = [Infinity, Infinity, Infinity], max: Vec3 = [-Infinity, -Infinity, -Infinity]
  for (let t = 0; t < mesh.triangles; t++) {
    if (keep && !keep[t]) continue
    for (let k = 0; k < 3; k++) {
      const v = mesh.indices[t * 3 + k]
      for (let a = 0; a < 3; a++) { const x = mesh.positions[v * 3 + a]; if (x < min[a]) min[a] = x; if (x > max[a]) max[a] = x }
    }
  }
  return { min, max }
}

/** Points on a car's surface, as `sampleSurface` gives them: one value of each list for each of `n` points. */
export interface SurfaceSamples { x: Floats; y: Floats; z: Floats; layer: Bytes; part: Bytes; /** The triangle it lies on. */ tri: Uint32Array<ArrayBuffer>; n: number }

/**
 * Points over the selected triangles at about `step` cells apart (barycentric lattice per triangle):
 * `{ x, y, z, layer, part, tri, n }` as parallel typed arrays.
 */
export function sampleSurface(mesh: Pick<HmsMesh, 'triangles' | 'indices' | 'positions' | 'triLayer' | 'triPart'>, keep: KeepTriangles, step = 0.5): SurfaceSamples {
  const xs: number[] = [], ys: number[] = [], zs: number[] = [], layers: number[] = [], parts: number[] = [], tris: number[] = []
  const P = mesh.positions
  for (let t = 0; t < mesh.triangles; t++) {
    if (keep && !keep[t]) continue
    const i = mesh.indices[t * 3] * 3, j = mesh.indices[t * 3 + 1] * 3, k = mesh.indices[t * 3 + 2] * 3
    const e1 = [P[j] - P[i], P[j + 1] - P[i + 1], P[j + 2] - P[i + 2]], e2 = [P[k] - P[i], P[k + 1] - P[i + 1], P[k + 2] - P[i + 2]]
    const cx = e1[1] * e2[2] - e1[2] * e2[1], cy = e1[2] * e2[0] - e1[0] * e2[2], cz = e1[0] * e2[1] - e1[1] * e2[0]
    const area = Math.hypot(cx, cy, cz) / 2
    const m = Math.max(1, Math.min(24, Math.round(Math.sqrt(area) / step * 1.4)))
    for (let a = 0; a <= m; a++) for (let b = 0; a + b <= m; b++) {
      // Interior-biased lattice so shared edges are not sampled twice.
      const u = (a + 1 / 3) / (m + 1), v = (b + 1 / 3) / (m + 1)
      xs.push(P[i] + e1[0] * u + e2[0] * v); ys.push(P[i + 1] + e1[1] * u + e2[1] * v); zs.push(P[i + 2] + e1[2] * u + e2[2] * v)
      layers.push(mesh.triLayer[t]); parts.push(mesh.triPart[t]); tris.push(t)
    }
  }
  return { x: Float32Array.from(xs), y: Float32Array.from(ys), z: Float32Array.from(zs), layer: Uint8Array.from(layers), part: Uint8Array.from(parts), tri: Uint32Array.from(tris), n: xs.length }
}

/** Finds the sample point nearest to a place. */
export interface PointGrid { near(x: number, y: number, z: number, r: number): number }

/** A uniform hash grid over sample points of one layer (null: of every layer): `near(x, y, z, r)` is the distance to the closest one within r, or Infinity. */
export function pointGrid(samples: Pick<SurfaceSamples, 'x' | 'y' | 'z' | 'layer' | 'n'>, layerOf: number | null, cell = 1): PointGrid {
  const cells = new Map<number, number[]>(), key = (i: number, j: number, k: number) => (i * 73856093) ^ (j * 19349663) ^ (k * 83492791)
  for (let n = 0; n < samples.n; n++) {
    if (layerOf !== null && samples.layer[n] !== layerOf) continue
    const kk = key(Math.floor(samples.x[n] / cell), Math.floor(samples.y[n] / cell), Math.floor(samples.z[n] / cell))
    let list = cells.get(kk)
    if (!list) cells.set(kk, list = [])
    list.push(n)
  }
  return {
    near(x: number, y: number, z: number, r: number) {
      let best = Infinity
      const i0 = Math.floor((x - r) / cell), i1 = Math.floor((x + r) / cell), j0 = Math.floor((y - r) / cell), j1 = Math.floor((y + r) / cell), k0 = Math.floor((z - r) / cell), k1 = Math.floor((z + r) / cell)
      for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) for (let k = k0; k <= k1; k++) {
        const list = cells.get(key(i, j, k))
        if (!list) continue
        for (const n of list) { const d = Math.hypot(samples.x[n] - x, samples.y[n] - y, samples.z[n] - z); if (d < best) best = d }
      }
      return best <= r ? best : Infinity
    },
  }
}

/** Where a failing gate writes its crop or overlay: `$VW_GATES_OUT`, else the temp folder's `vw-gates`. */
export async function gateOutPath(name: string): Promise<string> {
  const { mkdirSync } = await import('node:fs'), { tmpdir } = await import('node:os'), { join } = await import('node:path')
  const dir = process.env.VW_GATES_OUT ?? join(tmpdir(), 'vw-gates')
  mkdirSync(dir, { recursive: true })
  return join(dir, name)
}

export interface PlotOptions {
  /** The axis one looks along: 'x' from the front, 'z' from the side. */
  view?: 'x' | 'z'
  /** Boxes to draw: their middle on the two plotted axes, and half their side. */
  marks?: { a: number; b: number; r: number }[]
  /** Where the car's middle is across, for a view from the front. */
  mid?: number
  /** Pixels a cell. */
  scale?: number
  /** Points to draw in red, a value for each sample. */
  keep?: ArrayLike<number> | null
}

/**
 * A PNG of sample points seen along one axis ('x' front, 'z' side) with boxes round `marks` (`{ a, b, r }`: centre on
 * the two plotted axes and half-size, in cells): the picture a failing geometry gate hands back.
 */
export async function plotSamples(file: string, samples: Pick<SurfaceSamples, 'x' | 'y' | 'z' | 'layer' | 'n'>, { view = 'x', marks = [], mid = 0, scale = 5, keep = null }: PlotOptions = {}): Promise<string> {
  const { writePng } = await import('../detail.ts'), { writeFileSync } = await import('node:fs')
  const axes = view === 'x' ? (n: number) => [samples.z[n] - mid, samples.y[n]] : (n: number) => [samples.x[n], samples.y[n]]
  let a0 = Infinity, a1 = -Infinity, b1 = -Infinity
  for (let n = 0; n < samples.n; n++) { const [a, b] = axes(n); if (a < a0) a0 = a; if (a > a1) a1 = a; if (b > b1) b1 = b }
  const W = Math.ceil((a1 - a0) * scale) + 20, H = Math.ceil(b1 * scale) + 20, img = new Uint8Array(W * H * 4).fill(28)
  for (let i = 3; i < img.length; i += 4) img[i] = 255
  const px = (a: number, b: number) => [Math.round((a - a0) * scale) + 10, H - 10 - Math.round(b * scale)]
  const COLOURS = [[205, 205, 215], [90, 160, 255], [110, 110, 120], [255, 225, 60], [255, 90, 90], [90, 90, 90], [200, 120, 255]]
  for (let n = 0; n < samples.n; n++) {
    const [a, b] = axes(n), [x, y] = px(a, b)
    if (x < 0 || y < 0 || x >= W || y >= H) continue
    img.set([...(keep && keep[n] ? [255, 60, 60] : COLOURS[samples.layer[n]] ?? [255, 255, 255]), 255], (y * W + x) * 4)
  }
  for (const m of marks) {
    const [x0, y0] = px(m.a - m.r, m.b + m.r), [x1, y1] = px(m.a + m.r, m.b - m.r)
    for (let x = Math.max(0, x0); x <= Math.min(W - 1, x1); x++) for (const y of [y0, y1]) if (y >= 0 && y < H) img.set([60, 255, 100, 255], (y * W + x) * 4)
    for (let y = Math.max(0, y0); y <= Math.min(H - 1, y1); y++) for (const x of [x0, x1]) if (x >= 0 && x < W) img.set([60, 255, 100, 255], (y * W + x) * 4)
  }
  writeFileSync(file, writePng(W, H, img))
  return file
}
