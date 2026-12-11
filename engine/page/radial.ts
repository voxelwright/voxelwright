// The weapon wheel (#1330, UI v1): a smoked machined octagon over the middle of the picture. Eight milled tiles of
// smoked graphite stand round a dark octagonal hub with gaps between them; each holds its slot's number and name
// (`1 · Longarm I`), a crisp voxel silhouette of the tool it is on, the tool's name and where it is among its slot's
// tools (`1/2`). The marked tile lifts outward and a segmented Golden Gate Vermilion LED strip lights along its rim;
// the hub reads the category, the tool's name, its magazine (`20 / ∞`, only when the game knows it) and `‹ 1/2 ›`
// arrows that go through the slot's tools. Behind the wheel the world is blurred. It draws and resolves; who opens it,
// what each slot holds and what a choice does are the caller's (play-hud.ts). A direction picks: from the middle, past
// the hub, anywhere on the screen. While it is open a single-player world runs at `WHEEL_TIME_SCALE` (`wheelTimeScale`,
// folded into the world's one pace by main/combat-spells.ts `worldPace`).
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

const STYLE = /* css */ `
.radial { position: absolute; inset: env(safe-area-inset-top, 0px) env(safe-area-inset-right, 0px) env(safe-area-inset-bottom, 0px) env(safe-area-inset-left, 0px); display: grid; place-items: center; pointer-events: none; visibility: hidden; }
.radial.on { visibility: visible; }
/* The world behind the wheel, blurred so the smoked tiles read over a sunlit street (#1330). Instant, as the wheel is. */
.radial .veil { position: fixed; inset: 0; pointer-events: none; opacity: 0; background: rgb(6 9 13 / 0.26); backdrop-filter: blur(7px) saturate(1.08); -webkit-backdrop-filter: blur(7px) saturate(1.08); }
.radial.on .veil { opacity: 1; }
/* 0 ms open and close (data-vx-instant): the wheel is a tool, not a show. */
.radial .pie { --d: min(500px, max(290px, 62vmin)); position: relative; inline-size: var(--d); block-size: var(--d); container-type: size; pointer-events: none; opacity: 0; touch-action: none; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; }
.radial.on .pie { opacity: 1; pointer-events: auto; }
@media (pointer: coarse) { .radial .pie { --d: min(392px, 92vw, calc(100dvh - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 16px)); } }
.radial svg.disc { position: absolute; inset: 0; inline-size: 100%; block-size: 100%; overflow: visible; filter: drop-shadow(0 14px 26px rgb(0 0 0 / 0.5)); }
.radial .outer-bezel { fill: none; stroke: rgb(196 222 236 / 0.16); stroke-width: 0.8; }
.radial .outer-well { fill: none; stroke: rgb(0 0 0 / 0.42); stroke-width: 0.8; }
/* A tile: smoked graphite glass inside a thin anodized rim, its corners cut. */
.radial .tile { transition: translate 70ms cubic-bezier(0.23, 1, 0.32, 1); }
.radial .wedge { fill: rgb(22 25 30 / 0.80); stroke: rgb(196 214 226 / 0.20); stroke-width: 0.7; stroke-linejoin: miter; transition: fill 55ms linear; }
.radial .tile.at { translate: var(--lift-x, 0) var(--lift-y, 0); }
/* Lit: warm Vermilion bounce on the inner bevel. */
.radial .tile.at .wedge { fill: rgb(46 28 24 / 0.90); stroke: rgb(255 122 85 / 0.55); }
.radial .tile.empty .wedge { fill: rgb(12 14 17 / 0.70); }
.radial .bolt { fill: rgb(10 12 15 / 0.85); stroke: rgb(170 188 200 / 0.42); stroke-width: 0.45; }
.radial .hole { fill: rgb(10 12 16 / 0.86); stroke: rgb(196 214 226 / 0.22); stroke-width: 0.8; }
.radial .ring { fill: none; stroke: rgb(0 0 0 / 0.6); stroke-width: 1.2; }
.radial .ring-hi { fill: none; stroke: rgb(255 79 36 / 0.38); stroke-width: 0.6; }
.radial .ticks { fill: none; stroke: rgb(214 226 236 / 0.30); stroke-width: 0.55; }
/* The segmented Golden Gate Vermilion LED strip along the marked tile's rim. */
.radial .rim { translate: var(--lift-x, 0) var(--lift-y, 0); fill: none; stroke: var(--vx-vermilion, #ff4f24); stroke-width: 1.7; stroke-dasharray: 2.1 1.15; stroke-linecap: butt; stroke-linejoin: miter; opacity: 0; filter: drop-shadow(0 0 2.2px rgb(255 79 36 / 0.95)) drop-shadow(0 0 5px rgb(255 79 36 / 0.45)); }
.radial .rim.on { opacity: 1; }
.radial .slot { position: absolute; left: 0; top: 0; inline-size: max-content; max-inline-size: 24cqi; translate: -50% -50%; display: grid; justify-items: center; gap: 0.7cqi; padding: 0; margin: 0; border: 0; background: none; color: #eef1f4; font: 700 clamp(10px, 2.7cqi, 13.5px)/1.12 var(--vx-font, "IBM Plex Sans", system-ui), system-ui, sans-serif; letter-spacing: 0.03em; text-transform: uppercase; text-shadow: 0 1px 2px rgb(0 0 0 / 0.72); cursor: pointer; pointer-events: none; opacity: 0.84; -webkit-tap-highlight-color: transparent; }
.radial .slot .tag { display: flex; gap: 0.3em; align-items: baseline; white-space: nowrap; font: 600 clamp(9px, 2.15cqi, 11px)/1 var(--vx-font, "IBM Plex Sans", system-ui), system-ui, sans-serif; letter-spacing: 0.06em; color: rgb(214 226 236 / 0.72); }
.radial .slot .n { font: 700 1em/1 var(--vx-mono, ui-monospace, monospace); font-variant-numeric: tabular-nums; }
.radial .slot svg { inline-size: 15cqi; block-size: 7.5cqi; fill: #f2f4f6; filter: drop-shadow(0 1px 1.5px rgb(0 0 0 / 0.6)); }
.radial .slot .glyph { display: grid; place-items: center; inline-size: 7cqi; block-size: 7cqi; border: 1.5px solid rgb(214 226 236 / 0.38); font-size: 3.2cqi; color: rgb(214 226 236 / 0.6); }
.radial .slot .label { display: flex; align-items: baseline; gap: 0.35em; white-space: nowrap; max-inline-size: 24cqi; }
.radial .slot .name { overflow: hidden; text-overflow: ellipsis; }
.radial .slot .of { font: 600 clamp(9px, 2.15cqi, 11px)/1 var(--vx-mono, ui-monospace, monospace); font-variant-numeric: tabular-nums; color: rgb(226 234 240 / 0.72); text-transform: none; }
.radial .slot.at { opacity: 1; color: #ffffff; }
.radial .slot.at .tag { color: rgb(255 214 200 / 0.9); }
.radial .slot.empty { opacity: 0.42; cursor: default; }
/* The one in hand: a lit Vermilion diffuser bar under its name (never a stray dot beside it, #255). */
.radial .slot.mine .label { position: relative; }
.radial .slot.mine .label::after { content: ''; position: absolute; left: 50%; top: 100%; translate: -50% 0; margin-top: 0.28em; inline-size: 1.65em; block-size: 2px; background: var(--vx-vermilion, #ff4f24); box-shadow: 0 0 6px rgb(255 79 36 / 0.72); }
.radial .slot.pinned .tag::before { content: ''; align-self: center; inline-size: 0.5em; block-size: 0.5em; background: var(--vx-vermilion, #ff4f24); box-shadow: 0 0 4px rgb(255 79 36 / 0.75); }
.radial .pie.dense .slot { max-inline-size: 13cqi; gap: 0.45cqi; }
.radial .pie.dense .slot svg { inline-size: 11cqi; block-size: 5.5cqi; }
.radial .pie.dense .slot .glyph { inline-size: 5.5cqi; block-size: 5.5cqi; font-size: 2.6cqi; }
.radial .pie.dense .slot :is(.name, .tag .cat, .tag .sep) { display: none; }
.radial .slot:focus-visible { outline: 2px solid var(--vx-hw-focus, #f4f7fa); outline-offset: 3px; }
/* The hub: category, name, magazine and the slot's arrows. Nothing on it the game does not know. */
.radial .middle { position: absolute; left: 50%; top: 50%; translate: -50% -50%; inline-size: 33cqi; display: grid; justify-items: center; gap: 0.8cqi; text-align: center; pointer-events: none; color: #f4f1ec; font: 800 clamp(12px, 3.5cqi, 17px)/1.06 var(--vx-font, "IBM Plex Sans", system-ui), system-ui, sans-serif; letter-spacing: 0.03em; text-transform: uppercase; text-shadow: 0 1px 2px rgb(0 0 0 / 0.75); }
.radial .middle .cat { font: 600 clamp(9px, 2.3cqi, 11.5px)/1 var(--vx-font, "IBM Plex Sans", system-ui), system-ui, sans-serif; letter-spacing: 0.08em; color: rgb(214 226 236 / 0.7); }
.radial .middle .word { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; max-inline-size: 100%; overflow-wrap: anywhere; }
.radial .middle .ammo { font: 700 clamp(16px, 5.4cqi, 28px)/1 var(--vx-mono, ui-monospace, monospace); font-variant-numeric: tabular-nums; color: var(--vx-hw-accent-ink, #ff6a2e); text-shadow: 0 0 10px rgb(255 79 36 / 0.45); }
.radial .middle .ammo:empty, .radial .middle .var[hidden] { display: none; }
.radial .middle .var { display: flex; align-items: center; gap: 0.2em; font: 600 clamp(10px, 2.5cqi, 12px)/1 var(--vx-mono, ui-monospace, monospace); font-variant-numeric: tabular-nums; color: rgb(226 234 240 / 0.86); }
.radial .middle .hub-arrow { pointer-events: auto; display: grid; place-items: center; inline-size: 5.2cqi; block-size: 5.2cqi; min-inline-size: 22px; min-block-size: 22px; padding: 0; border: 0; background: none; color: inherit; font: inherit; cursor: pointer; touch-action: manipulation; }
@media (pointer: coarse) { .radial .middle .hub-arrow { min-inline-size: 44px; min-block-size: 44px; } }
@media (hover: hover) and (pointer: fine) { .radial .middle .hub-arrow:hover { color: var(--vx-vermilion-hi, #ff7a55); } }
.radial .middle .hub-arrow:focus-visible { outline: 2px solid var(--vx-hw-focus, #f4f7fa); outline-offset: 1px; }
.radial .dot { position: absolute; left: 50%; top: 50%; inline-size: 7px; block-size: 7px; margin: -3.5px 0 0 -3.5px; background: var(--vx-vermilion, #ff4f24); box-shadow: 0 0 8px rgb(255 79 36 / 0.8), 0 0 0 1.5px rgb(8 11 14 / 0.75); pointer-events: none; opacity: 0; }
.radial .dot.on { opacity: 0.95; }
@media (prefers-reduced-transparency: reduce) {
  .radial .veil { backdrop-filter: none; -webkit-backdrop-filter: none; background: rgb(6 9 13 / 0.62); }
  .radial .wedge { fill: #1a1d22; }
  .radial .tile.at .wedge { fill: #3a221c; }
  .radial .tile.empty .wedge { fill: #101215; }
  .radial .hole { fill: #0c0f13; }
}
html[data-vx-solid="1"] .radial .veil { backdrop-filter: none; -webkit-backdrop-filter: none; background: rgb(6 9 13 / 0.62); }
html[data-vx-solid="1"] .radial .wedge { fill: #1a1d22; }
html[data-vx-solid="1"] .radial .tile.at .wedge { fill: #3a221c; }
html[data-vx-solid="1"] .radial .tile.empty .wedge { fill: #101215; }
html[data-vx-solid="1"] .radial .hole { fill: #0c0f13; }
@media (prefers-contrast: more) {
  .radial .wedge, .radial .hole { stroke: #f0f4f8; }
  .radial .slot { opacity: 0.95; }
}
@media (prefers-reduced-motion: reduce) { .radial .tile, .radial .wedge { transition: none; } .radial :is(.tile.at, .rim) { translate: none; } }
html[data-vx-motion="reduce"] .radial :is(.tile, .wedge) { transition: none !important; }
html[data-vx-motion="reduce"] .radial :is(.tile.at, .rim) { translate: none !important; }
`

export interface RadialOptions {
  /** Each entry's slot name, shown over its picture after its number (`1 · Longarm I`) and in the hub as the category. */
  readonly tags?: readonly string[]
  /** The hub's arrows were pressed: go through the marked slot's tools (-1 back, 1 on). */
  readonly onCycle?: (by: number) => void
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
/** The tiles' outer apothem and the gap milled between them (view-box units of a 208 box). */
const R = 96, GAP = 2.4, CHAMFER = 3.2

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
  el.append(veil, pie)

  // The machined octagon in a box of 208: tiles out to an apothem of 96 inside a thin outer bezel at 103.
  const disc = document.createElementNS(SVG, 'svg')
  disc.setAttribute('class', 'disc')
  disc.setAttribute('viewBox', '-104 -104 208 208')
  disc.setAttribute('aria-hidden', 'true')
  const r0 = R * hole
  const sides = Math.max(3, n)
  const pt = (a: number, r: number) => `${f3(Math.cos(a) * r)} ${f3(Math.sin(a) * r)}`
  const poly = (r: number, count: number, startAngle: number) =>
    Array.from({ length: count }, (_, k) => pt(startAngle + (k * Math.PI * 2) / count, r)).join(' ')
  const outerBezel = document.createElementNS(SVG, 'polygon')
  outerBezel.setAttribute('class', 'outer-bezel')
  outerBezel.setAttribute('points', poly(103 / Math.cos(Math.PI / sides), sides, -Math.PI / 2 - Math.PI / sides))
  const outerWell = document.createElementNS(SVG, 'polygon')
  outerWell.setAttribute('class', 'outer-well')
  outerWell.setAttribute('points', poly(99 / Math.cos(Math.PI / sides), sides, -Math.PI / 2 - Math.PI / sides))
  disc.append(outerBezel, outerWell)

  // Each tile: the band between the hub's edge and the outer edge, cut back from the seams by half the gap, its corners chamfered.
  const corners = names.map((_, i) => {
    const u = mid(i), a0 = u - step / 2, a1 = u + step / 2
    // (A seam's side: the line along the seam's ray, moved GAP/2 into the tile, `na` its normal into the tile.)
    const n0 = a0 + Math.PI / 2, n1 = a1 - Math.PI / 2
    const innerA = meet(u, r0 + GAP * 0.5, n0, GAP / 2), outerA = meet(u, R, n0, GAP / 2)
    const outerB = meet(u, R, n1, GAP / 2), innerB = meet(u, r0 + GAP * 0.5, n1, GAP / 2)
    return [innerA, outerA, outerB, innerB] as const
  })
  const tiles: SVGGElement[] = [], wedges: SVGPathElement[] = []
  names.forEach((_, i) => {
    const g = document.createElementNS(SVG, 'g')
    g.setAttribute('class', 'tile')
    // (Lifted outward along its middle when marked: "elevates along Z", seen from the front.)
    g.style.setProperty('--lift-x', `${f3(Math.cos(mid(i)) * 2.2)}px`)
    g.style.setProperty('--lift-y', `${f3(Math.sin(mid(i)) * 2.2)}px`)
    const p = document.createElementNS(SVG, 'path')
    p.setAttribute('class', 'wedge')
    const pts = n >= 3 ? chamfered(corners[i], CHAMFER) : []
    p.setAttribute('d', pts.length ? `M ${pts.map(([x, y]) => `${f3(x)} ${f3(y)}`).join(' L ')} Z` : `M ${pt(0, R)} A ${R} ${R} 0 1 1 ${pt(Math.PI, R)} A ${R} ${R} 0 1 1 ${pt(0, R)} Z`)
    g.append(p)
    // Two recessed bolts in the tile's outer corners.
    if (n >= 3) for (const [cx, cy] of [corners[i][1], corners[i][2]]) {
      const towardMid = Math.atan2(-cy, -cx), b = document.createElementNS(SVG, 'circle')
      const along = (cx === corners[i][1][0] ? 1 : -1)
      const tx = Math.cos(mid(i) + (along * Math.PI) / 2), ty = Math.sin(mid(i) + (along * Math.PI) / 2)
      b.setAttribute('class', 'bolt')
      b.setAttribute('cx', f3(cx + Math.cos(towardMid) * 4.6 + tx * 3.2))
      b.setAttribute('cy', f3(cy + Math.sin(towardMid) * 4.6 + ty * 3.2))
      b.setAttribute('r', '1.25')
      g.append(b)
    }
    disc.append(g)
    tiles.push(g)
    wedges.push(p)
  })
  // The hub: an octagon of dark glass, its rim, a Vermilion hairline and fine ticks round it.
  const hubSides = sides
  const hubR = (r0 - GAP * 0.5) / Math.cos(Math.PI / hubSides)
  const holeEl = document.createElementNS(SVG, 'polygon'), ring = document.createElementNS(SVG, 'polygon'), ringHi = document.createElementNS(SVG, 'polygon'), ticks = document.createElementNS(SVG, 'path'), rim = document.createElementNS(SVG, 'path')
  const hubPts = poly(hubR, hubSides, -Math.PI / 2 - Math.PI / hubSides)
  holeEl.setAttribute('class', 'hole'); holeEl.setAttribute('points', hubPts)
  ring.setAttribute('class', 'ring'); ring.setAttribute('points', hubPts)
  ringHi.setAttribute('class', 'ring-hi'); ringHi.setAttribute('points', poly(hubR - 2.6, hubSides, -Math.PI / 2 - Math.PI / hubSides))
  ticks.setAttribute('class', 'ticks')
  let tickD = ''
  const tickR = (r0 - GAP * 0.5) * 0.9
  for (let k = 0; k < 48; k++) { const a = (k / 48) * Math.PI * 2, l = k % 6 === 0 ? 3.2 : 1.6; tickD += `M ${pt(a, tickR)} L ${pt(a, tickR - l)} ` }
  ticks.setAttribute('d', tickD.trim())
  rim.setAttribute('class', 'rim')
  disc.append(holeEl, ring, ringHi, ticks, rim)
  pie.append(disc)

  // The hub's words: category, name, magazine, and the slot's arrows.
  const middle = document.createElement('div'), cat = document.createElement('span'), word = document.createElement('span'), ammoEl = document.createElement('span'), varEl = document.createElement('span')
  middle.className = 'middle'
  cat.className = 'cat'; word.className = 'word'; ammoEl.className = 'ammo'; varEl.className = 'var'
  cat.setAttribute('aria-hidden', 'true'); word.setAttribute('aria-hidden', 'true'); ammoEl.setAttribute('aria-hidden', 'true')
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
  varEl.append(arrow(-1, '‹', 'Previous tool in this slot'), ofText, arrow(1, '›', 'Next tool in this slot'))
  varEl.hidden = true
  middle.append(cat, word, ammoEl, varEl)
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

  let marked = -1, inHand = -1
  const tell = () => {
    const i = marked >= 0 ? marked : inHand
    if (i < 0) {
      cat.textContent = ''
      word.textContent = 'Unarmed'
      ammoEl.textContent = ''
      varEl.hidden = true
      return
    }
    const empty = blank.has(i)
    cat.textContent = tags[i]
    word.textContent = empty ? 'Empty' : shown[i] ?? ''
    ammoEl.textContent = empty ? '' : ammos[i] ?? ''
    const of = empty ? undefined : ofs[i]
    varEl.hidden = !of
    if (of) ofText.textContent = of
  }
  const mark = (i: number) => {
    if (i === marked) return
    if (marked >= 0) { tiles[marked].classList.remove('at'); wedges[marked].classList.remove('at'); slots[marked].classList.remove('at') }
    marked = i
    if (i >= 0) {
      tiles[i].classList.add('at'); wedges[i].classList.add('at'); slots[i].classList.add('at')
      // The LED strip: along the tile's two sides and its outer edge, a little inside its rim (not along the hub).
      if (n >= 3) {
        const c = corners[i], inset = 1.6, cx = Math.cos(mid(i)) * (r0 + R) / 2, cy = Math.sin(mid(i)) * (r0 + R) / 2
        const pull = ([x, y]: readonly [number, number]) => { const dx = cx - x, dy = cy - y, l = Math.hypot(dx, dy) || 1; return [x + (dx / l) * inset, y + (dy / l) * inset] as const }
        const pts = chamfered(c.map(pull), CHAMFER - 0.6)
        // (The chamfered ring runs inner-A, A', outer-A ... : drop the two points on the inner edge's ends to leave it open there.)
        const open = [...pts.slice(1), pts[0]].slice(0, pts.length - 2)
        rim.setAttribute('d', `M ${open.map(([x, y]) => `${f3(x)} ${f3(y)}`).join(' L ')}`)
        rim.style.setProperty('--lift-x', `${f3(Math.cos(mid(i)) * 2.2)}px`)
        rim.style.setProperty('--lift-y', `${f3(Math.sin(mid(i)) * 2.2)}px`)
      } else rim.setAttribute('d', '')
    }
    rim.classList.toggle('on', i >= 0 && n > 1)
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
