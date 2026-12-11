// Rust and TypeScript say the same thing twice in one remaining place (#653 follow-up; the deform.ts / living.rs
// mirror was retired in #1147 once all vehicle deformation moved onto crash_field.rs). This holds the coupe mirror
// together with a seeded fuzz of 100 cases, so a change to one side that is not made to the other fails here:
//   - the coupe sculptor: page/car-sculpt.ts `sculptCoupeScript` against core fine.rs `sculpt_coupe` (cell for cell).
// The rule is no new mirrors (AGENTS.md): this one exists for now, and the Rust one is the truth.
//   node test/wasm-parity.mjs [--seed N] [--cases N]      (after npm run core)
import { GT_COUPE, sculptCoupeScript } from '../page/car-sculpt.ts'
import { wasmSculptCoupe } from '../page/fine-core.ts'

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

if (failures) { console.error(`wasm-parity: ${failures} failures (seed ${seed})`); process.exit(1) }
console.log(`wasm-parity: ok (seed ${seed}, ${cases} cases each)`)
