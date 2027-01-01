// #3120: the automatic lamps of street cars washed out jackets, hands and plates in daylight fog. This drives the real
// street into the real light packer and reads the words both backends upload: the uniform grid's, and the clustered list
// that the march and ReSTIR share. No GPU.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import test from 'node:test'

const bits = new Proxy({}, { get: (_, k) => (typeof k === 'string' ? 1 << (k.length % 16) : undefined) })
for (const name of ['GPUBufferUsage', 'GPUTextureUsage', 'GPUShaderStage', 'GPUMapMode', 'GPUColorWrite']) Reflect.set(globalThis, name, bits)

const uploads = new Map<string, Float32Array>()
/** A device on which anything can be made, keeping the last write to each buffer by its label. */
const stub = (label: string): any => new Proxy(function () {}, {
  get(_, k) {
    if (k === 'then') return undefined
    if (k === Symbol.toPrimitive) return () => 0
    if (k === 'label') return label
    if (k === 'writeBuffer') {
      return (buffer: { label: string }, _offset: number, data: ArrayBuffer | ArrayBufferView, from = 0, size?: number) => {
        const view = ArrayBuffer.isView(data), unit = view ? (data as Float32Array).BYTES_PER_ELEMENT : 1
        const all = view ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : data
        uploads.set(buffer.label, new Float32Array(all.slice(from * unit, size === undefined ? undefined : (from + size) * unit) as ArrayBuffer))
      }
    }
    if (k === 'createBuffer' || k === 'createTexture') return (d: { label?: string }) => stub(d?.label ?? String(k))
    if (k === 'createComputePipelineAsync' || k === 'createRenderPipelineAsync') return async () => stub('pipeline')
    if (k === 'limits') return new Proxy({}, { get: () => 1 << 28 })
    if (k === 'features') return { has: () => false }
    if (k === 'getCompilationInfo') return async () => ({ messages: [] })
    return stub(`${label}.${String(k)}`)
  },
  apply: () => stub(`${label}()`),
})

const { beamUnderSky, createLocalLights } = await import('../../engine/page/lights.ts')
const { FULL_LIGHT_BUDGET, lightBudgetFor, setLightBudget } = await import('../../engine/page/light-budget.ts')
const { dullness, lampsLit, skyLight } = await import('../../engine/page/march/globals.ts')
const { sunOf } = await import('../../engine/page/main/atmosphere.ts')
const { createModelsRender } = await import('../open-world/street/models-render.ts')
const { createTrafficSystem } = await import('../open-world/street/traffic-system.ts')
const { VehicleTable } = await import('../open-world/street/vehicles.ts')

const device = stub('device'), encoder = device.createCommandEncoder()
const lights = createLocalLights(device)
await lights.initClustered()

// The eye looks up the street from behind the subject, as the settled camera does. The cars come from behind the eye.
const view = { eye: [0, 20, 0], forward: [0, 0, 1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.577 } as any
/** A jacket's back 4.5 m past the eye, world cells. */
const BACK = [0, 13, 45] as const
/** What a frame is given of a sky: when lamps come on, and how bright it is. */
interface Sky { dark: number; sky: number }
const under = (day: number, rain: number, fog: number, cloud: number): Sky => ({
  dark: lampsLit(day, rain, fog, cloud), sky: skyLight(day, dullness({ rain, cloud, lightFog: fog } as any)),
})
const FOG = under(1, 0, 1, 0), DUSK = under(0.55, 0, 0, 0), NIGHT = under(0, 0, 0, 0)
const FULL = 8.4 * 0.76

interface Lamp { at: number[]; dir: number[]; red: number; rgb: number[]; range2: number; half2: number; outer: number; slope: number; focus: number }
const HEAD = 1 / 380 ** 2, near = (a: number, b: number) => Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(b))
/** The uniform grid's records: 8 header words, 128 of masks, 16 a light. */
const packed = (): Lamp[] => {
  if (!lights.count) return []
  const f = uploads.get('local lights')!
  return Array.from({ length: lights.count }, (_, i) => {
    const p = f.subarray(136 + 16 * i, 152 + 16 * i)
    return { at: [...p.subarray(0, 3)], range2: p[3], dir: [...p.subarray(4, 7)], outer: p[7], red: p[8], rgb: [...p.subarray(8, 11)], slope: p[11], half2: p[12], focus: p[13] }
  })
}
const beams = (all: Lamp[]) => all.filter((l) => near(l.range2 / HEAD, 1) && l.focus === 1)
/** The red the beams put on `BACK`, by the shader's falloff and cone (lights.ts `evalLocalLights`), before the surface. */
const landed = (all: Lamp[]) => beams(all).reduce((sum, l) => {
  const e = BACK.map((v, k) => v - l.at[k]), d2 = e.reduce((s, v) => s + v * v, 0), n = d2 * l.range2
  const cos = e.reduce((s, v, k) => s + v * l.dir[k], 0) / Math.sqrt(d2)
  if (n >= 1 || cos <= l.outer) return sum
  const u = Math.min(1, (cos - l.outer) * l.slope), cone = u * u * (3 - 2 * u)
  return sum + l.red * (cone + (cone * (0.38 + 0.62 * cone * cone) - cone) * l.focus) * (1 - n * n) ** 2 / (1 + d2 * l.half2)
}, 0)

/** One frame of a street with cars `metres` behind the back, all facing it. */
const street = (metres: readonly number[], { dark, sky }: Sky, o: { roofed?: number; flash?: boolean; quality?: 'low' | 'medium' | 'high'; road?: object; s?: number } = {}) => {
  const vehicles = new VehicleTable(), hooks = { isEnabled: () => true, getSimTime: () => 0 } as any
  const options = { shocks: [], lights: () => dark, huskStreet: () => undefined } as any
  const models = createModelsRender(options, vehicles, {} as any, hooks)
  const system = createTrafficSystem(options, { drivingSign: 1 } as any, vehicles, { huskStreet: () => undefined } as any, models, hooks)
  for (const [i, m] of metres.entries()) {
    system.traffic.push({
      id: i, kind: 'traffic', lifecycle: { kind: 'driving' }, v: 45, beamFlash: o.flash ? 9 : undefined,
      model: { id: 'car', kind: 'car', front: 0, long: 44, wide: 18, size: [44, 15, 18] },
      road: o.road, s: o.s, x: i % 2 ? 6 : -6, y: 0, z: BACK[2] - 10 * m - 22, pitch: 0, heading: Math.PI / 2,
    } as any)
  }
  lights.beginFrame(view, 0, 0, 0, o.quality ?? 'high', dark, 0, o.roofed, sky)
  system.lights(lights)
  lights.finishFrame()
  const uniform = packed()
  lights.dispatchCluster(encoder, view, 1.7)
  const staged = uploads.get('lights-cluster-lights')!, clustered: number[] = []
  // A clustered record holds its colour times the square of its half distance (82 cells for a low beam, 115 for a high one).
  for (let i = 0; i < lights.clusterCount; i++) clustered.push(...staged.subarray(16 * i, 16 * i + 16))
  return { uniform, clustered, head: models.carLampState(system.traffic[0], 0).head }
}
const tails = (all: Lamp[]) => all.filter((l) => l.focus !== 1)
const headReds = (all: Lamp[]) => all.filter((l) => l.focus === 1).map((l) => l.red)
/** One car on its own, lamps on, with a damage `mask` and its model's marked lamps. */
const one = (player: boolean, { dark, sky }: Sky, mask?: readonly [number, number, number, number], lampAt: any = null, brake = 0) => {
  lights.beginFrame(view, 0, 0, 0, 'high', dark, 0, 0, sky)
  lights.addVehicle(0, 0, -60, 0, 0, 1, 1, 0, 0, 0, 1, 0, 22, 9, 15, 1, brake, 0, 0, 0, player, mask, lampAt)
  lights.finishFrame()
  return packed()
}
const clusterHas = (words: number[], red: number, half: number) => words.some((v) => Math.abs(v - red * half * half) < 1e-3 * red * half * half)

test('in daylight fog one near pair, and several together, put less light on a jacket than the day does', () => {
  assert.equal(FOG.dark, 0.45)
  for (const [what, metres, before] of [['one pair at 4.3 m', [4.3], 5], ['one pair at 9 m', [9], 2], ['a queue of four pairs', [4.3, 17, 17.5, 25], 12]] as const) {
    const night = landed(street(metres, NIGHT).uniform), fog = street(metres, FOG)
    assert.equal(beams(fog.uniform).length, 2 * metres.length, `${what}: both lamps of every car are packed`)
    assert.ok(night > before, `${what}: ${night.toFixed(2)} of red by night, so the pose is the bad one`)
    // Daylight is about 1 on the same scale (march/globals.ts `colours`: 0.8 of sun and 0.3 of sky at 15:00 in fog).
    assert.ok(landed(fog.uniform) < 1, `${what}: ${landed(fog.uniform).toFixed(2)} of red in daylight fog`)
    assert.ok(landed(fog.uniform) > 0, `${what}: some of it still lands`)
    assert.equal(fog.head, 1, `${what}: the lens stays fully lit`)
  }
})

test('the clustered list, which the march and ReSTIR read, takes the same beam as the uniform grid', () => {
  for (const sky of [FOG, under(0.75, 0, 1, 0), NIGHT]) {
    const { uniform, clustered } = street([9], sky), red = beams(uniform)[0].red
    assert.ok(clusterHas(clustered, red, 82), `sky ${sky.sky.toFixed(2)}: a clustered beam of ${red.toFixed(3)}`)
  }
})

/** The share of its night beam that a car 9 m behind the jacket throws. */
const share = (sky: Sky, o: Parameters<typeof street>[2] = {}) => beams(street([9], sky, o).uniform)[0].red / FULL

test('a darker sky never leaves a weaker beam: fog, rain, cloud, night', () => {
  // What is left of the sun's light in each (march/globals.ts `colours`), so what the beam has to compete with.
  const noon = [['fog 1', FOG, 0.84], ['rain 0.5', under(1, 0.5, 0, 0), 0.6], ['rain 0.7', under(1, 0.7, 0, 0), 0.44], ['rain 1', under(1, 1, 0, 0), 0.2], ['cloud 1', under(1, 0, 0, 1), 0.2]] as const
  let was = 0.05
  for (const [what, sky, sun] of noon) {
    const now = share(sky)
    assert.ok(now >= was - 1e-6, `${what}: ${now.toFixed(3)} after ${was.toFixed(3)}`)
    assert.ok(near(now, 1 / (1 + 19 * sun)), `${what}: ${now.toFixed(3)} with ${sun} of the sun left`)
    was = now
  }
  // Above this the saved street views lose the jacket's stripe: its red less blue falls under 80.
  assert.ok(share(FOG) < 0.065 && was < 0.22, `${share(FOG).toFixed(3)} in fog, ${was.toFixed(3)} under cloud`)
  for (const sky of [DUSK, NIGHT, under(0, 1, 1, 1)]) assert.ok(near(share(sky), 1), 'the whole beam from dusk to dawn')
})

test('the game hands each frame\'s sky to the lights', () => {
  const code = readFileSync(new URL('../../games/voxels-world/places/sf/main/local-lights.ts', import.meta.url), 'utf8')
  assert.match(code, /localLights\.beginFrame\([^)]*march\.roofed, march\.skyLight\)/)
  const march = readFileSync(new URL('../../engine/page/march.ts', import.meta.url), 'utf8')
  assert.match(march, /get skyLight\(\) \{ return skyLight\(st\.day, dullness\(st\)\) \}/)
})

test('through dusk and dawn the beam comes and goes without a step', () => {
  for (const [what, rain, fog, cloud] of [['fog', 0, 1, 0], ['rain', 0.7, 0, 0], ['cloud', 0, 0, 1]] as const) {
    for (const [from, to] of [[17.5, 18.6], [6.6, 5.4]]) {
      let was = share(under(sunOf(from).day, rain, fog, cloud))
      assert.ok(was < 0.22, `${what} at ${from}: ${was.toFixed(3)} by day`)
      // Four seconds of the sky's own clock a step.
      const steps = Math.round(Math.abs(to - from) * 900)
      for (let i = 1; i <= steps; i++) {
        const hour = from + (to - from) * i / steps, now = share(under(sunOf(hour).day, rain, fog, cloud))
        assert.ok(now >= was - 1e-6 && now - was < 0.03, `${what} at ${hour.toFixed(3)}: ${was.toFixed(3)} to ${now.toFixed(3)}`)
        was = now
      }
      assert.ok(near(was, 1), `${what} at ${to}: ${was}`)
    }
  }
})

test('one light between the lamps gives way too: Low, Medium, and High beyond 24 m', () => {
  for (const [what, metres, quality] of [['Low', 9, 'low'], ['Medium', 9, 'medium'], ['High at 30 m', 30, 'high']] as const) {
    const night = beams(street([metres], NIGHT, { quality }).uniform), fog = beams(street([metres], FOG, { quality }).uniform)
    assert.equal(night.length, 1, `${what}: one light for the pair`)
    assert.ok(near(night[0].red, 8.4), `${what}: ${night[0].red} by night`)
    assert.ok(near(fog[0].red, 8.4 * beamUnderSky(FOG.sky)), `${what}: ${fog[0].red} in daylight fog`)
  }
})

test('the roof that counts is the car\'s, not the viewer\'s', () => {
  const bore = { excavatedTunnel: true, tunnel: true, len: 5857 }, open = share(FOG)
  assert.ok(near(share(FOG, { road: bore, s: 2900, roofed: 0 }), 1), 'a car in the bore, the viewer in the open')
  assert.ok(near(share(FOG, { road: { len: 5857 }, s: 2900, roofed: 1 }), open), 'a car in the street, the viewer in a room')
  // A closed tunnel's road, or a bridge's, has no bore over it.
  assert.ok(near(share(FOG, { road: { tunnel: true, bridge: true, layer: -1, len: 5857 }, s: 2900 }), open))
  for (const end of [(d: number) => d, (d: number) => bore.len - d]) {
    let was = share(FOG, { road: bore, s: end(0) })
    assert.ok(near(was, open), 'the open sky\'s share at the mouth')
    // Half a metre a step, a frame at 100 km/h.
    for (let d = 5; d <= 200; d += 5) {
      const now = share(FOG, { road: bore, s: end(d) })
      assert.ok(now >= was - 1e-6 && now - was < 0.07, `${d / 10} m in: ${was.toFixed(3)} to ${now.toFixed(3)}`)
      was = now
    }
    assert.ok(near(was, 1), 'all of it 20 m in')
  }
})

/** Clustered records of a low beam, known by its warm white. */
const clusteredBeams = (words: number[]) => {
  let n = 0
  for (let i = 0; i < words.length; i += 16) {
    const w = words.slice(i, i + 16)
    if (w.some((v, k) => v > 1 && Math.abs(w[k + 1] / v - 0.93) < 1e-3 && Math.abs(w[k + 2] / v - 0.82) < 1e-3)) n++
  }
  return n
}

test('a washed-out beam takes no slot from a brake light: one light a pair, twin lamps, and the clustered list on a lean budget', () => {
  // More braking cars than there are lights for. High's are all within 24 m, where each lamp has its own light.
  const kept = (sky: Sky, quality: 'low' | 'high') => {
    const twin = quality === 'high'
    lights.beginFrame(view, 0, 0, 0, quality, sky.dark, 0, 0, sky.sky)
    for (let i = 0; i < (twin ? 30 : 12); i++) lights.addVehicle(i % 2 ? 40 : -40, 0, 70 + i * (twin ? 5 : 20), 0, 0, 1, 1, 0, 0, 0, 1, 0, 22, 9, 15, 1, 1, 0, 0, 0, false)
    lights.finishFrame()
    const all = packed()
    lights.dispatchCluster(encoder, view, 1.7)
    const staged = [...uploads.get('lights-cluster-lights')!.subarray(0, 16 * lights.clusterCount)], beamed = clusteredBeams(staged)
    return { heads: beams(all).length, tails: tails(all).length, clusteredHeads: beamed, clusteredTails: lights.clusterCount - beamed }
  }
  setLightBudget(lightBudgetFor({ restirOff: false, giOff: false, giFarLean: false, lightsBudget: true } as any))
  try {
    for (const quality of ['low', 'high'] as const) {
      const night = kept(NIGHT, quality), fog = kept(FOG, quality), both = `${quality}: ${JSON.stringify({ night, fog })}`
      assert.ok(night.heads > 0 && night.tails > 0, both)
      assert.ok(fog.tails > night.tails && fog.heads < night.heads, both)
      if (quality === 'high') assert.ok(night.clusteredHeads > 0 && fog.clusteredTails > night.clusteredTails && fog.clusteredHeads < night.clusteredHeads, both)
    }
  } finally { setLightBudget(FULL_LIGHT_BUDGET) }
})

test('a street car with a broken or lone lamp gives way like the rest, and keeps its pattern', () => {
  // [mask, marked lamps, full strength]: one lamp out leaves the other at its pair share, a lone marked lamp is a whole beam.
  const cases = [
    ['left lamp out', [0, 1, 1, 1], null, FULL], ['right lamp out', [1, 0, 1, 1], null, FULL],
    ['one marked lamp', undefined, { head: [null, [20, 6, 0]], tail: null }, 8.4],
  ] as const
  for (const [what, mask, lampAt, full] of cases) {
    const night = headReds(one(false, NIGHT, mask, lampAt)), fog = headReds(one(false, FOG, mask, lampAt))
    assert.equal(night.length, 1, `${what}: one side stays dark by night`)
    assert.ok(near(night[0], full), `${what}: ${night[0]} by night`)
    assert.equal(fog.length, 1, `${what}: and by day`)
    assert.ok(near(fog[0], full * beamUnderSky(FOG.sky)), `${what}: ${fog[0]} in daylight fog`)
    // The player's own damaged car is not touched.
    assert.ok(near(headReds(one(true, FOG, mask, lampAt))[0], full), `${what}: the player's`)
  }
})

// A car that is bumped or woken leaves the street's list for living/frame.ts, which emits every living car as the player's.
// Its lamps are off from then on, so it throws no beam to dim. This holds that: were such a car ever lit, it would throw a
// full beam in daylight fog and has to take the daylight share first.
test('a woken street car that nobody drives throws no beam, and the ridden car throws its whole one', async () => {
  const { createLivingFrame } = await import('../vehicles/living/frame.ts')
  const car = (id: number, x: number) => ({ id, x, alive: true, size: [44, 15, 18], motor: { front: 0 } })
  const ridden = car(1, 0), woken = car(2, 40)
  const living = createLivingFrame({
    riding: ridden, things: [ridden, woken], lampState: [0, 0, 1, 1], lampClock: 0, telemetryNow: null, looks: new Map(), dents: new Map(), dentId: () => '',
    // As `follow`, skin.ts and leaving a car set them: no head, brake or reverse.
    o: { piece: (id: number) => ({ lamps: id === 2 ? [0, 0, 0, 1] : [0, 0, 1, 1] }) },
    where: (c: { x: number }) => ({ at: [c.x, 7, 60], rot: [0, 0, 0, 1] }), placeOf: (c: { x: number }) => [c.x, 0, 60], computeLampMask: () => undefined,
  } as any)
  lights.beginFrame(view, 0, 0, 0, 'high', FOG.dark, 0, 0, FOG.sky)
  living.lights(lights)
  lights.finishFrame()
  const reds = headReds(packed())
  assert.equal(reds.length, 2, 'only the ridden car')
  for (const red of reds) assert.ok(near(red, FULL), `ridden ${red}`)

  // What keeps a woken car dark: the only lamps ever set on a living car are the ridden one's, and off.
  const dir = new URL('../vehicles/living/', import.meta.url)
  const code = readdirSync(dir).filter((f) => f.endsWith('.ts')).map((f) => readFileSync(new URL(f, dir), 'utf8')).join('\n')
  const literals = [...code.matchAll(/\.lamps = \[([^\]]*)\]/g)].map((m) => m[1])
  assert.ok(literals.length >= 4 && literals.every((l) => l.startsWith('0, 0, 0,')), `lamps written: ${literals.join(' | ')}`)
  assert.deepEqual([...code.matchAll(/(?<!\w)setLamps\((?!thing: )(.*)\)$/gm)].map((m) => m[1]), [
    "was, (was.controls ?? 'drive') === 'drive' ? [0, 0, 0, was.motor.front + 1] : undefined", 'ls.riding, ls.lampState',
  ])
})

test('a flash and the player throw what they did, and tail lamps are untouched', () => {
  // A high beam is brighter and reaches 540 cells: 8.4 + 0.8 * 4.2, by the pair's share.
  const flash = street([9], FOG, { flash: true }).uniform.filter((l) => l.focus === 1)
  assert.equal(flash.length, 2)
  for (const l of flash) assert.ok(near(l.red, (8.4 + 0.8 * 4.2) * 0.76), `flash ${l.red}`)
  for (const red of headReds(one(true, FOG))) assert.ok(near(red, FULL), `player ${red}`)
  // The same car as the player's and as the street's: only the head beams differ.
  assert.deepEqual(tails(one(false, FOG, undefined, null, 1)).map((l) => l.rgb), tails(one(true, FOG, undefined, null, 1)).map((l) => l.rgb))
  assert.ok(tails(one(false, FOG, undefined, null, 1)).length >= 2)
})
