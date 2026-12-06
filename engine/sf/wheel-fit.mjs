// Wheel fitment (#584): what tyres a car's split source has room for, read off the split itself.
//
//   node engine/sf/wheel-fit.mjs <id>                     a hero: its source (`glb`) at its own length (`pose.long`)
//   node engine/sf/wheel-fit.mjs <split.glb> --long 191 --fit-tall .282 --fit-wide .397
//                                                         any split, posed as its bake will be (fine cells, 2.5 cm)
//   options: --sidewall .24 (the reference's sidewall over rim radius, sf/gates/tyres.mjs), --rim 20 (inches),
//            --json out.json
//
// Per axle it measures the wheel components' radius and width and the arch opening's radius (sf/source-gate.mjs's
// `measureWheel`, `checkArches`), in mm, then proposes the nearest standard sizes (page/wheel-spec.ts
// `proposeTyres`). For a hero it also checks the spec its entry holds: outer radius against the split's, and the
// tyre's top against the arch. Adding a car is then: split, run this, write the proposal (or the real car's size if it
// is listed and fits) into the entry's `wheels`.
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { axleOf, parseTyreSize, proposeTyres, tyreDims } from '../page/wheel-spec.ts'
import { heroVehicle } from './hero-vehicles.mjs'
import { checkArches, checkWheels, loadSplitGlb, poseSource, rasterSource } from './source-gate.mjs'

/** Millimetres a fine cell (a 10 cm cell cut four ways). */
export const MM_PER_FINE = 25

/**
 * The split's axles in mm, front (+x, as the bake poses it) first, in the bake's own frame: the bake scales the source
 * to `long` fine cells and then its height to `fitTall` and its width to `fitWide` of that (core/src/bake.rs), so a
 * wheel's radius is its component's half height and its width its extent across, both after that stretch, as
 * sf/hero-bake.mjs `selectHeroBody` reads them for `heroWheels`. The arch opening's radius is stretched as the height.
 */
export async function measureSplit(bytes, { long, fitTall = 0, fitWide = 0, pad = 3 } = {}) {
  const src = await loadSplitGlb(bytes)
  const posed = poseSource(src, { long, pad })
  const tall = posed.size[1] - 2 * pad, wide = posed.size[2] - 2 * pad
  const sy = fitTall > 0 ? (fitTall * long) / tall : 1, sz = fitWide > 0 ? (fitWide * long) / wide : 1
  const wheels = checkWheels(posed)
  if (wheels.wheels.length !== 4) throw new Error(`the split has ${wheels.wheels.length} wheel components, not 4`)
  const arches = checkArches(await rasterSource(posed), posed)
  const archOf = new Map((arches.arches ?? []).map((a) => [a.tag, a.archRadius]))
  const extent = (tag, k) => {
    const p = posed.wheels.find((w) => w.tag === tag).positions
    let lo = Infinity, hi = -Infinity
    for (let i = k; i < p.length; i += 3) { lo = Math.min(lo, p[i]); hi = Math.max(hi, p[i]) }
    return hi - lo
  }
  const byX = [...wheels.wheels].sort((a, b) => b.centre[0] - a.centre[0])
  const mean = (xs) => xs.reduce((s, x) => s + x, 0) / xs.length
  const axle = (pair) => {
    const archs = pair.map((w) => archOf.get(w.tag)).filter(Number.isFinite)
    return {
      wheels: pair.map((w) => w.tag),
      radiusMm: +(mean(pair.map((w) => extent(w.tag, 1) / 2)) * sy * MM_PER_FINE).toFixed(1),
      widthMm: +(mean(pair.map((w) => extent(w.tag, 2))) * sz * MM_PER_FINE).toFixed(1),
      ...(archs.length ? { archRadiusMm: +(Math.min(...archs) * sy * MM_PER_FINE).toFixed(1) } : {}),
    }
  }
  return { front: axle(byX.slice(0, 2)), rear: axle(byX.slice(2)), stretch: { tall: +sy.toFixed(3), wide: +sz.toFixed(3) }, archStatus: arches.status }
}

/** Fitment for each axle of `measured`, and how `spec` (a hero's) sits in it. */
export function fitment(measured, { sidewall, rim, spec } = {}) {
  const out = {}
  for (const axle of ['front', 'rear']) {
    const m = measured[axle]
    const a = spec ? axleOf(spec, axle) : null
    const rimIn = rim ?? (a ? parseTyreSize(a.tyre).rim : undefined)
    const proposals = proposeTyres({ ...m, ...(sidewall ? { sidewall } : {}), ...(rimIn ? { rim: rimIn } : {}) }, 3)
    let current = null
    if (a) {
      const d = tyreDims(a.tyre)
      current = {
        tyre: a.tyre, outerRadiusMm: +d.outerRadius.toFixed(1), sidewallRatio: +d.sidewallRatio.toFixed(3),
        radiusVsSplit: +((d.outerRadius / m.radiusMm - 1) * 100).toFixed(1),
        // The hub stays where the split put it and the car rides a tyre's radius up: the top moves up by the difference.
        archClearanceMm: m.archRadiusMm ? +(m.archRadiusMm - d.outerRadius).toFixed(1) : null,
      }
    }
    out[axle] = { measured: m, proposals, current }
  }
  return out
}

function print(label, fit) {
  console.log(`wheel fitment: ${label}`)
  for (const [axle, f] of Object.entries(fit)) {
    const m = f.measured
    console.log(`  ${axle}: split radius ${m.radiusMm} mm, width ${m.widthMm} mm, arch ${m.archRadiusMm ?? '-'} mm`)
    for (const p of f.proposals) console.log(`    propose ${p.size.padEnd(10)} outer ${p.outerRadiusMm} mm (${p.radiusErr >= 0 ? '+' : ''}${(p.radiusErr * 100).toFixed(1)}%), sidewall ${p.sidewallRatio}`)
    if (f.current) console.log(`    spec    ${f.current.tyre.padEnd(10)} outer ${f.current.outerRadiusMm} mm (${f.current.radiusVsSplit >= 0 ? '+' : ''}${f.current.radiusVsSplit}%), sidewall ${f.current.sidewallRatio}, clears the arch by ${f.current.archClearanceMm ?? '-'} mm`)
  }
}

async function main(argv) {
  const flag = (name) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : null }
  const what = argv[0]
  if (!what || what.startsWith('--')) throw new Error('usage: wheel-fit.mjs <hero id> | <split.glb> --long <fine cells> [--sidewall r] [--rim in] [--json out]')
  const hero = what.endsWith('.glb') ? null : heroVehicle(what)
  if (!what.endsWith('.glb') && !hero) throw new Error(`no hero "${what}"`)
  const file = hero ? hero.glb : what
  const long = hero ? hero.pose.long : Number(flag('long'))
  if (!Number.isFinite(long)) throw new Error('--long <fine cells> is needed for a split that is not a hero')
  const measured = await measureSplit(readFileSync(file), { long, fitTall: hero?.pose.fitTall ?? Number(flag('fit-tall') ?? 0), fitWide: hero?.pose.fitWide ?? Number(flag('fit-wide') ?? 0), pad: hero?.pose.pad ?? 3 })
  const fit = fitment(measured, { sidewall: flag('sidewall') ? Number(flag('sidewall')) : undefined, rim: flag('rim') ? Number(flag('rim')) : undefined, spec: hero?.wheels })
  print(`${hero ? hero.id : file} (${file}, ${long} fine cells long)`, fit)
  if (flag('json')) writeFileSync(flag('json'), `${JSON.stringify({ file: resolve(file), long, ...fit }, null, 2)}\n`)
  return 0
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code }, (err) => { console.error(err.stack ?? err); process.exit(1) })
}
