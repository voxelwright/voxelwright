// Garages in the city (#711): body shops where they really stand, each a bay cut into its own building with a door a
// car drives through, where a mechanic repairs the car and resprays it. This file decides, and touches nothing: which
// shops are garages (`GARAGES`), the bay a building holds (`fitBay`, from walkin-interiors.ts' measure of a real
// building), the cells that make it (`bayEdit`), where a car is in it (`inBay`, `outOf`), the eye that watches the
// work (`bayEye`) and the order of the work (`service`). features/garages.ts puts them in the world; test/garages.mjs
// checks the rules here without a page, and test/sf-garage.mjs in San Francisco.
//
// Units: metres where a site is named (as the places data has it), cells (10 cm) for the bay and every car.
// Strictly erasable TypeScript.
import { boxes, type Edit } from '../../../../engine/page/edits.ts'
import { GROUND_FREE, groundState, nearRefusal, shellGround, type GuardedLand, type Refusal } from '../../../../engine/page/room-guard.ts'
import { fitWalkInFootprint, type WalkInPlacement } from '../../../../engine/page/walkin-interiors.ts'
import type { InteriorLand, StorePlaceMeta } from '../../../../engine/page/interior-blueprint.ts'
import { FACTORY_BASE_PAINT, carPaintOverrideFor } from '../../../../engine/page/car-paint.ts'
import { huskFinishById, type HuskPaintOverride } from '../../../../engine/page/husk-materials.ts'
import { hexToPaint, type Respray } from '../../../../engine/page/paint.ts'
import type { Patch } from '../../../../engine/page/sound/patch.ts'
import { GARAGE_SITES } from './garage-sites.ts'

const M = 10
const CONCRETE = 7, BRICK = 8, PLASTER = 9, WOOD = 10, STEEL = 12, LAMP = 15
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
  pinned?: boolean
}

/**
 * The garages (garage-sites.ts): every repair and body shop in the places data (`garageSites`) whose building holds
 * a bay a car drives into in the release's tiles, as test/sf-garage-doors.mjs finds and writes them. Avenue Body Shop
 * on South Van Ness, under the Central Freeway where 101 comes down into the Mission, is where the K3 is delivered.
 */
export const GARAGES: readonly GarageSite[] = GARAGE_SITES
/** A shop as the places data ships it (bay/places.json, sf/places.mjs): its sign's name (and full name), kind, address, where its front is (metres) and which way it faces, and how wide. */
export interface PlaceShop { n: string; fn?: string; c: string; a?: string; x: number; z: number; nx: number; nz: number; w: number }

/** What a mechanic's name says (one of these words), and what says it is something else with the same words (parts, glass, sales, a cafe, a gym). */
const MECHANIC = /\b(auto ?body|body shop|collision|garage|tires?|automotive|autohaus|smog|mechanic\w*|fix auto|auto (?:repair|service|care|works|tech|expert|reconstruct\w*|safety))\b|\bauto\b.*\b(repair|service)\b/i
const NOT_MECHANIC = /\b(parts|glass|sales?|wholesale|dismantlers|transports?|detail|consultant|association|museum|gallery|door|cafe|supply|credit|parking)\b|^the (garage|body shop)\b|^market garage$/i
/** The kinds of place a mechanic is filed under (not a gym, a cinema, a cafe or a bank with a mechanic's word in its name). */
const MECHANIC_KINDS = new Set(['boutique', 'service'])
/** Whether a shop in the places data is a repair or body shop. */
export const isMechanic = (s: Pick<PlaceShop, 'n' | 'fn' | 'c'>): boolean => {
  const name = s.fn || s.n
  return MECHANIC_KINDS.has(s.c) && MECHANIC.test(name) && !NOT_MECHANIC.test(name)
}
/** A shop's street as its card shows it: the address without its number ("333 South Van Ness Avenue" is South Van Ness Avenue). */
const streetOf = (a: string | undefined) => (a ?? '').replace(/^[\d;\-–]+[A-Z]?\s+/, '').replace(/\s+(#|Ste\b).*$/i, '').trim()
const slug = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')

/**
 * Every repair and body shop in the places data as a garage site, by name (`isMechanic`), each once: a shop mapped
 * twice (two sources, one door) is the first of them. Its id is its name, and a second of the same name (two of a
 * chain, a shop with two doors) is numbered from the west.
 */
export function garageSites(shops: readonly PlaceShop[]): GarageSite[] {
  const out: GarageSite[] = []
  for (const s of shops) {
    if (!isMechanic(s)) continue
    const name = s.fn || s.n
    if (out.some((g) => Math.hypot(g.x - s.x, g.z - s.z) < 4 || (g.name === name && Math.hypot(g.x - s.x, g.z - s.z) < 30))) continue
    out.push({ id: slug(name), name, street: streetOf(s.a), x: s.x, z: s.z, nx: s.nx, nz: s.nz, widthM: s.w })
  }
  for (const id of new Set(out.map((g) => g.id))) {
    const same = out.filter((g) => g.id === id).sort((a, b) => a.x - b.x || a.z - b.z)
    same.forEach((g, i) => { if (i) g.id = `${id}-${i + 1}` })
  }
  return out
}

/** The garage the K3 is delivered to. */
export const DELIVERY_GARAGE = 'avenue-body-shop'
/** The garages open in this page (all of them, unless `?garages=0`): mechanics all over the city. */
export const openGarages = (): string[] => GARAGES.map((g) => g.id)
/**
 * Whether a point (metres) is before an open garage's front: up to 8 m out (the pavement and the parking lane at its
 * kerb) and a metre past either side. Nothing is set down there (neighborhood.ts: a shop's planter or A-frame would
 * stand in the way in) and no car is parked there (street.ts), as at a driveway. `inside` and `reach` (metres) widen
 * it into the building and out into the street: the way a car comes in (main.ts: its engine quiet on the way in).
 */
const GARAGE_GRID_CELL = 32
const GARAGE_MAX_HALF_W = GARAGES.reduce((m, g) => Math.max(m, g.widthM / 2 + 1), 8)
const garageGridKey = (gx: number, gz: number) => gx * 131072 + gz
const GARAGE_GRID = (() => {
  const grid = new Map<number, GarageSite[]>()
  for (const g of GARAGES) {
    const k = garageGridKey(Math.floor(g.x / GARAGE_GRID_CELL), Math.floor(g.z / GARAGE_GRID_CELL))
    let bucket = grid.get(k)
    if (!bucket) grid.set(k, (bucket = []))
    bucket.push(g)
  }
  return grid
})()
const OPEN_GARAGE_SET_CACHE = new WeakMap<readonly string[], { len: number; first: string | undefined; last: string | undefined; set: Set<string> }>()
function openGarageSet(open: readonly string[]): Set<string> {
  const len = open.length
  const first = len > 0 ? open[0] : undefined
  const last = len > 0 ? open[len - 1] : undefined
  const hit = OPEN_GARAGE_SET_CACHE.get(open)
  if (hit && hit.len === len && hit.first === first && hit.last === last) return hit.set
  const set = new Set(open)
  OPEN_GARAGE_SET_CACHE.set(open, { len, first, last, set })
  return set
}

export function beforeDoor(open: readonly string[], xM: number, zM: number, inside = 1, reach = 8): boolean {
  if (!open.length) return false
  const margin = Math.max(inside, reach, 0) + GARAGE_MAX_HALF_W
  if (!Number.isFinite(margin) || !Number.isFinite(xM) || !Number.isFinite(zM)) {
    const openSet = openGarageSet(open)
    for (let i = 0; i < GARAGES.length; i++) {
      const g = GARAGES[i]
      if (!openSet.has(g.id)) continue
      const dx = xM - g.x, dz = zM - g.z
      const out = dx * g.nx + dz * g.nz
      if (out <= -inside || out >= reach) continue
      const along = dz * g.nx - dx * g.nz
      if (Math.abs(along) < g.widthM / 2 + 1) return true
    }
    return false
  }
  const gx0 = Math.floor((xM - margin) / GARAGE_GRID_CELL)
  const gx1 = Math.floor((xM + margin) / GARAGE_GRID_CELL)
  const gz0 = Math.floor((zM - margin) / GARAGE_GRID_CELL)
  const gz1 = Math.floor((zM + margin) / GARAGE_GRID_CELL)
  let openSet: Set<string> | null = null
  for (let gx = gx0; gx <= gx1; gx++) {
    for (let gz = gz0; gz <= gz1; gz++) {
      const bucket = GARAGE_GRID.get(garageGridKey(gx, gz))
      if (!bucket) continue
      for (let i = 0; i < bucket.length; i++) {
        const g = bucket[i]
        const dx = xM - g.x, dz = zM - g.z
        const out = dx * g.nx + dz * g.nz
        if (out <= -inside || out >= reach) continue
        const along = dz * g.nx - dx * g.nz
        if (Math.abs(along) >= g.widthM / 2 + 1) continue
        if (!openSet) openSet = openGarageSet(open)
        if (openSet.has(g.id)) return true
      }
    }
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
  /** The door's middle across the room (cells), the line a car comes in on and stands on between the yellow lines. */
  lane: number
  /** The cells the bay changes (high corner exclusive). */
  box: readonly [number, number, number, number, number, number]
}

/** Smallest room a car is worked on in (metres): a K3 is 4.7 m by 1.9 m, with room round it to walk and to turn. */
export const BAY_LEAST = { width: 4.6, depth: 7, height: 3 } as const
/** Door width range and maximum height, in cells. */
const DOOR_WIDE = 42, DOOR_MIN = 36, DOOR_HIGH = 32
/** How far in front of the door its trim is cleared (cells): a car's mirrors, and the awning over a shop. */
const ENTRY_CLEAR = 14

/**
 * What keeps a bay from being cut, or null: a building with rooms of its own under it, or a tile that is not here to
 * say (#2580). Asked again each time its cells are put back. Only a taken ground closes a garage.
 */
export function bayRefusal(bay: Pick<Bay, 'fit'>, land: GuardedLand): Refusal | null {
  const ground = shellGround(bay.fit, ENTRY_CLEAR, 1), state = groundState(land, ground)
  return state === GROUND_FREE ? null : { ground, state }
}

/**
 * The bay in a garage's building, or null when its tiles are not in yet or the building cannot hold one: a room the
 * walk-in measure finds behind its front (inside the building, out of its neighbours'), at least `BAY_LEAST`, square
 * to the grid, with a door as wide as a car needs. `refused` hears of a building with rooms that may be why there is
 * none (room-guard.ts), for asking again.
 */
export function fitBay(site: GarageSite, land: InteriorLand & GuardedLand & { feet_at?(x: number, z: number): number }, neighbors: readonly StorePlaceMeta[] = [], refused?: (why: Refusal) => void): Bay | null {
  let told = false
  const bay = measureBay(site, land, neighbors, (why) => { told = true; refused?.(why) })
  // (A room cut short by the building next door is only too small, and nothing above says why.)
  const near = bay || told || !refused ? null : nearRefusal(land, site.x, site.z)
  if (near) refused?.(near)
  return bay
}

function measureBay(site: GarageSite, land: InteriorLand & GuardedLand & { feet_at?(x: number, z: number): number }, neighbors: readonly StorePlaceMeta[], refused: (why: Refusal) => void): Bay | null {
  const fit = fitWalkInFootprint({ id: `garage:${site.id}`, name: site.name, category: 'garage', x: site.x, z: site.z, nx: site.nx, nz: site.nz, widthM: site.widthM, pinned: site.pinned }, land, neighbors, refused)
  if (!fit || fit.compact || fit.widthM < BAY_LEAST.width || fit.depthM < BAY_LEAST.depth || fit.heightM < BAY_LEAST.height) return null
  const why = bayRefusal({ fit }, land)
  if (why) { refused(why); return null }
  const W = Math.round(fit.widthM * M), H = Math.round(fit.heightM * M), D = Math.round(fit.depthM * M), mid = Math.round(W / 2)
  const high = Math.min(H - 5, DOOR_HIGH)
  // (All four corners: a room at an angle to the grid reaches past the two it is measured by.)
  const corners = [toWorld(fit, -2, -ENTRY_CLEAR - 2), toWorld(fit, W + 2, -ENTRY_CLEAR - 2), toWorld(fit, -2, D + 2), toWorld(fit, W + 2, D + 2)]
  const xs = corners.map((c) => c[0]), zs = corners.map((c) => c[1])
  const box = [Math.min(...xs), fit.floorYCells - 4, Math.min(...zs), Math.max(...xs) + 1, fit.floorYCells + H + 1, Math.max(...zs) + 1] as const
  // The door in the middle of the front, or as near it as the street before it is clear (a tree or a lamp on the
  // pavement is not where a shop's driveway is): the way in up to what the cut clears before the front (its trim).
  // Memoize per-(x,z) ground/clearance across candidate lane shifts since adjacent shifts overlap heavily.
  const solid = land.world_kind ? (x: number, y: number, z: number) => land.world_kind!(x, y, z) !== 0 : null
  const colCache = solid ? new Map<number, number>() : null
  const y0 = fit.floorYCells
  const wayInCached = (bay: Bay): boolean => {
    if (!solid || !colCache) return false
    const midLane = bay.lane
    const doorX10 = fit.doorX * M, doorZ10 = fit.doorZ * M, doorLocalX10 = fit.doorLocalX * M
    const nx = fit.nx, nz = fit.nz
    const width = WAY_HALF * 2 + 1
    const lastGround = new Int32Array(width)
    lastGround.fill(WAY_NO_LAST)
    for (let lz = -WAY_OUT; lz < -ENTRY_CLEAR; lz++) {
      const zOffX = lz * -nx, zOffZ = lz * -nz
      for (let li = 0; li < width; li++) {
        const lx = midLane - WAY_HALF + li
        const dl = lx - doorLocalX10
        const x = Math.round(doorX10 + dl * -nz + zOffX)
        const z = Math.round(doorZ10 + dl * nx + zOffZ)
        const key = (x + 1_000_000) * 2_097_152 + (z + 1_000_000)
        let ground = colCache.get(key)
        if (ground === undefined) {
          ground = WAY_HOLE
          for (let y = y0 + 12; y >= y0 - 30; y--) {
            if (solid(x, y, z)) { ground = y; break }
          }
          if (ground !== WAY_HOLE) {
            for (let y = ground + 2; y <= ground + WAY_HIGH; y++) {
              if (solid(x, y, z)) { ground = WAY_BLOCKED; break }
            }
          }
          colCache.set(key, ground)
        }
        if (ground <= WAY_BLOCKED) return true
        const was = lastGround[li]
        if (was !== WAY_NO_LAST && Math.abs(ground - was) > WAY_STEP) return true
        lastGround[li] = ground
      }
    }
    return false
  }
  // Keep each door that already fits. Where a post rules out all those
  // lanes, a narrower opening can fit beside it with both jambs intact.
  const full = Math.min(DOOR_WIDE / 2, mid - 3)
  for (const narrow of [false, true]) {
    for (const shift of [0, 5, -5, 10, -10, 15, -15, 20, -20, 25, -25, 30, -30]) {
      const lane = mid + shift
      const half = Math.min(full, lane - 3, W - lane - 3)
      if ((half < full) !== narrow || half * 2 < DOOR_MIN) continue
      const bay: Bay = { site, fit, door: { left: lane - half, right: lane + half, high }, lane, box }
      if (!wayInCached(bay)) return bay
    }
  }
  return null
}
/** Whether each part of the bay can be cut as one box. */
const square = (fit: WalkInPlacement) => (Math.abs(fit.nx) === 1 && fit.nz === 0) || (Math.abs(fit.nz) === 1 && fit.nx === 0)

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
export function bayEdit(bay: Bay, mack = false, raised = false): Edit {
  const { fit, door } = bay
  const W = Math.round(fit.widthM * M), H = Math.round(fit.heightM * M), D = Math.round(fit.depthM * M), y0 = fit.floorYCells
  /** The bay's parts in the room's own terms (cells: across, up, in; high ends exclusive), a later one over an earlier. */
  const parts: number[] = []
  const put = (lx0: number, lx1: number, ly0: number, ly1: number, lz0: number, lz1: number, kind: number) => {
    if (lx0 < lx1 && ly0 < ly1 && lz0 < lz1) parts.push(lx0, lx1, ly0, ly1, lz0, lz1, kind)
  }
  const mid = bay.lane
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
  // Mack has left the roller just high enough for the delivery. Keep the
  // same clear height as the door checks require, including tall driving cars.
  if (mack) {
    const iron = k(STEEL, grey(10)), alloy = k(STEEL, grey(3)), gold = k(STEEL, hue(4, 3))
    const enamel = k(STEEL, hue(0, 5)), timber = k(WOOD, hue(2, 6))
    const warm = k(LAMP, hue(3, 1)), cool = k(LAMP, hue(14, 1))
    const top = door.high + 1, bottom = Math.max(23, top - 10)
    // Return the two brick walls to the jambs. A shop's original pedestrian
    // doorway would otherwise leave a strip of street beside the closed roller.
    put(0, door.left - 2, 1, H - 1, 0, 1, k(BRICK, hue(1, 6)))
    put(door.right + 2, W, 1, H - 1, 0, 1, k(BRICK, hue(1, 6)))
    if (!raised) {
      for (let y = bottom; y < top; y++) put(door.left, door.right, y, y + 1, -1, 1, k(STEEL, grey(y % 3 === 0 ? 9 : 5)))
      put(door.left, door.right, bottom, bottom + 1, -1, 1, k(STEEL, hue(4, 4)))
    }
    // A projecting bay number faces drivers coming up South Van Ness.
    // It clears the hanging shop sign and the whole width of the driveway.
    const a = door.left - 3
    put(a, a + 2, 14, 28, -12, 1, iron)
    put(a, a + 2, 14, 15, -12, 0, gold)
    for (const y of [16, 20, 24]) put(a - 1, a + 3, y, y + 2, -10, -3, warm)
    put(a - 1, a + 3, 22, 24, -10, -8, warm)
    put(a - 1, a + 3, 18, 20, -5, -3, warm)
    for (const x of [door.left - 2, door.right]) {
      put(x, x + 2, 1, top, -2, 2, iron)
      for (let j = 3; j < 14; j += 5) put(x, x + 2, j, j + 2, -3, 2, gold)
    }
    // Warm brick and high shop lights under cross-braced roof beams.
    // Keep the trusses above the cameras and the equipment along the walls.
    for (const x of [0, W - 1]) {
      put(x, x + 1, 8, H - 1, 1, D - 1, k(BRICK, hue(1, 6)))
      put(x, x + 1, 7, 8, 1, D - 1, gold)
    }
    for (let z = 9; z < D - 9; z += 26) {
      for (const x of [1, W - 3]) put(x, x + 2, 1, H - 1, z, z + 2, iron)
      put(1, W - 1, H - 4, H - 2, z, z + 2, iron)
      put(mid - 8, mid + 8, H - 1, H, z + 3, Math.min(D - 3, z + 15), cool)
      put(mid - 1, mid + 1, H - 1, H, z + 3, Math.min(D - 3, z + 15), iron)
      for (let i = 0; i < 6; i++) {
        put(i + 2, i + 4, H - 10 + i, H - 8 + i, z, z + 2, iron)
        put(W - i - 4, W - i - 2, H - 10 + i, H - 8 + i, z, z + 2, iron)
      }
    }
    if (W >= 58 && D >= 78) {
      // A rolling tool chest, worktop and hanging hand tools in the
      // driver's sightline from either end of the bay.
      for (const right of [false, true]) {
        const side = (x: number, w: number, y: number, h: number, z: number, d: number, material: number) => {
          const left = right ? W - x - w : x
          put(left, left + w, y, y + h, z, z + d, material)
        }
        const z = right ? 15 : D - 45
        side(1, 6, 2, 9, z, 18, enamel)
        side(1, 7, 11, 1, z - 1, 31, timber)
        side(1, 1, 13, 11, z, 28, iron)
        for (const u of [1, 15, 26]) side(4, 2, 1, 10, z + u, 2, iron)
        for (const y of [4, 7, 9]) side(7, 1, y, 1, z + 2, 14, alloy)
        for (let i = 0; i < 6; i++) {
          side(2, 1, 15 + i % 3, 5, z + 3 + i * 4, 1, alloy)
          side(2, 1, 14 + i % 3, 2, z + 3 + i * 4, 1, i % 2 ? gold : enamel)
        }
        side(1, 3, 24, 1, z, 28, warm)
        side(3, 2, 12, 4, z + 24, 2, k(STEEL, hue(13, 5)))
        side(3, 2, 12, 3, z + 21, 2, enamel)
      }
    }
  }
  return roomCells(bay, parts)
}

/** A room's parts (seven numbers each, in its own cells: across, up and in, high ends exclusive, and a kind; a later one over an earlier) as world cells. */
export const roomCells = (room: Pick<Bay, 'fit' | 'box'>, parts: readonly number[]): Edit => square(room.fit) ? squareCells(room, parts) : angledBoxes(room, parts)

/** A bay square to the grid: each part a box of world cells (edits.ts tag 5). */
function squareCells(bay: Pick<Bay, 'fit'>, parts: readonly number[]): Edit {
  const { fit } = bay, y0 = fit.floorYCells, out: number[] = []
  for (let i = 0; i < parts.length; i += 7) {
    const [lx0, lx1, ly0, ly1, lz0, lz1, kind] = parts.slice(i, i + 7)
    const a = toWorld(fit, lx0, lz0), b = toWorld(fit, lx1 - 1, lz1 - 1)
    out.push(Math.min(a[0], b[0]), Math.max(a[0], b[0]) + 1, y0 + ly0, y0 + ly1, Math.min(a[1], b[1]), Math.max(a[1], b[1]) + 1, kind)
  }
  const xs = [], zs = []
  for (let i = 0; i < out.length; i += 7) { xs.push(out[i], out[i + 1]); zs.push(out[i + 4], out[i + 5]) }
  return boxes(Int32Array.from(out), [Math.min(...xs), y0 - 3, Math.min(...zs), Math.max(...xs), y0 + Math.round(fit.heightM * M), Math.max(...zs)])
}

/**
 * Slice each angled part into boxes between the same X edges over consecutive Z rows. Test the cell
 * centres in room coordinates and keep the part order so later parts can overwrite earlier ones.
 * Uses exact analytical scanline clipping in O(1) per Z row (zero per-cell allocations, verified
 * against the exact `toRoom` boundary predicates for bit-identical boxes).
 * Boxes survive phone edit pruning in both the renderer and the mover (#763).
 */
function angledBoxes(bay: Pick<Bay, 'fit' | 'box'>, parts: readonly number[]): Edit {
  const { fit, box } = bay, [x0, , z0, x1, , z1] = box, y0 = fit.floorYCells
  const doorX10 = fit.doorX * M, doorZ10 = fit.doorZ * M, doorLocalX10 = fit.doorLocalX * M
  const nx = fit.nx, nz = fit.nz
  const a1 = -nz, b1 = -nx
  const eps = 1e-12
  const out: number[] = []
  for (let i = 0; i < parts.length; i += 7) {
    const lx0 = parts[i], lx1 = parts[i + 1], ly0 = parts[i + 2], ly1 = parts[i + 3]
    const lz0 = parts[i + 4], lz1 = parts[i + 5], kind = parts[i + 6]
    // Tight world-Z bounds from the 4 corners of the local rectangle (with ±1 cell margin for rounding).
    const dl0 = lx0 - doorLocalX10, dl1 = lx1 - doorLocalX10
    const cz00 = doorZ10 + dl0 * nx + lz0 * -nz
    const cz01 = doorZ10 + dl0 * nx + lz1 * -nz
    const cz10 = doorZ10 + dl1 * nx + lz0 * -nz
    const cz11 = doorZ10 + dl1 * nx + lz1 * -nz
    const zMin = Math.max(z0, Math.floor(Math.min(cz00, cz01, cz10, cz11)) - 1)
    const zMax = Math.min(z1, Math.ceil(Math.max(cz00, cz01, cz10, cz11)) + 1)
    let last = -1
    for (let z = zMin; z < zMax; z++) {
      const dz = z + 0.5 - doorZ10
      // lx(x) = doorLocalX10 + (x + 0.5 - doorX10) * (-nz) + dz * nx = cA + a1 * x
      // lz(x) = (x + 0.5 - doorX10) * (-nx) + dz * (-nz)             = cB + b1 * x
      const xShift = 0.5 - doorX10
      const cA = doorLocalX10 + xShift * a1 + dz * nx
      const cB = xShift * b1 + dz * (-nz)
      let xLo = x0
      let xHi = x1 - 1
      if (Math.abs(a1) > eps) {
        const t0 = (lx0 - cA) / a1
        const t1 = (lx1 - cA) / a1
        const lo = a1 > 0 ? Math.floor(t0) - 1 : Math.floor(t1) - 1
        const hi = a1 > 0 ? Math.ceil(t1) + 1 : Math.ceil(t0) + 1
        if (lo > xLo) xLo = lo
        if (hi < xHi) xHi = hi
      } else if (cA < lx0 || cA >= lx1) {
        continue
      }
      if (Math.abs(b1) > eps) {
        const t0 = (lz0 - cB) / b1
        const t1 = (lz1 - cB) / b1
        const lo = b1 > 0 ? Math.floor(t0) - 1 : Math.floor(t1) - 1
        const hi = b1 > 0 ? Math.ceil(t1) + 1 : Math.ceil(t0) + 1
        if (lo > xLo) xLo = lo
        if (hi < xHi) xHi = hi
      } else if (cB < lz0 || cB >= lz1) {
        continue
      }
      if (xLo > xHi) continue
      // Exact trim at the two ends using the identical scalar `toRoom` expression so floating-point
      // boundary ties match cell-by-cell evaluation bit-for-bit.
      let from = xLo
      while (from <= xHi) {
        const dx = from + 0.5 - doorX10
        const lx = doorLocalX10 + dx * -nz + dz * nx
        const lz = dx * -nx + dz * -nz
        if (lx >= lx0 && lx < lx1 && lz >= lz0 && lz < lz1) break
        from++
      }
      if (from > xHi) continue
      let to = xHi
      while (to >= from) {
        const dx = to + 0.5 - doorX10
        const lx = doorLocalX10 + dx * -nz + dz * nx
        const lz = dx * -nx + dz * -nz
        if (lx >= lx0 && lx < lx1 && lz >= lz0 && lz < lz1) break
        to--
      }
      const endX = to + 1
      if (last >= 0 && out[last] === from && out[last + 1] === endX && out[last + 5] === z) {
        out[last + 5] = z + 1
      } else {
        last = out.length
        out.push(from, endX, y0 + ly0, y0 + ly1, z, z + 1, kind)
      }
    }
  }
  return boxes(Int32Array.from(out), box)
}

/** How far out from its door a bay's way in is kept drivable (cells): across the pavement and over the kerb into the street. */
export const WAY_OUT = 60
/** The way a car drives in, half as wide as it is (cells: a K3 is 19 wide, with room to be off the middle), how high it needs (a K3 is 17), and the most the ground steps under it (a kerb is 2). */
const WAY_HALF = 12, WAY_HIGH = 18, WAY_STEP = 4
const WAY_NO_LAST = -2_147_483_648
const WAY_BLOCKED = -1_000_000_000
const WAY_HOLE = -1_000_000_001

/**
 * Where a car cannot drive into a bay once it is cut, or null: along its way in, from `WAY_OUT` cells out in the
 * street to the stop line, as wide as a car and a little more, each column's ground (the first solid cell under the
 * door's height, out on the street; the bay's floor inside; `upTo` cells in from its front) with nothing solid over it as high as a car, no hole
 * under it, and no step from the last one a wheel cannot climb. `solid` reads the world (cells).
 */
export function wayIn(bay: Bay, solid: (x: number, y: number, z: number) => boolean, upTo = Math.round(bay.fit.depthM * M) - 10): { at: [number, number, number]; why: 'blocked' | 'hole' | 'step' } | null {
  const { fit } = bay, mid = bay.lane, y0 = fit.floorYCells
  const doorX10 = fit.doorX * M, doorZ10 = fit.doorZ * M, doorLocalX10 = fit.doorLocalX * M
  const nx = fit.nx, nz = fit.nz
  const width = WAY_HALF * 2 + 1
  const last = new Int32Array(width)
  last.fill(WAY_NO_LAST)
  for (let lz = -WAY_OUT; lz < upTo; lz++) {
    const zOffX = lz * -nx, zOffZ = lz * -nz
    for (let li = 0; li < width; li++) {
      const lx = mid - WAY_HALF + li
      const dl = lx - doorLocalX10
      const x = Math.round(doorX10 + dl * -nz + zOffX)
      const z = Math.round(doorZ10 + dl * nx + zOffZ)
      let ground = lz >= 0 ? y0 : WAY_NO_LAST
      if (ground === WAY_NO_LAST) for (let y = y0 + 12; y >= y0 - 30; y--) if (solid(x, y, z)) { ground = y; break }
      if (ground === WAY_NO_LAST) return { at: [x, y0 - 30, z], why: 'hole' }
      for (let y = ground + 2; y <= ground + WAY_HIGH; y++) if (solid(x, y, z)) return { at: [x, y, z], why: 'blocked' }
      const was = last[li]
      if (was !== WAY_NO_LAST && Math.abs(ground - was) > WAY_STEP) return { at: [x, ground, z], why: 'step' }
      last[li] = ground
    }
  }
  return null
}

/** Whether a car's middle (cells) is in the bay, past its door by `past` cells (a K3 is 47 long: all of it in) and clear of the walls: where the work begins. */
export function inBay(bay: Bay, at: readonly number[], past = 30): boolean {
  const { fit } = bay, [lx, lz] = toRoom(fit, at[0], at[2]), W = fit.widthM * M, D = fit.depthM * M
  return lx > 4 && lx < W - 4 && lz > past && lz < D - 4 && at[1] > fit.floorYCells - 10 && at[1] < fit.floorYCells + fit.heightM * M
}
/** Whether a column (cells) is on a room's floor or in its front, so nothing of the ground that was there before it grows (grass.ts). */
export function onFloor(room: Pick<Bay, 'fit'>, x: number, z: number): boolean {
  const { fit } = room, [lx, lz] = toRoom(fit, x, z)
  return lx > -2 && lx < fit.widthM * M + 2 && lz > -4 && lz < fit.depthM * M + 2
}
/** Whether a car's middle (cells) is out of the bay (past its door on the street side, or relocated clear of the room). */
export function outOf(bay: Bay, at: readonly number[]): boolean {
  const { fit } = bay, [lx, lz] = toRoom(fit, at[0], at[2]), W = fit.widthM * M, D = fit.depthM * M
  return lz < -10 || lx < -20 || lx > W + 20 || lz > D + 20 || at[1] < fit.floorYCells - 30 || at[1] > fit.floorYCells + fit.heightM * M + 30
}

/**
 * Live HSK1 paint override shown on a car in a garage bay before Spray commits it (#2061).
 * Mirrors `remadeOf` + `decodeKept` (local-ui.ts, street-kept.ts): custom colours tint directly,
 * finish-only and Stock (`null`) preserve a coated street car's `coat` or a Valet car's chosen
 * colour (`baseCoat`) so live preview matches what Spray commits, and unresprayed factory cars
 * fall back to their factory colour or stock baked paint.
 */
export function previewHuskPaint(
  orig: HuskPaintOverride | null | undefined,
  modelId: string | undefined,
  paint: Respray | null,
  hadRespray = false,
  baseCoat?: number,
): HuskPaintOverride | null | undefined {
  const coatedColor = baseCoat !== undefined
    ? carPaintOverrideFor({ body: { palette: [baseCoat], roles: ['paint'] } }, -1)?.color
    : undefined
  const ref = orig?.refLuminance !== undefined ? { refLuminance: orig.refLuminance } : {}
  if (!paint || (!paint.colour && paint.finish === null)) {
    if (coatedColor) return { ...ref, color: coatedColor }
    return hadRespray ? undefined : orig
  }
  const finish = huskFinishById(paint.finish) ?? undefined
  const baseColor = coatedColor
    ?? (!hadRespray && orig?.color
      ? orig.color
      : (modelId ? FACTORY_BASE_PAINT[modelId.toLowerCase().trim()] : undefined) ?? ([0.80, 0.81, 0.82] as const))
  const color = paint.colour ? hexToPaint(paint.colour) : baseColor
  return {
    ...ref,
    color,
    ...(finish ? { finish } : {}),
  }
}
/** Where a car stands in the bay when the work is done: between the lines, clear of the rear tool chests (`D - 7..D - 1`) and door, facing out (cells, `y` the floor's top cell as `ground_at` says; facing 0 north). */
export function standing(bay: Bay, halfLength = 28): { x: number; y: number; z: number; yaw: number } {
  const { fit } = bay, D = Math.round(fit.depthM * M)
  const half = Math.max(0, Math.ceil(halfLength))
  const frontLimit = half + 2, backLimit = D - 9 - half
  const lz = frontLimit <= backLimit
    ? Math.min(backLimit, Math.max(frontLimit, Math.round(D / 2), D - 34))
    : Math.round((frontLimit + backLimit) / 2)
  const [x, z] = toWorld(fit, bay.lane, lz)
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

/** The camera angles `V` steps through in the bay: turns of the eye round the car, off `bayEye`'s (radians). */
export const BAY_ANGLES: readonly { name: string; turn: number }[] = [{ name: 'Standard', turn: 0 }, { name: 'Left', turn: 0.65 }, { name: 'Right', turn: -0.65 }]
/** The furthest a drag turns the eye, either way (radians). */
export const ORBIT_MOST = 0.9
/** How near the car's middle a turned eye may come, and how far off the walls and the door's sides it keeps (cells). */
const ORBIT_NEAR = 28, ORBIT_WALL = 5, ORBIT_JAMB = 2

/**
 * `bayEye`'s eye turned `turn` radians round the car, still looking at it. It stays inside the bay's walls, or, where
 * it stands out in front of the door (a tall picture of a car nose in), within the door's sides so the front wall never
 * hides the car; where it stands now is always allowed, so a turn starts from there. If the whole turn would put it
 * against the car, as much of it as keeps clear. No turn is the eye as it was.
 */
export function orbitEye(bay: Bay, car: readonly number[], eye: { at: [number, number, number]; yaw: number; pitch: number }, turn: number): { at: [number, number, number]; yaw: number; pitch: number } {
  if (!turn) return eye
  const { fit, door } = bay, W = fit.widthM * M, D = fit.depthM * M
  const [ex, ez] = toRoom(fit, eye.at[0], eye.at[2])
  const within = (v: number, low: number, high: number) => Math.min(high, Math.max(low, v))
  const dx = eye.at[0] - car[0], dz = eye.at[2] - car[2]
  for (let part = 1; part > 0.05; part -= 0.1) {
    const c = Math.cos(turn * part), s = Math.sin(turn * part)
    const [tx, tz] = toRoom(fit, car[0] + dx * c - dz * s, car[2] + dx * s + dz * c)
    const lz = within(tz, Math.min(ORBIT_WALL, ez), Math.max(D - ORBIT_WALL, ez))
    const [left, right] = lz < ORBIT_WALL ? [door.left + ORBIT_JAMB, door.right - ORBIT_JAMB] : [ORBIT_WALL, W - ORBIT_WALL]
    const [x, z] = toWorld(fit, within(tx, Math.min(left, ex), Math.max(right, ex)), lz)
    const flat = Math.hypot(car[0] - x, car[2] - z)
    if (flat >= ORBIT_NEAR) return { at: [x, eye.at[1], z], yaw: Math.atan2(car[0] - x, -(car[2] - z)), pitch: Math.atan2(car[1] - eye.at[1], flat) }
  }
  return eye
}

/** Fit the phone lens after the drag has been constrained by the walls. A corner
 * needing more than a 120° lens gets the longer view down the bay instead. */
export function phoneBayView(bay: Bay, car: readonly number[], front: readonly number[], turn: number, aspect: number, baseFov: number) {
  let eye = orbitEye(bay, car, bayEye(bay, car, front), turn)
  const distance = Math.hypot(car[0] - eye.at[0], car[2] - eye.at[2])
  const half = 34 / (Math.max(aspect, 0.01) * Math.max(distance, 1))
  const widest = Math.tan(Math.PI / 3)
  const minimum = Math.tan(Math.max(74, baseFov) * Math.PI / 360)
  const narrow = half > widest
  if (narrow) eye = orbitEye(bay, car, bayEye(bay, car, front, true), turn)
  let tangent = narrow ? minimum : Math.max(minimum, half)
  // Tilting down to leave room for the sheet brings the near roof corner
  // closer to the camera. Project the 4.4 × 1.8 m body at roof height.
  const sin = Math.sin(eye.yaw), cos = Math.cos(eye.yaw)
  for (let pass = 0; pass < 4 && aspect > 0; pass++) {
    const pitch = eye.pitch - Math.atan(.48 * tangent)
    const forward = Math.cos(pitch), up = Math.sin(pitch)
    let needed = tangent
    for (let end = -22; end <= 22; end += 44) for (let side = -9; side <= 9; side += 18) {
      const x = car[0] - eye.at[0] + end * front[0] + side * front[2]
      const z = car[2] - eye.at[2] + end * front[2] - side * front[0]
      const depth = (x * sin - z * cos) * forward + (car[1] + 8 - eye.at[1]) * up
      needed = Math.max(needed, Math.abs(x * cos + z * sin) / (Math.max(1, depth) * aspect * .96))
    }
    if (needed <= tangent) break
    tangent = Math.min(needed, widest)
  }
  const fov = 360 / Math.PI * Math.atan(tangent)
  eye.pitch -= Math.atan(.48 * tangent)
  return { eye, fov }
}

/** The work's steps. */
export type Phase = 'idle' | 'arriving' | 'repair' | 'paint' | 'spraying' | 'finishing' | 'leaving'
/** How long each timed step takes (seconds): the car settles and the eye goes in, the mechanic works, the paint goes on. */
export const ARRIVE_S = 0.8, REPAIR_S = 2.8, SPRAY_S = 2.4
/** How far into a spray the car is made again in its new paint (seconds): the old paint is seen under the jet first, and the coat shows while the mist is thick. */
export const COATED_S = 1.1

/**
 * Where the mechanic stands while the car is worked on, and which way they face (cells, feet on the floor; facing 0
 * north): by the car's front corner on the side that is to the right of it as the eye sees it, between the car and
 * the card, unless the car stopped too near the wall there for them to stand (then the other). Seen from behind the car (a tall picture, `bayEye`), beside its rear door on the side
 * where the room is wider, far enough out that the car's tail never hides them.
 */
export function mechanicAt(bay: Bay, car: readonly number[], front: readonly number[], eye: readonly number[], tall = false): { at: [number, number, number]; yaw: number } {
  const fl = Math.hypot(front[0], front[2]) || 1, fx = front[0] / fl, fz = front[2] / fl, sx = -fz, sz = fx
  const W = bay.fit.widthM * M
  // (Across the room: which way +side goes, and the car's place in it.)
  const [lx0] = toRoom(bay.fit, car[0], car[2]), [lx1] = toRoom(bay.fit, car[0] + sx * 10, car[2] + sz * 10)
  // (Seen from behind, beside the rear door: nearer the eye, the edge of a narrow picture cuts them. Either way 17 cells or more off the car's middle line: nearer, a car still
  // settling as it comes in knocks them over.)
  const along = tall ? -8 : 17, side = tall ? 18 : 17
  // (Wide: on the side that is to the right of the car as the eye sees it, between the car and the card, unless the car
  // stopped too near the wall there for them to stand; seen at Avenue Body Shop and Fix Auto Folsom, #733.)
  const dx = car[0] - eye[0], dz = car[2] - eye[2], seen = (way: number) => (fx * along + sx * way * side) * -dz + (fz * along + sz * way * side) * dx
  const right = seen(1) >= seen(-1) ? 1 : -1
  const roomOn = (way: number) => { const [lx] = toRoom(bay.fit, car[0] + fx * along + sx * way * side, car[2] + fz * along + sz * way * side); return lx >= 5 && lx <= W - 5 }
  const away = tall ? ((lx1 > lx0) === (lx0 < W / 2) ? 1 : -1) : !roomOn(right) && roomOn(-right) ? -right : right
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
  /** Where a car is (cells), the way its nose points, and how fast it goes (metres a second); null once it is gone. `solver`: where its body last was, not where it is drawn. */
  where(car: T, source?: 'solver'): { at: readonly number[]; front: readonly number[]; speed: number } | null
  /** Only this car, at the delivery bay, may begin work during a bound delivery. */
  deliveryCar?(): T | null
  /** A story delivery takes over as the car comes in, at any speed, before a repair starts. It stops the car itself. */
  received?(): void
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
  /** Optional live preview of a picked colour/finish on the car in the bay before committing with `spray`. */
  preview?(car: T, paint: Respray | null): void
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
  // Whatever ends the work, the car leaves in the coat it really wears, a failed spray's preview included.
  const stop = () => { if (car && (phase === 'paint' || phase === 'spraying' || phase === 'finishing')) n.preview?.(car, wore); n.hold(false); go('leaving') }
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
    pick(paint) { if (phase === 'paint') { picked = paint; if (car) n.preview?.(car, paint) } },
    spray() { if (phase === 'paint') { fresh = false; go('spraying') } },
    finish() {
      if (phase !== 'paint' || !car || !bay) return
      n.preview?.(car, wore)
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
        const target = n.deliveryCar?.(), taken = !!target && !!n.received
        // At speed the car is drawn ahead of its body, through a wall its body is about to hit.
        const w = taken ? n.where(r, 'solver') : n.where(r)
        if (!w) return
        // Whoever takes the car over sets it down itself, so it is theirs as it comes in. At 3 m/s a player who drove in at
        // 6.5 (2026-12-19) was only noticed once the tool chests had stopped them.
        if (w.speed > 3 && !taken) return
        const b = n.bays().find((b) => inBay(b, w.at))
        if (!b || (target && (target !== r || b.site.id !== DELIVERY_GARAGE))) return
        if (taken) { n.received!(); return }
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
      // Out of the car, the car gone, or relocated clear of the bay: the work stops where it is.
      const w = car ? n.where(car) : null
      if (!car || r !== car || !w || !bay || outOf(bay, w.at)) { if (!busy) stop(); return }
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
