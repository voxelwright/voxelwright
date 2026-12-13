// In-game Settings Console (`Esc`) & realm controls (#812, #631, #450): a slim centered bolted Voxelmorphism 2.0
// hardware console with 6 latching tabs (World & Sky, Graphics, Screen, Controls, Comfort, Audio & System), live hardware
// finish switching (`alloy`, `walnut`, `smoke`, `opal`), central action rebinding (`actions.ts`), independent comfort
// and accessibility controls (`hud-shell.ts`), hold-to-confirm world reset, plus the realm's tools and touch thumbs.
//
// Plain HTML and Voxelmorphism 2.0 CSS fallback (`.vx-deck`, `.vx-hw-key`) render razor-sharp with zero layout shift
// when live WebGPU voxels adopt the `.vx-*` hooks (`?kit=plain` keeps it plain).
import { clockFace } from './hw-ui/clock.ts'
import { getActiveAppHsm, type KeyEventLike } from './runtime/app-hsm.ts'
import { OWN_HOUR, skies, UNSET, WEATHERS, type Weather } from './weather.ts'
import { modes, MODES, type Mode, type ModesPage } from './modes.ts'
import { bindUseButton, clampMouseSensitivity, clampZoomSensitivity, DEFAULT_MOUSE_SENSITIVITY, DEFAULT_ZOOM_SENSITIVITY, type Input } from './input.ts'
import type { Marcher } from './march.ts'
import type { WindowEffect } from './eggs-pictures.ts'
import type { UpscaleMode, UpscalePreset, UpscalePresetSpec } from './taa.ts'
import { LIMIT_MAX, LIMIT_MIN, SETUPS, clampLimit, type FpsLimit, type GraphicsSetup, type QualityFeatures, type QualityTier } from './perf-mode.ts'
import { LOOK_THEME_IDS, loadSavedLookTheme, saveLookTheme, type LookThemeId } from './looks.ts'
import { legends } from './typeface.ts'
import { loaderChoice } from './loaders/choice.ts'
import { actions, formatKeyCode, type ActionGroup, type ActionId } from './actions.ts'
import { bindApertureScrollbar, bindBankCues, bindDrivingHudPrefs, bindHardwareBuild, craftHeaderMarkup, createTabRail, drivingHudMarkup, faderFraction, faderMarkup, faderMarks, FINISH_ROUTE, finishTilesMarkup, isStudioShortcut, KBD_HINTS_MARKUP, limitFieldCh, navigateSettings, onSettingsNavigator, pctText, savedEnclosure, SETTINGS_CRAFT_CSS, SETTINGS_TABS, SLIDE_TOGGLE, STUDIO_ROUTE, studioReachable, tabKeyMarkup, UI_SCALE_MARKS, UI_SCALE_MAX, UI_SCALE_MIN, type SettingsTabId } from './settings-console.ts'
import { applyHudEnclosure, applyUiAccess, hudZoom, loadExperimentalDriverCam, loadExperimentalTools, loadShooterPrefs, loadShowSpeedo, loadSpeedUnit, loadUiAccess, saveExperimentalDriverCam, saveExperimentalTools, saveShooterPrefs, saveUiAccess, type ColorVisionMode, type ShooterPrefs, type UiAccessPrefs } from './hud-shell.ts'
import { save } from './save.ts'
import { loadAudioPrefs, saveAudioPrefs, sanitizeAudioPrefs, type AudioPrefs, type AudioPrefsPatch } from './sound/audio-prefs.ts'
import { cue as kitCue, sound as kitSound, volume as soundVolume } from '../kit/src/core/sound.js'

export interface RealmLookOptions {
  onLookTheme?(theme: LookThemeId): void
  dof?: boolean
  frameInterp?: boolean
  onDof?(enabled: boolean): void
  onFrameInterp?(enabled: boolean): void
  photo?(): void
  snapshot?(): void
}

const themeLabels: Record<LookThemeId, string> = {
  natural: 'Natural', spiderverse: 'Spider-Verse', ghibli: 'Ghibli',
  noir: 'Noir', blueprint: 'Blueprint', retro16: 'Retro 16-Bit', retrowave: 'Retrowave',
}

export function realmLookOptions(selected: LookThemeId) {
  return LOOK_THEME_IDS.map((id) => ({ id, label: themeLabels[id], checked: id === selected }))
}

export function realmPostFx(options: RealmLookOptions) {
  return [
    { id: 'dof', label: 'Depth of field / bokeh', checked: options.dof ?? false, disabled: false, change: options.onDof },
    { id: 'frameInterp', label: 'Frame interpolation', checked: options.frameInterp ?? false, disabled: false, change: options.onFrameInterp },
  ].filter((effect) => effect.change)
}

export function realmCaptureActions(options: RealmLookOptions) {
  return [
    { label: 'Cinema photo…', run: options.photo },
    { label: 'Share snapshot…', run: options.snapshot },
  ].filter((action) => action.run)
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
  recovery?: { available(): boolean; unstuck(): boolean }
  /** Called every frame with the gap since the last, ms. */
  watch(each: (gap: number) => void): void
  /** How the picture is drawn (main.ts `graphics`): the presets, and the one chosen. Without it the panel has no such row. */
  graphics?: {
    presets: readonly string[]; get(): string; set(preset: string): void
    /** True while graphics pipelines or passes are compiling after a settings change. */
    readonly applying?: boolean
    /** Subscribes to applying-state updates; returns an unsubscribe function. */
    onApplying?(fn: (applying: boolean) => void): () => void
    autoDetect?: (() => QualityTier) & { run?(): Promise<QualityTier>; readonly testing?: boolean }
    /** The Graphics preset (`Min`, `Med`, `High`, `Ultra` or `Custom`), auto-detect status, Custom feature toggles, dynamic resolution and Custom's frame-rate limit. */
    resolution?: {
      get(): {
        scale: number
        auto: boolean
        setup: GraphicsSetup
        autoDetected?: boolean
        /** The tier the player chose, where this session lowered it (#941). */
        chosen?: QualityTier | null
        detected?: QualityTier
        base?: QualityTier
        features?: QualityFeatures
        limit: FpsLimit
        fixed: boolean
        lockedFps?: number
        refreshHz?: number
      }
      set(to: {
        scale?: number
        auto?: boolean
        setup?: GraphicsSetup
        autoDetect?: boolean
        features?: Partial<QualityFeatures>
        limit?: FpsLimit
      }): void
    }
    /** The look's motion blur strength (features/pacing.ts), 0 (off) to 1 (the frame rate's film shutter). Zero under reduced motion whatever it says. */
    motionBlur?: { get(): number; set(strength: number): void }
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
  /** Settings → Engine sound (#715): the shared engine beds, or each combustion car's own simulated engine. */
  engineSound?: { modes: readonly EngineSound[]; get(): EngineSound; set(mode: EngineSound): void }
  /** Settings → Audio levels (#1085): persisted Master, SFX, and Music sliders plus quick Mute toggle. */
  audio?: {
    get(): AudioPrefs
    set(patch: AudioPrefsPatch): AudioPrefs
    subscribe?(fn: (prefs: AudioPrefs) => void): () => void
  }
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
  /** Opens the in-game feedback / bug reporter (#64, feedback.ts). Returns `false` when loading fails. */
  report?(): boolean | void | Promise<boolean | void>
  /** Opens the touch driving controls sheet (#140, drive-touch.ts): shown by touch only. */
  driveControls?(): void
  /** Unobtrusive PWA install action (pwa.ts): shown in Settings only when installable and not yet installed. */
  install?: { available(): boolean; prompt(): Promise<unknown>; subscribe(fn: () => void): () => void }
  /** Called when the Settings drawer opens or closes (for telemetry / crash breadcrumbs, #255). */
  onSettings?(open: boolean): void
  /** Called when shooter combat preferences (such as opt-in hitmarkers) change in Settings. */
  onShooterPrefs?(prefs: ShooterPrefs): void
  /** Called when the opt-in Experimental weapon wheel slot preference changes in Settings. */
  onExperimentalTools?(enabled: boolean): void
  /** Called when the opt-in Experimental behind-the-wheel camera preference changes in Settings. */
  onExperimentalDriverCam?(enabled: boolean): void
  /** The saved game (#709, remember.ts): forgets the saved place and car, or plays the intro now. Without it the panel has no such row. */
  saved?: { forget(): void; playIntro(): void }
}

export const UI_FINISHES = ['alloy', 'walnut', 'smoke', 'opal'] as const
export type UiFinish = (typeof UI_FINISHES)[number]

const FINISH_LABELS: Record<UiFinish, string> = {
  alloy: 'Alloy',
  walnut: 'Walnut',
  smoke: 'Smoke',
  opal: 'Opal',
}
const UI_FINISH_PREF = 'vw.uiFinish' as const
const isUiFinish = (v: unknown): v is UiFinish => typeof v === 'string' && (UI_FINISHES as readonly string[]).includes(v)

const loadSavedFinish = (): UiFinish => {
  try {
    const raw = save.prefs.getItem(UI_FINISH_PREF)
    return isUiFinish(raw) ? raw : 'alloy'
  } catch {
    return 'alloy'
  }
}

const MODE_NAMES: Record<Mode, string> = { light: 'Light', dark: 'Dark', sf: 'SF now' }
const MODE_TITLES: Record<Mode, string> = { light: 'The city at a quarter past five, the sun low and the towers warm', dark: 'The city at half past nine at night, every window lit', sf: "San Francisco's own time, sun and moon, and its weather as the National Weather Service last saw it at SFO" }

const GRAPHICS: Record<string, string> = { min: 'Min', med: 'Med', high: 'High', ultra: 'Ultra', low: 'Min', medium: 'Med' }
const WINDOW_FX_NAMES: Record<WindowEffect, string> = { ambilight: 'Ambient', equalizer: 'EQ', off: 'Off' }
const WINDOW_FX_TITLES: Record<WindowEffect, string> = {
  ambilight: 'Ambilight: soft skylight spill from video eggs onto the windows below',
  equalizer: 'Equalizer: live audio-reactive bars across the windows below video eggs',
  off: 'Off: dim the windows below video eggs',
}
/** How a combustion car's engine sounds: the shared beds every car plays, or its own simulated engine (#715). */
export type EngineSound = 'shared' | 'sim'
const ENGINE_SOUND_NAMES: Record<EngineSound, string> = { shared: 'Shared', sim: 'Simulated' }
const ENGINE_SOUND_TITLES: Record<EngineSound, string> = {
  shared: 'Shared: one engine sound for every car',
  sim: "Simulated: each car's own engine, simulated from its design (still being made to sound real)",
}
/** The Graphics presets: four quality tiers plus Custom; Auto-detect runs before boot and can be re-triggered anytime. */
export const SETUP_NAMES: Record<GraphicsSetup, string> = { min: 'Min', med: 'Med', high: 'High', ultra: 'Ultra', custom: 'Custom' }
export const SETUP_TITLES: Record<GraphicsSetup, string> = {
  min: 'Minimal: 720p cap and lightweight shading for integrated or low-power GPUs',
  med: 'Medium: full shader, shadows, clouds and TSR without global illumination',
  high: 'High: shadows, reflections, volumetrics and voxel global illumination',
  ultra: 'Ultra: maximum shadow, fog and global illumination detail',
  custom: 'Your own graphics feature toggles',
}
const CUSTOM_TOGGLES: readonly { key: keyof QualityFeatures; label: string; title: string }[] = [
  { key: 'shadows', label: 'Shadows', title: 'Sun shadow maps and dynamic entity shadows' },
  { key: 'mirrors', label: 'Reflections', title: 'Water and glass reflections' },
  { key: 'volumetrics', label: 'Clouds, fog & AO', title: 'Volumetric clouds, fog and ambient occlusion' },
  { key: 'gi', label: 'Global illumination', title: 'Voxel global illumination and local bounce lighting' },
  { key: 'fastShade', label: 'Fast mode (720p)', title: 'Cap resolution to 720p and use lightweight shading for integrated GPUs' },
]
/** Screen's frame-rate limit keys: every refresh of the screen (a browser draws no faster than it shows), or a few common rates. */
const LIMIT_KEYS = [{ id: 'display', label: 'Match display', title: 'One frame for every refresh of your screen', wide: true }, { id: '30', label: '30', title: 'At most 30 frames a second' }, { id: '60', label: '60', title: 'At most 60 frames a second' }, { id: '120', label: '120', title: 'At most 120 frames a second' }] as const
/** The limit key a limit is, or null when it is a typed number or still the preset's own lock. */
export const limitKeyOf = (l: FpsLimit): string | null => (l.from ? null : l.fps === 0 ? 'display' : [30, 60, 120].includes(l.fps) ? String(l.fps) : null)
/** The limit a key sets. */
export const limitOfKey = (id: string): FpsLimit => (id === 'display' ? { fps: 0 } : { fps: Number(id) })
const LIMIT_PLACEHOLDER = `${LIMIT_MIN} to ${LIMIT_MAX}`
/** What the preset bank, Custom toggles, and FPS limit read as in the panel: one place for the markup, so checks read what the panel draws. */
export function realmGraphicsMarkup(levels: readonly string[]): { setups: string; levels: string; toggles: string; limit: string } {
  return {
    setups: `<div class="vx-toggle-group setups" role="radiogroup" aria-label="Graphics preset">
          ${SETUPS.map((m) => `<label${m === 'custom' ? ' class="wide"' : ''} title="${SETUP_TITLES[m]}"><input type="radio" name="realm-setup" value="${m}">${SETUP_NAMES[m]}</label>`).join('')}
        </div>`,
    levels: `<div class="vx-toggle-group graphics" role="radiogroup" aria-label="Graphics quality">
          ${levels.map((g) => `<label title="${SETUP_TITLES[g as GraphicsSetup] ?? GRAPHICS[g] ?? g}"><input type="radio" name="realm-graphics" value="${g}">${GRAPHICS[g] ?? g}</label>`).join('')}
        </div>`,
    toggles: `<div class="gfx-toggles">
          ${CUSTOM_TOGGLES.map((t) => `<label class="vx-toggle" title="${t.title}">
            <span class="r-title">${t.label}</span>
            <input type="checkbox" role="switch" class="gfx-feature" data-feature="${t.key}">
            ${SLIDE_TOGGLE}
          </label>`).join('')}
        </div>`,
    limit: `<div class="vx-toggle-group limits" role="radiogroup" aria-label="FPS limit">
          ${LIMIT_KEYS.map((k) => `<label${'wide' in k ? ' class="wide"' : ''} title="${k.title}"><input type="radio" name="realm-limit" value="${k.id}">${k.label}</label>`).join('')}
        </div>
        <label class="limit-typed"><span>Or type a limit</span><input class="limit-fps" type="number" inputmode="numeric" min="${LIMIT_MIN}" max="${LIMIT_MAX}" step="1" placeholder="${LIMIT_PLACEHOLDER}" style="--esc-limit-ch:${limitFieldCh(LIMIT_PLACEHOLDER)}" aria-label="FPS limit, ${LIMIT_MIN} to ${LIMIT_MAX}"></label>
        <p class="limit-hint">Matched to your display: drawing holds to a whole fraction of its refresh, at or under your limit.</p>`,
  }
}
const UPSCALE_NAMES: Record<UpscaleMode, string> = { tsr: 'TSR', easu: 'Spatial', off: 'Off' }
const UPSCALE_TITLES: Record<UpscaleMode, string> = {
  tsr: 'Temporal Super-Resolution + FSR EASU & RCAS (best image quality)',
  easu: 'FSR 1 Edge-Adaptive Spatial Upscaling + RCAS (zero temporal history)',
  off: 'Plain bilinear scaling without upscaling',
}
const MANUAL_PRESETS: readonly UpscalePreset[] = ['native', 'quality', 'balanced', 'performance']

const NAMES: Record<Weather, string> = { clear: 'Clear', overcast: 'Overcast', fog: 'Fog', rain: 'Rain' }
const clock = (h: number) => { const m = Math.round(h * 60); return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}` }

type TabId = SettingsTabId
const TABS = SETTINGS_TABS

const GROUP_LABELS: Record<ActionGroup, string> = {
  move: 'Movement',
  tools: 'Tools & Creation',
  world: 'World & Navigation',
  vehicle: 'Vehicle & Radio',
  system: 'System',
}
const ACTION_GROUPS: readonly ActionGroup[] = ['move', 'tools', 'world', 'vehicle', 'system']

const VISION_OPTIONS: readonly { id: ColorVisionMode; label: string; shortLabel: string }[] = [
  { id: 'none', label: 'None', shortLabel: 'None' },
  { id: 'protanopia', label: 'Protanopia', shortLabel: 'Protan' },
  { id: 'deuteranopia', label: 'Deuteranopia', shortLabel: 'Deuteran' },
  { id: 'tritanopia', label: 'Tritanopia', shortLabel: 'Tritan' },
]

const HOLD_RESET_MS = 850

const STYLE = /* css */ `
#realm { position: fixed; inset: 0; pointer-events: none; z-index: 5; font: 400 13px/1.4 var(--vx-font); color: var(--vx-hw-ink, var(--vx-ink)); }
#realm > * { pointer-events: auto; }
#realm [hidden] { display: none !important; }

/* ── Backdrop scrim when Settings console is open in play ── */
#realm .esc-backdrop {
  position: fixed;
  inset: 0;
  background: rgb(8 12 16 / 0.085);
  opacity: 1;
  transition: opacity var(--vx-panel-time, 300ms) var(--vx-panel-ease, cubic-bezier(0.23, 1, 0.32, 1));
  z-index: 1;
}
#realm .esc-backdrop.esc-entering { opacity: 0; }
/* On desktop landing (html.first) keep the skyline clickable so PLAY/BLOG boards work while Settings is docked;
   on touch (pointer: coarse) show an interactive scrim when open so tapping outside Settings always dismisses it. */
html.first #realm .esc-backdrop { display: none !important; }
@media (pointer: coarse) {
  html.first #realm.open > .esc-backdrop:not([hidden]) {
    display: block !important;
    visibility: visible !important;
    opacity: 1 !important;
    background: rgb(8 12 16 / 0.28);
  }
}

/* The modal may hand off to Report or the map. Tie this suppression to the actual
   Settings panel so closing another dialog cannot reveal the underlying HUD. */
html:not(.first):has(#realm.open > #realm-sky:not([hidden])) :is(#minimap, #aim, #realm .cues, #where, #hood-toast, .police-hud, [data-panel="drive-hud"], #realm .held, #realm .act) {
  visibility: hidden !important; pointer-events: none !important;
}
/* ── Slim centered bolted Voxelmorphism 2.0 Settings Console (#realm-sky) ── */
html:not(.first) #realm.open > .fold {
  opacity: 0 !important;
  visibility: hidden !important;
  pointer-events: none !important;
}
#realm-sky.sky,
html:not(.first) #realm > #realm-sky.sky {
  position: fixed;
  z-index: 2;
  left: calc(50% + (env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px)) / 2);
  top: calc(50% + (env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px)) / 2);
  right: auto;
  bottom: auto;
  transform: translate(-50%, -50%) scale(1);
  opacity: 1;
  inline-size: min(716px, calc(calc(100vw / var(--hud-scale, 1)) - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px) - 24px));
  block-size: min(548px, calc(calc(100dvh / var(--hud-scale, 1)) - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 24px));
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  padding: 3.5px;
  border-radius: 4px;
  color: var(--vx-hw-ink);
  font-size: calc(13px * clamp(0.85, var(--vw-ui-scale, 1), 1.25));
  transition:
    opacity var(--vx-panel-time, 300ms) var(--vx-panel-ease, cubic-bezier(0.23, 1, 0.32, 1)),
    transform var(--vx-panel-time, 300ms) var(--vx-panel-ease, cubic-bezier(0.23, 1, 0.32, 1));
}
#realm-sky.sky.esc-entering {
  opacity: 0;
  transform: translate(-50%, -50%) scale(0.975);
}
/* Landing view (html.first): dock compactly top-right on desktop so PLAY tower and BLOG stay clear;
   single-ID selector lets first.ts (html.first #realm.folds .sky) govern phone portrait/landscape placement. */
html.first #realm-sky.sky {
  left: auto;
  top: calc(max(16px, env(safe-area-inset-top)) + 56px);
  right: max(16px, env(safe-area-inset-right));
  transform: translate(0, 0) scale(1);
  inline-size: min(312px, calc(calc(100vw / var(--hud-scale, 1)) - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px) - 28px));
  block-size: min(460px, calc(calc(100dvh / var(--hud-scale, 1)) - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 88px));
}
html.first #realm-sky.sky.esc-entering {
  opacity: 0;
  transform: translateY(-6px) scale(0.985);
}
html.first #realm-sky :is(.say, .ai, .esc-servers, .saved) { display: none !important; }

#realm-sky .esc-plate {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 13px 9px;
  min-block-size: 0;
  flex: 1 1 auto;
  overflow: hidden;
  border-radius: 2.5px;
  background-image: var(--vx-hw-face);
  background-size: 100% 100%;
}
[data-vx-finish="smoke"] #realm-sky .esc-plate,
[data-vx-finish="opal"] #realm-sky .esc-plate {
  background-image: var(--vx-hw-pcb), var(--vx-hw-face);
  background-size: 16px 16px, 100% 100%;
}
#realm-sky .vx-screw { z-index: 4; }

/* ── Header bar ── */
#realm-sky .esc-hdr {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-block-end: 7px;
  border-block-end: 1px solid var(--vx-hw-rule);
  flex: none;
}
#realm-sky .esc-title {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  flex: 1 1 auto;
  min-inline-size: 0;
  gap: 5px 7px;
  font: 600 11.5px/1.15 var(--vx-mono);
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: var(--vx-hw-ink-dim);
  user-select: none;
}
#realm-sky .esc-title strong {
  color: var(--vx-hw-ink);
  font-weight: 700;
}
#realm-sky .esc-leds {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: none;
  padding: 4px 6px;
  border-radius: 2px;
  background: var(--vx-hw-well);
  box-shadow: 0 1px 2px rgb(0 0 0 / 0.7) inset, 0 1px 0 var(--vx-hw-rim-hi);
}
#realm-sky .esc-leds .vx-led-pip { inline-size: 5px; block-size: 5px; }
/* The second pip is lit while settings are being applied (the status line below says what). */
#realm-sky:has(.esc-applying:not([hidden])) .esc-leds .busy {
  background: var(--vx-vermilion-led);
  box-shadow: 0 0 0 1px rgb(60 12 2 / 0.7), 0 0 6px var(--vx-vermilion-glow);
}
#realm-sky .esc-leds .vx-vents { inline-size: 18px; block-size: 6px; }
#realm-sky .esc-close {
  flex: none;
  inline-size: 26px;
  block-size: 26px;
  padding: 0;
  font: 600 14px/1 var(--vx-font);
  letter-spacing: 0;
  text-transform: none;
  touch-action: manipulation;
}
#realm-sky .esc-applying {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border-radius: 5px;
  background: #0a0e12;
  border: 1px solid color-mix(in srgb, var(--vx-hw-amber, #f5b947) 48%, transparent);
  box-shadow: 0 1.5px 4px rgb(0 0 0 / 0.8) inset, 0 0 10px rgb(245 185 71 / 0.14);
  color: #ffe8b8;
  font: 600 11.5px/1.25 var(--vx-font);
  flex: none;
}
#realm-sky .esc-applying[hidden] { display: none; }
#realm-sky .esc-applying-led {
  inline-size: 7px;
  block-size: 7px;
  border-radius: 50%;
  flex: none;
  background: var(--vx-hw-amber, #f5b947);
  box-shadow: 0 0 8px var(--vx-hw-amber, #f5b947);
  animation: esc-applying-pulse 1.1s ease-in-out infinite;
}
@keyframes esc-applying-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.42; transform: scale(0.82); }
}

/* ── Main console body: left rail + scrollable content ── */
#realm-sky .esc-body {
  display: grid;
  grid-template-columns: 124px minmax(0, 1fr);
  gap: 12px;
  flex: 1 1 auto;
  min-block-size: 0;
  overflow: hidden;
}
#realm-sky .esc-rail {
  background: var(--vx-hw-well);
  padding: 4px;
  border-radius: 3px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  box-shadow: 0 1.5px 4px rgb(0 0 0 / 0.8) inset, 0 1px 0 var(--vx-hw-rim-hi);
  align-self: stretch;
  min-block-size: 0;
}
/* A rail key: raised when off. The selected one presses into its recess, lights its one pip and a Vermilion bar along
   its bottom. Hover, focus and press never use the accent, so only the selected tab ever looks chosen (#1331). */
#realm-sky .esc-tab {
  position: relative;
  flex: 1 1 0;
  inline-size: 100%;
  min-block-size: 34px;
  padding: 6px 9px 6px 11px;
  border-radius: 2px;
  font: 600 10.5px/1.1 var(--vx-font);
  letter-spacing: 0.07em;
  justify-content: space-between;
  text-align: start;
  gap: 6px;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--vx-hw-ink-dim);
}
#realm-sky .esc-tab[aria-selected="true"] {
  background: var(--vx-hw-cap-on);
  color: var(--vx-hw-ink);
  transform: translateY(1px);
  box-shadow:
    0 2px 4px rgb(0 0 0 / 0.55) inset,
    0 -2px 0 var(--vx-vermilion) inset,
    0 0 0 1px var(--vx-hw-rim-lo),
    0 1px 0 var(--vx-hw-rim-hi);
}
#realm-sky .esc-tab:focus-visible { outline: 2px solid var(--vx-hw-focus, #f4f7fa); outline-offset: 1px; }
#realm-sky .esc-tab:not([aria-selected="true"]):active { transform: translateY(1px); }
@media (hover: hover) and (pointer: fine) {
  #realm-sky .esc-tab:not([aria-selected="true"]):hover { color: var(--vx-hw-ink); }
}
#realm-sky .esc-tab .tab-short { display: none; }

#realm-sky .esc-panes {
  min-inline-size: 0;
  min-block-size: 0;
  overflow-y: auto;
  overflow-x: hidden;
  overscroll-behavior: contain;
  padding: 6px 4px 12px 1px;
  scrollbar-width: thin;
  scrollbar-color: rgb(160 185 200 / 0.35) transparent;
}
/* The kit's default list mask fades both ends. Keep the first and last
   lines solid at their stops, including when the entire pane fits. */
#realm-sky .esc-panes.vx-fade-y { mask-image: none; }
#realm-sky .esc-aperture:has([data-fade-top="true"]) { --esc-mask-top: transparent; }
#realm-sky .esc-aperture:has([data-fade-bottom="true"]) { --esc-mask-bottom: transparent; }
#realm-sky .esc-aperture:has([data-fade-top="true"], [data-fade-bottom="true"]) .esc-panes.vx-fade-y {
  mask-image: linear-gradient(var(--esc-mask-top, black), black 4%, black 94%, var(--esc-mask-bottom, black));
}
#realm-sky .esc-pane {
  display: flex;
  flex-direction: column;
  gap: 11px;
  min-inline-size: 0;
}
/* Sections of a pane are parted by a milled groove (dark cut over a lit lip), not boxed in cards. */
#realm-sky .esc-pane > * + :not(.bind-status, .bind-list, .esc-sub-note) {
  padding-block-start: 11px;
  background:
    linear-gradient(var(--vx-hw-rim-lo), var(--vx-hw-rim-lo)) top / 100% 1px no-repeat,
    linear-gradient(var(--vx-hw-rim-hi), var(--vx-hw-rim-hi)) 0 1px / 100% 1px no-repeat;
}

/* ── Section headers & labels inside panes ── */
#realm-sky .esc-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-inline-size: 0;
}
#realm-sky .esc-field-hdr,
#realm-sky header.sub,
#realm-sky .esc-pane > header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-inline-size: 0;
}
#realm-sky h2,
#realm-sky h3,
#realm-sky h4,
#realm-sky .fld-lbl,
#realm-sky .res-auto .r-title {
  margin: 0;
  font: 600 9.5px/1.15 var(--vx-font);
  letter-spacing: 0.085em;
  text-transform: uppercase;
  color: var(--vx-hw-ink-dim);
}
#realm-sky .esc-sub-note {
  margin: 0;
  font: 400 11px/1.3 var(--vx-font);
  color: var(--vx-hw-ink-dim);
}

/* ── Motorized fader + recessed OLED readout ── */
#realm-sky .esc-fader-row {
  display: flex;
  align-items: center;
  gap: 10px;
  min-inline-size: 0;
}
#realm-sky .esc-fader-col {
  flex: 1 1 auto;
  min-inline-size: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
#realm-sky .esc-fader {
  --fader-pct: 0.5;
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-inline-size: 0;
}
#realm-sky .esc-slider {
  position: relative;
  display: flex;
  align-items: center;
  inline-size: 100%;
  min-inline-size: 0;
  block-size: 26px;
  touch-action: none;
  user-select: none;
  -webkit-user-select: none;
}
#realm-sky .esc-slider input[type="range"] {
  position: absolute;
  inset: 0;
  inline-size: 100%;
  block-size: 100%;
  margin: 0;
  opacity: 0;
  cursor: ew-resize;
  z-index: 2;
  touch-action: none;
}
/* Recessed dark track, tick marks milled along its foot, a backlit Vermilion fill up to --fader-pct. */
#realm-sky .esc-fader-track {
  position: relative;
  inline-size: 100%;
  block-size: 12px;
  border-radius: 2px;
  background:
    repeating-linear-gradient(90deg, var(--vx-hw-ink-dim) 0 1px, transparent 1px 10%) left 6px bottom 1px / calc(100% - 12px) 3px no-repeat,
    var(--vx-hw-well);
  box-shadow: 0 1.5px 3px rgb(0 0 0 / 0.88) inset, 0 1px 0 var(--vx-hw-rim-hi);
  pointer-events: none;
}
#realm-sky .esc-fader-fill {
  position: absolute;
  left: 4px;
  top: 4px;
  block-size: 3px;
  inline-size: calc(var(--fader-pct) * (100% - 8px));
  border-radius: 1px;
  background: var(--vx-vermilion-track);
  box-shadow: 0 0 6px var(--vx-vermilion-glow);
}
/* Notched physical thumb: a graphite cap with grip ribs and a Vermilion index line. */
#realm-sky .esc-fader-thumb {
  position: absolute;
  top: 50%;
  left: calc(8px + var(--fader-pct) * (100% - 16px));
  inline-size: 16px;
  block-size: 24px;
  margin-top: -12px;
  margin-left: -8px;
  border-radius: 2px;
  background:
    repeating-linear-gradient(90deg, rgb(0 0 0 / 0.22) 0 1px, rgb(255 255 255 / 0.10) 1px 3px) center / 100% 60% no-repeat,
    var(--vx-hw-cap-top);
  box-shadow:
    0 1px 0 rgb(255 255 255 / 0.18) inset,
    0 -1px 0 rgb(0 0 0 / 0.4) inset,
    0 2px 0 var(--vx-hw-cap-side),
    0 3px 6px rgb(0 0 0 / 0.55);
  pointer-events: none;
  z-index: 1;
}
#realm-sky .esc-fader-thumb::after {
  content: "";
  position: absolute;
  left: 50%;
  top: 3px;
  bottom: 3px;
  inline-size: 2px;
  margin-left: -1px;
  background: var(--vx-vermilion);
  box-shadow: 0 0 4px var(--vx-vermilion-glow);
}
#realm-sky .esc-slider:has(input:focus-visible) {
  outline: 2px solid var(--vx-hw-focus, #f4f7fa);
  outline-offset: 2px;
  border-radius: 2px;
}
/* The scale under a fader: each mark at its own value (settings-console.ts faderMarks), tabular figures. */
#realm-sky .esc-fader-scale {
  position: relative;
  block-size: 11px;
  margin-inline: 8px;
  font: 500 9px/1 var(--vx-mono);
  font-variant-numeric: tabular-nums;
  color: var(--vx-hw-ink-dim);
}
#realm-sky .esc-fader-scale > span {
  position: absolute;
  top: 0;
  left: calc(var(--at) * 100%);
  translate: -50% 0;
  white-space: nowrap;
}
#realm-sky .esc-fader-scale > span:first-child { translate: -8px 0; }
#realm-sky .esc-fader-scale > span:last-child { translate: calc(-100% + 8px) 0; }
#realm-sky output.vx-oled {
  min-inline-size: 56px;
  font-size: 12px;
  padding: 5px 8px;
  flex: none;
}
#realm-sky output.fps-here,
#realm-sky output.setup-auto {
  font: 600 10.5px/1 var(--vx-mono);
  font-variant-numeric: tabular-nums;
  color: var(--esc-accent, var(--vx-vermilion));
  white-space: nowrap;
}
#realm-sky output.fps-here:empty,
#realm-sky output.setup-auto:empty { display: none; }

/* ── Latching hardware radio banks (.vx-toggle-group inside #realm-sky) ── */
#realm-sky .vx-toggle-group {
  inline-size: 100%;
  display: grid;
  gap: 2.5px;
  --vx-key-size: var(--vx-key-small);
}
#realm-sky .vx-toggle-group > label { white-space: nowrap; }
#realm-sky .vx-toggle-group:not([data-vx-live]) {
  background: var(--vx-hw-well);
  padding: 2.5px;
  border-radius: 6px;
  box-shadow: 0 1.5px 3px rgb(0 0 0 / 0.8) inset, 0 1px 0 var(--vx-hw-rim-hi);
}
#realm-sky .vx-toggle-group:not([data-vx-live]) > label {
  min-block-size: 27px;
  padding: 6px 6px 4px;
  border-radius: 4px;
  background: var(--vx-hw-cap-top);
  color: var(--vx-hw-cap-ink);
  font: 600 10px/1.1 var(--vx-font);
  letter-spacing: 0.05em;
  text-transform: uppercase;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  box-shadow:
    0 1px 0 rgb(255 255 255 / 0.14) inset,
    0 -1.5px 0 rgb(0 0 0 / 0.36) inset,
    0 2px 0 var(--vx-hw-cap-side),
    0 2.5px 4px rgb(0 0 0 / 0.38);
  transition: transform 120ms var(--vx-ease-out), opacity 120ms var(--vx-ease-out);
}
#realm-sky .vx-toggle-group:not([data-vx-live]) > label::after {
  content: "";
  position: absolute;
  top: 2.5px;
  left: 50%;
  inline-size: 10px;
  block-size: 1.8px;
  margin-left: -5px;
  border-radius: 1px;
  background: rgb(150 165 175 / 0.24);
  pointer-events: none;
}
#realm-sky .vx-toggle-group:not([data-vx-live]) > label:has(input:checked) {
  background: var(--vx-hw-cap-on);
  color: var(--vx-hw-cap-ink);
  box-shadow:
    0 0 0 1px var(--esc-accent, rgb(255 79 36 / 0.85)),
    0 0 7px var(--esc-accent-glow, var(--vx-vermilion-glow)),
    0 -2px 6px var(--vx-vermilion-bounce) inset,
    0 1px 0 rgb(255 214 200 / 0.22) inset,
    0 1.5px 0 var(--vx-hw-cap-side);
}
#realm-sky .vx-toggle-group:not([data-vx-live]) > label:has(input:checked)::after {
  background: var(--esc-accent, var(--vx-vermilion));
  box-shadow: 0 0 5px var(--esc-accent, var(--vx-vermilion));
}
#realm-sky .vx-toggle-group:not([data-vx-live]) > label:has(input:disabled) {
  opacity: 0.45;
  cursor: default;
}
#realm-sky .vx-toggle-group:not([data-vx-live]) > label:has(input:focus-visible) {
  outline: 2px solid var(--vx-hw-focus, #f4f7fa);
  outline-offset: 1px;
}
@media (hover: hover) and (pointer: fine) {
  #realm-sky .vx-toggle-group:not([data-vx-live]) > label:hover:not(:has(input:disabled)) {
    filter: brightness(1.07);
  }
}

/* Radio bank column layouts */
#realm-sky .modes { grid-auto-flow: column; grid-template-columns: repeat(3, minmax(0, 1fr)); }
#realm-sky .weather { grid-auto-flow: column; grid-template-columns: repeat(4, minmax(0, 1fr)); }
#realm-sky .themes { grid-auto-flow: row; grid-template-columns: repeat(4, minmax(0, 1fr)); }
#realm-sky .window-fx { grid-auto-flow: column; grid-template-columns: 1.45fr 0.8fr 0.85fr; }
#realm-sky .setups { grid-auto-flow: row; grid-template-columns: repeat(4, minmax(0, 1fr)); --vx-key-size: var(--vx-key-small); }
#realm-sky .setups > label { padding-inline: calc(var(--vx) * 1.5); }
#realm-sky .setups > label.wide { grid-column: 1 / -1; }
@media (pointer: coarse) { #realm-sky .setups { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
#realm-sky .auto-detect { inline-size: 100%; justify-content: center; }
#realm-sky .graphics { grid-auto-flow: column; grid-template-columns: repeat(4, minmax(0, 1fr)); }
#realm-sky .gfx-toggles {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
#realm-sky .gfx-toggles .r-title {
  font: 600 11.5px/1.2 var(--vx-font);
  color: var(--vx-hw-ink);
}
#realm-sky .limits { grid-auto-flow: row; grid-template-columns: repeat(3, minmax(0, 1fr)); }
#realm-sky .limits > label.wide { grid-column: 1 / -1; }
#realm-sky .res-presets { grid-auto-flow: column; grid-template-columns: repeat(4, minmax(0, 1fr)); }
#realm-sky .upscale-modes { grid-auto-flow: column; grid-template-columns: repeat(3, minmax(0, 1fr)); }
#realm-sky .engine-sound { grid-auto-flow: column; grid-template-columns: repeat(2, minmax(0, 1fr)); }
#realm-sky .vision-bank { grid-auto-flow: column; grid-template-columns: repeat(4, minmax(0, 1fr)); }

/* ── Graphics & Screen section spacing (keeps >= 10px between groups for graphics-preset-ui.mjs) ── */
#realm-sky :is(.part.gfx, .part.screen) { gap: 11px; }
#realm-sky .part.gfx .custom { display: flex; flex-direction: column; gap: 11px; }
#realm-sky :is(.gfx-setup, .gfx-level, .fps-limit, .res-dynamic, .res-manual, .res-upscale, .res-sharpness, .blur-amount) {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
#realm-sky .limit-typed {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font: 500 11.5px/1.2 var(--vx-font);
  color: var(--vx-hw-ink-dim);
}
#realm-sky .limit-typed input.limit-fps {
  /* Sized from its placeholder in ch (settings-console.ts limitFieldCh); mono, so a ch is a character. */
  inline-size: calc(var(--esc-limit-ch, 10) * 1ch + 18px);
  flex: none;
  min-block-size: 32px;
  box-sizing: border-box;
  padding: 2px 8px;
  font: 600 max(16px, calc(16px * var(--vw-ui-scale, 1)))/1 var(--vx-mono);
  font-variant-numeric: tabular-nums;
  text-align: end;
  color: var(--vx-hw-accent-ink, var(--vx-hw-amber));
  background: var(--vx-hw-well);
  border: 1px solid var(--vx-hw-rule);
  border-radius: 2px;
  box-shadow: 0 1.5px 4px rgb(0 0 0 / 0.85) inset;
  appearance: textfield;
  -moz-appearance: textfield;
}
/* Spin buttons took ~2 characters and cut "20 to 360" to "20 to 3" (#1331). */
#realm-sky .limit-typed input.limit-fps::-webkit-inner-spin-button,
#realm-sky .limit-typed input.limit-fps::-webkit-outer-spin-button { -webkit-appearance: none; appearance: none; margin: 0; }
#realm-sky .limit-typed input.limit-fps::placeholder { color: var(--vx-hw-ink-dim); opacity: 1; }
#realm-sky .limit-typed input.limit-fps:focus-visible {
  outline: 2px solid var(--vx-hw-focus, #f4f7fa);
  outline-offset: 1px;
}
#realm-sky .limit-hint {
  margin: 0;
  font: 400 11px/1.3 var(--vx-font);
  color: var(--vx-hw-ink-dim);
}

/* ── ON / OFF slide toggle rows: a real checkbox (hidden, focusable) drives a CSS paddle, pip and words ── */
#realm-sky .vx-toggle {
  position: relative;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  column-gap: 12px;
  row-gap: 3px;
  inline-size: 100%;
  min-block-size: 34px;
  font: 500 12px/1.25 var(--vx-font);
  color: var(--vx-hw-ink);
  cursor: pointer;
}
#realm-sky .vx-toggle > :first-child { grid-column: 1; grid-row: 1 / span 2; }
#realm-sky .vx-toggle > input[type="checkbox"] {
  position: absolute;
  inline-size: 1px;
  block-size: 1px;
  margin: 0;
  opacity: 0;
  pointer-events: none;
}
#realm-sky .esc-toggle-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-inline-size: 0;
}
#realm-sky .esc-toggle-copy strong {
  font: 600 11.5px/1.2 var(--vx-font);
  color: var(--vx-hw-ink);
}
#realm-sky .esc-toggle-copy small {
  font: 400 10.5px/1.25 var(--vx-font);
  color: var(--vx-hw-ink-dim);
}
#realm-sky .vx-toggle .vx-slide-toggle {
  display: block;
  box-sizing: border-box;
  grid-column: 2;
  grid-row: 1;
  flex: none;
}
#realm-sky .vx-toggle input:checked ~ .vx-slide-toggle .vx-slide-toggle-paddle { transform: translateX(18px); }
#realm-sky .vx-toggle input:checked ~ .vx-slide-toggle .vx-led-pip {
  background: var(--vx-vermilion-led);
  box-shadow: 0 0 0 1px rgb(60 12 2 / 0.7), 0 0 6px var(--vx-vermilion-glow);
}
#realm-sky .vx-toggle input:focus-visible ~ .vx-slide-toggle { outline: 2px solid var(--vx-hw-focus, #f4f7fa); outline-offset: 2px; }
#realm-sky .vx-toggle input:disabled ~ :is(.vx-slide-toggle, .esc-onoff) { opacity: 0.45; }
#realm-sky .esc-onoff {
  grid-column: 2;
  grid-row: 2;
  display: flex;
  justify-content: space-between;
  inline-size: 44px;
  font: 600 8.5px/1 var(--vx-mono);
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--vx-hw-ink-dim);
}
#realm-sky .esc-onoff b { font-weight: 600; }
#realm-sky .vx-toggle input:checked ~ .esc-onoff .on,
#realm-sky .vx-toggle input:not(:checked) ~ .esc-onoff .off { color: var(--vx-hw-ink); }
#realm-sky .esc-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 12px;
}
#realm-sky .speed-units { grid-auto-flow: column; grid-template-columns: repeat(2, minmax(56px, 1fr)); inline-size: auto; }
#realm-sky .esc-postfx {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

/* ── Console buttons (.vx-button inside #realm-sky styled as Voxelmorphism 2.0 .vx-hw-key) ── */
#realm-sky .vx-button:not([data-vx-live]) {
  appearance: none;
  border: 0;
  border-radius: 4.5px;
  min-block-size: 30px;
  padding: 6px 10px 5px;
  background: var(--vx-hw-cap-top);
  color: var(--vx-hw-cap-ink);
  font: 600 10px/1.1 var(--vx-font);
  letter-spacing: 0.055em;
  text-transform: uppercase;
  box-shadow:
    0 1px 0 rgb(255 255 255 / 0.16) inset,
    0 -1.5px 0 rgb(0 0 0 / 0.38) inset,
    0 2px 0 var(--vx-hw-cap-side),
    0 3px 5px rgb(0 0 0 / 0.42);
  transform: translateY(0);
  transition: transform 120ms var(--vx-ease-out), opacity 120ms var(--vx-ease-out);
}
#realm-sky .vx-button:not([data-vx-live])::before { display: none; }
#realm-sky .vx-button:not([data-vx-live]):is(:active):not(:disabled) {
  transform: translateY(1.5px);
  box-shadow: 0 0.5px 0 var(--vx-hw-cap-side);
}
#realm-sky .vx-button[data-vx-kind="main"]:not([data-vx-live]) {
  background: linear-gradient(180deg, var(--vx-hw-terra-hi) 0%, var(--vx-hw-terra) 100%);
  color: #fff6f0;
  box-shadow:
    0 1px 0 rgb(255 224 200 / 0.32) inset,
    0 -1.5px 0 rgb(70 26 8 / 0.45) inset,
    0 2px 0 var(--vx-hw-terra-lo),
    0 3px 6px rgb(0 0 0 / 0.44);
}
#realm-sky .vx-button[data-vx-kind="danger"]:not([data-vx-live]) {
  color: var(--esc-danger-ink, #ffb4ac);
  box-shadow:
    0 0 0 1px rgb(232 79 64 / 0.42) inset,
    0 -1.5px 0 rgb(0 0 0 / 0.42) inset,
    0 2px 0 var(--vx-hw-cap-side),
    0 3px 5px rgb(0 0 0 / 0.42);
}
[data-vx-finish="opal"] #realm-sky .vx-button[data-vx-kind="danger"]:not([data-vx-live]) {
  color: #a11f15;
}
#realm-sky .vx-hold {
  --vx-hold-ms: ${HOLD_RESET_MS}ms;
}
@media (hover: hover) and (pointer: fine) {
  #realm-sky .vx-button:not([data-vx-live]):hover:not(:disabled):not(:active) {
    filter: brightness(1.08);
  }
}

/* ── Controls (Keybindings) tab ── */
#realm-sky .bind-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
#realm-sky .bind-status {
  display: block;
  min-block-size: 16px;
  font: 500 11px/1.3 var(--vx-font);
  color: var(--esc-accent, var(--vx-vermilion));
}
#realm-sky .bind-status[data-err="1"] { color: var(--vx-hw-amber); }
#realm-sky .bind-status:empty { display: none; }
#realm-sky .bind-group {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
#realm-sky .bind-group-title {
  font: 600 9px/1 var(--vx-mono);
  letter-spacing: 0.09em;
  text-transform: uppercase;
  color: var(--vx-hw-ink-dim);
  padding: 5px 0 3px;
  border-block-end: 1px solid var(--vx-hw-rule);
}
#realm-sky .bind-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 0;
  border-block-end: 1px solid var(--vx-hw-rule);
}
#realm-sky .bind-row:last-child { border-block-end: 0; }
#realm-sky .bind-lbl {
  font: 500 11.5px/1.25 var(--vx-font);
  color: var(--vx-hw-ink);
  min-inline-size: 0;
}
#realm-sky .bind-acts {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
}
#realm-sky .bind-cap {
  min-inline-size: 54px;
  padding: 5px 9px 4px;
  font: 600 10px/1 var(--vx-mono);
  letter-spacing: 0.04em;
}
#realm-sky .bind-cap:disabled {
  opacity: 0.52;
  cursor: default;
}
#realm-sky .bind-row-reset {
  padding: 5px 7px 4px;
  font: 600 10px/1 var(--vx-mono);
}
#realm-sky .aim-row {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
#realm-sky .aim-lbl {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  font: 600 11px/1.2 var(--vx-font);
  color: var(--vx-hw-ink);
}
#realm-sky .aim-lbl small {
  margin-inline-start: 6px;
  font: 500 10px/1.1 var(--vx-mono);
  color: var(--vx-hw-ink-dim);
}
#realm-sky .aim-ctl {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 10px;
}
#realm-sky .esc-num {
  inline-size: 5.2em;
  min-block-size: 32px;
  box-sizing: border-box;
  padding: 2px 7px;
  font: 600 max(16px, calc(16px * var(--vw-ui-scale, 1)))/1 var(--vx-mono);
  font-variant-numeric: tabular-nums;
  text-align: end;
  color: var(--vx-hw-cyan);
  background: #0a0e12;
  border: 1px solid var(--vx-hw-rule);
  border-radius: 4px;
  box-shadow: 0 1.5px 4px rgb(0 0 0 / 0.85) inset;
}
#realm-sky .esc-num:focus-visible {
  outline: 2px solid var(--vx-hw-focus, #f4f7fa);
  outline-offset: 1px;
}

/* ── Comfort tab: four touchable material tiles that switch the finish live ── */
#realm-sky .fin-chips {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 10px;
}
#realm-sky .fin-chip {
  appearance: none;
  border: 0;
  background: none;
  padding: 0;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 6px;
  cursor: pointer;
  color: var(--vx-hw-ink-dim);
  font: 600 10.5px/1 var(--vx-font);
  letter-spacing: 0.03em;
  text-align: center;
  -webkit-tap-highlight-color: transparent;
}
#realm-sky .fin-tile {
  position: relative;
  display: block;
  block-size: 44px;
  border-radius: 3px;
  box-shadow:
    0 0 0 1px rgb(0 0 0 / 0.55),
    0 1px 0 rgb(255 255 255 / 0.22) inset,
    0 -2px 0 rgb(0 0 0 / 0.30) inset,
    0 3px 0 rgb(0 0 0 / 0.38),
    0 4px 8px rgb(0 0 0 / 0.40);
  transform: translateY(0);
  transition: transform 110ms var(--vx-ease-out);
}
#realm-sky .fin-chip[data-finish="alloy"] .fin-tile {
  background:
    repeating-linear-gradient(90deg, rgb(255 255 255 / 0.035) 0 1px, transparent 1px 3px),
    linear-gradient(180deg, #3d454c 0%, #2a3036 100%);
}
#realm-sky .fin-chip[data-finish="opal"] .fin-tile {
  background: radial-gradient(120% 90% at 30% 20%, #ffffff 0%, #eef2f3 45%, #d6dde1 100%);
}
#realm-sky .fin-chip[data-finish="walnut"] .fin-tile {
  background:
    repeating-linear-gradient(172deg, rgb(40 20 8 / 0.28) 0 2px, transparent 2px 6px, rgb(255 220 180 / 0.06) 6px 7px, transparent 7px 11px),
    linear-gradient(180deg, #8a5a36 0%, #6b4226 100%);
}
#realm-sky .fin-brass {
  position: absolute;
  inset: auto 0 9px;
  block-size: 3px;
  background: linear-gradient(180deg, #f1d58e, #a87f34);
  box-shadow: 0 1px 0 rgb(0 0 0 / 0.4);
}
#realm-sky .fin-chip[data-finish="smoke"] .fin-tile {
  background:
    repeating-linear-gradient(0deg, rgb(255 255 255 / 0.04) 0 1px, transparent 1px 6px),
    linear-gradient(160deg, rgb(70 78 88 / 0.65) 0%, rgb(20 24 30 / 0.78) 70%);
  box-shadow:
    0 0 0 1px rgb(255 255 255 / 0.14) inset,
    0 0 0 1px rgb(0 0 0 / 0.55),
    0 3px 0 rgb(0 0 0 / 0.38),
    0 4px 8px rgb(0 0 0 / 0.40);
}
#realm-sky .fin-chip:active .fin-tile { transform: translateY(1.5px); }
#realm-sky .fin-chip[aria-pressed="true"] { color: var(--vx-hw-ink); }
#realm-sky .fin-chip[aria-pressed="true"] .fin-tile {
  transform: translateY(1.5px);
  outline: 1.5px solid var(--vx-vermilion);
  outline-offset: 2px;
}
#realm-sky .fin-chip:focus-visible { outline: none; }
#realm-sky .fin-chip:focus-visible .fin-tile { outline: 2px solid var(--vx-hw-focus, #f4f7fa); outline-offset: 2px; }
#realm-sky .comfort-switches {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

/* ── Audio & System tab ── */
#realm-sky .audio-levels {
  display: flex;
  flex-direction: column;
  gap: 7px;
}
#realm-sky .audio-levels .comfort-switches {
  padding-block-start: 0;
  border-block-start: none;
  padding-block-end: 4px;
}
#realm-sky .audio-sub {
  margin-top: 2px;
}
#realm-sky .audio-sub h3 {
  margin: 0;
  font: 600 11px/1.2 var(--vx-font);
  letter-spacing: 0.04em;
  color: var(--vx-hw-ink-dim);
}
#realm-sky .sys-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 6px;
}
#realm-sky .sys-grid > .vx-button {
  min-inline-size: 0;
  justify-content: center;
}
#realm-sky .saved-keys {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
#realm-sky .saved-keys > .vx-button { flex: 1 1 auto; justify-content: center; }
#realm-sky .saved-said { font: 400 11.5px/1.3 var(--vx-font); color: var(--vx-hw-ink-dim); }
#realm-sky .saved-said:empty { display: none; }
#realm-sky .realm-loader summary {
  cursor: pointer;
  font: 600 9.5px/1.2 var(--vx-font);
  letter-spacing: 0.085em;
  text-transform: uppercase;
  color: var(--vx-hw-ink-dim);
  user-select: none;
}
#realm-sky .realm-loader .themes {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin-block: 6px 4px;
}
#realm-sky .realm-loader .themes label {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 9px;
  border-radius: 4px;
  background: var(--vx-hw-well);
  color: var(--vx-hw-ink);
  font: 600 10.5px/1.1 var(--vx-font);
  cursor: pointer;
}
#realm-sky .realm-loader .loader-note {
  margin: 0;
  font: 400 11px/1.3 var(--vx-font);
  color: var(--vx-hw-ink-dim);
}
#realm-sky .capture-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
#realm-sky .capture-row > .vx-button { flex: 1 1 auto; justify-content: center; }

/* ── Footer: three quiet utility keys left, the action pair right (hold to reset, the Vermilion Resume key) ── */
#realm-sky .esc-foot {
  flex: none;
  padding-block-start: 9px;
  background:
    linear-gradient(var(--vx-hw-rim-lo), var(--vx-hw-rim-lo)) top / 100% 1px no-repeat,
    linear-gradient(var(--vx-hw-rim-hi), var(--vx-hw-rim-hi)) 0 1px / 100% 1px no-repeat;
}
#realm-sky .part.acts { display: contents; }
#realm-sky .part.acts .foot {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-inline-size: 0;
}
#realm-sky .part.acts .foot > .vx-hw-key {
  min-block-size: 30px;
  white-space: nowrap;
}
#realm-sky .esc-util {
  background: transparent;
  color: var(--vx-hw-ink-dim);
  font: 500 10.5px/1 var(--vx-font);
  letter-spacing: 0.02em;
  text-transform: none;
  box-shadow: 0 0 0 1px var(--vx-hw-rule) inset, 0 1px 0 var(--vx-hw-rim-lo);
}
#realm-sky .esc-util:not(:disabled):hover { color: var(--vx-hw-ink); }
/* Hold to reset: label over a thin recessed bar that fills linearly while held and snaps back in 200 ms. */
#realm-sky .esc-hold {
  margin-inline-start: auto;
  display: inline-flex;
  flex-direction: column;
  align-items: stretch;
  gap: 4px;
  min-inline-size: 132px;
  padding: 5px 10px 6px;
  background: transparent;
  color: var(--vx-hw-ink-dim);
  box-shadow: none;
  font: 600 9.5px/1 var(--vx-font);
  letter-spacing: 0.08em;
}
#realm-sky .esc-hold-bar {
  position: relative;
  display: block;
  block-size: 5px;
  border-radius: 1px;
  overflow: hidden;
  background: var(--vx-hw-well);
  box-shadow: 0 1px 2px rgb(0 0 0 / 0.8) inset, 0 1px 0 var(--vx-hw-rim-hi);
}
#realm-sky .esc-hold-bar > .vx-hold-fill { inset: 1px; background: var(--vx-vermilion-track); box-shadow: 0 0 5px var(--vx-vermilion-glow); }
#realm-sky .esc-hold[data-holding="true"] { color: var(--vx-hw-ink); }
#realm-sky .esc-resume { min-inline-size: 104px; padding-inline: 12px; gap: 7px; font-size: 11px; }
/* The first view keeps Credits alone (first.ts hides the rest by the same rule). */
html.first #realm-sky .part.acts .foot > :not(.sky-credits-link) { display: none; }
/* Controls… (touch driving, #140) is for touch pointers. */
@media (pointer: fine) { #realm-sky .controls-row { display: none; } }

/* ── Compact landing & mobile layout (<= 640px or html.first) — horizontal tab bar, zero overflow ── */
@media (max-width: 640px) {
  #realm-sky.sky {
    inline-size: min(420px, calc(calc(100vw / var(--hud-scale, 1)) - 20px));
    block-size: min(560px, calc(calc(100dvh / var(--hud-scale, 1)) - max(24px, env(safe-area-inset-top) + env(safe-area-inset-bottom) + 20px)));
  }
  #realm-sky .esc-plate { padding: 8px 10px 8px; gap: 7px; }
  #realm-sky .esc-body {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: auto minmax(0, 1fr);
    gap: 8px;
  }
  #realm-sky .esc-rail {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 2px;
  }
  #realm-sky .esc-tab {
    min-block-size: 32px;
    padding: 6px 3px 5px;
    justify-content: center;
    text-align: center;
    font-size: 9.5px;
    gap: 0;
  }
  #realm-sky .esc-tab .tab-long { display: none; }
  #realm-sky .esc-tab .tab-short { display: inline; }
  #realm-sky .weather { grid-auto-flow: row; grid-template-columns: repeat(2, minmax(0, 1fr)); }
  #realm-sky .themes { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  #realm-sky .res-presets { grid-auto-flow: row; grid-template-columns: repeat(2, minmax(0, 1fr)); }
  #realm-sky .vision-bank { grid-auto-flow: row; grid-template-columns: repeat(2, minmax(0, 1fr)); }
  #realm-sky .sys-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  #realm-sky .esc-hold { min-inline-size: 0; flex: 1 1 96px; }
  #realm-sky .esc-resume { min-inline-size: 0; }
}
html.first #realm-sky .esc-plate { padding: 8px 10px 8px; gap: 7px; }
html.first #realm-sky .esc-body {
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: auto minmax(0, 1fr);
  gap: 8px;
}
html.first #realm-sky .esc-rail {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 2px;
}
html.first #realm-sky .esc-tab {
  min-block-size: 30px;
  padding: 6px 3px 5px;
  justify-content: center;
  text-align: center;
  font-size: 9.5px;
  gap: 0;
}
html.first #realm-sky .esc-tab .tab-long { display: none; }
html.first #realm-sky .esc-tab .tab-short { display: inline; }
html.first #realm-sky .weather { grid-auto-flow: row; grid-template-columns: repeat(2, minmax(0, 1fr)); }
html.first #realm-sky .vx-toggle-group:not(.setups) { --vx-key-size: 10px; }
html.first #realm-sky .themes { grid-template-columns: repeat(2, minmax(0, 1fr)); }
html.first #realm-sky .res-presets { grid-auto-flow: row; grid-template-columns: repeat(2, minmax(0, 1fr)); }
html.first #realm-sky .vision-bank { grid-auto-flow: row; grid-template-columns: repeat(2, minmax(0, 1fr)); }
html.first #realm-sky .sys-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
html.first #realm-sky .part.acts .foot { justify-content: flex-end; }

/* Short landscape viewports in play (<= 520px tall) */
@media (orientation: landscape) and (max-height: 520px) {
  html:not(.first) #realm > #realm-sky.sky {
    top: calc(50% + (env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px)) / 2);
    inline-size: min(560px, calc(calc(100vw / var(--hud-scale, 1)) - 2 * max(76px, env(safe-area-inset-left, 0px) + 12px, env(safe-area-inset-right, 0px) + 72px)));
    block-size: calc(calc(100dvh / var(--hud-scale, 1)) - max(24px, env(safe-area-inset-top, 0px) + env(safe-area-inset-bottom, 0px) + 20px));
  }
  html:not(.first) #realm-sky .esc-plate { padding: 7px 10px 7px; gap: 6px; }
  html:not(.first) #realm-sky .esc-body { grid-template-columns: 108px minmax(0, 1fr); gap: 10px; }
  html:not(.first) #realm-sky .esc-tab { min-block-size: 26px; padding: 4px 7px; font-size: 9.5px; }
}

/* ── Color vision assist semantic accents ── */
html[data-vx-vision="protanopia"],
html[data-vx-vision="deuteranopia"] {
  --esc-accent: #5cc8ff;
  --esc-accent-glow: rgb(92 200 255 / 0.55);
  --esc-danger-ink: #ff7cc8;
}
html[data-vx-vision="tritanopia"] {
  --esc-accent: #38f0e2;
  --esc-accent-glow: rgb(56 240 226 / 0.55);
  --esc-danger-ink: #ff6e7a;
}

/* ── Reduced transparency (OS media query + independent Comfort toggle) ── */
@media (prefers-reduced-transparency: reduce) {
  #realm .esc-backdrop { background: rgb(8 12 16 / 0.72); }
  #realm-sky.sky { backdrop-filter: none !important; -webkit-backdrop-filter: none !important; }
}
html[data-vx-solid="1"] {
  --vx-hw-blur: none;
}
html[data-vx-solid="1"][data-vx-finish="smoke"] {
  --vx-hw-bezel: linear-gradient(180deg, #323842 0%, #1a1e24 100%);
  --vx-hw-face: linear-gradient(180deg, #171b21 0%, #101318 100%);
  --vx-hw-well: #090c10;
}
html[data-vx-solid="1"][data-vx-finish="opal"] {
  --vx-hw-bezel: linear-gradient(180deg, #eef3f7 0%, #cbd7e0 100%);
  --vx-hw-face: linear-gradient(180deg, #e1eaf0 0%, #c8d5de 100%);
}
html[data-vx-solid="1"] #realm .esc-backdrop { background: rgb(8 12 16 / 0.72); }
html[data-vx-solid="1"] #realm-sky.sky { backdrop-filter: none !important; -webkit-backdrop-filter: none !important; }

/* ── Higher contrast ── */
@media (prefers-contrast: more) {
  #realm-sky.sky {
    box-shadow: 0 0 0 2px rgb(255 255 255 / 0.65) inset, 0 12px 28px rgb(0 0 0 / 0.8);
  }
  #realm-sky .esc-plate {
    box-shadow: 0 0 0 1.5px rgb(255 255 255 / 0.35) inset;
  }
  #realm-sky .vx-toggle-group:not([data-vx-live]) > label:has(input:checked) {
    box-shadow: 0 0 0 2px var(--esc-accent, var(--vx-vermilion)), 0 0 0 1px #081214 inset;
  }
  #realm-sky .limit-typed input.limit-fps,
  #realm-sky .esc-num {
    border-color: rgb(255 255 255 / 0.55);
  }
  #realm-sky .esc-applying {
    border-color: #ffd580;
    color: #fff6df;
  }
}

/* ── Reduced motion (OS media query + independent Comfort toggle) ── */
@media (prefers-reduced-motion: reduce) {
  #realm .esc-backdrop,
  #realm-sky.sky,
  #realm-sky .vx-hw-key,
  #realm-sky .vx-button,
  #realm-sky .vx-toggle-group > label,
  #realm-sky .vx-slide-toggle-paddle,
  #realm-sky .vx-led-pip,
  #realm-sky .fin-tile,
  #realm-sky .vx-hold-fill {
    transition-duration: 0.001ms !important;
  }
  #realm-sky .esc-applying-led { animation: none; }
}
html[data-vx-motion="reduce"] #realm .esc-backdrop,
html[data-vx-motion="reduce"] #realm-sky.sky,
html[data-vx-motion="reduce"] #realm-sky .vx-hw-key,
html[data-vx-motion="reduce"] #realm-sky .vx-button,
html[data-vx-motion="reduce"] #realm-sky .vx-toggle-group > label,
html[data-vx-motion="reduce"] #realm-sky .vx-slide-toggle-paddle,
html[data-vx-motion="reduce"] #realm-sky .vx-led-pip,
html[data-vx-motion="reduce"] #realm-sky .fin-tile,
html[data-vx-motion="reduce"] #realm-sky .vx-hold-fill {
  transition-duration: 0.001ms !important;
}
html[data-vx-motion="reduce"] #realm-sky .esc-applying-led { animation: none; }

/* ── Realm HUD controls outside Settings console (tools, lobbies, fold gear, touch thumbs) ── */
#realm .tools { position: absolute; left: 50%; bottom: max(30px, env(safe-area-inset-bottom)); transform: translateX(-50%); --vx-key-size: var(--vx-key-small); }
#realm .tools > label { padding-inline: calc(var(--vx) * 5.5) calc(var(--vx) * 4); white-space: nowrap; }
#realm .tools .n { margin-inline-end: 6px; color: var(--vx-ink-quiet); }
#realm .lobbies { position: absolute; left: max(24px, env(safe-area-inset-left)); top: max(24px, env(safe-area-inset-top)); min-block-size: 44px; }
html.first #realm .lobbies { display: none; }
html:has(#realm .lobbies, #lobby-tag) #card { top: calc(max(24px, env(safe-area-inset-top)) + 60px); }
html:is([data-hud="quiet"], [data-hud="wheel"]).away #realm .lobbies { opacity: 0 !important; pointer-events: none !important; transition: opacity 0.4s ease-out; }
html.riding #realm :is(.act, .held, .tools, .cues), html.riding #realm :is(.act, .held, .tools, .cues) * { visibility: hidden !important; }
#realm .thumbs { display: none; }
#realm .fold { display: none; --vx: 3px; min-inline-size: 44px; min-block-size: 44px; }
/* The 16:9 HUD switch does something only on a desk with a screen wider than 16:9, and shows only there. */
@media (pointer: coarse), (max-aspect-ratio: 16/9) { html .acc-frame-row { display: none !important; } }
#realm.folds .fold { display: block; position: absolute; right: max(16px, env(safe-area-inset-right)); top: max(16px, env(safe-area-inset-top)); z-index: 3; }
@media (pointer: coarse) {
  #realm .lobbies { top: calc(env(safe-area-inset-top, 0px) + 20px); left: calc(max(22px, calc(env(safe-area-inset-left) + 16px)) + 98px); --vx: 3px; --vx-key-size: var(--vx-key-small); min-inline-size: 64px; }
  html[data-hud="wheel"].away #realm .lobbies { opacity: 1 !important; pointer-events: auto !important; }
  #realm .fold { display: block; position: absolute; right: max(12px, env(safe-area-inset-right)); top: max(12px, env(safe-area-inset-top)); z-index: 3; }
  #realm-sky .esc-close { inline-size: 36px; block-size: 36px; font-size: 18px; }
  #realm .egg-line { bottom: auto !important; top: calc(env(safe-area-inset-top, 0px) + 140px) !important; z-index: 2; }
  @media (orientation: landscape) {
    #realm .egg-line { inline-size: min(424px, calc(calc(100vw / var(--hud-scale, 1)) - 240px)) !important; }
  }
  #realm .egg-line input { font-size: 16px !important; }
  #realm .tools { left: auto; right: max(12px, env(safe-area-inset-right)); bottom: auto; top: 50%; transform: translateY(-62%); }
  @media (orientation: portrait) { #realm .tools { top: auto; bottom: calc(max(84px, env(safe-area-inset-bottom) + 84px) + 112px); transform: none; } }
  #realm .tools > label { min-inline-size: calc(var(--vx) * 20); }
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
  @media (orientation: portrait) {
    #realm .act { grid-template-columns: auto; justify-items: end; gap: 10px; bottom: max(20px, env(safe-area-inset-bottom)); }
    #realm .fly { grid-auto-flow: column; order: 2; }
  }
}
`

const syncSliderVisual = (input: HTMLInputElement | null): void => {
  if (!input) return
  const pct = faderFraction(Number(input.value || 0), Number(input.min || 0), Number(input.max || 100))
  input.closest<HTMLElement>('.esc-fader')?.style.setProperty('--fader-pct', pct.toFixed(4))
}

const isReducedMotion = (): boolean =>
  document.documentElement.dataset.vxMotion === 'reduce' ||
  (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches)

const FOCUSABLE_SEL = 'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex]:not([tabindex="-1"])'

type KitApi = {
  adopt(root?: Element): void
  release?(root?: Element): void
  refresh?(el: Element): void
  applySlimFinish?(name: string, rootEl?: HTMLElement | null): string
  sound?(on: boolean): void
  soundVolume?(scale: number): void
  cue?(name: string, opts?: { target: Element }): void
}

/** Puts the realm's controls and Settings console on the page. Returns what the checks reach through `engine.realmControls`. */
export function realmControls(page: RealmPage) {
  const sky = skies(page.march, page.hour, page.setHour, page.east)
  const mode = page.modes ? modes({ ...page.modes, sky, hour: page.hour, setHour: page.setHour }) : null
  const style = document.createElement('style')
  style.textContent = STYLE + SETTINGS_CRAFT_CSS
  const sheet = document.createElement('link')
  sheet.rel = 'stylesheet'
  sheet.href = new URL('../kit/voxelmorphism.css', import.meta.url).href
  document.head.append(sheet, style)
  legends()
  const html = document.documentElement
  html.dataset.vxLook = 'lit'
  const plainOnly = new URLSearchParams(location.search).get('kit') === 'plain'
  if (plainOnly) html.setAttribute('data-vx-plain', '')

  // Apply persisted hardware finish & accessibility preferences on mount.
  let currentFinish: UiFinish = loadSavedFinish()
  html.dataset.vxFinish = currentFinish
  // The seven Finish & Fittings enclosures dress the HUD's housings where a build was saved (#1378).
  applyHudEnclosure(html)
  let uiAccess: UiAccessPrefs = loadUiAccess()
  applyUiAccess(uiAccess, html)
  let shooterPrefs: ShooterPrefs = loadShooterPrefs()
  let experimentalTools = loadExperimentalTools()
  let experimentalDriverCam = loadExperimentalDriverCam()
  let fallbackAudio: AudioPrefs = page.audio ? page.audio.get() : loadAudioPrefs()
  const audioApi = page.audio ?? {
    get: () => fallbackAudio,
    set: (patch: AudioPrefsPatch) => {
      fallbackAudio = saveAudioPrefs(sanitizeAudioPrefs({ ...fallbackAudio, ...patch }, fallbackAudio))
      return fallbackAudio
    },
  }
  const initAudio = audioApi.get()
  const initSens = clampMouseSensitivity(page.controls.sensitivity ?? DEFAULT_MOUSE_SENSITIVITY)
  const initZoomSens = clampZoomSensitivity(page.controls.zoomSensitivity ?? DEFAULT_ZOOM_SENSITIVITY)
  const initSensSlider = Math.max(0.1, Math.min(8, initSens))
  const initZoomSlider = Math.max(0.2, Math.min(2.5, initZoomSens))

  const root = document.createElement('div')
  root.id = 'realm'
  const gfx = realmGraphicsMarkup(page.graphics?.presets ?? [])
  const captures = realmCaptureActions(page)
  const postFxList = realmPostFx(page)
  const savedLook = loadSavedLookTheme()
  const lookOpts = realmLookOptions(savedLook)
  const scalePct = Math.round(uiAccess.scale * 100)

  root.innerHTML = /* html */ `
    ${page.servers ? '<button class="vx-button lobbies" type="button" aria-haspopup="dialog" title="Other players’ servers: join one, or host your own">Servers</button>' : ''}
    <button class="vx-button fold" type="button" aria-expanded="false" aria-controls="realm-sky" aria-label="Weather, time of day and graphics" title="Weather, time of day and graphics" data-vx-icon="gear" data-vx-icon-only></button>
    <div class="esc-backdrop" aria-hidden="true" hidden></div>
    <section class="vx-deck sky" id="realm-sky" data-vx-hw="panel" data-vx-rails role="dialog" aria-modal="false" aria-label="Settings console">
      <i class="vx-screw tl" aria-hidden="true"></i>
      <i class="vx-screw tr" aria-hidden="true"></i>
      <i class="vx-screw bl" aria-hidden="true"></i>
      <i class="vx-screw br" aria-hidden="true"></i>
      <div class="vx-plate esc-plate" data-vx-hw="none">
        ${craftHeaderMarkup(savedEnclosure())}

        <div class="esc-applying" role="status" aria-live="polite" hidden>
          <i class="esc-applying-led" aria-hidden="true"></i>
          <span class="esc-applying-text">Applying settings, please wait…</span>
        </div>

        <div class="esc-body">
          <div class="esc-rail" data-vx-hw="cavity" data-vx-mounted role="tablist" aria-label="Settings categories" aria-orientation="vertical">
            ${TABS.map((t, idx) => tabKeyMarkup(t, idx === 0)).join('')}
          </div>

          <div class="vx-craft-aperture esc-aperture" data-vx-hw="none">
          <div class="esc-panes vx-fade-y">
            <!-- 1. WORLD & SKY -->
            <div class="esc-pane part world" id="esc-pane-world" role="tabpanel" aria-labelledby="esc-tab-world">
              ${page.modes ? `<div class="esc-field">
                <div class="esc-field-hdr"><h2>Sky mode</h2></div>
                <div class="vx-toggle-group modes" role="radiogroup" aria-label="Sky">
                  ${MODES.map((m) => `<label title="${MODE_TITLES[m]}"><input type="radio" name="realm-mode" value="${m}">${MODE_NAMES[m]}</label>`).join('')}
                </div>
              </div>` : ''}

              <div class="esc-field esc-tod">
                <div class="esc-field-hdr"><h2>Time of day</h2></div>
                <div class="esc-fader-row">
                  <div class="esc-fader-col">
                    ${faderMarkup('<input type="range" min="0" max="24" step="0.25" aria-label="Time of day">', faderMarks(0, 24, [0, 6, 12, 18, 24], clock))}
                  </div>
                  <output class="vx-oled esc-tod-oled" aria-live="off">12:00</output>
                </div>
              </div>

              <div class="esc-field">
                <div class="esc-field-hdr"><h2>Weather</h2></div>
                <div class="vx-toggle-group weather" role="radiogroup" aria-label="Weather">
                  ${WEATHERS.map((w) => `<label><input type="radio" name="realm-weather" value="${w}">${NAMES[w]}</label>`).join('')}
                </div>
              </div>

              <div class="esc-field esc-look">
                <div class="esc-field-hdr"><h2>Look theme</h2></div>
                <div class="vx-toggle-group themes" role="radiogroup" aria-label="Look theme">
                  ${lookOpts.map((opt) => `<label><input type="radio" name="realm-look" value="${opt.id}"${opt.checked ? ' checked' : ''}>${opt.label}</label>`).join('')}
                </div>
              </div>

              ${page.windowEffect ? `<div class="esc-field win-fx">
                <header class="sub g"><h3>Window glow</h3></header>
                <div class="vx-toggle-group window-fx" role="radiogroup" aria-label="Window glow">
                  ${page.windowEffect.modes.map((m) => `<label title="${WINDOW_FX_TITLES[m]}"><input type="radio" name="realm-window-fx" value="${m}">${WINDOW_FX_NAMES[m]}</label>`).join('')}
                </div>
              </div>` : ''}

              ${captures.length ? `<div class="esc-field">
                <div class="esc-field-hdr"><h3>Capture</h3></div>
                <div class="capture-row"></div>
              </div>` : ''}
            </div>

            <!-- 2. GRAPHICS -->
            <div class="esc-pane part gfx" id="esc-pane-graphics" role="tabpanel" aria-labelledby="esc-tab-graphics" hidden>
              ${page.graphics ? `
                ${page.graphics.resolution ? `<div class="gfx-setup">
                  <header class="sub g"><h3>Preset</h3><output class="setup-auto" aria-live="polite"></output></header>
                  ${gfx.setups}
                  <button class="vx-button auto-detect" type="button" title="Detect the best graphics tier for this GPU and display">Auto-detect</button>
                </div>` : ''}
                <div class="custom" ${page.graphics.resolution ? 'hidden' : ''}>
                  ${page.graphics.resolution ? `<div class="gfx-level">
                    <header class="sub g"><h3>Graphics features</h3></header>
                    ${gfx.toggles}
                  </div>` : `<div class="gfx-level">
                    <header class="sub g"><h3>Graphics quality</h3></header>
                    ${gfx.levels}
                  </div>`}
                </div>
              ` : '<p class="esc-sub-note">Graphics controls are not available in this view.</p>'}
              ${postFxList.length ? '<div class="esc-postfx" role="group" aria-label="Post-processing"></div>' : ''}
            </div>

            <!-- 3. SCREEN -->
            <div class="esc-pane part screen" id="esc-pane-screen" role="tabpanel" aria-labelledby="esc-tab-screen" hidden>
              ${page.graphics && (page.graphics.resolution || page.graphics.upscaler || page.graphics.motionBlur) ? `
                ${page.graphics.resolution ? `<div class="res-dynamic">
                  <label class="vx-toggle res-auto" title="Draws fewer pixels when a view gets demanding, so the game stays smooth. With a low limit it steps in only when the frame rate slips.">
                    <span class="r-title">Dynamic resolution</span>
                    <input type="checkbox" role="switch" class="res-auto">
                    ${SLIDE_TOGGLE}
                  </label>
                  <div class="res-manual" hidden>
                    ${page.graphics.upscaler ? `<div class="vx-toggle-group res-presets" role="radiogroup" aria-label="Upscaling quality preset">
                      ${page.graphics.upscaler.presets.filter((p) => MANUAL_PRESETS.includes(p.id)).map((p) => `<label title="${p.label}"><input type="radio" name="realm-up-preset" value="${p.id}">${p.shortLabel}</label>`).join('')}
                    </div>` : ''}
                    <header class="sub"><h3>Resolution</h3><output class="vx-oled vermilion res" aria-live="off"></output></header>
                    ${faderMarkup('<input class="res" type="range" min="30" max="100" step="1" aria-label="Resolution, percent of the screen\'s pixels">', faderMarks(30, 100, [30, 50, 75, 100], pctText))}
                  </div>
                </div>` : ''}
                ${page.graphics.upscaler ? `<div class="res-upscale">
                  <header class="sub"><h3>Upscaling</h3></header>
                  <div class="vx-toggle-group upscale-modes" role="radiogroup" aria-label="Upscaling">
                    ${page.graphics.upscaler.modes.map((m) => `<label title="${UPSCALE_TITLES[m]}"><input type="radio" name="realm-upscale" value="${m}">${UPSCALE_NAMES[m]}</label>`).join('')}
                  </div>
                </div>
                <div class="res-sharpness">
                  <header class="sub"><h3>Sharpness</h3><output class="vx-oled vermilion sharp" aria-live="off"></output></header>
                  ${faderMarkup('<input class="sharp" type="range" min="0" max="100" step="5" aria-label="Upscaling sharpness">')}
                </div>` : ''}
                ${page.graphics.motionBlur ? `<div class="blur-amount" title="Motion blur: smear what moves fast across a frame, as a camera's shutter does. 100% is the film shutter for the frame rate; 0 is off">
                  <header class="sub"><h3>Motion blur</h3><output class="vx-oled vermilion blur" aria-live="off"></output></header>
                  ${faderMarkup('<input class="blur" type="range" min="0" max="100" step="5" aria-label="Motion blur strength, percent of the film shutter">')}
                </div>` : ''}
                ${page.graphics.resolution ? `<div class="fps-limit">
                  <header class="sub g"><h3>FPS limit</h3><output class="fps-here" aria-live="off"></output></header>
                  ${gfx.limit}
                </div>` : ''}
              ` : '<p class="esc-sub-note">Screen controls are not available in this view.</p>'}
              ${drivingHudMarkup(loadSpeedUnit(), loadShowSpeedo())}
            </div>

            <!-- 4. CONTROLS -->
            <div class="esc-pane" id="esc-pane-controls" role="tabpanel" aria-labelledby="esc-tab-controls" hidden>
              <div class="esc-field mouse-aim">
                <div class="esc-field-hdr"><h2>Mouse &amp; Aim</h2></div>
                <div class="aim-row">
                  <label class="aim-lbl" for="sens-num"><span>Sensitivity<small>m_yaw 0.022°</small></span></label>
                  <div class="aim-ctl">
                    ${faderMarkup(`<input class="sens-range" type="range" min="0.1" max="8" step="0.05" value="${initSensSlider}" aria-label="Mouse sensitivity">`)}
                    <input id="sens-num" class="sens-num esc-num" type="number" inputmode="decimal" min="0.05" max="20" step="any" value="${initSens}" aria-label="Mouse sensitivity value">
                  </div>
                </div>
                <div class="aim-row">
                  <label class="aim-lbl" for="zoom-sens-num"><span>Zoom ratio<small>Scoped FOV scale</small></span></label>
                  <div class="aim-ctl">
                    ${faderMarkup(`<input class="zoom-sens-range" type="range" min="0.2" max="2.5" step="0.05" value="${initZoomSlider}" aria-label="Zoom sensitivity ratio">`)}
                    <input id="zoom-sens-num" class="zoom-sens-num esc-num" type="number" inputmode="decimal" min="0.1" max="5" step="any" value="${initZoomSens}" aria-label="Zoom sensitivity ratio value">
                  </div>
                </div>
                <label class="vx-toggle">
                  <span class="esc-toggle-copy"><strong>Hitmarkers (opt-in)</strong><small>Flash brief tick on confirmed hits (off by default)</small></span>
                  <input type="checkbox" role="switch" class="acc-hitmarkers"${shooterPrefs.combatHitmarkers ? ' checked' : ''}>
                  ${SLIDE_TOGGLE}
                </label>
              </div>
              <div class="esc-field esc-experimental">
                <div class="esc-field-hdr"><h2>Experimental</h2></div>
                <label class="vx-toggle">
                  <span class="esc-toggle-copy"><strong>Experimental weapons &amp; tools</strong><small>Show Tennis, Grapple, Wand, and Torch in the weapon wheel</small></span>
                  <input type="checkbox" role="switch" class="acc-experimental-tools"${experimentalTools ? ' checked' : ''}>
                  ${SLIDE_TOGGLE}
                </label>
                <label class="vx-toggle">
                  <span class="esc-toggle-copy"><strong>Behind-the-wheel camera</strong><small>Allow first-person driver’s seat view and CarPlay in landscape (off by default)</small></span>
                  <input type="checkbox" role="switch" class="acc-experimental-driver-cam"${experimentalDriverCam ? ' checked' : ''}>
                  ${SLIDE_TOGGLE}
                </label>
              </div>
              <div class="bind-head">
                <h2>Key bindings</h2>
                <button class="vx-hw-key esc-reset-keys" type="button" title="Restore all default key bindings">Reset all keys</button>
              </div>
              <output class="bind-status" aria-live="polite"></output>
              <div class="bind-list"></div>
              ${page.driveControls ? `<div class="esc-field controls-row">
                <div class="esc-field-hdr"><h3>Touch driving</h3></div>
                <button class="vx-button controls" type="button" aria-haspopup="dialog" title="How a car steers and drives by touch">Touch driving controls…</button>
              </div>` : ''}
            </div>

            <!-- 5. COMFORT -->
            <div class="esc-pane" id="esc-pane-comfort" role="tabpanel" aria-labelledby="esc-tab-comfort" hidden>
              <div class="esc-field">
                <div class="esc-field-hdr"><h2>Hardware finish</h2></div>
                ${finishTilesMarkup(currentFinish, FINISH_LABELS)}
                <p class="esc-sub-note">The play HUD's finish. This console wears your Finish &amp; Fittings build: its badge, top left, opens it.</p>
              </div>

              <div class="esc-field">
                <div class="esc-field-hdr">
                  <h2>UI scale</h2>
                  <output class="vx-oled vermilion ui-scale-out" aria-live="off">${scalePct}%</output>
                </div>
                ${faderMarkup(`<input class="ui-scale" type="range" min="${UI_SCALE_MIN}" max="${UI_SCALE_MAX}" step="5" value="${scalePct}" aria-label="UI scale percentage">`, faderMarks(UI_SCALE_MIN, UI_SCALE_MAX, UI_SCALE_MARKS, pctText))}
              </div>

              <div class="esc-field">
                <div class="esc-field-hdr"><h2>Color vision assist</h2></div>
                <div class="vx-toggle-group vision-bank" role="radiogroup" aria-label="Color vision assist">
                  ${VISION_OPTIONS.map((v) => `<label title="${v.label}"><input type="radio" name="realm-vision" value="${v.id}"${v.id === uiAccess.vision ? ' checked' : ''}>${v.shortLabel}</label>`).join('')}
                </div>
              </div>

              <div class="comfort-switches">
                <label class="vx-toggle">
                  <span class="esc-toggle-copy"><strong>Captions</strong><small>Show dialogue and audio cue captions</small></span>
                  <input type="checkbox" role="switch" class="acc-captions"${uiAccess.captions ? ' checked' : ''}>
                  ${SLIDE_TOGGLE}
                </label>
                <label class="vx-toggle">
                  <span class="esc-toggle-copy"><strong>Reduced motion</strong><small>Remove springs &amp; transitions; keep 1:1 drag</small></span>
                  <input type="checkbox" role="switch" class="acc-motion"${uiAccess.reducedMotion ? ' checked' : ''}>
                  ${SLIDE_TOGGLE}
                </label>
                <label class="vx-toggle">
                  <span class="esc-toggle-copy"><strong>Solid panels (reduce transparency)</strong><small>Opaque hardware frames without backdrop blur</small></span>
                  <input type="checkbox" role="switch" class="acc-solid"${uiAccess.reducedTransparency ? ' checked' : ''}>
                  ${SLIDE_TOGGLE}
                </label>
                <label class="vx-toggle">
                  <span class="esc-toggle-copy"><strong>Switch click SFX</strong><small>Tactile mechanical click on key presses</small></span>
                  <input type="checkbox" role="switch" class="acc-sfx"${uiAccess.clickSfx ? ' checked' : ''}>
                  ${SLIDE_TOGGLE}
                </label>
                <label class="vx-toggle acc-frame-row">
                  <span class="esc-toggle-copy"><strong>16:9 HUD</strong><small>On a wider screen, keep the map and keys near the middle</small></span>
                  <input type="checkbox" role="switch" class="acc-frame"${uiAccess.frame16x9 ? ' checked' : ''}>
                  ${SLIDE_TOGGLE}
                </label>
              </div>
            </div>

            <!-- 6. AUDIO & SYSTEM -->
            <div class="esc-pane" id="esc-pane-system" role="tabpanel" aria-labelledby="esc-tab-system" hidden>
              <div class="esc-field audio-levels" role="group" aria-label="Audio volume and mute">
                <div class="esc-field-hdr"><h2>Audio &amp; Volume</h2></div>
                <div class="comfort-switches">
                  <label class="vx-toggle">
                    <span class="esc-toggle-copy"><strong>Mute audio</strong><small>Silence engine, SFX, music and streaming radio</small></span>
                    <input type="checkbox" role="switch" class="audio-mute"${initAudio.muted ? ' checked' : ''}>
                    ${SLIDE_TOGGLE}
                  </label>
                </div>
                <div class="esc-field-hdr audio-sub">
                  <h3>Master volume</h3>
                  <output class="vx-oled vermilion audio-master-out" aria-live="off">${initAudio.muted ? 'Muted' : `${Math.round(initAudio.master * 100)}%`}</output>
                </div>
                ${faderMarkup(`<input class="audio-master" type="range" min="0" max="100" step="1" value="${Math.round(initAudio.master * 100)}" aria-label="Master volume percentage">`)}
                <div class="esc-field-hdr audio-sub">
                  <h3>Effects (SFX)</h3>
                  <output class="vx-oled vermilion audio-sfx-out" aria-live="off">${Math.round(initAudio.sfx * 100)}%</output>
                </div>
                ${faderMarkup(`<input class="audio-sfx" type="range" min="0" max="100" step="1" value="${Math.round(initAudio.sfx * 100)}" aria-label="Effects volume percentage">`)}
                <div class="esc-field-hdr audio-sub">
                  <h3>Music &amp; radio</h3>
                  <output class="vx-oled vermilion audio-music-out" aria-live="off">${Math.round(initAudio.music * 100)}%</output>
                </div>
                ${faderMarkup(`<input class="audio-music" type="range" min="0" max="100" step="1" value="${Math.round(initAudio.music * 100)}" aria-label="Music and radio volume percentage">`)}
              </div>

              ${page.engineSound ? `<div class="esc-field engine-snd">
                <header class="sub"><h3>Engine sound</h3></header>
                <div class="vx-toggle-group engine-sound" role="radiogroup" aria-label="Engine sound">
                  ${page.engineSound.modes.map((m) => `<label title="${ENGINE_SOUND_TITLES[m]}"><input type="radio" name="realm-engine-sound" value="${m}">${ENGINE_SOUND_NAMES[m]}</label>`).join('')}
                </div>
              </div>` : ''}

              ${page.radio || page.ai || page.servers || page.say || page.report || page.install ? `<div class="esc-field">
                <div class="esc-field-hdr"><h2>Connections &amp; tools</h2></div>
                <div class="sys-grid">
                  ${page.radio ? '<button class="vx-button radio" type="button" aria-haspopup="dialog" title="Radio &amp; connected music playlists (N to tune, Shift+N for picker)">Radio…</button>' : ''}
                  ${page.ai ? '<button class="vx-button ai" type="button" aria-haspopup="dialog" title="Connect your own AI to make new things">Your AI…</button>' : ''}
                  ${page.servers ? '<button class="vx-button esc-servers" type="button" aria-haspopup="dialog" title="Other players’ servers: join one, or host your own">Servers…</button>' : ''}
                  ${page.say ? '<button class="vx-button say" type="button" aria-keyshortcuts="Enter" title="Say something to the city (Enter)">Say…</button>' : ''}
                  ${page.report ? '<button class="vx-button report" type="button" aria-haspopup="dialog" title="Report a bug or something that looks off (F8)">Report bug…</button>' : ''}
                  ${page.install ? '<button class="vx-button install" type="button" hidden title="Install Voxelwright for fullscreen and offline play">Install app</button>' : ''}
                </div>
              </div>` : ''}

              ${page.saved ? `<div class="esc-field part saved" role="group" aria-label="Saved game">
                <div class="esc-field-hdr"><h2>Saved place &amp; car</h2></div>
                <div class="saved-keys">
                  <button class="vx-button forget" type="button" title="Forget where you were and the car you last drove">Reset saved place &amp; car</button>
                  <button class="vx-button replay" type="button" title="Play the intro from the start">Play the intro</button>
                </div>
                <output class="saved-said" aria-live="polite"></output>
              </div>` : ''}

              <div class="sys-loader-slot"></div>

            </div>
          </div>
          <div class="esc-scrollbar" aria-hidden="true"><span class="esc-scroll-thumb"></span></div>
          </div>
        </div>

        <div class="esc-foot">
          ${KBD_HINTS_MARKUP}
          <div class="part acts" role="group" aria-label="Actions">
            <!-- The first ".sky .foot": entry.ts and explore.ts prepend "Back to the view" here, ahead of Report a bug. -->
            <div class="foot">
              ${page.report ? '<button class="vx-hw-key esc-util report" type="button" aria-haspopup="dialog" title="Report a bug or something that looks off (F8)">Report a bug</button>' : ''}
              <button class="vx-hw-key esc-util sky-credits-link" type="button" popovertarget="first-credits" title="Whose data this place is made from">Credits</button>
              ${page.recovery ? '<button class="vx-hw-key esc-util esc-unstuck" type="button" hidden title="Free yourself when stuck">Unstuck</button>' : ''}
              <button class="vx-hw-key vx-hold esc-hold reset" type="button" data-vx-kind="danger" title="Hold to put the world back as it was (Backspace)"><span class="reset-lbl">Hold to reset world</span><span class="esc-hold-bar" aria-hidden="true"><span class="vx-hold-fill"></span></span></button>
              <button class="vx-hw-key esc-resume" type="button" data-vx-kind="main" aria-keyshortcuts="Escape" title="Resume play (Esc)">Resume</button>
            </div>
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
          <button class="vx-button down" type="button" aria-label="Fly down" hidden>Down</button>
        </div>
        <button class="vx-button use" type="button" data-vx-kind="main" aria-label="Use the tool">Use</button>
        <button class="vx-button shoot" type="button" data-vx-kind="main" aria-label="Shoot" hidden>Shoot</button>
        <button class="vx-button reload" type="button" aria-label="Reload" hidden>Reload</button>
        <button class="vx-button aim" type="button" aria-label="Aim" aria-pressed="false" hidden>Aim</button>
      </div>
    </div>`

  // Mount Capture actions in WORLD & SKY
  const captureRow = root.querySelector<HTMLElement>('.capture-row')
  if (captureRow) {
    for (const action of captures) {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'vx-button'
      button.setAttribute('data-vx-hw', 'keycap')
      button.textContent = action.label
      button.addEventListener('click', () => action.run?.())
      captureRow.append(button)
    }
  }

  // Mount Post-FX toggles in GRAPHICS
  const postFxHost = root.querySelector<HTMLElement>('.esc-postfx')
  if (postFxHost) {
    for (const effect of postFxList) {
      const label = document.createElement('label')
      label.className = 'vx-toggle'
      const copy = document.createElement('span')
      copy.className = 'esc-toggle-copy'
      const title = document.createElement('strong')
      title.textContent = effect.label
      copy.append(title)
      const toggle = document.createElement('input')
      toggle.type = 'checkbox'
      toggle.setAttribute('role', 'switch')
      toggle.checked = effect.checked
      toggle.disabled = effect.disabled
      toggle.addEventListener('change', () => effect.change?.(toggle.checked))
      label.append(copy, toggle)
      label.insertAdjacentHTML('beforeend', SLIDE_TOGGLE)
      postFxHost.append(label)
    }
  }

  // Mount Loading sequence picker in AUDIO & SYSTEM (comes after GRAPHICS .custom in DOM order)
  root.querySelector('.sys-loader-slot')?.append(loaderChoice())

  document.body.append(root)
  // The page's own bar of tools, its round button and its plain reset are this one's now.
  // (`hidden` as well as the style: minimap.ts's :has() reads `hidden`, never the style attribute, #974.)
  for (const id of ['tools', 'boom']) { const old = document.getElementById(id); if (old) { old.style.display = 'none'; old.hidden = true } }

  const $ = <T extends Element>(s: string) => root.querySelector<T>(s)!
  const panel = $<HTMLElement>('#realm-sky')
  // A physical groove needs a measured box even when its emitter is dark.
  for (const label of panel.querySelectorAll('.vx-toggle-group > label')) {
    label.setAttribute('data-vx-hw', 'keycap')
    const led = document.createElement('i')
    led.className = 'esc-option-led'
    led.setAttribute('data-vx-hw', 'groove-led')
    led.setAttribute('aria-hidden', 'true')
    label.append(led)
  }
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
  const studioKey = $<HTMLButtonElement>('.esc-studio'), badgeKey = $<HTMLButtonElement>('.esc-badge')
  studioKey.addEventListener('click', () => { if (studioReachable()) navigateSettings(STUDIO_ROUTE) })
  badgeKey.addEventListener('click', () => { if (studioReachable()) navigateSettings(FINISH_ROUTE) })
  // No page serves /studio yet: the Studio key, S and the badge's link wait for #1367's hook (or ?studio), as ref 47's console.
  const syncStudio = () => {
    const on = studioReachable()
    panel.dataset.escStudio = on ? 'on' : 'off'
    studioKey.hidden = !on
    badgeKey.disabled = !on
    craft.sync()
  }
  syncStudio()
  onSettingsNavigator(syncStudio)
  const hourIn = $<HTMLInputElement>('#esc-pane-world input[type=range]')
  const hourOut = $<HTMLOutputElement>('#esc-pane-world output')
  const weathers = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-weather]')]
  const modeKeys = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-mode]')]
  const lookKeys = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-look]')]
  const tools = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-tool]')]
  const graphics = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-graphics]')]
  const windowFx = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-window-fx]')]
  const engineSounds = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-engine-sound]')]
  const audioMuteIn = $<HTMLInputElement>('input.audio-mute')
  const audioMasterIn = $<HTMLInputElement>('input.audio-master')
  const audioMasterOut = $<HTMLOutputElement>('output.audio-master-out')
  const audioSfxIn = $<HTMLInputElement>('input.audio-sfx')
  const audioSfxOut = $<HTMLOutputElement>('output.audio-sfx-out')
  const audioMusicIn = $<HTMLInputElement>('input.audio-music')
  const audioMusicOut = $<HTMLOutputElement>('output.audio-music-out')
  const blurIn = root.querySelector<HTMLInputElement>('input.blur'), blurOut = root.querySelector<HTMLOutputElement>('output.blur')
  const sharpIn = root.querySelector<HTMLInputElement>('input.sharp'), sharpOut = root.querySelector<HTMLOutputElement>('output.sharp')
  const res = page.graphics?.resolution, up = page.graphics?.upscaler
  const resAuto = root.querySelector<HTMLInputElement>('input.res-auto')
  const resManual = root.querySelector<HTMLElement>('.res-manual')
  const resIn = root.querySelector<HTMLInputElement>('input.res'), resOut = root.querySelector<HTMLOutputElement>('output.res')
  const setupKeys = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-setup]')]
  const autoDetectBtn = root.querySelector<HTMLButtonElement>('button.auto-detect')
  const setupAutoOut = root.querySelector<HTMLOutputElement>('output.setup-auto')
  const featureToggles = [...root.querySelectorAll<HTMLInputElement>('input.gfx-feature')]
  const limitKeys = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-limit]')]
  const limitIn = root.querySelector<HTMLInputElement>('input.limit-fps')
  const customBox = root.querySelector<HTMLElement>('.part.gfx .custom')
  const upscaleModes = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-upscale]')]
  const upPresets = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-up-preset]')]
  const stick = $<HTMLElement>('.stick'), cap = $<HTMLElement>('.stick .cap')
  const coarse = matchMedia('(pointer: coarse)')
  const narrowMedia = matchMedia('(max-width: 640px)')
  const tabRail = $<HTMLElement>('.esc-rail')
  const syncRailOrientation = () => tabRail.setAttribute('aria-orientation', narrowMedia.matches ? 'horizontal' : 'vertical')
  syncRailOrientation()
  narrowMedia.addEventListener('change', syncRailOrientation)

  // Settings and realm controls stay on machined CSS without booting the legacy kit WebGPU stage (#1490).
  const kit: KitApi | null = null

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
  const selectTab = (id: TabId, focusTab = false) => rail.select(id, focusTab)

  // ── Mouse sensitivity, zoom ratio & opt-in hitmarkers (CONTROLS tab) ──
  const sensRange = $<HTMLInputElement>('input.sens-range')
  const sensNum = $<HTMLInputElement>('input.sens-num')
  const zoomSensRange = $<HTMLInputElement>('input.zoom-sens-range')
  const zoomSensNum = $<HTMLInputElement>('input.zoom-sens-num')
  const accHitmarkers = $<HTMLInputElement>('input.acc-hitmarkers')
  const accExperimentalTools = $<HTMLInputElement>('input.acc-experimental-tools')
  const accExperimentalDriverCam = $<HTMLInputElement>('input.acc-experimental-driver-cam')
  syncSliderVisual(sensRange)
  syncSliderVisual(zoomSensRange)

  const applySensitivity = (raw: number, syncNum: boolean) => {
    const clamped = clampMouseSensitivity(raw)
    page.controls.sensitivity = clamped
    sensRange.value = String(Math.max(0.1, Math.min(8, clamped)))
    syncSliderVisual(sensRange)
    if (syncNum) sensNum.value = String(clamped)
  }
  const applyZoomSensitivity = (raw: number, syncNum: boolean) => {
    const clamped = clampZoomSensitivity(raw)
    page.controls.zoomSensitivity = clamped
    zoomSensRange.value = String(Math.max(0.2, Math.min(2.5, clamped)))
    syncSliderVisual(zoomSensRange)
    if (syncNum) zoomSensNum.value = String(clamped)
  }
  sensRange.addEventListener('input', () => applySensitivity(Number(sensRange.value), true))
  sensNum.addEventListener('input', () => {
    const n = Number(sensNum.value)
    if (Number.isFinite(n) && n > 0) applySensitivity(n, false)
  })
  sensNum.addEventListener('change', () => {
    const n = Number(sensNum.value)
    applySensitivity(Number.isFinite(n) && n > 0 ? n : (page.controls.sensitivity ?? DEFAULT_MOUSE_SENSITIVITY), true)
  })
  zoomSensRange.addEventListener('input', () => applyZoomSensitivity(Number(zoomSensRange.value), true))
  zoomSensNum.addEventListener('input', () => {
    const n = Number(zoomSensNum.value)
    if (Number.isFinite(n) && n > 0) applyZoomSensitivity(n, false)
  })
  zoomSensNum.addEventListener('change', () => {
    const n = Number(zoomSensNum.value)
    applyZoomSensitivity(Number.isFinite(n) && n > 0 ? n : (page.controls.zoomSensitivity ?? DEFAULT_ZOOM_SENSITIVITY), true)
  })
  accHitmarkers.addEventListener('change', () => {
    shooterPrefs = { combatHitmarkers: accHitmarkers.checked }
    saveShooterPrefs(shooterPrefs)
    page.onShooterPrefs?.(shooterPrefs)
  })
  accExperimentalTools.addEventListener('change', () => {
    experimentalTools = accExperimentalTools.checked
    saveExperimentalTools(experimentalTools)
    page.onExperimentalTools?.(experimentalTools)
  })
  accExperimentalDriverCam.addEventListener('change', () => {
    experimentalDriverCam = accExperimentalDriverCam.checked
    saveExperimentalDriverCam(experimentalDriverCam)
    page.onExperimentalDriverCam?.(experimentalDriverCam)
  })

  // ── Key Rebinding table (CONTROLS tab, wired to actions.ts) ──
  const bindList = $<HTMLElement>('.bind-list')
  const bindStatus = $<HTMLOutputElement>('.bind-status')
  const resetAllKeysBtn = $<HTMLButtonElement>('.esc-reset-keys')
  type ListenTarget = { readonly kind: 'static'; readonly id: ActionId } | { readonly kind: 'dynamic'; readonly id: string }
  let listeningId: ListenTarget | null = null
  const capButtons = new Map<ActionId, HTMLButtonElement>()
  const rowResetButtons = new Map<ActionId, HTMLButtonElement>()
  const dynCapButtons = new Map<string, HTMLButtonElement>()
  const dynRowResetButtons = new Map<string, HTMLButtonElement>()
  let lastDynSig = ''

  const setBindStatus = (msg: string, err = false) => {
    bindStatus.value = msg
    if (err) bindStatus.dataset.err = '1'
    else delete bindStatus.dataset.err
  }

  const dynSection = document.createElement('div')
  dynSection.className = 'bind-group bind-dynamic'
  dynSection.hidden = true
  const dynHdr = document.createElement('div')
  dynHdr.className = 'bind-group-title'
  dynHdr.textContent = 'Sandbox & Rules'
  const dynRows = document.createElement('div')
  dynSection.append(dynHdr, dynRows)

  const makeBindRow = (opts: {
    id: string
    label: string
    defaultCode: string
    rebindable: boolean
    currentGlyph: string
    isDefault: boolean
    isListening: () => boolean
    onToggleListen: () => void
    onReset: () => void
    capStore: { set(btn: HTMLButtonElement): void }
    rstStore: { set(btn: HTMLButtonElement): void }
  }) => {
    const row = document.createElement('div')
    row.className = 'bind-row'
    const lbl = document.createElement('span')
    lbl.className = 'bind-lbl'
    lbl.textContent = opts.label
    const actWrap = document.createElement('div')
    actWrap.className = 'bind-acts'

    const capBtn = document.createElement('button')
    capBtn.type = 'button'
    capBtn.className = 'vx-hw-key bind-cap'
    capBtn.dataset.actionId = opts.id
    capBtn.textContent = opts.isListening() ? 'Press key…' : opts.currentGlyph
    if (!opts.rebindable) {
      capBtn.disabled = true
      capBtn.title = `${opts.label} stays fixed`
    } else {
      capBtn.title = `Click to rebind ${opts.label}`
      capBtn.addEventListener('click', opts.onToggleListen)
    }
    opts.capStore.set(capBtn)
    actWrap.append(capBtn)

    if (opts.rebindable) {
      const rstBtn = document.createElement('button')
      rstBtn.type = 'button'
      rstBtn.className = 'vx-hw-key bind-row-reset'
      rstBtn.dataset.actionId = opts.id
      rstBtn.textContent = '↺'
      rstBtn.title = `Reset ${opts.label} to ${formatKeyCode(opts.defaultCode)}`
      rstBtn.setAttribute('aria-label', `Reset ${opts.label} to default`)
      rstBtn.hidden = opts.isDefault
      rstBtn.addEventListener('click', opts.onReset)
      opts.rstStore.set(rstBtn)
      actWrap.append(rstBtn)
    }

    row.append(lbl, actWrap)
    return row
  }

  const rebuildDynamicRows = () => {
    const specs = actions.dynamicList()
    const sig = specs.map((s) => `${s.id}\0${s.label}\0${s.defaultCode}\0${s.rebindable}`).join('\n')
    if (sig === lastDynSig) return
    lastDynSig = sig
    if (listeningId?.kind === 'dynamic' && !specs.some((s) => s.id === listeningId?.id)) {
      cancelListening('')
      setBindStatus('')
    }
    const activeEl = document.activeElement
    const focusedActionId = activeEl instanceof HTMLElement && dynRows.contains(activeEl)
      ? activeEl.dataset.actionId ?? null
      : null
    const focusedReset = Boolean(activeEl instanceof HTMLElement && activeEl.classList.contains('bind-row-reset'))
    dynCapButtons.clear()
    dynRowResetButtons.clear()
    dynSection.hidden = specs.length === 0
    if (!specs.length) {
      dynRows.replaceChildren()
      return
    }
    const nodes = specs.map((spec) => makeBindRow({
      id: spec.id,
      label: spec.label,
      defaultCode: spec.defaultCode,
      rebindable: spec.rebindable,
      currentGlyph: formatKeyCode(actions.dynamicCodeOf(spec.id)),
      isDefault: actions.dynamicCodeOf(spec.id) === spec.defaultCode,
      isListening: () => listeningId?.kind === 'dynamic' && listeningId.id === spec.id,
      onToggleListen: () => {
        if (listeningId?.kind === 'dynamic' && listeningId.id === spec.id) {
          cancelListening('Rebind canceled')
          return
        }
        startListening({ kind: 'dynamic', id: spec.id }, spec.label)
      },
      onReset: () => {
        cancelListening()
        actions.resetDynamic(spec.id)
        setBindStatus(`Reset ${spec.label} to ${formatKeyCode(spec.defaultCode)}`)
      },
      capStore: { set: (btn) => dynCapButtons.set(spec.id, btn) },
      rstStore: { set: (btn) => dynRowResetButtons.set(spec.id, btn) },
    }))
    dynRows.replaceChildren(...nodes)
    if (focusedActionId) {
      const target = focusedReset ? dynRowResetButtons.get(focusedActionId) : dynCapButtons.get(focusedActionId)
      target?.focus()
    }
  }

  const syncBindingsUi = () => {
    rebuildDynamicRows()
    const hasAnyOverride =
      Object.keys(actions.overrides()).length > 0 ||
      Object.keys(actions.dynamicOverrides()).length > 0
    resetAllKeysBtn.disabled = !hasAnyOverride
    for (const spec of actions.list()) {
      const capBtn = capButtons.get(spec.id)
      const rstBtn = rowResetButtons.get(spec.id)
      if (capBtn) {
        const isListening = listeningId?.kind === 'static' && listeningId.id === spec.id
        capBtn.classList.toggle('is-on', isListening)
        capBtn.setAttribute('aria-pressed', String(isListening))
        capBtn.textContent = isListening ? 'Press key…' : actions.glyph(spec.id, 'keyboard')
      }
      if (rstBtn) {
        rstBtn.hidden = actions.codeOf(spec.id) === spec.defaultCode
      }
    }
    for (const spec of actions.dynamicList()) {
      const capBtn = dynCapButtons.get(spec.id)
      const rstBtn = dynRowResetButtons.get(spec.id)
      if (capBtn) {
        const isListening = listeningId?.kind === 'dynamic' && listeningId.id === spec.id
        capBtn.classList.toggle('is-on', isListening)
        capBtn.setAttribute('aria-pressed', String(isListening))
        capBtn.textContent = isListening ? 'Press key…' : formatKeyCode(actions.dynamicCodeOf(spec.id))
      }
      if (rstBtn) {
        rstBtn.hidden = actions.dynamicCodeOf(spec.id) === spec.defaultCode
      }
    }
  }

  let leaveRebindModal: (() => void) | null = null

  const startListening = (next: { kind: 'static'; id: ActionId } | { kind: 'dynamic'; id: string }, label: string) => {
    listeningId = next
    leaveRebindModal ??= getActiveAppHsm().pushModal({
      id: 'settings-rebind',
      kind: 'settings-rebind',
      priority: 30,
      pausesSim: false,
      releasesPointerLock: false,
      blocksSettingsEscape: true,
      captureKeys: true,
      onKeyDown: (ev) => handleRebindKeyDown(ev),
    })
    syncBindingsUi()
    setBindStatus(`Press a key for ${label} · Esc to cancel`)
  }

  const cancelListening = (say = '') => {
    leaveRebindModal?.()
    leaveRebindModal = null
    if (listeningId === null) return
    const prevBtn = listeningId.kind === 'static'
      ? capButtons.get(listeningId.id)
      : dynCapButtons.get(listeningId.id)
    listeningId = null
    syncBindingsUi()
    if (say) setBindStatus(say)
    if (prevBtn && !panel.hidden && rail.active === 'controls') prevBtn.focus()
  }

  for (const group of ACTION_GROUPS) {
    const specs = actions.list().filter((s) => s.group === group)
    if (!specs.length) continue
    const wrap = document.createElement('div')
    wrap.className = 'bind-group'
    const hdr = document.createElement('div')
    hdr.className = 'bind-group-title'
    hdr.textContent = GROUP_LABELS[group]
    wrap.append(hdr)
    for (const spec of specs) {
      wrap.append(makeBindRow({
        id: spec.id,
        label: spec.label,
        defaultCode: spec.defaultCode,
        rebindable: spec.rebindable,
        currentGlyph: actions.glyph(spec.id, 'keyboard'),
        isDefault: actions.codeOf(spec.id) === spec.defaultCode,
        isListening: () => listeningId?.kind === 'static' && listeningId.id === spec.id,
        onToggleListen: () => {
          if (listeningId?.kind === 'static' && listeningId.id === spec.id) {
            cancelListening('Rebind canceled')
            return
          }
          startListening({ kind: 'static', id: spec.id }, spec.label)
        },
        onReset: () => {
          cancelListening()
          actions.reset(spec.id)
          setBindStatus(`Reset ${spec.label} to ${formatKeyCode(spec.defaultCode)}`)
        },
        capStore: { set: (btn) => capButtons.set(spec.id, btn) },
        rstStore: { set: (btn) => rowResetButtons.set(spec.id, btn) },
      }))
    }
    bindList.append(wrap)
  }
  bindList.append(dynSection)

  resetAllKeysBtn.addEventListener('click', () => {
    cancelListening()
    actions.reset()
    actions.resetDynamic()
    setBindStatus('All key bindings restored to defaults')
  })
  actions.onChange(syncBindingsUi)
  syncBindingsUi()

  // Capture-phase keydown for live key rebinding routed via AppHsm (#1493): Esc cancels listening WITHOUT closing Settings.
  const handleRebindKeyDown = (ev: KeyEventLike): boolean => {
    const e = ev as unknown as KeyboardEvent
    if (listeningId === null || panel.hidden) return false
    e.preventDefault()
    e.stopPropagation()
    e.stopImmediatePropagation()
    if (e.code === 'Escape' || e.key === 'Escape') {
      cancelListening('Rebind canceled')
      return true
    }
    const target = listeningId
    if (target.kind === 'static') {
      const resRebind = actions.rebind(target.id, e.code)
      if (resRebind.ok) {
        const targetSpec = actions.spec(target.id)
        const capBtn = capButtons.get(target.id)
        listeningId = null
        leaveRebindModal?.()
        leaveRebindModal = null
        syncBindingsUi()
        if (resRebind.swappedWith) {
          const swappedSpec = actions.spec(resRebind.swappedWith)
          setBindStatus(`Bound ${targetSpec.label} to ${formatKeyCode(e.code)} · swapped with ${swappedSpec.label}`)
        } else {
          setBindStatus(`Bound ${targetSpec.label} to ${formatKeyCode(e.code)}`)
        }
        capBtn?.focus()
      } else {
        setBindStatus(resRebind.reason ?? 'That key cannot be bound', true)
      }
      return true
    }
    const dynSpecs = actions.dynamicList()
    const targetSpec = dynSpecs.find((s) => s.id === target.id)
    const resRebind = actions.rebindDynamic(target.id, e.code)
    if (resRebind.ok) {
      const capBtn = dynCapButtons.get(target.id)
      listeningId = null
      leaveRebindModal?.()
      leaveRebindModal = null
      syncBindingsUi()
      if (resRebind.swappedWith) {
        const swappedSpec = dynSpecs.find((s) => s.id === resRebind.swappedWith)
        setBindStatus(`Bound ${targetSpec?.label ?? target.id} to ${formatKeyCode(e.code)} · swapped with ${swappedSpec?.label ?? resRebind.swappedWith}`)
      } else {
        setBindStatus(`Bound ${targetSpec?.label ?? target.id} to ${formatKeyCode(e.code)}`)
      }
      capBtn?.focus()
    } else {
      setBindStatus(resRebind.reason ?? 'That key cannot be bound', true)
    }
    return true
  }
  addEventListener('blur', () => { if (listeningId !== null) cancelListening() })

  // ── Live Hardware UI Finish switcher & Comfort accessibility prefs (COMFORT tab) ──
  const finishChips = [...root.querySelectorAll<HTMLButtonElement>('.fin-chip')]
  const applyFinish = (fin: UiFinish) => {
    currentFinish = fin
    html.dataset.vxFinish = fin
    for (const chip of finishChips) chip.setAttribute('aria-pressed', String(chip.dataset.finish === fin))
    try { save.prefs.setItem(UI_FINISH_PREF, fin) } catch { /* private mode */ }
  }
  for (const chip of finishChips) {
    chip.addEventListener('click', () => {
      const f = chip.dataset.finish
      if (isUiFinish(f)) applyFinish(f)
    })
  }

  const scaleIn = $<HTMLInputElement>('input.ui-scale')
  const scaleOut = $<HTMLOutputElement>('output.ui-scale-out')
  const visionKeys = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-vision]')]
  const accCaptions = $<HTMLInputElement>('input.acc-captions')
  const accMotion = $<HTMLInputElement>('input.acc-motion')
  const accSolid = $<HTMLInputElement>('input.acc-solid')
  const accSfx = $<HTMLInputElement>('input.acc-sfx')
  const accFrame = $<HTMLInputElement>('input.acc-frame')
  syncSliderVisual(scaleIn)

  const syncKitSound = (a: AudioPrefs = audioApi.get()) => {
    if (plainOnly) return
    kitSound(uiAccess.clickSfx && !a.muted)
    soundVolume(a.muted ? 0 : a.master * a.sfx)
  }
  const syncAudioControls = (a: AudioPrefs) => {
    audioMuteIn.checked = a.muted
    const mPct = Math.round(a.master * 100)
    const sPct = Math.round(a.sfx * 100)
    const muPct = Math.round(a.music * 100)
    if (audioMasterIn.value !== String(mPct)) audioMasterIn.value = String(mPct)
    if (audioSfxIn.value !== String(sPct)) audioSfxIn.value = String(sPct)
    if (audioMusicIn.value !== String(muPct)) audioMusicIn.value = String(muPct)
    audioMasterOut.value = a.muted ? 'Muted' : `${mPct}%`
    audioSfxOut.value = `${sPct}%`
    audioMusicOut.value = `${muPct}%`
    syncSliderVisual(audioMasterIn)
    syncSliderVisual(audioSfxIn)
    syncSliderVisual(audioMusicIn)
    syncKitSound(a)
  }
  syncAudioControls(initAudio)
  audioApi.subscribe?.(syncAudioControls)
  audioMuteIn.addEventListener('change', () => syncAudioControls(audioApi.set({ muted: audioMuteIn.checked })))
  audioMasterIn.addEventListener('input', () => syncAudioControls(audioApi.set({ master: Number(audioMasterIn.value) / 100 })))
  audioSfxIn.addEventListener('input', () => syncAudioControls(audioApi.set({ sfx: Number(audioSfxIn.value) / 100 })))
  audioMusicIn.addEventListener('input', () => syncAudioControls(audioApi.set({ music: Number(audioMusicIn.value) / 100 })))

  const updateAccess = (patch: Partial<UiAccessPrefs>) => {
    uiAccess = { ...uiAccess, ...patch }
    applyUiAccess(uiAccess, html)
    saveUiAccess(uiAccess)
    if (patch.clickSfx !== undefined) syncKitSound()
  }
  scaleIn.addEventListener('input', () => {
    const pct = Number(scaleIn.value)
    scaleOut.value = `${pct}%`
    syncSliderVisual(scaleIn)
    updateAccess({ scale: pct / 100 })
  })
  for (const el of visionKeys) {
    el.addEventListener('change', () => {
      if (el.checked) updateAccess({ vision: el.value as ColorVisionMode })
    })
  }
  accCaptions.addEventListener('change', () => updateAccess({ captions: accCaptions.checked }))
  accMotion.addEventListener('change', () => updateAccess({ reducedMotion: accMotion.checked }))
  accSolid.addEventListener('change', () => updateAccess({ reducedTransparency: accSolid.checked }))
  accSfx.addEventListener('change', () => updateAccess({ clickSfx: accSfx.checked }))
  accFrame.addEventListener('change', () => updateAccess({ frame16x9: accFrame.checked }))

  // ── Driving HUD (SCREEN tab): speed units and the speedometer, saved by hud-shell.ts and live through HUD_PREFS_EVENT ──
  bindDrivingHudPrefs({
    units: [...root.querySelectorAll<HTMLInputElement>('input[name=realm-speed-unit]')],
    show: $<HTMLInputElement>('input.hud-show-speedo'),
    events: window,
  })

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

  // ── World, Look, Graphics, Saved, and System control wiring ──
  // Release focus after pointer interaction on non-input controls so world movement keys work right away on landing view.
  addEventListener('pointerup', () => setTimeout(() => {
    if (listeningId !== null) return
    const a = document.activeElement
    if (a instanceof HTMLElement && root.contains(a) && !a.matches('input[type=text], input[type=number], textarea, .bind-cap')) a.blur()
  }))

  let dragging = false
  hourIn.addEventListener('pointerdown', () => { dragging = true })
  addEventListener('pointerup', () => { dragging = false })
  hourIn.addEventListener('input', () => {
    mode?.release()
    sky.glide(Number(hourIn.value))
    syncSliderVisual(hourIn)
  })
  for (const w of weathers) w.addEventListener('change', () => { if (w.checked) { mode?.release(); sky.set(w.value as Weather) } })
  for (const m of modeKeys) m.addEventListener('change', () => { if (m.checked) mode?.choose(m.value as Mode) })
  for (const lk of lookKeys) {
    lk.addEventListener('change', () => {
      if (!lk.checked) return
      const id = lk.value as LookThemeId
      saveLookTheme(id)
      page.onLookTheme?.(id)
    })
  }
  for (const t of tools) t.addEventListener('change', () => { if (t.checked) page.pickTool(Number(t.value)) })

  if (page.saved) {
    const saved = page.saved, said = $<HTMLOutputElement>('.saved-said')
    $<HTMLButtonElement>('.saved .forget').addEventListener('click', () => { saved.forget(); said.value = 'Forgotten. Nothing more is saved until your next visit.' })
    $<HTMLButtonElement>('.saved .replay').addEventListener('click', () => { said.value = 'Starting the intro…'; saved.playIntro() })
  }

  const closeAndRun = (fn?: () => void) => {
    if (coarse.matches || root.classList.contains('folds') || !panel.hidden) folded(true)
    fn?.()
  }
  root.querySelector('button.lobbies')?.addEventListener('click', () => { if (coarse.matches) folded(true); page.servers?.() })
  root.querySelector('button.esc-servers')?.addEventListener('click', () => closeAndRun(page.servers))
  root.querySelector('button.ai')?.addEventListener('click', () => closeAndRun(page.ai))
  root.querySelector('button.radio')?.addEventListener('click', () => closeAndRun(page.radio))
  const reportBtns = [...root.querySelectorAll<HTMLButtonElement>('button.report')]
  let reportBusy = false
  reportBtns.forEach((btn) => btn.addEventListener('click', () => {
    if (reportBusy || !page.report) return
    reportBusy = true
    for (const b of reportBtns) b.disabled = true
    showApplying(true, 'Opening bug reporter…')
    Promise.resolve()
      .then(() => page.report?.())
      .then((ok) => {
        if (ok === false) {
          showApplying(true, 'Could not load the bug reporter — check your connection and try again.')
          applyingFallbackTimer = setTimeout(() => showApplying(false), 5000)
          return
        }
        showApplying(false)
        if (coarse.matches || root.classList.contains('folds') || !panel.hidden) folded(true)
      }, () => {
        showApplying(true, 'Could not load the bug reporter — check your connection and try again.')
        applyingFallbackTimer = setTimeout(() => showApplying(false), 5000)
      })
      .finally(() => {
        reportBusy = false
        for (const b of reportBtns) b.disabled = false
      })
  }))
  root.querySelector('button.controls')?.addEventListener('click', () => closeAndRun(page.driveControls))
  const installBtn = root.querySelector<HTMLButtonElement>('button.install')
  if (installBtn && page.install) {
    const syncInstall = () => {
      const show = !!page.install?.available()
      if (installBtn.hidden !== !show) {
        installBtn.hidden = !show
      }
    }
    syncInstall()
    page.install.subscribe(syncInstall)
    installBtn.addEventListener('click', () => closeAndRun(() => void page.install?.prompt()))
  }

  const applyingBar = $<HTMLElement>('.esc-applying')
  const applyingText = $<HTMLElement>('.esc-applying-text')
  let applyingFallbackTimer: ReturnType<typeof setTimeout> | undefined
  const showApplying = (on: boolean, text = 'Applying settings, please wait…') => {
    if (applyingFallbackTimer !== undefined) { clearTimeout(applyingFallbackTimer); applyingFallbackTimer = undefined }
    applyingText.textContent = text
    applyingBar.hidden = !on
    if (on) panel.setAttribute('aria-busy', 'true')
    else panel.removeAttribute('aria-busy')
  }
  const hasApplyingFeed = typeof page.graphics?.onApplying === 'function'
  if (hasApplyingFeed) {
    if (page.graphics?.applying) showApplying(true)
    page.graphics!.onApplying!((busy) => showApplying(busy))
  }
  const runApplying = (fn: () => void, text?: string) => {
    showApplying(true, text)
    fn()
    if (hasApplyingFeed) {
      if (!page.graphics?.applying) showApplying(false)
    } else {
      // Standalone harnesses without a GPU pipeline warmup clear on the next paint.
      applyingFallbackTimer = setTimeout(() => showApplying(false), 0)
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          if (applyingFallbackTimer !== undefined) clearTimeout(applyingFallbackTimer)
          applyingFallbackTimer = setTimeout(() => showApplying(false), 0)
        })
      }
    }
  }
  for (const g of graphics) g.addEventListener('change', () => { if (g.checked) runApplying(() => page.graphics?.set(g.value)) })
  for (const fx of windowFx) fx.addEventListener('change', () => { if (fx.checked) page.windowEffect?.set(fx.value as WindowEffect) })
  for (const es of engineSounds) es.addEventListener('change', () => { if (es.checked) page.engineSound?.set(es.value as EngineSound) })

  const showBlur = (strength: number) => {
    const at = String(Math.round(strength * 100))
    if (blurIn && !blurIn.matches(':active') && blurIn.value !== at) blurIn.value = at
    if (blurOut) blurOut.value = at === '0' ? 'Off' : `${at}%`
    syncSliderVisual(blurIn)
  }
  blurIn?.addEventListener('input', () => {
    const v = Number(blurIn.value) / 100
    page.graphics?.motionBlur?.set(v)
    showBlur(v)
    syncRes()
  })

  const showSharp = (sharpness: number) => {
    const at = String(Math.round(sharpness * 100))
    if (sharpIn && !sharpIn.matches(':active') && sharpIn.value !== at) sharpIn.value = at
    if (sharpOut) sharpOut.value = `${at}%`
    syncSliderVisual(sharpIn)
  }
  sharpIn?.addEventListener('input', () => {
    const v = Number(sharpIn.value) / 100
    up?.setSharpness(v)
    showSharp(v)
    syncRes()
  })

  // Dynamic resolution On/Off, Screen controls & Custom graphics sync
  let sizing = false, shownRes = '', shownUp = '', shownFps = '', shownCustom: boolean | null = null
  const fpsOut = root.querySelector<HTMLOutputElement>('output.fps-here')
  const syncRes = () => {
    if (!res || !resAuto || !resManual || !resIn || !resOut) return
    const r = res.get(), at = String(Math.round(r.scale * 100)), u = up?.get()
    const custom = r.setup === 'custom'
    const here = r.lockedFps ? `${Math.round(r.lockedFps)} fps on this display` : ''
    if (fpsOut && here !== shownFps) { shownFps = here; fpsOut.value = here }
    const limitKey = limitKeyOf(r.limit)
    const featKey = r.features ? `${Number(r.features.shadows)}${Number(r.features.mirrors)}${Number(r.features.volumetrics)}${Number(r.features.gi)}${Number(r.features.fastShade)}` : ''
    const key = `${at},${r.auto},${r.setup},${r.autoDetected ?? ''},${featKey},${limitKey},${r.limit.fps},${r.limit.from ?? ''},${r.fixed},${u?.preset ?? ''}`
    if (key !== shownRes) {
      const toggled = resManual.hidden !== r.auto
      shownRes = key
      for (const el of setupKeys) el.checked = el.value === r.setup
      if (setupAutoOut) setupAutoOut.value = r.autoDetected && r.setup !== 'custom' ? `Auto (${SETUP_NAMES[r.setup]})` : ''
      if (r.features) {
        for (const el of featureToggles) {
          const k = el.dataset.feature as keyof QualityFeatures | undefined
          if (k) el.checked = r.features[k]
        }
      }
      for (const el of limitKeys) el.checked = el.value === limitKey
      if (limitIn && document.activeElement !== limitIn) limitIn.value = !limitKey && !r.limit.from && r.limit.fps ? String(r.limit.fps) : ''
      resAuto.checked = r.auto
      resManual.hidden = r.auto
      if (!sizing) resIn.value = at
      resOut.value = `${at}%`
      syncSliderVisual(resIn)
      for (const el of upPresets) el.checked = u?.preset === el.value
      for (const el of [resAuto, resIn, ...upPresets]) el.disabled = r.fixed
    }
    // Quality tiers show no more than the preset; Custom opens Graphics features toggles.
    if (custom !== shownCustom) {
      shownCustom = custom
      if (customBox) customBox.hidden = !custom
    }
    if (u) {
      const uKey = `${u.mode},${u.available},${Math.round(u.sharpness * 100)}`
      if (uKey !== shownUp) {
        shownUp = uKey
        for (const el of upscaleModes) {
          el.checked = el.value === u.mode
          el.disabled = !u.available && el.value !== 'off'
        }
        showSharp(u.sharpness)
      }
    }
  }
  resIn?.addEventListener('pointerdown', () => { sizing = true })
  addEventListener('pointerup', () => { sizing = false })
  resAuto?.addEventListener('change', () => { res?.set({ auto: resAuto.checked }); syncRes() })
  resIn?.addEventListener('input', () => { res?.set({ scale: Number(resIn.value) / 100 }); syncRes() })
  for (const el of setupKeys) {
    el.addEventListener('change', () => {
      if (!el.checked) return
      if (rail.active !== 'graphics') selectTab('graphics')
      const next = el.value as GraphicsSetup
      if (next === 'custom') {
        res?.set({ setup: next })
        syncRes()
      } else {
        runApplying(() => {
          res?.set({ setup: next })
          syncRes()
        })
      }
    })
    // Clicking the already-checked tier when Auto is active locks that tier manually (`change` only fires on radio change);
    // so does clicking the tier a chosen one was lowered to this session (#941): it becomes the choice kept.
    el.addEventListener('click', () => {
      const cur = res?.get()
      if (el.checked && (cur?.autoDetected || (cur?.chosen && cur.chosen !== el.value)) && cur.setup === el.value) {
        if (rail.active !== 'graphics') selectTab('graphics')
        res?.set({ setup: el.value as GraphicsSetup })
        syncRes()
      }
    })
  }
  autoDetectBtn?.addEventListener('click', () => {
    if (autoDetectBtn.disabled) return
    runApplying(() => {
      res?.set({ autoDetect: true })
      syncRes()
    })
    const runProbe = page.graphics?.autoDetect?.run
    if (!runProbe) return
    autoDetectBtn.disabled = true
    autoDetectBtn.setAttribute('aria-busy', 'true')
    autoDetectBtn.textContent = 'Testing…'
    void Promise.resolve(runProbe()).finally(() => {
      autoDetectBtn.disabled = false
      autoDetectBtn.removeAttribute('aria-busy')
      autoDetectBtn.textContent = 'Auto-detect'
      syncRes()
    })
  })
  for (const el of featureToggles) {
    el.addEventListener('change', () => {
      const k = el.dataset.feature as keyof QualityFeatures | undefined
      if (k) runApplying(() => { res?.set({ features: { [k]: el.checked } }); syncRes() })
    })
  }
  for (const el of limitKeys) el.addEventListener('change', () => { if (el.checked) { res?.set({ limit: limitOfKey(el.value) }); syncRes() } })
  limitIn?.addEventListener('change', () => {
    const fps = clampLimit(limitIn.value)
    if (fps !== null) res?.set({ limit: { fps } })
    limitIn.value = ''
    shownRes = ''
    syncRes()
  })
  for (const el of upscaleModes) el.addEventListener('change', () => { if (el.checked) runApplying(() => { up?.setMode(el.value as UpscaleMode); syncRes() }) })
  for (const el of upPresets) el.addEventListener('change', () => { if (el.checked) { up?.setPreset(el.value as UpscalePreset); syncRes() } })

  root.querySelector('.say')?.addEventListener('click', () => {
    if (coarse.matches || root.classList.contains('folds') || !panel.hidden) folded(true)
    page.say?.()
  })

  // ── Open / Close with critically damped single entrance, focus trap & focus restore ──
  let previousFocus: HTMLElement | null = null
  let leaveSettings: (() => void) | null = null
  let leaveSettingsModal: (() => void) | null = null
  const unstuck = root.querySelector<HTMLButtonElement>('.esc-unstuck')
  const folded = (on: boolean) => {
    const wasOpen = !panel.hidden
    if (on) {
      cancelListening()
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
          if (listeningId !== null) return true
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
    if (panel.hidden || listeningId !== null) return false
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

  // Tools bar orientation & touch controls
  const lay = () => { $<HTMLElement>('.tools').dataset.vxWay = coarse.matches ? 'down' : ''; if (!coarse.matches) delete $<HTMLElement>('.tools').dataset.vxWay }
  lay()
  coarse.addEventListener('change', () => { lay(); folded(coarse.matches || root.classList.contains('folds')) })

  const holding = (el: HTMLElement, actionId: ActionId) => {
    const pointers = new Set<number>()
    let heldCode: string | null = null
    const on = (e: PointerEvent) => {
      e.preventDefault()
      e.stopPropagation()
      try { el.setPointerCapture(e.pointerId) } catch { /* synthetic pointer */ }
      pointers.add(e.pointerId)
      if (heldCode === null) {
        heldCode = actions.codeOf(actionId)
        page.controls.hold(heldCode, true)
      }
    }
    const off = (e: PointerEvent) => {
      if (!pointers.delete(e.pointerId)) return
      if (pointers.size === 0 && heldCode !== null) {
        const code = heldCode
        heldCode = null
        page.controls.hold(code, false)
      }
    }
    const clear = () => {
      if (pointers.size || heldCode !== null) {
        pointers.clear()
        if (heldCode !== null) {
          const code = heldCode
          heldCode = null
          page.controls.hold(code, false)
        }
      }
    }
    el.addEventListener('pointerdown', on)
    for (const t of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) el.addEventListener(t, off)
    addEventListener('blur', clear)
  }
  const bindTap = (el: HTMLElement, fn: () => void) => {
    let skipClickUntil = 0
    el.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return
      e.preventDefault()
      e.stopPropagation()
      skipClickUntil = performance.now() + 450
      fn()
    })
    el.addEventListener('click', (e) => {
      if (performance.now() < skipClickUntil) {
        skipClickUntil = 0
        e.preventDefault()
        return
      }
      fn()
    })
  }
  holding($('.up'), 'jump')
  holding($('.down'), 'crouch')
  bindUseButton($<HTMLButtonElement>('.use'), page.controls)
  bindUseButton($<HTMLButtonElement>('.shoot'), page.controls)
  bindTap($('.reload'), () => page.controls.tap?.(actions.codeOf('reload')))
  bindTap($('.aim'), () => page.controls.secondary?.())

  // Every frame: advance sky and sync visible controls from authoritative page state.
  let shownHour = NaN, shownTool = -1, shownWeather = '', shownGraphics = '', shownWindowFx = '', shownEngineSound = '', shownBlur: number | null = null, shownMode: Mode | null | undefined, night: boolean | null = null, stickAt = ''
  page.watch((gap) => {
    // Keep the Settings console mutually exclusive with Phone OS without stealing focus from Phone.
    if (!panel.hidden && html.classList.contains('phone-open')) {
      previousFocus = null
      folded(true)
    }
    sky.step(gap / 1000)
    mode?.step(gap / 1000)
    if (mode && mode.showing !== shownMode) { shownMode = mode.showing; for (const m of modeKeys) m.checked = m.value === shownMode }
    const h = sky.hour ?? (mode ? OWN_HOUR : UNSET)
    if (!dragging && h !== shownHour && !(h === 0 && hourIn.value === '24')) {
      hourIn.value = String(h)
      shownHour = h
      syncSliderVisual(hourIn)
    }
    const said = clock(Number(hourIn.value))
    if (hourOut.value !== said || hourOut.dataset.time !== said) {
      hourOut.value = said
      hourOut.dataset.time = said
      hourOut.style.setProperty('--clock-digits', clockFace(said))
    }
    if (sky.weather !== shownWeather) { shownWeather = sky.weather; for (const w of weathers) w.checked = w.value === sky.weather }
    const t = page.tool()
    if (t !== shownTool) { shownTool = t; tools.forEach((el, i) => { el.checked = i === t }) }
    const g = page.graphics?.get() ?? ''
    if (g !== shownGraphics) { shownGraphics = g; for (const el of graphics) el.checked = el.value === g }
    const fx = page.windowEffect?.get() ?? ''
    if (fx !== shownWindowFx) { shownWindowFx = fx; for (const el of windowFx) el.checked = el.value === fx }
    const es = page.engineSound?.get() ?? ''
    if (es !== shownEngineSound) { shownEngineSound = es; for (const el of engineSounds) el.checked = el.value === es }
    const bl = page.graphics?.motionBlur?.get() ?? null
    if (blurIn && bl !== null && bl !== shownBlur) { shownBlur = bl; showBlur(bl) }
    syncRes()
    const dark = mode?.showing === 'sf' ? page.march.day < 0.5 : h < 6.5 || h >= 18.5
    if (dark !== night) { night = dark; html.dataset.theme = dark ? 'dark' : 'light' }
    if (coarse.matches) {
      const th = page.controls.thumb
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
    get shooterPrefs() { return shooterPrefs },
    /** Syncs shooter preferences in the Settings UI when toggled externally. */
    syncShooterPrefs(next: ShooterPrefs) {
      shooterPrefs = { combatHitmarkers: Boolean(next.combatHitmarkers) }
      accHitmarkers.checked = shooterPrefs.combatHitmarkers
    },
    /** Whether the opt-in Experimental weapon wheel slot is enabled. */
    get experimentalTools() { return experimentalTools },
    /** Syncs the Experimental tools preference in the Settings UI when toggled externally. */
    syncExperimentalTools(enabled: boolean) {
      experimentalTools = Boolean(enabled)
      accExperimentalTools.checked = experimentalTools
    },
    /** Whether the opt-in Experimental behind-the-wheel camera is enabled. */
    get experimentalDriverCam() { return experimentalDriverCam },
    /** Syncs the Experimental behind-the-wheel camera preference in the Settings UI when toggled externally. */
    syncExperimentalDriverCam(enabled: boolean) {
      experimentalDriverCam = Boolean(enabled)
      accExperimentalDriverCam.checked = experimentalDriverCam
    },
    /** Current Master / SFX / Music volume & Mute state (#1085). */
    get audioPrefs() { return audioApi.get() },
    /** Light, Dark or San Francisco now (modes.ts), where the realm has them. */
    modes: mode,
    /** Folds the console behind its gear key, on a wide page too, or opens it. */
    fold(on: boolean) { root.classList.add('folds'); folded(on) },
    /** The console as it is unasked: behind its key on a phone, open elsewhere. */
    rest() { root.classList.remove('folds'); folded(coarse.matches) },
  }
}
