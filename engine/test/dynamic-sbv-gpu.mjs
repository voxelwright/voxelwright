// #1776 (Phase 4A): Real WebGPU regression suite verifying:
//   1. Raytraced Dynamic SBVs reading from unified 4^3 paged brick pool (all 5 AttrPool tiers + rotated OBB + raw descriptors)
//   2. 8x8 screen-tile binning (0 empty-tile fragments, exact tile membership, frustum-culled SBVs = 0 tiles)
//   3. 2-pass Reversed-Z Hi-Z occlusion + same-frame Pass-2 disocclusion recovery (zero 1-frame pop-in)
//   4. Moving Dynamic SBV sun shadows into `sun.ts` onto a polygon vehicle (`HUSK_WORLD_WGSL` / `sunlit()`) + clean trail erasure
//   5. Reversed-Z depth intersection & exact TAA rg16float motion vectors (translation, rotation, Halton jitter cancel, teleport sentinel)
//   6. Coarse brick LOD fallback (LOD 0 -> 1 -> 2 -> 3) under GPU pool pressure on constrained/phone tier
//   7. Honest GPU `pace()` frame-time comparison vs `pieces.ts` baseline + clean teardown
//
//   node engine/test/dynamic-sbv-gpu.mjs

import { start } from './kit.mjs'

const { url, page: open, check, failures, finish } = await start()

try {
  const page = await open({ size: [640, 360], dpr: 1 })
  await page.route('**/dynamic-sbv-gpu', (r) => r.fulfill({
    contentType: 'text/html; charset=utf-8',
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
    body: '<!doctype html><title>Dynamic SBV GPU Check</title>',
  }))
  await page.goto(`${url}/dynamic-sbv-gpu`)

  const result = await page.evaluate(async () => {
    const { openGpu, pace, NEAR } = await import('/probe/gpu.ts')
    const {
      DYNAMIC_SBV_DESC_BYTES,
      DYNAMIC_SBV_FLAGS,
      encodeSyntheticPagedSbv,
      initSyntheticPagedPoolHeader,
      packDynamicSbvDesc,
    } = await import('/page/dynamic-sbv-desc.ts')
    const { createDynamicSbvRenderer, SBV_TILE_SIZE, SBV_TILE_STRIDE } = await import('/page/dynamic-sbv.ts')
    const { GLOBALS, GLOBALS_BYTES, GLOBALS_LIGHT_SUN_F32, MAX_LEVELS, SUNLIT, VELOCITY_FORMAT, materials, palette } = await import('/page/march.ts')
    const { LIGHTS_BYTES } = await import('/page/lights.ts')
    const { SUN_SIDE, SUN_TILE, SunMaps } = await import('/page/sun.ts')
    const { pieces } = await import('/page/pieces.ts')
    const { createRenderPipelineAsync } = await import('/page/pipeline-registry.ts')

    const gpu = await openGpu()
    const { device } = gpu
    device.pushErrorScope('validation')

    const sunDir = [0.35, 0.88, 0.32]
    const sunLen = Math.hypot(...sunDir)
    const normSun = sunDir.map(v => v / sunLen)
    const sunMaps = new SunMaps(device, 3, normSun, SUN_SIDE)

    // ── Build shared Globals, Looks, LocalLights, and Unified Paged Pool ──
    const globalsBuf = device.createBuffer({
      label: 'sbv-test-globals',
      size: GLOBALS_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    })
    const looksBytes = 256 * 16 + 16 * 32 + 16 + 512 + 64 + 32 + (2 + 2 * 16) * 16 + 64 * 16
    const looksBuf = device.createBuffer({
      label: 'sbv-test-looks',
      size: looksBytes,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    })
    const pal = palette()
    {
      const mats = materials()
      device.queue.writeBuffer(looksBuf, 0, pal)
      device.queue.writeBuffer(looksBuf, 256 * 16, mats)
    }
    // Find distinct palette color indices for red, green, blue, yellow, and magenta so Test 1 verifies
    // actual decoded RGB colors across all 5 AttrPool modes (not just alpha coverage).
    const pickPal = (scoreFn) => {
      let best = 16, bestScore = -Infinity
      for (let i = 16; i < 240; i++) {
        const r = pal[i * 4], g = pal[i * 4 + 1], b = pal[i * 4 + 2]
        const s = scoreFn(r, g, b)
        if (s > bestScore) { bestScore = s; best = i }
      }
      return best
    }
    const ciRed = pickPal((r, g, b) => r - Math.max(g, b))
    const ciGreen = pickPal((r, g, b) => g - Math.max(r, b))
    const ciBlue = pickPal((r, g, b) => b - Math.max(r, g))
    const ciYellow = pickPal((r, g, b) => Math.min(r, g) - b)
    const ciMagenta = pickPal((r, g, b) => Math.min(r, b) - g)
    const localLightsBuf = device.createBuffer({
      label: 'sbv-test-lights',
      size: LIGHTS_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    })

    const gRaw = new ArrayBuffer(GLOBALS_BYTES)
    const gF = new Float32Array(gRaw)
    const gU = new Uint32Array(gRaw)

    function writeGlobals(view, size, anchor = [0, 0, 0], maps = sunMaps) {
      gF.fill(0)
      gF.set([view.eye[0] - anchor[0], view.eye[1] - anchor[1], view.eye[2] - anchor[2], view.tanHalf], 0)
      gF.set([view.right[0], view.right[1], view.right[2], size[0] / size[1]], 4)
      gF.set([view.up[0], view.up[1], view.up[2], 0], 8)
      gF.set([view.forward[0], view.forward[1], view.forward[2]], 12)
      gU[15] = 3 // levels
      gF.set(maps.s, 16)
      gU[19] = 1 // SHADOWS
      gF.set(size, 20)
      gU[22] = 256
      gF[23] = -anchor[1]
      gF[24] = (2 * view.tanHalf) / size[1]
      gF[25] = 1
      gF[26] = 1 // day = 1
      gF[27] = 0 // low = 0
      gF.set(maps.u, 28)
      const sunFar = maps.s[0] * anchor[0] + maps.s[1] * anchor[1] + maps.s[2] * anchor[2]
      gF[31] = sunFar
      gF.set(maps.v, 32)
      gU[35] = 1 // sunMaps enabled
      for (let k = 0; k < 3; k++) {
        const at = 36 + k * 20
        const cell = 1 << k
        gF[at + 3] = 1 / cell
        const told = maps.tell(k, anchor)
        const sunAt = 36 + MAX_LEVELS * 20 + k * 12
        gF.set(told.base, sunAt)
        gU.set(told.drawn, sunAt + 4)
      }
      // Bright daylight sun + sky fill matching march/globals.ts
      gF.set([
        0.92, 0.88, 0.80, 1.0, // lightSun
        0.24, 0.34, 0.54, 1.0, // lightFill
        0.07, 0.22, 0.62, 0.42, // skyZenith
        0.50, 0.66, 0.88, 0.0, // skyHorizon
        0.50, 0.66, 0.88, 0.0, // skyHorizonSun
        1.0, 1.0, 1.0, 0.0, // cloudTint
        1.0, 1.0, 1.0, 0.0, // cloudTintSun
        0.0, 0.0, 0.0, 0.0, // weather
      ], GLOBALS_LIGHT_SUN_F32)
      device.queue.writeBuffer(globalsBuf, 0, gRaw)
      return sunFar
    }

    // Build unified 4^3 paged brick pool with all 5 AttrPool modes + masonry/glass/sparse-LOD volumes.
    const poolWords = new Uint32Array(524288)
    let cursor = initSyntheticPagedPoolHeader(poolWords)
    const roots = []
    for (let mode = 0; mode < 5; mode++) {
      const enc = encodeSyntheticPagedSbv(
        poolWords,
        cursor,
        [12, 12, 12],
        (x, y, z) => {
          if (mode === 0) return (ciRed << 8) | 8 // UNIFORM red
          if (mode === 1) {
            const gSet = [ciGreen, ciGreen - 1, ciGreen + 1, ciGreen]
            return (gSet[(x + y + z) & 3] << 8) | 8 // PALETTE4 green
          }
          if (mode === 2) {
            const bBase = Math.max(16, Math.min(230, ciBlue - 2))
            return ((bBase + ((x + y * 2 + z) % 5)) << 8) | 8 // PALETTE16 blue
          }
          if (mode === 3) {
            const yBase = Math.max(16, Math.min(230, ciYellow - 1))
            return ((yBase + ((x + y + z) % 3)) << 8) | 8 // DIRECT yellow
          }
          // ENDPOINT (mode 4): magenta ramp
          const mBase = Math.max(16, Math.min(230, ciMagenta - 1))
          const ramp = [mBase, mBase + 1, mBase + 2, mBase + 1]
          return (ramp[(x + y + z) & 3] << 8) | 0x88
        },
        mode,
      )
      roots.push(enc.poolRoot)
      cursor = enc.nextCursor
    }
    const slabEnc = encodeSyntheticPagedSbv(
      poolWords,
      cursor,
      [16, 16, 16],
      (x, y, z) => (((x + y + z) & 1 ? 36 : 54) << 8) | 8,
    )
    const slabRoot = slabEnc.poolRoot
    cursor = slabEnc.nextCursor

    // Translucent GLASS volume (mat == 11) and a MIXED glass+stone single volume (GLASS rep kind at y=0, STONE core at y=2..14)
    // to verify shadow rays pass through glass and still hit opaque voxels behind glass even at coarse LOD 2 & LOD 3 (Finding 9).
    const glassEnc = encodeSyntheticPagedSbv(
      poolWords,
      cursor,
      [16, 16, 16],
      () => (ciBlue << 8) | 11,
      0,
    )
    const glassRoot = glassEnc.poolRoot
    cursor = glassEnc.nextCursor

    const mixedGlassStoneEnc = encodeSyntheticPagedSbv(
      poolWords,
      cursor,
      [16, 16, 16],
      (x, y, z) => (y < 2 || y > 13) ? ((ciBlue << 8) | 11) : ((ciRed << 8) | 8),
    )
    const mixedGlassStoneRoot = mixedGlassStoneEnc.poolRoot
    cursor = mixedGlassStoneEnc.nextCursor

    // Sparse hollow/separated 32x32x32 volume for genuine LOD 0 -> 1 -> 2 -> 3 geometry + depth transitions:
    //   - Left 16^3 mid-node (x in 0..15): thin 1-voxel checkerboard corner pillars inside 4x4 bricks with hollow interior.
    //   - Right 16^3 mid-node (x in 16..31): separated thin vertical spar at x=28..29, y=0..15, z=0..3.
    const sparseLodEnc = encodeSyntheticPagedSbv(
      poolWords,
      cursor,
      [32, 16, 16],
      (x, y, z) => {
        if (x < 16) {
          // Only occupy (x%4 === 0 && y%4 === 0 && z%4 === 0) plus outer corner frame -> sparse voxels in 2^3/4^3/16^3!
          const onFrame = (x === 0 || x === 15) && (y === 0 || y === 15) && z < 4
          const onSparseDot = (x === 4 || x === 12) && (y === 4 || y === 12) && z === 2
          return (onFrame || onSparseDot) ? ((ciRed << 8) | 8) : 0
        }
        if (x === 28 && y < 12 && z === 2) return (ciGreen << 8) | 8
        return 0
      },
    )
    const sparseLodRoot = sparseLodEnc.poolRoot
    cursor = sparseLodEnc.nextCursor

    const poolBuf = device.createBuffer({
      label: 'sbv-test-pool',
      size: poolWords.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    })
    device.queue.writeBuffer(poolBuf, 0, poolWords)

    const W = 256, H = 192
    const size = [W, H]
    const mkTex = (format) => device.createTexture({
      size,
      format,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
    })
    const colorTex = mkTex('rgba8unorm')
    const velTex = mkTex(VELOCITY_FORMAT)
    const depthTex = mkTex('depth32float')
    const to = { color: colorTex.createView(), depth: depthTex.createView(), size, format: 'rgba8unorm' }

    const sbv = createDynamicSbvRenderer(device, { format: 'rgba8unorm', constrained: false })
    await sbv.warm()

    const half = (h) => {
      const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, m = h & 1023
      return e === 0 ? s * m * 2 ** -24 : e === 31 ? (m ? NaN : s * Infinity) : s * (1 + m / 1024) * 2 ** (e - 15)
    }

    const basis = (fwd) => {
      const fl = Math.hypot(...fwd)
      const f = fwd.map(v => v / fl)
      const d = f[1]
      let u = [-d * f[0], 1 - d * f[1], -d * f[2]]
      const ul = Math.hypot(...u)
      u = u.map(v => v / ul)
      const r = [f[1] * u[2] - f[2] * u[1], f[2] * u[0] - f[0] * u[2], f[0] * u[1] - f[1] * u[0]]
      return { forward: f, right: r, up: u }
    }
    const cam = { eye: [0, 12, -80], ...basis([0, 0, 1]), tanHalf: 0.55 }

    // Helper: clear color/vel/depth, optionally drawing a reversed-Z depth wall quad into a scissor rect (legal WebGPU).
    const depthWallU = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const depthWallMod = device.createShaderModule({
      label: 'sbv-test-depth-wall',
      code: /* wgsl */ `
        @group(0) @binding(0) var<uniform> wallZ: vec4f;
        @vertex fn vs(@builtin(vertex_index) v: u32) -> @builtin(position) vec4f {
          let x = select(-1.0, 3.0, v == 1u);
          let y = select(-1.0, 3.0, v == 2u);
          return vec4f(x, y, wallZ.x, 1.0);
        }
        @fragment fn fs() -> @location(0) vec4f { return vec4f(0.0); }
      `,
    })
    const depthWallPipe = await createRenderPipelineAsync(device, {
      label: 'sbv-test-depth-wall-pipe',
      layout: 'auto',
      vertex: { module: depthWallMod, entryPoint: 'vs' },
      fragment: { module: depthWallMod, entryPoint: 'fs', targets: [{ format: 'rgba8unorm', writeMask: 0 }] },
      depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'always' },
    }, { warmPhase: 'lazy' })
    const depthWallBg = device.createBindGroup({
      layout: depthWallPipe.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: depthWallU } }],
    })
    const clearTargets = (enc, wallDepth = 0, wallRect = null) => {
      const pass = enc.beginRenderPass({
        colorAttachments: [
          { view: to.color, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
          { view: velTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
        ],
        depthStencilAttachment: { view: to.depth, depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: wallRect ? 0 : wallDepth },
      })
      pass.end()
      if (wallRect && wallDepth > 0) {
        device.queue.writeBuffer(depthWallU, 0, new Float32Array([wallDepth, 0, 0, 0]))
        const wp = enc.beginRenderPass({
          colorAttachments: [{ view: to.color, loadOp: 'load', storeOp: 'store' }],
          depthStencilAttachment: { view: to.depth, depthLoadOp: 'load', depthStoreOp: 'store' },
        })
        wp.setPipeline(depthWallPipe)
        wp.setBindGroup(0, depthWallBg)
        wp.setViewport(0, 0, W, H, 0, 1)
        wp.setScissorRect(wallRect[0], wallRect[1], wallRect[2] - wallRect[0], wallRect[3] - wallRect[1])
        wp.draw(3)
        wp.end()
      }
    }

    const readFrame = async () => {
      const readBuf = device.createBuffer({ size: W * H * 12, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
      const enc = device.createCommandEncoder()
      enc.copyTextureToBuffer({ texture: colorTex }, { buffer: readBuf, bytesPerRow: W * 4 }, size)
      enc.copyTextureToBuffer({ texture: velTex }, { buffer: readBuf, offset: W * H * 4, bytesPerRow: W * 4 }, size)
      enc.copyTextureToBuffer({ texture: depthTex, aspect: 'depth-only' }, { buffer: readBuf, offset: W * H * 8, bytesPerRow: W * 4 }, size)
      device.queue.submit([enc.finish()])
      await readBuf.mapAsync(GPUMapMode.READ)
      const raw = readBuf.getMappedRange()
      const rgba = new Uint8Array(raw.slice(0, W * H * 4))
      const v16 = new Uint16Array(raw.slice(W * H * 4, W * H * 8))
      const depth = new Float32Array(raw.slice(W * H * 8))
      readBuf.unmap()
      readBuf.destroy()
      const velPx = new Float32Array(W * H * 2)
      const velRaw = new Float32Array(W * H * 2)
      let covered = 0
      for (let i = 0; i < W * H; i++) {
        if (rgba[i * 4 + 3] > 0) covered++
        const vx = half(v16[i * 2]), vy = half(v16[i * 2 + 1])
        velRaw[i * 2] = vx; velRaw[i * 2 + 1] = vy
        velPx[i * 2] = vx * W; velPx[i * 2 + 1] = vy * H
      }
      return { rgba, velPx, velRaw, depth, covered }
    }

    // ── Test 1: All 5 AttrPool tiers + rotated OBB + raw descriptor buffer + 8x8 tile binning ──
    writeGlobals(cam, size)
    const rawBuf = new ArrayBuffer(6 * DYNAMIC_SBV_DESC_BYTES)
    const rawU32 = new Uint32Array(rawBuf)
    const rawF32 = new Float32Array(rawBuf)
    const rawI32 = new Int32Array(rawBuf)
    const yaw45 = [0, Math.sin(Math.PI / 8), 0, Math.cos(Math.PI / 8)]
    for (let i = 0; i < 5; i++) {
      packDynamicSbvDesc({
        bodyId: 100 + i,
        regionHandle: 1000 + i,
        poolRoot: roots[i],
        lod: 0,
        flags: DYNAMIC_SBV_FLAGS.ACTIVE | DYNAMIC_SBV_FLAGS.CAST_SHADOW,
        posMetres: [-(i - 2) * 2.2, 1.2, 0],
        voxelScale: 0.1,
        quat: i === 2 ? yaw45 : [0, 0, 0, 1],
        localOrigin: [-6, -6, -6],
        extents: [12, 12, 12],
      }, rawU32, rawF32, rawI32, i)
    }
    // 6th SBV: behind camera -> must be frustum culled!
    packDynamicSbvDesc({
      bodyId: 199,
      regionHandle: 1999,
      poolRoot: roots[0],
      lod: 0,
      flags: DYNAMIC_SBV_FLAGS.ACTIVE,
      posMetres: [0, 1.2, -30],
      voxelScale: 0.1,
      quat: [0, 0, 0, 1],
      localOrigin: [-6, -6, -6],
      extents: [12, 12, 12],
    }, rawU32, rawF32, rawI32, 5)
    sbv.setRawDescriptors(rawU32, 6)

    {
      const enc = device.createCommandEncoder()
      clearTargets(enc)
      sbv.render(enc, to, cam, {
        poolBuffer: poolBuf,
        globalsBuffer: globalsBuf,
        looksBuffer: looksBuf,
        sunMapView: sunMaps.all,
        localLightsBuffer: localLightsBuf,
        anchor: [0, 0, 0],
        velocityView: velTex.createView(),
        resetHistory: true,
      })
      device.queue.submit([enc.finish()])
    }
    const f1 = await readFrame()
    const cull1 = await sbv.readCullTelemetry()
    const bins1 = await sbv.readTileBins()
    let emptyTiles = 0, nonEmptyTiles = 0
    const totalTiles = bins1.tilesX * bins1.tilesY
    for (let t = 0; t < totalTiles; t++) {
      const cnt = bins1.words[t * SBV_TILE_STRIDE]
      if (cnt === 0) emptyTiles++
      else nonEmptyTiles++
    }
    // Verify each of the 5 horizontal blocks drew visible colored pixels with distinct expected RGB channels.
    const bandHits = [0, 0, 0, 0, 0]
    const bandRgb = [[0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0]]
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const off = (y * W + x) * 4
        if (f1.rgba[off + 3] > 0) {
          const band = Math.min(4, Math.floor((x / W) * 5))
          bandHits[band]++
          bandRgb[band][0] += f1.rgba[off]
          bandRgb[band][1] += f1.rgba[off + 1]
          bandRgb[band][2] += f1.rgba[off + 2]
        }
      }
    }
    const bandMeanRgb = bandRgb.map((s, bi) => {
      const n = Math.max(1, bandHits[bi])
      return [s[0] / n, s[1] / n, s[2] / n]
    })

    // ── Test 2: 2-Pass Reversed-Z Hi-Z Occlusion & Same-Frame Pass-2 Disocclusion Recovery ──
    sbv.setVolumes([{
      bodyId: 201,
      regionHandle: 2001,
      poolRoot: slabRoot,
      lod: 0,
      flags: DYNAMIC_SBV_FLAGS.ACTIVE,
      posMetres: [0, 1.2, 2.0], // z = +20 cells (100 cells from eye at z=-80 -> reversed-Z ~ 0.01)
      voxelScale: 0.1,
      quat: [0, 0, 0, 1],
      localOrigin: [-8, -8, -8],
      extents: [16, 16, 16],
    }])
    const nearWallZ = NEAR / 15.0 // solid foreground wall at 15 cells from eye (0.0667 >> 0.01)
    // Frame A: prime prevHiZ with solid near wall across the viewport.
    {
      const enc = device.createCommandEncoder()
      clearTargets(enc, nearWallZ)
      sbv.render(enc, to, cam, {
        poolBuffer: poolBuf, globalsBuffer: globalsBuf, looksBuffer: looksBuf,
        sunMapView: sunMaps.all, localLightsBuffer: localLightsBuf,
        anchor: [0, 0, 0], velocityView: velTex.createView(), resetHistory: true,
      })
      device.queue.submit([enc.finish()])
    }
    // Frame B: wall still present -> Pass 1 occludes against prevHiZ, Pass 2 still occluded against curHiZ -> 0 drawn!
    {
      const enc = device.createCommandEncoder()
      clearTargets(enc, nearWallZ)
      sbv.render(enc, to, cam, {
        poolBuffer: poolBuf, globalsBuffer: globalsBuf, looksBuffer: looksBuf,
        sunMapView: sunMaps.all, localLightsBuffer: localLightsBuf,
        anchor: [0, 0, 0], velocityView: velTex.createView(), resetHistory: false,
      })
      device.queue.submit([enc.finish()])
    }
    const fOccluded = await readFrame()
    const cullOccluded = await sbv.readCullTelemetry()

    // Frame C: wall blasted away (`to.depth` cleared to 0.0 sky), while `prevHiZ` STILL holds Frame B's wall!
    // Pass 1 sees prevHiZ wall (occludes -> status 2), Pass 2 sees curHiZ open sky -> recovers in SAME FRAME!
    {
      const enc = device.createCommandEncoder()
      clearTargets(enc, 0)
      sbv.render(enc, to, cam, {
        poolBuffer: poolBuf, globalsBuffer: globalsBuf, looksBuffer: looksBuf,
        sunMapView: sunMaps.all, localLightsBuffer: localLightsBuf,
        anchor: [0, 0, 0], velocityView: velTex.createView(), resetHistory: false,
      })
      device.queue.submit([enc.finish()])
    }
    const fDisoccluded = await readFrame()
    const cullDisoccluded = await sbv.readCullTelemetry()

    // ── Test 3: Moving Dynamic SBV Sun Shadows onto Polygon Vehicle (`sun.ts` -> `sunlit()`) ──
    // Populate drawn tiles in SunMaps around origin & initialize clean open-sky static depth (-1e30).
    sunMaps.spoilAll()
    const plannedSun = sunMaps.plan([0, 20, 0], 128, true)
    const sunFar = writeGlobals(cam, size, [0, 0, 0])
    // Scissored tile-only static-sky writer (loadOp: 'load' so ONLY tiles planned by spoilDynamic are refreshed!).
    const sunTileSkyMod = device.createShaderModule({
      label: 'sbv-test-sun-tile-sky',
      code: /* wgsl */ `
        @vertex fn vs(@builtin(vertex_index) v: u32) -> @builtin(position) vec4f {
          return vec4f(select(-1.0, 3.0, v == 1u), select(-1.0, 3.0, v == 2u), 0.0, 1.0);
        }
        @fragment fn fs() -> @location(0) vec4f { return vec4f(-1e30, 0.0, 0.0, 0.0); }
      `,
    })
    const sunTileSkyPipe = await createRenderPipelineAsync(device, {
      label: 'sbv-test-sun-tile-sky-pipe',
      layout: 'auto',
      vertex: { module: sunTileSkyMod, entryPoint: 'vs' },
      fragment: { module: sunTileSkyMod, entryPoint: 'fs', targets: [{ format: 'r32float' }] },
    }, { warmPhase: 'lazy' })
    const clearSunTiles = (enc, tiles) => {
      for (const t of tiles) {
        const pass = enc.beginRenderPass({
          colorAttachments: [{ view: sunMaps.layers[t.level], loadOp: 'load', storeOp: 'store' }],
        })
        pass.setPipeline(sunTileSkyPipe)
        pass.setViewport(t.slotX * SUN_TILE, t.slotY * SUN_TILE, SUN_TILE, SUN_TILE, 0, 1)
        pass.setScissorRect(t.slotX * SUN_TILE, t.slotY * SUN_TILE, SUN_TILE, SUN_TILE)
        pass.draw(3)
        pass.end()
      }
    }
    {
      const enc = device.createCommandEncoder()
      for (let L = 0; L < 3; L++) {
        enc.beginRenderPass({
          colorAttachments: [{ view: sunMaps.layers[L], loadOp: 'clear', storeOp: 'store', clearValue: [-1e30, 0, 0, 0] }],
        }).end()
      }
      device.queue.submit([enc.finish()])
    }

    // Minimal polygon vehicle receiver shader using the engine's exact `SUNLIT` function (identical to `husk-view.ts` & `hero-mesh`).
    const carRecvMod = device.createShaderModule({
      label: 'sbv-test-car-receiver',
      code: /* wgsl */ `
        ${GLOBALS}
        @group(0) @binding(0) var<uniform> g: Globals;
        @group(0) @binding(1) var sunMap: texture_2d_array<f32>;
        ${SUNLIT}
        struct CarOut { @builtin(position) pos: vec4f, @location(0) worldP: vec3f }
        @vertex fn vs(@builtin(vertex_index) v: u32) -> CarOut {
          // Horizontal polygon car roof patch covering x in [-12, 12], z in [-12, 12] at y = 10 cells.
          let u = select(-1.0, 1.0, (v & 1u) != 0u);
          let w = select(-1.0, 1.0, (v & 2u) != 0u);
          return CarOut(vec4f(u, w, 0.5, 1.0), vec3f(u * 12.0, 10.0, w * 12.0));
        }
        @fragment fn fs(in: CarOut) -> @location(0) vec4f {
          let sunny = sunlit(in.worldP, vec3f(0.0, 1.0, 0.0), 0u);
          let s = select(1.0, sunny, sunny >= 0.0);
          // Metallic car paint: ambient 0.20 + direct sun 0.75 * s
          let lum = 0.20 + 0.75 * s;
          return vec4f(lum, lum * 0.22, lum * 0.18, 1.0);
        }
      `,
    })
    const carRecvPipe = await createRenderPipelineAsync(device, {
      label: 'sbv-test-car-pipe',
      layout: 'auto',
      vertex: { module: carRecvMod, entryPoint: 'vs' },
      fragment: { module: carRecvMod, entryPoint: 'fs', targets: [{ format: 'rgba8unorm' }] },
      primitive: { topology: 'triangle-strip' },
    }, { warmPhase: 'lazy' })
    const carRecvBg = device.createBindGroup({
      layout: carRecvPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: globalsBuf } },
        { binding: 1, resource: sunMaps.all },
      ],
    })
    const carTex = device.createTexture({ size: [64, 64], format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
    const sampleCarRoof = async () => {
      const enc = device.createCommandEncoder()
      const pass = enc.beginRenderPass({ colorAttachments: [{ view: carTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] })
      pass.setPipeline(carRecvPipe)
      pass.setBindGroup(0, carRecvBg)
      pass.draw(4)
      pass.end()
      const rb = device.createBuffer({ size: 64 * 64 * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
      enc.copyTextureToBuffer({ texture: carTex }, { buffer: rb, bytesPerRow: 256 }, [64, 64])
      device.queue.submit([enc.finish()])
      await rb.mapAsync(GPUMapMode.READ)
      const px = new Uint8Array(rb.getMappedRange()).slice()
      rb.unmap()
      rb.destroy()
      // Center 16x16 mean red channel (car paint roof right under origin)
      let sum = 0, n = 0
      for (let y = 24; y < 40; y++) for (let x = 24; x < 40; x++) {
        sum += px[(y * 64 + x) * 4]
        n++
      }
      return sum / (n * 255)
    }

    const carLitBefore = await sampleCarRoof()

    // Place falling Dynamic SBV directly up-sun of the polygon car roof at (0, 10, 0) + sunDir * 40 cells.
    // Note: NO static `clearSunTiles` / `spoilDynamic` needed — DynamicSbvRenderer preserves & restores clean static depth!
    const overheadPosM = [
      (sunMaps.s[0] * 40) * 0.1,
      (10 + sunMaps.s[1] * 40) * 0.1,
      (sunMaps.s[2] * 40) * 0.1,
    ]
    sbv.setVolumes([{
      bodyId: 301,
      regionHandle: 3001,
      poolRoot: slabRoot,
      lod: 0,
      flags: DYNAMIC_SBV_FLAGS.ACTIVE | DYNAMIC_SBV_FLAGS.CAST_SHADOW,
      posMetres: overheadPosM,
      voxelScale: 0.1,
      quat: [0, 0, 0, 1],
      localOrigin: [-8, -8, -8],
      extents: [16, 16, 16],
    }])
    {
      const enc = device.createCommandEncoder()
      sbv.castSunShadows(enc, sunMaps, { poolBuffer: poolBuf, anchor: [0, 0, 0], eye: [0, 20, 0], sunFar })
      device.queue.submit([enc.finish()])
    }
    const carShadowed = await sampleCarRoof()

    // Finding 2 regression: sub-cell downward movement (0.2 cells) + pure rotation + moving away WITHOUT static tile redraw.
    // Clean static cache must prevent stale shadow depth accumulation and restore clean sunlight immediately!
    const rot30 = [0, Math.sin(0.26), 0, Math.cos(0.26)]
    sbv.setVolumes([{
      bodyId: 301,
      regionHandle: 3001,
      poolRoot: slabRoot,
      lod: 0,
      flags: DYNAMIC_SBV_FLAGS.ACTIVE | DYNAMIC_SBV_FLAGS.CAST_SHADOW,
      posMetres: [overheadPosM[0], overheadPosM[1] - 0.02, overheadPosM[2]], // 0.2 cells downward
      voxelScale: 0.1,
      quat: rot30,
      localOrigin: [-8, -8, -8],
      extents: [16, 16, 16],
    }])
    {
      const enc = device.createCommandEncoder()
      sbv.castSunShadows(enc, sunMaps, { poolBuffer: poolBuf, anchor: [0, 0, 0], eye: [0, 20, 0], sunFar })
      device.queue.submit([enc.finish()])
    }
    // Move sideways (+20 m) -> clean static backup restores car roof tile with zero static raytracing!
    sbv.setVolumes([{
      bodyId: 301,
      regionHandle: 3001,
      poolRoot: slabRoot,
      lod: 0,
      flags: DYNAMIC_SBV_FLAGS.ACTIVE | DYNAMIC_SBV_FLAGS.CAST_SHADOW,
      posMetres: [overheadPosM[0] + 20, overheadPosM[1], overheadPosM[2]],
      voxelScale: 0.1,
      quat: [0, 0, 0, 1],
      localOrigin: [-8, -8, -8],
      extents: [16, 16, 16],
    }])
    {
      const enc = device.createCommandEncoder()
      sbv.castSunShadows(enc, sunMaps, { poolBuffer: poolBuf, anchor: [0, 0, 0], eye: [0, 20, 0], sunFar })
      device.queue.submit([enc.finish()])
    }
    const carRestored = await sampleCarRoof()

    // Disappearing casters (`clear()`) must restore remaining cached tiles and drop hasActiveSunOverlays.
    sbv.clear()
    {
      const enc = device.createCommandEncoder()
      sbv.castSunShadows(enc, sunMaps, { poolBuffer: poolBuf, anchor: [0, 0, 0], eye: [0, 20, 0], sunFar })
      device.queue.submit([enc.finish()])
    }
    const overlaysAfterClear = sbv.hasActiveSunOverlays

    // Finding 9 regression: GLASS (mat == 11) SBV must NOT cast an opaque shadow, while STONE behind it DOES.
    sbv.setVolumes([{
      bodyId: 302,
      regionHandle: 3002,
      poolRoot: glassRoot,
      lod: 0,
      flags: DYNAMIC_SBV_FLAGS.ACTIVE | DYNAMIC_SBV_FLAGS.CAST_SHADOW,
      posMetres: overheadPosM,
      voxelScale: 0.1,
      quat: [0, 0, 0, 1],
      localOrigin: [-8, -8, -8],
      extents: [16, 16, 16],
    }])
    {
      const enc = device.createCommandEncoder()
      sbv.castSunShadows(enc, sunMaps, { poolBuffer: poolBuf, anchor: [0, 0, 0], eye: [0, 20, 0], sunFar })
      device.queue.submit([enc.finish()])
    }
    const carUnderGlass = await sampleCarRoof()

    // Place a STONE SBV behind (down-sun of) the GLASS SBV along the same sun ray -> must cast shadow!
    const behindGlassPosM = [
      (sunMaps.s[0] * 22) * 0.1,
      (10 + sunMaps.s[1] * 22) * 0.1,
      (sunMaps.s[2] * 22) * 0.1,
    ]
    sbv.setVolumes([
      {
        bodyId: 302,
        regionHandle: 3002,
        poolRoot: glassRoot,
        lod: 0,
        flags: DYNAMIC_SBV_FLAGS.ACTIVE | DYNAMIC_SBV_FLAGS.CAST_SHADOW,
        posMetres: overheadPosM,
        voxelScale: 0.1,
        quat: [0, 0, 0, 1],
        localOrigin: [-8, -8, -8],
        extents: [16, 16, 16],
      },
      {
        bodyId: 303,
        regionHandle: 3003,
        poolRoot: slabRoot,
        lod: 0,
        flags: DYNAMIC_SBV_FLAGS.ACTIVE | DYNAMIC_SBV_FLAGS.CAST_SHADOW,
        posMetres: behindGlassPosM,
        voxelScale: 0.1,
        quat: [0, 0, 0, 1],
        localOrigin: [-8, -8, -8],
        extents: [16, 16, 16],
      },
    ])
    {
      const enc = device.createCommandEncoder()
      sbv.castSunShadows(enc, sunMaps, { poolBuffer: poolBuf, anchor: [0, 0, 0], eye: [0, 20, 0], sunFar })
      device.queue.submit([enc.finish()])
    }
    const carBehindGlassStone = await sampleCarRoof()

    // Mixed single volume (glass rep kind + opaque stone core inside same brick/mid-node) at coarse LOD 3 MUST cast shadow,
    // while pure GLASS at coarse LOD 3 MUST still pass sunlight!
    sbv.setVolumes([{
      bodyId: 305, regionHandle: 3005, poolRoot: mixedGlassStoneRoot, lod: 3,
      flags: DYNAMIC_SBV_FLAGS.ACTIVE | DYNAMIC_SBV_FLAGS.CAST_SHADOW,
      posMetres: overheadPosM, voxelScale: 0.1, quat: [0, 0, 0, 1], localOrigin: [-8, -8, -8], extents: [16, 16, 16],
    }])
    {
      const enc = device.createCommandEncoder()
      sbv.castSunShadows(enc, sunMaps, { poolBuffer: poolBuf, anchor: [0, 0, 0], eye: [0, 20, 0], sunFar })
      device.queue.submit([enc.finish()])
    }
    const carUnderMixedLod3 = await sampleCarRoof()
    sbv.setVolumes([{
      bodyId: 306, regionHandle: 3006, poolRoot: glassRoot, lod: 3,
      flags: DYNAMIC_SBV_FLAGS.ACTIVE | DYNAMIC_SBV_FLAGS.CAST_SHADOW,
      posMetres: overheadPosM, voxelScale: 0.1, quat: [0, 0, 0, 1], localOrigin: [-8, -8, -8], extents: [16, 16, 16],
    }])
    {
      const enc = device.createCommandEncoder()
      sbv.castSunShadows(enc, sunMaps, { poolBuffer: poolBuf, anchor: [0, 0, 0], eye: [0, 20, 0], sunFar })
      device.queue.submit([enc.finish()])
    }
    const carUnderGlassLod3 = await sampleCarRoof()

    // Finding 4 regression: caster 400 cells DOWN-SUN from eye must still cast shadow onto car roof!
    sbv.clear()
    {
      const enc = device.createCommandEncoder()
      sbv.castSunShadows(enc, sunMaps, { poolBuffer: poolBuf, anchor: [0, 0, 0], eye: [0, 20, 0], sunFar })
      device.queue.submit([enc.finish()])
    }
    const farUpSunEye = [sunMaps.s[0] * 400, 20 + sunMaps.s[1] * 400, sunMaps.s[2] * 400]
    sbv.setVolumes([{
      bodyId: 304,
      regionHandle: 3004,
      poolRoot: slabRoot,
      lod: 0,
      flags: DYNAMIC_SBV_FLAGS.ACTIVE | DYNAMIC_SBV_FLAGS.CAST_SHADOW,
      posMetres: overheadPosM,
      voxelScale: 0.1,
      quat: [0, 0, 0, 1],
      localOrigin: [-8, -8, -8],
      extents: [16, 16, 16],
    }])
    {
      const enc = device.createCommandEncoder()
      sbv.castSunShadows(enc, sunMaps, { poolBuffer: poolBuf, anchor: [0, 0, 0], eye: farUpSunEye, sunFar })
      device.queue.submit([enc.finish()])
    }
    const carDownSun = await sampleCarRoof()

    // Restore clean sun map before Test 4+.
    sbv.clear()
    {
      const enc = device.createCommandEncoder()
      sbv.castSunShadows(enc, sunMaps, { poolBuffer: poolBuf, anchor: [0, 0, 0], eye: [0, 20, 0], sunFar })
      device.queue.submit([enc.finish()])
    }

    // Finding 8 regression: 512 sun map sampled by DYNAMIC_SBV_TRACE_WGSL `sunlitSbv` uses runtime textureDimensions(sunMap).
    const sunMaps512 = new SunMaps(device, 3, normSun, 512)
    const camTop512 = { eye: [0, 48, -42], ...basis([0, -0.65, 0.76]), tanHalf: 0.55 }
    sunMaps512.plan(camTop512.eye, 128, true)
    {
      const enc = device.createCommandEncoder()
      for (let L = 0; L < 3; L++) {
        enc.beginRenderPass({
          colorAttachments: [{ view: sunMaps512.layers[L], loadOp: 'clear', storeOp: 'store', clearValue: [-1e30, 0, 0, 0] }],
        }).end()
      }
      device.queue.submit([enc.finish()])
    }
    const sf512 = writeGlobals(camTop512, size, [0, 0, 0], sunMaps512)
    const meanLitRgb = (f) => {
      let s = 0, n = 0
      for (let i = 0; i < W * H; i++) if (f.rgba[i * 4 + 3] > 0) { s += (f.rgba[i * 4] + f.rgba[i * 4 + 1] + f.rgba[i * 4 + 2]) / 3; n++ }
      return s / Math.max(1, n)
    }
    // Render receiver SBV at (0, 1.2, 0) unshadowed in 512 sun map (looking down at its sunlit +Y top face).
    sbv.setVolumes([{
      bodyId: 310, regionHandle: 3010, poolRoot: slabRoot, lod: 0,
      flags: DYNAMIC_SBV_FLAGS.ACTIVE, posMetres: [0, 1.2, 0], voxelScale: 0.1,
      quat: [0, 0, 0, 1], localOrigin: [-8, -8, -8], extents: [16, 16, 16],
    }])
    {
      const enc = device.createCommandEncoder()
      clearTargets(enc)
      sbv.render(enc, to, camTop512, {
        poolBuffer: poolBuf, globalsBuffer: globalsBuf, looksBuffer: looksBuf,
        sunMapView: sunMaps512.all, localLightsBuffer: localLightsBuf,
        anchor: [0, 0, 0], velocityView: velTex.createView(), resetHistory: true,
      })
      device.queue.submit([enc.finish()])
    }
    const sbvLit512 = meanLitRgb(await readFrame())
    // Add overhead caster in 512 sun map directly up-sun of receiver SBV -> receiver top face must darken!
    sbv.setVolumes([
      {
        bodyId: 310, regionHandle: 3010, poolRoot: slabRoot, lod: 0,
        flags: DYNAMIC_SBV_FLAGS.ACTIVE, posMetres: [0, 1.2, 0], voxelScale: 0.1,
        quat: [0, 0, 0, 1], localOrigin: [-8, -8, -8], extents: [16, 16, 16],
      },
      {
        bodyId: 311, regionHandle: 3011, poolRoot: slabRoot, lod: 0,
        flags: DYNAMIC_SBV_FLAGS.ACTIVE | DYNAMIC_SBV_FLAGS.CAST_SHADOW,
        posMetres: [(sunMaps512.s[0] * 35) * 0.1, (20 + sunMaps512.s[1] * 35) * 0.1, (sunMaps512.s[2] * 35) * 0.1],
        voxelScale: 0.1, quat: [0, 0, 0, 1], localOrigin: [-8, -8, -8], extents: [16, 16, 16],
      },
    ])
    {
      const enc = device.createCommandEncoder()
      sbv.castSunShadows(enc, sunMaps512, { poolBuffer: poolBuf, anchor: [0, 0, 0], eye: camTop512.eye, sunFar: sf512 })
      device.queue.submit([enc.finish()])
    }
    // Render only receiver SBV so meanLitRgb measures the receiver's shadowed top face directly.
    sbv.setVolumes([{
      bodyId: 310, regionHandle: 3010, poolRoot: slabRoot, lod: 0,
      flags: DYNAMIC_SBV_FLAGS.ACTIVE, posMetres: [0, 1.2, 0], voxelScale: 0.1,
      quat: [0, 0, 0, 1], localOrigin: [-8, -8, -8], extents: [16, 16, 16],
    }])
    {
      const enc = device.createCommandEncoder()
      clearTargets(enc)
      sbv.render(enc, to, camTop512, {
        poolBuffer: poolBuf, globalsBuffer: globalsBuf, looksBuffer: looksBuf,
        sunMapView: sunMaps512.all, localLightsBuffer: localLightsBuf,
        anchor: [0, 0, 0], velocityView: velTex.createView(), resetHistory: true,
      })
      device.queue.submit([enc.finish()])
    }
    const sbvShadowed512 = meanLitRgb(await readFrame())
    sbv.clear()
    {
      const enc = device.createCommandEncoder()
      sbv.castSunShadows(enc, sunMaps512, { poolBuffer: poolBuf, anchor: [0, 0, 0], eye: camTop512.eye, sunFar: sf512 })
      device.queue.submit([enc.finish()])
    }
    sunMaps512.destroy()
    writeGlobals(cam, size, [0, 0, 0])
    carTex.destroy()

    // ── Test 4: Reversed-Z Depth Intersection & Analytic TAA Motion Vectors (Translation + Rotation + Jitter + Teleport) ──
    const renderMotionFrame = async (posM, quat, jitterPx, flags, resetHistory, wallRect = null) => {
      sbv.setVolumes([{
        bodyId: 401,
        regionHandle: 4001,
        poolRoot: roots[3], // DIRECT multi-color pattern so reprojection error is highly sensitive!
        lod: 0,
        flags,
        posMetres: posM,
        voxelScale: 0.1,
        quat,
        localOrigin: [-6, -6, -6],
        extents: [12, 12, 12],
      }])
      const enc = device.createCommandEncoder()
      clearTargets(enc, wallRect ? (NEAR / 30.0) : 0, wallRect)
      sbv.render(enc, to, cam, {
        poolBuffer: poolBuf, globalsBuffer: globalsBuf, looksBuffer: looksBuf,
        sunMapView: sunMaps.all, localLightsBuffer: localLightsBuf,
        anchor: [0, 0, 0], velocityView: velTex.createView(), jitterPx, resetHistory,
      })
      device.queue.submit([enc.finish()])
      return readFrame()
    }

    const q0 = [0, 0, 0, 1]
    const q1 = [0, Math.sin(0.08), 0, Math.cos(0.08)]
    const m0 = await renderMotionFrame([0, 1.2, 0], q0, [0.25, -0.1667], DYNAMIC_SBV_FLAGS.ACTIVE, true)
    const m1 = await renderMotionFrame([0.8, 1.4, 0], q1, [-0.25, 0.1667], DYNAMIC_SBV_FLAGS.ACTIVE, false)
    const m2Static = await renderMotionFrame([0.8, 1.4, 0], q1, [0.125, 0.3333], DYNAMIC_SBV_FLAGS.ACTIVE, false)
    const m3Teleport = await renderMotionFrame([0.8, 1.4, 0], q1, [0, 0], DYNAMIC_SBV_FLAGS.ACTIVE | DYNAMIC_SBV_FLAGS.TELEPORTED, false)
    // Depth intersection check: place near wall over left half of screen [0..W/2] -> left half occluded, right half visible!
    const m4Clip = await renderMotionFrame([0, 1.2, 0], q0, [0, 0], DYNAMIC_SBV_FLAGS.ACTIVE, true, [0, 0, W >> 1, H])

    const isSentinel = (f, i) => f.velRaw[i * 2] === 2 && f.velRaw[i * 2 + 1] === 2
    let m0Sentinel = 0, m0ValidDepth = 0
    for (let i = 0; i < W * H; i++) {
      if (m0.rgba[i * 4 + 3] > 0) {
        if (isSentinel(m0, i)) m0Sentinel++
        // Expected reversed-Z near center: eye.z=-80, front face z=-6 -> d=74 -> NEAR/74 ~= 0.0135
        if (m0.depth[i] > 0.011 && m0.depth[i] < 0.016) m0ValidDepth++
      }
    }

    // Reproject m0 through m1's motion vectors and compare error with vs without velocity.
    let errWith = 0, errWithout = 0, velSamples = 0, meanVelMagPx = 0
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = y * W + x
        if (m1.rgba[i * 4 + 3] === 0 || isSentinel(m1, i)) continue
        const vx = m1.velPx[i * 2], vy = m1.velPx[i * 2 + 1]
        meanVelMagPx += Math.hypot(vx, vy)
        const px = Math.round(x + vx), py = Math.round(y + vy)
        const j = (px >= 0 && py >= 0 && px < W && py < H) ? (py * W + px) : -1
        const pxErr = (k) => (k < 0 || m0.rgba[k * 4 + 3] === 0)
          ? 255
          : (Math.abs(m0.rgba[k * 4] - m1.rgba[i * 4]) + Math.abs(m0.rgba[k * 4 + 1] - m1.rgba[i * 4 + 1]) + Math.abs(m0.rgba[k * 4 + 2] - m1.rgba[i * 4 + 2])) / 3
        errWith += pxErr(j)
        errWithout += pxErr(i)
        velSamples++
      }
    }
    errWith /= Math.max(1, velSamples)
    errWithout /= Math.max(1, velSamples)
    meanVelMagPx /= Math.max(1, velSamples)

    let maxStaticVel = 0, m3Sentinels = 0, m3Covered = 0
    for (let i = 0; i < W * H; i++) {
      if (m2Static.rgba[i * 4 + 3] > 0 && !isSentinel(m2Static, i)) {
        maxStaticVel = Math.max(maxStaticVel, Math.hypot(m2Static.velRaw[i * 2], m2Static.velRaw[i * 2 + 1]))
      }
      if (m3Teleport.rgba[i * 4 + 3] > 0) {
        m3Covered++
        if (isSentinel(m3Teleport, i)) m3Sentinels++
      }
    }
    let clipLeft = 0, clipRight = 0
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      if (m4Clip.rgba[(y * W + x) * 4 + 3] > 0) {
        if (x < (W >> 1)) clipLeft++
        else clipRight++
      }
    }

    // ── Test 5: Coarse Brick LOD Fallback (LOD 0 -> 1 -> 2 -> 3) on Sparse Hollow/Separated Geometry ──
    const lodResults = []
    for (const [usedRatio, posZ] of [[0.35, 0.0], [0.80, 0.0], [0.95, 0.0], [0.95, 6.0]]) {
      sbv.setVolumes([{
        bodyId: 501,
        regionHandle: 5001,
        poolRoot: sparseLodRoot,
        lod: 0,
        flags: DYNAMIC_SBV_FLAGS.ACTIVE,
        posMetres: [0, 1.2, posZ],
        voxelScale: 0.1,
        quat: [0, 0, 0, 1],
        localOrigin: [-16, -8, -8],
        extents: [32, 16, 16],
      }])
      sbv.setPoolPressure(Math.round(usedRatio * 100), 100, true)
      const enc = device.createCommandEncoder()
      clearTargets(enc)
      sbv.render(enc, to, cam, {
        poolBuffer: poolBuf, globalsBuffer: globalsBuf, looksBuffer: looksBuf,
        sunMapView: sunMaps.all, localLightsBuffer: localLightsBuf,
        anchor: [0, 0, 0], velocityView: velTex.createView(), resetHistory: true,
      })
      device.queue.submit([enc.finish()])
      const fr = await readFrame()
      const st = sbv.stats()
      let maxD = 0
      for (let i = 0; i < W * H; i++) if (fr.depth[i] > maxD) maxD = fr.depth[i]
      lodResults.push({ ratio: usedRatio, lod: st.maxEffectiveLod, level: st.pressureLevel, demoted: st.demotedCount, covered: fr.covered, maxD })
    }
    sbv.setPoolPressure(20, 100, false)

    // ── Test 7: Near-Plane Straddling SBV Overlapping a Farther Visible SBV (Finding 1) ──
    // Straddling volume covers z in [-96, -79.5] around eye.z = -80 (ends at viewZ = +0.5 < NEAR = 1.0),
    // while farther visible SBV sits directly behind it at z in [-58, -42] (viewZ = 22..38).
    // Before Finding 1 fix, the near-clipped hit at t=0 beat the farther SBV and discarded the pixel!
    sbv.setVolumes([
      {
        bodyId: 701, regionHandle: 7001, poolRoot: slabRoot, lod: 0,
        flags: DYNAMIC_SBV_FLAGS.ACTIVE,
        posMetres: [0, 1.2, -8.75], // z in [-95.5, -79.5]
        voxelScale: 0.1, quat: [0, 0, 0, 1], localOrigin: [-8, -8, -8], extents: [16, 16, 16],
      },
      {
        bodyId: 702, regionHandle: 7002, poolRoot: slabRoot, lod: 0,
        flags: DYNAMIC_SBV_FLAGS.ACTIVE,
        posMetres: [0, 1.2, -5.0], // z in [-58, -42] -> viewZ = 22 -> expected depth ~ NEAR/22 = 0.0454
        voxelScale: 0.1, quat: [0, 0, 0, 1], localOrigin: [-8, -8, -8], extents: [16, 16, 16],
      },
    ])
    {
      const enc = device.createCommandEncoder()
      clearTargets(enc)
      sbv.render(enc, to, cam, {
        poolBuffer: poolBuf, globalsBuffer: globalsBuf, looksBuffer: looksBuf,
        sunMapView: sunMaps.all, localLightsBuffer: localLightsBuf,
        anchor: [0, 0, 0], velocityView: velTex.createView(), resetHistory: true,
      })
      device.queue.submit([enc.finish()])
    }
    const fNearStraddle = await readFrame()
    const centerIdx = (H >> 1) * W + (W >> 1)
    const straddleCenterDepth = fNearStraddle.depth[centerIdx]

    // ── Test 8: Aux-Camera History Preservation (Finding 5), Empty-Frame ID Reuse (Finding 6), & Bottom-Right Tile Overflow (Finding 7) ──
    const auxCam = { eye: [200, 80, 200], ...basis([-1, -0.3, -1]), tanHalf: 0.7 }
    // Frame A: main camera sees body 801 at x = 0.
    sbv.setVolumes([{
      bodyId: 801, regionHandle: 8001, poolRoot: slabRoot, lod: 0,
      flags: DYNAMIC_SBV_FLAGS.ACTIVE, posMetres: [0, 1.2, 0], voxelScale: 0.1,
      quat: [0, 0, 0, 1], localOrigin: [-8, -8, -8], extents: [16, 16, 16],
    }])
    {
      const enc = device.createCommandEncoder()
      clearTargets(enc)
      sbv.render(enc, to, cam, {
        poolBuffer: poolBuf, globalsBuffer: globalsBuf, looksBuffer: looksBuf,
        sunMapView: sunMaps.all, localLightsBuffer: localLightsBuf,
        anchor: [0, 0, 0], velocityView: velTex.createView(), resetHistory: true,
      })
      device.queue.submit([enc.finish()])
    }
    const hasHiZBeforeAux = sbv.stats().hasPrevHiZ
    // Interleaved aux-camera draw with preserveHistory: true MUST NOT clobber main-camera pose or Hi-Z history!
    {
      const enc = device.createCommandEncoder()
      clearTargets(enc)
      sbv.render(enc, to, auxCam, {
        poolBuffer: poolBuf, globalsBuffer: globalsBuf, looksBuffer: looksBuf,
        sunMapView: sunMaps.all, localLightsBuffer: localLightsBuf,
        anchor: [0, 0, 0], velocityView: velTex.createView(), resetHistory: true, preserveHistory: true,
      })
      device.queue.submit([enc.finish()])
    }
    const hasHiZAfterAux = sbv.stats().hasPrevHiZ
    // Frame B: main camera sees body 801 moved +0.8 m in X -> must still have real non-sentinel velocity!
    sbv.setVolumes([{
      bodyId: 801, regionHandle: 8001, poolRoot: slabRoot, lod: 0,
      flags: DYNAMIC_SBV_FLAGS.ACTIVE, posMetres: [0.8, 1.2, 0], voxelScale: 0.1,
      quat: [0, 0, 0, 1], localOrigin: [-8, -8, -8], extents: [16, 16, 16],
    }])
    {
      const enc = device.createCommandEncoder()
      clearTargets(enc)
      sbv.render(enc, to, cam, {
        poolBuffer: poolBuf, globalsBuffer: globalsBuf, looksBuffer: looksBuf,
        sunMapView: sunMaps.all, localLightsBuffer: localLightsBuf,
        anchor: [0, 0, 0], velocityView: velTex.createView(), resetHistory: false,
      })
      device.queue.submit([enc.finish()])
    }
    const fAfterAux = await readFrame()
    let auxVelValid = 0, auxMeanVelPx = 0
    for (let i = 0; i < W * H; i++) {
      if (fAfterAux.rgba[i * 4 + 3] > 0 && !isSentinel(fAfterAux, i)) {
        auxVelValid++
        auxMeanVelPx += Math.hypot(fAfterAux.velPx[i * 2], fAfterAux.velPx[i * 2 + 1])
      }
    }
    auxMeanVelPx /= Math.max(1, auxVelValid)

    // Finding 6 regression: empty transition (`clear()`) then reappearing with the SAME bodyId 801 -> MUST emit (2, 2) sentinel!
    sbv.clear()
    sbv.setVolumes([{
      bodyId: 801, regionHandle: 8001, poolRoot: slabRoot, lod: 0,
      flags: DYNAMIC_SBV_FLAGS.ACTIVE, posMetres: [-0.6, 1.2, 0], voxelScale: 0.1,
      quat: [0, 0, 0, 1], localOrigin: [-8, -8, -8], extents: [16, 16, 16],
    }])
    {
      const enc = device.createCommandEncoder()
      clearTargets(enc)
      sbv.render(enc, to, cam, {
        poolBuffer: poolBuf, globalsBuffer: globalsBuf, looksBuffer: looksBuf,
        sunMapView: sunMaps.all, localLightsBuffer: localLightsBuf,
        anchor: [0, 0, 0], velocityView: velTex.createView(), resetHistory: false,
      })
      device.queue.submit([enc.finish()])
    }
    const fReappear = await readFrame()
    let reappearSentinels = 0
    for (let i = 0; i < W * H; i++) {
      if (fReappear.rgba[i * 4 + 3] > 0 && isSentinel(fReappear, i)) reappearSentinels++
    }

    // Finding 7 regression: 18 overlapping SBVs in the bottom-right corner tile (tilesX-1, tilesY-1) ->
    // triggers SBV_TILE_STRIDE (16) overflow fallback with zero OOB read / zero WebGPU validation errors!
    const overflowVols = []
    for (let i = 0; i < 18; i++) {
      overflowVols.push({
        bodyId: 900 + i,
        regionHandle: 9000 + i,
        poolRoot: slabRoot,
        lod: 0,
        flags: DYNAMIC_SBV_FLAGS.ACTIVE,
        // Bottom-right corner of frustum at d = 80 cells (cam.right = (-1, 0, 0)): x = -58.6, y = -32
        posMetres: [-5.4 - (i % 3) * 0.05, -2.8 - Math.floor(i / 6) * 0.05, (i % 6) * 0.25],
        voxelScale: 0.1,
        quat: [0, 0, 0, 1],
        localOrigin: [-8, -8, -8],
        extents: [16, 16, 16],
      })
    }
    // An unrelated visible body and an overlapping body at the high end of the bitset.
    overflowVols.push({ ...overflowVols[0], bodyId: 918, posMetres: [0, 1.2, 0] })
    while (overflowVols.length < 255) overflowVols.push({ ...overflowVols[0], bodyId: 900 + overflowVols.length, flags: 0 })
    overflowVols.push({ ...overflowVols[0], bodyId: 1155 })
    sbv.setVolumes(overflowVols)
    {
      const enc = device.createCommandEncoder()
      clearTargets(enc)
      sbv.render(enc, to, cam, {
        poolBuffer: poolBuf, globalsBuffer: globalsBuf, looksBuffer: looksBuf,
        sunMapView: sunMaps.all, localLightsBuffer: localLightsBuf,
        anchor: [0, 0, 0], velocityView: velTex.createView(), resetHistory: true,
      })
      device.queue.submit([enc.finish()])
    }
    const fOverflow = await readFrame()
    const binsOverflow = await sbv.readTileBins()
    const lastTileIdx = binsOverflow.tilesX * binsOverflow.tilesY - 1
    const lastTileBinCount = binsOverflow.words[lastTileIdx * SBV_TILE_STRIDE]

    const maskStart = lastTileIdx * SBV_TILE_STRIDE + 1
    const overflowMask = Array.from(binsOverflow.words.slice(maskStart, maskStart + 8))

    // The near plane intersects the box, but the entire box is to one side of the eye.
    sbv.setVolumes([{ ...overflowVols[0], posMetres: [1.1, 1.2, -7.8] }])
    {
      const enc = device.createCommandEncoder()
      clearTargets(enc)
      sbv.render(enc, to, cam, {
        poolBuffer: poolBuf, globalsBuffer: globalsBuf, looksBuffer: looksBuf,
        sunMapView: sunMaps.all, localLightsBuffer: localLightsBuf,
        anchor: [0, 0, 0], velocityView: velTex.createView(), resetHistory: true,
      })
      device.queue.submit([enc.finish()])
    }
    const clipped = await sbv.readCullTelemetry()

    // ── Test 6: Honest Paced GPU Frame-Time Benchmark (`pace()`) — 16 Falling Chunks vs `pieces.ts` ──
    const benchW = 640, benchH = 360
    const benchSize = [benchW, benchH]
    const benchCol = device.createTexture({ size: benchSize, format: 'rgba16float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
    const benchDepth = device.createTexture({ size: benchSize, format: 'depth32float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })
    const benchTo = { texture: benchCol, color: benchCol.createView(), depth: benchDepth.createView(), size: benchSize, format: 'rgba16float' }
    const benchCam = { eye: [0, 20, -140], ...basis([0, 0, 1]), tanHalf: 0.55 }
    writeGlobals(benchCam, benchSize, [0, 0, 0])

    const benchSbv = createDynamicSbvRenderer(device, { format: 'rgba16float', constrained: false })
    await benchSbv.warm()
    const benchVols = []
    for (let i = 0; i < 16; i++) {
      const gx = (i % 4) - 1.5
      const gy = Math.floor(i / 4) - 1.5
      benchVols.push({
        bodyId: 600 + i,
        regionHandle: 6000 + i,
        poolRoot: slabRoot,
        lod: 0,
        flags: DYNAMIC_SBV_FLAGS.ACTIVE | DYNAMIC_SBV_FLAGS.CAST_SHADOW,
        posMetres: [gx * 2.6, 2.0 + gy * 2.2, (i & 1) * 1.5],
        voxelScale: 0.1,
        quat: [0, 0, 0, 1],
        localOrigin: [-8, -8, -8],
        extents: [16, 16, 16],
      })
    }
    benchSbv.setVolumes(benchVols)

    // Build equivalent 16 greedy-meshed `pieces.ts` chunks (16x16x16 cubes, 6 exterior faces each).
    const panesFallback = device.createTexture({ size: [1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING })
    const fakeMarch = {
      looks: looksBuf,
      globals: globalsBuf,
      sun: sunMaps,
      localLights: { buffer: localLightsBuf },
      tubeLights: { buffer: device.createBuffer({ size: 2048, usage: GPUBufferUsage.UNIFORM }) },
      knobs: { buffer: device.createBuffer({ size: 512, usage: GPUBufferUsage.UNIFORM }) },
      panes: () => panesFallback.createView(),
    }
    const pieceSys = await pieces(device, 'rgba16float', fakeMarch)
    // Build a 16x16x16 exterior face buffer (16*16 = 256 unit rows * 6 sides = 1536 faces, realistic fractured slab).
    const faceWords = []
    const pushFace = (x, y, z, len, axis, side, kind) => {
      faceWords.push((x & 1023) | ((y & 1023) << 10) | ((z & 1023) << 20))
      faceWords.push((len & 255) | ((axis & 3) << 8) | ((side & 1) << 10) | ((kind & 0xffff) << 16))
    }
    for (let a = 0; a < 16; a++) {
      for (let b = 0; b < 16; b++) {
        const k = (((a + b) & 1 ? 36 : 54) << 8) | 8
        pushFace(0, a, b, 1, 0, 0, k); pushFace(15, a, b, 1, 0, 1, k)
        pushFace(a, 0, b, 1, 1, 0, k); pushFace(a, 15, b, 1, 1, 1, k)
        pushFace(a, b, 0, 1, 2, 0, k); pushFace(a, b, 15, 1, 2, 1, k)
      }
    }
    const born = { faces: new Uint32Array(faceWords), size: [16, 16, 16], com: [8, 8, 8], low: [0, 0, 0], cells: [0, 0, 0] }
    const addedPieces = benchVols.map((v) => {
      const p = pieceSys.add(born, true)
      p.pos = [v.posMetres[0] * 10, v.posMetres[1] * 10, v.posMetres[2] * 10]
      p.rot = [0, 0, 0, 1]
      p.cell = 1
      return p
    })

    // Warm up 2 frames before pacing.
    const sbvBenchFrame = (enc, target) => {
      enc.beginRenderPass({
        colorAttachments: [{ view: target.color, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }],
        depthStencilAttachment: { view: target.depth, depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0 },
      }).end()
      benchSbv.render(enc, target, benchCam, {
        poolBuffer: poolBuf, globalsBuffer: globalsBuf, looksBuffer: looksBuf,
        sunMapView: sunMaps.all, localLightsBuffer: localLightsBuf,
        anchor: [0, 0, 0], resetHistory: false,
      })
    }
    const piecesBenchFrame = (enc, target) => {
      enc.beginRenderPass({
        colorAttachments: [{ view: target.color, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }],
        depthStencilAttachment: { view: target.depth, depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0 },
      }).end()
      pieceSys.draw(enc, target, benchCam, sunMaps.s)
    }

    const pacedSbv = await pace(gpu, benchTo, sbvBenchFrame, 30)
    const pacedPieces = await pace(gpu, benchTo, piecesBenchFrame, 30)

    // Clean Studio teardown check (destroy all GPU objects without throwing).
    for (const p of addedPieces) p.destroy()
    pieceSys.destroy()
    benchSbv.destroy()
    sbv.destroy()
    sunMaps.destroy()
    for (const t of [colorTex, velTex, depthTex, benchCol, benchDepth, panesFallback]) t.destroy()
    for (const b of [globalsBuf, looksBuf, localLightsBuf, poolBuf, depthWallU, fakeMarch.tubeLights.buffer, fakeMarch.knobs.buffer]) b.destroy()

    const gpuErr = await device.popErrorScope()
    return {
      gpuError: gpuErr ? gpuErr.message : null,
      t1: {
        covered: f1.covered,
        pass1Visible: cull1.pass1Visible,
        culledStatus5: cull1.statuses[5],
        activeTilesPass1: cull1.activeTilesPass1,
        emptyTiles,
        nonEmptyTiles,
        totalTiles,
        bandHits,
        bandMeanRgb,
      },
      t2: {
        occCovered: fOccluded.covered,
        occPass1Vis: cullOccluded.pass1Visible,
        occPass1Occ: cullOccluded.pass1Occluded,
        occPass2Vis: cullOccluded.pass2Visible,
        disCovered: fDisoccluded.covered,
        disPass1Occ: cullDisoccluded.pass1Occluded,
        disPass2Vis: cullDisoccluded.pass2Visible,
        disActiveTiles2: cullDisoccluded.activeTilesPass2,
      },
      t3: {
        carLitBefore,
        carShadowed,
        carRestored,
        overlaysAfterClear,
        carUnderGlass,
        carBehindGlassStone,
        carUnderMixedLod3,
        carUnderGlassLod3,
        carDownSun,
        sbvLit512,
        sbvShadowed512,
      },
      t4: {
        m0Covered: m0.covered,
        m0Sentinel,
        m0ValidDepth,
        velSamples,
        errWith,
        errWithout,
        meanVelMagPx,
        maxStaticVel,
        m3Covered,
        m3Sentinels,
        clipLeft,
        clipRight,
      },
      t5: lodResults,
      t6: {
        sbvMs: pacedSbv.ms,
        piecesMs: pacedPieces.ms,
        destroyed: sbv.stats().destroyed && benchSbv.stats().destroyed,
      },
      t7: {
        straddleCovered: fNearStraddle.covered,
        straddleCenterDepth,
      },
      t8: {
        hasHiZBeforeAux,
        hasHiZAfterAux,
        auxVelValid,
        auxMeanVelPx,
        reappearCovered: fReappear.covered,
        reappearSentinels,
        lastTileBinCount, overflowMask, clippedTiles: clipped.activeTilesPass1, totalTiles,
        overflowCovered: fOverflow.covered,
      },
    }
  })

  check(result.gpuError === null, `zero WebGPU validation errors (${result.gpuError ?? 'ok'})`)

  // Test 1 checks (coverage + distinct decoded RGB per AttrPool tier)
  const [c0, c1, c2, c3, c4] = result.t1.bandMeanRgb
  const colorsDistinct = c0[0] > c0[1] && c0[0] > c0[2] // band 0 (UNIFORM): red
    && c1[1] > c1[0] && c1[1] > c1[2] // band 1 (PALETTE4): green
    && c2[2] > c2[0] && c2[2] > c2[1] // band 2 (PALETTE16): blue
    && c3[0] > c3[2] && c3[1] > c3[2] // band 3 (DIRECT): yellow
    && c4[0] > c4[1] && c4[2] > c4[1] // band 4 (ENDPOINT): magenta
  check(
    result.t1.pass1Visible === 5 && result.t1.culledStatus5 === 0 && result.t1.bandHits.every(n => n > 20) && colorsDistinct,
    `all 5 AttrPool tiers decoded distinct authored RGB + rotated OBB; off-screen culled (bands=[${result.t1.bandHits.join(',')}])`,
  )
  check(
    result.t1.activeTilesPass1 === result.t1.nonEmptyTiles && result.t1.emptyTiles > result.t1.totalTiles * 0.4,
    `8x8 screen-tile binning skipped ${result.t1.emptyTiles}/${result.t1.totalTiles} empty tiles (active=${result.t1.activeTilesPass1})`,
  )

  // Test 2 checks
  check(
    result.t2.occPass1Occ === 1 && result.t2.occPass1Vis === 0 && result.t2.occPass2Vis === 0 && result.t2.occCovered === 0,
    `Pass-1 Reversed-Z Hi-Z occluded hidden Dynamic SBV completely (occ=${result.t2.occPass1Occ}, drawn=${result.t2.occCovered})`,
  )
  check(
    result.t2.disPass1Occ === 1 && result.t2.disPass2Vis === 1 && result.t2.disActiveTiles2 > 0 && result.t2.disCovered > 100,
    `Pass-2 Reversed-Z Hi-Z recovered disoccluded SBV in the SAME frame (pass2Vis=${result.t2.disPass2Vis}, tiles=${result.t2.disActiveTiles2}, px=${result.t2.disCovered})`,
  )

  // Test 3 checks
  check(
    result.t3.carLitBefore > 0.85 && result.t3.carShadowed < result.t3.carLitBefore * 0.45,
    `moving Dynamic SBV cast real sun shadow onto polygon car paint (lit=${result.t3.carLitBefore.toFixed(3)} -> shadow=${result.t3.carShadowed.toFixed(3)})`,
  )
  check(
    Math.abs(result.t3.carRestored - result.t3.carLitBefore) < 0.02 && result.t3.overlaysAfterClear === false,
    `sub-cell motion + sideways move restored clean static sunlight via static cache with zero trails (${result.t3.carRestored.toFixed(3)})`,
  )
  check(
    result.t3.carUnderGlass > 0.85 && result.t3.carBehindGlassStone < result.t3.carLitBefore * 0.45
    && result.t3.carUnderGlassLod3 > 0.85 && result.t3.carUnderMixedLod3 < result.t3.carLitBefore * 0.45,
    `GLASS SBV passed sun rays (LOD0=${result.t3.carUnderGlass.toFixed(3)}, LOD3=${result.t3.carUnderGlassLod3.toFixed(3)}) while STONE behind/inside glass cast shadow (sep=${result.t3.carBehindGlassStone.toFixed(3)}, mixedLOD3=${result.t3.carUnderMixedLod3.toFixed(3)})`,
  )
  check(
    result.t3.carDownSun < result.t3.carLitBefore * 0.45,
    `caster 400 cells down-sun of eye still cast shadow accurately (${result.t3.carDownSun.toFixed(3)})`,
  )
  check(
    result.t3.sbvLit512 > 20 && result.t3.sbvShadowed512 < result.t3.sbvLit512 * 0.72,
    `512 sun map sampled accurately via runtime textureDimensions (${result.t3.sbvLit512.toFixed(1)} -> ${result.t3.sbvShadowed512.toFixed(1)})`,
  )

  // Test 4 checks
  check(
    result.t4.m0Covered > 100 && result.t4.m0Sentinel === result.t4.m0Covered && result.t4.m0ValidDepth === result.t4.m0Covered,
    `first-frame reversed-Z depth exact (${result.t4.m0ValidDepth}/${result.t4.m0Covered}) and (2,2) TAA sentinel emitted`,
  )
  check(
    result.t4.velSamples > 100 && result.t4.meanVelMagPx > 3.0 && result.t4.errWith < result.t4.errWithout * 0.55,
    `moving+rotating SBV TAA motion vectors accurate (meanVel=${result.t4.meanVelMagPx.toFixed(2)} px, reprojErr=${result.t4.errWith.toFixed(1)} vs noVel=${result.t4.errWithout.toFixed(1)})`,
  )
  check(
    result.t4.maxStaticVel < 1e-3,
    `stationary SBV cancels Halton sub-pixel jitter exactly (maxStaticVel=${result.t4.maxStaticVel.toExponential(2)})`,
  )
  check(
    result.t4.m3Covered > 100 && result.t4.m3Sentinels === result.t4.m3Covered,
    `TELEPORTED flag emits (2,2) TAA sentinel across all ${result.t4.m3Covered} covered pixels`,
  )
  check(
    result.t4.clipLeft === 0 && result.t4.clipRight > 50,
    `reversed-Z hardware depth intersection occludes left half cleanly (left=${result.t4.clipLeft}, right=${result.t4.clipRight})`,
  )

  // Test 5 checks (sparse hollow/separated geometry across LOD 0 -> 1 -> 2 -> 3)
  const lodSeq = result.t5.map(r => r.lod).join(',')
  const sparseExpansionOk = result.t5[0].covered > 5
    && result.t5[1].covered > result.t5[0].covered
    && result.t5[2].covered >= result.t5[1].covered
    && result.t5[3].covered > 20
    && result.t5.every(r => r.maxD > 0.005 && r.maxD < 0.03)
  check(
    lodSeq === '0,1,2,3' && sparseExpansionOk,
    `sparse hollow geometry stepped across LOD [${lodSeq}] with expected fill/depth progression (${result.t5.map(r => r.covered).join(',')} px)`,
  )

  // Test 6 checks
  check(
    Number.isFinite(result.t6.sbvMs) && result.t6.sbvMs > 0 && result.t6.sbvMs < 16.6 && result.t6.destroyed,
    `paced 16-chunk benchmark: Dynamic SBV ${result.t6.sbvMs.toFixed(3)} ms vs pieces.ts ${result.t6.piecesMs.toFixed(3)} ms (ratio ${(result.t6.sbvMs / Math.max(0.001, result.t6.piecesMs)).toFixed(2)}x), teardown clean`,
  )

  // Test 7 checks (Finding 1: near-plane straddling SBV)
  check(
    result.t7.straddleCovered > 100 && result.t7.straddleCenterDepth > 0.03 && result.t7.straddleCenterDepth < 0.06,
    `near-plane straddling SBV did not erase farther visible SBV (px=${result.t7.straddleCovered}, centerZ=${result.t7.straddleCenterDepth.toFixed(4)})`,
  )

  // Test 8 checks (Findings 5, 6, 7)
  check(
    result.t8.hasHiZBeforeAux && result.t8.hasHiZAfterAux && result.t8.auxVelValid > 100 && result.t8.auxMeanVelPx > 3.0,
    `aux-camera preserveHistory kept main-camera Hi-Z & TAA velocity intact (valid=${result.t8.auxVelValid}, meanVel=${result.t8.auxMeanVelPx.toFixed(2)} px)`,
  )
  check(
    result.t8.reappearCovered > 100 && result.t8.reappearSentinels === result.t8.reappearCovered,
    `reappearing body ID after clear() emitted (2,2) TAA sentinel (${result.t8.reappearSentinels}/${result.t8.reappearCovered})`,
  )
  check(
    result.t8.lastTileBinCount === 16 && result.t8.overflowCovered > 20,
    `bottom-right tile overflow (19 overlapping SBVs) rendered cleanly with zero OOB read (binCount=${result.t8.lastTileBinCount}, px=${result.t8.overflowCovered})`,
  )

  check(result.t8.overflowMask.join() === [0x3ffff, 0, 0, 0, 0, 0, 0, 0x80000000].join(),
    `overflow tile includes only overlapping bodies, including index 255 (${result.t8.overflowMask})`)
  check(result.t8.clippedTiles > 0 && result.t8.clippedTiles <= result.t8.totalTiles / 2,
    `near-plane crossing stays on one side of the screen (${result.t8.clippedTiles}/${result.t8.totalTiles} tiles)`)

  await page.close()
} catch (e) {
  failures.push(e?.stack || String(e))
}
await finish('dynamic-sbv-gpu')
