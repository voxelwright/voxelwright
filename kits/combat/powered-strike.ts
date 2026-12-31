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

export type StrikeResult =
  | { outcome: 'miss' | 'cancelled' }
  | { outcome: 'hit'; mode: 'tap' | 'charge' | 'sprint'; cell: [number, number, number]; distance: number; radius: number }

/**
 * One instance per offline runner. Step after movement with the current button
 * level and grounded runner (null interrupts). Freeze with simulation pause,
 * cancel on loss of control and discard on reset. Read the solver answer first,
 * since bodies_blast replaces it. No shared-world edits or ignition.
 */
export function poweredStrike(world: World) {
  let down = false, remaining = 0
  let held: number | null = null
  return function step(dt: number, pressed: boolean, runner: Striker | null, cancel = false): StrikeResult | null {
    const wasDown = down
    down = pressed
    if (cancel || !runner || !(dt > 0 && dt <= 0.1)) {
      const active = held !== null
      held = null
      remaining = 0
      return active ? { outcome: 'cancelled' } : null
    }
    if (held === null) {
      if (pressed && !wasDown) held = 0
      return null
    }
    if (remaining > 0) {
      remaining -= dt
      if (remaining <= 0) {
        held = null
        remaining = 0
        return { outcome: 'miss' }
      }
    } else {
      held += dt
      if (pressed) return null
      remaining = SWING
    }

    const { at: [x, y, z], yaw, speed } = runner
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
    if (!hit) return null

    const into = -speed * (forward[0] * hit.normal[0] + forward[2] * hit.normal[2])
    const mode = held + 1e-9 >= CHARGE ? 'charge' : into >= RUN ? 'sprint' : 'tap'
    const radius = mode === 'tap' ? CHIP : BREACH
    held = null
    remaining = 0
    world.bodies_blast(...cell, radius, -1, 0)
    return { outcome: 'hit', mode, cell, distance: hit.dist, radius }
  }
}
