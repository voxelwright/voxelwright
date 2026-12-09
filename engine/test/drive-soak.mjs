// High-speed SF driving, pile-up, and rocket soak (#255, #304).
//
// Drives like the owner plays on iPhone (440x755 @3x, phone tier, graphics high):
//   - Full throttle + boost on straights, braking only for sharp turns on the road graph.
//   - Deliberately steers into oncoming and ahead traffic to trigger 100+ km/h impacts and build
//     3+ car pile-ups by ploughing subsequent cars into the wreck.
//   - Once a pile-up forms, dismounts and fires 2-4 rockets into the wreck (and sometimes the
//     building beside it), then takes a deterministic car on the nearest open road and resumes driving.
//   - Runs on simulated driving time (`engine.watch`, fixed 20 Hz driver steps, seeded RNG, pinned
//     hour/weather and simulated `folkClock`) so a given `--seed` repeats its route and distance
//     independent of frame rate, wall-clock time, or streaming order (#304).
//   - Records every anomaly's full record and files the session into the local inbox (`saveSession`)
//     so `node engine/scan.mjs --since 1h` clusters it immediately after the soak ends.
//
//   node test/drive-soak.mjs [--dist dist-sf] [--minutes 5] [--seed 1] [--guard] [--out DIR] [--inbox DIR | --no-inbox] [--capture-anomalies] [--heap] [--headed]
//
// Telemetry mode (any of --telemetry, --fps, --tier, --rams, --replay, --dry-run; see `--help`): a seeded route for 60 s
// on a chosen tier and frame budget, reported as one compact JSON (frame-time percentiles, hitches, streaming stall,
// peak GPU bytes) with four keyframe PNGs, for an agent to run, read and change code against.
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { arg, has } from './kit.mjs'
import { soakFaults } from './soak-faults.mjs'

const isMain = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url)

/** Deterministic PRNG (Mulberry32) so any seed replays the exact same route choices. */
export function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * Downtown San Francisco high-rise driving loop in world metres (x east, z south).
 * Routes directly through the densest tall-building corridors (heaviest phone memory case):
 * Transamerica Pyramid -> Financial District -> Embarcadero & Market -> Salesforce Tower ->
 * SoMa -> Market St -> Financial District West -> Embarcadero Waterfront.
 */
export const SF_DISTRICTS = [
  { name: 'Transamerica Pyramid', at: [52580, 66743], startAt: [52645, 66785] },
  { name: 'Financial District', at: [52880, 66920], startAt: [52840, 66920] },
  { name: 'Embarcadero & Market', at: [53284, 66913], startAt: [53180, 66940] },
  { name: 'Salesforce Tower', at: [53099, 67338], startAt: [53040, 67280] },
  { name: 'SoMa', at: [52850, 67820], startAt: [52860, 67740] },
  { name: 'Market St', at: [52380, 67580], startAt: [52450, 67560] },
  { name: 'Financial District West', at: [52680, 67180], startAt: [52680, 67180] },
  { name: 'Embarcadero Waterfront', at: [53160, 66450], startAt: [53120, 66520] },
]

/** Returns the deterministic district route for `seed` (seed 1 keeps the canonical Transamerica loop). */
export function seededDistricts(seed) {
  const s = Math.floor(Number(seed) || 1)
  if (s === 1) return SF_DISTRICTS.map((d) => ({ ...d, at: [...d.at], startAt: [...d.startAt] }))
  const rng = mulberry32((s * 0x9e3779b1) >>> 0)
  const arr = SF_DISTRICTS.map((d) => ({ ...d, at: [...d.at], startAt: [...d.startAt] }))
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1))
    const tmp = arr[i]; arr[i] = arr[j]; arr[j] = tmp
  }
  return arr
}

/** Deterministic non-zero 32-bit xorshift seed for `engine.street.rng`. */
export function streetSeedFor(seed) {
  const s = Math.floor(Number(seed) || 1)
  const v = ((Math.imul(s, 0x9e3779b1) ^ 0x2545f491) | 1) | 0
  return v === 0 ? 0x2545f491 : v
}

/** Page init script that replaces `Math.random` with a deterministic seed-keyed Mulberry32 generator. */
const seedPageMathRandom = (seed) => {
  let a = (Math.imul(seed >>> 0, 0x85ebca6b) ^ 0x6d2b79f5) >>> 0
  Math.random = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Telemetry mode: the pure parts (arguments, statistics, the report and its schema). No browser, no Playwright, so
// `--help` and `--dry-run` work anywhere, and the numbers' arithmetic is checked without a GPU.
// ---------------------------------------------------------------------------------------------------------------
export const TELEMETRY_SCHEMA = 'vw.drive-telemetry/1'
export const TELEMETRY_FPS = [30, 60]
/** A frame is a hitch when it takes longer than this many frame budgets (1000 / fps ms). */
export const HITCH_FACTOR = 1.5
/** The share of the route, by simulated driving time, at which the four keyframe PNGs are taken. */
export const SHOT_FRACTIONS = [0.1, 0.35, 0.6, 0.9]
/** How each tier is spawned: the studio device preset, a viewport that overrides it, and a pinned resolution scale. */
export const TELEMETRY_TIERS = {
  phone: { device: 'iphone-portrait', viewport: null, scale: null, about: 'iPhone portrait, 3x, touch: the page takes itself for a phone (page/bay.ts tierOf)' },
  desktop: { device: 'desktop', viewport: null, scale: null, about: 'desktop 1280x720 at 1x, resolution scale steered to the frame budget' },
  ultra: { device: 'desktop', viewport: [2560, 1440], scale: 1, about: 'desktop 2560x1440 with the resolution scale pinned to 1 (the full cost of every pixel)' },
}

export const DRIVE_SOAK_USAGE = `Usage: node test/drive-soak.mjs [options]

Two modes. With none of the telemetry flags it is the long soak (#255, #304): drives the seeded downtown route like the
owner on an iPhone, with pile-ups and rockets, and checks the phone memory budget.

  --dist <dir>  --minutes <n>  --seed <n>  --guard  --out <dir>  --inbox <dir> | --no-inbox  --capture-anomalies  --heap  --headed

Telemetry mode (any of --telemetry, --fps, --tier, --rams, --replay, --dry-run): drives one seeded high-speed SF route (the soak's
driver, without its deliberate rams, pile-ups and rockets), measures the frames it takes, and writes a compact
JSON report and four keyframe PNGs. A shot that cannot be captured is named in the report's errors, not fatal.

  --fps <30|60>                  The frame budget: a hitch is a frame over ${HITCH_FACTOR}x it (default 60)
  --tier <phone|desktop|ultra>   phone: iPhone portrait. desktop: 1280x720. ultra: 2560x1440, resolution pinned (default phone)
  --seconds <10..600>            Simulated driving time of the route (default 60)
  --seed <n>                     Which seeded route plan (default 1): district order, traffic seed, simulated clock. The path actually
                                 driven still varies with frame timing (see route.distM and route.crashes in the report), so compare
                                 those before comparing frame times between two runs
  --rams                         Let the driver steer into traffic to cause crashes, as the long soak does (default: it does not)
  --replay <bundle.json>         Drive a recorded session bundle (engine/replay.mjs keyframes) instead of the seeded route: the closer
                                 to repeatable (two replays ended about 9 m apart; compare route.endAt), still not bit-identical
  --dist <dir>                   The SF release to serve (default: engine/dist-sf, else the main checkout's)
  --out <dir>                    Where telemetry.json and key-1..4.png go (default: a new folder under the temp dir)
  --json                         Print only the compact report JSON on stdout (progress goes to stderr)
  --dry-run                      Check the arguments and the report schema on seeded synthetic frames; open no browser
  -h, --help                     Show this help and exit

The report (schema ${TELEMETRY_SCHEMA}): frames {n, p50, p95, p99, max, hitches} in ms, stall {ms, streamingMs, events, longestMs} (frames
drawn while the world was still streaming sectors in: ms is their time beyond the frame budget), gpu {peakBytes} (page-counted WebGPU buffers and textures, not driver
VRAM), the route's distance and speed, and the four shots. Exit 0 when a valid report was written, 1 when the run failed.`

/** True when argv asks for telemetry mode rather than the long soak. */
export const wantsTelemetry = (argv) => argv.some((a) => /^--(telemetry|fps|tier|rams|replay|dry-run)(=|$)/.test(a))

/** Parses telemetry arguments (argv without node and the script); throws a message for anything wrong. */
export function parseTelemetryArgs(argv) {
  const known = new Set(['telemetry', 'dry-run', 'json', 'help', 'rams', 'fps', 'tier', 'seconds', 'seed', 'dist', 'out', 'replay'])
  const valued = new Set(['fps', 'tier', 'seconds', 'seed', 'dist', 'out', 'replay'])
  const seen = new Map()
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '-h') { seen.set('help', true); continue }
    if (!a.startsWith('--')) throw new Error(`unexpected argument: ${a}`)
    const eq = a.indexOf('=')
    const name = eq > 0 ? a.slice(2, eq) : a.slice(2)
    if (!known.has(name)) throw new Error(`--${name} is not a telemetry option (the long soak's flags do not apply here); see --help`)
    if (!valued.has(name)) { seen.set(name, true); continue }
    const v = eq > 0 ? a.slice(eq + 1) : argv[++i]
    if (v === undefined || v.startsWith('--')) throw new Error(`--${name} needs a value`)
    seen.set(name, v)
  }
  const opt = (name) => seen.get(name)
  const flag = (name) => seen.has(name)
  const got = { fps: opt('fps'), tier: opt('tier'), seconds: opt('seconds'), seed: opt('seed'), dist: opt('dist'), out: opt('out'), replay: opt('replay'), json: flag('json'), 'dry-run': flag('dry-run'), help: flag('help'), telemetry: flag('telemetry'), rams: flag('rams') }
  const whole = (name, fallback, least, most) => {
    if (got[name] === undefined) return fallback
    const n = Number(got[name])
    if (!Number.isInteger(n) || n < least || n > most) throw new Error(`--${name} takes a whole number from ${least} to ${most} (got "${got[name]}")`)
    return n
  }
  const fps = whole('fps', 60, 1, 1000)
  if (!TELEMETRY_FPS.includes(fps)) throw new Error(`--fps is ${TELEMETRY_FPS.join(' or ')} (got ${fps})`)
  const tier = got.tier ?? 'phone'
  if (!(tier in TELEMETRY_TIERS)) throw new Error(`--tier is ${Object.keys(TELEMETRY_TIERS).join(', ')} (got "${tier}")`)
  return {
    help: Boolean(got.help), fps, tier, seconds: whole('seconds', 60, 10, 600), seed: whole('seed', 1, 1, 2 ** 31 - 1),
    dist: got.dist ?? null, out: got.out ?? null, replay: got.replay ?? null, json: Boolean(got.json), dryRun: Boolean(got['dry-run']), rams: Boolean(got.rams),
  }
}

const round = (n, places = 2) => Math.round(n * 10 ** places) / 10 ** places

/** The p-th percentile (0..100) of an ascending list, by linear interpolation between ranks; 0 for an empty list. */
export function percentile(sorted, p) {
  if (!sorted.length) return 0
  const at = (Math.min(100, Math.max(0, p)) / 100) * (sorted.length - 1)
  const lo = Math.floor(at), hi = Math.ceil(at)
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (at - lo)
}

/** Frame-time statistics, in ms, of the gaps between drawn frames against a frame budget. */
export function frameStats(gaps, budgetMs) {
  const sorted = Float64Array.from(gaps).sort()
  const hitchMs = budgetMs * HITCH_FACTOR
  let hitches = 0
  for (const g of gaps) if (g > hitchMs) hitches++
  return {
    n: gaps.length, budgetMs: round(budgetMs), hitchMs: round(hitchMs),
    p50: round(percentile(sorted, 50)), p95: round(percentile(sorted, 95)), p99: round(percentile(sorted, 99)), max: round(sorted.at(-1) ?? 0),
    hitches,
  }
}

/**
 * Streaming stall, from the frames drawn while the world was still streaming sectors in (`settling`: 1): `ms` is what
 * those frames cost beyond the frame budget (a frame on budget is not a stall), `streamingMs` all their time, and a
 * run is a stretch of consecutive streaming frames (`longestMs` its longest, in time).
 */
export function stallStats(gaps, settling, budgetMs) {
  let over = 0, streaming = 0, events = 0, longest = 0, run = 0
  for (let i = 0; i < gaps.length; i++) {
    if (settling[i]) {
      if (run === 0) events++
      run += gaps[i]; streaming += gaps[i]; over += Math.max(0, gaps[i] - budgetMs)
      if (run > longest) longest = run
    } else run = 0
  }
  return { ms: round(over, 1), streamingMs: round(streaming, 1), events, longestMs: round(longest, 1), source: 'frames drawn while engine.settling or engine.world.stats had sectors wanted or stale (the page\'s own "making N sectors")' }
}

/** The four keyframe shots: when (a share of the route) and the name each file gets. */
export const keyframePlan = () => SHOT_FRACTIONS.map((at, i) => ({ name: `key-${i + 1}`, at }))

/** Seeded synthetic frames for --dry-run and the arithmetic's own checks: steady near the budget, a few hitches. */
export function syntheticFrames({ fps, seconds, seed }) {
  const rng = mulberry32(seed * 7919 + fps)
  const budget = 1000 / fps
  const n = Math.round(seconds * fps)
  const gaps = [], settling = []
  for (let i = 0; i < n; i++) {
    const spike = rng() < 0.012
    gaps.push(round(spike ? budget * (1.6 + rng() * 3) : budget * (0.9 + rng() * 0.2)))
    settling.push(spike || (i > 0 && settling[i - 1] && rng() < 0.4) ? 1 : 0)
  }
  return { gaps, settling, gpuPeakBytes: Math.round(900e6 + rng() * 300e6) }
}

/** Assembles the report from what was measured. `dryRun` marks it synthetic. */
export function buildReport({ args, device, route, gaps, settling, gpu, shots, errors = [], dryRun = false }) {
  const mbOf = (b) => round(b / 1048576, 1)
  return {
    schema: TELEMETRY_SCHEMA,
    dryRun,
    args: { fps: args.fps, tier: args.tier, seconds: args.seconds, seed: args.seed, rams: Boolean(args.rams), replay: args.replay ?? null },
    device,
    route,
    frames: frameStats(gaps, 1000 / args.fps),
    stall: stallStats(gaps, settling, 1000 / args.fps),
    gpu: { peakBytes: gpu.peakBytes, peakMB: mbOf(gpu.peakBytes), sessionPeakBytes: gpu.sessionPeakBytes ?? null, what: 'page-counted WebGPU buffers and textures (engine.gpuLedger), sampled 4 times a second over the route; not driver VRAM' },
    shots,
    errors,
  }
}

/** What is wrong with a report, as lines of text (empty when it is valid): shape, finite numbers, ordering, four shots. */
export function validateReport(r) {
  const bad = []
  const num = (path, v, { int = false, min = 0 } = {}) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) bad.push(`${path} is not a finite number`)
    else if (v < min) bad.push(`${path} is below ${min}`)
    else if (int && !Number.isInteger(v)) bad.push(`${path} is not a whole number`)
  }
  if (!r || typeof r !== 'object') return ['the report is not an object']
  if (r.schema !== TELEMETRY_SCHEMA) bad.push(`schema is not ${TELEMETRY_SCHEMA}`)
  if (typeof r.dryRun !== 'boolean') bad.push('dryRun is not a boolean')
  if (!TELEMETRY_FPS.includes(r.args?.fps)) bad.push('args.fps is not 30 or 60')
  if (!(r.args?.tier in TELEMETRY_TIERS)) bad.push('args.tier is not a tier')
  const f = r.frames ?? {}
  for (const k of ['n', 'hitches']) num(`frames.${k}`, f[k], { int: true })
  for (const k of ['budgetMs', 'hitchMs', 'p50', 'p95', 'p99', 'max']) num(`frames.${k}`, f[k])
  if (!(f.n > 0)) bad.push('frames.n is 0: no frame was timed')
  if (!(f.p50 <= f.p95 && f.p95 <= f.p99 && f.p99 <= f.max)) bad.push('frames percentiles are not p50 <= p95 <= p99 <= max')
  if (f.hitches > f.n) bad.push('frames.hitches is more than frames.n')
  if (f.hitchMs !== undefined && f.budgetMs !== undefined && Math.abs(f.hitchMs - f.budgetMs * HITCH_FACTOR) > 0.02) bad.push(`frames.hitchMs is not ${HITCH_FACTOR} x budgetMs`)
  for (const k of ['ms', 'streamingMs', 'events', 'longestMs']) num(`stall.${k}`, r.stall?.[k])
  if (r.stall && r.stall.ms > r.stall.streamingMs) bad.push('stall.ms (the excess) is more than stall.streamingMs')
  num('gpu.peakBytes', r.gpu?.peakBytes, { int: true })
  num('gpu.peakMB', r.gpu?.peakMB)
  if (!Array.isArray(r.shots) || r.shots.length !== 4) bad.push('shots is not four keyframes')
  else r.shots.forEach((s, i) => {
    if (s?.name !== `key-${i + 1}`) bad.push(`shots[${i}].name is not key-${i + 1}`)
    if (!(s?.at > 0 && s.at < 1)) bad.push(`shots[${i}].at is not a share of the route`)
    if (!r.dryRun && typeof s?.path !== 'string' && typeof s?.error !== 'string') bad.push(`shots[${i}] has no file and no error`)
  })
  if (!Array.isArray(r.errors)) bad.push('errors is not a list')
  if (!r.route || !Array.isArray(r.route.districts)) bad.push('route.districts is not a list')
  return bad
}

/** The dry-run report: real arguments, real route plan, seeded synthetic frames, no browser. */
export function dryRunReport(args) {
  const { gaps, settling, gpuPeakBytes } = syntheticFrames(args)
  const tier = TELEMETRY_TIERS[args.tier]
  return buildReport({
    args, dryRun: true,
    device: { preset: tier.device, viewport: tier.viewport, scale: tier.scale, about: tier.about },
    route: { kind: args.replay ? 'replay' : 'seeded-owner-drive', seed: args.seed, districts: seededDistricts(args.seed).map((d) => d.name), distM: null, avgKmh: null, maxKmh: null },
    gaps, settling, gpu: { peakBytes: gpuPeakBytes, sessionPeakBytes: null },
    shots: keyframePlan().map((s) => ({ ...s, path: null })),
  })
}

if (isMain && (process.argv.includes('--help') || process.argv.includes('-h'))) {
  console.log(DRIVE_SOAK_USAGE)
  process.exit(0)
}
if (isMain && wantsTelemetry(process.argv.slice(2)) && process.argv.includes('--dry-run')) {
  let args
  try { args = parseTelemetryArgs(process.argv.slice(2)) } catch (e) { console.error(`drive-soak: ${e.message}\n\n${DRIVE_SOAK_USAGE}`); process.exit(2) }
  const report = dryRunReport(args)
  const problems = validateReport(report)
  if (problems.length) { console.error(`drive-soak: the report does not match its schema:\n  ${problems.join('\n  ')}`); process.exit(1) }
  console.log(JSON.stringify(report))
  console.error(`drive-soak: dry run ok: ${args.tier} @ ${args.fps} fps, ${args.seconds} s, seed ${args.seed}; ${report.frames.n} synthetic frames, p50/p95/p99 ${report.frames.p50}/${report.frames.p95}/${report.frames.p99} ms, ${report.frames.hitches} hitches; schema ${TELEMETRY_SCHEMA} valid`)
  process.exit(0)
}

// The long soak and the live telemetry run need the browser; Playwright loads only from here, after the exits above.
const { BUDGET, MB, asciiSeries, computeGrowthPerKm, evaluatePhoneBudget, launchPhoneSession, mb, printGrowthTable, printSummaryTable, sleep, summarizeSamples, writePlotArtifacts } = await import('./phone-memory.mjs')
export { BUDGET }

/** Installs a deterministic simulated `folkClock` and seeds `street.rng` before downtown loads. */
async function installSimClock(page, seed) {
  const streetSeed = streetSeedFor(seed)
  await page.evaluate(({ seed, streetSeed }) => {
    const e = globalThis.engine
    if (!e) return
    const simClock0 = 1_700_000_000 + (Math.floor(Number(seed) || 1) * 3600)
    const clockState = { simTotalS: 0 }
    if (e.folkClock) {
      e.folkClock.now = () => simClock0 + clockState.simTotalS
    }
    if (e.street) {
      e.street.rng = streetSeed
    }
    const unwatch = typeof e.watch === 'function'
      ? e.watch((gap) => {
        const dt = Math.min(0.1, Math.max(0, gap / 1000))
        clockState.simTotalS += dt
      })
      : () => {}
    globalThis.__soakClock = {
      clockState,
      simClock0,
      reset(sSeed) {
        clockState.simTotalS = 0
        if (e.street) {
          e.street.reset?.()
          e.street.rng = sSeed
        }
      },
      waitSim(sec) {
        const target = clockState.simTotalS + sec
        const wallDeadline = performance.now() + Math.max(8000, sec * 12_000)
        return new Promise((done) => {
          const check = () => {
            if (clockState.simTotalS >= target || performance.now() >= wallDeadline) done()
            else requestAnimationFrame(check)
          }
          requestAnimationFrame(check)
        })
      },
      stop() { unwatch() },
    }
  }, { seed, streetSeed })
}

/** Moves the player to the seed's downtown starting point and waits until local tiles & street graph settle. */
async function moveDowntown(page, startAt, seed) {
  const streetSeed = streetSeedFor(seed)
  await page.evaluate(async ([x, z, sSeed]) => {
    const e = globalThis.engine
    if (e.alive.riding) e.alive.mount(null)
    e.me.walk(false)
    Object.assign(e.pose, { x, y: 36, z, yaw: 2.3, pitch: -0.05 })
    e.street?.warmAt?.(x * 10, z * 10)
    for (let i = 0; i < 80; i++) {
      await new Promise((r) => setTimeout(r, 250))
      const g = e.ground(x, z)
      const roads = (e.street?.roads?.(x * 10, z * 10, 2600) ?? []).filter((r) => r.open !== false && !(r.flags & 4) && r.line && r.line.length >= 4)
      const wanted = e.world?.stats?.wanted ?? 0
      if (g * 10 > -25 && e.street?.ready && roads.length >= 10 && (wanted === 0 || i >= 24)) {
        Object.assign(e.pose, { x, y: g + 2.2, z, yaw: 2.3, pitch: -0.05 })
        break
      }
    }
    e.me.walk(true)
    if (globalThis.__soakClock) {
      await globalThis.__soakClock.waitSim(0.4)
      // Reset street traffic & simulated clock once downtown tiles are loaded so every run of this seed
      // begins with identical traffic light phases, pedestrian positions, and street RNG state (#304).
      globalThis.__soakClock.reset(sSeed)
    } else {
      await new Promise((r) => setTimeout(r, 600))
      if (e.street) e.street.rng = sSeed
    }
  }, [startAt[0], startAt[1], streetSeed])
}

/**
 * Spawns and mounts a deterministic `fineCar` on the nearest clear open road segment (sorted by road key
 * so tile streaming order never changes the starting car, position, or heading).
 */
async function enterStartingCar(page, avoidAt = null, anchorAt = null) {
  return page.evaluate(async ([avoid, anchor]) => {
    const e = globalThis.engine
    if (e.alive.riding) return { ok: true, how: 'already', name: e.alive.riding.name }

    for (let i = 0; i < 40 && !e.street?.ready; i++) await new Promise((r) => setTimeout(r, 250))

    const ox = anchor ? anchor[0] * 10 : e.pose.x * 10
    const oz = anchor ? anchor[1] * 10 : e.pose.z * 10
    const solid = (cx, cy, cz) => { const k = e.kind(cx, cy, cz) & 15; return k !== 0 && k !== 5 }

    const roads = (e.street?.roads?.(ox, oz, 2800) ?? [])
      .filter((r) => r.open !== false && !(r.flags & 4) && r.line && r.line.length >= 4)
      .sort((a, b) => String(a.key).localeCompare(String(b.key)))

    let best = null, bestDist = Infinity
    for (const r of roads) {
      const x0 = r.line[0], z0 = r.line[1], x1 = r.line[2], z1 = r.line[3]
      const len = Math.hypot(x1 - x0, z1 - z0)
      if (len < 150) continue
      const dx = (x1 - x0) / len, dz = (z1 - z0) / len
      const tx = Math.round(x0 + dx * 40 - dz * 16), tz = Math.round(z0 + dz * 40 + dx * 16)
      if (avoid && Math.hypot(tx - avoid[0], tz - avoid[1]) < 180) continue
      const gy = Math.round(e.ground(tx / 10, tz / 10) * 10)
      if (gy <= -25 || solid(tx, gy + 10, tz)) continue
      const d = Math.hypot(tx - ox, tz - oz)
      if (d < bestDist - 1e-6) {
        bestDist = d
        best = { x: tx, y: gy + 5, z: tz, heading: Math.atan2(dz, dx), roadKey: r.key }
      }
    }

    const spot = best ?? {
      x: Math.round(ox),
      y: Math.round(e.ground(ox / 10, oz / 10) * 10) + 6,
      z: Math.round(oz),
      heading: 0,
      roadKey: null,
    }

    e.me.walk(false)
    Object.assign(e.pose, { x: spot.x / 10, y: spot.y / 10 + 3, z: spot.z / 10, yaw: Math.PI / 2, pitch: 0 })
    e.me.walk(true)
    if (globalThis.__soakClock) await globalThis.__soakClock.waitSim(0.5)
    else await new Promise((r) => setTimeout(r, 500))

    const car = await e.alive.spawn({ ...e.fineCar([spot.x, spot.y, spot.z]), ambient: true })
    if (car?.alive) {
      const own = [0, Math.PI, -Math.PI / 2, Math.PI / 2][car.motor.front] ?? 0
      const q = own - spot.heading
      e.alive.place(car, [spot.x, spot.y + 4, spot.z], [0, Math.sin(q / 2), 0, Math.cos(q / 2)])
      if (globalThis.__soakClock) await globalThis.__soakClock.waitSim(0.4)
      else await new Promise((r) => setTimeout(r, 400))
      e.alive.mount(car)
    }
    return {
      ok: Boolean(car?.alive && e.alive.riding === car),
      how: 'spawned',
      name: car?.name ?? 'none',
      roadKey: spot.roadKey,
      at: [spot.x, spot.y, spot.z],
      heading: Math.round(spot.heading * 1000) / 1000,
    }
  }, [avoidAt, anchorAt])
}

/**
 * Dismounts after a pile-up forms, aims at the wreck cluster, fires 2-3 rockets into the wreck
 * and (when requested or beside a downtown high-rise) 1-2 rockets into the high-rise facade beside
 * it (found via fast deterministic CPU voxel marching, avoiding slow GPU `e.pick` readbacks),
 * then returns so a fresh car can be mounted.
 */
async function blastPileupAndResume(page, wreckAt, blastBuilding) {
  return page.evaluate(async ([wx, wz, hitWall]) => {
    const e = globalThis.engine
    const waitSim = (sec) => globalThis.__soakClock ? globalThis.__soakClock.waitSim(sec) : new Promise((r) => setTimeout(r, sec * 1000))
    e.input.hold('KeyW', false)
    e.input.hold('KeyS', false)
    e.input.hold('KeyA', false)
    e.input.hold('KeyD', false)
    e.input.hold('ShiftLeft', false)
    if (e.alive.riding) e.alive.mount(null)
    await waitSim(0.35)

    // Step ~18 m back from the wreck into clear air (avoiding teleporting the player inside an adjacent building).
    const px = e.pose.x * 10, pz = e.pose.z * 10
    const baseAng = Math.atan2(pz - wz, px - wx)
    const solid = (cx, cy, cz) => { const k = e.kind(cx, cy, cz) & 15; return k !== 0 && k !== 5 && k !== 13 }
    let standX = px / 10, standZ = pz / 10, gy = Math.max(e.ground(standX, standZ), 2)
    outer: for (const distCells of [180, 140, 100, 70]) {
      for (const angOff of [0, 0.5, -0.5, 1.0, -1.0, 1.6, -1.6, Math.PI]) {
        const cx = wx + Math.cos(baseAng + angOff) * distCells
        const cz = wz + Math.sin(baseAng + angOff) * distCells
        const g = e.ground(cx / 10, cz / 10)
        if (g <= -2) continue
        const cy = Math.round(g * 10)
        if (!solid(cx, cy + 10, cz) && !solid(cx, cy + 16, cz)) {
          standX = cx / 10; standZ = cz / 10; gy = g
          break outer
        }
      }
    }
    e.me.walk(false)
    Object.assign(e.pose, { x: standX, y: gy + 2.0, z: standZ, yaw: Math.atan2(wx / 10 - standX, -(wz / 10 - standZ)), pitch: -0.06 })
    e.me.walk(true)
    await waitSim(0.25)

    // Rocket launcher is tool index 9 (`main.ts` `tools`).
    e.pickTool(9)
    let fired = 0
    let buildingFired = 0
    const wreckRockets = hitWall ? 2 : 3
    for (let i = 0; i < wreckRockets; i++) {
      e.pose.yaw = Math.atan2(wx / 10 - e.pose.x, -(wz / 10 - e.pose.z)) + (i - 1) * 0.08
      e.pose.pitch = -0.06 + (i % 2) * 0.04
      e.input.use()
      fired++
      await waitSim(0.65)
    }

    if (hitWall) {
      // Deterministic CPU voxel probe for nearby building facades (avoids 0.2-3 s/call GPU pick stalls on slow iGPUs).
      const wallMats = new Set([8, 9, 10, 11, 12, 14])
      const eyeX = e.pose.x * 10, eyeY = e.pose.y * 10, eyeZ = e.pose.z * 10
      let wallAim = null
      for (const pitch of [0.28, 0.16]) {
        const cp = Math.cos(pitch), sp = Math.sin(pitch)
        for (let k = 0; k < 12 && !wallAim; k++) {
          const yaw = (k * Math.PI * 2) / 12
          const fx = Math.sin(yaw) * cp, fy = sp, fz = -Math.cos(yaw) * cp
          for (let t = 60; t <= 480; t += 10) {
            const mat = e.kind(eyeX + fx * t, eyeY + fy * t, eyeZ + fz * t) & 15
            if (wallMats.has(mat)) {
              wallAim = { yaw, pitch }
              break
            }
          }
        }
        if (wallAim) break
      }
      if (wallAim) {
        for (let i = 0; i < 2; i++) {
          e.pose.yaw = wallAim.yaw + (i === 0 ? -0.06 : 0.08)
          e.pose.pitch = wallAim.pitch + i * 0.06
          e.input.use()
          fired++
          buildingFired++
          await waitSim(0.65)
        }
      }
    }

    e.pickTool(1)
    return { fired, buildingFired }
  }, [wreckAt[0], wreckAt[1], blastBuilding])
}

/**
 * Installs a deterministic simulated-time autonomous driver inside the page via `engine.watch`:
 *   - Advances on fixed 20 Hz simulated driving ticks (`STEP_S = 0.05`, accumulated from frame `dt <= 0.1 s`),
 *     paused automatically during pile-up rocket/swap beats so driving duration depends only on `durationSec`.
 *   - Sorts road and vehicle queries by stable keys/IDs so tile streaming order cannot skew routing.
 *   - Full throttle + boost on straights, braking only for sharp turns; deliberately steers into traffic to
 *     build 3+ car pile-ups; recovers cleanly with a deterministic road unstick when stuck.
 */
async function runOwnerDrive(page, { durationSec, seed, districts, onProgress, onPhase, pileups = true, rams = true }) {
  const streetSeed = streetSeedFor(seed)
  await page.evaluate(({ durationSec, seed, streetSeed, districts, pileups, rams }) => {
    let a = seed >>> 0
    const rng = () => {
      a = (a + 0x6d2b79f5) >>> 0
      let t = Math.imul(a ^ (a >>> 15), 1 | a)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }

    const e = globalThis.engine
    if (e.street) e.street.rng = streetSeed

    const wrapAngle = (x) => {
      let d = x
      while (d > Math.PI) d -= 2 * Math.PI
      while (d < -Math.PI) d += 2 * Math.PI
      return d
    }

    const STEP_S = 0.05 // Fixed 20 Hz simulated driver tick
    const crashesNow = () => (e.street?.debug?.reactive?.crashes ?? 0) + (e.recorder?.summary?.().crashes ?? 0)
    const state = {
      running: true,
      done: false,
      paused: false,
      targetDriveS: durationSec,
      simDriveS: 0,
      simAccum: 0,
      driverTicks: 0,
      districtIdx: 1 % districts.length,
      districtEnteredAt: 0,
      districtsVisited: [districts[0].name],
      currentRoadKey: null,
      visitedRoads: new Set(),
      roadSequence: [],
      routeTrace: [],
      nextTraceAt: 0,
      stuckS: 0,
      recoverUntil: 0,
      recoverDir: 1,
      recoverTries: 0,
      unsticks: 0,
      carSwaps: 0,
      turns: 0,
      maxKmh: 0,
      speedSum: 0,
      speedSamples: 0,
      prevKmh: 0,
      lastCrashTotal: crashesNow(),
      crashes: 0,
      highSpeedCrashes: 0,
      pileups: 0,
      rockets: 0,
      buildingRockets: 0,
      recentImpacts: [],
      pendingPileup: null,
      lastPileupAt: 0,
      lastPileupDistM: 0,
      steerAccum: 0,
      steering: 0,
      gasHeld: false,
      brakeHeld: false,
      boostHeld: false,
      roadCacheAt: -100,
      roads: [],
      byKey: new Map(),
      lastPos: null,
      distM: 0,
      lastKickAt: -100,
      driveGaps: [],
    }

    const setSteer = (dir) => {
      if (dir === state.steering) return
      if (state.steering) e.input.hold(state.steering > 0 ? 'KeyD' : 'KeyA', false)
      if (dir) e.input.hold(dir > 0 ? 'KeyD' : 'KeyA', true)
      state.steering = dir
    }
    const setGas = (on) => { if (on !== state.gasHeld) { e.input.hold('KeyW', on); state.gasHeld = on } }
    const setBrake = (on) => { if (on !== state.brakeHeld) { e.input.hold('KeyS', on); state.brakeHeld = on } }
    const setBoost = (on) => { if (on !== state.boostHeld) { e.input.hold('ShiftLeft', on); state.boostHeld = on } }
    const releaseAll = () => { setSteer(0); setGas(false); setBrake(false); setBoost(false) }

    const refreshRoads = (cx, cz, force = false) => {
      if (!force && state.roads.length && state.simDriveS - state.roadCacheAt < 1.8) return
      state.roadCacheAt = state.simDriveS
      const list = (e.street?.roads?.(cx, cz, 4500) ?? [])
        .filter((r) => r.open !== false && !(r.flags & 4) && r.line && r.line.length >= 4)
        .sort((x, y) => String(x.key).localeCompare(String(y.key)))
      state.roads = list
      state.byKey = new Map(list.map((r) => [r.key, r]))
    }

    const segDir = (line, idx = 0) => Math.atan2(line[idx + 3] - line[idx + 1], line[idx + 2] - line[idx])

    const recordRoad = (key) => {
      state.currentRoadKey = key
      state.visitedRoads.add(key)
      if (state.roadSequence.at(-1) !== key) state.roadSequence.push(key)
      if (state.visitedRoads.size > 200) state.visitedRoads.clear()
    }

    const pickRoad = (cx, cz, heading, goalX, goalZ) => {
      refreshRoads(cx, cz)
      const cur = state.currentRoadKey ? state.byKey.get(state.currentRoadKey) : null
      if (cur) {
        const line = cur.line
        const ex = line[line.length - 2], ez = line[line.length - 1]
        const px = line[line.length - 4], pz = line[line.length - 3]
        const distEnd = Math.hypot(ex - cx, ez - cz)
        // Compute nearest vertex distance and forward dot so passing the end of `cur` advances instead of turning back.
        let minRoadD = Infinity
        for (let i = 0; i + 1 < line.length; i += 2) {
          const d = Math.hypot(line[i] - cx, line[i + 1] - cz)
          if (d < minRoadD) minRoadD = d
        }
        const alongEnd = (ex - cx) * (ex - px) + (ez - cz) * (ez - pz)
        if (distEnd > 140 && minRoadD < 260 && alongEnd > 0) return cur
        const cands = (cur.next ?? [])
          .map((k) => state.byKey.get(k))
          .filter(Boolean)
          .sort((x, y) => String(x.key).localeCompare(String(y.key)))
        if (cands.length && distEnd < 320) {
          const goalAng = Math.atan2(goalZ - cz, goalX - cx)
          let best = null, bestScore = -Infinity
          for (const n of cands) {
            const ang = segDir(n.line, 0)
            const turnCost = Math.abs(wrapAngle(ang - heading))
            if (turnCost > 2.4) continue
            const alignGoal = Math.cos(wrapAngle(ang - goalAng))
            const revisitPenalty = state.visitedRoads.has(n.key) ? -0.45 : 0
            // Prefer wide/fast roads with straighter continuation so we carry high speed across SF.
            const score = alignGoal * 1.3 - turnCost * 0.55 + revisitPenalty + (rng() - 0.5) * 0.15
            if (score > bestScore) { bestScore = score; best = n }
          }
          if (best) {
            if (Math.abs(wrapAngle(segDir(best.line, 0) - heading)) > 0.45) state.turns++
            recordRoad(best.key)
            return best
          }
        }
      }

      const goalAng = Math.atan2(goalZ - cz, goalX - cx)
      let best = null, bestScore = -Infinity
      for (const r of state.roads) {
        const sx = r.line[0], sz = r.line[1], ex = r.line[r.line.length - 2], ez = r.line[r.line.length - 1]
        const mx = (sx + ex) * 0.5, mz = (sz + ez) * 0.5
        const d = Math.hypot(mx - cx, mz - cz)
        if (d > 1400) continue
        const ang = segDir(r.line, 0)
        const headDiff = Math.abs(wrapAngle(ang - heading))
        const goalAlign = Math.cos(wrapAngle(ang - goalAng))
        const score = goalAlign * 1.2 - headDiff * 0.7 - d / 500 + (state.visitedRoads.has(r.key) ? -0.3 : 0)
        if (score > bestScore) { bestScore = score; best = r }
      }
      if (best) recordRoad(best.key)
      return best
    }

    const lookaheadOnRoad = (r, cx, cz) => {
      const line = r.line
      let bestDist = Infinity, bestI = 0
      for (let i = 0; i + 1 < line.length; i += 2) {
        const d = Math.hypot(line[i] - cx, line[i + 1] - cz)
        if (d < bestDist) { bestDist = d; bestI = i }
      }
      let rem = 420, px = line[bestI], pz = line[bestI + 1], dx = 1, dz = 0
      for (let i = bestI; i + 3 < line.length; i += 2) {
        const ax = line[i], az = line[i + 1], bx = line[i + 2], bz = line[i + 3]
        const seg = Math.hypot(bx - ax, bz - az)
        if (seg < 1) continue
        dx = (bx - ax) / seg; dz = (bz - az) / seg
        if (seg >= rem) { px = ax + dx * rem; pz = az + dz * rem; rem = 0; break }
        rem -= seg; px = bx; pz = bz
      }
      if (rem > 0 && r.next?.length) {
        const nxtKeys = [...r.next].sort((x, y) => String(x).localeCompare(String(y)))
        const nxt = state.byKey.get(nxtKeys[0])
        if (nxt && nxt.line.length >= 4) {
          const ax = nxt.line[0], az = nxt.line[1], bx = nxt.line[2], bz = nxt.line[3]
          const seg = Math.hypot(bx - ax, bz - az) || 1
          dx = (bx - ax) / seg; dz = (bz - az) / seg
          px = ax + dx * Math.min(rem, seg); pz = az + dz * Math.min(rem, seg)
        }
      }
      return { tx: px - dz * 16.5, tz: pz + dx * 16.5 }
    }

    /** Picks a traffic/wreck target ahead to deliberately ram head-on, from behind, or into an existing wreck. */
    const pickRamTarget = (cx, cz, heading, simT) => {
      const nearby = (e.street?.cars?.(cx, cz, 900) ?? []).slice().sort((x, y) => (x.id ?? 0) - (y.id ?? 0))
      let best = null, bestScore = -Infinity
      for (const c of nearby) {
        if (c.kind !== 'traffic' && c.kind !== 'parked') continue
        const dx = c.x - cx, dz = c.z - cz
        const d = Math.hypot(dx, dz)
        if (d < 45 || d > 850) continue
        const ang = Math.atan2(dz, dx)
        const rel = Math.abs(wrapAngle(ang - heading))
        if (rel > 0.58) continue // only aim at cars within a ~33 deg forward cone so we stay on the road
        const trafficBonus = c.kind === 'traffic' ? 1.8 : 0.45
        const headOnBonus = c.kind === 'traffic' && Math.cos(wrapAngle(c.heading - heading)) < -0.5 ? 0.9 : 0
        const nearRecent = state.recentImpacts.some((imp) => simT - imp.at < 14 && Math.hypot(c.x - imp.x, c.z - imp.z) < 420) ? 1.4 : 0
        const score = trafficBonus + headOnBonus + nearRecent - rel * 2.1 - d / 900
        if (score > bestScore) { bestScore = score; best = c }
      }
      return best
    }

    const unstickOntoRoad = (car, cx, cz, goalX, goalZ) => {
      refreshRoads(cx, cz, true)
      const solid = (x, y, z) => { const k = e.kind(x, y, z) & 15; return k !== 0 && k !== 5 }
      const goalAng = Math.atan2(goalZ - cz, goalX - cx)
      let best = null, bestScore = -Infinity
      for (const r of state.roads) {
        if (r.key === state.currentRoadKey) continue
        const x0 = r.line[0], z0 = r.line[1], x1 = r.line[2], z1 = r.line[3]
        const seg = Math.hypot(x1 - x0, z1 - z0)
        if (seg < 150) continue
        const d = Math.hypot(x0 - cx, z0 - cz)
        if (d < 120 || d > 1200) continue
        const dx = (x1 - x0) / seg, dz = (z1 - z0) / seg
        const tx = Math.round(x0 + dx * 45 - dz * 16.5), tz = Math.round(z0 + dz * 45 + dx * 16.5)
        const gy = Math.round(e.ground(tx / 10, tz / 10) * 10)
        if (gy <= -25 || solid(tx, gy + 12, tz)) continue
        const align = Math.cos(wrapAngle(Math.atan2(dz, dx) - goalAng))
        const score = align * 1.5 - d / 600 + (state.visitedRoads.has(r.key) ? -0.8 : 0.4)
        if (score > bestScore) { bestScore = score; best = { x: tx, y: gy + 8, z: tz, heading: Math.atan2(dz, dx), key: r.key } }
      }
      if (!best) return false
      const own = [0, Math.PI, -Math.PI / 2, Math.PI / 2][car.motor.front] ?? 0
      const q = own - best.heading
      e.alive.place(car, [best.x, best.y, best.z], [0, Math.sin(q / 2), 0, Math.cos(q / 2)])
      e.alive.kick(car, [Math.cos(best.heading) * 320, 0, Math.sin(best.heading) * 320])
      recordRoad(best.key)
      state.lastPos = [best.x, best.z]
      state.unsticks++
      state.stuckS = 0
      state.recoverTries = 0
      return true
    }

    const stepDriver = (dt) => {
      if (!state.running || state.paused || state.done) return
      const car = e.alive?.riding
      if (!car || !car.alive) { releaseAll(); return }
      const w = e.alive.where(car)
      if (!w) { releaseAll(); return }

      state.simDriveS += dt
      state.driverTicks++
      const simT = state.simDriveS
      const cx = w.at[0], cz = w.at[2]
      const heading = Math.atan2(w.front[2], w.front[0])
      const kmh = Math.abs(e.alive.telemetry?.kmh ?? 0)
      if (kmh > state.maxKmh) state.maxKmh = kmh
      state.speedSum += kmh
      state.speedSamples++

      if (state.lastPos) {
        const d = Math.hypot(cx - state.lastPos[0], cz - state.lastPos[1]) / 10
        if (d < 120) state.distM += d
      }
      state.lastPos = [cx, cz]

      if (simT >= state.nextTraceAt) {
        state.nextTraceAt += 5
        state.routeTrace.push({
          t: Math.round(simT * 10) / 10,
          x: Math.round(cx) / 10,
          z: Math.round(cz) / 10,
          distM: Math.round(state.distM * 10) / 10,
          kmh: Math.round(kmh * 10) / 10,
          road: state.currentRoadKey,
          district: districts[state.districtIdx].name,
        })
      }

      if (simT >= state.targetDriveS) {
        state.done = true
        state.running = false
        releaseAll()
        return
      }

      // Detect crashes (reactive street crashes + recorder crashes) and high-speed impacts (>= 100 km/h).
      const curCrash = crashesNow()
      if (curCrash > state.lastCrashTotal) {
        const delta = curCrash - state.lastCrashTotal
        state.lastCrashTotal = curCrash
        state.crashes += delta
        if (Math.max(kmh, state.prevKmh) >= 100) state.highSpeedCrashes += delta
        state.recentImpacts.push({ x: cx, z: cz, at: simT })
        if (state.recentImpacts.length > 24) state.recentImpacts.shift()
      }
      if (state.prevKmh - kmh > 45 && state.prevKmh >= 70) {
        state.recentImpacts.push({ x: cx, z: cz, at: simT })
        if (state.recentImpacts.length > 24) state.recentImpacts.shift()
      }
      state.prevKmh = kmh

      // Check whether a 3+ car pile-up has formed near us so the outer loop can fire rockets into it.
      if (pileups && !state.pendingPileup && simT - state.lastPileupAt >= 28 && state.distM - state.lastPileupDistM >= 180) {
        let clusterLive = 0
        for (const t of e.alive.things) {
          if (!t.alive || t === car) continue
          const tw = e.alive.where(t)
          if (tw && Math.hypot(tw.at[0] - cx, tw.at[2] - cz) < 380) clusterLive++
        }
        const recentCluster = state.recentImpacts.filter((imp) => simT - imp.at < 16 && Math.hypot(imp.x - cx, imp.z - cz) < 420).length
        if (clusterLive >= 2 || recentCluster >= 2) {
          state.pileups++
          state.lastPileupAt = simT
          state.lastPileupDistM = state.distM
          state.pendingPileup = [cx, cz]
          releaseAll()
          state.paused = true
          return
        }
      }

      // Advance district waypoint when within 340 m or after 45 simulated seconds on one leg.
      const distObj = districts[state.districtIdx]
      const goalX = distObj.at[0] * 10, goalZ = distObj.at[1] * 10
      const toGoalM = Math.hypot(goalX - cx, goalZ - cz) / 10
      if (toGoalM < 340 || simT - state.districtEnteredAt >= 45) {
        state.districtIdx = (state.districtIdx + 1) % districts.length
        state.districtEnteredAt = simT
        const nextName = districts[state.districtIdx].name
        if (!state.districtsVisited.includes(nextName)) state.districtsVisited.push(nextName)
      }

      if (simT < state.recoverUntil) {
        setGas(false)
        setBoost(false)
        setBrake(true)
        setSteer(state.recoverDir)
        return
      }

      if (kmh < 6) {
        state.stuckS += dt
        if (state.stuckS > 2.2) {
          state.recoverTries++
          state.stuckS = 0
          if (state.recoverTries >= 2) {
            releaseAll()
            unstickOntoRoad(car, cx, cz, goalX, goalZ)
            return
          }
          state.recoverDir = state.recoverTries % 2 === 1 ? 1 : -1
          state.recoverUntil = simT + 0.9
          return
        }
      } else {
        state.stuckS = Math.max(0, state.stuckS - dt * 2)
        if (kmh > 30) state.recoverTries = 0
      }

      const road = pickRoad(cx, cz, heading, goalX, goalZ)
      let tx = goalX, tz = goalZ
      if (road) {
        const pt = lookaheadOnRoad(road, cx, cz)
        tx = pt.tx; tz = pt.tz
      }
      // Deliberately steer into traffic ahead to cause high-speed rams and pile-ups!
      const ram = rams ? pickRamTarget(cx, cz, heading, simT) : null
      if (ram) { tx = ram.x; tz = ram.z }

      const err = wrapAngle(Math.atan2(tz - cz, tx - cx) - heading)
      const absErr = Math.abs(err)

      const sharpTurn = !ram && absErr > 0.72 && kmh > 65
      if (sharpTurn) {
        setGas(false)
        setBoost(false)
        setBrake(true)
      } else {
        setBrake(false)
        setGas(true)
        setBoost(absErr < 0.36)
        // Bounded simulated-time straightaway assist so cars hit 110-145 km/h cleanly without 300+ km/h impulse spikes.
        if (absErr < 0.22 && kmh > 15 && kmh < 100 && simT - state.lastKickAt >= 1.8) {
          state.lastKickAt = simT
          const boostDelta = Math.min(180, Math.max(40, (118 - kmh) * 2.2))
          e.alive.kick(car, [w.front[0] * boostDelta, 0, w.front[2] * boostDelta])
        }
      }

      state.steerAccum += Math.max(-1, Math.min(1, err * 2.8))
      if (state.steerAccum > 0.42) { state.steerAccum -= 1; setSteer(1) }
      else if (state.steerAccum < -0.42) { state.steerAccum += 1; setSteer(-1) }
      else setSteer(0)
    }

    const unwatch = typeof e.watch === 'function'
      ? e.watch((gap) => {
        if (!state.running || state.paused || state.done) return
        if (gap > 0 && gap < 60_000) state.driveGaps.push(gap)
        const dt = Math.min(0.1, Math.max(0, gap / 1000))
        state.simAccum += dt
        let steps = 0
        while (state.simAccum >= STEP_S && steps < 2 && state.running && !state.paused && !state.done) {
          state.simAccum -= STEP_S
          stepDriver(STEP_S)
          steps++
        }
      })
      : () => {}

    const snapshot = () => {
      const sortedGaps = state.driveGaps.slice().sort((x, y) => x - y)
      const p50Gap = sortedGaps.length ? sortedGaps[sortedGaps.length >> 1] : 0
      const p95Gap = sortedGaps.length ? sortedGaps[Math.floor(sortedGaps.length * 0.95)] : 0
      return {
        simDriveS: Math.round(state.simDriveS * 10) / 10,
        targetDriveS: state.targetDriveS,
        driverTicks: state.driverTicks,
        driveFrames: sortedGaps.length,
        driveFrameMsP50: Math.round(p50Gap * 10) / 10,
        driveFrameMsP95: Math.round(p95Gap * 10) / 10,
        driveFpsP50: p50Gap > 0 ? Math.round((1000 / p50Gap) * 10) / 10 : 0,
        driveFpsP95: p95Gap > 0 ? Math.round((1000 / p95Gap) * 10) / 10 : 0,
        done: state.done,
        distM: Math.round(state.distM * 10) / 10,
        avgKmh: state.speedSamples ? Math.round((state.speedSum / state.speedSamples) * 10) / 10 : 0,
        maxKmh: Math.round(state.maxKmh * 10) / 10,
        turns: state.turns,
        unsticks: state.unsticks,
        carSwaps: state.carSwaps,
        crashes: state.crashes,
        highSpeedCrashes: state.highSpeedCrashes,
        pileups: state.pileups,
        rockets: state.rockets,
        buildingRockets: state.buildingRockets,
        districtsVisited: state.districtsVisited,
        currentDistrict: districts[state.districtIdx].name,
        roadSequence: state.roadSequence,
        routeTrace: state.routeTrace,
      }
    }

    globalThis.__driveSoak = {
      state,
      takePendingPileup() {
        const p = state.pendingPileup
        state.pendingPileup = null
        return p
      },
      recordRockets(n, buildingN = 0) {
        state.rockets += n
        state.buildingRockets += buildingN
        state.carSwaps++
        state.lastCrashTotal = crashesNow()
        state.currentRoadKey = null
        state.lastPos = null
        state.simAccum = 0
        state.paused = false
      },
      stop() {
        state.running = false
        unwatch()
        releaseAll()
        return snapshot()
      },
      status: snapshot,
    }
  }, { durationSec, seed, streetSeed, districts, pileups, rams })

  const startedAt = Date.now()
  // Wall-clock safety cap so a wedged page can never run forever even when simDriveS is slow on an iGPU.
  const wallCapAt = startedAt + Math.max(900_000, durationSec * 5 * 1000)
  let nextLogSimS = 30
  let pileupCounter = 0
  while (Date.now() < wallCapAt) {
    await sleep(400)
    const tickInfo = await page.evaluate(() => {
      const ds = globalThis.__driveSoak
      if (!ds) return { done: true, running: false, riding: false, pending: null, simDriveS: 0 }
      return {
        done: Boolean(ds.state.done),
        running: Boolean(ds.state.running),
        riding: Boolean(globalThis.engine?.alive?.riding?.alive),
        pending: ds.takePendingPileup(),
        simDriveS: ds.state.simDriveS,
      }
    }).catch(() => ({ done: true, running: false, riding: false, pending: null, simDriveS: 0 }))

    if (tickInfo.done) break
    if (tickInfo.pending) {
      pileupCounter++
      onPhase?.('pileup rockets', `rockets:${pileupCounter}`)
      const pendingPileup = tickInfo.pending
      const blastBuilding = pileupCounter % 2 === 1 || Math.hypot(pendingPileup[0] - 530990, pendingPileup[1] - 673380) < 3500 || Math.hypot(pendingPileup[0] - 525800, pendingPileup[1] - 667430) < 3500
      const res = await blastPileupAndResume(page, pendingPileup, blastBuilding).catch(() => ({ fired: 0, buildingFired: 0 }))
      await enterStartingCar(page, pendingPileup, null).catch(() => ({ ok: false }))
      await page.evaluate(([n, bn]) => globalThis.__driveSoak?.recordRockets?.(n, bn), [res.fired, res.buildingFired ?? 0]).catch(() => {})
      onPhase?.('driving', `drive:post-pileup`)
      continue
    }
    if (!tickInfo.running) break
    if (!tickInfo.riding) {
      const re = await enterStartingCar(page, null, null).catch(() => ({ ok: false }))
      await page.evaluate(() => {
        if (globalThis.__driveSoak?.state) {
          globalThis.__driveSoak.state.carSwaps++
          globalThis.__driveSoak.state.currentRoadKey = null
          globalThis.__driveSoak.state.lastPos = null
          globalThis.__driveSoak.state.simAccum = 0
          globalThis.__driveSoak.state.paused = false
        }
      }).catch(() => {})
      if (!re.ok) break
    }
    if (tickInfo.simDriveS >= nextLogSimS) {
      nextLogSimS += 30
      const st = await page.evaluate(() => globalThis.__driveSoak?.status?.() ?? null).catch(() => null)
      onProgress?.(st)
    }
  }
  const finalStats = await page.evaluate(() => globalThis.__driveSoak?.stop?.() ?? null).catch(() => null)
  await page.evaluate(() => globalThis.__soakClock?.stop?.()).catch(() => {})
  return finalStats
}

// ---------------------------------------------------------------------------------------------------------------
// Telemetry mode: the live run, through the `voxelwright-game` MCP handler (studio/mcp.mjs) so it spawns the same
// arbitrated headless session an agent's game_session_spawn does, with the device presets and the GPU turn.
// ---------------------------------------------------------------------------------------------------------------

/**
 * A stand-in for a Playwright `page` over MCP: `evaluate(fn, arg)` runs `fn(arg)` in the game page with game_eval and
 * returns its JSON value. game_eval caps a result at 64 KB, so the result is parked in the page and read back in
 * chunks; each call has its own slot, since the route driver and the shot taker evaluate side by side.
 * `call(name, args)` is the MCP tool call: it returns the tool's structured result or throws its error.
 */
export function pageOverMcp(call, sessionId, { chunk = 48_000 } = {}) {
  let seq = 0
  const evalIn = async (expression) => (await call('game_eval', { sessionId, expression })).value
  return {
    async evaluate(fn, arg) {
      const slot = ++seq
      const callText = typeof fn === 'function' ? `(${fn.toString()})(${arg === undefined ? '' : JSON.stringify(arg)})` : String(fn)
      const len = await evalIn(`(async () => { const r = await ${callText}; (globalThis.__vwRets ??= {})[${slot}] = JSON.stringify(r === undefined ? null : r); return globalThis.__vwRets[${slot}].length })()`)
      let text = ''
      for (let at = 0; at < len; at += chunk) text += await evalIn(`globalThis.__vwRets[${slot}].slice(${at}, ${at + chunk})`)
      await evalIn(`delete globalThis.__vwRets[${slot}]`).catch(() => {})
      return JSON.parse(text)
    },
  }
}

/** Page-side: counts every drawn frame's gap (engine.watch), whether the world was still streaming sectors in, and the GPU bytes held. */
const installCollector = () => {
  const e = globalThis.engine
  if (typeof e?.watch !== 'function') throw new Error('engine.watch is missing: cannot time frames')
  const cap = 60_000
  const gaps = new Float32Array(cap), settling = new Uint8Array(cap)
  const rec = { n: 0, on: false, held: false, skip: 0, peak: 0, lastAt: 0 }
  const held = () => { const t = e.gpuLedger?.().totalBytes; if (typeof t === 'number' && t > rec.peak) rec.peak = t }
  const off = e.watch((gap) => {
    if (!rec.on) return
    if (rec.skip > 0) { rec.skip--; return } // the frame after a held stretch carries the whole stretch in its gap
    if (rec.n < cap) {
      const w = e.world?.stats
      gaps[rec.n] = gap
      settling[rec.n] = e.settling || (w && (w.wanted > 0 || w.stale > 0)) ? 1 : 0 // the page's own "making N sectors"
      rec.n++
    }
    const now = performance.now()
    if (now - rec.lastAt >= 250) { rec.lastAt = now; held() }
  })
  globalThis.__vwTelemetry = {
    start() { rec.n = 0; rec.peak = 0; rec.on = true; held() },
    stop() { rec.on = false; held(); off() },
    /** Pauses the count while the harness itself costs frames (a screenshot), then drops the frames its cost reached. */
    hold(on) { rec.on = !on; if (!on) rec.skip = 2 },
    read: () => ({ n: rec.n, gaps: Array.from(gaps.subarray(0, rec.n), (g) => Math.round(g * 100) / 100), settling: Array.from(settling.subarray(0, rec.n)), peak: rec.peak, sessionPeak: e.gpuLedger?.().peakBytes ?? 0, full: rec.n >= cap }),
  }
  return true
}

/** Page-side: the tier's graphics preset and resolution (a pinned scale, or steered to the target frame rate: 30 or 60). */
const configureTier = ({ scale, fps }) => {
  const e = globalThis.engine
  const applied = {}
  try { e.graphics.preset = 'high'; applied.graphics = e.graphics.preset } catch (err) { applied.graphicsError = String(err?.message ?? err) }
  try { e.graphics.resolution = scale ? { scale, auto: false } : { auto: true, target: fps }; applied.resolution = e.graphics.resolution } catch (err) { applied.resolutionError = String(err?.message ?? err) }
  applied.tier = e.tiles?.device ?? null
  applied.canvas = [document.querySelector('canvas')?.width ?? 0, document.querySelector('canvas')?.height ?? 0]
  applied.adapter = e.gpu?.adapter ?? null
  return applied
}

/** Runs the telemetry route for real and returns { report, outDir }. Throws when no valid report could be made. */
export async function runDriveTelemetry(args, log = console.error) {
  const tier = TELEMETRY_TIERS[args.tier]
  const outDir = resolve(args.out ?? join(tmpdir(), `voxelwright-drive-telemetry-${args.tier}-${args.fps}-s${args.seed}-${Date.now()}`))
  mkdirSync(outDir, { recursive: true })
  const districts = seededDistricts(args.seed)
  const bundle = args.replay ? JSON.parse(readFileSync(resolve(args.replay), 'utf8')) : null
  if (bundle && !(Array.isArray(bundle.keyframes) && bundle.keyframes.length >= 2)) throw new Error(`${args.replay} has no keyframes to replay (a flight-recorder session bundle has them)`)
  const replayMs = bundle ? Math.max(5000, (bundle.keyframes.at(-1).t - bundle.keyframes[0].t)) : 0
  const seconds = bundle ? Math.round(replayMs / 1000) : args.seconds

  const { createStudioBridge } = await import('../studio/bridge.mjs')
  const capturesDir = join(outDir, '.captures') // the hub's default is ~/.village: a run leaves nothing there
  const bridge = await createStudioBridge({ port: 0, writeRuntimeState: false, autoConnectT3: false, capturesDir })
  const call = async (name, a) => {
    const res = await bridge.mcp.callTool(name, a)
    if (res.isError) throw new Error(`${name}: ${res.content?.[0]?.text ?? 'failed'}`)
    return res.structuredContent ?? {}
  }
  let sessionId = null
  const close = async () => {
    if (sessionId) await call('game_session_close', { sessionId }).catch(() => {})
    sessionId = null
    await bridge.close().catch(() => {})
    rmSync(capturesDir, { recursive: true, force: true })
  }
  const onSig = () => void close().finally(() => process.exit(1))
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, onSig)

  try {
    log(`drive-telemetry: spawning ${args.tier} (${tier.device}${tier.viewport ? ` ${tier.viewport.join('x')}` : ''}), ${args.fps} fps budget, ${bundle ? `replay of ${args.replay}` : `seed ${args.seed}, ${seconds} s`}`)
    // hour, weather and rest=0 pinned: the first view's idle throttle would otherwise halve the frame rate being measured.
    const spawned = await call('game_session_spawn', {
      realm: 'sf', ...(args.dist ? { distDir: resolve(args.dist) } : {}), path: '/sf/index.html?hour=12&rain=0&fog=0&rest=0',
      device: tier.device, ...(tier.viewport ? { viewport: tier.viewport } : {}), timeoutMs: 300_000,
    })
    sessionId = spawned.sessionId
    if (!sessionId) throw new Error('game_session_spawn returned no sessionId')
    const page = pageOverMcp(call, sessionId)
    const explored = await call('game_act', { sessionId, action: 'explore', timeoutMs: 120_000 })
    log(`drive-telemetry: in the city (${JSON.stringify(explored).slice(0, 120)})`)

    if (!bundle) await page.evaluate(seedPageMathRandom, args.seed) // as the long soak's init script does, from here on
    const applied = await page.evaluate(configureTier, { scale: tier.scale, fps: args.fps })
    if (tier.device === 'iphone-portrait' && applied.tier !== 'phone') throw new Error(`the page took itself for a ${applied.tier}, not a phone: the numbers would not be the phone's`)
    await page.evaluate(installCollector)

    let stats = null
    let progress
    const t0 = Date.now()
    if (bundle) {
      progress = async () => (Date.now() - t0) / (replayMs + 2000)
    } else {
      await installSimClock(page, args.seed)
      await moveDowntown(page, districts[0].startAt, args.seed)
      const car = await enterStartingCar(page, null, districts[0].startAt)
      if (!car.ok) throw new Error('could not enter a starting car')
      log(`drive-telemetry: seated in ${car.name} (${car.how}); driving`)
      progress = async () => ((await page.evaluate(() => globalThis.__driveSoak?.state?.simDriveS ?? 0)) / seconds)
    }

    const shots = []
    const takeShot = async (plan) => {
      // A capture stalls the page for as long as it takes (seconds at 2560x1440): it is not the game's hitch, so it is not counted.
      await page.evaluate(() => globalThis.__vwTelemetry.hold(true)).catch(() => {})
      try {
        const r = await call('game_frame', { sessionId, save: true, includeImage: false, timeoutMs: 120_000 })
        if (!r.screenshotPath) throw new Error('no screenshotPath in the frame result')
        const dest = join(outDir, `${plan.name}.png`)
        copyFileSync(r.screenshotPath, dest)
        return { ...plan, path: dest }
      } catch (err) {
        log(`drive-telemetry: ${plan.name} failed: ${err.message}`)
        return { ...plan, path: null, error: String(err.message).slice(0, 200) }
      } finally {
        await page.evaluate(() => globalThis.__vwTelemetry.hold(false)).catch(() => {})
      }
    }
    const plan = keyframePlan()
    let polling = true
    const poller = (async () => {
      while (polling && shots.length < plan.length) {
        await sleep(500)
        const at = await progress().catch(() => 0)
        if (at >= plan[shots.length].at) shots.push(await takeShot(plan[shots.length]))
      }
    })()

    await page.evaluate(() => globalThis.__vwTelemetry.start())
    if (bundle) {
      const { replayKeyframes } = await import('../replay.mjs')
      const out = await replayKeyframes(page, bundle, { speed: 1 })
      // The replay measures no distance, so record where the player ends: two replays of one file compare by this.
      const endAt = await page.evaluate(() => { const p = globalThis.engine.pose; return [p.x, p.y, p.z].map((v) => Math.round(v * 100) / 100) }).catch(() => null)
      stats = { replayedFrames: out.replayedFrames, failedSteps: out.failedSteps, firstError: out.firstError, endAt }
    } else {
      stats = await runOwnerDrive(page, { durationSec: seconds, seed: args.seed, districts, pileups: false, rams: args.rams, onPhase: () => {}, onProgress: (st) => st && log(`    route [sim ${st.simDriveS}/${st.targetDriveS}s]: ${(st.distM / 1000).toFixed(2)} km, avg ${st.avgKmh} km/h (top ${st.maxKmh}), crashes ${st.crashes}`) })
    }
    polling = false
    await poller
    for (const p of plan.slice(shots.length)) shots.push(await takeShot(p)) // a route that ended early still gets its four

    const read = await page.evaluate(() => { const r = globalThis.__vwTelemetry.read(); globalThis.__vwTelemetry.stop(); return r })
    const status = await call('game_status', { sessionId }).catch(() => ({}))
    const errors = [...(spawned.pageErrors ?? []), ...(status.recentPageErrors ?? [])].map((m) => String(m).slice(0, 200))
    if (!read.n) throw new Error('no frame was timed: engine.watch gave nothing during the route')
    for (const sh of shots) if (!sh.path) errors.push(`${sh.name} was not captured: ${sh.error}`)
    const report = buildReport({
      args: { ...args, seconds },
      device: { preset: tier.device, viewport: tier.viewport, scale: tier.scale, about: tier.about, applied },
      route: bundle
        ? { kind: 'replay', seed: args.seed, districts: [], distM: null, avgKmh: null, maxKmh: null, replayedFrames: stats.replayedFrames, failedSteps: stats.failedSteps, firstError: stats.firstError, endAt: stats.endAt }
        : { kind: 'seeded-owner-drive', seed: args.seed, districts: stats?.districtsVisited ?? districts.map((d) => d.name), distM: stats?.distM ?? null, avgKmh: stats?.avgKmh ?? null, maxKmh: stats?.maxKmh ?? null, crashes: stats?.crashes ?? 0 },
      gaps: read.gaps, settling: read.settling, gpu: { peakBytes: read.peak, sessionPeakBytes: read.sessionPeak }, shots, errors,
    })
    if (read.full) report.errors.push('the frame buffer filled (60000 frames): the tail of the route is not in the statistics')
    const problems = validateReport(report)
    if (problems.length) throw new Error(`the report does not match its schema:\n  ${problems.join('\n  ')}`)
    writeFileSync(join(outDir, 'telemetry.json'), JSON.stringify(report))
    return { report, outDir }
  } finally {
    for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.off(sig, onSig)
    await close()
  }
}

/** Runs the high-speed SF driving, pile-up, and rocket soak programmatically or via CLI. */
export async function runDriveSoak(options = {}) {
  const minutes = Number(options.minutes ?? 5)
  const seed = Number(options.seed ?? 1)
  const guard = Boolean(options.guard ?? false)
  const districts = seededDistricts(seed)
  const outDir = resolve(options.out || join(tmpdir(), `voxelwright-drive-soak-s${seed}-${Date.now()}`))
  mkdirSync(outDir, { recursive: true })

  const session = await launchPhoneSession({
    dist: options.dist ?? 'dist-sf',
    url: options.url,
    out: outDir,
    headed: Boolean(options.headed),
    maxTurnMs: Math.max(3600_000, (minutes + 15) * 60_000),
    inbox: options.inbox,
    captureAnomalies: Boolean(options.captureAnomalies),
    initScripts: [{ fn: seedPageMathRandom, arg: seed }],
  })

  const onSig = () => void session.close().finally(() => process.exit(1))
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, onSig)

  try {
    session.startSampler(1000)
    // Pin time of day, weather, and idle-rest throttling so runs depend only on the seed (#304).
    const device = await session.openSf({ query: 'hour=12&rain=0&fog=0&rest=0', enterCity: true })
    await installSimClock(session.page, seed)

    session.state.phase = 'move downtown'
    session.state.action = 'move-downtown'
    await moveDowntown(session.page, districts[0].startAt, seed)
    const before = session.samples.at(-1)
    if (options.heap) await session.heapOf('before-drive')

    session.state.phase = 'enter car'
    session.state.action = 'enter-car'
    const car = await enterStartingCar(session.page, null, districts[0].startAt)
    console.log(`\nStarting downtown owner-style drive/pile-up soak: ${minutes} sim-min, seed=${seed}, start=${districts[0].name}, car=${car.name} (${car.how}, road=${car.roadKey}, ok=${car.ok})`)
    if (!car.ok) throw new Error('could not enter a starting car for drive-soak')

    // Reset distance baseline once seated in car, ready to drive.
    session.state.distM = 0
    session.state.lastPose = null
    const driveStartIdx = session.samples.length
    session.state.phase = 'driving'
    session.state.action = `drive:${districts[1].name}`

    const crashes0 = await session.page.evaluate(() => globalThis.engine.recorder?.summary?.().crashes ?? 0).catch(() => 0)
    const driveStats = await runOwnerDrive(session.page, {
      durationSec: Math.round(minutes * 60),
      seed,
      districts,
      onPhase: (ph, act) => { session.state.phase = ph; session.state.action = act },
      onProgress: (st) => {
        if (st?.currentDistrict) session.state.action = `drive:${st.currentDistrict}`
        session.say(session.samples.at(-1))
        if (st) console.log(`    route [sim ${st.simDriveS}/${st.targetDriveS}s]: ${(st.distM / 1000).toFixed(2)} km, avg ${st.avgKmh} km/h (top ${st.maxKmh}), crashes ${st.crashes} (${st.highSpeedCrashes} >=100 km/h), pile-ups ${st.pileups}, rockets ${st.rockets} (${st.buildingRockets} high-rise), swaps ${st.carSwaps}, districts [${st.districtsVisited.join(', ')}]`)
      },
    })
    const driveEndIdx = session.samples.length
    if (session.deviceLost518) throw new Error('Mac Metal Code=518 device loss detected — aborting')

    // Settle after parking/exiting car (rise clear of kerbs so street.ts stops waking parked cars during settle).
    session.state.phase = 'settling'
    session.state.action = 'settling'
    await session.page.evaluate(() => { const e = globalThis.engine; if (e.alive.riding) e.alive.mount(null); e.pickTool(1); e.me.walk(false); e.pose.y += 24 }).catch(() => {})
    await sleep(guard ? 15_000 : 25_000)
    await session.mark('settled', 'settled')
    if (options.heap) await session.heapOf('after-drive')

    await session.stopSampler()
    const top = await session.readTopGpu(16)
    const told = await session.readTold()
    const recorded = await session.saveSessionTrace({
      reason: 'soak:drive',
      inbox: options.inbox,
      tags: ['drive-soak', `seed:${seed}`],
      soakMeta: {
        runner: 'drive-soak',
        seed,
        minutes,
        simDriveS: driveStats?.simDriveS ?? null,
        driveFpsP50: driveStats?.driveFpsP50 ?? null,
        driveFpsP95: driveStats?.driveFpsP95 ?? null,
        driveFrameMsP50: driveStats?.driveFrameMsP50 ?? null,
        driveFrameMsP95: driveStats?.driveFrameMsP95 ?? null,
        distM: driveStats?.distM ?? null,
        avgKmh: driveStats?.avgKmh ?? null,
        maxKmh: driveStats?.maxKmh ?? null,
        crashes: driveStats?.crashes ?? null,
        pileups: driveStats?.pileups ?? null,
        rockets: driveStats?.rockets ?? null,
        districtsVisited: driveStats?.districtsVisited ?? [],
        startCar: car,
      },
    })
    const rows = summarizeSamples(session.samples, before)
    const driveSamples = session.samples.slice(driveStartIdx, driveEndIdx)
    const growth = computeGrowthPerKm(driveSamples.length >= 10 ? driveSamples : session.samples, { warmupM: 500 })

    const totalCrashes = Math.max(driveStats?.crashes ?? 0, (told?.crashes ?? 0) - crashes0)
    const totalDeltaMB = rows.totalBytes && before ? (rows.totalBytes.settled - before.totalBytes) / MB : 0
    const peakDeltaMB = rows.totalBytes && before ? (rows.totalBytes.most - before.totalBytes) / MB : 0
    const memPerCrashMB = totalCrashes > 0 ? {
      settledDeltaPerCrashMB: Math.round((totalDeltaMB / totalCrashes) * 100) / 100,
      peakDeltaPerCrashMB: Math.round((peakDeltaMB / totalCrashes) * 100) / 100,
    } : null

    printSummaryTable(rows)
    printGrowthTable(growth)

    console.log('\nDrive / crash / pile-up / rocket summary:')
    console.log(`  sim time: ${driveStats?.simDriveS ?? 0} s / ${driveStats?.targetDriveS ?? Math.round(minutes * 60)} s  driveFpsP50: ${driveStats?.driveFpsP50 ?? '-'} (p50 ${driveStats?.driveFrameMsP50 ?? '-'} ms, p95 ${driveStats?.driveFrameMsP95 ?? '-'} ms)  gpuQuiet: ${recorded.gpuQuiet}`)
    console.log(`  distance: ${((driveStats?.distM ?? 0) / 1000).toFixed(2)} km  avg: ${driveStats?.avgKmh ?? 0} km/h  top: ${driveStats?.maxKmh ?? 0} km/h`)
    console.log(`  crashes: ${totalCrashes} (100+ km/h: ${driveStats?.highSpeedCrashes ?? 0})  pile-ups: ${driveStats?.pileups ?? 0}  rockets: ${driveStats?.rockets ?? 0} (high-rise: ${driveStats?.buildingRockets ?? 0})  car swaps: ${driveStats?.carSwaps ?? 0}`)
    if (memPerCrashMB) {
      console.log(`  memory per crash: settled ${memPerCrashMB.settledDeltaPerCrashMB >= 0 ? '+' : ''}${memPerCrashMB.settledDeltaPerCrashMB} MB/crash, peak +${memPerCrashMB.peakDeltaPerCrashMB} MB/crash`)
    }
    console.log(`  anomalies: ${JSON.stringify(told?.anomalies ?? {})} (total=${recorded.anomaliesCount}, physics_explosion=${told?.anomalies?.physics_explosion ?? 0})`)

    console.log('\nMemory vs time:')
    for (const line of asciiSeries(session.samples, { xKey: 't', xLabel: 'time', buckets: 12 })) console.log(line)
    console.log('\nMemory vs distance:')
    for (const line of asciiSeries(driveSamples.length >= 10 ? driveSamples : session.samples, { xKey: 'distM', xLabel: 'dist', buckets: 12 })) console.log(line)

    console.log('\nLargest GPU objects still held:')
    for (const [label, count, bytes] of top) console.log(`  ${mb(bytes).padStart(8)} MB  ${String(count).padStart(4)} x ${label}`)
    console.log(`\nWhen GPU held the most (${mb(session.gpuPeak.bytes)} MB at ${session.gpuPeak.t} s / ${(session.gpuPeak.distM / 1000).toFixed(2)} km, ${session.gpuPeak.phase}):`)
    for (const [label, count, bytes] of session.gpuPeak.top) console.log(`  ${mb(bytes).padStart(8)} MB  ${String(count).padStart(4)} x ${label}`)

    const last = session.samples.at(-1)
    const coreMem = await session.page.evaluate(() => globalThis.engine?.coreMem?.() ?? null).catch(() => null)
    console.log('\nWorkers at the end:')
    for (const w of last?.perWorker ?? []) {
      console.log(`  ${w.url.padEnd(28)} wasm ${w.wasm.map(mb).join(' + ') || '-'} MB, heap ${mb(w.heap)} MB, typed arrays ${mb(w.backing)} MB`)
    }
    if (coreMem) {
      console.log(`  main coreMem: wasm=${mb(coreMem.wasmBytes)} MB, packs=${coreMem.packs} (${mb(coreMem.packsBytes)} MB), groundEdits=${mb(coreMem.groundEditsBytes)} MB, editsScratch=${mb(coreMem.editsScratchBytes)} MB, bitsSectors=${coreMem.groundBitsSectors}/${coreMem.groundTotalSectors}, keptCells=${coreMem.groundKeptCells}, fineBuf=${mb(coreMem.fineBufBytes)} MB`)
    }

    const summary = {
      scenario: 'downtown-owner-drive-pileup',
      seed,
      minutes,
      car,
      coreMem,
      driveStats,
      crashes: totalCrashes,
      highSpeedCrashes: driveStats?.highSpeedCrashes ?? 0,
      pileups: driveStats?.pileups ?? 0,
      rockets: driveStats?.rockets ?? 0,
      buildingRockets: driveStats?.buildingRockets ?? 0,
      memPerCrashMB,
      device,
      told,
      inboxSession: recorded.saved ? { id: recorded.saved.id, path: recorded.saved.path, anomalies: recorded.anomaliesCount } : null,
      gpuQuiet: recorded.gpuQuiet ?? null,
      gpuPeers: recorded.gpuPeers ?? [],
      errors: session.errors,
      consoleErrors: session.consoleErrors.slice(0, 20),
      rows,
      growth,
      top,
      gpuPeak: session.gpuPeak,
      workers: last?.perWorker ?? [],
      budget: BUDGET,
    }
    writeFileSync(join(outDir, 'samples.jsonl'), session.samples.map((s) => JSON.stringify(s)).join('\n') + '\n')
    writeFileSync(join(outDir, 'summary.json'), JSON.stringify(summary, null, 2))
    writeFileSync(join(outDir, 'growth.json'), JSON.stringify(growth, null, 2))
    writePlotArtifacts(outDir, session.samples)
    console.log(`\nwritten to ${outDir}`)

    const verdict = evaluatePhoneBudget({
      rows,
      workers: summary.workers,
      told,
      errors: session.errors,
      growth,
      checkTotal: true,
      checkSettled: true,
      checkDriveGrowth: true,
      checkAnomalies: false,
    })

    // Ensure the car actually drove meaningful distance at speed.
    const minDistM = Math.min(800, minutes * 200)
    const droveM = driveStats?.distM ?? (rows.totalBytes ? (session.samples.at(-1)?.distM ?? 0) : 0)
    if (droveM < minDistM) {
      const msg = `car actually drove far enough (${droveM.toFixed(0)} m < ${minDistM.toFixed(0)} m)`
      console.log(`  FAIL ${msg}`)
      verdict.failures.push(msg)
      verdict.ok = false
    } else {
      console.log(`  ok   car drove ${(droveM / 1000).toFixed(2)} km (avg ${driveStats?.avgKmh ?? 0} km/h, top ${driveStats?.maxKmh ?? 0} km/h) across ${(driveStats?.districtsVisited ?? []).length} district(s): ${(driveStats?.districtsVisited ?? []).join(', ')}`)
    }

    // Nothing the recorder filed is a fault by itself (#370, soak-faults.mjs): no body asleep with nothing under it.
    const faults = soakFaults(recorded.anomaliesByKind)
    if (!faults.ok) {
      verdict.failures.push(...faults.failures)
      verdict.ok = false
    }

    return { ok: verdict.ok, failures: verdict.failures, summary, outDir }
  } finally {
    for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.off(sig, onSig)
    await session.close()
  }
}

if (isMain && wantsTelemetry(process.argv.slice(2))) {
  let args
  try { args = parseTelemetryArgs(process.argv.slice(2)) } catch (e) { console.error(`drive-soak: ${e.message}\n\n${DRIVE_SOAK_USAGE}`); process.exit(2) }
  try {
    const { report, outDir } = await runDriveTelemetry(args, args.json ? console.error : console.log)
    if (args.json) console.log(JSON.stringify(report))
    else {
      const f = report.frames
      console.log(`\ndrive-telemetry: ${args.tier} @ ${args.fps} fps budget (${f.budgetMs} ms), ${f.n} frames: p50 ${f.p50} / p95 ${f.p95} / p99 ${f.p99} / max ${f.max} ms, ${f.hitches} hitches over ${f.hitchMs} ms, streaming stall ${report.stall.ms} ms over budget (${report.stall.streamingMs} ms streaming) in ${report.stall.events} runs, GPU peak ${report.gpu.peakMB} MB`)
      console.log(`report ${join(outDir, 'telemetry.json')}\nshots  ${report.shots.map((s) => s.path ?? 'FAILED').join('  ')}`)
    }
    process.exit(0)
  } catch (e) {
    console.error(`drive-telemetry: FAILED: ${e.message}`)
    process.exit(1)
  }
}

if (isMain) {
  const guard = has('guard')
  const minutes = Number(arg('minutes', '5'))
  const seed = Number(arg('seed', '1'))
  const result = await runDriveSoak({
    dist: arg('dist', 'dist-sf'),
    url: arg('url', ''),
    minutes,
    seed,
    guard,
    out: arg('out', ''),
    inbox: has('no-inbox') ? null : arg('inbox', ''),
    captureAnomalies: has('capture-anomalies'),
    heap: has('heap'),
    headed: has('headed'),
  })
  if (guard && !result.ok) {
    console.error(`FAILED\n  ${result.failures.join('\n  ')}`)
    process.exit(1)
  }
  if (!result.ok && result.summary.errors.length) {
    console.error(`FAILED (page errors)\n  ${result.summary.errors.join('\n  ')}`)
    process.exit(1)
  }
  console.log(`drive-soak: ${result.ok ? 'ok' : 'over phone budget (reported)'}`)
  process.exit(0)
}
