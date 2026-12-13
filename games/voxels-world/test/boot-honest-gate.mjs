// Boot P0 Honest 'Ready Before Camera Handoff' regression check (#1611):
//
//   node games/voxels-world/test/boot-honest-gate.mjs             # fast pure-Node unit suite (runs in `all.mjs` and CI)
//   node games/voxels-world/test/boot-honest-gate.mjs --gpu       # unit suite + live WebGPU SF post-dismiss 10 s gate
//     [--dist <dir>] [--mode street|intro|all] [--seconds 10] [--max-frame-ms 50] [--headed]
//
// Asserts:
//   1. Honest staged ordering (`world-collision` -> `fleet-meshes` -> `shaders-warmup` -> `ready`) and loading.html markup.
//   2. 100% spawn-radius visual (`L0/L1/L2` + inner `L3` sectors + `street-furniture`), `mover` collision, `fleet-lod2` +
//      street fleet, `play-hud`/`realm-ui`/audio, and `'boot'`+`'first5m'` shaders + 2 hidden warmup frames before dismiss.
//   3. Modular `ShaderWarmupProvider` (`#1610` hook) and `PipelineTracker.latePipelineCompiles` / `onLateCompile`.
//   4. Live GPU (`--gpu`): during the first 10 s after loader dismiss (including full 360° camera look-around),
//      zero >50 ms frames, zero late pipeline compiles, and 100% spawn-radius visual+collision+fleet readiness.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { arg, CHROME, has, here, launchChrome, turn } from '../../../engine/test/kit.mjs'
import { createBootGate } from '../places/sf/main/boot-gate.ts'
import { World } from '../../../engine/page/world.ts'
import { installPipelineChokepoint } from '../../../engine/probe/gpu.ts'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

/** Pure-Node unit tests for BootGate state machine, World.spawnRadiusProgress, PipelineTracker late compiles, and loading.html. */
async function runUnitChecks() {
  console.log('\nunit: Boot P0 honest loader gate (#1611)')

  // 1. loading.html honest stages + stageProgress API
  {
    const rawHtml = readFileSync(join(here, 'page/loading.html'), 'utf8')
    const stagesMatch = /const STAGES = (\[[\s\S]*?\])\n/.exec(rawHtml)
    const stages = stagesMatch ? JSON.parse(stagesMatch[1].replaceAll("'", '"')) : []
    check(
      stages.length === 6
        && stages[3]?.[0] === 'world' && stages[3]?.[1] === 'World & collision'
        && stages[4]?.[0] === 'fleet' && stages[4]?.[1] === 'Fleet meshes'
        && stages[5]?.[0] === 'shaders' && stages[5]?.[1] === 'Shaders & warmup',
      'loading.html exposes World & collision -> Fleet meshes -> Shaders & warmup stages',
    )
    check(/stageProgress\s*\(/.test(rawHtml), 'loading.html implements stageProgress() on villageLoading')
  }

  // 2. Staged ordering, overlapping prep, #1610 ShaderWarmupProvider hook, 2 hidden warmup frames, and final chokepoint seal
  {
    const events = []
    const steps = []
    let sectorsReady = 0
    const sectorsTotal = 10
    let surveyReady = false
    let mainTilesResolve, furnitureResolve, moverResolve, lod2Resolve, huskResolve, streetResolve, uiResolve, audioResolve
    let shaderReady = false
    let shaderCompiled = 0
    const shaderTotal = 4
    let markedFinal = false
    let gpuDone = false
    let providerWarmed = false
    let warmupFrames = 0

    const gate = createBootGate({
      enabled: true,
      spawnRadiusM: 280,
      hiddenWarmupFrames: 2,
      pollMs: 5,
      stageTimeoutMs: 5000,
      getSpawnCenterCells: () => [521250, 180, 663400],
      checkWorldSectors: () => ({
        ready: sectorsReady,
        total: sectorsTotal,
        share: sectorsReady / sectorsTotal,
        done: sectorsReady >= sectorsTotal,
      }),
      isSurveyReady: () => surveyReady,
      ensureMainTiles: () => new Promise((r) => { mainTilesResolve = r }),
      ensureFurniture: () => new Promise((r) => { furnitureResolve = r }),
      ensureMoverCollision: () => new Promise((r) => { moverResolve = r }),
      awaitFleetLod2: () => new Promise((r) => { lod2Resolve = r }),
      awaitHuskWarm: () => new Promise((r) => { huskResolve = r }),
      ensureStreetReady: () => new Promise((r) => { streetResolve = r }),
      awaitUiReady: () => new Promise((r) => { uiResolve = r }),
      soundEnabled: true,
      awaitAudioReady: () => new Promise((r) => { audioResolve = r }),
      warmBootAndFirst5mShaders: async () => {
        events.push('shaders-start')
        shaderCompiled = shaderTotal
        shaderReady = true
        events.push('shaders-done')
      },
      getShaderStatus: () => ({
        ready: shaderReady,
        skipped: false,
        compiled: shaderCompiled,
        total: shaderTotal,
        latePipelineCompiles: 0,
      }),
      runHiddenWarmupFrames: async (count) => {
        events.push(`hidden-frames:${count}`)
        assert.equal(markedFinal, false, 'markPipelinesReadyFinal must not fire before hidden warmup frames')
        warmupFrames = count
        return count
      },
      waitGpuWorkDone: async () => {
        events.push('gpu-work-done')
        gpuDone = true
      },
      markPipelinesReadyFinal: () => {
        events.push('mark-final')
        markedFinal = true
      },
      loader: {
        step: (s) => { steps.push(s); events.push(`step:${s}`) },
        stageProgress: () => {},
        shaderProgress: () => {},
      },
    })

    // Register external #1610 ShaderWarmupProvider before run()
    gate.registerShaderProvider({
      id: 'test-pipeline-registry',
      phases: ['boot', 'first5m'],
      async warm() {
        events.push('provider-warm')
        providerWarmed = true
      },
      get latePipelineCompiles() { return 0 },
    })

    const runP = gate.run()
    await new Promise((r) => setTimeout(r, 15))
    check(gate.snapshot().stage === 'world-collision' && !gate.ready, 'gate holds in world-collision while Stage 1 is pending')

    // Complete fleet/UI early (overlapping I/O), verify gate STILL stays in Stage 1 until sectors+collision complete
    lod2Resolve({ archetypes: 8, gpuBytes: 1_500_000 })
    huskResolve(true)
    streetResolve(true)
    uiResolve({ realmUi: true, playHud: true })
    audioResolve(true)
    await new Promise((r) => setTimeout(r, 15))
    check(gate.snapshot().stage === 'world-collision' && !gate.ready, 'overlapping Stage 2 completion never bypasses Stage 1 world+collision')

    // Finish Stage 1
    surveyReady = true
    mainTilesResolve(true)
    furnitureResolve(true)
    moverResolve(true)
    sectorsReady = sectorsTotal

    const snap = await runP
    check(snap.ready === true && snap.stage === 'ready' && snap.degraded.length === 0,
      `gate resolves ready with zero degraded subsystems (degraded=${JSON.stringify(snap.degraded)})`)
    check(
      snap.world.sectorsDone && snap.world.surveyReady && snap.world.mainTilesReady && snap.world.furnitureReady && snap.world.moverCollisionReady,
      'Stage 1 snapshot reports 100% world + furniture + mover collision readiness',
    )
    check(
      snap.fleet.lod2Ready && snap.fleet.lod2Archetypes === 8 && snap.fleet.huskWarmReady && snap.fleet.streetReady,
      'Stage 2 snapshot reports fleet LOD2 + huskWarm + street readiness',
    )
    check(
      snap.uiAudio.playHudReady && snap.uiAudio.realmUiReady && snap.uiAudio.audioReady,
      'Stage 2 snapshot reports playHud + realmUi + audio readiness',
    )
    check(
      snap.shaders.bootAndFirst5mReady && snap.shaders.hiddenWarmupFrames === 2 && snap.shaders.gpuWorkDone && providerWarmed && markedFinal && gpuDone && warmupFrames === 2,
      'Stage 3 runs shaders, external #1610 provider, 2 hidden warmup frames, GPU drain, then seals chokepoint',
    )
    check(
      steps.join(',') === 'world,fleet,shaders',
      `loader steps emitted strictly in order (${steps.join(' -> ')})`,
    )
    const idxShaders = events.indexOf('shaders-done')
    const idxProvider = events.indexOf('provider-warm')
    const idxHidden = events.indexOf('hidden-frames:2')
    const idxGpu = events.indexOf('gpu-work-done')
    const idxFinal = events.indexOf('mark-final')
    check(
      idxShaders >= 0 && idxProvider > idxShaders && idxHidden > idxProvider && idxGpu > idxHidden && idxFinal > idxGpu,
      `Stage 3 strict sequence verified (${events.filter((e) => !e.startsWith('step:')).join(' -> ')})`,
    )
  }

  // 3. Arrival goal shift re-ensures mainTiles + moverCollision at the shifted landing spot
  {
    let center = [1000, 100, 1000]
    let sectorsReady = false
    const mainCalls = []
    const moverCalls = []
    const gate = createBootGate({
      enabled: true,
      pollMs: 5,
      stageTimeoutMs: 3000,
      getSpawnCenterCells: () => center,
      checkWorldSectors: (c) => {
        const atNew = Math.hypot(c[0] - 50000, c[2] - 60000) < 10
        return { ready: atNew && sectorsReady ? 4 : 0, total: 4, share: atNew && sectorsReady ? 1 : 0, done: atNew && sectorsReady }
      },
      isSurveyReady: () => true,
      ensureMainTiles: async (x, z) => { mainCalls.push([x, z]); return true },
      ensureFurniture: async () => true,
      ensureMoverCollision: async (x, z) => { moverCalls.push([x, z]); return true },
      awaitFleetLod2: async () => ({ archetypes: 4, gpuBytes: 500_000 }),
      awaitHuskWarm: async () => true,
      ensureStreetReady: async () => true,
      awaitUiReady: async () => ({ realmUi: true, playHud: true }),
      soundEnabled: false,
      awaitAudioReady: async () => true,
      warmBootAndFirst5mShaders: async () => {},
      getShaderStatus: () => ({ ready: true, skipped: false, compiled: 1, total: 1, latePipelineCompiles: 0 }),
      runHiddenWarmupFrames: async (n) => n,
      waitGpuWorkDone: async () => {},
      markPipelinesReadyFinal: () => {},
      loader: { step() {}, stageProgress() {}, shaderProgress() {} },
    })
    const runP = gate.run()
    await new Promise((r) => setTimeout(r, 15))
    center = [50000, 100, 60000]
    await new Promise((r) => setTimeout(r, 20))
    sectorsReady = true
    const snap = await runP
    check(
      mainCalls.length === 2 && mainCalls[1][0] === 50000 && moverCalls.length === 2 && moverCalls[1][0] === 50000 && snap.degraded.length === 0,
      'spawn center shift (>32 m) re-ensures main tiles and mover collision at arrival goal',
    )
  }

  // 4. Honest degradation reporting when subsystems fail (never silently green)
  {
    const gate = createBootGate({
      enabled: true,
      pollMs: 5,
      stageTimeoutMs: 2000,
      getSpawnCenterCells: () => [0, 0, 0],
      checkWorldSectors: () => ({ ready: 1, total: 1, share: 1, done: true }),
      isSurveyReady: () => true,
      ensureMainTiles: async () => true,
      ensureFurniture: async () => false,
      ensureMoverCollision: async () => false,
      awaitFleetLod2: async () => null,
      awaitHuskWarm: async () => true,
      ensureStreetReady: async () => true,
      awaitUiReady: async () => ({ realmUi: true, playHud: false }),
      soundEnabled: true,
      awaitAudioReady: async () => false,
      warmBootAndFirst5mShaders: async () => {},
      getShaderStatus: () => ({ ready: true, skipped: false, compiled: 1, total: 1, latePipelineCompiles: 0 }),
      runHiddenWarmupFrames: async () => 1,
      waitGpuWorkDone: async () => {},
      markPipelinesReadyFinal: () => {},
      loader: { step() {}, stageProgress() {}, shaderProgress() {} },
    })
    const tDegraded0 = performance.now()
    const snap = await gate.run()
    const degradedMs = performance.now() - tDegraded0
    const wantDegraded = ['street-furniture', 'mover-collision', 'fleet-lod2', 'play-hud', 'audio', 'hidden-warmup-frames']
    check(
      wantDegraded.every((d) => snap.degraded.includes(d)),
      `failed subsystems recorded honestly in degraded (${snap.degraded.join(', ')})`,
    )
    check(
      degradedMs < 500,
      `failed Stage 1 deps settle promptly without stalling until stageTimeoutMs (${Math.round(degradedMs)} ms < 500 ms)`,
    )
  }

  // 4b. Device loss / abort (`isStopped`) never falsely reports `ready=true` and records `'stopped'`
  {
    let stopped = false
    const gate = createBootGate({
      enabled: true,
      pollMs: 5,
      stageTimeoutMs: 5000,
      getSpawnCenterCells: () => [0, 0, 0],
      checkWorldSectors: () => ({ ready: 0, total: 10, share: 0, done: false }),
      isSurveyReady: () => false,
      ensureMainTiles: () => new Promise(() => {}),
      ensureFurniture: () => new Promise(() => {}),
      ensureMoverCollision: () => new Promise(() => {}),
      awaitFleetLod2: () => new Promise(() => {}),
      awaitHuskWarm: () => new Promise(() => {}),
      ensureStreetReady: () => new Promise(() => {}),
      awaitUiReady: () => new Promise(() => {}),
      soundEnabled: false,
      awaitAudioReady: async () => true,
      warmBootAndFirst5mShaders: async () => {},
      getShaderStatus: () => ({ ready: false, skipped: false, compiled: 0, total: 1, latePipelineCompiles: 0 }),
      runHiddenWarmupFrames: async (n) => n,
      waitGpuWorkDone: async () => {},
      markPipelinesReadyFinal: () => {},
      loader: { step() {}, stageProgress() {}, shaderProgress() {} },
      isStopped: () => stopped,
    })
    const runP = gate.run()
    setTimeout(() => { stopped = true }, 20)
    const snap = await runP
    check(
      snap.ready === false && snap.stage !== 'ready' && snap.degraded.includes('stopped'),
      `isStopped/device.lost aborts honestly with ready=false and degraded=['stopped'] (stage=${snap.stage})`,
    )
  }

  // 4c. Skip during Stage 3 short-circuits external providers and hidden warmup frames
  {
    let skipped = false
    let providerRan = false
    let hiddenFramesRan = 0
    const gate = createBootGate({
      enabled: true,
      pollMs: 5,
      stageTimeoutMs: 3000,
      getSpawnCenterCells: () => [0, 0, 0],
      checkWorldSectors: () => ({ ready: 1, total: 1, share: 1, done: true }),
      isSurveyReady: () => true,
      ensureMainTiles: async () => true,
      ensureFurniture: async () => true,
      ensureMoverCollision: async () => true,
      awaitFleetLod2: async () => ({ archetypes: 4, gpuBytes: 500_000 }),
      awaitHuskWarm: async () => true,
      ensureStreetReady: async () => true,
      awaitUiReady: async () => ({ realmUi: true, playHud: true }),
      soundEnabled: false,
      awaitAudioReady: async () => true,
      warmBootAndFirst5mShaders: async () => { skipped = true },
      getShaderStatus: () => ({ ready: false, skipped, compiled: 0, total: 4, latePipelineCompiles: 0 }),
      runHiddenWarmupFrames: async (n) => { hiddenFramesRan = n; return n },
      waitGpuWorkDone: async () => {},
      markPipelinesReadyFinal: () => {},
      loader: { step() {}, stageProgress() {}, shaderProgress() {} },
    })
    gate.registerShaderProvider({
      id: 'skip-test-provider',
      phases: ['boot', 'first5m'],
      async warm() { providerRan = true },
    })
    const snap = await gate.run()
    check(
      snap.shaders.skipped === true && !providerRan && hiddenFramesRan === 0,
      'Skip during Stage 3 short-circuits external providers and hidden warmup frames cleanly',
    )
  }

  // 5. World.spawnRadiusProgress (radius + forward runway corridor + STALE/MISSING slots + farFrom cutoff)
  {
    const makeLevel = (index, grid, origin, states) => ({
      index,
      grid,
      origin,
      state: states,
      slot(sx, sy, sz) {
        const [gx, gy, gz] = grid
        const mod = (a, b) => ((a % b) + b) % b
        return (mod(sz, gz) * gy + mod(sy, gy)) * gx + mod(sx, gx)
      },
    })
    // World slot states: MISSING=0, QUEUED=1, FLYING=2, READY=3, STALE=4
    const READY = 3, STALE = 4, MISSING = 0
    // Level 0: 4x1x4 sectors, sector size = 64 cells, origin = [-2, 0, -2] -> covers [-128, 128]
    const l0States = new Uint8Array(16).fill(READY)
    // Mark (sx=0, sy=0, sz=0) inside 80-cell radius as STALE (4) -> mod(0,4)=0, slot=0
    l0States[0] = STALE
    // Level 1: 4x1x4 sectors, sector size = 128 cells, origin = [-2, 0, -2] -> covers [-256, 256]
    const l1States = new Uint8Array(16).fill(READY)
    // Mark (sx=1, sy=0, sz=0) along +X runway corridor ([128,256] x [0,128]) as MISSING (0) -> mod(1,4)=1, mod(0,4)=0, slot=1
    l1States[1] = MISSING
    // Level 4 (>= farFrom = 4): all MISSING — must be ignored by default levels
    const l4States = new Uint8Array(16).fill(MISSING)

    const fakeWorld = Object.create(World.prototype)
    fakeWorld.farFrom = 4
    fakeWorld.levels = [
      makeLevel(0, [4, 1, 4], [-2, 0, -2], l0States),
      makeLevel(1, [4, 1, 4], [-2, 0, -2], l1States),
      makeLevel(4, [4, 1, 4], [-2, 0, -2], l4States),
    ]

    const pRadiusOnly = fakeWorld.spawnRadiusProgress([0, 0, 0], 80)
    // Within 80 cells + halfDiag: 12 inner L0 columns + 4 central L1 columns = 16 columns total; L1(1,0) is outside radius.
    check(
      !pRadiusOnly.done && pRadiusOnly.total === 16 && pRadiusOnly.ready === 15,
      `spawnRadiusProgress detects STALE L0 slot and ignores L4>=farFrom & out-of-radius L1 (${pRadiusOnly.ready}/${pRadiusOnly.total})`,
    )
    // Fix L0 STALE slot -> radius-only is now 100% done
    l0States[0] = READY
    const pRadiusFixed = fakeWorld.spawnRadiusProgress([0, 0, 0], 80)
    check(
      pRadiusFixed.done && pRadiusFixed.ready === 16 && pRadiusFixed.total === 16,
      `spawnRadiusProgress hits 100% once L0 STALE slot becomes READY (${pRadiusFixed.ready}/${pRadiusFixed.total})`,
    )
    // Add forward runway corridor along +X to x=220 -> now includes L1(sx=1, sz=0) which is MISSING!
    const pCorridor = fakeWorld.spawnRadiusProgress([0, 0, 0], 80, undefined, { to: [220, 0], halfWidthCells: 40 })
    check(
      !pCorridor.done && pCorridor.total === 18 && pCorridor.ready === 17,
      `spawnRadiusProgress catches MISSING sector inside forward Bay Bridge runway corridor (${pCorridor.ready}/${pCorridor.total})`,
    )
    l1States[1] = READY
    const pCorridorDone = fakeWorld.spawnRadiusProgress([0, 0, 0], 80, undefined, { to: [220, 0], halfWidthCells: 40 })
    check(
      pCorridorDone.done && pCorridorDone.share === 1 && pCorridorDone.ready === 18,
      `spawnRadiusProgress completes corridor once runway sector uploads (${pCorridorDone.ready}/${pCorridorDone.total})`,
    )
  }

  // 6. PipelineTracker.latePipelineCompiles + onLateCompile
  {
    const lateEvents = []
    const fakeDev = {
      createRenderPipeline: (d) => ({ label: d?.label ?? '' }),
      createComputePipeline: (d) => ({ label: d?.label ?? '' }),
      createRenderPipelineAsync: async (d) => ({ label: d?.label ?? '' }),
      createComputePipelineAsync: async (d) => ({ label: d?.label ?? '' }),
    }
    const tracker = installPipelineChokepoint(fakeDev)
    tracker.onLateCompile((ev) => lateEvents.push(ev))
    // Before ready: neither sync nor async counts as late
    fakeDev.createRenderPipeline({ label: 'boot-march' })
    await fakeDev.createComputePipelineAsync({ label: 'boot-gi' })
    check(tracker.latePipelineCompiles === 0 && lateEvents.length === 0,
      'boot-phase sync/async pipeline compiles do not count as latePipelineCompiles')

    tracker.markReady(true)
    // Studio/tool labels are excluded
    fakeDev.createRenderPipeline({ label: 'studio-wireframe' })
    await fakeDev.createComputePipelineAsync({ label: 'shader-probe' })
    check(tracker.latePipelineCompiles === 0 && lateEvents.length === 0,
      'studio/tool pipelines after ready are excluded from latePipelineCompiles')

    // Non-tool post-ready sync and async compiles ARE counted
    fakeDev.createRenderPipeline({ label: 'late-car-glass' })
    await fakeDev.createComputePipelineAsync({ label: 'late-smoke-sim' })
    const snap = tracker.snapshot()
    check(
      tracker.latePipelineCompiles === 2 && snap.latePipelineCompiles === 2 && snap.lateAsyncAfterReady === 1 && lateEvents.length === 2,
      `post-ready sync + async gameplay compiles tracked accurately (late=${snap.latePipelineCompiles}, sync=${snap.syncAfterReady}, async=${snap.lateAsyncAfterReady})`,
    )
    tracker.resetWindow()
    check(tracker.latePipelineCompiles === 0, 'resetWindow() clears latePipelineCompiles')
  }
}

/** Live WebGPU SF regression gate (`--gpu`): asserts zero >50 ms frames, zero late compiles, and 100% readiness for 10 s after dismiss. */
async function runGpuChecks() {
  const dist = resolve(arg('dist', process.env.ENGINE_SF_DIST ?? join(here, 'dist-sf')))
  if (!existsSync(join(dist, 'sf', 'index.html'))) {
    throw new Error(`Missing built SF folder at ${join(dist, 'sf', 'index.html')}; pass --dist <dir>`)
  }
  const modeArg = arg('mode', 'street')
  const seconds = Math.max(3, Number(arg('seconds', '10')))
  const maxFrameMs = Math.max(20, Number(arg('max-frame-ms', '50')))
  const modes = modeArg === 'all' ? ['street', 'intro'] : [modeArg]

  // Check if the supplied dist-sf release includes the newer `patrol` + `furia` models for full Act 0 intro.
  const indexHtmlText = readFileSync(join(dist, 'sf', 'index.html'), 'utf8')
  const carsDirMatch = /"cars":"([^"]+)"/.exec(indexHtmlText)
  const carsIndexPath = carsDirMatch ? join(dist, 'sf', carsDirMatch[1], 'index.json') : ''
  const distHasPatrol = Boolean(carsIndexPath && existsSync(carsIndexPath) && readFileSync(carsIndexPath, 'utf8').includes('"patrol"'))

  const { overlay } = await import('./sf-overlay.mjs')
  const site = await overlay(dist, here)
  const giveBack = await turn()
  const browser = await launchChrome({
    ...CHROME,
    headless: !has('headed'),
    args: [...CHROME.args, '--disable-blink-features=AutomationControlled'],
  })

  try {
    for (const mode of modes) {
      console.log(`\ngpu: Boot P0 live SF check (${mode}, ${seconds}s post-dismiss window, ceiling=${maxFrameMs} ms)`)
      const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1, bypassCSP: true })
      const page = await context.newPage()
      const pageErrors = []
      page.on('pageerror', (e) => pageErrors.push(e.message))

      // Install frame-gap + loader-dismiss observer before page scripts execute.
      await page.addInitScript(() => {
        const obs = (globalThis.__bootGateObs = {
          dismissedAt: 0,
          gaps: [],
          over50: [],
          lastRaf: 0,
          active: false,
          stagesSeen: [],
        })
        const pollStage = () => {
          const el = document.querySelector('#loading .stage')
          const txt = el?.textContent?.trim()
          if (txt && obs.stagesSeen.at(-1) !== txt) obs.stagesSeen.push(txt)
        }
        const tick = (now) => {
          pollStage()
          const loaderEl = document.getElementById('loading')
          const gone = !loaderEl || loaderEl.classList.contains('gone') || getComputedStyle(loaderEl).opacity === '0'
          const gateDismissed = Boolean(globalThis.engine?.bootGate?.dismissed)
          if (!obs.active && (gateDismissed || gone) && globalThis.engine?.bootGate?.ready) {
            obs.active = true
            obs.dismissedAt = now
            obs.lastRaf = now
          } else if (obs.active) {
            const gap = now - obs.lastRaf
            obs.lastRaf = now
            obs.gaps.push(gap)
            if (gap > 50) {
              obs.over50.push({
                tMs: Math.round(now - obs.dismissedAt),
                gapMs: Math.round(gap * 10) / 10,
                laps: globalThis.engine?.laps ? { ...globalThis.engine.laps } : null,
                lateCompiles: globalThis.engine?.shaders?.latePipelineCompiles ?? 0,
              })
            }
          }
          requestAnimationFrame(tick)
        }
        requestAnimationFrame(tick)
      })

      const queryStr = mode === 'intro'
        ? (distHasPatrol ? '?intro=1&sound=0' : '?intro=1&from=1980&handover=1980&police=saloon&sound=0')
        : mode === 'arrival'
          ? '?sound=0'
          : '?arrival=0&first=0&at=52125,18,66340&look=35,-8&sound=0'
      const targetUrl = `${site.url}/sf/index.html${queryStr}`
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 })

      // Wait for bootGate to finish and loader to dismiss (up to 90 s on cold Steam Deck GPU).
      const waitStart = Date.now()
      try {
        await page.waitForFunction(
          () => Boolean(globalThis.engine?.bootGate?.ready && globalThis.engine?.bootGate?.dismissed),
          undefined,
          { timeout: 90_000 },
        )
      } catch (err) {
        const diag = await page.evaluate(() => ({
          bootGate: globalThis.engine?.bootGate ?? null,
          intro: globalThis.engine?.intro ? { state: globalThis.engine.intro.state, scene: globalThis.engine.intro.scene } : null,
          shaders: globalThis.engine?.shaders ?? null,
          seen: globalThis.engine?.seen ?? null,
        })).catch(() => null)
        console.error(`  diag [${mode}] timed out waiting for bootGate dismiss:`, JSON.stringify(diag))
        throw err
      }
      const bootWallMs = Date.now() - waitStart

      const atDismiss = await page.evaluate(() => {
        const bg = globalThis.engine?.bootGate
        const pipeSnap = globalThis.engine?.gpu?.pipelines?.snapshot?.() ?? null
        const fleetReady = globalThis.engine?.fleetLod2Ready?.() ?? false
        return {
          bootGate: bg,
          fleetLod2Ready: fleetReady,
          shaders: globalThis.engine?.shaders ? {
            ready: globalThis.engine.shaders.ready,
            skipped: globalThis.engine.shaders.skipped,
            compiled: globalThis.engine.shaders.compiled,
            total: globalThis.engine.shaders.total,
            latePipelineCompiles: globalThis.engine.shaders.latePipelineCompiles,
          } : null,
          pipeSnap,
          hudMounted: Boolean(globalThis.engine?.playHud && globalThis.engine?.realmControls),
          furnitureKnown: globalThis.engine?.furniture?.known ?? 0,
          introState: globalThis.engine?.intro ? { state: globalThis.engine.intro.state, scene: globalThis.engine.intro.scene, events: globalThis.engine.intro.events } : null,
          stagesSeen: globalThis.__bootGateObs?.stagesSeen ?? [],
        }
      })

      console.log(`  info [${mode}] boot wall time: ${bootWallMs} ms (gateReadyAt=${Math.round(atDismiss.bootGate.readyAtMs)} ms, dismissedAt=${Math.round(atDismiss.bootGate.dismissedAtMs)} ms), sectors=${atDismiss.bootGate.world.sectorsReady}/${atDismiss.bootGate.world.sectorsTotal}, lod2=${atDismiss.bootGate.fleet.lod2Archetypes} archetypes, shaders=${atDismiss.shaders?.compiled}/${atDismiss.shaders?.total}, warmupFrames=${atDismiss.bootGate.shaders.hiddenWarmupFrames}`)
      if (atDismiss.introState) {
        console.log(`  info [${mode}] intro=${atDismiss.introState.state}/${atDismiss.introState.scene} events=${JSON.stringify(atDismiss.introState.events)}`)
      }
      if (atDismiss.bootGate.degraded.length > 0) {
        console.log(`  warn [${mode}] degraded: ${atDismiss.bootGate.degraded.join(', ')}`)
      }

      check(atDismiss.bootGate.ready && atDismiss.bootGate.dismissed, `[${mode}] bootGate reached ready + dismissed`)
      check(atDismiss.bootGate.degraded.length === 0, `[${mode}] zero degraded boot subsystems (${atDismiss.bootGate.degraded.join(', ') || 'none'})`)
      check(
        atDismiss.bootGate.world.sectorsDone && atDismiss.bootGate.world.surveyReady && atDismiss.bootGate.world.mainTilesReady && atDismiss.bootGate.world.furnitureReady && atDismiss.bootGate.world.moverCollisionReady,
        `[${mode}] 100% spawn-radius visual (${atDismiss.bootGate.world.sectorsReady}/${atDismiss.bootGate.world.sectorsTotal}) + furniture + mover collision ready at dismiss`,
      )
      check(
        atDismiss.fleetLod2Ready && atDismiss.bootGate.fleet.lod2Ready && atDismiss.bootGate.fleet.huskWarmReady && atDismiss.bootGate.fleet.streetReady,
        `[${mode}] 100% fleet LOD2 (${atDismiss.bootGate.fleet.lod2Archetypes} archetypes) + street fleet ready at dismiss`,
      )
      check(
        atDismiss.hudMounted && atDismiss.bootGate.uiAudio.playHudReady && atDismiss.bootGate.uiAudio.realmUiReady,
        `[${mode}] play-hud and realm-ui initialized before dismiss`,
      )
      check(
        atDismiss.bootGate.shaders.bootAndFirst5mReady && atDismiss.bootGate.shaders.hiddenWarmupFrames >= 2 && atDismiss.bootGate.shaders.gpuWorkDone,
        `[${mode}] boot+first5m shaders + ${atDismiss.bootGate.shaders.hiddenWarmupFrames} hidden warmup frames + GPU drain completed before dismiss`,
      )

      if (mode === 'street') {
        check(atDismiss.furnitureKnown > 0, `[${mode}] street-furniture loaded around spawn (${atDismiss.furnitureKnown} items)`)
      }

      // Post-dismiss 10 s observation window: smoothly pan camera 360° (in street mode) to expose all surrounding blocks & cars.
      // In arrival mode, wait for the aerial map drop to hand off to the player (`explore.state === 'in'`) before opening the 10 s on-foot window.
      if (mode === 'arrival') {
        await page.waitForFunction(() => globalThis.engine?.explore?.state === 'in', undefined, { timeout: 30_000 })
        await page.evaluate(() => {
          const obs = globalThis.__bootGateObs
          if (obs) { obs.gaps.length = 0; obs.over50.length = 0; obs.dismissedAt = performance.now(); obs.lastRaf = obs.dismissedAt }
        })
      }
      const startYaw = mode === 'street' ? await page.evaluate(() => globalThis.engine?.pose?.yaw ?? 0) : 0
      const windowMs = seconds * 1000
      const panSteps = 40
      const stepMs = Math.floor(windowMs / panSteps)
      for (let i = 0; i < panSteps; i++) {
        if (mode === 'street') {
          await page.evaluate((deltaYaw) => {
            if (globalThis.engine?.pose) globalThis.engine.pose.yaw += deltaYaw
          }, (Math.PI * 2) / panSteps)
        }
        await page.waitForTimeout(stepMs)
      }
      if (mode === 'street') {
        const endYaw = await page.evaluate(() => globalThis.engine?.pose?.yaw ?? 0)
        check(Math.abs((endYaw - startYaw) - Math.PI * 2) < 0.25, `[${mode}] 360° camera look-around completed (deltaYaw=${(endYaw - startYaw).toFixed(2)} rad)`)
      }

      const afterWindow = await page.evaluate((limitMs) => {
        const obs = globalThis.__bootGateObs
        const gaps = obs?.gaps ?? []
        const sorted = [...gaps].sort((a, b) => a - b)
        const p50 = sorted[Math.floor(sorted.length * 0.5)] ?? 0
        const p95 = sorted[Math.floor(sorted.length * 0.95)] ?? 0
        const maxGap = sorted.at(-1) ?? 0
        const overLimit = gaps.filter((g) => g > limitMs)
        const pipeSnap = globalThis.engine?.gpu?.pipelines?.snapshot?.() ?? null
        const bg = globalThis.engine?.bootGate
        return {
          frames: gaps.length,
          p50: Math.round(p50 * 10) / 10,
          p95: Math.round(p95 * 10) / 10,
          maxGap: Math.round(maxGap * 10) / 10,
          overLimitCount: overLimit.length,
          over50Samples: (obs?.over50 ?? []).slice(0, 10),
          latePipelineCompiles: globalThis.engine?.shaders?.latePipelineCompiles ?? 0,
          bootGateLateCompiles: bg?.shaders?.latePipelineCompiles ?? 0,
          lateCompilesDetail: pipeSnap?.lateCompiles ?? [],
          syncAfterReady: pipeSnap?.syncAfterReady ?? 0,
          lateAsyncAfterReady: pipeSnap?.lateAsyncAfterReady ?? 0,
        }
      }, maxFrameMs)

      console.log(`  info [${mode}] ${seconds}s post-dismiss: ${afterWindow.frames} frames, p50=${afterWindow.p50} ms, p95=${afterWindow.p95} ms, max=${afterWindow.maxGap} ms, >${maxFrameMs}ms=${afterWindow.overLimitCount}, lateCompiles=${afterWindow.latePipelineCompiles}`)
      if (afterWindow.lateCompilesDetail.length > 0) {
        console.log(`  diag [${mode}] late compiles:`, JSON.stringify(afterWindow.lateCompilesDetail))
      }
      if (afterWindow.over50Samples.length > 0) {
        console.log(`  diag [${mode}] slow frames:`, JSON.stringify(afterWindow.over50Samples))
      }

      check(pageErrors.length === 0, `[${mode}] zero uncaught page errors (${pageErrors.join('; ') || 'none'})`)
      check(afterWindow.frames >= 30, `[${mode}] captured steady animation frames (${afterWindow.frames} frames in ${seconds}s)`)
      check(
        afterWindow.latePipelineCompiles === 0 && afterWindow.bootGateLateCompiles === 0 && afterWindow.syncAfterReady === 0 && afterWindow.lateAsyncAfterReady === 0,
        `[${mode}] zero late pipeline compiles during first ${seconds}s after dismiss (late=${afterWindow.latePipelineCompiles})`,
      )
      check(
        afterWindow.overLimitCount === 0,
        `[${mode}] zero >${maxFrameMs} ms frames during first ${seconds}s after dismiss (max=${afterWindow.maxGap} ms, over=${afterWindow.overLimitCount})`,
      )

      await context.close()
    }
  } finally {
    await browser.close()
    giveBack()
    site.stop()
  }
}

await runUnitChecks()
if (has('gpu')) {
  await runGpuChecks()
}
console.log(failures.length ? `\n${failures.length} failed` : '\nall boot-honest-gate checks ok')
process.exit(failures.length ? 1 : 0)
