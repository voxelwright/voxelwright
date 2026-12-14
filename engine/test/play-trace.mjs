// What ran in the frames that were late (#942). test/play-gate.mjs says that play was not smooth; this says why, from
// the same run: Chrome's own samples of the page's thread, laid over every frame the gate kept, so each late frame has
// the functions that held it, by name and line.
//
//   node test/play-gate.mjs ... --trace [folder]     the gate, with the attribution printed and `play.cpuprofile` kept
//   node test/play-trace.mjs                         this file's own check (a made profile, laid over made frames)
//
// The two clocks (the profiler's ticks and the page's `performance.now()`) are laid together by a mark: a function of
// a known name spins for a known stretch of the page's clock before and after the window, and its samples say where
// that stretch is on the profiler's. The two marks must agree, or the attribution is not printed.
import { fileURLToPath } from 'node:url'

/** The page's part: the mark, a busy stretch whose start and end on the page's clock are returned. */
export const MARK_NAME = '__playTraceMark'
export const markScript = `globalThis.${MARK_NAME} = function ${MARK_NAME}(ms) { const t0 = performance.now(); let t = t0, n = 0; while (t - t0 < ms) { n += Math.sqrt(n + t); t = performance.now() } return [t0, t] }`

const SAMPLE_US = 200
const MARK_MS = 24

/** Starts Chrome's profiler on the page; `mark()` lays the clocks together, `stop()` returns the profile and the marks. */
export async function startTrace(context, page) {
  const client = await context.newCDPSession(page)
  await client.send('Profiler.enable')
  await client.send('Profiler.setSamplingInterval', { interval: SAMPLE_US })
  await client.send('Profiler.start')
  const marks = []
  const mark = async () => { marks.push(await page.evaluate(([name, ms]) => globalThis[name](ms), [MARK_NAME, MARK_MS])) }
  await mark()
  return {
    mark,
    async stop() {
      await mark()
      const { profile } = await client.send('Profiler.stop')
      await client.detach().catch(() => {})
      return { profile, marks }
    },
  }
}

const where = (cf) => {
  if (!cf.url) return ''
  let path = cf.url
  try { path = new URL(cf.url).pathname.replace(/^\/+/, '') } catch { /* said as it is */ }
  return `${path}:${cf.lineNumber + 1}`
}
const nameOf = (cf) => cf.functionName || '(anonymous)'
const kindOf = (cf) => (cf.functionName === '(idle)' ? 'idle' : cf.functionName === '(garbage collector)' ? 'gc' : cf.functionName === '(program)' ? 'browser' : 'script')

/**
 * Lays a profile over the frames of a run.
 *   profile   Chrome's (`Profiler.stop`): nodes, samples, timeDeltas, startTime, in microseconds
 *   marks     `[[t0, t1], ...]`: each mark's stretch on the page's clock (ms)
 *   ticks     the page's clock at each frame's start, in order (ms)
 *   budgetMs  a frame's time at the rate the page aims at; a frame over `slowAt` of them is late
 * Returns `{ ok, why, syncMs, frames, late, all, lateFrames: [...] }`: `all` and `late` are `{ ms, script, idle, gc,
 * browser, self: [...], within: [...] }` (where the time went, by function: its own, and with what it called).
 */
export function attribute({ profile, marks, ticks, budgetMs, slowAt = 1.5, worst = 6 }) {
  const nodes = new Map(profile.nodes.map((n) => [n.id, n])), parent = new Map()
  for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id)
  // Every sample's time on the profiler's clock (ms) and how long it stands for (to the next sample).
  const at = new Float64Array(profile.samples.length)
  let t = profile.startTime
  for (let i = 0; i < at.length; i++) { t += profile.timeDeltas[i] ?? 0; at[i] = t / 1000 }
  const span = (i) => (i + 1 < at.length ? at[i + 1] - at[i] : SAMPLE_US / 1000)

  // The marks' samples, in runs: the k-th run is the k-th mark.
  const runs = []
  let run = null
  for (let i = 0; i < at.length; i++) {
    const isMark = nodes.get(profile.samples[i])?.callFrame.functionName === MARK_NAME
    if (!isMark) continue
    // A descheduled profiler can miss the middle of a mark. Bound the whole run
    // by the actual page interval, with the same clock tolerance as below.
    const mark = marks[runs.length - 1]
    if (run && mark && at[i] - run.first <= mark[1] - mark[0] + 0.5) run.last = at[i]
    else runs.push((run = { first: at[i], last: at[i] }))
  }
  if (runs.length !== marks.length || !runs.length) return { ok: false, why: `the profile holds ${runs.length} marks, the page made ${marks.length}: the clocks cannot be laid together` }
  // A mark's first sample comes after its start and its last before its end, so each mark brackets the offset (the
  // profiler's clock less the page's) from both sides; the marks together must leave it a place to be. (A profiler
  // just started samples sparsely: the first mark's first sample was 6.6 ms late in a real run, its last on time.)
  const lo = Math.max(...runs.map((r, k) => r.last - marks[k][1])), hi = Math.min(...runs.map((r, k) => r.first - marks[k][0]))
  const syncMs = Math.abs(hi - lo)
  if (hi < lo - 0.5 || syncMs > 2) return { ok: false, why: `the marks place the page's clock ${hi < lo ? 'nowhere' : `only to within ${syncMs.toFixed(1)} ms`} (${(hi - lo).toFixed(1)} ms between their bounds): the attribution would be a guess` }
  const offset = (lo + hi) / 2

  const make = () => ({ ms: 0, script: 0, idle: 0, gc: 0, browser: 0, self: new Map(), within: new Map() })
  const all = make(), late = make()
  const perFrame = ticks.length > 1 ? Array.from({ length: ticks.length - 1 }, () => null) : []
  const add = (into, id, dt) => {
    const cf = nodes.get(id).callFrame, kind = kindOf(cf)
    into.ms += dt; into[kind] += dt
    if (kind === 'idle') return
    const key = (c) => `${nameOf(c)}\u0000${where(c)}`
    into.self.set(key(cf), (into.self.get(key(cf)) ?? 0) + dt)
    const seen = new Set()
    for (let n = id; n !== undefined; n = parent.get(n)) {
      const c = nodes.get(n).callFrame
      if (c.functionName === '(root)') break
      const k = key(c)
      if (!seen.has(k)) { seen.add(k); into.within.set(k, (into.within.get(k) ?? 0) + dt) }
    }
  }
  // Each sample falls in the frame whose start is the last at or before it.
  let f = 0
  for (let i = 0; i < at.length; i++) {
    const page = at[i] - offset
    if (page < ticks[0] || page >= ticks[ticks.length - 1]) continue
    while (f + 2 < ticks.length && ticks[f + 1] <= page) f++
    const id = profile.samples[i]
    if (nodes.get(id).callFrame.functionName === MARK_NAME) continue
    const dt = span(i)
    add(all, id, dt)
    const gap = ticks[f + 1] - ticks[f]
    if (gap > budgetMs * slowAt) {
      add(late, id, dt)
      add((perFrame[f] ??= make()), id, dt)
    }
  }
  const top = (map, n) => [...map].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, ms]) => { const [name, at] = k.split('\u0000'); return { name, at, ms } })
  const shape = (b, n = 14) => ({ ms: b.ms, script: b.script, idle: b.idle, gc: b.gc, browser: b.browser, self: top(b.self, n), within: top(b.within, n) })
  const lateFrames = perFrame.map((b, i) => (b ? { frame: i, atMs: ticks[i] - ticks[0], gapMs: ticks[i + 1] - ticks[i], ...shape(b, 5) } : null)).filter(Boolean)
  return {
    ok: true, syncMs, frames: ticks.length - 1, late: shape(late), all: shape(all),
    lateCount: lateFrames.length,
    lateFrames: lateFrames.sort((a, b) => b.gapMs - a.gapMs).slice(0, worst),
  }
}

const r1 = (n) => Math.round(n * 10) / 10
const share = (part, whole) => (whole > 0 ? `${Math.round((part / whole) * 100)}%` : '-')

/** The attribution in words, for a console. */
export function sayTrace(a, { budgetMs, slowAt = 1.5 } = {}) {
  if (!a.ok) return `trace: nothing attributed\n  ${a.why}`
  const lines = []
  const row = (x) => `    ${String(r1(x.ms)).padStart(8)} ms  ${x.name}${x.at ? `  ${x.at}` : ''}`
  lines.push(`trace: ${a.frames} frames, ${a.lateCount} late (over ${r1(budgetMs * slowAt)} ms); the clocks agree to ${r1(a.syncMs)} ms`)
  lines.push(`  every frame: script ${r1(a.all.script / a.frames)} ms a frame, collector ${r1(a.all.gc / a.frames)} ms, browser ${r1(a.all.browser / a.frames)} ms`)
  if (!a.lateCount) return lines.join('\n')
  const l = a.late
  lines.push(`  the late frames (${r1(l.ms)} ms in all): script ${share(l.script, l.ms)}, waiting ${share(l.idle, l.ms)} (the GPU, the screen or another process), collector ${share(l.gc, l.ms)}, browser ${share(l.browser, l.ms)}`)
  lines.push('  in the late frames, with what each called (a row holds the rows it calls: these overlap and do not add up):')
  for (const x of l.within) lines.push(row(x))
  lines.push('  in the late frames, each function alone:')
  for (const x of l.self) lines.push(row(x))
  lines.push('  the worst frames:')
  for (const fr of a.lateFrames) {
    lines.push(`    at ${r1(fr.atMs / 1000)} s, ${r1(fr.gapMs)} ms: script ${r1(fr.script)}, waiting ${r1(fr.idle)}, collector ${r1(fr.gc)}, browser ${r1(fr.browser)} · ${fr.self.slice(0, 4).map((x) => `${x.name} ${r1(x.ms)}`).join(', ')}`)
  }
  return lines.join('\n')
}

// ── This file's own check: a made profile over made frames ──
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const failures = []
  const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
  // Frames at 60 a second for a second, one of them 120 ms; the profiler's clock runs 5000 ms ahead of the page's.
  const OFF = 5000, budgetMs = 1000 / 60
  const ticks = [100]
  for (let i = 0; i < 60; i++) ticks.push(ticks.at(-1) + (i === 30 ? 120 : budgetMs))
  const cf = (functionName, url = '', lineNumber = 0) => ({ functionName, url, lineNumber, columnNumber: 0, scriptId: '0' })
  const nodes = [
    { id: 1, callFrame: cf('(root)'), children: [2, 3, 4, 7] },
    { id: 2, callFrame: cf('(idle)') },
    { id: 3, callFrame: cf(MARK_NAME) },
    { id: 4, callFrame: cf('frame', 'http://127.0.0.1/games/voxels-world/places/sf/main/frame-loop.ts', 699), children: [5, 6] },
    { id: 5, callFrame: cf('march', 'http://127.0.0.1/engine/page/march.ts', 9) },
    { id: 6, callFrame: cf('compile', 'http://127.0.0.1/engine/page/glow.ts', 41) },
    { id: 7, callFrame: cf('(garbage collector)') },
  ]
  // One sample every 0.2 ms: the mark for 24 ms from 50 and from 1500 (page's clock), `march` 2 ms at each frame's
  // start, and in the long frame `compile` for 90 ms then the collector for 10.
  const samples = [], timeDeltas = []
  const longAt = ticks[30]
  const end = 1600
  for (let p = 0; p < end; p += 0.2) {
    let id = 2
    if ((p >= 50 && p < 74) || (p >= 1500 && p < 1524)) id = 3
    else if (p >= longAt + 2 && p < longAt + 92) id = 6
    else if (p >= longAt + 92 && p < longAt + 102) id = 7
    else { for (let k = 0; k < ticks.length - 1; k++) if (p >= ticks[k] && p < ticks[k] + 2) { id = 5; break } }
    samples.push(id); timeDeltas.push(200)
  }
  const profile = { nodes, samples, timeDeltas, startTime: OFF * 1000 - 200, endTime: (OFF + end) * 1000 }
  const marks = [[50, 74], [1500, 1524]]
  const a = attribute({ profile, marks, ticks, budgetMs })
  check(a.ok && a.syncMs < 0.5, `the two marks lay the clocks together (${a.ok ? r1(a.syncMs) : a.why})`)
  check(a.frames === 60 && a.lateCount === 1, `one of 60 frames is late (${a.lateCount})`)
  const lateTop = a.late?.self[0]
  check(lateTop?.name === 'compile' && Math.abs(lateTop.ms - 90) < 1 && lateTop.at === 'engine/page/glow.ts:42', `its time is \`compile\`'s, 90 ms, at its line (${JSON.stringify(lateTop)})`)
  check(Math.abs((a.late?.gc ?? 0) - 10) < 1, `and the collector's 10 ms (${r1(a.late?.gc ?? 0)})`)
  check(a.late?.within.some((x) => x.name === 'frame' && Math.abs(x.ms - 92) < 1), '`frame` is charged with what it called (92 ms)')
  check(Math.abs((a.late?.idle ?? 0) - 18) < 1, `the rest of the late frame was waiting (${r1(a.late?.idle ?? 0)} ms)`)
  check(Math.abs(a.all.script / a.frames - (2 * 60 + 90) / 60) < 0.1, `every frame's script is said (${r1(a.all.script / a.frames)} ms a frame)`)
  check(!a.all.self.some((x) => x.name === MARK_NAME), 'the mark is never counted as the page\'s work')
  check(/compile/.test(sayTrace(a, { budgetMs })), 'and it is said in words')
  // Marks that disagree are not laid: nothing is attributed.
  const skew = attribute({ profile, marks: [[50, 74], [1490, 1514]], ticks, budgetMs })
  check(!skew.ok && /nowhere/.test(skew.why), 'marks that disagree by 10 ms attribute nothing')
  // A first mark sampled late at its start (a profiler just started) is still laid by its end and the other mark.
  const sparse = { ...profile, samples: samples.map((id, i) => (i * 0.2 >= 50 && i * 0.2 < 57 ? 2 : id)) }
  const lateStart = attribute({ profile: sparse, marks, ticks, budgetMs })
  check(lateStart.ok && lateStart.syncMs < 0.5 && lateStart.late.self[0]?.name === 'compile', `a mark whose first 7 ms went unsampled is laid by its end (${lateStart.ok ? r1(lateStart.syncMs) : lateStart.why})`)
  const split = { ...profile, samples: samples.map((id, i) => (i * 0.2 >= 54 && i * 0.2 < 70 ? 2 : id)) }
  const interrupted = attribute({ profile: split, marks, ticks, budgetMs })
  check(interrupted.ok && interrupted.syncMs < 0.5, 'a 16 ms hole in a 24 ms mark leaves one mark')
  check(!attribute({ profile, marks: [[50, 74]], ticks, budgetMs }).ok, 'a missing mark attributes nothing')
  if (failures.length) { console.error(`\nFAILED\n  ${failures.join('\n  ')}`); process.exit(1) }
  console.log('\nplay-trace: ok')
}
