#!/usr/bin/env node
// The frame-pace microscope's reader (#704). It records a run with the page's probe (engine/page/pace-probe.ts,
// `?pace=1`), or reads a ring someone dumped, and says which CPU or GPU pass and which event made each hitch.
//
//   node scripts/frame-pace.ts [--sf [--dist DIR] | --url URL] [--mode quality|performance] [--fps N] [--seconds 60] [--eval JS] [--out DIR] [--label TEXT]
//       Drives a headed Chrome on the real display (after taking a GPU turn, engine/test/kit.mjs), opens the page with
//       the probe on, waits for the world, sets the frame rate, runs --eval, empties the ring, records --seconds and
//       reads the ring back through the Studio extension `pace` (no global of its own). Default page: the engine
//       server's /city. --sf serves an SF release build (engine/dist-sf, or --dist) and boots Studio into it as the game
//       hub does; --url opens any page (the probe must be in what it serves). --require-timed visTrace,shade,...
//       fails the run unless each named GPU bucket got at least one time from the frame clock.
//   node scripts/frame-pace.ts --race <course-id> [--mode quality|performance] [--timeout 600] [--dist DIR] [--out DIR] [--label TEXT]
//       A race with no human (#704): boots the SF realm (as --sf), presses F6 and Enter as a player does with the course
//       picked, records from the countdown to the player's finish, and drives the player's car with the race pilot
//       below: the racer's route through every gate (features/racing.ts `racingLine`, the route the rivals are sent),
//       steered and throttled by key holds as test/scenarios.mjs's driver does. The report gains `race`: the finish
//       time, gates taken, the rivals' standings and the pilot's own figures, and each hitch its course distance and SF
//       x, z. A run that does not finish (time out, busted, a gate missed, the ring overrun, the device lost) exits 1.
//   node scripts/frame-pace.ts --dump ring.json [--target-ms N] [--out DIR]
//       Judges a ring already dumped (the Studio tool `game_ext_pace_dump`, or a run's ring.json).
//   node scripts/frame-pace.ts --bench [--scale 0.5|0.7|1] [--size 1920x1080] [--sf | --race <course-id> | --url URL] ...
//       A cost measurement, not a pacing one (#704 gate 3): the page at a fixed backbuffer whatever the display (default
//       1920x1080 CSS pixels at one device pixel each), the render scale pinned (default 0.7; the governor off, no
//       quality step shed), drawing every refresh, and Chrome's vsync and frame-rate limit off (--disable-gpu-vsync
//       --disable-frame-rate-limit), so each interval is what the frame cost, CPU or GPU, not a whole refresh. The report's
//       `run.bench` says the per-frame cost (interval, main-thread work, the march's GPU span); its lock figures mean nothing.
//       It fails when the canvas or the scale is not what was asked, or a quality step is shed.
//   --stall N (with --race)
//       A stall hook: when the player's car has gone under 5 m along the racing line in N seconds, a screenshot
//       (qa/stall-K-<m>m.png, with the ring frames it covered) and the street round it; at the end qa/stalls.json holds
//       each stall with the ring's frames from a second before it to its end, and qa/trace.json the 1 Hz trace.
//   node scripts/frame-pace.ts --compare before.json after.json
//       Prints the deltas between two reports (pace-report.json) or two rings, marking each that got worse.
//       A before-report made with the old raw-millisecond figures is judged again in vsyncs from the ring.json beside it;
//       with no ring it says plainly that its lock, sawtooth and hitch figures are not comparable (the raw rows still are).
//
// Every run's report records the sizes it drew at (`run.sizes`: CSS viewport, device pixels a CSS pixel, the canvas's
// backbuffer, the scale and the size the march drew), read from the page at the start and end of recording.
// Writes into --out (default ./frame-pace-out): ring.json (a run), pace-report.json and pace-strip.png. The report's
// figures and their definitions are pace-probe.ts `analysePace` (one copy, the unit test's too): frames are judged in
// whole vsyncs of the display's period measured from the run; the old raw-millisecond figures are kept under `raw`.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Browser, LaunchOptions, Page } from 'playwright'
import type { PerfMode } from '../engine/page/perf-mode.ts'
import type { StudioEngineHandle } from '../engine/page/studio/types.ts'
import type { RaceState } from '../engine/page/features/racing.ts'
import type { BlamedHitch, paceStatus, PaceDump, PaceReport, RawPace } from '../engine/page/pace-probe.ts'
import type { RgbPicture } from '../engine/sf/corridor-shots.ts'

/** What the runners use of engine/test/kit.mjs. A turn, and a hold of every turn, come back as how to give them back; `quiet` gives null once `within` ms are over. */
export interface GpuKit {
  CHROME: LaunchOptions & { args: string[] }
  launchChrome(options: LaunchOptions): Promise<Browser>
  turn(options: { maxMs: number }): Promise<() => void>
  quiet(options: { within: number; maxMs: number }): Promise<(() => void) | null>
  /** Who holds a turn now, and the command it runs. */
  holders(): { pid: number; what: string }[]
  serve(): Promise<{ url: string; stop(): void }>
}
/** What the race pilot says of its drive (race-pilot.ts `status`), as far as the runners read it; all of it goes into the reports. */
export interface PilotStatus {
  error: string | null
  /** Gates taken, of the course's. */
  taken: number
  total: number
  lineM: number
  alongM: number
  maxKmh: number
  avgKmh: number
  recoveries: number
}
/** The page once `installRacePilot` has run in it: `line` is the racing line's x, z cells in turn. */
export type PilotPage = typeof globalThis & { __racePilot?: { line: number[]; status(): PilotStatus; stop(): PilotStatus } }
/** `plain` of engine/player/serve.ts, as the runners call it: a folder served, with `extra` answering first where it is given. */
export type ServeFolder = (dir: string, host: string, port: number, options?: { extra(req: IncomingMessage, res: ServerResponse): boolean }) => Promise<{ url: string; stop(): void }>
/** What `system_profiler SPDisplaysDataType -json` prints, as far as it is read. */
export interface MacDisplays { SPDisplaysDataType: { _name?: string; sppci_model?: string; spdisplays_ndrvs?: Record<string, string | undefined>[] }[] }

type Size = [width: number, height: number]
/** The sizes the page draws at (`sizesNow`). */
interface PageSizes {
  viewport: Size
  devicePixelRatio: number
  canvas: Size | null
  scale: number | null
  render: Size | null
  renderFrom: 'upscaler' | 'canvas x scale'
  shed: number | null
  pinned: boolean | null
  gpuMarchMs: number | null
  cpuMs: number | null
  lockedFps: number | null
  refreshHz: number | null
}
/** What a frame cost in a --bench run, ms. */
interface Bench {
  vsync: string
  scale: number | null
  backbuffer: Size | null
  drawnAt: Size | null
  cost: {
    frameMs: { p50: number | null; p95: number | null; p99: number | null }
    fps: number | null
    cpuWorkMs: { p50: number | null; p95: number | null }
    gpuMarchMs: { p50: number | null; max: number | null; samples: number }
  }
}

/** A racer at the end of the race. */
interface Standing { racerId: string; name: string; place: number; finished: boolean; finishS: number | null; taken: number; total: number; distanceM: number }
/** The report's `race`. */
interface RaceResult {
  course: string
  finished: boolean
  finishS: number | null
  place: number | null
  gatesTaken: number
  gatesTotal: number
  standings: Standing[]
  rivals: number
  cops: number
  recordedS: number
  pilot: PilotStatus | null
  wrecks: number | null
  resets: number | null
  /** With --stall: each stall, seconds from the countdown and metres along the line, and the path of its screenshot. */
  stalls: { fromS: number; toS: number; atM: number; toM: number; shot: string }[] | null
  /** Every reason the run failed. */
  failed?: string[]
}
/** The player's car nearly still in a race (--stall). */
interface Stall {
  fromS: number
  toS: number
  atM: number
  toM: number
  /** The screenshot, and the ring's frames it covered. */
  shot: { path: string; ringFrames: [from: number, to: number] }
  /** The car and the street round it, as the page said (`streetRound`): kept, not read. */
  street: unknown
}
/** A second of the race's trace (--stall). */
interface TraceRow { tS: number; state: RaceState; alongM: number | null; recoveries: number | null; resets: number; x: number; z: number; kmh: number; scale: number | null; shed: number | null; wrecks: number | null }
interface DrivenRace { failed: string[]; line: number[]; trace: TraceRow[]; stalls: Stall[]; result: RaceResult }

/** A hitch with its place on the course, in a race's report. */
interface PlacedHitch extends BlamedHitch { courseM?: number; offLineM?: number; sf?: { x: number; z: number } }
/** What pace-report.json holds. */
interface RunReport extends PaceReport { topHitches: PlacedHitch[]; run: Record<string, unknown>; race?: RaceResult }
type Figure = number | null | undefined
/** A report as `reportOf` gives it: one with no vsync figures to be had has null for them, and says why. */
interface JudgedReport extends Omit<PaceReport, 'schema' | 'hitchesMissed' | 'hitches25x' | 'standard'> {
  schema: PaceReport['schema'] | 'voxelwright.pace-report/2'
  hitchesMissed: number | null
  hitches25x: number | null
  standard: PaceReport['standard'] | null
  /** (A run writes its sizes as `start` and `end`; --compare looks for them one level up.) */
  run?: { sizes?: Partial<PageSizes>; bench?: Bench | null }
  recomputedFrom?: string
  periodUnchecked?: string
  notComparable?: string
}
/** A report as a file holds it: today's (/3), one from before the divisor pacer (/2), or one from before the vsync figures, with the raw ones in their place (/1). */
type SavedReport =
  | JudgedReport & { schema: PaceReport['schema'] }
  | JudgedReport & { schema: 'voxelwright.pace-report/2' }
  | Omit<JudgedReport, 'schema' | 'raw' | 'hitches25x'> & Omit<RawPace, 'targetMs'> & { schema: 'voxelwright.pace-report/1' }
/** What the Studio extension `pace` answers, by the tool's name (pace-probe.ts `paceExtension`). */
interface PaceAnswers { status: ReturnType<typeof paceStatus>; dump: PaceDump; reset: ReturnType<typeof paceStatus> }
type PaceTool = <K extends keyof PaceAnswers>(name: K, args?: Record<string, unknown>) => Promise<PaceAnswers[K]>

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const engine = join(root, 'engine')
const { analysePace, CPU_BUCKETS, GPU_BUCKETS, EVENT_NAMES, PACE_SCHEMA, PACE_REPORT_SCHEMA, percentile }: typeof import('../engine/page/pace-probe.ts') = await import(join(engine, 'page', 'pace-probe.ts'))
const { encodePng, canvas, rect, text }: typeof import('../engine/sf/corridor-shots.ts') = await import(join(engine, 'sf', 'corridor-shots.ts'))
const { installRacePilot, courseDistanceM }: typeof import('./race-pilot.ts') = await import(join(root, 'scripts', 'race-pilot.ts'))

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    sf: { type: 'boolean', description: 'serve an SF release build and record there' },
    dist: { type: 'string', description: 'the SF release build to serve with --sf (default engine/dist-sf, else the main checkout\'s)' },
    url: { type: 'string', description: 'record on this page instead (it must serve the probe)' },
    mode: { type: 'string', description: 'quality (locked 30) or performance (every refresh)' },
    race: { type: 'string', description: 'drive this course (sf-courses.json id) with the race pilot and record it, countdown to finish' },
    timeout: { type: 'string', default: '600', description: 'with --race: seconds from the countdown before an unfinished race is a failed run' },
    fps: { type: 'string', description: 'lock drawing at this rate (engine.perf.rate: 30, 60, 0 for every refresh)' },
    seconds: { type: 'string', default: '60', description: 'how long to record' },
    settle: { type: 'string', default: '90', description: 'seconds to wait for the world round the eye before recording' },
    eval: { type: 'string', description: 'JavaScript run in the page (an async function body) before recording, to start what is measured' },
    size: { type: 'string', description: 'the page\'s viewport, CSS pixels, at one device pixel each (default 1280x720; 1920x1080 with --bench)' },
    bench: { type: 'boolean', description: 'measure cost: fixed backbuffer, pinned scale, every refresh drawn, vsync and the frame-rate limit off' },
    scale: { type: 'string', description: 'with --bench: the render scale to pin (default 0.7)' },
    stall: { type: 'string', description: 'with --race: seconds under 5 m along the line that count as a stall (a screenshot and the ring frames round it)' },
    out: { type: 'string', default: 'frame-pace-out', description: 'where ring.json, pace-report.json and pace-strip.png go' },
    label: { type: 'string', description: 'a word for the report and the strip (e.g. "smoke, not a measurement")' },
    'require-timed': { type: 'string', description: 'GPU buckets (comma-separated) that must each be timed at least once, or the run fails' },
    dump: { type: 'string', description: 'judge this dumped ring instead of recording' },
    'target-ms': { type: 'string', description: 'the interval to judge against, in ms (default: the pacer\'s lock, else every refresh); it is turned into whole vsyncs with the measured period' },
    compare: { type: 'boolean', description: 'print the deltas between two reports or rings (two paths)' },
    help: { type: 'boolean', short: 'h', description: 'this text' },
  },
})

const say = (s: string) => console.log(`frame-pace: ${s}`)

if (opt.help) {
  console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).map((l) => l.slice(3)).join('\n'))
  process.exit(0)
}

/**
 * A report from a path holding a report or a ring dump. A report made before the divisor pacer (schema /2: its period
 * may be several refreshes, 18.2 ms for Gate 2's Performance on 165 Hz) or before the vsync figures (/1) is judged
 * again from the ring beside it (`ring.json`, when it holds the same frames). A /2 report with no ring is kept as it
 * was, marked `periodUnchecked`; a /1 report with no ring has its lock, sawtooth and hitch figures in the old raw
 * milliseconds and cannot be compared with vsync ones: `notComparable` says so.
 */
const reportOf = (path: string, targetMs?: number): JudgedReport => {
  // (Taken for one of these by its `schema`; the last line refuses any other.)
  const doc: SavedReport | PaceDump = JSON.parse(readFileSync(path, 'utf8'))
  if (doc.schema === PACE_REPORT_SCHEMA) return doc
  if (doc.schema === PACE_SCHEMA) return analysePace(doc, { targetMs })
  if (doc.schema === 'voxelwright.pace-report/1' || doc.schema === 'voxelwright.pace-report/2') {
    const ringPath = join(dirname(resolve(path)), 'ring.json')
    const ring: PaceDump | null = existsSync(ringPath) ? JSON.parse(readFileSync(ringPath, 'utf8')) : null
    if (ring?.schema === PACE_SCHEMA && ring.frames === doc.frames) return { ...analysePace(ring), recomputedFrom: ringPath }
    if (doc.schema === 'voxelwright.pace-report/2') return { ...doc, periodUnchecked: `${path} was judged before the divisor pacer and has no ring beside it: its period ${doc.periodMs} ms (${doc.periodFrom}) may be several refreshes` }
    const { lockPct, sawtoothP95, hitches15x, hitches25x, discontinuities, targetMs: rawTarget, targetFrom } = doc
    return { ...doc, schema: PACE_REPORT_SCHEMA, lockPct: null, sawtoothP95: null, hitchesMissed: null, hitches25x: null, alternatingPct: null, standard: null,
      raw: { targetMs: rawTarget, targetFrom, lockPct, sawtoothP95, hitches15x, hitches25x, discontinuities }, notComparable: `${path} was made with the old raw-millisecond figures and has no ring beside it to judge again` }
  }
  throw new Error(`${path} is neither a pace report nor a pace ring (schema ${(doc as { schema: unknown }).schema})`)
}

// ── --compare ──
if (opt.compare) {
  if (positionals.length !== 2) { console.error('--compare wants two paths: before.json after.json'); process.exit(2) }
  const [a, b] = positionals.map((p) => reportOf(p))
  const rows: [name: string, before: Figure, after: Figure, worse: number, noise: number][] = []
  // [name, before, after, which way is worse (1: up is worse, -1: down is worse), how much change counts]
  const add = (name: string, x: Figure, y: Figure, worse: number, noise: number) => rows.push([name, x, y, worse, noise])
  add('lockPct (vsyncs)', a.lockPct, b.lockPct, -1, 0.5)
  add('sawtoothP95 ms (vsyncs)', a.sawtoothP95, b.sawtoothP95, 1, 0.1)
  add('alternatingPct', a.alternatingPct, b.alternatingPct, 1, 0.5)
  add('hitchesMissed', a.hitchesMissed, b.hitchesMissed, 1, 0)
  add('hitches25x (vsyncs)', a.hitches25x, b.hitches25x, 1, 0)
  add('longestFreezeMs', a.longestFreezeMs, b.longestFreezeMs, 1, 0.25)
  // The old raw-millisecond figures, in both reports, so a run still compares with one made before the vsync figures.
  add('raw lockPct', a.raw?.lockPct, b.raw?.lockPct, -1, 0.5)
  add('raw sawtoothP95 ms', a.raw?.sawtoothP95, b.raw?.sawtoothP95, 1, 0.1)
  add('raw hitches15x', a.raw?.hitches15x, b.raw?.hitches15x, 1, 0)
  add('raw hitches25x', a.raw?.hitches25x, b.raw?.hitches25x, 1, 0)
  for (const k of ['p50', 'p95', 'p99', 'max'] as const) add(`presentDt ${k} ms`, a.presentDt?.[k], b.presentDt?.[k], 1, 0.25)
  for (const name of CPU_BUCKETS) for (const k of ['mean', 'p99'] as const) add(`cpu ${name} ${k}`, a.cpu?.[name]?.[k], b.cpu?.[name]?.[k], 1, 0.1)
  for (const name of GPU_BUCKETS) for (const k of ['mean', 'p99'] as const) add(`gpu ${name} ${k}`, a.gpu?.[name]?.[k], b.gpu?.[name]?.[k], 1, 0.1)
  const f = (v: Figure | boolean) => (v === null || v === undefined ? '-' : String(v))
  let worse = 0
  for (const [name, r] of [['before', a], ['after', b]] as const) {
    if (r.notComparable) console.log(`NOT COMPARABLE (${name}): ${r.notComparable}. Its lock, sawtooth and hitch rows below are blank; the raw rows and the per-pass times still compare.`)
    else if (r.recomputedFrom) console.log(`${name}: old-format report judged again in vsyncs from ${r.recomputedFrom}`)
    else if (r.periodUnchecked) console.log(`PERIOD UNCHECKED (${name}): ${r.periodUnchecked}`)
    if (r.periodMs) console.log(`${name}: period ${r.periodMs} ms (${r.periodFrom}${r.refreshHz ? `, ${r.refreshHz} Hz` : ''}), target ${r.targetVsyncs} vsync${r.targetVsyncs === 1 ? '' : 's'}${r.targetFps ? ` (${r.targetFps} fps)` : ''}`)
    if (r.run?.sizes) console.log(`${name}: canvas ${r.run.sizes.canvas?.join('x') ?? '-'}, drawn at ${r.run.sizes.render?.join('x') ?? '-'} (scale ${r.run.sizes.scale ?? '-'})${r.run.bench ? `, bench ${JSON.stringify(r.run.bench.cost)}` : ''}`)
  }
  console.log(`${'figure'.padEnd(26)}${'before'.padStart(10)}${'after'.padStart(10)}${'delta'.padStart(10)}`)
  for (const [name, x, y, dir, noise] of rows) {
    if ((x === null || x === undefined) && (y === null || y === undefined)) continue
    const delta = typeof x === 'number' && typeof y === 'number' ? Math.round((y - x) * 1000) / 1000 : null
    // A per-pass time counts as worse past its noise and 5% of what it was; a count or a share past its noise.
    const bad = delta !== null && delta * dir > noise && (!name.startsWith('cpu') && !name.startsWith('gpu') ? true : Math.abs(delta) > 0.05 * Math.abs(x!))
    if (bad) worse++
    console.log(`${name.padEnd(26)}${f(x).padStart(10)}${f(y).padStart(10)}${f(delta).padStart(10)}${bad ? '  WORSE' : ''}`)
  }
  console.log(`${worse} figure${worse === 1 ? '' : 's'} worse; standards after (vsyncs): lock ${f(b.standard?.lockPct)}, sawtooth ${f(b.standard?.sawtoothP95)}, no 2.5x hitch ${f(b.standard?.hitches25x)}`)
  process.exit(0)
}

// ── the strip: frame time against the target band, stacked buckets, event ticks ──
const hex = (h: string) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)]
const INK = { back: hex('#0d1017'), panel: hex('#151a24'), text: hex('#e8ecff'), dim: hex('#8b93ad'), band: hex('#1f4d35'), warn: hex('#e0a030'), bad: hex('#ff5a4a'), dot: hex('#ffffff') }
const CPU_INK = ['#5b8def', '#9b6bea', '#47c1a8', '#e8b04a', '#e8735a', '#c04a6a', '#7f8aa3'].map(hex)
const GPU_INK = ['#4aa3ff', '#6ee7b7', '#f6c453', '#f78c6b', '#c084fc', '#64748b', '#f472b6', '#a3e635'].map(hex)
const EVENT_INK = ['#4aa3ff', '#a3e635', '#ff5a4a', '#f6c453', '#c084fc', '#6ee7b7', '#f472b6', '#38bdf8', '#fb923c', '#e879f9'].map(hex)
/** Events drawn as a dotted line through the frame panel as well as a tick in their row. */
const SPARSE_EVENTS = new Set(['BREAKER_SMASH', 'CHECKPOINT_BURST'])

function drawStrip(dump: PaceDump, report: PaceReport, label = '') {
  const n = dump.frames
  const cols = Math.max(1, Math.min(n, 1200))
  const per = Math.max(1, Math.ceil(n / cols))
  const W = cols + 80, PAD = 70
  // The title in as many lines as the strip's width needs (a short run's strip is narrow): 6 px a character.
  const title = `PACE STRIP${label ? ` - ${label}` : ''} - TARGET ${report.targetVsyncs} VSYNC (${report.targetMs} MS) - LOCK ${report.lockPct ?? '-'}% - SAW P95 ${report.sawtoothP95 ?? '-'} MS - MISSED ${report.hitchesMissed} 2.5X ${report.hitches25x} - ${n} FRAMES${per > 1 ? ` (${per}/PX)` : ''}`
  const perLine = Math.max(10, Math.floor((W - 8) / 6)), titleLines: string[] = []
  for (const part of title.split(' - ')) {
    const last = titleLines.length - 1
    if (last >= 0 && titleLines[last].length + 3 + part.length <= perLine) titleLines[last] += ` - ${part}`
    else for (let k = 0; k < part.length; k += perLine) titleLines.push(part.slice(k, k + perLine))
  }
  const EV_ROW = 6
  // The legend's lines, laid out as `legend` below lays them: as many as the width needs.
  const legendWords = [...CPU_BUCKETS.filter((b) => b !== 'gapMs').map((name) => name.replace(/Ms$/, '')), ...GPU_BUCKETS, ...EVENT_NAMES.map((name) => name.replaceAll('_', '-'))]
  let legendLines = 1
  for (let lx = 4, k = 0; k < legendWords.length; k++) { const w = legendWords[k].length * 6 + 10; if (lx + w > W) { lx = 4; legendLines++ } lx += w + 6 }
  const topH = 160, gpuH = 80, evH = EVENT_NAMES.length * EV_ROW, legendH = 10 * legendLines + 14, titleH = 8 + 10 * titleLines.length
  const H = titleH + topH + 8 + gpuH + 8 + evH + 6 + legendH
  const img = canvas(W, H, INK.back)
  const target = report.targetMs
  const maxMs = Math.max(3 * target, 3 * (report.periodMs ?? target) + target, Math.min(6 * target, report.presentDt.max ?? 0))
  const yTop = titleH, yGpu = titleH + topH + 8, yEv = yGpu + gpuH + 8
  const yOf = (ms: number) => yTop + topH - Math.round((Math.max(0, Math.min(maxMs, ms)) / maxMs) * topH)
  rect(img, PAD, yTop, cols, topH, INK.panel)
  rect(img, PAD, yGpu, cols, gpuH, INK.panel)
  // The target band (the target's own refresh, half a period either side), the first missed refresh's line and the 2.5x line.
  const period = report.periodMs ?? target
  const missedMs = target + period, freezeMs = Math.ceil(2.5 * report.targetVsyncs) * period
  rect(img, PAD, yOf(target + period / 2), cols, Math.max(1, yOf(target - period / 2) - yOf(target + period / 2)), INK.band)
  for (let x = 0; x < cols; x += 4) { rect(img, PAD + x, yOf(missedMs), 2, 1, INK.warn); rect(img, PAD + x, yOf(freezeMs), 2, 1, INK.bad) }
  const cpuNames = CPU_BUCKETS.filter((b) => b !== 'gapMs')
  // With GPU times (pace-probe.ts reads the frame clock), the GPU panel stacks each column's frame with the most timed
  // buckets: the clock times its pace phase on every other frame it times, so the longest interval's frame may have
  // none. With no GPU bucket timed (no timestamp-query), it shows which passes ran: one row a bucket, never a bar of 0 ms.
  // (Here and below a pass with no time is null, which is not over 0.)
  const gpuTimed = GPU_BUCKETS.some((name) => dump.gpu[name]?.ms.some((v) => v! > 0))
  const timedIn = (i: number) => GPU_BUCKETS.reduce((k, name) => k + (dump.gpu[name]?.ms[i]! > 0 ? 1 : 0), 0)
  const rowH = Math.floor(gpuH / GPU_BUCKETS.length)
  for (let c = 0; c < cols; c++) {
    // The frame of the column with the longest interval: a hitch is never averaged away.
    let f = -1
    for (let i = c * per; i < Math.min(n, (c + 1) * per); i++) if (f < 0 || (dump.presentDtMs[i] ?? -1) > (dump.presentDtMs[f] ?? -1)) f = i
    if (f < 0) continue
    const x = PAD + c
    let acc = 0
    cpuNames.forEach((name, k) => { const v = dump.cpu[name]?.[f]!; if (v > 0) { const y0 = yOf(acc + v), y1 = yOf(acc); rect(img, x, y0, 1, Math.max(1, y1 - y0), CPU_INK[k]); acc += v } })
    let gacc = 0
    let g = f
    for (let i = c * per; i < Math.min(n, (c + 1) * per); i++) if (timedIn(i) > timedIn(g)) g = i
    const gScale = (ms: number) => yGpu + gpuH - Math.round((Math.min(target, ms) / target) * gpuH)
    if (gpuTimed) GPU_BUCKETS.forEach((name, k) => { const v = dump.gpu[name]?.ms[g]!; if (v > 0) { const y0 = gScale(gacc + v), y1 = gScale(gacc); rect(img, x, y0, 1, Math.max(1, y1 - y0), GPU_INK[k]); gacc += v } })
    else GPU_BUCKETS.forEach((name, k) => { for (let i = c * per; i < Math.min(n, (c + 1) * per); i++) if (dump.gpu[name]?.status[i] === 'untimed') { rect(img, x, yGpu + k * rowH + 1, 1, rowH - 2, GPU_INK[k]); break } })
    const dt = dump.presentDtMs[f]
    if (typeof dt === 'number') {
      // A late frame is a line from the target up to its interval, so a single one stands out at any width.
      if (Math.max(1, Math.round(dt / period)) > report.targetVsyncs) rect(img, x, yOf(dt), 1, Math.max(2, yOf(target) - yOf(dt)), Math.max(1, Math.round(dt / period)) >= Math.ceil(2.5 * report.targetVsyncs) ? INK.bad : INK.warn)
      else rect(img, x, yOf(dt) - 1, 1, 2, INK.dot)
    }
    for (let b = 0; b < EVENT_NAMES.length; b++) {
      let any = false
      for (let i = c * per; i < Math.min(n, (c + 1) * per); i++) if ((dump.events[i] ?? 0) & (1 << b)) any = true
      if (!any) continue
      rect(img, x, yEv + b * EV_ROW, 1, EV_ROW - 1, EVENT_INK[b])
      // The rare events (a breaker knocked down, a gate taken) are a line through the frame panel too, so where they fell
      // in the run is read against the frame times above them.
      if (SPARSE_EVENTS.has(EVENT_NAMES[b])) for (let y = yTop; y < yTop + topH; y += 3) rect(img, x, y, 1, 2, EVENT_INK[b])
    }
  }
  titleLines.forEach((line, k) => text(img, 4, 5 + 10 * k, line, INK.text))
  text(img, 4, yTop + 2, 'FRAME', INK.dim); text(img, 4, yTop + 11, 'MS', INK.dim)
  text(img, 4, yOf(target) - 3, `${Math.round(target * 10) / 10}`, INK.dim)
  text(img, 4, yOf(freezeMs) - 3, '2.5X', INK.bad)
  text(img, 4, yOf(missedMs) - 3, 'MISS', INK.warn)
  text(img, 4, yGpu + 2, 'GPU', INK.dim); text(img, 4, yGpu + 11, gpuTimed ? `0-${Math.round(target)}` : 'RAN', INK.dim)
  if (!gpuTimed) text(img, 4, yGpu + 20, 'UNTIMED', INK.warn)
  text(img, 4, yEv, 'EVENTS', INK.dim)
  let lx = 4, ly = yEv + evH + 8
  const legend = (s: string, ink: number[]) => { const w = s.length * 6 + 10; if (lx + w > W) { lx = 4; ly += 10 } rect(img, lx, ly + 1, 6, 6, ink); text(img, lx + 8, ly, s, INK.dim); lx += w + 6 }
  cpuNames.forEach((name, k) => legend(name.replace(/Ms$/, ''), CPU_INK[k]))
  GPU_BUCKETS.forEach((name, k) => legend(name, GPU_INK[k]))
  EVENT_NAMES.forEach((name, k) => legend(name.replaceAll('_', '-'), EVENT_INK[k]))
  return encodePng(img)
}

const out = resolve(opt.out)
/** Writes the report and the strip. `race` (a --race run): the result, and the racing line each hitch is placed on. */
const finish = (dump: PaceDump, extra: Record<string, unknown>, race: (RaceResult & { line: number[] }) | null = null) => {
  mkdirSync(out, { recursive: true })
  const targetMs = opt['target-ms'] ? Number(opt['target-ms']) : undefined
  const report: RunReport = { ...analysePace(dump, { targetMs, top: race ? 50 : undefined }), run: { ...extra, label: opt.label ?? null, probe: dump.meta } }
  if (race) {
    const { line, ...result } = race
    // Each hitch's place on the course: metres along the racing line from the start, and SF x, z metres.
    if (line) for (const h of report.topHitches) { const c = courseDistanceM(line, h.at[0], h.at[2]); h.courseM = c.alongM; h.offLineM = c.offM; h.sf = { x: h.at[0], z: h.at[2] } }
    report.race = result
    report.definitions.courseM = 'metres along the racing line (features/racing.ts racingLine) from its first point to the point nearest where the eye was when the late interval began; offLineM is how far the eye was from that point'
  }
  writeFileSync(join(out, 'pace-report.json'), `${JSON.stringify(report, null, 1)}\n`)
  writeFileSync(join(out, 'pace-strip.png'), drawStrip(dump, report, opt.label ? opt.label.toUpperCase() : ''))
  say(`${dump.frames} frames, period ${report.periodMs} ms (${report.periodFrom}), target ${report.targetVsyncs} vsync${report.targetVsyncs === 1 ? '' : 's'} = ${report.targetMs} ms (${report.targetFrom}): lock ${report.lockPct}%, sawtooth p95 ${report.sawtoothP95} ms (${report.alternatingPct}% of pairs alternate), ${report.hitchesMissed} frames missed a vsync, ${report.hitches25x} at 2.5x or worse, longest freeze ${report.longestFreezeMs} ms; raw ms: lock ${report.raw.lockPct}%, sawtooth ${report.raw.sawtoothP95} ms`)
  for (const h of report.topHitches.slice(0, 12)) say(`  frame ${h.frame}: ${h.presentDtMs} ms (${h.vsyncs} vsyncs) blamed on ${h.blame ? `${h.blame.kind} ${h.blame.bucket} (+${h.blame.excessMs} ms)` : 'nothing over its median'}${h.events.length ? `, events ${h.events.join(' ')}` : ''}, at ${h.at.join(', ')} m${h.courseM !== undefined ? ` (${h.courseM} m along the course)` : ''}`)
  if (report.topHitches.length > 12) say(`  ... ${report.topHitches.length - 12} more in the report`)
  say(`wrote ${join(out, 'pace-report.json')} and ${join(out, 'pace-strip.png')}`)
}

// ── --dump ──
if (opt.dump) {
  const dump: PaceDump = JSON.parse(readFileSync(resolve(opt.dump), 'utf8'))
  if (dump.schema !== PACE_SCHEMA) { console.error(`${opt.dump} is not a pace ring (schema ${dump.schema})`); process.exit(2) }
  finish(dump, { source: resolve(opt.dump) })
  process.exit(0)
}

// ── a run in a headed Chrome ──
/**
 * --race: F6 and Enter as a player presses them with the course picked, the ring emptied as the countdown begins, the
 * pilot driving from GO, and the page watched once a second until the player finishes, the race ends, or the time out.
 * Returns the result (what the report's `race` holds), the racing line, and every reason the run failed.
 */
async function driveRace(page: Page, tool: PaceTool): Promise<DrivenRace> {
  const id = opt.race!, failed: string[] = []
  const racing = <R>(fn: (arg: string | undefined) => R, arg?: string) => page.evaluate(fn, arg)
  // In the realm on foot first, as a player is when they press F6 (test/sf-race-hud.mjs waits the same): the landing
  // view's Explore is pressed once the realm has drawn (pressed before, as the --sf boot may, it is not taken).
  await page.waitForFunction(() => document.documentElement?.dataset?.failed === '1' || (globalThis.engine?.seen?.whole > 0 && globalThis.engine.explore), null, { timeout: 300_000 })
  if (await racing(() => globalThis.engine.explore!.state !== 'in')) await racing(() => globalThis.engine.explore!.go())
  const inRealm = await page.waitForFunction(() => globalThis.engine.explore?.state === 'in' && globalThis.engine.me?.feet, null, { timeout: 180_000 }).then(() => true, () => false)
  if (!inRealm) throw new Error(`not in the realm on foot (explore ${await racing(() => globalThis.engine.explore?.state)})`)
  await page.bringToFront()
  let opened = false
  for (let tries = 0; tries < 3 && !opened; tries++) {
    await page.keyboard.press('F6')
    opened = await page.waitForFunction(() => globalThis.engine.features.get('racing').menu?.isOpen, null, { timeout: 15_000 }).then(() => true, () => false)
  }
  if (!opened) throw new Error(`F6 did not open the Quick Race menu (racing ${await racing(() => globalThis.engine.features.get('racing').state)})`)
  const picked = await racing((id) => { const m = globalThis.engine.features.get('racing').menu!; m.select({ course: id }); return m.selection.course }, id)
  if (picked !== id) throw new Error(`the menu has no course ${id} (it picked ${picked}); see engine/sf/races/sf-courses.json`)
  await page.keyboard.press('Enter')
  const counting = await page.waitForFunction(() => { const s = globalThis.engine.features.get('racing').state; return s === 'countdown' || s === 'racing' }, null, { timeout: 180_000, polling: 16 }).then(() => true, () => false)
  await tool('reset')
  const course = await racing(() => globalThis.engine.features.get('racing').config?.course?.id ?? null)
  if (!counting) throw new Error(`the race never reached its countdown (state ${await racing(() => globalThis.engine.features.get('racing').state)})`)
  if (course !== id) throw new Error(`the race started is ${course}, not ${id}`)
  const startedAt = Date.now()
  say(`racing ${id}: recording from the countdown, time out ${seconds} s`)
  const pilotError = await page.evaluate(installRacePilot)
  if (pilotError) throw new Error(`the pilot could not start: ${pilotError}`)
  const line = await page.evaluate(() => (globalThis as PilotPage).__racePilot!.line)
  let state: RaceState = 'countdown', last = 0, pilot: PilotStatus | null = null
  // --stall N: a 1 Hz trace, and a screenshot and the street round the car when it has gone under 5 m in N seconds.
  const stallS = opt.stall !== undefined ? Number(opt.stall) : null
  const qaDir = join(out, 'qa'), trace: TraceRow[] = [], stalls: Stall[] = []
  let stall: Stall | null = null
  if (stallS !== null) mkdirSync(qaDir, { recursive: true })
  const shot = async (name: string): Promise<Stall['shot']> => {
    const path = join(qaDir, `${name}.png`)
    const from = (await tool('status')).framesRecorded
    await page.screenshot({ path })
    // (A screenshot holds the page's frames up: the ring frames it covered are kept with it, to be read as its own.)
    const to = (await tool('status')).framesRecorded
    say(`  stall: wrote ${path} (ring frames ${from}-${to})`)
    return { path, ringFrames: [from, to] }
  }
  const streetRound = () => page.evaluate(() => {
    const e = globalThis.engine, s = e.street, rid = e.alive?.riding, w = rid && e.alive.where(rid)
    const x = w ? w.at[0] : e.pose.x * 10, z = w ? w.at[2] : e.pose.z * 10
    // (The street's cars with how far off each is; what it threw; or nothing with no street.)
    let cars: unknown = null
    try { cars = s?.snapshot(x, z, 500).map((c) => ({ ...c, dM: Math.round(Math.hypot(c.x - x, c.z - z)) / 10 })) } catch (err) { cars = String(err) }
    return { carM: [x / 10, z / 10], kmh: e.alive?.telemetry?.kmh ?? null, riding: !!rid, cars }
  })
  while (Date.now() - startedAt < seconds * 1000) {
    await page.waitForTimeout(1000)
    let resets, at
    ;({ state, pilot, resets, at } = await page.evaluate(() => {
      const e = globalThis.engine, f = e.features.get('racing'), rid = e.alive?.riding, w = rid && e.alive.where(rid)
      return { state: f.state, pilot: (globalThis as PilotPage).__racePilot?.status() ?? null, resets: f.resets, at: { x: Math.round(w ? w.at[0] : e.pose.x * 10) / 10, z: Math.round(w ? w.at[2] : e.pose.z * 10) / 10, kmh: Math.round(e.alive?.telemetry?.kmh ?? 0), scale: e.scale ?? null, shed: e.governor?.shed ?? null, wrecks: f.wrecks ?? null } }
    }))
    if (stallS !== null) {
      const tS = (Date.now() - startedAt) / 1000
      trace.push({ tS, state, alongM: pilot?.alongM ?? null, recoveries: pilot?.recoveries ?? null, resets, ...at })
      const back = trace.findLast((q) => q.tS <= tS - stallS)
      if (state === 'racing' && back?.state === 'racing' && pilot && pilot.alongM - back.alongM! < 5) {
        if (!stall) {
          // (Whole once its shot and its street are in, on the next two lines.)
          stall = { fromS: back.tS, toS: tS, atM: pilot.alongM, toM: pilot.alongM } as Stall
          stall.shot = await shot(`stall-${stalls.length}-${Math.round(pilot.alongM)}m`)
          stall.street = await streetRound()
          stalls.push(stall)
          say(`  stall: under 5 m in ${stallS} s at ${pilot.alongM} m along the line, from ${Math.round(back.tS)} s`)
        }
        stall.toS = tS; stall.toM = pilot.alongM
      } else stall = null
    }
    if (state === 'finished' || state === 'idle' || pilot?.error) break
    if (Date.now() - last > 10_000) { last = Date.now(); say(`  ${Math.round((Date.now() - startedAt) / 1000)} s: ${state}, gate ${pilot?.taken}/${pilot?.total}, ${pilot?.alongM}/${pilot?.lineM} m along the line, ${pilot?.recoveries} recoveries, ${resets ?? 0} resets`) }
  }
  const recordedS = Math.round((Date.now() - startedAt) / 100) / 10
  pilot = await page.evaluate(() => (globalThis as PilotPage).__racePilot?.stop() ?? null)
  const after = await page.evaluate(() => {
    const f = globalThis.engine.features.get('racing'), r = f.race
    const standings = r ? r.standings().map((s) => ({ racerId: s.racerId, name: s.name, place: s.place, finished: s.finished, finishS: s.finishMs === null ? null : s.finishMs / 1000, taken: s.taken, total: s.total, distanceM: Math.round(s.distanceM) })) : []
    return { state: f.state, standings, rivals: f.rivals, rivalsOnStreet: f.rivalsOnStreet, cops: f.cops, clockS: r ? r.clockMs / 1000 : null, wrecks: f.wrecks ?? null, resets: f.resets ?? null }
  })
  const me = after.standings.find((s) => s.racerId === 'player')
  const finished = after.state === 'finished' && !!me?.finished
  if (pilot?.error) failed.push(`the pilot failed: ${pilot.error.split('\n')[0]}`)
  if (after.state === 'idle') failed.push('the race ended before the finish (busted, or ended)')
  else if (!finished) failed.push(`not finished in ${seconds} s (state ${after.state})`)
  if (me && me.taken < me.total) failed.push(`${me.taken} of ${me.total} gates taken`)
  // A pilot that had to back off a wall still finished by driving; the count says how cleanly.
  return {
    failed, line, trace, stalls,
    result: {
      course: id, finished, finishS: me?.finishS ?? null, place: me?.place ?? null, gatesTaken: me?.taken ?? pilot?.taken ?? 0, gatesTotal: me?.total ?? pilot?.total ?? 0,
      standings: after.standings, rivals: after.rivals, cops: after.cops, recordedS, pilot,
      // Wrecks the player's car had, and times it was put back on the course (features/racing.ts, #704).
      wrecks: after.wrecks, resets: after.resets,
      stalls: stallS === null ? null : stalls.map((x) => ({ fromS: x.fromS, toS: x.toS, atM: x.atM, toM: x.toM, shot: x.shot.path })),
    },
  }
}

/** Each stall's ring frames, from a second before its shot to its end (the ring's frame k is the k-th since the countdown). */
const stallFrames = (dump: PaceDump, stalls: Stall[]) => stalls.map((x) => {
  const [from] = x.shot.ringFrames
  const lo = Math.max(0, from - 60), hi = Math.min(dump.frames, from + Math.round((x.toS - x.fromS) * 60) + 60)
  const rows = []
  for (let i = lo; i < hi; i++) rows.push({ frame: i, presentDtMs: dump.presentDtMs[i], targetMs: dump.targetMs[i], events: EVENT_NAMES.filter((_, b) => (dump.events[i] ?? 0) & (1 << b)), eye: dump.eye[i], cpu: Object.fromEntries(CPU_BUCKETS.map((n) => [n, dump.cpu[n]?.[i] ?? null])) })
  return { ...x, ringFrames: [lo, hi], frames: rows }
})

/** What macOS says of its displays (name, pixels, refresh), so a report says what its intervals were measured on. */
const displays = () => {
  if (process.platform !== 'darwin') return null
  try {
    const doc: MacDisplays = JSON.parse(execFileSync('system_profiler', ['SPDisplaysDataType', '-json'], { encoding: 'utf8', timeout: 20_000 }))
    return doc.SPDisplaysDataType.flatMap((g) => (g.spdisplays_ndrvs ?? []).map((d) => ({ gpu: g.sppci_model ?? g._name, name: d._name, resolution: d._spdisplays_resolution ?? null, virtual: d['_spdisplays_display-vendor-id'] === '756e6b6e' })))
  } catch { return null }
}

const kit: GpuKit = await import(join(engine, 'test', 'kit.mjs'))
const seconds = opt.race ? Number(opt.timeout) : Number(opt.seconds)
const [vw, vh] = (opt.size ?? (opt.bench ? '1920x1080' : '1280x720')).split('x').map(Number)
if (opt.mode && opt.mode !== 'quality' && opt.mode !== 'performance') { console.error('--mode is quality or performance'); process.exit(2) }
const benchScale = opt.bench ? Number(opt.scale ?? 0.7) : null
if (benchScale !== null && !(benchScale >= 0.3 && benchScale <= 1)) { console.error('--scale is a render scale from 0.3 to 1 (0.5, 0.7 or 1)'); process.exit(2) }
if (opt.scale !== undefined && !opt.bench) { console.error('--scale pins the render scale for --bench; without it the governor steers'); process.exit(2) }
if (opt.stall !== undefined && !(opt.race && Number(opt.stall) > 0)) { console.error('--stall N wants --race and N seconds over 0'); process.exit(2) }
if (opt.race) opt.sf = true
// A race records from the countdown to the finish: the ring is sized for the time out at 60 fps (pace-probe.ts caps it).
// A bench run draws as fast as it can: sized for 300 fps (36,000 frames at most, two minutes at 300).
const ringFrames = opt.bench ? Math.min(36_000, Math.ceil(seconds * 300) + 600) : opt.race ? Math.ceil(seconds * 62) + 600 : 0
const query = `pace=1&rest=0&studio=1&headless=1${opt.mode ? `&mode=${opt.mode}` : ''}${ringFrames ? `&pace-frames=${ringFrames}` : ''}`
let back = () => {}, stopServer = () => {}, browser: Browser | null = null
try {
  back = await kit.turn({ maxMs: (seconds + Number(opt.settle) + 600) * 1000 })
  let address: string
  if (opt.url) address = `${opt.url}${opt.url.includes('?') ? '&' : '?'}${query}`
  else if (opt.sf) {
    const { resolveSfDist, studioModuleHandler }: typeof import('../engine/studio/game-hub.ts') = await import(join(engine, 'studio', 'game-hub.ts'))
    const { plain }: { plain: ServeFolder } = await import(join(engine, 'player', 'serve.mjs'))
    const dist = await resolveSfDist(opt.dist, engine)
    const site = await plain(dist, '127.0.0.1', 0, { extra: studioModuleHandler(engine) })
    stopServer = site.stop
    address = `${site.url}/sf/index.html?hour=12&rain=0&fog=0&${query}`
  } else {
    const server = await kit.serve()
    stopServer = server.stop
    address = `${server.url}/city?fly=0&${query}`
  }
  // --bench: vsync and the frame-rate limit off, so requestAnimationFrame runs as fast as the frame's cost allows (an
  // empty WebGPU page on Chrome 158 on the M1 Pro: 0.2 ms intervals, against 16.7 ms with them on, December 2026).
  browser = await kit.launchChrome({ ...kit.CHROME, headless: false, args: [...kit.CHROME.args, ...(opt.bench ? ['--disable-gpu-vsync', '--disable-frame-rate-limit'] : [])] })
  const context = await browser.newContext({ viewport: { width: vw, height: vh }, deviceScaleFactor: 1 })
  const page = await context.newPage()
  page.on('pageerror', (e) => say(`page error: ${e.message}`))
  page.on('console', (m) => { if (m.type() === 'error') say(`page console error: ${m.text().slice(0, 300)}`) })
  say(`opening ${address}`)
  await page.goto(address, { waitUntil: 'domcontentloaded', timeout: 120_000 })
  await page.waitForFunction(() => Boolean(globalThis.engine?.recorder || globalThis.engine?.world), null, { timeout: 180_000 })
  if (opt.sf) {
    await page.evaluate(async () => {
      if (globalThis.engine.studio) return
      // (`engine` has all that Studio asks of it; page-globals.ts does not name `flowing`, `place` and `cut`.)
      // @ts-expect-error -- the address `studioModuleHandler` gives Studio at, not a path on disk; its type is said here
      const studio: typeof import('../engine/page/studio/index.ts') = await import('/__vw-studio/page/studio/index.ts')
      await studio.bootStudio({ engine: globalThis.engine as typeof globalThis.engine & StudioEngineHandle, canvas: (document.querySelector<HTMLCanvasElement>('body > canvas') ?? document.querySelector('canvas'))! })
    })
    await page.evaluate(() => globalThis.engine.explore?.go?.()).catch((e) => say(`explore: ${e.message}`))
  }
  await page.waitForFunction(() => globalThis.engine?.studio?.registry?.list?.().some((e) => e.id === 'pace'), null, { timeout: 120_000 })
  const tool: PaceTool = (name, args = {}) => page.evaluate(async ([name, args]: [name: string, args: Record<string, unknown>]) => {
    const st = globalThis.engine.studio!
    const t = st.registry.list().find((e) => e.id === 'pace')!.gameTools!.find((g) => g.name === name)!
    return t.run(st.ctx, args)
  }, [name, args] as [name: string, args: Record<string, unknown>]) as Promise<PaceAnswers[typeof name]>
  const settled = await page.waitForFunction(() => { const s = globalThis.engine?.world?.stats; return s && s.wanted === 0 && s.stale === 0 }, null, { timeout: Number(opt.settle) * 1000 }).then(() => true, () => false)
  if (!settled) say(`the world was still being made after ${opt.settle} s: recording anyway`)
  if (opt.mode) await page.evaluate((m) => { globalThis.engine.perf.mode = m }, opt.mode as PerfMode)
  if (opt.fps !== undefined) await page.evaluate((f) => { globalThis.engine.perf.rate = f }, Number(opt.fps))
  if (opt.bench) {
    // Every refresh drawn (the pacer off) at the pinned scale: `engine.scale` pins the governor (no step shed).
    await page.evaluate((scale) => { globalThis.engine.perf.rate = 0; globalThis.engine.scale = scale }, benchScale!)
    // (Two seconds for the pinned scale to be drawn: the upscaler's render size is the last frame's.)
    await page.waitForTimeout(2000)
  }
  if (opt.eval) await page.evaluate(async (body) => { await new Function(`return (async () => { ${body} })()`)() }, opt.eval)
  /** The sizes the page draws at, and (bench) the march's GPU span as the frame clock smooths it. */
  const sizesNow = () => page.evaluate((): PageSizes => {
    const e = globalThis.engine, c = document.querySelector<HTMLCanvasElement>('body > canvas') ?? document.querySelector('canvas')
    const st = e.upscaler?.stats?.() ?? null, scale = e.scale ?? null
    const render: Size | null = st?.renderSize ? [st.renderSize[0], st.renderSize[1]] : c && scale ? [Math.round(c.width * scale), Math.round(c.height * scale)] : null
    return { viewport: [innerWidth, innerHeight], devicePixelRatio, canvas: c ? [c.width, c.height] : null, scale, render, renderFrom: st?.renderSize ? 'upscaler' : 'canvas x scale', shed: e.governor?.shed ?? null, pinned: e.graphics?.pinned ?? null, gpuMarchMs: e.gpuMs ?? null, cpuMs: e.cpuMs ?? null, lockedFps: e.perf?.lockedFps ?? null, refreshHz: e.perf?.refreshHz ?? null }
  })
  const benchGpu: (number | null)[] = []
  let sizes = null
  const race = opt.race ? await driveRace(page, tool) : null
  if (!race) {
    await tool('reset')
    sizes = { start: await sizesNow() }
    say(`recording ${seconds} s${opt.bench ? ` (bench: canvas ${sizes.start.canvas?.join('x')}, drawn at ${sizes.start.render?.join('x')})` : ''}`)
    for (let t = 0; t < seconds; t++) {
      await page.waitForTimeout(1000)
      if (opt.bench) benchGpu.push(await page.evaluate(() => globalThis.engine.gpuMs ?? null))
    }
  }
  sizes = { ...(sizes ?? {}), end: await sizesNow() }
  const status = await tool('status')
  const dump = await tool('dump')
  const perf = await page.evaluate(() => { const p = globalThis.engine.perf; return { mode: p?.mode ?? null, rate: p?.rate ?? null, tier: p?.tier ?? null, refreshHz: p?.refreshHz ?? null, lockedFps: p?.lockedFps ?? null, intervalMs: p?.interval ?? null } })
  const gpuFaults = await page.evaluate(() => (globalThis.engine.gpu?.faults ?? []).slice(0, 20))
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, 'ring.json'), JSON.stringify(dump))
  // A run that drew nothing says why, and fails: a report of 0 frames is not a clean bill. Nor is a ring that wrapped
  // (its first frames are gone), nor a race that was not finished.
  const lost = gpuFaults.some((f) => String(f).startsWith('lost'))
  const failed: string[] = []
  if (!dump.frames) failed.push(`${dump.frames} frames recorded`)
  if (lost) failed.push('the GPU device was lost')
  if (status.framesRecorded > status.capacity) failed.push(`${status.framesRecorded} frames recorded into a ring of ${status.capacity}: the first ${status.framesRecorded - status.capacity} are lost`)
  if (race) failed.push(...race.failed)
  if (race) race.result.failed = race.failed
  let bench: Bench | null = null
  if (opt.bench) {
    const s = sizes.end, want = [vw, vh]
    if (!s.canvas || s.canvas[0] !== want[0] || s.canvas[1] !== want[1]) failed.push(`bench: the canvas is ${s.canvas?.join('x')}, not ${want.join('x')}`)
    if (s.scale === null || Math.abs(s.scale - benchScale!) > 0.005) failed.push(`bench: the scale is ${s.scale}, not ${benchScale}`)
    if (s.shed) failed.push(`bench: ${s.shed} quality steps shed (the governor was not off)`)
    if (s.lockedFps !== null && s.refreshHz !== null && s.lockedFps < s.refreshHz - 0.5) failed.push(`bench: the pacer locks at ${s.lockedFps} fps, not every refresh`)
    // The per-frame cost: each interval (uncapped, it is the frame's cost, CPU or GPU, whichever is longer), the main
    // thread's own work in the frame (every CPU bucket but the idle gap), and the march's GPU span (the frame clock's pair,
    // smoothed, sampled once a second: the whole GPU frame is at least this).
    const dts = dump.presentDtMs.filter((v): v is number => typeof v === 'number' && v < 1000)
    const work = dump.presentDtMs.map((_, i) => CPU_BUCKETS.filter((b) => b !== 'gapMs').reduce((a, b) => a + (dump.cpu[b]?.[i] ?? 0), 0)).filter((v, i) => dump.drawn[i] && v > 0)
    const q = (v: readonly number[], p: number) => { const x = percentile(v, p); return x === null ? null : Math.round(x * 100) / 100 }
    const gpu = benchGpu.filter((v): v is number => typeof v === 'number' && v > 0)
    bench = {
      vsync: 'off (--disable-gpu-vsync --disable-frame-rate-limit): intervals are cost, not refreshes', scale: benchScale, backbuffer: s.canvas, drawnAt: s.render,
      cost: { frameMs: { p50: q(dts, 50), p95: q(dts, 95), p99: q(dts, 99) }, fps: dts.length ? Math.round((1000 / percentile(dts, 50)!) * 10) / 10 : null, cpuWorkMs: { p50: q(work, 50), p95: q(work, 95) }, gpuMarchMs: { p50: q(gpu, 50), max: gpu.length ? Math.round(Math.max(...gpu) * 100) / 100 : null, samples: gpu.length } },
    }
    say(`bench: ${s.canvas?.join('x')} backbuffer drawn at ${s.render?.join('x')} (scale ${s.scale}): frame p50 ${bench.cost.frameMs.p50} ms (${bench.cost.fps} fps), p95 ${bench.cost.frameMs.p95} ms; main-thread work p50 ${bench.cost.cpuWorkMs.p50} ms, p95 ${bench.cost.cpuWorkMs.p95} ms; march GPU span p50 ${bench.cost.gpuMarchMs.p50} ms`)
  }
  if (race?.stalls?.length) {
    writeFileSync(join(out, 'qa', 'stalls.json'), JSON.stringify(stallFrames(dump, race.stalls), null, 1))
    say(`stalls: ${race.stalls.length} (${race.stalls.map((x) => `${x.atM}-${x.toM} m, ${Math.round(x.fromS)}-${Math.round(x.toS)} s`).join('; ')}): ${join(out, 'qa', 'stalls.json')}`)
  }
  if (race && opt.stall !== undefined) writeFileSync(join(out, 'qa', 'trace.json'), JSON.stringify(race.trace))
  say(`sizes: viewport ${sizes.end.viewport.join('x')} at ${sizes.end.devicePixelRatio} device px, canvas ${sizes.end.canvas?.join('x')}, drawn at ${sizes.end.render?.join('x')} (scale ${sizes.end.scale}, ${sizes.end.renderFrom}); refresh ${sizes.end.refreshHz} Hz, lock ${sizes.end.lockedFps} fps`)
  finish(dump, { address: address.replace(/#.*/, ''), seconds: race ? race.result.recordedS : seconds, settled, perf, gpuFaults, viewport: [vw, vh], sizes, bench, headed: true, displays: displays(), chrome: browser.version() }, race ? { ...race.result, line: race.line } : null)
  if (race) say(`race: ${race.result.finished ? `finished in ${race.result.finishS} s, place ${race.result.place} of ${race.result.standings.length}` : 'NOT finished'}, gates ${race.result.gatesTaken}/${race.result.gatesTotal}, pilot ${JSON.stringify(race.result.pilot)}`)
  // A run that passes only because nothing was stamped proves nothing about the clock: --require-timed names the buckets
  // that must each have been timed.
  const report = analysePace(dump)
  say(`GPU buckets timed / untimed / idle: ${GPU_BUCKETS.map((b) => `${b} ${report.gpu[b].timed}/${report.gpu[b].untimed}/${report.gpu[b].idle}`).join(', ')}; clock frames ${dump.meta.clockFrames ?? '-'}, tick GCD ${dump.meta.gpuTickNs ?? '-'} ns`)
  const never = (opt['require-timed'] ?? '').split(',').filter(Boolean).filter((b) => !(report.gpu[b]?.timed > 0))
  if (never.length) failed.push(`never timed: ${never.join(', ')}`)
  if (failed.length) { say(`FAILED: ${failed.join('; ')}${gpuFaults.length ? `; GPU faults: ${gpuFaults.join(' | ')}` : ''}`); process.exitCode = 1 }
} finally {
  await browser?.close().catch(() => {})
  stopServer()
  back()
}
process.exit(process.exitCode ?? 0)
