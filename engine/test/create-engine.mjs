// Automated verification for Wave 3A (#1506):
//   - `createEngine(config)` + `engine.use(...)` plugin lifecycle (`engine/runtime/create-engine.ts`):
//     topological + priority plugin ordering, reverse teardown, async boot rollback, mid-boot teardown,
//     AppHsm pause/modal/opaque/suspended integration, SimClock fixed-timestep accumulator & slow-mo,
//     pluggable weather adapter resolution, scheduler auto-suspend/resume, and barrel exports (`index.ts`).
//
//   node engine/test/create-engine.mjs

import assert from 'node:assert/strict'
import {
  ACTIVITY_PRESETS,
  PLACE_MANIFEST_SCHEMA_VERSION,
  PlaceManifestError,
  createAppHsm,
  createEngine,
  createSimClock,
  createWeatherAdapterRegistry,
  getActiveAppHsm,
  getActiveSimClock,
  setActiveAppHsm,
  setActiveSimClock,
} from '../runtime/index.ts'

const failures = []
let checks = 0
const check = async (what, fn) => {
  checks++
  try {
    await fn()
    console.log(`  ok   ${what}`)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.log(`  FAIL ${what}: ${msg}`)
    failures.push(what)
  }
}

function makePlace(overrides = {}) {
  return {
    schemaVersion: PLACE_MANIFEST_SCHEMA_VERSION,
    id: 'test-corridor',
    name: 'Test Corridor',
    shape: 'corridor',
    corridor: {
      centerline: [[0, 0], [1000, 0]],
      playableHalfWidthM: 120,
      vistaRadiusM: 10_000,
    },
    origin: {
      local: [0, 0, 0],
      geo: { lat: 47.3769, lon: 8.5417, elevationM: 408 },
      projection: { kind: 'local-tangent', datum: 'WGS84' },
      cellSizeM: 0.1,
    },
    timezone: 'Europe/Zurich',
    weather: { kind: 'static', condition: 'clear', hour: 11 },
    drivingSide: 'right',
    speedUnit: 'kmh',
    naturalBiome: 'alpine-valley',
    builtBiome: 'alpine-town',
    activityProfile: { ...ACTIVITY_PRESETS.town, loops: [...ACTIVITY_PRESETS.town.loops] },
    packs: {
      world: { uri: 'packs/world.bin' },
    },
    ...overrides,
  }
}

function makeMockScheduler() {
  let nextId = 1
  let now = 0
  const pending = new Map()
  return {
    scheduler: {
      requestFrame(cb) {
        const id = nextId++
        pending.set(id, cb)
        return id
      },
      cancelFrame(handle) {
        pending.delete(handle)
      },
      nowMs: () => now,
    },
    get pendingCount() {
      return pending.size
    },
    stepMs(deltaMs) {
      now += deltaMs
      const entries = [...pending.entries()]
      pending.clear()
      for (const [, cb] of entries) cb(now)
    },
  }
}

await check('executes boot -> fixedUpdate -> frame -> render -> teardown in deterministic topological + priority order', async () => {
  const events = []
  const engine = createEngine({
    place: makePlace(),
    hsm: { host: null, attach: false },
    fixedDt: 0.02,
    services: { label: 'typed-svc' },
  })

  // `render-ui` has lower `order` (-10) than `world` (10), but explicitly requires `world`:
  // topological sort must boot `world` before `render-ui`, and tear down in exact reverse order.
  const chained = engine
    .use({
      id: 'render-ui',
      order: -10,
      requires: ['world'],
      boot: (ctx) => {
        assert.equal(ctx.services.label, 'typed-svc')
        assert.equal(ctx.place?.id, 'test-corridor')
        events.push('boot:render-ui')
      },
      fixedUpdate: (_ctx, s) => events.push(`fixed:render-ui:${s.stepIndex}/${s.stepCount}`),
      frame: (_ctx, f) => events.push(`frame:render-ui:${f.frameIndex}`),
      render: (_ctx, r) => events.push(`render:render-ui:${r.frameIndex}`),
      teardown: () => { events.push('teardown:render-ui') },
    })
    .use({
      id: 'input',
      order: -20,
      boot: () => { events.push('boot:input') },
      fixedUpdate: (_ctx, s) => events.push(`fixed:input:${s.stepIndex}/${s.stepCount}`),
      frame: (_ctx, f) => events.push(`frame:input:${f.frameIndex}`),
      render: (_ctx, r) => events.push(`render:input:${r.frameIndex}`),
      teardown: () => { events.push('teardown:input') },
    })
    .use({
      id: 'world',
      order: 10,
      boot: async () => {
        await Promise.resolve()
        events.push('boot:world')
      },
      fixedUpdate: (_ctx, s) => events.push(`fixed:world:${s.stepIndex}/${s.stepCount}`),
      frame: (_ctx, f) => events.push(`frame:world:${f.frameIndex}`),
      render: (_ctx, r) => events.push(`render:world:${r.frameIndex}`),
      teardown: async () => {
        await Promise.resolve()
        events.push('teardown:world')
      },
    })

  assert.equal(chained, engine)
  assert.equal(engine.state, 'idle')
  assert.equal(engine.hasPlugin('world'), true)
  assert.equal(engine.hasPlugin('missing'), false)

  await engine.boot()
  assert.equal(engine.state, 'running')

  const res = engine.tick(0.04) // exactly 2 fixed steps of 0.02 s
  assert.equal(res.executed, true)
  assert.equal(res.fixedSteps, 2)
  assert.equal(res.rendered, true)
  assert.equal(res.frameIndex, 1)

  await engine.teardown()
  assert.equal(engine.state, 'stopped')

  // Expected topological + order sequence: input (-20), world (10), render-ui (requires world)
  assert.deepEqual(events, [
    'boot:input',
    'boot:world',
    'boot:render-ui',
    'fixed:input:0/2',
    'fixed:world:0/2',
    'fixed:render-ui:0/2',
    'fixed:input:1/2',
    'fixed:world:1/2',
    'fixed:render-ui:1/2',
    'frame:input:1',
    'frame:world:1',
    'frame:render-ui:1',
    'render:input:1',
    'render:world:1',
    'render:render-ui:1',
    'teardown:render-ui',
    'teardown:world',
    'teardown:input',
  ])
})

await check('supports place-free sandbox engines and resolves static/custom/explicit weather adapters', async () => {
  // Place-free (Canary 1 sandbox pattern)
  const sandbox = createEngine({ hsm: { host: null, attach: false } })
  assert.equal(sandbox.place, null)
  assert.equal(sandbox.weather, null)
  await sandbox.boot()
  assert.equal(sandbox.tick(0.016).executed, true)
  await sandbox.teardown()

  // Static weather auto-resolved from PlaceManifest
  const staticEngine = createEngine({
    place: makePlace({ weather: { kind: 'static', condition: 'snow', temperatureC: -3 } }),
    hsm: { host: null, attach: false },
  })
  assert.ok(staticEngine.weather)
  const obs1 = await staticEngine.weather.fetch({
    placeId: 'test-corridor',
    lat: 47.37,
    lon: 8.54,
    timezone: 'Europe/Zurich',
    nowMs: 1000,
  })
  assert.equal(obs1.condition, 'snow')
  assert.equal(obs1.temperatureC, -3)
  await staticEngine.teardown()

  // Custom weather resolved from WeatherAdapterRegistry
  const customAdapter = {
    id: 'met-office',
    async fetch(q) {
      return { condition: 'rain', observedAtMs: q.nowMs, source: 'met-office' }
    },
  }
  const registry = createWeatherAdapterRegistry([customAdapter])
  const customEngine = createEngine({
    place: makePlace({ weather: { kind: 'custom', adapterId: 'met-office', fallback: 'overcast' } }),
    weatherRegistry: registry,
    hsm: { host: null, attach: false },
  })
  assert.equal(customEngine.weather, customAdapter)
  await customEngine.teardown()

  // Missing custom adapter throws consistently both with an explicit registry and with no registry
  assert.throws(
    () => createEngine({
      place: makePlace({ weather: { kind: 'custom', adapterId: 'unknown-provider', fallback: 'clear' } }),
      weatherRegistry: registry,
      hsm: { host: null, attach: false },
    }),
    /unknown-provider/,
  )
  assert.throws(
    () => createEngine({
      place: makePlace({ weather: { kind: 'custom', adapterId: 'unwired-provider', fallback: 'clear' } }),
      hsm: { host: null, attach: false },
    }),
    /unwired-provider/,
  )
})

await check('rejects invalid engine config, bad plugin specs, duplicate/post-boot use, missing deps, and cycles', async () => {
  assert.throws(() => createEngine({ place: { invalid: true } }), PlaceManifestError)
  assert.throws(() => createEngine({ fixedDt: 0 }), /fixedDt/)
  assert.throws(() => createEngine({ fixedDt: Number.NaN }), /fixedDt/)
  assert.throws(() => createEngine({ maxFixedSubsteps: 0 }), /maxFixedSubsteps/)
  assert.throws(() => createEngine({ maxFixedSubsteps: 1.5 }), /maxFixedSubsteps/)

  const e1 = createEngine({ hsm: { host: null, attach: false } })
  assert.throws(() => e1.use({ id: '' }), /non-empty/)
  assert.throws(() => e1.use({ id: 'a', order: Number.NaN }), /finite/)
  assert.throws(() => e1.use({ id: 'self', requires: ['self'] }), /require itself/)
  e1.use({ id: 'dup' })
  assert.throws(() => e1.use({ id: 'dup' }), /duplicate/)
  assert.throws(() => e1.tick(0.016), /state "running"/)
  await e1.boot()
  assert.throws(() => e1.use({ id: 'late' }), /state is "running"/)
  await assert.rejects(() => e1.boot(), /state "running"/)
  await e1.teardown()

  // Missing dependency
  const eMissing = createEngine({ hsm: { host: null, attach: false } })
  eMissing.use({ id: 'needs-physics', requires: ['physics'] })
  await assert.rejects(() => eMissing.boot(), /missing plugin "physics"/)
  assert.equal(eMissing.state, 'failed')

  // Circular dependency
  const eCycle = createEngine({ hsm: { host: null, attach: false } })
  eCycle.use({ id: 'alpha', requires: ['beta'] }).use({ id: 'beta', requires: ['alpha'] })
  await assert.rejects(() => eCycle.boot(), /circular plugin dependency/)
  assert.equal(eCycle.state, 'failed')
})

await check('rolls back already-booted plugins in reverse order when async boot fails or teardown interrupts boot', async () => {
  const log = []
  const engine = createEngine({ hsm: { host: null, attach: false } })
  engine
    .use({
      id: 'first',
      boot: () => { log.push('boot:first') },
      teardown: () => { log.push('teardown:first') },
    })
    .use({
      id: 'second',
      boot: async () => {
        await Promise.resolve()
        log.push('boot:second')
      },
      teardown: () => { log.push('teardown:second') },
    })
    .use({
      id: 'third',
      boot: async () => {
        await Promise.resolve()
        log.push('boot:third:throw')
        throw new Error('third boom')
      },
      teardown: () => { log.push('teardown:third') },
    })

  await assert.rejects(() => engine.boot(), /third boom/)
  assert.equal(engine.state, 'failed')
  assert.deepEqual(log, ['boot:first', 'boot:second', 'boot:third:throw', 'teardown:second', 'teardown:first'])

  // Mid-boot teardown cancels remaining plugins and tears down already-booted plugins
  const midLog = []
  let releaseSecond
  const secondGate = new Promise((resolve) => { releaseSecond = resolve })
  const e2 = createEngine({ hsm: { host: null, attach: false } })
  e2.use({
    id: 'one',
    boot: () => { midLog.push('boot:one') },
    teardown: () => { midLog.push('teardown:one') },
  })
    .use({
      id: 'two',
      boot: async () => {
        midLog.push('boot:two:start')
        await secondGate
        midLog.push('boot:two:end')
      },
      teardown: () => { midLog.push('teardown:two') },
    })
    .use({
      id: 'three',
      boot: () => { midLog.push('boot:three') },
      teardown: () => { midLog.push('teardown:three') },
    })

  const bootP = e2.boot()
  await Promise.resolve()
  const tdP = e2.teardown()
  // Cancels immediately without deadlocking on the pending boot hook; already-booted plugin `one` rolls back.
  await assert.rejects(() => bootP, /teardown\(\) was called during boot/)
  await tdP
  releaseSecond()
  assert.equal(e2.state, 'stopped')
  assert.deepEqual(midLog, ['boot:one', 'boot:two:start', 'teardown:one'])
})

await check('composes AppHsm pause/opaque/suspended states with SimClock accumulator and slow-mo channels', async () => {
  let fixedCount = 0
  let frameCount = 0
  let renderCount = 0
  let lastFixedSimTime = 0
  let openOpaqueOnNextFrame = false

  const hsm = createAppHsm({ host: null, attach: false })
  const clock = createSimClock({ maxDt: 0.1, epochSec: 1000 })
  const engine = createEngine({
    hsm,
    clock,
    fixedDt: 0.02,
    maxFixedSubsteps: 3,
  })

  engine.use({
    id: 'probe',
    fixedUpdate: (_ctx, s) => {
      fixedCount++
      assert.ok(s.simTime > lastFixedSimTime)
      lastFixedSimTime = s.simTime
    },
    frame: (ctx) => {
      frameCount++
      if (openOpaqueOnNextFrame) {
        openOpaqueOnNextFrame = false
        ctx.hsm.pushModal({ id: 'map', kind: 'overlay', opaque: true })
      }
    },
    render: () => {
      renderCount++
    },
  })

  await engine.boot()

  // Accumulator partial step: 0.01 < 0.02 => 0 fixed steps, alpha = 0.5
  let r = engine.tick(0.01)
  assert.equal(r.fixedSteps, 0)
  assert.ok(Math.abs(r.alpha - 0.5) < 1e-9)
  assert.equal(fixedCount, 0)
  assert.equal(frameCount, 1)
  assert.equal(renderCount, 1)

  // Another 0.015 => 0.025 total => 1 fixed step, alpha = 0.25
  r = engine.tick(0.015)
  assert.equal(r.fixedSteps, 1)
  assert.ok(Math.abs(r.alpha - 0.25) < 1e-9)
  assert.equal(fixedCount, 1)

  // Spiral-of-death cap: rawDt = 0.5 clamps via SimClock maxDt=0.1, then caps at maxFixedSubsteps=3
  r = engine.tick(0.5)
  assert.equal(r.rawDt, 0.1)
  assert.equal(r.fixedSteps, 3)
  assert.equal(fixedCount, 4)

  // Slow-mo rate channel (0.25x): rawDt=0.04 => dt=0.01 => 0 fixed steps (accumulator goes 0 -> 0.01)
  clock.setRate('spell', 0.25)
  r = engine.tick(0.04)
  assert.equal(r.rawDt, 0.04)
  assert.ok(Math.abs(r.dt - 0.01) < 1e-9)
  assert.equal(r.fixedSteps, 0)
  clock.setRate('spell', 1)

  // Menu pause modal: sim pauses (dt=0, 0 fixed steps, accumulator preserved), frame & render still run
  const simBeforePause = clock.simTime
  const popSettings = hsm.pushModal({ id: 'settings', kind: 'settings', pausesSim: true })
  assert.equal(clock.paused, true)
  r = engine.tick(0.05)
  assert.equal(r.executed, true)
  assert.equal(r.simPaused, true)
  assert.equal(r.dt, 0)
  assert.equal(r.fixedSteps, 0)
  assert.equal(r.rendered, true)
  assert.equal(clock.simTime, simBeforePause)
  popSettings()
  assert.equal(clock.paused, false)

  // Mid-frame opaque modal skips render on the exact same tick
  openOpaqueOnNextFrame = true
  const rendersBefore = renderCount
  r = engine.tick(0.01)
  assert.equal(r.executed, true)
  assert.equal(r.rendered, false)
  assert.equal(r.renderPaused, true)
  assert.equal(renderCount, rendersBefore)
  hsm.popModal('map')

  // Frame-suspended (App Shell suspended or GPU lost): skips fixed, frame, and render completely
  hsm.setPauseReason('shell', true)
  const framesBeforeSuspend = frameCount
  r = engine.tick(0.05)
  assert.equal(r.executed, false)
  assert.equal(r.skipReason, 'frame-suspended')
  assert.equal(frameCount, framesBeforeSuspend)
  hsm.setPauseReason('shell', false)

  // Caller-owned HSM is NOT destroyed when engine tears down
  await engine.teardown()
  hsm.setPauseReason('manual', true)
  assert.equal(hsm.renderPaused, true)
  hsm.destroy()
})

await check('scheduler start/stop auto-suspends on frameSuspended and reports loop errors via onError', async () => {
  const mock = makeMockScheduler()
  const ticks = []
  let shouldThrow = false
  const caught = []

  const engine = createEngine({
    hsm: { host: null, attach: false },
    scheduler: mock.scheduler,
    fixedDt: 0.02,
    onError: (err, phase) => caught.push({ err, phase }),
  })
  engine.use({
    id: 'counter',
    frame: (_ctx, f) => {
      if (shouldThrow) throw new Error('render-loop crash')
      ticks.push({ frameIndex: f.frameIndex, rawDt: f.rawDt })
    },
  })

  await engine.boot()
  engine.start()
  assert.equal(engine.loopActive, true)
  assert.equal(mock.pendingCount, 1)

  mock.stepMs(100) // first frame initializes baseline -> rawDt = 0
  mock.stepMs(20)  // second frame -> rawDt = 0.02
  assert.equal(ticks.length, 2)
  assert.equal(ticks[0].rawDt, 0)
  assert.ok(Math.abs(ticks[1].rawDt - 0.02) < 1e-9)

  // Suspending frame cancels pending rAF; resuming schedules again without a huge dt spike
  engine.hsm.setPauseReason('shell', true)
  assert.equal(mock.pendingCount, 0)
  mock.stepMs(5000)
  assert.equal(ticks.length, 2)

  engine.hsm.setPauseReason('shell', false)
  assert.equal(mock.pendingCount, 1)
  mock.stepMs(16) // first frame after resume resets baseline -> rawDt = 0 (not 5.016 s!)
  assert.equal(ticks.length, 3)
  assert.equal(ticks[2].rawDt, 0)

  // Frame-loop exception stops loop and invokes onError instead of silently swallowing
  shouldThrow = true
  mock.stepMs(16)
  assert.equal(caught.length, 1)
  assert.equal(caught[0].phase, 'frame-loop')
  assert.equal(engine.loopActive, false)
  assert.equal(mock.pendingCount, 0)

  await engine.teardown()
})

await check('teardown is idempotent, runs every remaining plugin on error, and preserves shared external clock & optional globals', async () => {
  let externalSec = 500
  const sharedClock = createSimClock()
  sharedClock.setShared(true, () => externalSec)

  const torn = []
  const prevHsm = getActiveAppHsm()
  const prevClock = getActiveSimClock()
  try {
    const engine = createEngine({
      hsm: { host: null, attach: false },
      clock: sharedClock,
      registerActiveGlobals: true,
    })
    engine
      .use({
        id: 'p1',
        teardown: () => {
          torn.push('p1')
          throw new Error('err-p1')
        },
      })
      .use({
        id: 'p2',
        teardown: () => {
          torn.push('p2')
          throw new Error('err-p2')
        },
      })

    await engine.boot()
    assert.equal(getActiveAppHsm(), engine.hsm)
    assert.equal(getActiveSimClock(), sharedClock)
    assert.equal(engine.hsm.shared, true)
    assert.equal(engine.clock.worldTime, 500)
    externalSec = 512.5
    assert.equal(engine.clock.worldTime, 512.5)

    const snap = engine.snapshot()
    assert.equal(snap.state, 'running')
    assert.deepEqual(snap.bootedPlugins, ['p1', 'p2'])

    await assert.rejects(
      () => engine.teardown(),
      (err) => err instanceof AggregateError && err.errors.length === 2,
    )
    assert.deepEqual(torn, ['p2', 'p1'])
    assert.equal(engine.state, 'stopped')
    // Active globals are restored to previous instances on teardown
    assert.equal(getActiveAppHsm(), prevHsm)
    assert.equal(getActiveSimClock(), prevClock)

    // Second teardown is idempotent no-op
    await engine.teardown()
    assert.deepEqual(torn, ['p2', 'p1'])

    // Failed boot also restores active globals
    const failing = createEngine({
      hsm: { host: null, attach: false },
      registerActiveGlobals: true,
    })
    failing.use({
      id: 'bad-boot',
      boot: () => { throw new Error('boot crash') },
    })
    await assert.rejects(() => failing.boot(), /boot crash/)
    assert.equal(getActiveAppHsm(), prevHsm)
    assert.equal(getActiveSimClock(), prevClock)
  } finally {
    setActiveAppHsm(prevHsm)
    setActiveSimClock(prevClock)
  }
})

await check('regression: sync & awaited teardown inside boot hooks, concurrent boot-teardown error sharing, and class plugin #private fields', async () => {
  // 1. First sync boot hook calling teardown() must never leave engine running
  const syncLog = []
  const eSync = createEngine({ hsm: { host: null, attach: false } })
  eSync
    .use({
      id: 'first-sync',
      boot: (ctx) => {
        syncLog.push('boot:first-sync')
        void ctx.engine.teardown()
      },
      teardown: () => { syncLog.push('teardown:first-sync') },
    })
    .use({
      id: 'second-never',
      boot: () => { syncLog.push('boot:second-never') },
    })
  await assert.rejects(() => eSync.boot(), /teardown\(\) was called during boot/)
  assert.equal(eSync.state, 'stopped')
  assert.deepEqual(syncLog, ['boot:first-sync', 'teardown:first-sync'])

  // 2. Async boot hook awaiting ctx.engine.teardown() must NOT deadlock
  const asyncLog = []
  const eAsync = createEngine({ hsm: { host: null, attach: false } })
  eAsync
    .use({
      id: 'booted-before',
      boot: () => { asyncLog.push('boot:booted-before') },
      teardown: () => { asyncLog.push('teardown:booted-before') },
    })
    .use({
      id: 'self-cancel',
      boot: async (ctx) => {
        asyncLog.push('boot:self-cancel:before-teardown')
        await ctx.engine.teardown()
        asyncLog.push('boot:self-cancel:after-teardown')
      },
    })
  await assert.rejects(() => eAsync.boot(), /teardown\(\) was called during boot/)
  assert.equal(eAsync.state, 'stopped')
  assert.deepEqual(asyncLog, ['boot:booted-before', 'boot:self-cancel:before-teardown', 'teardown:booted-before', 'boot:self-cancel:after-teardown'])

  // 3. Two concurrent teardown() callers during boot both receive rollback failure
  let releasePending
  const pendingGate = new Promise((resolve) => { releasePending = resolve })
  const eConcurrent = createEngine({ hsm: { host: null, attach: false } })
  eConcurrent
    .use({
      id: 'rb-fail',
      boot: () => {},
      teardown: () => { throw new Error('rollback boom') },
    })
    .use({
      id: 'slow',
      boot: async () => { await pendingGate },
    })
  const bootP = eConcurrent.boot()
  await Promise.resolve()
  const td1 = eConcurrent.teardown()
  const td2 = eConcurrent.teardown()
  assert.equal(td1, td2)
  releasePending()
  await assert.rejects(() => bootP, /teardown\(\) was called during boot/)
  await assert.rejects(() => td1, /rollback boom/)
  await assert.rejects(() => td2, /rollback boom/)
  assert.equal(eConcurrent.state, 'stopped')

  // 4. Class plugin with #private fields preserves receiver `this` in fixedUpdate, frame, render
  class PrivateFieldPlugin {
    id = 'class-plugin'
    #fixed = 0
    #frames = 0
    #renders = 0
    fixedUpdate() { this.#fixed++ }
    frame() { this.#frames++ }
    render() { this.#renders++ }
    counts() { return { fixed: this.#fixed, frames: this.#frames, renders: this.#renders } }
  }
  const clsPlugin = new PrivateFieldPlugin()
  const eCls = createEngine({ hsm: { host: null, attach: false }, fixedDt: 0.02 })
  eCls.use(clsPlugin)
  await eCls.boot()
  eCls.tick(0.02)
  assert.deepEqual(clsPlugin.counts(), { fixed: 1, frames: 1, renders: 1 })
  await eCls.teardown()
})

await check('regression: mid-tick teardown stops subsequent hooks, mid-fixed suspend stops substeps/frame, and throwing fixed hook drops leftover accumulator', async () => {
  // 1. Teardown inside frame hook stops subsequent frame & render hooks
  const postTeardownCalls = []
  let tdPromise = null
  const eFrameTd = createEngine({ hsm: { host: null, attach: false } })
  eFrameTd
    .use({
      id: 'stopper',
      frame: (ctx) => {
        postTeardownCalls.push('stopper:frame')
        tdPromise = ctx.engine.teardown()
      },
      render: () => { postTeardownCalls.push('stopper:render') },
    })
    .use({
      id: 'follower',
      frame: () => { postTeardownCalls.push('follower:frame') },
      render: () => { postTeardownCalls.push('follower:render') },
    })
  await eFrameTd.boot()
  const tdTick = eFrameTd.tick(0.016)
  await tdPromise
  assert.equal(tdTick.rendered, false)
  assert.deepEqual(postTeardownCalls, ['stopper:frame'])

  // 2. Suspending HSM inside first fixedUpdate substep stops remaining substeps and frame/render
  let substepsRan = 0
  let framesRan = 0
  const eSub = createEngine({ hsm: { host: null, attach: false }, fixedDt: 0.02, maxFixedSubsteps: 4 })
  eSub.use({
    id: 'suspender',
    fixedUpdate: (ctx) => {
      substepsRan++
      ctx.hsm.setPauseReason('shell', true)
    },
    frame: () => { framesRan++ },
  })
  await eSub.boot()
  const subRes = eSub.tick(0.06) // would plan 3 substeps, must stop after 1
  assert.equal(substepsRan, 1)
  assert.equal(subRes.fixedSteps, 1)
  assert.equal(framesRan, 0)
  assert.equal(subRes.rendered, false)
  await eSub.teardown()

  // 3. Throwing fixedUpdate hook clears remaining accumulator so subsequent tick(0) has alpha === 0
  let boom = true
  let ranAfterBoom = 0
  const eThrow = createEngine({ hsm: { host: null, attach: false }, fixedDt: 0.02, maxFixedSubsteps: 4 })
  eThrow.use({
    id: 'faulty',
    fixedUpdate: () => {
      if (boom) {
        boom = false
        throw new Error('fixed step fault')
      }
      ranAfterBoom++
    },
  })
  await eThrow.boot()
  assert.throws(() => eThrow.tick(0.06), /fixed step fault/)
  const afterRes = eThrow.tick(0)
  assert.equal(afterRes.fixedSteps, 0)
  assert.equal(afterRes.alpha, 0)
  assert.equal(ranAfterBoom, 0)
  await eThrow.teardown()
})

await check('regression (CodeRabbit): live HSM reconcile, out-of-order globals stack, late async boot cleanup, throwing hook getter rollback, per-hook suspend guard, and reentrant teardown', async () => {
  // 1. Earlier HSM subscriber clearing `shell` synchronously must not leave stale suspended state
  const sharedHsm = createAppHsm({ host: null, attach: false })
  let autoCleared = false
  const preUnsub = sharedHsm.subscribe((snap) => {
    if (snap.pause.reasons.includes('shell') && !autoCleared) {
      autoCleared = true
      sharedHsm.setPauseReason('shell', false)
    }
  })
  const mockSched = makeMockScheduler()
  const eReconcile = createEngine({ hsm: sharedHsm, scheduler: mockSched.scheduler })
  await eReconcile.boot()
  eReconcile.start()
  assert.equal(mockSched.pendingCount, 1)
  sharedHsm.setPauseReason('shell', true)
  assert.equal(sharedHsm.frameSuspended, false)
  assert.equal(eReconcile.clock.paused, false)
  assert.equal(mockSched.pendingCount, 1)
  await eReconcile.teardown()
  preUnsub()
  sharedHsm.destroy()

  // 2. Out-of-order teardown of overlapping `registerActiveGlobals` engines never restores a stopped engine
  const baseHsm = getActiveAppHsm()
  const baseClock = getActiveSimClock()
  try {
    const eA = createEngine({ hsm: { host: null, attach: false }, registerActiveGlobals: true })
    const eB = createEngine({ hsm: { host: null, attach: false }, registerActiveGlobals: true })
    await eA.boot()
    await eB.boot()
    assert.equal(getActiveAppHsm(), eB.hsm)
    await eA.teardown()
    assert.equal(getActiveAppHsm(), eB.hsm)
    await eB.teardown()
    assert.equal(getActiveAppHsm(), baseHsm)
    assert.equal(getActiveSimClock(), baseClock)
  } finally {
    setActiveAppHsm(baseHsm)
    setActiveSimClock(baseClock)
  }

  // 3. Cancelled async boot hook receives AbortSignal and late resource acquisition is cleaned up
  const extHsm = createAppHsm({ host: null, attach: false })
  let lateUnsubCalls = 0
  let releaseLateBoot
  const lateGate = new Promise((resolve) => { releaseLateBoot = resolve })
  let observedAbort = false
  let unsubLate = null
  const eLate = createEngine({ hsm: extHsm })
  eLate.use({
    id: 'late-subscriber',
    boot: async (ctx) => {
      await lateGate
      observedAbort = ctx.signal.aborted
      // Simulate a hook that still subscribes to caller-owned HSM after cancellation
      unsubLate = ctx.hsm.subscribe(() => {})
    },
    teardown: () => {
      if (unsubLate) {
        unsubLate()
        unsubLate = null
        lateUnsubCalls++
      }
    },
  })
  const lateBootP = eLate.boot()
  await Promise.resolve()
  await eLate.teardown()
  await assert.rejects(() => lateBootP, /teardown\(\) was called during boot/)
  releaseLateBoot()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(observedAbort, true)
  assert.equal(lateUnsubCalls, 1)
  extHsm.destroy()

  // 4. Throwing plugin hook getter during boot rolls back completed plugins and reaches terminal state
  const getterLog = []
  const eGetter = createEngine({ hsm: { host: null, attach: false } })
  eGetter
    .use({
      id: 'ok-plugin',
      boot: () => { getterLog.push('boot:ok') },
      teardown: () => { getterLog.push('teardown:ok') },
    })
    .use({
      id: 'bad-getter',
      boot: () => { getterLog.push('boot:bad-getter') },
      get frame() { throw new Error('getter boom') },
      teardown: () => { getterLog.push('teardown:bad-getter') },
    })
  await assert.rejects(() => eGetter.boot(), /getter boom/)
  assert.equal(eGetter.state, 'failed')
  assert.deepEqual(getterLog, ['boot:ok', 'boot:bad-getter', 'teardown:bad-getter', 'teardown:ok'])
  await eGetter.teardown()
  assert.equal(eGetter.state, 'stopped')

  // 5. Mid-render and mid-frame GPU loss stops subsequent hooks immediately
  const hookOrder = []
  const eLost = createEngine({ hsm: { host: null, attach: false } })
  eLost
    .use({
      id: 'first-render-loses',
      render: (ctx) => {
        hookOrder.push('render:1')
        ctx.hsm.setPauseReason('lost', true)
      },
    })
    .use({
      id: 'second-render-skipped',
      render: () => { hookOrder.push('render:2') },
    })
  await eLost.boot()
  eLost.tick(0.016)
  assert.deepEqual(hookOrder, ['render:1'])
  await eLost.teardown()

  const frameOrder = []
  const eFrameLost = createEngine({ hsm: { host: null, attach: false } })
  eFrameLost
    .use({
      id: 'first-frame-loses',
      frame: (ctx) => {
        frameOrder.push('frame:1')
        ctx.hsm.setPauseReason('shell', true)
      },
    })
    .use({
      id: 'second-frame-skipped',
      frame: () => { frameOrder.push('frame:2') },
    })
  await eFrameLost.boot()
  eFrameLost.tick(0.016)
  assert.deepEqual(frameOrder, ['frame:1'])
  await eFrameLost.teardown()

  // 6. Reentrant teardown() from inside the last plugin's teardown hook does not cut short earlier plugins
  const reentrantLog = []
  const eReentrant = createEngine({ hsm: { host: null, attach: false } })
  eReentrant
    .use({
      id: 'early',
      teardown: () => {
        reentrantLog.push(`teardown:early:${eReentrant.state}`)
      },
    })
    .use({
      id: 'last',
      teardown: async (ctx) => {
        reentrantLog.push(`teardown:last:start:${ctx.engine.state}`)
        await ctx.engine.teardown()
        reentrantLog.push(`teardown:last:end:${ctx.engine.state}`)
      },
    })
  await eReentrant.boot()
  await eReentrant.teardown()
  assert.equal(eReentrant.state, 'stopped')
  assert.deepEqual(reentrantLog, [
    'teardown:last:start:stopping',
    'teardown:last:end:stopping',
    'teardown:early:stopping',
  ])

  // 7. Throwing `get teardown()` still cleans up earlier plugins and rejects teardown() cleanly
  const getterTdLog = []
  const eGetterTd = createEngine({ hsm: { host: null, attach: false } })
  eGetterTd
    .use({
      id: 'earlier-clean',
      teardown: () => { getterTdLog.push('teardown:earlier-clean') },
    })
    .use({
      id: 'throwing-td-getter',
      get teardown() { throw new Error('teardown getter boom') },
    })
  await eGetterTd.boot()
  await assert.rejects(() => eGetterTd.teardown(), /teardown getter boom/)
  assert.equal(eGetterTd.state, 'stopped')
  assert.deepEqual(getterTdLog, ['teardown:earlier-clean'])

  // 8. Throwing host.removeEventListener during owned HSM destroy() rejects teardown() instead of hanging
  const throwingHost = {
    addEventListener() {},
    removeEventListener() { throw new Error('host remove boom') },
    docAddEventListener() {},
    docRemoveEventListener() {},
  }
  const eHostErr = createEngine({ hsm: { host: throwingHost, attach: true } })
  await eHostErr.boot()
  await assert.rejects(() => eHostErr.teardown(), /host remove boom/)
  assert.equal(eHostErr.state, 'stopped')
  await eHostErr.teardown()

  // 9. Abort listener on ctx.signal calling teardown() synchronously receives the published promise
  let abortListenerPromise = null
  let abortCleanups = 0
  const eAbortOrder = createEngine({ hsm: { host: null, attach: false } })
  eAbortOrder.use({
    id: 'abort-watcher',
    boot: (ctx) => {
      ctx.signal.addEventListener('abort', () => {
        abortListenerPromise = ctx.engine.teardown()
      })
    },
    teardown: () => { abortCleanups++ },
  })
  await eAbortOrder.boot()
  const outerTdP = eAbortOrder.teardown()
  assert.equal(abortListenerPromise, outerTdP)
  await outerTdP
  assert.equal(abortCleanups, 1)
})

await check('regression (#1680): sync & delayed async teardown reentry never self-awaits while external callers wait for full reverse cleanup', async () => {
  const withTimeout = (promise, label, ms = 500) => Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} deadlocked after ${ms}ms`)), ms)),
  ])

  // 1. Delayed async reentry inside plugin teardown + concurrent external teardown caller waiting for completion.
  const order = []
  const counts = { first: 0, middle: 0, last: 0 }
  let releaseMiddle
  const middleGate = new Promise((resolve) => { releaseMiddle = resolve })
  let releaseLast
  const lastGate = new Promise((resolve) => { releaseLast = resolve })
  let externalResolved = false
  let savedLastCtx = null

  const engine = createEngine({ hsm: { host: null, attach: false } })
  engine
    .use({
      id: 'first',
      teardown: async (ctx) => {
        counts.first++
        order.push('first:start')
        // Sync reentry via both ctx.engine and outer engine before yielding must return immediately.
        const syncOuter = engine.teardown()
        const syncCtx = ctx.engine.teardown()
        await syncOuter
        await syncCtx
        await Promise.resolve()
        await ctx.engine.teardown()
        order.push('first:end')
      },
    })
    .use({
      id: 'middle',
      teardown: async (ctx) => {
        counts.middle++
        order.push('middle:start')
        await middleGate
        await ctx.engine.teardown()
        order.push('middle:end')
      },
    })
    .use({
      id: 'last',
      teardown: async (ctx) => {
        savedLastCtx = ctx
        counts.last++
        order.push('last:start')
        await Promise.resolve()
        order.push('last:after-microtask')
        // Delayed reentry after yielding a microtask must NOT self-await outer teardownPromise.
        await ctx.engine.teardown()
        order.push('last:after-reentry')
        await lastGate
        order.push('last:end')
      },
    })

  await engine.boot()
  const td1 = engine.teardown()
  // Yield so `last` is suspended past its microtask and waiting on `lastGate`.
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(engine.state, 'stopping')
  assert.deepEqual(order, ['last:start', 'last:after-microtask', 'last:after-reentry'])

  // Independent concurrent external caller joins while `last` is suspended and MUST wait for actual completion.
  const td2 = engine.teardown()
  assert.equal(td2, td1)
  void td2.then(() => { externalResolved = true })
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(externalResolved, false, 'external teardown() caller must not resolve while plugins are still tearing down')

  // Let `last` finish so `middle` starts; once `last` settled, calling teardown() on its saved ctx waits for completion.
  releaseLast()
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  assert.ok(order.includes('middle:start'))
  let postSettleResolved = false
  const postSettleP = savedLastCtx.engine.teardown()
  void postSettleP.then(() => { postSettleResolved = true })
  await Promise.resolve()
  assert.equal(postSettleResolved, false, 'post-settle call on saved teardown ctx must still wait for remaining plugins')
  assert.equal(externalResolved, false)

  releaseMiddle()
  await withTimeout(Promise.all([td1, td2, postSettleP]), 'delayed async reentry shutdown')
  assert.equal(engine.state, 'stopped')
  assert.equal(externalResolved, true)
  assert.equal(postSettleResolved, true)
  assert.deepEqual(counts, { first: 1, middle: 1, last: 1 })
  assert.deepEqual(order, [
    'last:start',
    'last:after-microtask',
    'last:after-reentry',
    'last:end',
    'middle:start',
    'middle:end',
    'first:start',
    'first:end',
  ])

  // Idempotent subsequent call does not re-run any plugin teardown.
  await engine.teardown()
  assert.deepEqual(counts, { first: 1, middle: 1, last: 1 })

  // 2. Failures combined with delayed reentry: all remaining plugins clean up exactly once and external callers share AggregateError.
  const errOrder = []
  const errCounts = { a: 0, b: 0, c: 0 }
  const eErr = createEngine({ hsm: { host: null, attach: false } })
  eErr
    .use({
      id: 'a',
      teardown: async (ctx) => {
        errCounts.a++
        errOrder.push('a')
        await Promise.resolve()
        await ctx.engine.teardown()
        throw new Error('err-a')
      },
    })
    .use({
      id: 'b',
      teardown: () => {
        errCounts.b++
        errOrder.push('b')
      },
    })
    .use({
      id: 'c',
      teardown: async (ctx) => {
        errCounts.c++
        errOrder.push('c')
        await Promise.resolve()
        await ctx.engine.teardown()
        throw new Error('err-c')
      },
    })
  await eErr.boot()
  const errTd1 = eErr.teardown()
  await Promise.resolve()
  const errTd2 = eErr.teardown()
  assert.equal(errTd1, errTd2)
  await withTimeout(
    assert.rejects(
      () => errTd1,
      (err) => err instanceof AggregateError && err.errors.map((e) => e.message).join(',') === 'err-c,err-a',
    ),
    'error teardown 1',
  )
  await assert.rejects(
    () => errTd2,
    (err) => err instanceof AggregateError && err.errors.map((e) => e.message).join(',') === 'err-c,err-a',
  )
  assert.equal(eErr.state, 'stopped')
  assert.deepEqual(errOrder, ['c', 'b', 'a'])
  assert.deepEqual(errCounts, { a: 1, b: 1, c: 1 })

  // 3. Delayed async reentry inside rollback teardown when teardown() interrupts boot().
  const rbOrder = []
  let releaseBootGate
  const bootGate = new Promise((resolve) => { releaseBootGate = resolve })
  const eRb = createEngine({ hsm: { host: null, attach: false } })
  eRb
    .use({
      id: 'rb-1',
      boot: () => { rbOrder.push('boot:1') },
      teardown: () => { rbOrder.push('teardown:1') },
    })
    .use({
      id: 'rb-2',
      boot: () => { rbOrder.push('boot:2') },
      teardown: async (ctx) => {
        rbOrder.push('teardown:2:start')
        await Promise.resolve()
        await ctx.engine.teardown()
        rbOrder.push('teardown:2:end')
      },
    })
    .use({
      id: 'rb-3',
      boot: async () => {
        rbOrder.push('boot:3:wait')
        await bootGate
      },
    })
  const rbBootP = eRb.boot()
  await Promise.resolve()
  const rbTd1 = eRb.teardown()
  await Promise.resolve()
  const rbTd2 = eRb.teardown()
  assert.equal(rbTd1, rbTd2)
  await withTimeout(assert.rejects(() => rbBootP, /teardown\(\) was called during boot/), 'boot rollback abort')
  await withTimeout(Promise.all([rbTd1, rbTd2]), 'boot rollback teardown')
  releaseBootGate()
  assert.equal(eRb.state, 'stopped')
  assert.deepEqual(rbOrder, ['boot:1', 'boot:2', 'boot:3:wait', 'teardown:2:start', 'teardown:2:end', 'teardown:1'])
})

console.log(`\ncreate-engine: ${checks - failures.length}/${checks} passed`)
if (failures.length) {
  console.error(`FAILURES: ${failures.join(', ')}`)
  process.exit(1)
}
