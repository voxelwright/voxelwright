// A motor boat through mover's FIFO and the real Wasm solver (#2542): made, driven, tuned and refused.
//
//   node engine/test/boat-worker.mjs
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { SCHEMES, controlsOf } from '../page/living/types.ts'
import { read } from '../page/told.ts'

const BED = 2400, SEA = BED + 30, WOOD = 10, STEEL = 12
/** The hull and hover motor of core's boat_tests.rs: open, one cell thick, 6 m long, facing +x. */
const HULL = [60, 14, 22]
const hoverMotor = new Float32Array([0, 1, 60, 180, 0, 5, 0, 6, 1.2, 0, 120])
const hull = (extra = {}, x = 760) => {
  const [sx, sy, sz] = HULL, cells = new Int32Array(sx * sy * sz)
  for (let y = 0; y < sy; y++) for (let z = 0; z < sz; z++) for (let i = 0; i < sx; i++) {
    if (!y || !i || !z || i === sx - 1 || z === sz - 1) cells[i + sx * (z + sz * y)] = WOOD
  }
  return { size: HULL, cells, low: [x, SEA - 4, 4055], motor: hoverMotor, mass: { mass: 900 }, ...extra }
}
/** A steel box on four wheels, the back two driven, on the bed. */
const car = () => {
  const motor = [0, 1.3, 60, 200, 0.55, 0, 0, 0, 0, 0, 120]
  for (const [x, z, front] of [[7, 1, 0], [7, 17, 0], [35, 1, 1], [35, 17, 1]]) motor.push(x, 3, z, 6, front, 1 - front)
  const size = [42, 6, 18], cells = new Int32Array(42 * 6 * 18)
  for (let y = 2; y < 6; y++) for (let z = 1; z < 17; z++) for (let x = 0; x < 42; x++) cells[x + 42 * (z + 18 * y)] = STEEL
  return { size, cells, low: [760, BED + 1, 4055], motor: new Float32Array(motor), mass: { mass: 1500 } }
}
const aircraft = () => ({
  size: [18, 6, 8], cells: new Int32Array(18 * 6 * 8).fill(STEEL), low: [760, BED + 1, 4055],
  motor: new Float32Array([0, 1, 120, 150, 0, 0, 40, 20, 1.5, 0, 150]), rotorcraft: true,
})
const pad = []
for (let z = 4000; z <= 4130; z++) pad.push(700, 1100, BED, z, 6)
const floor = new Int32Array([1, pad.length / 5, ...pad])

const turned = ([x, y, z, w], [a, b, c]) => {
  const t = [2 * (y * c - z * b), 2 * (z * a - x * c), 2 * (x * b - y * a)]
  return [a + w * t[0] + y * t[2] - z * t[1], b + w * t[1] + z * t[0] - x * t[2], c + w * t[2] + x * t[1] - y * t[0]]
}
const DEG = 180 / Math.PI

test('boat worker', { timeout: 60_000 }, async (t) => {
  const { instance } = await WebAssembly.instantiate(await readFile(new URL('../page/core.wasm', import.meta.url)), {})
  const core = instance.exports
  let receive, heard = 0
  const worker = {
    addEventListener() {}, close() {},
    postMessage(message) { if (message.words) { heard++; receive(message) } },
  }
  const previous = globalThis.self
  globalThis.self = worker
  t.after(() => { globalThis.self = previous })
  t.mock.method(globalThis, 'fetch', async () => new Response())
  t.mock.method(WebAssembly, 'instantiateStreaming', async () => ({ instance }))
  await import('../page/mover.ts')
  const send = (data) => worker.onmessage({ data: structuredClone(data) })
  const ask = async (data) => {
    const reply = new Promise(resolve => { receive = resolve })
    send(data)
    const answer = await reply
    assert.ifError(answer.failed)
    return answer
  }
  const DT = 1 / 30
  const tick = (orders = {}) => ask({ ...orders, tick: DT })
  /** Dry, for what stands on the bed; else the sea is 3 m over it. */
  const reset = async (sea = SEA) => {
    send({ forget: true })
    await ask({ env: { sea, rain: 0 }, edit: floor, after: -1, tick: 0 })
  }
  const spawn = async (body) => {
    const answer = await ask({ spawn: body })
    assert.ok(answer.spawned > 0)
    return answer
  }
  const pose = (answer, id) => read(answer.words).moves.find(m => m.id === id)
  const front = (p) => turned(p.rot, [1, 0, 0])
  const heading = (p) => { const [x, , z] = front(p); return Math.atan2(z, x) * DEG }
  /** Held orders for so long. Every step gives its time, pose, and speed ahead over that step (cells/s). */
  const drive = async (id, seconds, go, turn, see = () => {}) => {
    let last, p
    for (let i = 1; i <= Math.round(seconds / DT); i++) {
      const now = pose(await tick({ drive: { id, go, turn, rise: 0 } }), id)
      p = now ?? p
      if (last && p) {
        const f = front(p), ahead = p.pos.reduce((sum, v, a) => sum + (v - last.pos[a]) * f[a], 0) / DT
        see(i * DT, p, ahead)
      }
      last = p
    }
    return p
  }

  await t.test('a spawned hull is a boat: it floats, planes at speed and goes astern', async () => {
    await reset()
    const { spawned: id, boat } = await spawn(hull({ boat: {} }))
    assert.deepEqual(boat, { id, ok: true })
    const rest = await drive(id, 4, 0, 0)
    let fastAt = Infinity, bowUp = 0, speed = 0
    const planing = await drive(id, 12, 1, 0, (at, p, ahead) => {
      if (ahead >= 150) fastAt = Math.min(fastAt, at)
      bowUp = Math.max(bowUp, Math.asin(front(p)[1]) * DEG)
      speed = ahead
    })
    t.diagnostic(`150 cells/s after ${fastAt.toFixed(1)} s, ${speed.toFixed(0)} at 12 s, bow up ${bowUp.toFixed(1)}°, risen ${(planing.pos[1] - rest.pos[1]).toFixed(1)} cells`)
    // The bounds of core's boat_tests.rs, for the same hull.
    assert.ok(fastAt >= 4 && fastAt <= 10, `150 cells/s after ${fastAt} s`)
    assert.ok(speed <= 200, `${speed} cells/s`)
    assert.ok(bowUp >= 4 && bowUp <= 12, `bow rose ${bowUp}°`)
    assert.ok(planing.pos[1] - rest.pos[1] >= 1.5, 'it did not rise onto the water')
    assert.ok(Math.abs(planing.pos[2] - rest.pos[2]) < 5, 'it did not hold its course')

    await reset()
    const { spawned: other } = await spawn(hull({ boat: {} }))
    let astern = 0
    await drive(other, 4, -1, 0, (_, p, ahead) => { astern = ahead })
    assert.ok(astern < -20, `${astern} cells/s in reverse`)
  })

  await t.test('the rudder turns it to its own side, and the throttle runs out when nobody holds it', async () => {
    for (const side of [1, -1]) {
      await reset()
      const { spawned: id } = await spawn(hull({ boat: {} }))
      await drive(id, 8, 1, 0)
      let from, swung = 0
      await drive(id, 3, 1, side, (_, p) => {
        const now = heading(p)
        // (to the nearest way round)
        if (from !== undefined) swung += ((now - from + 540) % 360) - 180
        from = now
      })
      // +z is to the right of a boat facing +x.
      assert.ok(swung * side > 60, `rudder ${side} swung it ${swung}°`)
    }
    await reset()
    const { spawned: id } = await spawn(hull({ boat: {} }))
    let last = await drive(id, 8, 1, 0), speed = 0
    for (let i = 0; i < 240; i++) {
      const p = pose(await tick(), id)
      if (p) { speed = Math.hypot(p.pos[0] - last.pos[0], p.pos[2] - last.pos[2]) / DT; last = p }
    }
    assert.ok(speed < 35, `still ${speed} cells/s, 8 s after the last order`)
  })

  /** How far its bow comes up as it gathers way (degrees): a boat's climbs over its own wave, a hover craft is held level. */
  const bowRise = async (id) => {
    let up = 0
    await drive(id, 3, 1, 0, (_, p) => { up = Math.max(up, Math.asin(front(p)[1]) * DEG) })
    return up
  }

  await t.test('a hover craft stays one until told, and a boat stays one through a new motor', async () => {
    await reset()
    const { spawned: id, boat } = await spawn(hull())
    assert.equal(boat, undefined)
    const level = await bowRise(id)
    assert.ok(level < 0.5, `its bow rose ${level}°`)
    const told = await tick({ motor: { id, numbers: hoverMotor }, setBoat: { id } })
    assert.deepEqual(told.boat, { id, ok: true })
    const afloat = await drive(id, 15, 0, 0)
    assert.equal((await tick({ motor: { id, numbers: hoverMotor } })).boat, undefined)
    const climbs = await bowRise(id)
    assert.ok(climbs > 4, `after a new motor its bow rose ${climbs}°: it hovers again`)
    assert.equal(core.enable_rotorcraft(id), 0)

    assert.equal((await tick({ setBoat: { id, draught: 6 } })).boat.ok, true)
    const deeper = await drive(id, 15, 0, 0)
    assert.ok(Math.abs(afloat.pos[1] - deeper.pos[1] - 2) < 0.4, 'a draught of 6 lies 2 deeper than the stock 4')
    // What is left out is a stock boat's again, not what it was last told.
    await tick({ setBoat: { id, top: 60 } })
    const stock = await drive(id, 5, 0, 0)
    assert.ok(Math.abs(stock.pos[1] - afloat.pos[1]) < 0.3)
    let speed = 0
    await drive(id, 10, 1, 0, (_, p, ahead) => { speed = ahead })
    assert.ok(speed > 30 && speed < 80, `${speed} cells/s, told a top of 60`)
  })

  await t.test('bad numbers, bad IDs and stale IDs are refused and change nothing', async () => {
    await reset()
    const { spawned: id } = await spawn(hull({ boat: {} }))
    const rest = await drive(id, 4, 0, 0)
    for (const bad of [0, -1, NaN, Infinity, id + 0.5, id + 2 ** 32, id - 2 ** 32, id + 99]) {
      const { boat } = await tick({ setBoat: { id: bad, draught: 8 } })
      assert.equal(boat.ok, false, `id ${bad}`)
    }
    for (const bad of [NaN, Infinity, -Infinity, 1e300]) {
      for (const field of ['draught', 'thrust', 'top', 'rudder']) {
        assert.equal((await tick({ setBoat: { id, [field]: bad } })).boat.ok, false, `${field} ${bad}`)
      }
    }
    const still = await drive(id, 3, 0, 0)
    assert.ok(Math.abs(still.pos[1] - rest.pos[1]) < 0.3)
    assert.equal((await ask({ spawn: hull({ boat: { top: NaN } }, 900) })).boat.ok, false)

    assert.equal((await tick({ vanish: id })).boat, undefined)
    assert.equal((await tick({ setBoat: { id }, drive: { id, go: 1, turn: 0, rise: 0 } })).boat.ok, false)
    const { spawned: ended } = await spawn(hull({ boat: {} }))
    await tick({ end: ended })
    assert.equal((await tick({ setBoat: { id: ended } })).boat.ok, false, 'a loose body is no boat')
    const { spawned: forgotten } = await spawn(hull({ boat: {} }))
    await reset()
    assert.equal((await tick({ setBoat: { id: forgotten } })).boat.ok, false)
  })

  await t.test('told alone while something moves, it gets no answer', async () => {
    await reset()
    const { spawned: id } = await spawn(hull({ boat: {} }))
    await tick({ drive: { id, go: 1, turn: 0, rise: 0 } })
    const before = heard
    send({ setBoat: { id, draught: 5 } })
    await tick()
    assert.equal(heard, before + 1)
  })

  await t.test('told alone where nothing moves, it says there is something to step', async () => {
    await reset(null)
    const { spawned: id } = await spawn({ ...hull({ boat: {} }), low: [760, BED + 1, 4055] })
    let left = Infinity
    for (let i = 0; i < 600 && left; i++) left = (await tick()).bodies
    assert.equal(left, 0, 'it lies still on dry ground')
    const answer = await ask({ setBoat: { id, draught: 5 } })
    assert.deepEqual(answer.boat, { id, ok: true })
    assert.ok(answer.bodies > 0)
  })

  await t.test('a car and a rotorcraft refuse it and go exactly as they did', async () => {
    const run = async (body, orders, also) => {
      await reset(null)
      const { spawned: id } = await spawn(body)
      const start = pose(await tick(), id)
      if (also) assert.equal((await tick({ setBoat: { id }, ...orders(id) })).boat.ok, false)
      else await tick(orders(id))
      let answer
      for (let i = 0; i < 45; i++) answer = await tick(orders(id))
      const { pos, rot } = pose(answer, id)
      return { start, pos, rot, rotorcraft: answer.rotorcraft?.map(({ rpm, phase }) => ({ rpm, phase })) }
    }
    const driven = (id) => ({ drive: { id, go: 1, turn: 0.2, rise: 0 } })
    const flown = (id) => ({ driveRotorcraft: { id, collective: 1, forward: 0.5, lateral: 0, yaw: 0.2 } })
    const drove = await run(car(), driven, false), flew = await run(aircraft(), flown, false)
    assert.ok(drove.pos[0] - drove.start.pos[0] > 20, 'the car drives')
    assert.ok(flew.pos[1] - flew.start.pos[1] > 10 && flew.rotorcraft[0].rpm === 360, 'the aircraft flies')
    assert.deepEqual(await run(car(), driven, true), drove)
    assert.deepEqual(await run(aircraft(), flown, true), flew)
  })

  await t.test('its controls: throttle and reverse, rudder and leave, kept in a record', () => {
    const { boat } = SCHEMES
    assert.deepEqual(boat.lines.map(({ keys, go, turn, rise, once }) => ({ keys, go, turn, rise, once })), [
      { keys: ['KeyW', 'KeyS'], go: 1, turn: undefined, rise: undefined, once: undefined },
      { keys: ['KeyD', 'KeyA'], go: undefined, turn: 1, rise: undefined, once: undefined },
      { keys: ['KeyF'], go: undefined, turn: undefined, rise: undefined, once: 'leave' },
    ])
    // Only the scheme named `drive` gets in by a car's door.
    assert.equal(boat.name, 'boat')
    const [f, grip, power, top, steer, hover, lift, upright, turns, jump, tough] = hoverMotor
    const motor = { front: f, grip, power, top, steer, hover, lift, upright, turns, jump, tough, feet: [] }
    assert.equal(controlsOf({ scheme: 'boat', motor })?.scheme, 'boat')
  })
})
