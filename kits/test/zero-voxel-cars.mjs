// Automated regression check for #1612 ([Cars P0] Zero voxel cars ever):
//   1. Static source gate: `kits/open-world/street/models-render.ts` has zero `pieces.add(...)` calls.
//   2. Street paint: factory and variant paint overrides (`car-paint.ts`) that every mesh car wears.
//   3. #1679: nearby models keep their own exterior alongside awake cars, with no voxel fallback.
// The procedural LOD2/LOD3 backup fleet this check also covered was retired (#2239): a car with no
// detailed exterior (sculpted package or HMS1 street mesh) leaves the spawn pool instead.
//
//   node ../kits/test/zero-voxel-cars.mjs

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { carPaintOverrideFor, FACTORY_BASE_PAINT, FLEET_PAINT_TILE_LUM } from '../../engine/page/car-paint.ts'
import { CAR_REC_REF_LUM_OFFSET, writeCarPaintRec } from '../../engine/page/husk-materials.ts'
import { setHuskStreet } from '../../engine/page/husk-car.ts'
import { createHuskStreet } from '../../engine/page/husk-street.ts'
import { createModelsRender } from '../open-world/street/models-render.ts'
import { nearEnough } from '../open-world/street/types.ts'
import { VehicleTable } from '../open-world/street/vehicles.ts'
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

// ── 2. Street paint overrides ─────────────────────────────────────────────────
{
  // #1645 C3a: factory fallback doors against the matched full-pack doors. The patches are mean sRGB of 40x24 door
  // regions from GPU captures made before this calibration; the "after" value is a linear-albedo prediction from
  // them (the tint rule of `huskPaintTintAt` on the values `writeCarPaintRec` uploads), not a new capture.
  {
    const lin = (b) => ((b / 255 + 0.055) / 1.055) ** 2.4
    const srgb = (l) => 255 * (1.055 * l ** (1 / 2.4) - 0.055)
    const gap = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])))
    const flagged = (a, b) => gap(a, b) > 15
    const predict = (id, off) => {
      const rec = new Float32Array(128)
      writeCarPaintRec(rec, 0, carPaintOverrideFor({ id, kind: 'car' }, -1), 0.58)
      const detail = Math.min(1.35, Math.max(0.25, FLEET_PAINT_TILE_LUM / rec[CAR_REC_REF_LUM_OFFSET]))
      return off.map((v) => srgb(lin(v) * detail))
    }
    for (const [id, off, on] of [['polygon', [95, 100, 115], [107, 116, 142]], ['suv', [91, 98, 113], [59, 65, 78]]]) {
      assert.ok(flagged(off, on), `${id}: the uncalibrated factory pair is flagged (gap ${gap(off, on)})`)
      const after = predict(id, off)
      assert.ok(!flagged(after, on), `${id}: predicted factory fallback door within 15 of the full pack (gap ${gap(after, on).toFixed(1)})`)
    }
    for (const [off, on] of [[[33, 50, 129], [23, 47, 140]], [[12, 27, 174], [15, 27, 173]]]) assert.ok(!flagged(off, on), 'variant paint pairs already match')
    for (const id of ['polygon', 'suv']) {
      const model = { id, kind: 'car', body: { palette: [0, (20 << 8) | 12], roles: ['', 'paint'] }, variants: [{ name: 'red', body: [0, (20 << 8) | 12] }] }
      const { id: _, ...anonymous } = model
      assert.deepEqual(carPaintOverrideFor(model, 0), carPaintOverrideFor(anonymous, 0), `${id}: a variant wins, with no factory calibration`)
      assert.equal(carPaintOverrideFor(model, 0).refLuminance, undefined)
    }
  }

  const paintOverride = carPaintOverrideFor({
    id: 'saloon',
    kind: 'car',
    body: { palette: [0, (22 << 8) | 12], roles: ['', 'paint'] },
    variants: [{ name: 'red', body: [0, (20 << 8) | 12] }],
  }, 0)
  assert.ok(paintOverride && paintOverride.weight === 1 && paintOverride.color.every((c) => Number.isFinite(c) && c > 0), 'carPaintOverrideFor extracts valid linear RGB paint override')
  // #1645: Factory paint (paint = -1) on shipped HSK1 models matches the baked linear RGB and dielectric clearcoat
  // rather than the placeholder 2444 dark grey + metallicFlake finish that visibly shifted at LOD handoff.
  for (const id of ['polygon', 'suv', 'hoshi_wrt', 'toro_furia_60', 'saloon', 'valor_duelist']) {
    const factory = carPaintOverrideFor({
      id,
      kind: 'car',
      body: { palette: [0, 2444, 1804, 271, 3339], roles: ['', 'paint', 'trim', 'lamp', 'glass'] },
    }, -1)
    assert.deepEqual(factory?.color, FACTORY_BASE_PAINT[id], `${id} factory paint matches baked HSK1 RGB (not dummy 2444)`)
    assert.equal(factory?.finish?.metallic, 0, `${id} factory fallback uses dielectric clearcoat matching HSK1 material map`)
    assert.equal(factory?.finish?.flake, 0, `${id} factory fallback omits metallic flake flop`)
    assert.equal(factory?.finish?.roughness, 0.35, `${id} factory fallback matches baked 0.35 roughness`)
    const noBody = carPaintOverrideFor({ id, kind: 'car' }, -1)
    assert.deepEqual(noBody?.color, FACTORY_BASE_PAINT[id], `${id} factory paint works without voxel body (summoned car fallback)`)
  }
  ok('street paint: factory and variant overrides match the baked paint')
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

// #1679: several models at passing distance compete with the player and another awake car.
{
  const { setBudgetTier } = await import('../../engine/page/bay.ts')
  const { setStreetMesh } = await import('../../engine/page/street-mesh.ts')
  const { heroInstance } = await import('../../engine/page/hero-vehicle.ts')
  setBudgetTier('phone')
  setStreetMesh(true)
  globalThis.location = new URL('https://example.invalid/sf/')
  const hs = createHuskStreet(makeMockDevice(), [], { variant: 'phone' })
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
    robotaxis: Promise.resolve([]), alive: { things: [] },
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
    // Never two meshes for one car; with the backup fleet retired (#2239) a car whose skin is still loading draws nothing.
    assert.ok(heroes.length + hs.stats().drawn <= street.drawn.size, 'at most one mesh per car throughout the handoff')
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
  assert.equal(frame().length, 0, 'no voxel or fallback body stands in while skins load')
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
  assert.equal(frame().length, 6, 'a distant car drops its close exterior')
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

// #1924: the draw line holds on to a drawn car at a phone's distances too (types.ts: 1400 cells, and 1500 for traffic).
for (const line of [1400, 1500]) {
  assert.deepEqual([line - 1, line, line * 1.09].map((d) => nearEnough(d, line, false)), [true, false, false])
  assert.deepEqual([line - 1, line, line * 1.09, line * 1.11].map((d) => nearEnough(d, line, true)), [true, true, true, false])
}
ok('a drawn car is kept to a tenth past the line, at a phone\'s distances')
