// A straight way in from a climb (#2968). Inspect the current static world
// only. Glass still stops the walker until a fresh look says 'open'.
import type { CoreBrowserExports } from '../../engine/page/core-abi.d.ts'
import { BODY } from '../../engine/page/person.ts'
import { MAT, materialOfKind } from '../../engine/page/ray-hit.ts'
import { HANGS, REACH, type Vec3 } from '../../engine/page/traverse.ts'

type World = Pick<CoreBrowserExports, 'world_stops' | 'world_kind'>
type Opening = { sill: Vec3; crossingY?: number; depth: number; landing: Vec3 }
export type WindowEntry =
  | { state: 'unreachable' | 'blocked' | 'narrow' | 'low' | 'unsupported' | 'blocked-landing' }
  | (Opening & { state: 'glass' | 'partial'; hit: Vec3 })
  | (Opening & { state: 'open' })

// person.ts sweeps the wide side in both directions. Over the sill the
// collision box must fit, on the floor the legs need room too (traverse.ts).
const HALF = Math.max(BODY[0], BODY[2]) / 2, HEIGHT = BODY[1], STANDS = 18
const MAX_DEPTH = 9 // cells, same limit as an edge vaulted without a step

/** Hanging feet and a cardinal unit direction into the wall, in traversal
 * coordinates. Results are world cells. Only 'open' has a clear passage. */
export function windowEntry(world: World, feet: Readonly<Vec3>, into: readonly [number, number]): WindowEntry {
  const [x, y, z] = feet, [dx, dz] = into
  // Leave room for the local search in the core's signed 32-bit coordinates.
  const cardinal = Math.abs(dx) === 1 && dz === 0 || dx === 0 && Math.abs(dz) === 1
  if (!cardinal || !feet.every(v => Math.abs(v) < 2 ** 31 - HANGS.under - STANDS)) return { state: 'unreachable' }

  // Project onto forward and right. Map cell centres back so that a
  // negative direction visits the cell BEFORE an integer face.
  const forward = x * dx + z * dz, right = z * dx - x * dz
  const left = Math.floor(right - HALF), end = Math.ceil(right + HALF)
  const place = (f: number, h: number): Vec3 => [dx * f - dz * right, h, dz * f + dx * right]
  const cell = (f: number, h: number, r: number): Vec3 =>
    [Math.floor(dx * (f + 0.5) - dz * (r + 0.5)), h, Math.floor(dz * (f + 0.5) + dx * (r + 0.5))]
  const stops = (f: number, h: number, r: number) => world.world_stops(...cell(f, h, r))
  function barrier(f: number, h: number, r: number) {
    const at = cell(f, h, r)
    if (!world.world_stops(...at)) return null
    return materialOfKind(world.world_kind(...at)) === MAT.GLASS ? 'glass' : 'solid'
  }
  function sillRow(f: number, h: number) {
    for (let r = left; r < end; r++) {
      if (barrier(f, h, r) !== 'solid') return false
    }
    return true
  }

  // A continuous lip below the hands, with at least some gap or glass
  // above it. Allow one cell for the face sampled by traverse.ts.
  const reach = forward + HANGS.out + 1
  let face = Math.ceil(forward + HALF), sill = 0
  find: for (; face <= reach; face++) {
    for (let h = Math.floor(y + HANGS.under); h > y; h--) {
      if (sillRow(face, h - 1) && !sillRow(face, h)) {
        sill = h
        break find
      }
    }
  }
  if (face > reach) return { state: 'unreachable' }
  let inside = face + 1
  while (inside <= face + MAX_DEPTH && sillRow(inside, sill - 1)) inside++
  if (inside > face + MAX_DEPTH) return { state: 'unreachable' }

  // The inner edge can carry one full-width step. Its support was checked
  // at sill - 1 above. Lift the body over it without moving the handhold.
  const raised = inside - 1 > face && sillRow(inside - 1, sill)
  const crossingY = raised ? sill + 1 : sill
  const crossingHead = crossingY + HEIGHT

  // Check the lift outside, then the whole body through every layer of
  // the wall. A remaining post between clear lanes defeats even a glass hit.
  for (let f = Math.floor(forward - HALF); f < face; f++) {
    const head = f < forward + HALF ? Math.max(y + STANDS, crossingHead) : crossingHead
    for (let r = left; r < end; r++) for (let h = Math.floor(y); h < head; h++) {
      if (stops(f, h, r)) return { state: 'blocked' }
    }
  }
  let hit: Vec3 | undefined, intact = false
  for (let f = face; f < inside; f++) {
    let pane = true
    // Only the step itself may occupy the bottom row.
    const bottom = f === inside - 1 ? crossingY : sill
    for (let h = bottom; h < crossingHead; h++) {
      let first = end, last = left - 1, clear = 0
      for (let r = left; r < end; r++) {
        const kind = barrier(f, h, r)
        if (kind === 'glass') hit ??= cell(f, h, r)
        else pane = false
        if (kind === 'solid') continue
        first = Math.min(first, r)
        last = r
        clear++
      }
      if (!clear) return { state: 'low' }
      if (last - first + 1 !== clear) return { state: 'blocked' }
      if (clear < end - left) return { state: 'narrow' }
    }
    intact ||= pane
  }

  // Look down no further than a vault's drop. Require one level surface
  // under the entire footprint and a clear descent to standing height.
  const lowest = crossingY - REACH.vault
  let floor: number | undefined
  for (let f = inside; f < inside + 2 * HALF; f++) for (let r = left; r < end; r++) {
    let top = sill
    while (top >= lowest && !stops(f, top - 1, r)) top--
    if (top < lowest) return { state: 'unsupported' }
    if (top === sill || floor !== undefined && top !== floor) return { state: 'blocked-landing' }
    floor = top
    for (let h = top; h < Math.max(crossingHead, top + STANDS); h++) {
      if (stops(f, h, r)) return { state: 'blocked-landing' }
    }
  }
  if (floor === undefined) return { state: 'unsupported' }
  const opening: Opening = { sill: place(face, sill), depth: inside - face, landing: place(inside + HALF, floor) }
  if (raised) opening.crossingY = crossingY
  return hit ? { ...opening, state: intact ? 'glass' : 'partial', hit } : { ...opening, state: 'open' }
}
