// Run real walks through the production WGSL. Give the same hit and ray to
// a fixed window, a moving one, and the moving one after an origin change.
// node engine/sf/sidewalk-motion.mjs --dist engine/dist-sf --out motion.json
import { writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { ASPHALT_LOOK_WGSL } from '../page/asphalt-look.ts'
import { MARKS } from '../page/marks.ts'
import { ROAD_MARKINGS } from '../page/road-markings.ts'
import { SIDEWALKS } from '../page/sidewalks.ts'
import { launchChrome, turn } from '../test/kit.mjs'
import { read, stats } from './sidewalk-audit.mjs'
import { digest, sites, streetCore } from './street-core.mjs'

function shaderPart(code, name) {
  const first = code.indexOf('fn ' + name + '(')
  if (first < 0) throw Error('Missing shader function ' + name)
  let i = code.indexOf('{', first), open = 1
  while (open && ++i < code.length) open += Number(code[i] === '{') - Number(code[i] === '}')
  if (open) throw Error('Unclosed function ' + name)
  return code.slice(first, i + 1)
}
const code = /* wgsl */ `
struct Scene { fog: vec4f, fogTint: vec4f, sun: vec3f, pixel: f32 }
var<private> g: Scene;
const ROAD_UNIT = 1.0;
struct Probe { point: vec2f, origin: vec2f, ray: vec4f, normal: vec4f }
struct Result { coordinates: vec4f, colour: vec4f, normal: vec4f }
@group(0) @binding(0) var<storage, read> marks: array<u32>;
@group(0) @binding(1) var<storage, read> probes: array<Probe>;
@group(0) @binding(2) var<storage, read_write> readings: array<Result>;
${shaderPart(MARKS, 'markBand')}
${shaderPart(MARKS, 'markHash')}
${shaderPart(ROAD_MARKINGS, 'markField')}
${shaderPart(ASPHALT_LOOK_WGSL, 'asphHash')}
${shaderPart(ASPHALT_LOOK_WGSL, 'asphStone')}
${SIDEWALKS}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= arrayLength(&probes)) { return; }
  let s = probes[id.x];
  g.fog.w = s.origin.x;
  g.fogTint.a = s.origin.y;
  g.sun = normalize(vec3f(-0.5, 1.0, 0.25));
  g.pixel = 1.1127 / 1000.0;
  let dir = s.ray.xyz;
  let t = s.ray.w;
  let w = walkAt(vec2i(s.origin), s.point);
  let eye = vec3f(s.point.x, 0.0, s.point.y) - t * dir;
  let a = sidewalkLook(vec3f(0.22), eye, dir, t, s.normal.xyz, 1.0, false);
  readings[id.x] = Result(vec4f(w.station, w.d, w.width, w.joint),
    vec4f(a.colour, a.rough), vec4f(a.normal, w.pad));
}`

async function prepare(page) {
  const url = 'http://127.0.0.1/walk-motion'
  await page.route(url, r => r.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Street material</title>' }))
  await page.goto(url)
  return page.evaluate(async code => {
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' })
    if (!adapter || adapter.info.isFallbackAdapter) throw Error('A hardware WebGPU adapter is required')
    const device = await adapter.requestDevice()
    const module = device.createShaderModule({ code })
    const errors = (await module.getCompilationInfo()).messages.filter(m => m.type === 'error')
    if (errors.length) throw Error(errors.map(m => m.lineNum + ' ' + m.message).join('\n'))
    const pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main' } })
    globalThis.sample = async batch => {
      const { STORAGE, COPY_SRC, COPY_DST, MAP_READ } = GPUBufferUsage
      const uploads = batch.map(s => Uint8Array.from(atob(s), c => c.charCodeAt(0)))
      const size = uploads[1].byteLength
      const buffers = uploads.map(data => {
        const buffer = device.createBuffer({ size: data.byteLength, usage: STORAGE | COPY_DST })
        device.queue.writeBuffer(buffer, 0, data)
        return buffer
      })
      const target = device.createBuffer({ size, usage: STORAGE | COPY_SRC })
      const read = device.createBuffer({ size, usage: MAP_READ | COPY_DST })
      const entries = [...buffers, target].map((buffer, binding) => ({ binding, resource: { buffer } }))
      const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass()
      pass.setPipeline(pipeline)
      pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries }))
      pass.dispatchWorkgroups(Math.ceil(size / 48 / 64))
      pass.end()
      encoder.copyBufferToBuffer(target, 0, read, 0, size)
      device.queue.submit([encoder.finish()])
      await read.mapAsync(GPUMapMode.READ)
      const data = new Uint8Array(read.getMappedRange())
      let text = ''
      for (let i = 0; i < size; i += 0x4000) text += String.fromCharCode(...data.subarray(i, i + 0x4000))
      for (const b of [...buffers, target, read]) b.destroy()
      return btoa(text)
    }
    return [adapter.info.vendor, adapter.info.architecture]
  }, code)
}

async function sample(page, window, probes) {
  if (!window.length || !probes.length) throw Error('Empty motion probe')
  const marks = new Uint32Array(window.length + 8)
  marks[2] = 1
  marks[6] = 8
  new Float32Array(marks.buffer, 32).set(window)
  const batch = [marks, new Float32Array(probes)].map(a => Buffer.from(a.buffer).toString('base64'))
  const text = await page.evaluate(batch => globalThis.sample(batch), batch)
  const data = Buffer.from(text, 'base64')
  if (data.length !== probes.length * 4) throw Error('Incomplete GPU readback')
  return new Float32Array(data.buffer, data.byteOffset, probes.length)
}

// Exercise a full-speed view and a walking view over the same 40 m. Targets
// include the cap, the service row, joints and the inside of the walk.
// Centre the test on the captured section and include both ends of it.
const snap = x => Math.floor(x / 64) * 64
const round = x => Math.round(x * 256) / 256
function path(core, { name, bank: [x, z, u, v] }, speed) {
  core.area(x, z, 900)
  const fixed = core.windowAt(x, z)
  const batches = []
  const counts = { frames: 0, windows: 0, origins: 0, occluded: 0 }
  let ox, oz, wx, wz, batch
  for (let frame = 0; frame <= Math.floor(2400 / speed); frame++) {
    const s = frame * speed / 6 - 200
    const seat = speed > 5 ? -21 : 12
    const a = x + s * u - seat * v, b = z + s * v + seat * u
    if (!batch || Math.max(Math.abs(a - wx), Math.abs(b - wz)) > 100) {
      wx = Math.floor(a)
      wz = Math.floor(b)
      batch = { data: [], moving: [], points: [], packet: core.windowAt(wx, wz) }
      batches.push(batch)
      counts.windows++
    }
    if (ox !== snap(a) || oz !== snap(b)) {
      ox = snap(a)
      oz = snap(b)
      counts.origins++
    }
    counts.frames++
    for (const [along, d] of [[8, 0.95], [21, 6.3], [49, 13.5], [120, 2.1], [240, 9.5]]) {
      const px = round(x + (s + along) * u - d * v), pz = round(z + (s + along) * v + d * u)
      const q = read(core.api, px, pz)
      if (!q.walk || q.h === undefined) { counts.occluded++; continue }
      const elevation = (i, j) => read(core.api, px + i, pz + j).h ?? q.h
      const grade = (elevation(u, v) - elevation(-u, -v)) / 2
      const dx = px - a, dz = pz - b, dy = along * grade - (speed > 5 ? 13 : 16)
      const t = Math.hypot(dx, dy, dz)
      const n = Math.hypot(1, grade)
      const ray = [dx / t, dy / t, dz / t, t, -u * grade / n, 1 / n, -v * grade / n, 0]
      batch.data.push(px - snap(x), pz - snap(z), snap(x), snap(z), ...ray)
      batch.moving.push(px - ox, pz - oz, ox, oz, ...ray)
      batch.points.push({ name, speed, frame, along, px, pz })
    }
  }
  return { counts, fixed, batches }
}

export async function motion(dist, selected = sites) {
  const core = streetCore(dist)
  if (!selected.length) throw Error('No motion routes')
  const release = await turn({ maxMs: 240_000 })
  let browser
  try {
    browser = await launchChrome()
    const page = await browser.newPage()
    const adapter = await prepare(page)
    const routes = [], errors = {}, worst = {}
    function record(key, value, point) {
      if (!Number.isFinite(value)) throw Error('Invalid GPU output')
      ;(errors[key] ??= []).push(value)
      if (!worst[key] || value > worst[key].value) worst[key] = { ...point, value }
    }
    let total = 0, shaded = 0, cap = 0, slab = 0, joint = 0
    for (const site of selected) for (const speed of [1.5, 13]) {
      const { counts, fixed, batches } = path(core, site, speed)
      let points = 0
      for (const { packet, data, moving, points: coords } of batches) {
        if (!coords.length) continue
        const a = await sample(page, fixed, data), b = await sample(page, packet, data), c = await sample(page, packet, moving)
        for (let i = 0; i < a.length; i += 12) {
          const p = coords[i / 12]
          const max = (a, b, j, k) => {
            let v = 0
            for (; j < k; j++) v = Math.max(v, Math.abs(a[i + j] - b[i + j]))
            return v
          }
          record('windowMm', max(a, b, 0, 3) * 100, p)
          record('mitreMm', Math.abs(a[i + 3] - b[i + 3]) * 100, p)
          record('padMm', Math.abs(Math.sqrt(a[i + 11]) - Math.sqrt(b[i + 11])) * 100, p)
          record('originMm', max(b, c, 0, 4) * 100, p)
          record('windowColour', max(a, b, 4, 7), p)
          record('originColour', max(b, c, 4, 7), p)
          record('roughness', Math.abs(a[i + 7] - c[i + 7]), p)
          record('normal', max(a, c, 8, 11), p)
          if (a[i + 7] > 0 && a[i + 9] > 0.5) {
            shaded++
            if (a[i + 1] <= 1.85) cap++
            else slab++
            if (Math.abs(a[i] - 15 * Math.round(a[i] / 15)) < 0.1) joint++
          }
          points++
        }
      }
      routes.push({ name: site.name, speed, ...counts, points })
      total += points
    }
    if (routes.some(r => r.points < 32 || r.windows < 3 || r.origins < 4)) throw Error('Incomplete trajectories')
    if (shaded < total / 2 || !cap || !slab || !joint) throw Error('No credible material readback')
    return { identity: core.identity, shader: digest(code), adapter, routes, total, shaded, cap, slab, joint, worst,
      distributions: Object.fromEntries(Object.entries(errors).map(([k, v]) => [k, stats(v)])) }
  } finally {
    await browser?.close()
    release()
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { dist: { type: 'string' }, out: { type: 'string' }, only: { type: 'string', default: '.' } } })
  if (!values.dist || !values.out) throw Error('Supply --dist and --out')
  const result = await motion(values.dist, sites.filter(s => new RegExp(values.only).test(s.name)))
  writeFileSync(values.out, JSON.stringify(result, null, 2) + '\n')
  console.table(result.distributions)
  console.log(result.worst)
}
