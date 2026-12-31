// Headless behavioral regression checks for Wave 2 Batch 2B render-pass & far-city perf (#1181, #1182).
// Exercises glow.ts, env-probe.ts, gtao.ts, far.ts, froxel-fog.ts, puffs.ts, combat-tools.ts, and march-shade.ts
// against a mock GPUDevice (no Chrome / WebGPU adapter required) to verify:
//   1. glow.ts folds RCAS + rain into 1 swapchain pass with 0 steady-state bind-group allocations (plain, RCAS, rain, look, motion blur, DoF).
//   2. env-probe.ts prefilters mips in 1 compute pass, 0 copies, with rolling single-face updates for mips >= 32px.
//   3. gtao.ts visInput mode reads vis0/vis1 directly with 0 render passes and 0 steady-state bind-group allocations.
//   4. puffs.ts + combat-tools.ts + froxel-fog.ts record into a single shared colour-only render pass.
//   5. far.ts configures Early-Z boundary depth prepass (writeMask:0, greater) + zero-discard equal colour pass + velocity MRT.
//   6. march-shade.ts folds volumetric cloud sky compositing behind USE_VOL_CLOUDS with cached WeakMap bind groups.
//   7. portal.ts writes (2.0, 2.0) no-history TAA velocity sentinel to @location(1) when sceneVelocity is bound,
//      and frame-scene.ts / realms-making.ts wire sceneVelocity into portalDraw (#1181).
//
//   node games/voxels-world/test/render-pass-perf.mjs
import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mock } from 'node:test'
import { stripWgslComments } from '../../../engine/perf/sass-analyze.ts'
import { readSource } from '../../../engine/test/lib/page-source.ts'

const ts = createRequire(new URL('../../../engine/package.json', import.meta.url))('typescript')

// Polyfill WebGPU flag globals and browser location for Node headless mock-device runs.
globalThis.location ??= { href: 'http://127.0.0.1/', search: '' }
globalThis.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 }
globalThis.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
globalThis.GPUColorWrite ??= { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 }

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

function createMockDevice() {
  let bindGroupCreates = 0
  let copyTexCalls = 0
  const renderPipelines = []
  const computePipelines = []
  const shaderModules = []
  const makeView = (label = 'view') => ({ __view: true, label })
  const makeTexture = (desc) => ({
    label: desc?.label ?? '',
    size: desc?.size ?? [1, 1, 1],
    format: desc?.format ?? 'rgba16float',
    createView: (vd) => makeView(`${desc?.label ?? 'tex'}:${vd?.baseMipLevel ?? 0}`),
    destroy() {},
  })
  const makeEncoder = () => {
    const renderPasses = []
    const computePasses = []
    return {
      renderPasses,
      computePasses,
      beginRenderPass(desc) {
        const rec = { label: desc?.label ?? '', colors: desc?.colorAttachments ?? [], depth: desc?.depthStencilAttachment ?? null, pipelines: [], groups: [], viewport: null, draws: 0 }
        renderPasses.push(rec)
        return {
          setViewport(x, y, w, h) { rec.viewport = [w, h] },
          setScissorRect() {},
          setPipeline(p) { rec.pipelines.push(p) },
          setBindGroup(i, g) { rec.groups[i] = g },
          setVertexBuffer() {},
          setIndexBuffer() {},
          draw() { rec.draws++ },
          drawIndexed() { rec.draws++ },
          drawIndirect() { rec.draws++ },
          end() {},
        }
      },
      beginComputePass(desc) {
        const rec = { label: desc?.label ?? '', pipelines: [], dispatches: [] }
        computePasses.push(rec)
        return {
          setPipeline(p) { rec.pipelines.push(p) },
          setBindGroup() {},
          dispatchWorkgroups(x, y = 1, z = 1) { rec.dispatches.push([x, y, z]) },
          dispatchWorkgroupsIndirect() { rec.dispatches.push(['indirect']) },
          end() {},
        }
      },
      clearBuffer() {},
      copyBufferToBuffer() {},
      copyTextureToTexture() { copyTexCalls++ },
      finish() { return {} },
    }
  }
  const device = {
    features: new Set(),
    limits: { maxBufferSize: 256 * 1024 * 1024, maxStorageBufferBindingSize: 128 * 1024 * 1024, minUniformBufferOffsetAlignment: 256 },
    createShaderModule(d) {
      const m = { label: d?.label ?? '', __code: d?.code ?? '', getCompilationInfo: async () => ({ messages: [] }) }
      shaderModules.push(m)
      return m
    },
    createBindGroupLayout(d) { return { label: d?.label ?? '', entries: d?.entries ?? [] } },
    createPipelineLayout(d) { return { bindGroupLayouts: d?.bindGroupLayouts ?? [] } },
    createBuffer(d) {
      const buf = new ArrayBuffer(d?.size ?? 64)
      return { label: d?.label ?? '', size: d?.size ?? 0, getMappedRange: () => buf, unmap() {}, destroy() {} }
    },
    createTexture: makeTexture,
    createSampler(d) { return { label: d?.label ?? '' } },
    createBindGroup(d) { bindGroupCreates++; return { label: d?.label ?? '', entries: d?.entries ?? [] } },
    createRenderPipeline(d) {
      const p = { label: d?.label ?? '', desc: d, getBindGroupLayout: () => ({}) }
      renderPipelines.push(p)
      return p
    },
    async createRenderPipelineAsync(d) { return device.createRenderPipeline(d) },
    createComputePipeline(d) {
      const p = { label: d?.label ?? '', desc: d, getBindGroupLayout: () => ({}) }
      computePipelines.push(p)
      return p
    },
    async createComputePipelineAsync(d) { return device.createComputePipeline(d) },
    createCommandEncoder: makeEncoder,
    queue: { writeBuffer() {}, writeTexture() {}, submit() {}, onSubmittedWorkDone: async () => {} },
    get bindGroupCreates() { return bindGroupCreates },
    resetCounters() { bindGroupCreates = 0; copyTexCalls = 0 },
    get copyTexCalls() { return copyTexCalls },
    renderPipelines,
    computePipelines,
    shaderModules,
    makeView,
    makeEncoder,
  }
  return device
}

// ── 1. glow.ts: folded RCAS + rain, 1 swapchain pass, 0 steady-state bind-group allocs ─────────────────────────────
console.log('1. glow.ts folded RCAS + rain & bind-group caching (#1182)')
{
  const dev = createMockDevice()
  const { glow } = await import('../../../engine/page/glow.ts')
  const g = await glow({ device: dev, format: 'bgra8unorm', sceneFormat: 'rgba16float', canF16: false })
  await g.warmLook()
  const colorTex = dev.createTexture({ label: 'scene-color', size: [1280, 720, 1] })
  const colorView = colorTex.createView()
  const swapView = dev.makeView('swapchain')
  const velView = dev.makeView('velocity')
  const depthView = dev.makeView('depth')
  const vis0View = dev.makeView('vis0')
  const vis1View = dev.makeView('vis1')
  const auxView = dev.makeView('surfaceAux')
  const src = { texture: colorTex, color: colorView, size: [1280, 720], allocSize: [1280, 720] }

  // Begin with neither variant cached and hold the lens compilation open.
  // The matching rain-only variant should still be requested and used.
  const compile = dev.createRenderPipelineAsync
  let finishScope
  dev.createRenderPipelineAsync = desc => desc.fragment.constants?.SCOPE
    ? new Promise(resolve => { finishScope = () => resolve(compile(desc)) }) : compile(desc)
  const cold = enc => g(enc, src, swapView, 0.5, 1, [1, 1], 0, [1, 1, 1], 0, 0, null, depthView, null, null, 1, 1, 0, 0, src.size)
  cold(dev.makeEncoder())
  await new Promise(resolve => setTimeout(resolve, 0))
  const delayed = dev.makeEncoder()
  cold(delayed)
  const fallback = delayed.renderPasses.at(-1).pipelines[0].desc.fragment.constants
  check(fallback.RAIN === 1 && fallback.SCOPE === 0, 'rain compiles independently while a cold scope variant is pending')
  dev.createRenderPipelineAsync = compile
  finishScope()

  // Warmup draw triggers async rain variant with 0 sync compiles; next frame after settle uses RCAS=1, RAIN=1.
  g(dev.makeEncoder(), src, swapView, 0.5, 1, [1, 1], 0, [1, 1, 1], 0, 0, null, depthView, null, null, 1, 1, 0, 0.65)
  await new Promise((r) => setTimeout(r, 10))
  const encWarm = dev.makeEncoder()
  g(encWarm, src, swapView, 0.5, 1.016, [1, 1], 0, [1, 1, 1], 0, 0, null, depthView, null, null, 1, 1, 0, 0.65)
  const swapPassesWarm = encWarm.renderPasses.filter((p) => p.colors.some((c) => c.view === swapView))
  check(swapPassesWarm.length === 1, `RCAS + rain draws in 1 swapchain render pass (got ${swapPassesWarm.length})`)
  const lastPipe = swapPassesWarm[0]?.pipelines[0]
  check(
    lastPipe?.desc?.fragment?.constants?.RCAS === 1 && lastPipe?.desc?.fragment?.constants?.RAIN === 1,
    `RCAS + rain activates override constants RCAS=1, RAIN=1 (got ${JSON.stringify(lastPipe?.desc?.fragment?.constants)})`,
  )

  // Steady-state frames across plain, RCAS, rain, and RCAS+rain: 0 bind-group creations.
  dev.resetCounters()
  for (let i = 0; i < 6; i++) {
    const enc = dev.makeEncoder()
    g(enc, src, swapView, i >= 3 ? 0.4 : 0, 2 + i * 0.016, [1, 1], 0, [1, 1, 1], 0, 0, null, depthView, null, null, 1, 1, 0, i % 2 === 0 ? 0.7 : 0)
    const sp = enc.renderPasses.filter((p) => p.colors.some((c) => c.view === swapView))
    if (sp.length !== 1) failures.push(`glow steady frame ${i} had ${sp.length} swapchain passes`)
  }
  check(dev.bindGroupCreates === 0, `6 steady-state glow frames (plain/RCAS/rain) create 0 bind groups (got ${dev.bindGroupCreates})`)

  // Scope optics should change sampling in the same composite, with one
  // cached binding for each resolved color and scene depth pair.
  const scoped = enc => g(enc, src, swapView, 0.5, 2, [1, 1], 0, [1, 1, 1], 0, 0, null, depthView, null, null, 1, 1, 0, 0.65, src.size)
  const firstScope = dev.makeEncoder()
  scoped(firstScope)
  check(firstScope.renderPasses.at(-1).pipelines[0] === lastPipe, 'first scope frame keeps rain and sharpening during async compilation')
  await new Promise(resolve => setTimeout(resolve, 0))
  dev.resetCounters()
  const scopeEnc = dev.makeEncoder()
  scoped(scopeEnc)
  const scopePass = scopeEnc.renderPasses.filter(p => p.colors.some(c => c.view === swapView))
  check(scopePass.length === 1 && scopeEnc.renderPasses.length === encWarm.renderPasses.length &&
    scopePass[0].pipelines[0].desc.fragment.constants.SCOPE === 1 && dev.bindGroupCreates === 0,
    'scope with rain and sharpening reuses bindings and adds no render pass')

  const equip = dev.makeEncoder()
  g(equip, src, swapView, 0, 2, [1, 1], 0, [1, 1, 1], 0, 0, null, null, null, null, 1, 1, 0, 0, 'warm')
  await new Promise(resolve => setTimeout(resolve, 0))
  const ready = dev.makeEncoder()
  g(ready, src, swapView, 0, 2, [1, 1], 0, [1, 1, 1], 0, 0, null, depthView, null, null, 1, 1, 0, 0, src.size)
  check(!equip.renderPasses.at(-1).pipelines[0].desc.fragment.constants.SCOPE &&
    ready.renderPasses.at(-1).pipelines[0].desc.fragment.constants.SCOPE === 1,
    'equip precompiles the lens and leaves the unscoped picture alone')

  // A transient portal fallback failure must retry even if the lens pipeline
  // is still compiling. Hold that request open across the next two frames.
  const portal = { view: dev.makeView('mask'), uvMax: [1, 1], uvClamp: [1, 1] }
  const drawPortal = () => {
    const enc = dev.makeEncoder()
    g(enc, src, swapView, 0.5, 2, [1, 1], 0, [1, 1, 1], 0, 0, null, depthView, portal, null, 1, 1, 0, 0.65, src.size)
    return enc.renderPasses.at(-1).pipelines[0].desc.fragment
  }
  const transient = new Error('initial portal fallback failure')
  let attempts = 0, scopeAttempts = 0, finishPortal
  dev.createRenderPipelineAsync = desc => {
    const { entryPoint, constants } = desc.fragment
    if (entryPoint === 'lastPortal' && constants.RAIN) {
      if (constants.SCOPE) {
        scopeAttempts++
        return new Promise(resolve => { finishPortal = () => resolve(compile(desc)) })
      }
      attempts++
      if (attempts === 1) return Promise.reject(transient)
    }
    return compile(desc)
  }
  const logged = mock.method(console, 'error', () => {})
  try {
    drawPortal()
    await new Promise(resolve => setTimeout(resolve, 0))
  } finally { logged.mock.restore() }
  check(logged.mock.callCount() === 1 && logged.mock.calls[0].arguments.includes(transient), 'portal reports the failed fallback')
  drawPortal()
  await new Promise(resolve => setTimeout(resolve, 0))
  const recovered = drawPortal()
  check(attempts === 2 && scopeAttempts === 1 && recovered.entryPoint === 'lastPortal' && recovered.constants.RAIN && recovered.constants.RCAS &&
    !recovered.constants.SCOPE, 'portal mask, rain and sharpening recover while scope compilation is pending')
  dev.createRenderPipelineAsync = compile
  finishPortal()
  await new Promise(resolve => setTimeout(resolve, 0))
  const scopedPortal = drawPortal()
  check(scopedPortal.entryPoint === 'lastPortal' && scopedPortal.constants.SCOPE, 'portal uses the scope variant once ready')

  // Look composite + motion blur + DoF: warm once, then steady-state creates 0 bind groups and 1 swapchain pass.
  const look = {
    theme: 'comic',
    motionBlur: 0.6,
    dof: { enabled: true, focusDepth: 80, aperture: 2.8, anamorphicRatio: 1.4, bokehBoost: 1.6 },
    buffers: { depth: depthView, velocity: velView, vis0: vis0View, vis1: vis1View, surfaceAux: auxView, size: [1280, 720], allocSize: [1280, 720] },
  }
  const encLook = dev.makeEncoder()
  g(encLook, src, swapView, 0.4, 5, [1, 1], 0, [1, 1, 1], 0, 0, null, depthView, null, look, 1, 1, 0, 0.5)
  const dofRan = [...encLook.renderPasses, ...encLook.computePasses].some((p) => /dof/i.test(p.label) || p.pipelines.some((q) => /dof/i.test(q.label)))
  check(dofRan, `the look fixture records depth-of-field work (passes: ${[...encLook.renderPasses, ...encLook.computePasses].map((p) => p.label).join(', ')})`)
  dev.resetCounters()
  for (let i = 0; i < 4; i++) {
    const enc = dev.makeEncoder()
    g(enc, src, swapView, 0.4, 6 + i * 0.016, [1, 1], 0, [1, 1, 1], 0, 0, null, depthView, null, look, 1, 1, 0, 0.5)
    const sp = enc.renderPasses.filter((p) => p.colors.some((c) => c.view === swapView))
    if (sp.length !== 1) failures.push(`glow look+mb+dof frame ${i} had ${sp.length} swapchain passes`)
  }
  check(dev.bindGroupCreates === 0, `4 steady-state look + motion-blur + DoF frames create 0 bind groups (got ${dev.bindGroupCreates})`)
  g.destroy()
}

// ── 2. env-probe.ts: 1-pass 0-copy prefilter + rolling face count for mips >= 32px ───────────────────────────────
console.log('\n2. env-probe.ts 1-pass 0-copy + rolling face prefilter (#1182)')
{
  const { createEnvProbe, envProbePrefilterFaces } = await import('../../../engine/page/env-probe.ts')
  check(
    envProbePrefilterFaces(64, 1) === 1 && envProbePrefilterFaces(32, 1) === 1 && envProbePrefilterFaces(16, 1) === 6 && envProbePrefilterFaces(8, 1) === 6,
    'envProbePrefilterFaces(dstSize, 1) returns 1 for mips >= 32px and 6 for mips <= 16px',
  )
  check(
    envProbePrefilterFaces(64, 6) === 6 && envProbePrefilterFaces(32, 6) === 6,
    'envProbePrefilterFaces(dstSize, 6) returns 6 on warmup/snap frames',
  )

  for (const size of [64, 128]) {
    const dev = createMockDevice()
    const probe = await createEnvProbe(dev, { size, facesPerFrame: 1 })
    const warmPlan = probe.plan({ worldPos: [0, 20, 0], anchor: [0, 0, 0], fineScale: 1, cameraCut: false, sunDir: [0.5, 0.7, 0.5], day: 1, fog: 0, rain: 0, cloud: 0 })
    const encWarm = dev.makeEncoder()
    probe.prefilterMips(encWarm, warmPlan.faceCount)
    const warmDispatches = encWarm.computePasses[0]?.dispatches ?? []
    check(
      encWarm.computePasses.length === 1 && dev.copyTexCalls === 0 && warmDispatches.every((d) => d[2] === 6),
      `size=${size} warmup prefilter uses 1 compute pass, 0 copies, z=6 on all ${warmDispatches.length} mips`,
    )

    const rollPlan = probe.plan({ worldPos: [1, 20, 0], anchor: [0, 0, 0], fineScale: 1, cameraCut: false, sunDir: [0.5, 0.7, 0.5], day: 1, fog: 0, rain: 0, cloud: 0 })
    const encRoll = dev.makeEncoder()
    probe.prefilterMips(encRoll, rollPlan.faceCount)
    const rollDispatches = encRoll.computePasses[0]?.dispatches ?? []
    const expectedLarge = size === 128 ? 2 : 1
    const actualSingle = rollDispatches.filter((d) => d[2] === 1).length
    const actualAll = rollDispatches.filter((d) => d[2] === 6).length
    check(
      encRoll.computePasses.length === 1 && dev.copyTexCalls === 0 && actualSingle === expectedLarge && actualAll === rollDispatches.length - expectedLarge,
      `size=${size} rolling prefilter uses 1 compute pass, 0 copies, z=1 on ${actualSingle} large mip(s) and z=6 on ${actualAll} small mips`,
    )
    probe.destroy()
  }
}

// ── 3. gtao.ts: direct vis0/vis1 compute path (0 render passes, 0 steady-state bind-group allocs) ────────────────
console.log('\n3. gtao.ts vis-direct compute path (#1182)')
{
  const dev = createMockDevice()
  const { createGtao } = await import('../../../engine/page/gtao.ts')
  const gtao = await createGtao(dev, [320, 180], { halfRes: true, temporal: true, visInput: true })
  check(
    dev.computePipelines.length === 4 && dev.renderPipelines.length === 0,
    `createGtao(visInput:true) compiles 4 compute pipelines and 0 render pipelines (got ${dev.computePipelines.length} compute, ${dev.renderPipelines.length} render)`,
  )
  check(
    dev.shaderModules.some((m) => m.label === 'gtao-prefilter-vis' && m.__code.includes('vis1Tex: texture_2d<f32>'))
    && dev.shaderModules.some((m) => m.label === 'gtao-horizon-vis' && m.__code.includes('vis0Tex: texture_2d<u32>'))
    && dev.shaderModules.some((m) => m.label === 'gtao-denoise-vis' && m.__code.includes('visSurfTag(')),
    'visInput GTAO shaders bind vis1Tex (f32) + vis0Tex (u32) and compute visSurfTag directly',
  )
  const vis0 = dev.makeView('vis0')
  const vis1 = dev.makeView('vis1')
  const opts = {
    vis0,
    vis1,
    renderSize: [320, 180],
    allocSize: [320, 180],
    projParams: { tanHalfFovY: 0.55, aspect: 16 / 9, right: [1, 0, 0], up: [0, 1, 0], forward: [0, 0, 1] },
    halfRes: true,
    surfTagInNormalAlpha: true,
  }
  const enc0 = dev.makeEncoder()
  gtao.dispatch(enc0, opts)
  check(enc0.renderPasses.length === 0 && enc0.computePasses.length === 4, `visInput dispatch runs 0 render passes and 4 compute passes (got ${enc0.renderPasses.length} render, ${enc0.computePasses.length} compute)`)
  dev.resetCounters()
  for (let i = 0; i < 4; i++) {
    const enc = dev.makeEncoder()
    gtao.dispatch(enc, { ...opts, frameIndex: i + 1 })
  }
  check(dev.bindGroupCreates === 0, `4 steady-state visInput GTAO frames create 0 bind groups (got ${dev.bindGroupCreates})`)
  gtao.destroy()
}

// ── 4. puffs.ts + combat-tools.ts + froxel-fog.ts merged post-overlays-color pass ───────────────────────────────
console.log('\n4. merged post-overlays-color pass (puffs + combat-tools + froxel-fog, #1182)')
{
  const dev = createMockDevice()
  const { puffs } = await import('../../../engine/page/puffs.ts')
  const { createFroxelFog } = await import('../../../engine/page/froxel-fog.ts')
  const smoke = await puffs(dev, 'rg11b10ufloat')
  const froxel = await createFroxelFog(dev, { width: 32, height: 18, depth: 16 })
  smoke.dust([0, 5, 120], 4, 3, [0.5, 0.5, 0.5])
  smoke.step(0.016)
  const to = { color: dev.makeView('hdr'), depth: dev.makeView('depth'), size: [640, 360], allocSize: [640, 360], format: 'rg11b10ufloat' }
  const view = { eye: [0, 5, 0], forward: [0, 0, 1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.55 }
  const enc = dev.makeEncoder()
  froxel.update(enc, { view, aspect: 16 / 9, depth: to.depth })
  const hasSmoke = smoke.prepare(enc, to, view)
  const hasFroxel = froxel.prepareApply(enc, { target: to.color, format: to.format, depth: to.depth, viewportSize: to.size })
  check(hasSmoke && hasFroxel, `smoke.prepare (${hasSmoke}) and froxel.prepareApply (${hasFroxel}) ready before opening render pass`)
  const pass = enc.beginRenderPass({ label: 'post-overlays-color', colorAttachments: [{ view: to.color, loadOp: 'load', storeOp: 'store' }] })
  pass.setViewport(0, 0, to.size[0], to.size[1], 0, 1)
  pass.setScissorRect(0, 0, to.size[0], to.size[1])
  smoke.record(pass)
  froxel.recordApply(pass)
  pass.end()
  check(
    enc.renderPasses.length === 1 && enc.renderPasses[0].label === 'post-overlays-color' && enc.renderPasses[0].draws === 2,
    `puffs + froxel-fog record into 1 shared render pass with 2 draws (passes=${enc.renderPasses.length}, draws=${enc.renderPasses[0]?.draws})`,
  )
  froxel.destroy()
}

// ── 4b. Smoke that fills the view is drawn small (#1878): a blast at the player's feet took 95 ms of a 33 ms frame ──
console.log('\n4b. what a blast\'s smoke fills (#1878)')
{
  const dev = createMockDevice()
  const { puffs } = await import('../../../engine/page/puffs.ts')
  const realRandom = Math.random
  let seed = 1878
  Math.random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2 ** 32 }
  const smoke = await puffs(dev, 'rg11b10ufloat')
  const size = [740, 416], to = { color: dev.makeView('hdr'), depth: dev.makeView('depth'), size, allocSize: [924, 520], format: 'rg11b10ufloat' }
  const pitch = -0.6, view = { eye: [0, 17, 0], forward: [0, Math.sin(pitch), -Math.cos(pitch)], right: [1, 0, 0], up: [0, Math.cos(pitch), Math.sin(pitch)], tanHalf: 0.7 }
  const flames = Array.from({ length: 12 }, (_, i) => [(i % 4 - 1.5) * 8, -4, -20 + (i / 4 | 0) * 8])
  smoke.blast([0, 0, -12], 12)
  let most = 0, deepest = 0, turns = 0, was = 1, passes = 0, wrong = null
  const steps = new Set()
  /** What the passes of a frame really filled: the puffs' deepness times the share of the picture their viewport is. */
  const frameOf = () => {
    const enc = dev.makeEncoder(), shown = smoke.prepare(enc, to, view), { layers, step } = smoke.cover
    const made = enc.renderPasses.length, pass = enc.beginRenderPass({ label: 'post-puffs' })
    pass.setViewport(0, 0, size[0], size[1], 0, 1)
    smoke.record(pass)
    const labels = (p) => p.pipelines.map((x) => x.label)
    const soft = enc.renderPasses.filter((p) => labels(p).some((l) => /^(puffs|puffs-react|puffs-half|billows-.*)$/.test(l)))
    const share = Math.max(0, ...soft.map((p) => p.viewport[0] * p.viewport[1] / (size[0] * size[1])))
    const last = enc.renderPasses.at(-1)
    if (shown && step > 1) {
      const shrunk = enc.renderPasses.findIndex((p) => labels(p).includes('puffs-shrink')), into = enc.renderPasses[shrunk]
      const spreads = labels(last).join() === 'puffs-spread' && last.draws === 1 && last.groups[1]?.entries[0]?.resource === into?.colors[0]?.view && last.groups[1]?.entries[1]?.resource === into?.depth?.view
      const order = soft.every((p) => enc.renderPasses.indexOf(p) > shrunk && p.colors[0]?.view === into?.colors[0].view)
      if (shrunk < 0 || !spreads || !order || !soft.length) wrong ??= `1/${step}: ${enc.renderPasses.map((p) => labels(p).join('+') || p.label).join(' > ')}`
    }
    return { layers, step, share, made }
  }
  for (let frame = 0; frame < 45 * 30; frame++) {
    if (frame < 12 * 30) for (const at of flames) smoke.flame(at, 1 / 30)
    smoke.step(1 / 30)
    const { layers, step, share, made } = frameOf()
    if (step !== was) { turns++; was = step }
    steps.add(step)
    deepest = Math.max(deepest, layers)
    most = Math.max(most, layers * share)
    passes = Math.max(passes, made)
  }
  // (A whole picture of it is about 1.3 ms on Intel UHD 770 at this size, so six are a quarter of a 33 ms frame.)
  check(deepest > 12 && most <= 6, `smoke ${deepest.toFixed(0)} deep fills at most ${most.toFixed(1)} pictures a frame (6 allowed)`)
  check(steps.has(4) && turns <= 8, `its size steps ${turns} times in 45 s (sizes 1/${[...steps].join(', 1/')}), not to and fro`)
  // (The flame tongues at full size, then three small: the scene's depth, the billows, the puffs.)
  check(passes <= 4 && !wrong, `it takes ${passes} passes at most: the scene's depth made small, the smoke into it, and it put back over the scene${wrong ? ` (${wrong})` : ''}`)

  // How deep it is, is this frame's own: not what stands beside or behind the view, nor the last frame's.
  const only = async (...blasts) => { const s = await puffs(dev, 'rg11b10ufloat'); for (const at of blasts) s.billows.spawnBlast(at, 12); for (let i = 0; i < 60; i++) s.step(1 / 30); return s }
  const ahead = { eye: [0, 0, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }
  const beside = await only([500, 0, -1], [0, 0, 600])
  beside.prepare(dev.makeEncoder(), to, ahead)
  check(beside.cover.layers === 0 && beside.cover.step === 1, `a blast beside the view and one behind it count for nothing (${beside.cover.layers.toFixed(1)} layers, 1/${beside.cover.step})`)
  const cut = await only([0, 0, -900])
  cut.prepare(dev.makeEncoder(), to, ahead)
  const before = cut.cover.step
  const inside = { ...ahead, eye: [0, 20, -880] }
  cut.prepare(dev.makeEncoder(), to, inside)
  const first = cut.cover
  cut.prepare(dev.makeEncoder(), to, inside)
  check(before === 1 && first.step > 1 && first.step === cut.cover.step && first.layers === cut.cover.layers, `a cut into a blast is drawn small from its first frame (1/${before}, then 1/${first.step} at ${first.layers.toFixed(1)} layers)`)
  // A blast just gone off behind the eye is small yet: the eye is in none of it. And clearing forgets the size it was drawn at.
  const young = await puffs(dev, 'rg11b10ufloat')
  young.billows.spawnBlast([0, 0, 14], 24)
  young.step(1 / 30)
  young.prepare(dev.makeEncoder(), to, ahead)
  check(young.cover.layers < 1 && young.cover.step === 1, `nor does one that has just gone off right behind it (${young.cover.layers.toFixed(1)} layers, 1/${young.cover.step})`)
  cut.clear()
  check(cut.cover.step === 1 && cut.cover.layers === 0, `clearing the smoke forgets how small it was drawn (1/${cut.cover.step})`)
  Math.random = realRandom
}

// ── 5. far.ts Early-Z boundary depth prepass + zero-discard equal colour pass + velocity MRT (#1181) ─────────────
console.log('\n5. far.ts Early-Z pipeline states & velocity MRT (#1181)')
{
  const dev = createMockDevice()
  const { far } = await import('../../../engine/page/far.ts')
  const fakeMarch = { globals: {}, shadeExtra: {}, lights: 0, neonLights: [], screen: { portal: false, up: 0 } }
  const fakeListing = { size: 5000, bands: [1000], lods: [0], tiles: { '100_130': [{ path: '0/100_130.far', bytes: 100 }] } }
  const f = await far(dev, 'rg11b10ufloat', () => fakeMarch, 'http://127.0.0.1/releases/test/manifest.json', fakeListing)
  f.warmSecondary?.()
  await new Promise((r) => setTimeout(r, 25))
  const byLabel = (lbl) => dev.renderPipelines.find((p) => p.label === lbl)?.desc
  const bDepth = byLabel('far fsBoundaryDepth')
  const bDepthVel = byLabel('far fsBoundaryDepthVel')
  const bColor = byLabel('far fs')
  const bColorVel = byLabel('far fsVel')
  const opq = byLabel('far fsOpaque')
  const opqVel = byLabel('far fsOpaqueVel')
  check(
    bDepth?.depthStencil?.depthCompare === 'greater' && bDepth?.depthStencil?.depthWriteEnabled === true && bDepth?.fragment?.targets?.[0]?.writeMask === 0,
    'far fsBoundaryDepth writes depth only (greater, depthWriteEnabled=true, writeMask=0)',
  )
  check(
    bColor?.depthStencil?.depthCompare === 'equal' && bColor?.depthStencil?.depthWriteEnabled === false,
    'far fs shades surviving boundary pixels with depthCompare=equal and depthWriteEnabled=false',
  )
  check(
    bDepthVel?.fragment?.targets?.length === 2 && bDepthVel?.fragment?.targets?.[1]?.format === 'rg16float' && bDepthVel?.fragment?.targets?.[1]?.writeMask === 0,
    'far fsBoundaryDepthVel matches 2-MRT layout with writeMask=0 on color and velocity',
  )
  check(
    bColorVel?.depthStencil?.depthCompare === 'equal' && bColorVel?.fragment?.targets?.length === 2 && bColorVel?.fragment?.targets?.[1]?.format === 'rg16float',
    'far fsVel writes color + rg16float velocity MRT on depthCompare=equal',
  )
  check(
    opq?.depthStencil?.depthCompare === 'greater' && opq?.depthStencil?.depthWriteEnabled === true && opqVel?.fragment?.targets?.length === 2,
    'far fsOpaque / fsOpaqueVel use Early-Z greater depth write with optional rg16float velocity MRT',
  )
}

// ── 6. Volumetric clouds folded into march-shade.ts + zero per-frame alloc guards (#1182) ────────────────────────
console.log('\n6. volumetric clouds fold & zero per-frame alloc guards (#1182)')
{
  const vcSrc = readFileSync(new URL('../../../engine/page/volumetric-clouds.ts', import.meta.url), 'utf8')
  const shadeSrc = readSource(new URL('../../../engine/page/march-shade.ts', import.meta.url), 'utf8')
  const marchSrc = readSource(new URL('../../../engine/page/march.ts', import.meta.url), 'utf8')
  const wheelsSrc = readFileSync(new URL('../../../engine/page/wheels.ts', import.meta.url), 'utf8')
  const waterSrc = readFileSync(new URL('../../../engine/page/water.ts', import.meta.url), 'utf8')
  const letterSrc = readFileSync(new URL('../../../engine/page/letterlight.ts', import.meta.url), 'utf8')
  check(
    /fn compositeVolumetricCloudsSky\(/.test(vcSrc)
    && /override USE_VOL_CLOUDS: bool = false;/.test(shadeSrc)
    && /shadeBind3Cache = new WeakMap/.test(marchSrc),
    'volumetric clouds composite helper is folded into march-shade.ts with WeakMap-cached @group(3) bind groups',
  )
  check(
    !/uniformData\.set\(\[/.test(wheelsSrc)
    && !/f\.set\(\[view\.eye/.test(waterSrc)
    && !/const data = new Float32Array\(\(2 \+ 2 \* LIT_LETTERS\) \* 4\)/.test(letterSrc)
    && !/const f = new Float32Array\(16 \+ 4 \* LIT_LETTERS\)/.test(letterSrc),
    'wheels.ts, water.ts, and letterlight.ts avoid per-frame typed-array and .set([...]) allocations',
  )
}

// ── 7. portal.ts TAA velocity MRT & frame-scene.ts wiring (#1181) ──────────────────────────────────────────────
console.log('\n7. portal.ts TAA velocity MRT & frame-scene.ts wiring (#1181)')
{
  const dev = createMockDevice()
  const { portal } = await import('../../../engine/page/portal.ts')
  const prevRaf = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 5)
  try {
    const fakeWorld = {
      levels: [{ whole: { low: [0, 0, 0], high: [10, 10, 10] }, grid: [10, 10, 10] }],
      stats: { made: 1, wanted: 0, stale: 0, poolUsed: 0 },
      moved: [],
      swap() {},
      update() {},
      nearlyWhole: () => true,
      trade() {},
      edit() {},
      poolBuffer: { size: 0 },
      topBuffer: { size: 0 },
    }
    const fakeMarch = { sun: { age() {}, undrawn: 0, trade() {} }, tend() {}, draw() {}, rebind() {}, rain: 0 }
    const p = await portal({
      gpu: { device: dev, format: 'bgra8unorm', sceneFormat: 'rgba16float', canF16: false },
      far: { me: 'me', ready: async () => ({ look: {} }), held: () => [], release() {}, onheld: null },
      realms: { here: 'home', selected: 'other', step: async () => ({}) },
      world: fakeWorld,
      march: fakeMarch,
      make: () => fakeWorld,
      marcher: async () => fakeMarch,
      people: async () => ({ from: [], draw() {}, drawn: { people: 0 } }),
      residents: () => () => [],
      light() {},
      pause() {},
      pose: { x: 0, y: 2, z: 0, yaw: 0, pitch: 0 },
      feet: () => null,
      riding: () => 'behind',
      kind: () => 0,
      ground: () => 0,
      began: { x: 0, y: 2, z: 0, yaw: 0, pitch: 0 },
      notice() {},
    })
    const portalMod = dev.shaderModules.find((m) => m.label === 'portal')
    const pipeBase = dev.renderPipelines.find((q) => q.label === 'portal')?.desc
    const pipeVel = dev.renderPipelines.find((q) => q.label === 'portal-vel')?.desc
    check(
      Boolean(portalMod)
      && /struct\s+PaneVelOut\s*\{[\s\S]*@location\(0\)[\s\S]*@location\(1\)\s+vel:\s*vec2f/.test(portalMod.__code)
      && /@fragment\s+fn\s+fsVel\([\s\S]*vec2f\(2\.0,\s*2\.0\)/.test(portalMod.__code),
      'portal.ts shader declares PaneVelOut and fsVel returning (2.0, 2.0) velocity sentinel to @location(1)',
    )
    check(
      pipeBase?.layout !== 'auto'
      && pipeBase?.layout === pipeVel?.layout
      && pipeBase?.fragment?.targets?.length === 1
      && pipeVel?.fragment?.entryPoint === 'fsVel'
      && pipeVel?.fragment?.targets?.length === 2
      && pipeVel?.fragment?.targets?.[1]?.format === 'rg16float',
      'portal creates shared-layout single-target (portal) and 2-MRT rg16float (portal-vel) pipelines',
    )

    const g = { at: [0, 20, -40], yaw: 0, size: [30, 40], to: [0, 20, -40] }
    await p.open('other', g, true)
    const view = { eye: [0, 20, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.55 }
    const colorView = dev.makeView('scene-color')
    const depthView = dev.makeView('scene-depth')
    const velView = dev.makeView('scene-velocity')
    const to = { color: colorView, depth: depthView, size: [640, 360], allocSize: [640, 360] }

    const encNoVel = dev.makeEncoder()
    p.draw(encNoVel, to, view, 0, 1.0, undefined, null)
    const passNoVel = encNoVel.renderPasses.find((rp) => rp.label === 'portal')
    check(
      passNoVel?.colors?.length === 1 && passNoVel?.pipelines?.[0]?.label === 'portal',
      `portal.draw(..., null) uses 1-target pass + portal pipeline (colors=${passNoVel?.colors?.length}, pipe=${passNoVel?.pipelines?.[0]?.label})`,
    )

    const encVel = dev.makeEncoder()
    p.draw(encVel, to, view, 0, 1.016, undefined, velView)
    const passVel = encVel.renderPasses.find((rp) => rp.label === 'portal')
    check(
      passVel?.colors?.length === 2 && passVel?.colors?.[1]?.view === velView && passVel?.pipelines?.[0]?.label === 'portal-vel',
      `portal.draw(..., sceneVelocity) binds velocity MRT + portal-vel pipeline (colors=${passVel?.colors?.length}, pipe=${passVel?.pipelines?.[0]?.label})`,
    )
  } finally {
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame
    else globalThis.requestAnimationFrame = prevRaf
  }

  const sceneSrc = readFileSync(new URL('../places/sf/main/frame-scene.ts', import.meta.url), 'utf8')
  const realmsSrc = readFileSync(new URL('../places/sf/main/realms-making.ts', import.meta.url), 'utf8')
  check(
    /portalDraw\?\.\(encoder,\s*to,\s*v,\s*seconds,\s*timed\s*\?\s*portalTimingScratch\s*:\s*undefined,\s*sceneVelocity\)/.test(sceneSrc)
    && /gate\.draw\(encoder,\s*to,\s*v,\s*getFlags\(\),\s*time,\s*timing,\s*velocity\)/.test(realmsSrc),
    'frame-scene.ts passes sceneVelocity to portalDraw and realms-making.ts forwards velocity into gate.draw',
  )
}

  // ── 8. Per-pass GPU timestamp profiling, breakdown conservation & < 0.05 ms overhead (#1596) ────────────────────
console.log('\n8. per-pass GPU timestamp profiling, fallback & overhead (#1596)')
{
  const {
    GPU_PASS_KEYS,
    classifyGpuPassLabel,
    createFrameCost,
    createGpuPassBreakdown,
  } = await import('../../../engine/page/gpu-frame-cost.ts')

  const REQUIRED_PASS_KEYS = [
    'marchVis', 'marchShade', 'gtao', 'froxelFog', 'volClouds',
    'water', 'heroMesh', 'glow', 'taa', 'groundTrails',
    'windField', 'brickSurface', 'optics', 'overlays',
  ]
  check(
    REQUIRED_PASS_KEYS.every((k) => GPU_PASS_KEYS.includes(k)),
    `GPU_PASS_KEYS covers all ${REQUIRED_PASS_KEYS.length} required per-pass buckets`,
  )

  // Verify label classification across all 14 required buckets + auxiliary buckets.
  const labelCases = [
    ['march-vis-coarse', 'marchVis'],
    ['march-beam', 'marchVis'],
    ['march-shade', 'marchShade'],
    ['march-refl-trace', 'marchShade'],
    ['gtao-horizon', 'gtao'],
    ['froxel-inject', 'froxelFog'],
    ['froxel-integrate', 'froxelFog'],
    ['post-froxel-fog', 'froxelFog'],
    ['vol-clouds-trace', 'volClouds'],
    ['water-shade', 'water'],
    ['shallow-water-step', 'water'],
    ['hero-aux+1', 'heroMesh'],
    ['gpu-indirect-cull', 'heroMesh'],
    ['glow-bloom-spd', 'glow'],
    ['glow-composite', 'glow'],
    ['taa-resolve', 'taa'],
    ['fsr-rcas', 'taa'],
    ['ground-trails-stamps', 'groundTrails'],
    ['wind-field-update', 'windField'],
    ['brick-surface-stream-bake', 'brickSurface'],
    ['combat-optics-composite', 'optics'],
    ['driving-optics-composite', 'optics'],
    ['atmosphere-heat-mirage', 'optics'],
    ['overlay-tbdr', 'overlays'],
    ['post-puffs+2', 'overlays'],
    ['gi-trace', 'gi'],
    ['restir-spatial-shade', 'restir'],
    ['dynamic-shadows-pass-c0', 'dynShadows'],
    ['lights-cluster-cull', 'clusterLights'],
    ['sky-view', 'skyLut'],
    ['march-sun-compute-pass', 'sun'],
    ['egg-sky', 'overlays'],
    ['billows-and-tongues', 'overlays'],
    ['map-pass', 'overlays'],
    ['rewind time bubbles', 'overlays'],
    ['world-decals-apply', 'marchShade'],
    ['unmapped-custom-tool', 'other'],
  ]
  const badLabels = labelCases.filter(([lbl, expected]) => GPU_PASS_KEYS[classifyGpuPassLabel(lbl)] !== expected)
  check(
    badLabels.length === 0,
    `classifyGpuPassLabel maps all ${labelCases.length} pass labels accurately${badLabels.length ? ` (mismatches: ${JSON.stringify(badLabels)})` : ''}`,
  )

  // Automated label drift guard: every literal GPU pass label in engine/page/**/*.ts must classify outside 'other'
  // unless it is an explicit tool/probe/spike pass on the allowlist.
  const OTHER_ALLOWLIST = new Set([
    'brickmap-blit', 'buffer-qa-pack', 'cs-edit-bricks', 'cs-rebuild-brick-mips',
    'cs-rebuild-mid-mips', 'cs-rebuild-sector-mips', 'oracle-raw', 'oracle-tags',
    'shader-probe-copy-world', 'shader-probe-hdr',
  ])
  const pageDir = fileURLToPath(new URL('../../../engine/page', import.meta.url))
  const walkTs = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((ent) =>
    ent.isDirectory() ? walkTs(join(dir, ent.name)) : ent.name.endsWith('.ts') ? [join(dir, ent.name)] : [])
  const unmappedProdLabels = []
  for (const file of walkTs(pageDir)) {
    const src = readFileSync(file, 'utf8')
    for (const m of src.matchAll(/begin(?:Render|Compute)Pass\(\s*\{[\s\S]{0,220}?label:\s*['"]([^'"]+)['"]/g)) {
      const lbl = m[1]
      if (!OTHER_ALLOWLIST.has(lbl) && GPU_PASS_KEYS[classifyGpuPassLabel(lbl)] === 'other') {
        unmappedProdLabels.push(lbl)
      }
    }
  }
  check(
    unmappedProdLabels.length === 0,
    `every literal engine/page pass label classifies outside 'other'${unmappedProdLabels.length ? ` (unmapped: ${[...new Set(unmappedProdLabels)].join(', ')})` : ''}`,
  )

  // Graceful fallback when timestamp-query is unavailable: unmeasured buckets with zero aggregate cost.
  const fallback = createGpuPassBreakdown(false, 'none')
  const fallbackValid = fallback.supported === false
    && fallback.mode === 'none'
    && fallback.totalGpuMs === 0
    && fallback.marchMs === 0
    && fallback.totalGpuMs >= fallback.marchMs
    && fallback.marchSpan === null && GPU_PASS_KEYS.every((k) => fallback[k] === null)
  check(fallbackValid, 'unsupported timestamp-query fallback reports unmeasured passes with totalGpuMs >= marchMs')

  // Full synthetic frame exercising all 14 required buckets through createFrameCost + mock GPUCommandEncoder.
  const prevEnc = globalThis.GPUCommandEncoder
  const prevMapMode = globalThis.GPUMapMode
  globalThis.GPUMapMode = { READ: 1 }
  const stampedBySet = new Map()
  let destroyedCount = 0
  class MockEncoder {
    beginRenderPass(desc) { return { label: desc?.label ?? '', ts: desc?.timestampWrites ? { ...desc.timestampWrites } : null } }
    beginComputePass(desc) { return { label: desc?.label ?? '', ts: desc?.timestampWrites ? { ...desc.timestampWrites } : null } }
    resolveQuerySet(set, _first, _count, resolved) { resolved.from = set }
    copyBufferToBuffer(src, _so, dst) { dst.from = src.from }
  }
  globalThis.GPUCommandEncoder = MockEncoder
  try {
    const stamps = new Map()
    const origCreateEncoder = () => new MockEncoder()
    const tsFaults = []
    let rejectPendingMap = null
    let nextMapShouldHang = false
    const tsDevice = {
      lost: new Promise(() => {}),
      createQuerySet: (d) => ({ ...d, destroy() { destroyedCount++ } }),
      createBuffer: (d) => ({
        ...d,
        mapAsync() {
          if (nextMapShouldHang) {
            nextMapShouldHang = false
            return new Promise((_res, rej) => { rejectPendingMap = rej })
          }
          return Promise.resolve()
        },
        getMappedRange() {
          const out = new BigUint64Array(d.size / 8)
          out.set((stamps.get(this.from) ?? []).slice(0, out.length))
          return out.buffer
        },
        unmap() {},
        destroy() {
          destroyedCount++
          if (rejectPendingMap) {
            const rej = rejectPendingMap
            rejectPendingMap = null
            rej(new Error('Buffer destroyed while mapAsync pending'))
          }
        },
      }),
      createCommandEncoder: origCreateEncoder,
    }
    const cost = createFrameCost({
      device: tsDevice,
      isLost: () => false,
      faults: tsFaults,
      onCost: () => {},
      onOff: () => {},
    })
    const framePasses = [
      ['march-vis-coarse', 'compute', 1.40],
      ['march-vis-edges', 'compute', 0.35],
      ['gtao-horizon', 'compute', 0.45],
      ['gi-trace', 'compute', 0.65],
      ['restir-spatial-shade', 'compute', 0.30],
      ['march-shade', 'render', 1.85],
      ['froxel-inject', 'compute', 0.40],
      ['froxel-integrate', 'compute', 0.25],
      ['vol-clouds-trace', 'compute', 0.55],
      ['water-depth-prepass', 'render', 0.15],
      ['water-shade', 'render', 0.35],
      ['hero-aux+1', 'render', 0.48],
      ['overlay-tbdr', 'render', 1.15],
      ['ground-trails-stamps', 'render', 0.18],
      ['wind-field-update', 'compute', 0.14],
      ['brick-surface-stream-bake', 'compute', 0.22],
      ['driving-optics-composite', 'compute', 0.28],
      ['taa-resolve', 'compute', 0.72],
      ['glow-bloom-spd', 'compute', 0.31],
      ['glow-composite', 'render', 0.54],
    ]
    const ns = (msVal) => BigInt(Math.round(msVal * 1e6))
    let cursor = 1_000_000_000n
    const words = []
    check(cost.begin(false) === true, 'createFrameCost.begin(false) opens timestamp window')
    const enc = tsDevice.createCommandEncoder()
    let activeSet = null
    for (const [label, kind, durMs] of framePasses) {
      const desc = { label }
      const p = kind === 'compute' ? enc.beginComputePass(desc) : enc.beginRenderPass(desc)
      if (!activeSet && p.ts) activeSet = p.ts.querySet
      words.push(cursor, cursor + ns(durMs))
      cursor += ns(durMs + 0.02)
    }
    stamps.set(activeSet, words)
    cost.resolve(enc, 1.0)
    cost.submitted()
    await new Promise((r) => setTimeout(r, 10))

    const bd = cost.passBreakdown()
    const allFiniteNonNeg = bd.marchSpan === null && Number.isFinite(bd.totalGpuMs) && bd.totalGpuMs > 0
      && Number.isFinite(bd.marchMs) && bd.marchMs > 0
      && GPU_PASS_KEYS.every((k) => Number.isFinite(bd[k]) && bd[k] >= 0)
    check(allFiniteNonNeg, `all per-pass timings are finite and non-negative (totalGpuMs=${bd.totalGpuMs}, marchMs=${bd.marchMs})`)
    check(
      REQUIRED_PASS_KEYS.every((k) => bd[k] > 0),
      `every active required pass reports > 0 ms (${REQUIRED_PASS_KEYS.map((k) => `${k}=${bd[k]}`).join(', ')})`,
    )
    const bucketSum = GPU_PASS_KEYS.reduce((acc, k) => acc + bd[k], 0)
    check(
      bd.totalGpuMs >= bd.marchMs && Math.abs(bucketSum - bd.totalGpuMs) < 0.02,
      `totalGpuMs (${bd.totalGpuMs}) >= marchMs (${bd.marchMs}) and matches bucket sum (${bucketSum.toFixed(3)})`,
    )
    check(
      Math.abs(bd.marchVis - 1.75) < 0.01
      && Math.abs(bd.marchShade - 1.85) < 0.01
      && Math.abs(bd.froxelFog - 0.65) < 0.01
      && Math.abs(bd.water - 0.50) < 0.01
      && Math.abs(bd.heroMesh - 0.48) < 0.01
      && Math.abs(bd.glow - 0.85) < 0.01
      && Math.abs(bd.optics - 0.28) < 0.01,
      `multi-pass buckets sum accurately (marchVis=${bd.marchVis}, froxelFog=${bd.froxelFog}, water=${bd.water}, heroMesh=${bd.heroMesh}, glow=${bd.glow})`,
    )

    // Second reading with one intermittent pass (`optics`) absent: linear 0.2 EMA keeps Σbuckets === smoothSumMs
    // and decays the absent pass by exactly 0.8x (0.28 * 0.8 = 0.224).
    const words2 = []
    check(cost.begin(false) === true, 'second reading opens timestamp window')
    const enc2 = tsDevice.createCommandEncoder()
    let activeSet2 = null
    for (const [label, kind, durMs] of framePasses) {
      if (label === 'driving-optics-composite') continue
      const desc = { label }
      const p = kind === 'compute' ? enc2.beginComputePass(desc) : enc2.beginRenderPass(desc)
      if (!activeSet2 && p.ts) activeSet2 = p.ts.querySet
      words2.push(cursor, cursor + ns(durMs))
      cursor += ns(durMs + 0.02)
    }
    stamps.set(activeSet2, words2)
    cost.resolve(enc2, 1.0)
    cost.submitted()
    await new Promise((r) => setTimeout(r, 10))
    const bd2 = cost.passBreakdown()
    const bucketSum2 = GPU_PASS_KEYS.reduce((acc, k) => acc + bd2[k], 0)
    check(
      Math.abs(bd2.optics - 0.28 * 0.8) < 0.002
      && Math.abs(bucketSum2 - cost.smoothSumMs) < 0.01
      && Math.abs(bd2.totalGpuMs - cost.smoothSumMs) < 0.01,
      `intermittent pass linear EMA preserves conservation (optics=${bd2.optics}, Σbuckets=${bucketSum2.toFixed(3)}, smoothSumMs=${cost.smoothSumMs.toFixed(3)})`,
    )

    // Verify < 0.05 ms per-frame CPU overhead when enabled (50 passes/frame, warmed up).
    const benchDescs = Array.from({ length: 50 }, (_, i) => ({ label: framePasses[i % framePasses.length][0] }))
    const WARM = 400
    const RUNS = 3000
    for (let f = 0; f < WARM; f++) {
      cost.begin(false)
      const e = tsDevice.createCommandEncoder()
      for (let i = 0; i < benchDescs.length; i++) e.beginRenderPass(benchDescs[i])
      cost.resolve(e, 1.0)
    }
    const plainEnc = origCreateEncoder()
    const tPlain0 = performance.now()
    for (let f = 0; f < RUNS; f++) {
      for (let i = 0; i < benchDescs.length; i++) plainEnc.beginRenderPass(benchDescs[i])
    }
    const plainFrameMs = (performance.now() - tPlain0) / RUNS
    const tStamp0 = performance.now()
    for (let f = 0; f < RUNS; f++) {
      cost.begin(false)
      const e = tsDevice.createCommandEncoder()
      for (let i = 0; i < benchDescs.length; i++) e.beginRenderPass(benchDescs[i])
      cost.resolve(e, 1.0)
    }
    const stampedFrameMs = (performance.now() - tStamp0) / RUNS
    const overheadMs = Math.max(0, stampedFrameMs - plainFrameMs)
    check(
      overheadMs < 0.05,
      `per-frame timestamp wrapper overhead is ${overheadMs.toFixed(4)} ms (< 0.05 ms budget for 50 passes)`,
    )

    // Destroy while a readback mapAsync is in flight: must not emit a spurious fault into gpu.faults.
    nextMapShouldHang = true
    cost.begin(false)
    const encPending = tsDevice.createCommandEncoder()
    encPending.beginRenderPass({ label: 'march-shade' })
    cost.resolve(encPending, 1.0)
    cost.submitted()
    cost.destroy()
    await new Promise((r) => setTimeout(r, 20))
    check(
      tsDevice.createCommandEncoder === origCreateEncoder && destroyedCount === 12 && tsFaults.length === 0,
      `destroy() with in-flight readback restores createCommandEncoder, frees all 12 ring GPU objects, and emits 0 faults (destroyed=${destroyedCount}, faults=${tsFaults.length})`,
    )
    stampedBySet.clear()
  } finally {
    if (prevEnc === undefined) delete globalThis.GPUCommandEncoder
    else globalThis.GPUCommandEncoder = prevEnc
    if (prevMapMode === undefined) delete globalThis.GPUMapMode
    else globalThis.GPUMapMode = prevMapMode
  }

  // Verify zero-overhead unsupported gating & full telemetry/MCP/frame-ledger wiring.
  const loopSrc = readFileSync(new URL('../places/sf/main/frame-loop.ts', import.meta.url), 'utf8')
  const toolsSrc = readFileSync(new URL('../places/sf/main/tools-api.ts', import.meta.url), 'utf8')
  const telSrc = readFileSync(new URL('../places/sf/main/telemetry.ts', import.meta.url), 'utf8')
  const recSrc = readFileSync(new URL('../../../engine/page/recorder.ts', import.meta.url), 'utf8')
  const bridgeSrc = readFileSync(new URL('../../../engine/page/studio/agent-bridge.ts', import.meta.url), 'utf8')
  const fbSrc = readFileSync(new URL('../../../services/deploy/feedback-store.ts', import.meta.url), 'utf8')
  const ledgerSrc = readFileSync(new URL('../../../scripts/frame-ledger.ts', import.meta.url), 'utf8')
  check(
    /const clock: FrameTimestampClock \| null = gpu\.canTime[\s\S]*?:\s*null/.test(loopSrc)
    && /get totalGpuMs\(\)/.test(loopSrc)
    && /get gpuPassMs\(\)/.test(loopSrc)
    && /get totalGpuMs\(\)/.test(toolsSrc)
    && /get gpuPassMs\(\)/.test(toolsSrc),
    'frame-loop.ts gates clock/frameCost on gpu.canTime (zero overhead when unsupported) and exposes totalGpuMs + gpuPassMs on engine',
  )
  check(
    /gpuPassMs:\s*\(\)\s*=>\s*deps\.getGpuPassMs/.test(telSrc)
    && /gpuPassMs\?:\s*GpuPassBreakdown/.test(recSrc)
    && /rawMeta\.gpuPassMs/.test(fbSrc)
    && /gpuPassMs,\s*\n\s*cpuMs:/.test(bridgeSrc)
    && /Per-pass GPU breakdown/.test(ledgerSrc),
    'per-pass GPU timings are wired end-to-end across telemetry, recorder, feedback context_json, game_perf MCP, and frame-ledger.mjs',
  )
}

// ── 9. cs_vis & march-shade.ts register-pressure, ALU & texture-fetch guardrails (#1597) ────────────────────────
console.log('\n9. cs_vis & march-shade.ts occupancy, ALU & fetch guardrails (#1597)')
{
  const traceSrc = readSource(new URL('../../../engine/page/march-trace.ts', import.meta.url), 'utf8')
  const shadeSrc = readSource(new URL('../../../engine/page/march-shade.ts', import.meta.url), 'utf8')
  const wgslSrc = readFileSync(new URL('../../../engine/page/march-shade-wgsl.ts', import.meta.url), 'utf8')
  const marchSrc = readSource(new URL('../../../engine/page/march.ts', import.meta.url), 'utf8')

  // For the podium, half-size weights and base colour checks below: the shade module as it is generated, without its
  // comments, for a city with surveyed walls and a world without, in both precisions; and page files as TypeScript parses them.
  const { shadeVariant, shadeKeyOf, shadeConstants, shadeDepsFor } = await import('../../../engine/page/march/pipelines.ts')
  const { shadeCode } = await import('../../../engine/page/march-shade.ts')
  const { WATER_CAUSTICS_WGSL, waterCausticsBinding } = await import('../../../engine/page/water.ts')
  const shades = [true, false].flatMap((surveyedWalls) => [true, false].map((f16) => {
    const world = { stride: 4096, levels: [{ grid: [16, 8, 16] }], options: { grid: [16, 8, 16], fine: 0, bricks: true, surveyedWalls, fineSun: false } }
    const code = stripWgslComments(shadeCode(world, shadeDepsFor({ WATER_CAUSTICS_WGSL, waterCausticsBinding }, f16), f16))
    return { surveyedWalls, code, lit: code.slice(code.indexOf('fn litPrimary('), code.indexOf('fn litPane(')) }
  }))
  const printer = ts.createPrinter({ removeComments: true })
  /** Each declaration (`a = b`), assignment (`a.b = c`), property (`a: b`) and choice (`a ? b : c`) of a page file, printed on one line, and its calls. */
  const parsed = (file) => {
    const url = new URL(file, import.meta.url), tree = ts.createSourceFile(url.pathname, readFileSync(url, 'utf8'), ts.ScriptTarget.Latest, false)
    const print = (node) => printer.printNode(ts.EmitHint.Unspecified, node, tree).replace(/\s+/g, ' ')
    const said = [], called = []
    const walk = (node) => {
      if (ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node) || ts.isConditionalExpression(node)
        || (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken)) said.push(print(node))
      if (ts.isCallExpression(node)) called.push(node)
      ts.forEachChild(node, walk)
    }
    walk(tree)
    /** Everything the file gives the name is this one thing. */
    const only = (name, value) => {
      const all = said.filter((text) => text.startsWith(`${name}: `) || text.startsWith(`${name} = `))
      return all.length === 1 && all[0].slice(name.length).replace(/^(?:: | = )/, '') === value
    }
    return { said, called, only, print }
  }
  const calls = (text, fn) => (text.match(new RegExp(`\\b${fn}\\s*\\(`, 'g')) ?? []).length
  /** The arms of the one if / else-if / else chain that starts at `at`: each condition ('' for the else) and its block. */
  const armsAt = (code, at) => {
    const arms = []
    for (let i = at, more = at >= 0; more;) {
      const open = code.indexOf('{', i)
      if (open < 0) return []
      let end = open, depth = 0
      do { depth += code[end] === '{' ? 1 : code[end] === '}' ? -1 : 0; end++ } while (depth > 0 && end < code.length)
      const when = code.slice(i, open).replace(/\s+/g, ' ').trim()
      arms.push({ when: /^if \((.*)\)$/.exec(when)?.[1] ?? when, body: code.slice(open + 1, end - 1) })
      const next = /^\s*else\b/.exec(code.slice(end))
      more = when !== '' && next !== null
      i = end + (next?.[0].length ?? 0)
    }
    return arms
  }

  // The visibility pass as it is compiled (#1880): the walk through the world is inlined at every call, and what its loop
  // keeps from step to step takes registers in all of it. Called twice (the second in the fine cells' retries) and with
  // 60 scalars kept, it spilled 788 times on an Intel Gen12 and took 49.5 ms of a 924 x 520 frame; once and with 28, 11.8.
  const { visCode } = await import('../../../engine/page/march-trace/vis.ts')
  const tracedWorld = { options: { grid: [16, 8, 16], surveyedWalls: true, bricks: true }, levels: [{ grid: [16, 8, 16] }], stride: 4096 }
  const tracedDeps = { GLOBALS: '', HANDOVER: '', EDITED: () => '', GLASS: '', LIT_LETTERS: 0, EDITS: 8, TRIES: 16, THROUGH: '2.0', PANES: 2 }
  const visWgsl = stripWgslComments(visCode(tracedWorld, tracedDeps))
  const walks = (visWgsl.match(/(?<!fn )\bmarch\(/g) ?? []).length
  check(walks === 1, `the visibility pass compiles the walk through the world once (got ${walks} calls of march())`)
  const marchFn = visWgsl.slice(visWgsl.indexOf('fn march('))
  const beforeLoop = marchFn.slice(0, marchFn.indexOf('for (var i = 0u;'))
  const wide = (text) => (/vec4|vec3|GRID\b|sign\(rd\)|\/ rd\b/.exec(text) ? 3 : /vec2/.test(text) ? 2 : 1)
  const kept = [...beforeLoop.matchAll(/\b(?:var|let)\s+\w+\s*=\s*([^;]+);/g)].reduce((n, m) => n + wide(m[1]), 0)
  check(kept > 10 && kept <= 30, `march() keeps at most 30 scalars from step to step (got ${kept})`)
  // The one loop's legs are shared by the primary ray and four panes: with fewer than each may ask for, a wall behind
  // glass and many cells of finer cells was lost (128 legs with `?tries=64`, which needs 325).
  const legs = /override LEGS: u32 = ([^;]+);/.exec(visWgsl)?.[1].replace('PANES_MOST', /const PANES_MOST = (\d+)u;/.exec(visWgsl)?.[1]).replace(/(\d)u\b/g, '$1')
  for (const tries of [16, 64]) {
    const got = legs ? Number(new Function('FINE_TRIES', `return ${legs}`)(tries)) : 0
    check(got >= 5 * (tries + 1) && /leg < LEGS\b/.test(visWgsl), `the visibility pass has a leg for every retry of every pane at ${tries} tries (got ${got})`)
  }
  check(/seg\+\+;\s*hit2\.t = -1\.0;\s*continue;/.test(visWgsl), 'a pane the ray has gone on through is not left as what stands behind the glass')
  const { World } = await import('../../../engine/page/world.ts')
  let refused = ''
  try { new World({}, { grid: [68, 4, 4], levels: 1, poolWords: 512, workers: 0 }) } catch (e) { refused = e.message }
  check(/4 to 64/.test(refused), `a box of more sectors than the march's packed cell holds is refused (${refused || 'it was not'})`)

  const marchLoopFns = [
    ['beamMarch', traceSrc.slice(traceSrc.indexOf('fn beamMarch('), traceSrc.indexOf('fn cs_beam('))],
    ['march', traceSrc.slice(traceSrc.indexOf('fn march('), traceSrc.indexOf('fn trace('))],
    ['reflMarch', traceSrc.slice(traceSrc.indexOf('fn reflMarch('), traceSrc.indexOf('fn reflTrace('))],
    ['shadeMarch', shadeSrc.slice(shadeSrc.indexOf('fn shadeMarch('), shadeSrc.indexOf('fn shadeTrace('))],
  ]
  const vscBody = traceSrc.slice(traceSrc.indexOf('fn verticalSkyColumn('), traceSrc.indexOf('export const RAIN_PUDDLE_WGSL'))
  // What each loop keeps of the level's ray beside lvScale: the scaled direction, or the origin and inverse ray it steps from.
  const rayKept = { beamMarch: ['rdS'], march: ['q0', 'k'], reflMarch: ['q0', 'k'], shadeMarch: ['rdS'] }
  const lvHolders = [
    ...marchLoopFns
      .map(([name, body]) => [name, stripWgslComments(body)])
      .filter(([name, body]) => /\bvar\s+lv\s*:\s*Level\b/.test(body)
        || !['lvScale', ...rayKept[name]].every((kept) => new RegExp(`\\bvar\\s+${kept}\\b`).test(body)))
      .map(([name]) => name),
    ...(/\bvar\s+lv\s*:\s*Level\b|\blet\s+lv\s*=\s*g\.level\[L\]/.test(vscBody) ? ['verticalSkyColumn'] : []),
  ]
  check(
    lvHolders.length === 0,
    `octree/column traversal loops hold scalar lvScale and rdS or q0/k instead of a live 20-VGPR Level struct (failed: ${lvHolders.join(', ') || 'none'})`,
  )

  const visFlatBody = traceSrc.slice(traceSrc.indexOf('fn cs_vis_flat('), traceSrc.indexOf('var localSlot = 0u;'))
  check(
    visFlatBody.indexOf('shVis0[idx00]') < visFlatBody.indexOf('beamMinAt(px)')
    && !/allFoliageL0[\s\S]{0,1400}storeOpaque\(/.test(visFlatBody),
    'cs_vis_flat defers beamMinAt(px) until after shVis0 check and uses direct textureStore for interior foliage quads',
  )

  const classifyBody = traceSrc.slice(traceSrc.indexOf('fn classifyPixel('), traceSrc.indexOf('fn cs_refl_classify('))
  const reflRayIdx = classifyBody.indexOf('reflRayAt(fpx)')
  const prefilterTokens = ['isGlass', 'maybeWater', 'maybeWet', 'maybeSpec']
  const prefilterOk = reflRayIdx > 0 && prefilterTokens.every((tok) => {
    const idx = classifyBody.indexOf(tok)
    return idx >= 0 && idx < reflRayIdx
  })
  check(
    prefilterOk,
    'classifyPixel() rejects non-reflective matte materials (isGlass/maybeWater/maybeWet/maybeSpec) before computing reflRayAt(fpx)',
  )

  const storeOpaqueBody = traceSrc.slice(traceSrc.indexOf('fn storeOpaque('), traceSrc.indexOf('fn visRay('))
  const roadSideIdx = storeOpaqueBody.indexOf('side = select(face, 3u, hit.y > 0.0)')
  const wallHitIdx = storeOpaqueBody.indexOf('wallHit(')
  check(
    roadSideIdx > 0 && wallHitIdx > 0 && roadSideIdx < wallHitIdx
    && !/let side = select\(face,\s*3u,\s*hit\.y > 0\.0\)/.test(storeOpaqueBody.slice(wallHitIdx)),
    'storeOpaque() assigns road side=3u BEFORE wallHit() so surveyed-wall pixels preserve their wall face normal in vis0.w',
  )

  const clusterLightsBody = shadeSrc.slice(shadeSrc.indexOf('fn evalClusteredLocalLights('), shadeSrc.indexOf('fn retroLocalLights('))
  check(
    /diffSum = vec3<f16>\(min\(vec3f\(diffSum\)/.test(clusterLightsBody)
    && /specSum = vec3<f16>\(min\(vec3f\(specSum\)/.test(clusterLightsBody)
    && !/diffSum \+= vec3<f16>/.test(clusterLightsBody)
    && !/specSum \+= vec3<f16>/.test(clusterLightsBody),
    'evalClusteredLocalLights() clamps f16 running sums in f32 before narrowing so hot lights never overflow to inf/NaN',
  )

  // The podium's code is asked for by the variant (march/pipelines.ts), so the variant, its key and its constants are read
  // as the page makes them: never under water or in a readback, and off unless the page boots the podium or a draw asks.
  // With sun maps and without: a podium boot has none (`st.maps = !st.podiumBoot`).
  const podiumOf = (podiumBoot, maps, request) => {
    const st = { format: 'rgba16float', maps, podiumBoot }
    const s = shadeVariant(st, request)
    const mask = Number(/:(\d+):tc/.exec(shadeKeyOf(s))?.[1] ?? 0)
    return `${s.useStudioPodium} ${mask & 32768} ${shadeConstants(st, s).USE_STUDIO_PODIUM}`
  }
  const podiumOff = 'false 0 0', podiumOn = 'true 32768 1'
  const podiumWrong = [true, false].flatMap((maps) => [
    ['SF', podiumOf(false, maps, {}), podiumOff],
    ['SF at night', podiumOf(false, maps, { night: true, mirrors: true }), podiumOff],
    ['podium boot', podiumOf(true, maps, {}), podiumOn],
    ['asked by the draw', podiumOf(false, maps, { useStudioPodium: true }), podiumOn],
    ['refused by the draw', podiumOf(true, maps, { useStudioPodium: false }), podiumOff],
    ['under water', podiumOf(true, maps, { useStudioPodium: true, isUnder: true }), podiumOff],
    ['readback', podiumOf(true, maps, { useStudioPodium: true, readback: true }), podiumOff],
  ].filter(([, got, want]) => got !== want).map(([name, got]) => `${name}${maps ? '' : ' without sun maps'}: ${got}`))
  // The frame's own request passes on what it worked out, and nothing else.
  const draw = parsed('../../../engine/page/march/draw.ts')
  const requests = draw.called.filter((call) => draw.print(call.expression) === 'shadeVariant')
  const asked = requests.length === 1 && ts.isObjectLiteralExpression(requests[0].arguments[1]) ? requests[0].arguments[1].properties.map(draw.print) : []
  const podiumAsked = asked.filter((text) => /\buseStudioPodium\b/.test(text)).join() === 'useStudioPodium: wantStudioPodium'
    && !asked.some((text) => text.startsWith('...'))
    && asked.includes('readback: isReadback') && asked.includes('isUnder: wantUnder')
    && draw.only('wantStudioPodium', '!isReadback && !wantUnder && Boolean(st.podiumBoot || extra?.podiumActive || st.tubeLights.active || st.knobs.active)')
  const pipelines = parsed('../../../engine/page/march/pipelines.ts')
  check(
    podiumWrong.length === 0
    && podiumAsked
    && shades.every(({ code }) => /^override USE_STUDIO_PODIUM: bool = false;/m.test(code))
    && pipelines.said.includes('surface = !isUnder && !readback')
    && pipelines.said.includes('useStudioPodium: surface && !!(r.useStudioPodium ?? st.podiumBoot)')
    && pipelines.said.includes('s.useStudioPodium ? 32768 : 0')
    && pipelines.only('USE_STUDIO_PODIUM', '+s.useStudioPodium')
    && pipelines.only('st.maps', '!st.podiumBoot')
    && parsed('../../../engine/page/march.ts').only('st.podiumBoot', 'Boolean(options?.podium)')
    && parsed('../places/sf/main/pipelines.ts').only('podium', 'getPodiumActive()')
    && parsed('../places/sf/main.ts').only('podiumActive', 'stageWorkbench && query.get("env") !== "city"'),
    `march.ts & march-shade.ts gate studio podium/workbench/tube-light shading behind USE_STUDIO_PODIUM override (0 in SF) (wrong: ${podiumWrong.join(', ') || 'none'}; the draw asks as it should: ${podiumAsked})`,
  )

  const litPrimaryBody = shadeSrc.slice(shadeSrc.indexOf('fn litPrimary('), shadeSrc.indexOf('fn litPane('))
  const fsBody = shadeSrc.slice(shadeSrc.indexOf('fn fs('))
  check(
    !/let lvh = g\.level\[hit\.level\]/.test(litPrimaryBody)
    && !/let airColour = hazeColour\(rd\)/.test(fsBody)
    && /surfaceAirLazy\(/.test(fsBody),
    'litPrimary() drops 20-VGPR lvh copy and fs() drops top-of-shader airColour live range via surfaceAirLazy()',
  )

  const nearSeekBody = shadeSrc.slice(shadeSrc.indexOf('fn nearSeek('), shadeSrc.indexOf('fn solidNear('))
  check(
    /nearMidLo/.test(nearSeekBody) && /nearMidHi/.test(nearSeekBody) && /nearMidChild/.test(nearSeekBody)
    && /const SUN_VOGEL_8 =/.test(shadeSrc)
    && !/fn sunMapTap\(sl: SunLevel/.test(shadeSrc),
    'nearSeek() caches mid node words, sunlitSoft() uses precomputed SUN_VOGEL_8, and sunMapTap() avoids SunLevel by-value copy',
  )

  // One site, or the two that SHARED_UPSAMPLE picks between when the shader is compiled (#2646): solved before the AO, or
  // after it. sampleHalfBilateral() solves the weights again for one texture, so it may not come back here either.
  const halfBilateralCount = Math.max(...shades.map(({ lit }) => calls(lit, 'computeHalfBilateral')))
  const halfBilateralOnce = shades.every(({ code, lit }) => calls(lit, 'sampleHalfBilateral') === 0 && (calls(lit, 'computeHalfBilateral') === 1 || (
    calls(lit, 'computeHalfBilateral') === 2
    && /^(?:const|override) SHARED_UPSAMPLE: bool = (?:true|false);/m.test(code)
    && (lit.match(/\b(?:let|var)\s+halfEarly\b/g) ?? []).length === 1
    && /\blet halfEarly = SHARED_UPSAMPLE && \(wantGi \|\| wantRestir\);/.test(lit)
    && /\bif \(halfEarly\) \{\s*hb = computeHalfBilateral\s*\([^;{}]*\);\s*\}/.test(lit)
    && /\bif \(!SHARED_UPSAMPLE\) \{\s*hb = computeHalfBilateral\s*\([^;{}]*\);\s*\}/.test(lit)
  )))
  const rainSkyInFs = (fsBody.match(/\brainSkyVisibility\(/g) ?? []).length
  check(
    shades.every(({ code }) => /\bfn sampleGtaoWithPlanes\(/.test(code))
    && halfBilateralOnce
    && rainSkyInFs === 0
    && !/select\(dot\(sky\(safe/.test(fsBody),
    `half-res bilateral weights share GTAO vis0Tex planes and are solved at most once in a compiled shader (${halfBilateralCount} sites, exclusive: ${halfBilateralOnce}), rainSkyVisibility is unified in litPrimary (fs count=${rainSkyInFs}), and wetNight avoids eager select(sky(...))`,
  )

  // The surveyed city's chain of base colours (march-shade/surface.ts), walked arm by arm: a wall and a road each have an
  // arm of their own, and paint() is called only in the else that ends the same chain.
  const paintSkipped = shades.every(({ lit }) => calls(lit, 'paint') === 1) && shades.filter(({ surveyedWalls }) => surveyedWalls).every(({ lit }) => {
    const arms = armsAt(lit, lit.search(/(?<!else )\bif \(onWall && roadMeta > 0\.0 && !FAST_SHADE\)/))
    return arms.length > 2
      && arms[0].when === 'onWall && roadMeta > 0.0 && !FAST_SHADE'
      && arms.slice(1, -1).some(({ when, body }) => /^HAS_ROAD && stuff == 6u && .*!FAST_SHADE$/.test(when) && /\balbedo = /.test(body))
      && arms.at(-1).when === '' && /^\s*albedo = paint\s*\(/.test(arms.at(-1).body)
      && arms.every(({ body }, i) => calls(body, 'paint') === (i === arms.length - 1 ? 1 : 0))
  })
  check(
    /if \(direct > 0\.0\)/.test(marchSrc.slice(marchSrc.indexOf('fn shadePbrAo('), marchSrc.indexOf('fn shadePbr(')))
    && paintSkipped
    && !/pow\(ndh,\s*24\.0\)/.test(wgslSrc)
    && /fn styleCNoiseVal\(/.test(wgslSrc)
    && /fn leafSmooth3Val\(/.test(wgslSrc),
    'shadePbrAo gates direct GGX on direct > 0, litPrimary skips dead paint() on onWall/roads, and march-shade-wgsl uses value-only noise & multiply chains',
  )

  // WGSL reserved-keyword hygiene guard (#1597): catches reserved identifiers like `var pass` in WGSL functions before Dawn/Metal compile.
  const wgslReserved = /\b(?:var|let)\s+(?:pass|self|super|target|ref|yield|match|macro|type|trait|impl|enum|mod|pub|use|as|in|of|where|async|await|try|catch|throw|new|delete|class|interface|namespace|package|private|protected|public|static|virtual|override)\b/
  const reservedHits = [
    ['march-trace.ts', traceSrc],
    ['march-shade.ts', shadeSrc],
    ['march-shade-wgsl.ts', wgslSrc],
  ].filter(([, src]) => {
    // Scan inside WGSL function bodies (fn ... { ... }) rather than raw backtick slices so nested TS template interpolations don't truncate the scan.
    const wgslFns = src.match(/^\s*(?:@(?:compute|fragment|vertex)\b[^\n]*\n\s*)*fn\s+[a-zA-Z0-9_]+\([^)]*\)[\s\S]*?^\}/gm) ?? []
    return wgslFns.some((fnBody) => wgslReserved.test(fnBody))
  }).map(([name]) => name)
  check(
    reservedHits.length === 0,
    `WGSL shader functions in march-trace/march-shade/march-shade-wgsl contain no reserved WGSL variable names (found: ${reservedHits.join(', ') || 'none'})`,
  )
}

if (failures.length) {
  console.log(`\nrender-pass-perf: ${failures.length} failed`)
  process.exit(1)
}
console.log('\nrender-pass-perf: ok')
