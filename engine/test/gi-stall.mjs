// Direct GPU check for GI clipmap DDA stalls at San Francisco coordinates (#397, #407).
//
// Runs engine/page/gi.ts's real `traceClipmapDDA` WGSL in a small compute pipeline against
// a known block of filled voxels (with real mip-0/1/2 pyramids) at the origin and shifted by
// an exact multiple of every cascade's toroidal period to San Francisco (x ~ 516,000, z ~ 664,000).
// Reads back each ray's DDA iteration count, hit distance, and hit-vs-sky result.
//
//   TMPDIR=/tmp node engine/test/gi-stall.mjs
import { readFileSync } from 'node:fs'
import { start } from './kit.mjs'
import { readSource } from './lib/page-source.mjs'

/** Extract the exact COMMON_GI_WGSL + CLIPMAP_TRACE_WGSL literals from engine/page/gi.ts (for pre-export checkouts). */
function extractDdaWgslFromSource() {
  const src = readSource(new URL('../page/gi.ts', import.meta.url), 'utf8')
  const pull = (name) => {
    const re = new RegExp(`const\\s+${name}\\s*=\\s*/\\*\\s*wgsl\\s*\\*/\\s*\`([\\s\\S]*?)\``)
    const m = re.exec(src)
    if (!m) throw new Error(`could not locate ${name} in engine/page/gi.ts`)
    return m[1]
  }
  return `${pull('COMMON_GI_WGSL')}\n${pull('CLIPMAP_TRACE_WGSL')}`
}

const fallbackWgsl = extractDdaWgslFromSource()
const { url, page: open, check, finish } = await start()

try {
  const page = await open({ size: [640, 360], dpr: 1 })
  await page.route('**/probe-gi-stall', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      },
      body: '<!doctype html><meta charset="utf-8"><title>GI DDA stall probe</title>',
    }),
  )
  await page.goto(`${url}/probe-gi-stall`)

  const result = await page.evaluate(async (sourceFallbackWgsl) => {
    /** @type {any} */
    const gpuMod = await import('/probe/gpu.ts')
    /** @type {any} */
    const giMod = await import('/page/gi.ts')
    const { device } = await gpuMod.openGpu()

    const ddaBase = giMod.GI_CLIPMAP_DDA_WGSL ?? sourceFallbackWgsl
    const loopRe = /for\s*\(\s*var\s+iter\s*=\s*0u\s*;\s*iter\s*<\s*64u\s*;\s*iter\+\+\s*\)\s*\{/g
    const matches = ddaBase.match(loopRe)
    if (!matches || matches.length !== 1) {
      throw new Error(`expected 1 traceClipmapDDA loop header, found ${matches ? matches.length : 0}`)
    }
    const instrumentedDda =
      `var<private> g_ddaIters: u32 = 0u;\n` +
      ddaBase.replace(loopRe, (m) => `${m}\n    g_ddaIters += 1u;`)

    const shaderCode = /* wgsl */ `
struct ProbeParams {
  dimCount: vec4u,
  origins: array<vec4i, 3>,
  voxels: vec4f,
  maxStepsPad: vec4u,
}

struct RayInput {
  ro: vec4f,
  rd: vec4f,
}

struct RayOutput {
  hitT: f32,
  iters: u32,
  isSky: u32,
  luma: f32,
}

@group(0) @binding(0) var prevCas0: texture_3d<f32>;
@group(0) @binding(1) var prevCas1: texture_3d<f32>;
@group(0) @binding(2) var prevCas2: texture_3d<f32>;
@group(0) @binding(3) var<storage, read> facesIn: array<u32>;
@group(0) @binding(4) var repeatSamp: sampler;
@group(0) @binding(5) var<uniform> p: ProbeParams;
@group(0) @binding(6) var<storage, read> raysIn: array<RayInput>;
@group(0) @binding(7) var<storage, read_write> raysOut: array<RayOutput>;

${instrumentedDda}

@compute @workgroup_size(64)
fn cs_probe(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.x;
  if (idx >= p.dimCount.w) {
    return;
  }
  let ray = raysIn[idx];
  g_ddaIters = 0u;
  let hit = traceClipmapDDA(
    ray.ro.xyz,
    normalize(ray.rd.xyz),
    p.maxStepsPad.x,
    p.dimCount.xyz,
    p.origins,
    p.voxels,
    vec3f(0.0, 1.0, 0.0),
    vec3f(0.2, 0.5, 1.0),
    vec3f(0.6, 0.75, 0.95),
    vec3f(0.15, 0.15, 0.15),
    0.0,
  );
  raysOut[idx] = RayOutput(
    hit.a,
    g_ddaIters,
    select(0u, 1u, hit.a < 0.0),
    giLuma(hit.rgb),
  );
}
`
    const mod = await gpuMod.shader(device, 'gi-stall-probe', shaderCode)
    const bgl = device.createBindGroupLayout({
      label: 'gi-stall-probe-bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float', viewDimension: '3d' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float', viewDimension: '3d' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float', viewDimension: '3d' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      ],
    })
    const pipe = device.createComputePipeline({
      label: 'gi-stall-probe-pipe',
      layout: device.createPipelineLayout({ bindGroupLayouts: [bgl] }),
      compute: { module: mod, entryPoint: 'cs_probe' },
    })

    const [DIM_X, DIM_Y, DIM_Z] = giMod.GI_DEFAULT_CASCADE_SIZE
    const VOX = giMod.GI_DEFAULT_VOXEL_CELLS // [8, 32, 128]
    const PER_CAS = DIM_X * DIM_Y * DIM_Z
    const FACE_WORDS = 9

    const f32View = new Float32Array(1)
    const u32View = new Uint32Array(f32View.buffer)
    const f32ToF16 = (val) => {
      f32View[0] = val
      const x = u32View[0]
      const sign = (x >> 16) & 0x8000
      let exp = ((x >> 23) & 0xff) - 127 + 15
      let mant = x & 0x7fffff
      if (exp <= 0) {
        if (exp < -10) return sign
        mant = (mant | 0x800000) >> (1 - exp)
        return sign | ((mant + 0x1000) >> 13)
      }
      if (exp >= 31) return sign | 0x7bff
      return sign | (exp << 10) | ((mant + 0x1000) >> 13)
    }

    /** Build a 3-mip rgba16float 3D texture from a Uint8Array occupancy mask (size DIM_X*DIM_Y*DIM_Z). */
    const uploadCascade = (occ) => {
      const tex = device.createTexture({
        size: [DIM_X, DIM_Y, DIM_Z],
        mipLevelCount: 3,
        dimension: '3d',
        format: 'rgba16float',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      })
      const r16 = f32ToF16(0.8), g16 = f32ToF16(0.4), b16 = f32ToF16(0.2), a16 = f32ToF16(1.0)
      let prev = occ
      let w = DIM_X, h = DIM_Y, d = DIM_Z
      for (let mip = 0; mip < 3; mip++) {
        const data = new Uint16Array(w * h * d * 4)
        for (let z = 0; z < d; z++) {
          for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
              const i = (z * h + y) * w + x
              if (prev[i]) {
                const o = i * 4
                data[o] = r16
                data[o + 1] = g16
                data[o + 2] = b16
                data[o + 3] = a16
              }
            }
          }
        }
        device.queue.writeTexture(
          { texture: tex, mipLevel: mip },
          data,
          { bytesPerRow: w * 8, rowsPerImage: h },
          [w, h, d],
        )
        if (mip < 2) {
          const nw = w >> 1, nh = h >> 1, nd = d >> 1
          const next = new Uint8Array(nw * nh * nd)
          for (let z = 0; z < nd; z++) {
            for (let y = 0; y < nh; y++) {
              for (let x = 0; x < nw; x++) {
                let any = 0
                for (let dz = 0; dz < 2; dz++)
                  for (let dy = 0; dy < 2; dy++)
                    for (let dx = 0; dx < 2; dx++)
                      any |= prev[((z * 2 + dz) * h + (y * 2 + dy)) * w + (x * 2 + dx)]
                next[(z * nh + y) * nw + x] = any
              }
            }
          }
          prev = next
          w = nw; h = nh; d = nd
        }
      }
      return tex
    }

    // Face radiance buffer: constant warm surface radiance (0.8, 0.4, 0.2) on all 6 faces of all cascades.
    const facesData = new Uint32Array(3 * PER_CAS * FACE_WORDS)
    const pack2 = (a, b) => (f32ToF16(a) | (f32ToF16(b) << 16)) >>> 0
    const w0 = pack2(0.8, 0.4), w1 = pack2(0.2, 0.8), w2 = pack2(0.4, 0.2)
    for (let i = 0; i < 3 * PER_CAS; i++) {
      const base = i * FACE_WORDS
      for (let pair = 0; pair < 3; pair++) {
        facesData[base + pair * 3] = w0
        facesData[base + pair * 3 + 1] = w1
        facesData[base + pair * 3 + 2] = w2
      }
    }
    const facesBuf = device.createBuffer({
      size: facesData.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    })
    device.queue.writeBuffer(facesBuf, 0, facesData)

    const repeatSamp = device.createSampler({
      addressModeU: 'repeat',
      addressModeV: 'repeat',
      addressModeW: 'repeat',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
    })

    const setOcc = (occ, x, y, z) => {
      const tx = ((x % DIM_X) + DIM_X) % DIM_X
      const ty = ((y % DIM_Y) + DIM_Y) % DIM_Y
      const tz = ((z % DIM_Z) + DIM_Z) % DIM_Z
      occ[(tz * DIM_Y + ty) * DIM_X + tx] = 1
    }

    // Scene 1: Closed 1-voxel-thick room inside Cascade 0 (voxels x=20..44, y=10..22, z=20..44).
    const roomOcc0 = new Uint8Array(PER_CAS)
    for (let z = 20; z <= 44; z++) {
      for (let y = 10; y <= 22; y++) {
        for (let x = 20; x <= 44; x++) {
          if (x === 20 || x === 44 || y === 10 || y === 22 || z === 20 || z === 44) {
            setOcc(roomOcc0, x, y, z)
          }
        }
      }
    }
    const emptyOcc = new Uint8Array(PER_CAS)
    const roomCas0 = uploadCascade(roomOcc0)
    const emptyCas1 = uploadCascade(emptyOcc)
    const emptyCas2 = uploadCascade(emptyOcc)

    // Scene 2: Cascade 0 -> Cascade 1 handoff (C0 empty; C1 has a closed shell at rel1 x=16..48, y=8..24, z=16..48).
    // With orig1 = [-24, -12, -24], world voxel w1 = orig1 + rel1 spans [-8..24, -4..12, -8..24].
    const handoffOcc1 = new Uint8Array(PER_CAS)
    for (let rz = 16; rz <= 48; rz++) {
      for (let ry = 8; ry <= 24; ry++) {
        for (let rx = 16; rx <= 48; rx++) {
          if (rx === 16 || rx === 48 || ry === 8 || ry === 24 || rz === 16 || rz === 48) {
            setOcc(handoffOcc1, -24 + rx, -12 + ry, -24 + rz)
          }
        }
      }
    }
    const emptyCas0 = uploadCascade(emptyOcc)
    const handoffCas1 = uploadCascade(handoffOcc1)

    // Build a deterministic ray set covering the lead's probe (rd.z = -0.1, rd.x = -0.1), grazing negative axes,
    // diagonals, and positive controls, from voxel centers inside the closed room.
    const unit = (x, y, z) => {
      const l = Math.hypot(x, y, z)
      return [x / l, y / l, z / l]
    }
    const roomRays = []
    const dirs = [
      // Grazing -Z and -X rays (the exact stall directions at SF coordinates)
      unit(0.995, 0.0, -0.1),
      unit(-0.995, 0.0, -0.1),
      unit(0.98, 0.1, -0.1),
      unit(0.98, -0.1, -0.1),
      unit(0.999, 0.0, -0.04),
      unit(0.999, 0.0, -0.02),
      unit(-0.1, 0.0, 0.995),
      unit(-0.1, 0.0, -0.995),
      unit(-0.1, 0.1, 0.98),
      unit(-0.1, -0.1, -0.98),
      unit(-0.04, 0.0, 0.999),
      unit(-0.02, 0.0, -0.999),
      // Moderate negative-axis diagonals
      unit(-0.7, 0.1, -0.7),
      unit(-0.3, -0.2, -0.9),
      unit(-0.9, 0.2, -0.3),
      unit(-0.5, 0.0, -0.5),
      unit(0.4, 0.1, -0.9),
      unit(-0.9, -0.1, 0.4),
      // Pure negative and positive cardinal controls
      [0, 0, -1],
      [-1, 0, 0],
      [0, 0, 1],
      [1, 0, 0],
      [0, 1, 0],
      [0, -1, 0],
    ]
    // Add 40 Fibonacci sphere directions so all octants are covered.
    const golden = Math.PI * (3 - Math.sqrt(5))
    for (let i = 0; i < 40; i++) {
      const y = 1 - ((i + 0.5) / 40) * 2
      const r = Math.sqrt(Math.max(0, 1 - y * y))
      const theta = golden * i
      dirs.push(unit(Math.cos(theta) * r, y, Math.sin(theta) * r))
    }
    // Place rays at the room center (32.5, 16.5, 32.5)*8 = (260, 132, 260) — exact voxel center as in injectCell!
    for (const d of dirs) {
      roomRays.push({ ro: [32.5 * VOX[0], 16.5 * VOX[0], 32.5 * VOX[0]], rd: d })
    }
    // Also place grazing -Z / -X rays starting 1 voxel inside the -Z / -X walls so they cross faces immediately.
    const nearWallStarts = [
      [32.5 * VOX[0], 16.5 * VOX[0], 22.5 * VOX[0]],
      [22.5 * VOX[0], 16.5 * VOX[0], 32.5 * VOX[0]],
      [41.5 * VOX[0], 16.5 * VOX[0], 41.5 * VOX[0]],
    ]
    for (const st of nearWallStarts) {
      for (let i = 0; i < 8; i++) {
        roomRays.push({ ro: st, rd: dirs[i] })
      }
    }

    // Run a batch of rays on a given cascade tuple at a world shift (multiple of 8192 cells = all cascades' period).
    const runBatch = async (cas0, cas1, cas2, rays, maxSteps, shift) => {
      const count = rays.length
      const paramRaw = new ArrayBuffer(96)
      const paramU32 = new Uint32Array(paramRaw)
      const paramI32 = new Int32Array(paramRaw)
      const paramF32 = new Float32Array(paramRaw)

      paramU32[0] = DIM_X
      paramU32[1] = DIM_Y
      paramU32[2] = DIM_Z
      paramU32[3] = count

      const baseOrigs = [
        [0, 0, 0],
        [-24, -12, -24],
        [-30, -15, -30],
      ]
      for (let c = 0; c < 3; c++) {
        const b = 4 + c * 4
        paramI32[b] = baseOrigs[c][0] + shift[0] / VOX[c]
        paramI32[b + 1] = baseOrigs[c][1] + shift[1] / VOX[c]
        paramI32[b + 2] = baseOrigs[c][2] + shift[2] / VOX[c]
        paramI32[b + 3] = 1
      }
      paramF32[16] = VOX[0]
      paramF32[17] = VOX[1]
      paramF32[18] = VOX[2]
      paramF32[19] = 0
      paramU32[20] = maxSteps

      const paramBuf = device.createBuffer({
        size: paramRaw.byteLength,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      })
      device.queue.writeBuffer(paramBuf, 0, paramRaw)

      const rayInF32 = new Float32Array(count * 8)
      for (let i = 0; i < count; i++) {
        const o = i * 8
        rayInF32[o] = rays[i].ro[0] + shift[0]
        rayInF32[o + 1] = rays[i].ro[1] + shift[1]
        rayInF32[o + 2] = rays[i].ro[2] + shift[2]
        rayInF32[o + 3] = 0
        rayInF32[o + 4] = rays[i].rd[0]
        rayInF32[o + 5] = rays[i].rd[1]
        rayInF32[o + 6] = rays[i].rd[2]
        rayInF32[o + 7] = 0
      }
      const rayInBuf = device.createBuffer({
        size: rayInF32.byteLength,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      })
      device.queue.writeBuffer(rayInBuf, 0, rayInF32)

      const outBytes = count * 16
      const outBuf = device.createBuffer({
        size: outBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
      })
      const readBuf = device.createBuffer({
        size: outBytes,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      })

      device.pushErrorScope('validation')
      const bg = device.createBindGroup({
        layout: bgl,
        entries: [
          { binding: 0, resource: cas0.createView({ dimension: '3d' }) },
          { binding: 1, resource: cas1.createView({ dimension: '3d' }) },
          { binding: 2, resource: cas2.createView({ dimension: '3d' }) },
          { binding: 3, resource: { buffer: facesBuf } },
          { binding: 4, resource: repeatSamp },
          { binding: 5, resource: { buffer: paramBuf } },
          { binding: 6, resource: { buffer: rayInBuf } },
          { binding: 7, resource: { buffer: outBuf } },
        ],
      })

      const enc = device.createCommandEncoder()
      const pass = enc.beginComputePass()
      pass.setPipeline(pipe)
      pass.setBindGroup(0, bg)
      pass.dispatchWorkgroups(Math.ceil(count / 64))
      pass.end()
      enc.copyBufferToBuffer(outBuf, 0, readBuf, 0, outBytes)
      device.queue.submit([enc.finish()])
      const gpuErr = await device.popErrorScope()
      if (gpuErr) throw new Error(`WebGPU validation error: ${gpuErr.message}`)

      await readBuf.mapAsync(GPUMapMode.READ)
      const mapped = readBuf.getMappedRange()
      const f32 = new Float32Array(mapped.slice(0))
      const u32 = new Uint32Array(f32.buffer)
      readBuf.unmap()

      paramBuf.destroy()
      rayInBuf.destroy()
      outBuf.destroy()
      readBuf.destroy()

      const rows = []
      for (let i = 0; i < count; i++) {
        rows.push({
          hitT: f32[i * 4],
          iters: u32[i * 4 + 1],
          isSky: u32[i * 4 + 2] !== 0,
          luma: f32[i * 4 + 3],
        })
      }
      return rows
    }

    const summarize = (origRows, sfRows, rays) => {
      let skyOrig = 0, skySf = 0
      let sumItersOrig = 0, sumItersSf = 0
      let minItersOrig = Infinity, maxItersOrig = 0, maxItersSf = 0
      let minHitTOrig = Infinity, minLumaOrig = Infinity
      let maxIterDiff = 0, maxDistDiff = 0, stalledRays = 0
      let worst = null
      for (let i = 0; i < origRows.length; i++) {
        const a = origRows[i], b = sfRows[i]
        if (a.isSky) skyOrig++
        if (b.isSky) skySf++
        sumItersOrig += a.iters
        sumItersSf += b.iters
        if (a.iters < minItersOrig) minItersOrig = a.iters
        if (a.iters > maxItersOrig) maxItersOrig = a.iters
        if (b.iters > maxItersSf) maxItersSf = b.iters
        if (!a.isSky && a.hitT < minHitTOrig) minHitTOrig = a.hitT
        if (!a.isSky && a.luma < minLumaOrig) minLumaOrig = a.luma
        const dIter = Math.abs(b.iters - a.iters)
        const dT = a.isSky !== b.isSky ? Infinity : Math.abs(b.hitT - a.hitT)
        if (b.iters > a.iters) stalledRays++
        if (dIter > maxIterDiff || (dIter === maxIterDiff && !worst)) {
          maxIterDiff = dIter
          worst = {
            index: i,
            rd: rays[i].rd.map((v) => Number(v.toFixed(3))),
            origIters: a.iters,
            sfIters: b.iters,
            origSky: a.isSky,
            sfSky: b.isSky,
            origT: Number(a.hitT.toFixed(2)),
            sfT: Number(b.hitT.toFixed(2)),
          }
        }
        if (Number.isFinite(dT) && dT > maxDistDiff) maxDistDiff = dT
      }
      return {
        count: origRows.length,
        skyOrig,
        skySf,
        minItersOrig,
        minHitTOrig,
        minLumaOrig,
        meanItersOrig: sumItersOrig / origRows.length,
        meanItersSf: sumItersSf / origRows.length,
        maxItersOrig,
        maxItersSf,
        stalledRays,
        maxIterDiff,
        maxDistDiff,
        worst,
      }
    }

    // 516096 = 63 * 8192, 663552 = 81 * 8192 (exact multiple of every cascade's toroidal period, right in SF).
    const ORIGIN = [0, 0, 0]
    const SF = [516096, 0, 663552]

    const roomOrig = await runBatch(roomCas0, emptyCas1, emptyCas2, roomRays, 20, ORIGIN)
    const roomSf = await runBatch(roomCas0, emptyCas1, emptyCas2, roomRays, 20, SF)
    const room = summarize(roomOrig, roomSf, roomRays)

    const handoffOrig = await runBatch(emptyCas0, handoffCas1, emptyCas2, roomRays.slice(0, 64), 48, ORIGIN)
    const handoffSf = await runBatch(emptyCas0, handoffCas1, emptyCas2, roomRays.slice(0, 64), 48, SF)
    const handoff = summarize(handoffOrig, handoffSf, roomRays.slice(0, 64))

    roomCas0.destroy()
    emptyCas0.destroy()
    emptyCas1.destroy()
    handoffCas1.destroy()
    emptyCas2.destroy()
    facesBuf.destroy()

    return { usedExport: Boolean(giMod.GI_CLIPMAP_DDA_WGSL), room, handoff }
  }, fallbackWgsl)

  const fmt = (s) =>
    `${s.count} rays: sky ${s.skyOrig} (origin) vs ${s.skySf} (SF), mean iters ${s.meanItersOrig.toFixed(2)} vs ${s.meanItersSf.toFixed(2)}, max iters ${s.maxItersOrig} vs ${s.maxItersSf}, stalled ${s.stalledRays}, max iter diff ${s.maxIterDiff}, max hit-t diff ${s.maxDistDiff.toFixed(4)}`

  console.log(`  shader source: ${result.usedExport ? 'gi.ts GI_CLIPMAP_DDA_WGSL export' : 'extracted from engine/page/gi.ts'}`)
  console.log(`  closed C0 room (maxSteps=20): ${fmt(result.room)}`)
  if (result.room.worst) {
    const w = result.room.worst
    console.log(`    worst ray #${w.index} rd=[${w.rd.join(', ')}]: origin ${w.origIters} iters (t=${w.origT}, sky=${w.origSky}) vs SF ${w.sfIters} iters (t=${w.sfT}, sky=${w.sfSky})`)
  }
  console.log(`  C0->C1 handoff (maxSteps=48): ${fmt(result.handoff)}`)
  if (result.handoff.worst) {
    const w = result.handoff.worst
    console.log(`    worst ray #${w.index} rd=[${w.rd.join(', ')}]: origin ${w.origIters} iters (t=${w.origT}, sky=${w.origSky}) vs SF ${w.sfIters} iters (t=${w.sfT}, sky=${w.sfSky})`)
  }

  check(
    result.room.skyOrig === 0 && result.room.minItersOrig >= 2 && result.room.minHitTOrig > 1 && result.room.minLumaOrig > 0.3,
    `closed room at origin hits walls with 0 sky (${result.room.skyOrig}/${result.room.count}, minIters=${result.room.minItersOrig}, minHitT=${result.room.minHitTOrig.toFixed(1)}, minLuma=${result.room.minLumaOrig.toFixed(2)})`,
  )
  check(
    result.room.skySf === 0 && result.room.maxIterDiff === 0 && result.room.maxDistDiff < 1e-2,
    `closed room at SF matches origin with 0 stalls (${fmt(result.room)})`,
  )
  check(
    result.handoff.skyOrig === 0 && result.handoff.minItersOrig >= 2 && result.handoff.minHitTOrig > 100 && result.handoff.minLumaOrig > 0.3,
    `C0->C1 handoff at origin hits C1 shell with 0 sky (${result.handoff.skyOrig}/${result.handoff.count}, minIters=${result.handoff.minItersOrig}, minHitT=${result.handoff.minHitTOrig.toFixed(1)})`,
  )
  check(
    result.handoff.skySf === 0 && result.handoff.maxIterDiff === 0 && result.handoff.maxDistDiff < 1e-1,
    `C0->C1 handoff at SF matches origin with 0 stalls (${fmt(result.handoff)})`,
  )
} catch (e) {
  check(false, `gi-stall check ran: ${e?.stack ?? e}`)
}
await finish('gi-stall')
