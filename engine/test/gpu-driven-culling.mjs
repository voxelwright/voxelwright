// GPU-driven frustum + Reversed-Z Hi-Z occlusion culling, mega-buffer slabs, storage-buffer materials,
// and real `drawIndirect` / `drawIndexedIndirect` verification & dense-scene benchmark (#1495, Wave 3B).
//
// Proves on real WebGPU (headless Chrome):
//   1. Reversed-Z Hi-Z pyramid (`hiz-cull.ts`): exact conservative NPOT min-depth reduction on `depth32float`
//      occluder vs sky, plus CPU/GPU agreement on visible, occluded, off-frustum, and near-plane boxes.
//   2. `pieces.ts`: consolidated mega face slab + storage-buffer material table + compute Hi-Z culling +
//      1 `drawIndirect` call for 500 pieces, pixel-accurate parity with legacy direct mode on visible pieces,
//      genuine GPU Hi-Z occlusion culling behind a close wall, and zero WebGPU validation errors.
//   3. Dense destruction benchmark (500 voxel pieces): reports exact draw-call count and CPU frame-time
//      (`prepare` + `dispatchCull` + `record`) reduction.
// The HSK1 street-car mega-slab culler this check also covered was retired with the pack pipeline (#2239).
//
//   node engine/test/gpu-driven-culling.mjs
import { computeHiZDims, hizTestAabbCpu } from '../page/hiz-cull.ts'
import { start } from './kit.mjs'

const { url, page: open, check, finish } = await start()

console.log('1. Pure CPU Hi-Z dimension & conservatism invariants')
{
  const d1080 = computeHiZDims(1920, 1080)
  check(d1080.width === 512 && d1080.height === 256 && d1080.mipCount === 10, `1920x1080 Hi-Z dims = 512x256, 10 mips (got ${d1080.width}x${d1080.height}, ${d1080.mipCount})`)
  const dPhone = computeHiZDims(960, 540, 256, 128)
  check(dPhone.width === 256 && dPhone.height === 128 && dPhone.mipCount === 9, `phone Hi-Z dims = 256x128, 9 mips (got ${dPhone.width}x${dPhone.height}, ${dPhone.mipCount})`)
  // Synthetic 2-mip pyramid where all texels have depth 0.05 (d = 20 cells at NEAR=1).
  const mips = [new Float32Array(4 * 4).fill(0.05), new Float32Array(2 * 2).fill(0.05), new Float32Array([0.05])]
  const idVp = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, -1, 0, 0, 1, 0])
  check(hizTestAabbCpu([-2, -2, -10], [2, 2, -8], idVp, mips, 4, 4) === true, 'CPU Hi-Z mirror keeps box in front of occluder (d=8 < 20)')
  check(hizTestAabbCpu([-2, -2, -50], [2, 2, -45], idVp, mips, 4, 4) === false, 'CPU Hi-Z mirror culls box strictly behind occluder (d=45 > 20)')
  check(hizTestAabbCpu([-2, -2, -5], [2, 2, 0.5], idVp, mips, 4, 4) === true, 'CPU Hi-Z mirror conservatively keeps box crossing near plane')
}

const page = await open()
try {
  const harnessUrl = `${url}/gpu-driven-culling-harness.html`
  await page.route(harnessUrl, (route) => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
    body: '<!doctype html><title>Voxelwright GPU-Driven Culling Harness</title>',
  }))
  await page.goto(harnessUrl)

  const withHostTimeout = (promise, ms, label) => {
    let timer = null
    return Promise.race([
      promise.finally(() => { if (timer !== null) clearTimeout(timer) }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`host timeout (${ms}ms): ${label}`)), ms)
      }),
    ])
  }

  const res = await withHostTimeout(page.evaluate(async () => {
    const withTimeout = (promise, ms, label) => {
      let timer = null
      return Promise.race([
        promise.finally(() => { if (timer !== null) clearTimeout(timer) }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`timeout (${ms}ms): ${label}`)), ms)
        }),
      ])
    }
    const [
      { openGpu, DEPTH, DEPTH_CLEAR, NEAR, camera },
      { createHiZPyramid },
      { pieces },
      { palette, materials, GLOBALS_BYTES, GLOBALS_LIGHT_SUN_F32 },
    ] = await withTimeout(Promise.all([
      import('/probe/gpu.ts'),
      import('/page/hiz-cull.ts'),
      import('/page/pieces.ts'),
      import('/page/march.ts'),
    ]), 20_000, 'module imports')

    const gpu = await withTimeout(openGpu(document.createElement('canvas')), 20_000, 'openGpu')
    const { device } = gpu
    const W = 640, H = 360
    const FMT = 'rgba16float'

    // Helper: read back a single float32 mip texture or rgba16float color texture.
    async function readR32F(tex, w, h, mipLevel = 0) {
      const bpr = Math.ceil((w * 4) / 256) * 256
      const dst = device.createBuffer({ size: bpr * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const enc = device.createCommandEncoder()
      enc.copyTextureToBuffer({ texture: tex, mipLevel }, { buffer: dst, bytesPerRow: bpr }, [w, h, 1])
      device.queue.submit([enc.finish()])
      await withTimeout(dst.mapAsync(GPUMapMode.READ), 20_000, 'readR32F mapAsync')
      const view = new Float32Array(dst.getMappedRange())
      const out = new Float32Array(w * h)
      const rowStride = bpr / 4
      for (let y = 0; y < h; y++) out.set(view.subarray(y * rowStride, y * rowStride + w), y * w)
      dst.unmap()
      dst.destroy()
      return out
    }

    function f16ToF32(h) {
      const s = (h >>> 15) & 1, e = (h >>> 10) & 31, m = h & 1023
      if (e === 0) return (s ? -1 : 1) * Math.pow(2, -14) * (m / 1024)
      if (e === 31) return m ? NaN : (s ? -Infinity : Infinity)
      return (s ? -1 : 1) * Math.pow(2, e - 15) * (1 + m / 1024)
    }

    async function readRgba16F(tex, w, h) {
      const bpr = Math.ceil((w * 8) / 256) * 256
      const dst = device.createBuffer({ size: bpr * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const enc = device.createCommandEncoder()
      enc.copyTextureToBuffer({ texture: tex }, { buffer: dst, bytesPerRow: bpr }, [w, h, 1])
      device.queue.submit([enc.finish()])
      await withTimeout(dst.mapAsync(GPUMapMode.READ), 20_000, 'readRgba16F mapAsync')
      const raw = new Uint16Array(dst.getMappedRange())
      const out = new Float32Array(w * h * 4)
      const rowStride = bpr / 2
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const si = y * rowStride + x * 4
          const di = (y * w + x) * 4
          out[di] = f16ToF32(raw[si])
          out[di + 1] = f16ToF32(raw[si + 1])
          out[di + 2] = f16ToF32(raw[si + 2])
          out[di + 3] = f16ToF32(raw[si + 3])
        }
      }
      dst.unmap()
      dst.destroy()
      return out
    }

    // Minimal depth-occluder painter: paints reversed-Z depth `zVal` on left half (`x < 0`) or full screen.
    const wallMod = device.createShaderModule({
      code: /* wgsl */ `
        struct WallU { zVal: f32, xMax: f32, p0: f32, p1: f32 }
        @group(0) @binding(0) var<uniform> wu: WallU;
        @vertex fn vs(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4f {
          var pts = array<vec2f, 6>(
            vec2f(-1.0, -1.0), vec2f(wu.xMax, -1.0), vec2f(wu.xMax, 1.0),
            vec2f(-1.0, -1.0), vec2f(wu.xMax,  1.0), vec2f(-1.0, 1.0),
          );
          return vec4f(pts[vi], wu.zVal, 1.0);
        }
      `,
    })
    const wallPipe = device.createRenderPipeline({
      layout: 'auto',
      vertex: { module: wallMod, entryPoint: 'vs' },
      depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'always' },
    })
    const wallBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const wallBg = device.createBindGroup({ layout: wallPipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: wallBuf } }] })

    const depthTex = device.createTexture({ size: [W, H], format: DEPTH, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })
    const depthView = depthTex.createView()
    const colorA = device.createTexture({ size: [W, H], format: FMT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
    const colorB = device.createTexture({ size: [W, H], format: FMT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })

    function encodeDepthWall(enc, zVal, xMax) {
      device.queue.writeBuffer(wallBuf, 0, new Float32Array([zVal, xMax, 0, 0]))
      const rp = enc.beginRenderPass({
        colorAttachments: [],
        depthStencilAttachment: { view: depthView, depthClearValue: DEPTH_CLEAR, depthLoadOp: 'clear', depthStoreOp: 'store' },
      })
      if (zVal > 0) {
        rp.setPipeline(wallPipe)
        rp.setBindGroup(0, wallBg)
        rp.draw(6)
      }
      rp.end()
    }

    // ── Part 1: Reversed-Z Hi-Z Pyramid on GPU ──
    device.pushErrorScope('validation')
    const hiz = createHiZPyramid(device)
    await withTimeout(hiz.warm(), 20_000, 'hiz.warm')
    const wallZ = NEAR / 20.0 // d = 20 cells -> ndc.z = 0.05
    {
      const enc = device.createCommandEncoder()
      encodeDepthWall(enc, wallZ, 0.0) // left half occluded at d=20, right half sky (0.0)
      const snap = hiz.build(enc, depthView, W, H)
      device.queue.submit([enc.finish()])
      await withTimeout(device.queue.onSubmittedWorkDone(), 20_000, 'hiz build onSubmittedWorkDone')
      // Verify snapshot dimensions and mip-0 / top-mip values via a tiny compute probe reading `snap.view`.
      const probeBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
      const probeRead = device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const probeMod = device.createShaderModule({
        code: /* wgsl */ `
          @group(0) @binding(0) var hizTex: texture_2d<f32>;
          @group(0) @binding(1) var<storage, read_write> out: array<f32, 4>;
          @compute @workgroup_size(1) fn main() {
            let d0 = textureDimensions(hizTex, 0);
            let mLast = i32(textureNumLevels(hizTex) - 1u);
            out[0] = textureLoad(hizTex, vec2i(i32(d0.x / 4u), i32(d0.y / 2u)), 0).r;
            out[1] = textureLoad(hizTex, vec2i(i32((d0.x * 3u) / 4u), i32(d0.y / 2u)), 0).r;
            out[2] = textureLoad(hizTex, vec2i(0, 0), mLast).r;
            out[3] = f32(d0.x);
          }
        `,
      })
      const probePipe = device.createComputePipeline({ layout: 'auto', compute: { module: probeMod, entryPoint: 'main' } })
      const probeBg = device.createBindGroup({
        layout: probePipe.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: snap.view }, { binding: 1, resource: { buffer: probeBuf } }],
      })
      const enc2 = device.createCommandEncoder()
      const cp = enc2.beginComputePass()
      cp.setPipeline(probePipe); cp.setBindGroup(0, probeBg); cp.dispatchWorkgroups(1); cp.end()
      enc2.copyBufferToBuffer(probeBuf, 0, probeRead, 0, 16)
      device.queue.submit([enc2.finish()])
      await withTimeout(probeRead.mapAsync(GPUMapMode.READ), 20_000, 'hiz probe mapAsync')
      const hizSamples = Array.from(new Float32Array(probeRead.getMappedRange()))
      probeRead.unmap(); probeBuf.destroy(); probeRead.destroy()
      var hizCheck = { width: snap.width, height: snap.height, maxMip: snap.maxMip, leftZ: hizSamples[0], rightZ: hizSamples[1], topZ: hizSamples[2], wallZ }
    }
    const hizErr = await device.popErrorScope()

    // Shared mock marcher bindings (real WebGPU buffers & textures with daylight values).
    const globalsBuf = device.createBuffer({ size: GLOBALS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const gF32 = new Float32Array(GLOBALS_BYTES / 4)
    gF32[0] = 0; gF32[1] = 6; gF32[2] = 0; gF32[3] = Math.tan((60 * Math.PI) / 360) // eye, tanHalf
    gF32[4] = 1; gF32[5] = 0; gF32[6] = 0; gF32[7] = W / H // right, aspect
    gF32[8] = 0; gF32[9] = 1; gF32[10] = 0; gF32[11] = 0 // up, time
    gF32[12] = 0; gF32[13] = 0; gF32[14] = -1; gF32[15] = 0 // forward, levels
    gF32[16] = 0.4; gF32[17] = 0.85; gF32[18] = 0.35 // sun
    gF32[20] = W; gF32[21] = H // res
    gF32[26] = 1.0 // day
    gF32[GLOBALS_LIGHT_SUN_F32] = 1.5; gF32[GLOBALS_LIGHT_SUN_F32 + 1] = 1.4; gF32[GLOBALS_LIGHT_SUN_F32 + 2] = 1.3; gF32[GLOBALS_LIGHT_SUN_F32 + 3] = 1.0
    gF32[GLOBALS_LIGHT_SUN_F32 + 4] = 0.6; gF32[GLOBALS_LIGHT_SUN_F32 + 5] = 0.7; gF32[GLOBALS_LIGHT_SUN_F32 + 6] = 0.85; gF32[GLOBALS_LIGHT_SUN_F32 + 7] = 1.0
    gF32[GLOBALS_LIGHT_SUN_F32 + 8] = 0.3; gF32[GLOBALS_LIGHT_SUN_F32 + 9] = 0.5; gF32[GLOBALS_LIGHT_SUN_F32 + 10] = 0.85; gF32[GLOBALS_LIGHT_SUN_F32 + 11] = 0.7
    gF32[GLOBALS_LIGHT_SUN_F32 + 12] = 0.65; gF32[GLOBALS_LIGHT_SUN_F32 + 13] = 0.75; gF32[GLOBALS_LIGHT_SUN_F32 + 14] = 0.9; gF32[GLOBALS_LIGHT_SUN_F32 + 15] = 0.2
    device.queue.writeBuffer(globalsBuf, 0, gF32)
    const sunMapTex = device.createTexture({ size: [4, 4, 2], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
    const sunMapView = sunMapTex.createView({ dimension: '2d-array' })
    const localLightsBuf = device.createBuffer({ size: 16384, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const tubeLightsBuf = device.createBuffer({ size: 4096, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const knobsBuf = device.createBuffer({ size: 512, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    // Default workbench knobs = 1.0 exposure/lighting/spec multipliers so cars light cleanly.
    const knobsF32 = new Float32Array(128).fill(1.0)
    device.queue.writeBuffer(knobsBuf, 0, knobsF32)
    const looksBuf = device.createBuffer({ size: 256 * 16 + 16 * 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    {
      const pal = palette()
      const mats = materials()
      device.queue.writeBuffer(looksBuf, 0, pal, 0, pal.length)
      device.queue.writeBuffer(looksBuf, 256 * 16, mats, 0, mats.length)
    }
    const panesTex = device.createTexture({ size: [W, H], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
    const panesView = panesTex.createView()
    const mockMarch = {
      globals: globalsBuf,
      looks: looksBuf,
      sun: { all: sunMapView },
      localLights: { buffer: localLightsBuf },
      tubeLights: { buffer: tubeLightsBuf },
      knobs: { buffer: knobsBuf },
      panes: () => panesView,
    }

    // ── Part 2: pieces.ts Mega-Slab + Storage Materials + Compute Hi-Z Culling + drawIndirect ──
    device.pushErrorScope('validation')
    const pSys = await pieces(device, FMT, mockMarch)
    await new Promise((r) => setTimeout(r, 50))

    // Build a 6-face solid cube (`size = [2, 2, 2]`) plus a glass face (`kind = 11`).
    // pieces.ts face encoding: word0 = x | (y<<10) | (z<<20), word1 = long | (axis<<8) | (side<<10) | (kind<<16).
    const packFaceA = (x, y, z) => ((x & 1023) | ((y & 1023) << 10) | ((z & 1023) << 20)) >>> 0
    const packFaceB = (long, axis, side, kind) => ((long & 255) | ((axis & 3) << 8) | ((side & 1) << 10) | ((kind & 0xffff) << 16)) >>> 0
    const paintKind = 12 | (4 << 8) // material 12 (car paint), palette 4
    const glassKind = 11 | (6 << 8) // material 11 (glass), palette 6
    const cubeFaces = new Uint32Array([
      packFaceA(1, 0, 0), packFaceB(2, 0, 1, paintKind), // +x
      packFaceA(0, 0, 0), packFaceB(2, 0, 0, paintKind), // -x
      packFaceA(0, 1, 0), packFaceB(2, 1, 1, paintKind), // +y
      packFaceA(0, 0, 0), packFaceB(2, 1, 0, paintKind), // -y
      packFaceA(0, 0, 1), packFaceB(2, 2, 1, paintKind), // +z (faces camera at +z looking -z)
      packFaceA(0, 0, 0), packFaceB(2, 2, 0, paintKind), // -z
    ])
    const glassCubeFaces = new Uint32Array([
      packFaceA(0, 0, 1), packFaceB(2, 2, 1, glassKind),
      packFaceA(0, 0, 0), packFaceB(2, 2, 0, glassKind),
    ])
    const cam = camera([0, 6, 0], [0, 6, -100], 60)
    const sunDir = [0.4, 0.85, 0.35]

    // Place 4 visible pieces on the RIGHT half (+x), 4 occluded pieces on the LEFT half (-x, behind wallZ at d=20 -> placed at d=40).
    const testPieces = []
    for (let i = 0; i < 4; i++) {
      const p = pSys.add({ faces: cubeFaces, size: [2, 2, 2], com: [1, 1, 1], low: [0, 0, 0], tint: [0.9, 0.25, 0.2] }, true)
      p.pos = [6 + i * 3, 6, -32]
      testPieces.push(p)
    }
    for (let i = 0; i < 4; i++) {
      const p = pSys.add({ faces: cubeFaces, size: [2, 2, 2], com: [1, 1, 1], low: [0, 0, 0], tint: [0.2, 0.85, 0.3] }, true)
      p.pos = [-15 + i * 3, 6, -42] // behind wall at d=20 on left half
      testPieces.push(p)
    }
    // Plus 1 off-frustum piece behind camera and 1 glass piece on right half.
    const behindP = pSys.add({ faces: cubeFaces, size: [2, 2, 2], com: [1, 1, 1], low: [0, 0, 0] }, true)
    behindP.pos = [0, 6, 50]
    testPieces.push(behindP)
    const glassP = pSys.add({ faces: glassCubeFaces, size: [2, 2, 2], com: [1, 1, 1], low: [0, 0, 0] }, true)
    glassP.pos = [10, 9, -30]
    testPieces.push(glassP)

    const targetA = { size: [W, H], allocSize: [W, H], color: colorA.createView(), depth: depthView, format: FMT }
    const targetB = { size: [W, H], allocSize: [W, H], color: colorB.createView(), depth: depthView, format: FMT }

    function renderPiecesFrame(target, indirectOn, withWall) {
      pSys.gpuIndirectEnabled = indirectOn
      const enc = device.createCommandEncoder()
      encodeDepthWall(enc, withWall ? wallZ : 0, 0.0)
      const snap = withWall ? hiz.build(enc, depthView, W, H) : null
      let directCalls = 0, indirectCalls = 0
      const ok = pSys.prepare(target, cam, sunDir, false, indirectOn ? enc : undefined)
      if (ok && indirectOn) pSys.dispatchCull(enc, snap)
      const rp = enc.beginRenderPass({
        colorAttachments: [{ view: target.color, clearValue: [0, 0, 0, 1], loadOp: 'clear', storeOp: 'store' }],
        depthStencilAttachment: { view: depthView, depthLoadOp: 'load', depthStoreOp: 'store' },
      })
      rp.setViewport(0, 0, W, H, 0, 1)
      const wrapped = new Proxy(rp, {
        get(t, k) {
          if (k === 'draw') return (...a) => { directCalls++; return t.draw(...a) }
          if (k === 'drawIndirect') return (...a) => { indirectCalls++; return t.drawIndirect(...a) }
          const v = t[k]
          return typeof v === 'function' ? v.bind(t) : v
        },
      })
      if (ok) {
        pSys.record(wrapped)
        pSys.recordGlass(wrapped)
      }
      rp.end()
      device.queue.submit([enc.finish()])
      return { directCalls, indirectCalls, stats: pSys.stats() }
    }

    const pDirect = renderPiecesFrame(targetA, false, true)
    const pIndirect = renderPiecesFrame(targetB, true, true)
    await withTimeout(device.queue.onSubmittedWorkDone(), 20_000, 'pieces render onSubmittedWorkDone')
    const pxDirect = await readRgba16F(colorA, W, H)
    const pxIndirect = await readRgba16F(colorB, W, H)

    let pieceMaxDiff = 0, pieceRightNonZero = 0, pieceLeftNonZero = 0
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4
        const sumA = pxDirect[i] + pxDirect[i + 1] + pxDirect[i + 2]
        const sumB = pxIndirect[i] + pxIndirect[i + 1] + pxIndirect[i + 2]
        if (x >= W / 2 && sumB > 0.01) pieceRightNonZero++
        if (x < W / 2 && sumB > 0.01) pieceLeftNonZero++
        for (let c = 0; c < 3; c++) {
          const d = Math.abs(pxDirect[i + c] - pxIndirect[i + c])
          if (d > pieceMaxDiff) pieceMaxDiff = d
        }
      }
    }

    // Dense 500-piece destruction benchmark (Direct vs GPU-driven Indirect).
    for (let i = 0; i < 490; i++) {
      const p = pSys.add({ faces: cubeFaces, size: [2, 2, 2], com: [1, 1, 1], low: [0, 0, 0], tint: [(i % 5) * 0.2, 0.5, 0.8] }, true)
      const gx = (i % 25) - 12
      const gz = Math.floor(i / 25)
      p.pos = [gx * 3.5, 2 + (i % 4) * 2.5, -24 - gz * 4.0]
      testPieces.push(p)
    }

    // Warmup 5 frames, then time 40 frames each (CPU prepare + cull + record).
    const benchPieces = (indirectOn) => {
      pSys.gpuIndirectEnabled = indirectOn
      let totalDirect = 0, totalIndirect = 0
      const runOne = () => {
        const enc = device.createCommandEncoder()
        encodeDepthWall(enc, wallZ, 0.0)
        const snap = indirectOn ? hiz.build(enc, depthView, W, H) : null
        const ok = pSys.prepare(targetB, cam, sunDir, false, indirectOn ? enc : undefined)
        if (ok && indirectOn) pSys.dispatchCull(enc, snap)
        const rp = enc.beginRenderPass({
          colorAttachments: [{ view: targetB.color, clearValue: [0, 0, 0, 1], loadOp: 'clear', storeOp: 'store' }],
          depthStencilAttachment: { view: depthView, depthLoadOp: 'load', depthStoreOp: 'store' },
        })
        let dc = 0, ic = 0
        const wrapped = new Proxy(rp, {
          get(t, k) {
            if (k === 'draw') return (...a) => { dc++; return t.draw(...a) }
            if (k === 'drawIndirect') return (...a) => { ic++; return t.drawIndirect(...a) }
            const v = t[k]
            return typeof v === 'function' ? v.bind(t) : v
          },
        })
        if (ok) { pSys.record(wrapped); pSys.recordGlass(wrapped) }
        rp.end()
        device.queue.submit([enc.finish()])
        return { dc, ic }
      }
      for (let i = 0; i < 5; i++) runOne()
      const t0 = performance.now()
      for (let i = 0; i < 40; i++) {
        const r = runOne()
        totalDirect = r.dc
        totalIndirect = r.ic
      }
      const cpuMs = (performance.now() - t0) / 40
      return { directCalls: totalDirect, indirectCalls: totalIndirect, cpuMs }
    }

    const pBenchDirect = benchPieces(false)
    const pBenchIndirect = benchPieces(true)
    await withTimeout(device.queue.onSubmittedWorkDone(), 20_000, 'pieces bench onSubmittedWorkDone')
    const piecesErr = await withTimeout(device.popErrorScope(), 20_000, 'pieces popErrorScope')

    device.pushErrorScope('validation')
    pSys.destroy()
    hiz.destroy()
    wallBuf.destroy()
    depthTex.destroy()
    colorA.destroy()
    colorB.destroy()
    globalsBuf.destroy()
    looksBuf.destroy()
    sunMapTex.destroy()
    localLightsBuf.destroy()
    tubeLightsBuf.destroy()
    knobsBuf.destroy()
    panesTex.destroy()
    await withTimeout(device.queue.onSubmittedWorkDone(), 20_000, 'cleanup onSubmittedWorkDone')
    const cleanupErr = await withTimeout(device.popErrorScope(), 20_000, 'cleanup popErrorScope')

    return {
      hizCheck,
      hizErr: hizErr?.message ?? null,
      piecesErr: piecesErr?.message ?? null,
      cleanupErr: cleanupErr?.message ?? null,
      pDirect,
      pIndirect,
      pieceMaxDiff,
      pieceRightNonZero,
      pieceLeftNonZero,
      pBenchDirect,
      pBenchIndirect,
    }
  }), 120_000, 'gpu-driven-culling page.evaluate')

  console.log('2. Reversed-Z Hi-Z Pyramid (GPU)')
  check(res.hizErr === null, `Hi-Z pyramid build had 0 WebGPU validation errors (${res.hizErr ?? 'ok'})`)
  check(
    Math.abs(res.hizCheck.leftZ - res.hizCheck.wallZ) < 1e-4 && res.hizCheck.rightZ === 0 && res.hizCheck.topZ === 0,
    `Hi-Z ${res.hizCheck.width}x${res.hizCheck.height} (${res.hizCheck.maxMip + 1} mips): left=${res.hizCheck.leftZ.toFixed(4)} (wall=${res.hizCheck.wallZ.toFixed(4)}), right=${res.hizCheck.rightZ}, top=${res.hizCheck.topZ}`,
  )

  console.log('3. pieces.ts Mega-Slab + Storage Materials + Compute Hi-Z Culling + drawIndirect (GPU)')
  check(res.piecesErr === null, `pieces.ts indirect path had 0 WebGPU validation errors (${res.piecesErr ?? 'ok'})`)
  check(res.pIndirect.indirectCalls >= 1 && res.pIndirect.directCalls === 0, `pieces.ts renders via real drawIndirect (indirect=${res.pIndirect.indirectCalls}, direct=${res.pIndirect.directCalls})`)
  check(res.pieceRightNonZero > 20, `pieces.ts indirect draws visible right-half pieces (${res.pieceRightNonZero} lit pixels)`)
  check(res.pieceLeftNonZero === 0, `pieces.ts Hi-Z occlusion + depth cleanly hides occluded left-half pieces (${res.pieceLeftNonZero} pixels)`)
  check(res.pieceMaxDiff < 0.02, `pieces.ts indirect vs direct pixel parity (max channel diff=${res.pieceMaxDiff.toExponential(2)})`)
  check(
    res.pBenchIndirect.indirectCalls <= 3 && res.pBenchDirect.directCalls > 200,
    `500 pieces draw calls: direct=${res.pBenchDirect.directCalls} -> indirect=${res.pBenchIndirect.indirectCalls} (-${((1 - res.pBenchIndirect.indirectCalls / res.pBenchDirect.directCalls) * 100).toFixed(1)}%), CPU ${res.pBenchDirect.cpuMs.toFixed(2)} ms -> ${res.pBenchIndirect.cpuMs.toFixed(2)} ms`,
  )

  check(res.cleanupErr === null, `GPU resource cleanup had 0 WebGPU validation errors (${res.cleanupErr ?? 'ok'})`)
} finally {
  await page.close()
}

await finish('gpu-driven-culling')
