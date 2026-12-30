// m9 the side marker and m10 the sill, part presence (#584): each part the car's registry entry lists (`parts`, see
// `HERO_PART_LAYERS` in sf/hero-vehicles.ts) must exist in the bake: at least `minArea` square cells of its layer seen
// from the side, inside its zone, on each side (or the one it names). The reference's own size sets `minArea` (half of
// it), so a reflector baked as a dot or a rocker's black skirt that never came through reads as missing.
//   trim   seen through the paint/trim surface mask: a rocker's strip is mostly paint triangles the mask draws black
//          (`paintSideView`'s R over 128), so its triangles' layer alone would miss it;
//   other  the triangles of that layer whose centroid is in the zone, their area projected on the side (a plate that
//          lies under the car does not count).
// A car whose entry has no `parts` is `unmeasured`, never a pass, and so is one whose mask is missing for a trim part.
import { heroVehicle } from '../hero-vehicles.ts'
import { readBake } from './hms-read.ts'
import { LAYER_NAME, boundsOf, gateOutPath, plotSamples, sampleSurface, shellTriangles } from './shell.ts'
import { paintSideView, readSurfaceMask } from './paint-view.ts'
import type { CarSide, SideView, SurfaceMask } from './paint-view.ts'
import type { HeroPart, HeroVehicle, HmsMesh } from '../shapes.ts'
import type { Gate } from './run.ts'

/** Raster pixels per cell for the trim view. */
const PX = 8
/** The outer wall of the car: from this share of the half width out, unless a part's zone says otherwise. */
const DEFAULT_Z = Object.freeze([0.6, 1] as const)

/** From and to, as shares of the car's length, height or half width. */
type Span = readonly [from: number, to: number]
/** One listed part on one side. Areas are square cells, and `area` is null where no mask says. */
export interface PartArea {
  name: string
  side: CarSide
  area: number | null
  minArea: number
  zone: { x: Span; y: Span; z: Span }
  /** The zone in cells. Across is from the car's middle. */
  box: { x0: number; x1: number; y0: number; y1: number; z0: number; z1: number }
}

/**
 * The area of each listed part on each side, in square cells: `[{ name, side, area, minArea, zone }]`. `mesh` is a
 * decoded bake, `mask` its surface mask or null, `parts` a registry list.
 */
export function measureParts(mesh: HmsMesh, mask: SurfaceMask | null, parts: readonly HeroPart[]): PartArea[] {
  const { min, max } = boundsOf(mesh, shellTriangles(mesh)), mid = (min[2] + max[2]) / 2, half = (max[2] - min[2]) / 2
  const L = max[0] - min[0], H = max[1] - min[1]
  const lo = (range: Span, base: number, span: number) => base + range[0] * span, hi = (range: Span, base: number, span: number) => base + range[1] * span
  const out: PartArea[] = [], views: Partial<Record<CarSide, SideView>> = {}
  // Only a trim part asks for a view, once it has seen that there is a mask.
  const sideView = (side: CarSide) => views[side] ?? (views[side] = paintSideView(mesh, mask!, { side, scale: PX }))
  const bolted = shellTriangles(mesh, { bolts: true })
  for (const part of parts) {
    const zone: PartArea['zone'] = { x: part.zone?.x ?? [0, 1], y: part.zone?.y ?? [0, 1], z: part.zone?.z ?? DEFAULT_Z }
    const box = { x0: lo(zone.x, min[0], L), x1: hi(zone.x, min[0], L), y0: lo(zone.y, min[1], H), y1: hi(zone.y, min[1], H), z0: lo(zone.z, 0, half), z1: hi(zone.z, 0, half) }
    const layer = LAYER_NAME.indexOf(part.layer)
    for (const side of part.side ? [part.side] : ['right', 'left'] as const) {
      let area = 0
      if (part.layer === 'trim') {
        if (!mask) { out.push({ name: part.name, side, area: null, minArea: part.minArea, zone, box }); continue }
        const v = sideView(side)
        for (let y = Math.max(0, Math.floor((box.y0 - v.min[1]) * PX)); y < Math.min(v.H, Math.ceil((box.y1 - v.min[1]) * PX)); y++) {
          for (let x = Math.max(0, Math.floor((box.x0 - v.min[0]) * PX)); x < Math.min(v.W, Math.ceil((box.x1 - v.min[0]) * PX)); x++) {
            const p = y * v.W + x
            if (v.owner[p] >= 0 && v.A[p] > 128 && v.R[p] > 128) area++
          }
        }
        area /= PX * PX
      } else {
        const sgn = side === 'right' ? 1 : -1, P = mesh.positions
        for (let t = 0; t < mesh.triangles; t++) {
          if (!bolted[t] || mesh.triLayer[t] !== layer) continue
          const i = mesh.indices[t * 3] * 3, j = mesh.indices[t * 3 + 1] * 3, k = mesh.indices[t * 3 + 2] * 3
          const cx = (P[i] + P[j] + P[k]) / 3, cy = (P[i + 1] + P[j + 1] + P[k + 1]) / 3, cz = ((P[i + 2] + P[j + 2] + P[k + 2]) / 3 - mid) * sgn
          if (cx < box.x0 || cx > box.x1 || cy < box.y0 || cy > box.y1 || cz < box.z0 || cz > box.z1) continue
          // The triangle's area projected on the side plane: half the z component of the edges' cross product.
          area += Math.abs((P[j] - P[i]) * (P[k + 1] - P[i + 1]) - (P[j + 1] - P[i + 1]) * (P[k] - P[i])) / 2
        }
      }
      out.push({ name: part.name, side, area: +area.toFixed(2), minArea: part.minArea, zone, box })
    }
  }
  return out
}

export const gate: Gate<'bake', Record<string, number | null>> = {
  id: 'parts',
  defects: ['m9', 'm10'],
  reads: 'bake',
  // Blocking: the Richter sill (mask view seen) and the patrol side marker (per reference) are real; cars without a `parts` field stay unmeasured.
  blocking: true,
  async run({ id, bakeDir }) {
    const hero: HeroVehicle | null = heroVehicle(id)
    const bake = readBake(bakeDir, id)
    if (!bake) return { status: 'unmeasured', measure: null, limit: null, where: null, note: `no baked hero mesh for ${id} in ${bakeDir}` }
    if (!hero?.parts) return { status: 'unmeasured', measure: null, limit: null, where: null, note: `${id}'s registry entry lists no parts` }
    const mask = readSurfaceMask(bakeDir, bake.record)
    const found = measureParts(bake.mesh, mask, hero.parts)
    const limit = Object.fromEntries(hero.parts.map((p) => [p.name, p.minArea]))
    const measure = Object.fromEntries(found.map((f) => [`${f.name} ${f.side}`, f.area]))
    const unread = found.filter((f) => f.area === null)
    if (unread.length) return { status: 'unmeasured', measure, limit, where: null, note: `${id} has no surface mask (heroSurfaceMask) for ${[...new Set(unread.map((f) => f.name))].join(', ')}` }
    // None of them is null here.
    const missing = found.filter((f) => f.area! < f.minArea)
    if (!missing.length) return { status: 'pass', measure, limit, where: null, note: '' }
    // The side view of the shell's samples with the zones of the missing parts boxed.
    const keep = shellTriangles(bake.mesh), s = sampleSurface(bake.mesh, keep, 0.8), { min, max } = boundsOf(bake.mesh, keep)
    const marks = missing.map((f) => ({ a: (f.box.x0 + f.box.x1) / 2, b: (f.box.y0 + f.box.y1) / 2, r: Math.min((f.box.x1 - f.box.x0) / 2, (f.box.y1 - f.box.y0) / 2) }))
    const where = await plotSamples(await gateOutPath(`parts-${id}-side.png`), s, { view: 'z', marks, mid: (min[2] + max[2]) / 2 })
    return { status: 'fail', measure, limit, where, note: missing.map((f) => `${f.name} on the ${f.side} side is ${f.area} square cells (at least ${f.minArea})`).join('; ') }
  },
}
