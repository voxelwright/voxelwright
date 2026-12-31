// Local fog arrival (#3053). Inspect what the real sky and cloud passes receive, without drawing.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Marcher } from '../page/march.ts'
import { setSkyWeather, skyFrame, type SkyInput } from '../page/sky-frame.ts'
import type { SkyLut } from '../page/sky-lut.ts'
import type { VolumetricClouds } from '../page/volumetric-clouds.ts'
import { skies } from '../page/weather.ts'

const origin = 516_000
const frame = skyFrame({ rawSun: [-0.75425, 0.63442, -0.16918], low: 0 })
const encoder = {} as GPUCommandEncoder
function sample(fog: number, front = 1e9, marine = 0, cloud = 0, rain = 0, eye = origin) {
  const march = { fog, front, cloud, rain, air: { clouds: 1, haze: 1 } }
  const input: SkyInput = {
    v: { eye: [eye, 500, 0], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.55 },
    aspect: 16 / 9, size: [1920, 1080], at: { x: eye / 10, z: 0 }, camAltKm: 0.05, seconds: 0,
    fogLvl: 0, fogSky: 0, overcast: 0, dayFade: 1, goldenHaze: 0, bayDawn: false,
  }
  setSkyWeather(input, march, marine)
  assert.equal(march.fog, fog, 'the volume still has its full weather strength')
  let haze = NaN, clouds: number[] = []
  const lut = { update(_, p) { haze = p!.haze! } } as SkyLut
  const pass = { update(_, p) {
    clouds = [p.coverage!, p.cloudType!, p.detailErosion!, p.densityScale! / 10, ...p.ambientSky!, ...p.ambientGround!, p.strength!, p.silverLiningG!]
    return {} as GPUTextureView
  } } as VolumetricClouds
  const { exposure, aerialStrength } = frame.sky(encoder, lut, march, input)
  frame.clouds(encoder, pass, march, input, false)
  assert.ok(Number.isFinite(haze) && clouds.length > 0)
  return { clouds, haze, exposure, aerialStrength, overcast: input.overcast }
}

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
  for (const rain of [0, 1]) {
    const march = { rain, cloud: 1, fog: 0, front: 1e9 } as Marcher
    const sky = skies(march, () => null, () => {}, () => origin)
    let before = sample(0, 1e9, 0, 1, rain)
    sky.set('fog')
    for (let i = 0; i < 720; i++) {
      sky.step(1 / 60)
      const now = sample(march.fog, march.front, 0, march.cloud, march.rain)
      assert.ok(gap(before.clouds, now.clouds) < 0.03, `rain ${rain}, frame ${i}`)
      before = now
    }
    assert.deepEqual(before, sample(1))
  }
})
