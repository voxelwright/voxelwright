// Whether the building walker (test/lib/walker.mjs, #2580) tells a stair that can be walked from one that cannot. A made-up
// building of boxes with a street door, a hall and two flights a floor; the page's own person over the real core walks in, up to
// the top landing and back out. Then the same building with something wrong with it.
//
//   node --test test/walk-stairs.mjs [CORE_WASM=another/core.wasm]
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createLab, openCore } from './lib/drive-lab.mjs'
import { explain, openPlans, visit, wayUp } from './lib/walker.mjs'

const module = openCore(process.env.CORE_WASM || undefined)
const X = 1000, Z = 4000, Y = 2400, PITCH = 32, RUN = 32, STOREYS = 3, WALL = 7
/** A box from the front of the stair: across it, over the street and into the building. */
const box = (u0, u1, y0, y1, d0, d1, kind = WALL) => [X + u0, X + u1, Y + y0, Y + y1, Z + d0, Z + d1, kind]
const at = (u, d) => [X + u, Z + d]

/** Lanes at -13 to -1 (up) and 1 to 13 (on up), eight treads of 4 each, a platform behind them; a hall in front; the door at -40. */
function building() {
  const out = [box(-300, 300, -3, 0, -300, 300, 6)]
  for (let n = 0; n < STOREYS; n++) {
    const low = n * PITCH
    if (n) out.push(box(-40, 40, low - 3, low, -40, 0))
    out.push(box(-15, -13, low, low + PITCH, 0, RUN + 14), box(13, 15, low, low + PITCH, 0, RUN + 14), box(-15, 15, low, low + PITCH, RUN + 14, RUN + 16))
    out.push(box(-40, -38, low, low + PITCH, -40, 48), box(38, 40, low, low + PITCH, -40, 48))
    if (n) out.push(box(-40, 40, low, low + PITCH, -42, -40)); else out.push(box(-40, -6, 0, PITCH, -42, -40), box(6, 40, 0, PITCH, -42, -40), box(-6, 6, 22, PITCH, -42, -40))
    if (n === STOREYS - 1) continue
    for (let i = 0; i < RUN / 4; i++) {
      const up = low + 2 * (i + 1), on = low + PITCH - 2 * i
      out.push(box(-13, -1, up - 3, up, i * 4, i * 4 + 4), box(1, 13, on - 3, on, i * 4, i * 4 + 4))
    }
    out.push(box(-13, 13, low + 13, low + 16, RUN, RUN + 14), box(-1, 1, low, low + PITCH, 0, RUN))
  }
  return out
}
const numbers = [0, ...at(0, -60), ...at(0, 16), ...at(0, -40), ...at(0, -7), ...at(0, -7), ...at(-7, -7), ...at(-7, RUN + 7), ...at(7, RUN + 7), ...at(7, -7), ...Array.from({ length: STOREYS }, (_, n) => Y + n * PITCH - 1)]
const [PLAN] = openPlans(`00ff open ${numbers.join(' ')}\n00fe low-roof\n`)
const walk = (boxes, pace) => visit(createLab(module, boxes).core, PLAN, { pace })

test('a route is read as fit_rooms writes it', () => {
  assert.equal(openPlans('00fe low-roof\n').length, 0)
  assert.throws(() => openPlans('00fd open 1 2 3'), /not a building's route/)
  assert.deepEqual(PLAN.approach, at(0, -60))
  assert.equal(PLAN.route.length, 7)
  assert.equal(wayUp(PLAN).length, 4 + 5 * (STOREYS - 1))
})

for (const pace of ['walk', 'jog']) test(`in at the door, up every flight, and back out to the street, at a ${pace}`, async () => {
  const r = await walk(building(), pace)
  assert.equal(r.outcome, 'passed', JSON.stringify(r))
  assert.equal(r.top, STOREYS - 1)
  assert.ok(r.returned)
  assert.equal(r.lowest, PITCH - 3)
  assert.deepEqual(r.reached.map(([way, n]) => `${way} ${n}`), ['up 0', 'up 1', 'up 2', 'down 1', 'down 0'])
  for (const [, n, feet] of r.reached) assert.ok(Math.abs(feet - Y - n * PITCH) < 1, `floor ${n} at ${feet - Y}`)
})

test('the last step down reaches the column where the player actually started', async () => {
  const boxes = [...building(), box(-25, 16, 0, 2, -72, -50)]
  const r = await visit(createLab(module, boxes).core, { ...PLAN, approach: at(16, -60) })
  assert.ok(Math.abs(r.start[1] - Y) < 0.5)
  assert.equal(r.outcome, 'passed', JSON.stringify(r.stopped))
  assert.ok(r.returned)
})

test('a slab across the second flight is a blocked building, and says where', async () => {
  const r = await walk([...building(), box(-13, -1, PITCH, 2 * PITCH, 12, 14)])
  assert.equal(r.outcome, 'blocked', JSON.stringify(r.stopped))
  assert.equal(r.top, 1)
  assert.equal(r.stopped.stage, 'flight 2')
  assert.equal(r.stopped.met, 'wall')
  assert.equal(r.stopped.at[2], Z + 12)
})

test('a door that was never opened stops them outside', async () => {
  const r = await walk([...building(), box(-6, 6, 0, 22, -42, -40)])
  assert.equal(r.outcome, 'blocked', JSON.stringify(r.stopped))
  assert.equal(r.stopped.stage, 'door')
  assert.equal(r.top, -1)
})

test('a screen in the hall with room to pass it is the steering, not the building', async () => {
  const r = await walk([...building(), box(-16, 16, 0, 24, -26, -24)])
  assert.equal(r.outcome, 'steering', JSON.stringify(r.stopped))
  assert.equal(r.stopped.stage, 'lobby')
})

// (Seen in four of the first 92 buildings walked: a pitched roof is filled down to the top of the wall, into the top floor.)
for (const [high, name] of [[15, 'too low to stand up under'], [4, 'too low to get under']]) test(`a ceiling ${name} is a blocked building`, async () => {
  const top = (STOREYS - 1) * PITCH, r = await walk([...building(), box(-40, 40, top + high, top + PITCH, -40, 48)])
  assert.equal(r.outcome, 'blocked', JSON.stringify(r.stopped))
  assert.equal(r.top, STOREYS - 2)
  assert.equal(r.stopped.headroom, high)
})

test('a landing that is not there is no arrival', async () => {
  const whole = building(), top = (STOREYS - 1) * PITCH, gone = whole.filter((b) => !(b[2] === Y + top - 3 && b[4] === Z - 40))
  assert.equal(gone.length, whole.length - 1)
  const r = await walk(gone)
  assert.notEqual(r.outcome, 'passed')
  assert.equal(r.top, STOREYS - 2)
})

test('a way on is told from none by the cells alone', () => {
  const solid = (wall) => (x, y, z) => (y < 0 || wall(x, y, z) ? 1 : 0)
  const said = (wall) => explain(solid(wall), [0.5, 0, 0.5], [20, 0], 0).why
  assert.equal(said(() => false), 'steering')
  assert.equal(said((x) => x === 10), 'blocked')
  assert.equal(said((x, _y, z) => x === 10 && Math.abs(z) < 20), 'steering')
  assert.equal(said((x, _y, z) => x === 10 && Math.abs(z) > 1), 'tight')
})

test('an edit to the real city walker runs this check and a missing release fails before walking', async t => {
  const { covering } = await import('./changed.mjs')
  const { openCity } = await import('./lib/city-core.mjs')
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  for (const file of ['walk-buildings', 'lib/city-core', 'lib/walker', 'walk-stairs']) {
    assert.ok(covering([`engine/test/${file}.mjs`]).names.has('walk-stairs'), file)
  }
  const dir = mkdtempSync(join(tmpdir(), 'missing-city-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  await assert.rejects(openCity(dir, new Uint8Array()), /no release in/)
})

test('a clock tick between loading and dropping tiles cannot take away the ground at the stair', async t => {
  const { createResidency } = await import('../page/bay/residency.ts')
  const { streamGround } = await import('./lib/city-core.mjs')
  const dropped = [], levels = [{ size: 2500, gstep: 10 }]
  const core = { memory: new WebAssembly.Memory({ initial: 1 }), bay_room: () => 8, bay_load: () => 0,
    bay_drop(x, z, step) { dropped.push([x, z, step]) } }
  const bay = createResidency({ STREAM: true, owns: true, HOLD: { pageKeep: [18] } },
    { where: async () => ({ levels }) }, { levels: () => levels }, { tileBuild: new WeakMap() },
    { acquireTile: async () => ({ body: new ArrayBuffer(64), release() {} }), tileCache: { isBreadcrumbTile: () => false } },
    { failed: 0 }, [core], async () => {}, {})
  let now = 100
  t.mock.method(Date, 'now', () => now)
  const visit = (x) => streamGround(bay, core, x, 0)
  // Force a tick just inside either eviction call, after the caller has already supplied its arguments.
  const { forget, releaseMakerTiles } = bay
  bay.releaseMakerTiles = (...args) => { now++; return releaseMakerTiles(...args) }
  bay.forget = (...args) => { now++; return forget(...args) }
  bay.underfoot = (c, x, z) => bay.need(c, x - 2000, z - 2000, x + 2000, z + 2000, 1)
  assert.equal(await visit(0), 0)
  assert.ok(bay.holds(core, -2000, -2000, 2000, 2000, 1))
  // A move to the next block shares two tiles. Only the other two should leave, even within one millisecond.
  bay.forget = forget
  bay.releaseMakerTiles = releaseMakerTiles
  assert.equal(await visit(2500), 2)
  assert.deepEqual(dropped.sort((a, b) => a[1] - b[1]), [[-2500, -2500, 10], [-2500, 0, 10]])
  assert.ok(bay.holds(core, 500, -2000, 4500, 2000, 1))
  assert.equal(bay.releaseMakerTiles(core), 4, 'the last visit released all pins')
  await assert.rejects(streamGround({ ...bay, holds: () => false }, core, 0, 0), /did not stay/)
  assert.equal(bay.releaseMakerTiles(core), 4, 'a failed check also released its pins')
  let tries = 0
  core.bay_load = () => {
    if (++tries === 2) throw new Error('one tile did not load')
    return 0
  }
  await assert.rejects(visit(0), /did not come: failed/)
  assert.equal(bay.releaseMakerTiles(core), 3, 'a partial load released the three tiles that came')
})
