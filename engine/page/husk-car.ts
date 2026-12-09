// A generated car drawn as its HSK1 mesh on the street (#961), development only: `?huskCar=<name>`. Not the #961 car
// format: a view on the way to it. The voxel record of the same name keeps the physics, collisions, seats, picks,
// wheels and shadow; its pieces are left out of the colour passes (`Piece.meshDrawn`) while the pack's mesh is drawn
// at its pose (husk-street.ts). This file holds what a check can reach without a GPU: the pose a street car gives,
// the model matrix it makes, and the slot the frame reads; the GPU pass is imported only when the switch is on.
//
// Frames. The pack (sf/husk-pack.mjs): fine cells of 2.5 cm, x forward, y up, z right, origin at the outside box's
// middle on the lowest tyre bottom. The record (sf/bake-mesh.mjs --wheels, the same manifest): body cells of 10 cm
// (one world cell), x forward, its box from 0 to `size`, its tyres on row 0. So a pack point p is the body point
// (p.x / 4 + size.x / 2, p.y / 4, p.z / 4 + size.z / 2), and the body point b is drawn at pos + rot (b - off), as
// wheels.ts poses the vehicle's own wheels.
import type { Piece } from './pieces.ts'
import type { VehicleLampAt } from './lights.ts'
import type { HuskPaintOverride } from './husk-materials.ts'

type V3 = readonly [number, number, number]
type Q = readonly [number, number, number, number]

/** World cells per pack unit. */
export const HUSK_UNIT = 0.25

/** A street car of the pack's model, as the frame draws it. */
export interface HuskCarPose {
  /** Stable while the car lives (a living thing's id, or a sleeping car's negative street id): keys its last pose. */
  readonly key: number
  /** Where the body point `off` stands (world cells) and the body's turn (x, y, z, w). */
  readonly pos: V3
  readonly rot: Q
  /** The body point (body cells, the record's box) at `pos`: wheels.ts `(bornLow - low) + bornCom`. */
  readonly off: V3
  /** The record's box (body cells). */
  readonly size: V3
  /** The pieces that draw its voxel look, hidden while the mesh is drawn. */
  readonly hide: readonly Piece[]
  /** Its voxel look's lamp state (pieces.ts `Piece.lamps`: brake, reverse, head, front axis), which the mesh's lamps show. */
  readonly lamps?: readonly [number, number, number, number]
  /** Optional per-instance paint colour & finish override (`CarRec.paint` / `CarRec.finish`; omitted/null keeps baked livery). */
  readonly paint?: HuskPaintOverride | null
}

/**
 * The pack's lamp centres (fine cells, left then right) as lights.ts places a car's beams: world cells from the bottom
 * middle of the box, forward (back for the tail), up and out to the side, both sides averaged. The pack's origin is
 * that bottom middle (husk-pack.mjs), so it is a scale. Null where the mask map marks no lamp.
 */
export function huskLampAt(lamps: { head: (readonly number[] | null)[] | null; tail: (readonly number[] | null)[] | null } | undefined): VehicleLampAt | null {
  const mean = (pair: (readonly number[] | null)[] | null, sign: number): [number, number, number] | null => {
    const sides = (pair ?? []).filter((p): p is readonly number[] => p !== null && p.length === 3 && p.every(Number.isFinite))
    if (!sides.length) return null
    let x = 0, y = 0, z = 0
    for (const p of sides) { x += p[0]; y += p[1]; z += Math.abs(p[2]) }
    const n = sides.length
    return [sign * x / n * HUSK_UNIT, y / n * HUSK_UNIT, z / n * HUSK_UNIT]
  }
  const head = mean(lamps?.head ?? null, 1), tail = mean(lamps?.tail ?? null, -1)
  return head || tail ? { head, tail } : null
}

/**
 * The column-major model matrix that draws pack points of a car at `pose`, relative to `origin` (world cells):
 * translate(pos - origin) · rotate(rot) · translate(centre - off) · scale(HUSK_UNIT), centre the box's middle on its floor.
 */
export function huskModelMatrix<T extends Float32Array | Float64Array | number[]>(out: T, pose: Pick<HuskCarPose, 'pos' | 'rot' | 'off' | 'size'>, origin: V3 = [0, 0, 0]) {
  const [x, y, z, w] = pose.rot
  const xx = x * x, yy = y * y, zz = z * z, xy = x * y, xz = x * z, yz = y * z, wx = w * x, wy = w * y, wz = w * z
  // Rotation columns.
  const r00 = 1 - 2 * (yy + zz), r10 = 2 * (xy + wz), r20 = 2 * (xz - wy)
  const r01 = 2 * (xy - wz), r11 = 1 - 2 * (xx + zz), r21 = 2 * (yz + wx)
  const r02 = 2 * (xz + wy), r12 = 2 * (yz - wx), r22 = 1 - 2 * (xx + yy)
  const tx = pose.size[0] / 2 - pose.off[0], ty = -pose.off[1], tz = pose.size[2] / 2 - pose.off[2]
  const s = HUSK_UNIT
  out[0] = r00 * s; out[1] = r10 * s; out[2] = r20 * s; out[3] = 0
  out[4] = r01 * s; out[5] = r11 * s; out[6] = r21 * s; out[7] = 0
  out[8] = r02 * s; out[9] = r12 * s; out[10] = r22 * s; out[11] = 0
  out[12] = pose.pos[0] - origin[0] + r00 * tx + r01 * ty + r02 * tz
  out[13] = pose.pos[1] - origin[1] + r10 * tx + r11 * ty + r12 * tz
  out[14] = pose.pos[2] - origin[2] + r20 * tx + r21 * ty + r22 * tz
  out[15] = 1
  return out
}

/** A point through a column-major 4x4 (w = 1). */
export function transformPoint(m: ArrayLike<number>, p: V3): [number, number, number] {
  return [m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12], m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13], m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14]]
}

/** Levels of detail (#961): the pack's five (sf/husk-pack.mjs `HUSK_LEVELS`). A car's level comes from its height on screen. */
export const HUSK_LEVEL_COUNT = 5
/** A car at least this many pixels tall draws at level 0, 1, 2, 3 (below the last: level 4). */
export const HUSK_LEVEL_PX: readonly number[] = [400, 150, 50, 15]
/** A car changes level only once its height has passed a threshold by this share, so a car at the edge does not flicker. */
export const HUSK_HYSTERESIS = 0.1
/** At most this many cars draw at level 0 (the nearest; the rest take level 1). */
export const HUSK_MAX_L0 = 2

/** A car `length` cells long at `dist` cells, on a viewport `viewportH` px tall with vertical half field of view `tanHalf`. */
export const huskScreenPx = (length: number, dist: number, viewportH: number, tanHalf: number) => length / Math.max(dist, 0.5) * viewportH / (2 * tanHalf)

const levelAt = (px: number) => { let l = 0; while (l < HUSK_LEVEL_COUNT - 1 && px < HUSK_LEVEL_PX[l]) l++; return l }
/** The level for a car `px` tall; `last` (the level it drew at, -1 if none) is kept while `px` is within the hysteresis of it. */
export function huskLevelFor(px: number, last = -1): number {
  if (last < 0) return levelAt(px)
  const detail = levelAt(px * (1 + HUSK_HYSTERESIS)), coarse = levelAt(px / (1 + HUSK_HYSTERESIS))
  return last < detail ? detail : last > coarse ? coarse : last
}

/** The camera as the street pass reads it (march.ts `View`'s part). */
export interface HuskCamera { eye: readonly [number, number, number]; forward: readonly [number, number, number]; right: readonly [number, number, number]; up: readonly [number, number, number]; tanHalf: number }
/** A car's level this frame, and whether any of its sphere is in the frustum. */
export interface HuskPlanned { car: HuskCarPose; level: number; px: number; visible: boolean; d2: number }

/**
 * Gives every car of the model a level (never none), by its height on screen with hysteresis (`last`: key to level,
 * kept across frames), then caps level 0 at `maxL0` of the nearest visible cars (a car that held it keeps it on a tie).
 * `out` is refilled in place. A car outside the frustum has a level too (so it does not pop when it turns in) but is not `visible`.
 */
export function planHuskLevels(cars: readonly HuskCarPose[], cam: HuskCamera, width: number, height: number, lengthCells: number, last: Map<number, number>, out: HuskPlanned[], maxL0 = HUSK_MAX_L0): void {
  const r = lengthCells * 0.55, aspect = width / Math.max(height, 1), th = cam.tanHalf, tw = th * aspect
  const ky = Math.sqrt(1 + th * th), kx = Math.sqrt(1 + tw * tw)
  out.length = 0
  for (const car of cars) {
    const rx = car.pos[0] - cam.eye[0], ry = car.pos[1] - cam.eye[1], rz = car.pos[2] - cam.eye[2]
    const d2 = rx * rx + ry * ry + rz * rz, dist = Math.sqrt(d2)
    const px = huskScreenPx(lengthCells, dist, height, th)
    const level = huskLevelFor(px, last.get(car.key) ?? -1)
    const z = rx * cam.forward[0] + ry * cam.forward[1] + rz * cam.forward[2]
    const x = rx * cam.right[0] + ry * cam.right[1] + rz * cam.right[2], y = rx * cam.up[0] + ry * cam.up[1] + rz * cam.up[2]
    const visible = z + r > 0 && Math.abs(y) <= z * th + r * ky && Math.abs(x) <= z * tw + r * kx
    out.push({ car, level, px, visible, d2 })
  }
  const l0 = out.filter((p) => p.level === 0 && p.visible)
  if (l0.length > maxL0) {
    l0.sort((a, b) => a.d2 * (last.get(a.car.key) === 0 ? 0.81 : 1) - b.d2 * (last.get(b.car.key) === 0 ? 0.81 : 1))
    for (let i = maxL0; i < l0.length; i++) l0[i].level = 1
  }
  // A car out of view at level 0 would otherwise return at it past the cap: it takes level 1 too.
  for (const p of out) if (p.level === 0 && !p.visible && maxL0 >= 0) p.level = 1
  if (last.size > cars.length * 2 + 8) last.clear()
  for (const p of out) last.set(p.car.key, p.level)
}

/** What the frame asks of the pass (husk-street.ts), set once the pass is made. */
export interface HuskStreetPass {
  readonly name: string
  /** Takes this frame's cars of the model, gives each a level by its height on screen, and hides all their voxel looks. */
  collect(cars: readonly HuskCarPose[], cam: HuskCamera, width: number, height: number): void
  /**
   * Cars of the model seen; `drawn` the cars drawn as the mesh (their voxel look hidden: every car once the pack is
   * loaded), of which `visible` are in the frustum and submitted and `culled` are not; `byLevel` the visible cars per
   * level; `levels` each visible car's [key, level, height in px, x, y, z (cells), turn x, y, z, w]; draws and triangles this frame (all husk triangles submitted); pipelines; whether the last frame wrote motion
   * vectors; how many frames drew its TAA surface pass; the bytes of the pack not yet on the GPU (it goes up a slice a
   * frame) and which levels are; draws are one per level and texture set, a level's cars its instances.
   */
  stats(): { cars: number; drawn: number; visible: number; culled: number; byLevel: number[]; levels: number[][]; draws: number; pipelines: number; triangles: number; velocity: boolean; auxFrames: number; uploadQueueBytes: number; levelsReady: boolean[]; uploadError: string | null }
  /** Where the model's lamps are (its mask map), for the beams the street casts for every car of the model; null without one. */
  readonly lampAt: VehicleLampAt | null
}

let current: HuskStreetPass | null = null
/** The pass, or null while the switch is off (nothing is imported, fetched or made then). */
export const huskStreet = () => current
export function setHuskStreet(pass: HuskStreetPass | null) { current = pass }

/** The switch: `?huskCar=<name>` names the pack and the street model; absent, empty, `0` or `false` is off. */
export function huskCarParam(query: URLSearchParams): string | null {
  const name = query.get('huskCar')?.trim() ?? ''
  return /^[a-z0-9_-]{1,80}$/i.test(name) && name !== '0' && name !== 'false' ? name : null
}
