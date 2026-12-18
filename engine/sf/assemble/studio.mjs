// Browser module served by game.mjs on loopback. Draw the actual workbench
// vehicle pass without booting a city, creating a player or compiling terrain.
import { createRenderPipeline } from '/page/pipeline-registry.ts'
import { createHuskView } from '/page/husk-view.ts'
import { loadWheelPack } from '/page/wheel-pack.ts'
import { createTubeLights } from '/page/tube-lights.ts'
import { buildPresetState, buildWorldTubeConfig } from '/page/workbench-lights.ts'
import { createWorkbenchKnobs } from '/page/workbench-knobs.ts'
import { camera, offscreen } from '/probe/gpu.ts'
import { colours } from '/page/march/globals.ts'
import { GLOBALS_BYTES, GLOBALS_LIGHT_SUN_F32, GLOBALS_SKY_GAIN_F32 } from '/page/march/config.ts'
import { LIGHTS_BYTES } from '/page/lights.ts'

const width = 1280, height = 720, format = 'rgba8unorm-srgb'

// An sRGB texture returns linear colour to the filter. One bilinear sample
// halfway between the four centres resolves a 2×2 footprint, including trim.
function resolvePass(device, source) {
  const texture = device.createTexture({ size: [width, height], format,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
  const view = texture.createView()
  const module = device.createShaderModule({ code: `
    @group(0) @binding(0) var src: texture_2d<f32>;
    @group(0) @binding(1) var linearSampler: sampler;
    @vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
      let p = array(vec2f(-1,-1), vec2f(-1,3), vec2f(3,-1));
      return vec4f(p[i], 0, 1);
    }
    @fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
      return textureSampleLevel(src, linearSampler, p.xy * 2 / vec2f(textureDimensions(src)), 0);
    }` })
  const pipeline = createRenderPipeline(device, { label: 'factory-resolve', layout: 'auto', vertex: { module },
    fragment: { module, targets: [{ format }] } }, { warmPhase: 'studio', allowSync: true })
  const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
    { binding: 0, resource: source }, { binding: 1, resource: device.createSampler({ minFilter: 'linear', magFilter: 'linear' }) },
  ] })
  return encoder => {
    const pass = encoder.beginRenderPass({ colorAttachments: [{ view, loadOp: 'clear', storeOp: 'store' }] })
    pass.setPipeline(pipeline)
    pass.setBindGroup(0, group)
    pass.draw(3)
    pass.end()
    const buffer = device.createBuffer({ size: width * height * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow: width * 4 }, [width, height])
    return buffer
  }
}

async function save(buffer, url) {
  const canvas = new OffscreenCanvas(width, height)
  try {
    await buffer.mapAsync(GPUMapMode.READ)
    const ctx = canvas.getContext('2d', { alpha: false })
    ctx.putImageData(new ImageData(new Uint8ClampedArray(buffer.getMappedRange()), width, height), 0, 0)
  } finally { buffer.destroy() }
  const png = await canvas.convertToBlob()
  const r = await fetch(url, { method: 'POST', body: png.slice(), credentials: 'omit', signal: AbortSignal.timeout(15000) })
  if (!r.ok) throw new Error('Failed to save review frame')
}

export async function render({ upload, wheel, size, poses, tiers }) {
  // A browser with a warm profile gets here before its GPU process is up, and the first request then answers null.
  let adapter
  for (let tries = 0; navigator.gpu && !adapter && tries < 20; tries++) {
    if (tries) await new Promise(done => setTimeout(done, 100))
    adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' })
  }
  if (!adapter) throw new Error('No WebGPU adapter for car review')
  const device = await adapter.requestDevice()
  const errors = []
  device.addEventListener('uncapturederror', e => errors.push(e.error.message))
  const check = () => { if (errors.length) throw new Error(errors.join('\n')) }
  const target = offscreen({ device, format }, [width * 2, height * 2])
  const resolve = resolvePass(device, target.color)
  const uniform = size => device.createBuffer({ size, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const globals = new Float32Array(GLOBALS_BYTES / 4), sun = [.38, .91, -.16]
  colours({ day: 1, direct: .68, low: 0, sunMaps: { s: sun }, world: { options: { surveyedWalls: true } },
    air: {}, rain: 0, fog: 0, cloud: 0, moon: { light: 0 }, roofed: 0, f: globals })
  globals.set(sun, 16)
  globals[26] = 1
  globals[GLOBALS_SKY_GAIN_F32] = 1
  const world = { globals: uniform(GLOBALS_BYTES), localLights: uniform(LIGHTS_BYTES),
    sunMap: device.createTexture({ size: [1,1,1], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING }).createView({ dimension: '2d-array' }) }
  device.queue.writeBuffer(world.globals, 0, globals)
  const lights = createTubeLights(device, format), knobs = createWorkbenchKnobs(device)
  const car = createHuskView(device, () => world, lights.buffer, format)
  const home = [32, 0, 32], centre = [32, size[1] * .45, 32]
  const state = buildPresetState('nfs-white')
  car.setDisplay(true)
  car.setAnchor([home[0], home[2]])
  const frames = {}, saving = []
  async function shoot(tier, length, [name, x, y, z, left = 0, right = 0, lamps = 0, rigYawDeg = 0]) {
    const span = Math.max(length / 100, 2.7 * size[1])
    const view = camera([x,y,z].map((v,i) => centre[i] + v * span), centre, 31)
    lights.setConfig(buildWorldTubeConfig({ ...state, rigYawDeg }, home, length / 1000))
    lights.upload(...view.eye.map(v => Math.floor(v / 64) * 64))
    const input = { width: width * 2, height: height * 2, format, view, ndcJitter: [0,0], writeVelocity: false,
      cameraCut: true, main: true, reflected: false, sun: [...sun,0],
      sunColour: globals.slice(GLOBALS_LIGHT_SUN_F32, GLOBALS_LIGHT_SUN_F32 + 4),
      ambient: globals.slice(GLOBALS_LIGHT_SUN_F32 + 4, GLOBALS_LIGHT_SUN_F32 + 8),
      clipBelowY: -1e9, tubeLights: lights.buffer, knobs: knobs.buffer, target, floorY: home[1] }
    car.setDoors(left, right)
    car.setLamps(lamps, lamps)
    const until = performance.now() + 10000
    for (;;) {
      check()
      if (!car.prepare(input)) throw new Error('No loaded car for ' + name)
      const encoder = device.createCommandEncoder()
      const pass = encoder.beginRenderPass({
        colorAttachments: [{ view: target.color, loadOp: 'clear', storeOp: 'store', clearValue: [.012,.014,.017,1] }],
        depthStencilAttachment: { view: target.depth, depthLoadOp: 'clear', depthClearValue: 0, depthStoreOp: 'store' },
      })
      car.record(pass)
      car.recordGlass(pass)
      pass.end()
      // The view starts the asynchronous wheel pipelines on first prepare.
      const buffer = car.stats().wheelsDrawn ? resolve(encoder) : null
      device.queue.submit([encoder.finish()])
      if (buffer) {
        const saved = save(buffer, upload + tier + '-' + name + '.png')
        saved.catch(() => {}) // The join below propagates every failure.
        saving.push(saved)
        return
      }
      if (performance.now() >= until) throw new Error('Wheels never appeared')
      await new Promise(requestAnimationFrame)
    }
  }
  async function run() {
    if (wheel && !await loadWheelPack(wheel, { urls: ['/page/wheels/' + wheel + '.bin'] })) throw new Error('Wheel pack unavailable')
    for (const tier of tiers) {
      const { header, bytes, uploadMs, triangles } = await car.load('/workbench/asset/husk/' + tier + '.bin')
      if (header.variant !== tier || (header.wheelId ?? null) !== (wheel ?? null) || !triangles) throw new Error('Wrong vehicle or wheels for ' + tier)
      const started = performance.now(), timings = {}
      for (const pose of poses) {
        await shoot(tier, header.lengthMm, pose)
        timings[pose[0]] = Math.round(performance.now() - started)
      }
      frames[tier] = { width, height, name: tier, bytes, triangles, uploadMs, timings }
    }
    await Promise.all(saving)
    check()
    return frames
  }
  try {
    return await Promise.race([run(), device.lost.then(info => { throw new Error('WebGPU device lost: ' + info.message) })])
  } finally { device.destroy() }
}
