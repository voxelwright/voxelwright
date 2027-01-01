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

/** `trim: false` has the near sectors made of whole cells only. */
async function cores(resident: boolean, trim = true) {
  const physics = city(), store = city(), page = city()
  page.fine_cells(1)
  const run = new PagedRuntime(store, { levels: 1, words: 1 << 22, furniture: false, podium: false, fine: true, houseQuarters: 1 }, async () => true)
  /** The unbroken sectors as the sector workers make them, before a break or after it. */
  const load = async () => {
    const maker = city()
    maker.fine_cells(Number(trim))
    maker.house_quarters(Number(trim))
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
  const patches: { patch: Uint32Array; damage: Uint32Array }[] = [], log = { edits: 0, stamped: 0, ms: 0 }
  const send = async (command: object) => {
    const from = performance.now()
    const r = await run.run({ commands: [{ ...command, intent: ++intent }], budget: 0 } as any)
    log.ms = performance.now() - from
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

/** A cell of trim (bricks near: an unloaded one answers with its survey until it is written), and what the survey has under it. */
function trimCell(c: { store: Core; physics: Core }, want: (under: number) => boolean) {
  for (const p of each()) if (p[1] > GROUND + 4 && c.store.paged_kind(...p) & FINE && want(c.physics.world_kind(...p))) return p
  return assert.fail('no such trim in the test window')
}
const piece = ([x, y, z]: P) => fineRows(Int32Array.of(x * 4, x * 4 + 2, y * 4, z * 4, 10), [x, y, z, x + 1, y + 1, z + 1])

const one = ([x, y, z]: P, kind: number) => rows(Int32Array.of(x, x + 1, y, z, kind), [x, y, z, x + 1, y + 1, z + 1])
const round = ([x, y, z]: P) => [x - 16, y - 16, z - 16, x + 16, y + 16, z + 16]
/** Another cell of the same brick, and a write that changes it: the whole brick is told of for it. */
function beside(c: { store: Core }, at: P) {
  const corner = at.map(v => v & ~3) as P
  if (corner.every((v, a) => v === at[a])) corner[0]++
  return one(corner, c.store.paged_kind(...corner) ? 0 : 7)
}

/** A pane under trim, and two blasts that break it and leave its trim drawn: `near` changes the picture of its brick, `far` no cell of it. */
let found: Promise<{ at: P; drawn: number; near: Edit; far: Edit }> | undefined
const pane = () => found ??= (async () => {
  const c = await cores(true)
  // One cell of glass goes further than wood from the same blast.
  const at = trimCell(c, k => (k & 15) === GLASS), brick = at.map(v => v & ~3) as P
  const cells = (s: Core) => Array.from({ length: 64 }, (_, i) => s.paged_kind(brick[0] + i % 4, brick[1] + (i >> 4), brick[2] + (i >> 2 & 3)))
  const was = cells(c.store), drawn = c.store.paged_kind(...at)
  let near: Edit | undefined, far: Edit | undefined
  for (let d = 1; d < 12 && !far; d++) {
    const hit: P = [at[0], at[1], at[2] - d], s = city(), probe = await cores(true), e = ball(...hit, 3, 0)
    s.bodies_blast(...hit, 3, -1, 0)
    await probe.edit(e)
    if (s.world_kind(...at) || probe.store.paged_kind(...at) !== drawn) continue
    if (cells(probe.store).some((k, i) => k !== was[i])) near = e
    else far = e
  }
  assert.ok(near && far, 'no blast breaks the pane and leaves its trim')
  return { at, drawn, near, far }
})()

for (const resident of [false, true]) {
  const where = resident ? 'near' : 'unloaded'
  test(`a pane broken under trim that stays drawn is air to the page, and comes back only with its group (${where})`, async () => {
    const { at, drawn, near } = await pane(), c = await cores(resident)
    assert.ok(c.page.world_stops(...at))
    await c.edit(near, 7)
    assert.equal(c.store.paged_kind(...at), drawn)
    assert.equal(c.page.world_kind(...at), 0, 'the pane stands before its group is gone')
    await c.retire(7, round(at))
    assert.ok(c.page.world_stops(...at), 'the pane did not come back')
    await c.edit(near)
    assert.equal(c.store.paged_kind(...at), drawn, 'the picture changed')
    assert.equal(c.page.world_kind(...at), 0)
    // And a later write beside it does not bring it back.
    const sent = c.patches.length
    await c.edit(beside(c, at))
    assert.ok(c.patches.length > sent, 'the later write changed nothing')
    assert.equal(c.page.world_kind(...at), 0)
  })

  test(`a pane that a group broke and then a lasting blast stays broken without the group (${where})`, async () => {
    const { at, drawn, near, far } = await pane()
    for (const last of [far, near]) {
      const c = await cores(resident)
      await c.edit(near, 7)
      await c.edit(last)
      assert.equal(c.page.world_kind(...at), 0)
      await c.retire(7, round(at))
      assert.equal(c.page.world_kind(...at), 0, 'the pane came back with the group')
      assert.equal(c.store.paged_kind(...at), drawn, 'the picture changed')
      await c.edit(beside(c, at))
      assert.equal(c.page.world_kind(...at), 0, 'the pane came back with a later write')
    }
  })

  test(`a pane breaks in a brick that a group covers, beside it or over it (${where})`, async () => {
    const { at, far } = await pane()
    for (const over of [false, true]) {
      const c = await cores(resident)
      await c.edit(over ? one(at, 7) : beside(c, at), 7)
      assert.ok(c.page.world_stops(...at))
      await c.edit(far)
      if (!over) assert.equal(c.page.world_kind(...at), 0, 'the page was not told')
      await c.retire(7, round(at))
      assert.ok(c.store.paged_kind(...at) & FINE)
      assert.equal(c.page.world_kind(...at), 0, 'the pane came back with the group')
    }
  })

  test(`a pane that only a group broke comes back where nothing else of its brick changed (${where})`, async () => {
    const { at, far } = await pane()
    for (const write of [false, true]) {
      const c = await cores(resident), was = c.page.world_kind(...at)
      await c.edit(far, 7)
      assert.equal(c.page.world_kind(...at), 0)
      if (write) await c.edit(beside(c, at))
      assert.equal(c.page.world_kind(...at), 0)
      await c.retire(7, round(at))
      assert.equal(c.page.world_kind(...at), was, 'the pane is gone with the group')
    }
  })

  test(`a finer edit that changes nothing leaves trim as it was (${where})`, async () => {
    const c = await cores(resident), probe = await cores(true), at = trimCell(probe, k => k === 0)
    const cut = (i: number) => fineRows(Int32Array.of(at[0] * 4 + i % 4, at[0] * 4 + i % 4 + 1, at[1] * 4 + (i >> 4), at[2] * 4 + (i >> 2 & 3), 0), [...at, at[0] + 1, at[1] + 1, at[2] + 1] as any)
    let empty = -1
    for (let i = 0; i < 64 && empty < 0; i++) {
      const sent = probe.patches.length
      await probe.edit(cut(i))
      if (probe.patches.length === sent) empty = i
    }
    assert.ok(empty >= 0, 'no empty quarter in the trim')
    await c.edit(cut(empty))
    assert.equal(c.patches.length, 0, 'the cut changed something')
    await c.edit(beside(c, at))
    assert.ok(c.patches.length > 0)
    assert.ok(!c.page.world_stops(...at), 'trim nobody touched stops a body')
  })

  test(`a group's piece of quarter cells on trim goes with the group (${where})`, async () => {
    const c = await cores(resident), at = trimCell(await cores(true), k => k === 0)
    await c.edit(beside(c, at))
    assert.ok(!c.page.world_stops(...at))
    await c.edit(piece(at), 7)
    assert.ok(c.page.world_stops(...at))
    await c.retire(7, round(at))
    assert.ok(!c.page.world_stops(...at), 'the trim is a piece without its group')
    await c.edit(piece(at))
    assert.ok(c.page.world_stops(...at))
  })
}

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

// How long the world worker takes over one break near a house with trim, as so many times the same break of the same house
// made of whole cells, where nothing is asked of the survey: two times of one run, so that a slow machine is slow in both.
// THE GOAL IS NOT MET. `goal` is what the break cost before the page was told what is behind trim (#3126), and a tenth
// more. `now` is what it has cost since. Against main that was 14 to 39% over up to radius 20 (1.5 to 4.6 ms), and
// 33 ms over at radius 32, which is too slow to time here. `most` is no goal: it only keeps the cost from growing, with
// room for noise. Bring it down with the cost.
const COST = [
  { radius: 6, goal: 7.1, now: 7.6, most: 10 },
  { radius: 12, goal: 5.4, now: 6.2, most: 7.5 },
  { radius: 20, goal: 2.9, now: 2.9, most: 3.5 },
]
test('a break near trim takes the world worker no longer than it did at #3141, which is over the goal', async t => {
  for (const { radius, goal, now, most } of COST) {
    // The quickest of each: whatever else the machine does only ever adds.
    const best = [Infinity, Infinity]
    for (let i = 0; i < 12; i++) for (const whole of [0, 1]) {
      const c = await cores(true, !whole)
      await c.edit(ball(160, 130, 202, radius, 0))
      if (i > 1) best[whole] = Math.min(best[whole]!, c.log.ms)
    }
    const times = best[0]! / best[1]!
    t.diagnostic(`radius ${radius}: ${times.toFixed(2)} times (${best[0]!.toFixed(2)} ms and ${best[1]!.toFixed(2)} ms); ${now} when written, at most ${most}, the goal ${goal}`)
    assert.ok(times <= most, `radius ${radius}: a break near trim takes ${times.toFixed(2)} times one without, over ${most}`)
  }
})
