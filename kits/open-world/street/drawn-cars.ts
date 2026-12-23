// The street's cars as a body meets them that is not a car: somebody thrown among them (#1405), and somebody on foot who
// climbs one, stands on it and rides it (#2498). The solver steps the few that somebody drives, struck or stopped
// (traffic-wake.ts). Of the rest it knew nothing, and whoever was run down went through the next car along. Where each is
// goes with the step, and there it is as solid to them as a simulated one (engine/core/src/bodies/drawn.rs).
import { newDeck, outlineKept, wordsOf } from '../../../engine/page/decks.ts'
import type { Car, Model, Street, StrikeCar } from '../../../engine/page/street-api.ts'
import { unrun } from '../../../engine/page/runs.ts'
import { turnOf } from './models-render.ts'
import { BACK_SPEED } from './traffic-drive.ts'
import type { TrafficShared } from './traffic-state.ts'
import { isEvicted, unwrapLifecycle, vehicleThingOf, vehicleUTurnOf } from './vehicles.ts'

/** How far from somebody's middle a car's side may be for them to meet before the next few steps are told of (cells): both
 * together at 150 km/h for a tenth of a second, and their own length. */
const NEAR = 50
/** Half the longest car there is, a tram (cells). */
const LONGEST = 160
/** The most cars told at once (drawn.rs `DRAWN_MOST`): the nearest. */
const MOST = 32

/** The rectangle round a model's cells at each height, from the road up (engine/page/decks.ts `outlineOfCells`). */
export const outlineOf = (m: Model): Float32Array => outlineKept(m, m.size, () => unrun(m.body.runs, m.size[0] * m.size[1] * m.size[2], m.body.palette))

/** How a car goes (cells a second). Backing up and turning about its place is moved with no speed told in `v`. */
function goes(c: Car): [number, number, number] {
  const about = vehicleUTurnOf(c.lifecycle)
  if (about) {
    const f = Math.min(1, about.t / about.dur), pace = 6 * f * (1 - f) / about.dur
    return [(about.toX - about.fromX) * pace, 0, (about.toZ - about.fromZ) * pace]
  }
  const v = (c.backing ?? 0) > 0 ? -BACK_SPEED : c.v, flat = Math.cos(c.pitch) * v
  return [Math.cos(c.heading) * flat, Math.sin(c.pitch) * v, Math.sin(c.heading) * flat]
}

/** Where a car was when it was last asked about, and how it had gone since the time before: across its lane and round a bend
 * as well, which `goes` does not know. */
interface Track { x: number; y: number; z: number; heading: number; t: number; vel: [number, number, number]; turning: number }
/** How long ago it may have been asked about for that to be its speed now (seconds), and what no car goes at: it was put there. */
const FRESH = 0.2, LEAPS = 900
function createTracks(now: () => number) {
  const tracks = new WeakMap<Car, Track>()
  return (c: Car): Track => {
    const t = now(), was = tracks.get(c)
    if (was && was.t === t && was.x === c.x && was.z === c.z) return was
    const dt = was ? t - was.t : 0, vel: [number, number, number] = was && dt > 1e-4 && dt < FRESH ? [(c.x - was.x) / dt, (c.y - was.y) / dt, (c.z - was.z) / dt] : [NaN, 0, 0]
    const known = Math.hypot(...vel) < LEAPS
    let by = was ? c.heading - was.heading : 0
    by -= Math.round(by / (Math.PI * 2)) * Math.PI * 2
    const track = { x: c.x, y: c.y, z: c.z, heading: c.heading, t, vel: known ? vel : goes(c), turning: known ? Math.max(-3, Math.min(3, by / dt)) : 0 }
    tracks.set(c, track)
    return track
  }
}

/** `Street.drawnCars` and `Street.decks`. */
export function createDrawnCars(tc: TrafficShared): Pick<Street, 'drawnCars' | 'decks'> {
  const track = createTracks(() => tc.simTimeNow())
  /** Every car whose side is within `reach` of a place, by how near it is. */
  const about = (x: number, z: number, reach: number, found: Map<Car, number>) => {
    const n = tc.allVehicleGrid.queryAabb(x - reach - LONGEST, z - reach - LONGEST, x + reach + LONGEST, z + reach + LONGEST, tc.vehSlotScratch)
    for (let k = 0; k < n; k++) {
      const c = tc.vehicles.records[tc.vehSlotScratch[k]]
      // (One that lives is in the solver. While it wakes it is drawn still, and told: the solver leaves out whichever of
      // them it has itself.)
      if (!c || isEvicted(c.lifecycle) || vehicleThingOf(c.lifecycle)) continue
      const gap = Math.hypot(c.x - x, c.z - z) - Math.hypot(c.model.size[0], c.model.size[2]) / 2
      if (gap < reach) found.set(c, Math.min(gap, found.get(c) ?? Infinity))
    }
  }
  const nearest = (found: Map<Car, number>) => [...found].sort((a, b) => a[1] - b[1]).slice(0, MOST).map(([c]) => c)
  // (Its turn is worked out and not read from `rot`: that is as old as the last time it was seen.)
  const lies = (c: Car) => turnOf(c.model, c.heading, c.pitch, c.roll ?? 0)
  const asked = new Map<Car, number>()
  return {
    drawnCars(near, reach = NEAR) {
      if (!near.length || !tc.hooks.isEnabled()) return new Float32Array(0)
      tc.ensureAllVehicleGrid()
      const found = new Map<Car, number>()
      for (const [x, , z] of near) about(x, z, reach, found)
      const cars = nearest(found), out = new Float32Array(cars.reduce((n, c) => n + 12 + outlineOf(c.model).length, 0))
      let at = 0
      for (const c of cars) {
        const rows = outlineOf(c.model), { vel, turning } = track(c)
        out.set(wordsOf({ at: [c.x, c.y, c.z], rot: lies(c), vel, turning, rows }), at)
        out.set(rows, at + 12)
        at += 12 + rows.length
      }
      return out
    },
    decks(x, z, reach, out) {
      if (!tc.hooks.isEnabled()) return 0
      tc.ensureAllVehicleGrid()
      asked.clear()
      about(x, z, reach, asked)
      let n = 0
      for (const c of nearest(asked)) {
        const d = out[n] ??= newDeck(), { vel, turning } = track(c)
        d.of = c; d.rows = outlineOf(c.model); d.turning = turning; d.lives = false
        d.at[0] = c.x; d.at[1] = c.y; d.at[2] = c.z
        d.rot = lies(c)
        for (let a = 0; a < 3; a++) d.vel[a] = vel[a]
        n++
      }
      return n
    },
  }
}

/** `Street.carsToStrike` (#2363). Asked every frame while something falls: it reads the grid and makes nothing once warm. */
export function createCarsToStrike(tc: TrafficShared): Street['carsToStrike'] {
  const pool: StrikeCar[] = []
  return (x, z, r, out) => {
    tc.ensureAllVehicleGrid()
    const n = tc.allVehicleGrid.queryRadius(x, z, r, tc.vehSlotScratch)
    let found = 0
    for (let k = 0; k < n; k++) {
      const c = tc.vehicles.records[tc.vehSlotScratch[k]]
      if (!c || c.kind === 'cable' || c.kind === 'tram' || isEvicted(c.lifecycle) || unwrapLifecycle(c.lifecycle).kind === 'showcase') continue
      const police = c.emergency === 'police' && c.kind === 'traffic'
      // (What falls meets a car with a body in the solver by itself, the player's among them.)
      if (!police && vehicleThingOf(c.lifecycle)) continue
      const dx = c.x - x, dz = c.z - z, reach = r + c.model.long / 2
      if (dx * dx + dz * dz >= reach * reach) continue
      const item = pool[found] ??= { id: 0, x: 0, y: 0, z: 0, heading: 0, long: 0, wide: 0, high: 0, police: false }
      item.id = c.id; item.x = c.x; item.y = c.y; item.z = c.z; item.heading = c.heading
      item.long = c.model.long; item.wide = c.model.wide; item.high = c.model.size[1]; item.police = police
      out[found++] = item
    }
    // (Cut to length at the end: an array set to no length gives its store back, and fills a new one.)
    if (out.length !== found) out.length = found
    return out
  }
}
