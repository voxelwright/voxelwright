// Unit & allocation tests for independently disposable recorder probes (#1686).
// Covers:
//   1. Attach, idempotency, detach, exact restoration of original hooks (console.error, alive.place/mount,
//      folk.from, window/document listeners, hidden safe-area DOM probe, Web Locks, timers), and reattach.
//   2. Atomic rollback on partial install failure (per-probe and full createRecorder()).
//   3. Multiple concurrent installations sharing one wrapper without double-invocation, partial detach,
//      and exact restoration when the last installation disposes.
//   4. WebGPU deviceLost -> pagehide (stays unclean) -> deviceRecovered -> clean pagehide lifecycle.
//   5. Diagnostics, summary, and anomaly parity across all extracted probes.
//   6. Zero steady-state per-frame allocation regression (via young-bytes.mjs with positive control).
//   7. readTimelines(): null, partial, clipped and repeated reads, and what clears it (#3004).
//   8. The core's build stamp (core-meta.ts) and its `meta.coreBuild` in reports (#1924).
//
//   node --test engine/test/recorder-probes.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createAppHsm } from '../runtime/app-hsm.ts'
import { coreBuildOf, largestFunction, loadCoreBuild, readStamp, stampCore } from '../page/core-meta.ts'
import { CRASH_STORAGE_KEY, createRecorder } from '../page/recorder.ts'
import { createHudProbe } from '../page/recorder/hud-probe.ts'
import { createMemoryProbe } from '../page/recorder/memory-probe.ts'
import { createPedestrianProbe } from '../page/recorder/pedestrian-probe.ts'
import { createRecoveryProbe } from '../page/recorder/recovery-probe.ts'
import { createRuntimeProbe } from '../page/recorder/runtime-probe.ts'
import { createVehicleProbe } from '../page/recorder/vehicle-probe.ts'
import { FrameTimeline } from '../page/stall-blame.ts'
import { COUNTING_FLAGS, control, youngCounter } from './young-bytes.mjs'

// ── Allocation child subprocess (must run before node:test registers tests) ──
if (process.argv.includes('--alloc-child')) {
  const perfSnap = {
    frameMs: 8.3, gpuMs: 3.1, cpuMs: 2.2, scale: 1, bodies: 12, loose: 4, burning: 0,
    resting: false, paused: false, mapOpen: false, firstStill: false,
  }
  const settingsSnap = { hour: 12, rain: 0, fog: 0, graphics: 'high', hud: null }
  const worldSnap = { wanted: 0, stale: 0, ready: 32, poolUsed: 100, poolWords: 1000, full: 0, crashed: 0 }
  const mendSnap = { movers: 0, makers: 0 }
  const stick = [0, 0]
  const pose = { x: 100, y: 12, z: 200, yaw: 0, pitch: 0 }
  const view = { eye: [1000, 120, 2000], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }
  const rec = createRecorder({
    build: 'alloc', localRealm: 'sf', bay: false,
    env: () => ({}), release: async () => null, gpuFaults: () => [],
    input: { held: () => false, turn: () => [0, 0], stick, push: () => () => {}, live: () => false, top: 'moving', locked: false, always: () => {}, use: () => {}, hold: () => {}, thumb: null, stickSide: 'left' },
    pose, fov: () => 70, view: () => view,
    march: { pickDrawn: async () => null },
    me: { on: false, feet: null, aloft: false, canopy: false },
    alive: { riding: null, rider: null, things: [], where: () => null, telemetry: null, damage: () => null, struck: [] },
    street: () => null,
    worldStats: () => worldSnap,
    mended: () => mendSnap,
    tileFails: () => 0,
    perf: () => perfSnap,
    settings: () => settingsSnap,
    clock: () => 10,
    groundAt: () => 0, topAt: () => 6, worldKind: () => 0, whereLabel: () => 'Market St',
    endpointBase: null,
    storage: null,
    locks: null,
    probeTargets: { console: null, window: null, document: null },
  })
  // What the page's frame loop hands over: one object, kept for the session, with its real timelines.
  const spans = (...names) => {
    const line = new FrameTimeline()
    line.begin(1040)
    names.forEach((name, i) => line.end(name, 1040.5 + i))
    return line
  }
  const rawPerf = {
    rawCpuMs: 4.25,
    laps: { steer: 1.5, fallOn: 0.25, street: 0.5, update: 0.5, spoil: 0, step: 0.25, tend: 0.25, draw: 1, present: 0.5 },
    timeline: spans('steer', 'street', 'update', 'draw', 'present'),
    // (No interval: timing-probe.ts boxes a fractional one, 16 bytes a frame, which is not what is counted here.)
    queue: { startMs: 1040.5, endMs: 1044.25, depth: 1, gpuIntervalMs: null },
    steerParts: spans('record', 'input'),
    drawParts: spans('scene', 'taa'),
    overlayParts: spans('hud', 'features'),
  }
  // Establish initial 5 Hz / 10 Hz / periodic baselines at t = 1000
  rec.frame(1 / 120, 8.3, 1000, rawPerf)

  // Warmup steady-state frames (between 10 Hz ticks: 1001..1080 ms window repeated via same monotonic timestamp)
  const runBatch = (n) => {
    for (let i = 0; i < n; i++) {
      // Steady-state frame between 10 Hz vehicle ticks: exercises timingProbe.sampleFrame, ride check, distance check,
      // and periodic cadence checks with zero allocations.
      rec.frame(0.008, 8.3, 1050, rawPerf)
    }
  }
  runBatch(20_000)

  const counter = youngCounter()
  let x1 = NaN, x10 = NaN
  for (let attempt = 0; attempt < 5; attempt++) {
    counter.mark()
    runBatch(2000)
    const b1 = counter.bytes()
    counter.mark()
    runBatch(20_000)
    const b10 = counter.bytes()
    if (b1 >= 0 && b10 >= 0) { x1 = b1; x10 = b10; break }
  }
  const ctrl = control(400)
  const held = rec.readTimelines(1040, 1050)
  rec.dispose()
  console.log(JSON.stringify({ x1, x10, extraFrames: 18_000, control: ctrl, frames: rec.summary().frames, held }))
  process.exit(0)
}

// ── Test helpers ──
function createFakeEventTarget(opts = {}) {
  const listeners = new Map()
  return {
    listeners,
    addEventListener(type, fn) {
      if (opts.failOn && opts.failOn(type)) throw new Error(`injected failure on addEventListener(${type})`)
      let set = listeners.get(type)
      if (!set) { set = new Set(); listeners.set(type, set) }
      set.add(fn)
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn)
    },
    dispatch(type, event = {}) {
      const set = listeners.get(type)
      if (!set) return
      for (const fn of [...set]) fn(event)
    },
    count(type) {
      if (type !== undefined) return listeners.get(type)?.size ?? 0
      let total = 0
      for (const set of listeners.values()) total += set.size
      return total
    },
  }
}

function createFakeDocument(opts = {}) {
  const target = createFakeEventTarget(opts)
  return {
    ...target,
    hidden: false,
    visibilityState: 'visible',
  }
}

function createFakeLocks() {
  const held = new Map()
  const requests = []
  return {
    held,
    requests,
    async query() {
      return { held: [...held.keys()].map((name) => ({ name })) }
    },
    request(name, callback) {
      requests.push(name)
      held.set(name, true)
      return Promise.resolve(callback()).finally(() => {
        held.delete(name)
      })
    },
  }
}

function createMemStorage() {
  const map = new Map()
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, v) },
    removeItem: (k) => { map.delete(k) },
  }
}

function makeDeps(overrides = {}) {
  const origPlaceCalls = []
  const origMountCalls = []
  const alive = {
    riding: null,
    rider: null,
    things: [],
    where: () => null,
    telemetry: null,
    damage: () => null,
    struck: [],
    place(thing, at, rot) { origPlaceCalls.push({ thing, at, rot }) },
    mount(thing, opts) { origMountCalls.push({ thing, opts }) },
  }
  const win = createFakeEventTarget()
  const doc = createFakeDocument()
  const consoleCalls = []
  const consoleTarget = {
    error(...args) { consoleCalls.push(args) },
  }
  const origConsoleError = consoleTarget.error
  const origPlace = alive.place
  const origMount = alive.mount
  const folkFn0 = () => []
  const folkFn1 = () => []
  const folkFrom = [folkFn0, folkFn1]

  const deps = {
    build: 'unit',
    localRealm: 'sf',
    bay: false,
    env: () => ({ gpu: { vendor: 'test', device: 'sim' } }),
    release: async () => 'deadbeef',
    gpuFaults: () => [],
    input: {
      held: () => false, turn: () => [0, 0], stick: [0, 0], push: () => () => {},
      live: () => false, top: 'moving', locked: false, always: () => {}, use: () => {}, hold: () => {},
      thumb: null, stickSide: 'left',
    },
    pose: { x: 10, y: 12, z: 10, yaw: 0, pitch: 0 },
    fov: () => 70,
    view: () => ({ eye: [100, 120, 100], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }),
    march: { pickDrawn: async () => null },
    me: { on: false, feet: null, aloft: false, canopy: false },
    alive,
    street: () => null,
    worldStats: () => ({ wanted: 0, stale: 0, ready: 8, poolUsed: 10, poolWords: 100, full: 0, crashed: 0 }),
    mended: () => ({ movers: 0, makers: 0 }),
    tileFails: () => 0,
    perf: () => ({
      frameMs: 16.6, gpuMs: 4.2, cpuMs: 3.1, scale: 1, bodies: 2, loose: 1, burning: 0,
      resting: false, paused: false, mapOpen: false, firstStill: false,
    }),
    settings: () => ({ hour: 12, rain: 0, fog: 0, graphics: 'high', hud: null }),
    clock: () => 1,
    groundAt: () => 0,
    topAt: () => 6,
    worldKind: () => 0,
    whereLabel: () => 'Market St',
    endpointBase: null,
    feedbackEndpoint: null,
    feedbackQueue: null,
    storage: null,
    locks: null,
    probeTargets: {
      console: consoleTarget,
      window: win,
      document: doc,
      getFolkFrom: () => folkFrom,
    },
    ...overrides,
  }

  return {
    deps,
    win,
    doc,
    consoleTarget,
    consoleCalls,
    origConsoleError,
    alive,
    origPlace,
    origMount,
    origPlaceCalls,
    origMountCalls,
    folkFrom,
    folkFn0,
    folkFn1,
  }
}

test('attach, detach, exact hook restoration, idempotency, and reattach', async () => {
  const env = makeDeps({
    storage: createMemStorage(),
    locks: createFakeLocks(),
    deferPeriodic: false,
  })
  const locks = env.deps.locks

  // autoAttach: false starts completely detached with zero host hooks mutated
  const rec = createRecorder({ ...env.deps, autoAttach: false })
  assert.equal(rec.attached, false)
  assert.equal(env.consoleTarget.error, env.origConsoleError)
  assert.equal(env.alive.place, env.origPlace)
  assert.equal(env.alive.mount, env.origMount)
  assert.equal(env.folkFrom[0], env.folkFn0)
  assert.equal(env.win.count(), 0)
  assert.equal(env.doc.count(), 0)
  assert.equal(locks.held.size, 0)

  // Attach installs every probe hook; second attach is idempotent
  rec.attach()
  assert.equal(rec.attached, true)
  const winCount = env.win.count()
  const docCount = env.doc.count()
  assert.ok(winCount >= 8, `expected window listeners installed, got ${winCount}`)
  assert.equal(docCount, 1)
  assert.notEqual(env.consoleTarget.error, env.origConsoleError)
  assert.notEqual(env.alive.place, env.origPlace)
  assert.notEqual(env.alive.mount, env.origMount)
  assert.notEqual(env.folkFrom[0], env.folkFn0)
  assert.equal(locks.held.size, 1)

  rec.attach()
  assert.equal(env.win.count(), winCount, 'double attach must not duplicate window listeners')
  assert.equal(env.doc.count(), docCount, 'double attach must not duplicate document listeners')

  // Verify live interception works while attached
  env.consoleTarget.error('WebGPU validation error test')
  assert.equal(env.consoleCalls.length, 1)
  assert.ok(rec.anomalies.some((a) => a.kind === 'console_error' && a.severity === 'critical'))
  env.win.dispatch('voxelwright:crash', { detail: { speed: 42 } })
  assert.equal(rec.summary().crashes, 1)

  // Pending captureCanvas promise resolves cleanly to null on dispose
  const shotPromise = rec.captureCanvas(320)

  // Dispose restores exact original hooks, clears listeners, releases Web Lock, cancels timers
  rec.dispose()
  assert.equal(rec.attached, false)
  assert.equal(env.consoleTarget.error, env.origConsoleError, 'console.error restored identically')
  assert.equal(env.alive.place, env.origPlace, 'alive.place restored identically')
  assert.equal(env.alive.mount, env.origMount, 'alive.mount restored identically')
  assert.equal(env.folkFrom[0], env.folkFn0, 'folk.from[0] restored identically')
  assert.equal(env.folkFrom[1], env.folkFn1, 'folk.from[1] restored identically')
  assert.equal(env.win.count(), 0, 'all window listeners removed')
  assert.equal(env.doc.count(), 0, 'all document listeners removed')
  await Promise.resolve()
  assert.equal(locks.held.size, 0, 'tab Web Lock released on dispose')
  assert.equal(await shotPromise, null, 'pending captureCanvas resolves to null on dispose')

  // Double dispose is idempotent
  rec.dispose()
  assert.equal(env.consoleTarget.error, env.origConsoleError)

  // Detached console.error does not emit anomalies
  const beforeAnom = rec.anomalies.length
  env.consoleTarget.error('error while detached')
  assert.equal(rec.anomalies.length, beforeAnom)

  // Reattach works cleanly and intercepts again, then second dispose restores again
  rec.attach()
  assert.equal(rec.attached, true)
  assert.notEqual(env.consoleTarget.error, env.origConsoleError)
  assert.equal(locks.held.size, 1)
  env.consoleTarget.error('error after reattach')
  assert.equal(rec.anomalies.length, beforeAnom + 1)
  env.win.dispatch('voxelwright:nearmiss', { detail: { gap: 1 } })
  assert.equal(rec.summary().nearMisses, 1)

  rec.dispose()
  await Promise.resolve()
  assert.equal(env.consoleTarget.error, env.origConsoleError)
  assert.equal(env.alive.place, env.origPlace)
  assert.equal(env.alive.mount, env.origMount)
  assert.equal(env.folkFrom[0], env.folkFn0)
  assert.equal(env.win.count(), 0)
  assert.equal(env.doc.count(), 0)
  assert.equal(locks.held.size, 0)
})

test('partial install failure rolls back every previously installed hook atomically', () => {
  // 1. Runtime probe fails midway on `voxelwright:crash`
  {
    const origErr = () => {}
    const consoleTarget = { error: origErr }
    const win = createFakeEventTarget({ failOn: (t) => t === 'voxelwright:crash' })
    const probe = createRuntimeProbe({
      isEnabled: () => true,
      playerCell: () => [0, 0, 0],
      pushEvent: () => {},
      pushAnomaly: () => false,
      consoleTarget,
      windowTarget: win,
    })
    assert.throws(() => probe.attach(), /voxelwright:crash/)
    assert.equal(probe.attached, false)
    assert.equal(consoleTarget.error, origErr, 'console.error rolled back on runtime partial failure')
    assert.equal(win.count(), 0, 'error & unhandledrejection rolled back on runtime partial failure')
  }

  // 2. HUD probe fails midway on `orientationchange`
  {
    const win = createFakeEventTarget({ failOn: (t) => t === 'orientationchange' })
    const probe = createHudProbe({
      perf: () => ({ frameMs: 16, gpuMs: 4, cpuMs: 2, scale: 1, bodies: 0, loose: 0, burning: 0, resting: false, paused: false, mapOpen: false, firstStill: false }),
      isEnabled: () => true,
      isActivePage: () => true,
      playerCell: () => [0, 0, 0],
      pushAnomaly: () => false,
      windowTarget: win,
    })
    assert.throws(() => probe.attach(), /orientationchange/)
    assert.equal(probe.attached, false)
    assert.equal(win.count(), 0, 'resize listener rolled back on hud partial failure')
  }

  // 3. Vehicle probe fails when `alive.mount` setter throws after `alive.place` was already wrapped
  {
    const origPlace = () => {}
    const origMount = () => {}
    const alive = {
      riding: null, rider: null, things: [], where: () => null, telemetry: null, damage: () => null, struck: [],
      place: origPlace,
    }
    Object.defineProperty(alive, 'mount', {
      configurable: true,
      enumerable: true,
      get: () => origMount,
      set() { throw new Error('mount is read-only') },
    })
    const probe = createVehicleProbe({
      alive,
      street: () => null,
      groundAt: () => 0,
      topAt: () => 0,
      worldKind: () => 0,
      playerCell: () => [0, 0, 0],
      getClockNow: () => 0,
      onPlayerTeleport: () => {},
      onVehicleCrash: () => {},
      pushEvent: () => {},
      pushCrashEvent: () => {},
      pushAnomaly: () => false,
    })
    assert.throws(() => probe.attach(), /mount is read-only/)
    assert.equal(probe.attached, false)
    assert.equal(alive.place, origPlace, 'alive.place rolled back when alive.mount wrap failed')
  }

  // 4. Full createRecorder fails in the LAST probe (recovery on `pageshow`): rolls back runtime, hud, vehicle, pedestrian!
  {
    const failingWin = createFakeEventTarget({ failOn: (t) => t === 'pageshow' })
    const env = makeDeps({
      storage: createMemStorage(),
      locks: createFakeLocks(),
    })
    env.deps.probeTargets.window = failingWin
    assert.throws(() => createRecorder(env.deps), /pageshow/)
    assert.equal(env.consoleTarget.error, env.origConsoleError, 'runtime console.error rolled back')
    assert.equal(env.alive.place, env.origPlace, 'vehicle alive.place rolled back')
    assert.equal(env.alive.mount, env.origMount, 'vehicle alive.mount rolled back')
    assert.equal(env.folkFrom[0], env.folkFn0, 'pedestrian folk.from[0] rolled back')
    assert.equal(failingWin.count(), 0, 'all window listeners rolled back across all probes')
    assert.equal(env.doc.count(), 0, 'document visibilitychange rolled back')
    assert.equal(env.deps.locks.held.size, 0, 'no tab lock leaked on partial failure')
  }
})

test('multiple concurrent installations share wrappers without double-calls and restore originals on last detach', () => {
  const env = makeDeps()
  const recA = createRecorder(env.deps)
  const recB = createRecorder(env.deps)

  // Shared wrappers must NOT stack: calling console.error or alive.place executes original exactly ONCE
  env.consoleTarget.error('shared error boom')
  assert.equal(env.consoleCalls.length, 1, 'console.error original called once despite 2 recorders')
  assert.equal(recA.anomalies.filter((a) => a.kind === 'console_error').length, 1)
  assert.equal(recB.anomalies.filter((a) => a.kind === 'console_error').length, 1)

  const car = { id: 7 }
  env.alive.place(car, [10, 20, 30], [0, 0, 0, 1])
  assert.equal(env.origPlaceCalls.length, 1, 'alive.place original called once despite 2 recorders')

  let folkInvocations = 0
  const folkFrom = [() => { folkInvocations++; return [{ seed: 42, at: [0, -300, 0] }] }]
  const pA = createPedestrianProbe({
    perf: env.deps.perf, groundAt: () => 0, topAt: () => 6, me: env.deps.me,
    playerCell: () => [0, 0, 0], getHiddenUntil: () => 0,
    pushAnomaly: () => true, getFolkFrom: () => folkFrom,
  })
  const pB = createPedestrianProbe({
    perf: env.deps.perf, groundAt: () => 0, topAt: () => 6, me: env.deps.me,
    playerCell: () => [0, 0, 0], getHiddenUntil: () => 0,
    pushAnomaly: () => true, getFolkFrom: () => folkFrom,
  })
  const origFolk = folkFrom[0]
  pA.attach()
  const wrappedOnce = folkFrom[0]
  pB.attach()
  assert.equal(folkFrom[0], wrappedOnce, 'second pedestrian probe reuses existing wrapper without stacking')
  folkFrom[0](null, 1)
  assert.equal(folkInvocations, 1, 'original folk provider called once')

  // Dispose A: B remains active and wrapper stays installed
  recA.dispose()
  pA.dispose()
  assert.notEqual(env.consoleTarget.error, env.origConsoleError)
  assert.notEqual(env.alive.place, env.origPlace)
  assert.equal(folkFrom[0], wrappedOnce)

  env.consoleTarget.error('second error for B only')
  assert.equal(env.consoleCalls.length, 2)
  assert.equal(recA.anomalies.filter((a) => a.kind === 'console_error').length, 1, 'disposed recA receives no more errors')
  assert.equal(recB.anomalies.filter((a) => a.kind === 'console_error').length, 2, 'active recB still receives errors')

  // Dispose B: exact original functions restored everywhere
  recB.dispose()
  pB.dispose()
  assert.equal(env.consoleTarget.error, env.origConsoleError)
  assert.equal(env.alive.place, env.origPlace)
  assert.equal(env.alive.mount, env.origMount)
  assert.equal(env.folkFrom[0], env.folkFn0)
  assert.equal(folkFrom[0], origFolk)
  assert.equal(env.win.count(), 0)
  assert.equal(env.doc.count(), 0)
})

test('a pipeline first use is in the crash box at once, by name (#1658)', () => {
  const storage = createMemStorage()
  const env = makeDeps({ storage, locks: createFakeLocks(), deferPeriodic: false, heartbeatMs: 100 })
  const rec = createRecorder(env.deps)
  rec.event('cold_draw', { pipeline: 'pieces' })
  const last = JSON.parse(storage.getItem(CRASH_STORAGE_KEY)).events.at(-1)
  assert.equal(last.kind, 'cold_draw')
  assert.equal(last.data.pipeline, 'pieces')
  // Thirty at once keep what came before them in the box, and are all named.
  rec.event('gpu_fault', { reason: 'before the burst' })
  for (let i = 0; i < 30; i++) rec.event('cold_draw', { pipeline: `pipeline-${i}` })
  const events = JSON.parse(storage.getItem(CRASH_STORAGE_KEY)).events
  assert.ok(events.some((e) => e.kind === 'gpu_fault'), `the burst took ${events.length} entries`)
  const named = events.filter((e) => e.kind === 'cold_draw').map((e) => e.data.pipeline).join(', ').split(', ')
  assert.equal(named.length, 31)
  assert.equal(named.at(-1), 'pipeline-29')
  rec.dispose()
})

test('a stalled, reopened or halted paged world is an anomaly that names it (#1658/#1924)', () => {
  const env = makeDeps({ storage: createMemStorage(), deferPeriodic: false })
  const rec = createRecorder(env.deps)
  rec.recordPaged({ kind: 'stalled', reason: 'A write waited 5000 ms', recovered: 0, health: { busy: true, busyMs: 5000, stagedEdits: 16 } })
  rec.recordPaged({ kind: 'reopened', reason: 'Paged world worker went silent: no answer in 20000 ms of play', recovered: 1 })
  rec.recordPaged({ kind: 'halted', reason: 'deterministic fault', recovered: 3 })
  const snap = rec.snapshotSync({ reason: 'paged' })
  const paged = snap.anomalies.filter((a) => a.kind === 'paged_stall')
  assert.deepEqual(paged.map((a) => a.severity), ['high', 'high', 'critical'])
  assert.match(paged[0].summary, /stalled/)
  assert.equal(paged[0].detail.health.stagedEdits, 16)
  assert.match(paged[1].summary, /opened again \(1\)/)
  assert.deepEqual(snap.events.filter((e) => e.kind === 'paged').map((e) => e.data.kind), ['stalled', 'reopened', 'halted'])
  rec.dispose()
})

test('device loss keeps breadcrumb unclean on pagehide; deviceRecovered restores clean-exit and tab lock lifecycle', async () => {
  const storage = createMemStorage()
  const locks = createFakeLocks()
  const env = makeDeps({ storage, locks, deferPeriodic: false, heartbeatMs: 100 })
  const rec = createRecorder(env.deps)
  assert.equal(locks.held.size, 1)

  // 1. Device lost drops tab lock, records critical gpu_fault, writes unclean breadcrumb with `lost`
  rec.deviceLost({ reason: 'destroyed', message: 'Metal command buffer failed' })
  await Promise.resolve()
  assert.equal(locks.held.size, 0, 'deviceLost drops tab lock')
  assert.ok(rec.anomalies.some((a) => a.kind === 'gpu_fault' && a.severity === 'critical' && a.detail.deviceLost === true))
  const lostCrumb = JSON.parse(storage.getItem(CRASH_STORAGE_KEY))
  assert.equal(lostCrumb.clean, false)
  assert.equal(lostCrumb.lost.reason, 'destroyed')

  // 2. pagehide while device is still lost must NOT mark breadcrumb clean (#392)
  env.win.dispatch('pagehide')
  const afterHideLost = JSON.parse(storage.getItem(CRASH_STORAGE_KEY))
  assert.equal(afterHideLost.clean, false, 'pagehide while device lost keeps clean=false')
  assert.equal(afterHideLost.lost.reason, 'destroyed')

  // 3. pageshow resumes page, then deviceRecovered clears `lost`, re-acquires lock, and logs device_recovered
  env.win.dispatch('pageshow')
  assert.equal(locks.held.size, 0, 'pageshow while still lost does not re-acquire lock before recovery')
  rec.deviceRecovered({ reason: 'rebuilt', attempt: 1 })
  assert.equal(locks.held.size, 1, 'deviceRecovered re-acquires tab lock')
  assert.ok(rec.events.some((e) => e.kind === 'device_recovered' && e.data?.previousReason === 'destroyed' && e.data?.attempt === 1))
  const recoveredCrumb = JSON.parse(storage.getItem(CRASH_STORAGE_KEY))
  assert.equal(recoveredCrumb.clean, false)
  assert.equal(recoveredCrumb.lost, undefined, 'deviceRecovered clears lost metadata from active breadcrumb')

  // 4. Clean pagehide after recovery now writes clean: true and releases tab lock
  env.win.dispatch('pagehide')
  await Promise.resolve()
  const cleanCrumb = JSON.parse(storage.getItem(CRASH_STORAGE_KEY))
  assert.equal(cleanCrumb.clean, true, 'pagehide after deviceRecovered writes clean=true')
  assert.equal(cleanCrumb.lost, undefined)
  assert.equal(locks.held.size, 0)

  // A page that is left gives its device back itself (left-page.ts, #2590): that is told after the pagehide, and is no loss.
  rec.deviceLost({ reason: 'destroyed', message: 'Device was destroyed.' })
  assert.equal(JSON.parse(storage.getItem(CRASH_STORAGE_KEY)).clean, true, 'a device given back on the way out leaves the exit clean')

  // 5. Subsequent session sees clean breadcrumb and reports zero unclean_exit
  const nextEnv = makeDeps({ storage, locks, deferPeriodic: false })
  const rec2 = createRecorder(nextEnv.deps)
  assert.equal(rec2.recoveredCrash, null)
  assert.equal(rec2.anomalies.filter((a) => a.kind === 'unclean_exit').length, 0)

  rec.dispose()
  rec2.dispose()
  await Promise.resolve()
  assert.equal(locks.held.size, 0)
})

test('HUD probe cleans up appended safe-area DOM node on dispose', () => {
  const appended = []
  const fakeEl = {
    isConnected: true,
    removed: false,
    style: { cssText: '' },
    setAttribute() {},
    remove() { this.removed = true; this.isConnected = false },
  }
  const origDoc = globalThis.document
  const origGCS = globalThis.getComputedStyle
  const origInnerW = globalThis.innerWidth
  const origInnerH = globalThis.innerHeight
  try {
    globalThis.document = {
      hidden: false,
      documentElement: { classList: { contains: () => false }, style: { getPropertyValue: () => '' } },
      body: { append(el) { appended.push(el) } },
      createElement: () => fakeEl,
      getElementById: () => null,
      querySelectorAll: () => [],
    }
    globalThis.getComputedStyle = () => ({
      paddingTop: '10px', paddingRight: '0px', paddingBottom: '20px', paddingLeft: '0px',
      getPropertyValue: () => '',
    })
    globalThis.innerWidth = 1280
    globalThis.innerHeight = 720

    const win = createFakeEventTarget()
    const hud = createHudProbe({
      perf: () => ({ frameMs: 16, gpuMs: 4, cpuMs: 2, scale: 1, bodies: 0, loose: 0, burning: 0, resting: false, paused: false, mapOpen: false, firstStill: false }),
      isEnabled: () => true,
      isActivePage: () => true,
      playerCell: () => [0, 0, 0],
      pushAnomaly: () => false,
      windowTarget: win,
    })
    hud.attach()
    hud.checkNow()
    assert.equal(appended.length, 1, 'safeProbeEl created and appended to document.body')
    assert.equal(fakeEl.removed, false)
    hud.dispose()
    assert.equal(fakeEl.removed, true, 'safeProbeEl removed from DOM on dispose')
    assert.equal(win.count(), 0, 'resize & orientationchange listeners removed on dispose')
  } finally {
    globalThis.document = origDoc
    globalThis.getComputedStyle = origGCS
    globalThis.innerWidth = origInnerW
    globalThis.innerHeight = origInnerH
  }
})

test('diagnostics, summary, and anomaly parity across all extracted probes', () => {
  const storage = createMemStorage()
  // Seed an unclean previous breadcrumb to exercise boot recovery parity
  storage.setItem(CRASH_STORAGE_KEY, JSON.stringify({
    v: 1, sessionId: 's-prev-dead', release: 'prevsha', startedAt: Date.now() - 8000, at: Date.now() - 2000,
    uptimeS: 6, seq: 3, clean: false, mode: 'foot', pos: [1, 1, 1], cell: [10, 10, 10], street: 'Hyde St',
    ui: { settings: false, map: false, feedback: false, top: 'moving' },
    perf: { frameMs: 16, gpuMs: 4, scale: 1, graphics: 'high' },
    counts: { bodies: 0, debris: 0, loose: 0, fires: 0, smokeGrids: 0, smokeCells: 0, cars: 0, blasts: 0 },
    memory: { pageWasm: 1024, moverWasm: 1024, makerWasm: [], totalWasm: 2048 },
    events: [{ t: 5000, kind: 'blast' }],
  }))

  let usedHeap = 900 * 1048576
  const diagObj = {
    tiles: { fetched: 12, failed: 0, retried: 0, timedOut: 0, shared: 0, water: 0, held: 12, bytes: 4096 },
    mover: { ticking: false, waitMs: 2, bodies: 3, waiting: 0, wasmBytes: 2048 },
    workers: { busy: [0], maxAskMs: 4, crashed: 0, lacking: 0 },
  }
  const env = makeDeps({
    storage,
    deferPeriodic: false,
    diagnostics: () => diagObj,
    hudLayout: () => ({
      items: [
        { name: '#a', left: 10, top: 10, right: 90, bottom: 50 },
        { name: '#b', left: 20, top: 20, right: 100, bottom: 60 },
      ],
      viewport: [400, 800],
      safe: { top: 0, right: 0, bottom: 0, left: 0 },
    }),
    memory: () => ({ usedJSHeapSize: usedHeap, totalJSHeapSize: 1000 * 1048576, jsHeapSizeLimit: 1000 * 1048576 }),
  })
  // Inject a sunk pedestrian via folk.from observer
  env.folkFrom[0] = () => [{ seed: 99, at: [10, -250, 10] }]

  const rec = createRecorder(env.deps)
  // Trigger folk provider so pedestrian probe observes batch
  env.folkFrom[0](null, 1)

  // Step frames across periodic thresholds
  rec.frame(0.016, 16, 1000)
  rec.frame(0.016, 220, 5000) // triggers frame_stall (>150ms, >3s uptime) + ped + hud + memory
  rec.edit({ op: 'strike', at: [10, 10, 10], radius: 8 })
  env.win.dispatch('error', { message: 'boom', filename: 'x.ts', lineno: 1, colno: 2 })

  const snap = rec.snapshotSync({ reason: 'parity' })
  assert.deepEqual(snap.diagnostics, diagObj, 'diagnostics object preserved verbatim')
  assert.equal(snap.previousCrash?.sessionId, 's-prev-dead')
  assert.equal(snap.summary.blasts, 1)
  assert.equal(snap.summary.stalls, 1)
  const kinds = new Set(snap.anomalies.map((a) => a.kind))
  for (const expected of ['unclean_exit', 'frame_stall', 'hud_overlap', 'pedestrian_glitch', 'memory_pressure', 'runtime_error']) {
    assert.ok(kinds.has(expected), `expected anomaly kind "${expected}" in [${[...kinds].join(', ')}]`)
  }
  rec.dispose()
  assert.equal(env.consoleTarget.error, env.origConsoleError)
  assert.equal(env.win.count(), 0)
  assert.equal(env.doc.count(), 0)
})

test('steady-state recorder.frame() allocates 0 bytes per frame (with positive control)', () => {
  const child = spawnSync(
    process.execPath,
    [...COUNTING_FLAGS, fileURLToPath(import.meta.url), '--alloc-child'],
    { encoding: 'utf8', timeout: 60_000 },
  )
  assert.equal(child.status, 0, child.stderr || child.stdout)
  const m = JSON.parse(child.stdout.trim().split('\n').pop())
  assert.ok(m.control.bytes >= m.control.least, `positive control blind: ${m.control.bytes} < ${m.control.least}`)
  assert.deepEqual(m.held.drawParts, { scene: 0.5, taa: 1 }, 'the counted frames carried real timelines')
  const delta = m.x10 - m.x1
  const perFrame = delta / m.extraFrames
  assert.ok(Number.isFinite(delta), `young-space counter reported NaN (x1=${m.x1}, x10=${m.x10})`)
  assert.ok(
    perFrame < 1,
    `steady-state recorder.frame() allocated ${perFrame.toFixed(2)} B/frame (${delta} B over ${m.extraFrames} frames; control=${(m.control.bytes / 400).toFixed(1)} B/op)`,
  )
})

/** A timeline of spans that follow one another: `lineOf(100, ['steer', 104.25], ['draw', 110.5])`. */
function lineOf(from, ...spans) {
  const line = new FrameTimeline()
  line.begin(from)
  for (const [name, end] of spans) line.end(name, end)
  return line
}

const sampleOf = () => ({
  timeline: lineOf(100, ['steer', 104.25], ['draw', 110.5], ['steer', 112.625]),
  steerParts: lineOf(100, ['input', 101.125], ['living', 104.25]),
  drawParts: lineOf(104.25, ['scene', 108.0625], ['taa', 110.5]),
  overlayParts: lineOf(110.5, ['hud', 111.03125]),
})

test('readTimelines reads the frame timelines unrounded, clipped, and as often as asked (#3004)', t => {
  const rec = createRecorder(makeDeps().deps)
  t.after(() => rec.dispose())
  assert.equal(rec.readTimelines(0, 1000), null, 'no frame yet')
  rec.frame(0.016, 16, 1000)
  assert.equal(rec.readTimelines(0, 1000), null, 'a frame without a sample')
  rec.frame(0.016, 16, 1016, { rawCpuMs: 3, laps: { draw: 3 } })
  assert.equal(rec.readTimelines(0, 1000), null, 'a sample without timelines')

  const sample = sampleOf()
  rec.frame(0.016, 16, 1032, sample)
  const whole = {
    fromMs: 0, toMs: 1000,
    laps: { steer: 6.375, draw: 6.25 },
    steerParts: { input: 1.125, living: 3.125 },
    drawParts: { scene: 3.8125, taa: 2.4375 },
    overlayParts: { hud: 0.53125 },
  }
  const first = rec.readTimelines(0, 1000)
  assert.deepEqual(first, whole)
  assert.deepEqual(rec.readTimelines(102.5, 105.125), {
    fromMs: 102.5, toMs: 105.125, laps: { steer: 1.75, draw: 0.875 }, steerParts: { living: 1.75 }, drawParts: { scene: 0.875 }, overlayParts: {},
  }, 'spans that cross an edge are clipped')
  assert.deepEqual(rec.readTimelines(500, 600), { fromMs: 500, toMs: 600, laps: {}, steerParts: {}, drawParts: {}, overlayParts: {} })

  first.laps.draw = -1
  delete first.drawParts.scene
  assert.deepEqual(rec.readTimelines(0, 1000), whole, 'a caller changes only its own copy')
  for (const key of Object.keys(sample)) assert.deepEqual(sample[key], sampleOf()[key], `${key} is as it was`)

  rec.frame(0.016, 16, 1048)
  assert.deepEqual(rec.readTimelines(0, 1000), whole, 'a frame without a sample keeps the last one')
  sample.timeline.end('present', 115)
  assert.equal(rec.readTimelines(0, 1000).laps.present, 2.375, 'the timelines are read as they are now')
})

test('readTimelines takes a sample with some timelines, an empty window and bad times (#3004)', t => {
  const rec = createRecorder(makeDeps().deps)
  t.after(() => rec.dispose())
  const names = ['laps', 'steerParts', 'drawParts', 'overlayParts'], keys = ['timeline', ...names.slice(1)]
  const none = Object.fromEntries(names.map((name) => [name, {}]))
  keys.forEach((key, i) => {
    rec.frame(0.016, 16, 1000 + i, { [key]: lineOf(10, ['only', 12.5]) })
    assert.deepEqual(rec.readTimelines(0, 100), { fromMs: 0, toMs: 100, ...none, [names[i]]: { only: 2.5 } }, key)
  })

  let reads = 0
  const odd = JSON.parse('{"ok":1.5,"__proto__":7,"constructor":8,"prototype":9,"text":"2"}')
  rec.frame(0.016, 16, 1010, { timeline: { read: () => { reads++; return { ...odd, nan: NaN, inf: Infinity } } }, steerParts: {}, drawParts: { read: () => null } })
  for (const [from, to] of [[50, 50], [60, 50]]) assert.deepEqual(rec.readTimelines(from, to), { fromMs: from, toMs: to, ...none })
  for (const bad of [NaN, Infinity, -Infinity, undefined]) {
    assert.equal(rec.readTimelines(bad, 100), null)
    assert.equal(rec.readTimelines(0, bad), null)
  }
  assert.equal(reads, 0, 'an empty window and bad times read nothing')
  const { laps, drawParts } = rec.readTimelines(0, 100)
  assert.deepEqual(laps, { ok: 1.5 })
  assert.equal(Object.getPrototypeOf(laps), Object.prototype)
  assert.deepEqual(drawParts, {})
  assert.equal(reads, 1)
})

test('readTimelines is null after clear() and dispose(), and while disabled frames bring nothing (#3004)', () => {
  const rec = createRecorder(makeDeps().deps)
  rec.enabled = false
  rec.frame(0.016, 16, 1000, sampleOf())
  rec.enabled = true
  assert.equal(rec.readTimelines(0, 1000), null, 'a disabled recorder keeps no sample')
  rec.frame(0.016, 16, 1016, sampleOf())
  assert.equal(rec.readTimelines(0, 1000).laps.draw, 6.25)
  rec.clear()
  assert.equal(rec.readTimelines(0, 1000), null)
  rec.frame(0.016, 16, 1032, sampleOf())
  assert.equal(rec.readTimelines(0, 1000).laps.draw, 6.25)
  rec.dispose()
  assert.equal(rec.readTimelines(0, 1000), null)
  rec.attach()
  assert.equal(rec.readTimelines(0, 1000), null, 'attached again, with no frame yet')
  rec.frame(0.016, 16, 1048, sampleOf())
  assert.equal(rec.readTimelines(0, 1000).laps.draw, 6.25)
  rec.dispose()
})

test('reading the timelines leaves a stall blamed as it was (#3004)', t => {
  t.mock.method(performance, 'now', () => 0)
  const stallOf = (read) => {
    const rec = createRecorder(makeDeps().deps)
    const sample = { timeline: lineOf(4810, ['steer', 4830], ['draw', 4990]), steerParts: lineOf(4810, ['living', 4830]), drawParts: lineOf(4830, ['scene', 4980]) }
    rec.frame(0.016, 16, 4800, sample)
    if (read) { rec.readTimelines(0, 5000); rec.readTimelines(4850, 4900) }
    rec.frame(0.1, 200, 5000, sample)
    if (read) assert.deepEqual(rec.readTimelines(4800, 5000).drawParts, { scene: 150 })
    rec.dispose()
    return rec.anomalies.find((a) => a.kind === 'frame_stall').detail
  }
  const detail = stallOf(true)
  assert.deepEqual(detail, stallOf(false))
  assert.equal(detail.culprit, 'frame draw')
  assert.deepEqual([detail.laps.draw, detail.laps['draw.scene'], detail.laps['steer.living']], [160, 150, 20])
})

test('a pause inside a stalled frame preserves the active part and the uncapped interval (#1820)', t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const { deps, doc } = makeDeps()
  const perf = deps.perf()
  const rec = createRecorder({ ...deps, perf: () => perf })
  t.after(() => rec.dispose())
  const frame = gap => rec.frame(Math.min(0.1, gap / 1000), gap, now)
  now = 1014080
  frame(16)
  now += 7668
  const hsm = createAppHsm()
  hsm.setEngaged(true)
  t.after(hsm.subscribe(({ pause }) => {
    perf.paused = pause.simPaused
    rec.probes.timing.pauseChanged(pause.simPaused, now)
  }))
  const close = hsm.pushModal({ id: 'settings', kind: 'settings', pausesSim: true })
  rec.event('settings_opened')
  now += 20239
  frame(27907)
  assert.equal(rec.summary().worstGapMs, 7668)
  const stall = rec.anomalies.find(a => a.kind === 'frame_stall')
  assert.equal(stall.detail.gapMs, 7668)
  assert.equal(stall.detail.frameGapMs, 27907)
  now += 30000
  frame(30000)
  close()
  now += 16
  frame(16)
  assert.equal(rec.summary().stalls, 1)
  rec.clear()
  now += 16
  frame(16)
  doc.hidden = true
  doc.dispatch('visibilitychange')
  now += 27907
  frame(27907)
  doc.hidden = false
  doc.dispatch('visibilitychange')
  now += 1500
  frame(1500)
  assert.equal(rec.summary().stalls, 0)
  assert.equal(rec.summary().worstGapMs, 16)
  now += 27907
  frame(27907)
  assert.equal(rec.summary().worstGapMs, 27907)
  assert.equal(rec.summary().stalls, 1)
})

test('a delayed refresh can predate both modal edges without charging menu time (#1820)', () => {
  const { deps } = makeDeps()
  const rec = createRecorder(deps)
  const t = performance.now() + 5000
  try {
    rec.frame(0.016, 16, t)
    rec.probes.timing.pauseChanged(true, t + 1100)
    rec.probes.timing.pauseChanged(false, t + 20100)
    rec.frame(0.1, 300, t + 300)
    rec.frame(0.1, 20300, t + 20600)
    assert.equal(rec.summary().worstGapMs, 800)
    assert.equal(rec.summary().stalls, 3)
  } finally {
    rec.dispose()
  }
})

test('a recorder attached in a background tab suppresses throttled frames (#1820)', () => {
  const { deps, doc } = makeDeps()
  doc.hidden = true
  const rec = createRecorder(deps)
  try {
    rec.frame(0.1, 10000, performance.now() + 11000)
    assert.equal(rec.summary().stalls, 0)
  } finally {
    rec.dispose()
  }
})

for (const resumed of [false, true]) test(`a long stall crossing the tab grace period keeps its active tail (resumed=${resumed})`, t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const { deps, doc } = makeDeps()
  const rec = createRecorder(deps)
  t.after(() => rec.dispose())
  now = 5000
  rec.frame(0.016, 16, now)
  doc.hidden = true
  doc.dispatch('visibilitychange')
  now += 10000
  doc.hidden = false
  doc.dispatch('visibilitychange')
  if (resumed) rec.frame(0.1, 11000, now + 1000)
  const gap = resumed ? 9000 : 15000
  now += resumed ? 10000 : 5000
  rec.frame(0.1, gap, now)
  assert.equal(rec.summary().stalls, 1)
  assert.equal(rec.summary().worstGapMs, resumed ? 8500 : 3500)
  assert.equal(rec.anomalies.find(a => a.kind === 'frame_stall').detail.frameGapMs, gap)
})

test('a stall crossing loader dismissal stays in boot without suppressing the first live stall (#1878)', async t => {
  const { createRenderPipelineAsync, markLoaderDismissed, getPipelineRegistrySnapshot } = await import('../page/pipeline-registry.ts')
  let now = 250
  t.mock.method(performance, 'now', () => now)
  const jobs = []
  const device = { createRenderPipelineAsync() {
    const job = Promise.withResolvers()
    jobs.push(job)
    return job.promise
  } }
  const { deps } = makeDeps()
  const rec = createRecorder({ ...deps, pipelineRegistry: () => getPipelineRegistrySnapshot(device) })
  t.after(() => rec.dispose())
  const compile = label => createRenderPipelineAsync(device, { label }, { warmPhase: 'boot' })
  const pending = Promise.allSettled([compile('sky'), compile('sun'), compile('queued')])
  now = 5000
  markLoaderDismissed(device)
  now += 100
  markLoaderDismissed(device)
  const queue = { startMs: 4900, endMs: 5100, depth: 2, gpuIntervalMs: 35.5 }
  rec.frame(0.1, 300, now, { queue })
  now += 240
  rec.frame(0.1, 240, now, { queue })
  jobs[0].resolve({})
  jobs[1].reject(Error('compile failed'))
  await new Promise(resolve => setImmediate(resolve))
  jobs[2].resolve({})
  await pending
  const { meta, summary, anomalies } = rec.snapshotSync()
  const stalls = anomalies.filter(a => a.kind === 'frame_stall')
  assert.deepEqual(stalls.map(a => a.behindLoader), [true, false])
  assert.equal(stalls[0].detail.gpuIntervalMs, 35.5)
  assert.equal(summary.gpuIntervalMs, 35.5)
  assert.equal(meta.loaderDismissedAtMs, 4750)
  assert.equal(meta.inFlightAtDismiss, 2)
  assert.equal(summary.inFlightAtDismiss, 2)
  assert.equal(meta.completedAfterDismiss, 1)
  assert.deepEqual(meta.completedAfterDismissLabels, ['sky'])
  assert.equal(meta.playCompilesStarted, 1)
  assert.equal(summary.playCompilesStarted, 1)
  assert.equal(meta.playCompilesPending, undefined)
  assert.equal(summary.playCompilesPending, undefined)
  assert.deepEqual(meta.playCompileLabels, ['queued'])
  assert.deepEqual(getPipelineRegistrySnapshot(device).playCompileLabels, ['queued'])
})

test('frame_stall cooldown never drops escalating or cold_draw-adjacent stalls while bounding sustained low FPS (#1658/#1924)', async t => {
  const { clearBusy, noteFirstUse } = await import('../page/stall-blame.ts')
  const { markLoaderDismissed, getPipelineRegistrySnapshot } = await import('../page/pipeline-registry.ts')
  clearBusy()
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const device = {}
  const { deps } = makeDeps()
  const rec = createRecorder({ ...deps, pipelineRegistry: () => getPipelineRegistrySnapshot(device) })
  t.after(() => { rec.dispose(); clearBusy() })

  now = 26_000
  markLoaderDismissed(device)
  // Reproduce exact iPhone trace sequence: 170 ms -> 402 ms (+150 ms) -> 591 ms (+4 s)
  now = 74_987
  rec.frame(0.1, 170, now)
  now = 75_133
  noteFirstUse('pieces fs_near_vel', now)
  rec.event('cold_draw', { pipeline: 'pieces fs_near_vel' })
  now = 75_137
  rec.frame(0.1, 402, now)
  // Follow-up smaller stall inside cooldown with the same already-reported firstUse stays suppressed.
  now = 75_337
  rec.frame(0.1, 180, now)
  now = 78_980
  noteFirstUse('husk-lit:rg11b10ufloat:1:0:0', now)
  rec.event('cold_draw', { pipeline: 'husk-lit:rg11b10ufloat:1:0:0' })
  now = 78_987
  rec.frame(0.1, 591, now)

  const playStalls = rec.anomalies.filter(a => a.kind === 'frame_stall')
  assert.deepEqual(playStalls.map(a => a.detail.gapMs), [170, 402, 591], 'all three escalating/cold_draw stalls are kept and the smaller follow-up is suppressed')
  assert.deepEqual(playStalls[1].detail.firstUse, ['pieces fs_near_vel'])
  assert.deepEqual(playStalls[2].detail.firstUse, ['husk-lit:rg11b10ufloat:1:0:0'])
  assert.equal(rec.summary().stalls, 4)

  // A new cold_draw inside cooldown bypasses even when shorter than the preceding big stall.
  now = 79_200
  noteFirstUse('debris-shards-spawn', now)
  now = 79_350
  rec.frame(0.1, 185, now)
  // Same firstUse still in 1 s lookback does not bypass a second time.
  now = 79_550
  rec.frame(0.1, 185, now)
  assert.deepEqual(rec.anomalies.filter(a => a.kind === 'frame_stall').map(a => a.detail.gapMs), [170, 402, 591, 185])

  // Pure escalation without firstUse: 170 ms -> 402 ms (+150 ms) -> 591 ms (+4 s) all kept.
  rec.clear()
  clearBusy()
  now = 90_000
  rec.frame(0.1, 170, now)
  now += 150
  rec.frame(0.1, 402, now)
  now += 3850
  rec.frame(0.1, 591, now)
  assert.deepEqual(rec.anomalies.filter(a => a.kind === 'frame_stall').map(a => a.detail.gapMs), [170, 402, 591])

  // Sustained 5 fps (200 ms/frame) is rate-limited, capped at 40 retained stalls (keeping worst/firstUse), and never evicts other anomaly kinds.
  rec.clear()
  clearBusy()
  rec.error(new Error('non-stall sentinel'), 'test')
  now = 100_000
  for (let i = 0; i < 600; i++) {
    now += 200
    rec.frame(0.1, 200, now)
  }
  const afterFlood = rec.anomalies.filter(a => a.kind === 'frame_stall')
  assert.equal(afterFlood.length, 40, 'retained frame_stall anomalies stay bounded at 40')
  assert.ok(rec.anomalies.some(a => a.kind === 'runtime_error'), 'sustained low FPS never evicts non-stall anomalies')
  // A severe stall still replaces the weakest retained stall.
  now += 200
  rec.frame(0.1, 750, now)
  const afterSpike = rec.anomalies.filter(a => a.kind === 'frame_stall')
  assert.equal(afterSpike.length, 40)
  assert.ok(afterSpike.some(a => a.detail.gapMs === 750), 'worst-N retention keeps the 750 ms spike')

  // Sliding 5 s burst cap holds strictly at <= 8 stalls across escalation, new firstUse, and cooldown expiry.
  rec.clear()
  clearBusy()
  now = 200_000
  for (let i = 0; i < 12; i++) {
    now += 350
    noteFirstUse(`burst-pipe-${i}`, now - 10)
    rec.frame(0.1, 160 + i * 250, now)
  }
  assert.equal(rec.anomalies.filter(a => a.kind === 'frame_stall').length, 8, 'sliding 5 s burst cap allows at most 8 stalls')
  // Advancing past 5 s from the oldest opens a new slot.
  now = 205_400
  rec.frame(0.1, 300, now)
  assert.equal(rec.anomalies.filter(a => a.kind === 'frame_stall').length, 9)

  // Cooldown uses the rAF clock consistently even if the second callback executes late on performance.now().
  rec.clear()
  clearBusy()
  now = 300_000
  rec.frame(0.1, 200, 300_000)
  now = 302_500 // wall clock jumped +2.5 s, but rAF timestamp is only +200 ms later
  rec.frame(0.1, 200, 300_200)
  assert.equal(rec.anomalies.filter(a => a.kind === 'frame_stall').length, 1, 'late callback for a +200 ms rAF stall stays suppressed')

  // Forty 200 ms firstUse stalls never discard a subsequent 3000 ms freeze.
  rec.clear()
  clearBusy()
  now = 400_000
  for (let i = 0; i < 40; i++) {
    now += 2100
    noteFirstUse(`fu-${i}`, now - 10)
    rec.frame(0.1, 200, now)
  }
  assert.equal(rec.anomalies.filter(a => a.kind === 'frame_stall').length, 40)
  now += 2100
  rec.frame(0.1, 3000, now)
  assert.ok(rec.anomalies.some(a => a.kind === 'frame_stall' && a.detail.gapMs === 3000), '3000 ms freeze beats 200 ms firstUse stalls')

  // Below the 40-stall quota, a stall in a full 120-entry buffer never evicts a runtime_error.
  rec.clear()
  clearBusy()
  now = 500_000
  for (let i = 0; i < 119; i++) rec.error(new Error(`err-${i}`), `src-${i}`)
  rec.frame(0.1, 200, now)
  assert.equal(rec.anomalies.length, 120)
  now += 2100
  rec.frame(0.1, 450, now)
  assert.equal(rec.anomalies.filter(a => a.kind === 'runtime_error').length, 119, 'frame_stall never evicts unrelated runtime_error')
  assert.ok(rec.anomalies.some(a => a.kind === 'frame_stall' && a.detail.gapMs === 450))
})

test('playCompilesStarted/Pending/Labels and post-cold_draw frame gaps appear in summary and meta (#1658/#1924)', async t => {
  const { createRenderPipelineAsync, markLoaderDismissed, getPipelineRegistrySnapshot } = await import('../page/pipeline-registry.ts')
  let now = 500
  t.mock.method(performance, 'now', () => now)
  const jobs = []
  const device = {
    createRenderPipelineAsync() {
      const job = Promise.withResolvers()
      jobs.push(job)
      return job.promise
    },
  }
  const { deps } = makeDeps()
  const perf = deps.perf()
  const rec = createRecorder({
    ...deps,
    perf: () => perf,
    pipelineRegistry: () => getPipelineRegistrySnapshot(device),
    latePipelineCompileCount: () => getPipelineRegistrySnapshot(device).latePipelineCompiles,
  })
  t.after(() => rec.dispose())

  // Behind-loader cold_draw is tracked in meta with behindLoader: true and excluded from in-play summary counts.
  now = 1000
  rec.event('cold_draw', { n: 2 })
  now = 1900
  rec.frame(0.1, 900, now)
  now = 2000
  rec.frame(0.1, 100, now)

  now = 5000
  markLoaderDismissed(device)
  // Start an 'idle'-phase compile after dismissal: latePipelineCompiles omits it, playCompilesStarted/Pending catches it.
  const idleDone = createRenderPipelineAsync(device, { label: 'idle-shader' }, { warmPhase: 'idle' })
  const midSnap = rec.snapshotSync()
  assert.equal(midSnap.summary.latePipelineCompiles, 0)
  assert.equal(midSnap.summary.playCompilesStarted, 1)
  assert.equal(midSnap.summary.playCompilesPending, 1)
  assert.equal(midSnap.meta.playCompilesStarted, 1)
  assert.equal(midSnap.meta.playCompilesPending, 1)
  assert.deepEqual(midSnap.meta.playCompileLabels, ['idle-shader'])

  jobs[0].resolve({})
  await idleDone

  // In-play cold_draw ignores delayed rAF timestamps preceding the event, then captures the next 2 post-event frames.
  now = 10_000
  rec.event('cold_draw', { pipeline: 'pieces fs_near_vel' })
  // Pre-event delayed rAF (now = 9_990 <= 10_000): must NOT consume one of the 2 post-event frames.
  rec.frame(0.1, 190, 9_990)
  now = 10_024
  rec.frame(0.024, 24, now)
  now = 10_119
  rec.frame(0.095, 95, now)
  now = 10_519
  rec.frame(0.1, 400, now)

  // In-play cold_draw ignores paused frames and measures the next two active frames.
  now = 12_000
  rec.event('cold_draw', { pipeline: 'husk-lit:1:0:0' })
  perf.paused = true
  now = 17_000
  rec.frame(0.1, 5000, now)
  perf.paused = false
  rec.probes.timing.pauseChanged(false, now)
  now = 17_591
  rec.frame(0.1, 591, now)
  now = 17_608
  rec.frame(0.017, 17, now)

  const snap = rec.snapshotSync()
  assert.equal(snap.summary.playCompilesStarted, 1)
  assert.equal(snap.summary.playCompilesPending, undefined)
  assert.equal(snap.meta.playCompilesPending, undefined)
  assert.equal(snap.summary.coldDraws, 2)
  assert.equal(snap.summary.worstColdDrawGapMs, 591)
  assert.equal(snap.meta.coldDrawGaps.length, 3)
  assert.deepEqual(
    snap.meta.coldDrawGaps.map(g => ({ pipeline: g.pipeline, maxGapMs: g.maxGapMs, frames: g.frames, behindLoader: Boolean(g.behindLoader) })),
    [
      { pipeline: 'march-shade #2', maxGapMs: 900, frames: 2, behindLoader: true },
      { pipeline: 'pieces fs_near_vel', maxGapMs: 95, frames: 2, behindLoader: false },
      { pipeline: 'husk-lit:1:0:0', maxGapMs: 591, frames: 2, behindLoader: false },
    ],
  )
})

/** A module with one export, `seven`, and no custom section. */
const TINY = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 127, 3, 2, 1, 0, 7, 9, 1, 5, 115, 101, 118, 101, 110, 0, 0, 10, 6, 1, 4, 0, 65, 7, 11])
// Long enough that the section's length takes more than one byte.
const STAMP = { rustc: 'rustc 1.2.3 (abc 2026-01-02)', wasmOpt: 'wasm-opt version 134', optFlags: `-O3 ${'--a-long-flag '.repeat(12).trim()}` }

test('a stamped core still runs, and tells its compiler, optimiser, size and hash (#1924)', async () => {
  const stamped = stampCore(TINY, STAMP)
  const { instance } = await WebAssembly.instantiate(stamped)
  assert.equal(instance.exports.seven(), 7)
  assert.deepEqual(readStamp(stamped), STAMP)
  assert.deepEqual(await coreBuildOf(stamped), { ...STAMP, bytes: stamped.length, sha256: createHash('sha256').update(stamped).digest('hex').slice(0, 12) })
  assert.deepEqual(readStamp(stampCore(TINY, { rustc: 'rustc 1', wasmOpt: null, optFlags: null })), { rustc: 'rustc 1', wasmOpt: null, optFlags: null })
})

test('a core with no stamp, or bytes that are no whole module, say nothing they do not know (#1924)', async () => {
  assert.equal(readStamp(TINY), null)
  assert.equal(readStamp(new TextEncoder().encode('<!doctype html>')), null)
  const stamped = stampCore(TINY, STAMP)
  for (let n = 0; n < stamped.length; n++) assert.equal(readStamp(stamped.subarray(0, n)), null, `cut to ${n} bytes`)
  for (const bad of [{ rustc: 7 }, { ...STAMP, wasmOpt: { foo: 12 } }, { ...STAMP, optFlags: 7 }, { ...STAMP, rustc: 'r'.repeat(301) }]) assert.equal(readStamp(stampCore(TINY, bad)), null, JSON.stringify(bad).slice(0, 60))
  const plain = await coreBuildOf(TINY)
  assert.deepEqual([plain.rustc, plain.wasmOpt, plain.optFlags, plain.bytes], [null, null, null, TINY.length])
})

test('the page reads the core it is served, or null (#1924)', async t => {
  const stamped = stampCore(TINY, STAMP)
  const asked = []
  let answer = () => new Response(stamped)
  t.mock.method(globalThis, 'fetch', async (url) => { asked.push(String(url)); return answer() })
  assert.equal((await loadCoreBuild()).rustc, STAMP.rustc)
  assert.ok(asked[0].endsWith('/page/core.wasm'), asked[0])
  answer = () => new Response('not here', { status: 404 })
  assert.equal(await loadCoreBuild(), null)
  answer = () => { throw new TypeError('offline') }
  assert.equal(await loadCoreBuild(), null)
})

test('a report carries meta.coreBuild, null where it cannot be had (#1924)', async () => {
  const build = await coreBuildOf(stampCore(TINY, STAMP))
  const reported = async (overrides) => {
    const env = makeDeps(overrides)
    const rec = createRecorder(env.deps)
    await new Promise((resolve) => setImmediate(resolve))
    const { meta } = rec.snapshotSync()
    rec.dispose()
    return meta.coreBuild
  }
  assert.deepEqual(await reported({ coreBuild: async () => build }), build)
  assert.equal(await reported({ coreBuild: async () => null }), null)
  assert.equal(await reported({ coreBuild: async () => { throw new Error('no core') } }), null)
  assert.equal(await reported({}), null)
})

test('the largest function is measured, so a build can refuse a swollen one (#1924)', () => {
  assert.equal(largestFunction(TINY), 4)
  assert.equal(largestFunction(stampCore(TINY, STAMP)), 4)
  assert.equal(largestFunction(TINY.subarray(0, 20)), 0)
})

test('a boot-recovery report waits for the core it names (#1924)', async t => {
  const build = await coreBuildOf(stampCore(TINY, STAMP))
  const storage = createMemStorage()
  storage.setItem(CRASH_STORAGE_KEY, JSON.stringify({
    v: 1, sessionId: 's-dead', release: 'prevsha', startedAt: Date.now() - 8000, at: Date.now() - 2000,
    uptimeS: 6, seq: 3, clean: false, mode: 'foot', pos: [1, 1, 1], cell: [10, 10, 10], street: 'Hyde St',
    ui: { settings: false, map: false, feedback: false, top: 'moving' },
    perf: { frameMs: 16, gpuMs: 4, scale: 1, graphics: 'high' },
    counts: { bodies: 0, debris: 0, loose: 0, fires: 0, smokeGrids: 0, smokeCells: 0, cars: 0, blasts: 0 },
    memory: { pageWasm: 1024, moverWasm: 1024, makerWasm: [], totalWasm: 2048 },
    events: [],
  }))
  const posted = []
  t.mock.method(globalThis, 'fetch', async (url, init) => { posted.push(JSON.parse(init.body)); return new Response('{}') })
  const env = makeDeps({ storage, endpointBase: '', deferPeriodic: false, coreBuild: () => new Promise((resolve) => setTimeout(() => resolve(build), 60)) })
  const rec = createRecorder(env.deps)
  for (let i = 0; i < 100 && !posted.length; i++) await new Promise((resolve) => setTimeout(resolve, 10))
  rec.dispose()
  assert.equal(posted[0]?.reason, 'unclean_exit')
  assert.deepEqual(posted[0].meta.coreBuild, build)
})

test('crash breadcrumb and memory probe include pagedWasm in totalWasm and native memory (#2114)', () => {
  const storage = createMemStorage()
  const pagedWasm = 96 << 20
  const pageWasm = 55 << 20
  const moverWasm = 78 << 20
  const makerWasm = [59 << 20, 59 << 20]
  const gpuBytes = 500 << 20
  const crashState = () => ({
    settingsOpen: false,
    feedbackOpen: false,
    debris: 0,
    smokeGrids: 0,
    smokeCells: 0,
    pageWasm,
    moverWasm,
    makerWasm,
    pagedWasm,
    gpu: { bufferBytes: 250 << 20, textureBytes: 250 << 20, totalBytes: gpuBytes, buffers: 100, textures: 50, peakBytes: gpuBytes },
  })
  const env = makeDeps({ storage, crashState })
  const rec = createRecorder(env.deps)
  rec.event('targets_grown', { from: [1652, 756], to: [880, 1528], refit: true })
  const raw = storage.getItem(CRASH_STORAGE_KEY)
  assert.ok(raw, 'breadcrumb written on targets_grown')
  const crumb = JSON.parse(raw)
  const expectedWasm = pageWasm + moverWasm + makerWasm[0] + makerWasm[1] + pagedWasm
  assert.equal(crumb.memory.pagedWasm, pagedWasm)
  assert.equal(crumb.memory.totalWasm, expectedWasm)
  rec.dispose()

  const anomalies = []
  const memProbe = createMemoryProbe({
    crashState,
    memoryBudgetBytes: 900 << 20,
    playerCell: () => [0, 0, 0],
    pushAnomaly: (kind, severity, summary, detail) => anomalies.push({ kind, severity, summary, detail }),
  })
  assert.equal(memProbe.readNativeBytes(), expectedWasm + gpuBytes)
  memProbe.checkPeriodic(1000)
  assert.equal(anomalies.length, 1, 'pagedWasm pushes combined memory past 85% budget threshold')
  assert.equal(anomalies[0].kind, 'memory_pressure')
  assert.equal(anomalies[0].detail.reason, 'wasm_gpu_budget')
})

const BUILT = new URL('../page/core.wasm', import.meta.url)
test('the built core names the compiler that made it (#1924)', { skip: !existsSync(BUILT) && 'page/core.wasm is not built' }, () => {
  const stamp = readStamp(readFileSync(BUILT))
  assert.match(stamp?.rustc ?? 'no stamp: rebuild with `npm --prefix engine run core`', /^rustc \d+\.\d+/)
  assert.equal(stamp.wasmOpt === null, stamp.optFlags === null, 'flags are named exactly when the optimiser ran')
})

test('release_gone probe cools down after same-pin or failed answers and detects a later pin change (#2264)', async () => {
  const relA = 'a'.repeat(64)
  const relB = 'b'.repeat(64)

  // 1. Same-pin answer cools down across repeated 200 ms failure samples, then detects a later pin change.
  let fails = 0
  let live = relA
  let probes = 0
  const envSame = makeDeps({
    release: async () => relA,
    liveRelease: async () => { probes++; return live },
    tileFails: () => fails,
    tileLastError: () => `/releases/${relA}/tiles/0/10_20.bay: 404`,
  })
  const recSame = createRecorder({ ...envSame.deps, autoAttach: false })
  await Promise.resolve()
  for (let i = 0; i < 10; i++) {
    fails = i + 1
    recSame.frame(0.016, 8.3, 1000 + i * 200)
    await new Promise((r) => setImmediate(r))
  }
  assert.equal(probes, 1, 'same-pin negative probe result must cool down instead of retrying every 200 ms')
  assert.equal(recSame.snapshotSync().anomalies.some((a) => a.detail.reason === 'release_gone'), false)

  // After the 30 s cooldown expires and the live pin advances, a new 404 probes again and tags release_gone.
  live = relB
  fails = 11
  recSame.frame(0.016, 8.3, 35_000)
  await new Promise((r) => setImmediate(r))
  assert.equal(probes, 2, 'probe runs again after cooldown expires')
  const detected = recSame.snapshotSync().anomalies.find((a) => a.kind === 'tile_load_failure' && a.detail.reason === 'release_gone')
  assert.ok(detected, 'later pin change is detected and tagged release_gone')
  assert.equal(detected.detail.liveRelease, relB)
  recSame.dispose()

  // 2. Rejected probe also cools down and recovers after cooldown expires.
  let errFails = 0
  let shouldReject = true
  let errProbes = 0
  const envErr = makeDeps({
    release: async () => relA,
    liveRelease: async () => {
      errProbes++
      if (shouldReject) throw new Error('network down')
      return relB
    },
    tileFails: () => errFails,
    tileLastError: () => `/releases/${relA}/tiles/0/10_20.bay: 404`,
  })
  const recErr = createRecorder({ ...envErr.deps, autoAttach: false })
  await Promise.resolve()
  for (let i = 0; i < 5; i++) {
    errFails = i + 1
    recErr.frame(0.016, 8.3, 1000 + i * 200)
    await new Promise((r) => setImmediate(r))
  }
  assert.equal(errProbes, 1, 'failed probe must cool down instead of retrying every 200 ms')

  shouldReject = false
  errFails = 6
  recErr.frame(0.016, 8.3, 35_000)
  await new Promise((r) => setImmediate(r))
  assert.equal(errProbes, 2, 'probe retries after cooldown once liveRelease recovers')
  const recovered = recErr.snapshotSync().anomalies.find((a) => a.kind === 'tile_load_failure' && a.detail.reason === 'release_gone')
  assert.ok(recovered, 'pin change detected after earlier failed probe cools down')
  assert.equal(recovered.detail.liveRelease, relB)
  recErr.dispose()
})

test('a mover answer\'s core-dropped seconds reach the next frame_stall even when the page cap did not trigger (#2268)', async () => {
  const { noteCoreDropped, coreDroppedWithin, resetCoreDropped } = await import('../page/core-dropped.ts')
  resetCoreDropped()
  const env = makeDeps()
  const basePerf = env.deps.perf
  const clock = 50_000
  env.deps.perf = () => { const d = coreDroppedWithin(250, clock); return { ...basePerf(), ...(d > 0 ? { droppedSeconds: d } : {}) } }
  const rec = createRecorder(env.deps)
  // The step answer says the core dropped 0.05 s (STEPS cap with many bodies awake); the page's own 0.1 s cap did not (dt 0.2 == gap).
  noteCoreDropped(undefined, clock - 100)
  noteCoreDropped(0, clock - 100)
  noteCoreDropped(0.05, clock - 100)
  rec.frame(0.2, 200, 10_000)
  const stalls = rec.anomalies.filter(a => a.kind === 'frame_stall')
  assert.equal(stalls.length, 1)
  assert.ok(stalls[0].detail.dropped_seconds >= 0.05, `dropped_seconds ${stalls[0].detail.dropped_seconds} carries the core's 0.05 s`)
  // A drop from long before the frame is not blamed on it.
  assert.equal(coreDroppedWithin(250, clock + 5000), 0)
  rec.dispose()
  resetCoreDropped()
})

test('frame_stall records dropped_seconds when world_dt is capped (#2268)', () => {
  let perfDropped
  const env = makeDeps()
  const basePerf = env.deps.perf
  env.deps.perf = () => ({ ...basePerf(), ...(perfDropped !== undefined ? { droppedSeconds: perfDropped } : {}) })
  const rec = createRecorder(env.deps)

  // 1. Frame clock capped dt at 0.1 s across a 250 ms stall -> 0.15 s dropped.
  let now = 10_000
  rec.frame(0.1, 250, now)
  let stalls = rec.anomalies.filter(a => a.kind === 'frame_stall')
  assert.equal(stalls.length, 1)
  assert.equal(stalls[0].detail.dropped_seconds, 0.15, '0.1 s frame cap over 250 ms stall drops 0.15 s')

  // 2. Tighter core world_dt cap (e.g. STEPS=3 / 0.025 s past MANY=48 awake) supplied via perf().droppedSeconds.
  perfDropped = 0.225
  now += 2500
  rec.frame(0.1, 250, now)
  stalls = rec.anomalies.filter(a => a.kind === 'frame_stall')
  assert.equal(stalls.length, 2)
  assert.equal(stalls[1].detail.dropped_seconds, 0.225, 'tighter core cap droppedSeconds is preserved')

  // 3. Uncapped step (dt == gap / 1000, no perf droppedSeconds) omits dropped_seconds.
  perfDropped = undefined
  now += 2500
  rec.frame(0.2, 200, now)
  stalls = rec.anomalies.filter(a => a.kind === 'frame_stall')
  assert.equal(stalls.length, 3)
  assert.equal(stalls[2].detail.dropped_seconds, undefined, 'uncapped stall omits dropped_seconds')

  rec.dispose()
})

test('createHudProbe.scheduleCheck defers DOM layout audits to requestIdleCallback headroom (#2855)', () => {
  const origDoc = globalThis.document
  const origRic = globalThis.requestIdleCallback
  const origCic = globalThis.cancelIdleCallback
  let queryCalls = 0
  const queued = []
  const cancelled = []
  let nextId = 1
  try {
    globalThis.document = {
      hidden: false,
      documentElement: { classList: { contains: () => false }, style: { getPropertyValue: () => '' } },
      body: { append() {} },
      getElementById: () => null,
      querySelectorAll: () => { queryCalls++; return [] },
      createElement: () => ({ setAttribute() {}, style: {}, isConnected: true, remove() {} }),
    }
    globalThis.requestIdleCallback = (cb) => {
      const id = nextId++
      queued.push({ id, cb })
      return id
    }
    globalThis.cancelIdleCallback = (id) => { cancelled.push(id) }

    const hud = createHudProbe({
      perf: () => ({ frameMs: 16, gpuMs: 4, cpuMs: 2, scale: 1, bodies: 0, loose: 0, burning: 0, resting: false, paused: false, mapOpen: false, firstStill: false }),
      isEnabled: () => true,
      isActivePage: () => true,
      playerCell: () => [0, 0, 0],
      pushAnomaly: () => false,
      windowTarget: createFakeEventTarget(),
    })
    hud.attach()
    hud.scheduleCheck()
    hud.scheduleCheck() // coalesces while idle callback is pending
    assert.equal(queued.length, 1, 'scheduleCheck queues one requestIdleCallback')
    assert.equal(queryCalls, 0, 'no synchronous DOM query before idle callback fires')

    // Busy frame (< 8 ms headroom, not timed out) reschedules instead of auditing mid-frame.
    queued.shift().cb({ timeRemaining: () => 2, didTimeout: false })
    assert.equal(queryCalls, 0, 'busy idle slice defers DOM layout audit')
    assert.equal(queued.length, 1, 'rescheduled for next idle slice')

    // Idle headroom >= 8 ms runs the audit once.
    const origGCS = globalThis.getComputedStyle
    const origW = globalThis.innerWidth
    const origH = globalThis.innerHeight
    globalThis.getComputedStyle = () => ({ getPropertyValue: () => '', paddingTop: '0px', paddingRight: '0px', paddingBottom: '0px', paddingLeft: '0px' })
    globalThis.innerWidth = 1280
    globalThis.innerHeight = 720
    try {
      queued.shift().cb({ timeRemaining: () => 12, didTimeout: false })
      assert.equal(queryCalls, 1, 'idle slice with >= 8 ms headroom executes DOM audit')
    } finally {
      globalThis.getComputedStyle = origGCS
      globalThis.innerWidth = origW
      globalThis.innerHeight = origH
    }

    // Disposing cancels any pending idle callback.
    hud.scheduleCheck()
    assert.equal(queued.length, 1)
    const pendingId = queued[0].id
    hud.dispose()
    assert.deepEqual(cancelled, [pendingId], 'dispose cancels pending idle audit callback')
  } finally {
    globalThis.document = origDoc
    if (origRic === undefined) delete globalThis.requestIdleCallback; else globalThis.requestIdleCallback = origRic
    if (origCic === undefined) delete globalThis.cancelIdleCallback; else globalThis.cancelIdleCallback = origCic
  }
})
