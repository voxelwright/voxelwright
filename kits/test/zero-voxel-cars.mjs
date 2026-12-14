// Automated regression check for #1612 ([Cars P0] Zero voxel cars ever):
//   1. Static source gate: `kits/open-world/street/models-render.ts` has zero `pieces.add(...)` calls.
//   2. Preloaded LOD2/LOD3 polygon fleet geometry & GPU budget gate (<= 4 MB total across all 12 archetypes).
//   3. Runtime simulation on both phone and desktop tiers across boot (frame 0), fast driving (100+ mph),
//      dense traffic (84 cars across all archetypes), full HSK1 upgrade, and memory-pressure demotion to LOD2.
//
//   node ../kits/test/zero-voxel-cars.mjs

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  archetypeForModel,
  buildFleetArchetypeGeometry,
  carPaintOverrideFor,
  FLEET_ARCHETYPES,
  FLEET_LOD2_MAX_BYTES,
} from '../../engine/page/fleet-lod2.ts'
import {
  fleetLod2Info,
  fleetLod2Ready,
  fleetLod2SlotName,
  huskModelMatrix,
  resetFleetLod2Ready,
  setHuskStreet,
  whenFleetLod2Ready,
} from '../../engine/page/husk-car.ts'
import { createHuskStreet } from '../../engine/page/husk-street.ts'
import { createModelsRender, turnOf } from '../open-world/street/models-render.ts'
import { VF_GROUND_KNOWN, VF_HAS_GROUND, VehicleTable } from '../open-world/street/vehicles.ts'
import { VERTEX_FLOATS } from '../../engine/page/husk-view.ts'

const here = dirname(fileURLToPath(import.meta.url))
const ok = (msg) => console.log(`  ok   ${msg}`)

// ── 1. Static source gate: zero voxel-car fallback in models-render.ts ────────
{
  const raw = readFileSync(join(here, '../open-world/street/models-render.ts'), 'utf8')
  const codeOnly = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
  const pieceAdds = [...codeOnly.matchAll(/\bpieces\.add\s*\(/g)]
  assert.equal(pieceAdds.length, 0, `models-render.ts must have zero pieces.add(...) voxel-car calls (found ${pieceAdds.length})`)
  ok('static source gate: zero pieces.add(...) calls in kits/open-world/street/models-render.ts')
}

// ── 2. Preloaded LOD2/LOD3 polygon fleet geometry, archetype map & GPU budget ─
{
  let totalGpuBytes = 3 * 64 * 64 * 4 // shared 64x64 colour/mask/material atlas
  let totalTris = 0
  for (const arch of FLEET_ARCHETYPES) {
    const g = buildFleetArchetypeGeometry(arch)
    assert.ok(g.lod2.triangles >= 250 && g.lod2.triangles <= 2500, `${arch} LOD2 triangle count in clean range (got ${g.lod2.triangles})`)
    assert.ok(g.lod3.triangles >= 80 && g.lod3.triangles <= g.lod2.triangles, `${arch} LOD3 triangle count <= LOD2 (got ${g.lod3.triangles})`)
    const totalV = g.vertices.length / VERTEX_FLOATS
    assert.equal(g.frames.length, totalV * 9, `${arch} frame buffer matches vertex count`)
    for (let i = 0; i < g.indices.length; i++) {
      assert.ok(g.indices[i] < totalV, `${arch} index ${i} (${g.indices[i]}) < vertexCount (${totalV})`)
    }
    for (let v = 0; v < totalV; v++) {
      const o = v * VERTEX_FLOATS
      const nx = g.vertices[o + 3], ny = g.vertices[o + 4], nz = g.vertices[o + 5]
      const len = Math.hypot(nx, ny, nz)
      assert.ok(Number.isFinite(len) && Math.abs(len - 1) < 1e-2, `${arch} vertex ${v} has finite unit normal (len=${len})`)
    }
    totalGpuBytes += g.vertices.byteLength + g.frames.byteLength + g.indices.byteLength
    totalTris += g.totalTriangles
  }
  assert.ok(totalGpuBytes <= FLEET_LOD2_MAX_BYTES, `total fleet LOD2/LOD3 GPU bytes (${totalGpuBytes}) <= ${FLEET_LOD2_MAX_BYTES}`)

  const sampleIds = [
    ['saloon', 'car', 'saloon'],
    ['marconi_3', 'car', 'saloon'],
    ['hoshi_wrt', 'car', 'saloon'],
    ['suv', 'car', 'suv'],
    ['richter_k3', 'car', 'suv'],
    ['hatch', 'car', 'hatch'],
    ['coupe', 'car', 'coupe'],
    ['patrol', 'car', 'coupe'],
    ['caliber_hawk', 'car', 'coupe'],
    ['valor_duelist', 'car', 'coupe'],
    ['furia', 'car', 'supercar'],
    ['toro_furia_60', 'car', 'supercar'],
    ['paymo', 'robotaxi', 'robotaxi'],
    ['van', 'van', 'van'],
    ['truck', 'truck', 'truck'],
    ['bus', 'bus', 'bus'],
    ['trolley', 'trolley', 'trolley'],
    ['streetcar', 'tram', 'streetcar'],
    ['cable-car', 'cable', 'cable-car'],
    ['unknown_future_model', 'car', 'saloon'],
  ]
  for (const [id, kind, expected] of sampleIds) {
    assert.equal(archetypeForModel(id, kind), expected, `archetypeForModel(${id}, ${kind}) === ${expected}`)
  }

  const paintOverride = carPaintOverrideFor({
    id: 'saloon',
    kind: 'car',
    body: { palette: [0, (22 << 8) | 12], roles: ['', 'paint'] },
    variants: [{ name: 'red', body: [0, (20 << 8) | 12] }],
  }, 0)
  assert.ok(paintOverride && paintOverride.weight === 1 && paintOverride.color.every((c) => Number.isFinite(c) && c > 0), 'carPaintOverrideFor extracts valid linear RGB paint override')
  ok(`fleet LOD2/LOD3 geometry & budget verified: ${FLEET_ARCHETYPES.length} archetypes, ${totalTris} total tris, ${(totalGpuBytes / (1024 * 1024)).toFixed(2)} MB GPU (cap ${(FLEET_LOD2_MAX_BYTES / (1024 * 1024)).toFixed(2)} MB)`)
}

// ── 3. Mock WebGPU device for non-GPU HuskStreet + ModelsRender verification ──
function makeMockDevice() {
  globalThis.GPUBufferUsage ??= { VERTEX: 32, INDEX: 16, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, COPY_SRC: 4, COPY_DST: 8 }
  globalThis.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }
  globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
  const buffers = []
  const textures = []
  return {
    buffers,
    textures,
    limits: { minStorageBufferOffsetAlignment: 256 },
    features: new Set(),
    createShaderModule: (d) => ({ label: d?.label ?? 'shader' }),
    createBindGroupLayout: (d) => ({ label: d?.label ?? 'bgl' }),
    createPipelineLayout: (d) => ({ label: d?.label ?? 'pl' }),
    createRenderPipeline: (d) => ({ label: d?.label ?? 'rp' }),
    createComputePipeline: (d) => ({ label: d?.label ?? 'cp' }),
    createBindGroup: (d) => ({ label: d?.label ?? 'bg' }),
    createSampler: (d) => ({ label: d?.label ?? 'samp' }),
    createBuffer(d) {
      const b = { label: d.label ?? 'buf', size: d.size, usage: d.usage, destroyed: false, destroy() { this.destroyed = true } }
      buffers.push(b)
      return b
    },
    createTexture(d) {
      const [w, h] = Array.isArray(d.size) ? d.size : [d.size.width, d.size.height]
      const t = { label: d.label ?? 'tex', width: w, height: h ?? 1, format: d.format, destroyed: false, createView: () => ({ tex: d.label }), destroy() { this.destroyed = true } }
      textures.push(t)
      return t
    },
    pushErrorScope() {},
    popErrorScope: async () => null,
    queue: {
      writeBuffer() {},
      writeTexture() {},
      copyExternalImageToTexture() {},
      submit() {},
      onSubmittedWorkDone: async () => undefined,
    },
  }
}

function makeFakeModel(id, kind, size, front = 0, withMotor = true) {
  const looks = [
    { size: [...size], per: 1, low: [0, 0, 0], palette: [0, (20 << 8) | 12], runs: '' },
    { size: [size[0] * 2, size[1] * 2, size[2] * 2], per: 2, low: [0, 0, 0], palette: [0, (20 << 8) | 12], runs: '' },
  ]
  return {
    id,
    name: id,
    kind,
    size,
    front,
    long: front < 2 ? size[0] : size[2],
    wide: front < 2 ? size[2] : size[0],
    body: { palette: [0, (20 << 8) | 12], roles: ['', 'paint'], runs: '' },
    looks,
    variants: [
      { name: 'white', body: [0, (1 << 8) | 12], looks: [[0, (1 << 8) | 12], [0, (1 << 8) | 12]] },
      { name: 'red', body: [0, (20 << 8) | 12], looks: [[0, (20 << 8) | 12], [0, (20 << 8) | 12]] },
    ],
    ...(withMotor ? {
      motor: {
        front,
        upright: 1,
        steer: 0.55,
        top: 480,
        feet: [
          { at: [size[0] * 0.25, 3, 2], reach: 4 },
          { at: [size[0] * 0.25, 3, size[2] - 2], reach: 4 },
          { at: [size[0] * 0.75, 3, 2], reach: 4 },
          { at: [size[0] * 0.75, 3, size[2] - 2], reach: 4 },
        ],
      },
    } : {}),
  }
}

// ── 4. Runtime simulation across phone & desktop tiers ────────────────────────
for (const variant of ['phone', 'desktop']) {
  resetFleetLod2Ready()
  assert.equal(fleetLod2Ready(), false, `${variant}: fleetLod2Ready starts false before preload`)
  const readyPromise = whenFleetLod2Ready()
  // Resetting before readiness resolves (e.g., early device.lost) must NOT strand pending #1611 waiters.
  resetFleetLod2Ready()

  const dev = makeMockDevice()
  const hs = createHuskStreet(dev, ['suv'], { variant })
  const info = hs.preloadFleetLod2()
  assert.equal(hs.name, '', `${variant}: hs.name stays empty when only fleet LOD2 slots are loaded (never leaks fleet:*)`)
  assert.equal(fleetLod2Ready(), true, `${variant}: fleetLod2Ready flips true synchronously after preloadFleetLod2`)
  assert.equal(info.archetypes, FLEET_ARCHETYPES.length, `${variant}: all ${FLEET_ARCHETYPES.length} archetypes preloaded`)
  assert.ok(info.gpuBytes > 0 && info.gpuBytes <= FLEET_LOD2_MAX_BYTES, `${variant}: preloaded fleet GPU bytes (${info.gpuBytes}) within 4 MB budget`)
  const resolved = await readyPromise
  assert.equal(resolved.archetypes, FLEET_ARCHETYPES.length, `${variant}: whenFleetLod2Ready() resolves for #1611 loader gate`)
  assert.deepEqual(fleetLod2Info(), info)
  setHuskStreet(hs)

  let piecesAddCalls = 0
  const vehicles = new VehicleTable()
  const traffic = []
  const parked = []
  const living = []

  const modelsRender = createModelsRender(
    {
      cars: new URL('https://example.invalid/cars/'),
      hour: () => 12,
      pieces: {
        add() {
          piecesAddCalls++
          throw new Error('pieces.add must NEVER be called for street cars (#1612)')
        },
        detail() { return 0 },
      },
      alive: {
        pieces: (t) => {
          if (t?.__mockBody) return { body: t.__mockBody, worn: t.worn ?? [] }
          return { body: null, worn: [] }
        },
      },
    },
    vehicles,
    {
      changedNear: () => false,
      hasLoadedGround: () => true,
      wheelAt: () => 0,
      roadAt: () => 0,
    },
    {
      getSimTime: () => 1.0,
      getPendingCars: () => [],
      getParkedCars: () => parked,
      getTrafficCars: () => traffic,
      getLivingCars: () => living,
    },
  )

  // Spawn 84 dense traffic & parked cars spanning all 12 archetypes (including front=1 hatch & transit).
  const roster = [
    makeFakeModel('saloon', 'car', [47, 14, 21], 0, true),
    makeFakeModel('suv', 'car', [47, 16, 22], 0, true),
    makeFakeModel('hatch', 'car', [43, 15, 20], 1, true),
    makeFakeModel('coupe', 'car', [45, 13, 20], 0, true),
    makeFakeModel('patrol', 'car', [46, 14, 21], 0, true),
    makeFakeModel('toro_furia_60', 'car', [45, 12, 21], 0, true),
    makeFakeModel('paymo', 'robotaxi', [47, 19, 22], 0, true),
    makeFakeModel('van', 'van', [60, 26, 21], 0, true),
    makeFakeModel('truck', 'truck', [80, 35, 25], 0, true),
    makeFakeModel('bus', 'bus', [122, 33, 26], 0, false),
    makeFakeModel('trolley', 'trolley', [122, 46, 26], 0, false),
    makeFakeModel('streetcar', 'tram', [142, 39, 27], 0, false),
    makeFakeModel('cable-car', 'cable', [83, 33, 24], 0, false),
    makeFakeModel('hoshi_wrt', 'car', [45, 14, 20], 0, true),
  ]
  for (let i = 0; i < 84; i++) {
    const m = roster[i % roster.length]
    const isTransit = m.kind === 'bus' || m.kind === 'trolley' || m.kind === 'tram' || m.kind === 'cable'
    const kind = m.kind === 'tram' ? 'tram' : m.kind === 'cable' ? 'cable' : (i % 3 === 0 && !isTransit ? 'parked' : 'traffic')
    const car = vehicles.alloc({
      id: i + 1,
      model: m,
      paint: i % 2,
      kind,
      seed: i + 10,
      lifecycle: { kind: kind === 'parked' ? 'parked' : (kind === 'tram' || kind === 'cable') ? 'rail' : 'driving' },
      x: 80 + i * 5,
      y: 0,
      z: ((i % 3) - 1) * 18,
      heading: 0,
      v: kind === 'parked' ? 0 : 120,
    })
    vehicles.setFlag(car, VF_GROUND_KNOWN | VF_HAS_GROUND, true)
    if (kind === 'parked') parked.push(car)
    else traffic.push(car)
  }

  const allCars = [...traffic, ...parked]
  const viewAt = (eyeX) => ({
    eye: [eyeX, 25, 0],
    forward: [1, 0, 0],
    right: [0, 0, 1],
    up: [0, 1, 0],
    tanHalf: Math.tan((50 * Math.PI) / 360),
  })

  // Phase A: Boot frame 0 (before any HSK1/HMS1 loads)
  const v0 = viewAt(0)
  for (const c of allCars) modelsRender.show(c, v0, 0.1)
  modelsRender.meshCars(v0)
  hs.collectAll((id, out) => modelsRender.huskCars(id, out), v0, 1280, 720)
  const stBoot = hs.stats()
  assert.equal(piecesAddCalls, 0, `${variant} boot frame 0: zero pieces.add voxel-car calls`)
  assert.equal(stBoot.drawn, modelsRender.drawn.size, `${variant} boot frame 0: 100% of drawn street cars render via polygon meshes`)
  assert.ok(stBoot.drawn >= 40, `${variant} boot frame 0: dense traffic drawn via preloaded LOD2/LOD3 polygon fleet (got ${stBoot.drawn})`)
  assert.equal(stBoot.byLevel[2] + stBoot.byLevel[3], stBoot.visible, `${variant} boot frame 0: every visible car renders at LOD2 or LOD3 polygon mesh`)
  assert.ok(modelsRender.meshWheels().length > 0, `${variant} boot frame 0: motorized LOD2 fleet cars keep 3D wheels`)

  // Phase B: Fast driving sweep (150 mph = ~670 cells/s across 30 frames with dense oncoming/ahead traffic)
  let fastDrivingMaxDrawn = 0
  for (let f = 1; f <= 30; f++) {
    const v = viewAt(f * 25)
    for (const c of allCars) {
      if (c.kind === 'traffic') c.x += 24
      modelsRender.show(c, v, f * 0.05)
    }
    modelsRender.meshCars(v)
    hs.collectAll((id, out) => modelsRender.huskCars(id, out), v, 1280, 720)
    fastDrivingMaxDrawn = Math.max(fastDrivingMaxDrawn, hs.stats().drawn)
  }
  assert.equal(piecesAddCalls, 0, `${variant} fast driving sweep: zero pieces.add voxel-car calls`)
  assert.ok(fastDrivingMaxDrawn >= 40 && hs.stats().drawn > 0, `${variant} fast driving sweep: cars stay rendered on polygon meshes (max=${fastDrivingMaxDrawn}, last=${hs.stats().drawn})`)

  // Phase C: Memory-pressure trim, living front!==0 orientation & demoteToLod2 check (never falls back to voxels!)
  modelsRender.trimFaces()
  assert.equal(hs.demoteToLod2('suv'), false, `${variant}: demoteToLod2 returns false when no full pack loaded`)
  // Living physics-awake car with front=2 must strip model front yaw so fleet +x mesh faces heading cleanly.
  const front2Model = makeFakeModel('hatch_f2', 'car', [43, 15, 20], 2, true)
  const heading = 0.65
  const bodyRot = turnOf(front2Model, heading, 0, 0)
  const mockThing = {
    id: 9001,
    alive: true,
    low: [0, 0, 0],
    __mockBody: {
      pos: [100, 5, 20],
      rot: bodyRot,
      lamps: [0, 0, 1, 3],
      born: { low: [0, 0, 0], com: [21.5, 4, 10] },
    },
  }
  const livingCar = vehicles.alloc({
    id: 9001,
    model: front2Model,
    paint: 0,
    kind: 'traffic',
    seed: 9001,
    lifecycle: { kind: 'living_idle', thing: mockThing },
    x: 100,
    y: 5,
    z: 20,
    heading,
    v: 0,
  })
  living.push(livingCar)
  const outHatch = []
  modelsRender.huskCars(fleetLod2SlotName('hatch'), outHatch)
  const livingPose = outHatch.find((p) => p.key === 9001)
  assert.ok(livingPose, `${variant}: living front=2 car emitted into fleet:hatch`)
  const expectedRot = turnOf({ front: 0 }, heading, 0, 0)
  const dotQ = Math.abs(
    livingPose.rot[0] * expectedRot[0] + livingPose.rot[1] * expectedRot[1]
    + livingPose.rot[2] * expectedRot[2] + livingPose.rot[3] * expectedRot[3],
  )
  assert.ok(dotQ > 0.9999, `${variant}: living front=2 fleet pose strips model front yaw (dot=${dotQ})`)
  const mRef = huskModelMatrix(new Float64Array(16), { pos: mockThing.__mockBody.pos, rot: bodyRot, off: [21.5, 4, 10], size: front2Model.size })
  const mFleet = huskModelMatrix(new Float64Array(16), livingPose)
  assert.ok(
    Math.hypot(mRef[12] - mFleet[12], mRef[13] - mFleet[13], mRef[14] - mFleet[14]) < 1e-4,
    `${variant}: living front=2 fleet pose preserves exact world translation`,
  )
  // An awake car wears its skin on a separate piece, not the physics body.
  mockThing.worn = [{ hero: { skin: { id: mockThing.id } } }]
  modelsRender.huskCars(fleetLod2SlotName('hatch'), outHatch)
  assert.ok(!outHatch.some(p => p.key === mockThing.id), 'the fleet cannot hide a ready worn exterior after wake')
  mockThing.worn = []
  livingCar.meshDrawn = true
  modelsRender.huskCars(fleetLod2SlotName('hatch'), outHatch)
  assert.ok(!outHatch.some(p => p.key === mockThing.id), 'the street skin owns the car during landing')
  livingCar.meshDrawn = false
  modelsRender.huskCars(fleetLod2SlotName('hatch'), outHatch)
  assert.ok(outHatch.some(p => p.key === mockThing.id), 'fallback resumes if neither detailed skin is available')
  living.length = 0

  // Verify fleet:suv slot stays intact and draws all SUVs on LOD2/LOD3
  const vMid = viewAt(720)
  for (const c of allCars) modelsRender.show(c, vMid, 2.0)
  modelsRender.meshCars(vMid)
  hs.collectAll((id, out) => modelsRender.huskCars(id, out), vMid, 1280, 720)
  assert.equal(piecesAddCalls, 0, `${variant} memory pressure: zero pieces.add voxel-car calls`)
  assert.ok(hs.stats().models[fleetLod2SlotName('suv')]?.drawn > 0, `${variant} memory pressure: SUVs stay on preloaded fleet:suv LOD2/LOD3 mesh`)

  // Teardown verification
  setHuskStreet(null)
  hs.unload()
  assert.equal(fleetLod2Ready(), false, `${variant}: unload() resets fleetLod2Ready`)
  const fleetBuffers = dev.buffers.filter((b) => b.label.startsWith('fleet-lod2-'))
  const fleetTextures = dev.textures.filter((t) => t.label.startsWith('fleet-lod2-'))
  assert.equal(fleetBuffers.length, FLEET_ARCHETYPES.length * 3, `${variant}: 3 GPU buffers per archetype`)
  assert.equal(fleetTextures.length, 3, `${variant}: 3 shared atlas textures for entire fleet`)
  assert.ok(fleetBuffers.every((b) => b.destroyed), `${variant}: unload() destroys all fleet LOD2 GPU buffers`)
  assert.ok(fleetTextures.every((t) => t.destroyed), `${variant}: unload() destroys all shared fleet atlas textures`)

  ok(`${variant} tier verified: boot frame 0 (${stBoot.drawn} cars at LOD2/LOD3), 30-frame fast driving, dense traffic & memory pressure all had 0 pieces.add voxel-car calls`)
}

// #1679: several models at passing distance compete with the player and another awake car.
{
  const { setBudgetTier } = await import('../../engine/page/bay.ts')
  const { setStreetMesh } = await import('../../engine/page/street-mesh.ts')
  const { heroInstance } = await import('../../engine/page/hero-vehicle.ts')
  setBudgetTier('phone')
  setStreetMesh(true)
  globalThis.location = new URL('https://example.invalid/sf/')
  const hs = createHuskStreet(makeMockDevice(), [], { variant: 'phone' })
  hs.preloadFleetLod2()
  setHuskStreet(hs)
  const vehicles = new VehicleTable()
  const loads = []
  const awake = new Set()
  const renderer = {
    surfaceMaskKeys: () => awake,
    async loadSkin(id) { loads.push(id); return { id, release() {} } },
    forkSkin(root) { return { id: root.id, release() {} } },
  }
  const street = createModelsRender({
    cars: new URL('cars/', location), hour: () => 12, heroRenderer: async () => renderer,
    robotaxis: Promise.resolve([]),
  }, vehicles, {}, { getLivingCars: () => [] })
  const view = { eye: [0, 0, 0], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.6 }
  const parked = (id, name, x, kind = 'parked') => {
    const model = makeFakeModel(name, 'car', [57, 19, 24])
    model.body.runs = Buffer.from([0x88, 0xcb, 1, 1]).toString('base64') // 57 × 19 × 24 body cells
    const sha256 = String(id).repeat(64)
    model.heroMesh = { version: 1, url: sha256 + '.hms', sha256, byteLength: 256 }
    const car = vehicles.alloc({ id, model, paint: 0, kind, seed: id, lifecycle: { kind: kind === 'traffic' ? 'driving' : 'parked' }, x, y: 0, z: 0, heading: 0, v: kind === 'traffic' ? 100 : 0 })
    street.show(car, view, 0)
    return car
  }
  const frame = () => {
    const heroes = street.meshCars(view)
    hs.collectAll(street.huskCars, view, 440, 764)
    assert.equal(heroes.length + hs.stats().drawn, street.drawn.size, 'one mesh per car throughout the handoff')
    return heroes
  }
  const settle = async () => {
    for (let i = 0; i < 4; i++) { frame(); await new Promise(resolve => setImmediate(resolve)) }
    return frame()
  }
  const nearCars = [parked(1, 'patrol', 290), parked(2, 'suv', 210), parked(3, 'polygon', 42),
    parked(4, 'pious', 140), parked(5, 'steiner', 80), parked(6, 'furia', 300)]
  awake.add('player-mask')
  awake.add('passenger-mask')
  assert.equal(frame().length, 0, 'fleet covers pending loads')
  const poses = await settle()
  for (const car of nearCars) {
    const pose = poses.find(p => p.key === car.id)
    assert.ok(pose, `nearby ${car.model.id} keeps its own exterior with both awake masks occupied`)
    assert.equal(heroInstance(pose, view.eye, { cameraDistCells: car.x }).skin.id, 'street-type:' + car.model.id)
  }
  assert.equal(loads.length, nearCars.length)
  const approaching = parked(7, 'adler', 590, 'traffic')
  assert.ok((await settle()).some(p => p.key === approaching.id), 'oncoming car prepares ahead of the close pass')
  approaching.x = 55
  awake.clear()
  assert.equal(frame().length, 7)
  assert.equal(loads.length, 7, 'crossing the close boundary and changing player masks cause no reload')
  approaching.x = 1200
  assert.equal(frame().length, 6, 'a distant car returns to the fleet')
  approaching.x = 90
  assert.equal(frame().length, 7, 'returning traffic reuses the warm skin')
  awake.add('player-mask')
  awake.add('passenger-mask')
  const eighth = parked(8, 'rove', 270)
  const ninth = parked(9, 'additional-model', 250, 'traffic')
  const crowd = await settle()
  assert.equal(crowd.length, 9, 'a ninth nearby model can exceed the idle working set')
  assert.equal(loads.length, 9)
  ninth.x = 1200
  assert.equal(frame().length, 8)
  assert.equal(street.streetMesh.typeCount, 8, 'the extra asset retires when the group disperses')
  eighth.x = 1100
  assert.equal(frame().length, 8, 'a drawn car stays detailed inside the hysteresis margin')
  street.streetMesh.clear()
  assert.equal(street.streetMesh.count, 0)
  assert.equal(street.streetMesh.typeCount, 0)
  setHuskStreet(null)
  hs.unload()
  setStreetMesh(false)
  setBudgetTier('desktop')
  ok('phone: all nine nearby models use their own exterior alongside awake cars')
}
