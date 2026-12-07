// The asphalt look's WGSL as written (#810), without a GPU: its names are not ones WGSL reserves, its helpers carry the
// asph prefix so it can sit inside march-shade.ts, every function has one exit and no loop, the world's cells are wrapped
// in integers before any float sees them, its lattices divide the wrap (no seam), and its numbers stay in the look's
// ranges. test/wgsl-dawn-check.mjs compiles it in Chrome's WebGPU.
//
//   node engine/test/asphalt-look.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ASPHALT, ASPHALT_LOOK_WGSL, asphaltCrackFade } from '../page/asphalt-look.ts'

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

const code = ASPHALT_LOOK_WGSL.replace(/\/\/[^\n]*/g, '')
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
  const ks = [...look.matchAll(/asphNoise\((?:c|cw), (?:fr|fw), (\d+)u/g)].map((m) => Number(m[1]))
  assert.ok(ks.length >= 4, `lattices found (${ks})`)
  for (const k of ks) assert.ok(2 ** k <= ASPHALT.wrap + 1 && (ASPHALT.wrap + 1) % 2 ** k === 0, `lattice 2^${k} divides ${ASPHALT.wrap + 1}`)
})

test("the look's numbers stay in their ranges, and cracks fade in by footprint", () => {
  assert.ok(ASPHALT.polishedRough >= 0.55 && ASPHALT.unpolishedRough <= 0.90 && ASPHALT.polishedRough < ASPHALT.unpolishedRough, 'dry wear 0.55..0.90, velvety satin without ice blowout')
  assert.ok(ASPHALT.crackDarkMin >= 0.44 && ASPHALT.crackDarkMax <= 0.72 && ASPHALT.crackDarkMin < ASPHALT.crackDarkMax, 'cracks darken to 0.44..0.72')
  assert.ok(ASPHALT.crackRough >= 0.9 && ASPHALT.crackRough <= 1, 'cracks are rough')
  assert.ok(ASPHALT.crackTilt > 0 && ASPHALT.crackTilt <= 0.06, 'crack tilt subtle (<= 0.06)')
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
