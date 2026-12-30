// Reads a car's drawn lamp signature off its own frames (#584): the check the workbench warns on and the scorecard gates on every headlamp crop of
// a car whose registry `lamps` draw no amber (no brow, white side lenses). Every hero used to draw the Richter's amber
// brow and amber side lenses, which the steiner's round lamps and intake blades and the patrol's bumper hooks showed.
import { heroLamps } from './hero-vehicles.ts'

/** The crops `amberGate` reads: the car's headlamp close-ups. */
export const LAMP_GATE_CROPS = Object.freeze(['headlight-l', 'headlight-l-3q'])
/** Most of a headlamp crop's amber a car may draw when its lamps have none (reflections of a warm floor stay under). */
export const MAX_AMBER_SHARE = 0.002

/**
 * The share of an RGBA image's pixels that read as lit amber: bright (red channel 150 or more), saturated (0.55 or
 * more) and hued 15-50 degrees, between red and yellow. Tail red (under 15 degrees) and white light are not amber.
 */
export function amberShare({ width, height, data }: { width: number; height: number; data: Uint8Array<ArrayBuffer> }) {
  let amber = 0
  for (let i = 0; i < width * height; i++) {
    const r = data[i * 4], g = data[i * 4 + 1], b = data[i * 4 + 2]
    const max = Math.max(r, g, b), min = Math.min(r, g, b)
    if (r < 150 || max === 0 || (max - min) / max < 0.55 || max !== r) continue
    const hue = 60 * ((g - b) / (max - min))
    if (hue >= 15 && hue <= 50) amber++
  }
  return amber / (width * height)
}

/**
 * The share of amber `image` (a crop `roi`) shows when hero `id`'s lamps draw none, or null when the gate does not apply.
 * It never throws: an amber crop must not stop a workbench run before its scorecard is written. The scorecard's
 * `lamp-amber` gate (sf/gates/lamp-amber.ts) fails on `amberShare(...) > MAX_AMBER_SHARE`, and `amberOver` is the same test.
 */
export function amberGate(id: PropertyKey, roi: string, image: { width: number; height: number; data: Uint8Array<ArrayBuffer> }) {
  const lamps = heroLamps(id)
  if (!lamps || lamps.brow || lamps.aux !== 'white' || !LAMP_GATE_CROPS.includes(roi)) return null
  return amberShare(image)
}

/** True when `share` (from `amberGate`) is over the limit. */
export const amberOver = (share: number | null) => share !== null && share > MAX_AMBER_SHARE
