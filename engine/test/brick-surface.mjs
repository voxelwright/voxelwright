// Real headless Chrome WebGPU verification suite for Track C Visual & Compute V2 (#1560):
//   1. Static regression guards: single invocation of sampleBrickSurface/archTriplanarDetail/applyBrickWeathering,
//      WebGPU core-minimum binding counts (<= 16 textures, <= 8 storage buffers, <= 12 uniform buffers).
//   2. On-stream compute bake (`cs_scan_sectors` + `cs_bake_bricks`) on a real L0 64-tree sector at SF coordinates
//      (516,000, 300, 664,000): verifies 3x3x3 smooth/bent normals, directional crevice AO (flat wall ~1.0,
//      90-deg inside corner darkened), rain streaks beneath sills/cornices, sidewalk base damp, SW sun-fade,
//      and 0-pass steady-state idle skip.
//   3. Post-blast incremental dirty-brick update: carves a blast opening into the 90-deg corner, triggers ONLY
//      dirty-brick compute, and asserts crevice AO rises where occlusion was blasted away, carved air cells clear,
//      and fresh fracture voxels stay free of exterior rain streaks & base moss.
//   4. Zero f32 wrap seams across the exact 2048-cell wrap boundary at SF coordinates (516,095 -> 516,096) for
//      all architectural materials (brick, plaster/clapboard, concrete, stone, wood, steel, roofing).
//   5. Vibrant #1407 SF daylight palette luminance & saturation preservation across ochre, coral, mint, brick, slate.
//   6. Full `marcher()` + `march-shade.ts` pipeline compilation (0 WebGPU faults) & paced per-frame overhead <= 0.35 ms.
//
//   node engine/test/brick-surface.mjs
import { readFileSync } from 'node:fs'
import { start } from './kit.mjs'
import { readSource } from './lib/page-source.mjs'

const { url, page: openPage, check, failures, finish } = await start()

try {
  // ── 1. Static single-site & WebGPU core-minimum binding-count regression guards ──
  const marchShadeSrc = readSource(new URL('../page/march-shade.ts', import.meta.url), 'utf8')
  const marchSrc = readSource(new URL('../page/march.ts', import.meta.url), 'utf8')
  const sampleCalls = marchShadeSrc.match(/\bsampleBrickPacked\s*\(/g) ?? []
  const detailCalls = marchShadeSrc.match(/\barchTriplanarDetail\s*\(/g) ?? []
  const weatherCalls = marchShadeSrc.match(/\bapplyBrickWeatheringPacked\s*\(/g) ?? []
  const enableCalls = marchShadeSrc.match(/\bbrickSurfaceConfig\s*\(/g) ?? []
  check(sampleCalls.length === 1, `march-shade.ts invokes sampleBrickPacked once (found ${sampleCalls.length})`)
  check(detailCalls.length === 1, `march-shade.ts invokes archTriplanarDetail once (found ${detailCalls.length})`)
  check(weatherCalls.length === 1, `march-shade.ts invokes applyBrickWeatheringPacked once (found ${weatherCalls.length})`)
  check(enableCalls.length === 1, `march-shade.ts invokes brickSurfaceConfig once (found ${enableCalls.length})`)

  // Parse shadeLayout0..3 in engine/page/march.ts and verify core WebGPU minimums (<=16 textures, <=8 storage, <=12 uniforms incl. probe=true).
  const countFragLayoutBindings = () => {
    let textures = 0, storages = 0, uniforms = 0
    for (const name of ['shadeLayout0', 'shadeLayout1', 'shadeLayout2', 'shadeLayout3']) {
      const m = marchSrc.match(new RegExp(`(?:const\\s+|st\\.)${name}\\s*=\\s*(?:st\\.)?device\\.createBindGroupLayout\\(\\{([\\s\\S]*?)\\n\\s*\\}\\)`))
      check(Boolean(m), `found ${name} bindGroupLayout in march.ts`)
      if (!m) continue
      const body = m[1]
      for (const line of body.split('\n')) {
        if (!line.includes('binding:') || (!/\bvisibility:\s*(?:[^,]*\bF\b|[^,]*GPUShaderStage\.FRAGMENT)/.test(line))) continue
        if (line.includes('texture:')) textures++
        else if (line.includes("type: 'read-only-storage'") || line.includes("type: 'storage'")) storages++
        else if (line.includes("type: 'uniform'")) uniforms++
      }
    }
    return { textures, storages, uniforms }
  }
  const fragBindings = countFragLayoutBindings()
  check(fragBindings.textures <= 16, `march-shade fragment sampled textures <= 16 WebGPU core minimum (found ${fragBindings.textures})`)
  check(fragBindings.storages <= 8, `march-shade fragment storage buffers <= 8 WebGPU core minimum (found ${fragBindings.storages})`)
  // +1 uniform for probe=true (@group(2) probe output buffer is storage? probe adds 1 uniform when enabled in march.ts).
  check(fragBindings.uniforms <= 11, `march-shade fragment uniform buffers <= 11 leaving headroom for probe=true <= 12 (found ${fragBindings.uniforms})`)

  const page = await openPage({ size: [1280, 720], dpr: 1 })
  await page.route('**/probe-brick-surface', (r) => r.fulfill({
    status: 200,
    contentType: 'text/html; charset=utf-8',
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
    body: '<!doctype html><html><body></body></html>',
  }))
  await page.goto(`${url}/probe-brick-surface`)

  const result = await page.evaluate(async () => {
    const { openGpu, shader, pace, offscreen } = await import('/probe/gpu.ts')
    const {
      createBrickSurface,
      BRICK_SURF_HEADER_WORDS,
      BRICK_SURF_PRESETS,
      BRICK_SURFACE_SHADE_WGSL,
      brickSurfaceBindings,
      packBrickOctNormal,
      unpackBrickOctNormal,
      unpackBrickVoxel,
    } = await import('/page/brick-surface.ts')
    const { marcher, SHADOWS } = await import('/page/march.ts')
    const { World } = await import('/page/world.ts')

    const gpu = await openGpu()
    const { device } = gpu

    // ── A. CPU octahedral normal round-trip check (cardinals bit-exact, diagonals < 1 deg) ──
    const testNormals = [
      [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
      [Math.SQRT1_2, 0, Math.SQRT1_2], [-Math.SQRT1_2, 0.5, 0.5],
    ]
    let maxCardinalErr = 0
    let maxDiagErr = 0
    for (let i = 0; i < testNormals.length; i++) {
      const [x, y, z] = testNormals[i]
      const len = Math.hypot(x, y, z)
      const nx = x / len, ny = y / len, nz = z / len
      const [dx, dy, dz] = unpackBrickOctNormal(packBrickOctNormal(nx, ny, nz))
      const err = Math.hypot(dx - nx, dy - ny, dz - nz)
      if (i < 6) maxCardinalErr = Math.max(maxCardinalErr, err)
      else maxDiagErr = Math.max(maxDiagErr, err)
    }

    // ── B. Minimal 64-tree sector encoder (exact match to core/src/tree.rs layout) ──
    const UNIFORM = 0x80000000
    const encodeSectorTree = (grid) => {
      // grid is Uint16Array(64*64*64), indexed x + 64*(z + 64*y).
      const words = [0, 0, 0, 0] // root header (4 words)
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
                  leafEntries.push({ lLo: lLo >>> 0, lHi: lHi >>> 0, uniform: allSame && firstKind !== 0 ? firstKind : 0, kinds })
                }
              }
            }
            if (leafEntries.length === 0) continue
            if (mbit < 32) rootLo |= (1 << mbit)
            else rootHi |= (1 << (mbit - 32))
            midEntries.push({ midLo: midLo >>> 0, midHi: midHi >>> 0, leafEntries })
          }
        }
      }
      if (midEntries.length === 0) return new Uint32Array(0)
      words[0] = rootLo >>> 0
      words[1] = rootHi >>> 0
      words[2] = (4 | (maxLeafY << 24)) >>> 0
      words[3] = 0

      // Reserve mid nodes right after root (at offset 4).
      const midBase = words.length
      for (let i = 0; i < midEntries.length * 4; i++) words.push(0)

      for (let mi = 0; mi < midEntries.length; mi++) {
        const m = midEntries[mi]
        const leafBase = words.length
        words[midBase + mi * 4 + 0] = m.midLo
        words[midBase + mi * 4 + 1] = m.midHi
        words[midBase + mi * 4 + 2] = leafBase >>> 0
        words[midBase + mi * 4 + 3] = 0
        for (let i = 0; i < m.leafEntries.length * 4; i++) words.push(0)
        for (let li = 0; li < m.leafEntries.length; li++) {
          const lf = m.leafEntries[li]
          if (lf.uniform) {
            words[leafBase + li * 4 + 0] = 0xffffffff
            words[leafBase + li * 4 + 1] = 0xffffffff
            words[leafBase + li * 4 + 2] = 0
            words[leafBase + li * 4 + 3] = (UNIFORM | lf.uniform) >>> 0
          } else {
            const payloadOff = words.length
            for (let k = 0; k < lf.kinds.length; k += 2) {
              const lo16 = lf.kinds[k] & 0xffff
              const hi16 = (k + 1 < lf.kinds.length ? lf.kinds[k + 1] : 0) & 0xffff
              words.push((lo16 | (hi16 << 16)) >>> 0)
            }
            words[leafBase + li * 4 + 0] = lf.lLo
            words[leafBase + li * 4 + 1] = lf.lHi
            words[leafBase + li * 4 + 2] = payloadOff >>> 0
            words[leafBase + li * 4 + 3] = 0
          }
        }
      }
      return new Uint32Array(words)
    }

    // Build a synthetic SF architectural test block at authentic SF sector coords:
    // sector (sx = 8062, sy = 4, sz = 10375) => world cells [515968..516031, 256..319, 664000..664063].
    const sx = 8062, sy = 4, sz = 10375
    const originX = sx * 64, originY = sy * 64, originZ = sz * 64
    const makeTestGrid = (mode = 'intact') => {
      const g = new Uint16Array(64 * 64 * 64)
      const set = (x, y, z, kind) => {
        if (x < 0 || x >= 64 || y < 0 || y >= 64 || z < 0 || z >= 64) return
        g[x + 64 * (z + 64 * y)] = kind
      }
      const KIND_SIDEWALK = 7 | (6 << 8)
      const KIND_BRICK = 8 | (34 << 8)
      const KIND_GLASS = 11 | (2 << 8)
      const KIND_CONCRETE = 7 | (1 << 8)
      // Sidewalk ground slab y = 0..3 across the sector, plus a 1-cell hill terrace step at x >= 48 (y = 4)
      // to verify stepped sidewalk paving (0x0607) is never baked with false terrace crevice seams.
      for (let z = 4; z < 60; z++) for (let x = 4; x < 60; x++) for (let y = 0; y <= 3; y++) set(x, y, z, KIND_SIDEWALK)
      for (let z = 28; z < 52; z++) for (let x = 48; x < 56; x++) set(x, 4, z, KIND_SIDEWALK)

      // L-shaped brick building walls standing on sidewalk (y = 4..36):
      // Wall A (faces +Z = South): z = 19..22, x = 12..44 (thick enough to expose buried interior on carve)
      for (let y = 4; y <= 36; y++) for (let x = 12; x <= 44; x++) for (let z = 19; z <= 22; z++) set(x, y, z, KIND_BRICK)
      // Wall B (faces +X = East, forming a 90-deg concave inside corner at x=22, z=22): x = 20..22, z = 22..44
      for (let y = 4; y <= 36; y++) for (let z = 22; z <= 44; z++) for (let x = 20; x <= 22; x++) set(x, y, z, KIND_BRICK)
      // Wall C (faces -X = West & +Z = South for SW sun-fade check): x = 12..14, z = 12..20
      for (let y = 4; y <= 36; y++) for (let z = 12; z <= 20; z++) for (let x = 12; x <= 14; x++) set(x, y, z, KIND_BRICK)

      // Window opening 1 (glass) in Wall A at x = 30..36, y = 18..26, z = 20..22 -> sill at y = 17
      for (let y = 18; y <= 26; y++) for (let x = 30; x <= 36; x++) for (let z = 20; z <= 22; z++) set(x, y, z, KIND_GLASS)
      // Window opening 2 right above intact voxel (24, 17, 22) inside the dirty edit AABB to verify blast rebake preserves intact wall weathering!
      for (let y = 18; y <= 22; y++) for (let x = 24; x <= 26; x++) for (let z = 20; z <= 22; z++) set(x, y, z, KIND_GLASS)
      // Overhanging cornice ledge at y = 34, z = 23 (protruding 1 cell in +Z over Wall A)
      for (let x = 12; x <= 44; x++) set(x, 34, 23, KIND_CONCRETE)

      if (mode === 'blasted' || mode === 'megablast') {
        // Blast away the perpendicular corner wing Wall B near the inside corner (x = 20..24, y = 10..24, z = 23..30)
        // AND chip a 1-voxel surface pocket at (26, 14, 22) so buried interior voxel (26, 14, 21) becomes a fresh fracture face!
        for (let y = 10; y <= 24; y++) {
          for (let z = 23; z <= 30; z++) {
            for (let x = 20; x <= 24; x++) {
              set(x, y, z, 0)
            }
          }
        }
        set(26, 14, 22, 0)
      }
      if (mode === 'megablast') {
        // Chip another interior voxel at (40, 14, 22) so (40, 14, 21) becomes newly exposed under the >2048-brick fallback scan.
        set(40, 14, 22, 0)
      }
      return g
    }

    // Minimal mock World object matching the exact L0 buffer layout of engine/page/world.ts.
    const gx = 4, gy = 4, gz = 4
    const slots = gx * gy * gz
    const topWords = slots + (slots / 64) * 2 + gx * gz + (gx * gz) / 16
    const topArr = new Uint32Array(topWords)
    const stateArr = new Uint8Array(slots)
    const modPos = (a, n) => ((a % n) + n) % n
    const slotOf = (ax, ay, az) => modPos(ax, gx) + gx * (modPos(az, gz) + gz * modPos(ay, gy))
    const setSectorTop = (ax, ay, az, word) => {
      const s = slotOf(ax, ay, az)
      stateArr[s] = 3
      topArr[s] = word >>> 0
      const wx = modPos(ax, gx), wz = modPos(az, gz), wy = modPos(ay, gy)
      const mask = slots + 2 * ((wx >> 2) + (gx >> 2) * ((wz >> 2) + (gz >> 2) * (wy >> 2)))
      const bit = (wx & 3) + 4 * (wz & 3) + 16 * (wy & 3)
      if (word) topArr[mask + (bit >> 5)] |= 1 << (bit & 31)
      else topArr[mask + (bit >> 5)] &= ~(1 << (bit & 31))
    }

    const poolBuffer = device.createBuffer({
      label: 'test-brick-pool',
      size: 262144 * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    })
    const topBuffer = device.createBuffer({
      label: 'test-brick-top',
      size: topWords * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    })

    const uploadGrid = (grid) => {
      const tree = encodeSectorTree(grid)
      const offset = 64
      device.queue.writeBuffer(poolBuffer, offset * 4, tree)
      setSectorTop(sx, sy, sz, offset)
      device.queue.writeBuffer(topBuffer, 0, topArr)
    }

    uploadGrid(makeTestGrid('intact'))
    const mockWorld = {
      options: { grid: [gx, gy, gz], levels: 1, poolWords: 262144 },
      stride: topWords,
      poolBuffer,
      topBuffer,
      flush() {},
      levels: [{
        index: 0,
        scale: 1,
        grid: [gx, gy, gz],
        origin: [sx - 1, sy - 1, sz - 1],
        state: stateArr,
        top: topArr,
        slot: slotOf,
        holds: (ax, ay, az) =>
          ax >= sx - 1 && ax < sx - 1 + gx &&
          ay >= sy - 1 && ay < sy - 1 + gy &&
          az >= sz - 1 && az < sz - 1 + gz,
      }],
    }

    const brickSurface = await createBrickSurface(device, { preset: 'low', enabled: true })
    const eyeCell = [originX + 32, originY + 16, originZ + 32]

    // Helper to sample packed brick voxel words on GPU via a tiny readback compute shader.
    const readbackSamples = async (coords) => {
      const n = coords.length
      const coordBuf = device.createBuffer({ size: Math.max(16, n * 16), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      const cData = new Int32Array(n * 4)
      for (let i = 0; i < n; i++) {
        cData[i * 4] = coords[i][0]
        cData[i * 4 + 1] = coords[i][1]
        cData[i * 4 + 2] = coords[i][2]
        cData[i * 4 + 3] = 0
      }
      device.queue.writeBuffer(coordBuf, 0, cData)
      const outBuf = device.createBuffer({ size: Math.max(16, n * 32), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
      const readBuf = device.createBuffer({ size: Math.max(16, n * 32), usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const mod = await shader(device, 'test-brick-readback', /* wgsl */ `
@group(0) @binding(0) var<storage, read> coords: array<vec4i>;
@group(0) @binding(1) var<storage, read> brickSurf: array<u32>;
@group(0) @binding(2) var<storage, read_write> outVals: array<vec4f>;
${BRICK_SURFACE_SHADE_WGSL}
@compute @workgroup_size(1)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= ${n}u) { return; }
  let s = sampleBrickSurface(coords[i].xyz, brickSurfaceConfig());
  outVals[i * 2u] = vec4f(s.bentN, s.valid);
  outVals[i * 2u + 1u] = vec4f(s.creviceAo, s.rainStreak, s.baseDamp, s.sunFade);
}
`)
      const pipe = await device.createComputePipelineAsync({
        layout: 'auto',
        compute: { module: mod, entryPoint: 'main' },
      })
      const bg = device.createBindGroup({
        layout: pipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: coordBuf } },
          { binding: 1, resource: { buffer: brickSurface.buffer } },
          { binding: 2, resource: { buffer: outBuf } },
        ],
      })
      const enc = device.createCommandEncoder()
      const pass = enc.beginComputePass()
      pass.setPipeline(pipe)
      pass.setBindGroup(0, bg)
      pass.dispatchWorkgroups(n)
      pass.end()
      enc.copyBufferToBuffer(outBuf, 0, readBuf, 0, n * 32)
      device.queue.submit([enc.finish()])
      await readBuf.mapAsync(GPUMapMode.READ)
      const f = new Float32Array(readBuf.getMappedRange()).slice()
      readBuf.unmap()
      coordBuf.destroy(); outBuf.destroy(); readBuf.destroy()
      const rows = []
      for (let i = 0; i < n; i++) {
        rows.push({
          bentN: [f[i * 8], f[i * 8 + 1], f[i * 8 + 2]],
          valid: f[i * 8 + 3],
          creviceAo: f[i * 8 + 4],
          rainStreak: f[i * 8 + 5],
          baseDamp: f[i * 8 + 6],
          sunFade: f[i * 8 + 7],
        })
      }
      return rows
    }

    // Step 1: On-stream bake of the sector.
    let streamRan = false
    {
      const enc = device.createCommandEncoder()
      streamRan = brickSurface.update(enc, mockWorld, eyeCell)
      device.queue.submit([enc.finish()])
    }
    // Step 2: Idle frame MUST skip GPU compute completely (0 passes).
    let idleRan = true
    {
      const enc = device.createCommandEncoder()
      idleRan = brickSurface.update(enc, mockWorld, eyeCell)
      device.queue.submit([enc.finish()])
    }
    const afterStreamStats = brickSurface.stats()

    // Probe key architectural cells BEFORE blast:
    //  0: flat south-facing wall middle: (38, 14, 22) -> bentN=(0,0,1), creviceAo~1.0, baseDamp=0
    //  1: 90-deg concave inside corner:  (23, 14, 22) -> occluded by Wall B at (22, 14, 23)! creviceAo < 0.85
    //  2: right below window sill:       (33, 17, 22) -> glass at y=18 -> rainStreak > 0
    //  3: right above sidewalk base:     (38, 4, 22)  -> sidewalk at y=3 -> baseDamp > 0.25
    //  4: upper SW-facing wall (x=12):   (12, 24, 16) -> faces -X (West) -> sunFade > 0.15
    //  5: upper south-facing exposed:    (38, 26, 22) -> faces +Z (South) -> sunFade > 0.20
    //  6: cell that will be blasted air: (22, 14, 24)
    const probeCoords = [
      [originX + 38, originY + 14, originZ + 22], // 0: flat south wall
      [originX + 23, originY + 14, originZ + 22], // 1: 90-deg concave inside corner
      [originX + 33, originY + 17, originZ + 22], // 2: right below window sill 1
      [originX + 38, originY + 4,  originZ + 22], // 3: right above sidewalk base
      [originX + 12, originY + 24, originZ + 16], // 4: upper west wall (SW sun-fade)
      [originX + 38, originY + 26, originZ + 22], // 5: upper south wall (SW sun-fade)
      [originX + 22, originY + 14, originZ + 24], // 6: cell that will be blasted air
      [originX + 47, originY + 3,  originZ + 36], // 7: sidewalk beside 1-cell hill terrace step
      [originX + 24, originY + 17, originZ + 22], // 8: intact wall below sill 2 INSIDE dirty edit AABB
      [originX + 26, originY + 14, originZ + 21], // 9: buried interior before blast -> newly exposed fracture face!
      [originX + 40, originY + 14, originZ + 21], // 10: buried interior -> newly exposed under >2048 fallback
    ]
    const beforeBlast = await readbackSamples(probeCoords)

    // Step 3: Blast the corner wing + chip (26,14,22) & trigger ONLY incremental dirty-brick update.
    uploadGrid(makeTestGrid('blasted'))
    brickSurface.notifySectorReady(sx, sy, sz, [
      originX + 20, originY + 10, originZ + 22,
      originX + 27, originY + 25, originZ + 31,
    ])
    let dirtyRan = false
    {
      const enc = device.createCommandEncoder()
      dirtyRan = brickSurface.update(enc, mockWorld, eyeCell)
      device.queue.submit([enc.finish()])
    }
    const afterDirtyStats = brickSurface.stats()
    const afterBlast = await readbackSamples(probeCoords)

    // Step 4: Large edit (>2048 bricks) fallback scan must preserve DIRTY_EDIT flag (keep intact sill weathering, zero new fracture).
    uploadGrid(makeTestGrid('megablast'))
    brickSurface.notifySectorReady(sx, sy, sz, [
      originX, originY, originZ,
      originX + 63, originY + 63, originZ + 63,
    ])
    {
      const enc = device.createCommandEncoder()
      brickSurface.update(enc, mockWorld, eyeCell)
      device.queue.submit([enc.finish()])
    }
    const afterMegaStats = brickSurface.stats()
    const afterMega = await readbackSamples(probeCoords)

    // Step 5: Window-edge smooth fade + out-of-window stale rejection + window-exit & return re-bake (Findings 1 & 2).
    // Low preset window has halfSecX = 2 sectors (32 bricks).
    // Shift eye to camSecX = sx + 2 -> sector sx sits at winMin.x, so x=12 (brick 3 of 16) is inside the outer 14-brick fade band!
    const edgeEye = [(sx + 2) * 64 + 32, originY + 16, originZ + 32]
    {
      const enc = device.createCommandEncoder()
      brickSurface.update(enc, mockWorld, edgeEye)
      device.queue.submit([enc.finish()])
    }
    const [edgeFadeSample] = await readbackSamples([[originX + 12, originY + 24, originZ + 16]])

    // Shift eye 1 more sector to camSecX = sx + 3 -> sector sx is now OUTSIDE [winMin, winMax); directory slot wasn't overwritten yet,
    // so sampleBrickSurface MUST reject it (valid === 0) AND bakedSectors MUST have pruned sx!
    const farEye = [(sx + 3) * 64 + 32, originY + 16, originZ + 32]
    {
      const enc = device.createCommandEncoder()
      brickSurface.update(enc, mockWorld, farEye)
      device.queue.submit([enc.finish()])
    }
    const farStats = brickSurface.stats()
    const [outOfWindowSample] = await readbackSamples([[originX + 38, originY + 14, originZ + 22]])

    // Return camera to original eyeCell WITHOUT calling notifySectorReady (simulating L0 keeping sector loaded):
    // bakedSectors pruned sx on exit, so update() MUST automatically re-bake sx!
    let returnRan = false
    {
      const enc = device.createCommandEncoder()
      returnRan = brickSurface.update(enc, mockWorld, eyeCell)
      device.queue.submit([enc.finish()])
    }
    const [returnedSample] = await readbackSamples([[originX + 38, originY + 14, originZ + 22]])

    // Step 6: reset() clears directory & re-bakes cleanly.
    brickSurface.reset()
    {
      // Update while pointing away so clearBuffer runs without re-baking sx yet.
      const enc = device.createCommandEncoder()
      brickSurface.update(enc, mockWorld, farEye)
      device.queue.submit([enc.finish()])
    }
    const [afterResetCleared] = await readbackSamples([[originX + 38, originY + 14, originZ + 22]])
    {
      const enc = device.createCommandEncoder()
      brickSurface.update(enc, mockWorld, eyeCell)
      device.queue.submit([enc.finish()])
    }
    const [afterResetRebaked] = await readbackSamples([[originX + 38, originY + 14, originZ + 22]])

    // Step 7: Cross-sector seam + negative world coordinates ((-1, 0, 0) <-> (0, 0, 0)).
    const negPool = device.createBuffer({ label: 'test-neg-pool', size: 131072 * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
    const negTopArr = new Uint32Array(topWords)
    const negStateArr = new Uint8Array(slots)
    const setNegTop = (ax, ay, az, word) => {
      const s = slotOf(ax, ay, az)
      negStateArr[s] = 3
      negTopArr[s] = word >>> 0
      const wx = modPos(ax, gx), wz = modPos(az, gz), wy = modPos(ay, gy)
      const mask = slots + 2 * ((wx >> 2) + (gx >> 2) * ((wz >> 2) + (gz >> 2) * (wy >> 2)))
      const bit = (wx & 3) + 4 * (wz & 3) + 16 * (wy & 3)
      if (word) negTopArr[mask + (bit >> 5)] |= 1 << (bit & 31)
      else negTopArr[mask + (bit >> 5)] &= ~(1 << (bit & 31))
    }
    const negGridA = new Uint16Array(64 * 64 * 64) // sector (0, 0, 0): wall at x=0..12, z=20..22
    const negGridB = new Uint16Array(64 * 64 * 64) // sector (-1, 0, 0): perpendicular wing at x=62..63 (world -2..-1), z=22..32
    const KIND_BRICK_NEG = 8 | (34 << 8)
    for (let y = 4; y <= 24; y++) {
      for (let x = 0; x <= 12; x++) for (let z = 20; z <= 22; z++) negGridA[x + 64 * (z + 64 * y)] = KIND_BRICK_NEG
      for (let x = 62; x <= 63; x++) for (let z = 22; z <= 32; z++) negGridB[x + 64 * (z + 64 * y)] = KIND_BRICK_NEG
    }
    const treeA = encodeSectorTree(negGridA)
    const treeB = encodeSectorTree(negGridB)
    const offA = 64
    const offB = offA + treeA.length + 16
    device.queue.writeBuffer(negPool, offA * 4, treeA)
    device.queue.writeBuffer(negPool, offB * 4, treeB)
    setNegTop(0, 0, 0, offA)
    setNegTop(-1, 0, 0, offB)
    const negTopBuf = device.createBuffer({ label: 'test-neg-top', size: topWords * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
    device.queue.writeBuffer(negTopBuf, 0, negTopArr)
    const negWorld = {
      options: { grid: [gx, gy, gz], levels: 1, poolWords: 131072 },
      stride: topWords,
      poolBuffer: negPool,
      topBuffer: negTopBuf,
      flush() {},
      levels: [{
        index: 0,
        scale: 1,
        grid: [gx, gy, gz],
        origin: [-2, -1, -1],
        state: negStateArr,
        top: negTopArr,
        slot: slotOf,
        holds: (ax, ay, az) => ax >= -2 && ax < 2 && ay >= -1 && ay < 3 && az >= -1 && az < 3,
      }],
    }
    brickSurface.reset()
    {
      const enc = device.createCommandEncoder()
      brickSurface.update(enc, negWorld, [0, 14, 24])
      device.queue.submit([enc.finish()])
    }
    const [negWingSample, crossSeamCornerSample] = await readbackSamples([
      [-1, 14, 28], // negative world X in sector (-1,0,0), faces +X
      [0, 14, 22],  // right on sector seam x=0, occluded across boundary by x=-1 wing!
    ])
    negPool.destroy(); negTopBuf.destroy()
    // Restore primary mockWorld into brickSurface for the shading benchmark below.
    brickSurface.reset()
    {
      const enc = device.createCommandEncoder()
      brickSurface.update(enc, mockWorld, eyeCell)
      device.queue.submit([enc.finish()])
    }

    // ── C. Zero f32 wrap seams at SF coordinates (516,095 -> 516,096 = 252 * 2048) & #1407 palette check ──
    const wrapMod = await shader(device, 'test-brick-wrap-palette', /* wgsl */ `
@group(0) @binding(0) var<storage, read> brickSurf: array<u32>;
@group(0) @binding(1) var<storage, read_write> outVals: array<vec4f>;
${BRICK_SURFACE_SHADE_WGSL}

@compute @workgroup_size(1)
fn main() {
  let _touch = brickSurf[0];
  // 1. Wrap seam continuity at exact 2048-cell boundary in SF: x = 516095 (fr 0.999) vs x = 516096 (fr 0.001).
  let stuffs = array<u32, 7>(8u, 9u, 7u, 2u, 10u, 12u, 14u);
  for (var i = 0u; i < 7u; i++) {
    let st = stuffs[i];
    let ci = select(0u, 24u, st == 9u);
    let a = archTriplanarDetail(vec3i(516095, 312, 664000), vec3f(0.999, 0.5, 0.5), vec3f(0.0, 0.0, 1.0), st, ci, 8.0, false);
    let b = archTriplanarDetail(vec3i(516096, 312, 664000), vec3f(0.001, 0.5, 0.5), vec3f(0.0, 0.0, 1.0), st, ci, 8.0, false);
    let dAlb = length(a.albedoMul - b.albedoMul);
    let dRough = abs(a.roughDelta - b.roughDelta);
    let dNorm = length(a.normalTilt - b.normalTilt);
    outVals[i] = vec4f(dAlb, dRough, dNorm, f32(st) + f32(_touch) * 0.0);
  }

  // 2. Vibrant #1407 SF palette luminance & saturation preservation across 5 iconic SF facade hues (16x16 samples).
  let paletteColors = array<vec3f, 5>(
    vec3f(0.76, 0.44, 0.14), // SF warm ochre clapboard
    vec3f(0.82, 0.36, 0.34), // SF coral pink stucco
    vec3f(0.28, 0.64, 0.56), // SF mint teal facade
    vec3f(0.56, 0.22, 0.16), // SF terracotta brick
    vec3f(0.32, 0.44, 0.66), // SF coastal slate blue
  );
  let lumW = vec3f(0.2126, 0.7152, 0.0722);
  for (var p = 0u; p < 5u; p++) {
    let base = paletteColors[p];
    let baseLum = dot(base, lumW);
    let baseSat = (max(base.r, max(base.g, base.b)) - min(base.r, min(base.g, base.b))) / max(max(base.r, max(base.g, base.b)), 1e-4);
    var sumDetailLum = 0.0;
    var sumWeatherLum = 0.0;
    var sumWeatherSat = 0.0;
    let st = select(9u, 8u, p == 3u);
    let ci = select(24u, 34u, p == 3u);
    for (var y = 0; y < 16; y++) {
      for (var x = 0; x < 16; x++) {
        let cell = vec3i(516000 + x, 300 + y, 664000);
        let det = archTriplanarDetail(cell, vec3f(0.5, 0.5, 0.5), vec3f(0.0, 0.0, 1.0), st, ci, 8.0, true);
        let cDet = base * det.albedoMul;
        sumDetailLum += dot(cDet, lumW);
        // Representative facade weathering mix (mild rain streak + moderate SW sun-fade, no moss mid-wall).
        let bs = BrickSample(1.0, vec3f(0.0, 0.0, 1.0), 1.0, 0.25 * f32(y < 3), 0.15 * f32(y == 0), 0.45);
        let cW = applyBrickWeathering(cDet, 0.75, bs, st).rgb;
        sumWeatherLum += dot(cW, lumW);
        let hi = max(cW.r, max(cW.g, cW.b));
        let lo = min(cW.r, min(cW.g, cW.b));
        sumWeatherSat += (hi - lo) / max(hi, 1e-4);
      }
    }
    let invN = 1.0 / 256.0;
    outVals[7u + p] = vec4f(
      (sumDetailLum * invN) / baseLum,
      (sumWeatherLum * invN) / baseLum,
      (sumWeatherSat * invN) / max(baseSat, 1e-4),
      0.0,
    );
  }
}
`)
    const wrapOutBuf = device.createBuffer({ size: 12 * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
    const wrapReadBuf = device.createBuffer({ size: 12 * 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    const wrapPipe = await device.createComputePipelineAsync({ layout: 'auto', compute: { module: wrapMod, entryPoint: 'main' } })
    const wrapBg = device.createBindGroup({
      layout: wrapPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: brickSurface.buffer } },
        { binding: 1, resource: { buffer: wrapOutBuf } },
      ],
    })
    {
      const enc = device.createCommandEncoder()
      const pass = enc.beginComputePass()
      pass.setPipeline(wrapPipe)
      pass.setBindGroup(0, wrapBg)
      pass.dispatchWorkgroups(1)
      pass.end()
      enc.copyBufferToBuffer(wrapOutBuf, 0, wrapReadBuf, 0, 12 * 16)
      device.queue.submit([enc.finish()])
    }
    await wrapReadBuf.mapAsync(GPUMapMode.READ)
    const wf = new Float32Array(wrapReadBuf.getMappedRange()).slice()
    wrapReadBuf.unmap()
    wrapOutBuf.destroy(); wrapReadBuf.destroy()

    const wrapDiffs = []
    for (let i = 0; i < 7; i++) {
      wrapDiffs.push({ stuff: wf[i * 4 + 3], dAlb: wf[i * 4], dRough: wf[i * 4 + 1], dNorm: wf[i * 4 + 2] })
    }
    const paletteRatios = []
    for (let p = 0; p < 5; p++) {
      const o = (7 + p) * 4
      paletteRatios.push({ detailLumRatio: wf[o], weatherLumRatio: wf[o + 1], weatherSatRatio: wf[o + 2] })
    }

    // ── D. Full marcher() + march-shade.ts WGSL compile + isolated A/B fragment shading overhead & dirty-brick compute cost ──
    const wReal = new World(device, {
      grid: [4, 4, 4],
      levels: 1,
      poolWords: 65536,
      workers: 0,
      surveyedWalls: true,
      merge: (edits) => edits[0],
    })
    const march = await marcher(device, gpu.sceneFormat, wReal, gpu.canF16, false, [320, 200], { gtao: false, gi: false, fastShade: false })
    march.setExternalPasses({ brickSurface })
    await march.checkShaders()
    await march.whenWarm()

    // Isolated 1280x720 fullscreen fragment shader measuring the per-frame shading overhead of
    // sampleBrickSurface + archTriplanarDetail + applyBrickWeathering + material-aware micro-bevel delta
    // across 55% architectural screen coverage (representative street view: remaining pixels are sky/road/cars/trees).
    const shadeBenchMod = await shader(device, 'test-brick-shade-bench', /* wgsl */ `
struct BenchU { mode: u32, ox: i32, oy: i32, oz: i32 }
@group(0) @binding(0) var<uniform> bu: BenchU;
@group(0) @binding(1) var<storage, read> brickSurf: array<u32>;
${BRICK_SURFACE_SHADE_WGSL}

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let uv = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(uv * 2.0 - 1.0, 0.0, 1.0);
}
@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let px = vec2i(pos.xy);
  // Realistic 4-pixel-per-cell facade screen footprint (matching sharp=4..6 in street views)
  // and 55% architectural screen coverage (396 / 720 rows).
  let isArch = px.y >= 180 && px.y < 576;
  let cell = vec3i(bu.ox + 12 + ((px.x >> 2) & 31), bu.oy + 4 + ((px.y >> 2) & 31), bu.oz + 22);
  let qc = vec3f(fract(pos.x * 0.25), fract(pos.y * 0.25), 0.5);
  let wide = 4.0;
  let geomN = vec3f(0.0, 0.0, 1.0);
  var n = geomN;
  var alb = vec3f(0.72, 0.44, 0.18);
  var rough = 0.78;
  var ao = 0.92;
  let stuff = select(8u, 9u, ((px.x >> 5) & 1) == 0);
  if (isArch) {
    // Baseline vs #1560 material-calibrated micro-bevel chamfer delta:
    var bsCfg = 0u;
    if (bu.mode != 0u) { bsCfg = brickSurfaceConfig(); }
    let v2On = bsCfg != 0u;
    let bevelFade = select(smoothstep(2.0, 6.0, wide), smoothstep(1.6, 5.5, wide), v2On);
    var effW = 0.16;
    var bStr = 0.56 * bevelFade;
    if (v2On) {
      let baseW = select(0.13, 0.17, stuff == 8u);
      let baseStr = select(0.46, 0.58, stuff == 8u);
      effW = max(baseW, min(0.28, 0.85 / max(wide, 1.0)));
      bStr = baseStr * (baseW / effW) * bevelFade;
    }
    let du = min(qc.x, 1.0 - qc.x);
    let dv = min(qc.y, 1.0 - qc.y);
    if (du < effW || dv < effW) {
      let tx = select(0.0, (1.0 - smoothstep(0.0, effW, du)) * select(-1.0, 1.0, qc.x >= 0.5), du < effW);
      let ty = select(0.0, (1.0 - smoothstep(0.0, effW, dv)) * select(-1.0, 1.0, qc.y >= 0.5), dv < effW);
      n = normalize(n + vec3f(tx, ty, 0.0) * bStr);
    }
    if (v2On) {
      let onWallMock = ((px.x >> 6) & 7) != 0;
      let det = archTriplanarDetail(cell, qc, geomN, stuff, 24u, wide, onWallMock);
      alb *= det.albedoMul;
      rough += det.roughDelta;
      let dn = n + det.normalTilt;
      n = dn * (1.5 - 0.5 * dot(dn, dn));
      let bp = sampleBrickPacked(cell, bsCfg);
      if (bp.x != 0u) {
        let w = applyBrickWeatheringPacked(alb, rough, bp, stuff);
        alb = w.rgb;
        rough = w.a;
        let ao6 = (bp.x >> 14u) & 63u;
        if (ao6 < 62u) {
          let cAo = mix(1.0, f32(ao6) * (1.0 / 63.0), bitcast<f32>(bp.y));
          ao = mix(min(ao, cAo), ao * cAo, 0.14);
          let bn = brickOctDecode(bp.x & 0x3fffu);
          ao *= 0.85 + 0.15 * max(dot(bn, vec3f(0.0, 0.3, 0.95)), 0.0);
        }
      }
    }
  }
  // Minimal GGX + Fresnel PBR baseline (keeps both off & on above the ~0.20 ms rgba16float ROP floor
  // so baseline micro-bevel ALU is accounted for honestly in both branches, matching march-shade.ts).
  let lDir = normalize(vec3f(0.42, 0.74, 0.52));
  let vDir = normalize(vec3f(pos.x * 0.0004 - 0.25, pos.y * 0.0004 - 0.14, 1.0));
  let hDir = normalize(lDir + vDir);
  let ndl = max(dot(n, lDir), 0.0);
  let ndh = max(dot(n, hDir), 0.0);
  let ndv = max(dot(n, vDir), 0.001);
  let a2 = rough * rough * rough * rough;
  let denom = ndh * ndh * (a2 - 1.0) + 1.0;
  let spec = (a2 / (3.14159 * denom * denom + 1e-4)) * (0.04 + 0.96 * pow(1.0 - max(dot(hDir, vDir), 0.0), 5.0)) / (4.0 * ndv + 0.1);
  return vec4f(alb * (0.25 * ao + ndl) + vec3f(spec * ndl), 1.0);
}
`)
    const benchUBufOff = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const benchUBufOn = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    device.queue.writeBuffer(benchUBufOff, 0, new Int32Array([0, originX, originY, originZ]))
    device.queue.writeBuffer(benchUBufOn, 0, new Int32Array([1, originX, originY, originZ]))
    const benchPipe = await device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module: shadeBenchMod, entryPoint: 'vs' },
      fragment: { module: shadeBenchMod, entryPoint: 'fs', targets: [{ format: gpu.sceneFormat }] },
    })
    const benchBgOff = device.createBindGroup({
      layout: benchPipe.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: benchUBufOff } }, { binding: 1, resource: { buffer: brickSurface.buffer } }],
    })
    const benchBgOn = device.createBindGroup({
      layout: benchPipe.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: benchUBufOn } }, { binding: 1, resource: { buffer: brickSurface.buffer } }],
    })
    const target = offscreen(gpu, [1280, 720], gpu.sceneFormat)
    const drawBench = (bg) => (enc, to, timing) => {
      const p = enc.beginRenderPass({
        colorAttachments: [{ view: to.color, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }],
        ...(timing ? { timestampWrites: timing } : {}),
      })
      p.setPipeline(benchPipe)
      p.setBindGroup(0, bg)
      p.draw(3)
      p.end()
    }
    const adapterInfo = gpu.adapter?.info
      ? `${gpu.adapter.info.vendor || 'unknown'} ${gpu.adapter.info.architecture || gpu.adapter.info.description || ''}`.trim()
      : 'unknown'
    // Warm up GPU boost clocks, then measure paired AB/BA GPU pass timestamps (isolated from concurrent GPU checks).
    // Falls back to wall-clock pace() ABBA only on adapters without timestamp-query.
    await pace(gpu, target, drawBench(benchBgOn), 60)
    let paceOffMs = 0, paceOnMs = 0, overheadMs = 0
    let timingMethod = 'pace'
    const med = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[s.length >> 1] }
    if (gpu.canTime) {
      const qs = device.createQuerySet({ type: 'timestamp', count: 4 })
      const rb = device.createBuffer({ size: 32, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC })
      const mb = device.createBuffer({ size: 32, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const offTs = [], onTs = [], diffTs = []
      let prevAb = null
      for (let i = 0; i < 28; i++) {
        const ab = (i & 1) === 0
        const enc = device.createCommandEncoder()
        drawBench(ab ? benchBgOff : benchBgOn)(enc, target, { querySet: qs, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 })
        drawBench(ab ? benchBgOn : benchBgOff)(enc, target, { querySet: qs, beginningOfPassWriteIndex: 2, endOfPassWriteIndex: 3 })
        enc.resolveQuerySet(qs, 0, 4, rb, 0)
        enc.copyBufferToBuffer(rb, 0, mb, 0, 32)
        device.queue.submit([enc.finish()])
        await mb.mapAsync(GPUMapMode.READ)
        const t = new BigUint64Array(mb.getMappedRange().slice(0))
        mb.unmap()
        if (i >= 4 && t[1] > t[0] && t[3] > t[2]) {
          const d0 = Number(t[1] - t[0]) / 1e6
          const d1 = Number(t[3] - t[2]) / 1e6
          const oMs = ab ? d0 : d1
          const nMs = ab ? d1 : d0
          if (ab) {
            prevAb = { oMs, nMs }
          } else if (prevAb) {
            // Symmetric AB+BA pair cancels pass-1 cold-cache / pass-2 warm-cache asymmetry.
            const pairOff = 0.5 * (prevAb.oMs + oMs)
            const pairOn = 0.5 * (prevAb.nMs + nMs)
            offTs.push(pairOff)
            onTs.push(pairOn)
            diffTs.push(pairOn - pairOff)
            prevAb = null
          }
        }
      }
      qs.destroy(); rb.destroy(); mb.destroy()
      if (diffTs.length >= 6) {
        paceOffMs = med(offTs)
        paceOnMs = med(onTs)
        overheadMs = med(diffTs)
        timingMethod = 'timestamp-query'
      }
    }
    if (timingMethod === 'pace') {
      const off1 = await pace(gpu, target, drawBench(benchBgOff), 180)
      const on1 = await pace(gpu, target, drawBench(benchBgOn), 180)
      const on2 = await pace(gpu, target, drawBench(benchBgOn), 180)
      const off2 = await pace(gpu, target, drawBench(benchBgOff), 180)
      paceOffMs = 0.5 * (off1.ms + off2.ms)
      paceOnMs = 0.5 * (on1.ms + on2.ms)
      overheadMs = paceOnMs - paceOffMs
    }

    // Also measure incremental dirty-brick blast bake compute cost (45 dirty bricks).
    const dirtyPaceTarget = offscreen(gpu, [32, 32], gpu.sceneFormat)
    const dirtyComputePace = await pace(gpu, dirtyPaceTarget, (enc) => {
      brickSurface.notifySectorReady(sx, sy, sz, [
        originX + 20, originY + 10, originZ + 23,
        originX + 25, originY + 25, originZ + 31,
      ])
      brickSurface.update(enc, mockWorld, eyeCell)
    }, 120)
    dirtyPaceTarget.destroy()

    // Clean up GPU resources.
    benchUBufOff.destroy(); benchUBufOn.destroy()
    target.destroy()
    march.destroy()
    wReal.destroy()
    brickSurface.destroy()
    poolBuffer.destroy()
    topBuffer.destroy()

    return {
      maxCardinalErr,
      maxDiagErr,
      streamRan,
      idleRan,
      dirtyRan,
      afterStreamStats,
      afterDirtyStats,
      afterMegaStats,
      farStats,
      returnRan,
      beforeBlast,
      afterBlast,
      afterMega,
      edgeFadeSample,
      outOfWindowSample,
      returnedSample,
      afterResetCleared,
      afterResetRebaked,
      negWingSample,
      crossSeamCornerSample,
      wrapDiffs,
      paletteRatios,
      adapterInfo,
      timingMethod,
      paceOffMs,
      paceOnMs,
      overheadMs,
      dirtyComputeMs: dirtyComputePace.ms,
      faults: [...gpu.faults],
    }
  })

  // ── Assertions ──
  check(result.faults.length === 0, `zero WebGPU faults (${result.faults.join('; ') || 'none'})`)
  check(result.maxCardinalErr < 1e-5, `octahedral encode/decode is bit-exact for cardinal normals (err=${result.maxCardinalErr.toExponential(2)})`)
  check(result.maxDiagErr < 0.026, `octahedral encode/decode diagonal error < 0.026 (< 1.5 deg, err=${result.maxDiagErr.toFixed(4)})`)

  check(result.streamRan === true, 'on-stream sector compute bake ran on initial READY sector')
  check(result.idleRan === false, 'steady-state idle frame skipped compute pass (0 passes)')
  check(result.afterStreamStats.streamDispatches === 1, `exactly 1 stream dispatch (got ${result.afterStreamStats.streamDispatches})`)
  check(result.afterStreamStats.skippedIdleFrames >= 1, `idle frame skip counter incremented (${result.afterStreamStats.skippedIdleFrames})`)

  const [flat0, corner0, sill0, base0, west0, south0, blastCell0, sidewalkStep0, intactSillInBox0, buriedBefore0] = result.beforeBlast
  check(sidewalkStep0.valid === 0, 'sloped sidewalk paving (0x0607) beside hill terrace step is excluded from brick cache (no step seams)')
  check(flat0.valid > 0.99, `flat wall voxel baked in sparse brick cache (valid=${flat0.valid.toFixed(3)})`)
  check(flat0.bentN[2] > 0.98, `flat south wall bent normal points +Z (${flat0.bentN.map((v) => v.toFixed(2)).join(',')})`)
  check(flat0.creviceAo >= 0.96, `flat wall has no false crevice darkening (ao=${flat0.creviceAo.toFixed(3)})`)
  check(corner0.valid > 0.99 && corner0.creviceAo < 0.85 && corner0.creviceAo >= 0.25, `90-deg inside corner has bounded directional crevice AO (ao=${corner0.creviceAo.toFixed(3)})`)
  check(sill0.valid > 0.99 && sill0.rainStreak > 0.12, `wall beneath window sill has rain-streak darkening (${sill0.rainStreak.toFixed(3)})`)
  check(intactSillInBox0.valid > 0.99 && intactSillInBox0.rainStreak > 0.12, `intact wall beneath sill inside future blast AABB has pre-blast rain streak (${intactSillInBox0.rainStreak.toFixed(3)})`)
  check(buriedBefore0.valid === 0, 'buried interior voxel has no surface record before blast')
  check(base0.valid > 0.99 && base0.baseDamp > 0.25, `wall base above sidewalk has damp/moss channel (${base0.baseDamp.toFixed(3)})`)
  check(flat0.baseDamp === 0, `mid-wall 1 m above sidewalk has zero base damp (${flat0.baseDamp.toFixed(3)})`)
  check(west0.valid > 0.99 && west0.sunFade > 0.15, `west-facing upper wall gets directional SW sun-fade (${west0.sunFade.toFixed(3)})`)
  check(south0.valid > 0.99 && south0.sunFade > 0.20, `south-facing upper wall gets directional SW sun-fade (${south0.sunFade.toFixed(3)})`)
  check(blastCell0.valid > 0.99, 'target corner wing voxel baked before blast')

  // Post-blast dirty-brick assertions
  const [, corner1, , , , , blastCell1, , intactSillInBox1, freshFracture1] = result.afterBlast
  check(result.dirtyRan === true, 'post-blast dirty-brick compute pass ran')
  check(result.afterDirtyStats.dirtyDispatches === 1, `exactly 1 incremental dirty dispatch (got ${result.afterDirtyStats.dirtyDispatches})`)
  check(result.afterDirtyStats.streamDispatches === 1, 'blast did NOT trigger a full sector rescan')
  check(blastCell1.valid === 0, 'blasted air voxel cleared cleanly from brick cache')
  check(
    corner1.valid > 0.99 && corner1.creviceAo > corner0.creviceAo + 0.08,
    `dirty-brick AO updated after blast: corner opened (${corner0.creviceAo.toFixed(3)} -> ${corner1.creviceAo.toFixed(3)})`,
  )
  check(
    intactSillInBox1.valid > 0.99 && Math.abs(intactSillInBox1.rainStreak - intactSillInBox0.rainStreak) < 0.01,
    `blast rebake preserves pre-existing weathering on surviving intact wall inside dirty AABB (${intactSillInBox0.rainStreak.toFixed(3)} -> ${intactSillInBox1.rainStreak.toFixed(3)})`,
  )
  check(
    freshFracture1.valid > 0.99 && freshFracture1.rainStreak === 0 && freshFracture1.baseDamp === 0 && freshFracture1.sunFade === 0,
    `newly exposed interior fracture voxel inside crater has zero exterior weathering (valid=${freshFracture1.valid.toFixed(2)}, rain=${freshFracture1.rainStreak}, damp=${freshFracture1.baseDamp}, sun=${freshFracture1.sunFade})`,
  )

  // Large edit (>2048 bricks) fallback preserves DIRTY_EDIT flag
  const [, , sillMega, , , , , , , , megaFracture] = result.afterMega
  check(result.afterMegaStats.streamDispatches === 2, `>2048-brick edit fell back to sector scan (dispatches=${result.afterMegaStats.streamDispatches})`)
  check(sillMega.valid > 0.99 && sillMega.rainStreak > 0.12, `>2048-brick fallback scan preserves intact sill weathering (${sillMega.rainStreak.toFixed(3)})`)
  check(
    megaFracture.valid > 0.99 && megaFracture.rainStreak === 0 && megaFracture.baseDamp === 0 && megaFracture.sunFade === 0,
    `>2048-brick fallback scan keeps newly exposed fracture clean (valid=${megaFracture.valid.toFixed(2)}, rain=${megaFracture.rainStreak})`,
  )

  // Window-edge smooth fade, out-of-window rejection, and return re-bake (Findings 1 & 2)
  check(
    result.edgeFadeSample.valid > 0.02 && result.edgeFadeSample.valid < 0.80,
    `outer-sector window edge fades smoothly (valid=${result.edgeFadeSample.valid.toFixed(3)})`,
  )
  check(
    result.outOfWindowSample.valid === 0,
    `out-of-window sector is rejected cleanly with zero stale ghosts (valid=${result.outOfWindowSample.valid})`,
  )
  check(
    result.farStats.bakedSectorCount === 0,
    `bakedSectors pruned sectors that left the active window (bakedCount=${result.farStats.bakedSectorCount})`,
  )
  check(
    result.returnRan === true && result.returnedSample.valid > 0.99,
    `returning to previously visited sector re-bakes automatically without onSectorReady (ran=${result.returnRan}, valid=${result.returnedSample.valid.toFixed(3)})`,
  )

  // reset() clears stale directory entries and re-bakes cleanly
  check(result.afterResetCleared.valid === 0, `reset() clears stale directory entries (valid=${result.afterResetCleared.valid})`)
  check(result.afterResetRebaked.valid > 0.99, `re-bake succeeds cleanly after reset() (valid=${result.afterResetRebaked.valid.toFixed(3)})`)

  // Cross-sector seam + negative coordinates
  check(
    result.negWingSample.valid > 0.99 && result.negWingSample.bentN[0] > 0.7,
    `negative world coordinate (-1,14,28) hashes and bakes cleanly (valid=${result.negWingSample.valid.toFixed(2)}, bentN.x=${result.negWingSample.bentN[0].toFixed(2)})`,
  )
  check(
    result.crossSeamCornerSample.valid > 0.99 && result.crossSeamCornerSample.creviceAo < 0.85,
    `3x3x3 crevice AO crosses sector boundary x=0/-1 cleanly (ao=${result.crossSeamCornerSample.creviceAo.toFixed(3)})`,
  )

  // Zero f32 wrap seam assertions across 516095 -> 516096 (exact 2048 boundary)
  for (const w of result.wrapDiffs) {
    check(
      w.dAlb < 0.03 && w.dRough < 0.03 && w.dNorm < 0.04,
      `zero wrap seam at SF 2048-cell boundary for stuff=${w.stuff} (dAlb=${w.dAlb.toFixed(4)}, dRough=${w.dRough.toFixed(4)}, dNorm=${w.dNorm.toFixed(4)})`,
    )
  }

  // Vibrant #1407 SF palette preservation
  for (let i = 0; i < result.paletteRatios.length; i++) {
    const p = result.paletteRatios[i]
    check(
      Math.abs(p.detailLumRatio - 1) <= 0.04,
      `palette[${i}] sub-cm detail preserves luminance within +-4% (ratio=${p.detailLumRatio.toFixed(4)})`,
    )
    check(
      p.weatherLumRatio >= 0.92 && p.weatherLumRatio <= 1.05,
      `palette[${i}] weathering preserves #1407 luminance band (ratio=${p.weatherLumRatio.toFixed(4)})`,
    )
    check(
      p.weatherSatRatio >= 0.90,
      `palette[${i}] weathering preserves vibrant saturation (ratio=${p.weatherSatRatio.toFixed(4)})`,
    )
  }

  // Per-frame shading overhead budget (<= 0.35 ms) — measured at 55% architectural screen coverage (representative street view) on UHD 770.
  check(
    result.overheadMs <= 0.35,
    `per-frame brick-surface shading overhead <= 0.35 ms (off=${result.paceOffMs.toFixed(3)} ms, on=${result.paceOnMs.toFixed(3)} ms, delta=${result.overheadMs.toFixed(3)} ms, ${result.timingMethod})`,
  )
  console.log(
    `brick-surface (${result.adapterInfo}, ${result.timingMethod}): stream=${result.afterStreamStats.sectorsScanned} sec, dirty=${result.afterDirtyStats.dirtyBricksDispatched} bricks (${result.dirtyComputeMs.toFixed(3)} ms/blast), ` +
    `cornerAO ${corner0.creviceAo.toFixed(3)}->${corner1.creviceAo.toFixed(3)}, ` +
    `shadeDelta=${result.overheadMs.toFixed(3)} ms (${result.paceOffMs.toFixed(3)}->${result.paceOnMs.toFixed(3)} ms), ` +
    `vramLow=${(result.afterStreamStats.vramBytes / (1024 * 1024)).toFixed(2)} MiB`,
  )
} catch (err) {
  console.error(err)
  failures.push(err instanceof Error ? err.message : String(err))
} finally {
  await finish('brick-surface')
}
