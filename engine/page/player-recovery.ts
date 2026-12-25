import type { MapData, MapPlace } from './nav-data.ts'
import { M } from './main/types.ts'
import { clearWay, type StandsFn } from './eye.ts'

export interface Column { x: number; z: number }
export interface Landing extends Column { y: number }
export interface RecoveryGround {
  /** Loading errors and missing tiles cannot supply a landing. */
  loaded(x: number, z: number, radius: number): boolean
  ground(x: number, z: number): number
  feet(x: number, z: number): number
  under?(x: number, y: number, z: number, depth: number): number
  kind(x: number, y: number, z: number): number
  /** Whether the world has a solid cell in the box above `y`. A car's box over a building takes 3 ms a cell of height to read. */
  occupied(x: number, y: number, z: number, radius: number, height: number): boolean
  /** Whether a loose thing or a car stands within `radius` of a body standing at `y`. */
  taken?(x: number, y: number, z: number, radius: number): boolean
  /** The middle of the nearest street that joins the rest of the city's, within `reach` cells. Absent where there is no map. */
  street?(x: number, z: number, reach: number): Column | null
  /** The floor of a road tunnel under this column, or a number far below any ground where there is none. */
  tunnel?(x: number, z: number): number
}
export interface Footprint { radius: number; height: number; rise: number; wheels?: readonly Column[] }

export const ON_FOOT_LANDING: Footprint = { radius: 4, height: 20, rise: 2 }

// Thresholds are in cells (1 cell = 10 cm). Each is a bound the checks observe, not a physical law.
/** A level (street, deck or tunnel floor) is the player's own when its floor is within 1.8 m: a car's ride height plus a ramp step, well under a storey. */
export const LEVEL_BAND = 18
/** Below the Bay's surface when a car's center is under 0.5 m, or a walker's feet are over 0.3 m under it. Wading a pier edge or a slipway stays above these. */
export const WATERLINE = { car: 5, foot: -3 }
/** Seabed deeper than 0.4 m, so a car sitting in a shallow puddle on the shore or a ford never counts as submerged. */
export const SEABED_DEPTH = -4
/** A jam is over once the player has moved more than 0.7 m from where it began: a car rocking against a wall stays under it, a driver backing out clears it. */
export const JAM_TRAVEL = 7

export function nearestPlace<T extends Column>(places: readonly T[], from: Column, eligible: (place: T) => boolean): T | null {
  let best: T | null = null, distance = Infinity
  for (const place of places) {
    if (!eligible(place)) continue
    const d = (place.x - from.x) ** 2 + (place.z - from.z) ** 2
    if (d < distance) { distance = d; best = place }
  }
  return best
}

/** The nearest map place of one kind (a hospital after a death, a police station after an arrest). `from` is in cells. */
export function facilityNear(places: readonly MapPlace[], kind: MapPlace['kind'], from: Column): MapPlace | null {
  return nearestPlace(places, { x: from.x / M, z: from.z / M }, (p) => p.kind === kind)
}

/** Center of the nearest dry raster pixel. World collision still decides where the player can stand. */
export function shoreNear(map: MapData, from: Column): Column | null {
  const dx = map.spanX * M / map.rw, dz = map.spanZ * M / map.rh
  const x0 = map.x0 * M + dx / 2, z0 = map.z0 * M + dz / 2
  let best: Column | null = null, distance = Infinity
  for (let row = 0; row < map.rh; row++) {
    const z = z0 + row * dz, zDistance = (z - from.z) ** 2
    if (zDistance >= distance) continue
    for (let col = 0; col < map.rw; col++) {
      if ((map.raster[(row * map.rw + col) * 2] & 15) === 0) continue
      const x = x0 + col * dx, d = (x - from.x) ** 2 + zDistance
      if (d < distance) { distance = d; best = { x: Math.round(x), z: Math.round(z) } }
    }
  }
  return best
}

/**
 * Work that can stop between small steps, each a few milliseconds at most. The page runs a search in short slices
 * (recovery.ts `inSlices`), so however much ground it has to look at, no frame waits for all of it.
 */
export type Search<T> = Generator<void, T, void>
/** Runs a search to its end in one go. */
export function finish<T>(search: Search<T>): T {
  for (;;) {
    const step = search.next()
    if (step.done) return step.value
  }
}

/**
 * The floor under a body at a column, or null. World coordinates are in cells. A landing needs dry support and a flat
 * footprint here, and an empty body volume besides.
 */
export function footingAt(g: RecoveryGround, x: number, z: number, body: Footprint, bay: boolean, level?: number): number | null {
  const { radius, rise } = body
  if (!g.loaded(x, z, radius)) return null
  // A destination belongs at street height unless an Unstuck request came from another level.
  // The actual ground query lets a car on a deck or in a tunnel stay there.
  const feet = level === undefined ? g.feet : (cx: number, cz: number) => g.under?.(cx, level + LEVEL_BAND, cz, 2 * LEVEL_BAND) ?? NaN
  const y = feet(x, z)
  if (!Number.isFinite(y) || (level === undefined
    ? (bay && y < 1) || y - g.ground(x, z) > 5
    : Math.abs(y - level) > LEVEL_BAND)) return null
  let floor = y
  for (let dx = -radius; dx <= radius; dx += radius) for (let dz = -radius; dz <= radius; dz += radius) {
    const f = feet(x + dx, z + dz)
    if (!Number.isFinite(f) || Math.abs(f - y) > rise) return null
    const under = g.kind(x + dx, f - 1, z + dz)
    if (!under || (under & 15) === 5) return null
    floor = Math.max(floor, f)
  }
  for (const wheel of body.wheels ?? []) {
    const wx = Math.floor(x + wheel.x), wz = Math.floor(z + wheel.z)
    const f = feet(wx, wz)
    if (!Number.isFinite(f) || Math.abs(f - floor) > rise) return null
    const under = g.kind(wx, f - 1, wz)
    if (!under || (under & 15) === 5) return null
  }
  return floor
}

/** A body's volume is read this many cells of height at a time: one is up to 5 ms for a car over a building. */
const BODY_BAND = 1
function* bodyFits(g: RecoveryGround, x: number, y: number, z: number, body: Footprint): Search<boolean> {
  if (g.taken?.(x, y, z, body.radius)) return false
  for (let up = 0; up < body.height; up += BODY_BAND) {
    if (g.occupied(x, y + up, z, body.radius, Math.min(BODY_BAND, body.height - up))) return false
    yield
  }
  // Traffic moves while the volume is read.
  return !g.taken?.(x, y, z, body.radius)
}

export function* landingSearch(g: RecoveryGround, x: number, z: number, body: Footprint, bay: boolean, level?: number): Search<Landing | null> {
  const y = footingAt(g, x, z, body, bay, level)
  return y !== null && (yield* bodyFits(g, x, y, z, body)) ? { x, y, z } : null
}
export const landingAt = (...ask: Parameters<typeof landingSearch>) => finish(landingSearch(...ask))

// Search a 60 m disc with a 1.5 m lattice. Sorting by the request's origin also works when the search
// is centered further inland, around a shoreline sample. Keep the search off the regular frame path.
const LANDING_STEP = 15
export const LANDING_REACH = 600
const offsets: Column[] = []
for (let z = -LANDING_REACH; z <= LANDING_REACH; z += LANDING_STEP) {
  for (let x = -LANDING_REACH; x <= LANDING_REACH; x += LANDING_STEP) {
    if (x * x + z * z <= LANDING_REACH ** 2) offsets.push({ x, z })
  }
}

/** The places a search tries, nearest to `from` first. */
function candidates(center: Column, from: Column, minDistance: number) {
  const cx = Math.round(center.x), cz = Math.round(center.z)
  return offsets.map((o) => {
    const x = cx + o.x, z = cz + o.z
    return { x, z, distance: (x - from.x) ** 2 + (z - from.z) ** 2 }
  }).filter((p) => p.distance >= minDistance ** 2).sort((a, b) => a.distance - b.distance)
}

/** The nearest landing to `from` inside the search disc, or the one nearest in height to `level` where none is on it. */
export function* nearestLandingSearch(g: RecoveryGround, center: Column, from: Column, body: Footprint, bay: boolean, minDistance = 0, level?: number): Search<Landing | null> {
  let closestLevel: Landing | null = null
  for (const p of candidates(center, from, minDistance)) {
    yield
    const floor = footingAt(g, p.x, p.z, body, bay, level)
    if (floor === null) continue
    const off = level === undefined ? 0 : Math.abs(floor - level), onLevel = off <= body.rise
    if (!onLevel && closestLevel && off >= Math.abs(closestLevel.y - level!)) continue
    if (!(yield* bodyFits(g, p.x, floor, p.z, body))) continue
    const land = { x: p.x, y: floor, z: p.z }
    if (onLevel) return land
    closestLevel = land
  }
  return closestLevel
}
export const findLanding = (...ask: Parameters<typeof nearestLandingSearch>) => finish(nearestLandingSearch(...ask))

/** A person or a car arriving somewhere should see this much open ground ahead: 8 m, a short block's width. */
export const CLEAR_AHEAD = 80
const HEADINGS = 16
/** Picking a heading looks this many times further than the clear distance a landing needs. */
const SCORE_REACH = 4
/** One cell, so a wall or a drop a single cell thick cannot fall between two samples. */
const RAY_STEP = 1
/** Rays across the body are this far apart, in cells. An obstacle under 20 cm wide can pass between two. */
const LATERAL_STEP = 2

/** How far a body spreads to each side of its line of travel. A car's half-width is under 1.2 m whatever its footprint radius. */
const halfWidth = (body: Footprint) => Math.min(body.radius, 12)
/** The columns across the body to look at: one every two cells, so a post between the middle and the edge is seen too. */
function across(body: Footprint): number[] {
  const side = halfWidth(body), laterals = [0]
  for (let l = LATERAL_STEP; l < side + LATERAL_STEP; l += LATERAL_STEP) laterals.push(-Math.min(l, side), Math.min(l, side))
  return laterals
}
/**
 * The floor of one column if a body can pass over it, or NaN: the ground has not loaded, it is water, or something is
 * in the way between what the body may step over and a person's head. Every cell of that height is looked at, so a slab
 * between two probes cannot slip through.
 */
function passable(g: RecoveryGround, x: number, z: number, body: Footprint, bay: boolean): number {
  const f = g.loaded(x, z, 0) ? g.feet(x, z) : NaN
  if (!Number.isFinite(f) || (bay && f < 1)) return NaN
  const under = g.kind(x, f - 1, z)
  if (!under || (under & 15) === 5) return NaN
  const low = body.rise + 1, top = Math.min(body.height, 20) - 1
  // One question for the whole height where the core can answer it: a cell at a time is most of a search's cost.
  if (g.under) return g.under(x, f + top, z, top - low + 1) > f + low ? NaN : f
  for (let h = low; h <= top; h++) if (g.kind(x, f + h, z) !== 0) return NaN
  return f
}
/** `passable` for one body, by column. A search remembers the answers. */
type FloorAt = (x: number, z: number) => number

/**
 * How far, in cells and up to `limit`, a body at `land` can go along `yaw` before something stops it: a wall,
 * a step taller than `rise`, water, a drop, or ground that has not loaded. Yaw follows the camera: 0 faces -z.
 * Rays every two cells across the body, out to its edge, so a gap narrower than the body does not count as open.
 */
export function clearAhead(g: RecoveryGround, land: Landing, yaw: number, body: Footprint, bay: boolean, limit = CLEAR_AHEAD): number {
  return runAhead((x, z) => passable(g, x, z, body, bay), land, yaw, body, limit)
}
function runAhead(floorAt: FloorAt, land: Landing, yaw: number, body: Footprint, limit: number): number {
  const dx = Math.sin(yaw), dz = -Math.cos(yaw)
  let nearest = limit
  for (const lateral of across(body)) {
    let previous = land.y
    for (let d = RAY_STEP; d <= nearest; d += RAY_STEP) {
      const x = Math.round(land.x + dx * d - dz * lateral), z = Math.round(land.z + dz * d + dx * lateral)
      const f = floorAt(x, z)
      if (!Number.isFinite(f) || Math.abs(f - previous) > body.rise) {
        nearest = d - RAY_STEP
        break
      }
      previous = f
    }
  }
  return nearest
}

/** The sixteen headings, a fixed grid from yaw 0 so landing selection and arrival judge the same ones. */
const HEADING_GRID = Array.from({ length: HEADINGS }, (_, i) => (i / HEADINGS) * Math.PI * 2)
/** The angle between two headings, 0 to pi. */
const turnBetween = (a: number, b: number) => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)))

/** Some heading from `land` has `limit` cells of open ground. A landing in a closed alley has none, and a better one may be a few steps away. */
export function opensOnto(g: RecoveryGround, land: Landing, body: Footprint, bay: boolean, limit = CLEAR_AHEAD): boolean {
  return HEADING_GRID.some((yaw) => clearAhead(g, land, yaw, body, bay, limit) >= limit)
}

/**
 * Whether a body can get from a landing to the rest of the city on the ground.
 *
 * - `open`: it reaches a street, or walks out past the edge of the area searched.
 * - `unknown`: it ran into ground that has not loaded before reaching either.
 * - `sealed`: it walked everywhere it could and met a wall, a drop or water all round. A hospital's courtyard is one (#1821).
 */
export type WayOut = 'open' | 'unknown' | 'sealed'
export interface OpenLanding extends Landing { way: WayOut }

/** Walks past the landing disc look this much further for a street, so a landing at its edge is judged too. */
const WALK_MARGIN = 300
/** How far the walk goes, each way from its center. */
const SEARCH_REACH = LANDING_REACH + WALK_MARGIN
/** The walk goes half a metre at a time. It divides `LANDING_STEP`, so every landing the search tries is on the walk's grid. */
const WALK_STEP = 5
/** The ground a landing search needs loaded, each way from its center: the walk, and one step of the whole body past its edge. */
export const landingGround = (body: Footprint) => SEARCH_REACH + WALK_STEP + halfWidth(body)
/** This near a street's middle, on asphalt, may be on the street. The narrowest are about 6 m wide and the map's lines sit a metre or two off. */
const ON_STREET = 40
/** A deck up to this far over a street's line means the line may be the deck's, not the ground's. */
const OVERHEAD = 300
const ASPHALT = 6
const CONCRETE = 7
const STEPS: readonly (readonly [number, number])[] = [[1, 0], [-1, 0], [0, 1], [0, -1]]
/** Head height above a standing person's feet, matching `person.ts` (`EYES`). */
const EYE_HEIGHT = 16.5
/** Desktop armed follow-camera offset behind the head (`person.ts` `BEHIND.desk` + `AIMS.carries`), in cells. */
const CAM_FULL_BACK = 46, CAM_OVER = 2, CAM_ASIDE = 9
/** Minimum unobstructed follow-camera distance behind the player (2.0 m), in cells. */
export const CAM_MIN_BACK = 20
/** Minimum horizontal wall clearance around a standing player at torso/head height (1.2 m), in cells. */
export const PLAYER_CLEAR_RADIUS = 12
/** Lateral clearance along the camera sightline: >= 1.0 m both sides (1.4 m for full sightline) and >= 2.4 m open on one side. */
const CAM_SIDE_MIN = 10, CAM_FULL_SIDE_MIN = 14, CAM_SIDE_OPEN = 24
/** Max distance from a street centerline to count as open sidewalk/street frontage (15 m, covers wide SF boulevards). */
const FRONTAGE_REACH = 150
const CLEAR_DIRS = Array.from({ length: 12 }, (_, i) => {
  const a = (i / 12) * Math.PI * 2
  return [Math.cos(a), Math.sin(a)] as const
})

/** Solid cells that block a third-person camera (`eye.ts` `standsBy`), treating unloaded ground as blocked without reading it. */
const standsFor = (g: RecoveryGround): StandsFn => (x, y, z) => {
  const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z)
  if (!g.loaded(ix, iz, 0)) return true
  const m = g.kind(ix, iy, iz) & 15
  return m !== 0 && m !== 5 && m !== 13
}

/** Whether a standing player at `land` has `radius` cells of horizontal clearance at torso and head height. */
export function playerClear(g: RecoveryGround, land: Landing, radius = PLAYER_CLEAR_RADIUS, stands = standsFor(g)): boolean {
  const torso = land.y + 10, head = land.y + 17
  for (const [cx, cz] of CLEAR_DIRS) {
    for (let d = 4; d <= radius; d += 2) {
      const x = land.x + cx * d, z = land.z + cz * d
      if (stands(x, torso, z) || stands(x, head, z)) return false
    }
  }
  return true
}

export interface CameraSightline {
  /** Minimum unobstructed camera distance behind the player (cells) across straight-back and desktop shoulder-offset rays. */
  readonly back: number
  /** True when the camera corridor out to at least `CAM_MIN_BACK` is clear on both sides and not wedged between walls. */
  readonly corridorOk: boolean
  /** True when `back >= CAM_MIN_BACK` and the minimum corridor is clear. */
  readonly clear: boolean
  /** True when `back` reaches full desktop follow distance and the full camera corridor is clear. */
  readonly full: boolean
}

function cameraCorridorOk(
  stands: StandsFn, hx: number, hy: number, hz: number, lx: number, lz: number, rx: number, rz: number, from: number, reach: number, sideMin: number,
): boolean {
  for (let d = from; ; d = Math.min(reach, d + 10)) {
    const t = d / CAM_FULL_BACK
    const px = hx - lx * d + rx * CAM_ASIDE * t, py = hy + CAM_OVER * t, pz = hz - lz * d + rz * CAM_ASIDE * t
    let left = CAM_SIDE_OPEN + 1, right = CAM_SIDE_OPEN + 1
    for (let s = 2; s <= CAM_SIDE_OPEN; s += 2) {
      if (left > CAM_SIDE_OPEN && stands(px - rx * s, py, pz - rz * s)) left = s
      if (right > CAM_SIDE_OPEN && stands(px + rx * s, py, pz + rz * s)) right = s
    }
    if (left < sideMin || right < sideMin || Math.max(left, right) < CAM_SIDE_OPEN) return false
    if (d >= reach) return true
  }
}

/** Evaluates the on-foot follow-camera sightline behind `land` when facing `yaw`. */
export function cameraSightline(g: RecoveryGround, land: Landing, yaw: number, stands = standsFor(g)): CameraSightline {
  const lx = Math.sin(yaw), lz = -Math.cos(yaw), rx = Math.cos(yaw), rz = Math.sin(yaw)
  const hx = land.x, hy = land.y + EYE_HEIGHT, hz = land.z
  const head = [hx, hy, hz]
  const offStraight = [-lx * CAM_FULL_BACK, CAM_OVER, -lz * CAM_FULL_BACK]
  const straightBack = clearWay(stands, head, offStraight) * Math.hypot(offStraight[0], offStraight[1], offStraight[2])
  if (straightBack < CAM_MIN_BACK) return { back: straightBack, corridorOk: false, clear: false, full: false }
  const offDesk = [-lx * CAM_FULL_BACK + rx * CAM_ASIDE, CAM_OVER, -lz * CAM_FULL_BACK + rz * CAM_ASIDE]
  const deskBack = clearWay(stands, head, offDesk) * Math.hypot(offDesk[0], offDesk[1], offDesk[2])
  const back = Math.min(straightBack, deskBack)
  if (back < CAM_MIN_BACK) return { back, corridorOk: false, clear: false, full: false }
  if (!cameraCorridorOk(stands, hx, hy, hz, lx, lz, rx, rz, 0, CAM_MIN_BACK, CAM_SIDE_MIN)) {
    return { back, corridorOk: false, clear: false, full: false }
  }
  const full = back >= CAM_FULL_BACK - 0.5 && cameraCorridorOk(stands, hx, hy, hz, lx, lz, rx, rz, 0, CAM_FULL_BACK, CAM_FULL_SIDE_MIN)
  return { back, corridorOk: true, clear: true, full }
}

export type FrontageKind = 'sidewalk' | 'street' | 'none'

/**
 * Whether `land` sits on an open paved sidewalk (`CONCRETE`) or carriageway (`ASPHALT`) directly fronting a street,
 * with no wall, steep drop or tunnel/deck mismatch between the landing and the road centerline.
 */
export function streetFrontage(g: RecoveryGround, land: Landing, stands = standsFor(g)): FrontageKind {
  const x = Math.round(land.x), z = Math.round(land.z)
  if (!g.loaded(x, z, 0)) return 'none'
  const f = g.feet(x, z)
  if (!Number.isFinite(f)) return 'none'
  const mat = g.kind(x, f - 1, z) & 15
  if (mat !== CONCRETE && mat !== ASPHALT) return 'none'
  if (g.street) {
    const road = g.street(x, z, FRONTAGE_REACH)
    if (!road) return 'none'
    const rx = Math.round(road.x), rz = Math.round(road.z)
    const tunnel = g.tunnel?.(rx, rz) ?? -Infinity
    if (tunnel > -1e6 && Math.abs(tunnel - land.y) > LEVEL_BAND) return 'none'
    if (g.under && g.under(rx, land.y + OVERHEAD, rz, OVERHEAD - LEVEL_BAND) > land.y + LEVEL_BAND) return 'none'
    const dx = road.x - x, dz = road.z - z, dist = Math.hypot(dx, dz)
    if (dist >= 1) {
      const ux = dx / dist, uz = dz / dist
      let prev = f
      for (let d = 2; d <= dist; d += 2) {
        const cx = Math.round(x + ux * d), cz = Math.round(z + uz * d)
        if (!g.loaded(cx, cz, 0)) return 'none'
        const cf = g.feet(cx, cz)
        if (!Number.isFinite(cf) || Math.abs(cf - prev) > 6 || stands(cx, cf + 12, cz)) return 'none'
        prev = cf
      }
    }
  }
  return mat === CONCRETE ? 'sidewalk' : 'street'
}

/** Remembers `passable` for every column near a search, in pages made as they are reached. */
function floorsNear(g: RecoveryGround, center: Column, body: Footprint, bay: boolean): FloorAt {
  const SIZE = 64, UNASKED = -0x80000000, BLOCKED = UNASKED + 1
  // Room past the walk for the last step out and the last look across to a street.
  const reach = SEARCH_REACH + SIZE, x0 = Math.round(center.x) - reach, z0 = Math.round(center.z) - reach
  const across = Math.ceil((2 * reach + 1) / SIZE)
  const pages: ({ floors: Int32Array; ground: RecoveryGround } | undefined)[] = new Array(across * across)
  const here: RecoveryGround = { ...g, loaded: () => true }
  return (x, z) => {
    const i = x - x0, j = z - z0, px = i >> 6, pz = j >> 6
    if (px < 0 || pz < 0 || px >= across || pz >= across) return passable(g, x, z, body, bay)
    // Asking after a tile costs about as much as reading a column, so one question covers a page that is all in.
    const page = pages[pz * across + px] ??= {
      floors: new Int32Array(SIZE * SIZE).fill(UNASKED),
      ground: g.loaded(x0 + px * SIZE + SIZE / 2, z0 + pz * SIZE + SIZE / 2, SIZE / 2) ? here : g,
    }
    const at = (j & 63) * SIZE + (i & 63), known = page.floors[at]
    if (known !== UNASKED) return known === BLOCKED ? NaN : known
    const f = passable(page.ground, x, z, body, bay)
    // Ground that has not loaded is asked again: it may come while the search waits its turn.
    if (Number.isFinite(f)) page.floors[at] = f
    else if (page.ground.loaded(x, z, 0)) page.floors[at] = BLOCKED
    return f
  }
}

/**
 * Judges landings around one search center. A step is allowed from A to B exactly when it is allowed from B to A, so
 * the places a walk reaches all share one answer. Each is walked once, however many landings ask.
 */
function wayOuts(g: RecoveryGround, floorAt: FloorAt, center: Column, body: Footprint) {
  const half = SEARCH_REACH / WALK_STEP, side = 2 * half + 1
  const x0 = Math.round(center.x) - SEARCH_REACH, z0 = Math.round(center.z) - SEARCH_REACH
  const verdicts: WayOut[] = ['open', 'unknown', 'sealed']
  /** 0 is not walked yet; otherwise one more than the verdict's index. */
  const judged = new Uint8Array(side * side)
  const laterals = across(body), width = halfWidth(body)
  // Asking about each place's tile is slow. One question covers them all once the whole area is in.
  const whole = g.loaded(Math.round(center.x), Math.round(center.z), landingGround(body))
  /** Every ray across the body starts level with its middle, climbs no more than `rise` a cell, and ends level with it. */
  const steps = (x: number, z: number, dx: number, dz: number) => {
    const from = floorAt(x, z), to = floorAt(x + dx * WALK_STEP, z + dz * WALK_STEP)
    // Written so that NaN, a column nobody can stand on, fails too.
    const level = (a: number, b: number) => Math.abs(a - b) <= body.rise
    if (!level(from, from) || !level(to, to)) return false
    for (const lateral of laterals) {
      let previous = floorAt(x - dz * lateral, z + dx * lateral)
      if (!level(previous, from)) return false
      for (let d = 1; d <= WALK_STEP; d++) {
        const f = floorAt(x + dx * d - dz * lateral, z + dz * d + dx * lateral)
        if (!level(f, previous)) return false
        previous = f
      }
      if (!level(previous, to)) return false
    }
    return true
  }
  /**
   * Standing on a street. The map's line is flat, so being near it proves nothing alone: a yard can share a wall with
   * the street, and the line can belong to a viaduct overhead or a tunnel below. The body has to get to the line.
   */
  const onStreet = (x: number, y: number, z: number) => {
    if ((g.kind(x, y - 1, z) & 15) !== ASPHALT) return false
    const road = g.street?.(x, z, ON_STREET)
    if (!road) return false
    const rx = Math.round(road.x), rz = Math.round(road.z)
    const tunnel = g.tunnel?.(rx, rz) ?? -Infinity
    if (tunnel > -1e6 && Math.abs(tunnel - y) > LEVEL_BAND) return false
    if (g.under && g.under(rx, y + OVERHEAD, rz, OVERHEAD - LEVEL_BAND) > y + LEVEL_BAND) return false
    const away = Math.hypot(rx - x, rz - z)
    return runAhead(floorAt, { x, y, z }, Math.atan2(rx - x, z - rz), body, away) >= away
  }
  function* walk(start: number): Search<WayOut> {
    // Toward the nearest street first, or straight away from the start where no street is known: open ground is
    // settled in a few dozen steps, and only a sealed place is walked in full.
    const sx = start % side, sz = Math.floor(start / side)
    const goal = g.street?.(x0 + sx * WALK_STEP, z0 + sz * WALK_STEP, 2 * SEARCH_REACH) ?? null
    const queue: number[][] = [], walked: number[] = [], reached = new Uint8Array(side * side)
    let low = 0, way: WayOut = 'sealed'
    const visit = (at: number) => {
      reached[at] = 1
      walked.push(at)
      const i = at % side, j = Math.floor(at / side)
      const rank = goal ? Math.hypot(x0 + i * WALK_STEP - goal.x, z0 + j * WALK_STEP - goal.z) / WALK_STEP
        : 2 * side - Math.hypot(i - sx, j - sz)
      const bucket = Math.floor(rank);
      (queue[bucket] ??= []).push(at)
      low = Math.min(low, bucket)
    }
    visit(start)
    search: for (;;) {
      while (low < queue.length && !queue[low]?.length) low++
      if (low >= queue.length) break
      yield
      const at = queue[low].pop()!
      const i = at % side, j = Math.floor(at / side), x = x0 + i * WALK_STEP, z = z0 + j * WALK_STEP
      if (onStreet(x, floorAt(x, z), z)) { way = 'open'; break }
      for (const [dx, dz] of STEPS) {
        const ni = i + dx, nj = j + dz, next = nj * side + ni
        const outside = ni < 0 || nj < 0 || ni >= side || nj >= side
        if (!outside && reached[next]) continue
        if (!whole && !g.loaded(x + dx * WALK_STEP, z + dz * WALK_STEP, width)) { way = 'unknown'; continue }
        if (!steps(x, z, dx, dz)) continue
        if (outside) { way = 'open'; break search }
        // Only ground that loaded since an earlier walk joins a place already judged. What that walk found still holds.
        if (judged[next]) {
          const there = verdicts[judged[next] - 1]
          if (there === 'open') { way = 'open'; break search }
          if (there === 'unknown') way = 'unknown'
          continue
        }
        visit(next)
      }
    }
    const mark = verdicts.indexOf(way) + 1
    for (const at of walked) judged[at] = mark
    return way
  }
  /** The way out from a point of the grid. A place where a body cannot stand has none. */
  return function* (x: number, z: number): Search<WayOut> {
    const at = (z - z0) / WALK_STEP * side + (x - x0) / WALK_STEP
    if (judged[at]) return verdicts[judged[at] - 1]
    return Number.isFinite(floorAt(x, z)) ? yield* walk(at) : 'sealed'
  }
}

export interface OpenLandingOptions {
  /** Prefer open paved sidewalk/street frontage (used for hospital and police station respawns). */
  readonly frontage?: boolean
}

/**
 * The nearest landing with a way out to the street, clear ground ahead, and (on foot) horizontal player clearance
 * plus an unobstructed follow-camera sightline that is never wedged between walls. When `options.frontage` is set,
 * open paved sidewalk/street frontage outranks off-street patches such as narrow garden strips. Where none has all of
 * these, the way out matters most, ground that may lead out beats ground that does not, and a sealed pocket is the
 * last resort. Not for decks or tunnels, whose floor the street-level ground query cannot judge.
 */
export function* openLandingSearch(
  g: RecoveryGround, center: Column, from: Column, body: Footprint, bay: boolean, minDistance = 0, options?: OpenLandingOptions,
): Search<OpenLanding | null> {
  const floorAt = floorsNear(g, center, body, bay), wayFrom = wayOuts(g, floorAt, center, body)
  const isFoot = body.radius <= ON_FOOT_LANDING.radius
  const wantFrontage = Boolean(options?.frontage && isFoot)
  const stands = isFoot ? standsFor(g) : null
  const maxBonus = wantFrontage ? 7 : isFoot ? 3 : 1
  // Way out dominates everything; within a way, frontage + camera sightline + horizontal player clearance outrank squeezed spots.
  const worthOf: Record<WayOut, number> = { open: 16, unknown: 8, sealed: 0 }
  let best: OpenLanding | null = null, worth = -1
  for (const { x, z } of candidates(center, from, minDistance)) {
    yield
    const y = footingAt(g, x, z, body, bay)
    if (y === null) continue
    const way = yield* wayFrom(x, z)
    const base = worthOf[way]
    if (base + maxBonus <= worth) continue
    const land = { x, y, z }
    let frontageBonus = 0
    if (wantFrontage) {
      const front = streetFrontage(g, land, stands!)
      frontageBonus = front === 'sidewalk' ? 4 : front === 'street' ? 2 : 0
      if (base + frontageBonus + 3 <= worth) continue
    }
    const need = worth - base
    const pClear = isFoot ? playerClear(g, land, PLAYER_CLEAR_RADIUS, stands!) : false
    if (isFoot && need >= 1 && !pClear) continue
    let hasAhead = false, camTier = 0
    for (const yaw of HEADING_GRID) {
      if (runAhead(floorAt, land, yaw, body, CLEAR_AHEAD) >= CLEAR_AHEAD) {
        hasAhead = true
        if (!isFoot || !pClear) break
        const sight = cameraSightline(g, land, yaw, stands!)
        if (sight.full) { camTier = 2; break }
        if (sight.clear && camTier < 1) camTier = 1
      }
      yield
    }
    const bonus = hasAhead ? (camTier > 0 ? frontageBonus + 1 + camTier : 1) : 0
    const value = base + bonus
    // The body's volume is the dearest question, so only a landing that would win is asked it.
    if (value <= worth || !(yield* bodyFits(g, x, y, z, body))) continue
    best = { x, y, z, way }
    worth = value
    if (worth === worthOf.open + maxBonus) break
  }
  return best
}
export const findOpenLanding = (...ask: Parameters<typeof openLandingSearch>) => finish(openLandingSearch(...ask))

/**
 * The heading to arrive with. A move that arrives already facing open ground with an unobstructed follow-camera
 * sightline keeps `prefer`; otherwise the grid heading with the cleanest camera sightline and most open ground wins,
 * the one nearest `prefer` on a tie. These are the headings `opensOnto` judges, so a landing it approved has one.
 * Facing a wall, the water a car just left, or turning a wall directly behind the follow camera is avoided whenever
 * another heading is clear.
 */
export function* headingSearch(g: RecoveryGround, land: Landing, prefer: number, body: Footprint, bay: boolean, limit = CLEAR_AHEAD): Search<number> {
  const floorAt = floorsNear(g, land, body, bay)
  const isFoot = body.radius <= ON_FOOT_LANDING.radius
  const preferAhead = runAhead(floorAt, land, prefer, body, limit)
  if (!isFoot) {
    if (preferAhead >= limit) return prefer
    let best = prefer, reach = -1, nearest = Infinity
    // Score further out than the limit, so of two headings that are both clear for 8 m the one that runs on wins. A bank
    // that is open for 8 m along the water's edge and then stops at the water loses to the street that keeps going.
    for (const yaw of HEADING_GRID) {
      yield
      const r = runAhead(floorAt, land, yaw, body, limit * SCORE_REACH), turn = turnBetween(yaw, prefer)
      if (r > reach || (r === reach && turn < nearest)) { best = yaw; reach = r; nearest = turn }
    }
    return best
  }
  const stands = standsFor(g)
  const preferOpen = preferAhead >= limit
  const preferSight = preferOpen ? cameraSightline(g, land, prefer, stands) : null
  if (preferSight?.full) return prefer
  let best = prefer
  let bestOpen = preferOpen ? 1 : 0
  let bestCam = preferSight?.clear ? 1 : 0
  // Keep an open heading with >= 2 m clear sightline unless a grid heading achieves full follow-camera clearance.
  let bestReach = preferOpen && bestCam > 0 ? Infinity : -1
  let nearest = 0
  for (const yaw of HEADING_GRID) {
    yield
    const r = runAhead(floorAt, land, yaw, body, limit * SCORE_REACH)
    const open = r >= limit ? 1 : 0
    const sight = open ? cameraSightline(g, land, yaw, stands) : null
    const cam = sight?.full ? 2 : sight?.clear ? 1 : 0
    const turn = turnBetween(yaw, prefer)
    const better =
      open !== bestOpen ? open > bestOpen
      : cam !== bestCam ? cam > bestCam
      : r !== bestReach ? r > bestReach
      : turn < nearest
    if (better) { best = yaw; bestOpen = open; bestCam = cam; bestReach = r; nearest = turn }
  }
  return best
}
export const openHeading = (...ask: Parameters<typeof headingSearch>) => finish(headingSearch(...ask))

/** Longest pause that is still the same attempt: a driver rocking a car swaps forward and back with the pedal at nothing between (#1972). */
const SWAP_S = 0.5

/** A jam takes sustained attempts to move, or sustained overlap with solid geometry. Time is in sim seconds. */
export function stuckDetector() {
  let elapsed = 0, idle = 0, linger = 0, startX = 0, startY = 0, startZ = 0, previousBody = 0
  const reset = () => { elapsed = idle = linger = 0 }
  return {
    reset,
    tick(dt: number, body: number, x: number, y: number, z: number, wantsMove: boolean, embedded: boolean) {
      if (body !== previousBody || Math.hypot(x - startX, y - startY, z - startZ) > JAM_TRAVEL) reset()
      previousBody = body
      if (!wantsMove && !embedded) {
        // Give the player time to take their fingers off the movement controls and use the prompt.
        idle += dt
        if (idle > SWAP_S) elapsed = 0
        linger = Math.max(0, linger - dt)
        return linger > 0
      }
      idle = 0
      if (!elapsed) { startX = x; startY = y; startZ = z }
      elapsed += dt
      if (elapsed >= (embedded ? 0.8 : 2.5)) linger = 3
      return linger > 0
    },
  }
}

/** Match the car solver's tip threshold. Brief airborne rolls are filtered by the caller. */
export const tipped = (rot: readonly number[]) => 1 - 2 * (rot[0] ** 2 + rot[2] ** 2) < 0.45

/** What a car is in: over the waterline, in water too shallow to sink in, in the Bay, or under something else (a road tunnel, ground still to load). */
export type WaterPlace = 'above' | 'shallow' | 'bay' | 'covered'
/** A splash is owed only after this long (seconds) well clear of the water, so a car bobbing at the surface stays quiet. */
const DRY_FOR = 0.4
/** Well clear: 0.5 m over the waterline. */
const DRY_ABOVE = WATERLINE.car + 5
/** Slower than 1 m/s a car slips in without a splash. */
const SPLASH_FROM = 10
/** 15 m/s makes the biggest splash: a fall of 11 m, or a short one at speed. */
const SPLASH_FULL = 150
/** How much the speed along the water adds to the speed down into it. */
const SPLASH_ALONG = 0.35
/** Faster than 250 m/s is a car put somewhere else, not one that moved. */
const PUT_ELSEWHERE = 2500

/** Tells when a car goes into the Bay (#2362). `tick` returns 0, or once an entry how hard it went in, up to 1. Positions are in cells. */
export function waterEntry() {
  let of = NaN, px = 0, py = 0, pz = 0, down = 0, along = 0, dry = 0
  return {
    tick(dt: number, id: number, x: number, y: number, z: number, place: WaterPlace): number {
      if (!(dt > 0)) return 0
      const dx = x - px, dy = y - py, dz = z - pz
      const same = of === id && Math.hypot(dx, dy, dz) < PUT_ELSEWHERE * dt
      of = id; px = x; py = y; pz = z
      if (!same) { down = along = dry = 0; return 0 }
      // Smoothed over 50 ms: the drawn place moves unevenly from frame to frame.
      const k = 1 - Math.exp(-dt / 0.05)
      down += (-dy / dt - down) * k
      along += (Math.hypot(dx, dz) / dt - along) * k
      if (place === 'above') {
        if (dry < DRY_FOR && y >= DRY_ABOVE) dry += dt
        else if (dry < DRY_FOR) dry = 0
        return 0
      }
      // Wading on from a slipway or a ford can still end in deep water.
      if (place === 'shallow') return 0
      const owed = place === 'bay' && dry >= DRY_FOR
      dry = 0
      const speed = Math.max(0, down) + SPLASH_ALONG * along
      return owed && speed >= SPLASH_FROM ? Math.min(1, speed / SPLASH_FULL) : 0
    },
  }
}
