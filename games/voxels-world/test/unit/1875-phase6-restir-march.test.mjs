// Regression tests for #1875:
//   1. Unread `resSpatial` deleted from `engine/page/restir.ts` (buffer, resize, bind group, shader writes).
//   2. Phase 6 GI quarantined for post-v1 (0 B VRAM, 0 pipelines, 0 legacy VoxelGI coupling on default v1 paths).
//   3. Three state bug fixes:
//      - `march/draw.ts`: `syncCascadeMips` runs before snapshotting `cascadeMipLayout.stageEpoch`.
//      - `paged-bricks.ts`: standalone `cascadeMips.dispatch` inside `!predictor.ready` respects `enabled` and tier caps.
//      - `march/draw-lighting.ts`: `st.pendingEditRegions` is not wiped at night, preserving the 4-frame TTL.
//
// Run with: node --test games/voxels-world/test/unit/1875-phase6-restir-march.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

globalThis.GPUBufferUsage ??= {
  MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8,
  INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512,
}
globalThis.GPUTextureUsage ??= {
  COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16,
}
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }

const { createRestirDI, RESTIR_RESERVOIR_BYTES } = await import('../../../../engine/page/restir.ts')
const { Phase6GiController } = await import('../../../../engine/page/phase6-gi.ts')
const { setExternalPasses } = await import('../../../../engine/page/march/lifecycle.ts')
const { addRestirPasses } = await import('../../../../engine/page/march/draw-lighting.ts')
const { drawMarch } = await import('../../../../engine/page/march/draw.ts')
const { SHADE_EXTRA_BYTES, SHADE_EXTRA_PAGED_MIP_F32, GLOBALS_BYTES, SHADOWS } = await import('../../../../engine/page/march/config.ts')
const { BrickPages } = await import('../../../../engine/page/paged-bricks.ts')
const { createSceneRenderer } = await import('../../places/sf/main/frame-scene.ts')

function makeMockGpuDevice() {
  const buffers = []
  const textures = []
  const shaders = []
  const bgls = []
  const bindGroups = []
  const pipelines = []
  const makeBuf = (desc) => {
    const b = {
      kind: 'buffer',
      label: desc?.label ?? '',
      size: desc?.size ?? 0,
      usage: desc?.usage ?? 0,
      destroyed: false,
      destroy() { this.destroyed = true },
    }
    buffers.push(b)
    return b
  }
  const makeTex = (desc) => {
    const t = {
      kind: 'texture',
      label: desc?.label ?? '',
      width: desc?.size?.[0] ?? 1,
      height: desc?.size?.[1] ?? 1,
      destroyed: false,
      createView() { return { kind: 'view', label: desc?.label ?? '' } },
      destroy() { this.destroyed = true },
    }
    textures.push(t)
    return t
  }
  const device = {
    features: new Set(),
    limits: { minUniformBufferOffsetAlignment: 256, maxBufferSize: 256 * 1024 * 1024 },
    createBindGroupLayout: (desc) => {
      const l = { kind: 'bgl', label: desc?.label ?? '', entries: desc?.entries ?? [] }
      bgls.push(l)
      return l
    },
    createPipelineLayout: (desc) => ({ kind: 'pl', desc }),
    createSampler: (desc) => ({ kind: 'sampler', desc }),
    createShaderModule: (desc) => {
      const m = { kind: 'shader', label: desc?.label ?? '', code: desc?.code ?? '', getCompilationInfo: async () => ({ messages: [] }) }
      shaders.push(m)
      return m
    },
    createComputePipeline: (desc) => {
      const p = { kind: 'cpipe', label: desc?.label ?? '', getBindGroupLayout: () => ({ kind: 'bgl' }) }
      pipelines.push(p)
      return p
    },
    createComputePipelineAsync: async (desc) => {
      const p = { kind: 'cpipe', label: desc?.label ?? '', getBindGroupLayout: () => ({ kind: 'bgl' }) }
      pipelines.push(p)
      return p
    },
    createRenderPipeline: (desc) => {
      const p = { kind: 'rpipe', label: desc?.label ?? '' }
      pipelines.push(p)
      return p
    },
    createRenderPipelineAsync: async (desc) => {
      const p = { kind: 'rpipe', label: desc?.label ?? '' }
      pipelines.push(p)
      return p
    },
    createBuffer: makeBuf,
    createTexture: makeTex,
    createBindGroup: (desc) => {
      const bg = { kind: 'bg', label: desc?.label ?? '', entries: desc?.entries ?? [] }
      bindGroups.push(bg)
      return bg
    },
    queue: {
      writeBuffer: () => {},
      writeTexture: () => {},
      submit: () => {},
      onSubmittedWorkDone: () => Promise.resolve(),
    },
  }
  return { device, buffers, textures, shaders, bgls, bindGroups, pipelines }
}

function makeMockEncoder() {
  return {
    beginComputePass: () => ({ setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} }),
    beginRenderPass: () => ({ setViewport() {}, setScissorRect() {}, setPipeline() {}, setBindGroup() {}, draw() {}, end() {} }),
    copyTextureToTexture() {},
    clearBuffer() {},
    finish: () => ({}),
  }
}

test('ReSTIR removes unread resSpatial across init, resize, shader, bind group, and stats (#1875)', async () => {
  const { device, buffers, shaders, bgls, bindGroups } = makeMockGpuDevice()
  const occlusionWgsl = 'fn traceLightVisibility(p: vec3f, n: vec3f, l: ClusterLight, b: f32, s: u32, sc: bool) -> f32 { return 1.0; }'
  const restir = await createRestirDI(device, {
    maxSize: [320, 180],
    evalMode: 'scene',
    occlusionWgsl,
  })

  // 1. No resSpatial allocated at init; reservoirBytes accounts for 3 reservoir buffers only.
  assert.equal(buffers.some((b) => b.label.includes('res-spatial')), false, 'no resSpatial buffer allocated at init')
  assert.equal(restir.stats().reservoirBytes, 320 * 180 * RESTIR_RESERVOIR_BYTES * 3)

  // 2. Spatial shader and BGL have no reservoirOut storage write binding.
  const spatialShader = shaders.find((s) => s.label === 'restir-spatial-shade')
  assert.ok(spatialShader, 'restir-spatial-shade shader created')
  assert.equal(spatialShader.code.includes('reservoirOut'), false, 'spatial shader has no reservoirOut writes')
  const spatialBgl = bgls.find((l) => l.label === 'restir-spatial-bgl')
  assert.ok(spatialBgl, 'restir-spatial-bgl created')
  assert.equal(spatialBgl.entries.length, 8, 'spatial BGL has 8 contiguous bindings (0..7)')
  assert.equal(spatialBgl.entries.some((e) => e.buffer?.type === 'storage'), false, 'no read-write storage buffer in spatial BGL')

  // 3. Resize via dispatch() does not allocate resSpatial and updates reservoirBytes to 3 buffers.
  const dummyTexView = { kind: 'view' }
  const dummyBuf = device.createBuffer({ label: 'lights', size: 64, usage: GPUBufferUsage.STORAGE })
  restir.dispatch(makeMockEncoder(), {
    depth: dummyTexView,
    normal: dummyTexView,
    albedo: dummyTexView,
    material: dummyTexView,
    velocity: dummyTexView,
    lightsBuffer: dummyBuf,
    lightCount: 1,
    camera: { eye: [0, 0, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7, aspect: 16 / 9 },
    renderSize: [640, 360],
  })
  assert.equal(buffers.some((b) => b.label.includes('res-spatial')), false, 'no resSpatial buffer allocated on resize')
  assert.equal(restir.stats().reservoirBytes, 640 * 360 * RESTIR_RESERVOIR_BYTES * 3)
  const spatialBg = bindGroups.find((bg) => bg.label === 'restir-spatial-bg-0')
  assert.ok(spatialBg && spatialBg.entries.length === 8, 'spatial bind group has 8 entries')

  restir.destroy()
  const activeResBufs = buffers.filter((b) => b.label.startsWith('restir-res-'))
  assert.ok(activeResBufs.length > 0 && activeResBufs.every((b) => b.destroyed), 'all remaining reservoir buffers destroyed')
})

test('Phase 6 GI is quarantined for post-v1 with 0 VRAM, 0 pipelines, and 0 legacy VoxelGI coupling on default v1 paths (#1875)', () => {
  const { device, buffers, textures, shaders, pipelines } = makeMockGpuDevice()

  // Default v1 construction (no overrides): 0 VRAM, 0 shaders, 0 pipelines.
  const ctrl = new Phase6GiController(device, { tier: 'ultra', phone: false })
  assert.equal(ctrl.isActive, false)
  assert.equal(buffers.length, 0)
  assert.equal(textures.length, 0)
  assert.equal(shaders.length, 0)
  assert.equal(pipelines.length, 0)

  // Tier change without opt-in still allocates nothing.
  ctrl.setTier('high', false)
  assert.equal(ctrl.isActive, false)
  assert.equal(buffers.length, 0)
  assert.equal(pipelines.length, 0)

  // Wiring an inactive Phase6GiController via setExternalPasses keeps st.extPhase6Gi null.
  let ensureHalfCalled = false
  const fakeMarchState = {
    behind: false,
    fastShadeOn: false,
    giOn: false,
    mirrorsEnabled: false,
    secondaryWarmStarted: false,
    gtaoWanted: false,
    hasCompute: false,
    extGi: null,
    extPhase6Gi: null,
    extRestir: null,
    voxelizer: null,
    zeroHalfView: { kind: 'zero-half' },
    boundGiView: { kind: 'zero-half' },
    halfGbufPipeline: null,
    halfGbufLoading: null,
    set halfGbufTex(_) { ensureHalfCalled = true },
    shadeBind1: null,
    shadeBind1Layout: {},
    gtaoFallbackView: {},
    zeroHalfArrayView: {},
    reflFallbackView: {},
    reflRawView: null,
    device,
  }
  setExternalPasses(fakeMarchState, { phase6Gi: ctrl })
  assert.equal(fakeMarchState.extPhase6Gi, null, 'inactive Phase6GiController is not retained on MarchState')
  assert.equal(ensureHalfCalled, false)
  ctrl.destroy()

  // pipelines.ts uses `import type { Phase6GiController }` (never static-imports phase6-gi.ts on default v1 paths).
  const pipelinesSrc = readFileSync(new URL('../../places/sf/main/pipelines.ts', import.meta.url), 'utf8')
  assert.match(pipelinesSrc, /import type \{ Phase6GiController \} from/)
  assert.doesNotMatch(pipelinesSrc, /import \{ Phase6GiController \} from/)

  // frame-scene.ts decouples default v1 paths from Phase 6 and legacyGiRan, while allowing opt-in Phase 6 without VoxelGI.
  const makeRenderer = (queryStr, giPass) => {
    const probed = []
    let lastDrawExtra = null
    const renderer = createSceneRenderer({
      query: new URLSearchParams(queryStr),
      gpu: { sceneFormat: 'rgba16float' },
      canvas: { width: 1280 },
      world: { levels: [{ grid: [16, 16, 16] }] },
      march: {
        sun: { s: [0, 1, 0] },
        day: 1,
        rain: 0,
        cloud: 0,
        fog: 0,
        under: false,
        air: { clouds: 0, haze: 1 },
        tubeLights: { darkBackdrop: 0 },
        localLights: { clustered: null, clusterCount: 0 },
        giRan: true,
        legacyGiRan: false,
        gtaoRan: false,
        restirRan: false,
        velocityView: null,
        draw(_enc, _to, _v, _f, _t, _tm, _o, _s, extra) { lastDrawExtra = { ...extra } },
      },
      farModel: { draw() {}, depth: {}, portalMask: null },
      pose: { x: 0, y: 20, z: 0 },
      shown: { rawSun: [0, 1, 0], direct: 1, low: 0 },
      seen: { first: 1 },
      off: new Set(),
      started: 0,
      phone: false,
      eagerAll: false,
      spaceY: 5000,
      clock: null,
      overlayPasses: { passes: 0, merged: 0, mask: 0 },
      folkSeen: new Map(),
      carplay: { unit: null },
      shedding: () => false,
      updateLocalLights: () => {},
      ensurePlanet: () => {},
      ensureFroxelFog: () => {},
      ensureVolCloudsSize: () => {},
      resetTaa: () => {},
      getPendingShaderProbe: () => null,
      clearPendingShaderProbe: () => {},
      getLost: () => false,
      getActiveFeatures: () => ({ shadows: true, mirrors: false, volumetrics: false, gi: true, fastShade: false }),
      getActiveSpec: () => ({ gi: true, restir: false, contactShadows: false, windField: false, groundTrails: 'off', brickSurface: 'off', gpuFluids: 'off' }),
      getBudgetTier: () => 'high',
      getUpscaleMode: () => 'off',
      getTaaEnabled: () => false,
      getTaaPass: () => null,
      getClusterLightsEnabled: () => false,
      getDynShadowsEnabled: () => false,
      getDynShadows: () => null,
      getSkyLutEnabled: () => false,
      getSkyLut: () => null,
      getVolCloudsEnabled: () => false,
      getVolClouds: () => null,
      getVolCloudsMax: () => [0, 0],
      getFroxelFogEnabled: () => false,
      getFroxelFog: () => null,
      getGiOverride: () => null,
      getGiPass: () => giPass,
      getRestirOverride: () => false,
      getRestirPass: () => null,
      getCatenaryWires: () => null,
      getCatenaryEnabled: () => false,
      getCatenaryShadowsEnabled: () => false,
      getLampPhaseOverride: () => null,
      getFlames: () => new Float32Array(0),
      getPlanet: () => null,
      getSkyEggs: () => null,
      getMarine: () => null,
      getWater: () => null,
      getRubble: () => null,
      getGrass: () => null,
      getFolk: () => ({ hasSkinned: true, prepare: () => true, castShadows() {}, characters: { recordGiProbe(_e, p) { probed.push(p) } } }),
      getFalling: () => null,
      getHeroRenderer: () => undefined,
      getShaderProbeGpu: () => null,
      getPortalDraw: () => null,
      getPillars: () => null,
      getPlayHooks: () => null,
    })
    const view = { eye: [0, 20, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }
    const out = renderer.renderScenePass({
      encoder: makeMockEncoder(),
      to: { size: [640, 360], allocSize: [640, 360], color: {}, depth: {} },
      v: view,
      extView: view,
      flags: SHADOWS,
      dt: 1 / 60,
      now: 16,
      worldRate: 1,
      indoors: false,
      podiumActive: false,
      cameraCut: false,
      timed: false,
      timedPhase: 0,
      timedBase: false,
      timedPace: false,
    })
    return { out, probed, lastDrawExtra }
  }

  // Default v1 path with no VoxelGI pass: giActive is false.
  const v1NoGi = makeRenderer('', null)
  assert.equal(v1NoGi.out.giActive, false)
  // Default v1 path with VoxelGI pass: uses march.giRan (ignores legacyGiRan flag).
  const fakeGiPass = { id: 'voxel-gi' }
  const v1WithGi = makeRenderer('', fakeGiPass)
  assert.equal(v1WithGi.out.giActive, true)
  assert.equal(v1WithGi.probed[0], fakeGiPass, 'default v1 path passes VoxelGI directly via march.giRan')
  // Experimental opt-in Phase 6 path with no VoxelGI pass: giActive is true without requiring VoxelGI.
  const p6NoVoxelGi = makeRenderer('gi_phase6=1', null)
  assert.equal(p6NoVoxelGi.out.giActive, true, 'quarantined Phase 6 path does not couple to VoxelGI giPass')
  assert.equal(p6NoVoxelGi.probed[0], null)
})

test('march/draw.ts calls syncCascadeMips before snapshotting cascadeMipLayout.stageEpoch (#1875)', () => {
  const { device } = makeMockGpuDevice()
  const shadeExtraRaw = new ArrayBuffer(SHADE_EXTRA_BYTES)
  const shadeExtraBuf = new Float32Array(shadeExtraRaw)
  const shadeExtraU32 = new Uint32Array(shadeExtraRaw)
  let epoch = 1
  const paged = {
    get cascadeMipLayout() {
      return { mipBase: 1024, slotMask: 255, slotCount: 256, stageEpoch: epoch }
    },
    syncCascadeMips() {
      epoch = 2
      return 1
    },
  }
  const block = new ArrayBuffer(GLOBALS_BYTES)
  const f = new Float32Array(block)
  const u = new Uint32Array(block)
  const i32 = new Int32Array(block)
  const cloudView = { kind: 'cloud-view' }
  const trailView = { kind: 'trail-view' }
  const brickBuf = { kind: 'brick-buf' }
  const fakePipe = { kind: 'pipe' }
  const plainCompiled = {
    pipeline: fakePipe,
    key: 'rgba16float:0:tc0',
    format: 'rgba16float',
    mirrors: false,
    night: false,
    useFastShade: false,
    useAutotile: false,
    trackCMask: 0,
    useStudioPodium: false,
  }
  const st = {
    device,
    format: 'rgba16float',
    hasCompute: false,
    behind: false,
    isPhone: false,
    qualityTier: 'high',
    fineScale: 1,
    detail: 1,
    detailedRain: false,
    rain: 0,
    fog: 0,
    front: 0,
    froxelsOwnFog: false,
    day: 1,
    low: 0,
    direct: 1,
    under: false,
    maps: true,
    deferNonCritical: false,
    secondaryWarmStarted: false,
    mirrorsEnabled: false,
    gtaoWanted: false,
    giOn: false,
    fastShadeOn: false,
    autotileOn: false,
    brickSurfaceEnabled: false,
    groundTrailsEnabled: false,
    foliageShadeEnabled: false,
    foliageWarpEnabled: false,
    upperWindowEnabled: false,
    layeredAsphaltEnabled: false,
    splitReflOn: false,
    restirLodEnabled: true,
    restirExpected: false,
    clusterExpected: false,
    podiumBoot: false,
    canGroundTrails: false,
    waterCausticsEnabled: false,
    waterCausticsFeed: null,
    extWindField: null,
    extVolClouds: null,
    extDynShadows: null,
    extSkyLut: null,
    extGroundTrails: null,
    extGi: null,
    extPhase6Gi: null,
    extRestir: null,
    extDecals: null,
    extSdfSculpt: null,
    voxelizer: null,
    runoff: null,
    halfGbufPipeline: null,
    reflClassifyPipe: null,
    reflDenoisePipe: null,
    reflTraceDayPipe: null,
    reflTraceNightPipe: null,
    visPodiumPipeline: null,
    visPipelines: new Map(),
    shadePipelines: new Map([['rgba16float:0:tc0', plainCompiled]]),
    drawnShadePipelines: new Set([fakePipe]),
    initPlain: plainCompiled,
    initMirrors: null,
    requestedShadeKey: '',
    lastDrawnShade: null,
    coldShadeDraws: 0,
    coldShadeToken: 0,
    coldShadePending: false,
    farMap: [0, 0, 0, 0],
    farBuf: new Float32Array(4),
    wedgeBuf: new Float32Array(8),
    keepBuf: new Float32Array(8),
    editsBuf: new Float32Array(64),
    litBuf: new Float32Array(128),
    farWedge: null,
    farKeep: null,
    lit: null,
    farEdits: [],
    beacons: [],
    neonLights: [],
    neonGain: 1,
    air: { haze: 1, clouds: 0 },
    localLights: { clustered: null, count: 0, clusterCount: 0, stats: { quality: 'low' }, buffer: {} },
    tubeLights: { active: false, darkBackdrop: 0, upload() {} },
    knobs: { active: false },
    screen: { up: 0, moon: 0, portal: false, rect: [0, 0, 1, 1] },
    moon: { sun: [0, 1, 0], disc: -1, fade: 0 },
    sunMaps: { s: [0, 1, 0], u: [1, 0, 0], v: [0, 0, 1], tell: () => ({ base: [0, 0, 0, 0], drawn: [0, 0, 0, 0] }), tile: null, all: null },
    looks: device.createBuffer({ label: 'looks', size: 16384, usage: GPUBufferUsage.UNIFORM }),
    globals: device.createBuffer({ label: 'globals', size: GLOBALS_BYTES, usage: GPUBufferUsage.UNIFORM }),
    shadeExtra: device.createBuffer({ label: 'shadeExtra', size: SHADE_EXTRA_BYTES, usage: GPUBufferUsage.UNIFORM }),
    shadeExtraRaw,
    shadeExtraBuf,
    shadeExtraU32,
    block,
    f,
    u,
    i32,
    skyGain: new Float32Array(4),
    hoverWords: new Uint32Array(4),
    lastDrawAnchor: [0, 0, 0],
    lastAnchor: [0, 0, 0],
    prevCam: { eye: [0, 0, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 },
    prevAspect: 1,
    prevEye: [0, 0, 0],
    prevEyeRel: [0, 0, 0],
    prevFwd: [0, 0, -1],
    prevRight: [1, 0, 0],
    prevUp: [0, 1, 0],
    hasPrevView: false,
    prevReflW: 0,
    prevReflH: 0,
    reflAutoFrame: 0,
    reflNeedsReset: false,
    panesWritten: new Set(),
    pendingEditRegions: [],
    auxCache: { get: () => st.lastAux, setActive() {}, evict() {} },
    lastAux: { panes: { width: 1, height: 1 }, panesView: {}, velocityView: {}, visNormalView: {} },
    self: {},
    shadeBind0: {},
    shadeBind1: {},
    shadeBind2: {},
    shadeBind3: {},
    volCloudsFallbackView: cloudView,
    groundTrailFallbackView: trailView,
    brickSurfaceFallbackBuf: brickBuf,
    lastGroundTrailView: trailView,
    lastBrickSurfaceBuf: brickBuf,
    shadeBind3Cache: new WeakMap([[cloudView, {}]]),
    visBind1: null,
    world: {
      options: { pagedCore: true },
      paged,
      levels: [{
        grid: [16, 16, 16],
        whole: { low: [0, 0, 0], high: [16, 16, 16] },
        topOrigin: [0, 0, 0],
        unmade: false,
        roof: 0,
        roofs: [0, 0, 0, 0],
      }],
      poolBuffer: device.createBuffer({ label: 'pool', size: 64, usage: GPUBufferUsage.STORAGE }),
      flush() {},
    },
  }
  const view = { eye: [0, 20, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }
  const target = { size: [64, 64], allocSize: [64, 64], color: {}, depth: {}, format: 'rgba16float' }
  drawMarch(st, makeMockEncoder(), target, view, SHADOWS, 0)
  assert.equal(shadeExtraU32[SHADE_EXTRA_PAGED_MIP_F32 + 3], 2, 'stageEpoch reflects post-syncCascadeMips epoch in the same frame')
})

test('paged-bricks.ts guards standalone cascadeMips.dispatch in !predictor.ready by enabled and tier budget (#1875)', () => {
  const calls = []
  const fakeBrickPages = Object.create(BrickPages.prototype)
  fakeBrickPages.stopped = false
  fakeBrickPages.lastSync = undefined
  fakeBrickPages.cascadeMipsEnabled = false
  fakeBrickPages.cascadeMipsBudget = 0
  fakeBrickPages.prediction = {
    hasActivePrediction: () => true,
    gpuApplied: false,
    dirty: false,
    ring: [],
    confirmedRev: 0,
    stats: { gpuDispatches: 0 },
  }
  fakeBrickPages.predictor = {
    isFailed: false,
    ready: false,
  }
  fakeBrickPages.cascadeMips = {
    setEnabled(on) { calls.push(['setEnabled', on]) },
    dispatch(_levels, _pool, budget, encoder) {
      calls.push(['dispatch', budget, encoder === undefined ? 'standalone' : 'frame'])
      return 1
    },
  }

  const levels = []
  const pool = {}
  const top = {}

  // 1. Before syncCascadeMips enables it: !predictor.ready must NOT dispatch un-gated.
  BrickPages.prototype.syncPrediction.call(fakeBrickPages, {}, levels, [], pool, top, [])
  assert.equal(calls.filter((c) => c[0] === 'dispatch').length, 0, 'does not dispatch before syncCascadeMips enables cascade mips')

  // 2. When disabled (min tier): !predictor.ready must NOT dispatch.
  BrickPages.prototype.syncCascadeMips.call(fakeBrickPages, levels, pool, false, 16)
  BrickPages.prototype.syncPrediction.call(fakeBrickPages, {}, levels, [], pool, top, [])
  assert.equal(calls.filter((c) => c[0] === 'dispatch').length, 0, 'does not dispatch when disabled on min tier')

  // 3. When enabled on phone (budget = 4): !predictor.ready respects tier cap (budget = 4).
  BrickPages.prototype.syncCascadeMips.call(fakeBrickPages, levels, pool, true, 4, { kind: 'encoder' })
  calls.length = 0
  BrickPages.prototype.syncPrediction.call(fakeBrickPages, {}, levels, [], pool, top, [])
  const dispatches = calls.filter((c) => c[0] === 'dispatch')
  assert.equal(dispatches.length, 1, 'dispatches once when enabled and predictor not ready')
  assert.equal(dispatches[0][1], 4, 'passes stored tier budget (4 on phone) instead of unbounded default')
})

test('march/draw-lighting.ts preserves pendingEditRegions across night ReSTIR pass for 4-frame TTL (#1875)', () => {
  const { device } = makeMockGpuDevice()
  const recordedPasses = []
  const dispatchedInputs = []
  const fakeView = { kind: 'view' }
  const st = {
    device,
    marchGraph: {
      createTransient: (desc) => ({ label: desc.label }),
      addPass: (p) => { recordedPasses.push(p); return p.name },
    },
    halfAllocW: 160,
    halfAllocH: 90,
    halfDepthView: fakeView,
    halfAlbedoView: fakeView,
    halfMatView: fakeView,
    halfVelView: fakeView,
    beamBind0: {},
    rain: 0,
    isPhone: false,
    fastShadeOn: false,
    restirLodEnabled: true,
    extPhase6Gi: null,
    restirJitterBuf: new Float32Array(2),
    restirPackedTex: null,
    restirPackedW: 0,
    restirPackedH: 0,
    restirPackedView: fakeView,
    boundRestirView: fakeView,
    pendingEditRegions: [{ centerWorld: [10, 20, 30], radiusCells: 8, age: 0 }],
    localLights: {
      clustered: { lightsBuffer: {}, clusterGridBuffer: {}, lightIndexBuffer: {}, indexPoolCapacity: 64 },
    },
    extRestir: {
      dispatch(_enc, input) {
        dispatchedInputs.push({
          lodDisocclusionAware: input.lodDisocclusionAware,
          editRegionsLen: input.editRegions?.length ?? 0,
        })
        return fakeView
      },
      outputTexture: { width: 160, height: 90 },
      specOutputTexture: { width: 160, height: 90 },
    },
    lastRestirRan: false,
  }

  const half = { normal: 'n', depth: 'd', velocity: 'v', material: 'm', albedo: 'a' }
  const view = { eye: [0, 10, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }
  addRestirPasses(st, half, [], undefined, view, [0, 0, 0], 320, 180, 160, 90, 0.5, 0.5, 4)
  assert.equal(recordedPasses.length, 1)
  recordedPasses[0].execute({
    encoder: makeMockEncoder(),
    resolveView: () => fakeView,
    resolveTexture: () => ({}),
  })

  assert.equal(dispatchedInputs[0].editRegionsLen, 1, 'ReSTIR receives pendingEditRegions on night frame')
  assert.equal(dispatchedInputs[0].lodDisocclusionAware, true, 'v1 ReSTIR LOD awareness remains active')
  assert.equal(st.pendingEditRegions.length, 1, 'addRestirPasses must NOT wipe pendingEditRegions (draw.ts owns 4-frame TTL)')
  assert.equal(st.pendingEditRegions[0].age, 0)
})
