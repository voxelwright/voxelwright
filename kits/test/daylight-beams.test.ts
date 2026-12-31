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

const { createLocalLights } = await import('../../engine/page/lights.ts')
const { lampsLit } = await import('../../engine/page/march/globals.ts')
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
/** The skies, each as `lampsLit` gives it: day, rain, fog, cloud. */
const FOG = lampsLit(1, 0, 1, 0), RAIN = lampsLit(1, 1, 0, 1), DUSK = lampsLit(0.55, 0, 0, 0), NIGHT = lampsLit(0, 0, 0, 0)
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
const street = (metres: readonly number[], dark: number, o: { roofed?: number; flash?: boolean; lampAt?: unknown } = {}) => {
  const vehicles = new VehicleTable(), hooks = { isEnabled: () => true, getSimTime: () => 0 } as any
  const options = { shocks: [], lights: () => dark, huskStreet: () => undefined } as any
  const models = createModelsRender(options, vehicles, {} as any, hooks)
  const system = createTrafficSystem(options, { drivingSign: 1 } as any, vehicles, { huskStreet: () => undefined } as any, models, hooks)
  for (const [i, m] of metres.entries()) {
    system.traffic.push({
      id: i, kind: 'traffic', lifecycle: { kind: 'driving' }, v: 45, beamFlash: o.flash ? 9 : undefined,
      model: { id: 'car', kind: 'car', front: 0, long: 44, wide: 18, size: [44, 15, 18] },
      x: i % 2 ? 6 : -6, y: 0, z: BACK[2] - 10 * m - 22, pitch: 0, heading: Math.PI / 2,
    } as any)
  }
  lights.beginFrame(view, 0, 0, 0, 'high', dark, 0, o.roofed)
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
const one = (player: boolean, dark: number, mask?: readonly [number, number, number, number], lampAt: any = null, brake = 0) => {
  lights.beginFrame(view, 0, 0, 0, 'high', dark, 0)
  lights.addVehicle(0, 0, -60, 0, 0, 1, 1, 0, 0, 0, 1, 0, 22, 9, 15, 1, brake, 0, 0, 0, player, mask, lampAt)
  lights.finishFrame()
  return packed()
}
const clusterHas = (words: number[], red: number, half: number) => words.some((v) => Math.abs(v - red * half * half) < 1e-3 * red * half * half)

test('in daylight fog one near pair, and several together, put less light on a jacket than the day does', () => {
  assert.equal(FOG, 0.45)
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
  for (const dark of [FOG, 0.55, NIGHT]) {
    const { uniform, clustered } = street([9], dark), red = beams(uniform)[0].red
    assert.ok(clusterHas(clustered, red, 82), `dark ${dark}: a clustered beam of ${red.toFixed(3)}`)
  }
})

test('night, dusk, a downpour and a roof keep the whole beam', () => {
  for (const [what, dark, roofed] of [['night', NIGHT, 0], ['dusk', DUSK, 0], ['a downpour by day', RAIN, 0], ['a tunnel in daylight fog', FOG, 1]] as const) {
    for (const b of beams(street([4.3, 9], dark, { roofed }).uniform)) assert.ok(near(b.red, FULL), `${what}: ${b.red}`)
  }
})

test('the beam returns smoothly as the sky darkens, never falling', () => {
  let was = 0
  for (let i = 0; i <= 100; i++) {
    const dark = 0.21 + 0.79 * i / 100, red = beams(street([9], dark).uniform)[0].red / FULL
    assert.ok(red >= was - 1e-6 && (i === 0 || red - was < 0.05), `dark ${dark.toFixed(3)}: ${was.toFixed(3)} to ${red.toFixed(3)}`)
    was = red
  }
  assert.ok(near(was, 1))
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
    assert.ok(near(fog[0], full * 0.05), `${what}: ${fog[0]} in daylight fog`)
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
  lights.beginFrame(view, 0, 0, 0, 'high', FOG, 0)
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
