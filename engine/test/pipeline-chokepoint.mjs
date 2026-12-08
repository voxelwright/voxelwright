// Unit & regression tests for the central GPU pipeline chokepoint and play-reachable sync compile fixes (#935):
//   1. installPipelineChokepoint(device): idempotency, boot concurrency, post-boot 1-at-a-time FIFO queue
//      (with rejection isolation), readback/tool allow-list, sync offenders + listener, and resetWindow().
//   2. Behavioral zero-sync-compile regression checks with chokepoint-wrapped mock devices across:
//      march.ts (underwater canReuseLast, ownedDecals, probeShade), glow.ts (ensureLookAsync),
//      pieces.ts (rgba16float alphaPipes), wheels.ts (rgba16float alphaPipeline),
//      decals.ts, froxel-fog.ts, and hero-mesh.ts.
//
//   node engine/test/pipeline-chokepoint.mjs
import test from 'node:test'
import assert from 'node:assert/strict'

Object.defineProperty(globalThis, 'navigator', {
  value: { maxTouchPoints: 0, userAgent: 'Mozilla/5.0 Chrome/158.0' },
  configurable: true,
})
globalThis.screen ??= { width: 1280, height: 720 }
globalThis.location ??= { search: '?gtao=0&sun_compute=0&gi=0', href: 'http://localhost/' }
globalThis.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 }
globalThis.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
globalThis.GPUMapMode ??= { READ: 1, WRITE: 2 }
globalThis.GPUColorWrite ??= { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 }

const { installPipelineChokepoint, getPipelineTracker } = await import('../probe/gpu.ts')
const { marcher, SHADOWS, MIRRORS, UNDER } = await import('../page/march.ts')
const { glow } = await import('../page/glow.ts')
const { pieces } = await import('../page/pieces.ts')
const { wheels } = await import('../page/wheels.ts')
const { createDecalSystem } = await import('../page/decals.ts')
const { createFroxelFog } = await import('../page/froxel-fog.ts')
const { createHeroRenderer } = await import('../page/hero-mesh.ts')
const { packHeroMesh } = await import('../sf/hero-mesh.mjs')
const { createHash } = await import('node:crypto')

function makeMockDevice(opts = {}) {
  let nextPipeId = 1
  const pendingAsync = []
  let activeRawInFlight = 0
  let maxRawInFlight = 0

  const makeMockTexture = () => ({ createView: () => ({ __view: true }), destroy() {} })
  const makeMockBuffer = (size = 64) => ({
    size,
    destroy() {},
    mapAsync: async () => {},
    getMappedRange: () => new ArrayBuffer(size),
    unmap() {},
  })

  const makePipe = (label, sync) => ({ __id: nextPipeId++, label, sync, getBindGroupLayout: () => ({}) })

  const renderPassLabels = []
  const computePassLabels = []
  const device = {
    features: new Set(opts.features ?? ['shader-f16', 'rg11b10ufloat-renderable']),
    limits: {
      minUniformBufferOffsetAlignment: 256,
      maxStorageBufferBindingSize: 1 << 28,
      maxBufferSize: 1 << 28,
      maxTextureDimension3D: 2048,
    },
    lost: new Promise(() => {}),
    pushErrorScope() {},
    popErrorScope: async () => null,
    createShaderModule({ label }) {
      return { label, async getCompilationInfo() { return { messages: [] } } }
    },
    createBuffer(desc) { return makeMockBuffer(desc?.size ?? 64) },
    createTexture() { return makeMockTexture() },
    createSampler() { return {} },
    createBindGroupLayout() { return {} },
    createPipelineLayout() { return {} },
    createBindGroup() { return {} },
    createRenderPipeline(desc) {
      return makePipe(desc?.label ?? 'render', true)
    },
    createComputePipeline(desc) {
      return makePipe(desc?.label ?? 'compute', true)
    },
    createRenderPipelineAsync(desc) {
      const label = desc?.label ?? 'render'
      if (opts.onAsyncCompile) return opts.onAsyncCompile('render', desc)
      activeRawInFlight++
      if (activeRawInFlight > maxRawInFlight) maxRawInFlight = activeRawInFlight
      if (opts.holdAsync) {
        return new Promise((resolve, reject) => {
          pendingAsync.push({
            kind: 'render',
            label,
            resolve: (val) => { activeRawInFlight--; resolve(val ?? makePipe(label, false)) },
            reject: (err) => { activeRawInFlight--; reject(err) },
          })
        })
      }
      return Promise.resolve().then(() => {
        activeRawInFlight--
        return makePipe(label, false)
      })
    },
    createComputePipelineAsync(desc) {
      const label = desc?.label ?? 'compute'
      if (opts.onAsyncCompile) return opts.onAsyncCompile('compute', desc)
      activeRawInFlight++
      if (activeRawInFlight > maxRawInFlight) maxRawInFlight = activeRawInFlight
      if (opts.holdAsync) {
        return new Promise((resolve, reject) => {
          pendingAsync.push({
            kind: 'compute',
            label,
            resolve: (val) => { activeRawInFlight--; resolve(val ?? makePipe(label, false)) },
            reject: (err) => { activeRawInFlight--; reject(err) },
          })
        })
      }
      return Promise.resolve().then(() => {
        activeRawInFlight--
        return makePipe(label, false)
      })
    },
    createCommandEncoder() {
      return {
        beginRenderPass(desc) {
          if (desc?.label) renderPassLabels.push(desc.label)
          return {
            setViewport() {},
            setScissorRect() {},
            setPipeline() {},
            setBindGroup() {},
            setVertexBuffer() {},
            setIndexBuffer() {},
            draw() {},
            drawIndexed() {},
            end() {},
          }
        },
        copyBufferToBuffer() {},
        clearBuffer() {},
        beginComputePass(desc) {
          if (desc?.label) computePassLabels.push(desc.label)
          return { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, dispatchWorkgroupsIndirect() {}, end() {} }
        },
        finish() { return {} },
      }
    },
    queue: {
      writeBuffer() {},
      writeTexture() {},
      submit() {},
      onSubmittedWorkDone: () => Promise.resolve(),
    },
  }

  return {
    device,
    pendingAsync,
    renderPassLabels,
    computePassLabels,
    getActiveRawInFlight: () => activeRawInFlight,
    getMaxRawInFlight: () => maxRawInFlight,
    resetMaxRawInFlight: () => { maxRawInFlight = activeRawInFlight },
  }
}

test('installPipelineChokepoint: boot concurrency, post-boot FIFO queue, allow-list, offenders, and resetWindow', async () => {
  const mock = makeMockDevice({ holdAsync: true })
  const tracker = installPipelineChokepoint(mock.device)
  assert.equal(installPipelineChokepoint(mock.device), tracker, 'installPipelineChokepoint must be idempotent')
  assert.equal(getPipelineTracker(mock.device), tracker, 'getPipelineTracker returns installed tracker')

  tracker.declareWarmSet(4)
  tracker.markWarmStep()
  tracker.markWarmStep(2)
  assert.equal(tracker.snapshot().warmed, 3)
  assert.equal(tracker.snapshot().total, 4)

  // Boot phase (postBootQueueActive = false): concurrent async compiles run in parallel.
  assert.equal(tracker.snapshot().postBootQueueActive, false)
  const bootPromises = [
    mock.device.createRenderPipelineAsync({ label: 'boot-r1' }),
    mock.device.createRenderPipelineAsync({ label: 'boot-r2' }),
    mock.device.createComputePipelineAsync({ label: 'boot-c1' }),
    mock.device.createComputePipelineAsync({ label: 'boot-c2' }),
  ]
  assert.equal(tracker.snapshot().inFlight, 4)
  assert.equal(tracker.snapshot().peakInFlight, 4)
  assert.equal(tracker.snapshot().peakInFlightPostBoot, 0)
  assert.equal(mock.getActiveRawInFlight(), 4)
  for (const item of mock.pendingAsync.splice(0)) item.resolve()
  await Promise.all(bootPromises)
  assert.equal(tracker.snapshot().inFlight, 0)
  assert.equal(tracker.snapshot().asyncTotal, 4)

  // resetWindow clears windowed counters while preserving ready / warm progress.
  tracker.markReady(true)
  tracker.resetWindow()
  {
    const s = tracker.snapshot()
    assert.equal(s.syncTotal, 0)
    assert.equal(s.syncAfterReady, 0)
    assert.equal(s.syncAllowed, 0)
    assert.equal(s.syncOffenders.length, 0)
    assert.equal(s.asyncTotal, 0)
    assert.equal(s.peakInFlight, 0)
    assert.equal(s.peakInFlightPostBoot, 0)
    assert.equal(s.ready, true)
    assert.equal(s.warmed, 3)
    assert.equal(s.total, 4)
  }

  // Post-boot phase: 8 concurrent render/compute async calls execute strictly 1 at a time,
  // and a rejected compile never wedges subsequent queued compiles.
  tracker.setPostBootQueue(true)
  assert.equal(tracker.snapshot().postBootQueueActive, true)
  mock.resetMaxRawInFlight()

  const order = []
  const postPromises = Array.from({ length: 8 }, (_, i) => {
    const p = i % 2 === 0
      ? mock.device.createRenderPipelineAsync({ label: `post-r-${i}` })
      : mock.device.createComputePipelineAsync({ label: `post-c-${i}` })
    return p.then(
      (pipe) => { order.push(`ok:${i}:${pipe.label}`); return pipe },
      (err) => { order.push(`err:${i}:${err.message}`); return null },
    )
  })

  // Drain queued items one by one as each enters the raw device.
  for (let i = 0; i < 8; i++) {
    for (let spin = 0; spin < 10 && mock.pendingAsync.length === 0; spin++) {
      await Promise.resolve()
    }
    assert.equal(mock.pendingAsync.length, 1, `exactly 1 compile active at queue step ${i}`)
    assert.equal(tracker.snapshot().inFlight, 1)
    const next = mock.pendingAsync.shift()
    if (i === 2) next.reject(new Error('boom'))
    else next.resolve()
  }
  await Promise.all(postPromises)
  assert.equal(mock.getMaxRawInFlight(), 1, 'raw device never saw >1 concurrent post-boot compile')
  assert.equal(tracker.snapshot().peakInFlightPostBoot, 1, 'peakInFlightPostBoot stays strictly <= 1')
  assert.equal(tracker.snapshot().inFlight, 0)
  assert.equal(tracker.snapshot().asyncTotal, 8)
  assert.ok(order[2].startsWith('err:2:boom'), 'rejected item surfaced its error to its caller')
  assert.ok(order[7].startsWith('ok:7:post-c-7'), 'subsequent items completed cleanly after rejection')

  // Readback/tool allow-list vs non-allowed sync compiles after ready.
  tracker.resetWindow()
  const events = []
  const unsub = tracker.onSyncCompile((off) => events.push(off))

  for (const allowedLabel of [
    'readback',
    'march readback (rgba8unorm)',
    'fsIds',
    'far-ids',
    'buffer-qa-pack',
    'shader-probe-hdr-pipe',
    'oracle-raw',
    'podium-refl-color',
    'probe-test',
  ]) {
    assert.equal(tracker.isReadbackOrToolLabel(allowedLabel), true, `${allowedLabel} should be allow-listed`)
    mock.device.createRenderPipeline({ label: allowedLabel })
  }
  assert.equal(tracker.snapshot().syncAllowed, 9)
  assert.equal(tracker.snapshot().syncAfterReady, 0)
  assert.equal(tracker.snapshot().syncOffenders.length, 0)
  assert.equal(events.length, 0)

  mock.device.createRenderPipeline({ label: 'glow lastLook' })
  mock.device.createComputePipeline({ label: 'march vis under' })
  {
    const s = tracker.snapshot()
    assert.equal(s.syncTotal, 11)
    assert.equal(s.syncAllowed, 9)
    assert.equal(s.syncAfterReady, 2)
    assert.equal(s.syncOffenders.length, 2)
    assert.equal(s.syncOffenders[0].label, 'glow lastLook')
    assert.equal(s.syncOffenders[0].kind, 'render')
    assert.equal(s.syncOffenders[0].afterReady, true)
    assert.equal(s.syncOffenders[0].allowed, false)
    assert.equal(s.syncOffenders[1].kind, 'compute')
    assert.equal(events.length, 2)
  }

  unsub()
  for (let i = 0; i < 70; i++) {
    mock.device.createRenderPipeline({ label: `spam-${i}` })
  }
  assert.equal(events.length, 2, 'unsubscribe stopped delivering sync compile events')
  assert.equal(tracker.snapshot().syncOffenders.length, 64, 'syncOffenders ring is capped at 64 entries')
})

test('march.ts: underwater dive/surface reuses lastDrawnShade, ownedDecals & probeShade warm async with 0 sync compiles', async () => {
  const mock = makeMockDevice()
  const tracker = installPipelineChokepoint(mock.device)
  const fakeWorld = {
    options: { grid: [8, 8, 8], surveyedWalls: true, bricks: true, fineSun: false, fine: 0 },
    levels: Array.from({ length: 8 }, (_, i) => ({
      index: i, grid: [8, 8, 8], origin: [0, 0, 0], whole: { low: [0, 0, 0], high: [8, 8, 8] }, roof: 1000, roofs: [1000, 1000, 1000, 1000],
    })),
    stride: 1024,
    poolBuffer: mock.device.createBuffer({ size: 4096 }),
    topBuffer: mock.device.createBuffer({ size: 4096 }),
    flush() {},
    wholeFrom() { return 0 },
    info() { return { origin: [0, 0, 0], wrap: [0, 0, 0], roof: 1000, roofs: [1000, 1000, 1000, 1000] } },
  }
  const m = await marcher(mock.device, 'rg11b10ufloat', fakeWorld, false, true, [440, 755])
  tracker.markReady(true)
  tracker.setPostBootQueue(true)
  tracker.resetWindow()

  const tgt = { color: { __view: true }, depth: { __view: true }, size: [440, 755], allocSize: [440, 755], format: 'rg11b10ufloat' }
  const view = { eye: [100, 50, 100], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.5 }
  m.draw(mock.device.createCommandEncoder(), tgt, view, SHADOWS | MIRRORS, 0)

  // Dive underwater (both via UNDER flag and m.under = true): zero sync compiles!
  m.under = true
  m.draw(mock.device.createCommandEncoder(), tgt, view, SHADOWS | UNDER, 0)
  assert.equal(tracker.snapshot().syncAfterReady, 0, 'underwater entry must not sync-compile shade or vis pipelines')
  assert.equal(m.shadeDrawn.wanted, false, 'underwater entry reuses lastDrawnShade while underwater variant warms')

  // Wait for async underwater compile to settle, draw underwater, then surface: zero sync compiles!
  await m.whenWarm()
  m.draw(mock.device.createCommandEncoder(), tgt, view, SHADOWS | UNDER, 0)
  assert.equal(m.shadeDrawn.wanted, true, 'underwater pipeline activates once async warm finishes')
  m.under = false
  m.draw(mock.device.createCommandEncoder(), tgt, view, SHADOWS | MIRRORS, 0)
  assert.equal(tracker.snapshot().syncAfterReady, 0, 'underwater steady & exit must produce 0 sync compiles')

  // ownedDecals with an unwarmed target format + probeShade: zero sync compiles!
  const decals = await m.ensureDecalSystem(32)
  decals.addBlastScorch([105, 50, 100], [0, 0, -1], 6, 1, 1)
  mock.renderPassLabels.length = 0
  decals.apply(mock.device.createCommandEncoder(), {
    target: { __view: true },
    format: 'rgba8unorm',
    vis0: { __view: true },
    view,
    aspect: 1.5,
  })
  assert.equal(mock.renderPassLabels.includes('world-decals-apply'), false, 'ownedDecals skips draw while unwarmed format compiles')
  const probeQuery = mock.device.createBuffer({ size: 64 })
  m.probeShade(mock.device.createCommandEncoder(), tgt, probeQuery, { __view: true }, [0, 0, 8, 8])
  assert.equal(mock.renderPassLabels.includes('march-shade-probe'), false, 'probeShade skips draw while async pipeline compiles')
  assert.equal(tracker.snapshot().syncTotal, 0, 'ownedDecals and probeShade must warm async without sync compiles')
  await new Promise((r) => setTimeout(r, 10))
  m.probeShade(mock.device.createCommandEncoder(), tgt, probeQuery, { __view: true }, [0, 0, 8, 8])
  assert.equal(mock.renderPassLabels.includes('march-shade-probe'), true, 'probeShade draws once async compile resolves')
  assert.equal(tracker.snapshot().syncTotal, 0)
})

test('glow.ts, pieces.ts, wheels.ts, decals.ts, froxel-fog.ts, and hero-mesh.ts produce 0 sync compiles when async is available', async () => {
  const prevRaf = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = (cb) => setImmediate(cb)
  try {
    // 1. glow.ts: enabling motion blur + DoF + look warms asynchronously with 0 sync compiles.
    {
      const mock = makeMockDevice()
      const tracker = installPipelineChokepoint(mock.device)
      const g = await glow({
        adapter: {},
        device: mock.device,
        format: 'bgra8unorm',
        sceneFormat: 'rg11b10ufloat',
        canF16: true,
        canTime: false,
        faults: [],
        ledger: { snapshot: () => ({}) },
        pipelines: tracker,
        onLost() {},
      })
      tracker.markReady(true)
      tracker.setPostBootQueue(true)
      tracker.resetWindow()

      const src = { texture: {}, color: { __view: true }, size: [64, 64], allocSize: [64, 64] }
      const look = {
        mode: 'poster',
        motionBlur: 0.6,
        dof: { focusDepth: 20, aperture: 4 },
        buffers: {
          vis0: { __view: true },
          vis1: { __view: true },
          surfaceAux: { __view: true },
          velocity: { __view: true },
          depth: { __view: true },
        },
      }
      g(mock.device.createCommandEncoder(), src, { __view: true }, 0, 0, [1.25, 0.35], 0, [1, 1, 1], 0, 0, null, { __view: true }, null, look)
      assert.equal(tracker.snapshot().syncAfterReady, 0, 'glow look activation must not sync-compile')
      assert.equal(mock.computePassLabels.includes('glow-motion-blur'), false, 'glow skips look compute passes while warming')
      await g.warmLook()
      g(mock.device.createCommandEncoder(), src, { __view: true }, 0, 0, [1.25, 0.35], 0, [1, 1, 1], 0, 0, null, { __view: true }, null, look)
      assert.equal(mock.computePassLabels.includes('glow-motion-blur'), true, 'glow runs look passes once warmLook resolves')
      assert.equal(tracker.snapshot().syncAfterReady, 0, 'glow after warmLook resolves must have 0 sync compiles')
      g.destroy()
    }

    // 2. pieces.ts: rgba16float alpha pass while format is rg11b10ufloat skips draw until async warm resolves.
    {
      const mock = makeMockDevice()
      const tracker = installPipelineChokepoint(mock.device)
      // Delay rgba16float alpha compile specifically so prepare() hits !alphaPipes.
      const origAsync = mock.device.createRenderPipelineAsync.bind(mock.device)
      let releaseAlpha
      const alphaHeld = new Promise((r) => { releaseAlpha = r })
      mock.device.createRenderPipelineAsync = (desc) => {
        if (desc?.fragment?.targets?.[0]?.format === 'rgba16float') {
          return alphaHeld.then(() => origAsync(desc))
        }
        return origAsync(desc)
      }
      const mockMarch = {
        looks: {}, globals: {}, sun: { all: {} }, localLights: { buffer: {} }, tubeLights: { buffer: {} }, knobs: { buffer: {} },
        panes: () => ({ __view: true }),
      }
      const ps = await pieces(mock.device, 'rg11b10ufloat', mockMarch)
      const p = ps.add({ faces: Uint32Array.of(2 | (2 << 10) | (2 << 20), 1 | (12 << 16)), low: [0, 0, 0], size: [4, 4, 4], com: [0, 0, 0] }, true)
      p.pos = [10, 5, 0]
      tracker.markReady(true)
      tracker.resetWindow()

      const cam = { eye: [0, 5, 0], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.7 }
      const rgba16Target = { size: [64, 64], format: 'rgba16float', color: { __view: true }, depth: { __view: true } }
      ps.prepare(rgba16Target, cam, [0, 1, 0])
      const setPipelines = []
      const pass = { setPipeline: (pp) => setPipelines.push(pp), setBindGroup() {}, setVertexBuffer() {}, draw() {} }
      ps.record(pass)
      ps.recordGlass(pass)
      assert.equal(tracker.snapshot().syncAfterReady, 0, 'pieces rgba16float alpha draw must not sync-compile')
      assert.equal(setPipelines.length, 0, 'pieces skips drawing to rgba16float while alphaPipes is compiling')
      releaseAlpha()
      await new Promise((r) => setTimeout(r, 10))
      ps.prepare(rgba16Target, cam, [0, 1, 0])
      ps.record(pass)
      assert.equal(setPipelines.length, 1, 'pieces draws once alphaPipes finishes async compile')
      assert.equal(tracker.snapshot().syncAfterReady, 0)
      p.destroy()
    }

    // 3. wheels.ts: rgba16float alpha pass skips until async warm resolves.
    {
      const mock = makeMockDevice()
      const tracker = installPipelineChokepoint(mock.device)
      const origAsync = mock.device.createRenderPipelineAsync.bind(mock.device)
      let releaseAlpha
      const alphaHeld = new Promise((r) => { releaseAlpha = r })
      mock.device.createRenderPipelineAsync = (desc) => {
        if (desc?.fragment?.targets?.[0]?.format === 'rgba16float') {
          return alphaHeld.then(() => origAsync(desc))
        }
        return origAsync(desc)
      }
      const wh = await wheels(mock.device, 'rg11b10ufloat', mock.device.createBuffer({ size: 64 }))
      wh.step(1 / 60, [{
        id: 1, pos: [10, 2, 0], rot: [0, 0, 0, 1],
        size: [16, 8, 8], low: [0, 0, 0], bornLow: [0, 0, 0], bornCom: [8, 4, 4],
        front: 0, steerLimit: 0.55, topSpeed: 200, hasFine: false,
        feet: [
          { at: [4, 0, 1], radius: 1.5, reach: 3, steers: true },
          { at: [4, 0, 7], radius: 1.5, reach: 3, steers: true },
        ],
      }], () => 0)
      tracker.markReady(true)
      tracker.resetWindow()
      const cam = { eye: [0, 5, 0], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.7 }
      const ok1 = wh.prepare({ size: [64, 64], format: 'rgba16float' }, cam)
      assert.equal(ok1, false, 'wheels skips prepare while rgba16float alphaPipeline is warming')
      assert.equal(tracker.snapshot().syncAfterReady, 0, 'wheels rgba16float alpha pass must not sync-compile')
      releaseAlpha()
      await new Promise((r) => setTimeout(r, 10))
      const ok2 = wh.prepare({ size: [64, 64], format: 'rgba16float' }, cam)
      assert.equal(ok2, true, 'wheels draws once async alphaPipeline resolves')
      assert.equal(tracker.snapshot().syncAfterReady, 0)
    }

    // 4. decals.ts: unwarmed format warms async and skips apply() until ready.
    {
      const mock = makeMockDevice()
      const tracker = installPipelineChokepoint(mock.device)
      const ds = await createDecalSystem(mock.device, 16)
      ds.addBlastScorch([10, 0, 0], [0, 1, 0], 4, 1, 1)
      tracker.markReady(true)
      tracker.resetWindow()
      const cam = { eye: [0, 5, 0], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.7 }
      mock.renderPassLabels.length = 0
      ds.apply(mock.device.createCommandEncoder(), {
        target: { __view: true }, format: 'rgba8unorm', vis0: { __view: true }, view: cam, aspect: 1.5,
      })
      assert.equal(mock.renderPassLabels.includes('world-decals-apply'), false, 'decals.apply skips draw while unwarmed format compiles')
      assert.equal(tracker.snapshot().syncAfterReady, 0, 'decals.apply must not sync-compile unwarmed format')
      await new Promise((r) => setTimeout(r, 10))
      ds.apply(mock.device.createCommandEncoder(), {
        target: { __view: true }, format: 'rgba8unorm', vis0: { __view: true }, view: cam, aspect: 1.5,
      })
      assert.equal(mock.renderPassLabels.includes('world-decals-apply'), true, 'decals.apply draws once async compile resolves')
      assert.equal(tracker.snapshot().syncAfterReady, 0)
      ds.destroy()
    }

    // 5. froxel-fog.ts: unwarmed composite format warms async and skips composite() until ready.
    {
      const mock = makeMockDevice()
      const tracker = installPipelineChokepoint(mock.device)
      const fog = await createFroxelFog(mock.device, [8, 8, 8])
      tracker.markReady(true)
      tracker.resetWindow()
      const cam = { eye: [0, 5, 0], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.7 }
      mock.renderPassLabels.length = 0
      fog.apply(mock.device.createCommandEncoder(), {
        target: { __view: true }, format: 'rgba8unorm', depth: { __view: true },
      })
      assert.equal(mock.renderPassLabels.includes('froxel-composite'), false, 'froxel-fog.apply skips composite while unwarmed format compiles')
      assert.equal(tracker.snapshot().syncAfterReady, 0, 'froxel-fog.apply must not sync-compile unwarmed format')
      await new Promise((r) => setTimeout(r, 10))
      fog.apply(mock.device.createCommandEncoder(), {
        target: { __view: true }, format: 'rgba8unorm', depth: { __view: true },
      })
      assert.equal(mock.renderPassLabels.includes('froxel-composite'), true, 'froxel-fog.apply draws composite once async compile resolves')
      assert.equal(tracker.snapshot().syncAfterReady, 0)
      fog.destroy()
    }

    // 6. hero-mesh.ts: inBrowser + async device queues async warm and skips missing variant until resolved.
    {
      const mock = makeMockDevice()
      const tracker = installPipelineChokepoint(mock.device)
      const mesh = {
        vertices: Float32Array.of(
          0, 0, 0, 0, 0, 1, 0, 0,
          1, 0, 0, 0, 0, 1, 1, 0,
          0, 1, 0, 0, 0, 1, 0, 1,
        ),
        tags: Uint8Array.of(6, 0, 5, 0, 6, 0, 5, 0, 6, 0, 5, 0),
        ranges: Uint32Array.of(0, 3, 6, 5),
        indices: Uint16Array.of(0, 1, 2),
        atlas: new Uint8Array(128 * 128 * 4),
      }
      const hms = packHeroMesh(mesh)
      const sha = createHash('sha256').update(hms).digest('hex')
      const mockFetch = async () => ({
        ok: true,
        status: 200,
        arrayBuffer: async () => hms.buffer.slice(hms.byteOffset, hms.byteOffset + hms.byteLength),
      })
      const renderer = await createHeroRenderer(mock.device, mockFetch, 'rgba16float')
      const baseline = { size: [4, 4, 4], kinds: new Uint16Array(64).fill(0x010c) }
      const skin = await renderer.loadSkin('car:1', 1, {
        descriptor: { version: 1, url: '/a.hms', sha256: sha, byteLength: hms.byteLength },
        baseline,
      })
      tracker.markReady(true)
      tracker.resetWindow()

      const dummy = mock.device.createBuffer({ size: 64 })
      const view = {
        vp: new Float32Array(16), eye: [0, 0, 0], sun: [0, 1, 0, 1], sunColour: [1, 1, 1, 1],
        ambient: [0.2, 0.2, 0.2, 1], tubeAnchor: [0, 0, 0], tubeLights: dummy, knobs: dummy,
      }
      const frame1 = renderer.prepare(
        view,
        { width: 64, height: 64, format: 'bgra8unorm' },
        { ndcJitter: [0, 0], writeVelocity: false, main: true },
        [{ skin, worldMat: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] }],
      )
      const drawnPipes1 = []
      frame1.recordOpaque({
        setPipeline: (p) => drawnPipes1.push(p),
        setBindGroup() {},
        setVertexBuffer() {},
        setIndexBuffer() {},
        drawIndexed() {},
        draw() {},
      })
      frame1.discard()
      assert.equal(tracker.snapshot().syncAfterReady, 0, 'hero-mesh draw must not sync-compile missing format variant in browser')
      assert.equal(drawnPipes1.length, 0, 'hero-mesh skips drawing variant while async compile is in flight')

      await new Promise((r) => setTimeout(r, 15))
      const frame2 = renderer.prepare(
        view,
        { width: 64, height: 64, format: 'bgra8unorm' },
        { ndcJitter: [0, 0], writeVelocity: false, main: true },
        [{ skin, worldMat: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] }],
      )
      const drawnPipes2 = []
      frame2.recordOpaque({
        setPipeline: (p) => drawnPipes2.push(p),
        setBindGroup() {},
        setVertexBuffer() {},
        setIndexBuffer() {},
        drawIndexed() {},
        draw() {},
      })
      frame2.discard()
      assert.equal(drawnPipes2.length, 1, 'hero-mesh draws once async variant compile resolves')
      assert.equal(tracker.snapshot().syncAfterReady, 0)
      skin.release()
      renderer.destroy()
    }
  } finally {
    if (prevRaf) globalThis.requestAnimationFrame = prevRaf
    else delete globalThis.requestAnimationFrame
  }
})
