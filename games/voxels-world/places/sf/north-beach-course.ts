// Union Street to Columbus Avenue. Metres on the city map. The two lines
// meet on Columbus, so the driver can always bypass the jump on the streets.
import { boxes, type Edit } from '../../../../engine/page/edits.ts'
import { stampBoxes, looseTimber } from '../../../../engine/page/racing/pursuit-breakers.ts'
import type { DeliveryLand } from './delivery.ts'

export const PIZZA = { x: 52160.9, z: 66151.6 }
export const START = { x: 52150, z: 66136.6, yaw: Math.atan2(-1, -0.163) }
export const FINISH = { x: 51764.2, z: 66026.2, address: 'Columbus Ave · North Beach', roadNx: 0.65, roadNz: -0.76, seed: 1455 }
export const TURN = { x: 52015, z: 66161 }
const dx = -167, dz = -79, len = Math.hypot(dx, dz)
const ax = dx / len, az = dz / len
const M = 10
// The mover issues one new LIVE object per physics report. A render frame
// alone can repeat the optimistic position from Living.place indefinitely.
export function pickupSettled(before: object | undefined, x: number, y: number, z: number) {
  let prior = before, settled = 0, received = false
  return (report: object | undefined, at: readonly number[] | undefined) => {
    if (!report || report === prior) return false
    prior = report
    // One response can already be in flight before placement is posted.
    if (!received) { received = true; return false }
    // Placement tolerance in cells, 50 horizontally (5 m) and 18 vertically (1.8 m).
    if (!at || at[1] <= 0 || Math.hypot(at[0] - x, at[2] - z) >= 50 || Math.abs(at[1] - y) > 18) settled = 0
    else settled++
    return settled >= 5
  }
}

export const FENCE = 31
export const RAMP = 62
const RUN = 12 // length in metres
const RISE = 12, HALF = 38 // rise and half-width in 10 cm cells
export function acrossSquare(along: number, right = 0) {
  return { x: TURN.x + ax * along - az * right, z: TURN.z + az * along + ax * right }
}

export function inSquare(x: number, z: number) {
  const u = x - TURN.x, v = z - TURN.z
  return { along: u * ax + v * az, right: v * ax - u * az }
}

export const JUMP = 'Washington Square'
export const DRIFT = 'Union St'
export const JUMP_POINT = acrossSquare(RAMP + RUN)
export const EXIT = { x: 51844, z: 66085 }
export const NICO = acrossSquare(21, -6.4)
export const PALMS = acrossSquare(145, 2.3)
export const GATE = acrossSquare(170, 4.5)

export function landmark(x: number, z: number) {
  if (x < 51845 || x > 52020 || z < 66070 || z > 66195) return ''
  const p = inSquare(x, z)
  return p.along >= 22 && p.along < 177 && Math.abs(p.right) < 26 ? JUMP : ''
}

interface Site {
  land: DeliveryLand
  ready(x: number, z: number): boolean
  lay(edit: Edit): number
  retained(seq: number): boolean
}

// One shallow row per change in height or colour. No fine voxel grid.
// Feet are read from the original ground, before any part of the jump is laid.
export function jumpEdit(land: DeliveryLand): Edit {
  const mid = acrossSquare(RAMP + RUN / 2)
  const x0 = Math.round(mid.x * M) - 82, z0 = Math.round(mid.z * M) - 82
  const start = acrossSquare(RAMP)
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

// Nine one-metre sections, from the south end to the north. Keep the
// broken section in saved progress so a return visit still has both ends.
const section = (x: number, z: number) => 1 << Math.max(0, Math.min(8, Math.round(inSquare(x / M, z / M).right) + 4))

export function fenceEdit(land: DeliveryLand, gap = 0) {
  const p = acrossSquare(FENCE)
  const ox = Math.round(p.x * M), oz = Math.round(p.z * M)
  const base = land.feet_at(ox, oz)
  const { data, box } = stampBoxes({ ax, az, fx: -az, fz: ax, ox, oz, blueprint: looseTimber(9) }, base)
  let n = 0
  for (let i = 0; i < data.length; i += 7) {
    if (gap & section(data[i], data[i + 4])) continue
    if (n !== i) data.copyWithin(n, i, i + 7)
    n += 7
  }
  const solid = data.subarray(0, n)
  return { edit: boxes(solid, box), data: solid, base }
}

/** Observe the actual striped boards. A drive around an end, a leap over
 * the top, an unloaded tile or a nearby collision cannot open the cut. */
export function createSquare(site: Site, gap: () => number, discover: (cut: number) => void) {
  let boards: ReturnType<typeof fenceEdit> | null = null
  let ramp = 0, fence = 0, applied = 0
  const middle = acrossSquare(51)
  function prepare() {
    if (!site.ready(middle.x, middle.z)) return false
    if (!ramp || !site.retained(ramp)) ramp = site.lay(jumpEdit(site.land))
    const opened = gap()
    if (!fence || !site.retained(fence)) {
      if (opened === 511) { boards = null; return true }
      boards = fenceEdit(site.land, opened)
      if (boards.data.length) fence = site.lay(boards.edit)
      applied = opened
    } else if (boards && (opened & ~applied)) {
      // Another tab can open the shortcut after this fence was stamped.
      // Erase only the original timber boxes in the newly opened sections.
      const { data, edit } = boards, cut: number[] = []
      for (let i = 0; i < data.length; i += 7) {
        if (section(data[i], data[i + 4]) & opened & ~applied) cut.push(...data.subarray(i, i + 6), 0)
      }
      if (cut.length) site.lay(boxes(Int32Array.from(cut), edit.box))
      applied = opened
    }
    return true
  }
  return {
    prepare,
    reset() { ramp = fence = 0; boards = null },
    check(x: number, z: number) {
      if (Math.abs(x - middle.x) > 240 || Math.abs(z - middle.z) > 240) return
      if (!prepare() || !boards || gap() === 511) return
      const p = inSquare(x, z)
      if (p.along < FENCE + 1 || p.along > FENCE + 25 || Math.abs(p.right) > 4.8) return
      const { data, base } = boards
      let missing = 0, broken = 0
      for (let i = 0; i < data.length; i += 7) {
        if (data[i + 2] <= base || (data[i + 6] & 15) === 10) continue
        const bit = section(data[i], data[i + 4])
        if (gap() & bit) continue
        if (!(site.land.world_kind(data[i], data[i + 2], data[i + 4]) & 15)) { missing++; broken |= bit }
      }
      if (missing < 7) return
      discover(gap() | broken)
    },
  }
}
