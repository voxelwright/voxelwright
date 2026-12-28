#!/usr/bin/env node
// Ground that comes up over the floor of a GI voxel is no block of 80 cm beside the ground a few centimetres lower (#2580).
//
//   node engine/test/gi-ground.mjs [--blocks]
//
// The voxel GI's nearest voxels are 80 cm. One counted as solid as soon as the ground filled its lowest 20 to 40 cm, so on a
// lot that rises slowly every 80 cm square where that began stood as a wall half a metre high, and laid a dark square on the
// ground next to it. This lays such a lot (5 %), a floor over a room and a wall through the real voxelizer
// (page/gi-world.ts) and reads its voxels back: over the ground there is none until the ground fills most of it, the
// voxel under it is solid and has the surface's colour, and the floor and the wall stay closed.
// `--blocks` takes the rule out, as it was: the check then fails.
import { CHROME, launchChrome, serve } from './kit.mjs'
import { servePagedSectors } from './lib/paged-sectors.mjs'

const BLOCKS = process.argv.includes('--blocks')
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

const app = await serve('/dev/null')
const browser = await launchChrome({ ...CHROME, headless: true })
try {
  const context = await browser.newContext({ viewport: { width: 320, height: 180 }, deviceScaleFactor: 1 })
  const page = await context.newPage()
  page.on('console', (m) => { if (m.type() === 'error') console.log(`  page: ${m.text()}`) })
  await servePagedSectors(page)
  await page.route('**/gi-ground-test', (route) => route.fulfill({
    status: 200,
    contentType: 'text/html; charset=utf-8',
    headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' },
    body: '<!doctype html><meta charset="utf-8"><title>GI ground</title>',
  }))
  await page.goto(`${app.url}/gi-ground-test`)

  const report = await page.evaluate(async (blocks) => {
    const gpuMod = await import('/probe/gpu.ts')
    const { marcher } = await import('/page/march.ts')
    const { pagedSectors } = await import('/paged-sectors.js')
    const { MIRRORS, EDITS_AT } = await import('/page/march/config.ts')
    const { createWorldVoxelizer } = await import('/page/gi-world.ts')
    const { GLOBALS, sunlitText, LIT_LETTERS, EDITS } = await import('/page/march.ts')
    const module = await WebAssembly.compileStreaming(fetch('/page/core.wasm'))
    const gpu = await gpuMod.openGpu()
    const { device } = gpu
    const errors = []
    device.addEventListener('uncapturederror', (e) => errors.push(String(e.error?.message ?? e).slice(0, 400)))
    if (blocks) {
      const make = device.createShaderModule.bind(device)
      device.createShaderModule = (d) => make({ ...d, code: d.code.replace('if (hi != 0u || lo < 3u || cBase1.y < 1) { return false; }', 'if (true) { return false; }') })
    }

    // Concrete soil under a paving 10 cm thick. The paving's top (the first cell of air) rises 1 in 20 along x, from y = 130.
    const SOIL = 7 | (3 << 8), PAVING = 7 | (13 << 8), FLOOR = 7 | (6 << 8)
    const top = (x) => 130 + Math.floor((x - 64) / 20)
    // A room at z 208..272 under a floor 40 cm thick (y 176 to 179: the lower half of a voxel) and a wall 40 cm thick by it.
    const kindAt = (x, y, z) => {
      if (x < 64 || x >= 320 || z < 64 || z >= 320 || y < 64) return 0
      if (y < top(x)) return y === top(x) - 1 ? PAVING : SOIL
      if (z >= 208 && z < 272 && y >= 176 && y < 180) return FLOOR
      if (z >= 206 && z < 210 && y < 192) return FLOOR
      return 0
    }

    const LEVELS = 4, GRID = [8, 4, 8], SLOTS = GRID[0] * GRID[1] * GRID[2]
    const SUP_WORDS = (SLOTS / 64) * 2, COL_ROOFS = GRID[0] * GRID[2], BLK_ROOFS = (GRID[0] / 4) * (GRID[2] / 4)
    const STRIDE = SLOTS + SUP_WORDS + COL_ROOFS + BLK_ROOFS, POOL_WORDS = 2 << 20
    const pages = pagedSectors(module, POOL_WORDS)
    const poolBuffer = device.createBuffer({ size: POOL_WORDS * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
    const topBuffer = device.createBuffer({ size: STRIDE * LEVELS * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
    const slots = new Uint32Array(STRIDE * LEVELS), roofs = new Int32Array(slots.buffer)
    for (let L = 0; L < LEVELS; L++) roofs.fill(-1000000, L * STRIDE + SLOTS + SUP_WORDS, (L + 1) * STRIDE)
    // Levels 0 and 1. (A cell of 20 cm is what its upper half holds, as the core's coarse cells keep the surface.)
    for (const L of [0, 1]) {
      for (let sy = 0; sy < (4 >> L); sy++) for (let sz = 0; sz < (6 >> L); sz++) for (let sx = 0; sx < (6 >> L); sx++) {
        const cells = new Uint16Array(64 ** 3)
        for (let y = 0; y < 64; y++) for (let z = 0; z < 64; z++) for (let x = 0; x < 64; x++) {
          const X = (sx * 64 + x) << L, Y = (sy * 64 + y) << L, Z = (sz * 64 + z) << L
          cells[x + 64 * (z + 64 * y)] = L ? kindAt(X, Y + 1, Z) || kindAt(X, Y, Z) : kindAt(X, Y, Z)
        }
        const made = pages.put(cells, [sx + 16 * L, sy, sz])
        if (!made) continue
        const base = L * STRIDE
        slots[base + sx + GRID[0] * (sz + GRID[2] * sy)] = made.root
        const sup = (sx >> 2) + (GRID[0] >> 2) * ((sz >> 2) + (GRID[2] >> 2) * (sy >> 2)), bit = (sx & 3) + 4 * (sz & 3) + 16 * (sy & 3)
        slots[base + SLOTS + sup * 2 + (bit >> 5)] |= (1 << (bit & 31)) >>> 0
        const high = sy * 64 + made.high
        for (const at of [base + SLOTS + SUP_WORDS + sx + GRID[0] * sz, base + SLOTS + SUP_WORDS + COL_ROOFS + (sx >> 2) + (GRID[0] >> 2) * (sz >> 2)]) roofs[at] = Math.max(roofs[at], high)
      }
    }
    pages.flush((at, words) => device.queue.writeBuffer(poolBuffer, at * 4, words))
    device.queue.writeBuffer(topBuffer, 0, slots)
    const levels = Array.from({ length: LEVELS }, (_, L) => ({
      index: L, grid: GRID, origin: [0, 0, 0], whole: { low: [0, 0, 0], high: [...GRID] },
      roof: 256 >> L, roofs: Array(4).fill(256 >> L),
    }))
    const world = {
      options: { grid: GRID, levels: LEVELS, poolWords: POOL_WORDS, surveyedWalls: true, bricks: true, fineSun: false, fine: 0, workers: 0 },
      levels, stride: STRIDE, poolBuffer, topBuffer, farFrom: 99, flush() {},
    }

    const looks = []
    const makeBuffer = device.createBuffer.bind(device)
    device.createBuffer = (d) => { const b = makeBuffer(d); if (d.size === EDITS_AT + EDITS * 32) looks.push(b); return b }
    const m = await marcher(device, 'rgba16float', world, false, false, [320, 180])
    await m.whenWarm?.()
    const eye = [192, 190, 192]
    const target = gpuMod.offscreen(gpu, [320, 180], 'rgba16float')
    const view = { eye, forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.5 }
    let encoder = device.createCommandEncoder()
    m.draw(encoder, target, view, MIRRORS, 1)
    device.queue.submit([encoder.finish()])

    const textures = new Map(), makeTexture = device.createTexture.bind(device)
    device.createTexture = (d) => {
      const t = makeTexture(d), view = t.createView.bind(t)
      t.createView = (how) => { const v = view(how); textures.set(v, t); return v }
      return t
    }
    const sunMap = device.createTexture({ size: [1, 1, 2], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING })
    const vox = await createWorldVoxelizer(device, world, { GLOBALS, sunlitText, LIT_LETTERS, EDITS }, {
      globals: m.globals, looks: looks[0] ?? device.createBuffer({ size: 65536, usage: GPUBufferUsage.UNIFORM }), sunMap: sunMap.createView({ dimension: '2d-array' }),
    })
    encoder = device.createCommandEncoder()
    const grid = vox.voxelize(encoder, { cameraPosCells: eye, anchor: [0, 0, 0], dark: 0, day: 1, forceFull: true })[0]
    const [nx, ny, nz] = grid.size, row = Math.ceil(nx * 4 / 256) * 256
    const back = device.createBuffer({ size: row * ny * nz, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    encoder.copyTextureToBuffer({ texture: textures.get(grid.albedoOpacity) }, { buffer: back, bytesPerRow: row, rowsPerImage: ny }, [nx, ny, nz])
    device.queue.submit([encoder.finish()])
    await back.mapAsync(GPUMapMode.READ)
    const bytes = new Uint8Array(back.getMappedRange())
    const at = (x, y, z) => {
      const [X, Y, Z] = [x, y, z].map((v, i) => Math.floor((v - grid.originCells[i]) / 8))
      return [...bytes.subarray(row * (Y + ny * Z) + 4 * X, row * (Y + ny * Z) + 4 * X + 4)]
    }

    // The lot, voxel by voxel along its rise: how much of the voxel its top lies in is filled, and what is said of it.
    const lot = []
    for (let x = 72; x < 312; x += 8) {
      const high = top(x + 4), low = Math.floor((high - 1) / 8) * 8
      lot.push({ x, filled: high - low, over: at(x, low, 100)[3], under: at(x, low - 8, 100) })
    }
    const shut = (x0, x1, y, z0, z1) => { let open = 0; for (let x = x0; x < x1; x += 8) for (let z = z0; z < z1; z += 8) if (at(x, y, z)[3] < 200) open++; return open }
    return {
      errors, looks: looks.length, lot,
      floor: shut(72, 312, 176, 216, 272), room: at(200, 160, 240)[3],
      wall: [160, 168, 176, 184].map((y) => shut(72, 312, y, 200, 208)),
    }
  }, BLOCKS)
  const { lot } = report, low = lot.filter((v) => v.filled <= 5), full = lot.filter((v) => v.filled >= 7)
  const share = (list, ok) => `${list.filter(ok).length} of ${list.length}`
  check(report.errors.length === 0 && report.looks === 1, `no GPU errors ${report.errors.slice(0, 2).join(' | ')}`)
  check(low.length > 15 && low.every((v) => v.over < 128),
    `no block stands where the ground fills 10 to 50 cm of a voxel (${share(low, (v) => v.over < 128)}; wrong at ${low.filter((v) => v.over >= 128).map((v) => `${v.filled}0 cm`).join(', ') || 'none'})`)
  check(full.length > 3 && full.every((v) => v.over > 200), `the voxel is solid where the ground fills 70 cm of it (${share(full, (v) => v.over > 200)})`)
  check(lot.every((v) => v.under[3] > 200), `the voxel under the ground is solid all along (${share(lot, (v) => v.under[3] > 200)})`)
  // (The paving is dark, the soil under it light.)
  check(low.every((v) => v.under[0] < 60), `light meets the paving's colour, not that of the soil under it (${low[0].under.slice(0, 3)})`)
  check(report.floor === 0 && report.room < 128, `a floor over a room stays closed (${report.floor} voxels open), the room under it is air`)
  check(report.wall.every((n) => n === 0), `a wall 40 cm thick stays closed (${report.wall} open, by the voxel up)`)
} finally {
  await browser.close()
  app.stop()
}
console.log(failures.length ? `\n${failures.length} FAILED${BLOCKS ? ' (--blocks)' : ''}` : '\ngi-ground: all checks passed')
process.exit(failures.length ? 1 : 0)
