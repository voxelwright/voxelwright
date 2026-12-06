// Reads a car's drawn lamp signature off its own frames (#584): the gate the workbench runs on every headlamp crop of
// a car whose registry `lamps` draw no amber (no brow, white side lenses). Every hero used to draw the Richter's amber
// brow and amber side lenses, which the steiner's round lamps and intake blades and the patrol's bumper hooks showed.
import { heroLamps } from './hero-vehicles.mjs'

/** The crops `amberGate` reads: the car's headlamp close-ups. */
export const LAMP_GATE_CROPS = Object.freeze(['headlight-l', 'headlight-l-3q'])
/** Most of a headlamp crop's amber a car may draw when its lamps have none (reflections of a warm floor stay under). */
export const MAX_AMBER_SHARE = 0.002

/**
 * The share of an RGBA image's pixels that read as lit amber: bright (red channel 150 or more), saturated (0.55 or
 * more) and hued 15-50 degrees, between red and yellow. Tail red (under 15 degrees) and white light are not amber.
 */
export function amberShare({ width, height, data }) {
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
 * Throws when hero `id`'s lamps draw no amber and the crop `roi` (one of `LAMP_GATE_CROPS`) shows more than
 * `MAX_AMBER_SHARE` of it; returns the share it read, or null when the gate does not apply.
 */
export function amberGate(id, roi, image) {
  const lamps = heroLamps(id)
  if (!lamps || lamps.brow || lamps.aux !== 'white' || !LAMP_GATE_CROPS.includes(roi)) return null
  const share = amberShare(image)
  if (share > MAX_AMBER_SHARE) {
    throw new Error(`Hero "${id}" crop ${roi} draws ${(share * 100).toFixed(2)}% amber; its lamps (sf/hero-vehicles.mjs) have no brow and white side lenses`)
  }
  return share
}
