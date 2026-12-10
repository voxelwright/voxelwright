// Extensible GTA 6–inspired Handheld Smartphone OS for Voxelwright.
// Designed so DoorSmash is the flagship app while any future apps/games register cleanly via `registerApp()`.
// By touch while driving, it docks clear of the driving keys, the car and the road ahead of it
// (`computeMobileDriveDock`, #255).
import { MOMENTUM_DECAY, projectMomentum, rubberBand } from '../kit/src/core/motion.js'
import { actions } from './actions.ts'
import type { Hud } from './hud.ts'
import type { Input } from './input.ts'
import { playDeliverySfx, type DeliverySfx } from './delivery-sound.ts'
import type { Sound } from './sound/sound.ts'
import { hudZoom } from './hud-shell.ts'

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

export interface PhoneOS {
  readonly open: boolean
  readonly activeAppId: string | null
  readonly apps: readonly PhoneApp[]
  registerApp(app: PhoneApp): void
  unregisterApp(id: string): void
  openPhone(appId?: string): void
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

const STYLE = /* css */ `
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
  html.in-interior [data-panel="phone-toast"],
  html.in-interior.riding [data-panel="phone-toast"] {
    top: auto;
    left: 50%;
    bottom: calc(env(safe-area-inset-bottom, 0px) + 198px);
    transform: translateX(-50%) translateY(12px) scale(0.95);
  }
  html.in-interior [data-panel="phone-toast"].show,
  html.in-interior.riding [data-panel="phone-toast"].show {
    transform: translateX(-50%) translateY(0) scale(1);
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
[data-panel="phone"] {
  --ph-ink: #f2ece1;
  --ph-muted: #bdb4a8;
  --ph-bg: #17181c;
  --ph-surface: #212329;
  --ph-line: #3b3938;
  --ph-clay: #d47245;
  --ph-mint: #5eead4;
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
html.riding.driving [data-panel="phone"] {
  bottom: max(106px, calc(env(safe-area-inset-bottom, 0px) + 102px), var(--ph-keyboard, 0px));
}
@media (max-height: 690px) {
  html.riding.driving [data-panel="phone"] {
    bottom: max(14px, calc(env(safe-area-inset-bottom, 0px) + 12px), var(--ph-keyboard, 0px));
  }
}
@media (max-width: 520px) {
  [data-panel="phone"]:not(.mobile-drive-dock) { right: 50%; transform: translateX(50%); }
}

.ph-chassis {
  box-sizing: border-box;
  width: min(296px, calc(calc(100vw / var(--hud-scale, 1)) - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px) - 24px));
  height: min(526px, calc(var(--ph-seen, calc(100dvh / var(--hud-scale, 1))) - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 30px));
  border: 1px solid #a39b90;
  border-radius: 30px;
  padding: 4px;
  background: linear-gradient(175deg, #938d84, #625e58 20%, #494743 80%, #938d84);
  box-shadow: inset 0 0 0 1px #f2ece131, 0 18px 48px #0b0808a8, 0 2px 7px #080606af;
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
.ph-screen {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: 25px;
  background: var(--ph-bg);
  box-shadow: 0 0 0 1px #141311;
}
.ph-status, .ph-foot {
  flex: none;
  position: relative;
  z-index: 1;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  background: var(--ph-bg);
}
.ph-status { height: 32px; padding: 0 13px; font-size: 11px; font-weight: 650; }
.ph-status, .ph-homebar { touch-action: none; cursor: grab; }
.dragging :is(.ph-status, .ph-homebar) { cursor: grabbing; }
.ph-notch {
  position: absolute;
  inset: 7px auto auto 50%;
  transform: translateX(-50%);
  width: 51px;
  height: 14px;
  border-radius: 10px;
  background: #090909;
  box-shadow: inset 0 0 0 1px #ffffff0f;
}
.ph-notch::after {
  content: '';
  position: absolute;
  width: 5px;
  height: 5px;
  inset: 4.5px 5px auto auto;
  border-radius: 50%;
  background: radial-gradient(circle at 35% 35%, #59564f, #191817 72%);
}
.ph-status-r { display: flex; align-items: center; gap: 4px; }
.ph-body { position: relative; flex: 1; min-height: 0; overflow: hidden; }
.ph-home, .ph-app-stage {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  transition: transform 220ms var(--vx-sheet-ease), opacity 220ms var(--vx-sheet-ease);
}
.ph-home {
  padding: 14px 14px 12px;
  gap: 12px;
  overflow-y: auto;
  overscroll-behavior: contain;
  background: radial-gradient(ellipse at 50% 20%, #876749 0%, #4e3c32 35%, #242021 65%, var(--ph-bg) 92%);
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
  flex: 1 0 auto;
  min-height: 82px;
  padding: 15px 6px 0;
  text-align: center;
}
.ph-widget-big { font-size: 52px; line-height: 1; font-weight: 420; letter-spacing: -0.045em; }
.ph-widget-sub { margin-top: 6px; color: var(--ph-ink); font-size: 12px; }
.ph-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 10px 4px;
  padding-bottom: 4px;
}
.ph-app-btn {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: start;
  gap: 6px;
  min-width: 0;
  padding: 0;
  border: 0;
  border-radius: 10px;
  background: transparent;
  color: var(--ph-ink);
  cursor: pointer;
  touch-action: manipulation;
}
.ph-app-ic {
  position: relative;
  display: grid;
  place-items: center;
  width: 45px;
  height: 45px;
  border-radius: 11px;
  border: 1px solid #f2ece125;
  background: var(--ph-surface);
  color: var(--ph-ink);
  transition: transform 120ms var(--vx-sheet-ease), background-color 120ms ease;
}
.ph-app-btn[data-app-id="doorsmash"] .ph-app-ic { background: var(--ph-clay); color: #191411; border-color: transparent; }
.ph-app-btn:active .ph-app-ic { transform: scale(0.93); }
.ph-app-name { max-width: 100%; font-size: 10px; font-weight: 650; text-align: center; overflow-wrap: anywhere; }
.ph-app-badge {
  position: absolute;
  top: -5px;
  right: -5px;
  min-width: 17px;
  box-sizing: border-box;
  padding: 0 4px;
  border-radius: 999px;
  background: var(--ph-ink);
  color: #211c19;
  font: 750 10px/17px system-ui, sans-serif;
}
.ph-live {
  flex: none;
  display: flex;
  text-align: left;
  align-items: center;
  gap: 8px;
  min-height: 38px;
  padding: 4px 8px;
  border: 1px solid var(--ph-line);
  border-radius: 10px;
  background: var(--ph-surface);
  color: var(--ph-ink);
  cursor: pointer;
  font: inherit;
  font-size: 11px;
}
.ph-live[hidden], .ph-app-badge[hidden] { display: none; }
.ph-live svg { flex: none; color: var(--ph-mint); }
.ph-live span { white-space: nowrap; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.ph-app-loading { padding: 12px 14px; color: var(--ph-muted); }

.ph-foot {
  display: grid;
  grid-template-columns: 1fr auto 1fr;
  height: 35px;
  padding: 0 9px;
  border-top: 1px solid var(--ph-line);
}
.ph-btn-home { justify-self: start; }
.ph-btn-close { justify-self: end; }
.ph-body:not(.app-view) + .ph-foot .ph-btn-home { visibility: hidden; }
.ph-foot-btn {
  min-width: 44px;
  min-height: 28px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--ph-muted);
  font: 650 11px/1 system-ui, sans-serif;
  cursor: pointer;
}
.ph-homebar { width: 80px; height: 100%; padding: 0; border: 0; background: transparent; }
.ph-homebar::after {
  content: '';
  display: block;
  width: 100%;
  height: 4px;
  border-radius: 3px;
  background: var(--ph-muted);
}
.ph-screen :is(button, select, input, textarea):focus-visible { outline: 2px solid var(--ph-mint); outline-offset: -2px; }
.ph-screen .ph-app-btn:focus-visible { outline: none; }
.ph-app-btn:focus-visible .ph-app-ic { outline: 2px solid var(--ph-mint); outline-offset: 2px; }
.ph-screen :is(input:not([type="radio"], [type="range"], [type="checkbox"], [type="color"]), textarea) {
  font-size: 16px;
  user-select: text;
}
@media (hover: hover) and (pointer: fine) {
  .ph-app-btn:hover .ph-app-ic { transform: translateY(-2px); }
  .ph-foot-btn:hover { background: var(--ph-surface); color: var(--ph-ink); }
  .ph-live:hover { border-color: var(--ph-muted); }
}

/* Valet is mounted by garage.ts. Its software surfaces take the phone's finish. */
.ph-app-root .garage {
  --gold: var(--ph-clay);
  background: var(--ph-bg);
  color: var(--ph-ink);
  overscroll-behavior: contain;
  scrollbar-width: thin;
}
.ph-app-root .garage header { height: 38px; background: var(--ph-bg); border-color: var(--ph-line); }
.ph-app-root .garage h2 { font: 700 15px/1.2 system-ui, sans-serif; letter-spacing: 0; text-transform: none; }
.ph-app-root .garage-model select { color: var(--ph-ink); font: 650 16px/1.2 system-ui, sans-serif; }
.ph-app-root .garage-model select option { background: var(--ph-surface); color: var(--ph-ink); }
.ph-app-root .garage-call { background: var(--ph-ink); color: var(--ph-bg); border: 0; border-radius: 9px; }

.keyboard-up :is(.ph-status, .ph-foot) { display: none; }
@media (max-height: 480px) {
  .ph-widget-big { font-size: 38px; }
  .ph-widget { padding-top: 4px; }
}
[data-panel="phone"].mobile-drive-dock {
  right: auto;
  bottom: auto !important;
  perspective: none;
}
.mobile-drive-dock .ph-chassis { border-radius: 19px; padding: 3px; box-shadow: 0 10px 28px #0b080899; }
.mobile-drive-dock .ph-screen { border-radius: 15px; }
.mobile-drive-dock .ph-status { height: 22px; padding: 0 10px; font-size: 10px; }
.mobile-drive-dock .ph-notch, .mobile-drive-dock .ph-live { display: none; }
.mobile-drive-dock .ph-home { padding: 5px 8px; gap: 4px; }
.mobile-drive-dock .ph-widget { min-height: 0; padding: 0; }
.mobile-drive-dock .ph-widget-big { font-size: 21px; }
.mobile-drive-dock .ph-widget-sub { display: none; }
.mobile-drive-dock .ph-app-ic { width: 36px; height: 36px; }
.mobile-drive-dock .ph-app-name { font-size: 9px; }
.mobile-drive-dock .ph-foot { height: 25px; }
.mobile-drive-dock .ph-foot-btn { min-height: 22px; }
.mobile-drive-dock .ph-homebar { width: 54px; }
html[data-phone-dock="corner"] :is(#minimap, #where, [data-panel="radio-yt"], [data-panel="drive-hud"]) { visibility: hidden !important; }
[data-panel="phone"].driving-hand:not(.mobile-drive-dock) .ph-chassis { transform: rotateY(-7deg) rotateX(4deg) rotateZ(-1.4deg); }

@media (prefers-reduced-transparency: reduce) {
  [data-panel="phone-scrim"], .ph-island { backdrop-filter: none; }
  .ph-island { background: #17181c; }
  .ph-chassis .ph-home { background: #25201e; }
}
html[data-vx-solid="1"] .ph-island { background: #17181c; backdrop-filter: none; }
html[data-vx-solid="1"] .ph-home { background: #25201e; }
@media (prefers-contrast: more) {
  [data-panel="phone"] { --ph-line: #9a9083; --ph-muted: #f2ece1; }
  .ph-chassis { border-color: #f2ece1; }
  .ph-app-ic { border-color: #c7bbae; }
}
@media (prefers-reduced-motion: reduce) {
  :is([data-panel="phone"], [data-panel="phone-toast"], [data-panel="phone-scrim"], .ph-chassis, .ph-home, .ph-app-stage, .ph-app-ic) { transition: none !important; }
  [data-panel="phone"].driving-hand .ph-chassis, .ph-app-btn:active .ph-app-ic { transform: none !important; }
}
html[data-vx-motion="reduce"] :is([data-panel="phone"], [data-panel="phone-toast"], [data-panel="phone-scrim"], .ph-chassis, .ph-home, .ph-app-stage, .ph-app-ic) { transition: none !important; }
html[data-vx-motion="reduce"] :is([data-panel="phone"].driving-hand .ph-chassis, .ph-app-btn:active .ph-app-ic) { transform: none !important; }
`

const PHONE_ICON_SVG = `<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="2.2" width="10" height="15.6" rx="2.4"/><path d="M8.5 4.8h3"/><circle cx="10" cy="14.9" r="0.8" fill="currentColor" stroke="none"/></svg>`

const RADIO_ICON = '<rect x="3" y="9" width="18" height="11" rx="2"/><path d="m7 9 9-5M14 13h4m-4 3h4"/><circle cx="9" cy="14.5" r="2.2"/>'
const MAP_ICON = '<path d="m3 6 6-2 6 2 6-2v14l-6 2-6-2-6 2ZM9 4v14m6-12v14"/>'
const GARAGE_ICON = '<path d="m3 10 9-6 9 6v9H3Zm4 9v-6h10v6m-10-3h10"/>'
const SIGNAL_ICON = '<path d="M3 19v-3m5 3v-6m5 6V9m5 10V5"/>'
const BATTERY_ICON = '<rect x="2" y="7" width="17" height="10" rx="2"/><path d="M22 10v4"/><path d="M5 10h11v4H5z" fill="currentColor" stroke="none"/>'
const icon = (path: string, size = 22) =>
  `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`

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
  panel.setAttribute('aria-label', 'Smartphone')
  panel.innerHTML = `
    <div class="ph-chassis">
      <div class="ph-screen">
        <div class="ph-status" title="Drag down to stow">
          <span class="ph-time">12:00</span>
          <span class="ph-notch" aria-hidden="true"></span>
          <div class="ph-status-r" aria-label="5G signal, battery 94%">
            ${icon(SIGNAL_ICON, 13)}<span>5G</span>${icon(BATTERY_ICON, 16)}
          </div>
        </div>
        <div class="ph-body">
          <div class="ph-home">
            <div class="ph-widget">
              <div class="ph-widget-big" aria-hidden="true">12:00</div>
              <div class="ph-widget-sub">San Francisco</div>
            </div>
            <button type="button" class="ph-live" hidden>${icon('<path d="M5 8h14l2 13H3Zm4 0V6a3 3 0 0 1 6 0v2"/>', 18)}<span></span></button>
            <div class="ph-grid"></div>
          </div>
          <div class="ph-app-stage" inert></div>
        </div>
        <div class="ph-foot">
          <button type="button" class="ph-foot-btn ph-btn-home" aria-label="Back to apps">Apps</button>
          <button type="button" class="ph-homebar" aria-label="Home" title="Drag down to stow"></button>
          <button type="button" class="ph-foot-btn ph-btn-close" aria-label="Stow phone" title="Stow phone (Esc)">Stow</button>
        </div>
      </div>
    </div>
  `
  const chassis = panel.querySelector<HTMLElement>('.ph-chassis')!
  const timeEl = panel.querySelector<HTMLElement>('.ph-time')!
  const homeAction = panel.querySelector<HTMLButtonElement>('.ph-live')!
  const chipEl = homeAction.querySelector('span')!
  const statusBar = panel.querySelector<HTMLElement>('.ph-status')!
  const body = panel.querySelector<HTMLElement>('.ph-body')!
  const homeEl = panel.querySelector<HTMLElement>('.ph-home')!
  const widgetBig = panel.querySelector<HTMLElement>('.ph-widget-big')!
  const gridEl = panel.querySelector<HTMLElement>('.ph-grid')!
  const stageEl = panel.querySelector<HTMLElement>('.ph-app-stage')!
  const btnHome = panel.querySelector<HTMLButtonElement>('.ph-btn-home')!
  const homeBar = panel.querySelector<HTMLButtonElement>('.ph-homebar')!
  const btnClose = panel.querySelector<HTMLButtonElement>('.ph-btn-close')!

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

  const syncClock = () => {
    const clock = formatClock(opts.hour())
    if (timeEl.textContent !== clock) timeEl.textContent = widgetBig.textContent = clock
  }

  const play = (k: DeliverySfx) => playDeliverySfx(opts.sound?.(), k)

  const syncBadges = () => {
    let totalNum = 0
    let anyStr: string | null = null
    for (const [id, app] of apps) {
      const b = badges.has(id) ? badges.get(id)! : (app.badge?.() ?? null)
      const el = gridEl.querySelector<HTMLElement>(`[data-app-id="${id}"] .ph-app-badge`)
      if (el) {
        if (b !== null && b !== 0 && b !== '') {
          el.textContent = String(b)
          el.hidden = false
        } else {
          el.hidden = true
        }
      }
      if (typeof b === 'number' && b > 0) totalNum += b
      else if (typeof b === 'string' && b) anyStr = b
    }
    if (totalNum > 0) {
      trigBadge.textContent = totalNum > 9 ? '9+' : String(totalNum)
      trigBadge.hidden = false
    } else if (anyStr) {
      trigBadge.textContent = anyStr
      trigBadge.hidden = false
    } else {
      trigBadge.hidden = true
    }
    trigPanel.classList.toggle('has-unread', !trigBadge.hidden)
  }

  const renderHomeGrid = () => {
    gridEl.replaceChildren()
    const sorted = [...apps.values()].sort((a, b) => (a.order ?? 10) - (b.order ?? 10))
    const addIcon = (app: Pick<PhoneApp, 'id' | 'name' | 'iconSvg'>, activate: () => void) => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'ph-app-btn'
      btn.dataset.appId = app.id
      btn.innerHTML = `<span class="ph-app-ic">${app.id === 'garage' ? icon(GARAGE_ICON) : app.iconSvg}<span class="ph-app-badge" hidden></span></span><span class="ph-app-name"></span>`
      btn.querySelector('.ph-app-name')!.textContent = app.name
      btn.addEventListener('click', () => {
        play('tap')
        activate()
      })
      gridEl.append(btn)
    }
    for (const app of sorted) addIcon(app, () => openApp(app.id))
    const map = document.getElementById('minimap')
    if (map) addIcon({ id: 'map', name: 'Map', iconSvg: icon(MAP_ICON) }, () => {
      closePhone()
      map.click()
    })
    syncBadges()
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
    for (const el of list) {
      if (el === cur) continue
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
    syncBadges()
    const target = previous ? gridEl.querySelector<HTMLElement>(`[data-app-id="${CSS.escape(previous)}"]`) : null
    ;(target ?? phoneFocusables(homeEl)[0] ?? btnClose).focus({ preventScroll: true })
  }

  const setStatusChip = (text: string | null) => {
    chipEl.textContent = text ? `DoorSmash · ${text.startsWith('● ') ? `On shift · ${text.slice(2)}` : text}` : ''
    homeAction.hidden = !text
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
  const isTouchViewport = () => typeof matchMedia !== 'undefined' && matchMedia('(pointer: coarse)').matches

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
    if (!isOpen || !opts.driving() || !isTouchViewport()) {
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
    if (isOpen) syncMobileDriveDock()
  }
  addEventListener('resize', onResize)
  addEventListener('orientationchange', onResize)
  visualViewport?.addEventListener('resize', onResize)
  visualViewport?.addEventListener('scroll', onResize)

  /** Whether the picture held the pointer as the phone opened: put away by a key, it is asked for again (#383). */
  let heldPointer = false
  const openPhone = (appId?: string) => {
    if (!opts.engaged() || opts.blocked()) return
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
    onResize()
    lastDriving = opts.driving()
    document.documentElement.classList.add('phone-open')
    panel.classList.add('open')
    panel.classList.toggle('driving-hand', lastDriving)
    syncMobileDriveDock()
    // Release pointer lock gently so user can click/tap the phone while WASD driving remains 100% live!
    if (typeof document !== 'undefined' && document.pointerLockElement) {
      try { document.exitPointerLock() } catch { /* ignore */ }
    }
    if (appId && apps.has(appId)) openApp(appId)
    else if (activeAppId && apps.has(activeAppId)) openApp(activeAppId)
    else {
      goHome()
      if (!wasOpen) (phoneFocusables(homeEl)[0] ?? gridEl.querySelector('button') ?? btnClose).focus({ preventScroll: true })
    }
    if (!wasOpen) {
      play('tap')
      opts.onOpenChange?.(true, lastDriving)
    }
  }

  const closePhone = (distance?: number) => {
    if (!isOpen) return
    if (distance !== undefined) panel.style.setProperty('--ph-stow', `${distance}px`)
    isOpen = false
    if (activeAppId) mounted.get(activeAppId)?.inst.onHide?.()
    panel.inert = true
    document.documentElement.classList.remove('phone-open', 'phone-drive-dock')
    delete document.documentElement.dataset.phoneDock
    panel.classList.remove('open', 'driving-hand')
    scrim.classList.remove('open')
    resetDrag()
    if (focusBefore?.isConnected && !panel.contains(focusBefore)) focusBefore.focus({ preventScroll: true })
    focusBefore = null
    play('tap')
    opts.onOpenChange?.(false, opts.driving())
  }

  const toggle = (appId?: string) => {
    if (isOpen) {
      if (appId && activeAppId !== appId) openApp(appId)
      else closePhone()
    } else {
      openPhone(appId)
    }
  }

  let drag: { id: number; start: number; y: number; at: number; speed: number; moved: boolean } | null = null
  let suppressHomeClick = false
  const resetDrag = () => {
    drag = null
    panel.classList.remove('dragging')
    scrim.classList.remove('dragging')
    panel.style.removeProperty('--ph-drag')
    scrim.style.removeProperty('--ph-scrim')
  }
  for (const handle of [statusBar, homeBar]) {
    handle.addEventListener('pointerdown', (e) => {
      if (!isOpen || drag || e.button !== 0) return
      const y = Number.parseFloat(getComputedStyle(panel).translate.split(' ')[1]) || 0
      // The drag is worked in the panel's own px: the pointer's screen px over the HUD zoom (#1184).
      const cy = e.clientY / hudZoom(panel)
      drag = { id: e.pointerId, start: cy - y, y: cy, at: e.timeStamp, speed: 0, moved: false }
      suppressHomeClick = false
      handle.setPointerCapture(e.pointerId)
      panel.style.setProperty('--ph-drag', `${y}px`)
      panel.classList.add('dragging')
      scrim.classList.add('dragging')
    })
    handle.addEventListener('pointermove', (e) => {
      if (!drag || drag.id !== e.pointerId) return
      const cy = e.clientY / hudZoom(panel)
      const raw = cy - drag.start
      const height = chassis.offsetHeight
      const y = raw >= 0 ? raw : rubberBand(raw, height)
      const dt = e.timeStamp - drag.at
      if (dt > 0) drag.speed = (cy - drag.y) / dt
      drag.y = cy
      drag.at = e.timeStamp
      drag.moved ||= Math.abs(raw) > 4
      panel.style.setProperty('--ph-drag', `${y}px`)
      scrim.style.setProperty('--ph-scrim', String(0.36 * Math.max(0, 1 - Math.max(0, y) / height)))
    })
    const release = (e: PointerEvent) => {
      if (!drag || drag.id !== e.pointerId) return
      const zoom = hudZoom(panel)
      const distance = e.clientY / zoom - drag.start
      const speed = e.timeStamp - drag.at < 85 ? drag.speed : 0
      const projected = projectMomentum(distance, speed, MOMENTUM_DECAY)
      suppressHomeClick = drag.moved
      if (e.type === 'pointerup' && drag.moved && distance > 4 && projected > Math.min(120, chassis.offsetHeight * 0.35)) {
        const offscreen = (innerHeight - panel.getBoundingClientRect().top) / zoom + distance + 16
        closePhone(offscreen)
      } else {
        resetDrag()
      }
    }
    handle.addEventListener('pointerup', release)
    handle.addEventListener('pointercancel', release)
    handle.addEventListener('lostpointercapture', release)
  }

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

  // Keyboard shortcuts: ArrowUp opens phone; when open, arrows/Tab/Enter/Backspace/Escape navigate all phone menus.
  // Non-blocking while driving so WASD / Space / Shift still drive smoothly in first-person!
  const onKeyDown = (e: KeyboardEvent) => {
    if (!opts.engaged() || opts.blocked()) return
    const target = e.target as HTMLElement | null
    const isRadioOrRange = target instanceof HTMLInputElement && (target.type === 'radio' || target.type === 'range')
    const isNativeTextOrSelect = target && (
      (target.tagName === 'INPUT' && !isRadioOrRange && !['button', 'submit', 'reset', 'checkbox'].includes((target as HTMLInputElement).type)) ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT' ||
      target.isContentEditable
    )
    if (isNativeTextOrSelect) {
      if (isOpen && e.code === 'Escape') {
        target.blur()
        e.preventDefault()
        e.stopImmediatePropagation()
      }
      return
    }
    if (!isOpen) return
    if (e.code === 'Escape') {
      e.preventDefault()
      e.stopImmediatePropagation()
      closePhone()
      return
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
      return
    }
    if (activeAppId) {
      const handled = mounted.get(activeAppId)?.inst.onKey?.(e.code)
      if (handled) {
        e.preventDefault()
        e.stopImmediatePropagation()
        return
      }
    }
    if (e.code === 'Backspace' && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault()
      e.stopImmediatePropagation()
      if (activeAppId) {
        play('tap')
        goHome()
      } else {
        const relock = heldPointer
        closePhone()
        if (relock) void Promise.resolve(document.querySelector<HTMLCanvasElement>('canvas')?.requestPointerLock()).catch(() => {})
      }
      return
    }
    if (!e.ctrlKey && !e.metaKey && !e.altKey) {
      if (e.code === 'ArrowUp') { e.preventDefault(); e.stopImmediatePropagation(); moveFocus('up'); return }
      if (e.code === 'ArrowDown') { e.preventDefault(); e.stopImmediatePropagation(); moveFocus('down'); return }
      if (e.code === 'ArrowLeft' && !isRadioOrRange) { e.preventDefault(); e.stopImmediatePropagation(); moveFocus('left'); return }
      if (e.code === 'ArrowRight' && !isRadioOrRange) { e.preventDefault(); e.stopImmediatePropagation(); moveFocus('right'); return }
    }
    if ((e.code === 'Enter' || e.code === 'NumpadEnter' || e.code === 'Space') && !isRadioOrRange) {
      const list = phoneFocusables(panel)
      const cur = document.activeElement instanceof HTMLElement ? document.activeElement : null
      if (!cur || !list.includes(cur)) {
        e.preventDefault()
        e.stopImmediatePropagation()
        if (list[0]) focusControl(list[0])
      }
    }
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
    const next = actions.codeOf('phone')
    if (next === boundPhoneCode) return
    unbindPhoneKey?.()
    unbindPhoneKey = null
    boundPhoneCode = next
    if (next) unbindPhoneKey = opts.input.always(next, onPhoneAlways) ?? null
  }
  syncPhoneBinding()
  addEventListener('keydown', onKeyDown, true)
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
    }
    if (!isOpen) return
    const drv = opts.driving()
    if (drv !== lastDriving) {
      lastDriving = drv
      panel.classList.toggle('driving-hand', drv)
      opts.onOpenChange?.(true, drv)
    }
    if (drv && isTouchViewport()) {
      syncMobileDriveDock()
      chassis.style.transform = ''
    } else {
      clearMobileDock()
      if (drv && opts.telemetry) {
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
      unsubPhoneActions()
      unbindPhoneKey?.()
      unbindPhoneKey = null
      removeEventListener('keydown', onKeyDown, true)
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
      id: 'radio', name: 'Radio', order: 30, accent: '#d47245', iconSvg: icon(RADIO_ICON),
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
