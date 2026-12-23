// Realm settings console types, look/postfx helpers, graphics markup, and constants (#1500).
import type { Weather } from "../weather.ts"
import type { Mode, ModesPage } from "../modes.ts"
import type { Input } from "../input.ts"
import type { Marcher } from "../march.ts"
import type { WindowEffect } from "../eggs-pictures.ts"
import type { UpscaleMode, UpscalePreset, UpscalePresetSpec } from "../taa.ts"
import { CAR_REFLECTION_QUALITIES, LIMIT_MAX, LIMIT_MIN, SETUPS, type CarReflectionQuality, type FpsLimit, type GraphicsSetup, type QualityFeatures, type QualityTier } from "../perf-mode.ts"
import { LOOK_THEME_IDS, type LookThemeId } from "../looks.ts"
import { faderFraction, SETTINGS_TABS, SLIDE_TOGGLE, limitFieldCh, type SettingsTabId } from "../settings-console.ts"
import type { ActionGroup } from "../actions.ts"
import type { ColorVisionMode, ShooterPrefs } from "../hud-shell.ts"
import { save } from "../save.ts"
import type { AudioPrefs, AudioPrefsPatch } from "../sound/audio-prefs.ts"
import type { OfflineControl } from '../offline-ui.ts'

export interface RealmLookOptions {
  onLookTheme?(theme: LookThemeId): void
  dof?: boolean
  frameInterp?: boolean
  onDof?(enabled: boolean): void
  onFrameInterp?(enabled: boolean): void
  photo?(): void
  sharePhoto?(): void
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
    { id: 'dof', label: 'Depth of field / bokeh', checked: options.dof ?? false, disabled: false, change: options.onDof, experimental: true },
    { id: 'frameInterp', label: 'Frame interpolation', checked: options.frameInterp ?? false, disabled: false, change: options.onFrameInterp, experimental: false },
  ].filter((effect) => effect.change)
}

export function realmCaptureActions(options: RealmLookOptions) {
  return [
    { label: 'Cinema photo…', run: options.photo },
    { label: 'Share last photo…', run: options.sharePhoto },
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
        effective?: { readonly carReflections?: CarReflectionQuality }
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
  /** Settings → Field of view (#1739): the vertical angle in degrees, kept with the other settings. `set` returns the value kept. Without it the panel has no such row. */
  fov?: { min: number; max: number; get(): number; set(deg: number): number }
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
  /** Opens the server this page is in (lobbies.ts, #2386): its phrase to bring friends by, who is here, and the way out. */
  invite?(): void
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
  /** The Place kept on this device for offline play (#1623, offline.ts). Without it the panel has no such section. */
  offline?: OfflineControl
  /** The saved game (#709, remember.ts): forgets the saved place and car, or plays the intro now. Without it the panel has no such row. */
  saved?: { forget(): void; playIntro(): void }
}

export const UI_FINISHES = ['alloy', 'walnut', 'smoke', 'opal'] as const
export type UiFinish = (typeof UI_FINISHES)[number]

export const FINISH_LABELS: Record<UiFinish, string> = {
  alloy: 'Alloy',
  walnut: 'Walnut',
  smoke: 'Smoke',
  opal: 'Opal',
}
export const UI_FINISH_PREF = 'vw.uiFinish' as const
export const isUiFinish = (v: unknown): v is UiFinish => typeof v === 'string' && (UI_FINISHES as readonly string[]).includes(v)

export const loadSavedFinish = (): UiFinish => {
  try {
    const raw = save.prefs.getItem(UI_FINISH_PREF)
    return isUiFinish(raw) ? raw : 'alloy'
  } catch {
    return 'alloy'
  }
}

export const MODE_NAMES: Record<Mode, string> = { light: 'Light', dark: 'Dark', sf: 'SF now' }
export const MODE_TITLES: Record<Mode, string> = { light: 'The city at a quarter past five, the sun low and the towers warm', dark: 'The city at half past nine at night, every window lit', sf: "San Francisco's own time, sun and moon, and its weather as the National Weather Service last saw it at SFO" }

const GRAPHICS: Record<string, string> = { min: 'Min', med: 'Med', high: 'High', ultra: 'Ultra', low: 'Min', medium: 'Med' }
export const WINDOW_FX_NAMES: Record<WindowEffect, string> = { ambilight: 'Ambient', equalizer: 'EQ', off: 'Off' }
export const WINDOW_FX_TITLES: Record<WindowEffect, string> = {
  ambilight: 'Ambilight: soft skylight spill from video eggs onto the windows below',
  equalizer: 'Equalizer: live audio-reactive bars across the windows below video eggs',
  off: 'Off: dim the windows below video eggs',
}
/** How a combustion car's engine sounds: the shared beds every car plays, or its own simulated engine (#715). */
export type EngineSound = 'shared' | 'sim'
export const ENGINE_SOUND_NAMES: Record<EngineSound, string> = { shared: 'Shared', sim: 'Simulated' }
export const ENGINE_SOUND_TITLES: Record<EngineSound, string> = {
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
export type BooleanQualityFeatureKey = 'shadows' | 'mirrors' | 'volumetrics' | 'gi' | 'fastShade'
const CUSTOM_TOGGLES: readonly { key: BooleanQualityFeatureKey; label: string; title: string }[] = [
  { key: 'shadows', label: 'Shadows', title: 'Sun shadow maps and dynamic entity shadows' },
  { key: 'mirrors', label: 'Reflections', title: 'Water, wet road and glass reflections' },
  { key: 'volumetrics', label: 'Clouds, fog & AO', title: 'Volumetric clouds, fog and ambient occlusion' },
  { key: 'gi', label: 'Global illumination', title: 'Voxel global illumination and local bounce lighting' },
  { key: 'fastShade', label: 'Fast mode (720p)', title: 'Cap resolution to 720p and use lightweight shading for integrated GPUs' },
]
export const CAR_REFL_NAMES: Record<CarReflectionQuality, string> = { off: 'Off', low: 'Low', med: 'Med', high: 'High', ultra: 'Ultra' }
export const CAR_REFL_TITLES: Record<CarReflectionQuality, string> = {
  off: 'Off: no car reflections on wet streets or water',
  low: 'Low: lightweight proxy car and lamp reflections on wet roads',
  med: 'Medium: half-resolution screen-space car reflections on wet roads and puddles',
  high: 'High: filtered screen-space car reflections on wet roads, puddles and water',
  ultra: 'Ultra: full-resolution temporally stabilized car reflections on roads, water and storefront glass',
}
/** Screen's frame-rate limit keys: every refresh of the screen (a browser draws no faster than it shows), or a few common rates. */
export const LIMIT_KEYS = [{ id: 'display', label: 'Match display', title: 'One frame for every refresh of your screen', wide: true }, { id: '30', label: '30', title: 'At most 30 frames a second' }, { id: '60', label: '60', title: 'At most 60 frames a second' }, { id: '120', label: '120', title: 'At most 120 frames a second' }] as const
/** The limit key a limit is, or null when it is a typed number or still the preset's own lock. */
export const limitKeyOf = (l: FpsLimit): string | null => (l.from ? null : l.fps === 0 ? 'display' : [30, 60, 120].includes(l.fps) ? String(l.fps) : null)
/** The limit a key sets. */
export const limitOfKey = (id: string): FpsLimit => (id === 'display' ? { fps: 0 } : { fps: Number(id) })
export const LIMIT_PLACEHOLDER = `${LIMIT_MIN} to ${LIMIT_MAX}`
/** What the preset bank, Custom toggles, and FPS limit read as in the panel: one place for the markup, so checks read what the panel draws. */
export function realmGraphicsMarkup(levels: readonly string[]): { setups: string; levels: string; toggles: string; carRefl: string; limit: string } {
  return {
    setups: `<div class="vx-toggle-group setups" role="radiogroup" aria-label="Graphics preset">
          ${SETUPS.map((m) => `<label${m === 'custom' ? ' class="wide"' : ''} title="${SETUP_TITLES[m]}"><input type="radio" name="realm-setup" value="${m}">${SETUP_NAMES[m]}</label>`).join('')}
        </div>`,
    levels: `<div class="vx-toggle-group graphics" role="radiogroup" aria-label="Graphics quality">
          ${levels.map((g) => `<label title="${SETUP_TITLES[g as GraphicsSetup] ?? GRAPHICS[g] ?? g}"><input type="radio" name="realm-graphics" value="${g}">${GRAPHICS[g] ?? g}</label>`).join('')}
        </div>`,
    toggles: `<div class="gfx-toggles">
          ${CUSTOM_TOGGLES.map((t) => `<label class="vx-toggle" title="${t.title}">
            <span class="r-title">${t.label}<small class="gfx-note" hidden></small></span>
            <input type="checkbox" role="switch" class="gfx-feature" data-feature="${t.key}">
            ${SLIDE_TOGGLE}
          </label>`).join('')}
        </div>`,
    carRefl: `<div class="gfx-car-refl">
          <header class="sub g"><h3>Car reflections</h3></header>
          <div class="vx-toggle-group car-refl" role="radiogroup" aria-label="Car reflections quality">
            ${CAR_REFLECTION_QUALITIES.map((q) => `<label title="${CAR_REFL_TITLES[q]}"><input type="radio" name="realm-car-refl" value="${q}">${CAR_REFL_NAMES[q]}</label>`).join('')}
          </div>
        </div>`,
    limit: `<div class="vx-toggle-group limits" role="radiogroup" aria-label="FPS limit">
          ${LIMIT_KEYS.map((k) => `<label${'wide' in k ? ' class="wide"' : ''} title="${k.title}"><input type="radio" name="realm-limit" value="${k.id}">${k.label}</label>`).join('')}
        </div>
        <label class="limit-typed"><span>Or type a limit</span><input class="limit-fps" type="number" inputmode="numeric" min="${LIMIT_MIN}" max="${LIMIT_MAX}" step="1" placeholder="${LIMIT_PLACEHOLDER}" style="--esc-limit-ch:${limitFieldCh(LIMIT_PLACEHOLDER)}" aria-label="FPS limit, ${LIMIT_MIN} to ${LIMIT_MAX}"></label>
        <p class="limit-hint">Matched to your display: drawing holds to a whole fraction of its refresh, at or under your limit.</p>`,
  }
}
export const UPSCALE_NAMES: Record<UpscaleMode, string> = { tsr: 'TSR', easu: 'Spatial', off: 'Off' }
export const UPSCALE_TITLES: Record<UpscaleMode, string> = {
  tsr: 'Temporal Super-Resolution + FSR EASU & RCAS (best image quality)',
  easu: 'FSR 1 Edge-Adaptive Spatial Upscaling + RCAS (zero temporal history)',
  off: 'Plain bilinear scaling without upscaling',
}
export const MANUAL_PRESETS: readonly UpscalePreset[] = ['native', 'quality', 'balanced', 'performance']

export const NAMES: Record<Weather, string> = { clear: 'Clear', overcast: 'Overcast', fog: 'Fog', rain: 'Rain' }
export const clock = (h: number) => { const m = Math.round(h * 60); return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}` }

export type TabId = SettingsTabId
export const TABS = SETTINGS_TABS

export const GROUP_LABELS: Record<ActionGroup, string> = {
  move: 'Movement',
  tools: 'Tools & Creation',
  world: 'World & Navigation',
  vehicle: 'Vehicle & Radio',
  system: 'System',
}
export const ACTION_GROUPS: readonly ActionGroup[] = ['move', 'tools', 'world', 'vehicle', 'system']

export const VISION_OPTIONS: readonly { id: ColorVisionMode; label: string; shortLabel: string }[] = [
  { id: 'none', label: 'None', shortLabel: 'None' },
  { id: 'protanopia', label: 'Protanopia', shortLabel: 'Protan' },
  { id: 'deuteranopia', label: 'Deuteranopia', shortLabel: 'Deuteran' },
  { id: 'tritanopia', label: 'Tritanopia', shortLabel: 'Tritan' },
]

export const HOLD_RESET_MS = 850

export const syncSliderVisual = (input: HTMLInputElement | null): void => {
  if (!input) return
  const pct = faderFraction(Number(input.value || 0), Number(input.min || 0), Number(input.max || 100))
  input.closest<HTMLElement>('.esc-fader')?.style.setProperty('--fader-pct', pct.toFixed(4))
}

export const isReducedMotion = (): boolean =>
  document.documentElement.dataset.vxMotion === 'reduce' ||
  (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches)

export const FOCUSABLE_SEL = 'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex]:not([tabindex="-1"])'

export type KitApi = {
  adopt(root?: Element): void
  release?(root?: Element): void
  refresh?(el: Element): void
  applySlimFinish?(name: string, rootEl?: HTMLElement | null): string
  sound?(on: boolean): void
  soundVolume?(scale: number): void
  cue?(name: string, opts?: { target: Element }): void
}
