// The city's AI billboards (#2450): the catalogue and where the boards stand, the shape of a board and what counts as
// down, the hunt played on the real core (a rocket's blast, the count, vacant on the way back, a reset), the picture a
// falling part takes along, the tally and what it earns, and how an ad's words are read.
//
//   node --test games/voxels-world/test/ad-boards.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ADS } from '../places/sf/ad-boards/ads.ts'
import { boardEdit, columnGone, DOWN_AT, faceOut, isDown, mirrored, panelOf, postsOf, shapeOf, SHORT, standing, TILES } from '../places/sf/ad-boards/board.ts'
import { hangable, SHAPES } from '../places/sf/ad-boards/pictures.ts'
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
import { adPictures, webpSize } from '../../../engine/sf/ad-pictures.mjs'
import { makeBayPack } from '../../../engine/test/bay-pack.mjs'

const coreBytes = await readFile(new URL('../../../engine/page/core.wasm', import.meta.url))
const newCore = async () => (await WebAssembly.instantiate(coreBytes, {})).instance.exports
const memory = (start = {}) => {
  const kept = new Map(Object.entries(start))
  return { kept, getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => { kept.set(k, v) } }
}
/** What a rocket carves, at most (combat-spells.ts `shockwaveBlast`). */
const ROCKET = 12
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

test('both sides of a board have an ad of its shape', () => {
  const byId = new Map(ADS.map((a) => [a.id, a])), n = { long: 0, short: 0, poster: 0 }
  for (const b of PLACED) {
    n[panelOf(b)]++
    assert.ok(b.wide === undefined || (b.wide === SHORT && b.kind !== 'kiosk'), `${b.id} is ${b.wide} wide`)
    for (const id of b.ads) assert.equal(byId.get(id).panel ?? 'long', panelOf(b), `${id} would be stretched on ${b.id}`)
  }
  assert.ok(n.long >= 30 && n.short >= 30 && n.poster === 20, JSON.stringify(n))
})

/** The head of a lossy WebP so big, which is all a build reads of one. */
const webp = (w, h) => { const b = Buffer.alloc(40); b.write('RIFF', 0, 'latin1'); b.write('WEBPVP8 ', 8, 'latin1'); b.writeUInt16LE(w, 26); b.writeUInt16LE(h, 28); return b }
test('a build takes the real pictures there are, and a board refuses one it would stretch', async () => {
  const media = await mkdtemp(join(tmpdir(), 'ads-')), list = [{ id: 'wide-one' }, { id: 'squarer', panel: 'short' }, { id: 'kerb', panel: 'poster' }]
  const put = (index, files) => Promise.all([writeFile(join(media, 'ads/index.json'), JSON.stringify(index)), ...Object.entries(files).map(([id, size]) => writeFile(join(media, `ads/${id}.webp`), webp(...size)))])
  const hung = () => hangable(JSON.parse(JSON.stringify(adPictures(media).index)), list)
  try {
    assert.deepEqual(adPictures(null), { index: {}, files: [] })
    assert.deepEqual(adPictures(media).files, [], 'an older media folder has none')
    await mkdir(join(media, 'ads'))
    await put({ 'wide-one': '#102030', squarer: '#ffffff', kerb: '#000000' }, { 'wide-one': [1536, 463], squarer: [1364, 600], kerb: [764, 1200] })
    assert.deepEqual(adPictures(media).files.map((f) => f.id), ['wide-one', 'squarer', 'kerb'])
    assert.deepEqual(hung(), { real: { 'wide-one': '#102030', squarer: '#ffffff', kerb: '#000000' }, refused: [] })
    await put({ 'wide-one': '#102030', squarer: '#ffffff', nobody: '#ffffff' }, { squarer: [1536, 463], nobody: [1536, 463] })
    const some = hung()
    assert.deepEqual(Object.keys(some.real), ['wide-one'], 'the others stay')
    assert.match(some.refused[0], /^squarer: 1536 x 463, and its board is 2\.27 times/)
    assert.match(some.refused[1], /^nobody: no such ad/)
    await put({ 'wide-one': 'red' }, {})
    assert.throws(() => adPictures(media), /"red" is no colour/)
    await put({ '../clip': '#102030' }, {})
    assert.throws(() => adPictures(media), /no ad's id/)
    await put({ 'wide-one': '#102030' }, {}); await rm(join(media, 'ads/wide-one.webp'))
    assert.throws(() => adPictures(media), /missing/)
  } finally { await rm(media, { recursive: true, force: true }) }
  for (const odd of [null, [], { 'wide-one': null }, { 'wide-one': { ground: '#102030' } }, { 'wide-one': { ground: 7, size: [1536, 463] } }]) assert.deepEqual(hangable(odd, list).real, {}, JSON.stringify(odd))
  assert.deepEqual(webpSize(webp(1536, 463)), [1536, 463])
  assert.equal(webpSize(Buffer.from('not a picture, whatever it is called')), null)
  assert.deepEqual(Object.values(SHAPES).map((v) => +v.toFixed(2)), [3.32, 2.27, 0.64])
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
    const solid = (x, y, z) => cells.has(`${x},${y},${z}`)
    assert.deepEqual(standing(b, solid), { mask: FULL(b.kind), share: 1 }, `${b.id} has a hole in it`)
    assert.equal(columnGone(b, solid), false, `${b.id} stands on nothing`)
  }
})

test('what is left of a panel: shares, and the back read from behind', () => {
  for (const kind of ['pole', 'roof', 'kiosk']) {
    assert.equal(isDown(1, kind), false)
    assert.equal(isDown(0.93, kind), false, 'one hole is no board down')
    assert.equal(isDown(DOWN_AT[kind], kind), true)
  }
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
    strike: (at, radius) => hear(core.bodies_blast(...at, radius, -1, 0)),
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
  return { core, hunt, s: hunt.all[0], log, down, keep, edits, write, blast, wait: (seconds) => { for (let t = 0; t < seconds; t += 1 / 60) hear(core.bodies_advance(1 / 60)) }, run: (eye, seconds = 1) => { for (let t = 0; t < seconds; t += 0.05) hunt.step(0.05, eye) } }
}
/** How much of a board's panel is left, by the cells of the real world. */
const left = (f) => standing(f.s.b, (...at) => f.core.world_kind(...at) !== 0).share
const near = (b) => [b.at[0] + 300, b.base, b.at[1] + 300]
const firstOf = (kind) => PLACED.find((b) => b.kind === kind)

/** Rockets in the face of a board, at each of `us` along it, until it counts. Returns how many. */
const rockets = (f, us) => {
  const { mid, frame: { right, normal } } = shapeOf(f.s.b), out = faceOut(f.s.b.kind)
  for (const [i, u] of us.entries()) {
    f.blast([mid[0] + right[0] * u + normal[0] * out, mid[1], mid[2] + right[1] * u + normal[1] * out], ROCKET)
    f.run(near(f.s.b))
    if (f.log.includes('counted')) return i + 1
  }
  return Infinity
}
const byHeight = (kind) => PLACED.filter((b) => b.kind === kind).sort((a, b) => a.base - a.foot - b.base + b.foot)
for (const [kind, us, most] of [['pole', [40, -40, 10], 2], ['roof', [0, 28, -28], 3], ['kiosk', [0], 1]]) test(`a ${kind} board: at most ${most} rocket(s) in its face take it down, all of it, and it counts once`, async () => {
 // The lowest there is and the highest, of both widths.
 for (const b of ['long', 'short', 'poster'].flatMap((panel) => { const all = byHeight(kind).filter((b) => panelOf(b) === panel); return all.length ? [all[0], all.at(-1)] : [] })) {
  const f = await field(b)
  f.run(near(b))
  assert.deepEqual(f.log, ['laid'], 'laid once as the player comes near')
  assert.equal(f.s.mask, FULL(kind))
  const stands = () => standing(b, (...at) => f.core.world_kind(...at) !== 0).mask
  assert.equal(stands(), FULL(kind), 'the real world has all of it')
  assert.ok(rockets(f, us) <= most, `${b.id}: ${Math.round(left(f) * 100)}% of it still stands`)
  f.wait(4)
  f.run(near(b))
  assert.equal(f.s.mask, stands(), 'its picture still goes with its cells')
  if (kind !== 'kiosk') assert.ok(left(f) < 0.1, `with its posts gone the rest falls: ${Math.round(left(f) * 100)}% is left`)
  const { mid } = shapeOf(b)
  f.blast([mid[0], mid[1], mid[2]], 40)
  f.run(near(b))
  assert.equal(f.log.filter((what) => what === 'counted').length, 1, 'and not twice')
 }
})
test('a rocket low on the column brings the whole board down', async () => {
  const b = PLACED.find((b) => b.kind === 'pole' && b.base - b.foot > 100), f = await field(b)
  f.run(near(b))
  f.blast([b.at[0] + 6, b.foot + 30, b.at[1]], 40, 6)
  f.run(near(b))
  assert.deepEqual(f.log, ['laid', 'counted'], `${f.s.mask.toString(2)} of it stands`)
})

test('a scratch does not count, and neither does what the world never took', async () => {
  const b = firstOf('roof'), f = await field(b), { mid, box, wide, frame: { right } } = shapeOf(b), corner = wide / 2 - 3
  f.run(near(b))
  f.blast([mid[0] + right[0] * corner, mid[1] + 18, mid[2] + right[1] * corner], 18)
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

/** A box of cells as the physics tells of it, its faces along z only (support/mod.rs `faces_of`), without those `gone` says are not there. */
const block = (size, low, pos, gone = () => false) => {
  const faces = []
  for (let y = 0; y < size[1]; y++) for (let x = 0; x < size[0]; x++) if (!gone(x, y)) for (const [z, side] of [[0, 0], [size[2] - 1, 1]]) faces.push(x | (y << 10) | (z << 20), 1 | (2 << 8) | (side << 10) | (9 << 16))
  return { id: 1, pos, rot: [0, 0, 0, 1], low, size, faces: Uint32Array.from(faces) }
}
test('a part that breaks off takes the tiles that are on it, however it lies', () => {
  const face = { at: [100, 50, 200], hu: [73, 0, 0], hv: [0, 22, 0], mask: FULL('pole') }, half = 0b1111_00001111_00001111
  const whole = block([146, 44, 6], [-73, -22, -3], [100, 50, 195.9])
  assert.equal(tilesOn(face, TILES.pole, whole), FULL('pole'))
  const left = block([73, 44, 6], [-36, -22, -3], [63, 50, 195.9])
  assert.equal(tilesOn(face, TILES.pole, left), half, 'its left half: four columns of eight')
  assert.equal(tilesOn({ ...face, mask: 0b11 }, TILES.pole, left), 0b11, 'only what still shows')
  assert.equal(tilesOn(face, TILES.pole, { ...whole, pos: [100, 50, 240] }), 0, 'a part behind it has none')
  assert.equal(tilesOn({ ...face, at: [100, 50, 191.8], hu: [-73, 0, 0] }, TILES.pole, left), 0b11110000_11110000_11110000, 'and the picture on its back is the other way about')
  // Its box reaches over tiles it has no cells under: a hole, or panel that still stands.
  const torn = block([146, 44, 6], [-73, -22, -3], [100, 50, 195.9], (x, y) => x >= 73 && y >= 4)
  assert.equal(tilesOn(face, TILES.pole, torn), half, 'a strip along the bottom takes no tile of the other half')
  // The whole thing turned a quarter about the way up: the same tiles.
  const q = [0, Math.SQRT1_2, 0, Math.SQRT1_2], about = (v) => { const t = turned(q, [v[0] - 100, v[1] - 50, v[2] - 198]); return [t[0] + 100, t[1] + 50, t[2] + 198] }
  assert.equal(tilesOn({ at: about(face.at), hu: turned(q, face.hu), hv: turned(q, face.hv), mask: face.mask }, TILES.pole, { ...left, pos: about(left.pos), rot: q }), half)
})

/** The picture on the front of a board. */
const pictureOf = (b) => {
  const { mid, wide, high, frame: { right, normal } } = shapeOf(b), out = faceOut(b.kind)
  return { at: [mid[0] + normal[0] * out, mid[1], mid[2] + normal[1] * out], hu: [(right[0] * wide) / 2, 0, (right[1] * wide) / 2], hv: [0, high / 2, 0], mask: FULL(b.kind) }
}
const bits = (mask) => mask.toString(2).replaceAll('0', '').length
test('the pieces the real core tells of when a column is cut carry the picture down', async () => {
  const b = PLACED.find((b) => b.kind === 'pole' && b.base - b.foot > 100), f = await field(b), face = pictureOf(b)
  f.run(near(b))
  let taken = 0
  f.blast([b.at[0] + 6, b.foot + 30, b.at[1]], 40, 1, (told) => {
    for (const born of told.born) {
      const move = told.moves.findLast?.((m) => m.id === born.id)
      const part = tilesOn(face, TILES.pole, partOf(born, { pos: move?.pos ?? born.low.map((v, a) => v + born.com[a]), rot: move?.rot ?? [0, 0, 0, 1] }))
      taken |= part
      face.mask = (face.mask & ~part) >>> 0
    }
  })
  assert.ok(bits(taken) / 24 > 0.6, `${bits(taken)} of 24 tiles came down with the board`)
})

test('every tile of a board shot down is on the part that has its cells, and none that still stands', async () => {
  for (const kind of ['pole', 'roof']) {
    const b = firstOf(kind), f = await field(b), { mid, frame: { right } } = shapeOf(b), face = pictureOf(b)
    f.run(near(b))
    let taken = 0
    const told = (told) => {
      for (const born of told.born) {
        const part = tilesOn(face, TILES[kind], partOf(born, { pos: born.low.map((v, a) => v + born.com[a]), rot: [0, 0, 0, 1] }))
        assert.equal(part & standing(b, (...at) => f.core.world_kind(...at) !== 0).mask, 0, `${b.id}: a tile that stands was taken`)
        taken |= part; face.mask = (face.mask & ~part) >>> 0
      }
    }
    f.blast([mid[0] + right[0] * 30, mid[1], mid[2] + right[1] * 30], ROCKET, 1, told)
    // It loses its posts: what is left goes in one or two parts, and all of its picture with those.
    const rest = standing(b, (...at) => f.core.world_kind(...at) !== 0).mask
    assert.ok(bits(rest) >= 8, `${b.id}: the first rocket left ${bits(rest)} tiles`)
    taken = 0
    for (const { at, radius } of postsOf(b)) f.blast(at, radius, 0.05, told)
    f.blast([mid[0], b.foot - 50, mid[2]], 1, 1, told)
    assert.ok(bits(taken & rest) >= bits(rest) * 0.7, `${b.id}: ${bits(taken & rest)} of the ${bits(rest)} tiles left came down on a part`)
  }
})

/** What the page's one sign worker was asked to paint: it is kept from one run to the next. */
const painted = []
/** The page's half on a stand-in GPU and sign worker: what it asks to be painted for the board at the eye. */
async function asked(media, site) {
  painted.length = 0
  const was = { Worker: globalThis.Worker, fetch: globalThis.fetch, OffscreenCanvas: globalThis.OffscreenCanvas, warn: console.warn }, warned = [], nothing = () => ({})
  Object.assign(globalThis, {
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2 }, GPUTextureUsage: { TEXTURE_BINDING: 4, COPY_DST: 2, RENDER_ATTACHMENT: 16 }, GPUBufferUsage: { UNIFORM: 64, VERTEX: 32, COPY_DST: 8 },
    OffscreenCanvas: class { getContext() { return new Proxy({}, { get: () => () => ({ addColorStop() {} }), set: () => true }) } },
    Worker: class { postMessage(m) { painted.push(m); queueMicrotask(() => this.onmessage({ data: { id: m.id, bitmap: { close() {} } } })) } terminate() {} },
    fetch: site,
  })
  console.warn = (m) => warned.push(m)
  const device = {
    limits: { maxTextureDimension2D: 8192 }, createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }), createRenderPipelineAsync: async () => ({ getBindGroupLayout: nothing }),
    createTexture: () => ({ createView: nothing, destroy() {} }), createBuffer: () => ({ destroy() {} }), createCommandEncoder: () => ({ beginRenderPass: () => ({ end() {} }), finish: nothing }),
    createBindGroupLayout: nothing, createPipelineLayout: nothing, createSampler: nothing, createBindGroup: nothing, queue: { submit() {}, writeBuffer() {}, copyExternalImageToTexture() {} },
  }
  const b = PLACED.find((b) => b.id === 'canva-nut'), { mid, frame: { normal } } = shapeOf(b), eye = [mid[0] + normal[0] * 200, mid[1], mid[2] + normal[1] * 200], laid = []
  try {
    adBoardsFeature.init({ device, format: 'rgba8unorm', passes: { add() {}, remove() {} }, small: false, media, reach: () => 0, cell: () => 1, day: () => 1, dull: () => 0, faced: () => null, drawn: () => null,
      lay: (e) => laid.push(e), retained: () => true, kind: () => 1, done: () => 0, editsSince: () => [], strike() {}, suspended: () => false, notice() {} })
    for (let i = 0; i < 40; i++) { adBoardsFeature.onTick(0.3, { eye }); await new Promise((r) => setTimeout(r, 1)) }
    const at = adBoardsFeature.snapshot(), own = painted.find((j) => j.ad.text === ADS.find((a) => a.id === 'canva-nut').text)
    return { own, jobs: [...painted], real: at.real, showing: at.boards.find((s) => s.id === 'canva-nut').showing, warned }
  } finally { adBoardsFeature.destroy(); Object.assign(globalThis, { Worker: was.Worker, fetch: was.fetch, OffscreenCanvas: was.OffscreenCanvas }); console.warn = was.warn }
}
test('a board shows its real picture where the site has it, and its ad set in type where it does not', async () => {
  const site = async (url) => ({ ok: String(url) === 'https://a.test/eggs/ads.json', status: 404, json: async () => ({ 'canva-nut': { ground: '#7e6d95', size: [1364, 600] }, 'no-such-ad': { ground: '#000000', size: [1536, 463] } }) })
  const with_ = await asked('https://a.test/eggs/', site)
  assert.equal(with_.own.photo, 'https://a.test/eggs/ads/canva-nut.webp')
  assert.deepEqual([with_.real, with_.showing, with_.warned.length], [1, true, 1])
  assert.match(with_.warned[0], /no-such-ad: no such ad/)
  assert.ok(Math.abs(with_.own.w / with_.own.h - SHAPES.short) < 0.02, `${with_.own.w} x ${with_.own.h}: not stretched`)
  assert.ok(with_.jobs.some((j) => !j.photo), 'its neighbours, which have none, are set in type')
  const without = await asked(null, async () => { throw Error('asked for nothing') })
  assert.deepEqual([without.own.photo, without.showing, without.warned.length], [undefined, true, 0])
  const down = await asked('https://b.test/eggs/', site)
  assert.deepEqual([down.own.photo, down.showing, down.warned.length], [undefined, true, 1], 'said once on the console')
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
