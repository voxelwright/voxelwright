// Gate (#584, defect M9): at night each lamp the car's registry `lamps` declares (and the patrol's livery strobes,
// `PATROL_OVERRIDES.equipment`) lights what is round it. Reads the night frames of `sf/gates/night-shots.mjs`.
//  - tail: the red a lit tail lamp (`night-tail-on`) leaves on the road behind the car, against the same band with the
//    lamps off (`night-tail-off`), or, with no off frame, against the road beside it in the same frame.
//  - head: the light a lit headlamp (`night-head-on`) adds to the road ahead, against `night-head-off`; with no off
//    frame it is unmeasured (street lamps light the road beside the car too, so one frame cannot say).
//  - strobes (livery cars only): a lit strobe lens must come with a coloured glow round it. The workbench clock is not
//    pinned (`patrolPulseMask(seconds)`: each colour is lit about 24% of the time), so a frame that caught a colour
//    dark says nothing about it: that colour is unmeasured in the frame, and in the capture when no frame caught it lit.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PATROL_OVERRIDES } from '../cars/patrol-cuts.mjs'
import { heroLamps } from '../hero-vehicles.mjs'
import { writePng } from '../detail.mjs'
import { blobsIn, blueLead, boxOf, lumaAt, meanIn, readShot, redLead } from './lamp-frames.mjs'

/** The least red lead (0..255) a lit tail lamp adds to the road band behind it. Source: the on-axis captures of 2026-12-05 read 9.3 (pious) to 19.7 (adler) over the lamps-off frame, and 0.0 with `lampGlowGain` 0. */
export const MIN_TAIL_SPILL = 4
/** The least luma (0..255) a lit headlamp adds to the road band ahead of it. Source: the same captures read 34 (rove) to 64 (patrol), and 0.0 with `lampGlowGain` 0. */
export const MIN_HEAD_SPILL = 15
/** The least pixels of a strobe's colour (lead 60 or more) round a lit lens: the patrol's unlit flat lens is about 200, a lit one 1,200-2,700. */
export const MIN_STROBE_GLOW = 600
/** The least saturated lens pixels (channel 235 or more) that make a strobe lens count as lit: the patrol's flat unlit lenses show under 60. */
export const MIN_LENS_CORE = 100
/** Where the car's lamps are in a night frame, as fractions of the frame (the off-axis `city-night-*` views and the on-axis ones alike). */
export const CAR_LAMP_BOX = Object.freeze([0.3, 0.25, 0.7, 0.58])
/** The road band behind or ahead of the lamps, in multiples of the lamp span below the lamps' lowest edge: `[from, to]`. */
export const ROAD_BAND = Object.freeze([0.4, 1.0])
/** The control band beside it, in multiples of the span from the lamps' outer edge: `[from, to]`. */
export const CONTROL_BAND = Object.freeze([0.1, 0.9])

/** The frames a kind of lamp reads, in the order tried: its lit frame, and the lamps-off frame it pairs with. */
const SHOTS = Object.freeze({
  tail: { on: ['night-tail-on', 'city-night-braking'], off: ['night-tail-off'] },
  head: { on: ['night-head-on'], off: ['night-head-off'] },
  strobe: { on: ['night-head-on', 'night-tail-on', 'patrol-night-front', 'city-night-front', 'city-night-braking'] },
})

/** The strobe colours a car's livery declares, by hero id (`equipment` in its cuts): none for a car with no livery. */
export function strobeColours(id) {
  const equipment = id === 'patrol' ? PATROL_OVERRIDES.equipment : null
  if (!equipment) return []
  const colours = new Set([...(equipment.lightbar?.segments ?? []), ...(equipment.strobes ?? []).flatMap((s) => [s.colour, s.mirrorColour ?? s.colour])])
  return [...colours].filter((c) => c === 'red' || c === 'blue')
}

const firstShot = (dir, names) => {
  for (const name of names) { const img = readShot(dir, name); if (img) return { name, img } }
  return null
}

const headLit = (d, i) => Math.min(d[i], d[i + 1], d[i + 2]) >= 215
const tailLit = (d, i) => d[i] >= 150 && redLead(d, i) >= 70

/** The lamps' extent in a frame: `{ xL, xR, yB, span }` over its lit blobs of `lit`, or null with fewer than two or a span under 8 px. */
export function lampExtent(img, lit) {
  const blobs = blobsIn(img, boxOf(img, CAR_LAMP_BOX), lit, 12)
  if (blobs.length < 2) return null
  const xL = Math.min(...blobs.map((b) => b.x0)), xR = Math.max(...blobs.map((b) => b.x1)), yB = Math.max(...blobs.map((b) => b.y1))
  return xR - xL < 8 ? null : { xL, xR, yB, span: xR - xL }
}

/** The road band under the lamps and the two control bands beside it, as pixel boxes. */
export function roadBands(img, { xL, xR, yB, span }) {
  const y0 = Math.round(yB + ROAD_BAND[0] * span), y1 = Math.round(yB + ROAD_BAND[1] * span)
  const clampX = (x) => Math.max(0, Math.min(img.width, Math.round(x)))
  const clampY = (y) => Math.max(0, Math.min(img.height, y))
  return {
    road: [clampX(xL), clampY(y0), clampX(xR), clampY(y1)],
    beside: [
      [clampX(xL - CONTROL_BAND[1] * span), clampY(y0), clampX(xL - CONTROL_BAND[0] * span), clampY(y1)],
      [clampX(xR + CONTROL_BAND[0] * span), clampY(y0), clampX(xR + CONTROL_BAND[1] * span), clampY(y1)],
    ],
  }
}

const area = ([x0, y0, x1, y1]) => Math.max(0, x1 - x0) * Math.max(0, y1 - y0)

/** The rise of `value` in the road band: lit frame against the lamps-off frame, or against the bands beside it. */
export function roadRise(on, off, bands, value) {
  const road = meanIn(on, bands.road, value)
  if (off) return { rise: road - meanIn(off, bands.road, value), against: 'lamps-off frame' }
  const sides = bands.beside.filter((b) => area(b) > 0)
  if (!sides.length) return { rise: NaN, against: 'no control band' }
  return { rise: road - sides.reduce((s, b) => s + meanIn(on, b, value), 0) / sides.length, against: 'road beside the car' }
}

function measureLamp(kind, captureDir) {
  const on = firstShot(captureDir, SHOTS[kind].on)
  if (!on) return { kind, status: 'unmeasured', note: `${kind}: no ${SHOTS[kind].on[0]} frame` }
  const off = firstShot(captureDir, SHOTS[kind].off)
  if (kind === 'head' && !off) return { kind, status: 'unmeasured', note: 'head: no night-head-off frame to compare the road against' }
  const lit = kind === 'head' ? headLit : tailLit
  const extent = lampExtent(on.img, lit)
  if (!extent) return { kind, status: 'fail', measure: 0, limit: kind === 'head' ? MIN_HEAD_SPILL : MIN_TAIL_SPILL, on, note: `${kind}: fewer than two lit lamps in ${on.name}` }
  const bands = roadBands(on.img, extent)
  const value = kind === 'head' ? lumaAt : redLead
  const { rise, against } = roadRise(on.img, off?.img ?? null, bands, value)
  const limit = kind === 'head' ? MIN_HEAD_SPILL : MIN_TAIL_SPILL
  if (!Number.isFinite(rise)) return { kind, status: 'unmeasured', note: `${kind}: the road band leaves the frame` }
  return { kind, status: rise >= limit ? 'pass' : 'fail', measure: rise, limit, on, bands, note: `${kind}: ${rise.toFixed(1)} over the ${against} in ${on.name} (limit ${limit})` }
}

/** The glow round lit strobe lenses of one colour in a frame: pixels of that colour with a lead of 60 or more, and how many are saturated lens. */
export function strobeGlow(img, colour) {
  const lead = colour === 'blue' ? blueLead : redLead
  const box = boxOf(img, CAR_LAMP_BOX)
  const [x0, y0, x1, y1] = [box[0], Math.round(0.2 * img.height), box[2], box[3]]
  let glow = 0, core = 0
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * img.width + x) * 4
      if (lead(img.data, i) < 60) continue
      glow++
      if (img.data[i + (colour === 'blue' ? 2 : 0)] >= 235) core++
    }
  }
  return { glow, core }
}

function measureStrobes(id, captureDir) {
  const colours = strobeColours(id)
  if (!colours.length) return []
  const frames = SHOTS.strobe.on.map((name) => ({ name, img: readShot(captureDir, name) })).filter((f) => f.img)
  return colours.map((colour) => {
    const reads = frames.map((f) => ({ name: f.name, ...strobeGlow(f.img, colour) }))
    const lit = reads.filter((r) => r.glow >= MIN_STROBE_GLOW)
    const hardEdged = reads.filter((r) => r.core >= MIN_LENS_CORE && r.glow < MIN_STROBE_GLOW)
    if (hardEdged.length) return { kind: `strobe-${colour}`, status: 'fail', measure: hardEdged[0].glow, limit: MIN_STROBE_GLOW, note: `strobe ${colour}: lit lens with no glow round it in ${hardEdged[0].name}` }
    if (lit.length) return { kind: `strobe-${colour}`, status: 'pass', measure: Math.max(...lit.map((r) => r.glow)), limit: MIN_STROBE_GLOW, note: `strobe ${colour}: glow ${Math.max(...lit.map((r) => r.glow))} px in ${lit[0].name}` }
    return { kind: `strobe-${colour}`, status: 'unmeasured', note: `strobe ${colour}: ${frames.length ? `dark in all ${frames.length} frames (the phase is not pinned)` : 'no night frame'}` }
  })
}

function overlay(part, captureDir) {
  const img = part.on.img, out = new Uint8Array(img.data)
  const paint = (box, rgb) => {
    for (let y = box[1]; y < box[3]; y++) for (let x = box[0]; x < box[2]; x++) { const i = (y * img.width + x) * 4; out[i] = (out[i] + rgb[0]) >> 1; out[i + 1] = (out[i + 1] + rgb[1]) >> 1; out[i + 2] = (out[i + 2] + rgb[2]) >> 1 }
  }
  if (part.bands) { paint(part.bands.road, [255, 0, 255]); for (const b of part.bands.beside) paint(b, [0, 255, 255]) }
  const file = join(captureDir, 'gates', `night-spill-${part.kind}.png`)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, writePng(img.width, img.height, out))
  return file
}

export const gate = {
  id: 'night-spill',
  defects: ['M9'],
  reads: 'capture',
  // Blocking: the old patrol fails for real; strobes stay unmeasured until the workbench clock is pinned.
  blocking: true,
  async run({ id, captureDir }) {
    const parts = []
    if (heroLamps(id)) parts.push(measureLamp('tail', captureDir), measureLamp('head', captureDir))
    parts.push(...measureStrobes(id, captureDir))
    const measured = parts.filter((p) => p.status !== 'unmeasured')
    const note = parts.map((p) => p.note).join('; ')
    if (!measured.length) return { status: 'unmeasured', measure: null, limit: null, where: null, note }
    const failed = measured.filter((p) => p.status === 'fail')
    const worst = (failed.length ? failed : measured).reduce((a, b) => (b.measure / b.limit < a.measure / a.limit ? b : a))
    const where = failed.length && failed[0].on ? overlay(failed[0], captureDir) : null
    return { status: failed.length ? 'fail' : 'pass', measure: worst.measure, limit: worst.limit, where, note }
  },
}
