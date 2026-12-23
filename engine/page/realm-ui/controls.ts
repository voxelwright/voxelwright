// In-game Settings Console (Esc) and realm controls runtime (#1500).
import { getActiveAppHsm, type KeyEventLike } from "../../runtime/app-hsm.ts"
import { OWN_HOUR, skies, UNSET } from "../weather.ts"
import { modes } from "../modes.ts"
import { bindBankCues, isStudioShortcut, navigateSettings, STUDIO_ROUTE, studioReachable } from "../settings-console.ts"
import type { ShooterPrefs } from "../hud-shell.ts"
import { bindOffline } from "../offline-ui.ts"
import { cue as kitCue } from "../../kit/src/core/sound.js"
import { FOCUSABLE_SEL, isReducedMotion, type KitApi, type RealmPage } from "./options.ts"
import { bindAim, initialAim } from "./aim.ts"
import { bindAudio, initialAudio } from "./audio.ts"
import { bindKeybindings } from "./bindings.ts"
import { bindComfort, initialComfort } from "./comfort.ts"
import { bindGraphics } from "./graphics.ts"
import { mountRealm } from "./markup.ts"
import { bindPanel, bindWorldReset, installPanelStyles } from "./panel.ts"
import { bindSystem } from "./system.ts"
import { bindTouch } from "./touch.ts"
import { bindWorld } from "./world.ts"

/** Puts the realm's controls and Settings console on the page. Returns what the checks reach through `engine.realmControls`. */
export function realmControls(page: RealmPage) {
  const sky = skies(page.march, page.hour, page.setHour, page.east)
  const mode = page.modes ? modes({ ...page.modes, sky, hour: page.hour, setHour: page.setHour }) : null
  const { html, plainOnly } = installPanelStyles()
  const comfort = initialComfort(html)
  const aimPrefs = initialAim()
  const audio = initialAudio(page)
  const dom = mountRealm(page, { ...comfort, ...aimPrefs, initAudio: audio.initAudio })
  const { root, panel, $ } = dom
  const { backdrop, fold, panesScroll, tabBtns, craft, aperture, rail } = bindPanel(dom, () => bindings.cancelListening())
  const tools = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-tool]')]
  const coarse = matchMedia('(pointer: coarse)')
  let isCoarse = coarse.matches
  coarse.addEventListener?.('change', () => { isCoarse = coarse.matches })

  // Settings and realm controls stay on machined CSS without booting the legacy kit WebGPU stage (#1490).
  const kit: KitApi | null = null

  const aim = bindAim(dom, page, aimPrefs)
  const bindings = bindKeybindings(dom, rail)
  const { syncKitSound, syncEngineSound } = bindAudio(dom, page, audio, plainOnly, () => comfort.uiAccess.clickSfx)
  bindComfort(dom, html, comfort, syncKitSound)
  // ── Offline play (SYSTEM tab, #1623): keep the Place on this device ──
  if (page.offline) bindOffline(root, page.offline)
  bindWorldReset(root, page)

  // Release focus after pointer interaction on non-input controls so world movement keys work right away on landing view.
  addEventListener('pointerup', () => setTimeout(() => {
    if (bindings.listening) return
    const a = document.activeElement
    if (a instanceof HTMLElement && root.contains(a) && !a.matches('input[type=text], input[type=number], textarea, .bind-cap')) a.blur()
  }))

  const world = bindWorld(dom, page, sky, mode)
  for (const t of tools) t.addEventListener('change', () => { if (t.checked) page.pickTool(Number(t.value)) })
  const runApplying = bindSystem(dom, page, coarse, (on) => folded(on))
  const graphics = bindGraphics(dom, page, rail, () => isCoarse, runApplying)

  // All tab caches must exist before folded() first opens the console on desktop (#2120).
  function syncPanelControls() {
    world.syncSky()
    graphics.syncPreset()
    world.syncWindowFx()
    syncEngineSound()
    graphics.syncScreen()
  }

  // ── Open / Close with critically damped single entrance, focus trap & focus restore ──
  let previousFocus: HTMLElement | null = null
  let leaveSettings: (() => void) | null = null
  let leaveSettingsModal: (() => void) | null = null
  const unstuck = root.querySelector<HTMLButtonElement>('.esc-unstuck')
  const folded = (on: boolean) => {
    const wasOpen = !panel.hidden
    if (on) {
      bindings.cancelListening()
      delete panel.dataset.padMenu
      panel.classList.remove('esc-entering')
      backdrop.classList.remove('esc-entering')
    } else if (!wasOpen) {
      const active = document.activeElement
      if (active instanceof HTMLElement && !panel.contains(active)) previousFocus = active
    }
    panel.hidden = on
    panel.scrollTop = 0
    panesScroll.scrollTop = 0
    backdrop.hidden = on
    fold.setAttribute('aria-expanded', String(!on))
    root.classList.toggle('open', !on)
    const isOpen = !panel.hidden
    if (isOpen) syncPanelControls()
    if (unstuck) unstuck.hidden = !isOpen || !page.recovery?.available()
    const hsm = getActiveAppHsm()
    if (isOpen) {
      leaveSettingsModal ??= hsm.pushModal({
        id: 'settings',
        kind: 'settings',
        priority: 5,
        pausesSim: !html.classList.contains('first'),
        releasesPointerLock: true,
        blocksSettingsEscape: true,
        captureKeys: false,
        onKeyDown: (ev) => handleSettingsOpenKeyDown(ev),
        onEscape: () => {
          if (bindings.listening) return true
          if (document.querySelector('#first-credits:popover-open')) return false
          putAway()
          return true
        },
      })
    } else {
      leaveSettingsModal?.()
      leaveSettingsModal = null
    }
    if (isOpen && !html.classList.contains('first')) {
      leaveSettings ??= page.controls.push({ name: 'settings', solid: true, text: true, still: true })
    } else if (!isOpen) {
      leaveSettings?.()
      leaveSettings = null
    }
    if (!wasOpen && isOpen && !isReducedMotion()) {
      panel.classList.add('esc-entering')
      backdrop.classList.add('esc-entering')
      void panel.offsetWidth
      panel.classList.remove('esc-entering')
      backdrop.classList.remove('esc-entering')
    }
    if (wasOpen !== isOpen) page.onSettings?.(isOpen)
    if (!wasOpen && isOpen) {
      craft.sync()
      aperture.sync()
    }
  }

  const focusablesInPanel = (): HTMLElement[] =>
    [...panel.querySelectorAll<HTMLElement>(FOCUSABLE_SEL)].filter((el) => !el.closest('[hidden]') && el.getClientRects().length > 0)

  const firstControl = () => focusablesInPanel()[0] ?? null
  const opened = () => {
    folded(false)
    const activeBtn = tabBtns.find((b) => b.dataset.tab === rail.active) ?? firstControl()
    activeBtn?.focus({ focusVisible: true } as FocusOptions)
  }
  const putAway = () => {
    const restore = previousFocus
    previousFocus = null
    folded(true)
    if (restore && restore.isConnected && restore.getClientRects().length > 0) restore.focus()
    else if (fold.getClientRects().length > 0) fold.focus()
  }

  fold.addEventListener('click', (e) => { if (!panel.hidden) putAway(); else if (e.detail === 0) opened(); else folded(false) })
  $<HTMLButtonElement>('.esc-close').addEventListener('click', () => putAway())
  $<HTMLButtonElement>('.esc-resume').addEventListener('click', () => putAway())
  unstuck?.addEventListener('click', () => { if (page.recovery?.unstuck()) putAway() })
  backdrop.addEventListener('click', () => putAway())

  // Escape opens the console on desktop when nothing else took it, and closes it when open (unless listening for a key rebind or a top-layer popover is open); Tab traps focus.
  // All Escape & pointer-unlock arbitration lives in AppHsm (#1493), with zero wall-clock debounce hacks.
  const MODAL_ESCAPE_MODES = [
    'car-entry', 'recovery', 'choosing', 'wheel', 'map', 'radio-tuner', 'quick-menu',
    'lost', 'typing', 'saying', 'boards', 'studio', 'garage', 'auto-store',
    'landing', 'first', 'playing', 'race-menu', 'lobbies', 'feedback', 'connect', 'radio-picker',
  ] as const
  const hasExternalSettingsEscapeBlock = (): boolean => {
    if (!panel.hidden) return true
    if (html.hasAttribute('data-vx-studio-active')) return true
    if (document.querySelector('dialog[open], [popover]:popover-open, [data-panel="radio-tuner"]:not([hidden])')) return true
    if (html.classList.contains('phone-open') || html.classList.contains('map-open') || html.classList.contains('choosing') || html.classList.contains('quick-menu-open')) return true
    for (const name of MODAL_ESCAPE_MODES) if (page.controls.live(name)) return true
    return false
  }
  const handleSettingsOpenKeyDown = (ev: KeyEventLike): boolean => {
    if (panel.hidden || bindings.listening) return false
    const e = ev as unknown as KeyboardEvent
    // S opens the Studio while Settings is open, unless the key is going into a text field (#1372).
    if (isStudioShortcut(e, document.activeElement as HTMLElement | null) && studioReachable() && !document.querySelector('dialog[open], [popover]:popover-open')) {
      e.preventDefault()
      e.stopPropagation()
      navigateSettings(STUDIO_ROUTE)
      return true
    }
    if (e.key === 'Escape' || e.code === 'Escape') {
      if (document.querySelector('#first-credits:popover-open')) return false
      e.preventDefault()
      e.stopPropagation()
      putAway()
      return true
    }
    if (e.key === 'Tab') {
      const items = focusablesInPanel()
      if (!items.length) return false
      const first = items[0], last = items[items.length - 1]
      const cur = document.activeElement as HTMLElement | null
      if (e.shiftKey) {
        if (!cur || !panel.contains(cur) || cur === first) {
          e.preventDefault()
          last.focus()
          return true
        }
      } else {
        if (!cur || !panel.contains(cur) || cur === last) {
          e.preventDefault()
          first.focus()
          return true
        }
      }
    }
    return false
  }
  const realmHsm = getActiveAppHsm()
  realmHsm.setExternalSettingsEscapeBlock(hasExternalSettingsEscapeBlock)
  realmHsm.setSettingsEscapeHandler((source, ev) => {
    if (source === 'keydown') {
      const e = ev as unknown as KeyboardEvent | undefined
      if (!e || e.repeat || e.defaultPrevented || coarse.matches || !e.isTrusted) return false
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement) return false
      opened()
      return true
    }
    const active = document.activeElement
    if (active instanceof HTMLTextAreaElement || active instanceof HTMLSelectElement) return false
    if (active instanceof HTMLInputElement && !['button', 'checkbox', 'radio', 'range', 'submit', 'reset'].includes(active.type)) return false
    opened()
    return true
  })

  // Gamepad Menu opens as pad-steered menu, and closes again.
  page.controls.always('PadMenu', () => {
    if (!panel.hidden && 'padMenu' in panel.dataset) { putAway(); return true }
    panel.dataset.padMenu = ''
    opened()
    return true
  })

  folded(coarse.matches)

  const syncStick = bindTouch(dom, page, coarse, folded)
  let shownTool = -1, night: boolean | null = null
  // Every frame: advance sky and sync visible controls from authoritative page state (#2120: skip hidden Settings DOM sync).
  syncPanelControls()
  page.watch((gap) => {
    // Keep the Settings console mutually exclusive with Phone OS without stealing focus from Phone.
    if (!panel.hidden && html.classList.contains('phone-open')) {
      previousFocus = null
      folded(true)
    }
    sky.step(gap / 1000)
    mode?.step(gap / 1000)
    if (!panel.hidden) syncPanelControls()
    // The tool radio bank lives outside the Settings panel (context/quiet HUD modes), so keep it synced while Settings is closed.
    const t = page.tool()
    if (t !== shownTool) { shownTool = t; tools.forEach((el, i) => { el.checked = i === t }) }
    const h = sky.hour ?? (mode ? OWN_HOUR : UNSET)
    const dark = mode?.showing === 'sf' ? page.march.day < 0.5 : h < 6.5 || h >= 18.5
    if (dark !== night) { night = dark; html.dataset.theme = dark ? 'dark' : 'light' }
    if (isCoarse) syncStick()
  })

  // The Settings console and HUD chrome stay machined CSS (#1372, #1490): wire the lightweight switch-click audio
  // directly from `kit/src/core/sound.js` without booting the legacy kit WebGPU voxel stage.
  if (!plainOnly) {
    bindBankCues(panel, (name, opts) => kitCue(name, opts))
    syncKitSound()
  }
  return {
    sky, root, get kit() { return kit },
    /** Whether the Settings panel is currently visible. */
    get settingsOpen() { return !panel.hidden },
    /** Current opt-in shooter preferences (`combatHitmarkers`). */
    get shooterPrefs() { return aim.shooterPrefs },
    /** Syncs shooter preferences in the Settings UI when toggled externally. */
    syncShooterPrefs(next: ShooterPrefs) { aim.syncShooterPrefs(next) },
    /** Whether the opt-in Experimental weapon wheel slot is enabled. */
    get experimentalTools() { return aim.experimentalTools },
    /** Syncs the Experimental tools preference in the Settings UI when toggled externally. */
    syncExperimentalTools(enabled: boolean) { aim.syncExperimentalTools(enabled) },
    /** Whether the opt-in Experimental behind-the-wheel camera is enabled. */
    get experimentalDriverCam() { return aim.experimentalDriverCam },
    /** Syncs the Experimental behind-the-wheel camera preference in the Settings UI when toggled externally. */
    syncExperimentalDriverCam(enabled: boolean) { aim.syncExperimentalDriverCam(enabled) },
    /** Whether Settings shows its experimental entries: Servers, Depth of field, Back to the view. */
    get experimentalSettings() { return aim.experimentalSettings },
    /** Current Master / SFX / Music volume & Mute state (#1085). */
    get audioPrefs() { return audio.audioApi.get() },
    /** Light, Dark or San Francisco now (modes.ts), where the realm has them. */
    modes: mode,
    /** Folds the console behind its gear key, on a wide page too, or opens it. */
    fold(on: boolean) { root.classList.add('folds'); folded(on) },
    /** The console as it is unasked: behind its key on a phone, open elsewhere. */
    rest() { root.classList.remove('folds'); folded(coarse.matches) },
  }
}
