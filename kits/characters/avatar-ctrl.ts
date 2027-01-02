// High-level animated character controller exposed as `engine.avatar` (#character-import, #3252, #3286).
//
// Zero-cost when unused: `characters.ts` is imported and its GPU pipelines are allocated ONLY when
// a character URL, the SF resident roster, or a `.chr`/`.glb` file drop activates it.
//
// During initial loading (#3286), character startup runs immediately in parallel (decoupled from city
// `afterNearPaint`) so the player's animated character, a pinned animated backup (`style-c`), and
// nearby spawn pedestrians are preloaded before control handoff, with bounded timeouts and background
// retries so a stalled fetch never hangs the loader or drops into invisible/voxel play.
import type { CharacterClipOverride } from './character-anim.ts'
import type { CharacterModelInfo, CharacterRenderer, CharacterRendererStats } from './characters.ts'
import { DEVICE } from '../../engine/page/bay.ts'
import { mySkin, onSkin } from '../../engine/page/player-look.ts'
import {
  CHAR_FETCH_MAX_TOTAL_MS,
  CHAR_FETCH_STALL_TIMEOUT_MS,
  PHONE_MAX_CHAR_MODELS,
} from '../../engine/page/character-renderer.ts'
import type { Person } from '../../engine/page/people.ts'
import {
  backupAvatarFor,
  FALLBACK_RESIDENT_ROSTER,
  SF_BACKUP_PLAYER_SKIN,
  SF_PLAYER_SKIN,
  SF_SPECIALIST_SKINS,
  sfPackedRoster,
  sfResidentRosterComplete,
} from '../../engine/page/sf-resident-roster.ts'
import {
  INITIAL_MANIFEST_TIMEOUT_MS,
  INITIAL_NEARBY_PED_SKINS_DESKTOP,
  INITIAL_NEARBY_PED_SKINS_PHONE,
  INITIAL_NEARBY_RESERVE_MS_DESKTOP,
  INITIAL_NEARBY_RESERVE_MS_PHONE,
  INITIAL_PLAYER_GATE_WAIT_MS_DESKTOP,
  INITIAL_PLAYER_GATE_WAIT_MS_PHONE,
  INITIAL_PRELOAD_SLOW_LINK_MAX_MS,
  INITIAL_PRELOAD_TIMEOUT_MS_DESKTOP,
  INITIAL_PRELOAD_TIMEOUT_MS_PHONE,
  INITIAL_SEED_PED_SKINS_DESKTOP,
  INITIAL_SEED_PED_SKINS_PHONE,
  requiredDonorClipsForPeople,
  selectNearbyPedestrianSkins,
  selectNearbyPedestrians,
} from './initial-preload.ts'

import type {
  AvatarController,
  AvatarControllerDeps,
  CharacterCatalog,
  CharacterCatalogEntry,
  InitialCharacterPreloadOptions,
  InitialPreloadStatus,
  JustAddZExportEntry,
} from '../../engine/page/avatar-api.ts'
export type {
  AvatarController,
  AvatarControllerDeps,
  CharacterCatalog,
  CharacterCatalogEntry,
  InitialCharacterPreloadOptions,
  InitialPreloadStatus,
  JustAddZExportEntry,
}

/** Fast retry backoff delays (ms) and recovery cooldown (ms) for character/manifest retries (#3252, #3286). */
const MANIFEST_RETRY_DELAYS_MS = [0, 1_000, 3_000] as const
const RETRY_COOLDOWN_MS = 30_000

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

function sleep(ms: number): Promise<void> {
  return new Promise<void>((done) => {
    const t = setTimeout(done, ms) as unknown as { unref?: () => void }
    t.unref?.()
  })
}

function isAbortOrTimeout(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const name = 'name' in err ? String((err as { name?: unknown }).name) : ''
  return name === 'AbortError' || name === 'TimeoutError'
}

function slugFromName(name: string): string {
  return name.replace(/\.(chr|glb)$/i, '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'character'
}

/** Who has the recorded man's breath (`world_effort`). Anyone else climbs without one until there is a recording for them. */
const MEN: ReadonlySet<string> = new Set([SF_PLAYER_SKIN, SF_BACKUP_PLAYER_SKIN])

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
  const isPhone = deps.phone ?? (DEVICE === 'phone')
  // Progress-aware fetch timeouts: inactivity stall timeout (`charFetchMs`, reset on response headers and every
  // non-empty chunk) plus generous outer safety cap (`charFetchMaxTotalMs = 180 s`) so healthy 1.6–4 Mbps links
  // finish cleanly without mid-download aborts while true stalls abort promptly (#3286).
  const charFetchMs = deps.preloadTimeouts?.charFetchMs ?? CHAR_FETCH_STALL_TIMEOUT_MS
  const charFetchMaxTotalMs = deps.preloadTimeouts?.charFetchMaxTotalMs ?? Math.max(CHAR_FETCH_MAX_TOTAL_MS, charFetchMs)
  const playerGateWaitMs = deps.preloadTimeouts?.playerGateWaitMs
    ?? Math.min(isPhone ? INITIAL_PLAYER_GATE_WAIT_MS_PHONE : INITIAL_PLAYER_GATE_WAIT_MS_DESKTOP, charFetchMs)
  const manifestTimeoutMs = deps.preloadTimeouts?.manifestMs ?? INITIAL_MANIFEST_TIMEOUT_MS
  const totalPreloadMs = deps.preloadTimeouts?.totalMs
    ?? (isPhone ? INITIAL_PRELOAD_TIMEOUT_MS_PHONE : INITIAL_PRELOAD_TIMEOUT_MS_DESKTOP)
  const slowLinkMaxMs = deps.preloadTimeouts?.slowLinkMaxMs ?? INITIAL_PRELOAD_SLOW_LINK_MAX_MS
  const retryCooldownMs = deps.preloadTimeouts?.retryCooldownMs ?? RETRY_COOLDOWN_MS
  const retryDelayMs = deps.preloadTimeouts?.retryDelayMs ?? 1_000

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
  let pinnedBackupSlug: string | null = null
  let usedBackupForPlayer = false
  let rosterFallback = false
  let savedNpcDefault: string | null = null
  const savedNpcOverrides = new Map<number, string>()
  let savedRoster: { residents: readonly string[]; specialists: Parameters<CharacterRenderer['setResidentRoster']>[1] } | null = null
  const initialFailedSkins = new Set<string>()
  let rebindGen = 0
  let retryGen = 0
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let retryInFlight = -1
  let useDefault = true
  let stopped = false

  const isDetached = (): boolean => stopped || (renderer !== null && folk.characters !== renderer)
  const isCurrentRenderer = (r: CharacterRenderer): boolean => renderer === r
  const hasEquippedPlayer = (): boolean => Boolean(renderer?.stats().playerAvatar)
  const isEquippedAs = (nameOrUrl: string): boolean => hasEquippedPlayer() && savedPlayerAvatar?.nameOrUrl === nameOrUrl
  const desiredPlayerName = (): string | null =>
    !desiredPlayer ? null : desiredPlayer.kind === 'default' ? desiredPlayer.slug : desiredPlayer.nameOrUrl
  const isDesiredEquipped = (): boolean => {
    const want = desiredPlayerName()
    return Boolean(want && hasEquippedPlayer() && savedPlayerAvatar?.nameOrUrl === want)
  }

  const stopPlayerRetry = (): void => {
    retryGen++
    if (retryTimer !== null) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
  }

  const cachedEquipTarget = (nameOrUrl: string, loadedId: string): string =>
    /^[a-z0-9._-]{1,80}$/i.test(loadedId) && !loadedId.includes('..')
      ? loadedId
      : nameOrUrl.split('?')[0]

  const equipOnRenderer = async (
    r: CharacterRenderer,
    nameOrUrl: string,
    opts?: { force?: boolean },
    expectedGen?: number,
    loadedId?: string,
  ): Promise<CharacterModelInfo> => {
    const target = loadedId ? cachedEquipTarget(nameOrUrl, loadedId) : nameOrUrl
    const info = await r.setPlayerAvatar(target, loadedId ? undefined : opts)
    if (!info) throw new Error(`could not equip character "${nameOrUrl}"`)
    if (!isCurrentRenderer(r) || isDetached() || (expectedGen !== undefined && expectedGen !== retryGen)) {
      throw new Error(`character equip "${nameOrUrl}" superseded`)
    }
    savedPlayerAvatar = { nameOrUrl, opts }
    me.voice = MEN.has(slugFromName(nameOrUrl.split('/').at(-1)!)) ? 'man' : null
    resetTaa()
    return info
  }

  /**
   * Attaches a fallback animated body onto `r` ONLY when `r` currently has no equipped player and a desired
   * body is still pending (never overwrites a body that already equipped, never resurrects a `clear()`ed player,
   * and preserves `desiredPlayer` so cooldown recovery continues cleanly, #3252/#3286).
   */
  const equipFallbackIfUnequipped = async (
    r: CharacterRenderer,
    nameOrUrl: string,
    opts: { force?: boolean } | undefined,
    loadedId: string,
    expectedRebindGen?: number,
  ): Promise<CharacterModelInfo | null> => {
    if (!isCurrentRenderer(r) || isDetached() || hasEquippedPlayer() || !desiredPlayer) return null
    if (expectedRebindGen !== undefined && expectedRebindGen !== rebindGen) return null
    const target = cachedEquipTarget(nameOrUrl, loadedId)
    const info = await r.setPlayerAvatar(target)
    if (!info || !isCurrentRenderer(r) || isDetached()) return null
    if (expectedRebindGen !== undefined && expectedRebindGen !== rebindGen) return null
    savedPlayerAvatar = { nameOrUrl, opts }
    me.voice = MEN.has(slugFromName(nameOrUrl.split('/').at(-1)!)) ? 'man' : null
    resetTaa()
    return info
  }

  const runPlayerRetry = async (gen: number): Promise<void> => {
    if (gen !== retryGen || isDetached() || !desiredPlayer || isDesiredEquipped() || retryInFlight === gen) return
    retryInFlight = gen
    const target = desiredPlayer
    let lastErr: unknown = null
    try {
      if (target.kind === 'default') {
        const slug = target.slug
        const backup = backupAvatarFor(slug)
        // If already wearing the animated backup, retry only the desired primary skin without re-equipping backup.
        const bodies = hasEquippedPlayer() ? [slug] : [slug, backup]
        for (const body of bodies) {
          if (gen !== retryGen || isDetached() || isDesiredEquipped()) return
          try {
            const r = await ensureRenderer()
            if (gen !== retryGen || isDetached() || isDesiredEquipped() || r !== renderer) return
            const loaded = await r.load(body, { timeoutMs: charFetchMs, maxTotalMs: charFetchMaxTotalMs, slotMode: 'decode-only' })
            if (gen !== retryGen || isDetached() || isDesiredEquipped() || r !== renderer) return
            if (body === backup) {
              pinnedBackupSlug = loaded.id
              r.setBackupAvatar?.(loaded.id)
              usedBackupForPlayer = true
              await equipOnRenderer(r, body, undefined, gen, loaded.id)
              // Keep retrying the desired primary skin on cooldown while staying visible in backup (#3286).
              return
            }
            usedBackupForPlayer = false
            await equipOnRenderer(r, body, undefined, gen, loaded.id)
            if (gen === retryGen) stopPlayerRetry()
            return
          } catch (e: unknown) {
            lastErr = e
            if (gen !== retryGen || isDetached() || isDesiredEquipped()) return
          }
        }
        console.warn(`player character "${slug}" failed to load; retrying in ${retryCooldownMs / 1000}s:`, lastErr instanceof Error ? lastErr.message : String(lastErr))
      } else {
        try {
          const r = await ensureRenderer()
          if (gen !== retryGen || isDetached() || isDesiredEquipped() || r !== renderer) return
          const loaded = await r.load(target.nameOrUrl, { ...target.opts, timeoutMs: charFetchMs, maxTotalMs: charFetchMaxTotalMs, slotMode: 'decode-only' })
          if (gen !== retryGen || isDetached() || isDesiredEquipped() || r !== renderer) return
          usedBackupForPlayer = false
          await equipOnRenderer(r, target.nameOrUrl, target.opts, gen, loaded.id)
          if (gen === retryGen) stopPlayerRetry()
          return
        } catch (e: unknown) {
          lastErr = e
          if (gen !== retryGen || isDetached() || isDesiredEquipped()) return
          console.warn(`player character "${target.nameOrUrl}" failed to load; retrying in ${retryCooldownMs / 1000}s:`, lastErr instanceof Error ? lastErr.message : String(lastErr))
        }
      }
    } finally {
      if (retryInFlight === gen) retryInFlight = -1
      if (gen === retryGen && !isDetached() && desiredPlayer && !isDesiredEquipped()) {
        schedulePlayerRetry()
      }
    }
  }

  const schedulePlayerRetry = (): void => {
    if (isDetached() || !desiredPlayer || isDesiredEquipped()) return
    if (retryTimer !== null) clearTimeout(retryTimer)
    const gen = retryGen
    const timer = setTimeout(() => {
      if (retryTimer === timer) retryTimer = null
      void runPlayerRetry(gen)
    }, retryCooldownMs)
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
        if (deps.preloadTimeouts?.charFetchMs !== undefined) r.setFetchTimeoutMs?.(deps.preloadTimeouts.charFetchMs)
        const origDestroy = r.destroy?.bind(r)
        if (origDestroy) {
          r.destroy = () => {
            if (renderer === r) {
              stopped = true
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
      for (let slug = mySkin(); ; slug = mySkin()) {
        if (isDetached()) return
        if (isEquippedAs(slug)) {
          if (desiredPlayer?.kind !== 'explicit' || desiredPlayer.nameOrUrl !== slug) {
            desiredPlayer = { kind: 'explicit', nameOrUrl: slug }
            useDefault = false
            usedBackupForPlayer = false
            stopPlayerRetry()
          }
          break
        }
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
      desiredPlayer = { kind: 'explicit', nameOrUrl, opts }
      useDefault = false
      stopPlayerRetry()
      const myGen = retryGen
      const myRebindGen = rebindGen
      try {
        const r = await ensureRenderer()
        if (myGen !== retryGen || isDetached() || r !== renderer) throw new Error(`character equip "${nameOrUrl}" superseded`)
        const loaded = await r.load(nameOrUrl, opts)
        if (myGen !== retryGen || isDetached() || r !== renderer) throw new Error(`character equip "${nameOrUrl}" superseded`)
        usedBackupForPlayer = false
        return await equipOnRenderer(r, nameOrUrl, opts, myGen, loaded.id)
      } catch (e) {
        // Keep any currently worn animated body visible while retrying the desired body on cooldown (#3252).
        // If `use(B)` failed mid-`rebindGpu()` before the previously worn body finished re-attaching,
        // re-attach the previously worn body (or pinned backup) so the player never goes invisible (#3286).
        if (myGen === retryGen && !isDetached()) {
          if (!hasEquippedPlayer() && prevSaved && prevSaved.nameOrUrl !== nameOrUrl && renderer) {
            const r = renderer
            void (async () => {
              const fallbacks: Array<{ nameOrUrl: string; opts?: { force?: boolean } }> = [prevSaved]
              if (pinnedBackupSlug && pinnedBackupSlug !== prevSaved.nameOrUrl && pinnedBackupSlug !== nameOrUrl) {
                fallbacks.push({ nameOrUrl: pinnedBackupSlug })
              }
              for (const fb of fallbacks) {
                if (myRebindGen !== rebindGen || !isCurrentRenderer(r) || isDetached() || hasEquippedPlayer() || !desiredPlayer) return
                const loaded = await r.load(fb.nameOrUrl, fb.opts).catch(() => null)
                if (!loaded) continue
                const equipped = await equipFallbackIfUnequipped(r, fb.nameOrUrl, fb.opts, loaded.id, myRebindGen).catch(() => null)
                if (equipped) return
              }
            })()
          }
          schedulePlayerRetry()
        }
        throw e
      }
    },
    clear() {
      savedPlayerAvatar = null
      desiredPlayer = null
      useDefault = false
      usedBackupForPlayer = false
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
        usedBackupForPlayer = false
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
        usedBackupForPlayer = false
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
        usedBackupForPlayer = false
        stopPlayerRetry()
      }
      if (!id || pinnedBackupSlug === id) pinnedBackupSlug = null
      renderer?.unload(id)
      resetTaa()
    },
    async rebindGpu(next) {
      const gen = ++rebindGen
      stopped = false
      stopPlayerRetry()
      const myRetryGen = retryGen
      const prevRenderer = renderer
      renderer = null
      rendererPromise = null
      try { prevRenderer?.destroy?.() } catch { /* old device already lost */ }
      device = next.device
      march = next.march
      folk = next.folk
      const desiredTarget = desiredPlayer
        ? (desiredPlayer.kind === 'default'
            ? { nameOrUrl: desiredPlayer.slug }
            : { nameOrUrl: desiredPlayer.nameOrUrl, opts: desiredPlayer.opts })
        : null
      const playerCandidates: Array<{ nameOrUrl: string; opts?: { force?: boolean }; isDesired: boolean }> = []
      const pushCandidate = (nameOrUrl: string, opts: { force?: boolean } | undefined, isDesired: boolean): void => {
        if (playerCandidates.some((c) => c.nameOrUrl === nameOrUrl)) return
        playerCandidates.push({ nameOrUrl, opts, isDesired })
      }
      if (savedPlayerAvatar) {
        const savedIsDesired = !desiredTarget || desiredTarget.nameOrUrl === savedPlayerAvatar.nameOrUrl
        pushCandidate(savedPlayerAvatar.nameOrUrl, savedPlayerAvatar.opts, savedIsDesired)
      }
      if (desiredTarget) pushCandidate(desiredTarget.nameOrUrl, desiredTarget.opts, true)
      if (desiredTarget || savedPlayerAvatar) {
        const primaryForBackup = desiredTarget?.nameOrUrl ?? savedPlayerAvatar?.nameOrUrl ?? SF_PLAYER_SKIN
        const defaultBackup = backupAvatarFor(primaryForBackup)
        pushCandidate(defaultBackup, undefined, false)
        if (defaultBackup !== SF_BACKUP_PLAYER_SKIN) pushCandidate(SF_BACKUP_PLAYER_SKIN, undefined, false)
      }
      if (playerCandidates.length === 0 && !savedNpcDefault && savedNpcOverrides.size === 0 && !savedRoster && !pinnedBackupSlug) {
        return
      }
      const r = await ensureRenderer()
      if (gen !== rebindGen || !isCurrentRenderer(r) || isDetached()) return
      // Restore resident roster immediately before any async player await so NPCs are never dropped (#3252).
      if (savedRoster) r.setResidentRoster(savedRoster.residents, savedRoster.specialists)
      if (pinnedBackupSlug) r.setBackupAvatar?.(pinnedBackupSlug)
      // Re-attach the previously worn animated player body first so the first restored frame stays visible even if
      // a new body pick is hanging or arrives mid-rebind (#3252, #3286).
      if (playerCandidates.length > 0 && !isDetached()) {
        for (const candidate of playerCandidates) {
          if (gen !== rebindGen || !isCurrentRenderer(r) || isDetached()) return
          if (hasEquippedPlayer()) break
          const superseded = myRetryGen !== retryGen
          // If a mid-rebind `use(B)` bumped retryGen, only try previously-worn / backup fallbacks without clobbering `B` (#3286).
          if (superseded && candidate.isDesired && candidate.nameOrUrl !== savedPlayerAvatar?.nameOrUrl) continue
          const loaded = await r.load(candidate.nameOrUrl, { ...candidate.opts, timeoutMs: charFetchMs, maxTotalMs: charFetchMaxTotalMs }).catch(() => null)
          if (gen !== rebindGen || !isCurrentRenderer(r) || isDetached()) return
          if (!loaded || hasEquippedPlayer()) {
            if (hasEquippedPlayer()) break
            continue
          }
          if (myRetryGen === retryGen) {
            const info = await equipOnRenderer(r, candidate.nameOrUrl, candidate.opts, myRetryGen, loaded.id).catch(() => null)
            if (gen !== rebindGen || !isCurrentRenderer(r) || isDetached()) return
            if (info) {
              usedBackupForPlayer = !candidate.isDesired
              if (candidate.isDesired || isDesiredEquipped()) stopPlayerRetry()
              else schedulePlayerRetry()
              break
            }
          } else {
            // `use(B)` fired mid-rebind while `B` is still pending/failing: attach the worn fallback so the player stays visible!
            const info = await equipFallbackIfUnequipped(r, candidate.nameOrUrl, candidate.opts, loaded.id, gen).catch(() => null)
            if (info) break
          }
        }
        if (gen !== rebindGen || !isCurrentRenderer(r) || isDetached()) return
        if (myRetryGen === retryGen && !hasEquippedPlayer()) {
          if (!desiredPlayer && savedPlayerAvatar) {
            desiredPlayer = { kind: 'explicit', nameOrUrl: savedPlayerAvatar.nameOrUrl, opts: savedPlayerAvatar.opts }
          }
          schedulePlayerRetry()
        }
      }
      // Keep the pinned animated backup warm on the replacement GPU in the background if not already loaded (#3286).
      if (pinnedBackupSlug && !r.stats().loadedModels.some((m) => m.id === pinnedBackupSlug)) {
        const keepBackup = pinnedBackupSlug
        void r.load(keepBackup, { timeoutMs: charFetchMs, maxTotalMs: charFetchMaxTotalMs }).then((info) => {
          if (gen === rebindGen && isCurrentRenderer(r) && !isDetached()) r.setBackupAvatar?.(info.id)
        }).catch(() => {})
      }
      if (savedNpcDefault) await r.setNpcDefaultAvatar(savedNpcDefault).catch(() => {})
      if (gen !== rebindGen || !isCurrentRenderer(r) || isDetached()) return
      for (const [seed, nameOrUrl] of savedNpcOverrides) {
        if (gen !== rebindGen || !isCurrentRenderer(r) || isDetached()) return
        try {
          const info = await r.load(nameOrUrl)
          if (gen !== rebindGen || !isCurrentRenderer(r) || isDetached()) return
          r.setNpcAvatar(seed, info.id)
        } catch { /* ignore individual NPC reload failure */ }
      }
      resetTaa()
    },
  }

  // Query string auto-equip: `?avatar=<slug>` and optional `?npcAvatar=<slug>` (local slugs only!)
  const initialAvatar = safeQuerySlug(query, 'avatar')
  const wantsDefaultPlayer = Boolean(!initialAvatar && deps.defaultPlayerAvatar)
  const wantsAnyPlayer = Boolean(initialAvatar || wantsDefaultPlayer)
  const initialNpcAvatar = safeQuerySlug(query, 'npcAvatar')
  const residentSkins = query.get('residentSkins')
  const peopleOff = query.get('people') === '0'
  const wantsResidents = Boolean(
    deps.sfResidents && (residentSkins === '1' || (!peopleOff && deps.defaultResidentSkins && residentSkins !== '0')),
  )

  const primaryPlayerSlug = initialAvatar ?? (wantsDefaultPlayer ? deps.defaultPlayerAvatar! : null)
  const backupPlayerSlug = primaryPlayerSlug ? backupAvatarFor(primaryPlayerSlug) : null

  const fetchManifestJson = async (timeoutMs: number): Promise<unknown> => {
    const ac = new AbortController()
    let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      timer = null
      ac.abort(new DOMException(`character manifest fetch timed out after ${timeoutMs} ms`, 'TimeoutError'))
    }, timeoutMs)
    try {
      const response = await fetch('/characters/manifest.json', { signal: ac.signal })
      if (!response.ok) throw new Error(`character manifest fetch failed (${response.status})`)
      return await response.json()
    } finally {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
    }
  }

  // ── Phase 1: Immediate parallel character preload (decoupled from city `afterNearPaint`, #3286) ──
  const waitWithDeadline = async <T>(work: Promise<T>, ms: number): Promise<{ readonly status: 'ok'; readonly value: T } | { readonly status: 'timeout' }> => {
    if (ms <= 0) return { status: 'timeout' }
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      return await Promise.race([
        work.then((value) => ({ status: 'ok' as const, value })),
        new Promise<{ readonly status: 'timeout' }>((resolve) => {
          timer = setTimeout(() => {
            timer = null
            resolve({ status: 'timeout' })
          }, ms)
          ;(timer as unknown as { unref?: () => void }).unref?.()
        }),
      ])
    } finally {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
    }
  }

  /**
   * Progress-aware bounded wait (#3286):
   * - Resolves immediately when `work` settles within `baseWaitMs`.
   * - After `baseWaitMs`, keeps extending in short slices up to `maxWaitMs` ONLY while `isActive()` reports
   *   active download progress (headers/bytes arriving within the stall window).
   * - Returns `{ status: 'timeout' }` immediately at `baseWaitMs` on a true stall (`isActive() === false`),
   *   or at `maxWaitMs` on an adversarial trickle.
   */
  const waitProgressAware = async <T>(
    work: Promise<T>,
    opts: { readonly baseWaitMs: number; readonly maxWaitMs: number; readonly isActive: () => boolean },
  ): Promise<{ readonly status: 'ok'; readonly value: T } | { readonly status: 'timeout' }> => {
    const startMs = performance.now()
    const baseWait = Math.max(0, opts.baseWaitMs)
    const hardDeadline = startMs + Math.max(baseWait, opts.maxWaitMs)
    const first = await waitWithDeadline(work, baseWait)
    if (first.status === 'ok') return first
    const pollSliceMs = Math.min(250, Math.max(20, Math.floor(Math.max(baseWait, 80) / 4)))
    while (performance.now() < hardDeadline) {
      if (!opts.isActive()) return { status: 'timeout' }
      const slice = Math.min(pollSliceMs, Math.max(1, hardDeadline - performance.now()))
      const step = await waitWithDeadline(work, slice)
      if (step.status === 'ok') return step
    }
    return { status: 'timeout' }
  }

  let backupInFlight = false
  let backupStartedAt = 0
  let primaryPhase: 'primary' | 'handoff' | 'backup' | 'done' = wantsAnyPlayer ? 'primary' : 'done'
  let primaryRetrySleeping = false
  let primaryAttemptStartedAt = 0
  let ensureCallCount = 0

  let resolvePlayerEquipped!: () => void
  const phase1PlayerEquippedPromise = wantsAnyPlayer
    ? new Promise<void>((resolve) => { resolvePlayerEquipped = resolve })
    : Promise.resolve()
  const markPlayerEquippedSettled = () => {
    primaryPhase = 'done'
    resolvePlayerEquipped?.()
  }

  const phase1PlayerPromise: Promise<void> = wantsAnyPlayer
    ? (async () => {
        const slug = primaryPlayerSlug!
        const backup = backupPlayerSlug!
        if (initialAvatar) {
          desiredPlayer = { kind: 'explicit', nameOrUrl: slug }
          useDefault = false
        } else {
          desiredPlayer = { kind: 'default', slug }
          const stopOnSkin = onSkin(() => {
            if (isDetached()) { stopOnSkin(); return }
            void wearPicked()
          })
        }
        const myGen = retryGen
        const stillMine = (): boolean => myGen === retryGen && !isDetached() && (initialAvatar ? true : useDefault)

        const r = await ensureRenderer()
        if (!stillMine() || !isCurrentRenderer(r)) {
          markPlayerEquippedSettled()
          return
        }

        // Load primary player first with full pipe bandwidth so slow links (1.6–4 Mbps) never split bandwidth
        // with `style-c` unless primary finishes, fails, or truly stalls with zero progress (#3286).
        const startBackupLoad = (): Promise<CharacterModelInfo | null> => {
          backupInFlight = true
          backupStartedAt = performance.now()
          return r.load(backup, { timeoutMs: charFetchMs, maxTotalMs: charFetchMaxTotalMs, slotMode: 'decode-only' }).then((info) => {
            if (isCurrentRenderer(r) && !isDetached()) {
              pinnedBackupSlug = info.id
              r.setBackupAvatar?.(info.id)
            }
            return info
          }).catch((e: unknown) => {
            initialFailedSkins.add(backup)
            if (!isDetached()) {
              console.warn(`backup character "${backup}" preload failed:`, e instanceof Error ? e.message : String(e))
            }
            return null
          }).finally(() => {
            backupInFlight = false
          })
        }

        let primarySettled = false
        let primaryFailed = false
        let primaryLeftGate = false
        // Primary load uses streaming inactivity timeout (`charFetchMs`) + 180 s outer cap (`charFetchMaxTotalMs`)
        // so healthy 1.6–4 Mbps downloads finish cleanly instead of aborting partway through (#3286).
        const primaryP: Promise<CharacterModelInfo | null> = (async () => {
          let lastErr: unknown = null
          const maxAttempts = initialAvatar ? 1 : 2
          for (let attempt = 0; attempt < maxAttempts; attempt++) {
            if (!stillMine() || !isCurrentRenderer(r) || isDesiredEquipped()) return null
            if (attempt > 0) {
              primaryRetrySleeping = true
              try {
                await sleep(retryDelayMs)
              } finally {
                primaryRetrySleeping = false
              }
              if (!stillMine() || !isCurrentRenderer(r) || isDesiredEquipped()) return null
            }
            primaryAttemptStartedAt = performance.now()
            try {
              const loaded = await r.load(slug, { timeoutMs: charFetchMs, maxTotalMs: charFetchMaxTotalMs, slotMode: 'decode-only' })
              if (!stillMine() || !isCurrentRenderer(r) || isDesiredEquipped()) return null
              usedBackupForPlayer = false
              await equipOnRenderer(r, slug, undefined, myGen, loaded.id)
              // Only bump `retryGen` via `stopPlayerRetry()` here if primary arrived late in the background after
              // `phase1PlayerPromise` already fell back; otherwise let `phase1PlayerPromise` finish pinning backup first.
              if (primaryLeftGate && myGen === retryGen && isDesiredEquipped()) stopPlayerRetry()
              return loaded
            } catch (e: unknown) {
              lastErr = e
              if (!stillMine() || !isCurrentRenderer(r) || isDesiredEquipped()) return null
              console.warn(`player character "${slug}" load attempt ${attempt + 1} failed:`, e instanceof Error ? e.message : String(e))
              if (isAbortOrTimeout(e)) break
            }
          }
          primaryFailed = true
          if (lastErr) {
            initialFailedSkins.add(slug)
            if (myGen === retryGen && !isDetached() && !isDesiredEquipped()) schedulePlayerRetry()
          }
          return null
        })().finally(() => { primarySettled = true })

        // Wait for primary player: stay patient up to `slowLinkMaxMs` while bytes are actively arriving
        // (or while sleeping/connecting for a retry attempt), or fall back to `style-c` at `playerGateWaitMs`
        // if truly stalled with zero progress (#3286).
        const primaryHeaderGraceMs = Math.min(8_000, Math.max(50, Math.floor(playerGateWaitMs * 0.65)))
        const racedPrimary = await waitProgressAware(primaryP, {
          baseWaitMs: playerGateWaitMs,
          maxWaitMs: slowLinkMaxMs,
          isActive: () => {
            if (!stillMine() || !isCurrentRenderer(r)) return false
            if (primaryRetrySleeping) return true
            if (r.hasActiveProgress?.([slug], playerGateWaitMs)) return true
            if (primaryAttemptStartedAt > 0 && performance.now() - primaryAttemptStartedAt < primaryHeaderGraceMs) return true
            return false
          },
        })
        if (!stillMine() || !isCurrentRenderer(r)) {
          markPlayerEquippedSettled()
          return
        }

        if (racedPrimary.status === 'ok' && racedPrimary.value) {
          // Primary player is equipped; unblock nearby preload checks if needed and pin the animated backup.
          markPlayerEquippedSettled()
          await startBackupLoad()
          if (myGen === retryGen && isDesiredEquipped()) stopPlayerRetry()
          return
        }
        primaryLeftGate = true
        primaryPhase = 'handoff'

        // Primary failed early OR truly stalled with zero progress: load & equip the smaller animated backup (`style-c`)
        // so the loader finishes promptly without hanging (#3286).
        primaryPhase = 'backup'
        const backupInfo = await startBackupLoad()
        if (!stillMine() || !isCurrentRenderer(r)) {
          markPlayerEquippedSettled()
          return
        }
        if (backupInfo && !hasEquippedPlayer()) {
          pinnedBackupSlug = backupInfo.id
          r.setBackupAvatar?.(backupInfo.id)
          usedBackupForPlayer = true
          await equipOnRenderer(r, backup, undefined, myGen, backupInfo.id).catch(() => {})
          // If primary already failed (rather than still downloading in background), ensure cooldown retry is armed.
          if (primarySettled && primaryFailed && myGen === retryGen && !isDetached() && !isDesiredEquipped()) {
            schedulePlayerRetry()
          }
        } else if (!hasEquippedPlayer() && primarySettled && myGen === retryGen && !isDetached()) {
          console.warn(`player character "${slug}" and backup "${backup}" failed to load; retrying in ${retryCooldownMs / 1000}s`)
          schedulePlayerRetry()
        }
        markPlayerEquippedSettled()
      })().catch((e: unknown) => {
        markPlayerEquippedSettled()
        console.warn(`player character "${primaryPlayerSlug}" failed to load:`, e instanceof Error ? e.message : String(e))
      })
    : Promise.resolve()

  const phase1NpcDefaultPromise: Promise<void> = initialNpcAvatar
    ? ctrl.setNpcDefault(initialNpcAvatar).then(() => undefined, (e: unknown) => {
        initialFailedSkins.add(initialNpcAvatar)
        console.warn(`npcAvatar "${initialNpcAvatar}" failed to load:`, e instanceof Error ? e.message : String(e))
      })
    : Promise.resolve()

  const phase1ManifestPromise: Promise<void> = wantsResidents
    ? (async () => {
        const tryFetchManifest = async (): Promise<boolean> => {
          const json = await fetchManifestJson(manifestTimeoutMs)
          const { residents, specialists } = sfPackedRoster(json)
          const enabledResidents = residentSkins === '1' || sfResidentRosterComplete(residents) ? residents : []
          if (enabledResidents.length > 0 || specialists.length > 0) {
            // If specialists are present but the resident list is incomplete, keep ordinary NPCs skinned via shipped fallback packs (#3252).
            const rosterResidents = enabledResidents.length > 0 ? enabledResidents : FALLBACK_RESIDENT_ROSTER
            if (isDetached()) return true
            savedRoster = { residents: rosterResidents, specialists }
            rosterFallback = enabledResidents.length === 0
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
            // On a stalled/timed-out manifest fetch, fall back immediately instead of burning extra retries while loading (#3286).
            if (isAbortOrTimeout(e)) break
          }
        }
        if (isDetached()) return
        console.warn('SF resident skins manifest failed; falling back to shipped rigged packs:', lastErr instanceof Error ? lastErr.message : String(lastErr))
        savedRoster = { residents: FALLBACK_RESIDENT_ROSTER, specialists: [] }
        rosterFallback = true
        ;(await ensureRenderer()).setResidentRoster(FALLBACK_RESIDENT_ROSTER, [])

        // Retry the full manifest on cooldown in the background so the full resident roster loads once the network recovers (#3252, #3286).
        void (async () => {
          while (!isDetached()) {
            await sleep(retryCooldownMs)
            if (isDetached()) return
            try {
              if (await tryFetchManifest()) return
            } catch {
              // Keep shipped fallback roster active until the next cooldown retry.
            }
          }
        })()
      })().catch((e: unknown) => {
        console.warn('SF resident skins:', e instanceof Error ? e.message : String(e))
      })
    : Promise.resolve()

  // ── Phase 2: Gateable initial preload completion (player + pinned backup + nearby pedestrians, #3286) ──
  ctrl.ensureInitialReady = async (opts?: InitialCharacterPreloadOptions): Promise<InitialPreloadStatus> => {
    const isRetryCall = ++ensureCallCount > 1
    const budgetMs = Math.max(100, opts?.timeoutMs ?? totalPreloadMs)
    const effectiveSlowLinkMaxMs = Math.max(budgetMs, opts?.slowLinkMaxMs ?? slowLinkMaxMs)
    const deadline = performance.now() + budgetMs
    const remainingMs = (): number => Math.max(0, deadline - performance.now())
    let timedOut = false

    const buildStatus = (targetNearby: readonly string[], nearbyPeople: readonly Person[]): InitialPreloadStatus => {
      const st = renderer ? renderer.stats() : EMPTY_STATS
      const loadedIds = new Set(st.loadedModels.map((m) => m.id))
      const playerAvatar = st.playerAvatar
      const playerReady = !wantsAnyPlayer || Boolean(playerAvatar)
      const backupReady = !wantsAnyPlayer || Boolean(pinnedBackupSlug && loadedIds.has(pinnedBackupSlug))
      const rosterSet = new Set(savedRoster?.residents ?? [])
      const preloadedNearby = targetNearby.length > 0
        ? targetNearby.filter((slug) => loadedIds.has(slug))
        : [...loadedIds].filter((id) => rosterSet.has(id))
      // Base `nearbyReady` on pedestrians that can actually be drawn on frame 1 (skin AND required clip/donor ready,
      // never falsely reporting ready when every loaded pedestrian is blocked by `clip-phone` / `clip-sit` / `clip-drive`, #3286).
      const nearbyReady = !wantsResidents
        ? true
        : initialNpcAvatar
          ? loadedIds.has(initialNpcAvatar)
          : nearbyPeople.length > 0 && renderer?.canDrawNow
            ? nearbyPeople.some((p) => renderer!.canDrawNow!(p))
            : preloadedNearby.length > 0
      return {
        ready: playerReady && backupReady && nearbyReady,
        playerReady,
        backupReady,
        nearbyReady,
        usedBackupForPlayer,
        rosterFallback,
        timedOut,
        playerAvatar,
        backupAvatar: pinnedBackupSlug && loadedIds.has(pinnedBackupSlug) ? pinnedBackupSlug : null,
        preloadedNearby,
        failedSkins: [...initialFailedSkins],
      }
    }

    if (!wantsAnyPlayer && !wantsResidents && !initialNpcAvatar) {
      return buildStatus([], [])
    }

    const raceWithLimit = async <T>(work: Promise<T>, maxWaitMs: number): Promise<'done' | 'timeout'> => {
      const rem = Math.min(remainingMs(), maxWaitMs)
      if (rem <= 0) return 'timeout'
      let timer: ReturnType<typeof setTimeout> | null = null
      try {
        return await Promise.race([
          work.then(() => 'done' as const, () => 'done' as const),
          new Promise<'timeout'>((resolve) => {
            timer = setTimeout(() => {
              timer = null
              resolve('timeout')
            }, rem)
            ;(timer as unknown as { unref?: () => void }).unref?.()
          }),
        ])
      } finally {
        if (timer !== null) {
          clearTimeout(timer)
          timer = null
        }
      }
    }

    const raceWithBudget = <T>(work: Promise<T>): Promise<'done' | 'timeout'> => raceWithLimit(work, remainingMs())

    // 1. Wait for the player to be equipped (primary or backup) plus manifest & optional npcAvatar.
    // Follow Phase 1's state directly instead of racing Phase 1's own stall/retry/handoff poll (#3286):
    // Phase 1 bounds its own primary wait (`playerGateWaitMs` idle / `slowLinkMaxMs` total) and hands off cleanly to `style-c`.
    const backupHeaderGraceMs = Math.min(8_000, Math.max(50, Math.floor(playerGateWaitMs * 0.65)))
    const isPlayerActivelyDownloading = (): boolean => {
      if (!wantsAnyPlayer || hasEquippedPlayer() || isDetached()) return false
      if (primaryPhase === 'primary' || primaryPhase === 'handoff') return true
      if (primaryPhase === 'backup') {
        if (backupPlayerSlug && renderer?.hasActiveProgress?.([backupPlayerSlug], playerGateWaitMs)) return true
        if (backupInFlight && backupStartedAt > 0 && performance.now() - backupStartedAt < backupHeaderGraceMs) return true
      }
      return false
    }
    const p1Equipped = await waitProgressAware(
      Promise.all([phase1PlayerEquippedPromise, phase1NpcDefaultPromise, phase1ManifestPromise]),
      {
        baseWaitMs: remainingMs(),
        maxWaitMs: effectiveSlowLinkMaxMs,
        isActive: isPlayerActivelyDownloading,
      },
    )
    if (p1Equipped.status === 'timeout') {
      timedOut = true
      return buildStatus([], [])
    }
    if (isDetached()) return buildStatus([], [])

    // Reserve a dedicated budget slice for nearby spawn pedestrians so a slow/hung optional backup never starves them (#3286).
    const nearbyReserveMs = wantsResidents && !initialNpcAvatar
      ? Math.min(isPhone ? INITIAL_NEARBY_RESERVE_MS_PHONE : INITIAL_NEARBY_RESERVE_MS_DESKTOP, Math.floor(budgetMs * 0.3))
      : 0
    const backupWaitBudget = Math.max(0, remainingMs() - nearbyReserveMs)
    if (backupWaitBudget > 0) {
      await raceWithLimit(phase1PlayerPromise, backupWaitBudget)
    }
    if (isDetached()) return buildStatus([], [])

    // 1b. When called again via `bootGate.retry()` after an initial failure, actively re-attempt missing player/backup/manifest
    // with progress-aware waits so a healthy slow retry succeeds while a true stall stays bounded (#3286).
    if (isRetryCall && wantsAnyPlayer && remainingMs() > 0 && !isDetached()) {
      const r = await ensureRenderer().catch(() => null)
      if (r && isCurrentRenderer(r) && !isDetached()) {
        if (!hasEquippedPlayer() && desiredPlayer) {
          const wantName = desiredPlayerName()
          const wantOpts = desiredPlayer.kind === 'explicit' ? desiredPlayer.opts : undefined
          const myGen = retryGen
          const candidates = wantName
            ? [wantName, backupAvatarFor(wantName)]
            : backupPlayerSlug ? [backupPlayerSlug] : []
          for (const cand of candidates) {
            if (remainingMs() <= 0 || isDetached() || hasEquippedPlayer() || myGen !== retryGen) break
            const loadP = r.load(cand, { ...(cand === wantName ? wantOpts : undefined), timeoutMs: charFetchMs, maxTotalMs: charFetchMaxTotalMs, slotMode: 'decode-only' }).catch(() => null)
            const outcome = await waitProgressAware(loadP, {
              baseWaitMs: remainingMs(),
              maxWaitMs: effectiveSlowLinkMaxMs,
              isActive: () => Boolean(isCurrentRenderer(r) && !isDetached() && r.hasActiveProgress?.([cand], playerGateWaitMs)),
            })
            if (outcome.status === 'timeout') { timedOut = true; break }
            const loaded = outcome.value
            if (!loaded || isDetached() || !isCurrentRenderer(r) || hasEquippedPlayer() || myGen !== retryGen) continue
            const isBackup = cand !== wantName
            if (isBackup) {
              pinnedBackupSlug = loaded.id
              r.setBackupAvatar?.(loaded.id)
              usedBackupForPlayer = true
            } else {
              usedBackupForPlayer = false
            }
            await equipOnRenderer(r, cand, cand === wantName ? wantOpts : undefined, myGen, loaded.id).catch(() => {})
            if (!isBackup && myGen === retryGen && isDesiredEquipped()) stopPlayerRetry()
            else if (myGen === retryGen && !isDesiredEquipped()) schedulePlayerRetry()
            break
          }
        }
        const loadedIds = new Set(r.stats().loadedModels.map((m) => m.id))
        const targetBackup = pinnedBackupSlug ?? backupPlayerSlug
        const retryBackupBudget = Math.max(0, remainingMs() - nearbyReserveMs)
        if (targetBackup && !loadedIds.has(targetBackup) && retryBackupBudget > 0 && !isDetached()) {
          const backupLoadP = r.load(targetBackup, { timeoutMs: charFetchMs, maxTotalMs: charFetchMaxTotalMs, slotMode: 'decode-only' }).catch(() => null)
          if (await raceWithLimit(backupLoadP, retryBackupBudget) === 'done') {
            const loadedBackup = await backupLoadP
            if (loadedBackup && isCurrentRenderer(r) && !isDetached()) {
              pinnedBackupSlug = loadedBackup.id
              r.setBackupAvatar?.(loadedBackup.id)
            }
          }
        }
      }
    }
    if (isRetryCall && wantsResidents && rosterFallback && remainingMs() > 0 && !isDetached()) {
      try {
        const json = await fetchManifestJson(Math.min(manifestTimeoutMs, remainingMs()))
        const { residents, specialists } = sfPackedRoster(json)
        const enabledResidents = residentSkins === '1' || sfResidentRosterComplete(residents) ? residents : []
        if (enabledResidents.length > 0 || specialists.length > 0) {
          const rosterResidents = enabledResidents.length > 0 ? enabledResidents : FALLBACK_RESIDENT_ROSTER
          if (!isDetached()) {
            savedRoster = { residents: rosterResidents, specialists }
            rosterFallback = enabledResidents.length === 0
            ;(await ensureRenderer()).setResidentRoster(rosterResidents, specialists)
          }
        }
      } catch {
        // Keep shipped fallback roster active while background cooldown retries continue.
      }
    }

    // 2. Preload skins + immediately-needed clip donors for nearby pedestrians around the initial spawn view,
    // staying strictly within `PHONE_MAX_CHAR_MODELS = 8` on phone while streaming the remaining roster lazily (#3286).
    let targetNearby: string[] = []
    let nearbyPeople: Person[] = []
    if (wantsResidents && !initialNpcAvatar && remainingMs() > 0) {
      const r = await ensureRenderer().catch(() => null)
      if (!r || isDetached()) return buildStatus([], [])
      if (!savedRoster) {
        savedRoster = { residents: FALLBACK_RESIDENT_ROSTER, specialists: [] }
        rosterFallback = true
        r.setResidentRoster(FALLBACK_RESIDENT_ROSTER, [])
      }
      const sample = opts?.collectNearbyPeople?.()
      nearbyPeople = selectNearbyPedestrians({
        people: sample?.people ?? [],
        eye: sample?.eye ?? [0, 0, 0],
        forward: sample?.forward,
      })
      const maxSkins = opts?.maxNearbySkins
        ?? (isPhone ? PHONE_MAX_CHAR_MODELS : INITIAL_NEARBY_PED_SKINS_DESKTOP)
      const minSeedSkins = isPhone ? INITIAL_SEED_PED_SKINS_PHONE : INITIAL_SEED_PED_SKINS_DESKTOP
      const candidateNearby = selectNearbyPedestrianSkins({
        people: nearbyPeople,
        eye: sample?.eye ?? [0, 0, 0],
        forward: sample?.forward,
        residents: savedRoster.residents,
        resolveSkin: (p) => r.preferredAvatarFor?.(p) ?? null,
        maxSkins,
        minSeedSkins,
      })

      const alreadyLoaded = new Set(r.stats().loadedModels.map((m) => m.id))
      const neededClips = requiredDonorClipsForPeople(nearbyPeople)
      const preloadCandidates: string[] = []
      const pushCandidate = (slug: string | null | undefined) => {
        if (!slug || preloadCandidates.includes(slug)) return
        preloadCandidates.push(slug)
      }
      // Prioritize clip donors required by live nearby pedestrians on frame 1 (e.g. courier for `phoneRead`,
      // `resident-01-tech-founder` for `sit`) so `claim()` never declines them with `clip-phone` / `clip-sit` (#3286).
      if (neededClips.includes('phoneRead') && savedRoster.specialists?.includes(SF_SPECIALIST_SKINS.courier)) {
        pushCandidate(SF_SPECIALIST_SKINS.courier)
      }
      if (neededClips.includes('sit') && savedRoster.residents.includes('resident-01-tech-founder')) {
        pushCandidate('resident-01-tech-founder')
      }
      for (const slug of candidateNearby) pushCandidate(slug)

      // Reserve slots for currently loaded models, in-flight loads, player + pinned backup, and pinned clip donors
      // (`sfDonorSkins`) so phone handoff stays strictly <= `PHONE_MAX_CHAR_MODELS` (8) even under delayed network + `claim()` (#3286).
      const projectedSlugs = (): Set<string> => {
        const s = new Set<string>(r.stats().loadedModels.map((m) => m.id))
        for (const id of r.inFlightIds?.() ?? []) s.add(id)
        for (const donor of r.donorSlugs?.() ?? []) s.add(donor)
        if (wantsAnyPlayer) {
          if (primaryPlayerSlug) s.add(primaryPlayerSlug)
          if (pinnedBackupSlug) s.add(pinnedBackupSlug)
          else if (backupPlayerSlug) s.add(backupPlayerSlug)
        }
        return s
      }
      const reservedSlugs = projectedSlugs()
      let extraPhoneSlotsUsed = 0
      const phoneExtraCap = opts?.maxNearbySkins ?? INITIAL_NEARBY_PED_SKINS_PHONE
      const toPreload: string[] = []
      for (const slug of preloadCandidates) {
        if (alreadyLoaded.has(slug)) {
          if (candidateNearby.includes(slug) && !targetNearby.includes(slug)) targetNearby.push(slug)
          continue
        }
        if (isPhone && !reservedSlugs.has(slug)) {
          if (extraPhoneSlotsUsed >= phoneExtraCap || reservedSlugs.size + extraPhoneSlotsUsed >= PHONE_MAX_CHAR_MODELS) continue
          extraPhoneSlotsUsed++
        }
        toPreload.push(slug)
        if (candidateNearby.includes(slug) && !targetNearby.includes(slug)) targetNearby.push(slug)
      }

      if (toPreload.length > 0 && remainingMs() > 0) {
        const loadOneNearby = async (slug: string): Promise<void> => {
          if (remainingMs() <= 0 || isDetached() || !isCurrentRenderer(r)) {
            if (remainingMs() <= 0) timedOut = true
            return
          }
          if (isPhone) {
            const liveProjected = projectedSlugs()
            if (!liveProjected.has(slug) && liveProjected.size >= PHONE_MAX_CHAR_MODELS) return
          }
          const loadP = r.load(slug, { timeoutMs: charFetchMs, maxTotalMs: charFetchMaxTotalMs, slotMode: 'decode-only' }).catch((e: unknown) => {
            initialFailedSkins.add(slug)
            if (isAbortOrTimeout(e) && remainingMs() <= 0) timedOut = true
          })
          const outcome = await raceWithBudget(loadP)
          if (outcome === 'timeout') timedOut = true
        }
        if (isPhone) {
          for (const slug of toPreload) {
            if (isDetached() || !isCurrentRenderer(r)) break
            if (remainingMs() <= 0) { timedOut = true; break }
            await loadOneNearby(slug)
          }
        } else {
          const nearbyOutcome = await raceWithBudget(Promise.allSettled(toPreload.map(loadOneNearby)))
          if (nearbyOutcome === 'timeout') timedOut = true
        }
      }

      // Synchronously bake immediately-needed borrowed clips (`phoneRead`, `sit`, `drive`, `walk`) onto preloaded
      // nearby pedestrian rigs behind the loader so frame 1 renders them skinned with zero clip declines (#3286).
      if (!isDetached() && isCurrentRenderer(r)) {
        r.prepareInitialClips?.(nearbyPeople)
      }
    }

    return buildStatus(targetNearby, nearbyPeople)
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
