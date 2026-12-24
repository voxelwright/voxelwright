// The soft shade under a car (engine/page/under.ts), with no GPU: where its quad is laid, read off the corners it uploads.
//
// On the drawn game's better settings a moving car casts the sun's own shadow (dynamic-shadows.ts), which the houses' shade
// hides as it should. The soft shade was also thrown the way the sun's shadow falls, 0.8 m to the side under a low sun: a
// second shadow, nearly black, beside the car on a street that lay in shade already (#1972, the opening's drive at dawn).
//
//   node engine/test/under-shade.mjs
import { readFileSync } from 'node:fs'
import { under } from '../page/under.ts'

let failed = 0
const check = (ok, what) => { if (!ok) failed++; console.log(`  ${ok ? 'ok' : 'FAIL'}  ${what}`) }

Object.assign(globalThis, {
  GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }, GPUBufferUsage: { UNIFORM: 1, VERTEX: 2, COPY_DST: 4, STORAGE: 8 }, GPUColorWrite: { ALL: 15 },
})
/** A device that draws nothing and keeps the last vertices it was given. */
let corners = null
const device = {
  createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}), createBindGroup: () => ({}), pushErrorScope() {}, popErrorScope: async () => null,
  createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
  createRenderPipeline: () => ({}), createRenderPipelineAsync: async () => ({}),
  createTexture: () => ({ createView: () => ({}), destroy() {} }),
  createBuffer: ({ usage }) => ({ usage, destroy() {} }),
  queue: { writeBuffer(buffer, _at, data, from = 0, n = data.length) { if (buffer.usage & GPUBufferUsage.VERTEX) corners = data.slice(from, from + n) } },
}
const pass = await under(device, 'rgba16float')
const view = { eye: [0, 0, 0], right: [1, 0, 0], up: [0, 1, 0], forward: [0, 0, 1], tanHalf: 0.5 }, to = { size: [1920, 1080] }
/** Where the shade's middle is laid under a car at (500, 300), as cells to either side of the car, and how far the quad reaches. */
function laid(sun, { drawn = false, ...more } = {}) {
  corners = null
  pass.prepare(to, view, [{ at: [500, 6, 300], yaw: 0.6, half: [24, 10], high: 12, lift: 0, ...more }], () => 0, 0.8, sun, undefined, 1, 1, drawn)
  const at = []
  for (let i = 0; i < 6; i++) at.push([corners[i * 9] - 500, corners[i * 9 + 2] - 300])
  const mean = (k) => (Math.min(...at.map((p) => p[k])) + Math.max(...at.map((p) => p[k]))) / 2
  return [mean(0), mean(1)]
}
const far = ([x, z]) => Math.hypot(x, z), near = (p) => far(p) < 0.01, say = (p) => `${(far(p) / 10).toFixed(2)} m`
const dawn = [0.8, 0.15, 0.58], noon = [0.1, 0.99, 0.1], night = [0.8, -0.2, 0.58]

const own = laid(dawn, { drawn: true })
check(near(own), `with the sun's own shadow of the car drawn, the shade lies under the car at dawn (${say(own)} to the side)`)
const thrown = laid(dawn)
check(far(thrown) > 5 && far(thrown) <= 8.01 && thrown[0] * dawn[0] + thrown[1] * dawn[2] < 0, `where no such shadow is drawn it stands in for it, away from the sun (${say(thrown)})`)
check(far(laid(noon)) < 2, `and hardly moves with the sun overhead (${say(laid(noon))})`)
check(near(laid(night)) && near(laid(dawn, { scorch: 0.9 })), 'at night it lies under the car, and a burn on the road is never moved')

// The frame tells it: the step that draws the shade is given what the scene's step found, and passes it on.
const main = (f) => readFileSync(new URL(`../../games/voxels-world/places/sf/main/${f}`, import.meta.url), 'utf8')
check(/scratch\.dynShadowRan = sceneOut\.dynShadowRan/.test(main('frame-optics.ts')) && /shade\.prepare\([^\n]*, dynShadowRan\)/.test(main('frame-overlays.ts')), 'the game says whether the shadow was drawn this frame')

console.log(failed ? `under-shade: ${failed} failed` : 'under-shade: passed')
process.exitCode = failed ? 1 : 0
