// Quality vs Performance, frame pacing, and where the world is streamed ahead (#651 follow-up).
//
// Pure and import-free so the page, the far model, a worker and a Node test all read the same numbers.
//   Tiers:    `phone | tablet | igpu | desktop | ultra | xr` (bay.ts `BUDGETS` owns every memory cap; this owns the clock).
//   Modes:    `quality` is locked near 30 fps with a calibrated 180 degree shutter's motion blur; `performance` near 60.
//             Each lock is a whole fraction of the display's refresh (#704): 33 and 55 on 165 Hz, 36 and 72 on 144 Hz.
//             XR has no 30 fps: a headset below its stereo floor is sick-making, so both modes hold >= 72 fps and blur is off.
//   Pacing:   `createFixedStep` runs the sim at 120/240 Hz in fixed steps and says how far between two sim states the
//             picture is (render interpolation); `createFramePacer` measures the display's refresh (`createRefreshMeter`)
//             and locks drawing to the whole number of refreshes nearest the mode's rate (`refreshesPerFrame`).
//   Streaming: `lookahead` shifts the prefetch centre forward along the velocity (up to ~350-500 m at 150 mph).
// Strictly erasable TypeScript (Node strips the types): no enums, namespaces or parameter properties.

export type BudgetTier = 'phone' | 'tablet' | 'igpu' | 'desktop' | 'ultra' | 'xr'
export type PerfMode = 'quality' | 'performance'

/** The frame the look (glow.ts `GlowLookInput.motionBlur`, `motionBlurMaxPx`) is given, with its clamps (`0..1`, `4..48`). */
export interface MotionBlurLook { readonly motionBlur: number; readonly motionBlurMaxPx: number }

export interface PerfProfile {
  readonly tier: BudgetTier
  readonly mode: PerfMode
  /** Frames drawn a second the pacer allows (`quality`: a locked cap; `performance`: the display's rate, up to this). */
  readonly targetFps: number
  /** Whether `targetFps` is a lock (frames are held back to it) or a ceiling the display's own rate reaches first. */
  readonly locked: boolean
  /** The lowest rate the tier may fall to before the page should shed load (XR: the stereo comfort floor). */
  readonly floorFps: number
  /** Fixed physics/world steps a second, decoupled from drawing (`createFixedStep`). */
  readonly simHz: number
  /** Camera shutter angle in degrees the blur is calibrated to (`0` = none). */
  readonly shutterAngle: number
  /** What to give the look's `motionBlur` / `motionBlurMaxPx`, calibrated to `shutterAngle`. */
  readonly look: MotionBlurLook
}

/** Motion blur strength for a shutter: the velocity buffer is a rendered frame's travel, so a `angle` degree shutter blurs `angle / 360` of it. */
export const shutterBlur = (shutterAngle: number): number => Math.max(0, Math.min(1, shutterAngle / 360))

const MAX_PX_LO = 4, MAX_PX_HI = 48
const blurLook = (shutterAngle: number, maxPx: number): MotionBlurLook =>
  shutterAngle > 0 ? { motionBlur: shutterBlur(shutterAngle), motionBlurMaxPx: Math.max(MAX_PX_LO, Math.min(MAX_PX_HI, maxPx)) } : { motionBlur: 0, motionBlurMaxPx: 24 }

interface TierPace {
  readonly simHz: number
  readonly quality: { readonly fps: number; readonly locked: boolean; readonly floor: number; readonly shutter: number; readonly maxPx: number }
  readonly performance: { readonly fps: number; readonly locked: boolean; readonly floor: number; readonly shutter: number; readonly maxPx: number }
}
/**
 * Per tier: the sim rate and each mode's pace. A 180 degree shutter at a locked 30 fps exposes 1/60 s (film's look, and
 * what the 30 fps picture needs to read as smooth); the 60+ fps mode needs less (90 degrees, 1/240 s at 60 fps).
 * A phone draws no blur in `performance` to spare the pass. XR draws none at all and never locks below 72 fps.
 */
export const PACE: Readonly<Record<BudgetTier, TierPace>> = {
  phone: { simHz: 60, quality: { fps: 30, locked: true, floor: 24, shutter: 180, maxPx: 24 }, performance: { fps: 60, locked: false, floor: 30, shutter: 0, maxPx: 16 } },
  tablet: { simHz: 60, quality: { fps: 30, locked: true, floor: 24, shutter: 180, maxPx: 28 }, performance: { fps: 60, locked: false, floor: 30, shutter: 90, maxPx: 16 } },
  igpu: { simHz: 60, quality: { fps: 30, locked: true, floor: 30, shutter: 0, maxPx: 16 }, performance: { fps: 60, locked: false, floor: 30, shutter: 0, maxPx: 16 } },
  desktop: { simHz: 120, quality: { fps: 30, locked: true, floor: 30, shutter: 180, maxPx: 32 }, performance: { fps: 60, locked: false, floor: 45, shutter: 90, maxPx: 20 } },
  ultra: { simHz: 240, quality: { fps: 30, locked: true, floor: 30, shutter: 180, maxPx: 36 }, performance: { fps: 120, locked: false, floor: 60, shutter: 90, maxPx: 24 } },
  xr: { simHz: 120, quality: { fps: 72, locked: true, floor: 72, shutter: 0, maxPx: 4 }, performance: { fps: 90, locked: false, floor: 72, shutter: 0, maxPx: 4 } },
}

/** The profile for a tier and mode. */
export function perfProfile(tier: BudgetTier, mode: PerfMode): PerfProfile {
  const t = PACE[tier], m = t[mode]
  return { tier, mode, targetFps: m.fps, locked: m.locked, floorFps: m.floor, simHz: t.simHz, shutterAngle: m.shutter, look: blurLook(m.shutter, m.maxPx) }
}

/** `performance` unless a stored choice says `quality`: the default every tier opens in. */
export const DEFAULT_MODE: PerfMode = 'performance'
export const parseMode = (said: unknown): PerfMode | null => (said === 'quality' || said === 'performance' ? said : null)
const KEY = 'vw.perfmode'
/** Reads the stored mode (`storage` is the save's `save.prefs` on the page, a Map-backed stand-in in a check); a blocked or empty store is the default. */
export function readMode(storage: { getItem(k: string): string | null } | null | undefined): PerfMode {
  try { return parseMode(storage?.getItem(KEY)) ?? DEFAULT_MODE } catch { return DEFAULT_MODE }
}
/** Stores the mode; says whether it was kept (private windows refuse). */
export function writeMode(mode: PerfMode, storage: { setItem(k: string, v: string): void } | null | undefined): boolean {
  try { if (!storage) return false; storage.setItem(KEY, mode); return true } catch { return false }
}

/**
 * The Graphics presets (#704, #811 follow-up): unified visual quality tiers (`min`, `med`, `high`, `ultra`) and `custom`.
 * Each preset targets responsive frame pacing (`performance`, near 60 fps or display-matched, with dynamic resolution on),
 * while hardware auto-detection selects the initial tier before boot (`detectQualityTier`) and can be re-triggered at any
 * time from Settings. `custom` starts from the active tier and exposes individual graphics toggles, FPS limit, dynamic
 * resolution, upscaling, and motion blur.
 */
export type QualityTier = 'min' | 'med' | 'high' | 'ultra'
export const QUALITY_TIERS: readonly QualityTier[] = ['min', 'med', 'high', 'ultra']
export const parseQualityTier = (said: unknown): QualityTier | null =>
  said === 'min' || said === 'med' || said === 'high' || said === 'ultra' ? said : null

export type GraphicsSetup = QualityTier | 'custom'
export const SETUPS: readonly GraphicsSetup[] = ['min', 'med', 'high', 'ultra', 'custom']
export const parseSetup = (said: unknown): GraphicsSetup | null =>
  said === 'custom' ? 'custom' : parseQualityTier(said)

/** Wet-road, puddle, water & storefront-glass reflection quality for player and traffic cars. */
export type CarReflectionQuality = 'off' | 'low' | 'med' | 'high' | 'ultra'
export const CAR_REFLECTION_QUALITIES: readonly CarReflectionQuality[] = ['off', 'low', 'med', 'high', 'ultra']
export const parseCarReflectionQuality = (said: unknown): CarReflectionQuality | null =>
  said === 'off' || said === 'low' || said === 'med' || said === 'high' || said === 'ultra' ? said : null

/** Individual visual feature toggles configurable in `Custom` and preset per quality tier. */
export interface QualityFeatures {
  /** Sun shadow maps & dynamic entity shadows. */
  readonly shadows: boolean
  /** Water & glass reflections (and split-res reflection trace on High/Ultra). */
  readonly mirrors: boolean
  /** GTAO, volumetric clouds & froxel fog. */
  readonly volumetrics: boolean
  /** Voxel Global Illumination & ReSTIR-DI (and sparse vis / split reflections). */
  readonly gi: boolean
  /** 720p canvas pixel cap, `FAST_SHADE`, and coarser raymarch LOD (`1.75`) for integrated/low-power GPUs. */
  readonly fastShade: boolean
  /** Optional explicit Custom override for player & traffic car reflections (`'off' | 'low' | 'med' | 'high' | 'ultra'`). */
  readonly carReflections?: CarReflectionQuality
}

/** Track C pass scaling levels for GPU-budgeted surface/compute passes (#1600). */
export type TrackCLevel = 'off' | 'low' | 'high'
/** Road surface shader tier: `'basic'` (lean asphalt), `'layered'` (aggregate/tar/puddles), `'full'` (+ downhill runoff compute). */
export type RoadSurfaceMode = 'basic' | 'layered' | 'full'
/** Hero vehicle surface tier: `'basic'` (no surface mask), `'standard'` (PBR + clearcoat), `'full'` (+ detail atlas / flake / rain beads). */
export type HeroSurfaceMode = 'basic' | 'standard' | 'full'
/** Skinned character PBR LOD tier: `'low'` (fast crowd falloff), `'med'` (balanced), `'high'` (full tactile skin/hair/cloth/eyes). */
export type CharPbrLod = 'low' | 'med' | 'high'
/** Track C V4 optics / compute fluid tier: `'off'` (0 ms), `'paced'` (selective high-ROI V4), `'full'` (all V4 passes). */
export type V4OpticsMode = 'off' | 'paced' | 'full'

/** All 12 explicit Track C V1–V4 pass knobs controlled by `QualitySpec` (#1600). */
export interface TrackCSpec {
  /** V1 screen-space micro contact shadows (`gtao.ts` `createContactShadowPass`). */
  readonly contactShadows: boolean
  /** V1 toroidal GPU ambient-life volumes (`ambient-air.ts`). */
  readonly ambientAir: boolean
  /** V2 rolling 2D ground-trail render target (`ground-trails.ts`: `'off'`, `'low'` 1024², `'high'` 2048²). */
  readonly groundTrails: TrackCLevel
  /** V2 brickmap smooth/bent normals, crevice AO & on-stream weathering (`brick-surface.ts`). */
  readonly brickSurface: TrackCLevel
  /** V2 3D wind/shockwave compute field, foliage ray-warp, wire dynamics & cloth banners (`wind-field.ts`). */
  readonly windField: boolean
  /** V2 seeded upper-story parallax windows (`upper-window.ts`, WGSL `override USE_UPPER_WINDOW`). */
  readonly upperWindow: boolean
  /** V3 layered asphalt, wet-road surface & downhill rain runoff (`road-surface.ts`, `road-runoff.ts`). */
  readonly roadSurface: RoadSurfaceMode
  /** V3 hero vehicle surface mask, clearcoat/flake & optics detail (`hero-mesh/`, `vehicle-surface.ts`). */
  readonly heroSurface: HeroSurfaceMode
  /** V3 character & NPC tactile PBR shader & crowd LOD bias (`characters.ts`, `character-surface.ts`). */
  readonly charPbrLod: CharPbrLod
  /** V4 third-person combat optics: ADS bokeh, thermal scanner, heat wakes & rim (`combat-optics.ts`). */
  readonly combatOptics: V4OpticsMode
  /** V4 high-speed driving optics, aero vortices, exhaust backfires & rain rooster-tails (`driving-optics.ts`, `driving-vfx.ts`). */
  readonly drivingOptics: V4OpticsMode
  /** V4 GPU compute fluids & atmosphere: shallow-water wakes, 32³ smoke, voxel debris, coastal drift & heat mirage (`water.ts`, `smoke-grid.ts`, `atmosphere-optics.ts`). */
  readonly gpuFluids: V4OpticsMode
}

export const TRACK_C_KNOB_NAMES = [
  'contactShadows',
  'ambientAir',
  'groundTrails',
  'brickSurface',
  'windField',
  'upperWindow',
  'roadSurface',
  'heroSurface',
  'charPbrLod',
  'combatOptics',
  'drivingOptics',
  'gpuFluids',
] as const satisfies readonly (keyof TrackCSpec)[]

export interface QualitySpec extends QualityFeatures, TrackCSpec {
  readonly maxCanvasPixels: number
  readonly marchDetail: number
  /** Far-model face screen-size cutoff in pixels (`far.ts` `detail`, default 0.75; coarser on `min` for integrated GPUs, #941). */
  readonly farDetail: number
  readonly autotile: boolean
  readonly dynShadows: boolean
  readonly dynShadowSize: number
  readonly gtao: boolean
  readonly volClouds: boolean
  readonly froxelFog: boolean
  readonly froxelDims: readonly [number, number, number]
  readonly restir: boolean
  readonly sparseVis: boolean
  readonly splitRefl: boolean
  /** Multi-tier wet-road, puddle, water & glass reflections for player and traffic cars. */
  readonly carReflections: CarReflectionQuality
  readonly upscale: 'tsr' | 'off'
  readonly taaSharp: boolean
  readonly taaMeta: boolean
  readonly envProbeSize: 64 | 128 | 256
  readonly motionBlur: boolean
  readonly minRenderScale: number
  /** Emergency lower scale bound unlocked only after every active quality step is shed and GPU time stays severely over budget (#1704). */
  readonly emergencyMinRenderScale: number
  readonly sunSide: number
}

/** Backing canvas pixel cap for desktop `'med'` (1080p) to remove the `min (480k) -> med (Infinity)` cliff on 4K/ultrawide displays (#1600). */
export const DESKTOP_MED_MAX_CANVAS_PIXELS = 2_073_600
/** Automatic overload recovery must respect the crisp floor even after all steps are shed (#1879). */
export const EMERGENCY_DESKTOP_MIN_SCALE = 0.8
/** The phone ceiling cannot be set below the phone floor while governed. */
export const EMERGENCY_PHONE_MIN_SCALE = 0.9

export const QUALITY_SPECS: Readonly<Record<QualityTier, QualitySpec>> = {
  min: {
    shadows: true,
    mirrors: true,
    volumetrics: false,
    gi: false,
    fastShade: true,
    maxCanvasPixels: 480_000,
    marchDetail: 4.5,
    farDetail: 12,
    autotile: false,
    dynShadows: false,
    dynShadowSize: 512,
    gtao: false,
    volClouds: false,
    froxelFog: false,
    froxelDims: [80, 48, 32],
    restir: false,
    sparseVis: false,
    splitRefl: false,
    carReflections: 'low',
    upscale: 'off',
    taaSharp: false,
    taaMeta: false,
    envProbeSize: 64,
    motionBlur: false,
    minRenderScale: 0.8,
    // `min` already caps the canvas at 480k px: do not drop further into ~145k px mush (#1704).
    emergencyMinRenderScale: 0.8,
    sunSide: 512,
    contactShadows: false,
    ambientAir: false,
    groundTrails: 'off',
    brickSurface: 'off',
    windField: false,
    upperWindow: false,
    roadSurface: 'basic',
    heroSurface: 'basic',
    charPbrLod: 'low',
    combatOptics: 'off',
    drivingOptics: 'off',
    gpuFluids: 'off',
  },
  med: {
    shadows: true,
    mirrors: true,
    volumetrics: false,
    gi: false,
    fastShade: false,
    maxCanvasPixels: DESKTOP_MED_MAX_CANVAS_PIXELS,
    marchDetail: 1.25,
    farDetail: 1.5,
    autotile: true,
    dynShadows: true,
    dynShadowSize: 512,
    gtao: true,
    volClouds: false,
    froxelFog: false,
    froxelDims: [80, 48, 32],
    restir: false,
    sparseVis: true,
    splitRefl: true,
    carReflections: 'med',
    upscale: 'tsr',
    taaSharp: true,
    taaMeta: false,
    envProbeSize: 128,
    motionBlur: false,
    minRenderScale: 0.8,
    emergencyMinRenderScale: EMERGENCY_DESKTOP_MIN_SCALE,
    sunSide: 1024,
    contactShadows: true,
    ambientAir: false,
    groundTrails: 'low',
    brickSurface: 'off',
    windField: false,
    upperWindow: true,
    roadSurface: 'layered',
    heroSurface: 'standard',
    charPbrLod: 'med',
    combatOptics: 'off',
    drivingOptics: 'off',
    gpuFluids: 'off',
  },
  high: {
    shadows: true,
    mirrors: true,
    volumetrics: true,
    gi: true,
    fastShade: false,
    maxCanvasPixels: Infinity,
    marchDetail: 1,
    farDetail: 0.75,
    autotile: true,
    dynShadows: true,
    dynShadowSize: 1024,
    gtao: true,
    volClouds: false,
    froxelFog: true,
    froxelDims: [128, 72, 48],
    restir: true,
    sparseVis: true,
    splitRefl: true,
    carReflections: 'high',
    upscale: 'tsr',
    taaSharp: true,
    taaMeta: true,
    envProbeSize: 128,
    motionBlur: false,
    minRenderScale: 0.8,
    emergencyMinRenderScale: EMERGENCY_DESKTOP_MIN_SCALE,
    sunSide: 1024,
    contactShadows: true,
    ambientAir: true,
    groundTrails: 'high',
    brickSurface: 'high',
    windField: true,
    upperWindow: true,
    roadSurface: 'full',
    heroSurface: 'full',
    charPbrLod: 'high',
    combatOptics: 'paced',
    drivingOptics: 'paced',
    gpuFluids: 'paced',
  },
  ultra: {
    shadows: true,
    mirrors: true,
    volumetrics: true,
    gi: true,
    fastShade: false,
    maxCanvasPixels: Infinity,
    marchDetail: 1,
    farDetail: 0.75,
    autotile: true,
    dynShadows: true,
    dynShadowSize: 2048,
    gtao: true,
    volClouds: true,
    froxelFog: true,
    froxelDims: [200, 112, 80],
    restir: true,
    sparseVis: true,
    splitRefl: true,
    carReflections: 'ultra',
    upscale: 'tsr',
    taaSharp: true,
    taaMeta: true,
    envProbeSize: 256,
    motionBlur: true,
    minRenderScale: 0.85,
    emergencyMinRenderScale: 0.85,
    sunSide: 1024,
    contactShadows: true,
    ambientAir: true,
    groundTrails: 'high',
    brickSurface: 'high',
    windField: true,
    upperWindow: true,
    roadSurface: 'full',
    heroSurface: 'full',
    charPbrLod: 'high',
    combatOptics: 'full',
    drivingOptics: 'full',
    gpuFluids: 'full',
  },
}

export const qualityFeaturesOf = (tier: QualityTier): QualityFeatures => {
  const s = QUALITY_SPECS[tier]
  return { shadows: s.shadows, mirrors: s.mirrors, volumetrics: s.volumetrics, gi: s.gi, fastShade: s.fastShade }
}

/** Backing canvas pixel cap for phone `'med'` so flagship phones stay sharp (~1.30–1.44M px + RCAS) at 60 fps (#1594, #1600). */
export const PHONE_MED_MAX_CANVAS_PIXELS = 1_440_000
/** Maximum backing canvas pixels for phone `'high'`/`'ultra'` (~1.30–1.60M px sharp ~2x Retina + RCAS, never 2.07M or 0.5x mush, #1598, #1600). */
export const PHONE_MAX_CANVAS_PIXELS = 1_600_000

/** Resolves the effective `QualitySpec` for a tier, applying crisp-first mobile caps while keeping `sparseVis: true` on phones (#1594, #1598, #1600). */
export function qualitySpecFor(tier: QualityTier, phone = false): QualitySpec {
  const s = QUALITY_SPECS[tier]
  if (!phone) return s
  const phoneMed = tier === 'med'
  const phoneMin = tier === 'min' || s.fastShade
  return {
    ...s,
    // Phones prioritize crisp ~1.3–1.6M px internal resolution + RCAS + `sparseVis: true` over stacking heavy
    // volumetrics / GI / ReSTIR / low-ROI Track C passes (#1594, #1598, #1600).
    volumetrics: false,
    gi: false,
    restir: false,
    maxCanvasPixels: Math.min(s.maxCanvasPixels, phoneMed ? PHONE_MED_MAX_CANVAS_PIXELS : PHONE_MAX_CANVAS_PIXELS),
    marchDetail: phoneMed ? Math.max(s.marchDetail, 1.35) : s.marchDetail,
    farDetail: phoneMed ? Math.max(s.farDetail, 1.75) : s.farDetail,
    dynShadows: phoneMed || phoneMin ? false : s.dynShadows,
    dynShadowSize: Math.min(s.dynShadowSize, 512),
    gtao: !phoneMin,
    volClouds: false,
    froxelFog: false,
    froxelDims: [80, 48, 32],
    // Keep RCAS sharpening enabled on non-fastShade phone tiers for crisp ~2x Retina output (#1598).
    taaSharp: !phoneMin,
    taaMeta: false,
    // Keep 2x2 sparse visibility enabled on phones so Pass 1 never falls back to full-res raymarch (#1600).
    sparseVis: true,
    splitRefl: false,
    carReflections: phoneMin ? 'off' : phoneMed ? 'low' : tier === 'ultra' ? 'high' : 'med',
    envProbeSize: 64,
    motionBlur: false,
    // Keep 3x DPR phones in the sharp ~1.3–1.6M px (~2x Retina) band: med caps canvas to 1.44M px (0.95x -> 1.30M px),
    // high/ultra cap to 1.60M px (0.90x -> 1.30M px) — never 0.5x mush (#1598, #1600).
    minRenderScale: phoneMed ? 0.95 : 0.9,
    emergencyMinRenderScale: phoneMed ? 0.95 : EMERGENCY_PHONE_MIN_SCALE,
    sunSide: Math.min(s.sunSide, 512),
    contactShadows: false,
    ambientAir: false,
    groundTrails: 'off',
    brickSurface: 'off',
    windField: false,
    upperWindow: !phoneMin,
    roadSurface: 'basic',
    heroSurface: phoneMin ? 'basic' : 'standard',
    charPbrLod: 'low',
    combatOptics: 'off',
    drivingOptics: 'off',
    gpuFluids: 'off',
  }
}

/**
 * Phase 6 (#1768): Quality-tier scaling & opt-in comparison gates for wavefront secondary-ray sorting,
 * optional NAADF coarse acceleration, 32-bit WebGPU SHaRC / Split Radiance Cascades, and LOD/disocclusion ReSTIR.
 * Strictly OFF on `min`, `med`, and constrained `phone` tiers; heavy Phase 6 passes remain opt-in behind
 * `?gi_phase6=1` (or individual feature query flags) so the Public Release 1 cutline pays 0 B VRAM and 0 ms.
 */
export interface Phase6GiSpec {
  readonly wavefrontRaySort: boolean
  readonly naadfAccel: boolean
  readonly naadfCascades: 0 | 1 | 2
  readonly sharcGi: boolean
  readonly sharcCapacity: number
  readonly splitRadianceCascades: boolean
  readonly restirLodAware: boolean
  readonly raySortBins: 0 | 256
  readonly spp: 0 | 1 | 2
  readonly maxSteps: number
  readonly rSplitCells: number
}

export interface Phase6GiQueryOverrides {
  readonly optedIn: boolean
  readonly raySort?: boolean
  readonly naadf?: boolean
  readonly sharc?: boolean
  readonly src?: boolean
  readonly restirLod?: boolean
}

const parseBoolFlag = (raw: string | null): boolean | undefined =>
  raw === '1' || raw === 'true' ? true : raw === '0' || raw === 'false' ? false : undefined

/** Parses opt-in Phase 6 comparison query switches (`?gi_phase6=1`, `?ray_sort=0|1`, `?naadf=0|1`, `?sharc=0|1`, `?src=0|1`, `?restir_lod=0|1`). */
export function parsePhase6GiQuery(query?: URLSearchParams | string | null): Phase6GiQueryOverrides {
  const params = typeof query === 'string'
    ? new URLSearchParams(query)
    : query ?? new URLSearchParams(globalThis.location?.search ?? '')
  const raySort = parseBoolFlag(params.get('ray_sort'))
  const naadf = parseBoolFlag(params.get('naadf'))
  const sharc = parseBoolFlag(params.get('sharc'))
  const src = parseBoolFlag(params.get('src'))
  const restirLod = parseBoolFlag(params.get('restir_lod'))
  const phase6 = parseBoolFlag(params.get('gi_phase6'))
  const optedIn = phase6 === true || raySort === true || naadf === true || sharc === true || src === true
  return { optedIn, raySort, naadf, sharc, src, restirLod }
}

const PHASE6_OFF: Phase6GiSpec = {
  wavefrontRaySort: false,
  naadfAccel: false,
  naadfCascades: 0,
  sharcGi: false,
  sharcCapacity: 0,
  splitRadianceCascades: false,
  restirLodAware: false,
  raySortBins: 0,
  spp: 0,
  maxSteps: 0,
  rSplitCells: 0,
}

/**
 * Resolves the active Phase 6 GI & secondary-ray specification for a graphics tier and device class (#1768).
 * Preserves `min` / `med` / `phone` budgets unconditionally (0 B VRAM, 0 pipelines compiled).
 */
export function phase6GiSpecFor(
  tier: QualityTier,
  phone = false,
  overrides?: Phase6GiQueryOverrides | boolean,
): Phase6GiSpec {
  const ov: Phase6GiQueryOverrides = typeof overrides === 'boolean'
    ? { optedIn: overrides }
    : overrides ?? { optedIn: false }

  // Constrained phones and min/med tiers never allocate heavy Phase 6 GI or secondary-ray caches.
  if (phone || tier === 'min' || tier === 'med') return PHASE6_OFF

  const isUltra = tier === 'ultra'
  const restirLodAware = ov.restirLod ?? true
  if (!ov.optedIn) {
    return { ...PHASE6_OFF, restirLodAware }
  }

  const wavefrontRaySort = ov.raySort ?? true
  const naadfAccel = ov.naadf ?? true
  const sharcGi = ov.sharc ?? true
  const splitRadianceCascades = (ov.src ?? true) && sharcGi

  return {
    wavefrontRaySort,
    naadfAccel,
    naadfCascades: naadfAccel ? (isUltra ? 2 : 1) : 0,
    sharcGi,
    sharcCapacity: sharcGi ? (isUltra ? 131_072 : 65_536) : 0,
    splitRadianceCascades,
    restirLodAware,
    raySortBins: wavefrontRaySort ? 256 : 0,
    spp: sharcGi ? (isUltra ? 2 : 1) : 0,
    maxSteps: isUltra ? 128 : 96,
    rSplitCells: isUltra ? 48 : 32,
  }
}

// Even with the upscaler off, a vehicle preview can enable TSR automatically.
export function warmStreetVelocity(phoneMin: boolean, automaticPreview: boolean, upscaleMode: string): boolean {
  return !phoneMin || automaticPreview || upscaleMode === 'tsr'
}

/** Fixed for the visit. Warmup keeps its slice list stable even when a preset changes mid-compile. */
export function environmentLimits(query: URLSearchParams, phone: boolean, hasCompute: boolean, stageWorkbench: boolean) {
  const allowed = (key: string) => query.get(key) !== '0' && (!phone || query.get(key) === '1')
  return {
    groundTrailsWanted: hasCompute && allowed('trails'),
    brickSurfaceWanted: hasCompute && allowed('bricksurf'),
    windFieldWanted: hasCompute && allowed('wind'),
    clothBannersWanted: hasCompute && !phone && query.get('wind') !== '0' && query.get('banners') !== '0',
    ambientAirWanted: !stageWorkbench && allowed('ambient_air'),
  }
}

/** Shared by initial shader creation, live settings and lazy pass owners. Scene conditions (indoors,
 * weather, visible mounts, etc.) can still skip work. Phone grass, cloth, ray warp and runoff stay capped. */
export function environmentEffects(spec: QualitySpec, fastShade: boolean, query: URLSearchParams, phone: boolean,
  limits: ReturnType<typeof environmentLimits>) {
  const windField = !fastShade && limits.windFieldWanted && (spec.windField || query.get('wind') === '1')
  const trails = !fastShade && limits.groundTrailsWanted && (spec.groundTrails !== 'off' || query.get('trails') === '1')
  const bricks = !fastShade && limits.brickSurfaceWanted && (spec.brickSurface !== 'off' || query.get('bricksurf') === '1')
  const groundTrails: TrackCLevel = !trails ? 'off' : phone || spec.groundTrails === 'low' ? 'low' : 'high'
  const brickSurface: TrackCLevel = !bricks ? 'off' : phone || spec.brickSurface === 'low' ? 'low' : 'high'
  const roadSurface: RoadSurfaceMode = phone || fastShade ? 'basic' : spec.roadSurface
  return {
    windField, foliageWarp: windField && !phone, groundTrails, brickSurface, roadSurface,
    clothBanners: !fastShade && limits.clothBannersWanted && (windField || query.get('banners') === '1'),
    ambientAir: !fastShade && limits.ambientAirWanted && (spec.ambientAir || query.get('ambient_air') === '1'),
    grass: !fastShade && !phone && query.get('grass') !== '0',
  }
}

/** Effective settings for one selection. Hardware memory limits never select the shading tier. */
export interface QualityProfile extends QualitySpec {
  readonly tier: QualityTier
  readonly effects: ReturnType<typeof environmentEffects>
  readonly coarseDetail: Pick<QualitySpec, 'marchDetail' | 'farDetail'>
}

export interface QualityContext {
  phone?: boolean
  xr?: boolean
  hasCompute?: boolean
  stageWorkbench?: boolean
  query?: URLSearchParams
  giOverride?: boolean | null
  restirOverride?: boolean | null
}

/** Shared by pass allocation, settings and the governor. Scene visibility can still skip a pass. */
export function qualityProfileFor(tier: QualityTier, features: QualityFeatures = qualityFeaturesOf(tier),
  { phone = false, xr = false, hasCompute = true, stageWorkbench = false, query = new URLSearchParams(),
    giOverride, restirOverride }: QualityContext = {}): QualityProfile {
  const spec = qualitySpecFor(tier, phone)
  const override = (name: string, fallback: boolean) => parseBoolFlag(query.get(name)) ?? fallback
  const fastShade = override('fast_shade', features.fastShade)
  const effects = environmentEffects(spec, fastShade, query, phone, environmentLimits(query, phone, hasCompute, stageWorkbench))
  const mirrors = features.mirrors && query.get('mirrors') !== '0'
  const rawCarRefl = query.get('car_refl')
  const carReflQuery = parseCarReflectionQuality(rawCarRefl) ?? (rawCarRefl === '0' ? 'off' : null)
  const carReflWanted = carReflQuery ?? features.carReflections ?? (fastShade ? qualitySpecFor('min', phone).carReflections : spec.carReflections)
  const carReflClamped: CarReflectionQuality = phone && carReflWanted === 'ultra' ? 'high' : carReflWanted
  const carReflections: CarReflectionQuality = !hasCompute || !mirrors ? 'off' : carReflClamped
  const volumetrics = features.volumetrics && !fastShade && !phone
  const forcedVol = volumetrics && !spec.volumetrics
  const gtao = phone || features.volumetrics === spec.volumetrics ? spec.gtao : volumetrics
  const gi = hasCompute && !fastShade && query.get('gi') !== '0'
    && (giOverride ?? override('gi', features.gi && (!phone || spec.gi)))
  // A direct opt-in can run independently of GI, including on a phone.
  const restirDefault = gi && !xr && (spec.restir || (!phone && features.gi && !spec.gi))
  const restir = hasCompute && !fastShade && query.get('restir') !== '0'
    && (restirOverride ?? override('restir', restirDefault))
  const detail = fastShade ? QUALITY_SPECS.min : spec.fastShade ? QUALITY_SPECS.high : spec
  return {
    ...spec, ...effects, effects, tier, fastShade, mirrors, volumetrics, gi, restir,
    shadows: features.shadows && query.get('shadows') !== '0',
    maxCanvasPixels: fastShade ? QUALITY_SPECS.min.maxCanvasPixels : spec.maxCanvasPixels,
    marchDetail: detail.marchDetail, farDetail: detail.farDetail,
    // Shedding near detail must never bring back distant faces on Min.
    coarseDetail: fastShade ? { marchDetail: 5, farDetail: detail.farDetail } : { marchDetail: 2.25, farDetail: 2 },
    charPbrLod: fastShade ? 'low' : spec.charPbrLod,
    dynShadows: override('dyn_shadows', features.shadows && !fastShade && spec.dynShadows),
    volClouds: hasCompute && override('vol_clouds', volumetrics && (spec.volClouds || forcedVol)),
    froxelFog: hasCompute && override('froxel_fog', volumetrics && (spec.froxelFog || forcedVol)),
    gtao: hasCompute && override('gtao', !fastShade && gtao),
    autotile: override('autotile', !fastShade),
    upperWindow: !fastShade && override('upperparallax', spec.upperWindow),
    sparseVis: spec.sparseVis && (!fastShade || phone),
    splitRefl: query.get('split_refl') !== '0' && spec.splitRefl && mirrors && !fastShade,
    carReflections,
    taaMeta: spec.taaMeta && !fastShade,
    taaSharp: spec.taaSharp && !fastShade,
  }
}

/**
 * Whether a Custom switch can do anything with the others as they are: Fast mode leaves out clouds, fog, AO and global
 * illumination whatever their switches say, and so does a phone. Settings shows such a switch off and locked (#2436).
 */
export const featureWorks = (key: 'shadows' | 'mirrors' | 'volumetrics' | 'gi' | 'fastShade', base: QualityTier, features: QualityFeatures, phone = false): boolean =>
  qualityProfileFor(base, { ...features, [key]: true }, { phone })[key]

export const parseQualityFeatures = (said: unknown): Partial<QualityFeatures> | undefined => {
  if (!said || typeof said !== 'object') return undefined
  const o = said as Record<string, unknown>
  const out: { shadows?: boolean; mirrors?: boolean; volumetrics?: boolean; gi?: boolean; fastShade?: boolean; carReflections?: CarReflectionQuality } = {}
  for (const k of ['shadows', 'mirrors', 'volumetrics', 'gi', 'fastShade'] as const) {
    if (typeof o[k] === 'boolean') out[k] = o[k]
  }
  const carRefl = parseCarReflectionQuality(o.carReflections)
  if (carRefl) out.carReflections = carRefl
  return Object.keys(out).length ? out : undefined
}

/** Auto-detected graphics quality tier from the resolved hardware tier. */
export function detectQualityTier(hardwareTier: BudgetTier): QualityTier {
  if (hardwareTier === 'igpu') return 'min'
  if (hardwareTier === 'phone') return 'med'
  if (hardwareTier === 'ultra') return 'ultra'
  return 'high'
}

/** The frame-rate limits a player may type (Custom). */
export const LIMIT_MIN = 20, LIMIT_MAX = 360
/** A typed limit as a whole number of frames a second in `LIMIT_MIN..LIMIT_MAX`; null when it is not a number. */
export const clampLimit = (typed: unknown): number | null => {
  const n = typeof typed === 'string' && typed.trim() !== '' ? Number(typed) : typed
  return typeof n === 'number' && Number.isFinite(n) ? Math.max(LIMIT_MIN, Math.min(LIMIT_MAX, Math.round(n))) : null
}
/**
 * Custom's frame-rate limit. `fps` is the most frames a second drawn, 0 for every display refresh ("Match display"; a browser's
 * frames are the display's refreshes, so there is no faster). `from` says it is still the lock of the preset Custom was
 * started on until the player edits it.
 */
export interface FpsLimit { readonly fps: number; readonly from?: PerfMode }
export const parseLimit = (said: unknown): FpsLimit | null => {
  if (!said || typeof said !== 'object') return null
  const l = said as { fps?: unknown; unlimited?: unknown; from?: unknown }
  const from = parseMode(l.from) ?? undefined
  // (A `unlimited` kept by the first build of the preset is every refresh, as 0 is.)
  if (l.unlimited === true) return { fps: 0 }
  if (l.fps === 0) return { fps: 0 }
  const fps = clampLimit(l.fps)
  return fps === null ? null : from ? { fps, from } : { fps }
}
/** The refreshes a limit rounds to: the most frames, never over what was typed (`LIMIT_ROUNDING` in `refreshesPerFrame`). */
export const limitRefreshes = (refreshHz: number, fps: number): number => refreshesPerFrame(refreshHz, fps, LIMIT_ROUNDING)

/** The kept resolution and graphics preset choice (`village.resolution`, main.ts): `v` 4 stores unified quality tiers + autoDetect + custom features. */
export const RESOLUTION_VERSION = 4
export interface ResolutionPrefs {
  readonly auto?: boolean
  readonly scale?: number
  readonly setup?: GraphicsSetup
  readonly autoDetect?: boolean
  readonly base?: QualityTier
  readonly features?: Partial<QualityFeatures>
  readonly limit?: FpsLimit
}
/**
 * What a kept resolution says (a parsed `village.resolution`), whatever version wrote it; null when it says nothing.
 * Migrates older v1-v3 `quality` / `performance` saves to `autoDetect: true` so existing devices get hardware auto-detection,
 * while preserving `custom` setups and manual resolution scales.
 */
export function readResolutionPrefs(kept: unknown): ResolutionPrefs | null {
  if (!kept || typeof kept !== 'object') return null
  const r = kept as {
    v?: unknown
    auto?: unknown
    scale?: unknown
    target?: unknown
    setup?: unknown
    autoDetect?: unknown
    base?: unknown
    features?: unknown
    limit?: unknown
  }
  const out: {
    auto?: boolean
    scale?: number
    setup?: GraphicsSetup
    autoDetect?: boolean
    base?: QualityTier
    features?: Partial<QualityFeatures>
    limit?: FpsLimit
  } = {}
  const ver = typeof r.v === 'number' ? r.v : 0
  if (ver >= 4) {
    const setup = parseSetup(r.setup)
    if (setup) out.setup = setup
    if (typeof r.autoDetect === 'boolean') out.autoDetect = r.autoDetect
    const base = parseQualityTier(r.base)
    if (base && out.setup === 'custom') out.base = base
    const features = parseQualityFeatures(r.features)
    if (features && out.setup === 'custom') out.features = features
    const limit = parseLimit(r.limit)
    if (limit) out.limit = limit
  } else if (ver >= 3) {
    if (r.setup === 'custom') {
      out.setup = 'custom'
      out.autoDetect = false
      const limit = parseLimit(r.limit)
      if (limit) out.limit = limit
    } else if (r.setup === 'quality' || r.setup === 'performance') {
      out.autoDetect = true
    } else {
      const setup = parseSetup(r.setup)
      if (setup) out.setup = setup
    }
  } else if (r.target === 30 || r.target === 60) {
    out.autoDetect = true
  } else if (r.target === 0) {
    out.setup = 'custom'
    out.autoDetect = false
    out.limit = { fps: 0 }
  }
  const scale = typeof r.scale === 'number' && Number.isFinite(r.scale) ? r.scale : undefined
  const oldDefault = !(ver >= 2) && r.auto === false && scale !== undefined && Math.abs(scale - 0.67) < 0.005
  if (r.auto === true || oldDefault) out.auto = true
  else if (r.auto === false || scale !== undefined) { out.auto = false; if (scale !== undefined) out.scale = scale }
  return out
}

/** A tier the player (or QA) picked, or `auto`: the hardware decides (bay.ts `budgetTierFor`). */
export type TierChoice = BudgetTier | 'auto'
export const TIER_NAMES: readonly BudgetTier[] = ['phone', 'tablet', 'igpu', 'desktop', 'ultra', 'xr']
export const parseTier = (said: unknown): TierChoice | null => (said === 'auto' || (TIER_NAMES as readonly unknown[]).includes(said) ? (said as TierChoice) : null)
const TIER_KEY = 'vw.tier'
/** The saved tier choice; `auto` when none is saved, it is not a tier, or the store is blocked. */
export function readTier(storage: { getItem(k: string): string | null } | null | undefined): TierChoice {
  try { return parseTier(storage?.getItem(TIER_KEY)) ?? 'auto' } catch { return 'auto' }
}
/** Saves the tier choice (`auto` clears it); says whether it was kept. */
export function writeTier(tier: TierChoice, storage: { setItem(k: string, v: string): void; removeItem?(k: string): void } | null | undefined): boolean {
  try {
    if (!storage || parseTier(tier) === null) return false
    if (tier === 'auto' && storage.removeItem) storage.removeItem(TIER_KEY); else storage.setItem(TIER_KEY, tier)
    return true
  } catch { return false }
}

// ---------------------------------------------------------------------------------------------------------------
// Frame pacing

/** The shortest refresh period believed (250 Hz, over the 240 Hz panels sold): a shorter gap is a duplicate callback,
 *  not a refresh, and no shorter period is read into gaps whose jitter splits them into clusters 4 ms apart. */
export const REFRESH_MIN_MS = 4
/** The shortest gap read at all: under it is a duplicate callback. A 240 Hz panel's 4.17 ms gaps, with a third of a millisecond of rAF jitter, reach 3.3 ms: cut at `REFRESH_MIN_MS` those were dropped and the rest read 230 Hz. */
const GAP_MIN_MS = 3
/** The longest gap a refresh is measured from in `refreshPeriodOf`: longer ones are a hidden tab or a stall, never a refresh's multiple worth reading. */
const REFRESH_MAX_GAP_MS = 250
/** Longest single/near-refresh rAF gap accepted by `createRefreshMeter` (rejects GPU-bound 30+ ms boot frames while still allowing 50 Hz and 165 Hz multi-refresh pairs). */
const METER_MAX_GAP_MS = 25
/** Longest physical display refresh period `createRefreshMeter` will latch (~45.45 Hz, covering 50–240 Hz panels without latching GPU-stalled frames). */
const MAX_DISPLAY_PERIOD_MS = 22
/** Sorted gaps further apart than this are in different clusters (a refresh's rAF jitter spreads a cluster ~2.5 ms wide
 *  at most, with no gap in it this big; clusters a refresh apart at 165 Hz are 3 ms or more apart). */
const CLUSTER_SPLIT_MS = 1
/** A cluster's centre is on a multiple of a candidate period when within this of one: 0.75 ms, or a tenth of the period. */
const ON_MULTIPLE_MS = 0.75, ON_MULTIPLE = 0.1

/**
 * The display's refresh period from requestAnimationFrame deltas (#704), whatever the page made of them: the largest
 * period every cluster of gaps is a whole number of. A page that never draws on a single refresh (Performance at
 * 165 Hz, where every frame took 3, 4 or 5 refreshes) still gives its period, 6.06 ms, where the smallest gap (18.2 ms)
 * does not.
 *   1. The gaps fall into clusters (sorted, split where neighbours are over 1 ms apart); a cluster counts when it holds
 *      at least 3 gaps and 1% of them. Its centre is its median.
 *   2. The smallest centre divided by k = 1, 2, 3 ... is each candidate period, longest first, down to `REFRESH_MIN_MS`.
 *   3. The first candidate every centre is within 0.75 ms (or a tenth of it) of a whole multiple of is the refresh,
 *      refined to the mean of the middle half of each counted gap over its whole number of refreshes.
 * Gaps that are all one multiple (a clean lock, or a page always 4 refreshes late) carry no finer period: that
 * multiple is returned, and only a gap seen on one refresh (the pacer's skipped refreshes, `createRefreshMeter`) says
 * more. Displays over 250 Hz are not read (`REFRESH_MIN_MS`). Null when no cluster counts or no candidate fits.
 */
export function refreshPeriodOf(gaps: ArrayLike<number>): number | null {
  const v: number[] = []
  for (let i = 0; i < gaps.length; i++) { const g = gaps[i]; if (g >= GAP_MIN_MS && g <= REFRESH_MAX_GAP_MS) v.push(g) }
  if (v.length < 3) return null
  v.sort((a, b) => a - b)
  const need = Math.max(3, Math.ceil(v.length * 0.01))
  const centres: number[] = [], counted: number[] = []
  for (let lo = 0; lo < v.length;) {
    let hi = lo + 1
    while (hi < v.length && v[hi] - v[hi - 1] <= CLUSTER_SPLIT_MS) hi++
    if (hi - lo >= need) { centres.push(v[(lo + hi - 1) >> 1]); for (let i = lo; i < hi; i++) counted.push(v[i]) }
    lo = hi
  }
  if (!centres.length) return null
  const m = centres[0]
  for (let k = 1; m / k >= REFRESH_MIN_MS; k++) {
    const p = m / k, tol = Math.min(ON_MULTIPLE_MS, ON_MULTIPLE * p)
    if (!centres.every((c) => Math.abs(c - Math.round(c / p) * p) <= tol)) continue
    // (The mean of the middle half: as robust as the median to a stray, and a finer estimate of a jittered period.)
    const per = counted.map((g) => g / Math.max(1, Math.round(g / p))).sort((a, b) => a - b)
    const q = per.length >> 2, mid = per.slice(q, per.length - q)
    return mid.reduce((a, b) => a + b, 0) / mid.length
  }
  return null
}

export interface RefreshMeter {
  /** The display's refresh period, ms (60 Hz's until one is measured). */
  readonly periodMs: number
  /** `1000 / periodMs`, to one decimal. */
  readonly hz: number
  /** Whether the period was measured (not the 60 Hz assumed before any gaps). */
  readonly known: boolean
  /** Feeds a requestAnimationFrame timestamp (every one, drawn or let go by). */
  sample(nowMs: number): void
  /**
   * Forgets the display: the next estimate is taken as it comes. With `moved` (the window may be on another display
   * now) the period stays as it was, so the pacer keeps its lock, and the next estimate is a candidate only, taken
   * once a second estimate agrees with it (a half-measured rate never locks).
   */
  reset(moved?: boolean): void
}
/** A gap is on a period when it is within this of a whole number of it: 0.4 ms, or 6% of the period where that is more. */
const ON_PERIOD_MS = 0.4, ON_PERIOD = 0.06
/** Half the gaps on a period (one in eight is by chance) say it is the display's. */
const SURE = 0.5
/** What a period nobody said had changed must be beaten by, in that share, before another takes its place. */
const SURER = 0.15
/** The share of the gaps that are whole numbers of `period`: how much a window of them says for it. */
export function shareOnPeriod(gaps: ArrayLike<number>, period: number): number {
  const tol = Math.max(ON_PERIOD_MS, ON_PERIOD * period)
  let on = 0
  for (let i = 0; i < gaps.length; i++) if (Math.abs(gaps[i] - Math.max(1, Math.round(gaps[i] / period)) * period) <= tol) on++
  return gaps.length ? on / gaps.length : 0
}
/**
 * Measures the refresh from every requestAnimationFrame timestamp (#704): `refreshPeriodOf` over the last 64 gaps,
 * every 16 gaps until it is sure (or while a moved window is measured again), then every 32. An estimate is a whole multiple of the known period when the page is behind
 * (it drew no single refresh in the window) and is ignored; one within 3% refines it; anything else is a new display,
 * taken once two estimates in a row agree on it. After `reset` (the window may have moved) the period is kept, and the
 * first estimate is no different: a multiple of the old period is a new display too (120 Hz to 60 reads as 2x), and
 * only an estimate that two in a row agree on replaces it.
 *
 * A page whose graphics card is behind gets its callbacks at any time at all, and what a window of such gaps is read as
 * is chance (#2590: 165 Hz was read as 158, 149 and 69 in one minute's play, and the lock went with it). So each
 * estimate is weighed by the share of the gaps that are on it (`shareOnPeriod`): under half it refines nothing, and it
 * replaces a period only where that one was never sure itself, or where the gaps are on the new one and off the old. (Where
 * the window may have moved they need not be off the old: 60 Hz is on every second refresh of 120. Sure it must be there too.)
 */
export function createRefreshMeter(): RefreshMeter {
  const WINDOW = 64
  const gaps = new Float64Array(WINDOW)
  let filled = 0, at = 0, since = 0, last = -Infinity
  let period = 1000 / 60, known = false, pending = 0
  /** The best share of a window's gaps that was ever on the period. */
  let sure = 0
  /** Set by `reset`: the window may be on another display, so a multiple of the period is not "a page that is behind". */
  let moved = false
  const take = (p: number, share: number) => { period = p; sure = share; pending = 0; moved = false }
  const estimate = () => {
    const seen = filled < WINDOW ? gaps.subarray(0, filled) : gaps
    const p = refreshPeriodOf(seen)
    if (p === null || p > MAX_DISPLAY_PERIOD_MS) return
    const share = shareOnPeriod(seen, p)
    if (!known) { take(p, share); known = true; return }
    const r = p / period
    if (Math.abs(r - 1) < 0.03) {
      if (share >= SURE) period += (p - period) * (sure >= SURE ? 0.25 : 1)
      sure = Math.max(sure, share); pending = 0; moved = false
      return
    }
    const k = Math.round(r)
    if (!moved && k >= 2 && Math.abs(r - k) < 0.08 * k) { pending = 0; return }
    if (sure >= SURE ? share < SURE || (!moved && share < shareOnPeriod(seen, period) + SURER) : share <= sure) { pending = 0; return }
    if (pending > 0 && Math.abs(p / pending - 1) < 0.03) { take(p, share); return }
    pending = p
  }
  return {
    get periodMs() { return period },
    get hz() { return Math.round(10000 / period) / 10 },
    get known() { return known },
    sample(nowMs: number) {
      const g = nowMs - last
      last = nowMs
      if (!(g >= GAP_MIN_MS && g <= METER_MAX_GAP_MS)) return
      gaps[at] = g; at = (at + 1) % WINDOW; if (filled < WINDOW) filled++
      if (++since >= (known && !moved && sure >= SURE ? 32 : 16)) { since = 0; estimate() }
    },
    reset(onAnother = false) { filled = 0; at = 0; since = 0; last = -Infinity; pending = 0; moved = onAnother && known; known = moved; if (!known) sure = 0 },
  }
}

/**
 * How a lock rounds to whole refreshes (`refreshesPerFrame`): Quality's at least its rate (0.1: `floor(refresh / fps +
 * 0.1)`), Performance's the whole fraction of the refresh nearest its rate in frames a second (`'nearest'`).
 */
export const LOCK_ROUNDING: Readonly<Record<PerfMode, number | 'nearest'>> = { quality: 0.1, performance: 'nearest' }
/** Two whole fractions nearer than this to 60 are one tie, which goes to the higher rate: 144 Hz read as 144.1 still gives 72, not 48. */
const TIE_FPS = 0.5
/** A frame-rate limit's rounding (`refreshesPerFrame`): the most frames at or under it, with 6% of a refresh of slack for a measured refresh a hair high (61 Hz read of a 60 Hz panel asked for 30 is still 2 refreshes). */
export const LIMIT_ROUNDING = 0.94
/** Performance draws at least this many times as many frames as Quality, or it is not a mode of its own (the same lock when it cannot). */
export const PERFORMANCE_OVER_QUALITY = 1.5
/**
 * Refreshes per frame for a rate on a display (#704). A number `rounding` is `floor(refreshHz / fps + rounding)`, at
 * least 1: Quality's 0.1 keeps the rate at or just over what was asked (30 on 165 Hz is 5.5 refreshes, so 5: 33 fps, not
 * 27.5; on 144 Hz 4.8, so 4: 36; a 58.6 Hz reading of a 60 Hz panel is still 2); a limit's 0.94 keeps it at or under.
 * `'nearest'` (Performance) is the whole fraction of the refresh nearest `fps` in frames a second: 55 on 165 Hz, 72 on
 * 144 Hz (72 and 48 are equally near, and the higher wins), 45 on 90 Hz, 50 on 100 Hz, 75 on 75 Hz. `fps` 0, or at or
 * above the refresh, is 1. `quality` is Quality's rate when this is Performance's: it never draws fewer than
 * `PERFORMANCE_OVER_QUALITY` times Quality's frames (a refresh count of at most Quality's over 1.5, and never fewer than one).
 */
export function refreshesPerFrame(refreshHz: number, fps: number, rounding: number | 'nearest' = LOCK_ROUNDING.performance, quality = 0): number {
  if (!(fps > 0) || !(refreshHz > 0) || fps >= refreshHz) return 1
  let n: number
  if (rounding === 'nearest') {
    const below = Math.max(1, Math.floor(refreshHz / fps))
    n = Math.abs(refreshHz / (below + 1) - fps) < Math.abs(refreshHz / below - fps) - TIE_FPS ? below + 1 : below
  } else n = Math.max(1, Math.floor(refreshHz / fps + rounding))
  if (!(quality > 0 && quality < fps)) return n
  const q = refreshesPerFrame(refreshHz, quality, LOCK_ROUNDING.quality)
  return Math.min(n, Math.max(1, Math.floor(q / PERFORMANCE_OVER_QUALITY + 1e-9)))
}

export interface FramePacer {
  /** Frames a second asked for (the Settings' 30 or 60, 0 for every refresh). */
  readonly fps: number
  /** Milliseconds between frames at the lock: `vsyncs * period`, 0 when every refresh is drawn. */
  readonly interval: number
  /** The display's refresh period the pacer has measured, ms. */
  readonly period: number
  /** The display's refresh, Hz (`createRefreshMeter`). */
  readonly refreshHz: number
  /** Refreshes per drawn frame (`refreshesPerFrame`): 1 when every refresh is drawn. */
  readonly vsyncs: number
  /** Frames a second the lock gives on this display: `refreshHz / vsyncs` (33 for 30 at 165 Hz). */
  readonly lockedFps: number
  /** Refreshes per drawn frame while `hold` holds drawing to fewer frames than the lock (2 for 30 on a 60 Hz display locked at 60); 0 when it does not. */
  readonly held: number
  /**
   * Holds drawing to one frame every `refreshes` refreshes where that is fewer frames than the lock gives (the
   * governor's, where the lock's rate cannot be held: res-governor.ts `lockMs`), by the same schedule; under 2, or no
   * more than the lock's own, lets go. `interval`, `vsyncs` and `lockedFps` stay the lock's own. A change restarts the schedule.
   */
  hold(refreshes: number): void
  /**
   * Draws a frame every `refreshes` refreshes where that is more frames than the lock gives (`createLockClimber`: 2 on
   * 165 Hz is 82 under a lock of 55), unless `hold` holds drawing to fewer; 0, or no fewer than the lock's own, lets go.
   */
  climb(refreshes: number): void
  /** Refreshes per drawn frame while `climb` draws more frames than the lock; 0 when it does not. */
  readonly climbed: number
  /** True when a frame is due at `nowMs` (and counts it): call once per display refresh (`requestAnimationFrame`). */
  due(nowMs: number): boolean
  /** Forget the schedule (after the tab was hidden, or the mode changed). */
  reset(): void
  /** Forget the display too (the window moved to another one): its refresh is measured again. */
  redetect(): void
}
/**
 * Locks drawing to a whole number of display refreshes (#704): the fraction of the refresh `refreshesPerFrame`
 * picks for `fps` and `rounding` (33 for Quality's 30 on a 165 Hz panel, 55 for Performance's 60), so every frame is on screen for the same number of
 * refreshes. The refresh is measured from the timestamps it is handed (`createRefreshMeter`, every one, so the
 * refreshes it lets go by tell it the single period; a meter handed in is shared, so a new rate keeps what it knows)
 * and re-measured after `redetect`. Within that, it admits the
 * first refresh within half a period of the frame's due time:
 *   - on time (within half a period either side): admitted, and the next frame is due one interval later, nudged a
 *     tenth of the way towards the refresh actually taken, so the schedule follows the display's real rate and never
 *     drifts into its refreshes' jitter (Gate 1 measured a 1.07 ms sd of rAF jitter);
 *   - late (the due refresh was never offered: the GPU or the main thread was behind): admitted, and the schedule
 *     restarts from it. A late frame is never followed by a short catch-up frame (50 ms then 17 ms at 30 on 60 Hz),
 *     which gave the GPU half a budget and made the next frame late too;
 *   - early (more than half a period before the due time): let go by.
 * `fps` at or above the display's rate (or `0`) draws every refresh. `quality` is Quality's rate when `fps` is Performance's.
 * `hold` draws fewer frames than that, as evenly: every `refreshes` refreshes, by the same admission (#941).
 * When the meter is told the window may have moved (`redetect`) the lock it has stays until a new refresh is agreed on,
 * and the schedule restarts, so a display being measured again never gets a half-measured lock.
 */
export function createFramePacer(fps: number, rounding: number | 'nearest' = LOCK_ROUNDING.performance, meter: RefreshMeter = createRefreshMeter(), quality = 0): FramePacer {
  const want = fps > 0 && Number.isFinite(fps) ? fps : 0
  let seen = NaN, vsyncs = 1, interval = 0
  // What `hold` asked for (0: nothing), and the frame drawing is paced at: the lock's, or the hold's where that is longer.
  let asked = 0, pace = 0, over = 0
  let next = -Infinity
  const fit = () => {
    const period = meter.periodMs
    if (period === seen) return
    seen = period
    vsyncs = want > 0 ? refreshesPerFrame(1000 / period, want, rounding, quality) : 1
    interval = want > 0 ? vsyncs * period : 0
    pace = asked > vsyncs ? asked * period : over > 0 && over < vsyncs ? (over > 1 ? over * period : 0) : interval
  }
  fit()
  return {
    fps: want,
    get interval() { return interval },
    get period() { return meter.periodMs },
    get refreshHz() { return meter.hz },
    get vsyncs() { return vsyncs },
    get lockedFps() { return Math.round((10000 / meter.periodMs) / vsyncs) / 10 },
    get held() { return asked > vsyncs ? asked : 0 },
    hold(refreshes: number) {
      const n = refreshes >= 2 && Number.isFinite(refreshes) ? Math.round(refreshes) : 0
      if (n === asked) return
      const was = pace
      asked = n; seen = NaN
      fit()
      if (pace !== was) next = -Infinity
    },
    climb(refreshes: number) {
      const n = refreshes >= 1 && Number.isFinite(refreshes) ? Math.round(refreshes) : 0
      if (n === over) return
      const was = pace
      over = n; seen = NaN
      fit()
      if (pace !== was) next = -Infinity
    },
    get climbed() { return asked <= vsyncs && over > 0 && over < vsyncs ? over : 0 },
    due(nowMs: number): boolean {
      meter.sample(nowMs)
      fit()
      if (pace === 0) return true
      if (next === -Infinity) { next = nowMs + pace; return true }
      const period = meter.periodMs
      const late = nowMs - next
      if (late < -period * 0.5) return false
      next = late > period * 0.75 ? nowMs + pace : next + pace + late * 0.1
      return true
    },
    reset() { next = -Infinity },
    redetect() { meter.reset(true); next = -Infinity },
  }
}

/** What the climber hears of a drawn frame. */
export interface ClimbFrame {
  readonly nowMs: number
  /** The mode's own lock, refreshes a frame (`FramePacer.vsyncs`), and the refresh, ms. */
  readonly base: number
  readonly periodMs: number
  /** What the frame cost the main thread and the graphics card, ms (the card's 0 while it is not known). */
  readonly cpuMs: number
  readonly gpuMs: number
  /** Since the frame before, ms. */
  readonly gapMs: number
}
export interface LockClimber {
  /** Refreshes a frame to draw at: the mode's own lock, or fewer while the frames fit. 0 before it has heard any. */
  readonly refreshes: number
  frame(f: ClimbFrame): void
  /** Back to the mode's lock, the costs heard so far forgotten (another mode, another display, a hidden tab). */
  reset(): void
}
/** Frames heard before a climb, and how much of the shorter frame the 95th of 100 of them may take. */
const CLIMB_FRAMES = 96, CLIMB_FIT = 0.88
/** Of the last so many frames at the higher rate, this many late (a whole refresh or more) and it goes back. */
const FALL_FRAMES = 64, FALL_LATE = 7
/** How long after going back it tries again: first, and at the most, doubling each time; a rate held this long has earned the first again. */
const RETRY_MS = 4000, RETRY_MOST_MS = 60000, EARNED_MS = 20000
/**
 * Climbs over the mode's lock where the frames fit (#2272, #2590). Performance's lock is the whole fraction of the
 * refresh nearest 60: on a 165 Hz display that is 55, however little a frame costs. This hears what each frame takes
 * the main thread and the graphics card, and once 95 of the last 100 would fit in one refresh fewer (3 to 2: 82; 2 to
 * 1: 165) it draws at that. It is a trade of steadiness for rate, so it goes only a refresh at a time, only on
 * evidence, and back as soon as frames come late; each time it has to go back it waits twice as long to try again, so a
 * scene at the edge settles at the lower rate instead of going to and fro.
 */
export function createLockClimber(): LockClimber {
  const costs = new Float64Array(CLIMB_FRAMES), sorted = new Float64Array(CLIMB_FRAMES)
  const late = new Uint8Array(FALL_FRAMES)
  let n = 0, base = 0, period = 0, heard = 0, at = 0
  let lateAt = 0, lateCount = 0, since = 0, retry = RETRY_MS, notBefore = -Infinity
  const forget = () => { heard = 0; at = 0; late.fill(0); lateAt = 0; lateCount = 0 }
  return {
    get refreshes() { return n },
    frame(f: ClimbFrame) {
      if (!(f.base >= 1) || !(f.periodMs > 0)) return
      if (f.base !== base || Math.abs(f.periodMs / period - 1) > 0.05) { base = n = f.base; since = f.nowMs; retry = RETRY_MS; notBefore = -Infinity; forget() }
      period = f.periodMs
      if (n < base) {
        const was = late[lateAt], is = f.gapMs > (n + 0.5) * period ? 1 : 0
        late[lateAt] = is; lateAt = (lateAt + 1) % FALL_FRAMES; lateCount += is - was
        if (lateCount >= FALL_LATE) {
          n++
          if (f.nowMs - since > EARNED_MS) retry = RETRY_MS
          notBefore = f.nowMs + retry; retry = Math.min(RETRY_MOST_MS, retry * 2)
          since = f.nowMs
          forget()
          return
        }
      }
      const cost = Math.max(f.cpuMs, f.gpuMs)
      if (!(cost > 0)) return
      costs[at] = cost; at = (at + 1) % CLIMB_FRAMES; heard++
      if (n <= 1 || heard < CLIMB_FRAMES || heard % 16 !== 0 || f.nowMs < notBefore) return
      sorted.set(costs); sorted.sort()
      if (sorted[Math.floor(CLIMB_FRAMES * 0.95)] > CLIMB_FIT * (n - 1) * period) return
      n--; since = f.nowMs
      forget()
    },
    reset() { n = 0; base = 0; period = 0; forget() },
  }
}

export interface FixedStepResult {
  /** Sim steps to run this frame, each `dt` seconds. */
  readonly steps: number
  /** Seconds per step. */
  readonly dt: number
  /** How far the picture is from the last sim state toward the next, `0..1`: blend `previous -> current` by it. */
  readonly alpha: number
  /** Whole steps thrown away this frame because the page fell more than `maxSteps` behind. */
  readonly dropped: number
}
export interface FixedStep {
  readonly hz: number
  readonly dt: number
  /** Feeds a frame's elapsed milliseconds; says how many fixed steps to run and how far to interpolate. */
  advance(frameMs: number): FixedStepResult
  reset(): void
}
/**
 * "Fix your timestep": the sim runs at exactly `simHz` (120 or 240) whatever the frame rate, so a car's suspension
 * and a rigid body behave the same at 30 fps as at 120, and the picture blends the last two sim states by `alpha`.
 * A frame longer than `maxFrameMs` is clamped (a tab coming back is not a 40 second step), and more than `maxSteps`
 * steps in one frame are dropped, not run (the spiral of death: more steps make the next frame longer).
 */
export function createFixedStep(simHz: number, maxFrameMs = 100, maxSteps = Math.max(1, Math.ceil((simHz * maxFrameMs) / 1000))): FixedStep {
  const stepMs = 1000 / simHz, dt = 1 / simHz
  let acc = 0
  return {
    hz: simHz,
    dt,
    advance(frameMs: number): FixedStepResult {
      acc += Math.max(0, Math.min(maxFrameMs, frameMs))
      let steps = Math.floor(acc / stepMs + 1e-9), dropped = 0
      if (steps > maxSteps) { dropped = steps - maxSteps; steps = maxSteps }
      acc = Math.max(0, acc - (steps + dropped) * stepMs)
      return { steps, dt, alpha: Math.min(1, acc / stepMs), dropped }
    },
    reset() { acc = 0 },
  }
}

/** `previous + (current - previous) * alpha`, written into `out` (render interpolation of a position, a velocity, a quaternion's parts). */
export function blend(previous: ArrayLike<number>, current: ArrayLike<number>, alpha: number, out: number[] | Float32Array | Float64Array): void {
  for (let i = 0; i < out.length; i++) out[i] = previous[i] + (current[i] - previous[i]) * alpha
}

// ---------------------------------------------------------------------------------------------------------------
// Velocity-biased streaming

/** Cells are 10 cm: world positions and the distances below are in cells. */
export const CELLS_PER_M = 10
/** What a tier's lookahead is asked in (bay.ts `BUDGETS.<tier>.lookaheadSeconds`, `lookaheadMaxM`). */
export interface LookaheadParams { readonly seconds: number; readonly maxM: number }
export interface Lookahead {
  /** Offset to add to the eye to get the prefetch centre, cells. */
  readonly dx: number
  readonly dz: number
  /** Its length in metres (`0` when slow). */
  readonly metres: number
  /** Speed on the ground in metres a second. */
  readonly speed: number
}
export const NO_LOOKAHEAD: Lookahead = { dx: 0, dz: 0, metres: 0, speed: 0 }
/** Below this the eye is walking or parked and nothing is biased; it fades in to `FULL_AT` so a crawl does not twitch the centre. */
const BIAS_FROM = 6, FULL_AT = 14
/**
 * The prefetch centre's shift, forward along the velocity (cells a second, x and z): `speed * seconds` metres, no
 * further than `maxM` (the tier's streaming share), and faded in between 6 m/s (13 mph) and 14 m/s (31 mph). At 150 mph
 * (67 m/s) a desktop looks 402 m ahead, an ultra 469 m and an XR headset 369 m; a phone's 150 m cap is its whole spare budget.
 */
export function lookahead(vx: number, vz: number, params: LookaheadParams): Lookahead {
  const speed = Math.hypot(vx, vz) / CELLS_PER_M
  if (!(speed > BIAS_FROM) || !Number.isFinite(speed)) return NO_LOOKAHEAD
  const fade = Math.min(1, (speed - BIAS_FROM) / (FULL_AT - BIAS_FROM))
  const metres = Math.min(params.maxM, speed * params.seconds) * fade
  const k = (metres * CELLS_PER_M) / (speed * CELLS_PER_M)
  return { dx: vx * k, dz: vz * k, metres, speed }
}

export interface VelocityTracker {
  /** Feeds the eye's place (cells) at `nowMs`; returns the smoothed velocity in cells a second. Repeated calls in one frame change nothing. */
  update(x: number, z: number, nowMs: number): readonly [number, number]
  reset(): void
}
/**
 * Smooths the eye's velocity from its positions (exponential, `tauMs`), and forgets it across a jump (a teleport, a
 * camera cut, a tab coming back after `gapMs`, or a speed past `maxSpeed` m/s) so the centre never swings toward where
 * the eye was sent.
 */
export function createVelocityTracker(tauMs = 400, gapMs = 500, maxSpeed = 400): VelocityTracker {
  let px = NaN, pz = NaN, pt = NaN, vx = 0, vz = 0
  const v: [number, number] = [0, 0]
  return {
    update(x: number, z: number, nowMs: number): readonly [number, number] {
      const dt = nowMs - pt
      if (!(dt >= 0)) { px = x; pz = z; pt = nowMs; vx = vz = 0 }
      else if (dt >= 1) {
        if (dt > gapMs || Math.hypot(x - px, z - pz) / (dt / 1000) > maxSpeed * CELLS_PER_M) { vx = vz = 0 }
        else {
          const a = 1 - Math.exp(-dt / tauMs)
          vx += ((x - px) / (dt / 1000) - vx) * a
          vz += ((z - pz) / (dt / 1000) - vz) * a
        }
        px = x; pz = z; pt = nowMs
      }
      v[0] = vx; v[1] = vz
      return v
    },
    reset() { px = pz = pt = NaN; vx = vz = 0 },
  }
}
