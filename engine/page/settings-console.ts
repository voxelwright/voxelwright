// The Settings console's parts that hold state or rules (#1331), kept apart from realm-ui.ts so Node checks drive the
// same code the panel wires (realm-ui.ts reads `location` as it loads, so a check cannot import it):
//   - the six-tab rail, where exactly one tab is ever selected and the focused tab is always the selected one, whether
//     the mouse, the keys (arrows, Home, End, Tab through the focus trap) or a gamepad's d-pad (input.ts `padFocus`,
//     which walks every button, `tabindex="-1"` included) moved the focus, and a pad can still get into every pane;
//   - the Driving HUD controls, which write `vw.speedUnit` and `vw.showSpeedo` only through hud-shell.ts and follow
//     `HUD_PREFS_EVENT` from anywhere else;
//   - the markup of the machined controls: backlit faders with a scale read from each control's real range, ON/OFF
//     slide toggles over a real checkbox, and the four finish tiles;
//   - how wide the typed FPS limit field is, so its placeholder is never cut.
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
export interface RailPane { hidden: boolean }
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

/** The tab key's markup: a rail key with its recessed LED pip; `aria-selected` is set by {@link createTabRail}. */
export function tabKeyMarkup(t: (typeof SETTINGS_TABS)[number], selected: boolean): string {
  return `<button class="vx-hw-key vx-rail-key esc-tab" id="esc-tab-${t.id}" type="button" role="tab" data-tab="${t.id}" aria-controls="esc-pane-${t.id}" aria-selected="${selected}" tabindex="${selected ? 0 : -1}"><span class="tab-long">${t.label}</span><span class="tab-short">${t.shortLabel}</span><i class="vx-led-pip esc-led" aria-hidden="true"></i></button>`
}

// ── Machined controls ──

/**
 * An ON/OFF slide toggle drawn after a real `<input type="checkbox" role="switch">` (the label around both stays the
 * click target, and `input.checked` stays the state). The paddle and its pip move with `input:checked`; the words say
 * which side is on, so colour is never the only sign. Drawn by CSS, not the kit's voxels.
 */
export const SLIDE_TOGGLE = '<span class="vx-slide-toggle esc-slide" aria-hidden="true"><span class="vx-slide-toggle-paddle"><i class="vx-led-pip"></i></span></span><span class="esc-onoff" aria-hidden="true"><b class="on">On</b><b class="off">Off</b></span>'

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

/** The finish tiles in the order the console shows them (light to dark, wood, then glass). */
export const FINISH_TILE_ORDER = ['alloy', 'opal', 'walnut', 'smoke'] as const
export type FinishTile = (typeof FINISH_TILE_ORDER)[number]

/** Four touchable material tiles; the pressed one is the finish in use. Walnut carries a brass trim strip. */
export function finishTilesMarkup(current: string, labels: Readonly<Record<FinishTile, string>>): string {
  return `<div class="fin-chips" role="group" aria-label="Hardware finish">
    ${FINISH_TILE_ORDER.map((f) => `<button class="fin-chip" type="button" data-finish="${f}" aria-pressed="${f === current}"><i class="fin-tile" aria-hidden="true">${f === 'walnut' ? '<b class="fin-brass"></b>' : ''}</i><span>${labels[f]}</span></button>`).join('')}
  </div>`
}

// ── Driving HUD: speed units and the speedometer ──

export const SPEED_UNITS: readonly SpeedUnit[] = ['mph', 'kmh']

/** The Driving HUD section: speed units (`MPH` / `KM/H`) and Show speedometer, set from what is saved. */
export function drivingHudMarkup(unit: SpeedUnit, showSpeedo: boolean): string {
  return `<div class="esc-field driving-hud" role="group" aria-label="Driving HUD">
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
