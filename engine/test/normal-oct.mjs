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
    let errors = 0
    device.onuncapturederror = () => { errors++ }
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
      /** The CPU's next mip of an (u, v) level: the shader's parent boxes, decoded, averaged, renormalised, encoded. */
      const cpuMip = ({ w: sw, h: sh, uv }) => {
        const w = Math.max(1, sw >> 1), h = Math.max(1, sh >> 1), out = new Float32Array(w * h * 2)
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
          const x0 = Math.floor(x * sw / w), x1 = Math.min(Math.max(Math.floor(((x + 1) * sw + w - 1) / w), x0 + 1), sw)
          const y0 = Math.floor(y * sh / h), y1 = Math.min(Math.max(Math.floor(((y + 1) * sh + h - 1) / h), y0 + 1), sh)
          const s = [0, 0, 0]
          for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) { const n = octDecode(uv[(yy * sw + xx) * 2], uv[(yy * sw + xx) * 2 + 1]); s[0] += n[0]; s[1] += n[1]; s[2] += n[2] }
          const e = octEncode(s[0], s[1], s[2])
          out[(y * w + x) * 2] = e[0]; out[(y * w + x) * 2 + 1] = e[1]
        }
        return { w, h, uv: out }
      }
      const worstAngle = (a, b) => {
        let worst = 0
        for (let i = 0; i < a.uv.length; i += 2) worst = Math.max(worst, angle(octDecode(a.uv[i], a.uv[i + 1]), octDecode(b.uv[i], b.uv[i + 1])))
        return worst
      }

      // 1. The section, in bands of 300 texels (four rows): mip 0 exact to a half float, the chain against the CPU's.
      const texOct = gpu.texture('t-oct', W, H)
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
        mips.push({ level, w: gpuLevel.w, h: gpuLevel.h, worst: worstAngle(gpuLevel, cpuMip(prev)) })
        prev = gpuLevel
      }

      // 2. The same field as a legacy 8-bit RGB PNG.
      const canvas = new OffscreenCanvas(W, H), ctx = canvas.getContext('2d', { colorSpace: 'srgb' })
      const img = ctx.createImageData(W, H)
      for (let t = 0; t < W * H; t++) { for (let k = 0; k < 3; k++) img.data[t * 4 + k] = Math.round((normals[t * 3 + k] * 0.5 + 0.5) * 255); img.data[t * 4 + 3] = 255 }
      ctx.putImageData(img, 0, 0)
      const pngBytes = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer())
      const texPng = gpu.texture('t-png', W, H)
      const upPng = await gpu.begin(texPng, { kind: 'png', bytes: pngBytes })
      while (upPng.step(1000));
      const png0 = await readMip(texPng, 0)
      let pngOff = 0
      for (let t = 0; t < W * H; t++) {
        const rgb = [0, 1, 2].map((k) => img.data[t * 4 + k] / 255 * 2 - 1)
        pngOff = Math.max(pngOff, angle(octDecode(png0.uv[t * 2], png0.uv[t * 2 + 1]), rgb))
      }
      const pngMip1 = worstAngle(await readMip(texPng, 1), cpuMip(png0))

      // 3. Drawn: the lit shader's decode of the built texture, sampled (linear, mipmapped) at texel centres.
      const module = device.createShaderModule({ code: `${NORMAL_OCT_WGSL}
@group(0) @binding(0) var tex: texture_2d<f32>;
@group(0) @binding(1) var smp: sampler;
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}
@fragment fn fs(@builtin(position) at: vec4f) -> @location(0) vec4f {
  return vec4f(nrmOctDecode(textureSample(tex, smp, at.xy / vec2f(${W}.0, ${H}.0)).xy), 1.0);
}` })
      const pipe = await device.createRenderPipelineAsync({ layout: 'auto', vertex: { module, entryPoint: 'vs' }, fragment: { module, entryPoint: 'fs', targets: [{ format: 'rgba32float' }] }, primitive: { topology: 'triangle-list' } })
      const target = device.createTexture({ size: [W, H], format: 'rgba32float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
      const smp = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' })
      const enc = device.createCommandEncoder()
      const pass = enc.beginRenderPass({ colorAttachments: [{ view: target.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] })
      pass.setPipeline(pipe)
      pass.setBindGroup(0, device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: texOct.createView() }, { binding: 1, resource: smp }] }))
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
      // The flat 1 x 1 texel (parts without a map) decodes to (0, 0, 1).
      const flat = await readMip(gpu.flat('t-flat'), 0)
      drawnFlat = octDecode(flat.uv[0], flat.uv[1])
      rb.destroy(); target.destroy(); texOct.destroy(); texPng.destroy()
      await device.queue.onSubmittedWorkDone()
      return { steps, mip0Off, fieldOff, mips, pngOff, pngMip1, drawnOff, drawnFlat, errors }
    } finally {
      device.destroy()
    }
  })

  check(r.errors === 0, `no WebGPU validation errors (${r.errors})`)
  check(r.steps === 12, `the section went up in bands (${r.steps} steps for 45 rows of 4)`)
  check(r.mip0Off <= 2 ** -11, `mip 0 holds the stored values as half floats (off by ${r.mip0Off.toExponential(2)})`)
  check(r.fieldOff < 0.06, `mip 0 decodes to the source field within 0.06 degrees (${r.fieldOff.toFixed(4)})`)
  for (const m of r.mips) check(m.worst < 0.05, `mip ${m.level} (${m.w}x${m.h}) is its parents' unit vectors averaged (worst ${m.worst.toFixed(4)} degrees)`)
  check(r.pngOff < 0.06, `a legacy 8-bit RGB PNG converts to the same encoding (worst ${r.pngOff.toFixed(4)} degrees off rgb * 2 - 1)`)
  check(r.pngMip1 < 0.05, `its mip 1 too (worst ${r.pngMip1.toFixed(4)} degrees)`)
  check(r.drawnOff < 0.01, `drawn through nrmOctDecode, the texture gives the CPU's decode (worst ${r.drawnOff.toFixed(5)} degrees)`)
  check(Math.abs(r.drawnFlat[0]) < 1e-7 && Math.abs(r.drawnFlat[1]) < 1e-7 && Math.abs(r.drawnFlat[2] - 1) < 1e-7, `the flat texel decodes to (0, 0, 1) (${r.drawnFlat.map((v) => v.toFixed(6))})`)
} catch (error) {
  check(false, error.stack ?? String(error))
}

await finish('normal-oct')
