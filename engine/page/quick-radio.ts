// The quick radio tuner in the page (#1383): keys, wheel, pointer, pad and touch handed to quick-radio-core.ts, and
// its deck (quick-radio-view.ts, fetched when first opened). The game never pauses under it: its mode is not solid and
// keeps held keys, so the car and the walk go on. The full radio (volume, playlists, sign-in) stays in the phone.
import { actions } from './actions.ts'
import type { Input, Mode } from './input.ts'
import { quickRadioCore, type DeckView, type QuickContext, type QuickRadioCore, type QuickRadioLike } from './quick-radio-core.ts'
import type { PlaylistItem } from './sound/radio-providers.ts'
import type { DeckViewHandle } from './quick-radio-view.ts'

type Sounding = QuickRadioLike & { subscribe?(fn: () => void): () => void }

export interface QuickRadioWiring {
  readonly controls: Input
  radio(): Sounding | null
  wake(): Promise<Sounding | null>
}

interface Live {
  readonly core: QuickRadioCore
  context(): QuickContext | null
  /** The key that is down, whose key-up releases. */
  heldCode: string
  watch(): void
}

let live: Live | null = null

export function installQuickRadio({ controls, radio, wake }: QuickRadioWiring) {
  if (live || typeof document === 'undefined') return
  let youtube: readonly PlaylistItem[] = []
  let fm: readonly PlaylistItem[] = []
  const catalog = () => import('./sound/radio-providers.ts').then((m) => { ({ youtube, fm } = m.CURATED_PLAYLISTS) })

  const context = (): QuickContext | null => {
    if (document.hidden) return null
    for (const el of document.querySelectorAll('dialog[open], [aria-modal="true"]')) if (!el.closest('[hidden], [inert]') && (el.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) ?? true)) return null
    return controls.live('mounted') ? 'drive' : controls.live('moving') ? 'foot' : null
  }

  let view: DeckViewHandle | null = null
  let latest: DeckView | null = null
  let leaveMode: (() => void) | null = null
  let unsubscribe: (() => void) | null = null
  let relock: HTMLCanvasElement | null = null
  let watching = 0
  let wheeled = 0

  const mode: Mode = {
    name: 'quick-radio',
    keepHeld: true,
    // While it is up, ↑ and ↓ are its sources, not the phone's key; every other key falls through to play.
    every: true,
    key: (code) => {
      if (code === 'Escape') { core.cancel(); return true }
      if (actions.matches('radioNextTrack', code)) { core.step(1); return true }
      if (actions.matches('radioPrevTrack', code)) { core.step(-1); return true }
      if (code === 'ArrowUp' || code === 'ArrowDown') {
        controls.hold(code, false)
        core.source(code === 'ArrowUp' ? 'fm' : 'youtube')
        return true
      }
      return false
    },
    wheel: (deltaY) => {
      wheeled += deltaY
      if (Math.abs(wheeled) >= 40) { core.step(wheeled > 0 ? 1 : -1); wheeled = 0 }
      return true
    },
  }

  const entered = (via: DeckView['via']) => {
    leaveMode = controls.push(mode)
    wheeled = 0
    unsubscribe = radio()?.subscribe?.(() => core.redraw()) ?? null
    // The pointer comes out while the key is held, to aim at the deck. Our own unlock opens no menu (input.ts).
    const canvas = document.pointerLockElement
    if (via === 'key' && canvas instanceof HTMLCanvasElement) { relock = canvas; document.exitPointerLock() }
  }
  const left = () => {
    leaveMode?.()
    unsubscribe?.()
    leaveMode = unsubscribe = null
    const canvas = relock
    relock = null
    if (canvas && document.hasFocus() && context()) void Promise.resolve(canvas.requestPointerLock()).catch(() => {})
  }

  const core = quickRadioCore({
    radio,
    wake: () => Promise.all([wake(), catalog()]).then(([r]) => r),
    youtube: () => youtube,
    fm: () => fm,
    context,
    later: (fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t) },
    show: (next) => {
      const was = latest
      latest = next
      if (!next) { if (was) left(); view?.hide(); return }
      if (!was) entered(next.via)
      if (view) view.render(next)
      else void import('./quick-radio-view.ts').then((m) => {
        view ??= m.deckView({ select: (i) => core.select(i), source: (s) => core.source(s), step: (d) => core.step(d), power: () => core.power() })
        if (latest) view.render(latest)
      }).catch(() => core.cancel())
    },
  })

  live = {
    core,
    context,
    heldCode: '',
    // While anything is in flight: a car left or a menu opened calls it off.
    watch() {
      void catalog().catch(() => {})
      if (watching) return
      watching = window.setInterval(() => {
        core.check()
        if (!core.busy) { clearInterval(watching); watching = 0 }
      }, 80)
    },
  }
  const self = live

  addEventListener('keyup', (e) => {
    if (!self.heldCode || e.code !== self.heldCode) return
    self.heldCode = ''
    core.release('key')
  }, true)
  const drop = () => { self.heldCode = ''; core.cancel() }
  addEventListener('blur', drop)
  document.addEventListener('visibilitychange', () => { if (document.hidden) drop() })

  controls.setPadRadio?.({
    down: () => { if (core.press('pad')) self.watch() },
    up: () => core.release('pad'),
    cancel: () => core.cancel(),
    open: () => core.open,
    confirm: () => core.confirm(),
    step: (d) => core.step(d, true),
    source: (d) => core.source(d > 0 ? 'youtube' : 'fm'),
    swipe: (d) => { if (core.open || context()) core.step(d) },
  })
}

export const quickRadio = {
  /**
   * The radio key went down in play (Q in a car, N on foot): tap for power, hold for the deck. False when this is not a
   * real key held down (a pad's X or a drawn key sends no key-up) or play cannot take it: the caller does what it did.
   */
  key(code: string, e?: KeyboardEvent): boolean {
    if (!live || (e && !e.target)) return false
    if (e?.repeat) return true
    if (!live.core.press('key')) return false
    live.heldCode = code
    live.watch()
    return true
  },
  /** `,` and `.`: the station before or after, deck or no deck. */
  step(delta: 1 | -1): boolean {
    if (!live || !(live.core.open || live.context())) return false
    live.core.step(delta)
    return true
  },
  /**
   * Gives a drawn Radio key tap-for-power and hold-for-the-deck (the button's look is its owner's, #1333). Releasing
   * over a tile or a key of the deck picks it. `touchOnly` leaves a mouse's click to whatever the button already did.
   * Marks the element `data-radio-held` while a finger is on it. Returns what undoes it.
   */
  bind(el: HTMLElement, { touchOnly = false } = {}): () => void {
    let pointer: number | null = null
    let swallowUntil = 0
    const end = () => {
      pointer = null
      delete el.dataset.radioHeld
      // The click a browser makes after this touch is ours, not the button's.
      swallowUntil = performance.now() + 450
    }
    const down = (e: PointerEvent) => {
      if (!live || pointer !== null || (e.pointerType === 'mouse' && (touchOnly || e.button !== 0))) return
      if (!live.core.press('touch')) return
      e.preventDefault()
      // The button may already act the moment it is touched (the car HUD's does): this press is the radio's alone.
      e.stopImmediatePropagation()
      pointer = e.pointerId
      try { el.setPointerCapture(e.pointerId) } catch { /* synthetic pointer */ }
      el.dataset.radioHeld = ''
      live.watch()
    }
    const up = (e: PointerEvent) => {
      if (e.pointerId !== pointer) return
      e.preventDefault()
      if (live?.core.open) document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>('[data-qr]')?.click()
      live?.core.release('touch')
      end()
    }
    const lost = (e: PointerEvent) => {
      if (e.pointerId !== pointer) return
      live?.core.cancel()
      end()
    }
    const click = (e: Event) => {
      if (performance.now() >= swallowUntil) {
        // A click with no touch before it (Enter on the key, a pad's A): a tap. A mouse keeps its own where asked.
        if (touchOnly || !live?.core.press('touch')) return
        live.core.release('touch')
      }
      e.preventDefault()
      e.stopImmediatePropagation()
    }
    // Without this a finger that drifts while holding becomes the browser's scroll, and the touch is cancelled.
    el.style.touchAction = 'none'
    el.addEventListener('pointerdown', down, true)
    el.addEventListener('pointerup', up)
    el.addEventListener('pointercancel', lost)
    el.addEventListener('lostpointercapture', lost)
    el.addEventListener('click', click, true)
    return () => {
      if (pointer !== null) { live?.core.cancel(); end() }
      el.removeEventListener('pointerdown', down, true)
      el.removeEventListener('pointerup', up)
      el.removeEventListener('pointercancel', lost)
      el.removeEventListener('lostpointercapture', lost)
      el.removeEventListener('click', click, true)
    }
  },
}
