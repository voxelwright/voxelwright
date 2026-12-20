// Vehicle-agnostic shootable & deflatable tire helpers (#2168):
//   - Bullet/projectile tire-envelope annulus detection (`rayHitVehicleTire`) that punctures ONLY the struck
//     rubber tire (never the inner forged alloy rim/hub, chassis body, detached wheels, or already-shredded rims).
//   - Single-owner GPU scalar packer (`packTireDamageScalars`) writing canonical `[FL, FR, RL, RR]` scalars into
//     `SCULPTED_POSE_LAYOUT.TIRE_DAMAGE_OFFSET` (`0 = intact`, `(0..1) = deflation`, `1 = flat`, `2 = shredded`).
//   - Visual contact-patch squash, sidewall bulge, hub drop, wobble, and `hideTireMesh` state (`computeTireVisualState`,
//     `shreddedTiresPartMask`, `applyShreddedTiresToPartMask`) so `*_Tire` hides while `*_Forging` stays visible.
//   - Continuous bare-rim asphalt spark shower + metallic scrape SFX evaluator (`computeRimSparkState`).
// Zero DOM/WebGPU dependencies: runs identically in Node, workers, and browser.
import { SCULPTED_PART_ID } from './sculpted-car-decode.ts'
import { SCULPTED_POSE_LAYOUT } from './sculpted-car-rig.ts'
import { SUSPENSION_SAG } from './wheel-spec.ts'

export type Vec3 = readonly [number, number, number]
export type Quat = readonly [number, number, number, number]
export type TireCornerIndex = 0 | 1 | 2 | 3
export type TireCornerName = 'FL' | 'FR' | 'RL' | 'RR'

/** Canonical sculpted corner names matching `SCULPTED_POSE_LAYOUT.TIRE_DAMAGE_OFFSET` (`[FL, FR, RL, RR]`). */
export const TIRE_CORNER_NAMES: readonly [TireCornerName, TireCornerName, TireCornerName, TireCornerName] = Object.freeze([
  'FL', 'FR', 'RL', 'RR',
])

/** Sculpted rubber tire part IDs (`*_Tire`, hidden when shredded while forged rims remain visible). */
export const SCULPTED_TIRE_PART_IDS: readonly [number, number, number, number] = Object.freeze([
  SCULPTED_PART_ID.TIRE_FL,
  SCULPTED_PART_ID.TIRE_FR,
  SCULPTED_PART_ID.TIRE_RL,
  SCULPTED_PART_ID.TIRE_RR,
])

/** Sculpted alloy rim part IDs (`*_Forging`, kept visible on shredded bare rims). */
export const SCULPTED_RIM_PART_IDS: readonly [number, number, number, number] = Object.freeze([
  SCULPTED_PART_ID.WHEEL_FL,
  SCULPTED_PART_ID.WHEEL_FR,
  SCULPTED_PART_ID.WHEEL_RL,
  SCULPTED_PART_ID.WHEEL_RR,
])

/** Inner alloy rim radius fraction of outer tire radius (matches Rust `vehicle.rs` `TIRE_RIM_RATIO`). */
export const TIRE_RIM_RATIO = 0.62
/** Slight outer crown tolerance multiplier for bullet hit detection (matches Rust `TIRE_OUTER_MARGIN`). */
export const TIRE_OUTER_MARGIN = 1.05
/** Progressive deflation rate in pressure/s (`1.0 -> 0.0` in ~0.87 s; matches Rust `TIRE_DEFLATE_RATE`). */
export const TIRE_DEFLATE_RATE = 1.15
/** Corner suspension-reach drop when flat (cells; matches Rust `vehicle.rs` `TIRE_FLAT_DROP_CELLS`, yields ~8–10 cm actual corner drop). */
export const TIRE_FLAT_DROP_CELLS = 1.25
/** Additional suspension-reach drop once rubber shreds off the rim (cells; matches Rust `TIRE_SHRED_EXTRA_DROP_CELLS`, yields ~+2 cm drop). */
export const TIRE_SHRED_EXTRA_DROP_CELLS = 0.30
/** Visual hub drop when completely flat (cells = 9 cm). */
export const TIRE_VISUAL_FLAT_DROP_CELLS = 0.9
/** Additional visual hub drop once rubber shreds off the rim (cells = +2 cm). */
export const TIRE_VISUAL_SHRED_EXTRA_DROP_CELLS = 0.2
/** Minimum speed (km/h) to accumulate flat-tire shredding wear (matches Rust `TIRE_SHRED_MIN_SPEED = 83.33 cells/s`). */
export const TIRE_SHRED_MIN_SPEED_KMH = 30
/** Minimum speed (km/h) for a shredded bare rim to emit sparks and metallic scrape SFX (0 sparks when stopped). */
export const TIRE_RIM_SPARK_MIN_SPEED_KMH = 8
/** Encoded GPU scalar for a completely flat rubber tire (`SCULPTED_POSE_LAYOUT.TIRE_DAMAGE_OFFSET`). */
export const TIRE_SCALAR_FLAT = 1.0
/** Encoded GPU scalar for a shredded bare alloy rim (`>= 2.0`, `SCULPTED_POSE_LAYOUT.TIRE_DAMAGE_OFFSET`). */
export const TIRE_SCALAR_SHREDDED = 2.0

const FRONTS: readonly [Vec3, Vec3, Vec3, Vec3] = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 0, 1],
  [0, 0, -1],
]

const clamp = (v: number, lo: number, hi: number): number => (Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : lo)
const clamp01 = (v: number): number => clamp(v, 0, 1)

function quatRotate(q: Quat, v: Vec3): [number, number, number] {
  const [qx, qy, qz, qw] = q
  const l = Math.hypot(qx, qy, qz, qw) || 1
  const x = qx / l, y = qy / l, z = qz / l, w = qw / l
  const tx = 2 * (y * v[2] - z * v[1])
  const ty = 2 * (z * v[0] - x * v[2])
  const tz = 2 * (x * v[1] - y * v[0])
  return [
    v[0] + w * tx + (y * tz - z * ty),
    v[1] + w * ty + (z * tx - x * tz),
    v[2] + w * tz + (x * ty - y * tx),
  ]
}

function quatInvRotate(q: Quat, v: Vec3): [number, number, number] {
  return quatRotate([-q[0], -q[1], -q[2], q[3]], v)
}

function unitV(v: Vec3, fallback: Vec3): [number, number, number] {
  const l = Math.hypot(v[0], v[1], v[2])
  return l > 1e-6 ? [v[0] / l, v[1] / l, v[2] / l] : [fallback[0], fallback[1], fallback[2]]
}

/** One wheel foot entry for `rayHitVehicleTire` and `computeRimSparkState`. */
export interface TireHitFoot {
  /** Foot ray start in vehicle local grid cells (`foot.at`). */
  readonly at: Vec3
  /** Nominal suspension reach in cells (`foot.reach`). */
  readonly reach: number
  readonly steers?: boolean
  /** Optional live suspension compression (`foot.pressed`); omits to nominal static sag (`0.4 * reach`). */
  readonly pressed?: number
  /** Optional explicit tire outer radius in cells (overrides `reach * (1 - SAG)`). */
  readonly radius?: number
  /** Optional explicit tire section width in cells. */
  readonly width?: number
  /** Optional alloy rim radius ratio (`0.35..0.85`, default `TIRE_RIM_RATIO = 0.62`). */
  readonly rimRatio?: number
}

/** Vehicle pose & wheel geometry consumed by `rayHitVehicleTire` and `computeRimSparkState`. */
export interface TireHitCarInput {
  /** World-space center of mass (`body.pos`, cells). */
  readonly pos: Vec3
  /** World-space orientation quaternion `[x, y, z, w]`. */
  readonly rot: Quat
  /** Local-grid center of mass offset (`born.com`, cells). */
  readonly com: Vec3
  /** Vehicle forward axis index (`0:+x, 1:-x, 2:+z, 3:-z`, default `0`). */
  readonly front?: number
  /** Motor feet (`0..4`, front-first or rear-first). */
  readonly feet: readonly TireHitFoot[]
  /** Current front steering angle in radians (optional, default `0`). */
  readonly steerRad?: number
  /** Detached wheel bitmask indexed by foot index (`1 << footIndex`). */
  readonly detachedWheels?: number
  /** Already-punctured tire bitmask indexed by foot index (`1 << footIndex`, rejected to prevent repeat hisses). */
  readonly tirePunctured?: number
  /** Shredded tire bitmask indexed by foot index (`1 << footIndex`). */
  readonly tireShredded?: number
  /** Optional measured wheel profile (`wheelProfile.feet[i]`) for exact radius/width/hub coordinates. */
  readonly wheelProfile?: {
    readonly feet: readonly {
      readonly radius: number
      readonly width: number
      readonly restHubY?: number
      readonly centerLat?: number
    }[]
  }
  /** Optional vehicle-wide alloy rim radius ratio (`0.35..0.85`). */
  readonly rimRatio?: number
  /** Optional coarse 10 cm voxel grid (`th.cells`, indexed `x + sx * (z + sz * y)`) for exact bodywork occlusion checks. */
  readonly cells?: ArrayLike<number>
  /** Coarse 10 cm voxel grid dimensions `[sx, sy, sz]` (`th.size`, required alongside `cells`). */
  readonly size?: Vec3
}

/** Result of a projectile hitting one vehicle wheel's rubber tire annulus. */
export interface VehicleTireHit {
  /** Foot index in `car.feet` & Rust core (`living_puncture_tire(bodyId, footIndex)`). */
  readonly footIndex: TireCornerIndex
  /** Canonical sculpted corner (`0=FL, 1=FR, 2=RL, 3=RR`). */
  readonly corner: TireCornerIndex
  readonly cornerName: TireCornerName
  /** World-space wheel hub center (cells). */
  readonly hubWorld: [number, number, number]
  /** World-space hit point on the rubber tire (cells). */
  readonly hitWorld: [number, number, number]
  /** Outward world-space unit direction for the air-escape dust/vapor puff. */
  readonly puffDir: [number, number, number]
  /** Normalized radial distance from hub center (`radial / outerRadius`). */
  readonly radialNorm: number
  /** Tire outer radius in cells. */
  readonly outerRadius: number
  /** Alloy rim inner radius in cells. */
  readonly rimRadius: number
}

/** Visual squash, sidewall bulge, ride drop, wobble, and mesh visibility for one wheel corner. */
export interface TireVisualState {
  /** Encoded GPU scalar matching `SCULPTED_POSE_LAYOUT.TIRE_DAMAGE_OFFSET` (`0` intact, `(0..1)` deflating, `1` flat, `2` shredded). */
  readonly damageScalar: number
  /** Normalized deflation progress `[0, 1]` (`0` intact, `1` flat or shredded). */
  readonly deflation: number
  /** True when shredded: hides `*_Tire` sub-mesh (`SCULPTED_PART_ID.TIRE_*`) while bare forged rim (`*_Forging`) stays visible. */
  readonly hideTireMesh: boolean
  /** Bottom contact-patch vertical squash factor (`0` intact -> up to `0.36` flat; `0` once tire mesh is hidden). */
  readonly contactSquash: number
  /** Lower sidewall outward lateral bulge factor (`0` intact -> up to `0.28` flat; `0` once tire mesh is hidden). */
  readonly sidewallBulge: number
  /** Vertical hub drop in cells (`0` intact -> `0.90` flat -> `1.10` shredded). */
  readonly hubDropCells: number
  /** Rhythmic roll-coupled wheel wobble displacement (`[-1, 1] * amp`, driven by wheel `roll` radians). */
  readonly wobbleOffset: number
}

/** Continuous asphalt spark emitter for one shredded bare rim. */
export interface RimSparkCorner {
  readonly footIndex: TireCornerIndex
  readonly corner: TireCornerIndex
  readonly cornerName: TireCornerName
  /** World-space rim-to-asphalt contact position (cells). */
  readonly contactWorld: [number, number, number]
  /** World-space unit direction of spark shower (trailing backward & upward). */
  readonly sparkDir: [number, number, number]
  /** Suggested spark particle count for this frame (`0` when stopped). */
  readonly sparkCount: number
  /** Normalized intensity `[0, 1]` (`0` when stopped). */
  readonly intensity: number
}

/** Aggregate spark & metallic scrape SFX state for a vehicle rolling on shredded rim(s). */
export interface RimSparkState {
  /** True when at least one attached shredded rim is moving at `>= TIRE_RIM_SPARK_MIN_SPEED_KMH`. */
  readonly active: boolean
  /** Aggregate bare-rim metallic scrape SFX intensity `[0, 1]` (`0` when stopped). */
  readonly scrapeIntensity: number
  /** Speed-coupled pitch multiplier (`0.78..1.43`) for bare-rim metallic scrape SFX. */
  readonly scrapePitch: number
  /** Per-corner bare-rim spark emitters (empty when stopped or no shredded rims). */
  readonly corners: readonly RimSparkCorner[]
}

/** Maps a `vehicle.rs` foot index (`0..3`, front-first or rear-first) to canonical sculpted corner (`0:FL, 1:FR, 2:RL, 3:RR`). */
export function tireCornerIndex(
  footIndex: number,
  feet?: readonly { readonly at: Vec3 }[],
  front = 0,
): TireCornerIndex {
  const idx = clamp(Math.trunc(footIndex), 0, 3) as TireCornerIndex
  if (!feet || feet.length < 4) return idx
  const f = front & 3
  let minAlong = Infinity, maxAlong = -Infinity
  let minRight = Infinity, maxRight = -Infinity
  for (let i = 0; i < 4; i++) {
    const p = feet[i].at
    const along = f === 0 ? p[0] : f === 1 ? -p[0] : f === 2 ? p[2] : -p[2]
    const right = f === 0 ? p[2] : f === 1 ? -p[2] : f === 2 ? -p[0] : p[0]
    if (along < minAlong) minAlong = along
    if (along > maxAlong) maxAlong = along
    if (right < minRight) minRight = right
    if (right > maxRight) maxRight = right
  }
  const midAlong = (minAlong + maxAlong) * 0.5
  const midRight = (minRight + maxRight) * 0.5
  const p = feet[idx].at
  const along = f === 0 ? p[0] : f === 1 ? -p[0] : f === 2 ? p[2] : -p[2]
  const right = f === 0 ? p[2] : f === 1 ? -p[2] : f === 2 ? -p[0] : p[0]
  return (((along >= midAlong ? 0 : 2) + (right >= midRight ? 1 : 0)) & 3) as TireCornerIndex
}

/** Converts a 4-bit foot-indexed tire mask (`1 << footIdx`) into canonical `[FL, FR, RL, RR]` corner bits. */
export function tireFootMaskToCornerMask(
  footBits: number,
  feet?: readonly { readonly at: Vec3 }[],
  front = 0,
): number {
  const bits = footBits & 0x0f
  if (bits === 0 || !feet || feet.length < 4) return bits
  let out = 0
  for (let i = 0; i < 4; i++) {
    if ((bits & (1 << i)) !== 0) out |= 1 << tireCornerIndex(i, feet, front)
  }
  return out & 0x0f
}

/** Encodes one corner's tire pressure & shredded flag into the GPU `tireDamage` scalar (`0` intact, `(0..1)` deflating, `1` flat, `2` shredded). */
export function tireDamageScalar(pressure: number, shredded: boolean): number {
  if (shredded) return TIRE_SCALAR_SHREDDED
  const p = Number.isFinite(pressure) ? clamp01(pressure) : 1
  return clamp01(1 - p)
}

/**
 * Packs `[FL, FR, RL, RR]` tire-damage scalars into `out` at `offset + SCULPTED_POSE_LAYOUT.TIRE_DAMAGE_OFFSET`:
 *   - `0.0` = intact
 *   - `(0..1)` = deflation progress
 *   - `1.0` = completely flat
 *   - `2.0` = shredded bare rim
 * Pass `feet` (and `front`) when `tirePressure` / `tireShredded` are in Rust foot-index order rather than canonical `[FL, FR, RL, RR]`.
 */
export function packTireDamageScalars(
  out: Float32Array,
  offset: number,
  tirePressure: ArrayLike<number>,
  tireShredded: number | ArrayLike<boolean>,
  feet?: readonly { readonly at: Vec3 }[],
  front = 0,
): [number, number, number, number] {
  const scalars: [number, number, number, number] = [0, 0, 0, 0]
  const mask = typeof tireShredded === 'number' ? (tireShredded & 0x0f) : 0
  const isShredded = (i: number): boolean =>
    typeof tireShredded === 'number' ? (mask & (1 << i)) !== 0 : Boolean(tireShredded[i])
  for (let i = 0; i < 4; i++) {
    const corner = feet && feet.length >= 4 ? tireCornerIndex(i, feet, front) : (i as TireCornerIndex)
    scalars[corner] = tireDamageScalar(tirePressure[i] ?? 1, isShredded(i))
  }
  const base = offset + SCULPTED_POSE_LAYOUT.TIRE_DAMAGE_OFFSET
  out[base] = scalars[0]
  out[base + 1] = scalars[1]
  out[base + 2] = scalars[2]
  out[base + 3] = scalars[3]
  return scalars
}

/** Returns the 32-bit `TIRE_*` partMask bits to clear for shredded canonical corners (`0:FL..3:RR`), preserving `WHEEL_*` forged rims. */
export function shreddedTiresPartMask(shreddedCornerBits: number): number {
  let mask = 0
  const bits = shreddedCornerBits & 0x0f
  for (let c = 0; c < 4; c++) {
    if ((bits & (1 << c)) !== 0) mask |= 1 << SCULPTED_TIRE_PART_IDS[c]
  }
  return mask >>> 0
}

/** Clears ONLY `SCULPTED_PART_ID.TIRE_*` bits for shredded corners, keeping forged alloy rims (`WHEEL_*`) and hubs visible. */
export function applyShreddedTiresToPartMask(partMask: number, shreddedCornerBits: number): number {
  return ((partMask >>> 0) & ~shreddedTiresPartMask(shreddedCornerBits)) >>> 0
}

/**
 * Computes visual bottom contact-patch squash, lower sidewall outward bulge, hub drop,
 * roll-coupled wobble, and `hideTireMesh` (`true` when shredded so `*_Tire` hides while `*_Forging` stays visible).
 */
export function computeTireVisualState(pressure: number, shredded: boolean, roll = 0): TireVisualState {
  const p = shredded ? 0 : (Number.isFinite(pressure) ? clamp01(pressure) : 1)
  const deflation = shredded ? 1 : clamp01(1 - p)
  const damageScalar = tireDamageScalar(p, shredded)
  const hideTireMesh = Boolean(shredded)
  // Smooth nonlinear squash & bulge ramp as air escapes; zero when rubber mesh is hidden after shredding.
  const squashCurve = deflation * (0.65 + 0.35 * deflation)
  const contactSquash = hideTireMesh ? 0 : 0.36 * squashCurve
  const sidewallBulge = hideTireMesh ? 0 : 0.28 * squashCurve
  const hubDropCells = TIRE_VISUAL_FLAT_DROP_CELLS * deflation + (hideTireMesh ? TIRE_VISUAL_SHRED_EXTRA_DROP_CELLS : 0)
  const wobbleAmp = hideTireMesh ? 0.095 : 0.065 * deflation
  const wobbleOffset = wobbleAmp > 0 && Number.isFinite(roll) ? Math.sin(roll) * wobbleAmp : 0
  return {
    damageScalar,
    deflation,
    hideTireMesh,
    contactSquash,
    sidewallBulge,
    hubDropCells,
    wobbleOffset,
  }
}

function footOuterRadius(car: TireHitCarInput, foot: TireHitFoot, idx: number): number {
  const raw = foot.radius ?? car.wheelProfile?.feet[idx]?.radius ?? (foot.reach * (1 - SUSPENSION_SAG))
  return clamp(raw, 1.8, 6.0)
}

function footHalfWidth(car: TireHitCarInput, foot: TireHitFoot, idx: number, rOuter: number): number {
  const w = foot.width ?? car.wheelProfile?.feet[idx]?.width
  if (w !== undefined && Number.isFinite(w) && w > 0) return clamp(w * 0.5 + 0.35, 1.0, 3.0)
  return clamp(rOuter * 0.45, 1.2, 2.6)
}

function buildTireHitResult(
  car: TireHitCarInput,
  front: number,
  footIndex: TireCornerIndex,
  hubLocal: [number, number, number],
  hitWorld: [number, number, number],
  rOuter: number,
  rRim: number,
  radial: number,
  wheelAxle: Vec3,
  localRight: Vec3,
): VehicleTireHit {
  const hubLat = (hubLocal[0] - car.com[0]) * localRight[0] + (hubLocal[2] - car.com[2]) * localRight[2]
  const outwardSign = hubLat >= 0 ? 1 : -1
  const hubRelWorld = quatRotate(car.rot, [
    hubLocal[0] - car.com[0],
    hubLocal[1] - car.com[1],
    hubLocal[2] - car.com[2],
  ])
  const hubWorld: [number, number, number] = [
    car.pos[0] + hubRelWorld[0],
    car.pos[1] + hubRelWorld[1],
    car.pos[2] + hubRelWorld[2],
  ]
  const axleWorld = quatRotate(car.rot, [
    wheelAxle[0] * outwardSign,
    wheelAxle[1] * outwardSign,
    wheelAxle[2] * outwardSign,
  ])
  const puffDir = unitV(
    [
      (hitWorld[0] - hubWorld[0]) * 0.55 + axleWorld[0] * 1.4,
      (hitWorld[1] - hubWorld[1]) * 0.55 + 0.35,
      (hitWorld[2] - hubWorld[2]) * 0.55 + axleWorld[2] * 1.4,
    ],
    axleWorld,
  )
  const corner = tireCornerIndex(footIndex, car.feet, front)
  return {
    footIndex,
    corner,
    cornerName: TIRE_CORNER_NAMES[corner],
    hubWorld,
    hitWorld,
    puffDir,
    radialNorm: radial / rOuter,
    outerRadius: rOuter,
    rimRadius: rRim,
  }
}

function wheelLocalFrame(
  car: TireHitCarInput,
  foot: TireHitFoot,
  idx: number,
  front: number,
  localFwd: Vec3,
  localRight: Vec3,
  stSin: number,
  stCos: number,
) {
  const prof = car.wheelProfile?.feet[idx]
  const rOuter = footOuterRadius(car, foot, idx)
  const rimRatio = clamp(foot.rimRatio ?? car.rimRatio ?? TIRE_RIM_RATIO, 0.35, 0.85)
  const rRim = rOuter * rimRatio
  const halfWidth = footHalfWidth(car, foot, idx, rOuter)
  const suspOff = foot.pressed !== undefined && Number.isFinite(foot.pressed) ? foot.pressed - SUSPENSION_SAG * foot.reach : 0
  const alongX = (front & 2) === 0
  const hubX = alongX ? foot.at[0] : (prof?.centerLat !== undefined && Number.isFinite(prof.centerLat) ? prof.centerLat : foot.at[0])
  const hubY = (prof?.restHubY !== undefined && Number.isFinite(prof.restHubY) ? prof.restHubY : foot.at[1]) + suspOff
  const hubZ = alongX ? (prof?.centerLat !== undefined && Number.isFinite(prof.centerLat) ? prof.centerLat : foot.at[2]) : foot.at[2]
  const hubLocal: [number, number, number] = [hubX, hubY, hubZ]
  const wheelFwd: Vec3 = foot.steers
    ? [localFwd[0] * stCos + localRight[0] * stSin, 0, localFwd[2] * stCos + localRight[2] * stSin]
    : localFwd
  const wheelAxle: Vec3 = foot.steers
    ? [localRight[0] * stCos - localFwd[0] * stSin, 0, localRight[2] * stCos - localFwd[2] * stSin]
    : localRight
  return { hubLocal, rOuter, rRim, halfWidth, wheelFwd, wheelAxle }
}

/**
 * Returns true if the local ray crosses solid vehicle bodywork voxels (outside the struck wheel's
 * own arch cylinder) between `tStart` and `tEnd` before reaching the tire.
 */
function rayBlockedByBodyCells(
  cells: ArrayLike<number>,
  size: Vec3,
  oLocal: Vec3,
  dLocal: Vec3,
  tStart: number,
  tEnd: number,
  hubLocal: Vec3,
  wheelFwd: Vec3,
  wheelAxle: Vec3,
  rOuter: number,
  halfWidth: number,
): boolean {
  const sx = Math.trunc(size[0])
  const sy = Math.trunc(size[1])
  const sz = Math.trunc(size[2])
  if (sx <= 0 || sy <= 0 || sz <= 0 || cells.length < sx * sy * sz) return false
  const span = tEnd - tStart
  if (span <= 0.1) return false
  const steps = Math.max(1, Math.ceil(span / 0.35))
  const archAxial = halfWidth + 0.85
  const archRadial = rOuter * 1.15
  let lastCx = -1, lastCy = -1, lastCz = -1
  let solidBodyHits = 0
  for (let s = 0; s < steps; s++) {
    const t = tStart + ((s + 0.5) / steps) * span
    const px = oLocal[0] + dLocal[0] * t
    const py = oLocal[1] + dLocal[1] * t
    const pz = oLocal[2] + dLocal[2] * t
    const cx = Math.floor(px)
    const cy = Math.floor(py)
    const cz = Math.floor(pz)
    if (cx === lastCx && cy === lastCy && cz === lastCz) continue
    lastCx = cx; lastCy = cy; lastCz = cz
    if (cx < 0 || cx >= sx || cy < 0 || cy >= sy || cz < 0 || cz >= sz) continue
    if (!cells[cx + sx * (cz + sz * cy)]) continue
    // Ignore cells that belong to the struck wheel itself inside its wheel-well cylinder.
    const dx = cx + 0.5 - hubLocal[0]
    const dy = cy + 0.5 - hubLocal[1]
    const dz = cz + 0.5 - hubLocal[2]
    const axial = Math.abs(dx * wheelAxle[0] + dy * wheelAxle[1] + dz * wheelAxle[2])
    const along = dx * wheelFwd[0] + dy * wheelFwd[1] + dz * wheelFwd[2]
    const radial = Math.hypot(along, dy)
    if (axial <= archAxial && radial <= archRadial) continue
    solidBodyHits++
    if (solidBodyHits >= 1) return true
  }
  return false
}

/**
 * Intersects a 3D projectile ray (`rayOrigin`, `rayDir`) directly with a vehicle's 4 steered wheel
 * cylinders (sidewall planes + tread cylinder). Picks the nearest wheel contact along the ray,
 * rejecting hits that strike the inner alloy rim face first (`radial < rimRadius`), solid bodywork
 * (top-face/downward hood/roof entry, front/rear bumper entry above the lower valance, opposite-side
 * shoot-through, or coarse body cells crossed before the wheel arch), detached wheels, already-punctured
 * tires, shredded bare rims, or hits beyond `maxDist`.
 */
export function raycastVehicleTire(
  car: TireHitCarInput,
  rayOrigin: Vec3,
  rayDir: Vec3,
  maxDist = Infinity,
  obbHitDist?: number,
  hitNormal?: Vec3,
): VehicleTireHit | null {
  if (
    !car.feet.length
    || !Number.isFinite(rayOrigin[0]) || !Number.isFinite(rayOrigin[1]) || !Number.isFinite(rayOrigin[2])
    || !Number.isFinite(rayDir[0]) || !Number.isFinite(rayDir[1]) || !Number.isFinite(rayDir[2])
    || !Number.isFinite(car.pos[0]) || !Number.isFinite(car.pos[1]) || !Number.isFinite(car.pos[2])
  ) {
    return null
  }
  const dirLen = Math.hypot(rayDir[0], rayDir[1], rayDir[2])
  if (dirLen <= 1e-6) return null
  const dirWorld: Vec3 = [rayDir[0] / dirLen, rayDir[1] / dirLen, rayDir[2] / dirLen]

  const oCom = quatInvRotate(car.rot, [
    rayOrigin[0] - car.pos[0],
    rayOrigin[1] - car.pos[1],
    rayOrigin[2] - car.pos[2],
  ])
  const oLocal: Vec3 = [oCom[0] + car.com[0], oCom[1] + car.com[1], oCom[2] + car.com[2]]
  const dLocal = quatInvRotate(car.rot, dirWorld)
  const nLocal = hitNormal && Number.isFinite(hitNormal[0]) && Number.isFinite(hitNormal[1]) && Number.isFinite(hitNormal[2])
    ? quatInvRotate(car.rot, hitNormal)
    : null

  // Rays entering through the vehicle's top OBB face (roof, hood, trunk deck) hit bodywork first.
  if (nLocal && nLocal[1] > 0.5) return null

  const front = (car.front ?? 0) & 3
  const localFwd = FRONTS[front]
  const localRight: Vec3 = [-localFwd[2], 0, localFwd[0]]
  const steerRad = Number.isFinite(car.steerRad) ? (car.steerRad as number) : 0
  const stSin = Math.sin(steerRad)
  const stCos = Math.cos(steerRad)
  const detached = (car.detachedWheels ?? 0) & 0xff
  const punctured = (car.tirePunctured ?? 0) & 0x0f
  const shredded = (car.tireShredded ?? 0) & 0x0f

  let best: {
    tHit: number
    footIndex: TireCornerIndex
    hubLocal: [number, number, number]
    rOuter: number
    rRim: number
    halfWidth: number
    radial: number
    wheelFwd: Vec3
    wheelAxle: Vec3
    blocked: boolean
  } | null = null

  const count = Math.min(4, car.feet.length)
  for (let i = 0; i < count; i++) {
    if ((detached & (1 << i)) !== 0) continue
    const wf = wheelLocalFrame(car, car.feet[i], i, front, localFwd, localRight, stSin, stCos)
    const rHit = wf.rOuter * TIRE_OUTER_MARGIN
    const rx = oLocal[0] - wf.hubLocal[0]
    const ry = oLocal[1] - wf.hubLocal[1]
    const rz = oLocal[2] - wf.hubLocal[2]

    const a0 = rx * wf.wheelAxle[0] + ry * wf.wheelAxle[1] + rz * wf.wheelAxle[2]
    const da = dLocal[0] * wf.wheelAxle[0] + dLocal[1] * wf.wheelAxle[1] + dLocal[2] * wf.wheelAxle[2]
    let tAxMin = -Infinity
    let tAxMax = Infinity
    if (Math.abs(da) < 1e-7) {
      if (Math.abs(a0) > wf.halfWidth) continue
    } else {
      const t1 = (-wf.halfWidth - a0) / da
      const t2 = (wf.halfWidth - a0) / da
      tAxMin = Math.min(t1, t2)
      tAxMax = Math.max(t1, t2)
    }

    const f0 = rx * wf.wheelFwd[0] + ry * wf.wheelFwd[1] + rz * wf.wheelFwd[2]
    const df = dLocal[0] * wf.wheelFwd[0] + dLocal[1] * wf.wheelFwd[1] + dLocal[2] * wf.wheelFwd[2]
    const y0 = ry
    const dy = dLocal[1]
    const A = df * df + dy * dy
    const B = 2 * (f0 * df + y0 * dy)
    const C = f0 * f0 + y0 * y0 - rHit * rHit
    let tCylMin = -Infinity
    let tCylMax = Infinity
    if (A < 1e-8) {
      if (C > 0) continue
    } else {
      const disc = B * B - 4 * A * C
      if (disc < 0) continue
      const s = Math.sqrt(disc)
      tCylMin = (-B - s) / (2 * A)
      tCylMax = (-B + s) / (2 * A)
    }

    const tEnter = Math.max(tAxMin, tCylMin)
    const tExit = Math.min(tAxMax, tCylMax)
    if (tExit < 0 || tEnter > tExit) continue
    const tHit = tEnter >= 0 ? tEnter : 0
    if (tHit > maxDist) continue

    const radial = Math.hypot(f0 + tHit * df, y0 + tHit * dy)
    const blocked = radial < wf.rRim
      || (shredded & (1 << i)) !== 0
      || (punctured & (1 << i)) !== 0

    if (!best || tHit < best.tHit) {
      best = {
        tHit,
        footIndex: i as TireCornerIndex,
        hubLocal: wf.hubLocal,
        rOuter: wf.rOuter,
        rRim: wf.rRim,
        halfWidth: wf.halfWidth,
        radial,
        wheelFwd: wf.wheelFwd,
        wheelAxle: wf.wheelAxle,
        blocked,
      }
    }
  }

  if (!best || best.blocked) return null

  if (obbHitDist !== undefined && Number.isFinite(obbHitDist) && obbHitDist > 0) {
    const depth = best.tHit - obbHitDist
    if (depth > best.rOuter * 3.8) return null
    const entryLocal: Vec3 = [
      oLocal[0] + dLocal[0] * obbHitDist,
      oLocal[1] + dLocal[1] * obbHitDist,
      oLocal[2] + dLocal[2] * obbHitDist,
    ]
    // Reject any shot that entered the vehicle OBB above the wheel arch crown (roof, hood, trunk, upper fender).
    if (entryLocal[1] > best.hubLocal[1] + best.rOuter * 1.05) return null
    // Determine OBB entry face from explicit `hitNormal` when supplied, or infer from entry geometry.
    const enteredFrontRear = nLocal
      ? Math.abs(nLocal[0] * localFwd[0] + nLocal[2] * localFwd[2]) > 0.5
      : (!car.cells && Math.abs((entryLocal[0] - best.hubLocal[0]) * localFwd[0] + (entryLocal[2] - best.hubLocal[2]) * localFwd[2]) > best.rOuter * 1.35)
    if (enteredFrontRear) {
      // From directly ahead or behind, bumpers & valance cover the wheel above the lower tread lip.
      if (entryLocal[1] > best.hubLocal[1] - best.rOuter * 0.25) return null
      if (depth > best.rOuter * 3.0) return null
    }
    const enteredSide = nLocal
      ? Math.abs(nLocal[0] * localRight[0] + nLocal[2] * localRight[2]) > 0.5
      : false
    if (enteredSide) {
      // Must enter on the same lateral side as the struck wheel (never shoot through the chassis from the far side).
      const entryLat = (entryLocal[0] - car.com[0]) * localRight[0] + (entryLocal[2] - car.com[2]) * localRight[2]
      const hubLat = (best.hubLocal[0] - car.com[0]) * localRight[0] + (best.hubLocal[2] - car.com[2]) * localRight[2]
      if (entryLat * hubLat < -0.5) return null
    }
    // Exact coarse 10 cm bodywork voxel check: reject if ANY solid chassis/bumper/fender cell outside
    // the struck wheel arch is crossed before reaching the tire!
    if (car.cells && car.size && depth > 0.1) {
      if (rayBlockedByBodyCells(
        car.cells,
        car.size,
        oLocal,
        dLocal,
        obbHitDist,
        best.tHit,
        best.hubLocal,
        best.wheelFwd,
        best.wheelAxle,
        best.rOuter,
        best.halfWidth,
      )) {
        return null
      }
    }
  }

  const hitWorld: [number, number, number] = [
    rayOrigin[0] + dirWorld[0] * best.tHit,
    rayOrigin[1] + dirWorld[1] * best.tHit,
    rayOrigin[2] + dirWorld[2] * best.tHit,
  ]
  return buildTireHitResult(
    car,
    front,
    best.footIndex,
    best.hubLocal,
    hitWorld,
    best.rOuter,
    best.rRim,
    best.radial,
    best.wheelAxle,
    localRight,
  )
}

/**
 * Tests a projectile hit against a vehicle's 4 wheel tire rubber annuli.
 * When `rayOrigin` and `rayDir` are supplied (the live `traceWorldRay` / `firearmRaycast` path where
 * `worldHitPoint` lies on the vehicle's outer OBB face rather than inset at the wheel plane), intersects
 * the full 3D ray with each wheel's sidewall planes and tread cylinder (`raycastVehicleTire`).
 * When omitted, tests `worldHitPoint` directly against the 4 wheel rubber annuli.
 * Rejects inner alloy rim/hub hits (`< rimRadius`), bodywork struck first (top/front/rear/coarse cells),
 * detached wheels, already-punctured tires, and shredded bare rims.
 */
export function rayHitVehicleTire(
  car: TireHitCarInput,
  worldHitPoint: Vec3,
  rayOrigin?: Vec3,
  rayDir?: Vec3,
  hitNormal?: Vec3,
): VehicleTireHit | null {
  if (
    !car.feet.length
    || !Number.isFinite(worldHitPoint[0])
    || !Number.isFinite(worldHitPoint[1])
    || !Number.isFinite(worldHitPoint[2])
    || !Number.isFinite(car.pos[0])
    || !Number.isFinite(car.pos[1])
    || !Number.isFinite(car.pos[2])
  ) {
    return null
  }
  if (rayOrigin && rayDir) {
    const dLen = Math.hypot(rayDir[0], rayDir[1], rayDir[2])
    if (dLen > 1e-6) {
      const dx = rayDir[0] / dLen, dy = rayDir[1] / dLen, dz = rayDir[2] / dLen
      const obbDist = (worldHitPoint[0] - rayOrigin[0]) * dx
        + (worldHitPoint[1] - rayOrigin[1]) * dy
        + (worldHitPoint[2] - rayOrigin[2]) * dz
      return raycastVehicleTire(car, rayOrigin, rayDir, Infinity, obbDist, hitNormal)
    }
  }
  const relWorld: Vec3 = [
    worldHitPoint[0] - car.pos[0],
    worldHitPoint[1] - car.pos[1],
    worldHitPoint[2] - car.pos[2],
  ]
  const localCom = quatInvRotate(car.rot, relWorld)
  const localGrid: Vec3 = [
    localCom[0] + car.com[0],
    localCom[1] + car.com[1],
    localCom[2] + car.com[2],
  ]
  const front = (car.front ?? 0) & 3
  const localFwd = FRONTS[front]
  const localRight: Vec3 = [-localFwd[2], 0, localFwd[0]]
  const steerRad = Number.isFinite(car.steerRad) ? (car.steerRad as number) : 0
  const stSin = Math.sin(steerRad)
  const stCos = Math.cos(steerRad)
  const detached = (car.detachedWheels ?? 0) & 0xff
  const punctured = (car.tirePunctured ?? 0) & 0x0f
  const shredded = (car.tireShredded ?? 0) & 0x0f

  let best: {
    distSq: number
    footIndex: TireCornerIndex
    hubLocal: [number, number, number]
    rOuter: number
    rRim: number
    radial: number
    wheelAxle: Vec3
  } | null = null

  const count = Math.min(4, car.feet.length)
  for (let i = 0; i < count; i++) {
    if ((detached & (1 << i)) !== 0 || (shredded & (1 << i)) !== 0 || (punctured & (1 << i)) !== 0) continue
    const wf = wheelLocalFrame(car, car.feet[i], i, front, localFwd, localRight, stSin, stCos)
    const dx = localGrid[0] - wf.hubLocal[0]
    const dy = localGrid[1] - wf.hubLocal[1]
    const dz = localGrid[2] - wf.hubLocal[2]

    const axial = dx * wf.wheelAxle[0] + dy * wf.wheelAxle[1] + dz * wf.wheelAxle[2]
    if (Math.abs(axial) > wf.halfWidth) continue

    const along = dx * wf.wheelFwd[0] + dy * wf.wheelFwd[1] + dz * wf.wheelFwd[2]
    const radial = Math.hypot(along, dy)
    if (radial < wf.rRim || radial > wf.rOuter * TIRE_OUTER_MARGIN) continue

    const distSq = dx * dx + dy * dy + dz * dz
    if (!best || distSq < best.distSq) {
      best = {
        distSq,
        footIndex: i as TireCornerIndex,
        hubLocal: wf.hubLocal,
        rOuter: wf.rOuter,
        rRim: wf.rRim,
        radial,
        wheelAxle: wf.wheelAxle,
      }
    }
  }

  if (!best) return null
  return buildTireHitResult(
    car,
    front,
    best.footIndex,
    best.hubLocal,
    [worldHitPoint[0], worldHitPoint[1], worldHitPoint[2]],
    best.rOuter,
    best.rRim,
    best.radial,
    best.wheelAxle,
    localRight,
  )
}

/** Side-effect hooks for wiring a projectile tire hit into core physics, audio hiss, and air/dust puff FX. */
export interface VehicleTireHitHooks {
  /** Punctures `footIndex` on `bodyId` in `core.wasm` (or mover worker); return `true` when newly/validly punctured. */
  readonly punctureTire: (bodyId: number, footIndex: TireCornerIndex) => boolean
  /** Spatialized air-escape deflation hiss SFX (`engine/page/sound/`). */
  readonly playTireDeflate?: (at: Vec3, force?: number) => void
  /** Brief pressurized air/dust puff emitted at the punctured tire sidewall. */
  readonly emitAirPuff?: (at: Vec3, dir: Vec3, corner: TireCornerIndex) => void
}

/**
 * Full bullet-to-tire handler: runs `rayHitVehicleTire` (using full 3D ray intersection when `rayOrigin` & `rayDir`
 * are passed), invokes `living_puncture_tire`, and emits deflation air-escape hiss SFX + sidewall air/dust puff
 * when an intact tire rubber annulus is struck.
 */
export function handleVehicleBulletTireHit(
  car: TireHitCarInput,
  bodyId: number,
  worldHitPoint: Vec3,
  hooks: VehicleTireHitHooks,
  rayOrigin?: Vec3,
  rayDir?: Vec3,
  hitNormal?: Vec3,
): VehicleTireHit | null {
  const hit = rayHitVehicleTire(car, worldHitPoint, rayOrigin, rayDir, hitNormal)
  if (!hit) return null
  if (!hooks.punctureTire(bodyId, hit.footIndex)) return null
  hooks.playTireDeflate?.(hit.hitWorld, 0.88)
  hooks.emitAirPuff?.(hit.hitWorld, hit.puffDir, hit.corner)
  return hit
}

/**
 * Evaluates continuous asphalt spark showers and bare-rim metallic scrape SFX state for a vehicle
 * with shredded tire(s). Guarantees zero sparks and zero scrape intensity when stopped (`|speedKmh| < 8`).
 */
export function computeRimSparkState(
  car: TireHitCarInput,
  tireShredded: number,
  speedKmh: number,
): RimSparkState {
  const shredded = tireShredded & 0x0f
  const absSpeed = Number.isFinite(speedKmh) ? Math.abs(speedKmh) : 0
  if (shredded === 0 || absSpeed < TIRE_RIM_SPARK_MIN_SPEED_KMH || !car.feet.length) {
    return { active: false, scrapeIntensity: 0, scrapePitch: 1, corners: [] }
  }
  const front = (car.front ?? 0) & 3
  const localFwd = FRONTS[front]
  const travelSign = speedKmh >= 0 ? 1 : -1
  const fwdWorld = quatRotate(car.rot, [localFwd[0] * travelSign, localFwd[1] * travelSign, localFwd[2] * travelSign])
  const downWorld = quatRotate(car.rot, [0, -1, 0])
  const upWorld: Vec3 = [-downWorld[0], -downWorld[1], -downWorld[2]]
  const sparkDir = unitV(
    [-fwdWorld[0] + upWorld[0] * 0.38, -fwdWorld[1] + upWorld[1] * 0.38, -fwdWorld[2] + upWorld[2] * 0.38],
    [0, 1, 0],
  )
  const speedNorm = clamp((absSpeed - TIRE_RIM_SPARK_MIN_SPEED_KMH) / 72, 0.08, 1)
  const detached = (car.detachedWheels ?? 0) & 0xff
  const corners: RimSparkCorner[] = []
  const count = Math.min(4, car.feet.length)
  for (let i = 0; i < count; i++) {
    if ((shredded & (1 << i)) === 0 || (detached & (1 << i)) !== 0) continue
    const foot = car.feet[i]
    const prof = car.wheelProfile?.feet[i]
    const rOuter = footOuterRadius(car, foot, i)
    const rimDrop = Math.min(TIRE_VISUAL_FLAT_DROP_CELLS + TIRE_VISUAL_SHRED_EXTRA_DROP_CELLS, foot.reach * 0.35)
    const rBareRim = Math.max(1.2, rOuter - rimDrop)
    const suspOff = foot.pressed !== undefined && Number.isFinite(foot.pressed) ? foot.pressed - SUSPENSION_SAG * foot.reach : 0
    const alongX = (front & 2) === 0
    const hubX = alongX ? foot.at[0] : (prof?.centerLat !== undefined && Number.isFinite(prof.centerLat) ? prof.centerLat : foot.at[0])
    const hubY = (prof?.restHubY !== undefined && Number.isFinite(prof.restHubY) ? prof.restHubY : foot.at[1]) + suspOff
    const hubZ = alongX ? (prof?.centerLat !== undefined && Number.isFinite(prof.centerLat) ? prof.centerLat : foot.at[2]) : foot.at[2]
    const hubRel = quatRotate(car.rot, [
      hubX - car.com[0],
      hubY - car.com[1],
      hubZ - car.com[2],
    ])
    const contactWorld: [number, number, number] = [
      car.pos[0] + hubRel[0] + downWorld[0] * rBareRim,
      car.pos[1] + hubRel[1] + downWorld[1] * rBareRim,
      car.pos[2] + hubRel[2] + downWorld[2] * rBareRim,
    ]
    const corner = tireCornerIndex(i, car.feet, front)
    corners.push({
      footIndex: i as TireCornerIndex,
      corner,
      cornerName: TIRE_CORNER_NAMES[corner],
      contactWorld,
      sparkDir: [sparkDir[0], sparkDir[1], sparkDir[2]],
      sparkCount: Math.max(1, Math.round(2 + 8 * speedNorm)),
      intensity: speedNorm,
    })
  }
  if (!corners.length) {
    return { active: false, scrapeIntensity: 0, scrapePitch: 1, corners: [] }
  }
  const multiBoost = 1 + 0.14 * (corners.length - 1)
  return {
    active: true,
    scrapeIntensity: clamp(speedNorm * multiBoost, 0, 1),
    scrapePitch: 0.78 + 0.65 * speedNorm,
    corners,
  }
}
