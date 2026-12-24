// The asphalt look's WGSL as written (#810), without a GPU: its names are not ones WGSL reserves, its helpers carry the
// asph prefix so it can sit inside march-shade.ts, every function has one exit and no loop, the world's cells are wrapped
// in integers before any float sees them, its lattices divide the wrap (no seam), its numbers stay in the look's ranges,
// and its crack field forms zero closed topological loops across a 256x256 San Francisco road tile. Style C's value step
// (#1082) is checked the same way: the two builds differ by one constant, the WGSL is run against its CPU mirror, and
// the step cleans the bake's per-cell speckle, settles the road inside worn asphalt's albedo, keeps paint, stays
// monotone and darkens a soaked road. Style C's wet-night mirror (#1082 part 2, asphaltWetWgsl) is checked likewise: one
// constant apart from the previous look, an identity there, by day, dry and off asphalt; its scalar helpers run as
// JavaScript against their CPU mirrors; a reflection no brighter than the sky is dimmed and a light is not; and every
// place the wet roughness is worked out (march-shade's mirror, march-trace's classifier and tracer) goes through it.
// test/wgsl-dawn-check.mjs compiles the page's build in Chrome's WebGPU.
//
//   node engine/test/asphalt-look.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { ASPHALT, ASPHALT_LOOK_WGSL, ASPHALT_WET_WGSL, asphaltCrackFade, asphaltCrackMask, asphaltLookWgsl, asphaltLum, asphaltStyleScale, asphaltWetGain, asphaltWetNight, asphaltWetWgsl } from '../page/asphalt-look.ts'
import { palette } from '../page/palette.ts'
import { surfaceWgsl } from '../page/march-shade/surface.ts'
import { readVisualStyle } from '../page/style.ts'
import { readSource } from './lib/page-source.mjs'

// WGSL's keywords and reserved words (W3C WGSL, sections 15.1 and 15.2) and the few the skill says to avoid besides.
const RESERVED = new Set(`alias break case const const_assert continue continuing default diagnostic discard else enable
false fn for if let loop override requires return struct switch true var while NULL Self abstract active alignas alignof
as asm asm_fragment async attribute auto await become binding_array cast catch class co_await co_return co_yield
coherent column_major common compile compile_fragment concept const_cast consteval constexpr constinit crate debugger
decltype delete demote demote_to_helper do dynamic_cast enum explicit export extends extern external fallthrough filter
final finally friend from fxgroup get goto groupshared highp impl implements import inline instanceof interface layout
lowp macro macro_rules match mediump meta mod module move mut mutable namespace new nil noexcept noinline
nointerpolation non_coherent noncoherent noperspective null nullptr of operator package packoffset partition pass patch
pixelfragment precise precision premerge priv protected pub public readonly ref regardless register reinterpret_cast
require resource restrict self set shared sizeof smooth snorm static static_assert static_cast std subroutine super
target template this thread_local throw trait try type typedef typeid typename typeof union unless unorm unsafe unsized
use using varying virtual volatile wgsl where with writeonly yield half far sample`.split(/\s+/))

const strip = (w) => w.replace(/\/\/[^\n]*/g, '')
const code = strip(asphaltLookWgsl(true))
const plainCode = strip(asphaltLookWgsl(false))
/** Each function's name, parameters and body, by brace matching. */
const fns = [...code.matchAll(/fn\s+(\w+)\s*\(([^)]*)\)\s*->\s*\w+\s*\{/g)].map((m) => {
  let depth = 1, i = m.index + m[0].length
  for (; depth && i < code.length; i++) depth += code[i] === '{' ? 1 : code[i] === '}' ? -1 : 0
  return { name: m[1], params: m[2], body: code.slice(m.index + m[0].length, i - 1) }
})

test('the WGSL is whole: braces and brackets balance, nothing interpolated came out empty', () => {
  for (const [a, b] of [['{', '}'], ['(', ')'], ['[', ']']]) assert.equal(code.split(a).length, code.split(b).length, `${a} ${b} balance`)
  assert.doesNotMatch(ASPHALT_LOOK_WGSL, /undefined|NaN|\$\{/, 'every interpolation is a number')
  assert.ok(fns.some((f) => f.name === 'asphaltLook'), 'asphaltLook is defined')
  assert.match(code, /struct AsphaltLook\s*\{\s*albedo: vec3f,\s*n: vec3f,\s*rough: f32\s*\}/, 'AsphaltLook is { albedo, n, rough }')
  assert.match(code, /fn asphaltLook\(worldCell: vec3i, q: vec3f, n: vec3f, sharp: f32, wetness: f32, baseAlbedo: vec3f, baseRough: f32\) -> AsphaltLook/, "asphaltLook's signature is the one march-shade calls")
})

test('no declared name is one WGSL reserves, and every helper is asph-prefixed', () => {
  const names = [
    ...[...code.matchAll(/\b(?:let|var|const|override)\s+(\w+)/g)].map((m) => m[1]),
    ...fns.map((f) => f.name),
    ...fns.flatMap((f) => [...f.params.matchAll(/(\w+)\s*:/g)].map((m) => m[1])),
    ...[...code.matchAll(/struct\s+\w+\s*\{([^}]*)\}/g)].flatMap((m) => [...m[1].matchAll(/(\w+)\s*:/g)].map((n) => n[1])),
  ]
  assert.ok(names.length > 30, `found the names (${names.length})`)
  const bad = names.filter((n) => RESERVED.has(n))
  assert.deepEqual(bad, [], `reserved names: ${bad.join(', ')}`)
  const unprefixed = fns.map((f) => f.name).filter((n) => n !== 'asphaltLook' && !n.startsWith('asph'))
  assert.deepEqual(unprefixed, [], 'helpers are asph-prefixed')
  const structs = [...code.matchAll(/struct\s+(\w+)/g)].map((m) => m[1])
  assert.deepEqual(structs, ['AsphaltLook'], 'one struct')
  assert.doesNotMatch(code, /@group|@binding|var<(?:uniform|storage)/, 'no bindings: it can be dropped into any shader')
})

test('single exit, no loops', () => {
  for (const f of fns) assert.equal(f.body.match(/\breturn\b/g)?.length ?? 0, 1, `${f.name} has one return`)
  for (const f of fns) assert.ok(/\breturn\b[^;]*;\s*$/.test(f.body), `${f.name} returns at its end`)
  assert.doesNotMatch(code, /\b(?:for|while|loop)\b/, 'no loops')
  assert.doesNotMatch(code, /array<[^>]+>\s*\(/, 'no local arrays (dynamic indexing is a WebKit compile cliff)')
})

test("the world's cells are wrapped in integers before they become floats", () => {
  const look = fns.find((f) => f.name === 'asphaltLook').body
  const uses = [...look.matchAll(/worldCell[^;]*;/g)].map((m) => m[0])
  assert.equal(uses.length, 1, `worldCell is used once (${uses.join(' | ')})`)
  assert.match(uses[0], new RegExp(`^worldCell\\.xz \\+ vec2i\\(qi\\)\\) & vec2i\\(${ASPHALT.wrap}\\);$`), `and that use is the wrap: ${uses[0]}`)
  assert.doesNotMatch(look, /f32\(\s*worldCell|vec[23]f\(\s*worldCell/, 'no float of an unwrapped cell')
  assert.equal(ASPHALT.wrap & (ASPHALT.wrap + 1), 0, 'the wrap is a power of two less one')
  // Each noise lattice is 2^k cells: it divides the wrap only if 2^k <= wrap + 1.
  const ks = [
    ...[...code.matchAll(/asphNoise\(c,\s*fr,\s*(\d+)u/g)].map((m) => Number(m[1])),
    ...[...code.matchAll(/asphNoise1\(along,\s*frAlong,\s*lane,\s*(\d+)u/g)].map((m) => Number(m[1])),
  ]
  assert.ok(ks.length >= 6, `lattices found (${ks})`)
  for (const k of ks) assert.ok(2 ** k <= ASPHALT.wrap + 1 && (ASPHALT.wrap + 1) % 2 ** k === 0, `lattice 2^${k} divides ${ASPHALT.wrap + 1}`)
})

test("the look's numbers stay in their ranges, and cracks fade in by footprint", () => {
  assert.ok(ASPHALT.polishedRough >= 0.82 && ASPHALT.unpolishedRough <= 0.90 && ASPHALT.polishedRough < ASPHALT.unpolishedRough && (ASPHALT.unpolishedRough - ASPHALT.polishedRough) <= 0.04, 'dry wear stays in a narrow 0.82..0.90 band (spread <= 0.04) so grazing sun reads as dry velvety asphalt without damp mottling')
  assert.ok(ASPHALT.crackDarkMin >= 0.70 && ASPHALT.crackDarkMax <= 0.90 && ASPHALT.crackDarkMin < ASPHALT.crackDarkMax, 'cracks darken subtly to 0.70..0.90')
  assert.ok(ASPHALT.crackRough >= 0.9 && ASPHALT.crackRough <= 1, 'cracks are rough')
  assert.ok(ASPHALT.crackTilt > 0 && ASPHALT.crackTilt <= 0.05, 'crack tilt subtle hairline (<= 0.05)')
  assert.equal(asphaltCrackFade(0), 0)
  assert.equal(asphaltCrackFade(1.5), 0, 'no cracks while a cell is 1.5 px or less')
  assert.equal(asphaltCrackFade(5.5), 1, 'full cracks from 5.5 px')
  assert.equal(asphaltCrackFade(100), 1)
  let last = -1
  for (let s = 0; s <= 8; s += 0.25) { const v = asphaltCrackFade(s); assert.ok(v >= last, `monotone at ${s}`); last = v }
  for (const v of [ASPHALT.polishedRough, ASPHALT.unpolishedRough, ASPHALT.crackDarkMin, ASPHALT.crackDarkMax, ASPHALT.crackRough, ASPHALT.crackTilt, ASPHALT.crackFadeFrom, ASPHALT.crackFadeSpan]) {
    assert.ok(code.includes(v.toFixed(4)), `${v} is written into the WGSL`)
  }
  assert.match(code, /if \(n\.y > 0\.5\)/, 'only what faces up is changed')
})

/** Counts interior non-crack regions enclosed by crack pixels (closed loops / O-rings) on an N×N grid. */
function countClosedLoops(mask, N) {
  const visited = new Uint8Array(N * N)
  const queue = new Int32Array(N * N)
  let head = 0, tail = 0
  const push = (idx) => {
    if (!visited[idx] && !mask[idx]) { visited[idx] = 1; queue[tail++] = idx }
  }
  for (let i = 0; i < N; i++) {
    push(i); push((N - 1) * N + i); push(i * N); push(i * N + (N - 1))
  }
  while (head < tail) {
    const cur = queue[head++]
    const x = cur % N, y = (cur - x) / N
    if (x > 0) push(cur - 1)
    if (x + 1 < N) push(cur + 1)
    if (y > 0) push(cur - N)
    if (y + 1 < N) push(cur + N)
  }
  let enclosedRegions = 0
  for (let i = 0; i < N * N; i++) {
    if (!visited[i] && !mask[i]) {
      enclosedRegions++
      head = 0; tail = 0
      push(i)
      while (head < tail) {
        const cur = queue[head++]
        const x = cur % N, y = (cur - x) / N
        if (x > 0) push(cur - 1)
        if (x + 1 < N) push(cur + 1)
        if (y > 0) push(cur - N)
        if (y + 1 < N) push(cur + N)
      }
    }
  }
  return enclosedRegions
}

test('crack field produces sparse sharp fissures with zero closed contour loops on a 25.6 m SF road tile', () => {
  // Sample at half-cell (5 cm) resolution across a 25.6 m x 25.6 m tile at real SF coordinates (x=516000, z=664000).
  const N = 256
  const mask = new Uint8Array(N * N)
  let hitCount = 0
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const m = asphaltCrackMask(516000 + (x >> 1), 664000 + (y >> 1), (x & 1) * 0.5 + 0.25, (y & 1) * 0.5 + 0.25)
      if (m >= 0.20) { mask[y * N + x] = 1; hitCount++ }
    }
  }
  const coverage = hitCount / (N * N)
  assert.ok(coverage > 0.0001 && coverage < 0.015, `sparse hairline crack coverage ${(coverage * 100).toFixed(2)}% in (0.01%, 1.5%)`)
  const loops = countClosedLoops(mask, N)
  assert.equal(loops, 0, `zero closed crack loops/rings (found ${loops})`)
  // Verify cracks remain hairline-thin (never widen into thick dark smudges on bends).
  let maxCrossWidth = 0
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      if (!mask[y * N + x]) continue
      let rx = 1, rz = 1
      for (let i = x - 1; i >= 0 && mask[y * N + i]; i--) rx++
      for (let i = x + 1; i < N && mask[y * N + i]; i++) rx++
      for (let j = y - 1; j >= 0 && mask[j * N + x]; j--) rz++
      for (let j = y + 1; j < N && mask[j * N + x]; j++) rz++
      const cross = Math.min(rx, rz)
      if (cross > maxCrossWidth) maxCrossWidth = cross
    }
  }
  assert.ok(maxCrossWidth <= 2, `hairline crack cross-section <= 2 half-cells / 10 cm everywhere (got ${maxCrossWidth})`)
  assert.match(code, /let paintSoft = 1\.0 - smoothstep\(0\.22, 0\.42, lumBase\);/, 'cracks are fully suppressed over painted road markings')
  // Sanity-check the detector itself: a synthetic closed ring must be caught (loops === 1).
  const synth = new Uint8Array(64 * 64)
  for (let i = 20; i <= 40; i++) { synth[20 * 64 + i] = 1; synth[40 * 64 + i] = 1; synth[i * 64 + 20] = 1; synth[i * 64 + 40] = 1 }
  assert.equal(countClosedLoops(synth, 64), 1, 'loop detector catches a synthetic closed ring')
})

test('march-shade does not micro-bevel asphalt carriageway terraces (prevents bright stepped-seam glints & crosswalk creases)', () => {
  const marchShade = readSource(new URL('../page/march-shade.ts', import.meta.url), 'utf8')
  const m = marchShade.match(/let\s+canBevel\s*=\s*([^;]+);/)
  assert.ok(m, 'canBevel definition found in march-shade.ts')
  assert.doesNotMatch(m[1], /\bstuff\s*==\s*6u\b/, `asphalt road (stuff == 6u) must not be micro-beveled: ${m[0]}`)
})

test('Style C is one constant: the launch shader has the branch switched on', () => {
  assert.equal(ASPHALT_LOOK_WGSL, asphaltLookWgsl(true))
  assert.match(plainCode, /const asphStyleC: bool = false;/)
  assert.match(code, /const asphStyleC: bool = true;/)
  const a = plainCode.split('\n'), b = code.split('\n')
  assert.equal(a.length, b.length, 'same lines')
  const diff = a.map((l, i) => [l, b[i]]).filter(([x, y]) => x !== y)
  assert.deepEqual(diff, [['const asphStyleC: bool = false;', 'const asphStyleC: bool = true;']], 'only the switch differs')
  const look = fns.find((f) => f.name === 'asphaltLook').body
  assert.match(look, /if \(asphStyleC\) \{ base = baseAlbedo \* asphStyleScale\(lumBase, wetness, up, sharp\); \}/, 'the style scales the albedo only')
  assert.doesNotMatch(look, /asphStyleC[^\n]*(?:rough|tilt|res\.n)/, 'roughness and the normal do not depend on the style')
})

/** asphStyleScale's WGSL body run as JavaScript, with WGSL's built-ins, so the GPU's numbers are checked, not a copy's. */
function wgslStyleScale() {
  const f = fns.find((x) => x.name === 'asphStyleScale')
  assert.ok(f, 'asphStyleScale is defined')
  const params = [...f.params.matchAll(/(\w+)\s*:/g)].map((m) => m[1])
  assert.deepEqual(params, ['lumIn', 'wetness', 'up', 'sharp'])
  const body = f.body.replace(/\blet\b/g, 'const')
  assert.doesNotMatch(body, /\b(?:vec\d|f32|u32|i32|select)\b/, 'scalar arithmetic only (what the mirror can run)')
  const lib = `const max = Math.max, abs = Math.abs, log2 = Math.log2, pow = Math.pow;
    const clamp = (x, a, b) => Math.min(Math.max(x, a), b);
    const mix = (a, b, t) => a * (1 - t) + b * t;
    const smoothstep = (e0, e1, x) => { const t = clamp((x - e0) / (e1 - e0), 0, 1); return t * t * (3 - 2 * t) };`
  return new Function(...params, lib + body)
}

const PIVOT = ASPHALT.stylePivot
const grey = (i) => { const p = palette(); return asphaltLum([p[i * 4], p[i * 4 + 1], p[i * 4 + 2]]) }

test("Style C's WGSL and its CPU mirror agree, and its numbers are written into the shader", () => {
  const gpu = wgslStyleScale()
  for (const r of [0.2, 0.5, 0.62, 0.7, 0.75, 0.9, 1, 1.1, 1.25, 1.4, 1.5, 1.7, 2, 4]) {
    for (const wet of [0, 0.03, 0.3, 0.6, 1]) {
      for (const up of [0, 0.5, 1]) {
        for (const sharp of [0.1, 1, 1.8, 3, 8]) {
          const l = r * PIVOT
          assert.ok(Math.abs(gpu(l, wet, up, sharp) - asphaltStyleScale(l, wet, up, sharp)) < 2e-4, `ratio ${r} wet ${wet} up ${up} sharp ${sharp}`)
        }
      }
    }
  }
  for (const v of [ASPHALT.stylePivot, ASPHALT.styleValue, ASPHALT.styleSpeckle, ASPHALT.styleSpeckleFrom, ASPHALT.styleSpeckleSpan, ASPHALT.styleBandIn, ASPHALT.styleBandOut, ASPHALT.styleWetDark]) {
    assert.ok(code.includes(v.toFixed(4)), `${v} is written into the WGSL`)
  }
})

test("Style C's pivot is the bake's measured road grey (bay/pack.rs MEASURED_ASPHALT, palette grey 9)", () => {
  const bay = readFileSync(new URL('../core/src/bay/pack.rs', import.meta.url), 'utf8')
  const m = bay.match(/const MEASURED_ASPHALT: u8 = (\d+);/)
  assert.ok(m, 'MEASURED_ASPHALT found in bay/pack.rs')
  const measured = grey(Number(m[1]))
  assert.ok(Math.abs(measured - PIVOT) / measured < 0.005, `pivot ${PIVOT} is grey ${m[1]}'s luminance ${measured.toFixed(4)}: if the bake's grey moves, move the pivot`)
})

test('Style C settles the bare road under the bake\'s grey, at plausible asphalt; paint keeps its value', () => {
  // The bake's grey 9 (0.135) is paler than Lagarde's worn asphalt (0.12; fresh is 0.04, rendering skill rule 11), and
  // the artbook's road sits a step under its pavement (W-01). How far under is the GPU pass's to tune (styleValue).
  for (const sharp of [0.2, 8]) {
    const road = PIVOT * asphaltStyleScale(PIVOT, 0, 1, sharp)
    assert.ok(road < PIVOT * 0.97 && road >= 0.04, `Style C road ${road.toFixed(4)} under the bake's ${PIVOT} and at least 0.04 (sharp ${sharp})`)
  }
  // White and pale-grey paint (greys 1..4) and anything a lane line brightens past the band keep their value, dry or wet.
  for (const i of [1, 2, 3, 4]) for (const wet of [0, 1]) assert.equal(asphaltStyleScale(grey(i), wet), 1, `grey ${i} wet ${wet} is paint`)
  assert.equal(asphaltStyleScale(PIVOT * 2 ** ASPHALT.styleBandOut, 1), 1, 'from the band out, nothing changes')
  // Off the road's top (up 0), nothing changes.
  for (const r of [0.5, 1, 1.3]) assert.equal(asphaltStyleScale(PIVOT * r, 1, 0), 1)
})

test("Style C cleans paint()'s per-cell speckle on the road to well under half its spread", () => {
  // The bake's grey under march.ts paint()'s asphalt terms: per-cell own (+-0.07), 40 cm blot (+-0.028), 1.6 m worn
  // (+-0.135) and 2.5 cm flecks (+-0.045, +0.12 on one in 25): about +-25% around the measured grey.
  let s = 12345
  const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296)
  const before = [], after = []
  for (let i = 0; i < 20000; i++) {
    const speck = rnd() - 0.5
    const v = 1 + ((rnd() - 0.5) * 0.4 + (rnd() - 0.5) * 0.16) * 0.35 + (rnd() - 0.5) * 1.5 * 0.18 + speck * 0.09 + (speck > 0.46 ? 0.12 : 0)
    const l = PIVOT * Math.max(v, 0.2)
    before.push(l); after.push(l * asphaltStyleScale(l, 0, 1, 8))
  }
  const cov = (a) => { const m = a.reduce((x, y) => x + y) / a.length; return Math.sqrt(a.reduce((x, y) => x + (y - m) ** 2, 0) / a.length) / m }
  const [b, a] = [cov(before), cov(after)]
  assert.ok(b > 0.07, `the synthetic road is speckled like paint() (${b.toFixed(3)})`)
  assert.ok(a <= 0.45 * b, `speckle spread ${b.toFixed(3)} -> ${a.toFixed(3)} (at most 45% of it)`)
  assert.ok(a >= 0.25 * b, `some variation stays: a road is not a flat fill (${a.toFixed(3)})`)
  // Where a cell is under a pixel the step is the even value step alone: the spread is the bake's.
  const far = before.map((l) => l * asphaltStyleScale(l, 0, 1, 0.5))
  assert.ok(Math.abs(cov(far) - b) < 0.02 * b, `far off the spread is left to the footprint (${cov(far).toFixed(3)})`)
})

test("Style C's step keeps brightness order: a lighter pixel never comes out darker, dry or wet, near or far", () => {
  for (const sharp of [0.2, 1.5, 8]) {
    for (const wet of [0, 0.3, 1]) {
      let last = -1
      for (let r = 0.2; r <= 4; r *= 1.004) {
        const out = r * PIVOT * asphaltStyleScale(r * PIVOT, wet, 1, sharp)
        assert.ok(out >= last - 1e-9, `monotone at ratio ${r.toFixed(3)} wet ${wet} sharp ${sharp}`)
        last = out
      }
    }
  }
})

test('a lane line thinner than a pixel keeps its contrast over the road far off; near the eye its fringe hardens', () => {
  const p = palette()
  const road = (sharp) => PIVOT * asphaltStyleScale(PIVOT, 0, 1, sharp)
  for (const i of [2, 59]) { // marks.ts: white is palette 2, yellow 59
    const paint = asphaltLum([p[i * 4], p[i * 4 + 1], p[i * 4 + 2]])
    for (const c of [0.02, 0.05, 0.1, 0.2]) {
      const l = PIVOT + c * (paint - PIVOT)
      const before = l / PIVOT - 1
      const far = (l * asphaltStyleScale(l, 0, 1, 0.2)) / road(0.2) - 1
      assert.ok(far >= before - 1e-9, `palette ${i}, ${c * 100}% paint far off: +${(before * 100).toFixed(1)}% stays (+${(far * 100).toFixed(1)}%)`)
      const near = (l * asphaltStyleScale(l, 0, 1, 8)) / road(8) - 1
      assert.ok(near > 0, `palette ${i}, ${c * 100}% paint near: still brighter than the road (+${(near * 100).toFixed(1)}%)`)
    }
  }
})

test("a soaked road's bare asphalt darkens (porous binder), a dry or drizzled one does not", () => {
  for (const r of [0.6, 0.8, 1, 1.2]) {
    const dry = asphaltStyleScale(r * PIVOT, 0), soaked = asphaltStyleScale(r * PIVOT, 1)
    assert.ok(Math.abs(soaked / dry - ASPHALT.styleWetDark) < 1e-9, `ratio ${r}: soaked keeps ${ASPHALT.styleWetDark} of dry`)
    assert.equal(asphaltStyleScale(r * PIVOT, 0.05), dry, 'wetness up to 0.05 is dry')
  }
  assert.ok(ASPHALT.styleWetDark >= 0.6 && ASPHALT.styleWetDark <= 0.8, 'wet darkening stacks on the mirror path (26-42%): keep it moderate')
})

// ── Style C wet night (#1082 part 2) ──
const wetCode = strip(asphaltWetWgsl(true))
const wetPlain = strip(asphaltWetWgsl(false))
const wetFns = [...wetCode.matchAll(/fn\s+(\w+)\s*\(([^)]*)\)\s*->\s*\w+\s*\{/g)].map((m) => {
  let depth = 1, i = m.index + m[0].length
  for (; depth && i < wetCode.length; i++) depth += wetCode[i] === '{' ? 1 : wetCode[i] === '}' ? -1 : 0
  return { name: m[1], params: m[2], body: wetCode.slice(m.index + m[0].length, i - 1) }
})
/** A scalar wet helper's WGSL body run as JavaScript (asphWetStyleC and stuff as given). */
function wgslWet(name, styleC) {
  const f = wetFns.find((x) => x.name === name)
  assert.ok(f, `${name} is defined`)
  const params = [...f.params.matchAll(/(\w+)\s*:/g)].map((m) => m[1])
  const body = f.body.replace(/\blet\b/g, 'const').replace(/\bvar\b/g, 'let').replace(/(\d)u\b/g, '$1')
    .replace(/\basphWetStyleC\b/g, String(styleC)).replace(/==/g, '===')
  assert.doesNotMatch(body, /\b(?:vec\d|f32|u32|i32|select)\b/, `${name}: scalar arithmetic only`)
  const lib = `const max = Math.max, min = Math.min;
    const clamp = (x, a, b) => Math.min(Math.max(x, a), b);
    const mix = (a, b, t) => a * (1 - t) + b * t;
    const smoothstep = (e0, e1, x) => { const t = clamp((x - e0) / (e1 - e0), 0, 1); return t * t * (3 - 2 * t) };`
  return new Function(...params, lib + body)
}

test('Style C wet night is one constant: the launch shader differs from the previous look only by the switch', () => {
  assert.equal(ASPHALT_WET_WGSL, asphaltWetWgsl(true))
  const a = wetPlain.split('\n'), b = wetCode.split('\n')
  const diff = a.map((l, i) => [l, b[i]]).filter(([x, y]) => x !== y)
  assert.deepEqual(diff, [['const asphWetStyleC: bool = false;', 'const asphWetStyleC: bool = true;']], 'only the switch differs')
  assert.doesNotMatch(ASPHALT_WET_WGSL, /undefined|NaN|\$\{|@group|@binding|\bg\./, 'numbers only, no bindings (the caller passes g.day)')
  const unprefixed = wetFns.map((f) => f.name).filter((n) => !n.startsWith('asphWet'))
  assert.deepEqual(unprefixed, [], 'helpers are asphWet-prefixed')
})

test('Style C wet night: the WGSL runs as its CPU mirror, and is off with the style off, by day, dry or off asphalt', () => {
  const on = wgslWet('asphWetNight', true), off = wgslWet('asphWetNight', false)
  for (const stuff of [2, 6, 7]) for (const wet of [0, 0.3, 1]) for (const day of [0, 0.1, 0.25, 0.5, 1]) {
    assert.ok(Math.abs(on(stuff, wet, day) - asphaltWetNight(true, stuff, wet, day)) < 1e-9, `stuff ${stuff} wet ${wet} day ${day}`)
    assert.equal(off(stuff, wet, day), 0, 'style off: always 0')
    assert.equal(asphaltWetNight(false, stuff, wet, day), 0)
  }
  assert.equal(asphaltWetNight(true, 6, 0, 0), 0, 'dry road (clear night): nothing changes')
  assert.equal(asphaltWetNight(true, 6, 1, 0.5), 0, 'by day: nothing changes')
  assert.equal(asphaltWetNight(true, 7, 1, 0), 0, 'pavement: nothing changes')
  assert.equal(asphaltWetNight(true, 6, 1, 0), 1, 'soaked asphalt at night: all of it')
  const gain = wgslWet('asphWetGain', true)
  for (const pool of [0, 0.5, 1]) for (let r = 0; r <= 6; r += 0.05) assert.ok(Math.abs(gain(r, pool) - asphaltWetGain(r, pool)) < 1e-9, `gain at ${r.toFixed(2)}, pool ${pool}`)
  const rough = wgslWet('asphWetRough', true), lift = wgslWet('asphWetMirrorLift', true), own = wgslWet('asphWetOwn', true)
  for (const r of [0.045, 0.24, 0.84]) assert.equal(rough(r, 0), r, 'wn 0: roughness unchanged')
  for (const m of [0, 0.3, 1]) for (const p of [0, 0.5, 1]) assert.equal(own(m, p, 0), 1 - m, 'wn 0: the default mix(own, seen, m) share')
  for (const m of [0, 0.3, 0.9]) assert.equal(own(m, 1, 1), 1 - m, 'a puddle covers the road as before')
  assert.ok(own(0.4, 0, 1) > 1 - 0.4 && own(0.4, 0, 1) <= 1, 'between puddles the lamp sheens keep more, never more than all')
  assert.equal(lift(1, 0.3, 0), 0, 'wn 0: no mirror lift')
  for (const v of [ASPHALT.styleWetSky, ASPHALT.styleWetLit, ASPHALT.styleWetLitFrom, ASPHALT.styleWetLitTo, ASPHALT.styleWetSat, ASPHALT.styleWetRough, ASPHALT.styleWetMirror, ASPHALT.styleWetOwnKeep, ASPHALT.styleWetNightFrom, ASPHALT.styleWetNightTo]) {
    assert.ok(ASPHALT_WET_WGSL.includes(v.toFixed(4)), `${v} is written into the shader`)
  }
})

test('Style C wet night: the mirror shows the lights, not the milky sky (C-01, NR-03)', () => {
  // A reflection as bright as the open overcast sky (or haze, or dimmer) is what lifted the soaked road to a flat
  // grey-brown: it keeps under two thirds (a third until #2591, when the storm sky itself became dark and blue), and all but
  // the whole of it in a pool, which is a sheet of water. One clearly brighter (a lamp, a neon sign, a lit window) keeps all of itself.
  // A sky miss is its own reference (ratio 1); the split pass's whitened reflected sky can still be ~1.3x the visible
  // sky where a traced hit compares against it, so the lit band starts clear of that.
  assert.ok(ASPHALT.styleWetLitFrom >= 1.45, 'the lit band starts clear of the reflected/visible sky mismatch')
  for (const r of [0, 0.5, 0.8, 1, 1.2, 1.45]) {
    assert.ok(asphaltWetGain(r) <= 0.65, `ratio ${r}: the sky's share ${asphaltWetGain(r).toFixed(3)} <= 0.65`)
    assert.ok(asphaltWetGain(r, 1) >= 0.9 && asphaltWetGain(r, 1) <= 1, `ratio ${r}: a pool shows the sky ${asphaltWetGain(r, 1).toFixed(3)}`)
  }
  for (const r of [ASPHALT.styleWetLitTo, 5, 20]) assert.equal(asphaltWetGain(r), 1, `ratio ${r}: a light keeps all of itself`)
  // Energy: no reflection comes out brighter than what it reflects, so a puddle never outshines the lamp in it.
  for (let r = 0; r <= 40; r += 0.05) assert.ok(Math.max(asphaltWetGain(r), asphaltWetGain(r, 1)) <= 1 + 1e-12, `gain at ${r.toFixed(2)} is at most 1`)
  // Brightness order is kept: a brighter reflection never comes out darker.
  let last = -1
  for (let r = 0; r <= 8; r += 0.01) { const out = r * asphaltWetGain(r); assert.ok(out >= last - 1e-12, `monotone at ${r.toFixed(2)}`); last = out }
  // The mirror is sharper and stronger than the previous wet road's (0.24 roughness and 0.24 mirror between puddles).
  assert.ok(ASPHALT.styleWetRough <= 0.2, 'sharper than the default wet road, with grit in it')
  assert.ok(ASPHALT.styleWetMirror > 0.24 && ASPHALT.styleWetMirror <= 0.6, 'between puddles: stronger, still not a puddle')
  // Clear night is a dry road: weather 0 means localWet 0, so the draft's clear-night road floor cannot move.
  assert.ok(ASPHALT.styleWetNightTo <= 0.5, 'by day the default wet road is kept')
})

test('the guide gives the wet-night shader values for each launch option', () => {
  const guide = readFileSync(new URL('../../guide/engine-page.md', import.meta.url), 'utf8')
  for (const [label, search] of [['Normal launch', ''], ['`?style=default`', '?style=default']]) {
    const on = readVisualStyle(search) === 'c'
    const weight = wgslWet('asphWetNight', on)(6, 1, 0) // fully wet asphalt at night
    const rough = wgslWet('asphWetRough', on)(0.24, weight)
    const mirror = 0.24 + wgslWet('asphWetMirrorLift', on)(1, 0, weight)
    const row = guide.split('\n').find(line => line.trimStart().startsWith(`| ${label} |`))
    assert.ok(row, `missing wet-road values for ${label}`)
    assert.deepEqual(row.split('|').slice(2, 4).map(Number), [rough, mirror], label)
  }
})

test('shade, reflection classification and tracing share one wet surface and GGX roughness', () => {
  const shade = strip(readSource(new URL('../page/march-shade.ts', import.meta.url)))
  const trace = strip(readSource(new URL('../page/march-trace.ts', import.meta.url)))
  const sky = strip(readSource(new URL('../page/march-trace/sky.ts', import.meta.url)))
  const refl = strip(readSource(new URL('../page/march-trace/refl.ts', import.meta.url)))
  for (const name of ['canWet', 'surfaceWet']) {
    const definition = new RegExp(`\\bfn\\s+${name}\\s*\\(`, 'g')
    assert.equal(sky.match(definition)?.length, 1, `${name} lives in sky.ts`)
    assert.equal((shade + trace).match(definition)?.length, 1, `one definition of ${name}`)
    const call = new RegExp(`\\b${name}\\s*\\(`)
    assert.match(shade, call)
    for (const fn of ['classifyPixel', 'cs_refl_trace']) {
      assert.match(refl.split(`fn ${fn}(`)[1].split('\n}')[0], call, `${fn} calls ${name}`)
    }
  }
  assert.match(sky, /asphWetRough\(fn_wet_roughness\(baseRough, pe\.damp, pe\.film, pe\.dampMargin, puddle\), night\)/)
  assert.match(sky, /export const WET_POOL_WGSL = SURFACE_WETNESS_WGSL/)
  assert.match(sky, /res\.rippleN = fn_wet_normal\(outN, puddle, ripVec\);/)
  assert.doesNotMatch(shade + refl, /\b(?:asphWetRough|puddleCover|evalWetPuddle)\(/)
  for (const src of [shade, refl]) assert.equal(src.match(/\$\{RAIN_PUDDLE_WGSL\}/g)?.length, 1)
  assert.match(shade, /\$\{ASPHALT_WET_WGSL\}/, 'march-shade includes the helpers')
  assert.match(trace, /\$\{ASPHALT_WET_WGSL\}/, 'march-trace includes the helpers')
  assert.match(shade, /seen = asphWetSeen\(seen, /, 'the composite shapes what the wet road mirrors')
  // Pool mirror floor stays grounded (~0.26 rather than 0.48) so pools don't read like opaque paint mirroring overhead walls (#2591/#2648).
  assert.ok(ASPHALT.styleWetPoolFloor <= 0.30 && ASPHALT.styleWetPoolFloor >= 0.20, `grounded pool mirror floor (${ASPHALT.styleWetPoolFloor})`)
  assert.ok(ASPHALT_WET_WGSL.includes(ASPHALT.styleWetPoolFloor.toFixed(4)), 'asphWetFace uses grounded pool mirror floor')
  // Fake blue wet-paving tint is gone; wet paving cools naturally by reflecting the dusk sky.
  const finishSrc = readFileSync(new URL('../page/march-shade/finish.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(finishSrc, /vec3f\(0\.58,\s*0\.66,\s*0\.80\)/, 'finish.ts must not apply fake blue wet-paving tint')
  // Car reflections share the exact pool evaluation helper from sky.ts (no duplicate crPuddleCover copy).
  const carReflSrc = readFileSync(new URL('../page/car-reflections.ts', import.meta.url), 'utf8')
  assert.match(carReflSrc, /\bWET_POOL_WGSL\b/, 'car-reflections.ts includes shared WET_POOL_WGSL')
  assert.match(carReflSrc, /\bwetPoolEval\(/, 'car-reflections.ts calls shared wetPoolEval')
  assert.doesNotMatch(carReflSrc, /\bfn\s+crPuddleCover\b/, 'car-reflections.ts has no duplicate crPuddleCover')
})

test('the primary road samples rain before marks and keeps stone glints without trails', () => {
  for (const surveyedWalls of [false, true]) for (const trails of [false, true]) {
    const src = strip(surfaceWgsl({ options: { surveyedWalls } }, trails))
    const body = src.slice(src.indexOf('fn surfaceOf(')).split('\n}')[0]
    assert.equal(body.match(/\breturn\b/g)?.length, 1, 'one exit for Metal')
    assert.equal(body.match(/\bsurfaceWater\(/g)?.length, 1)
    assert.equal(body.includes('finishRoad('), surveyedWalls)
    assert.equal(body.includes('evalGroundTrail('), trails)
    if (surveyedWalls) {
      assert.match(body, /primaryWater = surfaceWater\([\s\S]*marked\([\s\S]*finishRoad\([\s\S]*stoneGlint = skin.glint;/)
      assert.match(body, /var trailSparkle = stoneGlint;/)
      if (trails) assert.match(body, /trailSparkle \+= gt.sparkle;/)
    }
  }
})

test('lamp visibility uses the traced origin, sampled direction and first hit on both reflection paths', () => {
  for (const [file, trace] of [['march-shade', 'shadeTrace'], ['march-trace', 'reflTrace']]) {
    const src = readSource(new URL(`../page/${file}.ts`, import.meta.url), 'utf8')
    const calls = [...src.matchAll(/wetLampHeads\((\w+), (\w+), (\w+)\.t,/g)]
    assert.equal(calls.length, 1, file)
    const [[, origin, direction, hit]] = calls
    assert.ok(src.slice(0, calls[0].index).includes(`let ${hit} = ${trace}(${origin}, ${direction},`), file)
  }
})

test('every world compiles: what the passes use of the road without asking for its look is in the part they all include', () => {
  // march-shade.ts takes the look only where the walls are surveyed. `asphGrit` was declared there and read by every world, so
  // the march of any other place was invalid (#2591).
  const files = ['march-shade.ts', 'march-shade/finish.ts', 'march-shade/sun-sky.ts', 'march-shade/lit-primary.ts', 'march-shade/surface.ts', 'march-trace.ts', 'march-trace/sky.ts', 'march-trace/refl.ts', 'car-reflections.ts']
  const declared = new Set([...ASPHALT_WET_WGSL.matchAll(/(?:fn|const|var<private>) (asph\w+)/g)].map((m) => m[1]))
  assert.ok(declared.has('asphGrit') && declared.size > 6)
  for (const f of files) {
    const src = readFileSync(new URL(`../page/${f}`, import.meta.url), 'utf8')
    const own = new Set([...src.matchAll(/(?:let|var|fn|const) (asph\w+)/g)].map((m) => m[1]))
    for (const m of src.matchAll(/^.*\b(asph(?!alt)\w+).*$/gm)) if (!/surveyedWalls/.test(m[0])) for (const [name] of m[0].matchAll(/\basph(?!alt)\w+/g)) assert.ok(declared.has(name) || own.has(name), `${f} uses ${name}, which only a surveyed world has`)
  }
})

test('the wet road\'s grain is fine and quiet: a soaked road is not knitted cloth (#2591)', () => {
  // At four times the contrast and twice the size the owner saw no road in it. Both halves of the grain, read from the shader.
  const far = code.match(/let k = clamp\(log2\(max\(foot, 1e-3\) \* ([\d.]+)\), 0\.0, 7\.0\);/), sheen = code.match(/return mix\(([\d.]+) \+ ([\d.]+) \* smoothstep\([\d.]+, [\d.]+, n\), 1\.0,/)
  const near = code.match(/asphGrit = mix\(1\.0, min\(([\d.]+) \+ ([\d.]+) \* tone \* chip, ([\d.]+)\), gravelOn\);/)
  assert.ok(far && sheen && near, 'the far grain and the near stones are both found')
  assert.ok(Number(far[1]) * 0.25 <= 1, `a grain far off is no longer than a pixel's own reach along the road (${(Number(far[1]) * 0.25).toFixed(2)} of it)`)
  const [dark, light] = [Number(sheen[1]), Number(sheen[1]) + Number(sheen[2])]
  assert.ok(light / dark <= 2 && light / dark >= 1.3, `far off its light is at most twice its dark, and it is there at all (${(light / dark).toFixed(2)})`)
  assert.ok(Math.abs((light + dark) / 2 - 1) <= 0.05, 'it takes as much as it gives, so the road is no brighter for it')
  assert.ok(Number(near[3]) / Number(near[1]) <= 2.6, `and near by a stone is at most two and a half times the binder (${(near[3] / near[1]).toFixed(2)})`)
})
