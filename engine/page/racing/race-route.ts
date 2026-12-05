// The Race HUD's arrow along the road (#704): where to steer next, not where the next gate lies. The straight line to a gate
// points behind the car in Bay to Broadway's tunnel (the route runs west through the bore and turns back east to Washington
// Square), so the arrow aims at a look-ahead point on the racing line instead (features/racing.ts `racingLine`), as an
// arcade racer's guide does: 40 m ahead standing, 80 m ahead from 30 m/s (108 km/h), and never past the gate it leads to.
// The distance readout is the route's, from the car to that gate.
//
// Pure, in metres, and run once a frame: the car's place on the line is tracked from where it was (a window of the
// line, so a route that comes back past itself is not mistaken for the car's place), and it falls back to the straight line when
// the car is not on the line (a shortcut, a spin, a break, a restart before `reset`). Nothing here reads the clock or the world.

import { checkpointGuide } from './race-hud.ts'

/** Look-ahead from the car along the line, metres: standing, and from `FAST` m/s. */
export const LOOK_MIN = 40, LOOK_MAX = 80, FAST = 30
/** How far (metres) from the line the car still counts as on it. */
export const ON_LINE = 60
/** The window of the line searched for the car, metres behind and ahead of where it was. */
const BEHIND = 30, AHEAD = 250, LOST = 1000

export interface RouteGate { readonly x: number; readonly z: number; readonly radius: number }
export interface RouteCar { readonly x: number; readonly z: number; readonly yaw: number }
export interface RouteGuideOut {
  /** Radians off the car's nose, positive to the right. */
  bearing: number
  /** Metres to the gate: along the route when `onRoute`, else in a straight line. */
  distance: number
  /** Whether the arrow follows the route (false: the straight line to the gate). */
  onRoute: boolean
}
export interface RouteGuide {
  /** The car is back at the start of the line (a restart). */
  reset(): void
  /** The guide to gate `gate` (an index into the gates given, the next one the race wants), or null with no such gate. */
  update(car: RouteCar, speed: number, gate: number, out?: RouteGuideOut): RouteGuideOut | null
  /** Where along the line (metres) each gate is. */
  readonly gateAt: readonly number[]
  readonly length: number
}

const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a))

/**
 * The guide over `line` (x, z metres, in order) for `gates` (in the order they are taken, every lap's). Null when the line has
 * no length. A gate is placed at the first point of the line, from the previous gate on, that comes within its radius, else at
 * the line's nearest point to it from there on.
 */
export function routeGuide(line: ArrayLike<number>, gates: readonly RouteGate[]): RouteGuide | null {
  const n = Math.floor(line.length / 2)
  if (n < 2) return null
  const cum = new Float64Array(n)
  for (let i = 1; i < n; i++) cum[i] = cum[i - 1] + Math.hypot(line[2 * i] - line[2 * i - 2], line[2 * i + 1] - line[2 * i - 1])
  const length = cum[n - 1]
  if (!(length > 0)) return null

  /** The nearest point of segment i to (x, z): its fraction along it, and its distance. */
  const near = (i: number, x: number, z: number) => {
    const ax = line[2 * i], az = line[2 * i + 1], dx = line[2 * i + 2] - ax, dz = line[2 * i + 3] - az, len2 = dx * dx + dz * dz
    const u = len2 > 0 ? Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / len2)) : 0
    return { u, d: Math.hypot(ax + u * dx - x, az + u * dz - z) }
  }
  /** The segment holding arclength `s`. */
  const segAt = (s: number) => {
    let lo = 0, hi = n - 2
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (cum[m] <= s) lo = m; else hi = m - 1 }
    return lo
  }
  /** The nearest point of the line to (x, z) over arclengths `from`..`to`: its arclength and distance. */
  const search = (x: number, z: number, from: number, to: number) => {
    let bestS = -1, bestD = Infinity
    for (let i = segAt(Math.max(0, from)); i < n - 1 && cum[i] <= to; i++) {
      const { u, d } = near(i, x, z)
      if (d < bestD - 1e-9) { bestD = d; bestS = cum[i] + u * (cum[i + 1] - cum[i]) }
    }
    return { s: bestS, d: bestD }
  }
  const gateAt: number[] = []
  let from = 0
  for (const g of gates) {
    let hit = -1
    for (let i = segAt(from); i < n - 1; i++) {
      const { u, d } = near(i, g.x, g.z)
      if (d <= g.radius) { hit = Math.max(from, cum[i] + u * (cum[i + 1] - cum[i])); break }
    }
    if (hit < 0) hit = Math.max(from, search(g.x, g.z, from, length).s)
    gateAt.push(hit)
    from = hit
  }
  const pointAt = (s: number, out: number[]) => {
    const i = segAt(Math.min(Math.max(s, 0), length)), seg = cum[i + 1] - cum[i], u = seg > 0 ? Math.min(1, Math.max(0, (s - cum[i]) / seg)) : 0
    out[0] = line[2 * i] + (line[2 * i + 2] - line[2 * i]) * u
    out[1] = line[2 * i + 1] + (line[2 * i + 3] - line[2 * i + 1]) * u
  }

  let along = 0, lost = true
  const P = [0, 0]
  return {
    gateAt, length,
    reset() { along = 0; lost = true },
    update(car, speed, gate, out = { bearing: 0, distance: 0, onRoute: false }) {
      const g = gates[gate]
      if (!g) return null
      const straight = () => {
        const s = checkpointGuide(car, { x: g.x, z: g.z })
        out.bearing = s.bearing; out.distance = s.distance; out.onRoute = false
        return out
      }
      // The car's place on the line: near where it was; a car that has not been placed (or has been off the line) looks a kilometre ahead of where it was.
      const found = lost ? search(car.x, car.z, along - BEHIND, along + LOST) : search(car.x, car.z, along - BEHIND, along + AHEAD)
      if (found.s < 0 || found.d > ON_LINE) { lost = true; return straight() }
      lost = false; along = found.s
      const to = gateAt[gate]
      if (along > to + g.radius) return straight() // past the gate and not through it: it is behind, the straight line back is the way
      const look = LOOK_MIN + (LOOK_MAX - LOOK_MIN) * Math.min(1, Math.max(0, speed) / FAST)
      pointAt(Math.min(along + look, to), P)
      const b = checkpointGuide(car, { x: P[0], z: P[1] })
      out.bearing = b.distance < 1 ? 0 : wrap(b.bearing); out.distance = Math.max(0, to - along); out.onRoute = true
      return out
    },
  }
}
