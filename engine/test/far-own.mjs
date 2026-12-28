// node test/far-own.mjs: a landmark's own far tile (#2325, sf/far/own.mjs, page/far-own.ts) is of the landmark that ships,
// holds its faces alone, stands where the landmark does, and takes the place of the release's faces of it.
//
// Before it, the bridge past 500 m was the release's: packed from an older bake, it stood in another colour before the new one.
import assert from 'node:assert/strict'
import { landmarksBin } from '../sf/landmarks.mjs'
import { ownFar as shipped } from '../sf/far/own.mjs'
import { readFaces } from '../sf/far/codec.mjs'
import { ownFar, withoutOwn } from '../page/far-own.ts'
import { farWhole } from '../page/far.ts'
import { place } from '../page/bay.ts'
import { loadLandmarksInto } from '../sf/landmarks.mjs'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { here } from './kit.mjs'

const made = shipped()
assert.ok(made.some((m) => m.entry.id === 900102), 'the Golden Gate Bridge ships its own far tile')
for (const { entry, bytes } of made) {
  assert.deepEqual(ownFar([entry]), [entry], 'the page takes what the build lists')
  assert.equal(bytes.length, entry.bytes)
  const { head, words } = readFaces(bytes)
  assert.equal(words.length / 5, head.sections.reduce((n, s) => n + s.count, 0))
  for (let f = 0; f < words.length / 5; f++) if (words[f * 5 + 4] !== entry.id) assert.fail(`face ${f} is ${words[f * 5 + 4]}'s, not ${entry.id}'s`)
  for (const s of head.sections) assert.equal(s.runs.reduce((n, r) => n + r.count, 0), s.count, 'every face is in a run')
  // The page looks for it by this box before it has any of it: by the 500 m its middle is in, whoever saw only an end of the
  // bridge from a cold start never fetched it.
  for (const a of [0, 1, 2]) assert.deepEqual([entry.lo[a], entry.hi[a]], [Math.min(...head.sections.map((s) => s.lo[a])), Math.max(...head.sections.map((s) => s.hi[a]))], 'its box is what its faces fill')
  assert.deepEqual(ownFar([{ ...entry, lo: undefined }]), [], 'and it is not taken without one')
}
{
  // The Golden Gate: tower to tower across the strait, its towers 227 m over the water, its deck and no underside.
  const { entry, bytes } = made.find((m) => m.entry.id === 900102), { head } = readFaces(bytes)
  const lo = [0, 1, 2].map((a) => Math.min(...head.sections.map((s) => s.lo[a]))), hi = [0, 1, 2].map((a) => Math.max(...head.sections.map((s) => s.hi[a])))
  const mid = place(37.8197555, -122.4785628)
  assert.ok(Math.hypot((lo[0] + hi[0]) / 2 - mid.x, (lo[2] + hi[2]) / 2 - mid.z) < 1500, 'it stands on the strait')
  assert.ok(Math.hypot(hi[0] - lo[0], hi[2] - lo[2]) > 27_000, `it is ${Math.hypot(hi[0] - lo[0], hi[2] - lo[2]) / 10} m long`)
  assert.ok(hi[1] >= 2270 && hi[1] < 2340, `its top is ${hi[1] / 10} m over the water`)
  assert.deepEqual(entry.tile, [Math.floor(mid.x / 5000), Math.floor(mid.z / 5000)])
  assert.ok(entry.hi[2] - entry.lo[2] > 25_000, `its box is ${(entry.hi[2] - entry.lo[2]) / 10} m long and not one tile of 500 m`)
  // Left to the cells a section at a time where the world was changed, so none is much longer than 200 m.
  for (const s of head.sections) assert.ok(Math.hypot(s.hi[0] - s.lo[0], s.hi[2] - s.lo[2]) < 3000, 'a section is short')
}
{
  // The tallest tower is whole from afar. The release drew its faces down to a size that grows with the distance, and the
  // glass between its sunshades is smaller than that: past 500 m the hills showed through a lattice of fins.
  const tower = made.find((m) => m.entry.id === 900101)
  assert.ok(tower, 'Salesforce Tower ships its own far tile')
  const { head, words } = readFaces(tower.bytes)
  for (const s of head.sections) for (const run of s.runs) assert.deepEqual([...new Set(run.lods)], [run.count], 'every face is drawn at every distance')
  for (const [axis, side] of [[1, 0], [1, 1], [2, 0], [2, 1]]) {
    // Rows of 80 cm, each covered from one end of the tower to the other by faces that look this way.
    const rows = new Map(), cell = head.sections[0].cell
    for (const s of head.sections) for (let f = s.start; f < s.start + s.count; f++) {
      const w0 = words[f * 5], w1 = words[f * 5 + 1], w2 = words[f * 5 + 2]
      if (((w2 >>> 10) & 3) !== axis || ((w2 >>> 12) & 1) !== side) continue
      const from = axis === 1 ? (w0 >>> 11) & 2047 : w0 & 2047, long = axis === 1 ? w2 & 1023 : w0 >>> 22
      for (let y = (w1 & 0xffff) / cell; y < (w1 >>> 16) / cell; y++) {
        if (!rows.has(y)) rows.set(y, new Set())
        for (let k = from; k < from + long; k++) rows.get(y).add(k)
      }
    }
    let least = 1
    for (let y = 20; y < 380; y++) { const row = [...(rows.get(y) ?? [])]; least = Math.min(least, row.length ? row.length / (Math.max(...row) - Math.min(...row) + 1) : 0) }
    assert.ok(least > 0.97, `side ${axis} ${side}: ${Math.round((1 - least) * 100)}% of a row is open to what is behind the tower`)
  }
  // Coated landmark far faces (#2580): Salesforce Tower ships on the coated hero layer (`farWhole === 5 >= 3`) so
  // `page/far.ts` shades its glass through the shared `farCoatMirror` path, while uncoated landmarks stay on `hero` (1).
  assert.equal(farWhole('hero-coated'), 5, 'farWhole maps hero-coated to 5')
  assert.equal(farWhole('hero'), 1, 'farWhole keeps uncoated hero at 1')
  assert.ok(head.sections.every((s) => s.layer === 'hero-coated'), `Salesforce Tower far sections must use hero-coated, got ${[...new Set(head.sections.map((s) => s.layer))].join(', ')}`)
  const gg = readFaces(made.find((m) => m.entry.id === 900102).bytes).head
  assert.ok(gg.sections.every((s) => s.layer === 'hero'), 'uncoated landmark (Golden Gate) keeps hero layer')
  const farSrc = readFileSync(join(here, 'page', 'far.ts'), 'utf8')
  const cullSrc = readFileSync(join(here, 'page', 'far-cull.ts'), 'utf8')
  assert.ok(farSrc.includes('let isHeroCoated = b.whole == 5u;') && farSrc.includes('isHeroCoated && style == 15u'),
    'page/far.ts routes coated landmark glass through the shared generated-tower glass reflection path')
  assert.ok(farSrc.includes('b.whole == 1u || b.whole == 5u') && farSrc.includes("s.layer === 'hero' || s.layer === 'hero-coated'"),
    'page/far.ts keeps 1-px growth and hero draw flag for coated landmarks')
  assert.ok(cullSrc.includes('whole == 1u || whole == 5u'), 'page/far-cull.ts keeps coated landmarks exempt from Hi-Z self-culling')
}
{
  // Coarse-cell integrity on rotated Salesforce Tower (#2580): at 40 cm, 80 cm and 1.6 m every exterior ring on the
  // crown and shaft is whole by height in the floor grid, with no interior plaster/concrete blotches or knocked-out steel.
  const core = (await WebAssembly.instantiate(readFileSync(join(here, 'page', 'core.wasm')), {})).instance.exports
  loadLandmarksInto(core, landmarksBin())
  const STEEL = 12, GLASS = 11
  for (const step of [8, 16]) {
    const s = step / 10
    const nu = Math.ceil(68 / s), ny = Math.ceil(327 / s), nw = Math.ceil(68 / s)
    const words = core.hero_faces(1, step, Math.round(-34 / s), 0, Math.round(-34 / s), nu, ny, nw)
    const two = new Uint32Array(core.memory.buffer, core.hero_faces_at(), words).slice()
    // For each side (axis 0 = u-face, axis 2 = w-face; side 0 = low, side 1 = high), find the OUTERMOST face at each
    // (y, transverse) column — exactly what a camera outside the tower sees. Any hole in the skin exposes interior
    // plaster/concrete as the outermost face!
    const outer = new Map() // `${axis}:${side}:${y}:${trans}` -> { depth, mat }
    for (let i = 0; i < two.length; i += 2) {
      const a = two[i], b = two[i + 1]
      const axis = (b >> 8) & 3
      if (axis === 1) continue // skip horizontal tops/undersides
      const side = (b >> 10) & 1
      const y = (a >> 10) & 1023
      const yM = (y + 0.5) * s
      if (yM < 20 || yM > 322) continue
      const x = a & 1023, z = (a >> 20) & 1023, len = b & 255
      const mat = (b >>> 16) & 15
      const depth = axis === 0 ? (side ? x : -x) : (side ? z : -z)
      const t0 = axis === 0 ? z : x
      for (let t = t0; t < t0 + len; t++) {
        const key = `${axis}:${side}:${y}:${t}`
        const prev = outer.get(key)
        if (!prev || depth > prev.depth) outer.set(key, { depth, mat, y })
      }
    }
    const outerRows = new Map()
    for (const { mat, y } of outer.values()) {
      if (!outerRows.has(y)) outerRows.set(y, new Set())
      outerRows.get(y).add(mat)
    }
    let mixedCrown = 0, badMat = 0, crownSteel = 0, crownTotal = 0, shaftSteel = 0, shaftTotal = 0
    for (const [y, mats] of outerRows) {
      const yM = (y + 0.5) * s
      for (const m of mats) if (m !== STEEL && m !== GLASS) badMat++
      if (yM >= 282 && yM <= 322) {
        crownTotal++
        if (mats.size !== 1) mixedCrown++
        if (mats.has(STEEL)) crownSteel++
      } else if (yM >= 60 && yM <= 274) {
        shaftTotal++
        if (step === 16 && mats.size !== 1) mixedCrown++
        if (mats.has(STEEL)) shaftSteel++
      }
    }
    assert.equal(badMat, 0, `step=${step}: exterior wall exposed non-steel/glass material (${badMat} rows)`)
    assert.equal(mixedCrown, 0, `step=${step}: mixed steel/glass within the same horizontal ring (${mixedCrown} rows)`)
    assert.ok(crownSteel / crownTotal >= 0.25 && crownSteel / crownTotal <= 0.50,
      `step=${step}: crown ring ratio ${(crownSteel / crownTotal).toFixed(2)} out of [0.25, 0.50]`)
    assert.ok(shaftSteel / shaftTotal >= 0.14 && shaftSteel / shaftTotal <= 0.45,
      `step=${step}: shaft floor-line ratio ${(shaftSteel / shaftTotal).toFixed(2)} out of [0.14, 0.45]`)
  }
}
{
  // A tile baked from another landmark is refused, not shipped.
  const other = new Uint8Array(landmarksBin()), view = new DataView(other.buffer, other.byteOffset, other.length)
  for (let i = 0, o = 16; i < view.getUint32(8, true); i++) {
    const long = view.getUint32(o, true)
    if (view.getUint32(o + 12, true) === 2) other[o + long - 8] ^= 1
    o += 4 + long
  }
  assert.throws(() => shipped(other), /not of the landmark that ships/)
}
{
  // The release's faces of it are left out; another landmark's, and the city's, stay.
  const words = new Uint32Array(4 * 5), section = (layer, start) => ({ layer, start, count: 1 })
  words[4] = 900102; words[9] = 900107; words[14] = 900102; words[19] = 900102
  const faces = new Uint8Array(words.buffer), all = [section('hero', 0), section('hero', 1), section('walls', 2), section('hero', 3)]
  assert.deepEqual(withoutOwn(all, faces, new Set([900102])).map((s) => s.start), [1, 2])
  assert.equal(withoutOwn(all, faces, new Set()), all)
}
assert.deepEqual(ownFar(undefined), [])
assert.deepEqual(ownFar([{ file: 'x' }, null]), [])
console.log(`${made.length} landmark's own far tile, ${made.map((m) => m.entry.bytes).join(', ')} bytes: ok`)
