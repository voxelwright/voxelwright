#!/usr/bin/env node
// The streaming bench (#704): one command that carries the eye along a race course at a fixed speed and says what the
// stream did in every frame's interval and what kept each late frame waiting. No pilot and no luck: the eye is on a
// rail (the racer's route through every gate, features/racing.ts `racingLine`), at car height, where it is by the
// clock, so two runs at one speed ask the world for the same sectors and far tiles in the same seconds.
//
//   node scripts/stream-bench.ts [--course bay-to-broadway] [--speeds 0,20,40,80] [--mode quality|performance]
//                                 [--dist DIR] [--out DIR] [--from 0] [--to M] [--dwell 45] [--repeat 1] [--label TEXT]
//       Serves an SF release build (engine/dist-sf, or --dist: `node engine/sf/build.ts --fast --out DIR`), opens it in
//       a headed Chrome with both probes on (`?pace=1&stream=1`, after taking a GPU turn, engine/test/kit.mjs), steps
//       into the realm, and for each speed in metres a second: puts the eye at the start, waits for the world round it,
//       empties both rings, runs the rail to the course's end (or --to metres), and reads the rings back. Speed 0
//       stands at the start for --dwell seconds: the control, with street life and the picture but no stream. The
//       street's traffic and people are the AI on the road, spawned and let go round the eye as it moves (the report
//       counts the moving cars within 150 m). A race's rivals are not here: they top out near 25 m/s (the Gate 2
//       pilot's best was 91 km/h), so a rail at 40 to 80 m/s leaves them behind in seconds; a race at the same settings
//       is `scripts/frame-pace.ts --race`. `--query asknow=1` adds to the page's address; given more than once, each
//       is a session of its own in the same browser and GPU turn, written to its own folder under --out.
//   node scripts/stream-bench.ts --race [--course bay-to-broadway] [--mode quality|performance] [--dist DIR] [--out DIR]
//       A race instead of the rail: F6 and Enter as a player presses them, the race pilot driving (scripts/race-pilot.ts,
//       as `scripts/frame-pace.ts --race` does), both probes recording from the countdown to the finish. It is not
//       repeatable as the rail is (traffic and rivals differ run to run); it is the way to put a race's late frames
//       in the classes below, with the cars, crashes and stalls a rail has none of. Writes `race/`.
//   node scripts/stream-bench.ts --compare before/stream-bench.json after/stream-bench.json
//       Prints each speed's figures side by side.
//   node scripts/stream-bench.ts --judge DIR/v40
//       Judges again the rings a run left (ring.json and stream.json), with no browser: for a new figure or class.
//
// Writes into --out (default ./stream-bench-out): per run `v<speed>[-r<k>]/` with ring.json and pace-report.json (the
// pace probe's, so `scripts/frame-pace.ts --compare` reads them), stream.json and stream-report.json; and
// stream-bench.json, the table. The figures and their definitions are engine/page/stream-probe.ts `analyseStream`.
//
// A late frame is an interval of 1.5 targets or more. Each is put in one class by what the interval's own rows show:
// main-thread (a rAF callback ran late; `by` names sectors, far, a script the browser named, gc?, or unknown),
// no-refresh (the thread was free and the browser offered no refresh: the GPU queue or the compositor), frame-work
// (the frame before overran in its own laps) or pacer (refreshes were offered and let go by).
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { loadavg } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import type { Browser } from 'playwright'
import type { RaceState } from '../engine/page/features/racing.ts'
import type { PaceDump, PaceReport } from '../engine/page/pace-probe.ts'
import type { PerfMode } from '../engine/page/perf-mode.ts'
import type { LateFrame, Stall, StreamDump, StreamReport } from '../engine/page/stream-probe.ts'
import type { StudioEngineHandle } from '../engine/page/studio/types.ts'
import type { PageEngine } from './typescript/page-globals.ts'
import type { GpuKit, MacDisplays, PilotPage, PilotStatus, ServeFolder } from './frame-pace.ts'

/** A CPU profile as the browser's `Profiler.stop` gives it, as far as it is read. (The protocol marks the samples and their times optional; a profile that was started and stopped has both.) */
export interface CpuProfile {
  nodes: { id: number; callFrame: { functionName: string; url: string; lineNumber: number }; children?: number[] }[]
  /** The node each sample was in, and the microseconds since the one before. */
  samples: number[]
  timeDeltas: number[]
}

/** Which way a paired switch is set: the old, the new, or no switch. */
type Arm = 'A' | 'B' | null
type LoadAverage = number[]
/** The page's engine with the tunnel floor's height under a point, all in cells (the game's main/telemetry.ts; page-globals.ts does not name it). */
type TunnelEngine = PageEngine & { tunnelY?(x: number, z: number): number }
/** What a paired arm is judged by (`pagePaired`). */
type PairedFigures = ReturnType<typeof pagePaired>
/** Where the rail is, and what it met. */
interface RailStatus { alongM: number; done: boolean; buried: number; samples: number; carsMean: number | null; carsMax: number }
interface StreamRail {
  lineM: number
  stand(fromM: number): void
  start(speed: number, fromM: number, toM: number): void
  status(): RailStatus
  stop(): void
}
declare global {
  /** The rail, once `installRail` has run in the page. */
  var __streamRail: StreamRail
}

/** A stream report with its late frames placed on the line. */
interface PlacedReport extends StreamReport { lates: (LateFrame & { courseM?: number })[] }
/** A run of the rail or of the race: its stream report, and how it was made. A run judged again (--judge) has only what its folder kept. */
interface BenchRun extends PlacedReport {
  /** Metres a second along the rail (`?`: a folder that does not say). */
  speed: number | 'race' | '?'
  repeat: number
  /** The rings' rows line up. */
  aligned?: boolean
  contended?: boolean
  load?: [before: LoadAverage, after: LoadAverage]
  wallS?: number
  /** From the last drawn frame's start to the dump. */
  sinceFrameMs?: number | null
  gpuFaults?: string[]
  pace?: Pick<PaceReport, 'lockPct' | 'hitchesMissed' | 'hitches25x' | 'longestFreezeMs' | 'periodMs' | 'targetMs'>
  rail?: RailStatus
  /** Sectors made in the run by each box's makers, and their ms a sector. */
  boxes?: { made: number; msEach: number | null }[]
  makers?: number
}
interface RaceRun extends BenchRun { finished: boolean; beside: string[]; pilot: PilotStatus | null }
interface RailRun extends BenchRun {
  arm: Arm
  paired: string | null
  shared: boolean
  held: PairedFigures
  settled: boolean
  /** Seconds of the run that are in no row: the page was not drawing. */
  stalledS: number
  stalls?: { budgetMs: number; count: number; worst: Stall[] }
}
/** What --compare and --judge read of a stream-bench.json. */
interface BenchDoc { label: string | null; mode: string; contended: boolean; load?: LoadAverage; chrome: string; line?: number[]; runs: BenchRun[] }

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const engine = join(root, 'engine')
const { analysePace, CPU_BUCKETS, PACE_SCHEMA }: typeof import('../engine/page/pace-probe.ts') = await import(join(engine, 'page', 'pace-probe.ts'))
const { analyseStream, stallsOver, STREAM_SCHEMA }: typeof import('../engine/page/stream-probe.ts') = await import(join(engine, 'page', 'stream-probe.ts'))
const { courseDistanceM, installRacePilot }: typeof import('./race-pilot.ts') = await import(join(root, 'scripts', 'race-pilot.ts'))

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    course: { type: 'string', default: 'bay-to-broadway', description: 'the course whose racing line is the rail (sf-courses.json id)' },
    speeds: { type: 'string', default: '0,20,40,80', description: 'rail speeds, metres a second (0: stand at the start, the control)' },
    mode: { type: 'string', default: 'quality', description: 'quality (locked 30) or performance (every refresh)' },
    dist: { type: 'string', description: 'the SF release build to serve (default engine/dist-sf, else the main checkout\'s)' },
    out: { type: 'string', default: 'stream-bench-out', description: 'where the rings and reports go' },
    from: { type: 'string', default: '0', description: 'metres along the line the rail starts at' },
    to: { type: 'string', description: 'metres along the line the rail ends at (default: the line\'s end)' },
    dwell: { type: 'string', default: '45', description: 'seconds a speed of 0 stands' },
    repeat: { type: 'string', default: '1', description: 'runs of each speed' },
    eye: { type: 'string', default: '1.3', description: 'the eye\'s height over the road, metres' },
    size: { type: 'string', default: '1280x720', description: 'the page\'s viewport, CSS pixels' },
    settle: { type: 'string', default: '90', description: 'seconds to wait for the world round the start before each run' },
    label: { type: 'string', description: 'a word for the report' },
    query: { type: 'string', multiple: true, description: 'more of the page\'s address (e.g. asknow=1); given more than once, each is a session of its own in the same GPU turn, written to its own folder: a switch measured both ways on one build' },
    'quiet-wait': { type: 'string', default: '300', description: 'seconds to wait for every GPU turn before measuring beside others (CONTENDED)' },
    compare: { type: 'boolean', description: 'print two stream-bench.json tables side by side (two paths)' },
    race: { type: 'boolean', description: 'instead of the rail: drive the course\'s race with the race pilot, both probes on, countdown to finish' },
    timeout: { type: 'string', default: '600', description: 'with --race: seconds before an unfinished race is given up' },
    judge: { type: 'string', description: 'judge again the rings a run left in this folder (v<speed>/), with no browser' },
    'stall-budget': { type: 'string', description: 'ms: name every hold of the page\'s thread over it in each run (stream-probe.ts `stallsOver`) and exit 1 if any (#704: 8)' },
    shared: { type: 'boolean', description: 'one ordinary GPU turn, beside whatever else draws (no wait for every turn): for interleaved A/B, where both arms see the same contention' },
    paired: { type: 'string', description: 'a switch the rail alternates in one page, old (A) then new (B), --repeat pairs at each speed. No switch is left since World.tidyOnMakers was retired (#1876). Reports each arm\'s median and the paired differences, B - A' },
    profile: { type: 'boolean', description: 'a CPU profile of the page\'s thread over each rail run or the race (CDP): main.cpuprofile and profile.json (ms a second by function, self and with callees). It costs the thread a little: name work with it, never time frames with it' },
    help: { type: 'boolean', short: 'h', description: 'this text' },
  },
})
const say = (s: string) => console.log(`stream-bench: ${s}`)
if (opt.help) {
  console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).map((l) => l.slice(3)).join('\n'))
  process.exit(0)
}

const f = (v: string | number | null | undefined, w = 8) => String(v === null || v === undefined ? '-' : v).padStart(w)
/** One line a run: what the table and --compare print. */
const row = (r: BenchRun) => `${f(`${r.speed} m/s${r.repeat ? ` #${r.repeat + 1}` : ''}`, 11)}${f(r.frames, 7)}${f(r.seconds, 7)}${f(r.dtMs.p50, 7)}${f(r.dtMs.p99, 7)}${f(r.dtMs.max, 7)}${f(r.late, 6)}${f(r.late25, 6)}${f(r.latePerMin, 8)}${f(r.stream.takesPerS, 8)}${f(r.stream.makersBusy, 7)}${f(r.stream.takeMB, 8)}${f(r.stream.farTiles, 6)}${f(r.stream.takeMs.max, 8)}${f(r.stream.farMs.max, 7)}${f(r.stream.wantedPct, 8)}${f(r.gpuDoneMs.p50, 7)}${f(r.gpuDoneMs.p99, 7)}${f(r.rafLateMs.max, 8)}  ${Object.entries(r.by).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${v} ${k}`).join('; ') || 'none late'}`
const HEAD = `${f('speed', 11)}${f('frames', 7)}${f('s', 7)}${f('dt p50', 7)}${f('p99', 7)}${f('max', 7)}${f('late', 6)}${f('2.5x', 6)}${f('late/min', 8)}${f('takes/s', 8)}${f('makers', 7)}${f('take MB', 8)}${f('far', 6)}${f('take ms^', 8)}${f('far ms^', 7)}${f('wanted%', 8)}${f('gpu p50', 7)}${f('p99', 7)}${f('rafLate^', 8)}  late frames by cause`

// ── --compare ──
if (opt.compare) {
  if (positionals.length !== 2) { console.error('--compare wants two paths: before/stream-bench.json after/stream-bench.json'); process.exit(2) }
  const [a, b]: BenchDoc[] = positionals.map((p) => JSON.parse(readFileSync(resolve(p), 'utf8')))
  console.log(HEAD)
  for (const [name, doc] of [['before', a], ['after', b]] as const) {
    console.log(`${name}: ${doc.label ?? ''} ${doc.mode}${doc.contended ? ' CONTENDED' : ''}, load ${doc.load?.join(' ')}, ${doc.chrome}`)
    for (const r of doc.runs) console.log(row(r))
  }
  process.exit(0)
}

/**
 * Judges a run's two rings (read in one task, so their rows line up): the pace report, and the stream report with
 * each late frame placed on the line. One copy for a run and for --judge.
 */
const judge = (pace: PaceDump, stream: StreamDump, line: readonly number[] | null) => {
  const paceReport = analysePace(pace)
  const aligned = pace.frames === stream.frames
  const work = pace.presentDtMs.map((_, i) => CPU_BUCKETS.reduce((a, b) => (b === 'gapMs' ? a : a + (pace.cpu[b][i] ?? 0)), 0))
  // (A ring too short to measure a period from has null for it, which analyseStream takes as not given.)
  const report: PlacedReport = analyseStream(stream, { targetMs: paceReport.targetMs, periodMs: paceReport.periodMs!, workMs: aligned ? work : undefined, top: 60 })
  if (line) { const l = Float64Array.from(line); for (const h of report.lates) h.courseM = courseDistanceM(l, h.at[0], h.at[2]).alongM }
  return { paceReport, report, aligned }
}
/** What a run says beside its row. */
const tell = (run: BenchRun) => {
  console.log(HEAD); console.log(row(run))
  if (run.boxes) say(`  sectors made by box (makers' ms each): ${run.boxes.map((b, i) => `${i}: ${b.made} (${b.msEach ?? '-'})`).join(', ')}`)
  say(`  GPU done before late frames: median ${run.gpuDoneBeforeLate.p50} ms over ${run.gpuDoneBeforeLate.frames}, the run's median ${run.gpuDoneMs.p50}, p95 ${run.gpuDoneMs.p95}${run.makers ? `; ${run.makers} makers` : ''}`)
  say(`  GPU done p50/p95 ms by what the interval sent: quiet ${run.gpuDoneBy.quiet.p50}/${run.gpuDoneBy.quiet.p95} (${run.gpuDoneBy.quiet.frames} frames), uploads ${run.gpuDoneBy.uploads.p50}/${run.gpuDoneBy.uploads.p95} (${run.gpuDoneBy.uploads.frames}), sun tiles ${run.gpuDoneBy.sun.p50}/${run.gpuDoneBy.sun.p95} (${run.gpuDoneBy.sun.frames})`)
  say(`  whole ahead of the eye, m (p5/median; p5 as seconds of travel): the finest box ${run.stream.aheadM[0].p5}/${run.stream.aheadM[0].p50} (${run.stream.aheadM[0].p5S} s), the next ${run.stream.aheadM[1].p5}/${run.stream.aheadM[1].p50} (${run.stream.aheadM[1].p5S} s); sectors wanted on ${run.stream.wantedPct}% of frames, ${run.stream.makersBusy} makers busy`)
  say(`  World.update's parts, ms an interval (p99/most): ${Object.entries(run.stream.update).map(([k, v]) => `${k} ${v.p99}/${v.max}`).join(', ')}`)
  if (run.stream.held) say(`  the page's handlers, longest hold an interval, ms (p99/most, intervals of 8 ms or more): ${Object.entries(run.stream.held).map(([k, v]) => `${k} ${v.p99}/${v.max} (${v.over8})`).join(', ')}`)
  say(`  late by eye speed (m/s): ${run.lateBySpeed.map((b) => `${b.mps}: ${b.pct ?? '-'}% of ${b.intervals}`).join(', ')}`)
  say(`  late with stream work ${run.lateWithStream.pct}% of ${run.lateWithStream.intervals}, without ${run.lateWithoutStream.pct}% of ${run.lateWithoutStream.intervals}; late by makers busy: ${run.lateByMakers.map((b) => `${b.makers}: ${b.pct ?? '-'}% of ${b.intervals}`).join(', ')}${run.rail ? `; street cars near ${run.rail.carsMean} (most ${run.rail.carsMax})` : ''}`)
  for (const h of run.lates.slice(0, 8)) say(`  late ${h.dtMs} ms at ${h.courseM ?? '?'} m: ${h.class} (${h.by}); rAF late ${h.rafLateMs}, hole ${h.rafHoleMs}, ${h.rafTicks} ticks; GPU done before ${h.gpuDoneBeforeMs}; sectors ${h.takes} in ${h.takeMs} ms, far ${h.farTiles} in ${h.farMs} ms, ${h.uploadKB} KB; frame work before ${h.workBeforeMs}${h.update ? ` (world.update ${h.update})` : ''}${h.held ? `; held by ${h.held}` : ''}; heap ${h.heapDropMB > 0 ? 'fell' : 'grew'} ${Math.abs(h.heapDropMB)} MB`)
}

/**
 * What a paired arm is judged by, from its stream ring: the page's thread held by `World.update` (its parts summed, a
 * frame: the mean, the 99th percentile and the most), merging alone (`tidy`, the most), and the holds over 8 ms by
 * anything the probe names (stream-probe.ts `stallsOver`).
 */
function pagePaired(d: StreamDump) {
  const n = d.frames, up = new Array<number>(n).fill(0)
  for (const name of ['move', 'plan', 'send', 'flush']) for (let i = 0; i < n; i++) up[i] += d.update?.[name]?.[i] ?? 0
  const s = [...up].sort((a, b) => a - b), r2 = (v: number) => Math.round(v * 100) / 100
  return {
    updateMeanMs: r2(up.reduce((a, b) => a + b, 0) / Math.max(1, n)), updateP99Ms: r2(s[Math.floor(0.99 * (n - 1))] ?? 0), updateMaxMs: r2(s[n - 1] ?? 0),
    tidyMaxMs: r2(Math.max(0, ...(d.update?.tidy ?? []))), stallsOver8: stallsOver(d, 8).length,
  }
}

/** A CDP CPU profile as ms a second by function (`name file:line`), self and with its callees, the 60 heaviest of each. */
function profileByFunction(p: CpuProfile) {
  const byId = new Map(p.nodes.map((n) => [n.id, n])), up = new Map<number, number>()
  for (const n of p.nodes) for (const c of n.children ?? []) up.set(c, n.id)
  const name = (n: CpuProfile['nodes'][number]) => `${n.callFrame.functionName || '(anonymous)'} ${n.callFrame.url.split('/').pop()}:${n.callFrame.lineNumber + 1}`
  const self = new Map<string, number>(), total = new Map<string, number>()
  let ms = 0
  for (let i = 0; i < p.samples.length; i++) {
    const dt = (p.timeDeltas[i] ?? 0) / 1000, leaf = byId.get(p.samples[i])!
    ms += dt
    self.set(name(leaf), (self.get(name(leaf)) ?? 0) + dt)
    const seen = new Set<string>()
    for (let id: number | undefined = leaf.id; id !== undefined; id = up.get(id)) { const k = name(byId.get(id)!); if (!seen.has(k)) { seen.add(k); total.set(k, (total.get(k) ?? 0) + dt) } }
  }
  const s = ms / 1000, top = (m: Map<string, number>) => [...m].sort((a, b) => b[1] - a[1]).slice(0, 60).map(([k, v]) => [k, Math.round((v / s) * 100) / 100])
  return { seconds: Math.round(s * 10) / 10, self: top(self), total: top(total) }
}

// ── --judge ──
if (opt.judge) {
  const dir = resolve(opt.judge)
  const pace: PaceDump = JSON.parse(readFileSync(join(dir, 'ring.json'), 'utf8')), stream: StreamDump = JSON.parse(readFileSync(join(dir, 'stream.json'), 'utf8'))
  let was: Partial<BenchRun> = {}, bench: Partial<BenchDoc> = {}
  try { was = JSON.parse(readFileSync(join(dir, 'stream-report.json'), 'utf8')) } catch { /* rings alone */ }
  try { bench = JSON.parse(readFileSync(join(dir, '..', 'stream-bench.json'), 'utf8')) } catch { /* no table beside it */ }
  const { report } = judge(pace, stream, bench.line ?? null)
  const run: BenchRun = { speed: was.speed ?? '?', repeat: was.repeat ?? 0, rail: was.rail, boxes: was.boxes, ...report }
  tell(run)
  if (opt.out !== 'stream-bench-out') { mkdirSync(resolve(opt.out), { recursive: true }); writeFileSync(join(resolve(opt.out), 'stream-report.json'), `${JSON.stringify({ ...was, ...report }, null, 1)}\n`) }
  process.exit(0)
}

/** Page side: the racing line of a course, x, z cells, without starting its race (null: no router, or a gate off the graph). */
async function courseLine(id: string): Promise<{ line: number[]; error?: undefined } | { error: `no ${string}` }> {
  const e = globalThis.engine
  // The junction graph is asked for by the first race (street.ts `macro.load`); the bench asks as a race would.
  const loaded = e.street?.macro ? await e.street.macro.load() : 'off'
  const router = e.street?.macro?.router
  if (!router) return { error: `no junction router (engine.street.macro.load said ${loaded})` }
  // The page's own modules, beside its main one (sf/index.html: `../page/main.js`).
  const base = [...document.querySelectorAll<HTMLScriptElement>('script[type=module]')].map((s) => s.src).find((s) => /page\/main\.js/.test(s)) ?? new URL('../page/main.js', location.href).href
  const racing: typeof import('../engine/page/features/racing.ts') = await import(new URL('./features/racing.js', base).href)
  const courses: typeof import('../engine/page/racing/courses.ts') = await import(new URL('./racing/courses.js', base).href)
  const doc = courses.parseCourses(await (await fetch(new URL('races/sf-courses.json', location.href))).json())
  const course = courses.courseById(doc, id)
  if (!course) return { error: `no course ${id} in sf-courses.json` }
  const line = racing.racingLine(router, course)
  return line ? { line: Array.from(line) } : { error: 'no racing line: the start or a gate is off the junction graph' }
}

/** Page side: the rail. `start(speed, fromM, toM)` puts the eye on the line and moves it by the clock; `status()` says where it is. */
function installRail({ line, eyeM }: { line: number[]; eyeM: number }) {
  const e = globalThis.engine as TunnelEngine
  globalThis.__streamRail?.stop()
  const n = line.length / 2, cum = new Float64Array(n)
  for (let i = 1; i < n; i++) cum[i] = cum[i - 1] + Math.hypot(line[2 * i] - line[2 * i - 2], line[2 * i + 1] - line[2 * i - 1])
  const P = [0, 0]
  const at = (s: number) => {
    let i = 0, j = n - 1
    if (s >= cum[n - 1]) i = n - 2
    else if (s > 0) { while (j - i > 1) { const m = (i + j) >> 1; if (cum[m] <= s) i = m; else j = m } }
    const seg = cum[i + 1] - cum[i] || 1, u = Math.max(0, Math.min(1, (s - cum[i]) / seg))
    P[0] = line[2 * i] + (line[2 * i + 2] - line[2 * i]) * u; P[1] = line[2 * i + 1] + (line[2 * i + 3] - line[2 * i + 1]) * u
    return P
  }
  /** The road's top under a point (cells in, metres out): the bore's floor inside a tunnel, the ground elsewhere. */
  const road = (xc: number, zc: number) => { const t = e.tunnelY?.(xc, zc) ?? -1e9; return t > -1e8 ? t / 10 : e.ground(xc / 10, zc / 10) }
  const st = { running: true, speed: 0, from: 0, to: cum[n - 1], s: 0, t0: 0, done: true, y: NaN, yaw: NaN, buried: 0, samples: 0, cars: 0, carsMax: 0, carSamples: 0, lastSample: 0 }
  const place = (now: number, snap: boolean) => {
    const s = st.done && !snap ? st.s : Math.min(st.to, st.from + st.speed * 10 * (now - st.t0) / 1000)
    st.s = s
    if (s >= st.to && st.speed > 0) st.done = true
    const [x, z] = at(s)
    const [ax, az] = at(Math.min(cum[n - 1], s + 200))
    const y = road(x, z) + eyeM, yaw = Math.atan2(ax - x, -(az - z))
    // The height and the heading follow the line a little late, as a car's eye does: a kerb is not a jolt, a corner not a
    // cut. Never under the road: at 80 m/s up a hill a height that lags is inside the hill.
    if (snap || !Number.isFinite(st.y)) { st.y = y; st.yaw = yaw }
    else { st.y = Math.max(y, st.y + (y - st.y) * 0.12); st.yaw += Math.atan2(Math.sin(yaw - st.yaw), Math.cos(yaw - st.yaw)) * 0.12 }
    e.pose.x = x / 10; e.pose.y = st.y; e.pose.z = z / 10; e.pose.yaw = st.yaw; e.pose.pitch = -0.05
    // Twice a second: whether the eye is inside something; every two seconds, the street's moving cars within 150 m
    // (street.ts `count` makes lists, so not every frame).
    if (now - st.lastSample > 500) {
      st.lastSample = now; st.samples++
      if (e.kind(x, st.y * 10, z) !== 0) st.buried++
      if (st.samples % 4 === 0 && e.street?.count) { const cars = e.street.count(e.view(), 1500).traffic; st.cars += cars; st.carSamples++; st.carsMax = Math.max(st.carsMax, cars) }
    }
  }
  const tick = () => { if (!st.running) return; place(performance.now(), false); requestAnimationFrame(tick) }
  if (e.me?.on) e.me.walk(false)
  requestAnimationFrame(tick)
  globalThis.__streamRail = {
    lineM: cum[n - 1] / 10,
    /** Stands at `fromM`, the eye snapped there. */
    stand(fromM: number) { st.speed = 0; st.from = fromM * 10; st.s = st.from; st.done = true; st.y = NaN; st.yaw = NaN; place(performance.now(), true) },
    start(speed: number, fromM: number, toM: number) { st.speed = speed; st.from = fromM * 10; st.to = Math.min(cum[n - 1], toM * 10); st.s = st.from; st.t0 = performance.now(); st.done = speed <= 0; st.buried = 0; st.samples = 0; st.cars = 0; st.carSamples = 0; st.carsMax = 0 },
    status: () => ({ alongM: Math.round(st.s / 10), done: st.done, buried: st.buried, samples: st.samples, carsMean: st.carSamples ? Math.round(st.cars / st.carSamples) : null, carsMax: st.carsMax }),
    stop() { st.running = false },
  }
  return cum[n - 1] / 10
}

const displays = () => {
  if (process.platform !== 'darwin') return null
  try {
    const doc: MacDisplays = JSON.parse(execFileSync('system_profiler', ['SPDisplaysDataType', '-json'], { encoding: 'utf8', timeout: 20_000 }))
    return doc.SPDisplaysDataType.flatMap((g) => (g.spdisplays_ndrvs ?? []).map((d) => ({ name: d._name, resolution: d._spdisplays_resolution ?? null })))
  } catch { return null }
}
const load = () => loadavg().map((v) => Math.round(v * 10) / 10)

const kit: GpuKit = await import(join(engine, 'test', 'kit.mjs'))
const speeds = opt.speeds.split(',').map(Number).filter((v) => Number.isFinite(v) && v >= 0)
const repeats = Math.max(1, Number(opt.repeat) || 1)
if (opt.mode !== 'quality' && opt.mode !== 'performance') { console.error('--mode is quality or performance'); process.exit(2) }
const [vw, vh] = opt.size.split('x').map(Number)
const out = resolve(opt.out)
const queries = opt.query?.length ? opt.query : ['']
let back = () => {}, stopServer = () => {}, browser: Browser | null = null
try {
  back = await kit.turn({ maxMs: 3600_000 })
  // Every turn on the GPU, so that no other lane's check draws beside the measurement (kit.mjs `quiet`): waited for
  // --quiet-wait seconds, and a run made without it is CONTENDED and says who held the other turn.
  const alone = opt.shared ? null : await kit.quiet({ within: Number(opt['quiet-wait']) * 1000, maxMs: 3600_000 })
  const others = alone ? [] : kit.holders().filter((h) => h.pid !== process.pid).map((h) => `pid ${h.pid} (${String(h.what).slice(0, 120)})`)
  const giveTurn = back
  back = () => { alone?.(); giveTurn() }
  if (opt.shared) say(`shared: one GPU turn, beside ${others.join('; ') || 'nothing that holds a turn'}, load ${load().join(' ')}`)
  else say(alone ? 'every GPU turn is held: nothing else draws beside this run' : `CONTENDED: the GPU was not had alone in ${opt['quiet-wait']} s; beside this run: ${others.join('; ') || 'unknown'}`)
  const { resolveSfDist, studioModuleHandler }: typeof import('../engine/studio/game-hub.ts') = await import(join(engine, 'studio', 'game-hub.ts'))
  const { plain }: { plain: ServeFolder } = await import(join(engine, 'player', 'serve.mjs'))
  const dist = await resolveSfDist(opt.dist, engine)
  const site = await plain(dist, '127.0.0.1', 0, { extra: studioModuleHandler(engine) })
  stopServer = site.stop
  // The heap's size to the byte, not to Chrome's coarse buckets: a collection is read off it.
  browser = await kit.launchChrome({ ...kit.CHROME, headless: false, args: [...kit.CHROME.args, '--enable-precise-memory-info'] })
  // Each --query is a session of its own on the same build, in the same browser and the same GPU turn: a switch measured both ways.
  for (const [vi, q] of queries.entries()) {
  const outV = queries.length > 1 ? join(out, q ? q.replace(/[^a-z0-9=]+/gi, '_') : 'default') : out
  if (queries.length > 1) say(`session ${vi + 1} of ${queries.length}: ${q || 'the page as it is'} -> ${outV}`)
  const address = `${site.url}/sf/index.html?hour=12&rain=0&fog=0&pace=1&stream=1&rest=0&studio=1&headless=1&mode=${opt.mode}&pace-frames=36000${q ? `&${q}` : ''}`
  const context = await browser.newContext({ viewport: { width: vw, height: vh } })
  const page = await context.newPage()
  page.on('pageerror', (e) => say(`page error: ${e.message}`))
  say(`opening ${address}`)
  await page.goto(address, { waitUntil: 'domcontentloaded', timeout: 120_000 })
  await page.waitForFunction(() => document.documentElement?.dataset?.failed === '1' || Boolean(globalThis.engine?.world && globalThis.engine?.explore), null, { timeout: 180_000 })
  if (await page.evaluate(() => document.documentElement?.dataset?.failed === '1')) throw new Error('the page failed during boot')
  say('the page is up; waiting for the first whole view')
  await page.evaluate(async () => {
    if (globalThis.engine.studio) return
    // (`engine` has all that Studio asks of it; page-globals.ts does not name `flowing`, `place` and `cut`.)
    // @ts-expect-error -- the address `studioModuleHandler` gives Studio at, not a path on disk; its type is said here
    const studio: typeof import('../engine/page/studio/index.ts') = await import('/__vw-studio/page/studio/index.ts')
    await studio.bootStudio({ engine: globalThis.engine as typeof globalThis.engine & StudioEngineHandle, canvas: (document.querySelector<HTMLCanvasElement>('body > canvas') ?? document.querySelector('canvas'))! })
  })
  // Both probes must be in what the build serves: a dist made before the stream probe has no `stream` extension.
  const probes = await page.waitForFunction(() => { const ids = globalThis.engine?.studio?.registry?.list?.().map((x) => x.id) ?? []; return ids.includes('pace') && ids.includes('stream') }, null, { timeout: 60_000 }).then(() => true, () => false)
  if (!probes) throw new Error(`${dist} serves no stream probe (Studio extensions pace and stream): build it from this checkout (node engine/sf/build.ts --fast --out DIR)`)
  // In the realm, as a player is: street life and people are only there.
  await page.waitForFunction(() => document.documentElement?.dataset?.failed === '1' || (globalThis.engine?.seen?.whole > 0 && globalThis.engine.explore), null, { timeout: 300_000 })
  if (await page.evaluate(() => globalThis.engine.explore!.state !== 'in')) await page.evaluate(() => globalThis.engine.explore!.go())
  await page.waitForFunction(() => globalThis.engine.explore?.state === 'in' && globalThis.engine.me?.feet, null, { timeout: 180_000 })
  say('in the realm')
  await page.evaluate((m) => { globalThis.engine.perf.mode = m }, opt.mode as PerfMode)
  /** Both rings emptied in one task. */
  const resetRings = () => page.evaluate(() => { const st = globalThis.engine.studio!, t = (ext: string) => st.registry.list().find((x) => x.id === ext)!.gameTools!.find((g) => g.name === 'reset')!.run(st.ctx, {}); t('pace'); t('stream') })
  /** Both rings read in one task, so no frame is drawn between the two dumps and their rows line up. */
  const dumpRings = () => page.evaluate(() => {
    const st = globalThis.engine.studio!, dump = (ext: string) => st.registry.list().find((x) => x.id === ext)!.gameTools!.find((g) => g.name === 'dump')!.run(st.ctx, {})
    const pace = dump('pace') as PaceDump, stream = dump('stream') as StreamDump
    return { pace, stream, sinceFrameMs: stream.frames ? performance.now() - stream.startMs[stream.frames - 1] : null }
  })
  mkdirSync(outV, { recursive: true })
  if (opt.race) {
    // As scripts/frame-pace.ts --race: the menu's own picks stand, the pilot drives, the rings run countdown to finish.
    const racing = <R>(fn: (arg: string | undefined) => R, arg?: string) => page.evaluate(fn, arg)
    await page.bringToFront()
    let opened = false
    for (let tries = 0; tries < 3 && !opened; tries++) {
      await page.keyboard.press('F6')
      opened = await page.waitForFunction(() => {
        try { return Boolean(globalThis.engine?.features?.get?.('racing')?.menu?.isOpen) } catch { return false }
      }, null, { timeout: 15_000 }).then(() => true, () => false)
    }
    if (!opened) throw new Error('F6 did not open the Quick Race menu')
    const picked = await racing((id) => { const m = globalThis.engine.features.get('racing').menu!; m.select({ course: id }); return m.selection.course }, opt.course)
    if (picked !== opt.course) throw new Error(`the menu has no course ${opt.course}`)
    await page.keyboard.press('Enter')
    const counting = await page.waitForFunction(() => { const s = globalThis.engine.features.get('racing').state; return s === 'countdown' || s === 'racing' }, null, { timeout: 180_000, polling: 16 }).then(() => true, () => false)
    if (!counting) throw new Error('the race never reached its countdown')
    await resetRings()
    const cdp = opt.profile ? await context.newCDPSession(page) : null
    if (cdp) { await cdp.send('Profiler.enable'); await cdp.send('Profiler.setSamplingInterval', { interval: 1000 }); await cdp.send('Profiler.start') }
    const began = Date.now(), before = load()
    const pilotError = await page.evaluate(installRacePilot)
    if (pilotError) throw new Error(`the pilot could not start: ${pilotError}`)
    const line = await page.evaluate(() => Array.from((globalThis as PilotPage).__racePilot!.line))
    say(`racing ${opt.course} with both probes on, time out ${opt.timeout} s, load ${before.join(' ')}`)
    let state: RaceState = 'countdown', pilot: PilotStatus | null = null, last = 0
    while (Date.now() - began < Number(opt.timeout) * 1000) {
      await page.waitForTimeout(1000)
      ;({ state, pilot } = await racing(() => ({ state: globalThis.engine.features.get('racing').state, pilot: (globalThis as PilotPage).__racePilot?.status() ?? null })))
      if (state === 'finished' || state === 'idle' || pilot?.error) break
      if (Date.now() - last > 20_000) { last = Date.now(); say(`  ${Math.round((Date.now() - began) / 1000)} s: ${state}, ${pilot?.alongM}/${pilot?.lineM} m, ${pilot?.recoveries} recoveries`) }
    }
    pilot = await page.evaluate(() => (globalThis as PilotPage).__racePilot?.stop() ?? null)
    const profile = cdp ? (await cdp.send('Profiler.stop')).profile as CpuProfile : null
    if (cdp) await cdp.detach().catch(() => {})
    const { pace, stream, sinceFrameMs } = await dumpRings()
    const wallS = (Date.now() - began) / 1000
    const gpuFaults = await page.evaluate(() => (globalThis.engine.gpu?.faults ?? []).slice(0, 20))
    const dir = join(outV, 'race')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'ring.json'), JSON.stringify(pace)); writeFileSync(join(dir, 'stream.json'), JSON.stringify(stream))
    if (profile) { writeFileSync(join(dir, 'main.cpuprofile'), JSON.stringify(profile)); writeFileSync(join(dir, 'profile.json'), `${JSON.stringify(profileByFunction(profile), null, 1)}\n`) }
    const { paceReport, report, aligned } = judge(pace, stream, line)
    writeFileSync(join(dir, 'pace-report.json'), `${JSON.stringify({ ...paceReport, run: { address, label: opt.label ?? null, race: opt.course, probe: pace.meta } }, null, 1)}\n`)
    const run: RaceRun = { speed: 'race', repeat: 0, finished: state === 'finished', aligned, contended: !alone, beside: others, load: [before, load()], wallS: Math.round(wallS * 10) / 10, sinceFrameMs: sinceFrameMs === null ? null : Math.round(sinceFrameMs), pilot, gpuFaults, pace: { lockPct: paceReport.lockPct, hitchesMissed: paceReport.hitchesMissed, hitches25x: paceReport.hitches25x, longestFreezeMs: paceReport.longestFreezeMs, periodMs: paceReport.periodMs, targetMs: paceReport.targetMs }, ...report }
    writeFileSync(join(dir, 'stream-report.json'), `${JSON.stringify(run, null, 1)}\n`)
    writeFileSync(join(outV, 'stream-bench.json'), `${JSON.stringify({ schema: 'voxelwright.stream-bench/1', line: line.map((v) => Math.round(v)), course: opt.course, mode: opt.mode, label: opt.label ?? null, contended: !alone, beside: others, dist, chrome: browser.version(), displays: displays(), load: load(), viewport: [vw, vh], runs: [{ ...run, lates: run.lates.slice(0, 12) }] }, null, 1)}\n`)
    say(`race ${state === 'finished' ? 'finished' : `NOT finished (${state})`} in ${run.wallS} s; pilot ${JSON.stringify({ maxKmh: pilot?.maxKmh, avgKmh: pilot?.avgKmh, recoveries: pilot?.recoveries })}`)
    tell(run)
    if (gpuFaults.length) say(`  GPU faults: ${gpuFaults.join(' | ')}`)
  } else {
  const got = await page.evaluate(courseLine, opt.course)
  if (got.error) throw new Error(got.error)
  const lineM = await page.evaluate(installRail, { line: got.line, eyeM: Number(opt.eye) })
  const fromM = Number(opt.from) || 0, toM = Math.min(lineM, opt.to ? Number(opt.to) : lineM)
  say(`${opt.course}: the line is ${Math.round(lineM)} m; the rail runs ${fromM} to ${Math.round(toM)} m, ${opt.mode}`)
  /** The eye at the start and the world round it whole for two seconds on end (the first frames after the jump still say the old place is whole). */
  const settle = async () => {
    await page.evaluate((m) => globalThis.__streamRail.stand(m), fromM)
    await page.waitForTimeout(500)
    return page.evaluate(async (limitMs) => {
      const whole = () => { const s = globalThis.engine.world!.stats; return s.wanted === 0 && s.stale === 0 }
      const t0 = performance.now()
      let since = whole() ? t0 : 0
      while (performance.now() - t0 < limitMs) {
        await new Promise((r) => setTimeout(r, 100))
        if (!whole()) since = 0
        else if (!since) since = performance.now()
        else if (performance.now() - since >= 2000) return true
      }
      return false
    }, Number(opt.settle) * 1000)
  }
  const runs: RailRun[] = []
  // --paired: A (the old way) and B (the new) one after the other at each speed, --repeat pairs, in this one page.
  // No switch is left: `world.tidyOnMakers` went with the legacy slab path (#1876), and setting a property the World no longer has
  // would run two identical arms and report their noise as a result. A new switch is a function of the arm that sets one the page reads.
  const SWITCHES: Record<string, (arm: Arm) => void> = {}
  if (opt.paired && !SWITCHES[opt.paired]) throw new Error(`--paired: no switch ${opt.paired} (${Object.keys(SWITCHES).join(', ') || 'none are left: World.tidyOnMakers was retired in #1876'})`)
  const plan: { k: number; speed: number; arm: Arm }[] = []
  for (let k = 0; k < repeats; k++) for (const speed of speeds) for (const arm of opt.paired ? ['A', 'B'] as const : [null]) plan.push({ k, speed, arm })
  for (const { k, speed, arm } of plan) {
    if (arm) await page.evaluate(SWITCHES[opt.paired!], arm)
    const settled = await settle()
    const before = load()
    /** What each box's makers have made so far (world.ts `stats.boxes`): the run's share is the difference. */
    const boxesNow = () => page.evaluate(() => globalThis.engine.world!.stats.boxes.map((b) => ({ made: b.made, ms: b.ms })))
    const makers = await page.evaluate(() => globalThis.engine.world!.options.workers)
    const boxes0 = await boxesNow()
    await resetRings()
    const cdp = opt.profile ? await context.newCDPSession(page) : null
    if (cdp) { await cdp.send('Profiler.enable'); await cdp.send('Profiler.setSamplingInterval', { interval: 250 }); await cdp.send('Profiler.start') }
    await page.evaluate(([v, a, b]) => globalThis.__streamRail.start(v, a, b), [speed, fromM, toM])
    const seconds = speed > 0 ? (toM - fromM) / speed : Number(opt.dwell)
    say(`${speed} m/s${repeats > 1 ? ` #${k + 1}` : ''}: ${Math.round(seconds)} s${settled ? '' : ' (the world had not settled at the start)'}, load ${before.join(' ')}`)
    const began = Date.now()
    while (Date.now() - began < (seconds + 20) * 1000) {
      await page.waitForTimeout(1000)
      if (speed > 0 ? (await page.evaluate(() => globalThis.__streamRail.status())).done : Date.now() - began >= seconds * 1000) break
    }
    const rail = await page.evaluate(() => globalThis.__streamRail.status())
    const profile = cdp ? (await cdp.send('Profiler.stop')).profile as CpuProfile : null
    if (cdp) await cdp.detach().catch(() => {})
    // Per box: sectors made in the run and the makers' ms a sector (what scripts and the stream simulator take as given).
    const boxes = (await boxesNow()).map((b, i) => { const made = b.made - boxes0[i].made, ms = b.ms - boxes0[i].ms; return { made, msEach: made ? Math.round((ms / made) * 100) / 100 : null } })
    const { pace, stream, sinceFrameMs } = await dumpRings()
    const wallS = (Date.now() - began) / 1000
    const gpuFaults = await page.evaluate(() => (globalThis.engine.gpu?.faults ?? []).slice(0, 20))
    if (pace.schema !== PACE_SCHEMA || stream.schema !== STREAM_SCHEMA) throw new Error(`unexpected dump schemas ${pace.schema}, ${stream.schema}`)
    const dir = join(outV, `v${speed}${repeats > 1 ? `-r${k + 1}` : ''}${arm ? `-${arm}` : ''}`)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'ring.json'), JSON.stringify(pace))
    writeFileSync(join(dir, 'stream.json'), JSON.stringify(stream))
    if (profile) { writeFileSync(join(dir, 'main.cpuprofile'), JSON.stringify(profile)); writeFileSync(join(dir, 'profile.json'), `${JSON.stringify(profileByFunction(profile), null, 1)}\n`) }
    const { paceReport, report, aligned } = judge(pace, stream, got.line)
    writeFileSync(join(dir, 'pace-report.json'), `${JSON.stringify({ ...paceReport, run: { address, label: opt.label ?? null, bench: { speed, fromM, toM }, probe: pace.meta } }, null, 1)}\n`)
    // The two rings are reset together and take one row a drawn frame: they must line up, or the join below lies.
    // A page that stopped drawing leaves no row to say so: the wall clock against the ring's own seconds does.
    const stalledS = Math.max(0, Math.round((wallS - report.seconds) * 10) / 10)
    const run: RailRun = { speed, repeat: repeats > 1 ? k : 0, arm, paired: opt.paired ?? null, shared: !!opt.shared, held: pagePaired(stream), settled, aligned, contended: !alone, load: [before, load()], wallS: Math.round(wallS * 10) / 10, stalledS, sinceFrameMs: sinceFrameMs === null ? null : Math.round(sinceFrameMs), rail, boxes, makers, gpuFaults, pace: { lockPct: paceReport.lockPct, hitchesMissed: paceReport.hitchesMissed, hitches25x: paceReport.hitches25x, longestFreezeMs: paceReport.longestFreezeMs, periodMs: paceReport.periodMs, targetMs: paceReport.targetMs }, ...report }
    writeFileSync(join(dir, 'stream-report.json'), `${JSON.stringify(run, null, 1)}\n`)
    runs.push(run)
    if (!aligned) say(`  the rings do not line up (${pace.frames} pace rows, ${stream.frames} stream rows): frame work was left out of the classes`)
    if (rail.buried) say(`  the eye was inside something at ${rail.buried} of ${rail.samples} samples`)
    if (stalledS > 2) say(`  the page drew for ${report.seconds} s of ${run.wallS} s: ${stalledS} s are in no row (the last frame began ${run.sinceFrameMs} ms before the dump)`)
    if (gpuFaults.length) say(`  GPU faults: ${gpuFaults.join(' | ')}`)
    tell(run)
    if (opt['stall-budget']) {
      const budget = Number(opt['stall-budget']), stalls = stallsOver(stream, budget)
      run.stalls = { budgetMs: budget, count: stalls.length, worst: stalls.sort((a, b) => b.ms - a.ms).slice(0, 12) }
      writeFileSync(join(dir, 'stream-report.json'), `${JSON.stringify(run, null, 1)}\n`)
      const by: Record<string, number> = {}
      for (const x of stalls) by[x.by] = Math.max(by[x.by] ?? 0, x.ms)
      say(stalls.length ? `  STALLS over ${budget} ms: ${stalls.length} (${Object.entries(by).map(([k, v]) => `${k} up to ${Math.round(v * 10) / 10}`).join(', ')})` : `  no hold of the page's thread over ${budget} ms`)
      if (stalls.length) process.exitCode = 1
    }
  }
  if (opt.paired) for (const speed of speeds) {
    const of = (arm: Arm) => runs.filter((r) => r.speed === speed && r.arm === arm)
    const A = of('A'), B = of('B'), med = (v: number[]) => { const s = [...v].sort((x, y) => x - y); return s.length ? Math.round(s[(s.length - 1) >> 1] * 100) / 100 : null }
    say(`paired ${opt.paired} at ${speed} m/s, ${Math.min(A.length, B.length)} pairs (A old, B new): median A / median B / median of B - A [least, most]`)
    for (const key of Object.keys(A[0]?.held ?? {}) as (keyof PairedFigures)[]) {
      const d = A.slice(0, B.length).map((a, i) => B[i].held[key] - a.held[key])
      say(`  ${key.padEnd(22)} ${med(A.map((r) => r.held[key]))} / ${med(B.map((r) => r.held[key]))} / ${med(d)} [${Math.min(...d).toFixed(2)}, ${Math.max(...d).toFixed(2)}]`)
    }
  }
  const doc = { schema: 'voxelwright.stream-bench/1', line: got.line.map((v) => Math.round(v)), course: opt.course, mode: opt.mode, label: opt.label ?? null, contended: !alone, beside: others, query: q ?? null, lineM: Math.round(lineM), fromM, toM: Math.round(toM), dist, chrome: browser.version(), displays: displays(), load: load(), viewport: [vw, vh], runs: runs.map(({ lates, ...r }) => ({ ...r, lates: lates.slice(0, 12) })) }
  writeFileSync(join(outV, 'stream-bench.json'), `${JSON.stringify(doc, null, 1)}\n`)
  console.log(`\n${HEAD}`)
  for (const r of runs) console.log(row(r))
  say(`wrote ${join(outV, 'stream-bench.json')}`)
  }
  await context.close()
  }
} finally {
  await browser?.close().catch(() => {})
  stopServer()
  back()
}
process.exit(process.exitCode ?? 0)
