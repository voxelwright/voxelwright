import type { MapData, MapPlace } from './nav-data.ts'
import { M } from './main/types.ts'

export interface Column { x: number; z: number }
export interface Landing extends Column { y: number }
export interface RecoveryGround {
  /** Loading errors and missing tiles cannot supply a landing. */
  loaded(x: number, z: number, radius: number): boolean
  ground(x: number, z: number): number
  feet(x: number, z: number): number
  under?(x: number, y: number, z: number, depth: number): number
  kind(x: number, y: number, z: number): number
  occupied(x: number, y: number, z: number, radius: number, height: number): boolean
  /** The middle of the nearest street that joins the rest of the city's, within `reach` cells. Absent where there is no map. */
  street?(x: number, z: number, reach: number): Column | null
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
 * World coordinates are in cells. A landing needs dry support, a flat footprint, and an empty body volume. `consider`
 * can turn a place down before its body volume is read, which for a car is most of the cost.
 */
export function landingAt(g: RecoveryGround, x: number, z: number, body: Footprint, bay: boolean, level?: number, consider?: (x: number, z: number) => boolean): Landing | null {
  const { radius, height, rise } = body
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
  if (consider?.(x, z) === false || g.occupied(x, floor, z, radius, height)) return null
  return { x, y: floor, z }
}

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

/**
 * The nearest landing to `from` inside the search disc. With `accept`, the nearest landing it approves wins, and the
 * nearest valid one is the fallback, so a place with no approved landing still gets someone. `consider` is `landingAt`'s.
 */
export function findLanding(g: RecoveryGround, center: Column, from: Column, body: Footprint, bay: boolean, minDistance = 0, level?: number, accept?: (land: Landing) => boolean, consider?: (x: number, z: number) => boolean): Landing | null {
  const cx = Math.round(center.x), cz = Math.round(center.z)
  const points = offsets.map((o) => {
    const x = cx + o.x, z = cz + o.z
    return { x, z, distance: (x - from.x) ** 2 + (z - from.z) ** 2 }
  }).sort((a, b) => a.distance - b.distance)
  let closestLevel: Landing | null = null, unapproved: Landing | null = null
  for (const p of points) {
    if (p.distance < minDistance ** 2) continue
    const land = landingAt(g, p.x, p.z, body, bay, level, consider)
    if (!land) continue
    if (level === undefined || Math.abs(land.y - level) <= body.rise) {
      if (!accept || accept(land)) return land
      unapproved ??= land
      continue
    }
    if (!closestLevel || Math.abs(land.y - level) < Math.abs(closestLevel.y - level)) closestLevel = land
  }
  return unapproved ?? closestLevel
}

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
  for (let h = body.rise + 1, top = Math.min(body.height, 20) - 1; h <= top; h++) if (g.kind(x, f + h, z) !== 0) return NaN
  return f
}

/**
 * How far, in cells and up to `limit`, a body at `land` can go along `yaw` before something stops it: a wall,
 * a step taller than `rise`, water, a drop, or ground that has not loaded. Yaw follows the camera: 0 faces -z.
 * Rays every two cells across the body, out to its edge, so a gap narrower than the body does not count as open.
 */
export function clearAhead(g: RecoveryGround, land: Landing, yaw: number, body: Footprint, bay: boolean, limit = CLEAR_AHEAD): number {
  const dx = Math.sin(yaw), dz = -Math.cos(yaw)
  let nearest = limit
  for (const lateral of across(body)) {
    let previous = land.y
    for (let d = RAY_STEP; d <= nearest; d += RAY_STEP) {
      const x = Math.round(land.x + dx * d - dz * lateral), z = Math.round(land.z + dz * d + dx * lateral)
      const f = passable(g, x, z, body, bay)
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
/** The ground a landing search needs loaded, each way from its center. */
export const SEARCH_REACH = LANDING_REACH + WALK_MARGIN
/** The walk goes half a metre at a time. It divides `LANDING_STEP`, so every landing the search tries is on the walk's grid. */
const WALK_STEP = 5
/** This near a street's middle, on asphalt, is on the street. The narrowest are about 6 m wide and the map's lines sit a metre or two off. */
const ON_STREET = 40
const ASPHALT = 6
const STEPS: readonly (readonly [number, number])[] = [[1, 0], [-1, 0], [0, 1], [0, -1]]

/**
 * Judges landings around one search center. It remembers every place it has walked, so the hundreds of landings a
 * sealed courtyard offers cost one walk between them.
 */
function wayOuts(g: RecoveryGround, center: Column, body: Footprint, bay: boolean) {
  const half = Math.floor(SEARCH_REACH / WALK_STEP), side = 2 * half + 1
  const x0 = Math.round(center.x) - half * WALK_STEP, z0 = Math.round(center.z) - half * WALK_STEP
  const verdicts: WayOut[] = ['open', 'unknown', 'sealed']
  /** 0 is not walked yet; otherwise one more than the verdict's index. */
  const judged = new Uint8Array(side * side)
  const floors = new Map<number, number>()
  const laterals = across(body), width = side * WALK_STEP + 2 * body.radius
  // Asking about each column's tile is slow. One question covers them all once the whole area is in.
  const whole = g.loaded(Math.round(center.x), Math.round(center.z), SEARCH_REACH)
  const ground: RecoveryGround = whole ? { ...g, loaded: () => true } : g
  const floorAt = (x: number, z: number) => {
    const key = (z - z0 + body.radius) * width + x - x0 + body.radius
    let f = floors.get(key)
    if (f === undefined) floors.set(key, f = passable(ground, x, z, body, bay))
    return f
  }
  /** One step along the grid, by the same rule `clearAhead` walks a heading. */
  const steps = (x: number, z: number, y: number, dx: number, dz: number) => {
    for (const lateral of laterals) {
      let previous = y
      for (let d = 1; d <= WALK_STEP; d++) {
        const f = floorAt(x + dx * d - dz * lateral, z + dz * d + dx * lateral)
        if (!Number.isFinite(f) || Math.abs(f - previous) > body.rise) return false
        previous = f
      }
    }
    return true
  }
  const walk = (start: number, y: number): WayOut => {
    // Toward the nearest street first, or straight away from the start where no street is known: open ground is
    // settled in a few dozen steps, and only a sealed place is walked in full.
    const sx = start % side, sz = Math.floor(start / side)
    const goal = g.street?.(x0 + sx * WALK_STEP, z0 + sz * WALK_STEP, 2 * SEARCH_REACH) ?? null
    const queue: number[][] = []
    let low = 0, way: WayOut = 'sealed'
    const walked = new Map<number, number>()
    const visit = (at: number, floor: number) => {
      walked.set(at, floor)
      const i = at % side, j = Math.floor(at / side)
      const rank = goal ? Math.hypot(x0 + i * WALK_STEP - goal.x, z0 + j * WALK_STEP - goal.z) / WALK_STEP
        : 2 * side - Math.hypot(i - sx, j - sz)
      const bucket = Math.floor(rank);
      (queue[bucket] ??= []).push(at)
      low = Math.min(low, bucket)
    }
    visit(start, y)
    search: for (;;) {
      while (low < queue.length && !queue[low]?.length) low++
      if (low >= queue.length) break
      const at = queue[low].pop()!, floor = walked.get(at)!
      const i = at % side, j = Math.floor(at / side), x = x0 + i * WALK_STEP, z = z0 + j * WALK_STEP
      if ((g.kind(x, floor - 1, z) & 15) === ASPHALT && g.street?.(x, z, ON_STREET)) { way = 'open'; break }
      for (const [dx, dz] of STEPS) {
        const ni = i + dx, nj = j + dz
        if (ni < 0 || nj < 0 || ni >= side || nj >= side) { way = 'open'; break search }
        const next = nj * side + ni
        if (walked.has(next)) continue
        if (!whole && !g.loaded(x + dx * WALK_STEP, z + dz * WALK_STEP, halfWidth(body))) { way = 'unknown'; continue }
        if (!steps(x, z, floor, dx, dz)) continue
        if (judged[next] === 1) { way = 'open'; break search }
        visit(next, floorAt(x + dx * WALK_STEP, z + dz * WALK_STEP))
      }
    }
    const mark = verdicts.indexOf(way) + 1
    for (const at of walked.keys()) judged[at] = mark
    return way
  }
  /** The way out from a point of the grid. A place where a body cannot stand has none. */
  return (x: number, z: number): WayOut => {
    const at = (z - z0) / WALK_STEP * side + (x - x0) / WALK_STEP
    if (judged[at]) return verdicts[judged[at] - 1]
    const y = floorAt(x, z)
    return Number.isFinite(y) ? walk(at, y) : 'sealed'
  }
}

/**
 * The nearest landing with a way out to the street and clear ground ahead. Where none has both, the way out matters
 * more than the view, ground that may lead out beats ground that does not, and a sealed pocket is the last resort.
 * Not for decks or tunnels, whose floor the street-level ground query cannot judge.
 */
export function findOpenLanding(g: RecoveryGround, center: Column, from: Column, body: Footprint, bay: boolean, minDistance = 0): OpenLanding | null {
  const wayFrom = wayOuts(g, center, body, bay)
  // A landing is worth its way out, and one more with clear ground ahead.
  const worthOf: Record<WayOut, number> = { open: 4, unknown: 2, sealed: 0 }
  let best: OpenLanding | null = null, worth = -1
  findLanding(g, center, from, body, bay, minDistance, undefined, (land) => {
    const way = wayFrom(land.x, land.z)
    const value = worthOf[way] + (opensOnto(g, land, body, bay) ? 1 : 0)
    if (value > worth) { best = { ...land, way }; worth = value }
    return value === worthOf.open + 1
  },
  // With a landing in hand, the walk decides first: it costs far less than reading a car's body volume.
  (x, z) => worth < 0 || worthOf[wayFrom(x, z)] + 1 > worth)
  return best
}

/**
 * The heading to arrive with. A move that arrives already facing open ground keeps `prefer`; otherwise the
 * grid heading with the most open ground wins, the one nearest `prefer` on a tie. These are the headings `opensOnto` judges, so a landing it approved has one. Facing the wall of the alley a hospital
 * opens onto, or the Bay a car just left, is never the answer when another way is clear.
 */
export function openHeading(g: RecoveryGround, land: Landing, prefer: number, body: Footprint, bay: boolean, limit = CLEAR_AHEAD): number {
  if (clearAhead(g, land, prefer, body, bay, limit) >= limit) return prefer
  let best = prefer, reach = -1, nearest = Infinity
  // Score further out than the limit, so of two headings that are both clear for 8 m the one that runs on wins. A bank
  // that is open for 8 m along the water's edge and then stops at the water loses to the street that keeps going.
  for (const yaw of HEADING_GRID) {
    const r = clearAhead(g, land, yaw, body, bay, limit * SCORE_REACH), turn = turnBetween(yaw, prefer)
    if (r > reach || (r === reach && turn < nearest)) { best = yaw; reach = r; nearest = turn }
  }
  return best
}

/** A jam takes sustained attempts to move, or sustained overlap with solid geometry. Time is in sim seconds. */
export function stuckDetector() {
  let elapsed = 0, linger = 0, startX = 0, startY = 0, startZ = 0, previousBody = 0
  const reset = () => { elapsed = linger = 0 }
  return {
    reset,
    tick(dt: number, body: number, x: number, y: number, z: number, wantsMove: boolean, embedded: boolean) {
      if (body !== previousBody || Math.hypot(x - startX, y - startY, z - startZ) > JAM_TRAVEL) reset()
      previousBody = body
      if (!wantsMove && !embedded) {
        // Give the player time to take their fingers off the movement controls and use the prompt.
        elapsed = 0
        linger = Math.max(0, linger - dt)
        return linger > 0
      }
      if (!elapsed) { startX = x; startY = y; startZ = z }
      elapsed += dt
      if (elapsed >= (embedded ? 0.8 : 2.5)) linger = 3
      return linger > 0
    },
  }
}

/** Match the car solver's tip threshold. Brief airborne rolls are filtered by the caller. */
export const tipped = (rot: readonly number[]) => 1 - 2 * (rot[0] ** 2 + rot[2] ** 2) < 0.45
