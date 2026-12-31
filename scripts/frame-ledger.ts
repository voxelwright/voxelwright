#!/usr/bin/env node
// The frame-cost ledger's runner (#704): where a race frame's milliseconds go, measured in the running SF page.
//
//   node scripts/frame-ledger.ts --dist DIR [--overlay] [--out DIR] [--only calibrate,sweep,chain,ablate,cars,race,speed,sizes] [--reps 3]
//        [--size 1920x1080] [--sizes 1280x720,3440x1440] [--scales 0.35,0.5,0.7,1] [--stations start,embarcadero,tunnel,broadway]
//        [--ablate-at embarcadero,tunnel] [--ablate-scale 0.5] [--names gi,restir,...] [--quiet-within 900] [--lock 31]
//        [--shared] [--paired giOff,restirOff --pairs 6] [--budget-vis-per-mp 16] [--budget-shade-per-mp 18]
//        [--query tsr=legacy]   (more of the page's own query, for paired runs of one build: #704 times TSR's two resolves)
//
// The GPU is shared (engine/test/kit.mjs): the runner first waits up to --quiet-within seconds for every GPU turn
// (`kit.quiet`), and no other lane draws a frame while it holds them. So it holds them in stretches: at each break
// (between experiments, between stations) it gives every turn back once it has held them a third of --hold-min
// (15 minutes: the longest stretch, with the longest experiment added), stops its page drawing, rests --rest-min (5
// minutes, or less once nobody else has held a turn for 20 s) and takes them again. If it cannot have every turn, it
// takes one, measures beside whoever holds another, and every number so measured is marked CONTENDED with who that
// was. `--quiet-within 0` never waits for them, and `--shared` is the same: one ordinary turn, no hold of the others
// (on a box busy with other lanes, where no quiet is to be had). Measure a change there with `paired`.
//
// It boots an SF release build in a headed Chrome (after taking a GPU turn, engine/test/kit.mjs), pins the render scale
// (which also turns the dynamic resolution governor off and its shed quality steps back on), and measures a frame
// three ways, none of which writes a GPU timestamp of its own (on Metal those lose the device, pace-probe.ts):
//
//   burstMs     `engine.burst` (main.ts): whole frames drawn back to back with no refresh waited for, the screen's own
//               frames held meanwhile, timed until the GPU has done them all. A burst of 6 and one of 30 are timed and
//               the frame's time is the slope between them, which leaves out what a burst costs whatever its length
//               (`calibrate` measures that). It is what a frame costs at the device's own pace: the GPU's time where
//               the GPU is the slower (`burstCpuMs`, this thread's share, says when it is not). Chrome on a Mac cannot
//               be made to draw past the display's refresh (--disable-gpu-vsync and --disable-frame-rate-limit leave
//               rAF at 60 Hz here), so a frame shorter than a refresh is timed this way. The mean of two slopes.
//   intervalMs  the mean interval between drawn frames as the page runs (every refresh drawn): snapped to refreshes.
//   doneMs      from `queue.submit` to `onSubmittedWorkDone` of a frame as the page runs: the frame's time on the GPU
//               and in its queue. With frames queued it counts the queue too, so it is an upper bound.
//   clock       the page's own frame clock (main.ts): the march's span (beam to shade, with GTAO, GI, ReSTIR and split
//               reflections inside it), and GI, GTAO, TAA, clusters, dynamic shadows, clouds and froxels on their own.
//
// A part with no clock is costed by ablation: `engine.off` (main.ts) leaves it out by name, and the part's cost is the
// baseline's burstMs less the frame's without it. Baselines are taken again between every four parts and each part's
// delta is against the two baselines either side of it, three times over, so the GPU's drift under other work cancels.
//
// The hour and weather are the Quick Race menu's own first pick (racing/race-menu.ts `DEFAULT_SELECTION`: 10 PM, fog
// 0.1, dry), which is what a race is run in; --hour, --fog and --rain measure another (sunset is 18.25 and 0.1, the
// foggy dawn 6 and 0.75). Every race preset has fog, so the froxel fog is in every race frame.
//
// The cameras are stations on a rail: the chase camera of a real race (scripts/frame-ledger-rail.json, from Gate 2's
// run p-1), so a station is the view a racer has there, and the speed runs fly the same rail at set speeds.
//
// Experiments (--only, default all but `sizes`):
//   calibrate  bursts of 6 to 48 frames at one view, fitted as fixed + a frame x frames: what a burst itself costs
//   sweep   every station at every scale: burstMs = fixed + perMP x megapixels, fitted per station
//   ablate  every part left out in turn at --ablate-at (the first station gets every part, the others the dearer ones;
//           `station@scale` ablates at a scale of its own)
//   chain   --chain's parts left out one after another at the first station: steps that add up, and what is left
//   speed   the rail from 100 m at 0, 60, 120 and 240 km/h, as the page runs: what moving costs (sun tiles, world.update)
//   sizes   the scale sweep at other backbuffer sizes at one station: what follows the output's pixels, not the render's
//   march   (asked for by name) the march in parts at --march-at, at each of --march-scales: its passes frozen in turn
//           (`march.ablate`: the pass is not run and what it last wrote stays bound, so every later pass does the work
//           it did), then parts of shading compiled out in turn (`cut:<name>`, the SHADE_CUT bits of march-shade.ts,
//           swapped in through `march.reshade`). Each part's saving at two scales gives what it costs a megapixel.
//           --march-parts names fewer.
//   census  (asked for by name) the visibility rays counted, no clock involved: `engine.stepsBy` at every station and
//           each of --march-scales, as a frame traces them (the beam's head start, the flat fill) and as one plain ray
//           a pixel, sorted by how far off what they met is. Steps are what the trace's time is made of.
//   cars    the start grid held in the countdown (the world's tempo at 0): the race's cars in view, and the parts that draw them
//   paired  for each --paired switch at each --ablate-at station (at --ablate-scale): --pairs interleaved pairs, the page
//           as it is (A) then with the switch in `engine.off` (B), each a short and a long burst of the same lengths
//           twice. Both arms see the same contention, so the difference holds on a busy GPU: it reports the median of
//           the paired savings (A - B) with their range, and each arm's median. (Not in the default --only.)
//   race    60 s of a piloted race with a CPU profile of the main thread (CDP), self time by file, and each frame's
//           speed, overlay passes and doneMs
// Writes ledger.json (everything measured, with the conditions of each number) and ledger.md (the tables) into --out.
//   node scripts/frame-ledger.ts --report DIR/ledger.json     writes ledger.md again from a ledger already measured
//
// On a busy machine (--shared, --paired): a quiet GPU cannot be had while builds run and lanes queue, and holding every
// turn stalls them. `--shared` takes one ordinary turn (run it with ENGINE_TURNS=4), holds nobody else off, and gives
// up after two minutes without one (exit 75: do something else and come back). What still means something beside
// other work is a difference: `--paired <part>[,<part>...]` draws the same view with the part as shipped (A) and
// switched (B) in turn, A B A B, --pairs times (5), a burst of --paired-burst frames (30) each at each of
// --march-scales, and reports each arm's median, the median of the paired differences B - A and their range. Both
// arms see the same contention. A part is named as in `march`: a pass to freeze, `cut:<group>`, or a shipped cut's
// switch turned off (`wgsl:NEAR_PROBES=false`), for which B - A is what the cut saves.
//   ENGINE_TURNS=4 node scripts/frame-ledger.ts --dist DIR --shared --paired wgsl:NEAR_PROBES=false,wgsl:OCTANT_SKIP=false
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import type { Browser } from 'playwright'
import type { GpuPassBreakdown } from '../engine/page/gpu-frame-cost.ts'
import type { Gpu } from '../engine/probe/gpu.ts'
import type { ToolsApiDeps } from '../games/voxels-world/places/sf/main/tools-api.ts'
import type { PlainHost } from '../engine/player/serve.ts'
import type { GpuKit } from './frame-pace.ts'
import type { PilotStatus } from './race-pilot.ts'
import type { CpuProfile } from './stream-bench.ts'
import type { PageEngine } from './typescript/page-globals.ts'

/** A figure as the ledger keeps it: rounded, and null where nothing was measured. */
type Num = number | null
/** `fixedMs + perMP x megapixels`, fitted by least squares. */
interface Line { fixedMs: Num; perMP: Num }

/** scripts/frame-ledger-rail.json: a race's chase camera, `points` its x, y, z in turn every `stepM` metres, `atMs` when it was at each. */
interface Rail { source: string; course: string; stepM: number; points: number[]; atMs: number[] }
interface Eye { x: number; y: number; z: number; yaw: number; pitch: number }
/** Figures of the caller's own for each frame drawn (`begin`). */
type RowOf = (now: number) => number[]

/** What the page's frame clock said, ms (`marchReadings`: how many readings the march's is the median of). */
type Clock = Record<
  | 'march' | 'totalGpu' | 'marchVis' | 'marchShade' | 'gi' | 'giCascade' | 'giTrace' | 'giSvgf' | 'gtao' | 'taa' | 'cluster' | 'dynShadows'
  | 'volClouds' | 'froxelFog' | 'water' | 'heroMesh' | 'glow' | 'groundTrails' | 'windField' | 'brickSurface' | 'optics' | 'overlays', Num
> & { marchReadings: number }
/** Which parts were running, and how many lights two of them had. */
type Active = Record<'gi' | 'restir' | 'cluster' | 'dynShadows' | 'volClouds' | 'froxelFog' | 'skyLut', boolean> & Record<'restirLights' | 'lights', number>
interface Overlay { passes: number; stages: string[] }
/** The hour and weather drawn. */
interface Look { hour: Num; rain: Num; fog: Num; marchFog: Num; lights: Num; day: Num; cloud: Num }
type Laps = Record<string, Num>

/** The frames between the probe's `begin` and `end`, as the page ran. */
interface FrameFigures {
  frames: number
  intervalMean: Num
  intervalP50: Num
  intervalP95: Num
  doneP50: Num
  doneMean: Num
  doneP90: Num
  doneN: number
  cpuWorkMean: Num
  cpuWorkP95: Num
  laps: Laps
  clock: Clock
  gpuPassMs: GpuPassBreakdown | null
  active: Active
  overlay: Overlay
  scale: number
  /** Width and height drawn at, and of the canvas. */
  render: number[] | null
  canvas: number[]
  /** `engine.off`. */
  off: string[]
  rate: number
  shed: number
  look: Look
  sunDrew: number | null
  /** The caller's own row for each frame. */
  rows?: number[][]
  /** Metres along the rail at the end (the speed runs). */
  flownTo?: number | null
  world: { wanted: number; stale: number }
  faults: number
}
interface Reading extends FrameFigures { rows: number[][] }
/** One measurement (`measure`): the frames as the page ran, then the bursts. */
interface Measurement extends FrameFigures {
  burstMs: number
  burstMin: number
  burstCpuMs: number
  /** Two slopes in a row agreed, and how many were taken. */
  burstClean: boolean
  burstPairs: number
  /** Who else held a GPU turn. */
  contended?: string[]
  loadavg: Num
}

/** The probe in the page (`installLedgerProbe`). */
interface LedgerProbe {
  railAt(s: number): Eye
  stand(s: number | null): void
  fly(from: number, mps: number): void
  readonly flownTo: number | null
  begin(row?: RowOf): void
  end(): Reading
}
interface ProbeState {
  on: boolean
  submits: number
  seen: number
  lastAt: number
  gaps: number[]
  done: number[]
  laps: Float32Array<ArrayBuffer>[]
  march: number[]
  marchWas: number
  rows: number[][]
  pose: Eye | null
  fly: { from: number; mps: number; began: number; at: number } | null
  row: RowOf | null
}
declare global {
  /** The ledger's probe, once `installLedgerProbe` has run in the page. */
  var __ledger: LedgerProbe
}
/** The page's engine once the realm is entered (`main` waits for it), with what page-globals.ts does not name (the game's main/tools-api.ts). */
type LedgerEngine = PageEngine & {
  readonly gpu: Gpu
  readonly world: NonNullable<PageEngine['world']>
  readonly march: NonNullable<PageEngine['march']>
  readonly gtao: { readonly ms: number }
  readonly clusterLights: { readonly active: boolean; readonly count: number; readonly ms: number }
  readonly overlayPasses: ToolsApiDeps['overlayPasses']
}

interface Calibration { scale: number; station: string; rows: { frames: number; totalMs: Num; cpuTotalMs: Num }[]; fixedMs: Num; perFrameMs: Num; asRunIntervalMean: Num; slopeMs: Num; burstCpuMs: Num }
/** A station at a scale, over its repeats. */
interface SweepRow {
  station: string
  scale: number
  canvas: number[]
  render: number[] | null
  renderMP: Num
  outputMP: Num
  burstMs: Num
  burstSpread: Num
  burstMin: Num
  burstCpuMs: Num
  totalGpuMs: Num
  marchMs: Num
  marchSpread: Num
  intervalMean: Num
  doneP50: Num
  clock: Clock
  gpuPassMs: GpuPassBreakdown | null
  active: Active
  look: Look
  overlay: Overlay
  cpuWorkMs: Num
  laps: Laps
  contended: boolean
  /** Repeats whose slopes never agreed. */
  unsettled: number
  reps: { burstMs: Num; burstMin: Num; pairs: number; totalGpu: Num; march: Num; taa: Num; gi: Num; loadavg: Num }[]
  fit?: undefined
}
/** A station's lines through its scales: it follows that station's rows. */
interface FitRow { station: string; canvas: number[]; fit: { burst: Line; burstMin: Line; march: Line }; scale?: undefined }
type SweepRows = (SweepRow | FitRow)[]

/** A part left out: what that saves of the baselines either side of it. */
interface PartRow {
  at: string
  part: string
  burstDeltaMs: Num
  burstDeltaSpread: Num
  unsettled: number
  without: Num[]
  burstMinDeltaMs: Num
  marchDeltaMs: Num
  marchDeltaSpread: Num
  reps: Num[]
  contended: boolean
  ranWithout: Active
  overlayWithout: Overlay
  burstCpuMs: Num
}
interface Baseline {
  look: Look
  burstMs: Num
  burstSpread: Num
  burstMin: Num
  burstCpuMs: Num
  totalGpuMs: Num
  marchMs: Num
  intervalMean: Num
  clock: Clock
  gpuPassMs: GpuPassBreakdown | null
  active: Active
  overlay: Overlay
  render: number[] | null
  canvas: number[]
  cpuWorkMs: Num
  laps: Laps
  /** Every baseline's burst. */
  all: Num[]
  unsettled: number
  pairs: number[]
}
interface Ablation {
  at: string
  scale?: number
  /** The race's grid, held in the countdown (`cars`). */
  racing?: { state: string; rivals: number; rivalsOnStreet: number; cops: number }
  baseline: Baseline
  parts: PartRow[]
}
interface ChainStep { step: string; left: Num; stepSavesMs: Num; cumulativeSavesMs: Num; spread: Num; unsettled: number; burstCpuMs: Num }
interface Chain { at: string; scale: number; baseline: Baseline; steps: ChainStep[]; leftMs: Num }

/** A part of the march: what leaving it out saves at each scale, and the line through those. */
interface MarchPart { part: string; saved: Num[]; spread: Num[]; reps: Num[][]; fit: Line; contended: boolean; wrongPipeline: boolean; unsettled: number }
interface BudgetCheck { part: string; perMP: Num; ceilingPerMP: number; ok: boolean; reason?: string }
interface March {
  at: string
  scales: number[]
  shadeKey: string | null
  baseline: { scale: number; renderMP: Num; burstMs: Num; burstSpread: Num; burstMin: Num; n: number; all: Num[]; contended: boolean }[]
  baselineFit: Line
  look: Look
  active: Active
  parts: MarchPart[]
  budgets?: BudgetCheck[]
}
/** `--paired`: a part as shipped (`a`) and switched (`b`), each figure one a scale. */
interface PairedRow {
  part: string
  at: string
  scales: number[]
  renderMP: Num[]
  pairs: number
  frames: number
  a: Num[]
  b: Num[]
  diff: Num[]
  diffLeast: Num[]
  diffMost: Num[]
  diffs: Num[][]
  perMP: Num
  beside: string[]
  wrongPipeline: boolean
  /** Whether shading ran in tiles in each arm, where that is what the part switches. */
  aTiled?: boolean
  bTiled?: boolean
  loadavg: Num
  savesRange?: undefined
}
/** A paired switch as ledgers had it before `scales`: no run writes it now. */
interface PairedSwitch { at: string; switch: string; savesMedianMs: number; savesRange: number[]; aMedianMs: number; bMedianMs: number; pairs: number; loadavg: number; scales?: undefined }

/** The rays of a picture counted (tools-api.ts `stepsBy`; tools-surface.ts does not name `filled` and `bands`). `to` is metres, null for what JSON made of Infinity. */
interface StepCount extends Awaited<ReturnType<PageEngine['stepsBy']>> {
  filled: number
  bands: { to: number | 'sky' | null; share: number; mean: number; stepShare: number; filled: number }[]
}
interface SpeedRow {
  kmh: number
  rep: number
  flownToM: number
  frames: number
  intervalMean: Num
  intervalP95: Num
  doneP50: Num
  march: Num
  cpuWorkMean: Num
  cpuWorkP95: Num
  laps: Laps
  sunTilesAFrame: Num
  sunTileMs: Num
  contended?: string[]
}
interface RaceFigures extends FrameFigures { kmhMean: Num; kmhMax: number; bodiesMean: Num; contended?: string[]; pilot: PilotStatus | null }
interface ProfileLine { name: string; ms: number; perFrameMs: Num; share: Num }

/** Each experiment's figures, once it has run. */
interface Experiments {
  calibrate?: Calibration
  sweep?: SweepRows
  sizes?: SweepRows
  ablate?: Ablation[]
  cars?: Ablation
  chain?: Chain
  march?: March
  paired?: (PairedRow | PairedSwitch)[]
  census?: { station: string; scale: number; asDrawn: StepCount; plain: StepCount }[]
  speed?: SpeedRow[]
  raceLocked?: RaceFigures
  raceFree?: RaceFigures
  cpuProfile?: { seconds: Num; frames: number; note: string; files: ProfileLine[]; functions: ProfileLine[] }
}
/** What ledger.json holds. */
export interface Ledger {
  schema: string
  startedAt: string
  finishedAt?: string
  options: ReturnType<typeof parseLedgerArgs>
  rail: { source: string; stations: Record<string, number> }
  machine: { cpus: string | undefined; loadavg: Num[] }
  /** Whether the GPU was had alone, in words. */
  quiet?: string
  /** Who else held a GPU turn at any measurement. */
  contended: string[]
  /** Each stretch that every GPU turn was held for. */
  holds?: { heldS: number; at: string }[]
  page?: { userAgent: string; devicePixelRatio: number; screen: number[]; tier: string; preset: string | null; canTime: boolean }
  display?: { refreshMs: number }
  experiments: Experiments
  /** Why an experiment did not run, by its name. */
  failed?: Record<string, string>
  gpuFaults?: string[]
  error?: string
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const engine = join(root, 'engine')
const say = (s: string) => console.log(`frame-ledger: ${s}`)
/** Short and long burst frame counts. */
const BURST = [6, 30]
/** Metres along the rail of each station (the names are the brief's). */
const STATIONS: Record<string, number> = { start: 0, embarcadero: 240, tunnel: 1900, broadway: 4440 }
/** Every part `engine.off` leaves out, in the order measured. `gi+restir` shows the half-res G-buffer the two share. */
const PARTS = ['shade', 'refl', 'gi', 'restir', 'gi+restir', 'taa', 'froxelFog', 'far', 'lights', 'skyLut', 'dynShadows', 'volClouds', 'pieces', 'wheels', 'under', 'people', 'signs', 'water', 'grass', 'puffs', 'shedAll']
const CUTS: Record<string, number> = { floor: 1, normals: 2, tiles: 4, sunTaps: 8, night: 16, marks: 32, mirrors: 64, haze: 128, allButFloor: 254, penumbra: 256, sunTrace: 512 }
const SUN_CUT_BITS = CUTS.sunTaps | CUTS.penumbra | CUTS.sunTrace

/**
 * Resolves the default `--hour` for a ledger run. When `--paired` includes sun-dependent cuts
 * (`cut:sunTaps`, `cut:penumbra`, `cut:sunTrace`), defaults to daytime (`'14'`) unless `--hour` was explicitly passed.
 */
export function resolveDefaultHour(opt: { hour?: string; paired?: string }): string {
  if (opt.hour !== undefined) return opt.hour
  const pairedParts = (opt.paired ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  const needsDaylight = pairedParts.some((part) => {
    if (!part.startsWith('cut:')) return false
    const key = part.slice(4)
    const mask = CUTS[key] ?? Number(key)
    return Number.isFinite(mask) && (mask & SUN_CUT_BITS) !== 0
  })
  return needsDaylight ? '14' : '22'
}

export function parseLedgerArgs(argv = process.argv.slice(2)) {
  const { values: opt } = parseArgs({
    args: argv,
    options: {
      dist: { type: 'string' }, overlay: { type: 'boolean' }, out: { type: 'string', default: 'frame-ledger-out' }, only: { type: 'string', default: 'calibrate,sweep,chain,ablate,cars,race,speed,sizes' },
      size: { type: 'string', default: '1920x1080' }, sizes: { type: 'string', default: '1280x720,2560x1440,3440x1440' },
      scales: { type: 'string', default: '0.35,0.5,0.7,1' }, stations: { type: 'string', default: 'start,embarcadero,tunnel,broadway' },
      'ablate-at': { type: 'string', default: 'embarcadero,tunnel' }, 'quiet-within': { type: 'string', default: '1200' }, 'hold-min': { type: 'string', default: '15' }, 'rest-min': { type: 'string', default: '5' }, 'ablate-scale': { type: 'string', default: '0.5' }, names: { type: 'string' }, shared: { type: 'boolean' }, paired: { type: 'string' }, pairs: { type: 'string', default: '6' }, chain: { type: 'string', default: 'taa,froxelFog,far,pieces,people+signs+under+wheels+puffs+water+grass,lights,gi,shade' },
      reps: { type: 'string', default: '3' }, lock: { type: 'string', default: '31' },
      'march-at': { type: 'string', default: 'embarcadero' }, 'march-scales': { type: 'string', default: '0.5,0.8' }, 'march-parts': { type: 'string' },
      'budget-vis-per-mp': { type: 'string' }, 'budget-shade-per-mp': { type: 'string' },
      query: { type: 'string', default: '' }, course: { type: 'string', default: 'bay-to-broadway' }, hour: { type: 'string' }, fog: { type: 'string', default: '0.1' }, rain: { type: 'string', default: '0' }, report: { type: 'string' }, 'race-seconds': { type: 'string', default: '60' }, 'paired-burst': { type: 'string', default: '30' }, help: { type: 'boolean', short: 'h' },
    },
  })
  opt.hour = resolveDefaultHour(opt)
  return opt
}

// ── the report: ledger.md from ledger.json ──
/** Least squares of y on the columns of X (with a constant): returns the constant first. Solved by Gauss-Jordan on the normal equations. */
function regress(X: number[][], y: number[]) {
  const n = X[0].length + 1, A = Array.from({ length: n }, () => new Float64Array(n + 1))
  for (let r = 0; r < y.length; r++) { const row = [1, ...X[r]]; for (let i = 0; i < n; i++) { for (let j = 0; j < n; j++) A[i][j] += row[i] * row[j]; A[i][n] += row[i] * y[r] } }
  for (let i = 0; i < n; i++) {
    let p = i
    for (let k = i + 1; k < n; k++) if (Math.abs(A[k][i]) > Math.abs(A[p][i])) p = k
    ;[A[i], A[p]] = [A[p], A[i]]
    if (Math.abs(A[i][i]) < 1e-12) return null
    for (let k = 0; k < n; k++) if (k !== i) { const f = A[k][i] / A[i][i]; for (let j = i; j <= n; j++) A[k][j] -= f * A[i][j] }
  }
  return A.map((row, i) => row[n] / row[i])
}
export function renderLedger(l: Ledger): string {
  const x = l.experiments ?? {}, f = (v: Num | undefined, d = 2) => (v === null || v === undefined || !Number.isFinite(v) ? '-' : v.toFixed(d)), lines: string[] = []
  const C = (row: { contended?: boolean | string[] }) => (row.contended ? ' C' : '')
  lines.push(`# Frame-cost ledger`, '', `Measured ${l.startedAt} to ${l.finishedAt ?? '(not finished)'} by scripts/frame-ledger.ts. Hour ${l.options?.hour}, fog ${l.options?.fog}, rain ${l.options?.rain}. Page: tier ${l.page?.tier}, preset ${l.page?.preset}, DPR ${l.page?.devicePixelRatio}, ${l.page?.userAgent?.match(/Chrome\/[\d.]+/)?.[0] ?? ''}. Machine: ${l.machine?.cpus}, load average at start ${l.machine?.loadavg?.join(' / ')}.`, '', `Quiet GPU: ${l.quiet}.${l.contended?.length ? ` Rows marked C were measured beside: ${l.contended.join('; ')}.` : ''}`, '', 'All times are ms a frame. `burst` is `engine.burst`: whole frames back to back, timed until the GPU has done them, as the slope between a burst of 6 and one of 30 (the mean of two, then of the repeats; `spread` is the range of the repeats; `least` the least slope seen). A measurement repeats its bursts until two slopes in a row agree within 3%; `unsettled` counts those where none did in six tries, which is something else drawing on the GPU. `march` is the frame clock\'s span from the beam pass to the end of shading, which holds GTAO, GI, ReSTIR and the split reflections.', '')
  const rowsOf = (rows: SweepRows | undefined) => (rows ?? []).filter((r): r is SweepRow => r.scale !== undefined)
  if (x.calibrate) lines.push('## What a burst itself costs', '', `At ${x.calibrate.station}, scale ${x.calibrate.scale}: a burst of n frames took ${f(x.calibrate.fixedMs)} + ${f(x.calibrate.perFrameMs)} x n ms (bursts of 6, 12, 24 and 48, ${l.options.reps} times). The slope between a burst of 6 and one of 30 gave ${f(x.calibrate.slopeMs)} ms a frame, of which this thread ${f(x.calibrate.burstCpuMs)}; the page as it runs drew a frame every ${f(x.calibrate.asRunIntervalMean)} ms.`, '')
  for (const [title, rows] of [['Scale sweep', x.sweep], ['Other backbuffer sizes (embarcadero)', x.sizes]] as const) {
    if (!rows?.length) continue
    lines.push(`## ${title}`, '', '| station | canvas | scale | render MP | burst | spread | least | burst cpu | total GPU | march | TAA | GI | GTAO | clouds | dyn shadows | interval as run | cpu work as run |', '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|')
    for (const r of rowsOf(rows)) lines.push(`| ${r.station}${C(r)} | ${r.canvas.join('x')} | ${r.scale} | ${f(r.renderMP)} | ${f(r.burstMs)} | ${f(r.burstSpread)} | ${f(r.burstMin)} | ${f(r.burstCpuMs)} | ${f(r.totalGpuMs ?? r.gpuPassMs?.totalGpuMs)} | ${f(r.marchMs)} | ${f(r.clock.taa)} | ${f(r.clock.gi)} | ${f(r.clock.gtao)} | ${f(r.clock.volClouds)} | ${f(r.clock.dynShadows)} | ${f(r.intervalMean, 1)} | ${f(r.cpuWorkMs)} |`)
    const passRows = rowsOf(rows).filter((r) => r.gpuPassMs)
    if (passRows.length) {
      lines.push('', `### ${title} — Per-pass GPU breakdown (ms)`, '', '| station | scale | mode | total GPU | marchVis | marchShade | gtao | froxelFog | volClouds | water | heroMesh | glow | taa | groundTrails | windField | brickSurface | optics | overlays | gi | restir | dynShadows | other |', '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|')
      for (const r of passRows) {
        const gp = r.gpuPassMs!
        lines.push(`| ${r.station}${C(r)} | ${r.scale} | ${gp.mode ?? '-'} | ${f(gp.totalGpuMs)} | ${f(gp.marchVis)} | ${f(gp.marchShade)} | ${f(gp.gtao)} | ${f(gp.froxelFog)} | ${f(gp.volClouds)} | ${f(gp.water)} | ${f(gp.heroMesh)} | ${f(gp.glow)} | ${f(gp.taa)} | ${f(gp.groundTrails)} | ${f(gp.windField)} | ${f(gp.brickSurface)} | ${f(gp.optics)} | ${f(gp.overlays)} | ${f(gp.gi)} | ${f(gp.restir)} | ${f(gp.dynShadows)} | ${f(gp.other)} |`)
      }
    }
    lines.push('', '| station | canvas | burst = fixed + per render MP | least burst = fixed + per MP | march = fixed + per MP |', '|---|---|---|---|---|')
    for (const r of rows.filter((r) => r.fit) as FitRow[]) lines.push(`| ${r.station} | ${r.canvas.join('x')} | ${f(r.fit.burst.fixedMs)} + ${f(r.fit.burst.perMP)} x MP | ${f(r.fit.burstMin.fixedMs)} + ${f(r.fit.burstMin.perMP)} x MP | ${f(r.fit.march.fixedMs)} + ${f(r.fit.march.perMP)} x MP |`)
    lines.push('')
  }
  // Render pixels against output pixels: one station at every canvas size and scale.
  const emb = [...rowsOf(x.sweep).filter((r) => r.station === 'embarcadero'), ...rowsOf(x.sizes)]
  if (new Set(emb.map((r) => r.canvas.join('x'))).size >= 2) {
    const fitOf = (key: (r: SweepRow) => Num) => regress(emb.map((r) => [r.renderMP!, r.outputMP!]), emb.map((r) => key(r)!))
    const b = fitOf((r) => r.burstMs), m = fitOf((r) => r.burstMin), t = regress(emb.map((r) => [r.outputMP!]), emb.map((r) => r.clock.taa ?? 0))
    lines.push('## Render pixels against output pixels (embarcadero, every canvas size and scale)', '', `Least squares over ${emb.length} rows: burst = fixed + a x render MP + b x output MP.`, '', '| figure | fixed | per render MP | per output MP |', '|---|---|---|---|')
    if (b) lines.push(`| burst | ${f(b[0])} | ${f(b[1])} | ${f(b[2])} |`)
    if (m) lines.push(`| least burst | ${f(m[0])} | ${f(m[1])} | ${f(m[2])} |`)
    if (t) lines.push(`| TAA clock | ${f(t[0])} | - | ${f(t[1])} |`)
    lines.push('')
  }
  for (const a of [...(x.ablate ?? []), ...(x.cars ? [x.cars] : [])]) {
    const b = a.baseline
    const passSummary = b.gpuPassMs ? ` Per-pass GPU (${b.gpuPassMs.mode ?? '-'}, total ${f(b.gpuPassMs.totalGpuMs)} ms): ${Object.entries(b.gpuPassMs).filter(([k, v]) => typeof v === 'number' && v > 0 && k !== 'totalGpuMs' && k !== 'marchMs' && k !== 'spanMs' && k !== 'stampedPasses').map(([k, v]) => `${k} ${f(v)}`).join(', ') || 'none'}.` : ''
    lines.push(`## Parts left out at ${a.at}${a.scale ? `, scale ${a.scale}` : ''}${a.racing ? ` (the grid held: ${a.racing.rivalsOnStreet} rivals, ${a.racing.cops} police)` : ''}`, '', `Baseline: burst ${f(b.burstMs)} ms (spread ${f(b.burstSpread)} over ${b.all.length} baselines${b.unsettled ? `, ${b.unsettled} of them unsettled` : ''}, this thread ${f(b.burstCpuMs)}), total GPU ${f(b.totalGpuMs ?? b.gpuPassMs?.totalGpuMs)}, march ${f(b.marchMs)}, at ${b.render?.join('x') ?? '?'} of ${b.canvas.join('x')}${b.look ? `, hour ${b.look.hour}, fog ${b.look.fog}, lights ${b.look.lights}` : ''}. Clock: ${Object.entries(b.clock).map(([k, v]) => `${k} ${f(v)}`).join(', ')}.${passSummary} Running: ${Object.entries(b.active).filter(([, v]) => v).map(([k, v]) => (v === true ? k : `${k} ${v}`)).join(', ')}. Overlay stages: ${b.overlay.stages.join(', ') || 'none'}.`, '', '| part left out | burst saved | spread | each repeat | march span saved | unsettled | this thread a frame without it |', '|---|---|---|---|---|---|---|')
    for (const p of [...a.parts].sort((p, q) => q.burstDeltaMs! - p.burstDeltaMs!)) lines.push(`| ${p.part}${C(p)} | ${f(p.burstDeltaMs)} | ${f(p.burstDeltaSpread)} | ${p.reps.map((v) => f(v)).join(', ')} | ${f(p.marchDeltaMs)} | ${p.unsettled ?? '-'} | ${f(p.burstCpuMs)} |`)
    lines.push('')
  }
  if (x.march) {
    const m = x.march
    lines.push(`## The march in parts at ${m.at}`, '', `Baseline: ${m.baseline.map((b) => `${f(b.burstMs)} ms at scale ${b.scale} (${f(b.renderMP)} MP, spread ${f(b.burstSpread)} over ${b.n})`).join(', ')}; ${f(m.baselineFit.fixedMs)} + ${f(m.baselineFit.perMP)} x MP. A frozen pass is not run and what it last wrote stays bound, so the passes after it do the work they did; a \`cut:\` part is compiled out of the shading (march-shade.ts \`SHADE_CUT\`). Saved = fixed + per MP x render megapixels, from the two scales.`, '', `| part | ${m.scales.map((s) => `saved at ${s}`).join(' | ')} | spread | fixed | per render MP | share of the frame's per-MP cost |`, `|---|${m.scales.map(() => '---|').join('')}---|---|---|---|`)
    for (const p of m.parts) lines.push(`| ${p.part}${p.contended ? ' C' : ''}${p.wrongPipeline ? ' (another pipeline drew)' : ''} | ${p.saved.map((v) => f(v)).join(' | ')} | ${p.spread.map((v) => f(v)).join(', ')} | ${f(p.fit.fixedMs)} | ${f(p.fit.perMP)} | ${f((100 * p.fit.perMP!) / m.baselineFit.perMP!, 0)}% |`)
    lines.push('')
  }
  const pairedParts = (x.paired ?? []).filter((p): p is PairedRow => Array.isArray(p?.scales))
  if (pairedParts.length) {
    const p0 = pairedParts[0]
    lines.push(`## Paired: each part as shipped (A) and switched (B) in turn at ${p0.at}`, '', `One page, one ordinary GPU turn, other work drawing beside it (${l.quiet}). A B A B, ${p0.pairs} pairs, a burst of ${p0.frames} frames each. A time alone says little here; the difference B - A is of two bursts seconds apart under the same load. For a shipped cut's switch turned off (\`wgsl:...=false\`), B - A is what the cut saves.`, '', '| part | scale | render MP | A median | B median | B - A median | least to most | a megapixel |', '|---|---|---|---|---|---|---|---|')
    for (const p of pairedParts) for (const [i, scale] of p.scales.entries()) {
      const tiledNote = typeof p.aTiled === 'boolean' && typeof p.bTiled === 'boolean' ? ` (tiled A=${p.aTiled ? 'on' : 'off'}, B=${p.bTiled ? 'on' : 'off'})` : ''
      lines.push(`| ${i ? '' : `\`${p.part}\`${tiledNote}${p.wrongPipeline ? ' (another pipeline drew)' : ''}`} | ${scale} | ${f(p.renderMP?.[i])} | ${f(p.a?.[i])} | ${f(p.b?.[i])} | ${f(p.diff?.[i])} | ${f(p.diffLeast?.[i])} to ${f(p.diffMost?.[i])} | ${i === p.scales.length - 1 ? f(p.perMP) : ''} |`)
    }
    lines.push('')
  }
  for (const c of x.census ?? []) {
    lines.push(`## Visibility rays at ${c.station}, scale ${c.scale} (${c.asDrawn.size.join('x')})`, '', `As a frame traces them: ${f(c.asDrawn.mean)} steps a pixel (95% of pixels at most ${c.asDrawn.p95}, the most ${c.asDrawn.most}); the flat fill answered ${f(100 * c.asDrawn.filled, 1)}% of pixels without a ray. One plain ray a pixel, no beam: ${f(c.plain.mean)} steps (95% at most ${c.plain.p95}, the most ${c.plain.most}).`, '', '| what the ray met, up to | share of pixels | steps a pixel as drawn | share of all steps | filled without a ray | steps, one plain ray |', '|---|---|---|---|---|---|')
    for (const [k, b] of c.asDrawn.bands.entries()) lines.push(`| ${b.to === 'sky' ? 'the sky' : b.to === null || b.to === Infinity ? 'further' : `${b.to} m`} | ${f(100 * b.share, 1)}% | ${f(b.mean, 1)} | ${f(100 * b.stepShare, 1)}% | ${f(100 * b.filled, 1)}% | ${f(c.plain.bands[k].mean, 1)} |`)
    lines.push('')
  }
  if (x.chain) {
    const c = x.chain
    lines.push(`## The chain at ${c.at}, scale ${c.scale}: parts left out one after another`, '', `Baseline ${f(c.baseline.burstMs)} ms (spread ${f(c.baseline.burstSpread)}). A part alone overlaps the others, so the savings above do not add up; these steps do. What is left after the last step is what no switch leaves out: the visibility trace, GTAO, the last pass and the frame's own overhead.`, '', '| then without | saves | left | spread of the cumulative saving | this thread a frame |', '|---|---|---|---|---|')
    for (const r of c.steps) lines.push(`| ${r.step} | ${f(r.stepSavesMs)} | ${f(r.left)} | ${f(r.spread)} | ${f(r.burstCpuMs)} |`)
    lines.push('')
  }
  if (x.speed?.length) {
    lines.push('## Speed (the rail from 100 m, scale 0.5, as the page runs)', '', '| km/h | repeat | frames | interval mean | interval p95 | march | cpu work mean | p95 | steer | street | update | tend | draw | sun tiles a frame | ms a tile |', '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|')
    for (const r of x.speed) lines.push(`| ${r.kmh}${C(r)} | ${r.rep + 1} | ${r.frames} | ${f(r.intervalMean, 1)} | ${f(r.intervalP95, 1)} | ${f(r.march)} | ${f(r.cpuWorkMean)} | ${f(r.cpuWorkP95)} | ${f(r.laps.steer)} | ${f(r.laps.street)} | ${f(r.laps.update)} | ${f(r.laps.tend)} | ${f(r.laps.draw)} | ${f(r.sunTilesAFrame)} | ${f(r.sunTileMs)} |`)
    lines.push('')
  }
  for (const key of ['raceLocked', 'raceFree'] as const) {
    const r = x[key]
    if (!r) continue
    lines.push(`## The piloted race, ${key === 'raceFree' ? 'every refresh drawn' : `locked at ${l.options.lock} fps`}${r.contended ? ' (C)' : ''}`, '', `${r.frames} frames at ${f(r.kmhMean, 0)} km/h mean (top ${r.kmhMax}), ${f(r.bodiesMean, 0)} bodies, scale ${r.scale}, ${r.render?.join('x')} of ${r.canvas.join('x')}. Interval mean ${f(r.intervalMean, 1)}, p50 ${f(r.intervalP50, 1)}, p95 ${f(r.intervalP95, 1)}; submit to done p50 ${f(r.doneP50, 1)}, p90 ${f(r.doneP90, 1)}; march ${f(r.clock.march)}; this thread's work ${f(r.cpuWorkMean)} (p95 ${f(r.cpuWorkP95)}).`, '', `Laps, mean: ${Object.entries(r.laps).map(([k, v]) => `${k} ${f(v)}`).join(', ')}.`, '')
  }
  if (x.cpuProfile) {
    lines.push('## The main thread in the race (CDP profile, self time)', '', `${x.cpuProfile.seconds} s, ${x.cpuProfile.frames} frames. ${x.cpuProfile.note}.`, '', '| file | ms a frame | share |', '|---|---|---|')
    for (const r of x.cpuProfile.files.slice(0, 24)) lines.push(`| ${r.name} | ${f(r.perFrameMs)} | ${Math.round(r.share! * 100)}% |`)
    lines.push('', '| function | ms a frame | share |', '|---|---|---|')
    for (const r of x.cpuProfile.functions.slice(0, 24)) lines.push(`| ${r.name} | ${f(r.perFrameMs)} | ${Math.round(r.share! * 100)}% |`)
    lines.push('')
  }
  const pairedSwitches = (x.paired ?? []).filter((r): r is PairedSwitch => Array.isArray(r?.savesRange))
  if (pairedSwitches.length) {
    lines.push('## Paired switches (A: the page as it is, B: with the switch; interleaved in one page, on a shared GPU)', '', '| station | switch | saves (median of pairs) | range | A median | B median | pairs | load average |', '|---|---|---|---|---|---|---|---|')
    for (const r of pairedSwitches) lines.push(`| ${r.at} | ${r.switch} | ${r.savesMedianMs} | ${r.savesRange.join(' to ')} | ${r.aMedianMs} | ${r.bMedianMs} | ${r.pairs} | ${r.loadavg} |`)
    lines.push('')
  }
  if (l.failed) lines.push('## Not measured', '', ...Object.entries(l.failed).map(([k, v]) => `- ${k}: ${v}`), '')
  if (l.gpuFaults?.length) lines.push('## GPU faults', '', ...l.gpuFaults.map((g) => `- ${g}`), '')
  return `${lines.join('\n')}\n`
}

// ── page side ──
/** Installs the probe: the frame's submit wrapped (doneMs), a tick a refresh (intervals, laps, the clock's readings), the rail. */
function installLedgerProbe(rail: Rail) {
  const e = globalThis.engine as LedgerEngine
  if (globalThis.__ledger) return
  const q = e.gpu.device.queue, submit = q.submit.bind(q)
  const LAPS = ['steer', 'fallOn', 'street', 'update', 'spoil', 'step', 'tend', 'draw', 'present']
  const L: ProbeState = { on: false, submits: 0, seen: 0, lastAt: 0, gaps: [], done: [], laps: [], march: [], marchWas: NaN, rows: [], pose: null, fly: null, row: null }
  q.submit = (buffers) => {
    submit(buffers)
    L.submits++
    if (!L.on) return
    const t = performance.now()
    void q.onSubmittedWorkDone().then(() => { if (L.on) L.done.push(performance.now() - t) })
  }
  const n = rail.atMs.length, P = rail.points, STEP = rail.stepM
  /** The rail's eye `s` metres along, with the heading and slope of the rail there. */
  const railAt = (s: number) => {
    const f = Math.max(0, Math.min(n - 1.001, s / STEP)), i = Math.floor(f), u = f - i
    const a = Math.max(0, i - 2), b = Math.min(n - 1, i + 3)
    const dx = P[3 * b] - P[3 * a], dy = P[3 * b + 1] - P[3 * a + 1], dz = P[3 * b + 2] - P[3 * a + 2], run = Math.hypot(dx, dz) || 1
    return { x: P[3 * i] + (P[3 * i + 3] - P[3 * i]) * u, y: P[3 * i + 1] + (P[3 * i + 4] - P[3 * i + 1]) * u, z: P[3 * i + 2] + (P[3 * i + 5] - P[3 * i + 2]) * u, yaw: Math.atan2(dx, -dz), pitch: Math.atan2(dy, run) - 0.08 }
  }
  const tick = (now: number) => {
    requestAnimationFrame(tick)
    if (L.fly) { const f = L.fly, s = f.from + ((performance.now() - f.began) / 1000) * f.mps; L.pose = railAt(s); f.at = s }
    // A free eye is held where the station or the rail puts it (the page moves it only by keys).
    if (L.pose && !e.alive?.riding) Object.assign(e.pose, L.pose)
    if (L.submits === L.seen) return
    L.seen = L.submits
    if (!L.on) { L.lastAt = now; return }
    if (L.lastAt) L.gaps.push(now - L.lastAt)
    L.lastAt = now
    const laps = e.laps, row = new Float32Array(LAPS.length)
    for (let k = 0; k < LAPS.length; k++) row[k] = laps[LAPS[k]] ?? 0
    L.laps.push(row)
    // The march's span as the clock last read it: `engine.gpuMs` is smoothed (a tenth of each new reading), so the
    // reading itself is the last value plus ten times the step it made.
    const smoothed = e.gpuMs
    if (smoothed !== L.marchWas) { if (Number.isFinite(L.marchWas)) L.march.push(L.marchWas + (smoothed - L.marchWas) / 0.1); L.marchWas = smoothed }
    if (L.row) L.rows.push(L.row(now))
  }
  requestAnimationFrame(tick)
  const mid = (a: number[]) => { if (!a.length) return null; const s = Array.from(a).sort((x, y) => x - y); return s[s.length >> 1] }
  const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null)
  const pct = (a: number[], p: number) => { if (!a.length) return null; const s = Array.from(a).sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * p))] }
  /** The picture's canvas: the largest on the page (the HUD has small ones of its own). */
  const canvasSize = () => { let best = [0, 0]; for (const c of document.querySelectorAll('canvas')) if (c.width * c.height > best[0] * best[1]) best = [c.width, c.height]; return best }
  const r3 = (v: Num | undefined) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 1000) / 1000)
  globalThis.__ledger = {
    railAt,
    /** Frees the eye and stands it at a station (metres along the rail), or null to let it go. */
    stand(s: number | null) { if (s === null) { L.pose = null; L.fly = null; return } if (e.me?.on) e.me.walk(false); L.fly = null; L.pose = railAt(s); Object.assign(e.pose, L.pose) },
    /** Flies the rail from `from` metres at `mps` metres a second. */
    fly(from: number, mps: number) { if (e.me?.on) e.me.walk(false); L.fly = { from, mps, began: performance.now(), at: from } },
    get flownTo() { return L.fly?.at ?? null },
    begin(row?: RowOf) { L.gaps.length = 0; L.done.length = 0; L.laps.length = 0; L.march.length = 0; L.marchWas = e.gpuMs; L.rows = []; L.row = row ?? null; L.lastAt = 0; L.on = true },
    end(): Reading {
      L.on = false
      const laps: Record<string, number | null> = {}
      LAPS.forEach((name, k) => { laps[name] = r3(mean(L.laps.map((r) => r[k]))) })
      const work = L.laps.map((r) => r[0] + r[1] + r[2] + r[3] + r[4] + r[5] + r[6] + r[7] - r[8])
      const t = e.taa.stats?.(), g = e.gpu, gp = e.gpuPassMs ?? null
      return {
        frames: L.gaps.length + 1, intervalMean: r3(mean(L.gaps)), intervalP50: r3(mid(L.gaps)), intervalP95: r3(pct(L.gaps, 0.95)),
        doneP50: r3(mid(L.done)), doneMean: r3(mean(L.done)), doneP90: r3(pct(L.done, 0.9)), doneN: L.done.length,
        cpuWorkMean: r3(mean(work)), cpuWorkP95: r3(pct(work, 0.95)), laps,
        clock: {
          march: r3(mid(L.march)), marchReadings: L.march.length, totalGpu: r3(gp?.totalGpuMs ?? e.totalGpuMs ?? null),
          marchVis: r3(gp?.marchVis ?? null), marchShade: r3(gp?.marchShade ?? null),
          gi: r3(e.gi.ms), giCascade: r3(e.gi.cascadeMs), giTrace: r3(e.gi.traceMs), giSvgf: r3(e.gi.svgfMs),
          gtao: r3(e.gtao.ms), taa: r3(e.taa.ms), cluster: r3(e.clusterLights.ms), dynShadows: r3(e.dynShadows.ms),
          volClouds: r3(e.volClouds.ms), froxelFog: r3(e.froxelFog.ms),
          water: r3(gp?.water ?? null), heroMesh: r3(gp?.heroMesh ?? null), glow: r3(gp?.glow ?? null),
          groundTrails: r3(gp?.groundTrails ?? null), windField: r3(gp?.windField ?? null),
          brickSurface: r3(gp?.brickSurface ?? null), optics: r3(gp?.optics ?? null), overlays: r3(gp?.overlays ?? null),
        },
        gpuPassMs: gp,
        active: { gi: e.gi.active, restir: e.restir.active, restirLights: e.restir.lights, cluster: e.clusterLights.active, lights: e.clusterLights.count, dynShadows: e.dynShadows.active, volClouds: e.volClouds.active, froxelFog: e.froxelFog.active, skyLut: e.skyLut.active },
        overlay: { passes: e.overlayPasses.passes, stages: e.overlayPasses.stages },
        scale: e.scale, render: t?.renderSize ? Array.from(t.renderSize) : null, canvas: canvasSize(),
        off: Array.from(e.off), rate: e.perf.rate, shed: e.governor.shed, look: { hour: e.hour, rain: r3(e.rain), fog: r3(e.fog), marchFog: r3(e.march.fog), lights: r3(e.march.lights), day: r3(e.march.day), cloud: r3(e.march.cloud) }, sunDrew: e.sunRoom?.drew ?? null, rows: L.rows,
        world: { wanted: e.world.stats.wanted, stale: e.world.stats.stale }, faults: (g.faults ?? []).length,
      }
    },
  }
}

// ── node side ──
async function main() {
  const opt = parseLedgerArgs()
  if (opt.help) { console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).map((l) => l.slice(3)).join('\n')); return 0 }
  const only = new Set(opt.paired ? ['paired', ...(opt.only.includes('census') && opt.only !== 'calibrate,sweep,chain,ablate,cars,race,speed,sizes' ? ['census'] : [])] : opt.only.split(',').filter(Boolean))
  const requestedBudgets = ([
    ['vis', opt['budget-vis-per-mp']],
    ['shade', opt['budget-shade-per-mp']],
  ] as [part: string, ceiling: string | undefined][]).filter(([, v]) => v !== undefined)
  if (requestedBudgets.length && !opt.report) {
    for (const [partName, rawCeiling] of requestedBudgets) {
      const ceiling = Number(rawCeiling)
      if (!Number.isFinite(ceiling) || ceiling <= 0) {
        say(`FAIL: invalid --budget-${partName}-per-mp value ${JSON.stringify(rawCeiling)} (expected positive ms/MP number)`)
        return 1
      }
    }
    if (!only.has('march')) {
      say(`FAIL: ${requestedBudgets.map(([p]) => `--budget-${p}-per-mp`).join(', ')} requested without --only march; refusing to pass unmeasured`)
      return 1
    }
  }
  if (opt.report) {
    const path = resolve(opt.report)
    writeFileSync(join(dirname(path), 'ledger.md'), renderLedger(JSON.parse(readFileSync(path, 'utf8'))))
    say(`wrote ${join(dirname(path), 'ledger.md')}`)
    return 0
  }
  const REPS = Number(opt.reps), LOCK = Number(opt.lock)
  const out = resolve(opt.out)
  mkdirSync(out, { recursive: true })
  const rail: Rail = JSON.parse(readFileSync(join(root, 'scripts', 'frame-ledger-rail.json'), 'utf8'))
  const { installRacePilot }: typeof import('./race-pilot.ts') = await import(join(root, 'scripts', 'race-pilot.ts'))
  const kit: GpuKit = await import(join(engine, 'test', 'kit.mjs'))
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
  // (A null, a figure that was not measured, adds as 0 here, in `spread` and in `fit`.)
  const mean = (a: readonly Num[]) => a.reduce((x: number, y) => x + y!, 0) / a.length
  const spread = (a: readonly Num[]) => Math.max(...a as number[]) - Math.min(...a as number[])
  const r2 = (v: Num | undefined) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 100) / 100)
  /** Whoever else holds a GPU turn now (another lane drawing): a run beside one is CONTENDED. */
  const others = () => kit.holders().filter((h) => h.pid !== process.pid).map((h) => `pid ${h.pid} ${String(h.what).slice(0, 80)}`)

const ledger: Ledger = { schema: 'voxelwright.frame-ledger/1', startedAt: new Date().toISOString(), options: opt, rail: { source: rail.source, stations: STATIONS }, machine: { cpus: os.cpus()[0]?.model, loadavg: os.loadavg().map(r2) }, contended: [], experiments: {} }
const save = () => { writeFileSync(join(out, 'ledger.json'), `${JSON.stringify(ledger, null, 1)}\n`); writeFileSync(join(out, 'ledger.md'), renderLedger(ledger)) }

let back = () => {}, stopServer = () => {}, browser: Browser | null = null, quietBack: (() => void) | null = null, heldSince = 0
const HOLD_MS = Number(opt['hold-min']) * 60_000, REST_MS = Number(opt['rest-min']) * 60_000
// (A runner that has gone on for an hour and a half has gone wrong: it ends, and its turns with it.)
setTimeout(() => { console.error('frame-ledger: still running after 90 minutes: ending'); process.exit(3) }, 90 * 60_000).unref()
const within = opt.shared ? 0 : Number(opt['quiet-within']) * 1000
try {
  // Every GPU turn, if they can be had, asked for before the page is opened: one that waits for every turn is let
  // through by those waiting for one (kit.mjs `turn` stands aside), where a plain wait for a turn among several lanes
  // can go twenty minutes unanswered. Failing that, one turn, and the numbers are marked CONTENDED.
  if (within > 0 && !opt.shared) {
    say(`waiting up to ${opt['quiet-within']} s for every GPU turn (held now by: ${others().join('; ') || 'nobody'})`)
    quietBack = await kit.quiet({ within, maxMs: HOLD_MS + 5 * 60_000 })
  }
  if (opt.shared) {
    // One ordinary turn, or none: two minutes is as long as a lane waits for the GPU.
    const got = await Promise.race([kit.turn({ maxMs: 40 * 60_000 }), new Promise<null>((done) => setTimeout(() => done(null), 120_000))])
    if (!got) { console.error(`frame-ledger: no GPU turn within two minutes (held by: ${others().join('; ') || 'nobody'}): nothing measured`); process.exit(75) }
    back = got
  } else if (!quietBack) back = await kit.turn({ maxMs: 3 * 3600 * 1000 })
  heldSince = Date.now()
  ledger.quiet = opt.shared ? 'not asked for (--shared): one ordinary turn, beside whoever else drew; only paired differences mean anything' : quietBack ? `every GPU turn was held while measuring, in stretches of at most ${opt['hold-min']} min with ${opt['rest-min']} min between` : `not had${within > 0 ? ` in ${opt['quiet-within']} s` : ' (not asked for)'}`
  say(`quiet: ${ledger.quiet}`)
  const { resolveSfDist }: typeof import('../engine/studio/game-hub.ts') = await import(join(engine, 'studio', 'game-hub.ts'))
  const dist = await resolveSfDist(opt.dist, engine)
  // (test/sf-overlay.mjs is JavaScript: this is what is used of either server.)
  const site: Pick<PlainHost, 'url' | 'stop'> = opt.overlay
    ? await (await import(join(engine, 'test', 'sf-overlay.mjs'))).overlay(dist, engine)
    : await (await import(join(engine, 'player', 'serve.ts'))).plain(dist, '127.0.0.1', 0)
  stopServer = site.stop
  const [vw, vh] = opt.size.split('x').map(Number)
  browser = await kit.launchChrome({ ...kit.CHROME, headless: false })
  const context = await browser.newContext({ viewport: { width: vw, height: vh }, deviceScaleFactor: 1 })
  const page = await context.newPage()
  page.on('pageerror', (e) => say(`page error: ${e.message}`))
  const address = `${site.url}/sf/index.html?hour=${opt.hour}&rain=${opt.rain}&fog=${opt.fog}&rest=0&headless=1&mode=performance${opt.query ? `&${opt.query}` : ''}`
  say(`opening ${address}`)
  await page.goto(address, { waitUntil: 'domcontentloaded', timeout: 120_000 })
  await page.waitForFunction(() => document.documentElement?.dataset?.failed === '1' || (globalThis.engine?.seen?.whole > 0 && globalThis.engine.explore), null, { timeout: 300_000 })
  if (await page.evaluate(() => globalThis.engine.explore!.state !== 'in')) await page.evaluate(() => globalThis.engine.explore!.go())
  await page.waitForFunction(() => globalThis.engine.explore?.state === 'in' && globalThis.engine.me?.feet, null, { timeout: 180_000 })
  await page.evaluate(installLedgerProbe, rail)
  // (The page's `graphics` has no `get`, so `preset` is what is read.)
  ledger.page = await page.evaluate(() => ({ userAgent: navigator.userAgent, devicePixelRatio, screen: [screen.width, screen.height], tier: globalThis.engine.perf.tier, preset: (globalThis.engine.graphics as { get?(): string } | undefined)?.get?.() ?? globalThis.engine.graphics?.preset ?? null, canTime: globalThis.engine.gpu!.canTime }))
  ledger.display = await page.evaluate(() => new Promise<{ refreshMs: number }>((done) => { const d: number[] = []; let last = 0; const t = (now: number) => { if (last) d.push(now - last); last = now; if (d.length < 90) requestAnimationFrame(t); else { d.sort((a, b) => a - b); done({ refreshMs: Math.round(d[45] * 100) / 100 }) } }; requestAnimationFrame(t) }))
  say(`page ${JSON.stringify(ledger.page)}, display ${JSON.stringify(ledger.display)}`)

  const settle = async (limitMs = 60_000) => page.waitForFunction(() => { const e = globalThis.engine as LedgerEngine, s = e.world.stats; return s.wanted === 0 && s.stale === 0 && (e.march.sun.undrawn ?? 0) === 0 }, null, { timeout: limitMs }).then(() => true, () => false)
  const setOff = (names: string[]) => page.evaluate((names) => { const off = globalThis.engine.off; for (const n of Array.from(off)) off.delete(n); for (const n of names) off.add(n) }, names)
  /** One measurement at the view and settings the page has now: `wait` ms of frames as the page runs (the clock, the laps, the intervals), then three bursts. */
  const measure = async ({ wait = 1500, rows = false }: { wait?: number; rows?: boolean } = {}) => {
    await page.evaluate(() => { globalThis.engine.perf.rate = 0 })
    await sleep(400)
    await page.evaluate(() => globalThis.__ledger.begin())
    await sleep(wait)
    // (Whole once its bursts are in, below.)
    const m = await page.evaluate(() => globalThis.__ledger.end()) as Measurement
    if (!rows) delete m.rows
    // Pairs of a short and a long burst: a frame's time is the slope between them, which leaves out what a burst
    // costs whatever its length (`calibrate`). Something else drawing on the GPU for a second makes one slope wild
    // (a quiet GPU repeats within a few tenths of a ms), so pairs are taken until two in a row agree within 3%, six at
    // most: the frame's time is the mean of those two, and `burstClean` says whether any two agreed.
    const slopes: number[] = [], cpus: number[] = []
    let agreed: number | null = null
    for (let i = 0; i < 6 && agreed === null; i++) {
      const [a, b] = await page.evaluate(async ([n1, n2]: number[]) => { const e = globalThis.engine; return [await e.burst(n1), await e.burst(n2)] }, BURST)
      // A lost device returns its bursts at once (main.ts `burst`): that is a fault to report, not a 0 ms frame (#704).
      if (a.lost || b.lost) throw new Error(`the GPU device was lost: ${a.lost || b.lost}`)
      const slope = (b.ms * b.frames - a.ms * a.frames) / (b.frames - a.frames), prev = slopes.at(-1)
      if (prev !== undefined && Math.abs(slope - prev) <= Math.max(0.5, 0.03 * Math.min(slope, prev))) agreed = (slope + prev) / 2
      slopes.push(slope); cpus.push(b.cpuMs)
    }
    const sorted = [...slopes].sort((x, y) => x - y)
    m.burstMs = agreed ?? sorted[(sorted.length - 1) >> 1]; m.burstMin = sorted[0]; m.burstCpuMs = cpus.at(-1)!; m.burstClean = agreed !== null; m.burstPairs = slopes.length
    const beside = others()
    if (beside.length) { m.contended = beside; for (const b of beside) if (!ledger.contended.includes(b)) ledger.contended.push(b) }
    m.loadavg = r2(os.loadavg()[0])
    return m
  }
  const pin = (scale: number) => page.evaluate((s) => { globalThis.engine.scale = s }, scale)
  const stand = async (name: string) => { await page.evaluate((s) => globalThis.__ledger.stand(s), STATIONS[name]); await sleep(500); const ok = await settle(); await sleep(1500); if (!ok) say(`  ${name}: the world was still being made after 60 s`) }
  /** Least squares of y on x: y = fixed + per * x. */
  const fit = (xs: readonly Num[], ys: readonly Num[]): Line => { const mx = mean(xs), my = mean(ys); let sxy = 0, sxx = 0; for (let i = 0; i < xs.length; i++) { sxy += (xs[i]! - mx) * (ys[i]! - my); sxx += (xs[i]! - mx) ** 2 } const per = sxx ? sxy / sxx : 0; return { fixedMs: r2(my - per * mx), perMP: r2(per) } }

  /** The scale sweep at the stations given: per station and scale, REPS interleaved measurements. */
  const sweep = async (stations: string[], scales: number[]) => {
    const rows: SweepRows = []
    for (const [k, station] of stations.entries()) {
      if (k) await breathe()
      await pin(scales[0]); await stand(station)
      const at: Record<number, Measurement[]> = {}
      for (let rep = 0; rep < REPS; rep++) for (const scale of scales) {
        await pin(scale)
        ;(at[scale] ??= []).push(await measure())
      }
      const mine: SweepRow[] = []
      for (const scale of scales) {
        const ms = at[scale], f = ms[0], mp = f.render ? (f.render[0] * f.render[1]) / 1e6 : (f.canvas[0] * f.canvas[1] * scale * scale) / 1e6
        const totalGpus = ms.map((m) => m.gpuPassMs?.totalGpuMs ?? m.clock?.totalGpu).filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
        const row: SweepRow = { station, scale, canvas: f.canvas, render: f.render, renderMP: r2(mp), outputMP: r2((f.canvas[0] * f.canvas[1]) / 1e6), burstMs: r2(mean(ms.map((m) => m.burstMs))), burstSpread: r2(spread(ms.map((m) => m.burstMs))), burstMin: r2(Math.min(...ms.map((m) => m.burstMin))), burstCpuMs: r2(mean(ms.map((m) => m.burstCpuMs))), totalGpuMs: totalGpus.length ? r2(mean(totalGpus)) : null, marchMs: r2(mean(ms.map((m) => m.clock.march))), marchSpread: r2(spread(ms.map((m) => m.clock.march))), intervalMean: r2(mean(ms.map((m) => m.intervalMean))), doneP50: r2(mean(ms.map((m) => m.doneP50))), clock: f.clock, gpuPassMs: f.gpuPassMs ?? null, active: f.active, look: f.look, overlay: f.overlay, cpuWorkMs: r2(mean(ms.map((m) => m.cpuWorkMean))), laps: f.laps, contended: ms.some((m) => m.contended), unsettled: ms.filter((m) => !m.burstClean).length, reps: ms.map((m) => ({ burstMs: r2(m.burstMs), burstMin: r2(m.burstMin), pairs: m.burstPairs, totalGpu: r2(m.gpuPassMs?.totalGpuMs ?? m.clock?.totalGpu), march: m.clock.march, taa: m.clock.taa, gi: m.clock.gi, loadavg: m.loadavg })) }
        rows.push(row); mine.push(row)
        say(`  ${station} ${f.canvas[0]}x${f.canvas[1]} scale ${scale} (${row.renderMP} MP): burst ${row.burstMs} ms (spread ${row.burstSpread}, least ${row.burstMin}, cpu ${row.burstCpuMs}), totalGpu ${row.totalGpuMs}, march ${row.marchMs}, taa ${f.clock.taa}, gi ${f.clock.gi}, gtao ${f.clock.gtao}, interval ${row.intervalMean}, cpu work ${row.cpuWorkMs}${row.contended ? ' CONTENDED' : ''}${row.unsettled ? ` UNSETTLED x${row.unsettled}` : ''}`)
      }
      const fb = fit(mine.map((r) => r.renderMP), mine.map((r) => r.burstMs)), fl = fit(mine.map((r) => r.renderMP), mine.map((r) => r.burstMin)), fm = fit(mine.map((r) => r.renderMP), mine.map((r) => r.marchMs))
      rows.push({ station, canvas: mine[0].canvas, fit: { burst: fb, burstMin: fl, march: fm } })
      say(`  ${station}: burst = ${fb.fixedMs} + ${fb.perMP} x MP (least: ${fl.fixedMs} + ${fl.perMP} x MP); march clock = ${fm.fixedMs} + ${fm.perMP} x MP`)
    }
    return rows
  }

  /** Runs one experiment; a failure is written down and the next one still runs. */
  /**
   * A break in the measuring: every turn given back if they have been held a third of --hold-min, the page stopped,
   * a rest, and every turn taken again. Without them again in --quiet-within, one turn, and what follows is CONTENDED.
   */
  const breathe = async () => {
    if (!quietBack || Date.now() - heldSince < HOLD_MS / 3) return
    const held = Math.round((Date.now() - heldSince) / 1000)
    await page.evaluate(() => { globalThis.engine.resting = true })
    quietBack(); quietBack = null
    say(`every GPU turn given back after ${held} s; resting up to ${opt['rest-min']} min`)
    ;(ledger.holds ??= []).push({ heldS: held, at: new Date().toISOString() })
    // (At least a minute; then until nobody else has held a turn for 20 s, or the rest is over.)
    for (let began = Date.now(), idleSince = 0; Date.now() - began < REST_MS;) {
      await sleep(2000)
      if (others().length) idleSince = 0
      else if (!idleSince) idleSince = Date.now()
      if (Date.now() - began > 60_000 && idleSince && Date.now() - idleSince > 20_000) break
    }
    quietBack = await kit.quiet({ within, maxMs: HOLD_MS + 5 * 60_000 })
    if (!quietBack) { back = await kit.turn({ maxMs: 3 * 3600 * 1000 }); ledger.quiet += '; then not had again, and what followed was measured beside others' }
    heldSince = Date.now()
    say(quietBack ? 'every GPU turn taken again' : 'every GPU turn could not be had again: one turn, CONTENDED')
    await page.evaluate(() => { globalThis.engine.resting = false })
    await sleep(3000)
  }
  const experiment = async (name: string, run: () => Promise<void>) => {
    if (!only.has(name)) return
    try { await breathe(); await run() } catch (error) { (ledger.failed ??= {})[name] = String((error as Error | undefined)?.message ?? error); say(`${name} FAILED: ${(error as Error | undefined)?.message ?? error}`) }
    save()
  }
  const scales = opt.scales.split(',').map(Number)
  /** Parts left out in turn at the view the page is at now. Returns one row a part: its delta in burstMs and in the march's span. */
  const ablate = async (label: string, parts: string[]) => {
    const base: Measurement[] = [], rows: Record<string, { m: Measurement; before: number }[]> = {}
    const names = (part: string) => part.split('+')
    for (let rep = 0; rep < REPS; rep++) {
      for (let k = 0; k < parts.length; k++) {
        if (k % 4 === 0) { await setOff([]); base.push(await measure({ wait: 1800 })) }
        await setOff(names(parts[k]))
        const m = await measure({ wait: 1800 })
        ;(rows[parts[k]] ??= []).push({ m, before: base.length - 1 })
      }
      // (The baseline after a group of four is the next group's first, or this one at the cycle's end.)
      await setOff([]); base.push(await measure({ wait: 1800 }))
    }
    await setOff([])
    const result: PartRow[] = []
    for (const part of parts) {
      const ds: number[] = [], dl: number[] = [], dm: number[] = []
      for (const { m, before } of rows[part]) {
        const b0 = base[before], b1 = base[Math.min(base.length - 1, before + 1)]
        ds.push((b0.burstMs + b1.burstMs) / 2 - m.burstMs)
        dl.push((b0.burstMin + b1.burstMin) / 2 - m.burstMin)
        dm.push((b0.clock.march! + b1.clock.march!) / 2 - m.clock.march!)
      }
      const used = rows[part].flatMap(({ m, before }) => [m, base[before], base[Math.min(base.length - 1, before + 1)]])
      const row = { at: label, part, burstDeltaMs: r2(mean(ds)), burstDeltaSpread: r2(spread(ds)), unsettled: used.filter((m) => !m.burstClean).length, without: rows[part].map(({ m }) => r2(m.burstMs)), burstMinDeltaMs: r2(mean(dl)), marchDeltaMs: r2(mean(dm)), marchDeltaSpread: r2(spread(dm)), reps: ds.map(r2), contended: rows[part].some(({ m }) => m.contended), ranWithout: rows[part][0].m.active, overlayWithout: rows[part][0].m.overlay, burstCpuMs: r2(mean(rows[part].map(({ m }) => m.burstCpuMs))) }
      result.push(row)
      const sign = (v: Num) => `${v! >= 0 ? 'saves ' : 'costs '}${Math.abs(v!)}`
      say(`  ${label} without ${part}: ${sign(row.burstDeltaMs)} ms of burst (spread ${row.burstDeltaSpread}; ${row.reps.join(', ')}), march span ${sign(row.marchDeltaMs)} ms${row.contended ? ' CONTENDED' : ''}${row.unsettled ? ` UNSETTLED x${row.unsettled}` : ''}`)
    }
    const b = base[0]
    const baseTotalGpus = base.map((m) => m.gpuPassMs?.totalGpuMs ?? m.clock?.totalGpu).filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
    const baseline: Baseline = { look: b.look, burstMs: r2(mean(base.map((m) => m.burstMs))), burstSpread: r2(spread(base.map((m) => m.burstMs))), burstMin: r2(Math.min(...base.map((m) => m.burstMin))), burstCpuMs: r2(mean(base.map((m) => m.burstCpuMs))), totalGpuMs: baseTotalGpus.length ? r2(mean(baseTotalGpus)) : null, marchMs: r2(mean(base.map((m) => m.clock.march))), intervalMean: r2(mean(base.map((m) => m.intervalMean))), clock: b.clock, gpuPassMs: b.gpuPassMs ?? null, active: b.active, overlay: b.overlay, render: b.render, canvas: b.canvas, cpuWorkMs: b.cpuWorkMean, laps: b.laps, all: base.map((m) => r2(m.burstMs)), unsettled: base.filter((m) => !m.burstClean).length, pairs: base.map((m) => m.burstPairs) }
    say(`  ${label} baseline: burst ${baseline.burstMs} ms (spread ${baseline.burstSpread} over ${base.length}, least ${baseline.burstMin}, cpu ${baseline.burstCpuMs}), march ${baseline.marchMs}, clock ${JSON.stringify(b.clock)}, active ${JSON.stringify(b.active)}`)
    return { at: label, baseline, parts: result }
  }
  // What a burst adds that is not its frames' own time (being told the GPU is done, the first frames' share): bursts
  // of several lengths are fitted as fixed + a frame x frames. `fixedMs` is that overhead, and it is why a measurement
  // takes the slope between a short and a long burst (`measure`). The page as it runs is beside it: where the GPU is
  // the slower and a frame is several refreshes long, its mean interval is the same frame's time, come at another way.
  await experiment('calibrate', async () => {
    await pin(0.7); await stand('start')
    const rows: Calibration['rows'] = []
    for (let rep = 0; rep < REPS; rep++) for (const n of [6, 12, 24, 48]) {
      const b = await page.evaluate((n) => globalThis.engine.burst(n), n)
      rows.push({ frames: n, totalMs: r2(b.ms * n), cpuTotalMs: r2(b.cpuMs * n) })
    }
    const line = fit(rows.map((r) => r.frames), rows.map((r) => r.totalMs))
    const asRun = await measure()
    ledger.experiments.calibrate = { scale: 0.7, station: 'start', rows, fixedMs: line.fixedMs, perFrameMs: line.perMP, asRunIntervalMean: asRun.intervalMean, slopeMs: r2(asRun.burstMs), burstCpuMs: r2(asRun.burstCpuMs) }
    say(`calibrate: a burst of n frames takes ${line.fixedMs} + ${line.perMP} x n ms; the slope between ${BURST[0]} and ${BURST[1]} frames gives ${r2(asRun.burstMs)} ms a frame (this thread ${r2(asRun.burstCpuMs)}); the page as it runs ${asRun.intervalMean} ms a frame`)
  })

  await experiment('sweep', async () => {
    say('sweep: stations x scales')
    ledger.experiments.sweep = await sweep(opt.stations.split(','), scales)
  })

  // The parts left out one after another and never put back, in --chain's order (those that read another's work
  // before it: with the shading left out first, the far model and the cars would draw unhidden). A part's saving
  // alone overlaps the others' (lights left out also stops ReSTIR and the light loop inside the shading), so the
  // savings alone do not add up; the chain's steps do, and what is left after the last is what no switch leaves out:
  // the visibility trace, GTAO, the last pass and the frame's own overhead.
  await experiment('chain', async () => {
    const steps = opt.chain.split(','), station = opt['ablate-at'].split(',')[0].split('@')[0], scale = Number(opt['ablate-scale'])
    await pin(scale); await stand(station)
    say(`chain at ${station}, scale ${scale}: ${steps.join(', then ')}`)
    const a = await ablate(station, steps.map((_, k) => steps.slice(0, k + 1).join('+')))
    const rows = a.parts.map((p, k) => ({ step: steps[k], left: r2(a.baseline.burstMs! - p.burstDeltaMs!), stepSavesMs: r2(p.burstDeltaMs! - (k ? a.parts[k - 1].burstDeltaMs! : 0)), cumulativeSavesMs: p.burstDeltaMs, spread: p.burstDeltaSpread, unsettled: p.unsettled, burstCpuMs: p.burstCpuMs }))
    ledger.experiments.chain = { at: station, scale, baseline: a.baseline, steps: rows, leftMs: rows.at(-1)!.left }
    for (const r of rows) say(`  then without ${r.step}: saves ${r.stepSavesMs} ms more (${r.left} ms left, spread ${r.spread})`)
  })

  const parts = opt.names ? opt.names.split(',') : PARTS
  /** At a second station only the parts a first look found dear, or that a place changes (the bore has lamps and no sky). */
  const FEWER = ['shade', 'refl', 'gi', 'restir', 'gi+restir', 'taa', 'froxelFog', 'lights', 'pieces']
  await experiment('ablate', async () => {
    ledger.experiments.ablate = []
    // (A station may name its own scale, `embarcadero@1`: the same parts at two scales split each into what follows
    // the render's pixels and what does not.)
    for (const [k, spec] of opt['ablate-at'].split(',').entries()) {
      const [station, at] = spec.split('@'), scale = Number(at ?? opt['ablate-scale'])
      if (k) await breathe()
      await pin(scale); await stand(station)
      say(`ablate at ${station}, scale ${scale}`)
      ledger.experiments.ablate.push({ scale, ...(await ablate(station, k === 0 || opt.names ? parts : FEWER)) })
      save()
    }
  })

  await experiment('census', async () => {
    ledger.experiments.census = []
    for (const station of opt.stations.split(',')) {
      await pin(Number(opt['march-scales'].split(',')[0])); await stand(station)
      for (const scale of opt['march-scales'].split(',').map(Number)) {
        await pin(scale); await sleep(1200)
        // (Twice: the first asks for any pipeline the count needs, and may be traced by a stand-in.)
        await page.evaluate(() => globalThis.engine.stepsBy(true)); await sleep(1500)
        const [asDrawn, plain] = await page.evaluate(async () => { const e = globalThis.engine; return [await e.stepsBy(true), await e.stepsBy(false)] as [StepCount, StepCount] })
        ledger.experiments.census.push({ station, scale, asDrawn, plain })
        say(`  census ${station} at ${scale}: ${asDrawn.mean} steps a pixel as drawn (filled ${Math.round(asDrawn.filled * 100)}%), ${plain.mean} plain; by distance ${asDrawn.bands.map((b) => `${b.to ?? 'further'}: ${Math.round(b.share * 100)}% px x ${b.mean} = ${Math.round(b.stepShare * 100)}%`).join(', ')}`)
      }
    }
  })

  // The march in parts. A pass frozen keeps its last outputs, so it is frozen only once a frame at this scale has
  // been drawn whole; a cut is a shader of its own, and the timing waits until that shader is the one drawing.
  const FROZEN = ['beam', 'visCoarse', 'visFlat', 'visEdges', 'vis', 'gtao', 'refl', 'shade', 'glow']
  const keyNow = () => page.evaluate(() => globalThis.engine.march!.shadeDrawn)
  /** The shading pipeline's key as the view is first drawn: a swap is done when that one draws again. */
  let baseKey: string | null = null
  // What a part swaps in the shaders' text: `cut:<name>` a SHADE_CUT group, `wgsl:<NAME>=<value>[&...]` a switch's
  // const or override line in the shading or the trace (a cut of ours turned off: what it "saves" left out is, negated, what it buys).
  const constsOf = (part: string | null): Record<string, string> => (part?.startsWith('cut:') ? { SHADE_CUT: `${CUTS[part.slice(4)] ?? Number(part.slice(4))}u` } : part?.startsWith('wgsl:') ? Object.fromEntries(part.slice(5).split('&').map((kv) => kv.split('='))) : {})
  let shaderNow = '{}'
  const setShader = async (consts: Record<string, string>) => {
    baseKey ??= (await keyNow()).key
    const want = JSON.stringify(consts)
    if (want === shaderNow) return true
    await page.evaluate(async (consts) => {
      const met = new Set<string>()
      const swap = (w: string) => { for (const [name, value] of Object.entries(consts)) w = w.replace(new RegExp(`(const|override) ${name}: (\\w+) = [^;]+;`), (_, how, type) => { met.add(name); return `${how} ${name}: ${type} = ${value};` }); return w }
      await globalThis.engine.march!.reshade(swap, swap)
      for (const name of Object.keys(consts)) if (!met.has(name)) throw new Error(`no \`const ${name}\` or \`override ${name}\` line in the march's shaders`)
    }, consts)
    shaderNow = want
    let same = 0
    // (Up to a minute: beside other lanes' work a pipeline can take that long to compile.)
    for (let i = 0; i < 300 && same < 3; i++) { await sleep(200); const d = await keyNow(); same = d.wanted && d.key === baseKey ? same + 1 : 0 }
    await sleep(600)
    return same >= 3
  }
  /** The page set to draw without `part` at `scale` (null: everything), and whether the shading that draws is the one meant. */
  const set = async (part: string | null, scale: number) => {
    const swapped = Boolean(part && (part.startsWith('cut:') || part.startsWith('wgsl:')))
    await setOff([])
    const ok = await setShader(constsOf(part))
    await pin(scale); await sleep(350)
    if (part && !swapped) await setOff(part.split('+'))
    return ok
  }
  // Each part as shipped (A) and switched (B) in turn, in this one page: a difference that holds beside other work.
  await experiment('paired', async () => {
    const pairedParts = (opt.paired ?? '').split(',').map((s) => s.trim()).filter(Boolean)
    if (!pairedParts.length) throw new Error('paired needs --paired <part[,part...]>')
    const station = opt['march-at'], sc = opt['march-scales'].split(',').map(Number), pairs = Math.max(1, Number(opt.pairs)), frames = Number(opt['paired-burst'])
    await pin(sc[0]); await stand(station)
    const median = (a: readonly number[]) => { const v = [...a].sort((x, y) => x - y); return v.length % 2 ? v[v.length >> 1] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2 }
    const mp: number[] = []
    /** One visit to an arm: at each scale, a short burst thrown away (a pipeline just swapped in compiles as it first draws), then the burst that counts. */
    const arm = async (part: string | null) => {
      const out = []
      for (const [i, scale] of sc.entries()) {
        const ok = await set(part, scale)
        const got = await page.evaluate(async (frames) => { const e = globalThis.engine; e.perf.rate = 0; await e.burst(6); const b = await e.burst(frames); const r = e.taa.stats?.()!.renderSize; return { ms: b.ms, cpuMs: b.cpuMs, render: r ? [r[0], r[1]] : null, tiled: Boolean(e.march?.shadeDrawn?.tiled) } }, frames)
        mp[i] = got.render ? (got.render[0] * got.render[1]) / 1e6 : mp[i]
        out.push({ ...got, ok })
      }
      return out
    }
    ledger.experiments.paired = []
    for (const part of pairedParts) {
      const partNames = part.split('+')
      const pairsClassShade = partNames.includes('classShade')
      const needsTiledWarm = pairsClassShade || partNames.includes('tileListsOff')
      if (needsTiledWarm) {
        await set(null, sc[0])
        // Wait for all 5 background upgrade class pipelines to finish before timing Arm A, or both arms would measure monolith.
        for (let i = 0; i < 300; i++) {
          const ready = await page.evaluate(() => {
            const m = globalThis.engine.march!
            const d = m?.shadeDrawn
            return Boolean(d?.wanted && d.tiled && m.classPipelinesReady?.(d.key))
          })
          if (ready) break
          await sleep(200)
        }
      }
      const A = sc.map((): number[] => []), B = sc.map((): number[] => []), D = sc.map((): number[] => [])
      let wrong = false, aTiledAll = true, bTiledAll = true, aTiledAny = false, bTiledAny = false
      try {
        for (let k = 0; k < pairs; k++) {
          const a = await arm(null), b = await arm(part)
          for (const i of sc.keys()) {
            A[i].push(a[i].ms); B[i].push(b[i].ms); D[i].push(b[i].ms - a[i].ms)
            aTiledAll &&= a[i].tiled; aTiledAny ||= a[i].tiled
            bTiledAll &&= b[i].tiled; bTiledAny ||= b[i].tiled
            wrong ||= !a[i].ok || !b[i].ok || (pairsClassShade && (!a[i].tiled || b[i].tiled))
          }
        }
      } catch (error) { say(`  paired ${part} FAILED: ${String((error as Error | undefined)?.message ?? error).slice(0, 400)}`); shaderNow = '?'; continue }
      const diff = D.map((d) => r2(median(d)))
      const tiledFields = needsTiledWarm ? { aTiled: aTiledAll, bTiled: bTiledAny } : {}
      const row: PairedRow = { part, at: station, scales: sc, renderMP: mp.map(r2), pairs, frames, a: A.map((v) => r2(median(v))), b: B.map((v) => r2(median(v))), diff, diffLeast: D.map((d) => r2(Math.min(...d))), diffMost: D.map((d) => r2(Math.max(...d))), diffs: D.map((d) => d.map(r2)), perMP: sc.length > 1 ? r2((diff.at(-1)! - diff[0]!) / (mp.at(-1)! - mp[0])) : r2(diff[0]! / mp[0]), beside: others(), wrongPipeline: wrong, ...tiledFields, loadavg: r2(os.loadavg()[0]) }
      ledger.experiments.paired.push(row)
      const tiledSay = needsTiledWarm ? ` [shadeDrawn.tiled A=${row.aTiled} B=${row.bTiled}]` : ''
      say(`  paired ${part} at ${station}: ${sc.map((scale, i) => `scale ${scale}: A ${row.a[i]} ms, B ${row.b[i]} ms, B - A ${row.diff[i]} (${row.diffLeast[i]} to ${row.diffMost[i]} over ${pairs})`).join('; ')}; ${row.perMP} ms a megapixel${tiledSay}${wrong ? ' ANOTHER PIPELINE DREW' : ''}`)
      save()
    }
    await set(null, sc[0])
  })

  await experiment('march', async () => {
    const station = opt['march-at'], sc = opt['march-scales'].split(',').map(Number)
    const parts = opt['march-parts'] ? opt['march-parts'].split(',') : [...FROZEN, ...Object.keys(CUTS).map((k) => `cut:${k}`)]
    await pin(sc[0]); await stand(station)
    const base = sc.map((): Measurement[] => []), rows: Record<string, { m: Measurement; before: number; ok: boolean }[][]> = {}
    for (let rep = 0; rep < REPS; rep++) {
      if (rep) await breathe()
      for (let k = 0; k < parts.length; k++) {
        if (k % 4 === 0) for (const [i, scale] of sc.entries()) { await set(null, scale); base[i].push(await measure({ wait: 1000 })) }
        // (A cut that does not compile is said and left out; the rest are still measured.)
        try {
          const got = []
          for (const [i, scale] of sc.entries()) { const ok = await set(parts[k], scale); got.push({ m: await measure({ wait: 1000 }), before: base[i].length - 1, ok }) }
          for (const [i, g] of got.entries()) ((rows[parts[k]] ??= sc.map(() => []))[i]).push(g)
        } catch (error) { say(`  ${station} without ${parts[k]} FAILED: ${String((error as Error | undefined)?.message ?? error).slice(0, 400)}`); shaderNow = '?'; continue }
        say(`  ${station} without ${parts[k]} (rep ${rep + 1}): ${sc.map((scale, i) => { const r = rows[parts[k]][i].at(-1)!; return `${r2(base[i][r.before].burstMs - r.m.burstMs)} ms at ${scale}${r.ok ? '' : ' (ANOTHER PIPELINE DREW)'}` }).join(', ')}`)
      }
      for (const [i, scale] of sc.entries()) { await set(null, scale); base[i].push(await measure({ wait: 1000 })) }
    }
    await set(null, sc[0])
    const mp = sc.map((_, i) => { const b = base[i][0]; return (b.render![0] * b.render![1]) / 1e6 })
    const baseline: March['baseline'] = sc.map((scale, i) => ({ scale, renderMP: r2(mp[i]), burstMs: r2(mean(base[i].map((m) => m.burstMs))), burstSpread: r2(spread(base[i].map((m) => m.burstMs))), burstMin: r2(Math.min(...base[i].map((m) => m.burstMin))), n: base[i].length, all: base[i].map((m) => r2(m.burstMs)), contended: base[i].some((m) => m.contended) }))
    const result = parts.filter((part) => rows[part]).map((part): MarchPart => {
      const ds = sc.map((_, i) => rows[part][i].map(({ m, before }) => (base[i][before].burstMs + base[i][Math.min(base[i].length - 1, before + 1)].burstMs) / 2 - m.burstMs))
      const saved = ds.map((d) => r2(mean(d)))
      return { part, saved, spread: ds.map((d) => r2(spread(d))), reps: ds.map((d) => d.map(r2)), fit: sc.length > 1 ? fit(mp, saved) : { fixedMs: null, perMP: r2(saved[0]! / mp[0]) }, contended: rows[part].some((at) => at.some(({ m }) => m.contended)), wrongPipeline: rows[part].some((at) => at.some(({ ok }) => !ok)), unsettled: rows[part].flat().filter(({ m }) => !m.burstClean).length }
    })
    ledger.experiments.march = { at: station, scales: sc, shadeKey: baseKey, baseline, baselineFit: sc.length > 1 ? fit(mp, baseline.map((b) => b.burstMs)) : { fixedMs: null, perMP: r2(baseline[0].burstMs! / mp[0]) }, look: base[0][0].look, active: base[0][0].active, parts: result }
    for (const p of result) say(`  march without ${p.part}: saves ${p.saved.join(' / ')} ms at ${sc.join(' / ')} = ${p.fit.fixedMs} + ${p.fit.perMP} x MP${p.contended ? ' CONTENDED' : ''}${p.wrongPipeline ? ' ANOTHER PIPELINE DREW' : ''}${p.unsettled ? ` UNSETTLED x${p.unsettled}` : ''}`)
    const budgetChecks: BudgetCheck[] = []
    for (const [partName, rawCeiling] of requestedBudgets) {
      const ceiling = Number(rawCeiling)
      const entry = result.find((p) => p.part === partName)
      const measured = entry?.fit?.perMP
      const ok = Boolean(entry) && Number.isFinite(measured) && measured! <= ceiling
      budgetChecks.push({ part: partName, perMP: Number.isFinite(measured) ? measured! : null, ceilingPerMP: ceiling, ok, reason: !entry ? 'part-missing' : !Number.isFinite(measured) ? 'non-finite-fit' : undefined })
      say(`  budget ${partName}: ${Number.isFinite(measured) ? `${measured} ms/MP` : 'UNMEASURED'} <= ${ceiling} ms/MP -> ${ok ? 'PASS' : 'FAIL'}`)
    }
    if (budgetChecks.length) {
      ledger.experiments.march.budgets = budgetChecks
      if (budgetChecks.some((b) => !b.ok)) process.exitCode = 1
    }
  })

  /** The race as a player starts it (scripts/frame-pace.ts `driveRace`): F6, the course, Enter. Returns in the countdown. */
  let started = false
  const startRace = async () => {
    if (started) return
    await page.evaluate(() => { globalThis.__ledger.stand(null); const e = globalThis.engine; if (!e.me.on) e.me.walk(true) })
    await pin(0.5)
    await sleep(1500)
    await page.bringToFront()
    let opened = false
    for (let tries = 0; tries < 3 && !opened; tries++) {
      await page.keyboard.press('F6')
      opened = await page.waitForFunction(() => globalThis.engine.features.get('racing').menu?.isOpen, null, { timeout: 15_000 }).then(() => true, () => false)
    }
    if (!opened) throw new Error('F6 did not open the Quick Race menu')
    await page.evaluate((id) => globalThis.engine.features.get('racing').menu!.select({ course: id }), opt.course)
    await page.keyboard.press('Enter')
    const counting = await page.waitForFunction(() => globalThis.engine.features.get('racing').state === 'countdown', null, { timeout: 180_000, polling: 16 }).then(() => true, () => false)
    if (!counting) throw new Error('the race never reached its countdown')
    started = true
  }
  await experiment('cars', async () => {
    await startRace()
    // The grid held: the world's tempo at 0 stops the race's clock in its countdown, and the cars stand.
    await page.evaluate(() => { globalThis.engine.tempo.rate = 0 })
    await sleep(3000)
    const racing = await page.evaluate(() => { const f = globalThis.engine.features.get('racing'); return { state: f.state, rivals: f.rivals, rivalsOnStreet: f.rivalsOnStreet, cops: f.cops } })
    say(`cars: the grid held in the countdown ${JSON.stringify(racing)}`)
    try { ledger.experiments.cars = { racing, ...(await ablate('grid', ['pieces', 'wheels', 'under', 'dynShadows', 'people', 'lights', 'puffs', 'shade', 'gi', 'restir', 'taa'])) } } finally { await page.evaluate(() => { globalThis.engine.tempo.rate = 1 }) }
  })
  await experiment('race', async () => {
    await startRace()
    await page.evaluate(() => { globalThis.engine.tempo.rate = 1 })
    await page.waitForFunction(() => globalThis.engine.features.get('racing').state === 'racing', null, { timeout: 60_000, polling: 50 })
    const pilotError = await page.evaluate(installRacePilot)
    if (pilotError) throw new Error(`the pilot could not start: ${pilotError}`)
    await sleep(8000)
    const cdp = await context.newCDPSession(page)
    await cdp.send('Profiler.enable'); await cdp.send('Profiler.setSamplingInterval', { interval: 250 })
    for (const rate of [LOCK, 0]) {
      await page.evaluate((rate) => { globalThis.engine.perf.rate = rate }, rate)
      await sleep(1500)
      const profiling = rate === 0
      if (profiling) await cdp.send('Profiler.start')
      await page.evaluate(() => globalThis.__ledger.begin(() => { const e = globalThis.engine as LedgerEngine; return [Math.round(Math.abs(e.alive.telemetry?.kmh ?? 0)), e.overlayPasses.passes, typeof e.bodies === 'number' ? e.bodies : 0] }))
      await sleep(Number(opt['race-seconds']) * 500)
      const m: FrameFigures = await page.evaluate(() => globalThis.__ledger.end())
      const beside = others()
      const key = profiling ? 'raceFree' : 'raceLocked'
      const rowsOf = m.rows!; delete m.rows
      ledger.experiments[key] = { ...m, kmhMean: r2(mean(rowsOf.map((r) => r[0]))), kmhMax: Math.max(...rowsOf.map((r) => r[0])), bodiesMean: r2(mean(rowsOf.map((r) => r[2]))), contended: beside.length ? beside : undefined, pilot: await page.evaluate(() => globalThis.__racePilot?.status() ?? null) }
      say(`race ${key} (rate ${rate}): ${m.frames} frames, interval mean ${m.intervalMean} p50 ${m.intervalP50} p95 ${m.intervalP95}, done p50 ${m.doneP50} p90 ${m.doneP90}, march ${m.clock.march}, cpu work ${m.cpuWorkMean} (p95 ${m.cpuWorkP95}), laps ${JSON.stringify(m.laps)}, ${ledger.experiments[key].kmhMean} km/h mean, ${ledger.experiments[key].bodiesMean} bodies${beside.length ? ' CONTENDED' : ''}`)
      if (profiling) {
        const { profile } = await cdp.send('Profiler.stop') as { profile: CpuProfile }
        // Self time by file and by function: a sample is its node's, and its time the delta to the next.
        const byId = new Map(profile.nodes.map((nd) => [nd.id, nd]))
        const files = new Map<string, number>(), fns = new Map<string, number>()
        let total = 0
        for (let i = 0; i < profile.samples.length; i++) {
          const nd = byId.get(profile.samples[i])!, dt = (profile.timeDeltas[i] ?? 0) / 1000
          const url = nd.callFrame.url ? nd.callFrame.url.replace(/^.*\/sf\//, '').replace(/\?.*/, '') : `(${nd.callFrame.functionName || 'native'})`
          total += dt
          files.set(url, (files.get(url) ?? 0) + dt)
          const fn = `${nd.callFrame.functionName || '(anonymous)'} ${url}:${nd.callFrame.lineNumber + 1}`
          fns.set(fn, (fns.get(fn) ?? 0) + dt)
        }
        const top = (map: Map<string, number>, n: number): ProfileLine[] => [...map].sort((x, y) => y[1] - x[1]).slice(0, n).map(([name, ms]) => ({ name, ms: Math.round(ms), perFrameMs: r2(ms / m.frames), share: r2(ms / total) }))
        ledger.experiments.cpuProfile = { seconds: r2(total / 1000), frames: m.frames, note: 'main thread only: self time by file and by function while the pilot raced with every refresh drawn; (idle) and (program) are the thread waiting and the browser\'s own work', files: top(files, 40), functions: top(fns, 40) }
        writeFileSync(join(out, 'race.cpuprofile'), JSON.stringify(profile))
        for (const f of ledger.experiments.cpuProfile.files.slice(0, 16)) say(`    ${f.name}: ${f.perFrameMs} ms a frame (${Math.round(f.share! * 100)}%)`)
      }
      save()
    }
    await page.evaluate(() => globalThis.__racePilot?.stop())
  })
  await experiment('speed', async () => {
    say('speed: the rail from 100 m at set speeds, as the page runs')
    await pin(0.5)
    const rows: SpeedRow[] = []
    for (let rep = 0; rep < REPS; rep++) for (const kmh of [0, 60, 120, 240]) {
      await page.evaluate(() => globalThis.__ledger.stand(100)); await sleep(400); await settle(30_000); await sleep(1200)
      await page.evaluate(() => { globalThis.engine.perf.rate = 0 })
      await page.evaluate((mps) => { globalThis.__ledger.fly(100, mps); globalThis.__ledger.begin(() => { const r = globalThis.engine.sunRoom; return [r?.drew ?? 0, r ? Math.round(r.tileMs * 100) / 100 : 0] }) }, kmh / 3.6)
      await sleep(Math.min(12, kmh ? 1300 / (kmh / 3.6) : 8) * 1000)
      const m = await page.evaluate(() => { const to = globalThis.__ledger.flownTo; const m = globalThis.__ledger.end(); m.flownTo = to; return m })
      const beside = others(), tiles = m.rows.map((r) => r[0])
      rows.push({ kmh, rep, flownToM: Math.round(m.flownTo!), frames: m.frames, intervalMean: m.intervalMean, intervalP95: m.intervalP95, doneP50: m.doneP50, march: m.clock.march, cpuWorkMean: m.cpuWorkMean, cpuWorkP95: m.cpuWorkP95, laps: m.laps, sunTilesAFrame: r2(mean(tiles)), sunTileMs: m.rows.length ? m.rows[m.rows.length - 1][1] : null, contended: beside.length ? beside : undefined })
      say(`  ${kmh} km/h: interval mean ${m.intervalMean} p95 ${m.intervalP95}, march ${m.clock.march}, cpu work ${m.cpuWorkMean} (p95 ${m.cpuWorkP95}), update ${m.laps.update}, tend ${m.laps.tend}, street ${m.laps.street}, draw ${m.laps.draw}, sun tiles a frame ${r2(mean(tiles))} at ${rows.at(-1)!.sunTileMs} ms${beside.length ? ' CONTENDED' : ''}`)
      ledger.experiments.speed = rows
    }
    await page.evaluate(() => globalThis.__ledger.stand(100))
  })

  await experiment('sizes', async () => {
    ledger.experiments.sizes = []
    for (const size of opt.sizes.split(',')) {
      const [w, h] = size.split('x').map(Number)
      // The first frames at a new size draw at the scale pinned last: the sweep's largest left 3440x1440's first frames
      // at scale 1 (4.95 MP of targets) when Gate 3's ledger lost its device there (#704). Pin the smallest first.
      await pin(Math.min(...scales))
      await page.setViewportSize({ width: w, height: h })
      await sleep(2500)
      say(`sizes: ${size}`)
      // A canvas the page cannot draw (its device lost, or its frames failing) is written down, not measured as 0 ms.
      // (`gpu` has no `context` now, so `canvas` is [0, 0] here: it is only written into the reason below.)
      const drew = await page.evaluate(async () => { const e = globalThis.engine as LedgerEngine & { gpu: { context?: GPUCanvasContext } }, b = await e.burst(4); return { ms: b.ms, lost: b.lost ?? null, faults: (e.gpu.faults ?? []).slice(-3), failed: document.documentElement.dataset.failed ?? null, canvas: [e.gpu.context?.canvas?.width ?? 0, e.gpu.context?.canvas?.height ?? 0] } })
      if (!(drew.ms > 0.5)) { (ledger.failed ??= {})[`sizes ${size}`] = `the page drew nothing at ${size}: ${JSON.stringify(drew)}`; say(`  ${size}: the page drew nothing (${JSON.stringify(drew)})`); break }
      ledger.experiments.sizes.push(...await sweep(['embarcadero'], scales.filter((x) => x < 1 || w * h < 3e6)))
      save()
    }
    await page.setViewportSize({ width: vw, height: vh })
    await sleep(2500)
  })

  ledger.gpuFaults = await page.evaluate(() => (globalThis.engine.gpu?.faults ?? []).slice(0, 20))
  ledger.finishedAt = new Date().toISOString()
  save()
  say(`wrote ${join(out, 'ledger.json')}${ledger.contended.length ? `; CONTENDED by ${ledger.contended.join('; ')}` : '; no other GPU turn was held'}${ledger.gpuFaults.length ? `; GPU faults: ${ledger.gpuFaults.join(' | ')}` : ''}`)
} catch (error) {
  ledger.error = String((error as Error | undefined)?.stack ?? error)
  save()
  say(`FAILED: ${(error as Error | undefined)?.message ?? error}`)
  process.exitCode = 1
  } finally {
    // The turns first: a browser that died can leave `close` waiting for good, and a runner that waits there with
    // every turn held stops every other lane (it did, for 25 minutes, on 2026-12-05).
    quietBack?.()
    back()
    await Promise.race([browser?.close().catch(() => {}), sleep(5000)])
    stopServer()
  }
  return process.exitCode ?? 0
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : ''
if (invokedPath === fileURLToPath(import.meta.url)) {
  process.exit(await main())
}
