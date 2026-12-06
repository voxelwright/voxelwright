#!/usr/bin/env node
// QA frame driver for #704 (Gate 3 look lanes): scripts/frame-pace.mjs's race run plus screenshots at course stations and
// keyed to the moment a gate is taken. Local QA only; it writes frames, not a measurement. Env, all optional:
//   QA_CAPTURE=1        take frames (without it this is frame-pace.mjs --race with a stall log)
//   QA_STATIONS=m,m,..  a frame when the pilot passes each distance along the line (default 1500..1560 m)
//   QA_GATE=n           frames at +0, 300, 700 and 1200 ms after gate n is taken (the first screenshot lands a few
//                       ms late: the file name says how late). Armed once the pilot is past QA_GATE_FROM (default 1480 m)
//   QA_VARIANTS=1       at each station also a frame with the beacons off, and a line of the car's hood damage
//   QA_STOP=m           end the run when the pilot passes this distance
//   QA_WRECK=m          strike the car at this distance (a forced wreck) and frame the reset
//   QA_ROOT=dir         the checkout whose engine/ and scripts/ to use (default: this one)
// Usage: QA_CAPTURE=1 QA_GATE=2 QA_STATIONS=1500,1520,1530 QA_STOP=1600 node scripts/qa-gate-frames.mjs --race bay-to-broadway \
//          --mode quality --dist <an SF build> --out <dir>      (frames land in <dir>/qa/)
// The trace of the run (1 Hz: distance, hood damage, wear, wrecked flag) is <dir>/qa/trace.json.
// The frame-pace microscope's reader (#704). It records a run with the page's probe (engine/page/pace-probe.ts,
// `?pace=1`), or reads a ring someone dumped, and says which CPU or GPU pass and which event made each hitch.
//
//   node scripts/frame-pace.mjs [--sf [--dist DIR] | --url URL] [--mode quality|performance] [--fps N] [--seconds 60] [--eval JS] [--out DIR] [--label TEXT]
//       Drives a headed Chrome on the real display (after taking a GPU turn, engine/test/kit.mjs), opens the page with
//       the probe on, waits for the world, sets the frame rate, runs --eval, empties the ring, records --seconds and
//       reads the ring back through the Studio extension `pace` (no global of its own). Default page: the engine
//       server's /city. --sf serves an SF release build (engine/dist-sf, or --dist) and boots Studio into it as the game
//       hub does; --url opens any page (the probe must be in what it serves). --require-timed visTrace,shade,...
//       fails the run unless each named GPU bucket got at least one time from the frame clock.
//   node scripts/frame-pace.mjs --race <course-id> [--mode quality|performance] [--timeout 600] [--dist DIR] [--out DIR] [--label TEXT]
//       A race with no human (#704): boots the SF realm (as --sf), presses F6 and Enter as a player does with the course
//       picked, records from the countdown to the player's finish, and drives the player's car with the race pilot
//       below: the racer's route through every gate (features/racing.ts `racingLine`, the route the rivals are sent),
//       steered and throttled by key holds as test/scenarios.mjs's driver does. The report gains `race`: the finish
//       time, gates taken, the rivals' standings and the pilot's own figures, and each hitch its course distance and SF
//       x, z. A run that does not finish (time out, busted, a gate missed, the ring overrun, the device lost) exits 1.
//   node scripts/frame-pace.mjs --dump ring.json [--target-ms N] [--out DIR]
//       Judges a ring already dumped (the Studio tool `game_ext_pace_dump`, or a run's ring.json).
//   node scripts/frame-pace.mjs --compare before.json after.json
//       Prints the deltas between two reports (pace-report.json) or two rings, marking each that got worse.
//       A before-report made with the old raw-millisecond figures is judged again in vsyncs from the ring.json beside it;
//       with no ring it says plainly that its lock, sawtooth and hitch figures are not comparable (the raw rows still are).
//
// Writes into --out (default ./frame-pace-out): ring.json (a run), pace-report.json and pace-strip.png. The report's
// figures and their definitions are pace-probe.ts `analysePace` (one copy, the unit test's too): frames are judged in
// whole vsyncs of the display's period measured from the run; the old raw-millisecond figures are kept under `raw`.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const root = process.env.QA_ROOT ? resolve(process.env.QA_ROOT) : resolve(dirname(fileURLToPath(import.meta.url)), '..')
const engine = join(root, 'engine')
const { analysePace, CPU_BUCKETS, GPU_BUCKETS, EVENT_NAMES, PACE_SCHEMA } = await import(join(engine, 'page', 'pace-probe.ts'))
const { encodePng, canvas, rect, text } = await import(join(engine, 'sf', 'corridor-shots.mjs'))
const { installRacePilot, courseDistanceM } = await import(join(root, 'scripts', 'race-pilot.mjs'))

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
    size: { type: 'string', default: '1280x720', description: 'the page\'s viewport, CSS pixels' },
    out: { type: 'string', default: 'frame-pace-out', description: 'where ring.json, pace-report.json and pace-strip.png go' },
    label: { type: 'string', description: 'a word for the report and the strip (e.g. "smoke, not a measurement")' },
    'require-timed': { type: 'string', description: 'GPU buckets (comma-separated) that must each be timed at least once, or the run fails' },
    dump: { type: 'string', description: 'judge this dumped ring instead of recording' },
    'target-ms': { type: 'string', description: 'the interval to judge against, in ms (default: the pacer\'s lock, else every refresh); it is turned into whole vsyncs with the measured period' },
    compare: { type: 'boolean', description: 'print the deltas between two reports or rings (two paths)' },
    help: { type: 'boolean', short: 'h', description: 'this text' },
  },
})

const PACE_REPORT_SCHEMA = 'voxelwright.pace-report/2'
const say = (s) => console.log(`frame-pace: ${s}`)

if (opt.help) {
  console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).map((l) => l.slice(3)).join('\n'))
  process.exit(0)
}

/**
 * A report from a path holding a report or a ring dump. A report made before the vsync figures (schema /1) is judged
 * again from the ring beside it (`ring.json`, when it holds the same frames); with no ring its lock, sawtooth and
 * hitch figures are in the old raw milliseconds and cannot be compared with vsync ones: `notComparable` says so.
 */
const reportOf = (path, targetMs) => {
  const doc = JSON.parse(readFileSync(path, 'utf8'))
  if (doc.schema === PACE_REPORT_SCHEMA) return doc
  if (doc.schema === PACE_SCHEMA) return analysePace(doc, { targetMs })
  if (doc.schema === 'voxelwright.pace-report/1') {
    const ringPath = join(dirname(resolve(path)), 'ring.json')
    const ring = existsSync(ringPath) ? JSON.parse(readFileSync(ringPath, 'utf8')) : null
    if (ring?.schema === PACE_SCHEMA && ring.frames === doc.frames) return { ...analysePace(ring), recomputedFrom: ringPath }
    const { lockPct, sawtoothP95, hitches15x, hitches25x, discontinuities, targetMs: rawTarget, targetFrom } = doc
    return { ...doc, schema: PACE_REPORT_SCHEMA, lockPct: null, sawtoothP95: null, hitchesMissed: null, hitches25x: null, alternatingPct: null, standard: null,
      raw: { targetMs: rawTarget, targetFrom, lockPct, sawtoothP95, hitches15x, hitches25x, discontinuities }, notComparable: `${path} was made with the old raw-millisecond figures and has no ring beside it to judge again` }
  }
  throw new Error(`${path} is neither a pace report nor a pace ring (schema ${doc.schema})`)
}

// ── --compare ──
if (opt.compare) {
  if (positionals.length !== 2) { console.error('--compare wants two paths: before.json after.json'); process.exit(2) }
  const [a, b] = positionals.map((p) => reportOf(p))
  const rows = []
  // [name, before, after, which way is worse (1: up is worse, -1: down is worse), how much change counts]
  const add = (name, x, y, worse, noise) => rows.push([name, x, y, worse, noise])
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
  for (const k of ['p50', 'p95', 'p99', 'max']) add(`presentDt ${k} ms`, a.presentDt?.[k], b.presentDt?.[k], 1, 0.25)
  for (const name of CPU_BUCKETS) for (const k of ['mean', 'p99']) add(`cpu ${name} ${k}`, a.cpu?.[name]?.[k], b.cpu?.[name]?.[k], 1, 0.1)
  for (const name of GPU_BUCKETS) for (const k of ['mean', 'p99']) add(`gpu ${name} ${k}`, a.gpu?.[name]?.[k], b.gpu?.[name]?.[k], 1, 0.1)
  const f = (v) => (v === null || v === undefined ? '-' : String(v))
  let worse = 0
  for (const [name, r] of [['before', a], ['after', b]]) {
    if (r.notComparable) console.log(`NOT COMPARABLE (${name}): ${r.notComparable}. Its lock, sawtooth and hitch rows below are blank; the raw rows and the per-pass times still compare.`)
    else if (r.recomputedFrom) console.log(`${name}: old-format report judged again in vsyncs from ${r.recomputedFrom}`)
    if (r.periodMs) console.log(`${name}: period ${r.periodMs} ms (${r.periodFrom}), target ${r.targetVsyncs} vsync${r.targetVsyncs === 1 ? '' : 's'}`)
  }
  console.log(`${'figure'.padEnd(26)}${'before'.padStart(10)}${'after'.padStart(10)}${'delta'.padStart(10)}`)
  for (const [name, x, y, dir, noise] of rows) {
    if ((x === null || x === undefined) && (y === null || y === undefined)) continue
    const delta = typeof x === 'number' && typeof y === 'number' ? Math.round((y - x) * 1000) / 1000 : null
    // A per-pass time counts as worse past its noise and 5% of what it was; a count or a share past its noise.
    const bad = delta !== null && delta * dir > noise && (!name.startsWith('cpu') && !name.startsWith('gpu') ? true : Math.abs(delta) > 0.05 * Math.abs(x))
    if (bad) worse++
    console.log(`${name.padEnd(26)}${f(x).padStart(10)}${f(y).padStart(10)}${f(delta).padStart(10)}${bad ? '  WORSE' : ''}`)
  }
  console.log(`${worse} figure${worse === 1 ? '' : 's'} worse; standards after (vsyncs): lock ${f(b.standard?.lockPct)}, sawtooth ${f(b.standard?.sawtoothP95)}, no 2.5x hitch ${f(b.standard?.hitches25x)}`)
  process.exit(0)
}

// ── the strip: frame time against the target band, stacked buckets, event ticks ──
const hex = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)]
const INK = { back: hex('#0d1017'), panel: hex('#151a24'), text: hex('#e8ecff'), dim: hex('#8b93ad'), band: hex('#1f4d35'), warn: hex('#e0a030'), bad: hex('#ff5a4a'), dot: hex('#ffffff') }
const CPU_INK = ['#5b8def', '#9b6bea', '#47c1a8', '#e8b04a', '#e8735a', '#c04a6a', '#7f8aa3'].map(hex)
const GPU_INK = ['#4aa3ff', '#6ee7b7', '#f6c453', '#f78c6b', '#c084fc', '#64748b', '#f472b6', '#a3e635'].map(hex)
const EVENT_INK = ['#4aa3ff', '#a3e635', '#ff5a4a', '#f6c453', '#c084fc', '#6ee7b7', '#f472b6'].map(hex)
/** Events drawn as a dotted line through the frame panel as well as a tick in their row. */
const SPARSE_EVENTS = new Set(['BREAKER_SMASH', 'CHECKPOINT_BURST'])

function drawStrip(dump, report, label = '') {
  const n = dump.frames
  const cols = Math.max(1, Math.min(n, 1200))
  const per = Math.max(1, Math.ceil(n / cols))
  const W = cols + 80, PAD = 70
  // The title in as many lines as the strip's width needs (a short run's strip is narrow): 6 px a character.
  const title = `PACE STRIP${label ? ` - ${label}` : ''} - TARGET ${report.targetVsyncs} VSYNC (${report.targetMs} MS) - LOCK ${report.lockPct ?? '-'}% - SAW P95 ${report.sawtoothP95 ?? '-'} MS - MISSED ${report.hitchesMissed} 2.5X ${report.hitches25x} - ${n} FRAMES${per > 1 ? ` (${per}/PX)` : ''}`
  const perLine = Math.max(10, Math.floor((W - 8) / 6)), titleLines = []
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
  const yOf = (ms) => yTop + topH - Math.round((Math.max(0, Math.min(maxMs, ms)) / maxMs) * topH)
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
  const gpuTimed = GPU_BUCKETS.some((name) => dump.gpu[name]?.ms.some((v) => v > 0))
  const timedIn = (i) => GPU_BUCKETS.reduce((k, name) => k + (dump.gpu[name]?.ms[i] > 0 ? 1 : 0), 0)
  const rowH = Math.floor(gpuH / GPU_BUCKETS.length)
  for (let c = 0; c < cols; c++) {
    // The frame of the column with the longest interval: a hitch is never averaged away.
    let f = -1
    for (let i = c * per; i < Math.min(n, (c + 1) * per); i++) if (f < 0 || (dump.presentDtMs[i] ?? -1) > (dump.presentDtMs[f] ?? -1)) f = i
    if (f < 0) continue
    const x = PAD + c
    let acc = 0
    cpuNames.forEach((name, k) => { const v = dump.cpu[name]?.[f]; if (v > 0) { const y0 = yOf(acc + v), y1 = yOf(acc); rect(img, x, y0, 1, Math.max(1, y1 - y0), CPU_INK[k]); acc += v } })
    let gacc = 0
    let g = f
    for (let i = c * per; i < Math.min(n, (c + 1) * per); i++) if (timedIn(i) > timedIn(g)) g = i
    const gScale = (ms) => yGpu + gpuH - Math.round((Math.min(target, ms) / target) * gpuH)
    if (gpuTimed) GPU_BUCKETS.forEach((name, k) => { const v = dump.gpu[name]?.ms[g]; if (v > 0) { const y0 = gScale(gacc + v), y1 = gScale(gacc); rect(img, x, y0, 1, Math.max(1, y1 - y0), GPU_INK[k]); gacc += v } })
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
  const legend = (s, ink) => { const w = s.length * 6 + 10; if (lx + w > W) { lx = 4; ly += 10 } rect(img, lx, ly + 1, 6, 6, ink); text(img, lx + 8, ly, s, INK.dim); lx += w + 6 }
  cpuNames.forEach((name, k) => legend(name.replace(/Ms$/, ''), CPU_INK[k]))
  GPU_BUCKETS.forEach((name, k) => legend(name, GPU_INK[k]))
  EVENT_NAMES.forEach((name, k) => legend(name.replaceAll('_', '-'), EVENT_INK[k]))
  return encodePng(img)
}

const out = resolve(opt.out)
/** Writes the report and the strip. `race` (a --race run): the result, and the racing line each hitch is placed on. */
const finish = (dump, extra, race = null) => {
  mkdirSync(out, { recursive: true })
  const targetMs = opt['target-ms'] ? Number(opt['target-ms']) : undefined
  const report = { ...analysePace(dump, { targetMs, top: race ? 50 : undefined }), run: { ...extra, label: opt.label ?? null, probe: dump.meta } }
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
  const dump = JSON.parse(readFileSync(resolve(opt.dump), 'utf8'))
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
async function driveRace(page, tool) {
  const id = opt.race, failed = []
  const racing = (fn, arg) => page.evaluate(fn, arg)
  // In the realm on foot first, as a player is when they press F6 (test/sf-race-hud.mjs waits the same): the landing
  // view's Explore is pressed once the realm has drawn (pressed before, as the --sf boot may, it is not taken).
  await page.waitForFunction(() => document.documentElement?.dataset?.failed === '1' || (globalThis.engine?.seen?.whole > 0 && globalThis.engine.explore), null, { timeout: 300_000 })
  if (await racing(() => globalThis.engine.explore.state !== 'in')) await racing(() => globalThis.engine.explore.go())
  const inRealm = await page.waitForFunction(() => globalThis.engine.explore?.state === 'in' && globalThis.engine.me?.feet, null, { timeout: 180_000 }).then(() => true, () => false)
  if (!inRealm) throw new Error(`not in the realm on foot (explore ${await racing(() => globalThis.engine.explore?.state)})`)
  await page.bringToFront()
  let opened = false
  for (let tries = 0; tries < 3 && !opened; tries++) {
    await page.keyboard.press('F6')
    opened = await page.waitForFunction(() => globalThis.engine.features.get('racing').menu?.isOpen, null, { timeout: 15_000 }).then(() => true, () => false)
  }
  if (!opened) throw new Error(`F6 did not open the Quick Race menu (racing ${await racing(() => globalThis.engine.features.get('racing').state)})`)
  const picked = await racing((id) => { const m = globalThis.engine.features.get('racing').menu; m.select({ course: id }); return m.selection.course }, id)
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
  const line = await page.evaluate(() => globalThis.__racePilot.line)
  let state = 'countdown', last = 0, pilot = null
  // ── QA (Gate 2, local only): stall captures, a 1 Hz trace, and (QA_CAPTURE=1) frames at stations, a forced wreck and the finish card ──
  const qaDir = join(resolve(opt.out), 'qa'); mkdirSync(qaDir, { recursive: true })
  const CAPTURE = process.env.QA_CAPTURE === '1'
  const stations = CAPTURE ? (process.env.QA_STATIONS || '1500,1510,1520,1525,1530,1535,1540,1550,1560').split(',').map(Number) : []
  const STOP_AT = Number(process.env.QA_STOP || Infinity)
  const WRECK_AT = Number(process.env.QA_WRECK || Infinity)
  const qaTrace = [], stalls = []
  let stall = null, wreckDone = false, wreckShot = 0, prevResets = 0
  const streetState = () => page.evaluate(() => {
    const e = globalThis.engine, f = e.features.get('racing'), s = e.street, rid = e.alive?.riding, w = rid && e.alive.where(rid)
    const p = e.pose, x = w ? w.at[0] : p.x * 10, y = w ? w.at[1] : p.y * 10, z = w ? w.at[2] : p.z * 10
    const fw = w ? w.front : [0, 0, 1], view = { eye: [x, y + 15, z], forward: fw, right: [-fw[2], 0, fw[0]], up: [0, 1, 0], tanHalf: 0.6 }
    let cars = null, count = null, cable = null
    try { cars = s?.snapshot(x, z, 500).map((c) => ({ ...c, dM: Math.round(Math.hypot(c.x - x, c.z - z)) / 10 })) } catch (err) { cars = String(err) }
    try { count = s?.count(view, 500) } catch (err) { count = String(err) }
    try { cable = s?.cable(x, z) } catch (err) { cable = String(err) }
    let rec = null
    try { rec = e.recorder?.summary?.() ?? null } catch {}
    return { t: performance.now(), state: f.state, riding: !!rid, feet: !!e.me?.feet, carM: [x / 10, y / 10, z / 10], kmh: e.alive?.telemetry?.kmh ?? null, wrecked: f.wrecked ?? null, wrecks: f.wrecks, resets: f.resets, pilot: globalThis.__racePilot?.status?.() ?? null, cars, count, cable, rec }
  })
  const shot = async (name) => { const p = join(qaDir, `${name}.png`); const f0 = (await tool('status')).framesRecorded; await page.screenshot({ path: p }); const f1 = (await tool('status')).framesRecorded; say(`  qa: wrote ${p} (ring frames ${f0}-${f1})`); return p }
  const qaPoll = CAPTURE ? 250 : 1000
  while (Date.now() - startedAt < seconds * 1000) {
    await page.waitForTimeout(qaPoll)
    let resets, extra
    ;({ state, pilot, resets, extra } = await page.evaluate(() => { const f = globalThis.engine.features.get('racing'); return { state: f.state, pilot: globalThis.__racePilot?.status() ?? null, resets: f.resets, extra: (() => { const e = globalThis.engine, rid = e.alive?.riding, w = rid && e.alive.where(rid); return { wrecks: f.wrecks, scale: e.scale ?? null, shed: e.governor?.shed ?? null, riding: !!rid, x: w ? Math.round(w.at[0]) / 10 : Math.round(e.pose.x * 10) / 10, z: w ? Math.round(w.at[2]) / 10 : Math.round(e.pose.z * 10) / 10, kmh: Math.round(e.alive?.telemetry?.kmh ?? 0), dmg: (() => { try { const d = rid && e.alive.damage(rid); return d ? { hood: Math.round(d.hoodDamage * 1000) / 1000, health: Math.round(d.health * 1000) / 1000 } : null } catch { return null } })(), wear: rid?.state?.wear ?? null, wreckedFlag: !!rid?.state?.wrecked } })() } }))
    const tS = (Date.now() - startedAt) / 1000
    qaTrace.push({ tS, state, alongM: pilot?.alongM, rec: pilot?.recoveries, resets, ...extra })
    // A stall: the pilot has gone under 5 m along the line in 10 s while racing.
    const back = qaTrace.findLast((q) => q.tS <= tS - 10)
    if (state === 'racing' && back && back.state === 'racing' && pilot && pilot.alongM - back.alongM < 5) {
      if (!stall) { stall = { fromS: back.tS, atM: pilot.alongM }; const k = stalls.length; stall.shot = await shot(`stall-${k}-${Math.round(pilot.alongM)}m`); stall.state = await streetState(); stalls.push(stall); say(`  qa: STALL at ${pilot.alongM} m from ${Math.round(back.tS)} s`) }
      stall.toS = tS; stall.toM = pilot.alongM
      if (!stall.shot2 && tS - stall.fromS > 40) { stall.shot2 = await shot(`stall-${stalls.length - 1}-late`); stall.state2 = await streetState() }
    } else if (stall) { stall = null }
    if (CAPTURE && pilot && process.env.QA_GATE && !globalThis.__gateDone && pilot.alongM >= Number(process.env.QA_GATE_FROM || 1480)) {
      globalThis.__gateDone = true
      const want = Number(process.env.QA_GATE)
      const t0 = await page.evaluate((want) => new Promise((res) => { const f = () => { if ((globalThis.__racePilot?.status()?.taken ?? 0) >= want) res(performance.now()); else requestAnimationFrame(f) }; f() }), want)
      say(`  qa: gate ${want} taken`)
      for (const ms of [0, 300, 700, 1200]) { const now = await page.evaluate(() => performance.now()); if (now - t0 < ms) await page.waitForTimeout(ms - (now - t0)); const at = await page.evaluate(() => performance.now()); await shot(`gate${want}-plus-${ms}ms-actual-${Math.round(at - t0)}`) }
    }
    if (CAPTURE && pilot) {
      while (stations.length && pilot.alongM >= stations[0]) { const m = stations.shift(); await shot(`at-${m}m-was-${pilot.alongM}m`); if (process.env.QA_VARIANTS) { const info = await page.evaluate(() => { const e = globalThis.engine; return { hour: e.hour, kmh: e.alive?.telemetry?.kmh, hood: (() => { try { const d = e.alive.damage(e.alive.riding); return d && { hood: d.hoodDamage, health: d.health } } catch { return null } })() } }); say(`  qa: info ${JSON.stringify(info)}`); await page.evaluate(() => globalThis.engine.off.add('beacons')); await page.waitForTimeout(60); await shot(`at-${m}m-nobeacons`); await page.evaluate(() => globalThis.engine.off.delete('beacons')) } }
      if (pilot.alongM >= STOP_AT) break
      if (!wreckDone && pilot.alongM >= WRECK_AT && state === 'racing') {
        wreckDone = true; prevResets = resets
        await page.evaluate(() => { const e = globalThis.engine, w = e.alive.where(e.alive.riding); e.replayEdit({ op: 'strike', at: [w.at[0], w.at[1], w.at[2]], radius: 6, spark: false }) })
        say(`  qa: struck the car at ${pilot.alongM} m`)
        await page.waitForTimeout(400); await shot('wreck-0.4s')
      }
      if (extra.wrecks > (qaTrace.at(-2)?.wrecks ?? 0)) await shot(`wrecked-${extra.wrecks}-at-${pilot.alongM}m`)
      if (wreckDone && wreckShot === 0 && resets > prevResets) { wreckShot = 1; await shot('reset-0s'); await page.waitForTimeout(1500); await shot('reset-1.5s') }
    }
    if (state === 'finished' || state === 'idle' || pilot?.error) break
    if (Date.now() - last > 10_000) { last = Date.now(); say(`  ${Math.round((Date.now() - startedAt) / 1000)} s: ${state}, gate ${pilot?.taken}/${pilot?.total}, ${pilot?.alongM}/${pilot?.lineM} m along the line, ${pilot?.recoveries} recoveries, ${resets ?? 0} resets`) }
  }
  const recordedS = Math.round((Date.now() - startedAt) / 100) / 10
  if (CAPTURE && state === 'finished') { await page.waitForTimeout(2500); await shot('finish-card-2.5s'); await page.waitForTimeout(3000); await shot('finish-card-5.5s') }
  writeFileSync(join(qaDir, 'trace.json'), JSON.stringify(qaTrace))
  writeFileSync(join(qaDir, 'stalls.json'), JSON.stringify(stalls, null, 1))
  { const along = qaTrace.filter((q) => q.state === 'racing'); let stuckS = 0; for (let i = 1; i < along.length; i++) if (along[i].alongM - along[i - 1].alongM < 1 * (along[i].tS - along[i - 1].tS)) stuckS += along[i].tS - along[i - 1].tS
    say(`qa: racing samples ${along.length}, time under 1 m/s along the line ${Math.round(stuckS)} s, stalls>10s ${stalls.length}: ${stalls.map((x) => `${x.atM}-${x.toM} m ${Math.round(x.fromS)}-${Math.round(x.toS)} s`).join('; ')}`) }
  pilot = await page.evaluate(() => globalThis.__racePilot?.stop() ?? null)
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
    failed, line,
    result: {
      course: id, finished, finishS: me?.finishS ?? null, place: me?.place ?? null, gatesTaken: me?.taken ?? pilot?.taken ?? 0, gatesTotal: me?.total ?? pilot?.total ?? 0,
      standings: after.standings, rivals: after.rivals, cops: after.cops, recordedS, pilot,
      // Wrecks the player's car had, and times it was put back on the course (features/racing.ts, #704).
      wrecks: after.wrecks, resets: after.resets,
    },
  }
}

/** What macOS says of its displays (name, pixels, refresh), so a report says what its intervals were measured on. */
const displays = () => {
  if (process.platform !== 'darwin') return null
  try {
    const doc = JSON.parse(execFileSync('system_profiler', ['SPDisplaysDataType', '-json'], { encoding: 'utf8', timeout: 20_000 }))
    return doc.SPDisplaysDataType.flatMap((g) => (g.spdisplays_ndrvs ?? []).map((d) => ({ gpu: g.sppci_model ?? g._name, name: d._name, resolution: d._spdisplays_resolution ?? null, virtual: d['_spdisplays_display-vendor-id'] === '756e6b6e' })))
  } catch { return null }
}

const kit = await import(join(engine, 'test', 'kit.mjs'))
const seconds = opt.race ? Number(opt.timeout) : Number(opt.seconds)
const [vw, vh] = opt.size.split('x').map(Number)
if (opt.mode && opt.mode !== 'quality' && opt.mode !== 'performance') { console.error('--mode is quality or performance'); process.exit(2) }
if (opt.race) opt.sf = true
// A race records from the countdown to the finish: the ring is sized for the time out at 60 fps (pace-probe.ts caps it).
const ringFrames = opt.race ? Math.ceil(seconds * 62) + 600 : 0
const query = `pace=1&rest=0&studio=1&headless=1${opt.mode ? `&mode=${opt.mode}` : ''}${ringFrames ? `&pace-frames=${ringFrames}` : ''}`
let back = () => {}, stopServer = () => {}, browser = null
try {
  back = await kit.turn({ maxMs: (seconds + Number(opt.settle) + 600) * 1000 })
  let address
  if (opt.url) address = `${opt.url}${opt.url.includes('?') ? '&' : '?'}${query}`
  else if (opt.sf) {
    const { resolveSfDist, studioModuleHandler } = await import(join(engine, 'studio', 'game-hub.mjs'))
    const { plain } = await import(join(engine, 'player', 'serve.mjs'))
    const dist = await resolveSfDist(opt.dist, engine)
    const site = await plain(dist, '127.0.0.1', 0, { extra: studioModuleHandler(engine) })
    stopServer = site.stop
    address = `${site.url}/sf/index.html?hour=12&rain=0&fog=0&${query}`
  } else {
    const server = await kit.serve()
    stopServer = server.stop
    address = `${server.url}/city?fly=0&${query}`
  }
  browser = await kit.launchChrome({ ...kit.CHROME, headless: false })
  const context = await browser.newContext({ viewport: { width: vw, height: vh } })
  const page = await context.newPage()
  page.on('pageerror', (e) => say(`page error: ${e.message}`))
  page.on('console', (m) => { if (m.type() === 'error') say(`page console error: ${m.text().slice(0, 300)}`) })
  say(`opening ${address}`)
  await page.goto(address, { waitUntil: 'domcontentloaded', timeout: 120_000 })
  await page.waitForFunction(() => Boolean(globalThis.engine?.recorder || globalThis.engine?.world), null, { timeout: 180_000 })
  if (opt.sf) {
    await page.evaluate(async () => {
      if (globalThis.engine.studio) return
      const studio = await import('/__vw-studio/page/studio/index.ts')
      await studio.bootStudio({ engine: globalThis.engine, canvas: document.querySelector('body > canvas') ?? document.querySelector('canvas') })
    })
    await page.evaluate(() => globalThis.engine.explore?.go?.()).catch((e) => say(`explore: ${e.message}`))
  }
  await page.waitForFunction(() => globalThis.engine?.studio?.registry?.list?.().some((e) => e.id === 'pace'), null, { timeout: 120_000 })
  const tool = (name, args = {}) => page.evaluate(async ([name, args]) => {
    const st = globalThis.engine.studio
    const t = st.registry.list().find((e) => e.id === 'pace').gameTools.find((g) => g.name === name)
    return t.run(st.ctx, args)
  }, [name, args])
  const settled = await page.waitForFunction(() => { const s = globalThis.engine?.world?.stats; return s && s.wanted === 0 && s.stale === 0 }, null, { timeout: Number(opt.settle) * 1000 }).then(() => true, () => false)
  if (!settled) say(`the world was still being made after ${opt.settle} s: recording anyway`)
  if (opt.mode) await page.evaluate((m) => { globalThis.engine.perf.mode = m }, opt.mode)
  if (opt.fps !== undefined) await page.evaluate((f) => { globalThis.engine.perf.rate = f }, Number(opt.fps))
  if (opt.eval) await page.evaluate(async (body) => { await new Function(`return (async () => { ${body} })()`)() }, opt.eval)
  const race = opt.race ? await driveRace(page, tool) : null
  if (!race) {
    await tool('reset')
    say(`recording ${seconds} s`)
    await page.waitForTimeout(seconds * 1000)
  }
  const status = await tool('status')
  const dump = await tool('dump')
  const perf = await page.evaluate(() => ({ mode: globalThis.engine.perf?.mode ?? null, rate: globalThis.engine.perf?.rate ?? null, tier: globalThis.engine.perf?.tier ?? null }))
  const gpuFaults = await page.evaluate(() => (globalThis.engine.gpu?.faults ?? []).slice(0, 20))
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, 'ring.json'), JSON.stringify(dump))
  // A run that drew nothing says why, and fails: a report of 0 frames is not a clean bill. Nor is a ring that wrapped
  // (its first frames are gone), nor a race that was not finished.
  const lost = gpuFaults.some((f) => String(f).startsWith('lost'))
  const failed = []
  if (!dump.frames) failed.push(`${dump.frames} frames recorded`)
  if (lost) failed.push('the GPU device was lost')
  if (status.framesRecorded > status.capacity) failed.push(`${status.framesRecorded} frames recorded into a ring of ${status.capacity}: the first ${status.framesRecorded - status.capacity} are lost`)
  if (race) failed.push(...race.failed)
  if (race) race.result.failed = race.failed
  finish(dump, { address: address.replace(/#.*/, ''), seconds: race ? race.result.recordedS : seconds, settled, perf, gpuFaults, viewport: [vw, vh], headed: true, displays: displays(), chrome: browser.version() }, race ? { ...race.result, line: race.line } : null)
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
