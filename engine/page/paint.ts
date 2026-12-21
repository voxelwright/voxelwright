// A car's paint (#711, #1334, #1335, #1359): the Car Podium's model (podium-ui.ts, workbench-vehicle.ts `setPaint`) as
// the game keeps it. A respray is a colour (sRGB hex, one of the curated shades a person picks) and a finish, one of the
// 6 real OEM paint finishes (hero-mesh's `OEM_MATERIALS` ids, or null when only colour is saved). It is saved with the
// car (save.ts `CarKind`), so the car made again wears it.
//
// A car drawn in cells wears the palette colour nearest the hex (palette.ts, kinds.rs) and shines or not by its finish
// (`coat`); a hero car (hero-mesh.ts) takes the colour and the finish as they are, as the podium's does. The shared
// v1 Paint & Finish selector (`paintPicker`, `paintPickerHtml`, `paintPickerCss`: family keys with REC first, the
// named shade and its index, RESET to the car's stock paint, finish-aware lacquered chips and the 2×3 finish bank)
// powers the Garage Respray panel (garage-ui.ts), the Car Podium and Auto Stores from one owner. No freeform picker.
// The garage asks for its bay variant (`bay: true` and `paintBayCss`, #1379): the same catalog and binder, laid out as
// the machined deck, with 2 rows of 7 chips, the 2×3 finish matrix led by Matte, and RESET worded FACTORY.
//
// Strictly erasable TypeScript: Node checks it (test/garages.mjs, test/ui-gates.mjs, test/podium-craft.mjs,
// test/garage-craft.mjs).
import { palette } from './palette.ts'

/** Hero-mesh OEM id of the matte wrap (`OEM_MATERIALS_PACKED[10]`): no clearcoat, no metal, high roughness (#1359). */
export const MATTE_FINISH = 10

/**
 * The 6 real body paint finishes, as hero-mesh `OEM_MATERIALS` ids, in the order the 2×3 key bank shows them. There is
 * no "Factory" finish: RESET puts back the car's stock paint and finish (#1334, #1335, #1359).
 */
export const FINISHES: readonly (readonly [number, string])[] = [
  [4, 'Gloss'],
  [0, 'Metallic'],
  [1, 'Pearl'],
  [2, 'Satin'],
  [MATTE_FINISH, 'Matte'],
  [3, 'Brushed'],
]

/** The order the garage's 2×3 finish matrix shows the same 6 in (#1379): Matte first. */
export const BAY_FINISH_ORDER: readonly number[] = [MATTE_FINISH, 4, 0, 1, 2, 3]

/** The sheen each finish puts on a chip (`.paint-picker[data-finish]`); `stock` is the car's own, drawn as gloss. */
export const FINISH_SLUGS: Readonly<Record<number, string>> = { 4: 'gloss', 0: 'metallic', 1: 'pearl', 2: 'satin', [MATTE_FINISH]: 'matte', 3: 'brushed' }

export interface Respray { colour: string; finish: number | null }
/** How a car drawn in cells wears a respray: its palette colour byte (kinds.rs; null: its own) and whether it shines. */
export interface Coat { colour: number | null; matte: boolean; hex?: string | null; finish?: number | null }

const HEX6 = /^#[0-9a-f]{6}$/
const HEX3 = /^#[0-9a-f]{3}$/

/** Normalizes user-entered hex (`#ff4f24`, `ff4f24`, `#f42`, `f42`) to lowercase `#rrggbb`, or `null` if invalid. */
export function normalizeHex(raw: string): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim().toLowerCase()
  if (!trimmed) return null
  const prefixed = trimmed.startsWith('#') ? trimmed : `#${trimmed}`
  if (HEX6.test(prefixed)) return prefixed
  if (HEX3.test(prefixed)) {
    return `#${prefixed[1]}${prefixed[1]}${prefixed[2]}${prefixed[2]}${prefixed[3]}${prefixed[3]}`
  }
  return null
}

/** Converts HSL (h in 0..360, s in 0..100, l in 0..100) to lowercase `#rrggbb`. */
export function hslToHex(h: number, s: number, l: number): string {
  const hue = (((Number.isFinite(h) ? h : 0) % 360) + 360) % 360
  const sat = Math.max(0, Math.min(100, Number.isFinite(s) ? s : 0)) / 100
  const lig = Math.max(0, Math.min(100, Number.isFinite(l) ? l : 0)) / 100
  const c = (1 - Math.abs(2 * lig - 1)) * sat
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1))
  const m = lig - c / 2
  let r = 0, g = 0, b = 0
  if (hue < 60) { r = c; g = x }
  else if (hue < 120) { r = x; g = c }
  else if (hue < 180) { g = c; b = x }
  else if (hue < 240) { g = x; b = c }
  else if (hue < 300) { r = x; b = c }
  else { r = c; b = x }
  return `#${hex2(r + m)}${hex2(g + m)}${hex2(b + m)}`
}

/** Converts `#rrggbb` to integer `[h (0..360), s (0..100), l (0..100)]`. */
export function hexToHsl(hex: string): [number, number, number] {
  const norm = normalizeHex(hex) ?? '#ff4f24'
  const n = parseInt(norm.slice(1), 16)
  const r = ((n >> 16) & 255) / 255
  const g = ((n >> 8) & 255) / 255
  const b = (n & 255) / 255
  const max = Math.max(r, g, b), min = Math.min(r, g, b)
  const d = max - min
  const l = (max + min) / 2
  let h = 0
  let s = 0
  if (d > 1e-6) {
    s = d / (1 - Math.abs(2 * l - 1))
    if (max === r) h = 60 * (((g - b) / d) % 6)
    else if (max === g) h = 60 * ((b - r) / d + 2)
    else h = 60 * ((r - g) / d + 4)
    if (h < 0) h += 360
  }
  return [Math.round(h) % 360, Math.round(s * 100), Math.round(l * 100)]
}

/** A respray read from a save, as a stranger's data: a lower-case `#rrggbb` (or '') and a finish that is one of the list's (or null for colour-only saves). */
export function isRespray(v: unknown): v is Respray {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const r = v as Record<string, unknown>
  return typeof r.colour === 'string' && (r.colour === '' || HEX6.test(r.colour)) && (r.colour !== '' || r.finish !== null) && (r.finish === null || FINISHES.some(([id]) => id === r.finish))
}

const srgbToLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
/** A `#rrggbb` colour as linear RGB 0..1 (what workbench-vehicle.ts `setPaint` and a hero's tint take). */
export const hexToPaint = (hex: string): [number, number, number] => {
  const n = parseInt(hex.replace('#', ''), 16)
  return [srgbToLinear(((n >> 16) & 255) / 255), srgbToLinear(((n >> 8) & 255) / 255), srgbToLinear((n & 255) / 255)]
}
const hex2 = (v: number) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0')

let looks: Float32Array | null = null
/** The palette's colour `i` as `#rrggbb`, as the march draws it in plain light (palette.ts stores it as `v ** 2.2`). */
export function colourHex(i: number): string {
  looks ??= palette()
  return `#${hex2(looks[i * 4] ** (1 / 2.2))}${hex2(looks[i * 4 + 1] ** (1 / 2.2))}${hex2(looks[i * 4 + 2] ** (1 / 2.2))}`
}

/** The palette colours a car's paint may be (greys and the 24 hues, not the glass-only end of the last hue). */
const PAINTABLE = Array.from({ length: 247 }, (_, i) => i + 1)
/** The palette colour nearest `hex`, by how far apart they look (sRGB, weighted as the eye weighs red, green and blue). */
export function nearestColour(hex: string): number {
  looks ??= palette()
  const n = parseInt(hex.replace('#', ''), 16), r = ((n >> 16) & 255) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255
  let best = 1, bestD = Infinity
  for (const i of PAINTABLE) {
    const pr = looks[i * 4] ** (1 / 2.2), pg = looks[i * 4 + 1] ** (1 / 2.2), pb = looks[i * 4 + 2] ** (1 / 2.2)
    const mr = (r + pr) / 2, d = (2 + mr) * (r - pr) ** 2 + 4 * (g - pg) ** 2 + (3 - mr) * (b - pb) ** 2
    if (d < bestD) { bestD = d; best = i }
  }
  return best
}

/** How a car drawn in cells wears a respray: the nearest palette colour; a satin, matte or brushed finish does not shine. */
export const coatOf = (r: Respray): Coat => ({
  colour: r.colour ? nearestColour(r.colour) : null,
  matte: r.finish === 2 || r.finish === 3 || r.finish === MATTE_FINISH,
  hex: r.colour || null,
  finish: r.finish,
})

/**
 * The 14 palette colours the v1 picker offered before the curated catalog (#1359), each one the palette has exactly.
 * Kept so a respray saved in one of them is still named (`paintName`) and for the cell-car colour checks.
 */
export const SWATCHES: readonly (readonly [name: string, colour: number])[] = [
  ['Porcelain', 1], ['Sterling', 5], ['Graphite', 11], ['Sky blue', 16 + 14 * 10 + 3],
  ['Midnight blue', 16 + 16 * 10 + 6], ['Teal', 16 + 12 * 10 + 5], ['Racing green', 16 + 8 * 10 + 6],
  ['Taxi yellow', 16 + 4 * 10 + 4], ['Sunset orange', 16 + 2 * 10 + 4], ['Lime', 16 + 6 * 10 + 4],
  ['Signal red', 16 + 0 * 10 + 4], ['Garnet', 16 + 0 * 10 + 5], ['Violet', 16 + 19 * 10 + 5], ['Black', 14],
]

/** A respray's colour by its curated shade's name ("Signal Crimson"), an older swatch's ("Teal"), or null (#752). */
export function paintName(r: Respray | null | undefined): string | null {
  if (!r?.colour) return null
  const shade = paintShadeOf(r.colour)
  if (shade) return shade.name
  const c = nearestColour(r.colour)
  return SWATCHES.find(([, s]) => s === c)?.[0] ?? null
}


/** One curated paint: the name a person reads (`Signal Crimson`) and its colour (`#rrggbb`, sRGB). */
export type PaintShade = readonly [name: string, hex: string]
/** A family key in the bank (`RED`) and its 18 curated shades, in the order the chips show them (2 rows of 9). */
export interface PaintFamily { readonly id: string; readonly label: string; readonly shades: readonly PaintShade[] }

const FAMILY_SHADES: readonly (readonly [id: string, label: string, shades: readonly PaintShade[]])[] = [
  ['red', 'Red', [
    ['Flare Red', '#d81f1c'], ['Signal Crimson', '#b5121b'], ['Garnet', '#8e1b2c'], ['Carmine', '#a4122f'], ['Coral Flame', '#e5523f'],
    ['Poppy', '#ef3b36'], ['Brick Rust', '#b4462d'], ['Copper Red', '#a53c22'], ['Oxblood', '#5e1219'], ['Mulberry', '#6a1730'],
    ['Cherry Lacquer', '#c3162e'], ['Black Cherry', '#4a0f1a'], ['Scarlet', '#e6262f'], ['Ruby Flake', '#9b1027'], ['Cranberry', '#7c1428'],
    ['Cardinal', '#a8192e'], ['Merlot', '#5a1424'], ['Rosewood', '#7d2b2b'],
  ]],
  ['black', 'Black', [
    ['Jet Black', '#0b0c0e'], ['Obsidian', '#121316'], ['Onyx', '#16171a'], ['Piano Black', '#050506'], ['Carbon', '#1b1d20'],
    ['Midnight Black', '#0d0f14'], ['Ebony', '#1a1612'], ['Black Sapphire', '#0e1220'], ['Black Pearl', '#15141a'], ['Raven', '#101113'],
    ['Ink', '#0c0e12'], ['Black Plum', '#160f16'], ['Black Olive', '#121410'], ['Smoked Quartz', '#1f1d1e'], ['Tar', '#0f0f0f'],
    ['Black Garnet', '#1a0d10'], ['Deep Space', '#0a0d12'], ['Night Shadow', '#18191d'],
  ]],
  ['gray', 'Gray', [
    ['Gunmetal', '#3a3f45'], ['Graphite', '#4a4e54'], ['Slate', '#5b6168'], ['Storm Gray', '#6b7077'], ['Titanium', '#8a8d90'],
    ['Track Gray', '#8c8f8d'], ['Cement', '#9a9b97'], ['Silver Mist', '#b4b7ba'], ['Sterling', '#a6a9ac'], ['Quicksilver', '#c2c5c8'],
    ['Ash', '#75736f'], ['Fog', '#9ea4a8'], ['Pewter', '#7d8085'], ['Tungsten', '#55585b'], ['Lunar Silver', '#c9ccce'],
    ['Shark Gray', '#61666b'], ['Moon Dust', '#aaa59d'], ['Platinum', '#d3d4d4'],
  ]],
  ['white', 'White', [
    ['Porcelain', '#f5f1e7'], ['Glacier White', '#eef3f5'], ['Pearl White', '#f1efe8'], ['Chalk', '#e7e5df'], ['Ivory', '#efe8d6'],
    ['Frost', '#e8edf0'], ['Arctic', '#f7f8f8'], ['Bone', '#e2dccd'], ['Snow Pearl', '#f4f2f0'], ['Cream', '#ede3c9'],
    ['Oyster', '#e3e0d7'], ['Linen', '#ece6da'], ['Mineral White', '#dfe2e0'], ['Cotton', '#f8f6f1'], ['Polar', '#e9f0f3'],
    ['Seashell', '#f1e9df'], ['Moonstone', '#dcdee0'], ['Fresh Snow', '#fbfbfa'],
  ]],
  ['blue', 'Blue', [
    ['Midnight Blue', '#1b2541'], ['Navy Steel', '#233656'], ['Cobalt', '#1f47a8'], ['Bay Blue', '#2b6cb0'], ['Sky Blue', '#5aa7e0'],
    ['Ice Blue', '#a9cfe6'], ['Sapphire', '#163a85'], ['Electric Blue', '#1a5cff'], ['Ocean', '#1f5f86'], ['Teal Blue', '#1f6f7f'],
    ['Denim', '#3f5f8a'], ['Steel Blue', '#4a6f95'], ['Royal Blue', '#2541b2'], ['Azure', '#2f8de4'], ['Ultramarine', '#2a2fa0'],
    ['Powder Blue', '#8fb3d1'], ['Deep Lagoon', '#0f4c5c'], ['Twilight Blue', '#2c3566'],
  ]],
  ['green', 'Green', [
    ['Racing Green', '#1f4a36'], ['Forest', '#22422b'], ['Emerald', '#11795a'], ['Jade', '#2f8f6f'], ['Sage', '#8a9a7e'],
    ['Olive Drab', '#5a5f3a'], ['Lime', '#8cc63f'], ['Signal Green', '#2fa84f'], ['Mint', '#9fd8bf'], ['Teal', '#127c7a'],
    ['Moss', '#4b5a32'], ['Pine', '#1a3b2c'], ['Verde Flake', '#2a6b3f'], ['Hunter', '#2b4732'], ['Seafoam', '#6fbfa6'],
    ['Kelp', '#2f4a3a'], ['Acid Green', '#b4e000'], ['Eucalyptus', '#5f8577'],
  ]],
  ['orange', 'Orange', [
    ['Sunset Orange', '#f2652a'], ['Tangerine', '#ff7f1f'], ['Burnt Orange', '#c4541e'], ['Copper', '#b0622f'], ['Amber', '#ff9a1f'],
    ['Papaya', '#ff8a3d'], ['Blaze', '#ff5a1f'], ['Rust', '#9c4a24'], ['Apricot', '#f4a261'], ['Terracotta', '#c8623f'],
    ['Marmalade', '#e8731c'], ['Saffron', '#f29a2e'], ['Ember', '#d9481c'], ['Bronze', '#8c5a2b'], ['Pumpkin', '#e86a17'],
    ['Sienna', '#a5532d'], ['Peach', '#f6b48a'], ['Golden Gate', '#ff4f24'],
  ]],
  ['yellow', 'Yellow', [
    ['Taxi Yellow', '#f3c316'], ['Lemon', '#f4e04d'], ['Canary', '#f9d71c'], ['Mustard', '#d4a017'], ['Gold Flake', '#c9a13b'],
    ['Sunflower', '#f6c12a'], ['Citrine', '#e4c53a'], ['Butter', '#f3e1a0'], ['Dandelion', '#f7d02c'], ['Honey', '#e0a526'],
    ['Saffron Gold', '#e6b422'], ['Racing Yellow', '#ffd400'], ['Champagne', '#d8c18f'], ['Ochre', '#c69024'], ['Maize', '#f2d16b'],
    ['Brass', '#b5953d'], ['Straw', '#e8d48b'], ['Solar', '#ffcc00'],
  ]],
  ['purple', 'Purple', [
    ['Violet', '#5b2a86'], ['Plum', '#5a2346'], ['Amethyst', '#7a4fa3'], ['Aubergine', '#3b1f3a'], ['Grape', '#4f2a6b'],
    ['Lavender', '#a896c8'], ['Orchid', '#a64ca6'], ['Ultraviolet', '#5a32c8'], ['Mauve', '#8b6a8f'], ['Royal Purple', '#4b2a80'],
    ['Magenta Flake', '#a1246f'], ['Twilight Purple', '#3d2b5c'], ['Lilac', '#c3a6d8'], ['Wine', '#5e2140'], ['Indigo Night', '#2e2360'],
    ['Byzantium', '#702963'], ['Heather', '#9b87a8'], ['Fuchsia', '#c2185b'],
  ]],
]

/** REC: the 18 shades offered first, drawn from the families (one owner per shade: REC holds references, not copies). */
const RECOMMENDED: readonly (readonly [family: string, index: number])[] = [
  ['red', 0], ['red', 1], ['black', 0], ['gray', 0], ['white', 1], ['blue', 2], ['green', 0], ['orange', 0], ['yellow', 0],
  ['purple', 0], ['gray', 8], ['white', 0], ['blue', 0], ['black', 7], ['gray', 5], ['orange', 17], ['green', 2], ['red', 2],
]

const COLOUR_FAMILIES: readonly PaintFamily[] = FAMILY_SHADES.map(([id, label, shades]) => ({ id, label, shades }))
const familyById = new Map(COLOUR_FAMILIES.map((f) => [f.id, f]))
/** The family bank in order: REC first, then the 9 colour families (`›` scrolls from BLUE into GREEN..PURPLE). */
export const PAINT_FAMILIES: readonly PaintFamily[] = [
  { id: 'rec', label: 'Rec', shades: RECOMMENDED.map(([f, i]) => familyById.get(f)!.shades[i]) },
  ...COLOUR_FAMILIES,
]

/** Where a colour sits in the catalog: its family (the given one first, if it holds it), its index there and its name. */
export function paintShadeOf(hex: string, prefer?: string): { family: string; index: number; name: string } | null {
  const c = normalizeHex(hex)
  if (!c) return null
  const order = prefer ? [...PAINT_FAMILIES.filter((f) => f.id === prefer), ...COLOUR_FAMILIES] : COLOUR_FAMILIES
  for (const f of order) {
    const index = f.shades.findIndex(([, h]) => h === c)
    if (index >= 0) return { family: f.id, index, name: f.shades[index][0] }
  }
  return null
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
const pad2 = (n: number) => String(n).padStart(2, '0')

/**
 * Shared v1 machined CSS for `paintPickerHtml`, scoped to `scope`. Accent illumination follows the #1351 hardware build
 * (`--vx-craft-light`) where the surface opts in, and Golden Gate Vermilion elsewhere; unlit grooves are always drawn.
 */
export function paintPickerCss(scope: string): string {
  const s = scope
  return /* css */ `
${s} .paint-picker { --paint-accent: var(--vx-craft-light, var(--vx-vermilion, #ff4f24)); --paint-gap: 5px; --paint-sheen: linear-gradient(128deg, rgb(255 255 255 / 0) 0 28%, rgb(255 255 255 / 0.58) 37%, rgb(255 255 255 / 0.1) 45%, transparent 58%, rgb(0 0 0 / 0.36) 100%); }
${s} .paint-section { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; min-inline-size: 0; }
${s} .paint-picker[data-finish="metallic"] { --paint-sheen: radial-gradient(circle at 50% 50%, rgb(255 255 255 / 0.42) 0 0.6px, transparent 1px) 0 0 / 3px 3px, radial-gradient(circle at 50% 50%, rgb(255 255 255 / 0.26) 0 0.5px, transparent 1px) 1.5px 1.5px / 4px 4px, linear-gradient(128deg, transparent 0 26%, rgb(255 255 255 / 0.46) 38%, rgb(255 255 255 / 0.08) 50%, transparent 62%, rgb(0 0 0 / 0.42) 100%); }
${s} .paint-picker[data-finish="pearl"] { --paint-sheen: linear-gradient(128deg, transparent 0 22%, rgb(255 236 248 / 0.52) 34%, rgb(196 228 255 / 0.36) 44%, rgb(230 255 236 / 0.16) 52%, transparent 64%, rgb(0 0 0 / 0.3) 100%); }
${s} .paint-picker[data-finish="satin"] { --paint-sheen: linear-gradient(128deg, rgb(255 255 255 / 0.16) 0%, rgb(255 255 255 / 0.24) 38%, rgb(255 255 255 / 0.06) 62%, rgb(0 0 0 / 0.26) 100%); }
${s} .paint-picker[data-finish="matte"] { --paint-sheen: linear-gradient(180deg, rgb(255 255 255 / 0.05), rgb(0 0 0 / 0.2)); }
${s} .paint-picker[data-finish="brushed"] { --paint-sheen: repeating-linear-gradient(90deg, rgb(255 255 255 / 0.1) 0 1px, transparent 1px 3px), linear-gradient(128deg, transparent 0 30%, rgb(255 255 255 / 0.34) 42%, transparent 56%, rgb(0 0 0 / 0.32) 100%); }
${s} .paint-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; min-inline-size: 0; }
${s} .paint-lbl { margin: 0; font: 700 10.5px/1.1 var(--vx-font, system-ui, sans-serif); letter-spacing: 0.11em; text-transform: uppercase; color: var(--vx-hw-ink, #e8edf2); }
${s} .paint-key { position: relative; display: inline-flex; align-items: center; justify-content: center; min-inline-size: 0; min-block-size: 30px; padding: 8px 3px 7px; border: 0; border-radius: 4px; background: var(--vx-craft-cap, var(--vx-hw-cap-top, linear-gradient(180deg, #32373d 0%, #21252a 100%))); color: var(--vx-craft-cap-ink, var(--vx-hw-cap-ink, #eef2f5)); font: 600 9px/1 var(--vx-font, system-ui, sans-serif); letter-spacing: 0.05em; text-transform: uppercase; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; cursor: pointer; user-select: none; -webkit-user-select: none; -webkit-tap-highlight-color: transparent; box-shadow: 0 1px 0 rgb(255 255 255 / 0.14) inset, 0 -1.5px 0 rgb(0 0 0 / 0.42) inset, 0 0 0 1px var(--vx-hw-rule, rgb(255 255 255 / 0.1)) inset, 0 2px 0 var(--vx-hw-cap-side, #0e1014); transition: transform 110ms var(--vx-ease-out, ease-out), box-shadow 120ms var(--vx-ease-out, ease-out); }
${s} .paint-key:disabled { opacity: 0.55; cursor: default; }
${s} .paint-key:active:not(:disabled) { transform: translateY(1px); }
${s} .paint-key:focus-visible { outline: 2px solid var(--vx-hw-focus, #f4f7fa); outline-offset: 1px; }
${s} :is(.paint-key, .finishes > label) > .led { position: absolute; left: 50%; bottom: 3px; transform: translateX(-50%); inline-size: min(22px, 56%); block-size: 2.5px; border-radius: 1.5px; background: color-mix(in srgb, var(--paint-accent) 26%, #07080a); box-shadow: 0 1px 0 rgb(255 255 255 / 0.1), 0 0.5px 1px rgb(0 0 0 / 0.7) inset; pointer-events: none; transition: background-color 120ms var(--vx-ease-out, ease-out), box-shadow 120ms var(--vx-ease-out, ease-out); }
${s} .paint-key[aria-pressed="true"] > .led,
${s} .finishes > label:has(> input:checked) > .led { background: var(--paint-accent); box-shadow: 0 0 7px color-mix(in srgb, var(--paint-accent) 70%, transparent), 0 1px 0 rgb(255 255 255 / 0.12); }
${s} .paint-key[aria-pressed="true"] { color: var(--vx-craft-cap-ink, var(--vx-hw-ink, #fff)); }
${s} .paint-family-row { display: grid; grid-template-columns: minmax(0, 1fr) 24px; gap: 3px; align-items: stretch; min-inline-size: 0; }
${s} .paint-families { display: flex; gap: 3px; min-inline-size: 0; overflow-x: auto; overscroll-behavior-x: contain; scroll-snap-type: x proximity; scrollbar-width: none; padding-block-end: 2px; }
${s} .paint-families::-webkit-scrollbar { display: none; }
${s} .paint-families > .paint-key { flex: 0 0 calc((100% - 5 * 3px) / 6); scroll-snap-align: start; }
${s} .paint-family-more { font: 700 12px/1 var(--vx-mono, ui-monospace, monospace); padding: 6px 0; }
${s} .paint-readout-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 6px; align-items: center; min-inline-size: 0; }
${s} .paint-readout { display: flex; align-items: baseline; gap: 5px; min-inline-size: 0; padding: 6px 8px; border-radius: 4px; background: var(--vx-hw-well, #0e1116); box-shadow: 0 1.5px 3px rgb(0 0 0 / 0.8) inset, 0 1px 0 var(--vx-hw-rim-hi, rgb(255 255 255 / 0.1)); font: 600 11px/1.1 var(--vx-mono, ui-monospace, monospace); font-variant-numeric: tabular-nums; letter-spacing: 0.04em; color: var(--vx-hw-ink, #eef2f5); }
${s} .paint-idx { flex: none; }
${s} .paint-of { flex: none; color: var(--vx-hw-ink-dim, rgb(214 224 234 / 0.78)); }
${s} .paint-name { flex: 1 1 auto; min-inline-size: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; text-transform: uppercase; }
${s} .paint-reset { min-inline-size: 58px; padding-inline: 9px; }
${s} .paint-chips { display: grid; grid-template-columns: repeat(var(--paint-cols, 9), calc((100% - 5 * var(--paint-gap)) / 6)); gap: var(--paint-gap); min-inline-size: 0; padding-block: 1px; overflow-x: auto; overflow-y: hidden; overscroll-behavior-x: contain; scroll-snap-type: x mandatory; scrollbar-width: none; }
${s} .paint-chips::-webkit-scrollbar { display: none; }
${s} .paint-chips[hidden] { display: none !important; }
${s} .paint-swatch { position: relative; display: grid; grid-template-columns: minmax(0, 1fr); block-size: 40px; margin: 0; padding: 3px; border-radius: 6px; background: var(--vx-hw-well, #0b0d11); box-shadow: 0 2px 4px rgb(0 0 0 / 0.85) inset, 0 -1px 0 rgb(255 255 255 / 0.06) inset, 0 1px 0 var(--vx-hw-rim-hi, rgb(255 255 255 / 0.1)); cursor: pointer; scroll-snap-align: start; -webkit-tap-highlight-color: transparent; }
${s} .paint-swatch input { position: absolute; inset: 0; opacity: 0; margin: 0; cursor: pointer; }
${s} .paint-swatch i { display: block; border-radius: 4px; background: var(--paint-sheen), var(--paint); box-shadow: 0 1px 0 rgb(255 255 255 / 0.4) inset, 0 -2px 3px rgb(0 0 0 / 0.45) inset, 0 1px 2px rgb(0 0 0 / 0.6); pointer-events: none; transition: transform 90ms var(--vx-ease-out, ease-out), box-shadow 120ms var(--vx-ease-out, ease-out); }
${s} .paint-swatch:active i { transform: scale(0.95); }
${s} .paint-swatch input:checked + i { box-shadow: 0 0 0 1.5px #ffffff, 0 0 0 3px var(--paint-accent), 0 0 10px color-mix(in srgb, var(--paint-accent) 55%, transparent); }
${s} .paint-swatch input:focus-visible + i { outline: 2px solid var(--vx-hw-focus, #f4f7fa); outline-offset: 2px; }
${s} .paint-track { position: relative; block-size: 4px; margin-inline: 1px; border-radius: 2px; background: var(--vx-hw-well, #0b0d11); box-shadow: 0 1px 2px rgb(0 0 0 / 0.85) inset, 0 1px 0 rgb(255 255 255 / 0.06); overflow: hidden; }
${s} .paint-track > i { position: absolute; inset-block: 0; inset-inline-start: calc(var(--track-pos, 0) * (100% - var(--track-size, 1) * 100%)); inline-size: calc(var(--track-size, 1) * 100%); border-radius: 2px; background: var(--vx-craft-carriage, linear-gradient(90deg, #3a4048, #8d949b 45%, #4a5058)); box-shadow: 0 0 0 0.5px rgb(0 0 0 / 0.6); }
${s} .paint-track[data-full="true"] > i { opacity: 0.35; }
${s} .finishes { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 5px; inline-size: 100%; }
${s} .finishes > label { position: relative; display: inline-flex; align-items: center; justify-content: center; min-inline-size: 0; min-block-size: 34px; padding: 7px 3px 9px; border-radius: 4px; background: var(--vx-craft-cap, var(--vx-hw-cap-top, linear-gradient(180deg, #32373d 0%, #21252a 100%))); color: var(--vx-craft-cap-ink, var(--vx-hw-cap-ink, #eef2f5)); font: 600 9.5px/1 var(--vx-font, system-ui, sans-serif); letter-spacing: 0.06em; text-transform: uppercase; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; cursor: pointer; user-select: none; -webkit-user-select: none; -webkit-tap-highlight-color: transparent; box-shadow: 0 1px 0 rgb(255 255 255 / 0.14) inset, 0 -1.5px 0 rgb(0 0 0 / 0.42) inset, 0 0 0 1px var(--vx-hw-rule, rgb(255 255 255 / 0.1)) inset, 0 2px 0 var(--vx-hw-cap-side, #0e1014); transition: transform 110ms var(--vx-ease-out, ease-out); }
${s} .finishes > label > input { position: absolute; inset: 0; opacity: 0; margin: 0; cursor: pointer; }
${s} .finishes > label:has(> input:focus-visible) { outline: 2px solid var(--vx-hw-focus, #f4f7fa); outline-offset: 2px; }
${s} .finishes > label:active { transform: translateY(1px); }
@media (hover: hover) and (pointer: fine) {
  ${s} .paint-swatch:hover i { filter: brightness(1.08); }
  ${s} :is(.paint-key, .finishes > label):hover { filter: brightness(1.08); }
}
@media (max-width: 640px) {
  ${s} .paint-chips { grid-template-columns: repeat(var(--paint-count, 18), calc((100% - 5 * var(--paint-gap)) / 6)); }
  ${s} .paint-swatch { block-size: 46px; }
}
@media (pointer: coarse) {
  ${s} .paint-key { min-block-size: 38px; }
  ${s} .finishes > label { min-block-size: 42px; }
}
@media (prefers-contrast: more) {
  ${s} .paint-swatch input:checked + i { box-shadow: 0 0 0 2px #ffffff, 0 0 0 4px var(--paint-accent); }
  ${s} .finishes > label:has(> input:checked) { box-shadow: 0 0 0 2px var(--paint-accent); }
  ${s} :is(.paint-key, .finishes > label) > .led { box-shadow: 0 0 0 1px var(--vx-hw-ink-dim, #c8d0d8); }
}
@media (prefers-reduced-motion: reduce) {
  ${s} .paint-swatch i,
  ${s} .paint-key,
  ${s} .finishes > label,
  ${s} :is(.paint-key, .finishes > label) > .led { transition-duration: 0.001ms !important; }
}
`
}

/**
 * The garage's variant of the selector (`paintPickerHtml({ bay: true })`), laid over `paintPickerCss` (#1379): the tab
 * strip and the finish matrix in recessed switch plates with deeper unlit grooves, the shade on a dark OLED, and 2 rows
 * of 7 chips in a tray, each in a socket that lights when picked. The surface sets the row heights (`--g-tab`,
 * `--g-readout`, `--g-chip`, `--g-finish`, `--g-gap`); the caps and the accent come from its #1351 build.
 */
export function paintBayCss(scope: string): string {
  const s = `${scope} .paint-bay`
  const well = 'background: #0b0c0f; box-shadow: inset 0 3px 6px rgb(0 0 0 / 0.85), 0 1px 0 var(--vx-craft-bevel, rgb(255 255 255 / 0.14));'
  const cap = 'inset 0 1px 0 rgb(255 255 255 / 0.18), inset 0 -3px 0 rgb(0 0 0 / 0.34), 0 2px 3px rgb(0 0 0 / 0.7)'
  return /* css */ `
${s} { --paint-gap: 5px; gap: var(--g-gap, 8px); }
${s}:is([data-finish="stock"], [data-finish="gloss"]) { --paint-sheen: linear-gradient(135deg, rgb(255 255 255 / 0.3) 0%, rgb(255 255 255 / 0.12) 49%, transparent 50%, rgb(0 0 0 / 0.26) 100%); }
${s} .paint-lbl { font: 700 12px/13px var(--vx-font, system-ui, sans-serif); letter-spacing: 0.04em; color: var(--vx-craft-ink, #f4f1ea); }
${s} .paint-family-row { grid-template-columns: minmax(0, 1fr) 28px; padding: 3px; border-radius: 7px; ${well} }
${s} .paint-families { padding-block-end: 0; }
${s} .paint-family { block-size: var(--g-tab, 40px); min-block-size: 0; padding: 0 2px 10px; font-size: 10.5px; font-weight: 700; letter-spacing: 0.02em; }
${s} .paint-family-more { block-size: var(--g-tab, 40px); min-block-size: 0; font-size: 17px; }
${s} .paint-family[aria-pressed="true"] { box-shadow: inset 0 2px 5px rgb(0 0 0 / 0.6), 0 3px 9px -2px var(--paint-accent); }
${s} :is(.paint-family, .finishes > label) > .led { inline-size: 54%; block-size: 4px; bottom: 5px; border-radius: 2px; background: color-mix(in srgb, var(--paint-accent) 26%, #07080a); box-shadow: inset 0 1px 2px #000, 0 1px 0 rgb(255 255 255 / 0.22); }
${s} .paint-family[aria-pressed="true"] > .led,
${s} .finishes > label:has(> input:checked) > .led { background: var(--paint-accent); box-shadow: inset 0 0 2px rgb(255 255 255 / 0.65), 0 0 8px var(--paint-accent); }
${s} .paint-readout-row { gap: 12px; }
${s} .paint-readout { block-size: var(--g-readout, 36px); align-items: center; gap: 6px; padding: 0 12px; border-radius: 7px; ${well} color: #f4f1ea; font-size: 12.5px; }
${s} :is(.paint-idx, .paint-of, .paint-count) { color: #aaa8a2; }
${s} .paint-name { margin-inline-start: 6px; font-weight: 700; }
${s} .paint-reset { block-size: var(--g-readout, 36px); min-block-size: 0; min-inline-size: 76px; padding: 0 12px; font-size: 10.5px; font-weight: 700; }
${s} .paint-tray { display: grid; grid-template-columns: minmax(0, 1fr); padding: 3px 4px; border-radius: 9px; ${well} }
${s} .paint-chips { grid-template-columns: repeat(var(--paint-cols, 9), calc((100% - 6 * var(--paint-gap)) / 7)); row-gap: 5px; padding: 2px; scroll-padding-inline: 2px; }
${s} .paint-swatch { block-size: var(--g-chip, 40px); }
${s} .paint-swatch:has(> input:checked) { box-shadow: 0 0 0 2px var(--paint-accent), 0 0 9px var(--paint-accent), inset 0 2px 4px rgb(0 0 0 / 0.85); }
${s} .paint-swatch input:checked + i { box-shadow: 0 1px 0 rgb(255 255 255 / 0.4) inset, 0 -2px 3px rgb(0 0 0 / 0.45) inset; }
${s} .paint-track { block-size: 3px; margin-block-start: 4px; }
${s} .finishes { gap: 5px; row-gap: 4px; padding: 3px; border-radius: 9px; ${well} }
${s} .finishes > label { block-size: var(--g-finish, 56px); min-block-size: 0; padding: 0 3px 10px; border-radius: 6px; font-size: 13px; letter-spacing: 0.01em; text-transform: none; box-shadow: ${cap}; }
${s} .finishes > label:has(> input:checked) { box-shadow: ${cap}, 0 0 13px -2px var(--paint-accent); }
`
}

/**
 * Shared v1 Paint & Finish markup: the family bank (REC first), the named-shade readout with RESET, one 2-row chip grid
 * per family (the active one shown), a scroll track, and the 2×3 bank of the 6 real finishes. `name` keeps each
 * surface's radio groups apart. (`swatches` is accepted for older callers; the chips are always drawn.) `bay` is the
 * garage's variant (`paintBayCss`): its two headings, the chips in a tray, Matte first, and RESET worded FACTORY.
 * `gpu` marks the enclosing wells and finish labels for the hardware pass on GPU-ready surfaces.
 */
export function paintPickerHtml(o: { name: string; swatches?: boolean; bay?: boolean; reset?: boolean; gpu?: boolean }): string {
  const n = esc(o.name), bay = o.bay === true
  const cavity = o.gpu && bay ? ' data-vx-hw="cavity"' : ''
  const led = o.gpu ? ' data-vx-hw="groove-led"' : ''
  const finishCap = o.gpu ? ' data-vx-hw="keycap"' : ''
  const finishes = bay ? BAY_FINISH_ORDER.map((id) => FINISHES.find(([f]) => f === id)!) : FINISHES
  const grids = PAINT_FAMILIES.map((f) => {
    const cols = Math.ceil(f.shades.length / 2)
    return `<div class="paint-chips" id="${n}-paint-${f.id}" data-paint-grid="${f.id}" role="radiogroup" aria-label="${esc(f.label)} paints" style="--paint-cols:${cols};--paint-count:${f.shades.length}"${f.id === 'rec' ? '' : ' hidden'}>${f.shades.map(([name, hex], i) =>
      `<label class="paint-swatch" title="${esc(name)}" style="--paint:${hex}" data-vx-color="${hex}"><input type="radio" name="${n}-colour" value="${hex}" data-family="${f.id}" data-index="${i}" aria-label="${esc(name)}"><i></i></label>`).join('')}</div>`
  }).join('')
  const track = '<div class="paint-track" aria-hidden="true"><i></i></div>'
  const reset = bay
    ? `<button class="paint-key paint-reset" type="button" title="Factory paint: put back the car's stock paint and finish" aria-label="Factory paint: reset colour and finish to stock">FACTORY</button>`
    : `<button class="paint-key paint-reset" type="button" title="Put back the car's stock paint and finish" aria-label="Reset to stock paint and finish">RESET<i class="led"${led} aria-hidden="true"></i></button>`
  return /* html */ `<div class="paint-picker paint-section${bay ? ' paint-bay' : ''}" data-finish="stock">
  <div class="paint-head"><span class="paint-lbl">${bay ? 'Curated Paint Selector' : 'Paint &amp; Finish'}</span></div>
  <div class="paint-family-row"${cavity}>
    <div class="paint-families" role="group" aria-label="Paint family">${PAINT_FAMILIES.map((f) =>
      `<button class="paint-key paint-family" type="button" data-paint-family="${f.id}" aria-controls="${n}-paint-${f.id}" aria-pressed="${String(f.id === 'rec')}">${esc(f.label.toUpperCase())}<i class="led"${led} aria-hidden="true"></i></button>`).join('')}</div>
    <button class="paint-key paint-family-more" type="button" aria-label="More paint families" title="More paint families">›</button>
  </div>
  <div class="paint-readout-row">
    <output class="paint-readout" aria-live="polite"><span class="paint-idx">--</span><span class="paint-of">/</span><span class="paint-count">${pad2(PAINT_FAMILIES[0].shades.length)}</span><span class="paint-name">Stock paint</span></output>
    ${o.reset === false ? '' : reset}
  </div>
  ${bay ? `<div class="paint-tray"${cavity}>${grids}${track}</div>
  <span class="paint-lbl paint-finish-lbl">Finish Matrix</span>` : `${grids}
  ${track}`}
  <div class="finishes"${cavity} role="radiogroup" aria-label="Finish">${finishes.map(([id, name]) =>
    `<label${finishCap}><input type="radio" name="${n}-finish" value="${id}">${esc(name)}<i class="led"${led} aria-hidden="true"></i></label>`).join('')}</div>
</div>`
}

/** The selector's state as it changes: a shade picked (`#rrggbb`), a finish id, or RESET to the car's stock paint. */
export interface PaintChange { colour?: string; finish?: number | null; reset?: boolean }

export interface PaintPickerHandle {
  readonly colour: string
  readonly finish: number | null
  /** The family key lit in the bank (`rec`, `red`, …). */
  readonly family: string
  set(r: Respray | null): void
  setFamily(id: string): void
  /** Puts back the stock paint and finish, as the RESET key does, and reports it. */
  reset(): void
}

type Box = { scrollLeft?: number; scrollWidth?: number; clientWidth?: number; offsetLeft?: number; offsetWidth?: number }
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

/**
 * Binds the shared selector in `root` (made from `paintPickerHtml`): calls `change` as soon as a chip, a finish or RESET
 * is pressed, so the Garage Respray panel, the Car Podium and Auto Stores live-preview in real time.
 */
export function paintPicker(root: ParentNode, name: string, change: (c: PaintChange) => void): PaintPickerHandle {
  let colour = '', finish: number | null = null, family = PAINT_FAMILIES[0].id

  const picker = root.querySelector<HTMLElement>('.paint-picker')
  const tabs = [...root.querySelectorAll<HTMLButtonElement>('[data-paint-family]')]
  const grids = [...root.querySelectorAll<HTMLElement>('[data-paint-grid]')]
  const chips = [...root.querySelectorAll<HTMLInputElement>(`input[name="${name}-colour"]`)]
  const finishes = [...root.querySelectorAll<HTMLInputElement>(`input[name="${name}-finish"]`)]
  const bank = root.querySelector<HTMLElement>('.paint-families')
  const more = root.querySelector<HTMLButtonElement>('.paint-family-more')
  const idxEl = root.querySelector<HTMLElement>('.paint-idx')
  const countEl = root.querySelector<HTMLElement>('.paint-count')
  const nameEl = root.querySelector<HTMLElement>('.paint-name')
  const resetKey = root.querySelector<HTMLButtonElement>('.paint-reset')
  const track = root.querySelector<HTMLElement>('.paint-track')

  const familyOf = (id: string) => PAINT_FAMILIES.find((f) => f.id === id) ?? PAINT_FAMILIES[0]
  const activeGrid = () => grids.find((g) => g.dataset.paintGrid === family)

  const syncTrack = () => {
    const g = activeGrid() as (HTMLElement & Box) | undefined
    if (!track || !g) return
    const total = num(g.scrollWidth), view = num(g.clientWidth), left = num(g.scrollLeft)
    const size = total > 0 && view > 0 ? Math.min(1, view / total) : 1
    const pos = total > view ? Math.max(0, Math.min(1, left / (total - view))) : 0
    track.style.setProperty('--track-size', size.toFixed(4))
    track.style.setProperty('--track-pos', pos.toFixed(4))
    track.setAttribute('data-full', String(size >= 0.999))
  }

  const syncMore = () => {
    const b = bank as (HTMLElement & Box) | null
    if (!more || !b) return
    const atEnd = num(b.scrollLeft) + num(b.clientWidth) >= num(b.scrollWidth) - 2
    more.textContent = atEnd && num(b.scrollWidth) > num(b.clientWidth) ? '‹' : '›'
  }

  /** Keeps the lit family key inside the bank's view (a key past BLUE scrolls into sight). */
  const revealTab = () => {
    const b = bank as (HTMLElement & Box) | null
    const t = tabs.find((x) => x.dataset.paintFamily === family) as (HTMLButtonElement & Box) | undefined
    if (!b || !t || !num(b.clientWidth)) return
    const l = num(t.offsetLeft) - num((tabs[0] as HTMLButtonElement & Box).offsetLeft), r = l + num(t.offsetWidth)
    if (l < num(b.scrollLeft)) b.scrollLeft = l
    else if (r > num(b.scrollLeft) + num(b.clientWidth)) b.scrollLeft = r - num(b.clientWidth)
    syncMore()
  }

  const show = () => {
    const f = familyOf(family)
    for (const t of tabs) t.setAttribute('aria-pressed', String(t.dataset.paintFamily === family))
    for (const g of grids) g.hidden = g.dataset.paintGrid !== family
    for (const c of chips) c.checked = !!colour && c.value === colour && c.dataset.family === family
    for (const x of finishes) x.checked = finish !== null && x.value === String(finish)
    const at = colour ? f.shades.findIndex(([, h]) => h === colour) : -1
    if (idxEl) idxEl.textContent = at >= 0 ? pad2(at + 1) : '--'
    if (countEl) countEl.textContent = pad2(f.shades.length)
    // A shade from another family keeps its name while you browse (`-- / 18 Signal Crimson`).
    if (nameEl) nameEl.textContent = at >= 0 ? f.shades[at][0] : colour ? (paintShadeOf(colour)?.name ?? `Custom ${colour.toUpperCase()}`) : 'Stock paint'
    picker?.setAttribute('data-finish', finish === null ? 'stock' : FINISH_SLUGS[finish] ?? 'stock')
    if (resetKey) resetKey.disabled = !colour && finish === null
    syncTrack()
  }

  const setFamily = (id: string) => {
    if (!PAINT_FAMILIES.some((f) => f.id === id)) return
    family = id
    const g = activeGrid() as (HTMLElement & Box) | undefined
    if (g && typeof g.scrollLeft === 'number') g.scrollLeft = 0
    show()
    revealTab()
  }

  const reset = () => {
    colour = ''
    finish = null
    show()
    change({ colour: '', finish: null, reset: true })
  }

  for (const t of tabs) t.onclick = () => setFamily(t.dataset.paintFamily ?? family)
  if (more && bank) {
    more.onclick = () => {
      const b = bank as HTMLElement & Box
      const atEnd = num(b.scrollLeft) + num(b.clientWidth) >= num(b.scrollWidth) - 2
      b.scrollLeft = atEnd ? 0 : num(b.scrollLeft) + num(b.clientWidth)
      syncMore()
    }
    bank.addEventListener?.('scroll', syncMore, { passive: true })
  }
  for (const g of grids) g.addEventListener?.('scroll', syncTrack, { passive: true })
  if (resetKey) resetKey.onclick = reset
  for (const c of chips) {
    c.onchange = () => {
      if (!c.checked) return
      colour = c.value
      show()
      change({ colour })
    }
  }
  for (const x of finishes) {
    x.onchange = () => {
      if (!x.checked) return
      finish = Number(x.value)
      show()
      change({ finish })
    }
  }

  show()
  // A picker bound while hidden (Auto Stores binds it in a closed dialog) has no size yet: measure once it is laid out.
  if (typeof ResizeObserver !== 'undefined') {
    const sized = new ResizeObserver(() => { syncTrack(); revealTab() })
    for (const g of grids) sized.observe(g as Element)
  }

  return {
    get colour() { return colour },
    get finish() { return finish },
    get family() { return family },
    set(r) {
      const nextColour = r?.colour ? (normalizeHex(r.colour) ?? '') : ''
      const nextFinish = r?.finish ?? null
      if (nextColour === colour && nextFinish === finish) return
      colour = nextColour
      finish = nextFinish
      const at = colour ? paintShadeOf(colour, family) : null
      if (at) family = at.family
      show()
      revealTab()
    },
    setFamily,
    reset,
  }
}
