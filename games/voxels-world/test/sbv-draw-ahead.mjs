// #2268 (slice 1): a big slab drawn by the Dynamic SBV renderer is posed only by the mover's answers, so every
// frame between two answers drew the same pose and a falling slab stepped. `drawAhead` now carries it on along the
// line of its last two answers, as `Piece` poses are. Pure node: the bridge with a stand-in renderer.
//
//   node games/voxels-world/test/sbv-draw-ahead.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DYNAMIC_SBV_DESC_WORDS, SBV_WORD_BODY_ID, SBV_WORD_FLAGS_LOD, SBV_WORD_POOL_ROOT, SBV_WORD_POS_X, SBV_WORD_POS_Y, SBV_WORD_QUAT_W } from '../../../engine/page/dynamic-sbv-desc.ts'
import { createPagedSbvBridge } from '../places/sf/main/physics-sbv-bridge.ts'

const ACTIVE = 1 << 4, SLEEPING = 1 << 9
const STEP = 1 / 60
const bodies = [{ id: 7, flags: ACTIVE }, { id: 9, flags: ACTIVE | SLEEPING }]

/** Descriptors for the bodies, both at height `y` metres: the first falls, the second lies. */
function answer(y) {
  const descs = new Uint32Array(bodies.length * DYNAMIC_SBV_DESC_WORDS)
  const f32 = new Float32Array(descs.buffer)
  const f64 = new Float64Array(bodies.length * 3)
  bodies.forEach((b, i) => {
    const o = i * DYNAMIC_SBV_DESC_WORDS
    descs[o + SBV_WORD_BODY_ID] = b.id
    descs[o + SBV_WORD_POOL_ROOT] = 64
    descs[o + SBV_WORD_FLAGS_LOD] = b.flags
    f32[o + SBV_WORD_QUAT_W] = 1
    const height = i === 0 ? y : 5
    f32[o + SBV_WORD_POS_X] = 100 + i; f32[o + SBV_WORD_POS_Y] = height
    f64[i * 3] = 100 + i; f64[i * 3 + 1] = height; f64[i * 3 + 2] = 3
  })
  return { sbvDescs: descs, sbvPosF64: f64, simDt: STEP, step: true }
}

function open() {
  let t = 1000
  const drawn = []
  const march = { dynamicSbv: { ready: true, count: 0, clear() {}, setRawDescriptors(words, count, options) {
    const f32 = new Float32Array(words.buffer, words.byteOffset, words.length)
    drawn.push(Array.from({ length: count }, (_, i) => ({ y: f32[i * DYNAMIC_SBV_DESC_WORDS + SBV_WORD_POS_Y], y64: options?.positionsF64?.[i * 3 + 1] })))
  } } }
  const bridge = createPagedSbvBridge({
    moving: new Map(), getWorld: () => ({ paged: {} }), getMarch: () => march, getFarModel: () => ({}), getMoverAge: () => 0,
    mover: { postMessage() {} }, spoiled: [], markGiEditPending() {}, now: () => t,
  })
  return { bridge, drawn, at: (ms) => { t = ms } }
}

test('a falling slab is drawn further down each frame between two answers', () => {
  const { bridge, drawn, at } = open()
  at(1000); bridge.applyAnswer(answer(20))
  at(1016); bridge.applyAnswer(answer(20 - 9.81 * STEP * STEP / 2 - 0.5))
  const answered = drawn.length
  const heights = []
  for (const now of [1021, 1027, 1033]) {
    bridge.drawAhead?.(now)
    heights.push(drawn[drawn.length - 1][0].y)
  }
  console.log('slab heights over three frames:', heights.map((y) => y.toFixed(4)).join(', '), '(answer', drawn[answered - 1][0].y.toFixed(4) + ')')
  assert.ok(heights[0] < drawn[answered - 1][0].y, 'first frame is below the answer')
  assert.ok(heights[1] < heights[0] && heights[2] < heights[1], 'strictly down: ' + heights)
  assert.equal(drawn.length, answered + 3, 'one upload per frame')
  assert.ok(Math.abs(drawn.at(-1)[0].y64 - heights[2]) < 1e-4, 'the f64 sidecar follows')
  assert.equal(drawn.at(-1)[1].y, 5, 'a sleeping slab stays')
})

test('nothing is extrapolated without a previous answer, past 100 ms or at a standstill', () => {
  const { bridge, drawn, at } = open()
  at(1000); bridge.applyAnswer(answer(20))
  bridge.drawAhead?.(1010)
  assert.equal(drawn.length, 1, 'only one answer so far')
  at(1016); bridge.applyAnswer(answer(19.5))
  bridge.drawAhead?.(1016)
  assert.equal(drawn.length, 2, 'no time has passed')
  bridge.drawAhead?.(1116); bridge.drawAhead?.(2016)
  assert.ok(Math.abs(drawn[2][0].y - drawn[3][0].y) < 1e-6, 'a late frame stops at the 100 ms reach')
  bridge.clear()
  bridge.drawAhead?.(2100)
  assert.equal(drawn.length, 4, 'cleared bridges draw nothing')
})
