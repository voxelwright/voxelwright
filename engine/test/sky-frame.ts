// Local fog arrival (#3053). Inspect what the real sky and cloud passes receive, without drawing.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { GLOBALS_BYTES, GLOBALS_LIGHT_SUN_F32, WHOLE_MOON } from '../page/march/config.ts'
import { colours, lampsLit, lightsNow, updateFogLight } from '../page/march/globals.ts'
import { MarchState } from '../page/march/state.ts'
import type { Marcher } from '../page/march.ts'
import { setSkyWeather, skyFrame, type SkyInput } from '../page/sky-frame.ts'
import type { SkyLut } from '../page/sky-lut.ts'
import type { VolumetricClouds } from '../page/volumetric-clouds.ts'
import { skies } from '../page/weather.ts'

const origin = 516_000
const frameSun = [-0.75425, 0.63442, -0.16918] as const
const frame = skyFrame({ rawSun: frameSun, low: 0 })
const encoder = {} as GPUCommandEncoder
function sample(fog: number, front = 1e9, marine = 0, cloud = 0, rain = 0, eye = origin, sky = frame) {
  const march = { fog, front, cloud, rain, air: { clouds: 1, haze: 1 } }
  const input: SkyInput = {
    v: { eye: [eye, 500, 0], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.55 },
    aspect: 16 / 9, size: [1920, 1080], at: { x: eye / 10, z: 0 }, camAltKm: 0.05, seconds: 0,
    fogLvl: 0, fogSky: 0, overcast: 0, dayFade: 1, goldenHaze: 0, bayDawn: false,
  }
  setSkyWeather(input, march, marine)
  assert.equal(march.fog, fog, 'the volume still has its full weather strength')
  let haze = NaN, clouds: number[] = [], sun: number[] = []
  const lut = { update(_, p) { haze = p!.haze! } } as SkyLut
  const pass = { update(_, p) {
    clouds = [p.coverage!, p.cloudType!, p.detailErosion!, p.densityScale! / 10, ...p.ambientSky!, ...p.ambientGround!, p.strength!, p.silverLiningG!]
    sun = [...p.sunColor!]
    return {} as GPUTextureView
  } } as VolumetricClouds
  const { exposure, aerialStrength } = sky.sky(encoder, lut, march, input)
  sky.clouds(encoder, pass, march, input, false)
  assert.ok(Number.isFinite(haze) && clouds.length > 0)
  return { clouds, sun, haze, exposure, aerialStrength, fogLvl: input.fogLvl, overcast: input.overcast }
}

// Read the same sun and weather words as the shaders, and the lamp value the street reads before upload.
function lightState(day = 1, rain = 0, cloud = 0) {
  const st = Object.assign(new MarchState(), {
    f: new Float32Array(GLOBALS_BYTES / 4), world: { options: { surveyedWalls: true } },
    sunMaps: { s: frameSun }, moon: WHOLE_MOON, air: {}, day, rain, cloud, direct: 1, low: 0, roofed: 0, fog: 0, front: 1e9,
  })
  colours(st)
  return (fog: number, front: number, eye: number) => {
    st.fog = fog
    st.front = front
    updateFogLight(st, eye)
    const lamps = lightsNow(st)
    assert.equal(st.f[GLOBALS_LIGHT_SUN_F32 + 30], Math.fround(lamps))
    assert.deepEqual([st.fog, st.front], [fog, front])
    return [st.f[GLOBALS_LIGHT_SUN_F32], st.f[GLOBALS_LIGHT_SUN_F32 + 3], lamps]
  }
}

const noonLight = (local: number) => [Math.fround(0.92 * (1 - 0.16 * local)), Math.fround(1 - 0.12 * local), lampsLit(1, 0, local, 0)]
for (const hz of [30, 60, 120]) {
  test(`sun and lamps follow sky arrival and withdrawal at ${hz} Hz`, () => {
    const march = { rain: 0, cloud: 0, fog: 0, front: 1e9 } as Marcher
    const sky = skies(march, () => null, () => {}, () => origin)
    const read = lightState()
    sky.set('fog')
    for (let i = 0; i <= 18 * hz + 1; i++) {
      if (i === 12 * hz + 1) sky.set('clear')
      sky.step(1 / hz)
      const { fog, front } = march
      const local = sample(fog, front).fogLvl
      assert.deepEqual(read(fog, front, origin), noonLight(local), `frame ${i}, front ${(front - origin) / 10} m`)
    }
    assert.deepEqual([march.fog, march.front], [0, 1e9])
  })
  test(`a moving eye crosses a stationary bank in both directions at ${hz} Hz`, () => {
    const read = lightState()
    for (let i = 0; i <= 4 * hz; i++) {
      const eye = origin + 10_000 * (Math.abs(i / hz - 2) - 1)
      const local = sample(1, origin, 0, 0, 0, eye).fogLvl
      assert.deepEqual(read(1, origin, eye), noonLight(local), `frame ${i}`)
    }
  })
}
test('dry noon keeps the clear, crossing and settled lighting values', () => {
  const read = lightState()
  const clear = [Math.fround(0.92), 1, 0], settled = [Math.fround(0.7728), Math.fround(0.88), 0.45]
  for (const m of [-5983, -900]) assert.deepEqual(read(1, origin + m * 10, origin), clear)
  assert.deepEqual(read(1, origin, origin), [Math.fround(0.8464), Math.fround(0.94), 0])
  assert.deepEqual(read(0.8, origin, origin), noonLight(0.4))
  assert.deepEqual(read(1, origin + 9000, origin), settled)
  assert.deepEqual(read(1, 1e9, origin), settled)
  assert.equal(read(0.7, 1e9, origin)[2], 0)
})
test('rain, cloud, dusk and night keep their own lamp levels across the front', () => {
  for (const [day, rain, cloud] of [[1, 1, 0], [1, 0, 1], [0.75, 0, 0], [0, 0, 0]]) {
    const read = lightState(day, rain, cloud)
    const clear = read(0, 1e9, origin)
    for (const m of [-900, -450, 0, 450, 900]) {
      const local = sample(1, origin + m * 10).fogLvl
      const actual = read(1, origin + m * 10, origin)
      assert.equal(actual[2], lampsLit(day, rain, local, cloud))
      if (rain || cloud || m <= -900) assert.deepEqual(actual.slice(0, 2), clear.slice(0, 2))
    }
  }
})

const gap = (a: number[], b: number[]) => Math.max(...a.map((v, i) => Math.abs(v - b[i])))
test('a trace of fog cannot switch the clouds in one frame', () => {
  const step = gap(sample(0).clouds, sample(1e-6).clouds)
  assert.ok(step < 0.001, `cloud step ${step}`)
})
test('distant weather leaves the local sky, marine bank and rain alone', () => {
  for (const [marine, cloud, rain] of [[0, 0, 0], [0.78, 0, 0], [0, 1, 1], [0.25, 0.3, 0.2]]) {
    assert.deepEqual(sample(1, origin - 20_000, marine, cloud, rain), sample(0, 1e9, marine, cloud, rain))
  }
  const crossing = sample(1, origin)
  assert.ok(crossing.overcast > 0 && crossing.overcast < sample(1).overcast)
  assert.deepEqual(sample(1, origin - 30_000, 0, 0, 0, origin - 30_000), crossing)
  assert.deepEqual(sample(1, origin + 20_000), sample(1))
})
test('settled weather keeps its own cloud cover and shape', () => {
  for (const [actual, expected] of [
    [sample(0), [0.56, 0.78, 0.56]], [sample(1), [0.26, 0.35, 0.24]],
    [sample(0, 1e9, 0.78), [0.26, 0.35, 0.24]], [sample(0, 1e9, 0, 1), [0.9, 0.32, 0.24]],
    [sample(0, 1e9, 0, 1, 1), [0.94, 0.22, 0.20]],
  ] as const) assert.ok(gap([...expected], actual.clouds) < 1e-9)
})
// Reference inputs to the cloud pass on 6de0d4b4f, before local arrival changed. Keep these
// independent of setSkyWeather: comparing two fronts alone misses a change to both endpoints.
for (const [marine, coverage, density, ambient] of [
  [0.04, 0.6104, 0.9584, [0.30, 0.44, 0.68, 0.15, 0.17, 0.22]],
  [0.10, 0.626, 0.896, [0.36, 0.438, 0.554, 0.234, 0.265, 0.316]],
  [0.25, 0.4486875, 0.8505, [0.36875, 0.445875, 0.560125, 0.240125, 0.2715625, 0.323]],
  [0.78, 0.26, 0.87832, [0.3634, 0.44106, 0.55638, 0.23638, 0.26755, 0.31872]],
] as const) {
  for (const rain of [0, 0.8]) test(`marine fog ${marine} keeps its cloud inputs under rain ${rain}`, () => {
    const shape = rain ? [0.884, 0.22, 0.20, 0.864] : [coverage, 0.35, 0.24, density]
    const { clouds } = sample(0, 1e9, marine, 0, rain)
    assert.ok(gap([...shape, ...ambient], clouds) < 1e-9, `got ${clouds}`)
  })
}
test('marine ambient light changes only above the fog and overcast thresholds', () => {
  const ambient = (marine: number, cloud: number) => sample(0, 1e9, marine, cloud).clouds.slice(4, 10)
  assert.deepEqual(ambient(0.05, 0.1), [0.30, 0.44, 0.68, 0.15, 0.17, 0.22])
  assert.ok(gap(ambient(0.05, 0.2), [0.38, 0.456, 0.568, 0.248, 0.28, 0.332]) < 1e-9)
})
test('thin marine fog keeps the shape of light rain clouds', () => {
  const wet = sample(0, 1e9, 0.1, 0, 0.04)
  assert.ok(gap([0.6712, 0.22, 0.20, 0.896], wet.clouds) < 1e-9)
})
test('thin marine fog keeps golden-hour cloud shaping and sunlight', () => {
  const golden = skyFrame({ rawSun: [-0.98, 0.08, -0.18], low: 0.9 })
  const dry = sample(0, 1e9, 0.1, 0, 0, origin, golden)
  assert.ok(gap([0.626, 0.35, 0.312, 1.0272], dry.clouds) < 1e-9)
  assert.ok(gap([4.39721176, 3.47899424, 2.2370040672], dry.sun) < 1e-9)
})
test('a front over thin marine fog lowers coverage without switching cloud shape or light', () => {
  const march = { rain: 0, cloud: 0, fog: 0, front: 1e9 } as Marcher
  const sky = skies(march, () => null, () => {}, () => origin)
  sky.set('fog')
  let before = sample(0, 1e9, 0.1)
  for (let i = 1; i <= 720; i++) {
    sky.step(1 / 60)
    const now = sample(march.fog, march.front, 0.1)
    assert.ok(Math.abs(now.clouds[1] - 0.35) < 1e-9, `cloud type at frame ${i}`)
    assert.ok(now.clouds[0] <= before.clouds[0] + 1e-9, `coverage rose at frame ${i}`)
    assert.ok(gap(before.clouds, now.clouds) < 0.01, `clouds jumped at frame ${i}`)
    before = now
  }
  assert.deepEqual(before, sample(1))
})
for (const hz of [30, 60, 120]) {
  test(`cloud inputs stay continuous through a two-second ramp at ${hz} Hz`, () => {
    let before = sample(0).clouds
    for (let i = 1; i <= 2 * hz; i++) {
      const now = sample(i / (2 * hz)).clouds
      assert.ok(gap(before, now) < 1.8 / hz, `frame ${i}, step ${gap(before, now)}`)
      before = now
    }
  })
  test(`the approaching bank clears cloud cover without an overcast pulse at ${hz} Hz`, () => {
    const march = { rain: 0, cloud: 0, fog: 0, front: 1e9 } as Marcher
    const sky = skies(march, () => null, () => {}, () => origin)
    sky.set('fog')
    let before = sample(0)
    for (let i = 1; i <= 12 * hz; i++) {
      sky.step(1 / hz)
      const now = sample(march.fog, march.front)
      assert.ok(now.clouds[0] <= before.clouds[0] + 1e-9, `coverage rose at frame ${i}`)
      assert.ok(now.overcast >= before.overcast - 1e-9, `sky dimming reversed at frame ${i}`)
      assert.ok(gap(before.clouds, now.clouds) < 0.6 / hz, `clouds jumped at frame ${i}`)
      before = now
    }
    assert.deepEqual(before, sample(1))
  })
  test(`local front crosses the original neighbourhood gradually at ${hz} Hz`, () => {
    let eye = origin
    const march = { rain: 0, cloud: 0, fog: 0, front: 1e9 } as Marcher
    const sky = skies(march, () => null, () => {}, () => eye)
    sky.set('fog')
    assert.equal(march.front, origin - 60_000)
    eye += 30_000
    const metres = [-6000]
    for (let i = 1; i <= 12 * hz + 1; i++) {
      sky.step(1 / hz)
      metres.push((march.front - origin) / 10)
      if (i < 12 * hz) {
        assert.ok(metres[i] > metres[i - 1] && metres[i] < 6000 && sky.moving)
        if (i === 6 * hz) assert.ok(Math.abs(metres[i]) < 1e-6)
      }
    }
    assert.deepEqual([march.front, sky.moving], [1e9, false])
    const when = (m: number) => metres.findIndex(x => x >= m - 1e-6) / hz
    for (const sign of [-1, 1]) for (const [distance, duration] of [[150, 0.6], [600, 1.8]]) {
      const elapsed = Math.abs(when(sign * distance) - when(0))
      assert.ok(elapsed >= duration, `${sign * distance} m in ${elapsed} s`)
    }
  })
}
test('a partial lift and renewed fog use the same front without a jump in the sky', () => {
  const march = { rain: 0, cloud: 0, fog: 0, front: 1e9 } as Marcher
  const sky = skies(march, () => null, () => {}, () => origin)
  sky.set('fog')
  let before = sample(0)
  for (let i = 0; i < 720; i++) {
    if (i === 120) sky.set('clear')
    if (i === 360) sky.set('fog')
    const front = march.front
    sky.step(1 / 60)
    const now = sample(march.fog, march.front)
    assert.ok(march.front > front && gap(before.clouds, now.clouds) < 0.03, `frame ${i}`)
    if (i === 359) assert.ok(Math.abs(march.front - origin) < 1e-6 && march.fog > 0 && march.fog < 0.4)
    before = now
  }
  assert.deepEqual(before, sample(1))
})
test('clearing rain or overcast into fog keeps cloud inputs continuous', () => {
  for (const marine of [0, 0.04, 0.1, 0.25, 0.78]) for (const rain of [0, 1]) {
    const march = { rain, cloud: 1, fog: 0, front: 1e9 } as Marcher
    const sky = skies(march, () => null, () => {}, () => origin)
    let before = sample(0, 1e9, marine, 1, rain)
    sky.set('fog')
    for (let i = 0; i < 720; i++) {
      sky.step(1 / 60)
      const now = sample(march.fog, march.front, marine, march.cloud, march.rain)
      assert.ok(gap(before.clouds, now.clouds) < 0.03, `marine ${marine}, rain ${rain}, frame ${i}, step ${gap(before.clouds, now.clouds)}`)
      before = now
    }
    assert.deepEqual(before, sample(1))
  }
})
