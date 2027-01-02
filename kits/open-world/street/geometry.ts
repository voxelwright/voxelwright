// Pure geometry, OBB collision, road-lane, driving-side, race-line, streaming-budget,
// and macro-routing helpers extracted from the street.ts monolith (#1497 Unit 2).
import { drivingSideSign, type DrivingSide } from '../../../engine/runtime/place-manifest.ts'
import { fitCabin } from '../../../engine/page/living.ts'
import { unrun } from '../../../engine/page/runs.ts'
import { chance } from '../../../engine/page/residents.ts'
import {
  macroEdgeOfRoad,
  macroHandoff,
  onlyPolice,
  policeLiveryName,
  type DetourCache,
  type DetourGraph,
  type TrafficRoad,
} from '../../../engine/page/traffic-ai.ts'
import type { JunctionRouter, MacroArchetype } from '../../../engine/page/junction-graph.ts'
import { createRival, REPLAN_COOLDOWN_MS, RIVAL_REPLANNED, RIVAL_STRANDED, updateRival } from '../../../engine/page/race-ai.ts'
import {
  CABLE_EVERY,
  CYCLE,
  DRAWN,
  FOOT_PARKED_CAP,
  FOOT_PARKED_EVICT_MARGIN,
  FOOT_PARKED_EVICT_MIN_DIST,
  FOOT_PARKED_WAKE_RADIUS,
  FOOT_PARKED_WAKE_Y,
  GRID_END,
  GRID_HALF_L,
  GRID_HALF_W,
  SLOT_HALF_L,
  SLOT_HALF_W,
  GRID_ROW,
  LANE_CELLS,
  RACE_WRECK_CLEAR,
  RACE_WRECK_REST,
  TRAM_TRACK_HALF,
  mix,
  type Car,
  type GridSlot,
  type LaneRoad,
  type MacroCar,
  type ParkSlotRoad,
  type RaceLine,
  type Ring,
  type StreetMacroStats,
  type StreetStreamBudget,
  type TrafficDriverCabin,
  type TrafficDriverModel,
} from './types.ts'

export { onlyPolice, policeLiveryName }

/**
 * Picks a civilian paint index for `park()` and non-emergency traffic `spawn()`.
 * Models with a police livery ALWAYS choose one of their non-livery civilian variants instead.
 */
export function pickCivilianPaint(
  m: { id: string; variants: readonly { name: string }[]; heroLivery?: { variant?: string } },
  defaultRoll: () => number,
  variantRoll: () => number,
): number {
  const livery = policeLiveryName(m)
  if (livery) {
    const civilian: number[] = []
    for (let i = 0; i < m.variants.length; i++) if (m.variants[i].name !== livery) civilian.push(i)
    if (civilian.length > 0) return civilian[Math.min(civilian.length - 1, Math.floor(variantRoll() * civilian.length))]
  }
  return !m.variants.length || defaultRoll() < 0.3 ? -1 : Math.floor(variantRoll() * m.variants.length)
}

const DRIVER_FRONTS = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]] as const

/** Deterministic non-zero 32-bit driver seed for a street vehicle id (`#1278`). */
export function trafficDriverSeed(carId: number): number {
  return (mix(carId, 0x44525652) >>> 0) || 1
}

/**
 * Computes a vehicle model's local driver-seat coordinates (10 cm body cells from `[0, 0, 0]`),
 * vehicle-local character yaw, and interior cabin dimensions for `inCar` seating.
 * Returns `null` for autonomous driverless robotaxis and rail/cable vehicles.
 */
export function trafficDriverCabin(m: TrafficDriverModel): TrafficDriverCabin | null {
  if (m.kind === 'robotaxi' || m.kind === 'cable' || m.kind === 'tram') return null
  const front = m.motor?.front ?? m.front ?? 0
  const f = DRIVER_FRONTS[front] ?? DRIVER_FRONTS[0]
  const r = [-f[2], 0, f[0]]
  const [sx, sy, sz] = m.size
  const long = m.long ?? (front < 2 ? sx : sz)
  const wide = m.wide ?? (front < 2 ? sz : sx)

  let seats = m.seats
  let eye = m.eye
  if (!seats?.length) {
    if (m.kind === 'bus' || m.kind === 'trolley') {
      const alongDist = Math.max(0, long * 0.5 - 10.5)
      const leftOff = Math.min(wide * 0.25, 6.5)
      const px = sx * 0.5 + f[0] * alongDist - r[0] * leftOff
      const pz = sz * 0.5 + f[2] * alongDist - r[2] * leftOff
      seats = [[px, 4.65, pz]]
      eye = eye ?? [px - f[0] * 0.5, 14.5, pz - f[2] * 0.5]
    } else {
      const alongDist = long * 0.04
      const leftOff = Math.min(wide * 0.2, 3.8)
      const px = sx * 0.5 + f[0] * alongDist - r[0] * leftOff
      const pz = sz * 0.5 + f[2] * alongDist - r[2] * leftOff
      const seatY = Math.max(1.5, sy * 0.2)
      seats = [[px, seatY, pz]]
      eye = eye ?? [px - f[0] * 0.5, Math.max(seatY + 6.5, sy * 0.72), pz - f[2] * 0.5]
    }
  }

  let ext: NonNullable<TrafficDriverModel['looks']>[number] | undefined
  if (m.looks?.length) {
    for (let i = 0; i < m.looks.length; i++) {
      const l = m.looks[i]
      if (Math.abs(l.low[0]) >= 0.5 || Math.abs(l.low[2]) >= 0.5) continue
      if (Math.abs(l.size[0] / l.per - sx) >= 2.5 || Math.abs(l.size[2] / l.per - sz) >= 2.5) continue
      if (!ext || l.per > ext.per) ext = l
    }
  }

  const parts: { kinds: Uint16Array; size: readonly number[]; per: number; low: readonly number[] }[] = []
  try {
    if (ext?.runs) {
      const n = ext.size[0] * ext.size[1] * ext.size[2]
      parts.push({ kinds: unrun(ext.runs, n, ext.palette), size: ext.size, per: ext.per, low: ext.low })
    } else if (m.body?.runs) {
      const n = sx * sy * sz
      parts.push({ kinds: unrun(m.body.runs, n, m.body.palette), size: m.size, per: 1, low: [0, 0, 0] })
    }
  } catch {
    parts.length = 0
  }

  const cab = fitCabin(m.size, front, seats, eye, parts)
  return {
    seat: cab.seat,
    localYaw: Math.atan2(f[0], -f[2]),
    cabinHeight: +Math.max(8, cab.ceilY - cab.floorY).toFixed(2),
    cabinHalfW: cab.halfW,
    cabinFloorOffset: +(cab.floorY - cab.seat[1]).toFixed(2),
    enclosed: cab.enclosed,
  }
}

/** 2D SAT minimum separation gap between two oriented boxes (negative = overlapping penetration depth, cells). */
export function boxGap(
  ax: number, az: number, afx: number, afz: number, ahl: number, ahw: number,
  bx: number, bz: number, bfx: number, bfz: number, bhl: number, bhw: number,
): number {
  const arx = -afz, arz = afx, brx = -bfz, brz = bfx, dx = bx - ax, dz = bz - az
  let gap = -Infinity
  const axis = (ux: number, uz: number) => {
    const d = Math.abs(dx * ux + dz * uz)
    const pA = Math.abs(afx * ux + afz * uz) * ahl + Math.abs(arx * ux + arz * uz) * ahw
    const pB = Math.abs(bfx * ux + bfz * uz) * bhl + Math.abs(brx * ux + brz * uz) * bhw
    const g = d - (pA + pB)
    if (g > gap) gap = g
  }
  axis(afx, afz); axis(arx, arz); axis(bfx, bfz); axis(brx, brz)
  return gap
}

/**
 * Forward swept-corridor OBB check: returns the nearest distance along `(hx, hz)` from `(x, z)` where an oriented
 * obstacle enters the corridor of half-width `half`, or `Infinity` if clear.
 */
export function sweptPathNear(
  x: number, z: number, hx: number, hz: number, half: number,
  ob: { x: number; z: number; long: number; wide: number; hx: number; hz: number },
): number {
  const dx = ob.x - x, dz = ob.z - z
  const a0 = dx * hx + dz * hz, l0 = dz * hx - dx * hz
  const ca = ob.hx * hx + ob.hz * hz, sa = ob.hz * hx - ob.hx * hz
  let near = Infinity
  for (let k = 0; k < 4; k++) {
    const s0 = k === 0 || k === 3 ? 1 : -1, t0 = k < 2 ? 1 : -1, s1 = k === 3 || k === 2 ? 1 : -1, t1 = k === 0 || k === 3 ? 1 : -1
    const pa = a0 + s0 * ob.long * ca - t0 * ob.wide * sa, pl = l0 + s0 * ob.long * sa + t0 * ob.wide * ca
    const qa = a0 + s1 * ob.long * ca - t1 * ob.wide * sa, ql = l0 + s1 * ob.long * sa + t1 * ob.wide * ca
    let from = 0, to = 1
    if (Math.abs(ql - pl) < 1e-9) { if (Math.abs(pl) > half) continue } else {
      const u = (-half - pl) / (ql - pl), v = (half - pl) / (ql - pl)
      from = Math.max(0, Math.min(u, v)); to = Math.min(1, Math.max(u, v))
      if (from > to) continue
    }
    near = Math.min(near, pa + (qa - pa) * from, pa + (qa - pa) * to)
  }
  return near
}

/** Whether two boxes whose middles lie (`dx`, `dz`) apart cannot touch whichever way they are turned, by the sum of their half sides:
 * most pairs in a street, and then nobody has to ask how far apart they are. */
export function boxesApart(dx: number, dz: number, halves: number): boolean {
  return dx * dx + dz * dz > (halves + 1) * (halves + 1)
}

/**
 * Returns `true` when stepping a vehicle from `prev` to `next` creates or deepens an oriented-box overlap
 * (`boxGap < -0.5` cells) with another vehicle `other` (#155).
 */
export function stepDeepensOverlap(
  prev: { x: number; z: number; heading: number; halfL: number; halfW: number },
  next: { x: number; z: number; heading: number; halfL: number; halfW: number },
  other: { x: number; z: number; heading: number; halfL: number; halfW: number },
): boolean {
  const dx = next.x - other.x, dz = next.z - other.z
  if (Math.abs(dx) > 220 || Math.abs(dz) > 220 || boxesApart(dx, dz, next.halfL + next.halfW + other.halfL + other.halfW)) return false
  const gapNext = boxGap(
    next.x, next.z, Math.cos(next.heading), Math.sin(next.heading), next.halfL, next.halfW,
    other.x, other.z, Math.cos(other.heading), Math.sin(other.heading), other.halfL, other.halfW,
  )
  if (gapNext >= -0.5) return false
  const gapPrev = boxGap(
    prev.x, prev.z, Math.cos(prev.heading), Math.sin(prev.heading), prev.halfL, prev.halfW,
    other.x, other.z, Math.cos(other.heading), Math.sin(other.heading), other.halfL, other.halfW,
  )
  // The least step in counts: an allowance a frame lets a car that starts and is stopped, frame after frame, creep through.
  return gapNext < gapPrev - 1e-4
}

/** From this fast on (cells/s) somebody who comes across is reckoned with ahead, over this many seconds, with this much room to either
 * side (cells). A car that starts over a crossing gathers speed up to `CROSS_PACE`. `TURN_WIDE`: how wide the street is that one turns
 * across, at `TURN_PACE`. */
const CROSS_FAST = 60, CROSS_LOOK = 4, CROSS_ROOM = 8, CROSS_PACE = 70, TURN_WIDE = 60, TURN_PACE = 40
/**
 * Bumper-to-obstacle following/crossing gap (cells) for a traffic vehicle relative to one obstacle,
 * or `Infinity` when clear.
 */
export function trafficObstacleGap(
  c: { x: number; y?: number; z: number; hx: number; hz: number; halfL: number; halfW: number; v: number; id: number; offLane?: boolean },
  ob: { x: number; y?: number; z: number; hx: number; hz: number; long: number; wide: number; v: number; id?: number; alive?: boolean; offLane?: boolean },
): number {
  if (c.y !== undefined && ob.y !== undefined && Math.abs(c.y - ob.y) > 25) return Infinity
  const dx = ob.x - c.x, dz = ob.z - c.z
  if (Math.abs(dx) > 450 || Math.abs(dz) > 450) return Infinity
  if (ob.long > 40) {
    const near = sweptPathNear(c.x, c.z, c.hx, c.hz, c.halfW + 1, ob)
    return near > 0 && near <= 400 ? near - c.halfL : Infinity
  }
  const dot = ob.hx * c.hx + ob.hz * c.hz
  if (ob.long > 3 && dot < -0.82 && !ob.alive && !ob.offLane && !c.offLane && ob.v >= 2) return Infinity
  if (ob.long > 3 && dot < -0.25) {
    const near = sweptPathNear(c.x, c.z, c.hx, c.hz, c.halfW + 1, ob)
    if (near <= 0 || near > 300) return Infinity
    if (dot >= -0.82 && ob.id !== undefined && c.v < 2 && ob.v < 2 && c.id < ob.id && near > c.halfL - 4) return Infinity
    return near - c.halfL
  }
  const ahead = dx * c.hx + dz * c.hz, across = Math.abs(dx * c.hz - dz * c.hx)
  const ext = Math.abs(ob.hx * c.hz - ob.hz * c.hx) * ob.long + Math.abs(dot) * ob.wide
  if (ahead <= 0 || ahead > 400 || across > c.halfW + ext * 0.9 + 2) return Infinity
  const g = ahead - c.halfL - (Math.abs(dot) * ob.long + Math.abs(ob.hx * c.hz - ob.hz * c.hx) * ob.wide)
  if (Math.abs(dot) < 0.35 && ob.id !== undefined && c.v < 2 && ob.v < 2 && c.id < ob.id && g > -2) return Infinity
  return g
}

/** Seconds a car takes over `far` cells from `v` on, when it gathers speed up to `pace`. */
function timeOver(far: number, v: number, gather: number, pace = CROSS_PACE): number {
  const top = Math.max(v, pace), upTo = (top - v) / gather, driven = ((top + v) / 2) * upTo
  return far <= driven ? (Math.sqrt(v * v + 2 * gather * far) - v) / gather : upTo + (far - driven) / top
}

/** Whether `ob` comes down the street so fast that a car which turns across it, `left` cells before the middle of the crossing, would
 * still be in its lane. */
export function comesAgainst(
  c: { x: number; y?: number; z: number; hx: number; hz: number; halfL: number; v: number },
  ob: { x: number; y?: number; z: number; hx: number; hz: number; long: number; v: number },
  left: number, gather: number,
): boolean {
  if (ob.v < CROSS_FAST || (c.y !== undefined && ob.y !== undefined && Math.abs(c.y - ob.y) > 25)) return false
  if (c.hx * ob.hx + c.hz * ob.hz > -0.8) return false
  const dx = ob.x - c.x, dz = ob.z - c.z, off = dx * c.hx + dz * c.hz - left
  if (Math.abs(dx * c.hz - dz * c.hx) > TURN_WIDE || off + ob.long < -TURN_WIDE) return false
  const comes = (off - ob.long - TURN_WIDE / 2) / ob.v
  return comes < CROSS_LOOK && comes < timeOver(left + TURN_WIDE / 2 + c.halfL, c.v, gather, TURN_PACE) + 0.5
}

/**
 * How far a car that comes to another's way has to stop short of it (cells from its bumper), or `Infinity` where it may go: `ob` comes
 * fast across, and both would be there at once. Nobody waits for one who is `CROSS_LOOK` s off or more, who will be past by then, whom
 * it will be past itself, or for whom it could only stop in the way.
 */
export function crossingGap(
  c: { x: number; y?: number; z: number; hx: number; hz: number; halfL: number; halfW: number; v: number },
  ob: { x: number; y?: number; z: number; hx: number; hz: number; long: number; wide: number; v: number },
  brake: number, gather: number,
): number {
  if (ob.v < CROSS_FAST || (c.y !== undefined && ob.y !== undefined && Math.abs(c.y - ob.y) > 25)) return Infinity
  const dot = c.hx * ob.hx + c.hz * ob.hz, sin = c.hx * ob.hz - c.hz * ob.hx
  if (dot > 0.75 || dot < -0.5) return Infinity
  // Where the two ways cross: `mine` cells before the car, `theirs` before the other.
  const dx = ob.x - c.x, dz = ob.z - c.z, mine = (dx * ob.hz - dz * ob.hx) / sin, theirs = (dx * c.hz - dz * c.hx) / sin
  const across = Math.abs(sin), lean = Math.abs(dot)
  const myHalf = (ob.wide + CROSS_ROOM + c.halfW * lean) / across + c.halfL, theirHalf = (c.halfW + CROSS_ROOM + ob.wide * lean) / across + ob.long
  // (Who has crept up closer than the room it likes to leave still waits, as long as it is not in the way yet.)
  const near = mine - myHalf, bare = near + (CROSS_ROOM - 2) / across, comes = (theirs - theirHalf) / ob.v, gone = (theirs + theirHalf) / ob.v
  if (bare <= 0 || gone <= 0 || comes > CROSS_LOOK || (c.v * c.v) / (2 * brake) > bare) return Infinity
  return timeOver(mine + myHalf, c.v, gather) + 0.5 < comes || timeOver(bare, c.v, gather) > gone + 0.3 ? Infinity : Math.max(near, 0.5)
}

/**
 * The nearest place where somebody who is inside something can step out of it, or null: eight ways round from the way (`wx`, `wz`),
 * `far` cells at the most. `at` says of a place whether it is clear, still inside (`in`), or not to be passed (`shut`).
 */
export function wayOut(x: number, z: number, wx: number, wz: number, far: number, at: (x: number, z: number) => 'clear' | 'in' | 'shut'): [number, number] | null {
  const from = Math.atan2(wz, wx)
  let best: [number, number] | null = null, least = far
  for (let k = 0; k < 8; k++) {
    const c = Math.cos(from + k * Math.PI / 4), s = Math.sin(from + k * Math.PI / 4)
    for (let d = 1; d < least; d++) {
      const is = at(x + c * d, z + s * d)
      if (is === 'in') continue
      if (is === 'clear') { least = d; best = [x + c * d, z + s * d] }
      break
    }
  }
  return best
}

/**
 * Picks a departure phase offset `base` in `[0, every)` for each cable car line so cars sharing a corridor
 * or crossing keep positive OBB clearance throughout the shared period.
 */
export function coordinateCablePhases<L extends { p: ArrayLike<number>; cum: ArrayLike<number>; len: number; seed: number }>(
  lines: readonly L[],
  timetableAt: (l: L, left: number) => ArrayLike<number>,
  { every = CABLE_EVERY, cycle = CYCLE, step = 0.25, halfL = 44, halfW = 13, phaseStep = 4 }: { every?: number; cycle?: number; step?: number; halfL?: number; halfW?: number; phaseStep?: number } = {},
): Map<L, number> {
  const bases = new Map<L, number>()
  if (!lines.length) return bases

  const bounds = lines.map((l) => {
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity
    const p = l.p
    for (let i = 0; i < p.length; i += 2) {
      const x = p[i], z = p[i + 1]
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (z < minZ) minZ = z
      if (z > maxZ) maxZ = z
    }
    return [minX, maxX, minZ, maxZ] as const
  })

  const at = { x: 0, z: 0, tx: 1, tz: 0 }
  const sampleFlat = (l: L, left: number): Float32Array => {
    const tt = timetableAt(l, left)
    const maxSec = Math.max(0, Math.ceil((tt.length - 1) * step))
    const flat = new Float32Array(maxSec * 4)
    for (let dt = 0; dt < maxSec; dt++) {
      const f = dt / step, i = Math.floor(f)
      if (i + 1 >= tt.length) break
      railPose(l.p, l.cum, tt[i] + (tt[i + 1] - tt[i]) * (f - i), RAIL_HALF_BASE.cable, at)
      const o = dt * 4
      flat[o] = at.x; flat[o + 1] = at.z; flat[o + 2] = at.tx; flat[o + 3] = at.tz
    }
    return flat
  }

  const placed: { flat: Float32Array; sec: number; base: number; box: readonly [number, number, number, number] }[] = []
  const minGap = (candFlat: Float32Array, candBase: number, candBox: readonly [number, number, number, number], cutoff = -Infinity) => {
    const candSec = candFlat.length >> 2
    let worst = Infinity
    for (let pi = 0; pi < placed.length; pi++) {
      const prev = placed[pi]
      const pb = prev.box
      if (candBox[1] + 200 < pb[0] || candBox[0] - 200 > pb[1] || candBox[3] + 200 < pb[2] || candBox[2] - 200 > pb[3]) continue
      const pf = prev.flat, pSec = prev.sec, pBase = prev.base
      let dt0 = ((-candBase) % every + every) % every
      let pdt0 = ((-pBase) % every + every) % every
      for (let t = 0; t < every; t++) {
        for (let dt = dt0; dt < candSec; dt += every) {
          const co = dt * 4
          const cx = candFlat[co], cz = candFlat[co + 1], ctx = candFlat[co + 2], ctz = candFlat[co + 3]
          for (let pdt = pdt0; pdt < pSec; pdt += every) {
            const po = pdt * 4
            const px = pf[po], pz = pf[po + 1]
            if (Math.abs(cx - px) > 200 || Math.abs(cz - pz) > 200) continue
            const g = boxGap(cx, cz, ctx, ctz, halfL, halfW, px, pz, pf[po + 2], pf[po + 3], halfL, halfW)
            if (g < worst) {
              worst = g
              if (worst <= cutoff) return worst
            }
          }
        }
        if (++dt0 === every) dt0 = 0
        if (++pdt0 === every) pdt0 = 0
      }
    }
    return worst
  }

  for (let li = 0; li < lines.length; li++) {
    const l = lines[li], box = bounds[li]
    const seedStart = Math.floor(chance(l.seed, 1) * (every / phaseStep)) * phaseStep
    const cache = new Map<number, Float32Array>()
    const flatFor = (base: number) => {
      const left = ((base % cycle) + cycle) % cycle
      let f = cache.get(left)
      if (!f) { f = sampleFlat(l, left); cache.set(left, f) }
      return f
    }
    if (li === 0) {
      bases.set(l, seedStart)
      const f = flatFor(seedStart)
      placed.push({ flat: f, sec: f.length >> 2, base: seedStart, box })
      continue
    }
    let bestBase = seedStart, bestGap = -Infinity, bestFlat: Float32Array | null = null
    for (let k = 0; k < every; k += phaseStep) {
      const b = (seedStart + k) % every
      const cand = flatFor(b)
      const g = minGap(cand, b, box, bestGap)
      if (g > bestGap) { bestGap = g; bestBase = b; bestFlat = cand }
    }
    if (bestGap < 5 && phaseStep > 1) {
      for (let d = -phaseStep + 1; d < phaseStep; d++) {
        if (d === 0) continue
        const b = ((bestBase + d) % every + every) % every
        const cand = flatFor(b)
        const g = minGap(cand, b, box, bestGap)
        if (g > bestGap) { bestGap = g; bestBase = b; bestFlat = cand }
      }
    }
    bases.set(l, bestBase)
    const chosen = bestFlat ?? flatFor(bestBase)
    placed.push({ flat: chosen, sec: chosen.length >> 2, base: bestBase, box })
  }
  return bases
}

/** Pure wake/eviction planner for on-foot parked cars (`reachable`). */
export function planParkedWakes<T extends { x: number; y: number; z: number }>(
  feet: readonly number[],
  active: readonly { car: T; x: number; z: number }[],
  candidates: readonly T[],
  wakingCount: number,
  {
    cap = FOOT_PARKED_CAP,
    wakeRadius = FOOT_PARKED_WAKE_RADIUS,
    wakeY = FOOT_PARKED_WAKE_Y,
    evictMinDist = FOOT_PARKED_EVICT_MIN_DIST,
    evictMargin = FOOT_PARKED_EVICT_MARGIN,
  } = {},
): { wake: T[]; evict: T[] } {
  const pool = active.map((a) => ({ car: a.car, dist: Math.hypot(a.x - feet[0], a.z - feet[2]) }))
  const near = candidates
    .map((car) => ({ car, dist: Math.hypot(car.x - feet[0], car.z - feet[2]) }))
    .filter(({ car, dist }) => dist < wakeRadius && Math.abs(car.y - feet[1]) < wakeY)
    .sort((a, b) => a.dist - b.dist)
    .slice(0, cap)
  const wake: T[] = []
  const evict: T[] = []
  let inFlight = wakingCount
  for (const { car, dist } of near) {
    if (pool.length + inFlight >= cap) {
      let farIdx = -1, farDist = -1
      for (let i = 0; i < pool.length; i++) {
        if (pool[i].dist > farDist) { farDist = pool[i].dist; farIdx = i }
      }
      if (farIdx >= 0 && farDist > evictMinDist && farDist > dist + evictMargin) {
        evict.push(pool[farIdx].car)
        pool.splice(farIdx, 1)
      } else {
        break
      }
    }
    inFlight++
    wake.push(car)
  }
  return { wake, evict }
}

/** Where along a polyline a distance `s` is, and which unit direction it runs there. */
export function along(
  p: ArrayLike<number>,
  cum: ArrayLike<number>,
  s: number,
  into: { x: number; z: number; tx: number; tz: number },
): number {
  const n = cum.length
  if (n < 2) { into.x = p[0]; into.z = p[1]; into.tx = 1; into.tz = 0; return 0 }
  if (s <= 0) { into.x = p[0]; into.z = p[1]; segTangent(p, 0, into); return 0 }
  if (s >= cum[n - 1]) { into.x = p[2 * n - 2]; into.z = p[2 * n - 1]; segTangent(p, n - 2, into); return n - 2 }
  let lo = 0, hi = n - 1
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (cum[m] <= s) lo = m; else hi = m }
  const f = (s - cum[lo]) / Math.max(1e-6, cum[hi] - cum[lo])
  into.x = p[2 * lo] + (p[2 * hi] - p[2 * lo]) * f
  into.z = p[2 * lo + 1] + (p[2 * hi + 1] - p[2 * lo + 1]) * f
  segTangent(p, lo, into)
  return lo
}

/**
 * Half the distance between the two wheel sets of what runs on rails, in cells: a cable car's trucks stand 3.90 m apart
 * and a streetcar's 6.93 m (`wheelbaseMeters`, sculpted-car-manifest.ts). kits/test/rail-corners.ts holds them together.
 */
export const RAIL_HALF_BASE = { cable: 19.5, tram: 34.7 } as const

/**
 * A rail line without a first or last piece that doubles back on the way. The map's California line opens with two metres
 * of the track behind it, and a car set off facing backwards and turned about on its spot.
 */
export function withoutSpurs(flat: readonly number[]): readonly number[] {
  const back = (a: number, b: number, c: number) =>
    (flat[b] - flat[a]) * (flat[c] - flat[b]) + (flat[b + 1] - flat[a + 1]) * (flat[c + 1] - flat[b + 1]) < 0
  const n = flat.length
  if (n < 8) return flat
  const from = back(0, 2, 4) ? 2 : 0, to = back(n - 6, n - 4, n - 2) ? n - 2 : n
  return from || to < n ? flat.slice(from, to) : flat
}

const railEnd = { x: 0, z: 0, tx: 1, tz: 0 }
/** As `along`, and straight on past either end of the line. */
const alongBeyond = (p: ArrayLike<number>, cum: ArrayLike<number>, s: number, into: { x: number; z: number; tx: number; tz: number }) => {
  along(p, cum, s, into)
  const past = s < 0 ? s : Math.max(0, s - cum[cum.length - 1])
  into.x += into.tx * past; into.z += into.tz * past
}

/**
 * How a car on rails stands at `s`: a wheel set on the line `half` cells before and behind, the body between them and
 * facing from one to the other. Set by its middle alone it turned about that middle, its ends a metre off the rails in a
 * bend, and jumped to a new heading at every point of the line.
 */
export function railPose(p: ArrayLike<number>, cum: ArrayLike<number>, s: number, half: number, into: { x: number; z: number; tx: number; tz: number }): void {
  alongBeyond(p, cum, s - half, railEnd)
  const bx = railEnd.x, bz = railEnd.z
  alongBeyond(p, cum, s + half, railEnd)
  const dx = railEnd.x - bx, dz = railEnd.z - bz, l = Math.hypot(dx, dz)
  // (Where a line doubles back on itself the wheel sets would meet: there the line's own direction is the only one.)
  if (l < half) { along(p, cum, s, into); return }
  into.x = bx + dx / 2; into.z = bz + dz / 2; into.tx = dx / l; into.tz = dz / l
}

export function segTangent(p: ArrayLike<number>, i: number, into: { tx: number; tz: number }): void {
  const dx = p[2 * i + 2] - p[2 * i], dz = p[2 * i + 3] - p[2 * i + 1], l = Math.hypot(dx, dz) || 1
  into.tx = dx / l; into.tz = dz / l
}

export function lifeLine(flat: readonly number[], from: number): { p: Ring; cum: Ring; len: number } {
  const n = (flat.length - from) >> 1, p = new Float64Array(n * 2), cum = new Float64Array(n)
  for (let i = 0; i < n * 2; i++) p[i] = flat[from + i]
  for (let i = 1; i < n; i++) cum[i] = cum[i - 1] + Math.hypot(p[2 * i] - p[2 * i - 2], p[2 * i + 1] - p[2 * i - 1])
  return { p, cum, len: cum[n - 1] }
}

/**
 * Lateral offset of lane `lane`'s centerline from the road's drawn polyline (cells, + to the right of travel).
 * Respects `PlaceManifest.drivingSide`:
 * - `'right'` (`+1`): two-way lanes lie to the right (`+(lane + 0.5) * LANE_CELLS`); lane `lanes - 1` is right kerb.
 * - `'left'` (`-1`): two-way lanes lie to the left (`-(lane + 0.5) * LANE_CELLS`); lane `lanes - 1` is left kerb.
 */
export function laneOffset(
  lanes: number,
  flags: number,
  lane: number,
  railShift: number,
  drivingSide: DrivingSide = 'right',
): number {
  const sideSign = drivingSideSign(drivingSide)
  const base = flags & 1
    ? (lane - (lanes - 1) / 2) * LANE_CELLS
    : (lane + 0.5) * LANE_CELLS
  return sideSign * (base + railShift)
}

/**
 * Aligns a parked-car slot against nearby ground-level roads, respecting `drivingSide` for divided-boulevard
 * center median rejection.
 */
export function alignParkedSlot(
  px: number,
  pz: number,
  yaw: number,
  mapped: boolean,
  roadsNear: Iterable<ParkSlotRoad>,
  drivingSide: DrivingSide = 'right',
): { keep: boolean; yaw: number } {
  const sideSign = drivingSideSign(drivingSide)
  const fx = Math.cos(yaw), fz = Math.sin(yaw)
  let bestD2 = 14401
  let found = false
  let bestOneWay = false
  let bestUx = 0, bestUz = 0, bestDot = 0, bestWay = 0, bestRight = 0
  let bestHw: string | undefined
  for (const r of roadsNear) {
    if ((r.layer ?? 0) !== 0 || r.bridge || r.tunnel) continue
    const p = r.p
    const oneway = (r.flags & 1) !== 0
    for (let i = 0; i + 3 < p.length; i += 2) {
      const ax = p[i], az = p[i + 1], dx = p[i + 2] - ax, dz = p[i + 3] - az
      const l2 = dx * dx + dz * dz
      if (l2 < 1) continue
      const l = Math.sqrt(l2), ux = dx / l, uz = dz / l
      const par = fx * ux + fz * uz
      if (Math.abs(par) < 0.9) continue
      const t = Math.max(0, Math.min(l, (px - ax) * ux + (pz - az) * uz))
      const qx = ax + ux * t - px, qz = az + uz * t - pz
      const d2 = qx * qx + qz * qz
      if (d2 > 14400) continue
      if (d2 < bestD2 - 1 || (Math.abs(d2 - bestD2) <= 1 && bestOneWay && !oneway)) {
        found = true
        bestD2 = d2
        bestOneWay = oneway
        bestUx = ux
        bestUz = uz
        bestDot = par
        bestWay = r.way
        bestHw = r.highway
        bestRight = (px - ax) * -uz + (pz - az) * ux
      }
    }
  }
  if (!found) return { keep: true, yaw }
  if (!mapped) {
    if (bestHw === 'motorway' || bestHw === 'motorway_link' || bestHw === 'trunk_link') return { keep: false, yaw }
    if (bestOneWay && (bestHw === 'trunk' || bestHw === 'primary') && bestRight * sideSign < -15) {
      const lx = bestUz * sideSign, lz = -bestUx * sideSign
      for (const r of roadsNear) {
        if ((r.layer ?? 0) !== 0 || r.bridge || r.tunnel || r.way === bestWay || r.highway !== bestHw) continue
        const p = r.p
        for (let i = 0; i + 3 < p.length; i += 2) {
          const ax = p[i], az = p[i + 1], dx = p[i + 2] - ax, dz = p[i + 3] - az
          const l2 = dx * dx + dz * dz
          if (l2 < 1) continue
          const l = Math.sqrt(l2), ux = dx / l, uz = dz / l
          if (bestUx * ux + bestUz * uz > -0.85) continue
          const t = Math.max(0, Math.min(l, (px - ax) * ux + (pz - az) * uz))
          const vx = ax + ux * t - px, vz = az + uz * t - pz
          if (vx * lx + vz * lz > 10 && vx * vx + vz * vz <= 57600) return { keep: false, yaw }
        }
      }
    }
  }
  if (bestOneWay && bestDot < -0.9) return { keep: true, yaw: Math.atan2(-fz, -fx) }
  return { keep: true, yaw }
}

/** From this far over the kerb on (cells) a parked car stands on the pavement; less is a tyre on the kerb's edge. `KERB_STEP`: how far apart the places under it are that are looked at. */
const OVER_KERB = 4, KERB_STEP = 5
/** Whether a car of this size, set down here, would reach `OVER_KERB` or more over a kerb with any part of it: `paved` says where pavement is. */
export function standsOverKerb(paved: (x: number, z: number) => boolean, x: number, z: number, yaw: number, long: number, wide: number): boolean {
  const hx = Math.cos(yaw), hz = Math.sin(yaw), side = wide / 2 - OVER_KERB, end = long / 2 - OVER_KERB
  const rows = Math.ceil((2 * side) / KERB_STEP), looks = Math.ceil((2 * end) / KERB_STEP)
  for (let i = 0; i <= rows; i++) for (let k = 0; k <= looks; k++) {
    const o = side - (2 * side * i) / rows, a = -end + (2 * end * k) / looks
    if (paved(Math.round(x + hx * a - hz * o), Math.round(z + hz * a + hx * o))) return true
  }
  return false
}

/**
 * Whether column `(x, z)` sits on a raised surface transit boarding platform (`TP01`, #3193):
 * `feet_at` rises at least 20 cm above ground (`3..=14` cells, excluding elevated bridge decks),
 * backed by a solid concrete deck (`7`) at `g + 2` or steel guardrail (`12`) above it.
 * Cheap O(1) `feet_at - ground_at` early-out avoids any `world_kind` sector build on normal roads.
 */
export function isPlatformCell(
  land: {
    ground_at(x: number, z: number): number
    feet_at(x: number, z: number): number
    world_kind(x: number, y: number, z: number): number
  },
  x: number,
  z: number,
): boolean {
  const ix = Math.round(x), iz = Math.round(z)
  const g = land.ground_at(ix, iz)
  if (g <= -25) return false
  const rise = land.feet_at(ix, iz) - g
  if (rise < 3 || rise > 14) return false
  const m2 = land.world_kind(ix, g + 2, iz) & 15
  if (m2 === 7 || m2 === 12) return true
  return (land.world_kind(ix, g + 7, iz) & 15) === 12
}

const PLATFORM_CLEAR = 2, PLATFORM_STEP = 5
/**
 * Whether a parked vehicle footprint centered at `(x, z)` (with `+PLATFORM_CLEAR` cell margin
 * around bumper and sides) touches any raised transit boarding platform deck or guardrail (#3193).
 */
export function overlapsPlatformFootprint(
  isPlatform: (x: number, z: number) => boolean,
  x: number,
  z: number,
  yaw: number,
  long: number,
  wide: number,
): boolean {
  const hx = Math.cos(yaw), hz = Math.sin(yaw)
  const side = wide / 2 + PLATFORM_CLEAR, end = long / 2 + PLATFORM_CLEAR
  const rows = Math.max(2, Math.ceil((2 * side) / PLATFORM_STEP))
  const looks = Math.max(2, Math.ceil((2 * end) / PLATFORM_STEP))
  for (let i = 0; i <= rows; i++) {
    const o = side - (2 * side * i) / rows
    for (let k = 0; k <= looks; k++) {
      const a = -end + (2 * end * k) / looks
      if (isPlatform(x + hx * a - hz * o, z + hz * a + hx * o)) return true
    }
  }
  return false
}

/** How far a place is from a line of x, z pairs (cells). */
export function offLine(line: ArrayLike<number>, x: number, z: number): number {
  let best = Infinity
  for (let i = 0; i + 3 < line.length; i += 2) {
    const ax = line[i], az = line[i + 1], dx = line[i + 2] - ax, dz = line[i + 3] - az, l2 = dx * dx + dz * dz || 1
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / l2)), px = ax + dx * t - x, pz = az + dz * t - z
    best = Math.min(best, px * px + pz * pz)
  }
  return Math.sqrt(best)
}

const RACE_LINE_BUCKET = 400
const raceBucket = (bx: number, bz: number) => (bx + 32768) * 65536 + (bz + 32768)

export function raceLineIndex(line: ArrayLike<number>): RaceLine {
  const p = Float64Array.from(line), buckets = new Map<number, number[]>()
  for (let i = 0; i + 3 < p.length; i += 2) {
    const x0 = Math.floor(Math.min(p[i], p[i + 2]) / RACE_LINE_BUCKET), x1 = Math.floor(Math.max(p[i], p[i + 2]) / RACE_LINE_BUCKET)
    const z0 = Math.floor(Math.min(p[i + 1], p[i + 3]) / RACE_LINE_BUCKET), z1 = Math.floor(Math.max(p[i + 1], p[i + 3]) / RACE_LINE_BUCKET)
    for (let bx = x0; bx <= x1; bx++) for (let bz = z0; bz <= z1; bz++) {
      const k = raceBucket(bx, bz), list = buckets.get(k)
      if (list) list.push(i); else buckets.set(k, [i])
    }
  }
  return { p, buckets }
}

export function raceLineNear(
  l: RaceLine,
  x: number,
  z: number,
  reach: number,
  out: { d: number; side: number; tx: number; tz: number },
): boolean {
  const p = l.p
  let best = reach
  let found = false
  for (let bx = Math.floor((x - reach) / RACE_LINE_BUCKET); bx <= Math.floor((x + reach) / RACE_LINE_BUCKET); bx++) {
    for (let bz = Math.floor((z - reach) / RACE_LINE_BUCKET); bz <= Math.floor((z + reach) / RACE_LINE_BUCKET); bz++) {
      for (const i of l.buckets.get(raceBucket(bx, bz)) ?? []) {
        const ax = p[i], az = p[i + 1], dx = p[i + 2] - ax, dz = p[i + 3] - az, l2 = dx * dx + dz * dz
        if (l2 < 1e-6) continue
        const u = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / l2))
        const d = Math.hypot(ax + u * dx - x, az + u * dz - z)
        if (d > best) continue
        const len = Math.sqrt(l2)
        best = d; found = true
        out.d = d; out.tx = dx / len; out.tz = dz / len; out.side = ((x - ax) * -dz + (z - az) * dx) / len
      }
    }
  }
  return found
}

export function raceWreckRule(restS: number, asideS: number | null, inWay: boolean): 'keep' | 'aside' | 'clear' {
  if (!inWay) return 'keep'
  if (asideS === null) return restS >= RACE_WRECK_REST ? 'aside' : 'keep'
  return asideS >= RACE_WRECK_CLEAR ? 'clear' : 'keep'
}

const RAIL_CLEAR = 28

/**
 * Magnitude (cells, `>= 0`) a road's lanes shift away from oncoming streetcar rails so lane 0 stays
 * at least `RAIL_CLEAR` clear. `laneOffset` applies `drivingSideSign(drivingSide)`.
 */
export function railShiftFor(
  r: Pick<LaneRoad, 'lanes' | 'flags' | 'p' | 'cum' | 'len'>,
  tram: readonly { readonly p: ArrayLike<number> }[],
  drivingSide: DrivingSide = 'right',
): number {
  const base0 = laneOffset(r.lanes, r.flags, 0, 0, drivingSide)
  const S0 = { x: 0, z: 0, tx: 0, tz: 0 }
  let need = 0
  for (let s = 0; s <= r.len; s += Math.max(40, r.len / 4)) {
    along(r.p, r.cum, s, S0)
    const lx = S0.x - S0.tz * base0, lz = S0.z + S0.tx * base0
    for (const l of tram) {
      for (let i = 0; i + 3 < l.p.length; i += 2) {
        const ax = l.p[i], az = l.p[i + 1], bx = l.p[i + 2] - ax, bz = l.p[i + 3] - az
        if (Math.min(ax, ax + bx) - 60 > lx || Math.max(ax, ax + bx) + 60 < lx || Math.min(az, az + bz) - 60 > lz || Math.max(az, az + bz) + 60 < lz) continue
        const l2 = bx * bx + bz * bz
        if (l2 < 1) continue
        const len = Math.sqrt(l2)
        if ((S0.tx * bx + S0.tz * bz) / len > -0.9) continue
        const t = Math.max(0, Math.min(1, ((lx - ax) * bx + (lz - az) * bz) / l2))
        const d = Math.hypot(lx - ax - bx * t, lz - az - bz * t)
        if (d < RAIL_CLEAR) need = Math.max(need, RAIL_CLEAR - d)
      }
    }
  }
  return Math.min(35, need)
}

export function onLine(r: Pick<LaneRoad, 'p' | 'cum'>, x: number, z: number): { s: number; right: number; d: number; tx: number; tz: number } {
  const p = r.p, n = r.cum.length
  let best = Infinity, bs = 0, br = 0, btx = 1, btz = 0
  for (let i = 0; i + 1 < n; i++) {
    const ax = p[2 * i], az = p[2 * i + 1], dx = p[2 * i + 2] - ax, dz = p[2 * i + 3] - az
    const l2 = dx * dx + dz * dz
    if (l2 < 1e-9) continue
    const l = Math.sqrt(l2)
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / l2))
    const px = ax + dx * t, pz = az + dz * t, d = Math.hypot(x - px, z - pz)
    if (d < best) { best = d; bs = r.cum[i] + l * t; btx = dx / l; btz = dz / l; br = (x - px) * -btz + (z - pz) * btx }
  }
  return { s: bs, right: br, d: best, tx: btx, tz: btz }
}

export function roadUnder<R extends LaneRoad>(
  roads: Iterable<R>,
  x: number,
  z: number,
  hx: number,
  hz: number,
  offset: (r: R, lane: number) => number,
  reach = 250,
): { road: R; s: number; right: number; against: boolean } | null {
  const hl = Math.hypot(hx, hz) || 1
  const pickWay = (way: 1 | -1) => {
    let pick: R | null = null, pickOut = Infinity, pickD = Infinity, pickS = 0, pickRight = 0
    for (const r of roads) {
      const at = onLine(r, x, z)
      if (at.d > reach + r.lanes * LANE_CELLS) continue
      if (way * (at.tx * hx + at.tz * hz) / hl < 0.5) continue
      const off0 = offset(r, 0), offLast = offset(r, r.lanes - 1)
      const lo = Math.min(off0, offLast) - LANE_CELLS / 2
      const hi = Math.max(off0, offLast) + LANE_CELLS / 2
      const out = at.right < lo ? lo - at.right : at.right > hi ? at.right - hi : 0
      if (out > reach) continue
      if (out < pickOut || (out === pickOut && at.d < pickD)) { pick = r; pickOut = out; pickD = at.d; pickS = at.s; pickRight = at.right }
    }
    return pick ? { road: pick, s: pickS, right: pickRight, against: way < 0 } : null
  }
  return pickWay(1) ?? pickWay(-1)
}

export function roadBefore<R extends LaneRoad>(r: R, into: Iterable<R>, onward = false): R | null {
  const P = { x: 0, z: 0, tx: 0, tz: 0 }, Q = { x: 0, z: 0, tx: 0, tz: 0 }
  along(r.p, r.cum, onward ? r.len : 0, Q)
  let pick: R | null = null, best = 0.7
  for (const c of into) {
    if ((onward ? c.a !== r.b : c.b !== r.a) || (c.way === r.way && c.a === r.b && c.b === r.a)) continue
    along(c.p, c.cum, onward ? 0 : c.len, P)
    const straight = P.tx * Q.tx + P.tz * Q.tz + (c.way === r.way ? 1 : 0)
    if (straight > best) { best = straight; pick = c }
  }
  return pick
}

export function footprintOn(x: number, z: number, heading: number, road: (x: number, z: number) => boolean): boolean {
  const fx = Math.cos(heading), fz = Math.sin(heading)
  for (const a of [-1, 0, 1]) for (const b of [-1, 1]) {
    const px = x + fx * GRID_HALF_L * a - fz * GRID_HALF_W * b, pz = z + fz * GRID_HALF_L * a + fx * GRID_HALF_W * b
    if (!road(px, pz)) return false
  }
  return true
}

/** Whether a grid car at (x, z) stands clear of every parking slot in `slots`: two boxes, separating axes. */
export function clearOfSlots(x: number, z: number, heading: number, slots: Iterable<{ x: number; z: number; yaw: number }>): boolean {
  for (const p of slots) {
    const dx = p.x - x, dz = p.z - z
    if (Math.hypot(dx, dz) > 60) continue
    const c = Math.abs(Math.cos(p.yaw - heading)), s = Math.abs(Math.sin(p.yaw - heading))
    const past = (t: number, reachL: number, reachW: number) =>
      Math.abs(dx * Math.cos(t) + dz * Math.sin(t)) > reachL || Math.abs(dz * Math.cos(t) - dx * Math.sin(t)) > reachW
    const apart = past(heading, GRID_HALF_L + SLOT_HALF_L * c + SLOT_HALF_W * s, GRID_HALF_W + SLOT_HALF_W * c + SLOT_HALF_L * s)
      || past(p.yaw, SLOT_HALF_L + GRID_HALF_L * c + GRID_HALF_W * s, SLOT_HALF_W + GRID_HALF_W * c + GRID_HALF_L * s)
    if (!apart) return false
  }
  return true
}

export function laneGrid<R extends LaneRoad>(
  start: R,
  s0: number,
  n: number,
  offset: (r: R, lane: number) => number,
  before: (r: R) => R | null,
  against = false,
  clear: (x: number, z: number, heading: number) => boolean = () => true,
): GridSlot[] {
  const out: GridSlot[] = []
  const P = { x: 0, z: 0, tx: 0, tz: 0 }
  const chain = [{ road: start, top: Math.max(0, Math.min(against ? start.len - s0 : s0, start.len - GRID_END) - GRID_END), head: 0 }]
  let back = 0, k = 0, turn = 0
  // Lanes a kerb or median shut at a nearer row of this road. A car further back in one would launch into it, however
  // open the asphalt under that car is (#1411). A row where every lane is shut is paint or a junction, not a kerb.
  let shut = new Set<number>(), shutOn = start.key
  for (let tries = 0; out.length < n && tries < n * 24; tries++) {
    for (;;) {
      const c = chain[k]
      if (back - c.head <= c.top) break
      if (k + 1 === chain.length) {
        const prev = chain.length < 16 ? before(c.road) : null
        if (!prev) return out
        chain.push({ road: prev, top: Math.max(0, prev.len - 2 * GRID_END), head: c.head + c.top })
      }
      k++
      back = Math.max(back, chain[k].head)
    }
    const c = chain[k], r = c.road
    if (r.key !== shutOn) { shut = new Set(); shutOn = r.key }
    const into = GRID_END + c.top - (back - c.head)
    const s = against ? r.len - into : into
    along(r.p, r.cum, s, P)
    const heading = Math.atan2(P.tz, P.tx) + (against ? Math.PI : 0)
    let placed: GridSlot | null = null, openCount = 0
    const blocked: number[] = []
    for (let j = 0; j < r.lanes; j++) {
      const lane = (turn + j) % Math.max(1, r.lanes)
      const off = offset(r, lane), x = P.x - P.tz * off, z = P.z + P.tx * off
      if (!clear(x, z, heading)) { blocked.push(lane); continue }
      if (shut.has(lane)) continue
      openCount++
      if (placed) continue
      let room = true
      for (const g of out) if (g.road === r.key && g.lane === lane && Math.abs(g.s - s) < GRID_ROW * 0.9) room = false
      if (room) placed = { x, z, heading, road: r.key, lane, s }
    }
    if (blocked.length < r.lanes) for (const lane of blocked) shut.add(lane)
    if (placed) { out.push(placed); turn = placed.lane + 1 }
    back += placed && openCount >= 2 ? GRID_ROW / 2 : placed ? GRID_ROW : GRID_ROW / 2
  }
  return out
}

export function farSquaresToEvict(
  squares: readonly { name: string; d: number }[],
  opts: { cap: number; keepMargin: number; minEvictDist?: number },
): string[] {
  if (!Number.isFinite(opts.cap)) return []
  const minEvict = opts.minEvictDist ?? opts.keepMargin
  const sorted = [...squares].sort((a, b) => b.d - a.d)
  const out: string[] = []
  let left = sorted.length
  for (const s of sorted) {
    if (s.d > opts.keepMargin) {
      out.push(s.name)
      left--
    } else if (left > opts.cap && s.d > minEvict) {
      out.push(s.name)
      left--
    }
  }
  return out
}

/** A street-life square's box in cells, `[x0, z0, x1, z1]`, from its name (`<east km>_<north km>`, UTM). */
export function lifeSquareBox(name: string): [number, number, number, number] {
  const [e, n] = name.split('_').map((v) => Number(v) * 1000)
  return [(e - 500000) * 10, (4250000 - n - 1000) * 10, (e + 1000 - 500000) * 10, (4250000 - n) * 10]
}

export function streamSquareDistance(box: readonly number[], eyeX: number, eyeZ: number, aheadX: number, aheadZ: number): number {
  const de = Math.hypot(Math.max(box[0] - eyeX, 0, eyeX - box[2]), Math.max(box[1] - eyeZ, 0, eyeZ - box[3]))
  if (aheadX === eyeX && aheadZ === eyeZ) return de
  return Math.min(de, Math.hypot(Math.max(box[0] - aheadX, 0, aheadX - box[2]), Math.max(box[1] - aheadZ, 0, aheadZ - box[3])))
}

export function streetSquaresToLoad(
  names: Iterable<string>,
  held: (name: string) => boolean,
  eyeX: number,
  eyeZ: number,
  aheadX: number,
  aheadZ: number,
  budget: StreetStreamBudget,
): { name: string; d: number }[] {
  const near: { name: string; d: number }[] = []
  for (const name of names) {
    if (held(name)) continue
    const d = streamSquareDistance(lifeSquareBox(name), eyeX, eyeZ, aheadX, aheadZ)
    if (d <= budget.streetRadius) near.push({ name, d })
  }
  return near.sort((a, b) => a.d - b.d)
}

export function streetSquaresToEvict(
  names: Iterable<string>,
  eyeX: number,
  eyeZ: number,
  aheadX: number,
  aheadZ: number,
  budget: StreetStreamBudget,
): string[] {
  if (!Number.isFinite(budget.maxStreetSquares)) return []
  const measured: { name: string; d: number }[] = []
  for (const name of names) measured.push({ name, d: streamSquareDistance(lifeSquareBox(name), eyeX, eyeZ, aheadX, aheadZ) })
  return farSquaresToEvict(measured, { cap: budget.maxStreetSquares, keepMargin: budget.streetRadius + 1500, minEvictDist: Math.max(DRAWN + 500, budget.streetRadius) })
}

export function acceptMacroRoad(graph: DetourGraph, road: TrafficRoad, key: string | null): TrafficRoad | null {
  if (!key) return null
  const n = graph.getRoad(key)
  if (!n || n.a !== road.b || n.blocked) return null
  if (graph.isOpen && !graph.isOpen(n)) return null
  return n
}

const MACRO_GOAL_SNAP = 1500
const MACRO_CRATER_REACH = 150
const MACRO_RUBBLE_SECONDS = 6
const MACRO_CONGESTION_MS = 250
const MACRO_MAX_CONGESTED = 2048

export class StreetMacro {
  readonly router: JunctionRouter
  readonly stats: Omit<StreetMacroStats, 'state' | 'routed'> = { routes: 0, replans: 0, stranded: 0, handoffs: 0, escapes: 0, fallbacks: 0, arrivals: 0, craters: 0, congestedEdges: 0 }
  private readonly graph: DetourGraph
  private readonly congested: ReadonlySet<string>
  private readonly handoffOpts: { kind: string; cache?: DetourCache; blockedSignature: string }
  private readonly craterSlot = new Map<object, number>()
  private readonly edgeOfKey = new Map<string, number>()
  private readonly congestedLen: Float32Array
  private readonly edgeStamp: Uint32Array
  private stamp = 0
  private current: Int32Array
  private previous: Int32Array
  private currentCount = 0
  private previousCount = 0
  private nextCongestionAt = -Infinity
  private readonly keptRoute = new Int32Array(1024)
  private kept: { rest: Omit<MacroCar['rival'], 'route'>; arrived: boolean } | null = null
  private readonly addCongested = (key: string): void => {
    const e = this.edgeOf(key)
    if (e < 0) return
    if (this.edgeStamp[e] !== this.stamp) {
      if (this.currentCount >= this.current.length) return
      this.edgeStamp[e] = this.stamp
      this.congestedLen[e] = 0
      this.current[this.currentCount++] = e
    }
    const r = this.graph.getRoad(key)
    if (r) this.congestedLen[e] += r.len
  }

  constructor(router: JunctionRouter, graph: DetourGraph, congested: ReadonlySet<string>, cache?: DetourCache) {
    this.router = router
    this.graph = graph
    this.congested = congested
    this.handoffOpts = { kind: 'car', cache, blockedSignature: '' }
    const edges = router.graph.edgeCount
    this.congestedLen = new Float32Array(edges)
    this.edgeStamp = new Uint32Array(edges)
    this.current = new Int32Array(MACRO_MAX_CONGESTED)
    this.previous = new Int32Array(MACRO_MAX_CONGESTED)
  }

  plan(car: MacroCar | undefined, id: number, road: TrafficRoad, toX: number, toZ: number, archetype: MacroArchetype, nowMs: number): MacroCar | null {
    const r = this.router, g = r.graph
    const e = r.nearest(toX, toZ, MACRO_GOAL_SNAP)
    if (e < 0) return null
    const goal = r.nearT < 0.5 ? g.edgeFrom[e] : g.edgeTo[e]
    const start = macroEdgeOfRoad(this.graph, road, r)
    if (start < 0) return null
    const m = car ?? { rival: createRival(id, id), archetype, arrived: false }
    const rv = m.rival
    m.archetype = archetype
    m.arrived = false
    rv.goal = goal; rv.edge = start; rv.replan = false; rv.line = -1; rv.index = 0
    rv.readyAt = nowMs + REPLAN_COOLDOWN_MS
    const n = r.route(-1, goal, archetype, rv.route, start)
    if (n < 0) { rv.length = 0; this.stats.stranded++; return null }
    rv.length = n
    if (n === 0) m.arrived = true
    this.stats.routes++
    return m
  }

  next(car: MacroCar, road: TrafficRoad, nowMs: number, kind: string, blockedSignature: string): TrafficRoad | null {
    const r = this.router, rv = car.rival
    const j = r.junctionOf(road.b)
    if (j < 0) return this.onward(road)
    if (car.arrived) return null
    const here = r.arrivingEdge(j, road.way, road.a)
    if (here >= 0) this.update(car, here, nowMs)
    const opts = this.handoffOpts
    opts.kind = kind
    opts.blockedSignature = blockedSignature
    let key = macroHandoff(this.graph, road, rv, r, this.congested, opts)
    if (rv.replan) {
      const via = key ? this.graph.getRoad(key) : undefined
      this.update(car, via ? macroEdgeOfRoad(this.graph, via, r) : here, nowMs)
      if (!key && !rv.replan && rv.length > 0) key = macroHandoff(this.graph, road, rv, r, this.congested, opts)
    } else if (!key && rv.length > 0 && rv.index >= rv.length && r.graph.edgeTo[rv.route[rv.length - 1]] === j) {
      car.arrived = true
      this.stats.arrivals++
      return null
    }
    const n = acceptMacroRoad(this.graph, road, key)
    if (!n) { this.stats.fallbacks++; return null }
    this.stats.handoffs++
    if (road.next.indexOf(n.key) < 0) this.stats.escapes++
    return n
  }

  /** `next` moves a car along its plan, or plans anew. A step that the street refuses has to take that back too. */
  keep(car: MacroCar): void {
    const { route, ...rest } = car.rival
    this.keptRoute.set(route.length > this.keptRoute.length ? route.subarray(0, this.keptRoute.length) : route)
    this.kept = { rest, arrived: car.arrived }
  }
  undo(car: MacroCar): void {
    if (!this.kept) return
    Object.assign(car.rival, this.kept.rest)
    car.rival.route.set(this.keptRoute.subarray(0, car.rival.route.length))
    car.arrived = this.kept.arrived
    this.kept = null
  }

  detoured(car: MacroCar): void {
    car.rival.replan = true
  }

  tick(nowMs: number, rain: number, craters: readonly { readonly x: number; readonly z: number; readonly r: number }[]): void {
    this.router.rain = rain < 0 ? 0 : rain > 1 ? 1 : rain
    this.syncCraters(craters)
    if (nowMs >= this.nextCongestionAt) {
      this.nextCongestionAt = nowMs + MACRO_CONGESTION_MS
      this.syncCongestion()
    }
  }

  private update(car: MacroCar, edge: number, nowMs: number): void {
    const res = updateRival(this.router, car.rival, edge, nowMs, car.archetype)
    if (res === RIVAL_REPLANNED) this.stats.replans++
    else if (res === RIVAL_STRANDED) this.stats.stranded++
  }

  private onward(road: TrafficRoad): TrafficRoad | null {
    const g = this.graph
    for (let k = 0; k < road.next.length; k++) {
      const n = g.getRoad(road.next[k])
      if (!n || (n.way === road.way && n.b === road.a)) continue
      return n.blocked || (g.isOpen && !g.isOpen(n)) ? null : n
    }
    return null
  }

  private syncCraters(craters: readonly { readonly x: number; readonly z: number; readonly r: number }[]): void {
    const slots = this.craterSlot
    for (let i = 0; i < craters.length; i++) {
      const c = craters[i]
      if (!slots.has(c)) slots.set(c, this.router.addCrater(c.x, c.z, c.r, c.r + MACRO_CRATER_REACH, MACRO_RUBBLE_SECONDS))
    }
    if (slots.size > craters.length) {
      const live = new Set<object>(craters)
      for (const [c, slot] of slots) if (!live.has(c)) { this.router.removeCrater(slot); slots.delete(c) }
    }
    this.stats.craters = slots.size
  }

  private syncCongestion(): void {
    const r = this.router, len = r.graph.edgeLen
    this.stamp = (this.stamp + 1) >>> 0 || 1
    const swap = this.previous
    this.previous = this.current; this.previousCount = this.currentCount
    this.current = swap; this.currentCount = 0
    this.congested.forEach(this.addCongested)
    for (let i = 0; i < this.previousCount; i++) {
      const e = this.previous[i]
      if (this.edgeStamp[e] !== this.stamp) r.setCongestion(e, 0)
    }
    for (let i = 0; i < this.currentCount; i++) {
      const e = this.current[i]
      r.setCongestion(e, 0.5 + this.congestedLen[e] / Math.max(1, len[e]))
    }
    this.stats.congestedEdges = this.currentCount
  }

  private edgeOf(key: string): number {
    const known = this.edgeOfKey.get(key)
    if (known !== undefined) return known
    const road = this.graph.getRoad(key)
    if (!road) return -1
    const e = macroEdgeOfRoad(this.graph, road, this.router)
    if (e >= 0) {
      if (this.edgeOfKey.size >= 8192) this.edgeOfKey.clear()
      this.edgeOfKey.set(key, e)
    }
    return e
  }
}

export const slotKey = (x: number, z: number): string => `${Math.round(x)},${Math.round(z)}`

export function overlapsLiveVehicle(
  slot: { x: number; z: number; yaw: number; long: number; wide: number },
  live: readonly { x: number; z: number; fx: number; fz: number; halfL: number; halfW: number }[],
  margin = 3,
): boolean {
  const afx = Math.cos(slot.yaw), afz = Math.sin(slot.yaw)
  const arx = -afz, arz = afx
  const aL = slot.long * 0.5, aW = slot.wide * 0.5
  const aRad = Math.hypot(aL, aW)
  for (let i = 0; i < live.length; i++) {
    const b = live[i]
    const dx = b.x - slot.x, dz = b.z - slot.z
    const rSum = aRad + Math.hypot(b.halfL, b.halfW) + margin
    if (dx * dx + dz * dz > rSum * rSum) continue
    const bLen = Math.hypot(b.fx, b.fz) || 1
    const bfx = b.fx / bLen, bfz = b.fz / bLen
    const brx = -bfz, brz = bfx
    let separated = false
    const axes: readonly (readonly [number, number])[] = [[afx, afz], [arx, arz], [bfx, bfz], [brx, brz]]
    for (let k = 0; k < 4; k++) {
      const ux = axes[k][0], uz = axes[k][1]
      const dist = Math.abs(dx * ux + dz * uz)
      const projA = aL * Math.abs(afx * ux + afz * uz) + aW * Math.abs(arx * ux + arz * uz)
      const projB = b.halfL * Math.abs(bfx * ux + bfz * uz) + b.halfW * Math.abs(brx * ux + brz * uz)
      if (dist > projA + projB + margin) { separated = true; break }
    }
    if (!separated) return true
  }
  return false
}

export function inTrackEnvelope(
  x: number,
  z: number,
  half: number,
  tracks: readonly { p: ArrayLike<number>; box?: readonly [number, number, number, number]; half?: number }[],
  defaultTrackHalf = TRAM_TRACK_HALF,
): boolean {
  for (let ti = 0; ti < tracks.length; ti++) {
    const tr = tracks[ti]
    const lim = half + (tr.half ?? defaultTrackHalf)
    if (tr.box) {
      if (x < tr.box[0] - lim || x > tr.box[2] + lim || z < tr.box[1] - lim || z > tr.box[3] + lim) continue
    }
    const lim2 = lim * lim
    const p = tr.p
    for (let i = 0; i + 3 < p.length; i += 2) {
      const ax = p[i], az = p[i + 1], bx = p[i + 2] - ax, bz = p[i + 3] - az
      const l2 = bx * bx + bz * bz
      if (l2 < 1e-6) continue
      let t = ((x - ax) * bx + (z - az) * bz) / l2
      if (t < 0) t = 0
      else if (t > 1) t = 1
      const dx = x - (ax + bx * t), dz = z - (az + bz * t)
      if (dx * dx + dz * dz < lim2) return true
    }
  }
  return false
}

/** How a driven car goes over the ground, from where it was last seen.
 * A presentation frame may contain several solver answers or none. Use the
 * direction between reported poses and the solver's ground speed (including
 * sideslip). For older senders without ground speed, time the displacement. */
export function followed(g: NonNullable<Car['going']>, x: number, z: number, dt: number, groundSpeed?: number): void {
  if (Number.isNaN(g.x)) { g.x = x; g.z = z; g.dt = 0; return }
  g.dt += dt
  const mx = x - g.x, mz = z - g.z, travel = Math.hypot(mx, mz)
  if (travel > 1e-3 && g.dt > 1e-4) {
    if (groundSpeed !== undefined || travel / g.dt < 900) {
      const scale = groundSpeed === undefined ? 1 / g.dt : groundSpeed / travel
      g.vx = mx * scale; g.vz = mz * scale
    }
    g.x = x; g.z = z; g.dt = 0
  } else if (g.dt > 0.08) { g.vx = 0; g.vz = 0 }
}
