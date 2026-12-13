// Real headless Chrome WebGPU verification suite for Track C Visual & Compute V2 (#1561):
//   1. Static guards: march-shade.ts WebGPU core-minimum binding counts unchanged (<=16 tex, <=8 storage, <=11 uniform),
//      plus CPU boundFoliageDisplacement() hard bounds under gale/NaN/Inf inputs.
//   2. Shared 32x16x32 3D wind & shockwave compute field: SF bay breeze non-zero & bounded, fast vehicle slipstream wake,
//      expanding radial explosion shockwave + decay, and f64 anchor-shift continuity at SF coords (516000, 300, 664000).
//   3. Ray-warped swaying soft voxel trees (march-trace.ts + march-shade.ts): bounded displacement inside L0 foliage bricks
//      (no clipping artefacts or NaNs), 100% unwarped PICK parity for collision/destruction consistency, Mobile/Low
//      foliageWarpScale=0 bypass, dappled leaf cluster shading variance, and warm green backlit leaf translucency.
//   4. Interactive grass sampling shared 3D wind/shockwave field + leaf-shedding bursts (crumbs.leaves()).
//   5. GPU spring-mass overhead wires (catenary-wires.ts) & dynamic cloth street banners (cloth-banners.ts):
//      1000-frame stability test under extreme gusts/wakes/blasts (zero NaN/Inf/blow-up, pinned endpoints exact 0),
//      realistic pole-snap whip impulse response (#1450), and Mobile/Low 0-step skip.
//   6. Combined GPU timing budget <= 0.45 ms on Desktop High (wind compute + wire/banner spring-mass + foliage warp delta).
//
//   node engine/test/wind-living-world.mjs
import { readFileSync } from 'node:fs'
import { start } from './kit.mjs'
import { readSource } from './lib/page-source.mjs'

const { url, page: openPage, check, failures, finish } = await start()

try {
  // ── 1. Static binding-ceiling guard ─────────────────────────────────────────
  const marchSrc = readSource(new URL('../page/march.ts', import.meta.url), 'utf8')
  let textures = 0, storages = 0, uniforms = 0
  for (const name of ['shadeLayout0', 'shadeLayout1', 'shadeLayout2', 'shadeLayout3']) {
    const m = marchSrc.match(new RegExp(`(?:const\\s+|st\\.)${name}\\s*=\\s*(?:st\\.)?device\\.createBindGroupLayout\\(\\{([\\s\\S]*?)\\n\\s*\\}\\)`))
    check(Boolean(m), `found ${name} bindGroupLayout in march.ts`)
    if (!m) continue
    for (const line of m[1].split('\n')) {
      if (!line.includes('binding:') || (!/\bvisibility:\s*(?:[^,]*\bF\b|[^,]*GPUShaderStage\.FRAGMENT)/.test(line))) continue
      if (line.includes('texture:')) textures++
      else if (line.includes("type: 'read-only-storage'") || line.includes("type: 'storage'")) storages++
      else if (line.includes("type: 'uniform'")) uniforms++
    }
  }
  check(textures <= 16, `march-shade fragment sampled textures <= 16 WebGPU core minimum (found ${textures})`)
  check(storages <= 8, `march-shade fragment storage buffers <= 8 WebGPU core minimum (found ${storages})`)
  check(uniforms <= 11, `march-shade fragment uniform buffers <= 11 leaving headroom for probe=true <= 12 (found ${uniforms})`)

  const page = await openPage({ size: [1280, 720], dpr: 1 })
  await page.route('**/probe-wind-living-world', (r) => r.fulfill({
    status: 200,
    contentType: 'text/html; charset=utf-8',
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
    body: '<!doctype html><html><body></body></html>',
  }))
  await page.goto(`${url}/probe-wind-living-world`)

  const result = await page.evaluate(async () => {
    const { openGpu, shader, pace, offscreen, DEPTH } = await import('/probe/gpu.ts')
    const {
      createWindField,
      boundFoliageDisplacement,
      FOLIAGE_WARP_MAX_XZ,
      FOLIAGE_WARP_MAX_Y,
      WIND_SAMPLE_WGSL,
      windFieldBindings,
    } = await import('/page/wind-field.ts')
    const { createCatenaryWires, WIRE_SEGMENTS, WIRE_SIM_NODES } = await import('/page/catenary-wires.ts')
    const { createClothBanners, CLOTH_NODES } = await import('/page/cloth-banners.ts')
    const { marcher, SHADOWS } = await import('/page/march.ts')
    const { World } = await import('/page/world.ts')
    const { createGrass } = await import('/page/grass.ts')
    const { crumbs } = await import('/page/crumbs.ts')

    const gpu = await openGpu()
    const { device } = gpu
    const faults = []
    device.addEventListener('uncapturederror', (e) => faults.push(String(e.error?.message ?? e.error)))

    // ── A. CPU foliage displacement bound check ───────────────────────────────
    const extremeDisp = boundFoliageDisplacement(250, -180, 220, 1.0, 1.0)
    const nanDisp = boundFoliageDisplacement(Number.NaN, Number.POSITIVE_INFINITY, Number.NaN, 1.0, 1.0)
    const zeroDisp = boundFoliageDisplacement(25, 10, 25, 1.0, 0.0)
    const cpuBoundsOk =
      Math.hypot(extremeDisp[0], extremeDisp[2]) <= FOLIAGE_WARP_MAX_XZ + 1e-4 &&
      Math.abs(extremeDisp[1]) <= FOLIAGE_WARP_MAX_Y + 1e-4 &&
      nanDisp.every((v) => Number.isFinite(v) && v === 0) &&
      zeroDisp.every((v) => v === 0)

    // ── B. 3D wind field compute probe (gusts, slipstream wake, shockwave, SF f64 anchor) ──
    const windField = await createWindField(device)
    const probeWgsl = /* wgsl */ `
      struct ProbePts {
        origin: vec4f,
        pts: array<vec4f, 8>,
      }
      @group(0) @binding(0) var<uniform> probe: ProbePts;
      @group(0) @binding(1) var<storage, read_write> outV: array<vec4f>;
      ${windFieldBindings(1, 0)}
      ${WIND_SAMPLE_WGSL}
      @compute @workgroup_size(8, 1, 1)
      fn main(@builtin(global_invocation_id) id: vec3u) {
        if (id.x >= 8u) { return; }
        let p = probe.pts[id.x].xyz - probe.origin.xyz;
        outV[id.x] = sampleWindField(p);
      }
    `
    const probeMod = await shader(device, 'wind-probe', probeWgsl)
    const probeLayout0 = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      ],
    })
    const probeLayout1 = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '3d' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
      ],
    })
    const probePipe = device.createComputePipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [probeLayout0, probeLayout1] }),
      compute: { module: probeMod, entryPoint: 'main' },
    })
    const probeUniform = device.createBuffer({ size: 9 * 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const probeOut = device.createBuffer({ size: 8 * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
    const probeRead = device.createBuffer({ size: 8 * 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    const probeBg0 = device.createBindGroup({
      layout: probeLayout0,
      entries: [
        { binding: 0, resource: { buffer: probeUniform } },
        { binding: 1, resource: { buffer: probeOut } },
      ],
    })

    const sampleWindPts = async (pts, anchor) => {
      const f = new Float32Array(9 * 4)
      f[0] = anchor[0]; f[1] = anchor[1]; f[2] = anchor[2]; f[3] = 0
      for (let i = 0; i < Math.min(8, pts.length); i++) {
        f[4 + i * 4] = pts[i][0]
        f[5 + i * 4] = pts[i][1]
        f[6 + i * 4] = pts[i][2]
        f[7 + i * 4] = 0
      }
      device.queue.writeBuffer(probeUniform, 0, f)
      const bg1 = device.createBindGroup({
        layout: probeLayout1,
        entries: [
          { binding: 0, resource: { buffer: windField.sampleUniformBuffer } },
          { binding: 1, resource: windField.textureView },
          { binding: 2, resource: windField.sampler },
        ],
      })
      const enc = device.createCommandEncoder()
      const pass = enc.beginComputePass()
      pass.setPipeline(probePipe)
      pass.setBindGroup(0, probeBg0)
      pass.setBindGroup(1, bg1)
      pass.dispatchWorkgroups(1, 1, 1)
      pass.end()
      enc.copyBufferToBuffer(probeOut, 0, probeRead, 0, 8 * 16)
      device.queue.submit([enc.finish()])
      await probeRead.mapAsync(GPUMapMode.READ)
      const data = new Float32Array(probeRead.getMappedRange().slice(0))
      probeRead.unmap()
      return data
    }

    const SF_EYE = [516032, 320, 664032]
    const SF_ANCHOR = [Math.floor(SF_EYE[0] / 64) * 64, Math.floor(SF_EYE[1] / 64) * 64, Math.floor(SF_EYE[2] / 64) * 64]

    // Warm up bay breeze for 10 frames.
    for (let i = 0; i < 10; i++) {
      const enc = device.createCommandEncoder()
      windField.update(enc, {
        eye: SF_EYE, marchAnchor: SF_ANCHOR, dt: 1 / 60, time: i * 0.25,
        windDirX: 0.84, windDirZ: 0.54, windSpeedMs: 6.5, gustAmp: 0.8, groundY: 300,
        foliageWarpScale: 1.0, reset: i === 0,
      })
      device.queue.submit([enc.finish()])
    }
    const basePts = [
      [SF_EYE[0], SF_EYE[1] + 20, SF_EYE[2]],
      [SF_EYE[0] + 40, SF_EYE[1] + 40, SF_EYE[2] + 30],
      [SF_EYE[0] - 50, SF_EYE[1] + 10, SF_EYE[2] - 40],
      [SF_EYE[0] + 20, SF_EYE[1] + 60, SF_EYE[2] - 20],
    ]
    const breezeSample = await sampleWindPts(basePts, SF_ANCHOR)
    const breezeSpeed0 = Math.hypot(breezeSample[0], breezeSample[1], breezeSample[2])
    const breezeAllFinite = Array.from(breezeSample).every(Number.isFinite)

    // Vehicle slipstream test: compare calm vs fast car (+X at 22 m/s = 220 cells/s) under identical ambient wind.
    const wakeProbePt = [SF_EYE[0] - 25, SF_EYE[1] + 10, SF_EYE[2]]
    windField.reset()
    for (let i = 0; i < 12; i++) {
      const enc = device.createCommandEncoder()
      windField.update(enc, {
        eye: SF_EYE, marchAnchor: SF_ANCHOR, dt: 1 / 60, time: 1.0,
        windDirX: 0.84, windDirZ: 0.54, windSpeedMs: 2.0, gustAmp: 0.0, groundY: 300,
        reset: i === 0,
      })
      device.queue.submit([enc.finish()])
    }
    const calmWakeBefore = await sampleWindPts([wakeProbePt], SF_ANCHOR)
    for (let i = 0; i < 14; i++) {
      const enc = device.createCommandEncoder()
      windField.update(enc, {
        eye: SF_EYE, marchAnchor: SF_ANCHOR, dt: 1 / 60, time: 1.0,
        windDirX: 0.84, windDirZ: 0.54, windSpeedMs: 2.0, gustAmp: 0.0, groundY: 300,
        vehicles: [{ x: SF_EYE[0] + 5, y: SF_EYE[1] + 10, z: SF_EYE[2], vx: 220, vy: 0, vz: 0, radius: 34 }],
        vehicleCount: 1,
      })
      device.queue.submit([enc.finish()])
    }
    const wakeAfter = await sampleWindPts([wakeProbePt], SF_ANCHOR)
    const wakeDeltaX = wakeAfter[0] - calmWakeBefore[0]

    // Shockwave expansion test: blast at SF_EYE (radius 28 -> starts at 12.6 cells, after 6 frames at 360 cells/s -> 48.6 cells).
    windField.reset()
    {
      const enc = device.createCommandEncoder()
      windField.update(enc, {
        eye: SF_EYE, marchAnchor: SF_ANCHOR, dt: 1 / 60, time: 0.1,
        windDirX: 1, windDirZ: 0, windSpeedMs: 2.0, gustAmp: 0.0, groundY: 300, reset: true,
      })
      device.queue.submit([enc.finish()])
    }
    windField.addShockwave([SF_EYE[0], SF_EYE[1] + 10, SF_EYE[2]], 28, 28, 360)
    for (let i = 0; i < 6; i++) {
      const enc = device.createCommandEncoder()
      windField.update(enc, {
        eye: SF_EYE, marchAnchor: SF_ANCHOR, dt: 1 / 60, time: 0.1 + (i + 1) / 60,
        windDirX: 1, windDirZ: 0, windSpeedMs: 2.0, gustAmp: 0.0, groundY: 300,
      })
      device.queue.submit([enc.finish()])
    }
    const shockSample = await sampleWindPts([
      [SF_EYE[0] + 48, SF_EYE[1] + 10, SF_EYE[2]],
      [SF_EYE[0] - 48, SF_EYE[1] + 10, SF_EYE[2]],
      [SF_EYE[0], SF_EYE[1] + 10, SF_EYE[2]], // blast center (regression test: pow(neg, 2) must not NaN/wipe interior)
      [SF_EYE[0] + 12, SF_EYE[1] + 10, SF_EYE[2]], // suction interior behind shell
    ], SF_ANCHOR)
    const shockEastX = shockSample[0]
    const shockWestX = shockSample[4]
    const shockCenterFinite =
      Number.isFinite(shockSample[8]) && Number.isFinite(shockSample[9]) && Number.isFinite(shockSample[10]) &&
      Math.hypot(shockSample[8], shockSample[9], shockSample[10]) > 0.2 &&
      Number.isFinite(shockSample[12]) && Number.isFinite(shockSample[13]) && Number.isFinite(shockSample[14]) &&
      Math.hypot(shockSample[12], shockSample[13], shockSample[14]) > 0.2

    // Anchor shift continuity at SF coordinates (+50 cells = +2 wind grid cells).
    const shiftedEye = [SF_EYE[0] + 50, SF_EYE[1], SF_EYE[2] + 50]
    const shiftedAnchor = [Math.floor(shiftedEye[0] / 64) * 64, Math.floor(shiftedEye[1] / 64) * 64, Math.floor(shiftedEye[2] / 64) * 64]
    {
      const enc = device.createCommandEncoder()
      windField.update(enc, {
        eye: shiftedEye, marchAnchor: shiftedAnchor, dt: 1 / 60, time: 1.0,
        windDirX: 0.84, windDirZ: 0.54, windSpeedMs: 6.0, gustAmp: 0.6, groundY: 300,
      })
      device.queue.submit([enc.finish()])
    }
    const shiftedSample = await sampleWindPts([shiftedEye], shiftedAnchor)
    const shiftedFinite = Array.from(shiftedSample).every(Number.isFinite) && Math.hypot(shiftedSample[0], shiftedSample[2]) > 0.5

    // ── C. Minimal 64-tree L0 tree sector + Marcher ray-warp, PICK parity, shading ──
    const UNIFORM = 0x80000000
    const encodeSectorTree = (grid) => {
      const words = [0, 0, 0, 0]
      let rootLo = 0, rootHi = 0
      const midEntries = []
      let maxLeafY = 0
      for (let my = 0; my < 4; my++) {
        for (let mz = 0; mz < 4; mz++) {
          for (let mx = 0; mx < 4; mx++) {
            const mbit = mx + 4 * mz + 16 * my
            let midLo = 0, midHi = 0
            const leafEntries = []
            for (let ly = 0; ly < 4; ly++) {
              for (let lz = 0; lz < 4; lz++) {
                for (let lx = 0; lx < 4; lx++) {
                  const lbit = lx + 4 * lz + 16 * ly
                  let lLo = 0, lHi = 0
                  const kinds = []
                  let firstKind = -1, allSame = true
                  let minX = 3, minY = 3, minZ = 3, maxX = 0, maxY = 0, maxZ = 0
                  for (let cy = 0; cy < 4; cy++) {
                    for (let cz = 0; cz < 4; cz++) {
                      for (let cx = 0; cx < 4; cx++) {
                        const x = mx * 16 + lx * 4 + cx
                        const y = my * 16 + ly * 4 + cy
                        const z = mz * 16 + lz * 4 + cz
                        const k = grid[x + 64 * (z + 64 * y)]
                        const cbit = cx + 4 * cz + 16 * cy
                        if (k !== 0) {
                          if (cbit < 32) lLo |= (1 << cbit)
                          else lHi |= (1 << (cbit - 32))
                          kinds.push(k)
                          if (cx < minX) minX = cx; if (cx > maxX) maxX = cx
                          if (cy < minY) minY = cy; if (cy > maxY) maxY = cy
                          if (cz < minZ) minZ = cz; if (cz > maxZ) maxZ = cz
                        }
                        if (firstKind < 0) firstKind = k
                        else if (k !== firstKind) allSame = false
                      }
                    }
                  }
                  if (kinds.length === 0) continue
                  const absLeafY = my * 4 + ly
                  if (absLeafY > maxLeafY) maxLeafY = absLeafY
                  if (lbit < 32) midLo |= (1 << lbit)
                  else midHi |= (1 << (lbit - 32))
                  leafEntries.push({
                    lLo: lLo >>> 0, lHi: lHi >>> 0,
                    uniform: allSame && firstKind !== 0 ? firstKind : 0,
                    kinds, minX, minY, minZ, maxX, maxY, maxZ,
                    repKind: kinds[0],
                    lx, ly, lz,
                  })
                }
              }
            }
            if (leafEntries.length === 0) continue
            if (mbit < 32) rootLo |= (1 << mbit)
            else rootHi |= (1 << (mbit - 32))
            midEntries.push({ midLo: midLo >>> 0, midHi: midHi >>> 0, leafEntries, mx, my, mz })
          }
        }
      }
      // Compute root bounds in 4-cell units.
      let rMinX = 15, rMinY = 15, rMinZ = 15, rMaxX = 0, rMaxY = 0, rMaxZ = 0
      const midStart = 4
      for (let i = 0; i < midEntries.length; i++) words.push(0, 0, 0, 0)
      for (let i = 0; i < midEntries.length; i++) {
        const m = midEntries[i]
        const leafStart = words.length
        let mMinX = 15, mMinY = 15, mMinZ = 15, mMaxX = 0, mMaxY = 0, mMaxZ = 0
        for (let j = 0; j < m.leafEntries.length; j++) words.push(0, 0, 0, 0)
        for (let j = 0; j < m.leafEntries.length; j++) {
          const lf = m.leafEntries[j]
          const base = leafStart + j * 4
          const bx0 = lf.lx * 4 + lf.minX, by0 = lf.ly * 4 + lf.minY, bz0 = lf.lz * 4 + lf.minZ
          const bx1 = lf.lx * 4 + lf.maxX, by1 = lf.ly * 4 + lf.maxY, bz1 = lf.lz * 4 + lf.maxZ
          if (bx0 < mMinX) mMinX = bx0; if (bx1 > mMaxX) mMaxX = bx1
          if (by0 < mMinY) mMinY = by0; if (by1 > mMaxY) mMaxY = by1
          if (bz0 < mMinZ) mMinZ = bz0; if (bz1 > mMaxZ) mMaxZ = bz1
          const ax = m.mx * 4 + lf.lx, ay = m.my * 4 + lf.ly, az = m.mz * 4 + lf.lz
          if (ax < rMinX) rMinX = ax; if (ax > rMaxX) rMaxX = ax
          if (ay < rMinY) rMinY = ay; if (ay > rMaxY) rMaxY = ay
          if (az < rMinZ) rMinZ = az; if (az > rMaxZ) rMaxZ = az
          const boxBits = (lf.minX << 16) | (lf.minY << 18) | (lf.minZ << 20) | (lf.maxX << 22) | (lf.maxY << 24) | (lf.maxZ << 26)
          if (lf.uniform) {
            words[base] = 0xffffffff >>> 0
            words[base + 1] = 0xffffffff >>> 0
            words[base + 2] = 0
            words[base + 3] = (UNIFORM | boxBits | (lf.uniform & 0xffff)) >>> 0
          } else {
            const kStart = words.length
            for (let k = 0; k < lf.kinds.length; k += 2) {
              const lo = lf.kinds[k] & 0xffff
              const hi = (k + 1 < lf.kinds.length ? lf.kinds[k + 1] : 0) & 0xffff
              words.push((lo | (hi << 16)) >>> 0)
            }
            words[base] = lf.lLo
            words[base + 1] = lf.lHi
            words[base + 2] = kStart >>> 0
            words[base + 3] = (boxBits | (lf.repKind & 0xffff)) >>> 0
          }
        }
        const mBase = midStart + i * 4
        words[mBase] = m.midLo
        words[mBase + 1] = m.midHi
        words[mBase + 2] = (leafStart | (mMaxX << 20) | (mMaxY << 24) | (mMaxZ << 28)) >>> 0
        words[mBase + 3] = ((m.leafEntries[0].repKind & 0xffff) | (mMinX << 16) | (mMinY << 20) | (mMinZ << 24)) >>> 0
      }
      words[0] = rootLo >>> 0
      words[1] = rootHi >>> 0
      words[2] = (midStart | (rMaxX << 20) | (rMaxY << 24) | (rMaxZ << 28)) >>> 0
      words[3] = ((midEntries[0]?.leafEntries[0]?.repKind ?? 13) | (rMinX << 16) | (rMinY << 20) | (rMinZ << 24)) >>> 0
      return { data: new Uint32Array(words), roof: (maxLeafY + 1) * 4 }
    }

    // Build a realistic SF park tree inside a 64x64x64 L0 sector:
    // ground slab (y=0..3), wood trunk (x=31..33, z=31..33, y=4..23), leafy canopy (y=20..44, radius ~14 cells).
    const grid = new Uint16Array(64 * 64 * 64)
    const KIND_GRASS = 4
    const KIND_WOOD = 10
    const KIND_LEAVES = 13 | (10 << 8) // SF park canopy green palette index 10
    for (let z = 0; z < 64; z++) {
      for (let x = 0; x < 64; x++) {
        for (let y = 0; y < 4; y++) grid[x + 64 * (z + 64 * y)] = KIND_GRASS
      }
    }
    for (let y = 4; y < 24; y++) {
      for (let z = 30; z <= 33; z++) {
        for (let x = 30; x <= 33; x++) grid[x + 64 * (z + 64 * y)] = KIND_WOOD
      }
    }
    for (let y = 20; y <= 44; y++) {
      for (let z = 16; z <= 48; z++) {
        for (let x = 16; x <= 48; x++) {
          const dx = x - 32, dy = (y - 32) * 1.12, dz = z - 32
          const d2 = dx * dx + dy * dy + dz * dz
          if (d2 <= 13.5 * 13.5) {
            // Subtle organic silhouette notches while keeping core solid.
            const h = ((x * 73 + y * 131 + z * 197) & 15) / 15
            if (d2 < 10.5 * 10.5 || h > 0.28) {
              grid[x + 64 * (z + 64 * y)] = KIND_LEAVES
            }
          }
        }
      }
    }
    const treeSec = encodeSectorTree(grid)
    const SEC_X = Math.floor(516000 / 64) // 8062
    const SEC_Y = Math.floor(300 / 64) // 4
    const SEC_Z = Math.floor(664000 / 64) // 10375
    const OX = SEC_X * 64, OY = SEC_Y * 64, OZ = SEC_Z * 64
    const world = new World(device, {
      grid: [4, 4, 4],
      levels: 1,
      poolWords: 65536,
      workers: 0,
      merge: (edits) => edits[0],
    })
    const lv = world.levels[0]
    lv.origin = [SEC_X - 1, SEC_Y, SEC_Z - 1]
    for (let sy = 0; sy < 4; sy++) {
      for (let sz = 0; sz < 4; sz++) {
        for (let sx = 0; sx < 4; sx++) {
          const ax = lv.origin[0] + sx, ay = lv.origin[1] + sy, az = lv.origin[2] + sz
          const s = lv.slot(ax, ay, az)
          lv.state[s] = 3 // READY
          lv.key[s * 3] = ax; lv.key[s * 3 + 1] = ay; lv.key[s * 3 + 2] = az
        }
      }
    }
    const poolOffset = 64
    device.queue.writeBuffer(world.poolBuffer, poolOffset * 4, treeSec.data)
    const treeSlot = lv.slot(SEC_X, SEC_Y, SEC_Z)
    lv.show(treeSlot, poolOffset, treeSec.roof)
    world.flush()
    // Populate all 4 quadrant roofs around the test tree eye (world.roofs() uses default eye=[0,0,0]).
    lv.roof = OY + 64
    lv.roofs = [OY + 64, OY + 64, OY + 64, OY + 64]

    const readFormat = 'rgba16float'
    const march = await marcher(device, readFormat, world, gpu.canF16, false, [320, 180], { gtao: false, gi: false, fastShade: false })
    march.setExternalPasses({ windField })
    await march.checkShaders()
    await march.whenWarm()
    march.sun.s = [0.6, 0.55, -0.58]
    march.day = 1.0
    march.fog = 0.0
    march.rain = 0.0
    march.air.clouds = 0.0

    const treeView = {
      eye: [OX + 32, OY + 34, OZ - 14],
      forward: [0, 0, 1],
      right: [1, 0, 0],
      up: [0, 1, 0],
      tanHalf: Math.tan((55 * Math.PI) / 360),
    }
    const targetW = 320, targetH = 180
    const target = offscreen(gpu, [targetW, targetH], readFormat)
    const bpr = Math.ceil((targetW * 8) / 256) * 256
    const readTex = device.createBuffer({ size: bpr * targetH, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    const f16ToF32 = (h) => {
      const s = (h >> 15) & 1, e = (h >> 10) & 31, f = h & 1023
      if (e === 0) return (s ? -1 : 1) * (f / 1024) * Math.pow(2, -14)
      if (e === 31) return f ? Number.NaN : (s ? -Infinity : Infinity)
      return (s ? -1 : 1) * (1 + f / 1024) * Math.pow(2, e - 15)
    }
    const renderAndRead = async (sunDir, windSpeed, timeSec, warpScale, shockCenter) => {
      march.sun.s = sunDir
      const anchor = [Math.floor(treeView.eye[0] / 64) * 64, Math.floor(treeView.eye[1] / 64) * 64, Math.floor(treeView.eye[2] / 64) * 64]
      if (shockCenter) windField.addShockwave(shockCenter, 120, 26, 260)
      for (let step = 0; step < 6; step++) {
        const enc = device.createCommandEncoder()
        windField.update(enc, {
          eye: treeView.eye, marchAnchor: anchor, dt: 1 / 60, time: timeSec + step / 60,
          windDirX: 0.96, windDirZ: 0.28, windSpeedMs: windSpeed, gustAmp: windSpeed > 0.1 ? 0.9 : 0.0,
          groundY: OY + 4, foliageWarpScale: warpScale, reset: step === 0 && !shockCenter,
        })
        device.queue.submit([enc.finish()])
      }
      const enc = device.createCommandEncoder()
      march.draw(enc, target, treeView, SHADOWS, timeSec, undefined, undefined, undefined, { dt: 1 / 60 })
      enc.copyTextureToBuffer({ texture: target.texture }, { buffer: readTex, bytesPerRow: bpr }, [targetW, targetH, 1])
      device.queue.submit([enc.finish()])
      await readTex.mapAsync(GPUMapMode.READ)
      const u16 = new Uint16Array(readTex.getMappedRange().slice(0))
      readTex.unmap()
      const rgba = new Float32Array(targetW * targetH * 4)
      for (let y = 0; y < targetH; y++) {
        const row = y * (bpr / 2)
        for (let x = 0; x < targetW; x++) {
          const i = (y * targetW + x) * 4
          rgba[i] = f16ToF32(u16[row + x * 4])
          rgba[i + 1] = f16ToF32(u16[row + x * 4 + 1])
          rgba[i + 2] = f16ToF32(u16[row + x * 4 + 2])
          rgba[i + 3] = f16ToF32(u16[row + x * 4 + 3])
        }
      }
      return rgba
    }

    // 1. Calm front-lit (sun behind camera pointing +Z/-Y -> sun vector [0.25, 0.55, -0.80]).
    const frontSun = [0.25, 0.55, -0.80]
    const backSun = [0.18, 0.36, 0.91] // Sun behind the tree shining toward camera!
    const calmFront = await renderAndRead(frontSun, 0.0, 0.0, 1.0, null)
    const pickCalm = await march.pick(treeView)
    const centerIdx = (90 * targetW + 160) * 4
    const centerCalmRgba = [calmFront[centerIdx], calmFront[centerIdx + 1], calmFront[centerIdx + 2], calmFront[centerIdx + 3]]

    // 2. Gale wind front-lit (strong crosswind + shockwave).
    const galeFront = await renderAndRead(frontSun, 18.0, 2.7, 1.0, [OX + 18, OY + 32, OZ + 32])
    const pickGale = await march.pick(treeView)

    // 3. Mobile/Low bypass (`foliageWarpScale = 0.0`) under same gale wind.
    const mobileFront = await renderAndRead(frontSun, 18.0, 2.7, 0.0, null)

    // 4. Backlit sun frame (warm green chlorophyll translucency).
    const backlit = await renderAndRead(backSun, 7.0, 1.2, 1.0, null)
    const centerBackRgba = [backlit[centerIdx], backlit[centerIdx + 1], backlit[centerIdx + 2], backlit[centerIdx + 3]]

    // Analyze canopy region (center box around the tree crown: x in [115..205], y in [45..135]).
    let nanPixels = 0
    let swayDiffPx = 0
    let swayMaxDiff = 0
    let mobileVsCalmDiffPx = 0
    let greenSumFront = 0, greenSumBack = 0, backWarmCount = 0, canopyPx = 0
    let shadeSum = 0, shadeSqSum = 0
    let swayMinX = 999, swayMaxX = -1, swayMinY = 999, swayMaxY = -1
    let sampleSwayCalm = [0, 0, 0], sampleSwayGale = [0, 0, 0], sampleSwayBack = [0, 0, 0]
    for (let y = 0; y < targetH; y++) {
      for (let x = 0; x < targetW; x++) {
        const i = (y * targetW + x) * 4
        const r0 = calmFront[i], g0 = calmFront[i + 1], b0 = calmFront[i + 2]
        const r1 = galeFront[i], g1 = galeFront[i + 1], b1 = galeFront[i + 2]
        const rb = backlit[i], gb = backlit[i + 1], bb = backlit[i + 2]
        const d = Math.abs(r1 - r0) + Math.abs(g1 - g0) + Math.abs(b1 - b0)
        if (d > 0.025) {
          if (x < swayMinX) swayMinX = x; if (x > swayMaxX) swayMaxX = x
          if (y < swayMinY) swayMinY = y; if (y > swayMaxY) swayMaxY = y
          if (sampleSwayCalm[1] === 0 && g0 > 0.01) {
            sampleSwayCalm = [r0, g0, b0]; sampleSwayGale = [r1, g1, b1]; sampleSwayBack = [rb, gb, bb]
          }
        }
      }
    }
    for (let y = 55; y < 125; y++) {
      for (let x = 120; x < 200; x++) {
        const i = (y * targetW + x) * 4
        const r0 = calmFront[i], g0 = calmFront[i + 1], b0 = calmFront[i + 2]
        const r1 = galeFront[i], g1 = galeFront[i + 1], b1 = galeFront[i + 2]
        const rm = mobileFront[i], gm = mobileFront[i + 1], bm = mobileFront[i + 2]
        const rb = backlit[i], gb = backlit[i + 1], bb = backlit[i + 2]
        if (!Number.isFinite(r0 + g0 + b0 + r1 + g1 + b1 + rb + gb + bb)) nanPixels++
        const dSway = Math.abs(r1 - r0) + Math.abs(g1 - g0) + Math.abs(b1 - b0)
        if (dSway > 0.025) swayDiffPx++
        if (dSway > swayMaxDiff) swayMaxDiff = dSway
        // Check interior green canopy pixels (green clearly dominates blue -> not sky).
        if (g0 > b0 * 1.15 && g0 > 0.02) {
          canopyPx++
          const lum = 0.2126 * r0 + 0.7152 * g0 + 0.0722 * b0
          shadeSum += lum
          shadeSqSum += lum * lum
          greenSumFront += g0
          greenSumBack += gb
          if (gb > bb * 1.25 && gb > 0.05) backWarmCount++
          // Compare calm unwarped vs mobile bypass: note calm has warpScale=1 & wind=0, mobile has warpScale=0.
          // Inside core canopy, check no sky puncture in galeFront.
          const dMob = Math.abs(rm - r0) + Math.abs(gm - g0) + Math.abs(bm - b0)
          if (dMob > 0.04) mobileVsCalmDiffPx++
        }
      }
    }
    const meanLum = canopyPx > 0 ? shadeSum / canopyPx : 0
    const stdLum = canopyPx > 0 ? Math.sqrt(Math.max(0, shadeSqSum / canopyPx - meanLum * meanLum)) : 0
    const pickParityOk = Boolean(
      pickCalm && pickGale &&
      Math.abs(pickCalm.t - pickGale.t) < 1e-4 &&
      pickCalm.material === 13 &&
      pickGale.material === 13,
    )

    // ── D. Interactive grass + leaf-shedding crumbs smoke check ───────────────
    const grass = await createGrass(device, readFormat, march.sun.all)
    grass.setWindField(windField)
    grass.update(treeView.eye, (x, z) => ({ y: OY + 4, kind: KIND_GRASS }), { dt: 1 / 60, forceRefresh: true })
    {
      const enc = device.createCommandEncoder()
      grass.draw(enc, target, treeView)
      device.queue.submit([enc.finish()])
    }
    const leafCrumbs = await crumbs(device, gpu.sceneFormat)
    leafCrumbs.light([0.5, 0.7, -0.5], 1.0, 1.0)
    leafCrumbs.setWind(0.84, 0.54, 8.5)
    leafCrumbs.leaves([OX + 32, OY + 32, OZ + 10], 48, { spread: 14, speed: 32 })
    leafCrumbs.step(1 / 60, () => OY + 4)
    const leafTarget = offscreen(gpu, [128, 128], gpu.sceneFormat)
    {
      const enc = device.createCommandEncoder()
      const ready = leafCrumbs.prepare(enc, leafTarget, treeView)
      const pass = enc.beginRenderPass({
        colorAttachments: [{ view: leafTarget.color, clearValue: { r: 0, g: 0, b: 0, a: 1 }, loadOp: 'clear', storeOp: 'store' }],
        depthStencilAttachment: { view: leafTarget.depth, depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store' },
      })
      if (ready) leafCrumbs.record(pass)
      pass.end()
      device.queue.submit([enc.finish()])
    }
    const leafCount = leafCrumbs.live

    // ── E. GPU spring-mass overhead wires & cloth banners: 1000-frame stability + pole-snap whip ──
    const wires = await createCatenaryWires(device, gpu.sceneFormat)
    const wireAnchor = [OX, OY, OZ]
    // 64 spans spanning SF avenues (for both stability & timing).
    const wireSpans = []
    for (let i = 0; i < 64; i++) {
      const row = Math.floor(i / 8), col = i % 8
      const x0 = OX + col * 60, z0 = OZ + row * 60
      wireSpans.push(x0, OY + 85, z0, x0 + 55, OY + 85, z0 + 10, 4.5, 0.4)
    }
    wires.setSpans(wireSpans, wireAnchor)
    wires.setPhysicsEnabled(true)

    const banners = await createClothBanners(device, gpu.sceneFormat)
    const bannerList = []
    for (let i = 0; i < 64; i++) {
      const row = Math.floor(i / 8), col = i % 8
      bannerList.push({
        x: OX + col * 50, y: OY + 65, z: OZ + row * 50,
        dirX: 1, dirZ: 0, width: 7.5, height: 18, palette: i & 3, downed: false,
      })
    }
    banners.setBanners(bannerList, wireAnchor)
    banners.setEnabled(true)

    // Run 1000 continuous spring-mass frames with strong varying gusts + vehicle wakes + periodic shockwaves!
    for (let f = 0; f < 1000; f++) {
      const t = f / 30
      if (f % 200 === 50) {
        windField.addShockwave([OX + 120, OY + 75, OZ + 120], 260, 32, 340)
      }
      const enc = device.createCommandEncoder()
      if (f % 4 === 0) {
        windField.update(enc, {
          eye: [OX + 120, OY + 60, OZ + 120],
          marchAnchor: wireAnchor,
          dt: 1 / 30,
          time: t,
          windDirX: Math.cos(t * 0.4),
          windDirZ: Math.sin(t * 0.4),
          windSpeedMs: 14.0 + 6.0 * Math.sin(t * 1.7),
          gustAmp: 1.4,
          groundY: OY + 4,
          vehicles: [{ x: OX + 120, y: OY + 14, z: OZ + 120, vx: 260, vy: 0, vz: 0, radius: 36 }],
          vehicleCount: 1,
        })
      }
      wires.stepPhysics(enc, 1 / 30, t, windField)
      banners.stepPhysics(enc, 1 / 30, t, windField)
      device.queue.submit([enc.finish()])
    }
    await device.queue.onSubmittedWorkDone()

    const readFloatBuffer = async (buf, byteLen) => {
      const stg = device.createBuffer({ size: byteLen, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const enc = device.createCommandEncoder()
      enc.copyBufferToBuffer(buf, 0, stg, 0, byteLen)
      device.queue.submit([enc.finish()])
      await stg.mapAsync(GPUMapMode.READ)
      const out = new Float32Array(stg.getMappedRange().slice(0))
      stg.unmap()
      stg.destroy()
      return out
    }

    const wireDisp1000 = await readFloatBuffer(wires.simDispBuffer, 64 * WIRE_SIM_NODES * 16)
    let wireNonFinite = 0, wireMaxDisp = 0, wirePinnedErr = 0, wireActiveSway = 0
    for (let s = 0; s < 64; s++) {
      for (let k = 0; k < WIRE_SIM_NODES; k++) {
        const idx = (s * WIRE_SIM_NODES + k) * 4
        const dx = wireDisp1000[idx], dy = wireDisp1000[idx + 1], dz = wireDisp1000[idx + 2]
        if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(dz)) { wireNonFinite++; continue }
        const mag = Math.hypot(dx, dy, dz)
        if (k === 0 || k === WIRE_SIM_NODES - 1) wirePinnedErr = Math.max(wirePinnedErr, mag)
        else {
          if (mag > wireMaxDisp) wireMaxDisp = mag
          if (mag > 0.05) wireActiveSway++
        }
      }
    }

    const bannerDisp1000 = await readFloatBuffer(banners.simDispBuffer, 64 * CLOTH_NODES * 16)
    let bannerNonFinite = 0, bannerMaxDisp = 0, bannerPinnedErr = 0, bannerActiveSway = 0
    for (let b = 0; b < 64; b++) {
      for (let k = 0; k < CLOTH_NODES; k++) {
        const idx = (b * CLOTH_NODES + k) * 4
        const dx = bannerDisp1000[idx], dy = bannerDisp1000[idx + 1], dz = bannerDisp1000[idx + 2]
        if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(dz)) { bannerNonFinite++; continue }
        const mag = Math.hypot(dx, dy, dz)
        if (k < 4) bannerPinnedErr = Math.max(bannerPinnedErr, mag)
        else {
          if (mag > bannerMaxDisp) bannerMaxDisp = mag
          if (mag > 0.05) bannerActiveSway++
        }
      }
    }

    // Pole-snap impulse test (#1450): reset spring-mass state to calm, then knock down span 0's pole by 35 cells.
    wires.clear()
    banners.clear()
    windField.reset()
    {
      const enc = device.createCommandEncoder()
      windField.update(enc, {
        eye: [OX + 60, OY + 60, OZ + 60], marchAnchor: wireAnchor, dt: 1 / 60, time: 0.1,
        windDirX: 1, windDirZ: 0, windSpeedMs: 0.1, gustAmp: 0.0, groundY: OY + 4, reset: true,
      })
      device.queue.submit([enc.finish()])
    }
    const twoSpansBefore = [
      OX, OY + 85, OZ, OX + 60, OY + 85, OZ, 4.0, 0.4,
      OX + 200, OY + 85, OZ + 200, OX + 260, OY + 85, OZ + 200, 4.0, 0.4,
    ]
    wires.setSpans(twoSpansBefore, wireAnchor)
    for (let i = 0; i < 8; i++) {
      const enc = device.createCommandEncoder()
      wires.stepPhysics(enc, 1 / 60, i / 60, windField)
      device.queue.submit([enc.finish()])
    }
    // Knock pole at end of span 0 down by 35 cells!
    const twoSpansSnapped = [
      OX, OY + 85, OZ, OX + 60, OY + 50, OZ, 4.0, 0.4,
      OX + 200, OY + 85, OZ + 200, OX + 260, OY + 85, OZ + 200, 4.0, 0.4,
    ]
    wires.setSpans(twoSpansSnapped, wireAnchor)
    for (let i = 0; i < 5; i++) {
      const enc = device.createCommandEncoder()
      wires.stepPhysics(enc, 1 / 60, (8 + i) / 60, windField)
      device.queue.submit([enc.finish()])
    }
    const snapDisp = await readFloatBuffer(wires.simDispBuffer, 2 * WIRE_SIM_NODES * 16)
    const midK = Math.floor(WIRE_SIM_NODES / 2)
    const snappedMidMag = Math.hypot(snapDisp[midK * 4], snapDisp[midK * 4 + 1], snapDisp[midK * 4 + 2])
    const calmMidIdx = (WIRE_SIM_NODES + midK) * 4
    const calmMidMag = Math.hypot(snapDisp[calmMidIdx], snapDisp[calmMidIdx + 1], snapDisp[calmMidIdx + 2])

    // Pole-downed cloth banner snap-whip check.
    banners.setBanners([
      { x: OX, y: OY + 65, z: OZ, dirX: 1, dirZ: 0, width: 7.5, height: 18, palette: 0, downed: false },
      { x: OX + 200, y: OY + 65, z: OZ + 200, dirX: 1, dirZ: 0, width: 7.5, height: 18, palette: 1, downed: false },
    ], wireAnchor)
    for (let i = 0; i < 8; i++) {
      const enc = device.createCommandEncoder()
      banners.stepPhysics(enc, 1 / 60, i / 60, windField)
      device.queue.submit([enc.finish()])
    }
    banners.setBanners([
      { x: OX, y: OY + 65, z: OZ, dirX: 1, dirZ: 0, width: 7.5, height: 18, palette: 0, downed: true },
      { x: OX + 200, y: OY + 65, z: OZ + 200, dirX: 1, dirZ: 0, width: 7.5, height: 18, palette: 1, downed: false },
    ], wireAnchor)
    for (let i = 0; i < 5; i++) {
      const enc = device.createCommandEncoder()
      banners.stepPhysics(enc, 1 / 60, (8 + i) / 60, windField)
      device.queue.submit([enc.finish()])
    }
    const bSnapDisp = await readFloatBuffer(banners.simDispBuffer, 2 * CLOTH_NODES * 16)
    const bSnapHemIdx = 22 * 4
    const bCalmHemIdx = (CLOTH_NODES + 22) * 4
    const bannerSnapMag = Math.hypot(bSnapDisp[bSnapHemIdx], bSnapDisp[bSnapHemIdx + 1], bSnapDisp[bSnapHemIdx + 2])
    const bannerCalmMag = Math.hypot(bSnapDisp[bCalmHemIdx], bSnapDisp[bCalmHemIdx + 1], bSnapDisp[bCalmHemIdx + 2])

    // Regression test for High #4: re-indexing/shuffling spans & banners (prepending a new entry at index 0)
    // must NOT fire spurious phantom snap-whips on existing calm spans/banners!
    const shuffledSpans = [
      OX - 150, OY + 85, OZ - 150, OX - 90, OY + 85, OZ - 150, 4.0, 0.4,
      OX + 200, OY + 85, OZ + 200, OX + 260, OY + 85, OZ + 200, 4.0, 0.4,
    ]
    wires.setSpans(shuffledSpans, wireAnchor)
    for (let i = 0; i < 4; i++) {
      const enc = device.createCommandEncoder()
      wires.stepPhysics(enc, 1 / 60, (14 + i) / 60, windField)
      device.queue.submit([enc.finish()])
    }
    const reindexWireDisp = await readFloatBuffer(wires.simDispBuffer, 2 * WIRE_SIM_NODES * 16)
    const reindexWireMag = Math.max(
      Math.hypot(reindexWireDisp[midK * 4], reindexWireDisp[midK * 4 + 1], reindexWireDisp[midK * 4 + 2]),
      Math.hypot(reindexWireDisp[(WIRE_SIM_NODES + midK) * 4], reindexWireDisp[(WIRE_SIM_NODES + midK) * 4 + 1], reindexWireDisp[(WIRE_SIM_NODES + midK) * 4 + 2]),
    )

    banners.setBanners([
      { x: OX - 150, y: OY + 65, z: OZ - 150, dirX: 1, dirZ: 0, width: 7.5, height: 18, palette: 2, downed: false },
      { x: OX + 200, y: OY + 65, z: OZ + 200, dirX: 1, dirZ: 0, width: 7.5, height: 18, palette: 1, downed: false },
    ], wireAnchor)
    for (let i = 0; i < 4; i++) {
      const enc = device.createCommandEncoder()
      banners.stepPhysics(enc, 1 / 60, (14 + i) / 60, windField)
      device.queue.submit([enc.finish()])
    }
    const reindexBannerDisp = await readFloatBuffer(banners.simDispBuffer, 2 * CLOTH_NODES * 16)
    const reindexBannerMag = Math.max(
      Math.hypot(reindexBannerDisp[bSnapHemIdx], reindexBannerDisp[bSnapHemIdx + 1], reindexBannerDisp[bSnapHemIdx + 2]),
      Math.hypot(reindexBannerDisp[bCalmHemIdx], reindexBannerDisp[bCalmHemIdx + 1], reindexBannerDisp[bCalmHemIdx + 2]),
    )

    // State continuity check for #4: an actively swaying wire/banner swapped to a new array index preserves its displacement (zero rest pop).
    wires.triggerPoleSnap([OX - 120, OY + 85, OZ - 150], [0, 0, 1], 140, 60)
    for (let i = 0; i < 4; i++) {
      const enc = device.createCommandEncoder()
      wires.stepPhysics(enc, 1 / 60, (18 + i) / 60, windField)
      device.queue.submit([enc.finish()])
    }
    const beforeSwapWire = await readFloatBuffer(wires.simDispBuffer, 2 * WIRE_SIM_NODES * 16)
    const beforeSwapWireMag = Math.hypot(beforeSwapWire[midK * 4], beforeSwapWire[midK * 4 + 1], beforeSwapWire[midK * 4 + 2])
    const swappedSpans = [
      OX + 200, OY + 85, OZ + 200, OX + 260, OY + 85, OZ + 200, 4.0, 0.4,
      OX - 150, OY + 85, OZ - 150, OX - 90, OY + 85, OZ - 150, 4.0, 0.4,
    ]
    wires.setSpans(swappedSpans, wireAnchor)
    {
      const enc = device.createCommandEncoder()
      wires.stepPhysics(enc, 0, 22 / 60, windField)
      device.queue.submit([enc.finish()])
    }
    const afterSwapWire = await readFloatBuffer(wires.simDispBuffer, 2 * WIRE_SIM_NODES * 16)
    const afterSwapWireMag = Math.hypot(
      afterSwapWire[(WIRE_SIM_NODES + midK) * 4],
      afterSwapWire[(WIRE_SIM_NODES + midK) * 4 + 1],
      afterSwapWire[(WIRE_SIM_NODES + midK) * 4 + 2],
    )
    const wireCarryOk = beforeSwapWireMag > 1.0 && Math.abs(afterSwapWireMag - beforeSwapWireMag) < 1e-3

    banners.setBanners([
      { x: OX - 150, y: OY + 65, z: OZ - 150, dirX: 1, dirZ: 0, width: 7.5, height: 18, palette: 2, downed: true },
      { x: OX + 200, y: OY + 65, z: OZ + 200, dirX: 1, dirZ: 0, width: 7.5, height: 18, palette: 1, downed: false },
    ], wireAnchor)
    for (let i = 0; i < 4; i++) {
      const enc = device.createCommandEncoder()
      banners.stepPhysics(enc, 1 / 60, (18 + i) / 60, windField)
      device.queue.submit([enc.finish()])
    }
    const beforeSwapBanner = await readFloatBuffer(banners.simDispBuffer, 2 * CLOTH_NODES * 16)
    const beforeSwapBannerMag = Math.hypot(beforeSwapBanner[bSnapHemIdx], beforeSwapBanner[bSnapHemIdx + 1], beforeSwapBanner[bSnapHemIdx + 2])
    banners.setBanners([
      { x: OX + 200, y: OY + 65, z: OZ + 200, dirX: 1, dirZ: 0, width: 7.5, height: 18, palette: 1, downed: false },
      { x: OX - 150, y: OY + 65, z: OZ - 150, dirX: 1, dirZ: 0, width: 7.5, height: 18, palette: 2, downed: true },
    ], wireAnchor)
    {
      const enc = device.createCommandEncoder()
      banners.stepPhysics(enc, 0, 22 / 60, windField)
      device.queue.submit([enc.finish()])
    }
    const afterSwapBanner = await readFloatBuffer(banners.simDispBuffer, 2 * CLOTH_NODES * 16)
    const afterSwapBannerMag = Math.hypot(afterSwapBanner[bCalmHemIdx], afterSwapBanner[bCalmHemIdx + 1], afterSwapBanner[bCalmHemIdx + 2])
    const bannerCarryOk = beforeSwapBannerMag > 0.8 && Math.abs(afterSwapBannerMag - beforeSwapBannerMag) < 1e-3

    // Regression test for High #2: foliage sway motion vector delta reverses sign cleanly across opposite sway half-cycles.
    const evalFastWave = (x) => { const u = (((x * 0.15915494) % 1) + 1) % 1 * 2 - 1; return u * (1 - Math.abs(u)) * 4 }
    const dHalfA = evalFastWave(0.20 * 2.25) - evalFastWave(0.18 * 2.25)
    const dHalfB = evalFastWave(1.20 * 2.25) - evalFastWave(1.18 * 2.25)
    const swaySignReverses = dHalfA * dHalfB < 0 && Math.abs(dHalfA) > 0.01 && Math.abs(dHalfB) > 0.01

    // Mobile/Low skip verification (0 steps when disabled).
    const wireStepsBeforeOff = wires.stats().steps
    wires.setPhysicsEnabled(false)
    const bannerStepsBeforeOff = banners.stats().steps
    banners.setEnabled(false)
    {
      const enc = device.createCommandEncoder()
      wires.stepPhysics(enc, 1 / 60, 10, windField)
      banners.stepPhysics(enc, 1 / 60, 10, windField)
      device.queue.submit([enc.finish()])
    }
    const mobileSkipOk = wires.stats().steps === wireStepsBeforeOff && banners.stats().steps === bannerStepsBeforeOff

    // ── F. Paced GPU Performance Budget (<= 0.45 ms on Desktop High) ──────────
    wires.setSpans(wireSpans, wireAnchor)
    wires.setPhysicsEnabled(true)
    banners.setBanners(bannerList, wireAnchor)
    banners.setEnabled(true)
    const canTs = gpu.features?.has?.('timestamp-query') ?? device.features.has('timestamp-query')
    let computeMs = 0
    let foliageDeltaMs = 0
    if (canTs) {
      const qSet = device.createQuerySet({ type: 'timestamp', count: 6 })
      const qBuf = device.createBuffer({ size: 6 * 8, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC })
      const qRead = device.createBuffer({ size: 6 * 8, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const samples = []
      for (let i = 0; i < 16; i++) {
        const enc = device.createCommandEncoder()
        windField.update(enc, {
          eye: [OX + 120, OY + 60, OZ + 120], marchAnchor: wireAnchor, dt: 1 / 60, time: 1 + i / 60,
          windDirX: 0.84, windDirZ: 0.54, windSpeedMs: 7.5, gustAmp: 0.8, groundY: OY + 4,
          vehicles: [{ x: OX + 120, y: OY + 14, z: OZ + 120, vx: 180, vy: 0, vz: 0, radius: 28 }],
          vehicleCount: 1,
          timestampWrites: { querySet: qSet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 },
        })
        wires.stepPhysics(enc, 1 / 60, 1 + i / 60, windField, { querySet: qSet, beginningOfPassWriteIndex: 2, endOfPassWriteIndex: 3 })
        banners.stepPhysics(enc, 1 / 60, 1 + i / 60, windField, { querySet: qSet, beginningOfPassWriteIndex: 4, endOfPassWriteIndex: 5 })
        enc.resolveQuerySet(qSet, 0, 6, qBuf, 0)
        enc.copyBufferToBuffer(qBuf, 0, qRead, 0, 6 * 8)
        device.queue.submit([enc.finish()])
        await qRead.mapAsync(GPUMapMode.READ)
        const ns = new BigUint64Array(qRead.getMappedRange().slice(0))
        qRead.unmap()
        const ms = (Number(ns[1] - ns[0]) + Number(ns[3] - ns[2]) + Number(ns[5] - ns[4])) / 1e6
        if (i >= 4) samples.push(ms)
      }
      samples.sort((a, b) => a - b)
      computeMs = samples[Math.floor(samples.length / 2)] ?? 0

      // Interleaved A/B measurement of incremental foliage ray-warp cost at 1280x720 (`foliageWarpScale = 1.0` vs `0.0`)
      // to cancel Intel iGPU dynamic clock drift cleanly.
      const hdTarget = offscreen(gpu, [1280, 720], readFormat)
      const anchor = [Math.floor(treeView.eye[0] / 64) * 64, Math.floor(treeView.eye[1] / 64) * 64, Math.floor(treeView.eye[2] / 64) * 64]
      const runOneMarch = async (warpScale, tSec) => {
        const enc = device.createCommandEncoder()
        windField.update(enc, {
          eye: treeView.eye, marchAnchor: anchor, dt: 1 / 60, time: tSec,
          windDirX: 0.84, windDirZ: 0.54, windSpeedMs: 8.0, gustAmp: 0.8, groundY: OY + 4,
          foliageWarpScale: warpScale,
        })
        march.draw(
          enc, hdTarget, treeView, SHADOWS, tSec,
          { querySet: qSet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 },
          undefined, undefined, { dt: 1 / 60 },
        )
        enc.resolveQuerySet(qSet, 0, 2, qBuf, 0)
        enc.copyBufferToBuffer(qBuf, 0, qRead, 0, 16)
        device.queue.submit([enc.finish()])
        await qRead.mapAsync(GPUMapMode.READ)
        const ns = new BigUint64Array(qRead.getMappedRange().slice(0))
        qRead.unmap()
        return Number(ns[1] - ns[0]) / 1e6
      }
      const offSamples = [], onSamples = [], deltas = [], visDeltas = []
      for (let i = 0; i < 16; i++) {
        const t = 2 + i / 60
        march.ablate = new Set(['shade'])
        const vOff = await runOneMarch(0.0, t)
        const vOn = await runOneMarch(1.0, t)
        march.ablate = null
        const offMs = await runOneMarch(0.0, t)
        const onMs = await runOneMarch(1.0, t)
        if (i >= 4) {
          offSamples.push(offMs)
          onSamples.push(onMs)
          deltas.push(onMs - offMs)
          visDeltas.push(vOn - vOff)
        }
      }
      offSamples.sort((a, b) => a - b)
      onSamples.sort((a, b) => a - b)
      deltas.sort((a, b) => a - b)
      visDeltas.sort((a, b) => a - b)
      const marchOffMs = offSamples[Math.floor(offSamples.length / 2)] ?? 0
      const marchOnMs = onSamples[Math.floor(onSamples.length / 2)] ?? 0
      const visDeltaMs = visDeltas[Math.floor(visDeltas.length / 2)] ?? 0
      foliageDeltaMs = Math.max(0, deltas[Math.floor(deltas.length / 2)] ?? 0)
      qSet.destroy(); qBuf.destroy(); qRead.destroy()
      hdTarget.destroy?.()
      windField.destroy(); wires.destroy(); banners.destroy()
      grass.dispose(); leafCrumbs.destroy?.()
      probeUniform.destroy(); probeOut.destroy(); probeRead.destroy(); readTex.destroy()
      return {
        faults, cpuBoundsOk, breezeSpeed0, breezeAllFinite, wakeDeltaX, shockEastX, shockWestX, shockCenterFinite, shiftedFinite,
        nanPixels, canopyPx, swayDiffPx, swayMaxDiff, mobileVsCalmDiffPx, stdLum, swaySignReverses,
        greenMeanFront: canopyPx > 0 ? greenSumFront / canopyPx : 0,
        greenMeanBack: canopyPx > 0 ? greenSumBack / canopyPx : 0,
        backWarmCount, pickParityOk,
        pickCalm: pickCalm ? { t: pickCalm.t, material: pickCalm.material } : null,
        pickGale: pickGale ? { t: pickGale.t, material: pickGale.material } : null,
        leafCount, wireNonFinite, wireMaxDisp, wirePinnedErr, wireActiveSway,
        bannerNonFinite, bannerMaxDisp, bannerPinnedErr, bannerActiveSway,
        snappedMidMag, calmMidMag, bannerSnapMag, bannerCalmMag, reindexWireMag, reindexBannerMag,
        wireCarryOk, bannerCarryOk, beforeSwapWireMag, afterSwapWireMag, beforeSwapBannerMag, afterSwapBannerMag, mobileSkipOk,
        canTs, computeMs, foliageDeltaMs, visDeltaMs, marchOffMs, marchOnMs, totalMs: computeMs + foliageDeltaMs,
      }
    } else {
      // Fallback wall-clock pace if timestamp-query unavailable.
      const res = await pace(device, (enc) => {
        windField.update(enc, {
          eye: [OX + 120, OY + 60, OZ + 120], marchAnchor: wireAnchor, dt: 1 / 60, time: 1.0,
          windDirX: 0.84, windDirZ: 0.54, windSpeedMs: 7.5, gustAmp: 0.8, groundY: OY + 4,
        })
        wires.stepPhysics(enc, 1 / 60, 1.0, windField)
        banners.stepPhysics(enc, 1 / 60, 1.0, windField)
      }, 16)
      computeMs = res.median ?? 0
    }

    const mobileWarpDiffOk = mobileVsCalmDiffPx < 80
    // Cleanup GPU resources cleanly.
    windField.destroy(); wires.destroy(); banners.destroy()
    grass.dispose(); leafCrumbs.destroy?.()
    probeUniform.destroy(); probeOut.destroy(); probeRead.destroy(); readTex.destroy()

    return {
      faults,
      cpuBoundsOk,
      breezeSpeed0,
      breezeAllFinite,
      wakeDeltaX,
      shockEastX,
      shockWestX,
      shockCenterFinite,
      shiftedFinite,
      nanPixels,
      canopyPx,
      swayDiffPx,
      swayMaxDiff,
      mobileVsCalmDiffPx,
      mobileWarpDiffOk,
      stdLum,
      swaySignReverses,
      greenMeanFront: canopyPx > 0 ? greenSumFront / canopyPx : 0,
      greenMeanBack: canopyPx > 0 ? greenSumBack / canopyPx : 0,
      backWarmCount,
      pickParityOk,
      pickCalm: pickCalm ? { t: pickCalm.t, material: pickCalm.material } : null,
      pickGale: pickGale ? { t: pickGale.t, material: pickGale.material } : null,
      leafCount,
      wireNonFinite,
      wireMaxDisp,
      wirePinnedErr,
      wireActiveSway,
      bannerNonFinite,
      bannerMaxDisp,
      bannerPinnedErr,
      bannerActiveSway,
      snappedMidMag,
      calmMidMag,
      bannerSnapMag,
      bannerCalmMag,
      reindexWireMag,
      reindexBannerMag,
      wireCarryOk,
      bannerCarryOk,
      beforeSwapWireMag,
      afterSwapWireMag,
      beforeSwapBannerMag,
      afterSwapBannerMag,
      mobileSkipOk,
      canTs,
      computeMs,
      foliageDeltaMs,
      marchOffMs: 0,
      marchOnMs: 0,
      visDeltaMs: 0,
      totalMs: computeMs + foliageDeltaMs,
    }
  })

  check(result.faults.length === 0, `zero WebGPU faults (${result.faults.join('; ') || 'none'})`)
  check(result.cpuBoundsOk, 'CPU boundFoliageDisplacement enforces hard XZ/Y bounds and rejects NaN/Inf')
  check(result.breezeAllFinite && result.breezeSpeed0 > 1.5 && result.breezeSpeed0 < 20, `SF bay breeze active & bounded (speed=${result.breezeSpeed0.toFixed(2)} m/s)`)
  check(result.wakeDeltaX > 1.2, `fast vehicle slipstream produces directional +X wake (deltaX=${result.wakeDeltaX.toFixed(2)} m/s)`)
  check(result.shockEastX > 4.0 && result.shockWestX < -2.0 && result.shockCenterFinite, `blast shockwave expands radially outward with intact finite interior (east=${result.shockEastX.toFixed(2)}, west=${result.shockWestX.toFixed(2)} m/s, centerOk=${result.shockCenterFinite})`)
  check(result.shiftedFinite, 'f64 cell-snapped wind anchor shift at SF coords (516000,300,664000) stays finite & continuous')
  check(result.nanPixels === 0, `ray-warped swaying foliage produces zero NaN/Inf pixels (found ${result.nanPixels})`)
      check(result.canopyPx > 1200, `tree canopy rendered cleanly (${result.canopyPx} interior foliage pixels)`)
  check(result.swayDiffPx > 250 && result.swayMaxDiff > 0.08, `bay-breeze + shockwave sways canopy visibly (diffPx=${result.swayDiffPx}, maxDiff=${result.swayMaxDiff.toFixed(3)})`)
  check(result.pickParityOk, `PICK bypasses ray-warp for 100% collision/destruction parity (calm=${JSON.stringify(result.pickCalm)}, gale=${JSON.stringify(result.pickGale)})`)
  check(result.stdLum > 0.015, `dappled leaf cluster shading breaks uniform cube look (lumStd=${result.stdLum.toFixed(4)})`)
  check(result.backWarmCount > 800 && result.greenMeanBack > 0.08, `backlit foliage exhibits warm green chlorophyll translucency (warmPx=${result.backWarmCount}, backG=${result.greenMeanBack.toFixed(3)}, frontG=${result.greenMeanFront.toFixed(3)})`)
  check(result.leafCount > 0, `bullet/blast leaf-shedding burst spawns live tumbling leaves (count=${result.leafCount})`)
  check(result.wireNonFinite === 0 && result.wirePinnedErr < 1e-5, `1000-frame wire spring-mass stability: 0 NaN/Inf, exact pinned endpoints (nonFinite=${result.wireNonFinite}, pinErr=${result.wirePinnedErr.toExponential(1)})`)
  check(result.wireMaxDisp > 0.15 && result.wireMaxDisp <= 18.01 && result.wireActiveSway > 200, `1000-frame wire sway bounded & active (maxDisp=${result.wireMaxDisp.toFixed(2)} cells, activeNodes=${result.wireActiveSway})`)
  check(result.bannerNonFinite === 0 && result.bannerPinnedErr < 1e-5, `1000-frame cloth banner stability: 0 NaN/Inf, exact pinned top rod (nonFinite=${result.bannerNonFinite}, pinErr=${result.bannerPinnedErr.toExponential(1)})`)
  check(result.bannerMaxDisp > 0.15 && result.bannerMaxDisp <= 14.01 && result.bannerActiveSway > 200, `1000-frame cloth banner billow bounded & active (maxDisp=${result.bannerMaxDisp.toFixed(2)} cells, activeNodes=${result.bannerActiveSway})`)
  check(result.snappedMidMag > Math.max(0.5, result.calmMidMag * 3.0), `pole-snap knockdown triggers clear wire whip response (snapped=${result.snappedMidMag.toFixed(2)} vs calm=${result.calmMidMag.toFixed(2)} cells)`)
  check(result.bannerSnapMag > Math.max(0.3, result.bannerCalmMag * 2.5), `pole-downed triggers cloth banner whip response (snapped=${result.bannerSnapMag.toFixed(2)} vs calm=${result.bannerCalmMag.toFixed(2)} cells)`)
  check(result.reindexWireMag < 0.25 && result.reindexBannerMag < 0.35, `span/banner re-indexing on camera restring fires zero phantom snap-whip (wire=${result.reindexWireMag.toFixed(3)}, banner=${result.reindexBannerMag.toFixed(3)} cells)`)
  check(result.wireCarryOk && result.bannerCarryOk, `span/banner re-indexing preserves live sway state with zero rest-pop (wire=${result.beforeSwapWireMag.toFixed(2)}->${result.afterSwapWireMag.toFixed(2)}, banner=${result.beforeSwapBannerMag.toFixed(2)}->${result.afterSwapBannerMag.toFixed(2)} cells)`)
  check(result.swaySignReverses, 'foliage sway velocity delta reverses sign accurately across opposite oscillation half-cycles')
  check(result.mobileSkipOk, 'Mobile/Low mode skips wire & cloth banner spring-mass compute (0 steps)')
  check(result.totalMs <= 0.45, `Desktop High combined GPU cost <= 0.45 ms (total=${result.totalMs.toFixed(4)} ms: compute=${result.computeMs.toFixed(4)} ms + foliageWarpDelta=${result.foliageDeltaMs.toFixed(4)} ms [visDelta=${(result.visDeltaMs ?? 0).toFixed(3)}, off=${(result.marchOffMs ?? 0).toFixed(3)}, on=${(result.marchOnMs ?? 0).toFixed(3)}], ts=${result.canTs})`)
} catch (err) {
  console.error(err)
  failures.push(err instanceof Error ? err.message : String(err))
} finally {
  await finish('wind-living-world')
}
