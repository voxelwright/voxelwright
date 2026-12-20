// Generated cars drawn as their HSK1 meshes on the street (#961, #1141): `?huskCar=<name>` or `?huskCars=a,b,c` (plus a
// config table ready for default SF rollout once look fixes land). The 10 cm coarse body record keeps the physics,
// collisions, seats, picks and wheels; voxel pieces stay hidden (`Piece.meshDrawn = true`) across ALL states — intact,
// crumpled, panel-detached, window-shattered, charred, cleaved, or carved — with zero voxel pop-back (#1141).
// Intact and crumpled-only cars render through an Early-Z-preserving instanced pipeline (zero `discard`, zero 3D
// occupancy fetches); only actively cleaved/carved cars bind the separate carved pipeline.
// This file holds what a check can reach without a GPU: the switches, phone variant selection, pose maths, multi-model
// LOD planner, damage classification, range visibility merging, and the slot; the GPU pass is imported only when at
// least one model is active.
//
// Frames. The pack (sf/husk-pack.mjs): fine cells of 2.5 cm, x forward, y up, z right, origin at the outside box's
// middle on the lowest tyre bottom. The record (sf/bake-mesh.mjs --wheels, the same manifest): body cells of 10 cm
// (one world cell), x forward, its box from 0 to `size`, its tyres on row 0. So a pack point p is the body point
// (p.x / 4 + size.x / 2, p.y / 4, p.z / 4 + size.z / 2), and the body point b is drawn at pos + rot (b - off), as
// wheels.ts poses the vehicle's own wheels.
import type { Piece } from './pieces.ts'
import type { LampPair, LampPoint, VehicleLampAt } from './lights.ts'
import type { HuskPaintOverride } from './husk-materials.ts'
import type { DynamicShadows } from './dynamic-shadows.ts'
import type { HiZSnapshot } from './hiz-cull.ts'
import type { FleetArchetypeId, FleetLod2ReadyInfo } from './fleet-lod2.ts'
import type { CarReflBody } from './car-reflections.ts'
import { isValidName } from './husk-candidate.ts'
export { huskCandidate } from './husk-candidate.ts'
import { HERO_PART_ID, NEAR_CAR_CELLS } from './hero-limits.mjs'
import { activeSculptedCarIds, type ShippedSculptedPackage } from './sculpted-car-manifest.ts'

export type { FleetArchetypeId, FleetLod2ReadyInfo }

/** Canonical `HuskStreet` slot name for a preloaded LOD2/LOD3 fleet archetype (`fleet:<archetype>`). */
export const FLEET_LOD2_SLOT_PREFIX = 'fleet:'
export const fleetLod2SlotName = (archetype: FleetArchetypeId): string => `${FLEET_LOD2_SLOT_PREFIX}${archetype}`
export const isFleetLod2SlotName = (name: string): boolean => name.startsWith(FLEET_LOD2_SLOT_PREFIX)

type V3 = readonly [number, number, number]
type Q = readonly [number, number, number, number]

/** World cells per pack unit. */
export const HUSK_UNIT = 0.25

/** Animation group ids carried on optional HSK1 `animRanges` (#1409). */
export const HUSK_ANIM_ID = Object.freeze({ BODY: 0, DOOR_FL: 1, DOOR_FR: 2 })
export const HUSK_ANIM_BODY = HUSK_ANIM_ID.BODY
export const HUSK_ANIM_DOOR_FL = HUSK_ANIM_ID.DOOR_FL
export const HUSK_ANIM_DOOR_FR = HUSK_ANIM_ID.DOOR_FR
/** Minimum front door angle (radians) that activates door animation (matches `hero-mesh.ts` #1279). */
export const HUSK_DOOR_OPEN_EPS = 0.005

/** Pack variant: desktop carries L0..L4 with 2K textures; phone carries L1..L4 with 1K textures (<= 30 MB GPU). */
export type HuskVariant = 'desktop' | 'phone'

/** Hard per-model GPU memory ceiling on the phone variant (30 MB, #961). */
export const HUSK_PHONE_MAX_BYTES = 30_000_000

/** Additional vertex and tangent records for the closest Intel paint mesh (#1818). */
export function huskExtraPaintVertices(kind: string, vertexCount: number, indexCount: number): number {
  return kind === 'paint' ? Math.max(0, indexCount - vertexCount) : 0
}

/** Street model entry for multi-model mesh car rollout (#961). */
export interface HuskStreetModelConfig {
  /** Street model id (`street.ts` `Car.model.id`, e.g. `rove`, `patrol`, `furia`). */
  readonly id: string
  /** Pack stem without extension (defaults to `id`: `husk/<pack>.bin` or `husk/<pack>.phone.bin`). */
  readonly pack?: string
  /** Whether enabled by default when no query override is present (default true inside the table). */
  readonly enabled?: boolean
}

/** Shipped HSK1 pack entry recorded in `realm.husk` by `sf/build.mjs --husk` / `--husk-dir` (#961). */
export interface HuskShippedPack {
  readonly id: string
  readonly desktop?: boolean
  readonly phone?: boolean
}

/**
 * Default street models rendered as HSK1 meshes (#961). Builds that ship packs via `sf/build.mjs --husk` or
 * `--husk-dir` populate `realm.husk` automatically so shipped models enable by default without 404s; this table
 * stays empty for builds without packs (or can supply custom pack stems / opt-outs).
 */
export const HUSK_STREET_MODELS: readonly HuskStreetModelConfig[] = Object.freeze([])

/** Coarse 10 cm live occupancy crop for a non-planar carved HSK1 car (#1141). */
export interface HuskCarCoarseLive {
  readonly kinds: ArrayLike<number>
  readonly size: readonly [number, number, number]
  readonly origin: readonly [number, number, number]
  readonly revision: number
  /** Optional intact coarse baseline grid (`orig.kinds`, same `[w, h, d]` layout) for exact non-planar crater rim tagging. */
  readonly pristine?: ArrayLike<number>
  readonly pristineSize?: readonly [number, number, number]
}

/** One contiguous HSK1 v3 `(part, pane)` (and optional `anim`) index range inside a draw (#1150, #1141, #1409). */
export interface HuskPartRange {
  readonly part: number
  readonly pane: number
  /** Window zone 0..3 (`front`, `rear`, `left`, `right`) for pane ranges, or -1 for non-glass ranges. */
  readonly zone: number
  /** Attachment group, omitted on legacy packs. Each front door swings independently. */
  readonly anim?: number
  readonly firstIndex: number
  readonly indexCount: number
}

/** A street car of a husk model, as the frame draws it. */
export interface HuskCarPose {
  /** Stable while the car lives (a living thing's id, or a sleeping car's negative street id): keys its last pose. */
  readonly key: number
  /** The street car keeps its seed across sleep/wake, even though its draw key changes. */
  readonly cabinSeed?: number
  /** Where the body point `off` stands (world cells) and the body's turn (x, y, z, w). */
  readonly pos: V3
  readonly rot: Q
  /** The body point (body cells, the record's box) at `pos`: wheels.ts `(bornLow - low) + bornCom`. */
  readonly off: V3
  /** The record's box (body cells). */
  readonly size: V3
  /** The pieces that draw its voxel look, hidden while the mesh is drawn (all states, zero voxel pop-back, #1141). */
  readonly hide: readonly Piece[]
  /** Its voxel look's lamp state (pieces.ts `Piece.lamps`: brake, reverse, head, front axis), which the mesh's lamps show. */
  readonly lamps?: readonly [number, number, number, number]
  /** Red and blue warning lamps (0..1) on a car that has them (#1972). Omitted on every other car; `[0, 0]` is fitted but dark. */
  readonly strobe?: readonly [number, number]
  /** Optional per-instance paint colour & finish override (`CarRec.paint` / `CarRec.finish`; omitted/null keeps baked livery). */
  readonly paint?: HuskPaintOverride | null
  /** 32-bit HERO_PART_ID visibility mask (`0xffffffff` = all panels intact; cleared bits skip detached breakaway panel ranges, #1141). */
  readonly partMask?: number
  /** 4-bit shattered window zone bitmask (bit 0 front, 1 rear, 2 left, 3 right; set bits skip shattered pane ranges, #1141). */
  readonly shatteredGlass?: number
  /** Analytic Cleave cut planes in rest fine coordinates (`ax + by + cz + d >= 0` kept, #1141). */
  readonly planes?: readonly (readonly [number, number, number, number])[]
  /** Coarse 10 cm live occupancy crop when non-planar carving is active (#1141). */
  readonly coarseLive?: HuskCarCoarseLive
  /** Explicit carved flag when structural carving/cleave is active even before a crop arrives. */
  readonly carved?: boolean
  /** Front-left (driver) door swing-open angle in radians (`0` closed, matching `hero-mesh.ts` #1279, #1409). */
  readonly doorFL?: number
  /** Passenger door, also positive outwards. */
  readonly doorFR?: number
  /** Authoritative 6-panel health `[frontBumper, rearBumper, hood, tailgate, doorL, doorR]` in `[0, 1]` (#2184, #2189). */
  readonly panelHealth?: readonly number[]
  /** Authoritative 6-bit detached panel bitmask (`0..0x3f`, #2184, #2189). */
  readonly detachedPanels?: number
  /** Canonical 4-corner `[FL, FR, RL, RR]` wheel health in `[0, 1]` (#2187, #2189). */
  readonly wheelHealth?: readonly number[]
  /** Canonical 4-bit `[FL, FR, RL, RR]` detached wheel corner bitmask (`0..0x0f`, #2187, #2189). */
  readonly detachedWheels?: number
  /** Canonical 4-corner `[FL, FR, RL, RR]` tire pressure in `[0, 1]` (#2168, #2189). */
  readonly tirePressure?: readonly number[]
  /** Canonical 4-bit `[FL, FR, RL, RR]` shredded tire corner bitmask (`0..0x0f`, #2168, #2189). */
  readonly tireShredded?: number
  /** Authoritative 6-face hull crush depths `[loX, loY, loZ, hiX, hiY, hiZ]` in 10 cm body cells (#2188, #2189). */
  readonly hullCrush?: readonly number[]
  /** Vehicle forward axis (`0: +X, 1: -X, 2: +Z, 3: -Z`, default `0`). */
  readonly front?: 0 | 1 | 2 | 3
  /** True when the vehicle is wrecked (extinguishes lamps & shatters mounted glass). */
  readonly wrecked?: boolean
  /** Current ground speed in m/s (used for wheel scrape sparks & panel airflow lift). */
  readonly speedMps?: number
  /** True when vehicle wheels are grounded on pavement/terrain (suppresses airborne scrape sparks). */
  readonly grounded?: boolean
}

/**
 * Telemetry helper (#1141): returns true when any piece or mesh-damage channel on `car` carries active damage
 * (dents, scuff, charring, glass cracks, detached panels, shattered panes, or cleave/carve).
 * Unlike the removed `huskCarDamaged` fallback, damaged cars STAY on their poly mesh across all LODs.
 */
export function huskCarHasDamage(car: Pick<HuskCarPose, 'hide' | 'partMask' | 'shatteredGlass' | 'planes' | 'carved'>): boolean {
  if (car.carved || (car.planes && car.planes.length > 0)) return true
  if (car.partMask !== undefined && (car.partMask >>> 0) !== 0xffffffff) return true
  if (car.shatteredGlass !== undefined && car.shatteredGlass !== 0) return true
  const hide = car.hide
  for (let i = 0; i < hide.length; i++) {
    const p = hide[i]
    const d = p.deform
    if (d) {
      if (d.impactCount > 0 || d.health < 1 || d.hoodDamage > 0 || d.scuff > 0) return true
      const corners = d.cornerDamage
      if (corners) {
        for (let j = 0; j < corners.length; j++) if (corners[j] > 0) return true
      }
      const glass = d.glassCrack
      if (glass) {
        for (let j = 0; j < glass.length; j++) if (glass[j] > 0) return true
      }
    }
    if (p.charred !== undefined && p.charred > 0) return true
    const cracks = p.cracks
    if (cracks) {
      for (let j = 0; j < cracks.length; j++) if (cracks[j]) return true
    }
  }
  return false
}

/**
 * Returns true ONLY when `car` needs the carved/clipped fragment pipeline (analytic Cleave `planes` or non-planar
 * coarse 10 cm `coarseLive` occupancy culling). Intact, crumpled, charred, glass-cracked, panel-detached, and
 * window-shattered cars all return `false` and render through the Early-Z-preserving solid pipeline (#1141).
 */
export function huskCarNeedsCarved(car: Pick<HuskCarPose, 'planes' | 'coarseLive' | 'carved'>): boolean {
  return Boolean(car.carved || car.coarseLive || (car.planes && car.planes.length > 0))
}

/** True when a car hides any breakaway panel or shattered window zone via v3 `(part, pane)` range skipping. */
export function huskCarHasHiddenRanges(car: Pick<HuskCarPose, 'partMask' | 'shatteredGlass'>): boolean {
  return (car.partMask !== undefined && (car.partMask >>> 0) !== 0xffffffff)
    || (car.shatteredGlass !== undefined && car.shatteredGlass !== 0)
}

export type HuskDoorPose = Pick<HuskCarPose, 'doorFL' | 'doorFR' | 'partMask'>

/** The two animation IDs are also independent bits. A detached door needs no instance. */
export function huskOpenDoors(car: HuskDoorPose): number {
  const parts = car.partMask ?? 0xffffffff
  const left = (car.doorFL ?? 0) > HUSK_DOOR_OPEN_EPS && (parts & (1 << HERO_PART_ID.DOOR_FL))
  const right = (car.doorFR ?? 0) > HUSK_DOOR_OPEN_EPS && (parts & (1 << HERO_PART_ID.DOOR_FR))
  return (left ? HUSK_ANIM_DOOR_FL : 0) | (right ? HUSK_ANIM_DOOR_FR : 0)
}

export function huskCarHasOpenDoor(car: HuskDoorPose): boolean {
  return huskOpenDoors(car) !== 0
}

export const huskDoorCount = (doors: number) => (doors & 1) + ((doors >> 1) & 1)

/**
 * Coalesces contiguous visible index spans from HSK1 v3 `(part, pane, anim?)` ranges given `partMask` and
 * `shatteredGlass`, skipping detached breakaway panels and shattered window zones with zero fragment `discard` (#1141).
 * When `animFilter >= 0`, keeps that instance only. A closed door stays on the body instance.
 */
export function huskVisibleRanges(
  ranges: readonly HuskPartRange[],
  partMask: number,
  shatteredGlass: number,
  out: { firstIndex: number; indexCount: number }[] = [],
  animFilter = -1,
  movingDoors = HUSK_ANIM_DOOR_FL | HUSK_ANIM_DOOR_FR,
): { firstIndex: number; indexCount: number }[] {
  out.length = 0
  const mask = partMask >>> 0
  const glassBits = shatteredGlass >>> 0
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i]
    if (r.indexCount <= 0) continue
    const anim = r.anim ?? 0
    if (animFilter >= 0 && (anim & movingDoors) !== animFilter) continue
    // The measured aperture supersedes the coarse crash box. Its fixed surround
    // may still carry the door's damage label. Legacy ranges have no anim field.
    const part = anim === HUSK_ANIM_DOOR_FL ? HERO_PART_ID.DOOR_FL
      : anim === HUSK_ANIM_ID.DOOR_FR ? HERO_PART_ID.DOOR_FR
      : r.anim === HUSK_ANIM_BODY && (r.part === HERO_PART_ID.DOOR_FL || r.part === HERO_PART_ID.DOOR_FR) ? HERO_PART_ID.BODY : r.part
    if (part >= 0 && part < 32 && ((mask >>> part) & 1) === 0) continue
    if (r.pane >= 0 && r.zone >= 0 && r.zone < 4 && ((glassBits >>> r.zone) & 1) !== 0) continue
    const prev = out.length > 0 ? out[out.length - 1] : null
    if (prev && prev.firstIndex + prev.indexCount === r.firstIndex) {
      prev.indexCount += r.indexCount
    } else {
      out.push({ firstIndex: r.firstIndex, indexCount: r.indexCount })
    }
  }
  return out
}

/**
 * The pack's lamp centres (fine cells, left then right) as lights.ts places a car's lights: world cells from the bottom
 * middle of the box, forward (back for the tail), up and to the right. The pack's origin is that bottom middle
 * (husk-pack.mjs), so it is a scale. Null where the mask map marks no lamp.
 */
export function huskLampAt(lamps: { head: (readonly number[] | null)[] | null; tail: (readonly number[] | null)[] | null } | undefined): VehicleLampAt | null {
  const place = (p: readonly number[] | null | undefined, sign: number): LampPoint | null =>
    p && p.length === 3 && p.every(Number.isFinite) ? [sign * p[0] * HUSK_UNIT, p[1] * HUSK_UNIT, p[2] * HUSK_UNIT] : null
  const pair = (sides: (readonly number[] | null)[] | null | undefined, sign: number): LampPair | null => {
    const left = place(sides?.[0], sign), right = place(sides?.[1], sign)
    return left || right ? [left, right] : null
  }
  const head = pair(lamps?.head, 1), tail = pair(lamps?.tail, -1)
  return head || tail ? { head, tail } : null
}

/**
 * The pack's exhaust flame anchors (fine cells: x forward, y up, z right from outside box bottom middle) scaled to
 * world cells. Returns `null` for legacy packs without `exhaustTips` (caller falls back to heuristic) and `[]` for EVs.
 */
export function huskExhaustTips(tips: readonly (readonly number[])[] | undefined): readonly V3[] | null {
  if (!Array.isArray(tips)) return null
  const out: V3[] = []
  for (const p of tips) {
    if (Array.isArray(p) && p.length === 3 && p.every(Number.isFinite)) {
      out.push([p[0] * HUSK_UNIT, p[1] * HUSK_UNIT, p[2] * HUSK_UNIT])
    }
  }
  return out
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

/**
 * Column-major 4x4 model matrix for a hinged driver door swung open by `angleRad` radians about `hinge` (pack fine cells),
 * matching `hero-mesh.ts` `doorFL` rotation (`Ry(-angleRad)` about `hinge`: left door swings outward to `-z` for `angleRad > 0`).
 * Evaluates `carWorld * translate(hinge) * Ry(-angleRad) * translate(-hinge)` directly into `out` (aliasing-safe).
 */
export function huskDoorModelMatrix<T extends Float32Array | Float64Array | number[]>(
  out: T,
  carWorld: ArrayLike<number>,
  hinge: V3,
  angleRad: number,
): T {
  const m0 = carWorld[0], m1 = carWorld[1], m2 = carWorld[2]
  const m4 = carWorld[4], m5 = carWorld[5], m6 = carWorld[6]
  const m8 = carWorld[8], m9 = carWorld[9], m10 = carWorld[10]
  const m12 = carWorld[12], m13 = carWorld[13], m14 = carWorld[14]
  const c = Math.cos(angleRad), s = Math.sin(angleRad)
  const hx = hinge[0], hz = hinge[2]
  const tx = hx - (c * hx - s * hz)
  const tz = hz - (s * hx + c * hz)
  out[0] = m0 * c + m8 * s; out[1] = m1 * c + m9 * s; out[2] = m2 * c + m10 * s; out[3] = 0
  out[4] = m4; out[5] = m5; out[6] = m6; out[7] = 0
  out[8] = -m0 * s + m8 * c; out[9] = -m1 * s + m9 * c; out[10] = -m2 * s + m10 * c; out[11] = 0
  out[12] = m0 * tx + m8 * tz + m12
  out[13] = m1 * tx + m9 * tz + m13
  out[14] = m2 * tx + m10 * tz + m14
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
/** At most this many cars across all loaded models draw at level 0 on desktop (the nearest; the rest take level 1). */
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
/** One model group passed to `planHuskLevelsMulti`. */
export interface HuskPlanGroup {
  readonly cars: readonly HuskCarPose[]
  readonly lengthCells: number
  readonly last: Map<number, number>
  readonly out: HuskPlanned[]
}

const l0Scratch: { planned: HuskPlanned; score: number }[] = []
const compareL0Score = (a: { score: number }, b: { score: number }) => a.score - b.score

/**
 * Plans LOD levels across one or more car models while enforcing a single global `maxL0` cap across all models combined
 * (2 nearest visible cars total on desktop; 0 on phone). Refills each group's `out` in place with zero steady-state allocations.
 */
export function planHuskLevelsMulti(groups: readonly HuskPlanGroup[], cam: HuskCamera, width: number, height: number, maxL0 = HUSK_MAX_L0): void {
  const aspect = width / Math.max(height, 1), th = cam.tanHalf, tw = th * aspect
  const ky = Math.sqrt(1 + th * th), kx = Math.sqrt(1 + tw * tw)
  l0Scratch.length = 0
  for (let g = 0; g < groups.length; g++) {
    const group = groups[g]
    const { cars, lengthCells, last, out } = group
    const r = lengthCells * 0.55
    out.length = 0
    for (let i = 0; i < cars.length; i++) {
      const car = cars[i]
      const rx = car.pos[0] - cam.eye[0], ry = car.pos[1] - cam.eye[1], rz = car.pos[2] - cam.eye[2]
      const d2 = rx * rx + ry * ry + rz * rz, dist = Math.sqrt(d2)
      const px = huskScreenPx(lengthCells, dist, height, th)
      const prev = last.get(car.key) ?? -1
      // Phone packs start at L1. A small render target must not push a nearby car below it.
      const requested = huskLevelFor(px, prev)
      const level = dist <= NEAR_CAR_CELLS ? Math.min(1, requested) : requested
      const z = rx * cam.forward[0] + ry * cam.forward[1] + rz * cam.forward[2]
      const x = rx * cam.right[0] + ry * cam.right[1] + rz * cam.right[2], y = rx * cam.up[0] + ry * cam.up[1] + rz * cam.up[2]
      const visible = z + r > 0 && Math.abs(y) <= z * th + r * ky && Math.abs(x) <= z * tw + r * kx
      const planned: HuskPlanned = { car, level, px, visible, d2 }
      out.push(planned)
      if (level === 0) {
        if (visible) l0Scratch.push({ planned, score: d2 * (prev === 0 ? 0.81 : 1) })
        else if (maxL0 >= 0) planned.level = 1
      }
    }
  }
  if (maxL0 >= 0 && l0Scratch.length > maxL0) {
    l0Scratch.sort(compareL0Score)
    for (let i = maxL0; i < l0Scratch.length; i++) l0Scratch[i].planned.level = 1
  }
  l0Scratch.length = 0
  for (let g = 0; g < groups.length; g++) {
    const { cars, last, out } = groups[g]
    if (last.size > cars.length * 2 + 8) last.clear()
    for (let i = 0; i < out.length; i++) last.set(out[i].car.key, out[i].level)
  }
}

const singleGroupScratch: [HuskPlanGroup] = [{ cars: [], lengthCells: 44, last: new Map(), out: [] }]

/**
 * Gives every car of one model a level (never none), by its height on screen with hysteresis (`last`: key to level,
 * kept across frames), then caps level 0 at `maxL0` of the nearest visible cars (a car that held it keeps it on a tie).
 * `out` is refilled in place. A car outside the frustum has a level too (so it does not pop when it turns in) but is not `visible`.
 */
export function planHuskLevels(cars: readonly HuskCarPose[], cam: HuskCamera, width: number, height: number, lengthCells: number, last: Map<number, number>, out: HuskPlanned[], maxL0 = HUSK_MAX_L0): void {
  singleGroupScratch[0] = { cars, lengthCells, last, out }
  planHuskLevelsMulti(singleGroupScratch, cam, width, height, maxL0)
}

/** Per-model stats reported inside `HuskStreetStats.models`. */
export interface HuskModelStats {
  cars: number
  drawn: number
  damaged: number
  visible: number
  culled: number
  byLevel: number[]
  draws: number
  solidDraws: number
  carvedDraws: number
  triangles: number
  uploadQueueBytes: number
  levelsReady: boolean[]
  uploadError: string | null
  gpuBytes: number
  variant: HuskVariant
  url: string | null
}

/** Aggregate + per-model stats reported by `engine.huskStreet()` and `HuskStreetPass.stats()`. */
export interface HuskStreetStats {
  cars: number
  drawn: number
  damaged: number
  visible: number
  culled: number
  byLevel: number[]
  levels: number[][]
  draws: number
  solidDraws: number
  carvedDraws: number
  /** GPU-driven `drawIndexedIndirect` calls issued this frame (#1495). */
  indirectDraws?: number
  /** Legacy/special direct `drawIndexed` calls issued this frame (#1495). */
  directDraws?: number
  /** Total bytes resident in consolidated HSK1 mega vertex/frame/index slabs (#1495). */
  megaSlabBytes?: number
  /** True when Reversed-Z Hi-Z occlusion culling ran on GPU for HSK1 street cars (#1495). */
  hizActive?: boolean
  /** True when GPU compute culler pipelines (`cs_cull_husk`, `cs_finalize_husk_indirect`) compiled cleanly (#1495). */
  cullReady?: boolean
  /** Non-null if GPU compute culler pipeline creation failed (#1495). */
  cullError?: string | null
  shadowCasters?: number
  shadowDraws?: number
  /** Sculpted-car damaged instance count & damaged/under-structure/detached-wheel draw counts (#2179, #2189). */
  damagedCars?: number
  damagedDraws?: number
  understructureDraws?: number
  detachedWheelDraws?: number
  pipelines: number
  triangles: number
  velocity: boolean
  auxFrames: number
  uploadQueueBytes: number
  /** Textures decoded in the decode worker, on the page's thread, and handed back when the worker failed (#961). */
  decodes?: { worker: number; thread: number; fellBack: number }
  levelsReady: boolean[]
  uploadError: string | null
  /** Sum of allocated GPU bytes across all loaded models. */
  gpuBytes: number
  /** Preloaded LOD2/LOD3 polygon fleet readiness & GPU footprint (#1612). */
  fleetLod2Ready?: boolean
  fleetLod2Bytes?: number
  fleetLod2Archetypes?: number
  variant: HuskVariant
  models: Record<string, HuskModelStats>
}

/** What the frame asks of the pass (husk-street.ts), set once at least one model is loaded. */
export interface HuskStreetPass {
  /** Starts deferred TSR variants and reports whether they are ready to draw. */
  ensureVelocity?(): boolean
  /** First loaded model name (backwards-compatible with single-model callers such as street.ts). */
  readonly name: string
  /** All loaded model names in registration order. */
  readonly names: readonly string[]
  /** Single-model collect (backwards-compatible): plans cars for `name` and hides their intact voxel looks. */
  collect(cars: readonly HuskCarPose[], cam: HuskCamera, width: number, height: number): void
  /** Multi-model collect: fetches each loaded model's cars via `carsOf`, filters damaged cars, plans global LODs, and hides intact voxel looks. */
  collectAll(carsOf: (name: string, out: HuskCarPose[]) => readonly HuskCarPose[], cam: HuskCamera, width: number, height: number): void
  /** Releases all currently hidden pieces and resets visible counts (used when the husk pass is disabled via `off.has('husk')`). */
  clear?(): void
  /** True when `piece` is currently claimed/drawn by the HSK1 street pass this frame. */
  ownsPiece?(piece: Piece): boolean
  /** Queues LOD2/L3 poly-mesh directional shadow casters for all meshed cars in Cascade 0 / Cascade 1 (#1141). */
  castShadows?(shadows: DynamicShadows): boolean
  /** Records depth-only instanced LOD2/L3 mesh shadows into the active cascade pass (#1141). */
  recordShadow?(pass: GPURenderPassEncoder, cascade: 0 | 1): void
  stats(): HuskStreetStats
  /** Lamp centres for `name` (backwards-compatible single-model accessor). */
  readonly lampAt: VehicleLampAt | null
  /** Lamp centres for any loaded model by street model id, or null if unknown or maskless. */
  lampAtFor(name: string): VehicleLampAt | null
  /** Exhaust flame anchors in world cells from box bottom middle (`[fwd, up, right]`), `[]` for EVs, or `null` for legacy packs. */
  exhaustTipsFor?(name: string): readonly V3[] | null
  /** Appends all currently visible meshed street & player vehicles into `out` for car reflections (zero allocations). */
  collectReflectionBodies?(out: CarReflBody[], playerPos?: readonly [number, number, number] | null): number
  /** Transform the loaded driver panel to the body's low-corner frame. */
  driverDoorFor?(name: string, size: V3, side?: 'fl' | 'fr'): import('./car-entry.ts').DriverDoor | undefined
  /** Reusable wheel asset ID recorded in a loaded HSK1 pack's header, if any (#1094). */
  wheelIdOf?(name: string): string | undefined
  /** True when an active sculpted-car GLB renders this vehicle's wheels itself (#2162). */
  ownsWheel?(wheelId: number): boolean
  /** Manifest-driven driver cabin seat bounds in local vehicle cells for an active sculpted car (#2162). */
  driverCabinFor?<T extends { readonly seat: V3; readonly floorY: number; readonly ceilY: number; readonly halfW: number }>(
    name: string,
    size: V3,
    baseCabin: T,
  ): T | undefined
  /** Manifest-driven left/right steering-wheel palm targets in local vehicle cells (#2162). */
  steeringGripLocalFor?(name: string, size: V3, steerRad: number): { readonly left: V3; readonly right: V3 } | null
  /** Active opted-in sculpted-car model ids managed by this pass (#2162). */
  readonly sculptedModels?: readonly string[]
  /** Measured decoded glass pane geometry & windshield aperture corners for a loaded sculpted model (#2186, #2189). */
  paneGeometryFor?(name: string): import('./vehicle-damage-glass.ts').SculptedPaneGeometry | null
  /** Authored/loaded mechanical under-structure radiator & engine-bay anchors (meters) for a sculpted model (#2188, #2189). */
  understructureAnchorsFor?(name: string): { readonly radiatorAnchor: V3 | null; readonly engineBaySteamAnchor: V3 | null } | null
  /** Active asphalt scrape spark samples collected from buckled/detached sculpted car wheels this frame (#2187, #2189). */
  wheelSparks?(): readonly import('./vehicle-damage-wheels.ts').WheelSparkSample[]
  /** Retires per-car sculpted damage trackers (detached wheels, panel springs, glass shatter memory) on vehicle repair (#2189). */
  repairSculptedVehicle?(carKey: number): void
  /** Dispatches GPU frustum + Reversed-Z Hi-Z culling and mega-slab sync before `record` (#1495). */
  dispatchCull?(encoder: GPUCommandEncoder, hiz?: HiZSnapshot | null): boolean
  /** Enables or disables GPU-driven culling + `drawIndexedIndirect` (default true when supported; false forces legacy direct path for A/B benchmarks). */
  gpuIndirectEnabled?: boolean
  /** True once the preloaded LOD2/LOD3 polygon fleet is uploaded to GPU memory (#1612). */
  readonly fleetLod2Ready?: boolean
  /** Total GPU bytes held by the preloaded LOD2/LOD3 polygon fleet (#1612). */
  readonly fleetLod2Bytes?: number
  /** True when `name` has a full HSK1 `.bin` pack on the GPU. The starter picker waits for all its levels, including the close-up. */
  hasFullPackReady?(name: string, allLevels?: boolean): boolean
  /** True when `name` is a configured HSK1 model slot in this session (never fleet fallback slots, #1645). */
  knowsModel?(name: string): boolean
  /** Sets priority model ids (player/opening/summoned cars) whose upload slices finish ahead of ambient traffic (#1645). */
  setPriorityModels?(names: readonly string[]): void
  /** Drains up to `maxSteps` upload slices while covered or in overhead map view (live `prepare()` stays <= 1 slice/frame, #1645). */
  tickUploads?(maxSteps?: number): boolean
  /** Terminal load or upload failure for this model, cleared by a new request. */
  packError?(name: string): string | null
  /** Demotes a full HSK1 `.bin` model back to the preloaded LOD2/LOD3 polygon fleet under memory pressure (never voxels, #1612). */
  demoteToLod2?(name: string): boolean
  /** Releases GPU resources for all loaded models (#1495). */
  unload?(): void
  /** Exercises compiled HSK1 solid + carved lit/glass pipelines on hidden warmup targets (#1658, #1924). */
  warmDraw?(
    encoder: GPUCommandEncoder,
    ctx: {
      readonly colorView: GPUTextureView
      readonly velocityView: GPUTextureView
      readonly depthView: GPUTextureView
      readonly deferDestroy: (resource: { destroy(): void }) => void
    },
    world: { readonly globals: GPUBuffer; readonly sunMap: GPUTextureView; readonly localLights: GPUBuffer },
    format: GPUTextureFormat,
    tubeLights: GPUBuffer,
    knobs: GPUBuffer,
  ): boolean
}

let current: HuskStreetPass | null = null
/** The pass, or null while no husk model is loaded (nothing is imported, fetched or made while off). */
export const huskStreet = () => current
export function setHuskStreet(pass: HuskStreetPass | null) { current = pass }

// ── Boot readiness gate for #1611 (Boot P0) & #1612 (Zero Voxel Cars) ────────
let fleetReadyInfo: FleetLod2ReadyInfo | null = null
let fleetReadyResolve: ((info: FleetLod2ReadyInfo) => void) | null = null
let fleetReadyPromise: Promise<FleetLod2ReadyInfo> | null = null

/** True once the preloaded LOD2/LOD3 polygon fleet is uploaded to GPU memory. */
export const fleetLod2Ready = (): boolean => fleetReadyInfo !== null
/** Latest preloaded LOD2/LOD3 polygon fleet upload summary, or null before upload completes. */
export const fleetLod2Info = (): FleetLod2ReadyInfo | null => fleetReadyInfo
/** Resolves as soon as the preloaded LOD2/LOD3 polygon fleet meshes are uploaded to GPU memory (used by #1611 loader gate). */
export function whenFleetLod2Ready(): Promise<FleetLod2ReadyInfo> {
  if (fleetReadyInfo) return Promise.resolve(fleetReadyInfo)
  if (!fleetReadyPromise) {
    fleetReadyPromise = new Promise<FleetLod2ReadyInfo>((resolve) => { fleetReadyResolve = resolve })
  }
  return fleetReadyPromise
}
/** Marks the preloaded LOD2/LOD3 polygon fleet as uploaded to GPU memory and resolves any awaiting loader gate. */
export function markFleetLod2Ready(info: FleetLod2ReadyInfo): void {
  fleetReadyInfo = info
  if (fleetReadyResolve) {
    const fn = fleetReadyResolve
    fleetReadyResolve = null
    fn(info)
  }
}
/** Resets fleet LOD2 readiness (called on `unload()` or GPU `device.lost` recovery). Preserves any pending waiter so #1611 never hangs across recovery. */
export function resetFleetLod2Ready(): void {
  fleetReadyInfo = null
  if (!fleetReadyResolve) fleetReadyPromise = null
}

/** The single-model switch: `?huskCar=<name>` names one pack and street model; absent, empty, `0` or `false` is off. */
export function huskCarParam(query: Pick<URLSearchParams, 'get'>): string | null {
  const name = query.get('huskCar')?.trim() ?? ''
  return isValidName(name) ? name : null
}

/**
 * Multi-model switch: `?huskCars=rove,patrol,furia` plus backwards-compatible `?huskCar=<name>`.
 * Deduplicated in order; `?huskCars=0` or `?huskCars=false` explicitly returns `[]`.
 */
export function huskCarsParam(query: Pick<URLSearchParams, 'get'>): string[] {
  const rawList = query.get('huskCars')?.trim() ?? ''
  if (rawList === '0' || rawList === 'false') return []
  const out: string[] = []
  const seen = new Set<string>()
  const add = (name: string) => {
    if (!isValidName(name) || seen.has(name)) return
    seen.add(name)
    out.push(name)
  }
  if (rawList) for (const part of rawList.split(',')) add(part.trim())
  const single = huskCarParam(query)
  if (single) add(single)
  return out
}

/**
 * Resolves the active street models from URL query overrides, `HUSK_STREET_MODELS`, and packs shipped in the build
 * (`realm.husk`, written by `sf/build.mjs --husk` / `--husk-dir`).
 * Explicit `?huskCars=0|false` or `?huskCar=0|false` (when `huskCars` is absent) forces off (`[]`).
 * When `variant` is `'phone'`, `realm.husk` entries without a shipped `.phone.bin` (`phone: true`) are skipped so
 * phones never 404 or fall back to desktop packs.
 */
export function huskStreetModels(
  query: Pick<URLSearchParams, 'get'>,
  defaults: readonly HuskStreetModelConfig[] = HUSK_STREET_MODELS,
  shipped?: readonly HuskShippedPack[],
  variant: HuskVariant = 'desktop',
  shippedSculpted?: readonly ShippedSculptedPackage[],
): HuskStreetModelConfig[] {
  const rawList = query.get('huskCars')?.trim() ?? ''
  const rawSingle = query.get('huskCar')?.trim() ?? ''
  if (rawList === '0' || rawList === 'false') return []
  if (!rawList && (rawSingle === '0' || rawSingle === 'false')) return []
  const fromQuery = huskCarsParam(query)
  const sculptedActive = activeSculptedCarIds(query, shippedSculpted)
  if (fromQuery.length) {
    const out = fromQuery.map((id) => {
      const def = defaults.find((d) => d.id === id)
      return { id, pack: def?.pack ?? id, enabled: true }
    })
    for (const sid of sculptedActive) {
      if (!out.some((entry) => entry.id === sid)) out.push({ id: sid, pack: sid, enabled: true })
    }
    return out
  }
  const out: HuskStreetModelConfig[] = []
  const seen = new Set<string>()
  const disabled = new Set<string>()
  for (const d of defaults) {
    if (d.enabled === false) { disabled.add(d.id); continue }
    if (seen.has(d.id)) continue
    seen.add(d.id)
    out.push({ id: d.id, pack: d.pack ?? d.id, enabled: true })
  }
  for (const s of shipped ?? []) {
    if (!isValidName(s.id) || seen.has(s.id) || disabled.has(s.id)) continue
    const hasVariant = variant === 'phone' ? s.phone === true : (s.desktop === true || (s.desktop === undefined && s.phone === undefined))
    if (!hasVariant) continue
    seen.add(s.id)
    out.push({ id: s.id, pack: s.id, enabled: true })
  }
  for (const sid of sculptedActive) {
    if (seen.has(sid)) continue
    seen.add(sid)
    out.push({ id: sid, pack: sid, enabled: true })
  }
  return out
}

/** Selects the HSK1 pack variant for this device (`phone` on phone/constrained tier, overridable by `?huskVariant=`). */
export function huskVariantFor(query: Pick<URLSearchParams, 'get'>, phone: boolean, budgetTier?: string): HuskVariant {
  const explicit = query.get('huskVariant')?.trim().toLowerCase()
  if (explicit === 'phone') return 'phone'
  if (explicit === 'desktop') return 'desktop'
  return phone || budgetTier === 'phone' ? 'phone' : 'desktop'
}

/**
 * Candidate URLs for a pack stem in priority order.
 * Phone requests `.phone.bin` only (never silently falls back to a 56 MB desktop `.bin`); desktop requests `.bin`.
 */
export function huskPackUrls(packName: string, variant: HuskVariant, baseHref?: string): string[] {
  const rel = (path: string) => (baseHref ? new URL(path, baseHref).href : path)
  const file = variant === 'phone' ? `${packName}.phone.bin` : `${packName}.bin`
  return [rel(`husk/${file}`), `/workbench/asset/husk/${file}`]
}
