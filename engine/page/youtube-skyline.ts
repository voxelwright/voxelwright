// Watch any YouTube video on the San Francisco skyline's skyscraper windows (eggs.ts, first.ts, far.ts, glow.ts).
//
// Uses the official YouTube IFrame Player API (`https://www.youtube.com/iframe_api`), loaded strictly on user action
// (never at startup), mounted inside `#yt-skyline` directly behind the WebGPU canvas and sized to the exact `videoRect`
// bounds (minimum 200x200 px per YouTube ToS). While active, the WebGPU canvas switches to `alphaMode: 'premultiplied'`
// and punches alpha holes strictly through skyscraper window panes (`far.ts`, `march-shade.ts`, `glow.ts`), keeping
// mullions, walls, foreground roofs, billboards, sky and HUD 100% opaque.
//
// Also extracts compact 2x2 quadrant linear HDR RGB radiance (CPU/OffscreenCanvas or GPU compute) from active
// skyscraper video textures so `gi-world.ts` voxel cascades and `lights-cluster.ts` clustered cinema-wash lights
// bathe downtown streets and neighboring facades in live video illumination (#601).
import { shader } from '../probe/gpu.ts'
import { save } from './save.ts'
import { PUBLIC_RELEASE } from './local.ts'
import { createComputePipelineAsync } from './pipeline-registry.ts'

export interface ParsedYouTubeLink {
  readonly kind: 'video' | 'playlist'
  readonly id: string
  readonly startSeconds: number
  readonly shorts: boolean
  readonly url: string
}

export interface RecentYouTubeItem {
  readonly id: string
  readonly kind: 'video' | 'playlist'
  readonly title: string
  readonly url: string
  readonly shorts?: boolean
}

export interface YouTubePlayerLike {
  loadVideoById(args: string | { videoId: string; startSeconds?: number }): void
  loadPlaylist(args: { list: string; listType: 'playlist'; index?: number }): void
  playVideo(): void
  pauseVideo(): void
  stopVideo?(): void
  seekTo(seconds: number, allowSeekAhead?: boolean): void
  setVolume?(volume: number): void
  mute(): void
  unMute(): void
  isMuted?(): boolean
  getCurrentTime?(): number
  getDuration?(): number
  getPlayerState?(): number
  getVideoData?(): { video_id?: string; title?: string; author?: string } | null
  destroy?(): void
}

export interface YouTubeFactoryConfig {
  readonly host: HTMLElement
  readonly source: ParsedYouTubeLink
  readonly onReady: () => void
  readonly onStateChange: (state: number) => void
  readonly onError: (code: number) => void
}

export type YouTubePlayerFactory = (cfg: YouTubeFactoryConfig) => Promise<YouTubePlayerLike> | YouTubePlayerLike

const YT_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtu.be',
  'www.youtu.be',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com',
])

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/
const PLAYLIST_ID_RE = /^[A-Za-z0-9_-]{12,}$/
const RECENT_KEY = 'voxelwright.skyline.youtube'
const MAX_RECENT = 4
const MIN_TOS_PX = 200

/** Parses YouTube timestamp query params (`90`, `90s`, `1m30s`, `1h2m3s`) into non-negative whole seconds. */
export function parseYouTubeTime(raw: string | null): number {
  if (!raw) return 0
  const s = raw.trim().toLowerCase()
  if (!s) return 0
  if (/^\d+$/.test(s)) return Math.min(86400, Number(s))
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/.exec(s)
  if (!m || (!m[1] && !m[2] && !m[3])) return 0
  const total = (Number(m[1] ?? 0) * 3600) + (Number(m[2] ?? 0) * 60) + Number(m[3] ?? 0)
  return Number.isFinite(total) ? Math.min(86400, total) : 0
}

/**
 * Parses a YouTube video or playlist link (or a bare 11-char video ID when `allowBareId` is true).
 * Accepts watch, youtu.be, shorts, live, embed, youtube-nocookie, mobile, music.youtube.com, and playlist links.
 */
export function parseYouTubeLink(input: string, opts?: { allowBareId?: boolean }): ParsedYouTubeLink | null {
  const trimmed = input.trim()
  if (!trimmed || trimmed.length > 512) return null

  if (opts?.allowBareId && VIDEO_ID_RE.test(trimmed)) {
    return { kind: 'video', id: trimmed, startSeconds: 0, shorts: false, url: `https://www.youtube.com/watch?v=${trimmed}` }
  }

  let candidate = trimmed
  if (!/^[a-z][a-z0-9+.-]*:/i.test(candidate)) {
    if (/^(?:(?:www|m|music)\.)?(?:youtube(?:-nocookie)?\.com|youtu\.be)\//i.test(candidate)) {
      candidate = `https://${candidate}`
    } else {
      return null
    }
  }

  let u: URL
  try {
    u = new URL(candidate)
  } catch {
    return null
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
  const host = u.hostname.toLowerCase()
  if (!YT_HOSTS.has(host)) return null

  const startSeconds = parseYouTubeTime(u.searchParams.get('t') ?? u.searchParams.get('start'))
  const segs = u.pathname.split('/').filter(Boolean)

  let videoId: string | null = null
  let shorts = false
  if (host === 'youtu.be' || host === 'www.youtu.be') {
    videoId = segs[0] ?? null
  } else if (segs[0] === 'watch' || !segs.length) {
    videoId = u.searchParams.get('v')
  } else if (segs[0] === 'shorts' || segs[0] === 'live' || segs[0] === 'embed' || segs[0] === 'v') {
    videoId = segs[1] ?? null
    shorts = segs[0] === 'shorts'
  }

  if (videoId && VIDEO_ID_RE.test(videoId)) {
    const base = shorts ? `https://www.youtube.com/shorts/${videoId}` : `https://www.youtube.com/watch?v=${videoId}`
    return { kind: 'video', id: videoId, startSeconds, shorts, url: startSeconds > 0 ? `${base}${base.includes('?') ? '&' : '?'}t=${startSeconds}` : base }
  }

  const list = u.searchParams.get('list')
  if (list && PLAYLIST_ID_RE.test(list)) {
    return { kind: 'playlist', id: list, startSeconds: 0, shorts: false, url: `https://www.youtube.com/playlist?list=${list}` }
  }

  return null
}

/** Reads recently watched skyscraper YouTube items from the save (`save.prefs`). */
export function loadRecentYouTube(): RecentYouTubeItem[] {
  try {
    const raw = save.prefs.getItem(RECENT_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((x): x is RecentYouTubeItem =>
        !!x && typeof x === 'object' && typeof x.id === 'string' && typeof x.url === 'string' && typeof x.title === 'string' && (x.kind === 'video' || x.kind === 'playlist'))
      .slice(0, MAX_RECENT)
  } catch {
    return []
  }
}

/** Saves an item to the front of recent skyscraper YouTube history. */
export function saveRecentYouTube(item: RecentYouTubeItem): RecentYouTubeItem[] {
  const prev = loadRecentYouTube().filter((x) => !(x.kind === item.kind && x.id === item.id))
  const next = [item, ...prev].slice(0, MAX_RECENT)
  try { save.prefs.setItem(RECENT_KEY, JSON.stringify(next)) } catch { /* ignore private mode */ }
  return next
}

export function clearRecentYouTube(): void {
  try { save.prefs.removeItem(RECENT_KEY) } catch { /* ignore */ }
}

/** Default on-demand YouTube -> egg MP4 transcoder (H.264/AAC faststart, CORS-clean for Ambilight + Equalizer + native drones). */
export const DEFAULT_YT_EGG_ORIGIN = 'https://vps-4ac3c2b9.vps.ovh.us/vw-yt'

export interface PreparedYouTubeEgg {
  readonly url: string
  readonly title: string
  readonly duration: number
}

const YT_EGG_CACHE_MAX = 4
const ytEggCache = new Map<string, PreparedYouTubeEgg>()

/**
 * Resolves the on-demand transcoder base URL:
 * - `?yt_egg=0` / `?yt_egg=off` disables it (forces IFrame portal mode)
 * - `?yt_egg=https://...` or `http://127.0.0.1:...` overrides the endpoint, except in the public release, where a
 *   shared link must not choose whose server hears what a visitor pastes and whose video fills the sky (#81)
 * - Automated headless browsers (`navigator.webdriver`) skip external network fetches unless `?yt_egg=` is explicitly given
 */
export function ytEggBase(search?: string, publicRelease = PUBLIC_RELEASE): string | null {
  try {
    const param = new URLSearchParams(search ?? location.search).get('yt_egg')?.trim()
    if (param === '0' || param === 'off' || param === 'false') return null
    if (!publicRelease && param && /^https?:\/\/[^/\s]+/i.test(param)) return param.replace(/\/+$/, '')
  } catch { /* non-browser */ }
  if (typeof navigator !== 'undefined' && navigator.webdriver) return null
  return DEFAULT_YT_EGG_ORIGIN
}

/**
 * Requests a compact CORS-clean H.264/AAC MP4 for a single YouTube video from the on-demand transcoder so it can play
 * through the exact same WebGPU `videoPicture()` pipeline as built-in eggs (Ambilight, Skyline Equalizer, native drones).
 * Returns `null` on livestream/too-long/network failure so the caller can fall back seamlessly to the YouTube IFrame portal.
 */
export async function fetchYouTubeEgg(parsed: ParsedYouTubeLink, signal?: AbortSignal): Promise<PreparedYouTubeEgg | null> {
  if (parsed.kind !== 'video') return null
  const base = ytEggBase()
  if (!base) return null

  const cacheKey = `${base}|${parsed.id}`
  const hit = ytEggCache.get(cacheKey)
  if (hit) {
    // Refresh LRU order.
    ytEggCache.delete(cacheKey)
    ytEggCache.set(cacheKey, hit)
    return hit
  }

  const ctrl = new AbortController()
  const onOuterAbort = () => ctrl.abort()
  signal?.addEventListener('abort', onOuterAbort, { once: true })
  const timer = setTimeout(() => ctrl.abort(), 30_000)

  try {
    const res = await fetch(`${base}/video/${parsed.id}.mp4`, {
      mode: 'cors',
      credentials: 'omit',
      signal: ctrl.signal,
    })
    if (!res.ok) return null
    const type = res.headers.get('content-type') ?? ''
    if (!type.includes('video/mp4') && !type.includes('application/octet-stream')) return null
    const rawTitle = res.headers.get('x-vw-title')
    let title = `YouTube (${parsed.id})`
    if (rawTitle) {
      try {
        const decoded = decodeURIComponent(rawTitle).trim()
        if (decoded) title = decoded.slice(0, 140)
      } catch { /* keep fallback title */ }
    }
    const duration = Number(res.headers.get('x-vw-duration') ?? '0') || 0
    const blob = await res.blob()
    if (!blob.size || ctrl.signal.aborted) return null
    const url = URL.createObjectURL(blob)
    const prepared: PreparedYouTubeEgg = { url, title, duration }
    ytEggCache.set(cacheKey, prepared)
    while (ytEggCache.size > YT_EGG_CACHE_MAX) {
      const oldestKey = ytEggCache.keys().next().value
      if (!oldestKey) break
      const oldest = ytEggCache.get(oldestKey)
      ytEggCache.delete(oldestKey)
      if (oldest) URL.revokeObjectURL(oldest.url)
    }
    return prepared
  } catch {
    return null
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onOuterAbort)
  }
}

let apiPromise: Promise<void> | null = null

function loadYouTubeIframeApi(): Promise<void> {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return Promise.reject(new Error('No browser document available.'))
  }
  const win = window as Window & { YT?: { Player?: unknown }; onYouTubeIframeAPIReady?: () => void }
  if (win.YT?.Player) return Promise.resolve()
  if (apiPromise) return apiPromise

  apiPromise = new Promise<void>((resolve, reject) => {
    const prev = win.onYouTubeIframeAPIReady
    let settled = false
    const finish = (err?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) { apiPromise = null; reject(err) } else resolve()
    }
    const timer = setTimeout(() => finish(new Error('YouTube player took too long to load.')), 12_000)
    win.onYouTubeIframeAPIReady = () => { prev?.(); finish() }

    const existing = document.querySelector<HTMLScriptElement>('script[src="https://www.youtube.com/iframe_api"]')
    if (!existing) {
      const s = document.createElement('script')
      s.src = 'https://www.youtube.com/iframe_api'
      s.async = true
      s.onerror = () => finish(new Error('Could not reach YouTube. Check your connection or ad blocker.'))
      document.head.append(s)
    } else if (win.YT?.Player) {
      finish()
    }
  })
  return apiPromise
}

function defaultFactory(cfg: YouTubeFactoryConfig): Promise<YouTubePlayerLike> {
  const injected = (globalThis as { __vwYouTubePlayerFactory?: YouTubePlayerFactory }).__vwYouTubePlayerFactory
  if (injected) return Promise.resolve(injected(cfg))
  if (typeof navigator !== 'undefined' && navigator.webdriver) {
    return Promise.reject(new Error('Live YouTube embeds are disabled in automated browsers.'))
  }
  return loadYouTubeIframeApi().then(() => {
    const win = window as Window & {
      YT?: {
        Player: new (
          el: HTMLElement,
          options: {
            width: string | number
            height: string | number
            videoId?: string
            playerVars?: Record<string, string | number>
            events?: {
              onReady?: () => void
              onStateChange?: (e: { data: number }) => void
              onError?: (e: { data: number }) => void
            }
          },
        ) => YouTubePlayerLike
      }
    }
    if (!win.YT?.Player) throw new Error('YouTube IFrame Player API did not initialize.')
    cfg.host.replaceChildren()
    const target = document.createElement('div')
    cfg.host.append(target)
    const isPlaylist = cfg.source.kind === 'playlist'
    const playerVars: Record<string, string | number> = {
      autoplay: 1,
      controls: 0,
      disablekb: 1,
      enablejsapi: 1,
      fs: 0,
      iv_load_policy: 3,
      modestbranding: 1,
      playsinline: 1,
      rel: 0,
      origin: location.origin,
      ...(cfg.source.startSeconds > 0 ? { start: cfg.source.startSeconds } : {}),
      ...(isPlaylist ? { listType: 'playlist', list: cfg.source.id } : {}),
    }
    const player = new win.YT.Player(target, {
      width: '100%',
      height: '100%',
      ...(isPlaylist ? {} : { videoId: cfg.source.id }),
      playerVars,
      events: {
        onReady: () => cfg.onReady(),
        onStateChange: (e) => cfg.onStateChange(e.data),
        onError: (e) => cfg.onError(e.data),
      },
    })
    // Belt-and-suspenders under COEP: credentialless so Chrome always allows the cross-origin YouTube frame.
    const iframe = cfg.host.querySelector('iframe')
    if (iframe) {
      iframe.setAttribute('allow', 'autoplay; encrypted-media; picture-in-picture')
      if ('credentialless' in iframe && typeof crossOriginIsolated === 'boolean' && crossOriginIsolated) {
        ;(iframe as HTMLIFrameElement & { credentialless?: boolean }).credentialless = true
      }
    }
    return player
  })
}

export interface YouTubeSkylineState {
  readonly source: ParsedYouTubeLink
  readonly ready: boolean
  readonly playing: boolean
  readonly paused: boolean
  readonly muted: boolean
  readonly blocked: boolean
  readonly currentTime: number
  readonly duration: number
  readonly title: string
  readonly videoId: string
  readonly error: string | null
}

export interface YouTubeSkylineSession {
  readonly state: YouTubeSkylineState
  layout(rect: readonly [number, number, number, number]): void
  pause(): void
  resume(): void
  seek(seconds: number): void
  setMuted(muted: boolean): void
  setVolume(volume: number): void
  /** Silences and pauses immediately while keeping the last frame visible during fade-out. */
  freeze(): void
  destroy(): void
}

export interface YouTubeSkylineCallbacks {
  onUpdate(state: YouTubeSkylineState): void
  onEnded(): void
  onError(message: string): void
}

let styleMounted = false
function ensureStyle(): void {
  if (styleMounted || typeof document === 'undefined') return
  styleMounted = true
  const style = document.createElement('style')
  style.textContent = /* css */ `
    #yt-skyline { position: fixed; pointer-events: none; overflow: hidden; background: #000; }
    #yt-skyline[hidden] { display: none; }
    #yt-skyline iframe, #yt-skyline > div { display: block; width: 100%; height: 100%; border: 0; }

    /* The link field under the lit windows' grid (eggs-lockers.ts). */
    #yt-form { display: grid; gap: 8px; margin-block-start: 10px; }
    #yt-form[hidden] { display: none; }
    #yt-form .yt-desc { margin: 0; font-size: 0.8125rem; line-height: 1.4; color: var(--vx-ink-quiet); }
    #yt-form .yt-form { display: flex; flex-wrap: wrap; gap: 8px; align-items: stretch; margin: 0; }
    #yt-form .yt-input { flex: 1 1 180px; min-inline-size: 0; min-block-size: 40px; padding: 8px 10px; border-radius: 2px; border: 1.5px solid color-mix(in oklab, var(--vx-steel, #5e7292) 65%, transparent); background: rgba(8, 12, 20, 0.72); color: var(--vx-ink, #f2f5f9); font: 400 14px/1.3 var(--vx-mono, ui-monospace, monospace); box-sizing: border-box; user-select: text; -webkit-user-select: text; }
    @media (pointer: coarse) { #yt-form .yt-input { font-size: 16px; min-block-size: 44px; } }
    #yt-form .yt-input:focus-visible { outline: 2px solid var(--vx-focus, #4e9aff); outline-offset: 1px; border-color: var(--vx-focus, #4e9aff); }
    #yt-form .yt-input::placeholder { color: color-mix(in oklab, var(--vx-ink-quiet, #9aa6ba) 72%, transparent); }
    #yt-form .yt-go { flex: none; --vx: 2px; min-block-size: 40px; padding-inline: 14px; }
    @media (pointer: coarse) { #yt-form .yt-go { min-block-size: 44px; } }
    #yt-form .yt-err { margin: 0; font-size: 0.8125rem; line-height: 1.35; color: #ff7b72; }
    #yt-form .yt-err[hidden] { display: none; }
    #yt-form .yt-recents { display: grid; gap: 6px; padding-block-start: 6px; border-block-start: 1px solid color-mix(in oklab, var(--vx-steel, #4e5d75) 45%, transparent); }
    #yt-form .yt-recents[hidden] { display: none; }
    #yt-form .yt-recents-head { display: flex; align-items: center; justify-content: space-between; font: 600 11px/1 var(--vx-font, system-ui); letter-spacing: 0.06em; text-transform: uppercase; color: var(--vx-ink-quiet); }
    #yt-form .yt-clear { border: 0; background: transparent; color: var(--vx-ink-quiet); font: 500 11px/1 var(--vx-font, system-ui); cursor: pointer; padding: 2px 4px; text-decoration: underline; }
    #yt-form .yt-clear:hover { color: var(--vx-ink, #f2f5f9); }
    #yt-form .yt-recent-list { display: grid; gap: 4px; }
    #yt-form .yt-recent-btn { display: flex; align-items: center; gap: 8px; inline-size: 100%; padding: 6px 8px; border: 1px solid color-mix(in oklab, var(--vx-steel, #4e5d75) 40%, transparent); border-radius: 2px; background: rgba(255, 255, 255, 0.05); color: var(--vx-ink, #f2f5f9); font: 500 13px/1.25 var(--vx-font, system-ui); text-align: left; cursor: pointer; }
    #yt-form .yt-recent-btn:hover { background: rgba(255, 255, 255, 0.12); }
    #yt-form .yt-recent-btn span { min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    #yt-form .yt-recent-btn::before { content: '▶'; font-size: 10px; color: #ff5b57; flex: none; }
  `
  document.head.append(style)
}

function errorMessageFor(code: number): string {
  if (code === 100) return 'That YouTube video was not found or is private.'
  if (code === 101 || code === 150) return 'The uploader disabled embedding for this YouTube video.'
  if (code === 2) return 'Invalid YouTube video ID.'
  if (code === 5) return 'YouTube player could not play this video in this browser.'
  return `YouTube playback error (code ${code}).`
}

/** Starts a YouTube video session positioned behind `canvas` inside `#yt-skyline`. */
export function startYouTubeSkyline(
  canvas: HTMLCanvasElement,
  source: ParsedYouTubeLink,
  cb: YouTubeSkylineCallbacks,
): YouTubeSkylineSession {
  ensureStyle()
  let host = document.getElementById('yt-skyline')
  if (!host) {
    host = document.createElement('div')
    host.id = 'yt-skyline'
    host.hidden = true
    host.setAttribute('aria-hidden', 'true')
    canvas.before(host)
  }
  host.hidden = false
  host.replaceChildren()

  let destroyed = false
  let frozen = false
  let player: YouTubePlayerLike | null = null
  let blockTimer = 0
  let pollTimer = 0
  let wantPaused = false
  let wantMuted = false
  let wantVolume = 100
  let state: YouTubeSkylineState = {
    source,
    ready: false,
    playing: false,
    paused: false,
    muted: false,
    blocked: false,
    currentTime: source.startSeconds,
    duration: 0,
    title: source.kind === 'playlist' ? 'YouTube Playlist' : `YouTube (${source.id})`,
    videoId: source.kind === 'video' ? source.id : '',
    error: null,
  }

  const emit = () => { if (!destroyed && !frozen) cb.onUpdate(state) }
  const setState = (patch: Partial<YouTubeSkylineState>) => {
    state = { ...state, ...patch }
    emit()
  }

  const syncMeta = () => {
    if (!player || destroyed) return
    const data = player.getVideoData?.()
    const title = data?.title?.trim() || state.title
    const videoId = data?.video_id?.trim() || state.videoId
    const cur = player.getCurrentTime?.()
    const dur = player.getDuration?.()
    const muted = typeof player.isMuted === 'function' ? player.isMuted() : state.muted
    const nextTime = Number.isFinite(cur) && cur! >= 0 ? cur! : state.currentTime
    const nextDur = Number.isFinite(dur) && dur! > 0 ? dur! : state.duration
    if (title !== state.title || videoId !== state.videoId) {
      saveRecentYouTube({ id: source.id, kind: source.kind, title, url: source.url, shorts: source.shorts })
    }
    if (title !== state.title || videoId !== state.videoId || Math.abs(nextTime - state.currentTime) > 0.1 || Math.abs(nextDur - state.duration) > 0.2 || muted !== state.muted) {
      setState({ title, videoId, currentTime: nextTime, duration: nextDur, muted })
    }
  }

  const layout = (rect: readonly [number, number, number, number]) => {
    if (!host || destroyed) return
    const v = canvas.getBoundingClientRect()
    if (v.width <= 0 || v.height <= 0) return
    const rawW = (rect[2] - rect[0]) * v.width
    const rawH = (rect[3] - rect[1]) * v.height
    const w = Math.max(MIN_TOS_PX, Math.round(rawW))
    const h = Math.max(MIN_TOS_PX, Math.round(rawH))
    const cx = v.left + ((rect[0] + rect[2]) * 0.5) * v.width
    const cy = v.top + ((rect[1] + rect[3]) * 0.5) * v.height
    const left = Math.round(Math.max(0, Math.min(innerWidth - w, cx - w * 0.5)))
    const top = Math.round(Math.max(0, Math.min(innerHeight - h, cy - h * 0.5)))
    host.style.left = `${left}px`
    host.style.top = `${top}px`
    host.style.width = `${w}px`
    host.style.height = `${h}px`
  }

  // Save immediately so even a quick link is remembered; title updates once YouTube reports metadata.
  saveRecentYouTube({ id: source.id, kind: source.kind, title: state.title, url: source.url, shorts: source.shorts })

  void defaultFactory({
    host,
    source,
    onReady: () => {
      if (destroyed || frozen) return
      setState({ ready: true })
      try { player?.setVolume?.(wantVolume) } catch { /* ignore */ }
      if (wantMuted) player?.mute()
      if (!wantPaused) {
        try { player?.playVideo() } catch { /* ignore */ }
        // If browser autoplay policy holds back unmuted playback, fall back to muted + highlight Unmute.
        clearTimeout(blockTimer)
        blockTimer = window.setTimeout(() => {
          if (destroyed || frozen || wantPaused || !player) return
          const ps = player.getPlayerState?.()
          if (ps === undefined || ps === -1 || ps === 5) {
            wantMuted = true
            try { player.mute(); player.playVideo() } catch { /* ignore */ }
            setState({ muted: true, blocked: true })
          }
        }, 1800)
      }
      syncMeta()
      clearInterval(pollTimer)
      pollTimer = window.setInterval(syncMeta, 250)
    },
    onStateChange: (code) => {
      if (destroyed || frozen) return
      if (code === 1) {
        clearTimeout(blockTimer)
        wantPaused = false
        setState({ playing: true, paused: false, error: null })
        syncMeta()
      } else if (code === 2) {
        setState({ playing: false, paused: true })
        syncMeta()
      } else if (code === 3) {
        clearTimeout(blockTimer)
        setState({ playing: false })
      } else if (code === 0) {
        clearTimeout(blockTimer)
        setState({ playing: false, paused: false })
        cb.onEnded()
      }
    },
    onError: (code) => {
      if (destroyed || frozen) return
      clearTimeout(blockTimer)
      const msg = errorMessageFor(code)
      setState({ playing: false, error: msg })
      cb.onError(msg)
    },
  }).then((p) => {
    if (destroyed) { try { p.destroy?.() } catch { /* ignore */ } return }
    player = p
    if (frozen) { try { p.mute(); p.pauseVideo() } catch { /* ignore */ } }
  }, (err: unknown) => {
    if (destroyed || frozen) return
    const msg = err instanceof Error ? err.message : 'Could not start YouTube player.'
    setState({ error: msg })
    cb.onError(msg)
  })

  return {
    get state() { return state },
    layout,
    pause() {
      wantPaused = true
      clearTimeout(blockTimer)
      try { player?.pauseVideo() } catch { /* ignore */ }
      setState({ paused: true, playing: false })
    },
    resume() {
      wantPaused = false
      try { player?.playVideo() } catch { /* ignore */ }
      setState({ paused: false })
    },
    seek(seconds) {
      const clamped = Math.max(0, seconds)
      try { player?.seekTo(clamped, true) } catch { /* ignore */ }
      setState({ currentTime: clamped })
    },
    setMuted(muted) {
      wantMuted = muted
      try {
        if (muted) player?.mute()
        else {
          player?.unMute()
          if (!wantPaused && !state.playing) player?.playVideo()
        }
      } catch { /* ignore */ }
      setState({ muted, blocked: muted ? state.blocked : false })
    },
    setVolume(volume) {
      const clamped = Number.isFinite(volume) ? Math.max(0, Math.min(1, volume)) : 1
      wantVolume = Math.round(clamped * 100)
      try { player?.setVolume?.(wantVolume) } catch { /* ignore */ }
    },
    freeze() {
      frozen = true
      clearTimeout(blockTimer)
      clearInterval(pollTimer)
      try { player?.mute(); player?.pauseVideo() } catch { /* ignore */ }
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      clearTimeout(blockTimer)
      clearInterval(pollTimer)
      try { player?.stopVideo?.(); player?.destroy?.() } catch { /* ignore */ }
      player = null
      if (host) {
        host.replaceChildren()
        host.hidden = true
      }
    },
  }
}

export interface YouTubeForm {
  readonly element: HTMLElement
  /** Shows the field and focuses it: called inside the tap, or a phone raises no keyboard. */
  show(): void
  hide(): void
}

/** The YouTube link field and the recently watched, shown under the lit windows' grid (eggs-lockers.ts `last`). */
export function mountYouTubeForm(onSubmit: (link: ParsedYouTubeLink) => void): YouTubeForm {
  ensureStyle()

  const element = document.createElement('div')
  element.id = 'yt-form'
  element.hidden = true
  element.innerHTML = /* html */ `
    <p class="yt-desc">Paste any YouTube video link to project it across downtown San Francisco.</p>
    <form class="yt-form" novalidate>
      <input class="yt-input" name="url" type="url" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="https://www.youtube.com/watch?v=…" aria-label="YouTube video link">
      <button class="vx-button yt-go" type="submit" data-vx-kind="main">Watch</button>
    </form>
    <p class="yt-err" role="alert" hidden></p>
    <div class="yt-recents" hidden>
      <div class="yt-recents-head"><span>Recent</span><button type="button" class="yt-clear">Clear</button></div>
      <div class="yt-recent-list"></div>
    </div>
  `

  if (new URLSearchParams(location.search).get('kit') !== 'plain') {
    void import(new URL('../kit/src/index.js', import.meta.url).href)
      .then((k: { adopt(root?: Element): void }) => { k.adopt(element) })
      .catch(() => {})
  }

  const form = element.querySelector<HTMLFormElement>('.yt-form')!
  const input = element.querySelector<HTMLInputElement>('.yt-input')!
  const errEl = element.querySelector<HTMLParagraphElement>('.yt-err')!
  const recentsWrap = element.querySelector<HTMLElement>('.yt-recents')!
  const recentList = element.querySelector<HTMLElement>('.yt-recent-list')!
  const clearBtn = element.querySelector<HTMLButtonElement>('.yt-clear')!

  const showError = (msg: string | null) => {
    errEl.textContent = msg ?? ''
    errEl.hidden = !msg
  }

  const refreshRecents = () => {
    const items = loadRecentYouTube()
    recentsWrap.hidden = !items.length
    recentList.replaceChildren(...items.map((item) => {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'yt-recent-btn'
      b.title = item.url
      const span = document.createElement('span')
      span.textContent = item.title
      b.append(span)
      b.addEventListener('click', () => {
        const parsed = parseYouTubeLink(item.url, { allowBareId: true })
        if (!parsed) return
        showError(null)
        onSubmit(parsed)
      })
      return b
    }))
  }

  clearBtn.addEventListener('click', () => {
    clearRecentYouTube()
    refreshRecents()
  })

  form.addEventListener('submit', (e) => {
    e.preventDefault()
    const parsed = parseYouTubeLink(input.value, { allowBareId: true })
    if (!parsed) {
      showError('Paste a valid YouTube link (youtube.com/watch?v=…, youtu.be/…, or Shorts).')
      input.focus()
      return
    }
    showError(null)
    input.value = ''
    onSubmit(parsed)
  })

  input.addEventListener('input', () => { if (!errEl.hidden) showError(null) })

  // Prevent keyboard shortcuts in the realm from firing while typing inside the URL box.
  element.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') e.stopPropagation()
  })

  return {
    element,
    show() {
      showError(null)
      refreshRecents()
      element.hidden = false
      input.focus({ preventScroll: true })
      element.scrollIntoView({ block: 'nearest' })
    },
    hide() { element.hidden = true },
  }
}

// ── Compact 2x2 Quadrant RGB Radiance Extraction for Skyline Video Area Lights & GI (#601) ─────────────────────

export const SKYLINE_QUADRANT_COUNT = 4
/** Byte size of GPU `SkylineRadiance` buffer: 4 quadrant vec4f + 1 average vec4f = 80 bytes. */
export const SKYLINE_RADIANCE_BYTES = 80

/** Linear HDR RGB radiance extracted from the 4 quadrants (TL, TR, BL, BR) + average of an active skyline video. */
export interface SkylineQuadrantRadiance {
  /** 4 quadrants × linear HDR RGB `[tlR, tlG, tlB, trR, trG, trB, blR, blG, blB, brR, brG, brB]` (length 12). */
  readonly quadrants: Float32Array<ArrayBuffer>
  /** Overall average linear HDR RGB `[r, g, b]` (length 3). */
  readonly average: Float32Array<ArrayBuffer>
  /** True while a video/skyline source is contributing non-zero radiance. */
  readonly active: boolean
  /** Overall linear luminance `dot(avg, rec709)`. */
  readonly luminance: number
  /** Monotonic counter incremented on every sample update. */
  readonly generation: number
}

/** World-space placement of a skyscraper video facade (units: Voxelwright cells, 10 cells = 1 m). */
export interface SkylineScreenPlacement {
  /** Center of the projected facade area in world cells. */
  readonly center: readonly [number, number, number]
  /** Unit vector pointing right across the screen face. */
  readonly right: readonly [number, number, number]
  /** Unit vector pointing up along the screen face. */
  readonly up: readonly [number, number, number]
  /** Unit outward facade normal pointing toward downtown streets / viewer. */
  readonly normal: readonly [number, number, number]
  /** Half-width of the screen in world cells. */
  readonly halfWidth: number
  /** Half-height of the screen in world cells. */
  readonly halfHeight: number
  /** Optional illumination reach radius in world cells (defaults to `max(halfWidth, halfHeight) * 4.5`). */
  readonly reach?: number
  /** Optional forward push (cells along normal) to clear wall voxels (default `6.0`). */
  readonly forwardOffset?: number
}

/** Mutable zero-GC area-light descriptor produced for each video quadrant. */
export interface SkylineAreaLight {
  px: number
  py: number
  pz: number
  dx: number
  dy: number
  dz: number
  upX: number
  upY: number
  upZ: number
  r: number
  g: number
  b: number
  radius: number
  cosOuter: number
  cosInner: number
  aspect: number
}

export interface SkylineRadianceSamplerOptions {
  /** Temporal exponential smoothing rate in 1/s (default `7.5`, rate-independent via `1 - exp(-k * dt)`). */
  readonly smoothRate?: number
  /** Chroma saturation lift applied in linear space so video washes stay vivid on dark streets (default `1.28`). */
  readonly chromaBoost?: number
  /** Overall linear HDR radiance gain applied after sRGB decoding (default `1.8`). */
  readonly hdrGain?: number
}

export interface SkylineRadianceSampler {
  readonly current: SkylineQuadrantRadiance
  /** Samples a `<video>`, `HTMLCanvasElement`, `OffscreenCanvas`, or `ImageBitmap` into 4 linear HDR quadrants (zero-GC). */
  sampleVideo(
    source: CanvasImageSource,
    dtSec?: number,
    rect?: readonly [number, number, number, number],
  ): SkylineQuadrantRadiance
  /** Samples a raw RGBA8 pixel buffer (width × height × 4) into 4 linear HDR quadrants (works without DOM). */
  samplePixels(
    rgba: Uint8Array | Uint8ClampedArray,
    width: number,
    height: number,
    dtSec?: number,
    rect?: readonly [number, number, number, number],
  ): SkylineQuadrantRadiance
  /**
   * Generates a smooth, deterministic videoId-seeded cinema ambient wash when YouTube is running
   * inside a cross-origin IFrame portal where raw video pixels cannot be read directly.
   */
  sampleIframeFallback(
    state: Pick<YouTubeSkylineState, 'videoId' | 'playing' | 'paused'>,
    timeSec: number,
    dtSec?: number,
  ): SkylineQuadrantRadiance
  /** Smoothly decays active radiance toward zero when video playback fades out. */
  decay(dtSec: number): SkylineQuadrantRadiance
  /** Immediately resets all quadrant radiance to zero. */
  reset(): void
}

/** WGSL struct definition matching `GpuSkylineRadianceExtractor.radianceBuffer` (80 bytes). */
export const SKYLINE_RADIANCE_WGSL = /* wgsl */ `
struct SkylineRadiance {
  // Linear HDR RGB for top-left quadrant, w = luminance
  tl: vec4f,
  // Linear HDR RGB for top-right quadrant, w = luminance
  tr: vec4f,
  // Linear HDR RGB for bottom-left quadrant, w = luminance
  bl: vec4f,
  // Linear HDR RGB for bottom-right quadrant, w = luminance
  br: vec4f,
  // Overall linear HDR average RGB, w = active luminance
  avg: vec4f,
}
`

export function skylineRadianceBinding(group = 1, binding = 4): string {
  return `@group(${group}) @binding(${binding}) var<uniform> skylineRadiance: SkylineRadiance;\n`
}

const SRGB_TO_LIN = new Float32Array(256)
for (let i = 0; i < 256; i++) {
  SRGB_TO_LIN[i] = Math.pow(i / 255, 2.2)
}

function luma709(r: number, g: number, b: number): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function hashVideoId(id: string): number {
  let h = 2166136261 >>> 0
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i)
    h = Math.imul(h, 16777619) >>> 0
  }
  return h >>> 0
}

/**
 * Zero-GC CPU / `OffscreenCanvas` 2x2 quadrant linear HDR radiance sampler for skyscraper videos.
 */
export function createSkylineRadianceSampler(
  options: SkylineRadianceSamplerOptions = {},
): SkylineRadianceSampler {
  const smoothRate = Math.max(0.5, options.smoothRate ?? 7.5)
  const chromaBoost = Math.max(0.5, Math.min(2.5, options.chromaBoost ?? 1.28))
  const hdrGain = Math.max(0.1, options.hdrGain ?? 1.8)

  const SW = 16
  const SH = 8
  let sampleCanvas: OffscreenCanvas | null = null
  let sampleCtx: OffscreenCanvasRenderingContext2D | null = null

  const targetQuads = new Float32Array(new ArrayBuffer(SKYLINE_QUADRANT_COUNT * 3 * 4))
  const quadrants = new Float32Array(new ArrayBuffer(SKYLINE_QUADRANT_COUNT * 3 * 4))
  const average = new Float32Array(new ArrayBuffer(3 * 4))
  let active = false
  let luminance = 0
  let generation = 0
  let initialized = false

  const snapshot: SkylineQuadrantRadiance = {
    quadrants,
    average,
    get active() { return active },
    get luminance() { return luminance },
    get generation() { return generation },
  }

  function blendTargets(dtSec: number): SkylineQuadrantRadiance {
    const alpha = !initialized || dtSec <= 0 ? 1 : 1 - Math.exp(-smoothRate * Math.min(dtSec, 0.25))
    initialized = true
    let avgR = 0, avgG = 0, avgB = 0
    for (let q = 0; q < SKYLINE_QUADRANT_COUNT; q++) {
      const o = q * 3
      const tr = targetQuads[o]
      const tg = targetQuads[o + 1]
      const tb = targetQuads[o + 2]
      const lum = luma709(tr, tg, tb)
      const br = Math.max(0, lum + (tr - lum) * chromaBoost) * hdrGain
      const bg = Math.max(0, lum + (tg - lum) * chromaBoost) * hdrGain
      const bb = Math.max(0, lum + (tb - lum) * chromaBoost) * hdrGain
      const nr = quadrants[o] + (br - quadrants[o]) * alpha
      const ng = quadrants[o + 1] + (bg - quadrants[o + 1]) * alpha
      const nb = quadrants[o + 2] + (bb - quadrants[o + 2]) * alpha
      quadrants[o] = nr
      quadrants[o + 1] = ng
      quadrants[o + 2] = nb
      avgR += nr; avgG += ng; avgB += nb
    }
    average[0] = avgR * 0.25
    average[1] = avgG * 0.25
    average[2] = avgB * 0.25
    luminance = luma709(average[0], average[1], average[2])
    active = luminance > 1e-4
    generation++
    return snapshot
  }

  function samplePixels(
    rgba: Uint8Array | Uint8ClampedArray,
    width: number,
    height: number,
    dtSec = 1 / 60,
    rect: readonly [number, number, number, number] = [0, 0, 1, 1],
  ): SkylineQuadrantRadiance {
    if (width <= 0 || height <= 0 || rgba.length < width * height * 4) return snapshot
    const x0 = Math.max(0, Math.min(width - 1, Math.floor(rect[0] * width)))
    const y0 = Math.max(0, Math.min(height - 1, Math.floor(rect[1] * height)))
    const x1 = Math.max(x0 + 1, Math.min(width, Math.ceil(rect[2] * width)))
    const y1 = Math.max(y0 + 1, Math.min(height, Math.ceil(rect[3] * height)))
    const xm = (x0 + x1) >>> 1
    const ym = (y0 + y1) >>> 1

    targetQuads.fill(0)
    let c0 = 0, c1 = 0, c2 = 0, c3 = 0
    for (let y = y0; y < y1; y++) {
      const qRow = y < ym ? 0 : 2
      const rowOff = y * width * 4
      for (let x = x0; x < x1; x++) {
        const p = rowOff + x * 4
        const r = SRGB_TO_LIN[rgba[p]]
        const g = SRGB_TO_LIN[rgba[p + 1]]
        const b = SRGB_TO_LIN[rgba[p + 2]]
        const q = qRow + (x < xm ? 0 : 1)
        const qo = q * 3
        targetQuads[qo] += r
        targetQuads[qo + 1] += g
        targetQuads[qo + 2] += b
        if (q === 0) c0++
        else if (q === 1) c1++
        else if (q === 2) c2++
        else c3++
      }
    }
    const counts0 = c0 || 1, counts1 = c1 || 1, counts2 = c2 || 1, counts3 = c3 || 1
    targetQuads[0] /= counts0; targetQuads[1] /= counts0; targetQuads[2] /= counts0
    targetQuads[3] /= counts1; targetQuads[4] /= counts1; targetQuads[5] /= counts1
    targetQuads[6] /= counts2; targetQuads[7] /= counts2; targetQuads[8] /= counts2
    targetQuads[9] /= counts3; targetQuads[10] /= counts3; targetQuads[11] /= counts3
    return blendTargets(dtSec)
  }

  return {
    current: snapshot,
    samplePixels,
    sampleVideo(source, dtSec = 1 / 60, rect = [0, 0, 1, 1]) {
      if (typeof OffscreenCanvas === 'undefined') return snapshot
      if (!sampleCanvas) {
        sampleCanvas = new OffscreenCanvas(SW, SH)
        sampleCtx = sampleCanvas.getContext('2d', { alpha: false, willReadFrequently: true })
        if (sampleCtx) sampleCtx.imageSmoothingQuality = 'low'
      }
      if (!sampleCtx) return snapshot
      try {
        sampleCtx.drawImage(source, 0, 0, SW, SH)
        const data = sampleCtx.getImageData(0, 0, SW, SH).data
        return samplePixels(data, SW, SH, dtSec, rect)
      } catch {
        // Cross-origin tainted media cannot be read back; keep last valid sample.
        return snapshot
      }
    },
    sampleIframeFallback(state, timeSec, dtSec = 1 / 60) {
      if (!state.playing && state.paused) {
        return blendTargets(0)
      }
      const seed = hashVideoId(state.videoId || 'skyline')
      const baseHue = (seed & 0xfff) / 4096
      for (let q = 0; q < SKYLINE_QUADRANT_COUNT; q++) {
        const phase = timeSec * (0.45 + q * 0.13) + ((seed >>> (q * 5)) & 31) * 0.37
        const wave = 0.55 + 0.35 * Math.sin(phase) * Math.cos(phase * 0.63 + q)
        const h = (baseHue + q * 0.16 + 0.08 * Math.sin(timeSec * 0.22 + q)) * Math.PI * 2
        const r = Math.max(0.06, (0.48 + 0.42 * Math.cos(h)) * wave)
        const g = Math.max(0.06, (0.44 + 0.38 * Math.cos(h - 2.094)) * wave)
        const b = Math.max(0.08, (0.52 + 0.40 * Math.cos(h + 2.094)) * wave)
        const o = q * 3
        targetQuads[o] = r * r
        targetQuads[o + 1] = g * g
        targetQuads[o + 2] = b * b
      }
      return blendTargets(dtSec)
    },
    decay(dtSec) {
      targetQuads.fill(0)
      return blendTargets(dtSec)
    },
    reset() {
      targetQuads.fill(0)
      quadrants.fill(0)
      average.fill(0)
      active = false
      luminance = 0
      initialized = false
      generation++
    },
  }
}

/**
 * Projects 2x2 skyline video quadrant radiance into up to 4 oriented world-space area lights
 * ready to feed into `ClusteredLights` or `WorldVoxelizer` (zero per-frame allocations when `out` is reused).
 */
export function projectSkylineQuadrantLights(
  radiance: SkylineQuadrantRadiance,
  placement: SkylineScreenPlacement,
  gain = 1.0,
  out: SkylineAreaLight[] = [],
): number {
  if (!radiance.active || gain <= 0) return 0
  const [cx, cy, cz] = placement.center
  const [rx, ry, rz] = placement.right
  const [ux, uy, uz] = placement.up
  const [nx, ny, nz] = placement.normal
  const hw = Math.max(1, placement.halfWidth)
  const hh = Math.max(1, placement.halfHeight)
  const push = placement.forwardOffset ?? 6.0
  const reach = placement.reach ?? Math.max(hw, hh) * 4.5
  const aspect = Math.max(0.25, Math.min(4.0, hw / hh))

  // Quadrant offsets: TL (-0.5, +0.5), TR (+0.5, +0.5), BL (-0.5, -0.5), BR (+0.5, -0.5).
  let count = 0
  for (let q = 0; q < SKYLINE_QUADRANT_COUNT; q++) {
    const qo = q * 3
    const r = radiance.quadrants[qo] * gain
    const g = radiance.quadrants[qo + 1] * gain
    const b = radiance.quadrants[qo + 2] * gain
    if (luma709(r, g, b) < 1e-4) continue

    const sx = (q & 1) === 0 ? -0.5 * hw : 0.5 * hw
    const sy = q < 2 ? 0.5 * hh : -0.5 * hh
    let item = out[count]
    if (!item) {
      item = {
        px: 0, py: 0, pz: 0,
        dx: 0, dy: 0, dz: 1,
        upX: 0, upY: 1, upZ: 0,
        r: 0, g: 0, b: 0,
        radius: reach,
        cosOuter: -0.15,
        cosInner: 0.62,
        aspect,
      }
      out[count] = item
    }
    item.px = cx + rx * sx + ux * sy + nx * push
    item.py = cy + ry * sx + uy * sy + ny * push
    item.pz = cz + rz * sx + uz * sy + nz * push
    item.dx = nx
    item.dy = ny
    item.dz = nz
    item.upX = ux
    item.upY = uy
    item.upZ = uz
    item.r = r
    item.g = g
    item.b = b
    item.radius = reach
    item.cosOuter = -0.15
    item.cosInner = 0.62
    item.aspect = aspect
    count++
  }
  return count
}

const GPU_EXTRACT_PARAMS_BYTES = 32

const GPU_EXTRACT_WGSL = /* wgsl */ `
${SKYLINE_RADIANCE_WGSL}

struct ExtractParams {
  // u0, v0, u1, v1 normalized active video rect inside source texture
  rect: vec4f,
  // x: temporalAlpha (0..1), y: chromaBoost, z: hdrGain, w: activeFlag (0 or 1)
  settings: vec4f,
}

@group(0) @binding(0) var<uniform> params: ExtractParams;
@group(0) @binding(1) var srcTex: texture_2d<f32>;
@group(0) @binding(2) var srcSamp: sampler;
@group(0) @binding(3) var<storage, read_write> outRad: SkylineRadiance;

// 128 workgroup sample slots (16x8 = 2,048 B shared memory; zero local dynamic arrays).
var<workgroup> quadAccum: array<vec4f, 128>;

fn boostAndBlendQuad(sumRgb: vec3f, prevRgb: vec3f, alpha: f32, chroma: f32, gain: f32) -> vec4f {
  let avg = sumRgb * (1.0 / 32.0);
  let lum = dot(avg, vec3f(0.2126, 0.7152, 0.0722));
  let boosted = max(vec3f(lum) + (avg - vec3f(lum)) * chroma, vec3f(0.0)) * gain;
  let rgb = mix(prevRgb, boosted, alpha);
  return vec4f(rgb, dot(rgb, vec3f(0.2126, 0.7152, 0.0722)));
}

@compute @workgroup_size(16, 8, 1)
fn cs_extract_skyline_quadrants(
  @builtin(local_invocation_id) lid: vec3u,
  @builtin(local_invocation_index) lidx: u32,
) {
  let uFrac = (f32(lid.x) + 0.5) / 16.0;
  let vFrac = (f32(lid.y) + 0.5) / 8.0;
  let uv = vec2f(
    mix(params.rect.x, params.rect.z, uFrac),
    mix(params.rect.y, params.rect.w, vFrac),
  );

  var lin = vec3f(0.0);
  if (params.settings.w > 0.5) {
    let raw = textureSampleLevel(srcTex, srcSamp, clamp(uv, vec2f(0.0), vec2f(1.0)), 0.0).rgb;
    lin = pow(max(raw, vec3f(0.0)), vec3f(2.2));
  }
  quadAccum[lid.y * 16u + lid.x] = vec4f(lin, 1.0);
  workgroupBarrier();

  if (lidx == 0u) {
    var sTL = vec3f(0.0);
    var sTR = vec3f(0.0);
    var sBL = vec3f(0.0);
    var sBR = vec3f(0.0);
    for (var y = 0u; y < 4u; y++) {
      let topRow = y * 16u;
      let botRow = (y + 4u) * 16u;
      for (var x = 0u; x < 8u; x++) {
        sTL += quadAccum[topRow + x].rgb;
        sTR += quadAccum[topRow + x + 8u].rgb;
        sBL += quadAccum[botRow + x].rgb;
        sBR += quadAccum[botRow + x + 8u].rgb;
      }
    }

    let alpha = clamp(params.settings.x, 0.0, 1.0);
    let chroma = params.settings.y;
    let gain = params.settings.z;

    let tl = boostAndBlendQuad(sTL, outRad.tl.rgb, alpha, chroma, gain);
    let tr = boostAndBlendQuad(sTR, outRad.tr.rgb, alpha, chroma, gain);
    let bl = boostAndBlendQuad(sBL, outRad.bl.rgb, alpha, chroma, gain);
    let br = boostAndBlendQuad(sBR, outRad.br.rgb, alpha, chroma, gain);
    let avgRgb = (tl.rgb + tr.rgb + bl.rgb + br.rgb) * 0.25;
    let avgL = dot(avgRgb, vec3f(0.2126, 0.7152, 0.0722));

    outRad.tl = tl;
    outRad.tr = tr;
    outRad.bl = bl;
    outRad.br = br;
    outRad.avg = vec4f(avgRgb, avgL);
  }
}
`

export interface GpuSkylineRadianceExtractor {
  /** Persistent 80-byte GPU buffer holding `SkylineRadiance` (usable as uniform or read-only storage). */
  readonly radianceBuffer: GPUBuffer
  /** Latest non-blocking async CPU readback snapshot (zero-GC). */
  readonly current: SkylineQuadrantRadiance
  /**
   * Dispatches the 1-workgroup GPU quadrant reduction over `sourceView` (`rgba8unorm` / `rgba16float`)
   * and optionally stages an async readback copy when no prior readback is in flight.
   */
  extract(
    encoder: GPUCommandEncoder,
    sourceView: GPUTextureView,
    opts?: {
      readonly rect?: readonly [number, number, number, number]
      readonly dtSec?: number
      readonly active?: boolean
      readonly readback?: boolean
    },
  ): void
  /** Initiates non-blocking `mapAsync` on the staged readback buffer (call after `queue.submit`). */
  pollReadback(): void
  /** Resets GPU buffer and CPU snapshot to zero. */
  reset(): void
  destroy(): void
}

/**
 * Creates a zero-stall GPU compute 2x2 quadrant radiance extractor for live skyscraper video textures
 * (such as `march.ts`'s `screenTexture`).
 */
export async function createGpuSkylineRadianceExtractor(
  device: GPUDevice,
  options: SkylineRadianceSamplerOptions = {},
): Promise<GpuSkylineRadianceExtractor> {
  const smoothRate = Math.max(0.5, options.smoothRate ?? 7.5)
  const chromaBoost = Math.max(0.5, Math.min(2.5, options.chromaBoost ?? 1.28))
  const hdrGain = Math.max(0.1, options.hdrGain ?? 1.8)

  const mod = await shader(device, 'youtube-skyline-radiance', GPU_EXTRACT_WGSL)
  const layout = device.createBindGroupLayout({
    label: 'skyline-radiance-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
    ],
  })
  const pipeline = await createComputePipelineAsync(device, {
    label: 'skyline-radiance-extract',
    layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
    compute: { module: mod, entryPoint: 'cs_extract_skyline_quadrants' },
  }, { warmPhase: 'lazy' })

  const paramsBuffer = device.createBuffer({
    label: 'skyline-radiance-params',
    size: GPU_EXTRACT_PARAMS_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const radianceBuffer = device.createBuffer({
    label: 'skyline-radiance-out',
    size: SKYLINE_RADIANCE_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
  })
  const readbackBuffer = device.createBuffer({
    label: 'skyline-radiance-readback',
    size: SKYLINE_RADIANCE_BYTES,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  })
  const sampler = device.createSampler({
    label: 'skyline-radiance-sampler',
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
  })

  const paramsRaw = new ArrayBuffer(GPU_EXTRACT_PARAMS_BYTES)
  const paramsF32 = new Float32Array(paramsRaw)
  const zeroRad = new Float32Array(new ArrayBuffer(SKYLINE_RADIANCE_BYTES))

  const quadrants = new Float32Array(new ArrayBuffer(SKYLINE_QUADRANT_COUNT * 3 * 4))
  const average = new Float32Array(new ArrayBuffer(3 * 4))
  let active = false
  let luminance = 0
  let generation = 0
  let initialized = false
  let destroyed = false
  let readbackStaged = false
  let readbackMapping = false
  let cachedView: GPUTextureView | null = null
  let cachedBg: GPUBindGroup | null = null

  const snapshot: SkylineQuadrantRadiance = {
    quadrants,
    average,
    get active() { return active },
    get luminance() { return luminance },
    get generation() { return generation },
  }

  return {
    radianceBuffer,
    current: snapshot,

    extract(encoder, sourceView, opts) {
      if (destroyed) return
      const rect = opts?.rect ?? [0, 0, 1, 1]
      const dtSec = opts?.dtSec ?? 1 / 60
      const isOn = opts?.active ?? true
      const alpha = !initialized || dtSec <= 0 ? 1 : 1 - Math.exp(-smoothRate * Math.min(dtSec, 0.25))
      initialized = true

      paramsF32[0] = rect[0]
      paramsF32[1] = rect[1]
      paramsF32[2] = rect[2]
      paramsF32[3] = rect[3]
      paramsF32[4] = alpha
      paramsF32[5] = chromaBoost
      paramsF32[6] = hdrGain
      paramsF32[7] = isOn ? 1 : 0
      device.queue.writeBuffer(paramsBuffer, 0, paramsRaw)

      if (cachedView !== sourceView || !cachedBg) {
        cachedView = sourceView
        cachedBg = device.createBindGroup({
          label: 'skyline-radiance-bg',
          layout,
          entries: [
            { binding: 0, resource: { buffer: paramsBuffer } },
            { binding: 1, resource: sourceView },
            { binding: 2, resource: sampler },
            { binding: 3, resource: { buffer: radianceBuffer } },
          ],
        })
      }

      const pass = encoder.beginComputePass({ label: 'skyline-radiance-extract' })
      pass.setPipeline(pipeline)
      pass.setBindGroup(0, cachedBg)
      pass.dispatchWorkgroups(1, 1, 1)
      pass.end()

      if ((opts?.readback ?? true) && !readbackMapping) {
        encoder.copyBufferToBuffer(radianceBuffer, 0, readbackBuffer, 0, SKYLINE_RADIANCE_BYTES)
        readbackStaged = true
      }
    },

    pollReadback() {
      if (destroyed || !readbackStaged || readbackMapping) return
      readbackStaged = false
      readbackMapping = true
      readbackBuffer.mapAsync(GPUMapMode.READ).then(() => {
        if (destroyed) {
          try { readbackBuffer.unmap() } catch { /* device already destroyed */ }
          readbackMapping = false
          return
        }
        try {
          const data = new Float32Array(readbackBuffer.getMappedRange())
          for (let q = 0; q < SKYLINE_QUADRANT_COUNT; q++) {
            const s = q * 4
            const d = q * 3
            quadrants[d] = data[s]
            quadrants[d + 1] = data[s + 1]
            quadrants[d + 2] = data[s + 2]
          }
          average[0] = data[16]
          average[1] = data[17]
          average[2] = data[18]
          luminance = data[19]
          active = luminance > 1e-4
          generation++
        } finally {
          try { readbackBuffer.unmap() } catch { /* ignore on device loss */ }
          readbackMapping = false
        }
      }, () => {
        readbackMapping = false
      })
    },

    reset() {
      if (destroyed) return
      device.queue.writeBuffer(radianceBuffer, 0, zeroRad)
      quadrants.fill(0)
      average.fill(0)
      active = false
      luminance = 0
      initialized = false
      generation++
    },

    destroy() {
      if (destroyed) return
      destroyed = true
      paramsBuffer.destroy()
      radianceBuffer.destroy()
      readbackBuffer.destroy()
    },
  }
}
