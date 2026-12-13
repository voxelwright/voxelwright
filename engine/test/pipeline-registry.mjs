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
import {
  createComputePipeline,
  createComputePipelineAsync,
  createRenderPipeline,
  createRenderPipelineAsync,
  enqueueIdlePrewarm,
  FIRST5M_WARMUP_EFFECTS,
  formatOverrideMask,
  getLatePipelineCompiles,
  getPipelineRegistrySnapshot,
  initPipelineRegistry,
  isLoaderDismissed,
  markLoaderDismissed,
  onLatePipelineCompile,
  runHiddenWarmupFrames,
  setPipelineRegistryMode,
  setPipelineRegistryTier,
  startOverlappedPrewarm,
  tickIdlePrewarm,
  tierAllows,
} from '../page/pipeline-registry.ts'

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

test('runHiddenWarmupFrames runs 2 frames covering all 5 first5m effects, awaits onSubmittedWorkDone, and cleans up textures', async () => {
  const dev = makeMockDevice({ workDoneDelayMs: 5 })
  const seenFrames = new Map()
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
        },
      ]),
    ),
  })

  assert.equal(res.skipped, false)
  assert.equal(res.frames, 2)
  assert.deepEqual(res.coveredEffects, ['boost', 'tracers', 'explosions', 'glass', 'rain'])
  for (const eff of FIRST5M_WARMUP_EFFECTS) {
    assert.deepEqual(seenFrames.get(eff), [0, 1], `${eff} ran on both hidden warmup frames`)
  }
  assert.equal(dev.submits, 2, 'submitted 2 hidden command buffers')
  assert.equal(dev.workDoneCalls, 1, 'awaited device.queue.onSubmittedWorkDone()')
  assert.equal(dev.createdTextures, 4)
  assert.equal(dev.destroyedTextures, 4, 'all temporary warmup textures destroyed cleanly')
  const snap = getPipelineRegistrySnapshot(dev)
  assert.equal(snap.warmupFrames, 2)
  assert.deepEqual(snap.warmupCoveredEffects, ['boost', 'tracers', 'explosions', 'glass', 'rain'])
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

  // Studio shader compiles after dismiss must NOT count as late.
  await createRenderPipelineAsync(dev, { label: 'workbench-preview', fragment: {} }, { warmPhase: 'studio', shaderId: 'car-preview' })
  assert.equal(events.length, 0)

  // Non-studio pipelines compiled after dismiss MUST emit structured events.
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

  assert.equal(events.length, 2, 'only non-studio compiles in non-studio mode emit latePipelineCompile')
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
