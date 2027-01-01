// Who a wet road reflects (#3140): the list the game itself hands to engine/page/car-reflections.ts, made here by the real
// character renderer from the packs the game ships. No GPU. The picture is engine/test/person-reflections.ts.
//   - everyone with a body is in it, whatever their pack says of its surfaces; the contact shadows keep their own list,
//   - nobody inside an enclosed car is, near or far from the camera; a rider on an open one is,
//   - nobody blended as a ghost is,
//   - on dry ground people alone neither wake the pass nor are asked for.
//
//   node --test kits/test/reflected-people.ts
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import type { CarReflBody } from '../../engine/page/car-reflections.ts'
import type { Person } from '../../engine/page/people.ts'

type Loose = any
const DIR = new URL('../../engine/sf/characters/', import.meta.url)
const fileOf = (name: string): ArrayBuffer => { const b = readFileSync(new URL(name, DIR)); return b.buffer.slice(b.byteOffset, b.byteOffset + b.length) as ArrayBuffer }
Object.assign(globalThis, {
  GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
  GPUBufferUsage: { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 },
  GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 },
  createImageBitmap: async () => ({ width: 1, height: 1, close() {} }),
  fetch: async (url: string) => url === '/characters/player.mot' ? new Response(fileOf('player.mot')) : new Response(null, { status: 404 }),
})
const { createCharacterRenderer } = await import('../characters/characters.ts')
const { NAMED } = await import('../../engine/page/moves.ts')
const { SELF_LIT_FLOATS } = await import('../../engine/page/character-renderer.ts')
const { CAR_REFL_PEOPLE, CAR_REFL_UNIFORM_FLOATS, carReflPeopleOf, createCarReflections, packReflPeople } = await import('../../engine/page/car-reflections.ts')

const blank = (): Loose => ({})
const pipeline = async (): Promise<Loose> => ({ getBindGroupLayout: blank })
const device: Loose = {
  features: new Set(), limits: { maxTextureDimension2D: 8192 }, lost: new Promise(() => {}),
  createBuffer: (d: Loose) => ({ ...d, destroy() {}, getMappedRange: () => new ArrayBuffer(d.size), unmap() {} }),
  createTexture: () => ({ createView: blank, destroy() {} }),
  createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
  createRenderPipelineAsync: pipeline, createComputePipelineAsync: pipeline,
  createBindGroupLayout: blank, createPipelineLayout: blank, createBindGroup: blank, createSampler: blank,
  pushErrorScope() {}, popErrorScope: async () => null,
  queue: { copyExternalImageToTexture() {}, writeTexture() {}, writeBuffer() {}, onSubmittedWorkDone: async () => {} },
}
const march: Loose = { globals: {}, sun: { all: {} }, localLights: { buffer: {} }, dynShadowSource: blank, panes: blank }
const packs = readdirSync(DIR).filter((f) => f.endsWith('.chr')).map((f) => f.slice(0, -4))
const people = createCharacterRenderer(device, march)
for (const pack of packs) await people.loadBuffer(pack, fileOf(`${pack}.chr`))
await people.setPlayerAvatar('player-one')
packs.forEach((pack, i) => people.setNpcAvatar(100 + i, pack))

const FEET: readonly [number, number, number] = [519_971, 569, 668_909]
const view: Loose = { eye: [FEET[0], FEET[1] + 20, FEET[2] - 40], forward: [0, 0, 1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.55 }
const target: Loose = { size: [1280, 720], format: 'rg11b10ufloat', color: {}, depth: {} }
const person = (seed: number, more: Partial<Person> = {}): Person => ({ seed, own: false, at: [...FEET], yaw: 0, walking: 0, stride: 0, running: 0, pace: 0, ...more }) as Person
const MINE = 4
let clock = 1
/** One frame with these people in it, each `far` from the camera, and who is then in the two lists. */
const frame = (who: readonly { p: Person; far: number }[], room = 8) => {
  clock += 1 / 60
  people.beginFrame([Math.floor(FEET[0] / 64) * 64, 512, Math.floor(FEET[2] / 64) * 64], clock, view.tanHalf)
  for (const { p, far } of who) assert.equal(people.claim(p, far), 'skinned', `${p.seed} ${JSON.stringify(people.stats().declined)}`)
  people.prepare(target, view)
  const out = new Float32Array(room * SELF_LIT_FLOATS)
  return { reflected: people.reflected!(view.eye, out), rods: out, contact: people.selfLit!(view.eye, new Float32Array(room * SELF_LIT_FLOATS)) }
}

test('everyone the game ships has a box as large as a person', () => {
  assert.ok(packs.length >= 23, `${packs.length} packs`)
  const boxes = new Float32Array(CAR_REFL_UNIFORM_FLOATS), contact: string[] = []
  packs.forEach((pack, i) => {
    const got = frame([{ p: person(100 + i), far: 45 }])
    assert.equal(got.reflected, 1, `${pack} is reflected`)
    if (got.contact) contact.push(pack)
    assert.equal(packReflPeople(got.rods, got.reflected, view.eye, boxes), 1)
    const [low, high] = [boxes.subarray(8, 11), boxes.subarray(12, 15)], size = [0, 1, 2].map((k) => high[k] - low[k])
    assert.ok(size[1] > 15 && size[1] < 24 && size[0] > 4 && size[0] < 22 && size[2] > 3 && size[2] < 14, `${pack}: ${size.map((v) => v.toFixed(1))} cells`)
    assert.ok(Math.abs(low[1] - FEET[1]) < 2.5, `${pack} stands on the ground: ${low[1] - FEET[1]}`)
  })
  assert.deepEqual(contact, ['player-one'], 'the contact shadows still leave alone only whose surfaces answer for the sun')
})

test('nobody inside an enclosed car, at any distance; a rider on an open one', () => {
  for (const far of [10, 29, 31, 60, 200]) {
    assert.equal(frame([{ p: person(MINE, { own: true, inCar: true }), far }]).reflected, 0, `the player at the wheel, ${far} cells from the camera`)
    assert.equal(frame([{ p: person(MINE, { own: true }), far }]).reflected, 1, `the player on foot, ${far} cells`)
    // (As person-shadow.ts seats them: `inCar` is whether the car is closed.)
    assert.equal(frame([{ p: person(MINE, { own: true, inCar: false, move: { move: NAMED.sit, t: 10 } as Person['move'] }), far }]).reflected, 1, `the player on an open car, ${far} cells`)
  }
  const outside = frame([{ p: person(MINE, { own: true, inCar: true }), far: 60 }, { p: person(101), far: 60 }])
  assert.equal(outside.reflected, 1, 'the one beside the car is')
})

test('a ghost is left out once it is blended', async () => {
  const ghost = [{ p: person(MINE, { own: true, ghost: 1 }), far: 45 }]
  frame(ghost)
  // Its pipelines are made when the first one is near.
  await new Promise((done) => setTimeout(done, 20))
  assert.equal(frame(ghost).reflected, 0)
  assert.equal(frame([{ p: person(MINE, { own: true }), far: 45 }]).reflected, 1, 'and is back when whole')
})

test('the nearest eight, in order', () => {
  const many = Array.from({ length: 12 }, (_, i) => ({ p: person(100 + i, { at: [FEET[0], FEET[1], FEET[2] + (i * 7 % 12) * 10] }), far: 45 + (i * 7 % 12) * 10 }))
  const got = frame(many, CAR_REFL_PEOPLE), off = Array.from({ length: 8 }, (_, i) => Math.round(got.rods[i * SELF_LIT_FLOATS + 2]))
  assert.equal(got.reflected, 8)
  assert.deepEqual(off, [40, 50, 60, 70, 80, 90, 100, 110])
})

test('a count that is no number is nobody', () => {
  const out = new Float32Array(CAR_REFL_UNIFORM_FLOATS)
  for (const count of [NaN, -3, 0]) assert.equal(packReflPeople(new Float32Array(SELF_LIT_FLOATS), count, [0, 0, 0], out), 0)
  assert.ok(out.every((v) => v === 0))
})

test('people alone wake the pass on wet ground only, and are asked for only where they count', async () => {
  const pass = createCarReflections(device, 'rgba16float'), rods = new Float32Array(CAR_REFL_PEOPLE * SELF_LIT_FLOATS)
  for (const tier of ['low', 'med', 'high', 'ultra'] as const) await pass.warm(tier)
  const car: CarReflBody = { pos: [FEET[0] + 20, FEET[1], FEET[2]], rot: [0, 0, 0, 1], off: [22, 0, 10], size: [44, 14, 20], paint: [0.6, 0.6, 0.6], cabinFrac: 0.4, headLamp: 0, brakeLamp: 0, revLamp: 0, strobeRed: 0, strobeBlue: 0 }
  const away: CarReflBody = { ...car, pos: [FEET[0] + 9000, FEET[1], FEET[2]] }
  const run = (quality: 'low' | 'med' | 'high' | 'ultra', wetness: number, bodies: CarReflBody[]) => {
    let asked = 0, passes = 0
    frame([{ p: person(MINE, { own: true }), far: 45 }])
    const count = carReflPeopleOf({ reflected: (eye, out) => { asked++; return people.reflected!(eye, out) } }, quality, wetness, bodies.length > 0, view.eye, rods)
    const encoder: Loose = { beginComputePass: () => { passes++; return { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} } } }
    // (Told of one person even where none were asked for: the pass must not run for them either.)
    const ran = pass.prepare({
      encoder, quality, view, size: [640, 360], allocSize: [640, 360], sceneColorView: blank(), sceneDepthView: blank(), vis0View: blank(), vis1View: blank(),
      staticReflView: null, staticReflDims: [1, 1], bodies, people: rods, peopleCount: 1, rain: wetness, wetness, nightDark: 0, day: 1, rainMode: 0, time: 1,
      sunDir: [0, 1, 0], shownDirect: 1, sunColor: [1, 1, 1], ambientColor: [0.3, 0.3, 0.3], ndcJitter: [0, 0], cameraCut: false, writeReactive: false,
    })
    return { ran, passes, asked, count }
  }
  const nothing = { ran: false, passes: 0, asked: 0, count: 0 }
  for (const tier of ['low', 'med', 'high', 'ultra'] as const) {
    assert.deepEqual(run(tier, 0, []), nothing, `${tier}: a dry street without cars costs nothing`)
    const far = run(tier, 0, [away])
    assert.deepEqual([far.ran, far.passes], [false, 0], `${tier}: nor does one whose cars are all out of reach`)
  }
  assert.deepEqual(run('low', 0.9, []), nothing, 'low draws no people')
  assert.equal(run('med', 0, [car]).asked, 0, 'med draws nothing on dry ground')
  for (const tier of ['med', 'high', 'ultra'] as const) {
    const wet = run(tier, 0.9, [])
    assert.ok(wet.ran && wet.passes > 2 && wet.count === 1, `${tier}: on wet ground one person is enough`)
  }
  for (const tier of ['high', 'ultra'] as const) assert.equal(run(tier, 0, [car]).count, 1, `${tier}: beside a car a dry frame keeps them out of its rays`)
  pass.destroy()
})
