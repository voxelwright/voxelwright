// The SF realm's loaders, checked (#450, #710, page/loading.html): the folder `node sf/build.mjs` writes, served as
// plain files, opened cold on a throttled link (25 Mbit/s, 40 ms) in Chrome with WebGPU, wide and on an upright phone.
//
//   node test/sf-loader.mjs [--no-build] [--dist dist-sf] [--only fog|podium|postcards]
//
// The fog (`?loader=fog`) fails unless:
//   - no frame of it is blocky: of its picture's 4 x 4 pixel squares, sampled every 0.4 s until the park is shown,
//     never half or more are one flat colour (the owner's fault with the cells it had before, whose first frames were
//     0.93 flat wide and 0.96 on a phone; under the fog 0.19 and 0.31 at worst, the phone's calm sky the most);
//   - the page asks for the one picture its window frames and not the other, and draws it under the fog (the top of
//     the frame, sky over the fog, is opaque);
//   - keys are held while it loads and are the page's once the place is ready, and it is gone within two seconds of that.
// The podium and the postcards (and the podium with no address at all, the one shown unless chosen) fail unless:
//   - its first picture (the podium's poster, the first card) has come within a second of the page's first paint;
//   - the podium's film plays, dropping few of its frames while the page's own thread is busy starting the engine;
//   - it asks for its own framing's files alone (the podium), or for a card only once the one before it has come;
//   - keys are held while it loads and are the page's once ready; it is gone within two seconds of that;
//   - it dissolves into the live picture with no flash: no frame taken during the handoff is darker or lighter than
//     both the reel before it and the live picture after it, by more than a margin.
// The postcards on the phone are chosen in the save. No loader choice in the address for that or the default podium.
// Ask for the map on both: a new player's opening instead cuts to black for two frames (checked separately).
// Every card and film sf/loaders/ lists must be named in the page and written beside it.
// Each visit says how long the place took to be shown, so that the loaders' cost to the page can be compared.
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { arg, CHROME, has, here, loadPlaywright, turn } from '../../../engine/test/kit.mjs'
import { plain } from '../../../engine/player/serve.mjs'
import { decodePng } from '../../../engine/sf/corridor-shots.mjs'
import { loaderPage } from '../../../engine/sf/loading-page.mjs'

const dist = resolve(here, arg('dist', 'dist-sf'))
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

/** Pure-Node checks for loading.html, sf/loading-page.mjs, loading.ts, and pipelines.ts shader warmup. */
const runUnitChecks = async () => {
  console.log('\nunit: loading.html, sf/loading-page.mjs, loading.ts, pipelines.ts')
  const rawHtml = readFileSync(join(here, 'page/loading.html'), 'utf8')
  const stagesMatch = /const STAGES = (\[[\s\S]*?\])\n/.exec(rawHtml)
  const stages = stagesMatch ? JSON.parse(stagesMatch[1].replaceAll("'", '"')) : []
  const sum = stages.reduce((n, s) => n + s[2], 0)
  check(
    stages.length === 7 && stages[6]?.[0] === 'handoff'
      && stages[3]?.[0] === 'world' && stages[3]?.[1] === 'World & collision'
      && stages[4]?.[0] === 'fleet' && stages[4]?.[1] === 'Fleet meshes'
      && stages[5]?.[0] === 'shaders' && stages[5]?.[1] === 'Shaders & warmup',
    `loading.html declares 7 stages including the wait for handoff`,
  )
  check(Math.abs(sum - 1.0) < 1e-9, `loading.html stage weights sum to 1.0 (sum=${sum})`)
  check(/aria-valuemax="100"/.test(rawHtml), 'loading.html sets aria-valuemax="100"')
  check(/class="skip"/.test(rawHtml) && />Skip<\/button>/.test(rawHtml) && /May stutter briefly while graphics finish warming/.test(rawHtml),
    'loading.html includes accessible Skip button and subtle helper note inside #loading')

  const rendered = loaderPage({ root: here, name: 'San Francisco', release: '0'.repeat(64), put: () => {}, say: () => {} })
  check(/aria-valuemax="100"/.test(rendered) && /San Francisco/.test(rendered) && />Skip<\/button>/.test(rendered),
    'sf/loading-page.mjs preserves 7-stage markup and Skip button')

  // Verify loading.ts gracefully no-ops optional methods when globalThis.villageLoading is absent (/city).
  const prevLoading = globalThis.villageLoading
  delete globalThis.villageLoading
  const { loading: absentLoading } = await import(`../../../engine/page/loading.ts?absent=${Date.now()}`)
  let absentOk = true
  try {
    absentLoading.step('shaders')
    absentLoading.shaderProgress?.(1, 4)
    absentLoading.onSkipShaders?.(() => {})
    absentLoading.done()
  } catch {
    absentOk = false
  }
  check(absentOk, 'loading.ts optional methods no-op cleanly when villageLoading is absent')
  if (prevLoading !== undefined) globalThis.villageLoading = prevLoading

  // Verify pipelines.ts warmActiveShadersBehindLoader, startSecondaryWarmup handoff, and ShaderWarmupStatus.
  const prevDoc = globalThis.document
  const prevLoc = globalThis.location
  const prevNav = globalThis.navigator
  const prevRaf = globalThis.requestAnimationFrame
  const prevBufUsage = globalThis.GPUBufferUsage
  const prevTexUsage = globalThis.GPUTextureUsage
  const prevShaderStage = globalThis.GPUShaderStage
  const prevColorWrite = globalThis.GPUColorWrite
  const prevMapMode = globalThis.GPUMapMode

  const makeMockDevice = (stepGate = null) => {
    let pipeId = 1
    const mockTex = () => ({ createView: () => ({}), destroy() {} })
    const mockBuf = (size = 64) => ({ size, destroy() {}, mapAsync: async () => {}, getMappedRange: () => new ArrayBuffer(size), unmap() {} })
    return {
      features: new Set(),
      limits: { maxStorageBufferBindingSize: 1 << 28, maxBufferSize: 1 << 28 },
      createShaderModule: ({ label }) => ({ label, async getCompilationInfo() { return { messages: [] } } }),
      createBuffer: (d) => mockBuf(d?.size ?? 64),
      createTexture: mockTex,
      createSampler: () => ({}),
      createBindGroupLayout: () => ({}),
      createPipelineLayout: () => ({}),
      createBindGroup: () => ({}),
      createComputePipeline: (d) => ({ __id: pipeId++, label: d?.label ?? 'compute', getBindGroupLayout: () => ({}) }),
      createComputePipelineAsync: async (d) => { if (stepGate) await stepGate(); return { __id: pipeId++, label: d?.label ?? 'compute', getBindGroupLayout: () => ({}) } },
      createRenderPipeline: (d) => ({ __id: pipeId++, label: d?.label ?? 'render', getBindGroupLayout: () => ({}) }),
      createRenderPipelineAsync: async (d) => { if (stepGate) await stepGate(); return { __id: pipeId++, label: d?.label ?? 'render', getBindGroupLayout: () => ({}) } },
      createCommandEncoder: () => ({
        beginRenderPass: () => ({ setViewport() {}, setScissorRect() {}, setPipeline() {}, setBindGroup() {}, setVertexBuffer() {}, setIndexBuffer() {}, draw() {}, drawIndirect() {}, drawIndexed() {}, drawIndexedIndirect() {}, end() {} }),
        clearBuffer() {},
        copyBufferToBuffer() {},
        copyTextureToTexture() {},
        beginComputePass: () => ({ setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, dispatchWorkgroupsIndirect() {}, end() {} }),
        finish: () => ({}),
      }),
      queue: { writeBuffer() {}, writeTexture() {}, submit() {}, onSubmittedWorkDone: async () => {} },
      lost: new Promise(() => {}),
    }
  }

  let loadingSink = {
    step() {},
    progress() {},
    shaderProgress() {},
    onSkipShaders() {},
    view() {},
    done() {},
    fail() {},
  }
  globalThis.villageLoading = {
    step: (s) => loadingSink.step(s),
    progress: (p) => loadingSink.progress(p),
    shaderProgress: (d, t) => loadingSink.shaderProgress(d, t),
    onSkipShaders: (cb) => loadingSink.onSkipShaders(cb),
    view: (v) => loadingSink.view(v),
    done: () => loadingSink.done(),
    fail: () => loadingSink.fail(),
  }

  const makeHarness = async ({ search = '', stepGate = null, stageWorkbench = false } = {}) => {
    const progressCalls = []
    const steps = []
    let skipCb = null
    let doneCount = 0
    loadingSink = {
      step(s) { steps.push(s) },
      progress() {},
      shaderProgress(done, total) { progressCalls.push([done, total]) },
      onSkipShaders(cb) { skipCb = cb },
      view() {},
      done() { doneCount++ },
      fail() {},
    }
    globalThis.document = {
      documentElement: { dataset: {} },
      getElementById: (id) => (id === 'realm' ? { textContent: JSON.stringify({ id: 'sf', name: 'San Francisco', rules: { models: false }, street: { life: 'life/', cars: 'cars/' } }) } : null),
    }
    globalThis.location = new URL(`http://127.0.0.1/sf/index.html${search}`)
    Object.defineProperty(globalThis, 'navigator', { value: { maxTouchPoints: 0, userAgent: 'Chrome' }, configurable: true })
    globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 0)
    globalThis.GPUBufferUsage = { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 }
    globalThis.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }
    globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
    globalThis.GPUColorWrite = { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 }
    globalThis.GPUMapMode = { READ: 1, WRITE: 2 }

    const { openPipelines } = await import('../places/sf/main/pipelines.ts')
    const { qualityProfileFor } = await import('../../../engine/page/perf-mode.ts')
    const device = makeMockDevice(stepGate)
    const pipeStats = { declared: 0, stepped: 0, readyCalls: 0, syncAfterReady: 0, peakInFlightPostBoot: 1 }
    const gpu = {
      adapter: {},
      device,
      format: 'bgra8unorm',
      sceneFormat: 'rgba16float',
      canF16: false,
      canTime: false,
      faults: [],
      ledger: { snapshot: () => ({ bufferBytes: 0, textureBytes: 0, totalBytes: 0, buffers: 0, textures: 0, peakBufferBytes: 0, peakTextureBytes: 0, peakBytes: 0 }) },
      onLost() {},
      pipelines: {
        declareWarmSet(n) { pipeStats.declared = n },
        markWarmStep(n = 1) { pipeStats.stepped += n },
        markReady(v = true) { if (v) pipeStats.readyCalls++ },
        get syncAfterReady() { return pipeStats.syncAfterReady },
        get peakInFlightPostBoot() { return pipeStats.peakInFlightPostBoot },
      },
    }
    const world = {
      options: { grid: [8, 8, 8], surveyedWalls: false, bricks: false, fineSun: false, fine: 0 },
      levels: Array.from({ length: 4 }, (_, i) => ({ index: i, grid: [8, 8, 8], origin: [0, 0, 0], whole: { low: [0, 0, 0], high: [8, 8, 8] }, roof: 1000, roofs: [1000, 1000, 1000, 1000] })),
      stride: 1024,
      poolBuffer: device.createBuffer({ size: 4096 }),
      topBuffer: device.createBuffer({ size: 4096 }),
      farFrom: 4,
      farCovered: null,
      unseen: null,
      onPoolBuffer: null,
      restsWhenWhole: false,
      flush() {},
      wholeFrom() { return 0 },
      setFrustum() {},
      refreshFar() {},
      info() { return { origin: [0, 0, 0], wrap: [0, 0, 0], roof: 1000, roofs: [1000, 1000, 1000, 1000] } },
    }
    const bootSpec = {
      shadows: true, mirrors: true, volumetrics: false, gi: false, fastShade: false,
      maxCanvasPixels: 1280 * 720, marchDetail: 1, autotile: false, dynShadows: false, dynShadowSize: 512,
      gtao: false, volClouds: false, froxelFog: false, froxelDims: [64, 32, 64], taaMeta: false,
    }
    const bootProfile = qualityProfileFor('min', undefined, { query: new URLSearchParams(search) })
    const ctrl = await openPipelines({
      gpu, world,
      core: { memory: new WebAssembly.Memory({ initial: 1 }), ground_at: () => 0, paving_at: () => 0, feet_at: () => 0, edits_room: () => 0, world_edit: () => {}, world_kind: () => 0 },
      controls: {}, over: {}, query: new URLSearchParams(search), canvas: { width: 1280, height: 720 },
      pwa: { bindRadio() {} }, phone: false, stageWorkbench, podiumHost: undefined, hasCompute: true,
      budgetTier: 'desktop', renderMax: [1280, 720], initMax: [1280, 720], halfInitMax: [640, 360], envProbeSize: 64,
      bootSpec, bootProfile, bootFastShade: false, bootAutotile: false, gtaoAlloc: false, giAlloc: false, sparseVisAlloc: false, splitReflAlloc: false, restirAlloc: false,
      taaAsked: false, dynShadowsAsked: false, skyLutAsked: false, volCloudsAsked: false, froxelFogAsked: false,
      initialUpscaleMode: 'off', initialTaaEnabled: false, initialClusterLightsEnabled: false, initialDynShadowsEnabled: false,
      initialSkyLutEnabled: false, initialVolCloudsEnabled: false, initialFroxelFogEnabled: false, initialGiOverride: null, initialRestirOverride: null,
      eagerAll: false, eagerTaa: false, eagerDynShadows: false, eagerSkyLut: false, eagerVolClouds: false, eagerFroxelFog: false,
      eagerGi: false, eagerRestir: false, eagerCluster: false, eagerGtao: false, eagerFog: false, eagerSpace: false, eagerNight: false,
      giParam: null, restirParam: null, farAsked: null, releasedPromise: Promise.resolve(null),
      earlyEye: [0, 20, 0], earlyYaw: 0, earlyPitch: 0, earlyFov: 60, applyOpeningFrustum() {},
      getPodiumActive: () => false, getActiveTier: () => 'med', getActiveFeatures: () => bootSpec, getActiveSpec: () => bootProfile,
      getScale: () => 1, getLost: () => false, getHour: () => 12, getFlames: () => new Float32Array(0), getBodies: () => 0,
      getPlayHooks: () => null, getPillars: () => null, getFirst: () => null, getSyncRadioTriggers: () => null,
    })
    return { ctrl, device, pipeStats, progressCalls, steps, getSkipCb: () => skipCb, getDoneCount: () => doneCount }
  }

  try {
    // 1. Full loader warmup completion + gpu.pipelines telemetry forwarding
    {
      const h = await makeHarness()
      check(h.ctrl.shaders.phase === 'boot' && !h.ctrl.shaders.ready && !h.ctrl.shaders.skipped,
        'shaders status starts in boot phase with ready=false, skipped=false')
      await h.ctrl.warmActiveShadersBehindLoader({ maxMs: 5000 })
      const s = h.ctrl.shaders
      check(s.ready === true && s.skipped === false && s.phase === 'ready' && s.total > 0 && s.compiled === s.total,
        `warmActiveShadersBehindLoader compiles full manifest (${s.compiled}/${s.total}, phase=${s.phase})`)
      check(h.pipeStats.declared === s.total && h.pipeStats.stepped === s.total && h.pipeStats.readyCalls === 1,
        `gpu.pipelines telemetry synced (declared=${h.pipeStats.declared}, stepped=${h.pipeStats.stepped}, readyCalls=${h.pipeStats.readyCalls})`)
      check(h.progressCalls.length >= s.total && h.progressCalls[0][0] === 0 && h.progressCalls.at(-1)[0] === s.total,
        `loading.shaderProgress reported monotonically from 0 to ${s.total}`)
      check(h.steps.includes('shaders'), 'loading.step("shaders") called on full behind-loader completion')
      h.ctrl.startSecondaryWarmup()
      await new Promise((r) => setTimeout(r, 20))
      check(h.pipeStats.stepped === s.total && h.ctrl.shaders.compiled === s.total,
        'startSecondaryWarmup is idempotent after behind-loader completion (no duplicate compiles)')
    }

    // 2. Skip handoff mid-warmup
    {
      let releases = []
      let gateOn = false
      const h = await makeHarness({ stepGate: () => (gateOn ? new Promise((r) => releases.push(r)) : Promise.resolve()) })
      gateOn = true
      const warmP = h.ctrl.warmActiveShadersBehindLoader({ maxMs: 5000 })
      await new Promise((r) => setTimeout(r, 15))
      // Let first slice complete, pause on a later slice, then click Skip.
      while (releases.length) releases.shift()()
      await new Promise((r) => setTimeout(r, 15))
      const compiledAtSkip = h.ctrl.shaders.compiled
      h.getSkipCb()?.()
      await warmP
      check(h.ctrl.shaders.skipped === true && h.getDoneCount() === 1 && h.ctrl.loaderDismissed === true,
        `Skip callback marks skipped=true and calls finishLoading/done immediately (compiled=${compiledAtSkip}/${h.ctrl.shaders.total})`)
      // Drain remaining background slices without blocking.
      gateOn = false
      while (releases.length) releases.shift()()
      for (let i = 0; i < 100 && !h.ctrl.shaders.ready; i++) await new Promise((r) => setTimeout(r, 15))
      check(h.ctrl.shaders.ready === true && h.ctrl.shaders.phase === 'ready' && h.ctrl.shaders.compiled === h.ctrl.shaders.total && h.pipeStats.stepped === h.ctrl.shaders.total,
        `after Skip, startSecondaryWarmup finishes remaining slices with zero duplicate compiles (${h.ctrl.shaders.compiled}/${h.ctrl.shaders.total})`)
    }

    // 3. Timeout handoff (maxMs)
    {
      let slowOnce = false
      const h = await makeHarness({
        stepGate: async () => {
          if (slowOnce) { slowOnce = false; await new Promise((r) => setTimeout(r, 40)) }
        },
      })
      slowOnce = true
      await h.ctrl.warmActiveShadersBehindLoader({ maxMs: 10 })
      check(!h.ctrl.shaders.ready && h.ctrl.shaders.phase === 'background',
        `maxMs timeout hands off seamlessly to background phase (compiled=${h.ctrl.shaders.compiled}/${h.ctrl.shaders.total})`)
      for (let i = 0; i < 80 && !h.ctrl.shaders.ready; i++) await new Promise((r) => setTimeout(r, 20))
      check(h.ctrl.shaders.ready === true && h.ctrl.shaders.compiled === h.ctrl.shaders.total && h.pipeStats.stepped === h.ctrl.shaders.total,
        `background phase after maxMs finishes all slices once (${h.ctrl.shaders.compiled}/${h.ctrl.shaders.total})`)
    }

    // 4. ?shader_warm=0, stageWorkbench, VW_LANDING, and /city (!LOCAL) do not block on loader stage
    {
      const h0 = await makeHarness({ search: '?shader_warm=0' })
      await h0.ctrl.warmActiveShadersBehindLoader()
      check(h0.ctrl.shaders.skipped === true && h0.progressCalls.length === 0,
        '?shader_warm=0 skips behind-loader warmup immediately')

      const hWb = await makeHarness({ stageWorkbench: true })
      await hWb.ctrl.warmActiveShadersBehindLoader()
      check(hWb.ctrl.shaders.phase === 'boot' && hWb.progressCalls.length === 0,
        'stageWorkbench does not block on loader shader warmup')

      globalThis.VW_LANDING = true
      const hLand = await makeHarness()
      await hLand.ctrl.warmActiveShadersBehindLoader()
      delete globalThis.VW_LANDING
      check(hLand.ctrl.shaders.phase === 'boot' && hLand.progressCalls.length === 0,
        'VW_LANDING does not block on loader shader warmup')

      const cityCheck = spawnSync(process.execPath, [
        '--input-type=module',
        '-e',
        `import { LOCAL } from './page/local.ts'; process.exit(LOCAL === null ? 0 : 1)`,
      ], { cwd: here })
      check(cityCheck.status === 0, '/city (no #realm element -> LOCAL=null) keeps loader stage non-blocking')
    }

    // Street cars need a head start, without making the loader wait for a skin (#1457).
    {
      const { createStreetAndKept } = await import('../places/sf/main/street-kept.ts')
      const { behindNames } = await import('../places/sf/main/behind-loader.ts')
      const paint = Promise.withResolvers(), pending = new Promise(() => {})
      const started = []
      for (const [search, stageWorkbench] of [['', false], ['streetMesh=0', false], ['street=0', false], ['', true]]) {
        createStreetAndKept({
          me: {}, signs: { list: () => [] }, stageWorkbench, query: new URLSearchParams(`boards=0&neighborhood=0&${search}`),
          nearPicture: Promise.resolve(), afterNearPaint: paint.promise, afterDissolve: pending,
          loadHeroRenderer: mode => { started.push([stageWorkbench ? 'workbench' : search, mode]); return pending },
        })
      }
      await Promise.resolve()
      check(started.length === 0, 'car pipelines leave the first near paint alone')
      paint.resolve()
      await paint.promise
      check(started.length === 1 && started[0][0] === '' && started[0][1] === 'warm',
        'only mesh streets start car pipelines before the dissolve')
      check(behindNames().every(name => name === 'street life'), 'the loader never waits for car pipelines')
    }

    // A sleeping model remembers a failed load. It must get its own attempt if it joined a failed warmup (#1457).
    for (const failCount of [0, 1, 2]) {
      const { ctrl, device } = await makeHarness()
      const create = device.createShaderModule, failure = new Error('car shader unavailable')
      let attempts = 0
      device.createShaderModule = desc => {
        if (desc.label === 'hero-mesh' && ++attempts <= failCount) throw failure
        return create(desc)
      }
      const warm = ctrl.loadHeroRenderer('warm')
      const first = ctrl.loadHeroRenderer(), second = ctrl.loadHeroRenderer()
      const [prepared, a, b] = await Promise.allSettled([warm, first, second])
      check(failCount ? prepared.reason === failure : prepared.value === ctrl.heroRenderer,
        `warmup reports its own result to the street (${failCount} failures)`)
      if (failCount === 2) {
        check(a.reason === failure && b.reason === failure && !ctrl.heroRenderer && attempts === 2,
          'a failed demand reaches both cars without further automatic retries')
      } else {
        check(a.status === 'fulfilled' && a.value === ctrl.heroRenderer && b.value === a.value && attempts === failCount + 1,
          failCount ? 'cars joining a failed warmup share one fresh attempt' : 'cars reuse an in-flight warmup')
      }
      const renderer = await ctrl.loadHeroRenderer()
      check(renderer === ctrl.heroRenderer && attempts === failCount + 1,
        `the next car retries only a failed setup (${failCount} failures)`)
      renderer.destroy()
    }
  } finally {
    if (prevLoading === undefined) delete globalThis.villageLoading
    else globalThis.villageLoading = prevLoading
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
    if (prevLoc === undefined) delete globalThis.location
    else globalThis.location = prevLoc
    if (prevNav !== undefined) Object.defineProperty(globalThis, 'navigator', { value: prevNav, configurable: true })
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame
    else globalThis.requestAnimationFrame = prevRaf
    if (prevBufUsage === undefined) delete globalThis.GPUBufferUsage
    else globalThis.GPUBufferUsage = prevBufUsage
    if (prevTexUsage === undefined) delete globalThis.GPUTextureUsage
    else globalThis.GPUTextureUsage = prevTexUsage
    if (prevShaderStage === undefined) delete globalThis.GPUShaderStage
    else globalThis.GPUShaderStage = prevShaderStage
    if (prevColorWrite === undefined) delete globalThis.GPUColorWrite
    else globalThis.GPUColorWrite = prevColorWrite
    if (prevMapMode === undefined) delete globalThis.GPUMapMode
    else globalThis.GPUMapMode = prevMapMode
  }
}

await runUnitChecks()
if (has('unit')) {
  // Let Node report rejected loader callbacks before the explicit exit.
  await new Promise(resolve => setImmediate(resolve))
  console.log(failures.length ? `\n${failures.length} failed` : '\nall unit checks ok')
  process.exit(failures.length ? 1 : 0)
}

const { chromium } = await loadPlaywright()
const only = arg('only', null)
let page0 = null
let files = { wide: null, upright: null }
if (only !== 'shaders') {
  if (!has('no-build')) {
    const built = spawnSync(process.execPath, [join(here, 'sf/build.mjs'), '--out', dist, ...(has('dist') ? ['--fresh-out'] : [])], { cwd: here, encoding: 'utf8' })
    if (built.status !== 0) { console.error(built.stdout + built.stderr); process.exit(1) }
  }
  page0 = readFileSync(join(dist, 'sf/index.html'), 'utf8')
  files = { wide: /loading-wide-[0-9a-f]+\.webp/.exec(page0)?.[0], upright: /loading-upright-[0-9a-f]+\.webp/.exec(page0)?.[0] }
  check(!!files.wide && !!files.upright, `the page names both pictures (${files.wide}, ${files.upright})`)
  check(/loader-podium-wide-[0-9a-f]+\.mp4/.test(page0) && /loader-podium-upright-[0-9a-f]+\.mp4/.test(page0), 'the page names the podium\'s films, wide and upright')
  check(/loader-card-0-[0-9a-f]+\.webp/.test(page0), 'the page names the postcards')
  check(/aria-valuemax="100"/.test(page0) && /class="skip"/.test(page0), 'the built page carries the 7-stage loader and Skip control')
  // Every card and every film, poster and still that sf/loaders/ lists is in the page and beside it (a card missing
  // from the build is a black gap in the reel): as many cards as postcards.json has, each file there.
  {
    const listed = JSON.parse(readFileSync(join(here, 'sf/loaders/postcards.json'), 'utf8')).cards.length
    const named = [...new Set(page0.match(/loader-(?:card|podium)-[\w-]+?-[0-9a-f]{12}\.(?:webp|mp4)/g) ?? [])]
    const cards = named.filter((f) => f.startsWith('loader-card-')), missing = named.filter((f) => !existsSync(join(dist, 'sf', f)))
    check(cards.length === listed, `the page names every postcard (${cards.length} of ${listed})`)
    check(named.length > listed && !missing.length, `every loader file the page names is beside it (${named.length} named${missing.length ? `; missing ${missing.join(', ')}` : ''})`)
  }
}
const back = await turn()
const browser = await chromium.launch({ ...CHROME, headless: !has('headed') })

/** One cold visit: how blocky its frames were at worst, which pictures it asked for, and how it left. */
const visit = async (name, view, mobile) => {
  const site = await plain(dist, '127.0.0.1', 0, {})
  const context = await browser.newContext({ viewport: view, ...(mobile ? { deviceScaleFactor: 3, isMobile: true, hasTouch: true } : {}) })
  try {
    const page = await context.newPage(), link = await context.newCDPSession(page)
    await link.send('Network.enable')
    await link.send('Network.emulateNetworkConditions', { offline: false, latency: 40, downloadThroughput: 25e6 / 8, uploadThroughput: 5e6 / 8 })
    await page.exposeFunction('visibleFog', async () => (await page.screenshot()).toString('base64'))
    await page.goto(`${site.url}/sf/index.html?loader=fog`)
    await page.evaluate(() => { globalThis.keysHeard = 0; addEventListener('keydown', () => globalThis.keysHeard++) })
    let pressed = false
    let premature = false
    // The share of the loader's 4 x 4 squares that are one flat colour, as often as the page lets, until the park is shown.
    const flat = [], until = Date.now() + 120_000
    let drawn = false
    for (;;) {
      if (Date.now() > until) { check(false, `${name}: the park is shown within 120 s (${await page.locator('#loading .job').innerText()})`); return }
      const r = await page.evaluate(async () => {
        const l = document.getElementById('loading')
        const shown = !l || l.classList.contains('done'), canvas = document.querySelector('#loading canvas')
        if (l?.classList.contains('failed')) throw Error(document.querySelector('.vw-fail')?.innerText || 'SF boot failed')
        if (shown || !canvas?.width) return { shown }
        // Read the meter in the same task as 'done'. Handoff can finish during the capture.
        const nearEnd = Number(l.querySelector('.bar').getAttribute('aria-valuenow')) >= 99
        const W = canvas.width, H = canvas.height
        let d = canvas.getContext('2d').getImageData(0, 0, W, H).data
        const top = d[(2 * W + (W >> 1)) * 4 + 3]
        // Before the picture fades in, the sky is a CSS gradient behind translucent haze.
        // Measure those first frames as presented, including the sky under the canvas.
        if (top < 255) {
          const img = new Image()
          img.src = 'data:image/png;base64,' + await globalThis.visibleFog()
          await img.decode()
          const ctx = new OffscreenCanvas(W, H).getContext('2d')
          ctx.drawImage(img, 0, 0, W, H)
          d = ctx.getImageData(0, 0, W, H).data
        }
        let same = 0, all = 0
        for (let y = 0; y + 4 <= H; y += 4) for (let x = 0; x + 4 <= W; x += 4) {
          all++
          const o = (y * W + x) * 4
          let one = true
          for (let j = 0; j < 4 && one; j++) for (let i = 0; i < 4; i++) { const q = ((y + j) * W + x + i) * 4; if (d[q] !== d[o] || d[q + 1] !== d[o + 1] || d[q + 2] !== d[o + 2] || d[q + 3] !== d[o + 3]) { one = false; break } }
          if (one) same++
        }
        return { shown, nearEnd, flat: same / all, at: performance.now(), top }
      })
      if (r.nearEnd) premature = true
      if (r.flat !== undefined) flat.push([Math.round(r.at), Math.round(r.flat * 1000) / 1000])
      if (r.top === 255) drawn = true
      if (r.shown) break
      if (!pressed && flat.length === 3) { await page.keyboard.press('Shift'); pressed = true }
      await page.waitForTimeout(250)
    }
    console.log(`  .... ${name}: the place shown at ${await page.evaluate(() => Math.round(performance.now()))} ms`)
    check(!premature, `${name}: the meter never claims 99% during an unmeasured handoff`)
    const worst = flat.reduce((m, [, f]) => Math.max(m, f), 0)
    check(flat.length >= 5 && worst < 0.5, `${name}: no frame is blocky (at worst ${worst} of its 4 x 4 squares one flat colour, bound 0.5; ${flat.length} frames)`)
    // (The page says `done` on its next tick after the park is shown.)
    const ready = await page.waitForFunction(() => { const l = document.getElementById('loading'); return !l || l.classList.contains('done') }, null, { timeout: 2000 }).then(() => true, () => false)
    const held = await page.evaluate(() => globalThis.keysHeard)
    await page.keyboard.press('Shift')
    const heard = await page.evaluate(() => globalThis.keysHeard)
    check(pressed && ready && held === 0 && heard === 1, `${name}: a key while it loads is held, and one once it is ready is the page's (${held} heard while loading, ${heard - held} after)`)
    const gone = await page.waitForFunction(() => !document.getElementById('loading'), null, { timeout: 2000 }).then(() => true, () => false)
    check(gone, `${name}: the loader is gone within 2 s of the park being shown`)
    const asked = site.asked.filter((a) => a.path.includes('/sf/loading-')).map((a) => a.path.split('/').pop())
    const wanted = mobile ? files.upright : files.wide, other = mobile ? files.wide : files.upright
    const got = site.asked.some((a) => a.path.endsWith(`/${wanted}`) && a.status === 200)
    check(got && !asked.includes(other), `${name}: asks for its own picture alone (${asked.join(', ') || 'none'}), and has it`)
    check(drawn, `${name}: draws it under the fog`)
  } finally { await context.close(); site.stop() }
}

/** The mean light of a screenshot (0 to 255), every eighth pixel each way. */
const light = (png) => {
  const { width, height, rgb } = decodePng(png)
  let sum = 0, n = 0
  for (let y = 0; y < height; y += 8) for (let x = 0; x < width; x += 8) { const o = (y * width + x) * 3; sum += 0.2126 * rgb[o] + 0.7152 * rgb[o + 1] + 0.0722 * rgb[o + 2]; n++ }
  return sum / n
}

/** How far apart two screenshots of one size are: the mean difference of their channels (0 to 255). */
const apart = (a, b) => {
  const x = decodePng(a).rgb, y = decodePng(b).rgb
  let sum = 0
  for (let i = 0; i < x.length; i++) sum += Math.abs(x[i] - y[i])
  return sum / x.length
}

/**
 * Whether the card (the realm's name, the stage, the bar) is drawn over the reel: its box looked at with the card and
 * without it, everything that moves held still between the two. Under the reel the two are the same picture. (#710:
 * the postcards' cards each stood on a layer of their own, and the first to dissolve in covered the card.)
 */
const cardOnTop = async (page) => {
  const box = await page.evaluate(() => {
    globalThis.heldStill = document.getAnimations().filter((a) => a.playState === 'running')
    for (const a of globalThis.heldStill) a.pause()
    document.querySelector('#loading .reel video')?.pause()
    const r = document.querySelector('#loading .card').getBoundingClientRect()
    return { x: r.x, y: r.y, width: r.width, height: r.height }
  })
  const shown = await page.screenshot({ clip: box })
  await page.evaluate(() => { document.querySelector('#loading .card').style.visibility = 'hidden' })
  const hidden = await page.screenshot({ clip: box })
  await page.evaluate(() => {
    document.querySelector('#loading .card').style.visibility = ''
    for (const a of globalThis.heldStill) a.play()
    document.querySelector('#loading .reel video')?.play()
  })
  return apart(shown, hidden)
}

/** One cold visit to a reel (`?loader=<kind>`, or none for the one shown unless chosen): when its first picture came, how its film played, what it asked for, and how it left. */
const reel = async (name, kind, ask, view, mobile, chosen = null) => {
  const site = await plain(dist, '127.0.0.1', 0, {})
  const context = await browser.newContext({ viewport: view, ...(mobile ? { deviceScaleFactor: 3, isMobile: true, hasTouch: true } : {}) })
  // Chosen in the settings: the game's save (page/save.ts) as the settings write it, its `loader` record.
  if (chosen) await context.addInitScript((id) => { if (!localStorage.getItem('voxelwright.save')) localStorage.setItem('voxelwright.save', JSON.stringify({ v: 1, records: { loader: { at: 1, value: { id } } } })) }, chosen)
  try {
    const page = await context.newPage(), link = await context.newCDPSession(page)
    await link.send('Network.enable')
    await link.send('Network.emulateNetworkConditions', { offline: false, latency: 40, downloadThroughput: 25e6 / 8, uploadThroughput: 5e6 / 8 })
    await page.goto(`${site.url}/sf/index.html${ask}`)
    await page.evaluate(() => { globalThis.keysHeard = 0; addEventListener('keydown', () => globalThis.keysHeard++) })
    const loader = await page.evaluate(() => {
      const root = document.getElementById('loading')
      const observer = new MutationObserver(() => {
        if (!root.classList.contains('done')) return
        globalThis.dissolveAt = Date.now()
        globalThis.filmPaused = root.querySelector('video')?.paused
        observer.disconnect()
      })
      observer.observe(root, { attributes: true, attributeFilter: ['class'] })
      return root.dataset.loader
    })
    // A busy main thread can take longer than the dissolve to answer a screenshot request.
    // Keep the compositor's frames on either side of done(), including the last intact reel.
    const frames = []
    link.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
      void link.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
      frames.push({ at: metadata.timestamp * 1000, data })
      if (frames.length > 180) frames.shift()
    })
    let recording = false
    check(loader === kind, `${name}: the loader is the ${kind} (${loader})`)
    let pressed = false, first = null, film = null, card = null, ready = 0
    const until = Date.now() + 120_000
    for (;;) {
      if (Date.now() > until) { check(false, `${name}: the place is shown within 120 s`); return }
      const r = await page.evaluate(() => {
        const l = document.getElementById('loading')
        const shown = !l || l.classList.contains('done'), video = document.querySelector('#loading .reel video')
        if (l?.classList.contains('failed')) throw Error(document.querySelector('.vw-fail')?.innerText || 'SF boot failed')
        // The first picture: when its bytes had come (the loader shows it as soon as it is decoded), after the first paint.
        const paint = performance.getEntriesByName('first-contentful-paint')[0]?.startTime
        const img = document.querySelector('#loading .reel img')
        const came = img?.complete && img.naturalWidth ? performance.getEntriesByName(img.src)[0]?.responseEnd : undefined
        const q = video?.getVideoPlaybackQuality?.()
        // (Its picture fully in: the film, or the poster or a card dissolved in.)
        const full = !!document.querySelector('#loading .reel video.on') || [...document.querySelectorAll('#loading .reel img')].some((i) => Number(getComputedStyle(i).opacity) > 0.99)
        return { shown, progress: Number(l?.querySelector('.bar')?.getAttribute('aria-valuenow')), paint, came, full, film: video ? { time: video.currentTime, playing: !video.paused && video.readyState >= 2, total: q?.totalVideoFrames ?? 0, dropped: q?.droppedVideoFrames ?? 0 } : null, at: performance.now() }
      })
      if (first === null && r.came !== undefined && r.paint !== undefined) first = { paint: Math.round(r.paint), came: Math.round(r.came) }
      if (r.film) film = r.film
      if (r.shown) { ready = Math.round(r.at); break }
      if (!recording && r.progress >= 50) {
        await link.send('Page.startScreencast', { format: 'png', maxWidth: 320, maxHeight: 320 })
        recording = true
      }
      if (!pressed && r.at > 1000) { await page.keyboard.press('Shift'); pressed = true }
      if (card === null && r.paint !== undefined && r.full && r.at > 1500) card = await cardOnTop(page)
      await page.waitForTimeout(100)
    }
    const [dissolveAt, paused] = await page.evaluate(() => [globalThis.dissolveAt, globalThis.filmPaused])
    if (kind === 'podium') check(paused, `${name}: no film cut can play over the map dissolve`)
    const doneAt = await page.waitForFunction(() => { const l = document.getElementById('loading'); return !l || l.classList.contains('done') }, null, { timeout: 2000, polling: 16 }).then(() => true, () => false)
    const gone = await page.waitForFunction(() => !document.getElementById('loading'), null, { timeout: 2000 }).then(() => true, () => false)
    await page.waitForTimeout(200)
    if (recording) await link.send('Page.stopScreencast')
    const before = frames.findLastIndex(f => f.at < dissolveAt)
    const looks = before < 0 ? [] : frames.slice(before).map(f => light(Buffer.from(f.data, 'base64')))
    looks.push(light(await page.screenshot()))
    console.log(`  .... ${name}: the place shown at ${ready} ms`)
    check(!!first && first.came - first.paint < 1000, `${name}: its first picture came within a second of the first paint (painted at ${first?.paint} ms, came at ${first?.came} ms)`)
    check(card !== null && card > 6, `${name}: the card is drawn over the reel (its box ${card?.toFixed(1)} apart with it and without it, at least 6)`)
    if (kind === 'podium') check(!!film && film.time > 1 && film.total > 24 && film.dropped / film.total < 0.1, `${name}: the film plays while the engine starts (at ${film?.time.toFixed(1)} s, ${film?.dropped} of ${film?.total} frames dropped)`)
    const held = await page.evaluate(() => globalThis.keysHeard)
    await page.keyboard.press('Shift')
    const heard = await page.evaluate(() => globalThis.keysHeard)
    check(pressed && doneAt && held === 0 && heard === 1, `${name}: a key while it loads is held, and one once it is ready is the page's (${held} heard while loading, ${heard - held} after)`)
    check(gone, `${name}: the loader is gone within 2 s of the place being shown`)
    const ends = [looks[0], looks[looks.length - 1]], low = Math.min(...ends) - 14, high = Math.max(...ends) + 14
    check(looks.length >= 3 && looks.every((l) => l >= low && l <= high), `${name}: no flash in the handoff (light ${looks.map((l) => Math.round(l)).join(' → ')}, bounds ${Math.round(low)} to ${Math.round(high)})`)
    const asked = site.asked.filter((a) => /\/sf\/load(?:ing|er)-/.test(a.path)).map((a) => a.path.split('/').pop())
    if (kind === 'podium') {
      const mine = mobile ? 'upright' : 'wide', other = mobile ? 'wide' : 'upright'
      check(asked.some((a) => a.startsWith(`loader-podium-${mine}`)) && !asked.some((a) => a.startsWith(`loader-podium-${other}`) || a.startsWith('loading-') || a.startsWith('loader-card')), `${name}: asks for its own framing's films alone (${asked.join(', ')})`)
    } else check(asked.some((a) => a.startsWith('loader-card-0')) && !asked.some((a) => a.startsWith('loader-podium') || a.startsWith('loading-')), `${name}: asks for the cards alone (${asked.join(', ')})`)
  } finally { await context.close(); site.stop() }
}

/** Checks the `'shaders'` stage, Skip button accessibility & callback, and completion across a loader variant in Chromium. */
const shadersStage = async (name, kind, ask, view, mobile) => {
  const memFiles = new Map()
  const loaderHtml = loaderPage({
    root: here,
    name: 'San Francisco',
    release: '0'.repeat(64),
    put: (rel, bytes) => { memFiles.set(`/${rel}`, bytes) },
    say: () => {},
  })
  const pageHtml = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><canvas></canvas>${loaderHtml}</body></html>`
  const context = await browser.newContext({ viewport: view, ...(mobile ? { deviceScaleFactor: 3, isMobile: true, hasTouch: true } : {}) })
  try {
    const page = await context.newPage()
    const mime = (p) => (p.endsWith('.mp4') ? 'video/mp4' : p.endsWith('.webp') ? 'image/webp' : 'application/octet-stream')
    await page.route('**/*', async (route) => {
      const u = new URL(route.request().url())
      if (u.pathname === '/sf/index.html') {
        return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: pageHtml })
      }
      if (memFiles.has(u.pathname)) {
        return route.fulfill({ status: 200, contentType: mime(u.pathname), body: memFiles.get(u.pathname) })
      }
      return route.abort()
    })
    await page.goto(`http://127.0.0.1/sf/index.html${ask}`)
    await page.evaluate(() => { globalThis.keysHeard = 0; addEventListener('keydown', () => globalThis.keysHeard++) })

    const init = await page.evaluate(() => {
      const l = document.getElementById('loading')
      return {
        loader: l?.dataset.loader,
        max: l?.querySelector('.bar')?.getAttribute('aria-valuemax'),
        skipHidden: document.querySelector('#loading .skip')?.hidden,
      }
    })
    check(init.loader === kind && init.max === '100' && init.skipHidden === true,
      `${name}: opens ${kind} loader with aria-valuemax=100, and Skip hidden initially`)

    // Advance through gpu -> engine -> skyline -> streets -> view, then enter shaders stage.
    const entered = await page.evaluate(() => {
      const vl = globalThis.villageLoading
      vl.step('gpu'); vl.step('engine'); vl.step('skyline'); vl.step('streets')
      vl.progress(0.8)
      const beforeSkipHidden = document.querySelector('#loading .skip')?.hidden
      vl.onSkipShaders(() => {
        globalThis.__skipFired++
        vl.done()
      })
      vl.shaderProgress(0, 6)
      const l = document.getElementById('loading')
      const skip = document.querySelector('#loading .skip')
      const btn = skip?.querySelector('button')
      return {
        beforeSkipHidden,
        valNow: l?.querySelector('.bar')?.getAttribute('aria-valuenow'),
        label: document.querySelector('#loading .card p')?.textContent,
        skipHidden: skip?.hidden,
        btnText: btn?.textContent,
        noteText: skip?.querySelector('span')?.textContent,
        insideRoot: !!(l && btn && l.contains(btn)),
      }
    })
    check(entered.beforeSkipHidden === true && entered.valNow === '58' && entered.label === 'Warming graphics · 0/6' &&
      entered.skipHidden === false &&
      entered.btnText === 'Skip' && /May stutter briefly while graphics finish warming/.test(entered.noteText ?? '') &&
      entered.insideRoot,
      `${name}: entering shaders stage shows the manifest count, and accessible Skip inside #loading`)

    // Progress updates keep Skip visible and advance bar on reel loaders; keyboard activation invokes onSkipShaders and leaves keysHeard=0.
    await page.evaluate(() => {
      globalThis.__skipFired = 0
      globalThis.villageLoading.shaderProgress(3, 6)
      document.querySelector('#loading .skip button')?.focus()
    })
    const active = await page.evaluate(() => ({
      focused: document.activeElement === document.querySelector('#loading .skip button'),
      skipHidden: document.querySelector('#loading .skip')?.hidden,
      barStyle: document.querySelector('#loading .bar i')?.style.transform ?? '',
    }))
    check(active.focused && active.skipHidden === false && active.barStyle === 'scaleX(0.67)', `${name}: Skip button accepts focus inside #loading while shaderProgress updates`)
    await page.keyboard.press('Enter')
    const afterSkip = await page.evaluate(() => ({
      skipFired: globalThis.__skipFired,
      keysHeard: globalThis.keysHeard,
      skipHidden: document.querySelector('#loading .skip')?.hidden,
      doneClass: document.getElementById('loading')?.classList.contains('done'),
    }))
    check(afterSkip.skipFired === 1 && afterSkip.keysHeard === 0 && afterSkip.skipHidden === true && afterSkip.doneClass === true,
      `${name}: pressing Enter on Skip invokes onSkipShaders once, keeps keys held (keysHeard=0), hides Skip, and calls done()`)

    // Reload and verify normal shader completion path without clicking Skip.
    await page.goto(`http://127.0.0.1/sf/index.html${ask}`)
    const completed = await page.evaluate(() => {
      const vl = globalThis.villageLoading
      vl.step('gpu'); vl.step('engine'); vl.step('skyline'); vl.step('streets')
      vl.shaderProgress(0, 4)
      vl.shaderProgress(4, 4)
      vl.step('shaders')
      const l = document.getElementById('loading')
      const waiting = l.querySelector('.percent').textContent
      vl.done()
      // Inspect the card at the end of its own animations, while the parent still dissolves.
      const card = l.querySelector('.card')
      for (const animation of card.getAnimations()) animation.finish()
      return {
        cardOpacity: getComputedStyle(card).opacity,
        waiting,
        valNow: l?.querySelector('.bar')?.getAttribute('aria-valuenow'),
        valText: l?.querySelector('.bar')?.getAttribute('aria-valuetext'),
        skipHidden: document.querySelector('#loading .skip')?.hidden,
      }
    })
    check(completed.waiting === '80%' && completed.valNow === '100' && completed.valText === 'Ready' && completed.skipHidden === true,
      `${name}: only handoff sets aria-valuenow=100, aria-valuetext="Ready", and hides Skip`)

    if (kind !== 'fog') check(completed.cardOpacity === '1', `${name}: the card and reel fade as one layer without exposing a bright poster`)

    if (kind === 'podium') {
      await page.reload()
      const cut = await page.evaluate(async () => {
        document.documentElement.dataset.bayRun = ''
        const root = document.getElementById('loading')
        villageLoading.done()
        const covered = root.inert && !root.childElementCount && getComputedStyle(root).backgroundColor === 'rgb(0, 0, 0)'
        await new Promise(requestAnimationFrame)
        const held = root.isConnected
        await new Promise(requestAnimationFrame)
        return covered && held && !root.isConnected
      })
      check(cut, 'the opening releases input and clears its black cover on the second frame')
    }
    if (kind === 'fog') {
      // Read the presented digits during a long task, before JS can catch up.
      // Hold everything behind the clock still, including the heartbeat dot.
      await page.setViewportSize({ width: 420, height: 290 })
      await page.emulateMedia({ reducedMotion: 'reduce' })
      await page.reload()
      await page.addStyleTag({ content: '#loading canvas { display: none }' })
      await page.locator('#loading .reaction button').waitFor({ state: 'visible' })
      const box = await page.locator('#loading .readout').boundingBox()
      const cdp = await context.newCDPSession(page)
      const frames = []
      cdp.on('Page.screencastFrame', ({ sessionId, metadata, data }) => {
        void cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
        frames.push([metadata.timestamp * 1000, data])
      })
      await cdp.send('Page.startScreencast', { format: 'png' })
      const [start, end] = await page.evaluate(() => {
        const start = Date.now(), until = performance.now() + 3300
        while (performance.now() < until) { /* synchronous startup work */ }
        return [start, Date.now()]
      })
      await cdp.send('Page.stopScreencast')
      const readings = new Set()
      for (const [at, data] of frames) {
        if (at < start || at >= end) continue
        const { width, rgb } = decodePng(Buffer.from(data, 'base64'))
        const right = Math.floor(box.x + box.width)
        let ink = ''
        for (let y = Math.ceil(box.y); y < box.y + box.height; y++) {
          const edge = (y * width + right) * 3
          ink += rgb.toString('base64', edge - 75 * 3, edge)
        }
        readings.add(ink)
      }
      check(readings.size >= 3, `elapsed clock shows at least three distinct seconds while JS is blocked for 3.3 s (saw ${readings.size})`)
    }
    if (kind !== 'postcards') return
    // Measure the synchronous start with a real clock before controlling time.
    await page.reload()
    const play = page.locator('#loading .reaction button')
    await play.waitFor({ state: 'visible', timeout: 6000 })
    const startMs = await play.evaluate((button) => {
      const start = performance.now()
      button.click()
      return button.dataset.light === 'wait' && button.offsetWidth > 0 ? performance.now() - start : Infinity
    })
    check(startMs < 50, `reaction test starts in ${startMs.toFixed(2)} ms (under 50 ms including layout)`)
    await play.tap()
    check((await play.innerText()).includes('Too soon'), 'touch cancels a false start')

    // A public cold launch, with a real browser and a controlled clock. No GPU required.
    await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') })
    await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'))
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.goto(`http://127.0.0.1/sf/index.html${ask}`)
    const read = () => page.evaluate(() => {
      const get = (s) => document.querySelector('#loading ' + s)
      return {
        percent: get('.percent').textContent, eta: get('.eta').textContent, elapsed: get('.elapsed').textContent,
        label: get('.bar').getAttribute('aria-valuetext'), job: get('.compile').textContent,
        warning: /taking longer|reload/i.test(get('.card').innerText), skip: !get('.skip').hidden, reaction: get('.reaction button').textContent,
        visible: !get('.reaction').hidden, fits: get('.card').scrollWidth <= get('.card').clientWidth,
      }
    })
    await page.evaluate(() => {
      document.documentElement.dataset.publicRelease = ''
      villageLoading.step('gpu')
      villageLoading.arrivalEstimate?.(5000)
    })
    await page.clock.runFor(2100)
    const early = await read()
    check(early.percent === '6%' && early.eta.includes('left') && early.visible, 'a first launch shows a range without timed percentage creep')
    await page.evaluate(() => {
      villageLoading.stageProgress('world', 0.5, 'Streaming city sectors · 5/10', 4000)
      villageLoading.progress(0.96)
    })
    const first = await read()
    await play.focus()
    await page.keyboard.press('Enter')
    check(first.percent === '36%' && first.label.includes('5/10') && first.eta.includes('left') && first.fits,
      'world count and weighted percentage survive the legacy map hint and give an estimate on mobile')
    await page.clock.runFor(2700)
    const green = await read()
    await page.evaluate(() => document.querySelector('#loading .reaction button').click())
    check(green.reaction.includes('GO!') && /ms/.test((await read()).reaction), 'keyboard starts the test, which signals and measures the next press')
    await page.evaluate(() => {
      villageLoading.stageProgress('world', 0.5, 'Streaming city sectors · 5/10')
      villageLoading.stageProgress('world', 0.4)
    })
    await page.clock.runFor(1100)
    const live = await read()
    check(live.eta !== 'Waiting' && live.percent === first.percent && live.elapsed !== first.elapsed, 'reduced motion still has a heartbeat with stationary progress')
    await page.keyboard.press('Enter')
    await page.clock.runFor(1200)
    const stuck = await read()
    check(stuck.eta === 'Waiting' && !stuck.warning && stuck.visible && /Wait for GO|GO!/.test(stuck.reaction),
      'a long wait keeps the round running without a warning or Reload')
    await page.keyboard.press('Enter')
    await page.evaluate(() => villageLoading.stageProgress('world', 0.75, 'Streaming city sectors · 8/10'))
    const resumed = await read()
    check(resumed.eta !== 'Waiting' && resumed.eta !== first.eta && resumed.percent === '43%', 'new headway updates ETA')
    await page.evaluate(() => {
      villageLoading.onSkipShaders(() => {})
      villageLoading.shaderProgress(12, 32)
      globalThis.releaseMarch = villageLoading.compiling('march night (rgba16float)')
      globalThis.releaseHero = villageLoading.compiling('hero-colour/format/true/2')
    })
    await page.clock.runFor(50)
    const compiling = await read()
    check(compiling.job === 'Compiling shader · march night' && compiling.label.includes('12/32') && !compiling.skip, 'active shader and separate manifest count, no public Skip')
    await page.clock.runFor(3000)
    await page.evaluate(() => globalThis.releaseMarch(true))
    await page.clock.runFor(50)
    check((await read()).job === 'Compiling shader · hero-colour', 'next concurrent shader replaces the settled job without internal flags')
    await page.clock.runFor(2000)
    check((await read()).eta !== 'Waiting', 'completed shader refreshes the timeout even while its warmup step is pending')
    await page.evaluate(() => globalThis.releaseHero(false))
    await page.clock.runFor(3000)
    check((await read()).eta === 'Waiting', 'a failed shader is not headway')
    await page.evaluate(() => {
      villageLoading.shaderProgress(13, 13)
      villageLoading.stageProgress('shaders', 0.90, 'Warming scene effects · 1/2')
    })
    const effects = await read()
    check(effects.label.includes('scene effects · 1/2'), 'the first provider label survives rounding at the end of warmup')
    check(effects.eta === '~0:06 left', 'the last shader estimate includes the separate traffic wait')
    await page.evaluate(() => {
      villageLoading.step('shaders', 'Opening the city map')
      villageLoading.stageProgress('handoff', 0.5, 'Streaming the street view')
    })
    const handoff = await read()
    check(handoff.percent === '90%' && handoff.eta === '~0:05 left' && handoff.label.includes('street view'),
      'handoff counts down its traffic wait independently of percentage')
    await page.evaluate(() => {
      const button = document.querySelector('#loading .reaction button')
      button.click()
      button.click()
    })
    check((await read()).reaction.includes('Too soon'), 'an early press cancels the light')
    await page.evaluate(() => {
      const button = document.querySelector('#loading .reaction button')
      button.click()
      globalThis.testButton = button
      villageLoading.done()
    })
    await page.clock.runFor(3000)
    check(await page.evaluate(() => !document.querySelector('#loading') && globalThis.testButton.dataset.light !== 'go'),
      'handoff clears the reaction timer and removes the loader')
    // Replay unequal stages. A long renderer must not make a short fleet
    // or shader stage look slow, and a cached renderer must not erase them.
    await page.evaluate(() => localStorage.clear())
    const launch = async (rendererMs, fleetMs = 1000) => {
      await page.reload()
      await page.clock.runFor(2000)
      await page.evaluate(() => { villageLoading.step('gpu'); villageLoading.arrivalEstimate(5000) })
      await page.clock.runFor(rendererMs)
      const renderer = await read()
      await page.evaluate(() => { villageLoading.step('engine'); villageLoading.step('skyline') })
      await page.clock.runFor(10000)
      await page.evaluate(() => { villageLoading.step('world'); villageLoading.stageProgress('fleet', 0.9) })
      const fleet = await read()
      await page.clock.runFor(fleetMs)
      await page.evaluate(() => villageLoading.step('fleet'))
      const shaders = await read()
      await page.clock.runFor(8000)
      await page.evaluate(() => villageLoading.step('shaders'))
      await page.clock.runFor(5000)
      await page.evaluate(() => villageLoading.done())
      return { renderer, fleet, shaders }
    }
    const cold = await launch(16000), warm = await launch(1000, 8000)
    check(cold.renderer.percent === '6%' && cold.renderer.eta.includes('left'), 'a long first renderer keeps a time range through a quiet percentage')
    const range = /^0:(\d+)–0:(\d+) left$/.exec(warm.fleet.eta)
    check(warm.fleet.percent === '57%' && range && Number(range[1]) <= 13 && Number(range[2]) >= 21,
      `57% covers both an immediate vehicle finish and an 8s wait for the last vehicle (saw ${warm.fleet.eta})`)
    const seconds = /^~0:(\d+) left$/.exec(warm.shaders.eta)?.[1]
    check(Math.abs(Number(seconds) - 13) <= 1, `repeat forecast within 1s of 13s left despite a 15s faster renderer (saw ${warm.shaders.eta})`)
    await page.reload()
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: true })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await page.clock.runFor(65000)
    await page.evaluate(() => {
      delete document.hidden
      document.dispatchEvent(new Event('visibilitychange'))
    })
    const back = await read()
    check(back.elapsed === '01:05 elapsed' && back.eta !== 'Waiting', 'time away counts as elapsed without triggering a stall')
    await page.evaluate(() => villageLoading.step('skyline'))
    await page.clock.runFor(1000)
    await page.evaluate(() => villageLoading.step('fleet'))
    await page.clock.runFor(1000)
    await page.evaluate(() => { villageLoading.step('shaders'); villageLoading.done() })
    await page.reload()
    await page.evaluate(() => { villageLoading.arrivalEstimate(5000); villageLoading.step('fleet') })
    check((await read()).eta === '~0:13 left', 'an interrupted visit does not displace the last complete timing sample')

  } finally { await context.close() }
}

try {
  if (!only || only === 'shaders') {
    await shadersStage('shaders stage, fog wide', 'fog', '?loader=fog', { width: 1280, height: 720 }, false)
    await shadersStage('shaders stage, podium wide', 'podium', '?loader=podium', { width: 1280, height: 720 }, false)
    await shadersStage('shaders stage, postcards upright', 'postcards', '?loader=postcards', { width: 390, height: 844 }, true)
  }
  if (!only || only === 'fog') {
    await visit('fog, wide (1280 x 720)', { width: 1280, height: 720 }, false)
    await visit('fog, upright phone (390 x 844)', { width: 390, height: 844 }, true)
  }
  if (!only || only === 'podium') {
    await reel('podium, wide (1280 x 720), unchosen', 'podium', '?intro=0', { width: 1280, height: 720 }, false)
    await reel('podium, upright phone (390 x 844)', 'podium', '?loader=podium', { width: 390, height: 844 }, true)
  }
  if (!only || only === 'postcards') {
    await reel('postcards, wide (1280 x 720)', 'postcards', '?loader=postcards', { width: 1280, height: 720 }, false)
    await reel('postcards, upright phone (390 x 844), chosen in the settings', 'postcards', '?intro=0', { width: 390, height: 844 }, true, 'postcards')
  }
} finally {
  await browser.close()
  back()
}
console.log(failures.length ? `\n${failures.length} failed` : '\nall ok')
process.exit(failures.length ? 1 : 0)
