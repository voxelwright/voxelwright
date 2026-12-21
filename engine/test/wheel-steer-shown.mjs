// Steering held on the keys is seen in the drawn front wheels at any speed (#2260). The core fades the real angle
// with speed (steering.rs: about 7° at 60 km/h and 3° at 100 on the launch cars), right for the tyres but no visible
// turn from the chase camera. The drive lab gives the core's own angle at full lock; the wheel pass, on a mock GPU,
// must draw at least 14° for it (a turn a person sees from behind the car), the core's angle where that is more, the
// core's counter-steer with nothing held, and never past the rack. Held slides replayed frame by frame (the core turns
// the fronts 20 to 40° against the key to catch them) must draw the car's counter-lock within a fifth of a second, and
// never jump more in a frame than the core does by over 6° (the floor swung from one lock to the other at
// SHOWN_STEER_RATE moves at most 2 x 8/60 x half of full lock a frame: 5.3° on the widest-locked car). A key let
// go eases back, a NaN frame is no steering and is forgotten, the rear wheels stay straight, and the cabin steering
// wheel keeps the core's angle.
//
//   node test/wheel-steer-shown.mjs
import assert from 'node:assert/strict'
import { holdScript, LAUNCH, KMH, loadCar, openCore, replay } from './lib/drive-lab.mjs'

globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
globalThis.GPUBufferUsage ??= { VERTEX: 0x0020, INDEX: 0x0010, COPY_DST: 0x0008, UNIFORM: 0x0040 }
globalThis.GPUTextureUsage ??= { TEXTURE_BINDING: 0x0004 }
const { wheels } = await import('../page/wheels.ts')

const DEG = 180 / Math.PI
/** The least drawn turn at full lock a person sees from the chase camera (degrees). */
const SEEN_DEG = 14
const device = {
  createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
  createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}), createBindGroup: () => ({}),
  createTexture: () => ({ createView: () => ({}) }),
  createBuffer: (d) => ({ label: d.label ?? '', size: d.size, usage: d.usage }),
  createRenderPipeline: (d) => ({ label: d.label ?? '' }), createRenderPipelineAsync: async (d) => ({ label: d.label ?? '' }),
  queue: { writeBuffer() {} },
}
const pass = await wheels(device, 'rgba16float', device.createBuffer({ label: 'lights', size: 256 }))
const core = openCore()
let id = 0

/** The drawn front-wheel angle (degrees) after `frames` of `steerInput` held on a car the core says steers `steerRad`. */
const drawn = (car, steerRad, steerInput, frames = 45, kmh = 60) => {
  const v = {
    id: ++id, pos: [100, 10, 100], rot: [0, 0, 0, 1], size: car.size, low: [0, 0, 0], bornLow: [0, 0, 0], bornCom: car.size.map((s) => s / 2),
    front: car.motor.front, steerLimit: car.motor.steer, topSpeed: car.motor.top, feet: car.motor.feet, hasFine: true,
    steerInput, steerRad, fwdSpeed: kmh / KMH,
  }
  track(v)
  for (let i = 0; i < frames; i++) pass.step(1 / 60, [v], () => 0)
  return front(v.id)
}
/** A car's drawn angle (degrees) on its first steering wheel, the one the sculpted rig and the wheel pass draw. */
const front = (vid) => { const st = pass.state.get(vid), fi = st.wheels.findIndex((_, i) => feetOf.get(vid)[i].steers); return st.wheels[fi].steer * DEG }
const feetOf = new Map()
const track = (v) => { feetOf.set(v.id, v.feet); return v }

for (const name of LAUNCH) {
  const car = loadCar(name), rack = car.motor.steer * 1.1 * DEG
  const lines = []
  for (const kmh of [0, 60, 100]) {
    // The core's own angle after a second of full left lock at this speed, coasting.
    const run = replay(core, car, { approach: kmh, script: [[60, { go: kmh ? 0.3 : 0, turn: 1 }]] })
    const coreDeg = run.rows.at(-1).steer
    const shown = drawn(car, coreDeg / DEG, 1, 45, kmh)
    lines.push(`${kmh} km/h core ${coreDeg.toFixed(1)}° drawn ${shown.toFixed(1)}°`)
    assert.ok(Math.abs(shown) >= SEEN_DEG, `${name} at ${kmh} km/h, full lock held: the wheels are drawn ${shown.toFixed(1)}° (core ${coreDeg.toFixed(1)}°), under the ${SEEN_DEG}° one sees`)
    assert.ok(Math.abs(shown) >= Math.abs(coreDeg) - 0.05, `${name} at ${kmh} km/h: drawn ${shown.toFixed(1)}° is less than the core's ${coreDeg.toFixed(1)}°`)
    assert.ok(Math.abs(shown) <= rack + 0.05, `${name} at ${kmh} km/h: drawn ${shown.toFixed(1)}° past the rack ${rack.toFixed(1)}°`)
    assert.equal(Math.sign(shown), Math.sign(coreDeg), `${name} at ${kmh} km/h: drawn the other way from the core`)
    // The other way is drawn the same.
    assert.ok(Math.abs(drawn(car, -coreDeg / DEG, -1, 45, kmh) + shown) < 0.05, `${name} at ${kmh} km/h: right lock is not drawn as left lock mirrored`)
  }
  // Nothing held: the core's own angle, so its counter-steer in a slide is drawn as it is and a straight car stays straight.
  assert.ok(Math.abs(drawn(car, 0.1, 0) - 0.1 * DEG) < 0.05, `${name}: counter-steer with nothing held is drawn as the core has it`)
  assert.ok(Math.abs(drawn(car, 0, 0)) < 1e-6, `${name}: nothing held, nothing turned, nothing drawn`)
  // A key tapped is eased in, not snapped: two frames after the press the wheels are not yet at the floor.
  const tapped = drawn(car, 0, 1, 2)
  assert.ok(tapped > 0 && tapped < SEEN_DEG / 2, `${name}: a key two frames held draws ${tapped.toFixed(1)}°, not a snap to lock`)
  // A key let go: the wheels ease back to the core's angle, not snap and not stay turned.
  {
    const v = track({
      id: ++id, pos: [100, 10, 100], rot: [0, 0, 0, 1], size: car.size, low: [0, 0, 0], bornLow: [0, 0, 0], bornCom: car.size.map((s) => s / 2),
      front: car.motor.front, steerLimit: car.motor.steer, topSpeed: car.motor.top, feet: car.motor.feet, hasFine: true, steerInput: 1, steerRad: 0.03, fwdSpeed: 100 / KMH,
    })
    for (let i = 0; i < 45; i++) pass.step(1 / 60, [v], () => 0)
    const before = front(v.id)
    v.steerInput = 0
    pass.step(1 / 60, [v], () => 0)
    const next = front(v.id)
    for (let i = 0; i < 60; i++) pass.step(1 / 60, [v], () => 0)
    const after = front(v.id)
    assert.ok(next < before && before - next < 4, `${name}: a key let go at 100 km/h drops the wheels ${(before - next).toFixed(1)}° in a frame (from ${before.toFixed(1)}°)`)
    assert.ok(Math.abs(after - 0.03 * DEG) < 0.5, `${name}: a second after the key is let go the wheels are drawn ${after.toFixed(1)}°, not the core's ${(0.03 * DEG).toFixed(1)}°`)
    // The rear wheels never steer, and the cabin steering wheel (the state's own steer) keeps the core's angle.
    v.steerInput = 1
    for (let i = 0; i < 45; i++) pass.step(1 / 60, [v], () => 0)
    const st = pass.state.get(v.id)
    assert.ok(st.wheels.every((w, i) => car.motor.feet[i].steers || w.steer === 0), `${name}: a rear wheel is drawn steered`)
    assert.ok(Math.abs(st.steer - 0.03) < 1e-6, `${name}: the cabin steering wheel reads ${(st.steer * DEG).toFixed(1)}°, not the core's ${(0.03 * DEG).toFixed(1)}° (×steerRatio it would spin past half a turn)`)
    // One frame with no finite input or angle steers nothing, and the frame after it steers again.
    Object.assign(v, { steerInput: Number.NaN, steerRad: undefined })
    pass.step(1 / 60, [v], () => 0)
    assert.ok(Number.isFinite(front(v.id)), `${name}: a NaN input draws a NaN angle`)
    Object.assign(v, { steerInput: 1, steerRad: 0.03 })
    for (let i = 0; i < 45; i++) pass.step(1 / 60, [v], () => 0)
    assert.ok(Math.abs(front(v.id) - before) < 0.05, `${name}: after one NaN frame the wheels are drawn ${front(v.id).toFixed(1)}°, not ${before.toFixed(1)}° again`)
  }
  // Held slides, as the keys drive them: the key held into the bend while the core catches the car the other way.
  let opposed = 0, worstJump = 0
  for (const [held, after] of [[15, 1], [30, 1], [15, -1]]) {
    const run = replay(core, car, { approach: 80, script: holdScript(held, { after }) })
    const v = {
      id: ++id, pos: [100, 10, 100], rot: [0, 0, 0, 1], size: car.size, low: [0, 0, 0], bornLow: [0, 0, 0], bornCom: car.size.map((s) => s / 2),
      front: car.motor.front, steerLimit: car.motor.steer, topSpeed: car.motor.top, feet: car.motor.feet, hasFine: true,
    }
    track(v)
    let against = 0, prev = null
    for (const [f, r] of run.rows.entries()) {
      Object.assign(v, { steerInput: r.turn, steerRad: r.steer / DEG, fwdSpeed: r.ahead / KMH })
      pass.step(1 / 60, [v], () => 0)
      const shown = front(v.id)
      against = r.turn * r.steer < 0 && Math.abs(r.steer) > 5 ? against + 1 : 0
      if (against >= 12) {
        opposed++
        assert.ok(Math.sign(shown) === Math.sign(r.steer) && Math.abs(shown) >= 0.7 * Math.abs(r.steer), `${name} held ${held} then ${after}, frame ${f}: the core catches the slide at ${r.steer.toFixed(1)}° against the key, the wheels are drawn ${shown.toFixed(1)}°`)
      }
      if (prev) {
        const jump = Math.abs(shown - prev.shown) - Math.abs(r.steer - prev.core)
        worstJump = Math.max(worstJump, jump)
        assert.ok(jump <= 6, `${name} held ${held} then ${after}, frame ${f}: the drawn wheels jump ${Math.abs(shown - prev.shown).toFixed(1)}° in a frame where the core moves ${Math.abs(r.steer - prev.core).toFixed(1)}°`)
      }
      prev = { shown, core: r.steer }
    }
  }
  assert.ok(opposed > 100, `${name}: the slides never had the core against the key long enough to test (${opposed} frames)`)
  lines.push(`slides ${opposed} frames of counter-lock drawn as the core has it, worst extra jump ${worstJump.toFixed(1)}°`)
  console.log(`  ok   ${name}: ${lines.join(', ')}`)
}
console.log('wheel-steer-shown: ok')
