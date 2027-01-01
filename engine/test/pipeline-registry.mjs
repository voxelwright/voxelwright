// Headless unit tests for engine/page/pipeline-registry.ts (#1610):
//   1. Enforces valid warmPhase declarations on every render/compute creation call.
//   2. Overlapped t=0 prewarm runs `'boot'` + `'first5m'` concurrently via Promise.all,
//      strictly filtered to active QualityTier (never prewarming 'studio', 'lazy', 'idle', or higher tiers).
//   3. Background `'idle'` scheduler runs softly: at most 1 per 200 ms only when frameMs < 10 ms.
//   4. 2 hidden warmup frames cover boost, tracers, explosions, glass, rain, await onSubmittedWorkDone(),
//      and destroy temporary offscreen textures cleanly.
//   5. Self-healing latePipelineCompile telemetry emits structured events after loaderDismissed
//      for every non-'studio' pipeline while excluding 'studio'.
import assert from 'node:assert/strict'
import test from 'node:test'

// Install a minimal GPUDevice prototype before importing pipeline-registry.ts so rememberLayouts()
// records explicit bindGroupLayouts/pipelineLayouts for warmUndrawnPipelines() in Node tests.
globalThis.GPUDevice ??= class GPUDevice {
  createBindGroupLayout(desc) { return { label: desc?.label ?? '', entries: desc?.entries ?? [] } }
  createPipelineLayout(desc) { return { label: desc?.label ?? '', bindGroupLayouts: desc?.bindGroupLayouts ?? [] } }
}

const { warmSecondarySteps } = await import('../page/march/lifecycle.ts')
const { PipelineVariants } = await import('../page/march/variants.ts')
const { selectShade } = await import('../page/march/select-shade.ts')
const { warmActiveShadeVariants, transientNightWarmup, shadeVariant, shadeKeyOf, requireShade } = await import('../page/march/pipelines.ts')
const {
  createComputePipeline,
  createComputePipelineAsync,
  createRenderPipeline,
  createRenderPipelineAsync,
  compileSlotsFor,
  DEFAULT_MAX_CONCURRENT_ASYNC_COMPILES,
  enqueueIdlePrewarm,
  FIRST5M_WARMUP_EFFECTS,
  FIRST_FRAME_EFFECTS,
  formatOverrideMask,
  getLatePipelineCompiles,
  getPipelineRegistrySnapshot,
  initPipelineRegistry,
  isLoaderDismissed,
  markLoaderDismissed,
  onLatePipelineCompile,
  onPipelineFirstUse,
  prioritizeUpgradeCompiles,
  runHiddenWarmupFrames,
  setPipelineRegistryMode,
  setPipelineRegistryTier,
  startOverlappedPrewarm,
  tickIdlePrewarm,
  tierAllows,
} = await import('../page/pipeline-registry.ts')

globalThis.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }

function makeMockDevice(opts = {}) {
  let destroyedTextures = 0
  let createdTextures = 0
  let submits = 0
  let workDoneCalls = 0
  const createdPipelines = []
  return {
    get createdTextures() { return createdTextures },
    get destroyedTextures() { return destroyedTextures },
    get submits() { return submits },
    get workDoneCalls() { return workDoneCalls },
    createdPipelines,
    createTexture(desc) {
      createdTextures++
      return {
        label: desc?.label ?? '',
        createView: () => ({ label: `${desc?.label ?? ''}:view` }),
        destroy() { destroyedTextures++ },
      }
    },
    createCommandEncoder(desc) {
      const passes = []
      return {
        label: desc?.label ?? '',
        passes,
        beginRenderPass(pdesc) {
          passes.push(pdesc?.label ?? '')
          return { setPipeline() {}, setBindGroup() {}, setVertexBuffer() {}, draw() {}, end() {} }
        },
        finish() { return { passes } },
      }
    },
    queue: {
      submit() { submits++ },
      async onSubmittedWorkDone() {
        workDoneCalls++
        if (opts.workDoneDelayMs) await new Promise((r) => setTimeout(r, opts.workDoneDelayMs))
      },
    },
    createRenderPipeline(desc) {
      const p = { label: desc.label ?? '', sync: true, kind: 'render' }
      createdPipelines.push(p)
      return p
    },
    async createRenderPipelineAsync(desc) {
      if (opts.asyncGate) await opts.asyncGate(desc)
      const p = { label: desc.label ?? '', sync: false, kind: 'render' }
      createdPipelines.push(p)
      return p
    },
    createComputePipeline(desc) {
      const p = { label: desc.label ?? '', sync: true, kind: 'compute' }
      createdPipelines.push(p)
      return p
    },
    async createComputePipelineAsync(desc) {
      if (opts.asyncGate) await opts.asyncGate(desc)
      const p = { label: desc.label ?? '', sync: false, kind: 'compute' }
      createdPipelines.push(p)
      return p
    },
  }
}

test('tierAllows and warmPhase validation reject invalid warmPhase values', async () => {
  assert.equal(tierAllows('min', 'min'), true)
  assert.equal(tierAllows('min', 'med'), false)
  assert.equal(tierAllows('med', 'med'), true)
  assert.equal(tierAllows('med', 'high'), false)
  assert.equal(tierAllows('high', 'high'), true)
  assert.equal(tierAllows('ultra', 'high'), true)

  const dev = makeMockDevice()
  assert.throws(() => createRenderPipelineAsync(dev, { label: 'bad' }, { warmPhase: 'invalid' }), /invalid warmPhase/)
  assert.throws(() => createComputePipeline(dev, { label: 'bad-sync' }, { warmPhase: '' }), /invalid warmPhase/)
  assert.equal(formatOverrideMask(undefined, { NIGHT: 1, FAST_SHADE: 0 }), 'FAST_SHADE=0,NIGHT=1')
  assert.equal(formatOverrideMask(0x1f), '0x1f')
})

test('startOverlappedPrewarm launches boot+first5m concurrently in Promise.all and filters strictly by QualityTier', async () => {
  const dev = makeMockDevice()
  initPipelineRegistry(dev, { activeTier: 'med', mode: 'play' })

  let active = 0
  let peakConcurrency = 0
  const ran = []
  const makeBarrierTask = (id, warmPhase, minTier) => ({
    id,
    warmPhase,
    minTier,
    async run() {
      ran.push(id)
      active++
      if (active > peakConcurrency) peakConcurrency = active
      await new Promise((r) => setTimeout(r, 15))
      active--
    },
  })

  const res = await startOverlappedPrewarm(
    dev,
    [
      makeBarrierTask('march-boot', 'boot', 'min'),
      makeBarrierTask('driving-vfx', 'first5m', 'min'),
      makeBarrierTask('taa-med', 'first5m', 'med'),
      makeBarrierTask('gi-high', 'first5m', 'high'),
      makeBarrierTask('restir-ultra', 'first5m', 'ultra'),
      makeBarrierTask('space-idle', 'idle', 'min'),
      makeBarrierTask('portal-lazy', 'lazy', 'min'),
      makeBarrierTask('workbench-studio', 'studio', 'min'),
    ],
    { activeTier: 'med' },
  )

  assert.equal(res.launched, 3)
  assert.equal(res.succeeded, 3)
  assert.equal(res.failed, 0)
  assert.equal(res.skippedByTier, 2, 'high and ultra shaders must not be prewarmed on med tier')
  assert.equal(res.skippedByPhase, 3, 'idle, lazy, and studio shaders must never be prewarmed at t=0')
  assert.deepEqual(ran.sort(), ['driving-vfx', 'march-boot', 'taa-med'])
  assert.equal(peakConcurrency, 3, 'boot+first5m prewarm must overlap concurrently via Promise.all, never sequentially')
})

test('tickIdlePrewarm drains at most 1 idle task per 200 ms only when frameMs < 10 ms', async () => {
  const dev = makeMockDevice()
  initPipelineRegistry(dev, { activeTier: 'med', mode: 'play' })
  const executed = []
  const added = enqueueIdlePrewarm(dev, [
    { id: 'idle-a', warmPhase: 'idle', minTier: 'min', run: () => { executed.push('a') } },
    { id: 'idle-b', warmPhase: 'idle', minTier: 'med', run: () => { executed.push('b') } },
    { id: 'idle-high', warmPhase: 'idle', minTier: 'high', run: () => { executed.push('high') } },
    { id: 'lazy-skip', warmPhase: 'lazy', minTier: 'min', run: () => { executed.push('lazy') } },
  ], { activeTier: 'med' })
  assert.equal(added, 2, 'only idle tasks within activeTier are enqueued')

  // Before loader dismiss: must never drain or fire onDrained.
  let preDismissDrained = 0
  assert.equal(tickIdlePrewarm(dev, { nowMs: 1000, frameMs: 4.0, startDelayMs: 0, onDrained: () => { preDismissDrained++ } }), false)
  assert.equal(preDismissDrained, 0, 'onDrained must never fire while loader is still up')
  assert.equal(executed.length, 0)

  markLoaderDismissed(dev)

  // Heavy frame (>= 10 ms): must not compile.
  assert.equal(tickIdlePrewarm(dev, { nowMs: 1000, frameMs: 12.5, startDelayMs: 0 }), false)
  assert.equal(tickIdlePrewarm(dev, { nowMs: 1000, frameMs: 10.0, startDelayMs: 0 }), false)
  assert.equal(executed.length, 0)

  // Fast frame (< 10 ms): compiles 1 task.
  assert.equal(tickIdlePrewarm(dev, { nowMs: 1000, frameMs: 6.2, startDelayMs: 0 }), true)
  await new Promise((r) => setTimeout(r, 5))
  assert.deepEqual(executed, ['a'])

  // Within 200 ms cooldown: must wait.
  assert.equal(tickIdlePrewarm(dev, { nowMs: 1150, frameMs: 5.0, startDelayMs: 0 }), false)
  assert.deepEqual(executed, ['a'])

  // After 200 ms with fast frame: compiles 2nd task.
  assert.equal(tickIdlePrewarm(dev, { nowMs: 1205, frameMs: 8.5, startDelayMs: 0 }), true)
  await new Promise((r) => setTimeout(r, 5))
  assert.deepEqual(executed, ['a', 'b'])

  // Queue empty: returns false.
  assert.equal(tickIdlePrewarm(dev, { nowMs: 1500, frameMs: 5.0, startDelayMs: 0 }), false)
})

test('runHiddenWarmupFrames runs 2 frames covering all first5m effects, awaits onSubmittedWorkDone, and cleans up textures + deferred resources', async () => {
  const dev = makeMockDevice({ workDoneDelayMs: 5 })
  const seenFrames = new Map()
  let deferredDestroyed = 0
  let workDoneBeforeDeferredDestroy = false
  const res = await runHiddenWarmupFrames(dev, {
    sceneFormat: 'rgba16float',
    displayFormat: 'bgra8unorm',
    frames: 2,
    effects: Object.fromEntries(
      FIRST5M_WARMUP_EFFECTS.map((name) => [
        name,
        (ctx) => {
          const list = seenFrames.get(name) ?? []
          list.push(ctx.frameIndex)
          seenFrames.set(name, list)
          if (name === 'puffs' && ctx.frameIndex === 0) {
            ctx.deferDestroy({
              destroy() {
                workDoneBeforeDeferredDestroy = dev.workDoneCalls === 1
                deferredDestroyed++
              },
            })
          }
        },
      ]),
    ),
  })

  assert.equal(res.skipped, false)
  assert.equal(res.frames, 2)
  assert.deepEqual(res.coveredEffects, [...FIRST5M_WARMUP_EFFECTS])
  for (const eff of FIRST5M_WARMUP_EFFECTS) {
    assert.deepEqual(seenFrames.get(eff), FIRST_FRAME_EFFECTS.includes(eff) ? [0] : [0, 1], eff)
  }
  assert.equal(dev.submits, 2 * (1 + FIRST5M_WARMUP_EFFECTS.length) - FIRST_FRAME_EFFECTS.length, 'no empty second submission for static draws')
  assert.equal(dev.workDoneCalls, 1, 'awaited device.queue.onSubmittedWorkDone()')
  assert.equal(dev.createdTextures, 5, 'created color, velocity, reactive, depth, display textures')
  assert.equal(dev.destroyedTextures, 5, 'all temporary warmup textures destroyed cleanly')
  assert.equal(deferredDestroyed, 1, 'deferred temporary resource destroyed cleanly')
  assert.equal(workDoneBeforeDeferredDestroy, true, 'deferred resources are destroyed after onSubmittedWorkDone()')
  const snap = getPipelineRegistrySnapshot(dev)
  assert.equal(snap.warmupFrames, 2)
  assert.deepEqual(snap.warmupCoveredEffects, [...FIRST5M_WARMUP_EFFECTS])
})

test('latePipelineCompile emits structured events after loaderDismissed outside studio only', async () => {
  const dev = makeMockDevice()
  initPipelineRegistry(dev, { activeTier: 'high', mode: 'play' })
  setPipelineRegistryTier(dev, 'high')
  const events = []
  const unsub = onLatePipelineCompile(dev, (ev) => events.push(ev))

  // Pre-dismiss compiles: never emitted as late.
  await createRenderPipelineAsync(dev, { label: 'march-boot', fragment: { constants: { NIGHT: 0, MIRRORS: 1 } } }, { warmPhase: 'boot' })
  await createComputePipelineAsync(dev, { label: 'taa-cs', compute: {} }, { warmPhase: 'first5m', minTier: 'med' })
  assert.equal(isLoaderDismissed(dev), false)
  assert.equal(events.length, 0)
  assert.equal(getLatePipelineCompiles(dev).length, 0)

  // Dismiss loader -> any non-studio compile emits structured latePipelineCompile.
  markLoaderDismissed(dev)
  assert.equal(isLoaderDismissed(dev), true)

  // Studio, planned idle, and recovery compiles after dismiss must NOT count as late.
  await createRenderPipelineAsync(dev, { label: 'workbench-preview', fragment: {} }, { warmPhase: 'studio', shaderId: 'car-preview' })
  await createRenderPipelineAsync(dev, { label: 'space-idle', fragment: {} }, { warmPhase: 'idle', shaderId: 'space' })
  setPipelineRegistryMode(dev, 'recovery')
  await createComputePipelineAsync(dev, { label: 'recovery-rebuild', compute: {} }, { warmPhase: 'first5m' })
  setPipelineRegistryMode(dev, 'play')
  assert.equal(events.length, 0)

  // Non-studio/non-idle pipelines compiled after dismiss MUST emit structured events.
  await createRenderPipelineAsync(
    dev,
    { label: 'march night', fragment: { constants: { NIGHT: 1, FAST_SHADE: 0 } } },
    { warmPhase: 'first5m', shaderId: 'march-shade' },
  )
  createRenderPipeline(
    dev,
    { label: 'cleave-sync', fragment: {} },
    { warmPhase: 'lazy', shaderId: 'cleave', allowSync: true },
  )
  setPipelineRegistryMode(dev, 'studio')
  await createComputePipelineAsync(dev, { label: 'studio-mode-compile', compute: {} }, { warmPhase: 'lazy' })
  unsub()

  assert.equal(events.length, 2, 'only non-studio/non-idle compiles in play mode emit latePipelineCompile')
  assert.equal(events[0].label, 'march night')
  assert.equal(events[0].shaderId, 'march-shade')
  assert.equal(events[0].overrideMask, 'FAST_SHADE=0,NIGHT=1')
  assert.equal(events[0].mode, 'play')
  assert.equal(events[0].sync, false)
  assert.ok(events[0].compileMs >= 0 && events[0].elapsedSec >= 0)
  assert.equal(events[1].label, 'cleave-sync')
  assert.equal(events[1].sync, true)
  assert.equal(getPipelineRegistrySnapshot(dev).latePipelineCompiles, 2)
})

test('tickIdlePrewarm drains at simulated 60 Hz CPU work (< 10 ms), calls onDrained, and preserves higher-tier tasks across tier upgrades', async () => {
  const dev = makeMockDevice()
  initPipelineRegistry(dev, { activeTier: 'high', mode: 'play' })
  const executed = []
  let drainedCount = 0

  // Enqueue mixed tiers while activeTier is high, then lower tier to min before draining.
  enqueueIdlePrewarm(dev, [
    { id: 'idle-high-only', warmPhase: 'idle', minTier: 'high', run: () => { executed.push('high') } },
    { id: 'idle-min', warmPhase: 'idle', minTier: 'min', run: () => { executed.push('min') } },
  ], { activeTier: 'high' })
  setPipelineRegistryTier(dev, 'min')

  // Must not drain or fire onDrained while loader is still up.
  assert.equal(tickIdlePrewarm(dev, { nowMs: 20_000, frameMs: 4.2, startDelayMs: 0, onDrained: () => { drainedCount++ } }), false)
  assert.equal(drainedCount, 0)
  assert.equal(executed.length, 0)

  markLoaderDismissed(dev)

  // Simulate 60 Hz display ticks (16.67 ms apart) with 4.2 ms CPU work time (< 10 ms).
  let now = 20_000
  for (let frame = 0; frame < 20; frame++) {
    tickIdlePrewarm(dev, {
      nowMs: now,
      frameMs: 4.2,
      startDelayMs: 0,
      onDrained: () => { drainedCount++ },
    })
    await new Promise((r) => setTimeout(r, 2))
    now += 16.67
  }
  assert.deepEqual(executed, ['min'], 'min-tier idle task drained at simulated 60 Hz CPU work')
  assert.ok(drainedCount >= 1, 'onDrained fired once eligible active-tier idle tasks completed')
  assert.equal(getPipelineRegistrySnapshot(dev).idleQueuePending, 1, 'higher-tier task was preserved, not dropped')

  // Raise activeTier back to high -> preserved higher-tier task now drains.
  setPipelineRegistryTier(dev, 'high')
  assert.equal(tickIdlePrewarm(dev, { nowMs: now + 300, frameMs: 4.0, startDelayMs: 0 }), true)
  await new Promise((r) => setTimeout(r, 5))
  assert.deepEqual(executed, ['min', 'high'])
  assert.equal(getPipelineRegistrySnapshot(dev).idleQueuePending, 0)
})

test('startOverlappedPrewarm honors maxConcurrency cap and runHiddenWarmupFrames excludes hooks returning false', async () => {
  const dev = makeMockDevice()
  let active = 0
  let peak = 0
  const makeTask = (id) => ({
    id,
    warmPhase: 'first5m',
    minTier: 'min',
    async run() {
      active++
      if (active > peak) peak = active
      await new Promise((r) => setTimeout(r, 10))
      active--
    },
  })
  const res = await startOverlappedPrewarm(
    dev,
    [makeTask('a'), makeTask('b'), makeTask('c'), makeTask('d'), makeTask('e')],
    { activeTier: 'med', maxConcurrency: 2 },
  )
  assert.equal(res.succeeded, 5)
  assert.equal(peak, 2, 'maxConcurrency: 2 caps simultaneous compiles for WebKit/recovery safety')

  const warm = await runHiddenWarmupFrames(dev, {
    sceneFormat: 'rgba16float',
    displayFormat: 'bgra8unorm',
    frames: 2,
    effects: {
      boost: () => true,
      tracers: () => false,
      explosions: () => {},
    },
  })
  assert.deepEqual(warm.coveredEffects, ['boost', 'explosions'], 'hooks returning false are not reported as covered')
})

test('createRenderPipelineAsync and createComputePipelineAsync bound in-flight driver compiles and release slots on failure', async () => {
  let inFlight = 0
  let peakInFlight = 0
  const dev = makeMockDevice({
    async asyncGate(desc) {
      inFlight++
      if (inFlight > peakInFlight) peakInFlight = inFlight
      await new Promise((r) => setTimeout(r, 10))
      inFlight--
      if (desc.label === 'boom') throw new Error('simulated shader error')
    },
  })

  const settled = await Promise.allSettled([
    createRenderPipelineAsync(dev, { label: 'r1' }, { warmPhase: 'boot' }),
    createComputePipelineAsync(dev, { label: 'boom' }, { warmPhase: 'boot' }),
    createRenderPipelineAsync(dev, { label: 'r2' }, { warmPhase: 'first5m' }),
    createComputePipelineAsync(dev, { label: 'c1' }, { warmPhase: 'first5m' }),
    createRenderPipelineAsync(dev, { label: 'r3' }, { warmPhase: 'first5m' }),
    createComputePipelineAsync(dev, { label: 'c2' }, { warmPhase: 'first5m' }),
  ])

  assert.equal(peakInFlight, DEFAULT_MAX_CONCURRENT_ASYNC_COMPILES, 'default cap bounds simultaneous driver compiles')
  assert.equal(settled.filter((r) => r.status === 'fulfilled').length, 5)
  assert.equal(settled.filter((r) => r.status === 'rejected').length, 1)
  assert.equal(getPipelineRegistrySnapshot(dev).totalCompiled, 5)

  // Custom per-device cap via initPipelineRegistry.
  inFlight = 0
  peakInFlight = 0
  initPipelineRegistry(dev, { maxConcurrentCompiles: 3 })
  await Promise.all([
    createRenderPipelineAsync(dev, { label: 'k1' }, { warmPhase: 'boot' }),
    createRenderPipelineAsync(dev, { label: 'k2' }, { warmPhase: 'boot' }),
    createComputePipelineAsync(dev, { label: 'k3' }, { warmPhase: 'boot' }),
    createComputePipelineAsync(dev, { label: 'k4' }, { warmPhase: 'boot' }),
  ])
  assert.equal(peakInFlight, 3, 'initPipelineRegistry maxConcurrentCompiles overrides the per-device concurrency cap')
})

test('queued compiles dispatched after loader dismissal emit latePipelineCompile with driver-start timing', async () => {
  const gates = new Map()
  const started = []
  const dev = makeMockDevice({
    asyncGate(desc) {
      started.push(desc.label)
      return new Promise((resolve) => { gates.set(desc.label, resolve) })
    },
  })
  initPipelineRegistry(dev, { activeTier: 'high', mode: 'play', maxConcurrentCompiles: 2 })
  const events = []
  const unsub = onLatePipelineCompile(dev, (ev) => events.push(ev))

  // Enqueue 3 compiles while the loader is still visible: first 2 start immediately, 3rd queues.
  const p1 = createRenderPipelineAsync(dev, { label: 'pre-1' }, { warmPhase: 'boot' })
  const p2 = createComputePipelineAsync(dev, { label: 'pre-2' }, { warmPhase: 'first5m' })
  const p3 = createRenderPipelineAsync(dev, { label: 'queued-render' }, { warmPhase: 'first5m', shaderId: 'queued-r' })
  const p4 = createComputePipelineAsync(dev, { label: 'queued-compute' }, { warmPhase: 'first5m', shaderId: 'queued-c' })

  assert.deepEqual(started, ['pre-1', 'pre-2'], 'only first 2 compiles dispatch before backlog drains')

  // Wait briefly so queue wait time is distinguishable from driver compile time, then dismiss loader.
  await new Promise((r) => setTimeout(r, 35))
  markLoaderDismissed(dev)

  // Release the 2 pre-dismiss compiles -> queued-render & queued-compute dispatch AFTER dismissal.
  gates.get('pre-1')()
  gates.get('pre-2')()
  await Promise.all([p1, p2])
  // Wait a microtask turn for drained waiters to enter asyncGate.
  await new Promise((r) => setTimeout(r, 5))
  assert.deepEqual(started, ['pre-1', 'pre-2', 'queued-render', 'queued-compute'])

  // Finish queued compiles immediately after dispatch (< 20 ms driver time vs >= 35 ms queue wait).
  gates.get('queued-render')()
  gates.get('queued-compute')()
  await Promise.all([p3, p4])
  unsub()

  assert.equal(events.length, 2, 'compiles dispatched to the driver after loader dismissal must emit latePipelineCompile')
  assert.deepEqual(events.map((e) => e.label), ['queued-render', 'queued-compute'])
  for (const ev of events) {
    assert.ok(ev.compileMs < 30, `expected driver-start compileMs (< 30 ms), got ${ev.compileMs} ms`)
  }
  assert.equal(getPipelineRegistrySnapshot(dev).latePipelineCompiles, 2)
})

test('live maxConcurrentCompiles reduction (2 -> 1) and increase (1 -> 2) strictly bound active compiles', async () => {
  const gates = new Map()
  let active = 0
  const started = []
  const dev = makeMockDevice({
    async asyncGate(desc) {
      active++
      started.push(desc.label)
      await new Promise((resolve) => { gates.set(desc.label, resolve) })
      active--
    },
  })
  initPipelineRegistry(dev, { maxConcurrentCompiles: 2 })

  const p1 = createRenderPipelineAsync(dev, { label: 'a' }, { warmPhase: 'boot' })
  const p2 = createRenderPipelineAsync(dev, { label: 'b' }, { warmPhase: 'boot' })
  const p3 = createComputePipelineAsync(dev, { label: 'c' }, { warmPhase: 'first5m' })
  const p4 = createRenderPipelineAsync(dev, { label: 'd' }, { warmPhase: 'first5m' })

  assert.equal(active, 2)
  assert.deepEqual(started, ['a', 'b'])

  // Lower live cap from 2 -> 1 while 2 are in flight.
  initPipelineRegistry(dev, { maxConcurrentCompiles: 1 })

  // Releasing 1 of 2 leaves active=1 === cap(1), so 'c' MUST NOT dispatch yet.
  gates.get('a')()
  await p1
  await new Promise((r) => setTimeout(r, 5))
  assert.equal(active, 1)
  assert.deepEqual(started, ['a', 'b'], 'must not dispatch waiter when inFlight still equals reduced cap')

  // Releasing 'b' drops active to 0 -> 'c' dispatches alone, 'd' stays queued.
  gates.get('b')()
  await p2
  await new Promise((r) => setTimeout(r, 5))
  assert.equal(active, 1)
  assert.deepEqual(started, ['a', 'b', 'c'], 'only one waiter dispatches under cap=1')

  // Raising live cap from 1 -> 2 immediately drains 'd' alongside active 'c'.
  initPipelineRegistry(dev, { maxConcurrentCompiles: 2 })
  assert.equal(active, 2)
  assert.deepEqual(started, ['a', 'b', 'c', 'd'], 'raising live cap immediately dispatches queued waiter')

  gates.get('c')()
  gates.get('d')()
  await Promise.all([p3, p4])
  assert.equal(active, 0)
})

test('a machine with threads and memory to spare compiles more at once; a phone, WebKit or a small machine does not', () => {
  const small = { total: 2, heavy: 1 }
  assert.deepEqual(compileSlotsFor({ phone: false, webkit: false, cores: 32, memoryGb: 32 }), { total: 8, heavy: 3 })
  assert.deepEqual(compileSlotsFor({ phone: false, webkit: false, cores: 8, memoryGb: 8 }), { total: 4, heavy: 2 })
  assert.deepEqual(compileSlotsFor({ phone: false, webkit: false, cores: 8 }), { total: 4, heavy: 2 }, 'a browser that hides its memory')
  assert.deepEqual(compileSlotsFor({ phone: false, webkit: false, cores: 4, memoryGb: 8 }), small)
  assert.deepEqual(compileSlotsFor({ phone: false, webkit: false, cores: 16, memoryGb: 4 }), small)
  assert.deepEqual(compileSlotsFor({ phone: true, webkit: false, cores: 8, memoryGb: 8 }), small)
  assert.deepEqual(compileSlotsFor({ phone: false, webkit: true, cores: 10 }), small)
})

test('upgrades leave the loader two free slots, finish behind play and are no compile in play', async () => {
  for (const [total, early] of [[2, 0], [4, 2]]) {
    const gates = new Map(), started = []
    const dev = makeMockDevice({ asyncGate: (desc) => { started.push(desc.label); return new Promise((resolve) => { gates.set(desc.label, resolve) }) } })
    initPipelineRegistry(dev, { mode: 'play', maxConcurrentCompiles: total, maxHeavyCompiles: total })
    const upgrades = ['u1', 'u2', 'u3'].map((label) => createRenderPipelineAsync(dev, { label }, { warmPhase: 'upgrade', heavy: true }))
    assert.equal(started.length, early, `${total} slots start ${early} upgrades behind the loader`)
    const needed = createComputePipelineAsync(dev, { label: 'needed' }, { warmPhase: 'first5m' })
    assert.ok(started.includes('needed'), 'an upgrade never holds the slot of a pipeline the loader waits for')
    gates.get('needed')()
    await needed
    markLoaderDismissed(dev)
    assert.equal(started.length, Math.min(total, 3) + 1, 'the rest start when the loader goes')
    assert.equal(getPipelineRegistrySnapshot(dev).inFlightAtDismiss, 0)
    for (let i = 0; i < 3; i++) { for (const open of gates.values()) open(); await new Promise((r) => setTimeout(r, 1)) }
    await Promise.all(upgrades)
    const snap = getPipelineRegistrySnapshot(dev)
    assert.deepEqual([snap.playCompilesStarted, snap.latePipelineCompiles, snap.upgradesPending, snap.byPhase.upgrade], [0, 0, 0, 3])
  }
})

test('synchronous driver throw releases compile slots for both immediate and queued compiles', async () => {
  const gates = new Map()
  let active = 0
  let peak = 0
  const base = makeMockDevice()
  const dev = {
    ...base,
    createRenderPipelineAsync(desc) {
      if (desc.label.startsWith('sync-throw')) {
        throw new Error(`sync boom: ${desc.label}`)
      }
      active++
      if (active > peak) peak = active
      return new Promise((resolve) => {
        gates.set(desc.label, () => {
          active--
          resolve({ label: desc.label, sync: false, kind: 'render' })
        })
      })
    },
    createComputePipelineAsync(desc) {
      if (desc.label.startsWith('sync-throw')) {
        throw new Error(`sync boom: ${desc.label}`)
      }
      active++
      if (active > peak) peak = active
      return new Promise((resolve) => {
        gates.set(desc.label, () => {
          active--
          resolve({ label: desc.label, sync: false, kind: 'compute' })
        })
      })
    },
  }
  initPipelineRegistry(dev, { maxConcurrentCompiles: 1 })

  // 1. Immediate sync throw must reject and free slot immediately.
  await assert.rejects(
    createRenderPipelineAsync(dev, { label: 'sync-throw-immediate' }, { warmPhase: 'boot' }),
    /sync boom: sync-throw-immediate/,
  )

  // 2. Active compile followed by two queued sync-throws and a valid queued compile.
  const pHold = createRenderPipelineAsync(dev, { label: 'hold' }, { warmPhase: 'boot' })
  const pThrow1 = createComputePipelineAsync(dev, { label: 'sync-throw-q1' }, { warmPhase: 'first5m' })
  const pThrow2 = createRenderPipelineAsync(dev, { label: 'sync-throw-q2' }, { warmPhase: 'first5m' })
  const pAfter = createComputePipelineAsync(dev, { label: 'after' }, { warmPhase: 'first5m' })

  assert.equal(active, 1)
  gates.get('hold')()
  await pHold

  const [r1, r2] = await Promise.allSettled([pThrow1, pThrow2])
  assert.equal(r1.status, 'rejected')
  assert.equal(r2.status, 'rejected')

  // Wait a tick and verify 'after' acquired the freed slot and finishes cleanly.
  await new Promise((r) => setTimeout(r, 5))
  assert.ok(gates.has('after'), 'queued compile after synchronous throws must acquire the released slot')
  gates.get('after')()
  const afterPipeline = await pAfter
  assert.equal(afterPipeline.label, 'after')
  assert.equal(active, 0)
  assert.equal(peak, 1, 'cap=1 never exceeded across synchronous throws')
  assert.equal(getPipelineRegistrySnapshot(dev).totalCompiled, 2)
})

test('priority scheduling and max-1-heavy cap keep lightweight compiles moving beside march-shade (#1796)', async () => {
  const gates = new Map()
  let active = 0
  let heavyActive = 0
  let peakHeavy = 0
  const started = []
  const dev = makeMockDevice({
    async asyncGate(desc) {
      const isHeavy = desc.label.startsWith('march')
      active++
      if (isHeavy) {
        heavyActive++
        if (heavyActive > peakHeavy) peakHeavy = heavyActive
      }
      started.push(desc.label)
      await new Promise((resolve) => { gates.set(desc.label, resolve) })
      active--
      if (isHeavy) heavyActive--
    },
  })
  initPipelineRegistry(dev, { maxConcurrentCompiles: 2 })

  // Launch 2 heavy march-shade compiles followed by idle, first5m, and boot lightweight compiles.
  const h1 = createRenderPipelineAsync(dev, { label: 'march gtao split-refl' }, { warmPhase: 'boot', heavy: true })
  const h2 = createRenderPipelineAsync(dev, { label: 'march night gtao cluster' }, { warmPhase: 'boot', heavy: true })
  const lIdle = createComputePipelineAsync(dev, { label: 'light-idle' }, { warmPhase: 'idle' })
  const lFirst = createComputePipelineAsync(dev, { label: 'light-first5m' }, { warmPhase: 'first5m' })
  const lBoot = createComputePipelineAsync(dev, { label: 'light-boot' }, { warmPhase: 'boot' })

  // h1 takes slot 1 (heavy), h2 MUST wait because heavy cap is 1, so lIdle takes slot 2 immediately!
  assert.deepEqual(started, ['march gtao split-refl', 'light-idle'], 'second heavy compile must not take slot 2 from lightweight work')
  assert.equal(peakHeavy, 1)

  // Finishing lIdle must drain lBoot ahead of lFirst (priority: boot < first5m < idle), while h2 STILL waits on h1.
  gates.get('light-idle')()
  await lIdle
  await new Promise((r) => setTimeout(r, 5))
  assert.deepEqual(started, ['march gtao split-refl', 'light-idle', 'light-boot'], 'boot priority must preempt first5m and heavy h2')
  assert.equal(peakHeavy, 1)

  gates.get('light-boot')()
  await lBoot
  await new Promise((r) => setTimeout(r, 5))
  assert.deepEqual(started, ['march gtao split-refl', 'light-idle', 'light-boot', 'light-first5m'], 'first5m lightweight compile completes without waiting on heavy h1')
  assert.equal(peakHeavy, 1)

  gates.get('light-first5m')()
  await lFirst
  await new Promise((r) => setTimeout(r, 5))
  // h2 still waits because h1 is still active (max 1 heavy in flight).
  assert.equal(started.length, 4, 'h2 waits until h1 releases heavy slot')

  gates.get('march gtao split-refl')()
  await h1
  await new Promise((r) => setTimeout(r, 5))
  assert.deepEqual(started, ['march gtao split-refl', 'light-idle', 'light-boot', 'light-first5m', 'march night gtao cluster'])
  gates.get('march night gtao cluster')()
  await h2
  assert.equal(active, 0)
  assert.equal(peakHeavy, 1, 'never more than 1 heavy march-shade compile in flight concurrently')
})

test('boot observer follows actual compile slots, including rejection, and detaches at handoff', async () => {
  const blocked = Promise.withResolvers()
  const active = new Set(), finished = []
  const device = makeMockDevice({ asyncGate: ({ label }) => label === 'march night' ? blocked.promise : undefined })
  initPipelineRegistry(device, {
    maxConcurrentCompiles: 1,
    onBootCompile(label) {
      active.add(label)
      return (ok) => { active.delete(label); finished.push([label, ok]) }
    },
  })
  const first = createRenderPipelineAsync(device, { label: 'march night' }, { warmPhase: 'boot' })
  const next = createComputePipelineAsync(device, { label: 'sky' }, { warmPhase: 'first5m' })
  assert.deepEqual([...active], ['march night'])
  blocked.reject(new Error('compile error'))
  await assert.rejects(first, /compile error/)
  await next
  assert.deepEqual(finished.sort(), [['march night', false], ['sky', true]])
  assert.equal(active.size, 0)
  markLoaderDismissed(device)
  const later = createRenderPipelineAsync(device, { label: 'late' }, { warmPhase: 'lazy' })
  assert.equal(active.size, 0)
  await later
})

test('cold night warmups skip transitional lighting paths only while those passes attach', () => {
  const device = {}
  const st = { device, deferNonCritical: true, hasCompute: true, clusterExpected: true, restirExpected: true }
  assert.equal(transientNightWarmup(st, false, false, false), true)
  assert.equal(transientNightWarmup(st, true, true, false), true)
  assert.equal(transientNightWarmup(st, true, true, true), false)
  assert.equal(transientNightWarmup(st, true, false, false), false)
  assert.equal(transientNightWarmup({ ...st, restirExpected: false }, true, true, false), false)
  assert.equal(transientNightWarmup({ ...st, clusterExpected: false }, false, false, false), false)
  markLoaderDismissed(device)
  assert.equal(transientNightWarmup(st, false, false, false), false)
  assert.equal(transientNightWarmup(st, true, true, false), false)
})

test('march variants ignore completions superseded by replacement, synchronous draw or teardown (#1850)', async () => {
  const { PipelineVariants } = await import('../page/march/variants.ts')
  const variants = new PipelineVariants()
  const first = Promise.withResolvers(), replacement = Promise.withResolvers()
  variants.warm('glass', 'shade', () => first.promise)
  const stale = [...variants.pending()]
  variants.clear()
  variants.warm('glass', 'shade', () => replacement.promise)
  first.resolve('stale')
  await Promise.all(stale)
  assert.equal(variants.status('glass'), 'warming')
  const current = [...variants.pending()]
  assert.equal(current.length, 1)
  variants.set('glass', 'sync')
  replacement.reject(new Error('late async rejection'))
  await Promise.all(current)
  assert.equal(variants.get('glass'), 'sync')

  const late = Promise.withResolvers()
  variants.warm('far', 'visibility', () => late.promise)
  const pending = [...variants.pending()]
  variants.clear()
  late.resolve('destroyed')
  await Promise.all(pending)
  assert.equal(variants.status('far'), 'cold')
  assert.equal(variants.get('far'), undefined)
})

function phoneMarch() {
  return { globals: {}, sun: { all: {} }, localLights: { buffer: {} }, tubeLights: { buffer: {} }, knobs: { buffer: {} }, panes: () => ({}) }
}

function phoneDevice(opts) {
  globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
  globalThis.GPUBufferUsage ??= { COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256 }
  const device = makeMockDevice(opts)
  Object.assign(device.queue, { writeBuffer() {}, writeTexture() {}, copyExternalImageToTexture() {} })
  return Object.assign(device, {
    features: new Set(), limits: { minUniformBufferOffsetAlignment: 256, maxBufferSize: 256 << 20 },
    createBuffer: () => ({ destroy() {} }), createBindGroup: () => ({}), createSampler: () => ({}),
    createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}),
    createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
  })
}

// Sculpted street cars warm their own velocity variants (sculpted-car-runtime.ts); the HSK1 street pipelines this
// covered were retired (#2239).
test('phone Min warms colour without TSR or podium and can then switch to TSR', async () => {
  const { pieces } = await import('../page/pieces.ts')
  const device = phoneDevice(), format = 'rg11b10ufloat'
  const march = phoneMarch()
  const falling = await pieces(device, format, march, { warmVelocity: false, warmReflection: false })
  const labels = () => device.createdPipelines.filter(p => p.kind === 'render').map(p => p.label)
  assert.equal(labels().filter(l => l.startsWith('pieces ')).length, 4)
  assert.ok(!labels().some(l => /_vel/.test(l)))
  const count = labels().length
  await falling.warm()
  assert.equal(labels().length, count)
  assert.equal(falling.ensureVelocity(), false)
  assert.equal(falling.ensureVelocity(), false)
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(falling.ensureVelocity())
  assert.equal(labels().filter(l => l.startsWith('pieces ') && l.endsWith('_vel')).length, 4)
  await Promise.all([falling.warmReflection(), falling.warmReflection()])
  assert.equal(labels().filter(l => l.startsWith('pieces ')).length, 12)
  assert.ok(device.createdPipelines.every(p => !p.sync))
  falling.destroy()
})

test('phone rewind warmup shares both pipelines with the tool and retries a rejected build', async () => {
  const { createRewind, warmRewindPipelines } = await import('../page/rewind.ts')
  let fail = true
  const device = phoneDevice({ asyncGate() { if (fail) throw new Error('compile rejected') } })
  const format = 'rg11b10ufloat'
  await assert.rejects(warmRewindPipelines(device, format), /compile rejected/)
  fail = false
  await Promise.all([warmRewindPipelines(device, format), warmRewindPipelines(device, format)])
  assert.deepEqual(device.createdPipelines.map(p => p.label), ['rewind motes', 'rewind time bubbles'])
  assert.equal(device.createdTextures, 0)
  markLoaderDismissed(device)
  const rewind = await createRewind({ device }, format)
  assert.equal(device.createdPipelines.length, 2)
  assert.equal(getPipelineRegistrySnapshot(device).latePipelineCompiles, 0)
  rewind.destroy()
})

test('the Min intro can enter its automatic TSR preview after dismiss without compiling street pipelines', async () => {
  const { warmStreetVelocity } = await import('../page/perf-mode.ts')
  const { pieces } = await import('../page/pieces.ts')
  const device = phoneDevice(), format = 'rg11b10ufloat'
  const warmVelocity = warmStreetVelocity(true, true, 'off')
  assert.equal(warmStreetVelocity(true, false, 'off'), false)
  assert.equal(warmStreetVelocity(true, false, 'tsr'), true)
  assert.equal(warmStreetVelocity(false, false, 'off'), true)
  const falling = await pieces(device, format, phoneMarch(), { warmVelocity, warmReflection: false })
  markLoaderDismissed(device)
  assert.equal(falling.ensureVelocity, undefined, 'ordinary boots never hold back scene TSR for pieces')
  falling.add({ faces: new Uint32Array([0, 1]), size: [4, 4, 4], com: [2, 2, 2], low: [0, 0, 0] }, true).pos = [0, 5, -50]
  const view = { eye: [0, 5, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }
  assert.ok(falling.prepare({ format, size: [826, 378] }, view, [0, 1, 0], false, undefined, { writeVelocity: true, ndcJitter: [0, 0] }))
  const draws = []
  falling.record({ setPipeline(p) { draws.push(p.label) }, setBindGroup() {}, setVertexBuffer() {}, draw() {} })
  assert.deepEqual(draws, ['pieces fs_vel'])
  assert.equal(getPipelineRegistrySnapshot(device).latePipelineCompiles, 0)
  falling.destroy()
})

test('failed TSR switches keep colour, back off and retry', async t => {
  const { pieces } = await import('../page/pieces.ts')
  let now = 0, failures = 0
  t.mock.method(performance, 'now', () => now)
  const device = phoneDevice({ asyncGate({ label }) {
    if (now === 0 && label === 'pieces fs_vel') {
      failures++
      throw new Error('transient failure')
    }
  } })
  const errors = t.mock.method(console, 'error', () => {})
  const format = 'rg11b10ufloat'
  const falling = await pieces(device, format, phoneMarch(), { warmVelocity: false, warmReflection: false })
  const ready = () => falling.ensureVelocity()
  assert.equal(ready(), false)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(failures, 1)
  assert.equal(errors.mock.callCount(), 1)
  now = 100
  const before = device.createdPipelines.length
  assert.equal(ready(), false)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(device.createdPipelines.length, before)
  now = 5001
  assert.equal(ready(), false)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(ready(), true)
  falling.destroy()
})

test('hidden warmup hooks exercise gameplay-effect and scene -vel pipelines with zero post-dismiss cold_draws and zero state leaks (#1658, #1924)', async (t) => {
  const prevRenderPass = globalThis.GPURenderPassEncoder
  const prevComputePass = globalThis.GPUComputePassEncoder
  const prevLocation = globalThis.location
  const prevOffscreenCanvas = globalThis.OffscreenCanvas
  const prevPath2D = globalThis.Path2D
  const setPipelines = []
  class MockRenderPassEncoder {
    setPipeline(p) { setPipelines.push(p) }
    setBindGroup() {}
    setVertexBuffer() {}
    setIndexBuffer() {}
    setViewport() {}
    setScissorRect() {}
    draw() {}
    drawIndexed() {}
    drawIndirect() {}
    drawIndexedIndirect() {}
    end() {}
  }
  class MockComputePassEncoder {
    setPipeline(p) { setPipelines.push(p) }
    setBindGroup() {}
    dispatchWorkgroups() {}
    end() {}
  }
  const noopCtx = () => new Proxy({}, {
    get: (_t, k) => k === 'getImageData' ? (_x, _y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) })
      : k === 'measureText' ? () => ({ width: 10 })
        : k === 'createLinearGradient' || k === 'createRadialGradient' ? () => ({ addColorStop() {} })
          : () => {},
  })
  globalThis.GPURenderPassEncoder = MockRenderPassEncoder
  globalThis.GPUComputePassEncoder = MockComputePassEncoder
  globalThis.location ??= { href: 'http://127.0.0.1:5740/', search: '' }
  globalThis.OffscreenCanvas ??= class { constructor(w, h) { this.width = w; this.height = h } getContext() { return noopCtx() } }
  globalThis.Path2D ??= class {}
  t.after(() => {
    globalThis.GPURenderPassEncoder = prevRenderPass
    globalThis.GPUComputePassEncoder = prevComputePass
    globalThis.location = prevLocation
    globalThis.OffscreenCanvas = prevOffscreenCanvas
    globalThis.Path2D = prevPath2D
  })

  globalThis.GPUColorWrite ??= { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 }
  const { tracks } = await import('../page/tracks.ts')
  const { puffs } = await import('../page/puffs.ts')
  const { pieces } = await import('../page/pieces.ts')
  const { createGpuParticles } = await import('../page/gpu-particles.ts')
  const { warmNormalOctPipelines, warmDrawNormalOctPipelines } = await import('../page/normal-oct.ts')
  const { createCatenaryWires } = await import('../page/catenary-wires.ts')
  const { wheels } = await import('../page/wheels.ts')
  const { people } = await import('../page/people.ts')
  const { createFurnitureView } = await import('../page/street-furniture-view.ts')
  const { far } = await import('../page/far.ts')

  const baseDev = phoneDevice()
  let liveWarmupBuffers = 0
  let liveWarmupTextures = 0
  const trackedCreateBuffer = (desc) => {
    const isWarmup = String(desc?.label ?? '').startsWith('warmup-')
    if (isWarmup) liveWarmupBuffers++
    return {
      label: desc?.label ?? '',
      size: desc?.size ?? 0,
      getMappedRange: () => new ArrayBuffer(desc?.size ?? 0),
      unmap() {},
      destroy() { if (isWarmup) liveWarmupBuffers-- },
    }
  }
  const trackedCreateTexture = (desc) => {
    const isWarmup = String(desc?.label ?? '').startsWith('warmup-')
    if (isWarmup) liveWarmupTextures++
    return {
      label: desc?.label ?? '',
      createView: () => ({ label: `${desc?.label ?? ''}:view` }),
      destroy() { if (isWarmup) liveWarmupTextures-- },
    }
  }
  const device = Object.assign(baseDev, {
    lost: new Promise(() => {}),
    createBuffer: trackedCreateBuffer,
    createTexture: trackedCreateTexture,
    createCommandEncoder(desc) {
      return {
        label: desc?.label ?? '',
        beginRenderPass: () => new MockRenderPassEncoder(),
        beginComputePass: () => new MockComputePassEncoder(),
        clearBuffer() {},
        copyBufferToBuffer() {},
        finish() { return {} },
      }
    },
    async createRenderPipelineAsync(desc) {
      const p = { label: desc.label ?? '', sync: false, kind: 'render', getBindGroupLayout: () => ({}) }
      baseDev.createdPipelines.push(p)
      return p
    },
    async createComputePipelineAsync(desc) {
      const p = { label: desc.label ?? '', sync: false, kind: 'compute', getBindGroupLayout: () => ({}) }
      baseDev.createdPipelines.push(p)
      return p
    },
  })
  const format = 'rg11b10ufloat'
  const march = {
    ...phoneMarch(),
    dynShadowSource: () => ({ uniform: {}, view: {}, sampler: {} }),
    screen: { view: {} },
    aerialView: {},
    skyView: {},
    skyViewSampler: {},
  }
  const worldRef = { globals: march.globals, sunMap: march.sun.all, localLights: march.localLights.buffer }

  const [roadTracks, smoke, falling, particles, wires, carWheels, folk, furn, farModel] = await Promise.all([
    tracks(device, format),
    puffs(device, format, march),
    pieces(device, format, march, { warmVelocity: true, warmReflection: false }),
    createGpuParticles(device, { capacity: 128, maxSpawnsPerFrame: 32, shardCapacity: 64, colorFormat: format, reactiveTarget: true }),
    createCatenaryWires(device, format, { shadowResolution: 64 }),
    wheels(device, format, march.localLights.buffer, march.tubeLights.buffer, { world: () => ({ globals: march.globals, sunMap: march.sun.all }) }),
    people(device, format, march),
    createFurnitureView(device, format, { revision: 0, clock: 0, things: [], fallen: new Map(), foot: () => [0, 0, 0], turn: () => [0, 0, 0, 1] }, { phone: true }),
    far(device, format, march, '/mock/far.json', { size: 5000, bands: [2], tiles: { '0_0': [{ path: '0.bin', bytes: 20 }] } }),
  ])
  await warmNormalOctPipelines(device)

  const warmRes = await runHiddenWarmupFrames(device, {
    sceneFormat: format,
    displayFormat: 'bgra8unorm',
    frames: 2,
    effects: {
      tracks: (ctx) => ctx.frameIndex === 0 ? roadTracks.warmDraw(ctx.encoder, ctx) : true,
      puffs: (ctx) => ctx.frameIndex === 0 ? smoke.warmDraw(ctx.encoder, ctx) : true,
      pieces: (ctx) => ctx.frameIndex === 0 ? falling.warmDraw(ctx.encoder, ctx) : true,
      debrisShards: (ctx) => ctx.frameIndex === 0 ? particles.shards.warmDraw(ctx.encoder, ctx) : true,
      gpuParticles: (ctx) => ctx.frameIndex === 0 ? particles.warmDraw(ctx.encoder, ctx) : true,
      sceneVel: (ctx) => {
        if (ctx.frameIndex > 0) return true
        const a = warmDrawNormalOctPipelines(device, ctx.encoder, ctx.deferDestroy)
        const b = wires.warmDraw(ctx.encoder, ctx)
        const c = furn.warmDraw(ctx.encoder, ctx, worldRef)
        const e = carWheels.warmDraw(ctx.encoder, ctx)
        const f = folk.warmDraw(ctx.encoder, ctx)
        const h = farModel.warmDraw(ctx.encoder, ctx)
        return a && b && c && e && f && h
      },
    },
  })

  assert.deepEqual(warmRes.coveredEffects, ['tracks', 'puffs', 'pieces', 'debrisShards', 'gpuParticles', 'sceneVel'])
  assert.equal(liveWarmupBuffers, 0, 'all temporary warmup buffers destroyed cleanly')
  assert.equal(liveWarmupTextures, 0, 'all temporary warmup textures destroyed cleanly')
  assert.equal(roadTracks.count, 0, 'tracks warmup leaves zero persistent skidmarks')
  assert.equal(smoke.live, 0, 'puffs warmup leaves zero persistent smoke puffs')
  assert.equal(falling.count, 0, 'pieces warmup leaves zero persistent pieces')
  assert.equal(particles.active, false, 'gpu-particles warmup leaves system inactive')

  // Whom the last frame drew close to the eye (#2061): not one whose character is left out (still loading, over the
  // budget), one right against the eye, one far off or the page's own body, and nobody once they are gone.
  {
    const body = (seed, z, more = {}) => ({ at: [0, 0, z], yaw: 0, seed, ...more })
    const crowd = [body(1, -50), body(2, -50), body(3, -50, { who: 'town/ada' }), body(4, -2), body(5, -400), body(6, -46, { own: true })]
    const eye = { eye: [0, 16, 0], eyeFine: [0, 16, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.55 }
    const draw = () => folk.prepare({ format, size: [1280, 720] }, eye, 0)
    const drew = () => [[1, -50], [2, -50], [3, -50, 'town/ada'], [3, -50], [4, -2], [5, -400], [6, -46], [1, -52.9], [1, -53.1]].map(([seed, z, who]) => folk.drewClose(seed, [0, 0, z], who))
    folk.characters = { beginFrame() {}, claim: (p) => (p.seed === 2 ? 'hidden' : 'figure'), endFrame() {}, prepare: () => false }
    folk.from = [() => crowd]; march.sun.s = [0, 1, 0]
    draw()
    assert.deepEqual(drew(), [true, false, true, false, false, false, false, true, false], 'only who was drawn close to the eye is known as drawn, and only there')
    crowd.length = 0
    draw()
    assert.ok(drew().every((d) => !d), 'and nobody once they are gone')
    folk.characters = null; folk.from = []
  }
  assert.equal(particles.shards.active, false, 'debris-shards warmup leaves shards inactive')
  assert.equal(particles.dispatches, 0, 'gpu-particles warmup does not increment live dispatch counter')
  assert.equal(wires.count, 0, 'catenary-wires warmup leaves zero spans')
  assert.equal(carWheels.count, 0, 'wheels warmup leaves zero instances')

  const warmedLabels = new Set(setPipelines.map((p) => p.label))
  const requiredIphonePipelines = [
    'tracks-skid-vel',
    'puffs-react',
    'puffs-shrink',
    'puffs-half',
    'puffs-spread-react',
    'pieces fs_near_vel',
    'pieces fs_tint_vel',
    'pieces fs_glint_vel',
    'pieces-indirect fs_vel',
    'pieces-indirect fs_near_vel',
    'pieces-indirect fs_tint_vel',
    'pieces-indirect fs_glint_vel',
    'debris-shards-spawn',
    'debris-shards-render-reactive',
    'gpu-particles-render-reactive',
    'normal-oct-fs_oct',
    'normal-oct-fs_mip',
    'catenary-wires-vel',
    'street-furniture-vel',
    'wheels-vel',
    'people shadows-vel',
    'people signs-vel',
    'held weapon glb-vel',
    'far fsSeedVel',
    'far fsOpaqueVel',
  ]
  for (const label of requiredIphonePipelines) {
    assert.ok(warmedLabels.has(label), `expected hidden warmup to exercise "${label}"`)
  }

  // Dismiss loader and verify setting every created required pipeline (from baseDev.createdPipelines,
  // not just setPipelines) triggers zero post-dismiss cold_draws.
  markLoaderDismissed(device)
  const postDismissColdDraws = []
  const unsub = onPipelineFirstUse(device, (label) => postDismissColdDraws.push(label))
  const postRenderPass = new MockRenderPassEncoder()
  const postComputePass = new MockComputePassEncoder()
  const requiredSet = new Set(requiredIphonePipelines)
  const createdRequired = baseDev.createdPipelines.filter((p) => requiredSet.has(p.label))
  assert.ok(createdRequired.length >= requiredIphonePipelines.length, 'every required pipeline must exist in createdPipelines')
  for (const p of createdRequired) {
    if (p.kind === 'compute') postComputePass.setPipeline(p)
    else postRenderPass.setPipeline(p)
  }
  assert.deepEqual(postDismissColdDraws, [], 'reusing hidden-warmed pipelines in play must emit 0 cold_draws')
  assert.equal(getPipelineRegistrySnapshot(device).coldDrawCount, 0)

  // Verify an un-warmed pipeline still triggers cold_draw telemetry after loader dismiss.
  const coldPipe = await createRenderPipelineAsync(device, { label: 'unwarmed-late-test' }, { warmPhase: 'lazy' })
  postRenderPass.setPipeline(coldPipe)
  unsub()
  assert.deepEqual(postDismissColdDraws, ['unwarmed-late-test'])
  assert.equal(getPipelineRegistrySnapshot(device).coldDrawCount, 1)
  assert.deepEqual(getPipelineRegistrySnapshot(device).coldDrawLabels, ['unwarmed-late-test'])

  roadTracks.destroy()
  smoke.destroy()
  falling.destroy()
  particles.destroy()
  wires.destroy()
  carWheels.destroy()
  folk.destroy()
  furn.destroy()
  farModel.destroy()
})

test('runHiddenWarmupFrames isolates each effect in its own command encoder and validation error scope (#1658)', async () => {
  let submittedEncoders = []
  let activeScopeEffect = null
  const scopeStack = []
  const device = {
    createTexture(desc) {
      return {
        label: desc?.label ?? '',
        createView: () => ({}),
        destroy() {},
      }
    },
    createCommandEncoder(desc) {
      const label = desc?.label ?? ''
      let openPass = false
      return {
        label,
        beginRenderPass() {
          openPass = true
          return { end() { openPass = false } }
        },
        finish() {
          if (openPass) throw new Error(`encoder "${label}" finished with unclosed render pass`)
          return { label }
        },
      }
    },
    pushErrorScope(filter) {
      scopeStack.push({ filter, error: null })
    },
    async popErrorScope() {
      const top = scopeStack.pop()
      return top?.error ?? null
    },
    queue: {
      submit(cmds) {
        for (const c of cmds) submittedEncoders.push(c.label)
      },
      onSubmittedWorkDone: async () => {},
    },
  }
  initPipelineRegistry(device)

  const res = await runHiddenWarmupFrames(device, {
    sceneFormat: 'rg11b10ufloat',
    displayFormat: 'bgra8unorm',
    frames: 2,
    effects: {
      boost: (ctx) => {
        const p = ctx.encoder.beginRenderPass({ colorAttachments: [] })
        p.end()
        return true
      },
      tracers: (ctx) => {
        // Simulate a JS throw mid-render-pass (pass left open): must not poison boost or glass.
        ctx.encoder.beginRenderPass({ colorAttachments: [] })
        throw new Error('mid-pass throw')
      },
      explosions: (ctx) => {
        // Simulate a silent WebGPU validation error caught by popErrorScope.
        const p = ctx.encoder.beginRenderPass({ colorAttachments: [] })
        p.end()
        activeScopeEffect = scopeStack[scopeStack.length - 1]
        if (activeScopeEffect) activeScopeEffect.error = { message: 'invalid bind group' }
        return true
      },
      glass: (ctx) => {
        const p = ctx.encoder.beginRenderPass({ colorAttachments: [] })
        p.end()
        return true
      },
    },
  })

  assert.deepEqual(res.coveredEffects, ['boost', 'glass'], 'failing hooks must be excluded while healthy hooks stay covered')
  assert.ok(Array.isArray(res.errors) && res.errors.length === 4, `expected 4 per-frame failure diagnostics, got ${JSON.stringify(res.errors)}`)
  assert.ok(res.errors.some((e) => e.includes('tracers@f0: mid-pass throw')))
  assert.ok(res.errors.some((e) => e.includes('explosions@f0: invalid bind group')))
  assert.ok(submittedEncoders.includes('warmup-hidden-frame-0-boost'))
  assert.ok(submittedEncoders.includes('warmup-hidden-frame-0-glass'))
  assert.ok(!submittedEncoders.includes('warmup-hidden-frame-0-tracers'), 'throwing hook must not submit broken encoder')
})

function nightShadeSession(overrides = {}) {
  const device = makeMockDevice()
  initPipelineRegistry(device, { activeTier: 'high', mode: 'play' })
  const shadePipelines = new PipelineVariants()
  const st = {
    device, shadePipelines, format: 'rg11b10ufloat', world: { options: {} },
    day: 1, rain: 0, fog: 0, lightFog: 0, cloud: 0, screen: { up: 0 }, farMap: [0, 0, 0, 0],
    deferNonCritical: true, hasCompute: true, mirrorsEnabled: true, bootMirrorsOnly: true,
    get warmMirrors() { return this.mirrorsEnabled && this.secondaryWarmStarted && !this.deferMirrors },
    giOn: true, splitReflOn: true, gtaoWanted: true, clusterExpected: true, restirExpected: true,
    localLights: { count: 0, stats: { quality: 'high' } },
    // Other secondary passes are ready. Only shade creation reaches the fake device.
    beamPipeline: {}, halfGbufPipeline: {}, voxelizer: {}, gtaoPass: { resize() {} }, gtaoMax: [64, 64],
    reflClassifyPipe: {}, reflDenoisePipe: {}, reflTraceDayPipe: {}, reflTraceNightPipe: {},
    envProbe: {}, envProbeDayPipe: {}, envProbeNightPipe: {},
    self: { whenWarm: () => Promise.all(shadePipelines.pending()) },
    ...overrides,
  }
  return st
}

test('paced loader covers both occluded night cluster keys when ReSTIR skips a frame (#2017)', async () => {
  for (const day of [1, 0]) {
    const st = nightShadeSession({ day })
    for (const step of warmSecondarySteps(st)) await step()
    const compiled = st.device.createdPipelines
    const handoff = compiled.length
    markLoaderDismissed(st.device)
    st.localLights.count = 1
    const keys = []
    for (const useGi of [true, false]) {
      const request = shadeVariant(st, {
        mirrors: true, night: true, occ: true, useCluster: true, useGtao: true,
        useSplitRefl: true, useRestir: false, useGi,
      })
      keys.push(shadeKeyOf(request))
      requireShade(st, request)
    }
    assert.deepEqual(compiled.slice(handoff), [], 'first night draw and GI toggle must hit the cache')
    assert.equal(new Set(keys).size, 2)
    for (const key of keys) {
      const pipeline = st.shadePipelines.get(key).pipeline
      assert.equal(pipeline.sync, false)
      assert.ok(compiled.slice(0, handoff).includes(pipeline))
    }
  }
})

test('the loader waits for one march variant of the light it opens in, and that one stands in for the rest', async () => {
  for (const day of [1, 0]) {
    const gate = Promise.withResolvers(), device = makeMockDevice({ asyncGate: (desc) => (desc.label.startsWith('march ') ? gate.promise : null) })
    const asked = []
    const make = device.createRenderPipelineAsync
    device.createRenderPipelineAsync = (desc) => { asked.push(desc.label); return make.call(device, desc) }
    const st = nightShadeSession({ device, day, visPipelines: new PipelineVariants(), drawnShadePipelines: new Set(), secondaryWarmStarted: true, deferMirrors: false })
    initPipelineRegistry(device, { mode: 'play', maxConcurrentCompiles: 64, maxHeavyCompiles: 64, upgrades: true })
    const boot = shadeVariant(st, { mirrors: true, useGtao: true, useSplitRefl: true })
    st.initMirrors = { ...boot, key: shadeKeyOf(boot), pipeline: { label: 'boot march' } }
    st.shadePipelines.set(st.initMirrors.key, st.initMirrors)
    warmActiveShadeVariants(st)
    assert.ok(asked.length >= 4, 'day, night, bounce and ReSTIR variants are all asked for')
    assert.deepEqual(asked.filter((label) => / night/.test(label) && !/ occ/.test(label)), [], 'no night variant without occlusion, the slow ones to compile')
    assert.equal(new Set(asked).size, asked.length, 'and none twice')
    const waited = [...st.shadePipelines.pending()]
    assert.equal(waited.length, day ? 0 : 1, day ? 'the boot march is enough by day' : 'the lamps are waited for by night')
    if (day) { gate.resolve(); continue }
    // What the night floor is asked for as (no `occ`: every night has it here), and that a full night frame is drawn with it and not with the day's shader.
    const floor = shadeVariant(st, { mirrors: true, night: true, useCluster: true, useGtao: true, useSplitRefl: true })
    st.shadePipelines.set(shadeKeyOf(floor), { ...floor, key: shadeKeyOf(floor), pipeline: { label: 'night floor' } })
    const full = shadeVariant(st, { mirrors: true, night: true, occ: true, useCluster: true, useGtao: true, useSplitRefl: true, useGi: true, useRestir: true })
    assert.equal(selectShade(st, full, false, false, false, false).pipeline.label, 'night floor')
    st.localLights.stats.quality = 'medium'
    assert.equal(shadeVariant(st, { night: true }).occ, false, 'lamps that never occlude keep the variant without it')
    gate.resolve()
  }
  // Safari compiles at the first draw, so it is never told to take upgrades: it waits for all of them.
  const st = nightShadeSession()
  st.initMirrors = {}
  warmActiveShadeVariants(st)
  assert.ok([...st.shadePipelines.pending()].length >= 4)
})

test('a night that begins after the shaders were asked for by day still has its lamps when the loader goes (#2591)', async () => {
  const gate = Promise.withResolvers(), device = makeMockDevice({ asyncGate: (desc) => (desc.label.startsWith('march ') ? gate.promise : null) })
  const st = nightShadeSession({ device, day: 1, visPipelines: new PipelineVariants(), drawnShadePipelines: new Set(), secondaryWarmStarted: true, deferMirrors: false, maps: true, coldShadeToken: 0, coldShadeDraws: 0 })
  initPipelineRegistry(device, { mode: 'play', maxConcurrentCompiles: 64, maxHeavyCompiles: 64, upgrades: true })
  const boot = shadeVariant(st, { mirrors: true, useGtao: true, useSplitRefl: true })
  st.initMirrors = { ...boot, key: shadeKeyOf(boot), pipeline: { label: 'boot march' } }
  st.shadePipelines.set(st.initMirrors.key, st.initMirrors)
  warmActiveShadeVariants(st)
  assert.equal([...st.shadePipelines.pending()].length, 0, 'by day nothing is waited for')
  // The sky comes on (a start with its own hour, a world joined at night) and a hidden frame asks for the whole night.
  st.day = 0
  st.localLights.count = 48
  const full = shadeVariant(st, { mirrors: true, night: true, occ: true, useCluster: true, useGtao: true, useSplitRefl: true, useGi: true, useRestir: true })
  assert.equal(selectShade(st, full, false, false, false, false).pipeline.label, 'boot march')
  assert.equal([...st.shadePipelines.pending()].length, 1, 'the lamps are waited for, bounce and ReSTIR are not')
  gate.resolve()
  await Promise.all(st.shadePipelines.pending())
  const lamps = shadeVariant(st, { mirrors: true, night: true, occ: true, useCluster: true, useGtao: true, useSplitRefl: true })
  assert.ok(st.shadePipelines.has(shadeKeyOf(lamps)), 'and they are there when the wait ends')
})

test('the march is lit for the opening the address or the realm asks for, before its shaders are asked for (#2591)', async () => {
  const { lightOpening } = await import('../page/main/atmosphere.ts')
  const opened = (address, own) => {
    const march = { rain: 0, light(sun, day) { this.day = day } }
    lightOpening(march, new URLSearchParams(address), own)
    return march
  }
  assert.ok(opened('hour=18.4&rain=0.7').day < 0.01 && opened('hour=18.4&rain=0.7').rain === 0.7, 'a wet dusk')
  assert.equal(opened('').day, 1, 'no hour: the day it always was')
  assert.ok(opened('', { hour: 22, rain: 1 }).day === 0 && opened('', { hour: 22, rain: 1 }).rain === 1, "the realm's own night")
  assert.equal(opened('hour=12', { hour: 22 }).day, 1, 'the address wins')
})

test('night fallback warmup respects disabled features and tier changes (#2017)', async () => {
  for (const change of [{ giOn: false }, { fastShadeOn: true }, { splitReflOn: false },
    { mirrorsEnabled: false }, { clusterExpected: false }]) {
    const st = nightShadeSession()
    const steps = warmSecondarySteps(st)
    Object.assign(st, change)
    for (const step of steps) await step()
    const unwanted = st.device.createdPipelines.filter(p =>
      p.label.includes('night occ gtao cluster') && p.label.includes('split-refl') && !p.label.includes('restir'))
    assert.deepEqual(unwanted, [], JSON.stringify(change))
  }
})

function makeAtmosphereRecordingDevice(t) {
  const prevShaderStage = globalThis.GPUShaderStage
  const prevBufferUsage = globalThis.GPUBufferUsage
  const prevRenderPass = globalThis.GPURenderPassEncoder
  const prevComputePass = globalThis.GPUComputePassEncoder

  globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
  globalThis.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 }

  const dispatches = []
  class RecordingRenderPassEncoder {
    constructor(label) { this.label = label }
    setPipeline() {}
    setBindGroup() {}
    setVertexBuffer() {}
    draw() {}
    drawIndirect() {}
    end() {}
  }
  class RecordingComputePassEncoder {
    constructor(label) { this.label = label; this.pipeline = null }
    setPipeline(p) { this.pipeline = p }
    setBindGroup() {}
    dispatchWorkgroups(x, y, z) {
      dispatches.push({ passLabel: this.label, pipelineLabel: this.pipeline?.label ?? '', indirect: false, workgroups: [x, y, z] })
    }
    dispatchWorkgroupsIndirect() {
      dispatches.push({ passLabel: this.label, pipelineLabel: this.pipeline?.label ?? '', indirect: true })
    }
    end() {}
  }
  globalThis.GPURenderPassEncoder = RecordingRenderPassEncoder
  globalThis.GPUComputePassEncoder = RecordingComputePassEncoder
  t.after(() => {
    globalThis.GPUShaderStage = prevShaderStage
    globalThis.GPUBufferUsage = prevBufferUsage
    globalThis.GPURenderPassEncoder = prevRenderPass
    globalThis.GPUComputePassEncoder = prevComputePass
  })

  const createdPipelines = []
  const errorScopes = []
  class RecordingDevice extends globalThis.GPUDevice {
    constructor() {
      super()
      this.createdPipelines = createdPipelines
      this.dispatches = dispatches
      this.queue = {
        writeBuffer() {},
        writeTexture() {},
        submit() {},
        async onSubmittedWorkDone() {},
      }
    }
    createShaderModule(desc) { return { label: desc?.label ?? '', getCompilationInfo: async () => ({ messages: [] }) } }
    createSampler(desc) { return { label: desc?.label ?? '' } }
    createBuffer(desc) { return { label: desc?.label ?? '', size: desc?.size ?? 0, destroy() {} } }
    createTexture(desc) {
      return {
        label: desc?.label ?? '',
        createView: () => ({ label: `${desc?.label ?? ''}:view` }),
        destroy() {},
      }
    }
    createBindGroup(desc) { return { label: desc?.label ?? '', layout: desc?.layout } }
    createCommandEncoder(desc) {
      return {
        label: desc?.label ?? '',
        beginRenderPass(pdesc) { return new RecordingRenderPassEncoder(pdesc?.label ?? '') },
        beginComputePass(pdesc) { return new RecordingComputePassEncoder(pdesc?.label ?? '') },
        finish() { return { label: desc?.label ?? '' } },
      }
    }
    pushErrorScope() { errorScopes.push(null) }
    async popErrorScope() { return errorScopes.pop() ?? null }
    async createComputePipelineAsync(desc) {
      const p = { label: desc.label ?? '', sync: false, kind: 'compute', getBindGroupLayout: () => ({}) }
      createdPipelines.push(p)
      return p
    }
    async createRenderPipelineAsync(desc) {
      const p = { label: desc.label ?? '', sync: false, kind: 'render', getBindGroupLayout: () => ({}) }
      createdPipelines.push(p)
      return p
    }
  }
  return new RecordingDevice()
}

test('atmosphere-heat-mirage prewarms and warm-dispatches before handoff on enabled sessions and stays 0-work when disabled (#2017)', async (t) => {
  const { warmFirst5m } = await import('../page/glow/composite.ts')
  const { shouldWarmAtmosphereOptics } = await import('../page/atmosphere-optics.ts')
  const { QUALITY_SPECS } = await import('../page/perf-mode.ts')

  // Predicate checks matching frame-optics.ts
  assert.equal(shouldWarmAtmosphereOptics({
    hasCompute: true, phone: false, tier: 'ultra', fastShade: false, podiumActive: false,
    gpuFluids: QUALITY_SPECS.ultra.gpuFluids, query: new URLSearchParams(), reducedMotion: false,
  }), true, 'ultra desktop enables heat-mirage prewarm')
  for (const tier of ['min', 'med', 'high']) {
    assert.equal(shouldWarmAtmosphereOptics({
      hasCompute: true, phone: false, tier, fastShade: false, podiumActive: false,
      gpuFluids: QUALITY_SPECS[tier].gpuFluids, query: new URLSearchParams(), reducedMotion: false,
    }), false, `${tier} without ?mirage=1 must do zero heat-mirage prewarm`)
  }
  assert.equal(shouldWarmAtmosphereOptics({
    hasCompute: true, phone: false, tier: 'med', fastShade: false, podiumActive: false,
    gpuFluids: QUALITY_SPECS.med.gpuFluids, query: new URLSearchParams('mirage=1'), reducedMotion: false,
  }), true, 'med with ?mirage=1 enables heat-mirage prewarm')
  for (const [label, q, extra] of [
    ['mirage=0', 'mirage=0', {}],
    ['mirage=off', 'mirage=off', {}],
    ['off.has(mirage)', '', { off: new Set(['mirage']) }],
    ['phone', 'mirage=1', { phone: true }],
    ['min+mirage=1', 'mirage=1', { tier: 'min', gpuFluids: 'off' }],
    ['reducedMotion', '', { reducedMotion: true }],
    ['podiumActive', '', { podiumActive: true }],
    ['fastShade', '', { fastShade: true }],
  ]) {
    assert.equal(shouldWarmAtmosphereOptics({
      hasCompute: true, phone: false, tier: 'ultra', fastShade: false, podiumActive: false,
      gpuFluids: QUALITY_SPECS.ultra.gpuFluids, query: new URLSearchParams(q), reducedMotion: false, ...extra,
    }), false, `disabled condition "${label}" must skip heat-mirage prewarm`)
  }

  // Enabled session: warmFirst5m + runHiddenWarmupFrames compiles and warm-dispatches once before markLoaderDismissed.
  {
    const device = makeAtmosphereRecordingDevice(t)
    initPipelineRegistry(device, { activeTier: 'ultra', mode: 'play' })
    const gs = {
      device,
      gpu: { format: 'bgra8unorm' },
      glowMod: {},
      basePipeLayout: {},
      lastPipes: Array(8).fill({}),
      lastMaking: Array(8).fill(false),
      destroyed: false,
      atmosphereOpticsPass: null,
    }
    await warmFirst5m(gs, { optics: false, atmosphereOptics: true, scope: false })
    assert.ok(gs.atmosphereOpticsPass, 'enabled session instantiates atmosphereOpticsPass')
    assert.equal(gs.atmosphereOpticsPass.ready, true, 'warmFirst5m awaits heat-mirage pipeline readiness')
    assert.deepEqual(device.createdPipelines.map((p) => p.label), ['atmosphere-heat-mirage'])

    const warmupRes = await runHiddenWarmupFrames(device, {
      sceneFormat: 'rgba16float',
      displayFormat: 'bgra8unorm',
      frames: 2,
    })
    assert.equal(warmupRes.errors, undefined, `unexpected hidden warmup errors: ${JSON.stringify(warmupRes.errors)}`)
    const preHandoffDispatches = device.dispatches.filter((d) => d.pipelineLabel === 'atmosphere-heat-mirage')
    assert.equal(preHandoffDispatches.length, 1, 'atmosphere-heat-mirage is warm-dispatched once before handoff')
    assert.equal(preHandoffDispatches[0].indirect, true)
    assert.ok(!getPipelineRegistrySnapshot(device).undrawnLabels.includes('atmosphere-heat-mirage'))

    markLoaderDismissed(device)
    const srcTex = device.createTexture({ label: 'scene-color' })
    const depthTex = device.createTexture({ label: 'scene-depth' })
    const src = {
      texture: srcTex,
      color: srcTex.createView(),
      size: [64, 64],
      allocSize: [64, 64],
      bloomSize: [64, 64],
      bloomAllocSize: [64, 64],
    }
    const playEncoder = device.createCommandEncoder({ label: 'play-frame' })
    const out = gs.atmosphereOpticsPass.apply(playEncoder, src, {
      heatMirage: 0.55,
      time: 1.5,
      depthView: depthTex.createView(),
      depthSize: [64, 64],
      forward: [0, 0, -1],
      right: [1, 0, 0],
      up: [0, 1, 0],
      tanHalf: 0.7,
      eyeAboveGroundCells: 18,
    })
    assert.notEqual(out, src, 'first active apply() in play runs heat mirage immediately')
    assert.equal(gs.atmosphereOpticsPass.stats().dispatches, 1)
    assert.equal(device.createdPipelines.length, 1, 'first play apply() compiles 0 additional pipelines')
    const snap = getPipelineRegistrySnapshot(device)
    assert.equal(snap.latePipelineCompiles, 0, '0 late compiles on first active apply()')
    assert.equal(snap.playCompilesStarted, 0, '0 play compiles started on first active apply()')
    assert.equal(snap.coldDrawCount, 0, '0 cold draws on first active apply()')
    gs.atmosphereOpticsPass.destroy()
  }

  // Disabled session: 0 compiles and 0 dispatches.
  {
    const device = makeAtmosphereRecordingDevice(t)
    initPipelineRegistry(device, { activeTier: 'med', mode: 'play' })
    const gs = {
      device,
      gpu: { format: 'bgra8unorm' },
      glowMod: {},
      basePipeLayout: {},
      lastPipes: Array(8).fill({}),
      lastMaking: Array(8).fill(false),
      destroyed: false,
      atmosphereOpticsPass: null,
    }
    await warmFirst5m(gs, { optics: false, atmosphereOptics: false, scope: false })
    await runHiddenWarmupFrames(device, {
      sceneFormat: 'rgba16float',
      displayFormat: 'bgra8unorm',
      frames: 2,
    })
    markLoaderDismissed(device)
    assert.equal(gs.atmosphereOpticsPass, null)
    assert.equal(device.createdPipelines.length, 0, 'disabled session compiles 0 pipelines')
    assert.equal(device.dispatches.length, 0, 'disabled session records 0 dispatches')
  }
})

test('pipelines without a label are named by shader module and entry point in cold-draw telemetry (#2883)', async (t) => {
  const prevRenderPass = globalThis.GPURenderPassEncoder
  const prevComputePass = globalThis.GPUComputePassEncoder
  class RenderPass { setPipeline() {} }
  class ComputePass { setPipeline() {} }
  globalThis.GPURenderPassEncoder = RenderPass
  globalThis.GPUComputePassEncoder = ComputePass
  t.after(() => {
    globalThis.GPURenderPassEncoder = prevRenderPass
    globalThis.GPUComputePassEncoder = prevComputePass
  })
  const module = (label) => ({ label })
  const meta = { warmPhase: 'lazy', allowSync: true }
  const C = [createComputePipelineAsync, createComputePipeline, 'compute']
  const R = [createRenderPipelineAsync, createRenderPipeline, 'render']
  const cases = [
    [C, { compute: { module: module('fog'), entryPoint: 'cs_blur' } }, ':fog:cs_blur'],
    [C, { compute: { module: module('fog') } }, ':fog'],
    [C, { compute: { module: module(''), entryPoint: 'cs_blur' } }, ':cs_blur'],
    [C, { compute: { module: module('') } }, ''],
    [C, {}, ''],
    [R, { vertex: { module: module('rain'), entryPoint: 'vs' }, fragment: { module: module('other'), entryPoint: 'fs', targets: [] } }, ':rain:vs:fs'],
    [R, { vertex: { module: module('') }, fragment: { module: module('rain'), entryPoint: 'fs', targets: [] } }, ':rain:fs'],
    [R, { vertex: { module: module('depth'), entryPoint: 'vs' } }, ':depth:vs'],
    [R, { vertex: { module: module('') } }, ''],
    [R, {}, ''],
  ]
  for (const [[async, sync, kind], descriptor, suffix] of cases) {
    for (const [create, variant] of [[async, kind], [sync, `${kind}-sync`]]) {
      const device = makeMockDevice()
      initPipelineRegistry(device, { activeTier: 'med', mode: 'play' })
      const expected = `(unlabeled-${variant}${suffix})`
      const pipeline = await create(device, descriptor, meta)
      assert.deepEqual(getPipelineRegistrySnapshot(device).undrawnLabels, [expected])
      markLoaderDismissed(device)
      new (kind === 'compute' ? ComputePass : RenderPass)().setPipeline(pipeline)
      assert.deepEqual(getPipelineRegistrySnapshot(device).coldDrawLabels, [expected])

      // A given name always wins over the shader's.
      const named = makeMockDevice()
      initPipelineRegistry(named, { activeTier: 'med', mode: 'play' })
      await create(named, { ...descriptor, label: 'mine' }, { ...meta, shaderId: 'id' })
      await create(named, descriptor, { ...meta, shaderId: 'id' })
      assert.deepEqual(getPipelineRegistrySnapshot(named).undrawnLabels, ['mine', 'id'])
    }
  }
})

test('prioritizeUpgradeCompiles promotes matching queued upgrades ahead of older upgrades while staying below idle/first5m (#2855)', async () => {
  const gates = []
  const started = []
  const device = makeMockDevice({
    asyncGate: (desc) => {
      started.push(desc.label)
      const g = Promise.withResolvers()
      gates.push({ label: desc.label, resolve: g.resolve })
      return g.promise
    },
  })
  initPipelineRegistry(device, { activeTier: 'high', mode: 'play', upgrades: true, maxConcurrentCompiles: 1, maxHeavyCompiles: 1 })
  const desc = (label) => ({ label, vertex: { module: { label }, entryPoint: 'vs' }, fragment: { module: { label }, entryPoint: 'fs', targets: [] } })
  const p0 = createRenderPipelineAsync(device, desc('occupy-slot'), { warmPhase: 'boot' })
  const pOld = createRenderPipelineAsync(device, desc('march day tile:fallback'), { warmPhase: 'upgrade' })
  const pActive = createRenderPipelineAsync(device, desc('march night tile:fallback'), { warmPhase: 'upgrade' })
  const pIdle = createRenderPipelineAsync(device, desc('idle-shader'), { warmPhase: 'idle' })
  markLoaderDismissed(device)

  assert.deepEqual(started, ['occupy-slot'])
  prioritizeUpgradeCompiles(device, 'march night tile:')
  gates.shift().resolve()
  await p0
  await new Promise((r) => setTimeout(r, 10))
  // Idle (priority 3) still runs before promoted upgrade (priority 3.5), which runs before non-promoted upgrade (priority 4).
  assert.deepEqual(started, ['occupy-slot', 'idle-shader'])
  gates.shift().resolve()
  await pIdle
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(started, ['occupy-slot', 'idle-shader', 'march night tile:fallback'])
  gates.shift().resolve()
  await pActive
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(started, ['occupy-slot', 'idle-shader', 'march night tile:fallback', 'march day tile:fallback'])
  gates.shift().resolve()
  await pOld
})
