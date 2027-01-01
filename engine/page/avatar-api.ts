import type { CharacterClipOverride, CharacterModelInfo, CharacterRenderer, CharacterRendererStats } from './character-renderer.ts'
import type { Hud } from './hud.ts'
import type { Marcher } from './march.ts'
import type { People } from './people.ts'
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
  readonly afterNearPaint: Promise<void>
  /** The character the player wears unless the address says otherwise (#1059): equipped once the near world has painted (or after a bounded fallback wait). */
  readonly defaultPlayerAvatar?: string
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
