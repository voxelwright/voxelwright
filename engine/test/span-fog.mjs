// node test/span-fog.mjs [--gpu]: the sea's fog in the Golden Gate (#2325, page/span-fog.ts, and when there is any: weather.ts gateFog).
//
//   Without --gpu: how much of it lies there by the hour and the weather, with no jump; that a picture without it is told so,
//   from the eyes that see it and those that do not; and that what is sent is laid out as the shader reads it.
//   With --gpu, drawn by the pass itself from the landmark that ships: it lies in the strait and on none of the land; it is
//   before what is behind it and behind what is before it, pixel by pixel; by noon it is a tongue under the roadway, and in fog
//   weather the roadway is in it and the towers' tops are not; the roadway throws its shadow on it, and by night its lamps
//   their light. And the haze of the air lies on it alike before the sky and before the land.
//
// The haze was once told by depth alone, and fog leaves none: before the sky it had no haze and before a hill all of it, so
// the hill's outline stood in the fog in front of it, in another colour.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { landmarksBin } from '../sf/landmarks.mjs'
import { stand } from '../sf/far/landmark-faces.mjs'
import { roadAt, spanOf } from '../page/march/span.ts'
import { spanLightsOf } from '../page/march/span-light.ts'
import { BANK_BYTES, SPAN_FOG_FIELD, boxInView, gateBank, packBank } from '../page/span-fog.ts'
import { OWN_HOUR, gateFog } from '../page/weather.ts'
import { camera } from '../probe/gpu.ts'
import { has, here, start } from './kit.mjs'

const GOLDEN_GATE = 2, clear = { fog: 0, rain: 0 }

// By the hour.
const hours = Array.from({ length: 241 }, (_, i) => i / 10), amounts = hours.map((h) => gateFog(h, clear))
assert.ok(amounts.every((a) => a > 0.2 && a <= 1), 'on a clear day there is always some of it, and never all there can be')
amounts.slice(1).forEach((a, i) => assert.ok(Math.abs(a - amounts[i]) < 0.04, `it comes and goes slowly at ${hours[i]}`))
assert.ok(Math.abs(gateFog(24, clear) - gateFog(0, clear)) < 1e-9 && Math.abs(gateFog(-1, clear) - gateFog(23, clear)) < 1e-9 && gateFog(49, clear) === gateFog(1, clear), 'the hours go round')
assert.equal(gateFog(NaN, clear), gateFog(null, clear), 'an hour that is none is the own one')
assert.equal(gateFog(null, clear), gateFog(OWN_HOUR, clear), 'the realm whose own light is a fixed one has the fog of that hour')
const least = Math.min(...amounts)
for (const h of [12.5, 13, 14, 15]) assert.ok(gateFog(h, clear) < least + 0.02, `noon has the least of it (${h})`)
for (const h of [0, 7, 8.5, 20, 23]) assert.ok(gateFog(h, clear) > 0.9, `it is in at ${h}`)
// By the weather.
assert.ok(gateFog(8, { fog: 0, rain: 1 }) < 0.3 * gateFog(8, clear), 'rain washes it out')
assert.ok(gateFog(13, { fog: 1, rain: 0 }) === 1.5 && gateFog(8, { fog: 0.1, rain: 0 }) === gateFog(8, clear), 'fog weather brings all of it, a little haze none')
for (let a = 0.1; a < 1.5; a += 0.1) for (const k of ['top', 'reach', 'most']) assert.ok(gateBank(a + 0.1)[k] >= gateBank(a)[k], `more of it is no less ${k}`)

const { exports: core } = await WebAssembly.instantiate(await WebAssembly.compile(readFileSync(join(here, 'page/core.wasm'))))
const pack = landmarksBin()
core.bay_begin()
const room = core.bay_room(pack.length) // (It may move the memory, so before that is looked at.)
new Uint8Array(core.memory.buffer, room, pack.length).set(pack)
assert.ok(core.world_landmark_load() > 0, 'the core reads the landmarks that ship')
const hero = JSON.parse(readFileSync(join(here, 'sf/heroes.json'), 'utf8')).find((h) => h.sort === GOLDEN_GATE)
const span = spanOf(core, GOLDEN_GATE, [0, 0, 0], stand(hero).turn, spanLightsOf(core, GOLDEN_GATE)), [ax, az] = span.along
/** A way, and a place (m), in the bridge's own frame (along, up, across) as the world has it. */
const way = ([u, y, w]) => [u * ax - w * az, y, u * az + w * ax], world = (p) => way(p).map((v) => v * 10)
const eye = (at, look, fov = 50) => camera(world(at), world(look), fov)

// What is in the picture.
const light = { sun: way([0, 0.7, -0.7]), sunLight: [1, 1, 1], sky: [0.2, 0.2, 0.2], horizon: [0.3, 0.3, 0.3], horizonSun: [0.4, 0.4, 0.4], lamps: 0 }
const HEADLAND = [[980, 175, -260], [-100, 95, 0]], f = new Float32Array(BANK_BYTES / 4), pack_ = (view, amount = 1) => packBank(f, [640, 360], view, span, amount, light, 100, 3, 64)
assert.ok(pack_(eye(...HEADLAND)) && f.every(Number.isFinite), 'the headland sees it')
assert.ok(pack_(eye([0, 80, 0], [100, 80, 0])), 'and whoever stands in it, wherever they look')
assert.ok(!pack_(eye(...HEADLAND), 0) && f.every((v) => v === 0), 'where there is none, none is told')
assert.ok(!pack_(eye([-20000, 100, 3000], [-30000, 100, 3000])), 'nor to whoever looks away')
assert.ok(!pack_(eye([-3000, 300, 1000], [-3000, 1000, 1000])), 'or up, from over it')
assert.ok(boxInView([0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1], 1, 1, [-1, -1, 5], [1, 1, 6]) && !boxInView([0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1], 1, 1, [-1, -1, -6], [1, 1, -5]) && !boxInView([0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1], 1, 1, [9, -1, 5], [10, 1, 6]), 'a box ahead is seen, one behind or beside is not')
// (A row of the uniform is sixteen bytes, a `vec3f` and the number after it sharing one.)
const told = [...SPAN_FOG_FIELD.match(/struct Bank \{([\s\S]*?)\n\}/)[1].matchAll(/(\w+): (vec4f|vec3f|f32)/g)], places = {}
let at = 0
for (const [, name, type] of told) { places[name] = at; at += type === 'vec4f' ? 4 : type === 'vec3f' ? 3 : 1 }
assert.equal(at * 4, BANK_BYTES, 'the shader reads as many bytes as are sent')
pack_(eye(...HEADLAND))
const { top, reach, most } = gateBank(1)
assert.ok(Math.abs(f[places.eye] - 980) < 1e-2 && Math.abs(f[places.eye + 1] - 175) < 1e-2 && f[places.amount] === 1 && Math.abs(f[places.top] - top) < 1e-4 && f[places.reach] === reach && Math.abs(f[places.most] - most) < 1e-4, "each number is where the shader looks for it")
assert.deepEqual([...f.subarray(places.size, places.size + 4)], [640, 360, 320, 180])
assert.ok(Math.abs(f[places.sun + 1] - Math.SQRT1_2) < 1e-6 && Math.abs(f[places.sun + 2] + Math.SQRT1_2) < 1e-6 && f[places.jitter + 2] === 64 && Math.abs(f[places.horizonSun] - 0.4) < 1e-6)
console.log(`fog in the Gate: ${least.toFixed(2)} at noon, ${Math.max(...amounts).toFixed(2)} at most on a clear day, its top about ${gateBank(least).top.toFixed(0)} m and ${gateBank(Math.max(...amounts)).top.toFixed(0)} m: ok`)

if (has('gpu')) {
  const W = 320, H = 180, dark = { ...light, sunLight: [0, 0, 0], sky: [0, 0, 0], horizon: [0, 0, 0], horizonSun: [0, 0, 0] }, SKY = 0
  /** A picture: from where, how much of it, in what light, over what (`back`), and what stands how far off (m) in which part of it. */
  const shot = (view, over = {}) => ({ view, amount: 1, light: dark, back: 1, time: 100, stands: [], haze: null, ...over })
  const down = (u, w, y = 900) => eye([u, y, w], [u + 1, 0, w], 12)
  const shots = {
    headland: shot(eye(...HEADLAND)),
    // A wall 150 m off over the left half, before the bank.
    cut: shot(eye(...HEADLAND), { stands: [[0, 0, W / 2, H, 150]] }),
    // A lone pixel 5 m off, which every ray of the half picture looks past (both ways a chessboard may fall), and 5 m off a whole wall.
    lone: shot(eye(...HEADLAND), { stands: [[246, 150, 1, 1, 5], [248, 150, 1, 1, 5]] }),
    // Along the bank's top from in it: few strides and very many.
    few: shot(eye([-200, 82, -35], [100, 82, -35]), { amount: 1.5, strides: 40 }), some: shot(eye([-200, 82, -35], [100, 82, -35]), { amount: 1.5 }), many: shot(eye([-200, 82, -35], [100, 82, -35]), { amount: 1.5, strides: 2000 }),
    strait: shot(down(200, -500)), ocean: shot(down(-2000, -6500)),
    presidio: shot(down(-2100, 300)), city: shot(down(-3500, 4000)), downtown: shot(down(-4200, 7000)), marin: shot(down(2600, 300)), bay: shot(down(0, 1500), { amount: gateFog(13, clear) }),
    // From straight over the bridge's middle, in the sun's light alone, which comes from the ocean half way up.
    sunny: shot(eye([0, 500, 60], [1, 0, 60], 30), { back: 0, light: { ...dark, sunLight: [1, 1, 1] } }),
    lampsOff: shot(eye(...HEADLAND), { back: 0, light: { ...light, sunLight: [0.02, 0.02, 0.03], sky: [0.01, 0.01, 0.02] } }),
    lampsOn: shot(eye(...HEADLAND), { back: 0, light: { ...light, sunLight: [0.02, 0.02, 0.03], sky: [0.01, 0.01, 0.02], lamps: 1 } }),
    // Hills 5 km off behind its right half and the sky behind its left, with the air's haze over it all.
    haze: shot(eye(...HEADLAND), { back: 0, light, stands: [[W / 2, 0, W / 2, H, 5000]], haze: 'told' }),
    untold: shot(eye(...HEADLAND), { back: 0, light, stands: [[W / 2, 0, W / 2, H, 5000]], haze: 'untold' }),
  }
  // How high it stands over the roadway, all along it and to either side, over ten minutes.
  const heights = { noon: gateFog(13, clear), night: gateFog(23, clear), weather: 1.5 }, over = []
  for (let u = -900; u <= 900; u += 60) for (let w = -45; w <= 45; w += 30) over.push([u, w])
  const { url, page: open, finish } = await start(), page = await open()
  await page.route('**/blank', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }))
  await page.goto(`${url}/blank`)
  const got = await page.evaluate(async ({ shots, span, W, H, heights, over, SPAN_FOG_FIELD }) => {
    const [{ spanFog }, { createFroxelFog }] = await Promise.all([import('/page/span-fog.ts'), import('/page/froxel-fog.ts')])
    const device = await (await navigator.gpu.requestAdapter()).requestDevice(), wrong = []
    device.addEventListener('uncapturederror', (e) => wrong.push(e.error.message.slice(0, 600)))
    const format = 'rgba16float', fog = await spanFog(device, format), haze = await createFroxelFog(device)
    // (The picture is a corner of a larger texture, of odd size, as a window's can be.)
    const whole = [W + 13, H + 9]
    const U = GPUTextureUsage, color = device.createTexture({ size: whole, format, usage: U.RENDER_ATTACHMENT | U.COPY_SRC | U.TEXTURE_BINDING }), depth = device.createTexture({ size: whole, format: 'depth32float', usage: U.RENDER_ATTACHMENT | U.TEXTURE_BINDING })
    const to = { color: color.createView(), depth: depth.createView(), size: [W, H], format }
    span.road = Float32Array.from(span.road)
    // (A thing that stands before the eye is its depth: NEAR over how far off, in cells.)
    const wall = device.createShaderModule({ code: 'override z: f32; @vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { return vec4f(vec2f(f32((i << 1u) & 2u), f32(i & 2u)) * 2.0 - 1.0, z, 1.0); }' })
    const half = (v) => { const e = (v >> 10) & 31, m = v & 1023; return (v & 0x8000 ? -1 : 1) * (e === 31 ? (m ? NaN : Infinity) : e ? (1 + m / 1024) * 2 ** (e - 15) : m / 1024 * 2 ** -14) }
    const row = Math.ceil(W * 8 / 256) * 256, back = device.createBuffer({ size: row * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }), pictures = {}
    for (const [name, s] of Object.entries(shots)) {
      const encoder = device.createCommandEncoder(), b = s.back
      const pass = encoder.beginRenderPass({ colorAttachments: [{ view: to.color, loadOp: 'clear', storeOp: 'store', clearValue: [b, b, b, 0.25] }], depthStencilAttachment: { view: to.depth, depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0 } })
      for (const [x, y, w, h, off] of s.stands) {
        pass.setPipeline(device.createRenderPipeline({ layout: 'auto', vertex: { module: wall, entryPoint: 'vs', constants: { z: 0.1 / off } }, fragment: { module: device.createShaderModule({ code: '@fragment fn fs() -> @location(0) vec4f { return vec4f(0.0); }' }), targets: [{ format, writeMask: 0 }] }, depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'always' } }))
        pass.setScissorRect(x, y, w, h)
        pass.draw(3)
      }
      pass.end()
      const shown = fog.prepare([W, H], s.view, span, s.amount, s.light, s.time, 0, s.strides ?? 64, [0, 0], whole)
      if (shown) fog.draw(encoder, to)
      if (s.haze) {
        haze.update(encoder, { view: s.view, aspect: W / H, time: 0, wind: [0, 0, 0], baseDensity: 0.0015, heightDensity: 0, ambientSky: [0.9, 0.2, 0.1], ambientGround: [0.9, 0.2, 0.1], sunColor: [0, 0, 0], localLights: [], reset: true, temporalJitter: false })
        haze.veil(s.haze === 'told' ? fog.cover.view : null, fog.cover.x, fog.cover.y)
        haze.apply(encoder, { target: to.color, format, depth: to.depth, viewportSize: [W, H], skyWeight: 0 })
      }
      encoder.copyTextureToBuffer({ texture: color }, { buffer: back, bytesPerRow: row }, [W, H])
      device.queue.submit([encoder.finish()])
      await back.mapAsync(GPUMapMode.READ)
      const u16 = new Uint16Array(back.getMappedRange().slice(0)), out = []
      back.unmap()
      for (let y = 0; y < H; y++) for (let x = 0; x < W * 4; x++) out.push(half(u16[y * row / 2 + x]))
      pictures[name] = { shown, out }
    }
    // How high its top lies, asked of the shader's own rule.
    const compute = device.createComputePipeline({ layout: 'auto', compute: { module: device.createShaderModule({ code: `${SPAN_FOG_FIELD}
@group(0) @binding(0) var<uniform> f: Bank;
@group(0) @binding(1) var noise: texture_3d<f32>;
@group(0) @binding(2) var wrapped: sampler;
@group(0) @binding(3) var<storage, read> at: array<vec2f>;
@group(0) @binding(4) var<storage, read_write> told: array<f32>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) { if (id.x < arrayLength(&at)) { told[id.x] = bankTop(at[id.x]); } }` }) } })
    const points = device.createBuffer({ size: over.length * 8, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }), size = over.length * 4
    device.queue.writeBuffer(points, 0, Float32Array.from(over.flat()))
    const answer = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC }), read = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }), tops = {}
    const bind = device.createBindGroup({ layout: compute.getBindGroupLayout(0), entries: [{ buffer: fog.field.bank }, fog.field.noise, fog.field.wrapped, { buffer: points }, { buffer: answer }].map((resource, binding) => ({ binding, resource })) })
    for (const [name, amount] of Object.entries(heights)) {
      tops[name] = []
      for (let t = 0; t < 600; t += 75) {
        fog.prepare([W, H], shots.headland.view, span, amount, shots.headland.light, t, 0, 64)
        const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass()
        pass.setPipeline(compute); pass.setBindGroup(0, bind); pass.dispatchWorkgroups(Math.ceil(over.length / 64)); pass.end()
        encoder.copyBufferToBuffer(answer, 0, read, 0, size)
        device.queue.submit([encoder.finish()])
        await read.mapAsync(GPUMapMode.READ)
        tops[name].push([...new Float32Array(read.getMappedRange())])
        read.unmap()
      }
    }
    fog.destroy()
    return { pictures, tops, wrong }
  }, { shots, span: { ...span, road: [...span.road] }, W, H, heights, over, SPAN_FOG_FIELD })
  assert.deepEqual(got.wrong, [], 'the GPU has nothing against it')
  for (const [name, { out }] of Object.entries(got.pictures)) assert.ok(out.every((v) => Number.isFinite(v) && v >= 0), `every light of ${name} is a number`)
  /** The mean of a part of a picture, a channel or all three. */
  const mean = (name, x0, y0, x1, y1, c = null) => { let sum = 0, n = 0; for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) for (const k of c === null ? [0, 1, 2] : [c]) { sum += got.pictures[name].out[(y * W + x) * 4 + k]; n++ } return sum / n }
  const whole = (name) => mean(name, 0, 0, W, H), say = has('print') ? console.log : () => {}
  // Over the sky it leaves the picture as it was, and in the strait nothing is seen through it.
  assert.ok(mean('headland', 0, 0, W, 60) > 0.999, 'the sky stays clear')
  assert.ok(mean('headland', 200, 110, W, H) < 0.02, `through the bank nothing is seen (${mean('headland', 200, 110, W, H)})`)
  assert.ok(got.pictures.headland.out.every((v, i) => i % 4 !== 3 || v === 0.25), "the picture's alpha, which is the glow's, is left alone")
  // What stands before it is as it was, up to its very edge, and beside that edge the bank is whole.
  const y0 = 130, y1 = H, edge = W / 2
  assert.ok(mean('cut', 0, 0, edge, H) > 0.9995 && mean('cut', edge - 1, y0, edge, y1) > 0.995, `what is before it is not in it (${mean('cut', edge - 1, y0, edge, y1)})`)
  assert.ok(mean('cut', edge, y0, edge + 1, y1) < mean('headland', edge, y0, edge + 1, y1) + 0.03, 'and round what is before it there is no hole in it')
  for (const x of [246, 248]) assert.ok(mean('lone', x, 150, x + 1, 151) > 0.99, `a rope's lone pixel is not in the bank behind it (${mean('lone', x, 150, x + 1, 151)})`)
  const [few, some, many] = ['few', 'some', 'many'].map((n) => mean(n, 100, 80, 220, 100))
  say({ few, some, many })
  assert.ok(Math.abs(few - many) < 0.12 && Math.abs(some - many) < 0.08, `few strides see the bank that many do (${few.toFixed(2)}, ${some.toFixed(2)}, ${many.toFixed(2)})`)
  // On the sea and on no land.
  say(Object.fromEntries(['strait', 'ocean', 'presidio', 'city', 'downtown', 'marin', 'bay'].map((n) => [n, [whole(n), got.pictures[n].shown]])))
  for (const n of ['strait', 'ocean']) assert.ok(whole(n) < 0.5, `the ${n} lies under it (${whole(n)})`)
  for (const n of ['presidio', 'city', 'downtown', 'marin', 'bay']) assert.ok(whole(n) > 0.9999, `over ${n} there is none (${whole(n)})`)
  // How high.
  const above = Object.fromEntries(Object.entries(got.tops).map(([name, times]) => { const all = times.flatMap((t) => t.map((v, i) => v - roadAt(span, over[i][0])[1])); return [name, { share: all.filter((v) => v > 0).length / all.length, highest: Math.max(...all), mean: all.reduce((a, v) => a + v, 0) / all.length }] }))
  say(above)
  assert.ok(above.noon.highest < 0, `at noon it runs under the roadway (${above.noon.highest.toFixed(0)} m)`)
  assert.ok(above.night.share > 0.05 && above.night.share < 0.6, `by night some of it breaks over the roadway (${above.night.share.toFixed(2)})`)
  assert.ok(above.weather.share > 0.6 && above.weather.highest < 227 - 78, `in fog weather the roadway is in it and the towers' tops are not (${above.weather.share.toFixed(2)}, ${above.weather.highest.toFixed(0)} m)`)
  // The roadway's shadow: looked at from above, a band of it lies along the bay's side, for the sun comes from the ocean.
  const lines = Array.from({ length: H }, (_, y) => mean('sunny', 0, y, W, y + 1)), sorted = [...lines].sort((a, b) => a - b), rows = Array.from({ length: W }, (_, x) => mean('sunny', x, 0, x + 1, H))
  say({ lines: lines.map((v) => +v.toFixed(3)).join(' '), columns: rows.filter((_, i) => i % 8 === 0).map((v) => +v.toFixed(3)).join(' ') })
  const [low, middle] = [Math.min(...lines, ...rows), sorted[H >> 1]]
  assert.ok(low < 0.75 * middle, `the roadway throws its shadow on it (${low.toFixed(3)} in ${middle.toFixed(3)})`)
  // The lamps: warm, and by the bridge.
  const glow = (x0, y0, x1, y1, c) => mean('lampsOn', x0, y0, x1, y1, c) - mean('lampsOff', x0, y0, x1, y1, c), near = [90, 105, 160, 135], far = [230, 130, W, H]
  say({ near: [0, 1, 2].map((c) => glow(...near, c)), far: [0, 1, 2].map((c) => glow(...far, c)) })
  assert.ok(glow(...near, 0) > 0.01 && glow(...near, 0) > 1.8 * glow(...near, 1) && glow(...near, 1) > glow(...near, 2), 'by night the lamps light it, and warmly')
  assert.ok(glow(...far, 0) < 0.1 * glow(...near, 0), 'near the bridge alone')
  // The haze: beside a hill's outline the bank is one bank.
  const step = (name) => Math.abs(mean(name, edge, 140, edge + 3, H, 0) / mean(name, edge - 3, 140, edge, H, 0) - 1)
  say({ told: step('haze'), untold: step('untold') })
  assert.ok(step('untold') > 0.1, 'told by depth alone, the haze draws the outline of what is behind the bank (else this proves nothing)')
  assert.ok(step('haze') < 0.02, `the haze lies alike on the bank before the sky and before a hill (${step('haze').toFixed(3)})`)
  console.log(`  it lies on the water alone, over ${(above.night.share * 100).toFixed(0)}% of the roadway by night and ${(above.weather.share * 100).toFixed(0)}% in fog weather, ${(-above.noon.highest).toFixed(0)} m under it at noon: ok`)
  await finish('span-fog')
}
