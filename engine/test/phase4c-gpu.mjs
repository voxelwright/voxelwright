// #1778 (Phase 4C): Real WebGPU + core.wasm end-to-end verification suite:
//   1. End-to-end 4B (`core.wasm`) -> 4A (`DynamicSbvRenderer`) wiring:
//      RegionHandle O(1) detach -> `bodies_sbv_sync` + f64 UTM sidecar -> `setRawDescriptors` ->
//      tile-binned GPU raytrace + moving sun shadows -> settle -> `bodies_rubble_stamp_drain` ->
//      `paged_stamp_rubble` advancing `world_rev` & `acked_intent_id`
//   2. Live `core.wasm` FFI check for `bodies_breakaway_register` & `bodies_domino_crush_count`
//   3. Cosmetic 3D instanced chipped GPU debris shards (`debris-shards.ts` / `gpu-particles.ts`):
//      - 6 pre-baked 20-tri chipped micro-meshes rendered in one `drawIndexedIndirect` call
//      - Inherited 32-bit `SurfaceAttr` (albedo, roughness, metallic, HDR emissive & sun glints)
//      - Vertex-stage `sunMap` shadow darkening & L2 `skySh` irradiance
//      - Compute collision against reversed-Z depth + paged 4^3 L0 occupancy + 5–10 s resting rubble lock
//      - Compute `< 1 px` sub-pixel culling
//      - Continuous `taa-reactive` weights (moving/glinting > resting rubble)
//      - Measured GPU frame time (`pace()`) + clean teardown
//
//   node engine/test/phase4c-gpu.mjs

import { start } from './kit.mjs'
import { BLOOM_MATTE_KNEE, BLOOM_NIGHT_OVER } from '../probe/gpu.ts'

const { url, page: open, check, failures, finish } = await start()

try {
  const page = await open({ size: [640, 360], dpr: 1 })
  await page.route('**/phase4c-gpu', (r) => r.fulfill({
    contentType: 'text/html; charset=utf-8',
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
    body: '<!doctype html><title>Phase 4C GPU Check</title>',
  }))
  await page.goto(`${url}/phase4c-gpu`)

  const result = await page.evaluate(async () => {
    const { openGpu, pace, NEAR, FAR } = await import('/probe/gpu.ts')
    const {
      DYNAMIC_SBV_DESC_WORDS,
      encodeSyntheticPagedSbv,
      initSyntheticPagedPoolHeader,
    } = await import('/page/dynamic-sbv-desc.ts')
    const { createDynamicSbvRenderer } = await import('/page/dynamic-sbv.ts')
    const { GLOBALS_BYTES, GLOBALS_LIGHT_SUN_F32, MAX_LEVELS, VELOCITY_FORMAT, materials, palette } = await import('/page/march.ts')
    const { LIGHTS_BYTES } = await import('/page/lights.ts')
    const { SUN_SIDE, SUN_TILE, SunMaps } = await import('/page/sun.ts')
    const { REACTIVE_FORMAT } = await import('/page/taa.ts')
    const {
      createGpuParticles,
      SHARD_INDEX_COUNT,
      SHARD_MESH_COUNT,
      SHARD_MESH_MASONRY,
      SHARD_MESH_GLASS,
      SHARD_MESH_STEEL,
      SHARD_MESH_WOOD,
      SHARD_MESH_CONCRETE,
      SHARD_MESH_EMBER,
      packShardSurfaceAttr,
      surfaceAttrFromVoxel,
    } = await import('/page/gpu-particles.ts')

    const gpu = await openGpu()
    const { device } = gpu
    device.pushErrorScope('validation')

    async function readU32(buf, count) {
      const byteLen = count * 4
      const staging = device.createBuffer({ size: byteLen, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const enc = device.createCommandEncoder()
      enc.copyBufferToBuffer(buf, 0, staging, 0, byteLen)
      device.queue.submit([enc.finish()])
      await staging.mapAsync(GPUMapMode.READ)
      const out = new Uint32Array(staging.getMappedRange().slice(0))
      staging.unmap()
      staging.destroy()
      return out
    }

    async function readF32(buf, count) {
      const u = await readU32(buf, count)
      return new Float32Array(u.buffer)
    }

    async function readRgba16fTex(tex, w, h) {
      const bpr = Math.ceil((w * 8) / 256) * 256
      const staging = device.createBuffer({ size: bpr * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const enc = device.createCommandEncoder()
      enc.copyTextureToBuffer({ texture: tex }, { buffer: staging, bytesPerRow: bpr }, [w, h, 1])
      device.queue.submit([enc.finish()])
      await staging.mapAsync(GPUMapMode.READ)
      const raw = new Uint16Array(staging.getMappedRange().slice(0))
      staging.unmap()
      staging.destroy()
      const f16ToF32 = (h16) => {
        const s = (h16 & 0x8000) ? -1 : 1
        const e = (h16 >> 10) & 31
        const m = h16 & 1023
        if (e === 0) return s * (m / 1024) * 2 ** -14
        if (e === 31) return m ? NaN : s * Infinity
        return s * (1 + m / 1024) * 2 ** (e - 15)
      }
      const out = new Float32Array(w * h * 4)
      const rowU16 = bpr / 2
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const si = y * rowU16 + x * 4
          const di = (y * w + x) * 4
          out[di + 0] = f16ToF32(raw[si + 0])
          out[di + 1] = f16ToF32(raw[si + 1])
          out[di + 2] = f16ToF32(raw[si + 2])
          out[di + 3] = f16ToF32(raw[si + 3])
        }
      }
      return out
    }

    async function readR8Tex(tex, w, h) {
      const bpr = Math.ceil(w / 256) * 256
      const staging = device.createBuffer({ size: bpr * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const enc = device.createCommandEncoder()
      enc.copyTextureToBuffer({ texture: tex }, { buffer: staging, bytesPerRow: bpr }, [w, h, 1])
      device.queue.submit([enc.finish()])
      await staging.mapAsync(GPUMapMode.READ)
      const raw = new Uint8Array(staging.getMappedRange().slice(0))
      staging.unmap()
      staging.destroy()
      const out = new Uint8Array(w * h)
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) out[y * w + x] = raw[y * bpr + x]
      }
      return out
    }

    // ── Load TWO separate core.wasm instances (moverCore + pagedCore) to mirror real cross-worker production ──
    const wasmBytes = await (await fetch('/page/core.wasm')).arrayBuffer()
    const wasmMod = await WebAssembly.compile(wasmBytes)
    const moverCore = (await WebAssembly.instantiate(wasmMod, {})).exports
    const pagedCore = (await WebAssembly.instantiate(wasmMod, {})).exports

    // ── Part 1: End-to-End 4B (moverCore) -> 4A (DynamicSbvRenderer) + cross-worker pagedCore world_rev ──
    const W = 256, H = 144
    const sunDir = [0.38, 0.86, 0.34]
    const sunLen = Math.hypot(...sunDir)
    const normSun = sunDir.map(v => v / sunLen)
    const sunMaps = new SunMaps(device, 3, normSun, SUN_SIDE)

    const globalsBuf = device.createBuffer({ size: GLOBALS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const looksBytes = 256 * 16 + 16 * 32 + 16 + 512 + 64 + 32 + (2 + 2 * 16) * 16 + 64 * 16
    const looksBuf = device.createBuffer({ size: looksBytes, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    device.queue.writeBuffer(looksBuf, 0, palette())
    device.queue.writeBuffer(looksBuf, 256 * 16, materials())
    const localLightsBuf = device.createBuffer({ size: LIGHTS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })

    const poolWords = new Uint32Array(262144)
    initSyntheticPagedPoolHeader(poolWords, palette())
    // Build a mixed-material 8x8x8 paged brick slab with a 2x2x8 hollow center tunnel along Z
    // so we prove 4A raytraces the real paged brick directory (`encoded.poolRoot`), not a uniform box!
    const slabSize = [8, 8, 8]
    const brickKind = 8 | (24 << 8)
    const concreteKind = 7 | (12 << 8)
    const slabCells = new Uint32Array(8 * 8 * 8)
    for (let y = 0; y < 8; y++) {
      for (let z = 0; z < 8; z++) {
        for (let x = 0; x < 8; x++) {
          const inHole = x >= 3 && x <= 4 && y >= 3 && y <= 4
          slabCells[x + 8 * (z + 8 * y)] = inHole ? 0 : (y < 4 ? brickKind : concreteKind)
        }
      }
    }
    const encoded = encodeSyntheticPagedSbv(poolWords, 26000, slabSize, (x, y, z) => slabCells[x + 8 * (z + 8 * y)])
    const poolBuf = device.createBuffer({ size: poolWords.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
    device.queue.writeBuffer(poolBuf, 0, poolWords)

    // Initialize moverCore (batched SBV rubble) and separate pagedCore (paged brick store).
    moverCore.world_forget()
    moverCore.bodies_set_sbv_rubble_batched(1)
    pagedCore.world_forget()
    const pagedOpened = pagedCore.paged_open(262144)

    // Lay a real flat asphalt floor (`Edit::Boxes` tag = 5, ASPHALT = 6) at y = 0..4 and clear air
    // at y = 4..48 so the slab falls through empty air and settles cleanly onto y = 4 (Finding #14).
    const floorWords = new Int32Array([5, 2, 0, 64, 0, 4, 0, 64, 6, 0, 64, 4, 48, 0, 64, 0])
    const floorPtr = moverCore.edits_room(floorWords.length)
    new Int32Array(moverCore.memory.buffer, floorPtr, floorWords.length).set(floorWords)
    moverCore.world_edit(-1)
    const floorSolid = moverCore.world_kind(32, 2, 32) === 6 && moverCore.world_kind(32, 6, 32) === 0

    // Register 8x8x8 hollow mixed-material slab in clear air at [28, 12, 28] with real encoded GPU `poolRoot`!
    const regPtr = moverCore.edits_room(slabCells.length)
    new Int32Array(moverCore.memory.buffer, regPtr, slabCells.length).set(slabCells)
    const handle = moverCore.bodies_region_register(encoded.poolRoot, 28, 12, 28, 8, 8, 8, 0)
    const bodyId = moverCore.bodies_region_detach(handle, 0.0, -2.0, 0.0, 0.0, 0.0, 0.0)

    // Advance 2 frames so the slab is falling mid-air (unrotated so camera looks right down the Z tunnel), then sync!
    moverCore.bodies_advance(1 / 60)
    moverCore.bodies_advance(1 / 60)
    const sbvCount = moverCore.bodies_sbv_sync()
    const sbvWords = new Uint32Array(moverCore.memory.buffer, moverCore.bodies_sbv_ptr(), sbvCount * DYNAMIC_SBV_DESC_WORDS).slice()
    const sbvPosF64 = new Float64Array(moverCore.memory.buffer, moverCore.bodies_sbv_pos_f64_ptr(), sbvCount * 3).slice()
    const descPoolRoot = sbvWords[2] >>> 0

    // Render with 4A DynamicSbvRenderer using the raw 4B Wasm descriptors + f64 sidecar!
    const sbvRenderer = createDynamicSbvRenderer(device, { format: 'rgba16float', constrained: false })
    await sbvRenderer.warm()
    sbvRenderer.setRawDescriptors(sbvWords, sbvCount, { positionsF64: sbvPosF64 })

    const sbvColorTex = device.createTexture({ size: [W, H], format: 'rgba16float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
    const sbvDepthTex = device.createTexture({ size: [W, H], format: 'depth32float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })
    const sbvVelTex = device.createTexture({ size: [W, H], format: VELOCITY_FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT })

    const camEye = [32, sbvPosF64[1] * 10, 62]
    sunMaps.plan(camEye, 64, true)
    const camFwd = [0, 0, -1]
    const camRight = [1, 0, 0]
    const camUp = [0, 1, 0]
    const camTan = 0.65
    const anchor = [0, 0, 0]
    const gF32 = new Float32Array(GLOBALS_BYTES / 4)
    const gU32 = new Uint32Array(gF32.buffer)
    gF32.set(camEye, 0); gF32[3] = camTan
    gF32.set(camRight, 4); gF32[7] = W / H
    gF32.set(camUp, 8); gF32[11] = 0
    gF32.set(camFwd, 12); gU32[15] = 3
    gF32.set(normSun, 16); gU32[19] = 0
    gF32[20] = W; gF32[21] = H; gU32[22] = 1; gF32[23] = 0
    gF32[24] = 1; gF32[25] = 1; gF32[26] = 1; gF32[27] = 0
    gF32.set(sunMaps.u, 28); gF32[31] = 0
    gF32.set(sunMaps.v, 32); gU32[35] = 1
    // Bright sun + sky fill in Globals
    gF32[GLOBALS_LIGHT_SUN_F32 + 0] = 2.6; gF32[GLOBALS_LIGHT_SUN_F32 + 1] = 2.35; gF32[GLOBALS_LIGHT_SUN_F32 + 2] = 1.95; gF32[GLOBALS_LIGHT_SUN_F32 + 3] = 1.0
    gF32[GLOBALS_LIGHT_SUN_F32 + 4] = 0.7; gF32[GLOBALS_LIGHT_SUN_F32 + 5] = 0.85; gF32[GLOBALS_LIGHT_SUN_F32 + 6] = 1.1; gF32[GLOBALS_LIGHT_SUN_F32 + 7] = 1.0
    device.queue.writeBuffer(globalsBuf, 0, gF32)

    // Clear render targets and render 4B->4A Dynamic SBV.
    const sbvEnc = device.createCommandEncoder()
    {
      const clearPass = sbvEnc.beginRenderPass({
        colorAttachments: [
          { view: sbvColorTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
          { view: sbvVelTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
        ],
        depthStencilAttachment: { view: sbvDepthTex.createView(), depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0.0 },
      })
      clearPass.end()
    }
    const sbvTarget = { color: sbvColorTex.createView(), depth: sbvDepthTex.createView(), velocity: sbvVelTex.createView(), size: [W, H] }
    const sbvView = { eye: camEye, forward: camFwd, right: camRight, up: camUp, tanHalf: camTan }
    const renderedSbv = sbvRenderer.render(sbvEnc, sbvTarget, sbvView, {
      poolBuffer: poolBuf,
      globalsBuffer: globalsBuf,
      looksBuffer: looksBuf,
      sunMapView: sunMaps.all,
      localLightsBuffer: localLightsBuf,
      velocityView: sbvVelTex.createView(),
      anchor,
    })
    const sunTilesStamped = sbvRenderer.castSunShadows(sbvEnc, sunMaps, {
      poolBuffer: poolBuf,
      anchor,
      eye: camEye,
      sunFar: 0,
      fineSun: false,
    })
    device.queue.submit([sbvEnc.finish()])

    const sbvPixels = await readRgba16fTex(sbvColorTex, W, H)
    let sbvLitPixels = 0, sbvNan = 0
    for (let i = 0; i < sbvPixels.length; i += 4) {
      const r = sbvPixels[i], g = sbvPixels[i + 1], b = sbvPixels[i + 2]
      if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) sbvNan++
      if (r + g + b > 0.05) sbvLitPixels++
    }
    // Center pixel looks straight through the 2x2x8 hollow Z tunnel -> must be empty (0) if real paged bricks are traced!
    const midIdx = (Math.floor(H / 2) * W + Math.floor(W / 2)) * 4
    const centerHoleClear = sbvPixels[midIdx] + sbvPixels[midIdx + 1] + sbvPixels[midIdx + 2] < 0.01

    // Step moverCore until slab 1 settles on y=4 -> drain frozen batch 1 -> settle slab 2 BEFORE ack
    // (batch 1 MUST stay frozen with identical batchId & word count!) -> stamp batch 1 into SEPARATE
    // pagedCore -> ack batch 1 -> drain batch 2 (slab 2 preserved!) -> stamp & ack batch 2 -> drain 0!
    let settledStep = -1
    let stampWordsLen = 0
    let batchId = 0
    let retryWordsLen = -1
    let retryBatchId = -1
    let batch2WordsLen = -1
    let batch2Id = -1
    let serialDelta = 0
    let ackResult = 0
    let redrainLen = -1
    let settledOnFloor = false
    const revBefore = pagedCore.paged_stat(4)
    const ackBefore = pagedCore.paged_stat(5)
    let stampedResult = -1
    for (let step = 0; step < 300; step++) {
      moverCore.bodies_advance(1 / 60)
      const nWords = moverCore.bodies_rubble_stamp_drain()
      if (nWords > 2) {
        settledStep = step
        stampWordsLen = nWords
        batchId = moverCore.bodies_rubble_stamp_batch_id()
        settledOnFloor = moverCore.world_kind(29, 5, 29) !== 0
        serialDelta = moverCore.bodies_rubble_stamp_serials()
        // Settle a second slab at [44, 6, 28] BEFORE acking batch 1 to prove batch 1 stays frozen (Finding #3).
        const regPtr2 = moverCore.edits_room(slabCells.length)
        new Int32Array(moverCore.memory.buffer, regPtr2, slabCells.length).set(slabCells)
        const handle2 = moverCore.bodies_region_register(encoded.poolRoot, 44, 6, 28, 8, 8, 8, 0)
        moverCore.bodies_region_detach(handle2, 0.0, -2.0, 0.0, 0.0, 0.0, 0.0)
        for (let s2 = 0; s2 < 180; s2++) {
          moverCore.bodies_advance(1 / 60)
          if (moverCore.bodies_count() === 0) break
        }
        // Re-drain while batch 1 is still unacked: MUST return exact same batchId and word count!
        retryWordsLen = moverCore.bodies_rubble_stamp_drain()
        retryBatchId = moverCore.bodies_rubble_stamp_batch_id()
        const runs = new Int32Array(moverCore.memory.buffer, moverCore.bodies_rubble_stamp_ptr(), nWords).slice()
        const dst = pagedCore.edits_room(runs.length)
        new Int32Array(pagedCore.memory.buffer, dst, runs.length).set(runs)
        stampedResult = pagedCore.paged_stamp_rubble(ackBefore + 1)
        ackResult = moverCore.bodies_rubble_stamp_ack(batchId)
        // Now slab 2's rubble must appear as a distinct batch 2 (never lost when batch 1 was acked!).
        batch2WordsLen = moverCore.bodies_rubble_stamp_drain()
        batch2Id = moverCore.bodies_rubble_stamp_batch_id()
        if (batch2Id > 0) moverCore.bodies_rubble_stamp_ack(batch2Id)
        redrainLen = moverCore.bodies_rubble_stamp_drain()
        break
      }
    }
    const revAfter = pagedCore.paged_stat(4)
    const ackAfter = pagedCore.paged_stat(5)
    const activeAfterSettle = moverCore.bodies_sbv_sync()

    // Verify Finding #5: `world_forget` + `nav_rebake_budget(0, 0, 0)` preserves `sbv_rubble_batched = 1`.
    moverCore.world_forget()
    moverCore.nav_rebake_budget?.(32, 32, 0)
    const floorPtrNav = moverCore.edits_room(floorWords.length)
    new Int32Array(moverCore.memory.buffer, floorPtrNav, floorWords.length).set(floorWords)
    moverCore.world_edit(-1)
    const regPtrNav = moverCore.edits_room(slabCells.length)
    new Int32Array(moverCore.memory.buffer, regPtrNav, slabCells.length).set(slabCells)
    const handleNav = moverCore.bodies_region_register(encoded.poolRoot, 28, 6, 28, 8, 8, 8, 0)
    moverCore.bodies_region_detach(handleNav, 0.0, -2.0, 0.0, 0.0, 0.0, 0.0)
    let navDupPlainEdits = 0
    let navBatchedWords = 0
    for (let s = 0; s < 180; s++) {
      const wn = moverCore.bodies_advance(1 / 60)
      if (wn > 0) {
        const wbuf = new Uint32Array(moverCore.memory.buffer, moverCore.bodies_words(), wn)
        for (let k = 0; k + 2 <= wbuf.length;) {
          const tag = wbuf[k], len = wbuf[k + 1]
          if (tag === 1) navDupPlainEdits++
          k += 2 + len
        }
      }
      const dn = moverCore.bodies_rubble_stamp_drain()
      if (dn > 2) {
        navBatchedWords = dn
        moverCore.bodies_rubble_stamp_ack(moverCore.bodies_rubble_stamp_batch_id())
        break
      }
    }

    // ── Part 2: Live core.wasm Breakaway Support (f32 dip) & Domino Crush FFI Exports ──
    const breakawayId = moverCore.bodies_breakaway_register(10, 4, 10, 12, 24, 12, 0.10, 0)
    const dominoCrushCountFfi = moverCore.bodies_domino_crush_count()

    // ── Part 3: Cosmetic 3D Instanced Chipped GPU Debris Shards ──
    const particles = await createGpuParticles(device, {
      capacity: 4096,
      maxSpawnsPerFrame: 2048,
      shardCapacity: 4096,
      colorFormat: 'rgba16float',
      reactiveTarget: true,
    })

    const hdrTex = device.createTexture({ size: [W, H], format: 'rgba16float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
    const reactTex = device.createTexture({ size: [W, H], format: REACTIVE_FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
    const clearDepthTex = device.createTexture({ size: [W, H], format: 'depth32float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })
    {
      const e = device.createCommandEncoder()
      e.beginRenderPass({
        colorAttachments: [],
        depthStencilAttachment: { view: clearDepthTex.createView(), depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0.0 },
      }).end()
      device.queue.submit([e.finish()])
    }

    const shardCam = { eye: [0, 12, 42], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.65 }

    // 3A. Test all 6 pre-baked 3D chipped micro-meshes + inherited SurfaceAttr + HDR glints/emissive.
    const shardAttrs = [
      packShardSurfaceAttr(0.78, 0.34, 0.22, 8, 0.88, 0.0, 0.0, true, false),  // Masonry brick
      packShardSurfaceAttr(0.80, 0.92, 0.98, 11, 0.05, 0.12, 0.0, true, true), // Sharp glass
      packShardSurfaceAttr(0.75, 0.78, 0.84, 12, 0.12, 0.95, 0.0, true, false), // Metallic steel strip
      packShardSurfaceAttr(0.62, 0.42, 0.24, 10, 0.72, 0.0, 0.0, true, false), // Wood splinter
      surfaceAttrFromVoxel(7 | (12 << 8)).attr,                                // Concrete chunk
      packShardSurfaceAttr(1.0, 0.65, 0.20, 15, 0.20, 0.1, 3.8, true, false),  // HDR emissive ember/neon
    ]
    const allMeshes = [
      SHARD_MESH_MASONRY, SHARD_MESH_GLASS, SHARD_MESH_STEEL,
      SHARD_MESH_WOOD, SHARD_MESH_CONCRETE, SHARD_MESH_EMBER,
    ]
    particles.setAnchor([0, 0, 0])
    for (let i = 0; i < 6; i++) {
      // Arrange 6 large distinct shards across the viewport in front of camera.
      const sx = -15 + i * 6
      particles.shards.emitShardRaw(sx, 12, 10, 8, 4, 0, 8.0, 2.2, shardAttrs[i], allMeshes[i], 3, 5, 2, (i + 1) * 97)
    }

    // Build two 16x16x1 r32float sunMaps: one fully sunlit (-1e9), one fully shadowed (+1e5).
    const sunLitTex = device.createTexture({ size: [16, 16, 1], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
    const sunShadTex = device.createTexture({ size: [16, 16, 1], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
    const litData = new Float32Array(16 * 16).fill(-1e9)
    const shadData = new Float32Array(16 * 16).fill(1e5)
    device.queue.writeTexture({ texture: sunLitTex }, litData, { bytesPerRow: 16 * 4 }, [16, 16, 1])
    device.queue.writeTexture({ texture: sunShadTex }, shadData, { bytesPerRow: 16 * 4 }, [16, 16, 1])
    const sunLitView = sunLitTex.createView({ dimension: '2d-array', baseArrayLayer: 0, arrayLayerCount: 1 })
    const sunShadView = sunShadTex.createView({ dimension: '2d-array', baseArrayLayer: 0, arrayLayerCount: 1 })

    const makeSunLighting = (sunView, drawn = null) => ({
      sunMap: sunView,
      sunU: [1, 0, 0],
      sunV: [0, 0, 1],
      sunFar: 0,
      sunBase: [0, 0],
      sunScale: 1,
      sunSide: 16,
      sunAroundTexels: 1000,
      sunLayer: 0,
      sunColor: [3.2, 2.9, 2.5],
      drawn,
    })

    // Render sunlit pass
    {
      const enc = device.createCommandEncoder()
      particles.step(enc, {
        dt: 0,
        camera: shardCam,
        viewport: [W, H],
        groundY: 0,
        groundBounce: true,
        sun: [0.0, 0.55, 0.835], // aligned toward camera so specular glints catch facets!
        day: 1,
        sunLighting: makeSunLighting(sunLitView),
      })
      const rp = enc.beginRenderPass({
        colorAttachments: [
          { view: hdrTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
          { view: reactTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
        ],
      })
      particles.draw(rp, { depth: clearDepthTex.createView(), withReactive: true, sunMap: sunLitView })
      rp.end()
      device.queue.submit([enc.finish()])
    }
    const shardIndirect6 = await readU32(particles.shardIndirectBuffer, 5)
    const sunlitHdr = await readRgba16fTex(hdrTex, W, H)
    const movingReact = await readR8Tex(reactTex, W, H)

    let sunlitPixels = 0, sunlitLumaSum = 0, sunlitMaxHdr = 0, shardNan = 0
    for (let i = 0; i < sunlitHdr.length; i += 4) {
      const r = sunlitHdr[i], g = sunlitHdr[i + 1], b = sunlitHdr[i + 2]
      if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) shardNan++
      const mx = Math.max(r, g, b)
      if (mx > sunlitMaxHdr) sunlitMaxHdr = mx
      if (r + g + b > 0.02) {
        sunlitPixels++
        sunlitLumaSum += 0.2126 * r + 0.7152 * g + 0.0722 * b
      }
    }
    let movingReactSum = 0, movingReactPx = 0
    for (let i = 0; i < movingReact.length; i++) {
      if (movingReact[i] > 0) { movingReactSum += movingReact[i] / 255; movingReactPx++ }
    }
    const movingReactAvg = movingReactPx > 0 ? movingReactSum / movingReactPx : 0

    // Render shadowed pass (same exact shards, occluded sunMap -> must be measurably darker!)
    {
      const enc = device.createCommandEncoder()
      particles.step(enc, {
        dt: 0,
        camera: shardCam,
        viewport: [W, H],
        groundY: 0,
        groundBounce: true,
        sun: [0.0, 0.55, 0.835],
        day: 1,
        sunLighting: makeSunLighting(sunShadView),
      })
      const rp = enc.beginRenderPass({
        colorAttachments: [
          { view: hdrTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
          { view: reactTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
        ],
      })
      particles.draw(rp, { depth: clearDepthTex.createView(), withReactive: true, sunMap: sunShadView })
      rp.end()
      device.queue.submit([enc.finish()])
    }
    const shadowedHdr = await readRgba16fTex(hdrTex, W, H)
    let shadowedLumaSum = 0
    for (let i = 0; i < shadowedHdr.length; i += 4) {
      const r = shadowedHdr[i], g = shadowedHdr[i + 1], b = shadowedHdr[i + 2]
      if (r + g + b > 0.02) shadowedLumaSum += 0.2126 * r + 0.7152 * g + 0.0722 * b
    }

    // Verify invalidated/undrawn sun-map tile mask (`drawn = 0`) ignores stale shadow depth (Finding #16).
    {
      const enc = device.createCommandEncoder()
      particles.step(enc, {
        dt: 0,
        camera: shardCam,
        viewport: [W, H],
        groundY: 0,
        groundBounce: true,
        sun: [0.0, 0.55, 0.835],
        day: 1,
        sunLighting: makeSunLighting(sunShadView, new Uint32Array(8)),
      })
      const rp = enc.beginRenderPass({
        colorAttachments: [
          { view: hdrTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
          { view: reactTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
        ],
      })
      particles.draw(rp, { depth: clearDepthTex.createView(), withReactive: true, sunMap: sunShadView })
      rp.end()
      device.queue.submit([enc.finish()])
    }
    const undrawnTileHdr = await readRgba16fTex(hdrTex, W, H)
    let undrawnTileLumaSum = 0
    for (let i = 0; i < undrawnTileHdr.length; i += 4) {
      const r = undrawnTileHdr[i], g = undrawnTileHdr[i + 1], b = undrawnTileHdr[i + 2]
      if (r + g + b > 0.02) undrawnTileLumaSum += 0.2126 * r + 0.7152 * g + 0.0722 * b
    }

    // 3B. Sub-pixel `< 1 px` compute culling check:
    {
      const e = device.createCommandEncoder()
      particles.clear(e)
      device.queue.submit([e.finish()])
    }
    // Emit 32 tiny shards (scale=0.15 cells) at z = -400 (dist = 442 -> pxDiam ~ 0.07 px << 1.0 px).
    for (let i = 0; i < 32; i++) {
      particles.shards.emitShardRaw((i - 16) * 0.5, 12, -400, 0, 0, 0, 6.0, 0.15, shardAttrs[0], SHARD_MESH_MASONRY, 0, 0, 0, i + 1)
    }
    {
      const enc = device.createCommandEncoder()
      particles.step(enc, { dt: 0.016, camera: shardCam, viewport: [W, H], groundBounce: false, minShardPixelSize: 1.0 })
      device.queue.submit([enc.finish()])
    }
    const subpixelIndirect = await readU32(particles.shardIndirectBuffer, 5)

    // 3C. Paged 4^3 L0 occupancy bounce + 5–10 s resting rubble lock + low resting TAA reactive weight:
    {
      const e = device.createCommandEncoder()
      particles.clear(e)
      device.queue.submit([e.finish()])
    }
    // Build a 1x1x1 paged L0 topBuffer pointing to a uniform solid floor sector at y = 0..64 (origin = [-32, -64, -32]).
    const pagedTopBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
    device.queue.writeBuffer(pagedTopBuf, 0, new Uint32Array([0x80000000 | 7, 0, 0, 0])) // uniform CONCRETE sector covering y = -64..0!
    const pagedVoxWorld = {
      poolBuffer: poolBuf,
      topBuffer: pagedTopBuf,
      origin: [-32, -64, -32],
      wrap: [0, 0, 0],
      grid: [1, 1, 1],
      slots: 1,
      paged: true,
    }
    // Drop a brick shard from y = 3.0 down onto the paged L0 concrete floor (y = 0) with groundBounce=FALSE
    // so ONLY paged L0 occupancy can catch and settle it!
    particles.shards.emitShardRaw(0, 3.0, 10, 0, -24, 0, 7.5, 1.8, shardAttrs[0], SHARD_MESH_MASONRY, 4, 2, 3, 42)
    // Simulate 1.2 seconds (72 steps @ 60 Hz) so it bounces on paged L0 and locks into resting rubble.
    for (let s = 0; s < 72; s++) {
      const enc = device.createCommandEncoder()
      particles.step(enc, {
        dt: 1 / 60,
        camera: shardCam,
        viewport: [W, H],
        groundBounce: false,
        voxelWorld: pagedVoxWorld,
        sun: [0.0, 0.55, 0.835],
        day: 1,
      })
      device.queue.submit([enc.finish()])
    }
    const restingShardF32 = await readF32(particles.shards.shardBuffer, 16)
    const restingShardU32 = new Uint32Array(restingShardF32.buffer)
    const restingY = restingShardF32[1]
    const restingSpeed = Math.hypot(restingShardF32[4], restingShardF32[5], restingShardF32[6])
    const restingFlag = (restingShardU32[15] >>> 16) & 1

    // 3C-2. On a hill (#2590). The level plane is as high as the ground under the player; these shards are further down the
    // street, where the ground is 9 cells lower. The picture is drawn at half size in the corner of its depth texture, whose
    // other pixels hold something close by. And one lies on a car's roof, drawn and no voxel, until the car drives off.
    const roofDepthTex = device.createTexture({ size: [W, H], format: 'depth32float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })
    const half = [W / 2, H / 2]
    const downCam = { eye: [0, 26, 42], forward: [0, -0.6, -0.8], right: [1, 0, 0], up: [0, 0.8, -0.6], tanHalf: 0.65 }
    const roofMod = device.createShaderModule({ code: `
      struct R { roofY: f32, pad: vec3f }
      @group(0) @binding(0) var<uniform> r: R;
      @vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { return vec4f(vec2f(f32((i << 1u) & 2u), f32(i & 2u)) * 2.0 - 1.0, 0.0, 1.0); }
      @fragment fn fs(@builtin(position) at: vec4f) -> @builtin(frag_depth) f32 {
        if (at.x >= ${W / 2}.0 || at.y >= ${H / 2}.0) { return ${NEAR} / 24.0; }
        let ndc = vec2f(at.x / ${W / 2}.0 * 2.0 - 1.0, 1.0 - at.y / ${H / 2}.0 * 2.0);
        let ray = vec3f(0.0, -0.6, -0.8) + vec3f(1.0, 0.0, 0.0) * (ndc.x * 0.65 * ${W / H}) + vec3f(0.0, 0.8, -0.6) * (ndc.y * 0.65);
        let t = (r.roofY - 26.0) / min(ray.y, -1e-4);
        return ${NEAR} / max(t, ${NEAR}.0);
      }` })
    const roofPipe = await device.createRenderPipelineAsync({ layout: 'auto', vertex: { module: roofMod }, fragment: { module: roofMod, targets: [] }, depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'always' } })
    const roofU = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const roofBG = device.createBindGroup({ layout: roofPipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: roofU } }] })
    const drawRoof = (y) => {
      device.queue.writeBuffer(roofU, 0, new Float32Array([y]))
      const e = device.createCommandEncoder()
      const p = e.beginRenderPass({ colorAttachments: [], depthStencilAttachment: { view: roofDepthTex.createView(), depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0 } })
      p.setPipeline(roofPipe); p.setBindGroup(0, roofBG); p.draw(3); p.end()
      device.queue.submit([e.finish()])
    }
    const fall = (steps) => {
      for (let s = 0; s < steps; s++) {
        const enc = device.createCommandEncoder()
        particles.step(enc, { dt: 1 / 60, camera: downCam, viewport: half, groundY: 9, groundBounce: true, collisionDepth: roofDepthTex.createView(), screenBounce: true, voxelWorld: pagedVoxWorld, sun: [0, 1, 0], day: 1 })
        device.queue.submit([enc.finish()])
      }
    }
    const HILL = 40
    const heights = async () => { const f = await readF32(particles.shards.shardBuffer, HILL * 16), u = new Uint32Array(f.buffer); return Array.from({ length: HILL }, (_, i) => ({ y: f[i * 16 + 1], rests: (u[i * 16 + 15] >>> 16) & 1, still: Math.hypot(f[i * 16 + 4], f[i * 16 + 5], f[i * 16 + 6]) < 0.01 })) }
    const dropAll = () => {
      const e = device.createCommandEncoder(); particles.clear(e); device.queue.submit([e.finish()])
      for (let i = 0; i < HILL; i++) particles.shards.emitShardRaw((i % 8) * 2 - 7, 14 + (i >> 3), 14 - (i >> 3) * 2, 0, -5, 0, 9, 1.1, shardAttrs[0], SHARD_MESH_MASONRY, 4, 2, 3, i + 1)
    }
    drawRoof(-40) // (nothing over the ground)
    dropAll(); fall(120)
    const onHill = await heights()
    drawRoof(6)
    dropAll(); fall(120)
    const onRoof = await heights()
    drawRoof(-40)
    fall(90)
    const roofGone = await heights()
    // And the ground itself goes: every shard that lay on it falls.
    device.queue.writeBuffer(pagedTopBuf, 0, new Uint32Array([0x80000000]))
    fall(20)
    const groundGone = await heights()
    device.queue.writeBuffer(pagedTopBuf, 0, new Uint32Array([0x80000000 | 7]))
    roofDepthTex.destroy(); roofU.destroy()

    // 3C-3. By night a lamp lights them (#2590: they lay pitch black on a lamp-lit pavement).
    const lampBuf = device.createBuffer({ size: LIGHTS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    {
      const lamp = new Float32Array(LIGHTS_BYTES / 4), lampU = new Uint32Array(lamp.buffer)
      lamp.set([-64, -64, 1 / 16, 0], 0) // grid origin, 1 / cell
      lampU.set([1, 2, 0, 0], 4)
      lampU.fill(1, 8, 8 + 128) // (lamp 0 in every cell: harmless bits beside it name no lamp that reaches)
      lamp.set([0, 40, 20, 1 / (120 * 120), 0, -1, 0, -2, 14, 11, 7, 1, 1 / 900, 0, 0, 0], 8 + 128)
      device.queue.writeBuffer(lampBuf, 0, lamp)
    }
    const nightLit = async (localLights, nightFill, attr = shardAttrs[4]) => {
      const enc = device.createCommandEncoder()
      particles.clear(enc)
      device.queue.submit([enc.finish()])
      for (let i = 0; i < 6; i++) particles.shards.emitShardRaw(-10 + i * 4, 12, 10, 0, 0, 0, 8, 2, attr, SHARD_MESH_CONCRETE, 0, 0, 0, (i + 1) * 97)
      const night = device.createCommandEncoder()
      particles.step(night, { dt: 0, camera: shardCam, viewport: [W, H], groundBounce: false, sun: [0, 1, 0], day: 0, nightFill, sunLighting: { ...makeSunLighting(sunShadView), sunColor: [0, 0, 0] } })
      const rp = night.beginRenderPass({ colorAttachments: [{ view: hdrTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }, { view: reactTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] })
      particles.draw(rp, { depth: clearDepthTex.createView(), withReactive: true, sunMap: sunShadView, skySh: noSky, localLights })
      rp.end()
      device.queue.submit([night.finish()])
      const px = await readRgba16fTex(hdrTex, W, H)
      let sum = 0, n = 0, peak = 0
      for (let i = 0; i < px.length; i += 4) if (px[i + 3] > 0.5) { sum += 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]; n++; peak = Math.max(peak, px[i], px[i + 1], px[i + 2]) }
      return { luma: n ? sum / n : NaN, peak: n ? peak : NaN }
    }
    const nightLuma = async (localLights, nightFill) => (await nightLit(localLights, nightFill)).luma
    const noSky = device.createBuffer({ size: 144, usage: GPUBufferUsage.STORAGE })
    const nightBare = await nightLuma(null, null), nightFilled = await nightLuma(null, [0.08, 0.118, 0.21]), nightLamp = await nightLuma(lampBuf, null)
    // Before a lit shop on Clay St a face takes three times what makes a white one white: brick is still no lamp there.
    const near = 1 - ((28 * 28 + 10 * 10) / (120 * 120)) ** 2, shop = 3 * (1 + (28 * 28 + 10 * 10) / 900) / (near * near)
    device.queue.writeBuffer(lampBuf, (8 + 128 + 8) * 4, new Float32Array([shop, shop, shop]))
    const nightBrick = (await nightLit(lampBuf, [0.08, 0.118, 0.21], packShardSurfaceAttr(0.72, 0.34, 0.23, 8, 0.88, 0, 0))).peak
    lampBuf.destroy(); noSky.destroy()
    {
      const e = device.createCommandEncoder()
      particles.clear(e)
      device.queue.submit([e.finish()])
    }
    particles.shards.emitShardRaw(0, 3.0, 10, 0, -24, 0, 7.5, 1.8, shardAttrs[0], SHARD_MESH_MASONRY, 4, 2, 3, 42)
    for (let s = 0; s < 72; s++) {
      const enc = device.createCommandEncoder()
      particles.step(enc, { dt: 1 / 60, camera: shardCam, viewport: [W, H], groundBounce: false, voxelWorld: pagedVoxWorld, sun: [0.0, 0.55, 0.835], day: 1 })
      device.queue.submit([enc.finish()])
    }

    // Render resting shard to verify low continuous TAA reactive weight vs fast moving shards.
    {
      const enc = device.createCommandEncoder()
      const rp = enc.beginRenderPass({
        colorAttachments: [
          { view: hdrTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
          { view: reactTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
        ],
      })
      particles.draw(rp, { depth: clearDepthTex.createView(), withReactive: true, sunMap: sunLitView })
      rp.end()
      device.queue.submit([enc.finish()])
    }
    const restReact = await readR8Tex(reactTex, W, H)
    let restReactSum = 0, restReactPx = 0
    for (let i = 0; i < restReact.length; i++) {
      if (restReact[i] > 0) { restReactSum += restReact[i] / 255; restReactPx++ }
    }
    const restReactAvg = restReactPx > 0 ? restReactSum / restReactPx : 0

    // 3D. Measure GPU budget via `pace()` on a realistic 2,000-shard burst + paired HDR sparks!
    {
      const e = device.createCommandEncoder()
      particles.clear(e)
      device.queue.submit([e.finish()])
    }
    const burstTotal = particles.emitShardBurst({
      center: [0, 14, 12],
      radius: 10,
      count: 2000,
      material: 'mixed',
      minLife: 6.0,
      maxLife: 9.0,
    }, 240)
    // Warm one step so spawns land in storage buffer.
    {
      const e = device.createCommandEncoder()
      particles.step(e, {
        dt: 1 / 60,
        camera: shardCam,
        viewport: [W, H],
        groundY: 0,
        groundBounce: true,
        collisionDepth: clearDepthTex.createView(),
        screenBounce: true,
        voxelWorld: pagedVoxWorld,
        sunLighting: makeSunLighting(sunLitView),
      })
      device.queue.submit([e.finish()])
    }
    const burstIndirect = await readU32(particles.shardIndirectBuffer, 5)
    const burstSparkIndirect = await readU32(particles.indirectBuffer, 4)

    const perfTarget = { texture: hdrTex, color: hdrTex.createView(), depth: clearDepthTex.createView(), size: [W, H] }
    const paced = await pace(gpu, perfTarget, (enc) => {
      particles.step(enc, {
        dt: 1 / 120,
        camera: shardCam,
        viewport: [W, H],
        groundY: 0,
        groundBounce: true,
        collisionDepth: clearDepthTex.createView(),
        screenBounce: true,
        voxelWorld: pagedVoxWorld,
        sunLighting: makeSunLighting(sunLitView),
      })
      const rp = enc.beginRenderPass({
        colorAttachments: [
          { view: hdrTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
          { view: reactTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
        ],
      })
      particles.draw(rp, { depth: clearDepthTex.createView(), withReactive: true, sunMap: sunLitView })
      rp.end()
    }, 60)

    // Clean teardown check
    particles.destroy()
    sbvRenderer.destroy()
    sunMaps.destroy()
    globalsBuf.destroy()
    looksBuf.destroy()
    localLightsBuf.destroy()
    poolBuf.destroy()
    pagedTopBuf.destroy()
    sbvColorTex.destroy()
    sbvDepthTex.destroy()
    sbvVelTex.destroy()
    hdrTex.destroy()
    reactTex.destroy()
    clearDepthTex.destroy()
    sunLitTex.destroy()
    sunShadTex.destroy()

    const gpuError = await device.popErrorScope()
    return {
      gpuError: gpuError?.message ?? null,
      phase4bTo4a: {
        pagedOpened,
        floorSolid,
        handle,
        bodyId,
        sbvCount,
        expectedPoolRoot: encoded.poolRoot,
        descPoolRoot,
        renderedSbv,
        sbvLitPixels,
        centerHoleClear,
        sbvNan,
        sunTilesStamped,
        settledStep,
        stampWordsLen,
        batchId,
        retryWordsLen,
        retryBatchId,
        batch2WordsLen,
        batch2Id,
        settledOnFloor,
        navDupPlainEdits,
        navBatchedWords,
        serialDelta,
        ackResult,
        redrainLen,
        stampedResult,
        revBefore,
        revAfter,
        ackBefore,
        ackAfter,
        activeAfterSettle,
      },
      ffi4c: { breakawayId, dominoCrushCountFfi },
      shards: {
        meshCount: SHARD_MESH_COUNT,
        indexCount: shardIndirect6[0],
        visible6: shardIndirect6[1],
        sunlitPixels,
        sunlitLumaSum,
        shadowedLumaSum,
        undrawnTileLumaSum,
        sunlitMaxHdr,
        shardNan,
        movingReactAvg,
        restReactAvg,
        subpixelVisible: subpixelIndirect[1],
        restingY,
        restingSpeed,
        restingFlag,
        onHill, onRoof, roofGone, groundGone, nightBare, nightFilled, nightLamp, nightBrick,
        burstTotal,
        burstVisibleShards: burstIndirect[1],
        burstVisibleSparks: burstSparkIndirect[1],
        pacedMs: paced.ms,
      },
    }
  })

  check(!result.gpuError, `Zero WebGPU validation errors (got: ${result.gpuError})`)

  const p = result.phase4bTo4a
  check(
    p.pagedOpened === 1 && p.floorSolid && p.handle > 0 && p.bodyId > 0 && p.sbvCount === 1
      && p.descPoolRoot === p.expectedPoolRoot && p.descPoolRoot > 0 && (p.descPoolRoot & 0x80000000) === 0
      && p.renderedSbv && p.sbvLitPixels > 100 && p.centerHoleClear && p.sbvNan === 0,
    `4B -> 4A end-to-end hollow paged DynamicSbvDesc render (${JSON.stringify({ poolRoot: p.descPoolRoot, litPx: p.sbvLitPixels, holeClear: p.centerHoleClear, nan: p.sbvNan, sunTiles: p.sunTilesStamped })})`,
  )
  check(
    p.sunTilesStamped >= 1,
    `4B -> 4A moving Dynamic SBV sun shadows stamped into SunMaps (tiles=${p.sunTilesStamped})`,
  )
  check(
    p.settledStep >= 0 && p.settledOnFloor && p.stampWordsLen > 2 && p.batchId > 0
      && p.retryWordsLen === p.stampWordsLen && p.retryBatchId === p.batchId
      && p.batch2Id > p.batchId && p.batch2WordsLen > 2
      && p.serialDelta >= 1 && p.ackResult === 1 && p.redrainLen === 0
      && p.navDupPlainEdits === 0 && p.navBatchedWords > 2
      && p.stampedResult >= 0 && p.revAfter > p.revBefore && p.ackAfter === p.ackBefore + 1 && p.activeAfterSettle === 0,
    `Cross-instance moverCore -> pagedCore frozen-batch + nav-reset + floor-settle lockstep (${JSON.stringify({ settledStep: p.settledStep, onFloor: p.settledOnFloor, b1: [p.batchId, p.stampWordsLen], b2: [p.batch2Id, p.batch2WordsLen], navDup: p.navDupPlainEdits, redrainLen: p.redrainLen, rev: `${p.revBefore}->${p.revAfter}` })})`,
  )
  check(
    result.ffi4c.breakawayId > 0 && result.ffi4c.dominoCrushCountFfi === 0,
    `Phase 4C Wasm FFI exports active (breakawayId=${result.ffi4c.breakawayId}, dominoCrushes=${result.ffi4c.dominoCrushCountFfi})`,
  )

  const s = result.shards
  check(
    s.meshCount === 6 && s.indexCount === 60 && s.visible6 === 6 && s.sunlitPixels > 150 && s.shardNan === 0,
    `6 pre-baked 20-tri chipped micro-meshes render in one drawIndexedIndirect call (indexCount=${s.indexCount}, vis=${s.visible6}, px=${s.sunlitPixels}, nan=${s.shardNan})`,
  )
  check(
    s.sunlitMaxHdr > 1.2,
    `3D chipped shards produce HDR emissive/sun-glint highlights > 1.2 (maxHdr=${s.sunlitMaxHdr.toFixed(2)})`,
  )
  check(
    s.shadowedLumaSum < s.sunlitLumaSum * 0.85 && s.undrawnTileLumaSum > s.sunlitLumaSum * 0.95,
    `Vertex-stage sunMap shadow sampling darkens occluded shards and respects drawn-tile mask (sunlit=${s.sunlitLumaSum.toFixed(1)}, shadowed=${s.shadowedLumaSum.toFixed(1)}, undrawn=${s.undrawnTileLumaSum.toFixed(1)})`,
  )
  check(
    s.subpixelVisible === 0,
    `Compute sub-pixel culling rejects < 1 px distant shards (visible=${s.subpixelVisible})`,
  )
  check(
    s.restingFlag === 1 && s.restingY >= -0.5 && s.restingY <= 3.0 && s.restingSpeed < 0.01,
    `Paged 4^3 L0 occupancy bounce settles shard into resting rubble (restFlag=${s.restingFlag}, y=${s.restingY.toFixed(2)}, speed=${s.restingSpeed.toFixed(3)})`,
  )
  const lows = (l) => `${Math.min(...l.map((x) => x.y)).toFixed(1)} to ${Math.max(...l.map((x) => x.y)).toFixed(1)}`
  check(
    s.onHill.every((x) => x.rests && x.y > -0.6 && x.y < 1.5),
    `Shards down a hill lie on the ground there, not on the level of the player's (9 cells up): y ${lows(s.onHill)}, ${s.onHill.filter((x) => x.rests).length} of ${s.onHill.length} at rest`,
  )
  check(
    s.onRoof.filter((x) => x.y > 4.5 && x.y < 9 && x.still).length >= s.onRoof.length * 0.9,
    `On a car's roof they keep still (y ${lows(s.onRoof)}, ${s.onRoof.filter((x) => x.still).length} of ${s.onRoof.length} still)`,
  )
  check(s.roofGone.every((x) => x.rests && x.y < 1.5), `And fall to the ground when it drives off (y ${lows(s.roofGone)})`)
  check(s.groundGone.every((x) => !x.rests && x.y < -1), `And fall on when the ground is blown away (y ${lows(s.groundGone)})`)
  check(
    s.nightLamp > 0.02 && s.nightLamp > s.nightBare * 4 && s.nightFilled > s.nightBare * 1.5,
    `At night the street's lamps and the night fill light them (bare=${s.nightBare.toFixed(4)}, fill=${s.nightFilled.toFixed(4)}, lamp=${s.nightLamp.toFixed(4)})`,
  )
  check(
    s.nightBrick > 0.2 && s.nightBrick < BLOOM_NIGHT_OVER - BLOOM_MATTE_KNEE,
    `A piece of brick before a lit shop is lit and does not glow (brightest ${s.nightBrick.toFixed(3)}, the night's bloom sets in at ${(BLOOM_NIGHT_OVER - BLOOM_MATTE_KNEE).toFixed(2)})`,
  )
  check(
    s.movingReactAvg > s.restReactAvg * 1.4 && s.restReactAvg > 0.02 && s.movingReactAvg <= 0.96,
    `Continuous TAA reactive weight scales cleanly (moving=${s.movingReactAvg.toFixed(3)} vs resting=${s.restReactAvg.toFixed(3)})`,
  )
  check(
    s.burstTotal === 2240 && s.burstVisibleShards > 500 && s.burstVisibleSparks > 50,
    `2,000-shard burst pairs 3D chipped shards with velocity-stretched HDR sparks (shardsVis=${s.burstVisibleShards}, sparksVis=${s.burstVisibleSparks})`,
  )
  console.log(`  perf  2,000 3D chipped shards + 240 HDR sparks (compute + drawIndexedIndirect + reactive): ${s.pacedMs.toFixed(3)} ms/frame`)
  check(
    s.pacedMs <= 1.5,
    `3D chipped debris shards GPU frame time bounded (measured=${s.pacedMs.toFixed(3)} ms)`,
  )
  await page.close()
} catch (e) {
  failures.push(e?.stack || String(e))
}
await finish('phase4c-gpu')
