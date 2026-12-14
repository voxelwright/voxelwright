// The stream simulator (#704): the world's own streamer (page/world.ts `World`: its boxes, its plan, its asks, its
// pool) carried along a line at a fixed speed with no browser and no GPU, under makers that take a given time to make
// a column and a clock that is the simulation's. It answers what a browser on a shared GPU cannot say twice the same:
// how much the stream is asked for at a speed, how much of what the makers make arrives too late to be used, and how
// far ahead of the eye each box is whole.
//
//   node engine/test/stream-sim.mjs [--speeds 0,20,40,80] [--fps 30] [--seconds 30] [--workers 8] [--make-ms 8,10,12,14]
//                                   [--line stream-bench.json] [--levels 9] [--far-from 4] [--no-lead] [--ask-a-frame]
//       Prints one line a speed. `--track` replays the eye's own way from a bench run's stream.json (its `eye`, metres,
//       hills and all: a box that moves up or down gains a whole layer of sectors); `--line` takes the course's racing
//       line from a bench report (its `line`, x, z cells, at one height); without either the eye goes due north. `--make-ms` is the makers' ms a column, per box from
//       the finest (the last repeats); a bench report's `boxes` gives measured ones. `--no-lead` asks in order of
//       distance from the eye alone (world.ts `leadAsks` off), and `--ask-a-frame` asks the makers once a frame
//       (`askOnAnswer` off): both are how the page runs unless `?nearlead=1` and `?asknow=1` ask otherwise.
//
// What it is not: the makers' answers are made up (a column's sectors near the ground hold `wordsEach` words, the
// rest are air), so the pool's bytes are a model; nothing is drawn, so it says nothing of frame time. The plan, the
// asks, their order, what is dropped when a box moves and what is taken in are the page's own code.
//
// `simulateStream` is what engine/test/stream-at-speed.mjs asserts on. With `phone` (the phone's budgets and compact
// finest box), `surveyed` (the SF boxes of #1654), `frustum` (`tanHalfX`, the view across as a tangent, level along the
// way) and `audit` it also counts what the page's own late audit counts (`lateSectors`): engine/test/stream-late-phone.mjs.
import { parseArgs } from 'node:util'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const READY = 3
const CELLS_PER_M = 10

/**
 * Runs the world's streamer along `line` (x, z cells; a straight line north when not given) at `speed` m/s.
 * Returns the run's totals and, per box, how far ahead of the eye it was whole.
 */
export async function simulateStream({ line = null, track = null, speed = 40, fps = 30, seconds = 30, workers = 8, makeMs = [8], grid = [16, 8, 16], levels = 9, farFrom = 4, wordsEach = 3000, eyeY = 13, startM = 0, lead = true, askOnAnswer = true, corridorM = 8, hintAt, phone = false, surveyed = false, frustum = null, audit = false } = {}) {
  const realNow = performance.now, prevWorker = globalThis.Worker, prevUsage = globalThis.GPUBufferUsage
  let clock = 0
  const pending = []
  let asked = 0, askedThisFrame = 0, answeredWords = 0, makeTotal = 0
  const msFor = (level) => makeMs[Math.min(level, makeMs.length - 1)]
  class SimWorker {
    constructor() { this.onmessage = null; this.onerror = null; this.freeAt = 0 }
    postMessage(msg) {
      if (!msg || typeof msg.id !== 'number' || typeof msg.level !== 'number') return
      asked++; askedThisFrame++
      // A maker makes one column at a time: this one starts when the last is done.
      const ms = msFor(msg.level), start = Math.max(clock, this.freeAt)
      this.freeAt = start + ms
      const size = 64 << msg.level, ny = msg.y1 - msg.y0 + 1
      const sizes = new Uint32Array(ny)
      // Sectors that meet the ground and what stands on it (to 25 m up) hold a tree; the rest are air.
      for (let i = 0; i < ny; i++) { const lo = (msg.y0 + i) * size; if (lo < 256 && lo + size > -64) sizes[i] = wordsEach }
      let total = 0
      for (const n of sizes) total += n
      pending.push({ at: this.freeAt, worker: this, answer: { id: msg.id, level: msg.level, sx: msg.sx, sz: msg.sz, y0: msg.y0, sizes, words: new Uint32Array(total), ms, refused: 0, wasmBytes: 0 } })
      makeTotal += ms; answeredWords += total
    }
    terminate() {}
  }
  let world = null, restoreTier = () => {}
  try {
    globalThis.Worker = SimWorker
    globalThis.GPUBufferUsage = { STORAGE: 1, COPY_DST: 2, COPY_SRC: 4 }
    performance.now = () => clock
    const { World, SIDE } = await import('../page/world.ts')
    // The phone's budgets (bay.ts `DEVICE`, read live by world.ts) and its compact finest box (#1659), as a phone's page sets them.
    const bay = await import('../page/bay.ts')
    // The budget in force before, by identity (tablet, igpu and the rest are not `DEVICE`'s phone or desktop), put back after.
    const tierBefore = Object.keys(bay.BUDGETS).find((k) => bay.BUDGETS[k] === bay.BUDGET)
    if (phone) {
      bay.setBudgetTier('phone')
      if (tierBefore) restoreTier = () => bay.setBudgetTier(tierBefore)
    }
    let poolWords = 0
    const device = {
      createBuffer: (d) => ({ label: d.label, size: d.size, usage: d.usage, destroy() {} }),
      createCommandEncoder: () => ({ copyBufferToBuffer(_src, _srcOff, dst, _dstOff, size) { if (dst?.label === 'trees') poolWords += size / 4 }, finish: () => ({}) }),
      queue: { submit() {}, writeBuffer(buffer, _at, _data, _from, n) { if (buffer.label === 'trees') poolWords += n ?? 0 } },
    }
    world = new World(device, { grid, levels, poolWords: (160 << 20) / 4, workers, surveyedWalls: surveyed, compactL0: phone, merge: () => ({ kind: 'rows', words: new Int32Array(0), minY: 0, maxY: 0 }) })
    world.farFrom = farFrom
    world.farCovered = () => true
    world.leadAsks = lead
    world.askOnAnswer = askOnAnswer
    // The way: x, z cells with the eye's height (a track's own, else `eyeY`), cumulative cells along the ground, and
    // the point, heading and height at a distance. A track's points closer than a metre are left out (a standing eye).
    const way = []
    if (track) { for (const [x, y, z] of track) { const c = [x * CELLS_PER_M, z * CELLS_PER_M, y * CELLS_PER_M], b = way[way.length - 1]; if (!b || Math.hypot(c[0] - b[0], c[1] - b[1]) >= CELLS_PER_M) way.push(c) } }
    else if (line) for (let i = 0; i + 1 < line.length; i += 2) way.push([line[i], line[i + 1], eyeY])
    else way.push([0, 0, eyeY], [0, -1e7, eyeY])
    const n = way.length, cum = new Float64Array(n)
    for (let i = 1; i < n; i++) cum[i] = cum[i - 1] + Math.hypot(way[i][0] - way[i - 1][0], way[i][1] - way[i - 1][1])
    const at = (s) => {
      let i = 0, j = n - 1
      if (s >= cum[n - 1]) i = n - 2
      else if (s > 0) { while (j - i > 1) { const m = (i + j) >> 1; if (cum[m] <= s) i = m; else j = m } }
      const seg = cum[i + 1] - cum[i] || 1, u = Math.max(0, Math.min(1, (s - cum[i]) / seg))
      const dx = way[i + 1][0] - way[i][0], dz = way[i + 1][1] - way[i][1], l = Math.hypot(dx, dz) || 1
      return [way[i][0] + dx * u, way[i][1] + dz * u, dx / l, dz / l, way[i][2] + (way[i + 1][2] - way[i][2]) * u]
    }
    const lengthM = cum[n - 1] / CELLS_PER_M
    /** Hands the world every answer due by `until`, each at its own time (the world may ask its maker again at once), and leaves the clock at `until`. */
    const deliver = (until = clock) => {
      let k = 0
      for (;;) {
        let first = -1
        for (let i = 0; i < pending.length; i++) if (pending[i].at <= until && (first < 0 || pending[i].at < pending[first].at)) first = i
        if (first < 0) break
        const [p] = pending.splice(first, 1)
        clock = Math.max(clock, p.at)
        p.worker.onmessage?.({ data: p.answer })
        k++
      }
      clock = until
      return k
    }
    /** How far ahead of the eye box `level` is whole across the road (the world's own `wholeAhead`, cells), and the box's reach. */
    const ahead = (level, hx, hz) => ({ whole: world.wholeAhead(level, hx, hz, corridorM * CELLS_PER_M), edge: (world.levels[level].grid[0] / 2) * (SIDE << level) })
    /** The eye's frustum along the way (`frustum.tanHalfX`: half the view across, as a tangent), level, as the page sets it each frame. */
    const look = (x, y, z, hx, hz) => { if (frustum) world.setFrustum({ eye: [x, y, z], forward: [hx, 0, hz], right: [-hz, 0, hx], tanHalfX: frustum.tanHalfX }, false) }
    // The world round the start, whole, before the run (as the bench settles before it records).
    const s0 = startM * CELLS_PER_M
    {
      const [x, z, hx, hz, y] = at(s0)
      if (hintAt) world.setStreamHint(hintAt(x, z, hx, hz))
      look(x, y, z, hx, hz)
      for (let guard = 0; guard < 20_000; guard++) {
        deliver(clock)
        world.update([x, y, z])
        if (world.stats.wanted === 0 && world.stats.stale === 0 && pending.length === 0 && guard > 2) break
        deliver(clock + 1000 / fps)
      }
    }
    // No further than the way goes.
    if (speed > 0) seconds = Math.min(seconds, Math.max(1, lengthM - startM) / speed)
    const t0 = clock, frames = Math.round(seconds * fps)
    const settledWords = poolWords, settledAnswered = answeredWords, settledAsked = asked, settledMake = makeTotal
    const near = Math.min(farFrom, levels)
    const aheadM = Array.from({ length: near }, () => []), edgeM = Array.from({ length: near }, () => [])
    const perFrame = { asks: [], takes: [], uploadKB: [], wanted: [], flying: [] }
    let boxMoves = 0
    // The page's own late audit (world.ts `auditFrustumLateness`), armed with no grace once the start is whole.
    const late = []
    let armed = 0
    // The 100 m skirts (#1654): L1 and L2 sectors within 100 m of the eye that are not made, a frame at a time, and the
    // longest any one column stayed so.
    const SKIRT = 1000
    let skirtMissing = 0, skirtFrames = 0, skirtRunMax = 0
    const skirtRun = new Map()
    const skirts = (x, z) => {
      let missing = 0
      const seen = new Set()
      for (let li = 1; li <= 2 && li < world.levels.length; li++) {
        const l = world.levels[li], o = l.origin, g = l.grid, size = SIDE << li
        for (let sz = o[2]; sz < o[2] + g[2]; sz++) for (let sx = o[0]; sx < o[0] + g[0]; sx++) {
          if (Math.hypot((sx + 0.5) * size - x, (sz + 0.5) * size - z) > SKIRT) continue
          let open = 0
          for (let sy = o[1]; sy < o[1] + g[1]; sy++) if (l.state[l.slot(sx, sy, sz)] !== READY) open++
          if (!open) continue
          missing += open
          const key = `${li}:${sx}:${sz}`, run = (skirtRun.get(key) ?? 0) + 1
          seen.add(key); skirtRun.set(key, run); skirtRunMax = Math.max(skirtRunMax, run)
        }
      }
      for (const key of skirtRun.keys()) if (!seen.has(key)) skirtRun.delete(key)
      skirtMissing += missing
      if (missing) skirtFrames++
    }
    if (audit) { const [x, z, , , y] = at(s0); world.resetLateAudit(0); world.auditFrustumLateness([x, y, z]) }
    const lateBefore = world.stats.lateSectorInFrustum
    for (let f = 0; f < frames; f++) {
      const before = poolWords
      const takes = deliver(t0 + (f * 1000) / fps)
      const [x, z, hx, hz, y] = at(s0 + speed * CELLS_PER_M * ((clock - t0) / 1000))
      if (hintAt && f % 4 === 0) world.setStreamHint(hintAt(x, z, hx, hz))
      askedThisFrame = 0
      look(x, y, z, hx, hz)
      world.update([x, y, z])
      boxMoves += world.moved.length
      if (audit) skirts(x, z)
      if (audit && world.l0AuditSettled && clock >= world.teleportGraceUntil) armed++
      if (audit && world.auditFrustumLateness([x, y, z]) > 0) late.push({ t: Math.round(clock - t0), atM: Math.round((s0 / CELLS_PER_M) + speed * ((clock - t0) / 1000)) })
      perFrame.asks.push(askedThisFrame); perFrame.takes.push(takes); perFrame.uploadKB.push(((poolWords - before) * 4) / 1024)
      perFrame.wanted.push(world.stats.wanted); perFrame.flying.push(world.stats.flying)
      for (let l = 0; l < near; l++) { const a = ahead(l, hx, hz); aheadM[l].push(a.whole / CELLS_PER_M); edgeM[l].push(a.edge / CELLS_PER_M) }
    }
    const pct = (v, p) => { const s = [...v].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))] : null }
    const sum = (v) => v.reduce((a, b) => a + b, 0)
    const r1 = (v) => (v === null ? null : Math.round(v * 10) / 10)
    const answered = answeredWords - settledAnswered, uploaded = poolWords - settledWords
    return {
      lateSectors: world.stats.lateSectorInFrustum - lateBefore, late, auditArmed: audit ? Math.round((armed / Math.max(1, frames)) * 100) / 100 : 0,
      skirts: audit ? { missingSectorFrames: skirtMissing, framesWithHoles: skirtFrames, longestColumnFrames: skirtRunMax } : null, grid0: [...world.levels[0].grid],
      stagedHits: world.stagedHits, speed, fps, seconds, workers, makeMs, lead, askOnAnswer,
      asks: asked - settledAsked, asksPerS: r1((asked - settledAsked) / seconds), boxMoves,
      /** The makers' ms asked for a second of the run, as makers kept busy; over `workers` the stream cannot keep up. */
      makersBusy: Math.round(((makeTotal - settledMake) / (seconds * 1000)) * 100) / 100,
      uploadMBPerS: Math.round(((uploaded * 4) / 1048576 / seconds) * 100) / 100,
      uploadKBFrame: { p50: r1(pct(perFrame.uploadKB, 50)), p99: r1(pct(perFrame.uploadKB, 99)), max: r1(pct(perFrame.uploadKB, 100)) },
      takesFrame: { p50: pct(perFrame.takes, 50), p99: pct(perFrame.takes, 99), max: pct(perFrame.takes, 100) },
      /** Words the makers made that were never written to the pool: their sectors had left the box, or were asked again. */
      wastedPct: answered > 0 ? r1((100 * Math.max(0, answered - uploaded)) / answered) : 0,
      backlogMax: Math.max(0, ...perFrame.wanted), stillWanted: perFrame.wanted[perFrame.wanted.length - 1],
      /** Per box from the finest: metres ahead of the eye it was whole (the 5th percentile and the median), where it ends, and the worst as seconds of travel. */
      ahead: aheadM.map((v, l) => ({ level: l, minM: Math.min(...v), p5M: r1(pct(v, 5)), p50M: r1(pct(v, 50)), edgeM: r1(pct(edgeM[l], 50)), p5S: speed > 0 ? Math.round((pct(v, 5) / speed) * 100) / 100 : null })),
    }
  } finally {
    // Makers a world keeps pinged (bay.ts `share`) would hold the process open.
    try { for (const w of world?.workers ?? []) w.worker.terminate?.() } catch { /* a world that never opened */ }
    performance.now = realNow
    restoreTier()
    if (prevWorker === undefined) delete globalThis.Worker; else globalThis.Worker = prevWorker
    if (prevUsage === undefined) delete globalThis.GPUBufferUsage; else globalThis.GPUBufferUsage = prevUsage
  }
}

/** One line a run. */
export const simRow = (r) => `${String(`${r.speed} m/s`).padStart(8)}${String(r.asksPerS).padStart(9)}${String(r.makersBusy).padStart(8)}${String(r.uploadMBPerS).padStart(8)}${String(r.uploadKBFrame.max).padStart(9)}${String(r.wastedPct).padStart(8)}${String(r.backlogMax).padStart(9)}  ${r.ahead.map((a) => `${a.level}: ${a.p5M}/${a.p50M} of ${a.edgeM} m${a.p5S === null ? '' : ` (${a.p5S} s)`}`).join('; ')}`
export const SIM_HEAD = `${'speed'.padStart(8)}${'asks/s'.padStart(9)}${'makers'.padStart(8)}${'MB/s'.padStart(8)}${'KB/frame^'.padStart(9)}${'wasted%'.padStart(8)}${'backlog^'.padStart(9)}  whole ahead of the eye by box: p5/median of the box's reach (p5 as seconds of travel)`

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values: opt } = parseArgs({ options: {
    speeds: { type: 'string', default: '0,20,40,80' }, fps: { type: 'string', default: '30' }, seconds: { type: 'string', default: '30' }, workers: { type: 'string', default: '8' },
    'make-ms': { type: 'string', default: '8' }, line: { type: 'string' }, track: { type: 'string' }, levels: { type: 'string', default: '9' }, 'far-from': { type: 'string', default: '4' }, 'words-each': { type: 'string', default: '3000' }, 'no-lead': { type: 'boolean' }, 'ask-a-frame': { type: 'boolean' },
  } })
  const line = opt.line ? JSON.parse(readFileSync(opt.line, 'utf8')).line : null
  const track = opt.track ? JSON.parse(readFileSync(opt.track, 'utf8')).eye : null
  console.log(SIM_HEAD)
  for (const speed of opt.speeds.split(',').map(Number)) {
    const r = await simulateStream({ line, track, speed, fps: Number(opt.fps), seconds: Number(opt.seconds), workers: Number(opt.workers), makeMs: opt['make-ms'].split(',').map(Number), levels: Number(opt.levels), farFrom: Number(opt['far-from']), wordsEach: Number(opt['words-each']), lead: !opt['no-lead'], askOnAnswer: !opt['ask-a-frame'] })
    console.log(simRow(r))
  }
  process.exit(0)
}
