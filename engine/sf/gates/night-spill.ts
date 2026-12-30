// Gate (#584, defect M9): at night each lamp the car's registry `lamps` declares (and the patrol's livery strobes,
// `PATROL_OVERRIDES.equipment`) lights what is round it. Reads the night frames of `sf/gates/night-shots.ts`.
//  - tail: the red a lit tail lamp (`night-tail-on`) leaves on the road behind the car, against the same band with the
//    lamps off (`night-tail-off`), or, with no off frame, against the road beside it in the same frame.
//  - head: the light a lit headlamp (`night-head-on`) adds to the road ahead, against `night-head-off`; with no off
//    frame it is unmeasured (street lamps light the road beside the car too, so one frame cannot say).
//  - strobes (livery cars only): a lit strobe lens must come with a coloured glow round it. Every capture pins its
//    strobes (`strobe` in the run manifest, sf/workbench.ts: the mask the page draws, never the clock's), and the
//    gate reads only the frames the manifest says had that colour pinned lit, in the livery. A pinned-lit frame with
//    no glow is a failure; no such frame (an old capture with no manifest, or no strobe shot) leaves it unmeasured.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { heroLamps } from '../hero-vehicles.ts'
import { writePng } from '../detail.ts'
import { strobeLights } from '../../page/workbench-camera.ts'
import { blobsIn, blueLead, boxOf, lumaAt, meanIn, readShot, redLead } from './lamp-frames.ts'
import { NIGHT_VARIANT } from './night-shots.ts'
import type { Frame, FrameBox, PixelBox, PixelTest, PixelValue } from './lamp-frames.ts'
import type { CarEnd } from './night-lamps.ts'
import type { Picture } from '../shapes.ts'
import type { Gate, GateStatus } from './run.ts'

/** From and to along an axis of the car. Fine cells. */
type CellSpan = readonly number[]
/** What a livery bolts on: a light bar on the roof and strobes on the body. */
interface LiveryEquipment {
  /** Where the car's middle is across. */
  mid: number
  /** `y` is its foot. The segments are colours, from one side to the other. */
  lightbar?: { x: CellSpan; y: number; z: CellSpan; base: number; height: number; segments: readonly string[] }
  /** `mirrorColour` is the colour of its twin on the other side. */
  strobes?: readonly { x: CellSpan; y: CellSpan; z: CellSpan; colour: string; face: string; mirror: boolean; mirrorColour?: string }[]
}

/** Bay Highway Patrol livery strobe/lightbar spec for night-spill checks (formerly in retired `sf/cars/patrol-cuts.mjs`). */
const PATROL_EQUIPMENT: LiveryEquipment = Object.freeze({
  mid: 40,
  lightbar: Object.freeze({ x: [85.5, 92.5], y: 53.1, z: [19.0, 61.0], base: 0.9, height: 2.7, segments: Object.freeze(['red', 'red', 'red', 'amber', 'amber', 'blue', 'blue', 'blue']) }),
  strobes: Object.freeze([
    Object.freeze({ x: [186.6, 187.9], y: [24.9, 26.1], z: [29.0, 32.5], colour: 'red', face: '+x', mirror: true, mirrorColour: 'blue' }),
    Object.freeze({ x: [115.0, 118.5], y: [7.9, 8.9], z: [74.4, 75.4], colour: 'red', face: '+z', mirror: true, mirrorColour: 'red' }),
    Object.freeze({ x: [84.0, 87.5], y: [7.9, 8.9], z: [74.4, 75.4], colour: 'blue', face: '+z', mirror: true, mirrorColour: 'blue' }),
  ]),
})

/** The least red lead (0..255) a lit tail lamp adds to the road band behind it. Source: the on-axis captures of 2026-12-05 read 9.3 (pious) to 19.7 (adler) over the lamps-off frame, and 0.0 with `lampGlowGain` 0. */
export const MIN_TAIL_SPILL = 4
/** The least luma (0..255) a lit headlamp adds to the road band ahead of it. Source: the same captures read 34 (rove) to 64 (patrol), and 0.0 with `lampGlowGain` 0. */
export const MIN_HEAD_SPILL = 15
/** The least pixels of a strobe's colour (lead 60 or more) round a lit lens: the patrol's unlit flat lens is about 200, a lit one 1,200-2,700. */
export const MIN_STROBE_GLOW = 600
/** The least saturated lens pixels (channel 235 or more) that make a strobe lens count as lit: the patrol's flat unlit lenses show under 60. */
export const MIN_LENS_CORE = 100
/** Where the car's lamps are in a night frame, as fractions of the frame (the off-axis `city-night-*` views and the on-axis ones alike). */
export const CAR_LAMP_BOX: FrameBox = Object.freeze([0.3, 0.25, 0.7, 0.58] as const)
/** The road band behind or ahead of the lamps, in multiples of the lamp span below the lamps' lowest edge: `[from, to]`. */
export const ROAD_BAND = Object.freeze([0.4, 1.0] as const)
/** The control band beside it, in multiples of the span from the lamps' outer edge: `[from, to]`. */
export const CONTROL_BAND = Object.freeze([0.1, 0.9] as const)

/** The frames a kind of lamp reads, in the order tried: its lit frame, and the lamps-off frame it pairs with. */
const SHOTS = Object.freeze({
  tail: { on: ['night-tail-on', 'city-night-braking'], off: ['night-tail-off'] },
  head: { on: ['night-head-on'], off: ['night-head-off'] },
  strobe: { on: ['night-strobe-red', 'night-strobe-blue', 'patrol-night-front', 'patrol-night-front-blue'] },
})

/** The colours a strobe is pinned in. The amber ones are not read. */
export type StrobeColour = 'red' | 'blue'

/** The strobe colours a car's livery declares, by hero id (`equipment` in its cuts): none for a car with no livery. */
export function strobeColours(id: string): StrobeColour[] {
  const equipment = id === 'patrol' ? PATROL_EQUIPMENT : null
  if (!equipment) return []
  const colours = new Set([...(equipment.lightbar?.segments ?? []), ...(equipment.strobes ?? []).flatMap((s) => [s.colour, s.mirrorColour ?? s.colour])])
  return [...colours].filter((c) => c === 'red' || c === 'blue')
}

/** A frame and the shot it is of. */
interface NamedFrame { name: string; img: Frame }

const firstShot = (dir: string, names: readonly string[]): NamedFrame | null => {
  for (const name of names) { const img = readShot(dir, name); if (img) return { name, img } }
  return null
}

const headLit: PixelTest = (d, i) => Math.min(d[i], d[i + 1], d[i + 2]) >= 215
const tailLit: PixelTest = (d, i) => d[i] >= 150 && redLead(d, i) >= 70

/** Minimum horizontal span (px) for a single continuous full-width light bar blob to establish lamp extent. */
const SINGLE_BAR_MIN_SPAN = 80

/** Where the lit lamps end on the left, on the right and below, and how far apart the first two are. Pixels. */
export interface LampExtent { xL: number; xR: number; yB: number; span: number }

/** The lamps' extent in a frame: `{ xL, xR, yB, span }` over its lit blobs of `lit`, or null with a single narrow blob or span under 8 px. */
export function lampExtent(img: Picture, lit: PixelTest): LampExtent | null {
  const blobs = blobsIn(img, boxOf(img, CAR_LAMP_BOX), lit, 12)
  if (!blobs.length) return null
  const xL = Math.min(...blobs.map((b) => b.x0)), xR = Math.max(...blobs.map((b) => b.x1)), yB = Math.max(...blobs.map((b) => b.y1))
  const span = xR - xL
  if (blobs.length < 2 && span < SINGLE_BAR_MIN_SPAN) return null
  return span < 8 ? null : { xL, xR, yB, span }
}

/** The road that a lamp lights, and the road on either side of it. */
export interface RoadBands { road: PixelBox; beside: PixelBox[] }

/** The road band under the lamps and the two control bands beside it, as pixel boxes. */
export function roadBands(img: Pick<Picture, 'width' | 'height'>, { xL, xR, yB, span }: LampExtent): RoadBands {
  const y0 = Math.round(yB + ROAD_BAND[0] * span), y1 = Math.round(yB + ROAD_BAND[1] * span)
  const clampX = (x: number) => Math.max(0, Math.min(img.width, Math.round(x)))
  const clampY = (y: number) => Math.max(0, Math.min(img.height, y))
  return {
    road: [clampX(xL), clampY(y0), clampX(xR), clampY(y1)],
    beside: [
      [clampX(xL - CONTROL_BAND[1] * span), clampY(y0), clampX(xL - CONTROL_BAND[0] * span), clampY(y1)],
      [clampX(xR + CONTROL_BAND[0] * span), clampY(y0), clampX(xR + CONTROL_BAND[1] * span), clampY(y1)],
    ],
  }
}

const area = ([x0, y0, x1, y1]: PixelBox) => Math.max(0, x1 - x0) * Math.max(0, y1 - y0)

/** The rise of `value` in the road band: lit frame against the lamps-off frame, or against the bands beside it. */
export function roadRise(on: Picture, off: Picture | null, bands: RoadBands, value: PixelValue): { rise: number; against: string } {
  const road = meanIn(on, bands.road, value)
  if (off) return { rise: road - meanIn(off, bands.road, value), against: 'lamps-off frame' }
  const sides = bands.beside.filter((b) => area(b) > 0)
  if (!sides.length) return { rise: NaN, against: 'no control band' }
  return { rise: road - sides.reduce((s, b) => s + meanIn(on, b, value), 0) / sides.length, against: 'road beside the car' }
}

/** What was read of a lamp or of a strobe's colour. */
type LampRead =
  | { kind: string; status: Extract<GateStatus, 'unmeasured'>; note: string }
  | MeasuredLamp
interface MeasuredLamp {
  kind: string
  status: Extract<GateStatus, 'pass' | 'fail'>
  measure: number
  limit: number
  note: string
  /** The lit frame, for a lamp. */
  on?: NamedFrame
  /** Left out when no lamp was lit. */
  bands?: RoadBands
}

function measureLamp(kind: CarEnd, captureDir: string): LampRead {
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
export function strobeGlow(img: Picture, colour: StrobeColour): { glow: number; core: number } {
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

/** What is read here of a shot in the manifest that workbench.ts writes. `mask` is the strobes that were drawn (`strobeMask`). */
interface ManifestShot { name: string; variant?: string | null; strobe?: { mask: number } }

/** The run manifest's shots by name (`{ strobe: { phase, mask }, variant }` each), or an empty map where it is missing or unreadable. */
function manifestShots(captureDir: string): Map<string, ManifestShot> {
  const file = join(captureDir, 'manifest.json')
  if (!existsSync(file)) return new Map()
  try { return new Map(((JSON.parse(readFileSync(file, 'utf8')) as { shots?: ManifestShot[] }).shots ?? []).map((s) => [s.name, s])) } catch { return new Map() }
}

function measureStrobes(id: string, captureDir: string): LampRead[] {
  const colours = strobeColours(id)
  if (!colours.length) return []
  const shots = manifestShots(captureDir)
  return colours.map((colour) => {
    const kind = `strobe-${colour}`
    // The frames this colour was pinned lit in, in the car's livery: nothing else says anything about a strobe.
    const frames = SHOTS.strobe.on
      .filter((name) => { const m = shots.get(name); return m && Number.isInteger(m.strobe?.mask) && strobeLights(m.strobe!.mask, colour) && m.variant === NIGHT_VARIANT[id] })
      .map((name) => ({ name, img: readShot(captureDir, name) })).filter((f) => f.img)
    if (!frames.length) return { kind, status: 'unmeasured', note: `strobe ${colour}: no frame with it pinned lit${shots.size ? '' : ' (no run manifest: the phase was not pinned)'}` }
    const reads = frames.map((f) => ({ name: f.name, ...strobeGlow(f.img!, colour) }))
    const lit = reads.filter((r) => r.glow >= MIN_STROBE_GLOW)
    const hardEdged = reads.filter((r) => r.core >= MIN_LENS_CORE && r.glow < MIN_STROBE_GLOW)
    if (hardEdged.length) return { kind, status: 'fail', measure: hardEdged[0].glow, limit: MIN_STROBE_GLOW, note: `strobe ${colour}: lit lens with no glow round it in ${hardEdged[0].name}` }
    if (lit.length) return { kind, status: 'pass', measure: Math.max(...lit.map((r) => r.glow)), limit: MIN_STROBE_GLOW, note: `strobe ${colour}: glow ${Math.max(...lit.map((r) => r.glow))} px in ${lit[0].name}` }
    const best = Math.max(...reads.map((r) => r.glow))
    return { kind, status: 'fail', measure: best, limit: MIN_STROBE_GLOW, note: `strobe ${colour}: pinned lit but only ${best} px of glow in ${reads.map((r) => r.name).join(', ')}` }
  })
}

/** Only for a lamp that has its frame. */
function overlay(part: MeasuredLamp, captureDir: string) {
  const img = part.on!.img, out = new Uint8Array(img.data)
  const paint = (box: PixelBox, rgb: number[]) => {
    for (let y = box[1]; y < box[3]; y++) for (let x = box[0]; x < box[2]; x++) { const i = (y * img.width + x) * 4; out[i] = (out[i] + rgb[0]) >> 1; out[i + 1] = (out[i + 1] + rgb[1]) >> 1; out[i + 2] = (out[i + 2] + rgb[2]) >> 1 }
  }
  if (part.bands) { paint(part.bands.road, [255, 0, 255]); for (const b of part.bands.beside) paint(b, [0, 255, 255]) }
  const file = join(captureDir, 'gates', `night-spill-${part.kind}.png`)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, writePng(img.width, img.height, out))
  return file
}

export const gate: Gate<'capture', number> = {
  id: 'night-spill',
  defects: ['M9'],
  reads: 'capture',
  // Blocking: the old patrol fails for real, and so does a strobe pinned lit that glows nowhere.
  blocking: true,
  async run({ id, captureDir }) {
    const parts: LampRead[] = []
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
