// Wheel stance (#952): where a car's split put its wheels and how its arches sit round the entry's tyre, against the
// real car's published dimensions (`wheels.dims`) and, where a square-on photograph of the real car exists, the gap
// over each tyre in it (`wheels.archPhoto`). wheel-fit.ts says what tyre fits the arch; this says whether the wheels
// and arches are where the real car has them.
//
//   node engine/sf/wheel-stance.ts <id> [--json out.json]   a hero, posed as its bake will be (`pose`)
//
// The split is scaled by length only (`pose.long` fine cells of 25 mm) and then stretched to `fitTall` and `fitWide`
// of that, so a height or width the generator got wrong shows here as well as a wheelbase.
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { axleOf, tyreDims, type WheelSpec } from '../page/wheel-spec.ts'
import { heroVehicle } from './hero-vehicles.ts'
import { checkWheels, loadSplitGlb, measureWheel, poseSource, rasterSource } from './source-gate.ts'
import { bakeStretch, MM_PER_FINE, type AxleName, type SplitPose } from './wheel-fit.ts'
import type { ArchPhoto, HeroVehicle, RealCarDims } from './shapes.ts'

/** The lengths that a split and the real car are compared by, mm. */
export type StanceLength = Exclude<keyof RealCarDims, 'source'> | 'widthOverall'
/** From the hub to the arch less the tyre's radius, along each of `RAYS`, mm. Null where the ray met nothing. */
export type ArchGaps = Record<'top' | 'front' | 'rear', number | null>
export interface StanceWheel { axle: AxleName; side: 'left' | 'right'; tyreRadiusMm: number; gapMm: ArchGaps; gapOverRadius: number | null }
/** What `measureStance` reads off a split, mm. */
export interface Stance extends Record<Exclude<StanceLength, 'widthOverall'>, number> {
  /** By the split's tag. */
  wheels: Record<string, StanceWheel>
  stretch: { tall: number; wide: number }
  /** With the mirrors. */
  widthOverall: number
  hubMm: number
  topGapFront: number | null
  topGapRear: number | null
  /** 0 where the gap itself is null. */
  topGapFrontOverRadius: number
  topGapRearOverRadius: number
}
export interface UncomparedRow { key: string; model: number | null; real: null }
export interface ComparedRow { key: string; model: number | null; real: number; diff: number; share: number; /** Null for a length that is reported, not gated. */ limit: number | null; seen: boolean }
export interface StanceComparison { rows: (UncomparedRow | ComparedRow)[]; faults: string[] }

/**
 * What a person would see. A wheelbase or track off the real car by more than 2% of itself (about 5 cm on a 2.7 m
 * wheelbase) and a gap over the tyre off the photograph's by more than a third of the photograph's.
 */
export const STANCE_LIMITS = Object.freeze({ wheelbase: 0.02, track: 0.02, topGap: 1 / 3 })

/**
 * Cars whose stance is a known, filed fault (#952): the check reports their numbers and does not fail on them, and
 * fails when a listed car starts to pass (so the list is pruned when the fault is fixed).
 */
export const STANCE_EXCEPTIONS = Object.freeze({
  // #952, first reading 2026-12-08 (model against the published figure):
  rove: Object.freeze(['trackRear']), // 1575 against 1619 mm (-44, -2.7%)
  steiner: Object.freeze(['trackFront']), // 1641 against 1583 mm (+58, +3.7%)
  pious: Object.freeze(['wheelbase']), // 2656 against 2750 mm (-94, -3.4%)
})

/** Ray directions from the hub, degrees from the car's front (+x) towards up: the top and 45 deg up at each side. */
const RAYS = Object.freeze({ top: 90, front: 45, rear: 135 })

/**
 * The split posed as its bake will be, measured in mm: body length, width (below the belt; `widthOverall` with the
 * mirrors) and height, wheelbase, tracks (the entry's
 * tyre's centre to centre), overhangs, and per wheel the arch's distance from the hub along `RAYS` less the entry's tyre's outer
 * radius. The hub stays where the split put it (as wheel-fit.ts has it), so the ground is the hub less the tyre's radius.
 */
export async function measureStance(bytes: Uint8Array, { long, fitTall = 0, fitWide = 0, pad = 3 }: SplitPose, spec: WheelSpec): Promise<Stance> {
  const src = await loadSplitGlb(bytes)
  const posed = poseSource(src, { long, pad })
  const { sy, sz } = bakeStretch(posed, { long, fitTall, fitWide })
  // Undefined for a split with other than four wheels, so the next line stops with a TypeError before its message.
  const wheels = checkWheels(posed).wheels!
  if (wheels.length !== 4) throw new Error(`the split has ${wheels.length} wheel components, not 4`)
  const scale = 4
  const views = await rasterSource(posed, { scale })
  const mm = (cells: number) => cells * MM_PER_FINE
  const bodyMin = [Infinity, Infinity, Infinity], bodyMax = [-Infinity, -Infinity, -Infinity]
  const bp = posed.body.positions
  for (let i = 0; i < bp.length; i += 3) for (let k = 0; k < 3; k++) { bodyMin[k] = Math.min(bodyMin[k], bp[i + k]); bodyMax[k] = Math.max(bodyMax[k], bp[i + k]) }
  // The body's widest point below 55% of its height: the real car's published width leaves out the mirrors.
  let beltLo = Infinity, beltHi = -Infinity
  for (let i = 0; i < bp.length; i += 3) if (bp[i + 1] < (bodyMin[1] + bodyMax[1]) * 0.55) { beltLo = Math.min(beltLo, bp[i + 2]); beltHi = Math.max(beltHi, bp[i + 2]) }
  const byX = [...wheels].sort((a, b) => b.centre[0] - a.centre[0])
  const axles = { front: byX.slice(0, 2), rear: byX.slice(2) }
  const ax = (pair: { centre: number[] }[]) => (pair[0].centre[0] + pair[1].centre[0]) / 2
  const hubY = wheels.reduce((s, w) => s + w.centre[1], 0) / 4
  const out = { wheels: {}, stretch: { tall: +sy.toFixed(3), wide: +sz.toFixed(3) } } as Stance // the lengths are assigned at the end
  let groundY = 0
  for (const [axle, pair] of Object.entries(axles) as [AxleName, typeof byX][]) {
    const R = tyreDims(axleOf(spec, axle).tyre).outerRadius
    groundY += (pair.reduce((s, w) => s + w.centre[1], 0) / 2) * sy * MM_PER_FINE / 2 - R / 2
    for (const w of pair) {
      const right = w.centre[2] > posed.size[2] / 2, v = right ? views.right : views.left
      const midDepth = (right ? posed.size[2] - w.centre[2] : w.centre[2]) * scale
      const gaps = {} as ArchGaps // one for each of RAYS
      for (const [name, deg] of Object.entries(RAYS) as [keyof ArchGaps, number][]) {
        const t = (deg * Math.PI) / 180, ux = Math.cos(t), uy = Math.sin(t)
        let hit: number | null = null
        for (let r = w.radius * 0.5 * scale; r <= w.radius * 2.2 * scale; r += 0.5) {
          const x = Math.round(w.centre[0] * scale + ux * r), y = Math.round(w.centre[1] * scale + uy * r)
          if (x < 0 || y < 0 || x >= v.W || y >= v.H) break
          if (v.depth[y * v.W + x] < midDepth) { hit = r / scale; break }
        }
        // Back to mm with the stretch the bake applies: x is not stretched, y by `sy`. This is the opening itself straight
        // over the hub, what a side photograph shows; wheel-fit.ts's arch radius is a circle fitted from -20 to 200 deg,
        // which sits lower than the top of an opening that is not round (rove: 79 mm here, 50 mm there).
        gaps[name] = hit == null ? null : +(mm(Math.hypot(ux * hit, uy * hit * sy)) - R).toFixed(1)
      }
      out.wheels[w.tag] = { axle, side: right ? 'right' : 'left', tyreRadiusMm: +R.toFixed(1), gapMm: gaps, gapOverRadius: gaps.top == null ? null : +(gaps.top / R).toFixed(3) }
    }
  }
  // The bake keeps each wheel's outer face where the split had it and gives up a narrower tyre's width on its inner side
  // (page/wheel-spec.ts `sizeProfile`), so a fitted tyre's centre is its outer face less half the entry's section width.
  const track = (pair: { tag: string }[], axle: AxleName) => {
    const faces = pair.map((w) => measureWheel(posed.wheels.find((p) => p.tag === w.tag)!.positions))
    const [a, b] = faces.sort((x, y) => x.centre[2] - y.centre[2])
    return +(mm((b.zMax - a.zMin) * sz) - tyreDims(axleOf(spec, axle).tyre).width).toFixed(0)
  }
  const topGap = (axle: AxleName) => {
    const g = Object.values(out.wheels).filter((w) => w.axle === axle && w.gapMm.top != null)
    return g.length ? +(g.reduce((s, w) => s + w.gapMm.top!, 0) / g.length).toFixed(1) : null
  }
  Object.assign(out, {
    length: +mm(bodyMax[0] - bodyMin[0]).toFixed(0),
    width: +mm((beltHi - beltLo) * sz).toFixed(0),
    widthOverall: +mm((bodyMax[2] - bodyMin[2]) * sz).toFixed(0),
    height: +(mm(bodyMax[1] * sy) - groundY).toFixed(0),
    wheelbase: +mm(ax(axles.front) - ax(axles.rear)).toFixed(0),
    trackFront: track(axles.front, 'front'),
    trackRear: track(axles.rear, 'rear'),
    overhangFront: +mm(bodyMax[0] - ax(axles.front)).toFixed(0),
    overhangRear: +mm(ax(axles.rear) - bodyMin[0]).toFixed(0),
    clearance: +(mm(bodyMin[1] * sy) - groundY).toFixed(0),
    hubMm: +mm(hubY * sy).toFixed(0),
    topGapFront: topGap('front'),
    topGapRear: topGap('rear'),
    // A null gap divides as 0.
    topGapFrontOverRadius: +(topGap('front')! / tyreDims(axleOf(spec, 'front').tyre).outerRadius).toFixed(3),
    topGapRearOverRadius: +(topGap('rear')! / tyreDims(axleOf(spec, 'rear').tyre).outerRadius).toFixed(3),
  })
  return out
}

/**
 * Model against the real car. Rows for every published dimension: model, real, difference in mm and as a share of
 * the real figure; `faults` for the gated ones (wheelbase, tracks, and the top gap where a photograph gives it).
 */
export function compareStance(model: Stance, dims: Partial<Record<StanceLength, number>> | undefined, photo: ArchPhoto | null | undefined): StanceComparison {
  const rows: StanceComparison['rows'] = []
  const faults: string[] = []
  for (const key of ['length', 'width', 'widthOverall', 'height', 'wheelbase', 'trackFront', 'trackRear', 'overhangFront', 'overhangRear', 'clearance'] as const) {
    const real = dims?.[key] as number // the next line leaves a missing one out: it is not finite
    if (!Number.isFinite(real) || !Number.isFinite(model[key])) { rows.push({ key, model: model[key], real: null }); continue }
    const diff = model[key] - real, share = diff / real
    const limit = key === 'wheelbase' ? STANCE_LIMITS.wheelbase : key.startsWith('track') ? STANCE_LIMITS.track : null
    const seen = limit != null && Math.abs(share) > limit
    rows.push({ key, model: model[key], real, diff, share: +share.toFixed(4), limit, seen })
    if (seen) faults.push(`${key} ${model[key]} mm against the real ${real} mm (${diff > 0 ? '+' : ''}${diff} mm, ${(share * 100).toFixed(1)}%, limit ${limit * 100}%)`)
  }
  for (const axle of ['front', 'rear'] as const) {
    const key = axle === 'front' ? 'topGapFront' : 'topGapRear'
    const ratio = photo?.[`${axle}OverRadius`] as number, m = model[`${key}OverRadius`]
    if (!Number.isFinite(ratio) || !Number.isFinite(m)) { rows.push({ key, model: model[key], real: null }); continue }
    const R = Object.values(model.wheels).find((w) => w.axle === axle)!.tyreRadiusMm
    const real = +(ratio * R).toFixed(1), diff = +(model[key]! - real).toFixed(1), share = diff / real
    const seen = Math.abs(share) > STANCE_LIMITS.topGap
    rows.push({ key, model: model[key], real, diff, share: +share.toFixed(4), limit: STANCE_LIMITS.topGap, seen })
    if (seen) faults.push(`${axle} arch gap over the tyre ${model[key]} mm against the photograph's ${real} mm (${(ratio * 100).toFixed(1)}% of the tyre's radius; ${diff > 0 ? '+' : ''}${diff} mm, limit a third)`)
  }
  return { rows, faults }
}

function print(id: string, model: Stance, cmp: StanceComparison) {
  console.log(`wheel stance: ${id} (stretch tall ${model.stretch.tall}, wide ${model.stretch.wide})`)
  console.log(`  ${'dimension'.padEnd(14)}${'model'.padStart(8)}${'real'.padStart(8)}${'diff'.padStart(8)}${'share'.padStart(8)}  seen`)
  for (const r of cmp.rows) {
    if (r.real == null) { console.log(`  ${r.key.padEnd(14)}${String(r.model ?? '-').padStart(8)}${'-'.padStart(8)}  (no published or photographed figure)`); continue }
    console.log(`  ${r.key.padEnd(14)}${String(r.model).padStart(8)}${String(r.real).padStart(8)}${((r.diff > 0 ? '+' : '') + r.diff).padStart(8)}${((r.share * 100).toFixed(1) + '%').padStart(8)}  ${r.limit == null ? 'reported' : r.seen ? 'YES' : 'no'}`)
  }
  for (const [tag, w] of Object.entries(model.wheels)) console.log(`  ${(w.axle + ' ' + w.side).padEnd(14)}(split's tag ${tag}; axle by x, front +x, as wheel-fit.ts): gap over the ${w.tyreRadiusMm} mm tyre top ${w.gapMm.top ?? '-'}, front ${w.gapMm.front ?? '-'}, rear ${w.gapMm.rear ?? '-'} mm (rays 90, 45, 135 deg)`)
  for (const f of cmp.faults) console.log(`  FAULT ${f}`)
}

async function main(argv: string[]) {
  const id = argv[0]
  const hero: HeroVehicle | null | '' = id && heroVehicle(id)
  if (!hero) throw new Error('usage: wheel-stance.ts <hero id> [--json out.json]')
  const model = await measureStance(readFileSync(hero.glb), hero.pose, hero.wheels)
  const cmp = compareStance(model, hero.wheels.dims, hero.wheels.archPhoto)
  print(id, model, cmp)
  const i = argv.indexOf('--json')
  if (i >= 0) writeFileSync(argv[i + 1], `${JSON.stringify({ id, model, ...cmp }, null, 2)}\n`)
  return 0
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code }, (err) => { console.error(err.stack ?? err); process.exit(1) })
}
