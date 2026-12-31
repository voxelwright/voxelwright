// Exercise mover's FIFO, the real Wasm solver and its returned pose records together (#2543).
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { read } from '../page/told.ts'

const motor = new Float32Array([0, 1, 120, 150, 0, 0, 40, 20, 1.5, 0, 150])
const craft = (x = 760, y = 2401) => ({
  size: [18, 6, 8], cells: new Int32Array(18 * 6 * 8).fill(12),
  low: [x, y, 4055], motor, rotorcraft: true,
})
const axes = (id, collective = 0, forward = 0, lateral = 0, yaw = 0) =>
  ({ driveRotorcraft: { id, collective, forward, lateral, yaw } })
const pad = []
for (let z = 4010; z <= 4110; z++) pad.push(710, 960, 2400, z, 6)
const floor = new Int32Array([1, pad.length / 5, ...pad])

test('rotorcraft worker', { timeout: 30_000 }, async (t) => {
  const { instance } = await WebAssembly.instantiate(await readFile(new URL('../page/core.wasm', import.meta.url)), {})
  const core = instance.exports
  let receive
  const worker = {
    addEventListener() {}, close() {},
    postMessage(message) { if (message.words) receive(message) },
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
  const tick = (orders = {}) => ask({ ...orders, tick: 1 / 30 })
  const reset = async () => {
    send({ forget: true })
    await ask({ edit: floor, after: -1, tick: 0 })
  }
  const spawn = async (body = craft()) => {
    const { spawned } = await ask({ spawn: body })
    assert.ok(spawned > 0)
    return spawned
  }
  const pose = (answer, id) => read(answer.words).moves.find(m => m.id === id)
  const controls = (answer, id) => {
    const { rise, go, turn } = read(answer.words).live.find(m => m.id === id)
    return [rise, go, turn]
  }
  const fly = async (orders, frames) => {
    send(orders)
    let answer
    for (let i = 0; i < frames; i++) answer = await tick()
    return answer
  }

  await t.test('explicit spawn, four simultaneous axes, body-specific telemetry and neutral release', async () => {
    await reset()
    const id = await spawn(), parked = await spawn(craft(890))
    const rest = await tick()
    assert.deepEqual(rest.rotorcraft.map(r => r.id), [id, parked])
    for (const rotor of rest.rotorcraft) {
      assert.equal(rotor.rpm, 0)
      assert.equal(rotor.phase, 0)
      assert.equal(rotor.grounded, true)
      assert.equal(rotor.damaged, false)
      assert.ok(rotor.clearance !== null && rotor.clearance < 0.15)
    }
    const start = pose(rest, id)
    const up = await fly(axes(id, 1), 18)
    const flight = await fly(axes(id, 0.5, 0.75, -1, 0.25), 21)
    const [rotor, other] = flight.rotorcraft
    assert.equal(rotor.id, id)
    assert.equal(rotor.rpm, 360)
    assert.ok(rotor.phase >= 0 && rotor.phase < 2 * Math.PI && rotor.phase !== up.rotorcraft[0].phase)
    assert.equal(rotor.damaged, false)
    assert.equal(rotor.grounded, false)
    assert.equal(other.id, parked)
    assert.equal(other.grounded, true)
    assert.equal(other.rpm, 0)
    assert.deepEqual(controls(flight, id), [0.5, 0.75, 0.25])
    const { pos, rot } = pose(flight, id)
    assert.ok(pos[0] > start.pos[0] + 1 && pos[1] > start.pos[1] + 10 && pos[2] < start.pos[2] - 1)
    assert.ok(rot[1] < -0.03 && Math.abs(rot[0]) > 0.05 && Math.abs(rot[2]) > 0.05)
    assert.ok(Math.abs(rotor.clearance - (pos[1] - 2404)) < 1)
    assert.deepEqual(controls(await tick(axes(id)), id), [0, 0, 0])
    const settled = pose(await fly(axes(id), 60), id)
    const held = pose(await fly(axes(id), 15), id)
    assert.ok(Math.hypot(held.rot[0], held.rot[2]) < 0.03)
    assert.ok(Math.hypot(...held.pos.map((v, i) => v - settled.pos[i])) < 1)
  })

  await t.test('non-finite and oversized axes match the cleaned trajectory, including lateral', async () => {
    const run = async (values) => {
      await reset()
      const id = await spawn(craft(760, 2440))
      const answer = await fly(axes(id, ...values), 18)
      const { pos, rot } = pose(answer, id)
      return { pos, rot, controls: controls(answer, id) }
    }
    assert.deepEqual(await run([3, -4, 8, -2]), await run([1, -1, 1, -1]))
    assert.deepEqual(await run([NaN, Infinity, -Infinity, NaN]), await run([0, 0, 0, 0]))
  })

  await t.test('legacy drive remains independent until explicit enable after motor setup', async () => {
    await reset()
    const id = await spawn({ ...craft(), rotorcraft: false })
    send({ enableRotorcraft: id + 2 ** 32 })
    send({ enableRotorcraft: id + 0.5 })
    assert.equal(core.living_drive.length, 6)
    assert.equal(core.drive_rotorcraft(id, 1, 1, 1, 1), 0)
    assert.equal(core.rotorcraft_telemetry(id), 0)
    const legacy = await tick({ drive: { id, go: 0.75, turn: -0.25, rise: 1 }, ...axes(id, -1) })
    assert.deepEqual(controls(legacy, id), [1, 0.75, -0.25])
    assert.equal(legacy.rotorcraft, undefined)
    const enabled = await tick({ motor: { id, numbers: motor }, enableRotorcraft: id, ...axes(id, 1) })
    assert.equal(enabled.rotorcraft[0].rpm, 360)
    const unpowered = await spawn({ ...craft(890), motor: new Float32Array(11) })
    assert.equal(core.enable_rotorcraft(unpowered), 0)
    assert.equal(core.rotorcraft_telemetry(unpowered), 0)
  })

  await t.test('invalid IDs cannot alias live bodies and stale bodies stop streaming', async () => {
    await reset()
    const id = await spawn()
    for (const bad of [0, -1, NaN, Infinity, id + 0.5, id + 2 ** 32, id - 2 ** 32, id + 99]) {
      send({ enableRotorcraft: bad, ...axes(bad, 1, 1, 1, 1) })
    }
    const rest = await tick()
    assert.deepEqual(rest.rotorcraft.map(r => r.id), [id])
    assert.equal(rest.rotorcraft[0].rpm, 0)
    const gone = await tick({ vanish: id, ...axes(id, 1) })
    assert.deepEqual(gone.rotorcraft, [])
    for (const stale of [id, 0, id + 99]) {
      assert.equal(core.enable_rotorcraft(stale), 0)
      assert.equal(core.drive_rotorcraft(stale, 1, 1, 1, 1), 0)
      assert.equal(core.rotorcraft_telemetry(stale), 0)
    }
    const ended = await spawn()
    assert.equal((await tick({ end: ended })).rotorcraft?.length ?? 0, 0)
    await spawn()
    await reset()
    assert.equal((await tick()).rotorcraft, undefined)
  })

  await t.test('no surface within range is distinct from a grounded aircraft', async () => {
    await reset()
    const id = await spawn(craft(760, 3500))
    const [rotor] = (await tick()).rotorcraft
    assert.equal(rotor.id, id)
    assert.equal(rotor.clearance, null)
    assert.equal(rotor.grounded, false)
  })

  await t.test('a blade strike reports lost RPM and latched damage across retuning', async () => {
    await reset()
    const id = await spawn()
    const edit = new Int32Array([1, 1, 800, 801, 2407, 4059, 12])
    const strike = await tick({ edit, after: -1, ...axes(id, 1) })
    assert.equal(strike.rotorcraft[0].damaged, true)
    assert.ok(strike.rotorcraft[0].rpm < 360)
    const retuned = await tick({ motor: { id, numbers: motor }, enableRotorcraft: id })
    assert.equal(retuned.rotorcraft[0].damaged, true)
  })
})
