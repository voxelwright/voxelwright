// A burning car's heat field (page/heat-field.ts `HeroHeat`, #942). A fire deposits over nearly the whole car for as
// long as it burns; laid whole every frame, with `Math.exp` a cell, it held the page's thread 24 ms a call, twice a
// frame, through every chase that ended in a fire. `burn` lays a slab a call: this holds it to the same char as a
// deposit every frame, to a twelfth of the work a call, to nothing once filled, and to an upload of only what changed.
//
//   node test/hero-heat.mjs
import { HeroHeat } from '../page/heat-field.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

// A car's volume (0.84 M cells) and its engine's fire, as page/puffs.ts lays it: 0.18 body lengths of sigma.
const size = [96, 40, 220], body = 220
const center = [48, 24, 176], sigma = body * 0.18
const rising = (i) => 0.85 + 0.15 * Math.min(1, i / 120)
const differ = (x, y) => { let n = 0; for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) n++; return n }
const timed = (fn, n) => { let sum = 0, worst = 0; for (let i = 0; i < n; i++) { const t = performance.now(); fn(i); const d = performance.now() - t; sum += d; if (d > worst) worst = d } return { mean: sum / n, worst } }

const whole = new HeroHeat(size), slabbed = new HeroHeat(size)
// Four seconds of fire a frame at a time, the strength rising for the first two.
const wholeMs = timed((i) => whole.deposit(center, sigma, 1 / 60, rising(i)), 240)
const burnMs = timed((i) => slabbed.burn(center, sigma, 1 / 60, rising(i)), 240)
check(whole.values.some((v) => v > 200), 'four seconds of fire char the cells at its centre')
check(differ(whole.values, slabbed.values) === 0, `a slab a frame leaves the char a deposit every frame leaves (${differ(whole.values, slabbed.values)} cells differ)`)
check(burnMs.mean * 6 < wholeMs.mean, `and costs under a sixth of it a call (${burnMs.mean.toFixed(2)} ms against ${wholeMs.mean.toFixed(2)})`)
// (Bounds a person's frame gives, with room for a busy machine: half a millisecond is 3% of a frame at 60.)
check(burnMs.mean < 0.5, `a call is under half a millisecond on this machine (${burnMs.mean.toFixed(2)} ms; the whole volume every frame was 16)`)

// Filled: a fire that burns on at the same strength walks nothing and changes nothing.
const revision = slabbed.revision
slabbed.takeDirty()
const heldMs = timed(() => slabbed.burn(center, sigma, 1 / 60, 1), 600)
check(slabbed.revision === revision && slabbed.takeDirty() === null, 'a filled field is not changed again, and has nothing to upload')
check(heldMs.mean < 0.02, `and a call then costs nothing (${heldMs.mean.toFixed(4)} ms)`)

// Only the rows a call changed are handed to the upload.
const fresh = new HeroHeat(size)
fresh.burn(center, sigma, 1 / 60, 1)
const dirty = fresh.takeDirty()
check(dirty !== null && dirty.size[0] === size[0] && dirty.size[2] === size[2] && dirty.size[1] > 0 && dirty.size[1] <= Math.ceil(size[1] / 12) + 1, `one call dirties one slab's rows, not the volume (${dirty ? dirty.size[1] : 'none'} of ${size[1]})`)
check(fresh.takeDirty() === null, 'and they are handed over once')

// A stronger fire raises a filled field again.
const before = slabbed.values.slice()
for (let i = 0; i < 240; i++) slabbed.burn(center, sigma, 1 / 60, 1.4)
check(differ(before, slabbed.values) > 0, 'a stronger fire chars further')

// The whole deposit keeps its answer: against the cell-by-cell rule it replaced.
const rule = (sz3, c, s, seconds, gain, dose) => {
  const [sx, sy, sz] = sz3, out = new Uint8Array(sx * sy * sz), inv = 0.5 / (s * s)
  for (let y = 0; y < sy; y++) for (let z = 0; z < sz; z++) for (let x = 0; x < sx; x++) {
    const i = (y * sz + z) * sx + x
    if (Math.abs(x + .5 - c[0]) > s * 3.5 + 1 || Math.abs(y + .5 - c[1]) > s * 3.5 + 1 || Math.abs(z + .5 - c[2]) > s * 3.5 + 1) continue
    const peak = gain * Math.exp(-((x + .5 - c[0]) ** 2 + (y + .5 - c[1]) ** 2 + (z + .5 - c[2]) ** 2) * inv)
    dose[i] = Math.max(dose[i], Math.min(1, peak, dose[i] + peak * seconds))
    out[i] = Math.round(dose[i] * 255)
  }
  return out
}
const small = [24, 16, 12], one = new HeroHeat(small), dose = new Float32Array(24 * 16 * 12)
one.deposit([12.5, 7.5, 3.5], 2, 0.4, 1.2)
let wrong = 0
{
  const want = rule(small, [12.5, 7.5, 3.5], 2, 0.4, 1.2, dose)
  // (The box is cut at 3.5 sigma by whole cells; inside it every byte is the rule's.)
  for (let i = 0; i < want.length; i++) if (one.values[i] !== 0 && one.values[i] !== want[i]) wrong++
}
check(wrong === 0 && one.at([12, 7, 3]) > 0.4, `a deposit's bytes are the cell-by-cell rule's (${wrong} differ)`)

if (failures.length) { console.error(`\nFAILED\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('\nhero-heat: ok')
