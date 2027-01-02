// Vehicle-agnostic sculpted-car GLB manifest registry (#2162).
// Holds per-vehicle asset URLs, scale/wheelbase fit, material role rules, rig options,
// cabin seat/hand anchors, optional dash display geometry, door dimensions, and lamp/exhaust anchors.
// Strictly erasable TypeScript with zero browser-DOM globals required at module load.
import { isValidName } from './model-name.ts'

export type Vec3 = readonly [number, number, number]

export type SculptedOpticalRole =
  | 'none'
  | 'solar_glass'
  | 'projector_lens'
  | 'tail_continuous'
  | 'tail_moulded'
  | 'light_pipe'
  | 'mirror'
  | 'ceramic_frit'
  | 'license_plate'

/** Numeric optical-role codes packed into `SculptedMaterial.flags.w` for WGSL shading. */
export const SCULPTED_OPTICAL_ROLE_CODES: Readonly<Record<SculptedOpticalRole, number>> = Object.freeze({
  none: 0,
  solar_glass: 1,
  projector_lens: 2,
  tail_continuous: 3,
  tail_moulded: 4,
  light_pipe: 5,
  mirror: 6,
  ceramic_frit: 7,
  license_plate: 8,
})

/** Serializable regex rule safe to structured-clone into the decode worker. */
export interface SculptedPatternRule {
  readonly pattern: string
  readonly flags?: string
}

export interface SculptedOpticalRoleRule extends SculptedPatternRule {
  readonly role: Exclude<SculptedOpticalRole, 'none'>
}

export interface SculptedCarAssetSpec {
  /** Ordered candidate URLs (relative to page or root-relative) to fetch this tier's `.glb`. */
  readonly urls: readonly string[]
  /** Optional lowercase 64-hex SHA-256 digest; verified when non-null. */
  readonly sha256?: string | null
}

export type SculptedLampNodeRole = 'head' | 'tail' | 'marker' | 'strobe_red' | 'strobe_blue'

export interface SculptedCarMaterialRules {
  /** Material-name patterns identifying exterior clearcoat/lacquer paint surfaces. */
  readonly paintPatterns?: readonly SculptedPatternRule[]
  /** Material-name patterns identifying interior cabin surfaces (for shelter/occlusion shading). */
  readonly cabinPatterns?: readonly SculptedPatternRule[]
  /** Ordered material-name patterns mapping glass/lamp optics to `SCULPTED_OPTICAL_ROLE_CODES`. */
  readonly opticalRoles?: readonly SculptedOpticalRoleRule[]
  /** Emitters may share a substrate with unlit hardware. Only matching nodes get the lamp variant. */
  readonly lampNodes?: readonly (SculptedPatternRule & {
    readonly role: SculptedLampNodeRole
    readonly opticalRole?: Exclude<SculptedOpticalRole, 'none'>
    readonly emissiveRgb?: Vec3
  })[]
  /** Exact pane names replace heuristic matching when surrounding trim uses the same words. */
  readonly paneNodes?: Readonly<Record<string, string>>
}

/** A group of sibling meshes can share an authored pivot. Null omits a mechanical control. */
type CabinControl = string | { readonly prefix: string; readonly pivot: Vec3; readonly axis: Vec3 } | null

export interface SculptedCarRigSpec {
  readonly doorNodes?: {
    readonly fl: string
    readonly fr: string
    readonly rl?: string
    readonly rr?: string
    readonly requireInterior?: boolean
    readonly cabinFl?: string
    readonly cabinFr?: string
  }
  readonly wheelPrefix?: string
  readonly rollSuffix?: string
  readonly rotorSuffix?: string
  /** Alternate hierarchy: each carrier has a fixed brake and a rolling group containing a rotor and wheel. */
  readonly splitWheel?: {
    readonly rollPrefix: string
    readonly rotorPrefix: string
    readonly tirePrefix: string
    readonly rotorSurface: string
  }
  /** Optional explicit glTF node names bound to breakaway/articulated panel bones 20..25. */
  readonly panelNodes?: Readonly<
    Partial<Record<'frontBumper' | 'rearBumper' | 'hood' | 'tailgate' | 'grilleFront' | 'aux', string>>
  >
  /** Bones 11..15 in steering, tach, speed, accelerator, brake order. */
  readonly cabinControls?: readonly [CabinControl, CabinControl, CabinControl, CabinControl, CabinControl]
  readonly dialSweepDeg?: number
  readonly maxSpeedMph?: number
  readonly maxRpm?: number
  readonly idleRpm?: number
  readonly steerRatio?: number
  readonly accelTravelRad?: number
  readonly brakeTravelRad?: number
  /** Require the core rig, configured controls, rear doors and split rotors on hero and traffic tiers. */
  readonly strictRig?: boolean
}

export interface SculptedCarDoorSpec {
  readonly lengthMeters: number
  readonly topMeters: number
  readonly outerMeters: Vec3
  readonly innerMeters: Vec3
  readonly defaultOpenDegrees?: number
}

export interface SculptedCarSteeringAnchor {
  readonly centerMeters: Vec3
  /** Signed distance along the column axis from the hub pivot to the rim contact plane. */
  readonly gripOffsetMeters?: number
  readonly radiusMeters: number
  readonly tiltSin: number
  readonly tiltCos: number
  readonly baseAngleRad: number
  readonly maxTurnRad: number
  readonly steerRatio: number
}

export interface SculptedCarCabinSpec {
  readonly seatOffsetMeters: Vec3
  /** Occupant anchors in driver, front passenger, rear left, rear right, rear center order. */
  readonly seatsMeters?: readonly Vec3[]
  readonly eyeMeters?: Vec3
  readonly floorYMeters: number
  readonly ceilHeightCells: number
  readonly halfWidthCells: number
  readonly steeringWheel?: SculptedCarSteeringAnchor
}

/**
 * Optional vehicle-authored dash display specification.
 * Keeps all vehicle-specific speedometer/gear-bar coordinates out of WGSL and generic decoders.
 */
export interface SculptedCarDisplaySpec {
  /** glTF node name carrying solid dash display geometry. */
  readonly nodeName: string
  /** Origin of the digital speed readout in authored vehicle meters. */
  readonly planeOriginMeters: Vec3
  /** Plane coefficients `[nx, ny, nz]` (mm-space `nx*qx + ny*qy + nz*qz + planeOffsetMm`). */
  readonly planeNormal: Vec3
  readonly planeOffsetMm: number
  readonly planeHalfThicknessMm: number
  readonly halfWidthMm: number
  readonly centerYMm: number
  readonly halfHeightMm: number
  readonly emissiveRgb: Vec3
  /** Local translation per gear step (authored meters) for the movable gear-frame mesh (role 7). */
  readonly gearShiftStepMeters?: Vec3
  /** UV atlas cell coordinates for P/R/N/D indicator glyphs (roles 8..11). */
  readonly glyphUv?: {
    readonly atlasSize: number
    readonly uCell: number
    readonly inactiveVCell: number
    readonly activeVCell: number
  }
  /** Local-space bounding rules identifying the neutral-zero mesh (role 6) inside `nodeName`. */
  readonly zeroGlyphBounds?: {
    readonly maxAbsZ: number
    readonly minY: number
    readonly maxY: number
  }
  /** Local-space bounding rules identifying gear frame (role 7) & P/R/N/D glyphs (roles 8..11). */
  readonly gearBarBounds?: {
    readonly maxY: number
    readonly maxAbsZ: number
    readonly uvAtlasSize: number
    readonly frameUCell: number
    readonly glyphZOrigin: number
    readonly glyphZStep: number
  }
}

export interface SculptedCarLampsSpec {
  /** Symmetric `[x, y, halfZ]` headlamp centre in authored meters (mirrored to `±halfZ`). */
  readonly headMeters: Vec3
  /** Symmetric `[x, y, halfZ]` taillamp centre in authored meters (mirrored to `±halfZ`). */
  readonly tailMeters: Vec3
  /** Explicit exhaust tip coordinates in authored meters (`[]` for EVs). */
  readonly exhaustTipsMeters: readonly Vec3[]
}

/** The body part a licence plate is screwed to: it swings, bends and falls off with that part. */
export type SculptedPlatePanel = 'body' | 'front_bumper' | 'rear_bumper' | 'tailgate'

/** Where one 12 x 6 inch licence plate sits, measured off the car's own opening for it (#2326). */
export interface SculptedPlateMount {
  /** The middle of the plate's back in authored meters. */
  readonly atMeters: Vec3
  /** Degrees the plate's top leans outwards, so its face looks down; negative faces up. */
  readonly leanDegrees?: number
  readonly panel?: SculptedPlatePanel
  /** Shrinks the plate for an opening that was sculpted too small for a real one. */
  readonly scale?: number
  /** Depth of the black holder that fills the gap between the plate and the body (default 12). */
  readonly holderMm?: number
  /** How far the holder shows past the plate, `[sides, top and bottom]`; hidden behind it by default. */
  readonly holderMarginMm?: readonly [number, number]
}

export interface SculptedCarPlateSpec {
  /** `exempt` is the plate of a city, county or state vehicle: seven digits, no yearly stickers. */
  readonly kind?: 'standard' | 'exempt'
  readonly rear: SculptedPlateMount
  /** Only where the sculpt has a recess, bracket or pad made for a front plate; never over a plain bumper or a grille. */
  readonly front?: SculptedPlateMount
}

export interface SculptedCarManifest {
  readonly id: string
  readonly displayName: string
  /** Target in-world vehicle length in millimetres (matches HSK1 `header.lengthMm`). */
  readonly lengthMm: number
  /** Authored GLB vehicle length in metres (`fit = (lengthMm / 1000) / authoredLengthMeters`). */
  readonly authoredLengthMeters: number
  readonly wheelbaseMeters: number
  /** Linear base paint RGB fallback used by car reflections when no paint override is active. */
  readonly paintFallbackRgb: Vec3
  /** Exact body finishes that accept a player respray even when the fleet package has fixed paint. */
  readonly resprayMaterials?: readonly string[]
  /** Cabin height fraction used by car reflections proxy (`0.38` sports/coupe, `0.52` SUV/van). */
  readonly cabinFrac: number
  readonly assets: {
    readonly near: SculptedCarAssetSpec
    readonly traffic?: SculptedCarAssetSpec
    /** Optional coarser LOD GLB tiers (L2..L4, up to 3 entries) for 5-tier LOD streaming. */
    readonly coarse?: readonly SculptedCarAssetSpec[]
    /** Optional mechanical under-structure GLB (`understructure.glb`) revealed on panel/wheel damage (#2165, #2188). */
    readonly understructure?: SculptedCarAssetSpec
  }
  /** Optional authored mechanical under-structure effect anchors (meters; overridden by loaded `understructure.glb` anchors). */
  readonly understructureAnchors?: {
    readonly radiatorAnchor?: Vec3
    readonly engineBaySteamAnchor?: Vec3
  }
  /** True when the vehicle's shipped `_base.vlod` pack has verified rig and L1–L4 paint flags for live street VLOD1 streaming. */
  readonly vlodStreetReady?: boolean
  readonly materials: SculptedCarMaterialRules
  readonly rig?: SculptedCarRigSpec
  readonly door: SculptedCarDoorSpec
  readonly cabin: SculptedCarCabinSpec
  readonly display?: SculptedCarDisplaySpec
  readonly lamps: SculptedCarLampsSpec
  /** License plate mounts. Omitted on vehicles that carry none (rail cars, the scooter). */
  readonly plates?: SculptedCarPlateSpec
}

export interface SculptedCarFit {
  /** Dimensionless authored-meter to world-meter fit factor. */
  readonly fit: number
  /** World 10 cm cells per authored meter (`10 * fit`). */
  readonly cellsPerMeter: number
  /** Fine 2.5 cm pack units per authored meter (`40 * fit`). */
  readonly fineCellsPerMeter: number
}

export interface ResolvedSculptedTierAsset {
  readonly urls: readonly string[]
  readonly sha256: string | null
}

/** Shipped 5-tier VLOD1 package descriptor emitted into `realm.sculpted` by `sf/build.ts` (#2161, #2175). */
export interface ShippedSculptedPackage {
  readonly id: string
  readonly format: 'vlod1'
  readonly base: { readonly url: string; readonly sha256: string; readonly bytes: number }
  readonly hi: { readonly url: string; readonly sha256: string; readonly bytes: number }
  readonly lods?: readonly { readonly url: string; readonly sha256: string; readonly bytes: number }[]
  readonly understructure?: { readonly url: string; readonly sha256: string; readonly bytes: number }
  readonly fit?: number
}

export interface ResolvedSculptedCarAssets {
  readonly near: ResolvedSculptedTierAsset
  readonly traffic: ResolvedSculptedTierAsset | null
  readonly coarse: readonly ResolvedSculptedTierAsset[]
  /** When non-null, two-file VLOD1 mode: load `vlodBase` (L1..L4) at boot and stream `near` (`_hi.glb`, L0) on demand. */
  readonly vlodBase?: ResolvedSculptedTierAsset | null
  /** Optional mechanical under-structure GLB revealed under damaged panels (#2165, #2188, #2189). */
  readonly understructure: ResolvedSculptedTierAsset | null
}

const SHA256_RE = /^[a-f0-9]{64}$/

export const DEFAULT_SCULPTED_CABIN_CONTROLS: readonly [string, string, string, string, string] = Object.freeze([
  'Cabin.Steering',
  'Cabin.Tach',
  'Cabin.Speed',
  'Cabin.Pedal.Accelerator',
  'Cabin.Pedal.Brake',
])

/** Computes scale conversions between authored GLB metres, 10 cm world cells, and 2.5 cm fine units. */
export function sculptedCarFit(manifest: Pick<SculptedCarManifest, 'lengthMm' | 'authoredLengthMeters'>): SculptedCarFit {
  const fit = (manifest.lengthMm / 1000) / manifest.authoredLengthMeters
  const cellsPerMeter = 10 * fit
  return { fit, cellsPerMeter, fineCellsPerMeter: 40 * fit }
}

const isFiniteV3 = (v: unknown): v is Vec3 =>
  Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && Number.isFinite(n))

const isSafeAssetUrl = (u: string): boolean => {
  const trimmed = u.trim()
  if (!trimmed || /[\s\r\n\\]/.test(trimmed)) return false
  if (trimmed.startsWith('//')) return false
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return false
  return !trimmed.includes('..')
}

function validatePatternRules(rules: readonly SculptedPatternRule[] | undefined, label: string, errors: string[]): void {
  if (!rules) return
  for (let i = 0; i < rules.length; i++) {
    const r = rules[i]
    if (!r || typeof r.pattern !== 'string' || !r.pattern.length) {
      errors.push(`${label}[${i}]: pattern must be a non-empty string`)
      continue
    }
    try {
      new RegExp(r.pattern, r.flags ?? '')
    } catch (err) {
      errors.push(`${label}[${i}]: invalid RegExp (${err instanceof Error ? err.message : String(err)})`)
    }
  }
}

function validateAssetSpec(spec: SculptedCarAssetSpec, label: string, errors: string[]): void {
  if (!spec || !Array.isArray(spec.urls) || spec.urls.length === 0) {
    errors.push(`${label}.urls: must contain at least one asset URL`)
  } else {
    for (let i = 0; i < spec.urls.length; i++) {
      if (typeof spec.urls[i] !== 'string' || !isSafeAssetUrl(spec.urls[i])) {
        errors.push(`${label}.urls[${i}]: must be a safe relative or root-relative URL`)
      }
    }
  }
  if (spec?.sha256 != null && (typeof spec.sha256 !== 'string' || !SHA256_RE.test(spec.sha256))) {
    errors.push(`${label}.sha256: must be null/undefined or 64 lowercase hex chars`)
  }
}

/** Validates a sculpted car manifest, returning an array of human-readable error strings (empty when valid). */
export function validateSculptedCarManifest(manifest: SculptedCarManifest): string[] {
  const errors: string[] = []
  if (!manifest || typeof manifest !== 'object') return ['manifest must be an object']
  if (!isValidName(manifest.id)) errors.push(`id "${String(manifest.id)}" is not a valid model id`)
  if (typeof manifest.displayName !== 'string' || !manifest.displayName.trim()) errors.push('displayName must be non-empty')
  if (!(typeof manifest.lengthMm === 'number' && Number.isFinite(manifest.lengthMm) && manifest.lengthMm > 0)) {
    errors.push('lengthMm must be a finite positive number')
  }
  if (!(typeof manifest.authoredLengthMeters === 'number' && Number.isFinite(manifest.authoredLengthMeters) && manifest.authoredLengthMeters > 0)) {
    errors.push('authoredLengthMeters must be a finite positive number')
  }
  if (!(typeof manifest.wheelbaseMeters === 'number' && Number.isFinite(manifest.wheelbaseMeters) && manifest.wheelbaseMeters > 0)) {
    errors.push('wheelbaseMeters must be a finite positive number')
  }
  if (!isFiniteV3(manifest.paintFallbackRgb)) errors.push('paintFallbackRgb must be a finite Vec3')
  if (!(typeof manifest.cabinFrac === 'number' && Number.isFinite(manifest.cabinFrac) && manifest.cabinFrac > 0 && manifest.cabinFrac <= 1)) {
    errors.push('cabinFrac must be in (0, 1]')
  }
  validateAssetSpec(manifest.assets?.near, 'assets.near', errors)
  if (manifest.assets?.traffic) validateAssetSpec(manifest.assets.traffic, 'assets.traffic', errors)
  if (manifest.assets?.coarse !== undefined) {
    if (!Array.isArray(manifest.assets.coarse) || manifest.assets.coarse.length > 3) {
      errors.push('assets.coarse: must be an array of at most 3 coarse LOD tiers (L2..L4)')
    } else {
      for (let i = 0; i < manifest.assets.coarse.length; i++) {
        validateAssetSpec(manifest.assets.coarse[i], `assets.coarse[${i}]`, errors)
      }
    }
  }
  if (manifest.assets?.understructure) {
    validateAssetSpec(manifest.assets.understructure, 'assets.understructure', errors)
  }
  if (manifest.understructureAnchors) {
    const ua = manifest.understructureAnchors
    if (ua.radiatorAnchor !== undefined && !isFiniteV3(ua.radiatorAnchor)) {
      errors.push('understructureAnchors.radiatorAnchor must be a finite Vec3')
    }
    if (ua.engineBaySteamAnchor !== undefined && !isFiniteV3(ua.engineBaySteamAnchor)) {
      errors.push('understructureAnchors.engineBaySteamAnchor must be a finite Vec3')
    }
  }
  validatePatternRules(manifest.materials?.paintPatterns, 'materials.paintPatterns', errors)
  validatePatternRules(manifest.materials?.cabinPatterns, 'materials.cabinPatterns', errors)
  validatePatternRules(manifest.materials?.opticalRoles, 'materials.opticalRoles', errors)
  validatePatternRules(manifest.materials?.lampNodes, 'materials.lampNodes', errors)
  for (const [i, lamp] of (manifest.materials?.lampNodes ?? []).entries()) {
    if (!['head', 'tail', 'marker', 'strobe_red', 'strobe_blue'].includes(lamp?.role) ||
      (lamp.opticalRole !== undefined && !SCULPTED_OPTICAL_ROLE_CODES[lamp.opticalRole]) ||
      (lamp.emissiveRgb !== undefined && !isFiniteV3(lamp.emissiveRgb))) {
      errors.push(`materials.lampNodes[${i}]: invalid lamp role or emission`)
    }
  }
  if (manifest.materials?.opticalRoles) {
    for (let i = 0; i < manifest.materials.opticalRoles.length; i++) {
      const role: string | undefined = manifest.materials.opticalRoles[i]?.role
      if (!role || !(role in SCULPTED_OPTICAL_ROLE_CODES) || role === 'none') {
        errors.push(`materials.opticalRoles[${i}].role: invalid optical role "${String(role)}"`)
      }
    }
  }
  if (!manifest.door || !(manifest.door.lengthMeters > 0) || !(manifest.door.topMeters > 0) ||
    !isFiniteV3(manifest.door.outerMeters) || !isFiniteV3(manifest.door.innerMeters)) {
    errors.push('door: lengthMeters, topMeters, outerMeters, and innerMeters must be valid')
  }
  if (!manifest.cabin || !isFiniteV3(manifest.cabin.seatOffsetMeters) ||
    !Number.isFinite(manifest.cabin.floorYMeters) || !(manifest.cabin.ceilHeightCells > 0) || !(manifest.cabin.halfWidthCells > 0)) {
    errors.push('cabin: seat/floor/ceil/halfWidth must be finite valid numbers')
  }
  if (manifest.cabin?.steeringWheel) {
    const sw = manifest.cabin.steeringWheel
    if (!isFiniteV3(sw.centerMeters) || !(sw.radiusMeters > 0) || !Number.isFinite(sw.steerRatio) ||
      !Number.isFinite(sw.gripOffsetMeters ?? 0)) {
      errors.push('cabin.steeringWheel: invalid geometry')
    }
  }
  const seats = manifest.cabin?.seatsMeters
  if (seats && (!Array.isArray(seats) || !seats.every(isFiniteV3))) errors.push('cabin.seatsMeters: invalid anchor')
  if (manifest.cabin?.eyeMeters && !isFiniteV3(manifest.cabin.eyeMeters)) errors.push('cabin.eyeMeters: invalid anchor')
  if (manifest.display) {
    const d = manifest.display
    if (!d.nodeName || !isFiniteV3(d.planeOriginMeters) || !isFiniteV3(d.planeNormal) || !isFiniteV3(d.emissiveRgb)) {
      errors.push('display: nodeName, planeOriginMeters, planeNormal, and emissiveRgb must be valid')
    }
    if (!(d.halfWidthMm > 0 && d.halfHeightMm > 0 && d.planeHalfThicknessMm > 0)) {
      errors.push('display: halfWidthMm, halfHeightMm, and planeHalfThicknessMm must be > 0')
    }
    if (d.gearShiftStepMeters && !isFiniteV3(d.gearShiftStepMeters)) {
      errors.push('display.gearShiftStepMeters must be a finite Vec3')
    }
  }
  if (!manifest.lamps || !isFiniteV3(manifest.lamps.headMeters) || !isFiniteV3(manifest.lamps.tailMeters) ||
    !Array.isArray(manifest.lamps.exhaustTipsMeters) || !manifest.lamps.exhaustTipsMeters.every(isFiniteV3)) {
    errors.push('lamps: headMeters, tailMeters, and exhaustTipsMeters must be finite Vec3s')
  }
  if (manifest.plates) {
    const { kind, rear, front } = manifest.plates
    if (kind !== undefined && kind !== 'standard' && kind !== 'exempt') errors.push('plates.kind: must be "standard" or "exempt"')
    if (!rear) errors.push('plates.rear: every plated vehicle carries one at the back')
    for (const [end, mount, side] of [['rear', rear, -1], ['front', front, 1]] as const) {
      if (!mount) continue
      const { atMeters: at, leanDegrees = 0, panel = 'body', scale = 1, holderMm = 12, holderMarginMm: margin = [0, 0] } = mount
      if (!isFiniteV3(at) || !(at[0] * side > 0) || !(at[1] > 0)) errors.push(`plates.${end}.atMeters: must sit at the ${end} of the car, above the ground`)
      if (!(Math.abs(leanDegrees) <= 30)) errors.push(`plates.${end}.leanDegrees: must be within 30`)
      if (!['body', 'front_bumper', 'rear_bumper', 'tailgate'].includes(panel)) errors.push(`plates.${end}.panel: unknown panel "${String(panel)}"`)
      if (!(scale >= 0.85 && scale <= 1)) errors.push(`plates.${end}.scale: must be in [0.85, 1]`)
      if (!(holderMm >= 0 && holderMm <= 120)) errors.push(`plates.${end}.holderMm: must be in [0, 120]`)
      if (!Array.isArray(margin) || margin.length !== 2 || !margin.every((mm) => mm >= -40 && mm <= 40)) errors.push(`plates.${end}.holderMarginMm: must be two numbers within 40`)
    }
  }
  return errors
}

export function assertValidSculptedCarManifest(manifest: SculptedCarManifest): void {
  const errors = validateSculptedCarManifest(manifest)
  if (errors.length) {
    throw new Error(`Invalid sculpted car manifest "${manifest?.id ?? '(unknown)'}": ${errors.join('; ')}`)
  }
}

/** Parses opt-in `?sculptedCar=<id>` (single or comma-separated list). Absent, empty, `0`, or `false` returns `[]`. */
export function sculptedCarsParam(query: Pick<URLSearchParams, 'get'>): string[] {
  const raw = query.get('sculptedCar')?.trim() ?? ''
  if (!raw || raw === '0' || raw === 'false') return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const part of raw.split(',')) {
    const id = part.trim()
    if (!isValidName(id) || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

/**
 * Resolves all active sculpted car ids from shipped `realm.sculpted` packages plus explicit `?sculptedCar=` opt-ins.
 * Explicit `?sculptedCar=0|false` disables shipped sculpted cars cleanly for A/B debugging.
 */
export function activeSculptedCarIds(
  query?: Pick<URLSearchParams, 'get'> | null,
  shipped?: readonly ShippedSculptedPackage[] | null,
): string[] {
  const raw = query?.get('sculptedCar')?.trim() ?? ''
  if (raw === '0' || raw === 'false') return []
  const out: string[] = []
  const seen = new Set<string>()
  if (shipped) {
    for (let i = 0; i < shipped.length; i++) {
      const pkg = shipped[i]
      if (!pkg || pkg.format !== 'vlod1' || !isValidName(pkg.id) || seen.has(pkg.id)) continue
      seen.add(pkg.id)
      out.push(pkg.id)
    }
  }
  if (query) {
    for (const id of sculptedCarsParam(query)) {
      if (seen.has(id) || !hasSculptedCarManifest(id)) continue
      seen.add(id)
      out.push(id)
    }
  }
  return out
}

/**
 * Resolves ordered asset URLs and optional SHA-256 digests for a sculpted car manifest.
 * Supports shipped `realm.sculpted` two-file `VLOD1` packages (`base.vlod` + on-demand `hi.glb`) as well as
 * optional safe relative/root-relative query overrides (`sculptedCarUrl`, `sculptedCarSha`, `sculptedBaseUrl`,
 * `sculptedBaseSha`, `sculptedCarTrafficUrl`, `sculptedCarTrafficSha`, `sculptedCarNoTraffic=1`) with zero host lock.
 */
export function resolveSculptedCarAssets(
  manifest: SculptedCarManifest,
  query?: Pick<URLSearchParams, 'get' | 'has'> | null,
  baseHref?: string,
  shippedPkg?: ShippedSculptedPackage | null,
  baseOnly = false,
): ResolvedSculptedCarAssets {
  const baseOrigin = baseHref ? new URL(baseHref).origin : null
  const toUrl = (p: string): string => {
    if (!baseHref) return p
    const resolved = new URL(p, baseHref)
    if (resolved.origin !== baseOrigin) {
      throw new Error(`SculptedCar asset URL escapes page origin: "${p}"`)
    }
    return resolved.href
  }
  const optedIn = query ? sculptedCarsParam(query) : []
  const allowGlobalOverride = optedIn.length <= 1 || optedIn[0] === manifest.id
  const readParam = (baseName: string): string => {
    const scoped = query?.get(`${baseName}.${manifest.id}`)?.trim() ?? ''
    if (scoped) return scoped
    return allowGlobalOverride ? (query?.get(baseName)?.trim() ?? '') : ''
  }
  const overrideUrl = readParam('sculptedCarUrl')
  const overrideSha = readParam('sculptedCarSha')
  const baseUrlOverride = readParam('sculptedBaseUrl')
  const baseShaOverride = readParam('sculptedBaseSha')
  if (overrideUrl && !isSafeAssetUrl(overrideUrl)) {
    throw new Error(`Invalid sculptedCarUrl override: "${overrideUrl}"`)
  }
  if (overrideSha && !SHA256_RE.test(overrideSha)) {
    throw new Error('Invalid sculptedCarSha override: expected 64 lowercase hex chars')
  }
  if (baseUrlOverride && !isSafeAssetUrl(baseUrlOverride)) {
    throw new Error(`Invalid sculptedBaseUrl override: "${baseUrlOverride}"`)
  }
  if (baseShaOverride && !SHA256_RE.test(baseShaOverride)) {
    throw new Error('Invalid sculptedBaseSha override: expected 64 lowercase hex chars')
  }
  // A hero URL can switch desktop inspections to GLB mode. Phones still need the packed L1–L4.
  const useShippedVlod = Boolean(shippedPkg && shippedPkg.format === 'vlod1' && (baseOnly || !overrideUrl))
  const nearUrls = overrideUrl
    ? [toUrl(overrideUrl)]
    : useShippedVlod && shippedPkg
      ? [toUrl(shippedPkg.hi.url)]
      : manifest.assets.near.urls.map(toUrl)
  const nearSha = overrideSha || (useShippedVlod && shippedPkg ? shippedPkg.hi.sha256 : manifest.assets.near.sha256 || null)

  let vlodBase: ResolvedSculptedTierAsset | null = null
  if (baseUrlOverride) {
    vlodBase = { urls: [toUrl(baseUrlOverride)], sha256: baseShaOverride || null }
  } else if (useShippedVlod && shippedPkg) {
    vlodBase = { urls: [toUrl(shippedPkg.base.url)], sha256: shippedPkg.base.sha256 }
  }
  const shippedUnderstructure: ResolvedSculptedTierAsset | null = useShippedVlod && shippedPkg?.understructure
    ? { urls: [toUrl(shippedPkg.understructure.url)], sha256: shippedPkg.understructure.sha256 }
    : null

  const disableTraffic = query?.get('sculptedCarNoTraffic') === '1' || query?.get('sculptedCarNoTraffic') === 'true'
  const trafficUrlOverride = readParam('sculptedCarTrafficUrl')
  const trafficShaOverride = readParam('sculptedCarTrafficSha')
  if (trafficUrlOverride && !isSafeAssetUrl(trafficUrlOverride)) {
    throw new Error(`Invalid sculptedCarTrafficUrl override: "${trafficUrlOverride}"`)
  }
  if (trafficShaOverride && !SHA256_RE.test(trafficShaOverride)) {
    throw new Error('Invalid sculptedCarTrafficSha override: expected 64 lowercase hex chars')
  }
  let traffic: ResolvedSculptedTierAsset | null = null
  if (!disableTraffic && !vlodBase && (trafficUrlOverride || manifest.assets.traffic)) {
    const urls = trafficUrlOverride
      ? [toUrl(trafficUrlOverride)]
      : manifest.assets.traffic!.urls.map(toUrl)
    const sha256 = trafficShaOverride || manifest.assets.traffic?.sha256 || null
    traffic = { urls, sha256 }
  }
  const coarse: ResolvedSculptedTierAsset[] = []
  if (!vlodBase && manifest.assets.coarse) {
    for (let i = 0; i < manifest.assets.coarse.length; i++) {
      const spec = manifest.assets.coarse[i]
      coarse.push({ urls: spec.urls.map(toUrl), sha256: spec.sha256 ?? null })
    }
  }
  const underUrlOverride = readParam('sculptedCarUnderstructureUrl')
  const underShaOverride = readParam('sculptedCarUnderstructureSha')
  if (underUrlOverride && !isSafeAssetUrl(underUrlOverride)) {
    throw new Error(`Invalid sculptedCarUnderstructureUrl override: "${underUrlOverride}"`)
  }
  if (underShaOverride && !SHA256_RE.test(underShaOverride)) {
    throw new Error('Invalid sculptedCarUnderstructureSha override: expected 64 lowercase hex chars')
  }
  let understructure: ResolvedSculptedTierAsset | null = shippedUnderstructure
  if (underUrlOverride) {
    understructure = { urls: [toUrl(underUrlOverride)], sha256: underShaOverride || null }
  } else if (!understructure && !vlodBase && manifest.assets.understructure) {
    understructure = {
      urls: manifest.assets.understructure.urls.map(toUrl),
      sha256: underShaOverride || manifest.assets.understructure.sha256 || null,
    }
  }
  return { near: { urls: nearUrls, sha256: nearSha }, traffic, coarse, vlodBase, understructure }
}

/** First built-in sculpted vehicle manifest: Valor Duelist (all Valor-specific metadata stays strictly here). */
export const VALOR_DUELIST_MANIFEST: SculptedCarManifest = Object.freeze<SculptedCarManifest>({
  id: 'valor_duelist',
  displayName: 'Valor Duelist',
  lengthMm: 4700,
  authoredLengthMeters: 5.018,
  wheelbaseMeters: 2.951,
  paintFallbackRgb: [0.85, 0.68, 0.08],
  cabinFrac: 0.38,
  assets: {
    near: {
      urls: [
        '/workbench/asset/sculpted/valor_duelist/near.glb',
        'sculpted/valor_duelist/near.glb',
      ],
      sha256: null,
    },
    traffic: {
      urls: [
        '/workbench/asset/sculpted/valor_duelist/traffic.glb',
        'sculpted/valor_duelist/traffic.glb',
      ],
      sha256: null,
    },
    understructure: {
      urls: [
        '/workbench/asset/sculpted/valor_duelist/understructure.glb',
        'sculpted/valor_duelist/understructure.glb',
      ],
      sha256: null,
    },
  },
  materials: {
    paintPatterns: [{ pattern: '^VLR\\b.*urethane' }],
    cabinPatterns: [{ pattern: '^VD\\.I\\b' }],
    opticalRoles: [
      { pattern: '^Solar glass', role: 'solar_glass' },
      { pattern: '^Projector lens', role: 'projector_lens' },
      { pattern: '^Ruby.*continuous', role: 'tail_continuous' },
      { pattern: '^Ruby.*moulded', role: 'tail_moulded' },
      { pattern: '^Light pipe', role: 'light_pipe' },
      { pattern: '^Ceramic\\b.*screen border', role: 'ceramic_frit' },
    ],
  },
  rig: {
    doorNodes: {
      fl: 'Door_FL',
      fr: 'Door_FR',
      cabinFl: 'Cabin.Door.L',
      cabinFr: 'Cabin.Door.R',
    },
    wheelPrefix: 'Wheel_',
    rollSuffix: '_Roll',
    rotorSuffix: '_Rotor',
    cabinControls: DEFAULT_SCULPTED_CABIN_CONTROLS,
    dialSweepDeg: 263,
    maxSpeedMph: 200,
    maxRpm: 9000,
    idleRpm: 800,
    steerRatio: 7,
    accelTravelRad: 0.23,
    brakeTravelRad: 0.18,
    strictRig: true,
  },
  door: {
    lengthMeters: 1.405,
    topMeters: 0.958,
    outerMeters: [1.285, 0.012, 0.056],
    innerMeters: [0.74, 0.22, 0.139],
    defaultOpenDegrees: 62,
  },
  cabin: {
    seatOffsetMeters: [0.003, 0.384, -0.398],
    floorYMeters: 0.384,
    ceilHeightCells: 9.25,
    halfWidthCells: 3.32,
    steeringWheel: {
      centerMeters: [0.271, 0.885, -0.398],
      radiusMeters: 0.181,
      tiltSin: 0.3665,
      tiltCos: 0.9304,
      baseAngleRad: 0.185,
      maxTurnRad: 0.62,
      steerRatio: 7,
    },
  },
  display: {
    nodeName: 'Cabin.Display.Driver',
    planeOriginMeters: [0.616, 0.894, -0.396],
    planeNormal: [1, -0.19, 0.028],
    planeOffsetMm: 1.13,
    planeHalfThicknessMm: 0.12,
    halfWidthMm: 26.0,
    centerYMm: 8.2,
    halfHeightMm: 19.0,
    emissiveRgb: [1.26, 1.36, 1.47],
    gearShiftStepMeters: [-0.028 * 0.013, 0, 0.013],
    glyphUv: {
      atlasSize: 64,
      uCell: 4.5,
      inactiveVCell: 0.5,
      activeVCell: 3.5,
    },
    zeroGlyphBounds: {
      maxAbsZ: 0.012,
      minY: -0.009,
      maxY: 0.026,
    },
    gearBarBounds: {
      maxY: -0.04,
      maxAbsZ: 0.026,
      uvAtlasSize: 64,
      frameUCell: 6,
      glyphZOrigin: -0.0195,
      glyphZStep: 0.013,
    },
  },
  lamps: {
    headMeters: [2.373, 0.705, 0.688],
    tailMeters: [-2.412, 0.831, 0.53],
    exhaustTipsMeters: [
      [-2.365, 0.18, -0.66],
      [-2.365, 0.18, 0.66],
    ],
  },
  vlodStreetReady: true,
  plates: {
    rear: { atMeters: [-2.47, 0.5115, 0], leanDegrees: 12, panel: 'rear_bumper', scale: 0.92, holderMm: 55 },
  },
})

const PIOUS_DRIVER: Vec3 = [0.14, 0.535, -0.359]
const PIOUS_COLUMN_TILT = 24 * Math.PI / 180
const PIOUS_STEER_RATIO = 7

/** The origin is on the ground halfway between the axles. Keep the measured dimensions at 1:1. */
export const KENSHO_PIOUS_MANIFEST: SculptedCarManifest = Object.freeze<SculptedCarManifest>({
  id: 'pious',
  vlodStreetReady: true,
  displayName: 'Kensho Pious',
  lengthMm: 4599,
  authoredLengthMeters: 4.599,
  wheelbaseMeters: 2.75,
  paintFallbackRgb: [0.473, 0.493, 0.546],
  cabinFrac: 0.42,
  assets: {
    near: { urls: ['sculpted/pious_hi.glb'], sha256: '6ef01ba76d5250bd86e19ebc1df3d85553ca54634b3dbc242ed083361468d704' },
    traffic: { urls: ['sculpted/pious_traffic.glb'] },
    coarse: [2, 3, 4].map((level) => ({ urls: ['sculpted/pious_L' + level + '.glb'] })),
  },
  materials: {
    paintPatterns: [{ pattern: '^(Argent [|] metallic silver|Silver [|] flange)$' }],
    cabinPatterns: [{ pattern: '^KP cabin ' }],
    opticalRoles: [
      { pattern: '^Glass [|] soft smoke$', role: 'solar_glass' },
      { pattern: '^Frit [|] black ceramic$', role: 'ceramic_frit' },
      { pattern: '^Lens [|] ', role: 'projector_lens' },
      { pattern: '^Red light guide$', role: 'tail_continuous' },
      { pattern: '^Ruby [|] microprism$', role: 'tail_moulded' },
      { pattern: '^(Mirror [|] cool silver|KP cabin • Chromium mirror)$', role: 'mirror' },
    ],
    lampNodes: [
      { pattern: '^F[LR] [|] (running light (guide|lenslets)|eyelid (guide|lenslets)|projector [1-4] [|] plano convex)$', role: 'head' },
      { pattern: '^F[LR] [|] projector [1-4] [|] emitter$', role: 'head', opticalRole: 'projector_lens' },
      { pattern: '^F[LR] [|] (fender marker|marker optic([.]00[1-3])?|swept signal|mirror repeater)$', role: 'marker', emissiveRgb: [1, 0.23, 0.01] },
      { pattern: '^(Tail [|] light guide([.]00[12])?|R[LR] [|] taillight prisms)$', role: 'tail' },
      { pattern: '^Stop [|] light pipe$', role: 'tail', opticalRole: 'tail_continuous', emissiveRgb: [0.59, 0.002, 0.002] },
      { pattern: '^R[LR] [|] reverse optics$', role: 'tail', opticalRole: 'light_pipe' },
    ],
    paneNodes: {
      'Windscreen | laminated': 'windshield',
      'Backlight | laminated': 'backlight',
      'A sail L | side light 0': 'quarter_l', 'A sail R | side light 0': 'quarter_r',
      'C sail L | side light 0': 'quarter_l', 'C sail R | side light 0': 'quarter_r',
      'FL | side light 0': 'door_fl', 'FR | side light 0': 'door_fr',
      'RL | side light 0': 'door_rl', 'RR | side light 0': 'door_rr',
      'RL | side light 1': 'door_rl', 'RR | side light 1': 'door_rr',
    },
  },
  rig: {
    doorNodes: { fl: 'Door_FL', fr: 'Door_FR', rl: 'Door_RL', rr: 'Door_RR', requireInterior: true },
    splitWheel: { rollPrefix: 'Rolling_', rotorPrefix: 'Rotor_', tirePrefix: 'Carcass • ', rotorSurface: 'KP • Radially ground iron' },
    // The cluster is digital. Each pedal's hanger, pad, ribs and support share its upper hinge.
    cabinControls: [
      'Steering', null, null,
      { prefix: 'Pedals | Accelerator • ', pivot: [0.857, 0.56, -0.207], axis: [0, 0, -1] },
      { prefix: 'Pedals | Brake • ', pivot: [0.836, 0.572, -0.332], axis: [0, 0, -1] },
    ],
    // The local X shaft points away from the driver. Positive road steer moves the rim top toward +Z.
    steerRatio: -PIOUS_STEER_RATIO,
    strictRig: true,
  },
  door: {
    lengthMeters: 1.142, topMeters: 0.947,
    outerMeters: [0.944, -0.005, 0.12],
    innerMeters: [0.442, 0.196, 0.163],
    defaultOpenDegrees: 67,
  },
  cabin: {
    seatOffsetMeters: [0.188, 0.294711, -0.364252],
    seatsMeters: [PIOUS_DRIVER, [0.14, 0.535, 0.359], [-0.73, 0.565, -0.384], [-0.73, 0.565, 0.384], [-0.73, 0.565, 0]],
    eyeMeters: [0.065, 1.11, -0.359],
    floorYMeters: 0.252, ceilHeightCells: 10.48, halfWidthCells: 3.0,
    steeringWheel: {
      centerMeters: [0.505, 0.791, -0.359],
      gripOffsetMeters: -0.023388615, radiusMeters: 0.165898645,
      tiltSin: Math.sin(PIOUS_COLUMN_TILT), tiltCos: Math.cos(PIOUS_COLUMN_TILT),
      baseAngleRad: 0.16, maxTurnRad: 0.62, steerRatio: PIOUS_STEER_RATIO,
    },
  },
  lamps: { headMeters: [2.195, 0.669, 0.614], tailMeters: [-2.061, 0.927, 0.666], exhaustTipsMeters: [] },
  plates: {
    rear: { atMeters: [-2.22, 0.3815, 0], leanDegrees: 7.3, scale: 0.92, holderMm: 35 },
  },
})

const registry = new Map<string, SculptedCarManifest>()

/** Registers (or replaces) a validated sculpted car manifest in the runtime registry. */
export function registerSculptedCar(manifest: SculptedCarManifest): SculptedCarManifest {
  assertValidSculptedCarManifest(manifest)
  registry.set(manifest.id, manifest)
  return manifest
}

/** Returns the registered manifest for `id`, or `null` if unregistered. */
export function getSculptedCarManifest(id: string): SculptedCarManifest | null {
  return registry.get(id) ?? null
}

/**
 * Builds a vehicle-agnostic fallback manifest for any shipped or podium-loaded 5-tier sculpted
 * vehicle that relies on embedded glTF `extras` rather than a static manifest registration.
 */
export function defaultSculptedCarManifest(id: string, fit = 1): SculptedCarManifest {
  const safeFit = Number.isFinite(fit) && fit > 0 ? fit : 1
  const authoredLengthMeters = 4.7
  const lengthMm = Math.max(1000, Math.round(authoredLengthMeters * 1000 * safeFit))
  return Object.freeze<SculptedCarManifest>({
    id,
    displayName: id,
    lengthMm,
    authoredLengthMeters,
    wheelbaseMeters: 2.8,
    paintFallbackRgb: [0.65, 0.68, 0.72],
    cabinFrac: 0.36,
    assets: {
      near: {
        urls: [`/workbench/asset/sculpted/${id}_hi.glb`],
        sha256: null,
      },
    },
    materials: {},
    rig: {
      doorNodes: { fl: 'Door_FL', fr: 'Door_FR' },
      wheelPrefix: 'Wheel_',
      rollSuffix: '_Roll',
      rotorSuffix: '_Rotor',
      cabinControls: DEFAULT_SCULPTED_CABIN_CONTROLS,
      strictRig: false,
    },
    door: {
      lengthMeters: 1.35,
      topMeters: 0.96,
      outerMeters: [1.25, 0.01, 0.05],
      innerMeters: [0.7, 0.22, 0.14],
      defaultOpenDegrees: 62,
    },
    cabin: {
      seatOffsetMeters: [0, 0.38, -0.38],
      floorYMeters: 0.38,
      ceilHeightCells: 9.2,
      halfWidthCells: 3.3,
    },
    lamps: {
      headMeters: [2.25, 0.7, 0.65],
      tailMeters: [-2.25, 0.8, 0.55],
      exhaustTipsMeters: [],
    },
  })
}

/** Returns true when `id` has a registered sculpted car manifest. */
export function hasSculptedCarManifest(id: string): boolean {
  return registry.has(id)
}

/** Lists all registered sculpted car manifests in registration order. */
export function listSculptedCarManifests(): SculptedCarManifest[] {
  return Array.from(registry.values())
}

registerSculptedCar(VALOR_DUELIST_MANIFEST)

// The release supplies all five GLBs for desktop and the packed L1–L4 for phones.
export const MARCONI_POLYGON_MANIFEST: SculptedCarManifest = registerSculptedCar({
  id: 'polygon',
  vlodStreetReady: true,
  displayName: 'Marconi Polygon',
  lengthMm: 5600,
  authoredLengthMeters: 5.6,
  wheelbaseMeters: 3.532483,
  paintFallbackRgb: [0.48, 0.49, 0.50],
  cabinFrac: 0.5,
  assets: {
    near: {
      urls: ['sculpted/polygon_hi.glb?v=59c3f814dbf5'],
      sha256: '59c3f814dbf535165edb016ee79241684895964e38259e0c905964cc9ef150f4',
    },
  },
  materials: {
    paintPatterns: [{ pattern: '^Inox' }],
    lampNodes: [
      { pattern: '^(Signature • diffuser|[LR][.]Headlamp • (tile [1-6]|diode array|flute band))$', role: 'head' },
      { pattern: '^Stop • (core|lightpipe)$', role: 'tail' },
    ],
    cabinPatterns: [{ pattern: '^Cabin' }],
    opticalRoles: [
      { pattern: '^(Solar|Laminated)', role: 'solar_glass' },
      { pattern: '^Optics', role: 'projector_lens' },
      { pattern: '^Optic • oxblood', role: 'tail_continuous' },
      { pattern: '^Polycarbonate • ruby', role: 'tail_moulded' },
      { pattern: '^Light guide', role: 'light_pipe' },
      { pattern: '^Mirror • silvered', role: 'mirror' },
      { pattern: '^Ceramic • edge', role: 'ceramic_frit' },
    ],
  },
  rig: {
    doorNodes: { fl: 'Door_FL', fr: 'Door_FR', rl: 'Door_RL', rr: 'Door_RR' },
    // The centre display replaces the two mechanical dial needles.
    cabinControls: ['Cabin.Steering', null, null, 'Cabin.Pedal.Accelerator', 'Cabin.Pedal.Brake'],
    strictRig: true,
  },
  door: {
    lengthMeters: 1.058, topMeters: 1.73, defaultOpenDegrees: 65,
    outerMeters: [1.058, 0.012, 0.056], innerMeters: [0.74, 0.22, 0.139],
  },
  cabin: {
    seatOffsetMeters: [0.443, 0.53475, -0.425863], floorYMeters: 0.46,
    ceilHeightCells: 12.4, halfWidthCells: 3.32,
    steeringWheel: {
      centerMeters: [0.813, 1.121, -0.42], radiusMeters: 0.167,
      tiltSin: 0.40673664, tiltCos: 0.91354543, baseAngleRad: 0, maxTurnRad: 0.62, steerRatio: 7,
    },
  },
  lamps: { headMeters: [2.713, 0.942, 0.516], tailMeters: [-2.772, 1.18, 0.288], exhaustTipsMeters: [] },
  plates: {
    rear: { atMeters: [-2.737, 0.588, 0], holderMm: 68 },
  },
})
registerSculptedCar(KENSHO_PIOUS_MANIFEST)

export const CALIBER_HAWK_MANIFEST: SculptedCarManifest = registerSculptedCar({
  id: 'caliber_hawk',
  displayName: 'Caliber Hawk',
  lengthMm: 4900,
  authoredLengthMeters: 4.9,
  wheelbaseMeters: 2.782,
  paintFallbackRgb: [0.47, 0.49, 0.52],
  cabinFrac: 0.38,
  assets: {
    near: {
      urls: [
        '/workbench/asset/sculpted/caliber_hawk_hi.glb',
        'sculpted/caliber_hawk_hi.glb',
      ],
      sha256: null,
    },
  },
  materials: {
    paintPatterns: [{ pattern: '^Exterior · Argent [|] (clearcoat|returns)$' }],
    cabinPatterns: [{ pattern: '^Interior [|]' }],
    opticalRoles: [
      { pattern: '^Exterior · Solar [|]', role: 'solar_glass' },
      { pattern: '^Exterior · Optics [|]', role: 'projector_lens' },
      { pattern: '^Exterior · Ruby [|] (pipe|deep / brake)$', role: 'tail_continuous' },
      { pattern: '^Exterior · (Ruby [|] (lens|deep / marker)|Amber [|] prism)', role: 'tail_moulded' },
      { pattern: '^Exterior · Diode [|]', role: 'light_pipe' },
      { pattern: '^(Exterior · Mirror silver|Interior [|] Rear view silver)$', role: 'mirror' },
      { pattern: '^Exterior · Ceramic frit$', role: 'ceramic_frit' },
    ],
  },
  rig: {
    doorNodes: { fl: 'Door_FL', fr: 'Door_FR' },
    wheelPrefix: 'Wheel_',
    rollSuffix: '_Roll',
    rotorSuffix: '_Rotor',
    cabinControls: DEFAULT_SCULPTED_CABIN_CONTROLS,
    dialSweepDeg: 263,
    maxSpeedMph: 199,
    maxRpm: 8000,
    idleRpm: 0,
    steerRatio: 7,
    accelTravelRad: 0.23,
    brakeTravelRad: 0.18,
    strictRig: true,
  },
  door: {
    lengthMeters: 1.542,
    topMeters: 1.009,
    outerMeters: [1.291, 0.033, 0.119],
    innerMeters: [0.698, 0.264, 0.354],
    defaultOpenDegrees: 65,
  },
  cabin: {
    seatOffsetMeters: [-0.115, 0.243, -0.39],
    eyeMeters: [-0.325, 1.105, -0.39],
    floorYMeters: 0.243,
    ceilHeightCells: 10.73,
    halfWidthCells: 3.32,
    steeringWheel: {
      centerMeters: [0.145, 0.785, -0.39],
      radiusMeters: 0.1635,
      tiltSin: 0.39073113,
      tiltCos: 0.92050486,
      baseAngleRad: 0.51,
      maxTurnRad: 0.62,
      steerRatio: 7,
    },
  },
  lamps: {
    headMeters: [2.31, 0.7, 0.69],
    tailMeters: [-2.34, 0.835, 0.61],
    exhaustTipsMeters: [
      [-2.37, 0.198, -0.502],
      [-2.33, 0.198, -0.623],
      [-2.37, 0.198, 0.502],
      [-2.33, 0.198, 0.623],
    ],
  },
  vlodStreetReady: true,
  plates: {
    // The sculpt has a blank plate with raised bolts here, 347 x 173 mm; the holder covers it.
    rear: { atMeters: [-2.3378, 0.508, 0], panel: 'rear_bumper', holderMm: 14, holderMarginMm: [23, 12] },
  },
})

export const CALIBER_HAWK_PATROL_MANIFEST: SculptedCarManifest = registerSculptedCar({
  ...CALIBER_HAWK_MANIFEST,
  id: 'caliber_hawk_patrol',
  displayName: 'Caliber Hawk Patrol',
  paintFallbackRgb: [0.006512, 0.008023, 0.009721],
  assets: {
    near: {
      urls: [
        '/workbench/asset/sculpted/caliber_hawk_patrol_hi.glb',
        'sculpted/caliber_hawk_patrol_hi.glb',
      ],
      sha256: 'ff31ed53d4df29dfb598bf449fb1334b6a493f941c294cc32cd4bae444e058a9',
    },
  },
  materials: {
    ...CALIBER_HAWK_MANIFEST.materials,
    paintPatterns: [],
    lampNodes: [
      { pattern: '^Patrol[.]Signal[.]Red[.]', role: 'strobe_red', emissiveRgb: [2.1, 0.013, 0.009] },
      { pattern: '^Patrol[.]Signal[.]Blue[.]', role: 'strobe_blue', emissiveRgb: [0.016, 0.12, 2.35] },
    ],
  },
  plates: {
    kind: 'exempt',
    // This sculpt keeps the blank on its body, so the plate stays there with it when the bumper goes.
    rear: { ...CALIBER_HAWK_MANIFEST.plates!.rear, panel: 'body' },
  },
})

export const MARCONI_3_MANIFEST: SculptedCarManifest = registerSculptedCar({
  id: 'saloon',
  displayName: 'Marconi 3',
  lengthMm: 4600,
  authoredLengthMeters: 4.6,
  wheelbaseMeters: 2.84975,
  paintFallbackRgb: [0.55, 0.06, 0.09],
  cabinFrac: 0.42,
  assets: {
    near: {
      urls: [
        '/workbench/asset/sculpted/saloon_hi.glb',
        'sculpted/saloon_hi.glb',
      ],
      sha256: null,
    },
  },
  materials: {
    paintPatterns: [{ pattern: '^Exterior[.](Paint|Edge)$' }],
    cabinPatterns: [{ pattern: '^Interior[.]' }],
    opticalRoles: [
      { pattern: '^Exterior[.](SideGlass|Laminate|Solar)$', role: 'solar_glass' },
      { pattern: '^Exterior[.](HeadLens|Lens)$', role: 'projector_lens' },
      { pattern: '^Exterior[.]Tail$', role: 'tail_continuous' },
      { pattern: '^Exterior[.](TailLens|Reflector)$', role: 'tail_moulded' },
      { pattern: '^Exterior[.](DRL|Lightguide|Guide|Reversing|RearHighlight)$', role: 'light_pipe' },
      { pattern: '^(Exterior[.]MirrorChrome|Interior[.]SilveredMirror)$', role: 'mirror' },
      { pattern: '^Exterior[.]Frit$', role: 'ceramic_frit' },
    ],
  },
  rig: {
    doorNodes: {
      fl: 'Door_FL',
      fr: 'Door_FR',
      rl: 'Door_RL',
      rr: 'Door_RR',
      cabinFl: 'Cabin.Door.FL',
      cabinFr: 'Cabin.Door.FR',
    },
    wheelPrefix: 'Wheel_',
    rollSuffix: '_Roll',
    cabinControls: [
      'Cabin.Steering',
      null,
      null,
      'Cabin.Pedal.Accelerator',
      'Cabin.Pedal.Brake',
    ],
    steerRatio: 7,
    accelTravelRad: 0.23,
    brakeTravelRad: 0.18,
    strictRig: false,
  },
  door: {
    lengthMeters: 1.17,
    topMeters: 0.96,
    outerMeters: [0.977, 0, 0.095],
    innerMeters: [0.589, 0.272, 0.248],
    defaultOpenDegrees: 67,
  },
  cabin: {
    // Animation origin for the seated driver. The cushion hip point is at [0, 0.51, -0.39].
    seatOffsetMeters: [0.09, 0.29, -0.39],
    eyeMeters: [-0.16, 1.157, -0.39],
    floorYMeters: 0.307,
    ceilHeightCells: 11.33,
    halfWidthCells: 3.32,
    steeringWheel: {
      centerMeters: [0.37, 0.86, -0.39],
      radiusMeters: 0.166,
      tiltSin: 0.39073113,
      tiltCos: 0.92050485,
      baseAngleRad: 0.3,
      maxTurnRad: 0.62,
      steerRatio: 7,
    },
  },
  lamps: {
    headMeters: [2.05, 0.758, 0.72],
    tailMeters: [-2.225, 0.893, 0.58],
    exhaustTipsMeters: [],
  },
  vlodStreetReady: true,
  plates: {
    rear: { atMeters: [-2.242, 0.74, 0], leanDegrees: -7.1, panel: 'tailgate' },
  },
})

export const HOSHI_WRT_MANIFEST: SculptedCarManifest = registerSculptedCar({
  id: 'hoshi_wrt',
  displayName: 'Hoshi WRT',
  lengthMm: 4595,
  authoredLengthMeters: 4.595,
  wheelbaseMeters: 2.65,
  paintFallbackRgb: [0.032, 0.071, 0.303],
  cabinFrac: 0.36,
  assets: {
    near: {
      urls: [
        '/workbench/asset/sculpted/hoshi_wrt_hi.glb',
        'sculpted/hoshi_wrt_hi.glb',
      ],
      sha256: null,
    },
  },
  materials: {
    paintPatterns: [{ pattern: '^01 [|] Pearl' }],
  },
  rig: {
    doorNodes: {
      fl: 'Door_FL',
      fr: 'Door_FR',
      rl: 'Door_RL',
      rr: 'Door_RR',
    },
    wheelPrefix: 'Wheel_',
    rollSuffix: '_Roll',
    rotorSuffix: '_Rotor',
    cabinControls: DEFAULT_SCULPTED_CABIN_CONTROLS,
    dialSweepDeg: 273,
    maxSpeedMph: 149.13,
    maxRpm: 9000,
    idleRpm: 800,
    steerRatio: 7,
    accelTravelRad: 0.18,
    brakeTravelRad: 0.14,
    strictRig: true,
  },
  door: {
    lengthMeters: 1.118,
    topMeters: 0.998,
    outerMeters: [1.005, 0.016, 0.026],
    innerMeters: [0.639, 0.04, 0.189],
    defaultOpenDegrees: 62,
  },
  cabin: {
    seatOffsetMeters: [0.065, 0.258, -0.378],
    seatsMeters: [
      [0.055, 0.49, -0.378],
      [0.055, 0.49, 0.378],
      [-0.906, 0.551, -0.376],
      [-0.906, 0.551, 0.376],
      [-0.906, 0.551, 0],
    ],
    eyeMeters: [-0.015, 1.15, -0.378],
    floorYMeters: 0.254,
    ceilHeightCells: 11.05,
    halfWidthCells: 3.22,
    steeringWheel: {
      centerMeters: [0.4225, 0.826, -0.378],
      radiusMeters: 0.173,
      tiltSin: 0.3445304742031446,
      tiltCos: 0.9387751340685139,
      baseAngleRad: 0.18,
      gripOffsetMeters: 0,
      maxTurnRad: 0.62,
      steerRatio: 7,
    },
  },
  lamps: {
    headMeters: [2.102, 0.71, 0.66],
    tailMeters: [-2.107, 0.894, 0.667],
    exhaustTipsMeters: [
      [-2.25, 0.268, -0.5145],
      [-2.224, 0.268, -0.6113],
      [-2.25, 0.268, 0.5145],
      [-2.224, 0.268, 0.6113],
    ],
  },
  vlodStreetReady: true,
  plates: {
    rear: { atMeters: [-2.1283, 0.803, 0], leanDegrees: -2.9, panel: 'tailgate' },
  },
})

export const JAGER_T_POSE_MANIFEST: SculptedCarManifest = registerSculptedCar({
  id: 'jager_t_pose',
  displayName: 'Jäger T-Pose',
  lengthMm: 4682,
  authoredLengthMeters: 4.682,
  wheelbaseMeters: 2.99,
  paintFallbackRgb: [0.54, 0.563, 0.6],
  cabinFrac: 0.46,
  assets: {
    near: {
      urls: [
        '/workbench/asset/sculpted/jager_t_pose_hi.glb',
        'sculpted/jager_t_pose_hi.glb',
      ],
      sha256: null,
    },
  },
  materials: {
    paintPatterns: [{ pattern: '^Lunar silver' }],
  },
  rig: {
    doorNodes: {
      fl: 'Door_FL',
      fr: 'Door_FR',
      rl: 'Door_RL',
      rr: 'Door_RR',
    },
    wheelPrefix: 'Wheel_',
    rollSuffix: '_Roll',
    rotorSuffix: '_Rotor',
    cabinControls: [
      'Cabin.Steering',
      null,
      null,
      'Cabin.Pedal.Accelerator',
      'Cabin.Pedal.Brake',
    ],
    dialSweepDeg: 273,
    maxSpeedMph: 149.13,
    maxRpm: 9000,
    idleRpm: 800,
    steerRatio: 10.83,
    accelTravelRad: 0.23,
    brakeTravelRad: 0.18,
    strictRig: true,
  },
  door: {
    lengthMeters: 1.06,
    topMeters: 1.48,
    outerMeters: [0.963, 0.04, 0.034],
    innerMeters: [0.71, 0.035, 0.177],
    defaultOpenDegrees: 65,
  },
  cabin: {
    seatOffsetMeters: [-0.103, 0.331, -0.35],
    seatsMeters: [
      [-0.18, 0.565, -0.385],
      [-0.18, 0.565, 0.385],
      [-1.05, 0.595, -0.385],
      [-1.05, 0.595, 0.385],
      [-1.05, 0.605, 0],
    ],
    eyeMeters: [-0.279, 1.238, -0.385],
    floorYMeters: 0.295,
    ceilHeightCells: 11.2,
    halfWidthCells: 3.5,
    steeringWheel: {
      centerMeters: [0.22, 0.895, -0.385],
      radiusMeters: 0.165,
      tiltSin: 0.37460657954216003,
      tiltCos: 0.9271838665008545,
      baseAngleRad: -0.35,
      gripOffsetMeters: 0.092,
      maxTurnRad: 0.58,
      steerRatio: 10.83,
    },
  },
  lamps: {
    headMeters: [2.218, 0.755, 0.67],
    tailMeters: [-2.236, 0.951, 0.682],
    exhaustTipsMeters: [],
  },
  vlodStreetReady: true,
  plates: {
    rear: { atMeters: [-2.2881, 0.55, 0], leanDegrees: 7.4, panel: 'rear_bumper', holderMm: 22 },
  },
})

export const PAYMO_MANIFEST: SculptedCarManifest = registerSculptedCar({
  ...JAGER_T_POSE_MANIFEST,
  id: 'paymo',
  displayName: 'Paymo',
  paintFallbackRgb: [0.801, 0.812, 0.821],
  resprayMaterials: ['Paymo • pearl white', 'Paymo • white returns'],
  assets: {
    near: {
      urls: ['/workbench/asset/sculpted/paymo_hi.glb', 'sculpted/paymo_hi.glb'],
      sha256: '4c41ef68a6523a51e919b00b75300b82462d8ee99b5f29d3c8cc410754c3365d',
    },
  },
  materials: { paintPatterns: [] },
  plates: {
    rear: { atMeters: [-2.3472, 0.55, 0], leanDegrees: 0.2, panel: 'rear_bumper' },
  },
})

export const RICHTER_K3_MANIFEST: SculptedCarManifest = registerSculptedCar({
  id: 'suv',
  displayName: 'Richter K3',
  lengthMm: 4708,
  authoredLengthMeters: 4.708,
  wheelbaseMeters: 2.864,
  paintFallbackRgb: [0.79, 0.784, 0.778],
  cabinFrac: 0.46,
  assets: {
    near: {
      urls: [
        '/workbench/asset/sculpted/suv_hi.glb',
        'sculpted/suv_hi.glb',
      ],
      sha256: null,
    },
  },
  materials: {
    paintPatterns: [{ pattern: '^K3  Glacier pearl' }],
    cabinPatterns: [{ pattern: '^Cabin' }],
    opticalRoles: [
      { pattern: '^K3  (Solar glass|Laminated glass|Privacy glass|Panoramic roof glass)', role: 'solar_glass' },
      { pattern: '^K3  (Optics • sealed lens|Projector glass)', role: 'projector_lens' },
      { pattern: '^K3  Ruby light guide', role: 'tail_continuous' },
      { pattern: '^K3  (Ruby facets|Tinted rear optics)', role: 'tail_moulded' },
      { pattern: '^K3  Optical polycarbonate', role: 'light_pipe' },
      { pattern: '^(K3  Mirror silver|Cabin • Electrochromic silver)', role: 'mirror' },
      { pattern: '^K3  Black ceramic frit', role: 'ceramic_frit' },
    ],
    lampNodes: [
      { pattern: '^Light_head_', role: 'head', emissiveRgb: [3.2, 3.7, 4] },
      { pattern: '^Light_tail_High stop', role: 'tail', opticalRole: 'tail_continuous', emissiveRgb: [0.48, 0.003, 0.002] },
      { pattern: '^Light_tail_', role: 'tail', emissiveRgb: [1.05, 0.008, 0.004] },
      { pattern: '^Light_marker_', role: 'marker', emissiveRgb: [1, 0.21, 0.008] },
    ],
  },
  rig: {
    doorNodes: {
      fl: 'Door_FL',
      fr: 'Door_FR',
      rl: 'Door_RL',
      rr: 'Door_RR',
    },
    wheelPrefix: 'Wheel_',
    rollSuffix: '_Roll',
    rotorSuffix: '_Rotor',
    cabinControls: [
      'Cabin.Steering',
      null,
      null,
      'Cabin.Pedal.Accelerator',
      'Cabin.Pedal.Brake',
    ],
    dialSweepDeg: 273,
    maxSpeedMph: 142,
    maxRpm: 7100,
    idleRpm: 800,
    steerRatio: 13.4,
    accelTravelRad: 0.19,
    brakeTravelRad: 0.18,
    strictRig: true,
  },
  door: {
    lengthMeters: 1.125,
    topMeters: 1.56,
    outerMeters: [0.96, 0.295, 0.004],
    innerMeters: [0.76, 0.202, 0.224],
    defaultOpenDegrees: 65,
  },
  cabin: {
    seatOffsetMeters: [-0.054, 0.371, -0.354],
    seatsMeters: [
      [-0.074, 0.592, -0.371],
      [-0.074, 0.592, 0.371],
      [-1.072, 0.631, -0.371],
      [-1.072, 0.631, 0.371],
      [-1.072, 0.65, 0],
    ],
    eyeMeters: [-0.064, 1.295, -0.371],
    floorYMeters: 0.338,
    ceilHeightCells: 11.2,
    halfWidthCells: 3.5,
    steeringWheel: {
      centerMeters: [0.229, 0.956, -0.371],
      radiusMeters: 0.168,
      tiltSin: 0.32700752125948446,
      tiltCos: 0.9450217357498862,
      baseAngleRad: -0.35,
      gripOffsetMeters: 0.092,
      maxTurnRad: 0.54,
      steerRatio: 13.4,
    },
  },
  lamps: {
    headMeters: [2.102, 0.85, 0.687],
    tailMeters: [-2.357, 1.031, 0.659],
    exhaustTipsMeters: [
      [-2.409, 0.41, -0.57],
      [-2.409, 0.41, 0.57],
    ],
  },
  vlodStreetReady: true,
  plates: {
    rear: { atMeters: [-2.3325, 0.962, 0], leanDegrees: 7.2, panel: 'tailgate' },
  },
})

export const SCOOTER_MANIFEST: SculptedCarManifest = registerSculptedCar({
  id: 'scooter',
  displayName: 'Delivery Scooter',
  lengthMm: 1259,
  authoredLengthMeters: 1.259,
  wheelbaseMeters: 0.97,
  paintFallbackRgb: [0.630757, 0.002732, 0.014444],
  cabinFrac: 0.45,
  assets: {
    near: { urls: ['/workbench/asset/sculpted/scooter_hi.glb', 'sculpted/scooter_hi.glb'], sha256: null },
  },
  materials: {
    paintPatterns: [{ pattern: '^Vermilion • (candy clearcoat|shadow line)$' }],
    lampNodes: [
      { pattern: '^Light_head_', role: 'head', emissiveRgb: [3.6, 3.9, 4.3] },
      { pattern: '^Light_tail_', role: 'tail', emissiveRgb: [3, 0.012, 0.003] },
      { pattern: '^Light_marker_', role: 'marker', emissiveRgb: [0.8, 0.18, 0.005] },
    ],
  },
  rig: {
    wheelPrefix: 'Wheel_', rollSuffix: '_Roll', rotorSuffix: '_Rotor',
    cabinControls: ['Handlebar.Steering', null, null, null, null],
    strictRig: false, steerRatio: 1,
  },
  door: {
    lengthMeters: 0.59, topMeters: 0.183, outerMeters: [0, 0.183, 0.091],
    innerMeters: [0, 0.183, 0.077], defaultOpenDegrees: 0,
  },
  cabin: {
    seatOffsetMeters: [-0.095, 0.18295, 0], seatsMeters: [[-0.095, 0.18295, 0]],
    eyeMeters: [-0.035, 1.72, 0], floorYMeters: 0.18295, ceilHeightCells: 19, halfWidthCells: 2.82,
  },
  lamps: { headMeters: [0.331, 1.13, 0], tailMeters: [-0.615, 0.278, 0], exhaustTipsMeters: [] },
  vlodStreetReady: true,
})

export const STEINER_MANIFEST: SculptedCarManifest = registerSculptedCar({
  id: 'steiner',
  displayName: 'Steiner 990 Turbo',
  lengthMm: 4535,
  authoredLengthMeters: 4.535,
  wheelbaseMeters: 2.45,
  paintFallbackRgb: [0.723, 0.735, 0.772],
  cabinFrac: 0.46,
  materials: {
    paintPatterns: [{ pattern: '^990 · (Polar silver|Folded edge) [|]' }],
    cabinPatterns: [{ pattern: '^990 · Cabin [|]' }],
    opticalRoles: [
      { pattern: '^990 · Solar [|]', role: 'solar_glass' },
      { pattern: '^990 · Clear optical cover', role: 'projector_lens' },
      { pattern: '^990 · Carmine [|] light guide', role: 'tail_continuous' },
      { pattern: '^990 · (Carmine [|] facets|Garnet)', role: 'tail_moulded' },
      { pattern: '^990 · Opal', role: 'light_pipe' },
      { pattern: '^990 · (Aspheric|Cabin [|] Electrochromic mirror)', role: 'mirror' },
      { pattern: '^990 · Black ceramic frit', role: 'ceramic_frit' }
    ],
    lampNodes: [
      { pattern: '^Light_head_', role: 'head', emissiveRgb: [3.2, 3.7, 4] },
      { pattern: '^Light_tail_', role: 'tail', emissiveRgb: [2.8, 0.012, 0.004] },
      { pattern: '^Light_marker_', role: 'marker', emissiveRgb: [1, 0.21, 0.008] }
    ],
    paneNodes: {}
  },
  rig: {
    doorNodes: { fl: 'Door_FL', fr: 'Door_FR' },
    wheelPrefix: 'Wheel_',
    rollSuffix: '_Roll',
    rotorSuffix: '_Rotor',
    cabinControls: ['Cabin.Steering', 'Cabin.Tach', 'Cabin.Speed', 'Cabin.Pedal.Accelerator', 'Cabin.Pedal.Brake'],
    strictRig: true,
    dialSweepDeg: 250,
    maxRpm: 7500,
    idleRpm: 800,
    maxSpeedMph: 205,
    steerRatio: 13.4,
    accelTravelRad: 0.19,
    brakeTravelRad: 0.18
  },
  door: {
    lengthMeters: 1.292,
    topMeters: 1.225,
    outerMeters: [1.14, 0.23, 0.004],
    innerMeters: [0.827, 0.1, 0.213],
    defaultOpenDegrees: 65
  },
  cabin: {
    seatOffsetMeters: [-0.118, 0.186, -0.353],
    seatsMeters: [
      [-0.181, 0.408, -0.365],
      [-0.181, 0.408, 0.365],
      [-0.974, 0.465, -0.304],
      [-0.974, 0.465, 0.304]
    ],
    eyeMeters: [-0.16, 1.041, -0.362],
    floorYMeters: 0.19,
    ceilHeightCells: 10.54,
    halfWidthCells: 3.5,
    steeringWheel: {
      centerMeters: [0.221, 0.755, -0.362],
      radiusMeters: 0.163,
      tiltSin: 0.30044657339486125,
      tiltCos: 0.9537986456979722,
      baseAngleRad: 0,
      gripOffsetMeters: 0,
      maxTurnRad: 0.62,
      steerRatio: 13.4
    }
  },
  lamps: {
    headMeters: [1.814, 0.746, 0.686],
    tailMeters: [-2.042, 0.762, 0.671],
    exhaustTipsMeters: [[-2.21, 0.224, -0.431], [-2.21, 0.224, 0.431]]
  },
  vlodStreetReady: true,
  assets: {
    near: {
      urls: ['sculpted/steiner_hi.glb?v=b46e6447d240'],
      sha256: 'b46e6447d24009f702c84d5abb347fce6afc88f053398e160aa0b418af8de486'
    },
    traffic: {
      urls: ['sculpted/steiner_traffic.glb?v=c2ef908c677b'],
      sha256: 'c2ef908c677be84af2f604299f6d1db5a6e615f75c67847acba147df66d02e45'
    },
    coarse: [
      {
        urls: ['sculpted/steiner_L2.glb?v=7c85acc07c24'],
        sha256: '7c85acc07c243d02c4baca3e0fe4fd15ae8a68a7c5729df35d84ee330afcf0a2'
      },
      {
        urls: ['sculpted/steiner_L3.glb?v=a3a359f82572'],
        sha256: 'a3a359f82572c8d19fdb1f0f1296d74af69e41f93cf62bc24032bcfc57d2bf88'
      },
      {
        urls: ['sculpted/steiner_L4.glb?v=5d9e3256c6bc'],
        sha256: '5d9e3256c6bcd04fc9e8bc9c9bb9e830c87c9ed1222b4f56af34d72862c06be4'
      }
    ]
  },
  plates: {
    rear: { atMeters: [-2.2287, 0.5, 0], leanDegrees: 2.7, panel: 'rear_bumper' },
  },
})

export const CABLE_CAR_MANIFEST: SculptedCarManifest = registerSculptedCar({
  id: 'cable-car',
  displayName: 'Cable Car',
  lengthMm: 8382,
  authoredLengthMeters: 8.382,
  wheelbaseMeters: 3.898,
  paintFallbackRgb: [0.19, 0.018, 0.021],
  cabinFrac: 0.67,
  vlodStreetReady: true,
  materials: {
    paintPatterns: [],
    lampNodes: [
      { pattern: '^Light_head$', role: 'head', emissiveRgb: [4, 3.12, 1.86] },
      { pattern: '^Light_tail$', role: 'tail', emissiveRgb: [3.7, 0.015, 0.004] },
      { pattern: '^Light_marker$', role: 'marker', emissiveRgb: [4.3, 2.67, 0.94] }
    ]
  },
  rig: {
    wheelPrefix: 'Wheel_', rollSuffix: '_Roll',
    cabinControls: [null, null, null, null, null], strictRig: false,
  },
  door: {
    lengthMeters: 0.795, topMeters: 2.6, defaultOpenDegrees: 0,
    outerMeters: [1.972, 0.684, 1.104], innerMeters: [1.972, 0.684, 0.677],
  },
  cabin: {
    seatOffsetMeters: [2.02, 1.102, -0.441],
    seatsMeters: [
      [2.02, 1.36, -0.441],
      [3.25, 1.18, -0.483],
      [3.25, 1.18, 0.483],
      [1.13, 1.18, -0.483],
      [1.13, 1.18, 0.483],
      [-0.34, 1.18, -0.64],
      [-0.34, 1.18, 0.64],
      [-1.28, 1.18, -0.64],
      [-1.28, 1.18, 0.64],
      [-2.23, 1.18, -0.64],
      [-2.23, 1.18, 0.64]
    ],
    eyeMeters: [2.02, 2.246, -0.441],
    floorYMeters: 0.684,
    ceilHeightCells: 19.45,
    halfWidthCells: 4.12
  },
  lamps: { headMeters: [4.173, 1.104, 0], tailMeters: [-4.073, 1.46, 0.939], exhaustTipsMeters: [] },
  assets: {
    near: { urls: ['sculpted/cable-car_hi.glb?v=168873e5eeed'], sha256: '168873e5eeedc1e001a3f9561de3f89071693c280e6948d1464cba73025e72f9' },
    traffic: { urls: ['sculpted/cable-car_traffic.glb?v=70bc7709303e'], sha256: '70bc7709303efa334c44ae14c78720c37d78c23c464900dcbee87ba087ae4e5a' },
    coarse: [
      { urls: ['sculpted/cable-car_L2.glb?v=61d86717ee72'], sha256: '61d86717ee723153dcf337425227b0effb2ec87455d37908505a6e921201328b' },
      { urls: ['sculpted/cable-car_L3.glb?v=64622d3b0c24'], sha256: '64622d3b0c2489b605195d7fd8c357cc9c3f817517b3a74352e5a5c3ffcd09f3' },
      { urls: ['sculpted/cable-car_L4.glb?v=8778e41ac212'], sha256: '8778e41ac212cf89ac4bf6d93204371552b9508a55d0bef97346a0e1351edf84' }
    ]
  }
})

export const BUS_MANIFEST: SculptedCarManifest = registerSculptedCar({
  id: 'bus',
  displayName: 'City Bus',
  lengthMm: 12192,
  authoredLengthMeters: 12.192,
  wheelbaseMeters: 7.214,
  paintFallbackRgb: [0.79, 0.807, 0.855],
  cabinFrac: 0.64,
  materials: {
    paintPatterns: [],
    cabinPatterns: [{ pattern: '^Cabin' }],
    lampNodes: [
      { pattern: '^Light_head_', role: 'head', emissiveRgb: [3.5, 3.8, 4] },
      { pattern: '^Light_tail_', role: 'tail', emissiveRgb: [2.6, 0.014, 0.004] },
      { pattern: '^Light_marker_', role: 'marker', emissiveRgb: [1.55, 0.38, 0.006] },
      { pattern: '^Light_red_', role: 'marker', emissiveRgb: [1.35, 0.008, 0.003] },
      { pattern: '^Light_route_', role: 'marker', emissiveRgb: [3.4, 1.15, 0.013] },
      { pattern: '^Light_warm_', role: 'marker', emissiveRgb: [1.8, 1.46, 1.06] },
    ],
  },
  rig: {
    wheelPrefix: 'Wheel_', rollSuffix: '_Roll', rotorSuffix: '_Rotor',
    cabinControls: ['Cabin.Steering', null, null, null, null], strictRig: false, steerRatio: 18,
  },
  door: {
    lengthMeters: 1.2, topMeters: 2.49, defaultOpenDegrees: 0,
    outerMeters: [5.05, 0.325, 1.276], innerMeters: [5.05, 0.373, 1.13],
  },
  cabin: {
    seatOffsetMeters: [4.857, 0.942, -0.72],
    seatsMeters: [
      [4.778, 1.179, -0.72], [-5.397, 1.352, 0.902], [-5.397, 1.352, 0.451], [-5.397, 1.352, 0],
      [-5.397, 1.352, -0.451], [-5.397, 1.352, -0.902], [-3.21, 1.25, 0.494], [-3.21, 1.25, 0.941],
      [-3.939, 1.25, 0.494], [-3.939, 1.25, 0.941], [-4.672, 1.25, 0.494], [-4.672, 1.25, 0.941],
      [2.832, 0.864, 0.877], [2.36, 0.864, 0.877], [1.888, 0.864, 0.877], [1.416, 0.864, 0.877],
      [0.944, 0.864, 0.877], [0.472, 0.864, 0.877], [0, 0.864, 0.877], [-0.472, 0.864, 0.877],
      [-0.944, 0.864, 0.877], [-3.21, 1.25, -0.494], [-3.21, 1.25, -0.941], [-3.939, 1.25, -0.494],
      [-3.939, 1.25, -0.941], [-4.672, 1.25, -0.494], [-4.672, 1.25, -0.941], [2.832, 0.864, -0.877],
      [2.36, 0.864, -0.877], [1.888, 0.864, -0.877], [1.416, 0.864, -0.877], [0.944, 0.864, -0.877],
      [0.472, 0.864, -0.877], [0, 0.864, -0.877], [-0.472, 0.864, -0.877], [-0.944, 0.864, -0.877],
      [-1.663, 0.872, -0.494], [-1.663, 0.872, -0.941], [-2.391, 0.872, -0.494], [-2.391, 0.872, -0.941],
    ],
    eyeMeters: [4.797, 1.937, -0.72],
    floorYMeters: 0.681,
    ceilHeightCells: 18.72,
    halfWidthCells: 4.1,
    steeringWheel: {
      centerMeters: [5.082, 1.655, -0.72], radiusMeters: 0.208,
      tiltSin: 0.9079886502128081, tiltCos: 0.41899476259820106,
      baseAngleRad: 0.24, maxTurnRad: 0.38, steerRatio: 18,
    },
  },
  lamps: { headMeters: [5.92, 0.88, 1], tailMeters: [-6.01, 1.31, 1.153], exhaustTipsMeters: [[-5.9, 0.26, -0.87]] },
  vlodStreetReady: true,
  assets: {
    near: { urls: ['sculpted/bus_hi.glb?v=b9bde76f24d2'], sha256: 'b9bde76f24d20a62acb605818c4c0774c23d66e9589c7b764d5040af10ed9083' },
    traffic: { urls: ['sculpted/bus_traffic.glb?v=ff26ce7c14d8'], sha256: 'ff26ce7c14d82a9ade43e344daf7551a789312cad371e901f8962ffda18b3fca' },
    coarse: [
      { urls: ['sculpted/bus_L2.glb?v=f5bed05e25fe'], sha256: 'f5bed05e25fed4d8014e794ddb2c1d7b427a3c8e817df3d7391aadc85d190c3b' },
      { urls: ['sculpted/bus_L3.glb?v=cda0c78f3d83'], sha256: 'cda0c78f3d83e78f2ec38debfc23ad616c157acc6d53aaecf4cd15867ed70f7e' },
      { urls: ['sculpted/bus_L4.glb?v=601ae1d68642'], sha256: '601ae1d68642c0c3092b33090911f752d2b5d1d3091438da55731d2082f0f9e7' },
    ],
  },
  plates: {
    kind: 'exempt',
    rear: { atMeters: [-6, 0.82, 0] },
  },
})

export const TORO_FURIA_60_MANIFEST: SculptedCarManifest = registerSculptedCar({
  id: 'toro_furia_60',
  displayName: 'Toro Furia 6.0',
  lengthMm: 4470,
  authoredLengthMeters: 4.47,
  wheelbaseMeters: 2.65,
  paintFallbackRgb: [0.98, 0.116, 0.00155],
  cabinFrac: 0.38,
  materials: {
    paintPatterns: [{ pattern: '^Arancio [|] (tangerine pearl|returns)$' }],
    cabinPatterns: [{ pattern: '^Cabin [|] ' }],
    opticalRoles: [
      { pattern: '^Glass [|] ', role: 'solar_glass' },
      { pattern: '^Optics [|] (clear lens|borosilicate)', role: 'projector_lens' },
      { pattern: '^Lamp [|] scarlet prisms', role: 'tail_continuous' },
      { pattern: '^Lamp [|] (ruby edge|garnet reflector)', role: 'tail_moulded' },
      { pattern: '^Optics [|] (edge glint|prismatic flute)', role: 'light_pipe' },
      { pattern: '^(Mirror [|] silvered|Cabin [|] Silvered glass)', role: 'mirror' },
      { pattern: '^Blackout [|] ceramic', role: 'ceramic_frit' },
    ],
    lampNodes: [
      { pattern: '^Light_head_', role: 'head', emissiveRgb: [3.2, 3.5, 3.7] },
      { pattern: '^Light_tail_', role: 'tail', emissiveRgb: [2.8, 0.012, 0.004] },
      { pattern: '^Light_marker_', role: 'marker', emissiveRgb: [1, 0.21, 0.008] },
    ],
  },
  rig: {
    doorNodes: { fl: 'Door_FL', fr: 'Door_FR' },
    wheelPrefix: 'Wheel_',
    rollSuffix: '_Roll',
    rotorSuffix: '_Rotor',
    cabinControls: ['Cabin.Steering', 'Cabin.Tach', 'Cabin.Speed', 'Cabin.Pedal.Accelerator', 'Cabin.Pedal.Brake'],
    strictRig: true,
    dialSweepDeg: 271,
    maxRpm: 8500,
    idleRpm: 850,
    maxSpeedMph: 210,
    steerRatio: 12.4,
    accelTravelRad: 0.18,
    brakeTravelRad: 0.16,
  },
  door: {
    lengthMeters: 1.41,
    topMeters: 1.046,
    outerMeters: [1.294, 0.028, 0.026],
    innerMeters: [0.869, 0.122, 0.218],
    defaultOpenDegrees: 62,
  },
  cabin: {
    seatOffsetMeters: [-0.119, 0.218, -0.37],
    seatsMeters: [[-0.271, 0.37, -0.394], [-0.271, 0.37, 0.394]],
    eyeMeters: [-0.319, 0.937, -0.378],
    floorYMeters: 0.196,
    ceilHeightCells: 8.79,
    halfWidthCells: 3.37,
    steeringWheel: {
      centerMeters: [0.132, 0.66, -0.37],
      radiusMeters: 0.157,
      tiltSin: 0.3073642012862771,
      tiltCos: 0.9515919544466783,
      baseAngleRad: -0.35,
      gripOffsetMeters: 0.073,
      maxTurnRad: 0.56,
      steerRatio: 12.4,
    },
  },
  lamps: {
    headMeters: [1.894, 0.524, 0.628],
    tailMeters: [-2.225, 0.61, 0.681],
    exhaustTipsMeters: [[-2.217, 0.196, -0.061], [-2.217, 0.196, 0.061]],
  },
  vlodStreetReady: true,
  assets: {
    near: { urls: ['sculpted/toro_furia_60_hi.glb?v=398261b57703'], sha256: '398261b577038bbe2546b1cdf52e86b955da3dc94afc89d76307c34de4e2d4dd' },
    traffic: { urls: ['sculpted/toro_furia_60_traffic.glb?v=b684b7ed5a96'], sha256: 'b684b7ed5a96835410fde102f2f1c1e687ebce1ea9f4c4278092cafc8a65ebb9' },
    coarse: [
      { urls: ['sculpted/toro_furia_60_L2.glb?v=2416a5cc3ee5'], sha256: '2416a5cc3ee578d8b046708679154d50396bd2d1e03278157b061cb07c3441ff' },
      { urls: ['sculpted/toro_furia_60_L3.glb?v=3e92aa6e8acc'], sha256: '3e92aa6e8acc24078ad2ccd72d1b645772d5b53a90c5fbb0d96e7fd3b78c28b8' },
      { urls: ['sculpted/toro_furia_60_L4.glb?v=2dd599083ae6'], sha256: '2dd599083ae6a45aab5993b34aa03cfac5594958869ba8d46f0141d8ca4501a3' },
    ],
  },
  plates: {
    rear: { atMeters: [-2.185, 0.362, 0], leanDegrees: 12, panel: 'rear_bumper', scale: 0.92, holderMm: 60 },
  },
})

export const TROLLEY_MANIFEST: SculptedCarManifest = registerSculptedCar({
  id: 'trolley',
  displayName: 'Trolleybus',
  lengthMm: 12192,
  authoredLengthMeters: 12.192,
  wheelbaseMeters: 7.214,
  paintFallbackRgb: [0.791, 0.807, 0.855],
  cabinFrac: 0.52,
  materials: {
    paintPatterns: [],
    cabinPatterns: [{ pattern: '^Cabin •' }],
    lampNodes: [
      { pattern: '^Light_head_', role: 'head' },
      { pattern: '^Light_tail_', role: 'tail' },
      { pattern: '^Light_marker_', role: 'marker' },
    ],
  },
  rig: {
    wheelPrefix: 'Wheel_',
    rollSuffix: '_Roll',
    rotorSuffix: '_Rotor',
    cabinControls: ['Cabin.Steering', null, null, null, null],
    strictRig: false,
    steerRatio: 18,
  },
  door: {
    lengthMeters: 1.16,
    topMeters: 2.49,
    outerMeters: [5.07, 1.4, 1.28],
    innerMeters: [5.07, 1.4, 1.16],
  },
  cabin: {
    seatOffsetMeters: [4.775, 0.983, -0.7],
    seatsMeters: [[4.767, 1.293, -0.693]],
    eyeMeters: [4.755, 1.95, -0.72],
    floorYMeters: 0.681,
    ceilHeightCells: 20.8,
    halfWidthCells: 11.6,
    steeringWheel: {
      centerMeters: [5.082, 1.655, -0.72],
      radiusMeters: 0.208,
      tiltSin: 0.90799,
      tiltCos: 0.41899,
      baseAngleRad: 0,
      gripOffsetMeters: 0,
      maxTurnRad: 0.38,
      steerRatio: 18,
    },
  },
  lamps: {
    headMeters: [5.92, 0.881, 0.99],
    tailMeters: [-6.01, 1.31, 1.152],
    exhaustTipsMeters: [],
  },
  vlodStreetReady: true,
  assets: {
    near: { urls: ['sculpted/trolley_hi.glb?v=17e9d27f1db0'], sha256: '17e9d27f1db09942e3efec45ad733eb95937f2498adfb7e594b8b910a5653557' },
    traffic: { urls: ['sculpted/trolley_traffic.glb?v=b0fd66354aa1'], sha256: 'b0fd66354aa107d776957821b44c6304326c4aa847a0f9b186f0064a3fd6ea2f' },
    coarse: [
      { urls: ['sculpted/trolley_L2.glb?v=99b996470790'], sha256: '99b9964707900b9cbad0719d46cbc586b76f234701acb1b2fe8b0e3337c1c969' },
      { urls: ['sculpted/trolley_L3.glb?v=4d8af4fd4b3a'], sha256: '4d8af4fd4b3a6989ffb6a4cffb22d96bd5b5e93e5920ee880099a47c08c29a15' },
      { urls: ['sculpted/trolley_L4.glb?v=ef307312b128'], sha256: 'ef307312b1283ec3836784c3853f0976a3bd567f0600e361fc102aea304d2f91' },
    ],
  },
  plates: {
    kind: 'exempt',
    rear: { atMeters: [-6, 0.82, 0] },
  },
})

export const STREETCAR_MANIFEST: SculptedCarManifest = registerSculptedCar({
  id: 'streetcar',
  displayName: 'Streetcar',
  lengthMm: 14173,
  authoredLengthMeters: 14.173,
  wheelbaseMeters: 6.934,
  paintFallbackRgb: [0.187821, 0.002125, 0.009721],
  cabinFrac: 0.9,
  materials: {
    paintPatterns: [],
    cabinPatterns: [{ pattern: '^Saloon' }],
    opticalRoles: [{ pattern: '^(21   Smoke|22   Bronze)', role: 'solar_glass' }],
    lampNodes: [
      { pattern: '^Light_head$', role: 'head', emissiveRgb: [4, 2.85, 1.62] },
      { pattern: '^Light_tail$', role: 'tail', emissiveRgb: [3.1, 0.012, 0.005] },
      { pattern: '^Light_amber$', role: 'marker', emissiveRgb: [1.8, 0.39, 0.008] },
      { pattern: '^Light_rollsign$', role: 'marker', emissiveRgb: [1.42, 1.1, 0.66] },
      { pattern: '^Light_dome$', role: 'marker', emissiveRgb: [2.18, 1.43, 0.68] },
    ],
  },
  rig: { wheelPrefix: 'Wheel_', rollSuffix: '_Roll', strictRig: false },
  door: {
    lengthMeters: 1.324,
    topMeters: 2.442,
    outerMeters: [1.223, 0.251, 0],
    innerMeters: [0.905, 0.91, 0.32],
    defaultOpenDegrees: 0,
  },
  cabin: {
    seatOffsetMeters: [5.63, 1.214, -0.297],
    seatsMeters: [[5.61, 1.435, -0.297]],
    eyeMeters: [5.66, 2.15, -0.297],
    floorYMeters: 0.91,
    ceilHeightCells: 21,
    halfWidthCells: 3.5,
  },
  lamps: { headMeters: [7.054, 1.266, 0], tailMeters: [-6.992, 1.32, 0.682], exhaustTipsMeters: [] },
  vlodStreetReady: true,
  assets: {
    near: { urls: ['sculpted/streetcar_hi.glb?v=0d233e87eb63'], sha256: '0d233e87eb63b28e05015470b3f529b88200bfd17207f2b5e73b24b26c0a685c' },
    traffic: { urls: ['sculpted/streetcar_traffic.glb?v=0a059ebbc123'], sha256: '0a059ebbc12390af6d109e7afbefa77dcb65df7b50ea537031ee21d678a6257e' },
    coarse: [
      { urls: ['sculpted/streetcar_L2.glb?v=006bbe4964bf'], sha256: '006bbe4964bf203551f81cc006fa646522124996ee56852e251d8053df996902' },
      { urls: ['sculpted/streetcar_L3.glb?v=928b735aeb59'], sha256: '928b735aeb5986eabb6cee30ccc19a11239bb2433a5c312f6180f38af03ee535' },
      { urls: ['sculpted/streetcar_L4.glb?v=93697edd6b2d'], sha256: '93697edd6b2d5a7c4e8c2f6012c98dd3f676d11196a994ce8a5113e056189697' },
    ],
  },
})
