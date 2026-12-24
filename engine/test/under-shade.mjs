// The soft shade under a car (engine/page/under.ts), with no GPU: where its quad is laid, read off the corners it uploads.
//
// On the drawn game's better settings a moving car casts the sun's own shadow (dynamic-shadows.ts), which the houses' shade
// hides as it should. The soft shade was also thrown the way the sun's shadow falls, 0.8 m to the side under a low sun: a
// second shadow, nearly black, beside the car on a street that lay in shade already (#1972, the opening's drive at dawn).
//
// Its own look at the sun is run here too, from the shader as it is built, over a model of the sun's map: where a house's shade
// crosses the road the change is spread over cells, as the road's is, and not a stair of them (#2612).
//
//   node engine/test/under-shade.mjs
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { under } from '../page/under.ts'

let failed = 0
const check = (ok, what) => { if (!ok) failed++; console.log(`  ${ok ? 'ok' : 'FAIL'}  ${what}`) }

Object.assign(globalThis, {
  GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }, GPUBufferUsage: { UNIFORM: 1, VERTEX: 2, COPY_DST: 4, STORAGE: 8 }, GPUColorWrite: { ALL: 15 },
})
/** A device that draws nothing and keeps the last vertices it was given. */
let corners = null, wgsl = ''
const device = {
  createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}), createBindGroup: () => ({}), pushErrorScope() {}, popErrorScope: async () => null,
  createShaderModule: ({ code }) => { wgsl = code; return { getCompilationInfo: async () => ({ messages: [] }) } },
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

// The shader is one a browser takes.
const naga = [process.env.NAGA, join(homedir(), '.cargo/bin/naga')].find((p) => p && existsSync(p)) ?? 'naga'
const read = spawnSync(naga, ['--stdin-file-path', 'under.wgsl'], { input: wgsl, encoding: 'utf8' })
if (read.error?.code === 'ENOENT') console.log('  skip  naga is not installed: the shader was not validated')
else check(read.status === 0, `naga accepts the shader${read.status === 0 ? '' : `: ${read.error ?? read.stderr + read.stdout}`}`)

/** The shader's look at the sun as a function here: `sunOnGround` as written, or, without one, the single look skyShare made. */
function groundSun(sunlit) {
  const body = wgsl.match(/fn sunOnGround\(p: vec3f\) -> f32 \{\n([\s\S]*?)\n\}/)?.[1]
  if (!body) return (p) => Math.max(sunlit(p), 0)
  const looks = [...wgsl.match(/const SUN_LOOKS = array<vec2f, \d+>\((.*)\);/)[1].matchAll(/vec2f\(([-\d.]+), ([-\d.]+)\)/g)].map((m) => ({ x: +m[1], y: +m[2] }))
  const js = body.replace(/\b(\d+)u\b/g, '$1').replace(/\bvar\b/g, 'let')
  return new Function('SUN_LOOKS', 'sunlit', 'vec3f', 'max', `return (p) => { ${js} }`)(looks, sunlit, (x, y, z) => ({ x, y, z }), Math.max)
}
check(/let sun = sunOnGround\(/.test(wgsl), 'the shade asks for the sun over a patch of ground, not at one place')
// A house's shade over flat ground, its edge at `turn` to the map, a cell a texel. sunlit() blends the four texels round a place
// (march/wgsl-lib.ts); each is all sun or all shade.
let steepest = 0, back = 0, off = 0, spill = 0
for (let turn = 0; turn < 360; turn += 15) {
  const nx = Math.cos(turn * Math.PI / 180), nz = Math.sin(turn * Math.PI / 180)
  const texel = (i, j) => ((i + 0.5) * nx + (j + 0.5) * nz > 0 ? 1 : 0)
  const seen = groundSun(({ x, z }) => {
    const i = Math.floor(x - 0.5), j = Math.floor(z - 0.5), u = x - 0.5 - i, v = z - 0.5 - j
    return (texel(i, j) * (1 - u) + texel(i + 1, j) * u) * (1 - v) + (texel(i, j + 1) * (1 - u) + texel(i + 1, j + 1) * u) * v
  })
  // Across the edge at places along it, so that the stair of texels is met at every phase.
  for (let along = 0; along < 12; along += 0.37) {
    const at = (d) => seen({ x: d * nx - along * nz, y: 0, z: d * nz + along * nx })
    for (let d = -5; d <= 5; d += 0.1) {
      steepest = Math.max(steepest, at(d + 1) - at(d)); back = Math.max(back, at(d) - at(d + 0.1))
      if (d <= -3) spill = Math.max(spill, at(d)); else if (d >= 3) spill = Math.max(spill, 1 - at(d))
    }
    off = Math.max(off, Math.abs(at(0) - 0.5))
  }
}
const pc = (n) => `${(n * 100).toFixed(0)}%`
check(steepest <= 0.6, `where a house's shade crosses the road no cell takes more than 60% of the change (${pc(steepest)})`)
check(off <= 0.3 && back <= 0.02 && spill <= 0.001, `the change is where the edge is (${pc(off)} off the middle at most), one way only (${pc(back)} back) and over within 3 cells (${pc(spill)} left)`)

console.log(failed ? `under-shade: ${failed} failed` : 'under-shade: passed')
process.exitCode = failed ? 1 : 0
