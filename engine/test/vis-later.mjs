#!/usr/bin/env node
// The first pass in parts draws what it draws in one (#2580).
//
//   node engine/test/vis-later.mjs
//
// The large picture is traced in several passes: every second pixel each way, what lies flat between them, the edges, and
// two that take what those leave: far walls laid smooth (`cs_vis_walls`) and rays that go on through a pane or past the end
// of a far wall. A pixel that falls between two of them keeps what the frame before drew there. This draws a street with a
// see-through window and turned towers on levels 0 to 3, the wall planes of both ends of the towers told, once in one
// pass and once in parts, right after a frame that looks elsewhere, and holds the two against each other pixel by pixel.
// The real marcher over the real paged core. Two more views exercise
// a pier in open water and a surveyed wall with recessed trim and L0 fade.
// A deliberately broken flat pipeline tests pane restarts. Suppressing edges tests the other views.
// And once more with no far wall told, as in the released city, whose buildings have none: the picture and which way its
// walls look stay the same, the passes for what lies past a far wall are not begun at all, and which way a wall of cells looks
// is not worked out in the programs that walk (there it cost a street of that city a millisecond and a half of 11).
import { stripTypeScriptTypes } from 'node:module'
import { readFileSync } from 'node:fs'
import { CHROME, launchChrome, serve } from './kit.mjs'
import { servePagedSectors } from './lib/paged-sectors.ts'
import { WALL_SIDE, WALL_SLOTS, WALL_PLANE, FAR_WALL_BIN, FAR_WALL_PLANE, FAR_WALL_SIDE, FAR_WALL_SLOTS } from '../page/wall-surface.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

const app = await serve('/dev/null')
const browser = await launchChrome({ ...CHROME, headless: true })
try {
  const context = await browser.newContext({ viewport: { width: 320, height: 180 }, deviceScaleFactor: 1 })
  const page = await context.newPage()
  page.on('console', (m) => { if (m.type() === 'error') console.log(`  page: ${m.text()}`) })
  await servePagedSectors(page)
  await page.route('**/vis-later-scenes.js', route => route.fulfill({
    body: stripTypeScriptTypes(readFileSync(new URL('./lib/vis-later-scenes.ts', import.meta.url), 'utf8')),
    contentType: 'text/javascript',
  }))
  await page.route('**/vis-later-test', (route) => route.fulfill({
    status: 200,
    contentType: 'text/html; charset=utf-8',
    headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' },
    body: '<!doctype html><meta charset="utf-8"><title>Passes</title>',
  }))
  await page.goto(`${app.url}/vis-later-test`)
  const report = await page.evaluate(async ({ BIN, SIDE, PLANE, SLOTS_A_BIN, WALL_SIDE, WALL_SLOTS, WALL_PLANE }) => {
    const gpuMod = await import('/probe/gpu.ts')
    const { marcher } = await import('/page/march.ts')
    const { pagedSectors } = await import('/paged-sectors.js')
    const module = await WebAssembly.compileStreaming(fetch('/page/core.wasm'))
    const gpu = await gpuMod.openGpu()
    const { device } = gpu
    const { captureFlatControl, installCoast, wallSurvey, missedPaneRestarts, compareCoast } = await import('/vis-later-scenes.js')
    const control = captureFlatControl(device)
    const errors = []
    device.addEventListener('uncapturederror', (e) => errors.push(String(e.error?.message ?? e).slice(0, 400)))

    const { MIRRORS } = await import('/page/march/config.ts')
    const LEVELS = 4, GRID = [4, 4, 4], SLOTS = 64, STRIDE = SLOTS + 2 + 16 + 1, POOL_WORDS = 1 << 20
    const ang = 27 * Math.PI / 180
    const n = [Math.sin(ang), Math.cos(ang)], along = [n[1], -n[0]]
    // Middle, half length, half depth and top of each turned tower, in units of 10 cm, and the first level it is cut on:
    // nearer in there are only whole ones, as in the game, where a level stops short of what it has no room for.
    const TOWERS = [
      { at: [340, 220], long: 64, deep: 44, top: 160 },
      { at: [740, 480], long: 120, deep: 80, top: 240 },
      { at: [300, 760], long: 90, deep: 60, top: 330 },
    ]
    const kindAt = (x, y, z, L) => {
      const s = 1 << L
      const wx = (x + 0.5) * s, wy = (y + 0.5) * s, wz = (z + 0.5) * s
      if (wy < 2) return 7
      // A shop front along x with one big pane, its room behind it with a counter, and a wall at the back.
      if (wx >= 60 && wx < 160 && wz >= 60 && wz < 110 && wy < 70) {
        if (wy >= 66) return 7
        const inRoom = wx >= 64 && wx < 156 && wz >= 61 && wz < 106
        if (!inRoom) {
          const pane = wz < 61 && wx >= 70 && wx < 150 && wy >= 8 && wy < 50
          return pane ? 11 : 9
        }
        return wz >= 80 && wz < 86 && wx >= 90 && wx < 130 && wy < 14 ? 12 : 0
      }
      for (const t of TOWERS) {
        const dx = wx - t.at[0], dz = wz - t.at[1]
        const u = dx * along[0] + dz * along[1], v = dx * n[0] + dz * n[1]
        if (wy < t.top && Math.abs(u) <= t.long && Math.abs(v) <= t.deep) {
          return wy >= t.top - 8 ? 7 : (Math.floor(wy / 16) & 1 ? 11 | (248 << 8) : 9)
        }
      }
      return 0
    }

    const pages = pagedSectors(module, POOL_WORDS)
    const poolBuffer = device.createBuffer({ size: POOL_WORDS * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
    // Append the L0 column fade table read at FADE_BASE.
    const topBuffer = device.createBuffer({ size: (STRIDE * LEVELS + 16) * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
    const top = new Uint32Array(STRIDE * LEVELS + 16), signed = new Int32Array(top.buffer)
    const levels = []
    for (let L = 0; L < LEVELS; L++) {
      const base = L * STRIDE
      signed.fill(-1000000, base + SLOTS + 2, base + STRIDE)
      let roof = 0
      for (let sy = 0; sy < 4; sy++) for (let sz = 0; sz < 4; sz++) for (let sx = 0; sx < 4; sx++) {
        const cells = new Uint16Array(64 * 64 * 64)
        let any = false
        for (let y = 0; y < 64; y++) for (let z = 0; z < 64; z++) for (let x = 0; x < 64; x++) {
          const kind = kindAt(sx * 64 + x, sy * 64 + y, sz * 64 + z, L)
          if (kind) { cells[x + 64 * (z + 64 * y)] = kind; any = true }
        }
        const made = any ? pages.put(cells, [sx + L * 4, sy, sz]) : null
        if (!made) continue
        const slot = sx + 4 * (sz + 4 * sy), column = base + SLOTS + 2 + sx + 4 * sz
        top[base + slot] = made.root
        top[base + SLOTS + (slot >> 5)] |= (1 << (slot & 31)) >>> 0
        signed[column] = Math.max(signed[column], sy * 64 + made.high)
        roof = Math.max(roof, sy * 64 + made.high)
      }
      signed[base + STRIDE - 1] = roof
      const s = 1 << L
      levels.push({ index: L, grid: GRID, origin: [0, 0, 0], whole: { low: [0, 0, 0], high: [...GRID] }, roof: roof * s, roofs: [roof * s, roof * s, roof * s, roof * s] })
    }
    pages.flush((at, words) => device.queue.writeBuffer(poolBuffer, at * 4, words))
    device.queue.writeBuffer(topBuffer, 0, top)
    const world = {
      options: { grid: GRID, levels: LEVELS, poolWords: POOL_WORDS, surveyedWalls: true, bricks: true, fineSun: false, fine: 0, workers: 0 },
      levels, stride: STRIDE, poolBuffer, topBuffer, flush() {},
    }

    // The planes of the towers' four sides, every one of them told in every bin.
    const planes = []
    for (const t of TOWERS) {
      for (const [out, side, half, deep] of [[n, along, t.long, t.deep], [n.map((v) => -v), along, t.long, t.deep], [along, n, t.deep, t.long], [along.map((v) => -v), n, t.deep, t.long]]) {
        planes.push([t.at[0] + out[0] * deep, t.at[1] + out[1] * deep, half, out[0], out[1], 0, t.top, 0, 0])
      }
    }
    const lists = 4 + SIDE * SIDE
    const field = new Float32Array(lists + planes.length + planes.length * PLANE)
    field.set([0, 0, SIDE, lists + planes.length])
    field.fill(lists * SLOTS_A_BIN + planes.length, 4, lists)
    planes.forEach((p, i) => { field[lists + i] = i; field.set(p, lists + planes.length + i * PLANE) })

    const W = 640, H = 360
    const m = await marcher(device, 'rgba16float', world, false, false, [W, H])
    await m.whenWarm?.()
    m.farWallField(field)
    const target = gpuMod.offscreen(gpu, [W, H], 'rgba16float')
    const row = Math.ceil((W * 16) / 256) * 256
    const read = [0, 1].map(() => device.createBuffer({ size: row * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }))
    const lookAt = (eye, to, tanHalf = 0.6) => {
      const f = to.map((v, i) => v - eye[i]), fl = Math.hypot(...f)
      const forward = f.map((v) => v / fl), rl = Math.hypot(forward[2], forward[0])
      const right = [-forward[2] / rl, 0, forward[0] / rl]
      const up = [right[1] * forward[2] - right[2] * forward[1], right[2] * forward[0] - right[0] * forward[2], right[0] * forward[1] - right[1] * forward[0]]
      return { eye, forward, right, up, tanHalf }
    }
    // `without`: a pass that is left out, to see that this would tell.
    let jitter = [0.23, -0.31]
    const draw = async (view, sparse, without = '', broken = null) => {
      m.sparseVis = sparse
      const encoder = device.createCommandEncoder(), labels = []
      const begin = encoder.beginComputePass.bind(encoder)
      encoder.beginComputePass = (d) => {
        labels.push(d?.label ?? '')
        const pass = begin(d)
        if (broken && d?.label === 'march-vis-flat') {
          const set = pass.setPipeline.bind(pass)
          pass.setPipeline = () => set(broken)
        }
        if (d?.label === without) pass.dispatchWorkgroupsIndirect = () => {}
        return pass
      }
      m.draw(encoder, target, view, MIRRORS, 1, undefined, undefined, undefined, { jitter })
      encoder.copyTextureToBuffer({ texture: m.vis0Texture }, { buffer: read[0], bytesPerRow: row }, [W, H])
      encoder.copyTextureToBuffer({ texture: m.vis1Texture }, { buffer: read[1], bytesPerRow: row }, [W, H])
      device.queue.submit([encoder.finish()])
      const out = []
      for (const b of read) { await b.mapAsync(GPUMapMode.READ); out.push(new Uint32Array(b.getMappedRange().slice(0))); b.unmap() }
      return { cells: out[0], far: new Float32Array(out[1].buffer), labels }
    }

    const VIEWS = {
      window: lookAt([104, 16, 14], [112, 22, 80]),
      // Along the shop's own front, past it at the towers: panes at a slant, and the ends of far walls against the sky.
      street: lookAt([48, 20, 30], [420, 90, 260]),
      towers: lookAt([200, 120, 20], [420, 120, 420]),
      air: lookAt([60, 420, 80], [520, 90, 560]),
    }
    const away = lookAt([30, 200, 200], [-300, 20, 180])
    // (The passes come when they are compiled.)
    let labels = []
    for (let i = 0; i < 200 && !(labels.includes('march-vis-walls') && labels.includes('march-vis-panes')); i++) {
      if (i) await new Promise((r) => setTimeout(r, 100))
      labels = (await draw(away, true)).labels
    }
    const inOne = (await draw(away, false)).labels
    const rows = []
    for (const [name, view, told] of [true, false].flatMap((told) => Object.entries(VIEWS).map((v) => [...v, told]))) {
      m.farWallField(told ? field : field.slice(0, lists).fill(lists * SLOTS_A_BIN, 4))
      const one = await draw(view, false)
      const row4 = row >> 2
      const against = async (without) => {
        await draw(away, true)
        const parts = await draw(view, true, without)
        const count = { panes: 0, smooth: 0, sky: 0, off: 0, sample: [], labels: parts.labels }
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
          const at = y * row4 + x * 4
          const a = one.cells[at + 3], b = parts.cells[at + 3]
          // Bit 23: something is met. An opaque hit has its pane's distance negative.
          const met = ((a >>> 23) & 1) === 1, pane = one.far[at + 1] >= 0
          if (pane) count.panes++
          else if (!met) count.sky++
          else if (((a >>> 16) & 15) > 0 && one.far[at + 2] > 0) count.smooth++
          const dist = one.far[at], gone = Math.abs(dist - parts.far[at])
          const same = a === b && (dist < 0 ? parts.far[at] < 0 : gone < 0.02 + dist * 0.001) && (!pane || Math.abs(one.far[at + 1] - parts.far[at + 1]) < 0.02)
            && (!met || one.far[at + 2] === parts.far[at + 2])
          if (same) continue
          count.off++
          if (count.sample.length < 4) count.sample.push(`${x},${y} ${a.toString(16)}/${b.toString(16)} ${dist.toFixed(1)}/${parts.far[at].toFixed(1)}`)
        }
        return count
      }
      const all = await against('')
      const without = {}
      for (const pass of ['march-vis-near', 'march-vis-panes', 'march-vis-walls', 'march-vis-again']) without[pass] = (await against(pass)).off
      rows.push({ name: told ? name : `${name}, no far wall told`, told, ...all, without })
    }
    // Streaming mid-flight regression (#3199/#3205/#3206/#3207): when ready sectors lie in reachOf(L) outside whole
    // (including negative offsets from lv.cells or an empty whole box), cs_vis_near/cs_vis_walls and FAR_WALL_SURFACE
    // must pack/unpack in reachOf(L) coordinates and never corrupt bit 31 (isL0) or produce air/t<=0 pitch-black hits.
    const savedLevels = levels.map((lv) => ({ low: [...lv.whole.low], high: [...lv.whole.high], topOrigin: lv.topOrigin }))
    const partialRows = []
    for (const [tag, emptyFarWhole] of [['partial whole', false], ['empty far whole', true]]) {
      for (let L = 0; L < LEVELS; L++) {
        levels[L].topOrigin = [0, 0, 0]
        levels[L].whole = emptyFarWhole && L > 0
          ? { low: [2, 1, 2], high: [2, 1, 2] }
          : { low: [2, 1, 2], high: [3, 3, 3] }
      }
      for (const [name, view, told] of [
        ['window', VIEWS.window, true],
        ['street', VIEWS.street, true],
        ['towers', VIEWS.towers, true],
        ['air', VIEWS.air, true],
        ['towers', VIEWS.towers, false],
      ]) {
        m.farWallField(told ? field : field.slice(0, lists).fill(lists * SLOTS_A_BIN, 4))
        const one = await draw(view, false)
        await draw(away, true)
        const parts = await draw(view, true)
        const row4 = row >> 2
        let off = 0, badAir = 0, badT = 0
        const sample = []
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
          const at = y * row4 + x * 4
          const a = one.cells[at + 3], b = parts.cells[at + 3]
          const metB = ((b >>> 23) & 1) === 1
          if (metB && (b & 15) === 0) badAir++
          if (metB && parts.far[at] <= 0) badT++
          const met = ((a >>> 23) & 1) === 1, pane = one.far[at + 1] >= 0
          const dist = one.far[at], gone = Math.abs(dist - parts.far[at])
          const same = a === b && (dist < 0 ? parts.far[at] < 0 : gone < 0.02 + dist * 0.001) && (!pane || Math.abs(one.far[at + 1] - parts.far[at + 1]) < 0.02)
            && (!met || one.far[at + 2] === parts.far[at + 2])
          if (!same) {
            off++
            if (sample.length < 4) sample.push(`${x},${y} ${a.toString(16)}/${b.toString(16)} ${dist.toFixed(1)}/${parts.far[at].toFixed(1)}`)
          }
        }
        partialRows.push({ name: `${tag} · ${told ? name : `${name}, bare`}`, off, badAir, badT, sample })
      }
    }
    for (let L = 0; L < LEVELS; L++) {
      levels[L].whole = { low: savedLevels[L].low, high: savedLevels[L].high }
      levels[L].topOrigin = savedLevels[L].topOrigin
    }
    m.farWallField(field)
    const broken = await control()
    const windowBroken = await draw(VIEWS.window, true, '', broken)
    const windowOne = await draw(VIEWS.window, false)
    const missedRestarts = missedPaneRestarts(windowOne, windowBroken, W, H, row >> 2)

    const coast = pagedSectors(module, POOL_WORDS)
    installCoast(coast, top, STRIDE, LEVELS)
    coast.flush((at, words) => device.queue.writeBuffer(poolBuffer, at * 4, words))
    device.queue.writeBuffer(topBuffer, 0, top)
    for (const level of levels) {
      level.roof = signed[(level.index + 1) * STRIDE - 1] * (1 << level.index)
      level.roofs.fill(level.roof)
    }
    levels[0].topOrigin = [0, -1, 0]
    levels[0].whole.high[1] = 3
    m.farWallField(new Float32Array(4))
    m.wallField(wallSurvey(WALL_SIDE, WALL_SLOTS, WALL_PLANE))
    // The even/even coarse pixels survive the Bayer fade while some
    // intervening rays must drop to the next cascade.
    jitter = [0.23, -0.1]
    const coastRows = []
    for (const [name, view] of [
      ['bay', lookAt([128, 36, 105], [128, 0, 157], 0.25)],
      ['trim', lookAt([128, 31.99, 43], [128, 31.99, 63], 0.32)],
    ]) {
      coastRows.push(await compareCoast(name, draw, view, away, W, H, row >> 2))
    }
    return { rows, partialRows, errors, labels, inOne, coastRows, missedRestarts }
  }, { WALL_SIDE, WALL_SLOTS, WALL_PLANE, BIN: FAR_WALL_BIN, SIDE: FAR_WALL_SIDE, PLANE: FAR_WALL_PLANE, SLOTS_A_BIN: FAR_WALL_SLOTS })
  check(report.missedRestarts > 1000, `corrupt coarse pane restarts change ${report.missedRestarts} pixels`)
  for (const r of report.coastRows) {
    check(r.off === 0, `${r.name}: ${r.off} differing pixels ${r.sample.join(' | ')}`)
  }
  const [bay, trim] = report.coastRows
  check(bay.water > 1000 && bay.pier > 1000 && bay.blocked > 1000,
    `bay: omitting edges changes ${bay.water} pixels, ${bay.pier} pier pixels, ${bay.blocked} water pixels need edges in the pier column`)
  check(trim.wall > 100 && trim.fine > 1000 && trim.faded > 1000 && trim.skipped > 1000,
    `trim: omitting edges changes ${trim.wall} surveyed and ${trim.fine} quarter faces, ${trim.faded} need edges and ${trim.skipped} skip L0 during fade`)
  const by = Object.fromEntries(report.rows.map((r) => [r.name, r]))
  const told = report.rows.filter((r) => r.told), bare = report.rows.filter((r) => !r.told)
  const total = (pass, rows = told) => rows.reduce((sum, r) => sum + r.without[pass], 0)
  check(report.errors.length === 0, `no GPU errors ${report.errors.slice(0, 2).join(' | ')}`)
  check(['march-vis-coarse', 'march-vis-near-coarse', 'march-vis-flat', 'march-vis-edges', 'march-vis-near', 'march-vis-panes', 'march-vis-walls', 'march-vis-again'].every((l) => report.labels.includes(l))
    && report.inOne.includes('march-vis') && !report.inOne.includes('march-vis-edges'), 'the picture is traced in parts, and in one pass to hold it against')
  check(by.window.panes > 50000 && by.towers.smooth > 20000 && by.air.smooth > 20000,
    `there is glass to look through (${by.window.panes} pixels) and far wall to lay smooth (${by.towers.smooth} and ${by.air.smooth})`)
  for (const r of report.rows) check(r.off <= 5, `${r.name}: ${r.off} of ${640 * 360} pixels differ (at most 5) ${r.sample.join(' | ')}`)
  for (const r of report.partialRows) {
    check(r.badAir === 0 && r.badT === 0 && r.off <= 5, `${r.name}: badAir=${r.badAir} badT=${r.badT} off=${r.off} ${r.sample.join(' | ')}`)
  }
  // Any of them left out has to show, or this says nothing of it.
  check(total('march-vis-near') > 5000 && total('march-vis-panes') > 5000 && total('march-vis-walls') > 5000 && total('march-vis-again') > 5,
    `a pass left out shows: near ${total('march-vis-near')}, panes ${total('march-vis-panes')}, far walls ${total('march-vis-walls')}, rays past the end of one ${total('march-vis-again')} pixels off`)
  check(told.every((r) => r.labels.includes('march-vis-again')) && bare.every((r) => r.labels.includes('march-vis-walls') && !r.labels.includes('march-vis-again')),
    'with no far wall told no pass is begun for what lies past one')
  check(total('march-vis-walls', bare) > 5000, `and which way a wall of cells looks still comes of the walls' own pass (${total('march-vis-walls', bare)} pixels off without it)`)
  // (A program pays for code it does not run: these may stand in the one-pass program and the walls' own, not in the four that walk.)
  const visSrc = readFileSync(new URL('../page/march-trace/vis.ts', import.meta.url), 'utf8')
  const asks = visSrc.split('fn cs_vis_walls')[0].split('fn storeOpaque')[1]
  const branches = asks.split(/\n(?= *(?:\} )?else if|(?= *if \())/).filter((b) => b.includes('ringTurn('))
  check(branches.length > 0 && branches.every((b) => b.includes('!FAR_LATER &&')), `the programs that walk do not have that work in them (${branches.length} places)`)
  check(asks.includes('if (NEAR_LATER)') && visSrc.includes('fn cs_vis_near(') && visSrc.includes('override WARP_LATER: bool = false;'),
    'coarse/edge walks defer near L0 surface refinement (cs_vis_near) and unveiled foliage warp (WARP_LATER) cleanly (#2855)')
} finally {
  await browser.close()
  app.stop()
}
console.log(failures.length ? `\n${failures.length} FAILED` : '\npasses: all checks passed')
process.exit(failures.length ? 1 : 0)
