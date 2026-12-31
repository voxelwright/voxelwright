// Clapboards are laid on the paint a house's boards have, and on no other painted wood (#2580). They were laid on all of
// it, so sills, casings, cornices and the posts of shops were striped like the wall round them.
//
//   node engine/test/wall-trim.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { HOUSE_SURFACE } from '../page/house-surface.ts'
import { WALL_PACK_WGSL, WALL_SURFACE } from '../page/wall-surface.ts'

let n = 0
const ok = (what, fn) => { fn(); n++; console.log(`ok - ${what}`) }

// The shader's own words, run here: these few functions are plain enough to read as JavaScript.
const js = ['wallPlain', 'wallShade', 'wallIndoor', 'isTrim'].map((name) => {
  const found = new RegExp(`fn ${name}\\(([^)]*)\\) -> \\w+ \\{([\\s\\S]*?)\\n\\}`).exec(WALL_PACK_WGSL)
  assert.ok(found, `the page has no ${name}`)
  return `function ${name}(${found[1].replace(/: \w+/g, '')}) {${found[2].replace(/\b(0x[0-9a-f]+|\d+)u\b/g, '$1')}}`
}).join('\n')
const { wallPlain, wallShade, wallIndoor, isTrim } = new Function('u32', 'f32', 'select', 'vec2f',
  `${js}; return { wallPlain, wallShade, wallIndoor, isTrim }`)(Math.trunc, Number, (no, yes, when) => when ? yes : no, (x, y = x) => [x, y])
const pack = (turn, ambient, sun, indoor = 0) => 1 + turn + (ambient << 12) + (sun << 17) + (indoor << 23)

ok('trim is told from a wall under a belt, and stands in no shade of one', () => {
  for (const turn of [0, 1777, 4095]) {
    assert.equal(wallPlain(pack(turn, 0, 63)), true)
    assert.deepEqual(wallShade(pack(turn, 0, 63)), [1, 1])
    assert.equal(wallIndoor(pack(turn, 0, 63)), false)
    // The darkest a belt leaves: 1 - 0.62 of the ambient.
    for (let ambient = Math.round(0.38 * 31); ambient <= 31; ambient++) assert.equal(wallPlain(pack(turn, ambient, 9)), false)
  }
  assert.equal(wallPlain(0), false)
  assert.equal(wallPlain(-7), false)
})

ok('wood is trim where its paint is not that of the boards its house names', () => {
  const trim = (paint, boards, stuff = 10) => isTrim(paint << 8 | stuff, boards)
  assert.equal(trim(40, 40), false, 'its own boards')
  assert.equal(trim(17, 40), true, 'a casing')
  assert.equal(trim(17, 255), true, 'a shop front in a wall of brick')
  assert.equal(trim(17, 0), false, 'a wall that tells nothing')
  assert.equal(trim(0, 40), false, 'bare wood')
  assert.equal(trim(17, 40, 8), false, 'brick')
})

ok('a face is asked both where a wall was told for it and where only the grid of its house was', () => {
  assert.match(WALL_SURFACE, /let told = u32\(roadField\[won \+ 9u\]\);\s+let planed = isTrim\(kind, \(told >> 11u\) & 255u\);/)
  assert.match(HOUSE_SURFACE, /select\(31u, 0u, isTrim\(kind, u32\(roadField\[k \+ 11u\]\)\)\) << 12u/)
})

ok('trim is painted plain', () => {
  const shade = readFileSync(new URL('../page/march-shade/surface.ts', import.meta.url), 'utf8')
  assert.match(shade, /let trim = quarterCell \|\| wallPlain\(roadMeta\);\s*if \(!HAS_OPAQUE \|\| trim \|\|/)
})

console.log(`wall-trim: ${n} passed`)
