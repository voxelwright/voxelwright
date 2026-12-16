// Read the unsharpened HDR resolve itself (#1844). Alpha carries its confidence. The camera crosses a
// 64-cell anchor at city coordinates. A second run changes the occluder, not the camera or the vectors.
// The pan has exact world-space velocities and a 64-sample reference independent of the temporal filter.
//   node engine/test/tsr-motion.mjs [--capture <directory>]
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { arg, start } from './kit.mjs'

const { url, page: open, check, failures, finish } = await start()
const capture = arg('capture', null)
try {
  const page = await open({ size: [640, 360], dpr: 1 })
  await page.route('**/tsr-motion', r => r.fulfill({ contentType: 'text/html', body: '<!doctype html><title>TSR motion</title>' }))
  await page.goto(`${url}/tsr-motion`)
  const report = await page.evaluate(async capture => {
    const { openGpu, shader, camera } = await import('/probe/gpu.ts')
    const { createTaa, upscaleJitter } = await import('/page/taa.ts')
    const gpu = await openGpu()
    const { device } = gpu
    device.pushErrorScope('validation')
    const W = 320, H = 160, size = [W, H]
    const tex = format => device.createTexture({
      format, size, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    })
    const color = tex('rgba16float'), velocity = tex('rg16float'), depth = tex('depth32float'), ref = tex('rgba16float')
    const uniform = device.createBuffer({ size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const module = await shader(device, 'tsr-motion-test', /* wgsl */ `
struct Scene {
  size: vec2f, jitter: vec2f,
  mode: f32, z: f32, prevZ: f32, gain: f32,
  offset: vec2f, stepPx: vec2f,
}
@group(0) @binding(0) var<uniform> u: Scene;
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(vec2f(f32((i << 1u) & 2u), f32(i & 2u)) * 2.0 - 1.0, 0.5, 1.0);
}
const OUTPUT = vec2f(320, 160);
fn wires(p: vec2f) -> vec3f {
  // Sunlit cables, dark mullions, and pairs of fine horizontal dividers.
  let h = abs(fract((p.y + p.x * 0.13) / 11.0) - 0.5) * 11.0;
  let v = abs(fract((p.x - p.y * 0.28) / 17.0) - 0.5) * 17.0;
  let a = select(vec3f(0.18, 0.24, 0.31), vec3f(0.95, 0.91, 0.80), h < 0.47 || abs(h - 2.3) < 0.31);
  return select(a, vec3f(0.035, 0.045, 0.06), v < 0.55) * u.gain;
}
struct Pixel { @location(0) color: vec4f, @location(1) velocity: vec2f, @builtin(frag_depth) depth: f32 }
@fragment fn scene(@builtin(position) pixel: vec4f) -> Pixel {
  let uv = (pixel.xy + u.jitter) / u.size;
  var vel = (uv - 0.5) * (u.z / u.prevZ - 1.0);
  var z = u.z;
  var col = vec3f(0.32);
  if (u.mode == 1.0) { vel = vec2f(0.0); } // moving at exactly the speed of the camera
  if (u.mode == 2.0 && floor(pixel.x) == 160.0) {
    z = 2.0;
    vel = vec2f(2.0);
    col = vec3f(1.0);
  }
  if (u.mode == 3.0) {
    col = wires(uv * OUTPUT + u.offset);
    vel = u.stepPx / OUTPUT;
  }
  if (u.mode == 4.0) {
    // A high-contrast texture stays detailed as a light switches off. The old radiance still lies
    // within the new local bounds on many pixels so a max/min or variance clip alone will ghost.
    col = vec3f(select(0.18, 0.72, i32(pixel.x + pixel.y) % 2 == 0) * u.gain);
  }
  return Pixel(vec4f(col, 1.0), vel, 1.0 / z);
}
@fragment fn reference(@builtin(position) pixel: vec4f) -> @location(0) vec4f {
  var sum = vec3f(0.0);
  for (var y = 0; y < 8; y++) {
    for (var x = 0; x < 8; x++) {
      sum += wires(floor(pixel.xy) + (vec2f(f32(x), f32(y)) + 0.5) / 8.0 + u.offset);
    }
  }
  return vec4f(sum / 64.0, 1.0);
}`)
    const layout = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: {} }] })
    const bind = device.createBindGroup({ layout, entries: [{ binding: 0, resource: { buffer: uniform } }] })
    const pipeline = reference => device.createRenderPipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }), vertex: { module, entryPoint: 'vs' },
      fragment: { module, entryPoint: reference ? 'reference' : 'scene', targets: (reference ? [ref] : [color, velocity]).map(t => ({ format: t.format })) },
      depthStencil: reference ? undefined : { format: depth.format, depthWriteEnabled: true, depthCompare: 'always' },
    })
    const draw = await pipeline(false), drawRef = await pipeline(true)
    const read = device.createBuffer({ size: W * H * 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
    const input = { color: color.createView(), velocity: velocity.createView(), depth: depth.createView(), allocSize: size, outputSize: size, sharpness: 0 }
    const view = z => camera([516000.03, 13.12, 663998.01 + z], [516000.03, 13.12, 663998.01], 70)
    const render = async (taa, frame, { z = 30, prevZ = z, delta = prevZ - z, mode = 0, gain = 1, scale = 1,
      jitter = [0, 0], step = [0, 0], reference = false, pixels = true } = {}) => {
      const renderSize = size.map(s => Math.round(s * scale))
      device.queue.writeBuffer(uniform, 0, new Float32Array([...renderSize, ...jitter, mode, z, prevZ, gain, step[0] * frame, step[1] * frame, ...step]))
      const enc = device.createCommandEncoder()
      const scene = isRef => {
        const pass = enc.beginRenderPass({
          colorAttachments: (isRef ? [ref] : [color, velocity]).map(t => ({ view: t.createView(), loadOp: 'clear', storeOp: 'store' })),
          depthStencilAttachment: isRef ? undefined : { view: input.depth, depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store' },
        })
        pass.setPipeline(isRef ? drawRef : draw)
        pass.setBindGroup(0, bind)
        if (!isRef) pass.setViewport(0, 0, ...renderSize, 0, 1)
        pass.draw(3)
        pass.end()
      }
      scene(false)
      if (reference) scene(true)
      taa.resolve(enc, { ...input, renderSize, jitter, reset: frame === 0, view: view(30 - delta), prevView: view(30), prevAspect: W / H })
      if (pixels) {
        const copy = (texture, offset) => enc.copyTextureToBuffer({ texture }, { buffer: read, bytesPerRow: W * 8, offset }, size)
        copy(taa.texture, 0)
        if (reference) copy(ref, W * H * 8)
      }
      device.queue.submit([enc.finish()])
      if (!pixels) return
      await read.mapAsync(GPUMapMode.READ)
      const data = new Float16Array(read.getMappedRange().slice(0, W * H * (reference ? 16 : 8)))
      read.unmap()
      if (!data.every(Number.isFinite)) throw new Error('non-finite output')
      return data
    }

    const mean = (data, c = 3, x0 = 48, x1 = 136) => {
      let sum = 0
      for (let y = 44; y < 116; y++) for (let x = x0; x < x1; x++) sum += data[(y * W + x) * 4 + c]
      return sum / ((x1 - x0) * 72)
    }
    const controls = []
    for (const [prepared, depthHistory] of [[true, true], [false, true], [true, false], [false, false]]) {
      const taa = await createTaa(device, size, { prepared, depthHistory })
      const run = async (change, base = {}) => {
        for (let i = 0; i < 12; i++) await render(taa, i, { ...base, pixels: false })
        return render(taa, 12, change)
      }
      // A same-depth control has the same vectors as the zoom, but no camera metadata to explain them.
      const zoom = mean(await run({ z: 12, prevZ: 30 }))
      const reveal = mean(await run({ z: 12, prevZ: 30 }, { z: 12 }))
      const chase = mean(await run({ mode: 1, delta: 18, z: 12 }, { z: 12 }))
      const still = mean(await run({ z: 12 }, { z: 12 }))
      const overlay = await run({ mode: 2 })
      const beside = mean(overlay, 3, 159, 160), centre = mean(overlay, 3, 160, 161)
      const light = mean(await run({ mode: 4, gain: 0.55 }, { mode: 4 }), 0)
      const dark = mean(await run({ mode: 4, gain: 0.55 }, { mode: 4, gain: 0.55 }), 0)
      controls.push({ prepared, depthHistory, zoom, reveal, chase, still, beside, centre, light, dark })
      taa.destroy()
    }

    const images = {}
    const save = (data, name, offset = 0) => {
      if (!capture) return
      const canvas = new OffscreenCanvas(W, H), ctx = canvas.getContext('2d'), image = ctx.createImageData(W, H)
      for (let i = 0; i < W * H * 4; i++) image.data[i] = i % 4 === 3 ? 255 : 255 * data[offset + i] ** (1 / 2.2)
      ctx.putImageData(image, 0, 0)
      return canvas.convertToBlob().then(async blob => { images[name] = new Uint8Array(await blob.arrayBuffer()).toBase64() })
    }
    const motion = []
    const taa = await createTaa(device, size, { prepared: true, depthHistory: true })
    for (const [scale, step] of [[0.67, [7, 1]], [0.8, [3.375, -0.25]], [1, [1.5, 0.5]]]) {
      let err = 0, changes = 0, n = 0, previous = null
      for (let f = 0; f < 32; f++) {
        const jitter = upscaleJitter(f, Math.round(scale * W), W)
        const data = await render(taa, f, { mode: 3, step, scale, jitter, reference: f >= 15, pixels: f >= 15 })
        if (!data) continue
        // Residual vs the 8x8 reference in display space. Reproject the residual by integer motion
        // for the whole-pixel pan. Fractional pans measure spatial error, avoiding a second filter.
        if (previous) for (let y = 10; y < H - 10; y++) for (let x = 12; x < W - 12; x++) {
          const i = (y * W + x) * 4 + 1
          const diff = (p, j) => Math.sqrt(p[j]) - Math.sqrt(p[j + W * H * 4])
          const d = diff(data, i)
          err += d * d
          if (Number.isInteger(step[0])) changes += (d - diff(previous, i + (step[0] + W * step[1]) * 4)) ** 2
          n++
        }
        previous = data
      }
      await save(previous, `pan-${scale}`)
      await save(previous, `ref-${scale}`, W * H * 4)
      motion.push({ scale, rmse: Math.sqrt(err / n), shimmer: Math.sqrt(changes / n) })
    }
    const stats = taa.stats()
    taa.destroy()
    read.destroy(); uniform.destroy()
    for (const t of [color, velocity, depth, ref]) t.destroy()
    const error = await device.popErrorScope()
    return { motion, controls, stats, images, faults: [...gpu.faults, ...(error ? [error.message] : [])] }
  }, Boolean(capture))
  if (capture) {
    mkdirSync(capture, { recursive: true })
    for (const [name, image] of Object.entries(report.images)) writeFileSync(join(capture, name + '.png'), Buffer.from(image, 'base64'))
  }
  const fmt = x => x.toFixed(4)
  for (const r of report.controls) {
    const path = `${r.prepared ? 'prepared' : 'single pass'} ${r.depthHistory ? 'depth' : 'no meta'}`
    if (r.depthHistory) {
      check(r.zoom > r.reveal * 2 && r.reveal < 0.2, `${path} dolly retains the wall and rejects a reveal, confidence ${fmt(r.zoom)} vs ${fmt(r.reveal)}`)
      check(r.chase > 0.8 * r.still, `${path} object moving with the camera keeps its own vector ${fmt(r.chase)} vs ${fmt(r.still)}`)
      check(Math.abs(r.light - r.dark) < 0.015, `${path} switched light settles within 1.5% radiance on first frame ${fmt(r.light)} vs ${fmt(r.dark)}`)
    }
    check(r.beside > 0.8 * r.still && r.centre < 0.05, `${path} no-history mask stays on its surface, neighbour ${fmt(r.beside)}, centre ${fmt(r.centre)}`)
  }
  for (const m of report.motion) {
    check(m.rmse < 0.075, `moving fine detail at ${m.scale}x, display RMSE ${fmt(m.rmse)} against 64 samples`)
    if (m.scale === 0.67) check(m.shimmer < 0.025, `world-aligned shimmer under 2.5% on the 7 px pan, RMS ${fmt(m.shimmer)}`)
  }
  check(report.stats.reallocs === 0 && report.faults.length === 0, `no scale reallocations or device errors ${report.faults.join(' ')}`)
} catch (error) {
  failures.push(error.stack ?? String(error))
} finally {
  await finish('tsr-motion')
}
