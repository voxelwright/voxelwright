// The cars the street only draws, told to the solver where somebody is thrown among them (#1405). The solver steps the few
// that somebody drives, struck or stopped (traffic-wake.ts). Of the rest it knew nothing, and whoever was run down went
// through the next car along. Where each is goes with the step, and there it is as solid to them as a simulated one
// (engine/core/src/bodies/drawn.rs).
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

const outlines = new WeakMap<Model, Float32Array>()

/** The rectangle round a model's cells at each height, from the road up: least and most x, least and most z, from its
 * middle in its own axes. As a simulated car's hull is taken (engine/core/src/bodies/hull.rs). */
export function outlineOf(m: Model): Float32Array {
  const known = outlines.get(m)
  if (known) return known
  const [sx, sy, sz] = m.size, cells = unrun(m.body.runs, sx * sy * sz, m.body.palette), rows = new Float32Array(sy * 4)
  for (let y = 0; y < sy; y++) {
    let x0 = sx, x1 = 0, z0 = sz, z1 = 0
    for (let z = 0; z < sz; z++) for (let x = 0; x < sx; x++) {
      if (!cells[x + sx * (z + sz * y)]) continue
      x0 = Math.min(x0, x); x1 = Math.max(x1, x + 1); z0 = Math.min(z0, z); z1 = Math.max(z1, z + 1)
    }
    if (x1 > x0) rows.set([x0 - sx / 2, x1 - sx / 2, z0 - sz / 2, z1 - sz / 2], y * 4)
  }
  outlines.set(m, rows)
  return rows
}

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

/** `Street.drawnCars`: the drawn cars near any of these places, in the words of drawn.rs (`DRAWN_HEAD`). */
export function createDrawnCars(tc: TrafficShared): Street['drawnCars'] {
  return (near) => {
    if (!near.length || !tc.hooks.isEnabled()) return new Float32Array(0)
    tc.ensureAllVehicleGrid()
    const found = new Map<Car, number>()
    for (const [x, , z] of near) {
      const n = tc.allVehicleGrid.queryAabb(x - NEAR - LONGEST, z - NEAR - LONGEST, x + NEAR + LONGEST, z + NEAR + LONGEST, tc.vehSlotScratch)
      for (let k = 0; k < n; k++) {
        const c = tc.vehicles.records[tc.vehSlotScratch[k]]
        // (One that lives is in the solver. While it wakes it is drawn still, and told: the solver leaves out whichever of
        // them it has itself.)
        if (!c || isEvicted(c.lifecycle) || vehicleThingOf(c.lifecycle)) continue
        const gap = Math.hypot(c.x - x, c.z - z) - Math.hypot(c.model.size[0], c.model.size[2]) / 2
        if (gap < NEAR) found.set(c, Math.min(gap, found.get(c) ?? Infinity))
      }
    }
    const cars = [...found].sort((a, b) => a[1] - b[1]).slice(0, MOST).map(([c]) => c)
    const out = new Float32Array(cars.reduce((n, c) => n + 11 + outlineOf(c.model).length, 0))
    let at = 0
    for (const c of cars) {
      const rows = outlineOf(c.model)
      // (Its turn is worked out and not read from `rot`: that is as old as the last time it was seen.)
      out.set([c.x, c.y, c.z, ...turnOf(c.model, c.heading, c.pitch, c.roll ?? 0), ...goes(c), rows.length / 4], at)
      out.set(rows, at + 11)
      at += 11 + rows.length
    }
    return out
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
