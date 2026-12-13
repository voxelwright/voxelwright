// Regression checks for brake-disk thermal heating and glow (#brake-disk-heat):
// - Only brake disk (`ROTOR`) vertices carry glowWeight > 0 (never rim barrel, hub hat, spokes, caliper, or tyre).
// - Simply driving, coasting, engine braking (`decel`), bumps, or on-throttle cornering never heats brakes.
// - Brief taps and light/low-speed braking stay below visible glow onset; heavy high-speed braking heats fronts
//   hotter than rears progressively and cools smoothly.
// - Rotor glow shader stays off below onset and caps peak HDR intensity to avoid wheel-wide bloom washout.
//
//   node test/brake-heat.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { here } from './kit.mjs'

const stubEl = () => ({
  hidden: false, textContent: '', innerHTML: '', dataset: {}, className: '',
  style: { setProperty() {}, removeProperty() {} },
  classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
  append() {}, replaceChildren() {}, remove() {}, setAttribute() {},
  addEventListener() {}, removeEventListener() {},
  querySelector: () => stubEl(), querySelectorAll: () => [],
})
globalThis.document ??= {
  documentElement: stubEl(), head: stubEl(), body: stubEl(),
  createElement: stubEl, getElementById: () => null, querySelector: () => null,
  addEventListener() {}, removeEventListener() {}, hidden: false,
}
globalThis.window ??= globalThis
globalThis.addEventListener ??= () => {}
globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
globalThis.GPUBufferUsage ??= { VERTEX: 1, COPY_DST: 2, UNIFORM: 4 }

const { buildWheelMesh, decodeRimMesh, wheels } = await import('../page/wheels.ts')

const VERT_FLOATS = 15
const ROTOR = 4
const FEET = [
  { at: [37.87, 3.55, 3.56], reach: 5.5, steers: true, drives: false },
  { at: [37.87, 3.55, 18.86], reach: 5.5, steers: true, drives: false },
  { at: [10.02, 3.55, 3.56], reach: 5.5, steers: false, drives: true },
  { at: [10.02, 3.55, 18.86], reach: 5.5, steers: false, drives: true },
]

async function makeRenderer() {
  const noop = () => ({})
  return wheels({
    createShaderModule: () => ({ getCompilationInfo: () => ({ messages: [] }) }),
    createBindGroupLayout: noop,
    createPipelineLayout: noop,
    createRenderPipelineAsync: async () => ({}),
    createBuffer: ({ usage }) => ({ usage }),
    createBindGroup: noop,
    queue: { writeBuffer() {} },
  }, 'rgba8unorm', {})
}

function baseVehicle(overrides = {}) {
  return {
    id: 1,
    pos: [500, 10, 500],
    rot: [0, 0, 0, 1],
    size: [47, 18, 23],
    low: [0, 0, 0],
    bornLow: [0, 0, 0],
    bornCom: [23.5, 9, 11.5],
    front: 0,
    steerLimit: 0.54,
    topSpeed: 420,
    feet: FEET,
    hasFine: true,
    brake: 0,
    handbrake: false,
    throttle: 0,
    fwdSpeed: 0,
    decel: 0,
    ...overrides,
  }
}

test('only brake rotor vertices carry glowWeight > 0 (never barrel, hat, spokes, caliper, or tyre)', () => {
  const suv = JSON.parse(readFileSync(join(here, 'page/valet/suv.json'), 'utf8'))
  for (const [label, look] of [['stock', {}], ['suv', suv.motor.wheels]]) {
    const mesh = buildWheelMesh(look)
    let rotorVerts = 0
    let nonRotorGlowing = 0
    for (let o = 0; o < mesh.length; o += VERT_FLOATS) {
      const glowW = mesh[o + 10]
      const kind = Math.round(mesh[o + 13])
      if (kind === ROTOR) {
        assert.ok(glowW > 0.9, `${label}: rotor vertex must have glowWeight ~1 (got ${glowW})`)
        rotorVerts++
      } else if (glowW > 0) {
        nonRotorGlowing++
      }
    }
    assert.ok(rotorVerts > 0, `${label}: wheel mesh has rotor vertices`)
    assert.equal(nonRotorGlowing, 0, `${label}: non-rotor vertices must have glowWeight === 0 (found ${nonRotorGlowing})`)
  }
  const rimData = decodeRimMesh(suv.motor.wheels.rimMesh)
  for (let o = 0; o < rimData.length; o += VERT_FLOATS) {
    assert.equal(rimData[o + 10], 0, 'baked rimMesh vertices have glowWeight === 0')
  }
})

test('normal driving, coasting, engine braking, bumps, and on-throttle turns never heat brakes', async () => {
  const r = await makeRenderer()
  // 5 seconds at ~83 km/h (230 cells/s) with realistic overrun decel (35) and bump spike (120), zero brake input.
  for (let i = 0; i < 300; i++) {
    const decel = i % 60 === 30 ? 120 : 35
    r.step(1 / 60, [baseVehicle({ fwdSpeed: 230, throttle: 0, brake: 0, decel })], () => 0)
  }
  let heats = r.state.get(1)?.wheels.map((w) => w.heat) ?? []
  assert.equal(heats.length, 4)
  assert.ok(heats.every((h) => h === 0), `coasting/decel without braking keeps heat === 0 (got ${heats.join(', ')})`)

  // On-throttle cornering where driftBias might set handbrake=true while throttle=1.0 must not heat brakes either.
  for (let i = 0; i < 180; i++) {
    r.step(1 / 60, [baseVehicle({ fwdSpeed: 230, throttle: 1, brake: 0, handbrake: true, decel: 28 })], () => 0)
  }
  heats = r.state.get(1)?.wheels.map((w) => w.heat) ?? []
  assert.ok(heats.every((h) => h === 0), `on-throttle driving with drift assist keeps heat === 0 (got ${heats.join(', ')})`)
})

test('brief brake taps and light braking stay below visible glow onset', async () => {
  const r = await makeRenderer()
  // 0.4 s sharp tap at 100 km/h (278 cells/s)
  for (let i = 0; i < 24; i++) {
    r.step(1 / 60, [baseVehicle({ fwdSpeed: 278, brake: 1.0, decel: 95 })], () => 0)
  }
  const tapHeats = r.state.get(1)?.wheels.map((w) => w.heat) ?? []
  assert.ok(tapHeats.every((h) => h < 0.22), `0.4 s brake tap stays below glow onset <0.22 (got ${tapHeats.map((h) => h.toFixed(3)).join(', ')})`)

  // Light braking (0.25) at 90 km/h for 3 s
  r.clear()
  for (let i = 0; i < 180; i++) {
    r.step(1 / 60, [baseVehicle({ fwdSpeed: 250, brake: 0.25, decel: 25 })], () => 0)
  }
  const lightHeats = r.state.get(1)?.wheels.map((w) => w.heat) ?? []
  assert.ok(lightHeats.every((h) => h < 0.22), `light braking stays below glow onset <0.22 (got ${lightHeats.map((h) => h.toFixed(3)).join(', ')})`)
})

test('heavy high-speed braking heats front rotors hotter than rears progressively and cools smoothly', async () => {
  const r = await makeRenderer()
  // Heavy braking from 150 km/h (417 cells/s) to 0 over 4.0 seconds (240 frames)
  let halfSecFront = 0
  let peakFront = 0
  let peakRear = 0
  for (let i = 0; i < 240; i++) {
    const spd = Math.max(0, 417 * (1 - i / 240))
    r.step(1 / 60, [baseVehicle({ fwdSpeed: spd, brake: 1.0, decel: 104 })], () => 0)
    const ws = r.state.get(1)?.wheels ?? []
    const f = Math.max(ws[0]?.heat ?? 0, ws[1]?.heat ?? 0)
    const b = Math.max(ws[2]?.heat ?? 0, ws[3]?.heat ?? 0)
    if (i === 29) halfSecFront = f
    peakFront = Math.max(peakFront, f)
    peakRear = Math.max(peakRear, b)
  }
  assert.ok(halfSecFront < 0.35, `after 0.5 s heavy braking, front heat is progressive not instant max (got ${halfSecFront.toFixed(3)})`)
  assert.ok(peakFront >= 0.55 && peakFront <= 1.0, `sustained 150->0 km/h heavy braking heats front rotors strongly (got ${peakFront.toFixed(3)})`)
  assert.ok(peakFront > peakRear + 0.1, `front rotors glow hotter than rear rotors (${peakFront.toFixed(3)} vs ${peakRear.toFixed(3)})`)

  // Driving off cools rotors back down
  for (let i = 0; i < 360; i++) {
    r.step(1 / 60, [baseVehicle({ fwdSpeed: 230, throttle: 0.6, brake: 0 })], () => 0)
  }
  const cooled = r.state.get(1)?.wheels.map((w) => w.heat) ?? []
  assert.ok(cooled.every((h) => h < 0.22), `6 s driving cools rotors below visible glow (got ${cooled.map((h) => h.toFixed(3)).join(', ')})`)
})

test('brake glow shader starts past threshold and avoids nuclear HDR bloom intensity', () => {
  const src = readFileSync(join(here, 'page/wheels.ts'), 'utf8')
  assert.doesNotMatch(src, /heat\s*>\s*0\.02/, 'glow must not start at heat > 0.02')
  const match = src.match(/let glowCol\s*=\s*mix\(vec3f\(([^)]+)\),\s*vec3f\(([^)]+)\)/)
  assert.ok(match, 'found glowCol mix expression in wheels.ts')
  const peak = match[2].split(',').map((s) => Number(s.trim()))
  assert.ok(peak[0] <= 2.5 && peak[1] <= 0.6, `peak HDR glowCol stays realistic without nuclear bloom (${peak.join(', ')})`)
})

test('exhaust and road spray follow load and distance independently of the brake rotors', async () => {
  const { writeVehicleSurface } = await import('../page/vehicle-surface.ts')
  const renderer = await makeRenderer()
  const car = baseVehicle({ throttle: 1, fwdSpeed: 350 })
  for (let i = 0; i < 300; i++) renderer.step(1 / 60, [car], () => 0)
  const { surface, wheels } = renderer.state.get(car.id)
  const { heat, grime } = surface
  assert.ok(heat > .6 && heat <= 1 && grime > .09 && grime < .1)
  assert.ok(wheels.every(w => !w.heat))
  const packed = new Float32Array(4)
  writeVehicleSurface(packed, 0, surface, 2)
  assert.deepEqual([...packed], [Math.fround(heat), 1, Math.fround(grime), 1])
  renderer.step(1 / 60, [baseVehicle()], () => 0)
  assert.ok(surface.heat < heat && surface.grime === grime && surface.speedKmh === 0)
  writeVehicleSurface(packed, 0, { heat: NaN, speedKmh: Infinity, grime: -1 }, NaN)
  assert.deepEqual([...packed], [0, 0, 0, 0])
})
