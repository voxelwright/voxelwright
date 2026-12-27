// The page's own shops, shopfronts and garages kept out of a building whose rooms stand in the world (#2580).
// Two blocks of flats share a party wall. The west one is selected, the east one is the city as it always was. The
// shipping fits, the walk-in manager and the shells it lays run on the real core. Each case is also run on the same
// city without the core's answer, where the same shop does cut the selected building: that is the defect.
//
//   node --test test/room-guard.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { placeRulesBin } from '../../../engine/sf/place-rules.mjs'
import { give as loadSection } from '../../../engine/sf/houses.mjs'
import { synthesizeInteriorBlueprint } from '../../../engine/page/interior-blueprint.ts'
import { GROUND_FREE, GROUND_TAKEN, GROUND_UNKNOWN, groundState, shellGround } from '../../../engine/page/room-guard.ts'
import { FRONT_DEPTH, frontTrade, frontWidth } from '../../../engine/page/shop-front.ts'
import { StreetFronts } from '../../../engine/page/storefront-layout.ts'
import { createWalkInManager, fitStreetFrontage, fitWalkInFootprint } from '../../../engine/page/walkin-interiors.ts'
import { writeWorldEdit } from '../../../engine/page/wasm.ts'
import { bayEdit, fitBay } from '../places/sf/garages.ts'
import { walkInLand } from '../places/sf/main/play-features.ts'
import { createCoreHandle } from '../places/sf/main/boot.ts'

const module = new WebAssembly.Module(readFileSync(new URL('../../../engine/page/core.wasm', import.meta.url)))
const GROUND = 100, ROOF = 300, YARD = 6
const WEST = [100, 200, 260, 400], EAST = [260, 200, 420, 400]

test('both driving checks reject a building release that lost its rules before driving in the old city', t => {
  const dist = mkdtempSync(join(tmpdir(), 'sf-garage-'))
  t.after(() => rmSync(dist, { recursive: true, force: true }))
  const source = JSON.parse(readFileSync(new URL('../../../engine/sf/pilot/current.json', import.meta.url))).release
  const digest = bytes => createHash('sha256').update(bytes).digest('hex')
  const rulesSha256 = digest(PLANNED)
  const buildings = { version: 1, source, rulesSha256, coreSha256: digest('test core') }
  const bytes = JSON.stringify({ buildings, levels: [{ level: 0, tiles: {} }] })
  const release = digest(bytes), manifest = `releases/${release}/manifest.json`
  mkdirSync(join(dist, 'bay'))
  mkdirSync(join(dist, 'sf/releases', release), { recursive: true })
  writeFileSync(join(dist, 'bay/places.json'), '{"shops":[]}')
  writeFileSync(join(dist, 'sf/current.json'), JSON.stringify({ buildings: 1, manifest, release, rulesSha256 }))
  writeFileSync(join(dist, 'sf', manifest), bytes)
  for (const file of ['sf-garage-doors.mjs', 'sf-showroom.mjs']) {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL(file, import.meta.url)), '--dist', dist], { encoding: 'utf8' })
    assert.equal(result.status, 1, file)
    assert.match(result.stderr, /building release does not match the pinned survey/, file)
  }
})

/** Flat ground and two blocks with their fronts on z = 200, as a tile of the bake's own shape. */
function tile() {
  const gw = 65, tw = 128, lots = [WEST, EAST], out = Buffer.alloc(64 + gw * gw * 2 + tw * tw * 4 + lots.length * (24 + 48))
  let at = 0
  const i32 = (...v) => { for (const n of v) at = out.writeInt32LE(n, at) }
  i32(0x31594142, 0, 0, 640, 10, gw, 0, 0, 5, tw, 0, 0, lots.length, 4 * lots.length, 0, 0)
  for (let i = 0; i < gw * gw; i++) at = out.writeInt16LE(GROUND, at)
  for (let z = 0; z < tw * 5; z += 5) for (let x = 0; x < tw * 5; x += 5) {
    at = out.writeInt16LE(lots.some(([x0, z0, x1, z1]) => x >= x0 && x < x1 && z >= z0 && z < z1) ? ROOF : -32768, at)
  }
  out.fill(YARD, at, at += tw * tw)
  out.fill(3, at, at += tw * tw)
  lots.forEach((_, i) => i32(4 * i, 4, 7 | 6 << 8, 9 | 1 << 8, 35 | 40 << 8 | (7 + i) << 24, GROUND))
  for (const [x0, z0, x1, z1] of lots) i32(x0, z0, 3, x1, z0, 1, x1, z1, 1, x0, z1, 5)
  assert.equal(at, out.length)
  return out
}
const TILE = tile()
const PLAIN = placeRulesBin()
// building_rules example: the west block's four corners, no prescribed shaft (as in building-damage.mjs).
const PLANNED = Buffer.concat([PLAIN, Buffer.from('QlBMMQEAAADIAAUyACQDgKvKvAUSWsvFZADIAA==', 'base64')])
const rules = (c, bytes) => loadSection(c, bytes, c.world_rules_load, 'rules')
function city(planned = true) {
  const c = new WebAssembly.Instance(module).exports
  c.bay_begin()
  c.fine_cells(1)
  rules(c, planned ? PLANNED : PLAIN)
  const at = c.bay_room(TILE.length)
  new Uint8Array(c.memory.buffer, at, TILE.length).set(TILE)
  assert.equal(c.bay_load(), 1)
  return c
}
/** The core as the page's features see it, and the same without its answer: the page before this guard. */
const landOf = c => walkInLand(createCoreHandle(c).core, true)
const unguarded = c => walkInLand(createCoreHandle({ ...c, bay_rooms_at: undefined }).core, true)

const field = (c, [x0, z0, x1, z1]) => {
  const out = []
  for (let y = GROUND - 4; y < GROUND + 45; y++) for (let z = z0; z < z1; z++) for (let x = x0; x < x1; x++) out.push(c.world_kind(x, y, z))
  return out
}
const changed = (a, b) => a.reduce((n, k, i) => n + (k !== b[i]), 0)

const shop = (id, x, over = {}) => ({ id, name: id, category: 'pizza', x, z: 20, nx: 0, nz: -1, widthM: 9, ...over })
/** A shop on the selected block's front, one well inside the next block, and one whose room would run through the wall. */
const OWN = shop('own', 18), NEXT = shop('next', 34), BESIDE = shop('beside', 28.2)

const hud = { panel: () => ({ hidden: true, append() {} }), notice() {}, cue: () => ({ remove() {} }) }
/** The walk-in manager over a core, laying into it. `live` says which of its edits still stand. */
function street(c, land, fronts) {
  const log = [], live = new Set(), pieces = new Set(), placed = []
  const manager = createWalkInManager({
    shopWindows: !!fronts, fronts, device: {}, format: 'rgba16float', hud, input: { push: () => () => {} }, land,
    pieces: { add() { const p = { pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, destroy: () => pieces.delete(p) }; pieces.add(p); return p } },
    changes: { get editCount() { return log.length }, editsSince: n => log.slice(n) },
    lay: edit => { const kept = { ...edit, walkInShell: true }; writeWorldEdit(c, kept); log.push(kept); live.add(log.length); return log.length },
    shellRetained: n => live.has(n), retire: seqs => { for (const n of seqs) live.delete(n); return true },
    onPlacement: fit => placed.push(fit), blueprintFor: p => synthesizeInteriorBlueprint(p),
  })
  const stand = (places, frames = 90, x = 26, z = 17) => {
    for (let i = 0; i < frames; i++) manager.frame(1 / 60, { x, z, y: GROUND / 10 + 1.7, yaw: Math.PI, onFoot: true, driving: false }, places)
  }
  return { manager, log, live, pieces, placed, stand }
}

test('the core gives the selected block rooms and leaves the next one alone', () => {
  const c = city()
  const at = (x, z) => groundState(landOf(c), [x + 0.5, z + 0.5, 0, -1, 0, 0, 0, 0])
  assert.deepEqual([at(180, 300), at(259, 300), at(260, 300), at(340, 300)], [GROUND_TAKEN, GROUND_TAKEN, GROUND_FREE, GROUND_FREE])
  assert.equal(groundState(landOf(city(false)), [180, 300, 0, -1, -50, 50, -50, 50]), GROUND_FREE)
  assert.equal(groundState(unguarded(c), [180, 300, 0, -1, -50, 50, -50, 50]), GROUND_FREE, 'an older core has no such buildings')
})

test('a city without floor plans fits every shop, front and garage as before', () => {
  const c = city(false)
  for (const place of [OWN, NEXT, BESIDE]) {
    const fit = fitWalkInFootprint(place, landOf(c), [], () => assert.fail('a refusal'))
    assert.ok(fit, place.id)
    assert.deepEqual(fit, fitWalkInFootprint(place, unguarded(c)))
  }
})

test('no shop is cut into the selected block, and the one next door keeps its own side of the wall', () => {
  const before = field(city(), WEST)
  // What the page did: a second shop in the block, and next door's room through the party wall.
  for (const place of [OWN, BESIDE]) {
    const c = city(), old = street(c, unguarded(c))
    old.stand([place])
    assert.equal(old.log.length, 1)
    assert.ok(changed(before, field(c, WEST)) > 2000, `${place.id} no longer shows the defect`)
  }
  const c = city(), now = street(c, landOf(c))
  now.stand([OWN, NEXT, BESIDE], 240)
  assert.ok(!now.manager.isWalkInReady('own') && !now.manager.placementFor('own'))
  assert.equal(now.manager.ensureShop(OWN), null, 'an order opened it')
  assert.ok(now.manager.isWalkInReady('next') && now.manager.isWalkInReady('beside'), 'a shop next door was lost')
  assert.equal(now.log.length, 2)
  assert.equal(changed(before, field(c, WEST)), 0)
  const fit = now.manager.placementFor('beside')
  assert.ok(fit.widthM >= 3.2 && fit.box[0] >= WEST[2] - 1 && !fit.compact)
})

test('a shopfront made of cells stays off the selected block and stands right up to it', () => {
  const front = (x, width) => ({ x, z: 200, ground: GROUND, width, nx: 0, nz: -1, seed: 32, canopy: false, canvas: 98, room: 2 })
  const place = f => ({ id: `front:${f.x}`, name: '', category: 'front', front: f, x: f.x / 10, z: 20, nx: 0, nz: -1, widthM: f.width / 10 })
  const own = front(180, 50), beside = front(285, 50), across = front(262, 50)
  assert.ok([own, beside, across].every(frontTrade))
  const c = city(), before = field(c, WEST)
  for (const f of [own, across]) {
    assert.ok(fitStreetFrontage(place(f), unguarded(c)))
    let why = null
    assert.equal(fitStreetFrontage(place(f), landOf(c), r => { why = r }), null)
    assert.equal(why.state, GROUND_TAKEN)
  }
  const fit = fitStreetFrontage(place(beside), landOf(c))
  assert.ok(fit && fit.depthM === FRONT_DEPTH / 10 && beside.x - frontWidth(beside) / 2 <= WEST[2] + 1)
  const fronts = new StreetFronts(), now = street(c, landOf(c), fronts)
  fronts.publish([own, beside])
  now.stand([], 240)
  assert.deepEqual(now.manager.shopStats().active.map(s => s.id), ['front:28.5,20.0'])
  assert.equal(changed(before, field(c, WEST)), 0)
})

test('a garage is not cut into the selected block', () => {
  const site = x => ({ id: `g${x}`, name: 'garage', x, z: 20, nx: 0, nz: -1, widthM: 10 })
  const c = city(), before = field(c, WEST)
  assert.ok(fitBay(site(18), unguarded(c)))
  assert.equal(fitBay(site(18), landOf(c)), null)
  const bay = fitBay(site(34), landOf(c))
  assert.ok(bay)
  writeWorldEdit(c, bayEdit(bay))
  assert.equal(changed(before, field(c, WEST)), 0)
  assert.equal(groundState(landOf(c), shellGround(bay.fit, 14, 1)), GROUND_FREE)
})

test('a missing tile postpones a shop and does not strike it off', () => {
  const c = city(false), land = landOf(c)
  let here = false
  const waiting = Object.defineProperty({}, 'bay_rooms_at', { value: () => here ? GROUND_FREE : GROUND_UNKNOWN })
  for (const k of ['feet_at', 'ground_at', 'top_at', 'world_kind', 'memory']) Object.defineProperty(waiting, k, { get: () => land[k] })
  const now = street(c, waiting)
  now.stand([NEXT])
  assert.equal(now.manager.ensureShop(NEXT), null)
  assert.equal(now.log.length + now.placed.length, 0)
  here = true
  now.stand([NEXT])
  assert.ok(now.manager.isWalkInReady('next') && now.log.length === 1)
})

test('rules that arrive under an open shop close it, stop its repair, and give it back when they go', () => {
  const c = city(false), now = street(c, landOf(c))
  now.stand([OWN])
  assert.ok(now.manager.isWalkInReady('own') && now.pieces.size > 0 && now.log.length === 1)
  rules(c, PLANNED)
  now.live.clear()
  now.stand([OWN])
  assert.ok(!now.manager.isWalkInReady('own') && now.pieces.size === 0, 'its furniture stands in the new rooms')
  assert.equal(now.manager.ensureShop(OWN), null)
  assert.equal(now.log.length, 1, 'its shell was laid again over the new rooms')
  rules(c, PLAIN)
  now.stand([OWN])
  assert.ok(now.manager.isWalkInReady('own') && now.log.length === 2)
})
