// A car's paint (#711, #1334, #1335): the Car Podium's model (podium-ui.ts, workbench-vehicle.ts `setPaint`) as the
// game keeps it. A respray is a colour (sRGB hex, what a person picks) and a finish, one of the 5 real physical OEM
// paint finishes (hero-mesh's ids 0..4, or null when only colour is saved). It is saved with the car (save.ts
// `CarKind`), so the car made again wears it.
//
// A car drawn in cells wears the palette colour nearest the hex (palette.ts, kinds.rs) and shines or not by its finish
// (`coat`); a hero car (hero-mesh.ts) takes the colour and the finish as they are, as the podium's does. The shared
// v1 picker (`paintPicker`, `paintPickerHtml`, `paintPickerCss`) powers the Garage Respray panel, Car Podium, and Auto
// Stores from one owner.
//
// Strictly erasable TypeScript: Node checks it (test/garages.mjs, test/ui-gates.mjs).
import { palette } from './palette.ts'

/** Real physical body paint finishes in hero-mesh's OEM catalog (ids 0..4). Zero "Factory" option (#1334, #1335). */
export const FINISHES: readonly (readonly [number, string])[] = [
  [4, 'Gloss'],
  [0, 'Metallic'],
  [1, 'Pearl'],
  [2, 'Satin'],
  [3, 'Brushed'],
]

/** A respray: a colour as picked (`#rrggbb`, sRGB; '' keeps the car's own) and a finish (`FINISHES`' id, or null). */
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

/** How a car drawn in cells wears a respray: the nearest palette colour; a satin or brushed finish does not shine. */
export const coatOf = (r: Respray): Coat => ({
  colour: r.colour ? nearestColour(r.colour) : null,
  matte: r.finish === 2 || r.finish === 3,
  hex: r.colour || null,
  finish: r.finish,
})

/**
 * The 14 curated colours offered first, each one the palette has exactly (so a car in cells comes out as its chip
 * shows): arranged in 2 rows of 7 vertical paint-sample pills (neutrals/cools top, warms/deep tones bottom).
 */
export const SWATCHES: readonly (readonly [name: string, colour: number])[] = [
  ['Porcelain', 1], ['Sterling', 5], ['Graphite', 11], ['Sky blue', 16 + 14 * 10 + 3],
  ['Midnight blue', 16 + 16 * 10 + 6], ['Teal', 16 + 12 * 10 + 5], ['Racing green', 16 + 8 * 10 + 6],
  ['Taxi yellow', 16 + 4 * 10 + 4], ['Sunset orange', 16 + 2 * 10 + 4], ['Lime', 16 + 6 * 10 + 4],
  ['Signal red', 16 + 0 * 10 + 4], ['Garnet', 16 + 0 * 10 + 5], ['Violet', 16 + 19 * 10 + 5], ['Black', 14],
]

/** A respray's colour by its swatch's name ("Teal"), or null for a colour picked off the swatches or none (#752). */
export function paintName(r: Respray | null | undefined): string | null {
  if (!r?.colour) return null
  const c = nearestColour(r.colour)
  return SWATCHES.find(([, s]) => s === c)?.[0] ?? null
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

/** Shared v1 machined smoked-glass + Golden Gate Vermilion CSS for `paintPickerHtml`, scoped to `scope`. */
export function paintPickerCss(scope: string): string {
  return /* css */ `
${scope} .paint-section { display: grid; gap: 8px; }
${scope} .paint-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
${scope} .paint-lbl { margin: 0; font: 700 10.5px/1.1 var(--vx-font, system-ui, sans-serif); letter-spacing: 0.11em; text-transform: uppercase; color: var(--vx-hw-ink, #e8edf2); }
${scope} .paint-name { font: 600 11px/1.15 var(--vx-mono, ui-monospace, monospace); letter-spacing: 0.03em; color: var(--vx-hw-ink-dim, rgb(214 224 234 / 0.78)); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-inline-size: 58%; text-align: end; }
${scope} .paint-swatches { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 6px; padding: 7px; border-radius: 5px; background: var(--vx-hw-well, #0e1116); box-shadow: 0 1.5px 4px rgb(0 0 0 / 0.82) inset, 0 1px 0 var(--vx-hw-rim-hi, rgb(255 255 255 / 0.12)); }
${scope} .paint-swatch { position: relative; display: grid; place-items: center; block-size: 46px; cursor: pointer; margin: 0; -webkit-tap-highlight-color: transparent; }
${scope} .paint-swatch input { position: absolute; inset: -3px; opacity: 0; margin: 0; cursor: pointer; }
${scope} .paint-swatch i { display: block; inline-size: 100%; block-size: 100%; border-radius: 5px; background: linear-gradient(155deg, rgb(255 255 255 / 0.56) 0%, rgb(255 255 255 / 0.14) 24%, transparent 48%, rgb(0 0 0 / 0.42) 100%), var(--paint); box-shadow: 0 1px 0 rgb(255 255 255 / 0.44) inset, 0 -2px 4px rgb(0 0 0 / 0.52) inset, 0 2px 4px rgb(0 0 0 / 0.6); transition: transform 90ms var(--vx-ease-out, ease-out), box-shadow 120ms var(--vx-ease-out, ease-out); }
${scope} .paint-swatch:active i { transform: scale(0.94); }
${scope} .paint-swatch input:checked + i { box-shadow: 0 0 0 1.5px #ffffff, 0 0 0 3px var(--vx-vermilion, #ff4f24), 0 0 12px var(--vx-vermilion-glow, rgb(255 79 36 / 0.55)); }
${scope} .paint-swatch input:focus-visible + i { outline: 2px solid var(--vx-hw-focus, #f4f7fa); outline-offset: 2px; }
${scope} .paint-custom-btn { inline-size: 100%; min-block-size: 38px; padding: 7px 11px; justify-content: space-between; gap: 8px; font: 600 11px/1 var(--vx-font, system-ui, sans-serif); letter-spacing: 0.08em; text-transform: uppercase; }
${scope} .paint-custom-btn[data-active="true"],
${scope} .paint-custom-btn[aria-expanded="true"] { background: var(--vx-hw-cap-on, linear-gradient(180deg, #3a2621 0%, #241814 100%)); box-shadow: 0 0 0 1px rgb(255 79 36 / 0.85), 0 0 9px var(--vx-vermilion-bounce, rgb(255 79 36 / 0.25)), 0 1px 0 var(--vx-hw-cap-side, #0d0f13); }
${scope} .paint-custom-left { display: inline-flex; align-items: center; gap: 8px; min-inline-size: 0; }
${scope} .paint-custom-chip { inline-size: 16px; block-size: 16px; border-radius: 3px; flex: none; background: conic-gradient(from 0deg, #ff4f24, #ffbe3b, #36d977, #38bdf8, #8b5cf6, #ff4f24); box-shadow: 0 0 0 1px rgb(255 255 255 / 0.32) inset, 0 1px 3px rgb(0 0 0 / 0.65); }
${scope} .paint-custom-chip[data-picked="true"] { background: linear-gradient(155deg, rgb(255 255 255 / 0.42), transparent 52%, rgb(0 0 0 / 0.34)), var(--custom-paint, #ff4f24); }
${scope} .paint-custom-hex { font: 600 10.5px/1 var(--vx-mono, ui-monospace, monospace); font-variant-numeric: tabular-nums; color: var(--vx-hw-ink-dim, rgb(214 224 234 / 0.78)); letter-spacing: 0.04em; }
${scope} .paint-custom-btn[data-active="true"] .paint-custom-hex { color: var(--vx-hw-ink, #eef2f5); }
${scope} .paint-custom-drawer { display: grid; gap: 9px; padding: 10px; border-radius: 5px; background: var(--vx-hw-well, #0e1116); box-shadow: 0 1.5px 4px rgb(0 0 0 / 0.82) inset, 0 0 0 1px var(--vx-hw-rule, rgb(255 255 255 / 0.10)); }
${scope} .paint-custom-drawer[hidden] { display: none !important; }
${scope} .paint-hex-row { display: flex; align-items: center; gap: 8px; }
${scope} .paint-custom-preview { inline-size: 36px; block-size: 36px; border-radius: 4px; flex: none; background: linear-gradient(155deg, rgb(255 255 255 / 0.45), transparent 48%, rgb(0 0 0 / 0.38)), var(--custom-paint, #ff4f24); box-shadow: 0 0 0 1px rgb(255 255 255 / 0.28) inset, 0 2px 5px rgb(0 0 0 / 0.6); }
${scope} input.paint-hex { flex: 1 1 auto; min-inline-size: 0; block-size: 36px; padding: 0 10px; border: 1px solid var(--vx-hw-rule, rgb(255 255 255 / 0.16)); border-radius: 4px; background: var(--vx-hw-well, #090b0f); color: var(--vx-hw-ink, #f0f4f8); font: 600 16px/1 var(--vx-mono, ui-monospace, monospace); font-variant-numeric: tabular-nums; letter-spacing: 0.06em; text-transform: uppercase; box-shadow: 0 1.5px 3px rgb(0 0 0 / 0.85) inset; }
${scope} input.paint-hex:focus-visible { outline: 2px solid var(--vx-vermilion, #ff4f24); outline-offset: 1px; border-color: var(--vx-vermilion, #ff4f24); }
${scope} input.paint-hex[aria-invalid="true"] { border-color: var(--vx-vermilion, #ff4f24); box-shadow: 0 0 0 1px var(--vx-vermilion, #ff4f24), 0 1.5px 3px rgb(0 0 0 / 0.85) inset; }
${scope} .paint-hex-err { margin: 0; font: 500 11px/1.25 var(--vx-font, system-ui, sans-serif); color: var(--vx-hw-accent-ink, #ff6a2e); }
${scope} .paint-hex-err[hidden] { display: none !important; }
${scope} .paint-hsl { display: grid; gap: 7px; }
${scope} .paint-hsl-row { display: grid; grid-template-columns: 16px minmax(0, 1fr) 36px; align-items: center; gap: 8px; }
${scope} .paint-hsl-row > span { font: 700 10px/1 var(--vx-mono, ui-monospace, monospace); color: var(--vx-hw-ink-dim, rgb(214 224 234 / 0.78)); letter-spacing: 0.06em; }
${scope} .paint-hsl-row > output { font: 600 10.5px/1 var(--vx-mono, ui-monospace, monospace); font-variant-numeric: tabular-nums; color: var(--vx-hw-ink, #eef2f5); text-align: end; }
${scope} .paint-hsl-slider { appearance: none; -webkit-appearance: none; inline-size: 100%; block-size: 10px; margin: 0; border-radius: 3px; cursor: ew-resize; box-shadow: 0 1px 2px rgb(0 0 0 / 0.8) inset, 0 0 0 1px rgb(255 255 255 / 0.14); touch-action: pan-y; }
${scope} .paint-hsl-slider.hsl-h { background: linear-gradient(90deg, #ff0000 0%, #ffff00 17%, #00ff00 33%, #00ffff 50%, #0000ff 67%, #ff00ff 83%, #ff0000 100%); }
${scope} .paint-hsl-slider.hsl-s { background: linear-gradient(90deg, hsl(var(--hsl-h, 12) 0% var(--hsl-l, 57%)), hsl(var(--hsl-h, 12) 100% var(--hsl-l, 57%))); }
${scope} .paint-hsl-slider.hsl-l { background: linear-gradient(90deg, #000000 0%, hsl(var(--hsl-h, 12) var(--hsl-s, 100%) 50%) 50%, #ffffff 100%); }
${scope} .paint-hsl-slider::-webkit-slider-thumb { -webkit-appearance: none; inline-size: 14px; block-size: 18px; border-radius: 3px; border: 1px solid rgb(255 255 255 / 0.34); background: linear-gradient(180deg, #4b525c 0%, #262b31 100%); box-shadow: 0 1px 3px rgb(0 0 0 / 0.75); }
${scope} .paint-hsl-slider::-moz-range-thumb { inline-size: 14px; block-size: 18px; border-radius: 3px; border: 1px solid rgb(255 255 255 / 0.34); background: linear-gradient(180deg, #4b525c 0%, #262b31 100%); box-shadow: 0 1px 3px rgb(0 0 0 / 0.75); }
${scope} .paint-hsl-slider:focus-visible { outline: 2px solid var(--vx-hw-focus, #f4f7fa); outline-offset: 2px; }
${scope} .paint-groove { margin-block: 2px; }
${scope} .finishes { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 6px; inline-size: 100%; box-sizing: border-box; }
${scope} .finishes > label { grid-column: span 2; position: relative; display: inline-flex; align-items: center; justify-content: center; min-inline-size: 0; min-block-size: 38px; padding: 11px 4px 7px; border-radius: 5px; background: var(--vx-hw-cap-top, linear-gradient(180deg, #32373d 0%, #21252a 100%)); color: var(--vx-hw-cap-ink, #eef2f5); font: 600 10.5px/1 var(--vx-font, system-ui, sans-serif); letter-spacing: 0.06em; text-transform: uppercase; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; cursor: pointer; user-select: none; -webkit-user-select: none; -webkit-tap-highlight-color: transparent; box-shadow: 0 1px 0 rgb(255 255 255 / 0.14) inset, 0 -1.5px 0 rgb(0 0 0 / 0.42) inset, 0 0 0 1px var(--vx-hw-rule, rgb(255 255 255 / 0.10)) inset, 0 2px 0 var(--vx-hw-cap-side, #0e1014); transition: transform 110ms var(--vx-ease-out, ease-out), box-shadow 120ms var(--vx-ease-out, ease-out); }
${scope} .finishes > label:nth-child(4),
${scope} .finishes > label:nth-child(5) { grid-column: span 3; }
${scope} .finishes > label > input { position: absolute; inset: 0; opacity: 0; margin: 0; cursor: pointer; }
${scope} .finishes > label > .led { position: absolute; top: 4px; left: 50%; transform: translateX(-50%); inline-size: 22px; block-size: 2.5px; border-radius: 1.5px; background: rgb(255 255 255 / 0.12); pointer-events: none; transition: background-color 120ms var(--vx-ease-out, ease-out), box-shadow 120ms var(--vx-ease-out, ease-out); }
${scope} .finishes > label:has(> input:checked) { background: var(--vx-hw-cap-on, linear-gradient(180deg, #3a2621 0%, #241814 100%)); box-shadow: 0 0 0 1.5px var(--vx-vermilion, #ff4f24), 0 0 10px var(--vx-vermilion-bounce, rgb(255 79 36 / 0.25)), 0 1px 0 rgb(255 214 200 / 0.18) inset, 0 1.5px 0 var(--vx-hw-cap-side, #0e1014); }
${scope} .finishes > label:has(> input:checked) > .led { background: var(--vx-vermilion, #ff4f24); box-shadow: 0 0 8px var(--vx-vermilion-glow, rgb(255 79 36 / 0.65)); }
${scope} .finishes > label:has(> input:focus-visible) { outline: 2px solid var(--vx-hw-focus, #f4f7fa); outline-offset: 2px; }
${scope} .finishes > label:active { transform: translateY(1px); }
@media (hover: hover) and (pointer: fine) {
  ${scope} .paint-swatch:hover i { filter: brightness(1.08); }
  ${scope} .finishes > label:hover:not(:has(> input:checked)) { filter: brightness(1.08); }
}
@media (pointer: coarse) {
  ${scope} .paint-custom-btn { min-block-size: 44px; }
  ${scope} .finishes > label { min-block-size: 42px; }
  ${scope} .paint-hsl-slider { block-size: 14px; }
  ${scope} .paint-hsl-slider::-webkit-slider-thumb { inline-size: 20px; block-size: 24px; }
  ${scope} .paint-hsl-slider::-moz-range-thumb { inline-size: 20px; block-size: 24px; }
}
@media (prefers-contrast: more) {
  ${scope} .paint-swatch input:checked + i { box-shadow: 0 0 0 2px #ffffff, 0 0 0 4px var(--vx-vermilion, #ff4f24); }
  ${scope} .finishes > label:has(> input:checked) { box-shadow: 0 0 0 2px var(--vx-vermilion, #ff4f24); }
}
@media (prefers-reduced-motion: reduce) {
  ${scope} .paint-swatch i,
  ${scope} .finishes > label,
  ${scope} .finishes > label > .led { transition-duration: 0.001ms !important; }
}
`
}

/** Shared v1 picker markup: 2x7 vertical domed swatches, Custom Colour drawer (HSL + hex), and 5 real physical finishes. */
export function paintPickerHtml(o: { name: string; swatches?: boolean }): string {
  const drawerId = `${esc(o.name)}-custom-drawer`
  const sw = o.swatches
    ? `<div class="paint-swatches" role="radiogroup" aria-label="Paint colour">${SWATCHES.map(([name, c]) => {
      const hex = colourHex(c)
      return `<label class="paint-swatch" title="${esc(name)}" style="--paint:${hex}"><input type="radio" name="${esc(o.name)}-colour" value="${hex}" aria-label="${esc(name)}"><i></i></label>`
    }).join('')}</div>`
    : ''
  return /* html */ `<div class="paint-section paint-colour-sec">
  <div class="paint-head"><span class="paint-lbl">Paint Colour</span><span class="paint-name">Current coat</span></div>
  ${sw}
  <button class="vx-hw-key paint-custom-btn" type="button" aria-expanded="false" aria-controls="${drawerId}" data-active="false">
    <span class="paint-custom-left"><span class="paint-custom-chip" aria-hidden="true"></span><span>Custom Colour</span></span>
    <span class="paint-custom-hex" aria-hidden="true">+</span>
  </button>
  <div class="paint-custom-drawer" id="${drawerId}" hidden>
    <div class="paint-hex-row">
      <span class="paint-custom-preview" aria-hidden="true"></span>
      <input type="text" class="paint-hex" value="#ff4f24" maxlength="7" spellcheck="false" autocomplete="off" inputmode="text" placeholder="#FF4F24" aria-label="Custom hex colour">
    </div>
    <p class="paint-hex-err" role="alert" hidden>Enter a 6-digit hex colour (e.g. #FF4F24)</p>
    <div class="paint-hsl">
      <label class="paint-hsl-row"><span>H</span><input type="range" class="paint-hsl-slider hsl-h" min="0" max="360" step="1" value="12" aria-label="Hue"><output class="hsl-h-val">12°</output></label>
      <label class="paint-hsl-row"><span>S</span><input type="range" class="paint-hsl-slider hsl-s" min="0" max="100" step="1" value="100" aria-label="Saturation"><output class="hsl-s-val">100%</output></label>
      <label class="paint-hsl-row"><span>L</span><input type="range" class="paint-hsl-slider hsl-l" min="0" max="100" step="1" value="57" aria-label="Lightness"><output class="hsl-l-val">57%</output></label>
    </div>
  </div>
</div>
<hr class="vx-groove paint-groove" aria-hidden="true">
<div class="paint-section paint-finish-sec">
  <div class="paint-head"><span class="paint-lbl">Finish</span></div>
  <div class="finishes" role="radiogroup" aria-label="Finish">${FINISHES.map(([id, name]) => `<label><i class="led" aria-hidden="true"></i><input type="radio" name="${esc(o.name)}-finish" value="${id}">${esc(name)}</label>`).join('')}</div>
</div>`
}

/** The picker's state as it changes: a colour picked (`#rrggbb`), or a real physical finish id (`0..4`). */
export interface PaintChange { colour?: string; finish?: number | null }

export interface PaintPickerHandle {
  readonly colour: string
  readonly finish: number | null
  readonly customOpen: boolean
  set(r: Respray | null): void
  setCustomOpen(open: boolean): void
  /** Validates and applies a hex string (e.g. `#ff4f24`); returns the normalized hex or `null` if invalid. */
  applyHex(raw: string): string | null
}

/**
 * Binds the shared v1 picker in `root` (made from `paintPickerHtml`): calls `change` immediately as any swatch,
 * custom colour (hex or HSL), or real finish is picked so both Garage Bay and Car Podium live-preview in real time.
 */
export function paintPicker(root: ParentNode, name: string, change: (c: PaintChange) => void): PaintPickerHandle {
  let colour = '', finish: number | null = null
  let customOpen = false
  let hsl: [number, number, number] = [12, 100, 57]

  const label = root.querySelector<HTMLElement>('.paint-name')
  const swatches = [...root.querySelectorAll<HTMLInputElement>(`input[name="${name}-colour"]`)]
  const finishes = [...root.querySelectorAll<HTMLInputElement>(`input[name="${name}-finish"]`)]
  const customBtn = root.querySelector<HTMLButtonElement>('.paint-custom-btn')
  const customChip = root.querySelector<HTMLElement>('.paint-custom-chip')
  const customHexBadge = root.querySelector<HTMLElement>('.paint-custom-hex')
  const drawer = root.querySelector<HTMLElement>('.paint-custom-drawer')
  const preview = root.querySelector<HTMLElement>('.paint-custom-preview')
  const hexInput = root.querySelector<HTMLInputElement>('input.paint-hex')
  const hexErr = root.querySelector<HTMLElement>('.paint-hex-err')
  const sliderH = root.querySelector<HTMLInputElement>('.hsl-h')
  const sliderS = root.querySelector<HTMLInputElement>('.hsl-s')
  const sliderL = root.querySelector<HTMLInputElement>('.hsl-l')
  const outH = root.querySelector<HTMLElement>('.hsl-h-val')
  const outS = root.querySelector<HTMLElement>('.hsl-s-val')
  const outL = root.querySelector<HTMLElement>('.hsl-l-val')

  const syncSliders = () => {
    const [h, s, l] = hsl
    if (sliderH) sliderH.value = String(h)
    if (sliderS) sliderS.value = String(s)
    if (sliderL) sliderL.value = String(l)
    if (outH) outH.textContent = `${h}°`
    if (outS) outS.textContent = `${s}%`
    if (outL) outL.textContent = `${l}%`
    if (drawer) {
      drawer.style.setProperty('--hsl-h', String(h))
      drawer.style.setProperty('--hsl-s', `${s}%`)
      drawer.style.setProperty('--hsl-l', `${l}%`)
    }
  }

  const clearHexError = () => {
    hexInput?.removeAttribute('aria-invalid')
    if (hexErr) hexErr.hidden = true
  }

  const show = (syncHexField = true) => {
    let matchedSwatch: HTMLInputElement | undefined
    for (const s of swatches) {
      const on = !!colour && s.value === colour
      s.checked = on
      if (on) matchedSwatch = s
    }
    for (const f of finishes) f.checked = finish !== null && f.value === String(finish)
    const isCustom = !!colour && !matchedSwatch
    const displayHex = colour || hslToHex(hsl[0], hsl[1], hsl[2])
    if (customBtn) {
      customBtn.setAttribute('aria-expanded', String(customOpen))
      customBtn.setAttribute('data-active', String(isCustom))
    }
    if (customChip) {
      customChip.setAttribute('data-picked', String(isCustom))
      customChip.style?.setProperty?.('--custom-paint', displayHex)
    }
    if (customHexBadge) {
      customHexBadge.textContent = isCustom ? colour.toUpperCase() : customOpen ? '−' : '+'
    }
    if (drawer) drawer.hidden = !customOpen
    if (preview) preview.style.setProperty('--custom-paint', displayHex)
    if (syncHexField && hexInput) {
      hexInput.value = displayHex.toUpperCase()
      clearHexError()
    }
    syncSliders()
    if (label) {
      label.textContent = matchedSwatch?.getAttribute('aria-label')
        ?? (colour ? `Custom · ${colour.toUpperCase()}` : 'Current coat')
    }
  }

  const setCustomOpen = (open: boolean) => {
    customOpen = open
    if (open && !colour) {
      hsl = [12, 100, 57]
    } else if (open && colour) {
      hsl = hexToHsl(colour)
    }
    show(true)
  }

  const applyHex = (raw: string): string | null => {
    const norm = normalizeHex(raw)
    if (!norm) {
      hexInput?.setAttribute('aria-invalid', 'true')
      if (hexErr) hexErr.hidden = false
      return null
    }
    clearHexError()
    colour = norm
    hsl = hexToHsl(norm)
    show(true)
    change({ colour })
    return norm
  }

  if (customBtn) {
    customBtn.onclick = () => {
      setCustomOpen(!customOpen)
      if (customOpen) hexInput?.focus({ preventScroll: true })
    }
  }

  if (hexInput) {
    hexInput.oninput = () => {
      const raw = hexInput.value.trim()
      // Live-preview as soon as a full 6-digit hex is typed (with or without leading #).
      const digits = raw.startsWith('#') ? raw.slice(1) : raw
      if (/^[0-9a-fA-F]{6}$/.test(digits)) {
        const norm = `#${digits.toLowerCase()}`
        clearHexError()
        colour = norm
        hsl = hexToHsl(norm)
        show(false)
        change({ colour })
      } else {
        clearHexError()
      }
    }
    hexInput.onchange = () => {
      if (hexInput.value.trim()) applyHex(hexInput.value)
    }
  }

  const onSlider = () => {
    const h = Number(sliderH?.value ?? hsl[0])
    const s = Number(sliderS?.value ?? hsl[1])
    const l = Number(sliderL?.value ?? hsl[2])
    hsl = [Math.round(h), Math.round(s), Math.round(l)]
    colour = hslToHex(hsl[0], hsl[1], hsl[2])
    clearHexError()
    show(true)
    change({ colour })
  }
  if (sliderH) sliderH.oninput = onSlider
  if (sliderS) sliderS.oninput = onSlider
  if (sliderL) sliderL.oninput = onSlider

  for (const s of swatches) {
    s.onchange = () => {
      if (!s.checked) return
      colour = s.value
      hsl = hexToHsl(colour)
      clearHexError()
      show(true)
      change({ colour })
    }
  }
  for (const f of finishes) {
    f.onchange = () => {
      if (!f.checked) return
      finish = Number(f.value)
      show(false)
      change({ finish })
    }
  }

  show(true)

  return {
    get colour() { return colour },
    get finish() { return finish },
    get customOpen() { return customOpen },
    set(r) {
      const nextColour = r?.colour ? (normalizeHex(r.colour) ?? '') : ''
      const nextFinish = r?.finish ?? null
      // A re-render with the same paint keeps what is being edited: a grey loses its hue, and a half-typed hex its text.
      if (nextColour === colour && nextFinish === finish) return
      colour = nextColour
      finish = nextFinish
      if (colour) hsl = hexToHsl(colour)
      show(true)
    },
    setCustomOpen,
    applyHex,
  }
}
