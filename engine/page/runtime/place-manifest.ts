// Place-agnostic `PlaceManifest` (`place.json`) TypeScript schema, runtime validator,
// and pluggable global weather adapter contracts (#1506, Wave 3A).
//
// Zero place-specific assumptions or outer-layer imports so `engine/page/runtime/` lifts
// directly into `engine/runtime/` in Wave 4 (#1508).

export const PLACE_MANIFEST_SCHEMA_VERSION = 1 as const

export type PlaceShape = 'bbox' | 'corridor'

export type DrivingSide = 'right' | 'left'

export type SpeedUnit = 'mph' | 'kmh'

export type WeatherCondition = 'clear' | 'overcast' | 'fog' | 'rain' | 'snow' | 'storm'

export const WEATHER_CONDITIONS: readonly WeatherCondition[] = [
  'clear',
  'overcast',
  'fog',
  'rain',
  'snow',
  'storm',
]

export type ActivityPreset =
  | 'metropolis'
  | 'city'
  | 'town'
  | 'scenic-highway'
  | 'wilderness'
  | 'sandbox'
  | 'custom'

export const ACTIVITY_PRESET_NAMES: readonly ActivityPreset[] = [
  'metropolis',
  'city',
  'town',
  'scenic-highway',
  'wilderness',
  'sandbox',
  'custom',
]

export type GameplayLoopId =
  | 'free-roam'
  | 'deliveries'
  | 'police-pursuit'
  | 'garages'
  | 'auto-stores'
  | 'street-dares'
  | 'scenic-cruise'
  | (string & {})

export type PlaceVec2 = readonly [number, number]
export type PlaceVec3 = readonly [number, number, number]

export interface PlaceGeoAnchor {
  /** WGS84 latitude in degrees (`[-90, 90]`). */
  readonly lat: number
  /** WGS84 longitude in degrees (`[-180, 180]`). */
  readonly lon: number
  /** Reference elevation above sea level in meters (default `0`). */
  readonly elevationM: number
}

export type GeoProjectionSpec =
  | {
      readonly kind: 'local-tangent'
      /** Local ENU tangent plane mapped to engine +X east, +Y up, +Z south. */
      readonly datum?: 'WGS84'
    }
  | {
      readonly kind: 'utm'
      /** UTM zone (`1..60`). */
      readonly zone: number
      /** UTM hemisphere (`'N'` or `'S'`). */
      readonly hemisphere: 'N' | 'S'
      /** False origin offset `[eastingM, northingM]` subtracted to anchor the Place at `origin.local`. */
      readonly offsetM: PlaceVec2
      readonly datum?: 'WGS84'
    }
  | {
      readonly kind: 'web-mercator'
      /** Projected origin offset `[xM, yM]` subtracted to anchor the Place at `origin.local`. */
      readonly offsetM: PlaceVec2
      readonly datum?: 'WGS84'
    }
  | {
      readonly kind: 'synthetic'
      /** Non-georeferenced scale factor for synthetic test worlds and sandboxes (`> 0`). */
      readonly metersPerUnit: number
    }

export interface PlaceOrigin {
  /** Local world-space anchor in meters (standard Places anchor at `[0, 0, 0]`). */
  readonly local: PlaceVec3
  /** Geographic WGS84 anchor corresponding to `local` (for almanac sun/moon & weather queries). */
  readonly geo: PlaceGeoAnchor
  /** Projection metadata converting between local meters and geographic coordinates. */
  readonly projection: GeoProjectionSpec
  /** Finest voxel cell size in meters (`0.1` = 10 cm default; must be finite `> 0`). */
  readonly cellSizeM: number
}

export interface PlaceBboxBounds {
  readonly minX: number
  readonly maxX: number
  readonly minZ: number
  readonly maxZ: number
  readonly minY?: number
  readonly maxY?: number
}

export interface PlaceCorridorGeometry {
  /** Ordered `[x, z]` waypoints in local meters (at least 2 points with positive total polyline length). */
  readonly centerline: readonly PlaceVec2[]
  /** Half-width of the playable roadside ribbon around `centerline`, in meters (`> 0`). */
  readonly playableHalfWidthM: number
  /** Outer vista horizon radius in meters (`>= playableHalfWidthM`). */
  readonly vistaRadiusM: number
  /** Optional floating-origin recenter step in meters for long corridors (`> 0`). */
  readonly floatingOriginChunkM?: number
  readonly minY?: number
  readonly maxY?: number
}

export interface PlaceStaticWeatherConfig {
  readonly kind: 'static'
  readonly condition: WeatherCondition
  /** Optional fixed local solar hour in `[0, 24)`. */
  readonly hour?: number
  readonly temperatureC?: number
  readonly windSpeedMps?: number
  readonly windDirDeg?: number
}

export interface PlaceHttpWeatherConfig {
  readonly kind: 'http-observation'
  /** Relative path, `https://`, or loopback `http://` endpoint serving live weather observations. */
  readonly endpoint: string
  /** Polling interval in seconds (`> 0`). */
  readonly pollIntervalSec: number
  readonly stationId?: string
  readonly fallback: WeatherCondition
}

export interface PlaceCustomWeatherConfig {
  readonly kind: 'custom'
  /** Registered `WeatherAdapter` identifier resolved at runtime via a `WeatherAdapterRegistry`. */
  readonly adapterId: string
  readonly fallback: WeatherCondition
  readonly params?: Readonly<Record<string, string | number | boolean>>
}

export type PlaceWeatherConfig =
  | PlaceStaticWeatherConfig
  | PlaceHttpWeatherConfig
  | PlaceCustomWeatherConfig

export interface WeatherQuery {
  readonly placeId: string
  readonly lat: number
  readonly lon: number
  readonly timezone: string
  /** Wall timestamp in milliseconds since Unix epoch. */
  readonly nowMs: number
  readonly signal?: AbortSignal
}

export interface WeatherObservation {
  readonly condition: WeatherCondition
  readonly observedAtMs: number
  /** Cloud cover fraction `[0, 1]`. */
  readonly cloudCover?: number
  /** Precipitation intensity `[0, 1]`. */
  readonly precipitation?: number
  /** Fog density `[0, 1]`. */
  readonly fogDensity?: number
  /** Horizontal visibility in meters. */
  readonly visibilityM?: number
  readonly temperatureC?: number
  readonly windSpeedMps?: number
  readonly windDirDeg?: number
  readonly source?: string
}

/** Pluggable global weather provider contract (Open-Meteo, METAR, NWS, static, or mock). */
export interface WeatherAdapter {
  readonly id: string
  fetch(query: WeatherQuery): Promise<WeatherObservation>
}

export interface WeatherAdapterRegistry {
  register(adapter: WeatherAdapter): void
  get(id: string): WeatherAdapter | undefined
  has(id: string): boolean
  list(): readonly string[]
}

export interface PlaceSecondaryBiomes {
  readonly natural?: readonly string[]
  readonly built?: readonly string[]
}

export interface PlaceActivityProfile {
  readonly preset: ActivityPreset
  /** Road traffic density scale (`0` = empty roads, `1` = urban baseline, max `2`). */
  readonly trafficDensity: number
  /** Pedestrian crowd density scale (`0` = no crowds, `1` = busy city baseline, max `2`). */
  readonly pedestrianDensity: number
  /** Police patrol/dispatch intensity (`0` = disabled, `1` = standard city, max `2`). */
  readonly policePresence: number
  /** Optional parked roadside vehicle density scale (`0..2`). */
  readonly parkedVehicleDensity?: number
  /** Enabled gameplay loop identifiers active in this Place. */
  readonly loops: readonly GameplayLoopId[]
}

export interface PlacePackPointer {
  /** Relative asset path, `https://` URL, or loopback `http://` URL (no `..` traversal or unsafe schemes). */
  readonly uri: string
  /** Optional pack format identifier (e.g. `'voxel-tiles-v1'`, `'brickmap-v1'`, `'hms1'`, `'json'`). */
  readonly format?: string
  /** Optional content integrity digest (e.g. `'sha256-...'` or hex hash). */
  readonly integrity?: string
}

export interface PlaceDataPacks {
  /** Primary voxel world source / tile manifest pack (required). */
  readonly world: PlacePackPointer
  /** Optional multi-ring far terrain / vista pack. */
  readonly far?: PlacePackPointer
  /** Optional road network / lane / junction graph pack. */
  readonly roads?: PlacePackPointer
  /** Optional streamed landmark geometry pack. */
  readonly landmarks?: PlacePackPointer
  /** Optional street furniture, signage, and storefront pack. */
  readonly furniture?: PlacePackPointer
  /** Optional place ambience and radio station pack. */
  readonly audio?: PlacePackPointer
  /** Additional named pack pointers for custom game systems. */
  readonly extra?: Readonly<Record<string, PlacePackPointer>>
}

export interface PlaceSpawnPoint {
  readonly id: string
  readonly name?: string
  readonly position: PlaceVec3
  /** Heading in radians. */
  readonly yawRad: number
  readonly kind?: string
}

export interface PlaceIntroConfig {
  readonly enabled: boolean
  readonly scriptId?: string
  readonly spawnId?: string
  /** Local solar hour in `[0, 24)`. */
  readonly startHour?: number
  readonly weather?: WeatherCondition
}

interface PlaceManifestBase {
  readonly schemaVersion: typeof PLACE_MANIFEST_SCHEMA_VERSION
  readonly id: string
  readonly name: string
  readonly origin: PlaceOrigin
  /** IANA timezone identifier (e.g. `'UTC'`, `'Europe/London'`, `'Asia/Tokyo'`). */
  readonly timezone: string
  readonly weather: PlaceWeatherConfig
  readonly drivingSide: DrivingSide
  readonly speedUnit: SpeedUnit
  /** Primary natural terrain, vegetation, and climate biome pack ID. */
  readonly naturalBiome: string
  /** Primary built environment and architectural style biome pack ID. */
  readonly builtBiome: string
  readonly secondaryBiomes?: PlaceSecondaryBiomes
  readonly activityProfile: PlaceActivityProfile
  readonly packs: PlaceDataPacks
  readonly spawns?: readonly PlaceSpawnPoint[]
  readonly intro?: PlaceIntroConfig
  /** Forward-compatible game-specific custom metadata. */
  readonly extensions?: Readonly<Record<string, unknown>>
}

export interface BboxPlaceManifest extends PlaceManifestBase {
  readonly shape: 'bbox'
  readonly bounds: PlaceBboxBounds
  readonly corridor?: undefined
}

export interface CorridorPlaceManifest extends PlaceManifestBase {
  readonly shape: 'corridor'
  readonly corridor: PlaceCorridorGeometry
  readonly bounds?: undefined
}

export type PlaceManifest = BboxPlaceManifest | CorridorPlaceManifest

export interface PlaceManifestIssue {
  readonly path: string
  readonly message: string
}

export type PlaceManifestValidationResult =
  | { readonly ok: true; readonly value: PlaceManifest; readonly issues: readonly [] }
  | { readonly ok: false; readonly value: null; readonly issues: readonly PlaceManifestIssue[] }

export class PlaceManifestError extends Error {
  readonly issues: readonly PlaceManifestIssue[]

  constructor(issues: readonly PlaceManifestIssue[]) {
    const summary = issues
      .map((i) => `  - ${i.path}: ${i.message}`)
      .join('\n')
    super(`Invalid PlaceManifest (${issues.length} issue${issues.length === 1 ? '' : 's'}):\n${summary}`)
    this.name = 'PlaceManifestError'
    this.issues = issues
  }
}

/** Canonical starting activity profiles spanning dense cities, towns, scenic highways, and sandboxes. */
export const ACTIVITY_PRESETS: Readonly<Record<Exclude<ActivityPreset, 'custom'>, PlaceActivityProfile>> = {
  metropolis: {
    preset: 'metropolis',
    trafficDensity: 1.0,
    pedestrianDensity: 1.0,
    policePresence: 1.0,
    parkedVehicleDensity: 0.9,
    loops: ['free-roam', 'deliveries', 'police-pursuit', 'garages', 'auto-stores', 'street-dares'],
  },
  city: {
    preset: 'city',
    trafficDensity: 0.75,
    pedestrianDensity: 0.7,
    policePresence: 0.8,
    parkedVehicleDensity: 0.75,
    loops: ['free-roam', 'deliveries', 'police-pursuit', 'garages', 'auto-stores'],
  },
  town: {
    preset: 'town',
    trafficDensity: 0.35,
    pedestrianDensity: 0.3,
    policePresence: 0.35,
    parkedVehicleDensity: 0.45,
    loops: ['free-roam', 'deliveries', 'garages', 'scenic-cruise'],
  },
  'scenic-highway': {
    preset: 'scenic-highway',
    trafficDensity: 0.25,
    pedestrianDensity: 0.05,
    policePresence: 0.2,
    parkedVehicleDensity: 0.1,
    loops: ['free-roam', 'scenic-cruise', 'street-dares'],
  },
  wilderness: {
    preset: 'wilderness',
    trafficDensity: 0.05,
    pedestrianDensity: 0,
    policePresence: 0,
    parkedVehicleDensity: 0,
    loops: ['free-roam', 'scenic-cruise'],
  },
  sandbox: {
    preset: 'sandbox',
    trafficDensity: 0,
    pedestrianDensity: 0,
    policePresence: 0,
    parkedVehicleDensity: 0,
    loops: ['free-roam'],
  },
}

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
const MAX_NAME_LEN = 120
const MAX_ACTIVITY_DENSITY = 2
const DEFAULT_CELL_SIZE_M = 0.1
const MPS_TO_MPH = 2.2369362920544
const MPS_TO_KMH = 3.6

const KNOWN_TOP_LEVEL_KEYS = new Set([
  'schemaVersion',
  'id',
  'name',
  'shape',
  'bounds',
  'corridor',
  'origin',
  'timezone',
  'weather',
  'drivingSide',
  'speedUnit',
  'naturalBiome',
  'builtBiome',
  'secondaryBiomes',
  'activityProfile',
  'packs',
  'spawns',
  'intro',
  'extensions',
])

const KNOWN_PACK_KEYS = new Set(['world', 'far', 'roads', 'landmarks', 'furniture', 'audio', 'extra'])

const WEATHER_SET = new Set<string>(WEATHER_CONDITIONS)
const PRESET_SET = new Set<string>(ACTIVITY_PRESET_NAMES)

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function fmtVal(value: unknown): string {
  if (value === undefined) return 'undefined'
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return String(value)
  if (Array.isArray(value)) return `Array(${value.length})`
  return typeof value
}

function isFiniteNum(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isValidSlug(value: unknown): value is string {
  return typeof value === 'string' && SLUG_RE.test(value)
}

function isValidIanaTimezone(tz: string): boolean {
  if (tz.length === 0 || tz.trim() !== tz) return false
  // Reject numeric UTC offsets (e.g. "+05:30", "-08:00") which V8/Node accepts in Intl.DateTimeFormat
  // even though they are not IANA timezone identifiers.
  if (/^[+-]/.test(tz)) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

const RELATIVE_URI_BASE = 'https://place.invalid/root/sub/'

function isSafeUri(value: string): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed !== value) {
    return { ok: false, reason: 'must be a non-empty URI without leading or trailing whitespace' }
  }
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i)
    if (c < 0x20 || c === 0x7f) {
      return { ok: false, reason: 'must not contain control characters' }
    }
  }
  if (value.includes('\\')) {
    return { ok: false, reason: 'must not contain backslashes ("\\"); use forward slashes "/"' }
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) {
    let parsed: URL
    try {
      parsed = new URL(value)
    } catch {
      return { ok: false, reason: 'is not a valid URL' }
    }
    if (parsed.protocol === 'https:') return { ok: true }
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]')
    ) {
      return { ok: true }
    }
    return {
      ok: false,
      reason: `uses unsupported scheme "${parsed.protocol}"; use a relative path, "https://", or loopback "http://"`,
    }
  }
  // Relative or root-relative asset path: reject protocol-relative URLs, encoded slashes/dots, and traversal.
  if (value.startsWith('//')) {
    return { ok: false, reason: 'must not use protocol-relative "//" URLs; use explicit "https://" or a relative path' }
  }
  const withoutQuery = value.split(/[?#]/, 1)[0]
  if (/%(?:2e|2f|5c)/i.test(withoutQuery)) {
    return { ok: false, reason: 'must not contain percent-encoded ".", "/" or "\\" path traversal sequences' }
  }
  const segments = withoutQuery.split('/')
  if (segments.includes('..')) {
    return { ok: false, reason: 'must not contain ".." path traversal segments' }
  }
  let resolved: URL
  try {
    resolved = new URL(value, RELATIVE_URI_BASE)
  } catch {
    return { ok: false, reason: 'is not a valid relative URI' }
  }
  if (resolved.origin !== 'https://place.invalid') {
    return { ok: false, reason: 'resolves to an external host; use an explicit "https://" URL or a relative path' }
  }
  if (!value.startsWith('/') && !resolved.pathname.startsWith('/root/sub/')) {
    return { ok: false, reason: 'escapes the manifest base directory' }
  }
  return { ok: true }
}

function cloneJsonValue(
  value: unknown,
  path: string,
  issues: PlaceManifestIssue[],
  seen: Set<unknown>,
): unknown {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      issues.push({ path, message: `got ${fmtVal(value)}; extensions must contain only finite JSON numbers` })
      return null
    }
    return value
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      issues.push({ path, message: 'circular reference detected in extensions' })
      return null
    }
    seen.add(value)
    const out = value.map((item, idx) => cloneJsonValue(item, `${path}[${idx}]`, issues, seen))
    seen.delete(value)
    return out
  }
  if (isPlainRecord(value)) {
    if (seen.has(value)) {
      issues.push({ path, message: 'circular reference detected in extensions' })
      return null
    }
    seen.add(value)
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) {
        issues.push({ path: `${path}.${k}`, message: 'got undefined; extensions must contain only JSON-compatible values' })
        continue
      }
      out[k] = cloneJsonValue(v, `${path}.${k}`, issues, seen)
    }
    seen.delete(value)
    return out
  }
  issues.push({ path, message: `got ${fmtVal(value)}; extensions must contain only JSON-compatible values` })
  return null
}

function validateVec2(value: unknown, path: string, issues: PlaceManifestIssue[]): PlaceVec2 | null {
  if (!Array.isArray(value) || value.length !== 2 || !isFiniteNum(value[0]) || !isFiniteNum(value[1])) {
    issues.push({ path, message: `got ${fmtVal(value)}; expected a 2-tuple of finite numbers [x, z]` })
    return null
  }
  return [value[0], value[1]]
}

function validateVec3(value: unknown, path: string, issues: PlaceManifestIssue[]): PlaceVec3 | null {
  if (
    !Array.isArray(value) ||
    value.length !== 3 ||
    !isFiniteNum(value[0]) ||
    !isFiniteNum(value[1]) ||
    !isFiniteNum(value[2])
  ) {
    issues.push({ path, message: `got ${fmtVal(value)}; expected a 3-tuple of finite numbers [x, y, z]` })
    return null
  }
  return [value[0], value[1], value[2]]
}

function validateFiniteRange(
  value: unknown,
  path: string,
  min: number,
  max: number,
  issues: PlaceManifestIssue[],
  exclusiveMax = false,
): number | null {
  const inRange = isFiniteNum(value) && value >= min && (exclusiveMax ? value < max : value <= max)
  if (!inRange) {
    const bracket = exclusiveMax ? `[${min}, ${max})` : `[${min}, ${max}]`
    issues.push({ path, message: `got ${fmtVal(value)}; expected a finite number in ${bracket}` })
    return null
  }
  return value
}

function validatePackPointer(value: unknown, path: string, issues: PlaceManifestIssue[]): PlacePackPointer | null {
  if (!isPlainRecord(value)) {
    issues.push({ path, message: `got ${fmtVal(value)}; expected an object { uri, format?, integrity? }` })
    return null
  }
  for (const key of Object.keys(value)) {
    if (key !== 'uri' && key !== 'format' && key !== 'integrity') {
      issues.push({ path: `${path}.${key}`, message: `unexpected pack pointer key "${key}"; allowed keys are uri, format, integrity` })
    }
  }
  let ok = true
  let uri = ''
  if (typeof value.uri !== 'string') {
    issues.push({ path: `${path}.uri`, message: `got ${fmtVal(value.uri)}; expected a non-empty URI string` })
    ok = false
  } else {
    const check = isSafeUri(value.uri)
    if (!check.ok) {
      issues.push({ path: `${path}.uri`, message: `${fmtVal(value.uri)} ${check.reason}` })
      ok = false
    } else {
      uri = value.uri
    }
  }
  let format: string | undefined
  if (value.format !== undefined) {
    if (typeof value.format !== 'string' || value.format.trim().length === 0) {
      issues.push({ path: `${path}.format`, message: `got ${fmtVal(value.format)}; expected a non-empty format string` })
      ok = false
    } else {
      format = value.format
    }
  }
  let integrity: string | undefined
  if (value.integrity !== undefined) {
    if (typeof value.integrity !== 'string' || value.integrity.trim().length === 0) {
      issues.push({ path: `${path}.integrity`, message: `got ${fmtVal(value.integrity)}; expected a non-empty integrity digest string` })
      ok = false
    } else {
      integrity = value.integrity
    }
  }
  if (!ok) return null
  return {
    uri,
    ...(format !== undefined ? { format } : {}),
    ...(integrity !== undefined ? { integrity } : {}),
  }
}

function validateOrigin(value: unknown, issues: PlaceManifestIssue[]): PlaceOrigin | null {
  if (!isPlainRecord(value)) {
    issues.push({ path: 'origin', message: `got ${fmtVal(value)}; expected an object { local, geo, projection, cellSizeM? }` })
    return null
  }
  for (const key of Object.keys(value)) {
    if (key !== 'local' && key !== 'geo' && key !== 'projection' && key !== 'cellSizeM') {
      issues.push({ path: `origin.${key}`, message: `unexpected key "${key}"; allowed keys are local, geo, projection, cellSizeM` })
    }
  }
  const local = validateVec3(value.local, 'origin.local', issues)

  let geo: PlaceGeoAnchor | null = null
  if (!isPlainRecord(value.geo)) {
    issues.push({ path: 'origin.geo', message: `got ${fmtVal(value.geo)}; expected an object { lat, lon, elevationM? }` })
  } else {
    for (const key of Object.keys(value.geo)) {
      if (key !== 'lat' && key !== 'lon' && key !== 'elevationM') {
        issues.push({ path: `origin.geo.${key}`, message: `unexpected key "${key}"; allowed keys are lat, lon, elevationM` })
      }
    }
    const lat = validateFiniteRange(value.geo.lat, 'origin.geo.lat', -90, 90, issues)
    const lon = validateFiniteRange(value.geo.lon, 'origin.geo.lon', -180, 180, issues)
    let elevationM = 0
    if (value.geo.elevationM !== undefined) {
      if (!isFiniteNum(value.geo.elevationM)) {
        issues.push({ path: 'origin.geo.elevationM', message: `got ${fmtVal(value.geo.elevationM)}; expected a finite elevation in meters` })
      } else {
        elevationM = value.geo.elevationM
      }
    }
    if (lat !== null && lon !== null) geo = { lat, lon, elevationM }
  }

  let projection: GeoProjectionSpec | null = null
  if (!isPlainRecord(value.projection)) {
    issues.push({
      path: 'origin.projection',
      message: `got ${fmtVal(value.projection)}; expected an object with kind "local-tangent" | "utm" | "web-mercator" | "synthetic"`,
    })
  } else {
    const p = value.projection
    const checkDatum = (datum: unknown, path: string): 'WGS84' | undefined => {
      if (datum === undefined) return undefined
      if (datum !== 'WGS84') {
        issues.push({ path, message: `got ${fmtVal(datum)}; expected "WGS84"` })
        return undefined
      }
      return 'WGS84'
    }
    switch (p.kind) {
      case 'local-tangent': {
        for (const k of Object.keys(p)) {
          if (k !== 'kind' && k !== 'datum') {
            issues.push({ path: `origin.projection.${k}`, message: `unexpected key "${k}" for local-tangent projection` })
          }
        }
        const datum = checkDatum(p.datum, 'origin.projection.datum')
        projection = { kind: 'local-tangent', ...(datum ? { datum } : {}) }
        break
      }
      case 'utm': {
        for (const k of Object.keys(p)) {
          if (k !== 'kind' && k !== 'zone' && k !== 'hemisphere' && k !== 'offsetM' && k !== 'datum') {
            issues.push({ path: `origin.projection.${k}`, message: `unexpected key "${k}" for utm projection` })
          }
        }
        const zoneOk = typeof p.zone === 'number' && Number.isInteger(p.zone) && p.zone >= 1 && p.zone <= 60
        if (!zoneOk) {
          issues.push({ path: 'origin.projection.zone', message: `got ${fmtVal(p.zone)}; expected an integer UTM zone in 1..60` })
        }
        const hemiOk = p.hemisphere === 'N' || p.hemisphere === 'S'
        if (!hemiOk) {
          issues.push({ path: 'origin.projection.hemisphere', message: `got ${fmtVal(p.hemisphere)}; expected "N" or "S"` })
        }
        const offsetM = validateVec2(p.offsetM, 'origin.projection.offsetM', issues)
        const datum = checkDatum(p.datum, 'origin.projection.datum')
        if (zoneOk && hemiOk && offsetM) {
          projection = {
            kind: 'utm',
            zone: p.zone as number,
            hemisphere: p.hemisphere as 'N' | 'S',
            offsetM,
            ...(datum ? { datum } : {}),
          }
        }
        break
      }
      case 'web-mercator': {
        for (const k of Object.keys(p)) {
          if (k !== 'kind' && k !== 'offsetM' && k !== 'datum') {
            issues.push({ path: `origin.projection.${k}`, message: `unexpected key "${k}" for web-mercator projection` })
          }
        }
        const offsetM = validateVec2(p.offsetM, 'origin.projection.offsetM', issues)
        const datum = checkDatum(p.datum, 'origin.projection.datum')
        if (offsetM) {
          projection = { kind: 'web-mercator', offsetM, ...(datum ? { datum } : {}) }
        }
        break
      }
      case 'synthetic': {
        for (const k of Object.keys(p)) {
          if (k !== 'kind' && k !== 'metersPerUnit') {
            issues.push({ path: `origin.projection.${k}`, message: `unexpected key "${k}" for synthetic projection` })
          }
        }
        if (!isFiniteNum(p.metersPerUnit) || p.metersPerUnit <= 0) {
          issues.push({
            path: 'origin.projection.metersPerUnit',
            message: `got ${fmtVal(p.metersPerUnit)}; expected a finite positive number > 0`,
          })
        } else {
          projection = { kind: 'synthetic', metersPerUnit: p.metersPerUnit }
        }
        break
      }
      default:
        issues.push({
          path: 'origin.projection.kind',
          message: `got ${fmtVal(p.kind)}; expected "local-tangent", "utm", "web-mercator", or "synthetic"`,
        })
    }
  }

  let cellSizeM = DEFAULT_CELL_SIZE_M
  if (value.cellSizeM !== undefined) {
    if (!isFiniteNum(value.cellSizeM) || value.cellSizeM <= 0) {
      issues.push({
        path: 'origin.cellSizeM',
        message: `got ${fmtVal(value.cellSizeM)}; expected a finite positive voxel cell size in meters (e.g. 0.1)`,
      })
    } else {
      cellSizeM = value.cellSizeM
    }
  }

  if (!local || !geo || !projection) return null
  return { local, geo, projection, cellSizeM }
}

function validateWeather(value: unknown, issues: PlaceManifestIssue[]): PlaceWeatherConfig | null {
  if (!isPlainRecord(value)) {
    issues.push({
      path: 'weather',
      message: `got ${fmtVal(value)}; expected an object with kind "static" | "http-observation" | "custom"`,
    })
    return null
  }
  switch (value.kind) {
    case 'static': {
      for (const k of Object.keys(value)) {
        if (k !== 'kind' && k !== 'condition' && k !== 'hour' && k !== 'temperatureC' && k !== 'windSpeedMps' && k !== 'windDirDeg') {
          issues.push({ path: `weather.${k}`, message: `unexpected key "${k}" for static weather config` })
        }
      }
      const condOk = typeof value.condition === 'string' && WEATHER_SET.has(value.condition)
      if (!condOk) {
        issues.push({
          path: 'weather.condition',
          message: `got ${fmtVal(value.condition)}; expected one of ${WEATHER_CONDITIONS.join(', ')}`,
        })
      }
      let hour: number | undefined
      if (value.hour !== undefined) {
        const h = validateFiniteRange(value.hour, 'weather.hour', 0, 24, issues, true)
        if (h !== null) hour = h
      }
      let temperatureC: number | undefined
      if (value.temperatureC !== undefined) {
        const t = validateFiniteRange(value.temperatureC, 'weather.temperatureC', -100, 70, issues)
        if (t !== null) temperatureC = t
      }
      let windSpeedMps: number | undefined
      if (value.windSpeedMps !== undefined) {
        if (!isFiniteNum(value.windSpeedMps) || value.windSpeedMps < 0) {
          issues.push({ path: 'weather.windSpeedMps', message: `got ${fmtVal(value.windSpeedMps)}; expected a finite number >= 0` })
        } else {
          windSpeedMps = value.windSpeedMps
        }
      }
      let windDirDeg: number | undefined
      if (value.windDirDeg !== undefined) {
        const d = validateFiniteRange(value.windDirDeg, 'weather.windDirDeg', 0, 360, issues, true)
        if (d !== null) windDirDeg = d
      }
      if (!condOk) return null
      return {
        kind: 'static',
        condition: value.condition as WeatherCondition,
        ...(hour !== undefined ? { hour } : {}),
        ...(temperatureC !== undefined ? { temperatureC } : {}),
        ...(windSpeedMps !== undefined ? { windSpeedMps } : {}),
        ...(windDirDeg !== undefined ? { windDirDeg } : {}),
      }
    }
    case 'http-observation': {
      for (const k of Object.keys(value)) {
        if (k !== 'kind' && k !== 'endpoint' && k !== 'pollIntervalSec' && k !== 'stationId' && k !== 'fallback') {
          issues.push({ path: `weather.${k}`, message: `unexpected key "${k}" for http-observation weather config` })
        }
      }
      let ok = true
      let endpoint = ''
      if (typeof value.endpoint !== 'string') {
        issues.push({ path: 'weather.endpoint', message: `got ${fmtVal(value.endpoint)}; expected a non-empty endpoint URI string` })
        ok = false
      } else {
        const check = isSafeUri(value.endpoint)
        if (!check.ok) {
          issues.push({ path: 'weather.endpoint', message: `${fmtVal(value.endpoint)} ${check.reason}` })
          ok = false
        } else {
          endpoint = value.endpoint
        }
      }
      let pollIntervalSec = 0
      if (!isFiniteNum(value.pollIntervalSec) || value.pollIntervalSec <= 0) {
        issues.push({
          path: 'weather.pollIntervalSec',
          message: `got ${fmtVal(value.pollIntervalSec)}; expected a finite positive interval in seconds`,
        })
        ok = false
      } else {
        pollIntervalSec = value.pollIntervalSec
      }
      let stationId: string | undefined
      if (value.stationId !== undefined) {
        if (typeof value.stationId !== 'string' || value.stationId.trim().length === 0) {
          issues.push({ path: 'weather.stationId', message: `got ${fmtVal(value.stationId)}; expected a non-empty station identifier` })
          ok = false
        } else {
          stationId = value.stationId
        }
      }
      const fallbackOk = typeof value.fallback === 'string' && WEATHER_SET.has(value.fallback)
      if (!fallbackOk) {
        issues.push({
          path: 'weather.fallback',
          message: `got ${fmtVal(value.fallback)}; expected one of ${WEATHER_CONDITIONS.join(', ')}`,
        })
        ok = false
      }
      if (!ok) return null
      return {
        kind: 'http-observation',
        endpoint,
        pollIntervalSec,
        ...(stationId !== undefined ? { stationId } : {}),
        fallback: value.fallback as WeatherCondition,
      }
    }
    case 'custom': {
      for (const k of Object.keys(value)) {
        if (k !== 'kind' && k !== 'adapterId' && k !== 'fallback' && k !== 'params') {
          issues.push({ path: `weather.${k}`, message: `unexpected key "${k}" for custom weather config` })
        }
      }
      let ok = true
      if (!isValidSlug(value.adapterId)) {
        issues.push({
          path: 'weather.adapterId',
          message: `got ${fmtVal(value.adapterId)}; expected a lowercase slug matching ${SLUG_RE}`,
        })
        ok = false
      }
      const fallbackOk = typeof value.fallback === 'string' && WEATHER_SET.has(value.fallback)
      if (!fallbackOk) {
        issues.push({
          path: 'weather.fallback',
          message: `got ${fmtVal(value.fallback)}; expected one of ${WEATHER_CONDITIONS.join(', ')}`,
        })
        ok = false
      }
      let params: Record<string, string | number | boolean> | undefined
      if (value.params !== undefined) {
        if (!isPlainRecord(value.params)) {
          issues.push({ path: 'weather.params', message: `got ${fmtVal(value.params)}; expected a plain object of primitive params` })
          ok = false
        } else {
          params = {}
          for (const [k, v] of Object.entries(value.params)) {
            if (typeof v === 'string' || typeof v === 'boolean' || isFiniteNum(v)) {
              params[k] = v
            } else {
              issues.push({
                path: `weather.params.${k}`,
                message: `got ${fmtVal(v)}; expected a string, boolean, or finite number`,
              })
              ok = false
            }
          }
        }
      }
      if (!ok) return null
      return {
        kind: 'custom',
        adapterId: value.adapterId as string,
        fallback: value.fallback as WeatherCondition,
        ...(params !== undefined ? { params } : {}),
      }
    }
    default:
      issues.push({
        path: 'weather.kind',
        message: `got ${fmtVal(value.kind)}; expected "static", "http-observation", or "custom"`,
      })
      return null
  }
}

function validateElevationBounds(
  obj: Record<string, unknown>,
  prefix: string,
  issues: PlaceManifestIssue[],
): { readonly minY?: number; readonly maxY?: number } {
  let minY: number | undefined
  let maxY: number | undefined
  if (obj.minY !== undefined) {
    if (!isFiniteNum(obj.minY)) {
      issues.push({ path: `${prefix}.minY`, message: `got ${fmtVal(obj.minY)}; expected a finite elevation in meters` })
    } else {
      minY = obj.minY
    }
  }
  if (obj.maxY !== undefined) {
    if (!isFiniteNum(obj.maxY)) {
      issues.push({ path: `${prefix}.maxY`, message: `got ${fmtVal(obj.maxY)}; expected a finite elevation in meters` })
    } else {
      maxY = obj.maxY
    }
  }
  if (minY !== undefined && maxY !== undefined && maxY <= minY) {
    issues.push({
      path: `${prefix}.maxY`,
      message: `got maxY=${maxY} <= minY=${minY}; maxY must be strictly greater than minY`,
    })
  }
  return {
    ...(minY !== undefined ? { minY } : {}),
    ...(maxY !== undefined ? { maxY } : {}),
  }
}

function validateBboxBounds(value: unknown, issues: PlaceManifestIssue[]): PlaceBboxBounds | null {
  if (!isPlainRecord(value)) {
    issues.push({ path: 'bounds', message: `got ${fmtVal(value)}; expected an object { minX, maxX, minZ, maxZ, minY?, maxY? }` })
    return null
  }
  for (const k of Object.keys(value)) {
    if (k !== 'minX' && k !== 'maxX' && k !== 'minZ' && k !== 'maxZ' && k !== 'minY' && k !== 'maxY') {
      issues.push({ path: `bounds.${k}`, message: `unexpected key "${k}" in bounds` })
    }
  }
  const minX = isFiniteNum(value.minX) ? value.minX : null
  const maxX = isFiniteNum(value.maxX) ? value.maxX : null
  const minZ = isFiniteNum(value.minZ) ? value.minZ : null
  const maxZ = isFiniteNum(value.maxZ) ? value.maxZ : null
  if (minX === null) issues.push({ path: 'bounds.minX', message: `got ${fmtVal(value.minX)}; expected a finite number` })
  if (maxX === null) issues.push({ path: 'bounds.maxX', message: `got ${fmtVal(value.maxX)}; expected a finite number` })
  if (minZ === null) issues.push({ path: 'bounds.minZ', message: `got ${fmtVal(value.minZ)}; expected a finite number` })
  if (maxZ === null) issues.push({ path: 'bounds.maxZ', message: `got ${fmtVal(value.maxZ)}; expected a finite number` })
  if (minX !== null && maxX !== null && maxX <= minX) {
    issues.push({ path: 'bounds.maxX', message: `got maxX=${maxX} <= minX=${minX}; maxX must be strictly greater than minX` })
  }
  if (minZ !== null && maxZ !== null && maxZ <= minZ) {
    issues.push({ path: 'bounds.maxZ', message: `got maxZ=${maxZ} <= minZ=${minZ}; maxZ must be strictly greater than minZ` })
  }
  const y = validateElevationBounds(value, 'bounds', issues)
  if (minX === null || maxX === null || minZ === null || maxZ === null || maxX <= minX || maxZ <= minZ) {
    return null
  }
  return { minX, maxX, minZ, maxZ, ...y }
}

function validateCorridor(value: unknown, issues: PlaceManifestIssue[]): PlaceCorridorGeometry | null {
  if (!isPlainRecord(value)) {
    issues.push({
      path: 'corridor',
      message: `got ${fmtVal(value)}; expected an object { centerline, playableHalfWidthM, vistaRadiusM, floatingOriginChunkM?, minY?, maxY? }`,
    })
    return null
  }
  for (const k of Object.keys(value)) {
    if (
      k !== 'centerline' &&
      k !== 'playableHalfWidthM' &&
      k !== 'vistaRadiusM' &&
      k !== 'floatingOriginChunkM' &&
      k !== 'minY' &&
      k !== 'maxY'
    ) {
      issues.push({ path: `corridor.${k}`, message: `unexpected key "${k}" in corridor` })
    }
  }

  let centerline: PlaceVec2[] | null = null
  if (!Array.isArray(value.centerline) || value.centerline.length < 2) {
    issues.push({
      path: 'corridor.centerline',
      message: `got ${fmtVal(value.centerline)}; expected an array of at least 2 [x, z] waypoints in local meters`,
    })
  } else {
    const pts: PlaceVec2[] = []
    let allValid = true
    for (let i = 0; i < value.centerline.length; i++) {
      const pt = validateVec2(value.centerline[i], `corridor.centerline[${i}]`, issues)
      if (!pt) allValid = false
      else pts.push(pt)
    }
    if (allValid) {
      let totalLen = 0
      for (let i = 1; i < pts.length; i++) {
        totalLen += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1])
      }
      if (totalLen <= 0) {
        issues.push({
          path: 'corridor.centerline',
          message: 'polyline has zero total length; provide at least two distinct [x, z] waypoints',
        })
      } else {
        centerline = pts
      }
    }
  }

  const halfWidthOk = isFiniteNum(value.playableHalfWidthM) && value.playableHalfWidthM > 0
  if (!halfWidthOk) {
    issues.push({
      path: 'corridor.playableHalfWidthM',
      message: `got ${fmtVal(value.playableHalfWidthM)}; expected a finite positive width in meters`,
    })
  }
  const vistaOk = isFiniteNum(value.vistaRadiusM) && value.vistaRadiusM > 0
  if (!vistaOk) {
    issues.push({
      path: 'corridor.vistaRadiusM',
      message: `got ${fmtVal(value.vistaRadiusM)}; expected a finite positive vista radius in meters`,
    })
  } else if (halfWidthOk && (value.vistaRadiusM as number) < (value.playableHalfWidthM as number)) {
    issues.push({
      path: 'corridor.vistaRadiusM',
      message: `got vistaRadiusM=${value.vistaRadiusM} < playableHalfWidthM=${value.playableHalfWidthM}; vistaRadiusM must be >= playableHalfWidthM`,
    })
  }

  let floatingOriginChunkM: number | undefined
  if (value.floatingOriginChunkM !== undefined) {
    if (!isFiniteNum(value.floatingOriginChunkM) || value.floatingOriginChunkM <= 0) {
      issues.push({
        path: 'corridor.floatingOriginChunkM',
        message: `got ${fmtVal(value.floatingOriginChunkM)}; expected a finite positive distance in meters`,
      })
    } else {
      floatingOriginChunkM = value.floatingOriginChunkM
    }
  }

  const y = validateElevationBounds(value, 'corridor', issues)
  if (!centerline || !halfWidthOk || !vistaOk || (value.vistaRadiusM as number) < (value.playableHalfWidthM as number)) {
    return null
  }
  return {
    centerline,
    playableHalfWidthM: value.playableHalfWidthM as number,
    vistaRadiusM: value.vistaRadiusM as number,
    ...(floatingOriginChunkM !== undefined ? { floatingOriginChunkM } : {}),
    ...y,
  }
}

function validateSlugList(value: unknown, path: string, issues: PlaceManifestIssue[]): string[] | null {
  if (!Array.isArray(value)) {
    issues.push({ path, message: `got ${fmtVal(value)}; expected an array of unique lowercase slug strings` })
    return null
  }
  const out: string[] = []
  const seen = new Set<string>()
  for (let i = 0; i < value.length; i++) {
    const item = value[i]
    if (!isValidSlug(item)) {
      issues.push({ path: `${path}[${i}]`, message: `got ${fmtVal(item)}; expected a lowercase slug matching ${SLUG_RE}` })
      continue
    }
    if (seen.has(item)) {
      issues.push({ path: `${path}[${i}]`, message: `duplicate identifier "${item}" in ${path}` })
      continue
    }
    seen.add(item)
    out.push(item)
  }
  return out
}

function validateActivityProfile(value: unknown, issues: PlaceManifestIssue[]): PlaceActivityProfile | null {
  if (!isPlainRecord(value)) {
    issues.push({
      path: 'activityProfile',
      message: `got ${fmtVal(value)}; expected an object { preset, trafficDensity, pedestrianDensity, policePresence, parkedVehicleDensity?, loops }`,
    })
    return null
  }
  for (const k of Object.keys(value)) {
    if (
      k !== 'preset' &&
      k !== 'trafficDensity' &&
      k !== 'pedestrianDensity' &&
      k !== 'policePresence' &&
      k !== 'parkedVehicleDensity' &&
      k !== 'loops'
    ) {
      issues.push({ path: `activityProfile.${k}`, message: `unexpected key "${k}" in activityProfile` })
    }
  }
  const presetOk = typeof value.preset === 'string' && PRESET_SET.has(value.preset)
  if (!presetOk) {
    issues.push({
      path: 'activityProfile.preset',
      message: `got ${fmtVal(value.preset)}; expected one of ${ACTIVITY_PRESET_NAMES.join(', ')}`,
    })
  }
  const trafficDensity = validateFiniteRange(value.trafficDensity, 'activityProfile.trafficDensity', 0, MAX_ACTIVITY_DENSITY, issues)
  const pedestrianDensity = validateFiniteRange(
    value.pedestrianDensity,
    'activityProfile.pedestrianDensity',
    0,
    MAX_ACTIVITY_DENSITY,
    issues,
  )
  const policePresence = validateFiniteRange(value.policePresence, 'activityProfile.policePresence', 0, MAX_ACTIVITY_DENSITY, issues)
  let parkedVehicleDensity: number | undefined
  if (value.parkedVehicleDensity !== undefined) {
    const p = validateFiniteRange(
      value.parkedVehicleDensity,
      'activityProfile.parkedVehicleDensity',
      0,
      MAX_ACTIVITY_DENSITY,
      issues,
    )
    if (p !== null) parkedVehicleDensity = p
  }
  const loops = validateSlugList(value.loops, 'activityProfile.loops', issues)

  if (!presetOk || trafficDensity === null || pedestrianDensity === null || policePresence === null || !loops) {
    return null
  }
  return {
    preset: value.preset as ActivityPreset,
    trafficDensity,
    pedestrianDensity,
    policePresence,
    ...(parkedVehicleDensity !== undefined ? { parkedVehicleDensity } : {}),
    loops,
  }
}

function validatePacks(value: unknown, issues: PlaceManifestIssue[]): PlaceDataPacks | null {
  if (!isPlainRecord(value)) {
    issues.push({ path: 'packs', message: `got ${fmtVal(value)}; expected an object with at least a "world" pack pointer` })
    return null
  }
  for (const k of Object.keys(value)) {
    if (!KNOWN_PACK_KEYS.has(k)) {
      issues.push({
        path: `packs.${k}`,
        message: `unexpected pack key "${k}"; use one of world, far, roads, landmarks, furniture, audio, or place custom packs under packs.extra`,
      })
    }
  }
  const world = validatePackPointer(value.world, 'packs.world', issues)
  const far = value.far !== undefined ? validatePackPointer(value.far, 'packs.far', issues) ?? undefined : undefined
  const roads = value.roads !== undefined ? validatePackPointer(value.roads, 'packs.roads', issues) ?? undefined : undefined
  const landmarks =
    value.landmarks !== undefined ? validatePackPointer(value.landmarks, 'packs.landmarks', issues) ?? undefined : undefined
  const furniture =
    value.furniture !== undefined ? validatePackPointer(value.furniture, 'packs.furniture', issues) ?? undefined : undefined
  const audio = value.audio !== undefined ? validatePackPointer(value.audio, 'packs.audio', issues) ?? undefined : undefined

  let extra: Record<string, PlacePackPointer> | undefined
  if (value.extra !== undefined) {
    if (!isPlainRecord(value.extra)) {
      issues.push({ path: 'packs.extra', message: `got ${fmtVal(value.extra)}; expected a plain object mapping slug keys to pack pointers` })
    } else {
      extra = {}
      for (const [k, v] of Object.entries(value.extra)) {
        if (!isValidSlug(k)) {
          issues.push({ path: `packs.extra.${k}`, message: `pack key "${k}" must be a lowercase slug matching ${SLUG_RE}` })
          continue
        }
        const ptr = validatePackPointer(v, `packs.extra.${k}`, issues)
        if (ptr) extra[k] = ptr
      }
    }
  }

  if (!world) return null
  return {
    world,
    ...(far !== undefined ? { far } : {}),
    ...(roads !== undefined ? { roads } : {}),
    ...(landmarks !== undefined ? { landmarks } : {}),
    ...(furniture !== undefined ? { furniture } : {}),
    ...(audio !== undefined ? { audio } : {}),
    ...(extra !== undefined ? { extra } : {}),
  }
}

function validateSpawns(value: unknown, issues: PlaceManifestIssue[]): PlaceSpawnPoint[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) {
    issues.push({ path: 'spawns', message: `got ${fmtVal(value)}; expected an array of spawn point objects` })
    return undefined
  }
  const out: PlaceSpawnPoint[] = []
  const seenIds = new Set<string>()
  for (let i = 0; i < value.length; i++) {
    const raw = value[i]
    const p = `spawns[${i}]`
    if (!isPlainRecord(raw)) {
      issues.push({ path: p, message: `got ${fmtVal(raw)}; expected an object { id, position, yawRad, name?, kind? }` })
      continue
    }
    for (const k of Object.keys(raw)) {
      if (k !== 'id' && k !== 'name' && k !== 'position' && k !== 'yawRad' && k !== 'kind') {
        issues.push({ path: `${p}.${k}`, message: `unexpected key "${k}" on spawn point` })
      }
    }
    let validId: string | null = null
    if (!isValidSlug(raw.id)) {
      issues.push({ path: `${p}.id`, message: `got ${fmtVal(raw.id)}; expected a lowercase slug matching ${SLUG_RE}` })
    } else if (seenIds.has(raw.id)) {
      issues.push({ path: `${p}.id`, message: `duplicate spawn id "${raw.id}"` })
    } else {
      seenIds.add(raw.id)
      validId = raw.id
    }
    const position = validateVec3(raw.position, `${p}.position`, issues)
    const yawOk = isFiniteNum(raw.yawRad)
    if (!yawOk) {
      issues.push({ path: `${p}.yawRad`, message: `got ${fmtVal(raw.yawRad)}; expected a finite heading in radians` })
    }
    let name: string | undefined
    if (raw.name !== undefined) {
      if (typeof raw.name !== 'string' || raw.name.trim().length === 0) {
        issues.push({ path: `${p}.name`, message: `got ${fmtVal(raw.name)}; expected a non-empty string` })
      } else {
        name = raw.name.trim()
      }
    }
    let kind: string | undefined
    if (raw.kind !== undefined) {
      if (!isValidSlug(raw.kind)) {
        issues.push({ path: `${p}.kind`, message: `got ${fmtVal(raw.kind)}; expected a lowercase slug matching ${SLUG_RE}` })
      } else {
        kind = raw.kind
      }
    }
    if (validId !== null && position && yawOk) {
      out.push({
        id: validId,
        position,
        yawRad: raw.yawRad as number,
        ...(name !== undefined ? { name } : {}),
        ...(kind !== undefined ? { kind } : {}),
      })
    }
  }
  return out
}

function validateIntro(
  value: unknown,
  spawns: readonly PlaceSpawnPoint[] | undefined,
  issues: PlaceManifestIssue[],
): PlaceIntroConfig | undefined {
  if (value === undefined) return undefined
  if (!isPlainRecord(value)) {
    issues.push({ path: 'intro', message: `got ${fmtVal(value)}; expected an object { enabled, scriptId?, spawnId?, startHour?, weather? }` })
    return undefined
  }
  for (const k of Object.keys(value)) {
    if (k !== 'enabled' && k !== 'scriptId' && k !== 'spawnId' && k !== 'startHour' && k !== 'weather') {
      issues.push({ path: `intro.${k}`, message: `unexpected key "${k}" in intro config` })
    }
  }
  if (typeof value.enabled !== 'boolean') {
    issues.push({ path: 'intro.enabled', message: `got ${fmtVal(value.enabled)}; expected a boolean` })
  }
  let scriptId: string | undefined
  if (value.scriptId !== undefined) {
    if (!isValidSlug(value.scriptId)) {
      issues.push({ path: 'intro.scriptId', message: `got ${fmtVal(value.scriptId)}; expected a lowercase slug matching ${SLUG_RE}` })
    } else {
      scriptId = value.scriptId
    }
  }
  let spawnId: string | undefined
  if (value.spawnId !== undefined) {
    if (!isValidSlug(value.spawnId)) {
      issues.push({ path: 'intro.spawnId', message: `got ${fmtVal(value.spawnId)}; expected a lowercase slug matching ${SLUG_RE}` })
    } else {
      spawnId = value.spawnId
      if (!spawns?.some((s) => s.id === spawnId)) {
        issues.push({
          path: 'intro.spawnId',
          message: `references spawn "${spawnId}", which is not defined in spawns (${spawns?.map((s) => s.id).join(', ') || 'none'})`,
        })
      }
    }
  }
  let startHour: number | undefined
  if (value.startHour !== undefined) {
    const h = validateFiniteRange(value.startHour, 'intro.startHour', 0, 24, issues, true)
    if (h !== null) startHour = h
  }
  let weather: WeatherCondition | undefined
  if (value.weather !== undefined) {
    if (typeof value.weather !== 'string' || !WEATHER_SET.has(value.weather)) {
      issues.push({
        path: 'intro.weather',
        message: `got ${fmtVal(value.weather)}; expected one of ${WEATHER_CONDITIONS.join(', ')}`,
      })
    } else {
      weather = value.weather as WeatherCondition
    }
  }
  if (typeof value.enabled !== 'boolean') return undefined
  return {
    enabled: value.enabled,
    ...(scriptId !== undefined ? { scriptId } : {}),
    ...(spawnId !== undefined ? { spawnId } : {}),
    ...(startHour !== undefined ? { startHour } : {}),
    ...(weather !== undefined ? { weather } : {}),
  }
}

/**
 * Validates untrusted JSON / unknown data into a typed, immutable `PlaceManifest`.
 * Never throws; collects all schema and semantic issues in a single pass.
 */
export function validatePlaceManifest(input: unknown): PlaceManifestValidationResult {
  const issues: PlaceManifestIssue[] = []
  if (!isPlainRecord(input)) {
    issues.push({ path: '$', message: `got ${fmtVal(input)}; expected a JSON object matching PlaceManifest v${PLACE_MANIFEST_SCHEMA_VERSION}` })
    return { ok: false, value: null, issues }
  }

  for (const key of Object.keys(input)) {
    if (!KNOWN_TOP_LEVEL_KEYS.has(key)) {
      issues.push({
        path: key,
        message: `unexpected top-level key "${key}"; check spelling or place game-specific metadata under "extensions"`,
      })
    }
  }

  if (input.schemaVersion !== PLACE_MANIFEST_SCHEMA_VERSION) {
    issues.push({
      path: 'schemaVersion',
      message: `got ${fmtVal(input.schemaVersion)}; expected schemaVersion ${PLACE_MANIFEST_SCHEMA_VERSION}`,
    })
  }

  if (!isValidSlug(input.id)) {
    issues.push({
      path: 'id',
      message: `got ${fmtVal(input.id)}; expected a lowercase slug matching ${SLUG_RE} (1..64 chars)`,
    })
  }

  let name = ''
  if (typeof input.name !== 'string' || input.name.trim().length === 0 || input.name.trim().length > MAX_NAME_LEN) {
    issues.push({
      path: 'name',
      message: `got ${fmtVal(input.name)}; expected a non-empty display name (1..${MAX_NAME_LEN} chars)`,
    })
  } else {
    name = input.name.trim()
  }

  const shape = input.shape
  let bounds: PlaceBboxBounds | null = null
  let corridor: PlaceCorridorGeometry | null = null
  if (shape === 'bbox') {
    bounds = validateBboxBounds(input.bounds, issues)
    if (input.corridor !== undefined) {
      issues.push({
        path: 'corridor',
        message: 'corridor geometry is not allowed when shape is "bbox"; remove "corridor" or set shape to "corridor"',
      })
    }
  } else if (shape === 'corridor') {
    corridor = validateCorridor(input.corridor, issues)
    if (input.bounds !== undefined) {
      issues.push({
        path: 'bounds',
        message: 'bbox bounds are not allowed when shape is "corridor"; remove "bounds" or set shape to "bbox"',
      })
    }
  } else {
    issues.push({
      path: 'shape',
      message: `got ${fmtVal(shape)}; expected "bbox" or "corridor"`,
    })
  }

  const origin = validateOrigin(input.origin, issues)

  let timezone = ''
  if (typeof input.timezone !== 'string' || !isValidIanaTimezone(input.timezone)) {
    issues.push({
      path: 'timezone',
      message: `got ${fmtVal(input.timezone)}; expected a valid IANA timezone identifier (e.g. "UTC", "Europe/London", "Asia/Tokyo")`,
    })
  } else {
    timezone = input.timezone
  }

  const weather = validateWeather(input.weather, issues)

  if (input.drivingSide !== 'right' && input.drivingSide !== 'left') {
    issues.push({
      path: 'drivingSide',
      message: `got ${fmtVal(input.drivingSide)}; expected "right" or "left"`,
    })
  }

  if (input.speedUnit !== 'mph' && input.speedUnit !== 'kmh') {
    issues.push({
      path: 'speedUnit',
      message: `got ${fmtVal(input.speedUnit)}; expected "mph" or "kmh"`,
    })
  }

  if (!isValidSlug(input.naturalBiome)) {
    issues.push({
      path: 'naturalBiome',
      message: `got ${fmtVal(input.naturalBiome)}; expected a lowercase biome pack slug matching ${SLUG_RE}`,
    })
  }

  if (!isValidSlug(input.builtBiome)) {
    issues.push({
      path: 'builtBiome',
      message: `got ${fmtVal(input.builtBiome)}; expected a lowercase biome pack slug matching ${SLUG_RE}`,
    })
  }

  let secondaryBiomes: PlaceSecondaryBiomes | undefined
  if (input.secondaryBiomes !== undefined) {
    if (!isPlainRecord(input.secondaryBiomes)) {
      issues.push({
        path: 'secondaryBiomes',
        message: `got ${fmtVal(input.secondaryBiomes)}; expected an object { natural?: string[], built?: string[] }`,
      })
    } else {
      for (const k of Object.keys(input.secondaryBiomes)) {
        if (k !== 'natural' && k !== 'built') {
          issues.push({ path: `secondaryBiomes.${k}`, message: `unexpected key "${k}"; allowed keys are natural, built` })
        }
      }
      const natural =
        input.secondaryBiomes.natural !== undefined
          ? validateSlugList(input.secondaryBiomes.natural, 'secondaryBiomes.natural', issues) ?? undefined
          : undefined
      const built =
        input.secondaryBiomes.built !== undefined
          ? validateSlugList(input.secondaryBiomes.built, 'secondaryBiomes.built', issues) ?? undefined
          : undefined
      secondaryBiomes = {
        ...(natural !== undefined ? { natural } : {}),
        ...(built !== undefined ? { built } : {}),
      }
    }
  }

  const activityProfile = validateActivityProfile(input.activityProfile, issues)
  const packs = validatePacks(input.packs, issues)
  const spawns = validateSpawns(input.spawns, issues)
  const intro = validateIntro(input.intro, spawns, issues)

  let extensions: Readonly<Record<string, unknown>> | undefined
  if (input.extensions !== undefined) {
    if (!isPlainRecord(input.extensions)) {
      issues.push({ path: 'extensions', message: `got ${fmtVal(input.extensions)}; expected a plain JSON object` })
    } else {
      const cloned = cloneJsonValue(input.extensions, 'extensions', issues, new Set())
      if (isPlainRecord(cloned)) extensions = cloned
    }
  }

  if (issues.length > 0 || !origin || !weather || !activityProfile || !packs) {
    return { ok: false, value: null, issues }
  }

  const base: PlaceManifestBase = {
    schemaVersion: PLACE_MANIFEST_SCHEMA_VERSION,
    id: input.id as string,
    name,
    origin,
    timezone,
    weather,
    drivingSide: input.drivingSide as DrivingSide,
    speedUnit: input.speedUnit as SpeedUnit,
    naturalBiome: input.naturalBiome as string,
    builtBiome: input.builtBiome as string,
    ...(secondaryBiomes !== undefined ? { secondaryBiomes } : {}),
    activityProfile,
    packs,
    ...(spawns !== undefined ? { spawns } : {}),
    ...(intro !== undefined ? { intro } : {}),
    ...(extensions !== undefined ? { extensions } : {}),
  }

  if (shape === 'bbox' && bounds) {
    return { ok: true, value: { ...base, shape: 'bbox', bounds }, issues: [] }
  }
  if (shape === 'corridor' && corridor) {
    return { ok: true, value: { ...base, shape: 'corridor', corridor }, issues: [] }
  }
  return { ok: false, value: null, issues }
}

/**
 * Parses a JSON string or raw object into a validated `PlaceManifest`, throwing a descriptive
 * `PlaceManifestError` on syntax or schema failure.
 */
export function parsePlaceManifest(source: string | unknown): PlaceManifest {
  let raw: unknown = source
  if (typeof source === 'string') {
    try {
      raw = JSON.parse(source)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new PlaceManifestError([{ path: '$', message: `JSON parse failed: ${msg}` }])
    }
  }
  const result = validatePlaceManifest(raw)
  if (!result.ok) throw new PlaceManifestError(result.issues)
  return result.value
}

export function isBboxPlace(manifest: PlaceManifest): manifest is BboxPlaceManifest {
  return manifest.shape === 'bbox'
}

export function isCorridorPlace(manifest: PlaceManifest): manifest is CorridorPlaceManifest {
  return manifest.shape === 'corridor'
}

/**
 * Computes the local axis-aligned bounding box in meters for either a `'bbox'` or `'corridor'` manifest.
 * Corridor bounds inflate the centerline polyline by `playableHalfWidthM`.
 */
export function getPlaceLocalBounds(manifest: PlaceManifest): PlaceBboxBounds {
  switch (manifest.shape) {
    case 'bbox':
      return manifest.bounds
    case 'corridor': {
      const { centerline, playableHalfWidthM, minY, maxY } = manifest.corridor
      let minX = Infinity
      let maxX = -Infinity
      let minZ = Infinity
      let maxZ = -Infinity
      for (let i = 0; i < centerline.length; i++) {
        const [x, z] = centerline[i]
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (z < minZ) minZ = z
        if (z > maxZ) maxZ = z
      }
      return {
        minX: minX - playableHalfWidthM,
        maxX: maxX + playableHalfWidthM,
        minZ: minZ - playableHalfWidthM,
        maxZ: maxZ + playableHalfWidthM,
        ...(minY !== undefined ? { minY } : {}),
        ...(maxY !== undefined ? { maxY } : {}),
      }
    }
    default: {
      const _exhaustive: never = manifest
      return _exhaustive
    }
  }
}

/** Computes total centerline length in meters for a corridor Place (0 for bbox). */
export function getCorridorLengthM(corridor: PlaceCorridorGeometry): number {
  let total = 0
  for (let i = 1; i < corridor.centerline.length; i++) {
    const [x0, z0] = corridor.centerline[i - 1]
    const [x1, z1] = corridor.centerline[i]
    total += Math.hypot(x1 - x0, z1 - z0)
  }
  return total
}

/**
 * Returns the lateral lane sign for `drivingSide` relative to a road's forward heading
 * (`+1` for right-hand traffic, `-1` for left-hand traffic).
 */
export function drivingSideSign(side: DrivingSide): 1 | -1 {
  switch (side) {
    case 'right': return 1
    case 'left': return -1
    default: {
      const _exhaustive: never = side
      return _exhaustive
    }
  }
}

/** Converts a speed in meters per second into the Place's configured display unit (`mph` or `kmh`). */
export function speedFromMps(metersPerSecond: number, unit: SpeedUnit): number {
  if (!Number.isFinite(metersPerSecond)) return 0
  switch (unit) {
    case 'mph': return metersPerSecond * MPS_TO_MPH
    case 'kmh': return metersPerSecond * MPS_TO_KMH
    default: {
      const _exhaustive: never = unit
      return _exhaustive
    }
  }
}

/** Creates a built-in `WeatherAdapter` backed by a static manifest weather config. */
export function createStaticWeatherAdapter(config: PlaceStaticWeatherConfig, id = 'static'): WeatherAdapter {
  const cloudCover = config.condition === 'clear' ? 0 : config.condition === 'fog' ? 0.25 : 1
  const precipitation = config.condition === 'rain' || config.condition === 'snow' || config.condition === 'storm' ? 1 : 0
  const fogDensity = config.condition === 'fog' ? 1 : 0
  return {
    id,
    async fetch(query: WeatherQuery): Promise<WeatherObservation> {
      return {
        condition: config.condition,
        observedAtMs: query.nowMs,
        cloudCover,
        precipitation,
        fogDensity,
        ...(config.temperatureC !== undefined ? { temperatureC: config.temperatureC } : {}),
        ...(config.windSpeedMps !== undefined ? { windSpeedMps: config.windSpeedMps } : {}),
        ...(config.windDirDeg !== undefined ? { windDirDeg: config.windDirDeg } : {}),
        source: id,
      }
    },
  }
}

/** Creates a registry mapping custom weather adapter IDs to `WeatherAdapter` implementations. */
export function createWeatherAdapterRegistry(initial: readonly WeatherAdapter[] = []): WeatherAdapterRegistry {
  const map = new Map<string, WeatherAdapter>()
  const register = (adapter: WeatherAdapter): void => {
    if (!isValidSlug(adapter.id)) {
      throw new Error(`WeatherAdapter id "${adapter.id}" must be a lowercase slug matching ${SLUG_RE}`)
    }
    map.set(adapter.id, adapter)
  }
  for (const adapter of initial) register(adapter)
  return {
    register,
    get: (id: string) => map.get(id),
    has: (id: string) => map.has(id),
    list: () => [...map.keys()],
  }
}
