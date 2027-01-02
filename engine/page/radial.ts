// The weapon wheel (#1330, #1376, #2407): a machined octagonal chassis over the middle of the picture, in the player's
// Finish & Fittings enclosure (#1351, `html[data-vx-enclosure]`, live). Eight smoked-glass bays are cut into it round a
// ringed dark display. A bay holds one thing: its silhouette, its number and its name. Every bay has an LED milled into the
// chassis along its outer rim, dark at rest. The bay of what is in hand keeps its LED lit, and the bay pointed at glows round
// its walls in the enclosure's accent (Golden Gate Vermilion on Obsidian & Walnut, electric cyan on Atomic Purple). The
// display says the name, the magazine (`20 / ∞`, only when the game knows it), the silhouette and what it is, and with more
// than one page which page this is, between arrows that carry the keys bound to them (#3317). The street behind shows
// through the glass, frosted.
// It draws and resolves; who opens it, what each bay holds and what a choice does are the caller's (play-hud/tool-wheel.ts,
// emote-wheel.ts). A direction picks: from the middle, past the display, anywhere on the screen. While it is open a
// single-player world runs at `WHEEL_TIME_SCALE` (`wheelTimeScale`, folded into the world's one pace by
// main/combat-spells.ts `worldPace`).
// Where the hardware pass runs it draws the chassis, the glass and the LEDs under the page (hw-ui/wgsl/wheel.ts, #2414),
// bending the live picture, and marks the wheel `data-vx-wheel-gpu`: then the disc here, the veil and the blur step aside,
// and the silhouettes, names and input stay. Everywhere else (the lowest tier, reduced transparency, forced colours, no
// WebGPU) the page draws all of it as SVG. Both read their walls from hw-ui/wheel-shape.ts.
import { HARDWARE_OPTIONS } from '../kit/src/core/hardware-theme.js'
import { wheelAccent } from './hw-ui/theme.ts'
import { CHAMFER, CHASSIS, CORNER_WORDS, GLASS, GROOVE, INNER, LED, OUTER, RING, ROUND, SCREW, SEAM, UPRIGHT_WORDS, WHEEL_ATTR, WHEEL_BAYS } from './hw-ui/wheel-shape.ts'
import { GOLDEN_RPG } from './weapon-roster.ts'
import { WEAPON_SILHOUETTES } from './weapon-silhouettes.ts'

export { wheelAccent }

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
  // The guns are cut from their own models (weapon-silhouettes.ts). Drawn by hand: a hilt and its blade of light; a hook
  // on its line; a racket and its ball, the ball on its throat (apart from the racket, it read as a stray dot on the pie,
  // #255). The racket is strung, oval, and joins its handle by a throat: a ring on a stick read as a magnifying glass (#255).
  ...Object.fromEntries(Object.entries(WEAPON_SILHOUETTES).map(([name, d]) => [name, `<path fill-rule="evenodd" d="${d}"/>`])),
  // (The same launcher, in its metal.)
  [GOLDEN_RPG]: `<path fill="#f2bf4b" fill-rule="evenodd" d="${WEAPON_SILHOUETTES.Rocket}"/>`,
  Lightsaber: '<rect x="2" y="13" width="16" height="6" rx="2"/><rect x="17" y="12" width="3" height="8" rx="1"/><rect x="21" y="14.5" width="40" height="3" rx="1.5"/><rect x="19" y="13.5" width="43" height="5" rx="2.5" fill-opacity=".35"/>',
  Grapple: '<path d="M4 28C14 20 26 14 40 12" fill="none" stroke="#fff" stroke-width="2.5" stroke-linecap="round"/><path d="M44 4v18M44 22c-5 0-8-3-8-7M44 22c5 0 8-3 8-7M44 4l-4 4M44 4l4 4" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round"/>',
  Tennis: '<ellipse cx="19" cy="15" rx="15" ry="11" fill="none" stroke="#fff" stroke-width="3"/><path d="M11 6.5v17M15 5v20M19 4.5v21M23 5v20M27 6.5v17M7 10h24M5.5 15h27M7 20h24" fill="none" stroke="#fff" stroke-width="1.4" stroke-opacity=".8"/><path d="M32 9.5L42 15l-10 5.5" fill="none" stroke="#fff" stroke-width="2.6" stroke-linejoin="round"/><rect x="41" y="13" width="21" height="4" rx="2"/><rect x="50" y="12" width="12" height="6" rx="2"/><circle cx="45.5" cy="6" r="5"/><path d="M42 3c2.4 1.6 2.4 4.4 0 6" fill="none" stroke="#0c0e14" stroke-width="1.2" stroke-opacity=".5"/>',
  Wand: '<path d="M8 28L40 10" stroke="#fff" stroke-width="4.5" stroke-linecap="round"/><path d="M47 1l2.2 5.8L55 9l-5.8 2.2L47 17l-2.2-5.8L39 9l5.8-2.2z"/><path d="M58 17l1 2.6 2.6 1-2.6 1-1 2.6-1-2.6-2.6-1 2.6-1z"/><path d="M34 2l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z"/>',
  // Bare hands: a fist raised and turned a little, four fingers curled over the thumb laid across them.
  Fists: '<g transform="translate(32 15.5) rotate(16) scale(1.02) translate(-32 -17)"><path d="M22.6 5.4c1.1-1.5 3.7-1.5 4.7.1l.2.4V13.4h-5.7V7.6c0-.9.3-1.6.8-2.2z"/><path d="M28.6 4.1c1.1-1.6 3.9-1.6 5 0l.2.4v8.9h-5.6V4.7z"/><path d="M34.9 4.8c1.1-1.4 3.6-1.3 4.6.2l.2.4v8h-5.2V5.4z"/><path d="M40.8 6.9c1-1.2 3.2-1 4 .5.2.4.3.8.3 1.300V13.4h-4.7V7.500z"/><path d="M17.900 12.300c.6-1.500 1.700-2.600 3.100-3v4.900h13.400c2.300 0 3.700 1.300 3.700 3 0 1.800-1.400 3-3.400 3h-5.200c-1.300 0-2.300.6-2.900 1.700l-.5.9 1.100.6.400-.7c.4-.7 1-1.200 1.900-1.200h5.300c2.800 0 4.600-1.800 4.600-4.300 0-1-.3-1.900-.9-2.700h6.600v4.300c0 3.200-1.100 5.300-3.300 7.200V31.500H25.900v-4.300c-3.500-1.200-6.300-3.300-7.500-6.300-1-2.500-1.300-6.100-.5-8.600z"/></g>',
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

/** Short labels for the wheel bays and touch key. The hub, held strip and accessible names use the full name. */
export function toolCaption(name: string, surface: 'bay' | 'key'): string {
  if (name === 'Powered Strike') return 'Strike'
  if (surface === 'key' && name === 'Lightsaber') return 'Saber'
  return name
}

/** A tool's picture as a whole SVG, or nothing where it has none. */
export function toolIcon(name: string, cls = 'tool-ic'): string {
  const icon = ICONS[name]
  // (A hand-drawn picture fills its box to the edges and is solid; the guns are slim. With air round it, it weighs the same.)
  return icon ? `<svg class="${cls}" viewBox="${name in WEAPON_SILHOUETTES || name === GOLDEN_RPG ? '0 0 64 32' : '-8 -4 80 40'}" aria-hidden="true">${icon}</svg>` : ''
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

/** The colour an accent throws on a lit bay's walls: the LED's own, dimmed until the bay's white name reads over it (a cyan or an amber at full strength washed it out). */
function wallGlow(led: string): string {
  const rgb = [1, 3, 5].map((k) => Number.parseInt(led.slice(k, k + 2), 16) / 255), light = 0.2126 * rgb[0] ** 2.2 + 0.7152 * rgb[1] ** 2.2 + 0.0722 * rgb[2] ** 2.2
  const dim = Math.min(1, (0.17 / light) ** (1 / 2.2))
  return `rgb(${rgb.map((v) => Math.round(v * dim * 255)).join(' ')})`
}

/** The rule that dresses the wheel in one finish (`sel` the root it hangs from), its solid twin for reduced transparency. */
const finishRule = (sel: string, f: WheelFinish, led: string) =>
  `${sel} .radial { --rw-chassis: rgb(${f.chassis} / ${f.chassisA}); --rw-cavity: rgb(${f.cavity} / ${f.cavityA}); --rw-chassis-solid: rgb(${f.chassis}); --rw-cavity-solid: rgb(${f.cavity}); --rw-rim: ${f.rim}; --rw-bolt: ${f.bolt}; --rw-glow: ${wallGlow(led.startsWith('#') ? led : '#ff4f24')}; --rw-led: ${led}; }`
const FINISH_CSS = [
  finishRule('html', WHEEL_SMOKE, 'var(--vx-vermilion, #ff4f24)'),
  ...HARDWARE_OPTIONS.enclosure.map((e) => finishRule(`html[data-vx-enclosure="${e}"]`, WHEEL_FINISHES[e] ?? WHEEL_SMOKE, wheelAccent(e))),
].join('\n')

const STYLE = /* css */ `
${FINISH_CSS}
.radial { position: absolute; inset: env(safe-area-inset-top, 0px) env(safe-area-inset-right, 0px) env(safe-area-inset-bottom, 0px) env(safe-area-inset-left, 0px); container-type: size; display: grid; place-items: center; pointer-events: none; visibility: hidden; }
.radial.on { visibility: visible; }
/* The whole picture behind the wheel, dimmed and softened a little. Instant, as the wheel is. */
.radial .veil { position: fixed; inset: 0; pointer-events: none; opacity: 0; background: rgb(6 9 13 / 0.22); backdrop-filter: blur(1.5px); -webkit-backdrop-filter: blur(1.5px); }
.radial.on .veil { opacity: 1; }
/* 0 ms open and close (data-vx-instant): the wheel is a tool, not a show. The play HUD is zoomed at the root, so the disc is
   measured against its safe content box. */
.radial .pie { --d: min(92cqw, 70.6cqh); position: relative; inline-size: var(--d); block-size: var(--d); container-type: size; pointer-events: none; opacity: 0; touch-action: none; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; }
.radial.on .pie { opacity: 1; pointer-events: auto; }
@media (pointer: coarse) { .radial .pie { --d: min(420px, 94cqw, calc(100cqh - 12px)); } }
/* Drawn by the hardware pass, under the page: the disc is still laid out, for pointers and readers, and not painted. */
.radial[data-vx-wheel-gpu] .veil { display: none; }
.radial[data-vx-wheel-gpu] .pie::before { display: none; }
.radial[data-vx-wheel-gpu] svg.disc { visibility: hidden; }
.radial[data-vx-wheel-gpu] .slot .tag { color: rgb(238 242 245 / 0.96); }
/* The street through the glass: frosted, inside the octagon only. */
.radial .pie::before { content: ''; position: absolute; inset: 0; clip-path: polygon(29.29% 0, 70.71% 0, 100% 29.29%, 100% 70.71%, 70.71% 100%, 29.29% 100%, 0 70.71%, 0 29.29%); backdrop-filter: blur(11px) saturate(1.25); -webkit-backdrop-filter: blur(11px) saturate(1.25); }
.radial svg.disc { position: absolute; inset: 0; inline-size: 100%; block-size: 100%; overflow: visible; }
.radial .cast { fill: rgb(0 0 0 / 0.5); filter: blur(5px); translate: 0 3.5px; }
/* The chassis: one machined octagon of the enclosure's material, chamfered round its edge, its eight plates joined on the
   seams, two screws to each joint. */
.radial .chassis { fill: var(--rw-chassis); stroke: rgb(0 0 0 / 0.6); stroke-width: 0.7; stroke-linejoin: round; }
.radial .chassis-rim { fill: none; stroke: var(--rw-rim); stroke-width: 0.45; stroke-linejoin: round; }
.radial .seam { fill: none; stroke: rgb(0 0 0 / 0.55); stroke-width: 0.6; }
.radial .seam-hi { fill: none; stroke: var(--rw-rim); stroke-width: 0.35; opacity: 0.6; }
.radial .standoff { fill: var(--rw-bolt); }
.radial .standoff-seat { fill: rgb(0 0 0 / 0.62); }
.radial .standoff-cut { fill: rgb(0 0 0 / 0.72); }
/* A bay: smoked glass set into the chassis. Its top wall is in shadow and its bottom wall catches the light. */
.radial .wedge { fill: var(--rw-cavity); stroke: rgb(0 0 0 / 0.7); stroke-width: 1; stroke-linejoin: round; }
.radial .tile.empty .wedge { fill: rgb(6 7 9 / 0.72); }
/* Lit: the bay's walls glow in its LED's colour, and the light falls off across the glass. */
.radial .bounce { opacity: 0; pointer-events: none; }
.radial .bounce-stop { stop-color: var(--rw-glow); }
.radial .wall-glow { fill: none; stroke: var(--rw-glow); stroke-linejoin: round; }
.radial .glow { filter: blur(3px); }
.radial .wall-hot { fill: none; stroke: color-mix(in srgb, var(--rw-led) 72%, #fff); stroke-width: 0.8; stroke-linejoin: round; }
.radial .tile.at .wedge { fill: color-mix(in srgb, color-mix(in srgb, var(--rw-led) 10%, var(--rw-cavity-solid)) 88%, transparent); }
.radial .tile.at .bounce { opacity: 1; }
/* Every bay's LED, always there: a milled channel with a lit lower edge, its lens dark until its bay is held or marked. It
   lights at once: a fade showed the last thing held for the wheel's first frames. */
.radial .groove { fill: none; stroke: rgb(3 4 6 / 0.86); stroke-width: 4; stroke-linecap: round; }
.radial .groove-hi { fill: none; stroke: var(--rw-rim); stroke-width: 4.9; stroke-linecap: round; opacity: 0.5; }
.radial .led { fill: none; stroke: color-mix(in srgb, var(--rw-led) 9%, rgb(15 17 20)); stroke-width: 2.6; stroke-linecap: round; }
.radial .led-core { fill: none; stroke: color-mix(in srgb, var(--rw-led) 45%, #fff); stroke-width: 0.9; stroke-linecap: round; opacity: 0; }
.radial .led.mine { stroke: var(--rw-led); }
.radial .led.on { stroke: var(--rw-led); filter: drop-shadow(0 0 2px var(--rw-led)) drop-shadow(0 0 5px color-mix(in srgb, var(--rw-led) 60%, transparent)); }
.radial .led.on + .led-core { opacity: 0.85; }
.radial .slot { position: absolute; left: 0; top: 0; translate: -50% -50%; display: grid; justify-items: center; gap: 1.2cqi; padding: 0; margin: 0; border: 0; background: none; color: #eef1f4; cursor: pointer; pointer-events: none; -webkit-tap-highlight-color: transparent; }
.radial .slot svg { inline-size: 20cqi; block-size: 10cqi; margin-block: -1cqi; fill: #eceff1; filter: drop-shadow(0 1px 1.5px rgb(0 0 0 / 0.65)); }
.radial .slot .glyph { display: grid; place-items: center; inline-size: 7cqi; block-size: 7cqi; font: 600 5cqi/1 var(--vx-font, "IBM Plex Sans", system-ui), system-ui, sans-serif; color: rgb(236 239 241 / 0.8); }
.radial .slot .tag { display: flex; gap: 0.34em; align-items: baseline; white-space: nowrap; font: 500 clamp(11px, 2.1cqi, 20px)/1 var(--vx-font, "IBM Plex Sans", system-ui), system-ui, sans-serif; letter-spacing: 0.02em; text-transform: uppercase; color: rgb(232 237 241 / 0.86); text-shadow: 0 1px 2px rgb(0 0 0 / 0.8); }
.radial .slot :is(.n, .sep) { color: rgb(214 226 236 / 0.66); font-variant-numeric: tabular-nums; }
.radial .slot .name { max-inline-size: 23cqi; overflow: hidden; text-overflow: ellipsis; }
/* (No keyboard, no number: a thumb takes a bay where it is.) */
@media (pointer: coarse) { .radial .slot :is(.n, .sep) { display: none; } .radial .slot { gap: 0.5cqi; } .radial .slot .tag { font-size: clamp(10px, 2.8cqi, 13px); letter-spacing: 0; } }
.radial .slot.at :is(.tag, .n, .sep) { color: #fff; }
.radial .slot.at svg { fill: #fff; }
.radial .slot.empty { cursor: default; }
.radial .slot.empty > * { visibility: hidden; }
.radial .slot:focus-visible { outline: 2px solid var(--vx-hw-focus, #f4f7fa); outline-offset: 5px; }
/* The hub: a dark smoked-glass display on every enclosure, sunk in a machined ring. */
.radial .ring { fill: var(--rw-chassis); stroke: rgb(0 0 0 / 0.7); stroke-width: 0.8; stroke-linejoin: round; }
.radial .hole { fill: rgb(6 7 9 / 0.94); stroke: rgb(0 0 0 / 0.85); stroke-width: 1; stroke-linejoin: round; }
.radial .hole-lip { fill: none; stroke: var(--rw-rim); stroke-width: 0.4; stroke-linejoin: round; }
.radial .middle { position: absolute; left: 50%; top: 50%; translate: -50% -50%; inline-size: 33cqi; display: grid; justify-items: center; gap: 1.5cqi; text-align: center; pointer-events: none; color: #f4f1ec; font: 500 clamp(12px, 3cqi, 28px)/1 var(--vx-font, "IBM Plex Sans", system-ui), system-ui, sans-serif; text-transform: uppercase; }
.radial .middle .word { max-inline-size: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; line-height: 1.15; }
.radial .middle .ammo { font: 400 6.6cqi/0.9 var(--vx-font, "IBM Plex Sans", system-ui), system-ui, sans-serif; font-variant-numeric: tabular-nums; color: var(--vx-hw-accent-ink, #ff8a3c); text-shadow: 0 0 0.35em rgb(255 110 40 / 0.55); }
.radial .middle .hub-ic { display: grid; place-items: center; block-size: 9cqi; }
.radial .middle .hub-ic svg { inline-size: 20cqi; block-size: 10cqi; fill: #f2f4f6; }
.radial .middle :is(.ammo, .hub-ic, .cat):empty { display: none; }
.radial .middle .foot { display: grid; justify-items: center; gap: 1.1cqi; white-space: nowrap; font: 500 clamp(9.5px, 2.05cqi, 19px)/1 var(--vx-font, "IBM Plex Sans", system-ui), system-ui, sans-serif; letter-spacing: 0.03em; color: rgb(214 226 236 / 0.72); }
.radial .middle .var { display: flex; align-items: center; gap: 0.1em; color: #f4f1ec; }
.radial .middle .var[hidden] { display: none; }
.radial .middle .hub-arrow { pointer-events: auto; display: grid; place-items: center; inline-size: 4.4cqi; block-size: 4.4cqi; min-inline-size: 26px; min-block-size: 26px; margin-block: -8px; padding: 0; border: 0; background: none; color: inherit; font: 500 1.5em/1 var(--vx-font, system-ui); cursor: pointer; touch-action: manipulation; }
.radial .middle .var:has(.keyed) { gap: 0.3em; }
/* The key that turns the page, on its arrow: the look of every key a HUD line names (.wheel-cue, .vw-enter-hint). */
.radial .middle .hub-arrow.keyed { display: flex; align-items: center; gap: 0.16em; inline-size: auto; min-inline-size: 0; }
.radial .middle .hub-cap { display: grid; place-items: center; box-sizing: border-box; min-inline-size: 1.7em; block-size: 1.7em; padding: 0 0.35em; border-radius: 0.36em; background: #e9edf3; color: #10141c; font: 700 clamp(10.5px, 2.05cqi, 18px)/1 system-ui, sans-serif; letter-spacing: 0; text-transform: none; }
.radial .middle .hub-cap[hidden] { display: none; }
/* (A pad's is the d-pad itself, its arm lit: on a white tile the cross read as first aid.) */
.radial .middle .hub-cap:has(svg) { padding: 0; background: none; color: #f4f1ec; }
.radial .middle .hub-cap svg { inline-size: 1.7em; block-size: 1.7em; fill: currentColor; }
/* (A key with a long name, PgUp or R-Shift: the page goes over what the thing is, where the display is wider, and the keys stand for the arrows.) */
.radial .middle .foot.long-keys .var { order: -1; }
.radial .middle .foot.long-keys .chevron { display: none; }
@media (pointer: coarse) { .radial .middle .hub-arrow { min-inline-size: 44px; min-block-size: 44px; margin: -16px -10px; }
  /* (A pad or a keyboard with a touch screen: the thumb's room still reaches 10 px over the page's name, the key does not. It stands for the arrow, and the page takes the line of what the thing is: on a display this small there is no room for both.) */
  .radial .middle .hub-arrow.keyed { min-inline-size: 44px; }
  .radial .middle .hub-arrow.keyed:first-child { justify-content: flex-end; padding-inline-end: 10px; }
  .radial .middle .hub-arrow.keyed:last-child { justify-content: flex-start; padding-inline-start: 10px; }
  .radial .middle .hub-arrow.keyed .chevron { display: none; }
  .radial .middle .hub-cap { min-inline-size: 1.5em; block-size: 1.5em; }
  .radial .middle .hub-cap svg { inline-size: 1.5em; block-size: 1.5em; }
  /* (Out past the line's own column, or it stands off the middle on a narrow phone.) */
  .radial .middle .foot:has(.keyed) .var { margin-inline: -20px; }
  .radial .middle .foot:has(.keyed) .cat { display: none; }
  .radial .middle .foot:has(.keyed) { padding-block-end: 3cqi; }
}
@media (hover: hover) and (pointer: fine) { .radial .middle .hub-arrow:hover { color: var(--rw-led); } }
.radial .middle .hub-arrow:focus-visible { outline: 2px solid var(--vx-hw-focus, #f4f7fa); outline-offset: 1px; }
.radial .dot { position: absolute; left: 50%; top: 50%; inline-size: 7px; block-size: 7px; margin: -3.5px 0 0 -3.5px; background: var(--rw-led); box-shadow: 0 0 8px var(--rw-led), 0 0 0 1.5px rgb(8 11 14 / 0.75); pointer-events: none; opacity: 0; }
.radial .dot.on { opacity: 0.95; }
/* Reduced transparency (the OS's, or the Comfort switch's data-vx-solid): every surface its enclosure's colour, opaque. */
@media (prefers-reduced-transparency: reduce) {
  .radial .veil { backdrop-filter: none; -webkit-backdrop-filter: none; background: rgb(6 9 13 / 0.62); }
  .radial .pie::before { display: none; }
  .radial :is(.chassis, .ring) { fill: var(--rw-chassis-solid); }
  .radial .wedge { fill: var(--rw-cavity-solid); }
  .radial .tile.at .wedge { fill: color-mix(in srgb, var(--rw-led) 14%, var(--rw-cavity-solid)); }
  .radial .tile.empty .wedge { fill: #08090b; }
  .radial .hole { fill: #05070a; }
}
html[data-vx-solid="1"] .radial .veil { backdrop-filter: none; -webkit-backdrop-filter: none; background: rgb(6 9 13 / 0.62); }
html[data-vx-solid="1"] .radial .pie::before { display: none; }
html[data-vx-solid="1"] .radial :is(.chassis, .ring) { fill: var(--rw-chassis-solid); }
html[data-vx-solid="1"] .radial .wedge { fill: var(--rw-cavity-solid); }
html[data-vx-solid="1"] .radial .tile.at .wedge { fill: color-mix(in srgb, var(--rw-led) 14%, var(--rw-cavity-solid)); }
html[data-vx-solid="1"] .radial .tile.empty .wedge { fill: #08090b; }
html[data-vx-solid="1"] .radial .hole { fill: #05070a; }
@media (prefers-contrast: more) {
  .radial :is(.wedge, .hole) { stroke: #f0f4f8; }
  .radial .slot .tag { color: #fff; }
}
`

/** How many bays a wheel has. */
export const BAYS = WHEEL_BAYS

export interface RadialOptions {
  /** What a thing is, by its name (`Assault rifle`): the hub says it under the silhouette. */
  readonly kindOf?: (name: string) => string
  /** The hub's arrows were pressed: go through the marked bay's things, or the pages (-1 back, 1 on). */
  readonly onCycle?: (by: number) => void
  /** What the hub says with nothing marked or in hand (`Emotes`). */
  readonly idle?: string
  /** What the arrows go through, for a reader (`page`). */
  readonly thing?: string
}

/** A key or a button as the hub shows it: its name, and a picture in its place where the name is too long for it. */
export interface HubKey { readonly name: string; readonly icon?: string }

export interface Radial {
  /** The layer: centred in the safe area, put in place by the caller. */
  readonly el: HTMLElement
  /** One button per bay, in order (focus, keys, a reader's names): placed over its bay's picture. */
  readonly slots: readonly HTMLButtonElement[]
  /** Shows the wheel, or puts it away. */
  show(on: boolean): void
  /** Marks a bay (-1: none): its walls and LED lit, its name in the hub. */
  mark(i: number): void
  /** Which bay is the one in hand: its LED stays lit, and the hub shows it while none is marked. `name` is what is in hand when it is on no bay of this page. */
  held(i: number, name?: string): void
  /** The bay a direction points at (screen px: x right, y down), or -1 inside `dead` px of the middle. */
  towards(dx: number, dy: number, dead?: number): number
  /** The bay under a point on the screen, by direction from the wheel's middle: -1 inside its hub, or past its rim when `inside`. */
  at(x: number, y: number, inside?: boolean): number
  /** Whether a point on the screen is on the hub. */
  inHub(x: number, y: number): boolean
  /** Where the wheel's middle is, and its radius (CSS px). */
  readonly geometry: { x: number; y: number; r: number }
  /** A dot that shows where a hand with no pointer of its own points (x right, y down, 0 to 1 of the radius), or null to hide it. */
  dot(at: [number, number] | null): void
  /** Shows another thing in a bay: its picture and name, and where it is among the bay's things ("2/3"), or none. */
  set(i: number, name: string, of?: string): void
  /** The page's name in the hub, between the arrows, or null where there is only one page. */
  page(name: string | null): void
  /** What is pressed for the arrows, back and on, or null where nothing is (a thumb taps the hub). Seen only while the arrows are. */
  keys(pair: readonly [HubKey, HubKey] | null): void
  /** A bay with nothing in it: dark glass that cannot be picked. */
  empty(i: number, on: boolean): void
  /** The magazine the hub shows for a bay (`20 / ∞`), or null where the game does not know it. */
  ammo(i: number, text: string | null): void
}

let styled = false
/** Wheels made so far: each one's gradients get ids of their own. */
let wheels = 0
const STEP = (Math.PI * 2) / BAYS, TAN = Math.tan(STEP / 2)
/** The light is above and a little to the left, as the kit's is (hardware-light.css). */
const LIGHT = [-0.34, -0.94] as const

const f3 = (v: number) => v.toFixed(3)
/** The middle angle of bay i: the first at the top, then clockwise (screen, y down). */
const mid = (i: number) => -Math.PI / 2 + i * STEP
/** A point of bay i's own frame: `u` along its rim (clockwise), `v` out from the middle. */
const local = (i: number, u: number, v: number): [number, number] => {
  const c = Math.cos(mid(i)), s = Math.sin(mid(i))
  return [c * v - s * u, s * v + c * u]
}
const octagon = (apothem: number) => Array.from({ length: BAYS }, (_, i) => local(i, -apothem * TAN, apothem))
const points = (pts: readonly (readonly [number, number])[]) => pts.map(([x, y]) => `${f3(x)} ${f3(y)}`).join(' ')
/** A closed path with every corner rounded. */
function rounded(pts: readonly (readonly [number, number])[], r: number): string {
  let d = ''
  pts.forEach((p, k) => {
    const cut = (q: readonly [number, number]) => { const l = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1, c = Math.min(r, l / 2.2); return [p[0] + ((q[0] - p[0]) / l) * c, p[1] + ((q[1] - p[1]) / l) * c] }
    const a = cut(pts[(k + pts.length - 1) % pts.length]), b = cut(pts[(k + 1) % pts.length])
    d += `${k ? 'L' : 'M'} ${f3(a[0])} ${f3(a[1])} Q ${f3(p[0])} ${f3(p[1])} ${f3(b[0])} ${f3(b[1])} `
  })
  return `${d}Z`
}

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG, tag)
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v))
  return el
}

export function radial(names: readonly string[], label = 'Choose', opts: RadialOptions = {}): Radial {
  if (!styled) { styled = true; const s = document.createElement('style'); s.textContent = STYLE; document.head.append(s) }
  const el = document.createElement('div')
  el.className = 'radial'
  el.dataset.vxInstant = ''
  el.setAttribute('role', 'dialog')
  el.setAttribute('aria-label', label)
  const veil = document.createElement('div')
  veil.className = 'veil'
  veil.setAttribute('aria-hidden', 'true')
  const pie = document.createElement('div')
  pie.className = 'pie'
  // (Read by hw-ui/mount.ts: this wheel's disc may be drawn by the hardware pass.)
  pie.setAttribute('data-vx-gpu-ready', '')
  el.append(veil, pie)

  const uid = `rw${++wheels}`
  const disc = svg('svg', { class: 'disc', viewBox: '-104 -104 208 208', 'aria-hidden': 'true' })
  const defs = svg('defs', {})
  const gradient = (id: string, box: Record<string, string | number>, stops: readonly (readonly [number, string, number])[], cls = '') => {
    const g = svg('linearGradient', { id: `${uid}-${id}`, ...box })
    for (const [offset, color, alpha] of stops) g.append(svg('stop', { offset, 'stop-opacity': alpha, ...(cls ? { class: cls } : { 'stop-color': color }) }))
    defs.append(g)
    return `url(#${uid}-${id})`
  }
  const down = { x1: 0, y1: 0, x2: 0, y2: 1 }, whole = { gradientUnits: 'userSpaceOnUse', x1: -40, y1: -CHASSIS, x2: 40, y2: CHASSIS }
  const satin = gradient('satin', whole, [[0, '#fff', 0.15], [0.45, '#fff', 0.03], [0.55, '#000', 0.02], [1, '#000', 0.26]])
  const wall = gradient('wall', down, [[0, '#000', 0.62], [0.5, '#000', 0.2], [1, '#fff', 0.24]])
  const floor = gradient('floor', down, [[0, '#000', 0.42], [0.3, '#000', 0.08], [1, '#fff', 0.045]])
  const inner = gradient('inner', down, [[0, '#fff', 0.03], [0.6, '#fff', 0.09], [1, '#fff', 0.3]])
  const sheen = gradient('sheen', { x1: 0, y1: 0, x2: 0.9, y2: 1 }, [[0, '#dfe9f2', 0.02], [0.5, '#dfe9f2', 0.09], [0.505, '#dfe9f2', 0.015], [1, '#dfe9f2', 0]])
  const dome = gradient('dome', down, [[0, '#fff', 0.5], [0.5, '#fff', 0.06], [1, '#000', 0.4]])
  /** The chamfer between two octagons, each of its eight faces as bright as it turns to the light. */
  const chamfer = (from: number, to: number, strength: number) => {
    const a = octagon(from), b = octagon(to)
    for (let i = 0; i < BAYS; i++) {
      const j = (i + 1) % BAYS, l = Math.cos(mid(i)) * LIGHT[0] + Math.sin(mid(i)) * LIGHT[1]
      disc.append(svg('polygon', { points: points([a[i], a[j], b[j], b[i]]), fill: l > 0 ? '#fff' : '#000', 'fill-opacity': f3(Math.abs(l) * strength + 0.03) }))
    }
  }
  disc.append(defs, svg('polygon', { class: 'cast', points: points(octagon(CHASSIS)) }), svg('polygon', { class: 'chassis', points: points(octagon(CHASSIS)) }), svg('polygon', { points: points(octagon(CHASSIS)), fill: satin }))
  chamfer(CHASSIS, CHAMFER, 0.34)
  disc.append(svg('polygon', { class: 'chassis-rim', points: points(octagon(CHAMFER)) }))

  // The joints between the plates, from the hub's ring to the rim, and the two screws that hold each.
  for (let i = 0; i < BAYS; i++) {
    const line = (off: number) => { const [ax, ay] = local(i, -RING * TAN + off, RING), [bx, by] = local(i, -CHASSIS * TAN + off, CHASSIS); return `M ${f3(ax)} ${f3(ay)} L ${f3(bx)} ${f3(by)}` }
    disc.append(svg('path', { class: 'seam-hi', d: line(0.55) }), svg('path', { class: 'seam', d: line(0) }))
  }
  for (let i = 0; i < BAYS; i++) for (const side of [-1, 1]) {
    const [cx, cy] = local(i, side * SCREW, GROOVE - 0.4).map(f3)
    const hex = Array.from({ length: 6 }, (_, k) => [Number(cx) + Math.cos(k * Math.PI / 3 + i) * 0.86, Number(cy) + Math.sin(k * Math.PI / 3 + i) * 0.86] as const)
    disc.append(svg('circle', { class: 'standoff-seat', cx, cy, r: 2.35 }), svg('circle', { class: 'standoff', cx, cy, r: 1.8 }), svg('circle', { cx, cy, r: 1.8, fill: dome }), svg('polygon', { class: 'standoff-cut', points: points(hex) }))
  }

  const tiles: SVGGElement[] = [], leds: SVGPathElement[] = []
  names.forEach((_, i) => {
    // Its sides run beside the joints, SEAM from each.
    const side = (v: number) => v * TAN - SEAM / Math.cos(STEP / 2)
    const d = rounded([local(i, -side(INNER), INNER), local(i, -side(OUTER), OUTER), local(i, side(OUTER), OUTER), local(i, side(INNER), INNER)], ROUND)
    const g = svg('g', { class: 'tile' }), bounce = svg('g', { class: 'bounce', 'clip-path': `url(#${uid}-c${i})` })
    const clip = svg('clipPath', { id: `${uid}-c${i}` })
    clip.append(svg('path', { d }))
    defs.append(clip)
    // The light off its LED: strongest at the bay's outer wall, gone by its inner one.
    const [x1, y1] = local(i, 0, OUTER), [x2, y2] = local(i, 0, INNER)
    const fall = gradient(`b${i}`, { gradientUnits: 'userSpaceOnUse', x1: f3(x1), y1: f3(y1), x2: f3(x2), y2: f3(y2) }, [[0, '', 0.42], [0.5, '', 0.14], [1, '', 0.08]], 'bounce-stop')
    bounce.append(svg('path', { d, fill: fall }))
    const glow = svg('g', { class: 'glow' })
    for (const [width, alpha] of [[15, 0.4], [5, 0.75]]) glow.append(svg('path', { class: 'wall-glow', d, 'stroke-width': width, 'stroke-opacity': alpha }))
    bounce.append(glow)
    bounce.append(svg('path', { class: 'wall-hot', d, 'stroke-width': 1.8 }))
    g.append(svg('path', { d, fill: 'none', stroke: wall, 'stroke-width': 4.2, 'stroke-linejoin': 'round' }), svg('path', { class: 'wedge', d }), svg('path', { d, fill: floor }), bounce, svg('path', { d, fill: 'none', stroke: inner, 'stroke-width': 0.5 }))
    disc.append(g)
    tiles.push(g)
    // Its LED, milled into the chassis along its rim: there at rest, lit while its bay is held or marked.
    const [ax, ay] = local(i, -LED, GROOVE), [bx, by] = local(i, LED, GROOVE), line = `M ${f3(ax)} ${f3(ay)} L ${f3(bx)} ${f3(by)}`
    const led = svg('path', { class: 'led', d: line })
    disc.append(svg('path', { class: 'groove-hi', d: line, transform: 'translate(0 0.45)' }), svg('path', { class: 'groove', d: line }), led, svg('path', { class: 'led-core', d: line }))
    leds.push(led)
  })

  // The hub: a raised ring, its inner wall, and the display's glass with one reflection across it.
  disc.append(svg('polygon', { class: 'ring', points: points(octagon(RING)) }), svg('polygon', { points: points(octagon(RING)), fill: satin }))
  chamfer(RING, RING - 1.5, 0.5)
  disc.append(svg('polygon', { class: 'hole-lip', points: points(octagon(RING - 1.5)) }), svg('polygon', { class: 'hole', points: points(octagon(GLASS)) }), svg('polygon', { points: points(octagon(GLASS - 0.8)), fill: sheen }))
  pie.append(disc)

  // The hub's lines: the name, the magazine, the silhouette, what it is, and the page between its arrows.
  const line = (cls: string) => { const e = document.createElement('span'); e.className = cls; return e }
  const middle = document.createElement('div'), word = line('word'), ammoEl = line('ammo'), hubIc = line('hub-ic'), foot = line('foot'), cat = line('cat'), varEl = line('var'), ofText = line('of')
  middle.className = 'middle'
  for (const e of [word, ammoEl, hubIc, cat]) e.setAttribute('aria-hidden', 'true')
  const arrow = (by: number, glyph: string, name: string) => {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'hub-arrow'
    const chevron = line('chevron'), cap = document.createElement('kbd')
    chevron.textContent = glyph
    cap.className = 'hub-cap'
    cap.hidden = true
    // (The button has a name of its own.)
    for (const e of [chevron, cap]) e.setAttribute('aria-hidden', 'true')
    if (by < 0) b.append(cap, chevron); else b.append(chevron, cap)
    b.setAttribute('aria-label', name)
    b.tabIndex = -1
    b.addEventListener('click', (e) => { e.stopPropagation(); opts.onCycle?.(by) })
    return { b, cap }
  }
  const arrows = [arrow(-1, '‹', `Previous ${opts.thing ?? 'page'}`), arrow(1, '›', `Next ${opts.thing ?? 'page'}`)]
  varEl.append(arrows[0].b, ofText, arrows[1].b)
  varEl.hidden = true
  foot.append(cat, varEl)
  middle.append(word, ammoEl, hubIc, foot)
  pie.append(middle)
  const dotEl = document.createElement('div')
  dotEl.className = 'dot'
  pie.append(dotEl)

  const shown = [...names], ofs: (string | undefined)[] = names.map(() => undefined), ammos: (string | null)[] = names.map(() => null)
  const blank = new Set<number>()
  const slots = names.map((_, i) => {
    const b = document.createElement('button'), [x, y] = local(i, 0, (INNER + OUTER) / 2)
    b.type = 'button'
    b.className = 'slot'
    b.dataset.i = String(i)
    b.setAttribute('aria-keyshortcuts', String(i + 1))
    const [nx, ny] = i % 2 ? [Math.sign(x) * CORNER_WORDS[0], Math.sign(y) * CORNER_WORDS[1]] : [0, Math.abs(y) > 1 ? Math.sign(y) * UPRIGHT_WORDS : 0]
    b.style.left = `${50 + ((x + nx) / 208) * 100}%`
    b.style.top = `${50 + ((y + ny) / 208) * 100}%`
    pie.append(b)
    return b
  })
  const paint = (i: number) => {
    const name = shown[i], empty = blank.has(i), kind = opts.kindOf?.(name)
    slots[i].setAttribute('aria-label', empty ? 'Empty' : [name, kind, ofs[i]].filter(Boolean).join(', '))
    slots[i].innerHTML = `${toolIcon(name, 'slot-ic') || '<span class="glyph" aria-hidden="true"></span>'}<span class="tag"><span class="n">${i + 1}</span><span class="sep">·</span><span class="name"></span></span>`
    slots[i].querySelector('.name')!.textContent = toolCaption(name, 'bay')
    if (!ICONS[name]) slots[i].querySelector('.glyph')!.textContent = name.slice(0, 1).toUpperCase()
  }
  names.forEach((_, i) => paint(i))

  let keyed = ''
  let marked = -1, inHand = -1, handName = '', hubPic = '', pageName: string | null = null
  const tell = () => {
    const i = marked >= 0 ? marked : inHand, empty = i >= 0 && blank.has(i)
    const name = i < 0 ? handName : empty ? '' : shown[i]
    word.textContent = empty ? 'Empty' : name || (opts.idle ?? '')
    ammoEl.textContent = i < 0 || empty ? '' : ammos[i] ?? ''
    cat.textContent = opts.kindOf?.(name) ?? ''
    // (The silhouette is rewritten only when the thing changes: tell runs as the pointer sweeps the bays.)
    const pic = ICONS[name] ? name : ''
    if (pic !== hubPic) { hubPic = pic; hubIc.innerHTML = toolIcon(pic, 'hub-svg') }
    const of = pageName ?? (i < 0 || empty ? undefined : ofs[i])
    varEl.hidden = !of
    ofText.textContent = of ?? ''
  }
  /** The bay whose walls glow: the one marked, or with none marked the one in hand. */
  const light = () => {
    const on = marked >= 0 ? marked : inHand
    tiles.forEach((t, i) => t.classList.toggle('at', i === on))
    slots.forEach((s, i) => s.classList.toggle('at', i === on))
    leds.forEach((l, i) => { l.classList.toggle('on', i === on); l.classList.toggle('mine', i === inHand) })
    pie.setAttribute(WHEEL_ATTR.lit, String(on))
    pie.setAttribute(WHEEL_ATTR.held, String(inHand))
    tell()
  }
  const mark = (i: number) => { if (i !== marked) { marked = i; light() } }
  const towards = (dx: number, dy: number, dead = 0) => {
    if (Math.hypot(dx, dy) <= dead) return -1
    const a = Math.atan2(dy, dx) + Math.PI / 2 + STEP / 2
    return ((Math.floor(a / STEP) % BAYS) + BAYS) % BAYS
  }
  const geometry = () => { const b = pie.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2, r: b.width / 2 } }
  const HUB = RING / CHASSIS
  return {
    el,
    slots,
    show(on) { el.classList.toggle('on', on); if (!on) { mark(-1); dotEl.classList.remove('on') } },
    mark,
    held(i, name = '') { inHand = i; handName = name; slots.forEach((s, j) => { s.classList.toggle('mine', j === i); s.setAttribute('aria-pressed', String(j === i)) }); light() },
    towards,
    at(x, y, inside = false) { const g = geometry(), d = Math.hypot(x - g.x, y - g.y); if (inside && d > g.r * 1.04) return -1; return towards(x - g.x, y - g.y, g.r * HUB) },
    inHub(x, y) { const g = geometry(); return Math.hypot(x - g.x, y - g.y) <= g.r * HUB },
    get geometry() { return geometry() },
    dot(at) {
      dotEl.classList.toggle('on', !!at)
      if (at) dotEl.style.translate = `${(at[0] * 50).toFixed(2)}cqi ${(at[1] * 50).toFixed(2)}cqi`
    },
    set(i, name, of) {
      if (shown[i] === name && ofs[i] === of) return
      shown[i] = name; ofs[i] = of; paint(i); tell()
    },
    page(name) { if (name !== pageName) { pageName = name; tell() } },
    keys(pair) {
      // (Asked every frame while the wheel is open: written only when a key or the device changes.)
      const now = pair ? `${pair[0].name}\n${pair[1].name}` : ''
      if (now === keyed) return
      keyed = now
      foot.classList.toggle('long-keys', !!pair?.some((key) => !key.icon && key.name.length > 2))
      arrows.forEach(({ b, cap }, k) => {
        const key = pair?.[k]
        cap.hidden = !key
        b.classList.toggle('keyed', !!key)
        if (key?.icon) cap.innerHTML = key.icon; else cap.textContent = key?.name ?? ''
        // (Only a letter or a digit is its own name there: `Num 4` and `←` are what is drawn.)
        if (key && /^[A-Z0-9]$/.test(key.name)) b.setAttribute('aria-keyshortcuts', key.name); else b.removeAttribute('aria-keyshortcuts')
      })
    },
    empty(i, on) {
      if (blank.has(i) === on) return
      if (on) blank.add(i); else blank.delete(i)
      pie.setAttribute(WHEEL_ATTR.empty, String([...blank].reduce((bits, bay) => bits | (1 << bay), 0)))
      tiles[i].classList.toggle('empty', on); slots[i].classList.toggle('empty', on)
      slots[i].disabled = on
      paint(i)
      tell()
    },
    ammo(i, text) {
      if (ammos[i] === text) return
      ammos[i] = text
      if (i === (marked >= 0 ? marked : inHand)) tell()
    },
  }
}
