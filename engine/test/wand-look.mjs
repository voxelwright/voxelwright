// Pure-Node regression check for page/wand.ts `look()` / `aim()` failure recovery (#398):
//   - When `frame()` kicks off `look()` and `march.pick()` rejects (e.g. GPU device loss),
//     `waiting` must still drain so a parked `aim()` does not hang forever, and no unhandled
//     rejection escapes.
//   - When `march.pick()` recovers afterwards, `aim()` resolves to the new target normally.
//
//   node engine/test/wand-look.mjs
import assert from 'node:assert/strict'

// Minimal browser/WebGPU stubs so page/wand.ts runs in Node without a GPU.
const makeEl = () => ({
  className: '',
  textContent: '',
  hidden: false,
  classList: { toggle() {} },
  addEventListener() {},
  append() {},
  setAttribute() {},
  blur() {},
})
Object.assign(globalThis, {
  document: {
    body: { classList: { toggle() {} } },
    createElement: makeEl,
  },
  GPUBufferUsage: { UNIFORM: 0x40, COPY_DST: 0x08 },
  GPUTextureUsage: { TEXTURE_BINDING: 0x04, COPY_DST: 0x02 },
})

const { wand } = await import('../page/wand.ts')

const unhandled = []
process.on('unhandledRejection', (err) => { unhandled.push(err) })

const device = {
  createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
  createRenderPipelineAsync: async () => ({ getBindGroupLayout: () => ({}) }),
  createBuffer: () => ({}),
  createTexture: () => ({ createView: () => ({}), destroy() {} }),
  createBindGroup: () => ({}),
  queue: { writeBuffer() {}, writeTexture() {} },
}
const core = {
  memory: new WebAssembly.Memory({ initial: 1 }),
  world_kind: (_x, y, _z) => (y === 0 ? 7 : 0),
  feet_at: () => 0,
  edits_room: () => 0,
  world_edit() {},
}
const keys = {
  push: () => () => {},
  always: () => () => {},
  held: () => false,
  live: () => false,
}
const over = { panel: makeEl }
const view = { eye: [0, 5, 0], forward: [0, -1, 0], right: [1, 0, 0], up: [0, 0, 1], tanHalf: 0.6 }

let pickImpl = async () => null
const march = { pick: (v) => pickImpl(v), panes: () => ({}) }

const w = await wand(device, 'bgra8unorm', march, core, keys, over)
w.held = true

// 1. Start a frame() look whose pick hangs until rejected, park aim() behind it, and keep picks failing.
let rejectFirst = null
pickImpl = () => new Promise((_, rej) => { rejectFirst = rej })
w.frame(view)

// Subsequent picks also fail (device still lost).
pickImpl = async () => { throw new Error('GPUDevice lost') }
const parked = w.aim(view)

// Reject the in-flight frame() look.
rejectFirst(new Error('GPUDevice lost'))

const TIMEOUT = Symbol('timeout')
const result = await Promise.race([
  parked,
  new Promise((resolve) => setTimeout(() => resolve(TIMEOUT), 500)),
])
assert.notEqual(result, TIMEOUT, 'parked aim() hung forever after look() rejected')
assert.equal(result, null, 'aim() should resolve to null (a miss) while picks fail')
assert.equal(w.target, null, 'wand.target should be cleared to null after pick failure')

// Give microtasks a turn to surface any unhandledRejection.
await new Promise((r) => setTimeout(r, 20))
assert.equal(unhandled.length, 0, `unexpected unhandledRejection: ${unhandled[0]}`)

// 2. After recovery, aim() returns the hit point again.
pickImpl = async () => ({ t: 5 })
const recovered = await w.aim(view)
assert.ok(recovered && recovered.how === 'point', 'aim() should return a point target once march.pick recovers')
assert.deepEqual(recovered.cell, [0, 0, 0])

console.log('wand-look: ok')
