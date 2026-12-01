// The Cleave's clock and gesture (#332, page/cleave.ts), without a page: the GPU is a stand-in that answers every
// call, since only `step`, the gesture and `postFx` are asked about here.
//   - Reset during the strike (`clear`, main.ts on a reset), or teleported (the eye jumps): nothing is cut afterwards,
//     and the picture goes back to plain (no circle, no focus, no seam).
//   - A hitch of 90 ms as the rings are due: the rings, the wind and the quake still come.
//   - A flick: pressed, carried and let go between two frames, it cuts, from where the eye is.
//
//   node test/cleave-clock.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

const stub = () => new Proxy(function () {}, { get: (_, k) => (k === 'then' ? undefined : stub()), apply: () => stub() })
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
globalThis.GPUBufferUsage ??= new Proxy({}, { get: () => 1 })
globalThis.GPUTextureUsage ??= new Proxy({}, { get: () => 1 })
const device = new Proxy({}, {
  get: (_, k) => k === 'createRenderPipelineAsync' ? async () => stub()
    : k === 'createShaderModule' ? () => ({ getCompilationInfo: async () => ({ messages: [] }) })
    : stub(),
})
const { createCleave } = await import('../page/cleave.ts')
const made = () => createCleave({ device, sceneFormat: 'rgba16float' }, 'rgba16float', {})

const view = (eye = [100, 20, 50]) => ({ eye, forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 })
const fx = () => ({ rings: { at: [0, 0, 0], normal: [0, 0, 0], mid: [0, 0, 0] }, seam: { eye: [0, 0, 0], normal: [0, 0, 0], e1: [0, 0, 0], e2: [0, 0, 0] }, line: [0, 0, 0, 0] })
const left = [-0.6, 0, -1], right = [0.6, 0, -1]

test('reset during the strike: nothing is cut after it, and the picture is plain again', async () => {
  const c = await made()
  c.step(1 / 60, view())
  c.strike([0, 10, 0], left, right)
  assert.equal(c.phase, 'strike')
  c.step(0.05, view())
  c.clear()
  let cuts = 0
  for (let i = 0; i < 60; i++) if (c.step(1 / 30, view()).executeCut) cuts++
  assert.equal(c.phase, 'idle', 'the strike is over once cleared')
  assert.equal(cuts, 0, 'no cut is made after a reset')
  const out = fx()
  c.postFx(out)
  assert.equal(out.mode, 0)
  assert.equal(out.circle, 0)
  assert.equal(out.focus, 0)
  assert.equal(out.seam.glow, 0)
  assert.equal(out.rings.age, 0)
})

test('teleported during the strike (no clear asked): nothing is cut at the old place, and the picture is plain again', async () => {
  const c = await made()
  c.step(1 / 60, view())
  c.strike([100, 20, 50], left, right)
  c.step(0.05, view())
  // The eye is somewhere else by the next frame (a map jump, a dive in, a place chosen): 2 km away.
  let cuts = 0
  for (let i = 0; i < 60; i++) if (c.step(1 / 30, view([20100, 20, 50])).executeCut) cuts++
  assert.equal(c.phase, 'idle', 'the strike is over once the eye has jumped')
  assert.equal(cuts, 0, 'no cut is made at the old place')
  const out = fx()
  c.postFx(out)
  assert.equal(out.circle, 0)
  assert.equal(out.seam.glow, 0)
})

test('a 90 ms hitch as the rings are due still sends them out, with the wind and the quake', async () => {
  const c = await made()
  c.step(1 / 60, view())
  c.strike([0, 10, 0], left, right)
  for (let i = 0; i < 9; i++) c.step(0.05, view())
  c.step(0.09, view())
  const out = fx()
  c.postFx(out)
  assert.ok(out.rings.age > 0, 'the rings went out')
  let shake = 0
  for (let i = 0; i < 90; i++) shake = Math.max(shake, c.step(1 / 60, view()).shake)
  assert.ok(shake > 0, 'the blast of air reached the eye and shook the ground')
})

test('a flick pressed, carried and let go between two frames cuts, from where the eye is', async () => {
  const c = await made()
  const eye = [321, 45, -87]
  c.step(1 / 60, view(eye))
  assert.ok(c.pointerDown(), 'the point is taken out')
  c.pointerDown()
  assert.equal(c.phase, 'draw')
  c.steer(0.4, 0)
  c.pointerUp()
  assert.equal(c.phase, 'strike', 'the flick is a stroke, not too short a one')
  let cut
  for (let i = 0; i < 30 && !cut; i++) cut = c.step(1 / 30, view(eye)).executeCut
  assert.ok(cut, 'the cut is made')
  assert.deepEqual(cut.eye, eye, 'the sheet goes through the eye the stroke was drawn from')
})
