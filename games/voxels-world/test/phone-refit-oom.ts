// Regression guard for #2641 (including P0 cluster 559c3b250d): phone `med` orientation refit OOM,
// unreleased overlay/water/combat-optics screen targets, and phone WASM/GPU memory bloat.
// Verifies:
//   1. `scene-color-copy` keeps glass refraction enabled on phone `med` and exposes `releaseTargets()`.
//   2. `car-reflections` exposes `releaseTargets()` freeing working targets while preserving pipelines.
//   3. `hiz-cull` `releaseTarget()` frees pyramid textures, bumps snapshot version, and preserves SPD pipelines.
//   4. `combat-optics` exposes `releaseTargets()` and `glow/composite.ts` wires it into `releaseScreenTargets()`.
//   5. `water` exposes `releaseScreenTargets()` freeing full-res `water-depth`.
//   6. `graphics-wiring.ts` / `frame-overlays.ts` / `frame-post-fx.ts` release overlay + water screen targets,
//      and `graphics-settings.ts` waits one rAF after `onSubmittedWorkDone()` when rAF exists so WebKit/Metal
//      reclaims the prior orientation's IOSurfaces before allocating rotated targets.
//   7. Phone WASM & GPU budgets: 64 MiB min/med paged pool, `&tier=phone` + `world_budget` + idle trim in
//      `paged-worker.ts` (no desktop 300 m pre-warm on phones), shared `world.tileWorker()` on phones (no 6th
//      Wasm core), 5 s phone cook-worker idle TTL, 1024-body AVBD rubble, and 6000-box people buffers.
//   8. `HUSK_RESIDENT_CAP.phone === 4` (no 10x car-pack reload churn with driven car + 3 models on phone med).
//
//   node games/voxels-world/test/phone-refit-oom.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { estimateTextureBytes } from '../../../engine/probe/gpu.ts'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..', '..', '..')

const g = globalThis as Record<string, unknown>
if (!g.GPUBufferUsage) {
  g.GPUBufferUsage = {
    MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8,
    INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512,
  }
}
if (!g.GPUTextureUsage) {
  g.GPUTextureUsage = {
    COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16,
  }
}
if (!g.GPUShaderStage) {
  g.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
}

const { createSceneColorCopy, isVehicleGlassRefractionEnabled } = await import('../../../engine/page/scene-color-copy.ts')
const { createCarReflections } = await import('../../../engine/page/car-reflections.ts')
const { createHiZPyramid } = await import('../../../engine/page/hiz-cull.ts')
const { createCombatOptics } = await import('../../../engine/page/combat-optics.ts')
const { flowing } = await import('../../../engine/page/water.ts')
const { pagedBudget, PHONE_DEFAULT_POOL_MIB, PHONE_MIN_POOL_MIB } = await import('../../../engine/page/paged-bricks.ts')
const { setBudgetTier } = await import('../../../engine/page/bay.ts')
const { PHONE_MED_MAX_CANVAS_PIXELS, qualityFeaturesOf } = await import('../../../engine/page/perf-mode.ts')
const avbdMod = await import('../../../engine/page/avbd-rubble.ts')
const peopleMod = await import('../../../engine/page/people.ts')
const { World } = await import('../../../engine/page/world.ts')
const {
  createHuskResidency, HUSK_RESIDENT_CAP, NEED_RIDDEN, STREET_CAST,
} = await import('../../../engine/page/husk-residency.ts')
const { createGraphicsSettings } = await import('../places/sf/main/graphics-settings.ts')
const { pacingFeature: pacing } = await import('../../../engine/page/features/pacing.ts')

interface TrackedTexture {
  label: string
  width: number
  height: number
  depthOrArrayLayers: number
  format: string
  mipLevelCount: number
  usage: number
  bytes: number
  destroyed: boolean
  createView(v?: { label?: string }): { label: string; texture: TrackedTexture }
  destroy(): void
}

interface TrackedBuffer {
  label: string
  size: number
  usage: number
  destroyed: boolean
  destroy(): void
}

function makeTrackingDevice() {
  const textures: TrackedTexture[] = []
  const buffers: TrackedBuffer[] = []
  let drainResolvers: (() => void)[] = []
  const queue = {
    writeBuffer() {},
    writeTexture() {},
    submit() {},
    onSubmittedWorkDone() {
      return new Promise<void>((res) => { drainResolvers.push(res) })
    },
  }
  const makePass = () => ({
    setPipeline() {},
    setBindGroup() {},
    setVertexBuffer() {},
    setIndexBuffer() {},
    setViewport() {},
    setScissorRect() {},
    dispatchWorkgroups() {},
    draw() {},
    drawIndexed() {},
    end() {},
  })
  const device = {
    queue,
    limits: {
      maxTextureDimension2D: 8192,
      maxBufferSize: 256 * 1024 * 1024,
      maxStorageBufferBindingSize: 256 * 1024 * 1024,
      maxStorageBuffersPerShaderStage: 8,
    },
    createTexture(desc: { label?: string; size: number[] | { width?: number; height?: number; depthOrArrayLayers?: number }; format: string; mipLevelCount?: number; usage?: number }) {
      const dims = Array.isArray(desc.size) ? desc.size : [desc.size?.width ?? 1, desc.size?.height ?? 1, desc.size?.depthOrArrayLayers ?? 1]
      const tex: TrackedTexture = {
        label: desc.label ?? '',
        width: dims[0] ?? 1,
        height: dims[1] ?? 1,
        depthOrArrayLayers: dims[2] ?? 1,
        format: desc.format,
        mipLevelCount: desc.mipLevelCount ?? 1,
        usage: desc.usage ?? 0,
        bytes: estimateTextureBytes(desc as unknown as GPUTextureDescriptor),
        destroyed: false,
        createView(v) { return { label: v?.label ?? `${desc.label ?? 'tex'}-view`, texture: tex } },
        destroy() { tex.destroyed = true },
      }
      textures.push(tex)
      return tex
    },
    createBuffer(desc: { label?: string; size: number; usage?: number }) {
      const buf: TrackedBuffer = {
        label: desc.label ?? '',
        size: desc.size,
        usage: desc.usage ?? 0,
        destroyed: false,
        destroy() { buf.destroyed = true },
      }
      buffers.push(buf)
      return buf
    },
    createSampler(desc?: { label?: string }) { return { label: desc?.label ?? 'sampler' } },
    createShaderModule(desc?: { label?: string }) {
      return {
        label: desc?.label ?? 'shader',
        async getCompilationInfo() { return { messages: [] } },
      }
    },
    createBindGroupLayout(desc?: { label?: string }) { return { label: desc?.label ?? 'bgl' } },
    createPipelineLayout(desc?: { label?: string }) { return { label: desc?.label ?? 'pl' } },
    createBindGroup(desc?: { label?: string; entries?: unknown[] }) { return { label: desc?.label ?? 'bg', entries: desc?.entries ?? [] } },
    createComputePipeline(desc?: { label?: string }) { return { label: desc?.label ?? 'cp', getBindGroupLayout() { return {} } } },
    async createComputePipelineAsync(desc?: { label?: string }) { return { label: desc?.label ?? 'cp', getBindGroupLayout() { return {} } } },
    createRenderPipeline(desc?: { label?: string }) { return { label: desc?.label ?? 'rp', getBindGroupLayout() { return {} } } },
    async createRenderPipelineAsync(desc?: { label?: string }) { return { label: desc?.label ?? 'rp', getBindGroupLayout() { return {} } } },
    createCommandEncoder() {
      return {
        beginComputePass: makePass,
        beginRenderPass: makePass,
        copyTextureToTexture() {},
        finish() { return {} },
      }
    },
  }
  const flushDrain = () => {
    const cur = drainResolvers
    drainResolvers = []
    for (const r of cur) r()
  }
  return { device: device as unknown as GPUDevice, rawDevice: device, textures, buffers, flushDrain }
}

let passed = 0
let failed = 0
async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn()
    passed++
    console.log(`ok ${passed} ${name}`)
  } catch (err) {
    failed++
    console.error(`FAIL ${name}:`, (err as Error)?.message ?? err)
  }
}

await check('scene-color-copy keeps med refraction enabled and releases full-res target on refit', () => {
  assert.equal(isVehicleGlassRefractionEnabled('med'), true, 'med keeps refraction copy')
  assert.equal(isVehicleGlassRefractionEnabled('high'), true, 'high keeps refraction copy')
  assert.equal(isVehicleGlassRefractionEnabled('min'), false, 'min skips refraction copy')

  const { device, textures } = makeTrackingDevice()
  const copy = createSceneColorCopy(device)
  assert.equal(typeof copy.releaseTargets, 'function', 'SceneColorCopy exposes releaseTargets()')

  const s1 = copy.prepare(1652, 756, 'rg11b10ufloat', true, [1652, 756])
  assert.equal(s1.enabled, true)
  const full1 = textures.find((t) => t.label === 'scene-color-copy' && !t.destroyed)
  assert.ok(full1, 'landscape scene-color-copy allocated')

  copy.releaseTargets()
  assert.equal(full1.destroyed, true, 'releaseTargets destroys landscape scene-color-copy')
  assert.equal(copy.texture, null, 'texture getter cleared after releaseTargets')
  assert.equal(copy.enabled, false, 'enabled cleared after releaseTargets')
  assert.ok(copy.fallbackView, 'fallbackView stays valid')

  const s2 = copy.prepare(880, 1528, 'rg11b10ufloat', true, [880, 1528])
  assert.equal(s2.enabled, true)
  assert.equal(s2.allocWidth, 880)
  assert.equal(s2.allocHeight, 1528)
  copy.destroy()
})

await check('car-reflections releases working targets on refit while preserving compiled pipelines', async () => {
  const { device, textures } = makeTrackingDevice()
  const refl = createCarReflections(device, 'rg11b10ufloat')
  assert.equal(typeof refl.releaseTargets, 'function', 'CarReflectionsPass exposes releaseTargets()')

  await refl.warm('med')
  assert.equal(refl.ready, true)
  const view = {
    eye: [0, 18, 0] as readonly [number, number, number],
    forward: [0, 0, -1] as readonly [number, number, number],
    right: [1, 0, 0] as readonly [number, number, number],
    up: [0, 1, 0] as readonly [number, number, number],
    tanHalf: 0.6,
  }
  const dummyView = { label: 'dummy' } as unknown as GPUTextureView
  const makeInput = (size: readonly [number, number]) => ({
    encoder: device.createCommandEncoder(),
    quality: 'med' as const,
    view,
    size,
    allocSize: size,
    sceneColorView: dummyView,
    sceneDepthView: dummyView,
    vis0View: dummyView,
    vis1View: dummyView,
    staticReflView: null,
    staticReflDims: [1, 1] as readonly [number, number],
    bodies: [{
      pos: [0, 10, -80] as readonly [number, number, number],
      rot: [0, 0, 0, 1] as readonly [number, number, number, number],
      off: [0, 0, 0] as readonly [number, number, number],
      size: [46, 14, 19] as readonly [number, number, number],
      paint: [0.2, 0.3, 0.5] as readonly [number, number, number],
      cabinFrac: 0.45,
      headLamp: 1,
      brakeLamp: 0,
      revLamp: 0,
      strobeRed: 0,
      strobeBlue: 0,
      isPlayer: true,
    }],
    rain: 1,
    wetness: 1,
    nightDark: 1,
    day: 0,
    rainMode: 1,
    time: 10,
    sunDir: [0, -1, 0] as readonly [number, number, number],
    shownDirect: 0,
    sunColor: [0.1, 0.1, 0.1] as readonly [number, number, number],
    ambientColor: [0.1, 0.12, 0.18] as readonly [number, number, number],
    ndcJitter: [0, 0] as readonly [number, number],
    cameraCut: false,
    writeReactive: false,
  })

  assert.equal(refl.prepare(makeInput([1652, 756])), true)
  const workingBefore = textures.filter((t) => t.label.startsWith('car-refl-') && !t.label.includes('fallback') && !t.destroyed)
  assert.ok(workingBefore.length >= 2, 'car-refl working targets allocated')
  assert.ok(refl.stats.vramBytes > 1_000_000, `expected >1 MB car-refl VRAM before release, got ${refl.stats.vramBytes}`)

  refl.releaseTargets()
  for (const t of workingBefore) {
    assert.equal(t.destroyed, true, `${t.label} destroyed by releaseTargets()`)
  }
  assert.equal(refl.ready, true, 'compiled pipelines stay ready after releaseTargets()')
  assert.ok(refl.stats.vramBytes < 100_000, `expected base-only VRAM after releaseTargets(), got ${refl.stats.vramBytes}`)

  assert.equal(refl.prepare(makeInput([880, 1528])), true, 'car-refl cleanly recovers on rotated orientation')
  refl.destroy()
})

await check('hiz-cull releaseTarget destroys pyramid, bumps version, and rebuilds cleanly', async () => {
  const { device, textures, flushDrain } = makeTrackingDevice()
  const hiz = createHiZPyramid(device, { maxWidth: 256, maxHeight: 128 })
  await hiz.warm()
  const depthView = { label: 'depth-land' } as unknown as GPUTextureView
  const snap1 = hiz.build(device.createCommandEncoder(), depthView, 1652, 756)
  assert.ok(snap1, 'landscape Hi-Z built')
  const v1 = snap1.version
  const pyr1 = textures.find((t) => t.label.startsWith('hiz-pyramid-') && !t.destroyed)
  assert.ok(pyr1, 'hiz-pyramid texture allocated')

  hiz.releaseTarget()
  flushDrain()
  await Promise.resolve()
  assert.equal(pyr1.destroyed, true, 'hiz-pyramid destroyed after drain')
  assert.equal(hiz.current(), null, 'current() is null after releaseTarget()')
  assert.equal(hiz.destroyed, false, 'pyramid stays usable after releaseTarget()')

  const snap2 = hiz.build(device.createCommandEncoder(), { label: 'depth-port' } as unknown as GPUTextureView, 880, 1528)
  assert.ok(snap2, 'portrait Hi-Z cleanly rebuilt after releaseTarget()')
  assert.ok(snap2.version > v1, 'snapshot version strictly increased after releaseTarget()')
  hiz.destroy()
})

await check('combat-optics and water release full-res screen targets on refit/hide', async () => {
  const { device, textures } = makeTrackingDevice()
  const optics = createCombatOptics(device)
  await optics.whenReady()
  assert.equal(typeof optics.releaseTargets, 'function', 'CombatOpticsPass exposes releaseTargets()')
  const dummyTex = device.createTexture({ label: 'src', size: [1652, 756], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING })
  const dummyView = dummyTex.createView()
  const view = { eye: [2, 10, 2] as readonly [number, number, number], forward: [0, -1, 0] as readonly [number, number, number], right: [1, 0, 0] as readonly [number, number, number], up: [0, 0, 1] as readonly [number, number, number], tanHalf: 0.6 }
  optics.apply(
    device.createCommandEncoder(),
    { texture: dummyTex, color: dummyView, size: [1652, 756], allocSize: [1652, 756] },
    { view, time: 1, depth: null, thermalMode: 'thermal', hitPulse: 0.2 },
  )
  const outTex = textures.find((t) => t.label === 'combat-optics-out' && !t.destroyed)
  assert.ok(outTex, 'combat-optics-out allocated')
  optics.releaseTargets()
  assert.equal(outTex.destroyed, true, 'combat-optics-out destroyed by releaseTargets()')
  assert.equal(optics.ready, true, 'combat-optics pipelines stay warm after releaseTargets()')
  optics.destroy()

  const glowCompSrc = readFileSync(resolve(root, 'engine/page/glow/composite.ts'), 'utf8')
  assert.match(glowCompSrc, /combatOpticsPass\?\.releaseTargets\?\.\(\)/, 'glow/composite.ts releases combatOpticsPass targets')

  const water = await flowing(device, 'rg11b10ufloat')
  assert.equal(typeof water.releaseScreenTargets, 'function', 'Flowing water exposes releaseScreenTargets()')
  const flowWords = new Uint32Array(9 + 4)
  flowWords[0] = 0; flowWords[1] = 0; flowWords[2] = 2; flowWords[3] = 4; flowWords[4] = 0
  flowWords[5] = 0; flowWords[6] = 0; flowWords[7] = 2; flowWords[8] = 2
  flowWords[9] = 16; flowWords[10] = 16; flowWords[11] = 16; flowWords[12] = 16
  water.set(flowWords)
  water.draw(
    device.createCommandEncoder(),
    { color: dummyView, depth: dummyView, size: [1652, 756], allocSize: [1652, 756] },
    { eye: [2, 10, 2], forward: [0, -1, 0], right: [1, 0, 0], up: [0, 0, 1], tanHalf: 0.6 },
    1,
  )
  const waterDepth = textures.find((t) => t.label === 'water-depth' && !t.destroyed)
  assert.ok(waterDepth, 'water-depth allocated on draw')
  water.releaseScreenTargets?.()
  assert.equal(waterDepth.destroyed, true, 'water-depth destroyed by releaseScreenTargets()')
  water.destroy?.()
})

await check('graphics-wiring & frame-overlays wire overlayRenderer + water releaseScreenTargets()', () => {
  const wiringSrc = readFileSync(resolve(root, 'games/voxels-world/places/sf/main/graphics-wiring.ts'), 'utf8')
  const overlaysSrc = readFileSync(resolve(root, 'games/voxels-world/places/sf/main/frame-overlays.ts'), 'utf8')
  const postFxSrc = readFileSync(resolve(root, 'games/voxels-world/places/sf/main/frame-post-fx.ts'), 'utf8')

  assert.match(
    wiringSrc,
    /onReleaseScreenTargets[\s\S]{0,500}overlayRenderer\?\.releaseScreenTargets\?\.\(\)/,
    'graphics-wiring onReleaseScreenTargets invokes overlayRenderer?.releaseScreenTargets?.()',
  )
  assert.match(
    wiringSrc,
    /onReleaseScreenTargets[\s\S]{0,500}p\.water\?\.releaseScreenTargets\?\.\(\)/,
    'graphics-wiring onReleaseScreenTargets invokes p.water?.releaseScreenTargets?.()',
  )
  assert.match(overlaysSrc, /releaseScreenTargets\s*\(\)/, 'frame-overlays exposes releaseScreenTargets()')
  assert.match(overlaysSrc, /sceneColorCopy\.releaseTargets\(\)/, 'frame-overlays releases sceneColorCopy targets')
  assert.match(overlaysSrc, /postFx\.releaseScreenTargets\(\)/, 'frame-overlays releases postFx targets')
  assert.match(overlaysSrc, /hizPyramid\.releaseTarget\(\)/, 'frame-overlays releases hizPyramid target')
  assert.match(overlaysSrc, /overlayGraph\.releaseAll\(\)/, 'frame-overlays releases render graph transient targets')
  assert.match(postFxSrc, /releaseScreenTargets\s*\(\)[\s\S]{0,120}carReflections\.releaseTargets\(\)/, 'frame-post-fx releases carReflections working targets')
})

await check('startTargetDrain waits one rAF after onSubmittedWorkDone() when rAF is available', async () => {
  const prevNow = performance.now
  const prevWin = g.window
  const prevDpr = g.devicePixelRatio
  const prevRaf = g.requestAnimationFrame
  let fakeNow = 1000
  const rafQueue: ((t: number) => void)[] = []
  try {
    performance.now = () => fakeNow
    g.window = { innerWidth: 826, innerHeight: 378 }
    g.devicePixelRatio = 3
    g.requestAnimationFrame = (cb: (t: number) => void) => { rafQueue.push(cb); return rafQueue.length }

    const { device, rawDevice, flushDrain } = makeTrackingDevice()
    let createdTex = 0
    const origCreateTex = rawDevice.createTexture.bind(rawDevice)
    rawDevice.createTexture = (d) => { createdTex++; return origCreateTex(d) }
    const canvas = { width: 1, height: 1 } as unknown as HTMLCanvasElement
    const laid = { w: 826, h: 378 }
    const gpu = {
      device,
      context: { configure() {} },
      format: 'bgra8unorm' as GPUTextureFormat,
      sceneFormat: 'rg11b10ufloat' as GPUTextureFormat,
      hdr: false,
      offscreen(w: number, h: number) {
        const col = device.createTexture({ label: 'offscreen-color', size: [w, h], format: 'rg11b10ufloat', usage: GPUTextureUsage.RENDER_ATTACHMENT })
        const dep = device.createTexture({ label: 'offscreen-depth', size: [w, h], format: 'depth32float', usage: GPUTextureUsage.RENDER_ATTACHMENT })
        return {
          size: [w, h] as readonly [number, number],
          allocSize: [w, h] as readonly [number, number],
          format: 'rg11b10ufloat' as GPUTextureFormat,
          texture: col,
          color: col.createView(),
          depth: dep.createView(),
          destroy() { col.destroy(); dep.destroy() },
        }
      },
    }
    setBudgetTier('phone')
    pacing.destroy()
    pacing.init({ tier: 'phone', blur() {}, storage: null, display: {} }, undefined as never)
    const features = qualityFeaturesOf('med')
    let releaseCalls = 0
    const ctrl = createGraphicsSettings({
      query: new URLSearchParams(),
      canvas,
      laid,
      gpu: gpu as never,
      device,
      march: { detail: 2, fastShade: false, autotile: true, setGtao() {}, setMirrors() {}, setFoliageWarp() {}, setMotionBlur() {}, setEnvProbeSize() {} } as never,
      farModel: { detail: 2, fineDetail: false } as never,
      over: { notice() {} } as never,
      pacing,
      off: new Set(),
      phone: true,
      budgetTier: 'phone',
      hasCompute: true,
      stageWorkbench: false,
      podiumHost: false,
      eagerAll: false,
      adapterHints: { vendor: 'apple', architecture: '', description: '', canF16: true, hasCompute: true, isAppleMobileWebKit: true },
      bootAuto: { memoryTier: 'constrained', fingerprint: 'test-2641', rates: { marchMpMs: 0.85, bwMpMs: 0.45, source: 'probe' }, probed: true } as never,
      bootDisplay: { cssWidth: 826, cssHeight: 378, dpr: 2, refreshHz: 60 },
      bootTier: 'med',
      bootFeatures: features,
      initialAutoTier: 'med',
      hasExplicitTier: false,
      hasSavedTier: true,
      savedResPrefs: null,
      savedLegacyGfx: null,
      savedUpPrefs: null,
      initialActiveMaxCanvasPixels: PHONE_MED_MAX_CANVAS_PIXELS,
      initialUpscaleMode: 'tsr',
      initialTaaEnabled: true,
      initialTaaSharpness: 0.34,
      initialUserSetUpscale: false,
      initialUserSetSharpness: false,
      initialUserSetMotionBlur: false,
      storage: { getItem: () => null, setItem() {} } as unknown as Storage,
      getTelemetry: () => null,
      getSettingsOpen: () => false,
      getNearPainted: () => true,
      getFirstDrawn: () => true,
      isLost: () => false,
      setPaused() {},
      getWorkCpuMs: () => 4,
      getFlags: () => 0,
      setFlags() {},
      getGiOverride: () => null,
      getRestirOverride: () => null,
      getTaaPass: () => null,
      getTaaFailed: () => false,
      ensureTaa() {},
      resetTaa() {},
      getDynShadowsEnabled: () => false,
      setDynShadowsEnabled() {},
      getDynShadows: () => null,
      getDynShadowsSize: () => 0,
      ensureDynShadows() {},
      getVolCloudsEnabled: () => false,
      setVolCloudsEnabled() {},
      getVolClouds: () => null,
      ensureVolClouds() {},
      getFroxelFogEnabled: () => false,
      setFroxelFogEnabled() {},
      getFroxelFog: () => null,
      ensureFroxelFog() {},
      getGiPass: () => null,
      ensureGiPass() {},
      getRestirPass: () => null,
      ensureRestirPass() {},
      getOpeningPasses: () => [],
      getTaaMs: () => 1,
      getLastFroxelFogActive: () => false,
      getFroxelFogMs: () => 0,
      getLastDynShadowActive: () => false,
      getDynShadowsMs: () => 0,
      getLastVolCloudsActive: () => false,
      getVolCloudsMs: () => 0,
      onReleaseScreenTargets: () => { releaseCalls++ },
    })

    const t0 = ctrl.fitOrDrain(true)
    assert.ok(t0)

    fakeNow = 2000
    laid.w = 440; laid.h = 764
    ctrl.fitOrDrain(true)
    fakeNow = 2400
    const texBeforeRefit = createdTex
    assert.equal(ctrl.fitOrDrain(true), null, 'refit starts draining')
    assert.equal(releaseCalls, 1)

    flushDrain()
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(ctrl.fitOrDrain(true), null, 'still draining until one rAF turns after onSubmittedWorkDone')
    assert.equal(createdTex, texBeforeRefit, 'zero new textures allocated before rAF compositor turn')
    assert.ok(rafQueue.length > 0, 'rAF scheduled after queue drain')

    const cb = rafQueue.shift()!
    cb(fakeNow + 16)
    const t1 = ctrl.fitOrDrain(true)
    assert.ok(t1, 'portrait target allocated after rAF turn')
    ctrl.destroy()
  } finally {
    performance.now = prevNow
    if (prevWin === undefined) delete g.window
    else g.window = prevWin
    if (prevDpr === undefined) delete g.devicePixelRatio
    else g.devicePixelRatio = prevDpr
    if (prevRaf === undefined) delete g.requestAnimationFrame
    else g.requestAnimationFrame = prevRaf
    setBudgetTier('desktop')
    pacing.destroy()
  }
})

await check('phone paged-worker receives tier, applies world_budget + lean trim, and skips desktop pre-warm', () => {
  const limits = {
    maxBufferSize: 256 * 1024 * 1024,
    maxStorageBufferBindingSize: 256 * 1024 * 1024,
    maxStorageBuffersPerShaderStage: 8,
  }
  assert.equal(pagedBudget(limits, 'min', true), PHONE_MIN_POOL_MIB)
  assert.equal(pagedBudget(limits, 'med', true), PHONE_MIN_POOL_MIB)
  assert.equal(pagedBudget(limits, 'high', true), PHONE_DEFAULT_POOL_MIB)
  assert.equal(pagedBudget(limits, 'ultra', true), PHONE_DEFAULT_POOL_MIB)
  assert.equal(pagedBudget(limits, 'med', true, 2048), 112)

  const bricksSrc = readFileSync(resolve(root, 'engine/page/paged-bricks.ts'), 'utf8')
  const workerSrc = readFileSync(resolve(root, 'engine/page/paged-worker.ts'), 'utf8')
  assert.match(bricksSrc, /paged-worker\.ts\$\{options\.podium \? '' : `\$\{BAY\}\$\{tierQuery\}`\}/, 'BrickPages passes tierQuery to paged-worker.ts')
  assert.match(bricksSrc, /tier:\s*TIER_CODE/, 'BrickPages passes TIER_CODE in open payload')
  assert.match(workerSrc, /core\.world_budget\?\.\(activeTier,\s*4,\s*0,\s*0\)/, 'paged-worker applies world_budget on open')
  assert.match(workerSrc, /core\.bay_lean_recycle\?\.\(activeTier === 2 \? 1 : 0\)/, 'paged-worker enables bay_lean_recycle on phone')
  assert.match(workerSrc, /releaseMakerTiles\(coreRef\)/, 'paged-worker releases idle Bay tiles on phone')
  assert.match(workerSrc, /activeTier !== 2 && DEVICE !== 'phone'/, 'paged-worker skips desktop 300 m survey pre-warm on phone')
})

await check('phones reuse a World sector maker instead of spawning a 6th tileWorker Wasm core, and cookWorker idles in <=5 s', () => {
  const pipesSrc = readFileSync(resolve(root, 'games/voxels-world/places/sf/main/pipelines.ts'), 'utf8')
  const wiringSrc = readFileSync(resolve(root, 'games/voxels-world/places/sf/main/overlay-wiring.ts'), 'utf8')
  const cookSrc = readFileSync(resolve(root, 'engine/page/bay/cook.ts'), 'utf8')

  assert.match(pipesSrc, /if\s*\(\s*phone\s*\|\|\s*tileWorker/, 'pipelines.ts skips spawning a dedicated tileWorker on phone')
  assert.match(wiringSrc, /getTileWorker:[\s\S]{0,120}world\?\.tileWorker\(\)/, 'overlay-wiring falls back to world.tileWorker() on phone')
  const idleMatch = cookSrc.match(/IDLE_WITH_BUILDINGS_MS\s*=\s*([\d_]+)/)
  assert.ok(idleMatch, 'IDLE_WITH_BUILDINGS_MS defined in bay/cook.ts')
  const idleMs = Number(idleMatch[1].replace(/_/g, ''))
  assert.ok(idleMs > 0 && idleMs <= 5_000, `phone cookWorker IDLE_WITH_BUILDINGS_MS must be <= 5000 ms, got ${idleMs}`)

  const w0 = { id: 'w0' } as unknown as Worker
  const w1 = { id: 'w1' } as unknown as Worker
  const w2 = { id: 'w2' } as unknown as Worker
  const fakeWorld = Object.assign(Object.create(World.prototype), {
    workers: [
      { worker: w0, busy: 3, retiring: false },
      { worker: w1, busy: 0, retiring: true },
      { worker: w2, busy: 1, retiring: false },
    ],
  }) as InstanceType<typeof World>
  assert.equal(fakeWorld.tileWorker(), w2, 'World.tileWorker() picks least-busy non-retiring maker')
})

await check('phone AVBD rubble caps bodies to 1024 (saving ~4.7 MB GPU buffers) and combat-spells wires it', async () => {
  assert.equal(avbdMod.PHONE_MAX_RUBBLE_BODIES, 1024, 'PHONE_MAX_RUBBLE_BODIES exported as 1024')
  const { device, buffers, textures } = makeTrackingDevice()
  const rubble = await avbdMod.createAvbdRubble(device, 'rg11b10ufloat', undefined, undefined, {
    maxBodies: avbdMod.PHONE_MAX_RUBBLE_BODIES,
  })
  const totalBuf = buffers.reduce((s, b) => s + b.size, 0)
  const floorsTex = textures.find((t) => t.label === 'avbd-floors')
  assert.ok(totalBuf <= 2_500_000, `phone rubble GPU buffers ${totalBuf} B must be <= 2.5 MB`)
  assert.equal(floorsTex?.depthOrArrayLayers, 4, 'phone rubble allocates 4 floor slab layers')
  assert.equal(rubble.stats.capacity, 1024)
  rubble.dispose()

  const combatSrc = readFileSync(resolve(root, 'games/voxels-world/places/sf/main/combat-spells.ts'), 'utf8')
  assert.match(combatSrc, /PHONE_MAX_RUBBLE_BODIES/, 'combat-spells.ts passes PHONE_MAX_RUBBLE_BODIES for phone')
})

await check('phone people voxel-box buffers cap at 6000 boxes (saving ~2.5 MB GPU + JS)', async () => {
  assert.equal(peopleMod.PHONE_PEOPLE_MAX_BOXES, 6_000, 'PHONE_PEOPLE_MAX_BOXES exported as 6000')
  const { device, buffers } = makeTrackingDevice()
  const fakeMarch = {
    globals: device.createBuffer({ label: 'g', size: 256, usage: GPUBufferUsage.UNIFORM }),
    sun: { all: { label: 'sun' } },
    localLights: { buffer: device.createBuffer({ label: 'll', size: 256, usage: GPUBufferUsage.UNIFORM }) },
  }
  setBudgetTier('phone')
  try {
    const p = await peopleMod.people(device, 'rg11b10ufloat', fakeMarch as never, { defer: true })
    const boxesBuf = buffers.find((b) => b.label === 'people-boxes')
    const prevBuf = buffers.find((b) => b.label === 'people-box-prev')
    const personBuf = buffers.find((b) => b.label === 'people-box-person')
    assert.ok(boxesBuf && prevBuf && personBuf)
    const totalPeopleBoxBytes = boxesBuf.size + prevBuf.size + personBuf.size
    assert.ok(totalPeopleBoxBytes <= 1_000_000, `phone people box GPU buffers ${totalPeopleBoxBytes} B must be <= 1.0 MB`)
    p.destroy?.()
  } finally {
    setBudgetTier('desktop')
  }
})

await check('phone husk residency cap stays 4 with zero reload storm for driven car + 3 models', async () => {
  assert.equal(HUSK_RESIDENT_CAP.phone, 4, 'HUSK_RESIDENT_CAP.phone === 4 (no churn regression)')
  assert.ok(STREET_CAST.phone < HUSK_RESIDENT_CAP.phone, 'STREET_CAST.phone stays below HUSK_RESIDENT_CAP.phone')

  const models = ['driven', 'cast_a', 'cast_b', 'taxi']
  const held = new Set<string>()
  let loads = 0
  let step = 0
  const residency = createHuskResidency({
    variant: 'phone',
    urls: new Map(models.map((id) => [id, [`${id}.vlod`]])),
    demand(out) {
      out.set('driven', NEED_RIDDEN)
      // Simulate oscillating distances among 3 nearby models (street cast 2 + robotaxi/transit) over 5 min.
      const phase = step % 3
      out.set('cast_a', phase === 0 ? 10 : 80)
      out.set('cast_b', phase === 1 ? 10 : 80)
      out.set('taxi', phase === 2 ? 10 : 80)
    },
    host: {
      async loadModel(id) { loads++; held.add(id); return { id } },
      demoteToLod2(id) { return held.delete(id) },
      async whenModelReady() {},
    },
  })
  for (let ms = 0; ms < 300_000; ms += 1000) {
    step++
    await residency.tick(ms)
  }
  assert.equal(held.size, 4, 'all 4 models stay resident at phone cap=4')
  assert.equal(loads, 4, `expected 4 one-time loads (no churn storm), got ${loads}`)
})

if (failed > 0) {
  console.error(`\nphone-refit-oom: ${failed} failed, ${passed} passed`)
  process.exit(1)
}
console.log(`\n${passed} phone-refit-oom regression checks passed`)
