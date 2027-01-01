// Opt-in, offline wall strike (#2969). Hold to wind up, release to swing.
// Only the first contact in the swing can spend it. A miss or cancellation
// also needs a fresh press. No changes to the motor or ordinary melee.
import type { CoreBrowserExports } from '../../engine/page/core-abi.d.ts'
import { traceWorldRay, type Vec3 } from '../../engine/page/ray-hit.ts'

type World = Pick<CoreBrowserExports, 'world_kind' | 'world_stops' | 'bodies_blast'>
/** Upright runner, in cells, radians and solver forward cells/s. */
export interface Striker { at: Vec3; yaw: number; speed: number }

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
const fullCharge = (held: number) => held + 1e-9 >= CHARGE

export type StrikeResult =
  | { outcome: 'miss' | 'cancelled' }
  | { outcome: 'through' } // the sustained run already spent the power, no blast
  | { outcome: 'hit'; mode: 'tap' | 'charge' | 'sprint'; cell: [number, number, number]; distance: number; radius: number }

/**
 * One instance per offline runner. Step after movement with the current button
 * level and grounded runner (null interrupts). Freeze with simulation pause,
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
  let facing: [number, number, number] | null = null // solid cell ahead on the last step
  let broke = false // that cell was gone one step later

  // Keep the exact voxel visited by the static ray. Reconstructing it
  // from a face position can round to a neighbour at an edge.
  function contact(x: number, y: number, z: number, forward: Vec3) {
    const cell: [number, number, number] = [0, 0, 0]
    const hit = traceWorldRay([x, y + HEIGHT, z], forward, REACH, {
      worldKind(x, y, z) {
        if (!world.world_stops(x, y, z)) return 0
        cell[0] = x; cell[1] = y; cell[2] = z
        return world.world_kind(x, y, z)
      },
    })
    return { hit, cell }
  }
  function step(dt: number, pressed: boolean, runner: Striker | null, cancel = false): StrikeResult | null {
    const wasDown = down
    down = pressed
    if (cancel || !runner || !(dt > 0 && dt <= 0.1)) {
      const active = held !== null
      held = null
      swing = null
      sustained = false
      return active ? { outcome: 'cancelled' } : null
    }
    if (held === null) {
      if (pressed && !wasDown) { held = 0; facing = null; broke = false }
      return null
    }
    const { yaw, speed } = runner
    const forward: Vec3 = [Math.sin(yaw), 0, -Math.cos(yaw)]
    let [x, y, z] = runner.at
    const elapsed = swing ? swing.elapsed + dt : 0
    // Summed steps can fall just short of the deadline (e.g. 71 + 89 ms).
    const closing = elapsed + Number.EPSILON >= SWING
    if (!swing) {
      held += dt
      if (facing && !world.world_stops(...facing)) broke = true
      if (pressed) {
        sustained ||= fullCharge(held) && speed >= RUN
        if (sustained) {
          const ahead = contact(x, y, z, forward)
          facing = ahead.hit ? ahead.cell : null
        }
        return null
      }
      sustained = false
      if (broke) {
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

    const { hit, cell } = contact(x, y, z, forward)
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
    // gives the core SUSTAINED_MASS while true and 0 otherwise.
    sustained: () => sustained,
  })
}
