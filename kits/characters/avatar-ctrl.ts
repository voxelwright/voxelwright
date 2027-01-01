// High-level animated character controller exposed as `engine.avatar` (#character-import).
//
// Zero-cost when unused: `characters.ts` is imported and its GPU pipelines are allocated ONLY when
// a character URL, the SF resident roster, or a `.chr`/`.glb` file drop activates it.
import type { CharacterClipOverride } from './character-anim.ts'
import type { CharacterModelInfo, CharacterRenderer, CharacterRendererStats } from './characters.ts'
import { mySkin, onSkin } from '../../engine/page/player-look.ts'
import { FALLBACK_RESIDENT_ROSTER, SF_PLAYER_SKIN, sfPackedRoster, sfResidentRosterComplete } from '../../engine/page/sf-resident-roster.ts'

import type { AvatarController, AvatarControllerDeps, CharacterCatalog, CharacterCatalogEntry, JustAddZExportEntry } from '../../engine/page/avatar-api.ts'
export type { AvatarController, AvatarControllerDeps, CharacterCatalog, CharacterCatalogEntry, JustAddZExportEntry }
/** Maximum time (ms) character loading waits on `afterNearPaint` before starting anyway so a stalled scene/maker recovery behind the loader never leaves player & NPCs unskinned (#3252). */
const AFTER_NEAR_PAINT_FALLBACK_MS = 10_000

/** Per-attempt timeout (ms), fast retry backoff delays (ms), and recovery cooldown (ms) for character/manifest retries (#3252). */
const MANIFEST_FETCH_TIMEOUT_MS = 15_000
const MANIFEST_RETRY_DELAYS_MS = [0, 1_000, 3_000] as const
const RETRY_COOLDOWN_MS = 30_000

function sleep(ms: number): Promise<void> {
  return new Promise<void>((done) => {
    const t = setTimeout(done, ms) as unknown as { unref?: () => void }
    t.unref?.()
  })
}

/** Raw `.glb` files larger than this threshold (bytes) are automatically optimized server-side in dev mode. */
const SERVER_OPTIMIZE_THRESHOLD_BYTES = 18 * 1024 * 1024

const NO_TAKES = {}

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

/** Who has the recorded man's breath (`world_effort`). Anyone else climbs without one until there is a recording for them. */
const MEN: ReadonlySet<string> = new Set([SF_PLAYER_SKIN, 'style-c'])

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
  // What the body it wears can climb by (#2498): more as the clips it is lent arrive.
  me.takes = () => renderer?.playerTakes() ?? NO_TAKES
  me.treads = () => renderer?.playerTreads() ?? NaN
  type DesiredPlayer =
    | { readonly kind: 'default'; readonly slug: string }
    | { readonly kind: 'explicit'; readonly nameOrUrl: string; readonly opts?: { force?: boolean } }

  let rendererPromise: Promise<CharacterRenderer> | null = null
  let savedPlayerAvatar: { nameOrUrl: string; opts?: { force?: boolean } } | null = null
  let desiredPlayer: DesiredPlayer | null = null
  let savedNpcDefault: string | null = null
  const savedNpcOverrides = new Map<number, string>()
  let savedRoster: { residents: readonly string[]; specialists: Parameters<CharacterRenderer['setResidentRoster']>[1] } | null = null
  let rebindGen = 0
  let retryGen = 0
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let retryInFlight = false
  let useDefault = true
  const isDetached = (): boolean => renderer !== null && folk.characters !== renderer
  const hasEquippedPlayer = (): boolean => Boolean(renderer?.stats().playerAvatar)
  const isEquippedAs = (nameOrUrl: string): boolean => hasEquippedPlayer() && savedPlayerAvatar?.nameOrUrl === nameOrUrl

  const stopPlayerRetry = (): void => {
    retryGen++
    if (retryTimer !== null) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
  }

  const equipOnRenderer = async (r: CharacterRenderer, nameOrUrl: string, opts?: { force?: boolean }): Promise<CharacterModelInfo> => {
    const info = await r.setPlayerAvatar(nameOrUrl, opts)
    if (!info) throw new Error(`could not equip character "${nameOrUrl}"`)
    savedPlayerAvatar = { nameOrUrl, opts }
    me.voice = MEN.has(slugFromName(nameOrUrl.split('/').at(-1)!)) ? 'man' : null
    resetTaa()
    return info
  }

  const runPlayerRetry = async (gen: number): Promise<void> => {
    if (gen !== retryGen || isDetached() || !desiredPlayer || hasEquippedPlayer() || retryInFlight) return
    retryInFlight = true
    const target = desiredPlayer
    let lastErr: unknown = null
    try {
      if (target.kind === 'default') {
        const slug = target.slug
        const backup = slug === SF_PLAYER_SKIN ? 'style-c' : SF_PLAYER_SKIN
        for (const body of [slug, backup]) {
          if (gen !== retryGen || isDetached() || hasEquippedPlayer()) return
          try {
            const r = await ensureRenderer()
            if (gen !== retryGen || isDetached() || hasEquippedPlayer()) return
            await r.load(body)
            if (gen !== retryGen || isDetached() || hasEquippedPlayer()) return
            await equipOnRenderer(r, body)
            if (gen === retryGen) stopPlayerRetry()
            return
          } catch (e: unknown) {
            lastErr = e
            if (gen !== retryGen || isDetached() || hasEquippedPlayer()) return
          }
        }
        console.warn(`player character "${slug}" failed to load; retrying in ${RETRY_COOLDOWN_MS / 1000}s:`, lastErr instanceof Error ? lastErr.message : String(lastErr))
      } else {
        try {
          const r = await ensureRenderer()
          if (gen !== retryGen || isDetached() || hasEquippedPlayer()) return
          await equipOnRenderer(r, target.nameOrUrl, target.opts)
          if (gen === retryGen) stopPlayerRetry()
          return
        } catch (e: unknown) {
          lastErr = e
          if (gen !== retryGen || isDetached() || hasEquippedPlayer()) return
          console.warn(`player character "${target.nameOrUrl}" failed to load; retrying in ${RETRY_COOLDOWN_MS / 1000}s:`, lastErr instanceof Error ? lastErr.message : String(lastErr))
        }
      }
    } finally {
      retryInFlight = false
      if (gen === retryGen && !isDetached() && desiredPlayer && !hasEquippedPlayer()) {
        schedulePlayerRetry()
      }
    }
  }

  const schedulePlayerRetry = (): void => {
    if (isDetached() || !desiredPlayer || hasEquippedPlayer()) return
    if (retryTimer !== null) clearTimeout(retryTimer)
    const gen = retryGen
    const timer = setTimeout(() => {
      if (retryTimer === timer) retryTimer = null
      void runPlayerRetry(gen)
    }, RETRY_COOLDOWN_MS)
    ;(timer as unknown as { unref?: () => void }).unref?.()
    retryTimer = timer
  }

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
        const origDestroy = r.destroy?.bind(r)
        if (origDestroy) {
          r.destroy = () => {
            if (renderer === r) {
              if (curFolk.characters === r) curFolk.characters = null
              stopPlayerRetry()
            }
            origDestroy()
          }
        }
        renderer = r
        curFolk.characters = r
        return r
      }).catch((error: unknown) => {
        if (gen === rebindGen) rendererPromise = null
        throw error
      })
    }
    return rendererPromise
  }

  /** Puts on the body the player picked (#2447), one at a time: someone stepping through the chooser gets the one they stop at, not a queue of every one they passed. */
  let changing = false
  const wearPicked = async () => {
    if (changing) return
    changing = true
    try {
      for (let slug = mySkin(); !isEquippedAs(slug); slug = mySkin()) {
        if (isDetached()) return
        try { await ctrl.use(slug) } catch (e: unknown) {
          if (slug !== mySkin()) continue
          console.warn(`player character "${slug}" failed to load:`, e instanceof Error ? e.message : String(e))
          hud.notice('That character did not load. Try again.', 4000)
          break
        }
      }
    } finally {
      changing = false
    }
  }

  const ctrl: AvatarController = {
    async use(nameOrUrl, opts) {
      const prevSaved = savedPlayerAvatar
      const prevDesired = desiredPlayer
      const hadEquipped = hasEquippedPlayer()
      desiredPlayer = { kind: 'explicit', nameOrUrl, opts }
      useDefault = false
      stopPlayerRetry()
      const myGen = retryGen
      try {
        const r = await ensureRenderer()
        if (myGen !== retryGen || isDetached()) throw new Error(`character equip "${nameOrUrl}" superseded`)
        const info = await r.setPlayerAvatar(nameOrUrl, opts)
        if (!info || myGen !== retryGen || isDetached()) throw new Error(`could not equip character "${nameOrUrl}"`)
        savedPlayerAvatar = { nameOrUrl, opts }
        me.voice = MEN.has(slugFromName(nameOrUrl.split('/').at(-1)!)) ? 'man' : null
        resetTaa()
        return info
      } catch (e) {
        // Keep the previously worn body when one is already equipped; otherwise keep retrying the desired body on cooldown (#3252).
        if (myGen === retryGen && !isDetached()) {
          if (hadEquipped && hasEquippedPlayer()) {
            savedPlayerAvatar = prevSaved
            desiredPlayer = prevDesired
          } else {
            savedPlayerAvatar = { nameOrUrl, opts }
            schedulePlayerRetry()
          }
        }
        throw e
      }
    },
    clear() {
      savedPlayerAvatar = null
      desiredPlayer = null
      useDefault = false
      stopPlayerRetry()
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
        useDefault = false
        desiredPlayer = null
        stopPlayerRetry()
        await r.setPlayerAvatar(info.id)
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
        useDefault = false
        savedPlayerAvatar = { nameOrUrl: freshUrl, opts: { force: true } }
        desiredPlayer = { kind: 'explicit', nameOrUrl: freshUrl, opts: { force: true } }
        stopPlayerRetry()
        await r.setPlayerAvatar(info.id)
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
        desiredPlayer = null
        stopPlayerRetry()
      }
      renderer?.unload(id)
      resetTaa()
    },
    async rebindGpu(next) {
      const gen = ++rebindGen
      stopPlayerRetry()
      const myRetryGen = retryGen
      const prevRenderer = renderer
      renderer = null
      rendererPromise = null
      try { prevRenderer?.destroy?.() } catch { /* old device already lost */ }
      device = next.device
      march = next.march
      folk = next.folk
      const wantsPlayer = savedPlayerAvatar ?? (desiredPlayer
        ? (desiredPlayer.kind === 'default' ? { nameOrUrl: desiredPlayer.slug } : { nameOrUrl: desiredPlayer.nameOrUrl, opts: desiredPlayer.opts })
        : null)
      if (!savedPlayerAvatar && !savedNpcDefault && savedNpcOverrides.size === 0 && !savedRoster) {
        if (desiredPlayer && myRetryGen === retryGen && !isDetached()) schedulePlayerRetry()
        return
      }
      const r = await ensureRenderer()
      if (gen !== rebindGen) return
      if (savedRoster) r.setResidentRoster(savedRoster.residents, savedRoster.specialists)
      if (savedNpcDefault) await r.setNpcDefaultAvatar(savedNpcDefault).catch(() => {})
      for (const [seed, nameOrUrl] of savedNpcOverrides) {
        try {
          const info = await r.load(nameOrUrl)
          r.setNpcAvatar(seed, info.id)
        } catch { /* ignore individual NPC reload failure */ }
      }
      if (wantsPlayer && myRetryGen === retryGen && !isDetached()) {
        const info = await r.setPlayerAvatar(wantsPlayer.nameOrUrl, wantsPlayer.opts).catch(() => null)
        if (gen !== rebindGen || myRetryGen !== retryGen || isDetached()) return
        if (info) {
          savedPlayerAvatar = wantsPlayer
          stopPlayerRetry()
        } else {
          desiredPlayer ??= { kind: 'explicit', nameOrUrl: wantsPlayer.nameOrUrl, opts: wantsPlayer.opts }
          schedulePlayerRetry()
        }
      }
      resetTaa()
    },
  }

  // Query string auto-equip: `?avatar=<slug>` and optional `?npcAvatar=<slug>` (local slugs only!)
  const initialAvatar = safeQuerySlug(query, 'avatar')
  const wantsDefaultPlayer = Boolean(!initialAvatar && deps.defaultPlayerAvatar)
  const initialNpcAvatar = safeQuerySlug(query, 'npcAvatar')
  const residentSkins = query.get('residentSkins')
  const wantsResidents = Boolean(deps.sfResidents && (residentSkins === '1' || (deps.defaultResidentSkins && residentSkins !== '0')))
  const readyToLoad: Promise<void> = (wantsDefaultPlayer || wantsResidents)
    ? new Promise<void>((resolve) => {
        let settled = false
        const finish = () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(finish, AFTER_NEAR_PAINT_FALLBACK_MS)
        ;(timer as unknown as { unref?: () => void }).unref?.()
        void deps.afterNearPaint.then(finish, finish)
      })
    : deps.afterNearPaint

  if (initialAvatar) {
    void ctrl.use(initialAvatar).catch((e: unknown) => {
      console.warn(`avatar "${initialAvatar}" failed to load:`, e instanceof Error ? e.message : String(e))
    })
  } else if (wantsDefaultPlayer) {
    const slug = deps.defaultPlayerAvatar!
    desiredPlayer = { kind: 'default', slug }
    const stopOnSkin = onSkin(() => {
      if (isDetached()) { stopOnSkin(); return }
      void wearPicked()
    })
    void readyToLoad.then(async () => {
      // A resumed ID can arrive before the first paint or during the default
      // skin download. Warm the model without equipping it over that choice.
      // A failed first fetch used to leave the voxel figure on even when the
      // crowd subsequently loaded the same pack as a clip donor (#3252).
      // Retry once, then try a shipped backup rig; if a short outage fails all
      // attempts, keep retrying on a bounded cooldown until loaded, cleared, or detached.
      const myGen = retryGen
      const backup = slug === SF_PLAYER_SKIN ? 'style-c' : SF_PLAYER_SKIN
      const bodies = [slug, slug, backup] as const
      let lastErr: unknown = null
      for (const [attempt, body] of bodies.entries()) {
        if (myGen !== retryGen || !useDefault || isDetached() || hasEquippedPlayer()) return
        if (attempt === 1) await sleep(1_000)
        if (myGen !== retryGen || !useDefault || isDetached() || hasEquippedPlayer()) return
        try {
          const r = await ensureRenderer()
          if (myGen !== retryGen || !useDefault || isDetached() || hasEquippedPlayer()) return
          await r.load(body)
          if (myGen !== retryGen || !useDefault || isDetached() || hasEquippedPlayer()) return
          await equipOnRenderer(r, body)
          if (myGen === retryGen) stopPlayerRetry()
          return
        } catch (e: unknown) {
          lastErr = e
          if (myGen !== retryGen || !useDefault || isDetached() || hasEquippedPlayer()) return
          if (body !== backup) {
            console.warn(`player character "${body}" load attempt ${attempt + 1} failed:`, e instanceof Error ? e.message : String(e))
          }
        }
      }
      if (myGen !== retryGen || !useDefault || isDetached() || hasEquippedPlayer()) return
      console.warn(`player character "${slug}" failed to load; retrying in ${RETRY_COOLDOWN_MS / 1000}s:`, lastErr instanceof Error ? lastErr.message : String(lastErr))
      schedulePlayerRetry()
    }).catch((e: unknown) => {
      console.warn(`player character "${slug}" failed to load:`, e instanceof Error ? e.message : String(e))
    })
  }
  if (initialNpcAvatar) {
    void ctrl.setNpcDefault(initialNpcAvatar).catch((e: unknown) => {
      console.warn(`npcAvatar "${initialNpcAvatar}" failed to load:`, e instanceof Error ? e.message : String(e))
    })
  }
  if (wantsResidents) {
    void readyToLoad.then(async () => {
      const tryFetchManifest = async (): Promise<boolean> => {
        const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(MANIFEST_FETCH_TIMEOUT_MS)
          : undefined
        const response = await fetch('/characters/manifest.json', signal ? { signal } : undefined)
        if (!response.ok) throw new Error(`character manifest fetch failed (${response.status})`)
        const { residents, specialists } = sfPackedRoster(await response.json())
        const enabledResidents = residentSkins === '1' || sfResidentRosterComplete(residents) ? residents : []
        if (enabledResidents.length > 0 || specialists.length > 0) {
          // If specialists are present but the resident list is incomplete, keep ordinary NPCs skinned via shipped fallback packs (#3252).
          const rosterResidents = enabledResidents.length > 0 ? enabledResidents : FALLBACK_RESIDENT_ROSTER
          if (isDetached()) return true
          savedRoster = { residents: rosterResidents, specialists }
          ;(await ensureRenderer()).setResidentRoster(rosterResidents, specialists)
          return true
        }
        return false
      }

      let lastErr: unknown = null
      for (const delayMs of MANIFEST_RETRY_DELAYS_MS) {
        if (delayMs > 0) await sleep(delayMs)
        if (isDetached()) return
        try {
          if (await tryFetchManifest()) return
          lastErr = new Error('character manifest returned no usable SF resident skins')
        } catch (e: unknown) {
          lastErr = e
        }
      }
      if (isDetached()) return
      console.warn('SF resident skins manifest failed; falling back to shipped rigged packs:', lastErr instanceof Error ? lastErr.message : String(lastErr))
      savedRoster = { residents: FALLBACK_RESIDENT_ROSTER, specialists: [] }
      ;(await ensureRenderer()).setResidentRoster(FALLBACK_RESIDENT_ROSTER, [])

      // Retry the full manifest on cooldown so the full resident roster loads once the network recovers (#3252).
      while (!isDetached()) {
        await sleep(RETRY_COOLDOWN_MS)
        if (isDetached()) return
        try {
          if (await tryFetchManifest()) return
        } catch {
          // Keep shipped fallback roster active until the next cooldown retry.
        }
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
