// Garages in the city (#711): body shops where they really stand, each a bay cut into its own building with a door a
// car drives through, where a mechanic repairs the car and resprays it. This file decides, and touches nothing: which
// shops are garages (`GARAGES`), the bay a building holds (`fitBay`, from walkin-interiors.ts' measure of a real
// building), the cells that make it (`bayEdit`), where a car is in it (`inBay`, `outOf`), the eye that watches the
// work (`bayEye`) and the order of the work (`service`). features/garages.ts puts them in the world; test/garages.mjs
// checks the rules here without a page, and test/sf-garage.mjs in San Francisco.
//
// Units: metres where a site is named (as the places data has it), cells (10 cm) for the bay and every car.
// Strictly erasable TypeScript.
import { boxes, type Edit } from './edits.ts'
import { fitWalkInFootprint, type WalkInPlacement } from './walkin-interiors.ts'
import type { InteriorLand } from './interiors.ts'
import type { Respray } from './paint.ts'
import type { Patch } from './sound/patch.ts'

const M = 10
const CONCRETE = 7, PLASTER = 9, WOOD = 10, STEEL = 12, LAMP = 15
const k = (material: number, colour = 0) => material | (colour << 8)
const grey = (step: number) => 1 + Math.max(0, Math.min(14, step))
const hue = (h: number, tone: number) => 16 + (h % 24) * 10 + (tone % 10)

/** A body shop that is a garage: where its door is in the places data (metres, its front facing `nx, nz`), and its name as its sign has it. */
export interface GarageSite {
  id: string
  name: string
  street: string
  x: number
  z: number
  nx: number
  nz: number
  widthM: number
}

/**
 * The garages, each a body shop in the places data (sf/places-raw.json.br, Overture and OSM) whose building holds a
 * bay a car fits in, its front square to the grid (the bay is cut as boxes). Avenue Body Shop on South Van Ness, under
 * the Central Freeway where 101 comes down into the Mission, is where the K3 is delivered.
 */
export const GARAGES: readonly GarageSite[] = [
  { id: 'avenue', name: 'Avenue Body Shop', street: 'South Van Ness Ave', x: 51292.9, z: 69774.2, nx: -0.997, nz: 0.08, widthM: 9 },
]
/** The garage the K3 is delivered to. */
export const DELIVERY_GARAGE = 'avenue'
/** The garages open in this page: all of them (`?garages=1`), or the delivery's alone. */
export const openGarages = (all: boolean): string[] => all ? GARAGES.map((g) => g.id) : [DELIVERY_GARAGE]
/**
 * Whether a point (metres) is on the pavement before an open garage's door: up to 5 m out and a metre past either
 * side. Nothing is set down there (neighborhood.ts: a shop's planter or A-frame would stand in the way in).
 */
export function beforeDoor(open: readonly string[], xM: number, zM: number): boolean {
  for (const g of GARAGES) {
    if (!open.includes(g.id)) continue
    const dx = xM - g.x, dz = zM - g.z, out = dx * g.nx + dz * g.nz, along = dz * g.nx - dx * g.nz
    if (out > -1 && out < 5 && Math.abs(along) < g.widthM / 2 + 1) return true
  }
  return false
}
/** Where the delivery starts without the intro (`?delivery=1`): the K3 on South Van Ness, 90 m south of the garage, heading north (metres, facing 0 north). */
export const DELIVERY_START = { x: 51284, z: 69864, yaw: 0 } as const

/** A bay a car fits in: the measured room (walkin-interiors.ts), and its door (cells, along the room's width from its left, and up). */
export interface Bay {
  site: GarageSite
  fit: WalkInPlacement
  /** The door: from `left` to `right` across the room, `high` cells over its floor. */
  door: { left: number; right: number; high: number }
  /** The cells the bay changes (high corner exclusive). */
  box: readonly [number, number, number, number, number, number]
}

/** Smallest room a car is worked on in (metres): a K3 is 4.7 m by 1.9 m, with room round it to walk and to turn. */
export const BAY_LEAST = { width: 4.6, depth: 7, height: 3 } as const
/** The widest and tallest a door is (cells). */
const DOOR_WIDE = 42, DOOR_HIGH = 32
/** How far in front of the door its trim is cleared (cells): a car's mirrors, and the awning over a shop. */
const ENTRY_CLEAR = 14

/**
 * The bay in a garage's building, or null when its tiles are not in yet or the building cannot hold one: a room the
 * walk-in measure finds behind its front (inside the building, out of its neighbours'), at least `BAY_LEAST`, square
 * to the grid, with a door as wide as a car needs.
 */
export function fitBay(site: GarageSite, land: InteriorLand & { feet_at?(x: number, z: number): number }): Bay | null {
  const fit = fitWalkInFootprint({ id: `garage:${site.id}`, name: site.name, category: 'garage', x: site.x, z: site.z, nx: site.nx, nz: site.nz, widthM: site.widthM }, land)
  if (!fit || fit.compact || fit.widthM < BAY_LEAST.width || fit.depthM < BAY_LEAST.depth || fit.heightM < BAY_LEAST.height) return null
  if (!(Math.abs(fit.nx) === 1 && fit.nz === 0) && !(Math.abs(fit.nz) === 1 && fit.nx === 0)) return null
  const W = Math.round(fit.widthM * M), H = Math.round(fit.heightM * M), mid = Math.round(W / 2)
  const half = Math.min(DOOR_WIDE / 2, mid - 3)
  const door = { left: mid - half, right: mid + half, high: Math.min(H - 5, DOOR_HIGH) }
  const a = toWorld(fit, -1, -ENTRY_CLEAR - 1), b = toWorld(fit, W + 1, Math.round(fit.depthM * M) + 1)
  const box = [Math.min(a[0], b[0]), fit.floorYCells - 4, Math.min(a[1], b[1]), Math.max(a[0], b[0]) + 1, fit.floorYCells + H + 1, Math.max(a[1], b[1]) + 1] as const
  return { site, fit, door, box }
}

/** A point of the room (cells: `lx` across from its left, `lz` in from its front) in the world (cells, x and z). */
export function toWorld(fit: WalkInPlacement, lx: number, lz: number): [number, number] {
  const dl = lx - fit.doorLocalX * M
  return [Math.round(fit.doorX * M + dl * -fit.nz + lz * -fit.nx), Math.round(fit.doorZ * M + dl * fit.nx + lz * -fit.nz)]
}
/** A world point (cells) in the room's own terms: across from its left, and in from its front (cells). */
export function toRoom(fit: WalkInPlacement, x: number, z: number): [lx: number, lz: number] {
  const dx = x - fit.doorX * M, dz = z - fit.doorZ * M
  return [fit.doorLocalX * M + dx * -fit.nz + dz * fit.nx, dx * -fit.nx + dz * -fit.nz]
}

/**
 * The cells of a bay, as boxes (edits.ts tag 5): a slab under it, the room emptied, a concrete floor with the
 * yellow lines a car parks between, light strips in the ceiling, plastered walls with a dark band at the foot, red
 * tool chests and a pegboard at the back, and the door cut through the front with a steel frame and the roller
 * door rolled up over it. What is in front of the door, up to its height, is cleared (a shop's trim, its awning).
 */
export function bayEdit(bay: Bay): Edit {
  const { fit, door } = bay
  const W = Math.round(fit.widthM * M), H = Math.round(fit.heightM * M), D = Math.round(fit.depthM * M), y0 = fit.floorYCells
  const out: number[] = []
  const put = (lx0: number, lx1: number, ly0: number, ly1: number, lz0: number, lz1: number, kind: number) => {
    if (lx0 >= lx1 || ly0 >= ly1 || lz0 >= lz1) return
    const a = toWorld(fit, lx0, lz0), b = toWorld(fit, lx1 - 1, lz1 - 1)
    out.push(Math.min(a[0], b[0]), Math.max(a[0], b[0]) + 1, y0 + ly0, y0 + ly1, Math.min(a[1], b[1]), Math.max(a[1], b[1]) + 1, kind)
  }
  const mid = Math.round(W / 2)
  put(0, W, -3, 0, -2, D, k(CONCRETE, grey(6)))
  put(1, W - 1, 1, H - 1, 1, D - 1, 0)
  put(0, W, 0, 1, -1, D, k(CONCRETE, grey(4)))
  // The lines a car parks between, 2.6 m apart, and a stop line before the back wall.
  for (const lx of [mid - 14, mid + 13]) put(lx, lx + 1, 0, 1, 8, D - 10, k(CONCRETE, hue(4, 4)))
  put(mid - 14, mid + 14, 0, 1, D - 10, D - 9, k(CONCRETE, hue(4, 4)))
  put(0, W, H - 1, H, 0, D, k(CONCRETE, grey(3)))
  for (const lx of [mid - 12, mid + 11]) put(lx, lx + 2, H - 1, H, 12, D - 12, k(LAMP, grey(0)))
  // Walls: a dark band at the foot (oil and tyres), then plaster.
  for (const [a, b, c, d] of [[0, 1, 0, D], [W - 1, W, 0, D], [0, W, D - 1, D]] as const) {
    put(a, b, 1, 11, c, d, k(PLASTER, grey(10)))
    put(a, b, 11, H - 1, c, d, k(PLASTER, grey(1)))
  }
  // At the back: red tool chests either side, a pegboard between.
  if (W >= 50) {
    put(3, 15, 1, 10, D - 7, D - 1, k(STEEL, hue(0, 4)))
    put(W - 15, W - 3, 1, 10, D - 7, D - 1, k(STEEL, hue(0, 4)))
    put(3, 15, 10, 11, D - 7, D - 1, k(STEEL, grey(10)))
  }
  put(Math.max(3, mid - 16), Math.min(W - 3, mid + 16), 12, 24, D - 2, D - 1, k(WOOD, hue(3, 7)))
  // The door through the front (and anything over the pavement before it), its steel frame, the door rolled up inside.
  put(door.left, door.right, 1, door.high + 1, -ENTRY_CLEAR, 1, 0)
  put(door.left - 1, door.left, 1, door.high + 2, -1, 1, k(STEEL, grey(9)))
  put(door.right, door.right + 1, 1, door.high + 2, -1, 1, k(STEEL, grey(9)))
  put(door.left - 1, door.right + 1, door.high + 1, door.high + 2, -1, 1, k(STEEL, grey(9)))
  if (door.high + 4 < H - 1) put(door.left, door.right, door.high + 1, door.high + 4, 1, 4, k(STEEL, grey(7)))
  const xs = [], zs = []
  for (let i = 0; i < out.length; i += 7) { xs.push(out[i], out[i + 1]); zs.push(out[i + 4], out[i + 5]) }
  return boxes(Int32Array.from(out), [Math.min(...xs), y0 - 3, Math.min(...zs), Math.max(...xs), y0 + H, Math.max(...zs)])
}

/** Whether a car's middle (cells) is in the bay, past its door by `past` cells (a K3 is 47 long: all of it in) and clear of the walls: where the work begins. */
export function inBay(bay: Bay, at: readonly number[], past = 30): boolean {
  const { fit } = bay, [lx, lz] = toRoom(fit, at[0], at[2]), W = fit.widthM * M, D = fit.depthM * M
  return lx > 4 && lx < W - 4 && lz > past && lz < D - 4 && at[1] > fit.floorYCells - 10 && at[1] < fit.floorYCells + fit.heightM * M
}
/** Whether a car's middle (cells) is out of the bay's door, on the street side (it may come back for more). */
export function outOf(bay: Bay, at: readonly number[]): boolean {
  return toRoom(bay.fit, at[0], at[2])[1] < -10
}
/** Where a car stands in the bay when the work is done: between the lines, its tail at the stop line, facing out of the door (cells, `y` the floor's top cell as `ground_at` says; facing 0 north). */
export function standing(bay: Bay): { x: number; y: number; z: number; yaw: number } {
  const { fit } = bay, D = Math.round(fit.depthM * M), [x, z] = toWorld(fit, Math.round(fit.widthM * M / 2), Math.max(Math.round(D / 2), D - 34))
  return { x, y: fit.floorYCells, z, yaw: Math.atan2(fit.nx, -fit.nz) }
}

/**
 * The eye that watches the work: high in a corner of the bay, looking down across the car at its nose, so the shop is
 * round it (cells; yaw 0 north, pitch up). The corner at the end its nose points to (the back of the shop as it comes
 * in, the door once it is made again facing out), on the side its middle is further from. In a tall picture (a phone
 * held upright) a corner is too near to see the car across: the eye is behind the car on its line, as far back as the
 * bay lets it be (out on the pavement under the door's top as it comes in, under the ceiling at the back once it
 * faces out), so the car lies along the picture.
 */
export function bayEye(bay: Bay, car: readonly number[], front: readonly number[], tall = false): { at: [number, number, number]; yaw: number; pitch: number } {
  const { fit } = bay, W = fit.widthM * M, D = fit.depthM * M, H = fit.heightM * M
  const [lx, lz] = toRoom(fit, car[0], car[2])
  const inward = -(front[0] * fit.nx + front[2] * fit.nz) > 0
  // (Seen from behind in a tall picture: 8 m back from the car's middle, so all of its width shows wherever it stopped,
  // and never more than 6.4 m out into the street.)
  const [x, z] = tall
    ? toWorld(fit, Math.min(W - 8, Math.max(8, lx)), inward ? Math.max(-64, Math.min(-36, lz - 80)) : D - 3)
    : toWorld(fit, lx > W / 2 ? 6 : W - 6, inward ? D - 6 : 5)
  const y = fit.floorYCells + (tall ? (inward ? Math.min(bay.door.high - 10, 22) : Math.min(H - 3, 34)) : Math.min(H - 6, 26))
  const dx = car[0] - x, dy = car[1] - y, dz = car[2] - z
  return { at: [x, y, z], yaw: Math.atan2(dx, -dz), pitch: Math.atan2(dy, Math.hypot(dx, dz)) }
}

/** The work's steps. */
export type Phase = 'idle' | 'arriving' | 'repair' | 'paint' | 'spraying' | 'finishing' | 'leaving'
/** How long each timed step takes (seconds): the car settles and the eye goes in, the mechanic works, the paint goes on. */
export const ARRIVE_S = 0.8, REPAIR_S = 2.8, SPRAY_S = 2.4
/** How far into a spray the car is made again in its new paint (seconds): the old paint is seen under the jet first, and the coat shows while the mist is thick. */
export const COATED_S = 1.1

/**
 * Where the mechanic stands while the car is worked on, and which way they face (cells, feet on the floor; facing 0
 * north): by the car's front corner on the side away from the eye, so the whole of them shows past the bonnet and
 * none of the car is behind them. Seen from behind the car (a tall picture, `bayEye`), beside its rear door on the side
 * where the room is wider, far enough out that the car's tail never hides them.
 */
export function mechanicAt(bay: Bay, car: readonly number[], front: readonly number[], eye: readonly number[], tall = false): { at: [number, number, number]; yaw: number } {
  const fl = Math.hypot(front[0], front[2]) || 1, fx = front[0] / fl, fz = front[2] / fl, sx = -fz, sz = fx
  const W = bay.fit.widthM * M
  // (Across the room: which way +side goes, and the car's place in it.)
  const [lx0] = toRoom(bay.fit, car[0], car[2]), [lx1] = toRoom(bay.fit, car[0] + sx * 10, car[2] + sz * 10)
  const away = tall ? ((lx1 > lx0) === (lx0 < W / 2) ? 1 : -1) : sx * (car[0] - eye[0]) + sz * (car[2] - eye[2]) >= 0 ? 1 : -1
  // (Seen from behind, beside the rear door: nearer the eye, the edge of a narrow picture cuts them. Either way 17 cells or more off the car's middle line: nearer, a car still
  // settling as it comes in knocks them over.)
  const along = tall ? -8 : 17, side = tall ? 18 : 17
  // Clear of the wall: the room's own measure across, kept 5 cells in.
  let x = car[0] + fx * along + sx * away * side, z = car[2] + fz * along + sz * away * side
  const [lx, lz] = toRoom(bay.fit, x, z), [cx, cz] = toWorld(bay.fit, Math.min(W - 5, Math.max(5, lx)), lz)
  x = cx; z = cz
  const aim = tall ? -6 : 14, tx = car[0] + fx * aim - x, tz = car[2] + fz * aim - z
  return { at: [x, bay.fit.floorYCells, z], yaw: Math.atan2(tx, -tz) }
}

/** What the work asks of the page (features/garages.ts). `T` is a car. */
export interface ServiceNeeds<T> {
  /** The car the player drives, or null. */
  riding(): T | null
  /** Where a car is (cells), the way its nose points, and how fast it goes (metres a second); null once it is gone. */
  where(car: T): { at: readonly number[]; front: readonly number[]; speed: number } | null
  /** The bays there are now. */
  bays(): readonly Bay[]
  /** Holds the car still (or lets it go). */
  hold(on: boolean): void
  /** Mends its body and glass. */
  repair(car: T): void
  /** Makes the car again in this paint (or its own) and puts the player in it: where it stands (a spray), or between the lines facing out (`standing`, as it is driven out). */
  remake(car: T, bay: Bay, paint: Respray | null, out: boolean): Promise<T | null>
  /** The paint the car wears now (null: its own). */
  paint(car: T): Respray | null
  /** Each step as it begins, with its bay, and how far through a timed one is (0 to 1) each frame. */
  step(phase: Phase, bay: Bay | null, through: number): void
  /** The work is done: the car (made again) leaves this bay in this paint. */
  done(car: T, bay: Bay, paint: Respray | null): void
}

export interface Service<T> {
  readonly phase: Phase
  readonly bay: Bay | null
  /** The paint picked so far in this visit (what is sprayed), or null for the car's own. */
  readonly picked: Respray | null
  /** Each frame. */
  tick(dt: number): void
  /** The paint is picked (live in the card): it goes on with `spray`. */
  pick(paint: Respray | null): void
  /** Sprays the picked paint (from `paint`). */
  spray(): void
  /** Ends the work (from `paint`): the car is brought round to face out, and the player drives off. */
  finish(): void
  /** Stops whatever is being done, as when the player gets out or the world is reset. */
  cancel(): void
}

/**
 * The work at a garage, one car at a time: `idle` until the car the player drives comes into a bay slowly (`inBay`,
 * under 3 m/s), `arriving` while it is held and the eye goes in, `repair` while a mechanic mends it (mended halfway),
 * `paint` while a colour and a finish are picked, `spraying` while it goes on (the car made again in it where it
 * stands), back to `paint` to look and spray again, then `finishing` (made again facing out) and `leaving`
 * until the car is out of the door. Getting out, or the car going, at any step ends the work where it is (`leaving`).
 */
export function service<T>(n: ServiceNeeds<T>): Service<T> {
  let phase: Phase = 'idle', bay: Bay | null = null, car: T | null = null, t = 0, mended = false, picked: Respray | null = null
  /** The car's paint as it came in, whether the car was made again since the paint last changed, and whether it was made facing out. */
  let wore: Respray | null = null, fresh = false, busy = false, out = false
  const go = (p: Phase) => { phase = p; t = 0; n.step(p, bay, 0) }
  const stop = () => { n.hold(false); go('leaving') }
  const remake = (paint: Respray | null, then: 'paint' | 'leaving') => {
    if (!car || !bay || busy) return
    busy = true
    const was = car, at = bay, facing = then === 'leaving'
    void n.remake(was, at, paint, facing).then((made) => {
      busy = false
      if (bay !== at || (phase !== 'spraying' && phase !== 'finishing')) return
      if (!made) { stop(); return }
      car = made
      fresh = true
      out = facing
      wore = paint
      // (A spray runs its time out in `tick`; the end of the work is now.)
      if (then === 'leaving') { n.hold(false); n.done(made, at, paint); go('leaving') }
    }, () => { busy = false; stop() })
  }
  return {
    get phase() { return phase },
    get bay() { return bay },
    get picked() { return picked },
    pick(paint) { if (phase === 'paint') picked = paint },
    spray() { if (phase === 'paint') { fresh = false; go('spraying') } },
    finish() {
      if (phase !== 'paint' || !car || !bay) return
      go('finishing')
      // (Made again facing out, in the paint it wears, unless it already is.)
      if (out) { n.hold(false); n.done(car, bay, wore); go('leaving') } else remake(wore, 'leaving')
    },
    cancel() { if (phase !== 'idle' && phase !== 'leaving') stop() },
    tick(dt) {
      t += dt
      const r = n.riding()
      if (phase === 'idle') {
        if (!r) return
        const w = n.where(r)
        if (!w || w.speed > 3) return
        const b = n.bays().find((b) => inBay(b, w.at))
        if (!b) return
        bay = b; car = r; mended = false; fresh = false; busy = false; out = false
        wore = picked = n.paint(r)
        n.hold(true)
        go('arriving')
        return
      }
      if (phase === 'leaving') {
        const w = car ? n.where(car) : null
        if (!w || !bay || outOf(bay, w.at)) { bay = null; car = null; phase = 'idle'; t = 0; n.step('idle', null, 0) }
        return
      }
      // Out of the car, or the car gone: the work stops where it is.
      if (!car || r !== car || !n.where(car)) { if (!busy) stop(); return }
      if (phase === 'arriving') { if (t >= ARRIVE_S) go('repair'); else n.step(phase, bay, t / ARRIVE_S) }
      else if (phase === 'repair') {
        if (!mended && t >= REPAIR_S / 2) { mended = true; n.repair(car) }
        if (t >= REPAIR_S) go('paint'); else n.step(phase, bay, t / REPAIR_S)
      } else if (phase === 'spraying') {
        n.step(phase, bay, Math.min(1, t / SPRAY_S))
        if (t >= COATED_S && !busy && !fresh) remake(picked, 'paint')
        else if (fresh && t >= SPRAY_S) go('paint')
      }
    },
  }
}

/** The roller door going up, and the sound of the work (game-sound: strict patch data). */
export const DOOR_SOUND: Patch = { how: 'struck', hard: 0.35, rough: 0.85, shape: 'plate', pitch: 140, ring: 0.05, damp: 0.9, pieces: { count: 22, over: 1.1, spread: 0.3 }, gain: 0.32 }
export const WRENCH_SOUND: Patch = { how: 'struck', hard: 0.9, rough: 0.7, shape: 'bar', pitch: 210, ring: 0.03, damp: 0.92, pieces: { count: 16, over: 0.6, spread: 0.15 }, air: { from: 3200, to: 2600, for: 0.6, gain: 0.25, q: 0.8 }, gain: 0.34 }
export const CLANK_SOUND: Patch = { how: 'struck', hard: 0.95, rough: 0.2, shape: 'bar', pitch: 620, ring: 0.22, damp: 0.4, gain: 0.3 }
export const SPRAY_SOUND: Patch = { how: 'struck', hard: 0.05, rough: 1, shape: 'lump', pitch: 60, ring: 0.02, damp: 0.98, air: { from: 7000, to: 5200, for: 1.3, gain: 0.85, q: 0.5 }, gain: 0.3 }
