// A car's paint (#711): the Car Podium's model (podium-ui.ts, workbench-vehicle.ts `setPaint`) as the game keeps it.
// A respray is a colour (sRGB hex, what a person picks) and a finish, one of the podium's (hero-mesh's OEM paint ids
// 0..4, or null for the car's own). It is saved with the car (save.ts `CarKind`), so the car made again wears it.
//
// A car drawn in cells (every street and garage car in today's release) wears the palette colour nearest the hex
// (palette.ts, kinds.rs) and shines or not by its finish (`coat`); a hero car (hero-mesh.ts) takes the colour and the
// finish as they are, as the podium's does. The picker (`paintPicker`) is the podium's controls, in one place: the
// podium and a garage both put it on their card.
//
// Strictly erasable TypeScript: Node checks it (test/garages.mjs).
import { palette } from './palette.ts'

/** Body paint finishes in hero-mesh's OEM catalog (ids 0..4); null leaves the car's own. The podium's list. */
export const FINISHES: readonly (readonly [number | null, string])[] = [
  [null, 'Factory'], [4, 'Gloss'], [0, 'Metallic'], [1, 'Pearl'], [2, 'Satin'], [3, 'Brushed'],
]
/** A respray: a colour as picked (`#rrggbb`, sRGB; '' keeps the car's own) and a finish (`FINISHES`' id, null for the car's own). */
export interface Respray { colour: string; finish: number | null }
/** How a car drawn in cells wears a respray: its palette colour byte (kinds.rs; null: its own) and whether it shines. */
export interface Coat { colour: number | null; matte: boolean; hex?: string | null; finish?: number | null }

const HEX = /^#[0-9a-f]{6}$/
/** A respray read from a save, as a stranger's data: a lower-case `#rrggbb` (or '') and a finish that is one of the list's. */
export function isRespray(v: unknown): v is Respray {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const r = v as Record<string, unknown>
  return typeof r.colour === 'string' && (r.colour === '' || HEX.test(r.colour)) && (r.colour !== '' || r.finish !== null) && (r.finish === null || FINISHES.some(([id]) => id !== null && id === r.finish))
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
 * The colours a garage offers first, each one the palette has exactly (so a car in cells comes out as its chip
 * shows): name and colour byte (kinds.rs `colour(hue, tone)` = 16 + hue * 10 + tone, or a grey 1..15).
 */
export const SWATCHES: readonly (readonly [name: string, colour: number])[] = [
  ['Signal red', 16 + 0 * 10 + 4], ['Garnet', 16 + 0 * 10 + 5], ['Sunset orange', 16 + 2 * 10 + 4], ['Taxi yellow', 16 + 4 * 10 + 4],
  ['Lime', 16 + 6 * 10 + 4], ['Racing green', 16 + 8 * 10 + 6], ['Teal', 16 + 12 * 10 + 5], ['Sky blue', 16 + 14 * 10 + 3],
  ['Midnight blue', 16 + 16 * 10 + 6], ['Violet', 16 + 19 * 10 + 5], ['Porcelain', 1], ['Sterling', 5], ['Graphite', 11], ['Black', 14],
]

/** A respray's colour by its swatch's name ("Teal"), or null for a colour picked off the swatches or none (#752). */
export function paintName(r: Respray | null | undefined): string | null {
  if (!r?.colour) return null
  const c = nearestColour(r.colour)
  return SWATCHES.find(([, s]) => s === c)?.[0] ?? null
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

/** The picker's markup: the colour (swatches, when given, and a well for any other), a factory reset and the finishes. */
export function paintPickerHtml(o: { name: string; swatches?: boolean }): string {
  const sw = o.swatches ? `<div class="paint-swatches" role="radiogroup" aria-label="Colour">${SWATCHES.map(([name, c]) => { const hex = colourHex(c); return `<label class="paint-swatch" title="${esc(name)}" style="--paint:${hex}"><input type="radio" name="${o.name}-colour" value="${hex}" aria-label="${esc(name)}"><i></i></label>` }).join('')}</div>` : ''
  return `${sw}<div class="row"><input type="color" class="paint" value="#c8ccd0" aria-label="Paint colour"><span class="grow note paint-name">${o.swatches ? 'Factory colour' : 'Paint colour'}</span><button class="vx-button paint-reset" type="button">Factory colour</button></div>
<div class="vx-toggle-group grid2 finishes" role="radiogroup" aria-label="Finish">${FINISHES.map(([id, name]) => `<label><input type="radio" name="${o.name}-finish" value="${id ?? ''}"${id === null ? ' checked' : ''}>${name}</label>`).join('')}</div>`
}

/** The picker's state as it changes: a colour picked (or '' for the car's own), a finish, or both reset. */
export interface PaintChange { colour?: string; finish?: number | null; reset?: true }

/**
 * Binds the picker in `root` (made from `paintPickerHtml`): calls `change` as a colour or finish is picked, and
 * returns what is picked now and a way to set it (a garage opens on the car's own paint).
 */
export function paintPicker(root: ParentNode, name: string, change: (c: PaintChange) => void): { readonly colour: string; readonly finish: number | null; set(r: Respray | null): void } {
  let colour = '', finish: number | null = null
  const well = root.querySelector<HTMLInputElement>('input.paint')!
  const label = root.querySelector<HTMLElement>('.paint-name'), reset = root.querySelector<HTMLButtonElement>('.paint-reset')!
  const swatches = [...root.querySelectorAll<HTMLInputElement>(`input[name="${name}-colour"]`)]
  const finishes = [...root.querySelectorAll<HTMLInputElement>(`input[name="${name}-finish"]`)]
  const show = () => {
    for (const s of swatches) s.checked = s.value === colour
    for (const f of finishes) f.checked = f.value === (finish === null ? '' : String(finish))
    if (colour) well.value = colour
    // No colour picked: the well shows no paint of its own (the car keeps the one it wears), not a grey.
    well.toggleAttribute('data-own', !colour)
    if (label && swatches.length) label.textContent = swatches.find((s) => s.checked)?.getAttribute('aria-label') ?? (colour ? 'Your own colour' : 'Factory colour')
    // (With swatches, as a garage's: the way back to the factory paint is offered once there is something to go back from.)
    if (swatches.length) reset.hidden = !colour && finish === null
  }
  well.oninput = () => { colour = well.value; show(); change({ colour }) }
  for (const s of swatches) s.onchange = () => { if (!s.checked) return; colour = s.value; show(); change({ colour }) }
  reset.onclick = () => { colour = ''; finish = null; show(); change({ reset: true }) }
  for (const f of finishes) f.onchange = () => { if (!f.checked) return; finish = f.value === '' ? null : Number(f.value); show(); change({ finish }) }
  return {
    get colour() { return colour },
    get finish() { return finish },
    set(r) { colour = r?.colour ?? ''; finish = r?.finish ?? null; show() },
  }
}
