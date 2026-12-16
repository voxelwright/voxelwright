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
    const { createTaa, createUpscaleJitter, upscaleJitter, halton64Jitter, jitterPhaseCount } = await import('/page/taa.ts')
    const gpu = await openGpu()
    const { device } = gpu
    device.pushErrorScope('validation')
    const W = 320, H = 160, size = [W, H]
    // Deliberately cross a wrap, then extend and shorten the cycle mid-sequence.
    // Recomputing a global frame index modulo each new period would skip phases here.
    const nextJitter = createUpscaleJitter()
    const phase = (w, i, reset = false) => nextJitter(w, W, reset) === upscaleJitter(i, w, W)
    let jitterOK = true
    for (const [width, first, count] of [[W, 0, 10], [W / 2, 2, 12], [256, 0, 4], [112, 4, 50]]) {
      const unique = new Set()
      for (let i = 0; i < count; i++) {
        if (!phase(width, first + i)) jitterOK = false
        unique.add(upscaleJitter(i, width, W).join(','))
      }
      if (unique.size !== Math.min(count, jitterPhaseCount(width, W))) jitterOK = false
    }
    jitterOK &&= phase(112, 0, true) && phase(112, 1) && phase(W, 2) &&
      halton64Jitter(0)[0] === 0 && halton64Jitter(1)[0] === -0.25 && halton64Jitter(2)[0] === 0.25

    const tex = format => device.createTexture({
      format, size, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    })
    const color = tex('rgba16float'), velocity = tex('rg16float'), depth = tex('depth32float'), ref = tex('rgba16float')
    const vis0 = tex('rgba32uint'), vis1 = tex('rgba32float')
    const visibility = { vis0: vis0.createView(), vis1: vis1.createView(), marchScale: 4 }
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
struct Pixel { @location(0) color: vec4f, @location(1) velocity: vec2f, @location(2) vis: vec4f, @builtin(frag_depth) depth: f32 }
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
  if (u.mode == 5.0 || u.mode == 6.0 || u.mode == 8.0) {
    // A cable with real foreground depth against a sky moving at a different
    // rate. Colour-only wire patterns cannot expose a fan trailing the edge.
    let p = uv * OUTPUT;
    let front = abs(p.x + u.offset.x - 242.0 - (p.y - 80.0) * 0.47) < 1.4;
    // Antialiased overhead lines blend over the retained background depth.
    z = select(1e8, 7.0, front && u.mode != 8.0);
    let skyMotion = select(vec2f(2.375, 0.0), vec2f(0.0), u.mode == 6.0);
    vel = select(skyMotion, u.stepPx, front) / OUTPUT;
    col = select(vec3f(0.2, 0.38, 0.8), vec3f(0.018), front);
  }
  if (u.mode == 9.0) {
    // Same luminance bounds as the old checkerboard. Swap its phase as a new surface
    // enters, including a stationary edit with foreground and background at one edge.
    col = vec3f(select(0.72, 0.18, i32(pixel.x + pixel.y) % 2 == 0));
    z = select(u.z, u.z * 0.25, u.z == 30.0 && i32(pixel.x) % 2 == 0);
  }
  if (u.mode == 7.0) {
    col = vec3f(0.2, 0.4, 0.8) * u.gain;
  }
  // The same wall in 2.5 cm march cells on the left and 10 cm raster units
  // on the right. Only a matching vis1.w means that the march supplied depth.
  let fine = u.mode == 10.0 && pixel.x < 160.0;
  let depth = 1.0 / select(z, z * 4.0, fine);
  return Pixel(vec4f(col, 1.0), vel, vec4f(0.0, 0.0, 0.0, select(0.0, depth, fine)), depth);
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
    const targets = [color, velocity, vis1]
    const pipeline = reference => device.createRenderPipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }), vertex: { module, entryPoint: 'vs' },
      fragment: { module, entryPoint: reference ? 'reference' : 'scene', targets: (reference ? [ref] : targets).map(t => ({ format: t.format })) },
      depthStencil: reference ? undefined : { format: depth.format, depthWriteEnabled: true, depthCompare: 'always' },
    })
    const draw = await pipeline(false), drawRef = await pipeline(true)
    const read = device.createBuffer({ size: W * H * 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
    const eye = device.createBuffer({ size: 4, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST })
    const input = { color: color.createView(), velocity: velocity.createView(), depth: depth.createView(), allocSize: size, outputSize: size, sharpness: 0 }
    const view = z => camera([516000.03, 13.12, 663998.01 + z], [516000.03, 13.12, 663998.01], 70)
    const render = async (taa, frame, { z = 30, prevZ = z, delta = prevZ - z, mode = 0, gain = 1, scale = 1,
      jitter = [0, 0], step = [0, 0], reference = false, pixels = true, exposure, dt } = {}) => {
      const renderSize = size.map(s => Math.round(s * scale))
      device.queue.writeBuffer(uniform, 0, new Float32Array([...renderSize, ...jitter, mode, z, prevZ, gain, step[0] * frame, step[1] * frame, ...step]))
      const enc = device.createCommandEncoder()
      const scene = isRef => {
        const pass = enc.beginRenderPass({
          colorAttachments: (isRef ? [ref] : targets).map(t => ({ view: t.createView(), loadOp: 'clear', storeOp: 'store' })),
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
      if (exposure !== undefined) device.queue.writeBuffer(eye, 0, new Float32Array([exposure]))
      taa.resolve(enc, {
        ...input, ...(mode === 10 && visibility), renderSize, jitter, reset: frame === 0, view: view(30 - delta), prevView: view(30), prevAspect: W / H,
        dt, exposureBuffer: exposure !== undefined ? eye : null,
      })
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
      // The reveal has identical camera motion and velocities, but the old depth belongs
      // to a different surface. The chase instead has real object motion and a stationary image.
      const zoom = mean(await run({ z: 12, prevZ: 30 }))
      const fine = await run({ mode: 10, z: 12, prevZ: 30 }, { mode: 10 })
      const marched = mean(fine), raster = mean(fine, 3, W - 136, W - 48)
      const reveal = mean(await run({ z: 12, prevZ: 30 }, { z: 12 }))
      const chase = mean(await run({ mode: 1, delta: 18, z: 12 }, { z: 12 }))
      const still = mean(await run({ z: 12 }, { z: 12 }))
      const overlay = await run({ mode: 2 })
      const beside = mean(overlay, 3, 159, 160), centre = mean(overlay, 3, 160, 161)
      const light = mean(await run({ mode: 4, gain: 0.55 }, { mode: 4 }), 0)
      const dark = mean(await run({ mode: 4, gain: 0.55 }, { mode: 4, gain: 0.55 }), 0)
      const compareFresh = async (change, base, stride) => {
        const result = await run(change, base), fresh = await render(taa, 0, change)
        let max = 0
        for (let y = 24; y < 136; y++) for (let x = 64; x < 128; x += stride) {
          const i = (y * W + x) * 4
          max = Math.max(max, Math.abs(result[i] - fresh[i]))
        }
        return max
      }
      const revealError = await compareFresh({ mode: 9, z: 12, prevZ: 30 }, { mode: 4, z: 12 }, 1)
      const editError = await compareFresh({ mode: 9, jitter: [-0.125, -0.125] }, { mode: 4 }, 2)
      controls.push({ marched, raster, revealError, editError, prepared, depthHistory, zoom, reveal, chase, still, beside, centre, light, dark })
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
    const residual = (p, j) => Math.sqrt(p[j]) - Math.sqrt(p[j + W * H * 4])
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
          const i = (y * W + x) * 4
          for (let j = i; j < i + 3; j++) {
            const d = residual(data, j)
            err += d * d
            if (Number.isInteger(step[0])) changes += (d - residual(previous, j + (step[0] + W * step[1]) * 4)) ** 2
            n++
          }
        }
        previous = data
      }
      await save(previous, `pan-${scale}`)
      await save(previous, `ref-${scale}`, W * H * 4)
      motion.push({ scale, rmse: Math.sqrt(err / n), shimmer: Math.sqrt(changes / n) })
    }
    const cable = []
    for (const [mode, speed] of [[5, 7.375], [6, 0], [8, 7.375]]) {
      let prev = null, maxTrail = 0, trail = 0, n = 0, edge = 0, ne = 0
      for (let f = 0; f < 24; f++) {
        const jitter = upscaleJitter(f, 256, W)
        const data = await render(taa, f, { mode, step: [speed, 0], scale: 0.8, jitter, pixels: f >= 8 })
        if (prev) for (let y = 8; y < H - 8; y++) {
          const center = 242 + (y + 0.5 - 80) * 0.47 - f * speed
          for (let x = Math.floor(center) - 3; x < center + 32; x++) {
            const i = (y * W + x) * 4 + 1
            if (x + 0.5 - center > 4) {
              const d = Math.abs(Math.sqrt(data[i]) - Math.sqrt(0.38))
              trail += d * d
              maxTrail = Math.max(maxTrail, d)
              n++
            } else if (!speed) {
              edge += (Math.sqrt(data[i]) - Math.sqrt(prev[i])) ** 2
              ne++
            }
          }
        }
        prev = data
      }
      await save(prev, mode === 8 ? 'transparent' : speed ? 'parallax' : 'still-edge')
      cable.push({ speed, maxTrail, trail: Math.sqrt(trail / n), edge: Math.sqrt(edge / Math.max(1, ne)) })
    }

    // Known input radiance and nontrivial exposure steps make accidental pre-exposure or
    // double tone mapping observable. Exposure alone must never drop the surface's confidence.
    let exposureError = 0, lastConfidence = 0
    for (const [f, exposure] of [1, 0.25, 0.125, 2, 4, 1, 0.5, 1, 4, 1, 0.25, 2].entries()) {
      const data = await render(taa, f, { mode: 7, exposure })
      exposureError = Math.max(exposureError, Math.abs(mean(data, 0) - 0.2), Math.abs(mean(data, 2) - 0.8))
      lastConfidence = mean(data)
    }

    // At pixel (100,80) these phases land exactly on the sample centre. After
    // four native samples + one half-scale sample alpha must encode five samples
    // against the new area-dependent cap. A refresh change re-encodes it again.
    const i = (80 * W + 100) * 4 + 3
    for (let f = 0; f < 4; f++) await render(taa, f, { pixels: false })
    const half = (await render(taa, 4, { scale: 0.5, jitter: [-0.25, -0.25] }))[i]
    const native = (await render(taa, 5, { dt: 1 / 120 }))[i]
    const stats = taa.stats()
    taa.releaseTargets()
    const trimmed = taa.stats()
    const resumed = await render(taa, 6, { mode: 7 })
    const drs = { half, native, trimmed, confidence: resumed[i], value: resumed[i - 3], reset: taa.stats().resets - stats.resets }
    taa.destroy()
    read.destroy(); uniform.destroy(); eye.destroy()
    for (const t of [color, velocity, depth, ref, vis0, vis1]) t.destroy()
    const error = await device.popErrorScope()
    return { motion, controls, stats, drs, jitterOK, cable, exposureError, lastConfidence, images, faults: [...gpu.faults, ...(error ? [error.message] : [])] }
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
      check(Math.abs(r.zoom - r.marched) < 0.01 && Math.abs(r.zoom - r.raster) < 0.01,
        `${path} same wall at 4x march scale and 1x raster scale, confidence ${fmt(r.marched)} and ${fmt(r.raster)}`)
      check(r.revealError < 0.003 && r.editError < 0.003, `${path} newly visible pixels match a fresh resolve, max radiance error ${fmt(r.revealError)} in motion, ${fmt(r.editError)} on edit`)
      check(r.chase > 0.8 * r.still, `${path} object moving with the camera keeps its own vector ${fmt(r.chase)} vs ${fmt(r.still)}`)
      check(Math.abs(r.light - r.dark) < 0.015, `${path} switched light settles within 1.5% radiance on first frame ${fmt(r.light)} vs ${fmt(r.dark)}`)
    }
    check(r.beside > 0.8 * r.still && r.centre < 0.05, `${path} no-history mask stays on its surface, neighbour ${fmt(r.beside)}, centre ${fmt(r.centre)}`)
  }
  for (const m of report.motion) {
    check(m.rmse < 0.075, `moving fine detail at ${m.scale}x, display RMSE ${fmt(m.rmse)} against 64 samples`)
    if (m.scale === 0.67) check(m.shimmer < 0.025, `world-aligned shimmer under 2.5% on the 7 px pan, RMS ${fmt(m.shimmer)}`)
  }
  const [moving, still, transparent] = report.cable
  check(transparent.trail < 0.005 && transparent.maxTrail < 0.03, `no trail with retained background depth, RMS ${fmt(transparent.trail)}, max ${fmt(transparent.maxTrail)}`)
  check(moving.trail < 0.005 && moving.maxTrail < 0.03, `no trail beyond the moving cable, display RMS ${fmt(moving.trail)}, max ${fmt(moving.maxTrail)}`)
  check(still.edge < 0.025, `stationary foreground edge shimmer under 2.5%, RMS ${fmt(still.edge)}`)
  check(report.exposureError < 0.003 && report.lastConfidence > 0.9, `exposure changes keep scene radiance and history, max error ${fmt(report.exposureError)}, confidence ${fmt(report.lastConfidence)}`)
  check(report.jitterOK, 'per-view jitter continues across scale changes, resets on cuts, and leaves photo phases in order')
  const d = report.drs
  check(Math.abs(d.half - 5 / 14.8) < 0.003 && Math.abs(d.native - 6 * (1 - Math.sqrt(0.9))) < 0.003,
    `confidence survives 1x to 0.5x at 60 Hz then 1x at 120 Hz, alpha ${fmt(d.half)} then ${fmt(d.native)}`)
  check(!d.trimmed.historyValid && d.trimmed.capacity.every(n => n === 1) && d.reset === 1 &&
    Math.abs(d.confidence - 0.1) < 0.002 && Math.abs(d.value - 0.2) < 0.002, 'GPU trim releases history and resume starts with only the new frame')
  check(report.stats.reallocs === 0 && report.faults.length === 0, `no scale reallocations or device errors ${report.faults.join(' ')}`)
} catch (error) {
  failures.push(error.stack ?? String(error))
} finally {
  await finish('tsr-motion')
}
