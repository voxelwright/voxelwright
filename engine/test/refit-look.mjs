// A damaged look's faces are made off the page's thread (#704, page/refit-look.ts). A crash clips a car's fine skin in the
// mover's answer, and each clipped look's square faces (fine.ts `thing`, 17 to 22 ms for a saloon's million cells)
// were made on the page's thread: one part of the race's `mover (living)` holds that G3 lane P4 named.
//
//   node engine/test/refit-look.mjs
//
// 1. With a smoother to ask, `refitLook` makes no square faces on this thread: the piece keeps its faces, gets the new
//    cells, and is refitted when the smoother answers.
// 2. A car's fine look (the frozen 2.5 cm coupe, fixtures/coupe-shell.ts: the saloon has none since #2239), clipped as a
//    crash clips it: the old way's square faces cost this thread what the check says, and the new way's call costs it
//    next to nothing.
// 4. A smoother that never answers (timed out, answered nothing, let go) leaves square faces made here.
// 3. Faces already made for those cells are used at once; with no smoother, a size that changed, or `?refitnow=1`, the
//    square faces are made here as before.
import { strict as assert } from 'node:assert'
import { fineCarLook } from './fixtures/coupe-shell.ts'
const { refitLook } = await import('../page/refit-look.ts')
const { thing } = await import('../page/fine.ts')
const { clipFineSkin, CUT_SPHERE } = await import('../page/skin-clip.ts')

let n = 0
const ok = async (name, fn) => { await fn(); console.log(`ok ${++n} ${name}`) }
const born = (size) => ({ id: 7, cells: 10, size: [...size], com: [1, 1, 1], low: [0, 0, 0], faces: new Uint32Array(4) })
const deps = (o = {}) => {
  const log = { thing: 0, refits: [], asked: [] }
  return { log, d: {
    cached: () => undefined,
    refit: (p, faces, smooth) => log.refits.push({ p, faces, smooth }),
    thing: (k, s) => { log.thing++; return thing(k, s) },
    smoothen: (k, s, b, surf, onDrop) => { const waiting = []; log.asked.push({ k, s, b, waiting, onDrop }); return o.noSmoother ? null : { waiting } },
    now: o.now,
  } }
}

await ok('with a smoother, no square faces on this thread; the piece waits for the smoother', () => {
  const size = [4, 4, 4], kinds = new Uint16Array(64).fill(3), piece = { born: born(size) }, oldFaces = piece.born.faces
  const { log, d } = deps()
  const madeHere = refitLook(piece, kinds, size, undefined, d)
  assert.equal(madeHere, false); assert.equal(log.thing, 0); assert.equal(log.refits.length, 0)
  assert.equal(piece.skin, kinds); assert.equal(piece.born.faces, oldFaces)
  assert.equal(log.asked.length, 1); assert.deepEqual(log.asked[0].waiting, [piece])
})

await ok('a fine car look clipped as a crash clips it: the page\'s thread no longer pays for its square faces', () => {
  const { cells, size, per } = fineCarLook()
  // The body's own 10 cm cells, all there, a bit each: what goes is what the sphere cuts.
  const maskSize = size.map((n) => Math.ceil(n / per)), maskBits = new Uint32Array(Math.ceil(maskSize[0] * maskSize[1] * maskSize[2] / 32)).fill(0xffffffff)
  const clipped = clipFineSkin({ kinds: cells, size, per, maskBits, maskOffset: [0, 0, 0], maskSize, cutKind: CUT_SPHERE, cutParams: [5, 5, 5, 3], crop: false })
  // Exact, as the fixture is frozen: a mask of a byte a cell, not a bit, takes 121,671 and would pass for a clip.
  assert.equal(clipped.removedCount, 590, 'the clip removed the cells in the sphere and no others')
  const time = (now) => { const { d } = deps({ now }), piece = { born: born(size) }, t0 = performance.now(); refitLook(piece, clipped.kinds, size, undefined, d); return performance.now() - t0 }
  time(true); time(false)
  const before = Math.min(time(true), time(true), time(true)), after = Math.max(time(false), time(false), time(false))
  console.log(`   ${size.join('x')} cells: square faces here ${before.toFixed(1)} ms, asked of the smoother ${after.toFixed(2)} ms`)
  assert.ok(before >= 5, `the old way should cost this thread several ms (${before.toFixed(1)})`)
  assert.ok(after < 1, `refitting a damaged look must cost this thread under 1 ms (${after.toFixed(2)})`)
})

await ok('cached faces are used at once; no smoother, a new size, or refitnow make square faces here', () => {
  const size = [4, 4, 4], kinds = new Uint16Array(64).fill(3)
  { const { log, d } = deps(); d.cached = () => ({ faces: new Uint32Array(2), smooth: new Uint32Array(4), cells: 64 }); const piece = { born: born(size) }
    assert.equal(refitLook(piece, kinds, size, undefined, d), false); assert.equal(log.refits.length, 1); assert.equal(piece.born.cells, 64); assert.equal(log.asked.length, 0) }
  { const { log, d } = deps({ noSmoother: true }); assert.equal(refitLook({ born: born(size) }, kinds, size, undefined, d), true); assert.equal(log.thing, 1); assert.equal(log.refits.length, 1) }
  { const { log, d } = deps(); assert.equal(refitLook({ born: born([4, 4, 3]) }, kinds, size, undefined, d), true); assert.equal(log.thing, 1) }
  { const { log, d } = deps({ now: true }); assert.equal(refitLook({ born: born(size) }, kinds, size, undefined, d), true); assert.equal(log.thing, 1); assert.equal(log.asked[0].waiting.length, 1) }
})

await ok('a smoother that never answers leaves the piece square faces, not its undamaged ones', () => {
  const size = [4, 4, 4], kinds = new Uint16Array(64).fill(3), piece = { born: born(size) }
  const { log, d } = deps()
  refitLook(piece, kinds, size, undefined, d)
  assert.equal(log.thing, 0)
  log.asked[0].onDrop()
  assert.equal(log.thing, 1); assert.equal(log.refits.length, 1); assert.equal(log.refits[0].p, piece)
  // A later clip has given it other cells meanwhile: the dropped ask's square faces are not put on it.
  const piece2 = { born: born(size) }, other = deps()
  refitLook(piece2, kinds, size, undefined, other.d)
  piece2.skin = new Uint16Array(64)
  other.log.asked[0].onDrop()
  assert.equal(other.log.thing, 0)
})

console.log(`refit-look: ok (${n} checks)`)
