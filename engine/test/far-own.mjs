// node test/far-own.mjs: a landmark's own far tile (#2325, sf/far/own.mjs, page/far-own.ts) is of the landmark that ships,
// holds its faces alone, stands where the landmark does, and takes the place of the release's faces of it.
//
// Before it, the bridge past 500 m was the release's: packed from an older bake, it stood in another colour before the new one.
import assert from 'node:assert/strict'
import { landmarksBin } from '../sf/landmarks.mjs'
import { ownFar as shipped } from '../sf/far/own.mjs'
import { readFaces } from '../sf/far/codec.mjs'
import { ownFar, withoutOwn } from '../page/far-own.ts'
import { place } from '../page/bay.ts'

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
