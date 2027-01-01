// BayOS, the in-world phone (#1336): a brushed-titanium handset on a desk, a bottom sheet or a right drawer by touch,
// and a one-row strip while driving on its side. DoorSmash is the flagship app; others register via `registerApp()`.
// By touch while driving with an app open, it docks clear of the driving keys, the car and the road ahead of it
// (`computeMobileDriveDock`, #255).
import { MOMENTUM_DECAY, projectMomentum, rubberBand } from '../kit/src/core/motion.ts'
import { actions } from './actions.ts'
import type { Hud } from './hud.ts'
import type { Input } from './input.ts'
import { playDeliverySfx, type DeliverySfx } from './delivery-sound.ts'
import type { Sound } from './sound/sound.ts'
import { offerPhone } from './hud-enter.ts'
import { hudZoom } from './hud-shell.ts'
import { save } from './save.ts'
import { getActiveAppHsm, type KeyEventLike } from '../runtime/app-hsm.ts'

export interface PhoneNotification {
  id?: string
  appId: string
  title: string
  body: string
  accent?: string
  durationMs?: number
  sound?: DeliverySfx
  onClick?: () => void
}

export interface PhoneAppContext {
  close(): void
  goHome(): void
  openApp(appId: string): void
  notify(n: PhoneNotification): void
  sfx(kind: DeliverySfx): void
  setBadge(count: number | string | null): void
  setStatusChip(text: string | null): void
  readonly driving: boolean
}

export interface PhoneAppInstance {
  onShow?(): void
  onHide?(): void
  onTick?(dt: number): void
  onKey?(code: string): boolean | void
  destroy?(): void
}

export interface PhoneApp {
  id: string
  name: string
  subtitle?: string
  accent: string
  iconSvg: string
  /** Optional sort weight (lower appears earlier on home screen). */
  order?: number
  badge?: () => number | string | null
  mount(container: HTMLElement, ctx: PhoneAppContext): PhoneAppInstance
}

export interface PhoneOptions {
  hud: Hud
  input: Input
  hour: () => number
  engaged: () => boolean
  driving: () => boolean
  /** True when inside a map, settings drawer, radial wheel, or ask composer. */
  blocked: () => boolean
  /** Hook called when phone opens/closes so main.ts can set on-foot reading pose. */
  onOpenChange?: (open: boolean, driving: boolean) => void
  /** Optional sound synthesizer getter. */
  sound?: () => Sound | null
  /** Optional driving telemetry getter for subtle cockpit phone vibration & corner sway. */
  telemetry?: () => { kmh: number; slip: number; drifting: boolean } | null
  /** The car ridden, on the screen (CSS px), which the phone docked by touch keeps clear (#255). */
  car?: () => RectBox | null
  /** The world's sky, for the home screen's weather line (#1336). */
  weather?: () => SkyState | null
}

export interface RectBox {
  left: number
  top: number
  right: number
  bottom: number
}

export interface MobileDriveDock {
  left: number
  top: number
  width: number
  height: number
  orientation: 'portrait' | 'landscape'
  /** Where it stands: under the top keys (upright), or in the minimap's corner or the right one (on its side). */
  side: 'top' | 'corner' | 'right'
}

/** How much road just ahead of the car the docked phone leaves clear above the car's box on the screen, CSS px (#255).
 *  In the behind camera the street to the horizon is a thin band over the car: about this much upright (car at 415,
 *  horizon near 367 of 844) and on its side (car at 211, horizon near 181 of 390). */
export const ROAD_AHEAD = 48

/**
 * Where the phone opened while driving stands by touch (#255): clear of the thumbs' keys, the keys along the top, the car
 * and the road just ahead of it. It was docked low in the middle for the seat view; with the eye behind the car (the seat
 * is not offered by default) that covered the car, upright and on its side.
 *   upright   full width under the top keys, ending ROAD_AHEAD above the car (or above the middle of the picture);
 *   its side  the bigger of the minimap's corner (left: the minimap, the speed and the street's name step aside meanwhile)
 *             and the right, each beside the car and above that side's thumb keys.
 */
export function computeMobileDriveDock(opts: {
  vw: number
  vh: number
  safe: { top: number; bottom: number; left: number; right: number }
  /** The thumbs' driving keys. */
  controls: readonly RectBox[]
  /** What stands along the top while driving and stays (the phone key is put away while it is out): upright the minimap,
   *  the speed, the driving keys and Settings; on its side the driving keys and Settings. */
  top: readonly RectBox[]
  /** The car ridden, on the screen, or null when it is not seen. */
  car?: RectBox | null
}): MobileDriveDock {
  const { vw, vh, safe, controls, top, car } = opts
  const topBottom = top.reduce((m, r) => Math.max(m, r.bottom), safe.top)
  if (vh > vw) {
    let clusterTop = vh - safe.bottom - 186
    for (const r of controls) if ((r.top + r.bottom) * 0.5 >= vh * 0.45 && r.top < clusterTop) clusterTop = r.top
    const from = Math.round(Math.max(safe.top + 14, topBottom + 8))
    const to = Math.min(clusterTop - 10, (car ? car.top : vh * 0.49) - ROAD_AHEAD)
    const height = Math.round(Math.max(120, Math.min(248, to - from)))
    const width = Math.round(Math.max(220, Math.min(342, vw - safe.left - safe.right - 24)))
    const left = Math.round(safe.left + (vw - safe.left - safe.right - width) / 2)
    return { left, top: from, width, height, orientation: 'portrait', side: 'top' }
  }
  // On its side: one candidate each side of the car (its box and the road over it), above that side's thumb keys.
  const carLeft = car ? car.left : vw * 0.38, carRight = car ? car.right : vw * 0.62
  const clusterTop = (side: 'left' | 'right') => controls.filter((r) => ((r.left + r.right) / 2 < vw / 2) === (side === 'left')).reduce((m, r) => Math.min(m, r.top), vh - safe.bottom - 170)
  // The minimap's corner: from the top, up to the first key along the top to its right.
  const cl = safe.left + 14, ct = safe.top + 14
  const cr = Math.min(carLeft - 12, ...top.filter((r) => r.left > cl + 60).map((r) => r.left - 10))
  const corner = { left: cl, top: ct, width: cr - cl, height: clusterTop('left') - 10 - ct }
  // The right: under the keys along the top, beside the car.
  const rl = carRight + 12, rr = vw - safe.right - 14, rt = topBottom + 8
  const right = { left: rl, top: rt, width: rr - rl, height: clusterTop('right') - 10 - rt }
  const area = (b: { width: number; height: number }) => Math.max(0, b.width) * Math.max(0, b.height)
  const pick = area(corner) >= area(right) ? { ...corner, side: 'corner' as const } : { ...right, side: 'right' as const }
  const width = Math.round(Math.min(316, pick.width)), height = Math.round(Math.min(232, pick.height))
  return { left: Math.round(pick.left), top: Math.round(pick.top), width, height, orientation: 'landscape', side: pick.side }
}

// ── BayOS forms (#1336) ──────────────────────────────────────────────────────────────────────────────────────────
// One phone, four shapes, picked from the pointer, the screen's shape and whether the player drives:
//   desk    a mouse: the brushed-titanium handset at the bottom right;
//   sheet   touch, upright, on foot: a full-width bottom sheet 76% of the height (no phone drawn inside the phone);
//           the top 24% stays on the world and the minimap, a tap there or a swipe down stows it;
//   drawer  touch, on its side, on foot: a full-height drawer docked right, 34% of the width, under the right thumb;
//           the left 66% (street, minimap, thumbstick) stays live;
//   strip   touch, on its side, driving, at the home screen: one row at the top centre, under the speed and the car's
//           keys, clear of the pedals and paddles;
//   dock    touch, driving, upright or with an app open: placed clear of the car and the driving keys
//           (`computeMobileDriveDock`, #255).

export type BayForm = 'desk' | 'sheet' | 'drawer' | 'strip' | 'dock'
/** The bottom sheet's share of the visible height. */
export const SHEET_SHARE = 0.76
/** The drawer's share of the width, held between these sizes in CSS px. */
export const DRAWER_SHARE = 0.34
export const DRAWER_MIN_PX = 288
export const DRAWER_MAX_PX = 440
/** The home screen's order: the 6th place is kept for Messages (mission texts, the Valet unlock). */
export const BAYOS_HOME_ORDER = ['doorsmash', 'garage', 'fixer', 'radio', 'map', 'messages'] as const
/** Every route BayOS opens: the home screen and its apps (`garage` is Valet, `police`'s app is `fixer`). */
export const BAYOS_ROUTES = ['home', ...BAYOS_HOME_ORDER] as const

export function bayosForm(o: { coarse: boolean; vw: number; vh: number; driving: boolean; app: boolean }): BayForm {
  if (!o.coarse) return 'desk'
  const upright = o.vh > o.vw
  if (o.driving) return upright || o.app ? 'dock' : 'strip'
  return upright ? 'sheet' : 'drawer'
}

/** The drawer's width for a viewport `vw` CSS px wide (what the CSS clamp gives). */
export function drawerWidth(vw: number): number {
  return Math.round(Math.min(DRAWER_MAX_PX, Math.max(DRAWER_MIN_PX, vw * DRAWER_SHARE)))
}

/** The key named on the Stow button: the phone's key on a keyboard, B on a pad steering the phone as a menu (on foot),
 *  the phone's pad button while driving (the pad is play's then), nothing by touch. A phone key the open phone takes for
 *  itself (an arrow moves its focus, the default ↑ among them) cannot stow it, so Esc is named instead. */
export function stowKey(device: string | undefined, o: { key: string; pad: string; padMenu: boolean }): string {
  if (device === 'touch') return ''
  if (device === 'pad') return o.padMenu ? 'B' : o.pad
  return PHONE_NAV_GLYPHS.has(o.key) ? 'Esc' : o.key
}
const PHONE_NAV_GLYPHS = new Set(['↑', '↓', '←', '→'])

/** Whether a drag of a handle stows the phone: tracked 1:1 while held, projected with its release speed after. */
export function swipeStows(o: { distance: number; speed: number; size: number; moved: boolean }): boolean {
  if (!o.moved || o.distance <= 4) return false
  return projectMomentum(o.distance, o.speed, MOMENTUM_DECAY) > Math.min(120, o.size * 0.35)
}

/** A tap on the open world above the sheet (not a look drag, not a long press) stows it. */
export function isSkyTap(o: { dx: number; dy: number; travel?: number; ms: number; y: number; sheetTop: number }): boolean {
  // `travel` is the farthest the finger got from where it landed: a drag that comes back is still a look drag.
  return o.y < o.sheetTop - 4 && Math.max(Math.hypot(o.dx, o.dy), o.travel ?? 0) <= 10 && o.ms <= 400
}

export type SkyState = 'clear' | 'fog' | 'rain' | 'night'
/** The home screen's weather line from the world's hour and sky: San Francisco runs about 52–64 °F through the day,
 *  peaking mid-afternoon, a few degrees cooler under the marine layer or rain. */
export function sfWeatherLine(hour: number, sky: SkyState | null = null): string {
  const h = ((hour % 24) + 24) % 24
  let f = 58 + 6 * Math.cos(((h - 15) / 24) * Math.PI * 2)
  if (sky === 'fog') f -= 3
  else if (sky === 'rain') f -= 4
  return `San Francisco · ${Math.round(f)}°F`
}

export interface PhoneOS {
  readonly open: boolean
  readonly activeAppId: string | null
  readonly apps: readonly PhoneApp[]
  registerApp(app: PhoneApp): void
  unregisterApp(id: string): void
  /** `byPlayer` false: the story opened it, which teaches nobody its key (#2061). */
  openPhone(appId?: string, byPlayer?: boolean): void
  closePhone(): void
  toggle(appId?: string): void
  openApp(appId: string): void
  goHome(): void
  notify(n: PhoneNotification): void
  dismissNotification(): void
  setStatusChip(text: string | null): void
  frame(dt: number): void
  destroy(): void
}

/** Once the player has opened the phone, its key is not named again. */
const OPENED_PREF = 'vw.openedPhone.v1'
/** How long the line that names it stands each time the player is back on foot with nothing open (s). */
export const PHONE_HINT_S = 20
/** On <html>: in a vehicle, behind the loading cover, or with something else open. */
const HINT_AWAY = ':is(.riding, .first, .map-open, .drawer, .choosing, .phone-open, .mack-scene, [data-vx-modal-open="1"], [data-vx-studio-active="1"], [data-hud="quiet"].away, :has(#ask.open, #radio-picker[open], #realm.open, #realm .egg-line:not([hidden]), dialog[open], #loading:not(.done)))'

const STYLE = /* css */ `
/* The line that names the phone's key (hud-enter.ts) goes the moment something opens, before the phone's next tick. */
html${HINT_AWAY} .vw-enter-hint.to-phone { display: none !important; }
/* ── Smartphone OS Trigger Button (slim HUD-safe corner slot, hidden in first view / menus) ── */
[data-panel="phone-trigger"] {
  position: fixed;
  top: max(18px, calc(env(safe-area-inset-top, 0px) + 14px));
  right: calc(max(18px, env(safe-area-inset-right, 0px) + 14px) + 58px);
  z-index: 8;
  pointer-events: auto;
  display: flex;
  align-items: center;
}
html.first [data-panel="phone-trigger"],
html.map-open [data-panel="phone-trigger"],
html.drawer [data-panel="phone-trigger"],
html.choosing [data-panel="phone-trigger"],
html.phone-open [data-panel="phone-trigger"],
html[data-hud="quiet"].away [data-panel="phone-trigger"],
html:has(#ask.open, #radio-picker[open], #realm.open, #realm .egg-line:not([hidden])) [data-panel="phone-trigger"] {
  display: none !important;
}
/* The shortcut owns these actions on desktop. A Tab focus or an unread message can surface the phone key. */
@media (hover: hover) and (pointer: fine) {
  html:not(.riding) [data-panel="phone-trigger"]:not(.has-unread, :focus-within),
  html:not(.riding) [data-panel="radio-trigger"]:not(.podium-radio, :focus-within) {
    opacity: 0;
    pointer-events: none;
  }
  html:not(.riding) [data-panel="phone-trigger"]:not(.has-unread, :focus-within) button,
  html:not(.riding) [data-panel="radio-trigger"]:not(.podium-radio, :focus-within) button { pointer-events: none; }
}
/* Radio is created lazily. Its HUD key takes these dimensions before the picker module has loaded. */
@media (pointer: coarse) {
  [data-panel="phone-trigger"] .ph-trig,
  html:has([data-panel="phone-trigger"]) [data-panel="radio-trigger"] .rt-trig {
    width: 36px;
    height: 36px;
    min-width: 36px;
    min-height: 36px;
    padding: 0;
    justify-content: center;
  }
  [data-panel="phone-trigger"] .ph-trig::before,
  [data-panel="radio-trigger"] .rt-trig::before {
    content: '';
    position: absolute;
    inset: -4px;
    border: 0;
    z-index: auto;
    pointer-events: auto;
  }
}
[data-panel="radio-trigger"] .rt-trig-dot { background: #5eead4; box-shadow: none; }
html.phone-open [data-panel="radio-trigger"] { display: none !important; }
/* By touch it stands beside Settings (.fold), on foot and riding alike (#255: riding it jumped under the minimap):
   the speed (drive-hud) and the driving utility keys (.drive-util) leave its place to it. */
@media (pointer: coarse) {
  [data-panel="phone-trigger"] {
    top: calc(env(safe-area-inset-top, 0px) + 18px);
    right: calc(max(14px, env(safe-area-inset-right, 0px) + 14px) + 56px);
  }
  html:has([data-panel="phone-trigger"]) [data-panel="radio-trigger"] {
    top: calc(env(safe-area-inset-top, 0px) + 18px);
  }
}
.ph-trig {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 40px;
  padding: 0 12px 0 10px;
  color: #f0f4fa;
  font: 600 12.5px/1 "IBM Plex Sans", -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
  letter-spacing: 0.015em;
  cursor: pointer;
  touch-action: manipulation;
}
/* A kit voxel key in the slim look beside Settings (#255: it was a flat rounded key beside the voxel gear): play-hud.ts
   adopts it. Until the kit has drawn it, a plain plate of the same size. */
.ph-trig:not([data-vx-live]) {
  border-radius: 4px;
  border: 1.5px solid rgba(110, 134, 170, 0.45);
  background: rgba(18, 24, 36, 0.78);
}
.ph-trig .vx-label { display: inline-flex; align-items: center; gap: 6px; }
@media (pointer: coarse) {
  .ph-trig-lbl, .ph-trig-kbd { display: none; }
}
.ph-trig-badge {
  position: absolute;
  top: -5px;
  right: -5px;
  min-width: 17px;
  height: 17px;
  padding: 0 4px;
  border-radius: 999px;
  background: #d47245;
  color: #211711;
  font: 800 10px/17px -apple-system, system-ui, sans-serif;
  text-align: center;
  box-shadow: 0 2px 8px #16110e66;
}
.ph-trig-badge[hidden] { display: none; }
/* A pad has no Up Arrow: its key is not named to it (#382). */
html[data-input="pad"] .ph-trig-kbd { display: none; }
.ph-trig-kbd {
  padding: 2px 4px;
  border-radius: 4px;
  background: rgba(255, 255, 255, 0.12);
  color: rgba(240, 244, 250, 0.76);
  font: 600 10px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
}

/* ── Dynamic Island Notification Toast (top-right under Phone on desktop; safe-area & minimap-clear lane on mobile) ── */
[data-panel="phone-toast"] {
  position: fixed;
  top: max(66px, calc(env(safe-area-inset-top, 0px) + 64px));
  right: max(18px, calc(env(safe-area-inset-right, 0px) + 16px));
  left: auto;
  transform: translateY(-12px) scale(0.95);
  z-index: 32;
  pointer-events: none;
  opacity: 0;
  transition: opacity 0.2s ease, transform 0.24s cubic-bezier(0.22, 1, 0.36, 1);
}
[data-panel="phone-toast"].show {
  opacity: 1;
  pointer-events: auto;
  transform: translateY(0) scale(1);
}
@media (pointer: coarse) and (orientation: portrait) {
  /* At the left edge under the minimap, never over the middle of the picture (#1276). */
  [data-panel="phone-toast"] {
    top: calc(env(safe-area-inset-top, 0px) + 134px);
    left: max(14px, calc(env(safe-area-inset-left, 0px) + 14px));
    right: auto;
    transform: translateY(-12px) scale(0.95);
  }
  html:has(.police-hud:not([hidden]) .ph-wanted:not([hidden])) [data-panel="phone-toast"] {
    top: calc(env(safe-area-inset-top, 0px) + 160px);
  }
  [data-panel="phone-toast"].show {
    transform: translateY(0) scale(1);
  }
  [data-panel="phone-toast"] .ph-island {
    min-width: 0;
    max-width: min(250px, calc(66vw / var(--hud-scale, 1)));
    gap: 8px;
    padding: 6px 10px 6px 9px;
    border-radius: 16px;
  }
}
@media (pointer: coarse) and (orientation: landscape) {
  [data-panel="phone-toast"] {
    top: max(14px, calc(env(safe-area-inset-top, 0px) + 12px));
    left: 50%;
    right: auto;
    transform: translateX(-50%) translateY(-12px) scale(0.95);
  }
  html.driving [data-panel="phone-toast"] {
    top: calc(env(safe-area-inset-top, 0px) + 74px);
  }
  [data-panel="phone-toast"].show {
    transform: translateX(-50%) translateY(0) scale(1);
  }
  [data-panel="phone-toast"] .ph-island {
    min-width: 0;
    max-width: min(360px, calc(calc(100vw / var(--hud-scale, 1)) - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px) - 340px));
  }
}
html.first [data-panel="phone-toast"],
html.map-open [data-panel="phone-toast"],
html.phone-open [data-panel="phone-toast"] { display: none !important; }
.ph-island {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 220px;
  max-width: min(360px, calc(calc(100vw / var(--hud-scale, 1)) - 32px));
  padding: 9px 14px 9px 11px;
  border-radius: 22px;
  border: 1px solid rgba(255, 255, 255, 0.18);
  background: rgba(23, 24, 28, 0.95);
  backdrop-filter: blur(18px);
  -webkit-backdrop-filter: blur(18px);
  color: #f2ece1;
  cursor: pointer;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.52);
  text-align: left;
}
.ph-island-dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  flex: none;
  box-shadow: 0 0 10px currentColor;
}
.ph-island-copy { min-width: 0; flex: 1; }
.ph-island-title {
  font: 700 12px/1.2 -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ph-island-body {
  font: 500 11.5px/1.25 -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
  color: #c8beb2;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  margin-top: 2px;
}
.ph-island-cta {
  font: 700 10px/1 -apple-system, system-ui, sans-serif;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  padding: 5px 8px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.14);
  color: #fff;
  flex: none;
}

/* The scrim is visual only. The controls outside the phone remain usable while driving. */
[data-panel="phone-scrim"] {
  position: fixed;
  inset: 0;
  z-index: 29;
  pointer-events: none;
  background: #0c0908;
  opacity: 0;
  transition: opacity 220ms var(--vx-sheet-ease, cubic-bezier(0.32, 0.72, 0, 1));
}
[data-panel="phone-scrim"].open { opacity: var(--ph-scrim, 0.36); }
html.driving [data-panel="phone-scrim"].open { opacity: min(var(--ph-scrim, 0.36), 0.12); }
/* By touch on foot the world stays the picture: the sheet keeps the top 24% open, the drawer the left 66%. */
html:is([data-phone-form="sheet"], [data-phone-form="drawer"]) [data-panel="phone-scrim"].open { opacity: min(var(--ph-scrim, 0.36), 0.14); }

/* ── BayOS: in-world software in a brushed-titanium handset, one Golden Gate Vermilion accent (#1336) ── */
[data-panel="phone"] {
  --ph-ink: #f4f1ec;
  --ph-muted: #a8a39b;
  --ph-bg: #121316;
  --ph-surface: #1c1d21;
  --ph-raised: #24252a;
  --ph-line: #2e2f34;
  --ph-accent: var(--vx-vermilion, #ff4f24);
  --ph-accent-hi: var(--vx-vermilion-hi, #ff7a55);
  --ph-accent-lo: var(--vx-vermilion-lo, #b8300f);
  --ph-go: #34d17a;
  --ph-gold: #f5c542;
  --ph-cream: #f3ede2;
  --ph-clay: var(--ph-accent);
  --ph-mint: #5eead4;
  --ph-focus: #f4f1ec;
  --ph-ti: repeating-linear-gradient(90deg, rgb(255 255 255 / 0.05) 0 1px, transparent 1px 3px),
    linear-gradient(160deg, #dedad2 0%, #a39e95 16%, #7d7971 48%, #9e998f 80%, #e2ded6 100%);
  --vx-sheet-ease: cubic-bezier(0.32, 0.72, 0, 1);
  position: fixed;
  right: max(22px, calc(env(safe-area-inset-right, 0px) + 18px));
  bottom: max(16px, calc(env(safe-area-inset-bottom, 0px) + 14px), var(--ph-keyboard, 0px));
  z-index: 30;
  perspective: 1100px;
  pointer-events: none;
  opacity: 0;
  translate: 0 var(--ph-stow, 48px);
  transition: opacity 220ms var(--vx-sheet-ease), translate 280ms var(--vx-sheet-ease);
}
[data-panel="phone"].open { opacity: 1; pointer-events: auto; translate: 0 var(--ph-drag, 0px); }
[data-panel="phone"].dragging, [data-panel="phone-scrim"].dragging { transition: none; }
html.first [data-panel="phone"], html.first [data-panel="phone-scrim"],
html.map-open [data-panel="phone"], html.map-open [data-panel="phone-scrim"] { display: none !important; }
/* Driving, the handset stands above the desk tachometer (132 px, 9 px off the edge, index.html): 156 leaves 15 px. */
html.riding.driving [data-panel="phone"].form-desk {
  bottom: max(156px, calc(env(safe-area-inset-bottom, 0px) + 152px), var(--ph-keyboard, 0px));
}
@media (max-height: 690px) {
  html.riding.driving [data-panel="phone"].form-desk {
    bottom: max(14px, calc(env(safe-area-inset-bottom, 0px) + 12px), var(--ph-keyboard, 0px));
  }
}
/* The open handset takes the top right corner, so the wanted stars (there while driving, play-hud.ts) step to its left,
   under where a two-line notice ends. 346 = its 22 px edge + 312 px wide + 12. */
@media (min-width: 521px) {
  html.riding.driving.phone-open[data-phone-form="desk"] .police-hud .ph-wanted {
    top: 120px !important;
    right: max(346px, calc(env(safe-area-inset-right, 0px) + 342px)) !important;
  }
}
/* A window too short to hold it above the dial: it stands beside the dial instead. */
@media (max-height: 690px) and (min-width: 521px) {
  html.riding.driving [data-panel="phone"].form-desk {
    right: max(156px, calc(env(safe-area-inset-right, 0px) + 152px));
  }
  html.riding.driving.phone-open[data-phone-form="desk"] .police-hud .ph-wanted {
    right: max(480px, calc(env(safe-area-inset-right, 0px) + 476px)) !important;
  }
}
@media (max-width: 520px) {
  [data-panel="phone"].form-desk { right: 50%; transform: translateX(50%); }
}

.ph-chassis {
  position: relative;
  box-sizing: border-box;
  width: min(312px, calc(calc(100vw / var(--hud-scale, 1)) - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px) - 24px));
  height: min(590px, calc(var(--ph-seen, calc(100dvh / var(--hud-scale, 1))) - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 30px));
  border: 1px solid #c9c4bb;
  border-radius: 36px;
  padding: 5px;
  background: var(--ph-ti);
  box-shadow: inset 0 0 0 1px rgb(255 255 255 / 0.38), inset 0 0 0 2px rgb(20 18 16 / 0.32), 0 22px 54px rgb(10 7 6 / 0.66), 0 2px 7px rgb(8 6 6 / 0.68);
  display: flex;
  flex-direction: column;
  transform-origin: bottom right;
  transition: transform 220ms var(--vx-sheet-ease);
  color: var(--ph-ink);
  font: 500 13px/1.35 -apple-system, BlinkMacSystemFont, "IBM Plex Sans", system-ui, sans-serif;
  font-variant-numeric: tabular-nums;
  user-select: none;
  -webkit-user-select: none;
  color-scheme: dark;
}
/* The lifted driving handset keeps 20 px at the top (the Settings gear is put away while driving on a desk, play-hud.ts): bottom 156 + 20. */
html.riding.driving [data-panel="phone"].form-desk .ph-chassis {
  height: min(590px, calc(var(--ph-seen, calc(100dvh / var(--hud-scale, 1))) - env(safe-area-inset-top, 0px) - max(0px, max(156px, calc(env(safe-area-inset-bottom, 0px) + 152px)) - var(--ph-keyboard, 0px)) - 20px));
}
@media (max-height: 690px) {
  html.riding.driving [data-panel="phone"].form-desk .ph-chassis {
    height: min(590px, calc(var(--ph-seen, calc(100dvh / var(--hud-scale, 1))) - env(safe-area-inset-top, 0px) - max(0px, max(14px, calc(env(safe-area-inset-bottom, 0px) + 12px)) - var(--ph-keyboard, 0px)) - 20px));
  }
}
/* The Vermilion side key, milled into the titanium rail. */
.ph-chassis::after {
  content: '';
  position: absolute;
  top: 118px;
  right: -3px;
  width: 3px;
  height: 46px;
  border-radius: 0 2px 2px 0;
  background: linear-gradient(180deg, var(--ph-accent-hi), var(--ph-accent) 50%, var(--ph-accent-lo));
  box-shadow: 1px 0 0 rgb(0 0 0 / 0.3);
}
.ph-screen {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: 31px;
  /* Warm golden-hour bokeh over the Bay: the home screen's wallpaper, behind the status line too. */
  background:
    radial-gradient(circle at 18% 30%, rgb(255 196 128 / 0.20) 0 16px, transparent 34px),
    radial-gradient(circle at 80% 20%, rgb(255 150 90 / 0.17) 0 20px, transparent 40px),
    radial-gradient(circle at 64% 44%, rgb(255 222 164 / 0.13) 0 12px, transparent 28px),
    radial-gradient(circle at 28% 58%, rgb(255 120 70 / 0.11) 0 24px, transparent 46px),
    radial-gradient(circle at 86% 62%, rgb(255 184 120 / 0.10) 0 14px, transparent 30px),
    linear-gradient(180deg, #27242c 0%, #5d4234 24%, #84573a 38%, #3b2c29 62%, #141417 100%);
  box-shadow: 0 0 0 1px #0d0d0f;
}
.ph-screen:has(.ph-body.app-view) { background: var(--ph-bg); }
.ph-status, .ph-foot {
  flex: none;
  position: relative;
  z-index: 1;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.ph-status { height: 36px; padding: 0 22px 0 24px; font-size: 12.5px; font-weight: 650; }
.ph-status, .ph-homebar, .ph-lip { touch-action: none; cursor: grab; }
.dragging :is(.ph-status, .ph-homebar, .ph-lip) { cursor: grabbing; }
.ph-notch {
  position: absolute;
  inset: 8px auto auto 50%;
  transform: translateX(-50%);
  width: 78px;
  height: 22px;
  border-radius: 12px;
  background: #050506;
  box-shadow: inset 0 0 0 1px #ffffff0d;
}
.ph-notch::after {
  content: '';
  position: absolute;
  width: 7px;
  height: 7px;
  inset: 7.5px 8px auto auto;
  border-radius: 50%;
  background: radial-gradient(circle at 35% 35%, #4b5a74, #14161c 72%);
}
.ph-status-r { display: flex; align-items: center; gap: 4px; }
/* By touch the sheet and drawer carry a slim titanium lip with a grab handle instead of a second status line. */
.ph-lip { display: none; flex: none; align-items: center; justify-content: center; height: 22px; }
.ph-lip::after { content: ''; width: 40px; height: 5px; border-radius: 3px; background: rgb(244 241 236 / 0.34); }
.ph-body { position: relative; flex: 1; min-height: 0; overflow: hidden; }
.ph-home, .ph-app-stage {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  transition: transform 220ms var(--vx-sheet-ease), opacity 220ms var(--vx-sheet-ease);
}
.ph-home {
  padding: 8px 16px 10px;
  gap: 16px;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.ph-app-stage {
  transform: translateX(100%);
  background: var(--ph-bg);
  overflow: hidden;
}
.ph-body.app-view .ph-home { transform: translateX(-28%); opacity: 0; }
.ph-body.app-view .ph-app-stage { transform: translateX(0); }
.ph-home[inert], .ph-app-stage[inert] { pointer-events: none; }
.ph-app-root { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
.ph-app-root:focus { outline: none; }

.ph-widget {
  flex: none;
  padding: 10px 6px 0;
  text-align: center;
  text-shadow: 0 1px 12px rgb(0 0 0 / 0.35);
}
.ph-os { font-size: 14px; font-weight: 600; color: rgb(244 241 236 / 0.82); letter-spacing: 0.01em; white-space: nowrap; }
.ph-widget-big { margin-top: 2px; font-size: 60px; line-height: 1; font-weight: 600; letter-spacing: -0.035em; white-space: nowrap; }
.ph-widget-sub { margin-top: 6px; color: rgb(244 241 236 / 0.92); font-size: 14px; font-weight: 550; white-space: nowrap; }
.ph-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 18px 8px;
  padding: 2px 4px 4px;
}
.ph-app-btn {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: start;
  gap: 7px;
  min-width: 0;
  padding: 0;
  border: 0;
  border-radius: 12px;
  background: transparent;
  color: var(--ph-ink);
  cursor: pointer;
  touch-action: manipulation;
}
.ph-app-slot { min-height: 56px; }
.ph-app-ic {
  position: relative;
  display: grid;
  place-items: center;
  width: 58px;
  height: 58px;
  border-radius: 15px;
  border: 1px solid rgb(255 255 255 / 0.16);
  background: linear-gradient(160deg, #3a3b41, #1c1d21);
  color: var(--ph-ink);
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 0.22), 0 6px 14px rgb(0 0 0 / 0.32);
  transition: transform 120ms var(--vx-sheet-ease), background-color 120ms ease;
}
.ph-app-ic > svg { width: 30px; height: 30px; }
/* Bespoke icons: Vermilion door, brushed-silver car, crimson star shield, obsidian waveform, Bay-teal pin, green text. */
.ph-app-btn[data-app-id="doorsmash"] .ph-app-ic { background: linear-gradient(160deg, var(--ph-accent-hi), var(--ph-accent) 55%, #d33a12); color: #fff7f2; }
.ph-app-btn[data-app-id="garage"] .ph-app-ic { background: linear-gradient(160deg, #f6f5f2, #c2c4c7 42%, #8e9297); color: #24272b; }
.ph-app-btn[data-app-id="fixer"] .ph-app-ic { background: linear-gradient(160deg, #6e1716, #3a0a0c); color: var(--ph-accent); }
.ph-app-btn[data-app-id="radio"] .ph-app-ic { background: linear-gradient(160deg, #2a2b30, #0b0b0d); color: var(--ph-accent); }
.ph-app-btn[data-app-id="map"] .ph-app-ic { background: linear-gradient(160deg, #46c6b5, #1b857b); color: #f6fffd; }
.ph-app-btn[data-app-id="messages"] .ph-app-ic { background: linear-gradient(160deg, #47de8b, #1e9e57); color: #f4fff8; }
.ph-app-btn:active .ph-app-ic { transform: scale(0.93); }
/* A name never breaks inside a word ("DoorSma / sh", Dec 10): one line, and an ellipsis only if it cannot fit. */
.ph-app-name {
  max-width: 100%;
  font-size: 12px;
  font-weight: 550;
  text-align: center;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  text-shadow: 0 1px 6px rgb(0 0 0 / 0.5);
}
.ph-app-badge {
  position: absolute;
  top: -6px;
  right: -6px;
  min-width: 20px;
  box-sizing: border-box;
  padding: 0 5px;
  border-radius: 999px;
  background: #e0321a;
  color: #fff;
  font: 750 11px/20px -apple-system, system-ui, sans-serif;
  box-shadow: 0 0 0 2px rgb(18 19 22 / 0.7);
}
/* The Live Activity: a glass pill while a DoorSmash shift runs. */
.ph-live {
  flex: none;
  display: flex;
  text-align: left;
  align-items: center;
  gap: 10px;
  min-height: 54px;
  padding: 8px 10px 8px 14px;
  border: 1px solid rgb(255 255 255 / 0.15);
  border-radius: 18px;
  background: rgb(28 26 28 / 0.55);
  backdrop-filter: blur(16px) saturate(1.2);
  -webkit-backdrop-filter: blur(16px) saturate(1.2);
  color: var(--ph-ink);
  cursor: pointer;
  font: inherit;
}
.ph-live[hidden], .ph-app-badge[hidden] { display: none; }
.ph-live-dot { flex: none; width: 11px; height: 11px; border-radius: 50%; background: var(--ph-go); box-shadow: 0 0 10px rgb(52 209 122 / 0.6); }
.ph-live-copy { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.ph-live-title { font-size: 14.5px; font-weight: 700; white-space: nowrap; }
.ph-live-sub { font-size: 12.5px; color: rgb(244 241 236 / 0.74); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ph-live-chev { flex: none; display: grid; place-items: center; width: 26px; height: 26px; border-radius: 50%; background: rgb(255 255 255 / 0.14); }
.ph-app-loading { padding: 12px 14px; color: var(--ph-muted); }

/* The foot: "Apps · Stow [key]", the key read from the live binding, and the home bar under it. */
.ph-foot {
  justify-content: center;
  gap: 4px;
  height: 36px;
  padding: 0 10px;
}
.ph-screen:has(.ph-body.app-view) .ph-foot { border-top: 1px solid var(--ph-line); background: var(--ph-bg); }
.ph-body:not(.app-view) + .ph-foot :is(.ph-btn-home, .ph-foot-dot) { display: none; }
.ph-foot-dot { color: var(--ph-muted); font-weight: 700; }
.ph-foot-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 44px;
  min-height: 30px;
  padding: 0 8px;
  border: 0;
  border-radius: 9px;
  background: transparent;
  color: rgb(244 241 236 / 0.8);
  font: 600 14px/1 -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
  white-space: nowrap;
  cursor: pointer;
}
.ph-foot-btn svg { flex: none; }
.ph-stow-key { color: var(--ph-muted); font-weight: 600; }
.ph-stow-key:empty { display: none; }
.ph-homebar { flex: none; align-self: center; width: 140px; height: 18px; padding: 0; border: 0; border-radius: 9px; background: transparent; display: grid; place-items: center; }
.ph-homebar::after {
  content: '';
  display: block;
  width: 118px;
  height: 5px;
  border-radius: 3px;
  background: rgb(244 241 236 / 0.86);
}
.ph-screen :is(button, select, input, textarea):focus-visible { outline: 2px solid var(--ph-focus); outline-offset: -2px; }
.ph-screen .ph-app-btn:focus-visible { outline: none; }
.ph-app-btn:focus-visible .ph-app-ic { outline: 2px solid var(--ph-focus); outline-offset: 3px; }
.ph-screen :is(input:not([type="radio"], [type="range"], [type="checkbox"], [type="color"]), textarea) {
  font-size: 16px;
  user-select: text;
}
@media (hover: hover) and (pointer: fine) {
  .ph-app-btn:hover .ph-app-ic { transform: translateY(-2px); }
  .ph-foot-btn:hover { background: rgb(255 255 255 / 0.08); color: var(--ph-ink); }
  .ph-live:hover { border-color: rgb(255 255 255 / 0.32); }
}

/* Valet is mounted by garage.ts: BayOS restyles it here (dark recessed selector pill, glossy swatches with a Vermilion
   ring, a warm-cream call key). [data-panel] outranks garage.ts's own inline sheet. */
[data-panel="phone"] .ph-app-root .garage {
  --gold: var(--ph-accent);
  background: var(--ph-bg);
  color: var(--ph-ink);
  overscroll-behavior: contain;
  scrollbar-width: thin;
}
[data-panel="phone"] .ph-app-root .garage header { height: 52px; padding: 0 18px; background: var(--ph-bg); border-color: var(--ph-line); }
[data-panel="phone"] .ph-app-root .garage header i { color: var(--ph-ink); font: 800 24px/1 -apple-system, system-ui, sans-serif; letter-spacing: -0.08em; }
[data-panel="phone"] .ph-app-root .garage h2 { font: 700 19px/1.2 -apple-system, system-ui, sans-serif; letter-spacing: -0.01em; text-transform: none; white-space: nowrap; }
[data-panel="phone"] .ph-app-root .garage-hero { background: radial-gradient(ellipse at 50% 80%, #34363c 0%, #16171a 60%, #0d0d0f 100%); }
[data-panel="phone"] .ph-app-root .garage main { padding: 14px 16px 12px; }
[data-panel="phone"] .ph-app-root .garage-model {
  border: 1px solid #34353b;
  border-radius: 12px;
  background: #0d0e10;
  box-shadow: inset 0 2px 6px rgb(0 0 0 / 0.55);
  padding: 6px 12px 2px;
}
[data-panel="phone"] .ph-app-root .garage-model > span:first-child { font: 600 10px/1.4 -apple-system, system-ui, sans-serif; letter-spacing: 0.1em; color: var(--ph-muted); }
[data-panel="phone"] .ph-app-root .garage-model select { color: var(--ph-ink); background: transparent; font: 650 17px/1.2 -apple-system, system-ui, sans-serif; min-height: 36px; padding: 0 28px 2px 0; }
[data-panel="phone"] .ph-app-root .garage-model select option { background: var(--ph-surface); color: var(--ph-ink); }
[data-panel="phone"] .ph-app-root .garage-model::after { border-color: var(--ph-muted); right: 14px; bottom: 20px; }
[data-panel="phone"] .ph-app-root .garage legend { color: var(--ph-muted); }
[data-panel="phone"] .ph-app-root .garage-swatch i {
  width: 30px;
  height: 30px;
  background: radial-gradient(circle at 34% 28%, rgb(255 255 255 / 0.62) 0 8%, transparent 42%), linear-gradient(160deg, rgb(255 255 255 / 0.22), transparent 50%, rgb(0 0 0 / 0.32)), var(--paint);
  box-shadow: inset 0 0 0 1px rgb(255 255 255 / 0.22), 0 3px 8px rgb(0 0 0 / 0.45);
}
[data-panel="phone"] .ph-app-root .garage-swatch input:checked + i { outline: 2px solid var(--ph-accent); outline-offset: 3px; }
[data-panel="phone"] .ph-app-root .garage-swatch input:focus-visible + i { outline: 2px solid var(--ph-focus); outline-offset: 5px; }
[data-panel="phone"] .ph-app-root .garage-call {
  min-height: 50px;
  justify-content: center;
  gap: 8px;
  background: var(--ph-cream);
  color: #17130f;
  border: 0;
  border-radius: 14px;
  font: 700 16px/1 -apple-system, system-ui, sans-serif;
}
[data-panel="phone"] .ph-app-root .garage output { color: var(--ph-muted); }

.keyboard-up :is(.ph-status, .ph-foot, .ph-homebar, .ph-lip) { display: none; }
@media (max-height: 480px) {
  .ph-widget-big { font-size: 40px; }
  .ph-widget { padding-top: 2px; }
}

/* ── Mobile portrait: the titanium-rimmed bottom sheet. Full width, 76% of what is seen, no second status line. ── */
[data-panel="phone"].form-sheet {
  left: 0;
  right: 0;
  bottom: var(--ph-keyboard, 0px);
  perspective: none;
  translate: 0 var(--ph-stow, 100%);
}
[data-panel="phone"].form-sheet.open { translate: 0 var(--ph-drag, 0px); }
.form-sheet .ph-chassis {
  width: calc(100vw / var(--hud-scale, 1));
  height: calc(var(--ph-seen, calc(100dvh / var(--hud-scale, 1))) * 0.76);
  border-width: 1px 0 0;
  border-radius: 30px 30px 0 0;
  padding: 3px 0 0;
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 0.45), 0 -12px 40px rgb(10 7 6 / 0.5);
}
.form-sheet .ph-screen { border-radius: 27px 27px 0 0; }
.form-sheet :is(.ph-status, .ph-notch), .form-sheet .ph-chassis::after { display: none; }
.form-sheet .ph-lip { display: flex; }
.form-sheet .ph-homebar { height: max(18px, env(safe-area-inset-bottom, 0px)); }

/* ── Mobile landscape: the full-height drawer docked right, about a third of the width, under the right thumb. ── */
[data-panel="phone"].form-drawer {
  top: 0;
  right: 0;
  bottom: 0;
  perspective: none;
  translate: var(--ph-stow, 100%) 0;
}
[data-panel="phone"].form-drawer.open { translate: var(--ph-drag, 0px) 0; }
.form-drawer .ph-chassis {
  width: calc(clamp(288px, calc(34vw / var(--hud-scale, 1)), 440px) + env(safe-area-inset-right, 0px));
  max-width: min(calc(50vw / var(--hud-scale, 1)), calc(100vw / var(--hud-scale, 1) - 160px));
  height: var(--ph-seen, calc(100dvh / var(--hud-scale, 1)));
  border-width: 1px 0 1px 1px;
  border-radius: 28px 0 0 28px;
  padding: 3px 0 3px 3px;
  box-shadow: inset 1px 0 0 rgb(255 255 255 / 0.45), -12px 0 40px rgb(10 7 6 / 0.5);
}
.form-drawer .ph-screen { border-radius: 25px 0 0 25px; padding-right: env(safe-area-inset-right, 0px); }
.form-drawer :is(.ph-notch, .ph-time, .ph-os), .form-drawer .ph-chassis::after { display: none; }
.form-drawer .ph-status { height: max(28px, env(safe-area-inset-top, 0px)); justify-content: flex-end; padding: 0 16px; }
.form-drawer .ph-lip { display: flex; position: absolute; left: 0; top: 50%; z-index: 2; width: 22px; height: 72px; translate: 0 -50%; }
.form-drawer .ph-lip::after { width: 5px; height: 40px; }
.form-drawer .ph-home { padding: 4px 16px 10px; gap: 14px; }
/* One line: "12:00 · San Francisco · 64°F". */
.form-drawer .ph-widget { display: flex; justify-content: center; align-items: baseline; gap: 6px; padding: 0; }
.form-drawer .ph-widget-big { margin: 0; font-size: 19px; font-weight: 650; letter-spacing: 0; }
.form-drawer .ph-widget-sub { margin: 0; font-size: 19px; font-weight: 650; }
.form-drawer .ph-widget-sub::before { content: '· ' / ''; }
.form-drawer .ph-live { min-height: 46px; }
.form-drawer .ph-body:not(.app-view) + .ph-foot { height: auto; padding: 6px 14px 4px; }
.form-drawer .ph-body:not(.app-view) + .ph-foot .ph-btn-close {
  flex: 1;
  justify-content: center;
  min-height: 46px;
  border: 1px solid #3a3b40;
  border-radius: 14px;
  background: rgb(36 37 42 / 0.82);
  color: var(--ph-ink);
  font-size: 16px;
}
.form-drawer .ph-homebar { height: max(14px, env(safe-area-inset-bottom, 0px)); }

/* ── Landscape, driving: one compact row at the top centre; paddles, tachometer and pedals stay clear and live.
   It is the second row: the top one (minimap, speed, the car's keys, Settings) has no room for it, and at 8 px it
   covered the speed's right half (#1336). 80 px is 12 under the speed, which ends at 68. ── */
[data-panel="phone"].form-strip {
  top: calc(env(safe-area-inset-top, 0px) + 80px);
  left: 50%;
  right: auto;
  bottom: auto;
  perspective: none;
  transform: translateX(-50%);
  translate: 0 var(--ph-stow, -24px);
}
/* Open, it sits at its own top: the stowed offset would clip its upper keys. */
[data-panel="phone"].form-strip.open { translate: 0 0; }
html.driving [data-panel="phone"].form-strip { top: calc(env(safe-area-inset-top, 0px) + 100px); }
.form-strip .ph-chassis {
  width: auto;
  /* (Centred, and 12 px clear of the minimap's 124 on either side.) */
  max-width: min(560px, calc(100vw / var(--hud-scale, 1) - 272px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px)));
  height: 60px;
  border-radius: 20px;
  padding: 3px;
  transform: none !important;
}
.form-strip .ph-screen { flex-direction: row; align-items: center; border-radius: 17px; }
.form-strip :is(.ph-status, .ph-lip, .ph-homebar, .ph-os, .ph-widget-sub, .ph-app-name, .ph-app-slot, .ph-btn-home, .ph-foot-dot, .ph-app-stage, .ph-live-sub, .ph-live-chev),
.form-strip .ph-chassis::after { display: none; }
.form-strip .ph-body { flex: 1 1 auto; min-width: 0; height: 100%; }
.form-strip .ph-home { position: static; flex-direction: row; align-items: center; height: 100%; padding: 0 4px 0 14px; gap: 10px; overflow-x: auto; overflow-y: hidden; }
.form-strip .ph-widget { padding: 0; }
.form-strip .ph-widget-big { margin: 0; font-size: 18px; letter-spacing: 0; }
.form-strip .ph-live { min-height: 40px; padding: 4px 10px; border-radius: 13px; gap: 6px; }
.form-strip .ph-live-title { font-size: 12.5px; }
.form-strip .ph-grid { display: flex; gap: 4px; padding: 0; }
.form-strip .ph-app-btn { min-width: 44px; min-height: 44px; justify-content: center; }
.form-strip .ph-app-ic { width: 40px; height: 40px; border-radius: 11px; }
.form-strip .ph-app-ic > svg { width: 22px; height: 22px; }
.form-strip .ph-app-badge { top: -4px; right: -4px; min-width: 17px; font-size: 10px; line-height: 17px; }
.form-strip .ph-foot { height: auto; padding: 0 8px 0 2px; }
.form-strip .ph-btn-close { min-height: 44px; }
/* While the strip is out: the objective, the garage's tip and the street's name step aside, a notice drops under it,
   and the speed keeps to its own height (no camera or note line growing down into the strip). */
html.phone-open[data-phone-form="strip"] :is(#garage-goal, #garage-tip, #where) {
  opacity: 0 !important;
  visibility: hidden !important;
  pointer-events: none !important;
}
html.phone-open[data-phone-form="strip"] #notices { top: calc(env(safe-area-inset-top, 0px) + 168px) !important; bottom: auto !important; }
html.phone-open[data-phone-form="strip"] [data-panel="drive-hud"] :is(.dh-cam, .dh-note) { display: none !important; }

/* While the sheet or drawer is out, the on-foot combat keys (Shoot, Aim, Jump, Reload, Weapon: the right arc) fade
   out and take no touch, so nothing pokes out behind it. Keyed on phone-open: closing restores them however it closes. */
html.phone-open:is([data-phone-form="sheet"], [data-phone-form="drawer"]) #realm .act {
  opacity: 0 !important;
  transition: opacity 160ms ease;
}
html.phone-open:is([data-phone-form="sheet"], [data-phone-form="drawer"]) :is(#realm .act, #realm .act *, #realm .act *::before, #realm .act *::after) {
  pointer-events: none !important;
}

[data-panel="phone"].mobile-drive-dock {
  right: auto;
  bottom: auto !important;
  perspective: none;
  /* The lower edge is already at the road clearance line. Fade in place
     instead of moving up through the driver's view of the road. */
  translate: 0 var(--ph-drag, 0px);
  transition-property: opacity;
}
.mobile-drive-dock .ph-chassis { border-radius: 21px; padding: 3px; box-shadow: inset 0 0 0 1px rgb(255 255 255 / 0.3), 0 10px 28px #0b080899; }
.mobile-drive-dock .ph-chassis::after { display: none; }
.mobile-drive-dock .ph-screen { border-radius: 18px; }
.mobile-drive-dock .ph-status { height: 22px; padding: 0 12px; font-size: 10px; }
.mobile-drive-dock .ph-notch, .mobile-drive-dock .ph-live, .mobile-drive-dock .ph-os { display: none; }
.mobile-drive-dock .ph-home { padding: 4px 8px; gap: 4px; }
.mobile-drive-dock .ph-widget { padding: 0; }
.mobile-drive-dock .ph-widget-big { font-size: 21px; }
.mobile-drive-dock .ph-widget-sub { display: none; }
.mobile-drive-dock .ph-grid { grid-template-columns: repeat(auto-fill, minmax(56px, 1fr)); gap: 6px 4px; }
.mobile-drive-dock .ph-app-ic { width: 36px; height: 36px; border-radius: 10px; }
.mobile-drive-dock .ph-app-ic > svg { width: 20px; height: 20px; }
.mobile-drive-dock .ph-app-name { font-size: 9.5px; }
.mobile-drive-dock .ph-app-slot { display: none; }
.mobile-drive-dock .ph-foot { height: 26px; }
.mobile-drive-dock .ph-foot-btn { min-height: 22px; font-size: 12px; }
.mobile-drive-dock .ph-homebar { height: 10px; }
.mobile-drive-dock .ph-homebar::after { width: 54px; height: 4px; }
html[data-phone-dock="corner"] :is(#minimap, #where, [data-panel="radio-yt"], [data-panel="drive-hud"]) { visibility: hidden !important; }
[data-panel="phone"].driving-hand.form-desk .ph-chassis { transform: rotateY(-7deg) rotateX(4deg) rotateZ(-1.4deg); }

@media (prefers-reduced-transparency: reduce) {
  [data-panel="phone-scrim"], .ph-island, .ph-live { backdrop-filter: none; -webkit-backdrop-filter: none; }
  .ph-island { background: #17181c; }
  .ph-live { background: #2a2628; }
  .ph-chassis .ph-screen { background: #2a2220; }
  .ph-chassis .ph-screen:has(.ph-body.app-view) { background: var(--ph-bg); }
}
html[data-vx-solid="1"] .ph-island { background: #17181c; backdrop-filter: none; }
html[data-vx-solid="1"] .ph-live { background: #2a2628; backdrop-filter: none; -webkit-backdrop-filter: none; }
html[data-vx-solid="1"] .ph-screen { background: #2a2220; }
html[data-vx-solid="1"] .ph-screen:has(.ph-body.app-view) { background: var(--ph-bg); }
@media (prefers-contrast: more) {
  [data-panel="phone"] { --ph-line: #9a9083; --ph-muted: #f2ece1; }
  .ph-chassis { border-color: #f2ece1; }
  .ph-app-ic { border-color: #c7bbae; }
}
@media (prefers-reduced-motion: reduce) {
  :is([data-panel="phone"], [data-panel="phone-toast"], [data-panel="phone-scrim"], .ph-chassis, .ph-home, .ph-app-stage, .ph-app-ic) { transition: none !important; }
  [data-panel="phone"].driving-hand .ph-chassis, .ph-app-btn:active .ph-app-ic { transform: none !important; }
  html.phone-open #realm .act { transition: none !important; }
}
html[data-vx-motion="reduce"] :is([data-panel="phone"], [data-panel="phone-toast"], [data-panel="phone-scrim"], .ph-chassis, .ph-home, .ph-app-stage, .ph-app-ic) { transition: none !important; }
html[data-vx-motion="reduce"] :is([data-panel="phone"].driving-hand .ph-chassis, .ph-app-btn:active .ph-app-ic) { transform: none !important; }
html[data-vx-motion="reduce"].phone-open #realm .act { transition: none !important; }
`

const PHONE_ICON_SVG = `<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="2.2" width="10" height="15.6" rx="2.4"/><path d="M8.5 4.8h3"/><circle cx="10" cy="14.9" r="0.8" fill="currentColor" stroke="none"/></svg>`

const SIGNAL_ICON = '<path d="M3 19v-3m5 3v-6m5 6V9m5 10V5"/>'
const BATTERY_ICON = '<rect x="2" y="7" width="17" height="10" rx="2"/><path d="M22 10v4"/><path d="M5 10h11v4H5z" fill="currentColor" stroke="none"/>'
const APPS_ICON = '<rect x="4" y="4" width="7" height="7" rx="1.6"/><rect x="13" y="4" width="7" height="7" rx="1.6"/><rect x="4" y="13" width="7" height="7" rx="1.6"/><rect x="13" y="13" width="7" height="7" rx="1.6"/>'
const icon = (path: string, size = 22) =>
  `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`
const solid = (path: string) => `<svg viewBox="0 0 24 24" width="30" height="30" fill="currentColor" aria-hidden="true">${path}</svg>`
/** BayOS's own icons, drawn on each app's tile (`.ph-app-btn[data-app-id]`): they replace an app's `iconSvg` by id. */
const BAYOS_GLYPHS: Record<string, string> = {
  // An open door in its frame.
  doorsmash: solid('<path d="M6 3.5h12v17H6z" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M6.6 4.2 14.2 6v14.2l-7.6-1.4z"/><circle cx="12.3" cy="13" r="0.95" fill="#d33a12"/>'),
  // A saloon car, front three-quarter.
  garage: solid('<path d="M5.2 10.4 7 6.6A2.2 2.2 0 0 1 9 5.3h6a2.2 2.2 0 0 1 2 1.3l1.8 3.8A2.6 2.6 0 0 1 21 13v4.2a1 1 0 0 1-1 1h-1.4a1 1 0 0 1-1-1v-1H6.4v1a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V13a2.6 2.6 0 0 1 2.2-2.6Zm2.3-.2h9l-1.4-3a1 1 0 0 0-.9-.6H9.8a1 1 0 0 0-.9.6Z"/><circle cx="6.6" cy="13.4" r="1.3" fill="#f6f5f2"/><circle cx="17.4" cy="13.4" r="1.3" fill="#f6f5f2"/>'),
  // A shield with a star.
  fixer: solid('<path d="M12 2.6 19.5 5.6v5.8c0 4.7-3.2 8.6-7.5 10.2-4.3-1.6-7.5-5.5-7.5-10.2V5.6Z"/><path d="m12 7.6 1.4 2.9 3.2.4-2.3 2.2.6 3.2-2.9-1.6-2.9 1.6.6-3.2-2.3-2.2 3.2-.4Z" fill="#3a0a0c"/>'),
  // A waveform.
  radio: solid('<path d="M3 11h1.6v2H3zm3-3h1.6v8H6zm3-4h1.6v16H9zm3 3h1.6v10H12zm3-2h1.6v14H15zm3 4h1.6v6H18zm3 2h1v2h-1z"/>'),
  // A map pin.
  map: solid('<path d="M12 2.5a6.8 6.8 0 0 0-6.8 6.8c0 5 6.8 12.2 6.8 12.2s6.8-7.2 6.8-12.2A6.8 6.8 0 0 0 12 2.5Zm0 9.4a2.6 2.6 0 1 1 0-5.2 2.6 2.6 0 0 1 0 5.2Z"/>'),
  // A speech bubble.
  messages: solid('<path d="M12 3.5c-5 0-9 3.3-9 7.4 0 2.3 1.3 4.4 3.3 5.8L5.6 20.5l4.3-2.3c.7.1 1.4.2 2.1.2 5 0 9-3.3 9-7.5s-4-7.4-9-7.4Z"/>'),
}
const homeRank = (id: string) => {
  const i = (BAYOS_HOME_ORDER as readonly string[]).indexOf(id)
  return i < 0 ? BAYOS_HOME_ORDER.length : i
}

interface PhoneRadioView {
  show(host: HTMLElement): void
  hide(): void
}
interface PhoneRadioConnection {
  phone: PhoneOS
  takeLaunchRequest(): boolean
}
const radioHosts = new WeakMap<Input, (view: PhoneRadioView | null) => PhoneRadioConnection>()

/** Join the lazily loaded picker to the phone that owns this game's input. */
export function connectPhoneRadio(input: Input, view: PhoneRadioView | null): PhoneRadioConnection | undefined {
  return radioHosts.get(input)?.(view)
}

function formatClock(hour: number): string {
  const norm = ((hour % 24) + 24) % 24
  const h24 = Math.floor(norm)
  const m = Math.floor((norm - h24) * 60)
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12
  return `${h12}:${String(m).padStart(2, '0')}`
}

export function createPhone(opts: PhoneOptions): PhoneOS {
  if (typeof document !== 'undefined' && !document.getElementById('vw-phone-style')) {
    const st = document.createElement('style')
    st.id = 'vw-phone-style'
    st.textContent = STYLE
    document.head.append(st)
  }

  const trigPanel = opts.hud.panel('phone-trigger')
  const trigBtn = document.createElement('button')
  trigBtn.type = 'button'
  trigBtn.className = 'vx-button ph-trig'
  trigBtn.innerHTML = `${PHONE_ICON_SVG}<span class="ph-trig-lbl">Phone</span><span class="ph-trig-kbd">↑</span><span class="ph-trig-badge" hidden></span>`
  const trigKbd = trigBtn.querySelector<HTMLElement>('.ph-trig-kbd')!
  const trigBadge = trigBtn.querySelector<HTMLElement>('.ph-trig-badge')!
  const syncTrigKeys = () => {
    const g = actions.glyph('phone', 'keyboard')
    const p = actions.codeOf('portal')
    trigBtn.setAttribute('aria-label', `Open Phone (${actions.codeOf('phone') === 'ArrowUp' ? 'Up Arrow' : g})`)
    trigBtn.title = p === 'KeyP' && actions.codeOf('phone') !== p ? `Open Phone (${g} / ${actions.glyph('portal', 'keyboard')})` : `Open Phone (${g})`
    trigKbd.textContent = g
  }
  syncTrigKeys()
  trigPanel.append(trigBtn)

  const toastPanel = opts.hud.panel('phone-toast')
  const islandBtn = document.createElement('button')
  islandBtn.type = 'button'
  islandBtn.className = 'ph-island'
  islandBtn.innerHTML = `<span class="ph-island-dot"></span><div class="ph-island-copy"><div class="ph-island-title"></div><div class="ph-island-body"></div></div><span class="ph-island-cta">Open</span>`
  const islandDot = islandBtn.querySelector<HTMLElement>('.ph-island-dot')!
  const islandTitle = islandBtn.querySelector<HTMLElement>('.ph-island-title')!
  const islandBody = islandBtn.querySelector<HTMLElement>('.ph-island-body')!
  toastPanel.append(islandBtn)

  const scrim = opts.hud.panel('phone-scrim')
  scrim.setAttribute('aria-hidden', 'true')
  const panel = opts.hud.panel('phone')
  panel.inert = true
  panel.setAttribute('role', 'dialog')
  panel.setAttribute('aria-label', 'BayOS phone')
  panel.innerHTML = `
    <div class="ph-chassis">
      <div class="ph-screen">
        <div class="ph-lip" aria-hidden="true" title="Swipe to stow"></div>
        <div class="ph-status" title="Drag down to stow">
          <span class="ph-time">12:00</span>
          <span class="ph-notch" aria-hidden="true"></span>
          <div class="ph-status-r" aria-label="5G signal, battery 94%">
            ${icon(SIGNAL_ICON, 14)}<span>5G</span>${icon(BATTERY_ICON, 18)}
          </div>
        </div>
        <div class="ph-body">
          <div class="ph-home">
            <div class="ph-widget">
              <div class="ph-os" aria-hidden="true">BayOS</div>
              <div class="ph-widget-big" aria-hidden="true">12:00</div>
              <div class="ph-widget-sub">San Francisco</div>
            </div>
            <button type="button" class="ph-live" hidden><span class="ph-live-dot" aria-hidden="true"></span><span class="ph-live-copy"><span class="ph-live-title">DoorSmash</span><span class="ph-live-sub"></span></span><span class="ph-live-chev" aria-hidden="true">${icon('<path d="m9 6 6 6-6 6"/>', 16)}</span></button>
            <div class="ph-grid"></div>
          </div>
          <div class="ph-app-stage" inert></div>
        </div>
        <div class="ph-foot">
          <button type="button" class="ph-foot-btn ph-btn-home" aria-label="Back to apps">${icon(APPS_ICON, 17)}Apps</button>
          <span class="ph-foot-dot" aria-hidden="true">·</span>
          <button type="button" class="ph-foot-btn ph-btn-close" aria-label="Stow phone">Stow<span class="ph-stow-key"></span></button>
        </div>
        <button type="button" class="ph-homebar" aria-label="Home" title="Drag down to stow"></button>
      </div>
    </div>
  `
  const chassis = panel.querySelector<HTMLElement>('.ph-chassis')!
  const timeEl = panel.querySelector<HTMLElement>('.ph-time')!
  const homeAction = panel.querySelector<HTMLButtonElement>('.ph-live')!
  const chipEl = homeAction.querySelector<HTMLElement>('.ph-live-sub')!
  const statusBar = panel.querySelector<HTMLElement>('.ph-status')!
  const lip = panel.querySelector<HTMLElement>('.ph-lip')!
  const body = panel.querySelector<HTMLElement>('.ph-body')!
  const homeEl = panel.querySelector<HTMLElement>('.ph-home')!
  const widgetBig = panel.querySelector<HTMLElement>('.ph-widget-big')!
  const weatherEl = panel.querySelector<HTMLElement>('.ph-widget-sub')!
  const gridEl = panel.querySelector<HTMLElement>('.ph-grid')!
  const stageEl = panel.querySelector<HTMLElement>('.ph-app-stage')!
  const btnHome = panel.querySelector<HTMLButtonElement>('.ph-btn-home')!
  const homeBar = panel.querySelector<HTMLButtonElement>('.ph-homebar')!
  const btnClose = panel.querySelector<HTMLButtonElement>('.ph-btn-close')!
  const stowKeyEl = btnClose.querySelector<HTMLElement>('.ph-stow-key')!

  const apps = new Map<string, PhoneApp>()
  const mounted = new Map<string, { root: HTMLElement; inst: PhoneAppInstance }>()
  const badges = new Map<string, number | string | null>()

  let isOpen = false
  let activeAppId: string | null = null
  let toastTimer: ReturnType<typeof setTimeout> | null = null
  let toastAction: (() => void) | null = null
  let lastDriving = false
  let vibePhase = 0
  let clockAcc = 0
  let focusBefore: HTMLElement | null = null
  let radioView: PhoneRadioView | null = null
  let launchingRadio = false
  const radioTrigger = document.querySelector<HTMLButtonElement>('[data-panel="radio-trigger"]:not(.podium-radio) .rt-trig')
  const still = matchMedia('(prefers-reduced-motion: reduce)')
  const reducedMotion = () => still.matches || document.documentElement.dataset.vxMotion === 'reduce'

  let form: BayForm = 'desk'
  const html = document.documentElement
  const isTouchViewport = () => typeof matchMedia !== 'undefined' && matchMedia('(pointer: coarse)').matches
  /** Picks the phone's shape (`bayosForm`) and marks it on the panel, and on <html> while open for the rules that reach
   *  outside the phone (the combat keys' fade). */
  const syncForm = () => {
    // (Closed, its shape is only a resting place: the player's state is read as it opens.)
    const next = bayosForm({ coarse: isTouchViewport(), vw: innerWidth, vh: innerHeight, driving: isOpen && opts.driving(), app: !!activeAppId })
    if (next !== form) panel.classList.remove(`form-${form}`)
    form = next
    panel.classList.add(`form-${form}`)
    if (isOpen) html.dataset.phoneForm = form
    else delete html.dataset.phoneForm
    // A pad steers the phone as a menu on foot (d-pad moves, A presses, B stows); driving, its buttons stay play's.
    panel.toggleAttribute('data-pad-menu', isOpen && !opts.driving())
  }

  /** The Stow key names the live binding for the device used last, re-read as either changes. */
  const syncStowKey = () => {
    const k = stowKey(html.dataset.input, { key: actions.glyph('phone', 'keyboard'), pad: actions.glyph('phone', 'pad'), padMenu: isOpen && !opts.driving() })
    const shown = k ? `[${k}]` : ''
    if (stowKeyEl.textContent !== shown) {
      stowKeyEl.textContent = shown
      btnClose.setAttribute('aria-label', k ? `Stow phone (${k})` : 'Stow phone')
    }
  }

  const syncClock = () => {
    const clock = formatClock(opts.hour())
    if (timeEl.textContent !== clock) timeEl.textContent = widgetBig.textContent = clock
    const weather = sfWeatherLine(opts.hour(), opts.weather?.() ?? null)
    if (weatherEl.textContent !== weather) weatherEl.textContent = weather
  }

  const play = (k: DeliverySfx) => playDeliverySfx(opts.sound?.(), k)

  // Each tile's badge, kept from when the grid was made: the clock's tick asks the page nothing (#1880).
  const badgeEls = new Map<string, HTMLElement>()
  let mapTile = false
  const showBadge = (el: HTMLElement, text: string | null) => {
    if (text !== null && el.textContent !== text) el.textContent = text
    if (el.hidden !== (text === null)) el.hidden = text === null
  }

  const syncBadges = () => {
    let totalNum = 0
    let anyStr: string | null = null
    for (const [id, app] of apps) {
      const b = badges.has(id) ? badges.get(id)! : (app.badge?.() ?? null)
      const el = badgeEls.get(id)
      if (el) showBadge(el, b !== null && b !== 0 && b !== '' ? String(b) : null)
      if (typeof b === 'number' && b > 0) totalNum += b
      else if (typeof b === 'string' && b) anyStr = b
    }
    showBadge(trigBadge, totalNum > 0 ? (totalNum > 9 ? '9+' : String(totalNum)) : anyStr)
    trigPanel.classList.toggle('has-unread', !trigBadge.hidden)
  }

  // The key is named to a player on foot until the phone has been opened once (#2061): for PHONE_HINT_S, and again after
  // the next ride, menu or map. With a message unread (or the focus on it) the phone's own key shows, and names it itself.
  let opened = false, freeSince = 0, lastLook = -Infinity
  try { opened = save.prefs.getItem(OPENED_PREF) === '1' } catch { /* asked as if new */ }
  const syncHint = () => {
    if (opened) return
    const now = performance.now(), free = opts.engaged() && !opts.blocked() && !html.matches(HINT_AWAY)
    // (A menu that pauses play stops these looks too: a gap in them is a return to the street.)
    if (!free || now - lastLook > 1500) freeSince = now
    lastLook = now
    offerPhone(free && now - freeSince < PHONE_HINT_S * 1000 && !trigPanel.matches('.has-unread, :focus-within'))
  }
  const retireHint = () => {
    if (opened) return
    opened = true
    offerPhone(false)
    try { save.prefs.setItem(OPENED_PREF, '1') } catch { /* not kept: named again next visit */ }
  }

  const renderHomeGrid = () => {
    gridEl.replaceChildren()
    badgeEls.clear()
    // The home order is BayOS's (DoorSmash, Valet, Fixer, Radio, Map, Messages); apps it does not name follow by `order`.
    const tiles: { id: string; name: string; iconSvg: string; order: number; activate: () => void }[] =
      [...apps.values()].map((app) => ({ id: app.id, name: app.name, iconSvg: app.iconSvg, order: app.order ?? 10, activate: () => openApp(app.id) }))
    const map = document.getElementById('minimap')
    mapTile = Boolean(map)
    if (map) tiles.push({ id: 'map', name: 'Map', iconSvg: '', order: 40, activate: () => { closePhone(); map.click() } })
    tiles.sort((a, b) => homeRank(a.id) - homeRank(b.id) || a.order - b.order)
    for (const t of tiles) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'ph-app-btn'
      btn.dataset.appId = t.id
      btn.innerHTML = `<span class="ph-app-ic">${BAYOS_GLYPHS[t.id] ?? t.iconSvg}<span class="ph-app-badge" hidden></span></span><span class="ph-app-name"></span>`
      btn.querySelector('.ph-app-name')!.textContent = t.name
      const badge = btn.querySelector<HTMLElement>('.ph-app-badge')
      if (badge) badgeEls.set(t.id, badge)
      btn.addEventListener('click', () => {
        play('tap')
        t.activate()
      })
      gridEl.append(btn)
    }
    // Messages' place is kept empty until its app registers (mission texts, the Valet unlock).
    if (!apps.has('messages')) {
      const slot = document.createElement('span')
      slot.className = 'ph-app-slot'
      slot.dataset.slot = 'messages'
      slot.setAttribute('aria-hidden', 'true')
      const after = [...gridEl.children].find((el) => homeRank((el as HTMLElement).dataset.appId ?? '') > homeRank('messages'))
      gridEl.insertBefore(slot, after ?? null)
    }
    syncBadges()
  }

  /** The minimap may be made after the phone: its tile joins once it is there (never under a focused tile). */
  const syncMapTile = () => {
    if (mapTile || !document.getElementById('minimap')) return
    if (!gridEl.contains(document.activeElement)) renderHomeGrid()
  }

  const ensureMounted = (app: PhoneApp) => {
    const existing = mounted.get(app.id)
    if (existing) return existing
    const root = document.createElement('div')
    root.className = 'ph-app-root'
    root.tabIndex = -1
    root.dataset.phoneApp = app.id
    const ctx: PhoneAppContext = {
      close: closePhone,
      goHome,
      openApp,
      notify,
      sfx: play,
      setBadge: (val) => { badges.set(app.id, val); syncBadges() },
      setStatusChip,
      get driving() { return opts.driving() },
    }
    const inst = app.mount(root, ctx)
    const entry = { root, inst }
    mounted.set(app.id, entry)
    return entry
  }

  const FOCUSABLE_SEL = 'button, a[href], input, select, textarea, summary, [tabindex]:not([tabindex="-1"])'
  const isVisibleFocusable = (el: HTMLElement) => {
    if (el.matches(':disabled') || el.closest('[hidden], [inert]')) return false
    if (el instanceof HTMLInputElement && el.type === 'hidden') return false
    if (el.checkVisibility) {
      if (!el.checkVisibility({ visibilityProperty: true })) return false
    } else if (getComputedStyle(el).visibility === 'hidden') {
      return false
    }
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0
  }
  const phoneFocusables = (scope: Element = panel): HTMLElement[] =>
    [...scope.querySelectorAll<HTMLElement>(FOCUSABLE_SEL)].filter(isVisibleFocusable)

  const focusControl = (el: HTMLElement) => {
    el.focus({ preventScroll: true })
    el.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }

  const moveFocus = (dir: 'up' | 'down' | 'left' | 'right') => {
    const list = phoneFocusables(panel)
    if (!list.length) return
    const cur = document.activeElement instanceof HTMLElement && panel.contains(document.activeElement) ? document.activeElement : null
    if (!cur || cur === panel || cur.classList.contains('ph-app-root')) {
      focusControl(dir === 'up' || dir === 'left' ? list[list.length - 1] : list[0])
      return
    }
    const cr = cur.getBoundingClientRect()
    const cx = (cr.left + cr.right) * 0.5
    const cy = (cr.top + cr.bottom) * 0.5
    let best: HTMLElement | null = null
    let bestScore = Infinity
    // The foot (Apps · Stow and the home bar under it) is one stop: up from any of it leaves it for the screen above.
    const inFoot = (el: HTMLElement) => el === homeBar || !!el.closest('.ph-foot')
    const leaveFoot = dir === 'up' && inFoot(cur)
    for (const el of list) {
      if (el === cur || (leaveFoot && inFoot(el))) continue
      const r = el.getBoundingClientRect()
      const x = (r.left + r.right) * 0.5
      const y = (r.top + r.bottom) * 0.5
      let score = Infinity
      if (dir === 'up' && y < cy - 2) {
        const xGap = Math.min(r.right, cr.right) > Math.max(r.left, cr.left) ? 0 : Math.abs(x - cx)
        score = (cy - y) + xGap * 2.5
      } else if (dir === 'down' && y > cy + 2) {
        const xGap = Math.min(r.right, cr.right) > Math.max(r.left, cr.left) ? 0 : Math.abs(x - cx)
        score = (y - cy) + xGap * 2.5
      } else if (dir === 'left' && x < cx - 2) {
        const vOverlap = Math.min(r.bottom, cr.bottom) - Math.max(r.top, cr.top)
        if (vOverlap > 0 || Math.abs(y - cy) < Math.max(cr.height, r.height) * 0.6) {
          score = (cx - x) + Math.abs(y - cy) * 2.5
        }
      } else if (dir === 'right' && x > cx + 2) {
        const vOverlap = Math.min(r.bottom, cr.bottom) - Math.max(r.top, cr.top)
        if (vOverlap > 0 || Math.abs(y - cy) < Math.max(cr.height, r.height) * 0.6) {
          score = (x - cx) + Math.abs(y - cy) * 2.5
        }
      }
      if (score < bestScore) {
        bestScore = score
        best = el
      }
    }
    if (!best) {
      if (dir === 'left' || dir === 'right') {
        const idx = list.indexOf(cur)
        best = list[(idx + (dir === 'right' ? 1 : -1) + list.length) % list.length]
      } else {
        // Wrap vertically to the opposite edge, preferring horizontal alignment.
        let edgeScore = Infinity
        for (const el of list) {
          if (el === cur) continue
          const r = el.getBoundingClientRect()
          const x = (r.left + r.right) * 0.5
          const y = (r.top + r.bottom) * 0.5
          const s = (dir === 'down' ? y : -y) + Math.abs(x - cx) * 0.25
          if (s < edgeScore) { edgeScore = s; best = el }
        }
      }
    }
    if (best) focusControl(best)
  }

  const openApp = (appId: string) => {
    const app = apps.get(appId)
    if (!app) return
    if (!isOpen) {
      openPhone(appId)
      return
    }
    if (activeAppId && activeAppId !== appId) mounted.get(activeAppId)?.inst.onHide?.()
    activeAppId = appId
    const entry = ensureMounted(app)
    if (stageEl.firstChild !== entry.root) stageEl.replaceChildren(entry.root)
    homeEl.inert = true
    stageEl.inert = false
    body.classList.add('app-view')
    // (Driving on its side, the strip holds no app: an app opens in the dock.)
    syncForm()
    syncMobileDriveDock()
    entry.inst.onShow?.()
    if (!entry.root.contains(document.activeElement) || document.activeElement === entry.root) {
      const first = phoneFocusables(entry.root)[0]
      ;(first ?? entry.root).focus({ preventScroll: true })
    }
  }

  const goHome = () => {
    const previous = activeAppId
    if (previous) mounted.get(previous)?.inst.onHide?.()
    activeAppId = null
    stageEl.inert = true
    homeEl.inert = false
    body.classList.remove('app-view')
    syncForm()
    syncMobileDriveDock()
    syncBadges()
    const target = previous ? gridEl.querySelector<HTMLElement>(`[data-app-id="${CSS.escape(previous)}"]`) : null
    ;(target ?? phoneFocusables(homeEl)[0] ?? btnClose).focus({ preventScroll: true })
  }

  /** DoorSmash's Live Activity: shown while a shift runs ("● $75" from delivery.ts), "On shift · $75". */
  const setStatusChip = (text: string | null) => {
    const live = !!text && text.startsWith('● ')
    const sub = live ? `On shift · ${text.slice(2)}` : ''
    if (chipEl.textContent !== sub) chipEl.textContent = sub
    homeAction.setAttribute('aria-label', live ? `DoorSmash, ${sub}` : 'DoorSmash')
    homeAction.hidden = !live
  }
  homeAction.addEventListener('click', () => openApp('doorsmash'))

  const notify = (n: PhoneNotification) => {
    if (!opts.engaged()) return
    if (n.sound) play(n.sound)
    islandDot.style.color = n.accent ?? '#d47245'
    islandDot.style.background = n.accent ?? '#d47245'
    islandTitle.textContent = n.title
    islandBody.textContent = n.body
    toastAction = () => {
      hideToast()
      openPhone(n.appId)
      n.onClick?.()
    }
    toastPanel.classList.add('show')
    if (toastTimer) clearTimeout(toastTimer)
    toastTimer = setTimeout(hideToast, n.durationMs ?? 5200)
  }

  const hideToast = () => {
    if (toastTimer) { clearTimeout(toastTimer); toastTimer = null }
    toastPanel.classList.remove('show')
  }

  islandBtn.addEventListener('click', () => toastAction?.())

  let lastDockSig = '', lastDockSize = ''

  const readSafeInsets = () => {
    const probe = document.createElement('div')
    probe.style.cssText = 'position:fixed;inset:env(safe-area-inset-top,0px) env(safe-area-inset-right,0px) env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px);pointer-events:none;visibility:hidden;'
    document.body.append(probe)
    const r = probe.getBoundingClientRect()
    probe.remove()
    return {
      top: Math.max(0, Math.round(r.top)),
      left: Math.max(0, Math.round(r.left)),
      right: Math.max(0, Math.round(innerWidth - r.right)),
      bottom: Math.max(0, Math.round(innerHeight - r.bottom)),
    }
  }

  const clearMobileDock = () => {
    if (!panel.classList.contains('mobile-drive-dock') && !lastDockSig) return
    panel.classList.remove('mobile-drive-dock')
    document.documentElement.classList.remove('phone-drive-dock')
    delete document.documentElement.dataset.phoneDock
    lastDockSize = ''
    panel.style.left = ''
    panel.style.top = ''
    chassis.style.width = ''
    chassis.style.height = ''
    lastDockSig = ''
  }

  const syncMobileDriveDock = () => {
    if (!isOpen || form !== 'dock') {
      clearMobileDock()
      return
    }
    // (Placed once as it docks, and again when the screen turns: the car's box moves a little every frame, the phone does not.)
    if (panel.classList.contains('keyboard-up')) { clearMobileDock(); return }
    if (lastDockSig && lastDockSize === `${innerWidth}x${innerHeight}`) return
    const boxes = (sel: string) => {
      const out: RectBox[] = []
      for (const el of document.querySelectorAll<HTMLElement>(sel)) {
        if (el.hidden || !el.checkVisibility?.({ visibilityProperty: true, opacityProperty: true })) continue
        const r = el.getBoundingClientRect()
        if (r.width > 2 && r.height > 2) out.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom })
      }
      return out
    }
    const controls = boxes('[data-panel="living"] .dt-cluster > *')
    // (Upright the minimap and the speed are among them; on its side the phone may take their corner, and they step aside.)
    const portrait = innerHeight > innerWidth
    const top = boxes(`${portrait ? '#minimap, [data-panel="drive-hud"], ' : ''}[data-panel="living"] .drive-util > *, #realm .fold`).filter((r) => r.bottom < innerHeight * 0.48)
    const safe = readSafeInsets()
    const dock = computeMobileDriveDock({ vw: innerWidth, vh: innerHeight, safe, controls, top, car: opts.car?.() ?? null })
    const sig = `${dock.left},${dock.top},${dock.width},${dock.height}`
    lastDockSize = `${innerWidth}x${innerHeight}`
    panel.classList.add('mobile-drive-dock')
    document.documentElement.classList.add('phone-drive-dock')
    document.documentElement.dataset.phoneDock = dock.side
    if (sig !== lastDockSig) {
      lastDockSig = sig
      panel.style.left = `${dock.left}px`
      panel.style.top = `${dock.top}px`
      chassis.style.width = `${dock.width}px`
      chassis.style.height = `${dock.height}px`
    }
  }

  const onResize = () => {
    const seen = visualViewport?.height ?? innerHeight
    const zoom = hudZoom(panel)
    panel.style.setProperty('--ph-seen', `${seen / zoom}px`)
    panel.style.setProperty('--ph-keyboard', `${Math.max(0, innerHeight - seen - (visualViewport?.offsetTop ?? 0)) / zoom}px`)
    panel.classList.toggle('keyboard-up', innerHeight - seen > 80)
    if (isOpen) {
      syncForm()
      syncMobileDriveDock()
    }
  }
  addEventListener('resize', onResize)
  addEventListener('orientationchange', onResize)
  visualViewport?.addEventListener('resize', onResize)
  visualViewport?.addEventListener('scroll', onResize)

  /** Whether the picture held the pointer as the phone opened. Backspace asks for it again (#383); any other way out leaves it free, and the look cue says so (#3216). */
  let heldPointer = false
  const openPhone = (appId?: string, byPlayer = true) => {
    if (!opts.engaged() || opts.blocked()) return
    if (byPlayer) retireHint()
    const wasOpen = isOpen
    if (!wasOpen) {
      heldPointer = !!document.pointerLockElement
      focusBefore = document.activeElement instanceof HTMLElement ? document.activeElement : null
      panel.style.removeProperty('--ph-stow')
      lastDockSig = ''
    }
    isOpen = true
    panel.inert = false
    scrim.classList.add('open')
    syncClock()
    syncMapTile()
    onResize()
    lastDriving = opts.driving()
    if (!wasOpen) {
      // Its shape is picked before it slides in, so it comes in from its own edge.
      syncForm()
      void panel.offsetWidth
    }
    document.documentElement.classList.add('phone-open')
    panel.classList.add('open')
    panel.classList.toggle('driving-hand', lastDriving)
    syncMobileDriveDock()
    // Release pointer lock gently so user can click/tap the phone while WASD driving remains 100% live!
    const hsm = getActiveAppHsm()
    hsm.releasePointerLock('phone')
    leavePhoneModal ??= hsm.pushModal({
      id: 'phone',
      kind: 'phone',
      priority: 10,
      pausesSim: false,
      releasesPointerLock: false,
      blocksSettingsEscape: true,
      captureKeys: true,
      onKeyDown: (ev) => onKeyDown(ev),
      onEscape: () => {
        if (!isOpen) return false
        closePhone()
        return true
      },
    })
    if (appId && apps.has(appId)) openApp(appId)
    else if (activeAppId && apps.has(activeAppId)) openApp(activeAppId)
    else {
      goHome()
      if (!wasOpen) (phoneFocusables(homeEl)[0] ?? gridEl.querySelector('button') ?? btnClose).focus({ preventScroll: true })
    }
    syncStowKey()
    if (!wasOpen) {
      play('tap')
      opts.onOpenChange?.(true, lastDriving)
    }
  }

  const closePhone = (distance?: number, retake = false) => {
    if (!isOpen) return
    leavePhoneModal?.()
    leavePhoneModal = null
    if (distance !== undefined) panel.style.setProperty('--ph-stow', `${distance}px`)
    isOpen = false
    if (CSS.supports('selector(:open)')) {
      for (const select of panel.querySelectorAll<HTMLSelectElement>('select:open')) {
        select.blur()
        // Chromium's customizable picker can stay open after blur. Reinsert the same control to dismiss it.
        if (select.matches(':open')) select.replaceWith(select)
      }
    }
    if (activeAppId) mounted.get(activeAppId)?.inst.onHide?.()
    panel.inert = true
    document.documentElement.classList.remove('phone-open', 'phone-drive-dock')
    delete document.documentElement.dataset.phoneDock
    delete document.documentElement.dataset.phoneForm
    panel.removeAttribute('data-pad-menu')
    panel.classList.remove('open', 'driving-hand')
    scrim.classList.remove('open')
    skyDown = null
    resetDrag()
    if (focusBefore?.isConnected && !panel.contains(focusBefore)) focusBefore.focus({ preventScroll: true })
    focusBefore = null
    play('tap')
    opts.onOpenChange?.(false, opts.driving())
    if (heldPointer) opts.input.mouseLeft?.(retake)
    heldPointer = false
  }

  const toggle = (appId?: string) => {
    if (isOpen) {
      if (appId && activeAppId !== appId) openApp(appId)
      else closePhone()
    } else {
      openPhone(appId)
    }
  }

  // Swipe to stow: down for the handset, sheet and dock, right for the drawer. Two phases: 1:1 with the finger while
  // held (no transition, the grab offset kept), then the release speed projected (`swipeStows`).
  let drag: { id: number; axis: 'x' | 'y'; start: number; at0: number; last: number; at: number; speed: number; moved: boolean } | null = null
  let suppressHomeClick = false
  const resetDrag = () => {
    drag = null
    panel.classList.remove('dragging')
    scrim.classList.remove('dragging')
    panel.style.removeProperty('--ph-drag')
    scrim.style.removeProperty('--ph-scrim')
  }
  for (const handle of [lip, statusBar, homeBar]) {
    handle.addEventListener('pointerdown', (e) => {
      if (!isOpen || drag || e.button !== 0 || form === 'strip') return
      const axis = form === 'drawer' ? 'x' : 'y'
      const parts = getComputedStyle(panel).translate.split(' ')
      const now = Number.parseFloat((axis === 'x' ? parts[0] : parts[1]) ?? '') || 0
      // The drag is worked in the panel's own px: the pointer's screen px over the HUD zoom (#1184).
      const at = (axis === 'x' ? e.clientX : e.clientY) / hudZoom(panel)
      drag = { id: e.pointerId, axis, start: at - now, at0: at, last: at, at: e.timeStamp, speed: 0, moved: false }
      suppressHomeClick = false
      handle.setPointerCapture(e.pointerId)
      panel.style.setProperty('--ph-drag', `${now}px`)
      panel.classList.add('dragging')
      scrim.classList.add('dragging')
    })
    handle.addEventListener('pointermove', (e) => {
      if (!drag || drag.id !== e.pointerId) return
      const at = (drag.axis === 'x' ? e.clientX : e.clientY) / hudZoom(panel)
      const raw = at - drag.start
      const size = drag.axis === 'x' ? chassis.offsetWidth : chassis.offsetHeight
      const d = raw >= 0 ? raw : rubberBand(raw, size)
      const dt = e.timeStamp - drag.at
      if (dt > 0) drag.speed = (at - drag.last) / dt
      drag.last = at
      drag.at = e.timeStamp
      drag.moved ||= Math.abs(at - drag.at0) > 4
      panel.style.setProperty('--ph-drag', `${d}px`)
      scrim.style.setProperty('--ph-scrim', String(0.36 * Math.max(0, 1 - Math.max(0, d) / size)))
    })
    const release = (e: PointerEvent) => {
      if (!drag || drag.id !== e.pointerId) return
      const zoom = hudZoom(panel)
      const axis = drag.axis
      const distance = (axis === 'x' ? e.clientX : e.clientY) / zoom - drag.start
      const speed = e.timeStamp - drag.at < 85 ? drag.speed : 0
      const size = axis === 'x' ? chassis.offsetWidth : chassis.offsetHeight
      suppressHomeClick = drag.moved
      if (e.type === 'pointerup' && swipeStows({ distance, speed, size, moved: drag.moved })) {
        const r = panel.getBoundingClientRect()
        const offscreen = (axis === 'x' ? innerWidth - r.left : innerHeight - r.top) / zoom + distance + 16
        closePhone(offscreen)
      } else {
        resetDrag()
      }
    }
    handle.addEventListener('pointerup', release)
    handle.addEventListener('pointercancel', release)
    handle.addEventListener('lostpointercapture', release)
  }

  // Upright by touch, a tap on the open world above the sheet stows it (a drag there still looks around). A listener,
  // not an overlay: the minimap and the world's own keys above the sheet keep their taps.
  const SKY_IGNORE = '[data-panel="phone"], [data-panel="phone-toast"], button, a, input, select, textarea, label, [role="button"], #minimap, #where'
  let skyDown: { id: number; x: number; y: number; at: number; travel: number } | null = null
  const onSkyDown = (e: PointerEvent) => {
    skyDown = null
    if (!isOpen || form !== 'sheet' || !e.isPrimary) return
    if (e.target instanceof Element && e.target.closest(SKY_IGNORE)) return
    skyDown = { id: e.pointerId, x: e.clientX, y: e.clientY, at: e.timeStamp, travel: 0 }
  }
  const onSkyMove = (e: PointerEvent) => {
    if (skyDown && skyDown.id === e.pointerId) skyDown.travel = Math.max(skyDown.travel, Math.hypot(e.clientX - skyDown.x, e.clientY - skyDown.y))
  }
  const onSkyUp = (e: PointerEvent) => {
    const s = skyDown
    if (!s || s.id !== e.pointerId) return
    skyDown = null
    if (!isOpen || form !== 'sheet') return
    if (isSkyTap({ dx: e.clientX - s.x, dy: e.clientY - s.y, travel: s.travel, ms: e.timeStamp - s.at, y: s.y, sheetTop: chassis.getBoundingClientRect().top })) closePhone()
  }
  const onSkyCancel = () => { skyDown = null }
  addEventListener('pointerdown', onSkyDown, true)
  addEventListener('pointermove', onSkyMove, true)
  addEventListener('pointerup', onSkyUp, true)
  addEventListener('pointercancel', onSkyCancel, true)

  trigBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    openPhone(activeAppId ?? undefined)
  })
  btnHome.addEventListener('click', () => { play('tap'); goHome() })
  homeBar.addEventListener('click', (e) => {
    if (e.detail && suppressHomeClick) { suppressHomeClick = false; return }
    play('tap')
    if (activeAppId) goHome()
    else closePhone()
  })
  btnClose.addEventListener('click', () => closePhone())

  let leavePhoneModal: (() => void) | null = null
  // Keyboard shortcuts: ArrowUp opens phone; when open, arrows/Tab/Enter/Backspace/Escape navigate all phone menus.
  // Non-blocking while driving so WASD / Space / Shift still drive smoothly in first-person!
  const onKeyDown = (ev: KeyEventLike): boolean => {
    const e = ev as unknown as KeyboardEvent
    if (!opts.engaged() || opts.blocked()) return false
    const target = e.target as HTMLElement | null
    const select = target?.closest?.('select')
    const isRadioOrRange = target instanceof HTMLInputElement && (target.type === 'radio' || target.type === 'range')
    const isNativeTextOrSelect = target && (
      (target.tagName === 'INPUT' && !isRadioOrRange && !['button', 'submit', 'reset', 'checkbox'].includes((target as HTMLInputElement).type)) ||
      target.tagName === 'TEXTAREA' ||
      select ||
      target.isContentEditable
    )
    if (isNativeTextOrSelect) {
      if (isOpen && e.code === 'Escape') {
        e.stopImmediatePropagation()
        // Let the browser close an open customizable picker and return focus to the select.
        if (select && CSS.supports('selector(:open)') && select.matches(':open')) return true
        target.blur()
        e.preventDefault()
        return true
      }
      return false
    }
    if (!isOpen) return false
    if (e.code === 'Escape') {
      e.preventDefault()
      e.stopImmediatePropagation()
      closePhone()
      return true
    }
    if (e.code === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const list = phoneFocusables(panel)
      if (list.length) {
        const cur = document.activeElement instanceof HTMLElement ? document.activeElement : null
        const idx = cur ? list.indexOf(cur) : -1
        if (idx < 0 || (e.shiftKey && idx === 0) || (!e.shiftKey && idx === list.length - 1)) {
          e.preventDefault()
          focusControl(e.shiftKey ? list[list.length - 1] : list[0])
        }
      }
      return true
    }
    if (activeAppId) {
      const handled = mounted.get(activeAppId)?.inst.onKey?.(e.code)
      if (handled) {
        e.preventDefault()
        e.stopImmediatePropagation()
        return true
      }
    }
    if (e.code === 'Backspace' && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault()
      e.stopImmediatePropagation()
      if (activeAppId) {
        play('tap')
        goHome()
      } else {
        closePhone(undefined, true)
      }
      return true
    }
    if (!e.ctrlKey && !e.metaKey && !e.altKey) {
      if (e.code === 'ArrowUp') { e.preventDefault(); e.stopImmediatePropagation(); moveFocus('up'); return true }
      if (e.code === 'ArrowDown') { e.preventDefault(); e.stopImmediatePropagation(); moveFocus('down'); return true }
      if (e.code === 'ArrowLeft' && !isRadioOrRange) { e.preventDefault(); e.stopImmediatePropagation(); moveFocus('left'); return true }
      if (e.code === 'ArrowRight' && !isRadioOrRange) { e.preventDefault(); e.stopImmediatePropagation(); moveFocus('right'); return true }
    }
    if ((e.code === 'Enter' || e.code === 'NumpadEnter' || e.code === 'Space') && !isRadioOrRange) {
      const list = phoneFocusables(panel)
      const cur = document.activeElement instanceof HTMLElement ? document.activeElement : null
      if (!cur || !list.includes(cur)) {
        e.preventDefault()
        e.stopImmediatePropagation()
        if (list[0]) focusControl(list[0])
        return true
      }
    }
    return false
  }
  const onPhoneAlways = (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return false
    if (!opts.engaged() || opts.blocked()) return false
    e.preventDefault()
    toggle()
    return true
  }
  let boundPhoneCode = ''
  let unbindPhoneKey: (() => void) | null = null
  const syncPhoneBinding = () => {
    syncTrigKeys()
    syncStowKey()
    const next = actions.codeOf('phone')
    if (next === boundPhoneCode) return
    unbindPhoneKey?.()
    unbindPhoneKey = null
    boundPhoneCode = next
    if (next) unbindPhoneKey = opts.input.always(next, onPhoneAlways) ?? null
  }
  syncPhoneBinding()
  syncForm()
  const unsubPhoneActions = actions.onChange(syncPhoneBinding)

  const frame = (dt: number) => {
    if (isOpen && (!opts.engaged() || opts.blocked())) {
      closePhone()
      return
    }
    clockAcc += dt
    if (clockAcc > 0.5) {
      clockAcc = 0
      syncClock()
      syncBadges()
      syncHint()
      syncStowKey()
      syncMapTile()
    }
    if (!isOpen) return
    const drv = opts.driving()
    if (drv !== lastDriving) {
      lastDriving = drv
      panel.classList.toggle('driving-hand', drv)
      syncForm()
      syncStowKey()
      opts.onOpenChange?.(true, drv)
    }
    if (form === 'dock') {
      syncMobileDriveDock()
      chassis.style.transform = ''
    } else {
      clearMobileDock()
      if (form === 'desk' && drv && opts.telemetry) {
        const tel = opts.telemetry()
        if (tel && !reducedMotion()) {
          vibePhase += dt * (8 + tel.kmh * 0.25)
          const j = Math.min(2.2, tel.kmh * 0.014)
          const sway = Math.max(-5, Math.min(5, tel.slip * 6))
          chassis.style.transform = `rotateY(${(-7 + sway * 0.5).toFixed(2)}deg) rotateX(4deg) rotateZ(${(-1.4 + sway * 0.25).toFixed(2)}deg) translate3d(${(Math.sin(vibePhase * 1.3) * j * 0.4).toFixed(2)}px, ${(Math.cos(vibePhase * 2.1) * j * 0.5).toFixed(2)}px, 0)`
        } else {
          chassis.style.transform = ''
        }
      } else {
        chassis.style.transform = ''
      }
    }
    if (activeAppId) mounted.get(activeAppId)?.inst.onTick?.(dt)
  }

  const phone: PhoneOS = {
    get open() { return isOpen },
    get activeAppId() { return activeAppId },
    get apps() { return [...apps.values()] },
    registerApp(app) {
      apps.set(app.id, app)
      renderHomeGrid()
    },
    unregisterApp(id) {
      if (activeAppId === id) goHome()
      mounted.get(id)?.inst.destroy?.()
      mounted.delete(id)
      apps.delete(id)
      badges.delete(id)
      renderHomeGrid()
    },
    openPhone,
    closePhone,
    toggle,
    openApp,
    goHome,
    notify,
    dismissNotification: hideToast,
    setStatusChip,
    frame,
    destroy() {
      offerPhone(false)
      unsubPhoneActions()
      unbindPhoneKey?.()
      unbindPhoneKey = null
      leavePhoneModal?.()
      leavePhoneModal = null
      removeEventListener('pointerdown', onSkyDown, true)
      removeEventListener('pointermove', onSkyMove, true)
      removeEventListener('pointerup', onSkyUp, true)
      removeEventListener('pointercancel', onSkyCancel, true)
      removeEventListener('resize', onResize)
      removeEventListener('orientationchange', onResize)
      visualViewport?.removeEventListener('resize', onResize)
      visualViewport?.removeEventListener('scroll', onResize)
      closePhone()
      resetDrag()
      radioHosts.delete(opts.input)
      hideToast()
      clearMobileDock()
      for (const m of mounted.values()) m.inst.destroy?.()
      mounted.clear()
      trigPanel.replaceChildren()
      toastPanel.replaceChildren()
      panel.replaceChildren()
      scrim.classList.remove('open')
      document.documentElement.classList.remove('phone-open', 'phone-drive-dock')
      delete document.documentElement.dataset.phoneForm
    },
  }
  if (radioTrigger) {
    const connection: PhoneRadioConnection = {
      phone,
      takeLaunchRequest() {
        const requested = launchingRadio
        launchingRadio = false
        return requested
      },
    }
    radioHosts.set(opts.input, (view) => { radioView = view; return connection })
    phone.registerApp({
      id: 'radio', name: 'Radio', order: 30, accent: '#ff4f24', iconSvg: BAYOS_GLYPHS.radio,
      mount(host) {
        const loading = document.createElement('div')
        loading.className = 'ph-app-loading'
        loading.textContent = 'Opening radio…'
        host.append(loading)
        return {
          onShow() {
            if (radioView) radioView.show(host)
            else {
              launchingRadio = true
              radioTrigger.click()
            }
          },
          onHide() { radioView?.hide() },
        }
      },
    })
  }
  return phone
}
