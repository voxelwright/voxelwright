// Panel hardware, Studio links, keyboard tab navigation and hold-to-reset.
import { ensureStylesheet } from "../css-link.ts"
import { legends } from "../typeface.ts"
import {
  bindApertureScrollbar, bindHardwareBuild, createTabRail, FINISH_ROUTE, navigateSettings,
  onSettingsNavigator, SETTINGS_CRAFT_CSS, STUDIO_ROUTE, studioReachable,
} from "../settings-console.ts"
import { hudZoom } from "../hud-shell.ts"
import { FOCUSABLE_SEL, HOLD_RESET_MS, TABS, isReducedMotion, type RealmPage, type TabId } from "./options.ts"
import type { RealmDom } from "./markup.ts"

export function installPanelStyles() {
  const style = document.createElement('style')
  ensureStylesheet(new URL('./realm-ui.css', import.meta.url).href, 'realm-ui')
  style.textContent = SETTINGS_CRAFT_CSS
  const sheet = document.createElement('link')
  sheet.rel = 'stylesheet'
  sheet.href = new URL('../../kit/voxelmorphism.css', import.meta.url).href
  document.head.append(sheet, style)
  legends()
  const html = document.documentElement
  html.dataset.vxLook = 'lit'
  const plainOnly = new URLSearchParams(location.search).get('kit') === 'plain'
  if (plainOnly) html.setAttribute('data-vx-plain', '')
  return { html, plainOnly }
}

export function bindPanel({ root, panel, $ }: RealmDom, cancelListening: () => void) {
  const backdrop = $<HTMLElement>('.esc-backdrop')
  const fold = $<HTMLButtonElement>('.fold')
  const panesScroll = $<HTMLElement>('.esc-panes')
  const tabBtns = [...root.querySelectorAll<HTMLButtonElement>('.esc-tab')]
  const tabPanes = new Map<TabId, HTMLElement>(TABS.map((t) => [t.id, $<HTMLElement>(`#esc-pane-${t.id}`)]))
  // ── Hardware craft (#1372, settings-console.ts): the player's Finish & Fittings build, the Studio and badge keys, the phone aperture ──
  const craft = bindHardwareBuild({ root: panel, win: window, doc: document })
  const aperture = bindApertureScrollbar({ scroller: panesScroll, track: $<HTMLElement>('.esc-scrollbar'), thumb: $<HTMLElement>('.esc-scroll-thumb'), zoom: () => hudZoom(panel) })
  if (typeof ResizeObserver === 'function') {
    const watchSize = new ResizeObserver(() => aperture.sync())
    watchSize.observe(panesScroll)
    for (const pane of tabPanes.values()) watchSize.observe(pane)
  }
  const studioKey = $<HTMLButtonElement>('.esc-studio'), fittingsKey = $<HTMLButtonElement>('.esc-fittings')
  studioKey.addEventListener('click', () => { if (studioReachable()) navigateSettings(STUDIO_ROUTE) })
  fittingsKey.addEventListener('click', () => { if (studioReachable()) navigateSettings(FINISH_ROUTE) })
  // Where no Studio can be reached (?appshell=0, a standalone page) its key, S and the Fittings key are not there.
  const syncStudio = () => {
    const on = studioReachable()
    panel.dataset.escStudio = on ? 'on' : 'off'
    studioKey.hidden = !on
    fittingsKey.hidden = !on
    craft.sync()
  }
  syncStudio()
  onSettingsNavigator(syncStudio)
  const narrowMedia = matchMedia('(max-width: 640px)')
  const tabRail = $<HTMLElement>('.esc-rail')
  const syncRailOrientation = () => tabRail.setAttribute('aria-orientation', narrowMedia.matches ? 'horizontal' : 'vertical')
  syncRailOrientation()
  narrowMedia.addEventListener('change', syncRailOrientation)

  // ── 6-tab rail (settings-console.ts): one tab selected, and it is the focused one, however the focus moved ──
  panel.dataset.activeTab = 'world'
  const rail = createTabRail<TabId>({
    host: tabRail,
    tabs: tabBtns,
    panes: tabPanes,
    order: TABS.map((t) => t.id),
    initial: 'world',
    enterPane: (id) => {
      const first = [...tabPanes.get(id)?.querySelectorAll<HTMLElement>(FOCUSABLE_SEL) ?? []].find((el) => !el.closest('[hidden]') && el.getClientRects().length > 0)
      first?.focus({ focusVisible: true } as FocusOptions)
    },
    onChange: (id) => {
      cancelListening()
      panel.dataset.activeTab = id
      panesScroll.scrollTop = 0
      aperture.sync()
    },
  })
  // The badge names the finish worn; pressed, it goes to where the finish is picked, right here (#2436).
  $<HTMLButtonElement>('.esc-badge').addEventListener('click', () => {
    rail.select('comfort')
    panesScroll.scrollTop = 0
    root.querySelector<HTMLElement>('.fin-chip[aria-pressed="true"]')?.focus({ focusVisible: true } as FocusOptions)
  })
  return { backdrop, fold, panesScroll, tabBtns, craft, aperture, rail }
}

export function bindWorldReset(root: HTMLElement, page: Pick<RealmPage, 'reset'>) {
  // ── Hold-to-confirm Reset world (linear clip-path 850ms, 200ms cancel snap-back, Space/Enter keyboard hold) ──
  const bindHoldReset = (btn: HTMLButtonElement) => {
    const lbl = btn.querySelector<HTMLElement>('.reset-lbl')
    let holdTimer: ReturnType<typeof setTimeout> | null = null
    let doneTimer: ReturnType<typeof setTimeout> | null = null
    let activeHold = false

    const cancelHold = () => {
      if (holdTimer !== null) { clearTimeout(holdTimer); holdTimer = null }
      if (!activeHold) return
      activeHold = false
      delete btn.dataset.holding
      if (lbl) lbl.textContent = 'Hold to reset world'
    }
    const startHold = () => {
      if (activeHold) return
      if (doneTimer !== null) { clearTimeout(doneTimer); doneTimer = null }
      activeHold = true
      const ms = isReducedMotion() ? 50 : HOLD_RESET_MS
      btn.style.setProperty('--vx-hold-ms', `${ms}ms`)
      btn.dataset.holding = 'true'
      if (lbl) lbl.textContent = 'Holding…'
      holdTimer = setTimeout(() => {
        holdTimer = null
        activeHold = false
        delete btn.dataset.holding
        if (lbl) lbl.textContent = 'World reset ✓'
        void page.reset()
        doneTimer = setTimeout(() => {
          doneTimer = null
          if (lbl) lbl.textContent = 'Hold to reset world'
        }, 1200)
      }, ms)
    }

    btn.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return
      e.preventDefault()
      startHold()
    })
    for (const ev of ['pointerup', 'pointerleave', 'pointercancel', 'lostpointercapture'] as const) {
      btn.addEventListener(ev, cancelHold)
    }
    btn.addEventListener('keydown', (e) => {
      if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) {
        e.preventDefault()
        startHold()
      }
    })
    btn.addEventListener('keyup', (e) => {
      if (e.key === ' ' || e.key === 'Enter') cancelHold()
    })
    btn.addEventListener('blur', cancelHold)
    addEventListener('blur', cancelHold)
  }
  for (const btn of root.querySelectorAll<HTMLButtonElement>('.vx-hold.reset')) {
    bindHoldReset(btn)
  }
}
