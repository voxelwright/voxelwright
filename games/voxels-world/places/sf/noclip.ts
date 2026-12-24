// Toggle free-eye noclip from the Enter (ask) bar (`noclip`, `noclip on`, `noclip off`).
// On mobile (coarse pointer), typing `noclip` also pins a touch toggle button until `noclip off` is typed.
import type { Hud } from '../../../../engine/page/hud.ts'
import type { Me } from '../../../../engine/page/person.ts'

const NOCLIP_CMD = /^\/?noclip(?:\s+(on|off))?$/i
const NOCLIP_SVG = '<svg class="hud-ic ic-noclip" viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 13c2.5-5 6-7.5 15-8-1.8 4.2-4.8 7-9.2 7.5"/><path d="M7.5 12.5L5 16.5"/></svg>'

export interface NoclipCommandDeps {
  hud: Pick<Hud, 'line' | 'notice'> & Partial<Pick<Hud, 'panel'>>
  me: Pick<Me, 'on' | 'lift' | 'walk'>
  alive?: { readonly riding: unknown; mount(target: null): void }
  /** Normal (non-noclip) lift to restore when disabling noclip. */
  baseLift: () => Me['lift']
  /** Optional guard (e.g. while a world reset is in progress). */
  disabled?: () => boolean
  /** Whether the current device is a mobile/touch layout (defaults to `(pointer: coarse)`). */
  isMobile?: () => boolean
  /** Optional per-frame hook to keep the mobile button's active state synced with `me.on`. */
  watch?: (fn: () => void) => void
}

export interface NoclipController {
  /** Whether the mobile touch toggle button is currently pinned. */
  readonly buttonPinned: boolean
  /** Syncs the mobile button's active visual state with current player state. */
  sync(): void
}

/**
 * Registers `noclip`, `noclip on`, and `noclip off` on the HUD ask bar (opened with Enter).
 * On mobile, typing `noclip` (or `noclip on`) pins an on-screen Noclip toggle button so the player can
 * toggle noclip with a tap; the button stays until `noclip off` is typed.
 */
export function bindNoclipCommand(deps: NoclipCommandDeps): NoclipController {
  const { hud, me, alive, baseLift, disabled } = deps
  const mobile = () => deps.isMobile ? deps.isMobile() : (typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches)
  const inNoclip = () => !me.on && !alive?.riding
  let buttonPinned = false
  let panel: HTMLElement | null = null
  let btn: HTMLButtonElement | null = null
  let skipClickUntil = 0

  const sync = () => {
    const active = inNoclip()
    if (panel) panel.hidden = !buttonPinned
    if (typeof document === 'object') document.documentElement.classList.toggle('noclip-pin', buttonPinned)
    if (!btn || !buttonPinned) return
    const pressed = active ? 'true' : 'false'
    if (btn.getAttribute('aria-pressed') !== pressed) btn.setAttribute('aria-pressed', pressed)
    if (btn.classList.contains('active') !== active) btn.classList.toggle('active', active)
  }

  const toggleFromButton = () => {
    if (disabled?.()) return
    if (inNoclip()) {
      me.walk(true)
      hud.notice('Noclip off', 2000)
    } else {
      if (alive?.riding) alive.mount(null)
      me.lift = 'free'
      me.walk(false)
      hud.notice('Noclip on', 2000)
    }
    sync()
  }

  const ensureButton = () => {
    if (panel || !hud.panel || typeof document !== 'object') return
    panel = hud.panel('noclip-toggle')
    panel.hidden = true
    btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'vx-button nc-trig'
    btn.setAttribute('aria-label', 'Toggle noclip')
    btn.setAttribute('aria-pressed', 'false')
    btn.innerHTML = `${NOCLIP_SVG}<span class="hud-lbl">Noclip</span>`
    btn.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'touch') return
      e.preventDefault()
      e.stopPropagation()
      skipClickUntil = performance.now() + 450
      toggleFromButton()
    })
    btn.addEventListener('click', (e) => {
      if (performance.now() < skipClickUntil) { skipClickUntil = 0; e.preventDefault(); return }
      toggleFromButton()
    })
    panel.replaceChildren(btn)
  }

  deps.watch?.(sync)

  hud.line.take((ask, dry) => {
    if (ask.picture || ask.link || !ask.wish) return false
    const match = NOCLIP_CMD.exec(ask.wish.trim())
    if (!match) return false
    if (dry) return true
    if (disabled?.()) return true
    const arg = match[1]?.toLowerCase()
    if (arg === 'off') {
      buttonPinned = false
      me.lift = baseLift()
      if (inNoclip()) me.walk(true)
      sync()
      hud.notice('Noclip off', 2500)
      return true
    }
    const wasPinned = buttonPinned
    if (mobile()) {
      buttonPinned = true
      ensureButton()
    }
    if (arg === 'on' || !inNoclip()) {
      if (alive?.riding) alive.mount(null)
      me.lift = 'free'
      me.walk(false)
      sync()
      hud.notice(buttonPinned && !wasPinned ? 'Noclip on — type noclip off to hide button' : 'Noclip on', buttonPinned && !wasPinned ? 4000 : 2500)
    } else {
      if (!buttonPinned) me.lift = baseLift()
      me.walk(true)
      sync()
      hud.notice('Noclip off', 2500)
    }
    return true
  }, 'Noclip')

  return {
    get buttonPinned() { return buttonPinned },
    sync,
  }
}
