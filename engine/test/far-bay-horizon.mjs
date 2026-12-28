// #762. The default checks the shipped mesh and shader without a browser.
// --gpu reads the SF frame and far depth over unobstructed open Bay water at noon, night, and fog.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { arg, chrome, has, here, turn } from './kit.mjs'

// Positioned over the central Bay north of Treasure Island/Bay Bridge so all 5 bearings cross pure sea
// across the level-box handover (~4.0–4.7 km) before meeting the East Bay foothills (~12.5 km).
const CAMERA = { x: 52600, y: 400, z: 61500, yaw: 53, pitch: -5, fov: 22 }
const GRID = '8,8,8', LEVELS = '8', WIDTH = 1280, HEIGHT = 720
const radians = (n) => n * Math.PI / 180
const yaws = [51, 52, 53, 54, 55]
const waterNear = 2250, waterFar = 6800, farOnly = 4900
// Sample horizon sky just above the East Bay ridge crest (~-0.24°), not high zenith sky (+2.5°) whose luma can match hazy hills.
const landPitch = -1.35, skyPitch = 0.25
const SCENARIOS = [
  { time: 'noon', hour: 12, fog: 0 },
  { time: 'night', hour: 0, fog: 0 },
  { time: 'fog', hour: 12, fog: 0.55 },
]

// Runs in the page: Playwright sends only this function's source, so it can use nothing else from this module.
function standAt({ x, y, z, yaw, pitch, fov }) {
  const radians = (n) => n * Math.PI / 180
  const e = globalThis.engine
  e.me?.walk(false)
  Object.assign(e.pose, { x, y, z, yaw: radians(yaw), pitch: radians(pitch) })
  e.fov = fov
  e.scale = 1
}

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
  // Rebuild the page callback from its source, outside this module's scope, as the browser gets it.
  const engine = { pose: {} }
  new Function('globalThis', 'camera', `(${standAt})(camera)`)({ engine }, CAMERA)
  assert.deepEqual(engine.pose, { x: CAMERA.x, y: CAMERA.y, z: CAMERA.z, yaw: radians(CAMERA.yaw), pitch: radians(CAMERA.pitch) }, 'the --gpu camera callback stands on its own')
  const { bayHorizonMesh, FAR_WGSL } = await import('../page/far.ts')
  const mesh = bayHorizonMesh()
  assert.equal(mesh.indices.byteLength % 4, 0, 'index upload is aligned')
  assert.ok(mesh.indices.subarray(0, mesh.indexCount).every((i) => i * 6 < mesh.verts.length), 'all indices address vertex data')
  // Under a tile of the city's own ground it lies deep, corners and all, and beside one it is as it was (#2580).
  const city = new Set(['96_141', '96_142', '97_141', '97_142']), under = bayHorizonMesh(city)
  assert.equal(under.indexCount, mesh.indexCount, 'the backdrop still stands in for a tile that is not in yet')
  let sunk = 0
  for (let i = 3; i < mesh.indexCount; i++) {
    const [was, is] = [mesh, under].map((m) => m.verts.subarray(m.indices[i] * 6, m.indices[i] * 6 + 3))
    assert.deepEqual([is[0], is[2]], [was[0], was[2]])
    const quad = 3 + Math.floor((i - 3) / 6) * 6, corner = mesh.verts.subarray(mesh.indices[quad] * 6, mesh.indices[quad] * 6 + 3)
    const mine = city.has(`${(corner[0] + mesh.origin[0]) / 5000}_${(corner[2] + mesh.origin[1]) / 5000}`)
    if (!mine) { assert.equal(is[1], was[1]); continue }
    sunk++
    assert.ok(was[1] <= 0 ? is[1] === was[1] : Math.abs(is[1] - Math.max(was[1] - 1000, 1)) < 0.01, `a corner at ${was[1]} lies at ${is[1]}`)
  }
  assert.equal(sunk, 4 * 6, 'the four tiles of the city')
  let waterRays = 0
  for (const yaw of yaws) {
    for (let r = waterNear; r <= waterFar; r += 250) {
      const pitch = -Math.atan(CAMERA.y / r) * 180 / Math.PI
      assert.ok(meshHit(mesh, yaw, pitch) > Math.hypot(CAMERA.y, r), `open Bay before the East Bay shore, bearing ${yaw} at ${r} m`)
      waterRays++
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
  console.log(`Bay horizon: ${yaws.length} bearings, ${waterRays} open-water rays, ${yaws.length} foothill hits, ${yaws.length} sky rays`)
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
      arrival: '0', first: '0', rest: '0', roll: '0', boards: '0', street: '0', people: '0',
      sound: '0', music: '0', fog: '0', rain: '0', clouds: '0',
      tier: 'desktop', quality: 'med', taa: '0', scale: '1', grid: GRID, levels: LEVELS,
      look: `${CAMERA.yaw},${CAMERA.pitch}`, fov: String(CAMERA.fov), hour: '12',
    })
    await page.goto(`${site.url}/sf/index.html?${params}`)
    await page.waitForFunction(
      () => document.documentElement?.dataset?.failed === '1'
        || (globalThis.engine?.seen?.whole > 0
          && globalThis.engine?.world?.stats
          && globalThis.engine?.realmControls
          && !document.getElementById('loading')
          && !document.getElementById('arrival-veil')),
      null,
      { timeout: 300_000 },
    )
    if (await page.evaluate(() => document.documentElement.dataset.failed === '1')) {
      throw new Error(`SF realm failed to boot: ${await page.evaluate(() => document.body.innerText.trim().replace(/\s+/g, ' ').slice(0, 300))}`)
    }
    // With `?first=0&boards=0` on desktop, Tier 2 mounts `#realm .sky` (Settings) open by default, setting `engine.menuPaused`.
    // Fold Settings before hiding HUD/crosshair overlays and positioning the camera.
    for (let attempt = 0; attempt < 6; attempt++) {
      const state = await page.evaluate(() => {
        const sky = document.querySelector('#realm-sky, #realm .sky')
        const skyOpen = Boolean(sky && !sky.hasAttribute('hidden') && getComputedStyle(sky).display !== 'none')
        return { paused: Boolean(globalThis.engine?.menuPaused), skyOpen }
      })
      if (!state.paused && !state.skyOpen) break
      if (state.skyOpen) {
        await page.evaluate(() => {
          const fold = document.querySelector('#realm .fold')
          if (fold instanceof HTMLElement) fold.click()
        })
      } else {
        await page.keyboard.press('Escape').catch(() => {})
      }
      await page.waitForTimeout(200)
    }
    if (await page.evaluate(() => Boolean(globalThis.engine?.menuPaused))) {
      throw new Error('engine.menuPaused remained true after dismissing settings/menu')
    }
    await page.addStyleTag({ content: 'body > :not(canvas) { visibility: hidden !important; }' })
    await page.evaluate(standAt, CAMERA)
    await page.waitForFunction(() => {
      const e = globalThis.engine, s = e.world.stats
      return !e.settling && s.wanted === 0 && s.stale === 0 && s.made > 0 && e.far.whole
    }, null, { timeout: 120_000 })
    for (const { time, hour, fog } of SCENARIOS) {
      await page.evaluate(({ h, f }) => {
        const e = globalThis.engine
        e.realmControls?.sky?.set?.(f > 0 ? 'fog' : 'clear')
        e.hour = h
        e.fog = f
        if (e.march) {
          e.march.fog = f
          e.march.front = 1e9
        }
        e.froxelFog?.reset?.()
        e.skyLut?.invalidate?.()
        e.envProbe?.invalidate?.()
      }, { h: hour, f: fog })
      await page.waitForFunction(({ h, f }) => {
        const e = globalThis.engine
        const dayOk = h === 12 ? e.march.day > 0.95 : e.march.day < 0.05
        const fogOk = Math.abs(e.march.fog - f) < 0.02 && Math.abs(e.fog - f) < 0.02
        const froxelOk = f === 0 || !e.froxelFog?.enabled || Boolean(e.froxelFog.active)
        const giOk = !e.gi?.enabled || Boolean(e.gi.active)
        return dayOk && fogOk && froxelOk && giOk
      }, { h: hour, f: fog }, { timeout: 60_000 })
      await page.evaluate(() => new Promise((done) => {
        let left = 16
        const tick = () => (--left <= 0 ? done() : requestAnimationFrame(tick))
        requestAnimationFrame(tick)
      }))
      const camera = await page.evaluate(() => globalThis.engine.view())
      assert.deepEqual(camera.eye.map(Math.round), [CAMERA.x * 10, CAMERA.y * 10, CAMERA.z * 10], 'exact Bay camera eye')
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
      const png = await page.screenshot({ path: join(shots, `bay-${time}.png`), timeout: 120_000 })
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
        const landRgb = rgbAt(land), skyRgb = rgbAt(sky)
        const landLuma = luma(landRgb), skyLuma = luma(skyRgb)
        if (time === 'noon') {
          assert.ok(Math.abs(skyLuma - landLuma) >= 5, `${time}: hills visible against the sky at ${land} (land=${landLuma.toFixed(1)}, sky=${skyLuma.toFixed(1)})`)
        } else if (time === 'night') {
          assert.ok(landRgb[0] <= landRgb[2] + 6, `${time}: warm band on the hills at ${land}: ${landRgb}`)
          assert.ok(landLuma <= skyLuma + 2 && skyLuma < 90, `${time}: midnight hills silhouette under night sky at ${land} (land=${landLuma.toFixed(1)}, sky=${skyLuma.toFixed(1)})`)
        } else {
          assert.ok(landRgb[0] <= landRgb[2] + 12, `${time}: warm band on the fogged hills at ${land}: ${landRgb}`)
          assert.ok(landLuma >= 25 && skyLuma >= 25, `${time}: lit daytime fog horizon at ${land} (land=${landLuma.toFixed(1)}, sky=${skyLuma.toFixed(1)})`)
        }
      }
      console.log(`${time}: ${yaws.length} continuous water columns, foothills above the shore and sky above the ridge`)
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
