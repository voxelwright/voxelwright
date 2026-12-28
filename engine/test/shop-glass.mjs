// A shop's pane is clear glass wherever a ray meets it (#2580). Its cells carry the bit that on steel means polish, to be
// told from house windows by. The pass that finds what a ray hits left it out of "polished"; the pass that shades did not,
// so past 30 m, where rays stopped at such a pane, every shop in the city was a white mirror of the sky's foot.
//
//   node engine/test/shop-glass.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DISPLAY_PANE } from '../page/storefront-layout.ts'
import { glassClassWgsl } from '../page/march-trace/core.ts'

let n = 0
const ok = (what, fn) => { fn(); n++; console.log(`ok - ${what}`) }

// The shader's own sorting of glass, run here: the functions are plain enough to read as JavaScript.
const js = glassClassWgsl(true)
  .replace(/fn (\w+)\((\w+): u32\) -> \w+ \{/g, 'function $1($2) {')
  .replace(/(\d)u\b/g, '$1')
  .replace(/\bselect\(([^,]+), ([^,]+), (.+)\); \}/g, '(($3) ? ($2) : ($1)); }')
  .replace(/ (!=|==) /g, ' $1 ')
const { displayPane, glassFar, windowGlass, glassStock } = new Function(`${js}; return { displayPane, glassFar, windowGlass, glassStock }`)()
const WINDOW = (248 << 8) | 11, CUT = 64

ok('the shader knows a shop pane from a house window and from stock glass', () => {
  assert.equal(displayPane(DISPLAY_PANE), true)
  assert.equal(displayPane(WINDOW), false)
  assert.equal(windowGlass(DISPLAY_PANE), true)
  assert.equal(glassStock(DISPLAY_PANE), false)
})

ok('a shop is looked into from as far off as a house', () => {
  assert.equal(glassFar(DISPLAY_PANE), glassFar(WINDOW | CUT))
  assert.ok(glassFar(DISPLAY_PANE) < glassFar(WINDOW))
})

ok('no pass that mirrors polish takes a shop pane for polished', () => {
  let found = 0
  for (const file of ['march-trace/vis.ts', 'march-shade/finish.ts']) {
    const text = readFileSync(new URL(`../page/${file}`, import.meta.url), 'utf8')
    for (const [line] of text.matchAll(/let polished = .*\(hit\.kind & 128u\) != 0u.*;/g)) {
      found++
      assert.match(line, /!displayPane\(hit\.kind\)/, `${file}: ${line}`)
    }
  }
  assert.ok(found >= 2, `${found} places tell polish`)
})

console.log(`shop-glass: ${n} passed`)
