// The weapon wheel (#1330, UI v1; hardware craft #1376): a machined octagonal chassis over the middle of the picture,
// ~84% smoked polycarbonate or the player's Finish & Fittings enclosure (#1351, `html[data-vx-enclosure]`, live). Eight
// bays are milled into it as beveled cavities round a recessed dark smoked-glass OLED hub; each holds its slot's number
// and name (`1 · Longarm I`), a crisp voxel silhouette of the tool it is on, the tool's name and where it is among its
// slot's tools (`1/2`). Every bay has its own milled LED groove in the chassis along its outer rim, dark at rest; the
// marked bay lifts outward and only its groove lights, in the enclosure's lighting accent (Golden Gate Vermilion on
// Obsidian & Walnut, electric cyan on Atomic Purple), bouncing off its cavity walls. Nothing lights that was not there
// at rest. The hub stays a dark OLED well on every enclosure, even ivory ceramic: the tool's name, its magazine (`20 /
// ∞`, only when the game knows it), its silhouette, the category and under it `‹ 1/2 ›` (arrows that go through the
// slot's tools) or `SLOT <N>`. Behind the wheel the world is blurred. It draws and resolves; who opens it, what each slot
// holds and what a choice does are the caller's (play-hud.ts). A direction picks: from the middle, past the hub,
// anywhere on the screen. While it is open a single-player world runs at `WHEEL_TIME_SCALE` (`wheelTimeScale`, folded
// into the world's one pace by main/combat-spells.ts `worldPace`).
import { HARDWARE_OPTIONS, HARDWARE_PRESETS } from '../kit/src/core/hardware-theme.js'

const SVG = 'http://www.w3.org/2000/svg'


/** The Cleave (#226): a stroke of light drawn across the picture, sharp at both ends, a second edge under it, and the glint of the point that drew it. */
const CLEAVE = '<path d="M3 29C22 27 45 17 61 2C50 21 27 31 3 29z"/><path d="M12 31.2C27 30.6 43 25 55 15.5C44.5 26.5 28 32 12 31.2z" fill-opacity=".45"/><path d="M14 3l1.9 5.1L21 10l-5.1 1.9L14 17l-1.9-5.1L7 10l5.1-1.9z"/>'

/** White pictures, 64 by 32, for the realm's tools by name. An entry with none shows its first letter. */
export const TOOL_ICONS: Record<string, string> = {
  Hammer: '<rect x="15" y="13.5" width="45" height="5" rx="2.5"/><path d="M6 4h10v24H6z"/><rect x="2" y="9" width="5" height="14" rx="1"/>',
  Charge: '<path fill-rule="evenodd" d="M10 10h34a3 3 0 0 1 3 3v6a3 3 0 0 1-3 3H10a3 3 0 0 1-3-3v-6a3 3 0 0 1 3-3zm6 0v12h3V10zm16 0v12h3V10z"/><path d="M47 16c5 0 7-3 8-7" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round"/><path d="M56 2l1.4 3.6L61 7l-3.6 1.4L56 12l-1.4-3.6L51 7l3.6-1.4z"/>',
  'Big charge': '<rect x="6" y="3" width="38" height="8" rx="2.5"/><rect x="6" y="12" width="38" height="8" rx="2.5"/><rect x="6" y="21" width="38" height="8" rx="2.5"/><rect x="21" y="1" width="6" height="30" rx="1" fill-opacity=".55"/><path d="M44 16c5 0 8-3 9-8" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round"/><path d="M55 1l1.4 3.6L60 6l-3.6 1.4L55 11l-1.4-3.6L50 6l3.6-1.4z"/>',
  Cannon: '<path d="M6 9.5L50 6h6v12h-6L6 20.5a5.5 5.5 0 0 1 0-11z"/><path fill-rule="evenodd" d="M24 14a9 9 0 1 1 0 18a9 9 0 0 1 0-18zm0 6a3 3 0 1 0 0 6a3 3 0 0 0 0-6z"/><path d="M33 26h18v4H31z"/>',
  Torch: '<rect x="4" y="9" width="17" height="21" rx="5"/><rect x="9" y="5" width="7" height="5" rx="1"/><path d="M21 13h15l3 2v3l-3 2H21z"/><path d="M40 16.5C46 9 56 8 62 16.5C56 25 46 24 40 16.5z"/><path d="M44 16.5c3-3 7-3.5 10 0c-3 3.5-7 3-10 0z" fill-opacity=".45"/>',
  Fireball: '<circle cx="42" cy="16" r="10"/><path d="M36 7C25 7 15 11 4 16c11 5 21 9 32 9c-4-3-6-6-6-9s2-6 6-9z" fill-opacity=".65"/><path d="M26 11c-7 1-14 3-20 5c6 2 13 4 20 5c-2-1.5-3-3.2-3-5s1-3.5 3-5z" fill-opacity=".45"/><circle cx="44" cy="15" r="4" fill-opacity=".4"/>',
  Cleave: CLEAVE,
  // The cutter the Cleave replaces: the same picture, for whoever still names tool 6 so.
  Cutter: CLEAVE,
  Brick: '<rect x="4" y="5" width="26" height="10" rx="1.5"/><rect x="33" y="5" width="27" height="10" rx="1.5"/><rect x="4" y="18" width="12" height="10" rx="1.5"/><rect x="19" y="18" width="26" height="10" rx="1.5"/><rect x="48" y="18" width="12" height="10" rx="1.5"/>',
  // The weapons (#166, combat-tools.ts): a hilt and its blade of light; a rifle; a tube on the shoulder; a beam
  // that bounces; a hook on its line; a racket and its ball, the ball on its throat (apart from the racket, it read as a
  // stray dot on the pie, #255). The racket is strung, oval, and joins its handle by a throat: a ring on a stick read as a
  // magnifying glass (#255).
  Lightsaber: '<rect x="2" y="13" width="16" height="6" rx="2"/><rect x="17" y="12" width="3" height="8" rx="1"/><rect x="21" y="14.5" width="40" height="3" rx="1.5"/><rect x="19" y="13.5" width="43" height="5" rx="2.5" fill-opacity=".35"/>',
  Rifle: '<path d="M2 16l8-4h30v-2h14v2h8v4H40l-4 3h-8l-3 6h-6l2-6H10l-8 3z"/><rect x="28" y="7" width="8" height="3" rx="1"/>',
  '6.7 Pistol': '<path d="M10 10h38v5H27l-3 12h-8l3-12h-9z"/><rect x="16" y="8" width="26" height="3" rx="1"/>',
  'Deagle .50': '<path d="M8 9h44v6H29l-4 13H15l4-13H8z"/><path d="M20 7h28v3H20z"/>',
  'Mac-10': '<rect x="14" y="10" width="24" height="8" rx="1.5"/><rect x="38" y="12" width="16" height="3" rx="1"/><rect x="22" y="18" width="6" height="12" rx="1"/><path d="M14 12H6v5" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round"/>',
  AK47: '<path d="M2 16l10-4h28v-2h12v2h10v3H42l-4 3h-7l3 9h-6l-4-9h-6l-2 6h-5l2-6H10l-8 3z"/><rect x="26" y="8" width="12" height="2.5" rx="1"/>',
  AWP: '<path d="M2 17l11-4h22v-1.5h26v2.5H40l-5 3h-9l-3 5h-6l2-5H10l-8 3z"/><rect x="18" y="6.5" width="18" height="3.5" rx="1.2"/><rect x="24" y="10" width="2" height="2.5"/><rect x="31" y="10" width="2" height="2.5"/>',
  Rocket: '<rect x="6" y="11" width="44" height="9" rx="2"/><path d="M50 9h6l4 6.5-4 6.5h-6z"/><rect x="18" y="20" width="5" height="8" rx="1"/><path d="M6 12L1 9v13l5-3z" fill-opacity=".55"/>',
  Laser: '<rect x="2" y="12" width="18" height="8" rx="2"/><path d="M20 15h18l10-10 2 2-10 10 2 2H20z"/><path d="M48 5l12 22" stroke="#fff" stroke-width="2" stroke-linecap="round" fill="none" stroke-opacity=".6"/>',
  Grapple: '<path d="M4 28C14 20 26 14 40 12" fill="none" stroke="#fff" stroke-width="2.5" stroke-linecap="round"/><path d="M44 4v18M44 22c-5 0-8-3-8-7M44 22c5 0 8-3 8-7M44 4l-4 4M44 4l4 4" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round"/>',
  Tennis: '<ellipse cx="19" cy="15" rx="15" ry="11" fill="none" stroke="#fff" stroke-width="3"/><path d="M11 6.5v17M15 5v20M19 4.5v21M23 5v20M27 6.5v17M7 10h24M5.5 15h27M7 20h24" fill="none" stroke="#fff" stroke-width="1.4" stroke-opacity=".8"/><path d="M32 9.5L42 15l-10 5.5" fill="none" stroke="#fff" stroke-width="2.6" stroke-linejoin="round"/><rect x="41" y="13" width="21" height="4" rx="2"/><rect x="50" y="12" width="12" height="6" rx="2"/><circle cx="45.5" cy="6" r="5"/><path d="M42 3c2.4 1.6 2.4 4.4 0 6" fill="none" stroke="#0c0e14" stroke-width="1.2" stroke-opacity=".5"/>',
  Wand: '<path d="M8 28L40 10" stroke="#fff" stroke-width="4.5" stroke-linecap="round"/><path d="M47 1l2.2 5.8L55 9l-5.8 2.2L47 17l-2.2-5.8L39 9l5.8-2.2z"/><path d="M58 17l1 2.6 2.6 1-2.6 1-1 2.6-1-2.6-2.6-1 2.6-1z"/><path d="M34 2l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z"/>',
  // Bare hands (slot 5, Fists): a clenched fist, knuckles forward.
  Unarmed: '<path d="M14 9h30a5 5 0 0 1 5 5v2h5a4 4 0 0 1 4 4v3a6 6 0 0 1-6 6H22a8 8 0 0 1-8-8z"/><path d="M22 9v6M30 9v6M38 9v6" stroke="#0c0e14" stroke-width="1.6" stroke-opacity=".55" fill="none"/><rect x="6" y="14" width="9" height="12" rx="2" fill-opacity=".6"/>',
  // An emote (#1968): an open hand with the sweep of its wave either side.
  Wave: '<path d="M24 19V9.5a2 2 0 0 1 4 0V6a2 2 0 0 1 4 0V4.8a2 2 0 0 1 4 0V7a2 2 0 0 1 4 0v12.5C40 26 37 30 32.5 30c-3.2 0-5.4-1.4-7-4.2l-5.2-8a2 2 0 0 1 3.3-2.2z"/><path d="M28 9v7M32 7v8M36 8v7" stroke="#0c0e14" stroke-width="1.2" stroke-opacity=".55" fill="none"/><path d="M47 6c2.6 2.4 4 5.4 4 9M53 3c3.6 3.4 5.4 7.4 5.4 12M15 6c-2.6 2.4-4 5.4-4 9" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round"/>',
  Holstered: '<path d="M23 14v9a9 9 0 0 0 18 0V11.5a1.8 1.8 0 0 0-3.6 0V16h-1.4V8.5a1.8 1.8 0 0 0-3.6 0V16H31V7.5a1.8 1.8 0 0 0-3.6 0V16H26v-5.5a1.8 1.8 0 0 0-3 0z" fill="none" stroke="#fff" stroke-width="2" stroke-linejoin="round"/>',
}
const ICONS = TOOL_ICONS

// ── Slow motion while the wheel is open (#1330) ──

/** How fast a single-player world runs while the wheel is open: 85% slower (owner range 0.10–0.20×, 0.15× to start). */
export const WHEEL_TIME_SCALE = 0.15

/**
 * The world's pace factor for the wheel this frame. It is worked out from state every frame, never set and restored, so
 * every way the wheel goes away (a choice, Esc, the window left, a menu over play, death) is back at 1× on the next
 * frame. A shared world never slows: its clock is the server's.
 */
export function wheelTimeScale(s: { readonly open: boolean; readonly shared: boolean; readonly paused?: boolean; readonly dead?: boolean }, scale = WHEEL_TIME_SCALE): number {
  if (!s.open || s.shared || s.paused || s.dead) return 1
  return Number.isFinite(scale) ? Math.max(0.1, Math.min(0.2, scale)) : WHEEL_TIME_SCALE
}

// ── Crisp voxel silhouettes (#1330): each picture above rasterised once onto a 32 x 16 grid of 2-unit cells ──

/** The grid a picture is cut into: 32 cells across its 64 units, 16 down its 32. */
const VOX_CELL = 2
const VOX_COLS = 64 / VOX_CELL, VOX_ROWS = 32 / VOX_CELL
/** How much of a cell the picture covers to be a lit voxel, and a dim one (a picture's half-tone parts). */
const VOX_SOLID = 0.48, VOX_DIM = 0.2
const voxCache = new Map<string, string | null>()
type Ctx2D = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D

/** The attributes of one SVG element written as `name="value"`. */
const attrsOf = (src: string): Record<string, string> => {
  const out: Record<string, string> = {}
  for (const m of src.matchAll(/([a-z-]+)="([^"]*)"/g)) out[m[1]] = m[2]
  return out
}

/** Draws one picture's elements (path, rect, circle, ellipse) as white on a context scaled to its 64 x 32 units. */
function paintIcon(g: Ctx2D, icon: string): void {
  for (const m of icon.matchAll(/<(path|rect|circle|ellipse)\b([^>]*?)\/?>/g)) {
    const a = attrsOf(m[2]), num = (k: string, d = 0) => { const v = Number(a[k]); return Number.isFinite(v) ? v : d }
    const p = new Path2D()
    if (m[1] === 'path') p.addPath(new Path2D(a.d ?? ''))
    else if (m[1] === 'rect') { const r = Math.min(num('rx'), num('width') / 2, num('height') / 2); if (r > 0 && typeof p.roundRect === 'function') p.roundRect(num('x'), num('y'), num('width'), num('height'), r); else p.rect(num('x'), num('y'), num('width'), num('height')) }
    else if (m[1] === 'circle') p.arc(num('cx'), num('cy'), num('r'), 0, Math.PI * 2)
    else p.ellipse(num('cx'), num('cy'), num('rx'), num('ry'), 0, 0, Math.PI * 2)
    // (A dark stroke over a picture is a cut in it, as the tennis ball's seam: it takes light away.)
    const cut = (a.stroke ?? '').toLowerCase() === '#0c0e14'
    g.globalCompositeOperation = cut ? 'destination-out' : 'source-over'
    if (a.fill !== 'none' && !cut) {
      g.globalAlpha = Math.max(0, Math.min(1, num('fill-opacity', 1)))
      g.fillStyle = '#fff'
      g.fill(p, a['fill-rule'] === 'evenodd' ? 'evenodd' : 'nonzero')
    }
    if (a.stroke) {
      g.globalAlpha = Math.max(0, Math.min(1, num('stroke-opacity', 1)))
      g.strokeStyle = '#fff'
      g.lineWidth = num('stroke-width', 1)
      g.lineCap = (a['stroke-linecap'] as CanvasLineCap | undefined) ?? 'butt'
      g.lineJoin = (a['stroke-linejoin'] as CanvasLineJoin | undefined) ?? 'miter'
      g.stroke(p)
    }
  }
  g.globalAlpha = 1
  g.globalCompositeOperation = 'source-over'
}

/** Rows of lit cells as one path of crisp rectangles (a run of cells in a row is one rectangle). */
function runsPath(on: (c: number, r: number) => boolean): string {
  let d = ''
  for (let r = 0; r < VOX_ROWS; r++) {
    for (let c = 0; c < VOX_COLS;) {
      if (!on(c, r)) { c++; continue }
      let e = c
      while (e < VOX_COLS && on(e, r)) e++
      d += `M${c * VOX_CELL} ${r * VOX_CELL}h${(e - c) * VOX_CELL}v${VOX_CELL}h${-(e - c) * VOX_CELL}z`
      c = e
    }
  }
  return d
}

/**
 * A tool's picture as crisp voxels (inner SVG for a 64 x 32 view box), or null where the page cannot draw off screen
 * (Node, a browser with neither OffscreenCanvas nor a document): the smooth picture is used then.
 */
export function voxelIcon(name: string): string | null {
  if (voxCache.has(name)) return voxCache.get(name) ?? null
  const icon = ICONS[name]
  let out: string | null = null
  try {
    // Four pixels a unit, so a 2-unit cell is 8 x 8 pixels to average.
    const S = 4, w = 64 * S, h = 32 * S
    const cv: OffscreenCanvas | HTMLCanvasElement | null = typeof OffscreenCanvas === 'function'
      ? new OffscreenCanvas(w, h)
      : typeof document !== 'undefined' ? Object.assign(document.createElement('canvas'), { width: w, height: h }) : null
    const g = cv?.getContext('2d', { willReadFrequently: true }) as Ctx2D | null | undefined
    if (icon && g && typeof Path2D === 'function') {
      g.setTransform(S, 0, 0, S, 0, 0)
      paintIcon(g, icon)
      const px = g.getImageData(0, 0, w, h).data, k = VOX_CELL * S
      const cover = new Float32Array(VOX_COLS * VOX_ROWS)
      for (let r = 0; r < VOX_ROWS; r++) for (let c = 0; c < VOX_COLS; c++) {
        let sum = 0
        for (let y = r * k; y < (r + 1) * k; y++) for (let x = c * k; x < (c + 1) * k; x++) sum += px[(y * w + x) * 4 + 3]
        cover[r * VOX_COLS + c] = sum / (k * k * 255)
      }
      const solid = runsPath((c, r) => cover[r * VOX_COLS + c] >= VOX_SOLID)
      const dim = runsPath((c, r) => { const v = cover[r * VOX_COLS + c]; return v >= VOX_DIM && v < VOX_SOLID })
      if (solid) out = `<path d="${solid}"/>${dim ? `<path d="${dim}" fill-opacity=".5"/>` : ''}`
    }
  } catch { out = null }
  voxCache.set(name, out)
  return out
}

/** A tool's picture as a whole SVG: crisp voxels where they can be drawn, the smooth picture otherwise, its first letter with neither. */
export function toolIcon(name: string, cls = 'tool-ic'): string {
  const vox = voxelIcon(name)
  if (vox) return `<svg class="${cls} vox" viewBox="0 0 64 32" shape-rendering="crispEdges" aria-hidden="true">${vox}</svg>`
  const icon = ICONS[name]
  return icon ? `<svg class="${cls}" viewBox="0 0 64 32" aria-hidden="true">${icon}</svg>` : ''
}

// ── The chassis's materials, one row per Finish & Fittings enclosure (#1351, #1376) ──

/** One enclosure's wheel: chassis and cavity tints as `r g b` with their alpha, the chassis's milled rim, its standoffs. */
interface WheelFinish {
  readonly chassis: string; readonly chassisA: number
  readonly cavity: string; readonly cavityA: number
  readonly rim: string
  readonly bolt: string
}
/**
 * How the wheel wears each of the seven enclosures. Opaque builds (anodized graphite, walnut, carbon, ceramic) keep their
 * bays smoked dark inside the housing; translucent polycarbonate (Prism, Jade, Purple) lets the blurred street through
 * both, with brass standoffs on Jade and Purple. The cavities stay dark enough for the bays' light legends on every one.
 */
export const WHEEL_FINISHES: Readonly<Record<string, WheelFinish>> = {
  'graphite-walnut': { chassis: '24 24 27', chassisA: 0.84, cavity: '12 12 14', cavityA: 0.8, rim: 'rgb(197 166 109 / 0.34)', bolt: '#9a8758' },
  'smoke-poly': { chassis: '44 58 74', chassisA: 0.62, cavity: '12 20 30', cavityA: 0.64, rim: 'rgb(174 204 223 / 0.40)', bolt: '#c9d3da' },
  'walnut-bronze': { chassis: '92 61 40', chassisA: 0.9, cavity: '30 21 15', cavityA: 0.82, rim: 'rgb(214 180 118 / 0.5)', bolt: '#c7a96d' },
  'forged-carbon': { chassis: '32 34 37', chassisA: 0.88, cavity: '15 16 18', cavityA: 0.82, rim: 'rgb(186 193 197 / 0.4)', bolt: '#aab3b9' },
  'glazed-ceramic': { chassis: '236 233 223', chassisA: 0.95, cavity: '30 29 27', cavityA: 0.84, rim: 'rgb(255 255 248 / 0.85)', bolt: '#e3e7ea' },
  'jade-poly': { chassis: '44 124 116', chassisA: 0.66, cavity: '6 42 39', cavityA: 0.66, rim: 'rgb(130 214 200 / 0.46)', bolt: '#c9a45c' },
  'purple-poly': { chassis: '108 74 156', chassisA: 0.7, cavity: '50 30 82', cavityA: 0.64, rim: 'rgb(200 174 230 / 0.46)', bolt: '#c9a45c' },
}
/** The wheel with no enclosure chosen: ~84% smoked machined polycarbonate and its Vermilion. */
const WHEEL_SMOKE: WheelFinish = { chassis: '24 27 32', chassisA: 0.84, cavity: '13 15 19', cavityA: 0.76, rim: 'rgb(196 214 226 / 0.22)', bolt: '#6f7d87' }

/**
 * The LED accent each enclosure's groove lights in: its preset's lighting colour (hardware-theme.js), so a preset's
 * accent has one owner. Obsidian & Walnut and Glossy White Ceramic light Golden Gate Vermilion, Atomic Purple electric
 * cyan. An enclosure no preset wears lights Vermilion.
 */
export function wheelAccent(enclosure: string): string {
  for (const { build } of Object.values(HARDWARE_PRESETS) as { build: { enclosure: string; lightingColor: string } }[]) if (build.enclosure === enclosure) return build.lightingColor
  return '#FF4F24'
}

/** The rule that dresses the wheel in one finish (`sel` the root it hangs from), its solid twin for reduced transparency. */
const finishRule = (sel: string, f: WheelFinish, led: string) =>
  `${sel} .radial { --rw-chassis: rgb(${f.chassis} / ${f.chassisA}); --rw-cavity: rgb(${f.cavity} / ${f.cavityA}); --rw-chassis-solid: rgb(${f.chassis}); --rw-cavity-solid: rgb(${f.cavity}); --rw-rim: ${f.rim}; --rw-bolt: ${f.bolt}; --rw-led: ${led}; }`
const FINISH_CSS = [
  finishRule('html', WHEEL_SMOKE, 'var(--vx-vermilion, #ff4f24)'),
  ...HARDWARE_OPTIONS.enclosure.map((e) => finishRule(`html[data-vx-enclosure="${e}"]`, WHEEL_FINISHES[e] ?? WHEEL_SMOKE, wheelAccent(e))),
].join('\n')

const STYLE = /* css */ `
${FINISH_CSS}
.radial { position: absolute; inset: env(safe-area-inset-top, 0px) env(safe-area-inset-right, 0px) env(safe-area-inset-bottom, 0px) env(safe-area-inset-left, 0px); display: grid; place-items: center; pointer-events: none; visibility: hidden; }
.radial.on { visibility: visible; }
/* The whole picture behind the wheel, blurred so the bays read over a sunlit street (#1330, #1376). Instant, as the wheel is. */
.radial .veil { position: fixed; inset: 0; pointer-events: none; opacity: 0; background: rgb(6 9 13 / 0.15); backdrop-filter: blur(1px) saturate(1.04); -webkit-backdrop-filter: blur(1px) saturate(1.04); }
.radial.on .veil { opacity: 1; }
/* 0 ms open and close (data-vx-instant): the wheel is a tool, not a show. */
.radial .pie { --d: min(760px, max(290px, 70vmin)); position: relative; inline-size: var(--d); block-size: var(--d); container-type: size; pointer-events: none; opacity: 0; touch-action: none; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; }
/* The play HUD is zoomed at the root. Measure against its safe content
   box so large desktop windows cannot push the disc beyond the canvas. */
.radial { container-type: size; }
.radial .pie[data-vx-wheel] { --d: min(92cqw, 70.6cqh); }
.radial.on .pie { opacity: 1; pointer-events: auto; }
@media (pointer: coarse) {
  .radial .pie, .radial .pie[data-vx-wheel] { --d: min(392px, 92cqw, calc(100cqh - 16px)); }
}
.radial svg.disc { position: absolute; inset: 0; inline-size: 100%; block-size: 100%; overflow: visible; filter: drop-shadow(0 14px 26px rgb(0 0 0 / 0.5)); }
/* The chassis: one machined octagon of the enclosure's material, a milled rim round its edge, standoffs at its corners. */
.radial .chassis { fill: var(--rw-chassis); stroke: rgb(0 0 0 / 0.55); stroke-width: 0.9; stroke-linejoin: round; }
/* The SVG is the complete hardware fallback. The GPU shades each bay,
   groove and screw, so no second copy of the disc sits over its highlights. */
.radial .pie[data-vx-gpu][data-vx-wheel] svg.disc { visibility: hidden; }
.radial .chassis-rim { fill: none; stroke: var(--rw-rim); stroke-width: 0.7; stroke-linejoin: round; }
.radial .standoff { fill: var(--rw-bolt); stroke: rgb(0 0 0 / 0.6); stroke-width: 0.5; }
.radial .standoff-cut { fill: none; stroke: rgb(0 0 0 / 0.55); stroke-width: 0.55; stroke-linecap: round; }
/* A bay: a beveled cavity milled into the chassis. Its wall is the dark inner edge, its lip the lit lower edge. */
.radial .tile { transition: translate 70ms cubic-bezier(0.23, 1, 0.32, 1); }
.radial .wedge { fill: var(--rw-cavity); stroke: rgb(0 0 0 / 0.62); stroke-width: 1.3; stroke-linejoin: round; transition: fill 55ms linear; }
.radial .lip { fill: none; stroke: var(--rw-rim); stroke-width: 0.55; stroke-linejoin: round; translate: 0 0.6px; opacity: 0.75; }
.radial .bounce { opacity: 0; pointer-events: none; }
.radial .bounce-stop { stop-color: var(--rw-led); }
.radial .tile.at { translate: var(--lift-x, 0) var(--lift-y, 0); }
/* Lit: the groove's light bounces off the bay's walls and floor, in the groove's own colour. */
.radial .tile.at .wedge { fill: color-mix(in srgb, var(--rw-led) 14%, var(--rw-cavity)); stroke: color-mix(in srgb, var(--rw-led) 62%, transparent); }
.radial .tile.at .lip { stroke: color-mix(in srgb, var(--rw-led) 55%, transparent); opacity: 1; }
.radial .tile.at .bounce { opacity: 1; }
.radial .tile.empty .wedge { fill: rgb(6 7 9 / 0.72); }
/* Every bay's milled LED groove, always there: a dark channel with a lit lower edge, its lens dark until its bay is marked. */
.radial .groove { fill: none; stroke: rgb(3 4 6 / 0.88); stroke-width: 2.6; stroke-linecap: round; }
.radial .groove-hi { fill: none; stroke: var(--rw-rim); stroke-width: 0.5; stroke-linecap: round; }
.radial .led { fill: none; stroke: color-mix(in srgb, var(--rw-led) 10%, rgb(16 18 22)); stroke-width: 1.5; stroke-linecap: round; transition: stroke 55ms linear; }
.radial .led.on { stroke: var(--rw-led); filter: drop-shadow(0 0 1.6px var(--rw-led)) drop-shadow(0 0 4.5px color-mix(in srgb, var(--rw-led) 55%, transparent)); }
.radial .slot { position: absolute; left: 0; top: 0; inline-size: max-content; max-inline-size: 24cqi; translate: -50% -50%; display: grid; justify-items: center; gap: 0.7cqi; padding: 0; margin: 0; border: 0; background: none; color: #eef1f4; font: 700 clamp(10px, 2.7cqi, 13.5px)/1.12 var(--vx-font, "IBM Plex Sans", system-ui), system-ui, sans-serif; letter-spacing: 0.03em; text-transform: uppercase; text-shadow: 0 1px 2px rgb(0 0 0 / 0.72); cursor: pointer; pointer-events: none; opacity: 0.84; -webkit-tap-highlight-color: transparent; }
.radial .slot .tag { order: 1; display: flex; gap: 0.3em; align-items: baseline; white-space: nowrap; font: 600 clamp(9px, 2.15cqi, 11px)/1 var(--vx-font, "IBM Plex Sans", system-ui), system-ui, sans-serif; letter-spacing: 0.06em; color: rgb(214 226 236 / 0.74); }
.radial .slot .n { font: 700 1em/1 var(--vx-mono, ui-monospace, monospace); font-variant-numeric: tabular-nums; }
.radial .slot svg { inline-size: 15cqi; block-size: 7.5cqi; fill: #f2f4f6; filter: drop-shadow(0 1px 1.5px rgb(0 0 0 / 0.6)); }
.radial .slot .glyph { display: grid; place-items: center; inline-size: 7cqi; block-size: 7cqi; border: 1.5px solid rgb(214 226 236 / 0.38); font-size: 3.2cqi; color: rgb(214 226 236 / 0.6); }
.radial .slot .label { order: 2; display: flex; align-items: baseline; gap: 0.35em; white-space: nowrap; max-inline-size: 24cqi; padding-block-end: 0.4em; }
.radial .slot .name { overflow: hidden; text-overflow: ellipsis; }
.radial .slot .of { font: 600 clamp(9px, 2.15cqi, 11px)/1 var(--vx-mono, ui-monospace, monospace); font-variant-numeric: tabular-nums; color: rgb(226 234 240 / 0.72); text-transform: none; }
.radial .slot.at { opacity: 1; color: #ffffff; }
.radial .slot.at .tag { color: color-mix(in srgb, var(--rw-led) 30%, #fff); }
.radial .slot.empty { opacity: 0.42; cursor: default; }
/* (Most emote bays are empty at first: their outlined squares would read as boxes to tick, #1968.) */
.radial.emotes .slot.empty .glyph { visibility: hidden; }
/* The one in hand: a lit diffuser bar under its name in the groove's colour (never a stray dot beside it, #255). It sits
   in room every label keeps under its words, so the held slot does not jump and the bar never crosses the count (1/2) under it. */
.radial .slot.mine .label { position: relative; }
.radial .slot.mine .label::after { content: ''; position: absolute; left: 50%; bottom: 0; translate: -50% 0; inline-size: 1.65em; block-size: 2px; background: var(--rw-led); box-shadow: 0 0 4px color-mix(in srgb, var(--rw-led) 72%, transparent); }
.radial .slot.pinned .tag::before { content: ''; align-self: center; inline-size: 0.5em; block-size: 0.5em; background: var(--rw-led); box-shadow: 0 0 4px color-mix(in srgb, var(--rw-led) 75%, transparent); }
.radial .pie.dense .slot { max-inline-size: 13cqi; gap: 0.45cqi; }
.radial .pie.dense .slot svg { inline-size: 11cqi; block-size: 5.5cqi; }
.radial .pie.dense .slot .glyph { inline-size: 5.5cqi; block-size: 5.5cqi; font-size: 2.6cqi; }
.radial .pie.dense .slot :is(.name, .tag .cat, .tag .sep) { display: none; }
.radial .slot:focus-visible { outline: 2px solid var(--vx-hw-focus, #f4f7fa); outline-offset: 3px; }
/* The held marker stays below the caption while hovering a different bay. */
.radial .pie[data-vx-wheel] .slot.mine::after {
  content: ''; position: absolute; left: 50%; bottom: -0.86cqi; translate: -50% 0;
  inline-size: 4.5cqi; block-size: 0.43cqi; background: var(--rw-led); border-radius: 1px;
}
/* One caption per bay. The hub holds the current name and variant count.
   Keep the hit target and full accessible name on each button. */
.radial .pie[data-vx-wheel] .slot :is(.label, .of) { display: none; }
.radial .pie[data-vx-wheel] .slot { gap: 1.1cqi; }
.radial .pie[data-vx-wheel] .slot svg { inline-size: 19cqi; block-size: 9.5cqi; }
.radial .pie[data-vx-wheel] .slot .tag { font-size: clamp(8px, 2.04cqi, 16px); letter-spacing: 0; font-weight: 500; }
.radial .pie[data-vx-wheel] .middle .word { font-size: 2.9cqi; font-weight: 500; letter-spacing: 0; }
.radial .pie[data-vx-wheel] .middle .ammo { font: 400 6.4cqi/1 var(--vx-font, system-ui); color: #ff9b51; }
.radial .pie[data-vx-wheel] .middle .hub-ic { block-size: 8.5cqi; }
.radial .pie[data-vx-wheel] .middle .hub-ic svg { inline-size: 21cqi; block-size: 10.5cqi; }
.radial .pie[data-vx-wheel] .middle .foot { display: flex; align-items: center; justify-content: center; gap: .38em; font-size: 2.1cqi; font-weight: 500; letter-spacing: 0; }
.radial .pie[data-vx-wheel] .middle .slotno:not([hidden])::before { content: "· "; }
@media (pointer: coarse) {
  .radial .pie[data-vx-wheel] .middle .foot:has(.var:not([hidden])) { display: grid; gap: 0; }
  .radial .pie[data-vx-wheel] .middle .var { height: 5cqi; }
}
/* The hub: a recessed dark smoked-glass OLED well on every enclosure, sunk under a dark wall with a lit lower lip. */
.radial .hole { fill: rgb(4 6 8 / 0.94); stroke: rgb(0 0 0 / 0.8); stroke-width: 1.6; stroke-linejoin: round; }
.radial .hole-lip { fill: none; stroke: var(--rw-rim); stroke-width: 0.6; stroke-linejoin: round; }
.radial .hole-sheen { pointer-events: none; }
.radial .ticks { fill: none; stroke: rgb(214 226 236 / 0.22); stroke-width: 0.5; }
/* The hub's lines: the tool's name, its magazine, its silhouette and the slot's category over its arrows or number.
   The well is an octagon that narrows towards its foot, so the foot is two short rows, not one wide one: on one line its
   ends crossed the angled walls. */
.radial .middle { position: absolute; left: 50%; top: 50%; translate: -50% -50%; inline-size: 31cqi; display: grid; justify-items: center; gap: 0.9cqi; text-align: center; pointer-events: none; color: #f4f1ec; font: 800 clamp(11px, 3.3cqi, 16px)/1.06 var(--vx-font, "IBM Plex Sans", system-ui), system-ui, sans-serif; letter-spacing: 0.03em; text-transform: uppercase; text-shadow: 0 1px 2px rgb(0 0 0 / 0.75); }
.radial .middle .word { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; max-inline-size: 100%; overflow-wrap: anywhere; }
.radial .middle .ammo { font: 700 clamp(16px, 5.6cqi, 29px)/1 var(--vx-mono, ui-monospace, monospace); font-variant-numeric: tabular-nums; color: var(--vx-hw-accent-ink, #ff6a2e); text-shadow: 0 0 10px rgb(255 79 36 / 0.45); }
.radial .middle .hub-ic { display: grid; place-items: center; block-size: 6.6cqi; }
.radial .middle .hub-ic svg { inline-size: 13.2cqi; block-size: 6.6cqi; fill: #f2f4f6; filter: drop-shadow(0 1px 1.5px rgb(0 0 0 / 0.6)); }
.radial .middle :is(.ammo, .hub-ic):empty { display: none; }
.radial .middle .foot { display: grid; justify-items: center; gap: 0; white-space: nowrap; font: 600 clamp(9px, 2.3cqi, 11.5px)/1 var(--vx-font, "IBM Plex Sans", system-ui), system-ui, sans-serif; letter-spacing: 0.07em; color: rgb(214 226 236 / 0.7); }
.radial .middle .cat { max-inline-size: 24cqi; overflow: hidden; text-overflow: ellipsis; }
.radial .middle .var { display: flex; align-items: center; gap: 0.2em; font: 600 1em/1 var(--vx-mono, ui-monospace, monospace); font-variant-numeric: tabular-nums; color: rgb(226 234 240 / 0.9); }
.radial .middle :is(.var, .slotno)[hidden] { display: none; }
.radial .middle .hub-arrow { pointer-events: auto; display: grid; place-items: center; inline-size: 5.2cqi; block-size: 5.2cqi; min-inline-size: 22px; min-block-size: 22px; padding: 0; border: 0; background: none; color: inherit; font: inherit; cursor: pointer; touch-action: manipulation; }
@media (pointer: coarse) { .radial .middle .hub-arrow { min-inline-size: 44px; min-block-size: 44px; } }
@media (hover: hover) and (pointer: fine) { .radial .middle .hub-arrow:hover { color: var(--rw-led); } }
.radial .middle .hub-arrow:focus-visible { outline: 2px solid var(--vx-hw-focus, #f4f7fa); outline-offset: 1px; }
.radial .dot { position: absolute; left: 50%; top: 50%; inline-size: 7px; block-size: 7px; margin: -3.5px 0 0 -3.5px; background: var(--rw-led); box-shadow: 0 0 8px var(--rw-led), 0 0 0 1.5px rgb(8 11 14 / 0.75); pointer-events: none; opacity: 0; }
.radial .dot.on { opacity: 0.95; }
/* Reduced transparency (the OS's, or the Comfort switch's data-vx-solid): every surface its enclosure's colour, opaque. */
@media (prefers-reduced-transparency: reduce) {
  .radial .veil { backdrop-filter: none; -webkit-backdrop-filter: none; background: rgb(6 9 13 / 0.62); }
  .radial .chassis { fill: var(--rw-chassis-solid); }
  .radial .wedge { fill: var(--rw-cavity-solid); }
  .radial .tile.at .wedge { fill: color-mix(in srgb, var(--rw-led) 14%, var(--rw-cavity-solid)); }
  .radial .tile.empty .wedge { fill: #08090b; }
  .radial .hole { fill: #05070a; }
}
html[data-vx-solid="1"] .radial .veil { backdrop-filter: none; -webkit-backdrop-filter: none; background: rgb(6 9 13 / 0.62); }
html[data-vx-solid="1"] .radial .chassis { fill: var(--rw-chassis-solid); }
html[data-vx-solid="1"] .radial .wedge { fill: var(--rw-cavity-solid); }
html[data-vx-solid="1"] .radial .tile.at .wedge { fill: color-mix(in srgb, var(--rw-led) 14%, var(--rw-cavity-solid)); }
html[data-vx-solid="1"] .radial .tile.empty .wedge { fill: #08090b; }
html[data-vx-solid="1"] .radial .hole { fill: #05070a; }
@media (prefers-contrast: more) {
  .radial :is(.wedge, .hole) { stroke: #f0f4f8; }
  .radial .slot { opacity: 0.95; }
}
@media (prefers-reduced-motion: reduce) { .radial :is(.tile, .wedge, .led) { transition: none; } .radial .tile.at { translate: none; } }
html[data-vx-motion="reduce"] .radial :is(.tile, .wedge, .led) { transition: none !important; }
html[data-vx-motion="reduce"] .radial .tile.at { translate: none !important; }
`

export interface RadialOptions {
  /** Each entry's slot name, shown over its picture after its number (`1 · Longarm I`) and in the hub as the category. */
  readonly tags?: readonly string[]
  /** The hub's arrows were pressed: go through the marked slot's tools (-1 back, 1 on). */
  readonly onCycle?: (by: number) => void
  /** What the hub says with nothing marked or in hand (`Unarmed`). */
  readonly idle?: string
  /** What an entry is, for a reader of the hub's arrows (`tool`). */
  readonly thing?: string
}

export interface Radial {
  /** The layer: centred in the safe area, put in place by the caller. */
  readonly el: HTMLElement
  /** One button per entry, in order (focus, keys, a reader's names): placed over its tile's picture. */
  readonly slots: readonly HTMLButtonElement[]
  /** Shows the wheel, or puts it away. */
  show(on: boolean): void
  /** Marks an entry (-1: none): its tile lifted and lit, its name in the hub. */
  mark(i: number): void
  /** Which entry is the one in hand (shown by a lit bar under its name, and in the hub while none is marked). */
  held(i: number): void
  /** The entry a direction points at (screen px: x right, y down), or -1 inside `dead` px of the middle. */
  towards(dx: number, dy: number, dead?: number): number
  /** The entry under a point on the screen, by direction from the wheel's middle: -1 inside its hub, or past its rim when `inside`. */
  at(x: number, y: number, inside?: boolean): number
  /** Where the wheel's middle is, and its radius (CSS px). */
  readonly geometry: { x: number; y: number; r: number }
  /** A dot that shows where a hand with no pointer of its own points (x right, y down, 0 to 1 of the radius), or null to hide it. */
  dot(at: [number, number] | null): void
  /** Shows another entry on a tile (a slot whose tools are gone through in place): its picture and name, and where it is among them ("2/3"), or none. */
  set(i: number, name: string, of?: string): void
  /** Marks a tile's entry as one the quick swap goes between (a lit pip before its number). */
  pinned(i: number, on: boolean): void
  /** A slot with nothing in it: a dark socket that cannot be picked. */
  empty(i: number, on: boolean): void
  /** The magazine the hub shows for an entry (`20 / ∞`), or null where the game does not know it. */
  ammo(i: number, text: string | null): void
}

let styled = false
/** The hub's radius as a fraction of the tiles' outer one: inside it nothing is marked. Eight slots keep a bigger hub for its four lines. */
const HOLE = 0.34, HOLE_8 = 0.4
/** The bays' outer apothem and the chassis left between them (view-box units of a 208 box). */
const R = 96, GAP = 2.4, CHAMFER = 3.2
/** The chassis's outer apothem, the line its LED grooves are milled along, and how far a marked bay lifts outward. */
const CHASSIS = 104, GROOVE = 100.1, LIFT = 1.3
/** Wheels made so far: each one's gradients get ids of their own. */
let wheels = 0

/** The point where a tile edge (normal `ua`, at `apo` from the middle) meets a seam's side (`na`, offset `off`). */
function meet(ua: number, apo: number, na: number, off: number): [number, number] {
  const ux = Math.cos(ua), uy = Math.sin(ua), nx = Math.cos(na), ny = Math.sin(na), det = ux * ny - uy * nx
  return [(apo * ny - uy * off) / det, (ux * off - apo * nx) / det]
}
/** A closed polygon with every corner cut by `c` (45° chamfers along each edge). */
function chamfered(pts: readonly (readonly [number, number])[], c: number): [number, number][] {
  const out: [number, number][] = []
  for (let k = 0; k < pts.length; k++) {
    const p = pts[k], a = pts[(k + pts.length - 1) % pts.length], b = pts[(k + 1) % pts.length]
    const la = Math.hypot(a[0] - p[0], a[1] - p[1]) || 1, lb = Math.hypot(b[0] - p[0], b[1] - p[1]) || 1
    const ca = Math.min(c, la / 3), cb = Math.min(c, lb / 3)
    out.push([p[0] + ((a[0] - p[0]) / la) * ca, p[1] + ((a[1] - p[1]) / la) * ca], [p[0] + ((b[0] - p[0]) / lb) * cb, p[1] + ((b[1] - p[1]) / lb) * cb])
  }
  return out
}
const f3 = (v: number) => v.toFixed(3)

export function radial(names: readonly string[], label = 'Choose', opts: RadialOptions = {}): Radial {
  if (!styled) { styled = true; const s = document.createElement('style'); s.textContent = STYLE; document.head.append(s) }
  const n = names.length, step = (Math.PI * 2) / Math.max(1, n)
  const hole = n <= 8 ? HOLE_8 : HOLE
  /** The middle angle of entry i: the first at the top, then clockwise (screen, y down). */
  const mid = (i: number) => -Math.PI / 2 + i * step
  const el = document.createElement('div')
  el.className = 'radial'
  el.dataset.vxInstant = ''
  el.setAttribute('role', 'dialog')
  el.setAttribute('aria-label', label)
  const veil = document.createElement('div')
  veil.className = 'veil'
  veil.setAttribute('aria-hidden', 'true')
  const pie = document.createElement('div')
  pie.className = n > 9 ? 'pie dense' : 'pie'
  if (n === 8) {
    pie.setAttribute('data-vx-surface', 'hardware')
    pie.setAttribute('data-vx-hw', 'panel')
    pie.setAttribute('data-vx-chamfer', 'octagon')
    pie.setAttribute('data-vx-wheel', '')
    pie.setAttribute('data-vx-gpu-ready', '')
  }
  el.append(veil, pie)

  // The machined chassis in a box of 208: an octagon of the enclosure's material out to an apothem of CHASSIS, the bays
  // milled into it out to R, each bay's LED groove in the band between (GROOVE), standoffs where the seams meet the rim.
  const disc = document.createElementNS(SVG, 'svg')
  disc.setAttribute('class', 'disc')
  disc.setAttribute('viewBox', '-104 -104 208 208')
  disc.setAttribute('aria-hidden', 'true')
  const r0 = R * hole
  const sides = Math.max(3, n)
  const pt = (a: number, r: number) => `${f3(Math.cos(a) * r)} ${f3(Math.sin(a) * r)}`
  const poly = (r: number, count: number, startAngle: number) =>
    Array.from({ length: count }, (_, k) => pt(startAngle + (k * Math.PI * 2) / count, r)).join(' ')
  const corner = -Math.PI / 2 - Math.PI / sides
  const uid = `rw${++wheels}`
  const defs = document.createElementNS(SVG, 'defs')
  disc.append(defs)
  const chassis = document.createElementNS(SVG, 'polygon')
  chassis.setAttribute('class', 'chassis')
  chassis.setAttribute('points', poly(CHASSIS / Math.cos(Math.PI / sides), sides, corner))
  const chassisRim = document.createElementNS(SVG, 'polygon')
  chassisRim.setAttribute('class', 'chassis-rim')
  chassisRim.setAttribute('points', poly((CHASSIS - 1.1) / Math.cos(Math.PI / sides), sides, corner))
  disc.append(chassis, chassisRim)
  // Standoffs: a slotted screw head where each seam meets the chassis's rim.
  if (n >= 3) for (let k = 0; k < n; k++) {
    const a = mid(k) - step / 2, rr = ((R + CHASSIS) / 2 + 0.6) / Math.cos(Math.PI / sides), x = Math.cos(a) * rr, y = Math.sin(a) * rr
    const head = document.createElementNS(SVG, 'circle'), cut = document.createElementNS(SVG, 'path')
    head.setAttribute('class', 'standoff'); head.setAttribute('cx', f3(x)); head.setAttribute('cy', f3(y)); head.setAttribute('r', '1.7')
    cut.setAttribute('class', 'standoff-cut'); cut.setAttribute('d', `M ${f3(x - 1)} ${f3(y + 0.55)} L ${f3(x + 1)} ${f3(y - 0.55)}`)
    disc.append(head, cut)
  }

  // Each bay: the band between the hub's edge and R, cut back from the seams by half the gap, its corners chamfered.
  const corners = names.map((_, i) => {
    const u = mid(i), a0 = u - step / 2, a1 = u + step / 2
    // (A seam's side: the line along the seam's ray, moved GAP/2 into the tile, `na` its normal into the tile.)
    const n0 = a0 + Math.PI / 2, n1 = a1 - Math.PI / 2
    const innerA = meet(u, r0 + GAP * 0.5, n0, GAP / 2), outerA = meet(u, R, n0, GAP / 2)
    const outerB = meet(u, R, n1, GAP / 2), innerB = meet(u, r0 + GAP * 0.5, n1, GAP / 2)
    return [innerA, outerA, outerB, innerB] as const
  })
  const tiles: SVGGElement[] = [], wedges: SVGPathElement[] = [], leds: SVGPathElement[] = []
  names.forEach((_, i) => {
    const g = document.createElementNS(SVG, 'g')
    g.setAttribute('class', 'tile')
    // (Lifted outward along its middle when marked: "elevates along Z", seen from the front. Short of its groove.)
    g.style.setProperty('--lift-x', `${f3(Math.cos(mid(i)) * LIFT)}px`)
    g.style.setProperty('--lift-y', `${f3(Math.sin(mid(i)) * LIFT)}px`)
    const pts = n >= 3 ? chamfered(corners[i], CHAMFER) : []
    const d = pts.length ? `M ${pts.map(([x, y]) => `${f3(x)} ${f3(y)}`).join(' L ')} Z` : `M ${pt(0, R)} A ${R} ${R} 0 1 1 ${pt(Math.PI, R)} A ${R} ${R} 0 1 1 ${pt(0, R)} Z`
    const p = document.createElementNS(SVG, 'path'), lip = document.createElementNS(SVG, 'path'), bounce = document.createElementNS(SVG, 'path')
    p.setAttribute('class', 'wedge'); p.setAttribute('d', d)
    lip.setAttribute('class', 'lip'); lip.setAttribute('d', d)
    // The light off its groove: strongest at the bay's outer wall, gone by its inner one.
    const grad = document.createElementNS(SVG, 'linearGradient')
    grad.id = `${uid}-b${i}`
    grad.setAttribute('gradientUnits', 'userSpaceOnUse')
    grad.setAttribute('x1', f3(Math.cos(mid(i)) * R)); grad.setAttribute('y1', f3(Math.sin(mid(i)) * R))
    grad.setAttribute('x2', f3(Math.cos(mid(i)) * r0)); grad.setAttribute('y2', f3(Math.sin(mid(i)) * r0))
    for (const [offset, alpha] of [[0, 0.34], [0.45, 0.08], [1, 0]] as const) {
      const s = document.createElementNS(SVG, 'stop')
      s.setAttribute('class', 'bounce-stop'); s.setAttribute('offset', String(offset)); s.setAttribute('stop-opacity', String(alpha))
      grad.append(s)
    }
    defs.append(grad)
    bounce.setAttribute('class', 'bounce'); bounce.setAttribute('d', d); bounce.setAttribute('fill', `url(#${grad.id})`)
    g.append(p, bounce, lip)
    disc.append(g)
    tiles.push(g)
    wedges.push(p)
    // The bay's milled LED groove in the chassis along its outer rim: there at rest, lit only while its bay is marked.
    const u = mid(i), half = n >= 3 ? GROOVE * Math.tan(Math.PI / sides) * 0.62 : 0
    const cx = Math.cos(u) * GROOVE, cy = Math.sin(u) * GROOVE, tx = -Math.sin(u) * half, ty = Math.cos(u) * half
    const line = `M ${f3(cx - tx)} ${f3(cy - ty)} L ${f3(cx + tx)} ${f3(cy + ty)}`
    const groove = document.createElementNS(SVG, 'path'), grooveHi = document.createElementNS(SVG, 'path'), led = document.createElementNS(SVG, 'path')
    groove.setAttribute('class', 'groove'); groove.setAttribute('d', line)
    // (Its milled edge: a hairline along the channel's side toward the hub.)
    const ix = -Math.cos(u) * 1.45, iy = -Math.sin(u) * 1.45
    grooveHi.setAttribute('class', 'groove-hi'); grooveHi.setAttribute('d', `M ${f3(cx - tx * 0.97 + ix)} ${f3(cy - ty * 0.97 + iy)} L ${f3(cx + tx * 0.97 + ix)} ${f3(cy + ty * 0.97 + iy)}`)
    led.setAttribute('class', 'led'); led.setAttribute('d', line)
    if (n >= 3) disc.append(groove, grooveHi, led)
    leds.push(led)
  })
  // The hub: a dark smoked-glass OLED well sunk into the chassis, its wall, its lit lower lip, a sheen and fine ticks.
  const hubR = (r0 - GAP * 0.5) / Math.cos(Math.PI / sides)
  const holeEl = document.createElementNS(SVG, 'polygon'), holeLip = document.createElementNS(SVG, 'polygon'), sheen = document.createElementNS(SVG, 'polygon'), ticks = document.createElementNS(SVG, 'path')
  const hubPts = poly(hubR, sides, corner)
  holeEl.setAttribute('class', 'hole'); holeEl.setAttribute('points', hubPts)
  holeLip.setAttribute('class', 'hole-lip'); holeLip.setAttribute('points', hubPts); holeLip.setAttribute('transform', 'translate(0 0.7)')
  const sheenGrad = document.createElementNS(SVG, 'linearGradient')
  sheenGrad.id = `${uid}-sheen`
  sheenGrad.setAttribute('x1', '0'); sheenGrad.setAttribute('y1', '0'); sheenGrad.setAttribute('x2', '0.35'); sheenGrad.setAttribute('y2', '1')
  for (const [offset, alpha] of [[0, 0.09], [0.42, 0.02], [0.43, 0], [1, 0]] as const) {
    const s = document.createElementNS(SVG, 'stop')
    s.setAttribute('offset', String(offset)); s.setAttribute('stop-color', '#dfe9f2'); s.setAttribute('stop-opacity', String(alpha))
    sheenGrad.append(s)
  }
  defs.append(sheenGrad)
  sheen.setAttribute('class', 'hole-sheen'); sheen.setAttribute('points', poly(hubR - 1.4, sides, corner)); sheen.setAttribute('fill', `url(#${sheenGrad.id})`)
  ticks.setAttribute('class', 'ticks')
  let tickD = ''
  const tickR = (r0 - GAP * 0.5) * 0.9
  for (let k = 0; k < 48; k++) { const a = (k / 48) * Math.PI * 2, l = k % 6 === 0 ? 3.2 : 1.6; tickD += `M ${pt(a, tickR)} L ${pt(a, tickR - l)} ` }
  ticks.setAttribute('d', tickD.trim())
  disc.append(holeEl, holeLip, sheen, ticks)
  pie.append(disc)

  // The hub's lines: the tool's name, its magazine, its silhouette, and the slot's category with its arrows or number.
  const middle = document.createElement('div'), word = document.createElement('span'), ammoEl = document.createElement('span'), hubIc = document.createElement('span')
  const foot = document.createElement('span'), cat = document.createElement('span'), varEl = document.createElement('span'), slotNo = document.createElement('span')
  middle.className = 'middle'
  word.className = 'word'; ammoEl.className = 'ammo'; hubIc.className = 'hub-ic'
  foot.className = 'foot'; cat.className = 'cat'; varEl.className = 'var'; slotNo.className = 'slotno'
  for (const e of [word, ammoEl, hubIc, cat, slotNo]) e.setAttribute('aria-hidden', 'true')
  const arrow = (by: number, glyph: string, name: string) => {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'hub-arrow'
    b.textContent = glyph
    b.setAttribute('aria-label', name)
    b.tabIndex = -1
    b.addEventListener('click', (e) => { e.stopPropagation(); opts.onCycle?.(by) })
    return b
  }
  const ofText = document.createElement('span')
  varEl.append(arrow(-1, '‹', `Previous ${opts.thing ?? 'tool'} in this slot`), ofText, arrow(1, '›', `Next ${opts.thing ?? 'tool'} in this slot`))
  varEl.hidden = true
  slotNo.hidden = true
  foot.append(cat, varEl, slotNo)
  middle.append(word, ammoEl, hubIc, foot)
  pie.append(middle)
  const dotEl = document.createElement('div')
  dotEl.className = 'dot'
  pie.append(dotEl)

  // Each entry's tag, picture and name (or compact icon + number on dense wheels of more than nine, with the full name in the hub).
  const band = n > 9 ? 0.73 : ((r0 + R) / 2) / 104 + 0.012
  const shown = [...names], ofs: (string | undefined)[] = names.map(() => undefined), ammos: (string | null)[] = names.map(() => null)
  const tags = names.map((_, i) => opts.tags?.[i] ?? '')
  const blank = new Set<number>()
  const slotKey = (i: number) => i < 9 ? String(i + 1) : i === 9 ? '0' : i === 10 ? '-' : i === 11 ? '=' : String(i + 1)
  const paint = (b: HTMLButtonElement, i: number) => {
    const name = shown[i], of = ofs[i], empty = blank.has(i)
    b.setAttribute('aria-label', empty ? `${slotKey(i)} ${tags[i]}: empty` : `${tags[i] ? `${slotKey(i)} ${tags[i]}: ` : ''}${name}${of ? `, ${of}` : ''}`)
    const pic = !empty && ICONS[name] ? toolIcon(name, 'slot-ic') : `<span class="glyph" aria-hidden="true"></span>`
    // (Where it is among its slot's tools goes on a line of its own under the name: beside it, it widened the tile's label into its neighbour's.)
    b.innerHTML = `<span class="tag"><span class="n">${slotKey(i)}</span>${tags[i] ? '<span class="sep">·</span><span class="cat"></span>' : ''}</span>${pic}<span class="label"><span class="name"></span></span>${of && !empty ? '<span class="of"></span>' : ''}`
    const catEl = b.querySelector('.cat')
    if (catEl) catEl.textContent = tags[i]
    b.querySelector('.name')!.textContent = empty ? '' : name
    if (of && !empty) b.querySelector('.of')!.textContent = of
    if (!ICONS[name] || empty) b.querySelector('.glyph')!.textContent = empty ? '' : name.slice(0, 1).toUpperCase()
  }
  const slots = names.map((_, i) => {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'slot'
    b.dataset.i = String(i)
    b.setAttribute('aria-keyshortcuts', i < 9 ? String(i + 1) : i === 9 ? '0' : i === 10 ? '-' : i === 11 ? '=' : '')
    paint(b, i)
    b.style.left = `${50 + Math.cos(mid(i)) * band * 50}%`
    b.style.top = `${50 + Math.sin(mid(i)) * band * 50}%`
    pie.append(b)
    return b
  })

  const idle = opts.idle ?? 'Unarmed'
  let marked = -1, inHand = -1, hubPic = ''
  const tell = () => {
    const i = marked >= 0 ? marked : inHand
    const empty = i >= 0 && blank.has(i)
    const of = i < 0 || empty ? undefined : ofs[i]
    const tool = i < 0 ? idle : empty ? '' : shown[i] ?? ''
    cat.textContent = i < 0 ? '' : tags[i]
    word.textContent = i < 0 ? idle : empty ? 'Empty' : tool
    ammoEl.textContent = i < 0 || empty ? '' : ammos[i] ?? ''
    // (The silhouette is rewritten only when the tool changes: tell runs as the pointer sweeps the bays.)
    const pic = tool && ICONS[tool] ? tool : ''
    if (pic !== hubPic) { hubPic = pic; hubIc.innerHTML = pic ? toolIcon(pic, 'hub-svg') : '' }
    // Under the category: `‹ 1/2 ›` where the slot holds more than one tool, else `SLOT <N>`.
    varEl.hidden = !of
    if (of) ofText.textContent = of
    slotNo.hidden = Boolean(of) || i < 0
    if (i >= 0) slotNo.textContent = `Slot ${slotKey(i)}`
  }
  const mark = (i: number) => {
    if (i === marked) return
    if (marked >= 0) { tiles[marked].classList.remove('at'); wedges[marked].classList.remove('at'); slots[marked].classList.remove('at'); leds[marked].classList.remove('on') }
    marked = i
    if (n === 8) pie.setAttribute('data-vx-value', String((i + 1) / 8))
    // (Only the marked bay's own groove lights: the eight grooves are all drawn at rest, none appears from nowhere.)
    if (i >= 0) { tiles[i].classList.add('at'); wedges[i].classList.add('at'); slots[i].classList.add('at'); leds[i].classList.add('on') }
    tell()
  }
  const held = (i: number) => { inHand = i; slots.forEach((s, j) => { s.classList.toggle('mine', j === i); s.setAttribute('aria-pressed', String(j === i)) }); tell() }
  const towards = (dx: number, dy: number, dead = 0) => {
    if (Math.hypot(dx, dy) <= dead || n === 0) return -1
    const a = Math.atan2(dy, dx) + Math.PI / 2 + step / 2
    return ((Math.floor(a / step) % n) + n) % n
  }
  const geometry = () => { const b = pie.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2, r: b.width / 2 } }
  return {
    el,
    slots,
    show(on) { el.classList.toggle('on', on); if (!on) { mark(-1); dotEl.classList.remove('on') } },
    mark,
    held,
    towards,
    at(x, y, inside = false) { const g = geometry(), d = Math.hypot(x - g.x, y - g.y); if (inside && d > g.r * 1.04) return -1; return towards(x - g.x, y - g.y, g.r * hole * (R / 104)) },
    get geometry() { return geometry() },
    dot(at) {
      dotEl.classList.toggle('on', !!at)
      if (at) dotEl.style.translate = `${(at[0] * 50).toFixed(2)}cqi ${(at[1] * 50).toFixed(2)}cqi`
    },
    set(i, name, of) {
      if (shown[i] === name && ofs[i] === of) return
      shown[i] = name; ofs[i] = of; paint(slots[i], i); tell()
    },
    pinned(i, on) { slots[i]?.classList.toggle('pinned', on) },
    empty(i, on) {
      if (blank.has(i) === on) return
      if (on) blank.add(i); else blank.delete(i)
      tiles[i]?.classList.toggle('empty', on); slots[i]?.classList.toggle('empty', on)
      if (slots[i]) { slots[i].disabled = on; paint(slots[i], i) }
      tell()
    },
    ammo(i, text) {
      if ((ammos[i] ?? null) === text) return
      ammos[i] = text
      if (i === (marked >= 0 ? marked : inHand)) tell()
    },
  }
}
