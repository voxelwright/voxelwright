#!/usr/bin/env node
// No walk of the cells goes past the first thing in its way where one box of cells ends and the next begins (#2580).
//
//   node engine/test/box-edge-walk.mjs
//
// The boxes of cells are walked over the roofs of four columns at a time. The four may reach past the box's edge, and a
// look that sinks under their roof only out there was taken all the way to it: past the edge, and past whatever stood
// there in the next box. The head start of the eye's looks (`beamMarch`) then began inside buildings 130 m off, whose top
// storeys were cut open, and `shadeMarch` and `reflMarch` met the wrong thing.
//
// A random town of solid blocks (three levels, every wrap of the boxes) is traced by the shipped WGSL on SwiftShader and,
// block by block, by brute force here: the head start is never past what is met, and the two walks meet it where it is.
import { createServer } from 'node:http'

Object.defineProperty(globalThis, 'navigator', { value: { maxTouchPoints: 0, userAgent: 'Mozilla/5.0 Chrome/158.0' }, configurable: true })
globalThis.screen ??= { width: 1280, height: 720 }
globalThis.location ??= { search: '', href: 'http://localhost/' }
globalThis.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 }
globalThis.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }

const { CHROME, launchChrome } = await import('./kit.mjs')
const { treeCommonWgsl } = await import('../page/march-trace/common.ts')
const { beamCode } = await import('../page/march-trace/vis.ts')
const { reflCode } = await import('../page/march-trace/refl.ts')
const { shadeTraceWgsl } = await import('../page/march-shade/trace.ts')
const { GLOBALS, HANDOVER, EDITED, GLASS } = await import('../page/march/wgsl-lib.ts')
const { LIT_LETTERS, EDITS, TRIES, THROUGH, PANES } = await import('../page/march/config.ts')

const GRID = [8, 4, 8], LEVELS = 3, SIDE = 64, RAYS = 4096, TOWNS = 12
const slots = GRID[0] * GRID[1] * GRID[2], columns = slots + (slots / 64) * 2, blocks = columns + GRID[0] * GRID[2]
const stride = blocks + (GRID[0] / 4) * (GRID[2] / 4)
const world = { stride, levels: Array.from({ length: LEVELS }, () => ({ grid: GRID })), options: { grid: GRID, fine: 0, bricks: false, fineSun: false, surveyedWalls: true } }

const deps = { GLOBALS, HANDOVER, EDITED, GLASS, LIT_LETTERS, EDITS, TRIES, THROUGH, PANES, sunlitText: () => '' }
const functionOf = (wgsl, name) => {
  const from = wgsl.indexOf(`fn ${name}(`)
  if (from < 0) throw new Error(`no ${name} in the shader`)
  return wgsl.slice(from, wgsl.indexOf('\n}\n', from) + 3)
}
const shader = `${GLOBALS}
var<private> g: Globals;
struct Ray { eye: vec4f, toward: vec4f }
@group(0) @binding(0) var<storage, read> pool: array<u32>;
@group(0) @binding(1) var<storage, read> top: array<u32>;
@group(0) @binding(2) var<storage, read> boxes: array<vec4f>;
@group(0) @binding(3) var<storage, read> rays: array<Ray>;
@group(0) @binding(4) var<storage, read_write> met: array<vec4f>;
${treeCommonWgsl(world)}
${functionOf(beamCode(world, deps), 'beamMarch')}
${functionOf(shadeTraceWgsl(world, deps, { FINER: '', refineVia: () => '' }, ''), 'shadeMarch')}
${['reflFacing', 'reflFaces', 'reflMarch'].map((name) => functionOf(reflCode(world, deps, false), name)).join('')}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  g.levels = ${LEVELS}u; g.most = 512u; g.sea = -1e6; g.pixel = 0.0002; g.detail = 1.0;
  for (var L = 0u; L < g.levels; L++) {
    let a = boxes[L * 3u]; let b = boxes[L * 3u + 1u]; let c = boxes[L * 3u + 2u];
    g.level[L].boxMin = a.xyz; g.level[L].scale = a.w;
    g.level[L].boxSize = b.xyz; g.level[L].roof = b.w;
    g.level[L].wrap = vec3u(c.xyz); g.level[L].cells = vec3i(a.xyz * a.w); g.level[L].roofs = vec4f(b.w);
  }
  let ray = rays[id.x];
  let head = beamMarch(ray.eye.xyz, ray.toward.xyz, 0.0, g.most);
  let shade = shadeMarch(ray.eye.xyz, ray.toward.xyz, 0.0, 0u, g.most, 0.0, 0.0, false, false);
  let refl = reflMarch(ray.eye.xyz, ray.toward.xyz, 0.0, 0u, g.most, 0.0, 0.0, false, false);
  met[id.x] = vec4f(head, shade.t, refl.t, 0.0);
}`

let seed = 7
const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2 ** 32 }
const mod = (a, b) => ((a % b) + b) % b

/** Boxes round an eye, each of twice the cells of the one before, and how many sectors high each of their columns stands. */
function town() {
  const eye = [random() * 4000, 150 + random() * 90, random() * 4000]
  const top = new Uint32Array(stride * LEVELS), boxes = new Float32Array(LEVELS * 12), levels = []
  for (let L = 0; L < LEVELS; L++) {
    const s = SIDE << L, o = [0, 1, 2].map((a) => a === 1 ? 0 : Math.floor(eye[a] / s) - GRID[a] / 2)
    const base = stride * L, heights = new Map()
    const roofs = new Int32Array(top.buffer, (base + columns) * 4, stride - columns).fill(-(1 << 30))
    let roof = 0
    for (let x = o[0]; x < o[0] + GRID[0]; x++) for (let z = o[2]; z < o[2] + GRID[2]; z++) {
      // (The eye's own columns are low: it stands in the open.)
      const near = Math.abs((x + 0.5) * s - eye[0]) < s && Math.abs((z + 0.5) * s - eye[2]) < s
      const high = near ? Math.min(1, 2 - L) : Math.floor(random() ** 2 * Math.min(GRID[1] + 0.99, 6 / (1 << L)))
      heights.set(`${x},${z}`, high)
      const wx = mod(x, GRID[0]), wz = mod(z, GRID[2])
      for (let y = 0; y < high; y++) {
        top[base + wx + GRID[0] * (wz + GRID[2] * y)] = 0x80000000 | 7
        const bit = (wx & 3) + 4 * (wz & 3) + 16 * (y & 3), at = base + slots + 2 * ((wx >> 2) + (GRID[0] >> 2) * ((wz >> 2) + (GRID[2] >> 2) * (y >> 2)))
        top[at + (bit >> 5)] |= 1 << (bit & 31)
      }
      if (!high) continue
      roofs[wx + GRID[0] * wz] = high * SIDE
      const block = GRID[0] * GRID[2] + (wx >> 2) + (GRID[0] >> 2) * (wz >> 2)
      roofs[block] = Math.max(roofs[block], high * SIDE)
      roof = Math.max(roof, high * s)
    }
    boxes.set([o[0] * s, 0, o[2] * s, 1 / (1 << L), ...GRID.map((n) => n * SIDE), roof, ...o.map((v, a) => mod(v, GRID[a])), 0], L * 12)
    levels.push({ s, o, heights })
  }
  const rays = new Float32Array(RAYS * 8)
  for (let i = 0; i < RAYS; i++) {
    const turn = random() * 2 * Math.PI, down = -0.02 - random() * 0.6, d = [Math.sin(turn), down, Math.cos(turn)], l = Math.hypot(...d)
    rays.set([...eye, 0, ...d.map((v) => v / l), 0], i * 8)
  }
  return { eye, top, boxes, levels, rays }
}

/** Where a ray meets the town: each box's blocks from where the box before it ended. */
function truth({ eye, levels }, d) {
  let t = 0
  for (const { s, o, heights } of levels) {
    const out = Math.min(...[0, 1, 2].map((a) => ((o[a] + (d[a] > 0 ? GRID[a] : 0)) * s - eye[a]) / d[a]))
    while (t < out) {
      const at = [0, 1, 2].map((a) => Math.floor((eye[a] + d[a] * (t + 1e-6)) / s))
      if ((heights.get(`${at[0]},${at[2]}`) ?? 0) > at[1]) return t
      t = Math.min(...[0, 1, 2].map((a) => ((at[a] + (d[a] > 0 ? 1 : 0)) * s - eye[a]) / d[a]).filter((v) => v > t + 1e-7), out)
    }
  }
  return -1
}

const server = createServer((_, res) => { res.setHeader('content-type', 'text/html'); res.end('<!doctype html><title>box-edge-walk</title>') })
await new Promise((done) => server.listen(0, '127.0.0.1', done))
const browser = await launchChrome({ ...CHROME, args: [...(CHROME.args ?? []), '--use-webgpu-adapter=swiftshader', '--enable-unsafe-swiftshader'], headless: true })
const wrong = { head: 0, shade: 0, refl: 0 }
let rays = 0, met = 0, far = 0
try {
  const page = await browser.newPage()
  await page.goto(`http://127.0.0.1:${server.address().port}/`)
  for (let n = 0; n < TOWNS; n++) {
    const t = town()
    const out = await page.evaluate(async ({ shader, data, count }) => {
      const device = globalThis.device ??= await (await navigator.gpu.requestAdapter()).requestDevice()
      if (!globalThis.pipeline) {
        const module = device.createShaderModule({ code: shader })
        const errors = (await module.getCompilationInfo()).messages.filter((m) => m.type === 'error')
        if (errors.length) throw new Error(errors.map((e) => `${e.lineNum}: ${e.message}`).join('\n'))
        globalThis.pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main' } })
      }
      const make = (words) => { const b = device.createBuffer({ size: words.length * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }); device.queue.writeBuffer(b, 0, new Uint32Array(words)); return b }
      const answer = device.createBuffer({ size: count * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
      const read = device.createBuffer({ size: count * 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
      const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass()
      pass.setPipeline(globalThis.pipeline)
      pass.setBindGroup(0, device.createBindGroup({ layout: globalThis.pipeline.getBindGroupLayout(0), entries: [...data.map(make), answer].map((buffer, binding) => ({ binding, resource: { buffer } })) }))
      pass.dispatchWorkgroups(count / 64)
      pass.end()
      encoder.copyBufferToBuffer(answer, 0, read, 0, count * 16)
      device.queue.submit([encoder.finish()])
      await read.mapAsync(GPUMapMode.READ)
      return [...new Float32Array(read.getMappedRange())]
    }, { shader, count: RAYS, data: [new Uint32Array(16), t.top, new Uint32Array(t.boxes.buffer), new Uint32Array(t.rays.buffer)].map((a) => [...a]) })
    for (let i = 0; i < RAYS; i++) {
      const at = truth(t, [...t.rays.subarray(i * 8 + 4, i * 8 + 7)]), [head, shade, refl] = out.slice(i * 4, i * 4 + 3)
      rays++
      if (at < 0) continue
      met++
      if (at > SIDE * GRID[0] / 2) far++
      if (head > at + 0.05) wrong.head++
      if (Math.abs(shade - at) > 0.1) wrong.shade++
      if (Math.abs(refl - at) > 0.1) wrong.refl++
    }
  }
} finally {
  await browser.close()
  server.close()
}
// (A ray that grazes a block's edge may go either way by a rounding.)
const few = met / 5000
let failed = 0
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++ }
check(met > rays * 0.3 && far > met * 0.2, `${rays} looks in ${TOWNS} towns, ${met} meet a block, ${far} of them past the finest box`)
check(wrong.head <= few, `the eye's head start is never past what is met (${wrong.head} are)`)
check(wrong.shade <= few, `a shade ray meets it where it is (${wrong.shade} do not)`)
check(wrong.refl <= few, `a reflection meets it where it is (${wrong.refl} do not)`)
console.log(failed ? `box-edge-walk: ${failed} FAILED` : 'box-edge-walk: all checks passed')
process.exit(failed ? 1 : 0)
