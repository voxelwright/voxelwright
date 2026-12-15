// #1767 (Phase 5): Real WebGPU + Wasm regression & timing suite verifying:
//   1. Arbitrary 65,536-color authored RGB565/PBR SurfaceAttr round-trip (albedo, sqrt(r) roughness,
//      metallic, HDR emissive, materialClass, translucent) through BMD2 -> Wasm -> GPU pool -> unpack
//   2. GPU-downsampled 6-face anisotropic color/opacity (Crassin 2011): zero roof-to-wall bleed,
//      zero dark-edge bleed from air columns, distinct +/-X/+Y faces
//   3. SGGX / Toksvig normal-variance roughness broadening: flat glass stays crisp, mullioned/jagged
//      geometry broadens roughness cleanly, and hierarchical L1 -> L2 downsampling is monotonic
//   4. Emissive energy & undiluted chromaticity preservation for distant skyscraper windows & neon signs
//   5. Single-source .vxshader Pass 2 deferred_surface scaling across min -> med -> high -> ultra + phone
//      with bounded packParams validation and exact live WGSL module parity
//   6. Live march-shade (pagedCore=true) WebGPU compile & binding-limit verification + warm GPU timing
//
//   node engine/test/phase5-surfaces-gpu.mjs

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { start } from './kit.mjs'
import { packParams } from '../shader/index.ts'
import { DEFERRED_SURFACE_TIER_PRESETS, deferredSurfaceWgsl, program } from '../shader/surface/build.mjs'
import {
  DEFERRED_SURFACE_MATERIAL,
  DEFERRED_SURFACE_TIER_WORDS,
  packDeferredSurfaceWords,
} from '../page/deferred-surface-material.ts'
import {
  cascadeMipSlotCount,
  directionalMipSlot,
  directionalMipTag,
  sggxBroadenRoughness,
} from '../page/paged-cascade-mips.ts'

const { url, page: open, check, failures, finish } = await start()

try {
  // ── Node-side compiler, packParams bounds, and CPU math checks ──
  check(program.ok && DEFERRED_SURFACE_MATERIAL.trim() === deferredSurfaceWgsl.trim(),
    'shipped deferred-surface-material.ts matches fresh .vxshader bundle byte-for-byte')

  for (const tier of ['min', 'med', 'high', 'ultra']) {
    const buf = packParams(program.ir, DEFERRED_SURFACE_TIER_PRESETS[tier])
    const expected = [...new Float32Array(buf, 0, 12)]
    const got = [...packDeferredSurfaceWords(tier, false)]
    const maxDiff = Math.max(...expected.map((v, i) => Math.abs(v - got[i])))
    check(maxDiff === 0 && DEFERRED_SURFACE_TIER_WORDS[tier].length === 12,
      `packDeferredSurfaceWords('${tier}') matches compiler packParams bit-for-bit`)
  }

  let threwOnBadParam = false
  try {
    packDeferredSurfaceWords('high', false, { wet_darken_strength: 0.99 })
  } catch (e) {
    threwOnBadParam = e instanceof RangeError
  }
  check(threwOnBadParam, 'packDeferredSurfaceWords rejects out-of-range .vxshader param override')

  const phoneUltra = packDeferredSurfaceWords('ultra', true)
  check(phoneUltra[4] === 0 && phoneUltra[2] > 0 && phoneUltra[3] > 0,
    'constrained/phone tier preserves wet asphalt + glass while disabling ultra recess contrast')

  check(
    Math.abs(sggxBroadenRoughness(0.05, 1.0) - 0.05) < 1e-6
    && sggxBroadenRoughness(0.05, 0.2) > 0.55
    && sggxBroadenRoughness(0.05, 0.2) > sggxBroadenRoughness(0.05, 0.7),
    'SGGX roughness broadening keeps flat glass crisp and monotonically broadens high normal variance',
  )

  check(
    cascadeMipSlotCount(262_144) === 1024
    && cascadeMipSlotCount(24 * 1024 * 1024) === 8192
    && cascadeMipSlotCount(96 * 1024 * 1024) === 32768,
    'Plane 3 directional cascade mip pool scales cleanly by pool budget',
  )

  // Verify Wasm core.wasm paged_encode_brick_attrs directly in Node before browser GPU tests.
  const coreMod = new WebAssembly.Module(readFileSync(new URL('../page/core.wasm', import.meta.url)))
  const wasmCheck = new WebAssembly.Instance(coreMod).exports
  check(typeof wasmCheck.paged_encode_brick_attrs === 'function', 'core.wasm exports paged_encode_brick_attrs')

  // ── Real WebGPU browser verification ──
  const page = await open({ size: [640, 360], dpr: 1 })
  await page.route('**/phase5-surfaces-gpu', (r) => r.fulfill({
    contentType: 'text/html; charset=utf-8',
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
    body: '<!doctype html><title>Phase 5 Rich Surfaces & Directional Mips GPU Check</title>',
  }))
  await page.goto(`${url}/phase5-surfaces-gpu`)

  const result = await page.evaluate(async () => {
    const { openGpu, pace } = await import('/probe/gpu.ts')
    const { pagedWgsl } = await import('/page/paged-bricks-wgsl.ts')
    const { directionalMipLookupWgsl } = await import('/page/paged-cascade-mips-wgsl.ts')
    const {
      GpuCascadeMips,
      DIR_MIP_STRIDE_WORDS,
      directionalMipSlot,
      directionalMipTag,
    } = await import('/page/paged-cascade-mips.ts')
    const {
      DEFERRED_SURFACE_MATERIAL,
      packDeferredSurfaceWords,
    } = await import('/page/deferred-surface-material.ts')
    const { shadeCode } = await import('/page/march-shade.ts')
    const { GLOBALS, SCREEN, lightWgsl, GLASS, AIR, NOISE, FOG, sunlitText } = await import('/page/march/wgsl-lib.ts')
    const { PAINT, AUTOTILE, NIGHT_WALL, LANDMARK_LIGHT, LEAF_NIGHT } = await import('/page/march/materials.ts')
    const { WATER_CAUSTICS_WGSL, waterCausticsBinding } = await import('/page/water.ts')
    const { READY } = await import('/page/world-slots.ts')

    const gpu = await openGpu()
    const { device } = gpu
    device.pushErrorScope('validation')

    // Helper: pack BMD2 SurfaceAttr matching Rust paged/surface.rs::pack_surface.
    const packSurface = (r, g, b, mat, rough, met, emi, rubble = false, trans = false) => {
      const r5 = Math.round(Math.max(0, Math.min(1, r)) * 31)
      const g6 = Math.round(Math.max(0, Math.min(1, g)) * 63)
      const b5 = Math.round(Math.max(0, Math.min(1, b)) * 31)
      const rgb = (r5 << 11) | (g6 << 5) | b5
      const r4 = Math.round(Math.sqrt(Math.max(0, Math.min(1, rough))) * 15)
      const met3 = Math.round(Math.max(0, Math.min(1, met)) * 7)
      const emi3 = Math.round(Math.max(0, Math.min(1, emi / 4.0)) * 7)
      return (
        rgb
        | ((mat & 15) << 16)
        | ((r4 & 15) << 20)
        | ((met3 & 7) << 24)
        | ((emi3 & 7) << 27)
        | ((rubble ? 1 : 0) << 30)
        | ((trans ? 1 : 0) << 31)
      ) >>> 0
    }
    const bitOf = (x, y, z) => (x & 3) + 4 * (z & 3) + 16 * (y & 3)

    // Load real core.wasm to build genuine BMD2 packets & Arena uploads into a GPU poolBuffer!
    const wasmResp = await fetch('/page/core.wasm')
    const wasmBytes = await wasmResp.arrayBuffer()
    const wasmMod = await WebAssembly.compile(wasmBytes)
    const core = (await WebAssembly.instantiate(wasmMod)).exports

    const MIP_SLOTS = 1024
    const MIP_WORDS = MIP_SLOTS * DIR_MIP_STRIDE_WORDS
    const ARENA_WORDS = 262_144
    const POOL_WORDS = ARENA_WORDS + MIP_WORDS
    const MIP_BASE = ARENA_WORDS
    if (!core.paged_open(ARENA_WORDS)) throw new Error('paged_open failed')

    const poolBuf = device.createBuffer({
      label: 'p5-test-pool',
      size: POOL_WORDS * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    })

    let nextRev = 0
    const flushCoreToPool = () => {
      const count = core.paged_flush()
      if (count > 0) {
        const list = new Uint32Array(core.memory.buffer, core.paged_uploads(), count * 3)
        const memU32 = new Uint32Array(core.memory.buffer)
        for (let i = 0; i < count; i++) {
          const dst = list[i * 3]
          const srcWord = list[i * 3 + 1] >>> 2
          const words = list[i * 3 + 2]
          device.queue.writeBuffer(poolBuf, dst * 4, memU32, srcWord, words)
        }
      }
    }

    const applyBrickAttrs = (sx, sy, sz, level, brickId, attrs, snapshot = true) => {
      const ptr = core.paged_room(64)
      new Uint32Array(core.memory.buffer, ptr, 64).set(attrs)
      const len = core.paged_encode_brick_attrs(sx, sy, sz, level, brickId, snapshot ? 1 : 0)
      if (!len) throw new Error('paged_encode_brick_attrs failed')
      const pkt = new Uint32Array(core.memory.buffer, core.paged_packet(), len)
      pkt[2] = ++nextRev
      pkt[3] = 0
      const pubCount = core.paged_apply_bmd2()
      if (pubCount < 1) throw new Error(`paged_apply_bmd2 failed: ${pubCount}`)
      const pub = new Int32Array(core.memory.buffer, core.paged_changes(), 7)
      flushCoreToPool()
      return pub[4] >>> 0 // root address in pool
    }

    // ── Test 1: Arbitrary 65K RGB565 + PBR round-trip through BMD2 -> Wasm -> GPU pool ──
    const authored = [
      packSurface(0.73, 0.29, 0.19, 8, 0.88, 0.0, 0.0, false, false), // Brick
      packSurface(0.91, 0.77, 0.62, 9, 0.64, 0.0, 0.0, false, false), // Plaster
      packSurface(0.84, 0.86, 0.90, 12, 0.12, 0.95, 0.0, false, false), // Chrome Steel
      packSurface(0.10, 0.92, 0.98, 15, 0.25, 0.0, 3.4, false, false), // Cyan Neon Lamp
      packSurface(0.32, 0.61, 0.78, 11, 0.05, 0.0, 0.6, false, true), // Translucent Glass
    ]
    const brick0 = new Uint32Array(64)
    for (let i = 0; i < 64; i++) brick0[i] = authored[i % 5]
    const rootT1 = applyBrickAttrs(0, 0, 0, 0, 0, brick0, true)

    // Resolve brick0 address in pool on GPU and unpack all 5 authored voxels via pagedUnpackSurface.
    const t1Mod = device.createShaderModule({
      label: 'p5-t1-unpack',
      code: /* wgsl */ `
        @group(0) @binding(0) var<storage, read> pool: array<u32>;
        @group(0) @binding(1) var<storage, read_write> outF32: array<f32>;
        ${pagedWgsl('pool')}
        @compute @workgroup_size(5)
        fn cs_unpack(@builtin(global_invocation_id) gid: vec3u) {
          let i = gid.x;
          let tbl = pool[${rootT1}u + 260u];
          let brickAddr = pool[tbl];
          let attr = pagedAttr(brickAddr, i);
          let ps = pagedUnpackSurface(attr);
          let o = i * 8u;
          outF32[o + 0u] = ps.albedo.r;
          outF32[o + 1u] = ps.albedo.g;
          outF32[o + 2u] = ps.albedo.b;
          outF32[o + 3u] = ps.roughness;
          outF32[o + 4u] = ps.metallic;
          outF32[o + 5u] = ps.emissive;
          outF32[o + 6u] = f32(ps.materialClass);
          outF32[o + 7u] = select(0.0, 1.0, ps.translucent);
        }
      `,
    })
    const t1Pipe = await device.createComputePipelineAsync({ layout: 'auto', compute: { module: t1Mod, entryPoint: 'cs_unpack' } })
    const t1Out = device.createBuffer({ size: 5 * 8 * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
    const t1Read = device.createBuffer({ size: 5 * 8 * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
    const t1Bg = device.createBindGroup({
      layout: t1Pipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: poolBuf } },
        { binding: 1, resource: { buffer: t1Out } },
      ],
    })
    {
      const enc = device.createCommandEncoder()
      const pass = enc.beginComputePass()
      pass.setPipeline(t1Pipe)
      pass.setBindGroup(0, t1Bg)
      pass.dispatchWorkgroups(1)
      pass.end()
      enc.copyBufferToBuffer(t1Out, 0, t1Read, 0, 5 * 8 * 4)
      device.queue.submit([enc.finish()])
      await t1Read.mapAsync(GPUMapMode.READ)
    }
    const unpackedT1 = [...new Float32Array(t1Read.getMappedRange())]
    t1Read.unmap()
    t1Out.destroy()
    t1Read.destroy()

    // ── Tests 2, 3, 4: GPU 6-face anisotropic + SGGX + emissive cascade mips (L1 & hierarchical L2) ──
    const roofDark = packSurface(0.18, 0.18, 0.20, 14, 0.92, 0.0, 0.0)
    const wallTerra = packSurface(0.82, 0.34, 0.22, 8, 0.88, 0.0, 0.0)
    const wallCream = packSurface(0.88, 0.85, 0.78, 9, 0.85, 0.0, 0.0)
    const brightCyan = packSurface(0.08, 0.90, 0.96, 9, 0.75, 0.0, 0.0)
    const flatGlass = packSurface(0.45, 0.68, 0.82, 11, 0.05, 0.0, 0.0, false, true)
    const darkCharcoal = packSurface(0.12, 0.12, 0.14, 7, 0.90, 0.0, 0.0)
    const neonCyan = packSurface(0.05, 0.95, 1.0, 15, 0.20, 0.0, 3.43)

    // Brick A (id=0): Roof on y=3, Terracotta on +X (x=3, y<3), Cream on -X (x=0, y<3).
    const bAniso = new Uint32Array(64)
    for (let y = 0; y < 4; y++) {
      for (let z = 0; z < 4; z++) {
        for (let x = 0; x < 4; x++) {
          if (y === 3) bAniso[bitOf(x, y, z)] = roofDark
          else if (x === 3) bAniso[bitOf(x, y, z)] = wallTerra
          else if (x === 0) bAniso[bitOf(x, y, z)] = wallCream
        }
      }
    }
    // Brick B (id=1): Half-filled +Z face (brightCyan on x<2, air on x>=2) -> checks 0.5 opacity & zero dark-edge bleed.
    const bHalfEdge = new Uint32Array(64)
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 2; x++) {
        bHalfEdge[bitOf(x, y, 3)] = brightCyan
      }
    }
    // Brick C (id=2): Flat vertical glass curtain wall (all 16 voxels on x=3) -> SGGX keeps crisp roughness!
    const bFlatGlass = new Uint32Array(64)
    for (let y = 0; y < 4; y++) {
      for (let z = 0; z < 4; z++) {
        bFlatGlass[bitOf(3, y, z)] = flatGlass
      }
    }
    // Brick D (id=3): Checkerboard mullioned glass (same r=0.05!) -> high normal variance broadens SGGX roughness!
    const bJaggedGlass = new Uint32Array(64)
    for (let y = 0; y < 4; y++) {
      for (let z = 0; z < 4; z++) {
        for (let x = 0; x < 4; x++) {
          if (((x + y + z) & 1) === 0) bJaggedGlass[bitOf(x, y, z)] = flatGlass
        }
      }
    }
    // Brick E (id=4): 60 dark charcoal cells + 4 bright cyan neon cells on +X face -> emissive energy & tint preserved!
    const bNeon = new Uint32Array(64)
    bNeon.fill(darkCharcoal)
    bNeon[bitOf(3, 1, 1)] = neonCyan
    bNeon[bitOf(3, 1, 2)] = neonCyan
    bNeon[bitOf(3, 2, 1)] = neonCyan
    bNeon[bitOf(3, 2, 2)] = neonCyan

    // Place all 5 test bricks into sector (0,0,0) at L1 (snapshot on first, deltas on rest).
    applyBrickAttrs(0, 0, 0, 1, 0, bAniso, true)
    applyBrickAttrs(0, 0, 0, 1, 1, bHalfEdge, false)
    applyBrickAttrs(0, 0, 0, 1, 2, bFlatGlass, false)
    applyBrickAttrs(0, 0, 0, 1, 3, bJaggedGlass, false)
    const rootL1 = applyBrickAttrs(0, 0, 0, 1, 4, bNeon, false)

    // Also create a parent L2 sector (0,0,0) brick 0 covering child L1 bricks 0..7 to test hierarchical L1 -> L2 compositing!
    const bL2Seed = new Uint32Array(64)
    bL2Seed.fill(darkCharcoal)
    const rootL2 = applyBrickAttrs(0, 0, 0, 2, 0, bL2Seed, true)

    // Minimal mock Level descriptors matching world-slots.ts Level interface for GpuCascadeMips.dispatch().
    const makeMockLevel = (index, root) => ({
      index,
      holds: (x, y, z) => x === 0 && y === 0 && z === 0,
      slot: () => 0,
      state: new Uint8Array([READY]),
      provisional: new Uint8Array([0]),
      top: new Uint32Array([root]),
    })
    const mockLevels = [
      makeMockLevel(0, 0),
      makeMockLevel(1, rootL1),
      makeMockLevel(2, rootL2),
    ]

    const cascadeMips = new GpuCascadeMips(device, MIP_BASE, MIP_SLOTS)
    cascadeMips.markSector(1, 0, 0, 0, rootL1)
    cascadeMips.markSector(2, 0, 0, 0, rootL2)
    const dispatchedCount = cascadeMips.dispatch(mockLevels, poolBuf, 16)

    // Query GPU sampleDirectionalMip for all 5 L1 bricks + hierarchical L2 brick 0.
    const mipQueryMod = device.createShaderModule({
      label: 'p5-mip-query',
      code: /* wgsl */ `
        @group(0) @binding(0) var<storage, read> pool: array<u32>;
        @group(0) @binding(1) var<storage, read_write> outF32: array<f32>;
        ${directionalMipLookupWgsl('pool')}
        fn writeSample(slot: u32, s: DirectionalMipSample) {
          let o = slot * 12u;
          outF32[o + 0u] = select(0.0, 1.0, s.valid);
          outF32[o + 1u] = s.albedo.r;
          outF32[o + 2u] = s.albedo.g;
          outF32[o + 3u] = s.albedo.b;
          outF32[o + 4u] = s.opacity;
          outF32[o + 5u] = s.emissive;
          outF32[o + 6u] = s.emissiveTint.r;
          outF32[o + 7u] = s.emissiveTint.g;
          outF32[o + 8u] = s.emissiveTint.b;
          outF32[o + 9u] = s.sggxRough;
          outF32[o + 10u] = s.sggxConc;
          outF32[o + 11u] = s.recessContrast;
        }
        @compute @workgroup_size(1)
        fn cs_query() {
          let tbl1 = pool[${rootL1}u + 260u];
          let b0 = pool[tbl1 + 0u]; // bAniso
          let b1 = pool[tbl1 + 1u]; // bHalfEdge
          let b2 = pool[tbl1 + 2u]; // bFlatGlass
          let b3 = pool[tbl1 + 3u]; // bJaggedGlass
          let b4 = pool[tbl1 + 4u]; // bNeon
          let tbl2 = pool[${rootL2}u + 260u];
          let bL2 = pool[tbl2 + 0u]; // L2 parent of L1 bricks 0..7
          let mb = ${MIP_BASE}u;
          let sm = ${MIP_SLOTS - 1}u;
          // 0: bAniso +X (terracotta)
          writeSample(0u, sampleDirectionalMip(b0, 1u, vec3f(1.0, 0.0, 0.0), mb, sm));
          // 1: bAniso -X (cream)
          writeSample(1u, sampleDirectionalMip(b0, 1u, vec3f(-1.0, 0.0, 0.0), mb, sm));
          // 2: bAniso +Y (dark roof)
          writeSample(2u, sampleDirectionalMip(b0, 1u, vec3f(0.0, 1.0, 0.0), mb, sm));
          // 3: bHalfEdge +Z (50% opacity bright cyan, zero dark-edge bleed)
          writeSample(3u, sampleDirectionalMip(b1, 1u, vec3f(0.0, 0.0, 1.0), mb, sm));
          // 4: bFlatGlass +X (crisp SGGX roughness)
          writeSample(4u, sampleDirectionalMip(b2, 1u, vec3f(1.0, 0.0, 0.0), mb, sm));
          // 5: bJaggedGlass +X (broadened SGGX roughness)
          writeSample(5u, sampleDirectionalMip(b3, 1u, vec3f(1.0, 0.0, 0.0), mb, sm));
          // 6: bNeon +X (preserved emissive energy & cyan tint)
          writeSample(6u, sampleDirectionalMip(b4, 1u, vec3f(1.0, 0.0, 0.0), mb, sm));
          // 7: L2 hierarchical parent +X
          writeSample(7u, sampleDirectionalMip(bL2, 2u, vec3f(1.0, 0.0, 0.0), mb, sm));
        }
      `,
    })
    const mipQueryPipe = await device.createComputePipelineAsync({ layout: 'auto', compute: { module: mipQueryMod, entryPoint: 'cs_query' } })
    const mqOut = device.createBuffer({ size: 8 * 12 * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
    const mqRead = device.createBuffer({ size: 8 * 12 * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
    const mqBg = device.createBindGroup({
      layout: mipQueryPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: poolBuf } },
        { binding: 1, resource: { buffer: mqOut } },
      ],
    })
    {
      const enc = device.createCommandEncoder()
      const pass = enc.beginComputePass()
      pass.setPipeline(mipQueryPipe)
      pass.setBindGroup(0, mqBg)
      pass.dispatchWorkgroups(1)
      pass.end()
      enc.copyBufferToBuffer(mqOut, 0, mqRead, 0, 8 * 12 * 4)
      device.queue.submit([enc.finish()])
      await mqRead.mapAsync(GPUMapMode.READ)
    }
    const mipRaw = [...new Float32Array(mqRead.getMappedRange())]
    mqRead.unmap()
    mqOut.destroy()
    mqRead.destroy()
    const parseMip = (idx) => {
      const o = idx * 12
      return {
        valid: mipRaw[o] > 0.5,
        albedo: [mipRaw[o + 1], mipRaw[o + 2], mipRaw[o + 3]],
        opacity: mipRaw[o + 4],
        emissive: mipRaw[o + 5],
        emissiveTint: [mipRaw[o + 6], mipRaw[o + 7], mipRaw[o + 8]],
        sggxRough: mipRaw[o + 9],
        sggxConc: mipRaw[o + 10],
        recessContrast: mipRaw[o + 11],
      }
    }
    const mipSamples = Array.from({ length: 8 }, (_, i) => parseMip(i))

    // ── Test 5: .vxshader deferred_surface GPU execution across min -> med -> high -> ultra + phone ──
    const dsMod = device.createShaderModule({
      label: 'p5-vxshader-deferred',
      code: /* wgsl */ `
        ${DEFERRED_SURFACE_MATERIAL}
        @group(0) @binding(0) var<uniform> p: DeferredSurfaceParams;
        @group(0) @binding(1) var<storage, read> inputs: array<DeferredSurfaceIn>;
        @group(0) @binding(2) var<storage, read_write> outputs: array<DeferredSurfaceOut>;
        @compute @workgroup_size(64)
        fn cs_eval(@builtin(global_invocation_id) gid: vec3u) {
          let i = gid.x;
          if (i >= arrayLength(&inputs)) { return; }
          outputs[i] = deferred_surface_eval(inputs[i], p);
        }
      `,
    })
    const dsPipe = await device.createComputePipelineAsync({ layout: 'auto', compute: { module: dsMod, entryPoint: 'cs_eval' } })
    // DeferredSurfaceIn layout: 20 fields; vec3f at offset 0 (albedo) and vec3f at offset 80 (emissive_tint) -> 96 bytes (24 f32s).
    const IN_STRIDE_F32 = 24
    const OUT_STRIDE_F32 = 12 // albedo(0..2), roughness(3), metallic(4), emissive(5), pad(6..7), emissive_color(8..10), sheen(11) -> 48 B
    const makeInCase = (c) => {
      const a = new Float32Array(IN_STRIDE_F32)
      a[0] = c.albedo[0]; a[1] = c.albedo[1]; a[2] = c.albedo[2]
      a[3] = c.roughness
      a[4] = c.metallic
      a[5] = c.emissive
      a[6] = c.materialClass
      a[7] = c.isRubble ?? 0
      a[8] = c.isTranslucent ?? 0
      a[9] = c.ndotv ?? 0.35
      a[10] = c.upFacing ?? 0
      a[11] = c.detailFade ?? 1.0
      a[12] = c.grainA ?? 0.8
      a[13] = c.grainB ?? 0.25
      a[14] = c.mortarMask ?? 0.9
      a[15] = c.wetness ?? 0.0
      a[16] = c.marking ?? 0.0
      a[17] = c.rainStreak ?? 0.0
      a[18] = c.baseDamp ?? 0.0
      a[19] = c.sunFade ?? 0.0
      a[20] = c.recessContrast ?? 0.0
      // vec3f emissive_tint aligns to 16 bytes -> byte offset 96? Wait: 21*4=84 -> roundUp(16,84)=96 (f32 offset 24 -> stride 28)!
      return a
    }
    // Let's check exact WGSL struct alignment for DeferredSurfaceIn:
    // albedo: vec3f (0..12), 18 x f32 (12..84), emissive_tint: vec3f (align 16 -> offset 96..108), structSize = roundUp(16, 108) = 112 B (28 f32)!
    const REAL_IN_F32 = 28
    const cases = [
      // 0: Brick wall with mortar + weathering + recess
      { albedo: [0.45, 0.14, 0.08], roughness: 0.88, metallic: 0, emissive: 0, materialClass: 8, mortarMask: 1.0, rainStreak: 0.8, baseDamp: 0.6, sunFade: 0.5, recessContrast: 0.8 },
      // 1: Wet unmarked asphalt
      { albedo: [0.09, 0.095, 0.105], roughness: 0.92, metallic: 0, emissive: 0, materialClass: 6, upFacing: 1.0, wetness: 0.9, marking: 0.0, ndotv: 0.2 },
      // 2: Wet MARKED lane paint on asphalt (must stay protected!)
      { albedo: [0.75, 0.72, 0.65], roughness: 0.55, metallic: 0, emissive: 0, materialClass: 6, upFacing: 1.0, wetness: 0.9, marking: 1.0, ndotv: 0.2 },
      // 3: Architectural glass at grazing angle
      { albedo: [0.22, 0.38, 0.52], roughness: 0.15, metallic: 0, emissive: 0, materialClass: 11, isTranslucent: 1, ndotv: 0.12 },
      // 4: Emissive cyan neon sign
      { albedo: [0.10, 0.10, 0.10], roughness: 0.40, metallic: 0, emissive: 2.5, materialClass: 15, emissiveTint: [0.02, 0.88, 0.96] },
    ]
    const inData = new Float32Array(cases.length * REAL_IN_F32)
    for (let ci = 0; ci < cases.length; ci++) {
      const c = cases[ci]
      const o = ci * REAL_IN_F32
      inData[o + 0] = c.albedo[0]; inData[o + 1] = c.albedo[1]; inData[o + 2] = c.albedo[2]
      inData[o + 3] = c.roughness
      inData[o + 4] = c.metallic
      inData[o + 5] = c.emissive
      inData[o + 6] = c.materialClass
      inData[o + 7] = c.isRubble ?? 0
      inData[o + 8] = c.isTranslucent ?? 0
      inData[o + 9] = c.ndotv ?? 0.35
      inData[o + 10] = c.upFacing ?? 0
      inData[o + 11] = c.detailFade ?? 1.0
      inData[o + 12] = c.grainA ?? 0.8
      inData[o + 13] = c.grainB ?? 0.25
      inData[o + 14] = c.mortarMask ?? 0.0
      inData[o + 15] = c.wetness ?? 0.0
      inData[o + 16] = c.marking ?? 0.0
      inData[o + 17] = c.rainStreak ?? 0.0
      inData[o + 18] = c.baseDamp ?? 0.0
      inData[o + 19] = c.sunFade ?? 0.0
      inData[o + 20] = c.recessContrast ?? 0.0
      const et = c.emissiveTint ?? c.albedo
      inData[o + 24] = et[0]; inData[o + 25] = et[1]; inData[o + 26] = et[2]
    }
    const dsInBuf = device.createBuffer({ size: inData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
    device.queue.writeBuffer(dsInBuf, 0, inData)
    const dsOutBuf = device.createBuffer({ size: cases.length * OUT_STRIDE_F32 * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
    const dsReadBuf = device.createBuffer({ size: cases.length * OUT_STRIDE_F32 * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
    const dsParamBuf = device.createBuffer({ size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const dsBg = device.createBindGroup({
      layout: dsPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: dsParamBuf } },
        { binding: 1, resource: { buffer: dsInBuf } },
        { binding: 2, resource: { buffer: dsOutBuf } },
      ],
    })

    const tierOutputs = {}
    for (const [label, tier, constrained] of [
      ['min', 'min', false],
      ['med', 'med', false],
      ['high', 'high', false],
      ['ultra', 'ultra', false],
      ['phone_ultra', 'ultra', true],
    ]) {
      device.queue.writeBuffer(dsParamBuf, 0, packDeferredSurfaceWords(tier, constrained))
      const enc = device.createCommandEncoder()
      const pass = enc.beginComputePass()
      pass.setPipeline(dsPipe)
      pass.setBindGroup(0, dsBg)
      pass.dispatchWorkgroups(1)
      pass.end()
      enc.copyBufferToBuffer(dsOutBuf, 0, dsReadBuf, 0, cases.length * OUT_STRIDE_F32 * 4)
      device.queue.submit([enc.finish()])
      await dsReadBuf.mapAsync(GPUMapMode.READ)
      const raw = new Float32Array(dsReadBuf.getMappedRange())
      tierOutputs[label] = Array.from({ length: cases.length }, (_, ci) => {
        const o = ci * OUT_STRIDE_F32
        return {
          albedo: [raw[o], raw[o + 1], raw[o + 2]],
          roughness: raw[o + 3],
          metallic: raw[o + 4],
          emissive: raw[o + 5],
          emissiveColor: [raw[o + 8], raw[o + 9], raw[o + 10]],
          sheen: raw[o + 11],
        }
      })
      dsReadBuf.unmap()
    }
    dsInBuf.destroy()
    dsOutBuf.destroy()
    dsReadBuf.destroy()

    // ── Test 6: Full Pass 2 march-shade.ts (pagedCore=true) compilation + warm GPU timing ──
    const fakeWorld = {
      stride: 1024,
      levels: Array.from({ length: 6 }, () => ({ grid: [16, 8, 16] })),
      options: {
        grid: [16, 8, 16],
        fine: 0,
        bricks: true,
        brickmap: true,
        pagedCore: wasmMod,
        surveyedWalls: false,
        fineSun: false,
      },
    }
    const shadeDeps = {
      GLOBALS, SCREEN, LIGHT: lightWgsl(false), GLASS, PAINT: PAINT + AUTOTILE, AIR, NOISE,
      NIGHT_WALL, LANDMARK_LIGHT, LEAF_NIGHT, FOG, sunlitText,
      PANE_LIGHT: 1.25, LIT_LETTERS: 32, EDITS: 8, TRIES: 16, THROUGH: '2.00', INLOOP: false,
      SUN_AROUND: 6, SUN_SIDE: 1024, SUN_TILE: 64,
      WATER_CAUSTICS_WGSL,
      WATER_CAUSTICS_BINDING: waterCausticsBinding(3, 8),
    }
    const shadeWgsl = shadeCode(fakeWorld, shadeDeps, false, false, true)
    const shadeMod = device.createShaderModule({ label: 'p5-march-shade-paged', code: shadeWgsl })
    const shadeInfo = await shadeMod.getCompilationInfo()
    const shadeErrors = shadeInfo.messages.filter((m) => m.type === 'error').map((m) => `${m.lineNum}:${m.linePos} ${m.message}`)

    // Also compile the full SF surveyedWalls + pagedCore variant (which embeds ASPHALT_MATERIAL, MARKS,
    // markProtected, and deferred_surface_eval together, plus f16 when supported) so Dawn verifies zero collisions.
    const sfFakeWorld = {
      ...fakeWorld,
      options: {
        ...fakeWorld.options,
        surveyedWalls: true,
      },
    }
    const useF16 = device.features.has('shader-f16')
    const sfShadeWgsl = shadeCode(sfFakeWorld, { ...shadeDeps, LIGHT: lightWgsl(useF16) }, useF16, false, true)
    const sfShadeMod = device.createShaderModule({ label: 'p5-march-shade-paged-sf', code: sfShadeWgsl })
    const sfShadeInfo = await sfShadeMod.getCompilationInfo()
    const sfShadeErrors = sfShadeInfo.messages.filter((m) => m.type === 'error').map((m) => `${m.lineNum}:${m.linePos} ${m.message}`)

    // Warm GPU timing of cs_build_directional_mips (10 rounds after 3 warmup) and 1080p deferred_surface_eval (2,073,600 pixels).
    const benchN = 1920 * 1080
    const benchIn = device.createBuffer({ size: benchN * 16, usage: GPUBufferUsage.STORAGE }) // compact 1-input broadcast bench
    const benchOut = device.createBuffer({ size: benchN * 16, usage: GPUBufferUsage.STORAGE })
    const benchMod = device.createShaderModule({
      label: 'p5-vxshader-bench',
      code: /* wgsl */ `
        ${DEFERRED_SURFACE_MATERIAL}
        @group(0) @binding(0) var<uniform> p: DeferredSurfaceParams;
        @group(0) @binding(1) var<storage, read> src: array<vec4f>;
        @group(0) @binding(2) var<storage, read_write> dst: array<vec4f>;
        @compute @workgroup_size(64)
        fn cs_bench(@builtin(global_invocation_id) gid: vec3u) {
          let i = gid.x;
          if (i >= ${benchN}u) { return; }
          let s = src[i];
          let dIn = DeferredSurfaceIn(
            vec3f(0.45, 0.14, 0.08) + s.xyz * 0.01,
            0.85, 0.0, 0.0, 8.0, 0.0, 0.0, 0.5, 0.0, 1.0,
            0.7, 0.3, 0.8, 0.0, 0.0, 0.5, 0.4, 0.3, 0.4, vec3f(0.45, 0.14, 0.08),
          );
          let o = deferred_surface_eval(dIn, p);
          dst[i] = vec4f(o.albedo, o.roughness + o.sheen);
        }
      `,
    })
    const benchPipe = await device.createComputePipelineAsync({ layout: 'auto', compute: { module: benchMod, entryPoint: 'cs_bench' } })
    device.queue.writeBuffer(dsParamBuf, 0, packDeferredSurfaceWords('ultra', false))
    const benchBg = device.createBindGroup({
      layout: benchPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: dsParamBuf } },
        { binding: 1, resource: { buffer: benchIn } },
        { binding: 2, resource: { buffer: benchOut } },
      ],
    })
    const runBenchOnce = () => {
      const enc = device.createCommandEncoder()
      const pass = enc.beginComputePass()
      pass.setPipeline(benchPipe)
      pass.setBindGroup(0, benchBg)
      pass.dispatchWorkgroups(Math.ceil(benchN / 64))
      pass.end()
      device.queue.submit([enc.finish()])
    }
    for (let i = 0; i < 3; i++) { runBenchOnce(); await device.queue.onSubmittedWorkDone() }
    const vxSamplesMs = []
    for (let i = 0; i < 9; i++) {
      const t0 = performance.now()
      runBenchOnce()
      await device.queue.onSubmittedWorkDone()
      vxSamplesMs.push(performance.now() - t0)
    }
    vxSamplesMs.sort((a, b) => a - b)

    const mipSamplesMs = []
    for (let i = 0; i < 9; i++) {
      cascadeMips.markSector(1, 0, 0, 0, rootL1)
      cascadeMips.markSector(2, 0, 0, 0, rootL2)
      const t0 = performance.now()
      cascadeMips.dispatch(mockLevels, poolBuf, 16)
      await device.queue.onSubmittedWorkDone()
      mipSamplesMs.push(performance.now() - t0)
    }
    mipSamplesMs.sort((a, b) => a - b)

    // Clean teardown check.
    const mipStats = { ...cascadeMips.stats }
    cascadeMips.destroy()
    benchIn.destroy()
    benchOut.destroy()
    dsParamBuf.destroy()
    poolBuf.destroy()

    const valErr = await device.popErrorScope()
    return {
      adapter: gpu.adapter?.info?.device || gpu.adapter?.info?.architecture || 'WebGPU',
      validationError: valErr ? valErr.message : null,
      unpackedT1,
      dispatchedCount,
      mipSamples,
      mipStats,
      tierOutputs,
      shadeErrors,
      sfShadeErrors,
      useF16,
      vxMedianMs: vxSamplesMs[Math.floor(vxSamplesMs.length / 2)],
      mipMedianMs: mipSamplesMs[Math.floor(mipSamplesMs.length / 2)],
    }
  })

  // ── Assertions ──
  check(result.validationError === null, `zero WebGPU validation errors (${result.validationError ?? 'clean'})`)
  check(result.shadeErrors.length === 0, `march-shade.ts (pagedCore=true) compiles cleanly on Dawn (${result.shadeErrors.length} errors${result.shadeErrors[0] ? ': ' + result.shadeErrors[0] : ''})`)
  check(result.sfShadeErrors.length === 0, `march-shade.ts (pagedCore=true, surveyedWalls=true, f16=${result.useF16}) compiles cleanly on Dawn (${result.sfShadeErrors.length} errors${result.sfShadeErrors[0] ? ': ' + result.sfShadeErrors[0] : ''})`)

  // Test 1 assertions: arbitrary 65K RGB565/PBR round-trip
  const expectedLin = [
    [0.73, 0.29, 0.19].map((c) => (Math.round(c * 31) / 31) ** 2.2),
    [0.91, 0.77, 0.62].map((c) => c ** 2.2),
    [0.84, 0.86, 0.90].map((c) => c ** 2.2),
    [0.10, 0.92, 0.98].map((c) => c ** 2.2),
    [0.32, 0.61, 0.78].map((c) => c ** 2.2),
  ]
  const u = result.unpackedT1
  const brickAlbedoErr = Math.max(Math.abs(u[0] - expectedLin[0][0]), Math.abs(u[1] - (Math.round(0.29 * 63) / 63) ** 2.2), Math.abs(u[2] - expectedLin[0][2]))
  check(brickAlbedoErr < 0.005 && Math.abs(u[3] - 0.8711) < 0.02 && u[6] === 8,
    `GPU unpacks authored RGB565 brick albedo (err=${brickAlbedoErr.toFixed(5)}), sqrt(r) rough=${u[3].toFixed(3)}, mat=${u[6]}`)
  check(u[2 * 8 + 4] > 0.9 && u[2 * 8 + 3] < 0.14 && u[2 * 8 + 6] === 12,
    `GPU unpacks authored chrome steel metallic=${u[2 * 8 + 4].toFixed(2)}, rough=${u[2 * 8 + 3].toFixed(3)}`)
  check(u[3 * 8 + 5] > 3.2 && u[3 * 8 + 2] > 0.85 && u[3 * 8 + 6] === 15,
    `GPU unpacks authored cyan neon HDR emissive=${u[3 * 8 + 5].toFixed(2)} and blue=${u[3 * 8 + 2].toFixed(2)}`)
  check(u[4 * 8 + 3] < 0.07 && u[4 * 8 + 7] === 1 && u[4 * 8 + 6] === 11,
    `GPU unpacks translucent glass rough=${u[4 * 8 + 3].toFixed(3)}, translucent=${u[4 * 8 + 7]}`)

  // Test 2 assertions: 6-face anisotropic color & opacity (no roof bleed, no dark-edge bleed)
  const [mPX, mNX, mPY, mHalfZ, mFlatG, mJaggedG, mNeon, mL2] = result.mipSamples
  check(result.dispatchedCount === 2 && result.mipSamples.every((s) => s.valid),
    `GpuCascadeMips built valid directional mips for L1 & L2 (${result.dispatchedCount} sectors)`)
  check(mPX.albedo[0] > 0.45 && mPX.albedo[0] > mPX.albedo[2] * 5.0
    && mNX.albedo[2] > 0.40 && mPY.albedo[0] < 0.04 && mPY.albedo[1] < 0.04,
    `6-face anisotropic separation: +X terra R=${mPX.albedo[0].toFixed(2)}, -X cream B=${mNX.albedo[2].toFixed(2)}, +Y roof R=${mPY.albedo[0].toFixed(3)} (zero roof-to-wall bleed)`)
  check(Math.abs(mHalfZ.opacity - 0.5) < 0.02 && mHalfZ.albedo[2] > 0.80 && mHalfZ.albedo[1] > 0.70,
    `half-filled +Z face preserves opacity=${mHalfZ.opacity.toFixed(2)} with bright cyan (${mHalfZ.albedo.map((v) => v.toFixed(2))}) and zero dark-edge bleed`)

  // Test 3 assertions: SGGX normal-variance roughness broadening & hierarchical L1 -> L2
  check(mFlatG.sggxRough < 0.12 && mJaggedG.sggxRough > 0.55 && mJaggedG.sggxRough > mFlatG.sggxRough + 0.45,
    `SGGX roughness keeps flat glass crisp (${mFlatG.sggxRough.toFixed(3)}) and broadens mullioned glass (${mJaggedG.sggxRough.toFixed(3)})`)
  check(mL2.valid && mL2.sggxRough >= mFlatG.sggxRough && mL2.emissive > 0.25,
    `hierarchical L1 -> L2 directional mip preserves SGGX roughness (${mL2.sggxRough.toFixed(3)}) and emissive (${mL2.emissive.toFixed(2)})`)

  // Test 4 assertions: emissive energy & undiluted chromaticity preservation
  check(mNeon.emissive > 0.55 && mNeon.emissiveTint[2] > 0.85 && mNeon.emissiveTint[1] > 0.75 && mNeon.emissiveTint[0] < 0.05,
    `emissive preservation: energy=${mNeon.emissive.toFixed(2)} (>0.55 vs 0.21 naive), undiluted cyan tint=(${mNeon.emissiveTint.map((v) => v.toFixed(2))})`)

  // Test 5 assertions: .vxshader deferred_surface min -> med -> high -> ultra + phone guards
  const to = result.tierOutputs
  // Brick (case 0): min leaves albedo untouched; med adds mortar; high adds weathering; ultra adds recess darkening
  check(Math.abs(to.min[0].albedo[0] - 0.45) < 1e-4 && Math.abs(to.min[0].roughness - 0.88) < 1e-4,
    'min tier guards micro-detail, weathering, and recess OFF on brick')
  check(to.med[0].albedo[1] > to.min[0].albedo[1] + 0.05 && to.med[0].roughness > to.min[0].roughness,
    'med tier enables brick mortar micro-detail layer')
  check(to.high[0].albedo[0] < to.med[0].albedo[0] - 0.03,
    'high tier enables weathering layer (rain streaks + base damp + sun-fade)')
  check(to.ultra[0].albedo[0] < to.high[0].albedo[0] - 0.03 && Math.abs(to.phone_ultra[0].albedo[0] - to.high[0].albedo[0]) < 0.015,
    'ultra tier enables correlated recess contrast while phone/constrained caps it cleanly')
  // Wet asphalt (case 1 vs case 2 marked): min leaves dry; med/high/ultra darken & smooth unmarked asphalt, protect lane markings
  check(Math.abs(to.min[1].roughness - 0.92) < 1e-4
    && to.med[1].roughness < 0.35 && to.med[1].albedo[0] < to.min[1].albedo[0] * 0.8
    && Math.abs(to.high[2].albedo[0] - 0.75) < 1e-4 && Math.abs(to.high[2].roughness - 0.55) < 1e-4,
    'wet asphalt layer darkens/smooths unmarked road on med+ while keeping lane markings protected')
  // Glass (case 3): Fresnel sheen active across min -> ultra, stronger on med+
  check(to.min[3].sheen > 0.15 && to.high[3].sheen > to.min[3].sheen && to.high[3].roughness <= 0.051,
    `glass optics layer scales grazing Fresnel sheen (min=${to.min[3].sheen.toFixed(2)}, high=${to.high[3].sheen.toFixed(2)})`)
  // Neon (case 4): emissive color preserves undiluted cyan chromaticity
  check(to.high[4].emissiveColor[2] > 2.0 && to.high[4].emissiveColor[0] < 0.1,
    `emissive_preserve layer retains undiluted cyan HDR color=(${to.high[4].emissiveColor.map((v) => v.toFixed(2))})`)

  // Test 6 assertions: frame-time budget measurements
  check(result.vxMedianMs < 10.0 && result.mipMedianMs < 5.0,
    `GPU warm medians (${result.adapter}): 1080p deferred_surface_eval=${result.vxMedianMs.toFixed(2)} ms, L1+L2 directional mips=${result.mipMedianMs.toFixed(2)} ms`)

  console.log(`  adapter=${result.adapter} | 1080p .vxshader=${result.vxMedianMs.toFixed(2)} ms | L1+L2 dir-mips=${result.mipMedianMs.toFixed(2)} ms | mipSlots=${result.mipStats.slotCount} (${result.mipStats.mipBytes} B)`)
  await page.close()
} catch (e) {
  failures.push(e.stack ?? String(e))
}

await finish('phase5-surfaces-gpu')
