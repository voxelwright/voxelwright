// Real headless Chrome WebGPU verification for Lane 1A (#601):
//   1. Compacted material-split reflection indirect worklist (`cs_refl_classify` -> `cs_refl_trace` -> `cs_refl_denoise`):
//      - Matte-only scene dispatches 0 reflection workgroups (`count === 0`, `wgX === 0`).
//      - Mixed matte + glass/steel scene compacts strictly to reflective tiles, matches inline reflection parity,
//        and measures GPU timing speedup vs inline reflection path.
//   2. 2x2 Bayer temporal rough GGX convergence + `visSurfTag` plane-ID anti-bleed + clean history reset.
//   3. Wet rainwater puddles & animated ripples on open sky-exposed `faceIdx == 3` vs physically dry rain shadow
//      under an overhead concrete overhang.
//   4. Coarse-to-edge soft sun shadow penumbras: smooth multi-pixel transition, tall blocker wider than low contact
//      blocker, and zero thin-wall bleed across `visSurfTag` planes.
//   5. Analytic cell-local micro-bevel normal softening, GTAO-driven crevice grime, and cell-thickness backlit
//      subsurface scattering glow on thin foliage canopies and thin fabric awnings.
//   6. Dynamic resolution stability (`640x360 -> 960x540 -> 1280x720 -> 640x360`): 0 reallocs, 0 WebGPU faults,
//      0 NaN/Inf/negative pixels.
//
//   node engine/test/split-shade.mjs
import { start } from './kit.mjs'
import { servePagedSectors } from './lib/paged-sectors.mjs'

const { url, page: open, check, finish } = await start()

try {
  const page = await open({ size: [1280, 720], dpr: 1 })
  await servePagedSectors(page)
  await page.route('**/probe-split-shade', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      },
      body: '<!doctype html><meta charset="utf-8"><title>Split Shade & Reflections Probe</title>',
    }),
  )
  await page.goto(`${url}/probe-split-shade`)

  const results = await page.evaluate(async () => {
    /** @type {any} */
    const gpuMod = await import('/probe/gpu.ts')
    /** @type {any} */
    const marchMod = await import('/page/march.ts')

    const { pagedSectors } = await import('/paged-sectors.js')
    const coreModule = await WebAssembly.compileStreaming(fetch('/page/core.wasm'))

    const gpu = await gpuMod.openGpu()
    const { device } = gpu
    const fmt = 'rgba16float'
    const { SHADOWS, MIRRORS, FLAT, marcher } = marchMod

    // ── Synthetic voxel world, its sectors encoded by the core and its top grid laid out as treeCommonWgsl reads it ──
    const GRID = [4, 4, 4]
    const SLOTS = GRID[0] * GRID[1] * GRID[2]
    const SUPER = (SLOTS / 64) * 2
    const ROOFS_OFF = SLOTS + SUPER
    const BLOCK_ROOFS_OFF = ROOFS_OFF + GRID[0] * GRID[2]
    const STRIDE = BLOCK_ROOFS_OFF + (GRID[0] * GRID[2]) / 16

    const POOL_WORDS = 1 << 19
    const poolBuffer = device.createBuffer({ size: POOL_WORDS * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
    const topBuffer = device.createBuffer({ size: STRIDE * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
    const levelState = {
      index: 0,
      grid: GRID,
      origin: [0, 0, 0],
      whole: { low: [0, 0, 0], high: [...GRID] },
      roof: 0,
      roofs: [0, 0, 0, 0],
    }
    const world = {
      options: { grid: GRID, levels: 1, poolWords: POOL_WORDS, surveyedWalls: false, bricks: false, fineSun: false, fine: 0, workers: 0 },
      levels: [levelState],
      stride: STRIDE,
      poolBuffer,
      topBuffer,
      flush() {},
    }

    function uploadWorld(fillFn) {
      const sectors = new Map()
      const keyOf = (sx, sy, sz) => sx + 4 * (sz + 4 * sy)
      const ensure = (sx, sy, sz) => {
        const k = keyOf(sx, sy, sz)
        let arr = sectors.get(k)
        if (!arr) { arr = new Uint16Array(64 * 64 * 64); sectors.set(k, arr) }
        return arr
      }
      const setCell = (x, y, z, kind) => {
        if (x < 0 || x >= 256 || y < 0 || y >= 256 || z < 0 || z >= 256) return
        const sx = x >> 6, sy = y >> 6, sz = z >> 6
        const arr = ensure(sx, sy, sz)
        arr[((y & 63) * 64 + (z & 63)) * 64 + (x & 63)] = kind & 0xffff
      }
      const fillBox = (x0, y0, z0, x1, y1, z1, kind) => {
        const xa = Math.max(0, x0), xb = Math.min(256, x1)
        const ya = Math.max(0, y0), yb = Math.min(256, y1)
        const za = Math.max(0, z0), zb = Math.min(256, z1)
        for (let y = ya; y < yb; y++) {
          for (let z = za; z < zb; z++) {
            for (let x = xa; x < xb; x++) setCell(x, y, z, kind)
          }
        }
      }
      fillFn({ setCell, fillBox })

      const top = new Uint32Array(STRIDE)
      const topI32 = new Int32Array(top.buffer)
      for (let i = 0; i < GRID[0] * GRID[2]; i++) topI32[ROOFS_OFF + i] = -1000000
      topI32[BLOCK_ROOFS_OFF] = -1000000

      const pages = pagedSectors(coreModule, POOL_WORDS)
      let maxRoof = -1000000
      for (let sy = 0; sy < 4; sy++) {
        for (let sz = 0; sz < 4; sz++) {
          for (let sx = 0; sx < 4; sx++) {
            const arr = sectors.get(keyOf(sx, sy, sz))
            if (!arr) continue
            const enc = pages.put(arr, [sx, sy, sz])
            if (!enc) continue
            const slot = sx + 4 * (sz + 4 * sy)
            top[slot] = enc.root
            if (slot < 32) top[SLOTS] |= (1 << slot) >>> 0
            else top[SLOTS + 1] |= (1 << (slot - 32)) >>> 0
            const topY = sy * 64 + enc.high
            const colIdx = ROOFS_OFF + sx + 4 * sz
            if (topY > topI32[colIdx]) topI32[colIdx] = topY
            if (topY > maxRoof) maxRoof = topY
          }
        }
      }
      topI32[BLOCK_ROOFS_OFF] = maxRoof
      levelState.roof = maxRoof
      levelState.roofs = [maxRoof, maxRoof, maxRoof, maxRoof]
      pages.flush((at, words) => device.queue.writeBuffer(poolBuffer, at * 4, words))
      device.queue.writeBuffer(topBuffer, 0, top)
    }

    function lookAt(eye, target, tanHalf = 0.55) {
      let fx = target[0] - eye[0], fy = target[1] - eye[1], fz = target[2] - eye[2]
      const fl = Math.hypot(fx, fy, fz) || 1
      fx /= fl; fy /= fl; fz /= fl
      let rx = -fz, ry = 0, rz = fx
      const rl = Math.hypot(rx, ry, rz) || 1
      rx /= rl; ry /= rl; rz /= rl
      const ux = ry * fz - rz * fy
      const uy = rz * fx - rx * fz
      const uz = rx * fy - ry * fx
      return { eye, forward: [fx, fy, fz], right: [rx, ry, rz], up: [ux, uy, uz], tanHalf }
    }

    const m = await marcher(device, fmt, world, false, false, [1280, 720])
    const maxTarget = gpuMod.offscreen(gpu, [1280, 720], fmt)

    // rgba16float readback helper (IEEE f16 -> f32 with NaN/Inf detection).
    const f16ToF32 = (h) => {
      const s = (h >> 15) ? -1 : 1
      const e = (h >> 10) & 31
      const mant = h & 1023
      if (e === 0) return s * (mant / 1024) * (2 ** -14)
      if (e === 31) return mant === 0 ? s * Infinity : NaN
      return s * (1 + mant / 1024) * (2 ** (e - 15))
    }

    const rbRow = Math.ceil((1280 * 8) / 256) * 256
    const rbBuf = device.createBuffer({ size: rbRow * 720, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })

    async function drawAndRead(view, size, flags, time, extra) {
      const [w, h] = size
      const to = { ...maxTarget, size, allocSize: [1280, 720] }
      const enc = device.createCommandEncoder()
      m.draw(enc, to, view, flags, time, undefined, undefined, undefined, extra)
      const rowBytes = Math.ceil((w * 8) / 256) * 256
      enc.copyTextureToBuffer({ texture: maxTarget.texture }, { buffer: rbBuf, bytesPerRow: rowBytes }, [w, h])
      device.queue.submit([enc.finish()])
      await rbBuf.mapAsync(GPUMapMode.READ, 0, rowBytes * h)
      const u16 = new Uint16Array(rbBuf.getMappedRange(0, rowBytes * h).slice(0))
      rbBuf.unmap()
      const stride = rowBytes / 2
      const rgb = new Float32Array(w * h * 3)
      let nonFinite = 0, neg = 0
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const si = y * stride + x * 4
          const di = (y * w + x) * 3
          const r = f16ToF32(u16[si])
          const g = f16ToF32(u16[si + 1])
          const b = f16ToF32(u16[si + 2])
          if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) nonFinite++
          else if (r < -1e-4 || g < -1e-4 || b < -1e-4) neg++
          rgb[di] = r; rgb[di + 1] = g; rgb[di + 2] = b
        }
      }
      return { rgb, w, h, nonFinite, neg }
    }

    async function ensureModeReady(wantSplit, view, size, flags, time) {
      m.splitRefl = wantSplit
      const deadline = performance.now() + 60_000
      while (performance.now() < deadline) {
        const to = { ...maxTarget, size, allocSize: [1280, 720] }
        const enc = device.createCommandEncoder()
        m.draw(enc, to, view, flags, time, undefined, undefined, undefined, { resetHistory: true, reflFrame: 0 })
        device.queue.submit([enc.finish()])
        await device.queue.onSubmittedWorkDone()
        // `wanted`: not another variant standing in while the one asked for compiles (with the maps off it is one of its own).
        if (m.glassReady && m.reflRan === wantSplit && m.shadeDrawn.wanted) return true
        await new Promise((r) => setTimeout(r, 60))
      }
      return m.glassReady && m.reflRan === wantSplit && m.shadeDrawn.wanted
    }

    function regionMean(img, x0, y0, x1, y1) {
      let r = 0, g = 0, b = 0, n = 0
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * img.w + x) * 3
          r += img.rgb[i]; g += img.rgb[i + 1]; b += img.rgb[i + 2]; n++
        }
      }
      const inv = n ? 1 / n : 0
      const mr = r * inv, mg = g * inv, mb = b * inv
      return { r: mr, g: mg, b: mb, luma: 0.2126 * mr + 0.7152 * mg + 0.0722 * mb }
    }

    function regionRmse(a, b, x0, y0, x1, y1) {
      let s = 0, n = 0
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * a.w + x) * 3
          for (let c = 0; c < 3; c++) {
            const d = a.rgb[i + c] - b.rgb[i + c]
            s += d * d
          }
          n += 3
        }
      }
      return Math.sqrt(s / Math.max(n, 1))
    }

    async function rebuildSunMaps(view) {
      // A tend answers 0 when every tile is drawn and also while its pipeline still compiles, so wait for the pipeline
      // first: the loop below stops at 0 and would leave the maps empty.
      const deadline = performance.now() + 60_000
      while (!m.sunComputeStats) {
        if (performance.now() > deadline) throw new Error('the sun map pipeline never compiled')
        m.tend(device.createCommandEncoder(), view, true, 64)
        await new Promise((r) => setTimeout(r, 60))
      }
      m.sun.spoil({ box: [0, 0, 0, 256, 256, 256] })
      for (let pass = 0; pass < 16; pass++) {
        const enc = device.createCommandEncoder()
        const n = m.tend(enc, view, true, 64)
        device.queue.submit([enc.finish()])
        if (n === 0) break
      }
      await device.queue.onSubmittedWorkDone()
    }

    // Material constants (kinds.rs):
    const ASPHALT = 6
    const CONCRETE = 7
    const BRICK = 8
    const PLASTER = 9
    const GLASS = 11
    const STEEL = 12
    const LEAVES = 13
    const LAMP_WARM = 15 | (46 << 8)
    const WHITE_PLASTER = PLASTER | (1 << 8)
    const DARK_PLASTER = PLASTER | (14 << 8)
    const RED_PLASTER = PLASTER | (16 << 8) // hue 0 bright red
    const BLUE_PLASTER = PLASTER | (16 + 15 * 10 + 4 << 8)

    const out = {}

    // ═════════════════════════════════════════════════════════════════════════
    // 1. COMPACTED REFLECTION WORKLIST + PARITY + SPEEDUP VS INLINE
    // ═════════════════════════════════════════════════════════════════════════
    m.rain = 0
    m.cloud = 0
    m.fog = 0
    m.maps = false
    m.light([0.35, 0.80, 0.48], 1, 0, 1)

    // 1a: Matte-only scene -> 0 active reflection tiles, 0 indirect workgroups.
    uploadWorld(({ fillBox }) => {
      fillBox(0, 0, 0, 128, 12, 128, CONCRETE)
      fillBox(0, 12, 70, 128, 60, 74, BRICK)
    })
    const matteView = lookAt([64, 24, 32], [64, 24, 70])
    const splitReady = await ensureModeReady(true, matteView, [640, 360], SHADOWS | MIRRORS, 1.0)
    const matteImg = await drawAndRead(matteView, [640, 360], SHADOWS | MIRRORS, 1.0, { reflFrame: 0, resetHistory: true })
    const matteStats = await m.readReflWorklistStats()

    // 1b: Mixed matte + mirror glass + bright red wall behind camera -> parity & worklist compaction.
    uploadWorld(({ fillBox }) => {
      fillBox(0, 0, 0, 128, 12, 128, CONCRETE)
      // Left & right matte walls framing a center mirror glass facade (~22% of frame).
      fillBox(0, 12, 64, 48, 56, 68, BRICK)
      fillBox(80, 12, 64, 128, 56, 68, BRICK)
      fillBox(48, 12, 64, 80, 52, 68, GLASS | 128) // polished opaque-backed glass mirror
      fillBox(48, 12, 68, 80, 52, 70, CONCRETE)
      // A sunlit red wall behind the camera for the glass to mirror. Painted, because its colour index means one colour on
      // both paths: for a lamp or an unpainted cell the inline path reads the brick's own surface and the split pass reads
      // the material table, and the two differ by about 8 % (#1905).
      fillBox(20, 12, 12, 108, 64, 14, RED_PLASTER)
    })
    const mixedView = lookAt([64, 28, 28], [64, 28, 64])
    await ensureModeReady(true, mixedView, [640, 360], SHADOWS | MIRRORS, 1.0)
    const mixedSplit = await drawAndRead(mixedView, [640, 360], SHADOWS | MIRRORS, 1.0, { reflFrame: 0, resetHistory: true })
    const mixedStats = await m.readReflWorklistStats()

    const inlineReady = await ensureModeReady(false, mixedView, [640, 360], SHADOWS | MIRRORS, 1.0)
    const mixedInline = await drawAndRead(mixedView, [640, 360], SHADOWS | MIRRORS, 1.0, { reflFrame: 0, resetHistory: true })

    const matteParityRmse = regionRmse(mixedSplit, mixedInline, 40, 110, 160, 260)
    const mirrorParityRmse = regionRmse(mixedSplit, mixedInline, 250, 120, 390, 240)
    const splitMirrorMean = regionMean(mixedSplit, 250, 120, 390, 240)
    const inlineMirrorMean = regionMean(mixedInline, 250, 120, 390, 240)

    // 1b': the same glass facing a lamp, still with the inline pipeline on. The two paths may differ by the lamp's stored
    // surface (#1905, whose fix tightens the 15 % below), but a lamp that stops glowing in either one is a fault.
    uploadWorld(({ fillBox }) => {
      fillBox(0, 0, 0, 128, 12, 128, CONCRETE)
      fillBox(48, 12, 64, 80, 52, 68, GLASS | 128)
      fillBox(48, 12, 68, 80, 52, 70, CONCRETE)
      fillBox(20, 12, 12, 108, 64, 14, LAMP_WARM)
    })
    const lampInline = regionMean(await drawAndRead(mixedView, [640, 360], SHADOWS | MIRRORS, 1.0, { reflFrame: 0, resetHistory: true }), 250, 120, 390, 240)
    const lampSplitReady = await ensureModeReady(true, mixedView, [640, 360], SHADOWS | MIRRORS, 1.0)
    const lampSplit = regionMean(await drawAndRead(mixedView, [640, 360], SHADOWS | MIRRORS, 1.0, { reflFrame: 0, resetHistory: true }), 250, 120, 390, 240)

    // 1c: Speedup benchmark at 1280x720 on mostly-matte + small reflective window strip (~10% reflective).
    uploadWorld(({ fillBox }) => {
      fillBox(0, 0, 0, 128, 12, 128, CONCRETE)
      fillBox(0, 12, 64, 54, 62, 68, BRICK)
      fillBox(74, 12, 64, 128, 62, 68, BRICK)
      fillBox(54, 12, 64, 74, 46, 66, GLASS | 128)
      fillBox(54, 12, 66, 74, 46, 68, CONCRETE)
      fillBox(10, 12, 10, 118, 64, 12, RED_PLASTER)
    })
    const benchView = lookAt([64, 28, 24], [64, 28, 64])
    const benchSize = [1280, 720]
    const benchTo = { ...maxTarget, size: benchSize, allocSize: [1280, 720] }

    async function benchMode(wantSplit, iters = 16) {
      await ensureModeReady(wantSplit, benchView, benchSize, SHADOWS | MIRRORS, 1.0)
      // Warm 4 frames
      for (let i = 0; i < 4; i++) {
        const enc = device.createCommandEncoder()
        m.draw(enc, benchTo, benchView, SHADOWS | MIRRORS, 1.0, undefined, undefined, undefined, { reflFrame: i })
        device.queue.submit([enc.finish()])
      }
      await device.queue.onSubmittedWorkDone()

      if (gpu.clock) {
        const samples = []
        for (let i = 0; i < iters; i++) {
          const enc = device.createCommandEncoder()
          m.draw(enc, benchTo, benchView, SHADOWS | MIRRORS, 1.0, gpu.clock.writes(0, 1), undefined, undefined, { reflFrame: i })
          gpu.clock.resolve(enc, 2)
          device.queue.submit([enc.finish()])
          await device.queue.onSubmittedWorkDone()
          await gpu.clock.read()
          const ms = gpu.clock.ms(0, 1)
          if (ms !== null && Number.isFinite(ms)) samples.push(ms)
        }
        if (samples.length >= 4) {
          samples.sort((a, b) => a - b)
          return { ms: samples[samples.length >> 1], method: 'gpu-timestamp', samples: samples.length }
        }
      }
      // Fallback: batched GPU submit wall-clock timing (strictly GPU-drained).
      const t0 = performance.now()
      for (let i = 0; i < iters; i++) {
        const enc = device.createCommandEncoder()
        m.draw(enc, benchTo, benchView, SHADOWS | MIRRORS, 1.0, undefined, undefined, undefined, { reflFrame: i })
        device.queue.submit([enc.finish()])
      }
      await device.queue.onSubmittedWorkDone()
      return { ms: (performance.now() - t0) / iters, method: 'gpu-batch-wall', samples: iters }
    }

    const splitBench = await benchMode(true, 14)
    const inlineBench = await benchMode(false, 14)
    await ensureModeReady(true, benchView, benchSize, SHADOWS | MIRRORS, 1.0)
    const benchStats = await m.readReflWorklistStats()

    out.worklist = {
      splitReady,
      inlineReady,
      matteStats,
      matteNonFinite: matteImg.nonFinite,
      mixedStats,
      matteParityRmse,
      mirrorParityRmse,
      splitMirrorMean,
      inlineMirrorMean,
      lampSplitReady,
      lampSplit,
      lampInline,
      splitBench,
      inlineBench,
      benchStats,
    }

    // ═════════════════════════════════════════════════════════════════════════
    // 2. 2x2 BAYER TEMPORAL ROUGH GGX CONVERGENCE + visSurfTag ANTI-BLEED
    // ═════════════════════════════════════════════════════════════════════════
    // Camera faces -Z so +X is screen-right and -X is screen-left.
    // Sun behind steel walls (-Z) so direct sunlight doesn't wash out rough GGX reflections!
    // Left rough steel wall at z=54 (x=28..64); right rough steel wall stepped back to z=48 (x=64..96) -> distinct visSurfTag!
    // Behind camera (z=96): bright warm lamp + white stripes on left (x=0..64), enclosed dark room on right (x=64..128).
    uploadWorld(({ fillBox }) => {
      fillBox(0, 0, 0, 128, 12, 128, CONCRETE)
      fillBox(28, 12, 54, 64, 52, 56, STEEL)
      fillBox(64, 12, 48, 96, 52, 50, STEEL)
      fillBox(96, 12, 54, 124, 52, 56, CONCRETE)
      for (let x = 0; x < 64; x += 4) {
        for (let y = 12; y < 74; y += 4) {
          const lit = (((x >> 2) + (y >> 2)) & 1) === 0
          fillBox(x, y, 96, x + 4, y + 4, 98, lit ? LAMP_WARM : DARK_PLASTER)
        }
      }
      fillBox(64, 12, 96, 128, 74, 98, DARK_PLASTER)
      fillBox(118, 12, 48, 120, 74, 98, DARK_PLASTER)
      fillBox(64, 72, 48, 120, 74, 98, DARK_PLASTER)
    })
    m.light([0.25, 0.72, -0.65], 1, 0, 1)
    const ggxView = lookAt([64, 28, 82], [64, 28, 54])
    await ensureModeReady(true, ggxView, [640, 360], SHADOWS | MIRRORS, 1.0)

    const ggxFrames = []
    for (let f = 0; f < 12; f++) {
      ggxFrames.push(await drawAndRead(ggxView, [640, 360], SHADOWS | MIRRORS, 1.0, { reflFrame: f, resetHistory: f === 0 }))
    }
    const ggxReset = await drawAndRead(ggxView, [640, 360], SHADOWS | MIRRORS, 1.0, { reflFrame: 12, resetHistory: true })
    const ggxRmse01 = regionRmse(ggxFrames[0], ggxFrames[1], 140, 120, 300, 240)
    const ggxRmse1011 = regionRmse(ggxFrames[10], ggxFrames[11], 140, 120, 300, 240)
    const ggxLeftMean = regionMean(ggxFrames[11], 290, 140, 316, 220)
    const ggxRightMean = regionMean(ggxFrames[11], 324, 140, 350, 220)
    const seamLeft = regionMean(ggxFrames[11], 314, 150, 319, 210)
    const seamRight = regionMean(ggxFrames[11], 322, 150, 327, 210)
    out.ggx = {
      ggxRmse01,
      ggxRmse1011,
      ggxLeftMean,
      ggxRightMean,
      seamLeft,
      seamRight,
      resetNonFinite: ggxReset.nonFinite + ggxFrames.reduce((a, b) => a + b.nonFinite, 0),
    }

    // ═════════════════════════════════════════════════════════════════════════
    // 3. WET PUDDLES & ANIMATED RIPPLES vs PHYSICALLY DRY RAIN SHADOW UNDER OVERHANG
    // ═════════════════════════════════════════════════════════════════════════
    // Camera faces -Z so x < 60 (overhang shelter) is on screen-LEFT, x > 64 (open sky) is on screen-RIGHT.
    // Overhead sun ([0.0, 0.99, 0.14]) keeps the overhang's sun-shadow cleanly aligned with the overhang footprint
    // so both left (dry shelter) and right (open sky) ROIs sit strictly inside uniform illumination!
    uploadWorld(({ fillBox }) => {
      fillBox(0, 0, 0, 128, 11, 128, ASPHALT)
      fillBox(8, 28, 20, 60, 31, 108, CONCRETE)
      fillBox(8, 11, 20, 11, 28, 24, CONCRETE)
      fillBox(8, 11, 104, 11, 28, 108, CONCRETE)
    })
    const rainView = lookAt([62, 20, 102], [62, 11, 56])
    m.maps = false
    m.light([0.0, 0.99, 0.14], 1, 0, 1)

    m.rain = 0.0
    await ensureModeReady(true, rainView, [640, 360], SHADOWS | MIRRORS, 1.0)
    const rainDry = await drawAndRead(rainView, [640, 360], SHADOWS | MIRRORS, 1.0, { reflFrame: 0, resetHistory: true })

    m.rain = 1.0
    await ensureModeReady(true, rainView, [640, 360], SHADOWS | MIRRORS, 1.0)
    const rainWetA = await drawAndRead(rainView, [640, 360], SHADOWS | MIRRORS, 1.0, { reflFrame: 0, resetHistory: true })
    const rainWetB = await drawAndRead(rainView, [640, 360], SHADOWS | MIRRORS, 1.45, { reflFrame: 0, resetHistory: true })

    // Left floor ROI (x=110..270, y=220..330) is sheltered under concrete overhang (x < 60).
    // Right floor ROI (x=370..530, y=220..330) is open to sky (x > 64).
    const openDryMean = regionMean(rainDry, 370, 220, 530, 330)
    const openWetMean = regionMean(rainWetA, 370, 220, 530, 330)
    const shelterDryMean = regionMean(rainDry, 110, 220, 270, 330)
    const shelterWetMean = regionMean(rainWetA, 110, 220, 270, 330)
    const openRippleRmse = regionRmse(rainWetA, rainWetB, 370, 220, 530, 330)
    const shelterRippleRmse = regionRmse(rainWetA, rainWetB, 110, 220, 270, 330)

    function regionLumaStd(img, x0, y0, x1, y1) {
      let s = 0, s2 = 0, n = 0
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * img.w + x) * 3
          const l = 0.2126 * img.rgb[i] + 0.7152 * img.rgb[i + 1] + 0.0722 * img.rgb[i + 2]
          s += l; s2 += l * l; n++
        }
      }
      const mean = s / Math.max(n, 1)
      return Math.sqrt(Math.max(0, s2 / Math.max(n, 1) - mean * mean))
    }
    const openWetStd = regionLumaStd(rainWetA, 370, 220, 530, 330)
    const shelterWetStd = regionLumaStd(rainWetA, 110, 220, 270, 330)
    const openDryStd = regionLumaStd(rainDry, 370, 220, 530, 330)

    out.rain = {
      openDryMean,
      openWetMean,
      shelterDryMean,
      shelterWetMean,
      openRippleRmse,
      shelterRippleRmse,
      openWetStd,
      shelterWetStd,
      openDryStd,
      nonFinite: rainDry.nonFinite + rainWetA.nonFinite + rainWetB.nonFinite,
    }
    m.rain = 0.0

    // ═════════════════════════════════════════════════════════════════════════
    // 4. COARSE-TO-EDGE SOFT SUN SHADOW PENUMBRAS (VARIABLE BLOCKER + THIN WALL)
    // ═════════════════════════════════════════════════════════════════════════
    // Camera faces -Z looking down at flat white plaster courtyard.
    // Sun is in -Z/+Y so shadows fall toward +Z (toward camera), placing BOTH terminators cleanly on the flat floor
    // at z ≈ 80 (strictly in front of both blockers, zero blocker wall pixels inside the floor scan!).
    function measurePenumbraY(img, colX, yStart, yEnd) {
      const vals = []
      for (let y = yStart; y <= yEnd; y++) {
        let s = 0
        for (let dx = -2; dx <= 2; dx++) {
          const i = (y * img.w + colX + dx) * 3
          s += 0.2126 * img.rgb[i] + 0.7152 * img.rgb[i + 1] + 0.0722 * img.rgb[i + 2]
        }
        vals.push(s / 5)
      }
      const lo = Math.min(...vals), hi = Math.max(...vals), span = hi - lo
      const lowThresh = lo + span * 0.15
      const highThresh = lo + span * 0.85
      // Count longest contiguous penumbra ramp between 15% and 85% (avoids counting unrelated noise outside the edge).
      let curRun = 0, bestRun = 0, maxJump = 0
      for (let i = 0; i < vals.length; i++) {
        if (vals[i] > lowThresh && vals[i] < highThresh) {
          curRun++
          if (curRun > bestRun) bestRun = curRun
        } else {
          curRun = 0
        }
        if (i > 0) maxJump = Math.max(maxJump, Math.abs(vals[i] - vals[i - 1]) / Math.max(span, 1e-4))
      }
      return { lo, hi, span, midCount: bestRun, maxJump }
    }
    uploadWorld(({ fillBox }) => {
      fillBox(0, 0, 0, 128, 11, 128, WHITE_PLASTER)
      // Tall 4.2 m blocker (42 cells: y=11..53) at z=44..48, x=24..58 -> shadow tip at z ≈ 48 + 42*(0.65/0.76) ≈ 84!
      fillBox(24, 11, 44, 58, 53, 48, CONCRETE)
      // Low 0.4 m contact curb (4 cells: y=11..15) at z=76..80, x=70..104 -> shadow tip at z ≈ 80 + 4*(0.65/0.76) ≈ 83.4!
      fillBox(70, 11, 76, 104, 15, 80, CONCRETE)
      // Thin 1-cell vertical wall at z=96 (facing sun on -Z side), x=56..72, y=11..24
      fillBox(56, 11, 96, 72, 24, 97, WHITE_PLASTER)
    })
    // Exactly on the X plane on purpose: without the guard in `light`, a zero here leaves the sun maps without one
    // shadow, and the penumbra checks below then read a flat floor (span 0.003).
    const sunLen = Math.hypot(0.0, 0.76, -0.65)
    m.light([0.0, 0.76 / sunLen, -0.65 / sunLen], 1, 0, 1)
    m.maps = true
    // Overhead steep camera looking at z=84 floor region (strictly south of low curb z=80 and tall blocker z=48!)
    const shadowView2 = lookAt([64, 54, 114], [64, 11, 84], 0.45)
    await ensureModeReady(true, shadowView2, [960, 540], SHADOWS | MIRRORS, 1.0)
    await rebuildSunMaps(shadowView2)
    const shadowImg2 = await drawAndRead(shadowView2, [960, 540], SHADOWS | MIRRORS, 1.0, { reflFrame: 0, resetHistory: true })
    // Down the floor from just past the curb's foot (its face ends at row 234): out of the shade of the tall blocker on
    // the left (x=280) and of the curb on the right (x=680), both of which end near row 255.
    const tallPen = measurePenumbraY(shadowImg2, 280, 238, 390)
    const lowPen = measurePenumbraY(shadowImg2, 680, 238, 390)
    // Check thin wall sunlit face (viewed from sun-side -Z) stays brightly lit without dark bleed!
    const thinWallView = lookAt([64, 18, 84], [64, 18, 96], 0.45)
    await rebuildSunMaps(thinWallView)
    const thinWallImg = await drawAndRead(thinWallView, [640, 360], SHADOWS | MIRRORS, 1.0, { reflFrame: 0, resetHistory: true })
    const thinWallLitMean = regionMean(thinWallImg, 270, 150, 370, 210)
    out.shadows = {
      tallPen,
      lowPen,
      thinWallLitMean,
      nonFinite: shadowImg2.nonFinite + thinWallImg.nonFinite,
    }
    m.maps = false

    // ═════════════════════════════════════════════════════════════════════════
    // 5. ANALYTIC MICRO-BEVELS, CREVICE GRIME & BACKLIT FOLIAGE/AWNING SSS
    // ═════════════════════════════════════════════════════════════════════════

    // 5a: Analytic micro-bevels on close-up exposed convex concrete corner (wide > 20 px/cell).
    // Camera faces -Z looking at front face (+Z at z=54). Sun from (+0.92, +0.32, +0.22):
    // Right convex edge (x=64, on screen-RIGHT!) tilts toward +X -> bright bevel highlight!
    uploadWorld(({ fillBox }) => {
      fillBox(0, 0, 0, 128, 10, 128, CONCRETE)
      fillBox(60, 10, 50, 64, 26, 54, CONCRETE)
    })
    const bSunLen = Math.hypot(0.92, 0.32, 0.22)
    m.light([0.92 / bSunLen, 0.32 / bSunLen, 0.22 / bSunLen], 1, 0, 1)
    const bevelView = lookAt([63.0, 18.0, 60.0], [63.0, 18.0, 54.0], 0.42)
    const bevelImg = await drawAndRead(bevelView, [640, 360], SHADOWS | FLAT, 1.0, { reflFrame: 0, resetHistory: true })
    const midY = 180
    let rightEdgeX = -1
    const rowLuma = (x) => {
      const i = (midY * bevelImg.w + x) * 3
      return 0.2126 * bevelImg.rgb[i] + 0.7152 * bevelImg.rgb[i + 1] + 0.0722 * bevelImg.rgb[i + 2]
    }
    for (let x = 320; x < 620; x++) {
      const i = (midY * bevelImg.w + x) * 3
      const r = bevelImg.rgb[i], g = bevelImg.rgb[i + 1], b = bevelImg.rgb[i + 2]
      if (b > r * 1.35 && b > 0.4) { rightEdgeX = x - 1; break }
    }
    let bevelInterior = 0, bevelEdge = 0, bevelSeamDiff = 0
    if (rightEdgeX > 100) {
      bevelEdge = (rowLuma(rightEdgeX - 1) + rowLuma(rightEdgeX - 2) + rowLuma(rightEdgeX - 3)) / 3
      bevelInterior = (rowLuma(rightEdgeX - 24) + rowLuma(rightEdgeX - 26) + rowLuma(rightEdgeX - 28)) / 3
      const seamX = rightEdgeX - 54
      bevelSeamDiff = Math.abs(rowLuma(seamX) - rowLuma(seamX - 12))
    }

    // 5b: GTAO-driven crevice grime in an ambient-lit concave architectural corner (SHADOWS vs SHADOWS | FLAT).
    // Sun behind the corner walls (-Z) so indirect ambient + GTAO crevice grime dominates the interior corner!
    uploadWorld(({ fillBox }) => {
      fillBox(0, 0, 0, 128, 12, 128, CONCRETE)
      fillBox(20, 12, 48, 108, 48, 52, CONCRETE)
      fillBox(20, 12, 52, 24, 48, 92, CONCRETE)
    })
    m.light([-0.45, 0.65, -0.61], 1, 0, 1)
    const grimeView = lookAt([44, 20, 74], [26, 14, 52], 0.55)
    const grimeOn = await drawAndRead(grimeView, [640, 360], SHADOWS, 1.0, { gtaoFrame: 0, resetHistory: true })
    const grimeGtaoRan = m.gtaoRan
    const grimeFlat = await drawAndRead(grimeView, [640, 360], SHADOWS | FLAT, 1.0, { gtaoFrame: 0, resetHistory: true })
    const cornerOn = regionMean(grimeOn, 280, 160, 350, 230)
    const cornerFlat = regionMean(grimeFlat, 280, 160, 350, 230)

    // 5c: Backlit foliage canopy (stuff=13) & thin overhanging fabric awning (stuff=9) SSS.
    // Camera faces -Z; sun is behind the objects (-Z, elevated: [0, 0.50, -0.866]).
    // Screen-LEFT (x=36..50): thin 2-cell leaf canopy vs screen-RIGHT (x=52..64): thick 8-cell leaf block.
    uploadWorld(({ fillBox }) => {
      fillBox(0, 0, 0, 128, 10, 128, CONCRETE)
      fillBox(36, 16, 52, 50, 30, 54, LEAVES)
      fillBox(52, 16, 46, 64, 30, 54, LEAVES)
    })
    const sssSunLen = Math.hypot(0.0, 0.50, -0.866)
    m.light([0.0, 0.50 / sssSunLen, -0.866 / sssSunLen], 1, 0, 1)
    const sssLeafView = lookAt([51, 23, 76], [51, 23, 54], 0.45)
    const sssLeafImg = await drawAndRead(sssLeafView, [640, 360], SHADOWS | FLAT, 1.0, { reflFrame: 0, resetHistory: true })
    const thinLeafMean = regionMean(sssLeafImg, 180, 130, 290, 230)
    const thickLeafMean = regionMean(sssLeafImg, 350, 130, 460, 230)

    // Screen-LEFT (x=44..62): thin 1-cell overhanging plaster fabric awning vs screen-RIGHT (x=66..84): thick 6-cell plaster soffit.
    uploadWorld(({ fillBox }) => {
      fillBox(0, 0, 0, 128, 10, 128, CONCRETE)
      fillBox(44, 22, 44, 62, 23, 58, PLASTER)
      fillBox(66, 22, 44, 84, 28, 58, PLASTER)
    })
    const sssAwningView = lookAt([64, 15, 66], [64, 22, 51], 0.50)
    const sssAwningImg = await drawAndRead(sssAwningView, [640, 360], SHADOWS | FLAT, 1.0, { reflFrame: 0, resetHistory: true })
    const thinAwningMean = regionMean(sssAwningImg, 180, 120, 280, 200)
    const thickAwningMean = regionMean(sssAwningImg, 360, 120, 460, 200)

    out.microAndSss = {
      rightEdgeX,
      bevelInterior,
      bevelEdge,
      bevelSeamDiff,
      grimeGtaoRan,
      cornerOn,
      cornerFlat,
      thinLeafMean,
      thickLeafMean,
      thinAwningMean,
      thickAwningMean,
      nonFinite: bevelImg.nonFinite + grimeOn.nonFinite + sssLeafImg.nonFinite + sssAwningImg.nonFinite,
    }

    // ═════════════════════════════════════════════════════════════════════════
    // 6. DYNAMIC RESOLUTION STABILITY (0 REALLOCS, 0 FAULTS, 0 NaN/Inf)
    // ═════════════════════════════════════════════════════════════════════════
    uploadWorld(({ fillBox }) => {
      fillBox(0, 0, 0, 128, 12, 128, ASPHALT)
      fillBox(40, 12, 64, 88, 50, 68, GLASS | 128)
      fillBox(40, 12, 68, 88, 50, 70, CONCRETE)
      fillBox(20, 12, 14, 108, 60, 16, RED_PLASTER)
    })
    m.rain = 0.85
    m.light([0.35, 0.80, 0.48], 1, 0, 1)
    const dynView = lookAt([64, 26, 28], [64, 24, 64])
    await ensureModeReady(true, dynView, [640, 360], SHADOWS | MIRRORS, 1.0)
    const reallocBefore = m.reflStats.reallocs
    const dispatchesBefore = m.reflStats.dispatches
    const sizes = [[640, 360], [960, 540], [1280, 720], [640, 360], [960, 540]]
    let dynNonFinite = 0, dynNeg = 0
    for (let i = 0; i < sizes.length; i++) {
      const r = await drawAndRead(dynView, sizes[i], SHADOWS | MIRRORS, 1.0 + i * 0.1, { reflFrame: i })
      dynNonFinite += r.nonFinite
      dynNeg += r.neg
    }
    const reallocAfter = m.reflStats.reallocs
    const dispatchesAfter = m.reflStats.dispatches

    await device.queue.onSubmittedWorkDone()
    out.dynamicRes = {
      reallocDelta: reallocAfter - reallocBefore,
      totalReallocs: reallocAfter,
      dispatchesDelta: dispatchesAfter - dispatchesBefore,
      size: m.reflStats.size,
      nonFinite: dynNonFinite,
      neg: dynNeg,
      faults: [...gpu.faults],
    }

    // ═════════════════════════════════════════════════════════════════════════
    // 7. ULTRA-WIDE / 4K (>65,535 WORKGROUPS) 2D INDIRECT EDGE DISPATCH (#704)
    // ═════════════════════════════════════════════════════════════════════════
    // Fill a 3840x1500 frustum with one flat mirror-glass wall, which the flat fill leaves to the edge pass, so all
    // 3/4 non-coarse pixels (4,320,000 px = 67,500 workgroups > WebGPU's 65,535 1D limit) enter
    // `edgeListRW`. A 1D indirect dispatch (`wgX > 65535`) silently no-ops on WebGPU, leaving 3/4
    // of `vis0Tex` untouched (`solidHits === 1024/4096`); 2D indirect (`wgX <= 65535, wgY >= 2`)
    // traces every edge pixel including the bottom-right corner (`solidHits === 4096/4096`).
    uploadWorld(({ fillBox }) => {
      fillBox(0, 0, 50, 256, 256, 54, GLASS | 128)
    })
    m.rain = 0
    m.splitRefl = false
    m.sparseVis = true
    m.light([0.25, 0.70, -0.66], 1, 0, 1)
    const wideW = 3840, wideH = 1500
    const wideView = lookAt([128, 128, 10], [128, 128, 50], 0.40)
    const wideTarget = gpuMod.offscreen(gpu, [wideW, wideH], fmt)
    {
      const enc = device.createCommandEncoder()
      m.draw(enc, { ...wideTarget, size: [wideW, wideH], allocSize: [wideW, wideH] }, wideView, SHADOWS | MIRRORS | FLAT, 1.0, undefined, undefined, undefined, { resetHistory: true })
      // Read back a 64x64 bottom-right crop of vis0Tex (64 * 16 = 1024 B/row, 256-aligned).
      enc.copyTextureToBuffer(
        { texture: m.vis0Texture, origin: [wideW - 64, wideH - 64, 0] },
        { buffer: rbBuf, bytesPerRow: 1024 },
        [64, 64],
      )
      device.queue.submit([enc.finish()])
      await rbBuf.mapAsync(GPUMapMode.READ, 0, 1024 * 64)
      const visU32 = new Uint32Array(rbBuf.getMappedRange(0, 1024 * 64).slice(0))
      rbBuf.unmap()
      let solidHits = 0
      for (let i = 0; i < 64 * 64; i++) {
        if (visU32[i * 4 + 3] !== 0) solidHits++
      }
      const edgeStats = await m.readEdgeWorklistStats()
      out.wide3440 = {
        edgeStats,
        solidHits,
        cropPixels: 64 * 64,
        faults: [...gpu.faults],
      }
    }
    wideTarget.destroy()

    rbBuf.destroy()
    maxTarget.destroy()
    return out
  })

  // ── Assertions ──
  const w = results.worklist
  check(w.splitReady && w.inlineReady, `split and inline reflection pipelines both compile and draw cleanly (splitReady=${w.splitReady}, inlineReady=${w.inlineReady})`)
  check(w.matteStats && w.matteStats.count === 0 && w.matteStats.wgX === 0, `matte-only scene compacts to 0 reflection tiles and 0 indirect workgroups (count=${w.matteStats?.count}, wgX=${w.matteStats?.wgX}/${w.matteStats?.totalTiles})`)
  const expectedWgX = Math.ceil((w.mixedStats?.count ?? 0) / 64)
  check(
    w.mixedStats && w.mixedStats.count > 0 && w.mixedStats.count < w.mixedStats.totalTiles * 0.55 && w.mixedStats.wgX === expectedWgX,
    `mixed scene compacts strictly to reflective tiles (${w.mixedStats?.count}/${w.mixedStats?.totalTiles} tiles = ${((w.mixedStats?.count ?? 0) * 100 / Math.max(1, w.mixedStats?.totalTiles ?? 1)).toFixed(1)}%, wgX=${w.mixedStats?.wgX})`,
  )
  check(
    w.matteParityRmse < 0.01 && w.mirrorParityRmse < 0.12 && w.splitMirrorMean.r > 0.35 && w.inlineMirrorMean.r > 0.35,
    `split vs inline reflection parity holds (matteRmse=${w.matteParityRmse.toFixed(4)}, mirrorRmse=${w.mirrorParityRmse.toFixed(4)}, splitMirrorR=${w.splitMirrorMean.r.toFixed(3)}, inlineMirrorR=${w.inlineMirrorMean.r.toFixed(3)})`,
  )
  // The painted wall above mirrors at about 0.6; a glowing lamp has to be well past it on both paths.
  check(
    w.lampSplitReady && Math.min(w.lampSplit.r, w.lampInline.r) > w.splitMirrorMean.r * 2 && Math.abs(w.lampSplit.r - w.lampInline.r) < 0.15 * w.lampInline.r,
    `a mirrored lamp glows on both reflection paths (splitR=${w.lampSplit.r.toFixed(3)}, inlineR=${w.lampInline.r.toFixed(3)}, painted wall R=${w.splitMirrorMean.r.toFixed(3)})`,
  )
  const benchRatio = w.inlineBench.ms / Math.max(w.splitBench.ms, 1e-4)
  check(
    w.splitBench.ms <= w.inlineBench.ms * 1.15 && w.benchStats.count < w.benchStats.totalTiles * 0.35,
    `1280x720 compacted reflection timing vs inline (${w.splitBench.method}: split=${w.splitBench.ms.toFixed(2)} ms vs inline=${w.inlineBench.ms.toFixed(2)} ms, speedup=${benchRatio.toFixed(2)}x, active=${((w.benchStats.count * 100) / w.benchStats.totalTiles).toFixed(1)}%)`,
  )

  const g = results.ggx
  check(
    g.ggxRmse01 > 0.002 && g.ggxRmse1011 < g.ggxRmse01 * 0.55,
    `2x2 Bayer temporal rough GGX converges across 12 frames (f0->1 RMSE=${g.ggxRmse01.toFixed(4)} -> f10->11 RMSE=${g.ggxRmse1011.toFixed(4)}, ${(g.ggxRmse1011 / Math.max(g.ggxRmse01, 1e-6)).toFixed(2)}x)`,
  )
  check(
    g.ggxLeftMean.luma > g.ggxRightMean.luma * 1.4 && g.seamLeft.luma > g.seamRight.luma * 1.35,
    `visSurfTag plane-ID prevents rough GGX reflection bleed across stepped planes (left=${g.ggxLeftMean.luma.toFixed(3)} vs right=${g.ggxRightMean.luma.toFixed(3)}; seam L=${g.seamLeft.luma.toFixed(3)} vs R=${g.seamRight.luma.toFixed(3)})`,
  )
  check(g.resetNonFinite === 0, `temporal GGX accumulation & hard reset produce 0 non-finite pixels (nonFinite=${g.resetNonFinite})`)

  const r = results.rain
  check(
    r.openRippleRmse > 0.0015 && r.shelterRippleRmse < r.openRippleRmse * 0.2,
    `animated raindrop ripples animate on open wet pavement but stay dry/still under overhang (openRipple=${r.openRippleRmse.toFixed(4)}, shelterRipple=${r.shelterRippleRmse.toFixed(4)})`,
  )
  check(
    r.openWetStd > r.shelterWetStd * 1.8 && r.openWetStd > r.openDryStd * 1.5,
    `open wet pavement develops puddle/reflection contrast while sheltered overhang stays dry matte (openWetStd=${r.openWetStd.toFixed(4)}, shelterWetStd=${r.shelterWetStd.toFixed(4)}, openDryStd=${r.openDryStd.toFixed(4)})`,
  )
  check(r.nonFinite === 0, `wet puddle & dry rain shadow renders produce 0 non-finite pixels (nonFinite=${r.nonFinite})`)

  const s = results.shadows
  check(
    s.tallPen.span > 0.15 && s.tallPen.midCount >= 4 && s.tallPen.maxJump < 0.65,
    `coarse-to-edge soft sun shadow penumbra transitions smoothly over multiple pixels (midPx=${s.tallPen.midCount}, maxStep=${(s.tallPen.maxJump * 100).toFixed(1)}%, span=${s.tallPen.span.toFixed(3)})`,
  )
  check(
    s.tallPen.midCount > s.lowPen.midCount,
    `variable-penumbra blocker estimation widens tall blocker shadow vs low contact curb (tallMidPx=${s.tallPen.midCount} > lowMidPx=${s.lowPen.midCount})`,
  )
  check(
    s.thinWallLitMean.luma > 0.25 && s.nonFinite === 0,
    `thin 1-cell vertical wall stays cleanly lit with zero plane bleed (luma=${s.thinWallLitMean.luma.toFixed(3)}, nonFinite=${s.nonFinite})`,
  )

  const ms = results.microAndSss
  check(
    ms.rightEdgeX > 100 && ms.bevelEdge > ms.bevelInterior * 1.06 && ms.bevelSeamDiff < (ms.bevelEdge - ms.bevelInterior) * 0.4,
    `analytic micro-bevel brightens exposed convex edge toward oblique sun while coplanar seam stays flat (edge=${ms.bevelEdge.toFixed(3)}, interior=${ms.bevelInterior.toFixed(3)}, seamDiff=${ms.bevelSeamDiff.toFixed(4)})`,
  )
  check(
    ms.grimeGtaoRan && ms.cornerOn.luma < ms.cornerFlat.luma * 0.88,
    `GTAO-driven crevice grime darkens concave architectural corner (gtaoRan=${ms.grimeGtaoRan}, cornerOn=${ms.cornerOn.luma.toFixed(3)} vs flat=${ms.cornerFlat.luma.toFixed(3)})`,
  )
  check(
    ms.thinLeafMean.luma > ms.thickLeafMean.luma * 1.15,
    `backlit foliage SSS brightens thin 2-cell canopy vs thick 8-cell foliage block (thin=${ms.thinLeafMean.luma.toFixed(3)} vs thick=${ms.thickLeafMean.luma.toFixed(3)})`,
  )
  check(
    ms.thinAwningMean.luma > ms.thickAwningMean.luma * 1.10,
    `backlit awning SSS brightens thin 1-cell fabric overhang vs thick 6-cell plaster slab (thin=${ms.thinAwningMean.luma.toFixed(3)} vs thick=${ms.thickAwningMean.luma.toFixed(3)})`,
  )
  check(ms.nonFinite === 0, `micro-bevel, crevice grime & backlit SSS produce 0 non-finite pixels (nonFinite=${ms.nonFinite})`)

  const d = results.dynamicRes
  check(
    d.reallocDelta === 0 && d.totalReallocs === 0 && d.dispatchesDelta === 5,
    `dynamic resolution cycle (640x360 -> 960x540 -> 1280x720 -> 640x360 -> 960x540) incurs 0 reflection reallocs (reallocs=${d.totalReallocs}, dispatches=+${d.dispatchesDelta}, alloc=${d.size.join('x')})`,
  )
  check(
    d.faults.length === 0 && d.nonFinite === 0 && d.neg === 0,
    `zero WebGPU faults and 0 NaN/Inf/negative pixels across all dynamic-res frames (faults=${d.faults.length}, nonFinite=${d.nonFinite}, neg=${d.neg})`,
  )

  const wide = results.wide3440
  check(
    wide.edgeStats &&
    wide.edgeStats.count > 65535 * 64 &&
    wide.edgeStats.wgX > 0 &&
    wide.edgeStats.wgX <= 65535 &&
    wide.edgeStats.wgY >= 2 &&
    wide.solidHits === wide.cropPixels &&
    wide.faults.length === 0,
    `3440x1440 >65,535-workgroup 2D indirect edge dispatch traces bottom-right cleanly (count=${wide.edgeStats?.count}, wg=${wide.edgeStats?.wgX}x${wide.edgeStats?.wgY}, solidHits=${wide.solidHits}/${wide.cropPixels}, faults=${wide.faults.length})`,
  )
} catch (err) {
  check(false, `split-shade check threw: ${err?.stack ?? err?.message ?? err}`)
}

await finish('split-shade')
