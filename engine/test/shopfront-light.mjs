// Depth-gated GTAO, voxel GI, and awning-underside shading for storefront meshes (page/storefront-signs.ts, #2648),
// verified on CPU with a stub WebGPU device and Naga WGSL validation (Layer 1 — zero imports from games/ or kits/).
//
//   node engine/test/shopfront-light.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const bits = new Proxy({}, { get: () => 1 })
for (const n of ['GPUBufferUsage', 'GPUTextureUsage', 'GPUShaderStage']) globalThis[n] = bits
globalThis.location = { search: '?style=c', href: 'http://localhost/?style=c' }

const {
  createStorefrontSigns,
  prepareStorefrontWarmDraw,
  storefrontSignShaderCode,
  shopDepthGate,
  shopIndirectFill,
  shopWallGiBlend,
  SHOP_LIGHT_CONSTANTS,
} = await import('../page/storefront-signs.ts')
const { wallRainCover, wetAlbedo, wetDamp, wetFilm } = await import('../page/material/wetness.ts')
const { SURFACE_CLASSES } = await import('../page/material/surface-class.ts')
const { LIGHTS_BYTES } = await import('../page/lights.ts')
const { GLOBALS_BYTES, SHADE_EXTRA_BYTES } = await import('../page/march/config.ts')

let n = 0
const ok = async (what, fn) => { await fn(); n++; console.log(`ok - ${what}`) }

const luma = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b

/** Minimal stub WebGPU device tracking buffers, textures, bind groups, and destroys. */
function makeStubDevice() {
  let idSeq = 1
  const createdTextures = []
  const destroyedTextures = new Set()
  const createdBuffers = []
  const destroyedBuffers = new Set()
  const bindGroupLayouts = []
  const bindGroups = []
  const writes = []
  const texWrites = []

  const device = {
    createShaderModule: (d) => ({ label: d.label, code: d.code, getCompilationInfo: async () => ({ messages: [] }) }),
    createBindGroupLayout: (d) => {
      const bgl = { id: idSeq++, entries: d.entries }
      bindGroupLayouts.push(bgl)
      return bgl
    },
    createPipelineLayout: (d) => ({ id: idSeq++, ...d }),
    createRenderPipelineAsync: async (d) => ({ id: idSeq++, label: d.label }),
    createTexture: (d) => {
      const tex = {
        id: idSeq++,
        label: d.label ?? '',
        size: d.size,
        format: d.format,
        destroyed: false,
        createView: (vd) => ({ id: idSeq++, texId: tex.id, label: tex.label, viewDesc: vd }),
        destroy() {
          this.destroyed = true
          destroyedTextures.add(this)
        },
      }
      createdTextures.push(tex)
      return tex
    },
    createSampler: (d) => ({ id: idSeq++, ...d }),
    createBuffer: (d) => {
      const buf = {
        id: idSeq++,
        size: d.size,
        destroyed: false,
        destroy() {
          this.destroyed = true
          destroyedBuffers.add(this)
        },
      }
      createdBuffers.push(buf)
      return buf
    },
    createBindGroup: (d) => {
      const bg = { id: idSeq++, layout: d.layout, entries: d.entries }
      bindGroups.push(bg)
      return bg
    },
    queue: {
      writeBuffer: (buf, off, data) => { writes.push({ buf, off, byteLength: data.byteLength }) },
      writeTexture: (dst, data, layout, size) => {
        texWrites.push({
          tex: dst.texture,
          data: ArrayBuffer.isView(data) ? Array.from(data) : [],
          layout,
          size,
        })
      },
      copyExternalImageToTexture: () => {},
    },
  }
  return { device, createdTextures, destroyedTextures, createdBuffers, destroyedBuffers, bindGroupLayouts, bindGroups, writes, texWrites }
}

const sampleView = { eye: [0, 20, 0], forward: [0, 0, 1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.6 }
const sampleTarget = { size: [1280, 720], color: {}, depth: {} }
const samplePanel = () => ({ originX: 0, originZ: 0, data: new Float32Array(20) })

function makeMarchStub(device, { withSceneViews = false } = {}) {
  const mkView = (label) => ({ id: Math.random(), label })
  let gtaoView = withSceneViews ? mkView('gtao-1') : undefined
  let giView = withSceneViews ? mkView('gi-1') : undefined
  let vis1View = withSceneViews ? mkView('vis1-1') : undefined
  const dyn = {
    uniform: device.createBuffer({ size: 176, usage: 1 }),
    view: mkView('dyn-shadow'),
    sampler: device.createSampler({ compare: 'less-equal' }),
  }
  const march = {
    globals: device.createBuffer({ size: GLOBALS_BYTES, usage: 1 }),
    shadeExtra: device.createBuffer({ size: SHADE_EXTRA_BYTES, usage: 1 }),
    skySh: device.createBuffer({ size: 144, usage: 1 }),
    aerialView: mkView('aerial'),
    direct: 1,
    fineScale: 1,
    sun: { all: mkView('sun-all') },
    dynShadowSource: () => dyn,
    localLights: { buffer: device.createBuffer({ size: LIGHTS_BYTES, usage: 1 }) },
    get gtaoView() { return gtaoView },
    get giView() { return giView },
    get vis1View() { return vis1View },
    swapGtao(v) { gtaoView = v },
    swapGi(v) { giView = v },
    swapVis1(v) { vis1View = v },
  }
  return march
}

/** Extracts the body of a named WGSL function and verifies it has exactly one `return` statement. */
function extractWgslFn(wgsl, fnName) {
  const idx = wgsl.indexOf(`fn ${fnName}(`)
  assert.ok(idx >= 0, `WGSL contains fn ${fnName}`)
  const braceStart = wgsl.indexOf('{', idx)
  assert.ok(braceStart > idx, `fn ${fnName} has opening brace`)
  let depth = 0
  let end = -1
  for (let i = braceStart; i < wgsl.length; i++) {
    if (wgsl[i] === '{') depth++
    else if (wgsl[i] === '}') {
      depth--
      if (depth === 0) { end = i; break }
    }
  }
  assert.ok(end > braceStart, `fn ${fnName} has closing brace`)
  return wgsl.slice(braceStart + 1, end)
}

function findNagaBinary() {
  const homeCargo = process.env.HOME ? join(process.env.HOME, '.cargo', 'bin', 'naga') : null
  if (homeCargo && existsSync(homeCargo)) return homeCargo
  try {
    execFileSync('naga', ['--version'], { stdio: 'ignore' })
    return 'naga'
  } catch {
    return null
  }
}

await ok('WGSL compiles cleanly in both atmosphere=false and atmosphere=true modes with single-exit helpers and constant parity', () => {
  const plain = storefrontSignShaderCode(false)
  const atmo = storefrontSignShaderCode(true)

  // Standalone (atmosphere=false) omits scene GTAO/GI/vis1 bindings completely.
  assert.doesNotMatch(plain, /var gtaoTex:/, 'plain WGSL has no gtaoTex')
  assert.doesNotMatch(plain, /var giTex:/, 'plain WGSL has no giTex')
  assert.doesNotMatch(plain, /var marchVis1Tex:/, 'plain WGSL has no marchVis1Tex')

  // Atmosphere (atmosphere=true) binds GTAO (14), GI (15), marched depth vis1 (16).
  assert.match(atmo, /@group\(0\)\s*@binding\(14\)\s*var gtaoTex:\s*texture_2d<f32>;/)
  assert.match(atmo, /@group\(0\)\s*@binding\(15\)\s*var giTex:\s*texture_2d<f32>;/)
  assert.match(atmo, /@group\(0\)\s*@binding\(16\)\s*var marchVis1Tex:\s*texture_2d<f32>;/)

  // Strict single-exit helpers (WebKit Metal AGX compile safety).
  for (const name of ['shopDepthGate', 'sampleShopLight', 'shopIndirectFill']) {
    const body = extractWgslFn(atmo, name)
    const returns = body.match(/\breturn\b/g) ?? []
    assert.equal(returns.length, 1, `WGSL ${name} must be strict single-exit (found ${returns.length} returns)`)
  }

  // Exact numeric constant parity between WGSL and SHOP_LIGHT_CONSTANTS.
  const gateBody = extractWgslFn(atmo, 'shopDepthGate')
  assert.ok(gateBody.includes(`max(${SHOP_LIGHT_CONSTANTS.depthNearCells.toFixed(1)}, meshZ * ${SHOP_LIGHT_CONSTANTS.depthNearFrac})`), 'depthNear matches')
  assert.ok(gateBody.includes(`max(${SHOP_LIGHT_CONSTANTS.depthFarCells.toFixed(1)}, meshZ * ${SHOP_LIGHT_CONSTANTS.depthFarFrac})`), 'depthFar matches')
  const fillBody = extractWgslFn(atmo, 'shopIndirectFill')
  assert.ok(fillBody.includes(`${SHOP_LIGHT_CONSTANTS.giAoSoften}`), 'giAoSoften matches')
  assert.ok(fillBody.includes(`${SHOP_LIGHT_CONSTANTS.aoFloor}`), 'aoFloor matches')
  assert.ok(fillBody.includes(`${SHOP_LIGHT_CONSTANTS.underSkyScale}`), 'underSkyScale matches')
  assert.ok(fillBody.includes(`${SHOP_LIGHT_CONSTANTS.canvasTransSide}, ${SHOP_LIGHT_CONSTANTS.canvasTransUnder}`), 'canvasTrans matches')
  assert.ok(fillBody.includes(`${SHOP_LIGHT_CONSTANTS.underGiBounce}`), 'underGiBounce matches')
  assert.ok(fillBody.includes(`mix(${SHOP_LIGHT_CONSTANTS.lampAoFloor.toFixed(2)}, 1.0, aoEff)`), 'lampAoFloor matches')

  // Validate both shader modules with naga when available on this host.
  const naga = findNagaBinary()
  if (naga) {
    const dir = mkdtempSync(join(tmpdir(), 'vw-shopfront-naga-'))
    try {
      for (const [tag, src] of [['plain', plain], ['atmo', atmo]]) {
        const path = join(dir, `storefront-signs-${tag}.wgsl`)
        writeFileSync(path, src, 'utf8')
        execFileSync(naga, [path], { stdio: 'pipe' })
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

await ok('createStorefrontSigns standalone (atmosphere=false) binds 3 entries, allocates 0 fallbacks, caches bind group, and destroys cleanly', async () => {
  const stub = makeStubDevice()
  const signs = await createStorefrontSigns(stub.device, 'rgba16float', { rows: 2, painter: { paint: () => new Promise(() => {}) } })
  assert.equal(stub.bindGroupLayouts.length, 1)
  assert.deepEqual(stub.bindGroupLayouts[0].entries.map((e) => e.binding), [0, 1, 2])
  signs.sync([], samplePanel())
  assert.equal(signs.prepare(sampleTarget, sampleView, [0, 1, 0], 1, 0), true)
  assert.equal(stub.bindGroups.length, 1)
  assert.equal(stub.createdTextures.length, 1, 'atlas only — zero fallback textures allocated')
  // Repeated frames allocate zero new bind groups or textures.
  assert.equal(signs.prepare(sampleTarget, sampleView, [0, 1, 0], 1, 0), true)
  assert.equal(signs.prepare(sampleTarget, sampleView, [0, 1, 0], 1, 0), true)
  assert.equal(stub.bindGroups.length, 1, 'zero per-frame bind group allocations')
  assert.equal(stub.createdTextures.length, 1, 'zero per-frame texture allocations')
  signs.destroy()
  assert.equal(stub.destroyedTextures.size, 1, 'atlas destroyed')
  assert.equal(stub.destroyedBuffers.size, 2, 'uniforms + instances destroyed')
})

await ok('createStorefrontSigns wired without scene views uses 1x1 dummy fallbacks (GTAO=1, GI=0, depth=0), caches bind group, and destroys cleanly', async () => {
  const stub = makeStubDevice()
  const march = makeMarchStub(stub.device, { withSceneViews: false })
  const signs = await createStorefrontSigns(stub.device, 'rgba16float', { rows: 2, painter: { paint: () => new Promise(() => {}) }, march })
  assert.deepEqual(
    stub.bindGroupLayouts[0].entries.map((e) => e.binding),
    [0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16],
  )
  signs.sync([], samplePanel())
  assert.equal(signs.prepare(sampleTarget, sampleView, [0, 1, 0], 1, 0), true)
  assert.equal(stub.bindGroups.length, 1)
  const fallbackLabels = stub.createdTextures.map((t) => t.label).filter((l) => l.includes('fallback')).sort()
  assert.deepEqual(fallbackLabels, ['storefront-gi-fallback', 'storefront-gtao-fallback', 'storefront-vis1-fallback'])
  // Check exact neutral fallback texel payloads.
  const gtaoWrite = stub.texWrites.find((w) => w.tex.label === 'storefront-gtao-fallback')
  const giWrite = stub.texWrites.find((w) => w.tex.label === 'storefront-gi-fallback')
  const vis1Write = stub.texWrites.find((w) => w.tex.label === 'storefront-vis1-fallback')
  assert.deepEqual(gtaoWrite.data, [0x3c00, 0x7bff, 0, 0], 'GTAO fallback is 1.0 unoccluded + far depth')
  assert.deepEqual(giWrite.data, [0, 0, 0, 0], 'GI fallback is zero bounce')
  assert.deepEqual(vis1Write.data, [-1, -1, 0, 0], 'vis1 fallback is miss (-1) + zero depth')
  // Steady frames: zero reallocs.
  assert.equal(signs.prepare(sampleTarget, sampleView, [0, 1, 0], 1, 0), true)
  assert.equal(stub.bindGroups.length, 1, 'bind group cached across frames')
  // Teardown destroys atlas + all 3 fallback textures.
  signs.destroy()
  for (const t of stub.createdTextures) assert.ok(t.destroyed, `texture ${t.label} destroyed on teardown`)
})

await ok('createStorefrontSigns wired to live GTAO/GI/vis1 views allocates 0 fallbacks and invalidates bind group cleanly on resize swaps', async () => {
  const stub = makeStubDevice()
  const march = makeMarchStub(stub.device, { withSceneViews: true })
  const signs = await createStorefrontSigns(stub.device, 'rgba16float', { rows: 2, painter: { paint: () => new Promise(() => {}) }, march })
  signs.sync([], samplePanel())
  assert.equal(signs.prepare(sampleTarget, sampleView, [0, 1, 0], 1, 0), true)
  assert.equal(stub.bindGroups.length, 1)
  assert.equal(stub.createdTextures.length, 1, 'atlas only — zero fallback textures when live views exist')
  const entryOf = (bg, binding) => bg.entries.find((e) => e.binding === binding)?.resource
  assert.equal(entryOf(stub.bindGroups[0], 14), march.gtaoView)
  assert.equal(entryOf(stub.bindGroups[0], 15), march.giView)
  assert.equal(entryOf(stub.bindGroups[0], 16), march.vis1View)

  // Steady frame: no bind group rebuild.
  signs.prepare(sampleTarget, sampleView, [0, 1, 0], 1, 0)
  assert.equal(stub.bindGroups.length, 1)

  // Swap each view independently (simulating resize / tier toggle) and verify exact cache invalidation.
  const gtao2 = { id: 9001, label: 'gtao-2' }
  march.swapGtao(gtao2)
  signs.prepare(sampleTarget, sampleView, [0, 1, 0], 1, 0)
  assert.equal(stub.bindGroups.length, 2, 're-cached after GTAO view swap')
  assert.equal(entryOf(stub.bindGroups[1], 14), gtao2)

  const gi2 = { id: 9002, label: 'gi-2' }
  march.swapGi(gi2)
  signs.prepare(sampleTarget, sampleView, [0, 1, 0], 1, 0)
  assert.equal(stub.bindGroups.length, 3, 're-cached after GI view swap')
  assert.equal(entryOf(stub.bindGroups[2], 15), gi2)

  const vis1_2 = { id: 9003, label: 'vis1-2' }
  march.swapVis1(vis1_2)
  signs.prepare(sampleTarget, sampleView, [0, 1, 0], 1, 0)
  assert.equal(stub.bindGroups.length, 4, 're-cached after vis1 view swap')
  assert.equal(entryOf(stub.bindGroups[3], 16), vis1_2)

  // Steady frame after resize: cached again.
  signs.prepare(sampleTarget, sampleView, [0, 1, 0], 1, 0)
  assert.equal(stub.bindGroups.length, 4)

  // Warmup draw helper also binds all 16 lit bindings without throwing.
  const warm = await prepareStorefrontWarmDraw(stub.device, 'rgba16float')
  const passOps = []
  const encoder = {
    beginRenderPass: () => ({
      setPipeline() {},
      setBindGroup(_i, bg) { passOps.push(bg) },
      setVertexBuffer() {},
      draw() {},
      end() {},
    }),
  }
  const warmCtx = {
    device: stub.device,
    encoder,
    colorView: {},
    velocityView: {},
    depthView: {},
    deferDestroy() {},
  }
  warm(warmCtx)
  const litWarmBg = passOps.find((bg) => bg.entries.some((e) => e.binding === 16))
  assert.ok(litWarmBg, 'prepareStorefrontWarmDraw binds GTAO/GI/vis1 (14..16)')
  assert.ok(litWarmBg.entries.some((e) => e.binding === 14))
  assert.ok(litWarmBg.entries.some((e) => e.binding === 15))
  signs.destroy()
})

await ok('shopDepthGate accepts matched march depth and rejects projecting sign/awning background or sky', () => {
  // Shopfront fascia / awning root seated on marched wall (0..12 cells behind).
  assert.equal(shopDepthGate(100, 100), 1)
  assert.equal(shopDepthGate(100, 103), 1)
  assert.equal(shopDepthGate(100, 112), 1)
  // Smooth falloff in the 12..28 cell transition band.
  const mid = shopDepthGate(100, 120)
  assert.ok(mid > 0.3 && mid < 0.7, `smooth midpoint weight (${mid.toFixed(3)})`)
  assert.ok(shopDepthGate(100, 115) > mid && mid > shopDepthGate(100, 125), 'monotonically decreasing')
  // Projecting blade sign or open awning edge over background road / opposite building (30+ cells behind).
  assert.equal(shopDepthGate(100, 130), 0, 'background 3 m behind is rejected')
  assert.equal(shopDepthGate(100, 260), 0, 'street/opposite facade 16 m behind is rejected')
  // Foreground occluder far in front of the mesh is also rejected.
  assert.equal(shopDepthGate(150, 80), 0, 'foreground 7 m in front is rejected')
  // Sky or dummy fallback (marchZ <= 0) is rejected.
  assert.equal(shopDepthGate(100, 0), 0, 'sky depth 0 is rejected')
  assert.equal(shopDepthGate(100, -1), 0, 'negative miss depth is rejected')
  // Far distance scales tolerance smoothly (at 50 m = 500 cells, nearTol=17.5, farTol=45).
  assert.equal(shopDepthGate(500, 515), 1, 'far wall within 3.5% matches')
  assert.equal(shopDepthGate(500, 560), 0, 'far background beyond 9% rejected')
  // NaN / Infinity safety.
  assert.equal(shopDepthGate(Number.NaN, 100), 0)
  assert.equal(shopDepthGate(100, Number.NaN), 0)
  assert.equal(shopDepthGate(100, Number.POSITIVE_INFINITY), 0)
})

await ok('awning underside (n.y < -0.1) is <= 0.45x of sunlit/open top lip while catching warm GI and lamp bounce', () => {
  const skyUp = [0.55, 0.60, 0.70]
  const skyDown = [0.22, 0.22, 0.22]
  const sunTop = [0.95, 0.90, 0.80]
  const topOpenFill = shopIndirectFill({
    baseFill: skyUp, oppFill: skyDown, ny: 0.966, isCanvas: true, ao: 1.0, giMix: 0.0,
  })
  const topSunlitLight = [
    topOpenFill[0] + sunTop[0] * 0.59,
    topOpenFill[1] + sunTop[1] * 0.59,
    topOpenFill[2] + sunTop[2] * 0.59,
  ]

  // 1. Occluded sloped awning underside (mat = -6, n.y = -0.966, GTAO = 0.45).
  const underOccluded = shopIndirectFill({
    baseFill: skyDown, oppFill: skyUp, ny: -0.966, isCanvas: true, ao: 0.45, giMix: 0.0,
  })
  const ratioShade = luma(underOccluded) / luma(topOpenFill)
  const ratioSun = luma(underOccluded) / luma(topSunlitLight)
  assert.ok(ratioShade <= 0.45, `occluded underside / open shade top must be <= 0.45 (got ${ratioShade.toFixed(3)})`)
  assert.ok(ratioSun <= 0.45, `occluded underside / sunlit top must be <= 0.45 (got ${ratioSun.toFixed(3)})`)

  // 2. Unoccluded outer awning underside (ao = 1.0, visGate = 0): still grounded <= 0.45x of open top!
  const underEdge = shopIndirectFill({
    baseFill: skyDown, oppFill: skyUp, ny: -0.966, isCanvas: true, ao: 1.0, giMix: 0.0,
  })
  const ratioEdge = luma(underEdge) / luma(topOpenFill)
  assert.ok(ratioEdge <= 0.45, `outer underside / open top must be <= 0.45 (got ${ratioEdge.toFixed(3)})`)

  // 3. Horizontal canvas lining (mat = -22, isCanvas = false, n.y = -1.0, GTAO = 0.45).
  const liningOccluded = shopIndirectFill({
    baseFill: skyDown, ny: -1.0, isCanvas: false, ao: 0.45, giMix: 0.0,
  })
  assert.ok(luma(liningOccluded) / luma(topOpenFill) <= 0.45, 'awning lining <= 0.45x of open top')

  // 4. Occluded awning underside WITH warm shop-window/street GI bounce: warmer & brighter than without GI, still <= 0.45x of top!
  const warmGi = [0.45, 0.25, 0.08]
  const underWithGi = shopIndirectFill({
    baseFill: skyDown, oppFill: skyUp, ny: -0.966, isCanvas: true, ao: 0.45, giMix: 1.0, giIrr: warmGi,
  })
  assert.ok(luma(underWithGi) / luma(topOpenFill) <= 0.45, `underside with warm GI still <= 0.45x (got ${(luma(underWithGi) / luma(topOpenFill)).toFixed(3)})`)
  assert.ok(underWithGi[0] > underOccluded[0] && underWithGi[0] > underWithGi[2], 'warm GI lifts red channel above blue under awning')

  // 5. Dusk/night local shop lamp bounce reaches the underside even under strong GTAO.
  const underNightNoLamp = shopIndirectFill({
    baseFill: [0.05, 0.06, 0.09], oppFill: [0.06, 0.07, 0.11], lamp: [0, 0, 0], dusk: 1.0, ny: -0.966, isCanvas: true, ao: 0.25, giMix: 0.0,
  })
  const underNightWithLamp = shopIndirectFill({
    baseFill: [0.05, 0.06, 0.09], oppFill: [0.06, 0.07, 0.11], lamp: [0.85, 0.48, 0.18], dusk: 1.0, ny: -0.966, isCanvas: true, ao: 0.25, giMix: 0.0,
  })
  assert.ok(underNightWithLamp[0] > underNightNoLamp[0] + 0.5, 'dusk local lamp warmly illuminates awning underside')

  // 6. Vertical wall/plinth faces keep grounded sidewalk-crease AO attenuation on dusk/night local lamps (#2648 S2).
  const wallFootDusk = shopIndirectFill({
    baseFill: [0.16, 0.16, 0.16], lamp: [0.28, 0.28, 0.28], dusk: 1.0, ny: 0, isCanvas: false, ao: 0.55, giMix: 0.8,
  })
  const wallMidDusk = shopIndirectFill({
    baseFill: [0.16, 0.16, 0.16], lamp: [0.28, 0.28, 0.28], dusk: 1.0, ny: 0, isCanvas: false, ao: 0.96, giMix: 0.8,
  })
  assert.ok(luma(wallFootDusk) / luma(wallMidDusk) < 0.88, `vertical plinth crease keeps dusk AO contrast (${(luma(wallFootDusk) / luma(wallMidDusk)).toFixed(3)})`)
})

await ok('an underside keeps the whole of its measured shade, with or without GI, while wall faces keep their softening', () => {
  const at = (ny, ao, giMix) => luma(shopIndirectFill({ baseFill: [0.4, 0.4, 0.4], ny, isCanvas: false, ao, giMix }))
  assert.ok(Math.abs(at(-1, 0.3, 1) - at(-1, 0.3, 0)) < 1e-9, 'GI no longer lifts the shade under an awning')
  assert.ok(at(-1, 0.02, 0) < at(-1, 1, 0) * 0.07, 'a deep corner under an awning goes nearly dark')
  assert.ok(at(0, 0.3, 1) > at(0, 0.3, 0) * 1.2, 'an upright face is still softened as the wall behind it is')
  assert.ok(Math.abs(at(0, 0, 0) / at(0, 1, 0) - SHOP_LIGHT_CONSTANTS.aoFloor) < 1e-9)
  const body = extractWgslFn(storefrontSignShaderCode(true), 'shopIndirectFill')
  const { giAoSoften, giAoSoftenUnder, aoFloor, aoFloorUnder } = SHOP_LIGHT_CONSTANTS
  assert.ok(body.includes(`mix(${giAoSoften}, ${giAoSoftenUnder.toFixed(1)}, underW)`) && body.includes(`mix(${aoFloor}, ${aoFloorUnder}, underW)`), 'WGSL matches the constants')
})

await ok('rain wets an awning from above: its top darkens, its valance drips, its underside stays dry and dark', () => {
  const shading = storefrontSignShaderCode(true)
  // The shader's own cover, run as JavaScript.
  const smoothstep = (a, b, x) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t) }
  const body = extractWgslFn(shading, 'shopRainCover').replace(/\/\/[^\n]*/g, '').replace(/\blet\b/g, 'const')
  const run = new Function('rain', 'ny', 'awning', 'height', 'fn_wall_rain_cover', 'select', 'mix', 'clamp', 'smoothstep', body)
  const cover = (rain, ny, awning, height = 80) => run(rain, ny, awning, height, wallRainCover, (f, t, c) => (c ? t : f), (a, b, t) => a + (b - a) * t, (x, lo, hi) => Math.min(Math.max(x, lo), hi), smoothstep)

  assert.ok(Math.abs(cover(1, 0.966, true) - 1) < 1e-9, 'the slope takes the rain')
  assert.equal(cover(1, -0.966, true), 0, 'the underside takes none')
  assert.equal(cover(1, -1, false), 0)
  assert.equal(cover(0, 0.966, true), 0, 'nothing without rain')
  const valance = cover(1, 0, true), post = cover(1, 0, false), foot = cover(1, 0, false, 0)
  assert.ok(valance > post && valance < 1, `the lip runs onto the valance (${valance})`)
  assert.ok(foot > post * 2, 'a stall riser is splashed at its foot')

  const canvas = SURFACE_CLASSES.canvas
  const wet = (dry, ny) => { const w = cover(1, ny, true); return [...wetAlbedo(dry, canvas.porosity, wetDamp(w), 0, wetFilm(w))] }
  const red = [0.78, 0.032, 0.062]
  assert.ok(luma(wet(red, 0.966)) < luma(red) * 0.75, 'the soaked top is darker')
  assert.deepEqual(wet(red, -0.966), red, 'the dry lining keeps its own colour')
  assert.deepEqual([...wetAlbedo([1.1, 0.61, 0.18], SURFACE_CLASSES.metal.porosity, 1, 0, 1)], [1.1, 0.61, 0.18], 'gilt is not darkened')
  // Even against its own soaked top the underside is in shade: 0.38 is the cloth's back, 1.22 - 0.32 its lip.
  const sky = [0.55, 0.60, 0.70], ground = [0.22, 0.22, 0.22]
  const cream = [1.06, 0.87, 0.61]
  const top = shopIndirectFill({ baseFill: sky, oppFill: ground, ny: 0.966, isCanvas: true, ao: 1, giMix: 0 })
  const under = shopIndirectFill({ baseFill: ground, oppFill: sky, ny: -0.966, isCanvas: true, ao: 0.45, giMix: 0 })
  const ratio = luma(cream.map((c, i) => c * 0.38 * under[i])) / luma(wet(cream, 0.966).map((c, i) => c * 1.22 * top[i]))
  assert.ok(ratio <= 0.45, `underside / soaked lip ${ratio.toFixed(3)} <= 0.45`)

  // Wiring: weather comes from the globals already bound, and the plain module (no globals) is simply dry.
  assert.match(shading, /shopRain = clamp\(g\.weather\.x, 0\.0, 1\.0\) \* \(1\.0 - g\.weather\.w\);/)
  assert.doesNotMatch(storefrontSignShaderCode(false), /g\.weather/)
  for (const mode of [true, false]) {
    const src = storefrontSignShaderCode(mode)
    assert.equal(src.match(/fn fn_wet_albedo\(/g)?.length, 1, 'one copy of the wetness rule')
    for (const name of ['shopRainCover', 'shopWetPaint', 'shopWetFilm', 'shopSheen']) {
      assert.equal(extractWgslFn(src, name).match(/\breturn\b/g)?.length, 1, `${name} has one exit`)
    }
  }
  assert.match(shading, /shopWetPaint\(dryPaint, 0\.20, cover\)/)
  assert.match(shading, /shopWetPaint\(fabric, 0\.75, cover\)/)
})

await ok('voxel GI adds warm bounce to shaded shopfront/awning pixels when depth matches without NaNs or negative light', () => {
  const coolShade = [0.16, 0.20, 0.28]
  const warmGi = [0.52, 0.30, 0.10]

  // Depth-matched vertical shopfront wall joins GI via shopWallGiBlend.
  const gateMatched = shopDepthGate(120, 123)
  const gateMismatched = shopDepthGate(120, 260)
  assert.equal(gateMatched, 1)
  assert.equal(gateMismatched, 0)

  const wallNoGi = shopIndirectFill({
    baseFill: shopWallGiBlend(coolShade, warmGi, gateMismatched, 0.8),
    ny: 0, isCanvas: false, ao: 0.7, giMix: gateMismatched,
  })
  const wallWithGi = shopIndirectFill({
    baseFill: shopWallGiBlend(coolShade, warmGi, gateMatched, 0.8),
    ny: 0, isCanvas: false, ao: 0.7, giMix: gateMatched,
  })
  assert.ok(wallWithGi[0] > wallNoGi[0], 'depth-matched GI adds warm red bounce on shaded wall')
  assert.ok(wallWithGi[0] > wallWithGi[2], 'warm bounce shifts wall chromaticity warm (R > B)')

  // Pathological inputs never emit NaN, Infinity, or negative radiance.
  const bad = shopIndirectFill({
    baseFill: [Number.NaN, -3, Number.POSITIVE_INFINITY],
    oppFill: [-1, Number.NaN, 0.2],
    lamp: [-2, Number.NaN, 1],
    dusk: Number.NaN,
    ny: -0.9,
    isCanvas: true,
    ao: Number.NaN,
    giMix: 1.0,
    giIrr: [-5, Number.NaN, Number.POSITIVE_INFINITY],
  })
  for (const c of bad) assert.ok(Number.isFinite(c) && c >= 0, `finite non-negative output (got ${c})`)
})

await ok('self-illuminated shop displays, neon blades, and backlit cabinets are not dimmed by GTAO, and march exposes gtaoView/giView', () => {
  const shopShading = readFileSync(new URL('../page/shop-shading.ts', import.meta.url), 'utf8')
  const cabinetShading = readFileSync(new URL('../page/cabinet-signs.ts', import.meta.url), 'utf8')
  const marchSrc = readFileSync(new URL('../page/march.ts', import.meta.url), 'utf8')

  // Neon blade returns directly from neonBlade() with no `sky` (GTAO-attenuated fill) multiplier.
  assert.match(shopShading, /if \(mat == 9\.0\) \{ return neonBlade\(\(uv - 0\.5\) \* vec2f\(9\.0,19\.0\), u32\(i\.uvRect\.w\), night\); \}/)
  // Glazed shop display returns `glass` from shopRoom() with no `sky` multiplier.
  assert.match(shopShading, /var glass = shopRoom\(vec2f\(x,y\), ray, w, seed, day, u32\(i\.uvRect\.w\)\);[\s\S]*return glass;/)
  // Cabinet self-lit letters/tubes add `hot * own` and `hot / (1.0 + ...)` independently of `light` (`sky`).
  assert.match(cabinetShading, /return paint \* \(light \+ hot \* own \+ 0\.42 \* \(1\.0 - u\.day\)\);/)
  assert.match(cabinetShading, /return body \* light \+ tube \* \(light \* smoothstep\(0\.45, 0\.25, r\) \+ hot \/ \(1\.0 \+ r \* r \* 22\.0\)\);/)
  // Marcher exposes live GTAO and GI views for storefront-signs.ts.
  assert.match(marchSrc, /get gtaoView\(\) \{ return st\.boundGtaoView \}/)
  assert.match(marchSrc, /get giView\(\) \{ return st\.boundGiView \}/)
})

console.log(`shopfront-light: ${n} passed`)
