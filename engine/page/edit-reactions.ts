// Pure edit reactions shared by the stock renderer and the paged world
// worker. No WebGPU or DOM dependencies cross into the worker.
import { DISPLAY_LAMP } from './storefront-layout.ts'
import { palette } from './palette.ts'
import type { Edit } from './edits.ts'

export interface PlacedLamp {
  x: number
  y: number
  z: number
  r: number
  g: number
  b: number
  range: number
}

export function lampTracker(placedLamps: PlacedLamp[]) {
  let worldPal: Float32Array | null = null

  const trackLampEdit = (edit: Edit): void => {
    const w = edit.words
    if (!w.length) return
    const op = w[0]
    if (op === 0 && w.length >= 6) {
      const cx = w[1], cy = w[2], cz = w[3], radius = w[4], kind = w[5]
      if (kind === 0) {
        // Blast / clear: remove any placed lamps destroyed inside the blast reach.
        const r = Math.ceil((radius * 44) / 16) + 2, r2 = r * r
        for (let i = placedLamps.length - 1; i >= 0; i--) {
          const l = placedLamps[i], dx = l.x - cx, dy = l.y - cy, dz = l.z - cz
          if (dx * dx + dy * dy + dz * dz <= r2) placedLamps.splice(i, 1)
        }
      } else if ((kind & 15) === 15) {
        const ci = (kind >>> 8) & 255
        let r = 1.0, g = 0.78, b = 0.48
        if (ci !== 0 && ci !== 46) {
          const pal = (worldPal ??= palette())
          const o = ci * 4, peak = Math.max(pal[o], pal[o + 1], pal[o + 2], 0.001)
          r = pal[o] / peak; g = pal[o + 1] / peak; b = pal[o + 2] / peak
        }
        const range = Math.min(220, Math.max(95, 75 + radius * 18))
        // Merge with an existing nearby placed lamp rather than duplicating on repeated clicks.
        for (let i = 0; i < placedLamps.length; i++) {
          const l = placedLamps[i], dx = l.x - cx, dy = l.y - cy, dz = l.z - cz
          if (dx * dx + dy * dy + dz * dz < 225) {
            l.x = cx; l.y = cy; l.z = cz; l.r = r; l.g = g; l.b = b; l.range = Math.max(l.range, range)
            return
          }
        }
        if (placedLamps.length >= 64) placedLamps.shift()
        placedLamps.push({ x: cx, y: cy, z: cz, r, g, b, range })
      }
    } else if ((op === 1 || op === 3 || op === 4) && w.length >= 7) {
      const count = w[1], scale = op === 4 ? 0.125 : op === 3 ? 0.25 : 1
      let sx = 0, sy = 0, sz = 0, area = 0, lastCi = 0
      for (let i = 0, o = 2; i < count && o + 4 < w.length; i++, o += 5) {
        const kind = w[o + 4]
        if ((kind & 15) !== 15 || kind === DISPLAY_LAMP) continue
        const len = Math.max(1, w[o + 1] - w[o])
        sx += (w[o] + w[o + 1]) * 0.5 * scale * len
        sy += w[o + 2] * scale * len
        sz += w[o + 3] * scale * len
        area += len
        lastCi = (kind >>> 8) & 255
      }
      if (area > 0) {
        const cx = sx / area, cy = sy / area, cz = sz / area
        let r = 1.0, g = 0.78, b = 0.48
        if (lastCi !== 0 && lastCi !== 46) {
          const pal = (worldPal ??= palette())
          const o = lastCi * 4, peak = Math.max(pal[o], pal[o + 1], pal[o + 2], 0.001)
          r = pal[o] / peak; g = pal[o + 1] / peak; b = pal[o + 2] / peak
        }
        if (placedLamps.length >= 64) placedLamps.shift()
        placedLamps.push({ x: cx, y: cy, z: cz, r, g, b, range: Math.min(200, Math.max(95, 75 + Math.sqrt(area) * scale * 16)) })
      }
    } else if (op === 5 && w.length >= 9 && placedLamps.length) {
      const count = w[1]
      for (let i = 0, o = 2; i < count && o + 6 < w.length; i++, o += 7) {
        if (w[o + 6] !== 0) continue
        const x0 = w[o], x1 = w[o + 1], y0 = w[o + 2], y1 = w[o + 3], z0 = w[o + 4], z1 = w[o + 5]
        for (let j = placedLamps.length - 1; j >= 0; j--) {
          const l = placedLamps[j]
          if (l.x >= x0 && l.x < x1 && l.y >= y0 && l.y < y1 && l.z >= z0 && l.z < z1) placedLamps.splice(j, 1)
        }
      }
    }
  }
  return trackLampEdit
}

/** Samples the struck cell kind at `at` (or nearby within `radius` if `at` is air) before an edit clears it. */
export function sampleStruckKind(
  worldKind: (x: number, y: number, z: number) => number,
  at: readonly [number, number, number],
  radius = 4,
): number {
  const cx = Math.round(at[0]), cy = Math.round(at[1]), cz = Math.round(at[2])
  const center = worldKind(cx, cy, cz)
  if (center) return center
  const reach = Math.max(1, Math.min(4, Math.round(radius)))
  for (let r = 1; r <= reach; r++) {
    for (const [dx, dy, dz] of [[0, -r, 0], [r, 0, 0], [-r, 0, 0], [0, 0, r], [0, 0, -r], [0, r, 0]] as const) {
      const k = worldKind(cx + dx, cy + dy, cz + dz)
      if (k) return k
    }
  }
  return 0
}

export function canopyHits(worldKind: (x: number, y: number, z: number) => number, at: readonly number[], radius: number) {
  let leafHits = 0
  const probeR = Math.max(12, Math.min(64, Math.round(radius * 2.2)))
  const bx = Math.round(at[0]), by = Math.round(at[1]), bz = Math.round(at[2])
  for (let dy = -6; dy <= probeR; dy += 8) {
    for (let dz = -probeR; dz <= probeR; dz += 12) {
      for (let dx = -probeR; dx <= probeR; dx += 12) {
        if ((worldKind(bx + dx, by + dy, bz + dz) & 15) === 13) leafHits++
      }
    }
  }
  return leafHits
}

export interface FarEdit {
  index: number
  box?: number[]
  /** A second slot that changed with it: two older boxes became one to make room. */
  also?: { index: number; box: number[] }
  tiles?: [number, number][]
}

/** What is narrower than this (cells) in two of its directions cannot be made out where the far model stands (from
 * 500 m, where a metre is a few pixels): a knocked shop sign, a fallen awning, one bullet's hole. */
const UNSEEN = 12
/** Small damage already done, for each list of exclusions: a wall shot away a hole at a time grows into one that shows. */
const crumbs = new WeakMap<number[][], number[][]>()
const CRUMBS = 512
const near = (a: readonly number[], b: readonly number[], by: number) => [0, 1, 2].every(i => a[i] - b[i + 3] <= by && b[i] - a[i + 3] <= by)
const grow = (a: number[], b: readonly number[]) => {
  for (let i = 0; i < 3; i++) { a[i] = Math.min(a[i], b[i]); a[i + 3] = Math.max(a[i + 3], b[i + 3]) }
  return a
}
const ground = (b: readonly number[]) => (b[3] - b[0]) * (b[5] - b[2])
const small = (b: readonly number[]) => [0, 1, 2].map(i => b[i + 3] - b[i]).sort((x, y) => x - y)[1] <= UNSEEN

/** A padded shader exclusion for what can be seen from far off. When all uniforms are occupied the two boxes that waste
 * the least ground become one. Only a box that would then reach further than a tile falls back to whole tiles, which the
 * coarse cells draw as plain boxes. Return only the change the renderer needs to apply. */
export function excludeFar(edits: number[][], limit: number, size: number, box: Edit['box']): FarEdit {
  const pad = 10, join = 200
  const padded = (b: readonly number[]) => [b[0] - pad, b[1] - pad, b[2] - pad, b[3] + pad, b[4] + pad, b[5] + pad]
  let whole: number[] = [...box]
  if (small(whole)) {
    let list = crumbs.get(edits)
    if (!list) crumbs.set(edits, list = [])
    // Damage beside damage is one hole. Two signs on one wall are not.
    for (let i = list.length - 1; i >= 0; i--) if (near(list[i], whole, 4)) { grow(whole, list[i]); list.splice(i, 1) }
    if (small(whole)) {
      if (list.length >= CRUMBS) list.shift()
      list.push(whole)
      return { index: -1 }
    }
  }
  const b = padded(whole)
  const i = edits.findIndex(e => near(e, b, join))
  if (i >= 0) return { index: i, box: grow(edits[i], b).slice() }
  if (edits.length < limit) return { index: edits.push(b) - 1, box: b.slice() }
  let best = size * size, pair: [number, number] | undefined
  const all = [...edits, b]
  for (let m = 0; m < all.length; m++) for (let n = m + 1; n < all.length; n++) {
    const one = grow([...all[m]], all[n]), more = ground(one) - ground(all[m]) - ground(all[n])
    if (more < best && Math.max(one[3] - one[0], one[5] - one[2]) <= size) { best = more; pair = [m, n] }
  }
  if (pair) {
    const [m, n] = pair
    grow(edits[m], all[n])
    if (n === edits.length) return { index: m, box: edits[m].slice() }
    edits[n] = b
    return { index: m, box: edits[m].slice(), also: { index: n, box: b.slice() } }
  }
  const tiles: [number, number][] = []
  for (let x = Math.floor(box[0] / size); x <= Math.floor((box[3] - 1) / size); x++) {
    for (let z = Math.floor(box[2] / size); z <= Math.floor((box[5] - 1) / size); z++) tiles.push([x, z])
  }
  return { index: -1, tiles }
}
