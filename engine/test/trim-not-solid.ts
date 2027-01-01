// The quarter-cell trim of a whole building is drawn and stops nobody: physics has none of it (#3126). The page asks its
// own copy of the ground for the camera, feet, climbing and aim. A break sends that copy whole bricks as they are
// drawn, trim and all, and it must go on answering as the physics does.
//
// Three cores hold one building made from rules, as in a game: the mover's, the world worker's and the page's own.
//
//   node --test test/trim-not-solid.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { placeRulesBin } from '../sf/place-rules.ts'
import { encodeHouses, give as loadSection } from '../sf/houses.ts'
import { ball, boxes, fineRows, rows } from '../page/edits.ts'
import type { Edit } from '../page/edits.ts'
import { confirmPatch } from '../page/paged-bricks.ts'
import { PagedRuntime } from '../page/paged-runtime.ts'
import { read } from '../page/told.ts'

type P = [number, number, number]
// The core's own exports, which the page types one caller at a time.
type Core = any
const module = new WebAssembly.Module(readFileSync(process.env.TRIM_CORE ?? new URL('../page/core.wasm', import.meta.url)))
const FINE = 64, RUBBLE = 16, GLASS = 11, GROUND = 100
const [X0, Z0, X1, Z1] = [100, 200, 260, 400] as const
PagedRuntime.turnMs = Infinity

/** Flat ground and one lot, as a tile of the bake's own shape (building-damage.mjs). */
function tile() {
  const gw = 65, tw = 128, out = Buffer.alloc(64 + gw * gw * 2 + tw * tw * 4 + 24 + 48)
  let at = 0
  const i32 = (...v: number[]) => { for (const n of v) at = out.writeInt32LE(n, at) }
  i32(0x31594142, 0, 0, 640, 10, gw, 0, 0, 5, tw, 0, 0, 1, 4, 0, 0)
  for (let i = 0; i < gw * gw; i++) at = out.writeInt16LE(GROUND, at)
  for (let z = 0; z < tw * 5; z += 5) for (let x = 0; x < tw * 5; x += 5) at = out.writeInt16LE(x >= X0 && x < X1 && z >= Z0 && z < Z1 ? 300 : -32768, at)
  out.fill(6, at, at += tw * tw)
  out.fill(3, at, at += tw * tw)
  i32(0, 4, 7 | 6 << 8, 9 | 1 << 8, 35 | 40 << 8 | 7 << 24, GROUND)
  i32(X0, Z0, 3, X1, Z0, 1, X1, Z1, 1, X0, Z1, 5)
  assert.equal(at, out.length)
  return out
}
const TILE = tile(), FLAT = Array(9).fill(0)
const WHOLE = Buffer.concat([placeRulesBin(), encodeHouses([{
  id: 'whole', replaces: [X0, Z0, X1, Z1], corner: [X0, Z0], toward: [X1, Z0], depth: Z1 - Z0, style: 'BrickCommercial', floors: 4,
  streets: ['front'], trade: 'cafe', seed: 7, scheme: 0, foot: GROUND + 1, ground: { front: FLAT, left: FLAT, right: FLAT, back: FLAT },
}])])
function city(): Core {
  const c = new WebAssembly.Instance(module).exports as Core
  c.bay_begin()
  loadSection(c, WHOLE, c.world_rules_load, 'whole building')
  const at = c.bay_room(TILE.length)
  new Uint8Array(c.memory.buffer, at, TILE.length).set(TILE)
  assert.equal(c.bay_load(), 1)
  return c
}

/** The shop front and the storey over it, and a good way in. */
const BOX = [100, 96, 184, 228, 176, 232] as const
function* each() {
  for (let y = BOX[1]; y < BOX[4]; y++) for (let z = BOX[2]; z < BOX[5]; z++) for (let x = BOX[0]; x < BOX[3]; x++) yield [x, y, z] as P
}

async function cores(resident: boolean) {
  const physics = city(), store = city(), page = city()
  page.fine_cells(1)
  const run = new PagedRuntime(store, { levels: 1, words: 1 << 22, furniture: false, podium: false, fine: true, houseQuarters: 1 }, async () => true)
  /** The unbroken sectors as the sector workers make them, before a break or after it. */
  const load = async () => {
    const maker = city()
    maker.fine_cells(1)
    maker.house_quarters(1)
    assert.equal(maker.paged_open(1 << 22), 1)
    for (let y = BOX[1] >> 6; y <= (BOX[4] - 1) >> 6; y++) for (let z = BOX[2] >> 6; z <= (BOX[5] - 1) >> 6; z++) for (let x = BOX[0] >> 6; x <= (BOX[3] - 1) >> 6; x++) {
      const n = maker.paged_make_sector(x, y, z, 0, 0)
      assert.ok(n >= 0)
      const data = new Uint32Array(maker.memory.buffer, maker.paged_packet() >>> 0, n).slice()
      const r = await run.run({ commands: [{ type: 'seed', level: 0, x, y, z, ask: 0, provisional: 0, data }], budget: 0 } as any)
      assert.deepEqual(r.rejected, [])
    }
  }
  if (resident) await load()
  let intent = 0
  const patches: { patch: Uint32Array; damage: Uint32Array }[] = [], log = { edits: 0, stamped: 0 }
  const send = async (command: object) => {
    const r = await run.run({ commands: [{ ...command, intent: ++intent }], budget: 0 } as any)
    assert.equal(r.remaining, 0)
    for (const a of r.reactions as any[]) {
      assert.equal(a.refused, undefined)
      if (!a.patch) continue
      assert.equal(confirmPatch(page, a.patch, a.damage), 1, 'the page refused a confirmed patch')
      patches.push({ patch: a.patch, damage: a.damage })
    }
  }
  const edit = (e: Edit, group = 0) => send({ type: 'edit', group, edit: e })
  const hear = async (n: number) => {
    const told = read(new Uint32Array(physics.memory.buffer, physics.bodies_words(), n).slice()) as any
    for (const e of told.edits) { log.edits++; await edit(e.boxes ? boxes(e.runs, e.box) : rows(e.runs, e.box)) }
    const m = physics.bodies_rubble_stamp_drain()
    if (m <= 0) return
    const words = new Int32Array(physics.memory.buffer, physics.bodies_rubble_stamp_ptr(), m).slice(), id = physics.bodies_rubble_stamp_batch_id()
    const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]
    for (let i = 2; i < words.length; i += 5) {
      const v = [words[i]!, words[i + 2]!, words[i + 3]!, words[i + 1]!, words[i + 2]! + 1, words[i + 3]! + 1]
      for (let a = 0; a < 3; a++) { box[a] = Math.min(box[a]!, v[a]!); box[a + 3] = Math.max(box[a + 3]!, v[a + 3]!) }
    }
    log.stamped += (words.length - 2) / 5
    await send({ type: 'rubbleStamp', box, words })
    physics.bodies_rubble_stamp_ack(id)
  }
  return {
    physics, store, page, patches, log, edit, load,
    retire: (group: number, box: number[]) => send({ type: 'edit', group: 0, edit: { words: Int32Array.of(1, 0), box }, request: { retire: group } }),
    /** In the game's order: the world worker and the page, then the solver, whose own edits come back. */
    async strike(at: P, radius: number, seconds = 0) {
      await edit(ball(...at, radius, 0))
      await hear(physics.bodies_blast(...at, radius, -1, 0))
      for (let i = 0; i < Math.round(seconds * 60); i++) await hear(physics.bodies_advance(1 / 60))
    },
  }
}

/** Cells that stop a body in one copy only, and what the picture has there. Counts, never arrays of cells. */
function compare(page: Core, physics: Core, store: Core) {
  const out = { pageOnly: 0, pageOnlyTrim: 0, physicsOnly: 0, where: [] as string[] }
  for (const p of each()) {
    const a = page.world_stops(...p), b = physics.world_stops(...p)
    if (a === b) continue
    const drawn = store.paged_kind(...p)
    if (a) { out.pageOnly++; if (drawn & FINE) out.pageOnlyTrim++ } else out.physicsOnly++
    if (out.where.length < 8) out.where.push(`${p} page ${page.world_kind(...p)} physics ${physics.world_kind(...p)} drawn ${drawn}`)
  }
  return out
}

for (const resident of [false, true]) test(`after a break the page stops a body where physics does (${resident ? 'near' : 'unloaded'} bricks)`, async () => {
  const c = await cores(resident), survey = city()
  const before = compare(c.page, c.physics, c.store)
  assert.equal(before.pageOnly + before.physicsOnly, 0, 'the copies differ before any break')
  await c.strike([140, 125, 202], 5, 2)
  await c.strike([176, 128, 202], 6, 2)
  await c.strike([150, 158, 200], 4, 2)
  const after = compare(c.page, c.physics, c.store)
  const n = { trim: 0, glassGone: 0, glassBack: 0, gone: 0, wall: 0, wallLost: 0, rubble: 0, rubbleLost: 0 }
  for (const p of each()) {
    const drawn = c.store.paged_kind(...p), page = c.page.world_kind(...p), body = c.physics.world_kind(...p), was = survey.world_kind(...p)
    if (drawn & FINE) {
      n.trim++
      // What stood under the trim and is broken may not come back with the survey.
      if (was && !body) { n.glassGone++; if (page) n.glassBack++ }
    } else if (!drawn && was && !body) n.gone++
    else if (drawn && drawn === was) { n.wall++; if (page !== drawn) n.wallLost++ }
    else if (drawn & RUBBLE) { n.rubble++; if (page !== drawn) n.rubbleLost++ }
  }
  assert.ok(c.patches.length > 0 && n.trim > 100 && n.gone > 100 && n.wall > 1000, 'nothing to compare')
  assert.equal(after.pageOnlyTrim, 0, `${after.pageOnlyTrim} cells of trim stop a body only in the page`)
  assert.equal(n.glassBack, 0, 'a broken pane is solid again behind its trim')
  assert.equal(n.wallLost + n.rubbleLost, 0, 'a whole cell reads as another than is drawn')
  assert.equal(after.pageOnly + after.physicsOnly, 0, after.where.join('\n'))
})

test('a brick told of again for what broke behind its trim is drawn as it was', async () => {
  const near = await cores(true), late = await cores(false), made = await cores(true)
  for (const c of [near, late]) await c.strike([140, 125, 202], 5)
  await late.load()
  let differ = 0, lost = 0, trim = 0
  for (const p of each()) {
    const drawn = near.store.paged_kind(...p), was = made.store.paged_kind(...p)
    differ += Number(drawn !== late.store.paged_kind(...p))
    // Trim is drawn until an edit takes that very cell: it is never another word.
    if (was & FINE) { trim++; lost += Number(drawn !== was && drawn & FINE) }
  }
  assert.ok(trim > 100)
  assert.equal(differ, 0, 'a sector that comes after the break is drawn otherwise')
  assert.equal(lost, 0, 'trim is drawn as another thing')
})

/** A cell of trim, and what the survey has under it. */
function trimCell(c: { store: Core; physics: Core }, want: (under: number) => boolean) {
  for (const p of each()) if (p[1] > GROUND + 4 && c.store.paged_kind(...p) & FINE && want(c.physics.world_kind(...p))) return p
  return assert.fail('no such trim in the test window')
}
const piece = ([x, y, z]: P) => fineRows(Int32Array.of(x * 4, x * 4 + 2, y * 4, z * 4, 10), [x, y, z, x + 1, y + 1, z + 1])

test('a pane broken under trim that stays drawn is air to the page, and comes back only with its group', async () => {
  const c = await cores(true)
  // One cell of glass goes further than wood from the same blast.
  const at = trimCell(c, k => (k & 15) === GLASS), drawn = c.store.paged_kind(...at)
  const from = [1, 2, 3, 4, 5, 6, 7, 8].map(d => [at[0], at[1], at[2] - d] as P)
  let hit: P | undefined
  for (const q of from) {
    const s = city(), probe = await cores(true)
    s.bodies_blast(...q, 3, -1, 0)
    await probe.edit(ball(...q, 3, 0))
    if (!s.world_kind(...at) && probe.store.paged_kind(...at) === drawn) { hit = q; break }
  }
  assert.ok(hit, 'no blast breaks the pane and leaves its trim')
  assert.ok(c.page.world_stops(...at))
  await c.edit(ball(...hit, 3, 0), 7)
  assert.equal(c.store.paged_kind(...at), drawn)
  await c.retire(7, [at[0] - 16, at[1] - 16, at[2] - 16, at[0] + 16, at[1] + 16, at[2] + 16])
  assert.ok(c.page.world_stops(...at), 'the pane did not come back')
  await c.edit(ball(...hit, 3, 0))
  assert.equal(c.store.paged_kind(...at), drawn, 'the picture changed')
  assert.equal(c.page.world_kind(...at), 0)
  // And a later write beside it does not bring it back.
  await c.edit(rows(Int32Array.of(1, 1, at[0], at[0] + 1, at[1] + 1, at[2], 0), [at[0], at[1] + 1, at[2], at[0] + 1, at[1] + 2, at[2] + 1]))
  assert.equal(c.page.world_kind(...at), 0)
})

test('a piece a player makes of quarter cells is solid to the page, as before', async () => {
  const c = await cores(true)
  // In the air, and in a cell that has trim: either is the player's from then on.
  const air: P = [150, 130, 190], held = trimCell(c, k => k === 0)
  for (const at of [air, held]) {
    await c.edit(piece(at))
    assert.ok(c.store.paged_kind(...at) & FINE)
    assert.equal(c.page.world_kind(...at), c.store.paged_kind(...at))
    assert.ok(c.page.world_stops(...at))
  }
  await c.edit(ball(air[0] + 3, air[1], air[2], 1, 0))
  assert.ok(c.page.world_stops(...air))
})
