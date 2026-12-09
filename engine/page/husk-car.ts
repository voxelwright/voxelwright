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

/**
 * How much of a car's roof the sun reaches (0..1): rays from five points just over its roof (pack frame, through the
 * model matrix) toward the sun, through the world's cells, up to `reach` cells. The cars' own cells are not the
 * world's, so a car never shades itself; a building, a tree or a bridge does.
 */
export function huskSunlit(model: ArrayLike<number>, roof: number, halfL: number, halfW: number, sun: V3, kindAt: (x: number, y: number, z: number) => number, reach = 400): number {
  const len = Math.hypot(sun[0], sun[1], sun[2])
  if (!(len > 0) || sun[1] <= 0) return 0
  const d = [sun[0] / len, sun[1] / len, sun[2] / len]
  let lit = 0
  const points: [number, number][] = [[0, 0], [halfL * 0.6, 0], [-halfL * 0.6, 0], [0, halfW * 0.6], [0, -halfW * 0.6]]
  for (const [px, pz] of points) {
    const p = transformPoint(model, [px, roof + 4, pz])
    let open = 1
    // One sample a cell along the ray: enough for a shadow's edge, not an exact traversal (a one-cell pole may slip by).
    for (let t = 1; t < reach; t++) {
      if (kindAt(Math.floor(p[0] + d[0] * t), Math.floor(p[1] + d[1] * t), Math.floor(p[2] + d[2] * t)) !== 0) { open = 0; break }
    }
    lit += open
  }
  return lit / points.length
}

/** What the frame asks of the pass (husk-street.ts), set once the pass is made. */
export interface HuskStreetPass {
  readonly name: string
  /**
   * Takes this frame's cars of the model, nearest first up to the cap, and hides their voxel looks. With the sun (toward
   * it) and the world's cells (`kindAt`, 0 air), it also finds how much of each car's roof the sun reaches.
   */
  collect(cars: readonly HuskCarPose[], eye: V3, sun?: V3, kindAt?: (x: number, y: number, z: number) => number): void
  /** Cars of the model seen, drawn as the mesh, draws, pipelines, triangles, how lit each drawn car's roof is (0..1), whether the last frame wrote motion vectors, and how many frames drew its TAA surface pass. */
  stats(): { cars: number; drawn: number; draws: number; pipelines: number; triangles: number; lit: number[]; velocity: boolean; auxFrames: number }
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
