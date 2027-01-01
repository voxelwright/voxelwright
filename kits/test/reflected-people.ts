// Who a wet road reflects (#3140): the list the game itself hands to engine/page/car-reflections.ts, made here by the real
// character renderer from the packs the game ships. No GPU. The picture is engine/test/person-reflections.ts.
//   - everyone with a body is in it, whatever their pack says of its surfaces; the contact shadows keep their own list,
//   - nobody inside an enclosed car is, near or far from the camera, nor while they get in or out behind its shut door, as
//     the game's own entry drives it for the player and for somebody another screen tells of; a rider on an open one is,
//   - somebody blended as a ghost is: their depth is in the picture, and a car's rays would take their colour,
//   - up to the second level of detail, either way across each distance, and the nearest eight of them,
//   - on dry ground people alone neither wake the pass nor are asked for.
//
//   node --test kits/test/reflected-people.ts
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import type { CarReflBody } from '../../engine/page/car-reflections.ts'
import type { CarEntryTarget, CarSide } from '../../engine/page/car-entry.ts'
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
const { computeCarEntryAnchors, createCarEntryController } = await import('../../engine/page/car-entry.ts')
const { drawnEntering, enterCar, leaveCar } = await import('../../engine/page/car-seat-actor.ts')
const { getSculptedCarManifest } = await import('../../engine/page/sculpted-car-manifest.ts')
const { sculptedDriverCabin } = await import('../../engine/page/sculpted-car-rig.ts')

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

/** Three shipped cars, a low one and two higher: their size, and where the driver's seat and door are. */
const DOORS: Record<string, Loose> = {
  toro_furia_60: {size: [46, 14, 23], cabin: {seat: [26.19, 3.15, 8.56], ceilY: 11.16, halfW: 2.2}, door: {hinge: [30.04, 7.18, 2.47], length: 8.96, top: 8.88, outer: [8.15, 0.43, 0.46], inner: [5.02, 1.94, 1.04]}},
  hoshi_wrt: {size: [47, 17, 22], cabin: {seat: [24.31, 4.15, 8.18], ceilY: 13.81, halfW: 2.4}, door: {hinge: [32.2, 9.15, 2.14], length: 10.9, top: 10.45, outer: [9.92, 0.56, 0.49], inner: [6.1, 1.87, 1.09]}},
  suv: {size: [47, 19, 23], cabin: {seat: [22.63, 4.15, 8.77], ceilY: 15.52, halfW: 2.9}, door: {hinge: [32.56, 11.03, 2.62], length: 11.34, top: 12.16, outer: [10.32, 0.65, 0.49], inner: [6.35, 1.95, 1.09]}},
}
/** A shipped car standing at FEET, closed or open, and how far its doors are open. */
const carAt = (name: string, enclosed = true): { car: CarEntryTarget; doors: Record<string, number> } => {
  const { size, cabin, door } = DOORS[name], manifest = getSculptedCarManifest(name)!, doors: Record<string, number> = {}
  const spec = { size, front: 0, kind: 'car', door, cabin: { ...sculptedDriverCabin(size, { ...cabin, floorY: cabin.seat[1] }, manifest), enclosed } } as CarEntryTarget['spec']
  const placeLocal = (l: readonly number[]): [number, number, number] => [FEET[0] + l[0] - size[0] / 2, FEET[1] + l[1], FEET[2] + l[2] - size[2] / 2]
  return { doors, car: {
    id: 'car', spec, sample: () => ({ alive: true, center: [FEET[0], FEET[1] + size[1] / 2, FEET[2]], rot: [0, 0, 0, 1], speed: 0, placeLocal }),
    hasOccupant: () => false, ejectOccupant: () => false, setDoorAngle: (rad: number, which: string) => { doors[which] = rad }, ensureAwake() {}, completeMount: () => 'mounted',
  } as unknown as CarEntryTarget }
}

test('nobody on their way in or out behind a shut door, as the entry itself drives them', () => {
  const cars = Object.keys(DOORS).filter((name) => getSculptedCarManifest(name)), groundAt = () => FEET[1], dt = 1 / 30
  assert.equal(cars.length, 3)
  let shut = 0, climbs = 0, outside = 0
  const wrong: string[] = []
  const see = (what: string, pose: Loose, doors: Record<string, number>, enclosed: boolean) => {
    const drawn = drawnEntering(pose), listed = frame([{ p: person(MINE, { own: true, ...drawn }), far: 45 }]).reflected
    assert.equal(drawn.inCar, false, 'how they move is not told that they sit already')
    const closed = Object.values(doors).every((rad) => rad === 0), seated = pose.seatBlend > 0.94
    if (enclosed && closed && seated) { shut++; if (pose.carEntry?.phase === 'climb') climbs++; if (listed) wrong.push(`${what}: listed behind a shut door`) }
    // On the street, at the door, and with a leg still out of it.
    if (!enclosed || pose.seatBlend < 0.5) { outside++; if (!listed) wrong.push(`${what}: not listed outside`) }
  }
  for (const name of cars) for (const side of ['left', 'right'] as CarSide[]) {
    const stand = (car: CarEntryTarget) => car.sample()!.placeLocal(computeCarEntryAnchors(car.spec, 'driver', side).doorStandLocal)
    // The player, by their own controller: also once the wheel is theirs, while they still settle.
    const mine = carAt(name), ctrl = createCarEntryController()
    assert.ok(ctrl.start(mine.car, stand(mine.car), 0, { side }), name)
    for (let f = 0; f < 300 && (ctrl.pose || ctrl.settling); f++) {
      ctrl.step({ dt, groundAt })
      const pose = ctrl.pose ?? ctrl.settling
      if (pose) see(`${name} ${side} in, mine`, pose, mine.doors, true)
    }
    // Somebody another screen tells of, in and out again.
    const theirs = carAt(name), into = enterCar(theirs.car, stand(theirs.car), 0, { seat: 'driver', side, groundAt }, () => {})
    assert.ok(into, name)
    for (let p; (p = into.step(dt));) see(`${name} ${side} in, theirs`, p, theirs.doors, true)
    const from = leaveCar(theirs.car, { seat: 'driver', side, groundAt }, () => {})
    for (let p; from && (p = from.step(dt));) see(`${name} ${side} out`, p, theirs.doors, true)
  }
  const open = carAt(cars[0], false), onto = enterCar(open.car, open.car.sample()!.placeLocal(computeCarEntryAnchors(open.car.spec, 'driver', 'left').doorStandLocal), 0, { seat: 'driver', side: 'left', groundAt }, () => {})
  for (let p; onto && (p = onto.step(dt));) see('an open car', p, open.doors, false)
  assert.ok(shut > 150 && climbs > 100 && outside > 200, `${shut} frames behind a shut door, ${climbs} of them climbing over, ${outside} outside`)
  assert.equal(wrong.length, 0, `${wrong.length} of ${shut + outside} frames: ${[...new Set(wrong)].slice(0, 4).join('; ')}`)
})

test('up to the second level of detail, whichever way they walk', () => {
  // (24 m and 50 m, with 3 m to spare each way: characters.ts.)
  const walk = (seed: number, fars: readonly number[]) => fars.map((far) => {
    const reflected = frame([{ p: person(seed), far }]).reflected
    return [far, people.animOf(seed)!.lodTier, reflected]
  })
  assert.deepEqual(walk(101, [45, 269, 271, 500, 529, 531, 700]), [[45, 0, 1], [269, 0, 1], [271, 1, 1], [500, 1, 1], [529, 1, 1], [531, 2, 0], [700, 2, 0]])
  assert.deepEqual(walk(101, [471, 469, 271, 211, 209, 45]), [[471, 2, 0], [469, 1, 1], [271, 1, 1], [211, 1, 1], [209, 0, 1], [45, 0, 1]])
})

test('a ghost is still in the list once it is blended', async () => {
  const ghost = [{ p: person(MINE, { own: true, ghost: 1 }), far: 45 }]
  frame(ghost)
  // Its pipelines are made when the first one is near.
  await new Promise((done) => setTimeout(done, 20))
  const blended: Loose[] = []
  for (const amount of [0.1, 0.5, 1]) {
    const got = frame([{ p: person(MINE, { own: true, ghost: amount }), far: 45 }])
    blended.length = 0
    people.ghosts!(blended)
    assert.deepEqual([blended.length, got.reflected], [1, 1], `faded ${amount}: drawn blended, and listed`)
  }
})

test('the nearest eight, in order', () => {
  const many = Array.from({ length: 12 }, (_, i) => ({ p: person(100 + i, { at: [FEET[0], FEET[1], FEET[2] + (i * 7 % 12) * 10] }), far: 45 + (i * 7 % 12) * 10 }))
  const got = frame(many, CAR_REFL_PEOPLE), off = Array.from({ length: 8 }, (_, i) => Math.round(got.rods[i * SELF_LIT_FLOATS + 2]))
  assert.equal(got.reflected, 8)
  assert.deepEqual(off, [40, 50, 60, 70, 80, 90, 100, 110])
})

test('each of the eight has a box of their own, and leaves none behind', () => {
  const rods = new Float32Array(CAR_REFL_PEOPLE * SELF_LIT_FLOATS), out = new Float32Array(CAR_REFL_UNIFORM_FLOATS)
  const put = (i: number, x: number) => { for (let o = i * SELF_LIT_FLOATS + 4; o < (i + 1) * SELF_LIT_FLOATS; o += 4) rods.set([x, 5, 9, 1], o) }
  for (let i = 0; i < CAR_REFL_PEOPLE; i++) put(i, 10 * (i + 1))
  const middles = (n: number) => Array.from({ length: n }, (_, i) => Math.round((out[(i + 1) * 8] + out[(i + 1) * 8 + 4]) / 2))
  const around = () => [Math.round(out[0] + 1.8), Math.round(out[4] - 1.8)]
  assert.equal(packReflPeople(rods, 8, [0, 0, 0], out), 8)
  assert.deepEqual([middles(8), around()], [[10, 20, 30, 40, 50, 60, 70, 80], [10, 80]])
  // One whose pose is broken costs the others nothing.
  for (const bad of [NaN, Infinity]) {
    put(2, 30); rods[2 * SELF_LIT_FLOATS + 20] = bad
    assert.equal(packReflPeople(rods, 8, [0, 0, 0], out), 7)
    assert.deepEqual([middles(7), around(), out[3]], [[10, 20, 40, 50, 60, 70, 80], [10, 80], 7])
    assert.ok(out.every(Number.isFinite) && out.subarray(64, 72).every((v) => v === 0))
  }
  assert.equal(packReflPeople(rods, 1, [0, 0, 0], out), 1)
  assert.deepEqual([middles(1), around()], [[10], [10, 10]])
  assert.ok(out.subarray(16).every((v) => v === 0), 'of eight, one is left')
  assert.equal(packReflPeople(rods, 0, [0, 0, 0], out), 0)
  assert.ok(out.every((v) => v === 0), 'and then none')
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
