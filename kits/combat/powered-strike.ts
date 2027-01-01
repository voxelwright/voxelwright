// Opt-in, offline wall strike (#2969). Hold to wind up, release to swing.
// Only the first contact in the swing can spend it. A miss or cancellation
// also needs a fresh press. No changes to the motor or ordinary melee.
import type { CoreBrowserExports } from '../../engine/page/core-abi.d.ts'
import { traceWorldRay, type Vec3 } from '../../engine/page/ray-hit.ts'

type World = Pick<CoreBrowserExports, 'world_kind' | 'world_stops' | 'bodies_blast'>
/**
 * Upright runner, in cells, radians and solver forward cells/s. `smashed`: how
 * many light things this body itself broke through in the step just taken, by
 * the core's count. Left out, a sustained run never counts as spent. `aloft`: no
 * foot on anything after it, and nothing known that took them off. `footless`:
 * simulation seconds of the longest stretch without one that reached into that
 * step, whole, by the core's count. Left out, whole steps are added up, which is
 * right only for steps much shorter than a step down.
 */
export interface Striker { at: Vec3; yaw: number; speed: number; smashed?: number; aloft?: boolean; footless?: number }

const CHARGE = 0.5 // simulation seconds held for full power from a standstill
const SWING = 0.16 // seconds of contact opportunity after release
const RUN = 55 // cells/s into the surface, between jog (37) and sprint (70)
const HEIGHT = 11, REACH = 8 // cells above the feet and forward from the body centre
const CHIP = 1, BREACH = 5 // nominal radii in cells. Rust owns material response.
/**
 * kg of effective strength a sustained run hands the core to break the thin
 * things ahead (`living_smash`). Provisional until the core rule is tuned.
 */
export const SUSTAINED_MASS = 3000
// A sustained run outlives a step down: so long without footing in one stretch
// (simulation seconds), over a floor no further down than legs step by themselves
// (STEP_UP in engine/page/traverse.ts), and never on the way up. A bounce goes
// up, so it can't be strung into a run. Steps down with footing between can.
const GAP = 0.15, STEP = 4, RISE = 1 // seconds, cells, cells over the last footing
const fullCharge = (held: number) => held + 1e-9 >= CHARGE

export type StrikeResult =
  | { outcome: 'miss' | 'cancelled' }
  | { outcome: 'through' } // the sustained run already spent the power, no blast
  | { outcome: 'hit'; mode: 'tap' | 'charge' | 'sprint'; cell: [number, number, number]; distance: number; radius: number }

/**
 * One instance per offline runner. Step after movement with the current button
 * level and the runner. Null interrupts: pass it for a jump, a climb, a blow or
 * any other known loss of footing, and `aloft` for a plain one. Only a sustained
 * run survives that, for a moment. Freeze with simulation pause,
 * cancel on loss of control and discard on reset. Read the solver answer first,
 * since bodies_blast replaces it. No shared-world edits or ignition.
 */
export function poweredStrike(world: World) {
  let down = false
  let held: number | null = null
  let swing: { elapsed: number; from: Vec3 } | null = null
  // A full charge held at a run carries the power with the body. It starts at
  // RUN and outlives a slowdown at a wall. Only release or a cancel ends it.
  let sustained = false
  let spent = false // the body itself went through something during it
  let air = 0, stood = 0 // seconds without footing in this stretch, and the height of the last
  const overStep = ([x, y, z]: Vec3) => {
    const top = Math.floor(y + 0.5) // the cell the feet are in: a level floor is the one under it
    for (let down = 1; down <= STEP + 1; down++) for (const dx of [-1, 0, 1]) for (const dz of [-1, 0, 1]) {
      if (world.world_stops(Math.floor(x + dx), top - down, Math.floor(z + dz))) return true
    }
    return false
  }
  function step(dt: number, pressed: boolean, runner: Striker | null, cancel = false): StrikeResult | null {
    const wasDown = down
    down = pressed
    const end = (outcome: 'cancelled' | 'through' = 'cancelled'): StrikeResult | null => {
      const active = held !== null
      held = null
      swing = null
      sustained = false
      air = 0
      return active ? { outcome } : null
    }
    if (cancel || !runner || !(dt > 0 && dt <= 0.1)) return end()
    // They are back on the floor, but were off it for too long between this answer and the last.
    if (sustained && !runner.aloft && (runner.footless ?? 0) > GAP + 1e-9) return end()
    // The step just taken may have broken a wall even as the button came up.
    if (sustained && runner.smashed) spent = true
    // Let go without footing, by this answer or the last: no blow into the air, and none kept for the landing.
    if (!pressed && sustained && (air || runner.aloft)) return end(spent ? 'through' : 'cancelled')
    if (runner.aloft) {
      air = runner.footless || air + dt
      if (!sustained || air > GAP + 1e-9 || runner.at[1] > stood + RISE || !overStep(runner.at)) return end()
      held! += dt
      return null
    }
    air = 0
    stood = runner.at[1]
    if (held === null) {
      if (pressed && !wasDown) { held = 0; spent = false }
      return null
    }
    let [x, y, z] = runner.at
    const elapsed = swing ? swing.elapsed + dt : 0
    // Summed steps can fall just short of the deadline (e.g. 71 + 89 ms).
    const closing = elapsed + Number.EPSILON >= SWING
    if (!swing) {
      held += dt
      if (pressed) {
        sustained ||= fullCharge(held) && runner.speed >= RUN
        return null
      }
      sustained = false
      if (spent) {
        held = null
        return { outcome: 'through' }
      }
    } else if (closing) {
      // Interpolate between the two measured positions at the deadline.
      // Keep the current facing so turning away can't fire behind us.
      const fraction = (SWING - swing.elapsed) / (elapsed - swing.elapsed)
      const [px, py, pz] = swing.from
      x = px + (x - px) * fraction
      y = py + (y - py) * fraction
      z = pz + (z - pz) * fraction
    }

    const { yaw, speed } = runner
    const forward = [Math.sin(yaw), 0, -Math.cos(yaw)]
    // Keep the exact voxel visited by the static ray. Reconstructing it
    // from a face position can round to a neighbour at an edge.
    const cell: [number, number, number] = [0, 0, 0]
    const hit = traceWorldRay([x, y + HEIGHT, z], forward, REACH, {
      worldKind(x, y, z) {
        if (!world.world_stops(x, y, z)) return 0
        cell[0] = x; cell[1] = y; cell[2] = z
        return world.world_kind(x, y, z)
      },
    })
    if (!hit && !closing) {
      swing = { elapsed, from: [x, y, z] }
      return null
    }
    const charged = fullCharge(held)
    held = null
    swing = null
    if (!hit) return { outcome: 'miss' }

    const into = -speed * (forward[0] * hit.normal[0] + forward[2] * hit.normal[2])
    const mode = charged ? 'charge' : into >= RUN ? 'sprint' : 'tap'
    const radius = mode === 'tap' ? CHIP : BREACH
    world.bodies_blast(...cell, radius, -1, 0)
    return { outcome: 'hit', mode, cell, distance: hit.dist, radius }
  }
  // Only while winding up. The readout and contact use the same threshold,
  // including the rounding tolerance for accumulated solver steps.
  return Object.assign(step, {
    charge: () => held === null || swing ? null : fullCharge(held) ? 1 : held / CHARGE,
    // Whether the next movement step should break thin things ahead. The caller
    // gives the core SUSTAINED_MASS while true and 0 otherwise. Not without footing.
    sustained: () => sustained && !air,
    // Whether the run is still held, a short step down included. Steady where a wall slows it.
    carried: () => sustained,
  })
}
