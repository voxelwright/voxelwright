// A driven vehicle and a standing pedestrian, in 10 cm world cells.
import { quatToAxes, type Quat, type Vec3 } from './ragdoll-bridge.ts'
import type { Person } from './people.ts'
import { AHEAD_SPEED, type Born } from './told.ts'

interface Motion {
  fromPos: Vec3
  fromRot: Quat
  toPos: Vec3
  toRot: Quat
}

const RADIUS = 3, MID_HEIGHT = 9 // 60 cm across, 1.8 m tall
export const VEHICLE_IMPACT_SPEED = 9 // cells/s; suspension jitter and a parked car cannot knock someone over

/** Speed band (cells/s, 10 cells/s = 1 m/s = 3.6 km/h) where pavement walkers yield to a rolling car (#738).
 * Above `ROLL_YIELD_MAX_SPEED` (4.2 m/s = 15.1 km/h), a car is moving at speed and still knocks people down.
 * `ROLL_YIELD_RELEASE_SPEED` provides hysteresis so walkers already yielding do not flicker near the speed cap. */
export const ROLL_YIELD_MIN_SPEED = 2.5
export const ROLL_YIELD_MAX_SPEED = 42
export const ROLL_YIELD_RELEASE_SPEED = 52
/** Lateral clearance pad beyond `halfW + pedRadius` (cells) defining the rolling car's swept corridor. */
export const ROLL_YIELD_RADIUS_PAD = 6.5
/** The share of its way that goes sideways (a sine) from which which side of it is which says nothing about its way, and the
 * one below which a slide is over. */
const SLIDES = 0.5, SLIDE_OVER = 0.17
/** As slow as this (cells/s) a slide is over too: it has 20 cm to go. Where a car is comes in steps of up to 6 cm across the
 * city, and from one frame to the next that says little of which way a slower one goes. */
const SLIDE_STANDS = 15
/** Additional hysteresis width (cells) a stepping walker clears before switching from step-aside to wait. */
export const ROLL_YIELD_STEP_EXIT_PAD = 4.0
/** Sidewalk wait band (cells) outside the swept corridor where walkers heading toward the corridor pause. */
export const ROLL_YIELD_WAIT_BAND = 24
/** Lookahead ahead of the leading bumper (cells: 3.4..5.4 m) scaled as `24 cells + speed (cells/s) * 0.9 s`. */
export const ROLL_YIELD_MIN_AHEAD = 34
export const ROLL_YIELD_MAX_AHEAD = 54
export const ROLL_YIELD_BASE_AHEAD_CELLS = 24
export const ROLL_YIELD_LOOKAHEAD_S = 0.9

/** A driven vehicle rolling at walking/driveway pace, in its horizontal travel frame (10 cm cells). */
export interface RollingCar {
  readonly id: number
  /** Geometric box center in world cells (shifted from COM when `com` and `frontAxis` are supplied). */
  readonly cx: number
  readonly cy: number
  readonly cz: number
  /** Unit horizontal travel direction: `+front` forward, `-front` reversing, and the way it really goes for a fast or a sliding car. */
  readonly mx: number
  readonly mz: number
  /** How much it rises over each cell it travels (its own pitch): where it is by the time it is somewhere else. */
  readonly climb?: number
  /** `+1` when moving along `+front`, `-1` when reversing along `-front` (maps vehicle-fixed side to travel frame). */
  readonly travelSign: 1 | -1
  /** Half-length along travel axis and half-width across travel axis (cells). */
  readonly hl: number
  readonly hw: number
  /** Non-negative rolling speed along `(mx, mz)` in cells/s. */
  readonly speed: number
  /** It goes sideways: which side of it is which says nothing about its way. */
  readonly slides?: boolean
  /** Places on the car to look for it by, when it does not lie along its way: 90 cm over its underside there. */
  readonly seen?: readonly Vec3[]
}

/** One walker's reaction to a nearby slow-rolling car: step clear of its corridor or wait at the edge. */
export interface RollingCarYield {
  readonly carId: number
  readonly action: 'step' | 'wait'
  /** Chosen escape/wait side in the vehicle's forward-right frame (`+1` vehicle right, `-1` vehicle left), stable across forward/reverse shifts. */
  readonly side: 1 | -1
  /** Unit step-aside direction in world XZ (`0, 0` when `action === 'wait'`). */
  readonly dirX: number
  readonly dirZ: number
  /** Yaw facing the car (`Math.atan2(dx, -dz)`). */
  readonly towardCar: number
  /** 0..1 proximity urgency (1 at the leading bumper, 0 at the lookahead edge). */
  readonly urgency: number
  /** Signed lateral clearance beyond `halfW + pedRadius` in world cells (`< 0` means inside the car's swept width). */
  readonly sideGap: number
  /** Car speed along its travel axis in world cells/s (10 cells/s = 1 m/s). */
  readonly speed: number
}

/** Computes a vehicle's geometric box center and `(hl, hw)` half-extents in world XZ (cells). */
export function vehicleBoxCenter(
  at: readonly [number, number, number],
  front: readonly [number, number, number],
  size: readonly [number, number, number],
  com?: readonly [number, number, number],
  frontAxis?: number,
): { cx: number; cy: number; cz: number; fx: number; fz: number; hl: number; hw: number } | null {
  const fl = Math.hypot(front[0], front[2])
  if (!(fl > 1e-4)) return null
  const fx = front[0] / fl, fz = front[2] / fl
  const rx = -fz, rz = fx // horizontal right = front × up
  let hl: number, hw: number, fwdShift = 0, latShift = 0
  if (com && frontAxis !== undefined) {
    const axis = frontAxis & 3
    const isX = axis < 2
    const length = isX ? size[0] : size[2]
    const width = isX ? size[2] : size[0]
    const comAlong = isX ? com[0] : com[2]
    const comAcross = isX ? com[2] : com[0]
    const frontExt = (axis & 1) === 0 ? length - comAlong : comAlong
    const rearExt = length - frontExt
    hl = length * 0.5
    hw = width * 0.5
    fwdShift = (frontExt - rearExt) * 0.5
    // Local +right for each front axis (`front × +y`): 0:+z, 1:-z, 2:-x, 3:+x.
    const rightSign = axis === 0 || axis === 3 ? 1 : -1
    latShift = (width * 0.5 - comAcross) * rightSign
  } else {
    hl = Math.max(size[0], size[2]) * 0.5
    hw = Math.min(size[0], size[2]) * 0.5
  }
  return {
    cx: at[0] + fx * fwdShift + rx * latShift,
    cy: at[1] - (com ? com[1] : size[1] * 0.5),
    cz: at[2] + fz * fwdShift + rz * latShift,
    fx,
    fz,
    hl,
    hw,
  }
}

/** Whether a car is judged by the way it goes and not by where its nose points: any fast one is, and one that slides as it
 * slows down still is (`was`), or somebody who runs from it would turn back into its way. It is over when the car goes the
 * way it points again, or all but stands. */
export function goesItsOwnWay(was: boolean, speed: number, goes: { readonly vx: number; readonly vz: number }, front: readonly [number, number, number]): boolean {
  if (speed > ROLL_YIELD_MAX_SPEED) return true
  const all = Math.hypot(goes.vx, goes.vz) * Math.hypot(front[0], front[2])
  return was && speed > SLIDE_STANDS && all > 0 && Math.abs(goes.vx * front[2] - goes.vz * front[0]) > SLIDE_OVER * all
}

/** Builds a `RollingCar` record if a driven vehicle is moving (or actively starting to roll under throttle).
 * Faster speeds are retained so `evaluateRollingCarYield` can hold an already-yielding walker at the edge
 * until an accelerating car finishes passing, while ignoring fresh cars above `ROLL_YIELD_MAX_SPEED`.
 * `goes` is how it really moves over the ground (cells/s), of one that is to be judged by that (`goesItsOwnWay`): in a slide
 * it does not go where its nose points, and it is as wide as it lies across its way (#1405). */
export function rollingCarOf(
  id: number,
  at: readonly [number, number, number],
  front: readonly [number, number, number],
  size: readonly [number, number, number],
  speed: number,
  go = 0,
  com?: readonly [number, number, number],
  frontAxis?: number,
  goes?: { readonly vx: number; readonly vz: number },
): RollingCar | null {
  if (!Number.isFinite(speed)) return null
  const box = vehicleBoxCenter(at, front, size, com, frontAxis)
  if (!box) return null
  const over = goes ? Math.hypot(goes.vx, goes.vz) : 0
  if (goes && over >= ROLL_YIELD_MIN_SPEED && Number.isFinite(over)) {
    const mx = goes.vx / over, mz = goes.vz / over, along = mx * box.fx + mz * box.fz, aside = mz * box.fx - mx * box.fz, across = Math.abs(aside)
    const lead = along >= 0 ? 1 : -1, right = aside >= 0 ? 1 : -1, rises = front[1] / Math.hypot(front[0], front[2])
    // Its corners, a fifth of the way in: the one that leads and the two beside it.
    const corner = (l: number, r: number): Vec3 => [
      box.cx + 0.8 * (box.fx * box.hl * l - box.fz * box.hw * r), box.cy + 0.8 * rises * box.hl * l + 9, box.cz + 0.8 * (box.fz * box.hl * l + box.fx * box.hw * r),
    ]
    return {
      id, cx: box.cx, cy: box.cy, cz: box.cz, mx, mz,
      climb: rises * along,
      travelSign: lead,
      hl: box.hl * Math.abs(along) + box.hw * across,
      hw: box.hl * across + box.hw * Math.abs(along),
      speed: over,
      slides: across > SLIDES,
      seen: [corner(lead, right), corner(lead, -right), corner(-lead, right)],
    }
  }
  const absSpd = Math.abs(speed)
  let travelSign: 1 | -1 = 1
  let effSpeed = absSpd
  if (absSpd >= ROLL_YIELD_MIN_SPEED) {
    travelSign = speed >= 0 ? 1 : -1
  } else if (Number.isFinite(go) && Math.abs(go) > 0.1) {
    travelSign = go >= 0 ? 1 : -1
    effSpeed = ROLL_YIELD_MIN_SPEED
  } else {
    return null
  }
  return {
    id,
    cx: box.cx,
    cy: box.cy,
    cz: box.cz,
    mx: box.fx * travelSign,
    mz: box.fz * travelSign,
    climb: front[1] / Math.hypot(front[0], front[2]) * travelSign,
    travelSign,
    hl: box.hl,
    hw: box.hw,
    speed: effSpeed,
  }
}

/**
 * Evaluates whether a pedestrian at `(px, py, pz)` (world cells) with intended walk velocity
 * `(wantVx, wantVz)` (cells/s) and radius `pedRadius` (cells) should step aside from or wait for any
 * slow-rolling car (#738). Uses hysteresis (`prevCarId`, `prevSide` in vehicle-fixed right frame,
 * `prevAction`) so walkers never flicker at corridor boundaries, reverse into the hull when a car shifts
 * between forward and reverse, or walk back into an accelerating car before it clears.
 */
export function evaluateRollingCarYield(
  px: number,
  py: number,
  pz: number,
  wantVx: number,
  wantVz: number,
  pedRadius: number,
  cars: readonly RollingCar[],
  prevCarId?: number,
  prevSide?: 1 | -1,
  prevAction?: 'step' | 'wait',
  probeClearance?: (px: number, py: number, pz: number, rx: number, rz: number, sign: 1 | -1) => number,
): RollingCarYield | null {
  let best: RollingCarYield | null = null
  let bestScore = -Infinity

  for (let i = 0; i < cars.length; i++) {
    const c = cars[i]
    const sameCar = prevCarId === c.id
    if (!sameCar && c.speed > ROLL_YIELD_MAX_SPEED) continue
    if (Math.abs(py - c.cy) > 28) continue
    const dx = px - c.cx, dz = pz - c.cz
    if (Math.abs(dx) > 95 || Math.abs(dz) > 95) continue

    const rx = -c.mz, rz = c.mx
    const along = dx * c.mx + dz * c.mz
    const across = dx * rx + dz * rz
    const bumperDist = along - c.hl
    const baseAhead = Math.max(
      ROLL_YIELD_MIN_AHEAD,
      Math.min(ROLL_YIELD_MAX_AHEAD, ROLL_YIELD_BASE_AHEAD_CELLS + c.speed * ROLL_YIELD_LOOKAHEAD_S),
    )
    const aheadPad = sameCar ? 8 : 0

    if (along < -c.hl - (sameCar ? 2 : 0)) continue
    if (bumperDist > baseAhead + aheadPad + 8) continue

    const corridorHalfW = c.hw + pedRadius + ROLL_YIELD_RADIUS_PAD
    const stepExitHalfW = corridorHalfW + ROLL_YIELD_STEP_EXIT_PAD
    const absAcross = Math.abs(across)
    const sideGap = absAcross - (c.hw + pedRadius)
    const towardCar = Math.atan2(c.cx - px, -(c.cz - pz))
    const urgency = Math.max(0, Math.min(1, 1 - Math.max(0, bumperDist) / Math.max(1, baseAhead)))

    // If a car the walker was already yielding to accelerates past `ROLL_YIELD_RELEASE_SPEED`:
    // hold a walker who is already clear of the car's width in `wait` until it passes (so route pull
    // never walks them back into the side of the accelerating car), but let a still-in-path walker be struck.
    if (sameCar && c.speed > ROLL_YIELD_RELEASE_SPEED) {
      if (absAcross >= c.hw + pedRadius + 1.5 && absAcross < corridorHalfW + ROLL_YIELD_WAIT_BAND + 6 && along >= -c.hl - 4) {
        const sideInTravel: 1 | -1 = across >= 0 ? 1 : -1
        const score = 100 + urgency * 50 - absAcross
        if (score > bestScore) {
          bestScore = score
          best = { carId: c.id, action: 'wait', side: (sideInTravel * c.travelSign) as 1 | -1, dirX: 0, dirZ: 0, towardCar, urgency, sideGap, speed: c.speed }
        }
      }
      continue
    }

    const wasStepping = sameCar && prevAction === 'step'
    const inCorridor = wasStepping
      ? (absAcross < stepExitHalfW && bumperDist <= baseAhead + aheadPad && along >= -c.hl)
      : (absAcross < corridorHalfW && bumperDist <= baseAhead && along >= -c.hl + 2)

    if (inCorridor) {
      const needPlus = stepExitHalfW - across
      const needMinus = stepExitHalfW + across
      const clearPlus = probeClearance ? probeClearance(px, py, pz, rx, rz, 1) : 24
      const clearMinus = probeClearance ? probeClearance(px, py, pz, rx, rz, -1) : 24
      const reqPlus = Math.min(needPlus, 18)
      const reqMinus = Math.min(needMinus, 18)

      // Map stored vehicle-fixed `prevSide` into the current travel frame (`±rx, ±rz`) so shifting
      // between forward and reverse keeps the walker stepping away on the same world-space side. (Not in a slide: its nose
      // turns past square to its way, and the side they are on already is the one to go on to.)
      const prevTravelSide: 1 | -1 | undefined =
        sameCar && !c.slides && (prevSide === 1 || prevSide === -1) ? ((prevSide * c.travelSign) as 1 | -1) : undefined
      // Only consider switching to the opposite side when ahead of the leading bumper; alongside the
      // hull (`bumperDist < 0`), crossing to the other side would route directly through the car.
      const alongsideHull = bumperDist < 0
      const sideOfHull: 1 | -1 = across >= 0 ? 1 : -1

      let sideInTravel: 1 | -1
      if (alongsideHull) {
        sideInTravel = sideOfHull
      } else if (prevTravelSide !== undefined) {
        const curClear = prevTravelSide > 0 ? clearPlus : clearMinus
        const altClear = prevTravelSide > 0 ? clearMinus : clearPlus
        sideInTravel = curClear < 6 && altClear >= 12 ? (prevTravelSide > 0 ? -1 : 1) : prevTravelSide
      } else if (clearPlus < reqPlus && clearMinus >= reqMinus) {
        sideInTravel = -1
      } else if (clearMinus < reqMinus && clearPlus >= reqPlus) {
        sideInTravel = 1
      } else if (absAcross >= 3.5) {
        sideInTravel = sideOfHull
      } else {
        const latWant = wantVx * rx + wantVz * rz
        if (Math.abs(latWant) > 1.5) sideInTravel = latWant >= 0 ? 1 : -1
        else sideInTravel = sideOfHull
      }

      const chosenClear = sideInTravel > 0 ? clearPlus : clearMinus
      // Alongside the hull, already outside the car body, with a wall blocking further outward step:
      // hold still at the wall until the car finishes passing rather than pressing into the wall or car.
      if (alongsideHull && absAcross >= c.hw + pedRadius && chosenClear < 6) {
        const score = 100 + urgency * 50 - absAcross
        if (score > bestScore) {
          bestScore = score
          best = { carId: c.id, action: 'wait', side: (sideInTravel * c.travelSign) as 1 | -1, dirX: 0, dirZ: 0, towardCar, urgency, sideGap, speed: c.speed }
        }
        continue
      }
      let dirX = rx * sideInTravel
      let dirZ = rz * sideInTravel
      if (chosenClear < 6 && bumperDist > -2) {
        // Both lateral sides are tight (e.g. a recessed doorway): back away along car travel instead of pressing into a wall.
        dirX = dirX * 0.35 + c.mx
        dirZ = dirZ * 0.35 + c.mz
      } else if (bumperDist >= -2 && bumperDist < 14) {
        // Arc slightly forward-outward around the approaching bumper corner so walkers never skim straight across it.
        dirX += c.mx * 0.25
        dirZ += c.mz * 0.25
      }
      const dl = Math.hypot(dirX, dirZ) || 1
      dirX /= dl
      dirZ /= dl

      // Stepping out of a direct path always outranks merely waiting for another car.
      const score = 1000 + urgency * 100 - Math.max(0, bumperDist)
      if (score > bestScore) {
        bestScore = score
        best = { carId: c.id, action: 'step', side: (sideInTravel * c.travelSign) as 1 | -1, dirX, dirZ, towardCar, urgency, sideGap, speed: c.speed }
      }
      continue
    }

    const waitMaxAcross = corridorHalfW + ROLL_YIELD_WAIT_BAND + (sameCar ? 6 : 0)
    if (absAcross < waitMaxAcross && along >= -c.hl - 4) {
      const sideInTravel: 1 | -1 = across >= 0 ? 1 : -1
      const towardCorridor = -sideInTravel * (wantVx * rx + wantVz * rz)
      const shouldWait = wasStepping
        ? (absAcross < stepExitHalfW + 4 && bumperDist <= baseAhead + aheadPad)
        : (sameCar && prevAction === 'wait')
          ? (towardCorridor > 0.5 || (absAcross < stepExitHalfW + 2 && bumperDist <= baseAhead))
          : (towardCorridor > 2.0)

      if (shouldWait) {
        const score = 100 + urgency * 50 - absAcross
        if (score > bestScore) {
          bestScore = score
          best = { carId: c.id, action: 'wait', side: (sideInTravel * c.travelSign) as 1 | -1, dirX: 0, dirZ: 0, towardCar, urgency, sideGap, speed: c.speed }
        }
      }
    }
  }

  return best
}

/** Seconds before a car at speed would reach them that somebody facing it sees it coming, and that somebody with their back
 * to it hears it. */
export const THREAT_SEEN_S = 1.5, THREAT_HEARD_S = 0.9
/** The quickest and the slowest to act once they know (seconds). */
export const THREAT_REACT_S = [0.18, 0.42] as const
/** How far past the car's side (cells) a pass is worth a look, makes them flinch, and is too near to stand there. */
export const THREAT_LOOK = 25, THREAT_FLINCH = 12, THREAT_IN_PATH = 5
/** How long they watch it go before they walk on (seconds). */
export const THREAT_WATCH_S = 0.9
/** How fast somebody gets out of the way: at first, at most (cells/s), and how quickly it builds up (cells/s²). */
export const ESCAPE_FROM = 14, ESCAPE_MOST = 42, ESCAPE_PUSH = 110
/** How quickly they pull up once they are clear (cells/s²): with room to run it out, and at a wall or the edge of the road. */
export const ESCAPE_EASE = 60, ESCAPE_STOP = 170
/** Clear of it but still in the road, with its edge in reach, they go on to it this fast (cells/s). */
export const ESCAPE_ON = 20

/** How far (cells) one clearance probe is sure to reach. */
const PROBE_REACH = 18

/** How much room (cells) there has to be ahead for them to go on to the edge of the road. */
const ESCAPE_EDGE = 12

/** What one walker knows of the cars coming at speed, kept from frame to frame. */
export interface CarThreatState {
  /** The car they mind most. */
  carId: number
  /** When that one was last a threat (seconds). */
  last: number
  /** When they set off out of its way (NaN: they have not), how fast they went then, and to which side of its travel. */
  away: number
  from: number
  side: 1 | -1
  /** They stopped short of it, or got out of its way: they watch it go before they walk on. */
  minded: boolean
  /** The way out they last took and how fast, to run the last step out (world XZ, cells/s). */
  dirX: number
  dirZ: number
  pace: number
  /** Every car at speed they know of: since when, when it was last near enough to mind, and whether they have acted on it. */
  known: { id: number; since: number; last: number; acted: boolean }[]
}

export interface CarThreat {
  readonly carId: number
  /** `look`: the head turns and they walk on. `flinch`: it passes close, and they stop short of it. `escape`: they are in
   * its path and get out. `watch`: they are clear of it, or it has gone by. */
  readonly stage: 'look' | 'flinch' | 'escape' | 'watch'
  /** They ran for it. */
  readonly ran: boolean
  /** Which way out, in world XZ, and how fast (cells/s). */
  readonly dirX: number
  readonly dirZ: number
  readonly pace: number
  readonly towardCar: number
  /** Seconds until it is level with them (below 0: since it went by), and how far past its side they would be then
   * (cells, below 0: hit). */
  readonly seconds: number
  readonly gap: number
  readonly speed: number
}

/** Seconds until `c` is level with somebody at `(px, pz)`, and how far they are to the right of its middle. */
const comingTo = (c: RollingCar, px: number, pz: number): { seconds: number; ahead: number; side: number } => {
  const dx = px - c.cx, dz = pz - c.cz, ahead = dx * c.mx + dz * c.mz - c.hl
  return { seconds: Math.max(0, ahead) / c.speed, ahead, side: -dx * c.mz + dz * c.mx }
}

/** What a walker does about a car that comes faster than they would politely let by (`evaluateRollingCarYield`): from when
 * it would be level with them and how far from its side their own walk has them by then. `nerve` (0..1) is how quick this
 * person is, `sight` whether nothing solid stands between them and a car they have not acted on yet, `road` whether cars
 * drive at a place: they would rather get off it than further into it.
 * Nobody is kept safe by it: whoever has too little time or room is still in the way, and is hit. */
export function evaluateCarThreat(
  px: number, py: number, pz: number,
  vx: number, vz: number,
  yaw: number,
  radius: number,
  nerve: number,
  cars: readonly RollingCar[],
  now: number,
  dt: number,
  state: CarThreatState | undefined,
  probeClearance?: (px: number, py: number, pz: number, rx: number, rz: number, sign: 1 | -1) => number,
  sight?: (car: RollingCar) => boolean,
  road?: (x: number, z: number) => boolean,
): { threat: CarThreat; state: CarThreatState } | null {
  /** How fast somebody who is clear of it goes on: the run is run out over the room there is, and never into the road. */
  const onwards = (s: CarThreatState): number => {
    const { dirX, dirZ, pace } = s
    if (!(pace > 0)) return 0
    const room = probeClearance ? probeClearance(px, py, pz, dirX, dirZ, 1) : 0, here = road?.(px, pz) ?? false
    if (here && room >= ESCAPE_EDGE && !road!(px + dirX * room, pz + dirZ * room)) return Math.max(ESCAPE_ON, pace - ESCAPE_EASE * dt)
    const clear = !here && !road?.(px + dirX * 15, pz + dirZ * 15)
    const stop = clear ? Math.max(ESCAPE_EASE, Math.min(ESCAPE_STOP, pace * pace / (2 * Math.max(0.1, room - radius)))) : ESCAPE_STOP
    return Math.max(0, pace - stop * dt)
  }
  const known = (state?.known ?? []).filter((k) => now - k.last <= THREAT_WATCH_S)
  const reacts = THREAT_REACT_S[1] + (THREAT_REACT_S[0] - THREAT_REACT_S[1]) * nerve
  let car: RollingCar | null = null, worst = -1, soonest = Infinity, across = 0, gap = 0, along = 0
  for (const c of cars) {
    let knows = known.find((k) => k.id === c.id)
    if (c.speed <= ROLL_YIELD_MAX_SPEED && !(knows && c.speed > VEHICLE_IMPACT_SPEED)) continue
    const { seconds, ahead, side } = comingTo(c, px, pz)
    if (ahead < -2 * c.hl - 2) continue
    // On their level where it is, or where its slope has it when it reaches them: a street, not the deck above it.
    if (Math.min(Math.abs(py - c.cy), Math.abs(py - c.cy - (c.climb ?? 0) * (ahead + c.hl))) > 28) continue
    const dx = px - c.cx, dz = pz - c.cz
    const facing = -Math.sin(yaw) * dx + Math.cos(yaw) * dz > -0.2 * Math.hypot(dx, dz)
    if (seconds > (facing ? THREAT_SEEN_S : THREAT_HEARD_S) + (knows ? 0.4 : 0)) continue
    const mine = state?.carId === c.id, running = mine && !Number.isNaN(state!.away)
    const beside = Math.abs(side) - c.hw - radius
    let past = beside
    if (!running) {
      // Their own walk counts: out of its way in good time, they just walk on, and in front of it they stop short.
      const then = side + (vz * c.mx - vx * c.mz) * seconds, by = Math.abs(then) - c.hw - radius
      past = beside < THREAT_IN_PATH ? (by >= THREAT_FLINCH ? by : Math.min(beside, by))
        : side * then < 0 && by < THREAT_FLINCH ? THREAT_IN_PATH : Math.max(THREAT_IN_PATH, by)
    }
    if (past > THREAT_LOOK) continue
    if (!knows) {
      if (sight && !sight(c)) continue
      known.push(knows = { id: c.id, since: now, last: now, acted: false })
    }
    knows.last = now
    // One that would hit them before one that passes close, that before one they are clear of, and of two alike the sooner
    // one. Until they have taken it in, any car is one to look at, and they go on with what they were doing.
    let bad = now - knows.since < reacts ? 0 : past < THREAT_IN_PATH + (running ? 3 : 0) ? 3 : past < THREAT_FLINCH ? 2 : running ? 1 : 0
    // Gone behind something solid while they took it in, it is one to look for and not yet one to run from.
    if (bad && !knows.acted) {
      if (sight && !sight(c)) bad = 0
      else knows.acted = true
    }
    if (bad < worst || bad === worst && seconds >= soonest) continue
    car = c; worst = bad; soonest = seconds; across = side; gap = past; along = ahead
  }
  if (!car) {
    // Only somebody who had to do something about it stands and looks after it.
    if (!state?.minded || now - state.last > THREAT_WATCH_S) return null
    const gone = cars.find((c) => c.id === state.carId)
    if (!gone) return null
    const towardCar = Math.atan2(gone.cx - px, -(gone.cz - pz)), slows = { ...state, known, pace: onwards(state) }
    return { state: slows, threat: { carId: gone.id, stage: 'watch', ran: !Number.isNaN(state.away), dirX: slows.dirX, dirZ: slows.dirZ, pace: slows.pace, towardCar, seconds: state.last - now, gap: Infinity, speed: gone.speed } }
  }
  const { id } = car
  // From one car to the next they go on as fast as they were going.
  const next: CarThreatState = state?.carId === id ? { ...state, known, last: now }
    : { carId: id, last: now, away: NaN, from: 0, side: across < 0 ? -1 : 1, minded: false, dirX: state?.dirX ?? 0, dirZ: state?.dirZ ?? 0, pace: state?.pace ?? 0, known }
  const rx = -car.mz, rz = car.mx, towardCar = Math.atan2(car.cx - px, -(car.cz - pz))
  const away = !Number.isNaN(next.away)
  const base = { carId: id, towardCar, seconds: soonest, gap, speed: car.speed, ran: away }
  if (!worst) {
    next.pace = next.minded ? onwards(next) : 0
    return { state: next, threat: { ...base, dirX: next.dirX, dirZ: next.dirZ, pace: next.pace, stage: next.minded ? 'watch' : 'look' } }
  }
  next.minded = true
  // Clear of it by a step more than it took to set off, they pull up and look.
  if (gap >= THREAT_IN_PATH + (away ? 3 : 0)) {
    next.pace = onwards(next)
    return { state: next, threat: { ...base, dirX: next.dirX, dirZ: next.dirZ, pace: next.pace, stage: away ? 'watch' : 'flinch' } }
  }
  if (!away) {
    next.away = now
    next.from = Math.max(ESCAPE_FROM, next.pace)
    const need = car.hw + radius + THREAT_IN_PATH
    const far = (sign: 1 | -1): number => need - across * sign
    /** Whether there is room to get clear on that side: no wall, and not into the way of another car. */
    const open = (sign: 1 | -1): boolean => {
      const on = far(sign), x = px + rx * sign * on, z = pz + rz * sign * on
      // (A probe reaches some way, and the far side of a car's path is further than that.)
      for (let d = 0; probeClearance && d < on; d += PROBE_REACH) {
        if (probeClearance(px + rx * sign * d, py, pz + rz * sign * d, rx, rz, sign) < Math.min(on - d, PROBE_REACH)) return false
      }
      return !cars.some((c) => {
        if (c === car || c.speed <= ROLL_YIELD_MAX_SPEED || Math.abs(py - c.cy) > 28) return false
        const to = comingTo(c, x, z)
        return to.ahead > -2 * c.hl && to.seconds < THREAT_SEEN_S && Math.abs(to.side) < c.hw + radius + THREAT_IN_PATH
      })
    }
    /** Whether that side ends off the road, and they are there before it comes. */
    const safe = (sign: 1 | -1): boolean => !road!(px + rx * sign * far(sign), pz + rz * sign * far(sign)) && far(sign) < ESCAPE_MOST * (soonest - 0.3)
    // The near side, or the one they are walking to already, unless only the other one is open, or the near one is more
    // road and the other is not.
    const near: 1 | -1 = across + 0.3 * (vx * rx + vz * rz) < 0 ? -1 : 1, other: 1 | -1 = near < 0 ? 1 : -1
    next.side = open(other) && (!open(near) || road !== undefined && !safe(near) && safe(other)) ? other : near
  }
  // Beside it already, the only way is out from its side.
  const side = along < 0 ? (across < 0 ? -1 : 1) : next.side
  const on = along > 0 ? 0.2 : 0, length = Math.hypot(1, on)
  next.dirX = (rx * side + car.mx * on) / length
  next.dirZ = (rz * side + car.mz * on) / length
  // Nobody is off at full speed with their back to the way out: the body comes round as they push off.
  const faces = Math.sin(yaw) * next.dirX - Math.cos(yaw) * next.dirZ
  next.pace = Math.min(ESCAPE_MOST, next.from + ESCAPE_PUSH * (now - next.away)) * Math.max(0.2, Math.min(1, 0.6 + 0.6 * faces))
  return { state: next, threat: { ...base, stage: 'escape', dirX: next.dirX, dirZ: next.dirZ, pace: next.pace } }
}

/** How hard that makes them flinch (0..1): from a glance, not at all. */
export function carThreatFlinch(threat: CarThreat | null): number {
  if (!threat || threat.stage === 'look') return 0
  if (threat.stage === 'escape') return 0.85
  // Whoever ran is done with it. Whoever stood stays braced until it is by, and lets go over a third of a second.
  if (threat.stage === 'watch') return threat.ran ? 0 : threat.seconds < 0 ? 0.45 * Math.max(0, 1 + threat.seconds / 0.35) : 0.45
  // A close pass: the nearer and the sooner, the harder.
  return threat.seconds < 0.7 ? 0.3 + 0.32 * Math.max(0, Math.min(1, 1 - (threat.gap - THREAT_IN_PATH) / (THREAT_FLINCH - THREAT_IN_PATH))) : 0
}

/** Clip the path of the pedestrian's centre in the moving car's local frame against its three slabs.
 * Expand each slab by the projection of an upright pedestrian capsule onto that axis. */
function touches(at: Person['at'], body: Pick<Born, 'com' | 'size'>, motion: Motion, axes0: Vec3[], axes1: Vec3[]): boolean {
  const x0 = at[0] - motion.fromPos[0], y0 = at[1] + MID_HEIGHT - motion.fromPos[1], z0 = at[2] - motion.fromPos[2]
  const x1 = at[0] - motion.toPos[0], y1 = at[1] + MID_HEIGHT - motion.toPos[1], z1 = at[2] - motion.toPos[2]
  let enter = 0, leave = 1
  for (let i = 0; i < 3; i++) {
    const a = axes0[i], b = axes1[i]
    const from = body.com[i] + x0 * a[0] + y0 * a[1] + z0 * a[2]
    const to = body.com[i] + x1 * b[0] + y1 * b[1] + z1 * b[2]
    const pad = RADIUS + (MID_HEIGHT - RADIUS) * Math.max(Math.abs(a[1]), Math.abs(b[1]))
    const lo = -pad, hi = body.size[i] + pad
    if (Math.max(from, to) < lo || Math.min(from, to) > hi) return false
    if (to === from) continue
    const t0 = (lo - from) / (to - from), t1 = (hi - from) / (to - from)
    enter = Math.max(enter, Math.min(t0, t1))
    leave = Math.min(leave, Math.max(t0, t1))
    if (enter > leave) return false
  }
  return true
}

export function strikePedestrians(body: Pick<Born, 'com' | 'size'>, motion: Motion, seconds: number,
  people: Iterable<Person>, hit: (person: Person, impulse: Vec3) => void): void {
  if (!(seconds > 0)) return
  const dx = motion.toPos[0] - motion.fromPos[0], dy = motion.toPos[1] - motion.fromPos[1], dz = motion.toPos[2] - motion.fromPos[2]
  const distance = Math.hypot(dx, dz), speed = distance / seconds
  if (speed < VEHICLE_IMPACT_SPEED || Math.hypot(distance, dy) > AHEAD_SPEED * seconds) return
  const start = quatToAxes(motion.fromRot), end = quatToAxes(motion.toRot)
  const axes0 = [start.right, start.up, start.back], axes1 = [end.right, end.up, end.back]
  // Transfer 55 kg at the car's road speed, capped at 6 m/s; even a slow hit exceeds the solver's knockdown impulse.
  const push = 55 * Math.min(speed, 60)
  const impulse: Vec3 = [push * dx / distance, push * 0.15, push * dz / distance]
  for (const p of people) {
    if (!p.inCar && touches(p.at, body, motion, axes0, axes1)) hit(p, impulse)
  }
}
