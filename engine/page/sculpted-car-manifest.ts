// Vehicle-agnostic sculpted-car GLB manifest registry (#2162).
// Holds per-vehicle asset URLs, scale/wheelbase fit, material role rules, rig options,
// cabin seat/hand anchors, optional dash display geometry, door dimensions, and lamp/exhaust anchors.
// Strictly erasable TypeScript with zero browser-DOM globals required at module load.
import { isValidName } from './husk-candidate.ts'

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

export interface SculptedCarMaterialRules {
  /** Material-name patterns identifying exterior clearcoat/lacquer paint surfaces. */
  readonly paintPatterns?: readonly SculptedPatternRule[]
  /** Material-name patterns identifying interior cabin surfaces (for shelter/occlusion shading). */
  readonly cabinPatterns?: readonly SculptedPatternRule[]
  /** Ordered material-name patterns mapping glass/lamp optics to `SCULPTED_OPTICAL_ROLE_CODES`. */
  readonly opticalRoles?: readonly SculptedOpticalRoleRule[]
}

export interface SculptedCarRigSpec {
  readonly doorNodes?: {
    readonly fl: string
    readonly fr: string
    readonly cabinFl?: string
    readonly cabinFr?: string
  }
  readonly wheelPrefix?: string
  readonly rollSuffix?: string
  readonly rotorSuffix?: string
  /** Optional explicit glTF node names bound to breakaway/articulated panel bones 20..25. */
  readonly panelNodes?: Readonly<
    Partial<Record<'frontBumper' | 'rearBumper' | 'hood' | 'tailgate' | 'grilleFront' | 'aux', string>>
  >
  /** The 5 active cabin control node names (bones 11..15: steering, tach, speed, accel, brake). */
  readonly cabinControls?: readonly [string, string, string, string, string]
  readonly dialSweepDeg?: number
  readonly maxSpeedMph?: number
  readonly maxRpm?: number
  readonly idleRpm?: number
  readonly steerRatio?: number
  readonly accelTravelRad?: number
  readonly brakeTravelRad?: number
  /** When true, hero/traffic decoding fails unless all 16 core rig bones (0..15) are discovered in the GLB. */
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
  readonly radiusMeters: number
  readonly tiltSin: number
  readonly tiltCos: number
  readonly baseAngleRad: number
  readonly maxTurnRad: number
  readonly steerRatio: number
}

export interface SculptedCarCabinSpec {
  readonly seatOffsetMeters: Vec3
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
  /** Cabin height fraction used by car reflections proxy (`0.38` sports/coupe, `0.52` SUV/van). */
  readonly cabinFrac: number
  readonly assets: {
    readonly near: SculptedCarAssetSpec
    readonly traffic?: SculptedCarAssetSpec
    /** Optional coarser LOD GLB tiers (L2..L4, up to 3 entries) for 5-tier LOD streaming. */
    readonly coarse?: readonly SculptedCarAssetSpec[]
  }
  readonly materials: SculptedCarMaterialRules
  readonly rig?: SculptedCarRigSpec
  readonly door: SculptedCarDoorSpec
  readonly cabin: SculptedCarCabinSpec
  readonly display?: SculptedCarDisplaySpec
  readonly lamps: SculptedCarLampsSpec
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

export interface ResolvedSculptedCarAssets {
  readonly near: ResolvedSculptedTierAsset
  readonly traffic: ResolvedSculptedTierAsset | null
  readonly coarse: readonly ResolvedSculptedTierAsset[]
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
  validatePatternRules(manifest.materials?.paintPatterns, 'materials.paintPatterns', errors)
  validatePatternRules(manifest.materials?.cabinPatterns, 'materials.cabinPatterns', errors)
  validatePatternRules(manifest.materials?.opticalRoles, 'materials.opticalRoles', errors)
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
    if (!isFiniteV3(sw.centerMeters) || !(sw.radiusMeters > 0) || !Number.isFinite(sw.steerRatio)) {
      errors.push('cabin.steeringWheel: invalid geometry')
    }
  }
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
 * Resolves ordered asset URLs and optional SHA-256 digests for a sculpted car manifest.
 * Supports optional safe relative/root-relative query overrides (`sculptedCarUrl`, `sculptedCarSha`,
 * `sculptedCarTrafficUrl`, `sculptedCarTrafficSha`, `sculptedCarNoTraffic=1`) with zero host lock.
 */
export function resolveSculptedCarAssets(
  manifest: SculptedCarManifest,
  query?: Pick<URLSearchParams, 'get' | 'has'> | null,
  baseHref?: string,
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
  if (overrideUrl && !isSafeAssetUrl(overrideUrl)) {
    throw new Error(`Invalid sculptedCarUrl override: "${overrideUrl}"`)
  }
  if (overrideSha && !SHA256_RE.test(overrideSha)) {
    throw new Error('Invalid sculptedCarSha override: expected 64 lowercase hex chars')
  }
  const nearUrls = overrideUrl
    ? [toUrl(overrideUrl)]
    : manifest.assets.near.urls.map(toUrl)
  const nearSha = overrideSha || manifest.assets.near.sha256 || null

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
  if (!disableTraffic && (trafficUrlOverride || manifest.assets.traffic)) {
    const urls = trafficUrlOverride
      ? [toUrl(trafficUrlOverride)]
      : manifest.assets.traffic!.urls.map(toUrl)
    const sha256 = trafficShaOverride || manifest.assets.traffic?.sha256 || null
    traffic = { urls, sha256 }
  }
  const coarse: ResolvedSculptedTierAsset[] = []
  if (manifest.assets.coarse) {
    for (let i = 0; i < manifest.assets.coarse.length; i++) {
      const spec = manifest.assets.coarse[i]
      coarse.push({ urls: spec.urls.map(toUrl), sha256: spec.sha256 ?? null })
    }
  }
  return { near: { urls: nearUrls, sha256: nearSha }, traffic, coarse }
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

/** Returns true when `id` has a registered sculpted car manifest. */
export function hasSculptedCarManifest(id: string): boolean {
  return registry.has(id)
}

/** Lists all registered sculpted car manifests in registration order. */
export function listSculptedCarManifests(): SculptedCarManifest[] {
  return Array.from(registry.values())
}

registerSculptedCar(VALOR_DUELIST_MANIFEST)

// The release also carries L1–L4 in a VLOD1 pack. The GLB-only loader reads L0.
export const MARCONI_POLYGON_MANIFEST: SculptedCarManifest = registerSculptedCar({
  id: 'polygon',
  displayName: 'Marconi Polygon',
  lengthMm: 5600,
  authoredLengthMeters: 5.6,
  wheelbaseMeters: 3.532483,
  paintFallbackRgb: [0.48, 0.49, 0.50],
  cabinFrac: 0.5,
  assets: {
    near: {
      urls: ['sculpted/polygon_hi.glb?v=67981c9a094f'],
      sha256: '67981c9a094f6468a66e3742eef59cfbb40d4979335f78f17912b3c218e5db6c',
    },
  },
  materials: {
    paintPatterns: [{ pattern: '^Inox' }],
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
    doorNodes: { fl: 'Door_FL', fr: 'Door_FR' },
    cabinControls: DEFAULT_SCULPTED_CABIN_CONTROLS,
    // The centre display replaces the two mechanical dial needles.
    strictRig: false,
  },
  door: {
    lengthMeters: 1.058, topMeters: 1.73, defaultOpenDegrees: 65,
    outerMeters: [1.058, 0.012, 0.056], innerMeters: [0.74, 0.22, 0.139],
  },
  cabin: {
    seatOffsetMeters: [0.429, 0.46, -0.42], floorYMeters: 0.46,
    ceilHeightCells: 12.4, halfWidthCells: 3.32,
    steeringWheel: {
      centerMeters: [0.813, 1.121, -0.42], radiusMeters: 0.167,
      tiltSin: 0.40673664, tiltCos: 0.91354543, baseAngleRad: 0, maxTurnRad: 0.62, steerRatio: 7,
    },
  },
  lamps: { headMeters: [2.713, 0.942, 0.516], tailMeters: [-2.772, 1.18, 0.288], exhaustTipsMeters: [] },
})
