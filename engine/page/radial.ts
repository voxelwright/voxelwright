// A pie menu over the middle of the picture (owner, November 24: "like this", a game's buy wheel): a dark disc cut
// into wedges, each with a white picture and its name, a ring round the middle, an arc on the rim that follows the
// hand, and the marked entry's name in the middle. It draws and resolves; who opens it and what a choice does is the
// caller's (play-hud.ts). A direction picks: from the middle, past the ring, anywhere on the screen.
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
  'Six-Seven Pistol': '<path d="M10 10h38v5H27l-3 12h-8l3-12h-9z"/><rect x="16" y="8" width="26" height="3" rx="1"/>',
  'Deagle .50': '<path d="M8 9h44v6H29l-4 13H15l4-13H8z"/><path d="M20 7h28v3H20z"/>',
  'Mac-10': '<rect x="14" y="10" width="24" height="8" rx="1.5"/><rect x="38" y="12" width="16" height="3" rx="1"/><rect x="22" y="18" width="6" height="12" rx="1"/><path d="M14 12H6v5" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round"/>',
  AK47: '<path d="M2 16l10-4h28v-2h12v2h10v3H42l-4 3h-7l3 9h-6l-4-9h-6l-2 6h-5l2-6H10l-8 3z"/><rect x="26" y="8" width="12" height="2.5" rx="1"/>',
  AWP: '<path d="M2 17l11-4h22v-1.5h26v2.5H40l-5 3h-9l-3 5h-6l2-5H10l-8 3z"/><rect x="18" y="6.5" width="18" height="3.5" rx="1.2"/><rect x="24" y="10" width="2" height="2.5"/><rect x="31" y="10" width="2" height="2.5"/>',
  Rocket: '<rect x="6" y="11" width="44" height="9" rx="2"/><path d="M50 9h6l4 6.5-4 6.5h-6z"/><rect x="18" y="20" width="5" height="8" rx="1"/><path d="M6 12L1 9v13l5-3z" fill-opacity=".55"/>',
  Laser: '<rect x="2" y="12" width="18" height="8" rx="2"/><path d="M20 15h18l10-10 2 2-10 10 2 2H20z"/><path d="M48 5l12 22" stroke="#fff" stroke-width="2" stroke-linecap="round" fill="none" stroke-opacity=".6"/>',
  Grapple: '<path d="M4 28C14 20 26 14 40 12" fill="none" stroke="#fff" stroke-width="2.5" stroke-linecap="round"/><path d="M44 4v18M44 22c-5 0-8-3-8-7M44 22c5 0 8-3 8-7M44 4l-4 4M44 4l4 4" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round"/>',
  Tennis: '<ellipse cx="19" cy="15" rx="15" ry="11" fill="none" stroke="#fff" stroke-width="3"/><path d="M11 6.5v17M15 5v20M19 4.5v21M23 5v20M27 6.5v17M7 10h24M5.5 15h27M7 20h24" fill="none" stroke="#fff" stroke-width="1.4" stroke-opacity=".8"/><path d="M32 9.5L42 15l-10 5.5" fill="none" stroke="#fff" stroke-width="2.6" stroke-linejoin="round"/><rect x="41" y="13" width="21" height="4" rx="2"/><rect x="50" y="12" width="12" height="6" rx="2"/><circle cx="45.5" cy="6" r="5"/><path d="M42 3c2.4 1.6 2.4 4.4 0 6" fill="none" stroke="#0c0e14" stroke-width="1.2" stroke-opacity=".5"/>',
  Wand: '<path d="M8 28L40 10" stroke="#fff" stroke-width="4.5" stroke-linecap="round"/><path d="M47 1l2.2 5.8L55 9l-5.8 2.2L47 17l-2.2-5.8L39 9l5.8-2.2z"/><path d="M58 17l1 2.6 2.6 1-2.6 1-1 2.6-1-2.6-2.6-1 2.6-1z"/><path d="M34 2l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z"/>',
  Holstered: '<path d="M23 14v9a9 9 0 0 0 18 0V11.5a1.8 1.8 0 0 0-3.6 0V16h-1.4V8.5a1.8 1.8 0 0 0-3.6 0V16H31V7.5a1.8 1.8 0 0 0-3.6 0V16H26v-5.5a1.8 1.8 0 0 0-3 0z" fill="none" stroke="#fff" stroke-width="2" stroke-linejoin="round"/>',
}
const ICONS = TOOL_ICONS

const STYLE = /* css */ `
.radial { position: absolute; inset: env(safe-area-inset-top, 0px) env(safe-area-inset-right, 0px) env(safe-area-inset-bottom, 0px) env(safe-area-inset-left, 0px); display: grid; place-items: center; pointer-events: none; visibility: hidden; }
.radial.on { visibility: visible; }
.radial .pie { --d: min(440px, max(280px, 58vmin)); position: relative; inline-size: var(--d); block-size: var(--d); container-type: size; pointer-events: none; opacity: 0; scale: 0.96; transition: opacity 65ms ease-in, scale 65ms ease-in; touch-action: none; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; }
.radial.on .pie { opacity: 1; scale: 1; pointer-events: auto; transition: opacity 90ms cubic-bezier(0.23, 1, 0.32, 1), scale 110ms cubic-bezier(0.23, 1, 0.32, 1); }
@media (pointer: coarse) { .radial .pie { --d: min(392px, 90vw, calc(100dvh - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 24px)); } }
.radial svg.disc { position: absolute; inset: 0; inline-size: 100%; block-size: 100%; overflow: visible; filter: drop-shadow(0 14px 28px rgb(0 0 0 / 0.56)); }
.radial .outer-bezel { fill: rgb(32 42 50 / 0.88); stroke: rgb(196 222 236 / 0.28); stroke-width: 1.1; }
.radial .outer-well { fill: rgb(12 16 20 / 0.90); stroke: rgb(0 0 0 / 0.75); stroke-width: 0.9; }
.radial .wedge { fill: rgb(28 33 39 / 0.86); transition: fill 55ms linear; }
.radial .wedge.at { fill: rgb(34 56 59 / 0.96); }
.radial .seam { stroke: rgb(8 11 14 / 0.92); stroke-width: 1.5; vector-effect: non-scaling-stroke; }
.radial .hole { fill: rgb(14 18 23 / 0.84); }
.radial .ring { fill: none; stroke: rgb(196 222 236 / 0.34); stroke-width: 1.3; }
.radial .ring-hi { fill: none; stroke: var(--vx-hw-cyan, #6ef7e6); stroke-width: 0.8; opacity: 0.35; }
.radial .rim { fill: none; stroke: var(--vx-hw-cyan, #6ef7e6); stroke-width: 2.3; stroke-linecap: butt; opacity: 0; transition: opacity 55ms linear; filter: drop-shadow(0 0 2.5px rgb(110 247 230 / 0.88)); }
.radial .rim.on { opacity: 1; }
.radial .slot { position: absolute; left: 0; top: 0; inline-size: max-content; max-inline-size: 28cqi; translate: -50% -50%; display: grid; justify-items: center; gap: 0.6cqi; padding: 0; margin: 0; border: 0; background: none; color: #eef2f5; font: 600 clamp(10px, 2.85cqi, 13.5px)/1.15 var(--vx-font, "IBM Plex Sans", system-ui), system-ui, sans-serif; letter-spacing: 0.03em; text-transform: uppercase; text-shadow: 0 1px 2px rgb(0 0 0 / 0.72); cursor: pointer; pointer-events: none; opacity: 0.72; transition: opacity 55ms linear, scale 90ms cubic-bezier(0.23, 1, 0.32, 1); -webkit-tap-highlight-color: transparent; }
.radial .slot svg { inline-size: 14.5cqi; block-size: 7.25cqi; fill: #eef2f5; filter: drop-shadow(0 1px 1.5px rgb(0 0 0 / 0.6)); }
.radial .slot .glyph { display: grid; place-items: center; inline-size: 6.8cqi; block-size: 6.8cqi; border: 1.5px solid #eef2f5; border-radius: 3px; font-size: 3.2cqi; }
.radial .slot .label { display: flex; align-items: baseline; gap: 0.35em; white-space: nowrap; }
.radial .slot .n { font: 600 0.78em/1 var(--vx-mono, ui-monospace, monospace); font-variant-numeric: tabular-nums; color: rgb(212 226 236 / 0.56); }
.radial .slot.at { opacity: 1; scale: 1.06; color: #ffffff; }
.radial .slot.at svg { fill: var(--vx-hw-cyan, #6ef7e6); }
/* The one in hand: a lit cyan diffuser bar under its label (never a stray dot beside it, #255). */
.radial .slot.mine .label { position: relative; }
.radial .slot.mine .label::after { content: ''; position: absolute; left: 50%; top: 100%; translate: -50% 0; margin-top: 0.28em; inline-size: 1.65em; block-size: 2px; border-radius: 1px; background: var(--vx-hw-cyan, #6ef7e6); box-shadow: 0 0 6px rgb(110 247 230 / 0.72); }
.radial .pie.dense .slot { max-inline-size: 13cqi; gap: 0.45cqi; }
.radial .slot .of { margin-top: 0.35em; font: 600 0.72em/1 var(--vx-mono, ui-monospace, monospace); font-variant-numeric: tabular-nums; color: var(--vx-hw-amber, #ffbe66); }
.radial .slot.pinned .label::before { content: ''; align-self: center; inline-size: 0.42em; block-size: 0.42em; border-radius: 1px; background: var(--vx-hw-terra-hi, #d47245); box-shadow: 0 0 4px rgb(212 114 69 / 0.75); }
.radial .pie.dense .slot svg { inline-size: 11cqi; block-size: 5.5cqi; }
.radial .pie.dense .slot .glyph { inline-size: 5.5cqi; block-size: 5.5cqi; font-size: 2.6cqi; }
.radial .pie.dense .slot .label { gap: 0; line-height: 1; }
.radial .pie.dense .slot .name { display: none; }
.radial .pie.dense .slot .n { font-size: clamp(9px, 2.2cqi, 11px); font-weight: 600; line-height: 1; color: rgb(226 236 244 / 0.74); }
.radial .slot:focus-visible { outline: 2px solid var(--vx-hw-cyan, #6ef7e6); outline-offset: 3px; border-radius: 4px; }
.radial .middle { position: absolute; left: 50%; top: 50%; translate: -50% -50%; inline-size: 29cqi; display: grid; justify-items: center; gap: 0.7cqi; text-align: center; pointer-events: none; color: #f2ede4; font: 700 clamp(12px, 3.4cqi, 16px)/1.12 var(--vx-font, "IBM Plex Sans", system-ui), system-ui, sans-serif; letter-spacing: 0.04em; text-transform: uppercase; text-shadow: 0 1px 2px rgb(0 0 0 / 0.75); }
.radial .middle small { font: 600 clamp(9px, 2.1cqi, 10.5px)/1.2 var(--vx-mono, ui-monospace, monospace); font-variant-numeric: tabular-nums; color: var(--vx-hw-amber, #ffbe66); letter-spacing: 0.05em; text-transform: uppercase; }
.radial .dot { position: absolute; left: 50%; top: 50%; inline-size: 7px; block-size: 7px; margin: -3.5px 0 0 -3.5px; border-radius: 2px; background: var(--vx-hw-cyan, #6ef7e6); box-shadow: 0 0 8px rgb(110 247 230 / 0.8), 0 0 0 1.5px rgb(8 11 14 / 0.75); pointer-events: none; opacity: 0; }
.radial .dot.on { opacity: 0.95; }
@media (prefers-reduced-transparency: reduce) {
  .radial .outer-bezel { fill: #26313a; }
  .radial .outer-well { fill: #0d1115; }
  .radial .wedge { fill: #1d2329; }
  .radial .wedge.at { fill: #1f393c; }
  .radial .hole { fill: #10151a; }
}
html[data-vx-solid="1"] .radial .outer-bezel { fill: #26313a; }
html[data-vx-solid="1"] .radial .outer-well { fill: #0d1115; }
html[data-vx-solid="1"] .radial .wedge { fill: #1d2329; }
html[data-vx-solid="1"] .radial .wedge.at { fill: #1f393c; }
html[data-vx-solid="1"] .radial .hole { fill: #10151a; }
@media (prefers-contrast: more) {
  .radial .outer-bezel, .radial .ring { stroke: #f0f4f8; }
  .radial .slot { opacity: 0.92; }
}
@media (prefers-reduced-motion: reduce) { .radial .pie, .radial.on .pie { scale: 1; transition: none; } .radial .slot, .radial .wedge, .radial .rim { transition: none; } .radial .slot.at { scale: 1; } }
html[data-vx-motion="reduce"] .radial :is(.pie, .slot, .wedge, .rim) { transition: none !important; scale: 1 !important; }
`

export interface Radial {
  /** The layer: centred in the safe area, put in place by the caller. */
  readonly el: HTMLElement
  /** One button per entry, in order (focus, keys, a reader's names): placed over its wedge's picture. */
  readonly slots: readonly HTMLButtonElement[]
  /** Shows the pie, or puts it away. */
  show(on: boolean): void
  /** Marks an entry (-1: none): its wedge lit, its name in the middle, the rim's arc over it. */
  mark(i: number): void
  /** Which entry is the one in hand (shown by a lit bar under its number, and in the middle while none is marked). */
  held(i: number): void
  /** The entry a direction points at (screen px: x right, y down), or -1 inside `dead` px of the middle. */
  towards(dx: number, dy: number, dead?: number): number
  /** The entry under a point on the screen, by direction from the pie's middle: -1 inside its ring, or past its rim when `inside`. */
  at(x: number, y: number, inside?: boolean): number
  /** Where the pie's middle is, and its radius (CSS px). */
  readonly geometry: { x: number; y: number; r: number }
  /** A dot that shows where a hand with no pointer of its own points (x right, y down, 0 to 1 of the radius), or null to hide it. */
  dot(at: [number, number] | null): void
  /** Shows another entry on a wedge (a slot whose tools are gone through in place): its picture and name, and where it is among them ("2/3"), or none. */
  set(i: number, name: string, of?: string): void
  /** Marks a wedge's entry as one the quick swap goes between (a lit dot before its number). */
  pinned(i: number, on: boolean): void
}

let styled = false
/** The ring's radius as a fraction of the pie's: inside it nothing is marked. */
const HOLE = 0.34

export function radial(names: readonly string[], label = 'Choose'): Radial {
  if (!styled) { styled = true; const s = document.createElement('style'); s.textContent = STYLE; document.head.append(s) }
  const n = names.length, step = (Math.PI * 2) / n
  /** The middle angle of entry i: the first at the top, then clockwise (screen, y down). */
  const mid = (i: number) => -Math.PI / 2 + i * step
  const el = document.createElement('div')
  el.className = 'radial'
  el.setAttribute('role', 'dialog')
  el.setAttribute('aria-label', label)
  const pie = document.createElement('div')
  pie.className = n > 9 ? 'pie dense' : 'pie'
  el.append(pie)

  // The stepped-octagonal machined hardware disc in a box of 208 (radius 98 wedges inside 103 outer chamfered bezel).
  const disc = document.createElementNS(SVG, 'svg')
  disc.setAttribute('class', 'disc')
  disc.setAttribute('viewBox', '-104 -104 208 208')
  disc.setAttribute('aria-hidden', 'true')
  const R = 96, r0 = R * HOLE
  const sides = n >= 6 ? n : 8
  const pt = (a: number, r: number) => `${(Math.cos(a) * r).toFixed(3)} ${(Math.sin(a) * r).toFixed(3)}`
  const poly = (r: number, count: number, startAngle: number) =>
    Array.from({ length: count }, (_, k) => pt(startAngle + (k * Math.PI * 2) / count, r)).join(' ')
  const outerBezel = document.createElementNS(SVG, 'polygon')
  outerBezel.setAttribute('class', 'outer-bezel')
  outerBezel.setAttribute('points', poly(103 / Math.cos(Math.PI / sides), sides, -Math.PI / 2 - Math.PI / sides))
  const outerWell = document.createElementNS(SVG, 'polygon')
  outerWell.setAttribute('class', 'outer-well')
  outerWell.setAttribute('points', poly(98.5 / Math.cos(Math.PI / sides), sides, -Math.PI / 2 - Math.PI / sides))
  disc.append(outerBezel, outerWell)
  const wedgeRadius = n >= 6 ? R / Math.cos(step / 2) : R
  const wedges = names.map((_, i) => {
    const a0 = mid(i) - step / 2, a1 = mid(i) + step / 2, big = step > Math.PI ? 1 : 0
    const p = document.createElementNS(SVG, 'path')
    p.setAttribute('class', 'wedge')
    const d = n === 1
      ? `M ${pt(0, R)} A ${R} ${R} 0 1 1 ${pt(Math.PI, R)} A ${R} ${R} 0 1 1 ${pt(0, R)} M ${pt(0, r0)} A ${r0} ${r0} 0 1 0 ${pt(Math.PI, r0)} A ${r0} ${r0} 0 1 0 ${pt(0, r0)} Z`
      : n >= 6
        ? `M ${pt(a0, r0 / Math.cos(step / 2))} L ${pt(a0, wedgeRadius)} L ${pt(a1, wedgeRadius)} L ${pt(a1, r0 / Math.cos(step / 2))} Z`
        : `M ${pt(a0, r0)} L ${pt(a0, R)} A ${R} ${R} 0 ${big} 1 ${pt(a1, R)} L ${pt(a1, r0)} A ${r0} ${r0} 0 ${big} 0 ${pt(a0, r0)} Z`
    p.setAttribute('d', d)
    disc.append(p)
    return p
  })
  if (n > 1) names.forEach((_, i) => { const a = mid(i) - step / 2, s = document.createElementNS(SVG, 'line'); s.setAttribute('class', 'seam'); const [x1, y1] = pt(a, (r0 + 0.5) / (n >= 6 ? Math.cos(step / 2) : 1)).split(' '), [x2, y2] = pt(a, wedgeRadius).split(' '); s.setAttribute('x1', x1); s.setAttribute('y1', y1); s.setAttribute('x2', x2); s.setAttribute('y2', y2); disc.append(s) })
  const hubSides = n >= 6 ? n : 8
  const hubR = r0 / Math.cos(Math.PI / hubSides)
  const hole = document.createElementNS(SVG, 'polygon'), ring = document.createElementNS(SVG, 'polygon'), ringHi = document.createElementNS(SVG, 'polygon'), rim = document.createElementNS(SVG, 'path')
  const hubPts = poly(hubR, hubSides, -Math.PI / 2 - Math.PI / hubSides)
  hole.setAttribute('class', 'hole'); hole.setAttribute('points', hubPts)
  ring.setAttribute('class', 'ring'); ring.setAttribute('points', hubPts)
  ringHi.setAttribute('class', 'ring-hi'); ringHi.setAttribute('points', poly(hubR - 2.4, hubSides, -Math.PI / 2 - Math.PI / hubSides))
  rim.setAttribute('class', 'rim')
  disc.append(hole, ring, ringHi, rim)
  pie.append(disc)

  // The middle: the marked entry's name, or the one in hand.
  const middle = document.createElement('div'), word = document.createElement('span'), hint = document.createElement('small')
  middle.className = 'middle'
  middle.setAttribute('aria-hidden', 'true')
  middle.append(word, hint)
  pie.append(middle)
  const dotEl = document.createElement('div')
  dotEl.className = 'dot'
  pie.append(dotEl)

  // Each entry's picture and name (or compact icon + number on dense wheels of more than nine, with the full name in the middle).
  const band = n > 9 ? 0.73 : (HOLE + 1) / 2 + 0.02
  const shown = [...names], ofs: (string | undefined)[] = names.map(() => undefined)
  const paint = (b: HTMLButtonElement, i: number) => {
    const name = shown[i], of = ofs[i], icon = ICONS[name]
    b.setAttribute('aria-label', of ? `${name}, ${of}` : name)
    const pic = icon ? `<svg viewBox="0 0 64 32" aria-hidden="true">${icon}</svg>` : `<span class="glyph" aria-hidden="true"></span>`
    // (Where it is among its slot's tools goes on a line of its own under the name: beside it, it widened the wedge's label into its neighbour's.)
    const slotKey = i < 9 ? String(i + 1) : i === 9 ? '0' : i === 10 ? '-' : i === 11 ? '=' : String(i + 1)
    b.innerHTML = `${pic}<span class="label"><span class="n">${slotKey}</span><span class="name"></span></span>${of ? '<span class="of"></span>' : ''}`
    b.querySelector('.name')!.textContent = name
    if (of) b.querySelector('.of')!.textContent = of
    if (!icon) b.querySelector('.glyph')!.textContent = name.slice(0, 1).toUpperCase()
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
      word.textContent = 'Holstered'
      hint.textContent = ''
      return
    }
    word.textContent = shown[i] ?? ''
    hint.textContent = (marked >= 0 && marked !== inHand ? `Take · ${marked + 1}` : 'In hand') + (marked >= 0 && ofs[marked] ? ` · ${ofs[marked]} · Q E` : '')
  }
  const mark = (i: number) => {
    if (i === marked) return
    if (marked >= 0) { wedges[marked].classList.remove('at'); slots[marked].classList.remove('at') }
    marked = i
    if (i >= 0) {
      wedges[i].classList.add('at'); slots[i].classList.add('at')
      // The glowing mint-cyan diffuser rim along the marked wedge's outer edge.
      if (n >= 6) {
        const c0 = mid(i) - step / 2, c1 = mid(i) + step / 2, rr = (R + 1.4) / Math.cos(step / 2), t = 0.04
        const x0 = Math.cos(c0) * rr, y0 = Math.sin(c0) * rr, x1 = Math.cos(c1) * rr, y1 = Math.sin(c1) * rr
        const qx0 = (x0 + (x1 - x0) * t).toFixed(3), qy0 = (y0 + (y1 - y0) * t).toFixed(3)
        const qx1 = (x1 - (x1 - x0) * t).toFixed(3), qy1 = (y1 - (y1 - y0) * t).toFixed(3)
        rim.setAttribute('d', `M ${qx0} ${qy0} L ${qx1} ${qy1}`)
      } else {
        const a0 = mid(i) - step / 2 + 0.03, a1 = mid(i) + step / 2 - 0.03, rr = R + 1.6
        rim.setAttribute('d', n === 1 ? '' : `M ${pt(a0, rr)} A ${rr} ${rr} 0 ${step > Math.PI ? 1 : 0} 1 ${pt(a1, rr)}`)
      }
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
    at(x, y, inside = false) { const g = geometry(), d = Math.hypot(x - g.x, y - g.y); if (inside && d > g.r * 1.04) return -1; return towards(x - g.x, y - g.y, g.r * HOLE) },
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
  }
}
