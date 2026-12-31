// #1767 (Phase 5): Real WebGPU + Wasm regression & timing suite verifying:
//   1. Arbitrary 65,536-color authored RGB565/PBR SurfaceAttr round-trip (albedo, sqrt(r) roughness,
//      metallic, HDR emissive, materialClass, translucent, zero-metallic steel) through BMD2 -> Wasm -> GPU pool
//   2. GPU-downsampled 6-face anisotropic color/opacity (Crassin 2011): zero roof-to-wall bleed,
//      zero dark-edge bleed from air columns, distinct +/-X/+Y faces, undiluted emissive chromaticity
//   3. Planar SGGX orientation-moment preservation through L1 -> L2 -> L3 -> L4 -> L5: flat 1-voxel glass
//      stays crisp (<= 0.06) across all 5 cascade levels while mullioned/jagged geometry broadens (> 0.55)
//   4. Race-free forced hash-collision concurrency, Share::Brick deduplication isolation (logical-location
//      keying), eviction/air/uniform invalidation, and budget=1 transitive ancestor convergence (L0 -> L1 -> L2 -> L3)
//   5. Single-source .vxshader Pass 2 deferred_surface scaling across min -> med -> high -> ultra + phone
//      with strict unknown-key rejection, constrained-cap priority, and compiler packParams parity
//   6. Real production GPURenderPipeline construction (createLayouts + shading for base + SF surveyedWalls/f16)
//      AND end-to-end Pass 2 pixel readback (authored brick, zero-metallic steel, L0/L1 day/night neon
//      emission without suppression or doubling, tinted glass pane transmission, single-application wet asphalt)
//      + honest wall-clock queue-completion timing (and GPU timestamps when adapter supports timestamp-query)
//
//   node engine/test/phase5-surfaces-gpu.mjs

import { readFileSync } from 'node:fs'
import { start } from './kit.mjs'
import { packParams } from '../shader/index.ts'
import { DEFERRED_SURFACE_TIER_PRESETS, deferredSurfaceWgsl, program } from '../shader/surface/build.ts'
import {
  DEFERRED_SURFACE_MATERIAL,
  DEFERRED_SURFACE_TIER_WORDS,
  packDeferredSurfaceWords,
} from '../page/deferred-surface-material.ts'
import {
  cascadeMipSlotCount,
  directionalMipLevelBase,
  directionalMipLevelCount,
  directionalMipSlot,
  sggxBroadenRoughness,
} from '../page/paged-cascade-mips.ts'

const { url, page: open, check, failures, finish } = await start()

try {
  // ── Node-side compiler, packParams bounds, disjoint level slices, and CPU math checks ──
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

  let threwOnUnknownParam = false
  try {
    packDeferredSurfaceWords('high', false, { bogus_unknown_knob: 0.5 })
  } catch (e) {
    threwOnUnknownParam = e instanceof RangeError
  }
  check(threwOnUnknownParam, 'packDeferredSurfaceWords rejects unknown param names (matching compiler packParams)')

  let threwOnUnknownUndefined = false
  try {
    packDeferredSurfaceWords('high', false, { typo_key: undefined })
  } catch (e) {
    threwOnUnknownUndefined = e instanceof RangeError
  }
  check(threwOnUnknownUndefined, 'packDeferredSurfaceWords rejects unknown key even when value is undefined')

  const phoneOverrideAttempt = packDeferredSurfaceWords('ultra', true, { tier_recess: 1.0 })
  check(phoneOverrideAttempt[4] === 0 && phoneOverrideAttempt[2] > 0 && phoneOverrideAttempt[3] > 0,
    'constrained/phone cap applies last so overrides cannot re-enable ultra recess contrast')

  // Verify disjoint per-level mip slices partition [0 .. slotCount) completely with zero overlap.
  {
    const N = 1024
    let covered = 0
    for (let lv = 1; lv <= 5; lv++) {
      const base = directionalMipLevelBase(N, lv)
      const count = directionalMipLevelCount(N, lv)
      check(base === covered && count >= 16 && (count & (count - 1)) === 0,
        `disjoint L${lv} mip slice [${base}..${base + count}) is power-of-two and non-overlapping`)
      covered += count
    }
    check(covered === N, `L1..L5 disjoint mip slices cover exact total (${covered}/${N})`)
  }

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
    const { openGpu } = await import('/probe/gpu.ts')
    const { pagedWgsl } = await import('/page/paged-bricks-wgsl.ts')
    const { directionalMipLookupWgsl } = await import('/page/paged-cascade-mips-wgsl.ts')
    const {
      GpuCascadeMips,
      DIR_MIP_STRIDE_WORDS,
      directionalMipSlot,
      directionalMipTag0,
      directionalMipTag1,
    } = await import('/page/paged-cascade-mips.ts')
    const {
      DEFERRED_SURFACE_MATERIAL,
      packDeferredSurfaceWords,
    } = await import('/page/deferred-surface-material.ts')
    const { shadeCode } = await import('/page/march-shade.ts')
    const { MarchState } = await import('/page/march/state.ts')
    const { createLayouts, shading, shadeDepsFor } = await import('/page/march/pipelines.ts')
    const { marcher, MIRRORS } = await import('/page/march.ts')
    const { WATER_CAUSTICS_WGSL, waterCausticsBinding } = await import('/page/water.ts')
    const { READY } = await import('/page/world-slots.ts')

    const gpu = await openGpu()
    const { device } = gpu
    device.pushErrorScope('validation')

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
    const brickIdOf = (bx, by, bz) => {
      const mid = (bx >> 2) + 4 * (bz >> 2) + 16 * (by >> 2)
      const loc = (bx & 3) + 4 * (bz & 3) + 16 * (by & 3)
      return (mid << 6) | loc
    }
    const f16ToF32 = (h) => {
      const s = (h >> 15) & 1
      const e = (h >> 10) & 31
      const m = h & 1023
      if (e === 0) return (s ? -1 : 1) * Math.pow(2, -14) * (m / 1024)
      if (e === 31) return m ? NaN : (s ? -Infinity : Infinity)
      return (s ? -1 : 1) * Math.pow(2, e - 15) * (1 + m / 1024)
    }

    const wasmResp = await fetch('/page/core.wasm')
    const wasmBytes = await wasmResp.arrayBuffer()
    const wasmMod = await WebAssembly.compile(wasmBytes)
    const core = (await WebAssembly.instantiate(wasmMod)).exports

    const MIP_SLOTS = 1024
    const MIP_WORDS = MIP_SLOTS * DIR_MIP_STRIDE_WORDS
    const ARENA_WORDS = 393_216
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
      return pub[4] >>> 0
    }

    // Helper: multi-sector mock Level descriptors matching world-slots.ts.
    const makeMapLevel = (index, entries) => {
      // entries: Array<[sx, sy, sz, root]>
      const keyMap = new Map()
      const state = new Uint8Array(Math.max(1, entries.length))
      const provisional = new Uint8Array(Math.max(1, entries.length))
      const top = new Uint32Array(Math.max(1, entries.length))
      const key = new Int32Array(Math.max(1, entries.length) * 3)
      entries.forEach(([sx, sy, sz, root], i) => {
        keyMap.set(`${sx},${sy},${sz}`, i)
        state[i] = READY
        provisional[i] = 0
        top[i] = root >>> 0
        key[i * 3 + 0] = sx
        key[i * 3 + 1] = sy
        key[i * 3 + 2] = sz
      })
      return {
        index,
        grid: [4, 4, 4],
        holds: (x, y, z) => keyMap.has(`${x},${y},${z}`),
        slot: (x, y, z) => keyMap.get(`${x},${y},${z}`) ?? 0,
        state,
        provisional,
        top,
        key,
      }
    }

    // ── Test 1: Arbitrary 65K RGB565 + PBR round-trip (including zero-metallic authored steel 0x003c1234) ──
    const authored = [
      packSurface(0.73, 0.29, 0.19, 8, 0.88, 0.0, 0.0, false, false), // Brick
      packSurface(0.91, 0.77, 0.62, 9, 0.64, 0.0, 0.0, false, false), // Plaster
      packSurface(0.84, 0.86, 0.90, 12, 0.12, 0.95, 0.0, false, false), // Chrome Steel
      packSurface(0.10, 0.92, 0.98, 15, 0.25, 0.0, 3.4, false, false), // Cyan Neon Lamp
      packSurface(0.32, 0.61, 0.78, 11, 0.05, 0.0, 0.6, false, true), // Translucent Glass
      0x003c1234 >>> 0, // Zero-metallic authored steel (mat=12, met=0, ci=0)
    ]
    const brick0 = new Uint32Array(64)
    for (let i = 0; i < 64; i++) brick0[i] = authored[i % 6]
    const rootT1 = applyBrickAttrs(0, 0, 0, 0, 0, brick0, true)

    const t1Mod = device.createShaderModule({
      label: 'p5-t1-unpack',
      code: /* wgsl */ `
        @group(0) @binding(0) var<storage, read> pool: array<u32>;
        @group(0) @binding(1) var<storage, read_write> outF32: array<f32>;
        ${pagedWgsl('pool')}
        @compute @workgroup_size(6)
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
    const t1Out = device.createBuffer({ size: 6 * 8 * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
    const t1Read = device.createBuffer({ size: 6 * 8 * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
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
      enc.copyBufferToBuffer(t1Out, 0, t1Read, 0, 6 * 8 * 4)
      device.queue.submit([enc.finish()])
      await t1Read.mapAsync(GPUMapMode.READ)
    }
    const unpackedT1 = [...new Float32Array(t1Read.getMappedRange())]
    t1Read.unmap()
    t1Out.destroy()
    t1Read.destroy()

    // ── Tests 2 & 3: 6-face anisotropic, emissive preservation, & planar glass L1 -> L2 -> L3 -> L4 -> L5 ──
    const roofDark = packSurface(0.18, 0.18, 0.20, 14, 0.92, 0.0, 0.0)
    const wallTerra = packSurface(0.82, 0.34, 0.22, 8, 0.88, 0.0, 0.0)
    const wallCream = packSurface(0.88, 0.85, 0.78, 9, 0.85, 0.0, 0.0)
    const brightCyan = packSurface(0.08, 0.90, 0.96, 9, 0.75, 0.0, 0.0)
    const flatGlass = packSurface(0.45, 0.68, 0.82, 11, 0.05, 0.0, 0.0, false, true)
    const darkCharcoal = packSurface(0.12, 0.12, 0.14, 7, 0.90, 0.0, 0.0)
    const neonCyan = packSurface(0.05, 0.95, 1.0, 15, 0.20, 0.0, 3.43)
    const brightRed = packSurface(0.95, 0.08, 0.08, 8, 0.85, 0.0, 0.0)
    const glowGlass = packSurface(0.15, 0.85, 0.95, 11, 0.08, 0.0, 2.286, false, true)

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
    const bHalfEdge = new Uint32Array(64)
    for (let y = 0; y < 4; y++) for (let x = 0; x < 2; x++) bHalfEdge[bitOf(x, y, 3)] = brightCyan
    const bFlatGlass = new Uint32Array(64)
    for (let y = 0; y < 4; y++) for (let z = 0; z < 4; z++) bFlatGlass[bitOf(3, y, z)] = flatGlass
    const bJaggedGlass = new Uint32Array(64)
    for (let y = 0; y < 4; y++) for (let z = 0; z < 4; z++) for (let x = 0; x < 4; x++) {
      if (((x + y + z) & 1) === 0) bJaggedGlass[bitOf(x, y, z)] = flatGlass
    }
    const bNeon = new Uint32Array(64).fill(darkCharcoal)
    bNeon[bitOf(3, 1, 1)] = neonCyan
    bNeon[bitOf(3, 1, 2)] = neonCyan
    bNeon[bitOf(3, 2, 1)] = neonCyan
    bNeon[bitOf(3, 2, 2)] = neonCyan
    // Single-attribute (mode==0) 2-layer translucent emissive glass brick exercising the bitwise fast path (#2855):
    // 2 voxels along X -> opacity = 1 - (1 - 0.45)^2 = 0.6975, emiAcc = eVal * (1 + 0.55) = 2.2857 * 1.55 = 3.5429.
    const bGlowGlass = new Uint32Array(64)
    for (let y = 0; y < 4; y++) for (let z = 0; z < 4; z++) {
      bGlowGlass[bitOf(2, y, z)] = glowGlass
      bGlowGlass[bitOf(3, y, z)] = glowGlass
    }

    // Sector (0,0,0) at L1: bricks 0..5 hold the core cases.
    applyBrickAttrs(0, 0, 0, 1, brickIdOf(0, 0, 0), bAniso, true)
    applyBrickAttrs(0, 0, 0, 1, brickIdOf(1, 0, 0), bHalfEdge, false)
    applyBrickAttrs(0, 0, 0, 1, brickIdOf(2, 0, 0), bFlatGlass, false)
    applyBrickAttrs(0, 0, 0, 1, brickIdOf(3, 0, 0), bJaggedGlass, false)
    applyBrickAttrs(0, 0, 0, 1, brickIdOf(0, 0, 1), bNeon, false)
    const rootL1 = applyBrickAttrs(0, 0, 0, 1, brickIdOf(1, 0, 1), bGlowGlass, false)

    // Planar glass curtain wall occupying the 4 coplanar +X child octants at L1 -> L2 -> L3 -> L4 -> L5!
    // Place in sector (2,0,0) at L1 (and its ancestors at L2..L5) so it doesn't overlap sector (0,0,0).
    let rootGlassL1 = 0
    for (let cy = 0; cy < 2; cy++) {
      for (let cz = 0; cz < 2; cz++) {
        // Coplanar sheet at bx=1 (cx=1, cy=0..1, cz=0..1) with cx=0 empty air!
        rootGlassL1 = applyBrickAttrs(2, 0, 0, 1, brickIdOf(1, cy, cz), bFlatGlass, cy === 0 && cz === 0)
      }
    }
    const rootGlassL2 = applyBrickAttrs(1, 0, 0, 2, brickIdOf(0, 0, 0), bFlatGlass, true)
    const rootGlassL3 = applyBrickAttrs(0, 0, 0, 3, brickIdOf(8, 0, 0), bFlatGlass, true)
    const rootGlassL4 = applyBrickAttrs(0, 0, 0, 4, brickIdOf(4, 0, 0), bFlatGlass, true)
    const rootGlassL5 = applyBrickAttrs(0, 0, 0, 5, brickIdOf(2, 0, 0), bFlatGlass, true)

    // Also L2 parent of sector (0,0,0) L1 bricks (0..1, 0..1, 0..1) to verify hierarchical emissive preservation.
    const bL2Seed = new Uint32Array(64).fill(darkCharcoal)
    const rootL2 = applyBrickAttrs(0, 0, 0, 2, brickIdOf(0, 0, 0), bL2Seed, true)

    const mockLevels = [
      makeMapLevel(0, []),
      makeMapLevel(1, [[0, 0, 0, rootL1], [2, 0, 0, rootGlassL1]]),
      makeMapLevel(2, [[0, 0, 0, rootL2], [1, 0, 0, rootGlassL2]]),
      makeMapLevel(3, [[0, 0, 0, rootGlassL3]]),
      makeMapLevel(4, [[0, 0, 0, rootGlassL4]]),
      makeMapLevel(5, [[0, 0, 0, rootGlassL5]]),
    ]

    const cascadeMips = new GpuCascadeMips(device, MIP_BASE, MIP_SLOTS)
    const stageEpoch = cascadeMips.stageEpoch
    cascadeMips.markSector(1, 0, 0, 0, rootL1)
    cascadeMips.markSector(1, 2, 0, 0, rootGlassL1)
    cascadeMips.markSector(2, 0, 0, 0, rootL2)
    cascadeMips.markSector(2, 1, 0, 0, rootGlassL2)
    cascadeMips.markSector(3, 0, 0, 0, rootGlassL3)
    cascadeMips.markSector(4, 0, 0, 0, rootGlassL4)
    cascadeMips.markSector(5, 0, 0, 0, rootGlassL5)
    const dispatchedCount = cascadeMips.dispatch(mockLevels, poolBuf, 16)

    // Helper: query arbitrary (worldCell, level, normal) samples from directional mip cache on GPU.
    const queryMips = async (queries) => {
      const qData = new Int32Array(queries.length * 8)
      const qF32 = new Float32Array(qData.buffer)
      for (let i = 0; i < queries.length; i++) {
        const [cx, cy, cz, lv, nx, ny, nz] = queries[i]
        const o = i * 8
        qData[o + 0] = cx; qData[o + 1] = cy; qData[o + 2] = cz; qData[o + 3] = lv
        qF32[o + 4] = nx; qF32[o + 5] = ny; qF32[o + 6] = nz; qData[o + 7] = 0
      }
      const qBuf = device.createBuffer({ size: qData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(qBuf, 0, qData)
      const oBuf = device.createBuffer({ size: queries.length * 12 * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
      const rBuf = device.createBuffer({ size: queries.length * 12 * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
      const qMod = device.createShaderModule({
        label: 'p5-mip-query',
        code: /* wgsl */ `
          struct Q { cx: i32, cy: i32, cz: i32, lv: u32, nx: f32, ny: f32, nz: f32, pad: u32 }
          @group(0) @binding(0) var<storage, read> pool: array<u32>;
          @group(0) @binding(1) var<storage, read> qs: array<Q>;
          @group(0) @binding(2) var<storage, read_write> outF32: array<f32>;
          ${directionalMipLookupWgsl('pool')}
          @compute @workgroup_size(1)
          fn cs_q(@builtin(global_invocation_id) gid: vec3u) {
            let i = gid.x;
            let q = qs[i];
            let s = sampleDirectionalMip(vec3i(q.cx, q.cy, q.cz), q.lv, vec3f(q.nx, q.ny, q.nz), ${MIP_BASE}u, ${MIP_SLOTS}u, ${stageEpoch}u);
            let o = i * 12u;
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
        `,
      })
      const qPipe = await device.createComputePipelineAsync({ layout: 'auto', compute: { module: qMod, entryPoint: 'cs_q' } })
      const qBg = device.createBindGroup({
        layout: qPipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: poolBuf } },
          { binding: 1, resource: { buffer: qBuf } },
          { binding: 2, resource: { buffer: oBuf } },
        ],
      })
      const enc = device.createCommandEncoder()
      const pass = enc.beginComputePass()
      pass.setPipeline(qPipe)
      pass.setBindGroup(0, qBg)
      pass.dispatchWorkgroups(queries.length)
      pass.end()
      enc.copyBufferToBuffer(oBuf, 0, rBuf, 0, queries.length * 12 * 4)
      device.queue.submit([enc.finish()])
      await rBuf.mapAsync(GPUMapMode.READ)
      const raw = [...new Float32Array(rBuf.getMappedRange())]
      rBuf.unmap()
      qBuf.destroy(); oBuf.destroy(); rBuf.destroy()
      return queries.map((_, idx) => {
        const o = idx * 12
        return {
          valid: raw[o] > 0.5,
          albedo: [raw[o + 1], raw[o + 2], raw[o + 3]],
          opacity: raw[o + 4],
          emissive: raw[o + 5],
          emissiveTint: [raw[o + 6], raw[o + 7], raw[o + 8]],
          sggxRough: raw[o + 9],
          sggxConc: raw[o + 10],
          recessContrast: raw[o + 11],
        }
      })
    }

    const mipSamples = await queryMips([
      [0, 0, 0, 1, 1, 0, 0],       // 0: bAniso +X (terra)
      [0, 0, 0, 1, -1, 0, 0],      // 1: bAniso -X (cream)
      [0, 0, 0, 1, 0, 1, 0],       // 2: bAniso +Y (roof)
      [4, 0, 0, 1, 0, 0, 1],       // 3: bHalfEdge +Z (50% cyan)
      [8, 0, 0, 1, 1, 0, 0],       // 4: bFlatGlass +X
      [12, 0, 0, 1, 1, 0, 0],      // 5: bJaggedGlass +X
      [0, 0, 4, 1, 1, 0, 0],       // 6: bNeon +X
      [0, 0, 0, 2, 1, 0, 0],       // 7: L2 parent of (0,0,0)
      [2 * 64 + 4, 0, 0, 1, 1, 0, 0], // 8: planar glass L1
      [1 * 64 + 0, 0, 0, 2, 1, 0, 0], // 9: planar glass L2 (4 coplanar octants)
      [32, 0, 0, 3, 1, 0, 0],         // 10: planar glass L3
      [16, 0, 0, 4, 1, 0, 0],         // 11: planar glass L4
      [8, 0, 0, 5, 1, 0, 0],          // 12: planar glass L5
      [4, 0, 4, 1, 1, 0, 0],          // 13: bGlowGlass +X (mode==0 translucent emissive)
    ])

    // ── Test 4: Forced hash-collision race check + Share::Brick dedup isolation + eviction/air + budget=1 cascade ──
    // 4A. Find two distinct brickIds in sector (5,0,0) L1 that collide to the EXACT same hash slot!
    const slotToBrick = new Map()
    let collideA = -1, collideB = -1, collideSlot = -1
    for (let id = 0; id < 4096; id++) {
      const sl = directionalMipSlot(5, 0, 0, id, 1, MIP_SLOTS)
      if (slotToBrick.has(sl)) {
        collideA = slotToBrick.get(sl)
        collideB = id
        collideSlot = sl
        break
      }
      slotToBrick.set(sl, id)
    }
    const bSolidRed = new Uint32Array(64).fill(brightRed)
    const bSolidCyan = new Uint32Array(64).fill(brightCyan)
    applyBrickAttrs(5, 0, 0, 1, collideA, bSolidRed, true)
    const rootCollide = applyBrickAttrs(5, 0, 0, 1, collideB, bSolidCyan, false)
    const collideLevels = [
      makeMapLevel(0, []),
      makeMapLevel(1, [[5, 0, 0, rootCollide]]),
    ]
    cascadeMips.markSector(1, 5, 0, 0, rootCollide)
    cascadeMips.dispatch(collideLevels, poolBuf, 16)
    // Read the raw 12 words of collideSlot from poolBuf and verify deterministic winner (collideB > collideA -> cyan, zero torn words!).
    const slotRead = device.createBuffer({ size: DIR_MIP_STRIDE_WORDS * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
    {
      const enc = device.createCommandEncoder()
      enc.copyBufferToBuffer(poolBuf, (MIP_BASE + collideSlot * DIR_MIP_STRIDE_WORDS) * 4, slotRead, 0, DIR_MIP_STRIDE_WORDS * 4)
      device.queue.submit([enc.finish()])
      await slotRead.mapAsync(GPUMapMode.READ)
    }
    const collideWords = [...new Uint32Array(slotRead.getMappedRange())]
    slotRead.unmap()
    slotRead.destroy()
    const collideExpectedTag0 = directionalMipTag0(5, 0, 1)
    const collideExpectedTag1 = directionalMipTag1(0, collideB, stageEpoch)
    // Decode +X face RGB565 of collideWords[2] -> must be brightCyan (high G/B, low R), NOT red/torn!
    const cRgb = collideWords[2] & 65535
    const collideR = ((cRgb >> 11) & 31) / 31
    const collideBCh = (cRgb & 31) / 31

    // 4B. Share::Brick deduplication isolation: two DIFFERENT L1 sectors (10,0,0) and (11,0,0) have
    // IDENTICAL coarse brick 0 (Rust deduplicates them to the SAME brickAddr!), sitting over DIFFERENT L0
    // children: L0 (20,0,0) = RED vs L0 (22,0,0) = CYAN!
    const rootShareL0Red = applyBrickAttrs(20, 0, 0, 0, 0, bSolidRed, true)
    const rootShareL0Cyan = applyBrickAttrs(22, 0, 0, 0, 0, bSolidCyan, true)
    const bCoarseDummy = new Uint32Array(64).fill(darkCharcoal)
    const rootShareL1A = applyBrickAttrs(10, 0, 0, 1, 0, bCoarseDummy, true)
    const rootShareL1B = applyBrickAttrs(11, 0, 0, 1, 0, bCoarseDummy, true)
    // Verify Rust Share::Brick actually gave both L1 sectors the same brickAddr!
    const shareCheckRead = device.createBuffer({ size: 8, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
    const shareCheckMod = device.createShaderModule({
      label: 'p5-share-check',
      code: /* wgsl */ `
        @group(0) @binding(0) var<storage, read> pool: array<u32>;
        @group(0) @binding(1) var<storage, read_write> outU32: array<u32>;
        @compute @workgroup_size(1) fn cs_addr() {
          outU32[0] = pool[pool[${rootShareL1A}u + 260u]];
          outU32[1] = pool[pool[${rootShareL1B}u + 260u]];
        }
      `,
    })
    const shareCheckPipe = await device.createComputePipelineAsync({ layout: 'auto', compute: { module: shareCheckMod, entryPoint: 'cs_addr' } })
    const shareOut = device.createBuffer({ size: 8, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
    const shareBg = device.createBindGroup({
      layout: shareCheckPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: poolBuf } },
        { binding: 1, resource: { buffer: shareOut } },
      ],
    })
    {
      const enc = device.createCommandEncoder()
      const pass = enc.beginComputePass()
      pass.setPipeline(shareCheckPipe)
      pass.setBindGroup(0, shareBg)
      pass.dispatchWorkgroups(1)
      pass.end()
      enc.copyBufferToBuffer(shareOut, 0, shareCheckRead, 0, 8)
      device.queue.submit([enc.finish()])
      await shareCheckRead.mapAsync(GPUMapMode.READ)
    }
    const [shareAddrA, shareAddrB] = new Uint32Array(shareCheckRead.getMappedRange())
    shareCheckRead.unmap()
    shareOut.destroy(); shareCheckRead.destroy()

    const rootShareL2 = applyBrickAttrs(5, 0, 0, 2, 0, bCoarseDummy, true)
    const rootShareL3 = applyBrickAttrs(2, 0, 0, 3, brickIdOf(8, 0, 0), bCoarseDummy, true)
    const shareLevels = [
      makeMapLevel(0, [[20, 0, 0, rootShareL0Red], [22, 0, 0, rootShareL0Cyan]]),
      makeMapLevel(1, [[10, 0, 0, rootShareL1A], [11, 0, 0, rootShareL1B]]),
      makeMapLevel(2, [[5, 0, 0, rootShareL2]]),
      makeMapLevel(3, [[2, 0, 0, rootShareL3]]),
    ]
    cascadeMips.markSector(1, 10, 0, 0, rootShareL1A)
    cascadeMips.markSector(1, 11, 0, 0, rootShareL1B)
    cascadeMips.dispatch(shareLevels, poolBuf, 16)
    const [shareMipRed, shareMipCyan] = await queryMips([
      [10 * 64, 0, 0, 1, 1, 0, 0],
      [11 * 64, 0, 0, 1, 1, 0, 0],
    ])

    // 4C. Eviction / air transition invalidation + budget=1 transitive ancestor propagation (L0 -> L1 -> L2 -> L3)!
    // Update L0 (20,0,0) from RED -> CYAN, mark ancestors, and dispatch with budget=1 per frame!
    const rootShareL0Updated = applyBrickAttrs(20, 0, 0, 0, 0, bSolidCyan, true)
    const updatedShareLevels = [
      makeMapLevel(0, [[20, 0, 0, rootShareL0Updated], [22, 0, 0, rootShareL0Cyan]]),
      makeMapLevel(1, [[10, 0, 0, rootShareL1A], [11, 0, 0, rootShareL1B]]),
      makeMapLevel(2, [[5, 0, 0, rootShareL2]]),
      makeMapLevel(3, [[2, 0, 0, rootShareL3]]),
    ]
    cascadeMips.markAncestors(updatedShareLevels, 0, 20, 0, 0)
    // Also invalidate evicted L1 sector (11,0,0)!
    cascadeMips.invalidateSector(1, 11, 0, 0)
    // Run 4 budget=1 frames (covers L1 -> L2 -> L3 + invalidation!).
    for (let step = 0; step < 4; step++) {
      cascadeMips.dispatch(updatedShareLevels, poolBuf, 1)
    }
    const [afterUpdateL1, afterEvictL1, afterCascadeL2, afterCascadeL3] = await queryMips([
      [10 * 64, 0, 0, 1, 1, 0, 0],
      [11 * 64, 0, 0, 1, 1, 0, 0],
      [5 * 64, 0, 0, 2, 1, 0, 0],
      [2 * 64 + 32, 0, 0, 3, 1, 0, 0],
    ])

    // 4D. Out-of-range vertical coordinate (0, 768, 0) fails closed without aliasing in-range (0, -256, 0).
    const rootNegY = applyBrickAttrs(0, -256, 0, 1, 0, bSolidRed, true)
    const negYLevels = [
      makeMapLevel(0, []),
      makeMapLevel(1, [[0, -256, 0, rootNegY]]),
    ]
    cascadeMips.markSector(1, 0, -256, 0, rootNegY)
    cascadeMips.markSector(1, 0, 768, 0, rootNegY) // out-of-range (>511) must be ignored
    cascadeMips.dispatch(negYLevels, poolBuf, 16)
    const [inRangeNegY, outRangePosY] = await queryMips([
      [0, -256 * 64, 0, 1, 1, 0, 0],
      [0, 768 * 64, 0, 1, 1, 0, 0],
    ])

    // 4E. #1797: GpuCascadeMips disabled gating (min tier), non-vacuous duplicate-encoder guard,
    //     and concurrent unsubmitted caller encoders (encA + encB) via disjoint ring slices.
    const rootRingCyan = applyBrickAttrs(1, -256, 0, 1, 0, bSolidCyan, true)
    const ringLevels = [
      makeMapLevel(0, []),
      makeMapLevel(1, [[0, -256, 0, rootNegY], [1, -256, 0, rootRingCyan]]),
    ]
    const dispatchesBeforeDisable = cascadeMips.stats.dispatches
    cascadeMips.setEnabled(false)
    cascadeMips.markSector(1, 0, -256, 0, rootNegY)
    const disabledBuilt = cascadeMips.dispatch(ringLevels, poolBuf, 16)
    const disabledCheck = {
      built: disabledBuilt,
      pending: cascadeMips.stats.pending,
      pendingInval: cascadeMips.stats.pendingInvalidations,
      dispatchesDelta: cascadeMips.stats.dispatches - dispatchesBeforeDisable,
    }
    cascadeMips.setEnabled(true, ringLevels)
    const extEncA = device.createCommandEncoder({ label: 'p5-ext-mip-enc-a' })
    const extEncB = device.createCommandEncoder({ label: 'p5-ext-mip-enc-b' })
    const origSubmit = device.queue.submit.bind(device.queue)
    let extraSubmits = 0
    device.queue.submit = (...args) => { extraSubmits++; return origSubmit(...args) }
    // Dispatch 1 of 2 pending sectors onto extEncA, then call dispatch AGAIN on extEncA while 1 sector is still pending:
    // duplicate call MUST return 0 and leave pending === 1 untouched.
    const extBuiltA = cascadeMips.dispatch(ringLevels, poolBuf, 1, extEncA)
    const pendingAfterA = cascadeMips.stats.pending
    const dupBuilt = cascadeMips.dispatch(ringLevels, poolBuf, 1, extEncA)
    const pendingAfterDup = cascadeMips.stats.pending
    // Now dispatch the 2nd pending sector onto a second unsubmitted encoder extEncB BEFORE submitting extEncA:
    // disjoint ring slices ensure both encA (red) and encB (cyan) execute with distinct job descriptors.
    const extBuiltB = cascadeMips.dispatch(ringLevels, poolBuf, 1, extEncB)
    device.queue.submit = origSubmit
    origSubmit([extEncA.finish(), extEncB.finish()])
    const [afterExtA, afterExtB] = await queryMips([
      [0, -256 * 64, 0, 1, 1, 0, 0],
      [64, -256 * 64, 0, 1, 1, 0, 0],
    ])
    const extEncCheck = {
      extraSubmits,
      extBuiltA,
      pendingAfterA,
      dupBuilt,
      pendingAfterDup,
      extBuiltB,
      validA: afterExtA.valid,
      redA: afterExtA.albedo[0],
      validB: afterExtB.valid,
      blueB: afterExtB.albedo[2],
    }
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
    const REAL_IN_F32 = 28
    const OUT_STRIDE_F32 = 12
    const cases = [
      { albedo: [0.45, 0.14, 0.08], roughness: 0.88, metallic: 0, emissive: 0, materialClass: 8, mortarMask: 1.0, rainStreak: 0.8, baseDamp: 0.6, sunFade: 0.5, recessContrast: 0.8 },
      { albedo: [0.09, 0.095, 0.105], roughness: 0.92, metallic: 0, emissive: 0, materialClass: 6, upFacing: 1.0, wetness: 0.9, marking: 0.0, ndotv: 0.2 },
      { albedo: [0.75, 0.72, 0.65], roughness: 0.55, metallic: 0, emissive: 0, materialClass: 6, upFacing: 1.0, wetness: 0.9, marking: 1.0, ndotv: 0.2 },
      { albedo: [0.22, 0.38, 0.52], roughness: 0.15, metallic: 0, emissive: 0, materialClass: 11, isTranslucent: 1, ndotv: 0.12 },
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
    dsInBuf.destroy(); dsOutBuf.destroy(); dsReadBuf.destroy()

    // ── Test 6: Real production GPURenderPipeline construction + End-to-end Pass 2 pixel readback ──
    const useF16 = device.features.has('shader-f16')
    const makeProdPipelineCheck = async (surveyedWalls) => {
      const st = new MarchState()
      st.device = device
      st.format = 'rgba16float'
      st.hasCompute = true
      st.canF16 = useF16
      st.canGroundTrails = true
      st.WATER_CAUSTICS_WGSL = WATER_CAUSTICS_WGSL
      st.isPhone = false; st.inlineRefl = true
      st.waterCausticsBinding = waterCausticsBinding
      st.world = {
        stride: 1024,
        levels: Array.from({ length: 6 }, () => ({ grid: [16, 8, 16] })),
        options: {
          grid: [16, 8, 16],
          fine: 0,
          bricks: true,
          pagedCore: wasmMod,
          surveyedWalls,
          fineSun: false,
        },
      }
      createLayouts(st)
      const src = shadeCode(st.world, shadeDepsFor(st, useF16), useF16, false, true)
      const mod = device.createShaderModule({ label: surveyedWalls ? 'p5-prod-sf' : 'p5-prod-base', code: src })
      const info = await mod.getCompilationInfo()
      const errs = info.messages.filter((m) => m.type === 'error').map((m) => `${m.lineNum}:${m.linePos} ${m.message}`)
      const pipe = await shading(st, mod, false, true, false)
      return { errors: errs, pipelineCreated: !!pipe }
    }
    const baseProd = await makeProdPipelineCheck(false)
    const sfProd = await makeProdPipelineCheck(true)
    const phoneProd = await (async () => {
      const st = new MarchState()
      st.device = device
      st.format = 'rgba16float'
      st.hasCompute = true
      st.canF16 = useF16
      st.behind = false
      st.isPhone = true; st.inlineRefl = false
      st.maps = true
      st.fastShadeOn = false
      st.autotileOn = true
      st.gtaoWanted = true
      st.splitReflOn = false
      st.brickSurfaceEnabled = false
      st.groundTrailsEnabled = false
      st.foliageShadeEnabled = false
      st.upperWindowEnabled = true
      st.layeredAsphaltEnabled = false
      st.podiumBoot = false
      st.F = GPUShaderStage.FRAGMENT
      st.shadeExtraConstants = {}
      st.WATER_CAUSTICS_WGSL = WATER_CAUSTICS_WGSL
      st.waterCausticsBinding = waterCausticsBinding
      st.world = {
        stride: 1024,
        levels: Array.from({ length: 6 }, () => ({ grid: [16, 8, 16] })),
        options: { grid: [16, 8, 16], fine: 0, bricks: true, pagedCore: wasmMod, surveyedWalls: true, fineSun: false },
      }
      createLayouts(st)
      const src = shadeCode(st.world, shadeDepsFor(st, useF16), useF16, false, true)
      const mod = device.createShaderModule({ label: 'p5-prod-phone', code: src })
      const info = await mod.getCompilationInfo()
      const errs = info.messages.filter((m) => m.type === 'error').map((m) => `${m.lineNum}:${m.linePos} ${m.message}`)
      const highPipe = await shading(st, mod, false, true, false)
      st.fastShadeOn = true
      st.autotileOn = false
      const minPipe = await shading(st, mod, false, false, false)
      return { errors: errs, highOk: Boolean(highPipe), minOk: Boolean(minPipe) }
    })()

    // Real end-to-end Pass 2 draw + pixel readback through production `marcher()`!
    // Build a 1-sector L0 + 1-sector L1 scene at sector (0,0,0) with:
    //   - z=8 wall: brick (x=0..3), zero-metallic red steel 0x003c1234? -> red matte steel (x=4..7),
    //     cyan neon lamp (x=8..11), asphalt floor at y=0 (x=0..15, z=0..15),
    //     emerald translucent glass pane at z=6 (x=12..15) in front of bright white plaster at z=8 (x=12..15).
    const bSceneBrick = new Uint32Array(64).fill(packSurface(0.84, 0.24, 0.14, 8, 0.88, 0.0, 0.0))
    const bSceneMatteSteel = new Uint32Array(64).fill(packSurface(0.82, 0.22, 0.18, 12, 0.85, 0.0, 0.0))
    const bSceneChromeSteel = new Uint32Array(64).fill(packSurface(0.82, 0.22, 0.18, 12, 0.85, 1.0, 0.0))
    const bSceneNeon = new Uint32Array(64).fill(packSurface(0.06, 0.94, 0.98, 15, 0.22, 0.0, 3.43))
    const bSceneWhite = new Uint32Array(64).fill(packSurface(0.95, 0.95, 0.95, 9, 0.85, 0.0, 0.0))
    const bSceneEmeraldGlass = new Uint32Array(64).fill(packSurface(0.10, 0.92, 0.20, 11, 0.05, 0.0, 0.0, false, true))
    const bSceneAsphalt = new Uint32Array(64).fill(packSurface(0.28, 0.28, 0.30, 6, 0.90, 0.0, 0.0))

    // Put in sector (32, 0, 0) at L0 (cells x=2048..2111) and sector (16, 0, 0) at L1!
    const SX = 32
    applyBrickAttrs(SX, 0, 0, 0, brickIdOf(0, 1, 2), bSceneBrick, true)
    applyBrickAttrs(SX, 0, 0, 0, brickIdOf(1, 1, 2), bSceneMatteSteel, false)
    applyBrickAttrs(SX, 0, 0, 0, brickIdOf(2, 1, 2), bSceneChromeSteel, false)
    applyBrickAttrs(SX, 0, 0, 0, brickIdOf(3, 1, 2), bSceneNeon, false)
    applyBrickAttrs(SX, 0, 0, 0, brickIdOf(4, 1, 2), bSceneWhite, false)
    applyBrickAttrs(SX, 0, 0, 0, brickIdOf(4, 1, 1), bSceneEmeraldGlass, false)
    const rootSceneL0 = applyBrickAttrs(SX, 0, 0, 0, brickIdOf(5, 0, 2), bSceneAsphalt, false)
    // Put identical neon brick in L1 sector (16, 0, 2) at bx=0, by=1, bz=1 -> world coords [2048..2055, 8..15, 264..271],
    // right beyond L0's z=256 boundary so the ray steps from L0 straight into L1!
    const rootSceneL1 = applyBrickAttrs(16, 0, 2, 1, brickIdOf(0, 1, 1), bSceneNeon, true)

    // Create topBuffer matching treeCommonWgsl layout: 64 slots + 2 super-mask + 16 roofs + 1 blockRoof = 83 words/level + 64 fade words.
    const GRID = [4, 4, 4]
    const SLOTS = 64
    const STRIDE = SLOTS + 2 + 16 + 1
    const TOP_WORDS = STRIDE * 2 + SLOTS
    const topHost = new Uint32Array(TOP_WORDS)
    const setTopSector = (lvBase, sx, sy, sz, root) => {
      const lx = ((sx % 4) + 4) % 4
      const ly = ((sy % 4) + 4) % 4
      const lz = ((sz % 4) + 4) % 4
      const slot = lx + 4 * (lz + 4 * ly)
      topHost[lvBase + slot] = root >>> 0
      // Set super-sector occupancy bit (2x2x2 block bit or sector bit; mark all bits set so ray skips nothing)
      topHost[lvBase + SLOTS + 0] = 0xffffffff
      topHost[lvBase + SLOTS + 1] = 0xffffffff
      // Roofs (16 columns) + block roof (1) in world cells above boxMin
      for (let i = 0; i < 17; i++) topHost[lvBase + SLOTS + 2 + i] = 256
    }
    setTopSector(0, SX, 0, 0, rootSceneL0)
    setTopSector(STRIDE, 16, 0, 2, rootSceneL1)
    const topBuf = device.createBuffer({
      label: 'p5-scene-top',
      size: TOP_WORDS * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    })
    device.queue.writeBuffer(topBuf, 0, topHost)

    // Build directional mip for L1 neon sector (16,0,2)!
    const sceneMipLevels = [
      makeMapLevel(0, [[SX, 0, 0, rootSceneL0]]),
      makeMapLevel(1, [[16, 0, 2, rootSceneL1]]),
    ]
    cascadeMips.markSector(1, 16, 0, 2, rootSceneL1)
    cascadeMips.dispatch(sceneMipLevels, poolBuf, 16)

    const synthLevel = (index, ox, oy, oz) => {
      const roof = (oy + GRID[1]) * 64 * (1 << index)
      return {
        index,
        grid: GRID,
        origin: [ox, oy, oz],
        topOrigin: [ox, oy, oz],
        whole: { low: [ox, oy, oz], high: [ox + GRID[0], oy + GRID[1], oz + GRID[2]] },
        unmade: 0,
        roof,
        roofs: [roof, roof, roof, roof],
        boxMin: [ox * 64 * (1 << index), oy * 64 * (1 << index), oz * 64 * (1 << index)],
        boxSize: [GRID[0] * 64, GRID[1] * 64, GRID[2] * 64],
        scale: 1 / (1 << index),
        cells: [ox * 64, oy * 64, oz * 64],
        dirty: false,
        stale: 0,
        isWhole: true,
      }
    }
    const sceneWorld = {
      stride: STRIDE,
      levelOffsets: [0, STRIDE],
      fadeOffset: STRIDE * 2,
      topBuffer: topBuf,
      poolBuffer: poolBuf,
      levels: [synthLevel(0, SX, 0, 0), synthLevel(1, 16, 0, 0)],
      paged: {
        cascadeMipLayout: { mipBase: MIP_BASE, slotMask: MIP_SLOTS - 1, slotCount: MIP_SLOTS, stageEpoch },
      },
      options: {
        grid: GRID,
        fine: 0,
        bricks: true,
        pagedCore: wasmMod,
        surveyedWalls: false,
        fineSun: false,
      },
      flush: () => {},
    }

    const m = await marcher(device, 'rgba16float', sceneWorld, false, false, [64, 64], { layeredAsphalt: false })
    const colorTex = device.createTexture({
      label: 'p5-scene-color',
      size: [64, 64],
      format: 'rgba16float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    })
    const depthTex = device.createTexture({
      label: 'p5-scene-depth',
      size: [64, 64],
      format: 'depth32float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT,
    })
    const renderTarget = {
      color: colorTex.createView(),
      depth: depthTex.createView(),
      size: [64, 64],
    }
    const readCenterPixel = async (eye, target, day, rain = 0, fastShade = false, layeredAsphalt = false, drawFlags = MIRRORS) => {
      m.light([0.2, 0.85, -0.48], day, 0, day > 0.5 ? 1 : 0)
      m.rain = rain
      m.fastShade = fastShade
      m.layeredAsphalt = layeredAsphalt
      const dx = target[0] - eye[0], dy = target[1] - eye[1], dz = target[2] - eye[2]
      const len = Math.hypot(dx, dy, dz) || 1
      const forward = [dx / len, dy / len, dz / len]
      let rx = -forward[2], ry = 0, rz = forward[0]
      const rLen = Math.hypot(rx, ry, rz)
      if (rLen > 1e-4) { rx /= rLen; rz /= rLen } else { rx = 1; ry = 0; rz = 0 }
      const up = [
        forward[1] * rz - forward[2] * ry,
        forward[2] * rx - forward[0] * rz,
        forward[0] * ry - forward[1] * rx,
      ]
      const view = { eye, forward, right: [rx, ry, rz], up, tanHalf: 0.28 }
      const wantMirrors = (drawFlags & MIRRORS) !== 0
      // Trigger & await exact requested shader permutation before readback!
      for (let attempt = 0; attempt < 3; attempt++) {
        const warmEnc = device.createCommandEncoder()
        m.draw(warmEnc, renderTarget, view, drawFlags, 0)
        device.queue.submit([warmEnc.finish()])
        await m.whenWarm()
        if (m.shadeDrawn.wanted && m.shadeDrawn.mirrors === wantMirrors) break
        await device.queue.onSubmittedWorkDone()
      }
      const enc = device.createCommandEncoder()
      m.draw(enc, renderTarget, view, drawFlags, 0)
      const perm = { ...m.shadeDrawn }
      if (!perm.wanted || perm.mirrors !== wantMirrors) throw new Error('Readback still using fallback ' + JSON.stringify(perm))
      const pxBuf = device.createBuffer({ size: 256, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      enc.copyTextureToBuffer({ texture: colorTex, origin: [32, 32, 0] }, { buffer: pxBuf, bytesPerRow: 256 }, [1, 1, 1])
      device.queue.submit([enc.finish()])
      await pxBuf.mapAsync(GPUMapMode.READ)
      const u16 = new Uint16Array(pxBuf.getMappedRange(), 0, 4)
      const rgba = [f16ToF32(u16[0]), f16ToF32(u16[1]), f16ToF32(u16[2]), f16ToF32(u16[3])]
      pxBuf.unmap()
      pxBuf.destroy()
      return { rgba, perm }
    }

    const baseX = SX * 64
    // Verify Day vs Night sky actually changes via real `m.light()` + NIGHT permutation!
    const skyDay = await readCenterPixel([baseX + 2, 20, 3], [baseX + 2, 35, 20], 1.0, 0, false, false)
    const skyNight = await readCenterPixel([baseX + 2, 20, 3], [baseX + 2, 35, 20], 0.0, 0, false, false)
    // Sample real rendered Pass 2 pixels with MIRRORS enabled for each authored material!
    const pxBrick = (await readCenterPixel([baseX + 2, 6.5, 3], [baseX + 2, 6.5, 8], 1.0, 0, false, false)).rgba
    const pxBrickMortar = (await readCenterPixel([baseX + 2, 6.05, 3], [baseX + 2, 6.05, 8], 1.0, 0, false, false)).rgba
    const pxMatteSteel = (await readCenterPixel([baseX + 6, 6.5, 3], [baseX + 6, 6.5, 8], 1.0, 0, false, false)).rgba
    const pxChromeSteel = (await readCenterPixel([baseX + 10, 6.5, 3], [baseX + 10, 6.5, 8], 1.0, 0, false, false)).rgba
    const neonL0DayRes = await readCenterPixel([baseX + 14, 6.5, 3], [baseX + 14, 6.5, 8], 1.0, 0, false, false)
    const neonL0NightRes = await readCenterPixel([baseX + 14, 6.5, 3], [baseX + 14, 6.5, 8], 0.0, 0, false, false)
    const neonL1DayRes = await readCenterPixel([baseX + 4, 12, 240], [baseX + 4, 12, 264], 1.0, 0, false, false)
    const neonL1NightRes = await readCenterPixel([baseX + 4, 12, 240], [baseX + 4, 12, 264], 0.0, 0, false, false)
    // Look through emerald glass pane at z=4..7 toward white plaster at z=8..11 with MIRRORS=1 (exercises litPane + through1!)
    const glassRes = await readCenterPixel([baseX + 18, 6.5, 1], [baseX + 18, 6.5, 8], 1.0, 0, false, false)
    // Dry vs wet basic asphalt with drawFlags=0 (isolating surface wet darkening from sky-mirror puddle reflection)
    // across layeredAsphalt=false, layeredAsphalt=true (surveyedWalls=false), and min (fastShade=true).
    const pxAsphDry = (await readCenterPixel([baseX + 22, 8, 8], [baseX + 22, 4, 10], 1.0, 0.0, false, false, 0)).rgba
    const pxAsphWet = (await readCenterPixel([baseX + 22, 8, 8], [baseX + 22, 4, 10], 1.0, 0.9, false, false, 0)).rgba
    const pxAsphWetLayeredFlag = (await readCenterPixel([baseX + 22, 8, 8], [baseX + 22, 4, 10], 1.0, 0.9, false, true, 0)).rgba
    m.applyQualityFlags({ qualityTier: 'min', fastShade: true, mirrors: false })
    const pxAsphWetMin = (await readCenterPixel([baseX + 22, 8, 8], [baseX + 22, 4, 10], 1.0, 0.9, true, false, 0)).rgba

    // Switch back from fast, plain asphalt to glass under cold fog and night lighting.
    m.applyQualityFlags({ qualityTier: 'high', fastShade: false, mirrors: true })
    m.fog = 0.6
    const fogGlass = await readCenterPixel([baseX + 18, 6.5, 1], [baseX + 18, 6.5, 8], 0)
    m.fog = 0
    const clearGlass = await readCenterPixel([baseX + 18, 6.5, 1], [baseX + 18, 6.5, 8], 0)

    m.destroy()
    colorTex.destroy()
    depthTex.destroy()
    topBuf.destroy()

    // Warm queue-completion wall-clock timing of cs_write_mip_slots and 1080p deferred_surface_eval.
    const benchN = 1920 * 1080
    const benchIn = device.createBuffer({ size: benchN * 16, usage: GPUBufferUsage.STORAGE })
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
      collideCheck: {
        collideA,
        collideB,
        collideSlot,
        tag0Match: (collideWords[0] >>> 0) === collideExpectedTag0,
        tag1Match: (collideWords[1] >>> 0) === collideExpectedTag1,
        collideR,
        collideBCh,
      },
      shareDedup: {
        sameBrickAddr: shareAddrA !== 0 && shareAddrA === shareAddrB,
        shareMipRed,
        shareMipCyan,
        afterUpdateL1,
        afterEvictL1,
        afterCascadeL2,
        afterCascadeL3,
        inRangeNegY,
        outRangePosY,
        disabledCheck,
        extEncCheck,
      },
      mipStats,
      tierOutputs,
      baseProd,
      sfProd,
      phoneProd,
      useF16,
      renderedPixels: {
        skyDay: skyDay.rgba,
        skyNight: skyNight.rgba,
        nightPerm: skyNight.perm,
        glassPerm: glassRes.perm,
        pxBrick,
        pxBrickMortar,
        pxMatteSteel,
        pxChromeSteel,
        pxNeonL0Day: neonL0DayRes.rgba,
        pxNeonL0Night: neonL0NightRes.rgba,
        pxNeonL1Day: neonL1DayRes.rgba,
        pxNeonL1Night: neonL1NightRes.rgba,
        pxEmeraldGlass: glassRes.rgba, fogGlass, clearGlass,
        pxAsphDry,
        pxAsphWet,
        pxAsphWetLayeredFlag,
        pxAsphWetMin,
      },
      vxWallMedianMs: vxSamplesMs[Math.floor(vxSamplesMs.length / 2)],
      mipWallMedianMs: mipSamplesMs[Math.floor(mipSamplesMs.length / 2)],
    }
  })

  // ── Assertions ──
  check(result.validationError === null, `zero WebGPU validation errors (${result.validationError ?? 'clean'})`)
  check(result.baseProd.errors.length === 0 && result.baseProd.pipelineCreated,
    `production march-shade GPURenderPipeline (pagedCore=true, f16=${result.useF16}) builds cleanly with full 4-group layout`)
  check(result.sfProd.errors.length === 0 && result.sfProd.pipelineCreated,
    `production march-shade GPURenderPipeline (pagedCore=true, surveyedWalls=true, f16=${result.useF16}) builds cleanly with full 4-group layout`)
  check(result.phoneProd.errors.length === 0 && result.phoneProd.highOk && result.phoneProd.minOk,
    `phone march-shade GPURenderPipelines (INLINE_REFL=0, SUN_SHADOW_TRACE=0, high+min) compile cleanly with shadeTrace DCE`)

  // Test 1: Arbitrary 65K RGB565/PBR round-trip
  const u = result.unpackedT1
  const brickAlbedoErr = Math.max(
    Math.abs(u[0] - (Math.round(0.73 * 31) / 31) ** 2.2),
    Math.abs(u[1] - (Math.round(0.29 * 63) / 63) ** 2.2),
    Math.abs(u[2] - (Math.round(0.19 * 31) / 31) ** 2.2),
  )
  check(brickAlbedoErr < 0.005 && Math.abs(u[3] - 0.8711) < 0.02 && u[6] === 8,
    `GPU unpacks authored RGB565 brick albedo (err=${brickAlbedoErr.toFixed(5)}), sqrt(r) rough=${u[3].toFixed(3)}, mat=${u[6]}`)
  check(u[2 * 8 + 4] > 0.9 && u[2 * 8 + 3] < 0.14 && u[2 * 8 + 6] === 12,
    `GPU unpacks authored chrome steel metallic=${u[2 * 8 + 4].toFixed(2)}, rough=${u[2 * 8 + 3].toFixed(3)}`)
  check(u[3 * 8 + 5] > 3.2 && u[3 * 8 + 2] > 0.85 && u[3 * 8 + 6] === 15,
    `GPU unpacks authored cyan neon HDR emissive=${u[3 * 8 + 5].toFixed(2)} and blue=${u[3 * 8 + 2].toFixed(2)}`)
  check(u[4 * 8 + 3] < 0.07 && u[4 * 8 + 7] === 1 && u[4 * 8 + 6] === 11,
    `GPU unpacks translucent glass rough=${u[4 * 8 + 3].toFixed(3)}, translucent=${u[4 * 8 + 7]}`)
  check(u[5 * 8 + 4] === 0 && u[5 * 8 + 6] === 12,
    `GPU unpacks zero-metallic authored steel 0x003c1234 with metallic=${u[5 * 8 + 4]} (not forced to 0.65)`)

  // Test 2 & 3: 6-face anisotropic, emissive, & planar glass L1 -> L5
  const [mPX, mNX, mPY, mHalfZ, mFlatG, mJaggedG, mNeon, mL2, gL1, gL2, gL3, gL4, gL5, mGlowG] = result.mipSamples
  check(result.dispatchedCount === 7 && result.mipSamples.every((s) => s.valid),
    `GpuCascadeMips built valid directional mips across L1..L5 (${result.dispatchedCount} sectors, valid=${result.mipSamples.map((s) => s.valid ? 1 : 0).join('')})`)
  check(mPX.albedo[0] > 0.45 && mPX.albedo[0] > mPX.albedo[2] * 5.0
    && mNX.albedo[2] > 0.40 && mPY.albedo[0] < 0.04 && mPY.albedo[1] < 0.04,
    `6-face anisotropic separation: +X terra R=${mPX.albedo[0].toFixed(2)}, -X cream B=${mNX.albedo[2].toFixed(2)}, +Y roof R=${mPY.albedo[0].toFixed(3)}`)
  check(Math.abs(mHalfZ.opacity - 0.5) < 0.02 && mHalfZ.albedo[2] > 0.80 && mHalfZ.albedo[1] > 0.70,
    `half-filled +Z face preserves opacity=${mHalfZ.opacity.toFixed(2)} with bright cyan (${mHalfZ.albedo.map((v) => v.toFixed(2))}) and zero dark-edge bleed`)
  check(mFlatG.sggxRough < 0.06 && mJaggedG.sggxRough > 0.55 && mJaggedG.sggxRough > mFlatG.sggxRough + 0.50,
    `SGGX roughness keeps flat glass crisp (${mFlatG.sggxRough.toFixed(3)}) and broadens mullioned glass (${mJaggedG.sggxRough.toFixed(3)})`)
  const glassRoughs = [gL1, gL2, gL3, gL4, gL5].map((g) => g.sggxRough)
  check(glassRoughs.every((r) => r <= 0.06),
    `planar 4-octant glass stays crisp across ALL cascades L1..L5 (${glassRoughs.map((r) => r.toFixed(3)).join(', ')})`)
  check(mL2.valid && mL2.emissive > 0.25,
    `hierarchical L1 -> L2 directional mip preserves emissive (${mL2.emissive.toFixed(2)})`)
  check(mNeon.emissive > 0.55 && mNeon.emissiveTint[2] > 0.85 && mNeon.emissiveTint[1] > 0.75 && mNeon.emissiveTint[0] < 0.05,
    `emissive preservation: energy=${mNeon.emissive.toFixed(2)}, undiluted cyan tint=(${mNeon.emissiveTint.map((v) => v.toFixed(2))})`)
  // Single-attribute (mode==0) 2-layer translucent emissive glass brick parity (opacity=0.6975, emi=3.5429, planar SGGX, #2855).
  check(mGlowG.valid && Math.abs(mGlowG.opacity - 0.6975) < 0.015 && Math.abs(mGlowG.emissive - 3.5429) < 0.05
    && mGlowG.sggxConc > 0.95 && mGlowG.recessContrast > 0.30,
    `mode==0 translucent emissive glass fast path matches Crassin/SGGX/recess (op=${mGlowG.opacity.toFixed(3)}, emi=${mGlowG.emissive.toFixed(2)}, conc=${mGlowG.sggxConc.toFixed(2)}, recess=${mGlowG.recessContrast.toFixed(2)})`)
  const mipWgslSrc = readFileSync(new URL('../page/paged-cascade-mips-wgsl.ts', import.meta.url), 'utf8')
  check(mipWgslSrc.includes('var<workgroup> shFaceColOp:') && mipWgslSrc.includes('fn mipOpenIn12(') && !/struct\s+BrickMipData\b/.test(mipWgslSrc),
    'paged-cascade-mips uses zero-lmem workgroup shared octant reduction and bitwise geometry (#2855)')

  // Test 4: Forced hash-collision race-freedom, Share::Brick isolation, eviction & budget=1 transitive cascade
  const cc = result.collideCheck
  check(cc.collideA >= 0 && cc.collideB > cc.collideA && cc.tag0Match && cc.tag1Match && cc.collideBCh > 0.85 && cc.collideR < 0.15,
    `forced hash collision (bricks ${cc.collideA} & ${cc.collideB} -> slot ${cc.collideSlot}) resolved deterministically with zero torn payload`)
  const sd = result.shareDedup
  check(sd.sameBrickAddr
    && sd.shareMipRed.valid && sd.shareMipRed.albedo[0] > 0.80 && sd.shareMipRed.albedo[2] < 0.05
    && sd.shareMipCyan.valid && sd.shareMipCyan.albedo[2] > 0.80 && sd.shareMipCyan.albedo[0] < 0.05,
    'Share::Brick-deduplicated L1 sectors sharing one brickAddr keep distinct red vs cyan directional mips')
  check(!sd.afterEvictL1.valid
    && sd.afterUpdateL1.valid && sd.afterUpdateL1.albedo[2] > 0.80
    && sd.afterCascadeL2.valid && sd.afterCascadeL2.albedo[2] > 0.80
    && sd.afterCascadeL3.valid && sd.afterCascadeL3.albedo[2] > 0.80,
    `eviction invalidates stale slots and budget=1 dispatches propagate L0 -> L1 -> L2 -> L3 cleanly (evict=${sd.afterEvictL1.valid}, L1=${sd.afterUpdateL1.valid}/${sd.afterUpdateL1.albedo[2].toFixed(2)}, L2=${sd.afterCascadeL2.valid}/${sd.afterCascadeL2.albedo[2].toFixed(2)}, L3=${sd.afterCascadeL3.valid}/${sd.afterCascadeL3.albedo[2].toFixed(2)})`)
  check(sd.inRangeNegY.valid && sd.inRangeNegY.albedo[0] > 0.80 && !sd.outRangePosY.valid,
    `out-of-range mip coord (0,768,0) fails closed without aliasing in-range (0,-256,0)`)
  check(sd.disabledCheck.built === 0 && sd.disabledCheck.pending === 0 && sd.disabledCheck.pendingInval === 0 && sd.disabledCheck.dispatchesDelta === 0,
    `GpuCascadeMips setEnabled(false) drains queues and skips all dispatches on min tier (#1797)`)
  check(sd.extEncCheck.extraSubmits === 0
    && sd.extEncCheck.extBuiltA === 1 && sd.extEncCheck.pendingAfterA === 1
    && sd.extEncCheck.dupBuilt === 0 && sd.extEncCheck.pendingAfterDup === 1
    && sd.extEncCheck.extBuiltB === 1
    && sd.extEncCheck.validA && sd.extEncCheck.redA > 0.80
    && sd.extEncCheck.validB && sd.extEncCheck.blueB > 0.80,
    `GpuCascadeMips guards same-encoder reuse (pending=${sd.extEncCheck.pendingAfterDup}) and isolates concurrent unsubmitted encoders encA/encB via ring slots with 0 extra queue.submit (#1797)`)

  // Test 5: .vxshader deferred_surface tiers
  const to = result.tierOutputs
  check(Math.abs(to.min[0].albedo[0] - 0.45) < 1e-4 && Math.abs(to.min[0].roughness - 0.88) < 1e-4,
    'min tier guards micro-detail, weathering, and recess OFF on brick')
  check(to.med[0].albedo[1] > to.min[0].albedo[1] + 0.05 && to.med[0].roughness > to.min[0].roughness,
    'med tier enables brick mortar micro-detail layer')
  check(to.high[0].albedo[0] < to.med[0].albedo[0] - 0.03,
    'high tier enables weathering layer (rain streaks + base damp + sun-fade)')
  check(to.ultra[0].albedo[0] < to.high[0].albedo[0] - 0.03 && Math.abs(to.phone_ultra[0].albedo[0] - to.high[0].albedo[0]) < 0.015,
    'ultra tier enables correlated recess contrast while phone/constrained caps it cleanly')
  check(Math.abs(to.min[1].roughness - 0.92) < 1e-4
    && to.med[1].roughness < 0.35 && to.med[1].albedo[0] < to.min[1].albedo[0] * 0.8
    && Math.abs(to.high[2].albedo[0] - 0.75) < 1e-4 && Math.abs(to.high[2].roughness - 0.55) < 1e-4,
    'wet asphalt layer darkens/smooths unmarked road on med+ while keeping lane markings protected')
  check(to.min[3].sheen > 0.15 && to.high[3].sheen > to.min[3].sheen && to.high[3].roughness <= 0.051,
    `glass optics layer scales grazing Fresnel sheen (min=${to.min[3].sheen.toFixed(2)}, high=${to.high[3].sheen.toFixed(2)})`)
  check(to.high[4].emissiveColor[2] > 2.0 && to.high[4].emissiveColor[0] < 0.1,
    `emissive_preserve layer retains undiluted cyan HDR color=(${to.high[4].emissiveColor.map((v) => v.toFixed(2))})`)

  // Test 6: End-to-end Pass 2 rendered pixel checks (verified real permutations: MIRRORS, NIGHT, basic asphalt)
  const px = result.renderedPixels
  const fmt = (c) => c.slice(0, 3).map((v) => v.toFixed(2)).join(',')
  check(px.glassPerm.mirrors && px.nightPerm.localLights && px.skyDay[2] > px.skyNight[2] * 3.0,
    `Pass 2 verified active permutations (MIRRORS=${px.glassPerm.mirrors}, NIGHT=${px.nightPerm.localLights}, skyDay=${fmt(px.skyDay)} vs skyNight=${fmt(px.skyNight)})`)
  check(px.pxBrick[0] > px.pxBrick[2] * 3.0 && px.pxBrick[0] > 0.12 && px.pxBrickMortar[2] > px.pxBrick[2] * 2.0,
    `Pass 2 rendered authored RGB565 brick=(${fmt(px.pxBrick)}) and .vxshader mortar joint=(${fmt(px.pxBrickMortar)})`)
  check(px.pxMatteSteel[0] > px.pxMatteSteel[2] * 3.0 && px.pxMatteSteel[0] > px.pxChromeSteel[0] * 1.4,
    `Pass 2 respects zero-metallic steel (${fmt(px.pxMatteSteel)}) vs metallic steel at same r=0.85 (${fmt(px.pxChromeSteel)})`)
  check(px.pxNeonL0Day[2] > 3.0 && px.pxNeonL0Night[2] > 3.0
    && px.pxNeonL0Day[2] > px.pxNeonL0Day[0] * 5.0
    && Math.abs(px.pxNeonL0Night[2] - px.pxNeonL0Day[2]) < px.pxNeonL0Day[2] * 0.35,
    `Pass 2 L0 authored neon emits consistently day (${fmt(px.pxNeonL0Day)}) & night (${fmt(px.pxNeonL0Night)}) without suppression or doubling`)
  check(px.pxNeonL1Day[2] > 3.0 && px.pxNeonL1Night[2] > 3.0
    && Math.abs(px.pxNeonL1Night[2] - px.pxNeonL1Day[2]) < px.pxNeonL1Day[2] * 0.35,
    `Pass 2 L1 directional-mip neon emits consistently day (${fmt(px.pxNeonL1Day)}) & night (${fmt(px.pxNeonL1Night)}) without night doubling`)
  check([px.fogGlass, px.clearGlass].every(v => v.perm.localLights && v.perm.mirrors && v.rgba.every(Number.isFinite))
    && px.fogGlass.perm.key !== px.clearGlass.perm.key,
    'Min to High draws the requested night glass both in fog and after clearing it')
  check(px.pxEmeraldGlass[1] > px.pxEmeraldGlass[0] * 1.8 && px.pxEmeraldGlass[1] > px.pxEmeraldGlass[2] * 1.3,
    `Pass 2 MIRRORS transmissive glass pane transmits authored emerald RGB565 tint=(${fmt(px.pxEmeraldGlass)})`)
  // Compare med+ (.vxshader wet_asphalt) with layeredAsphalt=false AND layeredAsphalt=true (surveyedWalls=false)
  // vs min (legacy single wet fallback) at SAME rain=0.9: wetness is applied ONCE and never disappears!
  const wetVsMin = px.pxAsphWet[0] / Math.max(px.pxAsphWetMin[0], 1e-4)
  const wetLayeredVsMin = px.pxAsphWetLayeredFlag[0] / Math.max(px.pxAsphWetMin[0], 1e-4)
  check(px.pxAsphWet[0] < px.pxAsphDry[0] * 0.50 && px.pxAsphWetLayeredFlag[0] < px.pxAsphDry[0] * 0.50
    && wetVsMin > 0.60 && wetVsMin < 1.15 && wetLayeredVsMin > 0.45 && wetLayeredVsMin < 1.15,
    `Pass 2 basic wet asphalt darkens once on both layeredAsphalt=false/true (wet/min=${wetVsMin.toFixed(2)}, layeredFlag/min=${wetLayeredVsMin.toFixed(2)}; dry=${fmt(px.pxAsphDry)}, wet=${fmt(px.pxAsphWet)}, wetMin=${fmt(px.pxAsphWetMin)})`)

  // Honest queue-completion wall-clock timing
  check(result.vxWallMedianMs < 10.0 && result.mipWallMedianMs < 8.0,
    `GPU queue-completion wall medians (${result.adapter}): 1080p deferred_surface_eval=${result.vxWallMedianMs.toFixed(2)} ms, L1+L2 directional mips=${result.mipWallMedianMs.toFixed(2)} ms`)

  console.log(`  adapter=${result.adapter} | wall-clock 1080p .vxshader=${result.vxWallMedianMs.toFixed(2)} ms | wall-clock L1+L2 dir-mips=${result.mipWallMedianMs.toFixed(2)} ms | mipSlots=${result.mipStats.slotCount} (${result.mipStats.mipBytes} B)`)
  await page.close()
} catch (e) {
  failures.push(e.stack ?? String(e))
}

await finish('phase5-surfaces-gpu')
