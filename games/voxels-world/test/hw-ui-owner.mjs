// The SF page's hw-ui owner (#1736): it mounts the hardware UI behind the loader as a warm-up provider, and a device
// lost while that mount prewarms never publishes it. The renderer itself is engine/test/hw-ui-gpu.mjs's.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

test('the SF page mounts hw-ui behind the loader as a warm-up provider and prewarms it (#1736)', () => {
  const ownerSrc = readFileSync(new URL('../places/sf/main/hw-ui-owner.ts', import.meta.url), 'utf8')
  assert.match(ownerSrc, /registerWarmupProvider\(\{[\s\S]{0,80}id: 'hw-ui'/, 'hw-ui-owner registers a hw-ui warm-up provider')
  assert.match(ownerSrc, /prewarm: !isLoaderDismissed\(curDev\)/, 'the page prewarms hw-ui only behind the loader')
  const wiringSrc = readFileSync(new URL('../places/sf/main/graphics-wiring.ts', import.meta.url), 'utf8')
  assert.match(wiringSrc, /onReleaseScreenTargets[\s\S]{0,300}hwUi\?\.releaseScreenTargets\?\.\(\)/, 'onReleaseScreenTargets releases hw-ui screen surfaces before rotation drain (#2114)')
})

test('a device lost while hw-ui prewarms never publishes its mount, and the replacement device mounts (#1736)', async () => {
  const { createHwUiOwner } = await import('../places/sf/main/hw-ui-owner.ts')
  const stubs = {
    location: { search: '' },
    localStorage: { getItem: () => null },
    document: { documentElement: { getAttribute: () => null } },
    matchMedia: undefined,
  }
  const saved = Object.fromEntries(Object.keys(stubs).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]))
  for (const [k, v] of Object.entries(stubs)) Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true })
  try {
    const pending = []
    const mount = () => new Promise((resolve) => pending.push(resolve))
    const made = (name) => { const m = { name, destroyed: false, destroy() { this.destroyed = true } }; return m }
    let lost = false
    const gpu = {
      device: { name: 'old' }, gpu: { format: 'bgra8unorm' }, gpuGeneration: 0, hwUi: null,
      deviceLoss: { isLost: () => lost }, graphics: { activeTier: 'med' },
      pipelines: { registerWarmupProvider: () => () => {} },
    }
    const ctx = { services: { env: { canvas: {} }, gpu } }
    const { mountHwUiIfWanted } = createHwUiOwner({ mount })
    mountHwUiIfWanted(ctx)
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(pending.length, 1, 'the first device mounts')
    // Recovery: the device is lost, the generation moves on and `hwUi` is cleared, while the old prewarm is still going.
    lost = true
    gpu.gpuGeneration++
    gpu.hwUi = null
    const stale = made('old')
    pending[0](stale) // (its prewarm rejected; the mount caught that and resolved anyway)
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(gpu.hwUi, null, "the lost device's mount is not published")
    assert.equal(stale.destroyed, true, 'and is destroyed')
    // The replacement device comes up and asks again.
    lost = false
    gpu.device = { name: 'new' }
    mountHwUiIfWanted(ctx)
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(pending.length, 2, 'the replacement device mounts')
    const fresh = made('new')
    pending[1](fresh)
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(gpu.hwUi, fresh, "the replacement device's mount is published")
  } finally {
    for (const [k, d] of Object.entries(saved)) {
      if (d) Object.defineProperty(globalThis, k, d)
      else delete globalThis[k]
    }
  }
})

test('hw-ui releases screen surfaces on releaseScreenTargets and on post-allocation failure (#2114)', async () => {
  const prevGlobals = {
    GPUShaderStage: globalThis.GPUShaderStage,
    GPUBufferUsage: globalThis.GPUBufferUsage,
    GPUTextureUsage: globalThis.GPUTextureUsage,
  }
  globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
  globalThis.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 }
  globalThis.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }
  try {
    const { createHwUiRenderer } = await import('../../../engine/page/hw-ui/gpu.ts')
    const { mountHwUi } = await import('../../../engine/page/hw-ui/mount.ts')
    let pyramidLive = 0
    let submitShouldThrow = false
    const stubDevice = {
      features: new Set(),
      lost: new Promise(() => {}),
      pushErrorScope() {},
      popErrorScope: async () => null,
      createShaderModule() { return { getCompilationInfo: async () => ({ messages: [] }) } },
      createBindGroupLayout(d) { return { label: d?.label } },
      createPipelineLayout(d) { return { label: d?.label } },
      createSampler() { return {} },
      async createComputePipelineAsync(d) { return { label: d?.label } },
      async createRenderPipelineAsync(d) { return { label: d?.label } },
      createBuffer(d) { return { label: d?.label, destroy() {} } },
      createTexture(d) {
        const isPyramid = d?.label === 'hw-ui-pyramid'
        if (isPyramid) pyramidLive++
        let destroyed = false
        return {
          label: d?.label,
          width: d?.size?.[0] ?? 1,
          height: d?.size?.[1] ?? 1,
          createView() { return { label: d?.label } },
          destroy() {
            if (!destroyed) {
              destroyed = true
              if (isPyramid) pyramidLive--
            }
          },
        }
      },
      createBindGroup(d) { return { label: d?.label } },
      createCommandEncoder() {
        return {
          beginComputePass() { return { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} } },
          beginRenderPass() { return { setViewport() {}, setScissorRect() {}, setPipeline() {}, setBindGroup() {}, setVertexBuffer() {}, draw() {}, end() {} } },
          finish() { return {} },
        }
      },
      queue: {
        writeBuffer() {},
        submit() { if (submitShouldThrow) throw new Error('injected submit failure') },
      },
    }

    // 1. Direct renderer: encode allocates pyramid; releaseScreenTargets frees it without destroying pipelines.
    const renderer = await createHwUiRenderer(stubDevice, { format: 'bgra8unorm', lazy: false })
    renderer.setPrimitives([{ kind: 'knob', x: 10, y: 10, w: 64, h: 64, depth: 4, value: 0.5 }])
    const enc = stubDevice.createCommandEncoder()
    assert.equal(renderer.encode(enc, { color: { label: 'scene' }, size: [800, 600] }, { label: 'target' }, [800, 600], { time: 0, exposure: 1, scale: 1 }), true)
    assert.equal(pyramidLive, 1, 'direct encode allocates hw-ui-pyramid')
    assert.ok(renderer.stats().pyramidLevels > 0)
    const pipesBefore = renderer.stats().compiledPipelines
    renderer.releaseScreenTargets()
    assert.equal(pyramidLive, 0, 'releaseScreenTargets destroys hw-ui-pyramid')
    assert.equal(renderer.stats().pyramidLevels, 0)
    assert.equal(renderer.stats().compiledPipelines, pipesBefore, 'compiled pipelines remain intact across releaseScreenTargets')
    renderer.destroy()

    // 2. Mount: submit allocates pyramid, then post-allocation failure inside submit() immediately releases surfaces,
    //    and a subsequent trim stays safe while device is live.
    const attrs = new Map([['data-vx-surface', 'hardware'], ['data-vx-gpu-ready', '1'], ['data-vx-hw', 'knob']])
    const root = {
      isConnected: true,
      hidden: false,
      parentElement: null,
      classList: { contains: () => false },
      hasAttribute: (k) => attrs.has(k),
      getAttribute: (k) => attrs.get(k) ?? null,
      setAttribute: (k, v) => attrs.set(k, String(v)),
      removeAttribute: (k) => attrs.delete(k),
      matches: (sel) => sel.includes('[data-vx-hw]'),
      closest: (sel) => (sel === '[data-vx-surface="hardware"]' ? root : null),
      querySelectorAll: () => [],
      querySelector: () => null,
      getBoundingClientRect: () => ({ left: 10, top: 10, width: 64, height: 64, right: 74, bottom: 74 }),
      dataset: { vxHw: 'knob' },
    }
    const doc = {
      documentElement: { getAttribute: () => null, setAttribute() {}, removeAttribute() {}, contains: () => true },
      body: { contains: () => true },
      getElementById: () => null,
      getElementsByClassName: () => [],
      querySelectorAll: (sel) => (sel === '[data-vx-surface="hardware"]' ? [root] : []),
    }
    const canvas = {
      ownerDocument: doc,
      width: 800,
      height: 600,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
    }
    const prevWarn = console.warn
    console.warn = () => {}
    try {
      const mounted = await mountHwUi({ device: stubDevice, format: 'bgra8unorm', canvas, lazy: false })
      assert.ok(mounted, 'mountHwUi resolves on stub device')
      submitShouldThrow = false
      mounted.submit({ color: { label: 'scene' }, size: [800, 600] }, { label: 'target' }, [800, 600], 1)
      assert.equal(pyramidLive, 1, 'successful mount submit allocates hw-ui-pyramid')
      // Post-allocation failure immediately frees surfaces instead of leaking until destroy.
      submitShouldThrow = true
      mounted.submit({ color: { label: 'scene' }, size: [800, 600] }, { label: 'target' }, [800, 600], 1)
      assert.equal(mounted.stats().reason, 'failed')
      assert.equal(pyramidLive, 0, 'fail() releases allocated screen surfaces immediately')
      // Calling releaseScreenTargets after failure stays safe while device is live.
      mounted.releaseScreenTargets()
      assert.equal(pyramidLive, 0)
      mounted.destroy()
    } finally {
      console.warn = prevWarn
    }
  } finally {
    for (const [k, v] of Object.entries(prevGlobals)) {
      if (v === undefined) delete globalThis[k]
      else globalThis[k] = v
    }
  }
})

