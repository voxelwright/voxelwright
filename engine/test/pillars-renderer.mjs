// Real headless Chrome WebGPU verification for Wave 2C-2 renderer wiring (#601):
//   1. Marcher boots cleanly with zero WebGPU validation errors or device faults.
//   2. Live 1C look theme switching (`natural` -> `spiderverse` -> `blueprint`) via `setLookTheme` + `presentGlow`,
//      plus `setMotionBlur`, `setDof`, `setFrameInterp`, `resolveTaa`, `interpolateFrame`, and lazy `capturePhoto`.
//   3. 2A `pickVis0(u, v)` readback from `vis0`/`vis1` (`COPY_SRC`), `setHoverHighlight`, and lazy `SdfSculpt` preview.
//   4. 2C `decalSystem` stamp over `vis0`, `Rewind` time-bubble overlay hook, and `FroxelFogPass` wake/orographic forwarding.
//   5. 3A `initVoxelBvh`, skyline radiance + clustered gobo lights (`USE_CLUSTER_GOBO`), and `WATER_CAUSTICS_WGSL` shading.
//   6. 2B `renderAuxView` / `setPortalTargets` isolation and 6B `captureBuffers()` readback parity.
//
//   node engine/test/pillars-renderer.mjs
import { start } from './kit.mjs'

const { url, page: open, check, finish } = await start()

try {
  const page = await open({ size: [640, 360], dpr: 1 })
  await page.route('**/probe-pillars-renderer', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      },
      body: '<!doctype html><meta charset="utf-8"><title>Pillars Renderer Wiring Probe</title>',
    }),
  )
  await page.goto(`${url}/probe-pillars-renderer`)

  const results = await page.evaluate(async () => {
    /** @type {any} */
    const gpuMod = await import('/probe/gpu.ts')
    /** @type {any} */
    const marchMod = await import('/page/march.ts')
    /** @type {any} */
    const glowMod = await import('/page/glow.ts')
    /** @type {any} */
    const taaMod = await import('/page/taa.ts')
    /** @type {any} */
    const sculptMod = await import('/page/sdf-sculpt.ts')
    /** @type {any} */
    const fogMod = await import('/page/froxel-fog.ts')
    /** @type {any} */
    const rewindMod = await import('/page/rewind.ts')

    const gpu = await gpuMod.openGpu()
    const { device } = gpu
    const fmt = 'rgba16float'
    const { SHADOWS, MIRRORS, marcher } = marchMod

    device.pushErrorScope('validation')

    // ── Synthetic 64-tree voxel world builder (exact bit layout matching treeCommonWgsl) ──
    const GRID = [4, 4, 4]
    const SLOTS = GRID[0] * GRID[1] * GRID[2]
    const SUPER = (SLOTS / 64) * 2
    const ROOFS_OFF = SLOTS + SUPER
    const BLOCK_ROOFS_OFF = ROOFS_OFF + GRID[0] * GRID[2]
    const STRIDE = BLOCK_ROOFS_OFF + (GRID[0] * GRID[2]) / 16
    const UNIFORM = 0x80000000 >>> 0

    function encodeSector64(cells) {
      let any = false
      let firstKind = 0
      let allSame = true
      let maxY = -1
      for (let y = 0; y < 64; y++) {
        for (let z = 0; z < 64; z++) {
          const row = (y * 64 + z) * 64
          for (let x = 0; x < 64; x++) {
            const k = cells[row + x]
            if (k !== 0) {
              if (!any) { any = true; firstKind = k }
              else if (k !== firstKind) allSame = false
              if (y > maxY) maxY = y
            } else if (any) {
              allSame = false
            }
          }
        }
      }
      if (!any) return { kind: 'empty', high: 0, words: null }
      if (allSame && cells[0] === firstKind) return { kind: 'uniform', value: firstKind, high: 64, words: null }

      let rootLo = 0, rootHi = 0
      let rLoX = 15, rLoY = 15, rLoZ = 15, rHiX = 0, rHiY = 0, rHiZ = 0
      const mids = []
      for (let my = 0; my < 4; my++) {
        for (let mz = 0; mz < 4; mz++) {
          for (let mx = 0; mx < 4; mx++) {
            let midLo = 0, midHi = 0
            let mLoX = 15, mLoY = 15, mLoZ = 15, mHiX = 0, mHiY = 0, mHiZ = 0
            let mKind = 0
            const leaves = []
            for (let ly = 0; ly < 4; ly++) {
              for (let lz = 0; lz < 4; lz++) {
                for (let lx = 0; lx < 4; lx++) {
                  let leafLo = 0, leafHi = 0
                  let lLoX = 3, lLoY = 3, lLoZ = 3, lHiX = 0, lHiY = 0, lHiZ = 0
                  let lKind = 0
                  const kinds = []
                  for (let cy = 0; cy < 4; cy++) {
                    const gy = my * 16 + ly * 4 + cy
                    for (let cz = 0; cz < 4; cz++) {
                      const gz = mz * 16 + lz * 4 + cz
                      const base = (gy * 64 + gz) * 64 + mx * 16 + lx * 4
                      for (let cx = 0; cx < 4; cx++) {
                        const k = cells[base + cx]
                        if (k === 0) continue
                        const bit = cx + 4 * cz + 16 * cy
                        if (bit < 32) leafLo |= (1 << bit)
                        else leafHi |= (1 << (bit - 32))
                        if (lKind === 0) lKind = k
                        if (cx < lLoX) lLoX = cx; if (cx > lHiX) lHiX = cx
                        if (cy < lLoY) lLoY = cy; if (cy > lHiY) lHiY = cy
                        if (cz < lLoZ) lLoZ = cz; if (cz > lHiZ) lHiZ = cz
                        kinds.push(k)
                      }
                    }
                  }
                  if (kinds.length === 0) continue
                  const lBit = lx + 4 * lz + 16 * ly
                  if (lBit < 32) midLo |= (1 << lBit)
                  else midHi |= (1 << (lBit - 32))
                  if (mKind === 0) mKind = lKind
                  const bx0 = lx * 4 + lLoX, by0 = ly * 4 + lLoY, bz0 = lz * 4 + lLoZ
                  const bx1 = lx * 4 + lHiX, by1 = ly * 4 + lHiY, bz1 = lz * 4 + lHiZ
                  if (bx0 < mLoX) mLoX = bx0; if (bx1 > mHiX) mHiX = bx1
                  if (by0 < mLoY) mLoY = by0; if (by1 > mHiY) mHiY = by1
                  if (bz0 < mLoZ) mLoZ = bz0; if (bz1 > mHiZ) mHiZ = bz1
                  const gxL = mx * 4 + lx, gyL = my * 4 + ly, gzL = mz * 4 + lz
                  if (gxL < rLoX) rLoX = gxL; if (gxL > rHiX) rHiX = gxL
                  if (gyL < rLoY) rLoY = gyL; if (gyL > rHiY) rHiY = gyL
                  if (gzL < rLoZ) rLoZ = gzL; if (gzL > rHiZ) rHiZ = gzL
                  leaves.push({
                    lo: leafLo >>> 0,
                    hi: leafHi >>> 0,
                    word3: ((lKind & 0xffff) | (lLoX << 16) | (lLoY << 18) | (lLoZ << 20) | (lHiX << 22) | (lHiY << 24) | (lHiZ << 26)) >>> 0,
                    kinds,
                  })
                }
              }
            }
            if (leaves.length === 0) continue
            const mBit = mx + 4 * mz + 16 * my
            if (mBit < 32) rootLo |= (1 << mBit)
            else rootHi |= (1 << (mBit - 32))
            mids.push({
              lo: midLo >>> 0,
              hi: midHi >>> 0,
              loBounds: [mLoX, mLoY, mLoZ],
              hiBounds: [mHiX, mHiY, mHiZ],
              kind: mKind,
              leaves,
            })
          }
        }
      }

      const words = [0, 0, 0, 0]
      const midStart = 4
      words[0] = rootLo >>> 0
      words[1] = rootHi >>> 0
      words[2] = (midStart | (rHiX << 20) | (rHiY << 24) | (rHiZ << 28)) >>> 0
      words[3] = ((firstKind & 0xffff) | (rLoX << 16) | (rLoY << 20) | (rLoZ << 24)) >>> 0
      for (let i = 0; i < mids.length; i++) words.push(0, 0, 0, 0)

      for (let i = 0; i < mids.length; i++) {
        const m = mids[i]
        const leafStart = words.length
        const mo = midStart + i * 4
        words[mo] = m.lo
        words[mo + 1] = m.hi
        words[mo + 2] = (leafStart | (m.hiBounds[0] << 20) | (m.hiBounds[1] << 24) | (m.hiBounds[2] << 28)) >>> 0
        words[mo + 3] = ((m.kind & 0xffff) | (m.loBounds[0] << 16) | (m.loBounds[1] << 20) | (m.loBounds[2] << 24)) >>> 0
        for (let j = 0; j < m.leaves.length; j++) words.push(0, 0, 0, 0)
        for (let j = 0; j < m.leaves.length; j++) {
          const lf = m.leaves[j]
          const kindsStart = words.length
          const lo = leafStart + j * 4
          words[lo] = lf.lo
          words[lo + 1] = lf.hi
          words[lo + 2] = kindsStart >>> 0
          words[lo + 3] = lf.word3
          for (let k = 0; k < lf.kinds.length; k += 2) {
            const a = lf.kinds[k] & 0xffff
            const b = (k + 1 < lf.kinds.length ? lf.kinds[k + 1] : 0) & 0xffff
            words.push((a | (b << 16)) >>> 0)
          }
        }
      }
      return { kind: 'tree', high: maxY + 1, words: new Uint32Array(words) }
    }

    const POOL_WORDS = 1 << 18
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
        for (let y = Math.max(0, y0); y < Math.min(256, y1); y++) {
          for (let z = Math.max(0, z0); z < Math.min(256, z1); z++) {
            for (let x = Math.max(0, x0); x < Math.min(256, x1); x++) setCell(x, y, z, kind)
          }
        }
      }
      fillFn({ setCell, fillBox })

      const top = new Uint32Array(STRIDE)
      const topI32 = new Int32Array(top.buffer)
      for (let i = 0; i < GRID[0] * GRID[2]; i++) topI32[ROOFS_OFF + i] = -1000000
      topI32[BLOCK_ROOFS_OFF] = -1000000
      let cursor = 64
      let maxRoof = -1000000
      for (let sy = 0; sy < 4; sy++) {
        for (let sz = 0; sz < 4; sz++) {
          for (let sx = 0; sx < 4; sx++) {
            const arr = sectors.get(keyOf(sx, sy, sz))
            if (!arr) continue
            const enc = encodeSector64(arr)
            if (enc.kind === 'empty') continue
            const slot = sx + 4 * (sz + 4 * sy)
            let word = 0
            if (enc.kind === 'uniform') {
              word = (UNIFORM | (enc.value & 0xffff)) >>> 0
            } else {
              device.queue.writeBuffer(poolBuffer, cursor * 4, enc.words)
              word = cursor >>> 0
              cursor = (cursor + enc.words.length + 15) & ~15
            }
            top[slot] = word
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
      for (let q = 0; q < 4; q++) levelState.roofs[q] = maxRoof
      levelState.roof = maxRoof
      device.queue.writeBuffer(topBuffer, 0, top)
    }

    // Scene: concrete terrace, brick facade wall facing -Z, stone seawall & shallow seabed near y = 12.
    uploadWorld(({ fillBox }) => {
      // Floor
      fillBox(48, 0, 48, 208, 10, 176, 7) // concrete
      // Brick facade wall at z = 112..120 facing -Z (camera at z = 64 looks toward +Z)
      fillBox(72, 10, 112, 184, 62, 120, 8) // brick (material 8)
      // Side plaster wing for corner contrast / ink edges
      fillBox(72, 10, 80, 80, 52, 112, 9) // plaster
      // Stone pier pillar near water level y = 12 for caustics check
      fillBox(132, 6, 92, 152, 24, 104, 2) // rock
    })

    const W = 320, H = 180
    const m = await marcher(device, fmt, world, false, false, [W, H])
    m.maps = false
    m.light([0.45, 0.72, -0.52], 1, 0, 1)

    const makeTarget = (w, h, format = fmt) => {
      const colorTex = device.createTexture({
        size: [w, h],
        format,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
      })
      const depthTex = device.createTexture({
        size: [w, h],
        format: 'depth32float',
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      })
      return {
        colorTex,
        depthTex,
        color: colorTex.createView(),
        depth: depthTex.createView(),
        size: [w, h],
        allocSize: [w, h],
        format,
        destroy() { colorTex.destroy(); depthTex.destroy() },
      }
    }

    const mainTarget = makeTarget(W, H, fmt)
    const displayTex = device.createTexture({
      size: [W, H],
      format: gpu.format,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    })
    const displayView = displayTex.createView()

    const readRgba8 = async (tex, w, h) => {
      const bpr = Math.ceil((w * 4) / 256) * 256
      const buf = device.createBuffer({ size: bpr * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const enc = device.createCommandEncoder()
      enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow: bpr }, [w, h])
      device.queue.submit([enc.finish()])
      await buf.mapAsync(GPUMapMode.READ)
      const raw = new Uint8Array(buf.getMappedRange())
      const out = new Uint8Array(w * h * 4)
      for (let y = 0; y < h; y++) {
        out.set(raw.subarray(y * bpr, y * bpr + w * 4), y * w * 4)
      }
      buf.unmap()
      buf.destroy()
      return out
    }

    const meanAbsDiffRgba8 = (a, b) => {
      let sum = 0
      const n = a.length / 4
      for (let i = 0; i < a.length; i += 4) {
        sum += (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2])) / (3 * 255)
      }
      return sum / Math.max(1, n)
    }

    const meanAbsDiffSamples = (a, b, x0, y0, x1, y1, width) => {
      let sum = 0, count = 0
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * width + x) * 9
          sum += (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2])) / 3
          count++
        }
      }
      return sum / Math.max(1, count)
    }

    const lookAt = (eye, target) => {
      const dx = target[0] - eye[0], dy = target[1] - eye[1], dz = target[2] - eye[2]
      const len = Math.hypot(dx, dy, dz) || 1
      const forward = [dx / len, dy / len, dz / len]
      const rx = -forward[2], rz = forward[0]
      const rlen = Math.hypot(rx, rz) || 1
      const right = [rx / rlen, 0, rz / rlen]
      const up = [
        right[1] * forward[2] - right[2] * forward[1],
        right[2] * forward[0] - right[0] * forward[2],
        right[0] * forward[1] - right[1] * forward[0],
      ]
      return { eye, forward, right, up, tanHalf: 0.62 }
    }

    const mainView = lookAt([116, 30, 62], [116, 30, 112])

    const drawMain = async (flags = SHADOWS | MIRRORS, time = 1.0, extra = undefined) => {
      const enc = device.createCommandEncoder()
      m.draw(enc, mainTarget, mainView, flags, time, undefined, undefined, undefined, extra)
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
    }

    // ── 1. Baseline boot + draw ──
    await drawMain(SHADOWS | MIRRORS, 1.0, { resetHistory: true })
    const baselineBuf = await m.captureBuffers()
    let nonFiniteBase = 0
    for (let i = 0; i < baselineBuf.samples.length; i++) {
      if (!Number.isFinite(baselineBuf.samples[i])) nonFiniteBase++
    }

    // ── 2. 1C Post-FX (Look theme switching + Motion Blur + DoF + TAA + Frame Interp + Photo Mode) ──
    const glowPass = await glowMod.glow(gpu)
    await glowPass.warmLook()
    const taaPass = await taaMod.createTaa(device, [W, H], { depthHistory: false })
    m.setExternalPasses({ glow: glowPass, taa: taaPass })

    const hdrSource = {
      texture: mainTarget.colorTex,
      color: mainTarget.color,
      size: [W, H],
      allocSize: [W, H],
    }

    const renderTheme = async (themeId) => {
      m.setLookTheme(themeId, false)
      const enc = device.createCommandEncoder()
      const ran = m.presentGlow(enc, hdrSource, displayView, { time: 1.0 })
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
      return { ran, theme: m.lookTheme, pixels: await readRgba8(displayTex, W, H) }
    }

    const tNatural = await renderTheme('natural')
    const tSpider = await renderTheme('spiderverse')
    const tBlueprint = await renderTheme('blueprint')
    const themeDiffs = {
      natSpider: meanAbsDiffRgba8(tNatural.pixels, tSpider.pixels),
      natBlueprint: meanAbsDiffRgba8(tNatural.pixels, tBlueprint.pixels),
      spiderBlueprint: meanAbsDiffRgba8(tSpider.pixels, tBlueprint.pixels),
    }

    // Exercise motion blur, DoF, TAA resolve, frame interpolation, and lazy Photo Mode
    m.setLookTheme('natural', false)
    m.setMotionBlur(0.5, 18)
    m.setDof({ enabled: true, focusDepth: 50, aperture: 6 })
    m.setFrameInterp(true)
    const encPost = device.createCommandEncoder()
    const taaOut = m.resolveTaa(encPost, {
      color: mainTarget.color,
      depth: mainTarget.depth,
      renderSize: [W, H],
      allocSize: [W, H],
      outputSize: [W, H],
      jitter: [0, 0],
    })
    const interpOut = taaOut
      ? m.interpolateFrame(encPost, {
          prevColor: taaOut,
          currColor: taaOut,
          renderSize: [W, H],
          allocSize: [W, H],
          outputSize: [W, H],
          alpha: 0.5,
        })
      : null
    m.presentGlow(encPost, hdrSource, displayView, { time: 1.1 })
    device.queue.submit([encPost.finish()])
    await device.queue.onSubmittedWorkDone()

    const photoResult = await m.capturePhoto({
      view: mainView,
      size: [160, 90],
      config: { targetSamples: 32, theme: 'noir' },
      presentTo: displayView,
    })
    await device.queue.onSubmittedWorkDone()

    // Reset postfx toggles back to clean defaults
    m.setMotionBlur(0)
    m.setDof(null)
    m.setFrameInterp(false)

    // ── 3. 2A Picking (`pickVis0`), Hover Highlight & SDF Clay ──
    await drawMain(SHADOWS | MIRRORS, 1.2, { resetHistory: true })
    const hit = await m.pickVis0(0.5, 0.5)
    m.setHoverHighlight(hit)
    await drawMain(SHADOWS | MIRRORS, 1.2, { resetHistory: true })
    const hoverBuf = await m.captureBuffers()
    const hoverCenterDiff = meanAbsDiffSamples(baselineBuf.samples, hoverBuf.samples, 130, 70, 190, 110, W)
    m.setHoverHighlight(null)

    const sculpt = new sculptMod.SdfSculpt(device)
    sculpt.set(0, { center: [116, 30, 96], shape: { type: 'sphere', radius: 9 }, operation: 'union' })
    m.setSdfSculpt(sculpt)
    // First draw warms the lazy SDF clay pipeline; retry briefly until async compilation completes.
    let clayCenterDiff = 0
    for (let attempt = 0; attempt < 10; attempt++) {
      await drawMain(SHADOWS | MIRRORS, 1.3, { resetHistory: true })
      const clayBuf = await m.captureBuffers()
      clayCenterDiff = meanAbsDiffSamples(baselineBuf.samples, clayBuf.samples, 135, 65, 185, 115, W)
      if (clayCenterDiff > 0.005) break
      await new Promise((r) => setTimeout(r, 100))
    }
    m.setSdfSculpt(null)
    sculpt.destroy()

    // ── 4. 2C Deferred Decals, Time Bubbles & Orographic Fog ──
    const decals = await m.ensureDecalSystem(64)
    const decalId = decals.addBlastScorch([116, 30, 112], [0, 0, -1], 18, 1.0, 2.6)
    await drawMain(SHADOWS | MIRRORS, 1.4, { resetHistory: true, dt: 0.016 })
    const decalBuf = await m.captureBuffers()
    const decalCenterDiff = meanAbsDiffSamples(baselineBuf.samples, decalBuf.samples, 125, 60, 195, 120, W)
    const decalCount = decals.count
    decals.clear()

    const froxelFog = await fogMod.createFroxelFog(device, [32, 18, 16])
    const rewindCtrl = await rewindMod.createRewind(gpu, fmt)
    m.setExternalPasses({ froxelFog, rewind: rewindCtrl })
    m.setOrographicFog({ strength: 0.85, crestSpill: 0.7 })
    const wakeSlot = m.pushFogWake({ kind: 'explosion', position: [116, 26, 86], radius: 18 })
    const fogUpdated = (() => {
      const enc = device.createCommandEncoder()
      const ok = m.updateFroxelFog(enc, { view: mainView, aspect: W / H, time: 1.5 })
      device.queue.submit([enc.finish()])
      return ok
    })()
    await device.queue.onSubmittedWorkDone()

    const bubbleId = rewindCtrl.spawnBubble({ mode: 'slow', center: [116, 30, 88], radius: 12, strength: 1.0 })
    await drawMain(SHADOWS | MIRRORS, 1.5, { resetHistory: true })
    rewindCtrl.removeBubble(bubbleId)
    m.setTimeBubbles(null)

    // ── 5. 3A GPU Voxel BVH, Skyline Radiance + Clustered Gobo Lights & Water Caustics ──
    const bvh = m.initVoxelBvh({ maxInstances: 16, maxBlases: 8, blasDataWords: 4096 })
    const boxBlas = bvh.registerBoxBlas([8, 8, 8], 8)
    bvh.beginFrame(64, 0, 64)
    bvh.setInstance(1, boxBlas, 116, 18, 92, 0, 0, 0, 1, 4, 4, 4)
    bvh.buildAndUpload()
    const bvhStats = bvh.stats()

    const cl = await m.localLights.initClustered(64)
    cl.beginFrame(64, 0, 64)
    cl.addHeadlight(116, 24, 86, 0, 0, 1, 0, 1, 0, 16, 14, 10, 80, false)
    m.setSkylineRadiance({
      radiance: {
        quadrants: new Float32Array([
          1.4, 0.4, 0.3,
          0.3, 1.3, 0.5,
          0.3, 0.5, 1.6,
          1.2, 1.0, 0.3,
        ]),
        average: new Float32Array([0.8, 0.8, 0.7]),
        active: true,
        luminance: 0.8,
        generation: 1,
      },
      placement: {
        center: [116, 40, 110],
        normal: [0, 0, -1],
        right: [1, 0, 0],
        up: [0, 1, 0],
        halfWidth: 24,
        halfHeight: 16,
      },
      gain: 1.5,
    })
    const skylineLightCount = m.syncSkylineLights()
    const encCl = device.createCommandEncoder()
    cl.dispatch(encCl, {
      eye: [mainView.eye[0] - 64, mainView.eye[1], mainView.eye[2] - 64],
      forward: mainView.forward,
      right: mainView.right,
      up: mainView.up,
      tanHalf: mainView.tanHalf,
      aspect: W / H,
    })
    device.queue.submit([encCl.finish()])
    m.light([0.45, -0.35, -0.52], 0, 1, 0)
    await drawMain(SHADOWS | MIRRORS, 1.6, { clusterActive: true, resetHistory: true })
    const goboCount = cl.stats().goboCount

    // Restore daylight & exercise Water Caustics (off vs on) on stone seawall near y = 12
    m.light([0.45, 0.72, -0.52], 1, 0, 1)
    const pierView = lookAt([142, 18, 66], [142, 14, 92])
    const drawPier = async (time) => {
      const enc = device.createCommandEncoder()
      m.draw(enc, mainTarget, pierView, SHADOWS | MIRRORS, time, undefined, undefined, undefined, { resetHistory: true })
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
      return m.captureBuffers()
    }
    m.setWaterCaustics(false)
    const causticsOff = await drawPier(1.7)
    m.setWaterCaustics({ seaLevelCells: 12, intensity: 1.4, wallBounceGain: 1.2 })
    // First draw triggers async USE_WATER_CAUSTICS shade variant compile (#903); retry briefly until ready.
    let causticsDiff = 0
    for (let attempt = 0; attempt < 15; attempt++) {
      const causticsOn = await drawPier(1.7)
      causticsDiff = meanAbsDiffSamples(causticsOff.samples, causticsOn.samples, 80, 50, 240, 150, W)
      if (causticsDiff > 0.001) break
      await new Promise((r) => setTimeout(r, 100))
    }
    m.setWaterCaustics(false)

    // ── 6. 2B Multi-View Auxiliary Camera / Portal Targets & 6B Buffer-QA Readback ──
    await drawMain(SHADOWS | MIRRORS, 1.8, { resetHistory: true })
    const auxTarget = makeTarget(160, 90, fmt)
    const auxView = lookAt([160, 42, 72], [116, 26, 112])
    m.setPortalTargets([{ id: 'aux-security', target: auxTarget, view: auxView }])
    const encAux = device.createCommandEncoder()
    m.renderAuxView(encAux, auxTarget, auxView, SHADOWS | MIRRORS, 1.8)
    device.queue.submit([encAux.finish()])
    await device.queue.onSubmittedWorkDone()

    // Re-draw main to verify main temporal/captureBuffers state wasn't corrupted by aux view
    await drawMain(SHADOWS | MIRRORS, 1.9, { resetHistory: true })
    const qaBuf = await m.captureBuffers()
    let qaNonFinite = 0
    for (let i = 0; i < qaBuf.samples.length; i++) {
      if (!Number.isFinite(qaBuf.samples[i])) qaNonFinite++
    }
    const centerIdx = (Math.floor(H * 0.5) * W + Math.floor(W * 0.5)) * 4
    const qaCenterPacked = qaBuf.vis0 ? qaBuf.vis0.values[centerIdx + 3] : 0
    const qaCenterKind = qaCenterPacked & 0xffff

    const validationError = await device.popErrorScope()

    auxTarget.destroy()
    mainTarget.destroy()
    displayTex.destroy()
    glowPass.destroy()
    taaPass.destroy()
    froxelFog.destroy()
    decals.destroy()
    bvh.destroy()

    return {
      validationError: validationError ? validationError.message : null,
      faults: [...gpu.faults],
      nonFiniteBase,
      themes: {
        natRan: tNatural.ran,
        spiderRan: tSpider.ran,
        blueRan: tBlueprint.ran,
        ...themeDiffs,
      },
      postfx: {
        taaOk: Boolean(taaOut),
        interpOk: Boolean(interpOut),
        photoConverged: photoResult.stats.converged,
        photoSamples: photoResult.stats.samplesAccumulated,
      },
      picking: {
        hit,
        hoverCenterDiff,
        clayCenterDiff,
      },
      decals: {
        decalId,
        decalCount,
        decalCenterDiff,
      },
      fog: {
        wakeSlot,
        wakeCount: froxelFog.wakeCount,
        fogUpdated,
        orographicStrength: m.orographicFog?.strength ?? 0,
      },
      world3a: {
        bvhAttached: m.voxelBvh === bvh && m.voxelBvhBindGroup !== null,
        bvhInstances: bvhStats.activeInstances,
        skylineLightCount,
        goboCount,
        causticsDiff,
      },
      auxAndQa: {
        portalCount: m.portalTargets.length,
        width: qaBuf.width,
        height: qaBuf.height,
        samplesLen: qaBuf.samples.length,
        vis0Kind: qaBuf.vis0?.kind ?? null,
        vis0Len: qaBuf.vis0?.values.length ?? 0,
        qaNonFinite,
        qaCenterKind,
        hitKind: hit?.kind ?? -1,
      },
    }
  })

  check(
    results.validationError === null && results.faults.length === 0 && results.nonFiniteBase === 0,
    `Marcher boots and executes all wired pillars with 0 WebGPU validation errors and 0 faults (validation=${results.validationError}, faults=${results.faults.length}, nonFinite=${results.nonFiniteBase})`,
  )
  check(
    results.themes.natRan && results.themes.spiderRan && results.themes.blueRan
      && results.themes.natSpider > 0.008 && results.themes.natBlueprint > 0.04 && results.themes.spiderBlueprint > 0.04,
    `live look theme switching produces distinct renders (nat->spider=${results.themes.natSpider.toFixed(4)}, nat->blueprint=${results.themes.natBlueprint.toFixed(4)}, spider->blueprint=${results.themes.spiderBlueprint.toFixed(4)})`,
  )
  check(
    results.postfx.taaOk && results.postfx.interpOk && results.postfx.photoConverged && results.postfx.photoSamples === 32,
    `TAA resolve, frame interpolation, and lazy 32x Cinema Photo Mode succeed cleanly (taa=${results.postfx.taaOk}, interp=${results.postfx.interpOk}, photo=${results.postfx.photoSamples}/32)`,
  )
  check(
    results.picking.hit !== null && (results.picking.hit.kind & 15) === 8 && results.picking.hit.faceIdx >= 1 && results.picking.hit.hitT > 0,
    `pickVis0(0.5, 0.5) reads back brick wall VisHit (kind=${results.picking.hit?.kind}, face=${results.picking.hit?.faceIdx}, t=${results.picking.hit?.hitT?.toFixed(2)}, cell=${JSON.stringify(results.picking.hit?.cell)})`,
  )
  check(
    results.picking.hoverCenterDiff > 0.02 && results.picking.clayCenterDiff > 0.01,
    `setHoverHighlight and lazy SdfSculpt clay preview render visibly over the scene (hoverDiff=${results.picking.hoverCenterDiff.toFixed(4)}, clayDiff=${results.picking.clayCenterDiff.toFixed(4)})`,
  )
  check(
    results.decals.decalId >= 0 && results.decals.decalCount === 1 && results.decals.decalCenterDiff > 0.01,
    `deferred decalSystem blast scorch stamps visibly over vis0 (id=${results.decals.decalId}, count=${results.decals.decalCount}, diff=${results.decals.decalCenterDiff.toFixed(4)})`,
  )
  check(
    results.fog.wakeSlot >= 0 && results.fog.wakeCount === 1 && results.fog.fogUpdated && results.fog.orographicStrength === 0.85,
    `FroxelFogPass wake & orographic fog forwarding succeeds (slot=${results.fog.wakeSlot}, wakes=${results.fog.wakeCount}, orographic=${results.fog.orographicStrength})`,
  )
  check(
    results.world3a.bvhAttached && results.world3a.bvhInstances === 1 && results.world3a.skylineLightCount > 0 && results.world3a.goboCount > 0 && results.world3a.causticsDiff > 0.005,
    `3A VoxelBVH, skyline emissive + gobo lights, and water caustics run cleanly (bvhInst=${results.world3a.bvhInstances}, skylineLights=${results.world3a.skylineLightCount}, gobos=${results.world3a.goboCount}, causticsDiff=${results.world3a.causticsDiff.toFixed(4)})`,
  )
  check(
    results.auxAndQa.portalCount === 1
      && results.auxAndQa.width === 320 && results.auxAndQa.height === 180
      && results.auxAndQa.samplesLen === 320 * 180 * 9
      && results.auxAndQa.vis0Kind === 'packed'
      && results.auxAndQa.vis0Len === 320 * 180 * 4
      && results.auxAndQa.qaNonFinite === 0
      && results.auxAndQa.qaCenterKind === results.auxAndQa.hitKind,
    `renderAuxView/setPortalTargets and captureBuffers() readback match packed vis0 (portals=${results.auxAndQa.portalCount}, ${results.auxAndQa.width}x${results.auxAndQa.height}, centerKind=${results.auxAndQa.qaCenterKind}==${results.auxAndQa.hitKind}, nonFinite=${results.auxAndQa.qaNonFinite})`,
  )
} catch (err) {
  check(false, `pillars-renderer check threw: ${err?.stack ?? err?.message ?? err}`)
}

await finish('pillars-renderer')
