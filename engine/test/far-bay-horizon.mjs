// #762. The default checks the shipped mesh and shader without a browser.
// --gpu reads the SF frame and far depth at the same downtown camera at noon and night.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { arg, chrome, has, here, turn } from './kit.mjs'

const CAMERA = { x: 53200, y: 400, z: 66600, yaw: 70, pitch: -5, fov: 22 }
const GRID = '8,8,8', LEVELS = '8', WIDTH = 1280, HEIGHT = 720
const radians = (n) => n * Math.PI / 180
const yaws = [68, 69, 70, 71, 72]
const waterNear = 2250, waterFar = 6250, farOnly = 4100
const landPitch = -1.35, skyPitch = 2.5

function rayAt(yaw, pitch) {
  const az = radians(yaw), el = radians(pitch)
  return [Math.sin(az) * Math.cos(el), Math.sin(el), -Math.cos(az) * Math.cos(el)]
}

function meshHit(mesh, yaw, pitch) {
  const rd = rayAt(yaw, pitch)
  const eye = [CAMERA.x * 10 - mesh.origin[0], CAMERA.y * 10, CAMERA.z * 10 - mesh.origin[1]]
  const { verts, indices, indexCount } = mesh
  let depth = Infinity
  // Intersect the exact triangles put in the GPU buffer. Water's clip-space triangle is first.
  for (let i = 3; i < indexCount; i += 3) {
    const a = indices[i] * 6, b = indices[i + 1] * 6, c = indices[i + 2] * 6
    const ab = [0, 1, 2].map((j) => verts[b + j] - verts[a + j])
    const ac = [0, 1, 2].map((j) => verts[c + j] - verts[a + j])
    const cross = (u, v) => [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]]
    const dot = (u, v) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2]
    const p = cross(rd, ac), det = dot(ab, p)
    if (Math.abs(det) < 1e-6) continue
    const t = eye.map((v, j) => v - verts[a + j]), u = dot(t, p) / det
    if (u < 0 || u > 1) continue
    const q = cross(t, ab), v = dot(rd, q) / det
    if (v < 0 || u + v > 1) continue
    const d = dot(ac, q) / det
    if (d > 0 && eye[1] + d * rd[1] > 0) depth = Math.min(depth, d / 10)
  }
  return depth
}

async function headless() {
  const { bayHorizonMesh, FAR_WGSL } = await import('../page/far.ts')
  const mesh = bayHorizonMesh()
  assert.equal(mesh.indices.byteLength % 4, 0, 'index upload is aligned')
  assert.ok(mesh.indices.subarray(0, mesh.indexCount).every((i) => i * 6 < mesh.verts.length), 'all indices address vertex data')
  for (const yaw of yaws) {
    for (let r = waterNear; r <= waterFar; r += 250) {
      const pitch = -Math.atan(CAMERA.y / r) * 180 / Math.PI
      assert.ok(meshHit(mesh, yaw, pitch) > Math.hypot(CAMERA.y, r), `open Bay before the East Bay shore, bearing ${yaw} at ${r} m`)
    }
    const shore = meshHit(mesh, yaw, landPitch)
    assert.ok(shore >= 8500 && shore <= 19000, `East Bay foothills behind open water at bearing ${yaw}: ${shore} m`)
    assert.equal(meshHit(mesh, yaw, skyPitch), Infinity, `visible sky above the East Bay ridge at bearing ${yaw}`)
  }
  const horizon = FAR_WGSL.slice(FAR_WGSL.indexOf('fn horizon('), FAR_WGSL.indexOf('@fragment fn fsHorizon('))
  assert.match(horizon, /g\.fog\.x > 0\.0\)[^}]*inFog\(/, 'the horizon takes the weather fog the far faces take')
  // Compile the real interpolated shader when a static validator is available.
  const naga = arg('naga', null)
  if (naga) {
    const result = spawnSync(naga, ['--stdin-file-path', 'far.wgsl'], { input: FAR_WGSL, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr || result.error?.message)
    console.log(result.stdout.trim())
  }
  console.log('Bay horizon: 5 bearings, 85 open-water rays, 5 foothill hits, 5 sky rays')
}

async function gpu() {
  const dist = resolve(here, arg('dist', 'dist-sf'))
  const shots = resolve(arg('shots', join(homedir(), '.village', 'engine', 'sf', 'bay-horizon')))
  assert.ok(existsSync(join(dist, 'sf/index.html')), `Build this revision of SF and pass its folder with --dist (looked at ${dist})`)
  const { plain } = await import('../player/serve.mjs')
  const { pixelsIn } = await import('./sf-towers.mjs')
  mkdirSync(shots, { recursive: true })
  const give = await turn()
  let site, browser
  try {
    site = await plain(dist, '127.0.0.1')
    browser = await chrome()
    const page = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT }, deviceScaleFactor: 1 })
    const errors = []
    page.on('pageerror', (error) => errors.push(error.message))
    page.on('console', (message) => {
      if (message.type() === 'error' && /WGSL|GPUPipeline|pipeline failed|invalid shader|validation/i.test(message.text())) errors.push(message.text())
    })
    const params = new URLSearchParams({
      arrival: '0', first: '0', rest: '0', roll: '0', fog: '0', rain: '0', clouds: '0',
      tier: 'desktop', quality: 'med', taa: '0', scale: '1', grid: GRID, levels: LEVELS,
      look: `${CAMERA.yaw},${CAMERA.pitch}`, fov: String(CAMERA.fov), hour: '12',
    })
    await page.goto(`${site.url}/sf/index.html?${params}`)
    await page.waitForFunction(() => globalThis.engine?.seen?.whole > 0, null, { timeout: 180_000 })
    await page.evaluate(({ x, y, z }) => {
      const e = globalThis.engine
      e.me?.walk(false)
      Object.assign(e.pose, { x, y, z })
      e.scale = 1
    }, CAMERA)
    await page.waitForFunction(() => {
      const e = globalThis.engine, s = e.world.stats
      return s.wanted === 0 && s.stale === 0 && e.far.whole
    }, null, { timeout: 120_000 })
    const canvas = page.locator('canvas').first()
    for (const [time, hour] of [['noon', 12], ['night', 0]]) {
      await page.evaluate((h) => { globalThis.engine.hour = h }, hour)
      await page.waitForFunction((h) => {
        const e = globalThis.engine
        return h === 12 ? e.march.day > 0.95 : e.march.day < 0.05
      }, hour)
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
      const camera = await page.evaluate(() => globalThis.engine.view())
      assert.deepEqual(camera.eye.map(Math.round), [CAMERA.x * 10, CAMERA.y * 10, CAMERA.z * 10], 'exact downtown eye')
      const dot = (a, b) => a.reduce((sum, x, i) => sum + x * b[i], 0)
      const point = (yaw, pitch) => {
        const ray = rayAt(yaw, pitch), forward = dot(ray, camera.forward)
        return [
          (1 + dot(ray, camera.right) / (forward * camera.tanHalf * WIDTH / HEIGHT)) * WIDTH / 2,
          (1 - dot(ray, camera.up) / (forward * camera.tanHalf)) * HEIGHT / 2,
        ].map(Math.floor)
      }
      const seaDepth = ([x, y]) => {
        const dx = ((2 * x + 1) / WIDTH - 1) * camera.tanHalf * WIDTH / HEIGHT
        const dy = (1 - (2 * y + 1) / HEIGHT) * camera.tanHalf
        // Unnormalized ray has a forward projection of one, as the depth buffer does.
        return -(camera.forward[1] + dx * camera.right[1] + dy * camera.up[1]) / camera.eye[1]
      }
      const bands = yaws.map((yaw) => {
        const at = (r) => point(yaw, -Math.atan(CAMERA.y / r) * 180 / Math.PI)
        const [x0, start] = at(waterFar), [x1, end] = at(waterNear)
        const water = Array.from({ length: end - start + 1 }, (_, i) => [Math.round(x0 + (x1 - x0) * i / (end - start)), start + i])
        return { water, farEnd: at(farOnly)[1], land: point(yaw, landPitch), sky: point(yaw, skyPitch) }
      })
      const points = bands.flatMap(({ water, farEnd, land, sky }) => [...water.filter((p) => p[1] <= farEnd), land, sky])
      const depths = await page.evaluate(async ({ points, width, height }) => {
        const { gpu: { device }, far } = globalThis.engine
        const samples = new Uint32Array(points.flat())
        const input = device.createBuffer({ size: samples.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
        const bytes = points.length * 4
        const output = device.createBuffer({ size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
        const read = device.createBuffer({ size: bytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
        try {
          device.queue.writeBuffer(input, 0, samples)
          const module = device.createShaderModule({ code: `
            @group(0) @binding(0) var depth: texture_depth_2d;
            @group(0) @binding(1) var<storage, read> coords: array<vec2u>;
            @group(0) @binding(2) var<storage, read_write> values: array<f32>;
            @compute @workgroup_size(32) fn main(@builtin(global_invocation_id) id: vec3u) {
              if (id.x >= arrayLength(&values)) { return; }
              if (any(textureDimensions(depth) < vec2u(${width}, ${height}))) { values[id.x] = -1.0; return; }
              values[id.x] = textureLoad(depth, vec2i(coords[id.x]), 0);
            }
          ` })
          const pipe = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main' } })
          const bind = device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [
            { binding: 0, resource: far.depth }, { binding: 1, resource: { buffer: input } }, { binding: 2, resource: { buffer: output } },
          ] })
          const command = device.createCommandEncoder(), pass = command.beginComputePass()
          pass.setPipeline(pipe); pass.setBindGroup(0, bind); pass.dispatchWorkgroups(Math.ceil(points.length / 32)); pass.end()
          command.copyBufferToBuffer(output, 0, read, 0, bytes)
          device.queue.submit([command.finish()])
          await read.mapAsync(GPUMapMode.READ)
          return Array.from(new Float32Array(read.getMappedRange()))
        } finally { read.destroy(); output.destroy(); input.destroy() }
      }, { points, width: WIDTH, height: HEIGHT })
      const png = await canvas.screenshot({ path: join(shots, `bay-${time}.png`) })
      const frame = pixelsIn(page, png)
      assert.deepEqual([frame.w, frame.h], [WIDTH, HEIGHT], 'expected full-size frame')
      const rgbAt = ([x, y]) => frame.data.subarray((y * WIDTH + x) * 4, (y * WIDTH + x) * 4 + 3)
      const luma = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b
      let sample = 0
      for (const { water, farEnd, land, sky } of bands) {
        for (const [i, p] of water.entries()) {
          const [r, , b] = rgbAt(p)
          assert.ok(r <= b + 6, `${time}: warm band on the water at ${p}: ${rgbAt(p)}`)
          if (i) assert.ok(Math.abs(luma(rgbAt(p)) - luma(rgbAt(water[i - 1]))) <= 32, `${time}: discontinuity on the water at ${p}`)
          if (p[1] > farEnd) continue
          const got = depths[sample++], want = seaDepth(p)
          assert.ok(Math.abs(got / want - 1) < 0.003, `${time}: missing sea plane beyond the boxes at ${p}: ${got}, expected ${want}`)
        }
        const landDepth = depths[sample++]
        assert.ok(landDepth > seaDepth(land) * 1.15 && 1 / (10 * landDepth) > 8000, `${time}: East Bay terrain must rise in front of the sea at ${land}`)
        assert.equal(depths[sample++], 0, `${time}: open sky above the ridge at ${sky}`)
        assert.ok(Math.abs(luma(rgbAt(sky)) - luma(rgbAt(land))) >= 5, `${time}: hills visible against the sky at ${land}`)
      }
      console.log(`${time}: 5 continuous water columns, foothills above the shore and sky above the ridge`)
    }
    assert.deepEqual(errors, [], 'no renderer errors')
  } finally {
    await browser?.close()
    site?.stop()
    give()
  }
}

if (has('gpu')) await gpu()
else await headless()
