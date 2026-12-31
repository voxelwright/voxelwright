import { LIGHT_EXTRA, type LocalLightSink } from '../lights.ts'
import { palette } from '../march.ts'
import type { Born } from '../told.ts'
import type { Held } from './types.ts'

/** One local-space light cluster automatically extracted from a Born's LAMP (material 15) faces. */
interface PieceEmitter {
  lx: number; ly: number; lz: number
  nx: number; ny: number; nz: number
  directional: boolean
  r: number; g: number; b: number
  area: number
  vivid: boolean
}
let cachedPalette: Float32Array | null = null
const lampRgb = (ci: number): [number, number, number, boolean] => {
  if (ci === 0 || ci === 46) return [1.0, 0.78, 0.48, false]
  const pal = (cachedPalette ??= palette())
  const o = (ci & 255) * 4
  let r = pal[o], g = pal[o + 1], b = pal[o + 2]
  const avg = (r + g + b) / 3
  const sat = Math.max(r, g, b) - Math.min(r, g, b)
  // Boost chromatic LEDs/signals/signs gently just as march.ts does, keeping white/warm lamps natural.
  if (sat > 0.06) {
    r = Math.max(r + (r - avg) * 1.35, 0)
    g = Math.max(g + (g - avg) * 1.35, 0)
    b = Math.max(b + (b - avg) * 1.35, 0)
  }
  const peak = Math.max(r, g, b, 0.001)
  return [r / peak, g / peak, b / peak, sat > 0.08]
}
const bornEmitters = new WeakMap<Born, readonly PieceEmitter[]>()
const EMPTY_EMITTERS: readonly PieceEmitter[] = []
/** Scans a Born's exterior faces once and clusters any LAMP (material 15) faces into up to 4 local-light emitters. */
function emittersOf(born: Born): readonly PieceEmitter[] {
  const hit = bornEmitters.get(born)
  if (hit) return hit
  const faces = born.faces
  const total = faces.length >>> 1
  const clusters: { ci: number; sx: number; sy: number; sz: number; nx: number; ny: number; nz: number; area: number }[] = []
  const span = Math.max(born.size[0], born.size[1], born.size[2])
  const mergeR = Math.max(12, span * 0.24)
  const mergeR2 = mergeR * mergeR
  for (let i = 0; i < total; i++) {
    const b = faces[i * 2 + 1]
    const kind = b >>> 16
    if ((kind & 15) !== 15) continue
    const a = faces[i * 2]
    const sx = a & 1023, sy = (a >>> 10) & 1023, sz = (a >>> 20) & 1023
    const long = (b & 255) || 1
    const axis = (b >>> 8) & 3
    const side = (b >>> 10) & 1
    const sign = side * 2 - 1
    let fx = sx, fy = sy, fz = sz, nx = 0, ny = 0, nz = 0
    if (axis === 1) { fx += long * 0.5; fy += side; fz += 0.5; ny = sign }
    else if (axis === 2) { fx += long * 0.5; fy += 0.5; fz += side; nz = sign }
    else { fx += side; fy += 0.5; fz += long * 0.5; nx = sign }
    const ci = (kind >>> 8) & 255
    let merged = false
    for (let c = 0; c < clusters.length; c++) {
      const cl = clusters[c]
      if (cl.ci !== ci) continue
      const inv = 1 / cl.area
      const dx = fx - cl.sx * inv, dy = fy - cl.sy * inv, dz = fz - cl.sz * inv
      if (dx * dx + dy * dy + dz * dz <= mergeR2) {
        cl.sx += fx * long; cl.sy += fy * long; cl.sz += fz * long
        cl.nx += nx * long; cl.ny += ny * long; cl.nz += nz * long
        cl.area += long
        merged = true
        break
      }
    }
    if (!merged && clusters.length < 16) {
      clusters.push({ ci, sx: fx * long, sy: fy * long, sz: fz * long, nx: nx * long, ny: ny * long, nz: nz * long, area: long })
    }
  }
  if (!clusters.length) {
    bornEmitters.set(born, EMPTY_EMITTERS)
    return EMPTY_EMITTERS
  }
  if (clusters.length > 4) {
    clusters.sort((a, b) => b.area - a.area)
    clusters.length = 4
  }
  const out: PieceEmitter[] = []
  for (let i = 0; i < clusters.length; i++) {
    const cl = clusters[i]
    const inv = 1 / cl.area
    const nLen = Math.hypot(cl.nx, cl.ny, cl.nz)
    const dirCoherence = nLen * inv
    const directional = dirCoherence > 0.58
    const dnx = nLen > 1e-4 ? cl.nx / nLen : 0
    const dny = nLen > 1e-4 ? cl.ny / nLen : -1
    const dnz = nLen > 1e-4 ? cl.nz / nLen : 0
    const push = directional ? 1.2 : 0
    const [r, g, b, vivid] = lampRgb(cl.ci)
    out.push({
      lx: cl.sx * inv + dnx * push,
      ly: cl.sy * inv + dny * push,
      lz: cl.sz * inv + dnz * push,
      nx: dnx, ny: dny, nz: dnz,
      directional,
      r, g, b,
      area: cl.area,
      vivid,
    })
  }
  bornEmitters.set(born, out)
  return out
}

export function emitPieceLights(liveList: readonly Held[], sink: LocalLightSink): void {
  const n = liveList.length
  if (!n || sink.dark <= 0.02) return
  const darkScale = Math.min(1, sink.dark * 1.35)
  const isLow = sink.quality === 'low'
  const maxReach = sink.quality === 'high' ? 1050 : sink.quality === 'medium' ? 750 : 450
  const maxReach2 = maxReach * maxReach
  for (let pIdx = 0; pIdx < n; pIdx++) {
    const piece = liveList[pIdx]
    if (!piece.hasLamp || piece.unlit || !piece.cell || !piece.count || piece.ghost) continue
    // A body hidden behind its mesh throws no light of its own: the lamps one sees are the mesh's, and whoever draws it
    // lights them. A parked car's hidden cells lit the wet road white under a car whose lamps were off (#2504).
    if (piece.meshDrawn) continue
    // Vehicles with dynamic `piece.lamps` are emitted explicitly with full dual-lobe optics by street.ts / living.ts.
    if (piece.lamps && piece.lamps[3] !== 0) continue
    const dx0 = piece.pos[0] - sink.eyeX, dy0 = piece.pos[1] - sink.eyeY, dz0 = piece.pos[2] - sink.eyeZ
    if (dx0 * dx0 + dy0 * dy0 + dz0 * dz0 > maxReach2) continue
    const emitters = emittersOf(piece.born)
    if (!emitters.length) continue
    const [x, y, z, w] = piece.rot, b = piece.born, cell = piece.cell
    const m00 = 1 - 2 * (y * y + z * z), m10 = 2 * (x * y + z * w), m20 = 2 * (x * z - y * w)
    const m01 = 2 * (x * y - z * w), m11 = 1 - 2 * (x * x + z * z), m21 = 2 * (y * z + x * w)
    const m02 = 2 * (x * z + y * w), m12 = 2 * (y * z - x * w), m22 = 1 - 2 * (x * x + y * y)
    const cell2 = cell * cell
    const px0 = piece.pos[0], py0 = piece.pos[1], pz0 = piece.pos[2]
    const com0 = b.com[0], com1 = b.com[1], com2 = b.com[2]
    for (let i = 0; i < emitters.length; i++) {
      const e = emitters[i]
      const areaW = e.area * cell2
      // On Low preset, skip small accent beacons (e.g. spinning LiDAR domes) to preserve budget for headlights/street lamps.
      if (isLow && areaW < 12) continue
      const ox = (e.lx - com0) * cell, oy = (e.ly - com1) * cell, oz = (e.lz - com2) * cell
      const wx = px0 + m00 * ox + m01 * oy + m02 * oz
      const wy = py0 + m10 * ox + m11 * oy + m12 * oz
      const wz = pz0 + m20 * ox + m21 * oy + m22 * oz
      const rad = Math.sqrt(Math.max(areaW, 0.5))
      // Small warm decorative bulbs (plaza festoon string lights, pergola bulbs) emit gentle cozy pools
      // rather than stacking 10+ full-strength point lights that wash out entire courtyards at night.
      const isSmallDecorative = !e.vivid && areaW < 6
      const basePower = isSmallDecorative
        ? 0.42 + Math.min(0.68, areaW * 0.12)
        : Math.min(2.35, Math.max(1.45, 1.35 + Math.log2(1 + areaW) * 0.26))
      const power = basePower * darkScale
      const cr = e.r * power, cg = e.g * power, cb = e.b * power
      if (e.directional) {
        let dnx = m00 * e.nx + m01 * e.ny + m02 * e.nz
        let dny = m10 * e.nx + m11 * e.ny + m12 * e.nz
        let dnz = m20 * e.nx + m21 * e.ny + m22 * e.nz
        // Horizontally aimed directional lamps (traffic signals, rotating LiDAR apertures, signs) tilt gently downward so
        // their cone splashes naturally onto crosswalks, car hoods, and pedestrians below.
        const horiz = Math.abs(dny) < 0.35
        if (horiz) dny -= 0.22
        const range = Math.min(210, Math.max(78, (horiz && e.vivid ? 95 : 58) + rad * 24))
        const dHalf = range * 0.34
        const cosOuter = horiz ? (areaW < 3 ? 0.42 : 0.14) : -0.05
        const cosInner = horiz ? (areaW < 3 ? 0.88 : 0.72) : 0.58
        const prio = areaW >= 18 ? 60 : e.vivid ? 52 : 46
        sink.addSpot(wx, wy, wz, dnx, dny, dnz, cr, cg, cb, range, dHalf, cosOuter, cosInner, 0.25, 0.0, 1.05, prio, LIGHT_EXTRA)
      } else {
        // Omnidirectional emitters (spinning robotaxi LiDAR dome rings, active charging bay halos, glowing orbs/lanterns).
        const range = isSmallDecorative
          ? Math.min(72, Math.max(36, 32 + rad * 14))
          : Math.min(145, Math.max(68, 52 + rad * 18))
        const dHalf = range * (isSmallDecorative ? 0.28 : 0.33)
        const prio = e.vivid ? 54 : isSmallDecorative ? 32 : 48
        sink.addPoint(wx, wy, wz, cr, cg, cb, range, dHalf, isSmallDecorative ? 0.65 : 1.0, prio, LIGHT_EXTRA)
      }
    }
  }
}
