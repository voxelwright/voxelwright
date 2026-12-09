// What each pass costs the GPU on a Mac, by Apple's own clock (#957): a Metal System Trace of Chrome's GPU process
// while the play gate drives the chase, read by encoder.
//
//   node test/metal-trace.mjs [--seconds 8] [--settle 4] [--out <dir>] [gate switches, e.g. --query "scale=0.5" --off nodraw:far]
//   node test/metal-trace.mjs --read <file.trace>     (the table again from a trace kept earlier)
//   node test/metal-trace.mjs --self-check            (the parser on a small saved export; no Instruments needed)
//
// The gate (test/play-gate.mjs) is started with Dawn's `use_user_defined_labels_in_backend`, so each Metal encoder
// carries the WebGPU label the page gave its pass. Once the gate says the window is about to open, this waits
// `--settle` seconds, finds the GPU helper of that Chrome (the `--type=gpu-process` child of the browser the gate
// launched, never another Chrome on the machine), records `xcrun xctrace record --template 'Metal System Trace'
// --attach <pid>` for `--seconds`, lets the gate finish, exports the trace's GPU intervals and prints, per pass label,
// how long the GPU spent in its vertex stage and in its fragment stage (compute passes: their one stage), a frame's
// busy time per channel, and the encoders it could not name. See .agents/skills/performance/references/metal-trace.md
// for what these numbers mean on a tile-based GPU and what the trace cannot see.
//
// Needs Xcode's command-line tools (`xcrun xctrace`) and runs only on macOS. Not in test/all.mjs: it takes the GPU for
// half a minute and writes a few hundred megabytes; its parser's self-check is (`--self-check`).

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const take = (name, fallback) => {
  const i = argv.findIndex((a) => a === `--${name}` || a.startsWith(`--${name}=`))
  if (i < 0) return fallback
  const a = argv[i]
  const value = a.includes('=') ? a.slice(a.indexOf('=') + 1) : argv[i + 1]
  argv.splice(i, a.includes('=') ? 1 : 2)
  return value
}
const flag = (name) => {
  const i = argv.indexOf(`--${name}`)
  if (i >= 0) argv.splice(i, 1)
  return i >= 0
}

export const LABELS = '--enable-dawn-features=use_user_defined_labels_in_backend'

// ---- Reading an export ----------------------------------------------------------------------------------------------
// `xctrace export --xpath '...table[@schema="metal-gpu-intervals"]'` writes one <row> per interval the GPU spent on an
// encoder in one channel (Vertex, Fragment, Compute). A value is written once with `id="N"` and later only as
// `ref="N"`, so the reader keeps every id it meets, nested ones too (a process inside a label is referred to later).

/** Rows of an xctrace table export, each an array of `{ fmt, text }` (or null for a `<sentinel/>`), by column. */
export function readExport(xml) {
  const cols = [...(xml.match(/<schema [\s\S]*?<\/schema>/)?.[0] ?? '').matchAll(/<mnemonic>([^<]+)<\/mnemonic>/g)].map((m) => m[1])
  const byId = new Map(), rows = []
  const tag = /<(\/?)([\w-]+)((?:\s+[\w-]+="[^"]*")*)\s*(\/?)>/g
  const attr = (s, name) => { const m = new RegExp(`\\s${name}="([^"]*)"`).exec(s); return m ? m[1] : undefined }
  const start = xml.indexOf('<row')
  tag.lastIndex = start < 0 ? xml.length : start
  let row = null, depth = 0
  const open = [] // elements being read: { id, fmt, text, top, at }
  for (let m; (m = tag.exec(xml));) {
    const [, close, name, attrs, selfClosing] = m
    if (name === 'row') {
      if (close) { rows.push(row); row = null } else { row = []; depth = 0 }
      continue
    }
    if (!row) continue
    if (close) {
      const el = open.pop()
      depth--
      const value = { fmt: el.fmt, text: xml.slice(el.at, m.index).replace(/<[^>]*>/g, '') }
      if (el.id) byId.set(el.id, value)
      if (el.top) row.push(value)
      continue
    }
    const ref = attr(attrs, 'ref')
    if (selfClosing) {
      const value = ref ? byId.get(ref) ?? null : null
      if (depth === 0) row.push(name === 'sentinel' ? null : value)
      continue
    }
    open.push({ id: attr(attrs, 'id'), fmt: attr(attrs, 'fmt')?.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"'), top: depth === 0, at: tag.lastIndex })
    depth++
  }
  return { cols, rows }
}

/** The GPU's intervals: `{ start, end, channel, frame, depth, pass, kind, encoder, buffer, pid }` in nanoseconds. */
export function gpuIntervals(xml) {
  const { cols, rows } = readExport(xml)
  const at = (name) => cols.indexOf(name)
  const c = { start: at('start'), duration: at('duration'), channel: at('channel-name'), frame: at('frame-number'), depth: at('event-depth'), label: at('event-label'), process: at('process'), buffer: at('cmdbuffer-id'), encoder: at('encoder-id') }
  const out = []
  for (const r of rows) {
    const start = Number(r[c.start]?.text), duration = Number(r[c.duration]?.text)
    if (!Number.isFinite(start) || !Number.isFinite(duration)) continue
    // `Command Buffer 0:Dawn_RenderPassEncoder_overlay-tbdr   (Google Chrome Helper (...) (42642)) 0x1cc74c33`
    const label = r[c.label]?.fmt ?? ''
    const m = /Dawn_(Render|Compute|Blit)PassEncoder(?:_(.*?))?\s{2,}\(/.exec(label) ?? /Dawn_(Render|Compute|Blit)\w*?(?:_(.*?))?\s{2,}\(/.exec(label)
    const pid = Number(/\((\d+)\)\)\s+0x/.exec(label)?.[1] ?? NaN)
    out.push({
      start, end: start + duration, channel: r[c.channel]?.text ?? '?', frame: Number(r[c.frame]?.text ?? -1), depth: Number(r[c.depth]?.text ?? 0),
      // Dawn merges a run of compute passes into one Metal encoder and joins their labels with ` & `; an encoder
      // that is not Dawn's (`Render Command 3`, `Blit Command 0`: Chrome's compositor, Dawn's own copies) is named by kind.
      pass: m ? (m[2] ? m[2].replace(/Dawn_\w+?Encoder_/g, '') : `(${m[1].toLowerCase()}, no label)`) : `(not a pass: ${(/(Render|Blit|Compute) Command/.exec(label)?.[1] ?? 'other').toLowerCase()})`,
      kind: m ? m[1].toLowerCase() : 'other', encoder: r[c.encoder]?.text ?? '', buffer: r[c.buffer]?.text ?? '', pid,
    })
  }
  return out
}

/** Length of the union of `[start, end)` spans (ns): how long a channel was busy, however its spans overlap. */
export function unionNs(spans) {
  const s = spans.map((x) => [x.start, x.end]).sort((a, b) => a[0] - b[0])
  let total = 0, lo = -Infinity, hi = -Infinity
  for (const [a, b] of s) {
    if (a > hi) { if (hi > lo) total += hi - lo; lo = a; hi = b } else if (b > hi) hi = b
  }
  if (hi > lo) total += hi - lo
  return total
}

/**
 * Frames by an anchor pass the page draws once a frame (its first interval on any channel starts a frame), then per
 * pass the mean ms a frame on each channel (Vertex, Fragment, Compute; spans summed), the share of its time that no
 * other interval of the process overlaps (`alone`), and per channel the frame's busy time (the union) and its idle time.
 */
export function tablePerPass(intervals, { anchor = 'march-vis-depth', pid, keep } = {}) {
  const iv = intervals.filter((i) => pid === undefined || i.pid === pid).sort((a, b) => a.start - b.start)
  const starts = []
  let channel = null // the anchor's first channel: its Vertex interval for a render pass, its Compute for a compute one
  for (const i of iv) if (i.pass === anchor && (channel ??= i.channel) === i.channel) starts.push(i.start)
  const frames = []
  for (let k = 0; k + 1 < starts.length; k++) frames.push([starts[k], starts[k + 1]])
  const rows = new Map(), busy = { Vertex: 0, Fragment: 0, Compute: 0, any: 0 }, lengths = []
  let j = 0
  let used = 0
  for (const [a, b] of frames) {
    while (j < iv.length && iv[j].start < a) j++
    const inF = []
    for (let k = j; k < iv.length && iv[k].start < b; k++) inF.push(iv[k])
    if (keep && !keep(inF)) continue
    used++
    lengths.push(b - a)
    for (const ch of ['Vertex', 'Fragment', 'Compute']) busy[ch] += unionNs(inF.filter((i) => i.channel === ch))
    busy.any += unionNs(inF)
    // What each interval held alone: the time no other interval of the frame (any channel) overlapped it.
    const edges = []
    for (const s of inF) { s.alone = 0; edges.push([s.start, 1, s], [s.end, -1, s]) }
    edges.sort((x, y) => x[0] - y[0] || x[1] - y[1])
    const live = new Set()
    let last = a
    for (const [t, d, s] of edges) {
      if (live.size === 1) for (const only of live) only.alone += t - last
      last = t
      if (d > 0) live.add(s); else live.delete(s)
    }
    for (const s of inF) {
      const row = rows.get(s.pass) ?? { pass: s.pass, kind: s.kind, Vertex: 0, Fragment: 0, Compute: 0, alone: 0, encoders: new Set() }
      row[s.channel] = (row[s.channel] ?? 0) + (s.end - s.start)
      row.alone += s.alone; row.encoders.add(s.encoder)
      rows.set(s.pass, row)
    }
  }
  const n = Math.max(1, used)
  const ms = (ns) => Math.round(ns / n / 1e4) / 100
  lengths.sort((x, y) => x - y)
  const q = (p) => (lengths.length ? Math.round(lengths[Math.floor(p * (lengths.length - 1))] / 1e4) / 100 : 0)
  const table = [...rows.values()].map((r) => {
    const sum = r.Vertex + r.Fragment + r.Compute
    return { pass: r.pass, kind: r.kind, vertexMs: ms(r.Vertex), fragmentMs: ms(r.Fragment), computeMs: ms(r.Compute), aloneMs: ms(r.alone), overlapped: sum ? Math.round((1 - r.alone / sum) * 100) : 0, perFrame: Math.round(r.encoders.size / n * 10) / 10 }
  }).sort((x, y) => (y.vertexMs + y.fragmentMs + y.computeMs) - (x.vertexMs + x.fragmentMs + x.computeMs))
  const frameMs = lengths.reduce((x, y) => x + y, 0) / n / 1e6
  return {
    frames: used, anchor, frameMs: Math.round(frameMs * 100) / 100, frameP10: q(0.1), frameP50: q(0.5), frameP90: q(0.9),
    busyMs: { vertex: ms(busy.Vertex), fragment: ms(busy.Fragment), compute: ms(busy.Compute), any: ms(busy.any) },
    idleMs: Math.round((frameMs - busy.any / n / 1e6) * 100) / 100, table,
  }
}

/** One frame's intervals in order, relative to its start: the frame whose length is the median. */
export function typicalFrame(intervals, { anchor = 'march-vis-depth', pid } = {}) {
  const iv = intervals.filter((i) => pid === undefined || i.pid === pid).sort((a, b) => a.start - b.start)
  const starts = []
  let channel = null // the anchor's first channel: its Vertex interval for a render pass, its Compute for a compute one
  for (const i of iv) if (i.pass === anchor && (channel ??= i.channel) === i.channel) starts.push(i.start)
  const frames = []
  for (let k = 0; k + 1 < starts.length; k++) frames.push([starts[k], starts[k + 1]])
  if (!frames.length) return null
  const [a, b] = [...frames].sort((x, y) => (x[1] - x[0]) - (y[1] - y[0]))[frames.length >> 1]
  return { ms: Math.round((b - a) / 1e4) / 100, rows: iv.filter((i) => i.start >= a && i.start < b).map((i) => ({ at: (i.start - a) / 1e6, to: (i.end - a) / 1e6, channel: i.channel, pass: i.pass })) }
}

/** The table as text. `min` leaves out rows under that many ms on every channel. */
export function sayTable(t, { min = 0.05 } = {}) {
  const f = (x) => (x ? x.toFixed(2) : '').padStart(7)
  const lines = [
    `${t.frames} frames by '${t.anchor}': ${t.frameMs} ms mean (p10 ${t.frameP10} · p50 ${t.frameP50} · p90 ${t.frameP90}); busy a frame: vertex ${t.busyMs.vertex} · fragment ${t.busyMs.fragment} · compute ${t.busyMs.compute} · any ${t.busyMs.any}; idle ${t.idleMs} ms`,
    `${'pass'.padEnd(46)} ${'vertex'.padStart(7)} ${'fragmt'.padStart(7)} ${'compute'.padStart(7)} ${'alone'.padStart(7)} overlapped  a frame`,
  ]
  for (const r of t.table) {
    if (Math.max(r.vertexMs, r.fragmentMs, r.computeMs) < min) continue
    lines.push(`${r.pass.slice(0, 46).padEnd(46)} ${f(r.vertexMs)} ${f(r.fragmentMs)} ${f(r.computeMs)} ${f(r.aloneMs)} ${String(r.overlapped).padStart(9)}% ${String(r.perFrame).padStart(7)}`)
  }
  return lines.join('\n')
}

// ---- Recording -------------------------------------------------------------------------------------------------------

const xctrace = (args, options = {}) => spawnSync('xcrun', ['xctrace', ...args], { encoding: 'utf8', maxBuffer: 1 << 30, ...options })

/** The trace's GPU intervals table, exported next to it (`<trace>.gpu-intervals.xml`), and read. */
export function exportIntervals(trace) {
  const out = `${trace.replace(/\.trace$/, '')}.gpu-intervals.xml`
  if (!existsSync(out)) {
    const r = xctrace(['export', '--input', trace, '--output', out, '--xpath', '/trace-toc/run[@number="1"]/data/table[@schema="metal-gpu-intervals"]'])
    if (r.status !== 0) throw new Error(`xctrace export failed: ${(r.stderr || r.stdout).trim().slice(0, 400)}`)
  }
  return readFileSync(out, 'utf8')
}

/** The GPU helper of the Chrome the gate launched: its browser has a Playwright profile and a debugging pipe. */
function gateGpuProcess() {
  const ps = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' }).stdout.split('\n').map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)).filter(Boolean)
  const browsers = ps.filter(([, , , c]) => c.includes('--remote-debugging-pipe') && c.includes('playwright_chromiumdev_profile') && !c.includes('--type=')).map(([, pid]) => pid)
  const gpu = ps.filter(([, , ppid, c]) => browsers.includes(ppid) && c.includes('--type=gpu-process'))
  return gpu.length === 1 ? Number(gpu[0][1]) : gpu.length ? new Error(`${gpu.length} gate browsers are running: close the others`) : null
}

/**
 * Did `pass` draw in these intervals: at least 0.1 ms of its own on any channel, or with `pass:Channel` on that one
 * (`overlay-tbdr:Fragment` tells a `frag:` probe's frames, whose vertices still run, from the others).
 */
export const drew = (split) => {
  const [pass, channel] = split.split(':')
  return (inF) => inF.reduce((t, i) => t + (i.pass === pass && (!channel || i.channel === channel) ? i.end - i.start : 0), 0) >= 1e5
}

/** Two tables side by side, row by row: what each pass took in frames of one kind and of the other. */
export function sayDiff(a, b, { min = 0.1 } = {}) {
  const f = (x) => x.toFixed(2).padStart(7)
  const lines = [`frame: ${a.frameMs} → ${b.frameMs} ms (p50 ${a.frameP50} → ${b.frameP50}); busy vertex ${a.busyMs.vertex} → ${b.busyMs.vertex} · fragment ${a.busyMs.fragment} → ${b.busyMs.fragment} · compute ${a.busyMs.compute} → ${b.busyMs.compute} · any ${a.busyMs.any} → ${b.busyMs.any}; idle ${a.idleMs} → ${b.idleMs}`,
    `${'pass'.padEnd(46)} ${'vertex'.padStart(15)} ${'fragment'.padStart(15)} ${'compute'.padStart(15)}`]
  const names = [...new Set([...a.table, ...b.table].map((r) => r.pass))]
  const zero = { vertexMs: 0, fragmentMs: 0, computeMs: 0 }
  for (const name of names) {
    const x = a.table.find((r) => r.pass === name) ?? zero, y = b.table.find((r) => r.pass === name) ?? zero
    if (Math.max(x.vertexMs, x.fragmentMs, x.computeMs, y.vertexMs, y.fragmentMs, y.computeMs) < min) continue
    lines.push(`${name.slice(0, 46).padEnd(46)} ${f(x.vertexMs)}→${f(y.vertexMs)} ${f(x.fragmentMs)}→${f(y.fragmentMs)} ${f(x.computeMs)}→${f(y.computeMs)}`)
  }
  return lines.join('\n')
}

function say(table, trace, pid, anchor, split) {
  console.log(`\n${trace} (GPU process ${pid}):`)
  console.log(sayTable(table))
  if (split) {
    const yes = tablePerPass(gpuIntervalsCache, { anchor, pid, keep: drew(split) }), no = tablePerPass(gpuIntervalsCache, { anchor, pid, keep: (f) => !drew(split)(f) })
    console.log(`\nframes where '${split}' drew (${yes.frames}) → frames where it did not (${no.frames}):`)
    console.log(sayDiff(yes, no))
  }
  const frame = typicalFrame(gpuIntervalsCache, { anchor, pid })
  if (frame && flagTimeline) {
    console.log(`\na frame of ${frame.ms} ms, in order (start, end, channel, pass):`)
    for (const r of frame.rows) if (r.to - r.at >= 0.02) console.log(`${r.at.toFixed(2).padStart(7)} ${r.to.toFixed(2).padStart(7)}  ${r.channel.padEnd(8)} ${r.pass.slice(0, 70)}`)
  }
}

let gpuIntervalsCache = []
const flagTimeline = flag('timeline')

async function main() {
  if (flag('self-check')) return selfCheck()
  const anchor = take('anchor', 'march-vis-depth'), split = take('split')
  const read = take('read')
  if (read) {
    const pid = Number(take('pid', NaN))
    gpuIntervalsCache = gpuIntervals(exportIntervals(resolve(read)))
    const pids = [...new Set(gpuIntervalsCache.filter((i) => i.kind !== 'other').map((i) => i.pid))]
    const own = Number.isFinite(pid) ? pid : pids[0]
    if (!Number.isFinite(pid) && pids.length > 1) console.log(`several processes drew WebGPU passes (${pids.join(', ')}); reading ${own} (--pid to choose)`)
    return say(tablePerPass(gpuIntervalsCache, { anchor, pid: own }), read, own, anchor, split)
  }
  if (process.platform !== 'darwin') throw new Error('a Metal System Trace needs macOS')
  const seconds = Number(take('seconds', '8')), settle = Number(take('settle', '4'))
  const out = resolve(take('out', join(homedir(), '.cache', 'voxelwright', 'metal-trace')))
  mkdirSync(out, { recursive: true })
  const name = take('name', new Date().toISOString().replace(/[:.]/g, '-'))
  const trace = join(out, `${name}.trace`)
  if (existsSync(trace)) rmSync(trace, { recursive: true })
  const already = gateGpuProcess()
  if (already) throw already instanceof Error ? already : new Error(`a gate's Chrome is already running (GPU process ${already}): one run at a time`)
  // The gate's chase: the switches given here, or the pinned chase of #957.
  const gateArgs = argv.length ? argv : ['--profile', 'desktop', '--prefs', 'med', '--seed', '1', '--query', 'scale=0.5']
  const seconds0 = gateArgs.includes('--seconds') ? [] : ['--seconds', String(Math.ceil(seconds + settle + 6))]
  const gate = spawn(process.execPath, [join(here, 'play-gate.mjs'), ...gateArgs, ...seconds0, `--chrome-arg=${LABELS}`], { cwd: resolve(here, '..'), stdio: ['ignore', 'pipe', 'pipe'] })
  let said = ''
  const opened = new Promise((done, fail) => {
    const read = (chunk) => { said += chunk; process.stdout.write(chunk); if (said.includes('first look at the roads') || said.includes('held off for the whole chase')) done() }
    gate.stdout.on('data', read); gate.stderr.on('data', (c) => { said += c })
    gate.on('exit', (code) => fail(new Error(`the gate ended (exit ${code}) before its window opened:\n${said.slice(-1500)}`)))
  })
  await opened
  await new Promise((r) => setTimeout(r, settle * 1000))
  const pid = gateGpuProcess()
  if (!pid || pid instanceof Error) { gate.kill(); throw pid instanceof Error ? pid : new Error('the gate\'s Chrome has no GPU process to attach to') }
  console.log(`recording ${seconds} s of GPU process ${pid} into ${trace}`)
  const rec = xctrace(['record', '--template', 'Metal System Trace', '--attach', String(pid), '--time-limit', `${seconds}s`, '--no-prompt', '--output', trace])
  if (rec.status !== 0 || !existsSync(trace)) { gate.kill(); throw new Error(`xctrace record failed (exit ${rec.status}): ${(rec.stderr || rec.stdout).trim().slice(-600)}`) }
  const code = await new Promise((r) => gate.on('exit', r))
  console.log(`(gate exit ${code})`)
  gpuIntervalsCache = gpuIntervals(exportIntervals(trace))
  say(tablePerPass(gpuIntervalsCache, { anchor, pid }), trace, pid, anchor, split)
}

// ---- Self-check: the parser on a small saved export (test/fixtures/metal-gpu-intervals.xml) --------------------------

function selfCheck() {
  const xml = readFileSync(join(here, 'fixtures', 'metal-gpu-intervals.xml'), 'utf8')
  const iv = gpuIntervals(xml)
  let failed = 0
  const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++ }
  check(iv.length > 0 && iv.every((i) => i.end >= i.start), `intervals read with their times (${iv.length})`)
  check(iv.some((i) => i.pass === 'overlay-tbdr' && i.channel === 'Vertex') && iv.some((i) => i.pass === 'overlay-tbdr' && i.channel === 'Fragment'), 'a render pass is named by its WebGPU label, with a Vertex and a Fragment interval')
  check(iv.some((i) => i.kind === 'compute' && i.pass.includes(' & ') && !i.pass.includes('Dawn_')), 'compute passes Dawn merged into one encoder keep their labels, joined')
  check(iv.some((i) => i.pass.startsWith('(not a pass')), 'encoders that are not Dawn passes are named by kind')
  check(new Set(iv.map((i) => i.pid)).size >= 1 && iv.every((i) => i.kind === 'other' || Number.isFinite(i.pid)), 'every pass has its process id (from a value written once and referred to after)')
  check(unionNs([{ start: 0, end: 10 }, { start: 5, end: 20 }, { start: 30, end: 40 }]) === 30, 'busy time is the union of overlapping spans')
  const pid = iv.find((i) => i.pass === 'overlay-tbdr').pid
  const t = tablePerPass(iv, { pid })
  const row = t.table.find((r) => r.pass === 'overlay-tbdr')
  check(t.frames >= 1 && row && row.vertexMs > 0 && row.fragmentMs > 0 && t.busyMs.any <= t.frameMs + 0.01, `a table by frame (${t.frames} frames of ${t.frameMs} ms; overlay-tbdr ${row?.vertexMs} + ${row?.fragmentMs} ms)`)
  if (failed) process.exit(1)
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error.message ?? error); process.exit(1) })
}
