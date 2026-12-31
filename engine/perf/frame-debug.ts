// Pure offline G-buffer pixel decoder, worst-diff hotspot finder, indirect worklist summarizer,
// and false-color spatial heatmap + RGBA PNG renderer for Perf Lab `frame-lab` (#2883, Wave A2).
// Zero DOM or Playwright imports so offline inspection and unit tests stay fast and isolated.
import { crc32, deflateSync } from 'node:zlib'
import {
  CLASS_ALL,
  CLASS_CLEAR,
  SHADE_CLASS_NAMES,
  shadeClassOf,
} from '../page/march-shade/shade-class.ts'
import {
  SHADE_TILE_BUCKET_NAMES,
  SHADE_TILE_BUCKETS,
  SHADE_TILE_SIZE,
  shadeTileGrid,
} from '../page/march-shade/tile-lists.ts'

/** Canonical material names indexed by `stuff = kind & 15` (matches `engine/core/src/kinds.rs` `material_name`). */
export const MATERIAL_NAMES = [
  'none',
  'earth',
  'rock',
  'grass',
  'sand',
  'water',
  'asphalt',
  'concrete',
  'brick',
  'plaster',
  'wood',
  'glass',
  'steel',
  'leaves',
  'roofing',
  'lamp',
] as const

export type MaterialName = (typeof MATERIAL_NAMES)[number]

/** Cardinal face names indexed by `faceIdx = (packed >>> 20) & 7` (matches `unpackFace` in `march-trace/common.ts`). */
export const FACE_NAMES = ['none', '+X', '-X', '+Y', '-Y', '+Z', '-Z'] as const
export type FaceName = (typeof FACE_NAMES)[number]

export type ShadeClassName = (typeof SHADE_CLASS_NAMES)[number]
export type ShadeBucketName = (typeof SHADE_TILE_BUCKET_NAMES)[number]

/** Kind flag bits in `vis0.w & 0xffff` (matches `engine/core/src/kinds.rs`). */
export const KIND_RUBBLE_BIT = 0x10
export const KIND_CHARGED_BIT = 0x20
export const KIND_FINE_BIT = 0x40
export const KIND_POLISHED_BIT = 0x80

/** Visibility-buffer `vis0.w` bit masks (matches `march-trace/common.ts`, `march-trace/vis.ts`, `wall-surface.ts`). */
export const VIS_HIT_VALID_BIT = 0x00800000
export const VIS_HAS_PANE_BIT = 0x01000000
export const VIS_COATED_BIT = 0x02000000
export const VIS_GROUND_BIT = 0x04000000
export const VIS_GUTTER_BIT = 0x10000000
export const VIS_WALL_BIT = 0x20000000
export const VIS_UNKNOWN = 1

export const HEATMAP_KINDS = ['bucket', 'steps', 'overdraw', 'diff'] as const
export type HeatmapKind = (typeof HEATMAP_KINDS)[number]

export type Vec3 = readonly [number, number, number]
export type Vec4 = readonly [number, number, number, number]
export type Rgb8 = readonly [number, number, number]

export type NormalSource = 'wall' | 'curb' | 'road' | 'face'

export interface DecodedPaneMeta {
  readonly rawBits: number
  readonly colour: number
  readonly kindFlags: number
  readonly faceIdx: number
  readonly face: FaceName
  readonly normal: Vec3
  readonly thicknessCells: number
  readonly outAgain: boolean
}

export interface DecodedWallMeta {
  readonly down: boolean
  readonly indoor: boolean
  readonly plain: boolean
  readonly ambientShade: number
  readonly sunShade: number
}

export interface DecodedVisFlags {
  readonly rubble: boolean
  readonly charged: boolean
  readonly fine: boolean
  readonly polished: boolean
  readonly hasPaneBit: boolean
  readonly hasPane: boolean
  readonly coated: boolean
  readonly groundBit: boolean
  readonly nearGutter: boolean
  readonly surveyedWall: boolean
  readonly refinedWall: boolean
  readonly refinedRoad: boolean
}

export interface DecodeVisPixelOptions {
  readonly x?: number
  readonly y?: number
  readonly mirrors?: boolean
  readonly tileBucket?: number | null
}

export interface DecodedVisPixel {
  readonly pixel: { readonly x: number; readonly y: number } | null
  readonly tile: {
    readonly tx: number
    readonly ty: number
    readonly bucket: number | null
    readonly bucketName: ShadeBucketName | null
  } | null
  readonly raw: {
    readonly vis0: Vec4
    readonly vis1: Vec4
    readonly packedHex: string
  }
  readonly cell: Vec3
  readonly hitValid: boolean
  readonly hitValidBit: boolean
  readonly unknown: boolean
  readonly hitT: number
  readonly paneT: number
  readonly meta: number
  readonly depth: number
  readonly kind: number
  readonly stuff: number
  readonly material: MaterialName
  readonly colour: number
  readonly level: number
  readonly faceIdx: number
  readonly face: FaceName
  readonly normal: Vec3
  readonly normalSource: NormalSource
  readonly flags: DecodedVisFlags
  readonly paneLevel: number | null
  readonly wallOctant: number | null
  readonly wallInfo: DecodedWallMeta | null
  readonly paneInfo: DecodedPaneMeta | null
  readonly shadeClass: number
  readonly shadeClassName: ShadeClassName
  readonly pixelTileBucket: number
  readonly pixelTileBucketName: ShadeBucketName
}

export interface DiffPixelEntry {
  readonly x: number
  readonly y: number
  readonly tx: number
  readonly ty: number
  readonly base: Vec4
  readonly cand: Vec4
  readonly delta: Vec4
  readonly l1: number
  readonly linf: number
  readonly nonFinite: boolean
  readonly regionDiffPixels?: number
}

export interface FindWorstDiffOptions {
  readonly topK?: number
  readonly regionRadius?: number
}

export interface WorstDiffResult {
  readonly width: number
  readonly height: number
  readonly totalPixels: number
  readonly differingPixels: number
  readonly nonFinitePixels: number
  readonly bitExact: boolean
  readonly maxLinf: number
  readonly maxL1: number
  readonly meanRgbL1: number
  readonly worst: DiffPixelEntry | null
  readonly hotspots: readonly DiffPixelEntry[]
}

export interface ShadeTileStatsInput {
  readonly counts: readonly number[]
  readonly tileCounts: readonly number[]
  readonly vertexCounts?: readonly number[]
  readonly totalSpans?: number
  readonly totalTiles?: number
  readonly grid?: readonly [number, number]
  readonly maxTiles?: number
}

export interface EdgeWorklistStatsInput {
  readonly wgX: number
  readonly wgY: number
  readonly count: number
  readonly capacity?: number
}

export interface ReflWorklistStatsInput {
  readonly wgX: number
  readonly wgY: number
  readonly count: number
  readonly totalTiles: number
}

export interface GenericWorklistStatsInput {
  readonly wgX: number
  readonly wgY: number
  readonly count: number
  readonly capacity?: number
}

export interface ShadeDrawnInput {
  readonly key: string
  readonly tiled: boolean
  readonly wanted?: boolean
  readonly mirrors?: boolean
  readonly localLights?: boolean
}

export interface WorklistStatsInput {
  readonly tiles?: ShadeTileStatsInput | null
  readonly edges?: EdgeWorklistStatsInput | null
  readonly refl?: ReflWorklistStatsInput | null
  readonly panes?: GenericWorklistStatsInput | null
  readonly near?: GenericWorklistStatsInput | null
  readonly walls?: GenericWorklistStatsInput | null
  readonly shadeDrawn?: ShadeDrawnInput | null
  readonly width: number
  readonly height: number
}

export interface ShadeBucketStat {
  readonly bucket: number
  readonly name: ShadeBucketName
  readonly tiles: number
  readonly tilePct: number
  readonly spans: number
  readonly spanRatio: number
  readonly estimatedPixels: number
  readonly estimatedPixelPct: number
  readonly vertexCount: number
}

export interface WorklistEntryStat {
  readonly name: 'edges' | 'refl' | 'panes' | 'near' | 'walls'
  readonly available: boolean
  readonly active: number | null
  readonly capacity: number | null
  readonly fillPct: number | null
  readonly wgX: number | null
  readonly wgY: number | null
  readonly unit: 'px' | 'tiles' | 'rays'
}

export interface WorklistSummary {
  readonly width: number
  readonly height: number
  readonly totalPixels: number
  readonly shadeDrawn: ShadeDrawnInput | null
  readonly tiles: {
    readonly available: boolean
    readonly grid: readonly [number, number]
    readonly totalTiles: number
    readonly totalSpans: number
    readonly coalesceRatio: number
    readonly maxTiles: number
    readonly pureTilePct: number
    readonly fallbackTilePct: number
    readonly buckets: readonly ShadeBucketStat[]
  }
  readonly worklists: readonly WorklistEntryStat[]
  readonly markdown: string
}

export interface HeatmapRenderOptions {
  readonly kind: HeatmapKind
  readonly maxVal?: number
}

export interface HeatmapLegendEntry {
  readonly label: string
  readonly value: number
  readonly rgb: Rgb8
  readonly hex: string
}

export interface HeatmapStats {
  readonly minVal: number
  readonly maxVal: number
  readonly resolvedMaxVal: number
  readonly meanVal: number
  readonly nonZeroCount: number
  readonly totalCells: number
  readonly histogram?: Readonly<Record<string, number>>
}

export interface HeatmapRenderResult {
  readonly kind: HeatmapKind
  readonly width: number
  readonly height: number
  readonly rgba: Uint8Array
  readonly stats: HeatmapStats
  readonly legend: readonly HeatmapLegendEntry[]
}

/** High-contrast categorical RGB palette for shade tile buckets 0..5 + extended fallback entries. */
export const BUCKET_PALETTE: readonly Rgb8[] = [
  [230, 25, 75],   // 0: fallback (monolith / mixed / clear) — vivid crimson
  [60, 180, 229],  // 1: sky — azure
  [60, 180, 75],   // 2: ground — emerald
  [245, 130, 48],  // 3: wall — amber
  [145, 30, 180],  // 4: soft — violet
  [66, 212, 244],  // 5: clear — cyan
  [255, 225, 25],  // 6: extra — yellow
  [240, 50, 230],  // 7: extra — magenta
]

/** Perceptually uniform inferno-like scalar ramp stops (`[t, r, g, b]`) for steps / overdraw heatmaps. */
export const INFERNO_STOPS: readonly (readonly [number, number, number, number])[] = [
  [0.0, 0, 0, 4],
  [0.14, 27, 12, 66],
  [0.29, 74, 12, 107],
  [0.43, 120, 28, 109],
  [0.57, 165, 44, 96],
  [0.71, 207, 68, 70],
  [0.86, 241, 113, 31],
  [0.95, 251, 180, 26],
  [1.0, 252, 255, 164],
]

/** Black-to-hot-magenta amplified ramp stops (`[t, r, g, b]`) for candidate pixel diff heatmaps. */
export const DIFF_STOPS: readonly (readonly [number, number, number, number])[] = [
  [0.0, 0, 0, 0],
  [0.05, 68, 0, 96],
  [0.35, 180, 0, 180],
  [0.7, 255, 20, 210],
  [1.0, 255, 235, 255],
]

function rgbToHex(rgb: Rgb8): string {
  const hex = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0')
  return `#${hex(rgb[0])}${hex(rgb[1])}${hex(rgb[2])}`
}

function sampleRamp(stops: readonly (readonly [number, number, number, number])[], t: number): Rgb8 {
  const clamped = Number.isFinite(t) ? Math.max(0, Math.min(1, t)) : 0
  for (let i = 1; i < stops.length; i++) {
    const prev = stops[i - 1]
    const next = stops[i]
    if (clamped <= next[0] || i === stops.length - 1) {
      const span = next[0] - prev[0]
      const u = span > 0 ? Math.max(0, Math.min(1, (clamped - prev[0]) / span)) : 0
      return [
        Math.round(prev[1] + (next[1] - prev[1]) * u),
        Math.round(prev[2] + (next[2] - prev[2]) * u),
        Math.round(prev[3] + (next[3] - prev[3]) * u),
      ]
    }
  }
  const last = stops[stops.length - 1]
  return [last[1], last[2], last[3]]
}

/** Pure CPU mirror of `packVis0W` in `engine/page/march-trace/common.ts`. */
export function packVis0W(
  kind: number,
  level: number,
  faceIdx: number,
  hitValid: boolean,
  hasPane: boolean,
  paneLevel: number,
): number {
  return (
    (kind & 0xffff)
    | ((level & 15) << 16)
    | ((faceIdx & 7) << 20)
    | ((hitValid ? 1 : 0) << 23)
    | ((hasPane ? 1 : 0) << 24)
    | ((paneLevel & 15) << 25)
  ) >>> 0
}

/** Pure CPU mirror of `unpackFace` in `engine/page/march-trace/common.ts`. */
export function unpackFace(faceIdx: number): Vec3 {
  switch (faceIdx & 7) {
    case 1: return [1, 0, 0]
    case 2: return [-1, 0, 0]
    case 3: return [0, 1, 0]
    case 4: return [0, -1, 0]
    case 5: return [0, 0, 1]
    case 6: return [0, 0, -1]
    default: return [0, 0, 0]
  }
}

/** Pure CPU mirror of `visCoated` in `engine/page/march-trace/common.ts`. */
export function visCoated(packed: number): boolean {
  return ((packed >>> 0) & 0x03800000) === 0x02800000
}

/** Pure CPU mirror of `refinedWall` in `engine/page/wall-surface.ts`. */
export function refinedWall(packed: number, metaValue: number): boolean {
  return metaValue !== 0 && (((packed >>> 0) & VIS_WALL_BIT) >>> 0) !== 0
}

/** Pure CPU mirror of `refinedRoad` in `engine/page/march-trace/common.ts`. */
export function refinedRoad(packed: number, metaValue: number): boolean {
  const p = packed >>> 0
  const stuff = p & 15
  return metaValue > 0 && (
    ((p & 0x210f000f) >>> 0) === 6
    || ((p & 0x210fff1f) >>> 0) === 0x0607
    || ((p & (0x21000000 | VIS_GROUND_BIT)) >>> 0) === VIS_GROUND_BIT
    || (((p & 0x21700000) >>> 0) === 0x00300000 && (stuff === 6 || stuff === 7 || stuff === 9))
  )
}

function normalize3(x: number, y: number, z: number): Vec3 {
  const len = Math.hypot(x, y, z)
  if (!(len > 0)) return [0, 0, 0]
  return [x / len, y / len, z / len]
}

/** Pure CPU mirror of `surfaceNormal` in `engine/page/march-trace/common.ts` + `wallNormal` in `wall-surface.ts`. */
export function surfaceNormal(packed: number, metaValue: number): { readonly normal: Vec3; readonly source: NormalSource } {
  const p = packed >>> 0
  if (refinedWall(p, metaValue)) {
    if (metaValue < 0) {
      const code = (Math.trunc(-metaValue) - 1) >>> 0
      const a = (code & 4095) * ((2 * Math.PI) / 4096)
      const magY = ((code >>> 12) & 1023) / 1023
      const ny = (code & 0x400000) !== 0 ? -magY : magY
      const nh = Math.sqrt(Math.max(1 - ny * ny, 0))
      return { normal: [Math.sin(a) * nh, ny, Math.cos(a) * nh], source: 'wall' }
    }
    const a = ((Math.trunc(metaValue) - 1) & 4095) * ((2 * Math.PI) / 4096)
    return { normal: [Math.sin(a), 0, Math.cos(a)], source: 'wall' }
  }
  if (metaValue <= -1024 && (p & 0xff1f) === 0x0607) {
    const bits = Math.trunc(-metaValue - 1024) >>> 0
    const x = (bits & 2047) * (2 / 2047) - 1
    const z = ((bits & 2048) !== 0 ? -1 : 1) * (1 - Math.abs(x))
    return { normal: normalize3(x, 0, z), source: 'curb' }
  }
  if (refinedRoad(p, metaValue)) {
    const code = (Math.trunc(metaValue) - 1) >>> 0
    const gx = ((code & 2047) - 1024) / 1800
    const gz = ((code >>> 11) - 1024) / 1800
    return { normal: normalize3(-gx, 1, -gz), source: 'road' }
  }
  return { normal: unpackFace((p >>> 20) & 7), source: 'face' }
}

/** Pure CPU mirror of `wallDown`, `wallIndoor`, `wallPlain`, and `wallShade` in `engine/page/wall-surface.ts`. */
export function decodeWallMeta(metaValue: number): DecodedWallMeta {
  if (metaValue < 0) {
    const code = (Math.trunc(-metaValue) - 1) >>> 0
    return {
      down: (code & 0x400000) !== 0,
      indoor: false,
      plain: false,
      ambientShade: 1,
      sunShade: 1,
    }
  }
  const code = (Math.trunc(metaValue) - 1) >>> 0
  const ambBits = (code >>> 12) & 31
  const plain = metaValue > 0 && ambBits === 0
  return {
    down: false,
    indoor: (code & 0x800000) !== 0,
    plain,
    ambientShade: plain ? 1 : ambBits / 31,
    sunShade: ((code >>> 17) & 63) / 63,
  }
}

/** Pure CPU mirror of `packPaneMeta` / `paneThick` / `paneOutAgain` / `paneNormal` in `engine/page/march-trace/common.ts`. */
export function decodePaneMeta(metaValue: number): DecodedPaneMeta {
  const rawBits = metaValue > 0 ? Math.trunc(metaValue) >>> 0 : 0
  const colour = rawBits & 255
  const kindFlags = (rawBits >>> 8) & 15
  const faceIdx = (rawBits >>> 12) & 7
  const face = FACE_NAMES[faceIdx] ?? 'none'
  const r = (rawBits >>> 15) & 7
  const thicknessCells = r * r * 0.125
  const outAgain = (rawBits & 0x40000) !== 0
  const main = unpackFace(faceIdx)
  const off = ((((rawBits >>> 19) & 31) ^ 16) - 16) * ((Math.PI / 2) / 32)
  let normal: Vec3 = main
  if (off !== 0 && Math.abs(main[1]) <= 0.5) {
    const c = Math.cos(off)
    const s = Math.sin(off)
    normal = [main[0] * c + main[2] * s, 0, main[2] * c - main[0] * s]
  }
  return { rawBits, colour, kindFlags, faceIdx, face, normal, thicknessCells, outAgain }
}

/** Decodes one G-buffer visibility texel (`vis0` rgba32uint + `vis1` rgba32float) into structured fields. */
export function decodeVisPixel(
  vis0: readonly [number, number, number, number] | Uint32Array,
  vis1: readonly [number, number, number, number] | Float32Array,
  opts: DecodeVisPixelOptions = {},
): DecodedVisPixel {
  if (vis0.length < 4) throw new RangeError(`vis0 expects at least 4 u32 elements, got ${vis0.length}`)
  if (vis1.length < 4) throw new RangeError(`vis1 expects at least 4 f32 elements, got ${vis1.length}`)

  const u0 = (vis0[0] ?? 0) >>> 0
  const u1 = (vis0[1] ?? 0) >>> 0
  const u2 = (vis0[2] ?? 0) >>> 0
  const packed = (vis0[3] ?? 0) >>> 0

  const hitT = vis1[0] ?? -1
  const paneT = vis1[1] ?? -1
  const meta = vis1[2] ?? 0
  const depth = vis1[3] ?? 0

  const mirrors = opts.mirrors !== false
  const kind = packed & 0xffff
  const stuff = kind & 15
  const material: MaterialName = MATERIAL_NAMES[stuff] ?? 'none'
  const colour = (kind >>> 8) & 0xff
  const level = (packed >>> 16) & 15
  const faceIdx = (packed >>> 20) & 7
  const face: FaceName = FACE_NAMES[faceIdx] ?? 'none'

  const hitValidBit = ((packed >>> 23) & 1) !== 0
  const hitValid = hitValidBit && hitT >= 0
  const hasPaneBit = ((packed >>> 24) & 1) !== 0
  const hasPane = mirrors && hasPaneBit && paneT >= 0
  const unknown = packed === VIS_UNKNOWN

  const coated = visCoated(packed)
  const groundBit = !hasPaneBit && (((packed & VIS_GROUND_BIT) >>> 0) !== 0)
  const nearGutter = !hasPaneBit && (((packed & VIS_GUTTER_BIT) >>> 0) !== 0)
  const surveyedWall = ((packed & VIS_WALL_BIT) >>> 0) !== 0
  const isRefinedWall = refinedWall(packed, meta)
  const isRefinedRoad = refinedRoad(packed, meta)

  const { normal, source: normalSource } = surfaceNormal(packed, meta)
  const shadeClass = shadeClassOf(packed, hitT, hasPane)
  const shadeClassName: ShadeClassName = SHADE_CLASS_NAMES[shadeClass] ?? 'all'
  const pixelTileBucket = shadeClass === CLASS_CLEAR || shadeClass >= SHADE_TILE_BUCKETS ? CLASS_ALL : shadeClass
  const pixelTileBucketName: ShadeBucketName = SHADE_TILE_BUCKET_NAMES[pixelTileBucket] ?? 'fallback'

  const hasCoords = opts.x !== undefined && opts.y !== undefined
  const pixel = hasCoords ? { x: opts.x, y: opts.y } : null
  const bucketVal = opts.tileBucket !== undefined && opts.tileBucket !== null
    ? (opts.tileBucket >= 0 && opts.tileBucket < SHADE_TILE_BUCKETS ? opts.tileBucket : CLASS_ALL)
    : null
  const tile = hasCoords
    ? {
        tx: Math.floor(opts.x / SHADE_TILE_SIZE),
        ty: Math.floor(opts.y / SHADE_TILE_SIZE),
        bucket: bucketVal,
        bucketName: bucketVal !== null ? (SHADE_TILE_BUCKET_NAMES[bucketVal] ?? 'fallback') : null,
      }
    : null

  return {
    pixel,
    tile,
    raw: {
      vis0: [u0, u1, u2, packed],
      vis1: [hitT, paneT, meta, depth],
      packedHex: `0x${packed.toString(16).padStart(8, '0')}`,
    },
    cell: [u0 | 0, u1 | 0, u2 | 0],
    hitValid,
    hitValidBit,
    unknown,
    hitT,
    paneT,
    meta,
    depth,
    kind,
    stuff,
    material,
    colour,
    level,
    faceIdx,
    face,
    normal,
    normalSource,
    flags: {
      rubble: (kind & KIND_RUBBLE_BIT) !== 0,
      charged: (kind & KIND_CHARGED_BIT) !== 0,
      fine: (kind & KIND_FINE_BIT) !== 0,
      polished: (kind & KIND_POLISHED_BIT) !== 0,
      hasPaneBit,
      hasPane,
      coated,
      groundBit,
      nearGutter,
      surveyedWall,
      refinedWall: isRefinedWall,
      refinedRoad: isRefinedRoad,
    },
    paneLevel: hasPaneBit ? ((packed >>> 25) & 15) : null,
    wallOctant: surveyedWall ? ((packed >>> 30) & 3) : null,
    wallInfo: isRefinedWall ? decodeWallMeta(meta) : null,
    paneInfo: hasPane ? decodePaneMeta(meta) : null,
    shadeClass,
    shadeClassName,
    pixelTileBucket,
    pixelTileBucketName,
  }
}

/** Validates and parses `--at-px X,Y` against frame dimensions `[width, height]`. */
export function parsePixelCoord(raw: string, width: number, height: number): { readonly x: number; readonly y: number } {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError(`Expected positive integer frame size, got ${width}x${height}`)
  }
  const match = /^\s*(\d+)\s*,\s*(\d+)\s*$/.exec(raw)
  if (!match) {
    throw new RangeError(`Invalid --at-px "${raw}" (expected non-negative integer pair X,Y)`)
  }
  const x = Number(match[1])
  const y = Number(match[2])
  if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y) || x < 0 || y < 0 || x >= width || y >= height) {
    throw new RangeError(`Pixel (${x}, ${y}) is out of bounds for ${width}x${height} frame (valid x: 0..${width - 1}, y: 0..${height - 1})`)
  }
  return { x, y }
}

/** Type guard for supported heatmap kinds. */
export function isHeatmapKind(value: unknown): value is HeatmapKind {
  return value === 'bucket' || value === 'steps' || value === 'overdraw' || value === 'diff'
}

/**
 * Finds the exact pixel `(x, y)` with maximum RGB delta between `baseRgba` and `candRgba`,
 * along with per-channel deltas, L1/Linf errors, and top-K spatially distinct hotspot regions.
 */
export function findWorstDiffPixel(
  baseRgba: Uint8Array | Uint8ClampedArray | Float32Array,
  candRgba: Uint8Array | Uint8ClampedArray | Float32Array,
  width: number,
  height: number,
  opts: FindWorstDiffOptions = {},
): WorstDiffResult {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError(`Expected positive integer dimensions, got ${width}x${height}`)
  }
  const totalPixels = width * height
  const expectedLen = totalPixels * 4
  if (baseRgba.length !== expectedLen || candRgba.length !== expectedLen) {
    throw new RangeError(`Expected RGBA buffers of length ${expectedLen} (${width}x${height}x4), got base=${baseRgba.length} cand=${candRgba.length}`)
  }
  const topK = Math.max(1, Math.trunc(opts.topK ?? 5))
  const regionRadius = Math.max(1, Math.trunc(opts.regionRadius ?? SHADE_TILE_SIZE))

  const binCols = Math.ceil(width / regionRadius)
  const binRows = Math.ceil(height / regionRadius)
  const binCount = binCols * binRows
  const binBestIdx = new Int32Array(binCount).fill(-1)
  const binBestLinf = new Float64Array(binCount).fill(-1)
  const binBestL1 = new Float64Array(binCount).fill(-1)
  const binBestNonFinite = new Uint8Array(binCount)
  const binDiffCount = new Uint32Array(binCount)

  let differingPixels = 0
  let nonFinitePixels = 0
  let totalRgbL1 = 0
  let worstIdx = -1
  let worstNonFinite = false
  let worstLinf = -1
  let worstL1 = -1
  let worstAbsDa = -1

  for (let y = 0; y < height; y++) {
    const rowOff = y * width
    const by = Math.floor(y / regionRadius) * binCols
    for (let x = 0; x < width; x++) {
      const p = rowOff + x
      const i = p * 4
      const br = baseRgba[i] ?? 0
      const bg = baseRgba[i + 1] ?? 0
      const bb = baseRgba[i + 2] ?? 0
      const ba = baseRgba[i + 3] ?? 0
      const cr = candRgba[i] ?? 0
      const cg = candRgba[i + 1] ?? 0
      const cb = candRgba[i + 2] ?? 0
      const ca = candRgba[i + 3] ?? 0

      if (Object.is(br, cr) && Object.is(bg, cg) && Object.is(bb, cb) && Object.is(ba, ca)) continue

      differingPixels++
      const dr = cr - br
      const dg = cg - bg
      const db = cb - bb
      const da = ca - ba
      const nonFinite = !Number.isFinite(dr) || !Number.isFinite(dg) || !Number.isFinite(db)
      let linf: number
      let l1: number
      if (nonFinite) {
        nonFinitePixels++
        linf = Infinity
        l1 = Infinity
      } else {
        const adr = Math.abs(dr)
        const adg = Math.abs(dg)
        const adb = Math.abs(db)
        linf = Math.max(adr, adg, adb)
        l1 = adr + adg + adb
        totalRgbL1 += l1
      }
      const absDa = Number.isFinite(da) ? Math.abs(da) : Infinity

      const betterWorst =
        worstIdx < 0
        || (nonFinite && !worstNonFinite)
        || (nonFinite === worstNonFinite && (
          linf > worstLinf
          || (linf === worstLinf && (l1 > worstL1 || (l1 === worstL1 && absDa > worstAbsDa)))
        ))
      if (betterWorst) {
        worstIdx = p
        worstNonFinite = nonFinite
        worstLinf = linf
        worstL1 = l1
        worstAbsDa = absDa
      }

      const bin = by + Math.floor(x / regionRadius)
      binDiffCount[bin]++
      const prevNf = binBestNonFinite[bin] === 1
      const betterBin =
        binBestIdx[bin] < 0
        || (nonFinite && !prevNf)
        || (nonFinite === prevNf && (
          linf > binBestLinf[bin]
          || (linf === binBestLinf[bin] && l1 > binBestL1[bin])
        ))
      if (betterBin) {
        binBestIdx[bin] = p
        binBestLinf[bin] = linf
        binBestL1[bin] = l1
        binBestNonFinite[bin] = nonFinite ? 1 : 0
      }
    }
  }

  const makeEntry = (p: number, regionDiffPixels?: number): DiffPixelEntry => {
    const x = p % width
    const y = Math.floor(p / width)
    const i = p * 4
    const br = baseRgba[i] ?? 0
    const bg = baseRgba[i + 1] ?? 0
    const bb = baseRgba[i + 2] ?? 0
    const ba = baseRgba[i + 3] ?? 0
    const cr = candRgba[i] ?? 0
    const cg = candRgba[i + 1] ?? 0
    const cb = candRgba[i + 2] ?? 0
    const ca = candRgba[i + 3] ?? 0
    const dr = cr - br
    const dg = cg - bg
    const db = cb - bb
    const da = ca - ba
    const nonFinite = !Number.isFinite(dr) || !Number.isFinite(dg) || !Number.isFinite(db)
    const linf = nonFinite ? Infinity : Math.max(Math.abs(dr), Math.abs(dg), Math.abs(db))
    const l1 = nonFinite ? Infinity : Math.abs(dr) + Math.abs(dg) + Math.abs(db)
    const entry: DiffPixelEntry = {
      x,
      y,
      tx: Math.floor(x / SHADE_TILE_SIZE),
      ty: Math.floor(y / SHADE_TILE_SIZE),
      base: [br, bg, bb, ba],
      cand: [cr, cg, cb, ca],
      delta: [dr, dg, db, da],
      l1,
      linf,
      nonFinite,
      ...(regionDiffPixels !== undefined ? { regionDiffPixels } : {}),
    }
    return entry
  }

  const candidateBins: number[] = []
  for (let b = 0; b < binCount; b++) {
    if (binBestIdx[b] >= 0) candidateBins.push(b)
  }
  candidateBins.sort((a, b) => {
    const nfDiff = binBestNonFinite[b] - binBestNonFinite[a]
    if (nfDiff !== 0) return nfDiff
    if (binBestLinf[b] !== binBestLinf[a]) return binBestLinf[b] > binBestLinf[a] ? 1 : -1
    if (binBestL1[b] !== binBestL1[a]) return binBestL1[b] > binBestL1[a] ? 1 : -1
    return binBestIdx[a] - binBestIdx[b]
  })

  const hotspots: DiffPixelEntry[] = []
  for (const bin of candidateBins) {
    if (hotspots.length >= topK) break
    const p = binBestIdx[bin]
    const px = p % width
    const py = Math.floor(p / width)
    const tooClose = hotspots.some((h) => Math.max(Math.abs(h.x - px), Math.abs(h.y - py)) < regionRadius)
    if (tooClose) continue
    hotspots.push(makeEntry(p, binDiffCount[bin]))
  }

  const worst = worstIdx >= 0 ? makeEntry(worstIdx) : null
  const finitePixels = totalPixels - nonFinitePixels
  return {
    width,
    height,
    totalPixels,
    differingPixels,
    nonFinitePixels,
    bitExact: differingPixels === 0,
    maxLinf: worst ? worst.linf : 0,
    maxL1: worst ? worst.l1 : 0,
    meanRgbL1: finitePixels > 0 ? totalRgbL1 / finitePixels : 0,
    worst,
    hotspots,
  }
}

/**
 * Unpacks a 3x-wide RGB triptych (`[base | cand | red-diff]`, produced by `frame-lab-lib.mjs` `comparePixels(..., preview=true)`)
 * into separate `width x height` RGBA8 buffers for `base` and `cand`.
 */
export function unpackTriptychRgba(
  triptychRgb: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
): { readonly baseRgba: Uint8Array; readonly candRgba: Uint8Array } {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError(`Expected positive integer dimensions, got ${width}x${height}`)
  }
  const expected = width * 3 * height * 3
  if (triptychRgb.length !== expected) {
    throw new RangeError(`Expected triptych RGB length ${expected}, got ${triptychRgb.length}`)
  }
  const baseRgba = new Uint8Array(width * height * 4)
  const candRgba = new Uint8Array(width * height * 4)
  const rowStride = width * 9
  const candOffset = width * 3
  for (let y = 0; y < height; y++) {
    const srcRow = y * rowStride
    const dstRow = y * width * 4
    for (let x = 0; x < width; x++) {
      const sb = srcRow + x * 3
      const sc = sb + candOffset
      const d = dstRow + x * 4
      baseRgba[d] = triptychRgb[sb] ?? 0
      baseRgba[d + 1] = triptychRgb[sb + 1] ?? 0
      baseRgba[d + 2] = triptychRgb[sb + 2] ?? 0
      baseRgba[d + 3] = 255
      candRgba[d] = triptychRgb[sc] ?? 0
      candRgba[d + 1] = triptychRgb[sc + 1] ?? 0
      candRgba[d + 2] = triptychRgb[sc + 2] ?? 0
      candRgba[d + 3] = 255
    }
  }
  return { baseRgba, candRgba }
}

/** Computes a per-pixel Linf RGB diff scalar grid (`Float32Array` of length `width * height`) from base vs cand RGBA. */
export function computeRgbDiffGrid(
  baseRgba: Uint8Array | Uint8ClampedArray | Float32Array,
  candRgba: Uint8Array | Uint8ClampedArray | Float32Array,
  width: number,
  height: number,
): Float32Array {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError(`Expected positive integer dimensions, got ${width}x${height}`)
  }
  const total = width * height
  if (baseRgba.length !== total * 4 || candRgba.length !== total * 4) {
    throw new RangeError(`Expected RGBA buffers of length ${total * 4}`)
  }
  const grid = new Float32Array(total)
  for (let p = 0; p < total; p++) {
    const i = p * 4
    const dr = Math.abs((candRgba[i] ?? 0) - (baseRgba[i] ?? 0))
    const dg = Math.abs((candRgba[i + 1] ?? 0) - (baseRgba[i + 1] ?? 0))
    const db = Math.abs((candRgba[i + 2] ?? 0) - (baseRgba[i + 2] ?? 0))
    grid[p] = Number.isFinite(dr) && Number.isFinite(dg) && Number.isFinite(db)
      ? Math.max(dr, dg, db)
      : 255
  }
  return grid
}

/** Summarizes live indirect worklist and 16x16 shade-tile bucket statistics into JSON + Markdown tables. */
export function summarizeWorklistStats(input: WorklistStatsInput): WorklistSummary {
  const { width, height } = input
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError(`Expected positive integer viewport size, got ${width}x${height}`)
  }
  const totalPixels = width * height
  const fallbackGrid = shadeTileGrid(width, height)
  const tilesRaw = input.tiles ?? null

  const grid: readonly [number, number] = tilesRaw?.grid && tilesRaw.grid.length === 2
    ? [tilesRaw.grid[0], tilesRaw.grid[1]]
    : fallbackGrid
  const computedTotalTiles = grid[0] * grid[1]
  const totalTiles = tilesRaw ? (tilesRaw.totalTiles ?? computedTotalTiles) : computedTotalTiles
  const buckets: ShadeBucketStat[] = []
  let totalSpans = 0

  for (let b = 0; b < SHADE_TILE_BUCKETS; b++) {
    const name: ShadeBucketName = SHADE_TILE_BUCKET_NAMES[b] ?? 'fallback'
    const tileCount = tilesRaw ? (tilesRaw.tileCounts[b] ?? 0) : 0
    const spanCount = tilesRaw ? (tilesRaw.counts[b] ?? 0) : 0
    const vertexCount = tilesRaw?.vertexCounts?.[b] ?? 6
    totalSpans += spanCount
    const tilePct = totalTiles > 0 ? (tileCount / totalTiles) * 100 : 0
    const estimatedPixels = totalTiles > 0 ? Math.round((tileCount / totalTiles) * totalPixels) : 0
    buckets.push({
      bucket: b,
      name,
      tiles: tileCount,
      tilePct,
      spans: spanCount,
      spanRatio: tileCount > 0 ? spanCount / tileCount : 0,
      estimatedPixels,
      estimatedPixelPct: tilePct,
      vertexCount,
    })
  }
  const resolvedTotalSpans = tilesRaw?.totalSpans ?? totalSpans
  const fallbackTiles = buckets[0]?.tiles ?? 0
  const fallbackTilePct = totalTiles > 0 ? (fallbackTiles / totalTiles) * 100 : 0
  const pureTilePct = totalTiles > 0 ? ((totalTiles - fallbackTiles) / totalTiles) * 100 : 0
  const coalesceRatio = totalTiles > 0 ? resolvedTotalSpans / totalTiles : 0
  const maxTiles = tilesRaw?.maxTiles ?? totalTiles

  const makeWorklist = (
    name: WorklistEntryStat['name'],
    data: { readonly wgX: number; readonly wgY: number; readonly count: number } | null | undefined,
    capacity: number | null,
    unit: WorklistEntryStat['unit'],
  ): WorklistEntryStat => {
    if (!data) {
      return { name, available: false, active: null, capacity, fillPct: null, wgX: null, wgY: null, unit }
    }
    const fillPct = capacity !== null && capacity > 0 ? (data.count / capacity) * 100 : null
    return { name, available: true, active: data.count, capacity, fillPct, wgX: data.wgX, wgY: data.wgY, unit }
  }

  const worklists: WorklistEntryStat[] = [
    makeWorklist('edges', input.edges, input.edges?.capacity ?? totalPixels, 'px'),
    makeWorklist('refl', input.refl, input.refl ? input.refl.totalTiles : null, 'tiles'),
  ]
  if (input.panes !== undefined) worklists.push(makeWorklist('panes', input.panes, input.panes?.capacity ?? totalPixels, 'rays'))
  if (input.near !== undefined) worklists.push(makeWorklist('near', input.near, input.near?.capacity ?? totalPixels, 'px'))
  if (input.walls !== undefined) worklists.push(makeWorklist('walls', input.walls, input.walls?.capacity ?? totalPixels, 'rays'))

  const lines: string[] = []
  lines.push(`### Frame Worklist & Shade Tile Census (${width}x${height}, ${totalPixels.toLocaleString('en-US')} px)`)
  if (input.shadeDrawn) {
    lines.push(
      `Shade pipeline: \`${input.shadeDrawn.key}\` · tiled=\`${input.shadeDrawn.tiled}\``
      + (input.shadeDrawn.wanted !== undefined ? ` · wanted=\`${input.shadeDrawn.wanted}\`` : '')
      + (input.shadeDrawn.mirrors !== undefined ? ` · mirrors=\`${input.shadeDrawn.mirrors}\`` : ''),
    )
  }
  lines.push('')
  if (tilesRaw) {
    lines.push(
      `#### 16x16 Shade Tile Buckets (${grid[0]}x${grid[1]} = ${totalTiles} tiles, ${resolvedTotalSpans} spans, `
      + `${pureTilePct.toFixed(1)}% pure / ${fallbackTilePct.toFixed(1)}% fallback)`,
    )
    lines.push('')
    lines.push('| Bucket | Tiles | Tile % | Spans | Span/Tile | Est. Pixels | Est. Pixel % |')
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: |')
    for (const b of buckets) {
      lines.push(
        `| ${b.bucket}: ${b.name} | ${b.tiles} | ${b.tilePct.toFixed(2)}% | ${b.spans} | `
        + `${b.spanRatio.toFixed(3)} | ${b.estimatedPixels} | ${b.estimatedPixelPct.toFixed(2)}% |`,
      )
    }
  } else {
    lines.push('#### 16x16 Shade Tile Buckets')
    lines.push('_Unavailable (tile lists disabled or helper absent on target dist)._')
  }

  lines.push('')
  lines.push('#### Indirect Worklists')
  lines.push('')
  lines.push('| Worklist | Active | Capacity | Fill % | Workgroups |')
  lines.push('| --- | ---: | ---: | ---: | ---: |')
  for (const w of worklists) {
    if (!w.available || w.active === null) {
      lines.push(`| ${w.name} | n/a | ${w.capacity !== null ? `${w.capacity} ${w.unit}` : 'n/a'} | n/a | n/a |`)
    } else {
      lines.push(
        `| ${w.name} | ${w.active} ${w.unit} | ${w.capacity !== null ? `${w.capacity} ${w.unit}` : 'n/a'} | `
        + `${w.fillPct !== null ? `${w.fillPct.toFixed(2)}%` : 'n/a'} | ${w.wgX}x${w.wgY} |`,
      )
    }
  }

  return {
    width,
    height,
    totalPixels,
    shadeDrawn: input.shadeDrawn ?? null,
    tiles: {
      available: tilesRaw !== null,
      grid,
      totalTiles,
      totalSpans: resolvedTotalSpans,
      coalesceRatio,
      maxTiles,
      pureTilePct,
      fallbackTilePct,
      buckets,
    },
    worklists,
    markdown: lines.join('\n'),
  }
}

/** Nearest-neighbor upscales a `tilesX x tilesY` tile-bucket grid to full pixel resolution `width x height`. */
export function upscaleTileGrid(
  tileGrid: Uint32Array | readonly number[],
  tilesX: number,
  tilesY: number,
  width: number,
  height: number,
  tileSize = SHADE_TILE_SIZE,
): Uint32Array {
  if (!Number.isInteger(tilesX) || !Number.isInteger(tilesY) || tilesX <= 0 || tilesY <= 0) {
    throw new RangeError(`Expected positive tile grid dimensions, got ${tilesX}x${tilesY}`)
  }
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError(`Expected positive pixel dimensions, got ${width}x${height}`)
  }
  if (tileGrid.length < tilesX * tilesY) {
    throw new RangeError(`tileGrid length ${tileGrid.length} is smaller than ${tilesX * tilesY}`)
  }
  const out = new Uint32Array(width * height)
  for (let y = 0; y < height; y++) {
    const ty = Math.min(tilesY - 1, Math.floor(y / tileSize))
    const tileRow = ty * tilesX
    const dstRow = y * width
    for (let x = 0; x < width; x++) {
      const tx = Math.min(tilesX - 1, Math.floor(x / tileSize))
      out[dstRow + x] = tileGrid[tileRow + tx] ?? 0
    }
  }
  return out
}

/**
 * Computes a deterministic per-pixel shading/refinement overdraw complexity grid from `vis0`/`vis1`
 * and optional 16x16 `tileGrid`:
 *   0 = sky / miss
 *   1 = pure opaque single-pass surface
 *  +1 = fallback (mixed/clear) 16x16 tile bucket
 *  +1 = transparent pane layer (`hasPane`)
 *  +1 = fine sub-cell (`KIND_FINE_BIT`)
 *  +1 = surveyed wall or refined road surface projection
 */
export function computeOverdrawGrid(
  vis0: Uint32Array,
  vis1: Float32Array,
  tileGrid: Uint32Array | null,
  width: number,
  height: number,
  tilesX = Math.ceil(width / SHADE_TILE_SIZE),
  tilesY = Math.ceil(height / SHADE_TILE_SIZE),
): Float32Array {
  const total = width * height
  if (vis0.length !== total * 4 || vis1.length !== total * 4) {
    throw new RangeError(`vis0/vis1 lengths (${vis0.length}, ${vis1.length}) do not match ${width}x${height}x4`)
  }
  const out = new Float32Array(total)
  for (let y = 0; y < height; y++) {
    const ty = Math.min(tilesY - 1, Math.floor(y / SHADE_TILE_SIZE))
    const rowOff = y * width
    for (let x = 0; x < width; x++) {
      const p = rowOff + x
      const packed = (vis0[p * 4 + 3] ?? 0) >>> 0
      const hitT = vis1[p * 4] ?? -1
      const paneT = vis1[p * 4 + 1] ?? -1
      const meta = vis1[p * 4 + 2] ?? 0
      const hitValid = ((packed >>> 23) & 1) !== 0 && hitT >= 0
      const hasPane = ((packed >>> 24) & 1) !== 0 && paneT >= 0
      if (!hitValid && !hasPane) {
        out[p] = 0
        continue
      }
      let layers = 1
      if (tileGrid && tileGrid.length >= tilesX * tilesY) {
        const tx = Math.min(tilesX - 1, Math.floor(x / SHADE_TILE_SIZE))
        if ((tileGrid[ty * tilesX + tx] ?? 0) === CLASS_ALL) layers += 1
      }
      if (hasPane) layers += 1
      if ((packed & KIND_FINE_BIT) !== 0) layers += 1
      if (refinedWall(packed, meta) || refinedRoad(packed, meta)) layers += 1
      out[p] = layers
    }
  }
  return out
}

/**
 * Renders a 2D scalar or categorical grid into a deterministic RGBA8 false-color heatmap image + legend + stats.
 * Supports `bucket` (categorical), `steps` / `overdraw` (inferno scalar ramp), and `diff` (black-to-hot-magenta).
 */
export function renderHeatmapRgba(
  grid: ArrayLike<number>,
  width: number,
  height: number,
  opts: HeatmapRenderOptions,
): HeatmapRenderResult {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError(`Expected positive integer dimensions, got ${width}x${height}`)
  }
  const totalCells = width * height
  if (grid.length !== totalCells) {
    throw new RangeError(`Grid length ${grid.length} does not match ${width}x${height} (${totalCells})`)
  }
  if (!isHeatmapKind(opts.kind)) {
    throw new RangeError(`Unknown heatmap kind "${String(opts.kind)}" (expected ${HEATMAP_KINDS.join('|')})`)
  }
  if (opts.maxVal !== undefined && (!Number.isFinite(opts.maxVal) || opts.maxVal <= 0)) {
    throw new RangeError(`maxVal must be a positive finite number, got ${opts.maxVal}`)
  }

  let minVal = Infinity
  let maxVal = -Infinity
  let sum = 0
  let nonZeroCount = 0
  for (let i = 0; i < totalCells; i++) {
    const raw = grid[i] ?? 0
    const v = Number.isFinite(raw) ? raw : 0
    if (v < minVal) minVal = v
    if (v > maxVal) maxVal = v
    sum += v
    if (v !== 0) nonZeroCount++
  }
  if (!Number.isFinite(minVal)) minVal = 0
  if (!Number.isFinite(maxVal)) maxVal = 0

  const rgba = new Uint8Array(totalCells * 4)

  if (opts.kind === 'bucket') {
    const counts = new Map<number, number>()
    for (let i = 0; i < totalCells; i++) {
      const raw = grid[i] ?? 0
      const bucket = Number.isFinite(raw) && raw >= 0 ? Math.trunc(raw) : 0
      counts.set(bucket, (counts.get(bucket) ?? 0) + 1)
      const rgb = BUCKET_PALETTE[bucket % BUCKET_PALETTE.length] ?? BUCKET_PALETTE[0]
      const off = i * 4
      rgba[off] = rgb[0]
      rgba[off + 1] = rgb[1]
      rgba[off + 2] = rgb[2]
      rgba[off + 3] = 255
    }
    const histogram: Record<string, number> = {}
    const legend: HeatmapLegendEntry[] = []
    const seen = new Set<number>([0, 1, 2, 3, 4, ...counts.keys()])
    const sortedBuckets = [...seen].sort((a, b) => a - b)
    for (const b of sortedBuckets) {
      const name = SHADE_TILE_BUCKET_NAMES[b] ?? `bucket-${b}`
      histogram[name] = counts.get(b) ?? 0
      const rgb = BUCKET_PALETTE[b % BUCKET_PALETTE.length] ?? BUCKET_PALETTE[0]
      legend.push({ label: `${b}: ${name}`, value: b, rgb, hex: rgbToHex(rgb) })
    }
    return {
      kind: opts.kind,
      width,
      height,
      rgba,
      stats: {
        minVal,
        maxVal,
        resolvedMaxVal: Math.max(maxVal, SHADE_TILE_BUCKETS - 1),
        meanVal: totalCells > 0 ? sum / totalCells : 0,
        nonZeroCount,
        totalCells,
        histogram,
      },
      legend,
    }
  }

  const defaultMax = opts.kind === 'diff' ? Math.max(maxVal, 1) : (maxVal > 0 ? maxVal : 1)
  const resolvedMaxVal = opts.maxVal ?? defaultMax
  const stops = opts.kind === 'diff' ? DIFF_STOPS : INFERNO_STOPS

  for (let i = 0; i < totalCells; i++) {
    const raw = grid[i] ?? 0
    const v = Number.isFinite(raw) ? Math.max(0, raw) : 0
    let rgb: Rgb8
    if (opts.kind === 'diff') {
      if (v <= 0) {
        rgb = [0, 0, 0]
      } else {
        // Gentle sqrt amplification + minimum visibility floor so 1-LSB diffs stand out against black.
        const norm = Math.max(0, Math.min(1, v / resolvedMaxVal))
        const amp = 0.08 + 0.92 * Math.sqrt(norm)
        rgb = sampleRamp(stops, amp)
      }
    } else {
      const norm = Math.max(0, Math.min(1, v / resolvedMaxVal))
      rgb = sampleRamp(stops, norm)
    }
    const off = i * 4
    rgba[off] = rgb[0]
    rgba[off + 1] = rgb[1]
    rgba[off + 2] = rgb[2]
    rgba[off + 3] = 255
  }

  const legendStops = [0, 0.25, 0.5, 0.75, 1]
  const legend: HeatmapLegendEntry[] = legendStops.map((frac) => {
    const value = frac * resolvedMaxVal
    const sampleT = opts.kind === 'diff' ? (frac === 0 ? 0 : 0.08 + 0.92 * Math.sqrt(frac)) : frac
    const rgb = sampleRamp(stops, sampleT)
    return {
      label: `${value.toFixed(value >= 10 || Number.isInteger(value) ? 0 : 2)}`,
      value,
      rgb,
      hex: rgbToHex(rgb),
    }
  })

  return {
    kind: opts.kind,
    width,
    height,
    rgba,
    stats: {
      minVal,
      maxVal,
      resolvedMaxVal,
      meanVal: totalCells > 0 ? sum / totalCells : 0,
      nonZeroCount,
      totalCells,
    },
    legend,
  }
}

/** Minimal pure-Node 8-bit RGBA PNG encoder using `node:zlib` `deflateSync` and `crc32`. */
export function encodeRgbaPng(rgba: Uint8Array | Uint8ClampedArray, width: number, height: number): Buffer {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError(`Expected positive integer PNG dimensions, got ${width}x${height}`)
  }
  const stride = width * 4
  if (rgba.length !== stride * height) {
    throw new RangeError(`Expected RGBA buffer of ${stride * height} bytes for ${width}x${height}, got ${rgba.length}`)
  }
  const u32be = (n: number): Buffer => {
    const b = Buffer.alloc(4)
    b.writeUInt32BE(n >>> 0, 0)
    return b
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
    return Buffer.concat([u32be(data.length), body, u32be(crc32(body))])
  }
  // Filter type 0 (None) prepended to each scanline.
  const rows = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) {
    rows[y * (stride + 1)] = 0
    rows.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1)
  }
  const ihdr = Buffer.concat([u32be(width), u32be(height), Buffer.from([8, 6, 0, 0, 0])])
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/** Formats a decoded pixel inspection report into readable Markdown for CLI output. */
export function formatPixelReport(report: {
  readonly view: string
  readonly width: number
  readonly height: number
  readonly decoded: DecodedVisPixel
  readonly shadeDrawn?: ShadeDrawnInput | null
  readonly color?: {
    readonly base?: Vec4 | null
    readonly cand?: Vec4 | null
    readonly delta?: Vec4 | null
    readonly l1?: number
    readonly linf?: number
  } | null
  readonly worstDiff?: WorstDiffResult | null
}): string {
  const d = report.decoded
  const pxLabel = d.pixel ? `(${d.pixel.x}, ${d.pixel.y})` : '(unknown)'
  const activeFlags = Object.entries(d.flags)
    .filter(([, v]) => v)
    .map(([k]) => k)
  const lines: string[] = [
    `### Pixel Inspection ${pxLabel} — ${report.view} (${report.width}x${report.height})`,
    '',
    '| Field | Value |',
    '| --- | --- |',
    `| Material | \`${d.stuff}\` (\`${d.material}\`), colour=\`${d.colour}\`, kind=\`0x${d.kind.toString(16).padStart(4, '0')}\` |`,
    `| Shade class | \`${d.shadeClass}\` (\`${d.shadeClassName}\`) → tile bucket \`${d.tile?.bucket ?? d.pixelTileBucket}\` (\`${d.tile?.bucketName ?? d.pixelTileBucketName}\`) |`,
    `| Tile coord | ${d.tile ? `(${d.tile.tx}, ${d.tile.ty})` : 'n/a'} |`,
    `| Hit / Depth | hitValid=\`${d.hitValid}\`, t=\`${d.hitT.toFixed(4)}\`, depth=\`${d.depth.toFixed(6)}\`, level=\`${d.level}\` |`,
    `| Cell | \`[${d.cell.join(', ')}]\` |`,
    `| Face / Normal | face=\`${d.face}\` (\`${d.faceIdx}\`), normal=\`[${d.normal.map((n) => n.toFixed(4)).join(', ')}]\` (${d.normalSource}) |`,
    `| Flags | ${activeFlags.length ? activeFlags.map((f) => `\`${f}\``).join(', ') : '_none_'} |`,
    `| Raw vis0.w | \`${d.raw.packedHex}\` |`,
  ]
  if (d.paneInfo) {
    lines.push(
      `| Pane | t=\`${d.paneT.toFixed(4)}\`, level=\`${d.paneLevel}\`, colour=\`${d.paneInfo.colour}\`, `
      + `thick=\`${d.paneInfo.thicknessCells.toFixed(3)}\`, outAgain=\`${d.paneInfo.outAgain}\`, face=\`${d.paneInfo.face}\` |`,
    )
  }
  if (d.wallInfo) {
    lines.push(
      `| Surveyed wall | octant=\`${d.wallOctant}\`, indoor=\`${d.wallInfo.indoor}\`, plain=\`${d.wallInfo.plain}\`, `
      + `down=\`${d.wallInfo.down}\`, ambient=\`${d.wallInfo.ambientShade.toFixed(3)}\`, sun=\`${d.wallInfo.sunShade.toFixed(3)}\` |`,
    )
  }
  if (report.shadeDrawn) {
    lines.push(`| Shade pipeline | \`${report.shadeDrawn.key}\` (tiled=\`${report.shadeDrawn.tiled}\`) |`)
  }
  if (report.color?.base) {
    lines.push(`| Base RGBA | \`[${report.color.base.join(', ')}]\` |`)
  }
  if (report.color?.cand) {
    lines.push(`| Cand RGBA | \`[${report.color.cand.join(', ')}]\` |`)
  }
  if (report.color?.delta) {
    lines.push(
      `| Pixel Delta | \`[${report.color.delta.join(', ')}]\` (Linf=\`${(report.color.linf ?? 0).toFixed(2)}\`, L1=\`${(report.color.l1 ?? 0).toFixed(2)}\`) |`,
    )
  }
  if (report.worstDiff) {
    lines.push('')
    if (report.worstDiff.bitExact) {
      lines.push('Candidate diff: **bit-exact** (0 differing pixels).')
    } else {
      lines.push(
        `Candidate diff: **${report.worstDiff.differingPixels.toLocaleString('en-US')} / ${report.worstDiff.totalPixels.toLocaleString('en-US')}** `
        + `differing pixels (max Linf=${report.worstDiff.maxLinf.toFixed(2)}, mean RGB L1=${report.worstDiff.meanRgbL1.toFixed(4)}).`,
      )
      if (report.worstDiff.hotspots.length) {
        lines.push('')
        lines.push('#### Top Diff Hotspots')
        lines.push('')
        lines.push('| # | Pixel | Tile | Linf | L1 | Base RGB | Cand RGB |')
        lines.push('| ---: | --- | --- | ---: | ---: | --- | --- |')
        report.worstDiff.hotspots.forEach((h, idx) => {
          lines.push(
            `| ${idx + 1} | (${h.x}, ${h.y}) | (${h.tx}, ${h.ty}) | ${h.linf.toFixed(2)} | ${h.l1.toFixed(2)} | `
            + `[${h.base.slice(0, 3).join(', ')}] | [${h.cand.slice(0, 3).join(', ')}] |`,
          )
        })
      }
    }
  }
  return lines.join('\n')
}

/** Formats a spatial heatmap summary + legend as readable Markdown. */
export function formatHeatmapSummary(
  result: HeatmapRenderResult,
  outPath: string,
  extra?: { readonly view?: string; readonly source?: string; readonly worstDiff?: WorstDiffResult | null },
): string {
  const lines: string[] = [
    `### Spatial Heatmap (${result.kind}) — ${result.width}x${result.height}`,
    `Output: \`${outPath}\``
    + (extra?.view ? ` · view=\`${extra.view}\`` : '')
    + (extra?.source ? ` · source=\`${extra.source}\`` : ''),
    '',
    `Stats: min=\`${result.stats.minVal.toFixed(3)}\`, max=\`${result.stats.maxVal.toFixed(3)}\`, `
    + `scaleMax=\`${result.stats.resolvedMaxVal.toFixed(3)}\`, mean=\`${result.stats.meanVal.toFixed(3)}\`, `
    + `nonZero=\`${result.stats.nonZeroCount}/${result.stats.totalCells}\``,
    '',
    '| Legend | Value | Color |',
    '| --- | ---: | --- |',
    ...result.legend.map((l) => `| ${l.label} | ${l.value.toFixed(2)} | \`${l.hex}\` |`),
  ]
  if (result.stats.histogram) {
    lines.push('')
    lines.push('| Bucket | Pixels | Share % |')
    lines.push('| --- | ---: | ---: |')
    for (const [k, count] of Object.entries(result.stats.histogram)) {
      const pct = result.stats.totalCells > 0 ? (count / result.stats.totalCells) * 100 : 0
      lines.push(`| ${k} | ${count} | ${pct.toFixed(2)}% |`)
    }
  }
  if (extra?.worstDiff && !extra.worstDiff.bitExact && extra.worstDiff.worst) {
    const w = extra.worstDiff.worst
    lines.push('')
    lines.push(
      `Worst diff pixel: \`(${w.x}, ${w.y})\` (tile \`(${w.tx}, ${w.ty})\`, Linf=\`${w.linf.toFixed(2)}\`, `
      + `${extra.worstDiff.differingPixels}/${extra.worstDiff.totalPixels} differing pixels).`,
    )
  }
  return lines.join('\n')
}
