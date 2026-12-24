// Regression guard for #2641: post-#2518 phone `med` OOM on orientation `targets_grown` refit.
// Verifies:
//   1. `scene-color-copy` disables refraction snapshots on phone `med` and exposes `releaseTargets()`.
//   2. `car-reflections` exposes `releaseTargets()` freeing working targets while preserving pipelines.
//   3. `hiz-cull` exposes `releaseTargets()` freeing pyramid textures while preserving SPD pipelines.
//   4. `graphics-wiring.ts` / `frame-overlays.ts` release overlay screen targets before drain, and
//      `graphics-settings.ts` waits one rAF after `onSubmittedWorkDone()` when rAF exists so WebKit/Metal
//      reclaims the prior orientation's IOSurfaces before allocating the rotated targets.
//   5. Phone `med` GPU/WASM budgets: 64 MiB paged pool, trimmed 3D minimap extrusions, 1024-body AVBD rubble,
//      6000-box people vertex/history buffers, and 3-model phone husk residency cap.
//
//   node games/voxels-world/test/phone-refit-oom.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { estimateTextureBytes } from '../../../engine/probe/gpu.ts'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..', '..', '..')

if (!globalThis.GPUBufferUsage) {
  globalThis.GPUBufferUsage = {
    MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8,
    INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512,
  }
}
if (!globalThis.GPUTextureUsage) {
  globalThis.GPUTextureUsage = {
    COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16,
  }
}
if (!globalThis.GPUShaderStage) {
  globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
}

const { createSceneColorCopy, isVehicleGlassRefractionEnabled } = await import('../../../engine/page/scene-color-copy.ts')
const { createCarReflections } = await import('../../../engine/page/car-reflections.ts')
const { createHiZPyramid } = await import('../../../engine/page/hiz-cull.ts')
const { pagedBudget, PHONE_DEFAULT_POOL_MIB, PHONE_MIN_POOL_MIB } = await import('../../../engine/page/paged-bricks.ts')
const { BUDGETS, setBudgetTier } = await import('../../../engine/page/bay.ts')
const { PHONE_MED_MAX_CANVAS_PIXELS, qualityFeaturesOf } = await import('../../../engine/page/perf-mode.ts')
const avbdMod = await import('../../../engine/page/avbd-rubble.ts')
const peopleMod = await import('../../../engine/page/people.ts')
const { HUSK_RESIDENT_CAP, STREET_CAST } = await import('../../../engine/page/husk-residency.ts')
const { createGraphicsSettings } = await import('../places/sf/main/graphics-settings.ts')
const { pacingFeature: pacing } = await import('../../../engine/page/features/pacing.ts')

function makeTrackingDevice() {
  const textures = []
  const buffers = []
  let drainResolvers = []
  const queue = {
    writeBuffer() {},
    writeTexture() {},
    submit() {},
    onSubmittedWorkDone() {
      return new Promise((res) => { drainResolvers.push(res) })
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
    createTexture(desc) {
      const dims = Array.isArray(desc.size) ? desc.size : [desc.size?.width ?? 1, desc.size?.height ?? 1, desc.size?.depthOrArrayLayers ?? 1]
      const tex = {
        label: desc.label ?? '',
        width: dims[0] ?? 1,
        height: dims[1] ?? 1,
        depthOrArrayLayers: dims[2] ?? 1,
        format: desc.format,
        mipLevelCount: desc.mipLevelCount ?? 1,
        usage: desc.usage ?? 0,
        bytes: estimateTextureBytes(desc),
        destroyed: false,
        createView(v) { return { label: v?.label ?? `${desc.label ?? 'tex'}-view`, texture: tex } },
        destroy() { tex.destroyed = true },
      }
      textures.push(tex)
      return tex
    },
    createBuffer(desc) {
      const buf = {
        label: desc.label ?? '',
        size: desc.size,
        usage: desc.usage ?? 0,
        destroyed: false,
        destroy() { buf.destroyed = true },
      }
      buffers.push(buf)
      return buf
    },
    createSampler(desc) { return { label: desc?.label ?? 'sampler' } },
    createShaderModule(desc) {
      return {
        label: desc?.label ?? 'shader',
        async getCompilationInfo() { return { messages: [] } },
      }
    },
    createBindGroupLayout(desc) { return { label: desc?.label ?? 'bgl' } },
    createPipelineLayout(desc) { return { label: desc?.label ?? 'pl' } },
    createBindGroup(desc) { return { label: desc?.label ?? 'bg', entries: desc?.entries ?? [] } },
    createComputePipeline(desc) { return { label: desc?.label ?? 'cp', getBindGroupLayout() { return {} } } },
    async createComputePipelineAsync(desc) { return { label: desc?.label ?? 'cp', getBindGroupLayout() { return {} } } },
    createRenderPipeline(desc) { return { label: desc?.label ?? 'rp', getBindGroupLayout() { return {} } } },
    async createRenderPipelineAsync(desc) { return { label: desc?.label ?? 'rp', getBindGroupLayout() { return {} } } },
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
  return { device, textures, buffers, flushDrain }
}

let passed = 0
let failed = 0
async function check(name, fn) {
  try {
    await fn()
    passed++
    console.log(`ok ${passed} ${name}`)
  } catch (err) {
    failed++
    console.error(`FAIL ${name}:`, err?.message ?? err)
  }
}

await check('scene-color-copy disables phone med refraction and releases target on refit', () => {
  assert.equal(isVehicleGlassRefractionEnabled('med', undefined, true), false, 'phone med skips full-res refraction copy')
  assert.equal(isVehicleGlassRefractionEnabled('med', undefined, false), true, 'desktop med keeps refraction copy')
  assert.equal(isVehicleGlassRefractionEnabled('med'), true, 'default 2-arg med keeps refraction copy')
  assert.equal(isVehicleGlassRefractionEnabled('high', undefined, true), true, 'phone high keeps refraction copy')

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
    eye: [0, 18, 0],
    forward: [0, 0, -1],
    right: [1, 0, 0],
    up: [0, 1, 0],
    tanHalf: 0.6,
  }
  const dummyView = { label: 'dummy' }
  const makeInput = (size) => ({
    encoder: device.createCommandEncoder(),
    quality: 'med',
    view,
    size,
    allocSize: size,
    sceneColorView: dummyView,
    sceneDepthView: dummyView,
    vis0View: dummyView,
    vis1View: dummyView,
    staticReflView: null,
    staticReflDims: [1, 1],
    bodies: [{
      pos: [0, 10, -80],
      rot: [0, 0, 0, 1],
      off: [0, 0, 0],
      size: [46, 14, 19],
      paint: [0.2, 0.3, 0.5],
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
    sunDir: [0, -1, 0],
    shownDirect: 0,
    sunColor: [0.1, 0.1, 0.1],
    ambientColor: [0.1, 0.12, 0.18],
    ndcJitter: [0, 0],
    cameraCut: false,
    writeReactive: false,
  })

  assert.equal(refl.prepare(makeInput([1652, 756])), true)
  const workingBefore = textures.filter((t) => t.label.startsWith('car-refl-') && !t.label.includes('fallback') && !t.destroyed)
  assert.ok(workingBefore.length >= 2, 'car-refl working targets allocated')
  const vramBefore = refl.stats.vramBytes
  assert.ok(vramBefore > 1_000_000, `expected >1 MB car-refl VRAM before release, got ${vramBefore}`)

  refl.releaseTargets()
  for (const t of workingBefore) {
    assert.equal(t.destroyed, true, `${t.label} destroyed by releaseTargets()`)
  }
  assert.equal(refl.ready, true, 'compiled pipelines stay ready after releaseTargets()')
  assert.ok(refl.stats.vramBytes < 100_000, `expected base-only VRAM after releaseTargets(), got ${refl.stats.vramBytes}`)

  assert.equal(refl.prepare(makeInput([880, 1528])), true, 'car-refl cleanly recovers on rotated orientation')
  refl.destroy()
})

await check('hiz-cull releases pyramid texture on refit while preserving SPD pipelines', async () => {
  const { device, textures } = makeTrackingDevice()
  const hiz = createHiZPyramid(device, { maxWidth: 256, maxHeight: 128 })
  assert.equal(typeof hiz.releaseTargets, 'function', 'HiZPyramid exposes releaseTargets()')

  await hiz.warm()
  const depthView = { label: 'depth-land' }
  const snap1 = hiz.build(device.createCommandEncoder(), depthView, 1652, 756)
  assert.ok(snap1, 'landscape Hi-Z built')
  const pyr1 = textures.find((t) => t.label.startsWith('hiz-pyramid-') && !t.destroyed)
  assert.ok(pyr1, 'hiz-pyramid texture allocated')

  hiz.releaseTargets()
  assert.equal(pyr1.destroyed, true, 'hiz-pyramid destroyed by releaseTargets()')
  assert.equal(hiz.current(), null, 'current() is null after releaseTargets()')
  assert.equal(hiz.destroyed, false, 'pyramid stays usable after releaseTargets()')

  const snap2 = hiz.build(device.createCommandEncoder(), { label: 'depth-port' }, 880, 1528)
  assert.ok(snap2, 'portrait Hi-Z cleanly rebuilt after releaseTargets()')
  hiz.destroy()
})

await check('graphics-wiring & frame-overlays wire overlayRenderer.releaseScreenTargets() and phone glass gating', () => {
  const wiringSrc = readFileSync(resolve(root, 'games/voxels-world/places/sf/main/graphics-wiring.ts'), 'utf8')
  const overlaysSrc = readFileSync(resolve(root, 'games/voxels-world/places/sf/main/frame-overlays.ts'), 'utf8')
  const postFxSrc = readFileSync(resolve(root, 'games/voxels-world/places/sf/main/frame-post-fx.ts'), 'utf8')

  assert.match(
    wiringSrc,
    /onReleaseScreenTargets[\s\S]{0,450}overlayRenderer\?\.releaseScreenTargets\?\.\(\)/,
    'graphics-wiring onReleaseScreenTargets invokes overlayRenderer?.releaseScreenTargets?.()',
  )
  assert.match(overlaysSrc, /isVehicleGlassRefractionEnabled\(qualityTier,\s*off,\s*phone\)/, 'frame-overlays passes phone to isVehicleGlassRefractionEnabled')
  assert.match(overlaysSrc, /releaseScreenTargets\s*\(\)/, 'frame-overlays exposes releaseScreenTargets()')
  assert.match(overlaysSrc, /sceneColorCopy\.releaseTargets\(\)/, 'frame-overlays releases sceneColorCopy targets')
  assert.match(overlaysSrc, /postFx\.releaseScreenTargets\(\)/, 'frame-overlays releases postFx targets')
  assert.match(overlaysSrc, /hizPyramid\.releaseTargets\(\)/, 'frame-overlays releases hizPyramid targets')
  assert.match(overlaysSrc, /overlayGraph\.releaseAll\(\)/, 'frame-overlays releases render graph transient targets')
  assert.match(postFxSrc, /releaseScreenTargets\s*\(\)[\s\S]{0,120}carReflections\.releaseTargets\(\)/, 'frame-post-fx releases carReflections working targets')
})

await check('startTargetDrain waits one rAF after onSubmittedWorkDone() when rAF is available', async () => {
  const prevNow = performance.now
  const prevWin = globalThis.window
  const prevDpr = globalThis.devicePixelRatio
  const prevRaf = globalThis.requestAnimationFrame
  let fakeNow = 1000
  const rafQueue = []
  try {
    performance.now = () => fakeNow
    globalThis.window = { innerWidth: 826, innerHeight: 378 }
    globalThis.devicePixelRatio = 3
    globalThis.requestAnimationFrame = (cb) => { rafQueue.push(cb); return rafQueue.length }

    const { device, flushDrain } = makeTrackingDevice()
    let createdTex = 0
    const origCreateTex = device.createTexture.bind(device)
    device.createTexture = (d) => { createdTex++; return origCreateTex(d) }
    const canvas = { width: 1, height: 1 }
    const laid = { w: 826, h: 378 }
    const gpu = {
      device,
      context: { configure() {} },
      format: 'bgra8unorm',
      sceneFormat: 'rg11b10ufloat',
      hdr: false,
      offscreen(w, h) {
        const col = device.createTexture({ label: 'offscreen-color', size: [w, h], format: 'rg11b10ufloat' })
        const dep = device.createTexture({ label: 'offscreen-depth', size: [w, h], format: 'depth32float' })
        return {
          size: [w, h],
          allocSize: [w, h],
          format: 'rg11b10ufloat',
          texture: col,
          color: col.createView(),
          depth: dep.createView(),
          destroy() { col.destroy(); dep.destroy() },
        }
      },
    }
    setBudgetTier('phone')
    pacing.destroy()
    pacing.init({ tier: 'phone', blur() {}, storage: null, display: {} })
    const features = qualityFeaturesOf('med', true)
    let releaseCalls = 0
    const ctrl = createGraphicsSettings({
      query: new URLSearchParams(),
      canvas,
      laid,
      gpu,
      device,
      march: { detail: 2, fastShade: false, autotile: true, setGtao() {}, setMirrors() {}, setFoliageWarp() {}, setMotionBlur() {}, setEnvProbeSize() {} },
      farModel: { detail: 2, fineDetail: false },
      over: { notice() {} },
      pacing,
      off: new Set(),
      phone: true,
      budgetTier: 'phone',
      hasCompute: true,
      stageWorkbench: false,
      podiumHost: false,
      eagerAll: false,
      adapterHints: { vendor: 'apple', architecture: '', description: '', canF16: true, hasCompute: true, isAppleMobileWebKit: true },
      bootAuto: { memoryTier: 'constrained', fingerprint: 'test-2641', rates: { marchMpMs: 0.85, bwMpMs: 0.45, source: 'probe' }, probed: true },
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
      storage: { getItem: () => null, setItem() {} },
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

    // Boot landscape
    const t0 = ctrl.fitOrDrain(true)
    assert.ok(t0)

    // Rotate to portrait and settle past RESIZE_SETTLE_MS
    fakeNow = 2000
    laid.w = 440; laid.h = 764
    ctrl.fitOrDrain(true)
    fakeNow = 2400
    const texBeforeRefit = createdTex
    assert.equal(ctrl.fitOrDrain(true), null, 'refit starts draining')
    assert.equal(releaseCalls, 1)

    // Resolve GPU queue: must STILL hold drain across this microtask until one rAF turns!
    flushDrain()
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(ctrl.fitOrDrain(true), null, 'still draining until one rAF turns after onSubmittedWorkDone')
    assert.equal(createdTex, texBeforeRefit, 'zero new textures allocated before rAF compositor turn')
    assert.ok(rafQueue.length > 0, 'rAF scheduled after queue drain')

    // Now turn one rAF -> next fit allocates rotated portrait targets cleanly.
    const cb = rafQueue.shift()
    cb(fakeNow + 16)
    const t1 = ctrl.fitOrDrain(true)
    assert.ok(t1, 'portrait target allocated after rAF turn')
    ctrl.destroy()
  } finally {
    performance.now = prevNow
    globalThis.window = prevWin
    globalThis.devicePixelRatio = prevDpr
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame
    else globalThis.requestAnimationFrame = prevRaf
    setBudgetTier('desktop')
    pacing.destroy()
  }
})

await check('phone med paged pool defaults to 64 MiB while high remains 80 MiB', () => {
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
})

await check('phone 3D minimap building extrusion budget trims low-rise geometry', () => {
  assert.ok(BUDGETS.phone.mapBldgMinH >= 18, `expected phone mapBldgMinH >= 18, got ${BUDGETS.phone.mapBldgMinH}`)
  assert.ok(BUDGETS.phone.mapBldgBoxBelow >= 64, `expected phone mapBldgBoxBelow >= 64, got ${BUDGETS.phone.mapBldgBoxBelow}`)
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
    const p = await peopleMod.people(device, 'rg11b10ufloat', fakeMarch, { defer: true })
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

await check('phone husk residency cap is 3 (street cast 2 + driven/priority car)', () => {
  assert.equal(HUSK_RESIDENT_CAP.phone, 3, 'HUSK_RESIDENT_CAP.phone === 3')
  assert.ok(STREET_CAST.phone < HUSK_RESIDENT_CAP.phone, 'STREET_CAST.phone stays below HUSK_RESIDENT_CAP.phone')
})

if (failed > 0) {
  console.error(`\nphone-refit-oom: ${failed} failed, ${passed} passed`)
  process.exit(1)
}
console.log(`\n${passed} phone-refit-oom regression checks passed`)
