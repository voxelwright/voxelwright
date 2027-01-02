// Honest 'Ready Before Camera Handoff' boot gate (#1611, #1669):
// Holds the loading cover with honest staged progress (World & Collision -> Fleet Meshes -> Shaders & Warmup)
// until all four readiness pillars are genuinely complete:
//   1. All L0/L1/L2 (+ inner L3 `< farFrom`) sectors + street-furniture + mover collision within 250-300 m of spawn
//      (and forward Bay Bridge runway when intro is active) are uploaded.
//   2. Mesh car pipelines are warm and spawn/nearby cars are in GPU memory.
//   3. All `'boot'` + `'first5m'` shaders/pipelines compiled + 2 hidden warmup frames + `onSubmittedWorkDone()` done.
//   4. `play-hud`, `realm-ui`, and audio initialized.
//
// Distinguishes optional vs required subsystem failures (#1669, #3286):
//   - Optional failures (`street-furniture`, `mover-collision`, partial world sectors, `husk-warm`,
//     `street-life`, `hero-warm`, `kept-cars`, `characters` when player is ready and only backup/nearby
//     degraded, `realm-ui`, `play-hud`, `audio`, `shader-provider:*`, `hidden-warmup-frames`,
//     `gpu-work-done`) allow degraded playable startup with structured diagnostics and in-place `retry()` recovery.
//   - Required failures (`main-tiles`, `survey`, empty/errored `world-sectors`, `characters-player` when neither
//     primary nor animated backup loaded, failed/incomplete `shaders` when not skipped) NEVER present false success
//     (`stage = 'failed'`, `ready = false`, `dismissed = false`), preserve diagnostics, signal loader failure, and
//     support in-place `retry()` recovery.
//
// Keeps shader/warmup hooks clean and modular (`ShaderWarmupProvider`) so `#1610` (`pipeline-registry.ts`) can plug
// directly into the same `'boot'` + `'first5m'` gate without merge churn.
import type { InitialPreloadStatus } from '../../../../../engine/page/avatar-api.ts'
import { INITIAL_PRELOAD_SLOW_LINK_MAX_MS } from '../../../../../kits/characters/initial-preload.ts'
import { loading } from '../../../../../engine/page/loading.ts'
import { LOCAL } from '../../../../../engine/page/local.ts'
import { headway, STALL_MS } from './behind-loader.ts'
import { dismissFailCard, failCard } from './fail-card.ts'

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

export type BootGateStage = 'world-collision' | 'fleet-meshes' | 'shaders-warmup' | 'ready' | 'failed'
export type BootGateSeverity = 'optional' | 'required'
export type BootGateFailureKind = 'false' | 'empty' | 'timeout' | 'error' | 'stalled' | 'stopped'

export interface BootGateDiagnostic {
  readonly subsystem: string
  readonly stage: BootGateStage
  readonly severity: BootGateSeverity
  readonly kind: BootGateFailureKind
  readonly message: string
  readonly atMs: number
  readonly attempt: number
}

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
  readonly failed: boolean
  readonly dismissed: boolean
  readonly attempt: number
  readonly canRetry: boolean
  readonly startedAtMs: number
  readonly readyAtMs: number
  readonly failedAtMs: number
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
    readonly huskWarmReady: boolean
    readonly streetReady: boolean
    readonly heroWarmReady: boolean
    readonly keptReady: boolean
  }
  readonly characters: {
    readonly ready: boolean
    readonly playerReady: boolean
    readonly backupReady: boolean
    readonly nearbyReady: boolean
    readonly usedBackupForPlayer: boolean
    readonly rosterFallback: boolean
    readonly playerAvatar: string | null
    readonly backupAvatar: string | null
    readonly preloadedNearby: readonly string[]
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
  /** Per-stage elapsed wall times (ms) for Stage 1 (world), Stage 2 (fleet), character preload, and Stage 3 (shaders, #3286). */
  readonly timingsMs: {
    readonly world: number
    readonly fleet: number
    readonly characters: number
    readonly shaders: number
  }
  readonly degraded: readonly string[]
  readonly requiredFailed: readonly string[]
  readonly diagnostics: readonly BootGateDiagnostic[]
}

export interface BootGateDeps {
  /** Whether the honest boot gate is active (playable SF sessions; false for workbench/city). */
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
  /** Awaits HSK1 street pipeline warmup (`huskStreet.warm(sceneFormat)`). */
  readonly awaitHuskWarm: () => Promise<boolean>
  /** Triggers & awaits street-life initialization and spawn-area warming (cars + roads). */
  readonly ensureStreetReady: (x: number, z: number) => Promise<boolean>
  /** Optional hero-mesh renderer pipeline warmup (when `streetMesh` is enabled). */
  readonly ensureHeroWarm?: () => Promise<boolean>
  /** Optional kept/spawn cars placement readiness. */
  readonly ensureKeptCars?: () => Promise<boolean>
  /** Optional initial character preload readiness (player, pinned animated backup, nearby pedestrians, #3286). */
  readonly ensureCharactersReady?: () => Promise<InitialPreloadStatus | boolean>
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
    stageProgress(stage: 'world' | 'fleet' | 'shaders', share: number, detail?: string, timeoutMs?: number): void
    fail?: () => void
  }
  /** Optional callback invoked when a required boot pillar fails (#1669). */
  readonly onRequiredFailure?: (snapshot: BootGateSnapshot) => void
  /** Optional callback invoked when a `retry()` recovers a previously failed/degraded boot (#1669). */
  readonly onRecovered?: (snapshot: BootGateSnapshot) => void
  /** Optional abort/device-loss check. */
  readonly isStopped?: () => boolean
  /** Optional stall timeout for sector/street headway checks (ms; default `STALL_MS` = 5000). */
  readonly stallMs?: number
  /** Optional per-stage hard timeout cap (ms; default 30_000 desktop / 45_000 phone). */
  readonly stageTimeoutMs?: number
  /** Survey and main tile fetches share the streamed world budget. */
  readonly worldTimeoutMs?: number
  /** Outer safety cap (ms) for initial character preload; allows healthy slow links (1.6–4 Mbps) to finish while `ensureCharactersReady` bounds true stalls (#3286). */
  readonly charactersTimeoutMs?: number
  readonly shaderTimeoutMs?: number
  /**
   * Whether the city can be drawn with the shaders made so far. Then a slow or failed warmup opens the game with the
   * rest compiling behind play, as Skip does. Without it, unfinished shaders are a required failure.
   */
  readonly canDrawWithoutShaders?: () => boolean
  /** Optional poll interval for sector readiness checks (ms; default 40). */
  readonly pollMs?: number
}

export interface BootGateRetryOptions {
  /** When true (default), re-attempts only degraded or failed subsystems; when false, resets all stages for a full restart. */
  readonly onlyFailed?: boolean
}

export interface BootGateController {
  /** Runs the full staged gate once (idempotent). Resolves with an honest snapshot (`ready` is false on required failure or abort). */
  run(): Promise<BootGateSnapshot>
  /** Re-attempts degraded/failed subsystems (or full restart when `onlyFailed: false`) and returns the updated snapshot (#1669). */
  retry(opts?: BootGateRetryOptions): Promise<BootGateSnapshot>
  /** Marks the loader cover as dismissed (called from `finishLoading()`). Refuses to mark a failed or unready gate as dismissed. */
  markDismissed(): void
  /** Registers an external `'boot'`/`'first5m'` warmup provider (hook for `#1610`). */
  registerShaderProvider(provider: ShaderWarmupProvider): () => void
  /** Returns all currently registered external warmup providers. */
  readonly shaderProviders: readonly ShaderWarmupProvider[]
  /** True once all required readiness conditions (including Stage 3 seal) have completed. */
  readonly ready: boolean
  /** True when a required boot pillar failed and prevented camera handoff. */
  readonly failed: boolean
  /** Current honest snapshot exposed on `engine.bootGate`. */
  snapshot(): BootGateSnapshot
}

/** Default spawn readiness radius: 280 m (2-3 SF city blocks). */
export const DEFAULT_SPAWN_RADIUS_M = 280
/** Default hidden warmup frame count before camera handoff (#1611). */
export const DEFAULT_HIDDEN_WARMUP_FRAMES = 2
const CELLS_PER_M = 10

type SettleResult<T> =
  | { readonly status: 'ok'; readonly value: T }
  | { readonly status: 'timeout'; readonly ms: number }
  | { readonly status: 'error'; readonly error: unknown }

const errorMessage = (err: unknown): string => {
  if (err instanceof Error) return err.message.split('\n')[0]?.trim() || err.name
  return String(err ?? 'unknown error').split('\n')[0]?.trim() || 'unknown error'
}

const settleWithTimeout = <T>(fn: () => Promise<T> | T, ms: number): Promise<SettleResult<T>> => {
  let raw: Promise<T>
  try {
    raw = Promise.resolve(fn())
  } catch (error) {
    return Promise.resolve({ status: 'error', error })
  }
  if (ms <= 0) {
    return raw.then(
      (value): SettleResult<T> => ({ status: 'ok', value }),
      (error): SettleResult<T> => ({ status: 'error', error }),
    )
  }
  let timer: ReturnType<typeof setTimeout> | null = null
  const clear = () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }
  return Promise.race([
    raw.then(
      (value): SettleResult<T> => { clear(); return { status: 'ok', value } },
      (error): SettleResult<T> => { clear(); return { status: 'error', error } },
    ),
    new Promise<SettleResult<T>>((resolve) => {
      timer = setTimeout(() => {
        timer = null
        resolve({ status: 'timeout', ms })
      }, ms)
    }),
  ])
}

const formatSettleFailure = (label: string, res: Exclude<SettleResult<unknown>, { status: 'ok' }>): string =>
  res.status === 'timeout' ? `${label} timed out after ${res.ms} ms` : `${label} failed: ${errorMessage(res.error)}`

const waitTick = (ms: number): Promise<void> => new Promise<void>((r) => setTimeout(r, ms))

/**
 * Creates the staged Boot P0 readiness gate controller (#1611, #1669).
 * Pure orchestration with dependency injection so both live WebGPU SF boots and fast Node unit checks exercise the
 * exact same state machine.
 */
export function createBootGate(deps: BootGateDeps): BootGateController {
  const spawnRadiusM = Math.max(100, deps.spawnRadiusM ?? DEFAULT_SPAWN_RADIUS_M)
  const spawnRadiusCells = spawnRadiusM * CELLS_PER_M
  const targetWarmupFrames = Math.max(0, Math.floor(deps.hiddenWarmupFrames ?? DEFAULT_HIDDEN_WARMUP_FRAMES))
  const stallMs = Math.max(500, deps.stallMs ?? STALL_MS)
  const stageTimeoutMs = Math.max(2000, deps.stageTimeoutMs ?? 30_000)
  const worldTimeoutMs = deps.worldTimeoutMs ?? stageTimeoutMs
  const charactersTimeoutMs = deps.charactersTimeoutMs ?? Math.max(stageTimeoutMs, INITIAL_PRELOAD_SLOW_LINK_MAX_MS + 15_000)
  const pollMs = Math.max(5, deps.pollMs ?? 40)

  const providers = new Map<string, ShaderWarmupProvider>()
  const warmedProviders = new Set<string>()
  const degraded: string[] = []
  const requiredFailed: string[] = []
  const diagnostics: BootGateDiagnostic[] = []

  let stage: BootGateStage = deps.enabled ? 'world-collision' : 'ready'
  let ready = !deps.enabled
  let failed = false
  let dismissed = false
  let attempt = 0
  let startedAtMs = 0
  let readyAtMs = deps.enabled ? 0 : performance.now()
  let failedAtMs = 0
  let dismissedAtMs = 0
  let needsRecoveryCleanup = false

  let sectorsReady = 0
  let sectorsTotal = 0
  let sectorsShare = deps.enabled ? 0 : 1
  let sectorsDone = !deps.enabled
  let surveyReady = !deps.enabled
  let mainTilesReady = !deps.enabled
  let furnitureReady = !deps.enabled
  let moverCollisionReady = !deps.enabled

  let huskWarmReady = !deps.enabled
  let streetReady = !deps.enabled
  let heroWarmReady = !deps.enabled
  let keptReady = !deps.enabled

  let charactersReady = !deps.enabled || !deps.ensureCharactersReady
  let charPlayerReady = charactersReady
  let charBackupReady = charactersReady
  let charNearbyReady = charactersReady
  let charUsedBackup = false
  let charRosterFallback = false
  let charPlayerAvatar: string | null = null
  let charBackupAvatar: string | null = null
  let charPreloadedNearby: readonly string[] = []

  let playHudReady = !deps.enabled
  let realmUiReady = !deps.enabled
  let audioReady = !deps.enabled || !deps.soundEnabled

  let bootAndFirst5mReady = !deps.enabled
  let hiddenWarmupFramesDone = 0
  let gpuWorkDone = !deps.enabled
  let pipelinesSealed = !deps.enabled

  let worldStageMs = 0
  let fleetStageMs = 0
  let charactersStageMs = 0
  let shadersStageMs = 0

  let runPromise: Promise<BootGateSnapshot> | null = null
  let inFlight = false

  const clearNote = (what: string) => {
    const dIdx = degraded.indexOf(what)
    if (dIdx >= 0) degraded.splice(dIdx, 1)
    const rIdx = requiredFailed.indexOf(what)
    if (rIdx >= 0) requiredFailed.splice(rIdx, 1)
  }

  const recordFailure = (
    subsystem: string,
    atStage: BootGateStage,
    severity: BootGateSeverity,
    kind: BootGateFailureKind,
    message: string,
  ) => {
    if (!degraded.includes(subsystem)) degraded.push(subsystem)
    if (severity === 'required' && !requiredFailed.includes(subsystem)) requiredFailed.push(subsystem)
    if (diagnostics.length >= 128) diagnostics.shift()
    diagnostics.push({
      subsystem,
      stage: atStage,
      severity,
      kind,
      message,
      atMs: performance.now(),
      attempt,
    })
  }

  const extraLateCompiles = (): number => {
    let n = 0
    for (const p of providers.values()) {
      if (typeof p.latePipelineCompiles === 'number' && Number.isFinite(p.latePipelineCompiles)) {
        n += Math.max(0, p.latePipelineCompiles)
      }
    }
    return n
  }

  const safeShaderStatus = () => {
    try {
      return deps.getShaderStatus()
    } catch {
      return { ready: false, skipped: false, compiled: 0, total: 0, latePipelineCompiles: 0 }
    }
  }

  const snapshot = (): BootGateSnapshot => {
    let center: readonly [number, number, number] = [0, 0, 0]
    try { center = deps.getSpawnCenterCells() } catch { /* fallback */ }
    let corr: SpawnCorridor | null = null
    try { corr = deps.getRunwayCorridor?.() ?? null } catch { /* fallback */ }
    const st = safeShaderStatus()
    return {
      stage,
      ready,
      failed,
      dismissed,
      attempt,
      canRetry: deps.enabled && !inFlight && (failed || degraded.length > 0 || !ready),
      startedAtMs,
      readyAtMs,
      failedAtMs,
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
        huskWarmReady,
        streetReady,
        heroWarmReady,
        keptReady,
      },
      characters: {
        ready: charactersReady,
        playerReady: charPlayerReady,
        backupReady: charBackupReady,
        nearbyReady: charNearbyReady,
        usedBackupForPlayer: charUsedBackup,
        rosterFallback: charRosterFallback,
        playerAvatar: charPlayerAvatar,
        backupAvatar: charBackupAvatar,
        preloadedNearby: charPreloadedNearby.slice(),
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
      timingsMs: {
        world: Math.round(worldStageMs),
        fleet: Math.round(fleetStageMs),
        characters: Math.round(charactersStageMs),
        shaders: Math.round(shadersStageMs),
      },
      degraded: degraded.slice(),
      requiredFailed: requiredFailed.slice(),
      diagnostics: diagnostics.slice(),
    }
  }

  const resetAllState = () => {
    degraded.length = 0
    requiredFailed.length = 0
    warmedProviders.clear()
    stage = 'world-collision'
    ready = false
    failed = false
    dismissed = false
    readyAtMs = 0
    failedAtMs = 0
    dismissedAtMs = 0
    sectorsReady = 0
    sectorsTotal = 0
    sectorsShare = 0
    sectorsDone = false
    surveyReady = false
    mainTilesReady = false
    furnitureReady = false
    moverCollisionReady = false
    huskWarmReady = false
    streetReady = false
    heroWarmReady = false
    keptReady = false
    charactersReady = !deps.ensureCharactersReady
    charPlayerReady = charactersReady
    charBackupReady = charactersReady
    charNearbyReady = charactersReady
    charUsedBackup = false
    charRosterFallback = false
    charPlayerAvatar = null
    charBackupAvatar = null
    charPreloadedNearby = []
    playHudReady = false
    realmUiReady = false
    audioReady = !deps.soundEnabled
    bootAndFirst5mReady = false
    hiddenWarmupFramesDone = 0
    gpuWorkDone = false
    pipelinesSealed = false
    worldStageMs = 0
    fleetStageMs = 0
    charactersStageMs = 0
    shadersStageMs = 0
  }

  const surfaceRequiredFailure = (snap: BootGateSnapshot) => {
    try { deps.loader.fail?.() } catch { /* ignore */ }
    if (deps.onRequiredFailure) {
      deps.onRequiredFailure(snap)
      return
    }
    if (typeof document === 'undefined' || typeof window === 'undefined') return
    loading.fail()
    const summary = snap.diagnostics
      .filter((d) => d.severity === 'required' && d.attempt === snap.attempt)
      .map((d) => d.message)
      .join('; ') || `Required startup check failed (${snap.requiredFailed.join(', ')})`
    document.documentElement.dataset.failed = '1'
    document.documentElement.dataset.failReason = summary.slice(0, 180)
    needsRecoveryCleanup = true
    const placeName = LOCAL?.name ?? 'The world'
    failCard({
      title: `${placeName} couldn't finish loading`,
      lines: [
        'A required startup step did not complete. You can try again without losing this tab, or reload the page.',
        `Detail: ${summary.slice(0, 180)}`,
      ],
      keys: [
        {
          label: 'Try again',
          main: true,
          run: (btn) => {
            btn.disabled = true
            btn.textContent = 'Retrying…'
            dismissFailCard()
            void retry({ onlyFailed: true })
          },
        },
        { label: 'Reload', run: () => location.reload() },
      ],
    })
  }

  const clearRecoveryOverlayOnSuccess = (snap: BootGateSnapshot) => {
    if (needsRecoveryCleanup && typeof document !== 'undefined') {
      dismissFailCard()
      needsRecoveryCleanup = false
      const loaderEl = document.getElementById('loading')
      if (loaderEl?.classList.contains('failed')) loaderEl.remove()
      markDismissed()
    }
    deps.onRecovered?.(snap)
  }

  const executeAttempt = async (onlyFailed: boolean): Promise<BootGateSnapshot> => {
    inFlight = true
    const wasFailedOrDegraded = attempt > 0 && (failed || degraded.length > 0)
    const myAttempt = ++attempt
    if (!onlyFailed) {
      resetAllState()
    } else {
      failed = false
      failedAtMs = 0
      clearNote('stopped')
    }
    if (startedAtMs === 0 || !onlyFailed) startedAtMs = performance.now()

    try {
      const spawn0 = deps.getSpawnCenterCells()
      const vel0 = deps.getRunwayVelocity?.()

      // Kick off overlapping I/O & worker tasks for any incomplete subsystem so network, Wasm, and GPU compile overlap behind the cover.
      let tileGen = 0
      let mainTilesSettled = mainTilesReady
      let furnitureSettled = furnitureReady
      let moverSettled = moverCollisionReady
      let mainTilesFailed = false

      const startMainTiles = (gen: number, x: number, z: number, vel?: readonly [number, number]): Promise<boolean> => {
        clearNote('main-tiles')
        return settleWithTimeout(() => deps.ensureMainTiles(x, z, vel), worldTimeoutMs).then((res) => {
          if (myAttempt !== attempt || tileGen !== gen) return false
          mainTilesSettled = true
          if (res.status === 'ok' && res.value) {
            mainTilesReady = true
            mainTilesFailed = false
            return true
          }
          mainTilesReady = false
          mainTilesFailed = true
          const kind: BootGateFailureKind = res.status === 'ok' ? 'false' : res.status
          const msg = res.status === 'ok' ? 'main-tiles returned false' : formatSettleFailure('main-tiles', res)
          recordFailure('main-tiles', 'world-collision', 'required', kind, msg)
          return false
        })
      }

      const startFurniture = (): Promise<boolean> => {
        clearNote('street-furniture')
        return settleWithTimeout(() => deps.ensureFurniture(), stageTimeoutMs).then((res) => {
          if (myAttempt !== attempt) return false
          furnitureSettled = true
          if (res.status === 'ok' && res.value) {
            furnitureReady = true
            return true
          }
          furnitureReady = false
          const kind: BootGateFailureKind = res.status === 'ok' ? 'false' : res.status
          const msg = res.status === 'ok' ? 'street-furniture returned false' : formatSettleFailure('street-furniture', res)
          recordFailure('street-furniture', 'world-collision', 'optional', kind, msg)
          return false
        })
      }

      const startMover = (gen: number, x: number, z: number, vel?: readonly [number, number]): Promise<boolean> => {
        clearNote('mover-collision')
        return settleWithTimeout(() => deps.ensureMoverCollision(x, z, vel), stageTimeoutMs).then((res) => {
          if (myAttempt !== attempt || tileGen !== gen) return false
          moverSettled = true
          if (res.status === 'ok' && res.value) {
            moverCollisionReady = true
            return true
          }
          moverCollisionReady = false
          const kind: BootGateFailureKind = res.status === 'ok' ? 'false' : res.status
          const msg = res.status === 'ok' ? 'mover-collision returned false' : formatSettleFailure('mover-collision', res)
          recordFailure('mover-collision', 'world-collision', 'optional', kind, msg)
          return false
        })
      }

      let mainTilesP = mainTilesReady ? Promise.resolve(true) : startMainTiles(0, spawn0[0], spawn0[2], vel0)
      const furnitureP = furnitureReady ? Promise.resolve(true) : startFurniture()
      let moverP = moverCollisionReady ? Promise.resolve(true) : startMover(0, spawn0[0], spawn0[2], vel0)

      const huskWarmP = huskWarmReady
        ? Promise.resolve(true)
        : (() => {
            clearNote('husk-warm')
            return settleWithTimeout(() => deps.awaitHuskWarm(), stageTimeoutMs).then((res) => {
              if (myAttempt !== attempt) return false
              if (res.status === 'ok' && res.value) {
                huskWarmReady = true
                return true
              }
              huskWarmReady = false
              const kind: BootGateFailureKind = res.status === 'ok' ? 'false' : res.status
              const msg = res.status === 'ok' ? 'husk-warm returned false' : formatSettleFailure('husk-warm', res)
              recordFailure('husk-warm', 'fleet-meshes', 'optional', kind, msg)
              return false
            })
          })()

      const startStreet = (gen: number, x: number, z: number): Promise<boolean> => {
        clearNote('street-life')
        return settleWithTimeout(() => deps.ensureStreetReady(x, z), stageTimeoutMs).then((res) => {
          if (myAttempt !== attempt || tileGen !== gen) return false
          if (res.status === 'ok' && res.value) {
            streetReady = true
            return true
          }
          streetReady = false
          const kind: BootGateFailureKind = res.status === 'ok' ? 'false' : res.status
          const msg = res.status === 'ok' ? 'street-life returned false' : formatSettleFailure('street-life', res)
          recordFailure('street-life', 'fleet-meshes', 'optional', kind, msg)
          return false
        })
      }
      let streetP = streetReady ? Promise.resolve(true) : startStreet(0, spawn0[0], spawn0[2])

      const heroWarmP = heroWarmReady
        ? Promise.resolve(true)
        : deps.ensureHeroWarm
          ? (() => {
              clearNote('hero-warm')
              return settleWithTimeout(() => deps.ensureHeroWarm!(), stageTimeoutMs).then((res) => {
                if (myAttempt !== attempt) return false
                if (res.status === 'ok' && res.value) {
                  heroWarmReady = true
                  return true
                }
                heroWarmReady = false
                const kind: BootGateFailureKind = res.status === 'ok' ? 'false' : res.status
                const msg = res.status === 'ok' ? 'hero-warm returned false' : formatSettleFailure('hero-warm', res)
                recordFailure('hero-warm', 'fleet-meshes', 'optional', kind, msg)
                return false
              })
            })()
          : Promise.resolve(true).then(() => { heroWarmReady = true; return true })

      const keptP = keptReady
        ? Promise.resolve(true)
        : deps.ensureKeptCars
          ? (() => {
              clearNote('kept-cars')
              return settleWithTimeout(() => deps.ensureKeptCars!(), stageTimeoutMs).then((res) => {
                if (myAttempt !== attempt) return false
                if (res.status === 'ok' && res.value) {
                  keptReady = true
                  return true
                }
                keptReady = false
                const kind: BootGateFailureKind = res.status === 'ok' ? 'false' : res.status
                const msg = res.status === 'ok' ? 'kept-cars returned false' : formatSettleFailure('kept-cars', res)
                recordFailure('kept-cars', 'fleet-meshes', 'optional', kind, msg)
                return false
              })
            })()
          : Promise.resolve(true).then(() => { keptReady = true; return true })

      const uiP = (realmUiReady && playHudReady)
        ? Promise.resolve({ realmUi: realmUiReady, playHud: playHudReady })
        : (() => {
            if (!realmUiReady) clearNote('realm-ui')
            if (!playHudReady) clearNote('play-hud')
            return settleWithTimeout(() => deps.awaitUiReady(), stageTimeoutMs).then((res) => {
              if (myAttempt !== attempt) return { realmUi: false, playHud: false }
              if (res.status === 'ok') {
                realmUiReady = res.value.realmUi
                playHudReady = res.value.playHud
                if (!res.value.realmUi) recordFailure('realm-ui', 'fleet-meshes', 'optional', 'false', 'realm-ui returned false')
                if (!res.value.playHud) recordFailure('play-hud', 'fleet-meshes', 'optional', 'false', 'play-hud returned false')
                return res.value
              }
              realmUiReady = false
              playHudReady = false
              const msg = formatSettleFailure('ui', res)
              recordFailure('realm-ui', 'fleet-meshes', 'optional', res.status, msg)
              recordFailure('play-hud', 'fleet-meshes', 'optional', res.status, msg)
              return { realmUi: false, playHud: false }
            })
          })()

      const audioP = !deps.soundEnabled
        ? Promise.resolve(true).then(() => { audioReady = true; return true })
        : audioReady
          ? Promise.resolve(true)
          : (() => {
              clearNote('audio')
              return settleWithTimeout(() => deps.awaitAudioReady(), Math.min(stageTimeoutMs, 15_000)).then((res) => {
                if (myAttempt !== attempt) return false
                if (res.status === 'ok' && res.value) {
                  audioReady = true
                  return true
                }
                audioReady = false
                const kind: BootGateFailureKind = res.status === 'ok' ? 'false' : res.status
                const msg = res.status === 'ok' ? 'audio returned false' : formatSettleFailure('audio', res)
                recordFailure('audio', 'fleet-meshes', 'optional', kind, msg)
                return false
              })
            })()

      // ── Stage 1: World & Collision ──────────────────────────────────────────
      const needStage1 = !onlyFailed || !sectorsDone || !surveyReady || !mainTilesReady || !furnitureReady || !moverCollisionReady
      if (needStage1) {
        const stage1T0 = performance.now()
        clearNote('world-sectors-stalled')
        clearNote('world-sectors-timeout')
        clearNote('world-sectors-empty')
        clearNote('world-sectors-error')
        clearNote('survey-timeout')
        clearNote('survey-error')
        stage = 'world-collision'
        deps.loader.stageProgress('world', 0, 'Loading nearby streets', worldTimeoutMs)
        const worldDeadline = performance.now() + worldTimeoutMs
        const sectorHeadway = headway(true, stallMs)
        let lastCenterX = spawn0[0], lastCenterZ = spawn0[2]
        let stage1FatalError = false

        while (!deps.isStopped?.()) {
          const now = performance.now()
          try {
            surveyReady = deps.isSurveyReady()
          } catch (err) {
            surveyReady = false
            stage1FatalError = true
            recordFailure('survey-error', 'world-collision', 'required', 'error', `survey check threw: ${errorMessage(err)}`)
            break
          }
          const center = deps.getSpawnCenterCells()
          if (Math.hypot(center[0] - lastCenterX, center[2] - lastCenterZ) > 320) {
            lastCenterX = center[0]
            lastCenterZ = center[2]
            sectorHeadway.reset()
            const myGen = ++tileGen
            mainTilesReady = false
            mainTilesSettled = false
            mainTilesFailed = false
            moverCollisionReady = false
            moverSettled = false
            streetReady = false
            const velNow = deps.getRunwayVelocity?.()
            mainTilesP = startMainTiles(myGen, center[0], center[2], velNow)
            moverP = startMover(myGen, center[0], center[2], velNow)
            streetP = startStreet(myGen, center[0], center[2])
          }
          const corr = deps.getRunwayCorridor?.() ?? null
          let prog: BootGateWorldProgress
          try {
            prog = deps.checkWorldSectors(center, spawnRadiusCells, corr)
          } catch (err) {
            sectorsDone = false
            stage1FatalError = true
            recordFailure('world-sectors-error', 'world-collision', 'required', 'error', `world sectors check threw: ${errorMessage(err)}`)
            break
          }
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
          const detail = !prog.done && prog.total > 0 ? `Streaming city sectors · ${prog.ready}/${prog.total}`
            : !surveyReady || !mainTilesSettled ? 'Loading nearby streets'
            : !furnitureSettled ? 'Placing street fixtures'
            : !moverSettled ? 'Preparing street collisions' : 'Checking nearby streets'
          deps.loader.stageProgress('world', Math.min(0.99, subShare), detail)

          // Fast-fail Stage 1 as soon as required main-tiles fails without waiting on downstream work.
          if (mainTilesFailed) {
            stage1FatalError = true
            break
          }

          const left = Math.max(0, prog.total - prog.ready)
          // A streamed survey can finish while workers are still fetching and building the first
          // batch. Bound that wait by the world deadline. Measure gaps between uploads once they start.
          const awaitingInput = !surveyReady || !mainTilesSettled || (deps.worldTimeoutMs !== undefined && sectorsReady === 0)
          if (awaitingInput || left === 0) sectorHeadway.reset()
          const sectorsMoving = awaitingInput || (left > 0 && sectorHeadway(left, now))
          // Exit Stage 1 once dependencies have settled (even if degraded) rather than hanging until the world deadline.
          const stage1Done = surveyReady && mainTilesSettled && furnitureSettled && moverSettled && (sectorsDone || !sectorsMoving)
          if (stage1Done) {
            if (!sectorsDone) {
              if (sectorsReady === 0) {
                recordFailure('world-sectors-empty', 'world-collision', 'required', 'empty', `world sectors stalled with 0/${sectorsTotal} uploaded`)
              } else {
                recordFailure('world-sectors-stalled', 'world-collision', 'optional', 'stalled', `world sectors stalled at ${sectorsReady}/${sectorsTotal}`)
              }
            }
            break
          }
          if (now >= worldDeadline) {
            if (!surveyReady) {
              recordFailure('survey-timeout', 'world-collision', 'required', 'timeout', `survey did not become ready within ${worldTimeoutMs} ms`)
            }
            if (!sectorsDone) {
              if (sectorsReady === 0) {
                recordFailure('world-sectors-empty', 'world-collision', 'required', 'empty', `world sectors timed out with 0/${sectorsTotal} uploaded`)
              } else {
                recordFailure('world-sectors-timeout', 'world-collision', 'optional', 'timeout', `world sectors timed out at ${sectorsReady}/${sectorsTotal}`)
              }
            }
            break
          }
          await waitTick(pollMs)
        }
        if (!deps.isStopped?.() && !stage1FatalError && requiredFailed.length === 0) {
          await Promise.all([mainTilesP, furnitureP, moverP])
        }
        if (!deps.isStopped?.() && requiredFailed.length === 0) {
          deps.loader.stageProgress('world', 1)
          deps.loader.step('world')
        }
        worldStageMs = performance.now() - stage1T0
      }

      // If Stage 1 failed a required pillar, stop immediately — never advance to Fleet/Shaders or fake success.
      const hasStage1RequiredFailure = requiredFailed.some(
        (r) => r === 'main-tiles' || r === 'survey-timeout' || r === 'survey-error' || r === 'world-sectors-empty' || r === 'world-sectors-error',
      )
      if (!deps.isStopped?.() && hasStage1RequiredFailure) {
        stage = 'failed'
        ready = false
        failed = true
        failedAtMs = performance.now()
        const snap = snapshot()
        surfaceRequiredFailure(snap)
        return snap
      }

      // ── Stage 2: Fleet Meshes, Initial Characters, UI & Audio ───────────────
      const startCharacters = (): Promise<boolean> => {
        if (!deps.ensureCharactersReady) {
          charactersReady = true
          charPlayerReady = true
          charBackupReady = true
          charNearbyReady = true
          return Promise.resolve(true)
        }
        clearNote('characters')
        clearNote('characters-player')
        const charT0 = performance.now()
        return settleWithTimeout(() => deps.ensureCharactersReady!(), charactersTimeoutMs).then((res) => {
          if (myAttempt !== attempt) return false
          charactersStageMs = performance.now() - charT0
          if (res.status === 'ok') {
            const val = res.value
            if (typeof val === 'boolean') {
              charactersReady = val
              charPlayerReady = val
              charBackupReady = val
              charNearbyReady = val
              if (!val) recordFailure('characters-player', 'fleet-meshes', 'required', 'false', 'player character preload returned false')
              return val
            }
            charactersReady = val.ready
            charPlayerReady = val.playerReady
            charBackupReady = val.backupReady
            charNearbyReady = val.nearbyReady
            charUsedBackup = val.usedBackupForPlayer
            charRosterFallback = val.rosterFallback
            charPlayerAvatar = val.playerAvatar
            charBackupAvatar = val.backupAvatar
            charPreloadedNearby = val.preloadedNearby.slice()
            if (!val.playerReady) {
              // Neither primary player nor animated backup loaded: required failure so the bounded Retry screen
              // appears instead of dismissing the loader into invisible gameplay (#3286).
              recordFailure(
                'characters-player',
                'fleet-meshes',
                'required',
                val.timedOut ? 'timeout' : 'false',
                'player character and animated backup failed to load',
              )
            } else if (!val.ready) {
              const missing = [
                !val.backupReady ? 'backup' : null,
                !val.nearbyReady ? 'nearby-pedestrians' : null,
              ].filter(Boolean).join(', ')
              recordFailure(
                'characters',
                'fleet-meshes',
                'optional',
                val.timedOut ? 'timeout' : 'false',
                `initial character preload incomplete (${missing || 'unknown'})`,
              )
            }
            return val.ready
          }
          charactersReady = false
          const msg = formatSettleFailure('characters', res)
          if (!charPlayerReady) {
            recordFailure('characters-player', 'fleet-meshes', 'required', res.status, msg)
          } else {
            recordFailure('characters', 'fleet-meshes', 'optional', res.status, msg)
          }
          return false
        })
      }

      const needStage2 = !onlyFailed || !huskWarmReady || !streetReady || !heroWarmReady || !keptReady || !charactersReady || !realmUiReady || !playHudReady || (deps.soundEnabled && !audioReady)
      if (!deps.isStopped?.() && needStage2) {
        const stage2T0 = performance.now()
        stage = 'fleet-meshes'
        deps.loader.stageProgress('fleet', 0, 'Loading vehicles', stageTimeoutMs)
        // Phase 1 character preload (player, backup, manifest) already started in parallel at boot; wait on `streetP`
        // so Phase 2 also samples and preloads the exact nearby pedestrians spawned around the final spawn view (#3286).
        const charactersP = charactersReady ? Promise.resolve(true) : streetP.then(() => startCharacters())
        const fleetItems = [
          () => (huskWarmReady ? 0.30 : 0),
          () => (streetReady ? 0.22 : 0),
          () => (heroWarmReady ? 0.12 : 0),
          () => (keptReady ? 0.05 : 0),
          () => (charactersReady ? 0.15 : 0),
          () => (realmUiReady && playHudReady ? 0.10 : 0),
          () => (audioReady ? 0.06 : 0),
        ]
        const reportFleet = () => {
          let sum = 0
          for (let i = 0; i < fleetItems.length; i++) sum += fleetItems[i]()
          const detail = !huskWarmReady || !heroWarmReady || !keptReady ? 'Loading vehicles'
            : !streetReady ? 'Preparing traffic'
            : !charactersReady ? 'Loading characters'
            : !realmUiReady || !playHudReady ? 'Preparing controls' : 'Starting audio'
          deps.loader.stageProgress('fleet', Math.min(0.99, sum), detail)
        }
        const stage2All = Promise.all([huskWarmP, streetP, heroWarmP, keptP, charactersP, uiP, audioP])
        let stage2Settled = false
        void stage2All.finally(() => { stage2Settled = true })
        while (!stage2Settled && !deps.isStopped?.()) {
          reportFleet()
          await waitTick(pollMs)
        }
        if (!deps.isStopped?.()) {
          await stage2All
          if (!requiredFailed.includes('characters-player')) {
            deps.loader.stageProgress('fleet', 1)
            deps.loader.step('fleet')
          }
        }
        fleetStageMs = performance.now() - stage2T0
      }

      // If Stage 2 failed a required pillar (e.g. neither primary player nor animated backup loaded), stop cleanly
      // and surface the bounded Retry UI rather than dismissing into invisible play (#3286).
      if (!deps.isStopped?.() && requiredFailed.includes('characters-player')) {
        stage = 'failed'
        ready = false
        failed = true
        failedAtMs = performance.now()
        const snap = snapshot()
        surfaceRequiredFailure(snap)
        return snap
      }

      // ── Stage 3: Shaders & Warmup (+ 2 hidden warmup frames) ────────────────
      const pendingProviders = [...providers.values()].filter((p) => {
        const phases = p.phases ?? ['boot', 'first5m']
        return (phases.includes('boot') || phases.includes('first5m')) && !warmedProviders.has(p.id)
      })
      const needStage3 = !onlyFailed || !bootAndFirst5mReady || pendingProviders.length > 0 || hiddenWarmupFramesDone < targetWarmupFrames || !gpuWorkDone || !pipelinesSealed
      if (!deps.isStopped?.() && needStage3) {
        const stage3T0 = performance.now()
        stage = 'shaders-warmup'
        // The paced compiler reports its own manifest. Frames and queue drain are separate work.
        const shaderTimeoutMs = deps.shaderTimeoutMs ?? stageTimeoutMs
        deps.loader.stageProgress('shaders', 0, 'Preparing shaders', shaderTimeoutMs)

        // Compile all `'boot'` + `'first5m'` pipelines owned by `pipelines.ts` + Tier 2 overlays.
        if (!bootAndFirst5mReady) {
          clearNote('shaders-failed')
          clearNote('shaders-incomplete')
          const warmRes = await settleWithTimeout(
            () => deps.warmBootAndFirst5mShaders({ maxMs: shaderTimeoutMs, deferMarkReady: true }),
            shaderTimeoutMs,
          )
          const stAfterWarm = safeShaderStatus()
          if (warmRes.status !== 'ok' && !stAfterWarm.skipped) {
            bootAndFirst5mReady = false
            recordFailure('shaders-failed', 'shaders-warmup', deps.canDrawWithoutShaders?.() ? 'optional' : 'required', warmRes.status, formatSettleFailure('boot shaders', warmRes))
          } else {
            bootAndFirst5mReady = stAfterWarm.ready || stAfterWarm.skipped
            if (!bootAndFirst5mReady) {
              recordFailure(
                'shaders-incomplete',
                'shaders-warmup',
                deps.canDrawWithoutShaders?.() ? 'optional' : 'required',
                'false',
                `boot shaders incomplete (${stAfterWarm.compiled}/${stAfterWarm.total})`,
              )
            }
          }
        }

        // Compile any external `'boot'` / `'first5m'` providers (hook for `#1610` `pipeline-registry.ts`).
        if (!deps.isStopped?.() && requiredFailed.length === 0 && !safeShaderStatus().skipped) {
          // Together: the registry bounds what compiles at once, and one that hangs costs the others nothing.
          let warmed = 0
          const all = Promise.all(pendingProviders.map(async (provider) => {
            const subId = `shader-provider:${provider.id}`
            clearNote(subId)
            const provRes = await settleWithTimeout(() => provider.warm(), stageTimeoutMs)
            if (provRes.status === 'ok') {
              warmedProviders.add(provider.id)
            } else {
              const msg = formatSettleFailure(`shader provider "${provider.id}"`, provRes)
              console.warn(`boot-gate ${msg}`)
              recordFailure(subId, 'shaders-warmup', 'optional', provRes.status, msg)
            }
            warmed++
          }))
          let settled = false
          void all.finally(() => { settled = true })
          // When the shaders above ran out of time these start all the same, and play does not wait for them.
          while (!settled && bootAndFirst5mReady && !deps.isStopped?.() && !safeShaderStatus().skipped) {
            deps.loader.stageProgress('shaders', 0.90 + 0.05 * warmed / pendingProviders.length, `Warming scene effects · ${warmed}/${pendingProviders.length}`)
            await Promise.race([all, waitTick(pollMs)])
          }
        }

        const stAfter = safeShaderStatus()

        // Execute 2 hidden warmup frames behind the opaque loading cover and drain GPU queue completion.
        if (!deps.isStopped?.() && requiredFailed.length === 0 && bootAndFirst5mReady && !stAfter.skipped && targetWarmupFrames > 0) {
          if (hiddenWarmupFramesDone < targetWarmupFrames) {
            clearNote('hidden-warmup-frames')
            const remain = targetWarmupFrames - hiddenWarmupFramesDone
            deps.loader.stageProgress('shaders', 0.95, 'Drawing the first frames')
            const frameRes = await settleWithTimeout(() => deps.runHiddenWarmupFrames(remain), 10_000)
            if (frameRes.status === 'ok') {
              hiddenWarmupFramesDone += Math.max(0, frameRes.value)
              if (hiddenWarmupFramesDone < targetWarmupFrames) {
                recordFailure(
                  'hidden-warmup-frames',
                  'shaders-warmup',
                  'optional',
                  'false',
                  `hidden warmup rendered ${hiddenWarmupFramesDone}/${targetWarmupFrames} frames`,
                )
              }
            } else {
              recordFailure('hidden-warmup-frames', 'shaders-warmup', 'optional', frameRes.status, formatSettleFailure('hidden warmup frames', frameRes))
            }
          }
          if (!deps.isStopped?.() && !safeShaderStatus().skipped && !gpuWorkDone) {
            clearNote('gpu-work-done')
            deps.loader.stageProgress('shaders', 0.99, 'Finishing the first frames')
            const drainRes = await settleWithTimeout(() => deps.waitGpuWorkDone(), 5_000)
            if (drainRes.status === 'ok') {
              gpuWorkDone = true
            } else {
              gpuWorkDone = false
              recordFailure('gpu-work-done', 'shaders-warmup', 'optional', drainRes.status, formatSettleFailure('GPU queue drain', drainRes))
            }
          }
        } else if (requiredFailed.length === 0) {
          gpuWorkDone = true
        }

        // Now seal the pipeline chokepoint: any non-tool/non-studio pipeline compiled after this counts as a late compile.
        if (!deps.isStopped?.() && requiredFailed.length === 0 && !pipelinesSealed) {
          deps.markPipelinesReadyFinal()
          pipelinesSealed = true
          deps.loader.step('shaders')
        }
        shadersStageMs = performance.now() - stage3T0
      }

      if (deps.isStopped?.()) {
        recordFailure('stopped', stage, 'required', 'stopped', 'boot aborted by device loss or engine teardown')
        ready = false
        return snapshot()
      }

      if (requiredFailed.length > 0) {
        stage = 'failed'
        ready = false
        failed = true
        failedAtMs = performance.now()
        const snap = snapshot()
        surfaceRequiredFailure(snap)
        return snap
      }

      stage = 'ready'
      ready = true
      failed = false
      readyAtMs = performance.now()
      const snap = snapshot()
      if (wasFailedOrDegraded) clearRecoveryOverlayOnSuccess(snap)
      return snap
    } finally {
      inFlight = false
    }
  }

  const run = (): Promise<BootGateSnapshot> => {
    if (!deps.enabled) return Promise.resolve(snapshot())
    if (runPromise) return runPromise
    runPromise = executeAttempt(false)
    return runPromise
  }

  const retry = async (opts?: BootGateRetryOptions): Promise<BootGateSnapshot> => {
    if (!deps.enabled) return snapshot()
    const onlyFailed = opts?.onlyFailed !== false
    if (inFlight && runPromise) {
      await runPromise
    }
    runPromise = executeAttempt(onlyFailed)
    return runPromise
  }

  const markDismissed = () => {
    if (dismissed) return
    if (deps.enabled && (!ready || failed || stage !== 'ready')) return
    dismissed = true
    dismissedAtMs = performance.now()
  }

  return {
    run,
    retry,
    markDismissed,
    registerShaderProvider(provider) {
      providers.set(provider.id, provider)
      return () => {
        providers.delete(provider.id)
        warmedProviders.delete(provider.id)
      }
    },
    get shaderProviders() {
      return [...providers.values()]
    },
    get ready() {
      return ready
    },
    get failed() {
      return failed
    },
    snapshot,
  }
}
