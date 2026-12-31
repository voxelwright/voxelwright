// The Settings console's parts that hold state or rules (#1331), kept apart from realm-ui.ts so Node checks drive the
// same code the panel wires (realm-ui.ts reads `location` as it loads, so a check cannot import it):
//   - the six-tab rail, where exactly one tab is ever selected and the focused tab is always the selected one, whether
//     the mouse, the keys (arrows, Home, End, Tab through the focus trap) or a gamepad's d-pad (input.ts `padFocus`,
//     which walks every button, `tabindex="-1"` included) moved the focus, and a pad can still get into every pane;
//   - the Driving HUD controls, which write `vw.speedUnit` and `vw.showSpeedo` only through hud-shell.ts and follow
//     `HUD_PREFS_EVENT` from anywhere else;
//   - the markup of the machined controls: backlit faders with a scale read from each control's real range, ON/OFF
//     slide toggles over a real checkbox, and the seven finish tiles;
//   - how wide the typed FPS limit field is, so its placeholder is never cut;
//   - the hardware craft (#1372): the console wears the player's Finish & Fittings build (#1351, `vw.hwBuild`) live,
//     its header badge opens the finish tiles (Comfort) and its Studio key (and the `S` shortcut) `/studio`, every tab and option
//     key has a milled LED groove that is dark at rest and lit only when chosen, and on a phone the panes scroll in a
//     recessed aperture with a milled fader scrollbar. Its CSS is {@link SETTINGS_CRAFT_CSS}.
import { HARDWARE_BUILD_EVENT, HARDWARE_BUILD_KEY, HARDWARE_PRESETS, applyHardwareBuild, loadHardwareBuild, saveHardwareBuild } from '../kit/src/core/hardware-theme.js'
import { HUD_PREFS_EVENT, loadShowSpeedo, loadSpeedUnit, saveShowSpeedo, saveSpeedUnit, speedUnitLabel, type SpeedUnit } from './hud-shell.ts'
import type { StorageLike } from './save.ts'

// ── Tabs ──

export type SettingsTabId = 'world' | 'graphics' | 'screen' | 'controls' | 'comfort' | 'system'
export const SETTINGS_TABS: readonly { readonly id: SettingsTabId; readonly label: string; readonly shortLabel: string }[] = [
  { id: 'world', label: 'World & Sky', shortLabel: 'World' },
  { id: 'graphics', label: 'Graphics', shortLabel: 'Gfx' },
  { id: 'screen', label: 'Screen', shortLabel: 'Screen' },
  { id: 'controls', label: 'Controls', shortLabel: 'Keys' },
  { id: 'comfort', label: 'Comfort', shortLabel: 'Comfort' },
  { id: 'system', label: 'Audio & Sys', shortLabel: 'System' },
]

/** The parts of a focus, click or pointer event the rail reads. */
export interface RailEvent { readonly relatedTarget?: unknown; readonly detail?: number }
/** What the rail needs of a tab key (an `HTMLButtonElement` in the page). */
export interface RailTab {
  readonly dataset: { tab?: string }
  tabIndex: number
  setAttribute(name: string, value: string): void
  focus(options?: FocusOptions): void
  addEventListener(type: 'click' | 'focus' | 'pointercancel' | 'pointerdown', listener: (e: RailEvent) => void): void
}
/** What the rail needs of a tab's pane. */
export interface RailPane { hidden: boolean | string }
export interface RailKeyEvent { readonly key: string; preventDefault(): void; stopPropagation(): void }
/** The element that holds the tabs and hears their keys (`role="tablist"`). */
export interface RailHost { addEventListener(type: 'keydown', listener: (e: RailKeyEvent) => void): void }

export interface TabRail<Id extends string> {
  readonly active: Id
  /** Selects `id`: one tab `aria-selected="true"` and in the tab order, its pane alone shown. With `focus`, focuses it too. */
  select(id: Id, focus?: boolean): void
}

/**
 * The console's tab rail. The focus ring and the lit tab are always the same key, so two tabs never look chosen:
 *   - a click or tap, the arrows, Home and End select the tab and focus it;
 *   - a focus that steps from one tab to the next (a gamepad's d-pad walks the rail as a list) selects the tab it lands on;
 *   - a focus that comes into the rail from outside it (the pad stepping up out of a pane or down from the close key, a
 *     focus trap wrapping) is handed to the selected tab, which stays selected: the rail is one stop, as for Tab;
 *   - activating the selected tab by a key rather than a pointer (A on a pad, Enter or Space: a click with `detail` 0)
 *     calls `enterPane`, which puts the focus in its pane, so a pad reaches every pane's controls.
 * `onChange` runs after the selection moves to another tab, never for the one already up.
 */
export function createTabRail<Id extends string>(o: {
  host: RailHost
  tabs: readonly RailTab[]
  panes: ReadonlyMap<Id, RailPane>
  order: readonly Id[]
  initial: Id
  onChange?(id: Id): void
  enterPane?(id: Id): void
}): TabRail<Id> {
  const known = (v: string | undefined): v is Id => v !== undefined && (o.order as readonly string[]).includes(v)
  let active = o.initial
  let focusing = false
  const paint = () => {
    for (const tab of o.tabs) {
      const on = tab.dataset.tab === active
      tab.setAttribute('aria-selected', on ? 'true' : 'false')
      tab.tabIndex = on ? 0 : -1
    }
    for (const [id, pane] of o.panes) pane.hidden = id !== active
  }
  const focusTab = (id: Id) => {
    const tab = o.tabs.find((t) => t.dataset.tab === id)
    // (The focus handler below is for focus that comes from elsewhere: this one is the rail's own, let through quietly.)
    focusing = true
    try { tab?.focus({ focusVisible: true } as FocusOptions) } finally { focusing = false }
  }
  const select = (id: Id, focus = false) => {
    if (!known(id)) return
    const changed = id !== active
    active = id
    paint()
    if (focus) focusTab(id)
    if (changed) o.onChange?.(id)
  }
  /** The tab a pointer is pressing, between its pointerdown and the focus and click that follow. */
  let pressed: RailTab | null = null
  for (const tab of o.tabs) {
    const id = tab.dataset.tab
    if (!known(id)) continue
    tab.addEventListener('pointerdown', () => { pressed = tab })
    // (A touch that turns into a scroll gets no focus and no click: left set, a later pad step onto this tab would count as its tap.)
    tab.addEventListener('pointercancel', () => { pressed = null })
    tab.addEventListener('focus', (e) => {
      if (focusing) return
      const byPointer = pressed === tab
      pressed = null
      if (id === active) return
      if (byPointer || o.tabs.includes(e.relatedTarget as RailTab)) select(id)
      else focusTab(active)
    })
    tab.addEventListener('click', (e) => {
      pressed = null
      if (id === active && e.detail === 0) o.enterPane?.(id)
      else select(id)
    })
  }
  o.host.addEventListener('keydown', (e) => {
    const at = o.order.indexOf(active)
    const n = o.order.length
    let next = -1
    if (e.key === 'ArrowDown' || e.key === 'ArrowRight') next = (at + 1) % n
    else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') next = (at - 1 + n) % n
    else if (e.key === 'Home') next = 0
    else if (e.key === 'End') next = n - 1
    if (next < 0) return
    e.preventDefault()
    e.stopPropagation()
    select(o.order[next], true)
  })
  paint()
  return { get active() { return active }, select }
}

/**
 * The tab key's markup: a rail key seated in its cavity, with a milled LED groove that is dark at rest and lit only by
 * `aria-selected="true"` (set by {@link createTabRail}), so the lit groove is always the one selected tab.
 */
export function tabKeyMarkup(t: (typeof SETTINGS_TABS)[number], selected: boolean): string {
  return `<button class="vx-hw-key vx-rail-key esc-tab" data-vx-low id="esc-tab-${t.id}" type="button" role="tab" data-tab="${t.id}" aria-controls="esc-pane-${t.id}" aria-selected="${selected}" tabindex="${selected ? 0 : -1}"><i class="esc-groove" data-vx-hw="groove-led" aria-hidden="true"></i><span class="tab-long">${t.label}</span><span class="tab-short">${t.shortLabel}</span></button>`
}

// ── Machined controls ──

/**
 * An ON/OFF slide toggle drawn after a real `<input type="checkbox" role="switch">` (the label around both stays the
 * click target, and `input.checked` stays the state). The paddle and its pip move with `input:checked`; the words say
 * which side is on, so colour is never the only sign. Drawn by CSS, not the kit's voxels.
 */
export const SLIDE_TOGGLE = '<span class="vx-slide-toggle esc-slide" aria-hidden="true"><span class="vx-slide-toggle-paddle"><i class="vx-led-pip"></i></span></span><span class="esc-onoff" aria-hidden="true"><b class="off">Off</b><b class="on">On</b></span>'

/** A labelled switch row: copy on the left, the slide toggle on the right. `cls` names the input for the panel's wiring. */
export function switchRowMarkup(o: { cls: string; title: string; note?: string; checked: boolean; rowClass?: string; hint?: string }): string {
  return `<label class="vx-toggle${o.rowClass ? ` ${o.rowClass}` : ''}"${o.hint ? ` title="${o.hint}"` : ''}>
    <span class="esc-toggle-copy"><strong>${o.title}</strong>${o.note ? `<small>${o.note}</small>` : ''}</span>
    <input type="checkbox" role="switch" class="${o.cls}"${o.checked ? ' checked' : ''}>
    ${SLIDE_TOGGLE}
  </label>`
}

export interface FaderMark { readonly at: number; readonly text: string }

/**
 * Where each scale mark sits along a fader whose input runs `min`..`max`, as 0..1. Marks outside the range are dropped,
 * so a scale can never promise a value the fader cannot reach.
 */
export function faderMarks(min: number, max: number, values: readonly number[], text: (v: number) => string): { pos: number; text: string }[] {
  if (!(max > min)) return []
  return values.filter((v) => v >= min && v <= max).map((v) => ({ pos: (v - min) / (max - min), text: text(v) }))
}

/**
 * A backlit fader: a recessed track with a Vermilion fill up to `--fader-pct` (0..1, written by the panel), tick marks,
 * a notched thumb, and a real `<input type="range">` over all of it. `marks` labels the scale under it. Drawn by CSS:
 * its wrapper is `.esc-slider`, not the kit's `.vx-slider`, so the kit's voxels do not take it over.
 */
export function faderMarkup(inputHtml: string, marks: readonly { pos: number; text: string }[] = []): string {
  const scale = marks.length
    ? `<div class="esc-fader-scale" aria-hidden="true">${marks.map((m) => `<span style="--at:${m.pos.toFixed(4)}">${m.text}</span>`).join('')}</div>`
    : ''
  return `<div class="esc-fader"><span class="esc-slider"><span class="esc-fader-track" aria-hidden="true"><span class="esc-fader-fill"></span></span><span class="esc-fader-thumb" aria-hidden="true"></span>${inputHtml}</span>${scale}</div>`
}

/** 0..1 along a range input, for its fader's `--fader-pct`. */
export function faderFraction(value: number, min: number, max: number): number {
  if (!(max > min) || !Number.isFinite(value)) return 0
  return Math.max(0, Math.min(1, (value - min) / (max - min)))
}

type HardwareBuild = ReturnType<typeof loadHardwareBuild>
/** The seven Finish & Fittings builds (#1351) in the kit's order, as the finish tiles. Each has an enclosure of its own. */
export const FINISH_TILES: readonly { readonly id: string; readonly enclosure: string }[] =
  Object.entries(HARDWARE_PRESETS).map(([id, p]) => ({ id, enclosure: (p.build as HardwareBuild).enclosure }))

/** A slab of each build's own material in a dark socket, its name under it; the one worn has its rim and its lamp lit. */
export function finishTilesMarkup(enclosure: string): string {
  return `<div class="fin-chips" role="group" aria-label="Hardware finish">
    ${FINISH_TILES.map((t) => {
      const name = badgeFor(t.enclosure)
      return `<button class="fin-chip" type="button" data-finish="${t.id}" data-enclosure="${t.enclosure}" aria-pressed="${t.enclosure === enclosure}" aria-label="${name.long}" title="${name.long}"><i class="fin-tile" aria-hidden="true"><b class="fin-slab"></b></i><span aria-hidden="true">${name.short}</span></button>`
    }).join('')}
  </div>`
}

/**
 * Puts on a build by its preset id, for everything that wears one: `saveHardwareBuild` announces it in this tab and the
 * browser tells the others. The switch sound stays the player's. The build already worn is left as it is, with whatever
 * fittings the Studio gave it. Returns whether anything changed.
 */
export function wearFinish(id: string, storage?: Storage | null): boolean {
  if (!Object.hasOwn(HARDWARE_PRESETS, id)) return false
  const next = (HARDWARE_PRESETS as Record<string, { build: HardwareBuild }>)[id].build
  const now = loadHardwareBuild(storage ?? undefined) as HardwareBuild
  if (now.enclosure === next.enclosure) return false
  saveHardwareBuild({ ...next, switchSound: now.switchSound }, storage ?? undefined)
  return true
}

// ── Driving HUD: speed units and the speedometer ──

export const SPEED_UNITS: readonly SpeedUnit[] = ['mph', 'kmh']

/** The Driving HUD section: speed units (`MPH` / `KM/H`) and Show speedometer, set from what is saved. */
export function drivingHudMarkup(unit: SpeedUnit, showSpeedo: boolean): string {
  return `<div class="esc-field esc-half driving-hud" role="group" aria-label="Driving HUD">
    <div class="esc-field-hdr"><h2>Driving HUD</h2></div>
    <div class="esc-row">
      <span class="esc-toggle-copy"><strong>Speed units</strong><small>What the speedometer reads in</small></span>
      <div class="vx-toggle-group speed-units" role="radiogroup" aria-label="Speed units">
        ${SPEED_UNITS.map((u) => `<label><input type="radio" name="realm-speed-unit" value="${u}"${u === unit ? ' checked' : ''}>${speedUnitLabel(u)}</label>`).join('')}
      </div>
    </div>
    ${switchRowMarkup({ cls: 'hud-show-speedo', title: 'Show speedometer', note: 'The speed and gear while you drive', checked: showSpeedo })}
  </div>`
}

/** What the binding needs of the unit radios and the switch (`HTMLInputElement`s in the page). */
export interface PrefInput {
  value: string
  checked: boolean
  addEventListener(type: 'change', listener: () => void): void
}
export interface PrefEvents {
  addEventListener(type: string, listener: () => void): void
  removeEventListener(type: string, listener: () => void): void
}

/**
 * Wires the Driving HUD controls to hud-shell.ts. A change saves through `saveSpeedUnit` / `saveShowSpeedo`, which
 * announce `HUD_PREFS_EVENT` so the speedometer changes while Settings is still open; the event, from here or from
 * anywhere else, puts the controls back in step with what is saved. Returns `sync` (read what is saved now) and `dispose`.
 */
export function bindDrivingHudPrefs(o: {
  units: readonly PrefInput[]
  show: PrefInput
  storage?: StorageLike | null
  events?: PrefEvents | null
}): { sync(): void; dispose(): void } {
  const sync = () => {
    const unit = loadSpeedUnit(o.storage)
    for (const r of o.units) r.checked = r.value === unit
    o.show.checked = loadShowSpeedo(o.storage)
  }
  for (const r of o.units) {
    r.addEventListener('change', () => {
      if (!r.checked) return
      saveSpeedUnit(r.value === 'kmh' ? 'kmh' : 'mph', o.storage)
      sync()
    })
  }
  o.show.addEventListener('change', () => {
    saveShowSpeedo(o.show.checked, o.storage)
    sync()
  })
  o.events?.addEventListener(HUD_PREFS_EVENT, sync)
  sync()
  return { sync, dispose: () => o.events?.removeEventListener(HUD_PREFS_EVENT, sync) }
}

// ── Screen: the typed FPS limit ──

/**
 * How many `ch` the typed FPS limit field's text area is: its placeholder and one spare. The field is monospaced and
 * has no spin buttons (realm-ui.ts hides them), so `ch` is exactly a character; before #1331 a fixed `6.5em` less the
 * spin buttons cut "20 to 360" to "20 to 3".
 */
export function limitFieldCh(placeholder: string): number {
  return placeholder.length + 1
}

// ── Comfort: UI scale ──

/** The UI scale fader's range in percent (hud-shell.ts `applyUiAccess` takes 0.85..1.35) and the marks under it. */
export const UI_SCALE_MIN = 85
export const UI_SCALE_MAX = 135
export const UI_SCALE_MARKS: readonly number[] = [85, 100, 115, 135]
export const pctText = (v: number): string => `${v}%`

// ── Hardware craft (#1372): the player's Finish & Fittings build, read live ──

/** The build's enclosure, as `applyHardwareBuild` writes it (`data-vx-enclosure`). */
export type HardwareEnclosure = 'graphite-walnut' | 'smoke-poly' | 'walnut-bronze' | 'forged-carbon' | 'glazed-ceramic' | 'jade-poly' | 'purple-poly'

/**
 * What the header badge says for each of the seven #1351 builds: the whole name on a desktop, one word on a phone.
 * Only the build's choices are stored (no preset id), so the enclosure names it.
 */
export const HARDWARE_BADGES: Readonly<Record<HardwareEnclosure, { readonly long: string; readonly short: string }>> = {
  'graphite-walnut': { long: 'Obsidian · Walnut', short: 'Obsidian' },
  'smoke-poly': { long: 'Prism Poly', short: 'Prism' },
  'walnut-bronze': { long: 'Bay Mist Horizon', short: 'Bay Mist' },
  'forged-carbon': { long: 'Carbon Low-Pro', short: 'Carbon' },
  'glazed-ceramic': { long: 'Glossy White Ceramic', short: 'Ceramic' },
  'jade-poly': { long: 'Atomic Jade', short: 'Jade' },
  'purple-poly': { long: 'Atomic Purple', short: 'Purple' },
}
/** The see-through builds, whose plate shows its circuit board and its keys their stems. */
export const TRANSLUCENT_ENCLOSURES: readonly HardwareEnclosure[] = ['smoke-poly', 'jade-poly', 'purple-poly']

export const badgeFor = (enclosure: string): { long: string; short: string } =>
  HARDWARE_BADGES[enclosure as HardwareEnclosure] ?? HARDWARE_BADGES['graphite-walnut']

/** What the binding needs of the console (`#realm-sky`, an `HTMLElement` in the page). */
export interface CraftRoot {
  getAttribute(name: string): string | null
  setAttribute(name: string, value: string): void
  removeAttribute(name: string): void
  toggleAttribute(name: string, force?: boolean): boolean
  closest(selector: string): unknown
  readonly style: { setProperty(name: string, value: string): void }
  querySelectorAll(selector: string): Iterable<{ textContent: string | null; setAttribute(name: string, value: string): void; getAttribute(name: string): string | null }>
}
export interface CraftEvents {
  addEventListener(type: string, listener: (e: { key?: string | null }) => void): void
  removeEventListener(type: string, listener: (e: { key?: string | null }) => void): void
}
/** Announced on `window` by whatever edits the build in this tab (a theme picker): `storage` only reaches other tabs. */
export { HARDWARE_BUILD_EVENT }

/**
 * Puts the console on the hardware surface and keeps it in the build the player chose: on mount, on `storage` (another
 * tab's Finish & Fittings), on `focus` and `visibilitychange` (back from `/studio/finish`), on {@link HARDWARE_BUILD_EVENT}
 * (a picker in this tab), and on `sync()` (the console opening). Writes the badge's words, the pressed finish tile and
 * `data-esc-translucent`.
 */
export function bindHardwareBuild(o: {
  root: CraftRoot
  storage?: Storage | null
  win?: CraftEvents | null
  doc?: CraftEvents | null
}): { sync(): string; dispose(): void } {
  o.root.setAttribute('data-vx-surface', 'hardware')
  o.root.setAttribute('data-vx-gpu-ready', '')
  const sync = (): string => {
    const build = applyHardwareBuild(o.root, loadHardwareBuild(o.storage ?? undefined)) ?? loadHardwareBuild(o.storage ?? undefined)
    const enclosure = String(build.enclosure)
    const badge = badgeFor(enclosure)
    const clear = (TRANSLUCENT_ENCLOSURES as readonly string[]).includes(enclosure)
    o.root.toggleAttribute('data-esc-translucent', clear)
    for (const bay of o.root.querySelectorAll('.esc-pane > .esc-field')) {
      bay.setAttribute('data-vx-hw', clear ? 'cavity' : 'none')
      bay.setAttribute('data-vx-flush', '')
    }
    for (const el of o.root.querySelectorAll('.esc-badge-long')) el.textContent = badge.long
    for (const el of o.root.querySelectorAll('.esc-badge-short')) el.textContent = badge.short
    for (const el of o.root.querySelectorAll('.esc-badge')) el.setAttribute('aria-label', `Hardware finish: ${badge.long}. Change it`)
    for (const el of o.root.querySelectorAll('.fin-chip')) el.setAttribute('aria-pressed', String(el.getAttribute('data-enclosure') === enclosure))
    return enclosure
  }
  const onStorage = (e: { key?: string | null }) => { if (e.key == null || e.key === HARDWARE_BUILD_KEY) sync() }
  const onAny = () => { sync() }
  o.win?.addEventListener('storage', onStorage)
  o.win?.addEventListener('focus', onAny)
  o.win?.addEventListener(HARDWARE_BUILD_EVENT, onAny)
  o.doc?.addEventListener('visibilitychange', onAny)
  sync()
  return {
    sync,
    dispose: () => {
      o.win?.removeEventListener('storage', onStorage)
      o.win?.removeEventListener('focus', onAny)
      o.win?.removeEventListener(HARDWARE_BUILD_EVENT, onAny)
      o.doc?.removeEventListener('visibilitychange', onAny)
    },
  }
}

// ── Studio and Finish & Fittings: where the Studio key and the finish bay's Fittings key lead ──

export const STUDIO_ROUTE = '/studio'
export const FINISH_ROUTE = '/studio/finish'
export type SettingsRoute = typeof STUDIO_ROUTE | typeof FINISH_ROUTE

let navHook: ((route: SettingsRoute) => void) | null = null
const navWatchers = new Set<() => void>()
/**
 * The one hook for where the Studio key and the Fittings key go. Unset, they load the same-origin page; the app shell
 * (app-shell.ts `connectSettings`, #1367) sets it to switch modes without a page load (and `null` puts the page load
 * back). Setting it also shows the Studio key.
 */
export function setSettingsNavigator(fn: ((route: SettingsRoute) => void) | null): void {
  navHook = fn
  for (const w of navWatchers) w()
}
/** Hears the hook come and go (the console shows or hides its Studio key). Returns the unsubscribe. */
export function onSettingsNavigator(fn: () => void): () => void {
  navWatchers.add(fn)
  return () => { navWatchers.delete(fn) }
}
/**
 * Whether the Studio can be reached from here. The unified app shell (#1367, on by default on the game page) sets
 * `setSettingsNavigator` once mounted, showing the Studio (`S`) keycap and the Fittings key. When the
 * shell is off (`?appshell=0`) or in standalone checks, `?studio` can still show them for inspection.
 */
export function studioReachable(search: string = globalThis.location?.search ?? ''): boolean {
  return navHook !== null || new URLSearchParams(search).has('studio')
}
/** Goes to `route`: through the hook when one is set, else a same-origin page load. */
export function navigateSettings(route: SettingsRoute, loc: { readonly origin: string; assign(url: string): void } | undefined = globalThis.location): void {
  if (navHook) { navHook(route); return }
  loc?.assign(new URL(route, loc.origin).href)
}

/** What the `S` shortcut reads of a key event. */
export interface ShortcutKey {
  readonly key: string
  readonly repeat?: boolean
  readonly ctrlKey?: boolean
  readonly metaKey?: boolean
  readonly altKey?: boolean
  readonly defaultPrevented?: boolean
}
/** What it reads of the focused element. */
export interface FocusLike { readonly tagName?: string; readonly type?: string; readonly isContentEditable?: boolean }

const NON_TEXT_INPUTS = ['button', 'checkbox', 'radio', 'range', 'submit', 'reset', 'color', 'file', 'image']
/** Whether typing goes into `el`: a text-like input, a textarea, a select, or anything editable. */
export function isTextEntry(el: FocusLike | null | undefined): boolean {
  if (!el) return false
  if (el.isContentEditable) return true
  const tag = (el.tagName ?? '').toUpperCase()
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true
  return tag === 'INPUT' && !NON_TEXT_INPUTS.includes((el.type ?? 'text').toLowerCase())
}
/** Whether a key press while Settings is open is the Studio shortcut: a bare `S`, not into a text field, not held. */
export function isStudioShortcut(e: ShortcutKey, focused: FocusLike | null | undefined): boolean {
  if (e.key !== 's' && e.key !== 'S') return false
  if (e.repeat || e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return false
  return !isTextEntry(focused)
}

/**
 * The header bar: the brand over the build badge (a recessed key that opens the finish tiles in Comfort), the Studio keycap with
 * its carved `S` legend in the corner of its face and an emerald READY pinhole on its housing, and the close key.
 * The `S` legend is a pointer-fine detail: CSS hides it on touch, where there is no keyboard to press it on.
 */
export function craftHeaderMarkup(enclosure: string): string {
  const b = badgeFor(enclosure)
  return `<div class="esc-hdr">
          <div class="esc-title">
            <span class="esc-brand">Voxels.World</span>
            <button class="esc-badge" type="button" data-esc-nav="finish" aria-label="Hardware finish: ${b.long}. Change it" title="Change the hardware finish"><span class="esc-badge-long">${b.long}</span><span class="esc-badge-short">${b.short}</span><i class="esc-badge-led" aria-hidden="true"></i></button>
          </div>
          <span class="esc-leds" aria-hidden="true"><i class="vx-led-pip power" data-on></i><i class="vx-led-pip busy"></i><i class="vx-vents"></i></span>
          <span class="esc-studio-housing">
            <span class="esc-ready" aria-hidden="true"><i class="esc-ready-led"></i>Ready</span>
            <button class="vx-hw-key esc-studio" type="button" data-esc-nav="studio" aria-keyshortcuts="S" title="Open the Studio (S)"><kbd class="esc-studio-legend" aria-hidden="true">S</kbd><i class="esc-studio-icon" aria-hidden="true"></i><span class="esc-studio-lbl">Studio</span></button>
          </span>
          <button class="vx-hw-key esc-close vx-hit-44" type="button" aria-label="Close settings" title="Close settings (Esc)">&times;</button>
        </div>`
}

/** The footer's raised key hints (desktop, fine pointers only): Esc closes, the arrows walk the tabs, Tab moves focus. */
export const KBD_HINTS_MARKUP = `<p class="esc-kbd-hints" aria-hidden="true"><kbd class="vx-craft-kbd">Esc</kbd><span>Close</span><b>·</b><kbd class="vx-craft-kbd">↑</kbd><kbd class="vx-craft-kbd">↓</kbd><span>Tabs</span><b>·</b><kbd class="vx-craft-kbd">Tab</kbd><span>Focus</span></p>`

// ── Phone aperture: the milled fader scrollbar ──

/** The scrollbar's thumb for a scroller: its length and offset along a track `track` long (all in px). */
export function apertureThumb(scrollTop: number, scrollHeight: number, clientHeight: number, track: number, minThumb = 28): { size: number; offset: number; scrollable: boolean } {
  const room = scrollHeight - clientHeight
  if (!(room > 0.5) || !(track > 0) || !(clientHeight > 0)) return { size: Math.max(0, track), offset: 0, scrollable: false }
  // A machined carriage has limited length even for a nearly full viewport.
  const size = Math.min(track, Math.max(minThumb, Math.min(44, (track * clientHeight) / scrollHeight)))
  const travel = track - size
  const at = Math.max(0, Math.min(1, scrollTop / room))
  return { size, offset: travel * at, scrollable: true }
}
/** The `scrollTop` that puts the thumb at `offset` (the inverse of {@link apertureThumb}). */
export function apertureScrollFor(offset: number, scrollHeight: number, clientHeight: number, track: number, minThumb = 28): number {
  const room = scrollHeight - clientHeight
  if (!(room > 0.5)) return 0
  const { size } = apertureThumb(0, scrollHeight, clientHeight, track, minThumb)
  const travel = track - size
  if (!(travel > 0)) return 0
  return Math.max(0, Math.min(room, (offset / travel) * room))
}

export interface ScrollerLike {
  scrollTop: number
  readonly scrollHeight: number
  readonly clientHeight: number
  addEventListener(type: 'scroll', listener: () => void, opts?: AddEventListenerOptions): void
}
export interface PointerLike { readonly clientY: number; readonly pointerId: number; readonly target?: unknown; preventDefault(): void }
export interface WheelLike { readonly deltaY: number; readonly deltaMode?: number; preventDefault(): void }
export interface ScrollPartLike {
  readonly clientHeight: number
  readonly style: { setProperty(name: string, value: string): void }
  setAttribute(name: string, value: string): void
  addEventListener(type: string, listener: (e: Event) => void, opts?: AddEventListenerOptions): void
  setPointerCapture?(id: number): void
  getBoundingClientRect?(): { top: number }
}

/**
 * Binds the aperture's milled scrollbar to its scroller both ways: scrolling (touch, wheel, keys, focus) moves the
 * knurled thumb; dragging the thumb, pressing the track, or turning the wheel over the bar scrolls the panes.
 * The thumb's place is written as `--esc-thumb-size` / `--esc-thumb-at` (px) on the track; `data-scrollable` hides a
 * bar with nothing to scroll. `zoom` is the CSS zoom the bar is drawn at (the HUD scale): pointer and wheel distances
 * arrive in screen pixels and the scroll geometry is in the element's own, so they are divided by it.
 */
export function bindApertureScrollbar(o: { scroller: ScrollerLike; track: ScrollPartLike; thumb: ScrollPartLike; zoom?: () => number }): { sync(): void } {
  const { scroller, track, thumb, zoom = () => 1 } = o
  const sync = () => {
    const t = apertureThumb(scroller.scrollTop, scroller.scrollHeight, scroller.clientHeight, track.clientHeight)
    track.style.setProperty('--esc-thumb-size', `${t.size.toFixed(1)}px`)
    track.style.setProperty('--esc-thumb-at', `${t.offset.toFixed(1)}px`)
    track.setAttribute('data-scrollable', String(t.scrollable))
    track.setAttribute('data-fade-top', String(scroller.scrollHeight > scroller.clientHeight + 1 && scroller.scrollTop > 1))
    track.setAttribute('data-fade-bottom', String(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop > 1))
  }
  const scrollTo = (offset: number) => {
    scroller.scrollTop = apertureScrollFor(offset, scroller.scrollHeight, scroller.clientHeight, track.clientHeight)
    sync()
  }
  scroller.addEventListener('scroll', sync, { passive: true })
  let drag: { id: number; y0: number; at0: number } | null = null
  thumb.addEventListener('pointerdown', (ev: Event) => {
    const e = ev as unknown as PointerLike
    e.preventDefault()
    const t = apertureThumb(scroller.scrollTop, scroller.scrollHeight, scroller.clientHeight, track.clientHeight)
    drag = { id: e.pointerId, y0: e.clientY, at0: t.offset }
    try { thumb.setPointerCapture?.(e.pointerId) } catch { /* a synthetic pointer */ }
  })
  thumb.addEventListener('pointermove', (ev: Event) => {
    const e = ev as unknown as PointerLike
    if (!drag || e.pointerId !== drag.id) return
    scrollTo(drag.at0 + (e.clientY - drag.y0) / zoom())
  })
  const end = (ev: Event) => { const e = ev as unknown as PointerLike; if (drag && e.pointerId === drag.id) drag = null }
  thumb.addEventListener('pointerup', end)
  thumb.addEventListener('pointercancel', end)
  track.addEventListener('pointerdown', (ev: Event) => {
    const e = ev as unknown as PointerLike
    if (e.target === thumb) return
    e.preventDefault()
    const top = track.getBoundingClientRect?.().top ?? 0
    const t = apertureThumb(scroller.scrollTop, scroller.scrollHeight, scroller.clientHeight, track.clientHeight)
    scrollTo((e.clientY - top) / zoom() - t.size / 2)
  })
  track.addEventListener('wheel', (ev: Event) => {
    const e = ev as unknown as WheelLike
    e.preventDefault()
    const line = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? scroller.clientHeight : 1 / zoom()
    scroller.scrollTop = Math.max(0, Math.min(scroller.scrollHeight - scroller.clientHeight, scroller.scrollTop + e.deltaY * line))
    sync()
  }, { passive: false })
  sync()
  return { sync }
}

// ── Radio banks without voxels ──

/**
 * The click cues of the console's radio banks. The kit's toggle group plays them only while it holds the bank, and the
 * console is released to CSS (#1372), so the page plays the same two: `press` as a key goes down under a pointer or
 * Space, `tick` when the choice moves. A choice set from code fires no `change`, so it stays silent.
 */
export function bindBankCues(root: { addEventListener(type: string, listener: (e: Event) => void): void }, cue: (name: 'press' | 'tick', opts?: { target: Element }) => void): void {
  const radioIn = (seat: Element | null | undefined) => seat?.querySelector<HTMLInputElement>(':scope > input[type="radio"]')
  const press = (t: EventTarget | null) => {
    const seat = (t as Element | null)?.closest?.('.vx-toggle-group > label')
    const radio = radioIn(seat)
    if (seat && radio && !radio.matches(':disabled')) cue('press', { target: seat })
  }
  root.addEventListener('pointerdown', (e) => { if ((e as PointerEvent).button === 0) press(e.target) })
  root.addEventListener('keydown', (e) => {
    const k = e as KeyboardEvent
    // A focused radio is the event's target, inside its seat.
    if (k.key === ' ' && !k.repeat) press(k.target)
  })
  root.addEventListener('change', (e) => {
    const t = e.target as HTMLInputElement | null
    if (t?.type === 'radio' && t.closest('.vx-toggle-group')) cue('tick')
  })
}

/** The enclosure of the build saved now (the header's first words, before {@link bindHardwareBuild} keeps them live). */
export const savedEnclosure = (storage?: Storage | null): string => String(loadHardwareBuild(storage ?? undefined).enclosure)

/**
 * The console's hardware craft (#1372), appended after realm-ui.ts's own sheet so it wins at equal specificity.
 * Colours come from the #1351 build tokens (`--vx-craft-*`, set on `#realm-sky` by `applyHardwareBuild`); the one lit
 * colour is `--esc-lit`: the colour-vision accent when one is chosen, else the build's LED, else Vermilion. Only
 * `[aria-selected="true"]` (tabs) and `:has(input:checked)` (option keys) light a groove; hover, focus and press never do.
 */
export const SETTINGS_CRAFT_CSS = /* css */ `
/* ── Build tokens: the build's case, plate, caps and ink drive the console's own hardware tokens ── */
#realm-sky[data-vx-surface="hardware"] {
  --esc-lit: var(--esc-accent, var(--vx-craft-light, var(--vx-vermilion)));
  --esc-lit-glow: color-mix(in srgb, var(--esc-lit) 50%, transparent);
  --esc-groove-dark: linear-gradient(#040506, #111317);
  --esc-trough: linear-gradient(#030405, #0d0f12);
  --esc-cap-ink: var(--vx-craft-cap-ink, #fff);
  --esc-cap-ink-dim: color-mix(in srgb, var(--vx-craft-cap-ink, #fff) 72%, transparent);
  /* Words on the plate take the plate's ink: a cap's is made for the cap (Bay Mist Horizon has cream caps on dark bronze). */
  --esc-ink: var(--vx-hw-ink);
  --esc-ink-dim: var(--vx-hw-ink-dim);
  --esc-stem: transparent;
  --vx-hw-ink: var(--vx-craft-ink, #f5f0e8);
  --vx-hw-ink-dim: color-mix(in srgb, var(--vx-craft-ink, #f5f0e8) 66%, transparent);
  --vx-hw-cap-top: var(--vx-craft-cap);
  --vx-hw-cap-on: var(--vx-craft-cap);
  --vx-hw-cap-ink: var(--vx-craft-cap-ink);
  --vx-hw-cap-side: var(--vx-craft-skirt);
  --vx-hw-face: var(--vx-craft-plate);
  /* Wells, rules and rims follow the build, not the HUD finish (Opal's pale well would sit in a dark build). */
  --vx-hw-well: #0b0d10;
  --vx-hw-rule: color-mix(in srgb, var(--vx-craft-ink, #f5f0e8) 14%, transparent);
  --vx-hw-rim-hi: var(--vx-craft-bevel, #ffffff24);
  --vx-hw-rim-lo: #000000d6;
  padding: 4px var(--vx-craft-rail, 10px);
  border-radius: 7px;
  background: var(--vx-craft-case);
  box-shadow: inset 0 1px var(--vx-craft-bevel, #ffffff24), inset 0 -2px #0007, 0 18px 42px #000a;
}
/* The play deck's own rule has two ids: the cheeks and corners are set again at its weight. */
html:not(.first) #realm > #realm-sky.sky[data-vx-surface="hardware"] {
  padding: 4px var(--vx-craft-rail, 10px);
  border-radius: 7px;
}
#realm-sky[data-vx-surface="hardware"] .esc-plate {
  position: relative;
  isolation: isolate;
  border-radius: 4px;
  /* The shorthand: Forged Carbon's plate token gives each layer a size, which background-image would reject whole. It
     also undoes the Smoke and Opal finishes' 16px PCB tile size. */
  background: var(--vx-craft-plate);
  box-shadow: inset 0 1px #ffffff14, inset 0 0 0 1px #0008;
}
@media (min-width: 641px) and (min-height: 521px) {
  html:not(.first) #realm > #realm-sky.sky[data-vx-surface="hardware"] {
    inline-size: min(1120px, calc(calc(100vw / var(--hud-scale, 1)) - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px) - 24px));
    block-size: min(584px, calc(calc(100dvh / var(--hud-scale, 1)) - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 24px));
  }
  /* The rail is wide enough for the longest legend (AUDIO & SYS) beside its groove. */
  html:not(.first) #realm-sky[data-vx-surface="hardware"] .esc-body { grid-template-columns: 24% minmax(0, 1fr); gap: 22px; }
}
/* Short landscape (a phone on its side): a narrower rail and smaller legends, still clear of the groove. */
@media (orientation: landscape) and (max-height: 520px) {
  html:not(.first) #realm > #realm-sky.sky[data-vx-surface="hardware"] {
    inline-size: min(810px, calc(100vw / var(--hud-scale, 1) - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px) - 24px));
  }
  html:not(.first) #realm-sky[data-vx-surface="hardware"] .part.acts .foot { gap: 5px; }
  html:not(.first) #realm-sky[data-vx-surface="hardware"] .part.acts .foot > :is(.vx-hw-key, .vx-button) { min-inline-size: 48px; padding-inline: 7px; }
  html:not(.first) #realm-sky[data-vx-surface="hardware"] .esc-body { grid-template-columns: 136px minmax(0, 1fr); gap: 10px; }
  html:not(.first) #realm-sky[data-vx-surface="hardware"] .esc-rail { gap: 5px; padding: 6px; }
  html:not(.first) #realm-sky[data-vx-surface="hardware"] .esc-tab { min-block-size: 26px; padding: 4px 8px; gap: 7px; font-size: 10px; }
  html:not(.first) #realm-sky[data-vx-surface="hardware"] .esc-groove { block-size: 14px; inline-size: 4px; }
}

/* ── Translucent builds (Prism Poly, Atomic Jade, Atomic Purple): the board inside shows through the plate ── */
#realm-sky[data-vx-gpu] .esc-plate::before,
#realm-sky[data-vx-gpu] > .vx-screw { display: none; }
#realm-sky[data-vx-enclosure="graphite-walnut"] {
  --esc-cap-ink: #e3e3e2;
  --esc-cap-ink-dim: #afb0b2;
  --esc-ink: #e3e3e2;
  --esc-ink-dim: #afb0b2;
}
/* Grey words in a white console's shaded bays need a darker grey than the kit's, which is mixed for the bright plate. */
#realm-sky[data-vx-enclosure="glazed-ceramic"] { --vx-hw-ink-dim: #39434b; }
#realm-sky[data-vx-gpu][data-vx-enclosure="graphite-walnut"] .esc-brand { color: #e4e5e5; }
#realm-sky[data-vx-gpu][data-vx-enclosure="graphite-walnut"] .esc-pane > .esc-field {
  background: linear-gradient(135deg, #ffffff0a, #ffffff08);
  box-shadow: inset 0 1px 1px #ffffff22, 0 0 0 1.25px #0b0b0c, 0 2px 0 #ffffff28;
}
#realm-sky[data-vx-gpu][data-esc-translucent] :is(.esc-studio-housing, .esc-badge) {
  background: #b4fffa0a;
  box-shadow: inset 0 0 0 1px #a9f8ea33, 0 1px 3px #00191675;
}
#realm-sky[data-vx-gpu] :is(.esc-tod-oled, .esc-kbd-hints kbd.vx-craft-kbd) {
  box-shadow: 0 0 0 1px #000a, inset 0 1px 2px #ffffff4a, 0 1.5px 2px #0006;
}
#realm-sky[data-esc-translucent] { --esc-stem: #ffffff17; --esc-copper: color-mix(in srgb, #d0813f 42%, transparent); }
#realm-sky[data-esc-translucent] .esc-plate::before {
  content: "";
  position: absolute;
  inset: 0;
  z-index: -1;
  pointer-events: none;
  border-radius: inherit;
  background:
    radial-gradient(circle at 16px 16px, #ecd08f 0 2.5px, #7d5f2c 3px 4.5px, #0000 5px),
    radial-gradient(circle at calc(100% - 16px) 16px, #ecd08f 0 2.5px, #7d5f2c 3px 4.5px, #0000 5px),
    radial-gradient(circle at 16px calc(100% - 16px), #ecd08f 0 2.5px, #7d5f2c 3px 4.5px, #0000 5px),
    radial-gradient(circle at calc(100% - 16px) calc(100% - 16px), #ecd08f 0 2.5px, #7d5f2c 3px 4.5px, #0000 5px),
    radial-gradient(circle at 52% 10px, #ecd08f 0 2px, #7d5f2c 2.5px 4px, #0000 4.5px),
    linear-gradient(90deg, #0000 calc(31% - 1px), var(--esc-copper) calc(31% - 1px) 31%, #0000 31%),
    linear-gradient(90deg, #0000 calc(63% - 1px), var(--esc-copper) calc(63% - 1px) 63%, #0000 63%),
    linear-gradient(0deg, #0000 calc(27% - 1px), var(--esc-copper) calc(27% - 1px) 27%, #0000 27%),
    linear-gradient(0deg, #0000 calc(71% - 1px), var(--esc-copper) calc(71% - 1px) 71%, #0000 71%),
    repeating-linear-gradient(135deg, #0000 0 58px, var(--vx-craft-trace, #fff1) 58px 59px),
    repeating-linear-gradient(90deg, #0000 0 37px, var(--vx-craft-trace, #fff1) 37px 38px);
  opacity: 0.85;
}
/* Frosted stems behind each key's legend; the legend stays sharp over them. */
#realm-sky[data-esc-translucent] :is(.esc-tab, .vx-toggle-group > label, .esc-util, .esc-studio, .esc-hold, .part.acts .foot > .home) {
  background-image: linear-gradient(var(--esc-stem) 0 0), linear-gradient(var(--esc-stem) 0 0), var(--vx-craft-cap);
  background-size: 14px 3px, 3px 14px, 100% 100%;
  background-position: center, center, 0 0;
  background-repeat: no-repeat;
  text-shadow: 0 1px 1px #000c;
}
/* Reduced transparency or solid panels: no board, no stems, and an opaque backing under the resin case and plate. */
@media (prefers-reduced-transparency: reduce) {
  #realm-sky .esc-plate::before { display: none; }
  #realm-sky[data-esc-translucent] { --esc-stem: transparent; background-color: #14151a; }
  #realm-sky[data-esc-translucent] .esc-plate { background-color: #13151a; }
}
html[data-vx-solid="1"] #realm-sky .esc-plate::before { display: none; }
html[data-vx-solid="1"] #realm-sky[data-esc-translucent] { --esc-stem: transparent; background-color: #14151a; }
html[data-vx-solid="1"] #realm-sky[data-esc-translucent] .esc-plate { background-color: #13151a; }

/* ── Header: brand over the build badge; the Studio keycap in its housing; the close key ── */
#realm-sky[data-vx-surface="hardware"] .esc-hdr { gap: 10px; padding-block-end: 9px; }
#realm-sky[data-vx-surface="hardware"] .esc-leds { display: none; }
#realm-sky[data-vx-surface="hardware"] .esc-title {
  flex-direction: column;
  align-items: flex-start;
  gap: 5px;
}
#realm-sky .esc-brand {
  font: 700 13px/1.1 var(--vx-font);
  letter-spacing: 0.04em;
  text-transform: none;
  color: var(--vx-hw-ink);
}
#realm-sky .esc-badge {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-block-size: 22px;
  padding: 3px 8px;
  border: 0;
  border-radius: 4px;
  background: linear-gradient(#0007, #0003);
  color: var(--vx-hw-ink-dim);
  font: 600 9.5px/1 var(--vx-mono);
  letter-spacing: 0.1em;
  text-transform: uppercase;
  white-space: nowrap;
  cursor: pointer;
  box-shadow: inset 0 1px 3px #000c, inset 0 0 0 1px #0006, 0 1px 0 var(--vx-craft-bevel, #ffffff24);
}
#realm-sky .esc-badge-short { display: none; }
#realm-sky .esc-badge-led,
#realm-sky .esc-ready-led {
  flex: none;
  inline-size: 5px;
  block-size: 5px;
  border-radius: 50%;
  background: radial-gradient(circle at 40% 35%, #c9ffd9 0 20%, #36d977 55%, #11602f);
  box-shadow: 0 0 4px #36d97799;
}
#realm-sky .esc-badge:focus-visible,
#realm-sky .esc-studio:focus-visible { outline: 2px solid var(--vx-hw-focus, #f4f7fa); outline-offset: 2px; }
@media (hover: hover) and (pointer: fine) {
  #realm-sky .esc-badge:hover { color: var(--vx-hw-ink); }
}
#realm-sky .esc-studio-housing {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  flex: none;
  padding: 3px 4px 3px 7px;
  border-radius: 6px;
  background: linear-gradient(#0006, #0002);
  box-shadow: inset 0 1px 3px #000b, 0 1px 0 var(--vx-craft-bevel, #ffffff24);
}
#realm-sky .esc-ready {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font: 600 7px/1 var(--vx-mono);
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: var(--vx-hw-ink-dim);
}
/* While settings apply, the READY pinhole turns amber (the status line says what). */
#realm-sky:has(.esc-applying:not([hidden])) .esc-ready-led { background: radial-gradient(circle at 40% 35%, #fff0c9 0 20%, #ffb13b 55%, #7a4a0c); box-shadow: 0 0 4px #ffb13b99; }
#realm-sky .esc-studio {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-block-size: 32px;
  padding: 6px 13px 6px 24px;
  border-radius: 5px;
  background: var(--vx-craft-cap);
  color: var(--esc-cap-ink);
  font: 600 12px/1 var(--vx-font);
  letter-spacing: 0.02em;
  text-transform: none;
  box-shadow: inset 0 1px #ffffff2e, inset 0 -2px #0006, 0 3px 0 var(--vx-craft-skirt, #101014), 0 4px 6px #0008;
}
#realm-sky .esc-studio:active { transform: translateY(2px); box-shadow: inset 0 1px #ffffff2e, inset 0 -1px #0006, 0 1px 0 var(--vx-craft-skirt, #101014); }
/* The carved S: a small muted legend folded into the top-left corner of the Studio key's face. */
#realm-sky kbd.esc-studio-legend {
  position: absolute;
  top: 4px;
  left: 6px;
  padding: 0;
  background: none;
  box-shadow: none;
  font: 700 8.5px/1 var(--vx-mono);
  color: color-mix(in srgb, var(--esc-cap-ink) 58%, transparent);
  text-shadow: 0 1px 0 #ffffff1c, 0 -1px 0 #0009;
}
#realm-sky .esc-studio-icon {
  inline-size: 14px;
  block-size: 11px;
  background:
    linear-gradient(currentColor 0 0) 0 100% / 2px 55% no-repeat,
    linear-gradient(currentColor 0 0) 4px 100% / 2px 85% no-repeat,
    linear-gradient(currentColor 0 0) 8px 100% / 2px 40% no-repeat,
    linear-gradient(currentColor 0 0) 12px 100% / 2px 70% no-repeat;
  opacity: 0.85;
}
#realm-sky[data-vx-surface="hardware"] .esc-close {
  inline-size: 32px;
  block-size: 32px;
  border-radius: 5px;
  background: var(--vx-craft-cap);
  color: var(--esc-cap-ink);
  box-shadow: inset 0 1px #ffffff2e, inset 0 -2px #0006, 0 0 0 2px #0007, 0 3px 0 var(--vx-craft-skirt, #101014);
}
/* Until the Studio can be reached (settings-console.ts studioReachable) the console has no Studio key, and the badge only names the build. */
#realm-sky[data-esc-studio="off"] .esc-studio-housing { display: none; }
#realm-sky .esc-badge:disabled { cursor: default; }
/* No keyboard on touch: the S legend and its hint go; the Studio key stays. Touch keys keep their 36 and 44 px. */
@media (pointer: coarse) {
  #realm-sky kbd.esc-studio-legend { display: none; }
  #realm-sky .esc-studio { padding-inline-start: 12px; }
  #realm-sky[data-vx-surface="hardware"] .esc-close { inline-size: 36px; block-size: 36px; }
}

/* ── Tabs: each key seated in a cavity, a milled LED groove dark at rest, lit only on the selected tab ── */
#realm-sky[data-vx-surface="hardware"] .esc-rail {
  gap: 7px;
  padding: 9px;
  border-radius: 6px;
  background: var(--esc-trough);
  box-shadow: inset 0 2px 5px #000d, inset 0 0 0 1px #0009, 0 1px 0 var(--vx-craft-bevel, #ffffff24);
}
#realm-sky[data-vx-surface="hardware"] .esc-tab {
  justify-content: flex-start;
  gap: 10px;
  padding: 6px 10px;
  border-radius: 4px;
  background: var(--vx-craft-cap);
  color: var(--esc-cap-ink-dim);
  font: 700 11.5px/1.1 var(--vx-font);
  letter-spacing: 0.04em;
  box-shadow: inset 0 1px #ffffff26, inset 0 -2px #0007, 0 0 0 2px #000a, 0 3px 0 var(--vx-craft-skirt, #101014);
}
#realm-sky[data-vx-surface="hardware"] .esc-tab[aria-selected="true"] {
  color: var(--esc-cap-ink);
  box-shadow: inset 0 2px 4px #0009, inset 0 -1px #ffffff12, 0 0 0 2px #000a, 0 1px 0 var(--vx-craft-skirt, #101014);
}
/* The pass moves the face inside a fixed socket. Keep the socket
   still from the first layout measurement, before data-vx-gpu lands.
   Animating the CSS fallback's offset also moves the LED and its clip. */
html[data-vx-hwui="1"] #realm-sky[data-vx-gpu-ready] .esc-rail .esc-tab {
  transform: none;
  transition-property: opacity;
}
#realm-sky .esc-groove {
  position: relative;
  flex: none;
  inline-size: 5px;
  block-size: 18px;
  border-radius: 3px;
  background: var(--esc-groove-dark);
  box-shadow: inset 0 1px 2px #000, inset 0 0 0 1px #0008, 0 1px 0 #ffffff1c;
}
#realm-sky .esc-tab[aria-selected="true"] .esc-groove {
  background: linear-gradient(color-mix(in srgb, var(--esc-lit) 70%, #fff), var(--esc-lit) 45%, color-mix(in srgb, var(--esc-lit) 70%, #000));
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--vx-craft-ink, #fff) 40%, transparent), inset 0 1px 2px #0006, 0 0 4px var(--esc-lit-glow);
}

/* ── Option keys: every bank's keys get the same cavity and groove; the checked key's groove is lit ── */
#realm-sky[data-vx-surface="hardware"] .vx-toggle-group {
  gap: 7px;
  padding: 6px;
  border-radius: 6px;
  background: var(--esc-trough);
  box-shadow: inset 0 2px 4px #000c, inset 0 0 0 1px #0009, 0 1px 0 var(--vx-craft-bevel, #ffffff24);
}
#realm-sky[data-vx-surface="hardware"] .vx-toggle-group > label {
  position: relative;
  min-block-size: 30px;
  padding: 6px 8px 6px 18px;
  border-radius: 4px;
  background: var(--vx-craft-cap);
  color: var(--esc-cap-ink-dim);
  font: 600 11px/1.1 var(--vx-font);
  letter-spacing: 0.02em;
  text-transform: none;
  box-shadow: inset 0 1px #ffffff26, inset 0 -2px #0007, 0 0 0 2px #000a, 0 3px 0 var(--vx-craft-skirt, #101014);
}
#realm-sky .esc-option-led {
  position: absolute;
  inset-inline-start: 7px;
  top: 50%;
  translate: 0 -50%;
  width: 4px;
  height: 14px;
  border-radius: 2px;
  pointer-events: none;
}
#realm-sky[data-vx-gpu] .vx-toggle-group { background: transparent; box-shadow: none; }
#realm-sky[data-vx-gpu] .vx-toggle-group > label::after { content: none; }
#realm-sky[data-vx-surface="hardware"] .vx-toggle-group > label::after {
  content: "";
  position: absolute;
  top: 50%;
  left: 7px;
  inline-size: 4px;
  block-size: 14px;
  margin: 0;
  translate: 0 -50%;
  border-radius: 2px;
  background: var(--esc-groove-dark);
  box-shadow: inset 0 1px 2px #000, inset 0 0 0 1px #0008, 0 1px 0 #ffffff1c;
}
#realm-sky[data-vx-surface="hardware"] .vx-toggle-group > label:has(input:checked) {
  background: var(--vx-craft-cap);
  color: var(--esc-cap-ink);
  box-shadow: inset 0 2px 4px #0009, inset 0 -1px #ffffff12, 0 0 0 2px #000a, 0 1px 0 var(--vx-craft-skirt, #101014);
}
#realm-sky[data-vx-surface="hardware"] .vx-toggle-group > label:has(input:checked)::after {
  background: linear-gradient(color-mix(in srgb, var(--esc-lit) 70%, #fff), var(--esc-lit) 45%, color-mix(in srgb, var(--esc-lit) 70%, #000));
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--vx-craft-ink, #fff) 40%, transparent), inset 0 1px 2px #0006, 0 0 4px var(--esc-lit-glow);
}
#realm-sky[data-esc-translucent] .vx-toggle-group > label:has(input:checked) {
  background-image: linear-gradient(var(--esc-stem) 0 0), linear-gradient(var(--esc-stem) 0 0), var(--vx-craft-cap);
}

/* ── Sections sit in recessed bays ── */
#realm-sky[data-vx-surface="hardware"] .esc-pane > .esc-field {
  padding: 9px 11px 11px;
  border-radius: 6px;
  background: linear-gradient(#0000002e, #00000014 96px);
  box-shadow: inset 0 1px 3px #0008, inset 0 0 0 1px #0005, 0 1px 0 var(--vx-craft-bevel, #ffffff24);
}
#realm-sky[data-vx-surface="hardware"] .esc-pane > * + .esc-field { padding-block-start: 9px; }
#realm-sky[data-vx-surface="hardware"] .esc-pane.world { flex-flow: row wrap; align-items: stretch; gap: 10px; }
#realm-sky[data-vx-surface="hardware"] .esc-pane.world > .esc-field { flex: 1 1 240px; }
#realm-sky[data-vx-surface="hardware"] .esc-pane.world > .esc-tod { flex: 2 1 360px; }
#realm-sky[data-vx-surface="hardware"] .esc-pane.world > .esc-look { flex-basis: 100%; }
#realm-sky .esc-pane.world > .sky-shared { flex: 0 0 100%; grid-column: 1 / -1; }

@media (min-width: 1000px) and (min-height: 620px) and (pointer: fine) {
  /* Both desktop cases span 89.5% of the 16:9 view. Leave more sky
     above the case, returning to centre if larger text needs the space. */
  html:not(.first) #realm > #realm-sky.sky[data-vx-surface="hardware"] {
    inline-size: min(1164px, calc(100vw / var(--hud-scale, 1) - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px) - 24px));
    top: clamp(50%, calc(100% - 304px - env(safe-area-inset-bottom, 0px)), 54.9%);
  }
  html:not(.first) #realm-sky[data-vx-surface="hardware"] .esc-rail {
    padding: 18px; gap: 10px;
  }
  html:not(.first) #realm-sky[data-vx-surface="hardware"] .esc-body { grid-template-columns: 26% minmax(0, 1fr); gap: 28px; }
  html:not(.first) #realm-sky[data-vx-surface="hardware"] .esc-pane.world {
    display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.42fr);
    gap: 14px 16px;
  }
  html:not(.first) #realm-sky .esc-pane.world > .esc-field:has(.weather, .themes) { grid-column: 1 / -1; }
  html:not(.first) #realm-sky .esc-pane.world .esc-field:has(.weather) { width: max(392px, 50%); max-width: 100%; }
  html:not(.first) #realm-sky .esc-pane.world .weather { align-self: start; }
  html:not(.first) #realm-sky .esc-pane.world .themes { grid-template-columns: repeat(7, minmax(0, 1fr)); }
  html:not(.first) #realm-sky .esc-pane.world .themes > label { font-size: 10px; padding-inline: 12px 4px; }
  html:not(.first) #realm-sky .esc-pane::before {
    content: attr(data-title); text-transform: uppercase; font-size: 15px; font-weight: 600;
    grid-column: 1 / -1; letter-spacing: .03em; padding: 5px 2px 0;
  }
  html:not(.first) #realm-sky .esc-pane.world[hidden] { display: none; }
  html:not(.first) #realm-sky .esc-rail .esc-tab { font-size: 15px; padding-inline: 14px; }
  html:not(.first) #realm-sky[data-vx-surface="hardware"] .esc-pane .vx-toggle-group { padding: 2px; }
  html:not(.first) #realm-sky[data-vx-surface="hardware"] .esc-pane .vx-toggle-group > label {
    min-block-size: 40px; font-size: 13px; letter-spacing: 0;
  }
  html:not(.first) #realm-sky[data-vx-surface="hardware"] .world .themes > label { font-size: 11px; }
  html:not(.first) #realm-sky .esc-pane .vx-button {
    text-transform: none; font-size: 13px; min-height: 40px; letter-spacing: 0;
  }
}
/* ── Faders: a chamfered metal cap riding a milled slot over a frosted segmented LED strip ── */
#realm-sky .esc-fader .esc-slider { block-size: 40px; }
#realm-sky .esc-fader .esc-slider::before,
#realm-sky .esc-fader .esc-slider::after {
  content: "";
  position: absolute;
  left: 8px;
  right: 8px;
  block-size: 7px;
  pointer-events: none;
  background:
    repeating-linear-gradient(90deg, var(--vx-hw-ink-dim) 0 1px, #0000 1px calc((100% - 1px) / var(--fader-major, 4))) 0 0 / 100% 100% no-repeat,
    repeating-linear-gradient(90deg, color-mix(in srgb, var(--vx-hw-ink) 30%, transparent) 0 1px, #0000 1px calc((100% - 1px) / var(--fader-minor, 20))) 0 100% / 100% 4px no-repeat;
}
#realm-sky .esc-fader .esc-slider::before { top: 2px; }
#realm-sky .esc-fader .esc-slider::after { bottom: 2px; scale: 1 -1; }
/* The trough is dark smoked acrylic on every build, Glossy White Ceramic too: the LEDs need the dark to read. */
#realm-sky .esc-fader .esc-fader-track {
  block-size: 12px;
  margin-inline: 2px;
  border-radius: 6px;
  background:
    repeating-linear-gradient(90deg, #ffffff14 0 14px, #0000 14px 18px) 4px 4px / calc(100% - 8px) 4px no-repeat,
    linear-gradient(#030405, #0d0f12);
  box-shadow: inset 0 2px 3px #000, inset 0 0 0 1px #000c, 0 1px 0 var(--vx-craft-bevel, #ffffff24);
}
#realm-sky .esc-fader .esc-fader-fill {
  left: 4px;
  top: 4px;
  block-size: 4px;
  inline-size: calc(var(--fader-pct) * (100% - 8px));
  border-radius: 2px;
  background: repeating-linear-gradient(90deg, color-mix(in srgb, var(--esc-lit) 22%, #fff6e6) 0 14px, #0000 14px 18px);
  box-shadow: none;
  filter: drop-shadow(0 0 2px var(--esc-lit-glow));
}
#realm-sky .esc-fader .esc-fader-thumb {
  inline-size: 16px;
  block-size: 32px;
  margin-top: -16px;
  margin-left: -8px;
  border-radius: 3px;
  background:
    linear-gradient(90deg, #0000 44%, #0008 44% 56%, #0000 56%) center / 100% 70% no-repeat,
    var(--vx-craft-carriage, linear-gradient(90deg, #292d34, #a2a8ac 27%, #565d65 48%, #34393e 85%));
  box-shadow: inset 1px 1px 0 #ffffffb0, inset -1px -1px 0 #0009, inset 0 0 0 2px #ffffff1a, 0 3px 6px #000b;
}
#realm-sky .esc-fader .esc-fader-thumb::after { top: 9px; bottom: 9px; background: var(--esc-lit); box-shadow: none; }
/* The recessed smoked-glass amber OLED clock. */
#realm-sky output.esc-tod-oled {
  flex: none;
  min-inline-size: 92px;
  padding: 7px 11px;
  border-radius: 5px;
  background: linear-gradient(#140b05, #070403);
  color: #ffac3d;
  font: 600 22px/1 var(--vx-mono);
  font-variant-numeric: tabular-nums;
  text-align: center;
  letter-spacing: 0.04em;
  text-shadow: 0 0 6px #ff8a1f8c;
  box-shadow: inset 0 2px 5px #000, inset 0 0 0 1px #ff9a3a24, 0 0 0 2px #000a, 0 1px 0 var(--vx-craft-bevel, #ffffff24);
}

/* Every other readout is the same amber glass as the clock: percentages, degrees and the typed numbers. */
#realm-sky[data-vx-surface="hardware"] .esc-pane :is(output.vx-oled.vermilion, .esc-num, .limit-typed input.limit-fps) {
  color: #ffac3d;
  background: linear-gradient(#140b05, #070403);
  border: 0;
  border-radius: 5px;
  box-shadow: inset 0 2px 4px #000, inset 0 0 0 1px #ff9a3a24, 0 0 0 1px #000a, 0 1px 0 var(--vx-craft-bevel, #ffffff24);
  text-shadow: 0 0 6px #ff8a1f66;
}
#realm-sky[data-vx-surface="hardware"] .esc-pane :is(output.fps-here, output.setup-auto) { color: var(--esc-ink-dim); font: 500 11px/1.2 var(--vx-craft-font); letter-spacing: 0; }

/* ── A key in a pane is the same cap as the ones in the banks ── */
#realm-sky[data-vx-surface="hardware"] .esc-pane :is(.vx-button, .esc-reset-keys, .esc-fittings) {
  justify-content: center;
  background: var(--vx-craft-cap);
  color: var(--esc-cap-ink);
  font: 600 11px/1.1 var(--vx-craft-font, var(--vx-font));
  letter-spacing: 0;
  text-transform: none;
}
#realm-sky[data-vx-surface="hardware"] .esc-pane :is(.esc-toggle-copy strong, .gfx-toggles .r-title, .res-auto .r-title, .bind-lbl, .aim-lbl) {
  font: 550 12.5px/1.25 var(--vx-craft-font, var(--vx-font));
  letter-spacing: -.012em;
  text-transform: none;
  color: var(--esc-ink);
}
#realm-sky[data-vx-surface="hardware"] .esc-pane :is(.esc-toggle-copy small, .gfx-note, .esc-sub-note, .limit-hint, .limit-typed, .aim-lbl small) {
  font: 400 11.5px/1.3 var(--vx-craft-font, var(--vx-font));
  letter-spacing: -.005em;
  color: var(--esc-ink-dim);
}
#realm-sky[data-vx-surface="hardware"] .bind-group-title { font: 500 11.25px/1.2 var(--vx-craft-font, var(--vx-font)); letter-spacing: 0; color: var(--esc-ink-dim); }
#realm-sky .comfort-switches { gap: 8px; }
#realm-sky .audio-faders { display: grid; gap: 9px; }
#realm-sky .esc-tod .esc-fader { --fader-minor: 24; }
/* A printed number stands on a tick: every 5% on these two, whose marks are not even quarters. */
#realm-sky .esc-fader:has(.ui-scale) { --fader-major: 10; --fader-minor: 10; }
#realm-sky .esc-fader:has(input.res) { --fader-major: 14; --fader-minor: 14; }

/* ── Footer: raised key hints left; Back, Report a bug, Credits, Unstuck, Hold to reset and Resume right ── */
#realm-sky[data-vx-surface="hardware"] .esc-foot {
  display: flex;
  align-items: center;
  gap: 12px;
  padding-block-start: 10px;
}
#realm-sky .esc-kbd-hints {
  display: flex;
  align-items: center;
  gap: 5px;
  flex: none;
  margin: 0;
  font: 500 10.5px/1 var(--vx-font);
  color: var(--vx-hw-ink-dim);
  white-space: nowrap;
}
#realm-sky .esc-kbd-hints b { font-weight: 400; opacity: 0.6; }
#realm-sky .esc-kbd-hints kbd.vx-craft-kbd { margin-block-end: 3px; }
@media (pointer: coarse), (max-width: 760px) { #realm-sky .esc-kbd-hints { display: none; } }
html.first #realm-sky .esc-kbd-hints { display: none; }
#realm-sky[data-vx-surface="hardware"] .part.acts .foot {
  flex: 1 1 auto;
  justify-content: flex-end;
  gap: 7px;
  margin-inline-start: auto;
}
#realm-sky[data-vx-surface="hardware"] .part.acts .foot > :is(.vx-hw-key, .vx-button) {
  min-block-size: 32px;
  padding: 6px 11px;
  border-radius: 5px;
  font: 600 11px/1 var(--vx-font);
  letter-spacing: 0.01em;
  text-transform: none;
  white-space: nowrap;
  box-shadow: inset 0 1px #ffffff26, inset 0 -2px #0007, 0 0 0 2px #000a, 0 3px 0 var(--vx-craft-skirt, #101014);
}
@media (pointer: coarse) {
  #realm-sky[data-vx-surface="hardware"] .part.acts .foot > :is(.vx-hw-key, .vx-button) { min-block-size: 44px; }
}
#realm-sky[data-vx-surface="hardware"] .part.acts .foot > :is(.esc-util, .home) {
  background: var(--vx-craft-cap);
  color: var(--esc-cap-ink);
}
#realm-sky[data-vx-surface="hardware"] .part.acts .foot > .home { order: -1; }
/* Hold to reset world: a recessed dark-smoked groove milled into the key face that fills red while held. */
#realm-sky[data-vx-surface="hardware"] .esc-hold {
  margin-inline-start: 0;
  min-inline-size: 140px;
  flex-direction: column-reverse;
  gap: 5px;
  padding: 6px 12px 7px;
  background: var(--vx-craft-cap);
  color: var(--esc-cap-ink-dim);
  font: 600 10.5px/1 var(--vx-font);
  letter-spacing: 0.01em;
}
#realm-sky[data-vx-surface="hardware"] .esc-hold-bar {
  block-size: 5px;
  border-radius: 3px;
  background: linear-gradient(#030405, #101216);
  box-shadow: inset 0 1px 2px #000, inset 0 0 0 1px #000a, 0 1px 0 #ffffff1c;
}
#realm-sky[data-vx-surface="hardware"] .esc-hold-bar > .vx-hold-fill {
  inset: 1px;
  border-radius: 2px;
  background: linear-gradient(90deg, #a3160b, #ff3a22);
  box-shadow: none;
}
#realm-sky[data-vx-surface="hardware"] .esc-hold[data-holding="true"] { color: var(--esc-cap-ink); }
#realm-sky[data-vx-surface="hardware"] .esc-resume {
  min-inline-size: 96px;
  justify-content: center;
  background: var(--vx-craft-primary, var(--vx-vermilion));
  color: var(--vx-craft-primary-ink, var(--vx-vermilion-ink));
  font-weight: 700;
}

@media (min-width: 1000px) and (min-height: 620px) and (pointer: fine) {
  /* The console's own width determines whether the six banks fit at full
     size. A player can enlarge the HUD independently of the viewport. */
  html:not(.first) #realm > #realm-sky.sky[data-vx-surface="hardware"] {
    container: settings / size;
    /* The root HUD stops shrinking at 1300. The case keeps its drawing
       scale for the last few percent before the compact layout takes over. */
    zoom: clamp(.93, min(100vw / 1300px, 100dvh / 730px), 1);
    padding: 8px 28px 9px; border-radius: 9px;
    block-size: min(586px, calc(100dvh / var(--hud-scale, 1) - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 24px));
  }
  @container settings (min-width: 1060px) and (min-height: 550px) {
    #realm-sky[data-vx-surface="hardware"] .esc-plate {
      padding: 9px 12.5px 8px; gap: 13px;
    }
    #realm-sky[data-vx-surface="hardware"] .esc-hdr {
      margin-inline: -12.5px; padding: 0 16.5px 12px 18.5px; gap: 8px;
      border-bottom-color: #080a0bde; box-shadow: 0 1px #ffffff26;
    }
    #realm-sky[data-esc-translucent][data-vx-gpu] .esc-hdr {
      border-bottom-color: #0c3838b8;
      box-shadow: 0 1px #71decb64, 0 -2px 3px #6dbdad35;
    }
    #realm-sky .esc-brand { font: 620 17px/1.15 var(--vx-craft-font); letter-spacing: -.009em; position: relative; top: .5px; }
    #realm-sky .esc-badge {
      font: 400 11px/1 var(--vx-craft-font); letter-spacing: -.017em; min-height: 20px;
      padding: 3px 7px; background: #0003;
    }
    #realm-sky .esc-ready { align-self: start; margin-top: 5px; font-weight: 500; letter-spacing: 0; }
    #realm-sky[data-vx-gpu][data-esc-translucent] .esc-studio-housing {
      box-shadow: 0 3px 2px #00171388, 0 0 0 2px #5ea59d75, inset 0 2px 3px #102d2b, inset 1px -1px 1px #78cfbf55;
    }
    #realm-sky .esc-studio-housing { gap: 5px; padding: 1px 5px 1px 9px; border-radius: 9px; }
    #realm-sky .esc-studio { min-height: 43px; font: 550 13px/1 var(--vx-craft-font); letter-spacing: 0; padding: 4px 14px 7px 19px; border-radius: 8px; }
    #realm-sky kbd.esc-studio-legend {
      top: 8px; left: 10px; font-size: 10px;
      color: color-mix(in srgb, var(--esc-cap-ink) 86%, transparent);
      text-shadow: 0 1px 0 #ffffff1c, 0 -1px 1px #000b;
    }
    #realm-sky .esc-studio-icon {
      width: 18px; height: 15px; border-radius: 2px;
      background: currentColor;
      mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 18 15'%3E%3Cpath fill-rule='evenodd' d='M0 0h18v15H0zM2 2v3h10V2zM14 2v2h2V2zM4 6v7h1V6zM8 6v7h1V6zM12 6v7h1V6zM3 8v2h3V8zM7 10v2h3v-2zM11 7v2h3V7z'/%3E%3C/svg%3E") center / contain no-repeat;
    }
    #realm-sky[data-vx-surface="hardware"] .esc-close { width: 43px; height: 43px; font: 400 21px/1 var(--vx-craft-font); padding-block: 0 4px; border-radius: 8px; }
    html:not(.first) #realm-sky[data-vx-surface="hardware"] .esc-body { grid-template-columns: 27.2% minmax(0, 1fr); gap: 25px; }
    html:not(.first) #realm-sky[data-vx-surface="hardware"] .esc-rail { padding: 21.5px 19.75px 20px; gap: 6px; border-radius: 10px; }
    html:not(.first) #realm-sky .esc-rail .esc-tab {
      padding-inline: 14px; padding-block: 5.25px 6.75px; gap: 11.5px; border-radius: 8px;
      font: 683 16.25px/1.1 var(--vx-craft-font); letter-spacing: -.023em; color: var(--esc-cap-ink);
    }
    #realm-sky .esc-body::after {
      content: ""; position: absolute; inset: -13px auto -13px calc(27.2% + 12px);
      width: 2px; pointer-events: none; background: linear-gradient(90deg, #0006, #fff1);
    }
    #realm-sky .esc-body { position: relative; overflow: clip; overflow-clip-margin: 13px; }
    #realm-sky .esc-tab .esc-groove { inline-size: 6.25px; block-size: 29px; margin: 1.5px .25px 0; }
    #realm-sky .esc-aperture > .esc-panes { padding: 0 1px; }
    /* The other five panes: World & sky's bays, two to a row where a control needs no more (.esc-half). */
    html:not(.first) #realm-sky[data-vx-surface="hardware"] .esc-pane:not(.world) {
      display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); align-content: start; gap: 11.8px 11px;
    }
    #realm-sky .esc-pane:not(.world)::before,
    #realm-sky .esc-pane:not(.world) > :not(.esc-half) { grid-column: 1 / -1; }
    #realm-sky .gfx-setup-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 14px; }
    #realm-sky .setups { grid-template-columns: repeat(5, minmax(0, 1fr)); }
    #realm-sky .limits { grid-template-columns: 1.6fr repeat(3, minmax(0, 1fr)); }
    #realm-sky :is(.setups, .limits) > label.wide { grid-column: auto; }
    #realm-sky :is(.gfx-toggles, .comfort-switches) { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 9px 30px; }
    #realm-sky .audio-levels .comfort-switches { grid-template-columns: minmax(0, 1fr); }
    #realm-sky .audio-faders { grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 24px; }
    #realm-sky .mouse-aim { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px 30px; }
    #realm-sky .mouse-aim > :not(.aim-row) { grid-column: 1 / -1; }
    #realm-sky .bind-list { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px 30px; align-items: start; }
    #realm-sky .fin-chips { grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 11px; }
    #realm-sky .sys-grid { display: flex; flex-wrap: wrap; gap: 7px; }
    html:not(.first) #realm-sky[data-vx-surface="hardware"] .esc-pane:not(.world) .vx-button { flex: none; padding-inline: 15px; }
    html:not(.first) #realm-sky[data-vx-surface="hardware"] .esc-pane.world {
      grid-template-columns: minmax(0, 33%) minmax(0, 1fr);
      grid-template-rows: 27px repeat(4, 82px);
      gap: 11.8px 11px;
    }
    html:not(.first) #realm-sky .esc-pane::before {
      font: 605 16.75px/1.15 var(--vx-craft-font); letter-spacing: -.022em; color: var(--esc-ink); padding: 1.5px 0 0;
    }
    #realm-sky[data-vx-surface="hardware"] .esc-pane > .esc-field {
      padding: 8px 12px 9px; gap: 6px; border-radius: 8px;
    }
    #realm-sky .esc-pane :is(h2, h3) { font: 500 11.25px/1.2 var(--vx-craft-font); letter-spacing: -.024em; color: var(--esc-ink-dim); }
    html:not(.first) #realm-sky .esc-pane.world .esc-field:has(.weather) { box-sizing: border-box; width: 47.7%; min-width: 0; padding-block: 8.5px; }
    html:not(.first) #realm-sky[data-vx-surface="hardware"] .esc-pane .vx-toggle-group { padding: 0; gap: 6.5px; }
    #realm-sky .world .modes { grid-template-columns: 1.03fr 1fr 1.22fr; }
    html:not(.first) #realm-sky .esc-pane.world .themes { grid-template-columns: 1.12fr 1.46fr 0.99fr 1.01fr 1.20fr 1.36fr 1.32fr; }
    #realm-sky .world .weather { grid-template-columns: 1.10fr 1.30fr 0.98fr 1.02fr; }
    #realm-sky .world .window-fx { grid-template-columns: 1.4fr 1fr 1fr; }
    html:not(.first) #realm-sky[data-vx-surface="hardware"] .esc-pane .vx-toggle-group > label,
    html:not(.first) #realm-sky .esc-pane .vx-button {
      font: 548 13.42px/1.1 var(--vx-craft-font); letter-spacing: -.033em; min-height: 43px; padding-inline: 16.3px 10.7px; padding-block: 2.5px 6.5px;
      color: var(--esc-cap-ink); border-radius: 6.5px;
    }
    #realm-sky .esc-pane .esc-option-led { left: 11.2px; width: 5.25px; height: 18.5px; margin-top: -1px; border-radius: 3px; }
    html:not(.first) #realm-sky[data-vx-lighting-mode="off"] .esc-rail .esc-tab:not([aria-selected="true"]),
    html:not(.first) #realm-sky[data-vx-lighting-mode="off"] .esc-pane .vx-toggle-group > label:not(:has(input:checked)) {
      color: var(--esc-cap-ink-dim);
    }
    #realm-sky .world .win-fx { margin-right: -5px; }
    html:not(.first) #realm-sky[data-vx-surface="hardware"] .world .weather > label { padding-inline: 14.4px 11.6px; }
    #realm-sky .world .esc-field:has(.capture-row) { margin-left: 6px; }
    #realm-sky .world .capture-row { justify-content: start; gap: 7px; }
    html:not(.first) #realm-sky .world .capture-row > .vx-button { flex: none; padding-inline: 15px; }
    #realm-sky .esc-panes .esc-fader .esc-fader-track {
      height: 9px; margin-left: 5px;
      background: linear-gradient(#050708, #0d1818); box-shadow: inset 0 1px 2px #000, 0 1px 1px #b5e0e05e;
    }
    /* Each acrylic diffuser has two round ends. Both rows start at the
       same stop so the fill follows the carriage between detents. */
    #realm-sky .esc-panes .esc-fader .esc-fader-track::before,
    #realm-sky .esc-panes .esc-fader .esc-fader-fill {
      content: ""; position: absolute; left: 4px; top: 2.5px; height: 5px;
      background:
        radial-gradient(circle at 2.5px 50%, currentColor 2px, transparent 2.7px),
        radial-gradient(circle at 22.8px 50%, currentColor 2px, transparent 2.7px),
        linear-gradient(90deg, transparent 2.5px, currentColor 2.5px 22.8px, transparent 22.8px);
      background-size: 28.4px 100%; background-position: -6.75px 0;
      color: #ffe8c7; filter: drop-shadow(0 0 3.5px #ffba61a6);
    }
    #realm-sky .esc-panes .esc-fader .esc-fader-track::before { right: 4px; color: #ffffff04; }
    #realm-sky .esc-panes .esc-fader .esc-fader-thumb {
      border-radius: 2px;
      border: 1px solid #251b0d8f;
      box-shadow: inset 1px 1px #fff9, inset -1px -1px #fff6, 0 2px 4px #000b, 3px 1px 6px #0007;
      background: linear-gradient(115deg, #fff5, #0002 42%, #fff3 90%),
        linear-gradient(90deg, #0005, #ffffff25 36%, #fff8 48%, #0008 51%, #0002 78%, #fff7),
        var(--vx-craft-carriage, linear-gradient(90deg, #292d34, #a2a8ac 27%, #565d65 48%, #34393e 85%));
    }
    #realm-sky[data-vx-enclosure="jade-poly"] .esc-panes .esc-fader .esc-fader-thumb {
      background: linear-gradient(102deg, #ffefca44, transparent 53%, #ffde9c4a),
        linear-gradient(90deg, #64461f, #b18d54 39%, #ebd098 47%, #725634 52%, #b5945e 84%, #956932);
    }
    #realm-sky .esc-panes .esc-fader .esc-fader-thumb::after { content: none; }
    #realm-sky .esc-tod .esc-fader-row { gap: 18px; margin-top: -3px; }
    #realm-sky .esc-fader .esc-slider { block-size: 36px; }
    #realm-sky .esc-panes .esc-fader { gap: 2px; }
    #realm-sky .esc-fader .esc-fader-scale { font: 400 10px/1 var(--vx-craft-font); color: var(--esc-ink-dim); letter-spacing: -.035em; opacity: .84; }
    #realm-sky .esc-fader .esc-fader-thumb { width: 20px; height: 35px; margin: -18px 0 0 -12.5px; }
    #realm-sky output.esc-tod-oled { box-sizing: border-box; margin-top: -1px; min-inline-size: 87px; width: 87px; height: 39px; align-self: start; border: 2px solid #0008; border-radius: 7px; box-shadow: inset 0 1px 4px #000, 0 1px 1px #fff3; }
    #realm-sky[data-vx-surface="hardware"] .esc-foot { margin-inline: -12.5px; padding: 13.5px 16.5px 0.5px 18.5px; }
    #realm-sky[data-esc-translucent][data-vx-gpu] .esc-foot {
      background: linear-gradient(#030e10ad, #7ebdbd59 67%, #07171555) top / 100% 2px no-repeat;
      background-position-y: -0.5px;
    }
    #realm-sky .esc-kbd-hints { font: 400 12.5px/1.12 var(--vx-craft-font); letter-spacing: -.017em; gap: 6.75px; color: var(--esc-ink-dim); }
    #realm-sky .esc-kbd-hints kbd.vx-craft-kbd { display: inline-grid; place-items: center; margin: 0; font: 500 11px/1 var(--vx-craft-font); box-sizing: border-box; min-width: 26px; height: 26px; padding: 0 7px; text-transform: uppercase; }
    #realm-sky[data-vx-surface="hardware"] .part.acts .foot { gap: 9px; }
    #realm-sky[data-vx-surface="hardware"] .part.acts .foot > :is(.vx-hw-key, .vx-button) {
      min-height: 42px; padding-inline: 15px; border-radius: 7px;
      font: 500 13.35px/1.1 var(--vx-craft-font); letter-spacing: -.024em; padding-block: 2px 5px;
    }
    #realm-sky[data-vx-surface="hardware"] .part.acts .foot > .esc-hold { min-width: 134px; padding: 5px 13px 4px; font-size: 12px; font-weight: 400; gap: 4px; text-shadow: none; }
    #realm-sky[data-vx-surface="hardware"] .part.acts .foot > .esc-resume { min-width: 81px; font-weight: 560; }
  }
}
#realm-sky[data-vx-gpu] .esc-kbd-hints kbd.vx-craft-kbd {
  position: relative; box-shadow: inset 1px 1px 1px #ffffff42, inset -1px -3px 2px #0005, 0 0 0 1px #000a, 0 1px 2px #0006;
  color: var(--esc-cap-ink);
}
#realm-sky[data-vx-gpu] .esc-kbd-hints kbd.vx-craft-kbd::before {
  content: ""; position: absolute; inset: 2px 3px 4px;
  background: linear-gradient(#ffffff24, #ffffff12);
  border-radius: 2px; pointer-events: none;
}
#realm-sky[data-esc-translucent][data-vx-gpu] .esc-kbd-hints kbd.vx-craft-kbd::after {
  content: ""; position: absolute; inset: -0.5px; border-radius: 4px; pointer-events: none;
  box-shadow: inset 0 1px 1px #b3fff677, inset 0 -2px 3px #43c9b83d, inset 0 0 0 1px #72c9bc7a;
}
/* The output keeps the actual readable time. Only the segments are painted. */
#realm-sky[data-vx-gpu] .esc-tod-oled[data-time] {
  box-shadow: inset 0 2px 6px #000, inset 0 0 0 1px #ae784355, 0 0 0 1px #000a, 0 1px 1px #fff4;
}
#realm-sky[data-vx-gpu] .esc-tod-oled[data-time]::before {
  content: ""; position: absolute; inset: -1px; pointer-events: none; border-radius: 6px;
  background: linear-gradient(#0b0502cb, #210a05a8, #160500d4);
  box-shadow: inset 0 0 0 1px #000b, inset 0 1px 3px #000, 0 1px 1px #e6d9af55;
}
#realm-sky .esc-tod-oled[data-time] { position: relative; color: transparent; text-shadow: none; }
#realm-sky .esc-tod-oled[data-time]::after {
  content: ""; position: absolute; inset: 20% 10%; pointer-events: none;
  background: var(--clock-digits) center / contain no-repeat; transform: scaleX(1.25);
  filter: drop-shadow(0 0 1px #ff801766) drop-shadow(0 0 4px #ff6d1588);
}
#realm-sky[data-vx-surface="hardware"] .esc-resume { color: #fff1de; text-shadow: 0 1px 1px #72250b66; }
#realm-sky[data-vx-surface="hardware"] .esc-tab:focus-visible {
  outline: 1.5px solid color-mix(in srgb, var(--vx-hw-ink, currentColor) 65%, transparent); outline-offset: -3px;
}
html:not(.first) #realm-sky[data-vx-keycap-material^="frosted-"][data-vx-gpu] :is(.esc-rail .esc-tab, .esc-pane .vx-toggle-group > label, .esc-pane .vx-button, .esc-studio, .esc-util, .foot > .home) {
  color: #dbe7e6; text-shadow: 0 1px 1px #0003; -webkit-font-smoothing: antialiased;
}
html:not(.first) #realm-sky[data-vx-keycap-material^="frosted-"][data-vx-gpu] .esc-hold-bar {
  background: linear-gradient(#1a2121, #232c2a);
  box-shadow: inset 0 1px 1px #0007, 0 1px 1px #cbffec44;
}
html:not(.first) #realm-sky[data-vx-keycap-material^="frosted-"][data-vx-gpu] .esc-resume {
  color: #ffdabd; letter-spacing: -.027em; text-shadow: 0 0 2px #e67a3e66; -webkit-font-smoothing: antialiased;
}
html:not(.first) #realm-sky[data-esc-translucent][data-vx-gpu] { --esc-cap-ink: #dbe7e6; --esc-cap-ink-dim: #9eb8b5; --esc-ink: #dbe7e6; --esc-ink-dim: #9eb8b5; }
html:not(.first) #realm-sky[data-esc-translucent][data-vx-gpu] .esc-brand { color: var(--esc-cap-ink); }
@media (forced-colors: active), (prefers-contrast: more) {
  #realm-sky[data-vx-surface="hardware"] .esc-tab:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
  #realm-sky .esc-tod-oled[data-time] { color: #ffac3d; }
  #realm-sky[data-vx-gpu] .esc-tod-oled[data-time]::before,
  #realm-sky .esc-tod-oled[data-time]::after { content: none; }
}

/* ── Desktop: the panes' aperture is plain; its milled scrollbar is a phone part ── */
#realm-sky .esc-aperture {
  position: relative;
  display: flex;
  min-inline-size: 0;
  min-block-size: 0;
}
#realm-sky .esc-aperture > .esc-panes { flex: 1 1 auto; }
#realm-sky .esc-scrollbar { display: none; }

/* ── Phone portrait: fixed 3×2 tab bank, fixed 3×2 footer bank, a recessed scrolling aperture between ── */
@media (max-width: 640px) {
  html:not(.first) #realm > #realm-sky.sky[data-vx-surface="hardware"] {
    inline-size: min(430px, max(320px, 89vw), calc(calc(100vw / var(--hud-scale, 1)) - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px) - 16px));
    block-size: min(860px, max(590px, 86.4dvh), calc(calc(100dvh / var(--hud-scale, 1)) - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 16px));
    padding-inline: clamp(10px, 5vw, 21px);
  }
  html:not(.first) #realm-sky .esc-plate { padding-inline: clamp(5px, 10vw - 26px, 14px); }
  @media (min-height: 780px) {
    html:not(.first) #realm-sky .esc-plate { padding-block: 14px; gap: 13px; }
    html:not(.first) #realm-sky[data-vx-surface="hardware"] .esc-title { gap: 7px; }
  }
  html:not(.first) #realm-sky[data-vx-surface="hardware"] .esc-hdr { gap: 6px; padding-bottom: 7px; }
  html:not(.first) #realm-sky .esc-brand { font-size: 11px; font-weight: 550; letter-spacing: .01em; }
  html:not(.first) #realm-sky .esc-studio { padding-inline: 8px; font-size: 12px; }
  html:not(.first) #realm-sky .esc-badge { font: 400 10px/1 var(--vx-craft-font); min-block-size: 19px; }
  html:not(.first) #realm-sky[data-vx-surface="hardware"] .esc-rail { padding: 2px; gap: 5px; }
  html:not(.first) #realm-sky[data-vx-surface="hardware"] .esc-tab {
    min-block-size: 44px; font-size: 10px; font-weight: 550; letter-spacing: .02em; gap: 4px;
  }
  html:not(.first) #realm-sky .esc-tab .esc-groove { height: 3px; }
  html:not(.first) #realm-sky[data-vx-surface="hardware"] .part.acts .foot { gap: 4px; }
  html:not(.first) #realm-sky[data-vx-surface="hardware"] .part.acts .foot > :is(.vx-hw-key, .vx-button) {
    font-size: 10px; font-weight: 500; letter-spacing: 0; padding-inline: 4px;
  }
  html:not(.first) #realm-sky .esc-pane :is(h2, h3) { font-size: 10px; font-weight: 500; }
  html:not(.first) #realm-sky .esc-tod .esc-fader-scale > span:not(:first-child, :last-child) { display: none; }
  html:not(.first) #realm-sky .esc-pane.world::before { content: "World"; }
  html:not(.first) #realm-sky .esc-pane::before {
    content: attr(data-title); text-transform: uppercase; font-weight: 500; font-size: 14px;
    border-bottom: 1px solid var(--vx-hw-rule); padding-bottom: 5px;
  }
  html:not(.first) #realm-sky[data-vx-surface="hardware"] .esc-pane > .esc-field {
    padding: 3px 2px 4px; gap: 5px; border: 0; background: none; box-shadow: none;
  }
  html:not(.first) #realm-sky .esc-pane .vx-toggle-group { gap: 3px; padding: 0; }
  html:not(.first) #realm-sky .esc-pane .vx-toggle-group > label {
    min-block-size: 36px; padding: 6px 3px 10px; font-size: 11px; font-weight: 500;
  }
  html:not(.first) #realm-sky .esc-tod .esc-fader-row { gap: 7px; }
  html:not(.first) #realm-sky .esc-tod output.esc-tod-oled {
    box-sizing: border-box; inline-size: 68px; min-inline-size: 68px; block-size: 35px;
  }
  html:not(.first) #realm-sky .esc-tod .esc-fader-scale { font: 400 9px/1 var(--vx-font); }
  @media (max-width: 360px) {
    html:not(.first) #realm-sky .esc-tod .esc-fader-scale > span:nth-child(even) { display: none; }
    html:not(.first) #realm-sky[data-vx-surface="hardware"] .part.acts .foot > :is(.vx-hw-key, .vx-button) {
      padding-inline: 3px; white-space: normal; text-align: center;
    }
  }
  #realm-sky .esc-badge-long { display: none; }
  #realm-sky .esc-badge-short { display: inline; }
  #realm-sky .esc-ready { display: none; }
  #realm-sky .esc-studio-housing { padding: 0; background: none; box-shadow: none; }
  #realm-sky .esc-studio { padding-inline: 11px; min-block-size: 36px; }
  #realm-sky kbd.esc-studio-legend { display: none; }
  #realm-sky[data-vx-surface="hardware"] .esc-close { inline-size: 36px; block-size: 36px; }
  #realm-sky[data-vx-surface="hardware"] .esc-rail { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; padding: 8px; }
  #realm-sky[data-vx-surface="hardware"] .esc-tab {
    flex-direction: column-reverse;
    justify-content: center;
    gap: 6px;
    min-block-size: 46px;
    padding: 7px 4px 6px;
    font-size: 11px;
  }
  #realm-sky .esc-tab .esc-groove { position: relative; top: auto; right: auto; inline-size: 52%; block-size: 4px; }
  #realm-sky[data-vx-surface="hardware"] .vx-toggle-group > label { padding: 7px 6px 12px; text-align: center; justify-content: center; min-block-size: 40px; }
  #realm-sky .esc-option-led { top: auto; bottom: 4px; inset-inline-start: 50%; width: 44%; height: 3px; translate: -50% 0; }
  #realm-sky[data-vx-surface="hardware"] .vx-toggle-group > label::after {
    top: auto;
    bottom: 4px;
    left: 50%;
    inline-size: 44%;
    block-size: 3px;
    translate: -50% 0;
  }
  #realm-sky[data-vx-surface="hardware"] .esc-pane.world { flex-direction: column; }
  #realm-sky[data-vx-surface="hardware"] .esc-pane.world > :is(.esc-field, .sky-shared) { flex: none; }
  /* The aperture: a recessed window whose machined upper and lower lips clip what scrolls under them. */
  #realm-sky .esc-aperture.vx-craft-aperture {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 12px;
    gap: 7px;
    padding: 9px 7px 9px 9px;
    overflow: hidden;
    border-radius: 8px;
    background: var(--esc-trough);
    box-shadow: inset 0 0 0 1px #000c, 0 1px 0 var(--vx-craft-bevel, #ffffff24);
  }
  #realm-sky .esc-aperture.vx-craft-aperture::before,
  #realm-sky .esc-aperture.vx-craft-aperture::after {
    content: "";
    position: absolute;
    inset-inline: 0;
    z-index: 3;
    block-size: 9px;
    pointer-events: none;
  }
  #realm-sky .esc-aperture.vx-craft-aperture::before { top: 0; background: linear-gradient(#000e, #0006 60%, #0000); box-shadow: inset 0 1px 0 #0008; }
  #realm-sky .esc-aperture.vx-craft-aperture::after { bottom: 0; background: linear-gradient(#0000, #0006 40%, #000e); box-shadow: 0 1px 0 var(--vx-craft-bevel, #ffffff24); }
  #realm-sky .esc-aperture > .esc-panes {
    scrollbar-width: none;
    mask-image: none;
    -webkit-mask-image: none;
    padding: 4px 2px 10px 0;
  }
  #realm-sky .esc-aperture > .esc-panes::-webkit-scrollbar { display: none; }
  /* The milled vertical fader scrollbar and its knurled metal thumb (settings-console.ts bindApertureScrollbar). */
  #realm-sky .esc-scrollbar {
    position: relative;
    display: block;
    inline-size: 8px;
    margin-inline: 2px;
    margin-block: 4px;
    border-radius: 4px;
    background: linear-gradient(90deg, #030405, #121418);
    box-shadow: inset 0 1px 3px #000, 0 1px 0 #ffffff1a;
    touch-action: none;
    cursor: pointer;
  }
  #realm-sky .esc-scroll-thumb {
    position: absolute;
    top: 0;
    left: -3px;
    right: -3px;
    block-size: var(--esc-thumb-size, 40px);
    transform: translateY(var(--esc-thumb-at, 0px));
    border-radius: 3px;
    background:
      repeating-linear-gradient(0deg, #0007 0 1px, #fff6 1px 2px, #0000 2px 4px),
      var(--vx-craft-carriage, linear-gradient(90deg, #292d34, #a2a8ac 27%, #565d65 48%, #34393e 85%));
    box-shadow: inset 1px 1px 0 #ffffffa0, inset -1px -1px 0 #0009, 0 2px 4px #000b;
    touch-action: none;
    cursor: grab;
  }
  #realm-sky .esc-scrollbar[data-scrollable="false"] .esc-scroll-thumb { display: none; }
  /* The footer bank: Back, Report a bug, Credits, Unstuck flow into the free seats; Hold and Resume keep the last two. */
  #realm-sky .esc-foot { padding-block-start: 9px; }
  #realm-sky[data-vx-surface="hardware"] .part.acts .foot {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    grid-auto-flow: row dense;
    gap: 8px;
    margin: 0;
  }
  #realm-sky[data-vx-surface="hardware"] .part.acts .foot > :is(.vx-hw-key, .vx-button) { min-block-size: 44px; min-inline-size: 0; justify-content: center; padding-inline: 6px; }
  #realm-sky[data-vx-surface="hardware"] .esc-hold { grid-area: 2 / 2; min-inline-size: 0; }
  #realm-sky[data-vx-surface="hardware"] .esc-resume { grid-area: 2 / 3; min-inline-size: 0; }
  /* "Hold to reset world" is wider than a third of a phone in a fallback font, so it takes two lines in its key. */
  #realm-sky[data-vx-surface="hardware"] .esc-hold .reset-lbl { white-space: normal; text-wrap: balance; text-align: center; font-size: 10px; line-height: 1.15; }
  /* Without Back to the view (experimental) five keys fill two rows: three above, Hold and Resume as halves below. */
  #realm:not([data-experimental]) #realm-sky[data-vx-surface="hardware"] .part.acts .foot { grid-template-columns: repeat(6, minmax(0, 1fr)); }
  #realm:not([data-experimental]) #realm-sky .part.acts .foot > :is(.vx-hw-key, .vx-button) { grid-column: span 2; }
  #realm:not([data-experimental]) #realm-sky[data-vx-surface="hardware"] .part.acts .foot > .esc-hold { grid-area: 2 / 1 / auto / span 3; }
  #realm:not([data-experimental]) #realm-sky[data-vx-surface="hardware"] .part.acts .foot > .esc-resume { grid-area: 2 / 4 / auto / span 3; }
  #realm:not([data-experimental]) #realm-sky[data-vx-surface="hardware"] .esc-hold .reset-lbl { font-size: 11px; }
}
/* The landing dock (312px): the phone's tab bank, groove under the legend. */
html.first #realm-sky[data-vx-surface="hardware"] .esc-rail { gap: 6px; padding: 6px; }
html.first #realm-sky[data-vx-surface="hardware"] .esc-tab {
  flex-direction: column-reverse;
  justify-content: center;
  gap: 5px;
  min-block-size: 38px;
  padding: 6px 3px 5px;
  font-size: 10px;
}
html.first #realm-sky .esc-tab .esc-groove { inline-size: 52%; block-size: 3px; }
html.first #realm-sky[data-vx-surface="hardware"] .vx-toggle-group > label { padding-inline: 14px 5px; font-size: 10px; }
html.first #realm-sky .esc-badge-long,
html.first #realm-sky .esc-ready,
html.first #realm-sky kbd.esc-studio-legend { display: none; }
html.first #realm-sky .esc-badge-short { display: inline; }
html.first #realm-sky .esc-studio { padding-inline: 10px; }
/* The dock is too narrow for a one-row header: the brand beside the close key, the build badge beside the Studio key. */
html.first #realm-sky[data-vx-surface="hardware"] .esc-hdr {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  grid-template-areas: "brand brand close" "badge studio studio";
  align-items: center;
  gap: 7px 8px;
}
html.first #realm-sky[data-vx-surface="hardware"] .esc-title { display: contents; }
html.first #realm-sky .esc-brand { grid-area: brand; min-inline-size: 0; }
html.first #realm-sky .esc-badge { grid-area: badge; justify-self: start; }
html.first #realm-sky .esc-studio-housing { grid-area: studio; justify-self: end; }
html.first #realm-sky[data-vx-surface="hardware"] .esc-close { grid-area: close; justify-self: end; }
/* TIME OF DAY: the clock goes over the fader, which then has the whole width for its hour labels. */
html.first #realm-sky .esc-tod .esc-fader-row { flex-direction: column-reverse; align-items: stretch; gap: 6px; }
html.first #realm-sky output.esc-tod-oled { align-self: flex-end; padding: 5px 9px; font-size: 16px; }
/* The usable width excludes enclosure rails, the aperture and the scroll cylinder. */
html.first #realm-sky .esc-panes { container: esc-first-panes / inline-size; }
@container esc-first-panes (max-width: 250px) {
  html.first #realm-sky .esc-tod .esc-fader-scale > span:nth-child(even) { display: none; }
  html.first #realm-sky .aim-ctl { grid-template-columns: minmax(0, 1fr); gap: 4px; }
  html.first #realm-sky .aim-ctl .esc-num { justify-self: end; }
  html.first #realm-sky .aim-lbl small { display: block; margin: 2px 0 0; }
  html.first #realm-sky :is(.modes, .window-fx, .upscale-modes, .graphics) { grid-auto-flow: row; grid-template-columns: repeat(2, minmax(0, 1fr)); }
  html.first #realm-sky :is(.modes, .window-fx, .upscale-modes, .graphics) > label:last-child:nth-child(odd) { grid-column: 1 / -1; }
  html.first #realm-sky .esc-row { grid-template-columns: minmax(0, 1fr); gap: 6px; }
  html.first #realm-sky .fin-chips { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  /* Bays and banks give up their margins to the keys, which carry the groove under a legend that may take two lines:
     "Retrowave" has to fit one in a fallback font. */
  html.first #realm-sky[data-vx-surface="hardware"] .esc-pane > .esc-field { padding-inline: 6px; }
  html.first #realm-sky[data-vx-surface="hardware"] .vx-toggle-group { gap: 4px; padding: 4px; }
  html.first #realm-sky[data-vx-surface="hardware"] .vx-toggle-group > label { padding: 7px 1px 12px; justify-content: center; text-align: center; letter-spacing: 0; white-space: normal; }
  html.first #realm-sky .esc-option-led { top: auto; bottom: 4px; inset-inline-start: 50%; width: 44%; height: 3px; translate: -50% 0; }
  html.first #realm-sky[data-vx-surface="hardware"] .vx-toggle-group > label::after { top: auto; bottom: 4px; left: 50%; inline-size: 44%; block-size: 3px; translate: -50% 0; }
}

@media (prefers-reduced-motion: reduce) {
  #realm-sky :is(.esc-scroll-thumb, .esc-tab, .vx-toggle-group > label, .esc-studio) { transition: none; }
}
`
