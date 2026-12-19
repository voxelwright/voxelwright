// The cars the street only draws, told to the solver where somebody is thrown among them (#1405). The solver steps the few
// that somebody drives, struck or stopped (traffic-wake.ts). Of the rest it knew nothing, and whoever was run down went
// through the next car along. Where each is goes with the step, and there it is as solid to them as a simulated one
// (engine/core/src/bodies/drawn.rs).
import type { Car, Model, Street } from '../../../engine/page/street-api.ts'
import { unrun } from '../../../engine/page/runs.ts'
import { turnOf } from './models-render.ts'
import type { TrafficContext } from './traffic-state.ts'
import { isEvicted, vehicleThingOf } from './vehicles.ts'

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

/** `Street.drawnCars`: the drawn cars near any of these places, in the words of drawn.rs (`DRAWN_HEAD`). */
export function createDrawnCars(tc: TrafficContext): Street['drawnCars'] {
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
      const rows = outlineOf(c.model), up = Math.sin(c.pitch), flat = Math.cos(c.pitch) * c.v
      out.set([c.x, c.y, c.z, ...c.rot ?? turnOf(c.model, c.heading, c.pitch, c.roll ?? 0), Math.cos(c.heading) * flat, up * c.v, Math.sin(c.heading) * flat, rows.length / 4], at)
      out.set(rows, at + 11)
      at += 11 + rows.length
    }
    return out
  }
}
