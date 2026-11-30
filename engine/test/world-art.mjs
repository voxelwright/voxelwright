// Art faults a reviewer found in the release frames (#255), each measured on what is drawn, not on a score:
//   - the canopy: domed and sewn of panels on many lines to the hands, not a flat disc on two lines;
//   - a long coat: through a whole stride no thigh comes out through the front or back of its skirt;
//   - grass and flowers: shin high at most beside the people who walk in them.
// No page and no GPU: it reads the boxes people.ts writes for a figure (`figure`) and grass.ts's own numbers.
//
//   node test/world-art.mjs
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { here } from './kit.mjs'
import { EACH, figure } from '../page/people.ts'
import * as grass from '../page/grass.ts'

const { BLADE_BASE, BLADE_TALLEST, FLOWER_TALLEST } = grass

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const out = new Float32Array(EACH * 4000), anchor = [0, 0, 0]

/** The boxes of a figure: middle, half sizes, its three axes, its colour. */
const boxesOf = (p) => {
  const n = figure(p, out, 0, anchor)
  const all = []
  for (let o = 0; o < n; o += EACH) {
    const c0 = [out[o + 8], out[o + 9], out[o + 10]], c1 = [out[o + 12], out[o + 13], out[o + 14]]
    const c2 = [c0[1] * c1[2] - c0[2] * c1[1], c0[2] * c1[0] - c0[0] * c1[2], c0[0] * c1[1] - c0[1] * c1[0]]
    all.push({ mid: [out[o], out[o + 1], out[o + 2]], half: [out[o + 4], out[o + 5], out[o + 6]], c0, c1, c2, colour: [out[o + 16], out[o + 17], out[o + 18]], top: out[o + 20] })
  }
  return all
}
const highest = (b) => b.mid[1] + Math.abs(b.c0[1]) * b.half[0] + Math.abs(b.c1[1]) * b.half[1] + Math.abs(b.c2[1]) * b.half[2]
const lowest = (b) => b.mid[1] - (highest(b) - b.mid[1])
const tint = (hex) => [0, 1, 2].map((c) => (parseInt(hex.slice(1 + c * 2, 3 + c * 2), 16) / 255) ** 2.2)
const same = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 1e-4)

console.log('the canopy')
{
  const hung = { at: [0, 0, 0], yaw: 0, seed: 7, look: { wear: ['short-hair'] } }
  const bare = boxesOf(hung), open = boxesOf({ ...hung, canopy: 1 })
  const added = open.length - bare.length
  const feet = 0, head = Math.max(...bare.map(highest))
  const over = open.filter((b) => lowest(b) > head + 6)
  const top = Math.max(...over.map(highest)), skirt = Math.min(...over.map(lowest))
  const wide = Math.max(...over.map((b) => Math.abs(b.mid[0]) + Math.abs(b.c0[0]) * b.half[0] + Math.abs(b.c2[0]) * b.half[2]))
  // A line: a long thin box that reaches from under the dome down to the hands.
  const lines = open.filter((b) => b.half[0] < 0.15 && b.half[2] < 0.15 && b.half[1] > 4 && lowest(b) < head + 6)
  check(added >= 40, `a canopy adds a dome of panels, its seams, lines and a harness (${added} boxes; a disc on two lines was 0 here, drawn as worn boxes)`)
  check(top - skirt >= 10, `it is a dome: ${(top - skirt).toFixed(1)} cells from skirt to crown (the disc was 8)`)
  check(wide >= 15 && wide <= 20, `it is ${(2 * wide / 10).toFixed(1)} m across, big enough to hang from and small enough to leave a phone's controls clear`)
  check(lines.length >= 8, `it hangs on ${lines.length} lines (the disc had 2 straight down)`)
  check(skirt - feet > 25, `its skirt is ${((skirt - feet) / 10).toFixed(1)} m over the feet`)
}

console.log('a long coat through a stride')
{
  const coat = '#123456', legsHex = '#654321', coatTint = tint(coat), legsTint = tint(legsHex)
  let worst = 0, at = ''
  for (const seed of [1, 2, 3, 5, 8, 13]) for (const running of [0, 1]) for (let k = 0; k < 20; k++) {
    const p = { at: [0, 0, 0], yaw: 0.4, seed, stride: k / 20, walking: 1, running, pace: running ? 40 : 16, look: { coat, legs: legsHex, wear: ['coat'] } }
    const boxes = boxesOf(p)
    const skirts = boxes.filter((b) => same(b.colour, coatTint) && Math.abs(b.half[1] - 2.15) < 0.01)
    const thighs = boxes.filter((b) => same(b.colour, legsTint) && Math.abs(b.half[0] - 0.825) < 0.01)
    if (!skirts.length || thighs.length !== 2) { check(false, `seed ${seed}: found ${skirts.length} skirt panels and ${thighs.length} thighs`); continue }
    for (const t of thighs) for (let s = -0.9; s <= 0.9; s += 0.1) for (const face of [-1, 1]) {
      // A point on the thigh's front or back, along its length.
      const q = [0, 1, 2].map((a) => t.mid[a] + t.c1[a] * s * t.half[1] + t.c2[a] * face * t.half[2])
      // Where it is level with a panel and across inside it, it must not stand out of its front or back.
      for (const sk of skirts) {
        const d = [0, 1, 2].map((a) => q[a] - sk.mid[a])
        const lx = d[0] * sk.c0[0] + d[1] * sk.c0[1] + d[2] * sk.c0[2], ly = d[0] * sk.c1[0] + d[1] * sk.c1[1] + d[2] * sk.c1[2], lz = d[0] * sk.c2[0] + d[1] * sk.c2[1] + d[2] * sk.c2[2]
        if (Math.abs(ly) > sk.half[1] - 0.3 || Math.abs(lx) > sk.half[0]) continue
        const narrow = 1 + (sk.top - 1) * (ly / sk.half[1] + 1) / 2
        const through = Math.abs(lz) - sk.half[2] * narrow
        if (through > worst) { worst = through; at = `seed ${seed}${running ? ' running' : ''} at ${(k / 20).toFixed(2)} of a stride` }
      }
    }
  }
  check(worst <= 0.05, `no thigh comes through the skirt's front or back (worst ${worst.toFixed(2)} cells${at ? ', ' + at : ''})`)
}

console.log('grass beside a person')
{
  const stood = boxesOf({ at: [0, 0, 0], yaw: 0, seed: 3 })
  const height = Math.max(...stood.map(highest)), shin = height * 0.28
  check(BLADE_TALLEST > 0 && BLADE_TALLEST <= shin, `the tallest blade is ${(BLADE_TALLEST / 10).toFixed(2)} m, under the shin of a person ${(height / 10).toFixed(2)} m tall (${(shin / 10).toFixed(2)} m)`)
  check(FLOWER_TALLEST > 0 && FLOWER_TALLEST <= shin, `the tallest flower is ${(FLOWER_TALLEST / 10).toFixed(2)} m`)
  // The shader is what is drawn: it must grow blades by the same numbers.
  const source = readFileSync(join(here, 'page', 'grass.ts'), 'utf8')
  check(source.includes('let gH = ${BLADE_BASE.toFixed(2)} * (0.52 + 0.78 * seed.w * seed.w + 0.25 * seed.z) * grow * gKeep * hNoise;') && source.includes('let hNoise = 0.75 + 0.6 * gNoise2('), `the blade shader grows by BLADE_BASE (${BLADE_BASE}) and its noise as BLADE_TALLEST counts them`)
  check((source.match(/let fTall = baseTall \* 0\.75 \* \(0\.75 \+ 0\.5 \* seed\.z\) \* fThere;/g) ?? []).length === 2 && source.includes('4.6, fKind < 0.5)'), 'both flower shaders grow by the numbers FLOWER_TALLEST counts')
}

if (failures.length) { console.log(`\nworld-art: ${failures.length} failed`); process.exit(1) }
console.log('\nworld-art: ok')
