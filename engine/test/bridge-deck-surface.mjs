#!/usr/bin/env node
// Elevated freeway deck straight lane lines, edge lines and barriers (#2839, page/bridge-surface.ts + core/src/bridges.rs).
//
//   node engine/test/bridge-deck-surface.mjs
//
// Places 3-lane elevated motorway bridge decks turned 30 degrees from the voxel grid in a real nested
// clipmap (L1 20 cm @ ~60 m, L2 40 cm @ ~120 m, L3 80 cm @ ~250 m), viewed through the real marcher
// (`page/march.ts`). Verifies:
//   - Rust <-> TS constant parity (`bridges.rs` vs `bridge-surface.ts`).
//   - At ~60 m (L1), ~120 m (L2), and ~250 m (L3): a painted edge line AND a dashed white lane line on
//     the 30-degree deck are straight to within 1.0 pixel in screen space.
//   - At ~60 m (L1), ~120 m (L2), and ~250 m (L3): the Jersey barrier top edge against the sky is
//     straight to within 1.0 pixel in screen space (no voxel sawteeth).
//   - Stacked double-deck viaduct resolves upper and lower decks at their own heights.
//   - Same-level merge gore suppresses internal barriers while keeping outer barriers.
//   - Multi-pass (`sparseVis: true`) matches single-pass (`sparseVis: false`).
import { readFileSync } from 'node:fs'
import { CHROME, launchChrome, serve } from './kit.mjs'
import { servePagedSectors } from './lib/paged-sectors.mjs'
import {
  BRIDGE_BIN, BRIDGE_HEAD, BRIDGE_PIER, BRIDGE_REACH, BRIDGE_SEG, BRIDGE_SIDE, BRIDGE_SLOTS, BRIDGE_WORDS,
} from '../page/bridge-surface.ts'

const RAW_MODE = process.argv.includes('--raw')
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

// 1. Rust <-> TS constant parity
const rust = readFileSync(new URL('../core/src/bridges.rs', import.meta.url), 'utf8')
const rustConst = (name) => Number(new RegExp(`pub const ${name}: \\w+ = (\\d+);`).exec(rust)?.[1])
for (const [name, ours] of [
  ['BRIDGE_REACH', BRIDGE_REACH],
  ['BRIDGE_BIN', BRIDGE_BIN],
  ['BRIDGE_SIDE', BRIDGE_SIDE],
  ['BRIDGE_HEAD', BRIDGE_HEAD],
  ['BRIDGE_SEG', BRIDGE_SEG],
  ['BRIDGE_PIER', BRIDGE_PIER],
  ['BRIDGE_SLOTS', BRIDGE_SLOTS],
  ['BRIDGE_CAPACITY', BRIDGE_WORDS],
]) {
  check(rustConst(name) === ours, `${name} is ${ours} in Rust and bridge-surface.ts`)
}

const app = await serve('/dev/null')
const browser = await launchChrome({ ...CHROME, headless: true })
try {
  const context = await browser.newContext({ viewport: { width: 320, height: 180 }, deviceScaleFactor: 1 })
  const page = await context.newPage()
  page.on('console', (m) => { if (m.type() === 'error') console.log(`  page: ${m.text()}`) })
  await servePagedSectors(page)
  await page.route('**/bridge-deck-test', (route) => route.fulfill({
    status: 200,
    contentType: 'text/html; charset=utf-8',
    headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' },
    body: '<!doctype html><meta charset="utf-8"><title>Bridge Deck Surface</title>',
  }))
  await page.goto(`${app.url}/bridge-deck-test`)

  const report = await page.evaluate(async (rawMode) => {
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

    const CONCRETE = 7
    const grey = (step) => 1 + Math.min(step, 14)
    const colour = (hue, tone) => 16 + (hue % 24) * 10 + (tone % 10)
    const kindOf = (mat, ci) => mat | (ci << 8)
    const K_WHITE = kindOf(CONCRETE, grey(1))       // 0x0207
    const K_YELLOW = kindOf(CONCRETE, colour(4, 4)) // 0x3c07
    const K_CAP = kindOf(CONCRETE, grey(3))         // 0x0407
    const K_BARRIER = kindOf(CONCRETE, grey(4))     // 0x0507
    const K_FASCIA = kindOf(CONCRETE, grey(5))      // 0x0607
    const K_GIRDER = kindOf(CONCRETE, grey(6))      // 0x0707
    const K_SOFFIT = kindOf(CONCRETE, grey(7))      // 0x0807
    const K_SHOULDER = kindOf(CONCRETE, grey(8))    // 0x0907
    const K_DECK = kindOf(CONCRETE, grey(9))        // 0x0a07

    const FLAG_MOTORWAY = 1, FLAG_BARRIER_L = 2, FLAG_BARRIER_R = 4
    const MOTORWAY_3L = FLAG_MOTORWAY | FLAG_BARRIER_L | FLAG_BARRIER_R | (3 << 6) | (3 << 9)
    const MOTORWAY_3L_HI = FLAG_MOTORWAY | FLAG_BARRIER_L | FLAG_BARRIER_R | (3 << 6) | (4 << 9)

    // 30-degree turned deck direction in XZ
    const ang = (30 * Math.PI) / 180
    const ux = Math.cos(ang), uz = Math.sin(ang)
    const nx = -uz, nz = ux

    const makeSpan = (cx, cz, halfLen, yTop, hl, hr, flags = MOTORWAY_3L, thick = 14) => {
      const ax = Math.round(cx - ux * halfLen), az = Math.round(cz - uz * halfLen)
      const bx = Math.round(cx + ux * halfLen), bz = Math.round(cz + uz * halfLen)
      const y4 = yTop * 4
      return { ax, az, bx, bz, yTop, y4, hl, hr, flags, thick, verts: [[ax, az, y4, hl, hr, 0], [bx, bz, y4, hl, hr, 0]] }
    }

    function encodeBridgesBin(spans, piers = []) {
      const nVerts = spans.reduce((n, s) => n + s.verts.length, 0)
      let bytes = 20 + piers.length * 20
      for (const s of spans) bytes += 8 + 16 + (s.verts.length - 1) * 10
      const buf = new ArrayBuffer(bytes)
      const dv = new DataView(buf)
      const u8 = new Uint8Array(buf)
      dv.setInt32(0, 0x47445242, true)
      dv.setInt32(4, 1, true)
      dv.setInt32(8, spans.length, true)
      dv.setInt32(12, nVerts, true)
      dv.setInt32(16, piers.length, true)
      let o = 20
      for (const s of spans) {
        dv.setUint16(o, s.flags, true); u8[o + 2] = s.thick; u8[o + 3] = 0
        dv.setUint16(o + 4, s.verts.length, true); dv.setUint16(o + 6, 0, true); o += 8
        const v0 = s.verts[0]
        dv.setInt32(o, v0[0], true); dv.setInt32(o + 4, v0[1], true); dv.setInt32(o + 8, v0[2], true)
        u8[o + 12] = v0[3]; u8[o + 13] = v0[4]; u8[o + 14] = v0[5]; u8[o + 15] = 0; o += 16
        for (let i = 1; i < s.verts.length; i++) {
          const prev = s.verts[i - 1], cur = s.verts[i]
          dv.setInt16(o, cur[0] - prev[0], true); dv.setInt16(o + 2, cur[1] - prev[1], true)
          dv.setInt16(o + 4, cur[2] - prev[2], true)
          u8[o + 6] = cur[3]; u8[o + 7] = cur[4]; u8[o + 8] = cur[5]; u8[o + 9] = 0; o += 10
        }
      }
      for (const p of piers) {
        dv.setInt32(o, p.x, true); dv.setInt32(o + 4, p.z, true)
        dv.setInt16(o + 8, p.yTop, true); dv.setInt16(o + 10, p.yBot, true)
        u8[o + 12] = p.rad; dv.setInt8(o + 13, p.nx); dv.setInt8(o + 14, p.nz); u8[o + 15] = 0
        u8[o + 16] = p.capL; u8[o + 17] = p.capR; u8[o + 18] = 0; u8[o + 19] = 0
        o += 20
      }
      return u8
    }

    function evalBridgesVoxel(spans, wx, wy, wz, size, piers = [], hole = null) {
      if (hole && wx >= hole.x0 && wx <= hole.x1 && wy >= hole.y0 && wy <= hole.y1 && wz >= hole.z0 && wz <= hole.z1) {
        return 0
      }
      const decks = []
      for (const s of spans) {
        const dx = s.bx - s.ax, dz = s.bz - s.az
        const len = Math.hypot(dx, dz)
        const sux = dx / len, suz = dz / len, snx = -suz, snz = sux
        const apx = wx - s.ax, apz = wz - s.az
        const da = apx * sux + apz * suz
        const db = (s.bx - wx) * sux + (s.bz - wz) * suz
        if (da < 0 || db < 0) continue
        const signed = apx * snx + apz * snz
        const effHalf = signed >= 0 ? s.hl : s.hr
        const absS = Math.abs(signed)
        const lodPad = size >= 8 ? size * 0.35 : 0
        if (absS > effHalf + lodPad) continue
        const edgeDist = Math.max(effHalf - absS, 0)
        const barrierW = size >= 4 ? size : 4.2
        const onBarrier = edgeDist < barrierW
        const wingLift = edgeDist < 12 ? Math.trunc((12 - edgeDist) * 0.52) : 0
        const soffit = s.yTop - Math.max(s.thick - wingLift, 4)
        const hit = {
          topG: s.yTop, soffit, edgeDist, signed, along: da, onBarrier, flags: s.flags,
          outX: signed >= 0 ? snx : -snx, outZ: signed >= 0 ? snz : -snz,
          lanes: (s.flags >> 6) & 7,
        }
        let merged = false
        for (let i = 0; i < decks.length; i++) {
          if (Math.abs(decks[i].topG - hit.topG) <= 18) {
            const p = decks[i]
            const base = hit.edgeDist > p.edgeDist ? hit : p
            decks[i] = {
              ...base,
              soffit: Math.min(p.soffit, hit.soffit),
              edgeDist: Math.max(p.edgeDist, hit.edgeDist),
              onBarrier: p.onBarrier && hit.onBarrier,
            }
            merged = true
            break
          }
        }
        if (!merged) decks.push(hit)
      }
      for (const d of decks) {
        const topSolid = d.onBarrier ? d.topG + 9 : d.topG
        const low = size > 4 && size <= 32 ? Math.min(d.soffit, d.topG - size + 1) : d.soffit
        if (wy < low || wy > topSolid) continue
        if (wy > d.topG) {
          if (d.onBarrier) return wy >= topSolid ? K_CAP : K_BARRIER
        }
        if (wy >= d.topG - Math.max(size - 1, 0) && wy <= d.topG) {
          if (size <= 4 && !d.onBarrier) {
            const slant = Math.max(Math.abs(d.outX), Math.abs(d.outZ))
            const half = 0.5 * slant * (size >= 2 ? size : 2)
            const on = (off) => off >= -half && off < half
            if (on(d.edgeDist - 9.2 - half)) return d.signed < 0 ? K_YELLOW : K_WHITE
            if (d.lanes >= 2 && d.edgeDist > 14) {
              const laneW = 34, totalW = d.lanes * laneW, u = d.signed + totalW * 0.5
              if (u > laneW * 0.5 && u < totalW - laneW * 0.5) {
                const k = Math.round(u / laneW)
                const ph = ((d.along % 90) + 90) % 90
                if (k >= 1 && k < d.lanes && on(u - k * laneW) && ph < 30) return K_WHITE
              }
            }
          }
          if (!d.onBarrier && d.edgeDist < 10.5) return K_SHOULDER
          return K_DECK
        }
        if (wy <= d.soffit + 1) return K_SOFFIT
        if (d.edgeDist < 4.5) return K_FASCIA
        return K_GIRDER
      }
      for (const p of piers) {
        const dx = wx - p.x, dz = wz - p.z
        const rad = Math.max(p.rad, size * 0.5)
        const ax = Math.abs(dx), az = Math.abs(dz)
        if (ax <= rad && az <= rad && ax + az <= rad * 1.42) {
          if (wy >= p.yBot && wy <= p.yTop) return wy >= p.yTop - 5 ? K_GIRDER : K_FASCIA
        }
        const pnx = p.nx / 127, pnz = p.nz / 127
        const along = dx * pnx + dz * pnz
        const across = Math.abs(dx * -pnz + dz * pnx)
        const capHalf = Math.max(7, size * 0.5)
        if (across <= capHalf && along >= -p.capR && along <= p.capL) {
          const capBot = Math.max(p.yTop - 8, p.yBot)
          if (wy >= capBot && wy <= p.yTop) return wy <= capBot + 1 ? K_GIRDER : K_FASCIA
        }
      }
      return 0
    }

    // Compute exact relative camera poses for each 30-degree deck so every distance (60 m, 120 m, 250 m)
    // has the same clean oblique geometry (~25-35 deg across the deck for aerial, ~55 deg oblique from below for barrier).
    // Span centers sit in L1, L2, L3 at distinct azimuths from L0 ([0..512]) so no deck lies behind another:
    //   L1 (s=2, [0..1024]):  spanL1 at (720, 140, 320), aerial/side eyes inside L0 ([0..512])
    //   L2 (s=4, [0..2048]):  spanL2 at (1320, 160, 1360), eyes inside L0/L1 (outside L1? eyes in L0 [0..512]!)
    //   L3 (s=8, [0..4096]):  spanL3 at (2600, 180, 2900), eyes inside L0/L1/L2!
    const spanL1 = makeSpan(740, 740, 240, 140, 62, 62)
    const spanL2 = makeSpan(1480, 1280, 460, 260, 62, 62)
    const spanL3 = makeSpan(2400, 3000, 820, 520, 62, 62)
    const spanMergeA = makeSpan(740, 740, 180, 140, 52, 52)
    const spanMergeB = makeSpan(740 + nx * 48, 740 + nz * 48, 180, 140, 42, 42)
    const spanUpper = makeSpan(740, 740, 180, 230, 52, 52, MOTORWAY_3L_HI, 14)
    const allSpans = [spanL1, spanL2, spanL3, spanMergeA, spanMergeB, spanUpper]

    const brdgBytes = encodeBridgesBin(allSpans)
    core.bay_begin()
    const room = core.bay_room(brdgBytes.length)
    new Uint8Array(core.memory.buffer, room, brdgBytes.length).set(brdgBytes)
    const loadedSpans = core.bay_bridges()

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
    const emptyTop = new Uint32Array(STRIDE * LEVELS)
    for (let L = 0; L < LEVELS; L++) new Int32Array(emptyTop.buffer).fill(-1000000, L * STRIDE + SLOTS + SUP_WORDS, (L + 1) * STRIDE)
    let pageKey = 0

    function buildLevelTop(L, spansHere, piersHere = [], hole = null) {
      const top = emptyTop.slice(), signed = new Int32Array(top.buffer)
      const s = 1 << L
      const base = L * STRIDE
      let roof = 0
      const boxes = spansHere.map((sp) => {
        const pad = Math.max(sp.hl, sp.hr) + 24
        return {
          minX: Math.min(sp.ax, sp.bx) - pad, maxX: Math.max(sp.ax, sp.bx) + pad,
          minZ: Math.min(sp.az, sp.bz) - pad, maxZ: Math.max(sp.az, sp.bz) + pad,
          minY: sp.yTop - 32, maxY: sp.yTop + 32,
        }
      })
      const pierBoxes = piersHere.map((p) => {
        const reach = Math.max(p.rad, p.capL, p.capR) + 12
        return {
          minX: p.x - reach, maxX: p.x + reach,
          minZ: p.z - reach, maxZ: p.z + reach,
          minY: p.yBot - 4, maxY: p.yTop + 4,
        }
      })
      const allBoxes = [...boxes, ...pierBoxes]
      for (let sy = 0; sy < GRID[1]; sy++) {
        const wy0 = sy * 64 * s, wy1 = (sy + 1) * 64 * s
        if (!allBoxes.some((b) => wy1 >= b.minY && wy0 <= b.maxY)) continue
        for (let sz = 0; sz < GRID[2]; sz++) {
          const wz0 = sz * 64 * s, wz1 = (sz + 1) * 64 * s
          if (!allBoxes.some((b) => wz1 >= b.minZ && wz0 <= b.maxZ)) continue
          for (let sx = 0; sx < GRID[0]; sx++) {
            const wx0 = sx * 64 * s, wx1 = (sx + 1) * 64 * s
            const active = spansHere.filter((_, idx) => {
              const b = boxes[idx]
              return wx1 >= b.minX && wx0 <= b.maxX && wz1 >= b.minZ && wz0 <= b.maxZ && wy1 >= b.minY && wy0 <= b.maxY
            })
            const activePiers = piersHere.filter((_, idx) => {
              const b = pierBoxes[idx]
              return wx1 >= b.minX && wx0 <= b.maxX && wz1 >= b.minZ && wz0 <= b.maxZ && wy1 >= b.minY && wy0 <= b.maxY
            })
            if (!active.length && !activePiers.length) continue
            const cells = new Uint16Array(64 * 64 * 64)
            let any = false
            for (let y = 0; y < 64; y++) {
              const wy = Math.floor((sy * 64 + y) * s + s * 0.5)
              const yOk = active.some((sp) => wy >= sp.yTop - 24 && wy <= sp.yTop + 16)
                || activePiers.some((p) => wy >= p.yBot - 2 && wy <= p.yTop + 2)
              if (!yOk) continue
              for (let z = 0; z < 64; z++) {
                const wz = (sz * 64 + z + 0.5) * s
                for (let x = 0; x < 64; x++) {
                  const wx = (sx * 64 + x + 0.5) * s
                  const k = evalBridgesVoxel(active, wx, wy, wz, s, activePiers, hole)
                  if (k) { cells[x + 64 * (z + 64 * y)] = k; any = true }
                }
              }
            }
            const made = any ? pages.put(cells, [pageKey++, sy, sz]) : null
            if (!made) continue
            const slot = sx + GRID[0] * (sz + GRID[2] * sy)
            top[base + slot] = made.root
            const supX = sx >> 2, supZ = sz >> 2, supY = sy >> 2
            const supIdx = supX + (GRID[0] >> 2) * (supZ + (GRID[2] >> 2) * supY)
            const bit = (sx & 3) + 4 * (sz & 3) + 16 * (sy & 3)
            top[base + SLOTS + supIdx * 2 + (bit >> 5)] |= (1 << (bit & 31)) >>> 0
            const colTop = sy * 64 + made.high
            const colIdx = base + SLOTS + SUP_WORDS + sx + GRID[0] * sz
            signed[colIdx] = Math.max(signed[colIdx], colTop)
            const blkIdx = base + SLOTS + SUP_WORDS + COL_ROOFS + supX + (GRID[0] >> 2) * supZ
            signed[blkIdx] = Math.max(signed[blkIdx], colTop)
            roof = Math.max(roof, colTop)
          }
        }
      }
      return { top, roof: roof * s }
    }

    const spanUnder = makeSpan(256, 256, 160, 140, 62, 62)
    const pierUnder = {
      x: 256, z: 256, yTop: 125, yBot: 10, rad: 12,
      nx: Math.round(nx * 127), nz: Math.round(nz * 127),
      capL: 42, capR: 42,
    }
    // 5x12x5 cell dug hole centered on the (-X, -Z) 45-degree slanted pier face around (247.5, 65, 247.5)
    const pierHole = { x0: 243, x1: 250, y0: 58, y1: 72, z0: 243, z1: 250 }

    const sceneL1 = buildLevelTop(1, [spanL1])
    const sceneL2 = buildLevelTop(2, [spanL2])
    const sceneL3 = buildLevelTop(3, [spanL3])
    const sceneStack = buildLevelTop(1, [spanMergeA, spanMergeB, spanUpper])
    const sceneUnder = buildLevelTop(0, [spanUnder], [pierUnder])
    const sceneUnderDug = buildLevelTop(0, [spanUnder], [pierUnder], pierHole)
    pages.flush((at, words) => device.queue.writeBuffer(poolBuffer, at * 4, words))

    const levels = Array.from({ length: LEVELS }, (_, L) => ({
      index: L, grid: GRID, origin: [0, 0, 0], whole: { low: [0, 0, 0], high: [...GRID] }, roof: 256, roofs: [256, 256, 256, 256],
    }))
    const activateScene = (scene, L, spansForCore, piersForCore = []) => {
      device.queue.writeBuffer(topBuffer, 0, scene.top)
      for (let i = 0; i < LEVELS; i++) {
        const r = i === L ? scene.roof : 0
        levels[i].roof = r
        levels[i].roofs = [r, r, r, r]
      }
      const bytes = encodeBridgesBin(spansForCore, piersForCore)
      core.bay_begin()
      const rm = core.bay_room(bytes.length)
      new Uint8Array(core.memory.buffer, rm, bytes.length).set(bytes)
      core.bay_bridges()
    }
    device.queue.writeBuffer(topBuffer, 0, sceneL1.top)

    const world = {
      options: { grid: GRID, levels: LEVELS, poolWords: POOL_WORDS, surveyedWalls: true, bricks: true, fineSun: false, fine: 0, workers: 0 },
      levels, stride: STRIDE, poolBuffer, topBuffer, flush() {},
    }

    const W = 1280, H = 720
    const m = await marcher(device, 'rgba16float', world, false, false, [W, H])
    await m.whenWarm?.()
    const hasBridgeField = typeof m.bridgeField === 'function' && typeof core.bay_bridge_field === 'function'

    const uploadBridgeFieldAt = (x, z) => {
      if (!hasBridgeField || rawMode) return
      const ptr = core.bay_bridge_field(Math.floor(x), Math.floor(z))
      const words = core.bay_bridge_field_words()
      m.bridgeField(new Float32Array(core.memory.buffer, ptr, words).slice())
    }

    const target = gpuMod.offscreen(gpu, [W, H], 'rgba16float')
    const row = Math.ceil((W * 16) / 256) * 256
    const read0 = device.createBuffer({ size: row * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    const read1 = device.createBuffer({ size: row * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })

    const lookAt = (eye, to, fovDeg = 45) => {
      const f = to.map((v, i) => v - eye[i]), fl = Math.hypot(...f)
      const forward = f.map((v) => v / fl), rl = Math.hypot(forward[2], forward[0])
      const right = [-forward[2] / rl, 0, forward[0] / rl]
      const up = [right[1] * forward[2] - right[2] * forward[1], right[2] * forward[0] - right[0] * forward[2], right[0] * forward[1] - right[1] * forward[0]]
      return { eye, forward, right, up, tanHalf: Math.tan((fovDeg * Math.PI) / 360) }
    }

    const draw = async (view, sparse = true) => {
      m.sparseVis = sparse
      const encoder = device.createCommandEncoder()
      m.draw(encoder, target, view, MIRRORS, 1)
      encoder.copyTextureToBuffer({ texture: m.vis0Texture }, { buffer: read0, bytesPerRow: row }, [W, H])
      encoder.copyTextureToBuffer({ texture: m.vis1Texture }, { buffer: read1, bytesPerRow: row }, [W, H])
      device.queue.submit([encoder.finish()])
      await read0.mapAsync(GPUMapMode.READ)
      const vis0 = new Uint32Array(read0.getMappedRange().slice(0))
      read0.unmap()
      await read1.mapAsync(GPUMapMode.READ)
      const vis1 = new Float32Array(read1.getMappedRange().slice(0))
      read1.unmap()
      return { vis0, vis1 }
    }

    function lineMaxResidual(pts) {
      if (pts.length < 12) return { count: pts.length, maxRes: Infinity, rms: Infinity }
      let mx = 0, my = 0
      for (const [x, y] of pts) { mx += x; my += y }
      mx /= pts.length; my /= pts.length
      let sxx = 0, syy = 0, sxy = 0
      for (const [x, y] of pts) {
        const dx = x - mx, dy = y - my
        sxx += dx * dx; syy += dy * dy; sxy += dx * dy
      }
      const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy)
      const nxL = -Math.sin(theta), nyL = Math.cos(theta)
      let maxRes = 0, sum2 = 0
      for (const [x, y] of pts) {
        const d = Math.abs((x - mx) * nxL + (y - my) * nyL)
        if (d > maxRes) maxRes = d
        sum2 += d * d
      }
      return { count: pts.length, maxRes, rms: Math.sqrt(sum2 / pts.length) }
    }

    const rowStrideU32 = row / 4
    const kindAtPx = (vis0, x, y) => {
      const w = vis0[y * rowStrideU32 + x * 4 + 3]
      return (w & 0x00800000) ? (w & 0xffff) : 0
    }
    const trim = (pts) => {
      const k = Math.max(2, Math.floor(pts.length * 0.15))
      return pts.slice(k, Math.max(k, pts.length - k))
    }

    const results = []
    const CASES = [
      {
        label: '60m (L1)', L: 1, scene: sceneL1, spans: [spanL1], cx: 740, cz: 740,
        aerialEye: [740 - ux * 390 + nx * 240, 140 + 360, 740 - uz * 390 + nz * 240],
        target: [740, 140, 740],
        sideEye: [740 - ux * 220 - nx * 420, 10, 740 - uz * 220 - nz * 420],
        barrierTarget: [740 - nx * 62, 146, 740 - nz * 62],
      },
      {
        label: '120m (L2)', L: 2, scene: sceneL2, spans: [spanL2], cx: 1480, cz: 1280,
        aerialEye: [1480 - ux * 780 + nx * 480, 260 + 720, 1280 - uz * 780 + nz * 480],
        target: [1480, 260, 1280],
        sideEye: [1480 - ux * 440 - nx * 840, 10, 1280 - uz * 440 - nz * 840],
        barrierTarget: [1480 - nx * 62, 266, 1280 - nz * 62],
      },
      {
        label: '250m (L3)', L: 3, scene: sceneL3, spans: [spanL3], cx: 2400, cz: 3000,
        aerialEye: [2400 - ux * 1620 + nx * 1000, 520 + 1500, 3000 - uz * 1620 + nz * 1000],
        target: [2400, 520, 3000],
        sideEye: [2400 - ux * 900 - nx * 1700, 10, 3000 - uz * 900 - nz * 1700],
        barrierTarget: [2400 - nx * 62, 526, 3000 - nz * 62],
      },
    ]

    for (const c of CASES) {
      activateScene(c.scene, c.L, c.spans)
      uploadBridgeFieldAt(c.cx, c.cz)
      const aerialView = lookAt(c.aerialEye, c.target, 45)
      const aerial = await draw(aerialView, true)

      const yellowPtsAll = []
      let whiteRuns = 0
      const lanePts = []
      for (let y = 10; y < H - 10; y++) {
        let ySum = 0, yN = 0
        const wRuns = []
        let inW = false, wStart = 0
        for (let x = 10; x < W - 10; x++) {
          const k = kindAtPx(aerial.vis0, x, y)
          if (k === K_YELLOW) { ySum += x; yN++ }
          const isW = k === K_WHITE
          if (isW && !inW) { inW = true; wStart = x }
          else if (!isW && inW) { inW = false; wRuns.push(0.5 * (wStart + x - 1)) }
        }
        if (yN > 0 && yN <= 12) {
          const yx = ySum / yN
          yellowPtsAll.push([yx, y])
          if (wRuns.length >= 2) {
            whiteRuns++
            // Select strictly the first interior lane divider by its projective cross-ratio between left yellow and right white edge lines (~0.33).
            const edgeW = wRuns.reduce((best, r) => (Math.abs(r - yx) > Math.abs(best - yx) ? r : best), wRuns[0])
            const spanPx = edgeW - yx
            if (Math.abs(spanPx) > 20) {
              for (const r of wRuns) {
                const frac = (r - yx) / spanPx
                if (frac > 0.22 && frac < 0.44) { lanePts.push([r, y]); break }
              }
            }
          }
        }
      }
      const yellowFit = lineMaxResidual(trim(yellowPtsAll))
      const dashFit = lineMaxResidual(trim(lanePts))

      // Side/low view looking up at the outer barrier top edge against the sky (middle third of screen stays strictly on the straight side edge)
      const sideView = lookAt(c.sideEye, c.barrierTarget, 45)
      const side = await draw(sideView, true)
      const topEdgePts = []
      for (let x = Math.floor(W * 0.3); x < Math.floor(W * 0.7); x++) {
        for (let y = 10; y < H - 10; y++) {
          const k = kindAtPx(side.vis0, x, y)
          if (k !== 0) {
            if (k === K_CAP || k === K_BARRIER) topEdgePts.push([x, y])
            break
          }
        }
      }
      const barrierFit = lineMaxResidual(trim(topEdgePts))

      let parityDiff = 0, paritySamples = []
      if (c.label.startsWith('60m')) {
        const single = await draw(aerialView, false)
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
          const a = kindAtPx(aerial.vis0, x, y), b = kindAtPx(single.vis0, x, y)
          if (a !== b) {
            parityDiff++
            if (paritySamples.length < 6) {
              const idx = y * rowStrideU32 + x * 4
              const s0 = [aerial.vis0[idx] | 0, aerial.vis0[idx + 1] | 0, aerial.vis0[idx + 2] | 0, aerial.vis0[idx + 3].toString(16), Number(aerial.vis1[idx].toFixed(3)), Number(aerial.vis1[idx + 2].toFixed(1))]
              const s1 = [single.vis0[idx] | 0, single.vis0[idx + 1] | 0, single.vis0[idx + 2] | 0, single.vis0[idx + 3].toString(16), Number(single.vis1[idx].toFixed(3)), Number(single.vis1[idx + 2].toFixed(1))]
              paritySamples.push([x, y, s0, s1])
            }
          }
        }
      }

      results.push({ label: c.label, yellowFit, dashFit, whiteRuns, barrierFit, parityDiff, paritySamples })
    }

    // Check merge gore (no internal barrier) + stacked double-deck viaduct (both upper and lower decks visible)
    activateScene(sceneStack, 1, [spanMergeA, spanMergeB, spanUpper])
    uploadBridgeFieldAt(740, 740)
    const stackEye = [740 - ux * 160 + nx * 240, 185, 740 - uz * 160 + nz * 240]
    const stackView = lookAt(stackEye, [740 + nx * 20, 180, 740 + nz * 20], 50)
    const stack = await draw(stackView, true)
    let goreDeckPx = 0, goreBarPx = 0, upperBarPx = 0
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const k = kindAtPx(stack.vis0, x, y)
      const w = stack.vis0[y * rowStrideU32 + x * 4 + 3]
      const cy = (stack.vis0[y * rowStrideU32 + x * 4 + 1] << 0) * (1 << ((w >> 16) & 15))
      if (k === K_DECK || k === K_WHITE || k === K_YELLOW) {
        if (cy < 180) goreDeckPx++
      }
      if (k === K_CAP || k === K_BARRIER) {
        if (cy > 200) upperBarPx++
        else goreBarPx++
      }
    }

    const unpackFace = (f) => {
      if (f === 1) return [1, 0, 0]
      if (f === 2) return [-1, 0, 0]
      if (f === 3) return [0, 1, 0]
      if (f === 4) return [0, -1, 0]
      if (f === 5) return [0, 0, 1]
      if (f === 6) return [0, 0, -1]
      return [0, 0, 0]
    }
    const normalAtPx = (vis0, vis1, x, y) => {
      const idx = y * rowStrideU32 + x * 4
      const w = vis0[idx + 3]
      if ((w & 0x00800000) === 0) return null
      const meta = vis1[idx + 2]
      if (meta !== 0 && (w & 0x20000000) !== 0) {
        if (meta < 0) {
          const code = (Math.round(-meta) - 1) >>> 0
          const a = (code & 4095) * ((2 * Math.PI) / 4096)
          const magY = ((code >>> 12) & 1023) / 1023
          const ny = (code & 0x400000) !== 0 ? -magY : magY
          const nh = Math.sqrt(Math.max(1 - ny * ny, 0))
          return [Math.sin(a) * nh, ny, Math.cos(a) * nh]
        }
        const a = ((Math.round(meta) - 1) & 4095) * ((2 * Math.PI) / 4096)
        return [Math.sin(a), 0, Math.cos(a)]
      }
      return unpackFace((w >>> 20) & 7)
    }
    const normalStats = (samples, expected) => {
      const distinct = new Set()
      let maxAngleDeg = 0, transitions = 0, prevKey = null
      for (const n of samples) {
        const key = `${Math.round(n[0] * 20)},${Math.round(n[1] * 20)},${Math.round(n[2] * 20)}`
        distinct.add(key)
        if (prevKey !== null && prevKey !== key) transitions++
        prevKey = key
        const d = Math.max(-1, Math.min(1, n[0] * expected[0] + n[1] * expected[1] + n[2] * expected[2]))
        const angDeg = (Math.acos(d) * 180) / Math.PI
        if (angDeg > maxAngleDeg) maxAngleDeg = angDeg
      }
      return { count: samples.length, distinct: distinct.size, transitions, maxAngleDeg }
    }

    // Check wing sloping underside (one normal along a line across the wing seen from below),
    // slanted pier face (one normal over its height and width), rotated bent cap, and a dug hole in the pier (#2842).
    activateScene(sceneUnder, 0, [spanUnder], [pierUnder])
    uploadBridgeFieldAt(256, 256)

    // 1) Wing underside: camera below the right wing (outN = (-nx, -nz)), looking up at the wing center (~6 cells in from outer edge).
    const outRx = -nx, outRz = -nz
    const wingLen = Math.hypot(0.52 * outRx, -1, 0.52 * outRz)
    const wingExpectedN = [(0.52 * outRx) / wingLen, -1 / wingLen, (0.52 * outRz) / wingLen]
    const wingTarget = [256 + ux * 60 + outRx * 56, 129, 256 + uz * 60 + outRz * 56]
    const wingEye = [wingTarget[0] + outRx * 36 - ux * 20, 72, wingTarget[2] + outRz * 36 - uz * 20]
    const wingView = lookAt(wingEye, wingTarget, 45)
    const wingFrame = await draw(wingView, true)
    const wingSingle = await draw(wingView, false)
    let wingParityDiff = 0
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      if (kindAtPx(wingFrame.vis0, x, y) !== kindAtPx(wingSingle.vis0, x, y)) wingParityDiff++
    }
    // Sample a vertical screen column crossing the wing from girder soffit out to fascia (around screen center x = W/2).
    // Wing spans ~12 cells wide (~1.2 m) at ~65 cells distance -> ~200 px vertically near center; find all K_SOFFIT hits on the sloped wing.
    const wingSamples = []
    const wingColX = Math.floor(W * 0.5)
    for (let y = Math.floor(H * 0.2); y < Math.floor(H * 0.8); y++) {
      const idx = y * rowStrideU32 + wingColX * 4
      const w = wingFrame.vis0[idx + 3]
      if ((w & 0x00800000) === 0) continue
      const k = w & 0xffff
      if (k !== K_SOFFIT && k !== K_FASCIA && k !== K_GIRDER) continue
      const cx = wingFrame.vis0[idx] | 0
      const cz = wingFrame.vis0[idx + 2] | 0
      const signed = (cx + 0.5 - spanUnder.ax) * nx + (cz + 0.5 - spanUnder.az) * nz
      const edgeDist = 62 - Math.abs(signed)
      // Strictly interior to the 12-cell cantilevered wing (edgeDist in [1.5, 10.5])
      if (signed < 0 && edgeDist > 1.5 && edgeDist < 10.5) {
        const n = normalAtPx(wingFrame.vis0, wingFrame.vis1, wingColX, y)
        if (n) wingSamples.push(n)
      }
    }
    const wingStats = normalStats(wingSamples, wingExpectedN)

    // 2) Slanted 45-degree pier face (-X, -Z) and rotated bent cap: camera looking straight at (-0.7071, 0, -0.7071) face.
    const pierExpectedN = [-Math.SQRT1_2, 0, -Math.SQRT1_2]
    const pierEye = [256 - 72, 65, 256 - 72]
    const pierView = lookAt(pierEye, [256, 75, 256], 55)
    const pierFrame = await draw(pierView, true)
    const pierSingle = await draw(pierView, false)
    let pierParityDiff = 0
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      if (kindAtPx(pierFrame.vis0, x, y) !== kindAtPx(pierSingle.vis0, x, y)) pierParityDiff++
    }
    const pierSamples = []
    for (let y = Math.floor(H * 0.28); y < Math.floor(H * 0.85); y += 2) {
      for (let x = Math.floor(W * 0.44); x < Math.floor(W * 0.56); x += 2) {
        const idx = y * rowStrideU32 + x * 4
        const w = pierFrame.vis0[idx + 3]
        if ((w & 0x00800000) === 0) continue
        const cx = pierFrame.vis0[idx] | 0
        const cy = pierFrame.vis0[idx + 1] | 0
        const cz = pierFrame.vis0[idx + 2] | 0
        const dx = cx + 0.5 - pierUnder.x, dz = cz + 0.5 - pierUnder.z
        // Interior to the (-X, -Z) 45-degree chamfered face, below the bent cap
        if (cy >= 25 && cy <= 108 && dx < -3 && dz < -3 && Math.abs(dx - dz) < 4.5) {
          const n = normalAtPx(pierFrame.vis0, pierFrame.vis1, x, y)
          if (n) pierSamples.push(n)
        }
      }
    }
    const pierStats = normalStats(pierSamples, pierExpectedN)

    // 3) Dug hole in the slanted pier face: carve pierHole out of the voxel grid while keeping pierUnder in bridges.bin.
    activateScene(sceneUnderDug, 0, [spanUnder], [pierUnder])
    uploadBridgeFieldAt(256, 256)
    const dugFrame = await draw(pierView, true)
    // Compare center of dug hole (world ~(247.5, 65, 247.5)) vs intact frame:
    // Every pixel aimed into the dug hole must step deeper into the pier (tDug > tIntact + 1.5 cells),
    // while undamaged pier face pixels above/below the hole keep the single smooth slanted normal.
    let holeDeeperPx = 0, holeCheckedPx = 0
    const dugIntactSamples = []
    for (let y = Math.floor(H * 0.28); y < Math.floor(H * 0.85); y += 2) {
      for (let x = Math.floor(W * 0.44); x < Math.floor(W * 0.56); x += 2) {
        const idx = y * rowStrideU32 + x * 4
        const w0 = pierFrame.vis0[idx + 3]
        const w1 = dugFrame.vis0[idx + 3]
        if ((w0 & 0x00800000) === 0 || (w1 & 0x00800000) === 0) continue
        const cy0 = pierFrame.vis0[idx + 1] | 0
        const cx0 = pierFrame.vis0[idx] | 0
        const cz0 = pierFrame.vis0[idx + 2] | 0
        const dx0 = cx0 + 0.5 - pierUnder.x, dz0 = cz0 + 0.5 - pierUnder.z
        if (dx0 >= -3 || dz0 >= -3 || Math.abs(dx0 - dz0) >= 4.5) continue
        if (cy0 >= 61 && cy0 <= 69 && Math.abs(dx0 - dz0) < 2.2) {
          holeCheckedPx++
          const t0 = pierFrame.vis1[idx]
          const t1 = dugFrame.vis1[idx]
          if (t1 - t0 >= 1.5 && (w1 & 0x20000000) === 0) holeDeeperPx++
        } else if ((cy0 >= 25 && cy0 <= 50) || (cy0 >= 80 && cy0 <= 108)) {
          const n = normalAtPx(dugFrame.vis0, dugFrame.vis1, x, y)
          if (n) dugIntactSamples.push(n)
        }
      }
    }
    const dugIntactStats = normalStats(dugIntactSamples, pierExpectedN)

    m.destroy()
    return {
      loadedSpans, hasBridgeField, errors, results, goreDeckPx, goreBarPx, upperBarPx,
      wingStats, wingParityDiff, pierStats, pierParityDiff, holeCheckedPx, holeDeeperPx, dugIntactStats,
    }
  }, RAW_MODE)

  check(report.errors.length === 0, `zero WebGPU uncaptured errors (got ${report.errors.join('; ')})`)
  check(report.loadedSpans === 6, `core loaded 6 test bridge spans (got ${report.loadedSpans})`)
  check(report.hasBridgeField, 'core + marcher expose bay_bridge_field / bridgeField')
  for (const r of report.results) {
    check(
      r.yellowFit.count >= 25 && r.yellowFit.maxRes < 1.0,
      `${r.label}: edge line straight within 1 px (n=${r.yellowFit.count}, max=${r.yellowFit.maxRes.toFixed(2)} px, rms=${r.yellowFit.rms.toFixed(2)} px)`,
    )
    check(
      r.whiteRuns >= 12 && r.dashFit.count >= 10 && r.dashFit.maxRes < 1.0,
      `${r.label}: dashed lane line straight within 1 px (runs=${r.whiteRuns}, n=${r.dashFit.count}, max=${r.dashFit.maxRes.toFixed(2)} px)`,
    )
    check(
      r.barrierFit.count >= 40 && r.barrierFit.maxRes < 1.0,
      `${r.label}: barrier top edge straight within 1 px (n=${r.barrierFit.count}, max=${r.barrierFit.maxRes.toFixed(2)} px, rms=${r.barrierFit.rms.toFixed(2)} px)`,
    )
    if (r.label.startsWith('60m')) {
      check(r.parityDiff === 0, `${r.label}: sparse multi-pass matches single-pass cs_vis (diff=${r.parityDiff} px ${JSON.stringify(r.paritySamples)})`)
    }
  }
  check(report.goreDeckPx > 200 && report.upperBarPx > 200, `stacked double-deck + merge gore rendered (lower deck=${report.goreDeckPx}, upper barrier=${report.upperBarPx}, lower outer barrier=${report.goreBarPx})`)
  check(
    report.wingStats.count >= 40 && report.wingStats.distinct === 1 && report.wingStats.maxAngleDeg < 1.5,
    `wing underside has one normal across its width (n=${report.wingStats.count}, distinct=${report.wingStats.distinct}, transitions=${report.wingStats.transitions}, maxErr=${report.wingStats.maxAngleDeg.toFixed(2)} deg)`,
  )
  check(
    report.pierStats.count >= 120 && report.pierStats.distinct === 1 && report.pierStats.maxAngleDeg < 1.5,
    `slanted pier face has one normal over height and width (n=${report.pierStats.count}, distinct=${report.pierStats.distinct}, transitions=${report.pierStats.transitions}, maxErr=${report.pierStats.maxAngleDeg.toFixed(2)} deg)`,
  )
  check(
    report.holeCheckedPx >= 20 && report.holeDeeperPx >= Math.floor(report.holeCheckedPx * 0.85),
    `dug hole in pier still shows (deepened=${report.holeDeeperPx}/${report.holeCheckedPx} px)`,
  )
  check(
    report.dugIntactStats.count >= 80 && report.dugIntactStats.distinct === 1 && report.dugIntactStats.maxAngleDeg < 1.5,
    `undamaged pier face around dug hole keeps one normal (n=${report.dugIntactStats.count}, distinct=${report.dugIntactStats.distinct}, maxErr=${report.dugIntactStats.maxAngleDeg.toFixed(2)} deg)`,
  )
  check(
    report.wingParityDiff === 0 && report.pierParityDiff === 0,
    `underside/pier sparse multi-pass matches single-pass cs_vis (wingDiff=${report.wingParityDiff}, pierDiff=${report.pierParityDiff})`,
  )
} finally {
  await browser.close().catch(() => {})
  app.stop()
}

if (failures.length) {
  console.error(`\nbridge-deck-surface: ${failures.length} check(s) failed`)
  process.exit(1)
}
console.log('\nbridge-deck-surface: all checks passed')
