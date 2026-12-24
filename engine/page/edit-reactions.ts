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
  tiles?: [number, number][]
}

/** A padded shader exclusion, or the fallback tiles when all uniforms are
 * occupied. Return only the change the renderer needs to apply. */
export function excludeFar(edits: number[][], limit: number, size: number, box: Edit['box']): FarEdit {
  const pad = 10, join = 200
  const b = [box[0] - pad, box[1] - pad, box[2] - pad, box[3] + pad, box[4] + pad, box[5] + pad]
  const i = edits.findIndex(e => [0, 1, 2].every(a => e[a] - b[a + 3] <= join && b[a] - e[a + 3] <= join))
  if (i >= 0) {
    const near = edits[i]
    for (let a = 0; a < 3; a++) {
      near[a] = Math.min(near[a], b[a])
      near[a + 3] = Math.max(near[a + 3], b[a + 3])
    }
    return { index: i, box: near.slice() }
  }
  if (edits.length < limit) return { index: edits.push(b) - 1, box: b.slice() }
  const tiles: [number, number][] = []
  for (let x = Math.floor(box[0] / size); x <= Math.floor((box[3] - 1) / size); x++) {
    for (let z = Math.floor(box[2] / size); z <= Math.floor((box[5] - 1) / size); z++) tiles.push([x, z])
  }
  return { index: -1, tiles }
}
