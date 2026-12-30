// Wheel fitment (#584): what tyres a car's split source has room for, read off the split itself.
//
//   node engine/sf/wheel-fit.ts <id>                     a hero: its source (`glb`) at its own length (`pose.long`)
//   node engine/sf/wheel-fit.ts <split.glb> --long 191 --fit-tall .282 --fit-wide .397
//                                                         any split, posed as its bake will be (fine cells, 2.5 cm)
//   options: --oem 255/35R20,315/30R21 (the real car's sizes, front,rear; a hero's come from its entry's `oem`),
//            --sidewall .24 (the reference's sidewall over rim radius, sf/gates/tyres.ts), --rim 20 (inches),
//            --json out.json
//
// Per axle it measures the wheel components' radius and width and the arch opening's radius (sf/source-gate.ts's
// `measureWheel`, `checkArches`), in mm, then proposes the nearest standard sizes (page/wheel-spec.ts
// `proposeTyres`). For a hero it also checks the spec its entry holds: outer radius against the split's, and the
// tyre's top against the arch. Adding a car is then: split, run this, write the proposal (or the real car's size if it
// is listed and fits) into the entry's `wheels`.
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { axleOf, fitKeepingRim, formatTyreSize, parseTyreSize, proposeTyres, tyreDims, type Measured, type WheelSpec } from '../page/wheel-spec.ts'
import { heroVehicle } from './hero-vehicles.ts'
import { checkArches, checkWheels, loadSplitGlb, poseSource, rasterSource } from './source-gate.ts'
import type { HeroVehicle, PosedCar } from './shapes.ts'

export type AxleName = 'front' | 'rear'
/** How the bake will pose a split: its length in fine cells, and its height and width as shares of that (0: left as they are). */
export interface SplitPose { long: number; fitTall?: number; fitWide?: number; pad?: number }
export interface MeasuredAxle extends Measured { /** The split's tags. */ wheels: string[] }
export interface MeasuredSplit {
  front: MeasuredAxle
  rear: MeasuredAxle
  stretch: { tall: number; wide: number }
  /** How `checkArches` ended. */
  archStatus: string
}
/** A tyre against what was measured. `radiusVsSplit` is a percentage. */
export interface SizedTyre { tyre: string; outerRadiusMm: number; sidewallRatio: number; radiusVsSplit: number; /** Null when the arch was not measured. */ archClearanceMm: number | null }
export interface TyrePick { tyre: string; /** `real`, `keep-rim`, `drop-rim` or `nearest`. */ branch: string; droppedRim?: boolean; why: string }
export interface AxleFit {
  measured: Measured
  /** The real car's tyre. */
  oem: SizedTyre | null
  proposals: ReturnType<typeof proposeTyres>
  pick: TyrePick | null
  /** The tyre in the hero's entry. */
  current: SizedTyre | null
}
export type Fitment = Record<AxleName, AxleFit>
/** `sidewall` is the reference's sidewall over its rim radius, `rim` inches. */
export interface FitmentWants { sidewall?: number; rim?: number; oem?: { front: string; rear?: string }; spec?: WheelSpec }

/** Millimetres a fine cell (a 10 cm cell cut four ways). */
export const MM_PER_FINE = 25

/**
 * The stretch the bake gives a posed split (core/src/bake.rs `pose_and_fit`): its height, body and wheels, to `fitTall`
 * of its length, and its width below 45% of that height (the lower body and wheels, not the mirrors) to `fitWide`.
 */
export function bakeStretch(posed: PosedCar, { long, fitTall = 0, fitWide = 0 }: SplitPose): { sy: number; sz: number } {
  let yLo = Infinity, yHi = -Infinity
  const all = [posed.body.positions, ...posed.wheels.map((w) => w.positions)]
  for (const p of all) for (let i = 1; i < p.length; i += 3) { yLo = Math.min(yLo, p[i]); yHi = Math.max(yHi, p[i]) }
  const cut = yLo + 0.45 * (yHi - yLo)
  let zLo = Infinity, zHi = -Infinity
  for (const p of all) for (let i = 0; i < p.length; i += 3) if (p[i + 1] < cut) { zLo = Math.min(zLo, p[i + 2]); zHi = Math.max(zHi, p[i + 2]) }
  return { sy: fitTall > 0 ? (fitTall * long) / (yHi - yLo) : 1, sz: fitWide > 0 ? (fitWide * long) / (zHi - zLo) : 1 }
}

/**
 * The split's axles in mm, front (+x, as the bake poses it) first, in the bake's own frame: the bake scales the source
 * to `long` fine cells and then its height to `fitTall` and its width to `fitWide` of that (core/src/bake.rs), so a
 * wheel's radius is its component's half height and its width its extent across, both after that stretch, as
 * sf/hero-bake.mjs `selectHeroBody` reads them for `heroWheels`. The arch opening's radius is stretched as the height.
 */
export async function measureSplit(bytes: Uint8Array, { long, fitTall = 0, fitWide = 0, pad = 3 }: SplitPose = {} as SplitPose): Promise<MeasuredSplit> { // no caller leaves the pose out: there is no length without it
  const src = await loadSplitGlb(bytes)
  const posed = poseSource(src, { long, pad })
  const { sy, sz } = bakeStretch(posed, { long, fitTall, fitWide })
  const wheels = checkWheels(posed)
  // A split with other than four wheels has no `wheels.wheels`, and stops here with a TypeError before the message.
  if (wheels.wheels!.length !== 4) throw new Error(`the split has ${wheels.wheels!.length} wheel components, not 4`)
  const arches = checkArches(await rasterSource(posed), posed)
  const archOf = new Map((arches.arches ?? []).map((a) => [a.tag, a.archRadius] as const))
  const extent = (tag: string, k: number) => {
    const p = posed.wheels.find((w) => w.tag === tag)!.positions // `checkWheels` took the tags from here
    let lo = Infinity, hi = -Infinity
    for (let i = k; i < p.length; i += 3) { lo = Math.min(lo, p[i]); hi = Math.max(hi, p[i]) }
    return hi - lo
  }
  const byX = [...wheels.wheels!].sort((a, b) => b.centre[0] - a.centre[0])
  const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length
  const axle = (pair: { tag: string }[]): MeasuredAxle => {
    const archs = pair.map((w) => archOf.get(w.tag)).filter(Number.isFinite) as number[] // an arch that was not measured has none
    return {
      wheels: pair.map((w) => w.tag),
      radiusMm: +(mean(pair.map((w) => extent(w.tag, 1) / 2)) * sy * MM_PER_FINE).toFixed(1),
      widthMm: +(mean(pair.map((w) => extent(w.tag, 2))) * sz * MM_PER_FINE).toFixed(1),
      ...(archs.length ? { archRadiusMm: +(Math.min(...archs) * sy * MM_PER_FINE).toFixed(1) } : {}),
    }
  }
  return { front: axle(byX.slice(0, 2)), rear: axle(byX.slice(2)), stretch: { tall: +sy.toFixed(3), wide: +sz.toFixed(3) }, archStatus: arches.status }
}

/** How much room the real car's tyre must leave under the arch opening, mm. */
export const OEM_ARCH_ROOM_MM = 8

/**
 * Fitment for each axle of `measured`. `oem` (a size per axle, the real car's) sets the width and sidewall ratio the
 * proposals aim at (a measured reference's `sidewall` wins), and is the pick itself whenever it clears the arch by
 * `OEM_ARCH_ROOM_MM` (the split's wheel radius is ignored: the generated wheels run 4-11% small); else `fitKeepingRim`'s
 * same-rim size, else one inch down (`pick.branch`: real, keep-rim, drop-rim).
 * `spec` (a hero's) is set beside the pick.
 */
export function fitment(measured: Record<AxleName, Measured>, { sidewall, rim, oem, spec }: FitmentWants = {}): Fitment {
  const out = {} as Fitment // both axles are set in the last loop
  const sized = (tyre: string, m: Measured): SizedTyre => {
    const d = tyreDims(tyre)
    return {
      tyre, outerRadiusMm: +d.outerRadius.toFixed(1), sidewallRatio: +d.sidewallRatio.toFixed(3),
      radiusVsSplit: +((d.outerRadius / m.radiusMm - 1) * 100).toFixed(1),
      // The hub stays where the split put it and the car rides a tyre's radius up: the top moves up by the difference.
      archClearanceMm: m.archRadiusMm ? +(m.archRadiusMm - d.outerRadius).toFixed(1) : null,
    }
  }
  const reals: Partial<Record<AxleName, string>> = {}
  for (const axle of ['front', 'rear'] as const) reals[axle] = oem?.[axle] ?? (axle === 'rear' ? oem?.front : undefined)
  // The real car's rim diameter is kept on each axle (and the same front and rear when the real car has that): see fitKeepingRim.
  // The real size is the pick whenever it clears the arch (the split's wheel is the generator's guess, 4-11% small, so its radius decides nothing); only an axle whose real size does not clear needs a fit.
  const realFit = {} as Record<AxleName, { oem: SizedTyre | null; fits: boolean }> // both axles are set in the next loop
  for (const axle of ['front', 'rear'] as const) {
    const m = measured[axle], real = reals[axle]
    const o = real ? sized(formatTyreSize(parseTyreSize(real)), m) : null
    realFit[axle] = { oem: o, fits: !!o && (o.archClearanceMm ?? Infinity) >= OEM_ARCH_ROOM_MM }
  }
  const keeps: Partial<Record<AxleName, ReturnType<typeof fitKeepingRim>>> = {}
  for (const axle of ['front', 'rear'] as const) if (reals[axle] && !rim && !realFit[axle].fits) keeps[axle] = fitKeepingRim(measured[axle], reals[axle]!)
  const mates = reals.front && reals.rear && parseTyreSize(reals.front).rim === parseTyreSize(reals.rear).rim
  if (mates && keeps.front && keeps.rear && keeps.front.rim !== keeps.rear.rim) {
    // One axle had to give up an inch: the other follows when it can, so the wheels stay the same size front and rear.
    const low = keeps.front.rim < keeps.rear.rim ? 'front' : 'rear', high = low === 'front' ? 'rear' : 'front'
    const follow = fitKeepingRim(measured[high], reals[high]!, keeps[low]!.rim)
    if (follow) keeps[high] = { ...follow, droppedRim: true, why: `follows the ${low} axle down an inch (${keeps[low]!.why})` }
  }
  for (const axle of ['front', 'rear'] as const) {
    const m = measured[axle]
    const real = reals[axle]
    const rd = real ? tyreDims(real) : null
    const target = { ...m, ...(rd ? { widthMm: rd.width, sidewall: rd.sidewallRatio } : {}), ...(sidewall ? { sidewall } : {}), ...(rim ? { rim } : {}) }
    const proposals = proposeTyres(target, 3)
    const oemFit = realFit[axle].oem
    const oemFits = realFit[axle].fits && !rim
    const kept = keeps[axle]
    const off = real ? `the real ${real} clears the arch by only ${oemFit!.archClearanceMm} mm (needs ${OEM_ARCH_ROOM_MM})` : 'nearest standard size'
    // `oemFits` only where there is a real size.
    const pick: TyrePick | null = oemFits ? { tyre: oemFit!.tyre, branch: 'real', why: `the real ${oemFit!.tyre} clears the arch by ${oemFit!.archClearanceMm ?? 'n/a'} mm (at least ${OEM_ARCH_ROOM_MM}); the split's wheel radius (${oemFit!.radiusVsSplit >= 0 ? '+' : ''}${oemFit!.radiusVsSplit}%) is the generator's error and decides nothing` }
      : kept ? { tyre: kept.size, branch: kept.droppedRim ? 'drop-rim' : 'keep-rim', droppedRim: kept.droppedRim, why: `${off}; ${kept.why}` }
      : proposals[0] ? { tyre: proposals[0].size, branch: real ? 'drop-rim' : 'nearest', droppedRim: !!real, why: `${off}${real ? '; no size on the real rim fits, nearest standard size' : ''}` } : null
    out[axle] = { measured: m, oem: oemFit, proposals, pick, current: spec ? sized(axleOf(spec, axle).tyre, m) : null }
  }
  return out
}

function print(label: string, fit: Fitment) {
  console.log(`wheel fitment: ${label}`)
  for (const [axle, f] of Object.entries(fit)) {
    const m = f.measured
    console.log(`  ${axle}: split radius ${m.radiusMm} mm, width ${m.widthMm} mm, arch ${m.archRadiusMm ?? '-'} mm`)
    for (const p of f.proposals) console.log(`    propose ${p.size.padEnd(10)} outer ${p.outerRadiusMm} mm (${p.radiusErr >= 0 ? '+' : ''}${(p.radiusErr * 100).toFixed(1)}%), sidewall ${p.sidewallRatio}`)
    if (f.oem) console.log(`    real    ${f.oem.tyre.padEnd(10)} outer ${f.oem.outerRadiusMm} mm (${f.oem.radiusVsSplit >= 0 ? '+' : ''}${f.oem.radiusVsSplit}%), sidewall ${f.oem.sidewallRatio}, clears the arch by ${f.oem.archClearanceMm ?? '-'} mm`)
    if (f.pick) console.log(`    pick    ${f.pick.tyre.padEnd(10)} [${f.pick.branch}] (${f.pick.why})${f.pick.droppedRim ? ' [RIM DROPPED]' : ''}`)
    if (f.current) console.log(`    entry      ${f.current.tyre.padEnd(10)} outer ${f.current.outerRadiusMm} mm (${f.current.radiusVsSplit >= 0 ? '+' : ''}${f.current.radiusVsSplit}%), sidewall ${f.current.sidewallRatio}, clears the arch by ${f.current.archClearanceMm ?? '-'} mm`)
  }
}

async function main(argv: string[]) {
  const flag = (name: string) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : null }
  const what = argv[0]
  if (!what || what.startsWith('--')) throw new Error('usage: wheel-fit.ts <hero id> | <split.glb> --long <fine cells> [--sidewall r] [--rim in] [--json out]')
  const hero: HeroVehicle | null = what.endsWith('.glb') ? null : heroVehicle(what)
  if (!what.endsWith('.glb') && !hero) throw new Error(`no hero "${what}"`)
  const file = hero ? hero.glb : what
  const long = hero ? hero.pose.long : Number(flag('long'))
  if (!Number.isFinite(long)) throw new Error('--long <fine cells> is needed for a split that is not a hero')
  const measured = await measureSplit(readFileSync(file), { long, fitTall: hero?.pose.fitTall ?? Number(flag('fit-tall') ?? 0), fitWide: hero?.pose.fitWide ?? Number(flag('fit-wide') ?? 0), pad: hero?.pose.pad ?? 3 })
  const oem = hero?.wheels.oem ?? (flag('oem') ? { front: flag('oem')!.split(',')[0], rear: flag('oem')!.split(',')[1] } : undefined)
  const fit = fitment(measured, { sidewall: flag('sidewall') ? Number(flag('sidewall')) : undefined, rim: flag('rim') ? Number(flag('rim')) : undefined, oem, spec: hero?.wheels })
  print(`${hero ? hero.id : file} (${file}, ${long} fine cells long)`, fit)
  if (flag('json')) writeFileSync(flag('json')!, `${JSON.stringify({ file: resolve(file), long, ...fit }, null, 2)}\n`)
  return 0
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code }, (err) => { console.error(err.stack ?? err); process.exit(1) })
}
