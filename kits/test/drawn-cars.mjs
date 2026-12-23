// The cars the street only draws are solid to somebody thrown among them (#1405): what the page tells the solver of each
// is where it is drawn, and the real core stops a body with it.
//
//   node kits/test/drawn-cars.mjs        (needs a built core)
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { unrun } from '../../engine/page/runs.ts'
import { read } from '../../engine/page/told.ts'
import { createWasmRagdollCallbacks, RagdollLiveController } from '../../engine/page/ragdoll-live.ts'
import { BONE } from '../../engine/page/ragdoll-bridge.ts'
import { createDrawnCars, outlineOf } from '../open-world/street/drawn-cars.ts'
import { rotate, turnOf } from '../open-world/street/models-render.ts'

let checks = 0
const ok = (what) => { checks++; console.log(`  ok  ${what}`) }
const page = (path) => readFileSync(new URL('../../engine/page/' + path, import.meta.url))
const HEAD = 12
const fleet = ['furia', 'hoshi_wrt', 'toro_furia_60', 'paymo', 'bus', 'streetcar', 'scooter'].map((id) => {
  const spec = JSON.parse(page(`valet/${id}.json`))
  return { ...spec, id, front: spec.motor.front, long: spec.size[0], wide: spec.size[2] }
})
const [sport] = fleet
const driving = (model, x, z, more = {}) => ({ model, x, y: 2400, z, heading: 0, pitch: 0, roll: 0, v: 0, lifecycle: { kind: 'driving' }, ...more })

/** The street's telling of these cars, with a grid that leaves the choice of the near ones to it. */
function street(records, enabled = true, clock = { t: 0 }) {
  const tc = {
    simTimeNow: () => clock.t,
    hooks: { isEnabled: () => enabled }, ensureAllVehicleGrid() {}, vehSlotScratch: new Uint32Array(256), vehicles: { records },
    allVehicleGrid: { queryAabb: (_x0, _z0, _x1, _z1, out) => { records.forEach((_, k) => { out[k] = k }); return records.length } },
  }
  const { drawnCars, decks } = createDrawnCars(tc)
  return Object.assign(drawnCars, { decks })
}

/** The words, read as drawn.rs reads them. */
function cars(words) {
  const out = []
  for (let at = 0; at < words.length;) {
    const n = words[at + 11], w = [...words.subarray(at, at + HEAD)]
    out.push({ at: w.slice(0, 3), rot: w.slice(3, 7), vel: w.slice(7, 10), turning: w[10], rows: Array.from({ length: n }, (_, y) => [...words.subarray(at + HEAD + y * 4, at + HEAD + y * 4 + 4)]) })
    at += HEAD + n * 4
  }
  return out
}

// ── 1. The outline is the drawn cells' own ──
for (const m of fleet) {
  const [sx, sy, sz] = m.size, cells = unrun(m.body.runs, sx * sy * sz, m.body.palette), rows = outlineOf(m)
  assert.equal(rows.length, sy * 4)
  const touched = new Uint8Array(sy * 4)
  for (let y = 0; y < sy; y++) for (let z = 0; z < sz; z++) for (let x = 0; x < sx; x++) {
    if (!cells[x + sx * (z + sz * y)]) continue
    const [x0, x1, z0, z1] = rows.subarray(y * 4, y * 4 + 4), px = x - sx / 2, pz = z - sz / 2
    assert.ok(px >= x0 && px + 1 <= x1 && pz >= z0 && pz + 1 <= z1, `${m.id}: a cell at ${x},${y},${z} is out of its outline`)
    if (px === x0) touched[y * 4] = 1
    if (px + 1 === x1) touched[y * 4 + 1] = 1
    if (pz === z0) touched[y * 4 + 2] = 1
    if (pz + 1 === z1) touched[y * 4 + 3] = 1
  }
  for (let y = 0; y < sy; y++) if (rows[y * 4 + 1] > rows[y * 4]) assert.ok(touched.subarray(y * 4, y * 4 + 4).every(Boolean), `${m.id}: the outline stands off its cells at ${y}`)
}
// (The solver tells the same car from another by its size: drawn.rs `DRAWN_LIKE`.)
for (const m of fleet) {
  const rows = outlineOf(m), filled = Array.from({ length: m.size[1] }, (_, y) => rows.subarray(y * 4, y * 4 + 4)).filter((r) => r[1] > r[0])
  for (const [k, size] of [[0, m.size[0]], [2, m.size[2]]]) assert.ok(size - (Math.max(...filled.map((r) => r[k + 1])) - Math.min(...filled.map((r) => r[k]))) <= 3, `${m.id}: its cells end near the edge of its grid`)
}
ok(`${fleet.length} cars, a bus and a tram among them: the told outline touches the drawn cells and leaves none out`)

// ── 2. It stands where the car is drawn, and goes the way it drives ──
for (const heading of [0, 1.1, Math.PI / 2, -2.4]) for (const pitch of [0, 0.15, -0.2]) {
  const car = driving(sport, 500, 400, { heading, pitch, v: 120 }), [told] = cars(street([car])([[510, 2405, 410]]))
  assert.deepEqual(told.at, [500, 2400, 400])
  const nose = rotate(told.rot, [1, 0, 0]), along = [Math.cos(heading) * Math.cos(pitch), Math.sin(pitch), Math.sin(heading) * Math.cos(pitch)]
  for (let k = 0; k < 3; k++) {
    assert.ok(Math.abs(nose[k] - along[k]) < 1e-5, `heading ${heading}, pitch ${pitch}: nose ${nose}, not ${along}`)
    assert.ok(Math.abs(told.vel[k] - along[k] * 120) < 1e-3, `heading ${heading}, pitch ${pitch}: goes ${told.vel}`)
  }
}
{
  const rot = turnOf(sport, 0.4, 0.1, 0.2), one = (more) => cars(street([driving(sport, 500, 400, more)])([[500, 2405, 400]]))[0]
  const is = (told) => rot.every((v, k) => Math.abs(v - told.rot[k]) < 1e-6)
  assert.ok(is(one({ heading: 0.4, pitch: 0.1, roll: 0.2 })), 'one that was pushed askew is told as it is drawn')
  // `rot` is of the last time it was drawn. Round a corner behind the camera it was told as it had stood before it.
  assert.ok(is(one({ heading: 0.4, pitch: 0.1, roll: 0.2, rot: turnOf(sport, -1.2, 0, 0) })), 'one that turned out of sight is told as it stands now')
  const back = one({ heading: 0.4, backing: 30 })
  assert.ok(Math.abs(back.vel[0] + 14 * Math.cos(0.4)) < 1e-4 && Math.abs(back.vel[2] + 14 * Math.sin(0.4)) < 1e-4, `backing up it goes backwards (${back.vel})`)
  const about = one({ lifecycle: { kind: 'uturn', uturn: { fromX: 480, fromZ: 390, fromHeading: 0, toX: 498, toZ: 426, toHeading: Math.PI, t: 0.9, dur: 1.8 } } })
  assert.ok(Math.abs(about.vel[0] - 15) < 1e-4 && Math.abs(about.vel[2] - 30) < 1e-4, `turning about it goes across the road (${about.vel})`)
}
{
  // Asked again a frame later it goes as it has gone, across its lane and round a bend as well.
  const clock = { t: 5 }, car = driving(sport, 500, 400, { heading: 0.2, v: 60 }), tell = street([car], true, clock), near = [[500, 2405, 400]]
  tell(near)
  clock.t += 1 / 60; car.x += 1; car.z += 0.5; car.heading += 0.01
  const [on] = cars(tell(near)), [same] = cars(tell(near))
  assert.ok(Math.abs(on.vel[0] - 60) < 1e-3 && Math.abs(on.vel[2] - 30) < 1e-3 && Math.abs(on.turning - 0.6) < 1e-3, `it goes ${on.vel}, turning ${on.turning}`)
  assert.deepEqual(same, on, 'asked twice in a frame it says the same')
  clock.t += 1 / 60; car.x += 300
  assert.ok(Math.abs(cars(tell(near.map(([x, y, z]) => [x + 300, y, z])))[0].vel[0] - 60 * Math.cos(car.heading)) < 1e-3, 'put elsewhere it has not driven there')
  const out = []
  assert.equal(tell.decks(800, 400, 20, out), 1)
  assert.ok(out[0].of === car && out[0].at[0] === car.x && out[0].rows === outlineOf(sport), 'and is told as a deck to whoever is on foot by it')
}
ok('on the flat, uphill, downhill, askew, unseen, backing up and turning about they are told where they are, going as they go')

// ── 3. Which are told ──
{
  const near = [[500, 2405, 400]]
  assert.equal(street([driving(sport, 500, 400)])([]).length, 0, 'nobody thrown: none')
  assert.equal(street([driving(sport, 500, 400)], false)(near).length, 0, 'no traffic: none')
  const kinds = [
    driving(sport, 520, 400), driving(sport, 540, 400, { lifecycle: { kind: 'parked' } }), driving(sport, 900, 400),
    driving(sport, 530, 400, { lifecycle: { kind: 'evicted' } }), driving(sport, 535, 400, { lifecycle: { kind: 'driven', thing: { id: 3, alive: true } } }),
  ]
  assert.deepEqual(cars(street(kinds)(near)).map((c) => c.at[0]), [520, 540], 'those driving and parked near by, and neither one far off, one gone, nor one in the solver')
  const many = cars(street(Array.from({ length: 50 }, (_, k) => driving(sport, 500 + 1.3 * (49 - k), 400)))(near))
  assert.equal(many.length, 32)
  assert.ok(Math.max(...many.map((c) => c.at[0])) < 500 + 1.3 * 32, 'of too many, the nearest')
}
ok('those driving and parked near whoever was thrown are told, the nearest 32 at most')

// ── 4. The real core stops somebody with one ──
const wasm = await WebAssembly.compile(page('core.wasm'))
async function road() {
  const { exports: core } = await WebAssembly.instantiate(wasm)
  // The room is asked for first: the core's memory may grow for it, and the buffer taken before it is gone.
  const write = (values, Type) => { const at = core.edits_room(values.length); new Type(core.memory.buffer, at, values.length).set(values) }
  write([5, 1, 0, 1000, 2398, 2400, 100, 700, 6], Int32Array)
  core.world_edit(-1)
  const live = new RagdollLiveController(), callbacks = createWasmRagdollCallbacks(core)
  const advance = () => { const n = core.bodies_advance(1 / 60); live.ingestPoses(read(new Uint32Array(core.memory.buffer, core.bodies_words(), n)).poses, 1 / 60) }
  return { core, write, live, callbacks, advance }
}
async function thrownAt(model, tells, off = 20) {
  const { core, write, live, callbacks, advance } = await road()
  // Broadside on, two metres from its side.
  const car = driving(model, 500, 400, { heading: Math.PI / 2 }), tell = street([car]), side = 500 - model.wide / 2
  assert.ok(await live.onHitOrBlast(1, [side - off, 2400, 400], [9000, 900, 0], BONE.Pelvis, callbacks, { yaw: 0 }) !== false)
  let deepest = -Infinity, told = 0, fastest = 0, last, first = null
  for (let f = 0; f < 120; f++) {
    const near = live.middles()
    first ??= near.length
    if (tells && near.length) {
      const words = tell(near)
      write(words, Float32Array)
      told = Math.max(told, core.bodies_drawn_cars(words.length))
    }
    advance()
    const at = live.poseFor(1)?.pelvisPos
    if (!at) continue
    if (last) fastest = Math.max(fastest, Math.hypot(at[0] - last[0], at[2] - last[2]) * 60)
    last = [...at]
    if (at[1] < 2400 + model.size[1] - 5) deepest = Math.max(deepest, at[0] - side)
  }
  return { deepest, told, fastest, first }
}
{
  const through = await thrownAt(sport, false), stopped = await thrownAt(sport, true)
  assert.ok(through.deepest > sport.wide, `untold, they go through it (${through.deepest.toFixed(1)} cells past its near side)`)
  assert.equal(stopped.told, 1)
  assert.equal(stopped.first, 1, 'and told of before their first step, when nothing has been heard of them yet')
  assert.ok(stopped.deepest < 4, `told of, it stops them: ${stopped.deepest.toFixed(1)} cells into its side`)
  assert.ok(stopped.fastest < through.fastest * 1.2, `and throws nobody on: ${stopped.fastest.toFixed(0)} cells/s, ${through.fastest.toFixed(0)} without it`)
  ok(`thrown at a parked car's side they end ${stopped.deepest.toFixed(1)} cells into it, where they went ${through.deepest.toFixed(1)} past it`)
}
{
  // Whoever was knocked out is drawn on where they lie for as long as the player is near. The core has let go of them by
  // then, and every car that drove past had it take a step, for ever.
  const { live, callbacks, advance } = await road(), there = []
  assert.ok(await live.onHitOrBlast(1, [480, 2400, 400], [9000, 900, 0], BONE.Pelvis, callbacks, { yaw: 0 }) !== false)
  for (let f = 0; f < 60 * 32; f++) { there.push(live.middles().length); advance() }
  assert.ok(there.slice(0, 60 * 29).every((n) => n === 1), 'they count for as long as the core has them')
  assert.ok(live.poseFor(1) && live.middles().length === 0, 'and no longer, though they are still drawn')
  ok(`the street's cars are not told for a body that the core has let go of (after ${(there.indexOf(0) / 60).toFixed(0)} s)`)
}
console.log(`drawn-cars: ${checks} ok`)
