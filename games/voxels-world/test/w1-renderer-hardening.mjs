// Regression tests for Engine Audit Wave 1 Batch 4 (#1491):
//   1. `march.ts` `createAuxCache`: true LRU eviction & active/pinned MRT protection on phones (`max = 2`).
//   2. `glow.ts`: 8-state composite mask arrays (`0..7`), `destroy()` releasing `runeTex` + `fxPass.block`,
//      and non-exclusive Look Theme + transient FX + skyscraper portal composition.
//   3. `pieces.ts` & `pillars-loop.ts`: GPU culler is genuinely consumed by `drawIndirect` (never write-only) and no live BVH loop.
//   4. Shader/numerics hardening (`fog.ts`, `crumbs.ts`, `march.ts`, `lights.ts`, `water.ts`) and `tier2.ts` cloning guard.
//
//   node games/voxels-world/test/w1-renderer-hardening.mjs
import { readFileSync } from 'node:fs'
import { readSource } from '../../../engine/test/lib/page-source.mjs'

globalThis.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 }
globalThis.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }

const { createAuxCache } = await import('../../../engine/page/march.ts')
const { fxLive, fxNeedsFullPass, glow, postFx } = await import('../../../engine/page/glow.ts')
const { pieces } = await import('../../../engine/page/pieces.ts')

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

// ── 1. True LRU MRT eviction & active/pinned protection (`march.ts` `createAuxCache`) ──
console.log('1. march.ts createAuxCache LRU & active/pinned protection')
{
  const destroyed = []
  let seq = 0
  const cache = createAuxCache(
    2,
    (w, h) => ({ id: ++seq, key: `${w}x${h}`, destroyed: false }),
    (item) => { item.destroyed = true; destroyed.push(item.key) },
  )
  const boot = cache.get([1, 1])
  cache.setActive(boot)
  const main = cache.get([640, 360])
  cache.setActive(main)
  // Portal allocates 256x256 while main is pinned via saveMainState -> evicts 1x1, keeps 640x360.
  cache.pin(main)
  const portal1 = cache.get([256, 256])
  cache.setActive(portal1)
  cache.setActive(main)
  cache.unpin(main)
  check(boot.destroyed && !main.destroyed, 'portal miss evicts oldest unprotected 1x1 and preserves main 640x360')

  // Main viewport hits 640x360 again -> true LRU promotes 640x360 ahead of 256x256.
  const mainAgain = cache.get([640, 360])
  check(mainAgain === main, 'main 640x360 hits cache without realloc')
  // Photo mode allocates 320x180 -> must evict 256x256 (LRU), NOT 640x360 (which FIFO would have destroyed).
  cache.pin(main)
  const photo = cache.get([320, 180])
  cache.setActive(photo)
  cache.setActive(main)
  cache.unpin(main)
  check(portal1.destroyed && !main.destroyed && cache.has([640, 360]), 'LRU evicts 256x256 instead of live main 640x360')

  // Even when main is the oldest entry and un-touched, active/pinned protection prevents evicting it.
  cache.get([320, 180]) // now 640x360 is oldest, 320x180 is newest
  cache.pin(main)
  const portal2 = cache.get([160, 90])
  cache.unpin(main)
  check(photo.destroyed && !main.destroyed && portal2.key === '160x90', 'active/pinned main 640x360 cannot be evicted even when oldest')

  // When every cached entry is protected (nested portals on phone), eviction skips instead of destroying live MRTs.
  cache.pin(main)
  cache.setActive(portal2)
  const extra = cache.get([128, 128])
  cache.unpin(main)
  check(!main.destroyed && !portal2.destroyed && extra.key === '128x128' && cache.size === 3, 'never destroys a live protected MRT when all slots are pinned/active')
}

// ── 2. glow.ts 8-state mask arrays, destroy() cleanup, and non-exclusive Look + FX + Portal ──
console.log('2. glow.ts 8-state mask pipes, destroy() cleanup & non-exclusive composition')
{
  const createdTextures = []
  const createdBuffers = []
  const createdPipelines = []
  const recordedPasses = []
  let computePipelines = 0

  const makeMockDevice = () => ({
    features: new Set(),
    createBindGroupLayout: (desc) => ({ kind: 'bgl', desc }),
    createPipelineLayout: (desc) => ({ kind: 'pl', desc }),
    createSampler: (desc) => ({ kind: 'sampler', desc }),
    createShaderModule: (desc) => ({
      kind: 'mod',
      label: desc?.label ?? '',
      code: desc?.code ?? '',
      getCompilationInfo: async () => ({ messages: [] }),
    }),
    createRenderPipeline: (desc) => {
      const p = { kind: 'rpipe', label: desc?.label ?? '', entryPoint: desc?.fragment?.entryPoint ?? '', constants: desc?.fragment?.constants ?? null }
      createdPipelines.push(p)
      return p
    },
    createRenderPipelineAsync: async (desc) => {
      const p = { kind: 'rpipe', label: desc?.label ?? '', entryPoint: desc?.fragment?.entryPoint ?? '', constants: desc?.fragment?.constants ?? null }
      createdPipelines.push(p)
      return p
    },
    createComputePipeline: (desc) => {
      computePipelines++
      return { kind: 'cpipe', label: desc?.label ?? '', getBindGroupLayout: () => ({ kind: 'bgl' }) }
    },
    createComputePipelineAsync: async (desc) => {
      computePipelines++
      return { kind: 'cpipe', label: desc?.label ?? '', getBindGroupLayout: () => ({ kind: 'bgl' }) }
    },
    createTexture: (desc) => {
      const tex = {
        kind: 'tex',
        label: desc?.label ?? '',
        width: desc?.size?.[0] ?? 1,
        height: desc?.size?.[1] ?? 1,
        destroyed: false,
        createView: () => ({ kind: 'view', texLabel: desc?.label ?? '' }),
        destroy() { this.destroyed = true },
      }
      createdTextures.push(tex)
      return tex
    },
    createBuffer: (desc) => {
      const buf = {
        kind: 'buf',
        label: desc?.label ?? '',
        size: desc?.size ?? 0,
        destroyed: false,
        destroy() { this.destroyed = true },
      }
      createdBuffers.push(buf)
      return buf
    },
    createBindGroup: (desc) => ({ kind: 'bg', desc }),
    queue: {
      writeBuffer: () => {},
      writeTexture: () => {},
      submit: () => {},
      onSubmittedWorkDone: () => Promise.resolve(),
    },
  })

  const makeMockEncoder = () => ({
    beginRenderPass: (desc) => {
      const rec = { label: desc?.label ?? '', loadOp: desc?.colorAttachments?.[0]?.loadOp, pipe: null }
      recordedPasses.push(rec)
      return {
        setViewport: () => {},
        setScissorRect: () => {},
        setPipeline: (p) => { rec.pipe = p },
        setBindGroup: () => {},
        draw: () => {},
        end: () => {},
      }
    },
    beginComputePass: () => ({
      setPipeline: () => {},
      setBindGroup: () => {},
      dispatchWorkgroups: () => {},
      end: () => {},
    }),
    copyBufferToBuffer: () => {},
  })

  const device = makeMockDevice()
  const mockGpu = { device, format: 'bgra8unorm', canF16: false }
  const gp = await glow(mockGpu)
  await gp.warmFx()
  await gp.warmLook()

  const srcTex = device.createTexture({ label: 'hdr-src', size: [640, 360] })
  const srcView = srcTex.createView()
  const depthTex = device.createTexture({ label: 'scene-depth', size: [640, 360] })
  const depthView = depthTex.createView()
  const swapView = device.createTexture({ label: 'swap', size: [640, 360] }).createView()
  const portalTex = device.createTexture({ label: 'portal-mask', size: [640, 360] })
  const portalMask = { view: portalTex.createView(), uvMax: [1, 1], uvClamp: [1, 1] }
  const from = { texture: srcTex, color: srcView, size: [640, 360], allocSize: [640, 360] }
  const comicLook = { theme: 'blueprint' }

  // Warm portal module first (async) and flush microtasks.
  gp(makeMockEncoder(), from, swapView, 0.5, 1.0, [1.25, 0.35], 0, [1, 1, 1], 0, 0, null, depthView, portalMask, null, 1, 1, 0, 0.5, [640, 360])
  await new Promise((r) => setTimeout(r, 0))
  await new Promise((r) => setTimeout(r, 0))

  // Test compMask = 7 (RCAS | RAIN | SCOPE) compiles scoped variants cleanly on fx, look, and portal.
  const transientFx = postFx()
  transientFx.doom = 0.28
  transientFx.doomTint = [0.75, 0.08, 0.06]
  check(fxLive(transientFx) && !fxNeedsFullPass(transientFx), 'police hit-flash doom is fxLive but does not require full spell takeover')

  recordedPasses.length = 0
  gp(makeMockEncoder(), from, swapView, 0.5, 1.0, [1.25, 0.35], 0, [1, 1, 1], 0, 0, transientFx, depthView, portalMask, comicLook, 1, 1, 0, 0.5, [640, 360])
  await new Promise((r) => setTimeout(r, 0))
  // Run a second frame once async mask=7 pipelines resolved.
  recordedPasses.length = 0
  gp(makeMockEncoder(), from, swapView, 0.5, 1.0, [1.25, 0.35], 0, [1, 1, 1], 0, 0, transientFx, depthView, portalMask, comicLook, 1, 1, 0, 0.5, [640, 360])
  const entries1 = recordedPasses.map((p) => `${p.pipe?.entryPoint}(${p.loadOp})`)
  check(
    entries1.includes('lastLook(clear)') && entries1.includes('lastFxOverlay(load)') && entries1.includes('applyPortalMask(load)'),
    `Look + transient hit-flash + portal runs all three without dropping Look or Portal (${entries1.join(' -> ')})`,
  )
  const scopedLookPipe = recordedPasses.find((p) => p.pipe?.entryPoint === 'lastLook')?.pipe
  check(
    scopedLookPipe?.constants?.RCAS === 1 && scopedLookPipe?.constants?.RAIN === 1 && scopedLookPipe?.constants?.SCOPE === 1,
    `mask=7 (RCAS|RAIN|SCOPE) resolves exact scoped pipeline variant (${JSON.stringify(scopedLookPipe?.constants)})`,
  )
  const scopedOverlayPipe = recordedPasses.find((p) => p.pipe?.entryPoint === 'lastFxOverlay')?.pipe
  check(
    scopedOverlayPipe?.constants?.SCOPE === 1,
    `scoped lastFxOverlay resolves SCOPE=1 variant (${JSON.stringify(scopedOverlayPipe?.constants)})`,
  )

  // Cleave aim focus must also require full lastFx pass so lens/blur/vignette are preserved over Look Themes.
  const focusFx = postFx()
  focusFx.focus = 0.6
  check(fxNeedsFullPass(focusFx), 'Cleave focus requires full lastFx pass')

  // Full cinematic spell (Cleave beat) + portal must run lastFx AND preserve portal via applyPortalMask.
  const fullSpellFx = postFx()
  fullSpellFx.mode = 1
  check(fxNeedsFullPass(fullSpellFx), 'Cleave beat requires full lastFx pass')
  recordedPasses.length = 0
  gp(makeMockEncoder(), from, swapView, 0.5, 1.0, [1.25, 0.35], 0, [1, 1, 1], 0, 0, fullSpellFx, depthView, portalMask, comicLook, 1, 1, 0, 0.5, [640, 360])
  await new Promise((r) => setTimeout(r, 0))
  recordedPasses.length = 0
  gp(makeMockEncoder(), from, swapView, 0.5, 1.0, [1.25, 0.35], 0, [1, 1, 1], 0, 0, fullSpellFx, depthView, portalMask, comicLook, 1, 1, 0, 0.5, [640, 360])
  const entries2 = recordedPasses.map((p) => `${p.pipe?.entryPoint}(${p.loadOp})`)
  check(
    entries2.includes('lastFx(clear)') && entries2.includes('applyPortalMask(load)'),
    `Full spell + portal runs lastFx and preserves portal via applyPortalMask (${entries2.join(' -> ')})`,
  )
  const scopedFxPipe = recordedPasses.find((p) => p.pipe?.entryPoint === 'lastFx')?.pipe
  check(
    scopedFxPipe?.constants?.RCAS === 1 && scopedFxPipe?.constants?.RAIN === 1 && scopedFxPipe?.constants?.SCOPE === 1,
    `fxPass resolves exact mask=7 variant (${JSON.stringify(scopedFxPipe?.constants)})`,
  )

  // Destroy must release runeTex and fxPass.block!
  const runeTex = createdTextures.find((t) => t.label === 'runes')
  const fxBlock = createdBuffers.find((b) => b.label === 'glow fx')
  check(Boolean(runeTex && fxBlock), 'glow warmFx created runes texture and glow fx uniform buffer')
  gp.destroy()
  check(Boolean(runeTex?.destroyed) && Boolean(fxBlock?.destroyed), `glow.destroy() releases runeTex (destroyed=${runeTex?.destroyed}) and fxPass.block (destroyed=${fxBlock?.destroyed})`)
}

// ── 3. pieces.ts GPU culler is genuinely consumed by drawIndirect (#1495, never write-only #1491) ──
console.log('3. pieces.ts GPU indirect culler is consumed by drawIndirect (never write-only)')
{
  let computePipesCreated = 0
  let computePassesBegun = 0
  let indirectDraws = 0
  let directDraws = 0
  const mockBuf = () => ({ destroy: () => {} })
  const mockTex = () => ({ createView: () => ({}), destroy: () => {} })
  const device = {
    features: new Set(),
    limits: { minUniformBufferOffsetAlignment: 256, maxBufferSize: 256 * 1024 * 1024 },
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createSampler: () => ({}),
    createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
    createRenderPipeline: () => ({}),
    createRenderPipelineAsync: async () => ({}),
    createComputePipeline: () => { computePipesCreated++; return {} },
    createComputePipelineAsync: async () => { computePipesCreated++; return {} },
    createBuffer: () => mockBuf(),
    createTexture: () => mockTex(),
    createBindGroup: () => ({}),
    queue: {
      writeBuffer: () => {},
      writeTexture: () => {},
      copyExternalImageToTexture: () => {},
      submit: () => {},
      onSubmittedWorkDone: () => Promise.resolve(),
    },
  }
  const mockMarch = {
    globals: mockBuf(),
    sun: { all: {} },
    localLights: { buffer: mockBuf() },
    tubeLights: { buffer: mockBuf() },
    knobs: { buffer: mockBuf() },
    panes: () => ({}),
  }
  const pSys = await pieces(device, 'rg11b10ufloat', mockMarch)
  await new Promise((r) => setTimeout(r, 0))
  const faces = new Uint32Array([0, 1])
  for (let i = 0; i < 32; i++) {
    const piece = pSys.add({ faces, size: [4, 4, 4], com: [2, 2, 2], low: [0, 0, 0] }, true)
    piece.pos = [i * 10, 5, -50]
  }
  const encoder = {
    copyBufferToBuffer: () => {},
    beginComputePass: () => {
      computePassesBegun++
      return { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, dispatchWorkgroupsIndirect() {}, end() {} }
    },
    beginRenderPass: () => ({
      setViewport() {}, setScissorRect() {}, setPipeline() {}, setBindGroup() {}, setVertexBuffer() {},
      draw() { directDraws++ },
      drawIndirect() { indirectDraws++ },
      end() {},
    }),
  }
  const target = { size: [1280, 720], allocSize: [1280, 720], color: {}, depth: {}, format: 'rg11b10ufloat' }
  const view = { eye: [0, 5, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }
  pSys.draw(encoder, target, view, [0, 1, 0])
  check(computePipesCreated === 2, `pieces.ts creates 2 async GPU culler compute pipelines (cull + expand, got ${computePipesCreated})`)
  check(computePassesBegun === 2 && indirectDraws === 1 && directDraws === 0, `pieces.ts GPU cull dispatches (${computePassesBegun}) are consumed by 1 drawIndirect call for 32 pieces (indirect=${indirectDraws}, direct=${directDraws})`)
  computePassesBegun = 0; indirectDraws = 0; directDraws = 0
  pSys.gpuIndirectEnabled = false
  pSys.draw(encoder, target, view, [0, 1, 0])
  check(computePassesBegun === 0 && indirectDraws === 0 && directDraws > 0, `disabling gpuIndirectEnabled runs 0 compute passes and falls back to direct draws (compute=${computePassesBegun}, direct=${directDraws})`)
  pSys.destroy()
}

// ── 4. Source hardening guards (pillars-loop, march GTAO, fog, crumbs, lights, water, tier2) ──
console.log('4. Source hardening & dead-work guards')
{
  const read = (rel) => readSource(new URL(`../../../engine/page/${rel}`, import.meta.url), 'utf8')
  const pillarsSrc = read('pillars-loop.ts')
  check(!/\binitVoxelBvh\s*\(/.test(pillarsSrc) && !/\bbuildAndUpload\s*\(/.test(pillarsSrc), 'pillars-loop.ts has no live write-only voxel-bvh build/upload loop')

  const marchSrc = read('march.ts')
  const gtaoBlock = marchSrc.slice(marchSrc.indexOf('function ensureGtaoSize('), marchSrc.indexOf('function ensureHalfGbufTextures('))
  check(gtaoBlock.includes('onSubmittedWorkDone') && gtaoBlock.length > 0 && !/\bgtaoPass\?\.destroy\(\)/.test(gtaoBlock), 'march.ts defers old gtaoPass.destroy() past queue.onSubmittedWorkDone()')
  check(!marchSrc.includes('let hv = normalize(sun + v)'), 'march.ts shadePbrAo guards normalize(sun + v)')
  check(marchSrc.includes('let g2 = dot(grad, grad)'), 'march.ts clayNormal guards zero-gradient normalize')

  const fogSrc = read('fog.ts')
  check(fogSrc.includes('textureDimensions(marched)') && fogSrc.includes('min(rd.y, -1e-4)'), 'fog.ts guards depth dimensions and rd.y == 0 division')

  const crumbsSrc = read('crumbs.ts')
  check(crumbsSrc.includes('exp(-0.65 * dt)') && crumbsSrc.includes('Math.exp(-0.65 * dt)') && !crumbsSrc.includes('1.0 - 0.65 * dt') && !crumbsSrc.includes('1 - 0.65 * dt'), 'crumbs.ts uses frame-rate-independent exp(-0.65 * dt) on GPU and CPU')
  check(!crumbsSrc.includes('let hv = normalize(u.sun - rd)'), 'crumbs.ts evalFs guards normalize(u.sun - rd)')

  const lightsSrc = read('lights.ts')
  check(!lightsSrc.includes('let hv = normalize(L - rd)'), 'lights.ts evalLocalLights guards normalize(L - rd)')

  const waterSrc = read('water.ts')
  check(!waterSrc.includes('let h = normalize(f.sun + look)'), 'water.ts shadeBricks guards normalize(f.sun + look)')

  const tier2Src = readSource(new URL('../places/sf/main/tier2.ts', import.meta.url), 'utf8')
  const obsBlock = tier2Src.slice(tier2Src.indexOf('const observeNpcFolk'), tier2Src.indexOf('const lively ='))
  check(!/\breturn\s+list\.map\s*\(/.test(obsBlock), 'tier2.ts observeNpcFolk avoids per-frame list.map() allocation when shotFolkSeeds.size > 0')
}

console.log(failures.length ? `\nw1-renderer-hardening: ${failures.length} failed` : '\nw1-renderer-hardening: ok')
process.exit(failures.length ? 1 : 0)
