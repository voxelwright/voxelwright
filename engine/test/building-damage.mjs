// A window broken in a building of the city, saved and joined again (#2580). A building without rooms keeps its one
// stamped room behind a broken upper window. A building whose rooms stand in the world is only ever cut: no path of the
// page may put a sealed room over them, whatever colour the pane still has.
// The shipping page, streaming worker and fresh join each load the same rules into a real Wasm instance.
// The last test alone simulates an absent or refusing core for pages that cannot query a window.
//
//   node --test test/building-damage.mjs
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { placeRulesBin } from '../sf/place-rules.mjs'
import { give as loadSection } from '../sf/houses.mjs'
import { ball, boxes, rows, stream } from '../page/edits.ts'
import { shopJoinery } from '../page/shop-joinery.ts'
import { PagedRuntime } from '../page/paged-runtime.ts'
import { decodeWorldSnapshot, encodeWorldSnapshot } from '../page/realms.ts'
import { createUpperWindowMaterializer, isSealedUpperWindowKind } from '../page/upper-window.ts'
import { writeWorldEdit } from '../page/wasm.ts'

const module = new WebAssembly.Module(readFileSync(new URL('../page/core.wasm', import.meta.url)))
const LOT = [100, 200, 260, 400], GROUND = 100, ROOF = 300
const AIR = 0, YARD = 6

/** Flat ground and one plain block of flats, as a tile of the bake's own shape. */
function tile(home = false) {
  const gw = 65, tw = 128, out = Buffer.alloc(64 + gw * gw * 2 + tw * tw * 4 + 24 + 48)
  let at = 0
  const i32 = (...v) => { for (const n of v) at = out.writeInt32LE(n, at) }
  i32(0x31594142, 0, 0, 640, 10, gw, 0, 0, 5, tw, 0, 0, 1, 4, 0, 0)
  for (let i = 0; i < gw * gw; i++) at = out.writeInt16LE(GROUND, at)
  const [x0, z0, x1, z1] = LOT
  for (let z = 0; z < tw * 5; z += 5) for (let x = 0; x < tw * 5; x += 5) at = out.writeInt16LE(x >= x0 && x < x1 && z >= z0 && z < z1 ? ROOF : -32768, at)
  out.fill(YARD, at, at += tw * tw)
  out.fill(3, at, at += tw * tw)
  // Concrete walls, white trim, storeys of 35 cells, bays of 40.
  i32(0, 4, 7 | 6 << 8, 9 | 1 << 8, 35 | (home ? 30 : 40) << 8 | Number(home) << 16 | 7 << 24, GROUND)
  i32(x0, z0, 3, x1, z0, 1, x1, z1, 1, x0, z1, 5)
  assert.equal(at, out.length)
  return out
}
const TILE = tile()

function give(c, bytes = TILE) {
  const at = c.bay_room(bytes.length)
  new Uint8Array(c.memory.buffer, at, bytes.length).set(bytes)
  assert.equal(c.bay_load(), 1)
}
// Native building_rules example, the four corners of TILE, no prescribed shaft.
const occupied = Buffer.concat([placeRulesBin(), Buffer.from('QlBMMQEAAADIAAUyACQDgKvKvAUSWsvFZADIAA==', 'base64')])
function city(own = false, bytes = TILE) {
  const c = new WebAssembly.Instance(module).exports
  c.bay_begin()
  c.fine_cells(1)
  if (own) loadSection(c, occupied, c.world_rules_load, 'occupied block')
  give(c, bytes)
  return c
}
/** What the page is told where the building has its own rooms. The panes keep the sealed colours: the harder case. */
const roomed = c => ({ ...c, bay_upper_window_at: () => 0 })

/** The front of the block and a good way in behind it. */
const BOX = [90, 100, 190, 270, 305, 270]
function field(kind) {
  const [x0, y0, z0, x1, y1, z1] = BOX, out = new Uint16Array((x1 - x0) * (y1 - y0) * (z1 - z0))
  let i = 0
  for (let y = y0; y < y1; y++) for (let z = z0; z < z1; z++) for (let x = x0; x < x1; x++) out[i++] = kind(x, y, z)
  return out
}
const changed = (a, b) => a.reduce((n, k, i) => n + (k !== b[i]), 0)
/** The pane nearest the middle of the third window of the second upper floor. */
function pane(c) {
  let best = null, near = Infinity
  for (let y = 170; y < 205; y++) for (let x = 180; x < 220; x++) for (let z = 198; z < 205; z++) {
    const far = Math.hypot(x - 197, y - 186)
    if (far < near && isSealedUpperWindowKind(c.world_kind(x, y, z))) { near = far; best = [x, y, z] }
  }
  assert.ok(best && near < 6, 'no sealed pane in the test window')
  return best
}

/** The page without paged bricks: the room before the crater, both kept in order. */
function play(c, seen = c) {
  const log = []
  const put = edit => { writeWorldEdit(c, edit); log.push(edit) }
  const rooms = createUpperWindowMaterializer({ getCore: () => seen, commitRoom: room => put(room.edit) })
  return { log, rooms, blast(at, radius) { const made = rooms.onBeforeBlast(at, radius); put(ball(...at, radius, 0)); return made } }
}
async function rejoin(edits, own = false) {
  const text = await encodeWorldSnapshot({ edits, look: 'day', physics: { gravityScale: 1, restitution: 0, timeScale: 1 }, rules: [] })
  const kept = await decodeWorldSnapshot(text)
  assert.deepEqual(stream(kept.edits), stream(edits))
  const c = city(own)
  for (const e of kept.edits) writeWorldEdit(c, e)
  return c
}

test('a building without rooms: the broken window opens on its one room, and it is there after a rejoin and an unload', async () => {
  const c = city(), before = field(c.world_kind), at = pane(c), game = play(c)
  const made = game.blast(at, 3)
  assert.deepEqual(made.map(r => r.key.split(':').slice(1).join(':')), ['0:2:2'])
  assert.ok(made[0].interiorCells > 5000 && made[0].convertedPaneCells > 50)
  assert.equal(c.world_kind(...at), AIR)
  // Sealed walls had stood right behind the pane. Now there is a room, with its floor and its back wall.
  const open = [at[0], made[0].query.originY + 18, 206]
  assert.notEqual(before[index(open)], AIR)
  assert.equal(c.world_kind(...open), AIR)
  assert.equal(c.world_kind(200, made[0].query.originY - 1, 212), made[0].spec.floorKind)
  const after = field(c.world_kind)
  assert.ok(changed(before, after) > 5000)

  const back = await rejoin(game.log)
  assert.equal(changed(after, field(back.world_kind)), 0, 'the rejoined world differs')
  // The tile goes and comes back under the same edits.
  assert.equal(back.bay_drop(0, 0, 10), 0)
  assert.ok(changed(after, field(back.world_kind)) > 0, 'the tile was still held')
  give(back)
  assert.equal(changed(after, field(back.world_kind)), 0, 'the reloaded tile differs')
  // A page that has just joined remembers no rooms. It may not stamp this one again over what was done in it.
  const later = play(back)
  assert.deepEqual(later.blast([at[0] + 5, at[1] + 3, at[2]], 3), [])
  assert.equal(later.log.length, 1)
})

test('a neighbouring tile can list another outline first without moving a door or changing a window', () => {
  const own = tile(true)
  // Give the same building a different range in the corner table.
  const start = own.length - 4 * 12
  const next = Buffer.concat([own.subarray(0, start), Buffer.alloc(4 * 12), own.subarray(start)])
  next.writeInt32LE(8, 13 * 4)
  next.writeInt32LE(4, start - 24)
  const a = city(true, own), b = city(true, next)
  assert.equal(b.bay_room_floor(180, 250), GROUND)
  if (a.bay_check_buildings) {
    for (const t of [own, next]) {
      const ptr = a.bay_room(t.length)
      new Uint8Array(a.memory.buffer, ptr, t.length).set(t)
      assert.equal(a.bay_check_buildings(), 0, 'the fitted door changed at a seam')
    }
  }
  for (const y of [105, 112, 121, 146, 154, 186]) {
    for (let x = 102; x < 258; x++) for (let z = 190; z <= 203; z++) {
      assert.equal(b.world_kind(x, y, z), a.world_kind(x, y, z), `different wall at ${x} ${y} ${z}`)
    }
  }
})

test('street trim keeps the sill and casing without drawing a made-up room over real windows', () => {
  // The same footprint with both plain windows and projecting bays.
  const home = tile(true)
  const materials = c => {
    const { data } = shopJoinery(c, 180, 120, [], [])
    return new Set(data.filter((_, i) => i % 20 === 3).map(v => -v))
  }
  const old = materials(city(false, home)), c = city(true, home), now = materials(c)
  assert.equal(c.bay_room_floor(180, 250), GROUND)
  for (const m of [10, 11, 26]) {
    assert.ok(old.has(m), `control needs the painted room or backing ${m}`)
    assert.ok(!now.has(m), `street panels hide the real room with material ${m}`)
  }
  for (const m of [12, 14, 15, 21]) assert.ok(now.has(m), `lost the window trim ${m}`)
  loadSection(c, placeRulesBin(), c.world_rules_load, 'restore shell')
  assert.deepEqual(materials(c), old)
})

test('the pane alone separates the real room from the street, including after a one-cell cut', () => {
  const old = city(), [x, y, z] = pane(old)
  const c = city(true)
  assert.equal(c.world_kind(x, y, z) & 15, 11)
  assert.notEqual(old.world_kind(x, y, z + 1), AIR, 'control lost its solid backing')
  for (let depth = z + 1; depth <= 206; depth++) {
    assert.equal(c.world_kind(x, y, depth), AIR, `backing behind occupied pane at depth ${depth}`)
  }
  writeWorldEdit(c, rows([x, x + 1, y, z, 0], [x, y, z, x + 1, y + 1, z + 1]))
  for (let depth = z; depth <= 206; depth++) assert.equal(c.world_kind(x, y, depth), AIR)
})

test('a building with its own rooms: every way to break a window only cuts, and it replays as the cut alone', async () => {
  const c = city(true), before = field(c.world_kind), at = pane(city()), game = play(c)
  const glass = c.world_kind(...at)
  assert.equal(glass & 15, 11)
  assert.ok(glass >>> 8 >= 248 && glass >>> 8 <= 253, 'room has a printed scene')
  assert.equal(c.bay_upper_window_at(...at), 0)
  assert.equal(c.world_kind(at[0], at[1], 206), AIR, 'room missing before the window broke')
  assert.deepEqual(game.blast(at, 3), [])
  assert.equal(game.rooms.onBreachAt(...at, 2), null)
  const [x, y, z] = at
  for (const cut of [
    ball(x + 6, y, z, 2, 0),
    rows([x + 8, x + 11, y, z, 0], [x + 8, y, z, x + 11, y + 1, z + 1]),
    boxes([x - 9, x - 6, y - 3, y + 3, z - 1, z + 1, 0], [x - 9, y - 3, z - 1, x - 6, y + 3, z + 1]),
  ]) assert.deepEqual(game.rooms.onBeforeEdit(cut), [])
  assert.equal(game.rooms.materializedCount, 0)
  assert.deepEqual(game.log.map(e => [...e.words]), [[0, ...at, 3, 0]], 'something besides the crater went into the world')
  // The crater alone, made in a world where nobody asked about windows.
  const plain = city(true)
  writeWorldEdit(plain, ball(...at, 3, 0))
  const after = field(c.world_kind)
  assert.equal(changed(after, field(plain.world_kind)), 0)
  assert.equal(c.world_kind(...at), AIR)
  assert.ok(changed(before, after) > 0)
  const back = await rejoin(game.log, true)
  assert.equal(changed(after, field(back.world_kind)), 0, 'the rejoined world differs')
  assert.equal(back.bay_drop(0, 0, 10), 0)
  assert.ok(changed(after, field(back.world_kind)) > 0)
  give(back)
  assert.equal(changed(after, field(back.world_kind)), 0, 'the reloaded tile differs')
})

test('the paged worker prepares the same room or none, and holds the same cells', async () => {
  const at = [...pane(city())]
  for (const own of [false, true]) {
    const c = city(own), maker = city(own)
    const r = new PagedRuntime(c, { levels: 1, words: 1 << 22, furniture: false, podium: false, fine: true }, async () => true)
    const seeds = []
    for (let sx = 1; sx < 5; sx++) for (let sy = 1; sy < 5; sy++) for (let sz = 2; sz < 5; sz++) {
      const n = maker.make_sector(sx, sy, sz, 0)
      const count = maker.paged_encode(sx, sy, sz, 0, n, 1, 0, 0, 0, 0, 0, 0)
      assert.ok(count > 0)
      seeds.push({ type: 'seed', x: sx, y: sy, z: sz, level: 0, data: new Uint32Array(maker.memory.buffer, maker.paged_packet(), count).slice(), ask: seeds.length + 1, provisional: 0 })
    }
    const reactions = []
    let turn = await r.run({ budget: 0, commands: seeds })
    assert.deepEqual(turn.rejected, [])
    const send = async command => {
      turn = await r.run({ budget: 0, commands: [command] })
      reactions.push(...turn.reactions)
      while (turn.remaining) { turn = await r.run({ budget: 0, commands: [] }); reactions.push(...turn.reactions) }
      return reactions.at(-1)
    }
    const hit = await send({ type: 'edit', intent: 1, group: 0, edit: ball(...at, 3, 0), request: { upper: true, impact: { at, radius: 3, rubble: false } } })
    assert.equal(hit.refused, undefined)
    const legacy = city(own), game = play(legacy)
    const made = game.blast(at, 3)
    assert.deepEqual(hit.rooms.map(m => m.key), made.map(m => m.key))
    assert.equal(hit.rooms.length, own ? 0 : 1)
    const breach = await send({ type: 'edit', intent: 2, group: 0, edit: { words: Int32Array.of(1, 0), box: [...at, at[0] + 1, at[1] + 1, at[2] + 1] }, request: { breach: { at, radius: 2 } } })
    assert.deepEqual(breach.rooms, [])
    const [x, y, z] = at
    let differ = 0, solid = 0
    for (let j = y - 16; j < y + 20; j++) for (let k = z - 4; k < z + 40; k++) for (let i = x - 20; i < x + 24; i++) {
      const held = c.paged_kind(i, j, k)
      solid += held !== 0
      differ += held !== legacy.world_kind(i, j, k)
    }
    assert.ok(solid > 0)
    assert.equal(differ, 0, `${own ? 'rooms of its own' : 'one stamped room'}: the worker holds other cells than the page's log`)
  }
})

test('nothing stamps a room without the core\'s word', () => {
  const c = city(), at = pane(c)
  for (const core of [roomed(c), { memory: c.memory, world_kind: c.world_kind }]) {
    const stamped = []
    const rooms = createUpperWindowMaterializer({ getCore: () => core, commitRoom: r => stamped.push(r) })
    assert.deepEqual(rooms.onBeforeBlast(at, 8), [])
    assert.equal(rooms.onBreachAt(...at, 3), null)
    assert.deepEqual(stamped, [])
  }
  // Even with the towers of the drawing tests allowed, the city's own answer stands.
  const lab = createUpperWindowMaterializer({ getCore: () => roomed(c), commitRoom: () => assert.fail('stamped'), allowFallbackGrid: true })
  assert.deepEqual(lab.onBeforeBlast(at, 8), [])
  // And no page or place turns that grid on.
  const using = []
  for (const dir of ['../page', '../../games', '../../kits']) {
    const root = new URL(dir, import.meta.url).pathname
    for (const name of readdirSync(root, { recursive: true })) {
      if (!name.endsWith('.ts') || name.includes('node_modules') || name.endsWith('upper-window.ts')) continue
      const text = readFileSync(join(root, name), 'utf8')
      if (/allowFallbackGrid|fallbackUpperWindowQuery/.test(text)) using.push(name)
    }
  }
  assert.deepEqual(using, [])
})

function index([x, y, z]) {
  const [x0, y0, z0, x1, , z1] = BOX
  return ((y - y0) * (z1 - z0) + z - z0) * (x1 - x0) + x - x0
}
