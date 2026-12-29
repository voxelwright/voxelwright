// Early lobby join gating, GPU + WASM core boot, quality/tier resolution, WASM budgets,
// arrival coordinates, World creation, opening frustum, and pass-flag setup extracted from `engine/page/main.ts`.
import { grassGroundArrived } from '../../../../../engine/page/grass-touched.ts'
import { openGpu, WebGpuUnavailable, type Gpu } from '../../../../../engine/probe/gpu.ts'
import { describe, environment, type Report } from '../../../../../engine/probe/tell.ts'
import { goneWhenLeft } from '../../../../../engine/page/left-page.ts'
import { isAppleMobileWebKit, shouldDefaultTo30Fps, type AdapterHints, type DisplayHints } from '../../../../../engine/page/auto-detect.ts'
import { resolveBootAutoDetect, type BootAutoDetectResult } from '../../../../../engine/page/auto-detect-runtime.ts'
import {
  BUDGET,
  BUDGETS,
  bootCoreModule,
  compiledCore,
  budgetTierFor,
  capCanvasSize,
  DEVICE,
  near,
  need,
  ON as BAY_ON,
  openPageCore,
  setBudgetTier,
  setTaken,
  setTileArrived,
  START as BAY_START,
  STREAM,
  TIER,
  TIER_CODE,
  where,
} from '../../../../../engine/page/bay.ts'
import { confirmPatch, houseQuartersFor, pagedBudget, PHONE_MIN_POOL_MIB } from '../../../../../engine/page/paged-bricks.ts'
import type { Door } from '../../../../../engine/page/door.ts'
import type { Edit } from '../../../../../engine/page/edits.ts'
import { isEnvProbeSize, type EnvProbeSize } from '../../../../../engine/page/env-probe.ts'
import { samePath } from '../../../../../engine/page/far.ts'
import { useFineCore } from '../../../../../engine/page/fine-core.ts'
import { probeGpuCapacity } from '../../../../../engine/page/gpu-probe.ts'
import type { Hud } from '../../../../../engine/page/hud.ts'
import type { Input } from '../../../../../engine/page/input.ts'
import { loading } from '../../../../../engine/page/loading.ts'
import { gameLink } from '../../../../../engine/page/pwa-play.ts'
import { startJoin, type JoinTicket } from './start-join.ts'
import { JOIN, LOCAL, MASTER, MASTER_NAMED, RULES } from '../../../../../engine/page/local.ts'
import { nearInTurn } from '../../../../../engine/page/near-in-turn.ts'
import { bounded, FINE_ASKED, MAX_LEVELS } from '../../../../../engine/page/march.ts'
import {
  detectQualityTier,
  EMERGENCY_PHONE_MIN_SCALE,
  parseQualityTier,
  parseTier,
  qualityFeaturesOf,
  qualityProfileFor,
  qualitySpecFor,
  QUALITY_SPECS,
  readResolutionPrefs,
  type BudgetTier,
  type QualityFeatures,
  type QualityProfile,
  type QualitySpec,
  type QualityTier,
} from '../../../../../engine/page/perf-mode.ts'
import type { PodiumHost } from '../../../../../engine/page/podium.ts'
import { save } from '../../../../../engine/page/save.ts'
import { cappedVerticalFovDeg, loadSavedFov } from '../../../../../engine/page/fov.ts'
import { compileSlotsFor, initPipelineRegistry, isWebKit, setPipelineRegistryTier } from '../../../../../engine/page/pipeline-registry.ts'
import { checkpoint } from '../../../../../engine/page/driver.ts'
import { BAY_DAWN_HOUR, highwayTest } from '../intro/opening.ts'
import { startAsked } from '../../../../../engine/page/homecoming.ts'
import type { PlaceManifest } from '../../../../../engine/runtime/place-manifest.ts'
import { readPlaceArrivalExt, readPlaceRoutesExt } from '../../../../../engine/runtime/place-loader.ts'
import { setSunSide } from '../../../../../engine/page/sun.ts'
import { activeStepMask } from '../../../../../engine/page/graphics-setup.ts'
import type { GovernorRange } from '../../../../../engine/page/res-governor.ts'
import { UPSCALE_MODES, type UpscaleMode } from '../../../../../engine/page/taa-config.ts'
import { mergeRows } from '../../../../../engine/page/tidy.ts'
import { furniture } from '../../../../../engine/page/street-furniture.ts'
import { SIDE, World } from '../../../../../engine/page/world.ts'
import { FINE, M, type Core } from '../../../../../engine/page/main/types.ts'

const numbers = (query: URLSearchParams, name: string, fallback: number[]): number[] =>
  query.get(name)?.split(',').map(Number) ?? fallback

export function sfBrickmapMode(_query?: URLSearchParams, _bay?: boolean, _fine?: number): 'paged' {
  return 'paged'
}

export function requirePagedCore(compiled: WebAssembly.Module | null | undefined): WebAssembly.Module {
  if (!compiled) throw new Error('Paged world requires a compiled core.wasm module')
  return compiled
}

export const legacyPresetOf = (s: string | null): QualityTier | null =>
  s === 'low' ? 'min' : s === 'medium' ? 'med' : s === 'high' ? 'high' : parseQualityTier(s)

export const legacyFeaturesOf = (s: string | null): Partial<QualityFeatures> | undefined =>
  s === 'low'
    ? { shadows: false, mirrors: false, volumetrics: false, gi: false }
    : s === 'medium'
      ? { shadows: true, mirrors: false, volumetrics: true, gi: false }
      : s === 'high'
        ? { shadows: true, mirrors: true, volumetrics: true, gi: true }
        : undefined

// On integrated GPUs that need 30 fps even at Minimal, give automatic Medium 480k rendered
// pixels at its crisp floor (#1880). Applying 480k before scaling lost fine sign lettering.
// Fixed scales retain the full hardware canvas. Boot and live switches use the same probe.
export function canvasBudgetFor(profile: QualityProfile, tier: BudgetTier, dynamic: boolean,
  boot: Pick<BootAutoDetectResult, 'rates' | 'memoryTier'>, display: DisplayHints, hints: AdapterHints): number {
  const slowMed = dynamic && tier === 'igpu' && profile.tier === 'med'
    && shouldDefaultTo30Fps(boot.rates, display, boot.memoryTier, 'min', hints)
  const cap = Math.min(BUDGETS[tier].maxCanvasPixels, profile.maxCanvasPixels)
  return slowMed ? Math.min(cap, Math.round(QUALITY_SPECS.min.maxCanvasPixels / profile.minRenderScale ** 2)) : cap
}

/** Minimum dynamic resolution floor on desktop/tablet/iGPU/XR (#1598: Crisp Resolution First — never 0.5x blurry mush). */
export const CRISP_DESKTOP_MIN_SCALE = 0.8
/**
 * The desktop floor of High and Ultra under a frame rate of 72 or more (`GovernorRange.fastMin`, #2590), with the
 * temporal upscaler on. Only a limit the player chose asks for such a rate; Performance's own lock keeps its floor.
 */
export const FAST_DESKTOP_MIN_SCALE = 0.7
/** Minimum dynamic resolution floor on phone `high`/`ultra` (~1.36–1.68M px on 3x DPR phones capped to 2x Retina, #1598). */
export const CRISP_PHONE_MIN_SCALE = 0.9
/** Minimum dynamic resolution floor on phone `med` (1.44M px backing canvas -> 1.30–1.44M px rendered + RCAS, #1598). */
export const CRISP_PHONE_MED_MIN_SCALE = 0.95

/**
 * The governor's range for an upscaler, quality tier, and optional upscaler preset ceiling (#704, #1598).
 * Enforces Crisp Resolution First floors (`>= 0.80x` desktop; `0.90–0.95x` on 2x-Retina-capped phones for ~1.3–1.6M px)
 * while letting an active upscaler preset act as a ceiling without ever dropping below the floor or disabling the governor.
 */
export function scaleRangeFor(
  mode: UpscaleMode,
  tier: QualityTier,
  fastShade: boolean,
  phone = DEVICE === 'phone',
  presetScale: number | null = null,
  stepMask?: number,
): GovernorRange {
  const spec = qualitySpecFor(tier, phone)
  const crispMin = phone
    ? (tier === 'med' && !fastShade ? CRISP_PHONE_MED_MIN_SCALE : CRISP_PHONE_MIN_SCALE)
    : CRISP_DESKTOP_MIN_SCALE
  const baseMin = Math.max(crispMin, BUDGET.minRenderScale, spec.minRenderScale)
  const baseDriveMin = Math.max(crispMin, BUDGET.driveMinRenderScale, baseMin)
  const rawMax = presetScale !== null && Number.isFinite(presetScale)
    ? Math.max(0.3, Math.min(BUDGET.maxRenderScale, presetScale))
    : BUDGET.maxRenderScale
  // `min` / `fastShade` already caps the backing canvas to 480k px: never let an upscaler preset push
  // the governor below its crisp floor (`>= 0.90x` phone / `>= 0.80x` desktop). On phone non-`min`
  // tiers, also never let an active governor drop below `EMERGENCY_PHONE_MIN_SCALE` (`0.55x`, #1598, #1797).
  const max = (tier === 'min' || fastShade)
    ? Math.max(baseMin, rawMax)
    : phone
      ? Math.max(EMERGENCY_PHONE_MIN_SCALE, rawMax)
      : rawMax
  // If an explicit upscaler preset ceiling sits below the default crisp floor (e.g. Quality 0.67), clamp the floor to
  // that preset ceiling so the governor stays active to shed optional passes without dropping below the preset into 0.5x mush.
  const min = Math.min(baseMin, max)
  const driveMin = Math.min(baseDriveMin, max)
  // `min` / `fastShade` already caps canvas pixels to 480k px; do not shrink further below its crisp floor (#1704).
  const emergencyMin = (tier === 'min' || fastShade) ? min : Math.min(min, spec.emergencyMinRenderScale)
  const quality = Math.max(min, Math.min(max, BUDGET.qualityRenderScale))
  return {
    min,
    max,
    quality,
    driveMin,
    ...(mode === 'tsr' && !phone && !fastShade && (tier === 'high' || tier === 'ultra') ? { fastMin: Math.min(driveMin, FAST_DESKTOP_MIN_SCALE) } : {}),
    emergencyMin,
    ...(stepMask !== undefined ? { stepMask } : {}),
  }
}

/** Env-probe cubemap face size by tier (capped by device class: phone 64, tablet/xr 128). */
export function probeSizeFor(tier: QualityTier, phone: boolean, budgetTier: BudgetTier): EnvProbeSize {
  const s = QUALITY_SPECS[tier].envProbeSize
  if (phone) return 64
  if (budgetTier === 'tablet' || budgetTier === 'xr') return (s > 128 ? 128 : s) as EnvProbeSize
  return s
}

export interface CoreHandle {
  readonly core: Core
  getInner(): Core
  swapInner(next: Core): void
}

/**
 * Wraps the page's WASM core behind a handle that stays the same when the core is built again and swapped in (#264):
 * whoever was handed `core`, or one of its functions, goes on using the one that is in.
 * Fixed-arity dispatch avoids per-call rest-args array allocations and dynamic `inner[k]` lookups on hot Wasm queries.
 */
export function createCoreHandle(innerInit: Core): CoreHandle {
  let inner = innerInit
  const rebindCore: (() => void)[] = []
  const CORE_ARITY: Record<string, number> = {
    world_forget: 0,
    merged_words: 0,
    fine_refused: 0,
    edits_room: 1,
    world_edit: 1,
    world_podium: 1,
    world_memory_budget: 1,
    core_mem_stat: 1,
    fine_cells: 1,
    bay_street_revision: 0,
    bay_street_face_count: 0,
    bay_street_blade_edited: 4,
    bay_street_faces_local: 2,
    world_display_cut_tag: 0,
    world_edit_walk_in: 2,
    bay_road_epoch: 0,
    bay_road_field: 2,
    bay_road_field_words: 0,
    bay_wall_field: 2,
    bay_wall_field_words: 0,
    bay_far_wall_field: 2,
    bay_far_wall_field_words: 0,
    bay_upper_window_at: 3,
    bay_upper_window_ptr: 0,
    bay_hall_lamps: 3,
    bay_hall_lamps_ptr: 0,
    bay_sidewalks: 2,
    bay_sidewalk_words: 0,
    bay_road_finish: 0,
    bay_marks_room: 1,
    world_road_step: 4,
    world_road_top: 3,
    ground_at: 2,
    surface4_at: 2,
    top_at: 2,
    feet_at: 2,
    roof_at: 2,
    paving_at: 2,
    bay_tunnel_y: 2,
    hero_night: 2,
    hero_reach: 2,
    hero_line: 3,
    hero_mark: 3,
    hero_light: 2,
    hero_lamp: 3,
    whole_house_count: 0,
    whole_house_lot_sig: 0,
    houses_near: 3,
    houses_near_ptr: 0,
    world_kind: 3,
    world_solid: 3,
    world_stops: 3,
    town_shop_front: 3,
    bay_bridge_y: 3,
    world_under: 4,
    world_ped_blocked: 4,
    world_budget: 4,
    world_regrow: 4,
    make_sector: 4,
    nav_upkeep: 4,
    world_los: 6,
    world_clear_way: 6,
    world_axis_hit: 6,
    world_trim_edited: 6,
    acoustics_probe_room: 6,
    acoustics_probe_path: 7,
    acoustics_room_begin: 6,
    acoustics_room_step: 1,
    acoustics_path_begin: 7,
    acoustics_path_step: 1,
  }
  // A live rollback may predate the survey. Keep optional calls guarded
  // even if the page was first opened on a core with the opposite ABI.
  const optionalQueries = new Set([
    'bay_road_epoch', 'bay_road_field', 'bay_road_field_words', 'bay_wall_field', 'bay_wall_field_words', 'bay_far_wall_field', 'bay_far_wall_field_words', 'bay_upper_window_at', 'bay_upper_window_ptr', 'bay_hall_lamps', 'bay_hall_lamps_ptr', 'bay_rooms_at', 'bay_sidewalks', 'bay_sidewalk_words', 'bay_road_finish', 'bay_marks_room', 'world_road_top', 'world_road_step',
    'bay_street_revision', 'bay_street_faces_local', 'bay_street_face_count', 'bay_street_blade_edited', 'world_edit_walk_in',
    'world_stops', 'world_trim_edited', 'world_display_cut_tag', 'surface4_at', 'world_clear_way', 'world_columns', 'world_axis_hit', 'world_ped_blocked',
    'acoustics_room_begin', 'acoustics_room_step', 'acoustics_path_begin', 'acoustics_path_step',
    'whole_house_count', 'whole_house_lot_sig', 'houses_near', 'houses_near_ptr',
  ])
  // A rollback to a core from before `roof_at` (#2844): that city's roofs are its survey's, which `feet_at` stands on.
  const exported = (k: string): unknown => {
    const has = inner as unknown as Record<string, unknown>
    return has[k] ?? (k === 'roof_at' ? has.feet_at : undefined)
  }
  const core = Object.defineProperties(
    {},
    Object.fromEntries(
      [...new Set([...Object.keys(inner), ...optionalQueries, 'roof_at'])].map((k) => {
        const raw = exported(k)
        if (typeof raw !== 'function' && !optionalQueries.has(k)) return [k, { get: () => (inner as unknown as Record<string, unknown>)[k] }]
        let fn = raw as (...a: number[]) => number
        rebindCore.push(() => {
          fn = exported(k) as (...a: number[]) => number
        })
        const arity = CORE_ARITY[k]
        const value =
          arity === 0
            ? () => (fn as () => number)()
            : arity === 1
              ? (a: number) => (fn as (a: number) => number)(a)
              : arity === 2
                ? (a: number, b: number) => (fn as (a: number, b: number) => number)(a, b)
                : arity === 3
                  ? (a: number, b: number, c: number) => (fn as (a: number, b: number, c: number) => number)(a, b, c)
                  : arity === 4
                    ? (a: number, b: number, c: number, d: number) =>
                        (fn as (a: number, b: number, c: number, d: number) => number)(a, b, c, d)
                    : arity === 5
                      ? (a: number, b: number, c: number, d: number, e: number) =>
                          (fn as (a: number, b: number, c: number, d: number, e: number) => number)(a, b, c, d, e)
                      : arity === 6
                        ? (a: number, b: number, c: number, d: number, e: number, f: number) =>
                            (fn as (a: number, b: number, c: number, d: number, e: number, f: number) => number)(a, b, c, d, e, f)
                        : arity === 7
                          ? (a: number, b: number, c: number, d: number, e: number, f: number, g: number) =>
                              (fn as (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => number)(a, b, c, d, e, f, g)
                          : (...a: number[]) => fn(...a)
        // Keep the native arity visible across rollback. Older shell
        // writers could not place a room before unacknowledged edits.
        if (k === 'world_edit_walk_in') return [k, { get: () => fn }]
        return [k, optionalQueries.has(k) ? { get: () => typeof fn === 'function' ? value : undefined } : { value }]
      }),
    ),
  ) as Core
  return {
    core,
    getInner: () => inner,
    swapInner: (next: Core) => {
      inner = next
      for (let i = 0; i < rebindCore.length; i++) rebindCore[i]()
    },
  }
}

export interface LobbyJoinDeps {
  readonly query: URLSearchParams
  readonly over: Hud
  readonly controls: Input
  readonly place?: PlaceManifest | null
}

export interface LobbyJoinResult {
  readonly masterAt: URL | null
  readonly agreed: (what: 'join' | 'list') => boolean
  readonly askedYes: boolean
  readonly ticket: JoinTicket | null
  readonly joined: Door | null
}

/** Intro script identifiers implemented by this page bundle (gated via `PlaceManifest.intro.scriptId`). */
const SUPPORTED_INTRO_SCRIPTS = new Set(['sf-bay-bridge-chase'])

/** Returns true only when the active Place enables an intro script supported by this bundle. */
export function hasSupportedIntroScript(place: PlaceManifest | null | undefined): boolean {
  return Boolean(place?.intro?.enabled && place.intro.scriptId && SUPPORTED_INTRO_SCRIPTS.has(place.intro.scriptId))
}

/**
 * Applies `?delivery=1` / `?intro=1` opening coordinate hints and resolves early lobby join gating (#526, #711, #712)
 * before GPU/WASM initialization creates the world.
 */
export async function resolveLobbyJoin(deps: LobbyJoinDeps): Promise<LobbyJoinResult> {
  const { query, over, controls, place } = deps
  const launch = gameLink(query)
  if (launch?.kind === 'race' || launch?.kind === 'garage') query.set('first', '0')
  const routesExt = readPlaceRoutesExt(place)
  // `?delivery=1` (#711) opens where the Place's delivery route starts (`place.json` `extensions.routes.delivery`, fallback `garages.ts`).
  if (query.get('delivery') === '1' && !query.has('at')) {
    if (routesExt.delivery) {
      const [dx, dy, dz] = routesExt.delivery.startM
      const [yawDeg, pitchDeg] = routesExt.delivery.lookDeg
      query.set('at', `${dx},${dy},${dz}`)
      query.set('look', `${yawDeg},${pitchDeg}`)
    } else {
      const { DELIVERY_START } = await import('../garages.ts')
      query.set('at', `${DELIVERY_START.x},8,${DELIVERY_START.z}`)
      query.set('look', '0,-8')
    }
  }
  // `?intro=1` (#712) opens on the Place's intro route (gated by `PlaceManifest.intro.enabled` + supported `scriptId`).
  if (query.get('intro') === '1' && !query.has('at') && hasSupportedIntroScript(place)) {
    const [{ Route, START_M }, { OPENING_M, downtownRoute }] = await Promise.all([import('../intro/chase.ts'), import('../intro/act-zero.ts')])
    const roadTest = highwayTest(query)
    const p = roadTest ? new Route().spot(Number(query.get('from') ?? START_M) * 10) : downtownRoute().spot(OPENING_M * 10)
    const introDawnHour = place?.intro?.startHour ?? BAY_DAWN_HOUR
    const introHaze = routesExt.intro?.haze ?? 0.28
    const introClouds = routesExt.intro?.clouds ?? 0.25
    const introDesktopFov = routesExt.intro?.desktopFov ?? 58
    const introMobileFov = routesExt.intro?.mobileFov ?? 80
    if (!roadTest) {
      if (!query.has('hour')) {
        query.set('hour', String(introDawnHour))
        if (!query.has('haze')) query.set('haze', String(introHaze))
        if (!query.has('clouds')) query.set('clouds', String(introClouds))
      }
      // Use the intro camera's intended lens angle on the first playable frame.
      if (!query.has('fov')) query.set('fov', String(loadSavedFov() ?? (innerHeight > innerWidth ? introMobileFov : introDesktopFov)))
    }
    if (!roadTest && checkpoint(save)) {
      const { GARAGES, DELIVERY_GARAGE } = await import('../garages.ts')
      const garage = GARAGES.find(s => s.id === DELIVERY_GARAGE)!
      query.set('at', `${garage.x - 4},8,${garage.z}`)
      query.set('look', '90,-8')
    } else {
      query.set('at', `${(p.x / 10).toFixed(1)},70,${(p.z / 10).toFixed(1)}`)
      query.set('look', `${((Math.atan2(p.dx, -p.dz) * 180) / Math.PI).toFixed(0)},-8`)
    }
  }
  // No master, nothing to join: no ticket is looked for, and nothing of the servers is fetched.
  if (!MASTER) return { masterAt: null, agreed: () => false, askedYes: false, ticket: null, joined: null }
  // A lobby (#526): a world on someone else's machine, joined through its door (door.ts) before anything is made; a join that fails says why and the page goes on alone.
  // Only where the realm's rule allows (local.ts `MASTER`): a link that names a master of its own takes nobody into
  // a stranger's server unasked. The ways in are the server list (lobbies.ts), which loads the page again with the
  // server chosen in this tab's ticket, and a friend's link; both are `startJoin`'s.
  /**
   * Where a request to the master would go, read as the browser reads it (against this page: `//host` and a bare path
   * are addresses too), or null where it is no address and nothing can be sent. The question shows its host only, so
   * nothing a link's author wrote reaches the question but a host name.
   */
  const masterAt = (() => {
    try {
      const u = new URL(MASTER ?? '', location.href)
      return /^https?:$/.test(u.protocol) ? u : null
    } catch {
      return null
    }
  })()
  /**
   * Whether the visitor agrees to a master the address named (local.ts `MASTER_NAMED`): asked once a tab for that
   * master, before anything is sent to it. One this site's realm names, one on this site, or the engine's own page,
   * needs no asking.
   */
  /** Whether the visitor answered the question yes in this load: a join they chose, as the list's own is (`ticket`). */
  let askedYes = false
  const agreed = (what: 'join' | 'list'): boolean => {
    if (!MASTER_NAMED || !masterAt || masterAt.origin === location.origin) return true
    const masterHost = masterAt.host
    const kept = 'village.master.agreed'
    try {
      if (sessionStorage.getItem(kept) === MASTER) return true
    } catch {
      /* nothing kept: asked each time */
    }
    // The browser's own question: it is asked before the page has drawn anything of its own to ask on (the bar and its
    // cards are hidden in the first view, hud.ts), and where a browser will not show it the answer is no.
    const yes = globalThis.confirm(
      what === 'join'
        ? `This link wants to take you into a server found through ${masterHost}.\n\nThat is not this site. Servers run on players' own machines: the host will see your address and what you do there.\n\nJoin it?`
        : `The link you followed names a server list at ${masterHost}.\n\nThat is not this site: it, and any server you join from it, will see your address.\n\nShow it?`,
    )
    if (!yes) return false
    askedYes = true
    try {
      sessionStorage.setItem(kept, MASTER!)
    } catch {
      /* asked again next time */
    }
    return true
  }
  const join = startJoin({ hud: over, input: controls }) ?? (JOIN && agreed('join') ? startJoin({ hud: over, input: controls }, true) : null)
  const joined = join
    ? await join.joined
    : // (In a preview a link is not a choice: found on the live one on November 25, a link with a master and a lobby had
      // the page ask that master and join that server with no click. It asks first now, and says whose it is; until the
      // visitor agrees nothing is sent to either, and the door's code is not fetched.)
      launch?.kind === 'lobby' && RULES.lobbies === 'preview' && agreed('join')
      ? await import('../../../../../engine/page/door.ts').then((d) =>
          d.enter({ master: MASTER!, lobby: launch.id, name: query.get('name') }).then(
            (door) => {
              door.ongone = d.notice
              door.ontold = (t) => over.notice(`The server says: ${t}`, 6000)
              return door
            },
            (e: Error) => {
              d.notice(e.message)
              return null
            },
          ),
        )
      : null
  return {
    masterAt,
    agreed,
    get askedYes() {
      return askedYes
    },
    ticket: join?.ticket ?? null,
    joined,
  }
}

export interface OpenGpuAndCoreDeps {
  readonly openGpuFn?: () => Promise<Gpu>
  readonly openCoreFn?: (url: string) => Promise<Core>
}

/**
 * Opens the WebGPU adapter/device and the page's WASM core in parallel (#83).
 * Cleans up the acquired `GPUDevice` if WASM core initialization fails so partial boot failures never leak GPU devices (#1669).
 */
export async function openGpuAndCore(deps?: OpenGpuAndCoreDeps): Promise<{ gpu: Gpu; innerInit: Core }> {
  // Open GPU and the page's WASM core in parallel so core compilation overlaps adapter/device creation (#83).
  // Defer awaiting kerbs.bin + bridges.bin so GPU pipelines, worker spin-up, and initial tiles overlap survey downloads.
  const openGpuCall = deps?.openGpuFn ?? openGpu
  const openCoreCall = deps?.openCoreFn ?? ((url: string) => openPageCore<Core>(url))
  const coreUrl = new URL('../../../../../engine/page/core.wasm', import.meta.url).href
  const [gpuRes, coreRes] = await Promise.allSettled([openGpuCall(), openCoreCall(coreUrl)])
  if (gpuRes.status === 'rejected') {
    throw gpuRes.reason
  }
  if (coreRes.status === 'rejected') {
    try { gpuRes.value.device.destroy() } catch { /* device already closed or mock */ }
    throw coreRes.reason
  }
  const gpu = gpuRes.value
  const innerInit = coreRes.value
  useFineCore(innerInit)
  return { gpu, innerInit }
}

export interface BootWorldDeps {
  readonly gpu: Gpu
  readonly innerInit: Core
  readonly query: URLSearchParams
  readonly canvas: HTMLCanvasElement
  readonly laid: { readonly w: number; readonly h: number }
  readonly phone: boolean
  readonly stageWorkbench: boolean
  readonly podiumActive: boolean
  readonly podiumHost?: PodiumHost | undefined
  readonly report: Pick<Report, 'env'> & { faults?: unknown }
  readonly isLost: () => boolean
  /** Told as soon as the machine's budget is known, before the world is built. */
  readonly onBudgetTier?: ((tier: BudgetTier) => void) | undefined
  readonly place?: PlaceManifest | null
}

export interface BootWorldResult {
  readonly device: GPUDevice
  readonly context: GPUCanvasContext
  readonly setPortal: (on: boolean) => void
  readonly getPortalAlpha: () => boolean
  /** Updates the active GPU handle used by `setPortal()` after in-place `device.lost` recovery (#1495). */
  readonly setGpu: (next: Gpu) => void
  readonly core: Core
  getInner(): Core
  swapInner(next: Core): void
  readonly adapterHints: AdapterHints
  readonly initDpr: number
  readonly bootDisplay: {
    readonly cssWidth: number
    readonly cssHeight: number
    readonly dpr: number
    readonly refreshHz: number
  }
  readonly hasCompute: boolean
  readonly bootAuto: BootAutoDetectResult
  readonly hasExplicitTier: boolean
  readonly hasSavedTier: boolean
  readonly budgetTier: BudgetTier
  autoTier: QualityTier
  readonly savedResPrefs: ReturnType<typeof readResolutionPrefs>
  readonly savedLegacyGfx: string | null
  readonly savedUpPrefs: { mode?: unknown; sharpness?: unknown; preset?: unknown } | null
  readonly savedBlurPref: string | null
  readonly tierPinned: boolean
  readonly bootTier: QualityTier
  readonly bootFeatures: QualityFeatures
  readonly bootSpec: QualitySpec
  /** Every tier, feature and query override resolved once (`qualityProfileFor`, #1664): what boot allocates and warms. */
  readonly bootProfile: QualityProfile
  readonly MAIN_BUDGET: { readonly tier: 0 | 1 | 2; readonly keeps: number; readonly maxBodies: number; readonly maxFires: number }
  readonly MOVER_BUDGET: { readonly tier: 0 | 1 | 2; readonly keeps: number; readonly maxBodies: number; readonly maxFires: number }
  readonly applyMainBudget: (cur: Core) => void
  readonly nearMain: (c: object, x: number, z: number, velocity?: readonly [number, number]) => Promise<boolean>
  readonly upright: { yaw?: number; pitch?: number; fov?: number } | undefined
  readonly directLL: boolean
  readonly arrive: { readonly at: [number, number] | [number, number, number]; readonly yaw: number; readonly pitch: number } | null
  readonly startX: number
  readonly startZ: number
  readonly underfootPromise: Promise<boolean>
  readonly releasedPromise: Promise<Awaited<ReturnType<typeof where>> | null>
  readonly grid: [number, number, number]
  readonly merge: (edits: readonly Edit[], lod: number, x0: number, x1: number, z0: number, z1: number) => Edit
  readonly world: World
  /** Factory that builds a fresh `World` on a newly opened `GPUDevice` during in-place `device.lost` recovery (#1495). */
  readonly createWorld: (device: GPUDevice, podiumOverride?: boolean) => World
  readonly farAsked: string | null
  readonly expectFar: boolean
  readonly askNowDefault: boolean
  readonly earlyAt: number[]
  readonly earlyLook: number[]
  readonly earlyFov: number
  readonly earlyYaw: number
  readonly earlyPitch: number
  readonly earlyEye: readonly [number, number, number]
  readonly introRunwayDir: readonly [number, number] | null
  readonly applyOpeningFrustum: (eye: readonly [number, number, number], yaw: number, pitch: number, fovDeg: number, only?: boolean) => void
  activeMaxCanvasPixels: number
  readonly initMax: [number, number]
  readonly initRenderScale: number
  readonly renderMax: [number, number]
  readonly halfInitMax: [number, number]
  readonly taaAsked: boolean
  readonly upscalePinned: boolean
  upscaleMode: UpscaleMode
  readonly scaleRangeFor: (
    mode: UpscaleMode,
    tier?: QualityTier,
    fastShade?: boolean,
    presetScale?: number | null,
    stepMask?: number,
  ) => GovernorRange
  taaEnabled: boolean
  readonly sharpPinned: boolean
  taaSharpness: number
  userSetUpscale: boolean
  userSetSharpness: boolean
  userSetMotionBlur: boolean
  readonly clusterLightsAsked: boolean
  readonly dynShadowsParam: string | null
  readonly dynShadowsAsked: boolean
  readonly skyLutAsked: boolean
  readonly volCloudsParam: string | null
  readonly volCloudsAsked: boolean
  readonly froxelFogParam: string | null
  readonly froxelFogAsked: boolean
  readonly giParam: string | null
  readonly restirParam: string | null
  readonly gtaoParam: string | null
  readonly fastShadeParam: string | null
  readonly autotileParam: string | null
  readonly splitReflParam: string | null
  readonly giAlloc: boolean
  readonly restirAlloc: boolean
  readonly gtaoAlloc: boolean
  readonly sparseVisAlloc: boolean
  readonly splitReflAlloc: boolean
  readonly bootFastShade: boolean
  readonly bootAutotile: boolean
  giOverride: boolean | null
  restirOverride: boolean | null
  clusterLightsEnabled: boolean
  dynShadowsEnabled: boolean
  skyLutEnabled: boolean
  volCloudsEnabled: boolean
  froxelFogEnabled: boolean
  readonly probeSizeAsked: number
  readonly probeSizeFor: (tier: QualityTier) => EnvProbeSize
  readonly envProbeSize: EnvProbeSize
  readonly eagerAll: boolean
  readonly eagerTaa: boolean
  readonly eagerDynShadows: boolean
  readonly eagerSkyLut: boolean
  readonly eagerVolClouds: boolean
  readonly eagerFroxelFog: boolean
  readonly eagerGi: boolean
  readonly eagerRestir: boolean
  readonly eagerCluster: boolean
  readonly eagerGtao: boolean
  readonly eagerFog: boolean
  readonly eagerSpace: boolean
  readonly eagerNight: boolean
  readonly deferPass: { readonly defer: boolean }
}

/**
 * Configures the WebGPU canvas, wraps the hot-swappable WASM core proxy, resolves auto-detected quality tiers
 * and saved preferences, sets WASM budgets, builds `World`, resolves arrival coordinates, and applies the opening frustum.
 */
export async function bootWorldAndConfig(deps: BootWorldDeps): Promise<BootWorldResult> {
  const { gpu, innerInit, query, canvas, laid, phone, stageWorkbench, podiumActive, podiumHost, report, isLost } = deps
  const { device } = gpu
  void describe(gpu).then(
    (info) => {
      report.env.gpu = info
    },
    () => {},
  )
  report.faults = gpu.faults
  const context = canvas.getContext('webgpu')
  if (!context) throw new WebGpuUnavailable('Canvas WebGPU context unavailable')
  let activeGpu = gpu
  let portalAlpha = false
  const setPortal = (on: boolean) => {
    if (portalAlpha === on) return
    portalAlpha = on
    context.configure({ device: activeGpu.device, format: activeGpu.format, alphaMode: on ? 'premultiplied' : 'opaque' })
  }
  const setGpu = (next: Gpu) => { activeGpu = next }
  // (Left by a link and opened again, each visit stayed in the tab's memory and on the card.)
  goneWhenLeft({ window, scope: globalThis, locks: navigator.locks, letGo: () => activeGpu.device.destroy(), reload: () => location.reload() })
  context.configure({ device, format: gpu.format, alphaMode: 'opaque' })

  const { core, getInner, swapInner } = createCoreHandle(innerInit)

  // Resolve hardware memory ceiling, GPU/display auto-detect tier, and saved/URL overrides before allocating World, workers, SunMaps, or GPU passes (#704, #811).
  const adapterInfo = (gpu.adapter as GPUAdapter & { info?: GPUAdapterInfo }).info
  const adapterFallback = (gpu.adapter as GPUAdapter & { isFallbackAdapter?: boolean }).isFallbackAdapter
  const hasCompute = typeof device.createComputePipelineAsync === 'function'
  const appleMobileWebKit = isAppleMobileWebKit(navigator.userAgent ?? '', navigator.maxTouchPoints ?? 0, 'userAgentData' in navigator)
  const adapterHints: AdapterHints = {
    vendor: adapterInfo?.vendor,
    architecture: adapterInfo?.architecture,
    device: adapterInfo?.device,
    description: adapterInfo?.description,
    isFallbackAdapter: adapterFallback,
    hasCompute,
    canF16: gpu.canF16,
    isAppleMobileWebKit: appleMobileWebKit,
    maxTextureDimension2D: gpu.adapter.limits.maxTextureDimension2D,
    maxBufferSize: gpu.adapter.limits.maxBufferSize,
    maxStorageBufferBindingSize: gpu.adapter.limits.maxStorageBufferBindingSize,
  }
  const initDpr = Math.min(devicePixelRatio || 1, 2)
  const bootDisplay = {
    cssWidth: laid.w || innerWidth || 1280,
    cssHeight: laid.h || innerHeight || 720,
    dpr: initDpr,
    refreshHz: 60,
  }
  const bootAuto = await resolveBootAutoDetect({
    gpu,
    adapterHints,
    memoryEnv: {
      touch: navigator.maxTouchPoints ?? 0,
      shortSide: Math.min(globalThis.screen?.width ?? 1e4, globalThis.screen?.height ?? 1e4),
      ua: navigator.userAgent ?? '',
      hasUaData: 'userAgentData' in navigator,
      deviceMemory: (navigator as Navigator & { deviceMemory?: number }).deviceMemory,
      hardwareConcurrency: navigator.hardwareConcurrency,
      maxBufferSize: gpu.adapter.limits.maxBufferSize,
      override: query.get('tier'),
    },
    display: bootDisplay,
    storage: save.prefs,
    query,
    isWebdriver: Boolean(navigator.webdriver),
    isHidden: document.hidden,
    isLost,
    probe: probeGpuCapacity,
  })
  const explicitTierOverride = query.get('tier')
  const hasExplicitTier = Boolean(explicitTierOverride && explicitTierOverride !== 'auto')
  const savedTierChoice = save.prefs.getItem('vw.tier')
  const hasSavedTier = Boolean(!hasExplicitTier && explicitTierOverride !== 'auto' && savedTierChoice && savedTierChoice !== 'auto')
  const legacyBudgetTier = budgetTierFor(TIER, { adapterInfo, limits: gpu.adapter.limits, isFallbackAdapter: adapterFallback })
  const budgetTier =
    hasExplicitTier || hasSavedTier
      ? legacyBudgetTier
      : bootAuto.memoryTier === 'constrained'
        ? 'phone'
        : bootAuto.qualityTier === 'min'
          ? 'igpu'
          : bootAuto.budgetTier
  setBudgetTier(budgetTier)
  deps.onBudgetTier?.(budgetTier)
  const autoTier: QualityTier = hasExplicitTier || hasSavedTier ? detectQualityTier(budgetTier) : bootAuto.qualityTier
  let savedResPrefs: ReturnType<typeof readResolutionPrefs> = null
  let savedLegacyGfx: string | null = null
  let savedUpPrefs: { mode?: unknown; sharpness?: unknown; preset?: unknown } | null = null
  let savedBlurPref: string | null = null
  if (LOCAL || podiumHost) {
    try {
      savedLegacyGfx = save.prefs.getItem('village.graphics')
      savedUpPrefs = JSON.parse(save.prefs.getItem('village.upscaler') ?? 'null') as { mode?: unknown; sharpness?: unknown; preset?: unknown } | null
      savedResPrefs = readResolutionPrefs(JSON.parse(save.prefs.getItem('village.resolution') ?? 'null'))
      savedBlurPref = save.prefs.getItem('vw.motionblur')
    } catch {
      /* storage may be unavailable */
    }
  }
  const urlQuality = parseQualityTier(query.get('quality'))
  const tierPinned = (() => {
    const t = parseTier(query.get('tier'))
    return t !== null && t !== 'auto'
  })()
  let bootTier: QualityTier = autoTier
  let bootFeatures: QualityFeatures = qualityFeaturesOf(autoTier)
  if (urlQuality) {
    bootTier = urlQuality
    bootFeatures = qualityFeaturesOf(urlQuality)
  } else if (tierPinned) {
    bootTier = autoTier
    bootFeatures = qualityFeaturesOf(autoTier)
  } else if (savedResPrefs?.setup === 'custom') {
    bootTier = savedResPrefs.base ?? autoTier
    bootFeatures = { ...qualityFeaturesOf(bootTier), ...legacyFeaturesOf(savedLegacyGfx), ...savedResPrefs.features }
  } else if (savedResPrefs && savedResPrefs.autoDetect === false && parseQualityTier(savedResPrefs.setup)) {
    bootTier = savedResPrefs.setup as QualityTier
    bootFeatures = qualityFeaturesOf(bootTier)
  }
  const bootSpec = qualitySpecFor(bootTier, phone)
  setPipelineRegistryTier(device, bootTier)
  setSunSide(phone ? 512 : bootSpec.sunSide)
  const POOL_MB = BUDGET.pool
  // Keep two makers on 4+ core phones. One cannot replenish the driving corridor fast enough.
  const phoneWorkers = Math.min(BUDGET.workers, (navigator.hardwareConcurrency || 4) >= 4 ? 2 : 1)
  const WORKERS = phone ? phoneWorkers : Math.max(2, Math.min(BUDGET.workers, (navigator.hardwareConcurrency || 4) - 2))

  // Bound main-thread and mover WASM sector caches and play caps explicitly by device tier (#255).
  const MAIN_KEEPS = BUDGET.mainKeeps
  const MOVER_KEEPS = BUDGET.moverKeeps
  const MAIN_BUDGET = { tier: TIER_CODE, keeps: MAIN_KEEPS, maxBodies: BUDGET.maxBodies, maxFires: BUDGET.maxFires }
  loading.stageProgress?.('engine', 0, 'Starting city workers')
  const MOVER_BUDGET = { tier: TIER_CODE, keeps: MOVER_KEEPS, maxBodies: BUDGET.maxBodies, maxFires: BUDGET.maxFires }
  const applyMainBudget = (cur: Core) => {
    if (typeof cur.world_budget === 'function') cur.world_budget(MAIN_BUDGET.tier, MAIN_BUDGET.keeps, MAIN_BUDGET.maxBodies, MAIN_BUDGET.maxFires)
    else cur.world_memory_budget?.(MAIN_BUDGET.keeps)
  }
  applyMainBudget(getInner())
  if (podiumActive) getInner().world_podium?.(1)
  // A Bay tile this page's core takes after it was asked about the place (#398 box 4): its paths and anything its
  // solver kept there are made again from the tile, as in the mover (mover.ts) and the world's process (world.mjs).
  setTaken((c, x0, z0, size) => {
    ;(c as Core).world_regrow?.(x0 - 96, z0 - 96, x0 + size + 96, z0 + size + 96)
    grassGroundArrived(x0, z0, size)
  })
  // On phones, keep main-thread Bay tiles within `pageKeep` (L0 ±100 m = at most 4 tiles, single L1 tile under the eye
  // matching mover.ts so L1 corners never spike to 4 packs against `pageKeep[1] = 1`, no L2) one place at a time (#255, #544).
  // A bigger device is also given the place ahead of a fast eye (`velocity`, cells a second).
  const phoneNear = nearInTurn(async (c, x, z) => {
    const res = await Promise.all([
      need(c, x - 1000, z - 1000, x + 1000, z + 1000, 1),
      need(c, x, z, x + 1, z + 1, 16),
    ])
    return res.every(Boolean)
  })
  /** `follow`: the repeated ask for wherever the eye is now (physics-bridge.ts), which a newer one may replace. */
  const nearMain = (c: object, x: number, z: number, velocity?: readonly [number, number], follow?: boolean): Promise<boolean> =>
    TIER_CODE !== 2 ? near(c, x, z, undefined, velocity) : phoneNear(c, x, z, follow)
  // Start on land, a little above a street — resolve arrival coordinates early so tile & release fetches overlap GPU pipeline creation (#83).
  const arrivalExt = readPlaceArrivalExt(deps.place)
  const manifestUpright = arrivalExt.upright
    ? { yaw: arrivalExt.upright.yawRad, pitch: arrivalExt.upright.pitchRad, fov: arrivalExt.upright.fov }
    : undefined
  const upright = innerHeight > innerWidth && !query.has('look') ? (LOCAL?.upright ?? manifestUpright) : undefined
  const directLL = query.has('ll') && !!BAY_START
  const manifestArrive =
    arrivalExt.atCells && arrivalExt.yawRad !== undefined && arrivalExt.pitchRad !== undefined
      ? { at: [arrivalExt.atCells[0], arrivalExt.atCells[1], arrivalExt.atCells[2]] as [number, number, number], yaw: arrivalExt.yawRad, pitch: arrivalExt.pitchRad }
      : null
  const baseArrive = LOCAL?.arrive?.at.length === 3 ? LOCAL.arrive : manifestArrive
  const arrive =
    !query.has('at') && !directLL && baseArrive
      ? {
          ...baseArrive,
          ...(upright?.yaw !== undefined ? { yaw: upright.yaw } : {}),
          ...(upright?.pitch !== undefined ? { pitch: upright.pitch } : {}),
        }
      : null
  const fallbackBayX = arrivalExt.fallbackStartCells?.[0] ?? 519_500
  const fallbackBayZ = arrivalExt.fallbackStartCells?.[1] ?? 661_150
  let startX = arrive ? arrive.at[0] : podiumActive ? 0 : BAY_START ? BAY_START[0] : BAY_ON ? fallbackBayX : 700
  const startZ = arrive ? arrive.at[2]! : podiumActive ? 0 : BAY_START ? BAY_START[1] : BAY_ON ? fallbackBayZ : 4070
  // Before `seen.near`, fetch only the single L0 tile under the eye for `ground_at`/`feet_at` (full `nearMain` defers to `nearPicture`, #840).
  const underfootPromise = STREAM && !podiumActive ? need(getInner(), startX - 250, startZ - 250, startX + 250, startZ + 250, 1) : Promise.resolve(true)
  const releasedPromise = LOCAL?.release ? where().catch(() => null) : Promise.resolve(null)

  // Paged SBV is the only world storage path (#1876 Zero Legacy). Missing `pagedCore` fails loudly
  // at boot instead of falling back to legacy trees. Subcell FINE payloads remain supported at 10 cm L0.
  const pagedCore = requirePagedCore(bootCoreModule ?? (await compiledCore()))
  // (Three whole sizes from 2 to 32 sectors, #81, or the device's own: a link cannot ask for a box past the GPU.)
  const gridAsked = numbers(query, 'grid', [])
  const grid = (
    gridAsked.length === 3 && gridAsked.every((n) => Number.isFinite(n))
      ? gridAsked.map((n) => bounded(String(n), 8, 2, 32, true))
      : phone
        ? [8, 8, 8]
        : [16, 8, 16]
  ) as [number, number, number]
  /** Edits, one after another, as one edit of rows a column of sectors reads the same after their balls and blasts (the core's `merge_rows`). */
  const merge = (edits: readonly Edit[], lod: number, x0: number, x1: number, z0: number, z1: number): Edit =>
    mergeRows(core, edits, lod, x0, x1, z0, z1)
  const farAsked = query.get('far') === '' ? '' : query.has('far') ? samePath(query.get('far')) : null
  if (query.has('far') && farAsked === null) console.warn("?far= names no path of this site: the realm's own far model is drawn")
  const earlyFarReach = bounded(query.get('farreach'), 500, 0, 20_000)
  const expectFar = farAsked !== '' && (farAsked !== null || !!LOCAL?.far || !!LOCAL?.release) && earlyFarReach > 0
  // Enable worker-side `askOnAnswer` safely on all tiers (#1617): main-thread `onmessage` stays lean while phones get full maker throughput.
  const askNowDefault = query.has('asknow') ? query.get('asknow') === '1' : true
  // The existing main core answers immediate eye, audio and picking queries.
  // It consumes only last-value L0 changes. A preview has no page projection.
  let projection: World | undefined
  const createWorld = (dev: GPUDevice, podiumOverride = podiumActive): World => {
    const requested = bounded(query.get('pool'), POOL_MB, 16, 2048, true)
    const devPoolMb = pagedBudget(dev.limits, bootTier, phone || bootAuto.memoryTier === 'constrained', query.has('pool') ? requested : phone && bootTier === 'min' ? PHONE_MIN_POOL_MIB : undefined)
    const w = new World(dev, {
      merge,
      surveyedWalls: BAY_ON,
      pagedCore,
      roadMaterial: query.get('roadMaterial') === '1' ? LOCAL?.roadMaterial : undefined,
      grid,
      levels: bounded(query.get('levels'), (phone ? 8 : 9) + FINE_ASKED, 1, MAX_LEVELS, true),
      poolWords: devPoolMb * (1 << 18),
      fine: FINE_ASKED,
      // Cells may hold finer cells (#259): a made thing may be of cells of 2.5 or 1.25 cm (#372). `?bricks=1` from the
      // start, `?bricks=0` never; otherwise from the moment this world first holds such a thing, so that a world
      // without one pays nothing (world.ts `bricksLater`).
      bricks: query.get('bricks') === '1' || (BAY_ON && query.get('bricks') !== '0'),
      houseQuarters: bounded(query.get('housequarters'), houseQuartersFor(devPoolMb), 0, 2, true),
      fineSun: query.get('bricks') === '1' && query.get('finesun') !== '0',
      // Shadows at the thing's own grain are dear where a fine thing fills the view (#372: 47% of the frame against 30% without, a car 5 m off and a house front), so they are for `?finesun=1`; without, a fine thing shades as its cells of 10 cm.
      bricksLater: !BAY_ON && query.get('bricks') === null ? { fineSun: query.get('finesun') === '1' } : undefined,
      // Each maker holds its own core and the tiles round what it makes (bay.ts `HOLD`): a phone has two (#450).
      workers: bounded(query.get('workers'), WORKERS, 1, 8, true),
      podium: podiumOverride,
    })
    w.onPagePatch = (patch, damage) => {
      if (!patch && projection !== w) return
      const inner = getInner()
      if (patch && projection && projection !== w) confirmPatch(inner, null)
      if (confirmPatch(inner, patch, damage) !== 1) throw new Error('Invalid confirmed brick patch')
      projection = patch ? w : undefined
    }
    w.onFurniture = (tiles) => { for (const { tile, words } of tiles) furniture.hear(tile, words) }
    furniture.onForget = (tile) => w.forgetFurniture(tile)
    if (expectFar) {
      w.farFrom = w.levels.filter((l) => l.index === 0 || ((l.grid[0] * SIDE) << (l.index - 1)) / 2 < earlyFarReach * M).length
    }
    w.leadAsks = query.get('nearlead') !== '0'
    w.centerBiasEnabled = query.get('nearlead') !== '0'
    w.askOnAnswer = askNowDefault
    setTileArrived((_lvl, x0, z0, size) => w.wakeLacking(x0, z0, x0 + size, z0 + size))
    return w
  }
  if (isLost()) throw new Error('WebGPU device lost during startup')
  const world = createWorld(device)
  try {
    while (!BAY_ON && !podiumActive && core.ground_at(startX, startZ) < 120 && startX < 400_000) startX += 1280
  } catch (err) {
    try { world.destroy() } catch { /* ignore */ }
    throw err
  }
  const earlyAt = arrive
    ? arrive.at.map((c) => c / M)
    : stageWorkbench && !query.has('at')
      ? podiumActive
        ? [5.8, Math.max(0, core.ground_at(0, 0) / M) + 2.1, 5.0]
        : [83.5, Math.max(-2, core.ground_at(760, 4074) / M) + 2.4, 412.9]
      : numbers(query, 'at', [startX / M, Math.max(core.ground_at(startX, startZ), 0) / M + 12, startZ / M])
  const earlyLook =
    arrive && !query.has('look')
      ? [(arrive.yaw * 180) / Math.PI, (arrive.pitch * 180) / Math.PI]
      : stageWorkbench && !query.has('look')
        ? podiumActive
          ? [-131, -8.5]
          : [-53.75, -8.56]
        : numbers(query, 'look', directLL ? [0, -10] : BAY_ON ? [64, 4] : [20, -8])
  // `?fov=` wins, then the arrival's photographed lens, then the player's Settings choice (#1739), then the place's own.
  const earlyFov = Number(query.get('fov') ?? (arrive && upright?.fov) ?? (arrive ? undefined : loadSavedFov()) ?? (directLL ? undefined : LOCAL?.fov) ?? 70)
  const earlyYaw = (earlyLook[0] * Math.PI) / 180
  const earlyPitch = (Math.max(-90, Math.min(90, earlyLook[1])) * Math.PI) / 180
  const earlyEye: readonly [number, number, number] = [earlyAt[0] * M * FINE, earlyAt[1] * M * FINE, earlyAt[2] * M * FINE]
  const applyOpeningFrustum = (eye: readonly [number, number, number], yaw: number, pitch: number, fovDeg: number, only = false) => {
    if (podiumActive) return
    const cp = Math.cos(pitch)
    const aspect = (laid.w || innerWidth || 1280) / Math.max(1, laid.h || innerHeight || 720)
    world.setFrustum(
      {
        eye,
        forward: [Math.sin(yaw) * cp, Math.sin(pitch), -Math.cos(yaw) * cp],
        right: [Math.cos(yaw), 0, Math.sin(yaw)],
        tanHalfX: Math.tan((cappedVerticalFovDeg(fovDeg, aspect) * Math.PI) / 360) * Math.max(0.25, aspect),
      },
      only,
    )
  }
  const introRunwayDir: readonly [number, number] | null =
    query.get('intro') === '1'
      ? [Math.sin(earlyYaw), -Math.cos(earlyYaw)]
      : null
  applyOpeningFrustum(earlyEye, earlyYaw, earlyPitch, earlyFov, false)
  world.update(earlyEye)
  // Build ONLY the critical Frame-1 GPU pipelines in one concurrent Promise.all (#83, #840 Phase 2B);
  // non-Frame-1 passes warm asynchronously after `firstPicture` unless explicitly forced by query flags.
  const savedPinnedScale =
    savedResPrefs?.auto === false && typeof savedResPrefs.scale === 'number' && Number.isFinite(savedResPrefs.scale)
      ? Math.max(0.25, Math.min(1.5, savedResPrefs.scale))
      : null
  const initRenderScale = query.has('scale')
    ? bounded(query.get('scale'), BUDGET.maxRenderScale, 0.25, 1.5)
    : (savedPinnedScale ?? BUDGET.maxRenderScale)
  const savedUpMode =
    typeof savedUpPrefs?.mode === 'string' && (UPSCALE_MODES as readonly string[]).includes(savedUpPrefs.mode)
      ? (savedUpPrefs.mode as UpscaleMode)
      : null
  const savedSharpness =
    typeof savedUpPrefs?.sharpness === 'number' && Number.isFinite(savedUpPrefs.sharpness)
      ? Math.round(Math.max(0, Math.min(1, savedUpPrefs.sharpness)) * 100) / 100
      : null
  const taaAsked = query.has('taa') ? query.get('taa') !== '0' : savedUpMode !== null ? savedUpMode !== 'off' : bootSpec.upscale !== 'off'
  const upscalePinned = query.has('taa')
  const upscaleMode: UpscaleMode = hasCompute && taaAsked ? (savedUpMode && savedUpMode !== 'off' && !upscalePinned ? savedUpMode : 'tsr') : 'off'
  /** The governor's range for an upscaler, quality tier, and optional preset ceiling (#704, #1598). */
  const scaleRangeForBound = (
    mode: UpscaleMode,
    tier: QualityTier = bootTier,
    fastShade = bootFeatures.fastShade,
    presetScale: number | null = null,
    stepMask: number = activeStepMask(bootFeatures, tier, phone),
  ) => scaleRangeFor(mode, tier, fastShade, phone, presetScale, stepMask)
  const taaEnabled = upscaleMode !== 'off' && hasCompute
  const sharpPinned = query.has('taa_sharp')
  const taaSharpness = sharpPinned ? bounded(query.get('taa_sharp'), 0.34, 0, 1) : savedSharpness ?? (bootSpec.taaSharp && !bootFeatures.fastShade ? 0.34 : 0)
  const userSetUpscale = savedUpMode !== null || upscalePinned
  const userSetSharpness = savedSharpness !== null || sharpPinned
  const userSetMotionBlur = savedBlurPref !== null
  const clusterLightsAsked = query.get('cluster_lights') !== '0'
  // One owner (#1664): `qualityProfileFor` resolves every tier, feature and `?query` override once, and the
  // allocations below read its answer instead of re-deriving defaults here, so what boot allocates is what the frame dispatches.
  const giParam = query.get('gi')
  const restirParam = query.get('restir')
  const gtaoParam = query.get('gtao')
  const fastShadeParam = query.get('fast_shade')
  const autotileParam = query.get('autotile')
  const splitReflParam = query.get('split_refl')
  const giOverride: boolean | null = giParam === '1' ? true : giParam === '0' ? false : null
  const restirOverride: boolean | null = restirParam === '1' ? true : restirParam === '0' ? false : null
  const bootProfile = qualityProfileFor(bootTier, bootFeatures, {
    phone, xr: budgetTier === 'xr', hasCompute, stageWorkbench, query, giOverride, restirOverride,
  })
  const dynamic = !query.has('scale') && (savedResPrefs?.auto ?? !podiumHost)
  const activeMaxCanvasPixels = canvasBudgetFor(bootProfile, budgetTier, dynamic, bootAuto, bootDisplay, adapterHints)
  const initMax: [number, number] = capCanvasSize(
    (laid.w || innerWidth || 1280) * initDpr,
    (laid.h || innerHeight || 720) * initDpr,
    activeMaxCanvasPixels,
  )
  const renderMax: [number, number] = [Math.max(1, Math.round(initMax[0] * initRenderScale)), Math.max(1, Math.round(initMax[1] * initRenderScale))]
  const dynShadowsParam = query.get('dyn_shadows')
  const dynShadowsAsked = bootProfile.dynShadows
  const skyLutAsked = query.get('sky_lut') !== '0'
  const volCloudsParam = query.get('vol_clouds')
  const volCloudsAsked = bootProfile.volClouds
  const froxelFogParam = query.get('froxel_fog')
  const froxelFogAsked = bootProfile.froxelFog
  const giAlloc = bootProfile.gi
  const restirAlloc = bootProfile.restir
  const gtaoAlloc = bootProfile.gtao
  const sparseVisAlloc = bootProfile.sparseVis
  const splitReflAlloc = bootProfile.splitRefl
  const bootFastShade = bootProfile.fastShade
  const bootAutotile = bootProfile.autotile
  const halfInitMax: [number, number] = [Math.max(1, (renderMax[0] + 1) >> 1), Math.max(1, (renderMax[1] + 1) >> 1)]
  const clusterLightsEnabled = clusterLightsAsked && hasCompute
  const dynShadowsEnabled = dynShadowsAsked
  const skyLutEnabled = skyLutAsked && hasCompute
  const volCloudsEnabled = volCloudsAsked && hasCompute
  const froxelFogEnabled = froxelFogAsked && hasCompute
  // Env-probe cubemap face size by tier (capped by device class: phone 64, tablet/xr 128); `?probeSize=64|128|256` overrides (#584).
  const probeSizeAsked = Number(query.get('probeSize'))
  const probeSizeForBound = (tier: QualityTier): EnvProbeSize => probeSizeFor(tier, phone, budgetTier)
  const envProbeSize: EnvProbeSize = isEnvProbeSize(probeSizeAsked) ? probeSizeAsked : probeSizeForBound(bootTier)
  // Keep deterministic test paths waiting cleanly when explicitly requested by query flags or workbench mode.
  const eagerAll = stageWorkbench
  const eagerTaa = eagerAll || (query.has('taa') && taaAsked)
  const eagerDynShadows = eagerAll || (query.has('shadows') && query.get('shadows') !== '0') || (dynShadowsParam !== null && dynShadowsParam !== '0')
  const eagerSkyLut = eagerAll || query.get('sky_lut') === '1'
  const eagerVolClouds = eagerAll || volCloudsParam === '1'
  const eagerFroxelFog = eagerAll || froxelFogParam === '1'
  const eagerGi = giParam === '1'
  const eagerRestir = restirParam === '1'
  const eagerCluster = eagerAll || query.get('cluster_lights') === '1' || eagerRestir || eagerGi
  const eagerGtao = gtaoParam === '1'
  const eagerFog = eagerAll || (query.has('fog') && Number(query.get('fog')) > 0)
  const eagerSpace = earlyAt[1] > 6_000
  const eagerNight = (() => {
    const h = query.get('hour')
    if (h === null) return false
    const n = Number(h)
    return Number.isFinite(n) && (n < 7 || n > 17.5)
  })()
  const deferPass = { defer: !eagerAll }

  return {
    device,
    context,
    setPortal,
    getPortalAlpha: () => portalAlpha,
    setGpu,
    core,
    getInner,
    swapInner,
    adapterHints,
    initDpr,
    bootDisplay,
    hasCompute,
    bootAuto,
    hasExplicitTier,
    hasSavedTier,
    budgetTier,
    autoTier,
    savedResPrefs,
    savedLegacyGfx,
    savedUpPrefs,
    savedBlurPref,
    tierPinned,
    bootTier,
    bootFeatures,
    bootSpec,
    bootProfile,
    MAIN_BUDGET,
    MOVER_BUDGET,
    applyMainBudget,
    nearMain,
    upright,
    directLL,
    arrive,
    startX,
    startZ,
    underfootPromise,
    releasedPromise,
    grid,
    merge,
    world,
    createWorld,
    farAsked,
    expectFar,
    askNowDefault,
    earlyAt,
    earlyLook,
    earlyFov,
    earlyYaw,
    earlyPitch,
    earlyEye,
    introRunwayDir,
    applyOpeningFrustum,
    activeMaxCanvasPixels,
    initMax,
    initRenderScale,
    renderMax,
    halfInitMax,
    taaAsked,
    upscalePinned,
    upscaleMode,
    scaleRangeFor: scaleRangeForBound,
    taaEnabled,
    sharpPinned,
    taaSharpness,
    userSetUpscale,
    userSetSharpness,
    userSetMotionBlur,
    clusterLightsAsked,
    dynShadowsParam,
    dynShadowsAsked,
    skyLutAsked,
    volCloudsParam,
    volCloudsAsked,
    froxelFogParam,
    froxelFogAsked,
    giParam,
    restirParam,
    gtaoParam,
    fastShadeParam,
    autotileParam,
    splitReflParam,
    giAlloc,
    restirAlloc,
    gtaoAlloc,
    sparseVisAlloc,
    splitReflAlloc,
    bootFastShade,
    bootAutotile,
    giOverride,
    restirOverride,
    clusterLightsEnabled,
    dynShadowsEnabled,
    skyLutEnabled,
    volCloudsEnabled,
    froxelFogEnabled,
    probeSizeAsked,
    probeSizeFor: probeSizeForBound,
    envProbeSize,
    eagerAll,
    eagerTaa,
    eagerDynShadows,
    eagerSkyLut,
    eagerVolClouds,
    eagerFroxelFog,
    eagerGi,
    eagerRestir,
    eagerCluster,
    eagerGtao,
    eagerFog,
    eagerSpace,
    eagerNight,
    deferPass,
  }
}

export interface BootEngineShellDeps {
  readonly query: URLSearchParams
  readonly canvas: HTMLCanvasElement
  readonly laid: { readonly w: number; readonly h: number }
  readonly phone: boolean
  readonly stageWorkbench: boolean
  readonly podiumActive: boolean
  readonly podiumHost?: PodiumHost | undefined
  readonly controls: Input
  readonly over: Hud
  readonly report: Pick<Report, 'env'> & { faults?: unknown }
  readonly isLost: () => boolean
  readonly onGpuReady?: (gpu: Gpu) => void
  readonly onBudgetTier?: BootWorldDeps['onBudgetTier']
  readonly place?: PlaceManifest | null
}

export interface BootShell extends LobbyJoinResult, BootWorldResult {
  readonly gpu: Gpu
}

/**
 * Runs the full early boot sequence: lobby join gating, parallel WebGPU + WASM core init,
 * optional device-loss hook wiring, hardware/preset resolution, World creation, and opening frustum setup.
 */
export async function bootEngineShell(deps: BootEngineShellDeps): Promise<BootShell> {
  deps.report.env = environment()
  // While somebody types a name or a password the graphics open behind the card. (A failure is heard where it is awaited.)
  const opening = startJoin({ hud: deps.over, input: deps.controls }) ? openGpuAndCore() : null
  opening?.catch(() => {})
  const lobby = await resolveLobbyJoin({ query: deps.query, over: deps.over, controls: deps.controls, place: deps.place })
  // `?start=` (#2504) opens in the sky its place was chosen in; what the address says of the sky wins, and a world
  // joined has its host's.
  const start = lobby.joined ? null : startAsked(deps.query)
  if (start) for (const [name, value] of Object.entries(start.sky)) if (!deps.query.has(name)) deps.query.set(name, String(value))
  loading.stageProgress?.('gpu', 0, 'Opening graphics and loading the engine')
  const { gpu, innerInit } = await (opening ?? openGpuAndCore())
  let bootLost = false
  gpu.onLost(() => { bootLost = true })
  const isBootLost = () => bootLost || deps.isLost()
  try {
    const webkit = isWebKit()
    const slots = compileSlotsFor({
      phone: deps.phone,
      webkit,
      cores: navigator.hardwareConcurrency,
      memoryGb: (navigator as Navigator & { deviceMemory?: number }).deviceMemory,
    })
    initPipelineRegistry(gpu.device, {
      onBootCompile: loading.compiling,
      mode: deps.stageWorkbench ? 'studio' : deps.podiumActive ? 'podium' : 'play',
      maxConcurrentCompiles: slots.total,
      maxHeavyCompiles: slots.heavy,
      // WebKit compiles at the first draw and freezes for it, so there every variant stays behind the loader.
      upgrades: !webkit && !deps.stageWorkbench && !deps.podiumActive && deps.query.get('shader_upgrades') !== '0',
    })
    if (isBootLost()) throw new Error('WebGPU device lost during startup')
    loading.step('gpu', 'Checking graphics settings')
    const worldBoot = await bootWorldAndConfig({
      gpu,
      innerInit,
      query: deps.query,
      canvas: deps.canvas,
      laid: deps.laid,
      phone: deps.phone,
      stageWorkbench: deps.stageWorkbench,
      podiumActive: deps.podiumActive,
      podiumHost: deps.podiumHost,
      report: deps.report,
      isLost: isBootLost,
      onBudgetTier: deps.onBudgetTier,
      place: deps.place,
    })
    if (isBootLost()) {
      try { worldBoot.world.destroy() } catch { /* ignore */ }
      throw new Error('WebGPU device lost during startup')
    }
    // Attach live device-loss UI only once startup succeeds so intentional device cleanup on boot failure
    // never fires a secondary device-loss card that clobbers the root-cause boot error (#1669).
    deps.onGpuReady?.(gpu)
    return {
      ...lobby,
      gpu,
      ...worldBoot,
    }
  } catch (err) {
    try { gpu.device.destroy() } catch { /* device already closed */ }
    throw err
  }
}
