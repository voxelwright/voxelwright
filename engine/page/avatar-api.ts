import type { CharacterClipOverride, CharacterModelInfo, CharacterRenderer, CharacterRendererStats } from './character-renderer.ts'
import type { Hud } from './hud.ts'
import type { Marcher } from './march.ts'
import type { People, Person } from './people.ts'
import type { Me } from './person.ts'

export interface CharacterCatalogEntry {
  readonly name: string
  readonly file: string
  readonly url: string
  readonly source?: string
  readonly triangles?: number
  readonly vertices?: number
  readonly joints?: number
  readonly clips?: readonly string[]
  readonly bytes: number
  readonly scope?: 'local' | 'shipped'
  readonly updatedAt?: string
}

export interface JustAddZExportEntry {
  readonly name: string
  readonly slug: string
  readonly path: string
  readonly bytes: number
  readonly mtimeMs: number
}

export interface CharacterCatalog {
  readonly characters: readonly CharacterCatalogEntry[]
  readonly justAddZExports: readonly JustAddZExportEntry[]
  readonly exportsDir?: string
}

/** Structured readiness snapshot returned by `AvatarController.ensureInitialReady` (#3286). */
export interface InitialPreloadStatus {
  readonly ready: boolean
  readonly playerReady: boolean
  readonly backupReady: boolean
  readonly nearbyReady: boolean
  readonly usedBackupForPlayer: boolean
  readonly rosterFallback: boolean
  readonly timedOut: boolean
  readonly playerAvatar: string | null
  readonly backupAvatar: string | null
  readonly preloadedNearby: readonly string[]
  readonly failedSkins: readonly string[]
}

/** Optional nearby-pedestrian sampling and budget controls for `AvatarController.ensureInitialReady` (#3286). */
export interface InitialCharacterPreloadOptions {
  /** Collects live pedestrians around the initial spawn view once street life is ready. */
  readonly collectNearbyPeople?: () => {
    readonly people: readonly Person[]
    readonly eye: readonly [number, number, number]
    readonly forward?: readonly [number, number, number]
  }
  /** Base stall budget (ms) for initial preload when downloads are stalled or complete. */
  readonly timeoutMs?: number
  /** Bounded slow-link ceiling (ms) when primary player or backup downloads are actively receiving bytes (#3286). */
  readonly slowLinkMaxMs?: number
  /** Maximum distinct nearby pedestrian skins to preload before control handoff (defaults to 4 phone / 8 desktop). */
  readonly maxNearbySkins?: number
}

/** Optional timeout overrides for initial character preloading and retries (mainly for deterministic tests, #3286). */
export interface AvatarPreloadTimeouts {
  /** Stall wait (ms) for the primary player skin with zero progress before falling back to animated backup (#3286). */
  readonly playerGateWaitMs?: number
  /** Inactivity/stall timeout (ms) for `.chr` pack fetches, reset on headers and every non-empty chunk (defaults to `CHAR_FETCH_STALL_TIMEOUT_MS = 15_000`, #3286). */
  readonly charFetchMs?: number
  /** Outer safety cap (ms) across a single `.chr` fetch+read (defaults to `CHAR_FETCH_MAX_TOTAL_MS = 180_000`, #3286). */
  readonly charFetchMaxTotalMs?: number
  /** Bounded slow-link ceiling (ms) for initial gate wait while player/backup bytes are actively arriving (defaults to `INITIAL_PRELOAD_SLOW_LINK_MAX_MS = 120_000`, #3286). */
  readonly slowLinkMaxMs?: number
  readonly manifestMs?: number
  readonly totalMs?: number
  readonly retryCooldownMs?: number
  readonly retryDelayMs?: number
}

export interface AvatarController {
  /** Loads and equips an animated character (by manifest slug or URL) on the local player. */
  use(nameOrUrl: string, opts?: { force?: boolean }): Promise<CharacterModelInfo>
  /** Clears the local player's equipped avatar. */
  clear(): void
  /** Loads a local `.chr` or `.glb` File (auto-optimizes oversized `.glb` via dev server when available) and equips it. */
  loadFile(file: File, opts?: { equip?: boolean; tris?: number; heightM?: number }): Promise<CharacterModelInfo>
  /** Applies an animated character to all NPCs (`null` clears the default). */
  setNpcDefault(nameOrUrl: string | null): Promise<CharacterModelInfo | null>
  /** Assigns a loaded character model to one NPC by `seed` (`null` clears). */
  setNpc(seed: number, nameOrUrl: string | null): Promise<void>
  /** Previews/forces a clip (`'Idle'`, `'Walk'`, `'Run'`, `'Sprint'`, `'Jump'`, `'Wave'`, `'Driving'`) or `null` for auto locomotion. */
  play(clip: string | null, opts?: { speed?: number; paused?: boolean; time?: number }): void
  /** Holds one NPC (by seed) in a clip (`null` returns it to its own locomotion). */
  playNpc(seed: number, clip: string | null, opts?: { speed?: number; paused?: boolean; time?: number }): void
  /** Lists ready characters and available Just Add Z exports from the local server or static manifest. */
  list(): Promise<CharacterCatalog>
  /** Imports a `.glb` from Just Add Z exports (pass filename or omit for newest) via the local server and equips it. */
  importFromStudio(opts?: { file?: string; name?: string; tris?: number; heightM?: number; tex?: number; face?: number; equip?: boolean }): Promise<CharacterModelInfo>
  /** Live renderer diagnostics and active player clip state. */
  status(): CharacterRendererStats
  /** Unloads one or all cached GPU character models. */
  unload(id?: string): void
  /** Recreates the GPU character renderer on the replacement device and replays active player/resident avatars (#1495). */
  rebindGpu(next: { readonly device: GPUDevice; readonly march: Marcher; readonly folk: People }): Promise<void>
  /**
   * Awaits initial character preloading (player avatar, pinned animated backup, and nearby spawn pedestrian skins)
   * before initial loading dismisses (#3286). Bounded so a stalled fetch never hangs the loader indefinitely.
   */
  ensureInitialReady?(opts?: InitialCharacterPreloadOptions): Promise<InitialPreloadStatus>
}

export interface AvatarControllerDeps {
  readonly device: GPUDevice
  readonly march: Marcher
  readonly folk: People
  readonly me: Me
  readonly hud: Hud
  readonly canvas: HTMLCanvasElement
  readonly query: URLSearchParams
  readonly sfResidents?: boolean
  readonly defaultResidentSkins?: boolean
  /**
   * Retained for call-site compatibility only; initial character preloading starts immediately in parallel
   * during loading rather than gating on city near-paint (#3286).
   */
  readonly afterNearPaint?: Promise<void>
  /** The character the player wears unless the address says otherwise (#1059): preloaded immediately during initial loading (#3286). */
  readonly defaultPlayerAvatar?: string
  /** Whether the active device is a phone (selects phone preload caps and timeouts; defaults to `DEVICE === 'phone'`). */
  readonly phone?: boolean
  /** Optional timeout overrides for initial preload and retries (#3286). */
  readonly preloadTimeouts?: AvatarPreloadTimeouts
  /** Reads the active Track C character PBR LOD tier (`'low' | 'med' | 'high'`, #1600) so lazy boot & post-device-loss creation inherit it immediately. */
  readonly getCharPbrLod?: () => 'low' | 'med' | 'high'
  readonly resetTaa: () => void
}

/**
 * Resolves default player & resident avatar loading options for static realms (`local !== null`)
 * and generated/self-hosted towns (`/city`, `local === null`, including when `WORLD.release === null`) (#3252).
 */
export function defaultAvatarConfig(opts: {
  readonly stageWorkbench: boolean
  readonly local: { readonly street?: unknown; readonly residentSkins?: boolean; readonly playerAvatar?: string } | null
  readonly query: URLSearchParams
  readonly playerSkin: string
}): {
  readonly sfResidents: boolean
  readonly defaultResidentSkins: boolean
  readonly defaultPlayerAvatar: string | undefined
} {
  if (opts.stageWorkbench) {
    return { sfResidents: false, defaultResidentSkins: false, defaultPlayerAvatar: undefined }
  }
  if (opts.local) {
    return {
      sfResidents: Boolean(opts.local.street || opts.local.residentSkins),
      defaultResidentSkins: opts.local.residentSkins === true,
      defaultPlayerAvatar: opts.local.playerAvatar ? opts.playerSkin : undefined,
    }
  }
  const peopleOff = opts.query.get('people') === '0'
  return {
    sfResidents: !peopleOff || opts.query.get('residentSkins') === '1',
    defaultResidentSkins: !peopleOff,
    defaultPlayerAvatar: opts.playerSkin,
  }
}
