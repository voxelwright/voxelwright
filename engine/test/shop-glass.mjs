// A shop's pane is clear glass wherever a ray meets it (#2580, #3212). Its cells carry the bit that on steel means polish, to be
// told from house windows by, and generated house storefronts also carry bit 64 (quarter-cell FINE). Every pass that checks
// displayPane or polished must recognise both whole-cell DISPLAY_PANE and quarter-cell DISPLAY_PANE | 64 so ground-floor
// storefront windows stay transmissive into lit interiors instead of acting as opaque mirrors.
//
//   node engine/test/shop-glass.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DISPLAY_PANE } from '../page/storefront-layout.ts'
import { glassClassWgsl, marchTraceCoreWgsl } from '../page/march-trace/core.ts'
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
  const toJs = (src) => src
    .replace(/fn (\w+)\(([^)]*)\) -> \w+ \{/g, (_, name, params) =>
      `function ${name}(${params.split(',').map((p) => p.trim().split(':')[0]).join(', ')}) {`)
    .replace(/\bdot\(-rd, n\)/g, 'dotNegRdN(rd, n)')
    .replace(/\blet\b/g, 'const')
  const evalSashMirror = new Function(
    'displayPane', 'looks', 'clamp', 'min', 'select', 'dotNegRdN',
    `${toJs(glassMirrorSrc)}\n${toJs(sashMirrorSrc)}\nreturn sashMirror;`,
  )(
    displayPane,
    { material: { 11: { mirror: 0.85 } } },
    (x, lo, hi) => Math.min(Math.max(x, lo), hi),
    Math.min,
    (f, t, c) => (c ? t : f),
    (rd, n) => -(rd[0] * n[0] + rd[1] * n[1] + rd[2] * n[2]),
  )
  // At oblique street viewing angles (cosTheta = 0.15), ordinary glass exceeds vis.ts's 0.33 cutoff while storefront glass stays <= 0.12.
  const grazingRd = [Math.sqrt(1 - 0.15 * 0.15), 0, -0.15]
  const normal = [0, 0, 1]
  assert.ok(evalSashMirror(WINDOW | CUT, grazingRd, normal) > 0.33, 'ordinary glass turns reflective at grazing angles')
  assert.ok(evalSashMirror(DISPLAY_PANE, grazingRd, normal) <= 0.12, 'whole-cell storefront glass stays transmissive at grazing angles')
  assert.ok(evalSashMirror(DISPLAY_PANE | CUT, grazingRd, normal) <= 0.12, 'quarter-cell storefront glass stays transmissive at grazing angles (#3212)')
})

ok('fine foliage bricks behind storefront glass bypass whole-cell foliage warp and never inherit a stale pane hitLeaf', () => {
  const wgsl = marchTraceCoreWgsl(
    { stride: 512, options: { grid: [8, 4, 8], fine: 0, bricks: true, fineSun: false, surveyedWalls: true } },
    { TRIES: 16, HANDOVER: '', EDITED: () => '' },
    true,
    false,
    true,
    true,
  )
  const candMatch = wgsl.match(/let foliageCand = ([^;]+);/)
  assert.ok(candMatch, 'march() must define foliageCand when wind foliage is enabled')
  const evalCand = new Function('info', `
    const L = 0, through = false, plain = false, g = { flags: 0 }, windU = { foliageParams: { x: 1.0, y: 750.0 } }, t = 50.0, width = 0.5;
    return ${candMatch[1].replace(/0x([0-9a-fA-F]+)u\b/g, '0x$1').replace(/(\d)u\b/g, '$1').replaceAll('==', '===')};
  `)
  const PAGED = 0x40000000, HAS_FINE = 0x20000000, POLISHED = 128, LEAVES = 13
  assert.equal(evalCand(PAGED | LEAVES), true, 'whole-cell outdoor foliage brick still uses wind foliage warp')
  assert.equal(evalCand(PAGED | HAS_FINE | LEAVES), false, 'quarter-cell fine plant brick (HAS_FINE) must bypass whole-cell traceFoliageBrick so finerOn refines its leaves (#3212)')
  assert.equal(evalCand(PAGED | POLISHED | LEAVES), false, 'cloth awning brick (LEAVES | POLISHED) must bypass wind foliage warp')

  const marchStart = wgsl.indexOf('fn march(')
  const loopStart = wgsl.indexOf('for (var i = 0u; i < most; i++)', marchStart)
  assert.ok(marchStart >= 0 && loopStart > marchStart, 'found march() loop')
  assert.match(wgsl.slice(marchStart, loopStart), /\bhitLeaf = 0u;/, 'march() must clear hitLeaf on entry so a glass leg never leaks hitLeaf into a subsequent leg (#3212)')
  const fhBlock = wgsl.match(/if \(fh\.hit\) \{[\s\S]*?return hit;/)?.[0]
  assert.ok(fhBlock, 'found traceFoliageBrick early-return block')
  assert.match(fhBlock, /\bhitLeaf = /, 'traceFoliageBrick early return must update hitLeaf')
})

console.log(`shop-glass: ${n} passed`)
