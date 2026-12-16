// #1768 (Phase 6): Real WebGPU regression & benchmark suite measuring:
//   1. Wavefront secondary-ray compaction + 256-bin direction/tile sorting (diffuse, specular, AO):
//      monotonic bucket order, 1-to-1 active pixel permutation, sorted-vs-unsorted parity,
//      and honest interleaved GPU timing on the host adapter.
//   2. Optional 6-axis NAADF coarse secondary-ray acceleration over 4^3 paged bricks:
//      strict conservatism (0 missed solid voxels / 0 false hits vs brute-force brick DDA),
//      step-count reduction, incremental wall-breach rebuild, and honest interleaved A/B timing.
//   3. 32-bit WebGPU SHaRC + Split Radiance Cascades on changing geometry:
//      sealed-room zero light-leakage across a thin wall, immediate Frame-0 breach response,
//      <= 15-frame (250 ms @ 60 Hz) convergence to >= 90% steady state, multi-bounce color bleeding,
//      wall re-seal ghost cleanup, SF 516k/664k large-coordinate stability, and per-pass GPU timing.
//   4. LOD & disocclusion-aware ReSTIR (`restir.ts`):
//      smooth L0 <-> L1 cascade transition vs L0 -> L2 rejection, Frame-0 wall-breach lighting recovery
//      and Frame-0 slab-drop shadow occlusion under a still camera (vel = 0), disocclusion spatial
//      stabilization, and honest overhead measurement.
//   5. Quality-tier scaling (`min` -> `ultra` + `phone`) and clean GPU teardown (0 validation errors).
//
//   node engine/test/phase6-gi-rays-gpu.mjs

import { start } from './kit.mjs'
import { packNaadfWord, unpackNaadfWord } from '../page/secondary-accel.ts'
import { octBin64Cpu } from '../page/secondary-rays.ts'
import { sharcHashWorldCell } from '../page/sharc-gi.ts'
import { parsePhase6GiQuery, phase6GiSpecFor, QUALITY_TIERS } from '../page/perf-mode.ts'

const { url, page: open, check, failures, finish } = await start('phase6-gi-rays-gpu')

try {
  // ── 1. Node-side deterministic unit & scaling checks ──
  {
    const packed = packNaadfWord(17, 31, 4, 19, 0, 28, false, true)
    const u = unpackNaadfWord(packed)
    check(
      u.nx === 17 && u.px === 31 && u.ny === 4 && u.py === 19 && u.nz === 0 && u.pz === 28 && !u.occupied && u.valid,
      'NAADF 32-bit 6-axis empty-box pack/unpack round-trips cleanly',
    )
    const occWord = packNaadfWord(0, 0, 0, 0, 0, 0, true, true)
    const uo = unpackNaadfWord(occWord)
    check(uo.occupied && uo.valid, 'NAADF occupied+valid flag bits round-trip')
  }

  {
    const dirs = [
      [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
      [0.577, 0.577, 0.577], [-0.577, 0.577, -0.577], [0.577, -0.577, -0.577], [-0.577, -0.577, 0.577],
    ]
    const bins = new Set()
    let allInBounds = true
    for (const [dx, dy, dz] of dirs) {
      const b = octBin64Cpu(dx, dy, dz)
      if (b < 0 || b >= 64) allInBounds = false
      bins.add(b)
    }
    check(allInBounds && bins.size >= 8, `octBin64Cpu maps unit directions cleanly into [0..63] (${bins.size} distinct bins)`)
  }

  {
    // Verify 6-face separation and SF large-coordinate stability in SHaRC 32-bit hash.
    const mask = 65535
    const posX = sharcHashWorldCell(129000, 80, 166000, 0, 0, mask)
    const negX = sharcHashWorldCell(129000, 80, 166000, 1, 0, mask)
    const posY = sharcHashWorldCell(129000, 80, 166000, 2, 0, mask)
    check(
      posX.sig !== 0 && negX.sig !== 0 && (posX.slot0 !== negX.slot0 || posX.sig !== negX.sig) && (posX.sig !== posY.sig),
      '32-bit SHaRC hash separates opposite thin-wall faces (+X vs -X vs +Y) at SF coordinates',
    )
  }

  {
    // Quality-tier scaling & opt-in comparison gate checks.
    for (const tier of QUALITY_TIERS) {
      const phoneSpec = phase6GiSpecFor(tier, true, true)
      check(
        !phoneSpec.wavefrontRaySort && !phoneSpec.naadfAccel && !phoneSpec.sharcGi && !phoneSpec.splitRadianceCascades && !phoneSpec.restirLodAware && phoneSpec.sharcCapacity === 0,
        `phone tier '${tier}' keeps heavy Phase 6 GI/rays strictly OFF even when opted in`,
      )
    }
    const minSpec = phase6GiSpecFor('min', false, true)
    const medSpec = phase6GiSpecFor('med', false, true)
    const highOff = phase6GiSpecFor('high', false, false)
    const highOn = phase6GiSpecFor('high', false, true)
    const ultraOn = phase6GiSpecFor('ultra', false, true)
    check(
      !minSpec.sharcGi && !minSpec.naadfAccel && !medSpec.sharcGi && !medSpec.naadfAccel,
      'desktop min/med tiers keep heavy Phase 6 GI/NAADF strictly OFF',
    )
    check(
      !highOff.sharcGi && !highOff.wavefrontRaySort && !highOff.naadfAccel && highOff.restirLodAware,
      'desktop high keeps heavy Phase 6 passes opt-in (0 B VRAM by default) while enabling zero-cost LOD-aware ReSTIR',
    )
    check(
      highOn.wavefrontRaySort && highOn.naadfAccel && highOn.naadfCascades === 1 && highOn.sharcGi && highOn.sharcCapacity === 65536 && highOn.splitRadianceCascades
      && ultraOn.naadfCascades === 2 && ultraOn.sharcCapacity === 131072 && ultraOn.spp === 2 && ultraOn.maxSteps > highOn.maxSteps,
      'desktop high -> ultra scales NAADF cascades (1->2), SHaRC capacity (64k->128k), spp (1->2), and maxSteps monotonically',
    )
    const q = parsePhase6GiQuery('?gi_phase6=1&naadf=0&restir_lod=1')
    const qSpec = phase6GiSpecFor('high', false, q)
    check(q.optedIn && !qSpec.naadfAccel && qSpec.sharcGi && qSpec.wavefrontRaySort && qSpec.restirLodAware,
      'parsePhase6GiQuery honors fine-grained A/B comparison flags (?gi_phase6=1&naadf=0)')
  }

  // ── 2. Real WebGPU Browser Regression & Benchmark Suite ──
  const page = await open({ size: [640, 360], dpr: 1 })
  await page.route('**/phase6-gi-rays-gpu', (r) => r.fulfill({
    contentType: 'text/html; charset=utf-8',
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
    body: '<!doctype html><title>Phase 6 GI & Secondary Rays GPU Benchmark</title>',
  }))
  await page.goto(`${url}/phase6-gi-rays-gpu`)

  const result = await page.evaluate(async () => {
    const { openGpu } = await import('/probe/gpu.ts')
    const {
      NaadfBrickAccel,
      NAADF_BRICKS_PER_CASCADE,
      NAADF_COMMON_WGSL,
      NAADF_DIM_X,
      NAADF_DIM_Y,
      NAADF_DIM_Z,
    } = await import('/page/secondary-accel.ts')
    const {
      WavefrontSecondaryRays,
      RAY_KIND_DIFFUSE,
      RAY_KIND_SPECULAR,
      RAY_KIND_AO,
      RAY_RECORD_BYTES,
      octBin64Cpu,
    } = await import('/page/secondary-rays.ts')
    const { SharcRadianceCache, sharcHashWorldCell } = await import('/page/sharc-gi.ts')
    const { SHARC_TRACE_WGSL, SHARC_RESOLVE_WGSL, SHARC_ENTRY_BYTES } = await import('/page/sharc-gi-wgsl.ts')
    const { createRestirDI, createRestirLightBuffer } = await import('/page/restir.ts')
    const { Phase6GiController } = await import('/page/phase6-gi.ts')
    const { GLOBALS_BYTES } = await import('/page/march/config.ts')

    const gpu = await openGpu()
    const device = gpu.device
    const adapterInfo = gpu.adapter?.info?.architecture || gpu.adapter?.info?.device || gpu.adapter?.info?.vendor || 'webgpu'
    const canTime = device.features.has('timestamp-query')

    device.pushErrorScope('validation')

    // Helper: read GPU buffer into ArrayBuffer copy.
    const readBuf = async (src, bytes) => {
      const stage = device.createBuffer({ size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const enc = device.createCommandEncoder()
      enc.copyBufferToBuffer(src, 0, stage, 0, bytes)
      device.queue.submit([enc.finish()])
      await stage.mapAsync(GPUMapMode.READ)
      const out = stage.getMappedRange().slice(0)
      stage.unmap()
      stage.destroy()
      return out
    }

    // Helper: decode f16 to f32.
    const f16ToF32 = (h) => {
      const s = (h & 0x8000) >> 15
      const e = (h & 0x7c00) >> 10
      const f = h & 0x03ff
      if (e === 0) return (s ? -1 : 1) * Math.pow(2, -14) * (f / 1024)
      if (e === 31) return f ? NaN : (s ? -Infinity : Infinity)
      return (s ? -1 : 1) * Math.pow(2, e - 15) * (1 + f / 1024)
    }

    // Helper: read rgba16float 2D texture into Float32Array [r,g,b,a, ...].
    const readTexHalf = async (tex, w, h) => {
      const bpr = Math.ceil((w * 8) / 256) * 256
      const stage = device.createBuffer({ size: bpr * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const enc = device.createCommandEncoder()
      enc.copyTextureToBuffer({ texture: tex }, { buffer: stage, bytesPerRow: bpr }, [w, h, 1])
      device.queue.submit([enc.finish()])
      await stage.mapAsync(GPUMapMode.READ)
      const u16 = new Uint16Array(stage.getMappedRange())
      const out = new Float32Array(w * h * 4)
      const stride = bpr / 2
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const si = y * stride + x * 4
          const di = (y * w + x) * 4
          out[di] = f16ToF32(u16[si])
          out[di + 1] = f16ToF32(u16[si + 1])
          out[di + 2] = f16ToF32(u16[si + 2])
          out[di + 3] = f16ToF32(u16[si + 3])
        }
      }
      stage.unmap()
      stage.destroy()
      return out
    }

    // Helper: measure GPU pass duration honestly (timestamps when supported, else wall-clock queue drain).
    const measureBatch = async (iters, recordFn) => {
      const qs = canTime ? device.createQuerySet({ type: 'timestamp', count: 2 }) : null
      const resolveBuf = canTime ? device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }) : null
      const readTs = canTime ? device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }) : null
      const samples = []
      for (let i = 0; i < iters; i++) {
        const enc = device.createCommandEncoder()
        const t0 = performance.now()
        recordFn(enc, i, qs ? { querySet: qs, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } : undefined)
        if (qs && resolveBuf && readTs) {
          enc.resolveQuerySet(qs, 0, 2, resolveBuf, 0)
          enc.copyBufferToBuffer(resolveBuf, 0, readTs, 0, 16)
        }
        device.queue.submit([enc.finish()])
        await device.queue.onSubmittedWorkDone()
        const wallMs = performance.now() - t0
        if (readTs) {
          await readTs.mapAsync(GPUMapMode.READ)
          const ts = new BigUint64Array(readTs.getMappedRange())
          const dtNs = Number(ts[1] - ts[0])
          readTs.unmap()
          samples.push(dtNs > 0 && dtNs < 1e9 ? dtNs / 1e6 : wallMs)
        } else {
          samples.push(wallMs)
        }
      }
      qs?.destroy()
      resolveBuf?.destroy()
      readTs?.destroy()
      samples.sort((a, b) => a - b)
      return samples[samples.length >> 1]
    }

    // Helper: pack RGB565 + 4-bit emissive.
    const packRgb565 = (r, g, b, emi = 0) => {
      const r5 = Math.max(0, Math.min(31, Math.round(Math.pow(r, 1 / 2.2) * 31)))
      const g6 = Math.max(0, Math.min(63, Math.round(Math.pow(g, 1 / 2.2) * 63)))
      const b5 = Math.max(0, Math.min(31, Math.round(Math.pow(b, 1 / 2.2) * 31)))
      return ((r5 << 11) | (g6 << 5) | b5 | ((emi & 15) << 16)) >>> 0
    }

    // Helper: set single voxel in 64x32x64 brick occupancy array (each brick is 4x4x4 voxels).
    const setVoxel = (occU32, colU32, vx, vy, vz, colorWord) => {
      if (vx < 0 || vy < 0 || vz < 0 || vx >= NAADF_DIM_X * 4 || vy >= NAADF_DIM_Y * 4 || vz >= NAADF_DIM_Z * 4) return
      const bx = vx >> 2, by = vy >> 2, bz = vz >> 2
      const lx = vx & 3, ly = vy & 3, lz = vz & 3
      const idx = bx + 64 * (bz + 64 * by)
      const bit = lx + 4 * lz + 16 * ly
      if (bit < 32) occU32[idx * 2] |= (1 << bit) >>> 0
      else occU32[idx * 2 + 1] |= (1 << (bit - 32)) >>> 0
      if (colorWord !== undefined) colU32[idx] = colorWord
    }
    const clearVoxel = (occU32, vx, vy, vz) => {
      if (vx < 0 || vy < 0 || vz < 0 || vx >= NAADF_DIM_X * 4 || vy >= NAADF_DIM_Y * 4 || vz >= NAADF_DIM_Z * 4) return
      const bx = vx >> 2, by = vy >> 2, bz = vz >> 2
      const lx = vx & 3, ly = vy & 3, lz = vz & 3
      const idx = bx + 64 * (bz + 64 * by)
      const bit = lx + 4 * lz + 16 * ly
      if (bit < 32) occU32[idx * 2] &= ~(1 << bit) >>> 0
      else occU32[idx * 2 + 1] &= ~(1 << (bit - 32)) >>> 0
    }
    const fillBox = (occU32, colU32, x0, y0, z0, x1, y1, z1, colorWord) => {
      for (let y = y0; y <= y1; y++)
        for (let z = z0; z <= z1; z++)
          for (let x = x0; x <= x1; x++)
            setVoxel(occU32, colU32, x, y, z, colorWord)
    }
    const clearBox = (occU32, x0, y0, z0, x1, y1, z1) => {
      for (let y = y0; y <= y1; y++)
        for (let z = z0; z <= z1; z++)
          for (let x = x0; x <= x1; x++)
            clearVoxel(occU32, x, y, z)
    }

    // Helper: create synthetic G-Buffer textures for a camera looking at analytic scene planes.
    const makeGBuffer = (w, h, fillFn) => {
      const depthTex = device.createTexture({
        size: [w, h],
        format: 'depth32float',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
      })
      const normalTex = device.createTexture({
        size: [w, h],
        format: 'rgba32float',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      })
      const matTex = device.createTexture({
        size: [w, h],
        format: 'rgba8unorm',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      })
      const albTex = device.createTexture({
        size: [w, h],
        format: 'rgba8unorm',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      })
      const velTex = device.createTexture({
        size: [w, h],
        format: 'rg16float',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      })

      const depthF32 = new Float32Array(w * h)
      const normF32 = new Float32Array(w * h * 4)
      const matU8 = new Uint8Array(w * h * 4)
      const albU8 = new Uint8Array(w * h * 4)
      const velU16 = new Uint16Array(w * h * 2)

      const f32ToF16 = (val) => {
        const buf = new ArrayBuffer(4)
        new Float32Array(buf)[0] = val
        const x = new Uint32Array(buf)[0]
        const sign = (x >>> 16) & 0x8000
        let exp = ((x >>> 23) & 0xff) - 127 + 15
        let mant = (x >>> 13) & 0x03ff
        if (exp <= 0) return sign
        if (exp >= 31) return sign | 0x7c00
        return sign | (exp << 10) | mant
      }

      const upload = () => {
        fillFn(depthF32, normF32, matU8, albU8, velU16, f32ToF16)
        // Upload depth32float via a tiny full-screen depth blit shader (WebGPU prohibits writeTexture to depth32float).
        const depthSrcBuf = device.createBuffer({ size: w * h * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
        device.queue.writeBuffer(depthSrcBuf, 0, depthF32)
        const dMod = device.createShaderModule({
          code: `
            struct DInfo { w: u32, h: u32, p0: u32, p1: u32 }
            @group(0) @binding(0) var<uniform> info: DInfo;
            @group(0) @binding(1) var<storage, read> dIn: array<f32>;
            @vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
              let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
              return vec4f(p * 2.0 - 1.0, 0.5, 1.0);
            }
            @fragment fn fs(@builtin(position) at: vec4f) -> @builtin(frag_depth) f32 {
              let px = vec2u(at.xy);
              return dIn[min(px.y, info.h - 1u) * info.w + min(px.x, info.w - 1u)];
            }
          `,
        })
        const infoBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
        device.queue.writeBuffer(infoBuf, 0, new Uint32Array([w, h, 0, 0]))
        const pipe = device.createRenderPipeline({
          layout: 'auto',
          vertex: { module: dMod, entryPoint: 'vs' },
          fragment: { module: dMod, entryPoint: 'fs', targets: [] },
          depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'always' },
        })
        const bg = device.createBindGroup({
          layout: pipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: infoBuf } },
            { binding: 1, resource: { buffer: depthSrcBuf } },
          ],
        })
        const enc = device.createCommandEncoder()
        const rp = enc.beginRenderPass({
          colorAttachments: [],
          depthStencilAttachment: { view: depthTex.createView(), depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0 },
        })
        rp.setPipeline(pipe)
        rp.setBindGroup(0, bg)
        rp.draw(3)
        rp.end()
        device.queue.submit([enc.finish()])
        depthSrcBuf.destroy()
        infoBuf.destroy()

        device.queue.writeTexture({ texture: normalTex }, normF32, { bytesPerRow: w * 16 }, [w, h])
        device.queue.writeTexture({ texture: matTex }, matU8, { bytesPerRow: w * 4 }, [w, h])
        device.queue.writeTexture({ texture: albTex }, albU8, { bytesPerRow: w * 4 }, [w, h])
        device.queue.writeTexture({ texture: velTex }, velU16, { bytesPerRow: w * 4 }, [w, h])
      }
      upload()
      return {
        depth: depthTex.createView(),
        normal: normalTex.createView(),
        material: matTex.createView(),
        albedo: albTex.createView(),
        velocity: velTex.createView(),
        upload,
        destroy() {
          depthTex.destroy(); normalTex.destroy(); matTex.destroy(); albTex.destroy(); velTex.destroy()
        },
      }
    }

    // ════════════════════════════════════════════════════════════════════════
    // TEST A & B: Wavefront Secondary-Ray Sorting + 6-Axis NAADF Acceleration
    // ════════════════════════════════════════════════════════════════════════
    const W = 320, H = 180
    const occU32 = new Uint32Array(NAADF_BRICKS_PER_CASCADE * 2)
    const colU32 = new Uint32Array(NAADF_BRICKS_PER_CASCADE)

    // Build an urban street canyon in the 256x128x256 voxel grid (64x32x64 bricks):
    // Ground floor (y=0..3), left building wall (x=48..55), right building wall (x=196..203),
    // far cross-street tower (z=212..220), and a thin 1-voxel barrier wall at z=120 (x=80..160, y=4..40).
    const stoneCol = packRgb565(0.55, 0.52, 0.48)
    const brickCol = packRgb565(0.68, 0.25, 0.16)
    fillBox(occU32, colU32, 0, 0, 0, 255, 3, 255, stoneCol)
    fillBox(occU32, colU32, 48, 4, 24, 55, 96, 224, brickCol)
    fillBox(occU32, colU32, 196, 4, 24, 203, 96, 224, stoneCol)
    fillBox(occU32, colU32, 60, 4, 212, 192, 110, 220, brickCol)
    fillBox(occU32, colU32, 80, 4, 120, 160, 40, 120, stoneCol) // 1-voxel-thick thin wall!

    const brickOccBuf = device.createBuffer({
      size: occU32.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    })
    const brickColBuf = device.createBuffer({
      size: colU32.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    })
    device.queue.writeBuffer(brickOccBuf, 0, occU32)
    device.queue.writeBuffer(brickColBuf, 0, colU32)

    const naadf = new NaadfBrickAccel(device, { cascades: 1 })
    const naadfBuildMs = await measureBatch(8, (enc, _i, ts) => {
      naadf.build(enc, brickOccBuf, 0, ts ? { sweepX: { querySet: ts.querySet, beginningOfPassWriteIndex: ts.beginningOfPassWriteIndex }, sweepZ: { querySet: ts.querySet, endOfPassWriteIndex: ts.endOfPassWriteIndex } } : undefined)
    })

    // Camera looking down the street canyon from (128, 22, 32) toward +Z.
    const camCanyon = {
      eyeRel: [128, 22, 32],
      forward: [0, 0, 1],
      right: [1, 0, 0],
      up: [0, 1, 0],
      tanHalf: 0.65,
      aspect: W / H,
      near: 1,
      far: 100000,
    }
    let expectedActivePx = 0
    const gbufCanyon = makeGBuffer(W, H, (depthF32, normF32, matU8, albU8) => {
      expectedActivePx = 0
      for (let y = 0; y < H; y++) {
        const ny = 1 - ((y + 0.5) / H) * 2
        for (let x = 0; x < W; x++) {
          const nx = ((x + 0.5) / W) * 2 - 1
          const idx = y * W + x
          // Top ~25% is open sky (tests wavefront compaction!).
          if (ny > 0.42 && Math.abs(nx) < 0.65) {
            depthF32[idx] = 0
            continue
          }
          expectedActivePx++
          // Simple analytic canyon hit: floor if looking down, else left/right/far wall.
          const rayX = nx * camCanyon.tanHalf * camCanyon.aspect
          const rayY = ny * camCanyon.tanHalf
          let linZ = 88 // front thin wall at z=120 (eye z=32 -> dist=88)
          let n = [0, 0, -1]
          if (rayY < -0.05) {
            const tFloor = (22 - 4) / (-rayY)
            if (tFloor < linZ) { linZ = tFloor; n = [0, 1, 0] }
          }
          if (rayX < -0.1) {
            const tLeft = (128 - 56) / (-rayX)
            if (tLeft < linZ) { linZ = tLeft; n = [1, 0, 0] }
          } else if (rayX > 0.1) {
            const tRight = (196 - 128) / rayX
            if (tRight < linZ) { linZ = tRight; n = [-1, 0, 0] }
          }
          depthF32[idx] = 1.0 / Math.max(linZ, 1.0)
          normF32[idx * 4] = n[0]
          normF32[idx * 4 + 1] = n[1]
          normF32[idx * 4 + 2] = n[2]
          normF32[idx * 4 + 3] = linZ
          matU8[idx * 4] = 64 // roughness ~0.25 for specular lobe spread
          matU8[idx * 4 + 1] = 0
          matU8[idx * 4 + 2] = 0
          matU8[idx * 4 + 3] = 10
          albU8[idx * 4] = 180; albU8[idx * 4 + 1] = 180; albU8[idx * 4 + 2] = 180; albU8[idx * 4 + 3] = 1
        }
      }
    })

    const wfRays = new WavefrontSecondaryRays(device, { maxSize: [W, H] })
    const baseRayInput = {
      depth: gbufCanyon.depth,
      normal: gbufCanyon.normal,
      material: gbufCanyon.material,
      brickOccBuffer: brickOccBuf,
      naadfBuffer: naadf.naadfBuffer,
      renderSize: [W, H],
      camera: camCanyon,
      gridOriginCells: [0, 0, 0],
      frameIndex: 3,
      maxSteps: 128,
      sunDir: [0.4, 0.85, 0.34],
    }

    // 1. Run sorted diffuse WITH NAADF and inspect compaction, monotonic sort order, permutation bijection, and hit parity.
    {
      const enc = device.createCommandEncoder()
      wfRays.dispatch(enc, { ...baseRayInput, rayKind: RAY_KIND_DIFFUSE, sorted: true, useNaadf: true })
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
    }
    const argsU32 = new Uint32Array(await readBuf(wfRays.dispatchArgsBuffer, 16))
    const activeCount = argsU32[3]
    const sortedBytes = await readBuf(wfRays.sortedRaysBuffer, activeCount * RAY_RECORD_BYTES)
    const sortedF32 = new Float32Array(sortedBytes)
    const sortedU32 = new Uint32Array(sortedBytes)
    let monotonicViolations = 0
    let prevBin = -1
    const seenPx = new Uint8Array(W * H)
    let duplicatePx = 0
    for (let i = 0; i < activeCount; i++) {
      const dx = sortedF32[i * 8 + 4]
      const dy = sortedF32[i * 8 + 5]
      const dz = sortedF32[i * 8 + 6]
      const meta = sortedU32[i * 8 + 7]
      const px = meta & 0xfff
      const py = (meta >>> 12) & 0xfff
      const oct = octBin64Cpu(dx, dy, dz)
      const qx = px * 2 >= W ? 1 : 0
      const qy = py * 2 >= H ? 1 : 0
      const bin = (oct << 2) | (qy << 1) | qx
      if (bin < prevBin) monotonicViolations++
      prevBin = bin
      const pIdx = py * W + px
      if (seenPx[pIdx]) duplicatePx++
      seenPx[pIdx] = 1
    }
    const sortedNaadfOut = await readTexHalf(wfRays.outputTexture, W, H)
    const naadfStats = new Uint32Array(await readBuf(wfRays.traceStatsBuffer, 16))

    // 2. Run sorted diffuse WITHOUT NAADF (exact brute-force brick DDA) -> verify strict NAADF conservatism!
    {
      const enc = device.createCommandEncoder()
      wfRays.dispatch(enc, { ...baseRayInput, rayKind: RAY_KIND_DIFFUSE, sorted: true, useNaadf: false })
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
    }
    const sortedBruteOut = await readTexHalf(wfRays.outputTexture, W, H)
    const bruteStats = new Uint32Array(await readBuf(wfRays.traceStatsBuffer, 16))

    // 3. Run UNSORTED diffuse WITH NAADF -> verify sorted vs unsorted exact output parity!
    {
      const enc = device.createCommandEncoder()
      wfRays.dispatch(enc, { ...baseRayInput, rayKind: RAY_KIND_DIFFUSE, sorted: false, useNaadf: true })
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
    }
    const unsortedNaadfOut = await readTexHalf(wfRays.outputTexture, W, H)

    let maxSortedVsUnsortedDiff = 0
    let naadfVsBruteHitMismatch = 0
    let maxNaadfDistDiff = 0
    for (let i = 0; i < W * H; i++) {
      const sHit = sortedNaadfOut[i * 4 + 3] >= 0
      const bHit = sortedBruteOut[i * 4 + 3] >= 0
      if (sHit !== bHit) naadfVsBruteHitMismatch++
      if (sHit && bHit) {
        maxNaadfDistDiff = Math.max(maxNaadfDistDiff, Math.abs(sortedNaadfOut[i * 4 + 3] - sortedBruteOut[i * 4 + 3]))
      }
      for (let c = 0; c < 4; c++) {
        maxSortedVsUnsortedDiff = Math.max(maxSortedVsUnsortedDiff, Math.abs(sortedNaadfOut[i * 4 + c] - unsortedNaadfOut[i * 4 + c]))
      }
    }

    // 4. Verify SPECULAR and AO ray kinds also compact and sort cleanly with 0 hit mismatches.
    const kindResults = {}
    for (const [label, kind] of [['specular', RAY_KIND_SPECULAR], ['ao', RAY_KIND_AO]]) {
      const enc1 = device.createCommandEncoder()
      wfRays.dispatch(enc1, { ...baseRayInput, rayKind: kind, sorted: true, useNaadf: true })
      device.queue.submit([enc1.finish()])
      await device.queue.onSubmittedWorkDone()
      const sOut = await readTexHalf(wfRays.outputTexture, W, H)
      const enc2 = device.createCommandEncoder()
      wfRays.dispatch(enc2, { ...baseRayInput, rayKind: kind, sorted: false, useNaadf: true })
      device.queue.submit([enc2.finish()])
      await device.queue.onSubmittedWorkDone()
      const uOut = await readTexHalf(wfRays.outputTexture, W, H)
      let maxDiff = 0
      for (let i = 0; i < W * H * 4; i++) maxDiff = Math.max(maxDiff, Math.abs(sOut[i] - uOut[i]))
      kindResults[label] = { maxDiff }
    }

    // 5. Honest interleaved A/B GPU benchmark (12 iterations each):
    //    (a) unsorted brute-force brick DDA
    //    (b) unsorted + NAADF
    //    (c) wavefront-sorted (sort + indirect trace) + NAADF
    const unsortedBruteMs = await measureBatch(12, (enc, i, ts) => {
      wfRays.dispatch(enc, { ...baseRayInput, frameIndex: i, rayKind: RAY_KIND_DIFFUSE, sorted: false, useNaadf: false }, { trace: ts })
    })
    const unsortedNaadfMs = await measureBatch(12, (enc, i, ts) => {
      wfRays.dispatch(enc, { ...baseRayInput, frameIndex: i, rayKind: RAY_KIND_DIFFUSE, sorted: false, useNaadf: true }, { trace: ts })
    })
    const sortedNaadfSortMs = await measureBatch(12, (enc, i, ts) => {
      wfRays.dispatch(enc, { ...baseRayInput, frameIndex: i, rayKind: RAY_KIND_DIFFUSE, sorted: true, useNaadf: true }, { sort: ts })
    })
    const sortedNaadfTraceMs = await measureBatch(12, (enc, i, ts) => {
      wfRays.dispatch(enc, { ...baseRayInput, frameIndex: i, rayKind: RAY_KIND_DIFFUSE, sorted: true, useNaadf: true }, { trace: ts })
    })
    const sortedBruteTraceMs = await measureBatch(12, (enc, i, ts) => {
      wfRays.dispatch(enc, { ...baseRayInput, frameIndex: i, rayKind: RAY_KIND_DIFFUSE, sorted: true, useNaadf: false }, { trace: ts })
    })

    // 6. Test NAADF wall-breach update: breach thin wall at z=120 and confirm rays travel farther behind!
    let preBreachHitDistSum = 0, preBreachHitCount = 0
    for (let i = 0; i < W * H; i++) {
      if (sortedNaadfOut[i * 4 + 3] >= 0) {
        preBreachHitDistSum += sortedNaadfOut[i * 4 + 3]
        preBreachHitCount++
      }
    }
    const preBreachMeanDist = preBreachHitCount ? preBreachHitDistSum / preBreachHitCount : 0

    clearBox(occU32, 108, 6, 120, 148, 36, 120)
    device.queue.writeBuffer(brickOccBuf, 0, occU32)
    {
      const enc = device.createCommandEncoder()
      naadf.build(enc, brickOccBuf, 0)
      wfRays.dispatch(enc, { ...baseRayInput, rayKind: RAY_KIND_DIFFUSE, sorted: true, useNaadf: true })
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
    }
    const postBreachNaadf = await readTexHalf(wfRays.outputTexture, W, H)
    {
      const enc = device.createCommandEncoder()
      wfRays.dispatch(enc, { ...baseRayInput, rayKind: RAY_KIND_DIFFUSE, sorted: true, useNaadf: false })
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
    }
    const postBreachBrute = await readTexHalf(wfRays.outputTexture, W, H)
    let breachMismatch = 0
    let postBreachHitDistSum = 0, postBreachHitCount = 0, breachDistChangedPx = 0
    for (let i = 0; i < W * H; i++) {
      const nDist = postBreachNaadf[i * 4 + 3]
      const bDist = postBreachBrute[i * 4 + 3]
      if ((nDist >= 0) !== (bDist >= 0)) breachMismatch++
      if (nDist >= 0) {
        postBreachHitDistSum += nDist
        postBreachHitCount++
      }
      if (Math.abs(nDist - sortedNaadfOut[i * 4 + 3]) > 1.0) breachDistChangedPx++
    }
    const postBreachMeanDist = postBreachHitCount ? postBreachHitDistSum / postBreachHitCount : 0

    // 6b. NAADF fail-safe `invalidateBox()` WITHOUT rebuilding: re-insert solid wall at z=120 inside an
    // existing large empty NAADF box, call ONLY `naadf.invalidateBox()`, and prove 0 rays jump over the new wall!
    fillBox(occU32, colU32, 108, 6, 120, 148, 36, 120, packRgb565(0.7, 0.7, 0.7))
    device.queue.writeBuffer(brickOccBuf, 0, occU32)
    {
      const enc = device.createCommandEncoder()
      naadf.invalidateBox(enc, brickOccBuf, [27, 1, 30], [37, 9, 30], 0)
      wfRays.dispatch(enc, { ...baseRayInput, rayKind: RAY_KIND_DIFFUSE, sorted: true, useNaadf: true })
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
    }
    const postInsertInvNaadf = await readTexHalf(wfRays.outputTexture, W, H)
    {
      const enc = device.createCommandEncoder()
      wfRays.dispatch(enc, { ...baseRayInput, rayKind: RAY_KIND_DIFFUSE, sorted: true, useNaadf: false })
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
    }
    const postInsertInvBrute = await readTexHalf(wfRays.outputTexture, W, H)
    let invalidateBoxMismatch = 0
    let invalidateMaxDistDiff = 0
    for (let i = 0; i < W * H; i++) {
      const nDist = postInsertInvNaadf[i * 4 + 3]
      const bDist = postInsertInvBrute[i * 4 + 3]
      if ((nDist >= 0) !== (bDist >= 0)) invalidateBoxMismatch++
      else if (nDist >= 0) invalidateMaxDistDiff = Math.max(invalidateMaxDistDiff, Math.abs(nDist - bDist))
    }

    // 6c. Grazing corner ray test (Review Finding #9): origin=(0.5, 0.49997, 0.5), dir=normalize(1, 1, 0)
    // must advance strictly along the winning X face into brick (1, 0, 0), NEVER skipping to (1, 1, 0)!
    let grazingNextBrick = [-1, -1, -1]
    {
      const grazingOutBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
      const grazingMod = device.createShaderModule({
        code: `
${NAADF_COMMON_WGSL}
@group(0) @binding(0) var<storage, read_write> outB: array<vec4i>;
@compute @workgroup_size(1)
fn cs_grazing_check() {
  let rd = normalize(vec3f(1.0, 1.0, 0.0));
  let invRd = select(vec3f(1e20), 1.0 / rd, abs(rd) >= vec3f(1e-6));
  let box = naadfUnpack(naadfPack(0u, 0u, 0u, 0u, 0u, 0u, false, true));
  let res = naadfExitEmptyBox(vec3f(0.5, 0.49997, 0.5), rd, invRd, vec3i(0, 0, 0), box, 0.0);
  outB[0] = vec4i(res.nextBrick, i32(res.exitAxis));
}
`,
      })
      const grazingPipe = device.createComputePipeline({
        layout: 'auto',
        compute: { module: grazingMod, entryPoint: 'cs_grazing_check' },
      })
      const grazingBg = device.createBindGroup({
        layout: grazingPipe.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: grazingOutBuf } }],
      })
      const enc = device.createCommandEncoder()
      const pass = enc.beginComputePass()
      pass.setPipeline(grazingPipe)
      pass.setBindGroup(0, grazingBg)
      pass.dispatchWorkgroups(1)
      pass.end()
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
      const arr = new Int32Array(await readBuf(grazingOutBuf, 16))
      grazingNextBrick = [arr[0], arr[1], arr[2]]
      grazingOutBuf.destroy()
    }

    // ════════════════════════════════════════════════════════════════════════
    // TEST C: 32-bit WebGPU SHaRC + Split Radiance Cascades (Sealed -> Breach -> Re-Seal + SF Coords)
    // ════════════════════════════════════════════════════════════════════════
    const SW = 160, SH = 90
    const roomOcc = new Uint32Array(NAADF_BRICKS_PER_CASCADE * 2)
    const roomCol = new Uint32Array(NAADF_BRICKS_PER_CASCADE)

    // Sealed room box in voxel space: interior air x=[64..120], y=[4..44], z=[64..120].
    // Walls: 1-brick / thin barrier at z=121..122 separating interior from sunlit red exterior wall at z=160!
    const roomNeutral = packRgb565(0.65, 0.65, 0.65)
    const sunlitRed = packRgb565(0.85, 0.14, 0.08)
    const buildSealedRoom = (openBreach) => {
      roomOcc.fill(0)
      roomCol.fill(0)
      // Exterior ground + bright red sunlit facade facing -Z (at z=156..164, catching sunDir=(0.15, 0.72, -0.68)).
      fillBox(roomOcc, roomCol, 16, 0, 16, 220, 3, 220, roomNeutral)
      fillBox(roomOcc, roomCol, 48, 4, 156, 144, 72, 164, sunlitRed)
      // Sealed room shell: floor y=0..3, ceiling y=44..47, left x=60..63, right x=120..123, back z=60..63, front z=120..121 (2 voxels = 20 cm thin wall!).
      fillBox(roomOcc, roomCol, 60, 44, 60, 123, 47, 123, roomNeutral)
      fillBox(roomOcc, roomCol, 60, 4, 60, 63, 43, 123, roomNeutral)
      fillBox(roomOcc, roomCol, 120, 4, 60, 123, 43, 123, roomNeutral)
      fillBox(roomOcc, roomCol, 60, 4, 60, 123, 43, 63, roomNeutral)
      fillBox(roomOcc, roomCol, 60, 4, 120, 123, 43, 121, roomNeutral)
      if (openBreach) {
        // Breach doorway in front wall z=120..121, x=76..108, y=4..36!
        clearBox(roomOcc, 76, 4, 120, 108, 36, 121)
      }
      device.queue.writeBuffer(brickOccBuf, 0, roomOcc)
      device.queue.writeBuffer(brickColBuf, 0, roomCol)
    }

    // Camera inside the room at (92, 20, 74) looking toward +Z (sees floor at bottom, left/right side walls on sides, front wall ahead).
    const roomCamBase = {
      eyeWorld: [92, 20, 74],
      forward: [0, 0, 1],
      right: [1, 0, 0],
      up: [0, 1, 0],
      tanHalf: 0.72,
      aspect: SW / SH,
      near: 1,
      far: 100000,
    }
    // Track pixel masks: floor facing upward inside room (direct sightline through breach) vs left side wall (indirect bounce!).
    const floorMask = new Uint8Array(SW * SH)
    const sideWallMask = new Uint8Array(SW * SH)
    const gbufRoom = makeGBuffer(SW, SH, (depthF32, normF32, matU8, albU8) => {
      floorMask.fill(0)
      sideWallMask.fill(0)
      for (let y = 0; y < SH; y++) {
        const ny = 1 - ((y + 0.5) / SH) * 2
        for (let x = 0; x < SW; x++) {
          const nx = ((x + 0.5) / SW) * 2 - 1
          const idx = y * SW + x
          const rx = nx * roomCamBase.tanHalf * roomCamBase.aspect
          const ry = ny * roomCamBase.tanHalf
          // Intersect interior room box x=[64..119], y=[4..43], z=[64..119].
          let bestT = 1e9
          let n = [0, 0, -1]
          let region = 0 // 1=floor, 2=sideWall
          if (ry < -1e-4) {
            const t = (4 - 20) / ry
            if (t > 0 && t < bestT) { bestT = t; n = [0, 1, 0]; region = 1 }
          } else if (ry > 1e-4) {
            const t = (43 - 20) / ry
            if (t > 0 && t < bestT) { bestT = t; n = [0, -1, 0]; region = 0 }
          }
          if (rx < -1e-4) {
            const t = (64 - 92) / rx
            if (t > 0 && t < bestT) { bestT = t; n = [1, 0, 0]; region = 2 }
          } else if (rx > 1e-4) {
            const t = (119 - 92) / rx
            if (t > 0 && t < bestT) { bestT = t; n = [-1, 0, 0]; region = 2 }
          }
          const tFront = (119 - 74)
          if (tFront < bestT) { bestT = tFront; n = [0, 0, -1]; region = 0 }
          const hitZ = 74 + bestT
          if (region === 1 && hitZ > 82 && hitZ < 114) floorMask[idx] = 1
          if (region === 2 && hitZ > 76 && hitZ < 100) sideWallMask[idx] = 1
          depthF32[idx] = 1.0 / Math.max(bestT, 1.0)
          normF32[idx * 4] = n[0]; normF32[idx * 4 + 1] = n[1]; normF32[idx * 4 + 2] = n[2]; normF32[idx * 4 + 3] = bestT
          matU8[idx * 4] = 200; matU8[idx * 4 + 1] = 0; matU8[idx * 4 + 2] = 0; matU8[idx * 4 + 3] = 20 + region
          albU8[idx * 4] = 180; albU8[idx * 4 + 1] = 180; albU8[idx * 4 + 2] = 180; albU8[idx * 4 + 3] = 1
        }
      }
    })

    const sharc = new SharcRadianceCache(device, { capacity: 65536, maxSize: [SW, SH] })
    const sunDirRoom = [0.15, 0.72, -0.68] // shines onto the red exterior facade (normal -Z) and into the breach!
    const sunIrrRoom = [4.5, 4.3, 4.0]
    const skyZenRoom = [0.45, 0.72, 1.15]
    const skyHorRoom = [0.62, 0.76, 0.92]

    const measureMask = (rgba, mask) => {
      let r = 0, g = 0, b = 0, maxL = 0, cnt = 0
      for (let i = 0; i < mask.length; i++) {
        if (!mask[i]) continue
        const cr = rgba[i * 4], cg = rgba[i * 4 + 1], cb = rgba[i * 4 + 2]
        const lum = cr * 0.2126 + cg * 0.7152 + cb * 0.0722
        r += cr; g += cg; b += cb
        if (lum > maxL) maxL = lum
        cnt++
      }
      const inv = cnt > 0 ? 1 / cnt : 0
      return {
        meanR: r * inv,
        meanG: g * inv,
        meanB: b * inv,
        meanLuma: (r * 0.2126 + g * 0.7152 + b * 0.0722) * inv,
        maxLuma: maxL,
        count: cnt,
      }
    }

    const stepSharc = (frameIdx, originOffset, reset, edits, bounceFeedback = 0.75, camOffset = originOffset) => {
      const ox = originOffset[0], oy = originOffset[1], oz = originOffset[2]
      const cx = camOffset[0], cy = camOffset[1], cz = camOffset[2]
      const enc = device.createCommandEncoder()
      sharc.dispatch(enc, {
        depth: gbufRoom.depth,
        normal: gbufRoom.normal,
        albedo: gbufRoom.albedo,
        brickOccBuffer: brickOccBuf,
        brickColorBuffer: brickColBuf,
        naadfBuffer: naadf.naadfBuffer,
        renderSize: [SW, SH],
        camera: {
          ...roomCamBase,
          eyeWorld: [roomCamBase.eyeWorld[0] + cx, roomCamBase.eyeWorld[1] + cy, roomCamBase.eyeWorld[2] + cz],
        },
        gridOriginWorld: [ox, oy, oz],
        sunDir: sunDirRoom,
        sunIrradiance: sunIrrRoom,
        skyZenith: skyZenRoom,
        skyHorizon: skyHorRoom,
        bounceFeedback,
        rSplitCells: 28,
        spp: 2,
        maxSteps: 128,
        useNaadf: true,
        enableSplitCascades: true,
        frameIndex: frameIdx,
        dt: 1 / 60,
        editRegions: edits,
        reset,
      })
      device.queue.submit([enc.finish()])
    }

    // Phase C1: Sealed room (12 frames) -> verify 0 light leakage!
    buildSealedRoom(false)
    {
      const enc = device.createCommandEncoder()
      naadf.build(enc, brickOccBuf, 0)
      device.queue.submit([enc.finish()])
    }
    for (let f = 0; f < 12; f++) stepSharc(f, [0, 0, 0], f === 0, undefined)
    await device.queue.onSubmittedWorkDone()
    const sealedRgba = await readTexHalf(sharc.outputTexture, SW, SH)
    const sealedFloor = measureMask(sealedRgba, floorMask)
    const sealedSide = measureMask(sealedRgba, sideWallMask)

    // Phase C2: Open breach in front wall -> measure Frame 0, 4, 8, 12, 15, 24 convergence + color bleeding!
    buildSealedRoom(true)
    {
      const enc = device.createCommandEncoder()
      naadf.build(enc, brickOccBuf, 0)
      device.queue.submit([enc.finish()])
    }
    const breachRegion = [{ centerWorld: [92, 20, 120], radiusCells: 48 }]
    const convFrames = {}
    for (let f = 0; f <= 24; f++) {
      stepSharc(12 + f, [0, 0, 0], false, f === 0 ? breachRegion : undefined)
      if (f === 0 || f === 4 || f === 8 || f === 12 || f === 15 || f === 24) {
        await device.queue.onSubmittedWorkDone()
        const rgba = await readTexHalf(sharc.outputTexture, SW, SH)
        convFrames[f] = {
          floor: measureMask(rgba, floorMask),
          side: measureMask(rgba, sideWallMask),
        }
      }
    }

    // Phase C2b: Multi-bounce feedback-disabled control (bounceFeedback=0 vs 0.75) proving genuine multi-bounce gain!
    for (let f = 0; f < 20; f++) {
      stepSharc(60 + f, [0, 0, 0], f === 0, undefined, 0.0)
    }
    await device.queue.onSubmittedWorkDone()
    const singleBounceSide = measureMask(await readTexHalf(sharc.outputTexture, SW, SH), sideWallMask)
    // Restore steady multi-bounce state before C3.
    for (let f = 0; f < 16; f++) {
      stepSharc(80 + f, [0, 0, 0], f === 0, undefined, 0.75)
    }
    await device.queue.onSubmittedWorkDone()

    // Measure honest SHaRC per-pass GPU times (update / resolve / query) over 10 frames.
    const sharcUpdateMs = await measureBatch(10, (enc, i, ts) => {
      sharc.dispatch(enc, {
        depth: gbufRoom.depth, normal: gbufRoom.normal, albedo: gbufRoom.albedo,
        brickOccBuffer: brickOccBuf, brickColorBuffer: brickColBuf, naadfBuffer: naadf.naadfBuffer,
        renderSize: [SW, SH], camera: roomCamBase, gridOriginWorld: [0, 0, 0],
        sunDir: sunDirRoom, sunIrradiance: sunIrrRoom, skyZenith: skyZenRoom, skyHorizon: skyHorRoom,
        spp: 1, maxSteps: 96, useNaadf: true, enableSplitCascades: true, frameIndex: 100 + i, dt: 1 / 60,
      }, { update: ts })
    })
    const sharcResolveMs = await measureBatch(10, (enc, i, ts) => {
      sharc.dispatch(enc, {
        depth: gbufRoom.depth, normal: gbufRoom.normal, albedo: gbufRoom.albedo,
        brickOccBuffer: brickOccBuf, brickColorBuffer: brickColBuf, naadfBuffer: naadf.naadfBuffer,
        renderSize: [SW, SH], camera: roomCamBase, gridOriginWorld: [0, 0, 0],
        sunDir: sunDirRoom, sunIrradiance: sunIrrRoom, skyZenith: skyZenRoom, skyHorizon: skyHorRoom,
        spp: 1, maxSteps: 96, useNaadf: true, enableSplitCascades: true, frameIndex: 120 + i, dt: 1 / 60,
      }, { resolve: ts })
    })
    const sharcQueryMs = await measureBatch(10, (enc, i, ts) => {
      sharc.dispatch(enc, {
        depth: gbufRoom.depth, normal: gbufRoom.normal, albedo: gbufRoom.albedo,
        brickOccBuffer: brickOccBuf, brickColorBuffer: brickColBuf, naadfBuffer: naadf.naadfBuffer,
        renderSize: [SW, SH], camera: roomCamBase, gridOriginWorld: [0, 0, 0],
        sunDir: sunDirRoom, sunIrradiance: sunIrrRoom, skyZenith: skyZenRoom, skyHorizon: skyHorRoom,
        spp: 1, maxSteps: 96, useNaadf: true, enableSplitCascades: true, frameIndex: 140 + i, dt: 1 / 60,
      }, { query: ts })
    })

    // Phase C3: Re-seal doorway -> verify stale cache clears cleanly with no permanent ghost radiance!
    buildSealedRoom(false)
    {
      const enc = device.createCommandEncoder()
      naadf.build(enc, brickOccBuf, 0)
      device.queue.submit([enc.finish()])
    }
    for (let f = 0; f < 10; f++) {
      stepSharc(200 + f, [0, 0, 0], false, f === 0 ? [{ centerWorld: [92, 20, 96], radiusCells: 64 }] : undefined)
    }
    await device.queue.onSubmittedWorkDone()
    const resealedRgba = await readTexHalf(sharc.outputTexture, SW, SH)
    const resealedFloor = measureMask(resealedRgba, floorMask)

    // Phase C3b: Moving-window SHaRC edit eviction (Review Finding #5):
    // Populate breached room at gridOrigin=[0,0,0], then shift gridOrigin by [-16,0,-16] (moving room bricks +16
    // inside the shifted window so world geometry stays at [60..123]), re-seal doorway, and evict using world coords!
    buildSealedRoom(true)
    {
      const enc = device.createCommandEncoder()
      naadf.build(enc, brickOccBuf, 0)
      device.queue.submit([enc.finish()])
    }
    for (let f = 0; f < 12; f++) stepSharc(240 + f, [0, 0, 0], f === 0, undefined)
    await device.queue.onSubmittedWorkDone()
    const preShiftBrightFloor = measureMask(await readTexHalf(sharc.outputTexture, SW, SH), floorMask)
    // Shift window origin by -16 in X & Z while keeping sealed room at exact same world coordinates!
    roomOcc.fill(0)
    roomCol.fill(0)
    fillBox(roomOcc, roomCol, 16 + 16, 0, 16 + 16, 220 + 16, 3, 220 + 16, roomNeutral)
    fillBox(roomOcc, roomCol, 48 + 16, 4, 156 + 16, 144 + 16, 72, 164 + 16, sunlitRed)
    fillBox(roomOcc, roomCol, 60 + 16, 44, 60 + 16, 123 + 16, 47, 123 + 16, roomNeutral)
    fillBox(roomOcc, roomCol, 60 + 16, 4, 60 + 16, 63 + 16, 43, 123 + 16, roomNeutral)
    fillBox(roomOcc, roomCol, 120 + 16, 4, 60 + 16, 123 + 16, 43, 123 + 16, roomNeutral)
    fillBox(roomOcc, roomCol, 60 + 16, 4, 60 + 16, 123 + 16, 43, 63 + 16, roomNeutral)
    fillBox(roomOcc, roomCol, 60 + 16, 4, 120 + 16, 123 + 16, 43, 121 + 16, roomNeutral)
    device.queue.writeBuffer(brickOccBuf, 0, roomOcc)
    device.queue.writeBuffer(brickColBuf, 0, roomCol)
    {
      const enc = device.createCommandEncoder()
      naadf.build(enc, brickOccBuf, 0)
      device.queue.submit([enc.finish()])
    }
    for (let f = 0; f < 6; f++) {
      stepSharc(260 + f, [-16, 0, -16], false, f === 0 ? [{ centerWorld: [92, 20, 96], radiusCells: 64 }] : undefined, 0.75, [0, 0, 0])
    }
    await device.queue.onSubmittedWorkDone()
    const movedWindowResealedFloor = measureMask(await readTexHalf(sharc.outputTexture, SW, SH), floorMask)

    // Phase C3c: SHaRC tombstone linear-probing collision test (Review Finding #7):
    // Exercises the REAL production `SHARC_WGSL` (`sharcAccumulate`, `cs_sharc_resolve`, `sharcLookup`)!
    // Finds two distinct world cells colliding on the same bucket at capacity=1024, inserts both, resolves,
    // evicts the first via `cs_sharc_resolve`'s world edit box, and verifies the second remains intact with zero duplicate insert!
    let tombstoneSecondPreserved = false
    {
      const cap = 1024
      const mask = cap - 1
      const seen = new Map()
      let keyA = null, keyB = null
      for (let x = 2; x < 120 && !keyB; x += 2) {
        for (let z = 2; z < 120 && !keyB; z += 2) {
          // Level 0, baseVoxelCells=4 -> gridCell = floor(pos/4)
          const gx = Math.floor(x / 4), gy = Math.floor(10 / 4), gz = Math.floor(z / 4)
          const h = sharcHashWorldCell(gx, gy, gz, 2, 0, mask) // face +Y (2)
          if (seen.has(h.slot0)) {
            const prev = seen.get(h.slot0)
            if (prev.sig !== h.sig && Math.hypot(prev.x - x, prev.z - z) > 20) {
              keyA = prev
              keyB = { x, y: 10, z, ...h }
            }
          } else {
            seen.set(h.slot0, { x, y: 10, z, ...h })
          }
        }
      }
      const tblBuf = device.createBuffer({ size: cap * SHARC_ENTRY_BYTES, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      const pBuf = device.createBuffer({ size: 304, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      const outBuf = device.createBuffer({ size: 32, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
      const probeMod = device.createShaderModule({
        code: `${SHARC_TRACE_WGSL}
@group(2) @binding(0) var<storage, read_write> probeOut: array<u32>;

@compute @workgroup_size(1)
fn cs_tombstone_insert_both() {
  sharcAccumulate(vec3f(${keyA.x}.5, ${keyA.y}.5, ${keyA.z}.5), vec3f(0.0, 1.0, 0.0), vec3f(1.25, 0.25, 0.1));
  sharcAccumulate(vec3f(${keyB.x}.5, ${keyB.y}.5, ${keyB.z}.5), vec3f(0.0, 1.0, 0.0), vec3f(2.75, 0.5, 0.2));
}

@compute @workgroup_size(1)
fn cs_tombstone_verify_and_reinsert() {
  let slotA = ${keyA.slot0}u;
  let slotB = (${keyB.slot0}u + 1u) & ${mask}u;
  let tagA = atomicLoad(&sharcTable[slotA].tag);
  let tagB = atomicLoad(&sharcTable[slotB].tag);
  let lookA = sharcLookup(vec3f(${keyA.x}.5, ${keyA.y}.5, ${keyA.z}.5), vec3f(0.0, 1.0, 0.0), false);
  let lookB = sharcLookup(vec3f(${keyB.x}.5, ${keyB.y}.5, ${keyB.z}.5), vec3f(0.0, 1.0, 0.0), false);
  // Re-accumulating B must update slotB (NOT create a duplicate in tombstoned slotA)!
  sharcAccumulate(vec3f(${keyB.x}.5, ${keyB.y}.5, ${keyB.z}.5), vec3f(0.0, 1.0, 0.0), vec3f(3.0, 0.5, 0.2));
  let tagAAfter = atomicLoad(&sharcTable[slotA].tag);
  probeOut[0] = tagA;
  probeOut[1] = tagB;
  probeOut[2] = bitcast<u32>(lookA.x);
  probeOut[3] = bitcast<u32>(lookB.x);
  probeOut[4] = tagAAfter;
}
`,
      })
      const resolveMod = device.createShaderModule({ code: SHARC_RESOLVE_WGSL })
      const bgl0 = device.createBindGroupLayout({
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
          { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        ],
      })
      const bglRes = device.createBindGroupLayout({
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        ],
      })
      const bgl2 = device.createBindGroupLayout({
        entries: [{ binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } }],
      })
      const emptyBgl = device.createBindGroupLayout({ entries: [] })
      const lay0 = device.createPipelineLayout({ bindGroupLayouts: [bgl0] })
      const layRes = device.createPipelineLayout({ bindGroupLayouts: [bglRes] })
      const lay02 = device.createPipelineLayout({ bindGroupLayouts: [bgl0, emptyBgl, bgl2] })
      const pInsert = device.createComputePipeline({ layout: lay0, compute: { module: probeMod, entryPoint: 'cs_tombstone_insert_both' } })
      const pResolve = device.createComputePipeline({ layout: layRes, compute: { module: resolveMod, entryPoint: 'cs_sharc_resolve' } })
      const pVerify = device.createComputePipeline({ layout: lay02, compute: { module: probeMod, entryPoint: 'cs_tombstone_verify_and_reinsert' } })
      const bg0 = device.createBindGroup({
        layout: bgl0,
        entries: [
          { binding: 0, resource: { buffer: pBuf } },
          { binding: 7, resource: { buffer: tblBuf } },
        ],
      })
      const bgRes = device.createBindGroup({
        layout: bglRes,
        entries: [
          { binding: 0, resource: { buffer: pBuf } },
          { binding: 1, resource: { buffer: tblBuf } },
        ],
      })
      const bg1Empty = device.createBindGroup({ layout: emptyBgl, entries: [] })
      const bg2 = device.createBindGroup({ layout: bgl2, entries: [{ binding: 0, resource: { buffer: outBuf } }] })

      const writeProbeParams = (editCount, editX, editY, editZ, editR) => {
        const raw = new ArrayBuffer(304)
        const f = new Float32Array(raw)
        const u = new Uint32Array(raw)
        const i = new Int32Array(raw)
        // Put eye at midpoint between keyA and keyB so both are strictly < 80 cells -> level 0!
        f[4] = (keyA.x + keyB.x) * 0.5; f[5] = 10; f[6] = (keyA.z + keyB.z) * 0.5; f[7] = 1
        // gridOriginC0 at f[20..23]
        f[20] = 0; f[21] = 0; f[22] = 0; f[23] = 4
        // anchorMask at i[28..31]: xyz=0, w=mask
        i[28] = 0; i[29] = 0; i[30] = 0; i[31] = mask
        // skyZenithMax.w at f[43] = maxRadiance, skyHorAlpha.w at f[47] = temporalAlpha
        f[43] = 64; f[47] = 0.25
        // frameU at u[52..55]: x=frameIdx, y=maxSamples, z=maxStaleFrames, w=flags
        u[52] = 1; u[53] = 16; u[54] = 24; u[55] = 0
        // traceU at u[56..59]: x=editCount, y=spp, z=maxSteps, w=baseCellCells
        u[56] = editCount; u[57] = 1; u[58] = 64; u[59] = 4
        // editBoxes[0] at f[60..63]
        f[60] = editX; f[61] = editY; f[62] = editZ; f[63] = editR
        device.queue.writeBuffer(pBuf, 0, raw)
      }

      // Step 1: Insert A and B, resolve (no edits).
      writeProbeParams(0, 0, 0, 0, 0)
      {
        const enc = device.createCommandEncoder()
        const p1 = enc.beginComputePass(); p1.setPipeline(pInsert); p1.setBindGroup(0, bg0); p1.dispatchWorkgroups(1); p1.end()
        const p2 = enc.beginComputePass(); p2.setPipeline(pResolve); p2.setBindGroup(0, bgRes); p2.dispatchWorkgroups(Math.ceil(cap / 64)); p2.end()
        device.queue.submit([enc.finish()])
        await device.queue.onSubmittedWorkDone()
      }
      // Step 2: Evict ONLY keyA using a small edit sphere around keyA!
      writeProbeParams(1, keyA.x + 0.5, keyA.y + 0.5, keyA.z + 0.5, 6)
      {
        const enc = device.createCommandEncoder()
        const p2 = enc.beginComputePass(); p2.setPipeline(pResolve); p2.setBindGroup(0, bgRes); p2.dispatchWorkgroups(Math.ceil(cap / 64)); p2.end()
        const p3 = enc.beginComputePass(); p3.setPipeline(pVerify); p3.setBindGroup(0, bg0); p3.setBindGroup(1, bg1Empty); p3.setBindGroup(2, bg2); p3.dispatchWorkgroups(1); p3.end()
        device.queue.submit([enc.finish()])
        await device.queue.onSubmittedWorkDone()
      }
      const rawOut = await readBuf(outBuf, 32)
      const pu = new Uint32Array(rawOut)
      const pf = new Float32Array(rawOut)
      // tagA must be SHARC_TOMBSTONE (2), lookA must be 0, lookB must preserve ~2.75, and re-inserting B must NOT overwrite tombstone at slotA!
      tombstoneSecondPreserved =
        pu[0] === 2
        && pu[1] === (keyB.sig >>> 0)
        && pf[2] === 0
        && Math.abs(pf[3] - 2.75) < 0.05
        && pu[4] === 2
      tblBuf.destroy(); pBuf.destroy(); outBuf.destroy()
    }

    // Phase C4: San Francisco coordinates (516096, 320, 664064) precision check (Rendering Rule 3)!
    const sfOff = [516096, 320, 664064]
    buildSealedRoom(false)
    {
      const enc = device.createCommandEncoder()
      naadf.build(enc, brickOccBuf, 0)
      device.queue.submit([enc.finish()])
    }
    for (let f = 0; f < 8; f++) stepSharc(300 + f, sfOff, f === 0, undefined)
    await device.queue.onSubmittedWorkDone()
    const sfSealedFloor = measureMask(await readTexHalf(sharc.outputTexture, SW, SH), floorMask)

    buildSealedRoom(true)
    {
      const enc = device.createCommandEncoder()
      naadf.build(enc, brickOccBuf, 0)
      device.queue.submit([enc.finish()])
    }
    for (let f = 0; f < 12; f++) {
      stepSharc(320 + f, sfOff, false, f === 0 ? [{ centerWorld: [92 + sfOff[0], 20 + sfOff[1], 120 + sfOff[2]], radiusCells: 48 }] : undefined)
    }
    await device.queue.onSubmittedWorkDone()
    const sfBreachFloor = measureMask(await readTexHalf(sharc.outputTexture, SW, SH), floorMask)

    // ════════════════════════════════════════════════════════════════════════
    // TEST D: LOD & Disocclusion-Aware ReSTIR (Cascade Transition + Still-Camera Wall Breach/Drop)
    // ════════════════════════════════════════════════════════════════════════
    const RW = 160, RH = 90
    // Analytic toggleable wall occluder in @group(1) uniform so ReSTIR shadow rays see exact live wall breach/drop!
    const wallStateBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const wallBgl = device.createBindGroupLayout({
      entries: [{ binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } }],
    })
    const wallBg = device.createBindGroup({
      layout: wallBgl,
      entries: [{ binding: 0, resource: { buffer: wallStateBuf } }],
    })
    const restirOccWgsl = /* wgsl */ `
      struct WallState { blocked: f32, wallZ: f32, p0: f32, p1: f32 }
      @group(1) @binding(0) var<uniform> wallSt: WallState;
      fn traceShadowRay(ro: vec3f, rd: vec3f, maxDist: f32) -> f32 {
        if (wallSt.blocked < 0.5 || abs(rd.z) < 1e-5) { return 1.0; }
        let t = (wallSt.wallZ - ro.z) / rd.z;
        if (t > 0.1 && t < maxDist) { return 0.0; }
        return 1.0;
      }
    `
    const restir = await createRestirDI(device, {
      maxSize: [RW, RH],
      evalMode: 'scene',
      samplingProfile: 'desktop',
      occlusionWgsl: restirOccWgsl,
      occlusionBindGroupLayout: wallBgl,
    })
    const lightBuf = createRestirLightBuffer(device, 8)
    lightBuf.beginFrame(0, 0, 0)
    // Bright street lamp behind the toggleable wall at z = 60.
    lightBuf.addPoint(0, 18, 60, 2400, 1860, 1260, 180, 1.5, 0)
    lightBuf.upload()

    let curRestirLod = 1 // 1-based -> L0
    let curRestirTag = 42
    let curRestirVel = [0, 0]
    const restirCam = {
      eye: [0, 22, 0],
      forward: [0, 0, 1],
      right: [1, 0, 0],
      up: [0, 1, 0],
      tanHalf: 0.65,
      aspect: RW / RH,
      near: 1,
      far: 100000,
    }
    const gbufRestir = makeGBuffer(RW, RH, (depthF32, normF32, matU8, albU8, velU16, f32ToF16) => {
      const vx16 = f32ToF16(curRestirVel[0])
      const vy16 = f32ToF16(curRestirVel[1])
      for (let y = 0; y < RH; y++) {
        for (let x = 0; x < RW; x++) {
          const idx = y * RW + x
          const linZ = 25.0 // wall facing camera at z = 25 (between eye z=0 and lamp z=60; wall occluder at z=40)
          depthF32[idx] = 1.0 / linZ
          normF32[idx * 4] = 0; normF32[idx * 4 + 1] = 1; normF32[idx * 4 + 2] = 0; normF32[idx * 4 + 3] = linZ
          matU8[idx * 4] = 180; matU8[idx * 4 + 1] = 0; matU8[idx * 4 + 2] = 0; matU8[idx * 4 + 3] = curRestirTag
          albU8[idx * 4] = 200; albU8[idx * 4 + 1] = 200; albU8[idx * 4 + 2] = 200; albU8[idx * 4 + 3] = curRestirLod
          velU16[idx * 2] = vx16; velU16[idx * 2 + 1] = vy16
        }
      }
    })

    const meanTexLuma = async (tex, w, h) => {
      const rgba = await readTexHalf(tex, w, h)
      let sum = 0
      for (let i = 0; i < w * h; i++) {
        sum += rgba[i * 4] * 0.2126 + rgba[i * 4 + 1] * 0.7152 + rgba[i * 4 + 2] * 0.0722
      }
      return sum / (w * h)
    }

    const stepRestir = (frameIndex, reset, lodAware, edits) => {
      const enc = device.createCommandEncoder()
      restir.dispatch(enc, {
        depth: gbufRestir.depth,
        normal: gbufRestir.normal,
        albedo: gbufRestir.albedo,
        material: gbufRestir.material,
        velocity: gbufRestir.velocity,
        lightsBuffer: lightBuf.lightsBuffer,
        aliasBuffer: lightBuf.aliasBuffer,
        lightCount: lightBuf.count,
        occlusionBindGroup: wallBg,
        camera: restirCam,
        renderSize: [RW, RH],
        anchor: [0, 0, 0],
        shadowBias: 0.5,
        reset,
        frameIndex,
        dt: 1 / 60,
        lodDisocclusionAware: lodAware,
        editRegions: edits,
      })
      device.queue.submit([enc.finish()])
    }

    // D1: Still-camera wall breach -> immediate Frame-0 lighting recovery, then slab drop -> Frame-0 shadow occlusion!
    device.queue.writeBuffer(wallStateBuf, 0, new Float32Array([1, 40, 0, 0])) // wall CLOSED at z=40
    for (let f = 0; f < 8; f++) stepRestir(f, f === 0, true, undefined)
    await device.queue.onSubmittedWorkDone()
    const restirBlockedLuma = await meanTexLuma(restir.outputTexture, RW, RH)

    // Open wall at z=40 with still camera (vel=0) + editRegions!
    device.queue.writeBuffer(wallStateBuf, 0, new Float32Array([0, 40, 0, 0])) // wall BREACHED!
    stepRestir(8, false, true, [{ centerWorld: [0, 10, 40], radiusCells: 20 }])
    await device.queue.onSubmittedWorkDone()
    const restirBreachFrame0Luma = await meanTexLuma(restir.outputTexture, RW, RH)

    // Stabilize bright for 8 frames.
    for (let f = 9; f < 17; f++) stepRestir(f, false, true, undefined)
    await device.queue.onSubmittedWorkDone()
    const restirSteadyBrightLuma = await meanTexLuma(restir.outputTexture, RW, RH)

    // Drop a dynamic slab between lamp and receiver (wall CLOSED at z=40) + editRegions -> Frame-0 shadow occlusion!
    device.queue.writeBuffer(wallStateBuf, 0, new Float32Array([1, 40, 0, 0]))
    stepRestir(17, false, true, [{ centerWorld: [0, 10, 40], radiusCells: 20 }])
    await device.queue.onSubmittedWorkDone()
    const restirSlabDropFrame0Luma = await meanTexLuma(restir.outputTexture, RW, RH)

    // D2: Cascade LOD seam transition (L0 -> L1 where surfTag changes 42 -> 99) retains temporal
    // history across adjacent cascades whereas L0 -> L2 (|dLOD| == 2) rejects stale history!
    // Place 16 lamps high above the flat plane (y=42) with wide brightness contrast so 1-candidate
    // single-frame RIS has strong speckle while temporal history converges cleanly toward the mean.
    const multiLights = createRestirLightBuffer(device, 16)
    multiLights.beginFrame(0, 0, 0)
    for (let li = 0; li < 16; li++) {
      const ang = (li / 16) * Math.PI * 2
      const gain = li === 0 ? 4.5 : (li % 3 === 0 ? 1.8 : 0.35)
      multiLights.addPoint(Math.cos(ang) * 26, 44, 25 + Math.sin(ang) * 14, 1400 * gain, 1100 * gain, 800 * gain, 180, 1.5, 0)
    }
    multiLights.upload()

    const stepRestirMulti = (frameIndex, reset, lodAware) => {
      const enc = device.createCommandEncoder()
      restir.dispatch(enc, {
        depth: gbufRestir.depth, normal: gbufRestir.normal, albedo: gbufRestir.albedo,
        material: gbufRestir.material, velocity: gbufRestir.velocity,
        lightsBuffer: multiLights.lightsBuffer, aliasBuffer: multiLights.aliasBuffer, lightCount: multiLights.count,
        occlusionBindGroup: wallBg, camera: restirCam, renderSize: [RW, RH], anchor: [0, 0, 0],
        shadowBias: 0.5, reset, frameIndex, dt: 1 / 60, initialCandidates: 1, spatialNeighbors: 0,
        lodDisocclusionAware: lodAware,
      })
      device.queue.submit([enc.finish()])
    }
    const readCenterCropLuma = async (tex, w, h) => {
      const rgba = await readTexHalf(tex, w, h)
      const vals = []
      for (let y = Math.floor(h * 0.25); y < Math.floor(h * 0.75); y++) {
        for (let x = Math.floor(w * 0.25); x < Math.floor(w * 0.75); x++) {
          const i = y * w + x
          vals.push(rgba[i * 4] * 0.2126 + rgba[i * 4 + 1] * 0.7152 + rgba[i * 4 + 2] * 0.0722)
        }
      }
      return vals
    }
    const relRmse = (vals, ref) => {
      let se = 0, sRef = 0
      for (let i = 0; i < vals.length; i++) {
        const d = vals[i] - ref[i]
        se += d * d
        sRef += ref[i] * ref[i]
      }
      return sRef > 1e-8 ? Math.sqrt(se / sRef) : 0
    }

    device.queue.writeBuffer(wallStateBuf, 0, new Float32Array([0, 40, 0, 0]))
    // Build converged 16-frame reference at L0.
    curRestirLod = 1; curRestirTag = 42; gbufRestir.upload()
    for (let f = 0; f < 16; f++) stepRestirMulti(10 + f, f === 0, true)
    await device.queue.onSubmittedWorkDone()
    const lodRef = await readCenterCropLuma(restir.outputTexture, RW, RH)

    // Measure L0 -> L1 transition WITH lodDisocclusionAware=true (retains temporal history across tag change).
    curRestirLod = 1; curRestirTag = 42; gbufRestir.upload()
    for (let f = 0; f < 12; f++) stepRestirMulti(30 + f, f === 0, true)
    curRestirLod = 2; curRestirTag = 99; gbufRestir.upload() // L0 -> L1 seam
    stepRestirMulti(42, false, true)
    await device.queue.onSubmittedWorkDone()
    const restirAdjLodAware = { relStd: relRmse(await readCenterCropLuma(restir.outputTexture, RW, RH), lodRef) }

    // Measure L0 -> L1 transition WITH lodDisocclusionAware=false (drops 100% of history on tag change!).
    curRestirLod = 1; curRestirTag = 42; gbufRestir.upload()
    for (let f = 0; f < 12; f++) stepRestirMulti(50 + f, f === 0, false)
    curRestirLod = 2; curRestirTag = 99; gbufRestir.upload() // L0 -> L1 seam (legacy)
    stepRestirMulti(62, false, false)
    await device.queue.onSubmittedWorkDone()
    const restirAdjLodLegacy = { relStd: relRmse(await readCenterCropLuma(restir.outputTexture, RW, RH), lodRef) }

    // L0 -> L2 (|dLOD| == 2) with lodAware=true -> must reject stale history cleanly!
    curRestirLod = 1; curRestirTag = 42; gbufRestir.upload()
    for (let f = 0; f < 12; f++) stepRestirMulti(70 + f, f === 0, true)
    curRestirLod = 3; curRestirTag = 155; gbufRestir.upload() // L0 -> L2 jump
    stepRestirMulti(82, false, true)
    await device.queue.onSubmittedWorkDone()
    const restirJumpLod2 = { relStd: relRmse(await readCenterCropLuma(restir.outputTexture, RW, RH), lodRef) }
    multiLights.destroy()

    // Reset back to single lamp for D3 & D4.
    curRestirLod = 1; curRestirTag = 42; gbufRestir.upload()
    for (let f = 0; f < 4; f++) stepRestir(80 + f, f === 0, true, undefined)
    await device.queue.onSubmittedWorkDone()
    const restirPreLodLuma = await meanTexLuma(restir.outputTexture, RW, RH)
    curRestirLod = 2; curRestirTag = 99; gbufRestir.upload()
    stepRestir(84, false, true, undefined)
    await device.queue.onSubmittedWorkDone()
    const restirAdjLodLuma = await meanTexLuma(restir.outputTexture, RW, RH)

    // D3: Disocclusion sentinel vel=(2,2) cleanly recovers without NaN/flicker, AND explicit
    // `spatialNeighbors: 0` is NEVER overridden on disocclusion (Review Finding #13)!
    curRestirVel = [2, 2]; gbufRestir.upload()
    stepRestir(37, false, true, undefined)
    await device.queue.onSubmittedWorkDone()
    const restirDisoccLuma = await meanTexLuma(restir.outputTexture, RW, RH)
    {
      const encA = device.createCommandEncoder()
      restir.dispatch(encA, {
        depth: gbufRestir.depth, normal: gbufRestir.normal, albedo: gbufRestir.albedo,
        material: gbufRestir.material, velocity: gbufRestir.velocity,
        lightsBuffer: lightBuf.lightsBuffer, aliasBuffer: lightBuf.aliasBuffer, lightCount: lightBuf.count,
        occlusionBindGroup: wallBg, camera: restirCam, renderSize: [RW, RH], anchor: [0, 0, 0],
        shadowBias: 0.5, reset: true, frameIndex: 99, dt: 1 / 60, spatialNeighbors: 0,
        enableSpatial: true, lodDisocclusionAware: true,
      })
      device.queue.submit([encA.finish()])
      await device.queue.onSubmittedWorkDone()
      const outA = await readTexHalf(restir.outputTexture, RW, RH)

      const encB = device.createCommandEncoder()
      restir.dispatch(encB, {
        depth: gbufRestir.depth, normal: gbufRestir.normal, albedo: gbufRestir.albedo,
        material: gbufRestir.material, velocity: gbufRestir.velocity,
        lightsBuffer: lightBuf.lightsBuffer, aliasBuffer: lightBuf.aliasBuffer, lightCount: lightBuf.count,
        occlusionBindGroup: wallBg, camera: restirCam, renderSize: [RW, RH], anchor: [0, 0, 0],
        shadowBias: 0.5, reset: true, frameIndex: 99, dt: 1 / 60, spatialNeighbors: 0,
        enableSpatial: false, lodDisocclusionAware: true,
      })
      device.queue.submit([encB.finish()])
      await device.queue.onSubmittedWorkDone()
      const outB = await readTexHalf(restir.outputTexture, RW, RH)
      let maxDiff = 0
      for (let i = 0; i < outA.length; i++) maxDiff = Math.max(maxDiff, Math.abs(outA[i] - outB[i]))
      var restirZeroSpatialMaxDiff = maxDiff
    }
    curRestirVel = [0, 0]; gbufRestir.upload()

    // D4: Honest interleaved timing of ReSTIR LOD/disocclusion-aware vs legacy flag.
    const restirBaseMs = await measureBatch(10, (enc, i, ts) => {
      restir.dispatch(enc, {
        depth: gbufRestir.depth, normal: gbufRestir.normal, albedo: gbufRestir.albedo,
        material: gbufRestir.material, velocity: gbufRestir.velocity,
        lightsBuffer: lightBuf.lightsBuffer, aliasBuffer: lightBuf.aliasBuffer, lightCount: lightBuf.count,
        occlusionBindGroup: wallBg, camera: restirCam, renderSize: [RW, RH], anchor: [0, 0, 0],
        shadowBias: 0.5, frameIndex: 100 + i, dt: 1 / 60, lodDisocclusionAware: false,
      }, { spatialShade: ts })
    })
    const restirLodMs = await measureBatch(10, (enc, i, ts) => {
      restir.dispatch(enc, {
        depth: gbufRestir.depth, normal: gbufRestir.normal, albedo: gbufRestir.albedo,
        material: gbufRestir.material, velocity: gbufRestir.velocity,
        lightsBuffer: lightBuf.lightsBuffer, aliasBuffer: lightBuf.aliasBuffer, lightCount: lightBuf.count,
        occlusionBindGroup: wallBg, camera: restirCam, renderSize: [RW, RH], anchor: [0, 0, 0],
        shadowBias: 0.5, frameIndex: 120 + i, dt: 1 / 60, lodDisocclusionAware: true,
      }, { spatialShade: ts })
    })

    // ════════════════════════════════════════════════════════════════════════
    // TEST E: Phase6GiController Ultra end-to-end (Wavefront->SHaRC, 2nd Cascade, Viewport Grow, Paged Extract, Teardown)
    // ════════════════════════════════════════════════════════════════════════
    const stubPagedWorld = {
      levels: [{ grid: [8, 8, 8] }],
      stride: 512 + 16 + 64 + 4,
      options: { grid: [8, 8, 8], pagedCore: true, brickmap: false, fine: 0 },
    }
    const ctrl = new Phase6GiController(device, {
      tier: 'ultra',
      phone: false,
      overrides: true,
      maxSize: [SW, SH],
      world: stubPagedWorld,
    })
    const ultraSpecOk = ctrl.isActive && ctrl.stats().sharc?.capacity === 131072 && ctrl.stats().naadf?.cascades === 2

    // E1: 2-Cascade explicit world test: Cascade 0 has ONLY a floor (open sky inside 256x128x256), while
    // Cascade 1 (1024x512x1024) either stays open sky OR encloses the horizon with a dark solid shell outside C0!
    const dualOcc = new Uint32Array(NAADF_BRICKS_PER_CASCADE * 4)
    const dualCol = new Uint32Array(NAADF_BRICKS_PER_CASCADE * 2)
    const dualOccBuf = device.createBuffer({ size: dualOcc.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
    const dualColBuf = device.createBuffer({ size: dualCol.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })

    const setC1Brick = (bx, by, bz, colWord) => {
      if (bx < 0 || bx >= NAADF_DIM_X || by < 0 || by >= NAADF_DIM_Y || bz < 0 || bz >= NAADF_DIM_Z) return
      const idx = NAADF_BRICKS_PER_CASCADE + bx + NAADF_DIM_X * (bz + NAADF_DIM_Z * by)
      dualOcc[idx * 2] = 0xffffffff
      dualOcc[idx * 2 + 1] = 0xffffffff
      dualCol[idx] = colWord
    }
    const buildDualWorld = (encloseC1) => {
      dualOcc.fill(0)
      dualCol.fill(0)
      // Cascade 0 floor only (origin [0,0,0], brickCells=4): room floor at y=0..3, zero ceiling/walls!
      fillBox(dualOcc, dualCol, 16, 0, 16, 220, 3, 220, roomNeutral)
      if (encloseC1) {
        // Cascade 1 origin [-384, -128, -384] (brickCells=16 -> spans [-384..640, -128..384, -384..640]).
        // Cascade 0 sits at bricks x=[24..40), y=[8..16), z=[24..40) inside C1.
        // Build a complete enclosing dark roof & walls at C1 bricks x=[20..44], y=[17..22], z=[20..44] (outside C0!).
        const darkWall = packRgb565(0.05, 0.05, 0.05)
        for (let bz = 18; bz <= 46; bz++) {
          for (let bx = 18; bx <= 46; bx++) {
            setC1Brick(bx, 17, bz, darkWall) // roof right above Cascade 0!
          }
        }
        for (let by = 6; by <= 17; by++) {
          for (let b = 18; b <= 46; b++) {
            setC1Brick(18, by, b, darkWall)
            setC1Brick(46, by, b, darkWall)
            setC1Brick(b, by, 18, darkWall)
            setC1Brick(b, by, 46, darkWall)
          }
        }
      }
      device.queue.writeBuffer(dualOccBuf, 0, dualOcc)
      device.queue.writeBuffer(dualColBuf, 0, dualCol)
    }

    // Run Ultra with open Cascade 1 (sky visible beyond C0).
    buildDualWorld(false)
    for (let f = 0; f < 6; f++) {
      const enc = device.createCommandEncoder()
      ctrl.dispatch(enc, {
        depth: gbufRoom.depth, normal: gbufRoom.normal, albedo: gbufRoom.albedo, material: gbufRoom.material,
        brickOccBuffer: dualOccBuf, brickColorBuffer: dualColBuf,
        gridOriginWorld: [0, 0, 0], gridOriginC1World: [-384, -128, -384],
        renderSize: [SW, SH], camera: roomCamBase,
        sunDir: sunDirRoom, sunIrradiance: sunIrrRoom, skyZenith: skyZenRoom, skyHorizon: skyHorRoom,
        frameIndex: f, dt: 1 / 60, reset: f === 0,
      })
      device.queue.submit([enc.finish()])
    }
    await device.queue.onSubmittedWorkDone()
    const ultraStatsAfterOpen = ctrl.stats()
    // Read actual output via a tiny copy from ctrl.giView -> readback texture!
    const readViewHalf = async (view, w, h) => {
      // Render view into a COPY_SRC rgba16float texture via simple compute copy.
      const dst = device.createTexture({ size: [w, h], format: 'rgba16float', usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC })
      const mod = device.createShaderModule({
        code: `
@group(0) @binding(0) var srcTex: texture_2d<f32>;
@group(0) @binding(1) var dstTex: texture_storage_2d<rgba16float, write>;
@compute @workgroup_size(8, 8)
fn cs_copy(@builtin(global_invocation_id) gid: vec3u) {
  let d = textureDimensions(dstTex);
  if (gid.x >= d.x || gid.y >= d.y) { return; }
  textureStore(dstTex, vec2i(gid.xy), textureLoad(srcTex, vec2i(gid.xy), 0));
}
`,
      })
      const pipe = device.createComputePipeline({ layout: 'auto', compute: { module: mod, entryPoint: 'cs_copy' } })
      const bg = device.createBindGroup({
        layout: pipe.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: view }, { binding: 1, resource: dst.createView() }],
      })
      const enc = device.createCommandEncoder()
      const pass = enc.beginComputePass()
      pass.setPipeline(pipe)
      pass.setBindGroup(0, bg)
      pass.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8))
      pass.end()
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
      const data = await readTexHalf(dst, w, h)
      dst.destroy()
      return data
    }
    const c1OpenFloor = measureMask(await readViewHalf(ctrl.giView, SW, SH), floorMask)

    // Now enclose Cascade 1 outside Cascade 0 -> distant rays must hit Cascade 1 dark roof/walls instead of sky!
    buildDualWorld(true)
    for (let f = 0; f < 6; f++) {
      const enc = device.createCommandEncoder()
      ctrl.dispatch(enc, {
        depth: gbufRoom.depth, normal: gbufRoom.normal, albedo: gbufRoom.albedo, material: gbufRoom.material,
        brickOccBuffer: dualOccBuf, brickColorBuffer: dualColBuf,
        gridOriginWorld: [0, 0, 0], gridOriginC1World: [-384, -128, -384],
        renderSize: [SW, SH], camera: roomCamBase,
        sunDir: sunDirRoom, sunIrradiance: sunIrrRoom, skyZenith: skyZenRoom, skyHorizon: skyHorRoom,
        frameIndex: 10 + f, dt: 1 / 60, reset: f === 0,
      })
      device.queue.submit([enc.finish()])
    }
    await device.queue.onSubmittedWorkDone()
    const c1OccludedFloor = measureMask(await readViewHalf(ctrl.giView, SW, SH), floorMask)

    // E2: Viewport grow resize test (Review Finding #11): grow renderSize from [160,90] -> [224,126]!
    const GW = SW + 64, GH = SH + 36
    const gbufGrown = makeGBuffer(GW, GH, (depthF32, normF32, matU8, albU8) => {
      for (let y = 0; y < GH; y++) {
        const ny = 1 - ((y + 0.5) / GH) * 2
        for (let x = 0; x < GW; x++) {
          const nx = ((x + 0.5) / GW) * 2 - 1
          const idx = y * GW + x
          const rx = nx * roomCamBase.tanHalf * (GW / GH)
          const ry = ny * roomCamBase.tanHalf
          let bestT = 119 - 74
          let n = [0, 0, -1]
          if (ry < -1e-4) { const t = (4 - 20) / ry; if (t > 0 && t < bestT) { bestT = t; n = [0, 1, 0] } }
          depthF32[idx] = 1.0 / Math.max(bestT, 1.0)
          normF32[idx * 4] = n[0]; normF32[idx * 4 + 1] = n[1]; normF32[idx * 4 + 2] = n[2]; normF32[idx * 4 + 3] = bestT
          matU8[idx * 4] = 200; matU8[idx * 4 + 1] = 0; matU8[idx * 4 + 2] = 0; matU8[idx * 4 + 3] = 21
          albU8[idx * 4] = 180; albU8[idx * 4 + 1] = 180; albU8[idx * 4 + 2] = 180; albU8[idx * 4 + 3] = 1
        }
      }
    })
    const prevGiView = ctrl.giView
    {
      const enc = device.createCommandEncoder()
      ctrl.dispatch(enc, {
        depth: gbufGrown.depth, normal: gbufGrown.normal, albedo: gbufGrown.albedo, material: gbufGrown.material,
        brickOccBuffer: dualOccBuf, brickColorBuffer: dualColBuf,
        gridOriginWorld: [0, 0, 0], gridOriginC1World: [-384, -128, -384],
        renderSize: [GW, GH], camera: roomCamBase,
        sunDir: sunDirRoom, sunIrradiance: sunIrrRoom, skyZenith: skyZenRoom, skyHorizon: skyHorRoom,
        frameIndex: 20, dt: 1 / 60, reset: true,
      })
      device.queue.submit([enc.finish()])
    }
    await device.queue.onSubmittedWorkDone()
    const grownStats = ctrl.stats()
    const grownRgba = await readViewHalf(ctrl.giView, GW, GH)
    let grownRightMarginNonZero = 0
    for (let y = 0; y < GH; y++) {
      for (let x = SW; x < GW; x++) {
        const i = (y * GW + x) * 4
        if (grownRgba[i] + grownRgba[i + 1] + grownRgba[i + 2] > 1e-4) grownRightMarginNonZero++
      }
    }
    const viewportGrewOk =
      ctrl.giView !== prevGiView
      && grownStats.sharc?.maxSize[0] >= GW
      && grownStats.sharc?.maxSize[1] >= GH
      && grownStats.rays?.capacityRays >= GW * GH
      && grownRightMarginNonZero > 0
    gbufGrown.destroy()

    // E3: Live `cs_extract_paged_bricks` dispatch on a real paged world bind group (g, pool, top)!
    // Populates exact Globals layout (`u[15] = levels = 1`, `level[0]` at word 36) with an authored emissive-red
    // uniform sector at (1, 0, 1) (cells [64..128, 0..64, 64..128]) and verifies the rendered SHaRC GI actually
    // picks up the extracted authored red emissive color (not empty occupancy or gray fallback)!
    const stubGlobals = device.createBuffer({ size: GLOBALS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const stubPool = device.createBuffer({ size: 20480 * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
    const stubTop = device.createBuffer({ size: stubPagedWorld.stride * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
    {
      const gf = new Float32Array(GLOBALS_BYTES / 4)
      const gu = new Uint32Array(gf.buffer)
      // Globals layout (march/globals.ts:80,98): u[15] = levels, level[0] starts at word 36:
      //   [36..38] boxMin, [39] scale, [40..42] boxSize, [44..46] wrap
      gu[15] = 1
      gf[36] = 0; gf[37] = 0; gf[38] = 0; gf[39] = 1.0
      gf[40] = 512; gf[41] = 512; gf[42] = 512
      gu[44] = 0; gu[45] = 0; gu[46] = 0
      device.queue.writeBuffer(stubGlobals, 0, gu)
      const poolData = new Uint32Array(20480)
      // Uniform material kind=1 -> RGB565 bright red + materialClass=1 + HDR emissive=6 (6 * 4/7 = 3.43).
      poolData[16384 + 1] = packRgb565(0.95, 0.12, 0.06) | (1 << 16) | (6 << 27)
      // Uniform material kind=11 -> translucent glass (bit 31 set, must extract as empty!).
      poolData[16384 + 11] = packRgb565(0.2, 0.5, 0.9) | (11 << 16) | (1 << 31)
      device.queue.writeBuffer(stubPool, 0, poolData)
      const topData = new Uint32Array(stubPagedWorld.stride)
      topData.fill(0x80000000) // uniform air everywhere except explicit test sectors
      // Sector (1, 0, 2) = cells x=[64..128], y=[0..64], z=[128..192] (right in front of camera at z=74 looking +Z!) -> emissive red!
      // Sector (1, 0, 1) = cells x=[64..128], y=[0..64], z=[64..128] (around camera) -> uniform glass (must extract empty!)
      const secIdx = (sx, sy, sz) => sx + 8 * (sz + 8 * sy)
      topData[secIdx(1, 0, 1)] = 0x8000000b // uniform glass (st == 11)
      topData[secIdx(1, 0, 2)] = 0x80000001 // uniform authored emissive red wall
      device.queue.writeBuffer(stubTop, 0, topData)
    }
    const worldExtractBgl = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      ],
    })
    const worldExtractBg = device.createBindGroup({
      layout: worldExtractBgl,
      entries: [
        { binding: 0, resource: { buffer: stubGlobals } },
        { binding: 1, resource: { buffer: stubPool } },
        { binding: 2, resource: { buffer: stubTop } },
      ],
    })
    for (let f = 0; f < 4; f++) {
      if (f === 0) ctrl.markDirty()
      const enc = device.createCommandEncoder()
      ctrl.dispatch(enc, {
        depth: gbufRoom.depth, normal: gbufRoom.normal, albedo: gbufRoom.albedo, material: gbufRoom.material,
        worldBindGroup: worldExtractBg,
        gridOriginWorld: [0, 0, 0], gridOriginC1World: [-384, -128, -384],
        renderSize: [SW, SH], camera: roomCamBase,
        anchorCells: [0, 0, 0],
        sunDir: [0, -1, 0], sunIrradiance: [0, 0, 0], skyZenith: [0, 0, 0], skyHorizon: [0, 0, 0],
        frameIndex: 30 + f, dt: 1 / 60, forceRefresh: f === 0, reset: f === 0,
      })
      device.queue.submit([enc.finish()])
    }
    await device.queue.onSubmittedWorkDone()
    const pagedExtractFloor = measureMask(await readViewHalf(ctrl.giView, SW, SH), floorMask)
    const pagedExtractsCount = ctrl.stats().brickExtracts
    // A made empty sector has a zero directory entry. The palette at
    // pool[0] is data, so make it look exactly like a red solid tree and
    // put the same tree at a real address for a positive control.
    const tree = new Uint32Array([1, 0, 4, 0, 0, 0, 0, 0x80000001])
    device.queue.writeBuffer(stubPool, 0, tree)
    device.queue.writeBuffer(stubPool, 32, tree)
    const params = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    device.queue.writeBuffer(params, 0, new Uint32Array([0, 0, 0, 4, 0, 0, 0, 0]))
    const output = bytes => device.createBuffer({ size: bytes * NAADF_BRICKS_PER_CASCADE, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
    const occ = output(8), color = output(4)
    const extractBg = device.createBindGroup({
      layout: ctrl.extractPipe.getBindGroupLayout(1),
      entries: [params, occ, color].map((buffer, binding) => ({ binding, resource: { buffer } })),
    })
    const firstBrick = async entry => {
      device.queue.writeBuffer(stubTop, 0, new Uint32Array([entry]))
      const enc = device.createCommandEncoder()
      const pass = enc.beginComputePass()
      pass.setPipeline(ctrl.extractPipe)
      pass.setBindGroup(0, worldExtractBg)
      pass.setBindGroup(1, extractBg)
      pass.dispatchWorkgroups(1)
      pass.end()
      device.queue.submit([enc.finish()])
      return [...new Uint32Array(await readBuf(occ, 8)), ...new Uint32Array(await readBuf(color, 4))]
    }
    const solidBrick = await firstBrick(8)
    const emptyBrick = await firstBrick(0)
    params.destroy(); occ.destroy(); color.destroy()
    stubGlobals.destroy(); stubPool.destroy(); stubTop.destroy()
    dualOccBuf.destroy(); dualColBuf.destroy()

    // E4: Tier downgrade (ultra -> min) releases heavy GPU passes, upgrade (min -> high) restores, destroy() cleans up!
    ctrl.notifyEdit([92, 20, 120], 32)
    const hadPendingEdit = ctrl.peekEditRegions().length === 1
    ctrl.setTier('min', false, true)
    const minReleased = !ctrl.isActive && ctrl.stats().sharc === null && ctrl.stats().naadf === null && ctrl.stats().rays === null
    ctrl.setTier('high', false, true)
    const highRestored = ctrl.isActive && ctrl.stats().sharc?.capacity === 65536 && ctrl.stats().naadf?.cascades === 1 && ctrl.stats().rays !== null
    ctrl.destroy()

    // Clean teardown of every GPU object created in the test.
    restir.destroy()
    lightBuf.destroy()
    wallStateBuf.destroy()
    gbufRestir.destroy()
    sharc.destroy()
    gbufRoom.destroy()
    wfRays.destroy()
    naadf.destroy()
    gbufCanyon.destroy()
    brickOccBuf.destroy()
    brickColBuf.destroy()

    const validationError = await device.popErrorScope()

    return {
      adapter: adapterInfo,
      canTime,
      validationError: validationError ? validationError.message : null,
      wavefront: {
        width: W,
        height: H,
        expectedActivePx,
        activeCount,
        monotonicViolations,
        duplicatePx,
        maxSortedVsUnsortedDiff,
        specularDiff: kindResults.specular.maxDiff,
        aoDiff: kindResults.ao.maxDiff,
      },
      naadf: {
        naadfVsBruteHitMismatch,
        maxNaadfDistDiff,
        breachMismatch,
        preBreachMeanDist,
        postBreachMeanDist,
        breachDistChangedPx,
        invalidateBoxMismatch,
        invalidateMaxDistDiff,
        grazingNextBrick,
        naadfMeanSteps: naadfStats[1] ? naadfStats[0] / naadfStats[1] : 0,
        bruteMeanSteps: bruteStats[1] ? bruteStats[0] / bruteStats[1] : 0,
      },
      timingsMs: {
        naadfBuildMs,
        unsortedBruteMs,
        unsortedNaadfMs,
        sortedBruteTraceMs,
        sortedNaadfSortMs,
        sortedNaadfTraceMs,
        sharcUpdateMs,
        sharcResolveMs,
        sharcQueryMs,
        restirBaseMs,
        restirLodMs,
      },
      sharc: {
        sealedFloor,
        sealedSide,
        convFrames,
        singleBounceSide,
        resealedFloor,
        preShiftBrightFloor,
        movedWindowResealedFloor,
        tombstoneSecondPreserved,
        sfSealedFloor,
        sfBreachFloor,
      },
      restir: {
        blockedLuma: restirBlockedLuma,
        breachFrame0Luma: restirBreachFrame0Luma,
        steadyBrightLuma: restirSteadyBrightLuma,
        slabDropFrame0Luma: restirSlabDropFrame0Luma,
        preLodLuma: restirPreLodLuma,
        adjLodLuma: restirAdjLodLuma,
        adjLodAwareRelStd: restirAdjLodAware.relStd,
        adjLodLegacyRelStd: restirAdjLodLegacy.relStd,
        jumpLod2RelStd: restirJumpLod2.relStd,
        disoccLuma: restirDisoccLuma,
        zeroSpatialMaxDiff: restirZeroSpatialMaxDiff,
      },
      controller: {
        ultraSpecOk,
        ultraSortDispatches: ultraStatsAfterOpen.rays?.sortDispatches ?? 0,
        ultraSortedUpdateFrames: ultraStatsAfterOpen.sharc?.sortedUpdateFrames ?? 0,
        c1OpenFloorLuma: c1OpenFloor.meanLuma,
        c1OccludedFloorLuma: c1OccludedFloor.meanLuma,
        viewportGrewOk,
        solidBrick, emptyBrick,
        pagedExtractsCount,
        pagedExtractFloor,
        hadPendingEdit,
        minReleased,
        highRestored,
        destroyed: ctrl.stats().destroyed,
      },
    }
  })

  console.log(`  adapter: ${result.adapter} (timestamp-query: ${result.canTime})`)
  console.log(`  timings (ms):`, JSON.stringify(
    Object.fromEntries(Object.entries(result.timingsMs).map(([k, v]) => [k, Number(v.toFixed(3))])),
  ))
  console.log(`  naadf steps: brute=${result.naadf.bruteMeanSteps.toFixed(2)} -> naadf=${result.naadf.naadfMeanSteps.toFixed(2)} (${(result.naadf.bruteMeanSteps / Math.max(result.naadf.naadfMeanSteps, 1e-4)).toFixed(2)}x fewer steps)`)
  console.log(`  sharc breach convergence (floor luma): sealed=${result.sharc.sealedFloor.meanLuma.toFixed(5)}, f0=${result.sharc.convFrames[0].floor.meanLuma.toFixed(4)}, f4=${result.sharc.convFrames[4].floor.meanLuma.toFixed(4)}, f8=${result.sharc.convFrames[8].floor.meanLuma.toFixed(4)}, f15=${result.sharc.convFrames[15].floor.meanLuma.toFixed(4)}, f24=${result.sharc.convFrames[24].floor.meanLuma.toFixed(4)}, resealed=${result.sharc.resealedFloor.meanLuma.toFixed(5)}`)
  console.log(`  sharc multi-bounce side wall (f24): R=${result.sharc.convFrames[24].side.meanR.toFixed(4)}, G=${result.sharc.convFrames[24].side.meanG.toFixed(4)}, B=${result.sharc.convFrames[24].side.meanB.toFixed(4)}`)
  console.log(`  restir still-cam breach/drop: blocked=${result.restir.blockedLuma.toFixed(4)}, breachF0=${result.restir.breachFrame0Luma.toFixed(4)}, steady=${result.restir.steadyBrightLuma.toFixed(4)}, slabDropF0=${result.restir.slabDropFrame0Luma.toFixed(4)}, preLod=${result.restir.preLodLuma.toFixed(4)}, adjLod=${result.restir.adjLodLuma.toFixed(4)}`)

  // ── Assertions ──
  check(result.validationError === null, `zero WebGPU validation errors (${result.validationError ?? 'none'})`)

  // Wavefront secondary-ray compaction & sorting
  check(
    result.wavefront.activeCount === result.wavefront.expectedActivePx && result.wavefront.activeCount < result.wavefront.width * result.wavefront.height,
    `wavefront compacts sky pixels exactly (${result.wavefront.activeCount}/${result.wavefront.width * result.wavefront.height} active)`,
  )
  check(
    result.wavefront.monotonicViolations === 0 && result.wavefront.duplicatePx === 0,
    '256-bin direction+tile counting sort is strictly monotonic with exact 1-to-1 pixel bijection',
  )
  check(
    result.wavefront.maxSortedVsUnsortedDiff < 1e-3 && result.wavefront.specularDiff < 1e-3 && result.wavefront.aoDiff < 1e-3,
    `sorted wavefront matches unsorted trace across diffuse (${result.wavefront.maxSortedVsUnsortedDiff.toFixed(5)}), specular (${result.wavefront.specularDiff.toFixed(5)}), and AO (${result.wavefront.aoDiff.toFixed(5)})`,
  )

  // NAADF coarse secondary-ray acceleration
  check(
    result.naadf.naadfVsBruteHitMismatch === 0 && result.naadf.maxNaadfDistDiff < 0.05 && result.naadf.breachMismatch === 0
    && result.naadf.breachDistChangedPx > 100 && result.naadf.postBreachMeanDist > result.naadf.preBreachMeanDist + 0.5,
    `6-axis NAADF is 100% conservative before & after real wall breach (${result.naadf.naadfVsBruteHitMismatch}/${result.naadf.breachMismatch} mismatches, meanDist ${result.naadf.preBreachMeanDist.toFixed(2)} -> ${result.naadf.postBreachMeanDist.toFixed(2)}, ${result.naadf.breachDistChangedPx} changed px)`,
  )
  check(
    result.naadf.invalidateBoxMismatch === 0 && result.naadf.invalidateMaxDistDiff < 0.05,
    `NAADF invalidateBox() prevents rays jumping over newly inserted solid bricks without full rebuild (${result.naadf.invalidateBoxMismatch} mismatches, maxDistDiff=${result.naadf.invalidateMaxDistDiff.toFixed(4)})`,
  )
  check(
    result.naadf.grazingNextBrick[0] === 1 && result.naadf.grazingNextBrick[1] === 0 && result.naadf.grazingNextBrick[2] === 0,
    `NAADF grazing corner ray advances strictly along winning exit face (${result.naadf.grazingNextBrick.join(',')})`,
  )
  check(
    result.naadf.naadfMeanSteps < result.naadf.bruteMeanSteps * 0.65,
    `NAADF cuts mean brick traversal steps sharply (${result.naadf.bruteMeanSteps.toFixed(2)} -> ${result.naadf.naadfMeanSteps.toFixed(2)})`,
  )

  // 32-bit WebGPU SHaRC + Split Radiance Cascades
  check(
    result.sharc.sealedFloor.meanLuma < 1e-3 && result.sharc.sealedFloor.maxLuma < 2e-3 && result.sharc.sealedSide.meanLuma < 1e-3,
    `sealed room has zero thin-wall light leakage (floor mean=${result.sharc.sealedFloor.meanLuma.toFixed(5)}, max=${result.sharc.sealedFloor.maxLuma.toFixed(5)})`,
  )
  check(
    result.sharc.convFrames[0].floor.meanLuma > result.sharc.sealedFloor.meanLuma + 0.05,
    `wall breach floods newly exposed room on Frame 0 (${result.sharc.convFrames[0].floor.meanLuma.toFixed(4)})`,
  )
  const steadyLuma = result.sharc.convFrames[24].floor.meanLuma
  const f15Ratio = steadyLuma > 1e-4 ? result.sharc.convFrames[15].floor.meanLuma / steadyLuma : 0
  check(
    steadyLuma > 0.10 && f15Ratio >= 0.90,
    `SHaRC converges to >= 90% steady-state within 15 frames / 250 ms (${(f15Ratio * 100).toFixed(1)}%)`,
  )
  const side24 = result.sharc.convFrames[24].side
  const side0 = result.sharc.singleBounceSide
  check(
    side24.meanLuma > 0.02 && side24.meanR > side24.meanB * 1.15 && side24.meanLuma > side0.meanLuma * 1.07 && side24.meanR > side0.meanR * 1.07,
    `multi-bounce radiance reuse adds genuine secondary gain over bounceFeedback=0 control (multi=${side24.meanLuma.toFixed(4)} vs single=${side0.meanLuma.toFixed(4)}, R=${side24.meanR.toFixed(4)} > B=${side24.meanB.toFixed(4)})`,
  )
  check(
    result.sharc.resealedFloor.meanLuma < 0.005,
    `re-sealing doorway evicts stale SHaRC cache cleanly (${result.sharc.resealedFloor.meanLuma.toFixed(5)})`,
  )
  check(
    result.sharc.preShiftBrightFloor.meanLuma > 0.08 && result.sharc.movedWindowResealedFloor.meanLuma < 0.005,
    `moving-window SHaRC edit eviction survives 16-cell origin shift (${result.sharc.preShiftBrightFloor.meanLuma.toFixed(4)} -> ${result.sharc.movedWindowResealedFloor.meanLuma.toFixed(5)})`,
  )
  check(
    result.sharc.tombstoneSecondPreserved,
    'SHaRC tombstone linear probing preserves colliding neighbor key on eviction with zero duplicate insert',
  )
  check(
    result.sharc.sfSealedFloor.meanLuma < 1e-3 && result.sharc.sfBreachFloor.meanLuma > 0.08,
    `SF large-coordinate (516k/664k) SHaRC preserves zero leak (${result.sharc.sfSealedFloor.meanLuma.toFixed(5)}) & breach flood (${result.sharc.sfBreachFloor.meanLuma.toFixed(4)})`,
  )

  // LOD & Disocclusion-aware ReSTIR
  check(
    result.restir.blockedLuma < 1e-3 && result.restir.breachFrame0Luma > result.restir.steadyBrightLuma * 0.70,
    `still-camera wall breach recovers ReSTIR lighting immediately on Frame 0 (blocked=${result.restir.blockedLuma.toFixed(4)} -> f0=${result.restir.breachFrame0Luma.toFixed(4)}, steady=${result.restir.steadyBrightLuma.toFixed(4)})`,
  )
  check(
    result.restir.slabDropFrame0Luma < result.restir.steadyBrightLuma * 0.05,
    `dynamic slab drop occludes ReSTIR on Frame 0 with zero ghost light (f0=${result.restir.slabDropFrame0Luma.toFixed(4)})`,
  )
  check(
    result.restir.preLodLuma > 0.05
    && Math.abs(result.restir.adjLodLuma - result.restir.preLodLuma) / Math.max(result.restir.preLodLuma, 1e-4) < 0.25
    && result.restir.adjLodAwareRelStd < result.restir.adjLodLegacyRelStd * 0.85
    && result.restir.jumpLod2RelStd > result.restir.adjLodAwareRelStd * 1.15,
    `L0 -> L1 cascade transition retains temporal stability (relStd ${result.restir.adjLodAwareRelStd.toFixed(3)} vs legacy drop ${result.restir.adjLodLegacyRelStd.toFixed(3)}) while L0 -> L2 rejects (${result.restir.jumpLod2RelStd.toFixed(3)})`,
  )
  check(
    Number.isFinite(result.restir.disoccLuma) && result.restir.disoccLuma > 0.05 && result.restir.zeroSpatialMaxDiff < 1e-5,
    `disocclusion sentinel recovers stable ReSTIR lighting (${result.restir.disoccLuma.toFixed(4)}) and honors explicit spatialNeighbors=0 (diff=${result.restir.zeroSpatialMaxDiff.toFixed(6)})`,
  )

  // Controller Ultra end-to-end (Wavefront->SHaRC, 2nd Cascade, Viewport Grow, Paged Extract, Tier Toggle, Teardown)
  check(
    result.controller.ultraSpecOk
    && result.controller.ultraSortDispatches >= 6
    && result.controller.ultraSortedUpdateFrames >= 6,
    `Ultra controller feeds wavefront-sorted rays directly into SHaRC (${result.controller.ultraSortDispatches} sorts, ${result.controller.ultraSortedUpdateFrames} sorted updates)`,
  )
  check(
    result.controller.c1OpenFloorLuma > 0.05 && result.controller.c1OccludedFloorLuma < result.controller.c1OpenFloorLuma * 0.45,
    `Ultra Cascade 1 blocks distant sky outside Cascade 0 (open=${result.controller.c1OpenFloorLuma.toFixed(4)} -> c1Occluded=${result.controller.c1OccludedFloorLuma.toFixed(4)})`,
  )
  const { solidBrick, emptyBrick } = result.controller
  check(solidBrick[0] === 0xffffffff && solidBrick[1] === 0xffffffff && solidBrick[2] !== 0
    && emptyBrick.every(word => word === 0), `paged GI respects empty sectors over nonzero palette data (solid ${solidBrick}, empty ${emptyBrick})`)
  check(
    result.controller.viewportGrewOk
    && result.controller.pagedExtractsCount >= 2
    && result.controller.pagedExtractFloor.meanR > 0.08
    && result.controller.pagedExtractFloor.meanR > result.controller.pagedExtractFloor.meanB * 2.5,
    `Phase6GiController grows viewport dynamically and extracts live paged authored emissive-red bricks through glass (${result.controller.pagedExtractsCount} extracts, R=${result.controller.pagedExtractFloor.meanR.toFixed(4)} > B=${result.controller.pagedExtractFloor.meanB.toFixed(4)})`,
  )
  check(
    result.controller.hadPendingEdit && result.controller.minReleased && result.controller.highRestored && result.controller.destroyed,
    'Phase6GiController tier downgrade/upgrade (ultra -> min -> high) and Studio destroy() manage GPU resources cleanly',
  )

  await finish('phase6-gi-rays-gpu')
} catch (err) {
  console.error(err)
  await finish('phase6-gi-rays-gpu', 1, 'error')
}
