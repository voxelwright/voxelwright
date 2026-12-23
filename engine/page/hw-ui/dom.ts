// Layer 2 of the hardware UI (#1360): the thin DOM adapter. Every screen is authored once as semantic HTML on a
// #1351 hardware root (`data-vx-surface="hardware"`), painted by the CSS fallback (hardware-craft.css,
// hardware-v2.css) with no script at all. Where the WebGPU pass runs, this adapter reads each part's layout rect and
// live state (pressed, selected, value, scroll) right before the frame is submitted, hands Layer 1 the primitive
// list, and sets `data-vx-gpu="1"` on the roots it draws so hardware-gpu.css strips the painted chrome and leaves the
// DOM's own text, inputs, focus and accessibility on top.
//
// A part is found by `data-vx-hw="<role>"` or, with none, by its #1351 craft class (`CRAFT_ROLES`), so a surface
// already marked up for the kit needs no change. `data-vx-hw="none"` leaves a part to the CSS. A software surface
// (`data-vx-surface="software"`: BayOS, the full-screen World Map) is never drawn, nor anything inside it, the same
// rule `applyHardwareBuild` keeps.
//
// A root opts in with `data-vx-gpu-ready` once its own chrome is known to step aside under hardware-gpu.css. The
// DOM sits over the canvas, so a root that keeps an opaque plate of its own (the settings console's case and
// `.esc-plate`) would hide every part the pass draws under it while the CSS strips those parts' paint.

import { HARDWARE_PRESETS, loadHardwareBuild } from '../../kit/src/core/hardware-theme.js'
import { HUD_SCALE_EVENT } from '../hud-shell.ts'
import { HW_FINISH, HW_FLAG, type HwFinish, type HwKind, type HwPrimitive } from './primitives.ts'
import { resolveBuild, type HwBuild } from './theme.ts'

/** The id feedback.ts gives its panel, a raised modal the pass stands aside for (mount.ts finds it once a frame). */
export const FEEDBACK_PANEL_ID = 'vw-feedback'

/** The attribute a hardware root sets to be drawn by the pass (see the note above). */
export const GPU_READY_ATTR = 'data-vx-gpu-ready'

/** `data-vx-hw` values and the primitive each draws. */
export const HW_ROLES: Readonly<Record<string, HwKind>> = Object.freeze({
  panel: 'panel',
  cavity: 'cavity',
  keycap: 'keycap',
  'groove-led': 'grooveLed',
  'pinhole-led': 'pinholeLed',
  knob: 'knob',
  toggle: 'metalToggle',
  fader: 'fader',
  roller: 'roller',
  'paint-chip': 'paintChip',
  aperture: 'aperture',
  'scene-window': 'sceneWindow',
  'touch-glass': 'touchGlass',
})

/**
 * Kit classes read as roles when a part has no `data-vx-hw`: the #1351 craft parts (hardware-craft.css), the UI v1
 * machined parts (hardware-v2.css) and the shared paint selector's swatches and keys. `led` is a groove or a pinhole
 * by its shape. The first match wins.
 */
export const CRAFT_ROLES: readonly (readonly [string, string])[] = Object.freeze([
  ['.vx-craft-plate', 'panel'],
  ['.vx-machined', 'panel'],
  ['.vx-plate', 'panel'],
  ['.vx-craft-module:not(dialog, dialog .vx-craft-module)', 'panel'],
  ['.vx-craft-key', 'keycap'],
  ['.vx-hw-key', 'keycap'],
  ['.paint-key', 'keycap'],
  ['.vx-key-socket', 'cavity'],
  ['.vx-key-bank', 'cavity'],
  ['.vx-craft-well:not(dialog .vx-craft-well)', 'cavity'],
  ['.vx-hw-key > .led', 'groove-led'],
  ['.vx-craft-led', 'led'],
  ['.vx-groove', 'groove-led'],
  ['.vx-led-pip', 'pinhole-led'],
  ['.vx-craft-knob', 'knob'],
  ['.vx-craft-toggle-slot', 'toggle'],
  ['.vx-slide-toggle', 'toggle'],
  ['.vx-craft-roller > .vx-craft-track', 'roller'],
  ['.vx-craft-range:not(.vx-craft-dial):not(.vx-craft-roller) > .vx-craft-track', 'fader'],
  ['.vx-fader', 'fader'],
  ['.vx-craft-aperture', 'aperture'],
  ['.vx-craft-display', 'aperture'],
  ['.vx-oled', 'aperture'],
  ['.vx-swatch', 'paint-chip'],
  ['.paint-swatch', 'paint-chip'],
  ['.vx-craft-octagon', 'touch-glass'],
] as const)

/** The kit's thumb key: a regular octagon with a lamp round its rim (hardware-octagon.css). */
const OCTAGON = '.vx-craft-octagon'
const KEY_SELECTOR = ['[data-vx-hw="keycap"]', ...CRAFT_ROLES.filter(([, role]) => role === 'keycap').map(([sel]) => sel)].join(', ')
/** A rack module and a well cut in one, drawn plain in the finish's own colours (HW_FLAG.rack). */
const RACK = '.vx-craft-module, .vx-craft-well'
const PART_SELECTOR = ['[data-vx-hw]', ...CRAFT_ROLES.map(([sel]) => sel)].join(', ')
const STATE_HOLDER = '[data-vx-hw="keycap"], .vx-craft-key, .vx-craft-row, .vx-craft-toggle, .vx-toggle, [aria-selected], [aria-pressed], [aria-checked], [aria-current]'
/**
 * Scrollers and wells whose box cuts what they hold. The shared paint selector scrolls its swatch grid
 * (`.paint-chips`, marked `data-paint-grid`) and its family keys (`.paint-families`) sideways inside the podium's
 * rail: a swatch scrolled out of view must not be drawn past the rail's edge. Any other ancestor whose computed
 * overflow clips is found by its style (`clipsOverflow`).
 */
export const CLIP_HOLDER = '[data-vx-hw-clip], [data-vx-hw="roller"], .vx-craft-aperture, .vx-scroll, .paint-chips, [data-paint-grid], .paint-grid, .paint-families'

/** Whether an element's computed overflow cuts its content on either axis. */
function clipsOverflow(el: Element, cache?: WeakMap<Element, boolean>, onRead?: () => void): boolean {
  if (cache?.has(el)) return cache.get(el)!
  if (typeof getComputedStyle !== 'function') return false
  onRead?.()
  const s = getComputedStyle(el)
  const clips = s.overflowX !== 'visible' || s.overflowY !== 'visible'
  cache?.set(el, clips)
  return clips
}

/** Every ancestor of a part, up to and including its root, that cuts it: the nearest first. */
export function clipChain(el: Element, root: Element, overflowCache?: WeakMap<Element, boolean>, onStyleRead?: () => void): Element[] {
  const chain: Element[] = []
  if (el === root || !root.contains(el)) return chain
  for (let a = el.parentElement; a; a = a.parentElement) {
    if (a.matches(CLIP_HOLDER) || clipsOverflow(a, overflowCache, onStyleRead)) chain.push(a)
    if (a === root) break
  }
  return chain
}

/**
 * The build a `?hw=<preset>` asks to preview (a `HARDWARE_PRESETS` id: `?hwui=1&hw=atomic-jade`), or null. A preview
 * is never saved: the stored `vw.hwBuild` stays the player's.
 */
export function hwPreviewBuild(search: string): HwBuild | null {
  let id: string | null = null
  try { id = new URLSearchParams(search).get('hw') } catch { id = null }
  if (!id || !Object.hasOwn(HARDWARE_PRESETS, id)) return null
  return resolveBuild((HARDWARE_PRESETS as Record<string, { build: unknown }>)[id].build)
}

/** The role of one element, or null when it is not a part (or opts out with `data-vx-hw="none"`). */
export function roleOf(el: Element, aspect = 1): HwKind | null {
  const named = el.getAttribute('data-vx-hw')
  if (named !== null) return HW_ROLES[named] ?? null
  for (const [sel, role] of CRAFT_ROLES) {
    if (!el.matches(sel)) continue
    if (role === 'led') return aspect > 2.5 || aspect < 0.4 ? 'grooveLed' : 'pinholeLed'
    return HW_ROLES[role] ?? null
  }
  return null
}

/** Inside a software surface (or is one): never drawn by the hardware pass. */
export function inSoftware(el: Element): boolean {
  return el.closest('[data-vx-surface="software"]') !== null
}

export interface HwGpuEnv {
  /** A device and its pass exist and have not failed or been lost. */
  webgpu: boolean
  /** `prefers-reduced-transparency: reduce`. */
  reducedTransparency: boolean
  /** `forced-colors: active`: the system's colours, which only the CSS honours. */
  forcedColors?: boolean
  /** The hardware UI switch (`hwUiSwitch`). */
  switchedOn: boolean
  /** The graphics tier asked for the least GPU work. */
  lowGpu?: boolean
}

/** Whether the WebGPU pass draws the hardware, and if not why: the CSS fallback is then what shows. */
export function hwGpuDecision(env: HwGpuEnv): { gpu: boolean; reason: string } {
  if (!env.switchedOn) return { gpu: false, reason: 'switched off' }
  if (!env.webgpu) return { gpu: false, reason: 'no WebGPU' }
  if (env.reducedTransparency) return { gpu: false, reason: 'reduced transparency' }
  if (env.forcedColors) return { gpu: false, reason: 'forced colors' }
  if (env.lowGpu) return { gpu: false, reason: 'low GPU tier' }
  return { gpu: true, reason: 'webgpu' }
}

/**
 * Explicit preview overrides the player's Lite preference and older per-device switch.
 */
export function hwUiSwitch(search: string, storage?: Pick<Storage, 'getItem'> | null): boolean {
  const asked = new URLSearchParams(search).get('hwui')
  if (asked === '1') return true
  if (asked === '0') return false
  try { return storage?.getItem('vw.studioLite') !== '1' && storage?.getItem('vw.hwui') !== '0' } catch { return false }
}

/** `#rrggbb` or `rgb(r, g, b)` to linear light; null when it is neither. */
export function cssColorToLinear(value: string | null | undefined): [number, number, number] | null {
  if (!value) return null
  const v = value.trim()
  let rgb: number[] | null = null
  const hex = /^#([0-9a-f]{6})$/i.exec(v)
  if (hex) { const n = parseInt(hex[1], 16); rgb = [(n >> 16) & 255, (n >> 8) & 255, n & 255] }
  const fn = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+)(%?))?/i.exec(v)
  // A transparent colour (a stripped swatch's background) is no paint.
  if (fn && fn[4] !== undefined && Number(fn[4]) === 0) return null
  if (!rgb && fn) rgb = [Number(fn[1]), Number(fn[2]), Number(fn[3])]
  if (!rgb || rgb.some(c => !Number.isFinite(c))) return null
  const lin = (c: number) => { const s = Math.min(255, Math.max(0, c)) / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4 }
  return [lin(rgb[0]), lin(rgb[1]), lin(rgb[2])]
}

const BUILD_ATTRS = ['enclosure', 'keycap-material', 'lighting-mode', 'lighting-color', 'lighting-brightness', 'hardware-finish', 'desk-mat'] as const

/** The build a root wears (the attributes `applyHardwareBuild` wrote), or a `?hw=` preview, or the saved one. */
export function buildOf(root: Element | null, search = typeof location === 'undefined' ? '' : location.search): HwBuild {
  if (!root || !root.hasAttribute('data-vx-enclosure')) return hwPreviewBuild(search) ?? loadHardwareBuild() as HwBuild
  const choices: Record<string, unknown> = {}
  for (const name of BUILD_ATTRS) {
    const value = root.getAttribute(`data-vx-${name}`)
    if (value === null) continue
    const key = name.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())
    choices[key] = key === 'lightingBrightness' ? Number(value) : value
  }
  return resolveBuild(choices)
}

/** A swatch's paint: `--paint` (the shared paint selector), `--vx-chip`, or its background colour. */
function chipColor(el: Element, style: CSSStyleDeclaration | null, onStyleRead?: () => void): [number, number, number] | null {
  const inner = el.querySelector('i')
  let innerStyle: CSSStyleDeclaration | null = null
  if (inner && typeof getComputedStyle === 'function') {
    onStyleRead?.()
    innerStyle = getComputedStyle(inner)
  }
  return cssColorToLinear(style?.getPropertyValue('--paint'))
    ?? cssColorToLinear(innerStyle?.getPropertyValue('--paint'))
    ?? cssColorToLinear(style?.getPropertyValue('--vx-chip'))
    ?? cssColorToLinear(style?.backgroundColor)
}

interface Part {
  el: Element
  root: Element
  kind: HwKind
  /** True when `.vx-craft-led` has no explicit `data-vx-hw` so its orientation can be refined when first measured non-zero. */
  dynamicLed: boolean
  stateEl: Element | null
  input: HTMLInputElement | null
  /** The nearest clip holder (a roller's scroller). */
  clipEl: Element | null
  /** Every ancestor up to the root that cuts the part, the nearest first. */
  clips: Element[]
  radius: number
  ring: boolean
  /** HW_FLAG.rack, and the screws a module holds itself with unless its page takes them out. */
  rack: number
  emitter: Element | null
  /** A toggle whose lamp is a part of its own: its collar carries none. */
  lamp: boolean
  chamfer: number
  depth: number | undefined
  color: [number, number, number] | null
  finish: HwFinish
  primary: boolean
  /** The moving cap inside a key; its running transition is the key's press. */
  cap: Element | null
  /** A lamp slot is milled below the cap. */
  slot: boolean
  vertical: boolean
  /** Cached layout rect & clip from the last layout pass (used by state-only updates). */
  lastRect: { x: number; y: number; w: number; h: number } | null
  lastRawRect: { x: number; y: number; w: number; h: number } | null
  lastClip: [number, number, number, number] | undefined
  lastEmitter: { vx: number; vy: number; upright: boolean } | null
}

const EMPTY: ReadonlySet<Element> = new Set()
const NO_PARTS: readonly Part[] = []

/** Whether a mutation's node list holds an element (not only text and comments). */
function hasElement(nodes: ArrayLike<Node>): boolean {
  for (let i = 0; i < nodes.length; i++) if ((nodes[i] as Node).nodeType !== 3 && (nodes[i] as Node).nodeType !== 8) return true
  return false
}

const num = (v: string | null | undefined) => {
  const n = v == null ? NaN : parseFloat(v)
  return Number.isFinite(n) ? n : 0
}

const ON_ATTRS = ['aria-selected', 'aria-pressed', 'aria-checked'] as const

function valueOf(part: Part, isOn: (el: Element | null) => boolean): number {
  const own = part.el.getAttribute('data-vx-value')
  if (own !== null) return num(own)
  const input = part.input
  if (input) {
    if (input.type === 'checkbox' || input.type === 'radio') return input.checked ? 1 : 0
    const lo = num(input.min), hi = input.max === '' ? 100 : num(input.max), v = num(input.value)
    return hi > lo ? (v - lo) / (hi - lo) : 0
  }
  const holder = part.el.closest('[aria-valuenow]')
  if (holder) {
    const lo = num(holder.getAttribute('aria-valuemin')), hi = num(holder.getAttribute('aria-valuemax') ?? '100'), v = num(holder.getAttribute('aria-valuenow'))
    return hi > lo ? (v - lo) / (hi - lo) : 0
  }
  if (part.kind === 'metalToggle') return isOn(part.stateEl) ? 1 : 0
  // A knob the page turns, with no range behind it.
  if (part.kind === 'knob') return num((part.el as HTMLElement).style?.getPropertyValue('--vx-craft-position'))
  if (part.kind === 'roller' && part.clipEl && 'scrollTop' in part.clipEl) {
    const s = part.clipEl as Element & { scrollTop: number; scrollHeight: number; clientHeight: number }
    const room = s.scrollHeight - s.clientHeight
    return room > 0 ? s.scrollTop / room : 0
  }
  return 0
}

function ledOf(part: Part, isOn: (el: Element | null) => boolean): number {
  const own = part.el.getAttribute('data-vx-led')
  if (own === null && (part.el.hasAttribute('data-on') || part.el.hasAttribute('data-lit'))) return 1
  if (own === null && part.kind === 'cavity') return 0
  if (own === 'on') return 1
  if (own === 'off') return 0
  if (own !== null) return Math.min(1, Math.max(0, num(own)))
  return isOn(part.stateEl ?? part.el) ? 1 : 0
}

function pressOf(part: Part): number {
  if (part.kind === 'touchGlass') return part.el.matches(':active') || part.el.parentElement?.matches('.hud-down, :active') || part.el.getAttribute('data-vx-press') === '1' ? 1 : 0
  if (part.kind !== 'keycap') return 0
  if (isDisabled(part.el)) return 0
  return part.el.matches(':active') || part.el.getAttribute('data-vx-press') === '1' ? 1 : 0
}

const isDisabled = (el: Element) => el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true'

export interface HwAdapterStats {
  readonly computedStyleReads: number
  readonly layoutReads: number
  readonly syncCalls: number
  readonly cacheHits: number
}

export interface HwAdapter {
  /** Measures dirty parts (or returns retained primitives on steady frames) and returns this frame's list (reused between calls). */
  sync(overlayRoot?: Element | null): HwPrimitive[]
  /** Explicitly marks structure, layout, or state dirty. */
  invalidate(what?: 'all' | 'layout' | 'state'): void
  /** Counters for verifying zero steady-state `getComputedStyle` / rect scraping (#1493). */
  stats(): HwAdapterStats
  /** The build of the first drawn root. */
  build(): HwBuild
  /** Marks (or unmarks) the drawn roots with `data-vx-gpu="1"`; off on every root otherwise. */
  setActive(on: boolean): void
  /** CSS px to target px, as of the last `sync`. */
  scale(): number
  destroy(): void
}

export interface HwAdapterOptions {
  /** The canvas the pass draws into; rects are mapped through its box and its drawing-buffer size. */
  canvas: HTMLCanvasElement
  doc?: Document
  /** An isolated Studio instrument owns only its own fittings, even when hosted inside the game. */
  instrument?: HTMLElement
}

const STRUCTURE_ATTRS = new Set([
  'data-vx-hw', 'data-vx-surface', GPU_READY_ATTR, 'data-vx-color', 'data-vx-kind',
  'data-vx-chamfer', 'data-vx-depth', 'data-vx-paint-finish', 'data-vx-zone',
  'data-vx-ring', 'data-vx-hw-clip', 'aria-orientation',
])
/** Attributes whose mutation can alter roles, radii, colors, chamfers, or overflow clip chains. */
const STYLE_STRUCTURE_ATTRS = new Set(['class', 'style'])
const LAYOUT_ATTRS = new Set(['hidden', 'open', 'data-open', 'data-vx-modal-open'])
const STATE_ATTRS = new Set([
  'aria-selected', 'aria-pressed', 'aria-checked', 'aria-current', 'aria-valuenow',
  'data-on', 'data-lit', 'disabled', 'aria-disabled', 'data-vx-led', 'data-vx-value', 'data-vx-press',
  'data-vx-flush', 'data-vx-low', 'data-vx-wings', 'data-vx-mounted', 'data-vx-rails', 'data-vx-glass',
])

export function createHwUiAdapter({ canvas, doc = canvas.ownerDocument, instrument }: HwAdapterOptions): HwAdapter {
  /** Each root's parts, read when a layout pass first finds the root visible: a closed panel costs no reads (#1880). */
  let rootParts = new Map<Element, Part[]>()
  let roots: Element[] = []
  let visibleParts: Part[] = []
  let structureDirty = true
  /** The roots or their parts changed since the size observer was last told what to watch. */
  let targetsStale = true
  let layoutDirty = true
  let stateDirty = true
  /** Per-element active CSS transition counts; disconnected elements are pruned on `sync()` so removed nodes never jam the cache. */
  const activeTransitions = new Map<Element, number>()
  let lastScale = 1
  let lastCanvasW = -1
  let lastCanvasH = -1
  let lastOverlayRoot: Element | null | undefined = undefined
  let computedStyleReads = 0
  let layoutReads = 0
  let syncCalls = 0
  let cacheHits = 0

  const out: HwPrimitive[] = []
  const pool: HwPrimitive[] = []
  /** Roots that put at least one part in this frame's list, and roots with a part the canvas does not wholly hold. */
  const drawnRoots = new Set<Element>()
  const partialRoots = new Set<Element>()
  /** Roots wearing `data-vx-gpu` now. */
  let markedRoots = new Set<Element>()
  /** A swatch's last readable paint: once its chrome is stripped, its computed background is transparent. */
  const lastColor = new WeakMap<Element, [number, number, number]>()
  /** Cached overflow clipping checks per element; replaced on `collect()` when styles/classes/structure change (#1493). */
  let overflowCache = new WeakMap<Element, boolean>()
  const noteStyleRead = () => { computedStyleReads++ }
  /** A state holder's own checkbox or radio, asked for once per `collect()`: held keys refresh state many times a second. */
  let checkCache = new WeakMap<Element, HTMLInputElement | null>()
  const isOn = (el: Element | null): boolean => {
    if (!el) return false
    if (el.classList?.contains('is-on')) return true
    for (const a of ON_ATTRS) if (el.getAttribute(a) === 'true') return true
    const current = el.getAttribute('aria-current')
    if (current !== null && current !== 'false') return true
    let input = checkCache.get(el)
    if (input === undefined) {
      input = el.querySelector?.('input[type="checkbox"], input[type="radio"]') as HTMLInputElement | null ?? null
      checkCache.set(el, input)
    }
    return input?.checked === true
  }

  const hasObservers = typeof MutationObserver === 'function' && typeof ResizeObserver === 'function'

  const touchesHardware = (node: Node | null): boolean => {
    if (!node || typeof (node as Element).matches !== 'function') return false
    const el = node as Element
    if (instrument) return el === instrument || instrument.contains(el) || el.contains(instrument)
    if (el.closest?.('[data-vx-surface="software"]')) return false
    if (el.closest?.('[data-vx-surface="hardware"]')) return true
    for (let i = 0; i < roots.length; i++) if (el.contains(roots[i])) return true
    return false
  }

  const nodeHasHardware = (node: Node): boolean => {
    if (typeof (node as Element).matches !== 'function') return false
    const el = node as Element
    if (el.matches('[data-vx-surface="hardware"]') || el.matches(PART_SELECTOR)) return true
    return Boolean(el.querySelector?.('[data-vx-surface="hardware"], [data-vx-hw]'))
  }

  const observeRoot = instrument ?? doc.documentElement ?? doc.body
  // Retained dirty-invalidation (#1493): ignore mutations outside hardware roots so per-frame HUD text/class
  // updates never trigger `collect()` or `getComputedStyle`.
  const observer = typeof MutationObserver === 'undefined' || !observeRoot ? null : new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === 'characterData') {
        if (touchesHardware(r.target.parentNode)) {
          layoutDirty = true
        }
        continue
      }
      if (r.type === 'childList') {
        // `textContent =` swaps one text node for another: the words may move the layout, the parts stay as they are,
        // so a counter in a panel does not cost a re-scan of every root each time it ticks (#1880).
        if (!hasElement(r.addedNodes) && !hasElement(r.removedNodes)) {
          if (!layoutDirty && touchesHardware(r.target)) layoutDirty = true
          continue
        }
        if (touchesHardware(r.target)) {
          structureDirty = true; layoutDirty = true; stateDirty = true
          return
        }
        for (const n of r.addedNodes) {
          if (nodeHasHardware(n)) { structureDirty = true; layoutDirty = true; stateDirty = true; return }
        }
        for (const n of r.removedNodes) {
          if (nodeHasHardware(n)) { structureDirty = true; layoutDirty = true; stateDirty = true; return }
        }
        continue
      }
      const attr = r.attributeName
      if (!attr) continue
      // A write of the value already there (`hidden = true` on a hidden key, `classList.add` of a worn class) changes
      // nothing: it costs no ancestor walk and no layout pass.
      if (r.oldValue !== null && r.oldValue !== undefined && r.oldValue === ((r.target as Element).getAttribute?.(attr) ?? null)) continue
      if (STRUCTURE_ATTRS.has(attr)) {
        if (attr === 'data-vx-surface' || attr === GPU_READY_ATTR || attr === 'data-vx-hw' || touchesHardware(r.target)) {
          structureDirty = true; layoutDirty = true; stateDirty = true
          return
        }
        continue
      }
      const isDocRoot = !instrument && r.target === doc.documentElement
      if (!isDocRoot && !touchesHardware(r.target)) continue
      if (STYLE_STRUCTURE_ATTRS.has(attr)) {
        // Class or inline-style changes on hardware nodes/ancestors can alter roles, radii, colors, or clip chains.
        structureDirty = true
        layoutDirty = true
        stateDirty = true
        return
      }
      if (LAYOUT_ATTRS.has(attr)) {
        layoutDirty = true
        stateDirty = true
      } else if (STATE_ATTRS.has(attr)) {
        stateDirty = true
      }
    }
  })
  observer?.observe(observeRoot, {
    subtree: true, childList: true, attributes: true, attributeOldValue: true, characterData: true,
    attributeFilter: [...STRUCTURE_ATTRS, ...STYLE_STRUCTURE_ATTRS, ...LAYOUT_ATTRS, ...STATE_ATTRS],
  })

  const observedResize = new Set<Element>()
  const resizeObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
    layoutDirty = true
  })
  const syncResizeTargets = () => {
    targetsStale = false
    if (!resizeObserver) return
    const next = new Set<Element>()
    next.add(canvas)
    for (const r of roots) next.add(r)
    for (const list of rootParts.values()) for (const p of list) {
      next.add(p.el)
      for (const c of p.clips) next.add(c)
    }
    for (const el of observedResize) {
      if (!next.has(el)) { resizeObserver.unobserve(el); observedResize.delete(el) }
    }
    for (const el of next) {
      if (!observedResize.has(el)) { resizeObserver.observe(el); observedResize.add(el) }
    }
  }

  const onScroll = () => { layoutDirty = true }
  const onResize = () => { layoutDirty = true }
  const onStateEvent = () => { stateDirty = true }
  const finePointer = doc.defaultView?.matchMedia?.('(hover: hover) and (pointer: fine)')
  const onHover = (e: Event) => { if ((e.target as Element | null)?.closest?.(KEY_SELECTOR)) stateDirty = true }
  const onTransitionStart = (e: Event) => {
    const target = e.target as Element | null
    if (target && typeof target.matches === 'function' && touchesHardware(target)) {
      activeTransitions.set(target, (activeTransitions.get(target) ?? 0) + 1)
      layoutDirty = true
    }
  }
  const onTransitionEnd = (e: Event) => {
    const target = e.target as Element | null
    if (target && activeTransitions.has(target)) {
      const next = (activeTransitions.get(target) ?? 1) - 1
      if (next <= 0) activeTransitions.delete(target)
      else activeTransitions.set(target, next)
      layoutDirty = true
    }
  }
  const hasActiveTransitions = (): boolean => {
    if (activeTransitions.size === 0) return false
    for (const el of activeTransitions.keys()) {
      if (el.isConnected === false) activeTransitions.delete(el)
    }
    return activeTransitions.size > 0
  }
  const win = doc.defaultView
  const eventTarget = instrument ?? doc
  const hasEvents = typeof (eventTarget as EventTarget | undefined)?.addEventListener === 'function'
  if (hasEvents) {
    eventTarget.addEventListener('scroll', onScroll, { capture: true, passive: true })
    eventTarget.addEventListener('pointerdown', onStateEvent, { capture: true, passive: true })
    eventTarget.addEventListener('pointerup', onStateEvent, { capture: true, passive: true })
    eventTarget.addEventListener('pointercancel', onStateEvent, { capture: true, passive: true })
    eventTarget.addEventListener('pointerover', onHover, { capture: true, passive: true })
    eventTarget.addEventListener('pointerout', onHover, { capture: true, passive: true })
    eventTarget.addEventListener('input', onStateEvent, { capture: true, passive: true })
    eventTarget.addEventListener('change', onStateEvent, { capture: true, passive: true })
    eventTarget.addEventListener('keydown', onStateEvent, { capture: true, passive: true })
    eventTarget.addEventListener('keyup', onStateEvent, { capture: true, passive: true })
    eventTarget.addEventListener('transitionrun', onTransitionStart, { capture: true, passive: true })
    eventTarget.addEventListener('transitionend', onTransitionEnd, { capture: true, passive: true })
    eventTarget.addEventListener('transitioncancel', onTransitionEnd, { capture: true, passive: true })
  }
  win?.addEventListener?.('resize', onResize, { passive: true })
  win?.addEventListener?.(HUD_SCALE_EVENT, onResize, { passive: true })

  const colorOf = (el: Element, kind: HwKind, style: CSSStyleDeclaration | null) => {
    const zone = el.hasAttribute('data-vx-zone') ? style?.getPropertyValue('--vx-craft-light') : null
    const touch = kind === 'touchGlass' ? el.parentElement?.getAttribute('data-act') ?? el.getAttribute('data-touch') : null
    const accent = touch === 'gas' ? '#2ee578' : touch === 'brake' || touch === 'radio' ? '#ff4726' : touch === 'boost' ? '#4be8ff' : null
    const lamp = el.matches(OCTAGON) ? style?.getPropertyValue('--vx-lamp') : null
    const rack = el.matches(RACK) ? style?.getPropertyValue(kind === 'panel' ? '--vx-craft-tile' : '--vx-craft-well') : null
    // A cap moulded in its own colour (hardware-key.css `[data-cap]`).
    const cap = kind === 'keycap' && el.hasAttribute('data-cap') ? style?.getPropertyValue('--cap') : null
    const found = cssColorToLinear(zone ?? el.getAttribute('data-vx-color') ?? cap ?? accent ?? lamp ?? rack) ?? (kind === 'paintChip' ? chipColor(el, style, noteStyleRead) : null)
    if (found) lastColor.set(el, found)
    return found ?? lastColor.get(el) ?? null
  }

  const collect = () => {
    structureDirty = false
    targetsStale = true
    overflowCache = new WeakMap<Element, boolean>()
    checkCache = new WeakMap<Element, HTMLInputElement | null>()
    rootParts = new Map()
    visibleParts = []
    roots = instrument ? [instrument] : [...doc.querySelectorAll('[data-vx-surface="hardware"]')].filter(r => r.hasAttribute(GPU_READY_ATTR) && !inSoftware(r))
    layoutDirty = true
    stateDirty = true
  }

  const collectRoot = (root: Element): Part[] => {
    const parts: Part[] = []
    const candidates = [root, ...root.querySelectorAll(PART_SELECTOR)]
    for (const el of candidates) {
      if (inSoftware(el)) continue
      if (instrument && el.closest('[data-vx-instrument]') !== instrument) continue
      if (!el.matches(PART_SELECTOR)) continue
      // A fader draws the lamps in its slot itself, under its cap.
      if (el.parentElement?.matches('.vx-craft-segments')) continue
      // A part belongs to its nearest hardware root.
      if (!instrument && el.closest('[data-vx-surface="hardware"]') !== root && el !== root) continue
      layoutReads++
      const r = el.getBoundingClientRect()
      const kind = roleOf(el, r.height > 0 ? r.width / r.height : 1)
      if (!kind) continue
      let style: CSSStyleDeclaration | null = null
      if (typeof getComputedStyle === 'function') {
        computedStyleReads++
        style = getComputedStyle(el)
      }
      let rack = 0
      if ((kind === 'panel' || kind === 'cavity') && el.getAttribute('data-vx-hw') === null && el.matches(RACK)) {
        rack = HW_FLAG.rack
        if (kind === 'panel' && style) {
          computedStyleReads++
          if (getComputedStyle(el, '::before').content !== 'none') rack |= HW_FLAG.mounted
        }
      }
      const clips = clipChain(el, root, overflowCache, noteStyleRead)
      const dynamicLed = el.getAttribute('data-vx-hw') === null && el.matches('.vx-craft-led')
      parts.push({
        el, root, kind, dynamicLed,
        stateEl: el.closest(STATE_HOLDER),
        input: el.closest('.pod-fader, .vx-craft-range, .vx-craft-toggle, label')?.querySelector('input') ?? (el.querySelector('input') as HTMLInputElement | null),
        clipEl: clips.find(c => c.matches(CLIP_HOLDER)) ?? null,
        clips,
        radius: num(style?.borderTopLeftRadius),
        ring: el.hasAttribute('data-vx-ring') || el.matches(OCTAGON),
        rack,
        emitter: kind === 'keycap' ? el.querySelector('[data-vx-hw="groove-led"], .vx-craft-led, .vx-groove, .led') : null,
        lamp: kind === 'metalToggle' && el.querySelector('.vx-craft-led, .vx-led-pip') !== null,
        // `.vx-machined` keeps its chamfer in `--_c` (hardware-v2.css).
        chamfer: el.getAttribute('data-vx-chamfer') === 'octagon' || el.matches(OCTAGON) ? -1 : num(el.getAttribute('data-vx-chamfer') ?? style?.getPropertyValue(kind === 'touchGlass' ? '--lens-c' : '--_c')),
        // `.vx-hw-key` moves its whole box when pressed, legend and all, so its cap has only the rest of the travel left.
        depth: el.hasAttribute('data-vx-depth') ? num(el.getAttribute('data-vx-depth')) : kind === 'keycap' && !el.matches('.vx-craft-key') ? 1.5
          : rack && num(style?.getPropertyValue('--vx-depth')) || undefined,
        cap: kind === 'keycap' ? el.querySelector('.vx-craft-cap') : null,
        slot: kind === 'keycap' && num(style?.paddingBottom) >= 8 && el.querySelector('.vx-craft-led') !== null,
        color: colorOf(el, kind, style),
        finish: (HW_FINISH as readonly string[]).includes(el.getAttribute('data-vx-paint-finish') ?? '') ? el.getAttribute('data-vx-paint-finish') as HwFinish : 'gloss',
        primary: el.getAttribute('data-vx-kind') === 'main',
        vertical: el.getAttribute('aria-orientation') === 'vertical' || el.closest('[aria-orientation="vertical"]') !== null
          || Boolean(el.closest('label')?.querySelector('input[aria-orientation="vertical"]')),
        lastRect: null,
        lastRawRect: null,
        lastClip: undefined,
        lastEmitter: null,
      })
    }
    return parts
  }

  /** While the CSS moves the cap, how far down it is now: the drawn cap and its DOM legend travel as one. */
  const travelOf = (part: Part): number | null => {
    if (!part.cap || !activeTransitions.has(part.cap)) return null
    noteStyleRead()
    const style = getComputedStyle(part.cap), rise = num(style.getPropertyValue('--vx-craft-rise'))
    return rise > 0 ? Math.min(1, Math.max(0, num(style.translate?.split(' ')[1]) / rise)) : null
  }

  const fillState = (part: Part, p: HwPrimitive, measureEmitter: boolean) => {
    p.press = travelOf(part) ?? pressOf(part)
    p.value = valueOf(part, isOn)
    p.led = ledOf(part, isOn)
    p.color = part.color ?? undefined
    p.finish = part.finish
    const on = isOn(part.stateEl ?? part.el)
    // The focused HTML control owns its outline, including forced colours.
    // A second additive halo here washes the edge of a clear cap to white.
    p.flags = (part.primary ? HW_FLAG.primary : 0) | (on ? HW_FLAG.active : 0) | (part.vertical ? HW_FLAG.vertical : 0)
      | (part.ring ? HW_FLAG.ring : 0) | (part.lamp ? HW_FLAG.emitter : 0)
    // the native control is disabled, or a link stands there with nowhere to go
    if (part.input?.disabled || (part.kind === 'touchGlass' && part.el.getAttribute('aria-disabled') === 'true')) p.flags |= HW_FLAG.disabled
    p.flags |= part.rack
    if (part.el.hasAttribute('data-vx-flush')) p.flags |= HW_FLAG.flush
    if (part.el.hasAttribute('data-vx-glass')) p.flags |= HW_FLAG.glass
    if (part.el.hasAttribute('data-vx-low')) p.flags |= HW_FLAG.low
    if (part.kind === 'keycap') {
      if (part.slot) p.flags |= HW_FLAG.slot
      if (isDisabled(part.el)) p.flags |= HW_FLAG.disabled
      else if (finePointer?.matches && part.el.matches(':hover')) p.flags |= HW_FLAG.hover
    }
    if (part.el.hasAttribute('data-vx-wings')) p.flags |= HW_FLAG.wings
    if (part.el.hasAttribute('data-vx-mounted')) p.flags |= HW_FLAG.mounted
    if (part.el.hasAttribute('data-vx-rails')) p.flags |= HW_FLAG.rails
    // A lamp may move to the bottom of the same key on a phone. Clear cached emitter geometry on layout passes
    // (even when the LED is off) so relighting later measures the updated position once without steady-frame reads.
    p.emitterY = 0
    if (measureEmitter) part.lastEmitter = null
    if (part.emitter && p.led > 0) {
      const tint = cssColorToLinear(part.emitter.getAttribute('data-vx-color'))
      if (tint && !p.color) {
        p.flags |= HW_FLAG.lampTint
        p.color = tint
      }
      if (measureEmitter || !part.lastEmitter) {
        const raw = part.lastRawRect
        if (raw && raw.w > 0 && raw.h > 0) {
          layoutReads++
          const lamp = part.emitter.getBoundingClientRect()
          if (lamp.width && lamp.height) {
            part.lastEmitter = {
              vx: (lamp.x + lamp.width * 0.5 - raw.x) / raw.w,
              vy: (lamp.y + lamp.height * 0.5 - raw.y) / raw.h,
              upright: lamp.height > lamp.width,
            }
          } else {
            part.lastEmitter = null
          }
        }
      }
      if (part.lastEmitter) {
        p.flags |= HW_FLAG.emitter | (part.lastEmitter.upright ? HW_FLAG.upright : 0)
        p.value = part.lastEmitter.vx
        p.emitterY = part.lastEmitter.vy
      }
    }
  }

  const map = (r: DOMRect, box: DOMRect, sx: number, sy: number) =>
    [(r.left - box.left) * sx, (r.top - box.top) * sy, r.width * sx, r.height * sy] as const

  return {
    sync(overlayRoot) {
      syncCalls++
      if (
        canvas.width !== lastCanvasW ||
        canvas.height !== lastCanvasH ||
        overlayRoot !== lastOverlayRoot ||
        hasActiveTransitions()
      ) {
        layoutDirty = true
        lastCanvasW = canvas.width
        lastCanvasH = canvas.height
        lastOverlayRoot = overlayRoot
      }
      if (structureDirty) collect()

      // Steady-state fast path when observers are active: zero `getComputedStyle` AND zero `getBoundingClientRect`!
      if (hasObservers && !layoutDirty) {
        if (!stateDirty) {
          cacheHits++
          return out
        }
        stateDirty = false
        for (let i = 0; i < visibleParts.length; i++) {
          fillState(visibleParts[i], out[i], false)
        }
        return out
      }

      layoutDirty = false
      stateDirty = false
      out.length = 0
      visibleParts.length = 0
      layoutReads++
      const box = canvas.getBoundingClientRect()
      // (Watched even with no size yet, or nothing shown: a size change is how that is heard to end.)
      if (!(box.width > 0 && box.height > 0)) {
        if (targetsStale) syncResizeTargets()
        return out
      }
      const sx = canvas.width / box.width, sy = canvas.height / box.height
      // Rects already include CSS zoom. Corner radii, bevel depths and LED
      // falloff are in local CSS pixels and have to follow that same zoom.
      // Read here, not on every sync: it brings pending styles up to date (#1880), and what changes it (the window, the
      // HUD scale, a class or style above a root) asks for a layout pass anyway.
      lastScale = (sx + sy) * 0.5 * ((overlayRoot ?? canvas).currentCSSZoom || 1)
      // A root is drawn only when the canvas holds all of its box: a rail beside the canvas (the podium's, on a
      // desktop) or one cut by its edge keeps its CSS whole rather than half of each.
      drawnRoots.clear(); partialRoots.clear()
      for (const root of roots) {
        // A raised modal is above the HUD legends. Leave the obscured HUD
        // to CSS so its empty plates cannot float over the modal's backdrop.
        if ((overlayRoot && !overlayRoot.contains(root)) ||
            (root.checkVisibility && !root.checkVisibility({ visibilityProperty: true, opacityProperty: true }))) {
          partialRoots.add(root)
          continue
        }
        layoutReads++
        const r = root.getBoundingClientRect()
        if (!instrument && r.width > 0 && r.height > 0 && (r.left < box.left - 0.5 || r.top < box.top - 0.5 || r.right > box.right + 0.5 || r.bottom > box.bottom + 0.5)) partialRoots.add(root)
        else if (!rootParts.has(root)) { rootParts.set(root, collectRoot(root)); targetsStale = true }
      }
      if (targetsStale) syncResizeTargets()
      let i = 0
      for (const root of roots) for (const part of partialRoots.has(root) ? NO_PARTS : rootParts.get(root) ?? NO_PARTS) {
        if (!part.el.isConnected) { structureDirty = true; layoutDirty = true; continue }
        layoutReads++
        const r = part.el.getBoundingClientRect()
        if (!(r.width > 0 && r.height > 0)) continue
        // Refine dynamic `.vx-craft-led` shape when first measured non-zero without re-calling `getComputedStyle`.
        if (part.dynamicLed) {
          const aspect = r.width / r.height
          part.kind = aspect > 2.5 || aspect < 0.4 ? 'grooveLed' : 'pinholeLed'
        }
        // A part moved off the canvas (a closed drawer, a hidden popover) is skipped; its root still draws.
        if (r.right < box.left || r.bottom < box.top || r.left > box.right || r.top > box.bottom) continue
        // The intersection of every clipping box it sits in: a swatch in a sideways grid in a scrolling rail.
        let clip: [number, number, number, number] | undefined
        if (part.clips.length) {
          let x0 = -Infinity, y0 = -Infinity, x1 = Infinity, y1 = Infinity
          for (const c of part.clips) {
            layoutReads++
            const cr = c.getBoundingClientRect()
            x0 = Math.max(x0, cr.left); y0 = Math.max(y0, cr.top); x1 = Math.min(x1, cr.right); y1 = Math.min(y1, cr.bottom)
          }
          // Scrolled wholly out of view: nothing to draw.
          if (!(x1 > x0 && y1 > y0) || r.right <= x0 || r.left >= x1 || r.bottom <= y0 || r.top >= y1) continue
          clip = [(x0 - box.left) * sx, (y0 - box.top) * sy, (x1 - box.left) * sx, (y1 - box.top) * sy]
        }
        drawnRoots.add(part.root)
        const [x, y, w, h] = map(r, box, sx, sy)
        part.lastRect = { x, y, w, h }
        part.lastRawRect = { x: r.x, y: r.y, w: r.width, h: r.height }
        part.lastClip = clip
        const p = pool[i] ?? (pool[i] = { kind: part.kind, x: 0, y: 0, w: 0, h: 0 })
        i++
        p.kind = part.kind; p.x = x; p.y = y; p.w = w; p.h = h
        p.radius = part.radius * lastScale
        // A regular octagon's apothem is half the responsive box.
        p.chamfer = part.chamfer < 0 ? Math.min(w, h) * (1 - Math.SQRT1_2) : part.chamfer * lastScale
        p.depth = part.depth
        p.clip = clip
        fillState(part, p, true)
        out.push(p)
        visibleParts.push(part)
      }
      return out
    },
    invalidate(what = 'all') {
      if (what === 'all') { structureDirty = true; layoutDirty = true; stateDirty = true }
      else if (what === 'layout') { layoutDirty = true; stateDirty = true }
      else { stateDirty = true }
    },
    stats: () => ({ computedStyleReads, layoutReads, syncCalls, cacheHits }),
    build: () => buildOf(drawnRoots.values().next().value ?? roots[0] ?? null),
    setActive(on) {
      const want = on ? drawnRoots : EMPTY
      let same = want.size === markedRoots.size
      if (same) for (const r of want) if (!markedRoots.has(r)) { same = false; break }
      if (same) return
      for (const root of markedRoots) if (!want.has(root)) root.removeAttribute('data-vx-gpu')
      for (const root of want) if (!markedRoots.has(root)) root.setAttribute('data-vx-gpu', '1')
      markedRoots = new Set(want)
    },
    scale: () => lastScale,
    destroy() {
      observer?.disconnect()
      resizeObserver?.disconnect()
      observedResize.clear()
      activeTransitions.clear()
      if (hasEvents) {
        eventTarget.removeEventListener('scroll', onScroll, true)
        eventTarget.removeEventListener('pointerdown', onStateEvent, true)
        eventTarget.removeEventListener('pointerup', onStateEvent, true)
        eventTarget.removeEventListener('pointercancel', onStateEvent, true)
        eventTarget.removeEventListener('pointerover', onHover, true)
        eventTarget.removeEventListener('pointerout', onHover, true)
        eventTarget.removeEventListener('input', onStateEvent, true)
        eventTarget.removeEventListener('change', onStateEvent, true)
        eventTarget.removeEventListener('keydown', onStateEvent, true)
        eventTarget.removeEventListener('keyup', onStateEvent, true)
        eventTarget.removeEventListener('transitionrun', onTransitionStart, true)
        eventTarget.removeEventListener('transitionend', onTransitionEnd, true)
        eventTarget.removeEventListener('transitioncancel', onTransitionEnd, true)
      }
      win?.removeEventListener?.('resize', onResize)
      win?.removeEventListener?.(HUD_SCALE_EVENT, onResize)
      for (const root of markedRoots) root.removeAttribute('data-vx-gpu')
      markedRoots = new Set()
      rootParts.clear()
      visibleParts = []
      roots = []
    },
  }
}
