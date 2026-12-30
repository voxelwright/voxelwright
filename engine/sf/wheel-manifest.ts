// Wheels from a manifest (#961): a generated car body with empty wheel wells and no tyres, and a manifest that says
// where its wheels go. The bake (sf/bake-mesh.mjs `bakeGlbToCar({ wheelManifest })`, `--wheels <manifest.json>`) reads
// it here: the one owner of the fields it reads and of their frame.
//
// Frame: millimetres in the car's own frame, the car scaled so its length is `car_length_mm`; x along the length from
// the middle of the body's bounding box, front +x; y up from the body's lowest point (the sills or the bumpers, never a
// tyre: the body has none). Fields read, for each of `front_left`, `front_right`, `rear_left`, `rear_right` under
// `wheels.wheels`:
//   arch_centre_mm [x, y]          the arch's centre (x is the axle's place along the car)
//   default_centre_y_mm            the hub's height (y)
//   radius_mm.default              the tyre's outer radius
//   width_mm.default               the tyre's section width
//   default_outer_face_outboard_mm the tyre's outer face, out from the car's middle plane
//   arch_radius_mm                 the arch opening's radius (only checked: the tyre must fit under it)
// The bake is symmetric, so each axle takes the mean of its left and right wheel.

import type { CarManifest, ManifestWheel } from './shapes.ts'

/** An axle, in mm of the car's frame above. */
export interface ManifestAxle { xMm: number; hubYMm: number; radiusMm: number; widthMm: number; outerFaceMm: number; archRadiusMm: number }
export interface WheelManifest { lengthMm: number; front: ManifestAxle; rear: ManifestAxle }
/** The bake's box, in fine cells. */
export interface BakeBox { long: number; pad: number; lift: number; depth: number }
/** A wheel's place in the bake, in fine cells. `ground` is the row that the car stands on. */
export interface WheelWell { x: number; y: number; r: number; ground: number }
/** Here `ground` is the wheel's own lowest point. */
export interface BakeWheel extends WheelWell { z: number; width: number }

const WHEELS = ['front_left', 'front_right', 'rear_left', 'rear_right']
const FIELDS: [name: string, get: (w: ManifestWheel) => unknown, ok: (v: unknown) => boolean][] = [
  ['arch_centre_mm', (w) => w.arch_centre_mm, (v) => Array.isArray(v) && v.length >= 2 && v.slice(0, 2).every(Number.isFinite)],
  ['default_centre_y_mm', (w) => w.default_centre_y_mm, Number.isFinite],
  ['radius_mm.default', (w) => w.radius_mm?.default, (v) => Number.isFinite(v) && (v as number) > 0],
  ['width_mm.default', (w) => w.width_mm?.default, (v) => Number.isFinite(v) && (v as number) > 0],
  ['default_outer_face_outboard_mm', (w) => w.default_outer_face_outboard_mm, (v) => Number.isFinite(v) && (v as number) > 0],
  ['arch_radius_mm', (w) => w.arch_radius_mm, (v) => Number.isFinite(v) && (v as number) > 0],
]

/**
 * The axles a manifest gives, in mm (car frame above): `{ lengthMm, front, rear }`, each axle
 * `{ xMm, hubYMm, radiusMm, widthMm, outerFaceMm, archRadiusMm }`. Throws naming every missing or bad field: the
 * manifest is a file, so its type is what it should be, and each field read here is checked first.
 */
export function readWheelManifest(manifest: CarManifest, source = 'wheel manifest'): WheelManifest {
  const missing: string[] = []
  if (!Number.isFinite(manifest?.car_length_mm) || manifest.car_length_mm <= 0) missing.push('car_length_mm')
  const wheels = manifest?.wheels?.wheels
  const read: Record<string, ManifestWheel> = {}
  for (const name of WHEELS) {
    const w = wheels?.[name]
    if (!w || typeof w !== 'object') { missing.push(`wheels.wheels.${name}`); continue }
    for (const [field, get, ok] of FIELDS) if (!ok(get(w))) missing.push(`wheels.wheels.${name}.${field}`)
    read[name] = w
  }
  if (missing.length) throw new Error(`${source} is missing or has bad fields: ${missing.join(', ')}`)
  const axle = (a: ManifestWheel, b: ManifestWheel): ManifestAxle => {
    const mean = (get: (w: ManifestWheel) => number) => (get(a) + get(b)) / 2
    const out = {
      xMm: mean((w) => w.arch_centre_mm[0]),
      hubYMm: mean((w) => w.default_centre_y_mm),
      radiusMm: mean((w) => w.radius_mm.default),
      widthMm: mean((w) => w.width_mm.default),
      outerFaceMm: mean((w) => w.default_outer_face_outboard_mm),
      archRadiusMm: mean((w) => w.arch_radius_mm),
    }
    if (out.radiusMm >= out.archRadiusMm) throw new Error(`${source}: a ${out.radiusMm.toFixed(1)} mm tyre does not fit its ${out.archRadiusMm.toFixed(1)} mm arch`)
    return out
  }
  const front = axle(read.front_left, read.front_right), rear = axle(read.rear_left, read.rear_right)
  if (!(front.xMm > rear.xMm)) throw new Error(`${source}: the front axle (x ${front.xMm} mm) is not ahead of the rear (x ${rear.xMm} mm)`)
  return { lengthMm: manifest.car_length_mm, front, rear }
}

/** How far under the body's lowest point the lowest tyre floor sits, in mm (0 when every tyre is above it). */
export const manifestFloorMm = (m: Pick<WheelManifest, 'front' | 'rear'>) => Math.max(0, ...[m.front, m.rear].map((a) => a.radiusMm - a.hubYMm))

/**
 * The manifest's wheels in the bake's fine cells, for a body posed `long` cells long after `pad` cells of air at its
 * rear, `lift` cells over the box's floor (the bake lifts the body by `manifestFloorMm` so the tyres stand on row 0),
 * in a box `depth` cells across. `wells` is the bake's `[rear, front]` axle form ({ x, y, r, ground }); `wheels` its
 * four wheels ({ x, y, z, r, ground, width }), rear left, rear right, front left, front right (z ascending per axle).
 */
export function manifestWheelCells(m: WheelManifest, { long, pad, lift, depth }: BakeBox): { wells: WheelWell[]; wheels: BakeWheel[]; mmPerCell: number } {
  const mm = m.lengthMm / long
  const ground = Math.min(...[m.front, m.rear].map((a) => lift + (a.hubYMm - a.radiusMm) / mm))
  const axle = (a: ManifestAxle) => ({ x: pad + (a.xMm + m.lengthMm / 2) / mm, y: lift + a.hubYMm / mm, r: a.radiusMm / mm, ground })
  const wells = [axle(m.rear), axle(m.front)]
  const wheels: BakeWheel[] = []
  for (const [a, well] of [[m.rear, wells[0]], [m.front, wells[1]]] as const) {
    const width = a.widthMm / mm, out = a.outerFaceMm / mm
    for (const side of [-1, 1]) wheels.push({ x: well.x, y: well.y, z: depth / 2 + side * (out - width / 2), r: well.r, ground: well.y - well.r, width })
  }
  return { wells, wheels, mmPerCell: mm }
}
