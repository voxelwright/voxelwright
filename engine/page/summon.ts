// Instant street-level sports car summon (G key on foot): finds the nearest clear street asphalt spot
// within ~60 m at true street level (never on a building roof) and delivers a high-detail 2.5 cm drivable
// sports coupe aligned with the road, capping to 1 unmounted summoned car so it never leaks bodies.
import { huskStreet } from './husk-car.ts'
import { expectModel } from './husk-residency.ts'
import { actions } from './actions.ts'
import { fleetModels } from './valet-models.ts'
import type { Starter } from './driver.ts'
import { headingOf, LEFT_NEAR } from './homecoming.ts'
import { coatOf, type Coat, type Respray } from './paint.ts'
import { POLISHED } from './spells.ts'
import { coarser, GT_COUPE, sculptCoupe, sculptKart } from './car-sculpt.ts'
import type { Foot, Living, Making, Thing, WheelLook } from './living.ts'
import { CURB } from './living/motor.ts'
import type { Hud } from './hud.ts'
import type { Street } from './street-api.ts'

export interface BakedCar {
  cells: Uint16Array
  size: [number, number, number]
  coarseKinds: Uint16Array
  coarseSize: [number, number, number]
  faces?: Uint32Array<ArrayBuffer>
  smooth?: Uint32Array<ArrayBuffer>
  filled?: number
}

export interface SummonLand {
  ground_at(x: number, z: number): number
  feet_at(x: number, z: number): number
  top_at(x: number, z: number): number
  world_kind(x: number, y: number, z: number): number
}

export interface SummonOptions {
  land: SummonLand
  alive: Living
  hud: Hud
  /** Current player anchor in 10 cm world cells (feet if on foot, else camera pose) and facing yaw (0 = North/-z). */
  origin(): { x: number; z: number; yaw: number }
  /** Optional street life graph for instant road-aligned placement in SF pilot squares. */
  street(): Street | null
  /** Optional citywide OSM street ways lookup (bay.ts `names`) for all 155 squares of San Francisco. */
  ways?(at: readonly [number, number], radius: number): Promise<{ ways: { line: readonly (readonly [number, number])[] }[] }[]>
  /** Loads the requested street or courier model with its original handling and cabin; `paint` is a kind whose colour its paint takes, and a `matte` one does not shine. */
  loadFleetCar(model: keyof typeof fleetModels, paint?: number, matte?: boolean, respray?: { hex?: string | null; finish?: number | null }): Promise<Omit<Making, 'low'>>
  /** Whether this realm ships `model` as a full mesh car. The coupe and kart are sculpted where it does not. */
  hasMesh?(model: CarModel): boolean
  /** Off-thread sculpt and smooth face bake for the coupe and kart. */
  bakeCar?(model: 'coupe' | 'kart', paint: number): Promise<BakedCar>
  /** Optional hook called once when the sculpted sports coupe data is pre-warmed (lets caller register or pre-build smooth faces off-thread). */
  onPrewarm?(data: Omit<Making, 'low'>, prebaked?: BakedCar): void
}

/**
 * A car to make again (#711): the garage's (a model and a colour), or a street model in the paint word it was drawn
 * in; `respray` is the coat a garage sprayed it since (paint.ts `coatOf`), which it wears instead.
 */
export type Remade = ({ model: CarModel; color: keyof typeof carColors } | { model: keyof typeof fleetModels; coat?: number }) & { respray?: Coat; rims?: 'bronze'; bareMounts?: boolean }

export interface CarSummon {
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
  /** Pre-sculpts and caches the sports coupe off-thread (or on an idle tick) for the default selection. */
  prewarm(): void
  /** Clears any stale "delivered nearby" notice as soon as the player mounts a vehicle. */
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
// The prize is a cosmetic wheel set. Keep axle positions, tyre radii,
// suspension and caches untouched, even when two cars share a model.
export const BRONZE_WHEELS: WheelLook = {
  spokes: 6, paired: true, swept: 0.16, wide: 0.065, size: 0.71,
  rim: [0.84, 0.56, 0.28], cap: [0.18, 0.13, 0.1], caliper: [0.13, 0.62, 0.52], rimFinish: [0.76, 0.33],
}

export const defaultCar: CarChoice = { model: 'coupe', color: 'Red' }

function assembleCoupe(cells: Uint16Array, size: [number, number, number], bodyKinds: Uint16Array, bodySize: [number, number, number]): Omit<Making, 'low'> {
  const [, , bd] = bodySize, [ex, ey, ez] = GT_COUPE.eye
  const foot = (x: number, z: number, front: boolean): Foot => ({ at: [x, 3.0, z], reach: 5.5, steers: front, drives: !front })
  const [xr, xf] = GT_COUPE.wheels.map((x) => x * 10)
  return {
    name: 'sports coupe',
    cells: Int32Array.from(bodyKinds),
    size: bodySize,
    controls: 'drive',
    // Blistering & drift-happy sports coupe handling (212 km/h top, matches sf/fleet.mjs HANDLING.coupe).
    motor: {
      front: 0, grip: 1.24, power: 142, top: 590, steer: 0.62,
      hover: 0, lift: 0, upright: 0, turns: 0, jump: 0, tough: 420,
      sport: 0.90, heavy: 0, mass: { mass: CURB.coupe.mass },
      feet: [foot(xr, 1, false), foot(xr, bd - 1, false), foot(xf, 1, true), foot(xf, bd - 1, true)],
    },
    seats: [[ex * 10 + 0.5, 2.3, ez * 10], [ex * 10 + 0.5, 2.3, bd - ez * 10]],
    eye: [ex * 10, ey * 10, ez * 10],
    fine: [{ size, per: GT_COUPE.per, low: [0, 0, 0], cells }],
  }
}

export function createCarSummon(opts: SummonOptions): CarSummon {
  // Keep one sculpt, including an in-flight prewarm, regardless of how many paints the player tries.
  let cached: { key: string; data: Promise<Omit<Making, 'low'>> } | null = null
  let active: Thing | null = null
  let generation = 0
  let busy = false
  let lastAt = -Infinity
  let clearDeliveredNotice: (() => void) | null = null

  const dismissNotice = () => {
    clearDeliveredNotice?.()
    clearDeliveredNotice = null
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

  const isAsphalt = (px: number, pz: number) => (opts.land.top_at(Math.round(px), Math.round(pz)) & 15) === 6

  /**
   * Verifies that `(cx, cz)` oriented along `heading` (radians: front at cos, 0, sin) sits on open street-level
   * asphalt — never on a building roof or inside an overhang, tree, pole, or another living vehicle.
   */
  const spotAt = (cx: number, cz: number, heading: number, size: readonly [number, number, number], goes: Thing | null = active): { x: number; y: number; z: number; heading: number } | null => {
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
    // Keep grade drivable (up to ~18% for SF hills).
    if (maxG - minG > (halfL * 2) / 5.5) return null
    return { x: Math.round(cx), y: maxG, z: Math.round(cz), heading }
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
  const findStreetSpot = async (ox: number, oz: number, size: readonly [number, number, number], ahead?: number, goes: Thing | null = active) => {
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
    candidates.sort((a, b) => Math.abs(a.far - 55) + behind(a) - (Math.abs(b.far - 55) + behind(b)))
    for (const c of candidates) {
      const hit = tryRoadPoint(c.x, c.z, c.heading, size, goes)
      if (hit) return hit
    }

    // 3. Universal radial asphalt spiral within 5..60 m (works in /city and anywhere without way metadata).
    const dirs = [0, Math.PI / 4, Math.PI / 2, (3 * Math.PI) / 4]
    for (let rad = 50; rad <= MAX_R; rad += 20) {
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
        const hit = tryRoadPoint(px, pz, bestH, size, goes)
        if (hit) return hit
      }
    }
    return null
  }

  /** A clear place along a shop front, broadside to it: nearest its door first, and no further out than 9 m. */
  const frontSpot = (f: Front, size: readonly [number, number, number]) => {
    const heading = Math.atan2(f.nx, -f.nz)
    for (const along of [0, 40, -40, 70, -70, 100, -100]) {
      for (let out = 30; out <= 90; out += 10) {
        const hit = spotAt(f.x + f.nx * out - f.nz * along, f.z + f.nz * out + f.nx * along, heading, size, null)
        if (hit) return hit
      }
    }
    return null
  }

  const buildCar = async (model: CarModel, paint: number, matte?: boolean, respray?: { hex?: string | null; finish?: number | null }): Promise<Omit<Making, 'low'>> => {
    if ((model !== 'coupe' && model !== 'kart') || opts.hasMesh?.(model)) return opts.loadFleetCar(model, paint, matte, respray)
    const baked = await opts.bakeCar?.(model, paint).catch(() => null)
    const { cells, size } = baked ?? (model === 'kart' ? sculptKart({ paint }) : sculptCoupe({ ...GT_COUPE, paint }))
    const body = baked ? { kinds: baked.coarseKinds, size: baked.coarseSize } : coarser(cells, size, 4)
    let data: Omit<Making, 'low'>
    if (model === 'kart') {
      const foot = (x: number, z: number, front: boolean): Foot => ({ at: [x, 3, z], reach: 6, steers: front, drives: !front })
      data = {
        name: 'kart', controls: 'drive', size: body.size, cells: Int32Array.from(body.kinds),
        seats: [[9, 4, 7]], eye: [9.5, 11, 7], fine: [{ cells, size, per: 4, low: [0, 0, 0] }],
        motor: { front: 0, grip: 1.6, power: 70, top: 140, steer: 0.7, hover: 0, lift: 0, upright: 0, turns: 0, jump: 0, tough: 300, mass: { mass: CURB.kart.mass },
          feet: [foot(5, 1, false), foot(5, 13, false), foot(19, 1, true), foot(19, 13, true)] },
      }
    } else {
      data = assembleCoupe(cells, size, body.kinds, body.size)
    }
    opts.onPrewarm?.(data, baked ?? undefined)
    return data
  }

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

  /** Spawns a car's data high in open sky, then places it rotated at wheel-rest equilibrium over `spot` (`spot.y` is top solid cell, floor top is `spot.y + 1`). */
  const deliver = async (data: Omit<Making, 'low'>, spot: { x: number; y: number; z: number; heading: number }) => {
    const low: [number, number, number] = [Math.round(spot.x - data.size[0] / 2), Math.round(spot.y) + SKY, Math.round(spot.z - data.size[2] / 2)]
    const thing = await opts.alive.spawn({ ...data, low })
    if (!thing.alive) return null
    const own = [0, Math.PI, -Math.PI / 2, Math.PI / 2][thing.motor.front]
    const yawQ = own - spot.heading
    const q: [number, number, number, number] = [0, Math.sin(yawQ / 2), 0, Math.cos(yawQ / 2)]
    const com = opts.alive.where(thing)?.com ?? bodyCom(data)
    const feet = thing.motor.feet
    const ride = feet.length ? Math.max(0, feet.reduce((sum, f) => sum + 0.6 * f.reach - f.at[1], 0) / feet.length) : 0
    const cosY = Math.cos(yawQ), sinY = Math.sin(yawQ)
    const dx = com[0] - data.size[0] / 2, dz = com[2] - data.size[2] / 2
    opts.alive.place(thing, [spot.x + dx * cosY + dz * sinY, spot.y + 1 + com[1] + ride, spot.z - dx * sinY + dz * cosY], q)
    return thing
  }

  let prewarmed = false
  const prewarm = () => {
    if (prewarmed) return
    prewarmed = true
    if (opts.bakeCar) {
      void loadCar().catch(() => {})
      return
    }
    const run = () => { void loadCar().catch(() => {}) }
    const ric = (globalThis as unknown as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => void }).requestIdleCallback
    if (ric) ric(run, { timeout: 600 })
    else setTimeout(run, 120)
  }

  return {
    get car() { return active && active.alive ? active : null },
    prewarm,
    sync() {
      if (clearDeliveredNotice && opts.alive.riding) dismissNotice()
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
      const thing = await deliver(data, spot)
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
      const look = car.bareMounts && data.hero ? { ...data, hero: { ...data.hero, livery: {
        ...data.hero.livery ?? { variant: 'unregistered', primary: [1, 1, 1] as const, secondaryParts: 0, grille: 'own' as const, equipmentParts: 0 },
        blankPlates: true, bareMounts: true,
      } } } : data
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
    async summon(choice) {
      const now = performance.now()
      if (busy || opts.alive.riding || now - lastAt < 500) return null
      const request = generation
      busy = true
      lastAt = now
      const model = choice?.model ?? defaultCar.model
      let release: (() => void) | undefined
      try {
        // Start residency alongside the driving core, before the car exists in the world.
        if (huskStreet()?.knowsModel?.(model) !== false) release = expectModel(model)
        const data = await (choice ? dataOf({ model: choice.model, color: choice.color, rims: choice.rims,
          ...(choice.respray ? { respray: coatOf(choice.respray) } : {}) }) : loadCar())
        if (request !== generation || opts.alive.riding) return null
        if (data.husk) {
          const id = data.husk.id
          if (id !== model) {
            release?.()
            release = huskStreet()?.knowsModel?.(id) !== false ? expectModel(id) : undefined
          }
          const until = performance.now() + 15_000
          // Leave upload pacing to the renderer. A fleet slot alone cannot draw this car.
          while (true) {
            const pass = huskStreet()
            if (!pass) break
            if (pass.packError?.(id) || pass.knowsModel?.(id) === false || performance.now() >= until) {
              opts.hud.notice('Could not prepare your car. Please try again.', 3200)
              return null
            }
            if (pass.hasFullPackReady?.(id, true)) break
            await new Promise<void>(resolve => setTimeout(resolve, 16))
            if (request !== generation || opts.alive.riding) return null
          }
        }
        const o = opts.origin()
        const spot = await findStreetSpot(o.x, o.z, data.size)
        if (request !== generation || opts.alive.riding) return null
        if (!spot) {
          opts.hud.notice('No clear street nearby to deliver a car', 3200)
          return null
        }
        // Aligned smoothly along the street heading.
        const thing = await deliver(data, spot)
        if (!thing) {
          opts.hud.notice('Could not deliver car right here', 2800)
          return null
        }
        if (request !== generation || opts.alive.riding) {
          opts.alive.vanish(thing)
          return null
        }
        if (active?.alive) opts.alive.vanish(active)
        active = thing
        dismissNotice()
        if (!opts.alive.riding) {
          const prompt = isTouch() ? 'Car delivered nearby: walk up to it, look at it and tap the wheel' : `Car delivered nearby: walk up to it and press ${actions.glyph('vehicle', 'keyboard')}`
          clearDeliveredNotice = opts.hud.notice(prompt, 4000) ?? null
        }
        return thing
      } finally {
        release?.()
        busy = false
      }
    },
  }
}
