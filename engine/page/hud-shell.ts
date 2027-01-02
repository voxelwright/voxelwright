// Five-region non-overlapping HUD shell, declarative ModeDescriptor registry, popLayout notice exit,
// comfort/accessibility preferences, and shared `?data=worst` stress fixture (#812).
// Uses strictly erasable TypeScript syntax (Node stripTypeScriptTypes).
import { HARDWARE_BUILD_EVENT, HARDWARE_BUILD_KEY, HARDWARE_OPTIONS, HARDWARE_PRESETS, resolveHardwareBuild } from '../kit/src/core/hardware-theme.js'
import { save, type StorageLike } from './save.ts'
import { GOLDEN_RPG } from './weapon-roster.ts'

/** The 5 mutually non-overlapping HUD regions over the live picture. */
export type HudSlot = 'nav' | 'telemetry' | 'event' | 'world' | 'input'

export const HUD_SLOTS: readonly HudSlot[] = ['nav', 'telemetry', 'event', 'world', 'input']

/**
 * Active gameplay modes plus forward-looking typed hooks (`plane`, `shooter`, `melee`, `multiplayer`)
 * so future lanes declare their HUD contract instead of piling ad-hoc flags into `main.ts`.
 */
export type HudModeId =
  | 'foot'
  | 'drive'
  | 'race'
  | 'fly'
  | 'build'
  | 'garage'
  | 'interior'
  | 'plane'
  | 'shooter'
  | 'melee'
  | 'multiplayer'

export interface ModeDescriptor {
  readonly id: HudModeId
  readonly label: string
  /** Declared owner panel keys per region (at most one primary cluster per slot at rest). */
  readonly slots: Readonly<Record<HudSlot, readonly string[]>>
  /** Center-screen aim reticle mode. */
  readonly reticle: 'dot' | 'cross' | 'none'
  /** Whether the collapsed Make trigger is permitted at rest. */
  readonly allowAskRest: boolean
  /** Whether idle controls gently quiet down after pointer lock / inactivity. */
  readonly quietFade: boolean
  /** Maximum unobstructed viewport area allowed to be occupied by chrome at rest (0..1 fraction). */
  readonly maxDesktopCoverage: number
  readonly maxMobileCoverage: number
}

const DEFAULT_MODES: readonly ModeDescriptor[] = [
  {
    id: 'foot',
    label: 'On foot',
    slots: { nav: ['minimap'], telemetry: [], event: ['notices', 'phone-toast'], world: ['cues'], input: ['tool-chip', 'touch-foot'] },
    reticle: 'dot',
    allowAskRest: false,
    quietFade: true,
    maxDesktopCoverage: 0.06,
    maxMobileCoverage: 0.11,
  },
  {
    id: 'drive',
    label: 'Driving',
    slots: { nav: ['minimap'], telemetry: ['drive-hud'], event: ['notices', 'stunts', 'radio-toast'], world: ['cues'], input: ['touch-drive'] },
    reticle: 'none',
    allowAskRest: false,
    quietFade: true,
    maxDesktopCoverage: 0.08,
    maxMobileCoverage: 0.14,
  },
  {
    id: 'race',
    label: 'Racing',
    slots: { nav: ['minimap'], telemetry: ['drive-hud', 'race-lap'], event: ['notices', 'race-split'], world: ['cues'], input: ['touch-drive'] },
    reticle: 'none',
    allowAskRest: false,
    quietFade: false,
    maxDesktopCoverage: 0.10,
    maxMobileCoverage: 0.16,
  },
  {
    id: 'fly',
    label: 'Flying',
    slots: { nav: ['minimap'], telemetry: [], event: ['notices'], world: ['cues'], input: ['tool-chip', 'touch-fly'] },
    reticle: 'dot',
    allowAskRest: false,
    quietFade: true,
    maxDesktopCoverage: 0.06,
    maxMobileCoverage: 0.12,
  },
  {
    id: 'build',
    label: 'Building',
    slots: { nav: ['minimap'], telemetry: ['wand-says'], event: ['notices'], world: ['cues'], input: ['wand-bar', 'tool-chip'] },
    reticle: 'cross',
    allowAskRest: true,
    quietFade: false,
    maxDesktopCoverage: 0.09,
    maxMobileCoverage: 0.15,
  },
  {
    id: 'garage',
    label: 'Garage',
    slots: { nav: [], telemetry: [], event: ['notices'], world: [], input: ['garage-ui'] },
    reticle: 'none',
    allowAskRest: false,
    quietFade: false,
    maxDesktopCoverage: 0.30,
    maxMobileCoverage: 0.42,
  },
  {
    id: 'interior',
    label: 'Interior',
    slots: { nav: [], telemetry: [], event: ['notices'], world: ['cues'], input: ['tool-chip', 'touch-foot'] },
    reticle: 'dot',
    allowAskRest: false,
    quietFade: true,
    maxDesktopCoverage: 0.05,
    maxMobileCoverage: 0.11,
  },
  // Typed extension descriptors for future game modes (zero visual bloat until activated).
  {
    id: 'plane',
    label: 'Aircraft',
    slots: { nav: ['minimap'], telemetry: ['flight-tape'], event: ['notices'], world: ['cues'], input: ['touch-flight'] },
    reticle: 'cross',
    allowAskRest: false,
    quietFade: false,
    maxDesktopCoverage: 0.10,
    maxMobileCoverage: 0.16,
  },
  {
    id: 'shooter',
    label: 'Shooter',
    slots: { nav: ['minimap'], telemetry: ['ammo-vitals'], event: ['notices'], world: ['cues'], input: ['tool-chip', 'touch-combat'] },
    reticle: 'cross',
    allowAskRest: false,
    quietFade: false,
    maxDesktopCoverage: 0.08,
    maxMobileCoverage: 0.14,
  },
  {
    id: 'melee',
    label: 'Melee',
    slots: { nav: ['minimap'], telemetry: ['stamina-vitals'], event: ['notices'], world: ['cues'], input: ['tool-chip', 'touch-combat'] },
    reticle: 'dot',
    allowAskRest: false,
    quietFade: true,
    maxDesktopCoverage: 0.07,
    maxMobileCoverage: 0.13,
  },
  {
    id: 'multiplayer',
    label: 'Shared room',
    slots: { nav: ['minimap'], telemetry: ['room-pill'], event: ['notices', 'said'], world: ['cues'], input: ['tool-chip', 'touch-foot'] },
    reticle: 'dot',
    allowAskRest: false,
    quietFade: true,
    maxDesktopCoverage: 0.07,
    maxMobileCoverage: 0.12,
  },
]

const modeRegistry = new Map<HudModeId, ModeDescriptor>(DEFAULT_MODES.map((m) => [m.id, m]))

export function registerHudMode(descriptor: ModeDescriptor): void {
  modeRegistry.set(descriptor.id, descriptor)
}

export function getHudMode(id: HudModeId): ModeDescriptor {
  return modeRegistry.get(id) ?? modeRegistry.get('foot')!
}

export function listHudModes(): readonly ModeDescriptor[] {
  return [...modeRegistry.values()]
}

export interface HudModeFlags {
  readonly override?: HudModeId | null
  readonly interior?: boolean
  readonly garage?: boolean
  readonly racing?: boolean
  readonly driving?: boolean
  readonly flying?: boolean
  readonly building?: boolean
  readonly shooter?: boolean
  readonly melee?: boolean
  readonly multiplayer?: boolean
}

/** Resolves the single authoritative HUD mode from gameplay state flags. */
export function activeHudMode(flags: HudModeFlags): ModeDescriptor {
  if (flags.override && modeRegistry.has(flags.override)) return modeRegistry.get(flags.override)!
  if (flags.garage) return getHudMode('garage')
  if (flags.interior) return getHudMode('interior')
  if (flags.racing) return getHudMode('race')
  if (flags.driving) return getHudMode('drive')
  if (flags.flying) return getHudMode('fly')
  if (flags.building) return getHudMode('build')
  if (flags.shooter) return getHudMode('shooter')
  if (flags.melee) return getHudMode('melee')
  if (flags.multiplayer) return getHudMode('multiplayer')
  return getHudMode('foot')
}

// ── Priority event queue (pure logic + popLayout DOM exit) ──

export type EventPriority = 'low' | 'normal' | 'high' | 'critical'

const PRIORITY_RANK: Readonly<Record<EventPriority, number>> = { low: 0, normal: 1, high: 2, critical: 3 }

export interface EventItem {
  readonly id: number
  readonly text: string
  readonly priority: EventPriority
  readonly createdAt: number
  readonly durationMs: number
}

export interface EventQueue {
  push(text: string, opts?: { priority?: EventPriority; durationMs?: number; now?: number }): EventItem
  dismiss(id: number): boolean
  items(): readonly EventItem[]
  clear(): void
}

/** Bounded priority toast/notice queue (`limit = 2` so two related messages stay legible without stacking over play). */
export function createEventQueue(limit = 2): EventQueue {
  let seq = 0
  const list: EventItem[] = []
  return {
    push(text, opts = {}) {
      const item: EventItem = {
        id: ++seq,
        text,
        priority: opts.priority ?? 'normal',
        createdAt: opts.now ?? Date.now(),
        durationMs: opts.durationMs ?? 4000,
      }
      if (list.length >= limit) {
        // Evict the lowest-priority oldest entry so a critical warning never drops behind an ambient hint.
        let dropIdx = 0
        for (let i = 1; i < list.length; i++) {
          if (PRIORITY_RANK[list[i].priority] < PRIORITY_RANK[list[dropIdx].priority]) dropIdx = i
        }
        if (PRIORITY_RANK[item.priority] >= PRIORITY_RANK[list[dropIdx].priority]) list.splice(dropIdx, 1)
        else return item
      }
      list.push(item)
      list.sort((a, b) => PRIORITY_RANK[b.priority] - PRIORITY_RANK[a.priority] || a.createdAt - b.createdAt)
      return item
    },
    dismiss(id) {
      const idx = list.findIndex((i) => i.id === id)
      if (idx < 0) return false
      list.splice(idx, 1)
      return true
    },
    items: () => list.slice(),
    clear() { list.length = 0 },
  }
}

/**
 * `popLayout` exit helper for stacked notices/toasts: pulls the leaving element out of flex flow immediately
 * (`position: absolute` pinned at its last box, `data-exiting="1"`, `aria-hidden="true"`) so sibling elements
 * glide simultaneously instead of waiting for a dissolve gap. Removes immediately when `instant` or reduced motion.
 */
/** The HUD's top-level roots, which take the HUD scale as CSS `zoom` on a desk (#1184, play-hud.ts). */
export const HUD_ROOTS = '#minimap, #realm, #over, #where, #lobby-tag'
/** Event on `window` when the HUD scale changes; the kit lays its canvases out again on it. */
export const HUD_SCALE_EVENT = 'vx-zoom'

/**
 * The desktop HUD's scale (#1184): laid out for a window 730 px tall, it grows with the height up to 3x, never so far
 * that less than 1300 px of layout is left across, times the player's UI scale. 1 by touch, where phones keep their own
 * layouts. Worked out here as a number, not in CSS: dividing a length by a length in `calc()` needs Chrome 140,
 * Firefox 158 or Safari 26, and the page writes positions with the same number the stylesheet zooms by.
 */
export function hudScaleFor(width: number, height: number, uiScale: number, fine: boolean): number {
  if (!fine || !(width > 0) || !(height > 0)) return 1
  const ui = Number.isFinite(uiScale) && uiScale > 0 ? uiScale : 1
  return Math.round(Math.min(3, Math.max(1, Math.min(height / 730, width / 1300))) * ui * 1e4) / 1e4
}

/**
 * How far in from each side the corner pieces stand with the 16:9 frame on, in screen px: half of what a window has
 * past 16:9, so on an ultrawide screen the minimap and the keys sit where a 16:9 screen would have them. 0 with the
 * frame off, by touch, and on a window no wider than 16:9.
 */
export function hudInsetFor(width: number, height: number, framed: boolean, fine: boolean): number {
  if (!framed || !fine || !(width > 0) || !(height > 0)) return 0
  return Math.max(0, Math.round((width - height * 16 / 9) / 2))
}

let hudScaleNow = 1, hudUiScale = 1, hudFramed = false

/** Works the HUD scale out for the window as it is and writes it to `--hud-scale`; says so on `window` when it changed.
 *  Writes `--hud-inset` too (the 16:9 frame), in the zoomed roots' own px, which is where play-hud.ts uses it. */
export function updateHudScale(root: HTMLElement = document.documentElement): number {
  const fine = typeof matchMedia === 'function' && matchMedia('(pointer: fine)').matches
  const next = hudScaleFor(innerWidth, innerHeight, hudUiScale, fine)
  const changed = next !== hudScaleNow || root.style.getPropertyValue('--hud-scale') === ''
  hudScaleNow = next
  const inset = `${Math.round(hudInsetFor(innerWidth, innerHeight, hudFramed, fine) / next * 100) / 100}px`
  if (root.style.getPropertyValue('--hud-inset') !== inset) root.style.setProperty('--hud-inset', inset)
  if (changed) {
    root.style.setProperty('--hud-scale', String(next))
    dispatchEvent(new Event(HUD_SCALE_EVENT))
  }
  return next
}

let hudScaleWatched = false
/** Keeps `--hud-scale` up to date with the window's size and the kind of pointer. Once per page. */
export function watchHudScale(): void {
  if (hudScaleWatched || typeof window === 'undefined') return
  hudScaleWatched = true
  updateHudScale()
  addEventListener('resize', () => updateHudScale(), { passive: true })
  if (typeof matchMedia === 'function') matchMedia('(pointer: fine)').addEventListener?.('change', () => updateHudScale())
}

/**
 * The CSS zoom an element is drawn at (the HUD scale, #1184): `currentCSSZoom` where the browser has it, else the HUD
 * scale for an element inside a HUD root (Safari before 26.4 zooms without saying so), else 1. A screen-space length
 * written into a zoomed element's style is divided by it; a length read from `offsetWidth` and used against screen
 * coordinates is multiplied by it.
 */
export function hudZoom(el: Element): number {
  const z = (el as Element & { currentCSSZoom?: number }).currentCSSZoom
  if (typeof z === 'number' && z > 0 && Number.isFinite(z)) return z
  return hudScaleNow !== 1 && el.closest(HUD_ROOTS) ? hudScaleNow : 1
}

export function popLayoutRemove(el: HTMLElement, durationMs = 150, instant = false): void {
  if (!el.isConnected) return
  const reduced = instant || (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches)
    || document.documentElement.dataset.vxMotion === 'reduce'
  if (reduced || durationMs <= 0 || !el.offsetParent) {
    el.remove()
    return
  }
  const top = el.offsetTop
  const left = el.offsetLeft
  const width = el.offsetWidth
  el.dataset.exiting = '1'
  el.setAttribute('aria-hidden', 'true')
  el.style.position = 'absolute'
  el.style.top = `${top}px`
  el.style.left = `${left}px`
  el.style.width = `${width}px`
  el.style.pointerEvents = 'none'
  el.style.margin = '0'
  setTimeout(() => { if (el.isConnected) el.remove() }, durationMs)
}

// ── Shared bounding-box geometry checks (reused by live QA & `engine/test/ui-gates.mjs`) ──

export interface RectBox {
  readonly id: string
  readonly left: number
  readonly top: number
  readonly right: number
  readonly bottom: number
}

export interface BoxOverlap {
  readonly a: string
  readonly b: string
  readonly area: number
}

/** Returns every pair of boxes overlapping by more than `marginPx` in both axes. */
export function findOverlaps(boxes: readonly RectBox[], marginPx = 0.5): BoxOverlap[] {
  const out: BoxOverlap[] = []
  for (let i = 0; i < boxes.length; i++) {
    const a = boxes[i]
    for (let j = i + 1; j < boxes.length; j++) {
      const b = boxes[j]
      const w = Math.min(a.right, b.right) - Math.max(a.left, b.left)
      const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
      if (w > marginPx && h > marginPx) out.push({ a: a.id, b: b.id, area: Math.round(w * h) })
    }
  }
  return out
}

/** Exact clipped union coverage fraction (`0..1`) via vertical scanline sweep (no double counting). */
export function computeCoverage(boxes: readonly RectBox[], viewportW: number, viewportH: number): number {
  if (viewportW <= 0 || viewportH <= 0 || boxes.length === 0) return 0
  const clipped = boxes
    .map((b) => ({
      left: Math.max(0, Math.min(viewportW, b.left)),
      right: Math.max(0, Math.min(viewportW, b.right)),
      top: Math.max(0, Math.min(viewportH, b.top)),
      bottom: Math.max(0, Math.min(viewportH, b.bottom)),
    }))
    .filter((b) => b.right > b.left && b.bottom > b.top)
  if (!clipped.length) return 0
  const xs = [...new Set(clipped.flatMap((b) => [b.left, b.right]))].sort((a, b) => a - b)
  let covered = 0
  for (let i = 0; i < xs.length - 1; i++) {
    const x0 = xs[i], x1 = xs[i + 1], dx = x1 - x0
    if (dx <= 0) continue
    const segs = clipped.filter((b) => b.left <= x0 && b.right >= x1).map((b) => [b.top, b.bottom] as const).sort((a, b) => a[0] - b[0])
    if (!segs.length) continue
    let curTop = segs[0][0], curBot = segs[0][1]
    for (let k = 1; k < segs.length; k++) {
      if (segs[k][0] <= curBot) curBot = Math.max(curBot, segs[k][1])
      else { covered += dx * (curBot - curTop); curTop = segs[k][0]; curBot = segs[k][1] }
    }
    covered += dx * (curBot - curTop)
  }
  return covered / (viewportW * viewportH)
}

// ── Shared comfort & accessibility preferences (`vw.uiAccess.v1`) ──

export type ColorVisionMode = 'none' | 'protanopia' | 'deuteranopia' | 'tritanopia'
export type SpeedOpticsLevel = 'off' | 'low' | 'high'

/** Maps a 3-way comfort toggle (`off` / `low` / `high`) to a normalized strength in `[0, 1]`, forced to `0` under reduced motion. */
export function speedOpticsScale(level: SpeedOpticsLevel | null | undefined, reducedMotion = false): number {
  if (reducedMotion || level === 'off') return 0
  if (level === 'low') return 0.5
  return 1
}

/** Maps a continuous motion-blur strength `0..1` to the nearest 3-way comfort preset (`off` / `low` / `high`). */
export function motionBlurLevelOf(strength: number): SpeedOpticsLevel {
  if (!(Number.isFinite(strength) && strength > 0.01)) return 'off'
  return strength < 0.72 ? 'low' : 'high'
}

/** Maps a 3-way motion-blur comfort preset (`off` / `low` / `high`) to its `pacing.setMotionBlur` strength. */
export function motionBlurStrengthFor(level: SpeedOpticsLevel): number {
  if (level === 'off') return 0
  if (level === 'low') return 0.45
  return 1
}

export interface UiAccessPrefs {
  readonly scale: number // 0.85 .. 1.35
  readonly vision: ColorVisionMode
  readonly captions: boolean
  readonly reducedMotion: boolean
  readonly reducedTransparency: boolean
  readonly clickSfx: boolean
  /** Keep the desktop HUD within a 16:9 frame on wider screens. */
  readonly frame16x9: boolean
  /** Boost peripheral chromatic fringe comfort level (`off` / `low` / `high`; forced `off` under reduced motion, #1567). */
  readonly speedChromatic: SpeedOpticsLevel
}

export const UI_ACCESS_PREF = 'vw.uiAccess.v1' as const

export const DEFAULT_UI_ACCESS: UiAccessPrefs = {
  scale: 1,
  vision: 'none',
  captions: false,
  reducedMotion: false,
  reducedTransparency: false,
  clickSfx: true,
  frame16x9: false,
  speedChromatic: 'high',
}

const VALID_VISION = new Set<ColorVisionMode>(['none', 'protanopia', 'deuteranopia', 'tritanopia'])
const VALID_SPEED_OPTICS = new Set<SpeedOpticsLevel>(['off', 'low', 'high'])

export function loadUiAccess(storage: StorageLike | null = save.prefs): UiAccessPrefs {
  if (!storage) return DEFAULT_UI_ACCESS
  try {
    const raw = storage.getItem(UI_ACCESS_PREF)
    if (!raw) return DEFAULT_UI_ACCESS
    const p = JSON.parse(raw) as Partial<UiAccessPrefs>
    const scale = typeof p.scale === 'number' && Number.isFinite(p.scale) ? Math.max(0.85, Math.min(1.35, Math.round(p.scale * 20) / 20)) : 1
    const vision = p.vision && VALID_VISION.has(p.vision) ? p.vision : 'none'
    const speedChromatic = p.speedChromatic && VALID_SPEED_OPTICS.has(p.speedChromatic) ? p.speedChromatic : 'high'
    return {
      scale,
      vision,
      captions: Boolean(p.captions),
      reducedMotion: Boolean(p.reducedMotion),
      reducedTransparency: Boolean(p.reducedTransparency),
      clickSfx: p.clickSfx === undefined ? true : Boolean(p.clickSfx),
      frame16x9: Boolean(p.frame16x9),
      speedChromatic,
    }
  } catch { return DEFAULT_UI_ACCESS }
}

export function saveUiAccess(prefs: UiAccessPrefs, storage: StorageLike | null = save.prefs): void {
  if (!storage) return
  try { storage.setItem(UI_ACCESS_PREF, JSON.stringify(prefs)) } catch { /* private mode */ }
}

let reducedMotionQuery: MediaQueryList | null = null

/** True when either the OS `prefers-reduced-motion: reduce` media query or the in-game reduced-motion toggle is active. */
export function isReducedMotion(): boolean {
  if (typeof document !== 'undefined' && document.documentElement.dataset.vxMotion === 'reduce') return true
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    if (!reducedMotionQuery) reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)')
    return reducedMotionQuery.matches
  }
  return false
}

export function applyUiAccess(prefs: UiAccessPrefs, root: HTMLElement = document.documentElement): void {
  root.style.setProperty('--vw-ui-scale', String(prefs.scale))
  hudUiScale = prefs.scale
  hudFramed = prefs.frame16x9
  if (typeof document !== 'undefined' && root === document.documentElement && hudScaleWatched) updateHudScale(root)
  if (prefs.vision === 'none') delete root.dataset.vxVision
  else root.dataset.vxVision = prefs.vision
  if (prefs.captions) root.dataset.vxCaptions = '1'
  else delete root.dataset.vxCaptions
  if (prefs.reducedMotion) root.dataset.vxMotion = 'reduce'
  else delete root.dataset.vxMotion
  if (prefs.reducedTransparency) root.dataset.vxSolid = '1'
  else delete root.dataset.vxSolid
  root.dataset.vxSfx = prefs.clickSfx ? '1' : '0'
  root.dataset.vxChromatic = (prefs.reducedMotion || isReducedMotion()) ? 'off' : prefs.speedChromatic
}

// ── Shared `?data=worst` UI stress fixture helper ──

export function isWorstData(search = typeof location !== 'undefined' ? location.search : ''): boolean {
  try { return new URLSearchParams(search).get('data') === 'worst' } catch { return false }
}

export const WORST_DATA = {
  street: 'Dr. Carlton B. Goodlett Place & Embarcadero Promenade Northbound',
  localeUa: 'Доставка гарячого рамену — Північний Біч, вул. Коламбус 1488',
  station: 'KVRX 107.9 FM — LATE NIGHT TELEMETRY & SYNTHWAVE ARCHIVE',
  track: 'Midnight Embarcadero (Extended Unmastered 12-Inch Dub Version)',
  audioFile: 'car_turbo_wastegate_flutter_tunnel_echo_rev_v12.wav',
  counts: { zero: 0, one: 1, large: 1284 },
} as const

// ── Shooter HUD, dynamic 4-pip reticle, AWP 2-stage scope, & opt-in hitmarkers (#865) ──

export const SHOOTER_PREFS_KEY = 'vw.shooterPrefs.v1' as const

export interface ShooterPrefs {
  /** Opt-in hitmarker ticks on confirmed entity/NPC/vehicle hits (strictly off by default). */
  readonly combatHitmarkers: boolean
}

export const DEFAULT_SHOOTER_PREFS: ShooterPrefs = {
  combatHitmarkers: false,
}

export function loadShooterPrefs(storage: StorageLike | null = save.prefs): ShooterPrefs {
  if (!storage) return DEFAULT_SHOOTER_PREFS
  try {
    const raw = storage.getItem(SHOOTER_PREFS_KEY)
    if (!raw) return DEFAULT_SHOOTER_PREFS
    const p = JSON.parse(raw) as Partial<ShooterPrefs>
    return { combatHitmarkers: p.combatHitmarkers === true }
  } catch {
    return DEFAULT_SHOOTER_PREFS
  }
}

export function saveShooterPrefs(prefs: ShooterPrefs, storage: StorageLike | null = save.prefs): void {
  if (!storage) return
  try {
    storage.setItem(SHOOTER_PREFS_KEY, JSON.stringify({ combatHitmarkers: Boolean(prefs.combatHitmarkers) }))
  } catch { /* private mode */ }
}

export const EXPERIMENTAL_TOOLS_KEY = 'vw.experimentalTools.v1' as const

/** Loads the opt-in Experimental weapon wheel slot preference (off by default). */
export function loadExperimentalTools(storage: StorageLike | null = save.prefs): boolean {
  if (!storage) return false
  try {
    return storage.getItem(EXPERIMENTAL_TOOLS_KEY) === 'true'
  } catch {
    return false
  }
}

/** Saves the opt-in Experimental weapon wheel slot preference for the user. */
export function saveExperimentalTools(enabled: boolean, storage: StorageLike | null = save.prefs): void {
  if (!storage) return
  try {
    storage.setItem(EXPERIMENTAL_TOOLS_KEY, enabled ? 'true' : 'false')
  } catch { /* private mode */ }
}

export const EXPERIMENTAL_DRIVER_CAM_KEY = 'vw.experimentalDriverCam.v1' as const

/** Loads the opt-in Experimental behind-the-wheel camera preference (off by default). */
export function loadExperimentalDriverCam(storage: StorageLike | null = save.prefs): boolean {
  if (!storage) return false
  try {
    return storage.getItem(EXPERIMENTAL_DRIVER_CAM_KEY) === 'true'
  } catch {
    return false
  }
}

/** Saves the opt-in Experimental behind-the-wheel camera preference for the user. */
export function saveExperimentalDriverCam(enabled: boolean, storage: StorageLike | null = save.prefs): void {
  if (!storage) return
  try {
    storage.setItem(EXPERIMENTAL_DRIVER_CAM_KEY, enabled ? 'true' : 'false')
  } catch { /* private mode */ }
}

export const EXPERIMENTAL_SETTINGS_KEY = 'vw.experimentalSettings.v1' as const
/**
 * On `#realm` while the player has Experimental settings on. An entry with `EXPERIMENTAL_ENTRY` as a class is on the
 * panel only then (realm-ui.css), whoever adds it and whenever: entry.ts prepends Back to the view after the panel is up.
 */
export const EXPERIMENTAL_ATTR = 'data-experimental'
export const EXPERIMENTAL_ENTRY = 'esc-experimental-only'

/** Loads whether Settings shows its experimental entries: Servers, Depth of field, Back to the view (off by default, #2436). */
export function loadExperimentalSettings(storage: StorageLike | null = save.prefs): boolean {
  if (!storage) return false
  try {
    return storage.getItem(EXPERIMENTAL_SETTINGS_KEY) === 'true'
  } catch {
    return false
  }
}

/** Saves whether Settings shows its experimental entries. */
export function saveExperimentalSettings(enabled: boolean, storage: StorageLike | null = save.prefs): void {
  if (!storage) return
  try {
    storage.setItem(EXPERIMENTAL_SETTINGS_KEY, enabled ? 'true' : 'false')
  } catch { /* private mode */ }
}

export type ZoomStage = 0 | 1 | 2

/** AWP 2-stage zoom magnification factors: hipfire (1x), stage 1 (2.2x), stage 2 (4.5x). */
export const AWP_ZOOM_FACTORS = [1, 2.2, 4.5] as const

export function scopeZoomFactor(stage: number): number {
  if (stage === 1) return AWP_ZOOM_FACTORS[1]
  if (stage === 2) return AWP_ZOOM_FACTORS[2]
  return AWP_ZOOM_FACTORS[0]
}

/** Exact vertical FOV (degrees) for a perspective magnification factor `zoomFactor`. */
export function scopeZoomFovDeg(baseFovDeg: number, zoomFactor: number): number {
  const base = Number.isFinite(baseFovDeg) && baseFovDeg > 0 ? baseFovDeg : 70
  if (!Number.isFinite(zoomFactor) || zoomFactor <= 1) return base
  return (2 * Math.atan(Math.tan((base * Math.PI) / 360) / zoomFactor) * 180) / Math.PI
}

/**
 * Projects live angular `spreadRad` into CSS pixel crosshair half-gap around center aim.
 * Snaps tight at `minGapPx` when stationary/counter-strafed (`spreadRad <= accurateSpreadRad`).
 */
export function spreadToCrosshairGapPx(
  spreadRad: number,
  fovDeg = 70,
  viewportHeightPx = 720,
  opts?: { minGapPx?: number; maxGapPx?: number; accurateSpreadRad?: number },
): number {
  const minGap = opts?.minGapPx ?? 4
  const maxGap = opts?.maxGapPx ?? 72
  const accThreshold = opts?.accurateSpreadRad ?? 0.0025
  if (!Number.isFinite(spreadRad) || spreadRad <= accThreshold) return minGap
  const fov = Number.isFinite(fovDeg) && fovDeg > 1 && fovDeg < 179 ? fovDeg : 70
  const vh = Number.isFinite(viewportHeightPx) && viewportHeightPx > 0 ? viewportHeightPx : 720
  const tanHalf = Math.tan((fov * Math.PI) / 360)
  const projected = (Math.tan(Math.min(0.45, spreadRad - accThreshold)) / Math.max(1e-4, tanHalf)) * (vh * 0.5)
  return Math.max(minGap, Math.min(maxGap, Math.round((minGap + projected) * 10) / 10))
}

/** Tool names and weapon IDs that activate `'shooter'` HUD mode. */
export const SHOOTER_WEAPON_NAMES: ReadonlySet<string> = new Set([
  'Rifle',
  '6.7 Pistol',
  'Deagle .50',
  'Mac-10',
  'AK47',
  'AWP',
  'Rocket',
  GOLDEN_RPG,
  'Laser',
  'rifle',
  'six-seven',
  'five-seven',
  'deagle',
  'mac10',
  'mac-10',
  'ak47',
  'awp',
  'rocket',
  'laser',
])

export function isShooterWeaponName(name: string | null | undefined): boolean {
  return typeof name === 'string' && SHOOTER_WEAPON_NAMES.has(name)
}

export function weaponHasScope(nameOrId: string | null | undefined): boolean {
  return nameOrId === 'AWP' || nameOrId === 'awp'
}

/**
 * Clean telemetry contract consumed by the shooter HUD (`play-hud.ts`) and camera/viewkick (`main.ts`).
 * Populated by `#863` (`combat-tools.ts`) when present, with live `main.ts` fallback for existing firearms.
 */
export interface ShooterTelemetry {
  readonly weaponName: string
  readonly weaponId?: string
  readonly active: boolean
  readonly spreadRad: number
  readonly moveSpeed: number
  readonly accurateThreshold: number
  readonly accurate: boolean
  readonly recoilPitchDeg: number
  readonly recoilYawDeg: number
  readonly recoilIndex?: number
  readonly mag: number | null
  readonly magSize: number | null
  readonly reserve: number | null
  readonly reloading: boolean
  readonly reloadProgress?: number
  readonly hasScope: boolean
  readonly zoomStage: ZoomStage
  readonly zoomFactor: number
  /** Shoulder aim or a live shot, independent of magnification. */
  readonly raised?: boolean
  /** True when aiming down sights (ADS) on either a non-scoped firearm zoom or a scoped optic. */
  readonly ads?: boolean
  readonly fovDeg?: number
}

// ── UI v1 foundation (#1328): speed units, speedometer, contextual health, top-centre event banner, edge margin ──

/** The units the driving HUD shows speed in. Driven by the active PlaceManifest (`speedUnit`), defaulting to `'mph'`. */
export type SpeedUnit = 'mph' | 'kmh'
export const SPEED_UNIT_KEY = 'vw.speedUnit' as const
export const DEFAULT_SPEED_UNIT: SpeedUnit = 'mph'
let activeDefaultSpeedUnit: SpeedUnit = DEFAULT_SPEED_UNIT
export const SHOW_SPEEDO_KEY = 'vw.showSpeedo' as const
export const DEFAULT_SHOW_SPEEDO = true

/** Sets the Place-derived default speed unit used when no explicit `vw.speedUnit` player preference is saved (#1506). */
export function setDefaultSpeedUnit(unit: SpeedUnit): void {
  const next: SpeedUnit = unit === 'kmh' ? 'kmh' : 'mph'
  if (activeDefaultSpeedUnit === next) return
  activeDefaultSpeedUnit = next
  announceHudPrefs(save.prefs)
}

/** Returns the active Place-derived default speed unit. */
export function getDefaultSpeedUnit(): SpeedUnit {
  return activeDefaultSpeedUnit
}

/**
 * Event on `window` after `saveSpeedUnit` or `saveShowSpeedo` changes a value, so the speedometer and the race HUD
 * update live while Settings is open. Its `detail` is `{ speedUnit, showSpeedo }` as saved.
 */
export const HUD_PREFS_EVENT = 'vw-hud-prefs'

function announceHudPrefs(storage: StorageLike | null): void {
  if (typeof dispatchEvent !== 'function' || typeof CustomEvent !== 'function') return
  dispatchEvent(new CustomEvent(HUD_PREFS_EVENT, { detail: { speedUnit: loadSpeedUnit(storage), showSpeedo: loadShowSpeedo(storage) } }))
}

/** Metres per second to the chosen unit. */
export const MS_TO_MPH = 2.236936292
export const MS_TO_KMH = 3.6

/** The player's speed unit: respects explicit `'kmh'` / `'mph'` saved in storage, else falls back to the active Place default. */
export function loadSpeedUnit(storage: StorageLike | null = save.prefs): SpeedUnit {
  if (!storage) return activeDefaultSpeedUnit
  try {
    const raw = storage.getItem(SPEED_UNIT_KEY)
    if (raw === 'kmh' || raw === 'mph') return raw
    return activeDefaultSpeedUnit
  } catch {
    return activeDefaultSpeedUnit
  }
}

export function saveSpeedUnit(unit: SpeedUnit, storage: StorageLike | null = save.prefs): void {
  if (!storage) return
  const next: SpeedUnit = unit === 'kmh' ? 'kmh' : 'mph'
  const changed = loadSpeedUnit(storage) !== next
  try {
    storage.setItem(SPEED_UNIT_KEY, next)
  } catch { return /* private mode: nothing changed, nothing to announce */ }
  if (changed) announceHudPrefs(storage)
}

/** Whether the driving HUD shows its speedometer: on unless `'false'` was saved. */
export function loadShowSpeedo(storage: StorageLike | null = save.prefs): boolean {
  if (!storage) return DEFAULT_SHOW_SPEEDO
  try {
    return storage.getItem(SHOW_SPEEDO_KEY) !== 'false'
  } catch {
    return DEFAULT_SHOW_SPEEDO
  }
}

export function saveShowSpeedo(show: boolean, storage: StorageLike | null = save.prefs): void {
  if (!storage) return
  const changed = loadShowSpeedo(storage) !== show
  try {
    storage.setItem(SHOW_SPEEDO_KEY, show ? 'true' : 'false')
  } catch { return /* private mode: nothing changed, nothing to announce */ }
  if (changed) announceHudPrefs(storage)
}

/** A speed in metres per second as the dial reads it: a whole, never negative number in `unit`. */
export function speedInUnit(metresPerSecond: number, unit: SpeedUnit): number {
  const ms = Number.isFinite(metresPerSecond) ? Math.abs(metresPerSecond) : 0
  return Math.round(ms * (unit === 'kmh' ? MS_TO_KMH : MS_TO_MPH))
}

export function speedUnitLabel(unit: SpeedUnit): 'MPH' | 'KM/H' {
  return unit === 'kmh' ? 'KM/H' : 'MPH'
}

/**
 * The seven Finish & Fittings enclosures (#1351) the HUD's housings can wear: the tachometer's bezel and crown
 * (index.html), and any HUD piece that keys its material off `html[data-vx-enclosure]`.
 */
export const HUD_ENCLOSURES: readonly string[] = HARDWARE_OPTIONS.enclosure

/** The kit's slim finish (`data-vx-finish`: the inks, glass and rims of the HUD's plates and strips). */
export type SlimFinish = 'alloy' | 'walnut' | 'smoke' | 'opal'
/** The slim finish that suits each enclosure: walnut keeps its wood, light ceramic reads dark ink on opal, resin and carbon smoke. */
const SLIM_FOR_ENCLOSURE: Readonly<Record<string, SlimFinish>> = { 'graphite-walnut': 'alloy', 'walnut-bronze': 'walnut', 'glazed-ceramic': 'opal' }
/** One choice dresses everything (#2436): the slim finish is read off the build, never picked by itself. No build is Alloy. */
export const slimFinishOf = (enclosure: string | null): SlimFinish => enclosure === null ? 'alloy' : SLIM_FOR_ENCLOSURE[enclosure] ?? 'smoke'

/**
 * The enclosure the HUD wears: `?hw=<preset>` (a preview for captures, e.g. `?hw=atomic-purple`, never saved), else
 * the build the player saved in a hardware surface (the kit's `vw.hwBuild`: Settings, the Studio), else none, and the
 * HUD is plain Alloy. Reads the kit's own key in the kit's own form; a blocked or broken
 * store reads as none. The key is per origin: the game and its Studio share one (`voxels.world/studio`, #1354), and a
 * finish picked on the blog comes on the link here (`takeFinish`, #2436).
 */
export function hudEnclosure(search = '', storage?: Pick<Storage, 'getItem'> | null): string | null {
  return hudBuild(search, storage)?.enclosure ?? null
}

type HudBuild = { enclosure: string; keycapMaterial: string }
function hudBuild(search: string, storage?: Pick<Storage, 'getItem'> | null): HudBuild | null {
  const preview = new URLSearchParams(search).get('hw')
  if (preview && Object.hasOwn(HARDWARE_PRESETS, preview)) return (HARDWARE_PRESETS as Record<string, { build: HudBuild }>)[preview].build
  try {
    // (Inside the try: where storage is blocked, merely reading `localStorage` throws a SecurityError.)
    const store = storage === undefined ? (typeof localStorage === 'object' ? localStorage : null) : storage
    const saved = JSON.parse(store?.getItem(HARDWARE_BUILD_KEY) ?? 'null') as { enclosure?: unknown } | null
    return typeof saved?.enclosure === 'string' && HUD_ENCLOSURES.includes(saved.enclosure) ? resolveHardwareBuild(saved) as HudBuild : null
  } catch {
    return null
  }
}

/** The keycap materials light enough to be cut with dark words. Caps and enclosure are chosen apart in the Studio. */
const LIGHT_CAPS: readonly string[] = ['ridgeline-pbt', 'glazed-ceramic']

/**
 * Sets `data-vx-enclosure` on `root` (the page's `<html>`) from {@link hudEnclosure}, or takes it away, with the slim
 * finish that suits it in `data-vx-finish` and whether its keycaps are `light` or `dark` in `data-vx-caps`, and keeps them so: a build saved in this tab (Settings) or in another (the
 * studio's Finish & Fittings) reaches the HUD at once, through `HARDWARE_BUILD_EVENT` and the `storage` event.
 * Returns what it set.
 */
export function applyHudEnclosure(root: HTMLElement, search = typeof location === 'object' ? location.search : '', events: Pick<EventTarget, 'addEventListener'> | null = typeof addEventListener === 'function' ? globalThis : null, storage?: Pick<Storage, 'getItem'> | null): string | null {
  const set = () => {
    const build = hudBuild(search, storage), enclosure = build?.enclosure ?? null
    if (enclosure) root.setAttribute('data-vx-enclosure', enclosure)
    else root.removeAttribute('data-vx-enclosure')
    root.setAttribute('data-vx-finish', slimFinishOf(enclosure))
    root.setAttribute('data-vx-caps', build && LIGHT_CAPS.includes(build.keycapMaterial) ? 'light' : 'dark')
    return enclosure
  }
  events?.addEventListener(HARDWARE_BUILD_EVENT, set)
  events?.addEventListener('storage', (e) => { const key = (e as StorageEvent).key; if (key === null || key === HARDWARE_BUILD_KEY) set() })
  return set()
}

/**
 * How long the health bar stays up after the last hit, ms. The HUD is empty at rest: health shows only while it
 * matters (owner, December 11, 2026, #1378: damaged within the last 10 s, or below half).
 */
export const HEALTH_LINGER_MS = 10_000
/** Below this share of full health the bar stays up with no recent hit. */
export const HEALTH_LOW_FRAC = 0.5

/** True while health is below half, or within `lingerMs` of the last hit. Healing never brings it back up. */
export function healthVisible(healthFrac: number, msSinceHurt: number, lingerMs = HEALTH_LINGER_MS): boolean {
  if (Number.isFinite(healthFrac) && healthFrac < HEALTH_LOW_FRAC) return true
  return Number.isFinite(msSinceHurt) && msSinceHurt >= 0 && msSinceHurt < lingerMs
}

export interface HealthVisibility {
  /** Feed the current health each frame (or on change); returns whether the bar shows. A drop counts as a hit. */
  update(health: number, maxHealth: number, now: number): boolean
  /** A hit that did not lower health (armour, god mode, a full-health graze) still shows the bar. */
  hurt(now: number): void
  /** Forget everything (respawn, new session): the bar hides until the next hit. */
  reset(): void
}

/**
 * Health-bar visibility over time, one rule for every HUD (on foot, driving, desk and touch): shown for
 * {@link HEALTH_LINGER_MS} after the last hit (a drop in health, or `hurt`), and while health is below
 * {@link HEALTH_LOW_FRAC}; hidden otherwise, however long regeneration takes to reach full. Invalid health (NaN, no
 * maximum) reads as full, so bad data never pins the bar on screen.
 */
export function createHealthVisibility(lingerMs = HEALTH_LINGER_MS): HealthVisibility {
  let lastFrac = Number.NaN
  let hurtAt = Number.NEGATIVE_INFINITY
  return {
    update(health, maxHealth, now) {
      const valid = Number.isFinite(health) && Number.isFinite(maxHealth) && maxHealth > 0
      const frac = valid ? Math.max(0, Math.min(1, health / maxHealth)) : 1
      if (valid && Number.isFinite(lastFrac)) {
        // Only a drop in the share of health is a hit (a smaller maximum at full health is not); healing back up
        // (regeneration, a medkit) never restarts the linger. A jump of a quarter or more straight to full is a restore
        // (respawn, recovery, a full repair): the last hit is forgotten and the bar hides. Regeneration's small steps never
        // count.
        if (frac < lastFrac - 1e-9) hurtAt = now
        else if (frac >= 1 && frac - lastFrac >= 0.25) hurtAt = Number.NEGATIVE_INFINITY
      }
      if (valid) lastFrac = frac
      return healthVisible(frac, now - hurtAt, lingerMs)
    },
    hurt(now) { hurtAt = now },
    reset() { lastFrac = Number.NaN; hurtAt = Number.NEGATIVE_INFINITY },
  }
}

/**
 * The top-centre `slot:event` banner (#1328): one slim chamfered hardware strip for mission beats, dispatch alerts
 * and driving stunts, so they never stack or collide. `mission` is the amber-Vermilion headline; `stunt` is the
 * green-teal driving read-out. A fill along its bottom edge shows progress or a timer running down.
 * CSS: `.vx-event-banner` in engine/kit/css/hardware-v2.css.
 */
export type EventBannerTone = 'mission' | 'stunt'
export const EVENT_BANNER_SLOT: HudSlot = 'event'
export const EVENT_BANNER_TONES: readonly EventBannerTone[] = ['mission', 'stunt']

export interface EventBannerSpec {
  readonly tone: EventBannerTone
  readonly headline: string
  readonly detail?: string
  /** 0..1 progress, shown as the bottom fill. Wins over the timer when both are given. */
  readonly progress?: number
  /** A countdown: the fill drains from full at `startedAt` to empty at `startedAt + durationMs`. */
  readonly startedAt?: number
  readonly durationMs?: number
  readonly priority?: EventPriority
}

export interface EventBannerView {
  readonly tone: EventBannerTone
  readonly headline: string
  readonly detail: string
  /** 0..1 width of the bottom fill; null hides the fill. */
  readonly fill: number | null
  /** How a screen reader announces it: critical and high interrupt, the rest wait. */
  readonly live: 'assertive' | 'polite'
}

const clamp01 = (v: number) => Math.max(0, Math.min(1, v))

/** What the banner shows at `now`. Pure: the DOM writer is {@link renderEventBanner}. */
export function eventBannerView(spec: EventBannerSpec, now: number): EventBannerView {
  const tone: EventBannerTone = spec.tone === 'stunt' ? 'stunt' : 'mission'
  let fill: number | null = null
  if (typeof spec.progress === 'number' && Number.isFinite(spec.progress)) fill = clamp01(spec.progress)
  else if (typeof spec.startedAt === 'number' && typeof spec.durationMs === 'number' && spec.durationMs > 0 && Number.isFinite(spec.startedAt)) {
    fill = clamp01(1 - (now - spec.startedAt) / spec.durationMs)
  }
  const p = spec.priority ?? 'normal'
  return { tone, headline: spec.headline, detail: spec.detail ?? '', fill, live: p === 'critical' || p === 'high' ? 'assertive' : 'polite' }
}

/**
 * Writes a banner view onto its element without rebuilding it (zero layout shift): `data-tone`, `--vx-banner-fill`,
 * `data-fill` (absent when there is none), `aria-live`, and the text of `.vx-event-banner-title` / `-detail` children.
 */
export function renderEventBanner(el: HTMLElement, view: EventBannerView): void {
  if (el.dataset.tone !== view.tone) el.dataset.tone = view.tone
  if (el.getAttribute('aria-live') !== view.live) el.setAttribute('aria-live', view.live)
  if (view.fill === null) {
    if ('fill' in el.dataset) delete el.dataset.fill
  } else {
    if (!('fill' in el.dataset)) el.dataset.fill = ''
    const fill = String(Math.round(view.fill * 1000) / 1000)
    if (el.style.getPropertyValue('--vx-banner-fill') !== fill) el.style.setProperty('--vx-banner-fill', fill)
  }
  const title = el.querySelector<HTMLElement>('.vx-event-banner-title')
  if (title && title.textContent !== view.headline) title.textContent = view.headline
  const detail = el.querySelector<HTMLElement>('.vx-event-banner-detail')
  if (detail && detail.textContent !== view.detail) detail.textContent = view.detail
}

/**
 * How far HUD pieces stand from the screen's edges, in the zoomed HUD roots' own px (#1328): about half the old
 * 14–18 px. Times the HUD scale it is ~13 px at 1080p and 9 px at 720p; phones keep the safe-area inset where it is
 * larger. CSS: `--vx-hud-edge` and `--vx-hud-edge-top/right/bottom/left` in engine/kit/css/hardware-v2.css.
 */
export const HUD_EDGE_PX = 9

/** The edge margin in screen px for a window, as `hudScaleFor` would zoom it. */
export function hudEdgeScreenPx(width: number, height: number, uiScale = 1, fine = true): number {
  return HUD_EDGE_PX * hudScaleFor(width, height, uiScale, fine)
}

// ── The minimap's header (#1329): where you are in general, or the next turn while a route is driven ──

/** How near the next turn must be for the header to call it: 500 ft. */
export const TURN_CALL_M = 152.4

export type TurnDir = 'left' | 'right' | 'uturn'
export interface NextTurn { readonly dir: TurnDir; /** Metres along the route from here to the turn. */ readonly inM: number }

/**
 * The first turn on a route polyline ahead of `alongM`: a vertex where the heading over `windowM` before it and after
 * it differs by `minDeg` or more (a gentle bend drawn as many short pieces is not a turn). World x is east and z south,
 * so seen from above a positive cross product of the two headings is a right turn; 150° or more is a U-turn.
 * A route begins where the car meets the road, so its first `windowM` can be a short piece across or along the cross
 * street (#3303): with the car's `heading` (radians, 0 north, clockwise) that stretch counts as the car's own heading, fading
 * into the route's over the next `windowM`. Without one, the route alone decides.
 */
export function nextTurn(points: ArrayLike<number>, cum: ArrayLike<number>, alongM: number, maxAheadM = 600, minDeg = 35, windowM = 10, heading?: number): NextTurn | null {
  const n = Math.min(cum.length, points.length >> 1)
  if (n < 3 || !Number.isFinite(alongM)) return null
  const total = cum[n - 1]
  const at = (s: number): [number, number] => {
    const d = Math.max(0, Math.min(total, s))
    let i = 1
    while (i < n - 1 && cum[i] < d) i++
    const a = cum[i - 1], span = cum[i] - a || 1, t = Math.max(0, Math.min(1, (d - a) / span))
    return [points[(i - 1) * 2] + (points[i * 2] - points[(i - 1) * 2]) * t, points[(i - 1) * 2 + 1] + (points[i * 2 + 1] - points[(i - 1) * 2 + 1]) * t]
  }
  const cosMin = Math.cos((minDeg * Math.PI) / 180), cosU = Math.cos((150 * Math.PI) / 180)
  const steered = heading !== undefined && Number.isFinite(heading)
  const hx = steered ? Math.sin(heading) : 0, hz = steered ? -Math.cos(heading) : 0
  for (let i = 1; i < n - 1; i++) {
    const s = cum[i]
    if (s <= alongM) continue
    if (s - alongM > maxAheadM) break
    const bx = points[i * 2], bz = points[i * 2 + 1], [cx, cz] = at(s + windowM)
    // Before the vertex: the route's last `windowM`, but the part of it inside the route's first `windowM` is the heading.
    const lead = steered ? Math.max(0, Math.min(s, windowM) - Math.max(0, s - windowM)) : 0
    const [ax, az] = at(steered ? Math.max(s - windowM, Math.min(s, windowM)) : s - windowM)
    // (The two against each other, the car facing away from its route, would leave nothing or a stray sideways bit: the longer one counts.)
    const rx = bx - ax, rz = bz - az, against = rx * hx + rz * hz < 0, road = !against || Math.hypot(rx, rz) >= lead, car = !against || !road
    const ux = (road ? rx : 0) + (car ? hx * lead : 0), uz = (road ? rz : 0) + (car ? hz * lead : 0), vx = cx - bx, vz = cz - bz
    const lu = Math.hypot(ux, uz), lv = Math.hypot(vx, vz)
    if (lu < 1e-3 || lv < 1e-3) continue
    const cos = (ux * vx + uz * vz) / (lu * lv)
    if (cos > cosMin) continue
    const cross = ux * vz - uz * vx
    return { dir: cos <= cosU ? 'uturn' : cross > 0 ? 'right' : 'left', inM: s - alongM }
  }
  return null
}

/** A turn's distance as the header says it: feet to the nearest 10 (imperial, the default) or metres to the nearest 5. */
export function turnDistance(metres: number, unit: SpeedUnit): string {
  const m = Math.max(0, Number.isFinite(metres) ? metres : 0)
  return unit === 'kmh' ? `${Math.max(5, Math.round(m / 5) * 5)} m` : `${Math.max(10, Math.round((m * 3.28084) / 10) * 10)} ft`
}

/** The street in general, from the street label's line (`street · 123 Address`): no house number, no address after it. */
export function generalStreet(line: string): string {
  const first = (line ?? '').split('·')[0].trim()
  return first.replace(/^\d+[A-Za-z]?(?:-\d+[A-Za-z]?)?\s+/, '').replace(/\s+/g, ' ').trim()
}

export type GpsHeaderView =
  | { readonly kind: 'turn'; readonly dir: TurnDir; readonly words: string; readonly distance: string }
  | { readonly kind: 'place'; readonly words: string }
  | { readonly kind: 'none' }

/**
 * What the minimap's header says: the next turn while driving a route and the turn is nearer than 500 ft; otherwise
 * the street in general and its neighbourhood (`Valencia St · Mission`), never a house number.
 */
export function gpsHeaderView(s: { readonly street: string; readonly hood: string | null; readonly driving: boolean; readonly turn: NextTurn | null; readonly unit: SpeedUnit }): GpsHeaderView {
  if (s.driving && s.turn && s.turn.inM < TURN_CALL_M) {
    const words = s.turn.dir === 'uturn' ? 'U-Turn' : s.turn.dir === 'left' ? 'Turn Left' : 'Turn Right'
    return { kind: 'turn', dir: s.turn.dir, words, distance: turnDistance(s.turn.inM, s.unit) }
  }
  const street = generalStreet(s.street)
  const hood = (s.hood ?? '').trim()
  const words = [street, hood && hood.toLowerCase() !== street.toLowerCase() ? hood : ''].filter(Boolean).join(' · ')
  return words ? { kind: 'place', words } : { kind: 'none' }
}
