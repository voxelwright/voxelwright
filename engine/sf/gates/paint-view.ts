// The baked paint's own paint/trim split seen from the side, for the mask gates (#584): the exterior's per-pixel
// surface mask (`heroSurfaceMask`, 2048 x 2048 over the shared charts; R trim 0 paint .. 255 trim, G shut-line
// darkness, B piano-black, A inside a chart) read through the shell's UVs onto an orthographic side view.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readPng } from '../detail.ts'
import { boundsOf, shellTriangles } from './shell.ts'
import type { BakedCarRecord, Bytes, Floats, HmsMesh, Mask, Vec3 } from '../shapes.ts'

/** A side of the car. The bake's z is larger on the right. */
export type CarSide = 'right' | 'left'
/** The surface mask's RGBA pixels: a square of `side` by `side`. */
export interface SurfaceMask { side: number; data: Bytes }
/** The shell seen from a side (`paintSideView`): each list has a value for every pixel. */
export interface SideView {
  W: number
  H: number
  /** Pixels a cell. */
  scale: number
  /** The shell's lowest corner, where the picture starts. Cells. */
  min: Vec3
  side: CarSide
  R: Bytes
  G: Bytes
  A: Bytes
  /** The triangle that is drawn there, -1 where there is none. */
  owner: Int32Array<ArrayBuffer>
  depth: Floats
}

/** The decoded surface mask of a bake record, or null when the bake has none. */
export function readSurfaceMask(bakeDir: string, record: Pick<BakedCarRecord, 'heroSurfaceMask'>): SurfaceMask | null {
  const d = record.heroSurfaceMask
  if (!d?.url || !existsSync(join(bakeDir, d.url))) return null
  const png = readPng(new Uint8Array(readFileSync(join(bakeDir, d.url))))
  return { side: png.width, data: png.data }
}

/**
 * The shell seen from one side as a z-buffered grid of `scale` pixels per cell: per pixel the mask's R, G and A, the
 * triangle that owns it, its part and layer. `side` 'right' looks from +z (towards -z), 'left' from -z; x runs along the
 * car and y is up, both as in the bake. Only surface triangles (paint layer 0 and trim layer 2) draw, as the mask covers them.
 */
export function paintSideView(mesh: HmsMesh, mask: SurfaceMask, { side = 'right', scale = 4, keep = shellTriangles(mesh) }: { side?: CarSide; scale?: number; keep?: Mask } = {}): SideView {
  const { min, max } = boundsOf(mesh, keep), mid = (min[2] + max[2]) / 2
  const sgn = side === 'right' ? 1 : -1
  const W = Math.ceil((max[0] - min[0]) * scale) + 3, H = Math.ceil((max[1] - min[1]) * scale) + 3
  const R = new Uint8Array(W * H), G = new Uint8Array(W * H), A = new Uint8Array(W * H)
  const owner = new Int32Array(W * H).fill(-1), depth = new Float32Array(W * H).fill(-Infinity)
  const P = mesh.positions, UV = mesh.uvs
  const sample = (u: number, v: number) => {
    const x = Math.min(mask.side - 1, Math.max(0, Math.round(u * mask.side - 0.5))), y = Math.min(mask.side - 1, Math.max(0, Math.round(v * mask.side - 0.5)))
    return (y * mask.side + x) * 4
  }
  for (let t = 0; t < mesh.triangles; t++) {
    if (!keep[t] || (mesh.triLayer[t] !== 0 && mesh.triLayer[t] !== 2)) continue
    const ids = [mesh.indices[t * 3], mesh.indices[t * 3 + 1], mesh.indices[t * 3 + 2]]
    if (ids.every((i) => (P[i * 3 + 2] - mid) * sgn < -1)) continue
    const px = ids.map((i) => (P[i * 3] - min[0]) * scale + 1), py = ids.map((i) => (P[i * 3 + 1] - min[1]) * scale + 1), pz = ids.map((i) => (P[i * 3 + 2] - mid) * sgn)
    const area = (px[1] - px[0]) * (py[2] - py[0]) - (py[1] - py[0]) * (px[2] - px[0])
    if (Math.abs(area) < 1e-9) continue
    const x0 = Math.max(0, Math.floor(Math.min(...px))), x1 = Math.min(W - 1, Math.ceil(Math.max(...px)))
    const y0 = Math.max(0, Math.floor(Math.min(...py))), y1 = Math.min(H - 1, Math.ceil(Math.max(...py)))
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const qx = x + 0.5, qy = y + 0.5
      const w0 = ((px[1] - qx) * (py[2] - qy) - (py[1] - qy) * (px[2] - qx)) / area
      const w1 = ((px[2] - qx) * (py[0] - qy) - (py[2] - qy) * (px[0] - qx)) / area
      const w2 = 1 - w0 - w1
      if (w0 < -1e-6 || w1 < -1e-6 || w2 < -1e-6) continue
      const z = pz[0] * w0 + pz[1] * w1 + pz[2] * w2, p = y * W + x
      if (z <= depth[p]) continue
      depth[p] = z; owner[p] = t
      const u = UV[ids[0] * 2] * w0 + UV[ids[1] * 2] * w1 + UV[ids[2] * 2] * w2, v = UV[ids[0] * 2 + 1] * w0 + UV[ids[1] * 2 + 1] * w1 + UV[ids[2] * 2 + 1] * w2
      const o = sample(u, v)
      R[p] = mask.data[o]; G[p] = mask.data[o + 1]; A[p] = mask.data[o + 3]
    }
  }
  return { W, H, scale, min, side, R, G, A, owner, depth }
}
