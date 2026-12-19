// SF street furniture shared by the square and the other landmark cuts.
// Poses in map metres, stamped cells and solver contacts in decimetres.
import { boxes, type Edit } from '../../../../engine/page/edits.ts'
import { stampBoxes, looseTimber, looseScaffold } from '../../../../engine/page/racing/pursuit-breakers.ts'

const M = 10
// The mover issues one new LIVE object per physics report. A render frame
// alone can repeat the optimistic position from Living.place indefinitely.
// A car at rest goes to sleep about 1.3 s after it is put down, and then reports nothing more. A page that draws slowly
// while a district loads sees too few of those reports to count five. So one in place is enough for a car that the
// solver itself has let sleep there (`Living.asleep`). Silence alone is not: a solver that stopped is silent too.
// `at` is the solver's own position, never the drawn one.
export function pickupSettled(before: object | undefined, x: number, y: number, z: number) {
  let prior = before, settled = 0, received = false
  return (report: { feet: number } | undefined, at: readonly number[] | undefined, asleep = false) => {
    if (!report) return false
    // Placement tolerance in cells, 50 horizontally (5 m) and 18 vertically (1.8 m).
    const down = report.feet >= 2 && !!at && at.every(Number.isFinite) && at[1] > 0 &&
      Math.hypot(at[0] - x, at[2] - z) < 50 && Math.abs(at[1] - y) <= 18
    if (report === prior) return asleep && settled > 0 && down
    prior = report
    // One response can already be in flight before placement is posted.
    if (!received) { received = true; return false }
    settled = down ? settled + 1 : 0
    return settled >= 5
  }
}

const RUN = 12 // length in metres
const RISE = 12, HALF = 38 // rise and half-width in 10 cm cells

export interface StreetSite {
  land: { feet_at(x: number, z: number): number }
  ready(x: number, z: number): boolean
  lay(edit: Edit): number
  retained(seq: number): boolean
}

export interface Line { x: number; z: number; ax: number; az: number }

export function along(line: Line, s: number, t = 0) {
  return { x: line.x + s * line.ax - t * line.az, z: line.z + s * line.az + t * line.ax }
}

// One shallow row per change in height or colour. No fine voxel grid.
// Feet are read from the original ground, before any part of the jump is laid.
export function rampEdit(land: StreetSite['land'], start: Line): Edit {
  const { ax, az } = start
  const mid = along(start, RUN / 2)
  const x0 = Math.round(mid.x * M) - 82, z0 = Math.round(mid.z * M) - 82
  const y = land.feet_at(Math.round(start.x * M), Math.round(start.z * M))
  const out: number[] = []
  const concrete = 7, dark = concrete | (12 << 8), gold = concrete | (60 << 8), chalk = concrete | (2 << 8)
  for (let z = z0; z < z0 + 164; z++) {
    let last = -1
    for (let x = x0; x < x0 + 164; x++) {
      const u = x + 0.5 - start.x * M, v = z + 0.5 - start.z * M
      const s = u * ax + v * az, t = Math.abs(v * ax - u * az)
      if (s < 0 || s >= RUN * M || t >= HALF) continue
      const top = y + Math.ceil(RISE * s / (RUN * M))
      const arrow = s + 0.7 * t
      const colour = t >= HALF - 5 || s > RUN * M - 4 ? gold
        : t < 25 && arrow > 27 && arrow < 117 && arrow % 30 < 8 ? chalk : dark
      if (last >= 0 && out[last + 1] === x && out[last + 3] === top && out[last + 6] === colour) out[last + 1]++
      else {
        last = out.length
        out.push(x, x + 1, y - 4, top, z, z + 1, colour)
      }
    }
  }
  return boxes(Int32Array.from(out), [x0, y - 4, z0, x0 + 164, y + RISE, z0 + 164])
}

export const BOARD_WIDTH = 2.4 // metres
type Timber = 'fence' | 'barrier' | 'scaffold'

// Nine metre-wide sections across the cut. A barrier or scaffold collapses as one unit.
function section(line: Line, x: number, z: number) {
  const t = (z / M - line.z) * line.ax - (x / M - line.x) * line.az
  return 1 << Math.max(0, Math.min(8, Math.round(t) + 4))
}

export function timberEdit(land: StreetSite['land'], line: Line, type: Timber, gap = 0) {
  const { ax, az } = line, ox = Math.round(line.x * M), oz = Math.round(line.z * M)
  const base = land.feet_at(ox, oz)
  const blueprint = type === 'scaffold' ? looseScaffold() : looseTimber(type === 'fence' ? 9 : BOARD_WIDTH, type === 'barrier')
  const { data, box } = stampBoxes({ ax, az, fx: -az, fz: ax, ox, oz, blueprint }, base)
  let n = 0
  for (let i = 0; i < data.length; i += 7) {
    if (gap & section(line, data[i], data[i + 4])) continue
    if (n !== i) data.copyWithin(n, i, i + 7)
    n += 7
  }
  const solid = data.subarray(0, n)
  return { edit: boxes(solid, box), data: solid, base }
}

export function timber(site: StreetSite, line: Line, type: Timber) {
  let boards: ReturnType<typeof timberEdit> | null = null
  let seq = 0, applied = 0
  function remove(bits: number) {
    if (!boards || !(bits & ~applied)) return
    const { data, edit } = boards, cut: number[] = []
    for (let i = 0; i < data.length; i += 7) {
      if (section(line, data[i], data[i + 4]) & bits & ~applied) cut.push(...data.subarray(i, i + 6), 0)
    }
    if (cut.length) site.lay(boxes(Int32Array.from(cut), edit.box))
    applied |= bits
  }
  return {
    reset() { boards = null; seq = applied = 0 },
    prepare(gap = 0) {
      if ((!seq || !site.retained(seq)) && gap !== 511) {
        boards = timberEdit(site.land, line, type, gap)
        seq = site.lay(boards.edit)
        applied = gap
      } else remove(gap)
    },
    // Match the originating car AND a cell in a stamped board of that colour.
    // Passing over a gap made by traffic, a reset or a tile unload earns nothing.
    hit(driver: number, cuts: readonly Int32Array[]) {
      if (!boards || applied === 511 || !site.retained(seq)) return 0
      const { data, edit: { box: b } } = boards
      let hit = 0
      for (const batch of cuts) for (let j = 0; j < batch.length; j += 5) {
        if (batch[j] !== driver) continue
        const x = batch[j + 1], y = batch[j + 2], z = batch[j + 3]
        if (x < b[0] || y < b[1] || z < b[2] || x >= b[3] || y >= b[4] || z >= b[5]) continue
        for (let i = 0; i < data.length; i += 7) {
          if (data[i + 6] !== batch[j + 4] || x < data[i] || x >= data[i + 1] || y < data[i + 2] ||
            y >= data[i + 3] || z < data[i + 4] || z >= data[i + 5]) continue
          hit |= type === 'fence' ? section(line, data[i], data[i + 4]) : 511
          break
        }
      }
      hit &= ~applied
      if (hit) remove(hit)
      return hit
    },
  }
}
