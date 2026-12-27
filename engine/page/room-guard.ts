// Keeps the shops, shopfronts and garages this page cuts out of buildings that have rooms of their own (#2580).
// Those fits go by roof height, which runs on through a party wall. The core knows whose ground it is (room_guard.rs).
// A core without the query, a world without floor plans and the generated town all answer free, as before.
import type { WalkInPlacement } from './walkin-interiors.ts'

/** Where a room is asked for, in world cells: a point, the way its front faces, then left, right, front and back of it. */
export type Ground = readonly [x: number, z: number, nx: number, nz: number, left: number, right: number, front: number, back: number]
export interface GuardedLand {
  /** 0 free, 1 a building with rooms stands there, 2 its tile is not here to say. */
  bay_rooms_at?(...ground: Ground): number
}
export const GROUND_FREE = 0, GROUND_TAKEN = 1, GROUND_UNKNOWN = 2

export const groundState = (land: GuardedLand, ground: Ground): number => land.bay_rooms_at?.(...ground) ?? GROUND_FREE

/** A refusal is kept with the ground that caused it, and stands for as long as that ground gives the same answer. */
export interface Refusal { ground: Ground; state: number }
export const stillRefused = (land: GuardedLand, r: Refusal) => groundState(land, r.ground) === r.state

const M = 10
/** As far from its pin as a fit ever looks for a room: 20 m out, 9 m along and the room itself. */
const FIT_REACH = 280

/** All of the ground a fit for a place (metres) could look at. */
const reachOf = (x: number, z: number): Ground => [x * M, z * M, 0, -1, -FIT_REACH, FIT_REACH, -FIT_REACH, FIT_REACH]
/** Why a fit that came to nothing may do better later: a building with rooms is near enough to have cut it short. */
export function nearRefusal(land: GuardedLand, x: number, z: number): Refusal | null {
  const ground = reachOf(x, z), state = groundState(land, ground)
  return state === GROUND_FREE ? null : { ground, state }
}

export const squareFront = (fit: Pick<WalkInPlacement, 'nx' | 'nz'>) =>
  (Math.abs(fit.nx) > 1 - 1e-6 && Math.abs(fit.nz) < 1e-6) || (Math.abs(fit.nz) > 1 - 1e-6 && Math.abs(fit.nx) < 1e-6)

/** The columns a shell writes, from `out` cells before its front to its back wall, with `pad` more on every side. */
export function shellGround(fit: WalkInPlacement, out: number, pad = 0): Ground {
  const W = Math.round(fit.widthM * M), D = Math.round(fit.depthM * M)
  if (!squareFront(fit)) {
    const left = fit.doorLocalX * M
    return [fit.doorX * M, fit.doorZ * M, fit.nx, fit.nz, -left - pad, W - left + pad, -out - pad, D + pad]
  }
  // A square shell counts whole cells from the door's own, so that cell's middle is the point to turn about.
  const left = Math.max(12, Math.min(W - 13, Math.round(fit.doorLocalX * M))) + 0.5
  return [Math.round(fit.doorX * M) + 0.5, Math.round(fit.doorZ * M) + 0.5, Math.round(fit.nx), Math.round(fit.nz),
    -left - pad, W - left + pad, -out - 0.5 - pad, D - 0.5 + pad]
}

/** One place's fit against the buildings round it, remembering the first ground refused. */
export interface FitGuard {
  readonly refusal: Refusal | null
  /** A tile is missing. No other spot may be tried in its stead: the shop would open in the wrong building. */
  readonly unknown: boolean
  free(ground: Ground): boolean
  /** The same for one column of the world (metres). */
  freeAt(x: number, z: number): boolean
}

/** A guard for a place (metres), or null where nothing near it has rooms: one question, and the fit goes as it always did. */
export function fitGuard(land: GuardedLand, x: number, z: number): FitGuard | null {
  if (!nearRefusal(land, x, z)) return null
  let refusal: Refusal | null = null, unknown = false
  const free = (ground: Ground) => {
    const state = groundState(land, ground)
    if (state === GROUND_FREE) return true
    if (state !== GROUND_TAKEN) unknown = true
    // What is not known yet outranks what is: the fit is asked for again as soon as the tile is here.
    if (!refusal || (state !== GROUND_TAKEN && refusal.state === GROUND_TAKEN)) refusal = { ground, state }
    return false
  }
  return {
    get refusal() { return refusal },
    get unknown() { return unknown },
    free,
    freeAt: (x, z) => free([Math.round(x * M) + 0.5, Math.round(z * M) + 0.5, 0, -1, -0.25, 0.25, -0.25, 0.25]),
  }
}
