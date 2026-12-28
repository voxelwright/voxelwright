#!/usr/bin/env node
// Surveyed hard ground smoothed by the metre survey (#2841, page/road-surface.ts + core/src/road.rs).
//
//   node engine/test/ground-surface.mjs [--raw]
//
// Draws a synthetic sloping Bay scene with the real marcher (`page/march.ts`) and core (`core.wasm`):
//   - A 20% sloping concrete lot (`0x0407`) beside a pavement slab (`0x0607`), with 10 cm raw terrace risers
//     facing the camera (plus a rock strip): verifies zero dark risers, hit points within a few mm of the
//     surveyed plane, smooth slope normals, and one pour of concrete with no 10 cm squares in it (#2580).
//   - A 5-cell dug hole carved inside the sloping lot: verifies the hole floor stays unsmoothed while the
//     surrounding rim stays smooth.
//   - A 20 cm (2-cell) concrete stair flight on the same 20% slope: verifies treads and risers stay unchanged.
//   - Single-pass (`sparseVis: false`) vs multi-pass (`sparseVis: true`) pixel-for-pixel agreement.
// Passing `--raw` draws hard ground the old way (`?smoothground=0`), which must fail the sloping-lot checks.
import { CHROME, launchChrome, serve } from './kit.mjs'
import { servePagedSectors } from './lib/paged-sectors.mjs'

const RAW_MODE = process.argv.includes('--raw')
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

const app = await serve('/dev/null')
const browser = await launchChrome({ ...CHROME, headless: true })
try {
  const context = await browser.newContext({ viewport: { width: 320, height: 180 }, deviceScaleFactor: 1 })
  const page = await context.newPage()
  page.on('console', (m) => { if (m.type() === 'error') console.log(`  page: ${m.text()}`) })
  await servePagedSectors(page)
  await page.route('**/ground-surface-test*', (route) => route.fulfill({
    status: 200,
    contentType: 'text/html; charset=utf-8',
    headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' },
    body: '<!doctype html><meta charset="utf-8"><title>Ground Surface</title>',
  }))
  await page.goto(`${app.url}/ground-surface-test${RAW_MODE ? '?smoothground=0' : ''}`)

  const report = await page.evaluate(async () => {
    const gpuMod = await import('/probe/gpu.ts')
    const { marcher } = await import('/page/march.ts')
    const { pagedSectors } = await import('/paged-sectors.js')
    const { MIRRORS } = await import('/page/march/config.ts')
    const module = await WebAssembly.compileStreaming(fetch('/page/core.wasm'))
    const coreInst = await WebAssembly.instantiate(module)
    const core = coreInst.exports
    const gpu = await gpuMod.openGpu()
    const { device } = gpu
    const errors = []
    device.addEventListener('uncapturederror', (e) => errors.push(String(e.error?.message ?? e).slice(0, 400)))

    // Synthetic BAY1 pack: 0..640 in X and Z, 1 m knots (gstep = 10, gw = 65), 20% slope along +X.
    // Knot i sits at x = 10*i with ground = 100 + 2*i, so roadField stores 101 + 2*i.
    const gw = 65, tw = 128
    const headerWords = [0x31594142, 0, 0, 640, 10, gw, 0, 0, 5, tw, 0, 0, 0, 0, 0, 0]
    const packBytes = new Uint8Array(64 + gw * gw * 2 + tw * tw * 2 + tw * tw * 2)
    const dv = new DataView(packBytes.buffer)
    headerWords.forEach((v, idx) => dv.setInt32(idx * 4, v, true))
    let off = 64
    for (let j = 0; j < gw; j++) {
      for (let i = 0; i < gw; i++) {
        dv.setInt16(off, 100 + i * 2, true)
        off += 2
      }
    }
    for (let k = 0; k < tw * tw; k++) {
      dv.setInt16(off, -32768, true)
      off += 2
    }
    for (let j = 0; j < tw; j++) {
      const cls = j < 24 ? 0 : j < 30 ? 1 : j < 50 ? 6 : j < 54 ? 4 : 6
      packBytes.fill(cls, off, off + tw)
      off += tw
    }
    packBytes.fill(3, off, off + tw * tw)

    core.bay_begin()
    const room = core.bay_room(packBytes.length)
    new Uint8Array(core.memory.buffer, room, packBytes.length).set(packBytes)
    const loadedPacks = core.bay_load()

    const CONCRETE = 7, ROCK = 2
    const grey = (step) => 1 + Math.min(step, 14)
    const kindOf = (mat, ci) => mat | (ci << 8)
    const K_PAVING = kindOf(CONCRETE, grey(5)) // 0x0607
    const K_YARD = kindOf(CONCRETE, grey(3))   // 0x0407
    const K_ROCK = ROCK
    const GROUND_BIT = 0x04000000

    // Exact surveyed plane and ungraded integer top cell at integer x.
    const planeY = (wx) => 101.0 + (wx - 0.5) * 0.2
    const originalY = (x) => Math.floor(101.0 + x * 0.2 + 0.5001) - 1

    const inHole = (x, z) => x >= 200 && x < 214 && z >= 188 && z < 202
    const inStairs = (x, z) => x >= 150 && x < 260 && z >= 280 && z < 320
    const stairTop = (x) => 131 + Math.floor((x - 150) / 10) * 2

    const kindAt = (x, y, z) => {
      if (x < 80 || x >= 340 || z < 100 || z >= 340) return 0
      const orig = originalY(x)
      if (y < orig - 12) return 0
      if (z >= 115 && z < 150) {
        return y <= orig + 1 ? K_PAVING : 0
      }
      if (z >= 150 && z < 250) {
        const top = inHole(x, z) ? orig - 5 : orig
        return y <= top ? K_YARD : 0
      }
      if (z >= 250 && z < 275) {
        return y <= orig ? K_ROCK : 0
      }
      if (inStairs(x, z)) {
        return y <= stairTop(x) ? K_YARD : 0
      }
      return 0
    }

    const LEVELS = 4, GRID = [8, 4, 8]
    const SLOTS = GRID[0] * GRID[1] * GRID[2]
    const SUP_WORDS = (SLOTS / 64) * 2
    const COL_ROOFS = GRID[0] * GRID[2]
    const BLK_ROOFS = (GRID[0] / 4) * (GRID[2] / 4)
    const STRIDE = SLOTS + SUP_WORDS + COL_ROOFS + BLK_ROOFS
    const POOL_WORDS = 2 << 20

    const pages = pagedSectors(module, POOL_WORDS)
    const poolBuffer = device.createBuffer({ size: POOL_WORDS * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
    const topBuffer = device.createBuffer({ size: STRIDE * LEVELS * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
    const top = new Uint32Array(STRIDE * LEVELS)
    const signed = new Int32Array(top.buffer)
    for (let L = 0; L < LEVELS; L++) signed.fill(-1000000, L * STRIDE + SLOTS + SUP_WORDS, (L + 1) * STRIDE)

    let roof0 = 0
    for (let sy = 1; sy < 3; sy++) {
      for (let sz = 1; sz < 6; sz++) {
        for (let sx = 1; sx < 6; sx++) {
          const cells = new Uint16Array(64 * 64 * 64)
          let any = false
          for (let y = 0; y < 64; y++) {
            const wy = sy * 64 + y
            for (let z = 0; z < 64; z++) {
              const wz = sz * 64 + z
              for (let x = 0; x < 64; x++) {
                const wx = sx * 64 + x
                const k = kindAt(wx, wy, wz)
                if (k) { cells[x + 64 * (z + 64 * y)] = k; any = true }
              }
            }
          }
          const made = any ? pages.put(cells, [sx, sy, sz]) : null
          if (!made) continue
          const slot = sx + GRID[0] * (sz + GRID[2] * sy)
          top[slot] = made.root
          const supX = sx >> 2, supZ = sz >> 2, supY = sy >> 2
          const supIdx = supX + (GRID[0] >> 2) * (supZ + (GRID[2] >> 2) * supY)
          const bit = (sx & 3) + 4 * (sz & 3) + 16 * (sy & 3)
          top[SLOTS + supIdx * 2 + (bit >> 5)] |= (1 << (bit & 31)) >>> 0
          const colTop = sy * 64 + made.high
          const colIdx = SLOTS + SUP_WORDS + sx + GRID[0] * sz
          signed[colIdx] = Math.max(signed[colIdx], colTop)
          const blkIdx = SLOTS + SUP_WORDS + COL_ROOFS + supX + (GRID[0] >> 2) * supZ
          signed[blkIdx] = Math.max(signed[blkIdx], colTop)
          roof0 = Math.max(roof0, colTop)
        }
      }
    }
    pages.flush((at, words) => device.queue.writeBuffer(poolBuffer, at * 4, words))
    device.queue.writeBuffer(topBuffer, 0, top)

    const levels = Array.from({ length: LEVELS }, (_, L) => ({
      index: L, grid: GRID, origin: [0, 0, 0], whole: { low: [0, 0, 0], high: [...GRID] },
      roof: L === 0 ? roof0 : 0, roofs: L === 0 ? [roof0, roof0, roof0, roof0] : [0, 0, 0, 0],
    }))
    const world = {
      options: { grid: GRID, levels: LEVELS, poolWords: POOL_WORDS, surveyedWalls: true, bricks: true, fineSun: false, fine: 0, workers: 0 },
      levels, stride: STRIDE, poolBuffer, topBuffer, flush() {},
    }

    const W = 640, H = 360
    const m = await marcher(device, 'rgba16float', world, false, false, [W, H])
    await m.whenWarm?.()

    // Upload the real core bay_road_field centred on the scene.
    const fieldPtr = core.bay_road_field(210, 210)
    const fieldWords = core.bay_road_field_words()
    m.roadField(new Float32Array(core.memory.buffer, fieldPtr >>> 0, fieldWords).slice())

    const target = gpuMod.offscreen(gpu, [W, H], 'rgba16float')
    const row16 = Math.ceil((W * 16) / 256) * 256
    const row8 = Math.ceil((W * 8) / 256) * 256
    const read0 = device.createBuffer({ size: row16 * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    const read1 = device.createBuffer({ size: row16 * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    const readCol = device.createBuffer({ size: row8 * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })

    const lookAt = (eye, to, tanHalf = 0.52) => {
      const f = to.map((v, i) => v - eye[i]), fl = Math.hypot(...f)
      const forward = f.map((v) => v / fl), rl = Math.hypot(forward[2], forward[0])
      const right = [-forward[2] / rl, 0, forward[0] / rl]
      const up = [
        right[1] * forward[2] - right[2] * forward[1],
        right[2] * forward[0] - right[0] * forward[2],
        right[0] * forward[1] - right[1] * forward[0],
      ]
      return { eye, forward, right, up, tanHalf }
    }

    const rayDir = (view, px, py) => {
      const aspect = W / H
      const nx = ((px + 0.5) / W * 2 - 1) * view.tanHalf * aspect
      const ny = (1 - (py + 0.5) / H * 2) * view.tanHalf
      const dx = view.forward[0] + view.right[0] * nx + view.up[0] * ny
      const dy = view.forward[1] + view.right[1] * nx + view.up[1] * ny
      const dz = view.forward[2] + view.right[2] * nx + view.up[2] * ny
      const inv = 1 / Math.hypot(dx, dy, dz)
      return [dx * inv, dy * inv, dz * inv]
    }

    const f16ToF32 = (h) => {
      const s = (h >>> 15) & 1, e = (h >>> 10) & 31, f = h & 1023
      if (e === 0) return (s ? -1 : 1) * Math.pow(2, -14) * (f / 1024)
      if (e === 31) return f ? NaN : (s ? -Infinity : Infinity)
      return (s ? -1 : 1) * Math.pow(2, e - 15) * (1 + f / 1024)
    }

    const draw = async (view, sparse, readColor = false) => {
      m.sparseVis = sparse
      const encoder = device.createCommandEncoder(), labels = []
      const begin = encoder.beginComputePass.bind(encoder)
      encoder.beginComputePass = (d) => { labels.push(d?.label ?? ''); return begin(d) }
      m.draw(encoder, target, view, MIRRORS, 1)
      encoder.copyTextureToBuffer({ texture: m.vis0Texture }, { buffer: read0, bytesPerRow: row16 }, [W, H])
      encoder.copyTextureToBuffer({ texture: m.vis1Texture }, { buffer: read1, bytesPerRow: row16 }, [W, H])
      if (readColor) {
        encoder.copyTextureToBuffer({ texture: target.texture }, { buffer: readCol, bytesPerRow: row8 }, [W, H])
      }
      device.queue.submit([encoder.finish()])
      await read0.mapAsync(GPUMapMode.READ)
      const vis0 = new Uint32Array(read0.getMappedRange().slice(0))
      read0.unmap()
      await read1.mapAsync(GPUMapMode.READ)
      const vis1 = new Float32Array(read1.getMappedRange().slice(0))
      read1.unmap()
      let color = null
      if (readColor) {
        await readCol.mapAsync(GPUMapMode.READ)
        color = new Uint16Array(readCol.getMappedRange().slice(0))
        readCol.unmap()
      }
      return { vis0, vis1, color, labels }
    }

    const away = lookAt([120, 220, 120], [10, 120, 10])
    // Wait for lazy multi-pass visibility pipelines to finish compiling.
    let sparseLabels = []
    for (let i = 0; i < 120 && !sparseLabels.includes('march-vis-flat'); i++) {
      if (i) await new Promise((r) => setTimeout(r, 50))
      sparseLabels = (await draw(away, true)).labels
    }

    const stride4 = row16 >> 2
    const strideCol = row8 >> 1
    const unpackSlope = (meta) => {
      const code = Math.round(meta) - 1
      return [((code & 2047) - 1024) / 1800, (((code >>> 11) & 2047) - 1024) / 1800]
    }

    const VIEWS = {
      // Sloping concrete lot right beside the pavement slab, looking uphill so 10 cm risers face the eye.
      lot: lookAt([164, 152, 168], [238, 148, 166]),
      // Looking straight down into the dug hole carved inside the sloping lot.
      hole: lookAt([182, 164, 195], [207, 138, 195]),
      // Looking uphill at the 20 cm concrete stair flight on the exact same 20% slope.
      stairs: lookAt([162, 152, 300], [220, 145, 300]),
    }

    // 1. Sloping lot beside pavement
    const lotOne = await draw(VIEWS.lot, false, true)
    await draw(away, true)
    const lotParts = await draw(VIEWS.lot, true, false)

    let lotPixels = 0, lotRefined = 0, lotRisers = 0, lotMaxPlaneErr = 0, lotMaxSlopeErr = 0, pavePixels = 0
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const at = y * stride4 + x * 4
        const w = lotOne.vis0[at + 3]
        if (((w >>> 23) & 1) === 0) continue
        const kind = w & 0xffff
        const face = (w >>> 20) & 7
        const t = lotOne.vis1[at]
        const meta = lotOne.vis1[at + 2]
        const rd = rayDir(VIEWS.lot, x, y)
        const px = VIEWS.lot.eye[0] + rd[0] * t
        const py = VIEWS.lot.eye[1] + rd[1] * t
        const pz = VIEWS.lot.eye[2] + rd[2] * t
        if (kind === K_PAVING && px >= 175 && px <= 245 && pz >= 122 && pz <= 148) {
          pavePixels++
        }
        if (kind === K_YARD && px >= 176 && px <= 255 && pz >= 153 && pz <= 183) {
          lotPixels++
          if ((w & GROUND_BIT) !== 0 && meta > 0) {
            lotRefined++
            const [sx, sz] = unpackSlope(meta)
            lotMaxSlopeErr = Math.max(lotMaxSlopeErr, Math.abs(sx - 0.2), Math.abs(sz))
          }
          if (face !== 3) lotRisers++
          const err = Math.abs(py - planeY(px))
          if (err > lotMaxPlaneErr) lotMaxPlaneErr = err
        }
      }
    }
    // Check vertical columns across the lot for sudden dark horizontal bands from 1-3 px terrace risers.
    let maxDarkDip = 0
    for (let x = 220; x < 420; x += 2) {
      const col = []
      for (let y = 0; y < H; y++) {
        const at = y * stride4 + x * 4
        const w = lotOne.vis0[at + 3]
        if (((w >>> 23) & 1) === 0 || (w & 0xffff) !== K_YARD) continue
        const t = lotOne.vis1[at]
        const rd = rayDir(VIEWS.lot, x, y)
        const px = VIEWS.lot.eye[0] + rd[0] * t
        const pz = VIEWS.lot.eye[2] + rd[2] * t
        if (px < 178 || px > 250 || pz < 154 || pz > 182) continue
        const cAt = y * strideCol + x * 4
        const luma = 0.2126 * f16ToF32(lotOne.color[cAt]) + 0.7152 * f16ToF32(lotOne.color[cAt + 1]) + 0.0722 * f16ToF32(lotOne.color[cAt + 2])
        col.push([y, luma])
      }
      for (let i = 3; i + 3 < col.length; i++) {
        if (col[i + 3][0] - col[i - 3][0] !== 6) continue
        const localMean = 0.5 * (col[i - 3][1] + col[i + 3][1])
        if (localMean > 0.05) {
          const dip = (localMean - col[i][1]) / localMean
          if (dip > maxDarkDip) maxDarkDip = dip
        }
      }
    }

    // One pour of concrete: neither one flat tone nor a patchwork of 10 cm squares (#2580). Two points beside each other differ no more over the
    // line between two cells than inside one.
    const over = [], inside = []
    {
      const place = (x, y) => {
        const at = y * stride4 + x * 4, w = lotOne.vis0[at + 3]
        if (((w >>> 23) & 1) === 0 || (w & 0xffff) !== K_YARD) return null
        const t = lotOne.vis1[at], rd = rayDir(VIEWS.lot, x, y), px = VIEWS.lot.eye[0] + rd[0] * t, pz = VIEWS.lot.eye[2] + rd[2] * t
        if (px < 176 || px > 200 || pz < 154 || pz > 182) return null
        const c = y * strideCol + x * 4
        return { cell: `${Math.floor(px)},${Math.floor(pz)}`, luma: 0.2126 * f16ToF32(lotOne.color[c]) + 0.7152 * f16ToF32(lotOne.color[c + 1]) + 0.0722 * f16ToF32(lotOne.color[c + 2]) }
      }
      for (let y = 0; y < H; y++) for (let x = 0; x + 1 < W; x++) {
        const a = place(x, y), b = place(x + 1, y)
        if (a && b && a.luma + b.luma > 0) (a.cell === b.cell ? inside : over).push(2 * Math.abs(a.luma - b.luma) / (a.luma + b.luma))
      }
    }
    const mean = (list) => list.reduce((sum, v) => sum + v, 0) / Math.max(list.length, 1)
    const squares = { over: mean(over), inside: mean(inside), n: over.length }

    // 2. Dug hole inside sloping lot
    const holeOne = await draw(VIEWS.hole, false, false)
    await draw(away, true)
    const holeParts = await draw(VIEWS.hole, true, false)

    let holeFloorPixels = 0, holeFloorRefined = 0, holeFloorMaxErr = 0
    let holeRimPixels = 0, holeRimRefined = 0
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const at = y * stride4 + x * 4
        const w = holeOne.vis0[at + 3]
        if (((w >>> 23) & 1) === 0 || (w & 0xffff) !== K_YARD) continue
        const t = holeOne.vis1[at]
        const meta = holeOne.vis1[at + 2]
        const rd = rayDir(VIEWS.hole, x, y)
        const px = VIEWS.hole.eye[0] + rd[0] * t
        const py = VIEWS.hole.eye[1] + rd[1] * t
        const pz = VIEWS.hole.eye[2] + rd[2] * t
        if (px >= 202 && px <= 212 && pz >= 190 && pz <= 200) {
          const face = (w >>> 20) & 7
          const cellX = holeOne.vis0[at] | 0
          const expectedFloor = originalY(cellX) - 5 + 1
          if (face === 3 && Math.abs(py - expectedFloor) < 0.25) {
            holeFloorPixels++
            if ((w & GROUND_BIT) !== 0 || meta > 0) holeFloorRefined++
            holeFloorMaxErr = Math.max(holeFloorMaxErr, Math.abs(py - expectedFloor))
          }
        } else if (px >= 190 && px <= 197 && pz >= 190 && pz <= 200) {
          holeRimPixels++
          if ((w & GROUND_BIT) !== 0 && meta > 0) holeRimRefined++
        }
      }
    }

    // 3. 20 cm stair flight on the same 20% slope
    const stairsOne = await draw(VIEWS.stairs, false, false)
    await draw(away, true)
    const stairsParts = await draw(VIEWS.stairs, true, false)

    let stairPixels = 0, stairRefined = 0, stairTreads = 0, stairRisers = 0
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const at = y * stride4 + x * 4
        const w = stairsOne.vis0[at + 3]
        if (((w >>> 23) & 1) === 0 || (w & 0xffff) !== K_YARD) continue
        const face = (w >>> 20) & 7
        const t = stairsOne.vis1[at]
        const meta = stairsOne.vis1[at + 2]
        const rd = rayDir(VIEWS.stairs, x, y)
        const px = VIEWS.stairs.eye[0] + rd[0] * t
        const pz = VIEWS.stairs.eye[2] + rd[2] * t
        if (px >= 170 && px <= 240 && pz >= 286 && pz <= 314) {
          stairPixels++
          if ((w & GROUND_BIT) !== 0 || meta > 0) stairRefined++
          if (face === 3) stairTreads++
          if (face === 1 || face === 2) stairRisers++
        }
      }
    }

    // 4. Single-pass vs multi-pass pixel-for-pixel agreement across all three views
    const diffPasses = (one, parts) => {
      let offCount = 0
      const sample = []
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const at = y * stride4 + x * 4
          const a = one.vis0[at + 3], b = parts.vis0[at + 3]
          const da = one.vis1[at], db = parts.vis1[at]
          const ma = one.vis1[at + 2], mb = parts.vis1[at + 2]
          const same = a === b
            && (da < 0 ? db < 0 : Math.abs(da - db) < 0.02 + da * 0.001)
            && Math.abs(ma - mb) <= 2.0
          if (!same) {
            offCount++
            if (sample.length < 4) {
              sample.push(`${x},${y} ${a.toString(16)}/${b.toString(16)} t=${da.toFixed(2)}/${db.toFixed(2)} m=${ma.toFixed(0)}/${mb.toFixed(0)}`)
            }
          }
        }
      }
      return { offCount, sample }
    }

    return {
      loadedPacks,
      errors,
      lot: { lotPixels, pavePixels, lotRefined, lotRisers, lotMaxPlaneErr, lotMaxSlopeErr, maxDarkDip, squares },
      hole: { holeFloorPixels, holeFloorRefined, holeFloorMaxErr, holeRimPixels, holeRimRefined },
      stairs: { stairPixels, stairRefined, stairTreads, stairRisers },
      passes: {
        lot: diffPasses(lotOne, lotParts),
        hole: diffPasses(holeOne, holeParts),
        stairs: diffPasses(stairsOne, stairsParts),
      },
    }
  })

  check(report.loadedPacks === 1, `synthetic Bay pack loaded (${report.loadedPacks})`)
  check(report.errors.length === 0, `no GPU errors ${report.errors.slice(0, 2).join(' | ')}`)
  check(report.lot.pavePixels > 500 && report.lot.lotPixels > 5000,
    `sloping lot (${report.lot.lotPixels} px) visible beside pavement (${report.lot.pavePixels} px)`)
  check(report.lot.lotRisers === 0 && report.lot.lotRefined === report.lot.lotPixels,
    `sloping lot has zero terrace risers (${report.lot.lotRisers}) and all pixels refined (${report.lot.lotRefined}/${report.lot.lotPixels})`)
  check(report.lot.lotMaxPlaneErr < 0.05,
    `sloping lot lies within 5 mm of surveyed plane (max ${(report.lot.lotMaxPlaneErr * 100).toFixed(2)} mm)`)
  check(report.lot.lotRefined > 0 && report.lot.lotMaxSlopeErr < 0.01,
    `sloping lot normal matches 20% grade (refined ${report.lot.lotRefined}, max slope err ${report.lot.lotMaxSlopeErr.toFixed(4)})`)
  check(report.lot.maxDarkDip < 0.12,
    `no dark riser bands across sloping lot (max dip ${(report.lot.maxDarkDip * 100).toFixed(1)}%)`)
  const { squares } = report.lot
  check(squares.n > 500 && squares.inside > 0.001 && squares.over < 1.5 * squares.inside,
    `one pour of concrete, neither flat nor in 10 cm squares (neighbours differ by ${(100 * squares.over).toFixed(2)} % over a cell's edge, ${(100 * squares.inside).toFixed(2)} % inside one, ${squares.n} edges)`)
  check(report.hole.holeFloorPixels > 500 && report.hole.holeFloorRefined === 0 && report.hole.holeFloorMaxErr < 0.02,
    `dug hole floor unchanged (${report.hole.holeFloorPixels} px, refined ${report.hole.holeFloorRefined}, max err ${(report.hole.holeFloorMaxErr * 100).toFixed(2)} mm)`)
  check(report.hole.holeRimPixels > 200 && report.hole.holeRimRefined === report.hole.holeRimPixels,
    `intact rim around dug hole stays smooth (${report.hole.holeRimRefined}/${report.hole.holeRimPixels} px)`)
  check(report.stairs.stairPixels > 1000 && report.stairs.stairRefined === 0 && report.stairs.stairTreads > 200 && report.stairs.stairRisers > 200,
    `20 cm stair flight unchanged (${report.stairs.stairPixels} px, refined ${report.stairs.stairRefined}, treads ${report.stairs.stairTreads}, risers ${report.stairs.stairRisers})`)
  for (const [name, d] of Object.entries(report.passes)) {
    check(d.offCount === 0, `single-pass and multi-pass agree on ${name} (${d.offCount} px off) ${d.sample.join(' | ')}`)
  }
} finally {
  await browser.close()
  app.stop()
}

console.log(failures.length ? `\n${failures.length} FAILED${RAW_MODE ? ' (--raw)' : ''}` : `\nground-surface: all checks passed${RAW_MODE ? ' (--raw)' : ''}`)
process.exit(failures.length ? 1 : 0)
