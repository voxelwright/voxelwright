// A building selection's skyline (#2580): far bands merged into a private release, on faces made here.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cpSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { BUILDING_INPUTS } from '../page/building-inputs.ts'
import { bindBuildings } from '../sf/building-release.mjs'
import { extent, measure, packFaces, readFaces, sizeOf, wayOf } from '../sf/far/codec.mjs'
import { boxOf, changedTowers, keysOf, notSurvey, numberAt, readFarDelta, roofsOf, splice, tilesOf } from '../sf/far/delta.mjs'
import { makePack, streamPacks } from '../sf/stream-packs.mjs'
import { buildingKey } from '../sf/place-rules.mjs'

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
/** A flat top of `wide` by `deep` metre cells at (x, z) metres in the tile, `y` metres up. */
const top = (x, z, wide, deep, y, id = 1) => [(x | z << 11 | wide << 22) >>> 0, (y * 10 | y * 10 << 16) >>> 0, deep, 0x808080, id]
/** One band from sections of {layer, faces, cell?, pos?}, laid out and headed as pack.mjs does. */
function band(parts, { delta = false, sun = null } = {}) {
  const sections = [], words = []
  for (const { layer, faces, cell = 10, pos = [0, 0, 0] } of parts) {
    const start = words.length / 5, count = faces.length, frame = { pos, cell, c0: [1, 0, 0], c2: [0, 0, 1] }, size = (f) => sizeOf(extent(...f), cell)
    const flat = [...faces].sort((a, b) => wayOf(a[2]) - wayOf(b[2]) || size(b) - size(a)).flat()
    sections.push({ layer, ...frame, uw: [0, 0], start, count, ...measure(flat, frame, start) })
    words.push(...flat)
  }
  return packFaces({ version: 1, sections, styles: [], sun, grouped: true }, new Uint8Array(new Uint32Array(words).buffer), delta)
}
const key = (box) => buildingKey(box).toString(16).padStart(16, '0')
// Two towers in tile 0_0 and one in 1_0, in cells.
const A = key([500, 500, 800, 800]), B = key([2000, 2000, 2300, 2300]), C = key([6000, 500, 6300, 800])
const street = { layer: 'ground', cell: 20, faces: [top(0, 0, 200, 200, 3)] }
const crowns = { layer: 'far-crown0', faces: [top(100, 100, 4, 4, 9)] }
const hero = { layer: 'hero', faces: [top(300, 300, 9, 9, 90)] }
const houses = (a, b = 30, more = []) => ({ layer: 'far', faces: [top(50, 50, 30, 30, a), top(200, 200, 30, 30, b, 2), top(400, 400, 20, 20, 12, 3), ...more] })
/** Band 1's: a plant room on each of the two towers. */
const plant = (a, b = 30) => ({ layer: 'far', faces: [top(60, 60, 3, 3, a), top(210, 210, 3, 3, b, 2)] })
/** Tile 1_0's: the third tower and a house beside it. */
const own = (c, beside = 8) => ({ layer: 'far', pos: [5000, 0, 0], faces: [top(100, 50, 30, 30, c, 9), top(140, 50, 9, 9, beside, 4)] })
const old = { far0: band([houses(40), crowns, street, hero]), far1: band([plant(41), street], { delta: true }), other: band([own(20)]), photo: band([houses(40), { layer: 'near', faces: [top(9, 9, 2, 2, 5)] }]) }
/** Rows without corners, which only the core would refuse. Here a section is its keys. */
const section = (magic, row, ids) => Buffer.concat([Buffer.from(`${magic}${String.fromCharCode(ids.length)}\0\0\0`, 'latin1'), ...ids.map((id) => { const b = Buffer.alloc(row); b.writeBigUInt64LE(BigInt(`0x${id}`)); return b })])
const twr = (...ids) => section('TWR1', 13, ids), crn = (...ids) => section('CRN1', 25, ids)

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sf-far-delta-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const put = (path, bytes) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), bytes); return { path, bytes: bytes.length, sha256: sha(bytes) } }
  // The staged release every build links to.
  const rec = (path, bytes) => { const { bytes: n, sha256 } = put(`staged/${path}`, bytes); put(`staged/${path}.br`, 'old brotli'); return { path, bytes: n, sha256 } }
  const far = {
    version: 1, size: 5000, bands: [4, 1, 0], ground: ['0_0', '1_0', '3_0'], landmarks: ['2_0'],
    tiles: {
      '0_0': [rec('far/0/0_0.far', old.far0), rec('far/1/0_0.far', old.far1), null],
      '1_0': [rec('far/0/1_0.far', old.other), null, null],
      '2_0': [rec('far/0/2_0.far', old.other), null, null],
      '3_0': [rec('far/0/3_0.far', old.photo), null, null],
    },
    landing: { tiles: { '4_0': rec('far/landing/4_0.far', old.other) } },
  }
  const manifest = { version: 1, frame: '10n4250', levels: [], far, names: {} }, bytes = JSON.stringify(manifest)
  put('staged/manifest.json', bytes)
  const source = sha(bytes)
  /** A selection with a delta of these new bands; `edit` spoils either before it is hashed. */
  const choose = (name, bands, edit = () => {}, roofs = { towers: twr(A, B, C) }) => {
    for (const [part, bytes] of Object.entries(roofs)) put(`${name}/${part}`, bytes)
    const digests = Object.fromEntries(Object.entries(roofs).map(([part, bytes]) => [part, sha(bytes)]))
    const tiles = {}
    for (const [path, body] of Object.entries(bands)) {
      const [, at, file] = path.split('/'), tile = file.slice(0, -4)
      tiles[tile] ??= { towers: [A], bands: [null, null, null] }
      tiles[tile].bands[at] = { was: far.tiles[tile][at]?.sha256, ...put(`${name}/${path}`, body), path }
    }
    const delta = { version: 1, source, ...digests, numbers: { [A]: 1 }, tiles, same: [C], kept: { [B]: 'first view' } }
    const plan = { version: 1, source, ...Object.fromEntries(Object.entries(digests).map(([part, sha256]) => [part, { file: part, sha256 }])) }
    edit(delta, plan)
    const body = JSON.stringify(delta)
    put(`${name}/far.json`, body)
    put(`${name}/buildings.json`, JSON.stringify({ ...plan, far: { file: 'far.json', sha256: sha(body) } }))
    return join(dir, name, 'buildings.json')
  }
  return { dir, put, source, manifest, choose, staged: join(dir, 'staged'), read: (file) => readFarDelta(file, join(dir, 'staged'), manifest) }
}
const raised = { 'far/0/0_0.far': band([houses(60), crowns, street, hero]), 'far/1/0_0.far': band([plant(61), street], { delta: true }) }

test('a key gives its box, and a tile with nothing swapped its own bytes', () => {
  assert.deepEqual(boxOf(A), [500, 500, 800, 800])
  assert.deepEqual(boxOf(key([-900, 4, -1, 900])), [-900, 4, -1, 900])
  for (const bytes of Object.values(old)) assert.deepEqual(splice(readFaces(bytes)), bytes)
})

test('only a tile that repacks from the lidar is the lidar\'s', () => {
  const packed = [band([houses(40), crowns, street]), band([plant(41), street], { delta: true }), null]
  assert.equal(notSurvey([old.far0, old.far1, null], packed), null, 'landmarks stand beside it')
  assert.match(notSurvey([old.far0, old.far1, null], [band([houses(40), crowns]), packed[1], null]), /differs/)
  assert.match(notSurvey([old.far0, old.far1, null], [band([houses(39), crowns, street]), packed[1], null]), /differs/)
  assert.match(notSurvey([old.far0, null, null], packed), /differs/, 'a band the release does not have')
  assert.match(notSurvey([old.photo, null, null], [band([houses(40)]), null, null]), /photographed/)
})

test('a splice changes one section and keeps the landmark, the sun and the layout', () => {
  const was = band([houses(40), { ...houses(20), pos: [1840, 0, 0] }, street, hero], { delta: true, sun: [1, 2, 3] })
  const now = readFaces(band([houses(60, 30, [top(60, 60, 5, 5, 70)])], { delta: true })), tile = readFaces(was)
  const got = readFaces(splice(tile, new Map([[`far@0,0,0/10`, [now, now.head.sections[0]]]])))
  assert.deepEqual([got.n, got.head.delta, got.head.sun], [tile.n + 1, 1, [1, 2, 3]])
  assert.deepEqual(got.head.sections.map((s) => [s.layer, s.start, s.count, s.runs[0].start]), [['far', 0, 4, 0], ['far', 4, 3, 4], ['ground', 7, 1, 7], ['hero', 8, 1, 8]])
  assert.deepEqual(got.words.slice(20), tile.words.slice(15))
})

test('faces may change at the named towers and nowhere else', () => {
  const now = (...parts) => [band(parts), null, null], was = [old.far0, old.far1, null]
  assert.deepEqual(changedTowers(was, now(houses(60), crowns, street, hero), { [A]: 1, [B]: 2 }), [A])
  assert.deepEqual(changedTowers(was, now(houses(60, 50), crowns, street, hero), { [A]: 1, [B]: 2 }), [A, B].sort())
  assert.throws(() => changedTowers(was, now(houses(60, 50), crowns, street, hero), { [A]: 1 }), /outside the selected towers/)
  assert.throws(() => changedTowers(was, now(houses(60, 30, [top(450, 0, 9, 9, 7)]), crowns, street, hero), { [A]: 1 }), /outside the selected towers/)
  assert.throws(() => changedTowers(was, now(houses(60), { ...crowns, faces: [top(50, 50, 4, 4, 8)] }, street, hero), { [A]: 1 }), /far-crown0 changed/)
  assert.throws(() => changedTowers(was, now(houses(60), crowns, street, { ...hero, faces: [top(50, 50, 9, 9, 91)] }), { [A]: 1 }), /hero changed/)
  assert.throws(() => changedTowers(was, now(houses(60), crowns, street), { [A]: 1 }), /header/)
  assert.throws(() => changedTowers(was, [band([houses(60), crowns, street, hero], { sun: [1, 0, 0] }), null, null], { [A]: 1 }), /header/)
  assert.throws(() => changedTowers([null], now(houses(60)), { [A]: 1 }), /without a surveyed band/)
  assert.throws(() => changedTowers([old.photo], now(houses(60), { layer: 'near', faces: [top(9, 9, 2, 2, 5)] }), { [A]: 1 }), /photographed/)
})

test('a building cannot be hidden by a header or a band that does not fit its faces', () => {
  const was = [old.far0, old.far1, null], one = { [A]: 1 }
  const lie = (edit, from = raised['far/0/0_0.far'], delta = false) => { const { head: { delta: _, ...head }, words } = readFaces(from); edit(head.sections[0]); return packFaces(head, new Uint8Array(words.buffer), delta) }
  const refused = (bytes, band = 0) => assert.throws(() => changedTowers(was, band ? [null, bytes, null] : [bytes, null, null], one), /does not fit its faces/)
  assert.deepEqual(changedTowers(was, [lie(() => {}), null, null], one), [A])
  refused(lie((s) => { s.runs[0].lods[0] = 1 }))
  refused(lie((s) => { s.runs[0].count = 2 }))
  refused(lie((s) => { s.runs[0].way = 2 }))
  refused(lie((s) => { s.runs = [] }))
  refused(lie((s) => { s.hi[1] = 1 }))
  refused(lie((s) => { s.lo[0] += 10 }))
  refused(lie((s) => { s.runs[0].lods = [2, 2, 2, 2, 2, 2, 2] }, raised['far/1/0_0.far'], true), 1)
  // The house at (400, 400) goes to the band a far tile never asks for, every face of it still there.
  const moved = top(400, 400, 20, 20, 12, 3), gone = { ...houses(60), faces: houses(60).faces.slice(0, 2) }
  assert.throws(() => changedTowers(was, [band([gone, crowns, street, hero]), band([{ layer: 'far', faces: [...plant(61).faces, moved] }, street], { delta: true }), null], one), /does not fit its faces/)
})

test('an unselected neighbour inside a tower\'s box cannot change with it or for it', () => {
  // A turned or L-shaped tower leaves room in its box. Number 77 stands there, and another at its foot.
  const lot = (tower, inner, beside) => band([{ layer: 'far', faces: [top(50, 50, 30, 9, tower), top(50, 59, 9, 21, tower), top(65, 65, 10, 10, inner, 77), top(80, 60, 4, 4, beside, 78)] }])
  const was = [lot(40, 10, 10)], one = { [A]: 1 }
  assert.equal(numberAt(A, [roofsOf(was)]), 1)
  assert.deepEqual(changedTowers(was, [lot(60, 10, 10)], one), [A])
  for (const now of [lot(40, 90, 10), lot(40, 10, 90), lot(60, 90, 10)]) assert.throws(() => changedTowers(was, [now], one), /outside the selected towers/)
  // Nor may its walls, which keep more of the number than a roof does.
  const wall = (n) => [100 << 22 >>> 0, 200 << 16, 1 | 2 << 10, 0x808080, n], walled = (...faces) => [band([{ layer: 'far', pos: [400, 0, 700], faces: [top(10, 0, 30, 10, 40), ...faces] }])]
  assert.throws(() => changedTowers(walled(), walled(wall(77)), one), /outside the selected towers/)
})

test('a tower\'s number is the one building that fills its box in the release', () => {
  const at = (...faces) => numberAt(A, [roofsOf([band([{ layer: 'far', faces }])])])
  assert.equal(at(top(50, 50, 30, 30, 9, 5), top(60, 60, 5, 5, 90, 6)), 5)
  assert.equal(at(top(51, 50, 28, 33, 9, 5)), 5, 'a column short at a corner, three metres of eaves')
  assert.equal(at(top(50, 50, 20, 30, 9, 5)), null, 'only part of the box')
  assert.equal(at(top(50, 50, 40, 30, 9, 5)), null, 'a longer building')
  assert.equal(at(top(50, 50, 30, 30, 9, 5), top(300, 300, 9, 9, 9, 5)), null, 'the same number elsewhere too')
  assert.equal(at(top(50, 50, 30, 9, 9, 5), top(50, 60, 9, 20, 9, 5), top(62, 62, 18, 18, 9, 6), top(50, 50, 30, 30, 0, 0)), 5)
  assert.equal(at(top(50, 50, 30, 30, 9, 5), top(51, 51, 29, 29, 9, 6)), null, 'two that could be it')
  assert.equal(at(top(50, 50, 30, 30, 9, 0)), null, 'faces of no building')
  // A tower across a seam is whole only in both tiles.
  const seam = key([4900, 500, 5200, 800]), west = roofsOf([band([{ layer: 'far', faces: [top(490, 50, 10, 30, 9, 5)] }])]), east = roofsOf([band([{ layer: 'far', pos: [5000, 0, 0], faces: [top(0, 50, 20, 30, 9, 5)] }])])
  assert.deepEqual(tilesOf(seam), ['0_0', '1_0'])
  assert.deepEqual([numberAt(seam, [west]), numberAt(seam, [west, east])], [null, 5])
})

test('a delta is read only against its own release, towers and bytes', (t) => {
  const s = scratch(t)
  const good = s.read(s.choose('good', raised))
  assert.deepEqual([good.towers, good.same, good.kept, good.files.length], [1, 1, { [B]: 'first view' }, 2])
  assert.deepEqual(good.tiles['0_0'][0], { path: 'far/0/0_0.far', bytes: raised['far/0/0_0.far'].length, sha256: sha(raised['far/0/0_0.far']) })
  assert.equal(good.tiles['0_0'][2], null)
  // One band alone: the other keeps the release's record.
  const one = s.read(s.choose('one', { 'far/0/0_0.far': raised['far/0/0_0.far'] }))
  assert.deepEqual(one.tiles['0_0'][1], s.manifest.far.tiles['0_0'][1])
  let n = 0
  const refused = (why, edit, bands = raised) => assert.throws(() => s.read(s.choose(`bad${n++}`, bands, edit)), why)
  refused(/another survey/, (d) => { d.source = sha('older') })
  refused(/other towers/, (d) => { d.towers = sha('older towers') })
  refused(/towers it was baked from/, (d, plan) => { delete plan.towers })
  refused(/another release/, (d) => { d.tiles['0_0'].bands[0].was = sha('older band') })
  refused(/every selected tower/, (d) => { d.kept = {} })
  refused(/every selected tower/, (d) => { d.same = [key([1, 2, 30, 40])] })
  refused(/every selected tower/, (d) => { d.same = [A] })
  refused(/does not change/, (d) => { d.tiles['0_0'].towers = [A, B]; d.numbers = { [A]: 1, [B]: 2 }; d.kept = {} })
  refused(/does not number/, (d) => { delete d.numbers })
  refused(/does not number/, (d) => { d.numbers = { [A]: 1, [B]: 2 } })
  refused(/no longer fills/, () => {}, { 'far/0/0_0.far': band([{ ...houses(60), faces: [top(50, 50, 30, 15, 60), ...houses(60).faces.slice(1)] }, crowns, street, hero]) })
  // Another building's number, named to let its faces change.
  refused(/not the release's tower/, (d) => { d.numbers = { [A]: 3 } }, { 'far/0/0_0.far': band([{ ...houses(40), faces: [...houses(40).faces.slice(0, 2), top(400, 400, 20, 20, 90, 3)] }, crowns, street, hero]) })
  refused(/no reason to change/, (d) => { d.tiles['1_0'] = { towers: [C], bands: [null, null, null] }; d.numbers = { [A]: 1, [C]: 9 }; d.same = [] })
  refused(/outside the selected towers/, () => {}, { 'far/0/1_0.far': band([own(20, 9)]) })
  refused(/outside the selected towers/, (d) => { d.tiles['1_0'].towers = [C]; d.tiles['0_0'] = { towers: [A], bands: [null, null, null] }; d.numbers = { [A]: 1, [C]: 9 }; d.same = [] }, { 'far/0/1_0.far': band([own(20, 9)]) })
  refused(/not a surveyed tile/, () => {}, { 'far/0/2_0.far': band([own(21)]) })
  refused(/photographed/, () => {}, { 'far/0/3_0.far': band([houses(41), { layer: 'near', faces: [top(9, 9, 2, 2, 5)] }]) })
  refused(/unusable record/, (d) => { d.tiles['0_0'].bands[0].path = 'far/0/../../manifest.json' })
  refused(/unusable record/, () => {}, { 'far/0/0_0.far': old.far0 })
  s.manifest.far.landing.tiles['0_0'] = {}
  refused(/first view/, () => {})
  delete s.manifest.far.landing.tiles['0_0']
  const late = s.choose('late', raised)
  s.put('late/far/1/0_0.far', raised['far/0/0_0.far'])
  assert.throws(() => s.read(late), /changed since it was baked/)
  s.put('late/far.json', '{}')
  assert.throws(() => s.read(late), /changed since selection/)
  s.put('staged/far/0/0_0.far', 'another')
  assert.throws(() => s.read(join(s.dir, 'good/buildings.json')), /changed source far tile/)
  s.put('plain.json', JSON.stringify({ version: 1, source: s.source }))
  assert.equal(s.read(join(s.dir, 'plain.json')), null, 'a selection without a skyline keeps the old one')
})

test('a section\'s keys are read row by row to its end', () => {
  // The native writers' own: building-release.mjs has the same tower and crown.
  const tower = Buffer.from('VFdSMQEAAADIQAYyAEQGgIwABAACABgAAMgIAADICMgAACjIAP8AWAAABAUCLQAtAJsALQCbAJsALQCbAA==', 'base64'), crown = Buffer.from('Q1JOMQEAAADIQAYyAEQGgIwABAABAAEAKgAqAAIBAAEAABgAAMgIAADICMgAACjIAPQBAPwAAFgCAAAAAAAAAAEAAgAUAAAAFAAqAA==', 'base64')
  assert.deepEqual([keysOf(tower, 'TWR1'), keysOf(crown, 'CRN1')], [['80064400320640c8'], ['80064400320640c8']])
  assert.deepEqual([keysOf(twr(A, B, C), 'TWR1'), keysOf(crn(A, B), 'CRN1')], [[A, B, C], [A, B]])
  const more = Buffer.from(crown)
  more.writeUInt32LE(2, 4)
  for (const [bytes, magic] of [[tower.subarray(0, -1), 'TWR1'], [Buffer.concat([crown, crown]), 'CRN1'], [more, 'CRN1'], [Buffer.concat([tower, crown]), 'TWR1'], [Buffer.from('CRN1\x01\0'), 'CRN1']]) assert.throws(() => keysOf(bytes, magic), /unsound/)
  assert.throws(() => keysOf(tower, 'CRN1'), /expected a CRN1/)
})

test('a release requires the skyline for every selected roof, including a crown on its own', (t) => {
  const s = scratch(t)
  const release = (path) => readFarDelta(path, s.staged, s.manifest, { requireMatch: true })
  const plain = join(s.dir, 'choice.json')
  for (const name of ['towers', 'crowns']) {
    s.put('choice.json', JSON.stringify({ version: 1, source: s.source, [name]: { file: name } }))
    assert.equal(s.read(plain), null, 'a fast comparison may keep the old skyline')
    assert.throws(() => release(plain), /requires a matching skyline/)
  }
  s.put('choice.json', JSON.stringify({ version: 1, source: s.source, plans: { file: 'plans' } }))
  assert.equal(release(plain), null, 'rooms on their own leave the skyline alone')
  const partial = s.choose('partial', raised, undefined, { towers: twr(A, C), crowns: crn(B) })
  assert.deepEqual(s.read(partial).kept, { [B]: 'first view' })
  assert.throws(() => release(partial), /1 selected roof still uses the survey skyline/)
  const complete = s.choose('complete', raised, (d) => { d.kept = {} }, { crowns: crn(A), towers: twr(C) })
  const got = release(complete)
  assert.deepEqual([got.towers, got.same], [1, 1])
})

test('towers and crowns share one skyline, and each is accounted for in it by its own key', (t) => {
  const s = scratch(t), both = { towers: twr(B, C), crowns: crn(A) }
  let n = 0
  const read = (roofs, edit) => s.read(s.choose(`crown${n++}`, raised, edit, roofs))
  const refused = (why, edit, roofs = both) => assert.throws(() => read(roofs, edit), why)
  for (const roofs of [both, { crowns: crn(A, B, C) }, { towers: twr(A), crowns: crn(B, C) }]) assert.deepEqual([read(roofs).towers, read(roofs).same], [1, 1])
  // Baked for other roofs, or for only one of the two sections.
  refused(/other crowns/, (d) => { d.crowns = sha(crn(B)) })
  refused(/other crowns/, (d) => { delete d.crowns })
  refused(/other crowns/, (d, plan) => { delete plan.crowns })
  refused(/other towers/, (d) => { delete d.towers })
  refused(/other towers/, (d, plan) => { delete plan.towers })
  refused(/towers it was baked from/, (d, plan) => { delete plan.towers; delete plan.crowns })
  refused(/crowns changed since selection/, (d, plan) => { d.crowns = plan.crowns.sha256 = sha('another file') })
  refused(/expected a CRN1/, () => {}, { towers: twr(B, C), crowns: twr(A) })
  // One left out, one that is in neither, and one in both.
  refused(/every selected tower/, (d) => { d.kept = {} })
  refused(/every selected tower/, (d) => { d.same = [] }, { crowns: crn(A, B, C) })
  refused(/every selected tower/, () => {}, { towers: twr(B, C), crowns: crn(A, key([9000, 9000, 9100, 9100])) })
  refused(/selected twice/, () => {}, { towers: twr(A, B, C), crowns: crn(A) })
  // Bytes that straddle a row are no building, though the file holds them.
  const straddling = crn(A, B, C), id = straddling.readBigUInt64LE(9).toString(16).padStart(16, '0')
  refused(/every selected tower/, (d) => { d.kept = { [id]: 'first view' } }, { crowns: straddling })
  // A crown is held to its own box and number as any tower is.
  refused(/does not change/, (d) => { d.tiles['0_0'].towers = [A, B]; d.numbers = { [A]: 1, [B]: 2 }; d.kept = {} }, { towers: twr(C), crowns: crn(A, B) })
  refused(/not the release's tower/, (d) => { d.numbers = { [A]: 2 } })
  refused(/outside the selected towers/, (d) => { d.tiles['0_0'].towers = [B]; d.numbers = { [B]: 2 }; d.kept = { [A]: 'first view' } }, { crowns: crn(A, B, C) })
})

const tree = (dir) => Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => { const f = join(e.parentPath, e.name); return [f, `${sha(readFileSync(f))} ${statSync(f).mtimeNs}`] }))
const WAYS = {
  'linked folders (--fast)': (from, to) => { for (const e of readdirSync(from)) symlinkSync(join(from, e), join(to, e)) },
  'hard links (--place link)': (from, to) => { for (const e of readdirSync(from, { recursive: true, withFileTypes: true })) { if (!e.isFile()) continue; const at = join(to, e.parentPath.slice(from.length), e.name); mkdirSync(dirname(at), { recursive: true }); linkSync(join(e.parentPath, e.name), at) } },
  copies: (from, to) => cpSync(from, to, { recursive: true }),
}
for (const [name, place] of Object.entries(WAYS)) test(`merge into a release of ${name} and leave the staged one as it was`, (t) => {
  const s = scratch(t), before = tree(s.staged)
  const bind = (out, bands) => {
    const from = join(s.dir, out, 'releases', s.source)
    mkdirSync(from, { recursive: true })
    place(s.staged, from)
    const pointer = { release: s.source, manifest: `releases/${s.source}/manifest.json` }, manifest = structuredClone(s.manifest)
    const far = bands && readFarDelta(s.choose(`${out}-choice`, bands), from, manifest)
    bindBuildings(join(s.dir, out), pointer, manifest, { rulesSha256: sha('rules'), coreSha256: sha('core'), serverCoreSha256: sha('full core'), placesSha256: sha('places.json'), inputs: Object.fromEntries(BUILDING_INPUTS.map((name) => [name, sha(name)])) }, far)
    return { pointer, manifest, dir: join(s.dir, out, dirname(pointer.manifest)) }
  }
  const { pointer, manifest, dir } = bind('a', raised), written = readFileSync(join(dir, 'manifest.json'))
  assert.equal(sha(written), pointer.release)
  assert.deepEqual(JSON.parse(written), manifest)
  assert.match(manifest.buildings.farSha256, /^[0-9a-f]{64}$/)
  // Every listed band is there with its own bytes, and only the two asked for are new.
  const fresh = []
  for (const [tile, bands] of Object.entries(manifest.far.tiles)) for (const [at, rec] of bands.entries()) {
    if (!rec) continue
    const bytes = readFileSync(join(dir, rec.path))
    assert.deepEqual([bytes.length, sha(bytes)], [rec.bytes, rec.sha256])
    if (rec.sha256 !== s.manifest.far.tiles[tile][at].sha256) { fresh.push(rec.path); assert.deepEqual(bytes, raised[rec.path]) }
    // No old Brotli copy beside a new band. The others keep theirs.
    assert.equal(lstatSync(join(dir, `${rec.path}.br`), { throwIfNoEntry: false }) === undefined, rec.path in raised)
  }
  assert.deepEqual(fresh.sort(), Object.keys(raised).sort())
  assert.deepEqual(manifest.far.landing, s.manifest.far.landing)
  assert.equal(readFileSync(join(dir, 'far/landing/4_0.far')).equals(old.other), true)
  // The build's packs take the new bytes.
  const far0 = [...streamPacks(manifest)].find(([, paths]) => paths.includes('far/0/0_0.far'))[1]
  assert.ok(makePack(far0.map((p) => [p, readFileSync(join(dir, p))])).includes(raised['far/0/0_0.far']))
  assert.deepEqual(tree(s.staged), before)
  assert.equal(bind('b', raised).pointer.release, pointer.release, 'the same choice gives the same release')
  const without = bind('c', null)
  assert.notEqual(without.pointer.release, pointer.release, 'the skyline is part of what the release is called')
  assert.deepEqual([without.manifest.far, 'farSha256' in without.manifest.buildings], [s.manifest.far, false])
})
