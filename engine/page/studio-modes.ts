// Live in-engine Studio modes and transition visuals for the unified App Shell (#1367).
//
// Mounts `/studio` (VWS-01 Hub), `/studio/podium` (PODIUM-01), `/studio/audio` (AUDIO-03),
// `/studio/finish` (FF-03 Finish & Fittings), and `/studio/ui-kit` (Living Hardware UI Kit Workbench)
// inside one same-origin document with zero page reloads, zero SF world imports at module load time,
// and strict teardown via ModeScope.
//
// When deployed alongside the Studio Worker (`voxels.world/studio/*`), Hub, Finish, and UI Kit can
// adopt their published same-origin semantic HTML + module entry while wiring all navigation back
// through `shell.navigate()` and keeping the VWS-01 Map-Zoom Launch active. On local dev (`serve.mjs`)
// or offline, built-in hardware-crafted modes mount directly from the engine and kit primitives.
//
// Touches no DOM/window globals at import time; strictly erasable TypeScript so Node tests import it.
import {
  applyHardwareBuild,
  HARDWARE_BUILD_EVENT, HARDWARE_BUILD_KEY,
  HARDWARE_OPTIONS,
  HARDWARE_PRESETS,
  loadHardwareBuild,
  resolveHardwareBuild,
  saveHardwareBuild,
  SWITCH_SOUNDS,
} from '../kit/src/core/hardware-theme.js'
import {
  routeOf,
  type AppMode,
  type AppShell,
  type Destroyable,
  type ListenTarget,
  type ModeId,
  type ModeScope,
  type ShellStatus,
} from './app-shell.ts'
import type { KeyGate } from './key-gate.ts'

export { HARDWARE_BUILD_EVENT }
export const SF_MAP_URL = '/bay/map.bin?featured=1&police=1'

const esc = (t: string): string =>
  String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

// ── Transition visuals: VWS-01 Map-Zoom Launch & Sub-Studio Diagonal Split (#1367, ref 43) ──

export interface MapZoomOrigin {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
  readonly viewportWidth: number
  readonly viewportHeight: number
  readonly label: string
  readonly anchorX?: number
  readonly anchorZ?: number
  /** Optional snapshot data URL from the VWS-01 map canvas so the zoom carries the exact rendered map. */
  readonly snapshotUrl?: string | null
}

export interface MapZoomFrame {
  readonly active: boolean
  readonly phaseIndex: 0 | 1 | 2 | 3
  readonly phaseLabel: string
  readonly expand: number
  readonly zoom: number
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
  readonly borderRadius: number
  readonly beaconOpacity: number
}

const ZOOM_PHASES = [
  'LOCKING COORDINATES',
  'EXPANDING BAY SECTOR',
  'STREAMING SAN FRANCISCO',
  'HANDING CAMERA TO STREET',
] as const

/** Pure, deterministic geometry for the VWS-01 Map-Zoom Launch across discrete loading phases (0–100%). */
export function mapZoomState(
  percent: number,
  origin: MapZoomOrigin,
  returning = false,
): MapZoomFrame {
  const clamped = Math.max(0, Math.min(100, percent))
  const raw = returning ? 1 - clamped / 100 : clamped / 100
  // Smooth cubic ease for viewport expansion from the map bay rect to 100vw x 100vh.
  const expand = raw < 0.5 ? 4 * raw * raw * raw : 1 - Math.pow(-2 * raw + 2, 3) / 2
  // Discrete zoom curve across loading phases: 1x -> 1.6x -> 2.8x -> 4.6x into the saved SF anchor.
  const phaseIndex = (raw < 0.25 ? 0 : raw < 0.55 ? 1 : raw < 0.85 ? 2 : 3) as 0 | 1 | 2 | 3
  const zoom = 1 + 3.6 * Math.pow(raw, 1.35)
  const vw = Math.max(1, origin.viewportWidth)
  const vh = Math.max(1, origin.viewportHeight)
  const left = origin.left * (1 - expand)
  const top = origin.top * (1 - expand)
  const width = origin.width + (vw - origin.width) * expand
  const height = origin.height + (vh - origin.height) * expand
  const borderRadius = Math.max(0, 8 * (1 - expand))
  const beaconOpacity = raw > 0.88 ? Math.max(0, 1 - (raw - 0.88) / 0.12) : 1
  return {
    active: true,
    phaseIndex,
    phaseLabel: returning ? 'RETURNING TO VWS-01' : ZOOM_PHASES[phaseIndex],
    expand,
    zoom,
    left,
    top,
    width,
    height,
    borderRadius,
    beaconOpacity,
  }
}

export interface TransitionVisuals {
  /** Captures the live VWS-01 SF map bay rect & coordinates right before `Start` (`P`) navigates to `/`. */
  captureMapOrigin(origin: MapZoomOrigin): void
  /** Updates or clears the active transition overlay from the App Shell's `ShellStatus`. */
  update(status: ShellStatus): void
  /** Current kind of active transition visual (for diagnostics & headless tests). */
  activeKind(): 'none' | 'map-zoom' | 'diagonal-split'
  dispose(): void
}

export const TRANSITION_VISUALS_CSS = `
.vx-map-zoom {
  position: fixed;
  inset: 0;
  z-index: 2147482500;
  pointer-events: none;
  background: rgba(8, 12, 16, 0.86);
  transition: opacity 180ms ease-out;
}
.vx-map-zoom-frame {
  position: fixed;
  overflow: hidden;
  border: 2px solid #090c0e;
  background:
    repeating-linear-gradient(90deg, #638d9a24 0 1px, transparent 1px 32px),
    repeating-linear-gradient(#638d9a24 0 1px, transparent 1px 32px),
    radial-gradient(circle at 50% 50%, #16303d 0%, #0b161d 68%, #070d12 100%);
  box-shadow: inset 0 0 0 1px #afc3c34d, 0 16px 48px rgba(0, 0, 0, 0.72);
  will-change: left, top, width, height, border-radius;
}
.vx-map-zoom-img {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  transform-origin: 50% 50%;
  will-change: transform;
}
.vx-map-zoom-beacon {
  position: absolute;
  left: 50%;
  top: 50%;
  width: 12px;
  height: 12px;
  border-radius: 50%;
  transform: translate(-50%, -50%);
  background: #ffba8a;
  box-shadow: 0 0 0 2px #ff4726, 0 0 18px 8px #ff472699;
}
.vx-map-zoom-hud {
  position: absolute;
  left: max(18px, env(safe-area-inset-left));
  top: max(18px, env(safe-area-inset-top));
  display: inline-flex;
  align-items: center;
  gap: 10px;
  padding: 7px 12px;
  border-radius: 5px;
  background: rgba(11, 16, 20, 0.88);
  border: 1px solid rgba(255, 167, 134, 0.35);
  color: #ffa786;
  font: 600 11px/1.2 'JetBrains Mono', ui-monospace, monospace;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}
.vx-map-zoom-phase { color: #6ef7e6; }
.vx-diag-split {
  position: fixed;
  inset: 0;
  z-index: 2147482400;
  pointer-events: none;
  background: linear-gradient(125deg, #10141a 0%, #1a212b 48%, #ff4726 49.4%, #0c1015 50.6%, #0c1015 100%);
  opacity: 0.92;
  will-change: clip-path, opacity;
}
@media (prefers-reduced-motion: reduce) {
  .vx-map-zoom-img { transform: none !important; }
  .vx-diag-split { clip-path: none !important; opacity: 0.35; }
}
`

export function createTransitionVisuals(o: {
  doc: Pick<Document, 'createElement' | 'head' | 'body'>
  win: { innerWidth?: number; innerHeight?: number }
}): TransitionVisuals {
  let pendingOrigin: MapZoomOrigin | null = null
  let activeOrigin: MapZoomOrigin | null = null
  let kind: 'none' | 'map-zoom' | 'diagonal-split' = 'none'
  let el: HTMLElement | null = null
  let styled = false

  const ensureCss = () => {
    if (styled || !o.doc.head) return
    const style = o.doc.createElement('style')
    style.textContent = TRANSITION_VISUALS_CSS
    style.setAttribute('data-vx-transition-css', '')
    o.doc.head.append(style)
    styled = true
  }

  const clear = () => {
    el?.remove()
    el = null
    kind = 'none'
    activeOrigin = null
  }

  const defaultOrigin = (): MapZoomOrigin => {
    const vw = o.win.innerWidth || 1280
    const vh = o.win.innerHeight || 720
    return {
      left: Math.round(vw * 0.06),
      top: Math.round(vh * 0.14),
      width: Math.round(vw * 0.88),
      height: Math.round(Math.min(308, Math.max(190, vw * 0.16))),
      viewportWidth: vw,
      viewportHeight: vh,
      label: '37.800° N · 122.410° W · NORTH BEACH',
    }
  }

  return {
    captureMapOrigin(origin) {
      pendingOrigin = origin
    },
    activeKind: () => kind,
    update(status) {
      if (status.phase === 'idle' || status.to === null) {
        pendingOrigin = null
        clear()
        return
      }
      const isHubToGame = status.from === 'studio-hub' && status.to === 'game'
      const isSubStudioToGame =
        status.to === 'game' &&
        status.from !== null &&
        status.from !== 'game' &&
        status.from !== 'studio-hub'

      if (isHubToGame) {
        ensureCss()
        if (kind !== 'map-zoom' || !el) {
          clear()
          kind = 'map-zoom'
          activeOrigin = pendingOrigin ?? defaultOrigin()
          pendingOrigin = null
          const wrap = o.doc.createElement('div')
          wrap.className = 'vx-map-zoom'
          wrap.setAttribute('data-vx-transition', 'map-zoom')
          wrap.setAttribute('aria-hidden', 'true')
          const snap = activeOrigin.snapshotUrl
            ? `<img class="vx-map-zoom-img" src="${esc(activeOrigin.snapshotUrl)}" alt="">`
            : `<div class="vx-map-zoom-img"></div>`
          wrap.innerHTML = `<div class="vx-map-zoom-frame">${snap}<i class="vx-map-zoom-beacon"></i><div class="vx-map-zoom-hud"><span class="vx-map-zoom-phase"></span><span>${esc(activeOrigin.label)}</span></div></div>`
          o.doc.body?.append(wrap)
          el = wrap
        }
        const frame = mapZoomState(status.percent, activeOrigin!, status.phase === 'rolling-back')
        const box = el.querySelector<HTMLElement>('.vx-map-zoom-frame')
        const img = el.querySelector<HTMLElement>('.vx-map-zoom-img')
        const beacon = el.querySelector<HTMLElement>('.vx-map-zoom-beacon')
        const phaseEl = el.querySelector<HTMLElement>('.vx-map-zoom-phase')
        if (box) {
          box.style.left = `${frame.left.toFixed(1)}px`
          box.style.top = `${frame.top.toFixed(1)}px`
          box.style.width = `${frame.width.toFixed(1)}px`
          box.style.height = `${frame.height.toFixed(1)}px`
          box.style.borderRadius = `${frame.borderRadius.toFixed(1)}px`
        }
        if (img) img.style.transform = `scale(${frame.zoom.toFixed(3)})`
        if (beacon) beacon.style.opacity = frame.beaconOpacity.toFixed(2)
        if (phaseEl) phaseEl.textContent = frame.phaseLabel
        el.setAttribute('data-zoom-phase', String(frame.phaseIndex))
        return
      }

      if (isSubStudioToGame) {
        ensureCss()
        if (kind !== 'diagonal-split' || !el) {
          clear()
          kind = 'diagonal-split'
          const wipe = o.doc.createElement('div')
          wipe.className = 'vx-diag-split'
          wipe.setAttribute('data-vx-transition', 'diagonal-split')
          wipe.setAttribute('aria-hidden', 'true')
          o.doc.body?.append(wipe)
          el = wipe
        }
        const p = status.phase === 'rolling-back' ? 100 - status.percent : status.percent
        const edge = Math.max(0, Math.min(125, p * 1.25))
        el.style.clipPath = `polygon(0 0, ${edge.toFixed(1)}% 0, ${Math.max(0, edge - 24).toFixed(1)}% 100%, 0 100%)`
        return
      }

      clear()
    },
    dispose() {
      pendingOrigin = null
      clear()
    },
  }
}

// ── Shared styling for built-in in-engine Studio modes ──

export const STUDIO_MODES_CSS = `
.vx-studio-host {
  position: fixed;
  inset: 0;
  z-index: 2147482000;
  overflow: auto;
  overscroll-behavior: contain;
  background: var(--vx-craft-mat, #111316);
  color: var(--vx-craft-ink, #f2f4f8);
  font: 500 14px/1.4 'Space Grotesk', system-ui, -apple-system, sans-serif;
  touch-action: pan-y;
}
.vx-studio-host * { box-sizing: border-box; }
.vx-studio-mat {
  min-height: 100%;
  display: grid;
  align-items: center;
  padding: clamp(12px, 3vh, 42px) clamp(14px, 3vw, 56px);
  background: var(--vx-craft-mat, radial-gradient(circle at 50% 0%, #1d2228, #101317 75%));
}
.vx-studio-deck {
  width: min(100%, 104rem);
  margin-inline: auto;
  padding: clamp(8px, 1.6vw, 24px);
  border-radius: 10px;
  background: var(--vx-craft-case, linear-gradient(180deg, #2b2c30, #191a1d));
  box-shadow: inset 0 1px 0 var(--vx-craft-bevel, #ffffff28), inset 0 -3px 6px #0009, 0 12px 34px #000b;
}
.vx-studio-plate {
  border-radius: 6px;
  border: 1px solid #090a0c;
  background: var(--vx-craft-plate, linear-gradient(180deg, #2f3136, #1b1d21));
  box-shadow: inset 0 1px 0 var(--vx-craft-bevel, #ffffff1f), 0 2px 6px #0009;
  overflow: hidden;
}
.vx-studio-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 12px clamp(14px, 2vw, 28px);
  border-bottom: 1px solid #090a0c;
  box-shadow: 0 1px 0 var(--vx-craft-bevel, #ffffff14);
}
.vx-studio-brand {
  display: flex;
  align-items: center;
  gap: 10px;
}
.vx-studio-brand h1 {
  margin: 0;
  font: 700 clamp(1.05rem, 2vw, 1.65rem)/1.1 system-ui, sans-serif;
  letter-spacing: -0.02em;
}
.vx-studio-stamp {
  padding: 3px 7px;
  border-radius: 3px;
  background: #0b0d10;
  color: #ffb347;
  font: 600 10.5px/1.2 'JetBrains Mono', ui-monospace, monospace;
  letter-spacing: 0.08em;
}
.vx-studio-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
}
.vx-studio-toggle {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 36px;
  padding: 5px 11px;
  border: 1px solid #0a0b0d;
  border-radius: 999px;
  background: #171a1f;
  color: inherit;
  font: 600 12px/1 system-ui, sans-serif;
  cursor: pointer;
}
.vx-studio-toggle i {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: #36413c;
  box-shadow: inset 0 1px 2px #000b;
}
.vx-studio-toggle[aria-pressed="true"] i {
  background: #57db9d;
  box-shadow: 0 0 8px #57db9d99;
}
.vx-studio-dial {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font: 600 11.5px/1 'JetBrains Mono', ui-monospace, monospace;
}
.vx-studio-body {
  display: grid;
  gap: clamp(12px, 1.5vw, 22px);
  padding: clamp(12px, 1.6vw, 24px) clamp(14px, 2vw, 28px);
}
.vx-vws-hero {
  position: relative;
}
.vx-vws-map {
  position: relative;
  height: clamp(200px, 22vw, 320px);
  border: 2px solid #090c0e;
  border-radius: 8px;
  overflow: hidden;
  cursor: grab;
  background:
    repeating-linear-gradient(90deg, #638d9a24 0 1px, transparent 1px 32px),
    repeating-linear-gradient(#638d9a24 0 1px, transparent 1px 32px),
    #0c171d;
  box-shadow: inset 0 1px 6px #000d, 0 1px 0 #ffffff2a;
}
.vx-vws-map:active { cursor: grabbing; }
.vx-vws-map canvas { position: absolute; inset: 0; width: 100%; height: 100%; display: block; }
.vx-vws-map [data-map-gpu] { filter: grayscale(.72) sepia(.3) hue-rotate(150deg) saturate(1.55) brightness(.72); }
.vx-vws-beacon {
  position: absolute;
  width: 10px;
  height: 10px;
  border-radius: 50%;
  transform: translate(-50%, -50%);
  background: #ffba8a;
  box-shadow: 0 0 0 2px #ff4726, 0 0 12px 5px #ff472690;
  pointer-events: none;
  z-index: 2;
}
.vx-vws-coords {
  position: absolute;
  transform: translate(0, -50%);
  padding: 3px 6px;
  border-radius: 3px;
  background: rgba(15, 22, 27, 0.92);
  color: #ffa786;
  font: 600 11px/1.25 'JetBrains Mono', ui-monospace, monospace;
  text-transform: uppercase;
  white-space: nowrap;
  pointer-events: none;
  z-index: 2;
}
.vx-vws-coords[data-left] { transform: translate(-100%, -50%); }
.vx-vws-status {
  position: absolute;
  inset: 12px 12px auto;
  text-align: center;
  color: #d6e6eb;
  font: 500 12px/1.3 system-ui, sans-serif;
  pointer-events: none;
  z-index: 2;
}
.vx-vws-hero-bar {
  position: absolute;
  inset: auto 0 0;
  z-index: 3;
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(150px, 180px);
  align-items: end;
  gap: 12px;
  padding: 14px 16px;
  background: linear-gradient(transparent, rgba(8, 13, 18, 0.88) 65%);
  pointer-events: none;
}
.vx-vws-hero-bar > * { pointer-events: auto; }
.vx-vws-title {
  margin: 0;
  font: 800 clamp(1.2rem, 2.2vw, 1.85rem)/1.05 system-ui, sans-serif;
  color: #fff;
  letter-spacing: -0.02em;
}
.vx-vws-sub {
  margin: 4px 0 0;
  color: #dbe6ec;
  font: 500 13px/1.3 system-ui, sans-serif;
}
.vx-vws-bays {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: clamp(10px, 1.5vw, 20px);
}
.vx-vws-bay {
  display: grid;
  grid-template-rows: auto 1fr auto;
  gap: 10px;
  padding: clamp(12px, 1.4vw, 20px);
  border-radius: 8px;
  border: 1px solid #0d0e10;
  background: linear-gradient(145deg, #ffffff0a, #00000024), var(--vx-craft-plate, #23252a);
  box-shadow: inset 0 1px 0 var(--vx-craft-bevel, #ffffff1c);
}
.vx-vws-bay h2 { margin: 0; font: 700 1.05rem/1.2 system-ui, sans-serif; }
.vx-vws-bay p { margin: 4px 0 0; font: 450 0.88rem/1.35 system-ui, sans-serif; opacity: 0.86; }
.vx-vws-cavity {
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: minmax(0, 1fr);
  gap: 6px;
  padding: 3px;
  border-radius: 6px;
  background: #0d0e10;
  border: 1px solid #060709;
  box-shadow: inset 0 2px 4px #000c, 0 1px 0 #ffffff2a;
}
.vx-studio-key {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 44px;
  padding: 8px 14px;
  border: 0;
  border-radius: 4px;
  text-decoration: none;
  background: linear-gradient(165deg, #52555c, #2f3137 56%, #232429);
  color: #fff7ef;
  font: 640 0.9rem/1.1 system-ui, sans-serif;
  cursor: pointer;
  box-shadow: inset 0 1px 0 #ffffff4d, inset -2px -4px 0 #131416;
}
.vx-studio-key[data-vx-kind="main"] {
  background: linear-gradient(164deg, #ff8268, #ff4726 32%, #c72d14 98%);
  box-shadow: inset 0 1px 0 #ffffff5e, inset -2px -4px 0 #741b0d;
  font-weight: 700;
}
.vx-studio-key:active { transform: translateY(2px); }
.vx-studio-key kbd {
  position: absolute;
  left: 6px;
  top: 5px;
  font: 600 9.5px/1 'JetBrains Mono', ui-monospace, monospace;
  color: #fff7efbb;
  pointer-events: none;
}
.vx-studio-bezel {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 8px clamp(14px, 2vw, 28px) 14px;
  font: 700 12px/1 'JetBrains Mono', ui-monospace, monospace;
  opacity: 0.65;
}
.vx-studio-grid-2 {
  display: grid;
  grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr);
  gap: 16px;
}
.vx-studio-card {
  padding: 14px;
  border-radius: 8px;
  border: 1px solid #0d0e10;
  background: rgba(16, 19, 24, 0.72);
  display: grid;
  gap: 10px;
}
.vx-studio-swatches {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.vx-studio-chip {
  min-height: 36px;
  padding: 6px 10px;
  border-radius: 5px;
  border: 1px solid rgba(255, 255, 255, 0.16);
  background: #1b1f26;
  color: inherit;
  font: 600 12px/1.1 system-ui, sans-serif;
  cursor: pointer;
}
.vx-studio-chip[aria-pressed="true"] {
  border-color: #ff4726;
  background: #2f201d;
  box-shadow: 0 0 0 1px #ff4726;
}
.vx-studio-list {
  display: grid;
  gap: 6px;
  max-height: 46vh;
  overflow: auto;
}
.vx-studio-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 10px;
  border-radius: 6px;
  background: #11151b;
  border: 1px solid rgba(255, 255, 255, 0.08);
}
@media (pointer: coarse) {
  .vx-studio-key kbd { display: none; }
}
@media (max-width: 780px) {
  .vx-vws-bays, .vx-studio-grid-2 { grid-template-columns: 1fr; }
  .vx-vws-hero-bar { position: static; grid-template-columns: 1fr; background: none; padding: 10px 0 0; }
}
`

// ── Shared helpers ──

const styledDocs = new WeakSet<object>()
function ensureStudioCss(doc: Document): void {
  if (!doc.head || styledDocs.has(doc)) return
  if (typeof doc.head.querySelector === 'function' && doc.head.querySelector('style[data-vx-studio-modes-css]')) {
    styledDocs.add(doc)
    return
  }
  const style = doc.createElement('style')
  style.setAttribute('data-vx-studio-modes-css', '')
  style.textContent = STUDIO_MODES_CSS
  doc.head.append(style)
  styledDocs.add(doc)
}

function readStorage(win: Window): Storage | null {
  try { return win.localStorage } catch { return null }
}

function bindBuildSync(
  root: HTMLElement,
  win: Window,
  scope: ModeScope,
  onSync?: (build: ReturnType<typeof loadHardwareBuild>) => void,
): void {
  const storage = readStorage(win)
  const sync = () => {
    const build = loadHardwareBuild(storage ?? undefined)
    applyHardwareBuild(root, build)
    onSync?.(build)
  }
  sync()
  scope.listen(win as unknown as ListenTarget, 'storage', (e: StorageEvent) => {
    if (e.key === HARDWARE_BUILD_KEY || e.key === null) sync()
  })
  scope.listen(win as unknown as ListenTarget, HARDWARE_BUILD_EVENT, () => sync())
}

function isTextTarget(target: EventTarget | null): boolean {
  const el = target as { isContentEditable?: boolean; closest?(s: string): unknown } | null
  if (!el) return false
  if (el.isContentEditable) return true
  return Boolean(el.closest?.('input, select, textarea, [role="textbox"]'))
}

function scopePaths(lamp: number, contour: number, scan: number): string[] {
  const spread = contour / 100
  return Array.from({ length: 7 }, (_, row) => {
    const pts: string[] = []
    for (let x = 0; x <= 300; x += 6) {
      const t = x / 300
      const env = Math.sin(Math.PI * t) ** 2
      const phase = t * Math.PI * (4 + lamp) + scan * 0.8 + row * 0.18
      const y = 12 + row * 7 - env * (5 + 9 * spread) * Math.sin(phase)
      pts.push(`${x === 0 ? 'M' : 'L'}${x},${y.toFixed(1)}`)
    }
    return pts.join('')
  })
}

// ── Deployed same-origin Studio page adapter (voxels.world/studio/*) ──

interface DeployedMount {
  unmount(): void
}

async function tryMountDeployedStudio(o: {
  path: string
  expectedPage: 'hub' | 'finish' | 'ui-kit'
  doc: Document
  win: Window
  scope: ModeScope
  navigate: (path: string, mapOrigin?: MapZoomOrigin) => void
  fetchImpl?: typeof fetch
  importImpl?: (url: string) => Promise<{ mount?: (doc: Document, win: Window, opts: { signal: AbortSignal; navigate: (href: string) => void }) => void }>
}): Promise<DeployedMount | null> {
  const fetcher = o.fetchImpl ?? globalThis.fetch
  const Parser = (o.win as unknown as { DOMParser?: typeof DOMParser }).DOMParser ?? globalThis.DOMParser
  if (typeof fetcher !== 'function' || typeof Parser !== 'function') return null
  let res: Response
  try {
    res = await fetcher(o.path, { signal: o.scope.signal, headers: { 'X-VW-Studio-Page': '1' } })
  } catch {
    return null
  }
  if (!res.ok || o.scope.signal.aborted) return null
  const html = await res.text()
  if (o.scope.signal.aborted) return null
  const parsed = new Parser().parseFromString(html, 'text/html')
  if (parsed.body?.dataset?.studioPage !== o.expectedPage) return null
  const entry = parsed.querySelector('meta[data-studio-entry]')?.getAttribute('content')
  if (!entry || !entry.startsWith('/studio/')) return null

  const pageUrl = new URL(o.path, o.win.location.origin)
  const addedLinks: HTMLLinkElement[] = []
  const stylePromises: Promise<void>[] = []
  for (const link of parsed.querySelectorAll('link[data-studio-style]')) {
    const hrefAttr = link.getAttribute('href')
    if (!hrefAttr) continue
    const abs = new URL(hrefAttr, pageUrl).href
    const el = o.doc.createElement('link')
    el.rel = 'stylesheet'
    el.href = abs
    el.setAttribute('data-vx-shell-studio-style', '')
    stylePromises.push(new Promise<void>((resolve) => {
      el.onload = () => resolve()
      el.onerror = () => resolve()
    }))
    o.doc.head?.append(el)
    addedLinks.push(el)
  }

  const host = o.doc.createElement('div')
  host.className = `vx-studio-host ${parsed.body.className}`.trim()
  host.setAttribute('data-shell-mode', o.expectedPage === 'hub' ? 'studio-hub' : o.expectedPage)
  host.setAttribute('data-studio-page', o.expectedPage)
  host.setAttribute('data-vx-surface', 'hardware')
  if (parsed.body.hasAttribute('data-vx-look')) {
    host.setAttribute('data-vx-look', parsed.body.getAttribute('data-vx-look') || 'lit')
  }
  // importNode copies without consuming its source. Resolve images against the fetched
  // document before insertion, since pushState happens after the route mounts.
  for (const image of parsed.body.querySelectorAll('img[src]')) {
    image.setAttribute('src', new URL(image.getAttribute('src')!, pageUrl).href)
  }
  for (const child of parsed.body.childNodes) host.append(o.doc.importNode(child, true))
  ensureStudioCss(o.doc)

  const cleanupLinks = () => {
    for (const l of addedLinks) l.remove()
    addedLinks.length = 0
  }

  const loadMod = o.importImpl ?? ((url: string) => import(/* @vite-ignore */ url))
  let mod: { mount?: (doc: Document, win: Window, opts: { signal: AbortSignal; navigate: (href: string) => void }) => void }
  try {
    const [loaded] = await Promise.all([loadMod(new URL(entry, pageUrl).href), ...stylePromises])
    mod = loaded
  } catch {
    cleanupLinks()
    return null
  }
  if (o.scope.signal.aborted || typeof mod?.mount !== 'function') {
    cleanupLinks()
    return null
  }

  o.doc.body?.append(host)

  const captureFromHost = (): MapZoomOrigin | undefined => {
    if (o.expectedPage !== 'hub') return undefined
    const vp = host.querySelector<HTMLElement>('[data-map]')
    if (!vp) return undefined
    const r = vp.getBoundingClientRect()
    const coords = host.querySelector<HTMLElement>('[data-coordinates]')?.textContent?.trim() || 'SAN FRANCISCO'
    const c = vp.querySelector<HTMLCanvasElement>('[data-map-lite]')
    let snapshotUrl: string | null = null
    try { if (c && c.width > 0 && c.height > 0) snapshotUrl = c.toDataURL('image/png') } catch { snapshotUrl = null }
    return {
      left: r.left, top: r.top, width: r.width, height: r.height,
      viewportWidth: o.win.innerWidth || 1280, viewportHeight: o.win.innerHeight || 720,
      label: coords, snapshotUrl,
    }
  }

  const routeNav = (href: string) => {
    const u = new URL(href, o.win.location.origin)
    if (u.origin !== o.win.location.origin) { o.win.location.assign(u.href); return }
    const origin = u.pathname === '/' ? captureFromHost() : undefined
    o.navigate(u.pathname, origin)
  }

  o.scope.listen(host as unknown as ListenTarget, 'click', (e: MouseEvent) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    const a = (e.target as HTMLElement | null)?.closest?.('a[href]') as HTMLAnchorElement | null
    if (!a || a.target || a.hasAttribute('download')) return
    const u = new URL(a.href, o.win.location.origin)
    if (u.origin !== o.win.location.origin || u.hash) return
    e.preventDefault()
    routeNav(u.pathname)
  })

  // Create a document view scoped to `host` so the deployed module queries & mounts inside `host`.
  const scopedDoc = new Proxy(o.doc, {
    get(target, prop) {
      if (prop === 'body') return host
      if (prop === 'querySelector') return (s: string) => host.querySelector(s)
      if (prop === 'querySelectorAll') return (s: string) => host.querySelectorAll(s)
      const val = Reflect.get(target, prop, target)
      return typeof val === 'function' ? val.bind(target) : val
    },
  })
  try {
    mod.mount(scopedDoc, o.win, { signal: o.scope.signal, navigate: routeNav })
  } catch (error) {
    host.remove()
    cleanupLinks()
    throw error
  }

  return {
    unmount() {
      host.remove()
      cleanupLinks()
    },
  }
}

function bindFrameNavigation(frame: HTMLIFrameElement, scope: ModeScope, navigate: (path: string) => void) {
  scope.listen(frame as unknown as ListenTarget, 'load', () => {
    frame.contentDocument?.addEventListener('click', event => {
      if (event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      const link = (event.target as Element)?.closest?.<HTMLAnchorElement>('a[href]')
      if (!link || link.target || link.hasAttribute('download')) return
      const url = new URL(link.href)
      if (url.origin !== frame.ownerDocument.location.origin || url.search || url.hash ||
          !/^\/studio(?:\/(?:audio|finish|ui-kit|podium))?\/?$/.test(url.pathname)) return
      event.preventDefault()
      navigate(url.pathname)
    }, { signal: scope.signal })
  })
}

// ── Mode factories ──

export interface StudioModesOptions {
  doc: Document
  win: Window
  keys: KeyGate
  visuals: TransitionVisuals
  /** Optional shared WebGPU device (reused from the engine when warm, never recreated per mount). */
  getDevice?: () => GPUDevice | null
  /** Optional custom fetch (for headless tests). */
  fetchImpl?: typeof fetch
}

/** Creates the 5 live Studio mode factories for `installAppShell({ modes })`. */
export function createStudioModes(
  o: StudioModesOptions,
): Record<Exclude<ModeId, 'game'>, (shell: AppShell) => AppMode> {
  const go = (shell: AppShell, path: string, mapOrigin?: MapZoomOrigin) => {
    if (mapOrigin) o.visuals.captureMapOrigin(mapOrigin)
    void shell.navigate(path)
  }

  // 1. STUDIO HUB (VWS-01) — `/studio`
  const studioHub = (shell: AppShell): AppMode => {
    let host: HTMLElement | null = null
    let deployed: DeployedMount | null = null
    let mapGpu: Destroyable | null = null
    return {
      async mount(scope) {
        deployed = await tryMountDeployedStudio({
          path: '/studio/',
          expectedPage: 'hub',
          doc: o.doc,
          win: o.win,
          scope,
          navigate: (p, origin) => go(shell, p, origin),
          fetchImpl: o.fetchImpl,
        })
        if (deployed || scope.signal.aborted) return

        ensureStudioCss(o.doc)
        const storage = readStorage(o.win)
        const root = o.doc.createElement('section')
        root.className = 'vx-studio-host'
        root.setAttribute('data-shell-mode', 'studio-hub')
        root.setAttribute('data-studio-page', 'hub')
        root.setAttribute('data-vx-surface', 'hardware')
        root.innerHTML = `<div class="vx-studio-mat"><div class="vx-studio-deck"><div class="vx-studio-plate">
          <header class="vx-studio-head">
            <div class="vx-studio-brand"><h1>Studio</h1><span class="vx-studio-stamp">VWS-01</span></div>
            <div class="vx-studio-controls">
              <button class="vx-studio-toggle" type="button" data-gpu aria-pressed="false"><i></i><span>WebGPU</span></button>
              <button class="vx-studio-toggle" type="button" data-audio aria-pressed="true"><i></i><span>Audio</span></button>
              <label class="vx-studio-dial"><span>LIGHT</span><input type="range" min="0" max="100" value="80" data-light aria-label="Light brightness"></label>
            </div>
          </header>
          <div class="vx-studio-body">
            <section class="vx-vws-hero" aria-label="San Francisco">
              <div class="vx-vws-map" data-map role="region" tabindex="0" aria-label="San Francisco map">
                <canvas data-map-lite aria-hidden="true"></canvas>
                <canvas data-map-gpu aria-hidden="true" hidden></canvas>
                <i class="vx-vws-beacon" data-beacon aria-hidden="true" hidden></i>
                <span class="vx-vws-coords" data-coordinates hidden></span>
                <span class="vx-vws-status" role="status" data-map-status>Loading San Francisco map…</span>
              </div>
              <div class="vx-vws-hero-bar">
                <div>
                  <h2 class="vx-vws-title">voxels.world</h2>
                  <p class="vx-vws-sub">Open world sandbox in San Francisco with cars, guns, and fully destructible environment</p>
                </div>
                <div class="vx-vws-cavity">
                  <button class="vx-studio-key" type="button" data-shell-go="/" data-vx-kind="main" aria-keyshortcuts="P"><kbd aria-hidden="true">P</kbd><span>Start</span></button>
                </div>
              </div>
            </section>
            <div class="vx-vws-bays">
              <article class="vx-vws-bay">
                <div><h2>Car Podium</h2><p>Explore cars on a lit stage. Pick a model, repaint it, or change the lights.</p></div>
                <div class="vx-vws-cavity"><button class="vx-studio-key" type="button" data-shell-go="/studio/podium" aria-keyshortcuts="1"><kbd aria-hidden="true">1</kbd><span>Open the podium</span></button></div>
              </article>
              <article class="vx-vws-bay">
                <div><h2>Audio Studio</h2><p>Browse the game’s sounds, songs and radio stations. Listen to each one and see how it was made.</p></div>
                <div class="vx-vws-cavity"><button class="vx-studio-key" type="button" data-shell-go="/studio/audio" aria-keyshortcuts="2"><kbd aria-hidden="true">2</kbd><span>Open the audio studio</span></button></div>
              </article>
              <article class="vx-vws-bay">
                <div><h2>Finish &amp; Fittings</h2><p>Customize enclosures, keycaps, lighting and desk mats. Every studio follows your build.</p></div>
                <div class="vx-vws-cavity">
                  <button class="vx-studio-key" type="button" data-shell-go="/studio/finish" aria-keyshortcuts="3"><kbd aria-hidden="true">3</kbd><span>Customize hardware</span></button>
                  <button class="vx-studio-key" type="button" data-shell-go="/studio/ui-kit" aria-keyshortcuts="4"><kbd aria-hidden="true">4</kbd><span>UI Kit</span></button>
                </div>
              </article>
            </div>
          </div>
          <footer class="vx-studio-bezel"><span>STUDIO HUB · SAME-ORIGIN</span><span>VWS-01</span></footer>
        </div></div></div>`
        o.doc.body?.append(root)
        host = root

        const lightInput = root.querySelector<HTMLInputElement>('[data-light]')
        const gpuBtn = root.querySelector<HTMLButtonElement>('[data-gpu]')
        const audioBtn = root.querySelector<HTMLButtonElement>('[data-audio]')
        const mapEl = root.querySelector<HTMLElement>('[data-map]')
        const liteCanvas = root.querySelector<HTMLCanvasElement>('[data-map-lite]')
        const gpuCanvas = root.querySelector<HTMLCanvasElement>('[data-map-gpu]')
        const beaconEl = root.querySelector<HTMLElement>('[data-beacon]')
        const coordsEl = root.querySelector<HTMLElement>('[data-coordinates]')
        const statusEl = root.querySelector<HTMLElement>('[data-map-status]')

        bindBuildSync(root, o.win, scope, (build) => {
          if (lightInput) lightInput.value = String(Math.round(build.lightingBrightness * 100))
        })

        if (lightInput) {
          scope.listen(lightInput as unknown as ListenTarget, 'input', () => {
            const next = saveHardwareBuild({ ...loadHardwareBuild(storage ?? undefined), lightingBrightness: lightInput.valueAsNumber / 100 }, storage ?? undefined)
            applyHardwareBuild(root, next)
          })
        }

        let audioOn = storage?.getItem('vw.studioMuted') !== '1'
        let gpuWanted = Boolean((o.win.navigator as { gpu?: unknown } | undefined)?.gpu) && storage?.getItem('vw.studioLite') !== '1'
        if (audioBtn) {
          audioBtn.setAttribute('aria-pressed', String(audioOn))
          scope.listen(audioBtn as unknown as ListenTarget, 'click', () => {
            audioOn = !audioOn
            try { storage?.setItem('vw.studioMuted', audioOn ? '0' : '1') } catch { /* ignore */ }
            audioBtn.setAttribute('aria-pressed', String(audioOn))
          })
        }

        let anchor = { x: 0, z: 0, label: '37.800° N · 122.410° W · NORTH BEACH' }
        let mapData: { rw: number; rh: number; raster: Uint8Array; nEdges: number; edgeA: Uint32Array; edgeB: Uint32Array; edgeFlags: Uint8Array; nodes: Float32Array; x0: number; z0: number; spanX: number; spanZ: number; places: readonly { kind: string; name: string; x: number; z: number }[] } | null = null
        let zoom = 1
        let cx = 0
        let cz = 0
        let draw2d: ((canvas: HTMLCanvasElement, w: number, h: number, cam: { cx: number; cz: number; span: number }) => void) | null = null
        let mapGpuInst: { render(c: HTMLCanvasElement, w: number, h: number, cam: Record<string, unknown>): Float32Array | null; destroy(): void } | null = null
        let projectFn: ((vp: Float32Array, x: number, y: number, z: number, w: number, h: number) => readonly number[] | null) | null = null

        const span = () => {
          const w = mapEl?.clientWidth || 960
          const h = mapEl?.clientHeight || 240
          return zoom * Math.max(1550, (4000 * h) / Math.max(1, w))
        }
        const recenter = () => {
          const w = mapEl?.clientWidth || 960
          const h = mapEl?.clientHeight || 240
          zoom = 1
          cx = anchor.x - Math.min(900, span() * (w / Math.max(1, h)) * 0.22)
          cz = anchor.z - span() * 0.12
        }
        const drawMap = () => {
          if (!mapData || !mapEl || !liteCanvas || !gpuCanvas) return
          const w = mapEl.clientWidth || 960
          const h = mapEl.clientHeight || 240
          const dpr = Math.min(o.win.devicePixelRatio || 1, 2)
          const pw = Math.round(w * dpr)
          const ph = Math.round(h * dpr)
          const cam = {
            cx, cz, yaw: 0, tilt: 0, span: span(), style: 0, extrude: 0, targetOffsetY: 0,
            playerX: anchor.x, playerZ: anchor.z, routeAlong: 0, routeFadeLen: 0, time: 0,
            destActive: false, destX: 0, destZ: 0, night: 1,
          }
          let vp: Float32Array | null = null
          if (gpuWanted && mapGpuInst) {
            try { vp = mapGpuInst.render(gpuCanvas, pw, ph, cam) } catch { mapGpuInst = null }
          }
          gpuCanvas.hidden = !vp
          liteCanvas.hidden = Boolean(vp)
          if (!vp && draw2d) draw2d(liteCanvas, pw, ph, { cx, cz, span: cam.span })
          const at = vp && projectFn
            ? projectFn(vp, anchor.x, 0, anchor.z, w, h)
            : [w / 2 + ((anchor.x - cx) * h) / (2 * cam.span), h / 2 + ((anchor.z - cz) * h) / (2 * cam.span)] as const
          const visible = Boolean(at && at[0] >= 10 && at[0] <= w - 10 && at[1] >= 10 && at[1] <= h - 10)
          if (beaconEl) beaconEl.hidden = !visible
          if (coordsEl) coordsEl.hidden = !visible
          if (!visible || !at) return
          const [x, y] = at
          const left = x > w * 0.68
          if (beaconEl) { beaconEl.style.left = `${x}px`; beaconEl.style.top = `${y}px` }
          if (coordsEl) {
            coordsEl.toggleAttribute('data-left', left)
            coordsEl.style.left = `${x + (left ? -14 : 14)}px`
            coordsEl.style.top = `${y}px`
          }
        }

        if (gpuBtn) {
          gpuBtn.setAttribute('aria-pressed', String(gpuWanted))
          scope.listen(gpuBtn as unknown as ListenTarget, 'click', () => {
            gpuWanted = !gpuWanted
            try { storage?.setItem('vw.studioLite', gpuWanted ? '0' : '1') } catch { /* ignore */ }
            gpuBtn.setAttribute('aria-pressed', String(gpuWanted))
            drawMap()
          })
        }

        const captureMapOrigin = (): MapZoomOrigin => {
          const r = mapEl?.getBoundingClientRect?.() ?? { left: 48, top: 88, width: 960, height: 240 }
          let snapshotUrl: string | null = null
          try {
            if (liteCanvas && liteCanvas.width > 0 && liteCanvas.height > 0) snapshotUrl = liteCanvas.toDataURL('image/png')
          } catch { snapshotUrl = null }
          return {
            left: r.left,
            top: r.top,
            width: r.width,
            height: r.height,
            viewportWidth: o.win.innerWidth || 1280,
            viewportHeight: o.win.innerHeight || 720,
            label: anchor.label,
            anchorX: anchor.x,
            anchorZ: anchor.z,
            snapshotUrl,
          }
        }

        const startGame = () => go(shell, '/', captureMapOrigin())

        scope.listen(root as unknown as ListenTarget, 'click', (e: MouseEvent) => {
          const target = (e.target as HTMLElement | null)?.closest?.('[data-shell-go]') as HTMLElement | null
          const dest = target?.getAttribute('data-shell-go')
          if (!dest) return
          if (dest === '/') startGame()
          else go(shell, dest)
        })

        const shortcutMap: Record<string, string> = {
          p: '/',
          P: '/',
          '1': '/studio/podium',
          '2': '/studio/audio',
          '3': '/studio/finish',
          '4': '/studio/ui-kit',
        }
        scope.listen(o.keys, 'keydown', (e: KeyboardEvent) => {
          if (e.defaultPrevented || e.repeat || e.ctrlKey || e.metaKey || e.altKey || isTextTarget(e.target)) return
          const dest = shortcutMap[e.key]
          if (!dest) return
          e.preventDefault()
          if (dest === '/') startGame()
          else go(shell, dest)
        })

        // Interactive pan/zoom on the live SF map bay.
        if (mapEl) {
          let dragging = false
          let lastX = 0
          let lastY = 0
          const move = (dx: number, dy: number) => {
            if (!mapData) return
            const h = Math.max(1, mapEl.clientHeight || 240)
            const metres = (2 * span()) / h
            cx = Math.max(mapData.x0, Math.min(mapData.x0 + mapData.spanX, cx - dx * metres))
            cz = Math.max(mapData.z0, Math.min(mapData.z0 + mapData.spanZ, cz - dy * metres))
            drawMap()
          }
          scope.listen(mapEl as unknown as ListenTarget, 'pointerdown', (e: PointerEvent) => {
            if (e.button !== 0 || !mapData) return
            dragging = true
            lastX = e.clientX
            lastY = e.clientY
          })
          scope.listen(mapEl as unknown as ListenTarget, 'pointermove', (e: PointerEvent) => {
            if (!dragging) return
            move(e.clientX - lastX, e.clientY - lastY)
            lastX = e.clientX
            lastY = e.clientY
          })
          scope.listen(o.win as unknown as ListenTarget, 'pointerup', () => { dragging = false })
          scope.listen(mapEl as unknown as ListenTarget, 'wheel', (e: WheelEvent) => {
            if (!mapData || e.ctrlKey) return
            e.preventDefault()
            zoom = Math.max(0.18, Math.min(2.7, zoom * (e.deltaY > 0 ? 1.15 : 1 / 1.15)))
            drawMap()
          }, { passive: false })
          scope.listen(mapEl as unknown as ListenTarget, 'keydown', (e: KeyboardEvent) => {
            if (!mapData || e.altKey || e.ctrlKey || e.metaKey) return
            if (e.key === 'ArrowLeft') move(48, 0)
            else if (e.key === 'ArrowRight') move(-48, 0)
            else if (e.key === 'ArrowUp') move(0, 48)
            else if (e.key === 'ArrowDown') move(0, -48)
            else if (e.key === '+' || e.key === '=') { zoom = Math.max(0.18, zoom * 0.8); drawMap() }
            else if (e.key === '-') { zoom = Math.min(2.7, zoom * 1.25); drawMap() }
            else if (e.key === 'Home') { recenter(); drawMap() }
            else return
            e.preventDefault()
          })
        }

        // Load only the lightweight map binary (never SF city/world packs!) in the background.
        const fetcher = o.fetchImpl ?? globalThis.fetch
        if (typeof fetcher === 'function') {
          void (async () => {
            try {
              const res = await fetcher(SF_MAP_URL, { signal: scope.signal })
              if (!res.ok || scope.signal.aborted) {
                if (statusEl) statusEl.textContent = 'San Francisco map offline.'
                return
              }
              const buf = await res.arrayBuffer()
              if (scope.signal.aborted) return
              const [{ parseMap }, { parseSave, SAVE_KEY }, { latLon, place }] = await Promise.all([
                import('./nav-data.ts'),
                import('./save.ts'),
                import('../runtime/utm.ts'),
              ])
              if (scope.signal.aborted) return
              const parsed = parseMap(buf)
              if (!parsed?.nEdges || !parsed.rw || !parsed.rh) {
                if (statusEl) statusEl.textContent = 'San Francisco map unavailable.'
                return
              }
              mapData = parsed as unknown as typeof mapData
              // Resolve player's last saved SF location or North Beach default.
              const rawSave = storage?.getItem(SAVE_KEY) ?? null
              const parsedSave = parseSave(rawSave)
              const entry = parsedSave.kind === 'ok' ? parsedSave.blob.records.place : null
              const poseVal = entry && !('gone' in entry) ? (entry.value as { realm?: string; x?: number; z?: number } | null) : null
              const pose = poseVal && typeof poseVal.x === 'number' && typeof poseVal.z === 'number'
                ? { realm: poseVal.realm, x: poseVal.x, z: poseVal.z }
                : null
              const savedInBounds = Boolean(
                pose && pose.realm === 'sf' &&
                pose.x / 10 >= parsed.x0 && pose.x / 10 <= parsed.x0 + parsed.spanX &&
                pose.z / 10 >= parsed.z0 && pose.z / 10 <= parsed.z0 + parsed.spanZ,
              )
              const cells = savedInBounds && pose ? pose : place(37.800, -122.410)
              const ax = cells.x / 10
              const az = cells.z / 10
              const ll = latLon(cells.x, cells.z, '10n4250') ?? { lat: 37.8, lon: -122.41 }
              let hoodName = savedInBounds ? 'San Francisco' : 'North Beach'
              let nearest = 1200 ** 2
              if (savedInBounds) {
                for (const p of parsed.places) {
                  if (p.kind !== 'hood') continue
                  const d2 = (p.x - ax) ** 2 + (p.z - az) ** 2
                  if (d2 < nearest) { nearest = d2; hoodName = p.name }
                }
              }
              anchor = {
                x: ax,
                z: az,
                label: `${Math.abs(ll.lat).toFixed(3)}° ${ll.lat < 0 ? 'S' : 'N'} · ${Math.abs(ll.lon).toFixed(3)}° ${ll.lon < 0 ? 'W' : 'E'} · ${hoodName}`,
              }
              if (coordsEl) coordsEl.textContent = anchor.label
              if (statusEl) statusEl.textContent = ''

              // Prepare 2D lite renderer.
              if (typeof Path2D === 'function' && liteCanvas) {
                const terrain = o.doc.createElement('canvas')
                terrain.width = parsed.rw
                terrain.height = parsed.rh
                const ctx = terrain.getContext?.('2d')
                if (ctx) {
                  const pixels = ctx.createImageData(parsed.rw, parsed.rh)
                  const water = [10, 23, 31], shore = [28, 75, 94], park = [22, 42, 44], land = [22, 38, 49]
                  for (let i = 0; i < parsed.rw * parsed.rh; i++) {
                    const g = parsed.raster[i * 2] & 15
                    const el = parsed.raster[i * 2 + 1]
                    const tone = !g ? ((parsed.raster[i * 2] >> 4) <= 1 ? shore : water) : g === 2 ? park : land
                    const contour = g && i >= parsed.rw && Math.floor(el / 8) !== Math.floor(parsed.raster[(i - parsed.rw) * 2 + 1] / 8) ? 9 : 0
                    for (let c = 0; c < 3; c++) pixels.data[i * 4 + c] = tone[c] + contour
                    pixels.data[i * 4 + 3] = 255
                  }
                  ctx.putImageData(pixels, 0, 0)
                  const streets = new Path2D()
                  const highways = new Path2D()
                  for (let i = 0; i < parsed.nEdges; i++) {
                    const path = parsed.edgeFlags[i] & 12 ? highways : streets
                    const a = parsed.edgeA[i] * 2
                    const b = parsed.edgeB[i] * 2
                    path.moveTo(parsed.nodes[a], parsed.nodes[a + 1])
                    path.lineTo(parsed.nodes[b], parsed.nodes[b + 1])
                  }
                  draw2d = (canvas, pw, ph, cam) => {
                    if (canvas.width !== pw) canvas.width = pw
                    if (canvas.height !== ph) canvas.height = ph
                    const out = canvas.getContext?.('2d')
                    if (!out) return
                    const sc = ph / (2 * cam.span)
                    out.resetTransform()
                    out.fillStyle = '#0a171f'
                    out.fillRect(0, 0, pw, ph)
                    out.setTransform(sc, 0, 0, sc, pw / 2 - cam.cx * sc, ph / 2 - cam.cz * sc)
                    out.drawImage(terrain, parsed.x0, parsed.z0, parsed.spanX, parsed.spanZ)
                    out.strokeStyle = '#74b4ca90'; out.lineWidth = 0.78 / sc; out.stroke(streets)
                    out.strokeStyle = '#96d7e1b0'; out.lineWidth = 1.2 / sc; out.stroke(highways)
                  }
                }
              }

              // Optionally reuse shared WebGPU device for GPU street map (no second GPUDevice created).
              const sharedDev = o.getDevice?.()
              if (sharedDev && gpuWanted && (o.win.navigator as { gpu?: { getPreferredCanvasFormat(): GPUTextureFormat } }).gpu) {
                try {
                  const { MapGpu, projectMapPoint } = await import('./map-gpu.ts')
                  if (!scope.signal.aborted) {
                    projectFn = projectMapPoint
                    const g = new MapGpu(sharedDev, (o.win.navigator as unknown as { gpu: { getPreferredCanvasFormat(): GPUTextureFormat } }).gpu.getPreferredCanvasFormat())
                    g.setMap({ ...parsed, nBldgs: 0 })
                    mapGpu = scope.track({ destroy: () => g.destroy() })
                    mapGpuInst = g as unknown as typeof mapGpuInst
                    await g.warm()
                  }
                } catch { mapGpuInst = null }
              }
              recenter()
              drawMap()
            } catch {
              if (statusEl && !scope.signal.aborted) statusEl.textContent = 'San Francisco map unavailable.'
            }
          })()
        }
      },
      unmount() {
        deployed?.unmount()
        deployed = null
        host?.remove()
        host = null
        mapGpu?.destroy()
        mapGpu = null
      },
      disposeGpuResources() {
        mapGpu?.destroy()
        mapGpu = null
      },
    }
  }

  // 2. FINISH & FITTINGS (FF-03) — `/studio/finish`
  const finishMode = (shell: AppShell): AppMode => {
    let host: HTMLElement | null = null
    let deployed: DeployedMount | null = null
    return {
      async mount(scope) {
        deployed = await tryMountDeployedStudio({
          path: '/studio/finish/',
          expectedPage: 'finish',
          doc: o.doc,
          win: o.win,
          scope,
          navigate: (p) => go(shell, p),
          fetchImpl: o.fetchImpl,
        })
        if (deployed || scope.signal.aborted) return

        ensureStudioCss(o.doc)
        const storage = readStorage(o.win)
        let build = loadHardwareBuild(storage ?? undefined)
        let lamp = 0
        let scan = 0

        const root = o.doc.createElement('section')
        root.className = 'vx-studio-host'
        root.setAttribute('data-shell-mode', 'finish')
        root.setAttribute('data-studio-page', 'finish')
        root.setAttribute('data-vx-surface', 'hardware')
        const presetBtns = Object.entries(HARDWARE_PRESETS)
          .map(([id, p]) => `<button type="button" class="vx-studio-chip" data-preset="${esc(id)}" aria-pressed="false">${esc(p.name)}</button>`)
          .join('')
        const enclosureBtns = HARDWARE_OPTIONS.enclosure
          .map((id: string) => `<button type="button" class="vx-studio-chip" data-field="enclosure" value="${esc(id)}" aria-pressed="false">${esc(id.replaceAll('-', ' '))}</button>`)
          .join('')
        const soundOpts = Object.entries(SWITCH_SOUNDS)
          .map(([id, label]) => `<option value="${esc(id)}">${esc(label)}</option>`)
          .join('')

        root.innerHTML = `<div class="vx-studio-mat"><div class="vx-studio-deck"><div class="vx-studio-plate">
          <header class="vx-studio-head">
            <div class="vx-studio-brand">
              <button class="vx-studio-key" type="button" data-shell-go="/studio">‹ Studio</button>
              <h1>Finish &amp; Fittings</h1>
              <span class="vx-studio-stamp">FF-03</span>
            </div>
            <div class="vx-studio-controls">
              <button class="vx-studio-key" type="button" data-shell-go="/studio/ui-kit">UI Kit</button>
              <button class="vx-studio-key" type="button" data-shell-go="/" data-vx-kind="main" aria-keyshortcuts="P"><kbd aria-hidden="true">P</kbd><span>Start</span></button>
            </div>
          </header>
          <div class="vx-studio-body">
            <div class="vx-studio-swatches" role="group" aria-label="Quick builds">${presetBtns}</div>
            <div class="vx-studio-grid-2">
              <div class="vx-studio-card">
                <div style="display:flex;justify-content:space-between;align-items:center">
                  <strong>SIGNAL DESK · SD-01</strong>
                  <button class="vx-studio-chip" type="button" data-scan>Scan</button>
                </div>
                <svg viewBox="0 0 300 68" preserveAspectRatio="none" style="width:100%;height:120px;background:#090c0f;border-radius:6px;stroke:#70d2e0;fill:none;stroke-width:1.1" data-traces></svg>
                <label class="vx-studio-dial"><span>LIGHT</span><input type="range" min="0" max="100" value="80" data-light><output data-pct>80%</output></label>
              </div>
              <div class="vx-studio-card">
                <strong>ENCLOSURE</strong>
                <div class="vx-studio-swatches">${enclosureBtns}</div>
                <label style="display:grid;gap:4px"><span>SWITCH SOUND</span><select data-sound>${soundOpts}</select></label>
                <div style="display:flex;gap:8px;align-items:center">
                  <button class="vx-studio-key" type="button" data-apply data-vx-kind="main">Apply to workspace</button>
                  <output role="status" data-result></output>
                </div>
              </div>
            </div>
          </div>
          <footer class="vx-studio-bezel"><span>EVERY STUDIO AND MENU FOLLOWS YOUR BUILD</span><span>FF-03</span></footer>
        </div></div></div>`
        o.doc.body?.append(root)
        host = root

        const traces = root.querySelector('[data-traces]')
        const light = root.querySelector<HTMLInputElement>('[data-light]')
        const pct = root.querySelector('[data-pct]')
        const soundSel = root.querySelector<HTMLSelectElement>('[data-sound]')
        const resultEl = root.querySelector('[data-result]')

        const renderTraces = () => {
          if (!traces) return
          traces.innerHTML = scopePaths(lamp, 50, scan).map(d => `<path d="${d}"/>`).join('')
        }
        const syncUi = () => {
          applyHardwareBuild(root, build)
          const p = Math.round(build.lightingBrightness * 100)
          if (light) light.value = String(p)
          if (pct) pct.textContent = `${p}%`
          if (soundSel) soundSel.value = build.switchSound
          for (const btn of root.querySelectorAll?.<HTMLButtonElement>('[data-field="enclosure"]') ?? []) {
            btn.setAttribute('aria-pressed', String(btn.value === build.enclosure))
          }
          for (const btn of root.querySelectorAll?.<HTMLButtonElement>('[data-preset]') ?? []) {
            const preset = HARDWARE_PRESETS[btn.dataset.preset as keyof typeof HARDWARE_PRESETS]?.build
            const match = Boolean(preset && Object.entries(preset).every(([k, v]) => (build as Record<string, unknown>)[k] === v))
            btn.setAttribute('aria-pressed', String(match))
          }
        }
        syncUi()
        renderTraces()

        scope.listen(root as unknown as ListenTarget, 'click', (e: MouseEvent) => {
          const target = e.target as HTMLElement | null
          const nav = target?.closest?.('[data-shell-go]')?.getAttribute('data-shell-go')
          if (nav) { go(shell, nav); return }
          const presetId = target?.closest?.('[data-preset]')?.getAttribute('data-preset')
          if (presetId && Object.hasOwn(HARDWARE_PRESETS, presetId)) {
            build = resolveHardwareBuild({ ...build, ...HARDWARE_PRESETS[presetId as keyof typeof HARDWARE_PRESETS].build })
            syncUi()
            return
          }
          const fieldBtn = target?.closest?.('[data-field]') as HTMLButtonElement | null
          if (fieldBtn && fieldBtn.dataset.field) {
            build = resolveHardwareBuild({ ...build, [fieldBtn.dataset.field]: fieldBtn.value })
            syncUi()
            return
          }
          if (target?.closest?.('[data-scan]')) {
            scan++
            lamp = (lamp + 1) % 4
            renderTraces()
            return
          }
          if (target?.closest?.('[data-apply]')) {
            saveHardwareBuild(build, storage ?? undefined)
            if (resultEl) resultEl.textContent = 'Applied to workspace.'
            syncUi()
          }
        })
        if (light) {
          scope.listen(light as unknown as ListenTarget, 'input', () => {
            build = resolveHardwareBuild({ ...build, lightingBrightness: light.valueAsNumber / 100 })
            syncUi()
          })
        }
        if (soundSel) {
          scope.listen(soundSel as unknown as ListenTarget, 'change', () => {
            build = resolveHardwareBuild({ ...build, switchSound: soundSel.value })
            syncUi()
            void import('../kit/src/core/sound.js').then((m) => m.auditionSwitchSound?.(build.switchSound)).catch(() => {})
          })
        }
        scope.listen(o.keys, 'keydown', (e: KeyboardEvent) => {
          if (e.defaultPrevented || e.repeat || e.ctrlKey || e.metaKey || e.altKey || isTextTarget(e.target)) return
          if (e.key === 'p' || e.key === 'P') { e.preventDefault(); go(shell, '/') }
        })
      },
      unmount() {
        deployed?.unmount()
        deployed = null
        host?.remove()
        host = null
      },
      disposeGpuResources() {},
    }
  }

  // 3. LIVING HARDWARE UI KIT WORKBENCH — `/studio/ui-kit`
  const uiKitMode = (shell: AppShell): AppMode => {
    let host: HTMLElement | null = null
    let deployed: DeployedMount | null = null
    return {
      async mount(scope) {
        deployed = await tryMountDeployedStudio({
          path: '/studio/ui-kit',
          expectedPage: 'ui-kit',
          doc: o.doc,
          win: o.win,
          scope,
          navigate: (p) => go(shell, p),
          fetchImpl: o.fetchImpl,
        })
        if (deployed || scope.signal.aborted) return

        ensureStudioCss(o.doc)
        const root = o.doc.createElement('section')
        root.className = 'vx-studio-host'
        root.setAttribute('data-shell-mode', 'ui-kit')
        root.setAttribute('data-studio-page', 'ui-kit')
        root.setAttribute('data-vx-surface', 'hardware')
        const specimens = [
          ['keys', 'Keycaps & Hardware LEDs', 'Switches'],
          ['faders', 'Faders & Rotaries', 'Mixer'],
          ['gauges', 'N₂O Tachometer & Telemetry', 'Gauge'],
          ['paint', 'Curated Paint Matrix', 'Materials'],
          ['overlays', 'Overlays & Menus', 'Menus'],
          ['touch', 'Mobile Capacitive Glass', 'Touch'],
        ] as const
        root.innerHTML = `<div class="vx-studio-mat"><div class="vx-studio-deck"><div class="vx-studio-plate">
          <header class="vx-studio-head">
            <div class="vx-studio-brand">
              <button class="vx-studio-key" type="button" data-shell-go="/studio">‹ Studio</button>
              <h1>UI Kit</h1>
              <span class="vx-studio-stamp">HW-UI</span>
            </div>
            <div class="vx-studio-controls">
              <input type="search" data-search placeholder="Search components…" aria-label="Search components" style="padding:7px 10px;border-radius:5px;border:1px solid #333;background:#0e1217;color:#f2f4f8">
              <button class="vx-studio-key" type="button" data-shell-go="/studio/finish">Finish &amp; Fittings</button>
              <button class="vx-studio-key" type="button" data-shell-go="/" data-vx-kind="main" aria-keyshortcuts="P"><kbd aria-hidden="true">P</kbd><span>Start</span></button>
            </div>
          </header>
          <div class="vx-studio-body">
            <div class="vx-studio-swatches" data-cats>
              <button type="button" class="vx-studio-chip" data-cat="all" aria-pressed="true">All Components</button>
              ${specimens.map(([id, title]) => `<button type="button" class="vx-studio-chip" data-cat="${id}" aria-pressed="false">${esc(title)}</button>`).join('')}
            </div>
            <div class="vx-vws-bays" data-cards>
              ${specimens.map(([id, title, tag]) => `<article class="vx-vws-bay" data-card="${id}" data-label="${esc(title.toLowerCase())}">
                <div><h2>${esc(title)}</h2><p>${esc(tag)} specimen · live workspace build tokens</p></div>
              </article>`).join('')}
            </div>
          </div>
          <footer class="vx-studio-bezel"><span>LIVING HARDWARE UI KIT WORKBENCH</span><span>/studio/ui-kit</span></footer>
        </div></div></div>`
        o.doc.body?.append(root)
        host = root
        bindBuildSync(root, o.win, scope)

        let activeCat = 'all'
        const search = root.querySelector<HTMLInputElement>('[data-search]')
        const filterCards = () => {
          const q = (search?.value ?? '').trim().toLowerCase()
          for (const card of root.querySelectorAll?.<HTMLElement>('[data-card]') ?? []) {
            const catOk = activeCat === 'all' || card.dataset.card === activeCat
            const qOk = !q || (card.dataset.label ?? '').includes(q)
            card.hidden = !(catOk && qOk)
          }
        }
        scope.listen(root as unknown as ListenTarget, 'click', (e: MouseEvent) => {
          const target = e.target as HTMLElement | null
          const nav = target?.closest?.('[data-shell-go]')?.getAttribute('data-shell-go')
          if (nav) { go(shell, nav); return }
          const catBtn = target?.closest?.('[data-cat]') as HTMLButtonElement | null
          if (catBtn?.dataset.cat) {
            activeCat = catBtn.dataset.cat
            for (const b of root.querySelectorAll?.<HTMLButtonElement>('[data-cat]') ?? []) {
              b.setAttribute('aria-pressed', String(b === catBtn))
            }
            filterCards()
          }
        })
        if (search) scope.listen(search as unknown as ListenTarget, 'input', filterCards)
        scope.listen(o.keys, 'keydown', (e: KeyboardEvent) => {
          if (e.defaultPrevented || e.repeat || e.ctrlKey || e.metaKey || e.altKey || isTextTarget(e.target)) return
          if (e.key === 'p' || e.key === 'P') { e.preventDefault(); go(shell, '/') }
        })
      },
      unmount() {
        deployed?.unmount()
        deployed = null
        host?.remove()
        host = null
      },
      disposeGpuResources() {},
    }
  }

  // 4. CAR PODIUM (PODIUM-01) — `/studio/podium` (heavy pack; never resident alongside SF world)
  const podiumMode = (shell: AppShell): AppMode => {
    let host: HTMLElement | null = null
    let frameEl: HTMLIFrameElement | null = null
    let gpuRes: Destroyable | null = null
    return {
      async mount(scope) {
        ensureStudioCss(o.doc)
        const root = o.doc.createElement('section')
        root.className = 'vx-studio-host'
        root.setAttribute('data-shell-mode', 'podium')
        root.setAttribute('data-studio-page', 'podium')
        root.setAttribute('data-vx-surface', 'hardware')

        // Probe whether deployed `/studio/podium/build.json` exists on this origin.
        interface PodiumBuildInfo { carName?: string; cars?: { car: string; carName: string }[] }
        let buildInfo: PodiumBuildInfo | null = null
        const fetcher = o.fetchImpl ?? globalThis.fetch
        if (typeof fetcher === 'function') {
          try {
            const res = await fetcher('/studio/podium/build.json', { signal: scope.signal })
            if (res.ok) buildInfo = (await res.json()) as PodiumBuildInfo
          } catch { buildInfo = null }
        }
        if (scope.signal.aborted) return

        const cars: readonly { car: string; carName: string }[] = [
              { car: 'richter-k3', carName: 'Richter K3' },
              { car: 'hoshi-wrt', carName: 'Hoshi WRT' },
              { car: 'valor-duelist', carName: 'Valor Duelist' },
              { car: 'marconi-3', carName: 'Marconi 3' },
            ]

        root.innerHTML = buildInfo
          ? '<iframe data-podium-frame src="/studio/podium/" title="Car Podium" style="display:block;width:100%;height:100%;border:0"></iframe>'
          : `<div class="vx-studio-mat"><div class="vx-studio-deck"><div class="vx-studio-plate">
          <header class="vx-studio-head">
            <div class="vx-studio-brand">
              <button class="vx-studio-key" type="button" data-shell-go="/studio">‹ Studio</button>
              <h1>Car Podium</h1>
              <span class="vx-studio-stamp">PODIUM-01</span>
            </div>
            <div class="vx-studio-controls">
              <button class="vx-studio-key" type="button" data-shell-go="/studio/audio">Audio Studio</button>
              <button class="vx-studio-key" type="button" data-shell-go="/studio/finish">Finish &amp; Fittings</button>
              <button class="vx-studio-key" type="button" data-shell-go="/" data-vx-kind="main" aria-keyshortcuts="P"><kbd aria-hidden="true">P</kbd><span>Start</span></button>
            </div>
          </header>
          <div class="vx-studio-body">
            <div class="vx-studio-card">
              <div style="display:flex;justify-content:space-between;align-items:center">
                <strong>SHOWROOM STAGE</strong>
                <span class="vx-studio-stamp" data-podium-selected>${esc(cars[0].carName)}</span>
              </div>
              <div class="vx-studio-swatches" role="group" aria-label="Showroom models">
                ${cars.map((c, i) => `<button type="button" class="vx-studio-chip" data-car="${esc(c.carName)}" aria-pressed="${i === 0}">${esc(c.carName)}</button>`).join('')}
              </div>
            </div>
          </div>
          <footer class="vx-studio-bezel"><span>HEAVY PACK ISOLATED · SF WORLD RELEASED</span><span>PODIUM-01</span></footer>
        </div></div></div>`
        o.doc.body?.append(root)
        host = root
        frameEl = root.querySelector<HTMLIFrameElement>('[data-podium-frame]')
        if (frameEl) bindFrameNavigation(frameEl, scope, path => go(shell, path))
        bindBuildSync(root, o.win, scope)

        // Track an explicit lifecycle handle in the shell's GPU ledger so teardown verifies 0 leaked resources.
        gpuRes = scope.track({
          destroy() {
            if (frameEl) {
              try { frameEl.src = 'about:blank' } catch { /* ignore */ }
              frameEl.remove()
              frameEl = null
            }
          },
        })

        scope.listen(root as unknown as ListenTarget, 'click', (e: MouseEvent) => {
          const target = e.target as HTMLElement | null
          const nav = target?.closest?.('[data-shell-go]')?.getAttribute('data-shell-go')
          if (nav) { go(shell, nav); return }
          const carBtn = target?.closest?.('[data-car]') as HTMLButtonElement | null
          if (carBtn?.dataset.car) {
            for (const b of root.querySelectorAll?.<HTMLButtonElement>('[data-car]') ?? []) b.setAttribute('aria-pressed', String(b === carBtn))
            const label = root.querySelector('[data-podium-selected]')
            if (label) label.textContent = carBtn.dataset.car
          }
        })
        scope.listen(o.keys, 'keydown', (e: KeyboardEvent) => {
          if (e.defaultPrevented || e.repeat || e.ctrlKey || e.metaKey || e.altKey || isTextTarget(e.target)) return
          if (e.key === 'p' || e.key === 'P') { e.preventDefault(); go(shell, '/') }
        })
      },
      unmount() {
        gpuRes?.destroy()
        gpuRes = null
        host?.remove()
        host = null
      },
      disposeGpuResources() {
        gpuRes?.destroy()
        gpuRes = null
      },
    }
  }

  // 5. AUDIO STUDIO (AUDIO-03) — `/studio/audio`
  const audioMode = (shell: AppShell): AppMode => {
    let host: HTMLElement | null = null
    let player: HTMLAudioElement | null = null
    const stopAudio = () => {
      if (!player) return
      try { player.pause(); player.src = '' } catch { /* ignore */ }
      player = null
    }
    return {
      async mount(scope) {
        ensureStudioCss(o.doc)
        const root = o.doc.createElement('section')
        root.className = 'vx-studio-host'
        root.setAttribute('data-shell-mode', 'audio')
        root.setAttribute('data-studio-page', 'audio')
        root.setAttribute('data-vx-surface', 'hardware')
        // Only the published Audio-03 page has this snapshot. Keep the small
        // offline viewer for a game bundle with no Audio Studio mounted.
        if (o.doc.defaultView) {
          const fetchPage = o.fetchImpl ?? globalThis.fetch
          const page = await fetchPage('/studio/audio/_static/catalog.json', { method: 'HEAD', signal: scope.signal }).catch(() => null)
          if (scope.signal.aborted) return
          if (page?.ok && page.headers.get('content-type')?.includes('application/json')) {
            const frame = o.doc.createElement('iframe')
            frame.src = '/studio/audio/'
            frame.title = 'Audio Studio'
            frame.style.cssText = 'display:block;width:100%;height:100%;border:0'
            bindFrameNavigation(frame, scope, path => go(shell, path))
            // A separately deployed catalogue can outlive its embeddable page.
            // Even a frame blocked by the browser may fire load.
            const ready = await new Promise<boolean>(resolve => {
              const waiting = new AbortController()
              const done = (ok: boolean) => {
                clearTimeout(timeout)
                waiting.abort()
                resolve(ok)
              }
              const timeout = setTimeout(() => done(false), 15000)
              scope.signal.addEventListener('abort', () => done(false), { signal: waiting.signal })
              frame.addEventListener('error', () => done(false), { signal: waiting.signal })
              frame.addEventListener('load', () => done(!!frame.contentDocument?.querySelector('.audio03-chassis')), { signal: waiting.signal })
              root.append(frame)
              o.doc.body.append(root)
              host = root
            })
            if (ready) return
            frame.remove()
            if (scope.signal.aborted) { root.remove(); return }
          }
        }
        root.innerHTML = `<div class="vx-studio-mat"><div class="vx-studio-deck"><div class="vx-studio-plate">
          <header class="vx-studio-head">
            <div class="vx-studio-brand">
              <button class="vx-studio-key" type="button" data-shell-go="/studio">‹ Studio</button>
              <h1>Audio Studio</h1>
              <span class="vx-studio-stamp">AUDIO-03</span>
            </div>
            <div class="vx-studio-controls">
              <input type="search" data-search placeholder="Filter sounds &amp; tracks…" aria-label="Filter sounds" style="padding:7px 10px;border-radius:5px;border:1px solid #333;background:#0e1217;color:#f2f4f8">
              <button class="vx-studio-key" type="button" data-shell-go="/studio/podium">Car Podium</button>
              <button class="vx-studio-key" type="button" data-shell-go="/" data-vx-kind="main" aria-keyshortcuts="P"><kbd aria-hidden="true">P</kbd><span>Start</span></button>
            </div>
          </header>
          <div class="vx-studio-body">
            <div class="vx-studio-swatches" data-kinds>
              <button type="button" class="vx-studio-chip" data-kind="all" aria-pressed="true">All</button>
              <button type="button" class="vx-studio-chip" data-kind="sfx" aria-pressed="false">SFX</button>
              <button type="button" class="vx-studio-chip" data-kind="music" aria-pressed="false">Music</button>
              <button type="button" class="vx-studio-chip" data-kind="radio" aria-pressed="false">Radio</button>
            </div>
            <div class="vx-studio-list" data-audio-list role="region" aria-label="Audio library">
              <div class="vx-studio-row"><span>Loading Audio-03 library…</span></div>
            </div>
          </div>
          <footer class="vx-studio-bezel"><span data-audio-status>SAME-ORIGIN AUDIO LIBRARY</span><span>AUDIO-03</span></footer>
        </div></div></div>`
        o.doc.body?.append(root)
        host = root
        bindBuildSync(root, o.win, scope)

        interface AudioItem { id: string; title: string; kind: string; category?: string; files?: string[] }
        let items: AudioItem[] = []
        let activeKind = 'all'
        const listEl = root.querySelector('[data-audio-list]')
        const statusEl = root.querySelector('[data-audio-status]')
        const search = root.querySelector<HTMLInputElement>('[data-search]')

        const renderList = () => {
          if (!listEl) return
          const q = (search?.value ?? '').trim().toLowerCase()
          const shown = items.filter((it) => {
            if (activeKind !== 'all' && it.kind !== activeKind) return false
            if (q && !`${it.id} ${it.title} ${it.category ?? ''}`.toLowerCase().includes(q)) return false
            return true
          })
          if (!shown.length) {
            listEl.innerHTML = `<div class="vx-studio-row"><span>No audio items match.</span></div>`
            return
          }
          listEl.innerHTML = shown.slice(0, 60).map((it) => {
            const file = it.files?.[0]
            const playBtn = file
              ? `<button type="button" class="vx-studio-chip" data-play="${esc(`/studio/audio/audio/${file}`)}">Play</button>`
              : ''
            return `<div class="vx-studio-row"><div><strong>${esc(it.title || it.id)}</strong> <span class="vx-studio-stamp">${esc(it.kind.toUpperCase())}</span></div>${playBtn}</div>`
          }).join('')
        }

        scope.listen(root as unknown as ListenTarget, 'click', (e: MouseEvent) => {
          const target = e.target as HTMLElement | null
          const nav = target?.closest?.('[data-shell-go]')?.getAttribute('data-shell-go')
          if (nav) { go(shell, nav); return }
          const kindBtn = target?.closest?.('[data-kind]') as HTMLButtonElement | null
          if (kindBtn?.dataset.kind) {
            activeKind = kindBtn.dataset.kind
            for (const b of root.querySelectorAll?.<HTMLButtonElement>('[data-kind]') ?? []) b.setAttribute('aria-pressed', String(b === kindBtn))
            renderList()
            return
          }
          const playUrl = target?.closest?.('[data-play]')?.getAttribute('data-play')
          if (playUrl && typeof Audio === 'function') {
            stopAudio()
            player = new Audio(playUrl)
            void player.play().catch(() => {})
          }
        })
        if (search) scope.listen(search as unknown as ListenTarget, 'input', renderList)
        scope.listen(o.keys, 'keydown', (e: KeyboardEvent) => {
          if (e.defaultPrevented || e.repeat || e.ctrlKey || e.metaKey || e.altKey || isTextTarget(e.target)) return
          if (e.key === 'p' || e.key === 'P') { e.preventDefault(); go(shell, '/') }
        })

        // Fetch same-origin Audio Worker library (`/studio/audio/api/library`).
        const fetcher = o.fetchImpl ?? globalThis.fetch
        if (typeof fetcher === 'function') {
          void (async () => {
            try {
              const res = await fetcher('/studio/audio/api/library?kind=all', { signal: scope.signal })
              if (res.ok && !scope.signal.aborted) {
                const data = await res.json() as { items?: AudioItem[] }
                items = Array.isArray(data.items) ? data.items : []
                if (statusEl) statusEl.textContent = `${items.length} CUES · /studio/audio/api/library`
                renderList()
                return
              }
            } catch { /* offline / local engine server without audio worker */ }
            if (scope.signal.aborted) return
            items = [
              { id: 'radio/baydrive', title: 'Bay Drive FM · 98.5', kind: 'radio', category: 'station' },
              { id: 'music/town', title: 'San Francisco Day', kind: 'music', category: 'place' },
              { id: 'sfx/hit_brick', title: 'Brick Impact', kind: 'sfx', category: 'impact' },
            ]
            if (statusEl) statusEl.textContent = `${routeOf('audio').label} · LOCAL PREVIEW`
            renderList()
          })()
        }
      },
      unmount() {
        stopAudio()
        host?.remove()
        host = null
      },
      disposeGpuResources() {
        stopAudio()
      },
    }
  }

  return {
    'studio-hub': studioHub,
    finish: finishMode,
    'ui-kit': uiKitMode,
    podium: podiumMode,
    audio: audioMode,
  }
}
