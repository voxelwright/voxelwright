// Watch any YouTube video on the San Francisco skyline's skyscraper windows (eggs.ts, first.ts, far.ts, glow.ts).
//
// Uses the official YouTube IFrame Player API (`https://www.youtube.com/iframe_api`), loaded strictly on user action
// (never at startup), mounted inside `#yt-skyline` directly behind the WebGPU canvas and sized to the exact `videoRect`
// bounds (minimum 200x200 px per YouTube ToS). While active, the WebGPU canvas switches to `alphaMode: 'premultiplied'`
// and punches alpha holes strictly through skyscraper window panes (`far.ts`, `march-shade.ts`, `glow.ts`), keeping
// mullions, walls, foreground roofs, billboards, sky and HUD 100% opaque.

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

/** Reads recently watched skyscraper YouTube items from localStorage (best-effort). */
export function loadRecentYouTube(): RecentYouTubeItem[] {
  try {
    const raw = localStorage.getItem(RECENT_KEY)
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
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(next)) } catch { /* ignore private mode */ }
  return next
}

export function clearRecentYouTube(): void {
  try { localStorage.removeItem(RECENT_KEY) } catch { /* ignore */ }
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
 * - `?yt_egg=https://...` or `http://127.0.0.1:...` overrides the endpoint
 * - Automated headless browsers (`navigator.webdriver`) skip external network fetches unless `?yt_egg=` is explicitly given
 */
export function ytEggBase(): string | null {
  try {
    const param = new URLSearchParams(location.search).get('yt_egg')?.trim()
    if (param === '0' || param === 'off' || param === 'false') return null
    if (param && /^https?:\/\/[^/\s]+/i.test(param)) return param.replace(/\/+$/, '')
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

    /* Main-page slim voxel key in #first .corner beside the lit-windows lockers button. */
    .yt-watch { --vx: 3px; --vx-key-size: var(--vx-key-small); opacity: 0.9; gap: 7px; }
    .yt-watch:is(:hover, :focus-visible, [aria-expanded="true"]) { opacity: 1; }
    .yt-watch .yt-pip { display: inline-grid; place-items: center; inline-size: 16px; block-size: 12px; border-radius: 2px; background: #e62117; flex: none; box-shadow: inset 0 0 0 1px rgb(0 0 0 / 0.35); }
    .yt-watch .yt-pip::after { content: ''; border-style: solid; border-width: 3px 0 3px 5px; border-color: transparent transparent transparent #fff; margin-inline-start: 1px; }

    /* Popover card for entering any YouTube video link on the main page. */
    #yt-cast { --vx: 3px; inline-size: min(calc(var(--vx) * 118), calc(100vw - 24px)); background: rgba(15, 21, 32, 0.88); backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px); }
    #yt-cast .yt-desc { margin: 0; font-size: 0.8125rem; line-height: 1.4; color: var(--vx-ink-quiet); }
    #yt-cast .yt-form { display: flex; flex-wrap: wrap; gap: 8px; align-items: stretch; }
    #yt-cast .yt-input { flex: 1 1 180px; min-inline-size: 0; min-block-size: 40px; padding: 8px 10px; border-radius: 2px; border: 1.5px solid color-mix(in oklab, var(--vx-steel, #5e7292) 65%, transparent); background: rgba(8, 12, 20, 0.72); color: var(--vx-ink, #f2f5f9); font: 400 14px/1.3 var(--vx-mono, ui-monospace, monospace); box-sizing: border-box; user-select: text; -webkit-user-select: text; }
    @media (pointer: coarse) { #yt-cast .yt-input { font-size: 16px; min-block-size: 44px; } }
    #yt-cast .yt-input:focus-visible { outline: 2px solid var(--vx-focus, #4e9aff); outline-offset: 1px; border-color: var(--vx-focus, #4e9aff); }
    #yt-cast .yt-input::placeholder { color: color-mix(in oklab, var(--vx-ink-quiet, #9aa6ba) 72%, transparent); }
    #yt-cast .yt-go { flex: none; --vx: 2px; min-block-size: 40px; padding-inline: 14px; }
    @media (pointer: coarse) { #yt-cast .yt-go { min-block-size: 44px; } }
    #yt-cast .yt-err { margin: 0; font-size: 0.8125rem; line-height: 1.35; color: #ff7b72; }
    #yt-cast .yt-err[hidden] { display: none; }
    #yt-cast .yt-recents { display: grid; gap: 6px; padding-block-start: 6px; border-block-start: 1px solid color-mix(in oklab, var(--vx-steel, #4e5d75) 45%, transparent); }
    #yt-cast .yt-recents[hidden] { display: none; }
    #yt-cast .yt-recents-head { display: flex; align-items: center; justify-content: space-between; font: 600 11px/1 var(--vx-font, system-ui); letter-spacing: 0.06em; text-transform: uppercase; color: var(--vx-ink-quiet); }
    #yt-cast .yt-clear { border: 0; background: transparent; color: var(--vx-ink-quiet); font: 500 11px/1 var(--vx-font, system-ui); cursor: pointer; padding: 2px 4px; text-decoration: underline; }
    #yt-cast .yt-clear:hover { color: var(--vx-ink, #f2f5f9); }
    #yt-cast .yt-recent-list { display: grid; gap: 4px; }
    #yt-cast .yt-recent-btn { display: flex; align-items: center; gap: 8px; inline-size: 100%; padding: 6px 8px; border: 1px solid color-mix(in oklab, var(--vx-steel, #4e5d75) 40%, transparent); border-radius: 2px; background: rgba(255, 255, 255, 0.05); color: var(--vx-ink, #f2f5f9); font: 500 13px/1.25 var(--vx-font, system-ui); text-align: left; cursor: pointer; }
    #yt-cast .yt-recent-btn:hover { background: rgba(255, 255, 255, 0.12); }
    #yt-cast .yt-recent-btn span { min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    #yt-cast .yt-recent-btn::before { content: '▶'; font-size: 10px; color: #ff5b57; flex: none; }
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

export interface WatchUiOptions {
  readonly layer: HTMLElement
  readonly corner: HTMLElement | null
  readonly still: () => boolean
  readonly onSubmit: (link: ParsedYouTubeLink) => void
}

export interface WatchUi {
  open(): void
  frame(): void
  refreshRecents(): void
}

/** Mounts the main-page "YouTube" slim voxel key in `#first .corner` and its `#yt-cast` link popover. */
export function mountYouTubeWatchUi(o: WatchUiOptions): WatchUi {
  ensureStyle()

  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = 'vx-button yt-watch'
  btn.setAttribute('popovertarget', 'yt-cast')
  btn.setAttribute('aria-label', 'Watch a YouTube video on the skyscrapers')
  btn.title = 'Watch a YouTube video on the skyscrapers'
  btn.innerHTML = '<i class="yt-pip" aria-hidden="true"></i><span>YouTube</span>'
  btn.hidden = !o.still()

  const card = document.createElement('div')
  card.id = 'yt-cast'
  card.className = 'vx-popover'
  card.popover = 'auto'
  card.setAttribute('aria-label', 'Watch YouTube on the skyscrapers')
  card.innerHTML = /* html */ `
    <h3>Watch on the skyscrapers</h3>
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
  ;(o.corner ?? o.layer).append(btn)
  o.layer.append(card)

  if (new URLSearchParams(location.search).get('kit') !== 'plain') {
    void import(new URL('../kit/src/index.js', import.meta.url).href)
      .then((k: { adopt(root?: Element): void }) => { k.adopt(btn); k.adopt(card) })
      .catch(() => {})
  }

  const form = card.querySelector<HTMLFormElement>('.yt-form')!
  const input = card.querySelector<HTMLInputElement>('.yt-input')!
  const errEl = card.querySelector<HTMLParagraphElement>('.yt-err')!
  const recentsWrap = card.querySelector<HTMLElement>('.yt-recents')!
  const recentList = card.querySelector<HTMLElement>('.yt-recent-list')!
  const clearBtn = card.querySelector<HTMLButtonElement>('.yt-clear')!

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
        card.hidePopover()
        o.onSubmit(parsed)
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
    card.hidePopover()
    o.onSubmit(parsed)
  })

  input.addEventListener('input', () => { if (!errEl.hidden) showError(null) })

  card.addEventListener('toggle', (e) => {
    const open = (e as ToggleEvent).newState === 'open'
    if (open) {
      showError(null)
      refreshRecents()
      queueMicrotask(() => input.focus())
    }
  })

  // Prevent keyboard shortcuts in the realm from firing while typing inside the URL box.
  card.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') e.stopPropagation()
  })

  return {
    open() {
      refreshRecents()
      try { card.showPopover() } catch { /* already open */ }
    },
    frame() {
      const show = o.still()
      if (btn.hidden === show) btn.hidden = !show
    },
    refreshRecents,
  }
}
