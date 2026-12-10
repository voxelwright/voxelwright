// Env-probe rolling schedule and tiered cubemap sizing (#584): driving never forces a 6-face warmup,
// rolling faces wrap modulo 6, cuts and sun/weather changes still warm all 6, and 64/128/256 size right.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  createEnvProbePlanState,
  ENV_PROBE_FACES,
  ENV_PROBE_MIPS,
  ENV_PROBE_MOVE_THRESHOLD,
  ENV_PROBE_SIZE,
  ENV_PROBE_VRAM_BYTES,
  envProbeBytesForSize,
  envProbeMipsForSize,
  envProbeSizeForTier,
  planEnvProbe,
} from '../page/env-probe.ts'

const input = (over = {}) => ({
  worldPos: [0, 0, 0],
  anchor: [0, 0, 0],
  fineScale: 1,
  cameraCut: false,
  sunDir: [0.3, 0.8, 0.2],
  day: 1,
  fog: 0,
  rain: 0,
  cloud: 0.2,
  ...over,
})

for (const fpf of [1, 2]) {
  test(`driving 50 m over 20 frames never warms (facesPerFrame=${fpf})`, () => {
    const st = createEnvProbePlanState()
    const first = planEnvProbe(st, input(), fpf)
    assert.equal(first.isWarmup, true)
    assert.equal(first.faceCount, 6)
    // 50 m = 500 fine cells; 25 cells (2.5 m) a frame, well past the old 30-cell move threshold over a few frames.
    const step = 500 / 20
    assert.ok(step * 2 > ENV_PROBE_MOVE_THRESHOLD)
    for (let f = 1; f <= 20; f++) {
      const x = f * step
      const p = planEnvProbe(st, input({ worldPos: [x, 12, 0.5 * x] }), fpf)
      assert.equal(p.isWarmup, false, `frame ${f} warmed`)
      assert.equal(p.faceCount, fpf, `frame ${f} traced ${p.faceCount} faces`)
      assert.notEqual(p.faceCount, 6)
      // The origin follows the probe every frame.
      assert.deepEqual(p.originAnchorRel, [x, 12, 0.5 * x])
    }
    assert.equal(st.warmups, 1)
  })
}

test('rolling faces wrap modulo 6 (1 and 2 faces a frame)', () => {
  const one = createEnvProbePlanState()
  planEnvProbe(one, input(), 1)
  const starts1 = Array.from({ length: 8 }, () => planEnvProbe(one, input(), 1).faceStart)
  assert.deepEqual(starts1, [0, 1, 2, 3, 4, 5, 0, 1])

  const two = createEnvProbePlanState()
  planEnvProbe(two, input(), 2)
  const starts2 = Array.from({ length: 4 }, () => planEnvProbe(two, input(), 2).faceStart)
  assert.deepEqual(starts2, [0, 2, 4, 0])

  // A 2-face slice starting at face 5 covers faces 5 and 0, then continues at 1.
  const odd = createEnvProbePlanState()
  planEnvProbe(odd, input(), 1)
  for (let i = 0; i < 5; i++) planEnvProbe(odd, input(), 1)
  assert.equal(odd.nextFace, 5)
  const wrap = planEnvProbe(odd, input(), 2)
  assert.deepEqual([wrap.faceStart, wrap.faceCount], [5, 2])
  const faces = Array.from({ length: wrap.faceCount }, (_, z) => (wrap.faceStart + z) % ENV_PROBE_FACES)
  assert.deepEqual(faces, [5, 0])
  assert.equal(odd.nextFace, 1)
})

test('facesPerFrame clamps to 1..6', () => {
  for (const [ask, want] of [[0, 1], [-3, 1], [NaN, 1], [2.7, 2], [9, 6]]) {
    const st = createEnvProbePlanState()
    planEnvProbe(st, input(), ask)
    assert.equal(planEnvProbe(st, input(), ask).faceCount, want, `ask ${ask}`)
  }
})

test('camera cuts and sun/weather changes still warm all 6 faces', () => {
  const st = createEnvProbePlanState()
  planEnvProbe(st, input(), 2)
  planEnvProbe(st, input(), 2)
  const cut = planEnvProbe(st, input({ cameraCut: true }), 2)
  assert.deepEqual([cut.isWarmup, cut.faceStart, cut.faceCount], [true, 0, 6])
  assert.equal(planEnvProbe(st, input(), 2).isWarmup, false)
  for (const change of [{ sunDir: [0.3, 0.6, 0.5] }, { day: 0.5 }, { fog: 0.4 }, { rain: 0.5 }, { cloud: 0.9 }]) {
    const s = createEnvProbePlanState()
    planEnvProbe(s, input(), 1)
    planEnvProbe(s, input(), 1)
    const p = planEnvProbe(s, input(change), 1)
    assert.deepEqual([p.isWarmup, p.faceCount], [true, 6], JSON.stringify(change))
  }
})

test('tiered sizes, mips and VRAM bytes', () => {
  assert.equal(envProbeSizeForTier('phone'), 64)
  assert.equal(envProbeSizeForTier('tablet'), 128)
  assert.equal(envProbeSizeForTier('xr'), 128)
  assert.equal(envProbeSizeForTier('desktop'), 256)
  assert.equal(envProbeSizeForTier('ultra'), 256)
  assert.equal(envProbeMipsForSize(64), 5)
  assert.equal(envProbeMipsForSize(128), 6)
  assert.equal(envProbeMipsForSize(256), 7)
  // Legacy exports are unchanged (scratch texture removed in #1182: 1 compute pass, 0 copies).
  assert.equal(ENV_PROBE_SIZE, 64)
  assert.equal(ENV_PROBE_MIPS, 5)
  assert.equal(ENV_PROBE_VRAM_BYTES, 261888)
  // rgba16float (8 B/texel) x 6 faces, mip chain down to 4 px, zero scratch texture.
  const chain = (s, n) => { let t = 0; for (let i = 0; i < n; i++, s >>= 1) t += s * s * 6 * 8; return t }
  assert.equal(envProbeBytesForSize(64), 261888)
  assert.equal(envProbeBytesForSize(64), chain(64, 5))
  assert.equal(envProbeBytesForSize(128), chain(128, 6))
  assert.equal(envProbeBytesForSize(256), chain(256, 7))
  assert.equal(envProbeBytesForSize(256), 4194048)
})
