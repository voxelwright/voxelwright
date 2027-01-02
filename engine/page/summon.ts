// Instant street-level car summon (G key on foot): finds the nearest clear street asphalt spot within ~60 m at true
// street level (never on a building roof) and delivers the chosen release car (a sculpted car, #2239) aligned with the
// road, capping to 1 unmounted summoned car so it never leaks bodies.
import { huskStreet } from './husk-car.ts'
import { expectModel } from './husk-residency.ts'
import { actions } from './actions.ts'
import { enterBearing, type Bearing } from './hud-enter.ts'
import { fleetModels, meshFleet } from './valet-models.ts'
import type { Starter } from './driver.ts'
import { headingOf, LEFT_NEAR } from './homecoming.ts'
import { coatOf, type Coat, type Respray } from './paint.ts'
import { POLISHED } from './spells.ts'
import type { Living, Making, Thing } from './living.ts'
import { parked, roadUnder, STEEPEST, type Spot } from './living/parked.ts'
import { BRONZE_WHEELS } from './living/rims.ts'
import type { Hud, Notice } from './hud.ts'
import type { Street } from './street-api.ts'

export interface SummonLand {
  ground_at(x: number, z: number): number
  feet_at(x: number, z: number): number
  top_at(x: number, z: number): number
  world_kind(x: number, y: number, z: number): number
}

export interface SummonOptions {
  /** In a shared world its valet brings the car (#2447, rules/valet.ts): it is told the clear places near the player, nearest first, and picks one that is free there. */
  shared?: boolean
  event?(kind: 'summon' | 'summon_result', data?: Record<string, unknown>): void
  introGate?(): boolean
  /** A street release can only draw models active in its sculpted pass. */
  requireSculpted?: boolean
  land: SummonLand
  alive: Living
  hud: Hud
  /** Current player anchor in 10 cm world cells (feet if on foot, else camera pose) and facing yaw (0 = North/-z). */
  origin(): { x: number; z: number; yaw: number }
  /** The camera (cells) and the way it looks (0 = North/-z), which stands behind and beside the player: what "straight ahead" is said from. Without one, `origin`. */
  eye?(): Look
  /** Optional street life graph for instant road-aligned placement in SF pilot squares. */
  street(): Street | null
  /** Optional citywide OSM street ways lookup (bay.ts `names`) for all 155 squares of San Francisco. */
  ways?(at: readonly [number, number], radius: number): Promise<{ ways: { line: readonly (readonly [number, number])[] }[] }[]>
  /** Loads the requested street or courier model with its original handling and cabin; `paint` is a kind whose colour its paint takes, and a `matte` one does not shine. */
  loadFleetCar(model: keyof typeof fleetModels, paint?: number, matte?: boolean, respray?: { hex?: string | null; finish?: number | null }): Promise<Omit<Making, 'low'>>
}

/**
 * A car to make again (#711): the garage's (a model and a colour), or a street model in the paint word it was drawn
 * in; `respray` is the coat a garage sprayed it since (paint.ts `coatOf`), which it wears instead.
 */
export type Remade = ({ model: CarModel; color: keyof typeof carColors } | { model: keyof typeof fleetModels; coat?: number }) & { respray?: Coat; rims?: 'bronze'; bareMounts?: boolean }

export interface CarSummon {
  readonly models: readonly string[]
  readonly failure: string | null
  summon(choice?: CarChoice): Promise<Thing | null>
  /**
   * Makes the player's last car again and parks it (#711, homecoming.ts): where it was `left` (cells, facing 0 north)
   * when that is clear street within `near` of `by`, else at the kerb nearest `by` (a few metres off, as `summon`
   * does). It becomes the one car this keeps (`car`). Quiet: no notice. Null if it could not be made or parked.
   */
  restore(car: Remade, by: { x: number; z: number; /** The way the player faces (summon's heading): a kerb in front of them is chosen over one behind. */ ahead?: number }, left?: { x: number; z: number; yaw: number }, near?: number): Promise<Thing | null>
  /**
   * Makes the player's car again in a garage (#711, garages.ts): `car` in its paint, standing `at` (cells, `y` the
   * floor's top, facing `yaw`, 0 north), as the one car this keeps. `swap` is called once it is made and before the
   * old car (`old`, and the car this kept) goes: the player gets out of it there. Null if it could not be made.
   * With `keep` it is a showroom car instead: the kept car stays, and a summon on its way is not cancelled.
   */
  remake(car: Remade, at: { x: number; y: number; z: number; yaw: number }, old?: Thing | null, swap?: () => void, keep?: boolean): Promise<Thing | null>
  /**
   * Brings a car out to be looked at (an Auto Store's showroom, #1088): parked along the shop front `front` (cells,
   * facing `nx, nz` into the street) on its own side of the road, else at the nearest clear kerb, and returned with
   * where it stands (`y` the road's top, facing `yaw`, 0 north) so `remake` can put another in its place. It is not
   * the player's: the car this keeps stays where it is. Null if it could not be made or parked.
   */
  showcase(car: Remade, front: Front): Promise<Shown | null>
  /** Makes a car shown by `showcase` the one this keeps: the player took it. The car kept before goes. */
  adopt(thing: Thing): void
  /** Loads and caches the default selection's car on an idle tick. */
  prewarm(): void
  /** Each frame, once it is known which car F is for and where the camera is: the delivery notice says which way the car is now, and goes once it is got into, taken or lost. Nothing is asked with no such notice. */
  sync(): void
  clear(): void
  readonly car: Thing | null
}

export const carModels = fleetModels
export const carColors = { Red: 20, Blue: 180, Green: 100, White: 1, Silver: 5 } as const
export type CarModel = keyof typeof carModels | Starter
export interface CarChoice { model: CarModel; rims?: 'bronze'; color: keyof typeof carColors; /** A bought car's own coat, worn instead of `color`. */ respray?: Respray }
/** A shop front (cells), facing `nx, nz` out into its street. */
export interface Front { x: number; z: number; nx: number; nz: number }
/** A car brought out to be looked at, and where it stands (cells, facing 0 north). */
export interface Shown { thing: Thing; at: { x: number; y: number; z: number; yaw: number } }
export { BRONZE_WHEELS }

/** A place found for a car, and whether the street there is steep: a flatter one about as near is taken before it. */
interface Found extends Spot { steep: boolean }
/** Rise over run up to which a street is not steep, and how much further off a flatter place may be to be taken before a steep one (cells). */
const FLAT = 1 / 5.5, FLATTER = 60

/** How long the notice of a delivered car is up at most (ms): the car may be behind the player, and is a few metres' walk (#3216). */
const TOLD_MS = 20_000
/** The ways it may be from the camera, a quarter turn each, clockwise from ahead, and how far past a quarter's edge a turn goes before the words change (radians). */
const WAYS = ['ahead', 'on your right', 'behind you', 'on your left'] as const, EDGE = Math.PI / 18
/**
 * It is straight ahead once the middle of the picture comes within `in` of its own middle, until that is over `out` from it:
 * shares of half its breadth, the narrowest it is seen, so the middle stays nearer to it than to the next car of a row, in
 * bays too. Far off that is too little for a hand to hold: with under `hold` (radians) between the two it is `ahead`, no
 * more, and that within the angles of `far`.
 */
const STRAIGHT = { in: 0.5, out: 0.85, hold: Math.PI / 240, far: { in: Math.PI / 90, out: Math.PI / 51 } }

/** Where the picture is drawn from: the eye (cells), which way it looks (0 = North/-z), and how far from the middle of the picture a place is, 1 at its edge, Infinity behind the eye. */
export interface Look { x: number; z: number; yaw: number; out?(at: readonly number[]): number }
/** The look of a view `aspect` times as wide as it is high. */
export const lookOf = (v: { readonly eye: readonly number[]; readonly forward: readonly number[]; readonly right: readonly number[]; readonly up: readonly number[]; readonly tanHalf: number }, aspect: number): Look => ({
  x: v.eye[0]!, z: v.eye[2]!, yaw: Math.atan2(v.forward[0]!, -v.forward[2]!),
  out(at) {
    const along = (way: readonly number[]) => way[0]! * (at[0]! - v.eye[0]!) + way[1]! * (at[1]! - v.eye[1]!) + way[2]! * (at[2]! - v.eye[2]!), deep = along(v.forward)
    return deep <= 1 ? Infinity : Math.max(Math.abs(along(v.right)) / aspect, Math.abs(along(v.up))) / deep / v.tanHalf
  },
})
/** Further from where it was set down than this (cells), somebody has driven or pushed it off. */
const DRIVEN_OFF = 80
/** The furthest off a valet sets a car down, and some (cells): a place beyond it is not its own yet. */
const NEARBY = 1000

/**
 * What the notice says: the way to the car, or with none that it is this one, and how to get in. The way names no key:
 * F is for whatever car is in reach, and while this line is up that is another one or none (#3216).
 */
export const deliveredSaid = (name: string, way: string | null, how: string) => way ? `Your ${name} is ${way}` : `This is your ${name}: ${how}`
/** A key that orders a car, pressed: held down it repeats, and after a greeting those repeats come here (#3216). */
export const summonKey = (order: () => void) => (e?: { repeat?: boolean }) => { if (!e?.repeat) order() }

export const defaultCar: CarChoice = { model: 'saloon', color: 'Red' }

const noModels: readonly string[] = []
const failures = {
  intro_gate: 'Finish the introduction to use Valet.',
  already_riding: 'Get out first to request a car.',
  busy: 'Valet is still preparing your car.',
  cooldown: 'Wait a moment and try again.',
  model_not_drawable: 'Car unavailable. Choose another in Valet.',
  load_failed: 'Car couldn’t load. Try again.',
  upload_failed: 'Car couldn’t load. Try another in Valet.',
  no_landing_spot: 'No space nearby. Try a clearer street.',
  staging_failed: 'Couldn’t park here. Try another spot.',
  timeout: 'Valet took too long. Try again.',
  cancelled: 'Request cancelled.',
  /** A shared world's valet said why itself. */ refused: 'Valet can’t come right now. Try again.',
}
type SummonFailure = keyof typeof failures

export function createCarSummon(opts: SummonOptions): CarSummon {
  // Keep one sculpt, including an in-flight prewarm, regardless of how many paints the player tries.
  let cached: { key: string; data: Promise<Omit<Making, 'low'>> } | null = null
  let active: Thing | null = null
  let generation = 0
  let busy = false
  let failure: string | null = null
  // The live pass publishes streetSculptIds for the current release, device and URL overrides.
  const models = () => {
    const ids = huskStreet()?.sculptedModels
    return ids ? (ids.length ? ids : noModels) : opts.requireSculpted ? noModels : meshFleet
  }
  let lastAt = -Infinity
  /** The notice of the car just delivered: where the car was set down, and which way it was last said to be. */
  let delivery: { notice: Notice | null; car: Thing; from: readonly number[] | null; way: number; middle: boolean; close: boolean; seen: boolean; behind: boolean; side?: Bearing } | null = null

  const dismissNotice = () => {
    const d = delivery
    delivery = null
    d?.notice?.()
  }
  /** What the notice says now; the rest is how it was last seen, for the words to change only some way past an edge. Null once there is no such car to walk to. */
  const deliveredWords = (d: NonNullable<typeof delivery>): string | null => {
    // (In a shared world a car whose body changes is a new thing with the same record.)
    const { ref } = d.car
    if (!d.car.alive && ref) d.car = opts.alive.things.find((t) => t.ref === ref && t.alive) ?? d.car
    if (!d.car.alive || d.car.state?.wrecked || opts.alive.company?.(d.car).some((p) => p.seat === 'driver')) return null
    const o = opts.origin(), eye: Look = opts.eye?.() ?? o, where = opts.alive.where(d.car), at = where?.at ?? null
    // (A shared world's car may be known before its place is.)
    if (at && !d.from && Math.hypot(at[0] - o.x, at[2] - o.z) < NEARBY) d.from = [...at]
    if (at && d.from && Math.hypot(at[0] - d.from[0], at[2] - d.from[2]) > DRIVEN_OFF) return null
    const pad = typeof document !== 'undefined' && document.documentElement.dataset?.input === 'pad'
    const how = !pad && isTouch() ? 'tap the wheel' : `press ${pad ? '△ / Y' : actions.glyph('vehicle', 'keyboard')}`, name = (d.car.name || 'car').slice(0, 32)
    // The car F is for just now, by the prompt's own rule: beside another like it the notice goes on pointing to this one.
    // (F gets them into one right behind them too, and the way to it is still worth more than the key, #3331.)
    if (opts.alive.near === d.car) {
      const { size, motor } = d.car, alongX = motor.front < 2, mid = opts.alive.placeLocal?.(d.car, [size[0] / 2, size[1] / 2, size[2] / 2]) ?? at ?? [0, 0, 0]
      d.side = where ? enterBearing([o.x, 0, o.z], Math.sin(eye.yaw), -Math.cos(eye.yaw), { x: mid[0], y: 0, z: mid[2], fx: where.front[0], fz: where.front[2], halfLong: size[alongX ? 0 : 2] / 2, halfWide: size[alongX ? 2 : 0] / 2 }, d.side) : 'ahead'
      if (d.side !== 'behind') return deliveredSaid(name, null, how)
    } else d.side = undefined
    let way = 'nearby'
    if (!at) { d.way = -1; d.middle = false }
    if (at && where && d.from) {
      const off = (from: { x: number; z: number }) => Math.atan2(at[0] - from.x, from.z - at[2]) - eye.yaw
      const turned = (of: number, from = 0) => Math.atan2(Math.sin(of - from), Math.cos(of - from))
      // Behind the player it may still be before the camera, or under it: then the way is from the player.
      const mine = turned(off(o))
      d.behind = Math.abs(mine) > Math.PI / 2 - (d.behind ? EDGE : 0)
      const side = d.behind ? mine : turned(off(eye))
      if (d.way < 0 || Math.abs(turned(side, d.way * Math.PI / 2)) > Math.PI / 4 + EDGE) d.way = (Math.round(side / (Math.PI / 2)) + 4) % 4
      way = WAYS[d.way]!
      const { size, motor } = d.car, half = Math.atan(size[motor.front < 2 ? 2 : 0] / 2 / Math.max(1, Math.hypot(at[0] - eye.x, at[2] - eye.z)))
      // (A tenth more to begin than to go on, here and at the edge of the picture.)
      d.close = half * (STRAIGHT.out - STRAIGHT.in) > STRAIGHT.hold * (d.close ? 1 : 1.1)
      d.seen = (eye.out?.(at) ?? 0) < (d.seen ? 1 : 0.9)
      const edge = d.middle ? 'out' : 'in'
      d.middle = d.way === 0 && Math.abs(side) < (d.close ? half * STRAIGHT[edge] : STRAIGHT.far[edge])
      if (d.way === 0 && !d.middle) way = `ahead, to the ${side > 0 ? 'right' : 'left'}`
      else if (d.middle && d.close && d.seen) way = 'straight ahead'
    }
    return deliveredSaid(name, way, how)
  }
  const isTouch = () => typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches

  // Clear the delivery prompt synchronously on direct alive.mount() calls without editing living.ts.
  const aliveObj = opts.alive as unknown as { mount?: (thing: Thing | null, o?: unknown) => void }
  if (typeof aliveObj.mount === 'function') {
    const origMount = aliveObj.mount
    aliveObj.mount = function (thing: Thing | null, o?: unknown) {
      if (thing) dismissNotice()
      return origMount.call(this, thing, o)
    }
  }

  const solid = (x: number, y: number, z: number) => opts.land.world_kind(x, y, z) !== 0
  const isAsphalt = (px: number, pz: number) => (opts.land.top_at(Math.round(px), Math.round(pz)) & 15) === 6

  /**
   * Verifies that `(cx, cz)` oriented along `heading` (radians: front at cos, 0, sin) sits on open street-level
   * asphalt — never on a building roof or inside an overhang, tree, pole, or another living vehicle.
   */
  const spotAt = (cx: number, cz: number, heading: number, size: readonly [number, number, number], goes: Thing | null = active): Found | null => {
    const ix = Math.round(cx), iz = Math.round(cz)
    if (!isAsphalt(ix, iz)) return null
    const g0 = opts.land.ground_at(ix, iz)
    // Reject anything under a building roof, arcade, or upper deck (true street level only!).
    if (opts.land.feet_at(ix, iz) - g0 > 12) return null

    // Avoid spawning directly on top of another living vehicle or inside a streetcar / cable-car track envelope (#304).
    const stTrack = opts.street()
    if (stTrack?.inTrack) {
      const hw = size[2] / 2
      const fxT = Math.cos(heading), fzT = Math.sin(heading)
      const reach = Math.max(0, size[0] / 2 - hw)
      if (stTrack.inTrack(cx, cz, hw) || (reach >= 2 && (stTrack.inTrack(cx + fxT * reach, cz + fzT * reach, hw) || stTrack.inTrack(cx - fxT * reach, cz - fzT * reach, hw)))) {
        return null
      }
    }
    for (const t of opts.alive.things) {
      if (!t.alive || t === goes) continue
      const w = opts.alive.where(t)
      if (w && Math.hypot(w.at[0] - cx, w.at[2] - cz) < 55) return null
    }

    const fx = Math.cos(heading), fz = Math.sin(heading)
    const rx = -fz, rz = fx
    const halfL = size[0] / 2 + 3, halfW = size[2] / 2 + 2
    const pts: [number, number][] = [
      [cx, cz],
      [cx + fx * halfL + rx * halfW, cz + fz * halfL + rz * halfW],
      [cx + fx * halfL - rx * halfW, cz + fz * halfL - rz * halfW],
      [cx - fx * halfL + rx * halfW, cz - fz * halfL + rz * halfW],
      [cx - fx * halfL - rx * halfW, cz - fz * halfL - rz * halfW],
    ]
    let minG = Infinity, maxG = -Infinity
    for (const [px, pz] of pts) {
      const rpx = Math.round(px), rpz = Math.round(pz)
      if (!isAsphalt(rpx, rpz)) return null
      const g = opts.land.ground_at(rpx, rpz)
      if (opts.land.feet_at(rpx, rpz) - g > 12) return null
      if (g < minG) minG = g
      if (g > maxG) maxG = g
      // Headroom check: clear of walls, trees, parked props, and poles above the asphalt.
      for (let y = 3; y <= size[1] + 8; y += 3) {
        if (opts.land.world_kind(rpx, g + y, rpz)) return null
      }
    }
    const steep = maxG - minG > halfL * 2 * FLAT
    if (steep) {
      // On a steep street the car stands along it (#2496): up or down the way it points and hardly across it, on one
      // even slope as steep as the city's streets are. Not over the crest, and not half on a wall.
      const rise = roadUnder(solid, size, 0, { x: ix, y: maxG, z: iz, heading })?.rise
      if (!rise || Math.abs(rise[0] * fx + rise[1] * fz) > STEEPEST || Math.abs(rise[0] * rx + rise[1] * rz) > FLAT) return null
    }
    return { x: Math.round(cx), y: maxG, z: Math.round(cz), heading, steep }
  }

  /** Steps from a road centerline toward the right/left kerb to park cleanly beside the road, or uses the lane if narrow. */
  const tryRoadPoint = (px: number, pz: number, heading: number, size: readonly [number, number, number], goes: Thing | null) => {
    const rx = -Math.sin(heading), rz = Math.cos(heading)
    const wide = size[2] / 2 + 3
    for (const side of [1, -1]) {
      let out = 0
      while (out < 120 && isAsphalt(px + rx * side * (out + 3), pz + rz * side * (out + 3))) out += 3
      if (out >= wide) {
        const kSpot = spotAt(px + rx * side * Math.max(0, out - wide), pz + rz * side * Math.max(0, out - wide), heading, size, goes)
        if (kSpot) return kSpot
      }
    }
    return spotAt(px, pz, heading, size, goes)
  }

  /** Finds the nearest clear street asphalt spot within ~60 m (600 cells) at true street level. `goes` is a car the new one replaces, which does not block it. */
  const findStreetSpot = async (ox: number, oz: number, size: readonly [number, number, number], ahead?: number, goes: Thing | null = active) =>
    (await findStreetSpots(1, ox, oz, size, ahead, goes))[0] ?? null
  /** The nearest `most` such spots, a car's length and more apart. */
  const findStreetSpots = async (most: number, ox: number, oz: number, size: readonly [number, number, number], ahead?: number, goes: Thing | null = active) => {
    const found: Spot[] = [], apart = size[0] + 12
    const full = (hit: Spot | null) => { if (hit && !found.some((f) => Math.hypot(f.x - hit.x, f.z - hit.z) < apart)) found.push(hit); return found.length >= most }
    // Places come nearest first. A steep one waits until those `FLATTER` further off have been looked at.
    const steeps: { hit: Found; until: number }[] = []
    const due = (far: number) => { while (steeps.length && steeps[0].until <= far) if (full(steeps.shift()!.hit)) return true; return false }
    const offer = (hit: Found | null, far: number) => { if (!hit?.steep) return full(hit); steeps.push({ hit, until: far + FLATTER }); return false }
    const MAX_R = 600 // 60 m in 10 cm cells
    const candidates: { x: number; z: number; heading: number; far: number }[] = []

    // 1. Fast path: use SF street life graph roads when loaded nearby (exact open-road centerlines & headings).
    const st = opts.street()
    if (st?.ready) {
      for (const r of st.roads(ox, oz, MAX_R + 60)) {
        if (r.open === false) continue
        const l = r.line
        for (let i = 0; i + 3 < l.length; i += 2) {
          const ax = l[i], az = l[i + 1], bx = l[i + 2], bz = l[i + 3]
          const len = Math.hypot(bx - ax, bz - az)
          if (len < 10) continue
          const heading = Math.atan2(bz - az, bx - ax)
          for (let d = 0; d <= len; d += 25) {
            const px = ax + ((bx - ax) * d) / len, pz = az + ((bz - az) * d) / len
            const far = Math.hypot(px - ox, pz - oz)
            if (far <= MAX_R) candidates.push({ x: px, z: pz, heading, far })
          }
        }
      }
    }

    // 2. Citywide SF OSM road ways fallback (all 155 squares, any road orientation).
    if (!candidates.length && opts.ways) {
      for (const sq of await opts.ways([ox, oz], MAX_R + 80).catch(() => [])) {
        for (const way of sq.ways) {
          for (let i = 1; i < way.line.length; i++) {
            const [ax, az] = way.line[i - 1], [bx, bz] = way.line[i]
            const len = Math.hypot(bx - ax, bz - az)
            if (len < 10) continue
            const heading = Math.atan2(bz - az, bx - ax)
            for (let d = 0; d <= len; d += 25) {
              const px = ax + ((bx - ax) * d) / len, pz = az + ((bz - az) * d) / len
              const far = Math.hypot(px - ox, pz - oz)
              if (far <= MAX_R) candidates.push({ x: px, z: pz, heading, far })
            }
          }
        }
      }
    }

    // Sort nearest first, slightly preferring 4..60 m so the car lands beside the player rather than on their feet; with
    // `ahead`, a kerb behind the player counts as 6 m further than it is (#711: the car is in the view they arrive to).
    const behind = (c: { x: number; z: number }) => (ahead !== undefined && (c.x - ox) * Math.cos(ahead) + (c.z - oz) * Math.sin(ahead) < 0 ? 60 : 0)
    const off = (c: { x: number; z: number; far: number }) => Math.abs(c.far - 55) + behind(c)
    candidates.sort((a, b) => off(a) - off(b))
    for (const c of candidates) {
      if (due(off(c))) return found
      if (found.some((f) => Math.hypot(f.x - c.x, f.z - c.z) < apart / 2)) continue
      if (offer(tryRoadPoint(c.x, c.z, c.heading, size, goes), off(c))) return found
    }

    if (due(Infinity) || found.length) return found

    // 3. Universal radial asphalt spiral within 5..60 m (works in /city and anywhere without way metadata).
    const dirs = [0, Math.PI / 4, Math.PI / 2, (3 * Math.PI) / 4]
    for (let rad = 50; rad <= MAX_R; rad += 20) {
      if (due(rad)) return found
      const steps = rad < 140 ? 16 : 24
      for (let i = 0; i < steps; i++) {
        const a = (i * Math.PI * 2) / steps
        const px = ox + Math.cos(a) * rad, pz = oz + Math.sin(a) * rad
        if (!isAsphalt(px, pz)) continue
        // Pick the corridor direction with the longest clear asphalt run.
        let bestH = 0, bestRun = -1
        for (const h of dirs) {
          const fx = Math.cos(h), fz = Math.sin(h)
          let run = 0
          for (const sgn of [1, -1]) for (let step = 10; step <= 80; step += 10) {
            if (isAsphalt(px + fx * sgn * step, pz + fz * sgn * step)) run++
            else break
          }
          if (run > bestRun) { bestRun = run; bestH = h }
        }
        if (offer(tryRoadPoint(px, pz, bestH, size, goes), rad)) return found
      }
    }
    due(Infinity)
    return found
  }

  /** A clear place along a shop front, broadside to it: nearest its door first, and no further out than 9 m. */
  const frontSpot = (f: Front, size: readonly [number, number, number]) => {
    const heading = Math.atan2(f.nx, -f.nz)
    let steep: Found | null = null
    for (const along of [0, 40, -40, 70, -70, 100, -100]) {
      for (let out = 30; out <= 90; out += 10) {
        const hit = spotAt(f.x + f.nx * out - f.nz * along, f.z + f.nz * out + f.nx * along, heading, size, null)
        if (hit && !hit.steep) return hit
        steep ??= hit
      }
    }
    return steep
  }

  // Every car is a release record now (#2239): the procedural coupe and kart sculptors are retired, so a model the
  // release does not ship cannot be made, and the summon says so.
  const buildCar = (model: CarModel, paint: number, matte?: boolean, respray?: { hex?: string | null; finish?: number | null }): Promise<Omit<Making, 'low'>> =>
    opts.loadFleetCar(model, paint, matte, respray)

  const loadCar = ({ model, color }: CarChoice = defaultCar) => {
    const key = model + color
    if (cached?.key === key) return cached.data
    const data = buildCar(model, 12 | (carColors[color] << 8) | POLISHED)
    cached = { key, data }
    void data.catch(() => { if (cached?.data === data) cached = null })
    return data
  }

  /** A car's data in its own paint, or in a garage's respray (a fresh build: a respray is not kept in the cache). */
  const factory = (car: Remade): Promise<Omit<Making, 'low'>> => {
    const r = car.respray
    if ('color' in car) return r ? buildCar(car.model, 12 | ((r.colour ?? carColors[car.color]) << 8) | (r.matte ? 0 : POLISHED), r.matte, { hex: r.hex ?? null, finish: r.finish ?? null }) : loadCar({ model: car.model, color: car.color })
    return r ? opts.loadFleetCar(car.model, r.colour !== null ? r.colour << 8 : car.coat, r.matte, { hex: r.hex ?? null, finish: r.finish ?? null }) : opts.loadFleetCar(car.model, car.coat)
  }
  const dataOf = async (car: Remade) => {
    const data = await factory(car)
    return car.rims === 'bronze' && car.model !== 'scooter'
      ? { ...data, motor: { ...data.motor, wheels: BRONZE_WHEELS } } : data
  }
  const SKY = 3000
  const WEIGHS = [0, 1.6, 2.6, 1.0, 1.6, 1.0, 2.2, 2.4, 1.9, 1.6, 0.6, 2.4, 7.8, 0.15, 1.6, 1.9]
  const bodyCom = (data: Pick<Omit<Making, 'low'>, 'cells' | 'size'>): [number, number, number] => {
    const [sx, sy, sz] = data.size, cells = data.cells, layer = sx * sz
    let mass = 0, cx = 0, cy = 0, cz = 0
    for (let y = 0; y < sy; y++) {
      const py = y + 0.5, yOff = y * layer
      for (let z = 0; z < sz; z++) {
        const pz = z + 0.5, row = yOff + z * sx
        for (let x = 0; x < sx; x++) {
          const kind = cells[row + x]
          if (!kind) continue
          const w = WEIGHS[kind & 15] || 1
          mass += w; cx += (x + 0.5) * w; cy += py * w; cz += pz * w
        }
      }
    }
    return mass > 0 ? [cx / mass, cy / mass, cz / mass] : [sx / 2, sy * 0.42, sz / 2]
  }

  /** Spawns a car's data high in open sky, then places it rotated at wheel-rest equilibrium over `spot` (`spot.y` is top solid cell, floor top is `spot.y + 1`), along the road where that slopes. */
  const deliver = async (data: Omit<Making, 'low'>, spot: { x: number; y: number; z: number; heading: number }, stopped?: () => SummonFailure | null) => {
    const low: [number, number, number] = [Math.round(spot.x - data.size[0] / 2), Math.round(spot.y) + SKY, Math.round(spot.z - data.size[2] / 2)]
    // The player's car of a model is one car however often it is sent for, so it keeps its license plate; a car only
    // shown to them (`plate: undefined`) goes by its own id.
    const thing = await opts.alive.spawn({ plate: `own:${data.husk?.id ?? data.modelId ?? data.name}`, ...data, low })
    if (!thing.alive) return null
    if (stopped?.()) { opts.alive.vanish(thing); return null }
    const road = roadUnder(solid, data.size, thing.motor.front, spot)
    const stands = parked(data.size, opts.alive.where(thing)?.com ?? bodyCom(data), thing.motor, { ...spot, road })
    opts.alive.place(thing, stands.at, stands.rot)
    return thing
  }

  let prewarmed = false
  const prewarm = () => {
    if (prewarmed) return
    prewarmed = true
    const run = () => { void loadCar().catch(() => {}) }
    const ric = (globalThis as unknown as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => void }).requestIdleCallback
    if (ric) ric(run, { timeout: 600 })
    else setTimeout(run, 120)
  }

  return {
    get models() { return models() },
    get failure() { return failure },
    get car() { return active && active.alive ? active : null },
    prewarm,
    sync() {
      if (!delivery) return
      const words = opts.alive.riding ? null : deliveredWords(delivery)
      if (words === null) dismissNotice()
      else delivery.notice?.say?.(words)
    },
    clear() {
      generation++
      dismissNotice()
      if (active && active.alive && opts.alive.riding !== active) opts.alive.vanish(active)
      active = null
    },
    async restore(car, by, left, near = LEFT_NEAR) {
      const request = ++generation
      dismissNotice()
      const data = await dataOf(car).catch((e: unknown) => { console.warn(`the last car could not be made again: ${String(e)}`); return null })
      if (!data || request !== generation) return null
      // Where it was left, if that is still clear street (its own kerb, its own heading); else beside the player.
      const was = left && Math.hypot(left.x - by.x, left.z - by.z) <= near ? spotAt(left.x, left.z, headingOf(left.yaw), data.size) : null
      const spot = was ?? await findStreetSpot(by.x, by.z, data.size, by.ahead)
      if (!spot || request !== generation) return null
      const thing = await deliver(data, spot)
      if (!thing) return null
      if (request !== generation) { opts.alive.vanish(thing); return null }
      if (active?.alive && opts.alive.riding !== active) opts.alive.vanish(active)
      active = thing
      return thing
    },
    async showcase(car, front) {
      // (Not counted in `generation`: looking at a car does not cancel the one on its way to the player.)
      const data = await dataOf(car).catch((e: unknown) => { console.warn(`the car could not be brought out: ${String(e)}`); return null })
      if (!data) return null
      const spot = frontSpot(front, data.size) ?? await findStreetSpot(front.x + front.nx * 50, front.z + front.nz * 50, data.size, undefined, null)
      if (!spot) return null
      const thing = await deliver({ ...data, plate: undefined }, spot)
      return thing ? { thing, at: { x: spot.x, y: spot.y, z: spot.z, yaw: spot.heading + Math.PI / 2 } } : null
    },
    adopt(thing) {
      generation++
      dismissNotice()
      if (active?.alive && active !== thing && opts.alive.riding !== active) opts.alive.vanish(active)
      active = thing
    },
    async remake(car, at, old, swap, keep = false) {
      // With `keep` this is another car to look at, as in `showcase`: it is dropped if the player's car changes
      // while it is made, but it does not cancel the one on its way to them.
      const request = keep ? generation : ++generation
      if (!keep) dismissNotice()
      const data = await dataOf(car).catch((e: unknown) => { console.warn(`the car could not be made again: ${String(e)}`); return null })
      if (!data || request !== generation) return null
      swap?.()
      const suppressedDismount = !keep && !!old?.alive && opts.alive.riding === old
      if (!keep && old?.alive) opts.alive.vanish(old, suppressedDismount ? { suppressDismount: true } : undefined)
      if (!keep && active?.alive && active !== old) opts.alive.vanish(active)
      if (!keep) active = null
      // A story car can have bare plate mounts. Clone the appearance
      // before the asynchronous mesh load, never changing the fleet cache.
      const look = !car.bareMounts ? (keep ? { ...data, plate: undefined } : data) : { ...data, plate: null, ...(data.hero ? { hero: { ...data.hero, livery: {
        ...data.hero.livery ?? { variant: 'unregistered', primary: [1, 1, 1] as const, secondaryParts: 0, grille: 'own' as const, equipmentParts: 0 },
        blankPlates: true, bareMounts: true,
      } } } : {}) }
      const thing = await deliver(look, { x: at.x, y: at.y, z: at.z, heading: headingOf(at.yaw) })
      if (!thing) {
        if (suppressedDismount && !opts.alive.riding) opts.alive.mount(null)
        return null
      }
      if (request !== generation) {
        opts.alive.vanish(thing)
        if (suppressedDismount && !opts.alive.riding) opts.alive.mount(null)
        return null
      }
      if (!keep) active = thing
      return thing
    },
    async summon(choice = defaultCar) {
      const start = performance.now(), deadline = start + 10_000
      let said: string | null = null
      opts.event?.('summon')
      const report = (reason: SummonFailure | 'delivered') => {
        opts.event?.('summon_result', { ok: reason === 'delivered', ms: Math.round(performance.now() - start), reason })
        failure = reason === 'delivered' ? null : (reason === 'refused' && said) || failures[reason]
        // A reset or a replacement car cancels the old request quietly.
        if (failure && reason !== 'cancelled') opts.hud.notice(failure, 3200)
        return null
      }
      if (opts.introGate?.()) return report('intro_gate')
      if (opts.alive.riding) return report('already_riding')
      if (busy) return report('busy')
      if (start - lastAt < 500) return report('cooldown')
      const { model } = choice
      if (!models().includes(model)) return report('model_not_drawable')

      const request = generation
      busy = true
      lastAt = start
      let release: (() => void) | undefined
      let timer: ReturnType<typeof setTimeout> | undefined
      let expired = false
      let phase: SummonFailure = 'load_failed'
      const stopped = (): SummonFailure | null => request !== generation ? 'cancelled'
        : opts.alive.riding ? 'already_riding' : expired || performance.now() >= deadline ? 'timeout' : null

      const attempt = async (): Promise<Thing | SummonFailure> => {
        // Start residency alongside the driving core, before the car exists in the world.
        release = expectModel(model)
        const data = await dataOf({ model, color: choice.color, rims: choice.rims,
          ...(choice.respray ? { respray: coatOf(choice.respray) } : {}) })
        const interrupted = stopped()
        if (interrupted) return interrupted
        if (opts.requireSculpted && !data.husk) return 'model_not_drawable'
        if (data.husk) {
          phase = 'upload_failed'
          const id = data.husk.id
          if (!models().includes(id)) return 'model_not_drawable'
          if (id !== model) {
            release()
            release = expectModel(id)
          }
          // Leave upload pacing to the renderer. A fleet slot alone cannot draw this car.
          while (true) {
            const pass = huskStreet()
            if (!pass) {
              if (opts.requireSculpted) return 'model_not_drawable'
              break
            }
            if (pass.knowsModel?.(id) === false) return 'model_not_drawable'
            if (pass.packError?.(id)) return 'upload_failed'
            if (pass.hasFullPackReady?.(id, true)) break
            await new Promise<void>(resolve => setTimeout(resolve, 16))
            const reason = stopped()
            if (reason) return reason
          }
        }
        phase = 'no_landing_spot'
        const o = opts.origin()
        if (opts.shared) {
          const spots = await findStreetSpots(12, o.x, o.z, data.size)
          const reason = stopped()
          if (reason) return reason
          if (!spots.length) return 'no_landing_spot'
          const thing = await opts.alive.spawn({ ...data, low: [0, 0, 0], spots })
          if (thing.alive) return thing
          said = thing.refused ?? null
          return 'refused'
        }
        const spot = await findStreetSpot(o.x, o.z, data.size)
        const reason = stopped()
        if (reason) return reason
        if (!spot) return 'no_landing_spot'
        phase = 'staging_failed'
        const thing = await deliver(data, spot, stopped)
        return thing ?? stopped() ?? 'staging_failed'
      }
      try {
        // One budget covers fetching, upload, road lookup and the solver's spawn reply.
        const timeout = new Promise<SummonFailure>(resolve => {
          timer = setTimeout(() => {
            expired = true
            resolve(stopped() ?? 'timeout')
          }, deadline - performance.now())
        })
        const result = await Promise.race([attempt().catch(() => phase), timeout])
        if (typeof result === 'string') {
          if (result === 'timeout' && phase === 'load_failed') cached = null
          return report(result)
        }
        // (A shared world's car is out once it is out: the one before it has gone already.)
        const reason = opts.shared ? null : stopped()
        if (reason) {
          opts.alive.vanish(result)
          return report(reason)
        }
        if (active?.alive) opts.alive.vanish(active)
        active = result
        dismissNotice()
        report('delivered')
        const told: NonNullable<typeof delivery> = { notice: null, car: result, from: null, way: -1, middle: false, close: false, seen: false, behind: false }
        const words = deliveredWords(told)
        if (words) {
          delivery = told
          // (Ended late, it is not the next one's end.)
          told.notice = opts.hud.notice(words, TOLD_MS, undefined, { yields: true, ended: () => { if (delivery === told) delivery = null } }) ?? null
        }
        return result
      } finally {
        clearTimeout(timer)
        release?.()
        busy = false
      }
    },
  }
}
