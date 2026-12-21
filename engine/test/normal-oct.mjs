// A car's normal map on the GPU (#976, page/normal-oct.ts): what the page builds and what its shader decodes agree with
// the CPU's decode of the same pack section.
//   1. An octahedral section, uploaded a band of rows at a time: mip 0 holds the stored values (as half floats), each
//      further mip is its parents' unit vectors averaged and renormalised (odd sizes too), and the staging is freed.
//   2. A legacy 8-bit RGB PNG (old HSK1 and ORC1 packs) becomes the same texture: rgb * 2 - 1, normalised, encoded.
//   3. Drawn: sampling the built texture through a filtering sampler and `nrmOctDecode` (the lit shader's decode) gives
//      the CPU's `octDecode` of the same texel.
//
// Run with: node engine/test/normal-oct.mjs
import { start } from './kit.mjs'

const { url, page: open, check, finish } = await start()

try {
  const page = await open()
  const harnessUrl = `${url}/normal-oct-harness.html`
  await page.route(harnessUrl, (route) => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' },
    body: '<!doctype html><title>Voxelwright Normal Map GPU Check</title>',
  }))
  await page.goto(harnessUrl)

  const r = await page.evaluate(async () => {
    const [{ openGpu }, oct] = await Promise.all([import('/probe/gpu.ts'), import('/page/normal-oct.ts')])
    const { createNormalOctGpu, decodeNormalOctSection, encodeNormalOctSection, NORMAL_OCT_WGSL, octDecode, octEncode, octFromStored, quantiseNormals } = oct
    const { device } = await openGpu()
    const DEG = 180 / Math.PI
    const angle = (a, b) => DEG * Math.acos(Math.min(1, (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (Math.hypot(...a) * Math.hypot(...b))))
    const f16 = (bits) => {
      const s = bits & 0x8000 ? -1 : 1, e = (bits >>> 10) & 31, f = bits & 1023
      return e === 0 ? s * 2 ** -14 * (f / 1024) : s * 2 ** (e - 15) * (1 + f / 1024)
    }
    let errors = 0, firstError = ''
    device.onuncapturederror = (e) => { if (!errors++) firstError = e.error?.message ?? String(e) }
    try {
      const gpu = createNormalOctGpu(device)
      // Odd sizes, so a mip's last texel takes three parents; bumps up to about 50 degrees off the surface.
      const W = 67, H = 45
      const field = (x, y) => {
        const a = Math.sin(x * 0.37) * 0.9 + (x / W - 0.5) * 0.3, b = Math.cos(y * 0.29 + x * 0.05) * 0.8
        const l = Math.hypot(a, b, 1)
        return [a / l, b / l, 1 / l]
      }
      const normals = new Float32Array(W * H * 3)
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) normals.set(field(x, y), (y * W + x) * 3)
      const pairs = quantiseNormals(normals, W * H)
      const bytes = encodeNormalOctSection(pairs, W, H)

      const readMip = async (tex, level) => {
        const w = Math.max(1, tex.width >> level), h = Math.max(1, tex.height >> level), bpr = Math.ceil(w * 4 / 256) * 256
        const buf = device.createBuffer({ size: bpr * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
        const enc = device.createCommandEncoder()
        enc.copyTextureToBuffer({ texture: tex, mipLevel: level }, { buffer: buf, bytesPerRow: bpr }, [w, h])
        device.queue.submit([enc.finish()])
        await buf.mapAsync(GPUMapMode.READ)
        const raw = new Uint16Array(buf.getMappedRange().slice(0)), out = new Float32Array(w * h * 2)
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { out[(y * w + x) * 2] = f16(raw[y * bpr / 2 + x * 2]); out[(y * w + x) * 2 + 1] = f16(raw[y * bpr / 2 + x * 2 + 1]) }
        buf.destroy()
        return { w, h, uv: out }
      }
      /** The CPU's next mip of an (u, v) level: exact footprint-weighted parent normals decoded, averaged, renormalised, encoded. */
      const cpuMip = ({ w: sw, h: sh, uv }) => {
        const w = Math.max(1, sw >> 1), h = Math.max(1, sh >> 1), out = new Float32Array(w * h * 2)
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
          const ax = x * sw / w, bx = (x + 1) * sw / w, ay = y * sh / h, by = (y + 1) * sh / h
          const x0 = Math.floor(ax), x1 = Math.min(Math.max(Math.ceil(bx), x0 + 1), sw)
          const y0 = Math.floor(ay), y1 = Math.min(Math.max(Math.ceil(by), y0 + 1), sh)
          const s = [0, 0, 0]
          for (let yy = y0; yy < y1; yy++) {
            const wy = Math.max(0, Math.min(by, yy + 1) - Math.max(ay, yy))
            for (let xx = x0; xx < x1; xx++) {
              const wt = wy * Math.max(0, Math.min(bx, xx + 1) - Math.max(ax, xx))
              const n = octDecode(uv[(yy * sw + xx) * 2], uv[(yy * sw + xx) * 2 + 1])
              s[0] += n[0] * wt; s[1] += n[1] * wt; s[2] += n[2] * wt
            }
          }
          const e = octEncode(s[0], s[1], s[2])
          out[(y * w + x) * 2] = e[0]; out[(y * w + x) * 2 + 1] = e[1]
        }
        return { w, h, uv: out }
      }
      /** A GPU level against the CPU's: the largest (u, v) difference after the CPU's values are rounded to half floats as the texture holds them, and the angle. */
      const against = (gpuLevel, cpuLevel) => {
        let uv = 0, deg = 0
        for (let i = 0; i < gpuLevel.uv.length; i += 2) {
          uv = Math.max(uv, Math.abs(gpuLevel.uv[i] - Math.f16round(cpuLevel.uv[i])), Math.abs(gpuLevel.uv[i + 1] - Math.f16round(cpuLevel.uv[i + 1])))
          deg = Math.max(deg, angle(octDecode(gpuLevel.uv[i], gpuLevel.uv[i + 1]), octDecode(cpuLevel.uv[i], cpuLevel.uv[i + 1])))
        }
        return { uv, deg }
      }

      // 1. The section, in bands of 300 texels (four rows): mip 0 exact to a half float, the chain against the CPU's.
      const texOct = gpu.texture('t-oct', W, H, GPUTextureUsage.COPY_SRC)
      const up = await gpu.begin(texOct, { kind: 'oct', bytes, width: W, height: H })
      let steps = 0
      while (up.step(300)) steps++
      steps++
      const mip0 = await readMip(texOct, 0)
      const back = decodeNormalOctSection(bytes, W, H)
      let mip0Off = 0, fieldOff = 0
      for (let t = 0; t < W * H; t++) {
        for (let k = 0; k < 2; k++) mip0Off = Math.max(mip0Off, Math.abs(mip0.uv[t * 2 + k] - Math.fround(Math.f16round(octFromStored(back[t * 2 + k])))))
        fieldOff = Math.max(fieldOff, angle(octDecode(mip0.uv[t * 2], mip0.uv[t * 2 + 1]), [normals[t * 3], normals[t * 3 + 1], normals[t * 3 + 2]]))
      }
      const mips = []
      let prev = mip0
      for (let level = 1; level < texOct.mipLevelCount; level++) {
        const gpuLevel = await readMip(texOct, level)
        mips.push({ level, w: gpuLevel.w, h: gpuLevel.h, ...against(gpuLevel, cpuMip(prev)) })
        prev = gpuLevel
      }

      // 2. The same field as a legacy 8-bit RGB PNG.
      const canvas = new OffscreenCanvas(W, H), ctx = canvas.getContext('2d', { colorSpace: 'srgb' })
      const img = ctx.createImageData(W, H)
      for (let t = 0; t < W * H; t++) { for (let k = 0; k < 3; k++) img.data[t * 4 + k] = Math.round((normals[t * 3 + k] * 0.5 + 0.5) * 255); img.data[t * 4 + 3] = 255 }
      ctx.putImageData(img, 0, 0)
      const pngBytes = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer())
      const texPng = gpu.texture('t-png', W, H, GPUTextureUsage.COPY_SRC)
      const upPng = await gpu.begin(texPng, { kind: 'png', bytes: pngBytes })
      while (upPng.step(1000));
      const png0 = await readMip(texPng, 0)
      const pngRef = { uv: new Float32Array(W * H * 2) }
      for (let t = 0; t < W * H; t++) {
        const e = octEncode(...[0, 1, 2].map((k) => img.data[t * 4 + k] / 255 * 2 - 1))
        pngRef.uv[t * 2] = e[0]; pngRef.uv[t * 2 + 1] = e[1]
      }
      const pngOff = against(png0, pngRef)
      const pngMip1 = against(await readMip(texPng, 1), cpuMip(png0))

      // 3. Drawn: the lit shader's fold-safe `nrmOctSample` at texel centres, PLUS a fold-crossing midpoint test
      //    (two adjacent z < 0 texels across the lower-hemisphere fold: hardware bilinear on (u, v) flips ~180 deg;
      //    `nrmOctSample` decodes the 4 corners first and interpolates 3D normals cleanly) AND a 5x1 odd-mip weight check.
      const module = device.createShaderModule({ code: `${NORMAL_OCT_WGSL}
@group(0) @binding(0) var tex: texture_2d<f32>;
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}
@fragment fn fs(@builtin(position) at: vec4f) -> @location(0) vec4f {
  return vec4f(nrmOctSample(tex, at.xy / vec2f(${W}.0, ${H}.0)), 1.0);
}
@fragment fn fs_mid(@builtin(position) at: vec4f) -> @location(0) vec4f {
  // 1x1 target sampling the exact midpoint (u = 0.5, v = 0.5) between texel 0 (u=0.25) and texel 1 (u=0.75) of a 2x1 map.
  return vec4f(nrmOctSample(tex, vec2f(0.5, 0.5)), 1.0);
}` })
      const pipe = await device.createRenderPipelineAsync({ layout: 'auto', vertex: { module, entryPoint: 'vs' }, fragment: { module, entryPoint: 'fs', targets: [{ format: 'rgba32float' }] }, primitive: { topology: 'triangle-list' } })
      const target = device.createTexture({ size: [W, H], format: 'rgba32float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
      const enc = device.createCommandEncoder()
      const pass = enc.beginRenderPass({ colorAttachments: [{ view: target.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] })
      pass.setPipeline(pipe)
      pass.setBindGroup(0, device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: texOct.createView() }] }))
      pass.draw(3)
      pass.end()
      const bpr = Math.ceil(W * 16 / 256) * 256, rb = device.createBuffer({ size: bpr * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      enc.copyTextureToBuffer({ texture: target }, { buffer: rb, bytesPerRow: bpr }, [W, H])
      device.queue.submit([enc.finish()])
      await rb.mapAsync(GPUMapMode.READ)
      const drawn = new Float32Array(rb.getMappedRange().slice(0))
      let drawnOff = 0, drawnFlat = 0
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const o = y * bpr / 4 + x * 4, t = y * W + x
        drawnOff = Math.max(drawnOff, angle([drawn[o], drawn[o + 1], drawn[o + 2]], octDecode(mip0.uv[t * 2], mip0.uv[t * 2 + 1])))
      }
      // 3b. Lower-hemisphere fold-crossing midpoint (adjacent z < 0 texels across u = +-1).
      const nL = [-0.5, 0.25, -0.829156], nR = [0.5, 0.25, -0.829156]
      const foldNormals = new Float32Array([...nL, ...nR])
      const foldBytes = encodeNormalOctSection(quantiseNormals(foldNormals, 2), 2, 1)
      const texFold = gpu.texture('t-fold', 2, 1, GPUTextureUsage.COPY_SRC)
      const upFold = await gpu.begin(texFold, { kind: 'oct', bytes: foldBytes, width: 2, height: 1 })
      while (upFold.step(100));
      const pipeMid = await device.createRenderPipelineAsync({ layout: 'auto', vertex: { module, entryPoint: 'vs' }, fragment: { module, entryPoint: 'fs_mid', targets: [{ format: 'rgba32float' }] }, primitive: { topology: 'triangle-list' } })
      const targetMid = device.createTexture({ size: [1, 1], format: 'rgba32float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
      const encMid = device.createCommandEncoder()
      const passMid = encMid.beginRenderPass({ colorAttachments: [{ view: targetMid.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] })
      passMid.setPipeline(pipeMid)
      passMid.setBindGroup(0, device.createBindGroup({ layout: pipeMid.getBindGroupLayout(0), entries: [{ binding: 0, resource: texFold.createView() }] }))
      passMid.draw(3)
      passMid.end()
      const rbMid = device.createBuffer({ size: 256, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      encMid.copyTextureToBuffer({ texture: targetMid }, { buffer: rbMid, bytesPerRow: 256 }, [1, 1])
      device.queue.submit([encMid.finish()])
      await rbMid.mapAsync(GPUMapMode.READ)
      const midVec = [...new Float32Array(rbMid.getMappedRange().slice(0, 12))]
      const midWant = [0, 0.25, -0.829156]
      const foldMidOff = angle(midVec, midWant)
      rbMid.destroy(); targetMid.destroy(); texFold.destroy()
      // 3c. Odd-size 5x1 strip: only the shared middle texel is tilted 45 deg; exact overlap gives weight 0.5, not 1.0.
      const s45 = Math.SQRT1_2
      const strip5 = new Float32Array([0, 0, 1, 0, 0, 1, s45, 0, s45, 0, 0, 1, 0, 0, 1])
      const stripBytes = encodeNormalOctSection(quantiseNormals(strip5, 5), 5, 1)
      const texStrip = gpu.texture('t-strip5', 5, 1, GPUTextureUsage.COPY_SRC)
      const upStrip = await gpu.begin(texStrip, { kind: 'oct', bytes: stripBytes, width: 5, height: 1 })
      while (upStrip.step(100));
      const stripM1 = await readMip(texStrip, 1)
      const want5 = [0.5 * s45, 0, 2.0 + 0.5 * s45]
      const odd5Off = Math.max(angle(octDecode(stripM1.uv[0], stripM1.uv[1]), want5), angle(octDecode(stripM1.uv[2], stripM1.uv[3]), want5))
      texStrip.destroy()
      // The flat 1 x 1 texel (parts without a map) decodes to (0, 0, 1).
      const flat = await readMip(gpu.flat('t-flat', GPUTextureUsage.COPY_SRC), 0)
      drawnFlat = octDecode(flat.uv[0], flat.uv[1])
      rb.destroy(); target.destroy(); texOct.destroy(); texPng.destroy()
      await device.queue.onSubmittedWorkDone()
      return { steps, mip0Off, fieldOff, mips, pngOff, pngMip1, drawnOff, foldMidOff, odd5Off, drawnFlat, errors, firstError }
    } finally {
      device.destroy()
    }
  })

  check(r.errors === 0, `no WebGPU validation errors (${r.errors}${r.errors ? `: ${r.firstError}` : ''})`)
  check(r.steps === 12, `the section went up in bands (${r.steps} steps for 45 rows of 4)`)
  check(r.mip0Off <= 2 ** -11, `mip 0 holds the stored values as half floats (off by ${r.mip0Off.toExponential(2)})`)
  // 12 bits plus the half float's own rounding: about 0.04 + 0.04 degrees where the field tilts 50 degrees (|u| near 0.5),
  // far less on gentle paint (the retired test/husk-pack.mjs: 0.026 degrees on an 8-degree gradient).
  check(r.fieldOff < 0.1, `mip 0 decodes to the source field within 0.1 degrees at up to 50 degrees of tilt (${r.fieldOff.toFixed(4)})`)
  // One half-float step at |u| in [0.5, 1) is 2^-11: the GPU's f32 arithmetic may round the other way from the CPU's f64.
  const STEP = 2 ** -11
  for (const m of r.mips) check(m.uv <= STEP, `mip ${m.level} (${m.w}x${m.h}) is its parents' unit vectors averaged, renormalised and re-encoded (within ${(m.uv / STEP).toFixed(2)} of a half-float step, ${m.deg.toFixed(4)} degrees)`)
  check(r.pngOff.uv <= STEP, `a legacy 8-bit RGB PNG converts to the same encoding: rgb * 2 - 1, normalised, octahedral (within ${(r.pngOff.uv / STEP).toFixed(2)} of a step, ${r.pngOff.deg.toFixed(4)} degrees)`)
  check(r.pngMip1.uv <= STEP, `its mip 1 too (within ${(r.pngMip1.uv / STEP).toFixed(2)} of a step)`)
  check(r.drawnOff < 0.01, `drawn through nrmOctSample, the texture gives the CPU's decode (worst ${r.drawnOff.toFixed(5)} degrees)`)
  check(r.foldMidOff < 0.5, `sampling the midpoint across the lower-hemisphere fold does not flip (${r.foldMidOff.toFixed(4)} degrees)`)
  check(r.odd5Off < 0.1, `odd 5x1 -> 2x1 mip weights the shared middle texel at 0.5, not 1.0 (${r.odd5Off.toFixed(4)} degrees)`)
  check(Math.abs(r.drawnFlat[0]) < 1e-7 && Math.abs(r.drawnFlat[1]) < 1e-7 && Math.abs(r.drawnFlat[2] - 1) < 1e-7, `the flat texel decodes to (0, 0, 1) (${r.drawnFlat.map((v) => v.toFixed(6))})`)
} catch (error) {
  check(false, error.stack ?? String(error))
}

await finish('normal-oct')
