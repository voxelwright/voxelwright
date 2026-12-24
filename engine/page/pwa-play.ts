import { FREE, OWN, YIELDED } from './keys.ts'
import { MASTER, phraseAt } from './local.ts'
// Installed & fullscreen game controls. Serialize requests so a late grant after pause cannot release a newer lock.
type Lock = { lock(): Promise<void>; unlock(): void }

/**
 * Physical keys locked via the W3C Keyboard Lock API while playing in an installed PWA or JS-initiated fullscreen
 * session, so browser-reserved shortcuts like Ctrl+W, Ctrl+T, Ctrl+N, Ctrl+R, Ctrl+Tab, and Ctrl+1..9 reach the game
 * instead of closing/switching tabs. Excludes `KeyI` so DevTools (`Ctrl+Shift+I`) remains reachable.
 */
export const PLAY_LOCK_KEYS: readonly string[] = [
  'Escape',
  'Tab',
  ...Object.keys(OWN),
  ...Object.keys(YIELDED).filter((code) => code !== 'KeyI'),
  ...FREE,
  'Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5', 'Digit6', 'Digit7', 'Digit8', 'Digit9',
]
export function playLock(api?: Lock) {
  let wanted = false, pending = false, held = false
  async function sync() {
    if (!api || pending || wanted === held) return
    if (!wanted) {
      held = false
      try { api.unlock() } catch { /* already released by the browser */ }
      return
    }
    pending = true
    try { await api.lock(); held = true } catch { /* unsupported or permission denied; retry on next entry */ }
    pending = false
    if (!wanted) void sync()
  }
  return (on: boolean) => {
    if (on === wanted) return
    wanted = on
    void sync()
  }
}

export function playControls(installed: boolean, mobile: boolean) {
  if (typeof document === 'undefined' || typeof window === 'undefined') return { update() {}, dispose() {} }
  const keyboard = (navigator as Navigator & { keyboard?: { lock(keys: readonly string[]): Promise<void>; unlock(): void } }).keyboard
  const orientation = (typeof screen !== 'undefined' ? screen.orientation : undefined) as (ScreenOrientation & { lock?(mode: string): Promise<void> }) | undefined
  const keys = playLock(!mobile && keyboard?.lock ? {
    lock: () => keyboard.lock(PLAY_LOCK_KEYS), unlock: () => keyboard.unlock(),
  } : undefined)
  const landscape = playLock(installed && mobile && orientation?.lock ? {
    lock: () => orientation.lock!('landscape'), unlock: () => orientation.unlock(),
  } : undefined)
  let playing = false, driving = false, away = false
  const sync = () => {
    const active = playing && !away && !document.hidden
    // Keyboard Lock captures browser-reserved Ctrl shortcuts (Ctrl+W/T/N/R/Tab) in installed PWAs and any fullscreen tab.
    keys(active && (installed || Boolean(document.fullscreenElement)))
    landscape(active && driving)
  }
  const hide = () => { away = true; sync() }
  const show = () => { away = false; sync() }
  const fullscreen = () => {
    // Chromium changes keyboard capture when an explicit fullscreen session ends.
    keys(false)
    if (document.fullscreenElement) sync()
  }
  const events = new AbortController()
  const options = { signal: events.signal }
  document.addEventListener('visibilitychange', sync, options)
  document.addEventListener('fullscreenchange', fullscreen, options)
  window.addEventListener('pagehide', hide, options)
  window.addEventListener('pageshow', show, options)
  return {
    update(play: boolean, drive: boolean) {
      if (playing === play && driving === drive) return
      playing = play
      driving = drive
      sync()
    },
    dispose() { events.abort(); hide() },
  }
}

export function gameLink(query: URLSearchParams) {
  const targets = ['race', 'lobby', 'shortcut'].filter(key => query.has(key))
  if (targets.length !== 1) return null
  const key = targets[0], values = query.getAll(key)
  if (values.length !== 1 || !/^[a-zA-Z0-9_-]{1,96}$/.test(values[0])) return null
  const id = values[0]
  if (key === 'shortcut') return id === 'garage' || id === 'resume' ? { kind: id } as const : null
  return key === 'race' ? { kind: 'race', id } as const : { kind: 'lobby', id } as const
}

// A cold launch already has its URL. Under focus-existing the browser delivers later launches without navigating.
export function gameLaunches(open: (link: NonNullable<ReturnType<typeof gameLink>>) => void) {
  const initial = new URL(location.href)
  const link = gameLink(initial.searchParams)
  if (link) open(link)
  const queue = (window as Window & { launchQueue?: { setConsumer(fn: (params: { targetURL?: string }) => void): void } }).launchQueue
  let first = true
  queue?.setConsumer(({ targetURL }) => {
    const duplicate = first && targetURL === initial.href
    first = false
    if (!targetURL || duplicate) return
    const url = new URL(targetURL, initial)
    if (url.origin !== initial.origin) return
    // A friend's link opened from outside while the game is up (#2386): the page goes there, and joins.
    if (MASTER && phraseAt(url.pathname) && url.pathname !== initial.pathname) return location.assign(url)
    if (url.pathname !== initial.pathname) return
    const next = gameLink(url.searchParams)
    if (!next) return
    if (next.kind === 'lobby') {
      // Boot owns the master allowlist, consent and transport setup. Never forward unrelated launch flags.
      const dest = new URL(initial.pathname, initial)
      for (const key of ['lobby', 'master', 'lobbies']) {
        const value = url.searchParams.get(key)
        if (value) dest.searchParams.set(key, value)
      }
      location.assign(dest.href)
    } else open(next)
  })
}

export async function shareGame(data: ShareData, nav: Navigator = navigator) {
  try {
    if (!nav.share || (nav.canShare && !nav.canShare(data))) return 'fallback'
    await nav.share(data)
    return 'shared'
  } catch (e) {
    return (e as Error)?.name === 'AbortError' ? 'cancelled' : 'fallback'
  }
}
