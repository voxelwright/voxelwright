// Regression checks for Issue #1594 (iOS WebKit & Track C Mobile Performance Fix):
//   1. Track C lazy pipeline pacing (`buildSecondarySlices`) and `!phone` / `!fastShade` gating across
//      `pipelines.ts`, `frame-scene.ts`, `frame-loop.ts`, `frame-overlays.ts`, `combat-spells.ts`, and `main.ts`.
//   2. Zero synchronous `createComputePipeline` in `combat-optics.ts` / `driving-optics.ts` (async compile +
//      clean pending/failed skip), and zero synchronous `createRenderPipeline` when `hero-mesh/renderer.ts`
//      draws opaque or glass passes under `nearFade === true` (camera inside `VEHICLE_NEAR_FADE_START`).
//   3. WGSL `override` constants (`USE_FOLIAGE_WARP`, `USE_BRICK_SURFACE`, `USE_GROUND_TRAILS`,
//      `USE_FOLIAGE_SHADE`, `USE_LAYERED_ASPHALT`) compile out Track C shader blocks on phones & `fastShade`,
//      and `deferNonCritical: true` keeps `road-runoff` out of Frame-1 boot modules.
//   4. `auto-detect.ts` version bump (`AUTODETECT_VERSION >= 2`, `BENCH_VERSION >= 2`) invalidates stale v1
//      phone caches, `TIER_COST_MODELS.med` is strictly costlier than `min`, and `qualitySpecFor('med', true)`
//      is recalibrated for 60 fps mobile play while preserving `gtao: true` (so `openness()` stays compiled out).
//   5. `failed` latches on `ensureVoxelizer` / `ensureGtaoSize` in `march.ts` (and Track C loaders in `lazy-passes.ts`)
//      prevent per-frame dynamic `import()` retry storms after deploy hash turnover.
//
//   node engine/test/ios-webkit-trackc-perf.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readSource } from './lib/page-source.mjs'

Object.defineProperty(globalThis, 'navigator', {
  value: { maxTouchPoints: 0, userAgent: 'Safari' },
  configurable: true,
})
globalThis.screen = { width: 1728, height: 924 }
globalThis.location = { search: '?gtao=0&sun_compute=0&gi=0' }
globalThis.GPUBufferUsage = { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 }
globalThis.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }
globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
globalThis.GPUMapMode = { READ: 1, WRITE: 2 }
globalThis.GPUColorWrite = { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 }

const engineRoot = fileURLToPath(new URL('..', import.meta.url))
const readPage = (rel) => readSource(join(engineRoot, rel.startsWith('main') ? '../games/voxels-world/places/sf' : 'page', rel), 'utf8')

const { createCombatOptics } = await import('../page/combat-optics.ts')
const { createDrivingOptics } = await import('../page/driving-optics.ts')
const { createHeroRenderer } = await import('../page/hero-mesh.ts')
const { marcher } = await import('../page/march.ts')
const {
  AUTODETECT_STORAGE_KEY,
  AUTODETECT_VERSION,
  BENCH_VERSION,
  TIER_COST_MODELS,
  hardwareFingerprint,
  readAutoDetectCache,
  selectQualityTier,
} = await import('../page/auto-detect.ts')
const { PHONE_MED_MAX_CANVAS_PIXELS, QUALITY_SPECS, qualitySpecFor } = await import('../page/perf-mode.ts')

let passed = 0
const check = (name, fn) => {
  fn()
  passed++
  console.log(`  ok  ${name}`)
}
const checkAsync = async (name, fn) => {
  await fn()
  passed++
  console.log(`  ok  ${name}`)
}

const makeMockBuf = (size = 64) => ({
  size,
  destroy() {},
  mapAsync: async () => {},
  getMappedRange: () => new ArrayBuffer(size),
  unmap() {},
})

const makeMockTex = () => ({
  createView: () => ({ __view: true }),
  destroy() {},
})

const makeMockEncoder = () => ({
  copyBufferToBuffer() {},
  copyTextureToTexture() {},
  beginComputePass() {
    return { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, dispatchWorkgroupsIndirect() {}, end() {} }
  },
  beginRenderPass() {
    return { setViewport() {}, setScissorRect() {}, setPipeline() {}, setBindGroup() {}, setVertexBuffer() {}, setIndexBuffer() {}, draw() {}, drawIndexed() {}, end() {} }
  },
  finish() { return {} },
})

console.log('ios-webkit-trackc-perf (#1594):')

// ── 1. Unpaced Frame-1 Track C compiles & phone pass gating ───────────────────
const { environmentLimits } = await import('../page/perf-mode.ts')
check('1a. SF gates Track C on phones and never fires unpaced outside eagerAll', () => {
  const src = readPage('main/pipelines.ts')
  const limits = environmentLimits(new URLSearchParams(), true, true, false)
  assert.deepEqual(limits, {
    groundTrailsWanted: false, brickSurfaceWanted: false, windFieldWanted: false,
    clothBannersWanted: false, ambientAirWanted: false,
  })
  assert.match(src, /eagerAll && effects\.ambientAir\s*\?\s*import\('[^']+\/ambient-air\.ts'\)/,
    'initAmbientAir only runs eagerly at boot when eagerAll and enabled')
  const warmupSrc = readPage('main/pipeline-warmup.ts')
  assert.doesNotMatch(warmupSrc, /slices\.unshift\(\(\)\s*=>\s*[^\n]*ambientAir/,
    'ambientAir is pushed in paced secondary slices rather than unshifted ahead of critical work')
  assert.match(src, /else if \(eagerAll && !stageWorkbench && !bootFastShade\)\s*\{\s*if \(wanted\.groundTrailsWanted\)/,
    'Track C passes at end of openPipelines only fire eagerly under eagerAll')
  for (const name of ['ensureWindField', 'ensureGroundTrails', 'ensureBrickSurface', 'ensureClothBanners', 'ensureAmbientAir']) {
    assert.match(warmupSrc, new RegExp(`slices\\.push\\([\\s\\S]{0,260}${name}\\(\\)`),
      `${name} is scheduled as an individual paced slice in buildSecondarySlices()`)
  }
  assert.doesNotMatch(warmupSrc, /if \(windFieldWanted && !ctrl\.windField\)/,
    'buildSecondarySlices() keeps Track C slice list length stable (no conditional push on !ctrl.windField)')
  assert.doesNotMatch(warmupSrc, /if \(!stageWorkbench && !getPodiumActive\(\)\) \{\s*if \(windFieldWanted/,
    'buildSecondarySlices() keeps Track C slice list length stable across podium transitions')
})

check('1b. frame-scene.ts, frame-loop.ts, frame-overlays.ts, combat-spells.ts, and main.ts gate Track C on phones & warmup readiness', () => {
  const sceneSrc = readPage('main/frame-scene.ts')
  assert.match(sceneSrc, /if \(!windField && !phone && !suppressWind\) ensureWindField\?\.\(\)/, 'ensureWindField gated on !phone && !fastShade')
  assert.match(sceneSrc, /if \(!groundTrails && !phone && !suppressTrails\) ensureGroundTrails\?\.\(\)/, 'ensureGroundTrails gated on !phone && !fastShade')
  assert.match(sceneSrc, /if \(!brickSurface && !phone && !suppressBrickSurf\) ensureBrickSurface\?\.\(\)/, 'ensureBrickSurface gated on !phone && !fastShade')
  assert.match(sceneSrc, /if \(grass && ph && !phone && !activeFeatures\.fastShade/, 'grass (400K blade verts) skipped on phone / fastShade')

  const loopSrc = readPage('main/frame-loop.ts')
  assert.match(loopSrc, /march\.roadWeather\([^,]+,\s*pacing\.tier !== 'phone' && activeTierNow !== 'min' && activeSpecNow\.roadSurface === 'full'\)/,
    'roadWeather detailed mode gated on pacing.tier !== phone and roadSurface === full')

  const overlaysSrc = readPage('main/frame-post-fx.ts')
  assert.match(overlaysSrc, /if \(ambientAir && ambientAir\.ready && \(!lowTier \|\| query\.get\('ambient_air'\) === '1'\)/,
    'ambientAir drawing gated on !lowTier (phone / min)')

  const spellsSrc = readPage('main/combat-spells.ts')
  assert.match(spellsSrc, /openGrassPass\s*=\s*\(\)\s*=>\s*\([^\n]*phone && query\.get\('grass'\) !== '1'/,
    'openGrassPass skips createGrass on phone unless ?grass=1')

  const mainSrc = readPage('main.ts')
  for (const fn of ['ensureGroundTrails', 'ensureBrickSurface', 'ensureWindField', 'ensureClothBanners']) {
    assert.match(mainSrc, new RegExp(`${fn}:\\s*\\(\\)\\s*=>\\s*\\{\\s*if \\(gpuSvc\\.pipelines\\?\\.shaders\\.ready\\)`),
      `main.ts guards ${fn} behind shaders.ready so Frame 1 never bypasses runPacedSlices`)
  }
})

// ── 2. Async combat/driving optics & prewarmed hero nearFade ─────────────────
await checkAsync('2a. combat-optics.ts compiles all 3 compute pipelines async and skips pending/failed frames cleanly', async () => {
  const src = readPage('combat-optics.ts')
  assert.doesNotMatch(src, /device\.createComputePipeline\(/, 'combat-optics.ts has zero sync createComputePipeline calls')

  const resolvers = []
  let asyncCalls = 0
  const dev = {
    createSampler: () => ({}),
    createShaderModule: () => ({}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createBindGroup: () => ({}),
    createBuffer: (d) => makeMockBuf(d?.size ?? 64),
    createTexture: () => makeMockTex(),
    createComputePipeline() { throw new Error('sync createComputePipeline forbidden') },
    createComputePipelineAsync(desc) {
      asyncCalls++
      return new Promise((resolve) => resolvers.push(() => resolve({ label: desc.label })))
    },
    queue: { writeBuffer() {}, writeTexture() {}, submit() {} },
  }

  const optics = createCombatOptics(dev)
  assert.equal(asyncCalls, 2, 'createCombatOptics respects the registry concurrency cap')
  assert.equal(optics.ready, false, 'combat optics starts not-ready while pipelines compile')

  const fakeSrc = { texture: makeMockTex(), color: { __view: true }, size: [640, 360], allocSize: [640, 360] }
  const activeInput = { adsBokeh: 0.8, depth: { __view: true }, hitPulse: 0.5 }
  const pendingOut = optics.apply(makeMockEncoder(), fakeSrc, activeInput, 1.0)
  assert.equal(pendingOut, fakeSrc, 'apply() while pending returns src unchanged')
  assert.equal(optics.stats().active, false, 'pending apply() reports idle stats')
  assert.equal(optics.stats().lastPasses, 0, 'pending apply() dispatches 0 compute passes')

  resolvers.shift()()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(asyncCalls, 3, 'the queued third compile starts when the first slot opens')
  for (const r of resolvers) r()
  await optics.whenReady()
  assert.equal(optics.ready, true, 'combat optics becomes ready once async compiles resolve')
  optics.destroy()

  // Rejection latches failure cleanly without throwing or retrying.
  const failDev = {
    ...dev,
    createComputePipelineAsync: () => Promise.reject(new Error('simulated Metal compile failure')),
  }
  const origWarn = console.warn
  console.warn = () => {}
  try {
    const failedOptics = createCombatOptics(failDev)
    await failedOptics.whenReady()
    assert.equal(failedOptics.ready, false, 'failed combat optics latches ready=false')
    assert.equal(failedOptics.apply(makeMockEncoder(), fakeSrc, activeInput, 1.0), fakeSrc)
    failedOptics.destroy()
  } finally {
    console.warn = origWarn
  }
})

await checkAsync('2b. driving-optics.ts compiles all 3 compute pipelines async and skips pending/failed frames cleanly', async () => {
  const src = readPage('driving-optics.ts')
  assert.doesNotMatch(src, /device\.createComputePipeline\(/, 'driving-optics.ts has zero sync createComputePipeline calls')

  const resolvers = []
  let asyncCalls = 0
  const dev = {
    createSampler: () => ({}),
    createShaderModule: () => ({}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createBindGroup: () => ({}),
    createBuffer: (d) => makeMockBuf(d?.size ?? 64),
    createTexture: () => makeMockTex(),
    createComputePipeline() { throw new Error('sync createComputePipeline forbidden') },
    createComputePipelineAsync(desc) {
      asyncCalls++
      return new Promise((resolve) => resolvers.push(() => resolve({ label: desc.label })))
    },
    queue: { writeBuffer() {}, writeTexture() {}, submit() {} },
  }

  const optics = createDrivingOptics(dev)
  assert.equal(asyncCalls, 2, 'createDrivingOptics respects the registry concurrency cap')
  assert.equal(optics.ready, false, 'driving optics starts not-ready while pipelines compile')

  const fakeSrc = { texture: makeMockTex(), color: { __view: true }, size: [640, 360], allocSize: [640, 360] }
  const activeInput = { night: 1, rain: 0.8, speedKmh: 210, boost: 1, chromaticLevel: 'high', reducedMotion: false }
  const pendingOut = optics.apply(makeMockEncoder(), fakeSrc, activeInput, 1.0)
  assert.equal(pendingOut, fakeSrc, 'apply() while pending returns src unchanged')
  assert.equal(optics.stats().active, false, 'pending apply() reports idle stats')
  assert.equal(optics.stats().lastPasses, 0, 'pending apply() dispatches 0 compute passes')

  resolvers.shift()()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(asyncCalls, 3, 'the queued third compile starts when the first slot opens')
  for (const r of resolvers) r()
  await optics.whenReady()
  assert.equal(optics.ready, true, 'driving optics becomes ready once async compiles resolve')
  optics.destroy()

  const failDev = {
    ...dev,
    createComputePipelineAsync: () => Promise.reject(new Error('simulated Metal compile failure')),
  }
  const origWarn = console.warn
  console.warn = () => {}
  try {
    const failedOptics = createDrivingOptics(failDev)
    await failedOptics.whenReady()
    assert.equal(failedOptics.ready, false, 'failed driving optics latches ready=false')
    assert.equal(failedOptics.apply(makeMockEncoder(), fakeSrc, activeInput, 1.0), fakeSrc)
    failedOptics.destroy()
  } finally {
    console.warn = origWarn
  }
})

await checkAsync('2c. hero-mesh/renderer.ts draws camera-near dithered opaque & glass passes with ZERO sync createRenderPipeline calls', async () => {
  const syncCompiled = []
  const heroDev = {
    lost: new Promise(() => {}),
    limits: { maxTextureDimension3D: 2048, minUniformBufferOffsetAlignment: 256 },
    createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createSampler: () => ({}),
    createBindGroup: () => ({}),
    createBuffer: (d) => makeMockBuf(d?.size ?? 64),
    createTexture: () => makeMockTex(),
    pushErrorScope() {},
    popErrorScope: async () => null,
    createRenderPipeline(desc) {
      syncCompiled.push(desc?.label ?? 'unknown')
      throw new Error(`unexpected sync createRenderPipeline: ${desc?.label}`)
    },
    createRenderPipelineAsync: async (desc) => ({ label: desc.label }),
    queue: { writeBuffer() {}, writeTexture() {}, submit() {}, onSubmittedWorkDone: async () => {} },
  }

  // Build a minimal HMS1 asset containing BOTH an opaque body range (layer=0) AND a glass pane range (layer=1) in pure JS.
  const atlasSide = 128
  const vertexCount = 6
  const indexCount = 6
  const rangeCount = 2
  const vertexBytes = 20
  const vertexOffset = 32 + rangeCount * 16
  const indexOffset = vertexOffset + vertexCount * vertexBytes
  const indexEnd = indexOffset + indexCount * 2
  const atlasOffset = (indexEnd + 3) & ~3
  const total = atlasOffset + atlasSide * atlasSide * 4
  const payload = new ArrayBuffer(total)
  const dv = new DataView(payload)
  dv.setUint32(0, 0x31534d48, true) // 'HMS1'
  dv.setUint32(4, total, true)
  dv.setUint32(8, vertexCount, true)
  dv.setUint32(12, indexCount, true)
  dv.setUint32(16, rangeCount, true)
  dv.setUint32(20, atlasSide, true)
  dv.setUint32(24, atlasSide, true)
  dv.setUint32(28, 0, true)
  // Range 0: opaque body (first=0, count=3, layer=0, subrole=0)
  dv.setUint32(32, 0, true); dv.setUint32(36, 3, true); dv.setUint32(40, 0, true); dv.setUint32(44, 0, true)
  // Range 1: glass pane (first=3, count=3, layer=1, subrole=0)
  dv.setUint32(48, 3, true); dv.setUint32(52, 3, true); dv.setUint32(56, 1, true); dv.setUint32(60, 0, true)
  const coords = [
    [0, 0, 0], [0x3c00, 0, 0], [0, 0x3c00, 0],
    [0, 0x3c00, 0], [0x3c00, 0x3c00, 0], [0x3c00, 0, 0x3c00],
  ]
  for (let i = 0; i < vertexCount; i++) {
    const p = vertexOffset + i * vertexBytes
    dv.setUint16(p + 0, coords[i][0], true)
    dv.setUint16(p + 2, coords[i][1], true)
    dv.setUint16(p + 4, coords[i][2], true)
    dv.setUint16(p + 6, 0x3c00, true)
    dv.setUint8(p + 16, i >= 3 ? 1 : 0) // layer: 0 opaque, 1 glass
    dv.setUint16(indexOffset + i * 2, i, true)
  }
  new Uint8Array(payload, atlasOffset).fill(200)
  const sha = createHash('sha256').update(new Uint8Array(payload)).digest('hex')

  const renderer = await createHeroRenderer(
    heroDev,
    async () => ({ ok: true, status: 200, arrayBuffer: async () => payload.slice(0) }),
    'rg11b10ufloat',
    { velocityMode: 'colour', aux: false, mirrored: false, detailAtlas: false, damageEager: true, backgroundSecondary: false },
  )
  await new Promise((r) => setTimeout(r, 30))

  const coarseSize = [24, 16, 12]
  const kinds = new Uint16Array(24 * 16 * 12).fill(1)
  const skin = await renderer.loadSkin('nearfade-test-car', 1, {
    descriptor: { version: 1, url: '/nearfade.hms', sha256: sha, byteLength: payload.byteLength },
    baseline: { size: coarseSize, kinds, restSize: coarseSize, per: 1, origin: [0, 0, 0] },
  })
  const skinEjected = await renderer.loadSkin('nearfade-ejected-car', 1, {
    descriptor: { version: 1, url: '/nearfade.hms', sha256: sha, byteLength: payload.byteLength },
    baseline: { size: coarseSize, kinds, restSize: coarseSize, per: 1, origin: [0, 0, 0] },
  })

  // Place camera eye right next to the car box (distance < VEHICLE_NEAR_FADE_START) so draw.nearFade === true.
  const worldMat = new Float32Array([1, 0, 0, 0,  0, 1, 0, 0,  0, 0, 1, 0,  0, 0, 0, 1])
  const vp = new Float32Array([1, 0, 0, 0,  0, 1, 0, 0,  0, 0, 1, 0,  0, 0, 0, 1])
  const view = {
    eye: [12, 8, 6],
    vp,
    sun: [0.4, 0.8, 0.4, 1],
    sunColour: [1, 1, 1, 1],
    ambient: [0.3, 0.35, 0.4, 1],
    tubeAnchor: [0, 0, 0],
    lighting: {
      globals: makeMockBuf(256),
      sunMap: { __view: true },
      localLights: makeMockBuf(256),
      tubeLights: makeMockBuf(256),
    },
    detailAtlas: false,
  }
  const target = { format: 'rg11b10ufloat', width: 440, height: 755 }
  const pass = {
    setPipeline() {}, setBindGroup() {}, setVertexBuffer() {}, setIndexBuffer() {},
    draw() {}, drawIndexed() {},
  }

  const temporal = { prevVP: vp, ndcJitter: [0, 0] }
  // Test BOTH an intact car AND an ejected car (per-range opaque nearFadePipe + glass carvedPipe) under nearFade === true.
  const frame = renderer.prepare(view, target, temporal, [
    { skin, worldMat },
    { skin: skinEjected, worldMat, ejected: true },
  ])
  frame.recordOpaque(pass)
  frame.recordGlass(pass, undefined, 1)
  frame.recordGlass(pass, undefined, 2)
  assert.equal(syncCompiled.length, 0, `nearFade opaque + ejected + far/near glass triggered 0 sync compiles (got ${syncCompiled.join(', ')})`)
  assert.ok(frame.drawn.calls >= 10, `expected >= 10 draw calls across intact & ejected cars (got ${frame.drawn.calls})`)
  frame.discard()
  renderer.destroy()
})

// ── 3. Track C WGSL override constants in cs_vis & march-shade.ts ────────────
await checkAsync('3. march-trace & march-shade gate Track C shaders behind WGSL override constants, preserve lean exposedCourse, rebind deferred runoff, and avoid far+warp sync compiles', async () => {
  const runMarchWith = async (opts, hooks = {}) => {
    const shaderSources = new Map()
    const createdMods = []
    const visConstants = []
    const shadeConstants = []
    const syncCompute = []
    const bindGroups = []
    const dev = {
      features: new Set(['shader-f16']),
      limits: { maxStorageBufferBindingSize: 1 << 28, maxBufferSize: 1 << 28 },
      createShaderModule({ label, code }) {
        createdMods.push(label)
        if (code) shaderSources.set(label, code)
        return { label, async getCompilationInfo() { return { messages: [] } } }
      },
      createBuffer: (d) => ({ ...makeMockBuf(d?.size ?? 64), label: d?.label ?? '' }),
      createTexture: () => makeMockTex(),
      createSampler: () => ({}),
      createBindGroupLayout: () => ({}),
      createPipelineLayout: () => ({}),
      createBindGroup(d) { bindGroups.push(d); return {} },
      createComputePipeline(d) {
        syncCompute.push(d?.label ?? 'compute')
        if (d?.compute?.constants && 'USE_FOLIAGE_WARP' in d.compute.constants) visConstants.push(d.compute.constants)
        return { label: d?.label ?? 'compute', getBindGroupLayout: () => ({}) }
      },
      async createComputePipelineAsync(d) {
        if (hooks.holdCompute?.(d)) {
          return new Promise(() => {})
        }
        if (d?.compute?.constants && 'USE_FOLIAGE_WARP' in d.compute.constants) visConstants.push(d.compute.constants)
        return { label: d?.label ?? 'compute', getBindGroupLayout: () => ({}) }
      },
      createRenderPipeline(d) {
        if (d?.fragment?.constants && 'USE_BRICK_SURFACE' in d.fragment.constants) shadeConstants.push(d.fragment.constants)
        return { label: d?.label ?? 'render', targets: d?.fragment?.targets?.length ?? 1 }
      },
      async createRenderPipelineAsync(d) {
        if (d?.fragment?.constants && 'USE_BRICK_SURFACE' in d.fragment.constants) shadeConstants.push(d.fragment.constants)
        return { label: d?.label ?? 'render', targets: d?.fragment?.targets?.length ?? 1 }
      },
      createCommandEncoder: () => makeMockEncoder(),
      queue: { writeBuffer() {}, writeTexture() {}, submit() {}, onSubmittedWorkDone: async () => {} },
    }
    const fakeWorld = {
      options: { grid: [8, 8, 8], surveyedWalls: true, bricks: true, fineSun: false, fine: 0 },
      levels: Array.from({ length: 8 }, (_, i) => ({
        index: i, grid: [8, 8, 8], origin: [0, 0, 0], whole: { low: [0, 0, 0], high: [8, 8, 8] }, roof: 1000, roofs: [1000, 1000, 1000, 1000],
      })),
      stride: 1024,
      poolBuffer: makeMockBuf(4096),
      topBuffer: makeMockBuf(4096),
      flush() {},
      wholeFrom() { return 0 },
      info() { return { origin: [0, 0, 0], wrap: [0, 0, 0], roof: 1000, roofs: [1000, 1000, 1000, 1000] } },
    }
    const m = await marcher(dev, 'rg11b10ufloat', fakeWorld, false, true, [800, 600], opts)
    return { m, shaderSources, createdMods, visConstants, shadeConstants, syncCompute, bindGroups }
  }

  // Phone med (`phone: true, fastShade: false`): all 5 Track C WGSL overrides MUST be 0!
  const phoneRun = await runMarchWith({ phone: true, fastShade: false, deferNonCritical: true })
  const visWgsl = phoneRun.shaderSources.get('march-vis') ?? ''
  const shadeWgsl = phoneRun.shaderSources.get('march-shade') ?? ''
  assert.match(visWgsl, /override USE_FOLIAGE_WARP:\s*bool\s*=\s*false;/, 'march-vis declares override USE_FOLIAGE_WARP')
  assert.match(visWgsl, /isFoliageBrick\s*=\s*USE_FOLIAGE_WARP\s*&&/, 'traceFoliageBrick gated by USE_FOLIAGE_WARP')
  assert.match(visWgsl, /if \(USE_FOLIAGE_WARP && allFoliageL0/, 'cs_vis_flat foliage warp gated by USE_FOLIAGE_WARP')
  assert.match(shadeWgsl, /override USE_BRICK_SURFACE:\s*bool\s*=\s*false;/, 'march-shade declares override USE_BRICK_SURFACE')
  assert.match(shadeWgsl, /override USE_GROUND_TRAILS:\s*bool\s*=\s*false;/, 'march-shade declares override USE_GROUND_TRAILS')
  assert.match(shadeWgsl, /override USE_FOLIAGE_SHADE:\s*bool\s*=\s*false;/, 'march-shade declares override USE_FOLIAGE_SHADE')
  assert.match(shadeWgsl, /override USE_LAYERED_ASPHALT:\s*bool\s*=\s*true;/, 'march-shade declares override USE_LAYERED_ASPHALT')
  assert.match(shadeWgsl, /if \(USE_LAYERED_ASPHALT && !FAST_SHADE\)[\s\S]{0,1000}exposedCourse\(/,
    'lean road else-branch preserves exposedCourse for dug/cratered roads on phone and min')
  assert.match(shadeWgsl, /var leanRough = mix\(m\.rough, markFinish\.rough, markFinish\.gloss\)/,
    'lean road else-branch preserves road marking roughness')
  assert.ok(!phoneRun.createdMods.includes('road-runoff'), 'phone/deferred boot never creates road-runoff at boot')
  assert.ok(phoneRun.visConstants.length > 0 && phoneRun.visConstants.every((c) => c.USE_FOLIAGE_WARP === 0),
    'phone compiles march-vis with USE_FOLIAGE_WARP=0')
  assert.ok(phoneRun.shadeConstants.length > 0 && phoneRun.shadeConstants.every((c) =>
    c.USE_BRICK_SURFACE === 0 && c.USE_GROUND_TRAILS === 0 && c.USE_FOLIAGE_SHADE === 0 && c.USE_LAYERED_ASPHALT === 0),
    'phone compiles march-shade with all 4 Track C overrides = 0')
  phoneRun.m.destroy()

  // Desktop fastShade (`phone: false, fastShade: true`): all 5 Track C WGSL overrides MUST be 0!
  const fastRun = await runMarchWith({ phone: false, fastShade: true, deferNonCritical: true })
  assert.ok(fastRun.shadeConstants.every((c) =>
    c.USE_BRICK_SURFACE === 0 && c.USE_GROUND_TRAILS === 0 && c.USE_FOLIAGE_SHADE === 0 && c.USE_LAYERED_ASPHALT === 0),
    'fastShade compiles march-shade with all 4 Track C overrides = 0')
  assert.ok(!fastRun.createdMods.includes('road-runoff'), 'deferred desktop boot skips eager road-runoff before Frame 1')
  fastRun.m.destroy()

  // Desktop full shade (`phone: false, fastShade: false`): all 4 Track C shade overrides MUST be 1,
  // deferred road-runoff compiles in warmSecondarySteps() and rebinds shadeBind0 with `road-water`,
  // and far+foliageWarp transition falls back to cached near no-warp vis pipeline with 0 sync compute compiles.
  let holdWarpOrFar = false
  const deskRun = await runMarchWith(
    { phone: false, fastShade: false, deferNonCritical: true },
    { holdCompute: (d) => holdWarpOrFar && (d?.compute?.constants?.USE_FOLIAGE_WARP === 1 || d?.compute?.constants?.FAR_MODEL === 1) },
  )
  assert.ok(deskRun.shadeConstants.length > 0 && deskRun.shadeConstants.every((c) =>
    c.USE_BRICK_SURFACE === 1 && c.USE_GROUND_TRAILS === 1 && c.USE_FOLIAGE_SHADE === 1 && c.USE_LAYERED_ASPHALT === 1),
    'desktop full shade compiles march-shade with all 4 Track C overrides = 1')
  assert.ok(!deskRun.createdMods.includes('road-runoff'), 'deferred desktop boot keeps road-runoff out of Frame 1')

  // Run the runoff slice from warmSecondarySteps() and verify shadeBind0 rebinds binding 10 to `road-water`.
  const steps = deskRun.m.warmSecondarySteps()
  holdWarpOrFar = true
  for (const step of steps) {
    // Only await steps that do not hang on our held far/warp async pipelines.
    await Promise.race([step(), new Promise((r) => setTimeout(r, 15))])
  }
  assert.ok(deskRun.createdMods.includes('road-runoff'), 'warmSecondarySteps() creates road-runoff lazily')
  const reboundWater = deskRun.bindGroups.some((bg) =>
    bg.entries?.some?.((e) => e.binding === 10 && e.resource?.buffer?.label === 'road-water'))
  assert.ok(reboundWater, 'deferred road-runoff rebinds shadeBind0 binding 10 to road-water buffer')

  // Attach active windField + far distance while far/warp pipelines are still pending -> 0 sync createComputePipeline!
  deskRun.m.setExternalPasses({
    windField: {
      enabled: true,
      uniformBuffer: makeMockBuf(64),
      textureView: { __view: true },
      sampler: {},
      windHeader: new Float32Array([1, 0, 5, 0.5]),
      windState: new Float32Array([1, 1, 0, 1]),
    },
  })
  deskRun.m.farCover([0, 0], 64, 500, new Uint32Array(128))
  deskRun.syncCompute.length = 0
  deskRun.m.draw(
    makeMockEncoder(),
    { color: { __view: true }, depth: { __view: true }, size: [640, 360], allocSize: [640, 360], format: 'rg11b10ufloat' },
    { eye: [10, 20, 10], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.5 },
    0,
    1.0,
  )
  assert.equal(deskRun.syncCompute.length, 0,
    `far + foliageWarp while warming uses cached near no-warp pipeline with 0 sync compute compiles (got ${deskRun.syncCompute.join(', ')})`)
  deskRun.m.destroy()
})

// ── 4. Auto-detect cache version bump & recalibrated phone med preset ────────
check('4. auto-detect cache invalidates stale v1 entries and phone med preset + cost model are recalibrated', () => {
  assert.ok(AUTODETECT_VERSION >= 2, `AUTODETECT_VERSION bumped to >= 2 (got ${AUTODETECT_VERSION})`)
  assert.ok(BENCH_VERSION >= 2, `BENCH_VERSION bumped to >= 2 (got ${BENCH_VERSION})`)

  const store = new Map()
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) }
  const fp = hardwareFingerprint({ vendor: 'apple', architecture: 'apple-gpu', description: 'Apple GPU', canF16: true, maxStorageBufferBindingSize: 1 << 30 })
  storage.setItem(AUTODETECT_STORAGE_KEY, JSON.stringify({ v: 1, benchVersion: 1, fingerprint: fp, marchMpMs: 0.9, bwMpMs: 0.5, measuredAt: Date.now() }))
  assert.equal(readAutoDetectCache(storage, fp, Date.now()), null, 'stale v1 iPhone auto-detect cache is invalidated')

  assert.ok(TIER_COST_MODELS.med.kMarch > TIER_COST_MODELS.min.kMarch, 'TIER_COST_MODELS.med.kMarch > min.kMarch')
  assert.ok(TIER_COST_MODELS.med.fixedMarchMP > TIER_COST_MODELS.min.fixedMarchMP, 'TIER_COST_MODELS.med.fixedMarchMP > min.fixedMarchMP')

  const phoneMed = qualitySpecFor('med', true)
  assert.ok(phoneMed.maxCanvasPixels <= PHONE_MED_MAX_CANVAS_PIXELS && phoneMed.maxCanvasPixels < 2_073_600,
    `phone med caps maxCanvasPixels below 2.07M (got ${phoneMed.maxCanvasPixels})`)
  assert.ok(phoneMed.marchDetail >= 1.25, `phone med relaxes marchDetail >= 1.25 (got ${phoneMed.marchDetail})`)
  assert.equal(phoneMed.volClouds, false, 'phone med disables volClouds')
  assert.equal(phoneMed.froxelFog, false, 'phone med disables froxelFog')
  assert.equal(phoneMed.dynShadows, false, 'phone med disables dynShadows')
  assert.equal(phoneMed.motionBlur, false, 'phone med disables motionBlur')
  assert.equal(phoneMed.gtao, true, 'phone med keeps gtao: true so USE_GTAO=1 dead-code-eliminates openness()')
  assert.equal(phoneMed.shadows, true, 'phone med keeps shadows')
  assert.equal(phoneMed.mirrors, true, 'phone med keeps mirrors')
  assert.equal(phoneMed.upscale, 'tsr', 'phone med keeps TSR upscaling')
  assert.equal(qualitySpecFor('med', false), QUALITY_SPECS.med, 'desktop med spec unchanged')

  // Flagship iPhone 17 Pro Max selects med cleanly; slow mobile drops to min.
  const iphone = { cssWidth: 440, cssHeight: 956, dpr: 3, refreshHz: 120 }
  const flagshipDecision = selectQualityTier({ marchMpMs: 0.85, bwMpMs: 0.45, source: 'probe' }, iphone, 'constrained', { isAppleMobileWebKit: true })
  assert.equal(flagshipDecision.tier, 'med', 'flagship iPhone selects med')
  const slowDecision = selectQualityTier({ marchMpMs: 3.5, bwMpMs: 2.0, source: 'probe' }, iphone, 'constrained', { isAppleMobileWebKit: true })
  assert.equal(slowDecision.tier, 'min', 'slow phone selects min')
})

// ── 5. Dynamic import() failure latches in march.ts & pipelines.ts ───────────
check('5. march.ts and pipelines.ts latch failed dynamic import() loaders to prevent per-frame retry storms', () => {
  const marchSrc = readPage('march.ts')
  assert.match(marchSrc, /st\.voxelizerLoading \|\| st\.voxelizerFailed\) return/,
    'ensureVoxelizer checks voxelizerFailed latch')
  assert.match(marchSrc, /voxelizerFailed = true;\s*console\.error\('WorldVoxelizer lazy init failed'/,
    'ensureVoxelizer latches voxelizerFailed on rejection')
  assert.match(marchSrc, /st\.gtaoFailed = false/, 'gtaoFailed starts false in marcher()')
  assert.match(marchSrc, /st\.gtaoGrowing \|\| st\.gtaoFailed\) return/, 'ensureGtaoSize checks gtaoFailed latch')
  assert.match(marchSrc, /gtaoFailed = true;\s*console\.error\('GTAO init\/resize failed'/,
    'ensureGtaoSize latches gtaoFailed on rejection')

  const lazySrc = readPage('main/lazy-passes.ts')
  for (const pass of ['windField', 'clothBanners', 'ambientAir', 'drivingVfx', 'racingRibbon', 'roosterParticles']) {
    assert.match(lazySrc, new RegExp(`once\\('${pass}', \\{[\\s\\S]{0,200}latch: true`), `lazy-passes.ts latches ${pass} on rejection`)
  }
  for (const latch of ['groundTrailsFailed', 'brickSurfaceFailed']) {
    assert.match(lazySrc, new RegExp(`${latch} = true;`), `lazy-passes.ts sets ${latch} on rejection`)
  }
})

console.log(`ios-webkit-trackc-perf: ${passed} passed`)
