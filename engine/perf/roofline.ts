// Per-pass hardware roofline and efficiency scorecard (Perf Lab Pillar 10, #2883). Offline: it reads saved reports.
//
//   node engine/perf/roofline.ts --census play.json --frame shade.json --isa isa.json [--strict]
//
// A pass must move its declared textures through memory. At the card's peak bandwidth that takes a computable time, the
// floor. Floor over measured time is the pass's efficiency. Above 100%, caches or compression served part of the traffic,
// or the pass drew only part of the screen.
import { accessSync, constants, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { parseArgs } from 'node:util'
import { pairedStats } from './frame-lab-lib.mjs'
import { GPU_PASS_KEYS, type GpuPassKey } from '../page/gpu-frame-cost.ts'
import { computeHiZDims } from '../page/hiz-cull.ts'

// ── Hardware, targets and texture formats ────────────────────────────────────

export const GPU_PROFILES = {
  rtx4090: { label: 'RTX 4090', bandwidthGBs: 1008, l1ICacheKiB: 128, warpSize: 32, maxRegsPerSm: 65536 },
  phone: { label: 'Phone reference (68 GB/s)', bandwidthGBs: 68, l1ICacheKiB: 32, warpSize: 32, maxRegsPerSm: 65536 },
} as const
export type ProfileName = keyof typeof GPU_PROFILES

export const TARGET_BUDGETS = {
  'ultrawide-82': { frameBudgetMs: 12.20, width: 3384, height: 1289, requireScale: 1, requireShed: 0 },
  '1080p-120': { frameBudgetMs: 8.33, width: 1920, height: 1080, requireScale: 1, requireShed: 0 },
  'phone-60': { frameBudgetMs: 16.67, width: 780, height: 1688, requireScale: 1, requireShed: 0 },
} as const
export type TargetName = keyof typeof TARGET_BUDGETS

const BYTES_PER_TEXEL = {
  rgba32uint: 16, rgba32float: 16, rgba16float: 8, rg32uint: 8, rg16float: 4, r32float: 4, depth32float: 4,
  rg11b10ufloat: 4, rgba8unorm: 4, r8unorm: 1, 'reservoir (buffer)': 16,
} as const
type Format = keyof typeof BYTES_PER_TEXEL

/** One texture a pass reads or writes. `share` is its texels per pixel of the pass, e.g. 1/4 for a half-res input. */
interface Traffic { what: string, format: Format, bytes: number }
const tex = (format: Format, what: string, share = 1): Traffic => ({ what, format, bytes: BYTES_PER_TEXEL[format] * share })
const vis = [tex('rgba32uint', 'vis0'), tex('rgba32float', 'vis1')]
const scene = [tex('rg11b10ufloat', 'colour'), tex('rg16float', 'velocity'), tex('depth32float', 'depth')]

// ── The catalog ──────────────────────────────────────────────────────────────

const TIERS = {
  simple: { maxRegisters: 64, maxBinaryKiB: 32 },
  complex: { maxRegisters: 96, maxBinaryKiB: 64 },
} as const

/** Warps that fit the register file, % of the 12 slots of an SM's quarter. The same upper bound as shader-isa's. */
function occupancyAt(registers: number) {
  const { maxRegsPerSm, warpSize } = GPU_PROFILES.rtx4090
  const warps = Math.min(12, Math.floor(maxRegsPerSm / 4 / (Math.ceil(registers / 8) * 8 * warpSize)))
  return Number((warps / 12 * 100).toFixed(1))
}

type FixedBytes = number | ((width: number, height: number) => number)

/** Far beyond any real picture. From 2^31 computeHiZDims would never return. */
const MAX_SIDE = 65536
function side(n: number | null, name: string) {
  if (n !== null && !(n <= MAX_SIDE)) throw Error(`${name} ${n} is not a picture size, at most ${MAX_SIDE}`)
  return n
}

/** All mips of the r32float Hi-Z pyramid. Its size is a power of two, capped by hiz-cull.ts. */
export function hiZBytes(viewWidth: number, viewHeight: number) {
  side(viewWidth, 'width')
  side(viewHeight, 'height')
  const { width, height, mipCount } = computeHiZDims(viewWidth, viewHeight)
  return sum(Array.from({ length: mipCount }, (_, mip) => Math.max(1, width >> mip) * Math.max(1, height >> mip) * BYTES_PER_TEXEL.r32float))
}

interface PassSpec {
  name: string
  tier: keyof typeof TIERS
  /** The bucket of `engine.gpuPassMs` that holds it (gpu-frame-cost.ts). */
  bucket: GpuPassKey
  /** Starts of the frame labels it covers, besides its own name, in kebab case. The longest match wins. */
  aliases?: readonly string[]
  /** Labels a frame-lab capture must hold to have timed all of the pass. Any one list is enough. */
  stages?: readonly (readonly string[])[]
  hotFullscreen?: boolean
  /** Its share of the screen's pixels: 1/4 for a half-res pass. 0 for work that does not follow the screen's size. */
  resScale: number
  read?: readonly Traffic[]
  write?: readonly Traffic[]
  /** Memory traffic a frame that is not so many bytes a pixel. A function where it still depends on the screen. */
  fixed?: { bytes: FixedBytes, what: string }
  /** ultrawide-82, 1080p-120, phone-60. A 0 means that frame does not run the pass. */
  ms: readonly [number, number, number]
  maxRegisters?: number
  maxBinaryKiB?: number
}

const round = (n: number, digits = 2) => Number(n.toFixed(digits))
function finite(n: number, what: string) {
  if (!Number.isFinite(n)) throw Error(`${what} is out of range`)
  return n
}
const sum = (values: readonly number[]) => finite(values.reduce((a, b) => a + b, 0), 'a sum of the input')
/** How far a time is over its budget. Sums of decimals miss an exact tie by a rounding error: 1 ns is no overrun. */
const overrun = (ms: number, budgetMs: number) => ms - budgetMs > 1e-6 ? ms - budgetMs : 0

function entry(spec: PassSpec) {
  const { read = [], write = [], fixed, ms, aliases = [], stages = [], hotFullscreen = false } = spec
  const maxRegisters = spec.maxRegisters ?? TIERS[spec.tier].maxRegisters
  const say = (list: readonly Traffic[]) => list.map(t => `${t.what} ${t.format} ${round(t.bytes)}`).join(' + ') || 'none'
  const bytes = { read: sum(read.map(t => t.bytes)), write: sum(write.map(t => t.bytes)) }
  return {
    name: spec.name, tier: spec.tier, bucket: spec.bucket, aliases, stages, hotFullscreen, resScale: spec.resScale,
    bytesPerPixel: {
      ...bytes, total: bytes.read + bytes.write,
      breakdown: `read ${say(read)}; write ${say(write)}${fixed ? `; fixed ${fixed.what}` : ''}`,
    },
    fixedBytes: fixed?.bytes ?? 0,
    budgetMs: { 'ultrawide-82': ms[0], '1080p-120': ms[1], 'phone-60': ms[2] },
    // A hot full-screen pass keeps everything in registers. Elsewhere a few words may live in memory.
    maxLocalMemBytes: hotFullscreen ? 0 : 64,
    maxRegisters,
    minOccupancyPct: occupancyAt(maxRegisters),
    maxBinaryKiB: spec.maxBinaryKiB ?? TIERS[spec.tier].maxBinaryKiB,
  }
}
export type CatalogEntry = ReturnType<typeof entry>

/**
 * The passes of the desktop Ultra frame, from the formats and sizes that engine/page creates. Each stage counts an
 * input once, one texel a pixel, and leaves out voxel and light buffers: a lower bound where the pass covers the screen.
 * Phones run smaller variants of some (compact TAA, half-res car reflections), so the phone floors are upper estimates.
 * What the budgets leave of a frame is for the passes not listed (culling, wind, optics, the HUD): the row `other`.
 */
export const PASS_ROOFLINE_CATALOG: readonly CatalogEntry[] = [
  entry({
    name: 'march-vis', tier: 'complex', bucket: 'marchVis', aliases: ['march-beam'], hotFullscreen: true, resScale: 1,
    stages: [['march-vis'], ['march-vis-coarse', 'march-vis-flat', 'march-vis-edges']],
    read: [tex('r32float', 'beam', 1 / 16), tex('rgba32uint', 'coarse vis0', 1 / 4), tex('rgba32float', 'coarse vis1', 1 / 4)],
    write: [tex('r32float', 'beam', 1 / 16), tex('rgba32uint', 'coarse vis0', 1 / 4), tex('rgba32float', 'coarse vis1', 1 / 4), ...vis],
    ms: [3.05, 1.95, 3.05], maxRegisters: 128, maxBinaryKiB: 128,
  }),
  entry({
    name: 'march-shade', tier: 'complex', bucket: 'marchShade', hotFullscreen: true, resScale: 1,
    aliases: ['world-decals'], stages: [['march-shade']],
    read: [...vis, tex('rgba16float', 'half-res AO', 1 / 4), tex('rgba16float', 'half-res reflections', 1 / 4), tex('rgba16float', 'half-res GI', 1 / 4)],
    write: [...scene, tex('rgba16float', 'normal'), tex('rgba16float', 'panes')],
    ms: [2.50, 1.60, 2.80], maxRegisters: 128, maxBinaryKiB: 128,
  }),
  entry({
    name: 'march-refl', tier: 'complex', bucket: 'marchShade', hotFullscreen: true, resScale: 1 / 4,
    stages: [['march-refl-classify', 'march-refl-trace', 'march-refl-denoise']],
    read: [...vis, tex('rgba16float', 'raw'), tex('rgba16float', 'history'), tex('rgba16float', 'history meta')],
    write: [tex('rgba16float', 'half normal'), tex('rgba16float', 'half velocity'), tex('rgba8unorm', 'half material + albedo', 2),
      tex('r32float', 'half depth'), tex('rgba16float', 'raw'), tex('rgba16float', 'history'), tex('rgba16float', 'history meta')],
    ms: [0.50, 0.35, 0.70],
  }),
  entry({
    name: 'env-probe', tier: 'complex', bucket: 'marchShade', aliases: ['march-env-probe'], resScale: 0,
    fixed: { bytes: 256 * 256 * 8 * 4 / 3, what: 'one 256x256 rgba16float cube face with its mips' }, ms: [0.10, 0.10, 0.10],
  }),
  entry({
    name: 'gi', tier: 'complex', bucket: 'gi', aliases: ['phase6'], hotFullscreen: true, resScale: 1 / 4,
    stages: [['gi-trace', 'gi-svgf-temporal']],
    read: [tex('r32float', 'depth'), tex('rgba16float', 'normal'), tex('rgba16float', 'raw'), tex('rgba16float', 'velocity'),
      tex('rgba16float', 'history'), tex('rgba16float', 'moments'), tex('rgba16float', 'previous geometry'),
      tex('rgba8unorm', 'surface tags', 2), tex('rgba16float', '3 a-trous inputs', 3)],
    write: [tex('rgba16float', 'raw'), tex('rgba16float', 'history'), tex('rgba16float', 'moments'), tex('rgba16float', 'geometry'),
      tex('rgba8unorm', 'surface tags'), tex('rgba16float', '3 a-trous outputs', 3)],
    ms: [1.00, 0.70, 0],
  }),
  entry({
    name: 'restir', tier: 'complex', bucket: 'restir', hotFullscreen: true, resScale: 1 / 4,
    read: [tex('rgba32float', 'geometry'), tex('rgba8unorm', 'albedo'), tex('rgba32float', 'previous geometry'), tex('rgba8unorm', 'previous albedo'),
      tex('rgba16float', 'velocity'), tex('reservoir (buffer)', 'history')],
    write: [tex('rgba32float', 'geometry'), tex('rgba8unorm', 'albedo'), tex('rgba16float', 'diffuse'), tex('rgba16float', 'specular'),
      tex('reservoir (buffer)', 'history')],
    ms: [0.25, 0.17, 0],
  }),
  entry({
    // The depth pyramid is full resolution, from vis1. Horizon and denoise run on a quarter of the pixels (gtao.ts).
    name: 'gtao', tier: 'simple', bucket: 'gtao', hotFullscreen: true, resScale: 1, stages: [['gtao-horizon', 'gtao-denoise']],
    read: [tex('rgba32float', 'vis1'), tex('r32float', 'half-res depth pyramid', 1 / 4), tex('rgba32uint', 'half-res vis0, twice', 2 / 4),
      tex('rgba16float', 'half-res raw', 1 / 4), tex('rgba16float', 'half-res history', 1 / 4)],
    write: [tex('r32float', 'depth pyramid of 5 mips', 341 / 256), tex('rgba16float', 'half-res raw', 1 / 4),
      tex('rgba16float', 'half-res denoised', 1 / 4), tex('rgba16float', 'half-res history', 1 / 4)],
    ms: [0.30, 0.20, 0.85],
  }),
  entry({
    name: 'froxel-fog', tier: 'simple', bucket: 'froxelFog', aliases: ['froxel', 'post-froxel-fog'], hotFullscreen: true, resScale: 1,
    read: [tex('depth32float', 'depth'), tex('rg11b10ufloat', 'colour (blend)')], write: [tex('rg11b10ufloat', 'colour')],
    fixed: { bytes: 200 * 112 * 80 * 8 * 4, what: '200x112x80 rgba16float froxels, read and written twice' }, ms: [0.25, 0.17, 0],
  }),
  entry({
    name: 'vol-clouds', tier: 'complex', bucket: 'volClouds', resScale: 1 / 4, stages: [['vol-clouds-trace', 'vol-clouds-reproject']],
    read: [tex('rgba16float', 'traced', 1 / 16), tex('r32float', 'traced distance', 1 / 16), tex('rgba16float', 'history'), tex('r32float', 'history distance')],
    write: [tex('rgba16float', 'traced', 1 / 16), tex('r32float', 'traced distance', 1 / 16), tex('rgba16float', 'history'), tex('r32float', 'history distance')],
    ms: [0.15, 0.10, 0],
  }),
  entry({
    name: 'taa', tier: 'complex', bucket: 'taa', aliases: ['fsr', 'tsr'], hotFullscreen: true, resScale: 1,
    stages: [['taa-prepare', 'taa-accumulate'], ['taa'], ['taa-resolve']],
    read: [...scene, ...vis, tex('rgba16float', 'surface aux'), tex('r8unorm', 'reactive'), tex('rgba32uint', 'prepared', 2),
      tex('rgba16float', 'history'), tex('rg32uint', 'history meta')],
    write: [tex('rgba32uint', 'prepared', 2), tex('rgba16float', 'history'), tex('rg32uint', 'history meta')],
    ms: [0.65, 0.44, 3.10],
  }),
  entry({
    name: 'far', tier: 'complex', bucket: 'overlays', aliases: ['hiz'], resScale: 1, stages: [['far']],
    read: [...scene, tex('depth32float', 'depth for the Hi-Z')], write: scene,
    fixed: { bytes: hiZBytes, what: 'r32float Hi-Z mips written, at most 512x256' },
    ms: [0.70, 0.50, 0.80],
  }),
  entry({
    name: 'overlay', tier: 'complex', bucket: 'overlays', aliases: ['overlays', 'grass', 'pieces', 'street-trees'], resScale: 1,
    stages: [['overlay-tbdr']],
    read: scene, write: [...scene, tex('r8unorm', 'reactive')], ms: [0.60, 0.42, 0.80],
  }),
  entry({
    name: 'car-refl', tier: 'complex', bucket: 'overlays', aliases: ['post-car-reflections'], resScale: 1,
    read: [tex('rg11b10ufloat', 'colour'), tex('depth32float', 'depth'), tex('rgba16float', 'trace meta')],
    write: [tex('rgba16float', 'source colour'), tex('rgba16float', 'source depth + mask'), tex('rgba16float', 'raw'),
      tex('rgba16float', 'trace meta'), tex('rgba16float', 'history')],
    ms: [0.30, 0.20, 1.15],
  }),
  entry({
    name: 'puffs', tier: 'simple', bucket: 'overlays', aliases: ['post-puffs', 'billows', 'smoke-grid'], resScale: 1,
    read: [tex('rgba16float', 'small smoke', 1 / 4), tex('rg16float', 'small nearness', 1 / 4), tex('r8unorm', 'small reactive', 1 / 4),
      tex('depth32float', 'small depth', 1 / 4), tex('depth32float', 'depth'), tex('rg11b10ufloat', 'colour (blend)'), tex('r8unorm', 'reactive')],
    write: [tex('rgba16float', 'small smoke', 1 / 4), tex('rg16float', 'small nearness', 1 / 4), tex('r8unorm', 'small reactive', 1 / 4),
      tex('depth32float', 'small depth', 1 / 4), tex('rg11b10ufloat', 'colour'), tex('r8unorm', 'reactive')],
    ms: [0.30, 0.20, 0.45],
  }),
  entry({
    name: 'water', tier: 'complex', bucket: 'water', aliases: ['shallow-water', 'post-shallow-water'], resScale: 1,
    read: [...scene, tex('depth32float', 'water depth')], write: [tex('rg11b10ufloat', 'colour'), tex('rg16float', 'velocity'), tex('depth32float', 'water depth')],
    ms: [0.20, 0.14, 0.60],
  }),
  entry({
    name: 'glow', tier: 'simple', bucket: 'glow', hotFullscreen: true, resScale: 1, stages: [['glow-composite'], ['glow-fx'], ['glow-look']],
    read: [tex('rgba16float', 'TAA colour'), tex('rg16float', 'velocity'), tex('depth32float', 'depth'), tex('rgba16float', 'motion blur'), tex('rgba16float', 'bloom', 1 / 8)],
    write: [tex('rgba16float', 'motion blur'), tex('rgba16float', 'bloom', 1 / 8), tex('rgba8unorm', 'canvas')],
    ms: [0.30, 0.20, 0.85],
  }),
  entry({
    name: 'post', tier: 'simple', bucket: 'overlays', aliases: ['contact-shadow'], resScale: 1,
    read: [tex('depth32float', 'depth'), tex('rg11b10ufloat', 'colour (blend)')], write: [tex('rg11b10ufloat', 'colour')],
    ms: [0.10, 0.07, 0.30],
  }),
  entry({
    name: 'sun-shadow', tier: 'simple', bucket: 'sun', aliases: ['sun', 'march-sun'], resScale: 0,
    fixed: { bytes: 8 * 64 * 64 * 4, what: '8 r32float sun map tiles of 64x64' }, ms: [0.15, 0.13, 0.20],
  }),
  entry({
    name: 'dynamic-shadows', tier: 'simple', bucket: 'dynShadows', aliases: ['dyn-shadow', 'dyn-shadows', 'dynamic-sbv-sun-overlay', 'catenary-wire-shadows'], resScale: 0,
    fixed: { bytes: 2 * 2048 * 2048 * 4, what: 'two 2048x2048 depth32float cascades' }, ms: [0.10, 0.10, 0.55],
  }),
  entry({
    name: 'sky', tier: 'simple', bucket: 'skyLut', resScale: 0,
    fixed: { bytes: (192 * 108 + 32 ** 3) * 8, what: '192x108 sky view and 32x32x32 aerial rgba16float tables' }, ms: [0.05, 0.05, 0.10],
  }),
  entry({
    name: 'paged-cascade-mips', tier: 'simple', bucket: 'other', resScale: 0,
    fixed: { bytes: 16 * 4096 * 12 * 4, what: '16 jobs of 4096 slots of 12 words' }, ms: [0.15, 0.13, 0.10],
  }),
]
const byName = new Map(PASS_ROOFLINE_CATALOG.map(e => [e.name, e]))
const prefixes = PASS_ROOFLINE_CATALOG.flatMap(e => [e.name, ...e.aliases].map(prefix => ({ prefix, name: e.name })))
  .sort((a, b) => b.prefix.length - a.prefix.length)

/** `compute march-vis-edges`, `marchVis` and `marchVis:cs_vis_flat` are all `march-vis`. Null: not in the catalog. */
export function canonicalPass(label: string): string | null {
  const kebab = kebabLabel(label)
  return prefixes.find(({ prefix }) => kebab === prefix || kebab.startsWith(prefix + '-'))?.name ?? null
}
const kebabLabel = (label: string) => label.slice(0, 256).replace(/^(?:render|compute) /, '')
  .replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')

// ── Reading saved reports ────────────────────────────────────────────────────

type Row = Record<string, unknown>
const isRow = (value: unknown): value is Row => !!value && typeof value === 'object' && !Array.isArray(value)
function row(value: unknown, field: string): Row {
  if (!isRow(value)) throw Error(`expected an object for ${field}`)
  return value
}
function list(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) throw Error(`expected an array for ${field}`)
  return value
}
/** Null where the value is absent. One that is there must be a finite number that is not negative. */
function checked(value: unknown, name: string): number | null {
  if (value == null) return null
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw Error(`invalid ${name}: ${JSON.stringify(value)}`)
  return value
}
/** The first of these fields that is there. */
function amount(source: Row, ...keys: string[]): number | null {
  const key = keys.find(k => Object.hasOwn(source, k) && source[k] != null)
  return key === undefined ? null : checked(source[key], key)
}
const text = (value: unknown) => typeof value === 'string' && value.trim() ? value : null

/** One saved run: how it was drawn. Null fields were not recorded. */
export interface Capture { source: string, width: number | null, height: number | null, scale: number | null, shed: number | null }
export interface Timing {
  ms: number
  /** Fastest candidate of a frame-lab bench or ablation. `ms` is always the shipped shader. */
  candMs: number | null
  p50: number | null
  p95: number | null
  /** The frame labels that `ms` adds up. */
  labels: string[]
  /** It timed only some stages of the pass, so `ms` is less than the pass takes. */
  partial: boolean
  /** Labels of the pass that were in the frame and have no time. */
  untimed: string[]
  capture: Capture
}
interface Worst { value: number, at: string }
export interface IsaStats {
  shaders: number
  registers: Worst | null
  localMemoryBytes: Worst | null
  occupancyPct: Worst | null
  /** The occupancy is shader-isa's upper bound from the register count, not a driver's figure. */
  occupancyEstimated: boolean
  binaryBytes: Worst | null
  /** Shaders whose report has none of these statistics. */
  unread: string[]
  ir: { at: string, instructions: number | null, spillOps: number, hottestBlock: string | null } | null
}
export interface Sol { solPct: number | null, memSolPct: number | null, computeSolPct: number | null, topWarpStall: string | null, limiter: string | null }
/** Not `whole`: the play timed only some of the frame's passes, and `ms` is what those took. */
export interface FrameTime { ms: number | null, whole: boolean, p50: number | null, p95: number | null, source: string }
export interface Evidence {
  captures: Capture[]
  /** Keyed by catalog name, by `other`, or by names joined with ` + ` where a report does not tell passes apart. */
  timings: Map<string, Timing[]>
  isa: Map<string, IsaStats>
  counters: Map<string, Sol>
  frame: FrameTime | null
  notes: string[]
}
export interface Input { source: string, data: unknown }

function push<T>(map: Map<string, T[]>, key: string, value: T) {
  const had = map.get(key)
  if (had) had.push(value)
  else map.set(key, [value])
}
function percentile(values: number[], p: number) {
  const sorted = values.toSorted((a, b) => a - b)
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : null
}
const least = (values: (number | null)[]) => values.reduce((a, b) => a === null ? b : b === null ? a : Math.min(a, b), null)
const most = (values: (number | null)[]) => values.reduce((a, b) => a === null ? b : b === null ? a : Math.max(a, b), null)

/** The catalog pass has every stage it needs among these labels. */
const covers = (pass: string, labels: Iterable<string>) => {
  const seen = new Set([...labels].map(kebabLabel)), routes = byName.get(pass)?.stages ?? []
  return !routes.length || routes.some(route => route.every(label => seen.has(label)))
}

/**
 * One variant's times of each catalog pass. Its stages are added up iteration by iteration and only then reduced to a
 * median: the medians of stages that trade places add up to a time the pass never took.
 */
function variantTimes(variant: Row, frameLabels: string[]) {
  const parts = variant.passTimings === undefined ? [] : list(variant.passTimings, 'passTimings').map(p => row(p, 'pass timing'))
  const labelled = parts.length ? parts.map(part => ({ label: text(part.label) ?? '(unlabelled)', part })) : frameLabels.map(label => ({ label, part: variant }))
  const groups = [...Map.groupBy(labelled, ({ label }) => canonicalPass(label) ?? 'other')]
  return groups.map(([pass, stages]) => {
    const labels = [...new Set(stages.map(s => s.label))]
    const samples = stages.map(({ part }) => part.samplesMs === undefined ? [] : list(part.samplesMs, 'samplesMs').map(v => checked(v, 'samplesMs') ?? NaN))
    if (parts.length && samples.every(s => s.length && s.length === samples[0].length)) {
      const { baseMs, candMs }: { baseMs: number, candMs: number } = pairedStats(samples[0].map((_, i) => sum(samples.map(s => s[i]))))
      return { pass, labels, baseMs, candMs }
    }
    // The variant's own row is timed over all of its passes together.
    const whole = groups.length === 1 && variant.baseMs != null ? variant : parts.length && stages.length === 1 ? stages[0].part : null
    if (!whole) throw Error(`${pass}: ${labels.join(', ')} cannot be added up without samplesMs of equal length`)
    const baseMs = amount(whole, 'baseMs')
    if (baseMs === null) throw Error('expected baseMs in every variant')
    return { pass, labels, baseMs, candMs: amount(whole, 'candMs') }
  })
}

/** frame-lab `list`, `bench`, `ablate` and `inspect` JSON, and ceilings' raw-frame-*.json. */
function readFrames(inputs: Input[], into: Evidence) {
  const inFrame = new Set<string>(), timed: { pass: string, timing: Timing }[] = []
  for (const { source, data } of inputs) within(source, () => {
    const report = row(data, 'a frame-lab report')
    const frame = row(report.frame ?? report, 'frame')
    const passes = list(frame.passes, 'frame.passes (expected frame-lab list, bench or ablate --json)').map(p => row(p, 'frame pass'))
    const capture: Capture = {
      source, width: side(amount(frame, 'width'), 'width'), height: side(amount(frame, 'height'), 'height'), scale: amount(frame, 'scale'), shed: amount(frame, 'shed'),
    }
    into.captures.push(capture)
    const rows = report.rows !== undefined ? list(report.rows, 'rows').map(r => row(r, 'variant')) : report.baseMs !== undefined ? [report] : []
    const labels = passes.map(p => text(p.label) ?? '(unlabelled)')
    const add = (pass: string, ms: number, candMs: number | null, seen: string[]) =>
      timed.push({ pass, timing: { ms, candMs, p50: null, p95: null, labels: [...new Set(seen)], partial: false, untimed: [], capture } })
    if (!rows.length) {
      // Only `list` sees every pass of the frame. A bench or ablation names those it replayed.
      for (const label of labels) inFrame.add(kebabLabel(label))
      const stages = passes.flatMap((p, i) => { const ms = amount(p, 'gpuMs'); return ms === null ? [] : [{ label: labels[i], ms }] })
      for (const [pass, all] of Map.groupBy(stages, s => canonicalPass(s.label) ?? 'other')) add(pass, sum(all.map(s => s.ms)), null, all.map(s => s.label))
      return
    }
    // Every variant times the shipped shader again: take the median of those. The candidate is one whole variant.
    for (const [pass, variants] of Map.groupBy(rows.flatMap(variant => variantTimes(variant, labels)), v => v.pass)) {
      const ms = percentile(variants.map(v => v.baseMs), 0.5)
      if (ms !== null) add(pass, ms, least(variants.map(v => v.candMs)), variants.flatMap(v => v.labels))
    }
  })
  // One capture has to time all of a pass. Stages of two captures are two frames, and do not add up to one.
  for (const { pass, timing } of timed) {
    const seen = new Set(timing.labels.map(kebabLabel))
    const untimed = [...inFrame].filter(label => canonicalPass(label) === pass && !seen.has(label))
    push(into.timings, pass, { ...timing, untimed, partial: untimed.length > 0 || !covers(pass, seen) })
  }
}
/** Says which file, or which pass, an error is about. */
function within<T>(name: string, run: () => T): T {
  try { return run() }
  catch (e) { throw Error(`${name}: ${e instanceof Error ? e.message : e}`) }
}
const pixels = (c: Capture) => c.width !== null && c.height !== null ? c.width * c.height : Infinity

/** play-gate `--json`, with or without `--census`. */
function readCensus({ source, data }: Input, into: Evidence) {
  const report = row(data, 'a play-gate report')
  const census = isRow(report.census) ? report.census : Array.isArray(report.passes) ? report : null
  const last = isRow(report.gpuPassMs) ? report.gpuPassMs : null
  const samples = report.samples == null ? [] : list(report.samples, 'samples').map(s => row(s, 'sample'))
  if (!census && !last && !samples.length) throw Error('expected play-gate --json with a census, gpuPassMs or samples')
  const passes = census ? list(census.passes, 'census.passes').map(p => row(p, 'census pass')) : []
  const governors = [report.governor, ...samples.map(s => s.governor)].filter(isRow)

  // The canvas and the scene's own targets are all the size of the picture. The smallest counts: a full-size HUD can lie
  // over a smaller scene. A window's size is in CSS pixels, so it only stands in where nothing else was recorded.
  const size = (value: unknown) => {
    if (!Array.isArray(value)) return []
    const [width, height] = [side(checked(value[0], 'width'), 'width'), side(checked(value[1], 'height'), 'height')]
    return width === null || height === null ? [] : [{ width, height }]
  }
  const drawn = [
    ...(isRow(report.device) ? size(report.device.canvas) : []),
    ...passes.filter(p => /^render (?:march|march-shade|march-vis.*|far|glow-composite|glow-fx|glow-look|hw-ui)$/.test(text(p.name) ?? '')).flatMap(p => size(p.target)),
  ]
  const screen = isRow(report.screen) && isRow(report.screen.probe) ? size(report.screen.probe.window) : []
  const { width, height } = (drawn.length ? drawn : screen).reduce<{ width: number | null, height: number | null }>(
    (a, b) => a.width === null || a.height === null || b.width * b.height < a.width * a.height ? b : a, { width: null, height: null })
  // The 4 Hz samples can miss a short drop of the scale. The stalls record theirs too.
  const stalls = report.stalls == null ? [] : list(report.stalls, 'stalls').map(s => row(s, 'stall'))
  const capture: Capture = {
    source, width, height,
    scale: least([...samples, ...stalls, ...governors].map(s => amount(s, 'scale'))),
    shed: most(governors.map(g => amount(g, 'shed'))),
  }
  into.captures.push(capture)

  // Buckets are the page's own breakdown (gpu-frame-cost.ts). Null in one means it was not measured. The page starts on
  // its simpler clock, so those samples count only where the run never timed every pass.
  const recorded = samples.map(s => s.passes).filter(isRow), every = recorded.length ? recorded : last ? [last] : []
  const full = every.filter(b => b.mode === 'full'), history = full.length ? full : every
  const series = (key: string) => history.map(b => amount(b, key)).filter(n => n !== null)
  const mean = (values: number[]) => values.length ? sum(values) / values.length : null
  const buckets = GPU_PASS_KEYS.map(key => {
    const members = key === 'other' ? [] : PASS_ROOFLINE_CATALOG.filter(e => e.bucket === key).map(e => e.name)
    return { labels: [`${key}`], values: series(key), members }
  })
  // The clock times the march as one span, with the light passes nested in it.
  const nested = ['march-vis', 'march-shade', 'march-refl', 'gi', 'restir', 'gtao']
  buckets.push({ labels: ['marchSpan'], values: series('marchSpan'), members: PASS_ROOFLINE_CATALOG.filter(e => nested.includes(e.name)).map(e => e.name) })
  const add = (pass: string, ms: number, labels: string[], values: number[] = [], untimed: string[] = [], partial = false) => push(into.timings, pass, {
    ms, candMs: null, p50: percentile(values, 0.5), p95: percentile(values, 0.95), labels, untimed, partial, capture,
  })

  const measured = new Map<string, { ms: number, labels: string[], untimed: string[] }>()
  for (const pass of passes) {
    const name = text(pass.name), ms = amount(pass, 'gpuMs')
    if (name === null) throw Error('expected a name for every census pass')
    const key = canonicalPass(name) ?? 'other', had = measured.get(key) ?? { ms: 0, labels: [], untimed: [] }
    measured.set(key, had)
    if (ms === null) had.untimed.push(name)
    else { had.ms = sum([had.ms, ms]); had.labels.push(name) }
  }
  const detailed = [...measured.values()].some(m => m.labels.length)
  if (detailed) {
    for (const [pass, { ms, labels, untimed }] of measured) {
      const bucket = buckets.find(b => b.members.length === 1 && b.members[0] === pass), values = bucket?.values ?? []
      const complete = !untimed.length && covers(pass, labels), whole = mean(values) ?? 0
      // The page's bucket holds all of the pass, so it stands in for stages the census did not time.
      if (!complete && bucket && whole > 0) add(pass, Math.max(whole, ms), whole > ms ? bucket.labels : labels, values)
      else add(pass, ms, labels, values, untimed, !complete)
    }
  } else if (buckets.some(b => b.values.length)) into.notes.push(`${basename(source)} has no census timings: its passes are the page's own buckets, some of which hold several passes.`)
  else into.notes.push(`${basename(source)} has no GPU timings.`)
  // Buckets of passes the census has no time for. The march span always counts: it is all the clock has of the march.
  for (const { labels, values, members } of buckets) {
    const ms = mean(values)
    if (ms === null || !members.length || (detailed && !ms)) continue
    if (labels[0] === 'marchSpan' || !detailed || !members.some(m => measured.has(m))) add(members.join(' + '), ms, labels, values)
  }
  const rest = buckets.filter(b => !b.members.length && b.values.length)
  if (!detailed && rest.length) add('other', sum(rest.map(b => mean(b.values) ?? 0)), rest.flatMap(b => b.labels))

  // Zero in these is a clock that was off. The page's breakdown is the whole frame only when it times every pass.
  const cost = isRow(report.governor) && isRow(report.governor.cost) ? report.governor.cost : {}
  const [p50, p95] = [amount(cost, 'p50') || null, amount(cost, 'p95') || null]
  const total = mean(series('totalGpuMs')) || null
  const whole = most([census && isRow(census.totals) ? amount(census.totals, 'gpuMs') || null : null, full.length ? total : null]) ?? p50
  into.frame = { ms: whole ?? total, whole: whole !== null, p50, p95, source }
}

/** Any `shader-isa --json` shape but a diff. In a matrix only the baseline is the shipped shader. */
function readIsa(inputs: Input[], into: Evidence) {
  const shaders: { pass: string, label: string, fallback: boolean, exec: Row }[] = []
  let unknown = 0
  const visit = (value: unknown, hint: string | null) => {
    if (Array.isArray(value)) { for (const item of value) visit(item, hint); return }
    const node = row(value, 'a shader-isa report')
    if (isRow(node.passes)) { for (const [name, sub] of Object.entries(node.passes)) visit(sub, name); return }
    const own = text(node.pass)
    const pass = own && own !== 'frame' ? own : hint
    if (Array.isArray(node.pipelines)) { visit(node.pipelines, pass); return }
    if (node.mode === 'matrix') {
      const target = isRow(node.target) ? text(node.target.pass) : null
      visit(list(node.variants, 'variants').filter(v => isRow(v) && v.isBaseline === true), target ?? pass)
      return
    }
    // `primary` is the first executable again. A driver can split a shader into several, and each has its own limits.
    const executables = node.executables == null ? [] : list(node.executables, 'executables').map(e => row(e, 'executable'))
    const execs = [...(isRow(node.primary) ? [node.primary] : []), ...executables]
    if (!execs.length) throw Error('expected primary or executables in every shader (shader-isa --json; a --diff has none)')
    const label = text(node.label) ?? text(node.source) ?? pass ?? 'shader'
    const names = [text(node.enginePass), pass, ...(Array.isArray(node.framePasses) ? node.framePasses.map(text) : []), label]
    const name = names.map(n => n === null ? null : canonicalPass(n)).find(n => n !== null)
    if (!name) { unknown++; return }
    for (const exec of execs) {
      const part = executables.length > 1 && exec !== node.primary && exec !== executables[0] ? ` (${text(exec.name) ?? `executable ${executables.indexOf(exec) + 1}`})` : ''
      shaders.push({ pass: name, label: label + part, fallback: node.role === 'fallback', exec })
    }
  }
  for (const { source, data } of inputs) within(source, () => visit(data, null))
  if (!shaders.length && !unknown) throw Error('the ISA report holds no shader')
  if (unknown) into.notes.push(`${unknown} inspected shaders belong to no pass of the catalog.`)

  for (const [pass, all] of Map.groupBy(shaders, s => s.pass)) {
    // `cs_vis` stands in when the sparse visibility entries cannot run. Its size is not judged beside them, but no
    // shader of a pass may spill.
    const live = all.some(s => !s.fallback) ? all.filter(s => !s.fallback) : all
    const worst = (from: typeof all, keys: string[], sign: 1 | -1 = 1) => from.reduce<Worst | null>((had, { exec, label }) => {
      const value = within(label, () => amount(exec, ...keys))
      return value === null || (had && sign * value <= sign * had.value) ? had : { value, at: label }
    }, null)
    const irs = all.flatMap(({ exec, label }) => {
      const ir = [exec.irAnalysis, exec.ir].find(isRow)
      if (!ir || ir.available === false) return []
      const hot = Array.isArray(ir.hotBlocks) && isRow(ir.hotBlocks[0]) ? ir.hotBlocks[0] : null
      return [{
        at: label, instructions: amount(ir, 'totalInstructions'), spillOps: (isRow(ir.spills) ? amount(ir.spills, 'total') : null) ?? 0,
        hottestBlock: hot && text(hot.label) ? `${text(hot.label)} (${amount(hot, 'densityPct') ?? 0}% local memory)` : null,
      }]
    })
    const REGISTERS = ['registers', 'vgprs'], MEMORY = ['localMemoryBytes', 'lmemBytes'], OCCUPANCY = ['occupancyPct', 'estimatedOccupancyPct'], BINARY = ['binarySizeBytes', 'binaryBytes']
    const occupancyPct = worst(live, OCCUPANCY, -1), labels = [...new Set(all.map(s => s.label))]
    into.isa.set(pass, {
      shaders: labels.length, registers: worst(live, REGISTERS), localMemoryBytes: worst(all, MEMORY),
      occupancyPct, occupancyEstimated: occupancyPct !== null && live.some(s => s.label === occupancyPct.at && s.exec.occupancyPct == null),
      binaryBytes: worst(live, BINARY), ir: irs.toSorted((a, b) => b.spillOps - a.spillOps)[0] ?? null,
      unread: labels.filter(label => !all.some(s => s.label === label && [...REGISTERS, ...MEMORY, ...OCCUPANCY, ...BINARY].some(key => s.exec[key] != null))),
    })
  }
}

/** Speed-of-light counters by pass, or gpu-counters' `kernels`, whose names must then be those of passes. */
function readCounters({ data }: Input, into: Evidence) {
  const report = Array.isArray(data) ? { passes: data } : row(data, 'a gpu-counters report')
  const source = report.kernels ?? report.passes ?? report
  const items = Array.isArray(source) ? source.map((v): [string | null, unknown] => {
    const item = row(v, 'a counter row')
    return [text(item.kernel) ?? text(item.pass) ?? text(item.name) ?? text(item.label), item]
  }) : Object.entries(row(source, 'counters')).filter(([, value]) => isRow(value))
  let unknown = 0
  for (const [name, value] of items) {
    const item = row(value, 'a counter row'), pass = name === null ? null : canonicalPass(name)
    if (pass === null) { unknown++; continue }
    const m = isRow(item.metrics) ? item.metrics : item
    const memSolPct = amount(m, 'memSolPct') ?? most([amount(m, 'l1TexPct', 'texPct'), ...['l1Pct', 'l2Pct', 'dramPct'].map(k => amount(m, k))])
    const computeSolPct = amount(m, 'computeSolPct', 'smPct')
    // gpu-counters ranks its stalls. A stall has a share, or warps per issue where the listing has no denominator.
    const stalls = Array.isArray(m.stalls) ? m.stalls.filter(s => isRow(s) && s.reason !== 'selected' && s.reason !== 'not_selected') : []
    const stall = [m.topWarpStall, stalls[0]].find(s => s != null)
    const reason = isRow(stall) ? text(stall.reason) : text(stall), pct = isRow(stall) ? amount(stall, 'pct') : null
    const warps = isRow(stall) ? amount(stall, 'warpsPerIssue') : null
    const held = pct !== null ? ` ${round(pct)}%` : warps !== null ? ` ${round(warps)} warps/issue` : ''
    const sol: Sol = {
      solPct: amount(m, 'solPct') ?? most([memSolPct, computeSolPct]), memSolPct, computeSolPct,
      topWarpStall: reason && reason + held, limiter: isRow(item.bottleneck) ? text(item.bottleneck.limiter) : text(item.bottleneck),
    }
    // Several launches of one pass: the one closest to a hardware limit.
    if ((sol.solPct ?? 0) >= (into.counters.get(pass)?.solPct ?? 0)) into.counters.set(pass, sol)
  }
  if (unknown) into.notes.push(`${unknown} counter rows belong to no pass of the catalog.`)
}

export function collectEvidence({ frames = [], census, isa = [], counters }: { frames?: Input[], census?: Input, isa?: Input[], counters?: Input }): Evidence {
  const evidence: Evidence = { captures: [], timings: new Map(), isa: new Map(), counters: new Map(), frame: null, notes: [] }
  if (frames.length) readFrames(frames, evidence)
  if (census) within(census.source, () => readCensus(census, evidence))
  if (isa.length) readIsa(isa, evidence)
  if (counters) within(counters.source, () => readCounters(counters, evidence))
  return evidence
}

// ── The evaluation ───────────────────────────────────────────────────────────

export interface Settings { profile: ProfileName, target: TargetName, width?: number, height?: number, bandwidthGBs?: number }

function resolveSettings(s: Settings) {
  const profile = { ...GPU_PROFILES[s.profile], bandwidthGBs: s.bandwidthGBs ?? GPU_PROFILES[s.profile].bandwidthGBs }
  const target = { ...TARGET_BUDGETS[s.target], width: s.width ?? TARGET_BUDGETS[s.target].width, height: s.height ?? TARGET_BUDGETS[s.target].height }
  return { profile, target }
}

export function bandwidthFloor(pass: Pick<CatalogEntry, 'resScale' | 'fixedBytes'> & { bytesPerPixel: { total: number } }, width: number, height: number, bandwidthGBs: number) {
  const effectivePixels = width * height * pass.resScale
  const fixedBytes = typeof pass.fixedBytes === 'number' ? pass.fixedBytes : pass.fixedBytes(width, height)
  const trafficBytes = effectivePixels * pass.bytesPerPixel.total + fixedBytes
  const bandwidthFloorMs = trafficBytes / finite(bandwidthGBs * 1e9, 'the memory bandwidth') * 1000
  return { effectivePixels, fixedBytes, trafficBytes, bandwidthFloorMs: finite(bandwidthFloorMs, 'the bandwidth floor') }
}

export type Violation = 'governor' | 'frame-budget' | 'budget' | 'local-memory' | 'registers' | 'occupancy' | 'binary-size' | 'partial'
export interface Finding {
  /** PARTIAL: a measurement is missing, so nothing shows that the pass is within its limits. Both fail --strict. */
  level: 'FAIL' | 'PARTIAL'
  pass: string
  kind: Violation
  message: string
  msOverBudget: number
  localMemoryBytes: number
  efficiencyPct: number | null
}
/** GOVERNED: within budget, but on a frame with fewer pixels or shed effects, so it proves nothing. */
export type Status = 'FAIL' | 'PARTIAL' | 'GOVERNED' | 'PASS' | 'NO DATA'

/** FAILs first, then the most ms over budget, the most local memory and the lowest efficiency. */
function rank(a: Finding, b: Finding) {
  return Number(b.level === 'FAIL') - Number(a.level === 'FAIL') || b.msOverBudget - a.msOverBudget || b.localMemoryBytes - a.localMemoryBytes
    || (a.efficiencyPct === b.efficiencyPct ? 0 : (a.efficiencyPct ?? Infinity) - (b.efficiencyPct ?? Infinity))
    || (a.pass < b.pass ? -1 : a.pass > b.pass ? 1 : 0) || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0)
}

export function evaluateRoofline(settings: Settings, evidence: Evidence) {
  const { profile, target } = resolveSettings(settings)
  const findings: Finding[] = []

  // A frame made cheaper by fewer pixels or shed effects is not the frame the budget is for, however fast it ran.
  const cheaper = (c: Capture) => [
    ...(c.scale !== null && c.scale < target.requireScale ? [`render scale fell to ${round(c.scale, 3)}, ${target.requireScale} required`] : []),
    ...(c.shed !== null && c.shed > target.requireShed ? [`the governor shed ${c.shed} quality steps, ${target.requireShed} allowed`] : []),
    ...(pixels(c) < target.width * target.height ? [`${c.width}x${c.height} drawn, ${target.width}x${target.height} required`] : []),
  ]

  function evaluate(name: string, members: readonly CatalogEntry[], budgetMs: number) {
    // Two reports of one pass are two scenes. The slower one is judged.
    const timings = evidence.timings.get(name) ?? []
    const timing = timings.length ? timings.reduce((a, b) => b.ms > a.ms ? b : a) : null
    const width = timing?.capture.width ?? target.width, height = timing?.capture.height ?? target.height
    const floors = members.map(m => bandwidthFloor(m, width, height, profile.bandwidthGBs))
    const floorMs = members.length ? sum(floors.map(f => f.bandwidthFloorMs)) : null
    const actualMs = timing?.ms ?? null
    // A floor for the whole pass at full scale says nothing about some of its stages, or about fewer pixels. A joined
    // row may hold passes that did not run.
    const comparable = timing !== null && !timing.partial && members.length === 1 && (timing.capture.scale ?? 1) >= 1
    const efficiencyPct = comparable && floorMs !== null && timing.ms > 0 ? finite(floorMs / timing.ms * 100, `the efficiency of ${name}`) : null
    const isa = members.length === 1 ? evidence.isa.get(name) ?? null : null
    const overMs = actualMs === null ? 0 : overrun(actualMs, budgetMs), failures: Finding[] = []
    const report = (level: Finding['level'], kind: Violation, message: string) => failures.push({
      level, pass: name, kind, message, efficiencyPct,
      msOverBudget: overMs, localMemoryBytes: isa?.localMemoryBytes?.value ?? 0,
    })
    if (actualMs !== null && overMs) {
      report('FAIL', 'budget', budgetMs ? `${round(actualMs, 3)} ms, ${round(overMs, 3)} over its ${round(budgetMs, 3)} ms`
        : `${round(actualMs, 3)} ms, and the ${settings.target} frame has no time for this pass`)
    }
    // Each capture is its own scene: a complete time in one does not say what the pass took in another.
    for (const t of timings.filter(t => t.partial)) {
      report('PARTIAL', 'partial', `only ${t.labels.join(', ') || 'nothing'} timed${t.untimed.length ? `, not ${t.untimed.join(', ')}` : ''}: the pass takes longer than ${round(t.ms, 3)} ms (${basename(t.capture.source)})`)
    }
    if (isa?.unread.length) report('PARTIAL', 'partial', `no shader statistics for ${isa.unread.join(', ')}`)
    const [limits] = members
    const maxBinaryKiB = limits ? Math.min(limits.maxBinaryKiB, profile.l1ICacheKiB) : null
    if (isa && maxBinaryKiB !== null) {
      const { localMemoryBytes: lmem, registers: regs, occupancyPct: occ, binaryBytes: bin } = isa
      if (lmem && lmem.value > limits.maxLocalMemBytes) report('FAIL', 'local-memory', `${lmem.value} B of local memory in ${lmem.at}, at most ${limits.maxLocalMemBytes}${limits.hotFullscreen ? ' in a hot full-screen pass' : ''}${isa.ir?.hottestBlock ? `; hottest block ${isa.ir.hottestBlock} in ${isa.ir.at}` : ''}`)
      if (regs && regs.value > limits.maxRegisters) report('FAIL', 'registers', `${regs.value} registers in ${regs.at}, at most ${limits.maxRegisters}`)
      if (occ && occ.value < limits.minOccupancyPct) report('FAIL', 'occupancy', `${occ.value}% warp occupancy in ${occ.at}, at least ${limits.minOccupancyPct}%`)
      if (bin && bin.value > maxBinaryKiB * 1024) report('FAIL', 'binary-size', `${round(bin.value / 1024, 1)} KiB of code in ${bin.at}, at most ${maxBinaryKiB} (L1 I-cache ${profile.l1ICacheKiB} KiB)`)
    }
    findings.push(...failures)
    const status: Status = failures.some(f => f.level === 'FAIL') ? 'FAIL' : failures.length ? 'PARTIAL'
      : timing && cheaper(timing.capture).length ? 'GOVERNED' : timing || isa ? 'PASS' : 'NO DATA'
    return {
      name, members: members.map(m => m.name), status, actualMs, candMs: timing?.candMs ?? null, p50: timing?.p50 ?? null, p95: timing?.p95 ?? null,
      labels: timing?.labels ?? [], source: timing?.capture.source ?? null, timings, budgetMs, headroomMs: actualMs === null ? null : budgetMs - actualMs,
      width, height, effectivePixels: sum(floors.map(f => f.effectivePixels)), trafficBytes: sum(floors.map(f => f.trafficBytes)),
      bandwidthFloorMs: floorMs, efficiencyPct, cacheAccelerated: efficiencyPct !== null && efficiencyPct > 100,
      isa, limits: limits && members.length === 1 ? { maxLocalMemBytes: limits.maxLocalMemBytes, maxRegisters: limits.maxRegisters, minOccupancyPct: limits.minOccupancyPct, maxBinaryKiB } : null,
      counters: members.length === 1 ? evidence.counters.get(name) ?? null : null,
    }
  }

  const passes = PASS_ROOFLINE_CATALOG.map(e => evaluate(e.name, [e], e.budgetMs[settings.target]))
  for (const name of evidence.timings.keys()) {
    if (byName.has(name) || name === 'other') continue
    const members = PASS_ROOFLINE_CATALOG.filter(e => name.split(' + ').includes(e.name))
    passes.push(evaluate(name, members, sum(members.map(m => m.budgetMs[settings.target]))))
  }
  // The page's `other` bucket also holds catalog passes. In a census they have rows of their own.
  const bucketed = evidence.timings.get('other')?.some(t => t.labels.includes('other')) ?? false
  const listed = PASS_ROOFLINE_CATALOG.filter(e => !bucketed || e.bucket !== 'other')
  passes.push(evaluate('other', [], round(target.frameBudgetMs - sum(listed.map(e => e.budgetMs[settings.target])), 3)))

  const reasons = evidence.captures.flatMap(c => cheaper(c).length ? [`${cheaper(c).join(', ')} (${basename(c.source)})`] : [])
  const governor = {
    scale: least(evidence.captures.map(c => c.scale)), shed: most(evidence.captures.map(c => c.shed)),
    requireScale: target.requireScale, requireShed: target.requireShed, governorNonCompliant: reasons.length > 0, reasons,
    unverified: evidence.captures.flatMap(c => {
      const absent = [c.scale === null && 'scale', c.shed === null && 'shed', pixels(c) === Infinity && 'resolution'].filter(Boolean)
      return absent.length ? [`${basename(c.source)}: ${absent.join(', ')} not recorded`] : []
    }),
  }
  // Without a whole-frame reading the timed passes still are a lower bound of the frame.
  // A joined row counts only for what its members' own rows do not already show.
  const own = new Map(passes.filter(p => p.members.length < 2).map(p => [p.name, p.actualMs ?? 0]))
  const joined = passes.filter(p => p.members.length > 1).map(p => Math.max(0, (p.actualMs ?? 0) - sum(p.members.map(m => own.get(m) ?? 0))))
  const timedMs = sum([...own.values(), ...joined])
  const wholeFrame = evidence.frame?.whole ?? false
  const actualMs = wholeFrame ? evidence.frame?.ms ?? null : most([evidence.frame?.ms ?? null, evidence.timings.size ? timedMs : null])
  const overMs = actualMs === null ? 0 : overrun(actualMs, target.frameBudgetMs)
  const common = { level: 'FAIL', pass: 'frame', msOverBudget: overMs, localMemoryBytes: 0, efficiencyPct: null } as const
  if (reasons.length) findings.push({ ...common, kind: 'governor', message: reasons.join('; ') })
  if (overMs > 0) findings.push({ ...common, kind: 'frame-budget', message: `${round(target.frameBudgetMs + overMs, 3)} ms, ${round(overMs, 3)} over the ${target.frameBudgetMs} ms frame` })
  // A play is evidence for the whole frame, so it has to have timed all of it. A bench is evidence for its pass.
  if (evidence.frame && !wholeFrame) findings.push({ ...common, level: 'PARTIAL', kind: 'partial', message: 'the play did not time the whole frame' })
  findings.sort(rank)

  return {
    version: 1, ok: !findings.length, violations: findings.length,
    profile: { name: settings.profile, ...profile }, target: { name: settings.target, ...target },
    frame: {
      actualMs, wholeFrame, p50: evidence.frame?.p50 ?? null, p95: evidence.frame?.p95 ?? null,
      budgetMs: target.frameBudgetMs, headroomMs: actualMs === null ? null : target.frameBudgetMs - actualMs,
    },
    governor, captures: evidence.captures, passes, findings, notes: evidence.notes,
  }
}
export type RooflineReport = ReturnType<typeof evaluateRoofline>

/** The catalog priced for one profile and target. */
export function catalogReport(settings: Settings) {
  const { profile, target } = resolveSettings(settings)
  const passes = PASS_ROOFLINE_CATALOG.map(({ budgetMs, ...e }) => ({
    ...e, budgetMs: budgetMs[settings.target], maxBinaryKiB: Math.min(e.maxBinaryKiB, profile.l1ICacheKiB),
    ...bandwidthFloor(e, target.width, target.height, profile.bandwidthGBs),
  }))
  return {
    version: 1, profile: { name: settings.profile, ...profile }, target: { name: settings.target, ...target }, passes,
    budgetedMs: round(sum(passes.map(p => p.budgetMs)), 3), otherBudgetMs: round(target.frameBudgetMs - sum(passes.map(p => p.budgetMs)), 3),
  }
}

// ── Reports ──────────────────────────────────────────────────────────────────

const fixed = (n: number | null | undefined, digits = 2) => n == null ? '-' : n.toFixed(digits)
/** Labels come from files: they must not break a line or a table. */
const clean = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replaceAll('|', '\\|')

function table(headers: string[], rows: string[][], md: boolean, leftColumns: number[]) {
  const cells = [headers, ...rows.map(r => r.map(clean))]
  const widths = headers.map((_, i) => Math.max(3, ...cells.map(r => r[i].length)))
  const line = (r: string[]) => r.map((c, i) => leftColumns.includes(i) ? c.padEnd(widths[i]) : c.padStart(widths[i]))
  if (!md) return cells.map(r => line(r).join('  ').trimEnd()).toSpliced(1, 0, widths.map(w => '-'.repeat(w)).join('  ')).join('\n')
  const rule = widths.map((w, i) => leftColumns.includes(i) ? '-'.repeat(w) : '-'.repeat(w - 1) + ':')
  return cells.map(line).toSpliced(1, 0, rule).map(r => `| ${r.join(' | ')} |`).join('\n')
}

function heading({ profile, target }: Pick<RooflineReport, 'profile' | 'target'>, title: string, md: boolean) {
  return `${md ? '# ' : ''}${title}: ${profile.label}, ${profile.bandwidthGBs} GB/s, ${target.name} (${target.width}x${target.height}, ${target.frameBudgetMs.toFixed(2)} ms)`
}

export function formatScorecard(report: RooflineReport, md = false) {
  const { frame, governor, passes, findings } = report
  const bullet = md ? '- ' : '  ', section = (s: string) => ['', (md ? '## ' : '') + s, ...(md ? [''] : [])]
  const seen = passes.filter(p => p.actualMs !== null || p.isa || p.counters)
  const rows = seen.map(p => [
    p.name, (p.timings.some(t => t.partial && t.ms === p.actualMs) ? '>' : '') + fixed(p.actualMs), fixed(p.budgetMs), fixed(p.bandwidthFloorMs, 3), p.efficiencyPct === null ? '-' : fixed(p.efficiencyPct, 1) + (p.cacheAccelerated ? '*' : ''),
    fixed(p.isa?.registers?.value, 0), fixed(p.isa?.localMemoryBytes?.value, 0),
    p.isa?.occupancyPct ? (p.isa.occupancyEstimated ? '<=' : '') + p.isa.occupancyPct.value : '-',
    p.isa?.binaryBytes ? fixed(p.isa.binaryBytes.value / 1024, 1) : '-',
    p.counters ? [[p.counters.solPct === null ? null : round(p.counters.solPct, 1) + '%', p.counters.limiter].filter(Boolean).join(' '), p.counters.topWarpStall].filter(Boolean).join(' / ') || '-' : '-', p.status,
  ])
  const shown = findings.slice(0, 15), absent = passes.filter(p => p.status === 'NO DATA' && p.name !== 'other').map(p => p.name)
  const actual = frame.actualMs === null ? 'not timed' : `${frame.wholeFrame ? '' : 'at least '}${fixed(frame.actualMs)} of ${fixed(frame.budgetMs)} ms`
  const scale = governor.scale === null ? 'not recorded' : round(governor.scale, 3), shed = governor.shed ?? 'not recorded'
  return [
    heading(report, 'Roofline scorecard', md), ...(md ? [''] : []),
    `Frame: ${actual}${frame.p95 === null ? '' : `, p95 ${fixed(frame.p95)}`}. Lowest scale: ${scale}. Most steps shed: ${shed}.`,
    ...(governor.governorNonCompliant ? ['', `${md ? '**' : ''}GOVERNOR NON-COMPLIANT: ${clean(governor.reasons.join('; '))}.${md ? '**' : ''} GOVERNED rows are within budget only on that cheaper frame.`] : []),
    '', table(['Pass', 'Actual ms', 'Budget ms', 'BW Floor ms', 'Eff %', 'Regs', 'Lmem B', 'Occ %', 'Bin KiB', 'SOL / Stall', 'Status'], rows, md, [0, 9, 10]), '',
    'A status covers only the columns that have values.' + (seen.some(p => p.cacheAccelerated) ? ' * Faster than its traffic at peak bandwidth: caches or compression served part of it, or it covered only part of the screen.' : ''),
    ...section(`Violations: ${report.violations}`),
    ...shown.map((f, i) => `${md ? `${i + 1}. ` : `  ${i + 1}. `}${f.level} ${f.pass} ${f.kind}: ${clean(f.message)}`),
    ...(findings.length > shown.length ? [`${bullet}and ${findings.length - shown.length} more (--json has all)`] : []),
    ...section('Notes'),
    ...[...report.notes, ...governor.unverified, ...(absent.length ? [`Not measured: ${absent.join(', ')}`] : [])].map(n => bullet + clean(n)),
  ].join('\n').trimEnd()
}

export function formatCatalog(report: ReturnType<typeof catalogReport>, md = false) {
  const rows = report.passes.map(p => [
    p.name, p.tier, p.hotFullscreen ? 'yes' : '-', fixed(p.budgetMs), fixed(p.bandwidthFloorMs, 3), String(p.resScale), fixed(p.bytesPerPixel.read), fixed(p.bytesPerPixel.write),
    String(p.maxRegisters), String(p.maxLocalMemBytes), String(p.minOccupancyPct), String(p.maxBinaryKiB),
  ])
  return [
    heading(report, 'Roofline catalog', md), '',
    table(['Pass', 'Tier', 'Hot', 'Budget ms', 'BW Floor ms', 'Res scale', 'Read B/px', 'Write B/px', 'Max regs', 'Max lmem B', 'Min occ %', 'Max KiB'], rows, md, [0, 1, 2]), '',
    `Budgeted: ${fixed(report.budgetedMs)} ms. Left for passes not listed: ${fixed(report.otherBudgetMs)} ms. A budget of 0: this frame does not run the pass.`,
    '', (md ? '## ' : '') + 'Memory traffic (bytes a pixel of the pass)', ...(md ? [''] : []),
    ...report.passes.map(p => `${md ? '- ' : '  '}${p.name}: ${p.bytesPerPixel.breakdown}`),
  ].join('\n')
}

// ── Command line ─────────────────────────────────────────────────────────────

export const USAGE = `node engine/perf/roofline.ts [inputs] [options]
Scores saved GPU reports against memory bandwidth, frame budgets and shader limits. Opens no browser and no GPU.
Inputs (at least one, or --catalog)
  --frame FILE           frame-lab list, bench or ablate --json, or ceilings raw-frame-*.json (repeatable)
  --census FILE          play-gate --census --json
  --isa FILE             shader-isa --json, or ceilings raw-isa.json (repeatable, worst shader counts)
  --counters FILE        gpu-counters --json with kernels named after passes, or counters by pass (solPct, topWarpStall)
Options
  --profile NAME         ${Object.keys(GPU_PROFILES).join(' | ')} (default rtx4090)
  --target NAME          ${Object.keys(TARGET_BUDGETS).join(' | ')} (default by profile)
  --width W --height H   required picture size, instead of the target's
  --bandwidth-gbs N      peak memory bandwidth, instead of the profile's
  --catalog              print the passes, their traffic, floors and limits
  --json | --md          JSON or Markdown on stdout, instead of plain text
  --out FILE             also save the report: .json as JSON, .md as Markdown, any other as printed
  --strict               exit 1 on any violation, also where a pass was timed only in part
  --help, -h             this help
Exit: 0 scored, 1 violations with --strict, 2 bad options or input`

const isProfile = (name: string): name is ProfileName => Object.hasOwn(GPU_PROFILES, name)
const isTarget = (name: string): name is TargetName => Object.hasOwn(TARGET_BUDGETS, name)

function options(argv: string[]) {
  const one = { type: 'string' } as const, many = { type: 'string', multiple: true } as const, flag = { type: 'boolean' } as const
  const { values } = parseArgs({ args: argv, options: {
    frame: many, census: one, isa: many, counters: one, profile: one, target: one, width: one, height: one, 'bandwidth-gbs': one,
    out: one, catalog: flag, json: flag, md: flag, strict: flag, help: { type: 'boolean', short: 'h' },
  } })
  for (const [key, value] of Object.entries(values)) {
    if ([value].flat().some(v => typeof v === 'string' && !v.trim())) throw Error(`missing --${key} value`)
  }
  const positive = (value: string | undefined, name: string, whole: boolean) => {
    if (value === undefined) return undefined
    const n = Number(value)
    if (!(n > 0) || !Number.isFinite(n) || (whole && !Number.isSafeInteger(n))) throw Error(`expected a positive ${whole ? 'integer' : 'number'} for --${name}`)
    return n
  }
  const size = (value: string | undefined, name: string) => side(positive(value, name, true) ?? null, `--${name}`) ?? undefined
  const profile = values.profile ?? 'rtx4090'
  if (!isProfile(profile)) throw Error(`unknown --profile ${profile}, expected ${Object.keys(GPU_PROFILES).join(' or ')}`)
  const target = values.target ?? (profile === 'phone' ? 'phone-60' : 'ultrawide-82')
  if (!isTarget(target)) throw Error(`unknown --target ${target}, expected one of ${Object.keys(TARGET_BUDGETS).join(', ')}`)
  const inputs = [...values.frame ?? [], ...values.isa ?? [], values.census, values.counters].filter(f => f !== undefined)
  if (values.json && values.md) throw Error('choose --json or --md')
  if (!values.help && !values.catalog === !inputs.length) throw Error(inputs.length ? '--catalog takes no input files' : 'supply at least one input, or --catalog (see --help)')
  if (!values.help && values.catalog && values.strict) throw Error('--strict has nothing to judge in a --catalog')
  const settings: Settings = {
    profile, target, width: size(values.width, 'width'), height: size(values.height, 'height'),
    bandwidthGBs: positive(values['bandwidth-gbs'], 'bandwidth-gbs', false),
  }
  return { ...values, inputs, settings }
}

function checkOut(out: string, inputs: string[]) {
  const existing = existsSync(out) ? statSync(out) : null
  if (out.endsWith('/') || (existing && !existing.isFile())) throw Error('--out must name a regular file')
  if (!existsSync(dirname(out)) || !statSync(dirname(out)).isDirectory()) throw Error(`no directory for --out ${out}`)
  accessSync(existing ? out : dirname(out), constants.W_OK)
  for (const input of inputs) {
    const s = existsSync(input) ? statSync(input) : null
    if (existing && s && s.dev === existing.dev && s.ino === existing.ino) throw Error('--out would overwrite an input')
  }
}

function readInput(source: string): Input {
  const stat = statSync(source, { throwIfNoEntry: false })
  if (!stat) throw Error(`no such file: ${source}`)
  if (!stat.isFile()) throw Error(`expected a regular file: ${source}`)
  if (stat.size > 128 * 1024 * 1024) throw Error(`${source} exceeds the 128 MiB input limit`)
  try {
    const data: unknown = JSON.parse(readFileSync(source, 'utf8'))
    return { source, data }
  } catch (e) { throw Error(`cannot read JSON from ${source}: ${e instanceof Error ? e.message : e}`) }
}

/** Returns the exit code. Bad options and input throw. */
export function runRoofline(argv: string[], print: (text: string) => void = s => { process.stdout.write(s + '\n') }): number {
  const opts = options(argv)
  if (opts.help) { print(USAGE); return 0 }
  const { out, settings } = opts
  if (out) checkOut(out, opts.inputs)
  const emit = (report: object, format: (md: boolean) => string) => {
    const printed = opts.json ? JSON.stringify(report, null, 2) : format(!!opts.md)
    print(printed)
    if (out) writeFileSync(out, (/\.json$/i.test(out) ? JSON.stringify(report, null, 2) : /\.md$/i.test(out) ? format(true) : printed) + '\n')
  }
  if (opts.catalog) {
    const catalog = catalogReport(settings)
    emit(catalog, md => formatCatalog(catalog, md))
    return 0
  }
  const evidence = collectEvidence({
    frames: opts.frame?.map(readInput), isa: opts.isa?.map(readInput),
    census: opts.census ? readInput(opts.census) : undefined, counters: opts.counters ? readInput(opts.counters) : undefined,
  })
  // A gate that judged nothing must not pass.
  const read = [...evidence.isa.values()].some(i => i.registers ?? i.localMemoryBytes ?? i.occupancyPct ?? i.binaryBytes)
  if (opts.strict && !evidence.timings.size && !read) throw Error('--strict needs pass timings or shader statistics, and the inputs have none')
  const report = evaluateRoofline(settings, evidence)
  emit(report, md => formatScorecard(report, md))
  return opts.strict && !report.ok ? 1 : 0
}

if (import.meta.main) {
  try { process.exitCode = runRoofline(process.argv.slice(2)) }
  catch (e) {
    console.error('roofline: ' + (e instanceof Error ? e.message : e))
    process.exitCode = 2
  }
}
