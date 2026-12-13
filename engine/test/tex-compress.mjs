// Real WebGPU round-trip quality & validation test for GPU texture compression (engine/page/tex-compress.ts, #1613).
// Verifies ASTC 4x4, ASTC 6x6, and BC7 Mode 6 (whichever the host adapter exposes) with band-sliced mip chains,
// hardware texture sampling readback PSNR (>= 30 dB), VRAM savings (4x-9x), zero WebGPU validation errors, and clean teardown.
//
//   node engine/test/tex-compress.mjs [--headed]
import { start } from './kit.mjs'

const { url, page: open, check, failures, finish } = await start()
try {
  const page = await open()
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(String(e)))
  await page.route('**/tex-compress-test', (r) => r.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body></body></html>' }))
  await page.goto(`${url}/tex-compress-test`)

  const result = await page.evaluate(async () => {
    const { openGpu } = await import('/probe/gpu.ts')
    const { getTextureCompressor, compressedMipChainBytes } = await import('/page/tex-compress.ts')
    const gpu = await openGpu()
    const { device } = gpu
    const comp = getTextureCompressor(device)

    // Build a rich 128x128 synthetic test image (gradients, paint stripes, alpha ramp) + full mip chain.
    const W = 128, H = 128
    const makeCanvas = (w, h, withAlpha) => {
      const c = new OffscreenCanvas(w, h)
      const ctx = c.getContext('2d')
      const img = ctx.createImageData(w, h)
      const d = img.data
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4
          const u = x / w, v = y / h
          if (y >= h / 2 && x >= w / 2) {
            // Anti-correlated red (255,0,0) vs cyan (0,200,200) ramp: triggers ASTC CEM 8/12 blue-contraction if endpoints aren't sum-ordered (#1613).
            const p = x % 24
            const t = p < 12 ? p / 11 : (23 - p) / 11
            d[i + 0] = Math.round(255 * t)
            d[i + 1] = Math.round(200 * (1 - t))
            d[i + 2] = Math.round(200 * (1 - t))
            d[i + 3] = withAlpha ? Math.round(48 + 207 * t) : 255
          } else {
            const wave = Math.sin(u * Math.PI * 6) * 0.5 + 0.5
            d[i + 0] = Math.round(30 + 200 * u)
            d[i + 1] = Math.round(40 + 180 * v)
            d[i + 2] = Math.round(25 + 190 * wave)
            d[i + 3] = withAlpha ? Math.round(64 + 191 * ((u + v) * 0.5)) : 255
          }
        }
      }
      ctx.putImageData(img, 0, 0)
      return { canvas: c, pixels: d }
    }

    const buildMips = async (srcCanvas) => {
      const mips = Math.floor(Math.log2(Math.max(srcCanvas.width, srcCanvas.height))) + 1
      const full = await createImageBitmap(srcCanvas, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' })
      const list = [full]
      for (let m = 1; m < mips; m++) {
        list.push(await createImageBitmap(full, {
          resizeWidth: Math.max(1, srcCanvas.width >> m),
          resizeHeight: Math.max(1, srcCanvas.height >> m),
          resizeQuality: 'high',
          colorSpaceConversion: 'none',
          premultiplyAlpha: 'none',
        }))
      }
      return list
    }

    // Simple fullscreen sample-to-rgba8unorm pipeline to read back hardware-decoded compressed texels.
    const readMod = device.createShaderModule({
      label: 'tex-compress-readback',
      code: /* wgsl */ `
        @group(0) @binding(0) var t: texture_2d<f32>;
        @group(0) @binding(1) var s: sampler;
        @vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
          let p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0))[i];
          return vec4f(p, 0.0, 1.0);
        }
        @fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
          let uv = pos.xy / vec2f(${W}.0, ${H}.0);
          return textureSampleLevel(t, s, uv, 0.0);
        }
      `,
    })
    const readPipe = device.createRenderPipeline({
      label: 'tex-compress-readback',
      layout: 'auto',
      vertex: { module: readMod, entryPoint: 'vs' },
      fragment: { module: readMod, entryPoint: 'fs', targets: [{ format: 'rgba8unorm' }] },
    })
    const readSamp = device.createSampler({ magFilter: 'linear', minFilter: 'linear' })
    const rt = device.createTexture({
      label: 'tex-compress-rt',
      size: [W, H],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    })
    const bpr = Math.ceil((W * 4) / 256) * 256
    const readBuf = device.createBuffer({ label: 'tex-compress-rb', size: bpr * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })

    async function readbackPsnr(tex, refPixels, checkAlpha) {
      const enc = device.createCommandEncoder()
      const pass = enc.beginRenderPass({ colorAttachments: [{ view: rt.createView(), loadOp: 'clear', storeOp: 'store' }] })
      pass.setPipeline(readPipe)
      pass.setBindGroup(0, device.createBindGroup({
        layout: readPipe.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: tex.createView() }, { binding: 1, resource: readSamp }],
      }))
      pass.draw(3)
      pass.end()
      enc.copyTextureToBuffer({ texture: rt }, { buffer: readBuf, bytesPerRow: bpr }, [W, H])
      device.queue.submit([enc.finish()])
      await readBuf.mapAsync(GPUMapMode.READ)
      const got = new Uint8Array(readBuf.getMappedRange()).slice()
      readBuf.unmap()
      let mse = 0, count = 0
      const chans = checkAlpha ? 4 : 3
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const ri = (y * W + x) * 4
          const gi = y * bpr + x * 4
          for (let c = 0; c < chans; c++) {
            const diff = got[gi + c] - refPixels[ri + c]
            mse += diff * diff
            count++
          }
        }
      }
      mse /= Math.max(1, count)
      const psnr = mse === 0 ? 99 : 10 * Math.log10((255 * 255) / mse)
      return { psnr, mse }
    }

    const cases = []
    const runCodec = async (label, spec, withAlpha) => {
      const { canvas, pixels } = makeCanvas(W, H, withAlpha)
      const bitmaps = await buildMips(canvas)
      device.pushErrorScope('validation')
      const tex = device.createTexture({
        label: `test-${label}`,
        size: [spec.width, spec.height],
        format: spec.format,
        mipLevelCount: spec.mipLevelCount,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      })
      // Use a small band cap (16384 px = 128 rows? Use 4096 px = 32 rows) to force multi-band encoding.
      comp.encodeMipChain(bitmaps, tex, spec, 4096)
      const { psnr } = await readbackPsnr(tex, pixels, withAlpha)
      const valErr = await device.popErrorScope()
      const bytes = compressedMipChainBytes(spec)
      const rawBytes = Math.round(W * H * 4 * (4 / 3))
      tex.destroy()
      for (const b of bitmaps) b.close()
      cases.push({ label, format: spec.format, psnr: Math.round(psnr * 10) / 10, bytes, ratio: Math.round((rawBytes / bytes) * 10) / 10, valErr: valErr ? valErr.message : null })
    }

    if (gpu.canAstc) {
      const spec4 = { format: 'astc-4x4-unorm', blockW: 4, blockH: 4, bytesPerBlock: 16, width: W, height: H, mipLevelCount: 8, compressed: true, codec: 'astc-4x4' }
      const dw6 = Math.floor(W / 6) * 6, dh6 = Math.floor(H / 6) * 6
      const spec6 = { format: 'astc-6x6-unorm', blockW: 6, blockH: 6, bytesPerBlock: 16, width: dw6, height: dh6, mipLevelCount: Math.floor(Math.log2(dw6)) + 1, compressed: true, codec: 'astc-6x6' }
      await runCodec('astc-4x4-opaque', spec4, false)
      await runCodec('astc-4x4-alpha', spec4, true)
      await runCodec('astc-6x6-opaque', spec6, false)
      await runCodec('astc-6x6-alpha', spec6, true)
    }
    if (gpu.canBc) {
      const specBc = { format: 'bc7-rgba-unorm', blockW: 4, blockH: 4, bytesPerBlock: 16, width: W, height: H, mipLevelCount: 8, compressed: true, codec: 'bc7' }
      await runCodec('bc7-opaque', specBc, false)
      await runCodec('bc7-alpha', specBc, true)
    }

    const chosenAlbedo = comp.choose(2048, 2048, true, 'albedo')
    const chosenDetail = comp.choose(2048, 2048, false, 'detail')
    comp.destroy()
    rt.destroy()
    readBuf.destroy()
    return {
      canAstc: gpu.canAstc,
      canBc: gpu.canBc,
      chosenAlbedo: { format: chosenAlbedo.format, width: chosenAlbedo.width, bytes: compressedMipChainBytes(chosenAlbedo) },
      chosenDetail: { format: chosenDetail.format, width: chosenDetail.width, bytes: compressedMipChainBytes(chosenDetail) },
      cases,
      faults: gpu.faults,
    }
  })

  console.log(`tex-compress: canAstc=${result.canAstc} canBc=${result.canBc}`)
  console.log(`  2K albedo -> ${result.chosenAlbedo.format} (${result.chosenAlbedo.width}px, ${(result.chosenAlbedo.bytes / 1048576).toFixed(2)} MiB)`)
  console.log(`  2K detail -> ${result.chosenDetail.format} (${result.chosenDetail.width}px, ${(result.chosenDetail.bytes / 1048576).toFixed(2)} MiB)`)
  for (const c of result.cases) {
    console.log(`  ${c.label.padEnd(18)} ${c.format.padEnd(20)} PSNR=${c.psnr} dB  ratio=${c.ratio}x  err=${c.valErr ?? 'none'}`)
  }

  check(pageErrors.length === 0, `no page errors: ${pageErrors.join('; ')}`)
  check(result.faults.length === 0, `no GPU faults: ${result.faults.join('; ')}`)
  check(result.canAstc || result.canBc, 'adapter supports ASTC or BC7')
  for (const c of result.cases) {
    check(c.valErr === null, `${c.label}: zero WebGPU validation errors (${c.valErr})`)
    check(c.psnr >= 30, `${c.label}: round-trip PSNR ${c.psnr} dB >= 30 dB`)
    check(c.ratio >= 3.5, `${c.label}: VRAM compression ratio ${c.ratio}x >= 3.5x`)
  }
} finally {
  await finish()
}
process.exit(failures() ? 1 : 0)
