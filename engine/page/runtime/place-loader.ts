// Place-agnostic `PlaceManifest` loader, capability extractors, and HTTP observation
// weather adapter (#1506, Wave 3C). Zero place-specific branches or hardcoded coordinates.
import {
  createStaticWeatherAdapter,
  parsePlaceManifest,
  type GameplayLoopId,
  type PlaceHttpWeatherConfig,
  type PlaceManifest,
  type WeatherAdapter,
  type WeatherAdapterRegistry,
  type WeatherCondition,
  type WeatherObservation,
} from './place-manifest.ts'

/** Weather station observation payload returned by an `http-observation` endpoint (METAR/NWS). */
export interface MetarObservation {
  /** When it was observed (ISO 8601). */
  time?: string
  /** Present weather codes: `-RA`, `DZ`, `TSRA`, `FG`, `BR`, etc. */
  present?: string[]
  /** Cloud layer amounts, lowest first: `FEW`, `SCT`, `BKN`, `OVC`, `VV`, `CLR`, `SKC`. */
  clouds?: string[]
  /** Lowest broken/overcast/hidden ceiling base in metres (`null` when none). */
  ceiling?: number | null
  /** Horizontal visibility in metres (`null` when not measured). */
  visibility?: number | null
}

/** Classifies a METAR/NWS observation into the engine's sky weather condition. */
export function classifyMetarWeather(seen: MetarObservation): 'clear' | 'overcast' | 'fog' | 'rain' {
  // Vicinity codes (`VCSH`, `VCTS`, `VCFG`) describe weather near the station rather than overhead.
  const present = (seen.present ?? []).filter((p) => !p.startsWith('VC')).join(' ')
  const clouds = seen.clouds ?? []
  const see = seen.visibility ?? Infinity
  if (/DZ|RA|SH|TS|UP/.test(present)) return 'rain'
  if (/FG/.test(present) || see < 1600 || (seen.ceiling ?? Infinity) < 300) return 'fog'
  if (/SN|SG|PL|GR|GS/.test(present) || clouds.some((c) => c === 'BKN' || c === 'OVC' || c === 'VV')) return 'overcast'
  return 'clear'
}

/** Whether a METAR observation is recent enough (< 3 hours old) to represent current weather. */
export function isFreshMetarObservation(seen: MetarObservation, nowMs: number): boolean {
  return !!seen.time && nowMs - Date.parse(seen.time) < 3 * 3600_000
}

const PLACE_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/

export interface PlaceAtmosphereExtension {
  readonly bayHorizon: boolean
  readonly marinePiers: readonly (readonly [number, number])[]
}

export interface PlaceArrivalExtension {
  readonly atCells?: readonly [number, number, number]
  readonly yawRad?: number
  readonly pitchRad?: number
  readonly fov?: number
  readonly rollDeg?: number
  readonly upright?: { readonly yawRad?: number; readonly pitchRad?: number; readonly fov?: number }
  readonly meetCells?: readonly [number, number]
  readonly meetYawRad?: number
  readonly fallbackStartCells?: readonly [number, number]
}

export interface PlaceRoutesExtension {
  readonly delivery?: {
    readonly startM: readonly [number, number, number]
    readonly lookDeg: readonly [number, number]
  }
  readonly intro?: {
    readonly haze: number
    readonly clouds: number
    readonly desktopFov: number
    readonly mobileFov: number
  }
}

export interface PlaceLoadOptions {
  /** Direct pre-loaded or synthetic `PlaceManifest` (or raw JSON object). */
  readonly manifest?: PlaceManifest | unknown
  /** Query parameters checked for `?place=<slug>`. */
  readonly query?: Pick<URLSearchParams, 'get'> | null
  /** Document inspected for an inline `<script type="application/json" id="place-manifest">` tag. */
  readonly document?: Pick<Document, 'getElementById'> | null
  /** Optional local realm id fallback used to resolve `place.json` or `/places/<id>/place.json`. */
  readonly localRealmId?: string | null
  /** Base URL used for relative `place.json` fetches (defaults to `location.href`). */
  readonly baseUrl?: string
  /** Injectable fetch function for tests or offline bundles. */
  readonly fetch?: typeof fetch
  /** Optional explicit list of candidate manifest URLs to try in order. */
  readonly urls?: readonly string[]
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function isFiniteTuple2(v: unknown): v is readonly [number, number] {
  return Array.isArray(v) && v.length === 2 && typeof v[0] === 'number' && Number.isFinite(v[0]) && typeof v[1] === 'number' && Number.isFinite(v[1])
}

function isFiniteTuple3(v: unknown): v is readonly [number, number, number] {
  return (
    Array.isArray(v) &&
    v.length === 3 &&
    typeof v[0] === 'number' && Number.isFinite(v[0]) &&
    typeof v[1] === 'number' && Number.isFinite(v[1]) &&
    typeof v[2] === 'number' && Number.isFinite(v[2])
  )
}

/** Validates a safe Place slug (`[a-z0-9-]`, no traversal). */
export function isValidPlaceSlug(slug: string | null | undefined): slug is string {
  return typeof slug === 'string' && PLACE_SLUG_RE.test(slug)
}

/** Reads and validates an inline `<script type="application/json" id="place-manifest">` tag when present. */
export function readInlinePlaceManifest(
  doc: Pick<Document, 'getElementById'> | null | undefined = typeof document !== 'undefined' ? document : null,
): PlaceManifest | null {
  if (!doc) return null
  const tag = doc.getElementById('place-manifest')
  const raw = tag?.textContent?.trim()
  if (!raw) return null
  return parsePlaceManifest(JSON.parse(raw))
}

/**
 * Loads and validates the active `PlaceManifest` from:
 * 1. Explicit `options.manifest` (validated via `parsePlaceManifest`),
 * 2. Explicit `?place=<slug>` query parameter (fetches `/places/<slug>/place.json`),
 * 3. Inline `<script type="application/json" id="place-manifest">` embedded in the document,
 * 4. Optional `options.urls` or `place.json` / `/places/<localRealmId>/place.json` beside the page.
 *
 * Returns `null` for place-free engines (e.g. procedural town or standalone sandboxes).
 * Throws `PlaceManifestError` if an explicit or inline manifest is malformed.
 */
export async function loadPlaceManifest(options: PlaceLoadOptions = {}): Promise<PlaceManifest | null> {
  if (options.manifest !== undefined) {
    return parsePlaceManifest(options.manifest)
  }

  const fetchImpl = options.fetch ?? (typeof fetch === 'function' ? fetch : null)
  const base = options.baseUrl ?? (typeof location !== 'undefined' ? location.href : undefined)
  const resolveUrl = (rel: string): string => (base ? new URL(rel, base).href : rel)

  const queryPlace = options.query?.get('place')?.trim() ?? ''
  if (queryPlace) {
    if (!isValidPlaceSlug(queryPlace)) {
      throw new Error(`loadPlaceManifest: invalid ?place=${JSON.stringify(queryPlace)}; expected lowercase slug matching ${PLACE_SLUG_RE}`)
    }
    if (!fetchImpl) {
      throw new Error(`loadPlaceManifest: cannot fetch ?place=${queryPlace} without a fetch implementation`)
    }
    const url = resolveUrl(`/places/${queryPlace}/place.json`)
    const res = await fetchImpl(url)
    if (!res.ok) {
      throw new Error(`loadPlaceManifest: failed to load "${url}" (HTTP ${res.status})`)
    }
    return parsePlaceManifest(await res.json())
  }

  const inline = readInlinePlaceManifest(options.document)
  if (inline) return inline

  const candidates: string[] = []
  if (options.urls?.length) {
    for (const u of options.urls) candidates.push(resolveUrl(u))
  } else if (isValidPlaceSlug(options.localRealmId)) {
    candidates.push(resolveUrl('place.json'))
    candidates.push(resolveUrl(`/places/${options.localRealmId}/place.json`))
  }

  if (!fetchImpl || candidates.length === 0) return null

  for (const url of candidates) {
    try {
      const res = await fetchImpl(url)
      if (!res.ok) continue
      const json: unknown = await res.json()
      return parsePlaceManifest(json)
    } catch (err) {
      if (err instanceof Error && err.name === 'PlaceManifestError') throw err
      // Continue to next candidate when a static build lacks a sidecar place.json.
    }
  }
  return null
}

/**
 * Returns whether a Place enables a gameplay loop (`place.activityProfile.loops`).
 * When `place` is `null` (place-free procedural town / sandbox), defaults to `true`.
 */
export function placeHasLoop(place: PlaceManifest | null | undefined, loop: GameplayLoopId): boolean {
  if (!place) return true
  return place.activityProfile.loops.includes(loop)
}

/** Extracts place-agnostic atmosphere capability metadata from `place.extensions.atmosphere`. */
export function readPlaceAtmosphereExt(place: PlaceManifest | null | undefined): PlaceAtmosphereExtension {
  const ext = isPlainRecord(place?.extensions?.atmosphere) ? place!.extensions!.atmosphere : null
  const bayHorizon = ext?.bayHorizon === true
  const rawPiers = Array.isArray(ext?.marinePiers) ? ext.marinePiers : []
  const marinePiers: (readonly [number, number])[] = []
  for (const p of rawPiers) {
    if (isFiniteTuple2(p)) marinePiers.push([p[0], p[1]])
  }
  return { bayHorizon, marinePiers }
}

/** Extracts place-agnostic arrival & camera framing metadata from `place.extensions.arrival`. */
export function readPlaceArrivalExt(place: PlaceManifest | null | undefined): PlaceArrivalExtension {
  const ext = isPlainRecord(place?.extensions?.arrival) ? place!.extensions!.arrival : null
  if (!ext) return {}
  const rawUpright = isPlainRecord(ext.upright) ? ext.upright : null
  const upright = rawUpright
    ? {
        ...(typeof rawUpright.yawRad === 'number' && Number.isFinite(rawUpright.yawRad) ? { yawRad: rawUpright.yawRad } : {}),
        ...(typeof rawUpright.pitchRad === 'number' && Number.isFinite(rawUpright.pitchRad) ? { pitchRad: rawUpright.pitchRad } : {}),
        ...(typeof rawUpright.fov === 'number' && Number.isFinite(rawUpright.fov) ? { fov: rawUpright.fov } : {}),
      }
    : undefined
  return {
    ...(isFiniteTuple3(ext.atCells) ? { atCells: ext.atCells } : {}),
    ...(typeof ext.yawRad === 'number' && Number.isFinite(ext.yawRad) ? { yawRad: ext.yawRad } : {}),
    ...(typeof ext.pitchRad === 'number' && Number.isFinite(ext.pitchRad) ? { pitchRad: ext.pitchRad } : {}),
    ...(typeof ext.fov === 'number' && Number.isFinite(ext.fov) ? { fov: ext.fov } : {}),
    ...(typeof ext.rollDeg === 'number' && Number.isFinite(ext.rollDeg) ? { rollDeg: ext.rollDeg } : {}),
    ...(upright ? { upright } : {}),
    ...(isFiniteTuple2(ext.meetCells) ? { meetCells: ext.meetCells } : {}),
    ...(typeof ext.meetYawRad === 'number' && Number.isFinite(ext.meetYawRad) ? { meetYawRad: ext.meetYawRad } : {}),
    ...(isFiniteTuple2(ext.fallbackStartCells) ? { fallbackStartCells: ext.fallbackStartCells } : {}),
  }
}

/** Extracts place-agnostic route & intro metadata from `place.extensions.routes`. */
export function readPlaceRoutesExt(place: PlaceManifest | null | undefined): PlaceRoutesExtension {
  const ext = isPlainRecord(place?.extensions?.routes) ? place!.extensions!.routes : null
  if (!ext) return {}
  const rawDel = isPlainRecord(ext.delivery) ? ext.delivery : null
  const delivery =
    rawDel && isFiniteTuple3(rawDel.startM) && isFiniteTuple2(rawDel.lookDeg)
      ? { startM: rawDel.startM, lookDeg: rawDel.lookDeg }
      : undefined
  const rawIntro = isPlainRecord(ext.intro) ? ext.intro : null
  const intro =
    rawIntro &&
    typeof rawIntro.haze === 'number' && Number.isFinite(rawIntro.haze) &&
    typeof rawIntro.clouds === 'number' && Number.isFinite(rawIntro.clouds) &&
    typeof rawIntro.desktopFov === 'number' && Number.isFinite(rawIntro.desktopFov) &&
    typeof rawIntro.mobileFov === 'number' && Number.isFinite(rawIntro.mobileFov)
      ? {
          haze: rawIntro.haze,
          clouds: rawIntro.clouds,
          desktopFov: rawIntro.desktopFov,
          mobileFov: rawIntro.mobileFov,
        }
      : undefined
  return {
    ...(delivery ? { delivery } : {}),
    ...(intro ? { intro } : {}),
  }
}

/**
 * Pluggable HTTP observation `WeatherAdapter` backed by a Place's `http-observation` endpoint
 * (e.g. Worker `/weather` returning METAR/NWS `{ observed }`).
 */
export function createHttpObservationWeatherAdapter(
  config: PlaceHttpWeatherConfig,
  opts?: {
    readonly fetch?: typeof fetch
    readonly baseUrl?: string
  },
): WeatherAdapter {
  const fetchImpl = opts?.fetch ?? (typeof fetch === 'function' ? fetch : null)
  const baseUrl = opts?.baseUrl ?? (typeof location !== 'undefined' ? location.href : undefined)
  const resolvedEndpoint = baseUrl ? new URL(config.endpoint, baseUrl).href : config.endpoint

  return {
    id: config.stationId ? `http-observation:${config.stationId}` : `http-observation:${config.endpoint}`,
    async fetch(query): Promise<WeatherObservation> {
      if (!fetchImpl) {
        return {
          condition: config.fallback,
          observedAtMs: query.nowMs,
          source: 'fallback:no-fetch',
        }
      }
      const res = await fetchImpl(resolvedEndpoint, query.signal ? { signal: query.signal } : undefined)
      if (!res.ok) {
        throw new Error(`Weather observation fetch "${resolvedEndpoint}" failed (HTTP ${res.status})`)
      }
      const body = (await res.json()) as { observed?: MetarObservation }
      if (!body.observed || !isFreshMetarObservation(body.observed, query.nowMs)) {
        throw new Error('Weather observation report missing or stale')
      }
      const condition: WeatherCondition = classifyMetarWeather(body.observed)
      return {
        condition,
        observedAtMs: body.observed.time ? Date.parse(body.observed.time) || query.nowMs : query.nowMs,
        visibilityM: typeof body.observed.visibility === 'number' ? body.observed.visibility : undefined,
        source: config.stationId ?? resolvedEndpoint,
      }
    },
  }
}

/** Resolves the appropriate `WeatherAdapter` for a validated `PlaceManifest`. */
export function resolvePlaceWeatherAdapter(
  place: PlaceManifest | null,
  opts?: {
    readonly registry?: WeatherAdapterRegistry
    readonly fetch?: typeof fetch
    readonly baseUrl?: string
  },
): WeatherAdapter | null {
  if (!place) return null
  switch (place.weather.kind) {
    case 'static':
      return createStaticWeatherAdapter(place.weather)
    case 'http-observation':
      return createHttpObservationWeatherAdapter(place.weather, {
        fetch: opts?.fetch,
        baseUrl: opts?.baseUrl,
      })
    case 'custom':
      return opts?.registry?.get(place.weather.adapterId) ?? null
    default: {
      const _exhaustive: never = place.weather
      return _exhaustive
    }
  }
}
