// The controls of a realm the page runs alone (#450): the hour, the weather, the tools and reset, and on a phone a
// stick, keys to fly up and down and the key that uses the tool. Each is a control of the Voxelmorphism kit
// (engine/kit), chosen by what the hand does (DESIGN.md): a fader for the hour, which is set by where it stands and
// moved finely; banks of latching keys for the weather and the tools, one of each latched down; a danger key to
// put the world back. The stick is a well the thumb's cap moves in. Settings is a deck of layers (#631): World, Picture
// and Look, one bank under the hand at a time, over the keys that act, which every layer keeps.
//
// It is plain HTML and CSS first, working with no script of the kit's; the kit's own renderer then makes it
// voxels (`?kit=plain` keeps it plain). Nothing here owns state: the page's keys ([ ] R 1 to 7 Backspace) and its
// checks set the same things, and every frame what is shown is read back from the page.
import { OWN_HOUR, skies, UNSET, WEATHERS, type Weather } from './weather.ts'
import { modes, MODES, type Mode, type ModesPage } from './modes.ts'
import { bindUseButton, type Input } from './input.ts'
import type { Marcher } from './march.ts'
import type { WindowEffect } from './eggs-pictures.ts'
import type { UpscaleMode, UpscalePreset, UpscalePresetSpec } from './taa.ts'
import { LOOK_THEME_IDS, loadSavedLookTheme, saveLookTheme, prefersReducedMotion, type LookThemeId } from './looks.ts'
import { legends } from './typeface.ts'

export interface RealmLookOptions {
  onLookTheme?(theme: LookThemeId): void
  motionBlur?: boolean
  dof?: boolean
  frameInterp?: boolean
  onMotionBlur?(enabled: boolean): void
  onDof?(enabled: boolean): void
  onFrameInterp?(enabled: boolean): void
  photo?(): void
  snapshot?(): void
}

const themeLabels: Record<LookThemeId, string> = {
  natural: 'Natural', spiderverse: 'Spider-Verse', ghibli: 'Ghibli',
  noir: 'Noir', blueprint: 'Blueprint', retro16: 'Retro 16-Bit',
}

export function realmLookOptions(selected: LookThemeId) {
  return LOOK_THEME_IDS.map(id => ({ id, label: themeLabels[id], checked: id === selected }))
}

export function realmPostFx(options: RealmLookOptions, reduced: boolean) {
  return [
    { id: 'motionBlur', label: 'Motion blur', checked: !reduced && (options.motionBlur ?? true), disabled: reduced, change: options.onMotionBlur },
    { id: 'dof', label: 'Depth of field / bokeh', checked: options.dof ?? false, disabled: false, change: options.onDof },
    { id: 'frameInterp', label: 'Frame interpolation', checked: options.frameInterp ?? false, disabled: false, change: options.onFrameInterp },
  ].filter(effect => effect.change)
}

export function realmCaptureActions(options: RealmLookOptions) {
  return [
    { label: 'Cinema photo…', run: options.photo },
    { label: 'Share snapshot…', run: options.snapshot },
  ].filter(action => action.run)
}

export interface RealmPage extends RealmLookOptions {
  march: Marcher
  controls: Input
  /** The hour the page is lit for, or null for its unset light. */
  hour(): number | null
  setHour(h: number): void
  /** Where the eye is, east, in the finest cells. */
  east(): number
  tools: readonly string[]
  tool(): number
  pickTool(i: number): void
  reset(): Promise<unknown> | unknown
  /** Called every frame with the gap since the last, ms. */
  watch(each: (gap: number) => void): void
  /** How the picture is drawn (main.ts `graphics`): the presets, and the one chosen. Without it the panel has no such row. */
  graphics?: {
    presets: readonly string[]; get(): string; set(preset: string): void
    /** The resolution (main.ts `resolve`): a scale of the screen's pixels, pinned or steered for a frame rate (0: the screen's own). */
    resolution?: { rates: readonly number[]; get(): { scale: number; auto: boolean; target: number; fixed: boolean }; set(to: { scale?: number; auto?: boolean; target?: number }): void }
    /** Image upscaling engine (taa.ts + main.ts): TSR/FSR temporal, FSR 1 EASU spatial, or Off, plus quality presets & RCAS sharpness. */
    upscaler?: {
      modes: readonly UpscaleMode[]
      presets: readonly UpscalePresetSpec[]
      get(): { mode: UpscaleMode; preset: UpscalePreset | 'custom'; sharpness: number; available: boolean }
      setMode(mode: UpscaleMode): void
      setPreset(preset: UpscalePreset): void
      setSharpness(sharpness: number): void
    }
  }
  /** What the unused lower/outer windows show during video Easter eggs (eggs-pictures.ts): Ambilight, Equalizer, or Off. */
  windowEffect?: { modes: readonly WindowEffect[]; get(): WindowEffect; set(mode: WindowEffect): void }
  /** Opens the line to say something to the city on (eggs.ts), where the page has one: by touch there is no Enter or slash. */
  say?(): void
  /** Opens the panel where a visitor connects their own AI (connect.ts), where the page makes things itself (#526). */
  ai?(): void
  /** Opens the in-car radio & connected music picker (Spotify, Apple Music, FM stations). */
  radio?(): void
  /** Opens the servers (lobbies.ts, #526): other players' servers to join, or how to host one. Where lobbies may be joined and this page is in none (in one, its tag stands where this key does). */
  servers?(): void
  /** Light, Dark or San Francisco now (#524, modes.ts), where the realm has a real sky to follow. Without it the panel has no such row. */
  modes?: Omit<ModesPage, 'sky' | 'hour' | 'setHour'>
  /** Opens the in-game feedback / bug reporter (#64, feedback.ts). */
  report?(): void
  /** Opens the touch driving controls sheet (#140, drive-touch.ts): shown by touch only. */
  driveControls?(): void
  /** Unobtrusive PWA install action (pwa.ts): shown in Settings only when installable and not yet installed. */
  install?: { available(): boolean; prompt(): Promise<unknown>; subscribe(fn: () => void): () => void }
  /** Called when the Settings drawer opens or closes (for telemetry / crash breadcrumbs, #255). */
  onSettings?(open: boolean): void
}

const MODE_NAMES: Record<Mode, string> = { light: 'Light', dark: 'Dark', sf: 'SF now' }
const MODE_TITLES: Record<Mode, string> = { light: 'The city at a quarter past five, the sun low and the towers warm', dark: 'The city at half past nine at night, every window lit', sf: "San Francisco's own time, sun and moon, and its weather as the National Weather Service last saw it at SFO" }

const GRAPHICS: Record<string, string> = { low: 'Low', medium: 'Medium', high: 'High' }
const WINDOW_FX_NAMES: Record<WindowEffect, string> = { ambilight: 'Ambient', equalizer: 'EQ', off: 'Off' }
const WINDOW_FX_TITLES: Record<WindowEffect, string> = {
  ambilight: 'Ambilight: soft skylight spill from video eggs onto the windows below',
  equalizer: 'Equalizer: live audio-reactive bars across the windows below video eggs',
  off: 'Off: dim the windows below video eggs',
}
const UPSCALE_NAMES: Record<UpscaleMode, string> = { tsr: 'TSR', easu: 'Spatial', off: 'Off' }
const UPSCALE_TITLES: Record<UpscaleMode, string> = {
  tsr: 'Temporal Super-Resolution + FSR EASU & RCAS (best image quality)',
  easu: 'FSR 1 Edge-Adaptive Spatial Upscaling + RCAS (zero temporal history)',
  off: 'Plain bilinear scaling without upscaling',
}
const MANUAL_PRESETS: readonly UpscalePreset[] = ['native', 'quality', 'balanced', 'performance']

/** The deck's layers (#631), each one task: the world outside, how the picture is drawn, and how it looks. */
const DECK = [
  { id: 'world', name: 'World', title: 'Time of day and weather' },
  { id: 'picture', name: 'Graphics', title: 'Quality, resolution and upscaling' },
  { id: 'look', name: 'Look', title: 'Look theme, window glow, effects and capture' },
] as const
export type DeckLayer = typeof DECK[number]['id']

const NAMES: Record<Weather, string> = { clear: 'Clear', overcast: 'Overcast', fog: 'Fog', rain: 'Rain' }
const clock = (h: number) => { const m = Math.round(h * 60) % 1440; return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}` }

const STYLE = /* css */ `
#realm { position: fixed; inset: 0; pointer-events: none; z-index: 5; font: 400 14px/1.4 var(--vx-font); color: var(--vx-ink); }
#realm > * { pointer-events: auto; }
#realm [hidden] { display: none !important; }
/* The tab strip and action keys stay in the same place in the reading order. A short
   viewport puts the actions beside the selected settings to save vertical space. */
#realm .sky { position: absolute; right: max(16px, env(safe-area-inset-right)); top: max(16px, env(safe-area-inset-top)); inline-size: min(calc(100vw - 32px), calc(var(--vx) * 118)); box-sizing: border-box; padding: 14px 17px 15px; display: grid; grid-template-columns: minmax(0, 1fr); gap: calc(var(--vx) * 3); align-content: start; max-block-size: calc(100dvh - 88px - env(safe-area-inset-top) - env(safe-area-inset-bottom)); overflow: hidden auto; overscroll-behavior: contain; scrollbar-width: thin; }
/* Keep the settings surface above the minimap, street name and entry title. */
html:not(:has(#choice:not([hidden]))) #realm.open { z-index: 9; }
#realm.open .sky { z-index: 1; background-color: var(--vx-chalk); }
#realm .sky > .deck-heading { align-items: center; min-block-size: 32px; }
#realm .sky .deck-heading h2 { font: 600 21px/1.15 var(--vx-font); color: var(--vx-ink); letter-spacing: 0; text-transform: none; }
#realm .sky .deck-done { min-inline-size: 62px; justify-content: center; }
#realm:not(.folds) .sky .deck-done { display: none; }
@media (pointer: coarse) { #realm:not(.folds) .sky .deck-done { display: inline-flex; } }
html.first #realm .sky .part.acts .foot { grid-template-columns: repeat(2, minmax(0, 1fr)); }
#realm .sky .deck-tabs { display: grid; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); inline-size: 100%; }
#realm .sky .deck-tabs > [role="tab"]:focus-visible { outline: 2px dashed var(--vx-ink); outline-offset: -5px; border-radius: 4px; }
#realm .sky .deck-tabs > [role="tab"] { min-inline-size: 0; padding-inline: calc(var(--vx) * 2); }
#realm .sky .part { display: grid; gap: 11px; align-content: start; min-inline-size: 0; }
#realm .sky .row { display: grid; gap: 9px; min-inline-size: 0; }
#realm .sky header { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; min-inline-size: 0; }
#realm .sky :is(h2, h3) { margin: 0; font: 600 12px/1 var(--vx-font); letter-spacing: 0.06em; text-transform: uppercase; color: var(--vx-ink-quiet); white-space: nowrap; }
#realm .sky header output { font: 600 18px/1 var(--vx-mono); font-variant-numeric: tabular-nums; color: var(--vx-ink); }
#realm .sky .ticks { display: flex; justify-content: space-between; margin: calc(var(--vx) * -1.5) 2px 0; font: 400 11px/1 var(--vx-mono); color: var(--vx-ink-quiet); }
#realm .sky .vx-toggle-group { inline-size: 100%; min-inline-size: 0; }
#realm .sky .vx-toggle-group > label { padding-inline: calc(var(--vx) * 2.5); white-space: nowrap; min-inline-size: 0; justify-content: center; }
/* World: the sky's keys three across over the hour's fader; the weather two by two (Overcast has no room four across). */
#realm .sky .modes { grid-auto-flow: column; grid-template-columns: repeat(3, minmax(0, 1fr)); }
#realm .sky .weather { grid-auto-flow: row; grid-template-columns: repeat(2, minmax(0, 1fr)); }
/* Picture: quality three across (Medium a little wider), then dynamic resolution, its frame rates or its fader, and the upscaler. */
#realm .sky .graphics { grid-auto-flow: column; grid-template-columns: 1fr 1.4fr 1fr; }
#realm .sky .res-auto { display: flex; align-items: center; justify-content: space-between; inline-size: 100%; min-block-size: calc(var(--vx) * 9); gap: calc(var(--vx) * 2); }
#realm .sky .vx-toggle > .r-title { font: 400 13px/1.2 var(--vx-font); color: var(--vx-ink); }
#realm .sky :is(.res-fps, .res-manual, .res-upscale) { display: grid; gap: calc(var(--vx) * 2); }
#realm .sky .sub output { font-size: 15px; }
#realm .sky .rates { grid-auto-flow: column; grid-template-columns: repeat(3, minmax(0, 1fr)); }
#realm .sky .upscale-modes { grid-auto-flow: column; grid-template-columns: 0.95fr 1.3fr 0.85fr; }
#realm .sky .res-presets { grid-auto-flow: row; grid-template-columns: repeat(2, minmax(0, 1fr)); }
/* Look: the themes two across, the window glow, the picture's effects as switches, and the two ways to keep a picture. */
#realm .sky .themes { grid-auto-flow: row; grid-template-columns: repeat(2, minmax(0, 1fr)); }
#realm .sky .window-fx { grid-auto-flow: column; grid-template-columns: repeat(3, minmax(0, 1fr)); }
#realm .sky .effects { display: grid; gap: calc(var(--vx) * 1); }
#realm .sky .effects .vx-toggle { display: flex; align-items: center; justify-content: space-between; gap: calc(var(--vx) * 2); min-block-size: calc(var(--vx) * 9); }
#realm .sky .effects .hint { color: var(--vx-ink-quiet); }
#realm .sky .capture { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: calc(var(--vx) * 2); }
#realm .sky .capture > .vx-button { font-family: var(--vx-key-font); justify-content: center; min-inline-size: 0; white-space: nowrap; }
html.first #realm .sky .capture-row { display: none; }
/* Return to skyline occupies two keys. The utility keys unfold below the everyday actions. */
#realm .sky .part.acts { gap: calc(var(--vx) * 2.5); }
#realm .sky .part.acts .foot { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: calc(var(--vx) * 2); min-inline-size: 0; }
#realm .sky .part.acts .foot .vx-button { justify-content: center; min-inline-size: 0; white-space: nowrap; padding-inline: calc(var(--vx) * 2); }
#realm .sky .part.acts .foot > .home { grid-column: 1 / -2; }
#realm .sky .utility { display: none; }
#realm .sky .more-mark { display: inline-block; margin-inline-start: 6px; border: 4px solid transparent; border-block-end: 0; border-block-start-color: currentColor; vertical-align: middle; }
#realm .sky .more[aria-expanded="true"] .more-mark { rotate: 180deg; }
#realm .sky .more[aria-expanded="true"] ~ .utility { display: grid; grid-column: 1 / -1; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: calc(var(--vx) * 2); }
html.first #realm .sky .part.acts .foot > .utility { display: contents; }
html.first #realm .sky .utility > :not(.sky-credits-link) { display: none; }
#realm .sky label.vx-toggle .r-title { margin-inline-end: auto; }
/* The state is engraved on the moving key. Its position also communicates the value
   in grayscale, with the native checkbox supplying the state to assistive technology. */
#realm .sky .switch-state { position: relative; flex: none; box-sizing: border-box; inline-size: 76px; block-size: 27px; border: 3px solid; border-color: var(--vx-steel) var(--vx-steel) var(--vx-shadow) var(--vx-shadow); background: var(--vx-slate); box-shadow: inset 2px 2px 0 var(--vx-shadow); clip-path: polygon(2px 0, calc(100% - 3px) 0, 100% 3px, 100% calc(100% - 2px), calc(100% - 2px) 100%, 3px 100%, 0 calc(100% - 3px), 0 2px); pointer-events: none; }
#realm .sky .switch-state::after { content: 'Off'; position: absolute; inset: 0 auto 2px 1px; display: grid; place-items: center; inline-size: 35px; box-sizing: border-box; background: var(--vx-steel); color: var(--vx-ink); border: 2px solid; border-color: var(--vx-ink-quiet) var(--vx-steel) var(--vx-shadow) var(--vx-ink-quiet); box-shadow: 2px 2px 0 var(--vx-shadow); font: 400 14px/1 var(--vx-key-font); }
#realm .sky input:checked + .switch-state { background: #204861; }
#realm .sky input:checked + .switch-state::after { content: 'On'; inset-inline: auto 2px; background: #286686; color: white; border-block-start-color: #a8e7ff; }
#realm .sky label.vx-toggle:has(input:focus-visible) { outline: 2px dashed var(--vx-ink); outline-offset: 1px; }
#realm .sky input:disabled + .switch-state { opacity: 0.55; }
#realm .sky .vx-toggle-group label:has(input:checked:enabled)::before { content: ''; position: absolute; inset: 4px 5px; background: rgb(76 160 203 / 23%); border-inline-start: 3px solid #9adfff; pointer-events: none; }
#realm .sky .vx-toggle-group label:has(input:checked) .vx-label { color: var(--vx-ink); text-shadow: 0 0 0.5px currentColor; }
@media (pointer: fine) { html.first #realm .sky { max-inline-size: 310px; } }
/* Controls… (touch driving, #140) is for a phone: a desk drives by its keys or a pad. */
@media (pointer: fine) { #realm .sky .part.acts .foot .controls { display: none; } }
/* The tools: a bank along the bottom, in the smaller size of the key font (typeface.ts), so that the bank stands clear of
   the place's name in the corner. The kit draws a key's side walls over its padding, the left one the wider: five and a
   half cells before its words and four after, so a word's first figure stands clear of the wall (3 Big charge, #450). */
#realm .tools { position: absolute; left: 50%; bottom: max(30px, env(safe-area-inset-bottom)); transform: translateX(-50%); --vx-key-size: var(--vx-key-small); }
#realm .tools > label { padding-inline: calc(var(--vx) * 5.5) calc(var(--vx) * 4); white-space: nowrap; }
#realm .tools .n { margin-inline-end: 6px; color: var(--vx-ink-quiet); }
/* The servers (#526, lobbies.ts): a key of its own in the top left corner, where nothing else is on a desk, the size of
   the settings key across from it; while the picture holds the pointer it steps away as the other corner keys do
   (play-hud.ts), and in the first view it is not there. In a lobby the lobby's tag stands here instead. */
#realm .lobbies { position: absolute; left: max(24px, env(safe-area-inset-left)); top: max(24px, env(safe-area-inset-top)); min-block-size: 44px; }
html.first #realm .lobbies { display: none; }
/* The card a thing ridden shows on a desk (living.ts) stands under the servers key, or in a lobby its tag (lobbies.ts): at
   its own place it was under the key's foot. */
html:has(#realm .lobbies, #lobby-tag) #card { top: calc(max(24px, env(safe-area-inset-top)) + 60px); }
html:is([data-hud="quiet"], [data-hud="wheel"]).away #realm .lobbies { opacity: 0 !important; pointer-events: none !important; transition: opacity 0.4s ease-out; }
/* Riding (living.ts sets html.riding): the keys of one on foot, the tools and the cues beside the body step aside in every
   way of having the controls; by touch the thing's own keys stand where they stood. */
html.riding #realm :is(.act, .held, .tools, .cues), html.riding #realm :is(.act, .held, .tools, .cues) * { visibility: hidden !important; }
/* What a thumb has: only where the pointer is coarse. */
#realm .thumbs { display: none; }
#realm .fold { display: none; }
/* Folded behind its key where something else has the corner (explore.ts: what a roof is for), as on a phone. */
/* The settings key is its gear alone, in cells of 3 px, 44 px a side as the key it replaced was tall (kit: data-vx-icon-only). */
#realm .fold { --vx: 3px; min-inline-size: 44px; min-block-size: 44px; }
#realm.folds .fold { display: block; position: absolute; right: max(16px, env(safe-area-inset-right)); top: max(16px, env(safe-area-inset-top)); }
#realm.folds .sky { top: calc(max(16px, env(safe-area-inset-top)) + 60px); }
@media (pointer: coarse) {
  /* By touch the credits key has the top left corner (first.ts): the servers key stands beside it, at its height. */
  #realm .lobbies { top: calc(env(safe-area-inset-top, 0px) + 20px); left: calc(max(22px, calc(env(safe-area-inset-left) + 16px)) + 98px); --vx: 3px; --vx-key-size: var(--vx-key-small); min-inline-size: 64px; }
  html[data-hud="wheel"].away #realm .lobbies { opacity: 1 !important; pointer-events: auto !important; }
  #realm .fold { display: block; position: absolute; right: max(12px, env(safe-area-inset-right)); top: max(12px, env(safe-area-inset-top)); }
  /* (On a phone the deck is a column a thumb's reach wide, its words the smaller size of the key font, typeface.ts; every
     key at least 44 px to hit.) */
  #realm .sky { top: calc(max(12px, env(safe-area-inset-top)) + 56px); right: max(12px, env(safe-area-inset-right)); inline-size: min(calc(100vw - 24px), 344px); --vx-key-size: var(--vx-key-small); }
  #realm .sky :is(.deck-tabs > [role="tab"], .vx-toggle-group > label, .vx-button) { min-block-size: 44px; }
  #realm .sky :is(.effects .vx-toggle, label.res-auto) { min-block-size: 44px; }
  /* The line to say something on (eggs.ts) stands at the top by touch: the phone's keyboard comes up over the bottom. Its
     words are 16 px, under which Safari zooms the page to the field. */
  #realm .egg-line { bottom: auto !important; top: calc(env(safe-area-inset-top, 0px) + 140px) !important; z-index: 2; }
  /* Upright, with the sky's keys, the fader's figures are left out (the clock over it says the hour). */
  @media (orientation: portrait) {
    html.first #realm .sky:has(.modes) .ticks { display: none; }
    html:not(.first) #realm .sky { inset-inline: max(12px, env(safe-area-inset-left)) max(12px, env(safe-area-inset-right)); margin-inline: auto; }
  }
  @media (orientation: landscape) {
    /* (The Say card no wider than it was when it took its words' width, #255: clear of the tool key in the top right.) */
    #realm .egg-line { inline-size: min(424px, calc(100vw - 240px)) !important; }
  }
  #realm .egg-line input { font-size: 16px !important; }
  /* Down the right edge. Held upright, standing on the thumb's key: under the skyline's signs, which are the upper third of an upright
     phone's picture (at 390 x 844 the column is from 340 px down and the skyline's lowest sign ends at 296). Set at
     the middle of the picture's height, it was over the LinkedIn sign. */
  #realm .tools { left: auto; right: max(12px, env(safe-area-inset-right)); bottom: auto; top: 50%; transform: translateY(-62%); }
  @media (orientation: portrait) { #realm .tools { top: auto; bottom: calc(max(84px, env(safe-area-inset-bottom) + 84px) + 112px); transform: none; } }
  #realm .tools > label { min-inline-size: calc(var(--vx) * 20); }
  /* Open, the deck is over where the tools and thumb keys stand: they step aside until it is folded. */
  #realm.open :is(.tools, .thumbs) { display: none; }
  #realm .thumbs { position: absolute; inset: 0; display: block; pointer-events: none; }
  #realm .thumbs > * { pointer-events: auto; }
  #realm .stick { position: absolute; left: 0; top: 0; inline-size: 132px; block-size: 132px; margin: -66px 0 0 -66px; pointer-events: none !important; transition: opacity 0.2s; opacity: 0.55; }
  #realm .stick.on { opacity: 1; transition: none; }
  #realm .stick .cap { position: absolute; left: 50%; top: 50%; inline-size: 52px; block-size: 52px; margin: -26px 0 0 -26px; min-inline-size: 0; padding: 0; pointer-events: none; }
  #realm .act { position: absolute; right: max(16px, env(safe-area-inset-right)); bottom: calc(max(20px, env(safe-area-inset-bottom)) + 64px); display: grid; grid-template-columns: auto auto; align-items: end; gap: 14px; }
  #realm .act .vx-button, #realm .fold { touch-action: none; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; }
  #realm .fly { display: grid; gap: 10px; }
  #realm .fly .vx-button { min-inline-size: 60px; justify-content: center; }
  #realm .use { --vx: 6px; min-inline-size: 96px; min-block-size: 96px; justify-content: center; }
  /* Held upright, the keys to fly lie in a row under the key that uses the tool: beside it they were over the BLOG board. */
  @media (orientation: portrait) {
    #realm .act { grid-template-columns: auto; justify-items: end; gap: 10px; bottom: max(20px, env(safe-area-inset-bottom)); }
    #realm .fly { grid-auto-flow: column; order: 2; }
  }
}
/* A window on its side that is short (520 px tall or less) or touched (a phone or a tablet, where play-hud.ts anchors the
   deck at the left and up to 636 px wide), in play: the bank of the chosen layer on the left, the keys that act in a
   column on the right, so that nothing runs off the bottom. */
@media (orientation: landscape) and (max-height: 520px), (pointer: coarse) and (orientation: landscape) {
  html:not(.first) #realm .sky,
  html:not(.first) #realm.folds .sky {
    top: max(12px, calc(env(safe-area-inset-top, 0px) + 10px));
    left: max(12px, calc(env(safe-area-inset-left, 0px) + 10px));
    right: auto;
    inline-size: min(calc(100vw - max(12px, env(safe-area-inset-left, 0px)) - max(12px, env(safe-area-inset-right, 0px)) - 76px), 600px);
    max-block-size: calc(100dvh - 24px - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px));
    padding: calc(var(--vx) * 2.5) calc(var(--vx) * 3.5);
    gap: calc(var(--vx) * 2);
    column-gap: calc(var(--vx) * 4);
    grid-template-columns: minmax(0, 1fr) minmax(0, 0.72fr);
    grid-template-rows: auto auto auto;
  }
  html:not(.first) #realm .sky > .deck-heading { grid-column: 1 / -1; }
  html:not(.first) #realm .sky > :is(.deck-tabs, .part:not(.acts)) { grid-column: 1; }
  html:not(.first) #realm .sky > .part.acts { grid-column: 2; grid-row: 2 / -1; align-self: start; }
  html:not(.first) #realm .sky .part.acts > .vx-groove { display: none; }
  html:not(.first) #realm .sky .part.acts .foot { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  html:not(.first) #realm .sky .ticks { display: none; }
  html:not(.first) #realm .sky .part { gap: calc(var(--vx) * 2); }
}
`

/** Puts the realm's controls on the page. Returns what the checks reach through `engine.realmControls`. */
export function realmControls(page: RealmPage) {
  const sky = skies(page.march, page.hour, page.setHour, page.east)
  const mode = page.modes ? modes({ ...page.modes, sky, hour: page.hour, setHour: page.setHour }) : null
  const style = document.createElement('style')
  style.textContent = STYLE
  const sheet = document.createElement('link')
  sheet.rel = 'stylesheet'
  sheet.href = new URL('../kit/voxelmorphism.css', import.meta.url).href
  document.head.append(sheet, style)
  legends()
  const html = document.documentElement
  html.dataset.vxLook = 'lit'
  const plainOnly = new URLSearchParams(location.search).get('kit') === 'plain'
  if (plainOnly) html.setAttribute('data-vx-plain', '')

  const root = document.createElement('div')
  root.id = 'realm'
  root.innerHTML = /* html */ `
    ${page.servers ? '<button class="vx-button lobbies" type="button" aria-haspopup="dialog" title="Other players’ servers: join one, or host your own">Servers</button>' : ''}
    <button class="vx-button fold" type="button" aria-expanded="false" aria-controls="realm-sky" aria-label="Weather, time of day and graphics" title="Weather, time of day and graphics" data-vx-icon="gear" data-vx-icon-only></button>
    <section class="vx-card sky" id="realm-sky" aria-label="Settings">
      <header class="deck-heading"><h2>Settings</h2><button type="button" class="vx-button deck-done" aria-label="Close settings">Done</button></header>
      <div class="vx-tabs deck-tabs" role="tablist" aria-label="Settings" data-vx-size="small">
        ${DECK.filter((d) => d.id !== 'picture' || page.graphics).map((d, i) => `<button type="button" role="tab" id="realm-tab-${d.id}" data-deck-tab="${d.id}" aria-controls="realm-deck-${d.id}" aria-selected="${i === 0}" tabindex="${i === 0 ? 0 : -1}" title="${d.title}">${d.name}</button>`).join('')}
      </div>
      <div class="part world" id="realm-deck-world" role="tabpanel" aria-labelledby="realm-tab-world">
        <header><h2>Time of day</h2><output aria-live="off"></output></header>
        ${page.modes ? `<div class="vx-toggle-group modes" role="radiogroup" aria-label="Sky">
          ${MODES.map((m) => `<label title="${MODE_TITLES[m]}"><input type="radio" name="realm-mode" value="${m}">${MODE_NAMES[m]}</label>`).join('')}
        </div>` : ''}
        <span class="vx-slider"><input type="range" min="0" max="24" step="0.25" aria-label="Time of day"></span>
        <div class="ticks" aria-hidden="true"><span>0</span><span>6</span><span>12</span><span>18</span><span>24</span></div>
        <div class="row weather-row">
          <header class="sub"><h3>Weather</h3></header>
          <div class="vx-toggle-group weather" role="radiogroup" aria-label="Weather">
            ${WEATHERS.map((w) => `<label><input type="radio" name="realm-weather" value="${w}">${NAMES[w]}</label>`).join('')}
          </div>
        </div>
      </div>
      ${page.graphics ? `<div class="part gfx" id="realm-deck-picture" role="tabpanel" aria-labelledby="realm-tab-picture" hidden>
        <div class="row">
          <header class="sub"><h3>Quality</h3></header>
          <div class="vx-toggle-group graphics" role="radiogroup" aria-label="Graphics">
            ${page.graphics.presets.map((g) => `<label><input type="radio" name="realm-graphics" value="${g}">${GRAPHICS[g] ?? g}</label>`).join('')}
          </div>
        </div>
        ${page.graphics.resolution ? `<div class="row res" role="group" aria-label="Resolution">
          <label class="vx-toggle res-auto" title="Dynamic resolution: adjust resolution automatically to hold the target FPS">
            <span class="r-title">Dynamic resolution</span>
            <input type="checkbox" role="switch" class="res-auto"><span class="switch-state" aria-hidden="true"></span>
          </label>
          <div class="res-fps">
            <header class="sub"><h3>Target frame rate</h3></header>
            <div class="vx-toggle-group rates" role="radiogroup" aria-label="Target FPS">
              ${page.graphics.resolution.rates.map((r) => `<label title="${r ? `Target ${r} FPS` : 'Target the screen’s max refresh rate'}"><input type="radio" name="realm-rate" value="${r}">${r ? `${r} FPS` : 'Max FPS'}</label>`).join('')}
            </div>
          </div>
          <div class="res-manual" hidden>
            <header class="sub"><h3>Resolution</h3><output class="res" aria-live="off"></output></header>
            <span class="vx-slider"><input class="res" type="range" min="30" max="100" step="1" aria-label="Resolution, percent of the screen's pixels"></span>
            ${page.graphics.upscaler ? `<div class="vx-toggle-group res-presets" role="radiogroup" aria-label="Upscaling quality preset">
              ${page.graphics.upscaler.presets.filter((p) => MANUAL_PRESETS.includes(p.id)).map((p) => `<label title="${p.label}"><input type="radio" name="realm-up-preset" value="${p.id}">${p.shortLabel}</label>`).join('')}
            </div>` : ''}
          </div>
        </div>` : ''}
        ${page.graphics.upscaler ? `<div class="res-upscale">
          <header class="sub"><h3>Upscaling</h3></header>
          <div class="vx-toggle-group upscale-modes" role="radiogroup" aria-label="Upscaling">
            ${page.graphics.upscaler.modes.map((m) => `<label title="${UPSCALE_TITLES[m]}"><input type="radio" name="realm-upscale" value="${m}">${UPSCALE_NAMES[m]}</label>`).join('')}
          </div>
        </div>` : ''}
      </div>` : ''}
      <div class="part look realm-looks" id="realm-deck-look" role="tabpanel" aria-labelledby="realm-tab-look" hidden>
        <div class="row">
          <header class="sub"><h3>Look theme</h3></header>
          <div class="vx-toggle-group themes" role="radiogroup" aria-label="Look theme">
            ${realmLookOptions(loadSavedLookTheme()).map((o) => `<label><input type="radio" name="realm-look" value="${o.id}"${o.checked ? ' checked' : ''}>${o.label}</label>`).join('')}
          </div>
        </div>
        ${page.windowEffect ? `<div class="row win-fx">
          <header class="sub"><h3>Window glow</h3></header>
          <div class="vx-toggle-group window-fx" role="radiogroup" aria-label="Window glow">
            ${page.windowEffect.modes.map((m) => `<label title="${WINDOW_FX_TITLES[m]}"><input type="radio" name="realm-window-fx" value="${m}">${WINDOW_FX_NAMES[m]}</label>`).join('')}
          </div>
        </div>` : ''}
        <div class="effects" role="group" aria-label="Effects"></div>
        <div class="row capture-row" hidden>
          <header class="sub"><h3>Capture</h3></header>
          <div class="capture"></div>
        </div>
      </div>
      <div class="part acts" role="group" aria-label="Actions">
      <div class="vx-groove" role="separator"></div>
      <div class="foot">
        <button class="vx-button more" type="button" aria-expanded="false" aria-controls="realm-more">More<span class="more-mark" aria-hidden="true"></span></button>
        ${page.say ? '<button class="vx-button say" type="button" aria-keyshortcuts="Enter" title="Say something to the city (Enter)">Say…</button>' : ''}
        ${page.radio ? '<button class="vx-button radio" type="button" aria-haspopup="dialog" title="Radio &amp; YouTube Music playlists (N to tune, Shift+N for picker)">Radio…</button>' : ''}
        ${page.ai ? '<button class="vx-button ai" type="button" aria-haspopup="dialog" title="Connect your own AI to make new things">Your AI…</button>' : ''}
        <div class="utility" id="realm-more" role="group" aria-label="More actions">
          ${page.driveControls ? '<button class="vx-button controls" type="button" aria-haspopup="dialog" title="How a car steers and drives by touch">Controls…</button>' : ''}
          ${page.report ? '<button class="vx-button report" type="button" aria-haspopup="dialog" title="Report a bug or something that looks off (F8)">Report…</button>' : ''}
          ${page.install ? '<button class="vx-button install" type="button" hidden title="Install Voxelwright for fullscreen and offline play">Install app</button>' : ''}
          <button class="vx-button sky-credits-link" type="button" popovertarget="first-credits" title="Whose data this place is made from">Credits</button>
          <button class="vx-button reset" type="button" data-vx-kind="danger" title="Put the world back as it was (Backspace)">Reset world</button>
        </div>
      </div>
      </div>
    </section>
    <div class="vx-toggle-group tools" role="radiogroup" aria-label="Tool">
      ${page.tools.map((t, i) => `<label><input type="radio" name="realm-tool" value="${i}"><span class="n">${i + 1}</span>${t}</label>`).join('')}
    </div>
    <div class="thumbs">
      <div class="vx-recess stick" aria-hidden="true"><span class="vx-button cap" tabindex="-1"></span></div>
      <div class="act" data-play-key>
        <div class="fly">
          <button class="vx-button up" type="button" aria-label="Fly up">Up</button>
          <button class="vx-button down" type="button" aria-label="Fly down">Down</button>
        </div>
        <button class="vx-button use" type="button" data-vx-kind="main" aria-label="Use the tool">Use</button>
      </div>
    </div>`
  for (const radio of root.querySelectorAll<HTMLInputElement>('input[name=realm-look]')) {
    radio.addEventListener('change', () => {
      if (!radio.checked) return
      saveLookTheme(radio.value as LookThemeId)
      page.onLookTheme?.(radio.value as LookThemeId)
    })
  }
  const effects = root.querySelector<HTMLElement>('.effects')!
  for (const effect of realmPostFx(page, prefersReducedMotion())) {
    const label = Object.assign(document.createElement('label'), { className: 'vx-toggle' })
    const title = Object.assign(document.createElement('span'), { className: 'r-title', textContent: effect.label })
    const toggle = Object.assign(document.createElement('input'), { type: 'checkbox', checked: effect.checked, disabled: effect.disabled })
    toggle.setAttribute('role', 'switch')
    toggle.dataset.effect = effect.id
    toggle.addEventListener('change', () => effect.change?.(toggle.checked))
    if (effect.id === 'motionBlur') {
      const preference = matchMedia('(prefers-reduced-motion: reduce)')
      const hint = Object.assign(document.createElement('span'), { className: 'hint', textContent: ' (reduced motion)', hidden: !preference.matches })
      title.append(hint)
      preference.addEventListener('change', event => {
        hint.hidden = !event.matches
        toggle.disabled = event.matches
        if (event.matches && toggle.checked) {
          toggle.checked = false
          page.onMotionBlur?.(false)
        }
      })
    }
    const state = Object.assign(document.createElement('span'), { className: 'switch-state' })
    state.setAttribute('aria-hidden', 'true')
    label.append(title, toggle, state)
    effects.append(label)
  }
  effects.hidden = !effects.childElementCount
  const capture = root.querySelector<HTMLElement>('.capture')!
  for (const action of realmCaptureActions(page)) {
    const button = Object.assign(document.createElement('button'), { type: 'button', className: 'vx-button', textContent: action.label })
    button.addEventListener('click', () => { if (coarse.matches || root.classList.contains('folds')) folded(true); action.run?.() })
    capture.append(button)
  }
  root.querySelector<HTMLElement>('.capture-row')!.hidden = !capture.childElementCount
  document.body.append(root)
  // The page's own bar of tools, its round button and its plain reset are this one's now.
  for (const id of ['tools', 'boom']) { const old = document.getElementById(id); if (old) old.style.display = 'none' }

  const $ = <T extends Element>(s: string) => root.querySelector<T>(s)!
  const hourIn = $<HTMLInputElement>('.sky input[type=range]'), hourOut = $<HTMLOutputElement>('.sky output')
  const weathers = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-weather]')]
  const modeKeys = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-mode]')]
  const tools = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-tool]')]
  const graphics = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-graphics]')]
  const windowFx = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-window-fx]')]
  const res = page.graphics?.resolution, up = page.graphics?.upscaler, resAuto = root.querySelector<HTMLInputElement>('input.res-auto'), resFps = root.querySelector<HTMLElement>('.res-fps'), resManual = root.querySelector<HTMLElement>('.res-manual'), resIn = root.querySelector<HTMLInputElement>('input.res'), resOut = root.querySelector<HTMLOutputElement>('output.res')
  const rates = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-rate]')]
  const upscaleModes = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-upscale]')]
  const upPresets = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-up-preset]')]
  const panel = $<HTMLElement>('.sky'), fold = $<HTMLButtonElement>('.fold')
  const stick = $<HTMLElement>('.stick'), cap = $<HTMLElement>('.stick .cap')
  const coarse = matchMedia('(pointer: coarse)')
  // The kit's voxels, once the world is drawing: the page is plain until they come, and stays so with ?kit=plain.
  // Declared before syncInstall() so an early beforeinstallprompt does not hit kit's TDZ on mount.
  let kit: { adopt(root?: Element): void; refresh?(el: Element): void } | null = null

  const more = $<HTMLButtonElement>('.more')
  more.addEventListener('click', () => {
    const open = more.getAttribute('aria-expanded') !== 'true'
    more.setAttribute('aria-expanded', String(open))
    if (open) for (const key of panel.querySelectorAll('.utility .vx-button')) kit?.refresh?.(key)
    kit?.refresh?.(panel)
  })

  // A control used by the hand gives the keys back to the world as it is let go: a focused radio or fader would
  // take the letters (input.ts leaves keys typed into a field alone), and W would not walk. By the keyboard (Tab)
  // it keeps them, as a control should.
  // (Not a line of text: a key that opens one gives the focus to it, for the keys to be typed there.)
  // (Heard on the window: the hour's fader let go over the picture is let go too, #506.)
  addEventListener('pointerup', () => setTimeout(() => { const a = document.activeElement; if (a instanceof HTMLElement && root.contains(a) && !a.matches('input[type=text], textarea')) a.blur() }))
  let dragging = false
  hourIn.addEventListener('pointerdown', () => { dragging = true })
  addEventListener('pointerup', () => { dragging = false })
  // (The hour or the weather set by hand lets go of the mode: modes.ts.)
  hourIn.addEventListener('input', () => { mode?.release(); sky.glide(Number(hourIn.value)) })
  for (const w of weathers) w.addEventListener('change', () => { if (w.checked) { mode?.release(); sky.set(w.value as Weather) } })
  for (const m of modeKeys) m.addEventListener('change', () => { if (m.checked) mode?.choose(m.value as Mode) })
  for (const t of tools) t.addEventListener('change', () => { if (t.checked) page.pickTool(Number(t.value)) })
  $<HTMLButtonElement>('.reset').addEventListener('click', () => {
    if (coarse.matches || root.classList.contains('folds')) folded(true)
    void page.reset()
  })
  // (Folded first where the panel is a drawer, as Say… does: the dialog is to be read.)
  root.querySelector('button.lobbies')?.addEventListener('click', () => { if (coarse.matches) folded(true); page.servers?.() })
  root.querySelector('button.ai')?.addEventListener('click', () => { if (coarse.matches || root.classList.contains('folds')) folded(true); page.ai?.() })
  root.querySelector('button.radio')?.addEventListener('click', () => { if (coarse.matches || root.classList.contains('folds')) folded(true); page.radio?.() })
  root.querySelector('button.report')?.addEventListener('click', () => { if (coarse.matches || root.classList.contains('folds')) folded(true); page.report?.() })
  root.querySelector('button.controls')?.addEventListener('click', () => { if (coarse.matches || root.classList.contains('folds')) folded(true); page.driveControls?.() })
  const installBtn = root.querySelector<HTMLButtonElement>('button.install')
  if (installBtn && page.install) {
    const syncInstall = () => {
      const show = !!page.install?.available()
      if (installBtn.hidden !== !show) {
        installBtn.hidden = !show
        if (show && !panel.hidden && kit) { kit.refresh?.(installBtn); kit.refresh?.(panel) }
      }
    }
    syncInstall()
    page.install.subscribe(syncInstall)
    installBtn.addEventListener('click', () => {
      if (coarse.matches || root.classList.contains('folds')) folded(true)
      void page.install?.prompt()
    })
  }
  for (const g of graphics) g.addEventListener('change', () => { if (g.checked) page.graphics?.set(g.value) })
  for (const fx of windowFx) fx.addEventListener('change', () => { if (fx.checked) page.windowEffect?.set(fx.value as WindowEffect) })
  // Dynamic resolution On/Off: On steers resolution to hold Target FPS; Off pins it where the slider/preset stands.
  let sizing = false, shownRes = '', shownUp = ''
  const syncRes = () => {
    if (!res || !resAuto || !resFps || !resManual || !resIn || !resOut) return
    const r = res.get(), at = String(Math.round(r.scale * 100)), u = up?.get()
    const key = `${at},${r.auto},${r.target},${r.fixed},${u?.preset ?? ''}`
    if (key !== shownRes) {
      const toggled = resFps.hidden !== !r.auto
      shownRes = key
      resAuto.checked = r.auto
      resFps.hidden = !r.auto
      resManual.hidden = r.auto
      if (!sizing) resIn.value = at
      resOut.value = `${at}%`
      for (const el of rates) el.checked = el.value === String(r.target)
      for (const el of upPresets) el.checked = u?.preset === el.value
      for (const el of [resAuto, resIn, ...rates, ...upPresets]) el.disabled = r.fixed
      if (toggled && !panel.hidden && kit) {
        for (const el of (r.auto ? resFps : resManual).querySelectorAll('.rates, .res-presets, .vx-slider')) kit.refresh?.(el)
        kit.refresh?.(panel)
      }
    }
    if (u) {
      const uKey = `${u.mode},${u.available}`
      if (uKey !== shownUp) {
        shownUp = uKey
        for (const el of upscaleModes) {
          el.checked = el.value === u.mode
          el.disabled = !u.available && el.value !== 'off'
        }
      }
    }
  }
  resIn?.addEventListener('pointerdown', () => { sizing = true })
  addEventListener('pointerup', () => { sizing = false })
  resAuto?.addEventListener('change', () => { res?.set({ auto: resAuto.checked }); syncRes() })
  resIn?.addEventListener('input', () => { res?.set({ scale: Number(resIn.value) / 100 }); syncRes() })
  for (const r of rates) r.addEventListener('change', () => { if (r.checked) { res?.set({ target: Number(r.value), auto: true }); syncRes() } })
  for (const el of upscaleModes) el.addEventListener('change', () => { if (el.checked) { up?.setMode(el.value as UpscaleMode); syncRes() } })
  for (const el of upPresets) el.addEventListener('change', () => { if (el.checked) { up?.setPreset(el.value as UpscalePreset); syncRes() } })
  // The line opens in the same press, so that a phone brings its keyboard up (Safari does only for a focus the hand made).
  // Where the panel is a drawer behind its key, it is folded first: the line is to be read.
  // (The line was hidden when the kit took up the controls, and is drawn as a card of it once it is shown.)
  root.querySelector('.say')?.addEventListener('click', () => { if (coarse.matches || root.classList.contains('folds')) folded(true); page.say?.(); const line = root.querySelector('.egg-line:not([hidden])'); if (line && !line.hasAttribute('data-vx-live')) kit?.adopt(line) })
  // On a phone the panel folds away behind its key.
  const folded = (on: boolean) => {
    const wasOpen = !panel.hidden
    if (on) { delete panel.dataset.padMenu; more.setAttribute('aria-expanded', 'false') }
    panel.hidden = on; fold.setAttribute('aria-expanded', String(!on)); root.classList.toggle('open', !on)
    const isOpen = !panel.hidden
    if (wasOpen !== isOpen) page.onSettings?.(isOpen)
    if (!on && kit) {
      for (const el of panel.querySelectorAll('.vx-tabs, .vx-slider, .vx-toggle-group, .vx-switch')) if (!el.closest('[hidden]')) kit.refresh?.(el)
      kit.refresh?.(panel)
    }
  }
  // The deck's layers: a tab picks which bank is under the hand; arrows, Home and End move along the row (the kit's own
  // tabs do the same once they are voxels, so by then the keys are theirs). The layer chosen stays chosen while the deck
  // is folded and opened again.
  const tablist = $<HTMLElement>('.deck-tabs')
  const tabs = [...tablist.querySelectorAll<HTMLButtonElement>('[role=tab]')]
  let layer: DeckLayer = 'world'
  const showLayer = (id: DeckLayer, focus = false, byKit = false) => {
    const i = tabs.findIndex((t) => t.dataset.deckTab === id)
    if (i < 0) return
    const changed = id !== layer
    layer = id
    tabs.forEach((t, j) => {
      t.setAttribute('aria-selected', String(j === i))
      t.tabIndex = j === i ? 0 : -1
      const bank = document.getElementById(t.getAttribute('aria-controls') ?? '')
      if (bank) bank.hidden = j !== i
    })
    if (focus) tabs[i].focus()
    if (changed && kit && !panel.hidden) {
      const bank = document.getElementById(tabs[i].getAttribute('aria-controls') ?? '')
      if (bank) for (const el of bank.querySelectorAll('.vx-slider, .vx-toggle-group, .vx-switch, .vx-button')) if (!el.closest('[hidden]')) kit.refresh?.(el)
      // (Chosen by the kit's own tabs, their block is gliding: they are left to land it.)
      if (!byKit) kit.refresh?.(tablist)
      kit.refresh?.(panel)
    }
  }
  // (After the kit's own handler, where it has one: the layer is read back from the tab it marked.)
  tablist.addEventListener('vx-change', () => {
    const on = tabs.find(t => t.getAttribute('aria-selected') === 'true')
    if (on) showLayer(on.dataset.deckTab as DeckLayer, false, true)
  })
  tablist.addEventListener('click', (e) => {
    const t = (e.target as Element).closest<HTMLButtonElement>('[role=tab]')
    if (!t) return
    if (!tablist.hasAttribute('data-vx-live')) showLayer(t.dataset.deckTab as DeckLayer)
  })
  tablist.addEventListener('keydown', (e) => {
    if (tablist.hasAttribute('data-vx-live') || e.defaultPrevented) return
    const i = tabs.findIndex((t) => t.dataset.deckTab === layer), n = tabs.length
    const to = e.key === 'ArrowRight' ? (i + 1) % n : e.key === 'ArrowLeft' ? (i - 1 + n) % n : e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : -1
    if (to < 0) return
    e.preventDefault()
    e.stopImmediatePropagation()
    showLayer(tabs[to].dataset.deckTab as DeckLayer, true)
  })
  // Opened by a key (Enter, Space, or a pad's A: a click with no pointer), the focus goes in to its first control; put away
  // from inside it by Escape or a pad's B, the focus comes back to the gear (#384, game-ux rule 7).
  const opened = () => { folded(false); tablist.querySelector<HTMLElement>('[aria-selected=true]')?.focus({ focusVisible: true } as FocusOptions) }
  const putAway = () => { folded(true); fold.focus() }
  $<HTMLButtonElement>('.deck-done').addEventListener('click', putAway)
  fold.addEventListener('click', (e) => { if (!panel.hidden) folded(true); else if (e.detail === 0) opened(); else folded(false) })
  panel.addEventListener('keydown', (e) => {
    // Let the focused menu control handle the key before gameplay sees it (Tab also opens the tool wheel).
    e.stopPropagation()
    if (e.key === 'Escape' && fold.getClientRects().length) { e.preventDefault(); putAway() }
  })
  // A pad's Menu opens it as a menu the pad steers (input.ts: a panel marked `data-pad-menu`), and again puts it away.
  page.controls.always('PadMenu', () => {
    if (!panel.hidden && 'padMenu' in panel.dataset) { putAway(); return true }
    panel.dataset.padMenu = ''
    opened()
    return true
  })
  folded(coarse.matches)
  // The bank of tools stands down the right edge on a phone and lies along the bottom elsewhere.
  const lay = () => { $<HTMLElement>('.tools').dataset.vxWay = coarse.matches ? 'down' : ''; if (!coarse.matches) delete $<HTMLElement>('.tools').dataset.vxWay }
  lay()
  coarse.addEventListener('change', () => { lay(); folded(coarse.matches || root.classList.contains('folds')); kit?.refresh?.($<HTMLElement>('.tools')) })
  // Up and down are held, as Space and C are; Use fires immediately on press and holds for hold-to-use weapons/tools.
  const holding = (el: HTMLElement, code: string) => {
    const pointers = new Set<number>()
    const on = (e: PointerEvent) => {
      e.preventDefault()
      e.stopPropagation()
      try { el.setPointerCapture(e.pointerId) } catch { /* synthetic pointer */ }
      pointers.add(e.pointerId)
      page.controls.hold(code, true)
    }
    const off = (e: PointerEvent) => {
      if (!pointers.delete(e.pointerId)) return
      if (pointers.size === 0) page.controls.hold(code, false)
    }
    const clear = () => { if (pointers.size) { pointers.clear(); page.controls.hold(code, false) } }
    el.addEventListener('pointerdown', on)
    for (const t of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) el.addEventListener(t, off)
    addEventListener('blur', clear)
  }
  holding($('.up'), 'Space')
  holding($('.down'), 'KeyC')
  bindUseButton($<HTMLButtonElement>('.use'), page.controls)

  // Every frame: the sky goes on towards what was asked, and the controls show what the page has.
  let shownHour = NaN, shownTool = -1, shownWeather = '', shownGraphics = '', shownWindowFx = '', shownMode: Mode | null | undefined, night: boolean | null = null, stickAt = ''
  page.watch((gap) => {
    sky.step(gap / 1000)
    mode?.step(gap / 1000)
    if (mode && mode.showing !== shownMode) { shownMode = mode.showing; for (const m of modeKeys) m.checked = m.value === shownMode }
    // (No hour: a realm's own light where it has one, as the Sky keys are offered only there; else the sun's own.)
    const h = sky.hour ?? (mode ? OWN_HOUR : UNSET)
    // (24 is midnight as 0 is: a fader left at its right end stays there.)
    if (!dragging && h !== shownHour && !(h === 0 && hourIn.value === '24')) { hourIn.value = String(h); shownHour = h }
    const said = clock(Number(hourIn.value))
    if (hourOut.value !== said) hourOut.value = said
    if (sky.weather !== shownWeather) { shownWeather = sky.weather; for (const w of weathers) w.checked = w.value === sky.weather }
    const t = page.tool()
    if (t !== shownTool) { shownTool = t; tools.forEach((el, i) => { el.checked = i === t }) }
    const g = page.graphics?.get() ?? ''
    if (g !== shownGraphics) { shownGraphics = g; for (const el of graphics) el.checked = el.value === g }
    const fx = page.windowEffect?.get() ?? ''
    if (fx !== shownWindowFx) { shownWindowFx = fx; for (const el of windowFx) el.checked = el.value === fx }
    // Dynamic resolution: On shows the Target FPS bank; Off shows the manual resolution fader.
    syncRes()
    // The kit's day and night follow the hour (SPEC: a world with a time of day sets data-theme from its clock).
    // (Following San Francisco, by its sun, which sets near five in winter and half past eight in summer.)
    const dark = mode?.showing === 'sf' ? page.march.day < 0.5 : h < 6.5 || h >= 18.5
    if (dark !== night) { night = dark; html.dataset.theme = dark ? 'dark' : 'light' }
    // The stick: at rest bottom left, where a thumb goes; with a thumb down, under it, its cap where the thumb is.
    if (coarse.matches) {
      const th = page.controls.thumb
      // (Held upright it rests higher: at 170 px up it was over the BLOG board's left end.)
      const from = th ? th.from : innerHeight > innerWidth ? [72, innerHeight - 252] : [88, innerHeight - 170]
      let dx = th ? th.at[0] - th.from[0] : 0, dy = th ? th.at[1] - th.from[1] : 0
      const far = Math.hypot(dx, dy)
      if (far > 38) { dx *= 38 / far; dy *= 38 / far }
      const key = `${from[0]},${from[1]},${Math.round(dx)},${Math.round(dy)},${!!th}`
      if (key !== stickAt) {
        stickAt = key
        stick.style.transform = `translate(${from[0]}px, ${from[1]}px)`
        cap.style.transform = `translate(${Math.round(dx)}px, ${Math.round(dy)}px)`
        stick.classList.toggle('on', !!th)
      }
    }
  })

  if (!plainOnly) {
    const at = new URL('../kit/src/index.js', import.meta.url).href
    void import(at).then((k) => { kit = k; k.adopt(root) }).catch(() => {})
  }
  return {
    sky, root, get kit() { return kit },
    /** Whether the Settings panel is currently visible. */
    get settingsOpen() { return !panel.hidden },
    /** The deck's layer under the hand (World, Picture, Look), and a way to turn to another (#631). */
    get layer() { return layer },
    showLayer(id: DeckLayer) { showLayer(id) },
    /** Light, Dark or San Francisco now (modes.ts), where the realm has them. */
    modes: mode,
    /** Folds the hour's panel behind its key, on a wide page too, or opens it. */
    fold(on: boolean) { root.classList.add('folds'); folded(on) },
    /** The panel as it is unasked: behind its key on a phone, open in its corner elsewhere (after the first view folded it, #506). */
    rest() { root.classList.remove('folds'); folded(coarse.matches) },
  }
}
