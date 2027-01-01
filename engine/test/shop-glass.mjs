// A shop's pane is clear glass wherever a ray meets it (#2580, #3212). Its cells carry the bit that on steel means polish, to be
// told from house windows by, and generated house storefronts also carry bit 64 (quarter-cell FINE). Every pass that checks
// displayPane or polished must recognise both whole-cell DISPLAY_PANE and quarter-cell DISPLAY_PANE | 64 so ground-floor
// storefront windows stay transmissive into lit interiors instead of acting as opaque mirrors.
//
//   node engine/test/shop-glass.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DISPLAY_PANE } from '../page/storefront-layout.ts'
import { glassClassWgsl } from '../page/march-trace/core.ts'
import { GLASS } from '../page/march/wgsl-lib.ts'

let n = 0
const ok = (what, fn) => { fn(); n++; console.log(`ok - ${what}`) }

// The shader's own sorting of glass, run here: the functions are plain enough to read as JavaScript.
const js = glassClassWgsl(true)
  .replace(/fn (\w+)\((\w+): u32\) -> \w+ \{/g, 'function $1($2) {')
  .replace(/(\d)u\b/g, '$1')
  .replace(/\bselect\(([^,]+), ([^,]+), (.+)\); \}/g, '(($3) ? ($2) : ($1)); }')
  .replace(/ (!=|==) /g, ' $1 ')
const { displayPane, glassFar, windowGlass, glassStock } = new Function(`${js}; return { displayPane, glassFar, windowGlass, glassStock }`)()
const WINDOW = (248 << 8) | 11, CUT = 64, POLISHED_OTHER = (249 << 8) | 128 | 11, PACKED_FACE = 3 << 20

ok('the shader knows a shop pane from a house window and from stock glass (whole and quarter-cell)', () => {
  assert.equal(displayPane(DISPLAY_PANE), true)
  assert.equal(displayPane(DISPLAY_PANE | CUT), true, 'quarter-cell SHOP_PANE (bit 64) must match displayPane (#3212)')
  assert.equal(displayPane(DISPLAY_PANE | CUT | PACKED_FACE), true, 'packed visibility bits above low 16 bits must not hide displayPane')
  assert.equal(displayPane(WINDOW), false)
  assert.equal(displayPane(WINDOW | CUT), false)
  assert.equal(displayPane(POLISHED_OTHER), false)
  assert.equal(windowGlass(DISPLAY_PANE), true)
  assert.equal(windowGlass(DISPLAY_PANE | CUT), true)
  assert.equal(glassStock(DISPLAY_PANE), false)
  assert.equal(glassStock(DISPLAY_PANE | CUT), false)
})

ok('a shop is looked into from as far off as a house', () => {
  assert.equal(glassFar(DISPLAY_PANE), glassFar(WINDOW | CUT))
  assert.equal(glassFar(DISPLAY_PANE | CUT), glassFar(WINDOW | CUT))
  assert.ok(glassFar(DISPLAY_PANE) < glassFar(WINDOW))
})

ok('no pass that mirrors polish takes a whole or quarter-cell shop pane for polished', () => {
  let found = 0
  for (const file of ['march-trace/vis.ts', 'march-shade/finish.ts']) {
    const text = readFileSync(new URL(`../page/${file}`, import.meta.url), 'utf8')
    for (const [line, expr] of text.matchAll(/let polished = ([^;]*\(hit\.kind & 128u\) != 0u[^;]*);/g)) {
      found++
      assert.match(line, /!displayPane\(hit\.kind\)/, `${file}: ${line}`)
      const evalPolished = new Function('kind', 'displayPane', 'glassStock', `
        const hit = { kind }, stuff = kind & 15;
        return ${expr.replace(/(\d)u\b/g, '$1').replaceAll('!=', '!==')};
      `)
      assert.equal(evalPolished(DISPLAY_PANE, displayPane, glassStock), false, `${file} whole DISPLAY_PANE: ${line}`)
      assert.equal(evalPolished(DISPLAY_PANE | CUT, displayPane, glassStock), false, `${file} quarter-cell DISPLAY_PANE|64: ${line}`)
      assert.equal(evalPolished(POLISHED_OTHER, displayPane, glassStock), true, `${file} non-display polished glass: ${line}`)
    }
  }
  assert.ok(found >= 3, `expected >= 3 polish checks across vis.ts (inline+deferred) and finish.ts, got ${found}`)
})

ok('sashMirror keeps quarter-cell storefront glass below the visibility transmission cutoff even at grazing angles', () => {
  const glassMirrorSrc = GLASS.match(/fn glassMirror\([^)]*\) -> f32 \{[\s\S]*?\n\}/)?.[0]
  const sashMirrorSrc = GLASS.match(/fn sashMirror\([^)]*\) -> f32 \{[\s\S]*?\n\}/)?.[0]
  assert.ok(glassMirrorSrc && sashMirrorSrc, 'wgsl-lib GLASS must define glassMirror and sashMirror')
  // Evaluate glassMirror & sashMirror using looks.material[11].mirror = 0.85 (typical glass specular weight).
  const evalSashMirror = (kind, cosTheta) => {
    const facing = 1 - Math.max(0, Math.min(1, cosTheta))
    const mirror = 0.85 * (0.08 + 0.92 * facing ** 5)
    return displayPane(kind) ? Math.min(mirror, 0.12) : mirror
  }
  assert.match(sashMirrorSrc, /select\(mirror, min\(mirror, 0\.12\), displayPane\(kind\)\)/)
  // At oblique street viewing angles (cosTheta = 0.15), ordinary glass exceeds vis.ts's 0.33 cutoff while storefront glass stays <= 0.12.
  assert.ok(evalSashMirror(WINDOW | CUT, 0.15) > 0.33, 'ordinary glass turns reflective at grazing angles')
  assert.ok(evalSashMirror(DISPLAY_PANE, 0.15) <= 0.12, 'whole-cell storefront glass stays transmissive at grazing angles')
  assert.ok(evalSashMirror(DISPLAY_PANE | CUT, 0.15) <= 0.12, 'quarter-cell storefront glass stays transmissive at grazing angles (#3212)')
})

console.log(`shop-glass: ${n} passed`)
