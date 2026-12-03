// Effects run on the world's clock (#414 area 1):
//   1. Billows & rewind clock keep advancing when nothing loose moves (engine.pieces() === 0),
//      and unrefreshed flame sites expire instead of hanging forever.
//   2. Rewind eases across quiet stretches (~0.2 s) instead of teleporting in one frame, and
//      puffs rewind consistently with billows via setClock.
//   3. Letting go after rewind drops blasts, flame sites, and puffs born after the rewind point
//      so they never replay later.
//   4. Fire/spray/gather/car-smoke spawners scale with worldRate and skip spawning at dt === 0.
//   5. Screen rain advances on accumulated world time (dt * worldRate), not wall-clock seconds.
//   6. Shot streak detection compares speed in cells/s (~150) using the tick's world dt.
//
//   node engine/test/effects-clock.mjs
import { performance } from 'node:perf_hooks'
import { start, still } from './kit.mjs'

const tStart = performance.now()

// ── Minimal WebGPU stubs for pure-Node checks (same pattern as test/cleave-clock.mjs) ──
const stub = () => new Proxy(function () {}, { get: (_, k) => (k === 'then' ? undefined : stub()), apply: () => stub() })
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
globalThis.GPUBufferUsage ??= new Proxy({}, { get: () => 1 })
globalThis.GPUTextureUsage ??= new Proxy({}, { get: () => 1 })
const stubDevice = new Proxy({}, {
  get: (_, k) => k === 'createRenderPipelineAsync' ? async () => stub()
    : k === 'createShaderModule' ? () => ({ getCompilationInfo: async () => ({ messages: [] }) })
    : stub(),
})
const stubGpu = { device: stubDevice, sceneFormat: 'rgba16float' }
const stubView = { eye: [0, 20, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }
const stubTarget = { color: stub(), depth: stub(), size: [1280, 720] }

const { createRewind } = await import('../page/rewind.ts')
const { puffs } = await import('../page/puffs.ts')
const { shots } = await import('../page/shots.ts')

const { city, check, finish } = await start()

try {
  // ════════════════════════════════════════════════════════════════════════
  // Part A: Pure-Node checks on rewind.ts, puffs.ts, billows.ts, shots.ts
  // ════════════════════════════════════════════════════════════════════════

  // ── A1 (Item 2a): Rewind quiet-stretch skip eases over ~0.2 s and writes 0 bytes while quiet ──
  {
    const r = await createRewind(stubGpu, 'rgba16float')
    const piece = { id: 1, pos: [0, 10, 0], rot: [0, 0, 0, 1] }
    for (let i = 0; i < 30; i++) {
      piece.pos[0] += 1
      r.record(1 / 30, [piece], 1)
    }
    const entriesBefore = r.stats.entries
    const bytesBefore = r.stats.bytes
    const activeEndClock = r.clock

    // Quiet stretch: 5 seconds with no moving pieces and no new edits.
    for (let i = 0; i < 150; i++) r.record(1 / 30, [], 1)
    check(
      r.clock > activeEndClock + 4.9 && r.stats.entries === entriesBefore && r.stats.bytes === bytesBefore,
      `rewind quiet stretch advances clock (${activeEndClock.toFixed(2)} -> ${r.clock.toFixed(2)} s) with 0 extra entries/bytes (${r.stats.entries}/${entriesBefore}, ${r.stats.bytes}/${bytesBefore})`,
    )

    // Freeze and hold until rewinding begins, measuring every single-frame jump including the first rewinding frame.
    r.step(1 / 60, true, stubView)
    let prevClock = r.clock
    let maxJump = 0
    let rewindFrames = 0
    let framesToActive = 0
    for (let i = 0; i < 80; i++) {
      r.step(1 / 60, true, stubView)
      if (r.state === 'rewinding') {
        rewindFrames++
        const jump = prevClock - r.clock
        if (jump > maxJump) maxJump = jump
        if (!framesToActive && r.clock <= activeEndClock + 0.13) framesToActive = rewindFrames
      }
      prevClock = r.clock
      if (rewindFrames >= 40) break
    }
    check(rewindFrames >= 40, `rewind entered rewinding state (${rewindFrames} frames)`)
    check(
      maxJump < 0.75 && framesToActive >= 4 && framesToActive <= 20,
      `rewind quiet-stretch skip eases smoothly (max 1-frame jump ${maxJump.toFixed(3)} s, reached active in ${framesToActive} frames)`,
    )
    check(
      r.stats.entries < entriesBefore,
      `rewind continues undoing entries after crossing quiet stretch (${r.stats.entries} < ${entriesBefore})`,
    )
  }

  // ── A2 (Item 2b): Puffs rewind consistently with billows via setClock ──
  {
    const smoke = await puffs(stubDevice, 'rgba16float')
    smoke.setClock(1.0)
    smoke.glint([0, 20, 0], 4) // life = 0.22 s
    smoke.setClock(1.1)
    const liveMid = smoke.live
    smoke.setClock(1.5)
    const liveExpired = smoke.live
    smoke.setClock(1.1)
    const liveRewound = smoke.live
    smoke.setClock(0.8)
    const liveBeforeBirth = smoke.live
    check(
      liveMid === 1 && liveExpired === 0 && liveRewound === 1 && liveBeforeBirth === 0,
      `puffs follow setClock consistently with billows (mid=${liveMid}, expired=${liveExpired}, rewound=${liveRewound}, beforeBirth=${liveBeforeBirth})`,
    )
  }

  // ── A3 (Item 3): pruneAfter drops future blasts, flame sites, and puffs on let-go ──
  {
    const smoke = await puffs(stubDevice, 'rgba16float')
    smoke.setClock(1.0)
    smoke.blast([0, 20, -40], 10) // blast A at t=1.0
    smoke.setClock(3.0)
    smoke.blast([50, 20, -40], 10) // blast B at t=3.0
    smoke.flame([10, 5, -40], 0.1) // flame site at t=3.0
    smoke.setClock(2.0)

    const hasPrune = typeof smoke.pruneAfter === 'function'
    if (hasPrune) smoke.pruneAfter(2.0)
    smoke.setClock(3.05)
    smoke.billows.draw(stub(), stubTarget, stubView)
    const blastsAfter = smoke.billows.stats.activeBlasts
    const sitesAfter = smoke.billows.stats.flameSites

    const smoke2 = await puffs(stubDevice, 'rgba16float')
    smoke2.setClock(3.0)
    smoke2.glint([5, 5, -40], 4)
    smoke2.setClock(2.0)
    if (typeof smoke2.pruneAfter === 'function') smoke2.pruneAfter(2.0)
    smoke2.setClock(3.05)
    const glintReplayed = smoke2.live

    check(
      hasPrune && blastsAfter === 1 && sitesAfter === 0 && glintReplayed === 0,
      `pruneAfter drops future effects on let-go (fn=${hasPrune}, activeBlasts=${blastsAfter}, flameSites=${sitesAfter}, futureGlint=${glintReplayed})`,
    )
  }

  // ── A4 (Item 4 unit): puffs spawners skip at dt <= 0 and respect world rate ──
  {
    const smoke = await puffs(stubDevice, 'rgba16float')
    smoke.setClock(1.0)
    for (let i = 0; i < 100; i++) {
      smoke.flame([0, 10, 0], 0)
      smoke.spray([0, 10, 0], 0)
    }
    smoke.ball([0, 10, 0], 4, 0)
    smoke.step(0)
    const zeroDtLive = smoke.live
    const zeroDtSites = smoke.billows.stats.flameSites
    check(
      zeroDtLive === 0 && zeroDtSites === 0,
      `flame/spray/ball skip spawning at dt=0 (live=${zeroDtLive}, flameSites=${zeroDtSites})`,
    )

    const hasSetRate = typeof smoke.setRate === 'function'
    if (hasSetRate) smoke.setRate(0)
    for (let i = 0; i < 60; i++) smoke.engine([0, 10, 0], 0.8, 1 / 60)
    smoke.tireSmoke([0, 10, 0], [10, 0, 0], 1)
    smoke.exhaust([0, 10, 0], [0, 0, 1])
    smoke.step(0)
    const zeroRateLive = smoke.live
    check(
      hasSetRate && zeroRateLive === 0,
      `engine/tireSmoke/exhaust skip spawning at worldRate=0 (fn=${hasSetRate}, live=${zeroRateLive})`,
    )

    if (hasSetRate) smoke.setRate(1)
    for (let i = 0; i < 5; i++) smoke.engine([0, 10, 0], 0.8, 0.05)
    smoke.step(0.01)
    check(smoke.live > 0, `engine spawns smoke again once worldRate=1 (live=${smoke.live})`)
  }

  // ── A5 (Item 6): shots.ts uses speed (cells/s) with tick world dt ──
  {
    const fakeSmoke = { glint() {} }
    const fakeDebris = { burst() {} }
    const mkTold = (id, x) => ({
      live: [], broke: [], gone: [],
      moves: [{ id, pos: [x, 10, 0], rot: [0, 0, 0, 1] }],
    })

    // 120 Hz: 216 cells/s moves 1.8 cells/step (< old FAST=2.5), must count as a shot.
    const s120 = shots(fakeSmoke, fakeDebris)
    s120.heard(mkTold(1, 0), 1 / 120)
    s120.heard(mkTold(1, 1.8), 1 / 120)

    // 30 Hz: 90 cells/s moves 3.0 cells/step (> old FAST=2.5), must NOT count as a shot.
    const s30 = shots(fakeSmoke, fakeDebris)
    s30.heard(mkTold(2, 0), 1 / 30)
    s30.heard(mkTold(2, 3.0), 1 / 30)

    // Zero dt: must not divide by zero or false-trigger.
    const sZero = shots(fakeSmoke, fakeDebris)
    sZero.heard(mkTold(3, 0), 0)
    sZero.heard(mkTold(3, 5.0), 0)

    check(
      s120.seen === 1 && s30.seen === 0 && sZero.seen === 0,
      `shots compares cells/s with world dt (120Hz fast seen=${s120.seen}, 30Hz slow seen=${s30.seen}, dt=0 seen=${sZero.seen})`,
    )
  }

  // ════════════════════════════════════════════════════════════════════════
  // Part B: Real-page checks on main.ts call sites (headless Chrome)
  // ════════════════════════════════════════════════════════════════════════
  const p = await city('scale=0.5&people=0&cars=0&grass=0&avbd=0&sound=0')
  await p.evaluate(() => globalThis.engine.spells)
  await still(p)

  // ── B1 (Item 1): Billows & rewind clock advance when nothing loose moves (pieces() === 0) ──
  const b1 = await p.evaluate(async () => {
    const e = globalThis.engine
    const piecesAtStart = e.pieces()
    const droppingAtStart = e.dropping
    // Spawn a billow blast and a close flame site while nothing moves.
    const at = [e.pose.x * 10, e.pose.y * 10 - 10, e.pose.z * 10 - 60]
    e.smoke.blast(at, 12)
    e.billows.addFlame(at)
    await new Promise((r) => requestAnimationFrame(r))
    const t0 = e.billows.clock
    const r0 = e.rewind.clock
    const sites0 = e.billows.stats.flameSites

    // Wait >= 1.5 s of wall time and >= 12 rendered frames.
    const wall0 = performance.now()
    let frames = 0
    await new Promise((resolve) => {
      const tick = () => {
        frames++
        if (frames >= 12 && performance.now() - wall0 >= 1500) resolve()
        else requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
    })
    const wallDt = (performance.now() - wall0) / 1000
    return {
      piecesAtStart,
      droppingAtStart,
      piecesAtEnd: e.pieces(),
      t0,
      t1: e.billows.clock,
      r0,
      r1: e.rewind.clock,
      sites0,
      sites1: e.billows.stats.flameSites,
      wallDt,
      frames,
    }
  })
  check(
    b1.piecesAtStart === 0 && b1.droppingAtStart === 0 && (b1.t1 - b1.t0) > 0.6 && (b1.r1 - b1.r0) > 0.6 && b1.sites1 === 0,
    `real page: billows & rewind clocks advance while nothing moves (pieces=${b1.piecesAtStart}, billows Δ=${(b1.t1 - b1.t0).toFixed(2)}s, rewind Δ=${(b1.r1 - b1.r0).toFixed(2)}s over ${b1.wallDt.toFixed(2)}s/${b1.frames}f, flameSites ${b1.sites0}->${b1.sites1})`,
  )

  // ── B2 (Items 2 & 3 on real page): Rewind eases quiet stretch and let-go drops future blast ──
  const b2 = await p.evaluate(async () => {
    const e = globalThis.engine
    // Aim down at the flat street and make a tiny blast (radius 4) so rewind logs an edit entry and pieces settle quickly.
    e.pose.pitch = -0.75
    await new Promise((r) => requestAnimationFrame(r))
    await e.blast(4, false)
    const settleDeadline = performance.now() + 8000
    while (performance.now() < settleDeadline && (e.settling || e.dropping > 0 || e.pieces() > 0)) {
      await new Promise((r) => setTimeout(r, 60))
    }
    const quietStart = e.billows.clock
    // Let >= 1.8 s of world time elapse quietly past the last entry.
    const deadline = performance.now() + 10_000
    while (performance.now() < deadline && e.billows.clock < quietStart + 1.8) {
      await new Promise((r) => requestAnimationFrame(r))
    }
    e.billows.clear()
    const at = [e.pose.x * 10, e.pose.y * 10 - 10, e.pose.z * 10 - 60]
    const futureBorn = e.billows.clock
    e.smoke.blast(at, 12)
    await new Promise((r) => requestAnimationFrame(r))
    return {
      quietGap: e.billows.clock - quietStart,
      futureBorn,
      entries: e.rewind.stats.entries,
      pieces: e.pieces(),
    }
  })
  // Watch per-frame clock jumps while holding KeyT to rewind past the quiet stretch.
  await p.evaluate(() => {
    const e = globalThis.engine
    globalThis.__rwTrace = { prev: e.billows.clock, maxJump: 0, sawRewind: false, minClock: e.billows.clock }
    globalThis.__rwUnwatch = e.watch(() => {
      const tr = globalThis.__rwTrace
      const c = e.billows.clock
      if (e.rewind?.state === 'rewinding') {
        tr.sawRewind = true
        const jump = tr.prev - c
        if (jump > tr.maxJump) tr.maxJump = jump
        if (c < tr.minClock) tr.minClock = c
      }
      tr.prev = c
    })
  })
  await p.keyboard.down('KeyT')
  await p.waitForFunction(
    (target) => globalThis.engine.rewind?.state === 'rewinding' && globalThis.engine.rewind.clock < target,
    b2.futureBorn - 0.5,
    { timeout: 6000 },
  ).catch(() => {})
  await p.keyboard.up('KeyT')
  await p.waitForTimeout(100)
  // Tap KeyT to let go from the rewound point: held for a few frames, as a hand does (a press and release inside one
  // frame is never seen by the rewind's per-frame key read).
  await p.keyboard.down('KeyT')
  await p.waitForTimeout(150)
  await p.keyboard.up('KeyT')
  const letGoLive = await p.waitForFunction(() => globalThis.engine.rewind?.state === 'live', null, { timeout: 3000 }).then(() => true, () => false)
  check(letGoLive, 'real page: a tap of T lets time go again after winding back')

  const b2Res = await p.evaluate(async (futureBorn) => {
    globalThis.__rwUnwatch?.()
    const tr = globalThis.__rwTrace
    const e = globalThis.engine
    const letGoClock = e.billows.clock
    // Wait until clock passes futureBorn + 0.25 s (or up to 10 s on a busy iGPU) and inspect activeBlasts.
    const deadline = performance.now() + 10_000
    while (performance.now() < deadline && e.billows.clock < futureBorn + 0.25) {
      await new Promise((r) => requestAnimationFrame(r))
    }
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    return {
      sawRewind: tr.sawRewind,
      maxJump: tr.maxJump,
      minClock: tr.minClock,
      letGoClock,
      endClock: e.billows.clock,
      activeBlasts: e.billows.stats.activeBlasts,
    }
  }, b2.futureBorn)
  check(
    b2.quietGap >= 1.2 && b2Res.sawRewind && b2Res.maxJump < b2.quietGap * 0.65,
    `real page: rewind eases across quiet stretch (quietGap=${b2.quietGap.toFixed(2)}s, sawRewind=${b2Res.sawRewind}, max 1-frame jump=${b2Res.maxJump.toFixed(3)}s, minClock=${b2Res.minClock.toFixed(2)}s)`,
  )
  check(
    b2Res.sawRewind && b2Res.endClock >= b2.futureBorn + 0.1 && b2Res.activeBlasts === 0,
    `real page: let-go drops future blast so it never replays (letGo=${b2Res.letGoClock.toFixed(2)}s, end=${b2Res.endClock.toFixed(2)}s, futureBorn=${b2.futureBorn.toFixed(2)}s, activeBlasts=${b2Res.activeBlasts})`,
  )

  // ── B3 (Item 4 on real page): fallOn flame spawning & gathering.step respect worldRate=0 ──
  const b3 = await p.evaluate(async () => {
    const e = globalThis.engine
    e.pose.pitch = -0.65
    await new Promise((r) => requestAnimationFrame(r))
    await e.ignite(6)
    const burnDeadline = performance.now() + 5000
    while (performance.now() < burnDeadline && e.burning === 0) {
      await new Promise((r) => setTimeout(r, 50))
    }
    const burning = e.burning

    const gatherDts = []
    const origGather = e.gathering.step.bind(e.gathering)
    e.gathering.step = (dt) => { gatherDts.push(dt); return origGather(dt) }

    e.tempo.rate = 0
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    const live0 = e.smoke.live
    const clock0 = e.billows.clock
    gatherDts.length = 0

    const wall0 = performance.now()
    let frames = 0
    await new Promise((resolve) => {
      const tick = () => {
        frames++
        if (frames >= 12 && performance.now() - wall0 >= 700) resolve()
        else requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
    })
    const live1 = e.smoke.live
    const clock1 = e.billows.clock
    const maxGatherDt = gatherDts.length ? Math.max(...gatherDts) : -1
    const gatherCalls = gatherDts.length

    e.gathering.step = origGather
    e.tempo.rate = 1
    return { burning, live0, live1, clock0, clock1, maxGatherDt, gatherCalls, frames }
  })
  check(
    b3.burning > 0 && b3.live1 === b3.live0 && b3.clock1 === b3.clock0,
    `real page: frozen world (tempo.rate=0) spawns no flame puffs (burning=${b3.burning}, live ${b3.live0}->${b3.live1}, clock ${b3.clock0.toFixed(2)}->${b3.clock1.toFixed(2)}, ${b3.frames}f)`,
  )
  check(
    b3.gatherCalls >= 10 && b3.maxGatherDt === 0,
    `real page: gathering.step receives dt * worldRate (calls=${b3.gatherCalls}, maxDt=${b3.maxGatherDt})`,
  )

  // ── B4 (Item 5 on real page): screen rain runs on accumulated world time, not wall clock ──
  const b4 = await p.evaluate(async () => {
    const e = globalThis.engine
    const q = e.gpu.device.queue
    const origWrite = q.writeBuffer.bind(q)
    const rainTimes = []
    q.writeBuffer = (buf, offset, data, ...rest) => {
      if (buf && buf.size === 16 && offset === 0 && data && data.byteLength === 16) {
        const f = data instanceof Float32Array ? data : new Float32Array(data.buffer ?? data, data.byteOffset ?? 0, 4)
        if (f[0] > 100 && f[1] > 100 && f[3] > 0 && f[3] <= 0.5) rainTimes.push(f[2])
      }
      return origWrite(buf, offset, data, ...rest)
    }

    const waitFrames = (minMs, minFrames) => new Promise((resolve) => {
      const t0 = performance.now()
      let n = 0
      const tick = () => {
        n++
        if (n >= minFrames && performance.now() - t0 >= minMs) resolve((performance.now() - t0) / 1000)
        else requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
    })

    e.rain = 1
    e.tempo.rate = 1
    await waitFrames(100, 3)
    rainTimes.length = 0
    const wall1 = await waitFrames(900, 14)
    const liveSpan = rainTimes.length >= 2 ? rainTimes[rainTimes.length - 1] - rainTimes[0] : -1
    const liveCount = rainTimes.length

    e.tempo.rate = 0
    await waitFrames(80, 3)
    rainTimes.length = 0
    const wall0 = await waitFrames(500, 8)
    const frozenSpan = rainTimes.length >= 2 ? Math.max(...rainTimes) - Math.min(...rainTimes) : -1
    const frozenCount = rainTimes.length

    e.tempo.rate = 0.25
    await waitFrames(80, 3)
    rainTimes.length = 0
    const wallSlow = await waitFrames(600, 10)
    const slowSpan = rainTimes.length >= 2 ? rainTimes[rainTimes.length - 1] - rainTimes[0] : -1
    const slowCount = rainTimes.length

    q.writeBuffer = origWrite
    e.tempo.rate = 1
    e.rain = 0
    return { wall1, liveSpan, liveCount, wall0, frozenSpan, frozenCount, wallSlow, slowSpan, slowCount }
  })
  check(
    b4.liveCount >= 5 && b4.liveSpan > 0.2 && b4.frozenCount >= 5 && b4.frozenSpan >= 0 && b4.frozenSpan < 1e-4,
    `real page: screen rain advances live (${b4.liveSpan.toFixed(3)}s/${b4.wall1.toFixed(2)}s, ${b4.liveCount}w) and freezes at rate=0 (span=${b4.frozenSpan.toFixed(4)}s, ${b4.frozenCount}w)`,
  )
  check(
    b4.slowCount >= 5 && b4.slowSpan > 0.04 && b4.slowSpan < b4.wallSlow * 0.45,
    `real page: screen rain slows at rate=0.25 (span=${b4.slowSpan.toFixed(3)}s over ${b4.wallSlow.toFixed(2)}s wall, ${b4.slowCount}w)`,
  )

  const elapsed = ((performance.now() - tStart) / 1000).toFixed(1)
  console.log(`  elapsed: ${elapsed} s`)
} catch (err) {
  // (a page that never starts, a core that is not built, a check that throws: a failure, never a pass)
  check(false, `the page checks ran to the end: ${err?.stack ?? err}`)
} finally {
  await finish('effects-clock')
}
