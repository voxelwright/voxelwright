// Boot P0 Honest 'Ready Before Camera Handoff' regression check (#1611):
//
//   node games/voxels-world/test/boot-honest-gate.mjs             # fast pure-Node unit suite (runs in `all.mjs` and CI)
//   node games/voxels-world/test/boot-honest-gate.mjs --gpu       # unit suite + live WebGPU SF post-dismiss 10 s gate
//     [--dist <dir>] [--mode street|intro|arrival|all] [--seconds 10] [--max-frame-ms 50] [--headed]
//   node games/voxels-world/test/boot-honest-gate.mjs --matrix    # live packaged SF optional/critical failure injection + repeated restart (#1669)
//   node games/voxels-world/test/boot-honest-gate.mjs --webkit    # macOS WKWebView live packaged SF boot, warm reload & teardown (#1669)
//
// Asserts:
//   1. Honest staged ordering (`world-collision` -> `fleet-meshes` -> `shaders-warmup` -> `ready`) and loading.html markup.
//   2. 100% spawn-radius visual (`L0/L1/L2` + inner `L3` sectors + `street-furniture`), `mover` collision, mesh car
//      warmup + street fleet, `play-hud`/`realm-ui`/audio, and `'boot'`+`'first5m'` shaders + 2 hidden warmup frames before dismiss.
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
      stages.length === 7 && stages[6]?.[0] === 'handoff'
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
    const reports = []
    let sectorsReady = 0
    const sectorsTotal = 10
    let surveyReady = false
    let mainTilesResolve, furnitureResolve, moverResolve, huskResolve, streetResolve, uiResolve, audioResolve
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
      worldTimeoutMs: 90_000,
      shaderTimeoutMs: 360_000,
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
      awaitHuskWarm: () => new Promise((r) => { huskResolve = r }),
      ensureStreetReady: () => new Promise((r) => { streetResolve = r }),
      awaitUiReady: () => new Promise((r) => { uiResolve = r }),
      soundEnabled: true,
      awaitAudioReady: () => new Promise((r) => { audioResolve = r }),
      warmBootAndFirst5mShaders: async ({ maxMs }) => {
        check(maxMs === 360_000, 'shader batches get their own deadline without extending world or fleet waits')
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
        stageProgress: (...args) => reports.push(args),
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
      snap.fleet.huskWarmReady && snap.fleet.streetReady && !('lod2Ready' in snap.fleet),
      'Stage 2 snapshot reports huskWarm + street readiness (no retired fleet LOD2 field, #2239)',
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
    check(reports.some(([stage, , detail, timeout]) => stage === 'world' && detail && timeout === 90_000)
      && reports.some(([stage, , , timeout]) => stage === 'fleet' && timeout === 5000)
      && reports.some(([, , detail]) => detail?.includes('/10'))
      && reports.some(([, , detail]) => detail === 'Drawing the first frames')
      && reports.at(-1)[2] === 'Finishing the first frames', 'gate reports the timeout, live sector count, warm frames and queue drain')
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
    const wantDegraded = ['street-furniture', 'mover-collision', 'play-hud', 'audio', 'hidden-warmup-frames']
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

  // 7. Individual optional & critical failure injection, structured diagnostics, retry/recovery, and repeated restart (#1669)
  {
    const baseDeps = (overrides = {}) => {
      const state = {
        steps: [],
        loaderFailed: false,
        markedFinal: false,
        requiredFailures: [],
        recoveries: [],
        calls: { mainTiles: 0, furniture: 0, mover: 0, husk: 0, street: 0, ui: 0, audio: 0, shaders: 0, warmup: 0, gpuDone: 0 },
      }
      const deps = {
        enabled: true,
        pollMs: 5,
        stallMs: 500,
        stageTimeoutMs: 2000,
        getSpawnCenterCells: () => [521250, 180, 663400],
        checkWorldSectors: () => ({ ready: 10, total: 10, share: 1, done: true }),
        isSurveyReady: () => true,
        ensureMainTiles: async () => { state.calls.mainTiles++; return true },
        ensureFurniture: async () => { state.calls.furniture++; return true },
        ensureMoverCollision: async () => { state.calls.mover++; return true },
        awaitHuskWarm: async () => { state.calls.husk++; return true },
        ensureStreetReady: async () => { state.calls.street++; return true },
        awaitUiReady: async () => { state.calls.ui++; return { realmUi: true, playHud: true } },
        soundEnabled: true,
        awaitAudioReady: async () => { state.calls.audio++; return true },
        warmBootAndFirst5mShaders: async () => { state.calls.shaders++ },
        getShaderStatus: () => ({ ready: true, skipped: false, compiled: 4, total: 4, latePipelineCompiles: 0 }),
        runHiddenWarmupFrames: async (n) => { state.calls.warmup++; return n },
        waitGpuWorkDone: async () => { state.calls.gpuDone++ },
        markPipelinesReadyFinal: () => { state.markedFinal = true },
        loader: {
          step: (s) => state.steps.push(s),
          stageProgress: () => {},
          shaderProgress: () => {},
          fail: () => { state.loaderFailed = true },
        },
        onRequiredFailure: (snap) => state.requiredFailures.push(snap),
        onRecovered: (snap) => state.recoveries.push(snap),
        ...overrides,
      }
      return { deps, state }
    }

    // 7a. Optional failures injected individually: degraded-playable + structured diagnostics + selective retry() recovery
    const optionalCases = [
      {
        name: 'street-furniture',
        make: (fault) => ({
          ensureFurniture: async () => { if (fault.on) throw new Error('furniture pipeline OOM'); return true },
        }),
        expectKind: 'error',
      },
      {
        name: 'audio',
        make: (fault) => ({
          awaitAudioReady: async () => { if (fault.on) throw new Error('NotAllowedError: AudioContext blocked'); return true },
        }),
        expectKind: 'error',
      },
      {
        name: 'play-hud',
        make: (fault) => ({
          awaitUiReady: async () => ({ realmUi: true, playHud: !fault.on }),
        }),
        expectKind: 'false',
      },
      {
        name: 'gpu-work-done',
        make: (fault) => ({
          waitGpuWorkDone: async () => { if (fault.on) throw new Error('queue wait rejected') },
        }),
        expectKind: 'error',
      },
    ]

    for (const tc of optionalCases) {
      const fault = { on: true }
      const { deps, state } = baseDeps(tc.make(fault))
      const gate = createBootGate(deps)
      const s1 = await gate.run()
      const diag = s1.diagnostics.find((d) => d.subsystem === tc.name)
      check(
        s1.ready === true && s1.failed === false && s1.stage === 'ready'
          && s1.degraded.includes(tc.name) && s1.requiredFailed.length === 0
          && diag?.severity === 'optional' && diag?.kind === tc.expectKind && diag?.attempt === 1 && diag?.message.length > 0,
        `optional failure "${tc.name}" degrades honestly with structured diagnostic (kind=${diag?.kind}) and stays playable`,
      )
      // Selective retry recovers the failed optional subsystem without re-running healthy Stage 1 main-tiles.
      const mainCallsBefore = state.calls.mainTiles
      fault.on = false
      const s2 = await gate.retry({ onlyFailed: true })
      check(
        s2.attempt === 2 && s2.ready === true && s2.failed === false && s2.degraded.length === 0
          && state.calls.mainTiles === mainCallsBefore && state.recoveries.length === 1,
        `retry({ onlyFailed: true }) recovers optional "${tc.name}" to clean ready without re-running healthy main-tiles`,
      )
    }

    // 7b. ShaderWarmupProvider throwing AND timing out are caught (never silently swallowed) and recovered via retry()
    {
      let providerFail = true
      const { deps } = baseDeps()
      const gate = createBootGate(deps)
      gate.registerShaderProvider({
        id: 'storefront-signs',
        phases: ['first5m'],
        async warm() {
          if (providerFail) throw new Error('WGSL bind group mismatch')
        },
      })
      const origWarn = console.warn
      console.warn = () => {}
      let s1, s2
      try {
        s1 = await gate.run()
        providerFail = false
        s2 = await gate.retry({ onlyFailed: true })
      } finally {
        console.warn = origWarn
      }
      const pDiag = s1.diagnostics.find((d) => d.subsystem === 'shader-provider:storefront-signs')
      check(
        s1.ready === true && s1.degraded.includes('shader-provider:storefront-signs')
          && pDiag?.severity === 'optional' && pDiag?.kind === 'error' && pDiag?.message.includes('WGSL bind group mismatch'),
        'throwing ShaderWarmupProvider is recorded in degraded + diagnostics instead of being swallowed',
      )
      check(
        s2.attempt === 2 && s2.degraded.length === 0 && s2.ready === true,
        'retry() recovers failed ShaderWarmupProvider cleanly',
      )
    }

    // A driver too slow for the deadline: the city can be drawn, so the player gets in and the rest compiles behind play.
    for (const [name, change] of [
      ['ran out of time', { warmBootAndFirst5mShaders: async () => {} }],
      ['threw', { warmBootAndFirst5mShaders: async () => { throw new Error('one variant did not compile') } }],
      ['never answered', { warmBootAndFirst5mShaders: () => new Promise(() => {}), shaderTimeoutMs: 60 }],
    ]) {
      let provided = 0, frames = 0
      const { deps, state } = baseDeps({
        ...change,
        canDrawWithoutShaders: () => true,
        getShaderStatus: () => ({ ready: false, skipped: false, compiled: 1, total: 4, latePipelineCompiles: 0 }),
        runHiddenWarmupFrames: async (n) => { frames += n; return n },
      })
      const gate = createBootGate(deps)
      gate.registerShaderProvider({ id: 'slow', phases: ['first5m'], warm: () => { provided++; return new Promise(() => {}) } })
      const at = performance.now(), snap = await gate.run()
      gate.markDismissed()
      check(
        snap.ready && !snap.failed && snap.requiredFailed.length === 0 && snap.degraded.some((d) => d.startsWith('shaders-'))
          && gate.snapshot().dismissed && !state.loaderFailed && state.markedFinal && provided === 1 && frames === 0 && performance.now() - at < 1500,
        `shader warmup that ${name} opens the game instead of failing it, and waits for nothing more`,
      )
    }

    // One provider that hangs costs the others nothing, and the wait is one deadline and not one each.
    {
      const { deps } = baseDeps({ stageTimeoutMs: 2000 })
      const gate = createBootGate(deps), ran = []
      for (const id of ['a', 'b', 'c']) gate.registerShaderProvider({ id, phases: ['first5m'], warm: () => { ran.push(id); return id === 'c' ? Promise.resolve() : new Promise(() => {}) } })
      const warn = console.warn
      console.warn = () => {}
      const at = performance.now()
      const snap = await gate.run().finally(() => { console.warn = warn })
      check(ran.length === 3 && snap.ready && snap.degraded.length === 2 && performance.now() - at < 3500, 'shader providers warm together, under one deadline')
    }

    // The streamed survey may settle more than one stall interval before the first sector upload.
    {
      const start = performance.now()
      const { deps } = baseDeps({
        worldTimeoutMs: 2000,
        checkWorldSectors: () => performance.now() - start < 650
          ? { ready: 0, total: 10, share: 0, done: false }
          : { ready: 10, total: 10, share: 1, done: true },
      })
      const result = await createBootGate(deps).run()
      check(result.ready && result.world.sectorsDone, 'a late first streamed batch can arrive inside the world deadline')
    }

    // 7c. Partial world sectors (sectorsReady > 0, stalled) degrades playably and recovers via retry()
    {
      let partial = true
      const { deps } = baseDeps({
        worldTimeoutMs: 2000,
        checkWorldSectors: () => (partial
          ? { ready: 6, total: 10, share: 0.6, done: false }
          : { ready: 10, total: 10, share: 1, done: true }),
      })
      const gate = createBootGate(deps)
      const s1 = await gate.run()
      check(
        s1.ready === true && s1.failed === false && s1.degraded.includes('world-sectors-stalled') && s1.requiredFailed.length === 0,
        'partial world sectors (6/10 stalled) degrades honestly while staying playable',
      )
      partial = false
      const s2 = await gate.retry({ onlyFailed: true })
      check(
        s2.ready === true && s2.degraded.length === 0 && s2.world.sectorsDone === true,
        'retry() completes partial world sectors to 10/10 clean ready',
      )
    }

    // 7d. Critical/required failures injected individually: NEVER present false success, refuse markDismissed(), and recover via retry()
    const requiredCases = [
      {
        name: 'main-tiles',
        make: (fault) => ({
          ensureMainTiles: async () => { if (fault.on) throw new Error('HTTP 503 bay tile fetch failed'); return true },
        }),
        expectSub: 'main-tiles',
      },
      {
        name: 'survey-error',
        make: (fault) => ({
          isSurveyReady: () => { if (fault.on) throw new Error('kerbs.bin corrupt'); return true },
        }),
        expectSub: 'survey-error',
      },
      {
        name: 'world-sectors-empty',
        make: (fault) => ({
          checkWorldSectors: () => (fault.on
            ? { ready: 0, total: 10, share: 0, done: false }
            : { ready: 10, total: 10, share: 1, done: true }),
        }),
        expectSub: 'world-sectors-empty',
      },
      {
        name: 'world-sectors-error',
        make: (fault) => ({
          checkWorldSectors: () => { if (fault.on) throw new Error('world octree uninitialized'); return { ready: 10, total: 10, share: 1, done: true } },
        }),
        expectSub: 'world-sectors-error',
      },
      {
        name: 'shaders-failed',
        make: (fault) => ({
          warmBootAndFirst5mShaders: async () => { if (fault.on) throw new Error('critical march shader compile failed') },
          getShaderStatus: () => ({ ready: !fault.on, skipped: false, compiled: fault.on ? 0 : 4, total: 4, latePipelineCompiles: 0 }),
        }),
        expectSub: 'shaders-failed',
      },
      {
        name: 'shaders-incomplete',
        make: (fault) => ({
          warmBootAndFirst5mShaders: async () => {},
          getShaderStatus: () => ({ ready: !fault.on, skipped: false, compiled: fault.on ? 1 : 4, total: 4, latePipelineCompiles: 0 }),
        }),
        expectSub: 'shaders-incomplete',
      },
    ]

    for (const tc of requiredCases) {
      const fault = { on: true }
      const { deps, state } = baseDeps(tc.make(fault))
      const gate = createBootGate(deps)
      const s1 = await gate.run()
      gate.markDismissed()
      const afterDismissAttempt = gate.snapshot()
      const rDiag = s1.diagnostics.find((d) => d.subsystem === tc.expectSub && d.severity === 'required')
      check(
        s1.stage === 'failed' && s1.ready === false && s1.failed === true
          && s1.requiredFailed.includes(tc.expectSub) && Boolean(rDiag)
          && afterDismissAttempt.dismissed === false
          && state.markedFinal === false && state.loaderFailed === true && state.requiredFailures.length === 1,
        `critical failure "${tc.name}" sets stage=failed, ready=false, refuses markDismissed(), and calls loader.fail()`,
      )
      // Retry while fault persists still fails honestly (attempt=2, ready=false).
      const s2 = await gate.retry({ onlyFailed: true })
      check(
        s2.attempt === 2 && s2.stage === 'failed' && s2.ready === false && s2.failed === true,
        `critical failure "${tc.name}" stays failed when fault persists on retry (attempt=2)`,
      )
      // Clear fault and retry -> recovers cleanly to ready and allows markDismissed().
      fault.on = false
      const s3 = await gate.retry({ onlyFailed: true })
      gate.markDismissed()
      const afterOkDismiss = gate.snapshot()
      check(
        s3.attempt === 3 && s3.stage === 'ready' && s3.ready === true && s3.failed === false
          && s3.requiredFailed.length === 0 && s3.degraded.length === 0
          && state.markedFinal === true && afterOkDismiss.dismissed === true,
        `critical failure "${tc.name}" recovers cleanly on retry (attempt=3) and allows dismiss once ready`,
      )
    }

    // 7e. Repeated full restart cycles (retry({ onlyFailed: false }) x3)
    {
      const { deps } = baseDeps()
      const gate = createBootGate(deps)
      const attempts = []
      for (let i = 1; i <= 3; i++) {
        const s = i === 1 ? await gate.run() : await gate.retry({ onlyFailed: false })
        gate.markDismissed()
        const d = gate.snapshot()
        attempts.push({ attempt: d.attempt, ready: d.ready, failed: d.failed, dismissed: d.dismissed, degraded: d.degraded.length })
      }
      check(
        attempts.length === 3 && attempts.every((a, idx) => a.attempt === idx + 1 && a.ready && !a.failed && a.dismissed && a.degraded === 0),
        `3 consecutive full restart cycles completed cleanly (${attempts.map((a) => `#${a.attempt}`).join(', ')})`,
      )
    }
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

  const { overlay } = await import('../../../engine/test/sf-overlay.mjs')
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
          const el = document.querySelector('#loading .card p') ?? document.querySelector('#loading .stage')
          const txt = el?.textContent?.trim() || document.getElementById('loading')?.getAttribute('aria-valuetext')?.trim()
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
        return {
          bootGate: bg,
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

      console.log(`  info [${mode}] boot wall time: ${bootWallMs} ms (gateReadyAt=${Math.round(atDismiss.bootGate.readyAtMs)} ms, dismissedAt=${Math.round(atDismiss.bootGate.dismissedAtMs)} ms), sectors=${atDismiss.bootGate.world.sectorsReady}/${atDismiss.bootGate.world.sectorsTotal}, shaders=${atDismiss.shaders?.compiled}/${atDismiss.shaders?.total}, warmupFrames=${atDismiss.bootGate.shaders.hiddenWarmupFrames}`)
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
        atDismiss.bootGate.fleet.huskWarmReady && atDismiss.bootGate.fleet.streetReady,
        `[${mode}] mesh car warmup + street fleet ready at dismiss`,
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

/**
 * Live packaged SF failure-injection, recovery, warm-launch, and repeated-restart matrix on Chromium GPU (#1669).
 * Exercises:
 *   - Default arrival start (`?intro=0`), warm launch, controls, camera, HUD, audio, and clean teardown.
 *   - Individual optional subsystem failures (`street-furniture`, `husk-warm`, `audio`, `play-hud`, `street-life`).
 *   - Individual critical/required failures (`webgpu-unavailable`, `webgpu-context-null`, `core-wasm-500`,
 *     `manifest-traversal`, `manifest-missing`, and essential `main-tiles` failure + live in-place "Try again" recovery).
 *   - 3x repeated boot -> play -> teardown restart cycles.
 */
async function runMatrixChecks() {
  const dist = resolve(arg('dist', process.env.ENGINE_SF_DIST ?? join(here, 'dist-sf')))
  if (!existsSync(join(dist, 'sf', 'index.html'))) {
    throw new Error(`Missing built SF folder at ${join(dist, 'sf', 'index.html')}; pass --dist <dir>`)
  }
  const { overlay } = await import('../../../engine/test/sf-overlay.mjs')
  const site = await overlay(dist, here)
  const giveBack = await turn()
  const browser = await launchChrome({
    ...CHROME,
    headless: !has('headed'),
    args: [...CHROME.args, '--disable-blink-features=AutomationControlled'],
  })
  const STREET_URL = `${site.url}/sf/index.html?arrival=0&first=0&at=52125,18,66340&look=35,-8`

  try {
    // A. Default returning-visitor arrival start + warm launch + controls/camera/HUD/audio + teardown
    console.log('\nmatrix: default start, warm launch, controls, camera, HUD, audio & teardown (Chromium)')
    {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1, bypassCSP: true })
      const page = await ctx.newPage()
      const errs = []
      page.on('pageerror', (e) => errs.push(e.message))

      const tCold = Date.now()
      await page.goto(`${site.url}/sf/index.html?intro=0`, { waitUntil: 'domcontentloaded', timeout: 60_000 })
      await page.waitForFunction(() => Boolean(globalThis.engine?.bootGate?.ready && globalThis.engine?.bootGate?.dismissed), undefined, { timeout: 90_000 })
      const coldMs = Date.now() - tCold
      const coldSnap = await page.evaluate(() => ({
        placeId: globalThis.engine?.runtime?.place?.id ?? null,
        bootGate: globalThis.engine?.bootGate ?? null,
        frames: globalThis.engine?.drawnFrames?.() ?? 0,
        hasHud: Boolean(globalThis.engine?.playHud && globalThis.engine?.realmControls),
        hasControls: Boolean(globalThis.engine?.input),
        exploreState: globalThis.engine?.explore?.state ?? null,
      }))
      console.log(`  info [arrival-default] ${coldMs} ms, place=${coldSnap.placeId}, frames=${coldSnap.frames}, hud=${coldSnap.hasHud}, controls=${coldSnap.hasControls}, audio=${coldSnap.bootGate?.uiAudio?.audioReady}, degraded=${JSON.stringify(coldSnap.bootGate?.degraded)}, explore=${coldSnap.exploreState}`)
      check(
        coldSnap.placeId === 'sf' && coldSnap.bootGate?.ready && coldSnap.bootGate?.dismissed && coldSnap.bootGate?.degraded?.length === 0
          && coldSnap.frames > 0 && coldSnap.hasHud && coldSnap.hasControls && coldSnap.bootGate?.uiAudio?.audioReady,
        `[matrix] default arrival start booted cleanly in ${coldMs} ms with HUD, controls, audio, and live frames`,
      )

      // Warm launch in the same context + controls/camera/audio/teardown
      const tWarm = Date.now()
      await page.goto(STREET_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 })
      await page.waitForFunction(() => Boolean(globalThis.engine?.bootGate?.ready && globalThis.engine?.bootGate?.dismissed), undefined, { timeout: 90_000 })
      const warmMs = Date.now() - tWarm
      const shot = await page.screenshot({ type: 'png' })
      const warmSnap = await page.evaluate(async () => {
        const e = globalThis.engine
        const f0 = e.drawnFrames()
        const yaw0 = e.pose.yaw
        e.pose.yaw += 0.5
        window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyW', key: 'w', bubbles: true }))
        await new Promise((r) => setTimeout(r, 350))
        window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyW', key: 'w', bubbles: true }))
        const f1 = e.drawnFrames()
        const view = e.view()
        const res = {
          bootGate: e.bootGate,
          framesDelta: f1 - f0,
          yawDelta: Number((e.pose.yaw - yaw0).toFixed(2)),
          hasView: Boolean(view?.eye && view?.forward),
          hasHud: Boolean(e.playHud && e.realmControls),
          hasControls: Boolean(e.input),
          audioReady: Boolean(e.bootGate?.uiAudio?.audioReady && e.bootGate?.uiAudio?.audioEnabled),
          stateBefore: e.runtime.state,
        }
        await e.runtime.teardown()
        res.stateAfter = e.runtime.state
        res.globalDetached = globalThis.engine === undefined
        return res
      })
      console.log(`  info [warm-street] ${warmMs} ms, pngBytes=${shot.byteLength}, framesDelta=${warmSnap.framesDelta}, yawDelta=${warmSnap.yawDelta}, state=${warmSnap.stateBefore}->${warmSnap.stateAfter}`)
      check(
        warmSnap.bootGate?.ready && warmSnap.bootGate?.dismissed && warmSnap.bootGate?.degraded?.length === 0
          && shot.byteLength > 10_000 && warmSnap.framesDelta >= 5 && Math.abs(warmSnap.yawDelta - 0.5) < 0.05
          && warmSnap.hasView && warmSnap.hasHud && warmSnap.hasControls && warmSnap.audioReady,
        `[matrix] warm launch verified first playable frame (${shot.byteLength} B), camera, controls, HUD & audio (${warmMs} ms)`,
      )
      check(
        warmSnap.stateBefore === 'running' && warmSnap.stateAfter === 'stopped' && warmSnap.globalDetached && errs.length === 0,
        `[matrix] teardown cleanly stopped engine and detached globalThis.engine (pageErrors=${errs.length})`,
      )
      await ctx.close()
    }

    // B. Individual OPTIONAL subsystem failure injections (degraded-playable, honest diagnostics, zero false-clean)
    console.log('\nmatrix: individual optional subsystem failure injections (Chromium)')
    const optionalInjections = [
      {
        label: 'street-furniture-view',
        // `openFurniture` catches view failure internally and falls back to voxel cells without blocking boot.
        expectDegraded: null,
        verifyExtra: (snap) => snap.furnitureDrawn === null,
        setup: async (page) => {
          await page.route('**/page/street-furniture-view.js', (r) => r.abort('failed'))
        },
      },
      {
        label: 'street-life',
        expectDegraded: 'street-life',
        setup: async (page) => {
          await page.route('**/kits/open-world/street/index.js', (r) => r.abort('failed'))
        },
      },
      {
        label: 'audio',
        expectDegraded: 'audio',
        setup: async (page) => {
          await page.addInitScript(() => {
            const failAudio = function () { throw new DOMException('Injected audio block', 'NotAllowedError') }
            Object.defineProperty(window, 'AudioContext', { value: failAudio, configurable: true, writable: true })
            Object.defineProperty(window, 'webkitAudioContext', { value: failAudio, configurable: true, writable: true })
          })
        },
      },
      {
        label: 'play-hud',
        expectDegraded: 'play-hud',
        setup: async (page) => {
          await page.route('**/page/play-hud.js', (r) => r.abort('failed'))
        },
      },
      {
        label: 'husk-warm',
        expectDegraded: 'husk-warm',
        timeoutMs: 65_000,
        setup: async (page) => {
          await page.route('**/page/husk-street.js', (r) => r.abort('failed'))
        },
      },
    ]

    for (const tc of optionalInjections) {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1, bypassCSP: true })
      const page = await ctx.newPage()
      await tc.setup(page)
      const t0 = Date.now()
      await page.goto(STREET_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 })
      await page.waitForFunction(() => Boolean(globalThis.engine?.bootGate?.ready && globalThis.engine?.bootGate?.dismissed), undefined, { timeout: tc.timeoutMs ?? 60_000 })
      const snap = await page.evaluate(async () => {
        const e = globalThis.engine
        const f0 = e.drawnFrames()
        await new Promise((r) => setTimeout(r, 250))
        const f1 = e.drawnFrames()
        return {
          bootGate: e.bootGate,
          framesDelta: f1 - f0,
          furnitureDrawn: e.furniture?.drawn ?? null,
          hasFailCard: Boolean(document.querySelector('dialog.vw-fail')),
        }
      })
      const ms = Date.now() - t0
      const diag = tc.expectDegraded ? snap.bootGate?.diagnostics?.find((d) => d.subsystem === tc.expectDegraded) : null
      console.log(`  info [opt:${tc.label}] ${ms} ms, degraded=${JSON.stringify(snap.bootGate?.degraded)}, framesDelta=${snap.framesDelta}, furnitureDrawn=${snap.furnitureDrawn !== null}, diag=${diag ? `${diag.kind}:${diag.message}` : 'fallback-ok'}`)
      const degradedOk = tc.expectDegraded
        ? Boolean(snap.bootGate?.degraded?.includes(tc.expectDegraded) && diag?.severity === 'optional')
        : Boolean(tc.verifyExtra?.(snap))
      check(
        snap.bootGate?.ready === true && snap.bootGate?.failed === false && snap.bootGate?.dismissed === true
          && degradedOk && snap.framesDelta > 0 && !snap.hasFailCard,
        `[matrix:opt:${tc.label}] degraded honestly (${diag ? diag.kind : 'cell-fallback'}) while remaining playable (${snap.framesDelta} frames)`,
      )
      await ctx.close()
    }

    // C. Individual CRITICAL / REQUIRED failure injections (NEVER false success, clear diagnostics + recovery)
    console.log('\nmatrix: individual critical/required failure injections (Chromium)')
    const criticalInjections = [
      {
        label: 'webgpu-no-adapter',
        url: STREET_URL,
        expectTitle: /WebGPU/i,
        expectDetail: /adapter/i,
        setup: async (page) => {
          await page.addInitScript(() => {
            if (navigator.gpu) {
              navigator.gpu.requestAdapter = async () => null
            }
          })
        },
      },
      {
        label: 'webgpu-context-null',
        url: STREET_URL,
        expectTitle: /WebGPU/i,
        expectDetail: /Canvas WebGPU context unavailable/i,
        setup: async (page) => {
          await page.addInitScript(() => {
            const orig = HTMLCanvasElement.prototype.getContext
            HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
              if (type === 'webgpu') return null
              return orig.call(this, type, ...rest)
            }
          })
        },
      },
      {
        label: 'core-wasm-500',
        url: STREET_URL,
        expectTitle: /couldn't open/i,
        expectDetail: /.+/,
        setup: async (page) => {
          await page.route('**/page/core.wasm', (r) => r.fulfill({ status: 500, contentType: 'text/plain', body: 'injected core.wasm failure' }))
        },
      },
      {
        label: 'manifest-traversal',
        url: `${site.url}/sf/index.html?place=../etc`,
        expectTitle: /couldn't open/i,
        expectDetail: /invalid \?place=/i,
        setup: async () => {},
      },
      {
        label: 'manifest-missing',
        url: `${site.url}/sf/index.html?place=nonexistent-city`,
        expectTitle: /couldn't open/i,
        expectDetail: /404|manifest|nonexistent-city/i,
        setup: async () => {},
      },
    ]

    for (const tc of criticalInjections) {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1, bypassCSP: true })
      const page = await ctx.newPage()
      await tc.setup(page)
      await page.goto(tc.url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
      await page.waitForFunction(() => document.documentElement.dataset.failed === '1' && Boolean(document.querySelector('dialog.vw-fail')), undefined, { timeout: 20_000 })
      const res = await page.evaluate(() => ({
        failedAttr: document.documentElement.dataset.failed ?? null,
        failReason: document.documentElement.dataset.failReason ?? '',
        title: document.querySelector('dialog.vw-fail h2')?.textContent?.trim() ?? '',
        detail: document.querySelector('dialog.vw-fail #vw-fail-detail')?.textContent?.trim() ?? '',
        buttons: [...document.querySelectorAll('dialog.vw-fail button')].map((b) => b.textContent?.trim()),
        loaderFailed: Boolean(document.getElementById('loading')?.classList.contains('failed')),
        engineMounted: globalThis.engine !== undefined,
        bootGateReady: Boolean(globalThis.engine?.bootGate?.ready),
      }))
      console.log(`  info [crit:${tc.label}] title=${JSON.stringify(res.title)} reason=${JSON.stringify(res.failReason)} buttons=${JSON.stringify(res.buttons)} engineMounted=${res.engineMounted}`)
      check(
        res.failedAttr === '1' && tc.expectTitle.test(res.title) && tc.expectDetail.test(`${res.failReason} ${res.detail}`)
          && res.loaderFailed && !res.engineMounted && !res.bootGateReady && res.buttons.length >= 1,
        `[matrix:crit:${tc.label}] failed loudly with diagnostics and zero false success`,
      )
      await ctx.close()
    }

    // D. Essential boot-gate required failure (Bay tiles 503 -> stage='failed', ready=false, Try again recovers in-place!)
    {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1, bypassCSP: true })
      const page = await ctx.newPage()
      let blockTiles = true
      await page.route('**/tiles/**', (route) => {
        if (blockTiles) return route.fulfill({ status: 503, contentType: 'text/plain', body: 'injected tile outage' })
        return route.continue()
      })
      await page.goto(STREET_URL, { waitUntil: 'domcontentloaded', timeout: 30_000 })
      await page.waitForFunction(
        () => Boolean(globalThis.engine?.bootGate?.failed && document.querySelector('dialog.vw-fail')),
        undefined,
        { timeout: 60_000 },
      )
      const failedSnap = await page.evaluate(() => ({
        bootGate: globalThis.engine?.bootGate ?? null,
        failedAttr: document.documentElement.dataset.failed ?? null,
        title: document.querySelector('dialog.vw-fail h2')?.textContent?.trim() ?? '',
        detail: document.querySelector('dialog.vw-fail #vw-fail-detail')?.textContent?.trim() ?? '',
        buttons: [...document.querySelectorAll('dialog.vw-fail button')].map((b) => b.textContent?.trim()),
      }))
      console.log(`  info [crit:bay-tiles-outage] stage=${failedSnap.bootGate?.stage} ready=${failedSnap.bootGate?.ready} dismissed=${failedSnap.bootGate?.dismissed} requiredFailed=${JSON.stringify(failedSnap.bootGate?.requiredFailed)} buttons=${JSON.stringify(failedSnap.buttons)}`)
      check(
        failedSnap.bootGate?.stage === 'failed' && failedSnap.bootGate?.ready === false && failedSnap.bootGate?.failed === true
          && failedSnap.bootGate?.dismissed === false && (failedSnap.bootGate?.requiredFailed?.length ?? 0) > 0
          && failedSnap.failedAttr === '1' && failedSnap.buttons.includes('Try again'),
        '[matrix:crit:bay-tiles-outage] required tile failure held at stage=failed with Try again button (zero false success)',
      )

      // Clear outage and click "Try again" to prove live in-place recovery!
      blockTiles = false
      await page.click('dialog.vw-fail button.main')
      await page.waitForFunction(
        () => Boolean(globalThis.engine?.bootGate?.ready && !document.querySelector('dialog.vw-fail')),
        undefined,
        { timeout: 60_000 },
      )
      const recoveredSnap = await page.evaluate(async () => {
        const e = globalThis.engine
        const f0 = e.drawnFrames()
        await new Promise((r) => setTimeout(r, 300))
        const f1 = e.drawnFrames()
        return {
          bootGate: e.bootGate,
          failedAttr: document.documentElement.dataset.failed ?? null,
          hasLoader: Boolean(document.getElementById('loading')),
          hasFailCard: Boolean(document.querySelector('dialog.vw-fail')),
          framesDelta: f1 - f0,
        }
      })
      console.log(`  info [crit:bay-tiles-recovered] attempt=${recoveredSnap.bootGate?.attempt} stage=${recoveredSnap.bootGate?.stage} ready=${recoveredSnap.bootGate?.ready} dismissed=${recoveredSnap.bootGate?.dismissed} framesDelta=${recoveredSnap.framesDelta}`)
      check(
        recoveredSnap.bootGate?.stage === 'ready' && recoveredSnap.bootGate?.ready === true && recoveredSnap.bootGate?.failed === false
          && recoveredSnap.bootGate?.attempt >= 2 && recoveredSnap.bootGate?.dismissed === true
          && recoveredSnap.failedAttr === null && !recoveredSnap.hasFailCard && !recoveredSnap.hasLoader && recoveredSnap.framesDelta > 0,
        `[matrix:crit:bay-tiles-outage] clicking Try again recovered in-place (attempt=${recoveredSnap.bootGate?.attempt}, framesDelta=${recoveredSnap.framesDelta})`,
      )
      await ctx.close()
    }

    // E. 3x repeated restart cycles (full boot -> play -> teardown -> fresh boot)
    console.log('\nmatrix: 3x repeated restart cycles (Chromium)')
    {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1, bypassCSP: true })
      const page = await ctx.newPage()
      let inTeardown = false
      const playErrs = []
      const teardownErrs = []
      page.on('pageerror', (e) => (inTeardown ? teardownErrs : playErrs).push(e.message))
      for (let cycle = 1; cycle <= 3; cycle++) {
        const t0 = Date.now()
        await page.goto(STREET_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 })
        inTeardown = false
        await page.waitForFunction(() => Boolean(globalThis.engine?.bootGate?.ready && globalThis.engine?.bootGate?.dismissed), undefined, { timeout: 60_000 })
        const playRes = await page.evaluate(async () => {
          const e = globalThis.engine
          const f0 = e.drawnFrames()
          await new Promise((r) => setTimeout(r, 200))
          const f1 = e.drawnFrames()
          return {
            ready: Boolean(e.bootGate?.ready && e.bootGate?.dismissed && e.bootGate?.degraded?.length === 0),
            framesDelta: f1 - f0,
          }
        })
        inTeardown = true
        const tearRes = await page.evaluate(async () => {
          const e = globalThis.engine
          await e.runtime.teardown()
          return { stateAfter: e.runtime.state, detached: globalThis.engine === undefined }
        })
        const ms = Date.now() - t0
        console.log(`  info [restart #${cycle}] ${ms} ms, ready=${playRes.ready}, framesDelta=${playRes.framesDelta}, stateAfter=${tearRes.stateAfter}, detached=${tearRes.detached}`)
        check(
          playRes.ready && playRes.framesDelta > 0 && tearRes.stateAfter === 'stopped' && tearRes.detached,
          `[matrix:restart #${cycle}] clean boot (${ms} ms), rendering (${playRes.framesDelta} frames), and teardown`,
        )
      }
      if (teardownErrs.length > 0) {
        console.log(`  warn [matrix:restart] post-teardown async callbacks threw: ${teardownErrs.join('; ')}`)
      }
      check(playErrs.length === 0, `[matrix:restart] zero uncaught page errors during boot & play across 3 restart cycles (${playErrs.join('; ') || 'none'})`)
      await ctx.close()
    }
  } finally {
    await browser.close()
    giveBack()
    site.stop()
  }
}

/** macOS WebKit (`WKWebView`) live packaged SF boot, warm reload, controls/camera/HUD/audio, and teardown check (#1669). */
async function runWebKitChecks() {
  const webkit = await import('../../../engine/test/webkit.mjs')
  const why = webkit.available()
  if (why) {
    console.log(`\nwebkit: skipped (${why})`)
    return
  }
  const dist = resolve(arg('dist', process.env.ENGINE_SF_DIST ?? join(here, 'dist-sf')))
  if (!existsSync(join(dist, 'sf', 'index.html'))) {
    throw new Error(`Missing built SF folder at ${join(dist, 'sf', 'index.html')}; pass --dist <dir>`)
  }
  const { overlay } = await import('../../../engine/test/sf-overlay.mjs')
  const site = await overlay(dist, here)
  const STREET_URL = `${site.url}/sf/index.html?arrival=0&first=0&at=52125,18,66340&look=35,-8`
  const ARRIVAL_URL = `${site.url}/sf/index.html?intro=0`

  console.log('\nwebkit: live packaged SF boot, warm reload, controls/camera/HUD/audio & teardown (WKWebView)')
  const wk = await webkit.open(ARRIVAL_URL, {
    width: 1024,
    height: 640,
    script: `
      window.__wkErrors = [];
      window.addEventListener('error', (e) => window.__wkErrors.push(String(e.message || e.error)));
      window.addEventListener('unhandledrejection', (e) => window.__wkErrors.push('rej:' + String(e.reason)));
    `,
  })
  try {
    // 1. Default arrival start on WebKit
    const t0 = Date.now()
    const ok1 = await wk.until(() => Boolean(globalThis.engine?.bootGate?.ready && globalThis.engine?.bootGate?.dismissed), 120_000)
    const arrivalMs = Date.now() - t0
    const s1 = await wk.evaluate(() => ({
      placeId: globalThis.engine?.runtime?.place?.id ?? null,
      bootGate: globalThis.engine?.bootGate ?? null,
      frames: globalThis.engine?.drawnFrames?.() ?? 0,
      hasHud: Boolean(globalThis.engine?.playHud && globalThis.engine?.realmControls),
      hasControls: Boolean(globalThis.engine?.input),
      exploreState: globalThis.engine?.explore?.state ?? null,
      errors: window.__wkErrors ?? [],
    }))
    console.log(`  info [webkit:arrival] ok=${ok1} ${arrivalMs} ms, frames=${s1?.frames}, sectors=${s1?.bootGate?.world?.sectorsReady}/${s1?.bootGate?.world?.sectorsTotal}, degraded=${JSON.stringify(s1?.bootGate?.degraded)}, errors=${JSON.stringify(s1?.errors)}`)
    check(
      ok1 && s1?.placeId === 'sf' && s1?.bootGate?.ready && s1?.bootGate?.dismissed && !s1?.bootGate?.failed
        && (s1?.bootGate?.requiredFailed?.length ?? 1) === 0 && (s1?.frames ?? 0) > 0 && s1?.hasHud && s1?.hasControls
        && s1?.bootGate?.uiAudio?.audioReady && (s1?.errors?.length ?? 1) === 0,
      `[webkit:arrival] booted on WKWebView in ${arrivalMs} ms with HUD, controls, audio, live frames, and zero errors`,
    )

    // 2. Warm reload into street mode + camera/controls/teardown
    const t1 = Date.now()
    await wk.go(STREET_URL)
    const ok2 = await wk.until(() => Boolean(globalThis.engine?.bootGate?.ready && globalThis.engine?.bootGate?.dismissed), 120_000)
    const warmMs = Date.now() - t1
    const s2 = await wk.evaluate(async () => {
      const e = globalThis.engine
      if (!e) return { missing: true, errors: window.__wkErrors ?? [] }
      const f0 = e.drawnFrames()
      const yaw0 = e.pose.yaw
      e.pose.yaw += 0.5
      await new Promise((r) => setTimeout(r, 400))
      const f1 = e.drawnFrames()
      const view = e.view()
      const out = {
        bootGate: e.bootGate,
        framesDelta: f1 - f0,
        yawDelta: Number((e.pose.yaw - yaw0).toFixed(2)),
        hasView: Boolean(view?.eye && view?.forward),
        hasHud: Boolean(e.playHud && e.realmControls),
        hasControls: Boolean(e.input),
        audioReady: Boolean(e.bootGate?.uiAudio?.audioReady && e.bootGate?.uiAudio?.audioEnabled),
        stateBefore: e.runtime.state,
        errors: window.__wkErrors ?? [],
      }
      await e.runtime.teardown()
      out.stateAfter = e.runtime.state
      out.globalDetached = globalThis.engine === undefined
      return out
    })
    console.log(`  info [webkit:warm+teardown] ok=${ok2} ${warmMs} ms, framesDelta=${s2?.framesDelta}, yawDelta=${s2?.yawDelta}, degraded=${JSON.stringify(s2?.bootGate?.degraded)}, state=${s2?.stateBefore}->${s2?.stateAfter}, detached=${s2?.globalDetached}`)
    check(
      ok2 && s2?.bootGate?.ready && s2?.bootGate?.dismissed && !s2?.bootGate?.failed
        && (s2?.framesDelta ?? 0) > 0 && Math.abs((s2?.yawDelta ?? 0) - 0.5) < 0.05
        && s2?.hasView && s2?.hasHud && s2?.hasControls && s2?.audioReady
        && s2?.stateBefore === 'running' && s2?.stateAfter === 'stopped' && s2?.globalDetached
        && (s2?.errors?.length ?? 1) === 0,
      `[webkit:warm+teardown] warm launch (${warmMs} ms), camera, controls, HUD, audio & clean teardown verified on WKWebView`,
    )
  } finally {
    wk.close()
    site.stop()
  }
}

/** #2385: the opening waits for two cars, so their files are asked for as soon as the machine's budget is known. */
async function runOpeningCarChecks() {
  const { fetchOpeningCars, OPENING_CARS } = await import('../places/sf/main/opening-cars.ts')
  const file = (id, part) => ({ url: `sculpted/${id}_${part}`, sha256: 'a'.repeat(64), bytes: 1 })
  const car = (id) => ({ id, format: 'vlod1', base: file(id, 'base.vlod'), hi: file(id, 'hi.glb'), lods: ['traffic', 'L2', 'L3', 'L4'].map((p) => file(id, `${p}.glb`)) })
  const shipped = [...OPENING_CARS, 'bus'].map(car)
  const asked = [], realFetch = globalThis.fetch, realLocation = globalThis.location
  globalThis.fetch = async (url, init) => { asked.push([new URL(url).pathname.split('/').pop(), init?.priority]); return new Response(new Uint8Array(4)) }
  globalThis.location = { href: 'https://example.test/sf/index.html' }
  try {
    await fetchOpeningCars({ query: new URLSearchParams('intro=1'), phone: false, budgetTier: 'igpu', shipped }, new AbortController().signal)
    const want = OPENING_CARS.flatMap((id) => ['hi.glb', 'traffic.glb', 'L2.glb', 'L3.glb', 'L4.glb'].map((p) => `${id}_${p}`))
    check(asked.map(([f]) => f).join() === want.join() && asked.every(([, p]) => p === 'low'), 'a desktop fetches both opening cars early, in order, at low priority, and no other car')
    asked.length = 0
    await fetchOpeningCars({ query: new URLSearchParams('intro=1'), phone: false, budgetTier: 'phone', shipped }, new AbortController().signal)
    check(asked.every(([f]) => f.endsWith('_base.vlod')), `a phone-sized budget fetches no desktop files early (${asked.length} asked for)`)
  } finally {
    globalThis.fetch = realFetch
    globalThis.location = realLocation
  }
  const plugin = readFileSync(join(here, '../games/voxels-world/places/sf/main/gpu-shell-plugin.ts'), 'utf8')
  const boot = readFileSync(join(here, '../games/voxels-world/places/sf/main/boot.ts'), 'utf8')
  const told = boot.indexOf('deps.onBudgetTier?.(budgetTier)')
  check(/onBudgetTier:[\s\S]{0,500}fetchOpeningCars/.test(plugin) && told > 0 && told < boot.indexOf('new World(', told), 'the page asks for them when it learns its budget, before it builds the world')
}

await runUnitChecks()
await runOpeningCarChecks()
if (has('gpu')) {
  await runGpuChecks()
}
if (has('matrix')) {
  await runMatrixChecks()
}
if (has('webkit')) {
  await runWebKitChecks()
}
console.log(failures.length ? `\n${failures.length} failed` : '\nall boot-honest-gate checks ok')
process.exit(failures.length ? 1 : 0)
