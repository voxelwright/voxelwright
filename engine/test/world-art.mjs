// Art faults a reviewer found in the release frames (#255), each measured on what is drawn, not on a score:
//   - the canopy: domed and sewn of panels on many lines to the hands, not a flat disc on two lines;
//   - grass and flowers: shin high at most beside the people who walk in them.
// No page and no GPU: it reads the boxes people.ts writes for a canopy (`drawCanopy`), the shipped
// character rig height (`style-c.chr`), and grass.ts's own numbers.
//
//   node test/world-art.mjs
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { here } from './kit.mjs'
import { parseCharacterPack } from '../page/character-format.ts'
import { drawCanopy, EACH } from '../page/people.ts'
import * as grass from '../page/grass.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const out = new Float32Array(EACH * 4000), anchor = [0, 0, 0]

/** The boxes of an open canopy: middle, half sizes, its three axes, its colour. */
const canopyBoxesOf = (p) => {
  const n = drawCanopy(p, out, 0, anchor, 0)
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

const rawStyleC = readFileSync(join(here, 'sf', 'characters', 'style-c.chr'))
const styleC = parseCharacterPack(rawStyleC.buffer.slice(rawStyleC.byteOffset, rawStyleC.byteOffset + rawStyleC.byteLength))
const personHeight = styleC.bounds.heightCells

console.log('the canopy')
{
  const hung = { at: [0, 0, 0], yaw: 0, seed: 7 }
  const open = canopyBoxesOf({ ...hung, canopy: 1 })
  const feet = 0, head = personHeight
  const over = open.filter((b) => lowest(b) > head + 6)
  const top = Math.max(...over.map(highest)), skirt = Math.min(...over.map(lowest))
  const wide = Math.max(...over.map((b) => Math.abs(b.mid[0]) + Math.abs(b.c0[0]) * b.half[0] + Math.abs(b.c2[0]) * b.half[2]))
  // A line: a long thin box that reaches from under the dome down to the hands.
  const lines = open.filter((b) => b.half[0] < 0.15 && b.half[2] < 0.15 && b.half[1] > 4 && lowest(b) < head + 6)
  check(open.length >= 40, `a canopy draws a dome of panels, its seams and lines (${open.length} boxes)`)
  check(top - skirt >= 10, `it is a dome: ${(top - skirt).toFixed(1)} cells from skirt to crown (the disc was 8)`)
  check(wide >= 15 && wide <= 20, `it is ${(2 * wide / 10).toFixed(1)} m across, big enough to hang from and small enough to leave a phone's controls clear`)
  check(lines.length >= 8, `it hangs on ${lines.length} lines (the disc had 2 straight down)`)
  check(skirt - feet > 25, `its skirt is ${((skirt - feet) / 10).toFixed(1)} m over the feet`)
}

console.log('grass beside a person')
{
  const height = personHeight, shin = height * 0.28
  // What the shaders grow, read from their own source: a blade is its base times its seed's share (at most
  // 0.52 + 0.78 + 0.25) times the meadow's noise (at most its two numbers summed); a flower the tallest of its kinds
  // times its seed's share (at most its two numbers summed).
  const source = readFileSync(join(here, 'page', 'grass.ts'), 'utf8')
  const value = (text) => text === '${BLADE_BASE.toFixed(2)}' ? grass.BLADE_BASE : Number(text)
  const blade = /let gH = (\$\{BLADE_BASE\.toFixed\(2\)\}|[\d.]+) \* \(0\.52 \+ 0\.78 \* seed\.w \* seed\.w \+ 0\.25 \* seed\.z\) \* grow \* gKeep \* hNoise;/.exec(source)
  const noise = /let hNoise = ([\d.]+) \+ ([\d.]+) \* gNoise2\(/.exec(source)
  const tallest = blade && noise ? value(blade[1]) * 1.55 * (Number(noise[1]) + Number(noise[2])) : NaN
  check(tallest <= shin, `the tallest blade the shader grows is ${(tallest / 10).toFixed(2)} m, under the shin of a person ${(height / 10).toFixed(2)} m tall (${(shin / 10).toFixed(2)} m)`)
  check(Math.abs(tallest - (grass.BLADE_TALLEST ?? NaN)) < 1e-6, `grass.ts says so (BLADE_TALLEST ${grass.BLADE_TALLEST})`)
  const kinds = Math.max(...[...source.matchAll(/let baseTall = (?:select\(|array<f32, 5>\()([^;]+);/g)].flatMap((m) => m[1].match(/\d+\.\d+/g) ?? []).map(Number).filter((v) => v > 1))
  const flowers = [...source.matchAll(/let fTall = baseTall(?: \* ([\d.]+))? \* \(([\d.]+) \+ ([\d.]+) \* seed\.z\) \* fThere;/g)].map((m) => kinds * Number(m[1] ?? 1) * (Number(m[2]) + Number(m[3])))
  check(flowers.length === 2 && flowers.every((f) => f <= shin), `the tallest flower stem and head grow to ${flowers.map((f) => (f / 10).toFixed(2)).join(' and ')} m`)
  check(flowers.every((f) => Math.abs(f - (grass.FLOWER_TALLEST ?? NaN)) < 1e-6), `grass.ts says so (FLOWER_TALLEST ${grass.FLOWER_TALLEST})`)
}

if (failures.length) { console.log(`\nworld-art: ${failures.length} failed`); process.exit(1) }
console.log('\nworld-art: ok')
