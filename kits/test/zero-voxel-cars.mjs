// Automated regression check for #1612 ([Cars P0] Zero voxel cars ever):
//   1. Static source gate: `kits/open-world/street/models-render.ts` has zero `pieces.add(...)` calls.
//   2. Street paint: factory and variant paint overrides (`car-paint.ts`) that every mesh car wears.
//   3. #2239: absent, not broken. The procedural LOD2/LOD3 backup fleet, the HMS1 street meshes and the HSK1 packs were
//      retired, so a record with only those (no sculpted package) leaves the spawn pool and every spawn path skips it:
//      the police and the robotaxi fall back to a drawable car instead of an invisible one.
//   4. #3053: automatic lamps fade together on the street meshes and in the local light buffer.
//
//   node ../kits/test/zero-voxel-cars.mjs

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { carPaintOverrideFor, FACTORY_BASE_PAINT, FLEET_PAINT_TILE_LUM } from '../../engine/page/car-paint.ts'
import { CAR_REC_REF_LUM_OFFSET, writeCarPaintRec } from '../../engine/page/husk-materials.ts'
import { ownsDetailedExterior } from '../open-world/street/car-detail.ts'
import { createModelsRender } from '../open-world/street/models-render.ts'
import { createTrafficSystem } from '../open-world/street/traffic-system.ts'
import { beamUnderSky, createLocalLights } from '../../engine/page/lights.ts'
import { nearEnough } from '../open-world/street/types.ts'
import { VehicleTable } from '../open-world/street/vehicles.ts'
import { MARKED_PATROL } from '../../engine/page/traffic-ai.ts'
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

// ── 3. #2239: a record nothing can draw is absent, never spawned invisible ──
{
  const motor = { front: 0, upright: 1, steer: 0.55, top: 480, feet: [{ at: [14, 3, 2], reach: 4 }, { at: [14, 3, 22], reach: 4 }, { at: [43, 3, 2], reach: 4 }, { at: [43, 3, 22], reach: 4 }] }
  const record = (extra) => ({ name: 'x', kind: 'car', size: [57, 19, 24], body: { palette: [0, 12], runs: '' }, looks: [], variants: [], motor, ...extra })
  const sha = 'a'.repeat(64)
  const records = {
    // The shapes the current release still lists: an HMS1-only patrol, an HSK1-only marked patrol and robotaxi.
    patrol: record({ heroMesh: { version: 1, url: `${sha}.hms`, sha256: sha, byteLength: 256 } }),
    [MARKED_PATROL]: record({ husk: { desktop: { url: `${sha}.hsk` } } }),
    paymo: record({ kind: 'robotaxi', husk: { desktop: { url: `${sha}.hsk` } } }),
    saloon: record({ sculpted: { base: 'saloon/' } }),
  }
  const index = { cars: [{ id: 'saloon', kind: 'car' }, { id: 'paymo', kind: 'robotaxi' }, { id: 'patrol', kind: 'car' }, { id: MARKED_PATROL, kind: 'car' }] }
  assert.deepEqual(Object.entries(records).filter(([, r]) => ownsDetailedExterior(r)).map(([id]) => id), ['saloon'], 'only a sculpted package counts as a detailed exterior')
  const realFetch = globalThis.fetch
  globalThis.location ??= new URL('https://example.invalid/sf/')
  globalThis.fetch = async (url) => {
    const name = String(url).split('/cars/')[1]
    const body = name === 'index.json' ? index : records[name?.replace(/\.json$/, '')]
    return body ? new Response(JSON.stringify(body), { status: 200 }) : new Response('', { status: 404 })
  }
  try {
    const street = createModelsRender({ cars: new URL('https://example.invalid/sf/cars/'), hour: () => 12, alive: { things: [] } },
      new VehicleTable(), {}, { getLivingCars: () => [], getSimTime: () => 0 })
    street.askCars()
    for (let i = 0; i < 20 && street.ready.size < 3; i++) await new Promise((resolve) => setTimeout(resolve, 5))
    await Promise.all([...street.models.values()])
    await new Promise((resolve) => setTimeout(resolve, 5))
    const ids = street.library.map((c) => c.id)
    assert.ok(ids.includes('saloon'), 'the sculpted car stays in the spawn pool')
    for (const id of ['patrol', MARKED_PATROL]) {
      assert.ok(!ids.includes(id), `${id} (no sculpted package) leaves the spawn pool`)
      assert.equal(street.hasModel(id), false, `nobody waits for or spawns ${id}: nothing would draw it`)
      assert.equal(street.drawable(street.ready.get(id)), undefined)
    }
    assert.equal(street.hasModel('saloon'), true)
    assert.equal(street.robotaxiModels.size, 0, 'a robotaxi with only an HSK1 pack is absent')
    assert.equal(street.hasModel('paymo'), false)
    assert.equal(street.patrolCar()?.id, 'saloon', 'police without a sculpted patrol car drive a drawable sedan')
    assert.equal(street.policeModel(), 'saloon', 'the intro waits for a police car that can be drawn')
  } finally {
    globalThis.fetch = realFetch
  }
  ok('#2239: records with only an HMS1 mesh or HSK1 pack are absent; police fall back to a sculpted car')

  // A picture taken again has the same cars at its kerbs (engine/sf/loading-postcards.ts): a pinned cast holds through the
  // hours that would turn it, and whatever joins the fleet.
  {
    const fleet = ['adler', 'hoshi_wrt', 'pious', 'polygon', 'rove', 'saloon', 'steiner', 'suv'], late = 'valor_duelist'
    let now = 0
    const realFetch = globalThis.fetch
    globalThis.fetch = async (url) => {
      const name = String(url).split('/cars/')[1]
      return new Response(JSON.stringify(name === 'index.json' ? { cars: [...fleet, late].map((id) => ({ id, kind: 'car' })) } : record({ sculpted: { base: `${name.replace(/\.json$/, '')}/` } })), { status: 200 })
    }
    try {
      const street = createModelsRender({ cars: new URL('https://example.invalid/sf/cars/'), hour: () => 12, clock: () => now, alive: { things: [] } },
        new VehicleTable(), {}, { getLivingCars: () => [], getSimTime: () => 0 })
      street.askCars()
      for (let i = 0; i < 20 && street.ready.size < 9; i++) await new Promise((resolve) => setTimeout(resolve, 5))
      const cast = () => [...street.ready.values()].filter(street.inCast).map((m) => m.id).sort()
      const seen = new Set()
      for (now = 0; now < 9 * 180; now += 180) { street.pinCast(null); seen.add(cast().join()) }
      assert.equal(seen.size, 9, 'the street turns its cast by the hour')
      for (now = 0; now < 9 * 180; now += 180) { street.pinCast(['rove', 'suv']); assert.deepEqual(cast(), ['rove', 'suv'], `pinned, at ${now} s`) }
      const needs = new Map()
      street.huskNeeds([0, 0, 0], needs)
      assert.deepEqual([...needs.keys()].sort(), ['rove', 'suv'], 'a pinned cast is what is kept loaded')
      street.pinCast(null)
      assert.equal(cast().length, 5, 'let go, the street has its own cast again')
    } finally {
      globalThis.fetch = realFetch
    }
    ok('a pinned cast holds the kerbs to its models through the hours; let go, it turns again')
  }
}

// #1924: the draw line holds on to a drawn car at a phone's distances too (types.ts: 1400 cells, and 1500 for traffic).
for (const line of [1400, 1500]) {
  assert.deepEqual([line - 1, line, line * 1.09].map((d) => nearEnough(d, line, false)), [true, false, false])
  assert.deepEqual([line - 1, line, line * 1.09, line * 1.11].map((d) => nearEnough(d, line, true)), [true, true, true, false])
}
ok('a drawn car is kept to a tenth past the line, at a phone\'s distances')

// #3053: the same automatic level drives each mesh lens and the beams the street submits.
{
  const view = { eye: [0, 20, 0], forward: [0, 0, 1], tanHalf: 0.6 }
  const moving = {
    kind: 'traffic', lifecycle: { kind: 'driving' }, v: 45,
    model: { kind: 'car', front: 0, long: 44, wide: 18, size: [44, 15, 18] },
    x: 0, y: 0, z: 100, pitch: 0, heading: -Math.PI / 2,
  }
  const taxi = { ...moving, model: { kind: 'robotaxi' } }
  const fleet = [moving, taxi, { ...moving, kind: 'tram' }, { ...moving, kind: 'cable' }]
  let dark = 0.2, samples = 0
  const options = { shocks: [], lights: () => { samples++; return dark } }
  const vehicles = new VehicleTable()
  const hooks = { isEnabled: () => true, getSimTime: () => 0 }
  const models = createModelsRender(options, vehicles, {}, hooks)
  const street = createTrafficSystem(options, { drivingSign: 1 }, vehicles, {}, models, hooks)
  street.traffic.push(moving)

  // Capture the uniform upload from the real light packer with the car shining into view from behind.
  let packet
  const usage = globalThis.GPUBufferUsage
  globalThis.GPUBufferUsage = { UNIFORM: 1, COPY_DST: 2 }
  const lights = createLocalLights({
    createBuffer: (desc) => desc,
    queue: { writeBuffer(_buffer, _offset, data, start, size) { packet = new Float32Array(data, start, size / 4) } },
  })
  if (usage === undefined) delete globalThis.GPUBufferUsage
  else globalThis.GPUBufferUsage = usage
  const pack = () => {
    lights.beginFrame({ eye: view.eye, forward: [0, 0, -1] }, 0, 0, 0, 'high', dark, 0)
    street.lights(lights)
    lights.finishFrame()
    if (!lights.count) return 0
    // Eight header words, 128 grid words, then RGB at word eight of each 16-word light.
    const red = 8 + 128 + 8
    assert.equal(packet[red], packet[red + 16], 'the twin beams have equal power')
    return packet[red] / (8.4 * 0.76 * beamUnderSky(dark, 0)) // fraction of the twin low-beam power this sky leaves (#3120)
  }
  for (const hz of [30, 60, 120]) {
    let previous = 0, beam = 0
    const span = 0.3 * hz
    for (let i = 0; i <= 3 * span; i++) {
      // Reverse twice mid-fade, then let the lamps reach both endpoints. Simulation time stays frozen.
      dark = (i > 0 && i <= hz / 5) || (i > span && i <= 2 * span) ? 0.21 : 0.2
      samples = 0
      models.stepAutoLamps(1000 * i / hz)
      models.show(moving, view)
      const head = moving.lamps[2], red = pack()
      assert.ok(Math.abs(head - previous) <= 1 / span + 1e-8, `${hz} Hz frame ${i}: lens ${previous} -> ${head}`)
      assert.ok(Math.abs(red - beam) <= 1 / span + 0.021, `${hz} Hz frame ${i}: beam ${beam} -> ${red}`)
      assert.ok(Math.abs(red - head) <= 0.021, 'packed beam follows mesh down to its cutoff')
      assert.equal(pack(), red)
      for (const car of fleet) assert.equal(models.carLampState(car, 0).head, head)
      assert.equal(samples, 1, 'one darkness sample across vehicles, lenses and repeated light collection')
      if (i === 0) assert.equal(head, 0, 'the threshold itself stays dark')
      if (i === hz / 5) assert.ok(Math.abs(head - 2 / 3) < 1e-8)
      if (i === span) assert.ok(Math.abs(head - 1 / 3) < 1e-8)
      if (i === 2 * span) assert.equal(head, 1)
      previous = head
      beam = red
    }
    assert.ok(previous < 1e-8 && beam === 0)
    ok(`automatic traffic lenses and packed beams fade together through reversals at ${hz} Hz`)
  }

  let hour = 23
  const standalone = createModelsRender({ hour: () => hour }, vehicles, {}, hooks)
  assert.equal(standalone.carLampState(moving, 0).head, 1)
  hour = 12
  assert.equal(standalone.carLampState(moving, 0.15).head, 0.5)
  assert.equal(standalone.carLampState(taxi, 0.15).head, 0.5)
  assert.equal(standalone.carLampState(moving, 0.3).head, 0)
  ok('standalone draws share the same fade with the time-of-day fallback')

  dark = 1
  models.resetAutoLamps()
  models.stepAutoLamps(1000)
  const { carLampState } = models
  assert.equal(carLampState(moving, 1).head, 1, 'first night frame starts fully lit')
  const parked = { ...moving, kind: 'parked', lifecycle: { kind: 'parked' }, v: 0 }
  assert.deepEqual(carLampState(parked, 1), { head: 0, brake: 0, hazard: 0 })
  dark = 0.2
  models.stepAutoLamps(1150)
  const flashing = { ...moving, v: 0, beamFlash: 2 }
  assert.deepEqual(carLampState(flashing, 1), { head: 1.8, brake: 0.65, hazard: 0 })
  assert.deepEqual(carLampState(flashing, 2), { head: 0.5, brake: 0.65, hazard: 0 })
  assert.equal(carLampState({ ...taxi, v: 0 }, 1).brake, 0.85)
  const charging = { ...parked, model: taxi.model, lifecycle: { kind: 'depot', depot: { phase: 'charging' } } }
  assert.deepEqual(carLampState(charging, 1), { head: 0.5, brake: 0.25, hazard: 0 })
  const stuck = { ...taxi, lifecycle: { kind: 'robotaxi_stuck', stuck: { at: 1 } } }
  assert.deepEqual(carLampState(stuck, 1), { head: 0.5, brake: 1, hazard: 1 })
  assert.deepEqual(carLampState(stuck, 1.4), { head: 0.5, brake: 1, hazard: 0 })
  moving.lifecycle = { kind: 'driven', thing: { alive: true } }
  assert.equal(pack(), 0, 'the street leaves the driven car to the player lamp controls')
  ok('night start, parked and driven cars, flash, brakes, charging and hazards during a fade')
}
