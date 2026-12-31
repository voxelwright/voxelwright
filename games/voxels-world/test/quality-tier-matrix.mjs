// Automated Quality-Tier Matrix & Track C Contract Check (#1600):
//   1. All 12 typed Track C knobs exist on every desktop QUALITY_SPECS[tier] and phone qualitySpecFor(tier, true).
//   2. Re-balanced 4-tier progression removes the min -> med cliff and differentiates high vs ultra monotonically.
//   3. Phone crisp-resolution-first invariants: sparseVis === true on every phone tier, maxCanvasPixels clamped in
//      the ~1.3–1.6M px band (never 2.07M / Infinity), crisp minRenderScale >= 0.90 + RCAS, and never stacking
//      gi + restir + volClouds + froxelFog on phones.
//   4. Live runtime wiring via mock WebGPU marcher() + createGraphicsSettings() + characterLod():
//      - switching min -> med -> high -> ultra -> min flips WGSL Track C overrides, march properties, sparseVis,
//        gtao, charPbrLod, and respects Dynamic Resolution OFF (#1598).
//      - switching phone tiers keeps sparseVis === true and clamps maxCanvasPixels <= 1.6M px.
//   5. Consumer wiring audit: every Track C knob in TRACK_C_KNOB_NAMES that is not retired is read in engine/page/main/, and
//      contactShadows is decoupled from activeFeatures.volumetrics.
//
//   node games/voxels-world/test/quality-tier-matrix.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readSource } from '../../../engine/test/lib/page-source.ts'

const ts = createRequire(new URL('../../../engine/package.json', import.meta.url))('typescript')

Object.defineProperty(globalThis, 'navigator', {
  value: { maxTouchPoints: 0, userAgent: 'Chrome/130' },
  configurable: true,
})
globalThis.screen = { width: 1728, height: 924 }
globalThis.location = { search: '?gtao=0&sun_compute=0&gi=0' }
globalThis.GPUBufferUsage = { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 }
globalThis.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }
globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
globalThis.GPUMapMode = { READ: 1, WRITE: 2 }
globalThis.GPUColorWrite = { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 }

const engineRoot = fileURLToPath(new URL('../../../engine/', import.meta.url))
const readPage = (rel) => readSource(join(engineRoot, rel.startsWith('main') ? '../games/voxels-world/places/sf' : 'page', rel), 'utf8')

const {
  DESKTOP_MED_MAX_CANVAS_PIXELS,
  PHONE_MAX_CANVAS_PIXELS,
  PHONE_MED_MAX_CANVAS_PIXELS,
  QUALITY_SPECS,
  QUALITY_TIERS,
  TRACK_C_KNOB_NAMES,
  environmentEffects, environmentLimits,
  qualityFeaturesOf,
  qualityProfileFor,
  qualitySpecFor,
} = await import('../../../engine/page/perf-mode.ts')
const { BUDGETS, setBudgetTier } = await import('../../../engine/page/bay.ts')
const { activeStepMask } = await import('../../../engine/page/graphics-setup.ts')
const { pacingFeature: pacing } = await import('../../../engine/page/features/pacing.ts')
const { createGraphicsSettings, legacyPresetOf } = await import('../places/sf/main/graphics-settings.ts')
const { marcher } = await import('../../../engine/page/march.ts')
const { CHARACTER_LIGHTING } = await import('../../../engine/page/character-lighting.ts')
const { QUALITY_STEPS } = await import('../../../engine/page/res-governor.ts')

let passed = 0
const check = (name, fn) => { fn(); passed++; console.log(`  ok  ${name}`) }
const checkAsync = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`) }

const rankTrackC = (v) => {
  if (typeof v === 'boolean') return v ? 1 : 0
  const map = { off: 0, basic: 0, low: 1, layered: 1, standard: 1, med: 2, paced: 2, high: 3, full: 3 }
  if (!(v in map)) throw new Error(`unexpected Track C value: ${String(v)}`)
  return map[v]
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

console.log('quality-tier-matrix (#1600):')

// ── 1. All 12 Track C knobs present & validly typed across all tiers and phone/desktop ──
check('1. all 12 TRACK_C_KNOB_NAMES exist with valid typed values on desktop and phone specs', () => {
  const expected = [
    'contactShadows', 'ambientAir', 'groundTrails', 'brickSurface',
    'windField', 'upperWindow', 'roadSurface', 'heroSurface',
    'charPbrLod', 'combatOptics', 'drivingOptics', 'gpuFluids',
  ]
  assert.deepEqual([...TRACK_C_KNOB_NAMES], expected)
  const validValues = {
    contactShadows: new Set([false, true]),
    ambientAir: new Set([false, true]),
    groundTrails: new Set(['off', 'low', 'high']),
    brickSurface: new Set(['off', 'low', 'high']),
    windField: new Set([false, true]),
    upperWindow: new Set([false, true]),
    roadSurface: new Set(['basic', 'layered', 'full']),
    heroSurface: new Set(['basic', 'standard', 'full']),
    charPbrLod: new Set(['low', 'med', 'high']),
    combatOptics: new Set(['off', 'paced', 'full']),
    drivingOptics: new Set(['off', 'paced', 'full']),
    gpuFluids: new Set(['off', 'paced', 'full']),
  }
  for (const phone of [false, true]) {
    for (const tier of QUALITY_TIERS) {
      const spec = qualitySpecFor(tier, phone)
      for (const knob of TRACK_C_KNOB_NAMES) {
        assert.ok(knob in spec, `${phone ? 'phone' : 'desktop'} ${tier} defines ${knob}`)
        assert.ok(validValues[knob].has(spec[knob]), `${phone ? 'phone' : 'desktop'} ${tier}.${knob} has valid value ${String(spec[knob])}`)
      }
    }
  }
})

// ── 2. Rebalanced 4-tier progression: no min -> med cliff, clear high vs ultra differentiation ──
check('2. desktop tier progression removes the min -> med cliff and differentiates high vs ultra', () => {
  const { min, med, high, ultra } = QUALITY_SPECS

  // Min floor
  assert.equal(min.fastShade, true)
  assert.ok(min.maxCanvasPixels <= 480_000)
  assert.equal(min.volumetrics, false)
  assert.equal(min.volClouds, false)
  assert.equal(min.froxelFog, false)
  assert.equal(min.gi, false)
  assert.equal(min.restir, false)
  assert.equal(min.gtao, false)
  assert.equal(min.dynShadows, false)
  assert.equal(min.motionBlur, false)
  assert.equal(min.contactShadows, false)
  assert.equal(min.ambientAir, false)
  assert.equal(min.groundTrails, 'off')
  assert.equal(min.brickSurface, 'off')
  assert.equal(min.windField, false)
  assert.equal(min.upperWindow, false)
  assert.equal(min.roadSurface, 'basic')
  assert.equal(min.heroSurface, 'basic')
  assert.equal(min.charPbrLod, 'low')
  assert.equal(min.combatOptics, 'off')
  assert.equal(min.drivingOptics, 'off')
  assert.equal(min.gpuFluids, 'off')

  // Med 60 fps target (no cliff: capped canvas, sparseVis on, dynShadows 512, high-ROI surfaces, no volumetrics/GI/ReSTIR/V4)
  assert.equal(med.fastShade, false)
  assert.equal(med.maxCanvasPixels, DESKTOP_MED_MAX_CANVAS_PIXELS)
  assert.ok(med.maxCanvasPixels > min.maxCanvasPixels && Number.isFinite(med.maxCanvasPixels))
  assert.equal(med.sparseVis, true, 'desktop med keeps sparseVis on to avoid full-res shade bloat')
  assert.equal(med.splitRefl, true, 'desktop med keeps splitRefl on so march-shade compiles out inline secondary reflection traces')
  assert.equal(med.marchDetail, 1.25, 'desktop med uses 1.25 marchDetail between min (2.25) and high (1.0)')
  assert.equal(med.gtao, true)
  assert.equal(med.dynShadows, true)
  assert.equal(med.dynShadowSize, 512)
  assert.equal(med.upscale, 'tsr')
  assert.equal(med.taaSharp, true)
  assert.equal(med.volumetrics, false)
  assert.equal(med.volClouds, false)
  assert.equal(med.froxelFog, false)
  assert.equal(med.gi, false)
  assert.equal(med.restir, false)
  assert.equal(med.motionBlur, false)
  assert.equal(med.contactShadows, true)
  assert.equal(med.roadSurface, 'layered')
  assert.equal(med.heroSurface, 'standard')
  assert.equal(med.charPbrLod, 'med')
  assert.equal(med.groundTrails, 'low')
  assert.equal(med.upperWindow, true)
  assert.equal(med.combatOptics, 'off')
  assert.equal(med.drivingOptics, 'off')
  assert.equal(med.gpuFluids, 'off')

  // High desktop target
  assert.equal(high.dynShadows, true)
  assert.equal(high.dynShadowSize, 1024)
  assert.equal(high.gtao, true)
  assert.equal(high.froxelFog, true)
  assert.deepEqual(high.froxelDims, [128, 72, 48])
  assert.equal(high.volClouds, false)
  assert.equal(high.gi, true)
  assert.equal(high.restir, true)
  assert.equal(high.sparseVis, true)
  assert.equal(high.splitRefl, true)
  assert.equal(high.motionBlur, false)
  assert.equal(high.envProbeSize, 128)
  assert.equal(high.brickSurface, 'high')
  assert.equal(high.groundTrails, 'high')
  assert.equal(high.windField, true)
  assert.equal(high.ambientAir, true)
  assert.equal(high.roadSurface, 'full')
  assert.equal(high.heroSurface, 'full')
  assert.equal(high.charPbrLod, 'high')
  assert.equal(high.combatOptics, 'paced')
  assert.equal(high.drivingOptics, 'paced')
  assert.equal(high.gpuFluids, 'paced')

  // Ultra high-end desktop target (meaningfully distinct from high)
  assert.equal(ultra.dynShadowSize, 2048)
  assert.ok(ultra.dynShadowSize > high.dynShadowSize)
  assert.deepEqual(ultra.froxelDims, [200, 112, 80])
  const vol = (d) => d[0] * d[1] * d[2]
  assert.ok(vol(ultra.froxelDims) > vol(high.froxelDims), 'ultra froxel volume strictly exceeds high')
  assert.equal(ultra.volClouds, true)
  assert.equal(ultra.envProbeSize, 256)
  assert.ok(ultra.envProbeSize > high.envProbeSize)
  assert.equal(ultra.motionBlur, true)
  assert.equal(ultra.minRenderScale, 0.85)
  assert.ok(ultra.minRenderScale > high.minRenderScale)
  assert.equal(ultra.combatOptics, 'full')
  assert.equal(ultra.drivingOptics, 'full')
  assert.equal(ultra.gpuFluids, 'full')

  // Monotonic progression across all 12 Track C knobs and core budget dimensions
  const ordered = [min, med, high, ultra]
  for (const knob of TRACK_C_KNOB_NAMES) {
    for (let i = 1; i < ordered.length; i++) {
      assert.ok(
        rankTrackC(ordered[i][knob]) >= rankTrackC(ordered[i - 1][knob]),
        `monotonic desktop ${knob}: ${QUALITY_TIERS[i]} >= ${QUALITY_TIERS[i - 1]}`,
      )
    }
  }
  for (let i = 1; i < ordered.length; i++) {
    assert.ok(ordered[i].maxCanvasPixels >= ordered[i - 1].maxCanvasPixels, 'maxCanvasPixels monotonic')
    assert.ok(ordered[i].dynShadowSize >= ordered[i - 1].dynShadowSize, 'dynShadowSize monotonic')
    assert.ok(ordered[i].envProbeSize >= ordered[i - 1].envProbeSize, 'envProbeSize monotonic')
    assert.ok(ordered[i].minRenderScale >= ordered[i - 1].minRenderScale, 'minRenderScale monotonic')
    assert.ok(ordered[i].marchDetail <= ordered[i - 1].marchDetail, 'marchDetail non-increasing')
    assert.ok(ordered[i].farDetail <= ordered[i - 1].farDetail, 'farDetail non-increasing')
  }
})

// ── 3. Mandatory phone Crisp-Resolution-First & sparseVis invariants ──
check('3. phone specs keep sparseVis=true, clamp pixels ~1.3-1.6M px, enforce crisp floors, and never stack GI/ReSTIR/volumetrics', () => {
  assert.equal(BUDGETS.phone.sparseVis, true, 'BUDGETS.phone keeps sparseVis enabled')
  assert.equal(BUDGETS.phone.taaSharp, true, 'BUDGETS.phone enables RCAS sharpness')
  assert.ok(PHONE_MED_MAX_CANVAS_PIXELS >= 1_300_000 && PHONE_MED_MAX_CANVAS_PIXELS <= 1_600_000,
    `PHONE_MED_MAX_CANVAS_PIXELS in 1.3-1.6M band (got ${PHONE_MED_MAX_CANVAS_PIXELS})`)
  assert.ok(PHONE_MAX_CANVAS_PIXELS >= 1_300_000 && PHONE_MAX_CANVAS_PIXELS <= 1_600_000,
    `PHONE_MAX_CANVAS_PIXELS in 1.3-1.6M band (got ${PHONE_MAX_CANVAS_PIXELS})`)

  for (const tier of QUALITY_TIERS) {
    const spec = qualitySpecFor(tier, true)
    assert.equal(spec.sparseVis, true, `phone ${tier} MUST keep sparseVis: true`)
    assert.ok(Number.isFinite(spec.maxCanvasPixels) && spec.maxCanvasPixels <= PHONE_MAX_CANVAS_PIXELS,
      `phone ${tier} maxCanvasPixels <= ${PHONE_MAX_CANVAS_PIXELS} (got ${spec.maxCanvasPixels})`)
    assert.ok(spec.maxCanvasPixels < 2_073_600, `phone ${tier} never reaches 1080p 2.07M px`)
    assert.ok(spec.minRenderScale >= 0.9, `phone ${tier} minRenderScale >= 0.90 (got ${spec.minRenderScale})`)
    assert.equal(spec.gi, false, `phone ${tier} disables voxel GI`)
    assert.equal(spec.restir, false, `phone ${tier} disables ReSTIR`)
    assert.equal(spec.volClouds, false, `phone ${tier} disables volClouds`)
    assert.equal(spec.froxelFog, false, `phone ${tier} disables froxelFog`)
    assert.equal(spec.splitRefl, false, `phone ${tier} disables splitRefl`)
    assert.equal(spec.motionBlur, false, `phone ${tier} disables motionBlur`)
    assert.equal(spec.taaMeta, false, `phone ${tier} disables taaMeta`)
    assert.ok(spec.envProbeSize <= 64, `phone ${tier} envProbeSize <= 64`)
    assert.ok(spec.sunSide <= 512, `phone ${tier} sunSide <= 512`)
    assert.equal(spec.combatOptics, 'off', `phone ${tier} disables combatOptics`)
    assert.equal(spec.drivingOptics, 'off', `phone ${tier} disables drivingOptics`)
    assert.equal(spec.gpuFluids, 'off', `phone ${tier} disables gpuFluids`)
    if (tier !== 'min') {
      assert.equal(spec.taaSharp, true, `phone ${tier} enables RCAS sharpness`)
      assert.equal(spec.gtao, true, `phone ${tier} keeps GTAO enabled`)
      assert.ok(spec.maxCanvasPixels >= 1_300_000, `phone ${tier} stays crisp >= 1.3M px (got ${spec.maxCanvasPixels})`)
    }
    if (tier === 'high' || tier === 'ultra') {
      assert.equal(spec.dynShadows, true, `phone ${tier} allows 512 dynShadows`)
      assert.equal(spec.dynShadowSize, 512, `phone ${tier} caps dynShadowSize to 512`)
    } else {
      assert.equal(spec.dynShadows, false, `phone ${tier} disables dynShadows`)
    }
    // Governor activeStepMask skips disabled GI/ReSTIR/froxelFog steps immediately on phones.
    const mask = activeStepMask(qualityFeaturesOf(tier), tier, true)
    for (const disabledStep of ['fogHalfRate', 'giHalfRate', 'restirHalfRate', 'giHalfRes', 'restirHalfRes']) {
      assert.equal((mask & (1 << QUALITY_STEPS.indexOf(disabledStep))) !== 0, false,
        `phone ${tier} activeStepMask skips ${disabledStep}`)
    }
  }
})

check('environment dispatch matrix across tiers, phone caps, forced effects and custom fast shading (#1664)', () => {
  const keys = ['wind', 'trails', 'bricksurf', 'banners', 'ambient_air', 'grass']
  let rows = 0
  for (const phone of [false, true]) for (const preset of ['min', 'low', 'med', 'high', 'ultra']) {
    const tier = legacyPresetOf(preset)
    assert.equal(tier, preset === 'low' ? 'min' : preset)
    const spec = qualitySpecFor(tier, phone)
    const rich = tier === 'high' || tier === 'ultra'
    for (const fast of [false, true]) for (let i = 0; i < 3 ** keys.length; i++) {
      // Ternary digits enumerate absent, explicitly off and explicitly on, independently.
      const q = new URLSearchParams()
      const flags = keys.map((key, k) => {
        const digit = Math.floor(i / 3 ** k) % 3
        if (digit) q.set(key, String(digit - 1))
        return digit === 0 ? null : digit === 2
      })
      const [wind, trails, bricks, cloth, air, grass] = flags
      const on = (forced, normal) => !fast && (forced ?? (!phone && normal))
      const field = on(wind, rich)
      assert.deepEqual(environmentEffects(spec, fast, q, phone, environmentLimits(q, phone, true, false)), {
        windField: field,
        foliageWarp: field && !phone,
        groundTrails: on(trails, tier !== 'min') ? phone || tier === 'med' ? 'low' : 'high' : 'off',
        brickSurface: on(bricks, rich) ? phone ? 'low' : 'high' : 'off',
        clothBanners: !fast && !phone && wind !== false && (cloth ?? field),
        ambientAir: on(air, rich),
        grass: !fast && !phone && grass !== false,
        roadSurface: phone || fast || tier === 'min' ? 'basic' : rich ? 'full' : 'layered',
      }, JSON.stringify({ phone, preset, fast, query: String(q) }))
      rows++
    }
  }
  assert.equal(rows, 14580)
  const all = new URLSearchParams(keys.map((key) => [key, '1']))
  assert.deepEqual(environmentLimits(all, false, false, true), {
    groundTrailsWanted: false, brickSurfaceWanted: false, windFieldWanted: false, clothBannersWanted: false, ambientAirWanted: false,
  })
})

// ── 4. Live runtime tier switching via mock WebGPU marcher() + createGraphicsSettings() + characterLod() ──
await checkAsync('4a. marcher() compiles exact Track C WGSL override constants for med and switches live to high/min', async () => {
  const shadeConstants = []
  const visConstants = []
  const dev = {
    features: new Set(['shader-f16']),
    limits: { maxStorageBufferBindingSize: 1 << 28, maxBufferSize: 1 << 28 },
    createShaderModule: ({ label }) => ({ label, async getCompilationInfo() { return { messages: [] } } }),
    createBuffer: (d) => ({ ...makeMockBuf(d?.size ?? 64), label: d?.label ?? '' }),
    createTexture: () => makeMockTex(),
    createSampler: () => ({}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createBindGroup: () => ({}),
    createComputePipeline(d) {
      if (d?.compute?.constants && 'USE_FOLIAGE_WARP' in d.compute.constants) visConstants.push(d.compute.constants)
      return { label: d?.label ?? 'compute', getBindGroupLayout: () => ({}) }
    },
    async createComputePipelineAsync(d) {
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

  const med = QUALITY_SPECS.med
  const m = await marcher(dev, 'rg11b10ufloat', fakeWorld, false, true, [800, 600], {
    phone: false,
    fastShade: med.fastShade,
    deferNonCritical: true,
    brickSurface: med.brickSurface !== 'off',
    groundTrails: med.groundTrails !== 'off',
    foliageShade: med.windField,
    foliageWarp: med.windField,
    upperWindow: med.upperWindow,
    layeredAsphalt: med.roadSurface !== 'basic',
    detailedRain: med.roadSurface === 'full',
  })

  // Boot on desktop med: brickSurface=0, groundTrails=1, foliageShade=0, layeredAsphalt=1, upperWindow=1.
  assert.ok(shadeConstants.length > 0)
  const medBoot = shadeConstants.at(-1)
  assert.equal(medBoot.USE_BRICK_SURFACE, 0, 'med boots with USE_BRICK_SURFACE=0')
  assert.equal(medBoot.USE_GROUND_TRAILS, 1, 'med boots with USE_GROUND_TRAILS=1')
  assert.equal(medBoot.USE_FOLIAGE_SHADE, 0, 'med boots with USE_FOLIAGE_SHADE=0')
  assert.equal(medBoot.USE_LAYERED_ASPHALT, 1, 'med boots with USE_LAYERED_ASPHALT=1')
  assert.equal(medBoot.USE_UPPER_WINDOW, 1, 'med boots with USE_UPPER_WINDOW=1')
  assert.ok(visConstants.length > 0 && visConstants.every((c) => c.USE_FOLIAGE_WARP === 0), 'med boots with USE_FOLIAGE_WARP=0')

  // Live switch to high: flip brickSurface=true, foliageShade=true, foliageWarp=true and draw.
  shadeConstants.length = 0
  m.brickSurface = true
  m.foliageShade = true
  m.foliageWarp = true
  m.draw(
    makeMockEncoder(),
    { color: { __view: true }, depth: { __view: true }, size: [640, 360], allocSize: [640, 360], format: 'rg11b10ufloat' },
    { eye: [10, 20, 10], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.5 },
    0,
    1.0,
  )
  await new Promise((r) => setTimeout(r, 15))
  assert.ok(shadeConstants.some((c) => c.USE_BRICK_SURFACE === 1 && c.USE_FOLIAGE_SHADE === 1 && c.USE_UPPER_WINDOW === 1),
    'live switch med -> high compiles new shade variant with USE_BRICK_SURFACE=1 & USE_FOLIAGE_SHADE=1')

  // Toggling detailedRain via roadWeather() without changing layeredAsphalt MUST NOT compile duplicate shade variants.
  shadeConstants.length = 0
  m.roadWeather(0.6, true)
  m.draw(
    makeMockEncoder(),
    { color: { __view: true }, depth: { __view: true }, size: [640, 360], allocSize: [640, 360], format: 'rg11b10ufloat' },
    { eye: [10, 20, 10], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.5 },
    0,
    1.0,
  )
  m.roadWeather(0.6, false)
  m.draw(
    makeMockEncoder(),
    { color: { __view: true }, depth: { __view: true }, size: [640, 360], allocSize: [640, 360], format: 'rg11b10ufloat' },
    { eye: [10, 20, 10], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.5 },
    0,
    1.0,
  )
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(shadeConstants.length, 0, 'flipping detailedRain without changing layeredAsphalt compiles 0 duplicate shade pipelines')

  // Live switch to min: disable upperWindow + layeredAsphalt + groundTrails + brickSurface + foliageShade.
  shadeConstants.length = 0
  m.brickSurface = false
  m.groundTrails = false
  m.foliageShade = false
  m.foliageWarp = false
  m.upperWindow = false
  m.layeredAsphalt = false
  m.fastShade = true
  m.draw(
    makeMockEncoder(),
    { color: { __view: true }, depth: { __view: true }, size: [640, 360], allocSize: [640, 360], format: 'rg11b10ufloat' },
    { eye: [10, 20, 10], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.5 },
    0,
    1.0,
  )
  await new Promise((r) => setTimeout(r, 15))
  assert.ok(shadeConstants.some((c) => c.USE_BRICK_SURFACE === 0 && c.USE_GROUND_TRAILS === 0 && c.USE_UPPER_WINDOW === 0 && c.USE_LAYERED_ASPHALT === 0),
    'live switch high -> min compiles shade variant with all Track C overrides = 0')
  m.destroy()
})

await checkAsync('4b. createGraphicsSettings() toggles Track C march/character knobs live on desktop & keeps sparseVis=true + pixel clamp + Dynamic Resolution OFF on phone', async () => {
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const prevRaf = globalThis.requestAnimationFrame
  const prevInnerW = globalThis.innerWidth
  const prevInnerH = globalThis.innerHeight
  const prevDpr = globalThis.devicePixelRatio
  globalThis.document = { hidden: false }
  globalThis.window = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout }
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0)

  const runHarness = async ({ phone, budgetTier, cssW, cssH, dpr, query = new URLSearchParams() }) => {
    globalThis.innerWidth = cssW
    globalThis.innerHeight = cssH
    globalThis.devicePixelRatio = dpr
    setBudgetTier(budgetTier)
    pacing.destroy()
    pacing.init({ tier: budgetTier, blur: () => {}, storage: null, display: {} })
    let t = 0
    for (let i = 0; i < 60; i++) pacing.due((t += 1000 / 60))

    const bootSpec = qualitySpecFor('med', phone)
    const march = {
      detail: bootSpec.marchDetail,
      applyQualityFlags(flags) { Object.assign(this, flags) },
      taaMeta: bootSpec.taaMeta,
      fastShade: bootSpec.fastShade,
      autotile: !bootSpec.fastShade,
      gtao: bootSpec.gtao,
      sparseVis: bootSpec.sparseVis,
      splitRefl: bootSpec.splitRefl,
      brickSurface: bootSpec.brickSurface !== 'off',
      groundTrails: bootSpec.groundTrails !== 'off',
      foliageShade: bootSpec.windField,
      foliageWarp: bootSpec.windField,
      upperWindow: bootSpec.upperWindow,
      layeredAsphalt: bootSpec.roadSurface !== 'basic',
      envProbeStats: { size: bootSpec.envProbeSize },
      whenWarm: () => Promise.resolve(),
      async setEnvProbeSize(size) { this.envProbeStats.size = size },
    }
    const storeMap = new Map()
    const storage = {
      getItem: (k) => storeMap.get(k) ?? null,
      setItem: (k, v) => { storeMap.set(k, String(v)) },
      removeItem: (k) => { storeMap.delete(k) },
    }
    const device = { lost: new Promise(() => {}), queue: { onSubmittedWorkDone: async () => {} } }
    let flags = 0, dynShadowsOn = bootSpec.dynShadows, volCloudsOn = bootSpec.volClouds, froxelFogOn = bootSpec.froxelFog
    const charLods = []
    const tierEvents = []
    const ctrl = createGraphicsSettings({
      query,
      canvas: { width: cssW * dpr, height: cssH * dpr },
      laid: { w: cssW, h: cssH },
      gpu: { device, canTime: !phone },
      device,
      march,
      over: { notice: () => () => {} },
      pacing,
      off: new Set(),
      phone,
      budgetTier,
      hasCompute: true,
      stageWorkbench: false,
      podiumHost: false,
      eagerAll: false,
      adapterHints: { vendor: 'apple', architecture: '', description: '', canF16: true, hasCompute: true, isAppleMobileWebKit: phone },
      bootAuto: { memoryTier: phone ? 'constrained' : 'standard', fingerprint: 'tier-matrix-test', rates: { marchMpMs: 0.7, bwMpMs: 0.4, source: 'probe' }, probed: true },
      bootDisplay: { cssWidth: cssW, cssHeight: cssH, dpr, refreshHz: 60 },
      bootTier: 'med',
      bootFeatures: qualityFeaturesOf('med'),
      initialAutoTier: 'med',
      hasExplicitTier: false,
      hasSavedTier: true,
      savedResPrefs: { v: 4, setup: 'med', autoDetect: false },
      savedLegacyGfx: null,
      savedUpPrefs: null,
      initialActiveMaxCanvasPixels: bootSpec.maxCanvasPixels,
      initialUpscaleMode: 'tsr',
      initialTaaEnabled: true,
      initialTaaSharpness: 0.34,
      initialUserSetUpscale: false,
      initialUserSetSharpness: false,
      initialUserSetMotionBlur: false,
      storage,
      getTelemetry: () => ({ event: () => {} }),
      getSettingsOpen: () => false,
      getNearPainted: () => true,
      getFirstDrawn: () => true,
      isLost: () => false,
      setPaused: () => {},
      getWorkCpuMs: () => 4,
      getFlags: () => flags,
      setFlags: (f) => { flags = f },
      getGiOverride: () => null,
      getRestirOverride: () => query.has('restir') ? query.get('restir') === '1' : null,
      getTaaPass: () => null,
      getTaaFailed: () => false,
      ensureTaa: () => {},
      resetTaa: () => {},
      getDynShadowsEnabled: () => dynShadowsOn,
      setDynShadowsEnabled: (v) => { dynShadowsOn = v },
      getDynShadows: () => null,
      getDynShadowsSize: () => 0,
      ensureDynShadows: () => {},
      getVolCloudsEnabled: () => volCloudsOn,
      setVolCloudsEnabled: (v) => { volCloudsOn = v },
      getVolClouds: () => null,
      ensureVolClouds: () => {},
      getFroxelFogEnabled: () => froxelFogOn,
      setFroxelFogEnabled: (v) => { froxelFogOn = v },
      getFroxelFog: () => null,
      ensureFroxelFog: () => {},
      getGiPass: () => null,
      ensureGiPass: () => {},
      getRestirPass: () => null,
      ensureRestirPass: () => {},
      getOpeningPasses: () => [],
      getTaaMs: () => 0,
      getLastFroxelFogActive: () => false,
      getFroxelFogMs: () => 0,
      getLastDynShadowActive: () => false,
      getDynShadowsMs: () => 0,
      getLastVolCloudsActive: () => false,
      getVolCloudsMs: () => 0,
      onCharPbrLod: (lod) => charLods.push(lod),
      onTierChanged: (tier, spec) => tierEvents.push({ tier, spec }),
    })

    const waitApply = async () => {
      const t0 = performance.now()
      while (ctrl.settingsApplying && performance.now() - t0 < 2000) {
        await new Promise((r) => setTimeout(r, 15))
      }
      assert.equal(ctrl.settingsApplying, false)
    }

    return { ctrl, march, charLods, tierEvents, waitApply, getDynShadowsOn: () => dynShadowsOn, getVolCloudsOn: () => volCloudsOn, getFroxelFogOn: () => froxelFogOn }
  }

  try {
    // Desktop: cycle min -> med -> high -> ultra -> min and verify every wired Track C knob tracks QUALITY_SPECS.
    const desk = await runHarness({ phone: false, budgetTier: 'desktop', cssW: 1920, cssH: 1080, dpr: 1 })
    // Turn Dynamic Resolution OFF before tier switching to confirm #1598 contract holds across switches.
    desk.ctrl.graphics.resolution.set({ auto: false })
    assert.equal(desk.ctrl.graphics.resolution.get().auto, false)
    assert.equal(pacing.governor.role, 'off')
    for (const tier of ['min', 'med', 'high', 'ultra', 'min']) {
      desk.ctrl.graphics.set(tier)
      await desk.waitApply()
      const spec = qualitySpecFor(tier, false)
      assert.equal(desk.ctrl.activeSpec.roadSurface, spec.roadSurface, `desktop ${tier} activeSpec matches`)
      assert.equal(desk.march.qualityTier, tier, 'the marcher receives the desktop tier')
      assert.equal(desk.march.fastShade, spec.fastShade, `desktop ${tier} fastShade`)
      assert.equal(desk.march.gtao, spec.gtao, `desktop ${tier} gtao`)
      assert.equal(desk.march.sparseVis, spec.sparseVis, `desktop ${tier} sparseVis`)
      assert.equal(desk.march.splitRefl, spec.splitRefl, `desktop ${tier} splitRefl`)
      assert.equal(desk.march.brickSurface, spec.brickSurface !== 'off', `desktop ${tier} brickSurface`)
      assert.equal(desk.march.groundTrails, spec.groundTrails !== 'off', `desktop ${tier} groundTrails`)
      assert.equal(desk.march.foliageShade, spec.windField, `desktop ${tier} foliageShade`)
      assert.equal(desk.march.foliageWarp, spec.windField, `desktop ${tier} foliageWarp`)
      assert.equal(desk.march.upperWindow, spec.upperWindow, `desktop ${tier} upperWindow`)
      assert.equal(desk.march.layeredAsphalt, spec.roadSurface !== 'basic', `desktop ${tier} layeredAsphalt`)
      assert.equal(desk.getDynShadowsOn(), spec.dynShadows, `desktop ${tier} dynShadows`)
      assert.equal(desk.getVolCloudsOn(), spec.volClouds, `desktop ${tier} volClouds`)
      assert.equal(desk.getFroxelFogOn(), spec.froxelFog, `desktop ${tier} froxelFog`)
      assert.equal(desk.charLods.at(-1), spec.charPbrLod, `desktop ${tier} charPbrLod`)
      assert.equal(desk.ctrl.graphics.resolution.get().auto, false, `desktop ${tier} strictly honors Dynamic Resolution OFF`)
      assert.equal(pacing.governor.role, 'off', `desktop ${tier} keeps governor role off when Dynamic Resolution OFF`)
    }

    // High waits for paint. Returning immediately to the already-applied Min
    // needs no new GPU work, but must still supersede the queued High request.
    desk.ctrl.graphics.set('high')
    assert.equal(desk.ctrl.pendingSettingsApply, true)
    desk.ctrl.graphics.set('min')
    await desk.waitApply()
    assert.equal(desk.march.qualityTier, 'min', 'queued High cannot overwrite a newer Min selection')
    assert.equal(desk.march.fastShade, true)

    // Custom mode from med base: toggling Volumetrics ON enables both volClouds and froxelFog on desktop.
    desk.ctrl.graphics.set('med')
    await desk.waitApply()
    assert.equal(desk.getVolCloudsOn(), false)
    assert.equal(desk.getFroxelFogOn(), false)
    desk.ctrl.graphics.resolution.set({ features: { volumetrics: true } })
    await desk.waitApply()
    assert.equal(desk.getVolCloudsOn(), true, 'Custom from med with volumetrics=true enables volClouds')
    assert.equal(desk.getFroxelFogOn(), true, 'Custom from med with volumetrics=true enables froxelFog')

    // Custom mode from min base: disabling fastShade restores crisp march.detail === 1 (not min 2.25).
    desk.ctrl.graphics.set('min')
    await desk.waitApply()
    assert.equal(desk.march.detail, QUALITY_SPECS.min.marchDetail)
    desk.ctrl.graphics.resolution.set({ features: { fastShade: false } })
    await desk.waitApply()
    assert.equal(desk.march.qualityTier, 'min', 'a custom toggle keeps the selected base tier')
    assert.equal(desk.march.detail, 1, 'Custom from min with fastShade=false restores crisp march.detail === 1')

    // Phone: cycle min -> med -> high -> ultra -> med and verify sparseVis ALWAYS true and pixel caps <= 1.6M.
    const mob = await runHarness({ phone: true, budgetTier: 'phone', cssW: 440, cssH: 956, dpr: 3 })
    for (const tier of ['min', 'med', 'high', 'ultra', 'med']) {
      mob.ctrl.graphics.set(tier)
      await mob.waitApply()
      const spec = qualitySpecFor(tier, true)
      assert.equal(mob.march.qualityTier, tier, 'the marcher receives the phone tier')
      assert.equal(mob.march.sparseVis, true, `phone ${tier} keeps march.sparseVis === true`)
      assert.equal(mob.march.splitRefl, false, `phone ${tier} keeps march.splitRefl === false`)
      assert.equal(mob.getVolCloudsOn(), false, `phone ${tier} never enables volClouds`)
      assert.equal(mob.getFroxelFogOn(), false, `phone ${tier} never enables froxelFog`)
      assert.ok(mob.ctrl.activeMaxCanvasPixels <= PHONE_MAX_CANVAS_PIXELS,
        `phone ${tier} activeMaxCanvasPixels <= ${PHONE_MAX_CANVAS_PIXELS} (got ${mob.ctrl.activeMaxCanvasPixels})`)
      assert.equal(mob.ctrl.activeMaxCanvasPixels, spec.maxCanvasPixels, `phone ${tier} exact canvas pixel cap`)
    }
    const query = new URLSearchParams('quality=high&wind=1&bricksurf=1&trails=1&ambient_air=1&banners=1&grass=1&restir=1')
    const forced = await runHarness({ phone: true, budgetTier: 'phone', cssW: 440, cssH: 956, dpr: 3, query })
    await forced.waitApply()
    assert.equal(forced.ctrl.activeTier, 'high', 'URL wins over saved med')
    for (const tier of ['low', 'med', 'high', 'ultra']) {
      forced.ctrl.graphics.set(tier)
      await forced.waitApply()
      const enabled = tier !== 'low'
      assert.equal(forced.ctrl.activeTier, legacyPresetOf(tier))
      assert.equal(forced.march.groundTrails, enabled)
      assert.equal(forced.march.brickSurface, enabled)
      assert.equal(forced.march.foliageShade, enabled)
      assert.equal(forced.march.foliageWarp, false)
      assert.equal(forced.ctrl.activeSpec.roadSurface, 'basic')
      assert.equal(forced.ctrl.shedding('restirOff'), !enabled, 'explicit ReSTIR still respects fast shade')
      if (enabled) assert.ok(pacing.governor.range.stepMask & (1 << QUALITY_STEPS.indexOf('restirOff')))
    }
    forced.ctrl.engineGraphics.features = { fastShade: true }
    await forced.waitApply()
    assert.equal(forced.ctrl.engineGraphics.effects.ambientAir, false)
    assert.equal(forced.march.groundTrails, false)
    assert.equal(forced.ctrl.shedding('restirOff'), true)

    const pinned = await runHarness({ phone: false, budgetTier: 'desktop', cssW: 960, cssH: 540, dpr: 1,
      query: new URLSearchParams('quality=high&fast_shade=1&wind=1&trails=1&restir=1') })
    pinned.ctrl.engineGraphics.features = { fastShade: false }
    await pinned.waitApply()
    assert.equal(pinned.march.fastShade, true)
    assert.equal(pinned.ctrl.activeFeatures.fastShade, true)
    assert.equal(pinned.ctrl.activeSpec.roadSurface, 'basic')
    assert.equal(pinned.ctrl.shedding('restirOff'), true)

    const unpinned = await runHarness({ phone: true, budgetTier: 'phone', cssW: 440, cssH: 956, dpr: 3,
      query: new URLSearchParams('quality=min&fast_shade=0&trails=1&restir=1') })
    unpinned.ctrl.engineGraphics.features = { fastShade: true }
    await unpinned.waitApply()
    assert.equal(unpinned.march.fastShade, false)
    assert.equal(unpinned.ctrl.engineGraphics.effects.groundTrails, 'low')
    assert.equal(unpinned.ctrl.shedding('restirOff'), false)
    const shed = Object.getOwnPropertyDescriptor(pacing.governor, 'shed')
    try {
      Object.defineProperty(pacing.governor, 'shed', { value: QUALITY_STEPS.indexOf('restirOff') + 1 })
      assert.equal(unpinned.ctrl.shedding('restirOff'), true, 'governor still wins over explicit opt-in')
    } finally {
      Object.defineProperty(pacing.governor, 'shed', shed)
    }
  } finally {
    setBudgetTier('desktop')
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame; else globalThis.requestAnimationFrame = prevRaf
    if (prevInnerW === undefined) delete globalThis.innerWidth; else globalThis.innerWidth = prevInnerW
    if (prevInnerH === undefined) delete globalThis.innerHeight; else globalThis.innerHeight = prevInnerH
    if (prevDpr === undefined) delete globalThis.devicePixelRatio; else globalThis.devicePixelRatio = prevDpr
  }
})

check('4c. CHARACTER_LIGHTING and characters.ts implement smooth 3-level charPbrLod (high=0.0, med=0.5, low=1.0)', () => {
  assert.match(CHARACTER_LIGHTING, /fn characterLod\(dist: f32, lodLevel: f32\) -> vec2f/,
    'characterLod WGSL accepts continuous lodLevel f32')
  assert.match(CHARACTER_LIGHTING, /mix\(250\.0, 120\.0, clamp\(lodLevel, 0\.0, 1\.0\)\)/,
    'characterLod interpolates detail cutoff between high (25 m) and low (12 m)')
  const charsSrc = readPage('../../kits/characters/characters.ts')
  assert.match(readPage('character-renderer.ts'), /setPbrLod\(lod: 'low' \| 'med' \| 'high'\)/,
    'CharacterRenderer exposes setPbrLod(low | med | high)')
  assert.match(charsSrc, /pbrLodNow === 'low' \? 1 : pbrLodNow === 'med' \? 0\.5 : 0/,
    'setPbrLod maps low -> 1, med -> 0.5, high -> 0')
})

// ── 5. Consumer wiring audit: no unwired Track C knob & contactShadows decoupled from volumetrics ──
// `heroSurface` chose the surface mask of the hero-mesh cars, which #2239 (PR #2255) took out with their renderer. The
// spec still carries the knob; nothing reads it.
const RETIRED_TRACK_C_KNOBS = new Set(['heroSurface'])
check('5. every active Track C knob is wired in engine/page/main/ and contactShadows/sparseVis are decoupled from legacy gates', () => {
  // The names read off something (`spec.upperWindow`), as TypeScript parses them: not in a comment or a string, and whole
  // (`.upperWindows` is the window renderer, not the knob).
  const accessed = new Set()
  const walk = (node) => {
    if (ts.isPropertyAccessExpression(node)) accessed.add(node.name.text)
    ts.forEachChild(node, walk)
  }
  for (const file of [
    'main.ts',
    'main/boot.ts',
    'main/pipelines.ts',
    'main/pipeline-warmup.ts',
    'main/pipeline-prewarm.ts',
    'main/graphics-settings.ts',
    'main/frame-scene.ts',
    'main/frame-overlays.ts',
    'main/frame-post-fx.ts',
    'main/frame-froxel.ts',
    'main/frame-loop.ts',
    'main/frame-optics.ts',
    'main/frame-scratch.ts',
    'main/frame-gpu-times.ts',
    'main/tier2.ts',
  ]) walk(ts.createSourceFile(file, readPage(file), ts.ScriptTarget.Latest, false))

  assert.deepEqual([...RETIRED_TRACK_C_KNOBS], ['heroSurface'], 'heroSurface is the only retired Track C knob')
  for (const knob of RETIRED_TRACK_C_KNOBS) assert.ok(TRACK_C_KNOB_NAMES.includes(knob), `retired knob ${knob} is still in TRACK_C_KNOB_NAMES`)
  const activeKnobs = TRACK_C_KNOB_NAMES.filter((knob) => !RETIRED_TRACK_C_KNOBS.has(knob))
  assert.equal(activeKnobs.length, 11, '11 Track C knobs are active')
  for (const knob of activeKnobs) {
    assert.ok(accessed.has(knob), `Track C knob .${knob} is actively consumed in engine/page/main/`)
  }

  const bootSrc = readPage('main/boot.ts')
  // One owner (#1664): boot allocates what `qualityProfileFor` says and re-derives none of it.
  assert.match(bootSrc, /const bootProfile\s*=\s*qualityProfileFor\(bootTier, bootFeatures,/, 'boot.ts resolves the boot profile once')
  for (const [alloc, field] of [['giAlloc', 'gi'], ['restirAlloc', 'restir'], ['gtaoAlloc', 'gtao'], ['sparseVisAlloc', 'sparseVis'], ['splitReflAlloc', 'splitRefl'],
    ['bootFastShade', 'fastShade'], ['bootAutotile', 'autotile'], ['dynShadowsAsked', 'dynShadows'], ['volCloudsAsked', 'volClouds'], ['froxelFogAsked', 'froxelFog']]) {
    assert.match(bootSrc, new RegExp(`const ${alloc}\\s*=\\s*bootProfile\\.${field}\\b`), `boot.ts takes ${alloc} from bootProfile.${field}`)
  }
  assert.doesNotMatch(bootSrc, /const (bootGi|bootRestir|gtaoFromFeatures|bootVolForced)\b/, 'boot.ts keeps no second copy of the GI, ReSTIR, GTAO or volumetric defaults')
  for (const f of ['main/pipeline-warmup.ts', 'main/pipeline-prewarm.ts', 'main/lazy-passes.ts', 'main/frame-scene.ts']) {
    const src = readPage(f)
    assert.doesNotMatch(src, /\(phone\s*\?\s*[\w.]*spec[\w.]*\.restir\b|\(!phone \|\| [\w.]*[sS]pec\w*\.(restir|gi)\)|features\.gi === spec\.gi|activeFeatures\.gi === activeSpec\.gi/i,
      `${f} does not re-derive the phone or tier GI/ReSTIR default; it reads the live QualityProfile`)
  }

  // GI's runtime override is applied by its consumers (`giOverride ?? profile.gi`), never baked into the live profile: a
  // profile built while GI was forced off would keep ReSTIR off after GI is turned back on (#1664).
  const settingsSrc = readPage('main/graphics-settings.ts')
  const profileForSrc = settingsSrc.slice(settingsSrc.indexOf('const profileFor ='), settingsSrc.indexOf('const probeSizeAsked'))
  assert.match(profileForSrc, /restirOverride: getRestirOverride\(\)/, 'the live profile carries the ReSTIR override')
  assert.doesNotMatch(profileForSrc, /giOverride/, 'the live profile does not bake in the GI override')
  assert.equal(qualityProfileFor('ultra', undefined, { giOverride: false }).restir, false, 'a profile built with GI forced off has no ReSTIR')
  assert.equal(qualityProfileFor('ultra').restir, true, 'the same tier without the override keeps ReSTIR')

  const sceneSrc = readPage('main/frame-scene.ts')
  assert.match(sceneSrc, /const contactShadowsActive\s*=[^\n]*activeSpec\.contactShadows/,
    'frame-scene.ts gates contactShadowsActive on activeSpec.contactShadows')
  assert.doesNotMatch(sceneSrc, /const contactShadowsActive\s*=[^\n]*activeFeatures\.volumetrics/,
    'frame-scene.ts no longer kills contactShadows when volumetrics is false (e.g. desktop med)')
  assert.match(sceneSrc, /const windForced = query\?\.get\('wind'\) === '1'/, 'frame-scene.ts honors ?wind=1 override')
  assert.match(sceneSrc, /const trailsForced = query\?\.get\('trails'\) === '1'/, 'frame-scene.ts honors ?trails=1 override')
  assert.match(sceneSrc, /const brickSurfForced = query\?\.get\('bricksurf'\) === '1'/, 'frame-scene.ts honors ?bricksurf=1 override')

  const avatarSrc = readPage('../../kits/characters/avatar-ctrl.ts')
  assert.match(avatarSrc, /const initialLod = deps\.getCharPbrLod\?\.\(\)\s*\n\s*if \(initialLod\) r\.setPbrLod\(initialLod\)/,
    'avatar-ctrl.ts applies active charPbrLod when CharacterRenderer is lazily created or recreated after device loss')
  const tier2Src = readPage('main/tier2.ts')
  assert.match(tier2Src, /getCharPbrLod:\s*\(\)\s*=>\s*\(graphics\.activeFeatures\.fastShade \? 'low' : graphics\.activeSpec\.charPbrLod\)/,
    'tier2.ts wires getCharPbrLod into createAvatarController')

  const pipeSrc = readPage('main/pipelines.ts')
  assert.doesNotMatch(pipeSrc, /heroSurfaceMaskOn/, 'pipelines.ts does not bring back the retired hero-mesh surface mask (#2239)')
})

// ── 6. Car reflection quality tiers across desktop/phone presets, mirrors gate, and URL override ──
check('6. carReflections progresses monotonically across desktop/phone tiers and honors mirrors/custom/query overrides', () => {
  const rankCarRefl = (v) => ({ off: 0, low: 1, med: 2, high: 3, ultra: 4 })[v]
  // Desktop presets: low -> med -> high -> ultra
  assert.equal(qualitySpecFor('min', false).carReflections, 'low')
  assert.equal(qualitySpecFor('med', false).carReflections, 'med')
  assert.equal(qualitySpecFor('high', false).carReflections, 'high')
  assert.equal(qualitySpecFor('ultra', false).carReflections, 'ultra')
  // Phone presets: off -> low -> med -> high
  assert.equal(qualitySpecFor('min', true).carReflections, 'off')
  assert.equal(qualitySpecFor('med', true).carReflections, 'low')
  assert.equal(qualitySpecFor('high', true).carReflections, 'med')
  assert.equal(qualitySpecFor('ultra', true).carReflections, 'high')
  for (const phone of [false, true]) {
    const ranks = QUALITY_TIERS.map((t) => rankCarRefl(qualitySpecFor(t, phone).carReflections))
    for (let i = 1; i < ranks.length; i++) {
      assert.ok(ranks[i] > ranks[i - 1], `${phone ? 'phone' : 'desktop'} carReflections strictly increases ${QUALITY_TIERS[i - 1]} -> ${QUALITY_TIERS[i]}`)
    }
  }
  // Mirrors off forces carReflections to 'off'; fastShade without explicit override drops to 'low' on desktop / 'off' on phone.
  assert.equal(qualityProfileFor('ultra', { ...qualityFeaturesOf('ultra'), mirrors: false }).carReflections, 'off')
  assert.equal(qualityProfileFor('high', { ...qualityFeaturesOf('high'), fastShade: true }, { phone: false }).carReflections, 'low')
  assert.equal(qualityProfileFor('high', { ...qualityFeaturesOf('high'), fastShade: true }, { phone: true }).carReflections, 'off')
  // Explicit Custom feature override & ?car_refl= query override (phone clamps Custom ultra -> high)
  assert.equal(qualityProfileFor('med', { ...qualityFeaturesOf('med'), carReflections: 'ultra' }).carReflections, 'ultra')
  assert.equal(qualityProfileFor('med', { ...qualityFeaturesOf('med'), carReflections: 'ultra' }, { phone: true }).carReflections, 'high')
  assert.equal(qualityProfileFor('high', qualityFeaturesOf('high'), { query: new URLSearchParams('car_refl=low') }).carReflections, 'low')
  assert.equal(qualityProfileFor('ultra', qualityFeaturesOf('ultra'), { query: new URLSearchParams('car_refl=off') }).carReflections, 'off')
  assert.equal(qualityProfileFor('ultra', qualityFeaturesOf('ultra'), { hasCompute: false }).carReflections, 'off')
})

console.log(`quality-tier-matrix: ${passed} passed`)
