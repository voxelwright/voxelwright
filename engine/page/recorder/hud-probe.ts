// HUD layout and safe-area probe (#1686).
// Owns `window` resize/orientationchange listeners, the hidden safe-area CSS probe element, and deferred layout timers.
import type { HudRect, RecorderDeps, SafeInsets } from '../recorder.ts'
import {
  installHooksAtomic,
  listenHook,
  type EventTargetLike,
  type PushAnomalyFn,
  type RecorderProbe,
} from './shared.ts'

export const HUD_CONTROL_SELECTOR = [
  '#aim', '#hud', '#tools', '#card', '#where', '#minimap', '#ask-row', '#alpha-notice',
  '#realm .cue.on', '#realm .act :is(.use, .shoot, .reload, .aim, .up, .down, .walks, .toolkey)', '#realm .held',
  '#realm .fold', '#realm .sky', '#realm .egg-line',
  '[data-panel="summon"] button', '[data-panel="wand-take"] button',
  '[data-panel="living"] button', '[data-panel="drive-hud"]', '[data-panel="stunts"]',
  '[data-panel="radio-yt"]', '.police-hud .ph-wanted', '.police-hud .ph-health',
].join(', ')

/**
 * Effective HUD viewport size for safe-area and clip auditing.
 * In standalone iOS PWAs (`pwa.ts` `fitStandaloneHeight`), `--app-h` extends `#over` to the full physical
 * screen height while `window.innerHeight` remains one status bar shorter; use `--app-h` when it falls
 * within the standalone status-bar delta so bottom-anchored HUD controls aren't falsely flagged.
 */
export function effectiveHudViewport(
  innerW: number,
  innerH: number,
  appH?: string | number | null,
): [number, number] {
  const parsed = typeof appH === 'number' ? appH : typeof appH === 'string' ? parseFloat(appH) : NaN
  const h = Number.isFinite(parsed) && parsed > innerH + 1 && parsed < innerH + 140 ? parsed : innerH
  return [innerW, h]
}

/** Pure HUD layout audit: returns overlapping control pairs and viewport/safe-area violations. */
export function auditHudLayout(
  items: readonly HudRect[],
  viewport: readonly [number, number],
  safe: SafeInsets = { top: 0, right: 0, bottom: 0, left: 0 },
): {
  overlaps: { a: string; b: string; overlapPx: number; reticle: boolean; rectA: [number, number, number, number]; rectB: [number, number, number, number] }[]
  safeViolations: { element: string; edges: string[]; clippedOutside: boolean; rect: [number, number, number, number] }[]
} {
  const [vw, vh] = viewport
  const overlaps: { a: string; b: string; overlapPx: number; reticle: boolean; rectA: [number, number, number, number]; rectB: [number, number, number, number] }[] = []
  const safeViolations: { element: string; edges: string[]; clippedOutside: boolean; rect: [number, number, number, number] }[] = []
  const anyModal = items.some((it) => it.modal)

  for (let i = 0; i < items.length; i++) {
    const a = items[i]
    const w = a.right - a.left
    const h = a.bottom - a.top
    if (w < 1 || h < 1) continue

    if (!a.reticle) {
      const edges: string[] = []
      let clippedOutside = false
      if (a.left < -1.5) { edges.push('clip-left'); clippedOutside = true }
      else if (safe.left > 0 && a.left < safe.left - 1.5) edges.push('safe-left')
      if (a.top < -1.5) { edges.push('clip-top'); clippedOutside = true }
      else if (safe.top > 0 && a.top < safe.top - 1.5) edges.push('safe-top')
      if (a.right > vw + 1.5) { edges.push('clip-right'); clippedOutside = true }
      else if (safe.right > 0 && a.right > vw - safe.right + 1.5) edges.push('safe-right')
      if (a.bottom > vh + 1.5) { edges.push('clip-bottom'); clippedOutside = true }
      else if (safe.bottom > 0 && a.bottom > vh - safe.bottom + 1.5) edges.push('safe-bottom')
      if (edges.length) {
        safeViolations.push({
          element: a.name,
          edges,
          clippedOutside,
          rect: [Math.round(a.left), Math.round(a.top), Math.round(a.right), Math.round(a.bottom)],
        })
      }
    }

    for (let j = i + 1; j < items.length; j++) {
      const b = items[j]
      if (a.modal !== b.modal) continue
      if (anyModal && (a.reticle || b.reticle)) continue
      const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left)
      const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
      if (ox <= 0 || oy <= 0) continue
      const touchesReticle = Boolean(a.reticle || b.reticle)
      const area = ox * oy
      if (touchesReticle ? (ox >= 1 && oy >= 1) : (ox >= 4 && oy >= 4 && area > 16)) {
        overlaps.push({
          a: a.name,
          b: b.name,
          overlapPx: Math.round(area),
          reticle: touchesReticle,
          rectA: [Math.round(a.left), Math.round(a.top), Math.round(a.right), Math.round(a.bottom)],
          rectB: [Math.round(b.left), Math.round(b.top), Math.round(b.right), Math.round(b.bottom)],
        })
      }
    }
  }
  return { overlaps, safeViolations }
}

const labelHudElement = (el: Element): string => {
  if (el.id) return `#${el.id}`
  const panel = el.closest('[data-panel]')
  if (panel) {
    const pName = panel.getAttribute('data-panel')
    return el === panel ? `[data-panel="${pName}"]` : `[data-panel="${pName}"] ${el.tagName.toLowerCase()}`
  }
  const cls = [...el.classList].filter((c) => !c.startsWith('vx-')).slice(0, 2).join('.')
  return cls ? `.${cls}` : el.tagName.toLowerCase()
}

export interface HudProbeOptions {
  perf: RecorderDeps['perf']
  hudLayout?: RecorderDeps['hudLayout']
  isEnabled: () => boolean
  isActivePage: () => boolean
  playerCell: () => [number, number, number]
  pushAnomaly: PushAnomalyFn
  windowTarget?: EventTargetLike | null
}

export interface HudProbe extends RecorderProbe {
  scheduleCheck(): void
  checkNow(): void
  cancelPending(): void
  clear(): void
}

export function createHudProbe(opts: HudProbeOptions): HudProbe {
  let attached = false
  let cleanup: (() => void) | null = null
  let cachedSafeInsets: SafeInsets | null = null
  let safeProbeEl: HTMLDivElement | null = null
  let hudLayoutTimer: ReturnType<typeof setTimeout> | null = null
  let hudLayoutIdleId: number | null = null

  const invalidateSafeInsets = () => {
    cachedSafeInsets = null
  }

  const removeSafeProbeEl = () => {
    if (safeProbeEl) {
      try { safeProbeEl.remove() } catch { /* ignore detached DOM */ }
      safeProbeEl = null
    }
    cachedSafeInsets = null
  }

  const cancelPending = () => {
    if (hudLayoutTimer !== null) {
      clearTimeout(hudLayoutTimer)
      hudLayoutTimer = null
    }
    if (hudLayoutIdleId !== null) {
      const cic = (globalThis as { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback
      if (typeof cic === 'function') cic(hudLayoutIdleId)
      hudLayoutIdleId = null
    }
  }

  const readSafeInsets = (): SafeInsets => {
    if (cachedSafeInsets) return cachedSafeInsets
    if (typeof document === 'undefined' || !document.body) return { top: 0, right: 0, bottom: 0, left: 0 }
    if (!safeProbeEl || !safeProbeEl.isConnected) {
      safeProbeEl = document.createElement('div')
      safeProbeEl.setAttribute('aria-hidden', 'true')
      safeProbeEl.style.cssText = 'position:fixed;top:0;left:0;width:0;height:0;visibility:hidden;pointer-events:none;padding:env(safe-area-inset-top,0px) env(safe-area-inset-right,0px) env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px);'
      document.body.append(safeProbeEl)
    }
    const cs = getComputedStyle(safeProbeEl)
    cachedSafeInsets = {
      top: parseFloat(cs.paddingTop) || 0,
      right: parseFloat(cs.paddingRight) || 0,
      bottom: parseFloat(cs.paddingBottom) || 0,
      left: parseFloat(cs.paddingLeft) || 0,
    }
    return cachedSafeInsets
  }

  const checkNow = () => {
    const p = opts.perf()
    if (p.paused || p.resting || p.mapOpen || p.firstStill || (typeof document !== 'undefined' && document.documentElement.classList.contains('first'))) return
    let layout: { items: HudRect[]; viewport: [number, number]; safe: SafeInsets } | null = null
    if (opts.hudLayout) {
      layout = opts.hudLayout()
    } else if (typeof document !== 'undefined' && !document.hidden && typeof document.getElementById === 'function' && typeof document.querySelectorAll === 'function') {
      if (document.getElementById('ask')?.classList.contains('open')) return
      if (typeof window !== 'undefined') {
        if (Math.abs(window.scrollY || 0) > 4) return
        const vv = window.visualViewport
        if (vv && innerHeight > 0 && (vv.height < innerHeight * 0.8 || Math.abs(vv.offsetTop) > 4)) return
      }
      const appH = getComputedStyle(document.documentElement).getPropertyValue('--app-h')
        || document.documentElement.style?.getPropertyValue('--app-h')
      const [vw, vh] = effectiveHudViewport(innerWidth, innerHeight, appH)
      if (vw < 100 || vh < 100) return
      const safe = readSafeInsets()
      const els = [...document.querySelectorAll(HUD_CONTROL_SELECTOR)]
      const visible: Element[] = []
      const visibleRects: DOMRect[] = []
      for (const el of els) {
        if (el.closest('[hidden]')) continue
        const checkVis = (el as Element & { checkVisibility?: (opts?: { visibilityProperty?: boolean; opacityProperty?: boolean }) => boolean }).checkVisibility
        if (typeof checkVis === 'function') {
          if (!checkVis.call(el, { visibilityProperty: true, opacityProperty: true })) continue
        } else {
          const cs = getComputedStyle(el)
          if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) < 0.05) continue
        }
        const b = el.getBoundingClientRect()
        if (b.width <= 1 || b.height <= 1) continue
        visible.push(el)
        visibleRects.push(b)
      }
      const items: HudRect[] = []
      for (let i = 0; i < visible.length; i++) {
        const el = visible[i]
        let nested = false
        for (let j = 0; j < visible.length; j++) {
          if (i !== j && visible[j].contains(el)) { nested = true; break }
        }
        if (nested) continue
        const b = visibleRects[i]
        items.push({
          name: labelHudElement(el),
          left: b.left,
          top: b.top,
          right: b.right,
          bottom: b.bottom,
          reticle: el.id === 'aim',
          modal: el.matches('#realm .sky, #alpha-notice'),
        })
      }
      layout = { items, viewport: [vw, vh], safe }
    }
    if (!layout || !layout.items.length) return
    const { overlaps, safeViolations } = auditHudLayout(layout.items, layout.viewport, layout.safe)
    const center = opts.playerCell()
    for (const ov of overlaps) {
      const pairKey = ov.a < ov.b ? `${ov.a}:${ov.b}` : `${ov.b}:${ov.a}`
      opts.pushAnomaly(
        'hud_overlap',
        ov.reticle ? 'high' : 'medium',
        `HUD overlap: ${ov.a} collides with ${ov.b} (${ov.overlapPx} px²)`,
        { a: ov.a, b: ov.b, overlapPx: ov.overlapPx, reticle: ov.reticle, rectA: ov.rectA, rectB: ov.rectB, viewport: layout.viewport },
        center,
        `hud_overlap:${pairKey}`,
        10_000,
      )
    }
    for (const sv of safeViolations) {
      opts.pushAnomaly(
        'hud_safe_area',
        sv.clippedOutside ? 'high' : 'medium',
        `HUD safe-area violation: ${sv.element} (${sv.edges.join(', ')})`,
        { element: sv.element, edges: sv.edges, clippedOutside: sv.clippedOutside, rect: sv.rect, viewport: layout.viewport, safe: layout.safe },
        center,
        `hud_safe_area:${sv.element}:${sv.edges.join(',')}`,
        10_000,
      )
    }
  }

  return {
    name: 'hud',
    get attached() { return attached },

    attach() {
      if (attached) return
      const winObj: EventTargetLike | null = opts.windowTarget !== undefined
        ? opts.windowTarget
        : (typeof window !== 'undefined' ? window : null)
      const installers: (() => () => void)[] = []
      if (winObj && typeof winObj.addEventListener === 'function') {
        installers.push(() => listenHook(winObj, 'resize', invalidateSafeInsets))
        installers.push(() => listenHook(winObj, 'orientationchange', invalidateSafeInsets))
      }
      cleanup = installHooksAtomic(installers)
      attached = true
    },

    dispose() {
      cancelPending()
      removeSafeProbeEl()
      if (!attached && !cleanup) return
      const fn = cleanup
      cleanup = null
      attached = false
      fn?.()
    },

    scheduleCheck() {
      if (opts.hudLayout) {
        checkNow()
        return
      }
      if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return
      if (hudLayoutTimer !== null || hudLayoutIdleId !== null) return
      // Run the DOM `querySelectorAll` + `getBoundingClientRect` audit only during idle headroom so it
      // never forces a 5 ms synchronous layout reflow inside a 60 fps driving frame (#2855).
      const ric = (globalThis as { requestIdleCallback?: (cb: (d: { timeRemaining: () => number; didTimeout: boolean }) => void, opts?: { timeout: number }) => number }).requestIdleCallback
      if (typeof ric === 'function') {
        const scheduleIdle = () => {
          hudLayoutIdleId = ric((deadline) => {
            hudLayoutIdleId = null
            if (!attached || !opts.isEnabled() || !opts.isActivePage()) return
            if (!deadline.didTimeout && deadline.timeRemaining() < 8) {
              scheduleIdle()
              return
            }
            checkNow()
          }, { timeout: 4000 })
        }
        scheduleIdle()
        return
      }
      if (typeof setTimeout !== 'function') {
        checkNow()
        return
      }
      hudLayoutTimer = setTimeout(() => {
        hudLayoutTimer = null
        if (!attached || !opts.isEnabled() || !opts.isActivePage()) return
        checkNow()
      }, 0)
    },

    checkNow,
    cancelPending,

    clear() {
      cancelPending()
    },
  }
}
