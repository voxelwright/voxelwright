import type { BudgetTier } from '../perf-mode.ts'

/**
 * How much a device may hold (#450, #81): a phone's tab is killed long before a laptop's, and a tablet's (a touch
 * screen under 900 points on its short side, or a touch device that says it has 4 GB or less) in between. Read from
 * what the browser says: a worker, which has no screen, says desktop, and is told what to hold by its page.
 */
export function tierOf(d: { touch: number; short: number; memory?: number }): 'phone' | 'tablet' | 'desktop' {
  if (!(d.touch > 0)) return 'desktop'
  if (d.short < 600) return 'phone'
  return d.short < 900 || (d.memory !== undefined && d.memory <= 4) ? 'tablet' : 'desktop'
}

/**
 * Fixed per-tier memory map (#255, #450, #81): every major GPU, Wasm, JS cache, streaming, and play cap is owned
 * here in one place per device class (`phone`, `tablet`, `desktop`, plus `ultra` for an RTX 4090-class GPU and `xr` for a headset; `budgetTierFor` picks them). Distances (`streetRadius`) are in 0.1 m world
 * cells (`4_500 = 450 m`, covering the 360 m drawn radius with 90 m lookahead so at most 4 squares overlap the eye).
 */
export const BUDGETS = {
  phone: {
    keep: [2, 1, 1],
    pageKeep: [4, 1, 0],
    bytes: 16 << 20,
    packCache: 8,
    packBytes: 16 << 20,
    audioCacheBytes: 16 << 20,
    pool: 112,
    workers: 2,
    faces: 1_500_000,
    // The dynamic resolution governor's range (res-governor.ts, #704, #1598), per axis:
    // Crisp Resolution First: phones render sharp ~2x Retina (~1.3-1.6M px via dpr=2 + PHONE_MED_MAX_CANVAS_PIXELS) + RCAS
    // and shed optional passes first before scaling down to 0.90-0.95x — never blurry 0.5x mush.
    // Keep maxRenderScale === qualityRenderScale so idle settling never grows render targets past baseline (#544).
    maxRenderScale: 1.0,
    minRenderScale: 0.9,
    driveMinRenderScale: 0.9,
    qualityRenderScale: 1.0,
    // Cap phone backing canvas + render target allocation to 1.60M px (~2x Retina on 3x DPR phones, ~23% under 1080p)
    // so phone high/ultra stays inside the ~1.3-1.6M px sharp envelope and WebKit's jetsam budget (#544, #1598).
    maxCanvasPixels: 1_600_000,
    sunSide: 512,
    dynShadowSize: 512,
    gi: false,
    restir: false,
    gtao: true,
    volClouds: false,
    froxelFog: false,
    dynShadows: false,
    mirrors: true,
    taa: true,
    fastShade: false,
    marchDetail: 1,
    froxelDims: [80, 48, 32] as readonly [number, number, number],
    taaSharp: true,
    taaMeta: false,
    // Compact prepared TSR (rg32uint statTex = 24 B/px vs 32 B/px, allocated at target-fit allocSize for zero DRS churn)
    // replaces the 7-texture single-pass legacy resolve to cut phone TAA GPU cost by >2x (#1880).
    taaPrepared: true,
    sparseVis: true,
    splitRefl: false,
    signSlot: [256, 64] as readonly [number, number],
    peopleSignSlots: [2, 8] as readonly [number, number],
    mapBldgMinH: 12,
    mapBldgBoxBelow: 48,
    mapRasterDiv: 2,
    mainKeeps: 4,
    moverKeeps: 10,
    maxLiving: 6,
    maxBodies: 48,
    maxFires: 1_200,
    maxFineKept: 2,
    maxStreetFaces: 20,
    streetRadius: 4_500,
    maxStreetSquares: 6,
    namesKept: 8,
    eyes: 1,
    taaHistory: 0.92,
    lookaheadSeconds: 5,
    lookaheadMaxM: 150,
    lighting: { indirect: 'lite', bounce: 0.5, mood: 1, hemisphere: true },
  },
  tablet: {
    keep: [16, 6, 4],
    pageKeep: [10, 4, 4],
    bytes: 36 << 20,
    packCache: 8,
    packBytes: 32 << 20,
    audioCacheBytes: 48 << 20,
    pool: 160,
    workers: 3,
    faces: 5_000_000,
    maxRenderScale: 0.85,
    minRenderScale: 0.8,
    driveMinRenderScale: 0.8,
    qualityRenderScale: 0.8,
    maxCanvasPixels: Infinity,
    sunSide: 1024,
    dynShadowSize: 1024,
    gi: true,
    restir: true,
    gtao: true,
    volClouds: true,
    froxelFog: true,
    dynShadows: true,
    mirrors: true,
    taa: true,
    fastShade: false,
    marchDetail: 1,
    froxelDims: [120, 68, 48] as readonly [number, number, number],
    taaSharp: true,
    taaMeta: true,
    taaPrepared: true,
    sparseVis: true,
    splitRefl: true,
    signSlot: [512, 128] as readonly [number, number],
    peopleSignSlots: [4, 8] as readonly [number, number],
    mapBldgMinH: 0,
    mapBldgBoxBelow: 10,
    mapRasterDiv: 1,
    mainKeeps: 24,
    moverKeeps: 48,
    maxLiving: 16,
    maxBodies: 240,
    maxFires: 12_000,
    maxFineKept: 4,
    maxStreetFaces: 48,
    streetRadius: 12_000,
    maxStreetSquares: 12,
    namesKept: 16,
    eyes: 1,
    taaHistory: 0.9,
    lookaheadSeconds: 5,
    lookaheadMaxM: 300,
    lighting: { indirect: 'full', bounce: 0.85, mood: 1, hemisphere: true },
  },
  /**
   * An integrated desktop GPU (e.g. Intel UHD Graphics 770 / gen-12lp, Iris Xe, Vega 3–8, #811): plenty of system RAM
   * for city streaming, but low ALU & shared-memory bandwidth. Caps the backing canvas to 720p pixel count (921,600 px:
   * 1484x622 on 21:9 3440x1440, 1280x720 on 16:9, compositor-upscaled for free), disables bandwidth-heavy GI/ReSTIR/
   * GTAO/TSR/mirrors/sparseVis, and enables `fastShade` + coarser octree LOD so the game holds 30+ fps out of the box.
   */
  igpu: {
    keep: [16, 8, 6],
    pageKeep: [16, 8, 6],
    bytes: 64 << 20,
    packCache: 16,
    packBytes: 64 << 20,
    audioCacheBytes: 96 << 20,
    pool: 256,
    workers: 6,
    faces: 6_000_000,
    maxRenderScale: 1.0,
    minRenderScale: 0.8,
    // Crisp Resolution First (#1598): igpu caps backing canvas to 720p (921,600 px) / min to 480k px and sheds passes
    // first rather than dropping internal scale to blurry 0.35-0.50x mush.
    driveMinRenderScale: 0.8,
    qualityRenderScale: 0.80,
    maxCanvasPixels: 921_600,
    sunSide: 512,
    dynShadowSize: 512,
    gi: false,
    restir: false,
    gtao: false,
    volClouds: false,
    froxelFog: false,
    dynShadows: false,
    mirrors: true,
    taa: false,
    fastShade: true,
    marchDetail: 1.75,
    froxelDims: [80, 48, 32] as readonly [number, number, number],
    taaSharp: false,
    taaMeta: false,
    // The upscaler's prepared resolve (taa.ts, #704): its two render-size textures are 30 MB at this tier's 720p
    // cap, and it is what keeps the output-size pass small on a GPU that is short of exactly that (#957).
    taaPrepared: true,
    sparseVis: false,
    splitRefl: false,
    signSlot: [512, 128] as readonly [number, number],
    peopleSignSlots: [4, 8] as readonly [number, number],
    mapBldgMinH: 0,
    mapBldgBoxBelow: 10,
    mapRasterDiv: 1,
    mainKeeps: 24,
    moverKeeps: 48,
    maxLiving: 20,
    maxBodies: 160,
    maxFires: 12_000,
    maxFineKept: 6,
    maxStreetFaces: 96,
    streetRadius: 12_000,
    maxStreetSquares: 16,
    namesKept: 16,
    eyes: 1,
    taaHistory: 0.9,
    lookaheadSeconds: 5,
    lookaheadMaxM: 300,
    lighting: { indirect: 'lite', bounce: 0.55, mood: 1, hemisphere: true },
  },
  desktop: {
    keep: [28, 12, 8],
    pageKeep: [28, 12, 8],
    bytes: 96 << 20,
    packCache: 24,
    packBytes: 128 << 20,
    audioCacheBytes: 192 << 20,
    pool: 256,
    workers: 6,
    faces: 12_000_000,
    maxRenderScale: 1.0,
    minRenderScale: 0.8,
    // Crisp Resolution First (#1598): shed optional passes first and clamp desktop scale >= 0.80x (never 0.35-0.50x mush).
    driveMinRenderScale: 0.8,
    qualityRenderScale: 0.85,
    maxCanvasPixels: Infinity,
    sunSide: 1024,
    dynShadowSize: 1024,
    gi: true,
    restir: true,
    gtao: true,
    volClouds: true,
    froxelFog: true,
    dynShadows: true,
    mirrors: true,
    taa: true,
    fastShade: false,
    marchDetail: 1,
    froxelDims: [160, 90, 64] as readonly [number, number, number],
    taaSharp: true,
    taaMeta: true,
    taaPrepared: true,
    sparseVis: true,
    splitRefl: true,
    signSlot: [512, 128] as readonly [number, number],
    peopleSignSlots: [4, 8] as readonly [number, number],
    mapBldgMinH: 0,
    mapBldgBoxBelow: 0,
    mapRasterDiv: 1,
    mainKeeps: 32,
    moverKeeps: 64,
    maxLiving: Infinity,
    // (One thread moves them all, whatever the graphics card: past 240 awake a solver step costs more than the 8.3 ms it
    // moves on, and the world falls behind. Measured by test/city-demolition.mjs on the RTX 4090's host, #1924.)
    maxBodies: 240,
    maxFires: 60_000,
    maxFineKept: 8,
    maxStreetFaces: 192,
    streetRadius: 15_000,
    maxStreetSquares: Infinity,
    namesKept: 32,
    eyes: 1,
    taaHistory: 0.9,
    lookaheadSeconds: 6,
    lookaheadMaxM: 500,
    lighting: { indirect: 'full', bounce: 1, mood: 1, hemisphere: true },
  },
  /** An RTX 4090-class desktop (24 GB, `ultraGpu`): 2048 shadow maps, twice the desktop's faces and street, the finest froxels, and a 1.0 render scale (supersampling stays opt-in: a 4K display must not draw 5K). */
  ultra: {
    keep: [48, 20, 14],
    pageKeep: [48, 20, 14],
    bytes: 256 << 20,
    packCache: 48,
    packBytes: 256 << 20,
    audioCacheBytes: 256 << 20,
    pool: 512,
    workers: 12,
    faces: 24_000_000,
    maxRenderScale: 1.0,
    minRenderScale: 0.8,
    // Crisp Resolution First (#1598): shed optional passes first and clamp desktop scale >= 0.80x (never 0.35-0.50x mush).
    driveMinRenderScale: 0.8,
    qualityRenderScale: 0.85,
    maxCanvasPixels: Infinity,
    sunSide: 2048,
    dynShadowSize: 2048,
    gi: true,
    restir: true,
    gtao: true,
    volClouds: true,
    froxelFog: true,
    dynShadows: true,
    mirrors: true,
    taa: true,
    fastShade: false,
    marchDetail: 1,
    froxelDims: [240, 135, 96] as readonly [number, number, number],
    taaSharp: true,
    taaMeta: true,
    taaPrepared: true,
    sparseVis: true,
    splitRefl: true,
    signSlot: [512, 128] as readonly [number, number],
    peopleSignSlots: [4, 8] as readonly [number, number],
    mapBldgMinH: 0,
    mapBldgBoxBelow: 0,
    mapRasterDiv: 1,
    mainKeeps: 64,
    moverKeeps: 128,
    maxLiving: Infinity,
    // (The desktop's: its one thread is no faster for the graphics card. 640 took 200 ms a step, #1924.)
    maxBodies: 240,
    maxFires: 120_000,
    maxFineKept: 16,
    maxStreetFaces: 384,
    streetRadius: 24_000,
    maxStreetSquares: Infinity,
    namesKept: 64,
    eyes: 1,
    taaHistory: 0.88,
    lookaheadSeconds: 7,
    lookaheadMaxM: 500,
    lighting: { indirect: 'full', bounce: 1, mood: 1, hemisphere: true },
  },
  /**
   * A headset (WebXR immersive session): two eyes drawn, so the per-eye cost is kept below the desktop's (no ReSTIR,
   * the tablet's froxels, 1024 shadow maps) and the freed time buys a crisp 1.0 scale and a stereo floor of 72 fps
   * (`PACE.xr`). Temporal history is short (`taaHistory` 0.75): a head turns fast and ghosting reads as lag.
   */
  xr: {
    keep: [20, 8, 6],
    pageKeep: [20, 8, 6],
    bytes: 64 << 20,
    packCache: 12,
    packBytes: 64 << 20,
    audioCacheBytes: 96 << 20,
    pool: 192,
    workers: 4,
    faces: 8_000_000,
    maxRenderScale: 1.0,
    minRenderScale: 0.8,
    driveMinRenderScale: 0.8,
    qualityRenderScale: 1.0,
    maxCanvasPixels: Infinity,
    sunSide: 1024,
    dynShadowSize: 1024,
    gi: true,
    restir: false,
    gtao: true,
    volClouds: true,
    froxelFog: true,
    dynShadows: true,
    mirrors: true,
    taa: true,
    fastShade: false,
    marchDetail: 1,
    froxelDims: [120, 68, 48] as readonly [number, number, number],
    taaSharp: true,
    taaMeta: false,
    // Compact prepared TSR (rg32uint statTex = 24 B/px vs 32 B/px, zero DRS churn, #1880).
    taaPrepared: true,
    sparseVis: true,
    splitRefl: true,
    signSlot: [512, 128] as readonly [number, number],
    peopleSignSlots: [4, 8] as readonly [number, number],
    mapBldgMinH: 0,
    mapBldgBoxBelow: 10,
    mapRasterDiv: 1,
    mainKeeps: 24,
    moverKeeps: 48,
    maxLiving: 24,
    maxBodies: 240,
    maxFires: 24_000,
    maxFineKept: 6,
    maxStreetFaces: 96,
    streetRadius: 12_000,
    maxStreetSquares: 16,
    namesKept: 16,
    eyes: 2,
    taaHistory: 0.75,
    lookaheadSeconds: 5.5,
    lookaheadMaxM: 400,
    lighting: { indirect: 'full', bounce: 0.8, mood: 1, hemisphere: true },
  },
} as const
export type Budget = (typeof BUDGETS)[BudgetTier]

/** What a page knows of its hardware, from the adapter (`adapter.info`, `adapter.limits`) and the XR session. */
export interface TierHints {
  /** `?tier=`: wins over everything. Defaults to the page's own `TIER_OVERRIDE`. `auto` (or anything else) is no override. */
  override?: string | null
  /** The player's saved choice (`readTier(save.prefs)`); `auto` leaves it to the hardware. Defaults to the stored one. */
  saved?: string | null
  xr?: boolean
  /** `adapter.info` (`GPUAdapterInfo`): the description or device names the card. */
  adapterInfo?: { vendor?: string; architecture?: string; device?: string; description?: string }
  /** `adapter.limits`: a card that cannot make a 16384 texture is not an `ultra`. */
  limits?: { maxTextureDimension2D?: number }
  /** True when WebGPU gave a software fallback adapter (`adapter.isFallbackAdapter`). */
  isFallbackAdapter?: boolean
  /** The adapter's description when `adapterInfo` is not to hand. */
  gpu?: string
  vramGiB?: number
}
/**
 * True when `adapter.info` or `gpu` identifies a low-throughput integrated or software GPU (Intel Gen9/11/12LP
 * UHD/HD/Iris Xe, AMD Vega 3–8, or a software fallback adapter). Discrete Intel Arc (`xe-hpg`/`xe2-hpg`) and
 * Apple Silicon stay on `desktop` (#811).
 */
export function isIntegratedGpu(hints: TierHints): boolean {
  if (hints.isFallbackAdapter) return true
  const vendor = (hints.adapterInfo?.vendor ?? '').toLowerCase()
  const arch = (hints.adapterInfo?.architecture ?? '').toLowerCase()
  const name = [hints.adapterInfo?.description, hints.adapterInfo?.device, hints.gpu].filter(Boolean).join(' ')
  if (vendor === 'intel' && /^(gen-(9|11|12lp)|xe-?lpg?)$/.test(arch)) return true
  if (/\bintel\b/i.test(name) && /\b(uhd|hd\s+graphics|iris|integrated)\b/i.test(name) && !/\barc\b/i.test(name)) return true
  if (/\b(uhd\s+graphics|hd\s+graphics|iris\s+(?:plus|xe)|radeon\s+vega\s+[3678]\b|llvmpipe|swiftshader)\b/i.test(name)) return true
  return false
}
/** Caps canvas backing dimensions to `maxPixels` while preserving aspect ratio (even pixel counts, #811). */
export function capCanvasSize(w: number, h: number, maxPixels: number): [number, number] {
  const cw = Math.max(1, Math.round(w)), ch = Math.max(1, Math.round(h))
  if (!(maxPixels > 0) || !Number.isFinite(maxPixels) || cw * ch <= maxPixels) return [cw, ch]
  const s = Math.sqrt(maxPixels / (cw * ch))
  return [Math.max(2, Math.round((cw * s) / 2) * 2), Math.max(2, Math.round((ch * s) / 2) * 2)]
}
