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

// The checks that march, glow, pieces, wheels, decals, froxel-fog and hero-mesh make no sync compile where async is to be
// had went with those changes to feature/942-async-pipelines (#942): on main those files still compile in the frame, and
// the tracker above is what counts it.
