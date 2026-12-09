// Rust and TypeScript say the same thing twice in a few places (#653 follow-up). This holds each pair together with a
// seeded fuzz of 100 cases, so a change to one side that is not made to the other fails here instead of showing up as a
// car that looks different on the page and in the world process:
//   - the coupe sculptor: page/car-sculpt.ts `sculptCoupeScript` against core fine.rs `sculpt_coupe` (cell for cell);
//   - the crash dent: page/deform.ts `knockDepthForImpact` against core living.rs `crush_depth_for_impact` (the hull's),
//     and `crushDepthForImpact` against `crush_cells` (the look's, deeper past 46 km/h, #731).
// The rule is no new mirrors (AGENTS.md): these two exist for now, and the Rust one is the truth.
//   node test/wasm-parity.mjs [--seed N] [--cases N]      (after npm run core)
import { readFile } from 'node:fs/promises'
import { GT_COUPE, sculptCoupeScript } from '../page/car-sculpt.ts'
import { wasmSculptCoupe } from '../page/fine-core.ts'
import { crushDepthForImpact, knockDepthForImpact } from '../page/deform.ts'

const here = new URL('..', import.meta.url).pathname
const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? Number(process.argv[i + 1]) : fallback }
const seed = arg('seed', 0x5eed), cases = arg('cases', 100)

/** mulberry32: a small seeded generator, so a failure names a seed and a case that anyone can run again. */
const rng = (s) => () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
const rand = rng(seed)
const between = (a, b) => a + (b - a) * rand()
const pick = (list) => list[Math.floor(rand() * list.length)]
let failures = 0
const fail = (message) => { failures++; if (failures <= 12) console.error(`FAIL ${message}`) }

// ── The coupe: cells compared for cell, for a coupe the size of the GT and for ones around it ──
const coupes = (n) => {
  const out = [{ ...GT_COUPE, paint: 16 + 10 * 3 + 2 }] // the shipped car first
  while (out.length < n) {
    const L = between(3.8, 5.2), H = between(1.15, 1.5), W = between(1.75, 2.1), wheelR = between(0.28, 0.38)
    out.push({
      L, H, W, per: pick([2, 2, 3, 4]),
      wheels: [between(0.17, 0.23) * L, between(0.7, 0.8) * L],
      wheelY: wheelR + between(0, 0.04), wheelR, tyreW: between(0.2, 0.3),
      eye: [between(0.38, 0.46) * L, between(0.72, 0.82) * H, between(0.25, 0.3) * W],
      paint: 16 + 10 * Math.floor(between(0, 17)) + Math.floor(between(0, 7)),
    })
  }
  return out
}
{
  const t0 = performance.now()
  let compared = 0
  for (const [n, spec] of coupes(cases).entries()) {
    const wasm = wasmSculptCoupe(spec)
    if (!wasm) { fail('the core did not sculpt a coupe: page/core.wasm is missing or stale (npm run core)'); break }
    const script = sculptCoupeScript(spec)
    compared++
    if (wasm.size.join() !== script.size.join()) { fail(`coupe case ${n}: size ${wasm.size} (wasm) vs ${script.size} (script); spec ${JSON.stringify(spec)}`); continue }
    let differ = 0, first = -1
    for (let i = 0; i < script.cells.length; i++) if (wasm.cells[i] !== script.cells[i]) { differ++; if (first < 0) first = i }
    if (differ) fail(`coupe case ${n}: ${differ} of ${script.cells.length} cells differ, first at ${first} (wasm ${wasm.cells[first]}, script ${script.cells[first]}); spec ${JSON.stringify(spec)}`)
  }
  console.log(`coupe: ${compared} sculpted twice, seed ${seed} (${((performance.now() - t0) / 1000).toFixed(1)} s)`)
}

// ── The crash dent: the page's curve against the core's, cells ──
{
  const { instance } = await WebAssembly.instantiate(await readFile(here + 'page/core.wasm'), {})
  const dent = instance.exports.crush_depth_for_impact_export
  if (typeof dent !== 'function') { fail('page/core.wasm has no crush_depth_for_impact_export: npm run core'); }
  else {
    // The core's hull dents nothing under 35 cells a second (12.6 km/h) and nothing without an impulse, and takes 0.9 of the
    // page's knock above that (collision works on whole faces); the page's curve starts at 18. Everything else must agree.
    const FROM = 35, HULL = 0.9
    const wanted = (speed, push) => (speed < FROM || push <= 0 || !Number.isFinite(speed) || !Number.isFinite(push) ? 0 : HULL * knockDepthForImpact(speed, push))
    const inputs = [[FROM, 1], [FROM - 0.01, 5000], [FROM + 0.01, 5000], [18, 1], [128, 0], [128, 8000], [1e9, 1e9], [NaN, 100], [100, NaN], [Infinity, 100], [100, Infinity], [-50, 100], [100, -1]]
    while (inputs.length < cases) inputs.push([rand() < 0.2 ? between(0, FROM) : between(FROM, 220), rand() < 0.1 ? 0 : 10 ** between(0, 5.5)])
    let worst = 0
    for (const [n, [speed, push]] of inputs.entries()) {
      const want = wanted(Math.fround(speed), Math.fround(push)), got = dent(speed, push)
      const error = Math.abs(got - want)
      worst = Math.max(worst, error)
      // f32 on one side, f64 on the other: a few ulps of slack, and no more.
      if (!(error <= 4e-6 * Math.max(1, Math.abs(want)))) fail(`crush case ${n} (speed ${speed}, push ${push}): wasm ${got} vs page ${want}`)
    }
    console.log(`crush: ${inputs.length} impacts, worst difference ${worst.toExponential(2)} cells`)
  }
  // The look's crush (the crash field and the dents): the whole curve, past the knee at 128 cells a second as well.
  const look = instance.exports.crush_cells_export
  if (typeof look !== 'function') fail('page/core.wasm has no crush_cells_export: npm run core')
  else {
    const inputs = [[18, 1], [128, 8000], [129, 8000], [261, 9000], [348, 9000], [349, 9000], [1e9, 1e9], [Infinity, 100], [-50, 100], [100, 0]]
    while (inputs.length < cases) inputs.push([between(0, 420), 10 ** between(0, 5.5)])
    let worst = 0
    for (const [n, [speed, push]] of inputs.entries()) {
      const want = crushDepthForImpact(Math.fround(speed), Math.fround(push)), got = look(speed, push)
      const error = Math.abs(got - want)
      worst = Math.max(worst, error)
      if (!(error <= 4e-6 * Math.max(1, Math.abs(want)))) fail(`look crush case ${n} (speed ${speed}, push ${push}): wasm ${got} vs page ${want}`)
    }
    console.log(`look crush: ${inputs.length} impacts, worst difference ${worst.toExponential(2)} cells`)
  }
}

if (failures) { console.error(`wasm-parity: ${failures} failures (seed ${seed})`); process.exit(1) }
console.log(`wasm-parity: ok (seed ${seed}, ${cases} cases each)`)
