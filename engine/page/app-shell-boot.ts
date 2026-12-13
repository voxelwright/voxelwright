// Game and Studio share one page. Only load the mode implementations when
// adopting an existing world or entering the shell directly from a Studio URL.
import type { KeyGate } from './key-gate.ts'
import type { MapSystem } from './minimap.ts'
import type { PhoneOS } from './phone.ts'

export interface GameRuntime {
  readonly device: GPUDevice
  setRunning(running: boolean): void
  releaseWorldCore(): boolean
  releaseWorldChunks(): boolean
  resumeWorldChunks(): void
  getMap(): MapSystem | null
  getPhone(): PhoneOS | null
}

interface ShellStart {
  game: GameRuntime | null
  keys: KeyGate
  query: URLSearchParams
  canvas: HTMLCanvasElement
  boot(): Promise<GameRuntime>
}

export interface GameBootState {
  current(): GameRuntime | null
  ensure(progress: (f: number) => void): Promise<GameRuntime>
}

export function createGameBoot(initial: GameRuntime | null, boot: () => Promise<GameRuntime>): GameBootState {
  let activeGame = initial
  let activeGameBoot: Promise<GameRuntime> | null = null
  return {
    current: () => activeGame,
    async ensure(progress) {
      if (activeGame) {
        progress(1)
        return activeGame
      }
      progress(0.25)
      const pending = activeGameBoot ?? (activeGameBoot = Promise.resolve().then(() => boot()))
      try {
        activeGame = await pending
      } catch (err) {
        if (activeGameBoot === pending) activeGameBoot = null
        throw err
      }
      progress(1)
      return activeGame
    },
  }
}

export async function installGameShell({ game, keys, query, canvas, boot }: ShellStart): Promise<void> {
  const coldStudio = !game
  const gameBoot = createGameBoot(game, boot)
  let store: Storage | null = null
  try { store = localStorage } catch { store = null }
  const [shellMod, studioMod, { setSettingsNavigator }] = await Promise.all([
    import('./app-shell.ts'),
    import('./studio-modes.ts'),
    import('./settings-console.ts'),
  ])
  if (!shellMod.appShellAsked(location.search, store)) return

  const visuals = studioMod.createTransitionVisuals({ doc: document, win: window })
  const loader = shellMod.createPackLoader({
    loadWorldCore: async ({ signal, progress }) => {
      const runtime = await gameBoot.ensure(progress)
      if (signal.aborted) {
        runtime.setRunning(false)
        runtime.releaseWorldChunks()
        runtime.releaseWorldCore()
      }
    },
    loadWorldChunks: async ({ signal, progress }) => {
      progress(0.35)
      if (signal.aborted) return
      gameBoot.current()?.resumeWorldChunks()
      progress(1)
    },
    releaseWorldCore: () => gameBoot.current()?.releaseWorldCore() ?? true,
    releaseWorldChunks: () => gameBoot.current()?.releaseWorldChunks() ?? true,
  })
  const modes = studioMod.createStudioModes({
    doc: document,
    win: window,
    keys,
    visuals,
    getDevice: () => gameBoot.current()?.device ?? null,
  })
  shellMod.installAppShell({
    win: window,
    doc: document,
    telemetry: shellMod.shellTelemetryOn(query),
    setNavigator: setSettingsNavigator,
    slow: shellMod.appShellSlow(location.search),
    keys,
    loader,
    modes,
    coldStudio,
    onStatus: (s) => visuals.update(s),
    game: shellMod.gamePageMode({
      doc: document,
      map: () => gameBoot.current()?.getMap() ?? null,
      phone: () => gameBoot.current()?.getPhone() ?? null,
      run(running) {
        gameBoot.current()?.setRunning(running)
        if (running) {
          document.documentElement.removeAttribute('data-vx-studio-active')
          canvas.style.removeProperty('visibility')
        } else {
          document.documentElement.setAttribute('data-vx-studio-active', '1')
          canvas.style.visibility = 'hidden'
        }
      },
    }),
  })
}
