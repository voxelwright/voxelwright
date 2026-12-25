// Off-thread wheel-well carving (#731): verifies `page/wheel-carve.ts` is GPU/DOM-free, matches `page/wheels.ts`
// re-exports, runs inside the `page/streetfaces.ts` worker off the main thread (producing the exact same carved cells,
// wheelProfile, and filtered surface), and integrates with `living.ts` `wear()` without re-carving on the main thread.
//
//   node ../kits/test/wheel-carve.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { Worker } from 'node:worker_threads'
import { gunzipSync } from 'node:zlib'
import { decodeSurface, encodeSurface } from '../../engine/page/fine.ts'
import { unrun } from '../../engine/page/runs.ts'
import { carveWheelWells, filterCarvedSurface, rollsOnCarWheels, stripTyres } from '../../engine/page/wheel-carve.ts'
import { here } from '../../engine/test/kit.mjs'

/** Minimal RLE encoder matching `runs.ts` `unrun` (`LEB128 count`, `LEB128 paletteIdx`) for synthetic worker payloads. */
function encodeRuns(cells) {
  const palette = [0]
  const indexOf = new Map([[0, 0]])
  const bytes = []
  const writeLeb = (v) => { while (v >= 128) { bytes.push((v & 127) | 128); v >>>= 7 } bytes.push(v) }
  let i = 0
  while (i < cells.length) {
    const k = cells[i]
    let p = indexOf.get(k)
    if (p === undefined) { p = palette.length; palette.push(k); indexOf.set(k, p) }
    let run = 1
    while (i + run < cells.length && cells[i + run] === k) run++
    writeLeb(run)
    writeLeb(p)
    i += run
  }
  return { runs: Buffer.from(bytes).toString('base64'), kinds: palette }
}

/** Runs `page/streetfaces.ts` in a real Node `worker_threads` worker and awaits one message response. */
function askWorker(msg) {
  return new Promise((resolve, reject) => {
    const workerUrl = new URL('../../engine/page/streetfaces.ts', import.meta.url).href
    const bootstrap = `
      import { parentPort } from 'node:worker_threads'
      globalThis.self = {
        onmessage: null,
        postMessage: (data, transfer) => parentPort.postMessage(data, transfer),
      }
      await import(${JSON.stringify(workerUrl)})
      parentPort.on('message', (data) => globalThis.self.onmessage?.({ data }))
    `
    const w = new Worker(bootstrap, { eval: true })
    w.once('message', (data) => { void w.terminate(); resolve(data) })
    w.once('error', (err) => { void w.terminate(); reject(err) })
    w.postMessage(msg)
  })
}

test('wheel-carve.ts imports no GPU or DOM modules and matches wheels.ts re-exports', async () => {
  const src = readFileSync(join(here, 'page', 'wheel-carve.ts'), 'utf8')
  assert.doesNotMatch(src, /gpu\.ts|march\.ts|pieces\.ts|lights\.ts|tube-lights\.ts|GPUDevice|document|window/)
  assert.equal(globalThis.GPUDevice, undefined)
  assert.equal(globalThis.document, undefined)

  const stubElement = () => ({ firstChild: { data: '' }, hidden: false, textContent: '', innerHTML: '', dataset: {}, className: '', style: { setProperty() {}, removeProperty() {} }, classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, append() {}, replaceChildren() {}, remove() {}, setAttribute() {}, addEventListener() {}, removeEventListener() {}, querySelector: () => stubElement(), querySelectorAll: () => [] })

  // Verify `wheels.ts` re-exports the exact same function identities when loaded with minimal DOM/GPU stubs.
  globalThis.document ??= { documentElement: stubElement(), head: stubElement(), body: stubElement(), createElement: stubElement, getElementById: () => null, querySelector: () => null, addEventListener() {}, removeEventListener() {}, hidden: false }
  globalThis.window ??= globalThis
  globalThis.addEventListener ??= () => {}
  globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  globalThis.GPUBufferUsage ??= { UNIFORM: 64, COPY_DST: 8, STORAGE: 128, VERTEX: 32, INDEX: 16 }
  globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
  globalThis.GPUTextureUsage ??= { TEXTURE_BINDING: 4, RENDER_ATTACHMENT: 16, COPY_DST: 2 }
  const wheels = await import('../../engine/page/wheels.ts')
  assert.equal(wheels.carveWheelWells, carveWheelWells)
  assert.equal(wheels.stripTyres, stripTyres)
  assert.equal(wheels.filterCarvedSurface, filterCarvedSurface)
  assert.equal(wheels.rollsOnCarWheels, rollsOnCarWheels)
})

test('streetfaces.ts worker carves wheel wells and filters baked surface off the main thread', async () => {
  const car = JSON.parse(gunzipSync(readFileSync(join(here, 'test/fixtures/mesh-car-wheels/patrol-empty-arches.json.gz'))))
  const look = car.looks[0]
  const [w, h, d] = look.size
  const rawCells = unrun(look.runs, w * h * d, look.palette)

  // Synthesize a baked surface covering every cell corner in the wheel-arch region and on the fender/roof so both
  // pruned (carved) and preserved corners are exercised.
  const cw = w + 1, cd = d + 1
  const pairs = []
  for (let y = 0; y < h; y += 3) {
    for (let z = 0; z < d; z += 4) {
      for (let x = 0; x < w; x += 4) {
        if (!rawCells[(y * d + z) * w + x]) continue
        pairs.push((y * cd + z) * cw + x, 0x80123456)
      }
    }
  }
  const surfacePairs = Uint32Array.from(pairs)
  const surfaceB64 = encodeSurface(surfacePairs)
  const { runs, kinds } = encodeRuns(rawCells)
  const heroFeet = { feet: car.heroWheels }

  // Direct main-thread reference.
  const stripped = stripTyres(rawCells, look.size, look.per, look.low, car.motor, heroFeet)
  const ref = carveWheelWells(stripped, look.size, look.per, look.low, car.motor, car.size, decodeSurface(surfaceB64), { cache: false })
  assert.ok(ref && ref.surface && ref.surface.length < surfacePairs.length, 'reference carve pruned wheel-arch surface entries')

  // Off-thread worker execution via `streetfaces.ts`.
  const workerRes = await askWorker({
    key: 'carve-test',
    runs,
    kinds,
    size: look.size,
    cells: true,
    carve: {
      per: look.per,
      low: look.low,
      motor: {
        front: car.motor.front,
        upright: car.motor.upright,
        feet: car.motor.feet.map((f) => ({ at: f.at, reach: f.reach })),
      },
      thingSize: car.size,
      heroFeet,
      surface: surfaceB64,
    },
  })

  assert.equal(workerRes.error, undefined)
  assert.ok(workerRes.cells instanceof Uint16Array)
  assert.deepEqual(workerRes.wheelProfile, ref.profile)
  assert.equal(Buffer.compare(Buffer.from(workerRes.cells.buffer, workerRes.cells.byteOffset, workerRes.cells.byteLength), Buffer.from(ref.kinds.buffer, ref.kinds.byteOffset, ref.kinds.byteLength)), 0, 'worker carved cells match reference byte-for-byte')
  assert.ok(workerRes.carvedSurface instanceof Uint32Array)
  assert.equal(Buffer.compare(Buffer.from(workerRes.carvedSurface.buffer, workerRes.carvedSurface.byteOffset, workerRes.carvedSurface.byteLength), Buffer.from(ref.surface.buffer, ref.surface.byteOffset, ref.surface.byteLength)), 0, 'worker filtered surface matches reference byte-for-byte')

  // Verify `living.ts` `wear()` uses pre-carved worker outputs directly without re-carving or re-filtering.
  const { living } = await import('../vehicles/living/controller.ts')
  const { thing: makeBorn } = await import('../../engine/page/fine.ts')
  const { createToldScratch } = await import('../../engine/page/told.ts')
  const lookCalls = []
  const preFallback = new Uint16Array(0)
  const fallbackBorn = makeBorn(new Uint16Array(1), [1, 1, 1])
  const sys = living({
    body: () => null,
    person: () => false,
    kind: () => 0,
    send: () => {
      const bornBody = { id: 42, cells: 100, low: [0, 0, 0], size: car.size, com: [car.size[0] / 2, car.size[1] / 2, car.size[2] / 2], faces: new Uint32Array(0) }
      const { told } = createToldScratch()
      told.born.push(bornBody)
      queueMicrotask(() => sys.heard({ spawned: 42 }, told))
    },
    wake: () => {},
    piece: () => undefined,
    input: {
      held: () => false,
      turn: () => [0, 0],
      stick: [0, 0],
      push: () => () => {},
      live: () => true,
      top: 'moving',
      locked: false,
      always() {},
      use() {},
      hold() {},
      thumb: null,
      stickSide: 'left',
    },
    hud: {
      panel: () => globalThis.document.createElement('div'),
      cue: () => ({ remove() {} }),
      card() {},
      notice() {},
    },
    look: (k, sz, opts) => {
      lookCalls.push({ kinds: k, size: sz, opts })
      return { born: { ...fallbackBorn, com: [0, 0, 0] }, pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 0, destroy() {} }
    },
    ground: () => 0,
    made: () => [],
    pose: { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 },
  })
  const spawned = await sys.spawn({
    name: 'precarved',
    cells: new Int32Array(car.size[0] * car.size[1] * car.size[2]),
    size: car.size,
    low: [0, 0, 0],
    motor: car.motor,
    controls: 'drive',
    fine: [{
      size: look.size,
      per: look.per,
      low: look.low,
      cells: workerRes.cells,
      surface: workerRes.carvedSurface,
      wheelProfile: workerRes.wheelProfile,
      carvedFallback: preFallback,
    }],
  })
  assert.equal(spawned.id, 42)
  assert.equal(lookCalls.length, 1)
  assert.equal(lookCalls[0].kinds, workerRes.cells, 'wear() passed worker-carved cells directly without copying/re-carving')
  assert.equal(lookCalls[0].opts.surface, workerRes.carvedSurface, 'wear() passed worker-filtered surface directly without re-decoding')
  assert.equal(lookCalls[0].opts.fallback, preFallback, 'wear() forwarded pre-carved fallback token to look()')
  assert.equal(spawned.wheelProfile, workerRes.wheelProfile, 'wear() adopted worker wheelProfile')
})

test('wheels.ts keeps wheels mounted inside wheel wells under turn roll, crest droop, calm mode, and overturn', async () => {
  const { wheels } = await import('../../engine/page/wheels.ts')
  // Valet records now carry only the coarse body. This fixture still has the full wheel wells.
  const car = JSON.parse(gunzipSync(readFileSync(join(here, 'test/fixtures/mesh-car-wheels/patrol-empty-arches.json.gz'))))
  const look = car.looks[0]
  const rawCells = unrun(look.runs, look.size[0] * look.size[1] * look.size[2], look.palette)
  const carved = carveWheelWells(rawCells, look.size, look.per, look.low, car.motor, car.size, undefined, { cache: false })
  assert.ok(carved, 'carved profile exists')

  const noop = () => ({})
  const makeRenderer = () => wheels({
    createShaderModule: () => ({ getCompilationInfo: () => ({ messages: [] }) }),
    createBindGroupLayout: noop,
    createPipelineLayout: noop,
    createRenderPipelineAsync: async () => ({}),
    createBuffer: noop,
    createBindGroup: noop,
    queue: { writeBuffer: noop },
  }, 'rgba8unorm', {})

  const makeVehicle = (pos, rot = [0, 0, 0, 1], steerRad = 0) => ({
    id: 101,
    pos,
    rot,
    size: car.size,
    low: [0, 0, 0],
    bornLow: [0, 0, 0],
    bornCom: [car.size[0] / 2, car.size[1] / 2, car.size[2] / 2],
    front: car.motor.front,
    steerLimit: car.motor.steer,
    topSpeed: car.motor.top,
    feet: car.motor.feet,
    look: car.motor.wheels,
    hasFine: true,
    profile: carved.profile,
    steerRad,
    fwdSpeed: 230,
  })

  // 1. Car body lifted/rolled 4.5 cells above road during a fast cresting turn (screenshot repro):
  // wheels must stay mounted inside realistic strut droop (>= -1.35 cells), never jumping -4.5 cells out of the arch.
  const renderer = await makeRenderer()
  const rollAngle = 0.22 // ~12.6 deg cornering roll
  const rollQ = [Math.sin(rollAngle * 0.5), 0, 0, Math.cos(rollAngle * 0.5)]
  for (let i = 0; i < 30; i++) {
    renderer.step(1 / 60, [makeVehicle([100, 13.5, 100], rollQ, 0.35)], () => 0)
  }
  const st = renderer.state.get(101)
  assert.ok(st && st.wheels.length === 4)
  for (const [idx, w] of st.wheels.entries()) {
    assert.ok(w.susp >= -1.35 && w.susp <= carved.profile.feet[idx].maxBump,
      `wheel ${idx} droop stayed mounted in arch (got ${w.susp.toFixed(3)} cells, expected >= -1.35)`)
  }

  // 2. Calm / reduced-motion mode must obey the same droop limit (no -4.5 cell escape).
  const prevMatchMedia = globalThis.matchMedia
  globalThis.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} })
  try {
    const calmRenderer = await makeRenderer()
    calmRenderer.step(1 / 60, [makeVehicle([100, 9.0, 100])], () => 0)
    for (let i = 0; i < 40; i++) {
      calmRenderer.step(1 / 60, [makeVehicle([100, 14.0, 100], rollQ, 0.35)], () => 0)
    }
    const calmSt = calmRenderer.state.get(101)
    for (const [idx, w] of calmSt.wheels.entries()) {
      assert.ok(w.susp >= -1.35, `calm wheel ${idx} stayed mounted in arch (got ${w.susp.toFixed(3)})`)
    }
  } finally {
    globalThis.matchMedia = prevMatchMedia
  }

  // 3. Overturned car (rolled 90 deg onto its side, bodyUp[1] <= 0.35) relaxes wheels to rest instead of pushing sideways.
  const sideQ = [Math.SQRT1_2, 0, 0, Math.SQRT1_2]
  const sideRenderer = await makeRenderer()
  sideRenderer.step(1 / 60, [makeVehicle([100, 12.0, 100], sideQ)], () => 0)
  for (const [idx, w] of sideRenderer.state.get(101).wheels.entries()) {
    assert.equal(w.susp, 0, `overturned wheel ${idx} stays centered at rest hub (got ${w.susp})`)
  }

  // 4. Core `WHEELS.press` / `down` telemetry drives bumpstop compression, airborne droop, and keeps resting
  // tyres flush on level ground even when the drawn wheel profile doesn't match `foot.at[1] - 0.6 * foot.reach`.
  const restRenderer = await makeRenderer()
  const restFoot = car.motor.feet[0]
  // Body position where the physics foot sits at static sag (`press = 0.4` -> road at `y = 0`).
  const staticBodyY = car.size[1] / 2 - (restFoot.at[1] - 0.6 * restFoot.reach)
  const restVeh = makeVehicle([100, staticBodyY, 100])
  restRenderer.step(1 / 60, [{ ...restVeh, press: [0.4, 0.4, 0.4, 0.4], down: [1, 1, 1, 1] }], () => 0)
  const restSt = restRenderer.state.get(101)
  for (const [idx, w] of restSt.wheels.entries()) {
    const prof = carved.profile.feet[idx]
    const tyreBottomY = staticBodyY + (prof.restHubY - car.size[1] / 2) + w.susp - prof.radius
    assert.ok(Math.abs(tyreBottomY) <= 0.15,
      `resting core press=0.4 must keep patrol wheel ${idx} flush on road (tyreBottomY=${tyreBottomY.toFixed(3)} cells)`)
  }
  const physRenderer = await makeRenderer()
  const baseVeh = makeVehicle([100, 12.0, 100])
  physRenderer.step(1 / 60, [{ ...baseVeh, press: [0.4, 0.4, 0.9, 0.4], down: [1, 1, 1, 0] }], () => 0)
  const physSt = physRenderer.state.get(101)
  assert.ok(physSt.wheels[2].susp > 0.5,
    `compressed core spring (press=0.9) lifts visual wheel into arch (got ${physSt.wheels[2].susp.toFixed(3)})`)
  assert.ok(physSt.wheels[3].susp < -0.5,
    `airborne core wheel (down=0) droops visual wheel (got ${physSt.wheels[3].susp.toFixed(3)})`)
  // Overturned vehicle still zeroes susp even when `press` is supplied.
  const sidePhys = await makeRenderer()
  sidePhys.step(1 / 60, [{ ...makeVehicle([100, 12.0, 100], sideQ), press: [0.9, 0.9, 0.9, 0.9], down: [1, 1, 1, 1] }], () => 0)
  for (const [idx, w] of sidePhys.state.get(101).wheels.entries()) {
    assert.equal(w.susp, 0, `overturned wheel ${idx} ignores core press and stays at 0 (got ${w.susp})`)
  }

  // 5. Sweeping static ground upward across a 1.25-cell gap above physics rest must track smoothly up to maxBump
  // with no downward snap back to `physDelta` (regression: `< 1.25` threshold sank tyres 1.3 cells into ground).
  const gaps = [0.0, 0.6, 1.0, 1.2, 1.25, 1.3, 1.4, 1.6]
  let prevSusp = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY]
  for (const gap of gaps) {
    const gapRenderer = await makeRenderer()
    gapRenderer.step(1 / 60, [{ ...restVeh, press: [0.4, 0.4, 0.4, 0.4], down: [1, 1, 1, 1] }], () => gap)
    const gapSt = gapRenderer.state.get(101)
    for (const [idx, w] of gapSt.wheels.entries()) {
      const prof = carved.profile.feet[idx]
      assert.ok(w.susp >= prevSusp[idx] - 1e-6,
        `wheel ${idx} susp must not snap downward as ground gap crosses 1.25 (gap=${gap}: ${w.susp.toFixed(3)} < prev ${prevSusp[idx].toFixed(3)})`)
      const tyreBottomY = staticBodyY + (prof.restHubY - car.size[1] / 2) + w.susp - prof.radius
      if (w.susp < prof.maxBump - 1e-4) {
        assert.ok(tyreBottomY >= gap - 0.15,
          `wheel ${idx} must stay atop ground without sinking at gap=${gap} (tyreBottomY=${tyreBottomY.toFixed(3)})`)
      }
      prevSusp[idx] = w.susp
    }
  }
})
