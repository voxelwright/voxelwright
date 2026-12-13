// Honest 'Ready Before Camera Handoff' boot gate (#1611):
// Holds the loading cover with honest staged progress (World & Collision -> Fleet Meshes -> Shaders & Warmup)
// until all four readiness pillars are genuinely complete:
//   1. All L0/L1/L2 (+ inner L3 `< farFrom`) sectors + street-furniture + mover collision within 250-300 m of spawn
//      (and forward Bay Bridge runway when intro is active) are uploaded.
//   2. Preloaded LOD2/LOD3 polygon car fleet (`fleet-lod2.ts`) + spawn/nearby cars are in GPU memory.
//   3. All `'boot'` + `'first5m'` shaders/pipelines compiled + 2 hidden warmup frames + `onSubmittedWorkDone()` done.
//   4. `play-hud`, `realm-ui`, and audio initialized.
//
// Keeps shader/warmup hooks clean and modular (`ShaderWarmupProvider`) so `#1610` (`pipeline-registry.ts`) can plug
// directly into the same `'boot'` + `'first5m'` gate without merge churn.
import { headway, STALL_MS } from './behind-loader.ts'

export type WarmPhase = 'boot' | 'first5m' | 'idle' | 'lazy' | 'studio'

/**
 * Modular shader/pipeline warmup provider hook (#1611, `#1610` integration seam).
 * `#1610` (`pipeline-registry.ts`) plugs in by registering a provider for `['boot', 'first5m']`.
 */
export interface ShaderWarmupProvider {
  readonly id: string
  /** Phases warmed by this provider (defaults to `['boot', 'first5m']`). */
  readonly phases?: readonly WarmPhase[]
  /** Compiles all pipelines owned by this provider for the active quality tier. */
  warm(onProgress?: (done: number, total: number) => void): Promise<void>
  /** Optional provider-level late compile counter (added to GPU chokepoint telemetry when present). */
  readonly latePipelineCompiles?: number
}

export type BootGateStage = 'world-collision' | 'fleet-meshes' | 'shaders-warmup' | 'ready'

export interface SpawnCorridor {
  /** Corridor endpoint in world cells `[x, z]`. */
  readonly to: readonly [number, number]
  /** Corridor half-width in world cells. */
  readonly halfWidthCells: number
}

export interface BootGateWorldProgress {
  readonly ready: number
  readonly total: number
  readonly share: number
  readonly done: boolean
}

export interface BootGateSnapshot {
  readonly stage: BootGateStage
  readonly ready: boolean
  readonly dismissed: boolean
  readonly startedAtMs: number
  readonly readyAtMs: number
  readonly dismissedAtMs: number
  readonly spawnCenterCells: readonly [number, number, number]
  readonly spawnRadiusM: number
  readonly runwayEndM: readonly [number, number] | null
  readonly world: {
    readonly sectorsReady: number
    readonly sectorsTotal: number
    readonly sectorsShare: number
    readonly sectorsDone: boolean
    readonly surveyReady: boolean
    readonly mainTilesReady: boolean
    readonly furnitureReady: boolean
    readonly moverCollisionReady: boolean
  }
  readonly fleet: {
    readonly lod2Ready: boolean
    readonly lod2Archetypes: number
    readonly lod2Bytes: number
    readonly huskWarmReady: boolean
    readonly streetReady: boolean
    readonly heroWarmReady: boolean
    readonly keptReady: boolean
  }
  readonly uiAudio: {
    readonly playHudReady: boolean
    readonly realmUiReady: boolean
    readonly audioReady: boolean
    readonly audioEnabled: boolean
  }
  readonly shaders: {
    readonly bootAndFirst5mReady: boolean
    readonly compiled: number
    readonly total: number
    readonly skipped: boolean
    readonly hiddenWarmupFrames: number
    readonly targetWarmupFrames: number
    readonly gpuWorkDone: boolean
    readonly latePipelineCompiles: number
  }
  readonly degraded: readonly string[]
}

export interface BootGateDeps {
  /** Whether the honest boot gate is active (playable SF sessions; false for landing/workbench/city). */
  readonly enabled: boolean
  /** Spawn target radius in metres (default 280 m = 2-3 SF street blocks). */
  readonly spawnRadiusM?: number
  /** Number of hidden full-scene warmup frames to render before dismissing the loader (default 2). */
  readonly hiddenWarmupFrames?: number
  /** Current spawn center in world cells `[x, y, z]`. */
  readonly getSpawnCenterCells: () => readonly [number, number, number]
  /** Optional forward runway corridor (e.g. Bay Bridge intro deck) in world cells. */
  readonly getRunwayCorridor?: () => SpawnCorridor | null
  /** Optional forward velocity `[vx, vz]` (cells/s) for runway Bay tile pre-warming. */
  readonly getRunwayVelocity?: () => readonly [number, number] | undefined
  /** Poll spawn-radius L0/L1/L2 (+ inner L3 `< farFrom`) sector upload progress. */
  readonly checkWorldSectors: (centerCells: readonly [number, number, number], radiusCells: number, corridor: SpawnCorridor | null) => BootGateWorldProgress
  /** Whether main-thread survey (`kerbs.bin`, `bridges.bin`, underfoot tile) is ready. */
  readonly isSurveyReady: () => boolean
  /** Ensures main-thread Bay tiles within spawn radius (+ optional runway) are loaded. */
  readonly ensureMainTiles: (x: number, z: number, vel?: readonly [number, number]) => Promise<boolean>
  /** Ensures street-furniture GPU view & sparks pipelines are initialized. */
  readonly ensureFurniture: () => Promise<boolean>
  /** Ensures mover physics worker collision tiles within spawn radius are loaded and acknowledged. */
  readonly ensureMoverCollision: (x: number, z: number, vel?: readonly [number, number]) => Promise<boolean>
  /** Awaits preloaded LOD2/LOD3 polygon car fleet GPU upload (`whenFleetLod2Ready`). */
  readonly awaitFleetLod2: () => Promise<{ readonly archetypes: number; readonly gpuBytes: number } | null>
  /** Awaits HSK1 street pipeline warmup (`huskStreet.warm(sceneFormat)`). */
  readonly awaitHuskWarm: () => Promise<boolean>
  /** Triggers & awaits street-life initialization and spawn-area warming (cars + roads). */
  readonly ensureStreetReady: (x: number, z: number) => Promise<boolean>
  /** Optional hero-mesh renderer pipeline warmup (when `streetMesh` is enabled). */
  readonly ensureHeroWarm?: () => Promise<boolean>
  /** Optional kept/spawn cars placement readiness. */
  readonly ensureKeptCars?: () => Promise<boolean>
  /** Awaits `realm-ui` and `play-hud` mounting. */
  readonly awaitUiReady: () => Promise<{ readonly realmUi: boolean; readonly playHud: boolean }>
  /** Whether audio is enabled (`query.get('sound') !== '0'`). */
  readonly soundEnabled: boolean
  /** Awaits audio engine initialization (non-fatal if audio fails/disabled). */
  readonly awaitAudioReady: () => Promise<boolean>
  /** Compiles all `'boot'` + `'first5m'` shaders/pipelines (Tier 1 + Tier 2 overlays + first5m VFX + registered providers). */
  readonly warmBootAndFirst5mShaders: (opts: { readonly maxMs: number; readonly deferMarkReady: boolean }) => Promise<void>
  /** Reads live shader compilation progress. */
  readonly getShaderStatus: () => { readonly ready: boolean; readonly skipped: boolean; readonly compiled: number; readonly total: number; readonly latePipelineCompiles: number }
  /** Executes `count` hidden full-scene render frames behind the opaque loader cover. */
  readonly runHiddenWarmupFrames: (count: number) => Promise<number>
  /** Awaits GPU queue completion after the hidden warmup frames (`device.queue.onSubmittedWorkDone`). */
  readonly waitGpuWorkDone: () => Promise<void>
  /** Marks pipelines ready + activates post-boot 1-at-a-time queue immediately after hidden warmup frames settle. */
  readonly markPipelinesReadyFinal: () => void
  /** Reports honest staged progress to the loading overlay (`loading.ts`). */
  readonly loader: {
    step(stage: 'world' | 'fleet' | 'shaders'): void
    stageProgress(stage: 'world' | 'fleet' | 'shaders', share: number): void
    shaderProgress(done: number, total: number): void
  }
  /** Optional abort/device-loss check. */
  readonly isStopped?: () => boolean
  /** Optional stall timeout for sector/street headway checks (ms; default `STALL_MS` = 5000). */
  readonly stallMs?: number
  /** Optional per-stage hard timeout cap (ms; default 30_000 desktop / 45_000 phone). */
  readonly stageTimeoutMs?: number
  /** Optional poll interval for sector readiness checks (ms; default 40). */
  readonly pollMs?: number
}

export interface BootGateController {
  /** Runs the full staged gate once (idempotent). Resolves once ready for camera handoff. */
  run(): Promise<BootGateSnapshot>
  /** Marks the loader cover as dismissed (called from `finishLoading()`). */
  markDismissed(): void
  /** Registers an external `'boot'`/`'first5m'` warmup provider (hook for `#1610`). */
  registerShaderProvider(provider: ShaderWarmupProvider): () => void
  /** Returns all currently registered external warmup providers. */
  readonly shaderProviders: readonly ShaderWarmupProvider[]
  /** True once all 4 readiness conditions (including 2 hidden warmup frames) have completed. */
  readonly ready: boolean
  /** Current honest snapshot exposed on `engine.bootGate`. */
  snapshot(): BootGateSnapshot
}

/** Default spawn readiness radius: 280 m (2-3 SF city blocks). */
export const DEFAULT_SPAWN_RADIUS_M = 280
/** Default hidden warmup frame count before camera handoff (#1611). */
export const DEFAULT_HIDDEN_WARMUP_FRAMES = 2
const CELLS_PER_M = 10

const withTimeout = <T>(p: Promise<T>, ms: number, fallback: T): Promise<T> => {
  if (ms <= 0) return p.catch(() => fallback)
  let timer: ReturnType<typeof setTimeout> | null = null
  return Promise.race([
    p.catch(() => fallback).finally(() => { if (timer !== null) clearTimeout(timer) }),
    new Promise<T>((resolve) => { timer = setTimeout(() => resolve(fallback), ms) }),
  ])
}

const waitTick = (ms: number): Promise<void> => new Promise<void>((r) => setTimeout(r, ms))

/**
 * Creates the staged Boot P0 readiness gate controller (#1611).
 * Pure orchestration with dependency injection so both live WebGPU SF boots and fast Node unit checks exercise the
 * exact same state machine.
 */
export function createBootGate(deps: BootGateDeps): BootGateController {
  const spawnRadiusM = Math.max(100, deps.spawnRadiusM ?? DEFAULT_SPAWN_RADIUS_M)
  const spawnRadiusCells = spawnRadiusM * CELLS_PER_M
  const targetWarmupFrames = Math.max(0, Math.floor(deps.hiddenWarmupFrames ?? DEFAULT_HIDDEN_WARMUP_FRAMES))
  const stallMs = Math.max(500, deps.stallMs ?? STALL_MS)
  const stageTimeoutMs = Math.max(2000, deps.stageTimeoutMs ?? 30_000)
  const pollMs = Math.max(5, deps.pollMs ?? 40)

  const providers = new Map<string, ShaderWarmupProvider>()
  const degraded: string[] = []
  const noteDegraded = (what: string) => {
    if (!degraded.includes(what)) degraded.push(what)
  }

  let stage: BootGateStage = deps.enabled ? 'world-collision' : 'ready'
  let ready = !deps.enabled
  let dismissed = false
  let startedAtMs = 0
  let readyAtMs = deps.enabled ? 0 : performance.now()
  let dismissedAtMs = 0

  let sectorsReady = 0
  let sectorsTotal = 0
  let sectorsShare = deps.enabled ? 0 : 1
  let sectorsDone = !deps.enabled
  let surveyReady = !deps.enabled
  let mainTilesReady = !deps.enabled
  let furnitureReady = !deps.enabled
  let moverCollisionReady = !deps.enabled

  let lod2Ready = !deps.enabled
  let lod2Archetypes = 0
  let lod2Bytes = 0
  let huskWarmReady = !deps.enabled
  let streetReady = !deps.enabled
  let heroWarmReady = !deps.enabled
  let keptReady = !deps.enabled

  let playHudReady = !deps.enabled
  let realmUiReady = !deps.enabled
  let audioReady = !deps.enabled || !deps.soundEnabled

  let bootAndFirst5mReady = !deps.enabled
  let hiddenWarmupFramesDone = 0
  let gpuWorkDone = !deps.enabled

  let runPromise: Promise<BootGateSnapshot> | null = null

  const extraLateCompiles = (): number => {
    let n = 0
    for (const p of providers.values()) {
      if (typeof p.latePipelineCompiles === 'number' && Number.isFinite(p.latePipelineCompiles)) {
        n += Math.max(0, p.latePipelineCompiles)
      }
    }
    return n
  }

  const snapshot = (): BootGateSnapshot => {
    const center = deps.getSpawnCenterCells()
    const corr = deps.getRunwayCorridor?.() ?? null
    const st = deps.getShaderStatus()
    return {
      stage,
      ready,
      dismissed,
      startedAtMs,
      readyAtMs,
      dismissedAtMs,
      spawnCenterCells: [center[0], center[1], center[2]],
      spawnRadiusM,
      runwayEndM: corr ? [corr.to[0] / CELLS_PER_M, corr.to[1] / CELLS_PER_M] : null,
      world: {
        sectorsReady,
        sectorsTotal,
        sectorsShare,
        sectorsDone,
        surveyReady,
        mainTilesReady,
        furnitureReady,
        moverCollisionReady,
      },
      fleet: {
        lod2Ready,
        lod2Archetypes,
        lod2Bytes,
        huskWarmReady,
        streetReady,
        heroWarmReady,
        keptReady,
      },
      uiAudio: {
        playHudReady,
        realmUiReady,
        audioReady,
        audioEnabled: deps.soundEnabled,
      },
      shaders: {
        bootAndFirst5mReady,
        compiled: st.compiled,
        total: st.total,
        skipped: st.skipped,
        hiddenWarmupFrames: hiddenWarmupFramesDone,
        targetWarmupFrames,
        gpuWorkDone,
        latePipelineCompiles: st.latePipelineCompiles + extraLateCompiles(),
      },
      degraded: degraded.slice(),
    }
  }

  const run = (): Promise<BootGateSnapshot> => {
    if (!deps.enabled) return Promise.resolve(snapshot())
    if (runPromise) return runPromise
    startedAtMs = performance.now()

    runPromise = (async () => {
      const spawn0 = deps.getSpawnCenterCells()
      const vel0 = deps.getRunwayVelocity?.()

      // Kick off overlapping I/O & worker tasks immediately so network, Wasm, and GPU compile overlap behind the cover.
      let tileGen = 0
      let mainTilesSettled = false
      let furnitureSettled = false
      let moverSettled = false
      let mainTilesP = withTimeout(deps.ensureMainTiles(spawn0[0], spawn0[2], vel0), stageTimeoutMs, false)
        .then((ok) => { if (tileGen === 0) { mainTilesReady = ok; mainTilesSettled = true; if (!ok) noteDegraded('main-tiles') } return ok })
      const furnitureP = withTimeout(deps.ensureFurniture(), stageTimeoutMs, false)
        .then((ok) => { furnitureReady = ok; furnitureSettled = true; if (!ok) noteDegraded('street-furniture'); return ok })
      let moverP = withTimeout(deps.ensureMoverCollision(spawn0[0], spawn0[2], vel0), stageTimeoutMs, false)
        .then((ok) => { if (tileGen === 0) { moverCollisionReady = ok; moverSettled = true; if (!ok) noteDegraded('mover-collision') } return ok })

      const fleetLod2P = withTimeout(deps.awaitFleetLod2(), stageTimeoutMs, null)
        .then((info) => {
          if (info && info.archetypes > 0) {
            lod2Ready = true
            lod2Archetypes = info.archetypes
            lod2Bytes = info.gpuBytes
            return true
          }
          noteDegraded('fleet-lod2')
          return false
        })
      const huskWarmP = withTimeout(deps.awaitHuskWarm(), stageTimeoutMs, false)
        .then((ok) => { huskWarmReady = ok; if (!ok) noteDegraded('husk-warm'); return ok })
      let streetP = withTimeout(deps.ensureStreetReady(spawn0[0], spawn0[2]), stageTimeoutMs, false)
        .then((ok) => { if (tileGen === 0) { streetReady = ok; if (!ok) noteDegraded('street-life') } return ok })
      const heroWarmP = deps.ensureHeroWarm
        ? withTimeout(deps.ensureHeroWarm(), stageTimeoutMs, false)
            .then((ok) => { heroWarmReady = ok; if (!ok) noteDegraded('hero-warm'); return ok })
        : Promise.resolve(true).then(() => { heroWarmReady = true; return true })
      const keptP = deps.ensureKeptCars
        ? withTimeout(deps.ensureKeptCars(), stageTimeoutMs, false)
            .then((ok) => { keptReady = ok; if (!ok) noteDegraded('kept-cars'); return ok })
        : Promise.resolve(true).then(() => { keptReady = true; return true })

      const uiP = withTimeout(deps.awaitUiReady(), stageTimeoutMs, { realmUi: false, playHud: false })
        .then((res) => {
          realmUiReady = res.realmUi
          playHudReady = res.playHud
          if (!res.realmUi) noteDegraded('realm-ui')
          if (!res.playHud) noteDegraded('play-hud')
          return res
        })
      const audioP = deps.soundEnabled
        ? withTimeout(deps.awaitAudioReady(), Math.min(stageTimeoutMs, 15_000), false)
            .then((ok) => { audioReady = ok; if (!ok) noteDegraded('audio'); return ok })
        : Promise.resolve(true).then(() => { audioReady = true; return true })

      // ── Stage 1: World & Collision ──────────────────────────────────────────
      stage = 'world-collision'
      deps.loader.stageProgress('world', 0)
      const worldDeadline = performance.now() + stageTimeoutMs
      const sectorHeadway = headway(true, stallMs)
      let lastCenterX = spawn0[0], lastCenterZ = spawn0[2]
      while (!deps.isStopped?.()) {
        const now = performance.now()
        surveyReady = deps.isSurveyReady()
        const center = deps.getSpawnCenterCells()
        if (Math.hypot(center[0] - lastCenterX, center[2] - lastCenterZ) > 320) {
          lastCenterX = center[0]
          lastCenterZ = center[2]
          sectorHeadway.reset()
          const myGen = ++tileGen
          mainTilesReady = false
          mainTilesSettled = false
          moverCollisionReady = false
          moverSettled = false
          streetReady = false
          const velNow = deps.getRunwayVelocity?.()
          mainTilesP = withTimeout(deps.ensureMainTiles(center[0], center[2], velNow), stageTimeoutMs, false)
            .then((ok) => { if (tileGen === myGen) { mainTilesReady = ok; mainTilesSettled = true; if (!ok) noteDegraded('main-tiles') } return ok })
          moverP = withTimeout(deps.ensureMoverCollision(center[0], center[2], velNow), stageTimeoutMs, false)
            .then((ok) => { if (tileGen === myGen) { moverCollisionReady = ok; moverSettled = true; if (!ok) noteDegraded('mover-collision') } return ok })
          streetP = withTimeout(deps.ensureStreetReady(center[0], center[2]), stageTimeoutMs, false)
            .then((ok) => { if (tileGen === myGen) { streetReady = ok; if (!ok) noteDegraded('street-life') } return ok })
        }
        const corr = deps.getRunwayCorridor?.() ?? null
        const prog = deps.checkWorldSectors(center, spawnRadiusCells, corr)
        sectorsReady = prog.ready
        sectorsTotal = prog.total
        sectorsShare = prog.share
        sectorsDone = prog.done
        const subShare =
          prog.share * 0.65
          + (surveyReady ? 0.05 : 0)
          + (mainTilesSettled ? 0.10 : 0)
          + (furnitureSettled ? 0.10 : 0)
          + (moverSettled ? 0.10 : 0)
        deps.loader.stageProgress('world', Math.min(0.99, subShare))
        const left = Math.max(0, prog.total - prog.ready)
        // Start the sector headway stall clock only after survey & main Bay tiles have settled so slow
        // network tile downloads never trip a premature sector stall before makers receive tiles.
        if (!surveyReady || !mainTilesSettled || left === 0) sectorHeadway.reset()
        const sectorsMoving = !surveyReady || !mainTilesSettled || (left > 0 && sectorHeadway(left, now))
        // Exit Stage 1 once dependencies have settled (even if degraded) rather than hanging until `stageTimeoutMs`.
        const stage1Done = surveyReady && mainTilesSettled && furnitureSettled && moverSettled && (sectorsDone || !sectorsMoving)
        if (stage1Done) {
          if (!sectorsDone) noteDegraded('world-sectors-stalled')
          break
        }
        if (now >= worldDeadline) {
          if (!sectorsDone) noteDegraded('world-sectors-timeout')
          if (!surveyReady) noteDegraded('survey-timeout')
          break
        }
        await waitTick(pollMs)
      }
      if (!deps.isStopped?.()) {
        await Promise.all([mainTilesP, furnitureP, moverP])
        deps.loader.stageProgress('world', 1)
        deps.loader.step('world')
      }

      // ── Stage 2: Fleet Meshes (plus UI & Audio init) ────────────────────────
      if (!deps.isStopped?.()) {
        stage = 'fleet-meshes'
        deps.loader.stageProgress('fleet', 0)
        const fleetItems = [
          () => (lod2Ready ? 0.30 : 0),
          () => (huskWarmReady ? 0.15 : 0),
          () => (streetReady ? 0.20 : 0),
          () => (heroWarmReady ? 0.10 : 0),
          () => (keptReady ? 0.05 : 0),
          () => (realmUiReady && playHudReady ? 0.12 : 0),
          () => (audioReady ? 0.08 : 0),
        ]
        const reportFleet = () => {
          let sum = 0
          for (let i = 0; i < fleetItems.length; i++) sum += fleetItems[i]()
          deps.loader.stageProgress('fleet', Math.min(0.99, sum))
        }
        const stage2All = Promise.all([fleetLod2P, huskWarmP, streetP, heroWarmP, keptP, uiP, audioP])
        let stage2Settled = false
        void stage2All.finally(() => { stage2Settled = true })
        while (!stage2Settled && !deps.isStopped?.()) {
          reportFleet()
          await waitTick(pollMs)
        }
        await stage2All
        deps.loader.stageProgress('fleet', 1)
        deps.loader.step('fleet')
      }

      // ── Stage 3: Shaders & Warmup (+ 2 hidden warmup frames) ────────────────
      if (!deps.isStopped?.()) {
        stage = 'shaders-warmup'
        const s0 = deps.getShaderStatus()
        deps.loader.shaderProgress(s0.compiled, Math.max(1, s0.total + targetWarmupFrames))

        // Compile all `'boot'` + `'first5m'` pipelines owned by `pipelines.ts` + Tier 2 overlays.
        await deps.warmBootAndFirst5mShaders({ maxMs: stageTimeoutMs, deferMarkReady: true })

        // Compile any external `'boot'` / `'first5m'` providers (hook for `#1610` `pipeline-registry.ts`).
        if (!deps.isStopped?.() && !deps.getShaderStatus().skipped) {
          for (const provider of providers.values()) {
            if (deps.isStopped?.() || deps.getShaderStatus().skipped) break
            const phases = provider.phases ?? ['boot', 'first5m']
            if (!phases.includes('boot') && !phases.includes('first5m')) continue
            try {
              await withTimeout(provider.warm(), stageTimeoutMs, undefined)
            } catch (e) {
              console.warn(`boot-gate shader provider "${provider.id}" failed:`, e)
              noteDegraded(`shader-provider:${provider.id}`)
            }
          }
        }

        const stAfter = deps.getShaderStatus()
        bootAndFirst5mReady = stAfter.ready || stAfter.skipped
        if (!bootAndFirst5mReady) noteDegraded('shaders-incomplete')

        // Execute 2 hidden warmup frames behind the opaque loading cover and drain GPU queue completion.
        if (!deps.isStopped?.() && !deps.getShaderStatus().skipped && targetWarmupFrames > 0) {
          const ran = await withTimeout(deps.runHiddenWarmupFrames(targetWarmupFrames), 10_000, 0)
          hiddenWarmupFramesDone = ran
          if (ran < targetWarmupFrames) noteDegraded('hidden-warmup-frames')
          deps.loader.shaderProgress(stAfter.compiled + ran, Math.max(1, stAfter.total + targetWarmupFrames))
          if (!deps.isStopped?.() && !deps.getShaderStatus().skipped) {
            await withTimeout(deps.waitGpuWorkDone(), 5_000, undefined)
            gpuWorkDone = true
          }
        } else {
          gpuWorkDone = true
        }

        // Now seal the pipeline chokepoint: any non-tool/non-studio pipeline compiled after this counts as a late compile.
        if (!deps.isStopped?.()) {
          deps.markPipelinesReadyFinal()
          deps.loader.step('shaders')
        }
      }

      if (deps.isStopped?.()) {
        noteDegraded('stopped')
        return snapshot()
      }

      stage = 'ready'
      ready = true
      readyAtMs = performance.now()
      return snapshot()
    })()

    return runPromise
  }

  return {
    run,
    markDismissed() {
      if (dismissed) return
      dismissed = true
      dismissedAtMs = performance.now()
    },
    registerShaderProvider(provider) {
      providers.set(provider.id, provider)
      return () => { providers.delete(provider.id) }
    },
    get shaderProviders() {
      return [...providers.values()]
    },
    get ready() {
      return ready
    },
    snapshot,
  }
}
