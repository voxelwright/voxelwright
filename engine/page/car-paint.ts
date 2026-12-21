// Street car paint overrides (#1645, moved out of the retired LOD2 fleet in #2239): the measured factory body colour
// and clear coat of shipped cars, and the linear RGB a street car's palette or paint variant asks for. The sculpted
// street cars, the garages and the kept-car view read these; values are unchanged from the fleet they came from.
import type { HuskPaintOverride } from './husk-materials.ts'
import { HUSK_PAINT_FINISHES } from './husk-materials.ts'
import { palette } from './palette.ts'

const worldPalette = palette()

/** Dielectric clearcoat finish matching the baked `outside.material` texels of shipped HSK1 packs (`rough=0.35, metal=0, coat=0.99`, #1645). */
const FACTORY_CLEARCOAT: NonNullable<HuskPaintOverride['finish']> = Object.freeze({
  roughness: 0.35,
  metallic: 0.0,
  clearcoat: 0.99,
  flake: 0.0,
})

/**
 * Mean linear baked body-paint RGB for each shipped HSK1 factory car (measured over `paintMask >= 0.63` texels).
 * Factory car JSONs share a placeholder coarse palette (`2444`), so `paint < 0` on the fallback fleet uses the
 * real baked factory colour & clearcoat instead of snapping from dark metallic grey at the full-pack handoff (#1645).
 */
export const FACTORY_BASE_PAINT: Readonly<Record<string, readonly [number, number, number]>> = Object.freeze({
  saloon: [0.354, 0.048, 0.058],
  paymo: [0.801, 0.812, 0.821],
  suv: [0.319, 0.335, 0.344],
  steiner: [0.408, 0.411, 0.426],
  pious: [0.286, 0.294, 0.303],
  rove: [0.276, 0.278, 0.280],
  polygon: [0.335, 0.333, 0.335],
  furia: [0.329, 0.336, 0.351],
  adler: [0.406, 0.415, 0.432],
  hoshi_wrt: [0.108, 0.185, 0.401],
  caliber_hawk: [0.299, 0.308, 0.328],
  jager_t_pose: [0.540, 0.563, 0.600],
  coupe: [0.391, 0.120, 0.119],
  toro_furia_60: [0.606, 0.182, 0.050],
  valor_duelist: [0.715, 0.397, 0.057],
})

/** Linear luminance of the fleet atlas's neutral paint tile (200/255 sRGB): the `srcLum` every fallback paint texel has. */
export const FLEET_PAINT_TILE_LUM = 0.578

/**
 * Fleet-only brightness gain over `FACTORY_BASE_PAINT`, for the models whose factory fallback door did not match the
 * full pack in matched captures (#1645 C3a). Sent as `refLuminance` (the shader paints `color * tileLum / refLuminance`),
 * so `.color` stays the baked value that garage and finish-only resprays read. The shader caps the gain at 1.35 and
 * `writeCarPaintRec` caps `refLuminance` at 1, so the lowest gain possible is `FLEET_PAINT_TILE_LUM`.
 */
export const FLEET_FACTORY_GAIN: Readonly<Record<string, number>> = Object.freeze({
  suv: FLEET_PAINT_TILE_LUM,
  polygon: 1.35,
})

/**
 * Extracts a linear RGB `HuskPaintOverride` for a street car from its model record + paint variant index.
 * Uses measured factory linear RGB + dielectric clearcoat when no variant is active (`paint < 0`), matching the
 * detailed HSK1 pack across the LOD handoff (#1645).
 */
export function carPaintOverrideFor(
  model: {
    readonly id?: string
    readonly kind?: string
    /** Explicit Valet or garage colour, including when the collision core has no paint slots. */
    readonly coat?: number
    readonly body?: { readonly palette: readonly number[]; readonly roles?: readonly string[] }
    readonly variants?: readonly { readonly name: string; readonly body: readonly number[] }[]
  },
  paint: number,
): HuskPaintOverride | null {
  const variant = paint >= 0 && model.variants && paint < model.variants.length ? model.variants[paint] : null
  if (!variant && model.id && model.coat === undefined) {
    const id = model.id.toLowerCase().trim()
    const factoryRgb = FACTORY_BASE_PAINT[id]
    const gain = FLEET_FACTORY_GAIN[id]
    if (factoryRgb) return { color: factoryRgb, weight: 1, finish: FACTORY_CLEARCOAT, ...(gain && paint < 0 ? { refLuminance: FLEET_PAINT_TILE_LUM / gain } : {}) }
  }
  const body = model.body
  if (!body) return null
  const pal = variant?.body ?? body.palette
  const roles = body.roles
  let kind = model.coat ?? 0
  if (!kind && roles) {
    for (let i = 0; i < roles.length && i < pal.length; i++) {
      if (roles[i] === 'paint' && pal[i]) { kind = pal[i]; break }
    }
  }
  if (!kind) {
    for (let i = 0; i < pal.length; i++) {
      const k = pal[i]
      if (!k) continue
      const mat = k & 15
      if (mat === 12 || mat === 9 || mat === 10) { kind = k; break }
    }
  }
  const colorIdx = (kind >>> 8) & 0xff
  if (colorIdx === 0) {
    // Transit defaults when uncoloured
    if (model.kind === 'bus' || model.kind === 'trolley') return { color: [0.52, 0.06, 0.05], weight: 1, finish: HUSK_PAINT_FINISHES.solidGloss }
    if (model.kind === 'tram') return { color: [0.08, 0.24, 0.14], weight: 1, finish: HUSK_PAINT_FINISHES.solidGloss }
    if (model.kind === 'cable') return { color: [0.36, 0.07, 0.06], weight: 1, finish: HUSK_PAINT_FINISHES.solidGloss }
    if (model.kind === 'robotaxi') return { color: [0.74, 0.76, 0.78], weight: 1, finish: HUSK_PAINT_FINISHES.pearlFlake }
    return { color: [0.42, 0.44, 0.48], weight: 1, finish: HUSK_PAINT_FINISHES.metallicFlake }
  }
  const o = colorIdx * 4
  const r = Math.min(0.95, Math.max(0.015, worldPalette[o]))
  const g = Math.min(0.95, Math.max(0.015, worldPalette[o + 1]))
  const b = Math.min(0.95, Math.max(0.015, worldPalette[o + 2]))
  const isTransit = model.kind === 'bus' || model.kind === 'trolley' || model.kind === 'tram' || model.kind === 'cable' || model.kind === 'truck' || model.kind === 'van'
  return {
    color: [r, g, b],
    weight: 1,
    finish: isTransit ? HUSK_PAINT_FINISHES.solidGloss : HUSK_PAINT_FINISHES.metallicFlake,
  }
}
