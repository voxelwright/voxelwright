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

export async function installGameShell({ game: activeGame, keys, query, canvas, boot }: ShellStart): Promise<void> {
  const coldStudio = !activeGame
  let activeGameBoot: Promise<GameRuntime> | null = null
  let store: Storage | null = null
  try { store = localStorage } catch { store = null }
  const [shellMod, studioMod, { setSettingsNavigator }] = await Promise.all([
    import('./app-shell.ts'),
    import('./studio-modes.ts'),
    import('./settings-console.ts'),
  ])
  if (!shellMod.appShellAsked(location.search, store)) return

  const visuals = studioMod.createTransitionVisuals({ doc: document, win: window })
  const ensureGame = async (progress: (f: number) => void): Promise<GameRuntime> => {
    if (activeGame) {
      progress(1)
      return activeGame
    }
    progress(0.25)
    activeGameBoot ??= boot()
    activeGame = await activeGameBoot
    progress(1)
    return activeGame
  }
  const loader = shellMod.createPackLoader({
    loadWorldCore: async ({ signal, progress }) => {
      const runtime = await ensureGame(progress)
      if (signal.aborted) {
        runtime.setRunning(false)
        runtime.releaseWorldChunks()
        runtime.releaseWorldCore()
      }
    },
    loadWorldChunks: async ({ signal, progress }) => {
      progress(0.35)
      if (signal.aborted) return
      activeGame?.resumeWorldChunks()
      progress(1)
    },
    releaseWorldCore: () => activeGame?.releaseWorldCore() ?? true,
    releaseWorldChunks: () => activeGame?.releaseWorldChunks() ?? true,
  })
  const modes = studioMod.createStudioModes({
    doc: document,
    win: window,
    keys,
    visuals,
    getDevice: () => activeGame?.device ?? null,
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
      map: () => activeGame?.getMap() ?? null,
      phone: () => activeGame?.getPhone() ?? null,
      run(running) {
        activeGame?.setRunning(running)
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
