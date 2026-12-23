// The SF realm's loader, checked (#450, #710, page/loading.html): the folder `node sf/build.mjs` writes, served as
// plain files, opened cold on a throttled link (25 Mbit/s, 40 ms) in Chrome with WebGPU, wide and on an upright phone.
//
//   node test/sf-loader.mjs [--no-build] [--dist dist-sf] [--only postcards|shaders]
//
// The postcards fail unless:
//   - the first card has come within a second of the page's first paint;
//   - it asks for its own framing's cards alone, and a window that turns has the other framing's cover them with no gap;
//   - the meter never claims 99% before the place is ready;
//   - keys are held while it loads and are the page's once ready; it is gone within two seconds of that;
//   - it dissolves into the live picture with no flash: no frame taken during the handoff is darker or lighter than
//     both the reel before it and the live picture after it, by more than a margin.
// Ask for the map on both: a new player's opening instead cuts to black for two frames (checked separately).
// Every card sf/loaders/ lists must be named in the page and written beside it.
// Each visit says how long the place took to be shown, so that the loader's cost to the page can be compared.
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { arg, has, here, launchChrome, turn } from '../../../engine/test/kit.mjs'
import { plain } from '../../../engine/player/serve.mjs'
import { decodePng } from '../../../engine/sf/corridor-shots.mjs'
import { loaderPage } from '../../../engine/sf/loading-page.mjs'
import { STRIP_PARTS, STRIP_SEGMENTS } from '../../../engine/page/load-strip.ts'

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
  check(/class="skip"/.test(rawHtml) && />Skip<\/span><\/span><\/button>/.test(rawHtml) && /role="alertdialog"/.test(rawHtml) && /stutter at first while shaders compile/.test(rawHtml),
    'loading.html has a Skip button that asks first and says what skipping costs')

  const rendered = loaderPage({ root: here, name: 'San Francisco', release: '0'.repeat(64), put: () => {}, say: () => {} })
  check(/aria-valuemax="100"/.test(rendered) && /San Francisco/.test(rendered) && />Skip<\/span>/.test(rendered),
    'sf/loading-page.mjs preserves 7-stage markup and Skip button')

  // The strip is the kit's own hardware (page/load-strip.ts), carried whole: every token it reads is there or has a fallback.
  const style = /<style>([\s\S]*?)<\/style>/.exec(rendered)[1]
  const made = new Set([...style.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]))
  const lost = [...new Set([...style.matchAll(/var\((--[\w-]+)\)/g)].map((m) => m[1]))].filter((t) => !made.has(t) && t !== '--cap') // (a key moulded in its own colour brings --cap in its markup)
  check(STRIP_PARTS.every((part) => style.includes(`.${part}`)) && lost.length === 0, `the loader carries the kit parts it wears and every token they read${lost.length ? ` (missing ${lost.join(', ')})` : ''}`)
  check((rendered.match(/<i><\/i>/g) ?? []).length === STRIP_SEGMENTS && !/reaction/i.test(rendered), `the bar has its ${STRIP_SEGMENTS} LEDs, and there is no reaction test`)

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

const only = arg('only', null)
let page0 = null
if (only !== 'shaders') {
  if (!has('no-build')) {
    const built = spawnSync(process.execPath, [join(here, 'sf/build.mjs'), '--out', dist, ...(has('dist') ? ['--fresh-out'] : [])], { cwd: here, encoding: 'utf8' })
    if (built.status !== 0) { console.error(built.stdout + built.stderr); process.exit(1) }
  }
  page0 = readFileSync(join(dist, 'sf/index.html'), 'utf8')
  check(/loader-card-wide-0-[0-9a-f]+\.webp/.test(page0) && /loader-card-upright-0-[0-9a-f]+\.webp/.test(page0), 'the page names the postcards, wide and upright')
  check(/aria-valuemax="100"/.test(page0) && /class="skip"/.test(page0), 'the built page carries the 7-stage loader and Skip control')
  // Every card that sf/loaders/ lists is in the page and beside it (a card missing from the build is a black gap in
  // the reel): as many cards as postcards.json has, each file there.
  {
    const postcards = JSON.parse(readFileSync(join(here, 'sf/loaders/postcards.json'), 'utf8')), listed = postcards.wide.length + postcards.upright.length
    check(postcards.wide.map((c) => c.id).join() === postcards.upright.map((c) => c.id).join(), 'every postcard is there wide and upright, in one order')
    const named = [...new Set(page0.match(/loader-card-\w+-\d+-[0-9a-f]{12}\.webp/g) ?? [])], missing = named.filter((f) => !existsSync(join(dist, 'sf', f)))
    check(named.length === listed, `the page names every postcard (${named.length} of ${listed})`)
    check(!missing.length, `every postcard the page names is beside it${missing.length ? ` (missing ${missing.join(', ')})` : ''}`)
    // (zahynailo.dev's "/" is this page with a bundle of its own, in a folder of its own: sf/landing.mjs.)
    const landing = join(dist, 'landing')
    if (existsSync(join(landing, 'index.html'))) {
      const lacks = [...new Set(readFileSync(join(landing, 'index.html'), 'utf8').match(/loader-[\w-]+\.\w+/g) ?? [])].filter((f) => !existsSync(join(landing, f)))
      check(!lacks.length, `every file the landing's loader names is beside it${lacks.length ? ` (missing ${lacks.join(', ')})` : ''}`)
    }
  }
}
const back = await turn()
const browser = await launchChrome()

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
  })
  return apart(shown, hidden)
}

/** One cold visit: when its first card came, what it asked for, and how it left. */
const reel = async (name, view, mobile) => {
  const site = await plain(dist, '127.0.0.1', 0, {})
  const context = await browser.newContext({ viewport: view, ...(mobile ? { deviceScaleFactor: 3, isMobile: true, hasTouch: true } : {}) })
  try {
    const page = await context.newPage(), link = await context.newCDPSession(page)
    await link.send('Network.enable')
    await link.send('Network.emulateNetworkConditions', { offline: false, latency: 40, downloadThroughput: 25e6 / 8, uploadThroughput: 5e6 / 8 })
    await page.goto(`${site.url}/sf/index.html?intro=0`)
    await page.evaluate(() => { globalThis.keysHeard = 0; addEventListener('keydown', () => globalThis.keysHeard++) })
    await page.evaluate(() => {
      const root = document.getElementById('loading')
      const observer = new MutationObserver(() => {
        if (!root.classList.contains('done')) return
        globalThis.dissolveAt = Date.now()
        observer.disconnect()
      })
      observer.observe(root, { attributes: true, attributeFilter: ['class'] })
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
    let pressed = false, first = null, card = null, ready = 0, premature = false
    const until = Date.now() + 120_000
    for (;;) {
      if (Date.now() > until) { check(false, `${name}: the place is shown within 120 s`); return }
      const r = await page.evaluate(() => {
        const l = document.getElementById('loading')
        const shown = !l || l.classList.contains('done')
        if (l?.classList.contains('failed')) throw Error(document.querySelector('.vw-fail')?.innerText || 'SF boot failed')
        // The first picture: when its bytes had come (the loader shows it as soon as it is decoded), after the first paint.
        const paint = performance.getEntriesByName('first-contentful-paint')[0]?.startTime
        const img = document.querySelector('#loading .reel img')
        const came = img?.complete && img.naturalWidth ? performance.getEntriesByName(img.src)[0]?.responseEnd : undefined
        // (A card fully dissolved in.)
        const full = [...document.querySelectorAll('#loading .reel img')].some((i) => Number(getComputedStyle(i).opacity) > 0.99)
        return { shown, progress: Number(l?.querySelector('.bar')?.getAttribute('aria-valuenow')), paint, came, full, at: performance.now() }
      })
      if (first === null && r.came !== undefined && r.paint !== undefined) first = { paint: Math.round(r.paint), came: Math.round(r.came) }
      if (r.shown) { ready = Math.round(r.at); break }
      if (r.progress >= 99) premature = true
      if (!recording && r.progress >= 50) {
        await link.send('Page.startScreencast', { format: 'png', maxWidth: 320, maxHeight: 320 })
        recording = true
      }
      if (!pressed && r.at > 1000) { await page.keyboard.press('Shift'); pressed = true }
      if (card === null && r.paint !== undefined && r.full && r.at > 1500) card = await cardOnTop(page)
      await page.waitForTimeout(100)
    }
    const dissolveAt = await page.evaluate(() => globalThis.dissolveAt)
    check(!premature, `${name}: the meter never claims 99% during an unmeasured handoff`)
    const doneAt = await page.waitForFunction(() => { const l = document.getElementById('loading'); return !l || l.classList.contains('done') }, null, { timeout: 2000, polling: 16 }).then(() => true, () => false)
    const gone = await page.waitForFunction(() => !document.getElementById('loading'), null, { timeout: 2000 }).then(() => true, () => false)
    await page.waitForTimeout(200)
    if (recording) await link.send('Page.stopScreencast')
    const before = frames.findLastIndex(f => f.at < dissolveAt)
    const looks = before < 0 ? [] : frames.slice(before).map(f => light(Buffer.from(f.data, 'base64')))
    looks.push(light(await page.screenshot()))
    console.log(`  .... ${name}: the place shown at ${ready} ms`)
    check(!!first && first.came - first.paint < 1000, `${name}: its first card came within a second of the first paint (painted at ${first?.paint} ms, came at ${first?.came} ms)`)
    check(card !== null && card > 6, `${name}: the card is drawn over the reel (its box ${card?.toFixed(1)} apart with it and without it, at least 6)`)
    const held = await page.evaluate(() => globalThis.keysHeard)
    await page.keyboard.press('Shift')
    const heard = await page.evaluate(() => globalThis.keysHeard)
    check(pressed && doneAt && held === 0 && heard === 1, `${name}: a key while it loads is held, and one once it is ready is the page's (${held} heard while loading, ${heard - held} after)`)
    check(gone, `${name}: the loader is gone within 2 s of the place being shown`)
    const ends = [looks[0], looks[looks.length - 1]], low = Math.min(...ends) - 14, high = Math.max(...ends) + 14
    check(looks.length >= 3 && looks.every((l) => l >= low && l <= high), `${name}: no flash in the handoff (light ${looks.map((l) => Math.round(l)).join(' → ')}, bounds ${Math.round(low)} to ${Math.round(high)})`)
    const asked = site.asked.filter((a) => /\/sf\/load(?:ing|er)-/.test(a.path)).map((a) => a.path.split('/').pop())
    const mine = mobile ? 'upright' : 'wide', other = mobile ? 'wide' : 'upright'
    check(asked.some((a) => a.startsWith(`loader-card-${mine}-0`)) && asked.every((a) => a.startsWith(`loader-card-${mine}-`)), `${name}: asks for its own framing's cards alone (${asked.join(', ')})`)
  } finally { await context.close(); site.stop() }
}

/** Checks the `'shaders'` stage, Skip button accessibility & callback, and completion of the loader in Chromium. */
const shadersStage = async (name, view, mobile) => {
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
    const mime = (p) => (p.endsWith('.webp') ? 'image/webp' : 'application/octet-stream')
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
    await page.goto(`http://127.0.0.1/sf/index.html`)
    await page.evaluate(() => { globalThis.keysHeard = 0; addEventListener('keydown', () => globalThis.keysHeard++) })

    const init = await page.evaluate(() => {
      const l = document.getElementById('loading')
      return {
        max: l?.querySelector('.bar')?.getAttribute('aria-valuemax'),
        skipHidden: document.querySelector('#loading .skip')?.hidden,
      }
    })
    check(init.max === '100' && init.skipHidden === true,
      `${name}: opens with aria-valuemax=100, and Skip hidden initially`)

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
        noteText: skip?.querySelector('.ask')?.hidden ? skip.querySelector('.ask').textContent : 'open unasked',
        insideRoot: !!(l && btn && l.contains(btn)),
      }
    })
    check(entered.beforeSkipHidden === true && entered.valNow === '58' && entered.label === 'Warming graphics · 0/6' &&
      entered.skipHidden === false &&
      entered.btnText === 'Skip' && /stutter at first while shaders compile/.test(entered.noteText ?? '') &&
      entered.insideRoot,
      `${name}: entering shaders stage shows the manifest count, and accessible Skip inside #loading`)

    // Progress updates keep Skip visible and advance the bar; keyboard activation invokes onSkipShaders and leaves keysHeard=0.
    await page.evaluate(() => {
      globalThis.__skipFired = 0
      globalThis.villageLoading.shaderProgress(3, 6)
      document.querySelector('#loading .skip button')?.focus()
    })
    // (Where the strip rests, not where its entrance has got to.)
    await page.evaluate(() => { for (const a of document.querySelector('#loading .card').getAnimations()) a.finish() })
    const active = await page.evaluate(() => ({
      focused: document.activeElement === document.querySelector('#loading .skip button'),
      skipHidden: document.querySelector('#loading .skip')?.hidden,
      lit: document.querySelectorAll('#loading .bar i[data-on]').length,
      ...(({ card, reel }) => ({ over: Math.round(reel.bottom - card.top), corner: [Math.round(card.top), Math.round(innerWidth - card.right)].join(), tall: Math.round(card.height), cut: document.querySelector('#loading .job p').scrollWidth - document.querySelector('#loading .job p').clientWidth }))({ card: document.querySelector('#loading .card').getBoundingClientRect(), reel: document.querySelector('#loading .reel').getBoundingClientRect() }),
    }))
    check(active.focused && active.skipHidden === false && active.lit === 16, `${name}: Skip button accepts focus inside #loading while shaderProgress updates (${active.lit} LEDs lit at 67%)`)
    check(active.tall <= 90 && active.cut <= 0 && (mobile ? active.over === 0 : active.corner === '16,16'), `${name}: the strip is compact, its words whole, and it ${mobile ? 'covers none of the picture' : 'is in the top-right corner, clear of the cars'} (${active.tall} px tall, ${active.cut} px cut, ${active.over} px over the reel)`)
    // Skip asks first. Esc and Keep loading put the question away, and only Skip anyway skips.
    const asked = () => page.evaluate(() => {
      const ask = document.querySelector('#loading .ask'), r = ask.getBoundingClientRect(), c = document.querySelector('#loading .card').getBoundingClientRect()
      return { open: !ask.hidden, on: document.activeElement?.className.split(' ')[0], fired: globalThis.__skipFired, whole: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight, apart: r.bottom <= c.top || r.top >= c.bottom }
    })
    await page.keyboard.press('Enter')
    const question = await asked()
    await page.keyboard.press('Escape')
    const escaped = await asked()
    await page.keyboard.press('Enter'); await page.keyboard.press('Enter')
    const kept = await asked()
    check(question.open && question.on === 'skip-no' && question.whole && question.apart && !question.fired && !escaped.open && !kept.open && !kept.fired,
      `${name}: Skip asks first, on screen and clear of the strip; Esc and Keep loading go on loading (${JSON.stringify([question, escaped, kept])})`)
    await page.keyboard.press('Enter')
    await page.locator('#loading .skip-yes').focus()
    await page.keyboard.press('Enter')
    const afterSkip = await page.evaluate(() => ({
      skipFired: globalThis.__skipFired,
      keysHeard: globalThis.keysHeard,
      skipHidden: document.querySelector('#loading .skip')?.hidden,
      doneClass: document.getElementById('loading')?.classList.contains('done'),
    }))
    check(afterSkip.skipFired === 1 && afterSkip.keysHeard === 0 && afterSkip.skipHidden === true && afterSkip.doneClass === true,
      `${name}: Skip anyway invokes onSkipShaders once, keeps keys held (keysHeard=0), hides Skip, and calls done()`)

    // Reload and verify normal shader completion path without clicking Skip.
    await page.goto(`http://127.0.0.1/sf/index.html`)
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

    check(completed.cardOpacity === '1', `${name}: the card and reel fade as one layer without exposing a bright picture`)

    // The question goes with the key once there is nothing left to skip, and the LEDs are the finish's own light.
    await page.evaluate(() => localStorage.setItem('vw.hwBuild', JSON.stringify({ enclosure: 'purple-poly', lightingColor: '#4BE8FF' })))
    await page.reload()
    const late = await page.evaluate(() => {
      villageLoading.step('skyline'); villageLoading.onSkipShaders(() => {}); villageLoading.shaderProgress(1, 6)
      document.querySelector('#loading .skip button').click()
      const open = !document.querySelector('#loading .ask').hidden
      const probe = document.querySelector('#loading .bar').appendChild(document.createElement('b')), first = document.querySelector('#loading .bar i')
      probe.style.color = getComputedStyle(first).getPropertyValue('--vx-lamp')
      const led = getComputedStyle(probe).color
      probe.style.color = 'color-mix(in oklab, #4BE8FF 100%, red)'
      const want = getComputedStyle(probe).color
      probe.remove()
      villageLoading.stageProgress('shaders', 0.95)
      localStorage.clear()
      return { open, closed: document.querySelector('#loading .ask').hidden, led, want }
    })
    const near = (a, b) => { const n = (c) => c.match(/-?[\d.]+(?:e-?\d+)?/g).map(Number); return n(a).every((v, i) => Math.abs(v - n(b)[i]) < 0.01) }
    check(late.open && late.closed, `${name}: the question goes away once the graphics are warm`)
    check(near(late.led, late.want), `${name}: the bar's LEDs are the finish's light (${late.led}, expected ${late.want})`)
    if (!mobile) {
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
    if (!mobile) {
      // Read the presented digits during a long task, before JS can catch up.
      // Hold everything behind the clock still, including the heartbeat dot.
      await page.setViewportSize({ width: 420, height: 290 })
      await page.emulateMedia({ reducedMotion: 'reduce' })
      await page.reload()
      await page.addStyleTag({ content: '#loading .reel { display: none }' })
      await page.waitForTimeout(500)
      const box = await page.locator('#loading .timer').boundingBox()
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
          ink += rgb.toString('base64', edge - Math.floor(box.width) * 3, edge)
        }
        readings.add(ink)
      }
      check(readings.size >= 3, `elapsed clock shows at least three distinct seconds while JS is blocked for 3.3 s (saw ${readings.size})`)
    }
    if (!mobile) return
    // The window turns: the same postcard of the other framing dissolves over the one on top, which stays until covered.
    {
      const asked = [], note = (r) => { const card = /loader-card-\w+-\d+/.exec(r.url())?.[0]; if (card) asked.push(card) }
      const top = () => page.evaluate(() => {
        const full = [...document.querySelectorAll('#loading .reel img')].filter((i) => Number(getComputedStyle(i).opacity) > 0.99)
        return /loader-card-\w+-\d+/.exec(full.sort((a, b) => b.style.zIndex - a.style.zIndex)[0]?.src ?? '')?.[0] ?? null
      })
      const settle = async (card) => {
        const tops = []
        for (const until = Date.now() + 5000; Date.now() < until && tops.at(-1) !== card;) { tops.push(await top()); await page.waitForTimeout(50) }
        return [...new Set(tops)]
      }
      const [mine, other] = view.height > view.width ? ['upright', 'wide'] : ['wide', 'upright']
      page.on('request', note)
      await page.reload()
      await settle(`loader-card-${mine}-0`)
      const before = [...asked]
      await page.setViewportSize({ width: view.height, height: view.width })
      const tops = await settle(`loader-card-${other}-0`)
      await page.waitForTimeout(1700)
      const kept = await page.evaluate((mine) => [...document.querySelectorAll('#loading .reel img')].filter((i) => i.src.includes(`loader-card-${mine}-`)).length, mine)
      check(before.length > 0 && before.every((c) => c.includes(`-${mine}-`)), `${name}: before the window turns, its own framing's cards alone (${before.join(', ')})`)
      check(tops.at(-1) === `loader-card-${other}-0` && !tops.includes(null) && kept === 0, `${name}: turned, the same card of the other framing covers it with no gap (${tops.join(' → ')}; ${kept} of the first framing left)`)
      page.off('request', note)
      await page.setViewportSize(view)
    }
    // A public cold launch, with a real browser and a controlled clock. No GPU required.
    await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') })
    await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'))
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.goto(`http://127.0.0.1/sf/index.html`)
    const read = () => page.evaluate(() => {
      const get = (s) => document.querySelector('#loading ' + s)
      return {
        percent: get('.percent').textContent, eta: get('.eta').textContent, elapsed: get('.elapsed').textContent,
        label: get('.bar').getAttribute('aria-valuetext'),
        warning: /taking longer|reload/i.test(get('.card').innerText), skip: !get('.skip').hidden,
        fits: get('.card').scrollWidth <= get('.card').clientWidth,
      }
    })
    await page.evaluate(() => {
      document.documentElement.dataset.publicRelease = ''
      villageLoading.step('gpu')
      villageLoading.arrivalEstimate?.(5000)
    })
    await page.clock.runFor(2100)
    const early = await read()
    check(early.percent === '6%' && early.eta.includes('left'), 'a first launch shows a range without timed percentage creep')
    await page.evaluate(() => {
      villageLoading.stageProgress('world', 0.5, 'Streaming city sectors · 5/10', 4000)
      villageLoading.progress(0.96)
    })
    const first = await read()
    check(first.percent === '36%' && first.label.includes('5/10') && first.eta.includes('left') && first.fits,
      'world count and weighted percentage survive the legacy map hint and give an estimate on mobile')
    await page.evaluate(() => {
      villageLoading.stageProgress('world', 0.5, 'Streaming city sectors · 5/10')
      villageLoading.stageProgress('world', 0.4)
    })
    await page.clock.runFor(1100)
    const live = await read()
    check(live.eta !== 'Waiting' && live.percent === first.percent && live.elapsed !== first.elapsed, 'reduced motion still has a heartbeat with stationary progress')
    await page.clock.runFor(4000)
    const stuck = await read()
    check(stuck.eta === 'Waiting' && !stuck.warning, 'a long wait shows no warning or Reload')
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
    check(compiling.label.includes('12/32') && !compiling.skip, 'the manifest count, and no public Skip')
    await page.clock.runFor(3000)
    await page.evaluate(() => globalThis.releaseMarch(true))
    await page.clock.runFor(2050)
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
    await page.evaluate(() => villageLoading.done())
    await page.clock.runFor(3000)
    check(await page.evaluate(() => !document.querySelector('#loading')), 'handoff removes the loader')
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
    await shadersStage('shaders stage, wide', { width: 1280, height: 720 }, false)
    await shadersStage('shaders stage, upright phone', { width: 390, height: 844 }, true)
  }
  if (!only || only === 'postcards') {
    await reel('postcards, wide (1280 x 720)', { width: 1280, height: 720 }, false)
    await reel('postcards, upright phone (390 x 844)', { width: 390, height: 844 }, true)
  }
} finally {
  await browser.close()
  back()
}
console.log(failures.length ? `\n${failures.length} failed` : '\nall ok')
process.exit(failures.length ? 1 : 0)
