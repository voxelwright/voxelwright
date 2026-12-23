// The city's AI billboards (#2450): the catalogue and where the boards stand, the shape of a board and what counts as
// down, the hunt played on the real core (a rocket's blast, the count, vacant on the way back, a reset), the picture a
// falling part takes along, the tally and what it earns, and how an ad's words are read.
//
//   node --test games/voxels-world/test/ad-boards.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { ADS } from '../places/sf/ad-boards/ads.ts'
import { boardEdit, DOWN_AT, faceOut, isDown, mirrored, shapeOf, shareOf, standing, TILES } from '../places/sf/ad-boards/board.ts'
import { adHunt, FORGET_PAST, LAY_WITHIN } from '../places/sf/ad-boards/hunt.ts'
import { PLACED } from '../places/sf/ad-boards/placed.ts'
import { AD_BOARDS_KEY, adTally } from '../places/sf/ad-boards/records.ts'
import { VACANT, vacantFor } from '../places/sf/ad-boards/vacant.ts'
import { adBoardsFeature, artOf, partOf, tilesOn, turned } from '../places/sf/features/ad-boards.ts'
import { MOTIFS, wordsOf, lumaOf } from '../../../engine/page/ad-paint.ts'
import { drawMarkers } from '../../../engine/page/minimap/helpers.ts'
import { createToldScratch, readInto } from '../../../engine/page/told.ts'
import { save } from '../../../engine/page/save.ts'
import { joinNames, onUnlock, readNames, unlock, unlocked, UNLOCKS_KEY } from '../../../engine/page/unlocks.ts'
import { GOLDEN_RPG, offered } from '../../../engine/page/weapon-roster.ts'
import { makeBayPack } from '../../../engine/test/bay-pack.mjs'

const coreBytes = await readFile(new URL('../../../engine/page/core.wasm', import.meta.url))
const newCore = async () => (await WebAssembly.instantiate(coreBytes, {})).instance.exports
const memory = (start = {}) => {
  const kept = new Map(Object.entries(start))
  return { kept, getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => { kept.set(k, v) } }
}
const FULL = (kind) => (2 ** (TILES[kind][0] * TILES[kind][1]) - 1) >>> 0

test('every ad is one of a kind, readable, and on a board', () => {
  assert.equal(new Set(ADS.map((a) => a.id)).size, ADS.length)
  assert.ok(ADS.length >= 170, `${ADS.length} ads`)
  const shown = new Set(PLACED.flatMap((b) => b.ads.filter(Boolean)))
  assert.deepEqual(ADS.filter((a) => !shown.has(a.id)).map((a) => a.id), [], 'an ad nobody can see')
  assert.deepEqual([...shown].filter((id) => !ADS.some((a) => a.id === id)), [], 'a board with an ad there is none of')
  const luma = (c) => { const [r, g, b] = [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)); return 0.2126 * r + 0.7152 * g + 0.0722 * b }
  for (const a of [...ADS, ...VACANT]) {
    assert.ok(a.text.trim() || a.by || a.emoji, `${a.id} says nothing`)
    assert.ok(a.ground.length >= 1 && [...a.ground, a.ink].every((c) => /^#[0-9a-f]{6}$/i.test(c)), `${a.id}: colours`)
    if (a.motif) assert.ok(MOTIFS.includes(a.motif), `${a.id}: no motif ${a.motif}`)
    for (const g of a.ground) {
      const [hi, lo] = [luma(a.ink), luma(g)].sort((x, y) => y - x)
      assert.ok((hi + 0.05) / (lo + 0.05) >= 1.9, `${a.id}: ${a.ink} on ${g} cannot be read`)
    }
  }
})

test('the boards: ids kept for good, none in another, each on something', () => {
  assert.equal(new Set(PLACED.map((b) => b.id)).size, PLACED.length)
  assert.equal(PLACED.length, 102)
  for (const b of PLACED) {
    assert.match(b.id, /^[a-z0-9-]{3,60}$/)
    assert.ok(b.where && b.ads[0] && b.base - b.foot >= 4 && b.base - b.foot <= 400, b.id)
    for (const c of PLACED) if (c !== b) {
      const [m, n] = [shapeOf(b), shapeOf(c)]
      assert.ok(Math.hypot(m.mid[0] - n.mid[0], m.mid[2] - n.mid[2]) > 100, `${b.id} stands in ${c.id}`)
    }
  }
})

test('a board is laid inside its own box, and all of its panel is there', () => {
  for (const b of PLACED) {
    const { words, box } = boardEdit(b, [3, 4])
    for (let i = 2; i < words.length; i += 7) {
      const [x0, x1, y0, y1, z0, z1] = words.slice(i, i + 6)
      assert.ok(x0 >= box[0] && x1 <= box[3] && y0 >= box[1] && y1 <= box[4] && z0 >= box[2] && z1 <= box[5], `${b.id} reaches out of its box`)
    }
    const cells = new Set()
    for (let i = 2; i < words.length; i += 7) for (let x = words[i]; x < words[i + 1]; x++) for (let y = words[i + 2]; y < words[i + 3]; y++) for (let z = words[i + 4]; z < words[i + 5]; z++) cells.add(`${x},${y},${z}`)
    assert.equal(standing(b, (x, y, z) => cells.has(`${x},${y},${z}`)), FULL(b.kind), `${b.id} has a hole in it`)
  }
})

test('what is left of a panel: shares, and the back read from behind', () => {
  assert.equal(shareOf(FULL('pole'), 'pole'), 1)
  assert.equal(isDown(FULL('pole'), 'pole'), false)
  assert.equal(isDown(0, 'kiosk'), true)
  assert.ok(isDown(0b111111111111, 'pole'), `half gone (${DOWN_AT}) is down`)
  assert.equal(mirrored(1, 'pole'), 1 << 7)
  assert.equal(mirrored(1 << 8, 'pole'), 1 << 15)
  for (const m of [0, 1, 0b1011, FULL('kiosk')]) assert.equal(mirrored(mirrored(m, 'kiosk'), 'kiosk'), m)
})

/** Bare flat ground at `y` round a place, as the city's tiles bring it. */
function flatGround(core, [x, z], y) {
  const w = 126, at = (v) => Math.floor(v / 2500) * 2500
  for (const gx0 of [at(x - 1250), at(x + 1250)]) for (const gz0 of [at(z - 1250), at(z + 1250)]) {
    const pack = new Uint8Array(makeBayPack({ gx0, gz0, gstep: 20, gw: w, tstep: 20, tw: w, buildingsCount: 0 })), dv = new DataView(pack.buffer)
    for (let i = 0; i < w * w; i++) { dv.setInt16(64 + i * 2, y, true); dv.setInt16(64 + w * w * 2 + i * 2, y, true) }
    pack.fill(1, 64 + w * w * 4, 64 + w * w * 5)
    const room = core.bay_room(pack.length)
    new Uint8Array(core.memory.buffer, room, pack.length).set(pack)
    assert.ok(core.bay_load())
  }
}
/** One board on flat ground in the real core, with the hunt on it. `seconds` of physics follow a blast. */
async function field(board, { counted = [] } = {}) {
  const core = await newCore(), edits = [], down = new Set(counted), log = [], scratch = createToldScratch()
  core.bay_begin()
  core.world_budget(0, 128, 288, 120_000)
  core.bodies_keep_settle_region(1)
  flatGround(core, board.at, board.foot)
  core.world_set_focus(...board.at.map(Math.round))
  const write = (words) => { const at = core.edits_room(words.length); new Int32Array(core.memory.buffer, at, words.length).set(words); core.world_edit(-1) }
  const keep = { on: true }
  const hunt = adHunt([board], {
    lay(edit) { write(edit.words); edits.push(edit); log.push('laid'); return edits.length },
    retained: () => keep.on,
    kind: (...at) => core.world_kind(...at),
    done: () => edits.length,
    editsSince: (from) => edits.slice(from),
    counted: (id) => down.has(id),
    count: (s) => { down.add(s.b.id); log.push('counted') },
    colours: () => [3, 4],
  }, (b) => TILES[b.kind])
  /** What the core did, as the page hears it: its edits are the world's, and `heard` sees the rest. */
  const hear = (n, heard) => {
    const told = readInto(new Uint32Array(core.memory.buffer, core.bodies_words(), n).slice(), scratch)
    for (const e of told.edits) edits.push({ box: [...e.box] })
    heard?.(told)
  }
  const blast = (at, radius, seconds = 2, heard) => {
    hear(core.bodies_blast(...at.map(Math.round), radius, -1, 1), heard)
    for (let t = 0; t < seconds; t += 1 / 60) hear(core.bodies_advance(1 / 60), heard)
  }
  return { core, hunt, s: hunt.all[0], log, down, keep, edits, write, blast, run: (eye, seconds = 1) => { for (let t = 0; t < seconds; t += 0.05) hunt.step(0.05, eye) } }
}
const near = (b) => [b.at[0] + 300, b.base, b.at[1] + 300]
const firstOf = (kind) => PLACED.find((b) => b.kind === kind)

for (const kind of ['pole', 'roof', 'kiosk']) test(`a ${kind} board: a rocket in its face takes it down, and it counts once`, async () => {
  const b = firstOf(kind), f = await field(b), { mid, frame } = shapeOf(b)
  f.run(near(b))
  assert.deepEqual(f.log, ['laid'], 'laid once as the player comes near')
  assert.equal(f.s.mask, FULL(kind))
  assert.equal(standing(b, (...at) => f.core.world_kind(...at) !== 0), FULL(kind), 'the real world has all of it')
  f.blast([mid[0] + frame.normal[0] * faceOut(kind), mid[1], mid[2] + frame.normal[1] * faceOut(kind)], 40)
  f.run(near(b))
  assert.deepEqual(f.log, ['laid', 'counted'], `${f.s.mask.toString(2)} of it stands`)
  const { right } = frame, left = f.s.mask
  for (const u of [-50, 50]) f.blast([mid[0] + right[0] * u, mid[1], mid[2] + right[1] * u], 40)
  f.run(near(b))
  assert.deepEqual(f.log, ['laid', 'counted'], 'and not twice')
  assert.equal(f.s.mask, standing(b, (...at) => f.core.world_kind(...at) !== 0), 'and its picture still goes with its cells')
  if (kind !== 'kiosk') assert.notEqual(f.s.mask, left, 'more of it went')
})

test('a rocket low on the column brings the whole board down', async () => {
  const b = PLACED.find((b) => b.kind === 'pole' && b.base - b.foot > 100), f = await field(b)
  f.run(near(b))
  f.blast([b.at[0] + 6, b.foot + 30, b.at[1]], 40, 6)
  f.run(near(b))
  assert.deepEqual(f.log, ['laid', 'counted'], `${f.s.mask.toString(2)} of it stands`)
})

test('a scratch does not count, and neither does what the world never took', async () => {
  const b = firstOf('roof'), f = await field(b), { mid, box, frame: { right } } = shapeOf(b)
  f.run(near(b))
  f.blast([mid[0] + right[0] * 70, mid[1] + 18, mid[2] + right[1] * 70], 18)
  f.run(near(b))
  assert.deepEqual(f.log, ['laid'], 'a corner shot off')
  assert.ok(!f.s.down && f.s.mask !== FULL('roof'), 'though it shows')
  // An edit the world never took (it was not `retained` once) leaves no cells there: that is not a board shot down.
  const g = await field(b)
  g.keep.on = false
  g.run(near(b))
  g.write(Int32Array.from([5, 1, box[0], box[3], box[1], box[4], box[2], box[5], 0]))
  g.edits.push({ box: [mid[0] - 9, mid[1] - 9, mid[2] - 9, mid[0] + 9, mid[1] + 9, mid[2] + 9] })
  g.run(near(b))
  assert.equal(g.s.mask, 0)
  assert.deepEqual(g.log, ['laid'])
})

test('a counted board stands vacant on the way back, and after a reset', async () => {
  const b = firstOf('pole'), f = await field(b), { mid } = shapeOf(b), far = [b.at[0] + FORGET_PAST + 100, b.base, b.at[1]]
  assert.ok(FORGET_PAST > LAY_WITHIN)
  assert.equal(artOf(f.s, 0), ADS.find((a) => a.id === b.ads[0]))
  f.run(near(b)); f.blast(mid, 40); f.run(near(b))
  assert.equal(f.s.down, true)
  f.run(near(b), 3)
  assert.deepEqual(f.log, ['laid', 'counted'], 'it lies there as long as the player is about')
  f.run(far); f.run(near(b))
  assert.deepEqual(f.log, ['laid', 'counted', 'laid'])
  assert.equal(f.s.vacant, true)
  assert.equal(artOf(f.s, 0), vacantFor(b.id, 0))
  assert.ok(VACANT.includes(vacantFor(b.id, 1)))
  f.blast(mid, 40); f.run(near(b))
  assert.equal(f.s.down, true)
  assert.deepEqual(f.log, ['laid', 'counted', 'laid'], 'shot again, it counts for nothing')
  f.hunt.reset(); f.run(near(b))
  assert.equal(f.log.at(-1), 'laid')
  assert.equal(f.s.down, false)
})

test('no board is laid far off, and only a few at a time', () => {
  const laid = [], o = { lay: () => laid.push(1), retained: () => true, kind: () => 1, done: () => 0, editsSince: () => [], counted: () => false, count() {}, colours: () => [1, 1] }
  const hunt = adHunt(PLACED, o, (b) => TILES[b.kind])
  hunt.step(0.3, [0, 0, 0])
  assert.equal(laid.length, 0)
  const eye = [PLACED[0].at[0], PLACED[0].base, PLACED[0].at[1]]
  hunt.step(0.3, eye)
  assert.ok(laid.length > 0 && laid.length <= 2)
  assert.ok(hunt.all.find((s) => s.b === PLACED[0]).seq > 0, 'the nearest first')
  for (let i = 0; i < 200; i++) hunt.step(0.3, eye)
  assert.equal(laid.length, hunt.all.filter((s) => hunt.away(s, eye) < LAY_WITHIN).length)
})

test('a part that breaks off takes its tiles of the picture, however it lies', () => {
  const face = { at: [100, 50, 200], hu: [73, 0, 0], hv: [0, 22, 0], mask: FULL('pole') }
  const whole = { id: 1, pos: [100, 50, 198], rot: [0, 0, 0, 1], low: [-75, -25, -4], size: [150, 50, 8] }
  assert.equal(tilesOn(face, TILES.pole, whole), FULL('pole'))
  const left = { ...whole, pos: [63, 50, 198], low: [-37, -25, -4], size: [73, 50, 8] }
  assert.equal(tilesOn(face, TILES.pole, left), 0b1111_00001111_00001111, 'its left half: four columns of eight')
  assert.equal(tilesOn({ ...face, mask: 0b11 }, TILES.pole, left), 0b11, 'only what still shows')
  assert.equal(tilesOn(face, TILES.pole, { ...whole, pos: [100, 50, 240] }), 0, 'a part behind it has none')
  // The whole thing turned a quarter about the way up: the same tiles.
  const q = [0, Math.SQRT1_2, 0, Math.SQRT1_2], about = (v) => { const t = turned(q, [v[0] - 100, v[1] - 50, v[2] - 198]); return [t[0] + 100, t[1] + 50, t[2] + 198] }
  assert.equal(tilesOn({ at: about(face.at), hu: turned(q, face.hu), hv: turned(q, face.hv), mask: face.mask }, TILES.pole, { ...left, pos: about(left.pos), rot: q }), 0b1111_00001111_00001111)
})

test('the pieces the real core tells of when a column is cut carry the picture down', async () => {
  const b = PLACED.find((b) => b.kind === 'pole' && b.base - b.foot > 100), f = await field(b), { mid, wide, high, frame: { right, normal } } = shapeOf(b)
  f.run(near(b))
  const out = faceOut('pole'), face = { at: [mid[0] + normal[0] * out, mid[1], mid[2] + normal[1] * out], hu: [(right[0] * wide) / 2, 0, (right[1] * wide) / 2], hv: [0, high / 2, 0], mask: FULL('pole') }
  let taken = 0
  f.blast([b.at[0] + 6, b.foot + 30, b.at[1]], 40, 1, (told) => {
    for (const born of told.born) {
      const move = told.moves.findLast?.((m) => m.id === born.id)
      const part = tilesOn(face, TILES.pole, partOf(born, { pos: move?.pos ?? born.low.map((v, a) => v + born.com[a]), rot: move?.rot ?? [0, 0, 0, 1] }))
      taken |= part
      face.mask = (face.mask & ~part) >>> 0
    }
  })
  assert.ok(shareOf(taken, 'pole') > 0.6, `${Math.round(shareOf(taken, 'pole') * 100)}% of the picture came down with the board`)
})

test('the tally: counts once, keeps what other tabs and older cities counted, and shrugs at a damaged save', () => {
  const ids = ['a-one', 'b-two', 'c-three'], prefs = memory({ [AD_BOARDS_KEY]: '["b-two","gone-now"]' }), t = adTally(ids, prefs)
  assert.deepEqual([t.down, t.total], [1, 3])
  assert.equal(t.add('a-one'), true)
  assert.equal(t.add('a-one'), false)
  assert.equal(t.down, 2)
  prefs.setItem(AD_BOARDS_KEY, '["a-one","b-two","c-three"]')
  assert.deepEqual([t.has('c-three'), t.down], [true, 3], 'another tab got the last one')
  assert.equal(adTally(ids, memory({ [AD_BOARDS_KEY]: '{oops' })).down, 0)
  assert.deepEqual(JSON.parse(joinNames(600)('["a","b"]', '["c","a"]')), ['a', 'b', 'c'])
})

test('all of them down earns the golden RPG, for good, and the wheel is told', () => {
  const prefs = memory(), told = [], stop = onUnlock((n) => told.push(n))
  assert.equal(unlocked(GOLDEN_RPG, prefs), false)
  assert.equal(offered(GOLDEN_RPG, true, (n) => unlocked(n, prefs)), false, 'Experimental does not give it away')
  assert.equal(unlock(GOLDEN_RPG, prefs), true)
  assert.equal(unlock(GOLDEN_RPG, prefs), false)
  stop()
  assert.deepEqual(told, [GOLDEN_RPG])
  assert.equal(offered(GOLDEN_RPG, false, (n) => unlocked(n, prefs)), true)
  assert.deepEqual(readNames(prefs.getItem(UNLOCKS_KEY)), [GOLDEN_RPG])
  assert.deepEqual(readNames('["x","x",3,"","' + 'y'.repeat(90) + '"]'), ['x'])
})

test('boards are pinned on the corner map where they are, and never held at its edge', () => {
  const drawn = [], ctx = new Proxy({}, { get: (_, k) => (k === 'arc' ? (x, y) => drawn.push([x, y]) : k === 'measureText' ? () => ({ width: 10 }) : () => {}), set: () => true })
  globalThis.Path2D ??= class {}
  const pin = (x, kind) => ({ x, z: 50, name: 'n', colour: '#000000', glyph: 'M0 0', ...(kind ? { kind } : {}) }), at = (x, z) => [x, z]
  drawMarkers(ctx, [pin(50, 'board'), pin(900, 'board')], at, 100, 100, 8, true, false)
  assert.equal(drawn.length, 1)
  drawMarkers(ctx, [pin(900)], at, 100, 100, 8, true, false)
  assert.equal(drawn.length, 2, 'a garage out of the picture is')
})

test('words: the mark-up in an ad is read, and none of it shows', () => {
  for (const a of ADS) {
    const words = wordsOf(a.text).flat()
    assert.ok((words.length || !a.text) && words.every((w) => w.text && !/[*~[\]{}]/.test(w.text)), a.id)
  }
  assert.ok(lumaOf('#ffffff') > lumaOf('#000000'))
})

test('the feature: its pins follow a count made in another tab, and a full tally earns the RPG on coming in', async () => {
  const said = [], { prefs } = save, all = PLACED.map((b) => b.id), warn = console.warn
  const frame = { eye: [0, 0, 0] }
  const start = (counted) => {
    prefs.setItem(AD_BOARDS_KEY, JSON.stringify(counted))
    adBoardsFeature.init({
      device: {}, format: 'rgba8unorm', passes: { add() {}, remove() {} }, small: false, reach: () => 0, cell: () => 1, day: () => 1, dull: () => 0, faced: () => null, drawn: () => null,
      lay: () => 1, retained: () => true, kind: () => 1, done: () => 0, editsSince: () => [], suspended: () => false, notice: (t) => said.push(t),
    })
    adBoardsFeature.onTick(0.01, frame)
  }
  console.warn = () => {}   // (No GPU here: it says it has no pictures.)
  try {
    start([])
    assert.equal(adBoardsFeature.markers().length, 0, 'no pins before the first')
    prefs.setItem(AD_BOARDS_KEY, JSON.stringify(all.slice(0, 3)))
    assert.equal(adBoardsFeature.markers().length, all.length - 3)
    prefs.setItem(AD_BOARDS_KEY, JSON.stringify(all.slice(0, 4)))
    assert.equal(adBoardsFeature.markers().length, all.length - 4)
    assert.deepEqual([said.length, unlocked(GOLDEN_RPG)], [0, false])
    adBoardsFeature.destroy()
    start(all)
    assert.equal(unlocked(GOLDEN_RPG), true)
    assert.match(said.join(), /golden RPG/)
    adBoardsFeature.destroy()
    start(all)
    assert.equal(said.length, 1, 'said once')
  } finally { adBoardsFeature.destroy(); await new Promise((r) => setTimeout(r)); console.warn = warn }
})

test('the feature is quiet before it starts and after it ends', () => {
  assert.deepEqual(adBoardsFeature.markers(), [])
  assert.equal(adBoardsFeature.snapshot(), null)
  adBoardsFeature.observePieces([], new Map())
  adBoardsFeature.reset()
})
