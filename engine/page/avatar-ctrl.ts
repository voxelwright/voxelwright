// High-level animated character controller exposed as `engine.avatar` (#character-import).
//
// Zero-cost when unused: `characters.ts` is imported and its GPU pipelines are allocated ONLY when
// a character URL, the SF resident roster, or a `.chr`/`.glb` file drop activates it.
import type { CharacterClipOverride } from './character-anim.ts'
import type { CharacterModelInfo, CharacterRenderer, CharacterRendererStats } from './characters.ts'
import type { Hud } from './hud.ts'
import type { Marcher } from './march.ts'
import type { People } from './people.ts'
import type { Me } from './person.ts'
import { sfPackedRoster, sfResidentRosterComplete } from './sf-resident-roster.ts'

/** How long (ms) the player's voxel figure stays hidden while their default character loads, before it is shown anyway. */
const HIDE_OWN_WHILE_LOADING_MS = 12_000

/** Raw `.glb` files larger than this threshold (bytes) are automatically optimized server-side in dev mode. */
const SERVER_OPTIMIZE_THRESHOLD_BYTES = 18 * 1024 * 1024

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
  /** Reverts the local player back to the procedural voxel figure. */
  clear(): void
  /** Loads a local `.chr` or `.glb` File (auto-optimizes oversized `.glb` via dev server when available) and equips it. */
  loadFile(file: File, opts?: { equip?: boolean; tris?: number; heightM?: number }): Promise<CharacterModelInfo>
  /** Applies an animated character to all NPCs (`null` reverts NPCs to voxel figures). */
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
  /** The character the player wears unless the address says otherwise (#1059): equipped once the near world has painted. `?avatar=0` keeps the voxel figure. */
  readonly defaultPlayerAvatar?: string
  /** Reads the active Track C character PBR LOD tier (`'low' | 'med' | 'high'`, #1600) so lazy boot & post-device-loss creation inherit it immediately. */
  readonly getCharPbrLod?: () => 'low' | 'med' | 'high'
  readonly resetTaa: () => void
}

const EMPTY_STATS: CharacterRendererStats = {
  loadedModels: [],
  playerAvatar: null,
  npcDefaultAvatar: null,
  npcAssignments: 0,
  drawnInstances: 0,
  drawnTriangles: 0,
  shadowCasters: 0,
  giProbed: 0,
  activePlayerClip: null,
  activePlayerUpperClip: null,
  activePlayerTime: 0,
  override: null,
  lastError: null,
  drawRadius: 0,
  farthestDrawn: -1,
  nearestLeftOut: -1,
  declined: {},
}

function slugFromName(name: string): string {
  return name.replace(/\.(chr|glb)$/i, '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'character'
}

function safeQuerySlug(query: URLSearchParams, paramName: string): string | null {
  const raw = query.get(paramName)?.trim() ?? ''
  if (!raw || raw === '0' || raw === 'false') return null
  const clean = raw.replace(/\.(chr|glb)$/i, '')
  if (!/^[a-z0-9._-]{1,80}$/i.test(clean) || clean.includes('..') || raw.includes('/') || raw.includes('\\') || raw.includes(':')) {
    console.warn(`${paramName}="${raw}" ignored: query parameters only allow local character slugs (use engine.avatar.use(url) for external URLs)`)
    return null
  }
  return raw
}

export function createAvatarController(deps: AvatarControllerDeps): AvatarController {
  const { me, hud, canvas, query, resetTaa } = deps
  let { device, march, folk } = deps
  let renderer: CharacterRenderer | null = null
  let rendererPromise: Promise<CharacterRenderer> | null = null
  let savedPlayerAvatar: { nameOrUrl: string; opts?: { force?: boolean } } | null = null
  let savedNpcDefault: string | null = null
  const savedNpcOverrides = new Map<number, string>()
  let savedRoster: { residents: readonly string[]; specialists: Parameters<CharacterRenderer['setResidentRoster']>[1] } | null = null
  let rebindGen = 0

  const ensureRenderer = async (): Promise<CharacterRenderer> => {
    if (renderer) return renderer
    if (!rendererPromise) {
      const gen = rebindGen
      const curDev = device
      const curMarch = march
      const curFolk = folk
      rendererPromise = import('./characters.ts').then((m) => {
        const r = m.createCharacterRenderer(curDev, curMarch)
        if (gen !== rebindGen) {
          r.destroy?.()
          throw new Error('avatar renderer superseded by GPU recovery')
        }
        const initialLod = deps.getCharPbrLod?.()
        if (initialLod) r.setPbrLod(initialLod)
        renderer = r
        curFolk.characters = r
        return r
      })
    }
    return rendererPromise
  }

  const syncVaultAbility = (info: CharacterModelInfo | null) => {
    me.hasVaultAnim = Boolean(info && info.clipAliases.vaultLow !== undefined)
  }

  const ctrl: AvatarController = {
    async use(nameOrUrl, opts) {
      savedPlayerAvatar = { nameOrUrl, opts }
      const r = await ensureRenderer()
      const info = await r.setPlayerAvatar(nameOrUrl, opts)
      syncVaultAbility(info)
      resetTaa()
      if (!info) throw new Error(`could not equip character "${nameOrUrl}"`)
      return info
    },
    clear() {
      savedPlayerAvatar = null
      syncVaultAbility(null)
      if (!renderer) return
      void renderer.setPlayerAvatar(null)
      renderer.setClipOverride(null)
      resetTaa()
    },
    async loadFile(file, opts = {}) {
      const equip = opts.equip !== false
      const lower = file.name.toLowerCase()
      if (!lower.endsWith('.chr') && !lower.endsWith('.glb')) {
        throw new Error(`unsupported character file "${file.name}" (expected .chr or .glb)`)
      }
      const slug = slugFromName(file.name)
      // If someone drops a huge raw Tripo/Just-Add-Z GLB (> 18 MB) in local dev, optimize it via server-side meshoptimizer.
      if (lower.endsWith('.glb') && file.size > SERVER_OPTIMIZE_THRESHOLD_BYTES) {
        let serverFailedReason = ''
        try {
          hud.notice(`Optimizing ${file.name} (${(file.size / 1048576).toFixed(0)} MB)...`, 8000)
          const qs = new URLSearchParams({
            name: slug,
            tris: String(opts.tris ?? 16000),
            heightM: String(opts.heightM ?? 1.76),
          })
          const res = await fetch(`/workbench/characters/import?${qs}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: file,
          })
          if (res.ok) {
            const body = await res.json() as { ok?: boolean; character?: { url: string; name: string } }
            if (body.ok && body.character?.url) {
              const freshUrl = `${body.character.url}?v=${Date.now()}`
              const info = equip
                ? await ctrl.use(freshUrl, { force: true })
                : await (await ensureRenderer()).load(freshUrl, { force: true })
              hud.notice(`Equipped ${info.name} (${info.triangles.toLocaleString()} tris, ${info.clips.length} clips)`, 3500)
              return info
            }
          } else {
            serverFailedReason = `HTTP ${res.status}`
          }
        } catch (err) {
          serverFailedReason = err instanceof Error ? err.message : 'server unavailable'
        }
        hud.notice(`Optimizer unavailable (${serverFailedReason || 'static build'}) — loading raw ${file.name} directly...`, 4500)
      }
      const buf = await file.arrayBuffer()
      const r = await ensureRenderer()
      const info = await r.loadBuffer(slug, buf, file.name)
      if (equip) {
        await r.setPlayerAvatar(info.id)
        syncVaultAbility(info)
      }
      resetTaa()
      hud.notice(`Equipped ${info.name} (${info.triangles.toLocaleString()} tris, ${info.clips.length} clips)`, 3500)
      return info
    },
    async setNpcDefault(nameOrUrl) {
      savedNpcDefault = nameOrUrl
      if (!nameOrUrl) {
        if (renderer) void renderer.setNpcDefaultAvatar(null)
        resetTaa()
        return null
      }
      const r = await ensureRenderer()
      const info = await r.setNpcDefaultAvatar(nameOrUrl)
      resetTaa()
      return info
    },
    async setNpc(seed, nameOrUrl) {
      if (!nameOrUrl) {
        savedNpcOverrides.delete(seed)
        renderer?.setNpcAvatar(seed, null)
        resetTaa()
        return
      }
      savedNpcOverrides.set(seed, nameOrUrl)
      const r = await ensureRenderer()
      const info = await r.load(nameOrUrl)
      r.setNpcAvatar(seed, info.id)
      resetTaa()
    },
    playNpc(seed, clip, opts) {
      renderer?.setNpcClip(seed, clip ? { clip, speed: opts?.speed, paused: opts?.paused, time: opts?.time } : null)
    },
    play(clip, opts) {
      if (!renderer) return
      const next: CharacterClipOverride | null = clip
        ? { clip, speed: opts?.speed, paused: opts?.paused, time: opts?.time }
        : null
      renderer.setClipOverride(next)
    },
    async list() {
      // Try rich dev catalog first (includes Just Add Z exports), fall back to static manifest.
      try {
        const res = await fetch('/workbench/characters')
        if (res.ok) {
          const data = await res.json() as { characters?: CharacterCatalogEntry[]; justAddZExports?: JustAddZExportEntry[]; exportsDir?: string }
          return {
            characters: data.characters ?? [],
            justAddZExports: data.justAddZExports ?? [],
            exportsDir: data.exportsDir,
          }
        }
      } catch { /* static fallback below */ }
      try {
        const res = await fetch('/characters/manifest.json')
        if (res.ok) {
          const data = await res.json() as { characters?: CharacterCatalogEntry[] }
          return { characters: data.characters ?? [], justAddZExports: [] }
        }
      } catch { /* no manifest yet */ }
      return { characters: [], justAddZExports: [] }
    },
    async importFromStudio(opts = {}) {
      hud.notice(`Importing ${opts.file ?? 'latest Just Add Z model'}...`, 10000)
      const res = await fetch('/workbench/characters/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          latest: !opts.file,
          file: opts.file,
          name: opts.name,
          tris: opts.tris ?? 16000,
          heightM: opts.heightM ?? 1.76,
          tex: opts.tex ?? 1024,
          face: opts.face ?? 0,
        }),
      })
      const data = await res.json() as { ok?: boolean; error?: string; character?: { url: string; name: string } }
      if (!res.ok || !data.ok || !data.character?.url) {
        throw new Error(data.error ?? `import failed (${res.status})`)
      }
      // Force cache bypass so re-importing the same slug replaces the GPU model in place immediately
      const freshUrl = `${data.character.url}?v=${Date.now()}`
      const r = await ensureRenderer()
      const info = await r.load(freshUrl, { force: true })
      if (opts.equip !== false) {
        await r.setPlayerAvatar(info.id)
        syncVaultAbility(info)
      }
      resetTaa()
      hud.notice(`Imported & equipped ${info.name} (${info.triangles.toLocaleString()} tris, ${info.clips.length} clips)`, 4000)
      return info
    },
    status() {
      return renderer ? renderer.stats() : EMPTY_STATS
    },
    unload(id) {
      if (!id || renderer?.stats().playerAvatar === id) {
        savedPlayerAvatar = null
        syncVaultAbility(null)
      }
      renderer?.unload(id)
      resetTaa()
    },
    async rebindGpu(next) {
      rebindGen++
      try { renderer?.destroy?.() } catch { /* old device already lost */ }
      renderer = null
      rendererPromise = null
      device = next.device
      march = next.march
      folk = next.folk
      if (!savedPlayerAvatar && !savedNpcDefault && savedNpcOverrides.size === 0 && !savedRoster) return
      const r = await ensureRenderer()
      if (savedRoster) r.setResidentRoster(savedRoster.residents, savedRoster.specialists)
      if (savedNpcDefault) await r.setNpcDefaultAvatar(savedNpcDefault).catch(() => {})
      for (const [seed, nameOrUrl] of savedNpcOverrides) {
        try {
          const info = await r.load(nameOrUrl)
          r.setNpcAvatar(seed, info.id)
        } catch { /* ignore individual NPC reload failure */ }
      }
      if (savedPlayerAvatar) {
        const info = await r.setPlayerAvatar(savedPlayerAvatar.nameOrUrl, savedPlayerAvatar.opts).catch(() => null)
        syncVaultAbility(info)
      }
      resetTaa()
    },
  }

  // Query string auto-equip: `?avatar=<slug>` and optional `?npcAvatar=<slug>` (local slugs only!)
  const initialAvatar = safeQuerySlug(query, 'avatar')
  const avatarOff = ['0', 'false'].includes(query.get('avatar')?.trim() ?? '')
  if (initialAvatar) {
    void ctrl.use(initialAvatar).catch((e: unknown) => {
      console.warn(`avatar "${initialAvatar}" failed to load:`, e instanceof Error ? e.message : String(e))
    })
  } else if (deps.defaultPlayerAvatar && !avatarOff) {
    // The player's own character (#1059): their voxel figure is hidden while it loads, so it never shows and swaps.
    const slug = deps.defaultPlayerAvatar
    folk.hideOwn = true
    const shown = setTimeout(() => { folk.hideOwn = false }, HIDE_OWN_WHILE_LOADING_MS)
    void deps.afterNearPaint.then(() => ctrl.use(slug)).catch((e: unknown) => {
      console.warn(`player character "${slug}" failed to load:`, e instanceof Error ? e.message : String(e))
    }).finally(() => { clearTimeout(shown); folk.hideOwn = false })
  }
  const initialNpcAvatar = safeQuerySlug(query, 'npcAvatar')
  if (initialNpcAvatar) {
    void ctrl.setNpcDefault(initialNpcAvatar).catch((e: unknown) => {
      console.warn(`npcAvatar "${initialNpcAvatar}" failed to load:`, e instanceof Error ? e.message : String(e))
    })
  }
  const residentSkins = query.get('residentSkins')
  if (deps.sfResidents && (residentSkins === '1' || (deps.defaultResidentSkins && residentSkins !== '0'))) {
    void deps.afterNearPaint.then(async () => {
      const response = await fetch('/characters/manifest.json')
      if (!response.ok) throw new Error(`character manifest fetch failed (${response.status})`)
      const { residents, specialists } = sfPackedRoster(await response.json())
      const enabledResidents = residentSkins === '1' || sfResidentRosterComplete(residents) ? residents : []
      if (enabledResidents.length > 0 || specialists.length > 0) {
        savedRoster = { residents: enabledResidents, specialists }
        ;(await ensureRenderer()).setResidentRoster(enabledResidents, specialists)
      }
    }).catch((e: unknown) => {
      console.warn('SF resident skins:', e instanceof Error ? e.message : String(e))
    })
  }

  // Frictionless drag-and-drop of `.chr` or `.glb` right onto the game window
  const hasCharFile = (dt: DataTransfer | null): boolean => {
    if (!dt) return false
    if (dt.files?.length) {
      for (const f of Array.from(dt.files)) {
        if (/\.(chr|glb)$/i.test(f.name)) return true
      }
    }
    return Array.from(dt.types ?? []).includes('Files')
  }
  canvas.addEventListener('dragover', (e) => {
    if (hasCharFile(e.dataTransfer)) e.preventDefault()
  })
  canvas.addEventListener('drop', (e) => {
    const files = e.dataTransfer?.files
    if (!files?.length) return
    const charFile = Array.from(files).find((f) => /\.(chr|glb)$/i.test(f.name))
    if (!charFile) return
    e.preventDefault()
    void ctrl.loadFile(charFile, { equip: true }).then(() => {
      // If currently flying as a disembodied camera, drop onto feet in third-person so the model is visible at once.
      if (!me.on) { me.view = 'behind'; me.walk(true) }
    }).catch((err: unknown) => {
      hud.notice(`Character load failed: ${err instanceof Error ? err.message : String(err)}`, 4500)
    })
  })

  return ctrl
}
