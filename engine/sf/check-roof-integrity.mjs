// City-wide programmatic detector for ruined/crumbled lidar rooflines and bare steep rubble lots (#868).
//
//   node engine/sf/check-roof-integrity.mjs [--dist <dir>] [--tiles 199_275,...] [--box x0,z0,x1,z1]
//                                           [--top 15] [--jobs 8] [--json out.json] [--ratchet ceiling.json]
//
// Loads SF L0 BAY1 tile packs through this checkout's `engine/page/core.wasm` (the actual rendered cells,
// `feet_at`, `ground_at`, `top_at`, `world_kind`) and detects five defect classes:
//   1. eaveCliffs    — narrow (< 1.5 m) outer roof edge strips dropping > 1.5 m with a >= 1.2 m abrupt step
//                      below the interior roof plateau (excluding smooth pitched gables and wide terraces).
//   2. sawtoothEdges — straight open/street perimeter edges (>= 4 m) with repeated up/down height reversals
//                      or multiple >= 1.0 m vertical jumps (chewed/crumbled lidar parapets).
//   3. roofCraters   — interior downward pits (7x7 closing - top > 1.5 m) with steep >= 1.0 m rims inside
//                      building footprints (excluding polygon holes, wide courtyards, and smooth valleys).
//   4. slicedWindows — street-facing facade columns where a dipping/stepped roofline cuts into or plunges
//                      past an active top-storey window opening.
//   5. rubbleLots    — clusters (>= 20 m^2) of steep (> 20% grade) bare concrete/earth YARD ground directly
//                      adjoining residential buildings or park grass.
//
// With `--ratchet <ceiling.json>`, exits 1 if any defect metric exceeds its recorded ceiling.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, cpus } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const engineRoot = new URL('..', import.meta.url).pathname

const ROAD = 0
const PAVEMENT = 1
const GRASS_HERE = 2
const YARD = 6
const EARTH = 1
const GRASS = 3
const CONCRETE = 7
const GLASS = 11

function parseTileBinary(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const rd32 = (o) => dv.getInt32(o, true)
  const head = Array.from({ length: 16 }, (_, i) => rd32(i * 4))
  if (head[0] !== 0x31594142) return null
  const gstep = head[4], gw = head[5], gx0 = head[6], gz0 = head[7]
  const tstep = head[8], tw = head[9], tx0 = head[10], tz0 = head[11]
  const nb = head[12], nv = head[13], flags = head[15]
  let off = 64
  off += gw * gw * 2 // ground
  off += tw * tw * 2 // top
  const clsOff = off; off += tw * tw
  off += tw * tw // tint
  if (flags & 1) off += tw * tw * 2 // walls
  const rowsOff = off; off += nb * 24
  const vertsOff = off

  const cls = new Uint8Array(bytes.buffer, bytes.byteOffset + clsOff, tw * tw)
  const verts = new Int32Array(nv * 3)
  for (let i = 0; i < nv * 3; i++) verts[i] = rd32(vertsOff + i * 4)

  const buildings = new Array(nb)
  for (let bi = 0; bi < nb; bi++) {
    const o = rowsOff + bi * 24
    const first = rd32(o)
    const count = rd32(o + 4)
    const wall = rd32(o + 8)
    const style = rd32(o + 16) >>> 0
    const base = rd32(o + 20)
    let x0 = 1e9, x1 = -1e9, z0 = 1e9, z1 = -1e9
    for (let i = 0; i < count; i++) {
      const vx = verts[(first + i) * 3]
      const vz = verts[(first + i) * 3 + 1]
      if (vx < x0) x0 = vx
      if (vx > x1) x1 = vx
      if (vz < z0) z0 = vz
      if (vz > z1) z1 = vz
    }
    const storey = Math.max(20, style & 255) * ((style >>> 19) & 1 ? 3 : 1)
    buildings[bi] = {
      bi,
      first,
      count,
      wall,
      wallMat: wall & 15,
      storey,
      home: ((style >>> 16) & 1) === 1,
      special: (style >>> 17) & 3,
      base,
      low: [x0, z0],
      high: [x1, z1],
    }
  }
  return { gstep, gw, gx0, gz0, tstep, tw, tx0, tz0, cls, buildings, verts }
}

function pointInBuilding(verts, b, x, z) {
  if (x < b.low[0] || z < b.low[1] || x > b.high[0] || z > b.high[1]) return false
  const px = x + 0.5, pz = z + 0.5
  let inside = false
  let start = 0
  for (let i = 0; i < b.count; i++) {
    const ai = (b.first + i) * 3
    const ax = verts[ai], az = verts[ai + 1], af = verts[ai + 2]
    const last = (af & 4) !== 0 || i === b.count - 1
    const ci = (b.first + (last ? start : i + 1)) * 3
    const cx = verts[ci], cz = verts[ci + 1]
    if ((az > pz) !== (cz > pz) && px < ax + ((pz - az) / (cz - az)) * (cx - ax)) inside = !inside
    if (last) start = i + 1
  }
  return inside
}

function extractOuterMergedEdges(verts, b) {
  let ringEnd = b.count
  for (let i = 0; i < b.count; i++) {
    if ((verts[(b.first + i) * 3 + 2] & 4) !== 0) {
      ringEnd = i + 1
      break
    }
  }
  if (ringEnd < 3) return []
  const raw = []
  for (let i = 0; i < ringEnd; i++) {
    const ai = (b.first + i) * 3
    const ci = (b.first + ((i + 1) % ringEnd)) * 3
    const ax = verts[ai], az = verts[ai + 1], af = verts[ai + 2]
    const cx = verts[ci], cz = verts[ci + 1]
    const dx = cx - ax, dz = cz - az
    const len = Math.hypot(dx, dz)
    if (len < 1) continue
    raw.push({ ax, az, cx, cz, ux: dx / len, uz: dz / len, len, open: (af & 1) !== 0, street: (af & 2) !== 0 })
  }
  if (!raw.length) return []
  const merged = []
  for (const e of raw) {
    const prev = merged[merged.length - 1]
    if (prev && prev.open === e.open && prev.street === e.street && prev.ux * e.ux + prev.uz * e.uz > 0.996) {
      const dx = e.cx - prev.ax, dz = e.cz - prev.az
      const len = Math.hypot(dx, dz)
      if (len >= 1) {
        prev.cx = e.cx; prev.cz = e.cz; prev.ux = dx / len; prev.uz = dz / len; prev.len = len
      }
    } else {
      merged.push({ ...e })
    }
  }
  if (merged.length > 1) {
    const first = merged[0], last = merged[merged.length - 1]
    if (first.open === last.open && first.street === last.street && first.ux * last.ux + first.uz * last.uz > 0.996) {
      const dx = first.cx - last.ax, dz = first.cz - last.az
      const len = Math.hypot(dx, dz)
      if (len >= 1) {
        first.ax = last.ax; first.az = last.az; first.ux = dx / len; first.uz = dz / len; first.len = len
        merged.pop()
      }
    }
  }
  return merged
}

function cameraForEdge(mx, mz, groundY, outX, outZ, distCells = 280) {
  const cx = (mx + outX * distCells) * 0.1
  const cz = (mz + outZ * distCells) * 0.1
  const cy = (groundY + 75) * 0.1
  const yaw = Math.atan2(-outX, -outZ) * (180 / Math.PI)
  const pitch = 4
  return {
    at: [+cx.toFixed(1), +cy.toFixed(1), +cz.toFixed(1)],
    look: [+yaw.toFixed(1), pitch],
    url: `?fly=0&at=${cx.toFixed(1)},${cy.toFixed(1)},${cz.toFixed(1)}&look=${yaw.toFixed(1)},${pitch}`,
  }
}

function scanTile(api, tileKey, tileBytes, tileSize, box) {
  const parsed = parseTileBinary(tileBytes)
  if (!parsed || parsed.tstep <= 0 || parsed.tstep > 10) return null

  const ptr = api.bay_room(tileBytes.length)
  new Uint8Array(api.memory.buffer, ptr, tileBytes.length).set(tileBytes)
  if (api.bay_load() < 0) return null

  const [ti, tj] = tileKey.split('_').map(Number)
  const tileX0 = ti * tileSize, tileZ0 = tj * tileSize
  const tileX1 = tileX0 + tileSize, tileZ1 = tileZ0 + tileSize

  const { gw, gx0, gz0, gstep, tw, tx0, tz0, tstep, cls, buildings, verts } = parsed
  const wide = (gw - 1) * gstep
  const gx1 = gx0 + wide, gz1 = gz0 + wide
  const holds = (x, z) => x >= gx0 && z >= gz0 && x < gx1 && z < gz1
  const inBox = (x, z) => !box || (x >= box[0] && x <= box[2] && z >= box[1] && z <= box[3])

  const eaveCliffs = []
  const sawtoothEdges = []
  const roofCraters = []
  const slicedWindows = []
  const rubbleLots = []
  let scannedBuildings = 0

  const roofAt = (x, z) => api.feet_at(x, z) - 1

  for (const b of buildings) {
    if (b.special !== 0) continue
    const cxMid = (b.low[0] + b.high[0]) >> 1
    const czMid = (b.low[1] + b.high[1]) >> 1
    // Own each building once by the tile holding its bbox center (avoids double counting across overlaps).
    if (cxMid < tileX0 || cxMid >= tileX1 || czMid < tileZ0 || czMid >= tileZ1) continue
    if (!inBox(cxMid, czMid)) continue
    const bwCells = b.high[0] - b.low[0]
    const bhCells = b.high[1] - b.low[1]
    if (bwCells < 25 || bhCells < 25) continue
    scannedBuildings++

    const edges = extractOuterMergedEdges(verts, b)

    // ── 1. Perimeter eave-drop cliffs & 2. Perimeter sawtooth / jaggedness & 4. Roof-sliced windows ──
    let bCliffSamples = 0, bCliffMaxDrop = 0, bCliffBest = null
    let bSawScore = 0, bSawBest = null
    let bSlicedCols = 0, bSlicedBest = null

    for (const e of edges) {
      if (!e.open || e.len < 24) continue
      const mx = (e.ax + e.cx) * 0.5
      const mz = (e.az + e.cz) * 0.5
      let nx = -e.uz, nz = e.ux
      if (!pointInBuilding(verts, b, Math.floor(mx + nx * 4), Math.floor(mz + nz * 4))) {
        nx = e.uz; nz = -e.ux
        if (!pointInBuilding(verts, b, Math.floor(mx + nx * 4), Math.floor(mz + nz * 4))) continue
      }

      // 1. Eave-drop cliffs (every 1.0 m along edges >= 3.0 m)
      if (e.len >= 30) {
        let edgeCliff = 0
        for (let s = 8; s <= e.len - 8; s += 10) {
          const ox = e.ax + e.ux * s
          const oz = e.az + e.uz * s
          const p3x = Math.floor(ox + nx * 3), p3z = Math.floor(oz + nz * 3)
          const p8x = Math.floor(ox + nx * 8), p8z = Math.floor(oz + nz * 8)
          const p13x = Math.floor(ox + nx * 13), p13z = Math.floor(oz + nz * 13)
          const p18x = Math.floor(ox + nx * 18), p18z = Math.floor(oz + nz * 18)
          const p25x = Math.floor(ox + nx * 25), p25z = Math.floor(oz + nz * 25)
          const p32x = Math.floor(ox + nx * 32), p32z = Math.floor(oz + nz * 32)
          if (
            !holds(p3x, p3z) || !holds(p8x, p8z) || !holds(p13x, p13z) || !holds(p18x, p18z) || !holds(p25x, p25z) ||
            !pointInBuilding(verts, b, p3x, p3z) ||
            !pointInBuilding(verts, b, p18x, p18z) ||
            !pointInBuilding(verts, b, p25x, p25z)
          ) continue
          const h3 = roofAt(p3x, p3z)
          const h8 = roofAt(p8x, p8z)
          const h13 = roofAt(p13x, p13z)
          const h18 = roofAt(p18x, p18z)
          const h25 = roofAt(p25x, p25z)
          const outer = Math.min(h3, h8)
          const inner = Math.max(h13, h18)
          // Confirm interior plateau continues (not an isolated 1-cell chimney at 1.5 m).
          let drop = 0
          let maxStep = 0
          if (h25 >= inner - 8) {
            const d0 = inner - outer
            const ms0 = Math.max(h8 - h3, h13 - h8, h18 - h13)
            if (d0 > 15 && ms0 >= 12) {
              drop = d0
              maxStep = ms0
            }
          }
          // Also catch post-eave street-corner bites (e.g. party-wall smearing where a flat street cornice h3
          // and interior plateau h25/h32 match within 0.6 m, while a pocket 0.8..2.0 m behind the rim plunges >= 1.0 m).
          if (drop === 0 && e.street && holds(p32x, p32z) && pointInBuilding(verts, b, p32x, p32z)) {
            const h32 = roofAt(p32x, p32z)
            const backPlateau = Math.min(h25, h32)
            const pocket = Math.min(h8, h13, h18)
            if (Math.abs(h3 - backPlateau) <= 6 && Math.min(h3, backPlateau) - pocket >= 10) {
              drop = Math.min(h3, backPlateau) - pocket
              maxStep = Math.max(h3 - h8, h8 - h13, h25 - h18)
            }
          }
          if (drop > 0) {
            edgeCliff++
            bCliffSamples++
            if (drop > bCliffMaxDrop) {
              bCliffMaxDrop = drop
              bCliffBest = { ox, oz, nx, nz, drop, maxStep, outer, inner }
            }
          }
        }
        void edgeCliff
      }

      // 2. Perimeter sawtooth / jaggedness (every 0.5 m along edges >= 4.0 m)
      if (e.len >= 40) {
        const hs = []
        for (let s = 5; s <= e.len - 5; s += 5) {
          const px = Math.floor(e.ax + e.ux * s + nx * 3)
          const pz = Math.floor(e.az + e.uz * s + nz * 3)
          if (!holds(px, pz) || !pointInBuilding(verts, b, px, pz)) continue
          hs.push(roofAt(px, pz))
        }
        if (hs.length >= 6) {
          let tv = 0, abrupt = 0, maxStep = 0
          for (let i = 1; i < hs.length; i++) {
            const d = Math.abs(hs[i] - hs[i - 1])
            tv += d
            if (d > maxStep) maxStep = d
            if (d >= 10) abrupt++
          }
          const net = Math.abs(hs[hs.length - 1] - hs[0])
          const excessTv = tv - net
          // Count trend reversals with >= 8 cell (0.8 m) amplitude hysteresis.
          let reversals = 0
          let dir = 0
          let extreme = hs[0]
          for (let i = 1; i < hs.length; i++) {
            const v = hs[i]
            if (dir === 0) {
              if (v - extreme >= 8) { dir = 1; extreme = v }
              else if (extreme - v >= 8) { dir = -1; extreme = v }
            } else if (dir === 1) {
              if (v > extreme) extreme = v
              else if (extreme - v >= 8) { dir = -1; reversals++; extreme = v }
            } else {
              if (v < extreme) extreme = v
              else if (v - extreme >= 8) { dir = 1; reversals++; extreme = v }
            }
          }
          const isSaw = (reversals >= 2 && maxStep >= 6) || (abrupt >= 2 && excessTv >= 20) || (reversals >= 1 && abrupt >= 2)
          if (isSaw) {
            const score = excessTv + abrupt * 15 + reversals * 10
            if (score > bSawScore) {
              bSawScore = score
              bSawBest = { mx, mz, nx, nz, excessTv, abrupt, reversals, maxStep, lenM: +(e.len * 0.1).toFixed(1) }
            }
          }
        }
      }

      // 4. Roof-sliced top-storey windows (street-facing non-glass-wall facades)
      if (e.street && b.wallMat !== GLASS && e.len >= 24) {
        const cols = []
        for (let s = 5; s <= e.len - 5; s += 5) {
          const ox = e.ax + e.ux * s
          const oz = e.az + e.uz * s
          const px = Math.round(ox + nx * 1.45 - 0.5)
          const pz = Math.round(oz + nz * 1.45 - 0.5)
          if (!holds(px, pz) || !pointInBuilding(verts, b, px, pz)) {
            cols.push(null)
            continue
          }
          const ry = roofAt(px, pz)
          let topGlassY = -1
          const yLo = Math.max(b.base + 8, ry - 24)
          for (let y = ry; y >= yLo; y--) {
            if ((api.world_kind(px, y, pz) & 15) === GLASS) {
              topGlassY = y
              break
            }
          }
          cols.push({ ox, oz, ry, topGlassY })
        }
        for (let i = 0; i < cols.length; i++) {
          const c = cols[i]
          if (!c) continue
          let sliced = false
          let reason = ''
          if (c.topGlassY >= 0 && c.ry - c.topGlassY <= 2) {
            sliced = true
            reason = `glass_at_roof(gap=${c.ry - c.topGlassY})`
          } else if (i + 1 < cols.length && cols[i + 1]) {
            const d = cols[i + 1]
            if (c.topGlassY >= 0 && d.ry < c.topGlassY) {
              sliced = true
              reason = `roof_plunge(glass=${c.topGlassY},nextRoof=${d.ry})`
            } else if (d.topGlassY >= 0 && c.ry < d.topGlassY) {
              sliced = true
              reason = `roof_plunge(glass=${d.topGlassY},prevRoof=${c.ry})`
            } else if (
              c.topGlassY >= 0 &&
              d.topGlassY >= 0 &&
              Math.abs(c.topGlassY - d.topGlassY) >= 3 &&
              Math.abs(c.ry - d.ry) >= 3 &&
              Math.min(c.ry - c.topGlassY, d.ry - d.topGlassY) <= 7
            ) {
              sliced = true
              reason = `mid_window_step(dy=${Math.abs(c.topGlassY - d.topGlassY)},droof=${Math.abs(c.ry - d.ry)})`
            }
          }
          if (sliced) {
            bSlicedCols++
            if (!bSlicedBest) bSlicedBest = { ox: c.ox, oz: c.oz, nx, nz, reason, ry: c.ry, topGlassY: c.topGlassY }
          }
        }
      }
    }

    if (bCliffSamples >= 2 && bCliffBest) {
      const gy = api.ground_at(Math.round(bCliffBest.ox), Math.round(bCliffBest.oz))
      eaveCliffs.push({
        tile: tileKey,
        bi: b.bi,
        severity: +(bCliffMaxDrop * Math.sqrt(bCliffSamples)).toFixed(1),
        maxDropM: +(bCliffMaxDrop * 0.1).toFixed(2),
        maxStepM: +(bCliffBest.maxStep * 0.1).toFixed(2),
        cliffLenM: bCliffSamples,
        at: [Math.round(bCliffBest.ox), bCliffBest.outer, Math.round(bCliffBest.oz)],
        camera: cameraForEdge(bCliffBest.ox, bCliffBest.oz, gy, -bCliffBest.nx, -bCliffBest.nz),
      })
    }
    if (bSawBest) {
      const gy = api.ground_at(Math.round(bSawBest.mx), Math.round(bSawBest.mz))
      sawtoothEdges.push({
        tile: tileKey,
        bi: b.bi,
        severity: +bSawScore.toFixed(1),
        excessTvM: +(bSawBest.excessTv * 0.1).toFixed(2),
        abruptSteps: bSawBest.abrupt,
        reversals: bSawBest.reversals,
        lenM: bSawBest.lenM,
        at: [Math.round(bSawBest.mx), gy, Math.round(bSawBest.mz)],
        camera: cameraForEdge(bSawBest.mx, bSawBest.mz, gy, -bSawBest.nx, -bSawBest.nz),
      })
    }
    if (bSlicedCols >= 1 && bSlicedBest) {
      const gy = api.ground_at(Math.round(bSlicedBest.ox), Math.round(bSlicedBest.oz))
      slicedWindows.push({
        tile: tileKey,
        bi: b.bi,
        severity: bSlicedCols * 10,
        slicedCols: bSlicedCols,
        reason: bSlicedBest.reason,
        at: [Math.round(bSlicedBest.ox), bSlicedBest.ry, Math.round(bSlicedBest.oz)],
        camera: cameraForEdge(bSlicedBest.ox, bSlicedBest.oz, gy, -bSlicedBest.nx, -bSlicedBest.nz),
      })
    }

    // ── 3. Interior roof craters / dropouts (7x7 = 3.5 m morphological closing) ──
    const i0 = Math.max(0, Math.min(tw - 1, Math.floor((b.low[0] - tx0) / tstep)))
    const i1 = Math.max(0, Math.min(tw - 1, Math.floor((b.high[0] - tx0) / tstep)))
    const j0 = Math.max(0, Math.min(tw - 1, Math.floor((b.low[1] - tz0) / tstep)))
    const j1 = Math.max(0, Math.min(tw - 1, Math.floor((b.high[1] - tz0) / tstep)))
    const w = i1 - i0 + 1, h = j1 - j0 + 1
    if (w >= 5 && h >= 5 && w * h <= 12000) {
      const inside = new Uint8Array(w * h)
      const grid = new Int16Array(w * h)
      grid.fill(-32768)
      // Scanline exact fill
      const segs = []
      let start = 0
      for (let i = 0; i < b.count; i++) {
        const ai = (b.first + i) * 3
        const ax = verts[ai], az = verts[ai + 1], af = verts[ai + 2]
        const last = (af & 4) !== 0 || i === b.count - 1
        const ci = (b.first + (last ? start : i + 1)) * 3
        const cx = verts[ci], cz = verts[ci + 1]
        if (last) start = i + 1
        if (az !== cz) segs.push([ax, az, cx, cz])
      }
      const half = tstep >> 1
      for (let lj = 0; lj < h; lj++) {
        const cz = tz0 + (j0 + lj) * tstep + half
        const pz = cz + 0.5
        const xs = []
        for (let s = 0; s < segs.length; s++) {
          const [ax, az, cx, czv] = segs[s]
          if ((az > pz) !== (czv > pz)) xs.push(ax + ((pz - az) / (czv - az)) * (cx - ax))
        }
        if (xs.length < 2) continue
        xs.sort((a, b2) => a - b2)
        for (let idx = 0; idx + 1 < xs.length; idx += 2) {
          const xLo = xs[idx], xHi = xs[idx + 1]
          let li0 = Math.max(0, Math.ceil((xLo - (tx0 + i0 * tstep + half + 0.5)) / tstep))
          let li1 = Math.min(w, Math.ceil((xHi - (tx0 + i0 * tstep + half + 0.5)) / tstep))
          for (let li = li0; li < li1; li++) {
            const cx = tx0 + (i0 + li) * tstep + half
            if (!holds(cx, cz)) continue
            const k = lj * w + li
            inside[k] = 1
            grid[k] = roofAt(cx, cz)
          }
        }
      }
      // Ray-bounded 4-axis enclosed closing (radius R = 3 -> up to 3.0 m wide pits/troughs):
      // Uses the 2nd-largest bridge across the 4 axes so 2D craters and narrow V-trenches (bridged on 3-4 axes)
      // are caught while L-shaped architectural setbacks (bridged on 1 diagonal axis only), corner porches,
      // and polygon lightwell recesses never false-positive.
      const R = 3
      const AXES = [[1, 0], [0, 1], [1, 1], [1, -1]]
      const pitMask = new Uint8Array(w * h)
      const pitDepth = new Int16Array(w * h)
      const bVals = new Int16Array(4)
      for (let lj = 1; lj < h - 1; lj++) {
        for (let li = 1; li < w - 1; li++) {
          const k = lj * w + li
          if (!inside[k] || !inside[k - 1] || !inside[k + 1] || !inside[k - w] || !inside[k + w]) continue
          const h0 = grid[k]
          let bn = 0
          for (let a = 0; a < 4; a++) {
            const [dx, dy] = AXES[a]
            let posMax = -32768
            for (let step = 1; step <= R; step++) {
              const nx2 = li + dx * step, ny2 = lj + dy * step
              if (nx2 < 0 || nx2 >= w || ny2 < 0 || ny2 >= h) break
              const nk = ny2 * w + nx2
              if (!inside[nk]) break
              if (grid[nk] > posMax) posMax = grid[nk]
            }
            let negMax = -32768
            for (let step = 1; step <= R; step++) {
              const nx2 = li - dx * step, ny2 = lj - dy * step
              if (nx2 < 0 || nx2 >= w || ny2 < 0 || ny2 >= h) break
              const nk = ny2 * w + nx2
              if (!inside[nk]) break
              if (grid[nk] > negMax) negMax = grid[nk]
            }
            if (posMax > -30000 && negMax > -30000) {
              bVals[bn++] = Math.min(posMax, negMax)
            }
          }
          if (bn >= 2) {
            // 2nd-largest bridge across the 4 axes
            let m1 = -32768, m2 = -32768
            for (let i = 0; i < bn; i++) {
              const v = bVals[i]
              if (v >= m1) { m2 = m1; m1 = v } else if (v > m2) { m2 = v }
            }
            const d = m2 - h0
            if (d > 15) {
              pitMask[k] = 1
              pitDepth[k] = d
            }
          }
        }
      }
      const vis = new Uint8Array(w * h)
      let bCraterCells = 0, bCraterMaxD = 0, bCraterBest = null
      const q = []
      for (let k = 0; k < w * h; k++) {
        if (!pitMask[k] || vis[k]) continue
        vis[k] = 1
        q.length = 0
        q.push(k)
        let head = 0, maxD = 0, maxRim = 0, bestK = k
        while (head < q.length) {
          const cur = q[head++]
          const d = pitDepth[cur]
          if (d > maxD) { maxD = d; bestK = cur }
          const cy = (cur / w) | 0, cx = cur % w
          const h0 = grid[cur]
          for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
            const nx2 = cx + dx, ny2 = cy + dy
            if (nx2 < 0 || nx2 >= w || ny2 < 0 || ny2 >= h) continue
            const nk = ny2 * w + nx2
            if (!inside[nk]) continue
            const step = grid[nk] - h0
            if (step > maxRim) maxRim = step
            if (pitMask[nk] && !vis[nk]) {
              vis[nk] = 1
              q.push(nk)
            }
          }
        }
        if (maxRim >= 10 && (q.length >= 2 || maxD >= 22)) {
          bCraterCells += q.length
          if (maxD > bCraterMaxD) {
            bCraterMaxD = maxD
            const bx = tx0 + (i0 + (bestK % w)) * tstep + half
            const bz = tz0 + (j0 + ((bestK / w) | 0)) * tstep + half
            bCraterBest = { x: bx, z: bz, y: grid[bestK], maxD, maxRim, areaM2: +(q.length * 0.25).toFixed(2) }
          }
        }
      }
      if (bCraterBest) {
        const gy = api.ground_at(bCraterBest.x, bCraterBest.z)
        roofCraters.push({
          tile: tileKey,
          bi: b.bi,
          severity: +(bCraterMaxD * Math.sqrt(bCraterCells)).toFixed(1),
          maxDepthM: +(bCraterMaxD * 0.1).toFixed(2),
          areaM2: +(bCraterCells * 0.25).toFixed(2),
          at: [bCraterBest.x, bCraterBest.y, bCraterBest.z],
          camera: cameraForEdge(bCraterBest.x, bCraterBest.z, gy + 80, -0.7, 0.7, 260),
        })
      }
    }
  }

  // ── 5. Bare steep rubble lots (1.0 m grid over tile) ──
  const rw = Math.floor(tileSize / 10)
  const bare = new Uint8Array(rw * rw)
  const slopeArr = new Float32Array(rw * rw)
  // Fast spatial check for buildings (home or any) within 6 m
  const homeBldgs = buildings.filter((b) => b.home)
  for (let rz = 0; rz < rw; rz++) {
    const z = tileZ0 + rz * 10 + 5
    const tjIdx = Math.floor((z - tz0) / tstep)
    if (tjIdx < 0 || tjIdx >= tw) continue
    for (let rx = 0; rx < rw; rx++) {
      const x = tileX0 + rx * 10 + 5
      if (!inBox(x, z)) continue
      const tiIdx = Math.floor((x - tx0) / tstep)
      if (tiIdx < 0 || tiIdx >= tw) continue
      const c = cls[tjIdx * tw + tiIdx] & 7
      if (c !== YARD) continue
      const kTop = api.top_at(x, z)
      const mat = kTop & 15
      if (mat !== CONCRETE && mat !== EARTH) continue
      // Exclude inside buildings and tile perimeter where ground_at(±10) crosses into unloaded water
      if (!holds(x - 10, z) || !holds(x + 10, z) || !holds(x, z - 10) || !holds(x, z + 10)) continue
      const g = api.ground_at(x, z)
      if (api.feet_at(x, z) - 1 > g + 4) continue
      const gx = api.ground_at(x + 10, z) - api.ground_at(x - 10, z)
      const gz = api.ground_at(x, z + 10) - api.ground_at(x, z - 10)
      const slope = Math.hypot(gx, gz) / 20
      if (slope > 0.20) {
        const idx = rz * rw + rx
        bare[idx] = 1
        slopeArr[idx] = slope
      }
    }
  }
  const rVis = new Uint8Array(rw * rw)
  const rq = []
  for (let k = 0; k < rw * rw; k++) {
    if (!bare[k] || rVis[k]) continue
    rVis[k] = 1
    rq.length = 0
    rq.push(k)
    let head = 0, sumX = 0, sumZ = 0, sumSlope = 0, maxSlope = 0
    let minX = 1e9, maxX = -1e9, minZ = 1e9, maxZ = -1e9
    while (head < rq.length) {
      const cur = rq[head++]
      const rz = (cur / rw) | 0, rx = cur % rw
      const wx = tileX0 + rx * 10 + 5, wz = tileZ0 + rz * 10 + 5
      sumX += wx; sumZ += wz
      if (wx < minX) minX = wx; if (wx > maxX) maxX = wx
      if (wz < minZ) minZ = wz; if (wz > maxZ) maxZ = wz
      const sl = slopeArr[cur]
      sumSlope += sl
      if (sl > maxSlope) maxSlope = sl
      for (const [dx, dz] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
        const nx2 = rx + dx, nz2 = rz + dz
        if (nx2 < 0 || nx2 >= rw || nz2 < 0 || nz2 >= rw) continue
        const nk = nz2 * rw + nx2
        if (bare[nk] && !rVis[nk]) {
          rVis[nk] = 1
          rq.push(nk)
        }
      }
    }
    if (rq.length < 20) continue
    // Check if adjoining a residential building (within 6 m) or park/grass (within 6 m)
    let adjoinsHome = false
    for (const hb of homeBldgs) {
      if (hb.high[0] + 60 < minX || hb.low[0] - 60 > maxX || hb.high[1] + 60 < minZ || hb.low[1] - 60 > maxZ) continue
      for (let i = 0; i < rq.length; i += Math.max(1, (rq.length / 40) | 0)) {
        const cur = rq[i]
        const wx = tileX0 + (cur % rw) * 10 + 5, wz = tileZ0 + ((cur / rw) | 0) * 10 + 5
        if (wx >= hb.low[0] - 60 && wx <= hb.high[0] + 60 && wz >= hb.low[1] - 60 && wz <= hb.high[1] + 60) {
          adjoinsHome = true
          break
        }
      }
      if (adjoinsHome) break
    }
    let adjoinsPark = false
    if (!adjoinsHome) {
      for (let i = 0; i < rq.length && !adjoinsPark; i += Math.max(1, (rq.length / 40) | 0)) {
        const cur = rq[i]
        const wx = tileX0 + (cur % rw) * 10 + 5, wz = tileZ0 + ((cur / rw) | 0) * 10 + 5
        const ci = Math.floor((wx - tx0) / tstep), cj = Math.floor((wz - tz0) / tstep)
        for (const [di, dj] of [[-12, 0], [12, 0], [0, -12], [0, 12], [-8, -8], [8, 8], [-8, 8], [8, -8]]) {
          const ni = ci + di, nj = cj + dj
          if (ni >= 0 && ni < tw && nj >= 0 && nj < tw && (cls[nj * tw + ni] & 7) === GRASS_HERE) {
            adjoinsPark = true
            break
          }
        }
      }
    }
    if (!adjoinsHome && !adjoinsPark) continue
    const mx = Math.round(sumX / rq.length), mz = Math.round(sumZ / rq.length)
    const gy = api.ground_at(mx, mz)
    rubbleLots.push({
      tile: tileKey,
      areaM2: rq.length,
      meanSlopePct: Math.round((sumSlope / rq.length) * 100),
      maxSlopePct: Math.round(maxSlope * 100),
      adjoins: adjoinsHome ? 'residential' : 'park',
      severity: +(rq.length * (sumSlope / rq.length)).toFixed(1),
      at: [mx, gy, mz],
      camera: cameraForEdge(mx, mz, gy, -0.7, 0.7, 280),
    })
  }

  api.bay_drop(gx0, gz0, gstep)
  return { scannedBuildings, eaveCliffs, sawtoothEdges, roofCraters, slicedWindows, rubbleLots }
}

if (!isMainThread) {
  const { wasmBytes, kerbsBytes, bridgesBytes, releaseDir, tileList, tilePaths, tileSize, box } = workerData
  const mod = new WebAssembly.Module(wasmBytes)
  const api = new WebAssembly.Instance(mod).exports
  api.bay_begin()
  const give = (buf, fn) => {
    if (!buf) return
    const p = api.bay_room(buf.length)
    new Uint8Array(api.memory.buffer, p, buf.length).set(buf)
    fn()
  }
  give(kerbsBytes, api.bay_kerbs)
  give(bridgesBytes, api.bay_bridges)

  const out = { scannedTiles: 0, scannedBuildings: 0, eaveCliffs: [], sawtoothEdges: [], roofCraters: [], slicedWindows: [], rubbleLots: [] }
  for (const key of tileList) {
    const bytes = readFileSync(join(releaseDir, tilePaths[key]))
    const r = scanTile(api, key, bytes, tileSize, box)
    if (!r) continue
    out.scannedTiles++
    out.scannedBuildings += r.scannedBuildings
    out.eaveCliffs.push(...r.eaveCliffs)
    out.sawtoothEdges.push(...r.sawtoothEdges)
    out.roofCraters.push(...r.roofCraters)
    out.slicedWindows.push(...r.slicedWindows)
    out.rubbleLots.push(...r.rubbleLots)
  }
  parentPort.postMessage(out)
} else {
  const { values } = parseArgs({
    options: {
      dist: { type: 'string' },
      tiles: { type: 'string' },
      box: { type: 'string' },
      top: { type: 'string', default: '15' },
      jobs: { type: 'string', default: String(Math.min(8, cpus().length)) },
      json: { type: 'string' },
      ratchet: { type: 'string' },
      check: { type: 'boolean', default: false },
      wasm: { type: 'string' },
    },
  })

  function resolveRelease(distArg) {
    const candidates = distArg
      ? [resolve(distArg)]
      : [
          resolve(engineRoot, 'dist-sf'),
          join(homedir(), '.village/engine/bay/450-city-paint'),
        ]
    for (const dir of candidates) {
      if (existsSync(join(dir, 'manifest.json'))) {
        return { releaseDir: dir, bayDir: null, releaseId: dir.split('/').pop() }
      }
      for (const sub of ['sf/current.json', 'current.json']) {
        const ptrPath = join(dir, sub)
        if (!existsSync(ptrPath)) continue
        const ptr = JSON.parse(readFileSync(ptrPath, 'utf8'))
        const base = sub === 'sf/current.json' ? join(dir, 'sf') : dir
        const releaseDir = join(base, 'releases', ptr.release)
        if (existsSync(join(releaseDir, 'manifest.json'))) {
          const bayDir = existsSync(join(dir, 'bay')) ? join(dir, 'bay') : null
          return { releaseDir, bayDir, releaseId: ptr.release }
        }
      }
    }
    throw Error(`Could not locate SF release manifest (checked ${candidates.join(', ')}). Pass --dist <dir>.`)
  }

  const { releaseDir, bayDir, releaseId } = resolveRelease(values.dist ?? null)
  const manifest = JSON.parse(readFileSync(join(releaseDir, 'manifest.json'), 'utf8'))
  const level0 = manifest.levels.find((l) => l.level === 0)
  const tileSize = level0.size
  const box = values.box?.split(',').map(Number) ?? null
  const onlyTiles = values.tiles?.split(',').filter(Boolean) ?? null
  const topN = Number(values.top)
  const jobs = Math.max(1, Math.min(Number(values.jobs), 16))
  const jsonOut = values.json ?? null
  const ratchetPath = values.ratchet ?? (values.check ? join(engineRoot, 'sf/roof-integrity-ceiling.json') : null)

  let tileKeys = Object.keys(level0.tiles).sort()
  if (onlyTiles) {
    const set = new Set(onlyTiles)
    tileKeys = tileKeys.filter((k) => set.has(k))
  } else if (box) {
    tileKeys = tileKeys.filter((k) => {
      const [i, j] = k.split('_').map(Number)
      return (i + 1) * tileSize > box[0] && i * tileSize < box[2] && (j + 1) * tileSize > box[1] && j * tileSize < box[3]
    })
  }
  if (!tileKeys.length) throw Error('No matching L0 tiles found')

  const wasmPath = values.wasm ? resolve(values.wasm) : join(engineRoot, 'page/core.wasm')
  const wasmBytes = readFileSync(wasmPath)
  const kerbsBytes = bayDir && existsSync(join(bayDir, 'kerbs.bin')) ? readFileSync(join(bayDir, 'kerbs.bin')) : null
  const bridgesBytes = bayDir && existsSync(join(bayDir, 'bridges.bin')) ? readFileSync(join(bayDir, 'bridges.bin')) : null
  const tilePaths = Object.fromEntries(tileKeys.map((k) => [k, level0.tiles[k].path]))

  const t0 = Date.now()
  const actualJobs = Math.min(jobs, tileKeys.length)
  const shards = Array.from({ length: actualJobs }, () => [])
  tileKeys.forEach((k, idx) => shards[idx % actualJobs].push(k))

  const parts = await Promise.all(
    shards.map(
      (tileList) =>
        new Promise((resolveP, rejectP) => {
          const w = new Worker(__filename, {
            workerData: { wasmBytes, kerbsBytes, bridgesBytes, releaseDir, tileList, tilePaths, tileSize, box },
          })
          w.on('message', resolveP)
          w.on('error', rejectP)
          w.on('exit', (code) => { if (code !== 0) rejectP(Error(`worker exited ${code}`)) })
        }),
    ),
  )

  const merged = {
    release: releaseId.slice(0, 12),
    elapsedSec: +((Date.now() - t0) / 1000).toFixed(2),
    scannedTiles: 0,
    scannedBuildings: 0,
    eaveCliffs: [],
    sawtoothEdges: [],
    roofCraters: [],
    slicedWindows: [],
    rubbleLots: [],
  }
  for (const p of parts) {
    merged.scannedTiles += p.scannedTiles
    merged.scannedBuildings += p.scannedBuildings
    merged.eaveCliffs.push(...p.eaveCliffs)
    merged.sawtoothEdges.push(...p.sawtoothEdges)
    merged.roofCraters.push(...p.roofCraters)
    merged.slicedWindows.push(...p.slicedWindows)
    merged.rubbleLots.push(...p.rubbleLots)
  }

  const bySeverity = (a, b) => b.severity - a.severity || a.tile.localeCompare(b.tile) || (a.bi ?? 0) - (b.bi ?? 0)
  for (const k of ['eaveCliffs', 'sawtoothEdges', 'roofCraters', 'slicedWindows', 'rubbleLots']) {
    merged[k].sort(bySeverity)
  }

  // Unique buildings hit by at least one roof/window defect
  const ruinedSet = new Set()
  for (const k of ['eaveCliffs', 'sawtoothEdges', 'roofCraters', 'slicedWindows']) {
    for (const item of merged[k]) ruinedSet.add(`${item.tile}#${item.bi}`)
  }

  const summary = {
    release: merged.release,
    scannedTiles: merged.scannedTiles,
    scannedBuildings: merged.scannedBuildings,
    ruinedBuildingsUnique: ruinedSet.size,
    eaveCliffs: merged.eaveCliffs.length,
    sawtoothEdges: merged.sawtoothEdges.length,
    roofCraters: merged.roofCraters.length,
    slicedWindows: merged.slicedWindows.length,
    rubbleLots: merged.rubbleLots.length,
    rubbleLotsAreaM2: merged.rubbleLots.reduce((s, r) => s + r.areaM2, 0),
    elapsedSec: merged.elapsedSec,
  }

  console.log(`SF Roof Integrity Scan — release ${summary.release} (${summary.scannedTiles} tiles, ${summary.scannedBuildings} buildings, ${summary.elapsedSec}s)`)
  console.log(`  ruined buildings (unique): ${summary.ruinedBuildingsUnique}`)
  console.log(`  1. perimeter eave-drop cliffs : ${summary.eaveCliffs}`)
  console.log(`  2. perimeter sawtooth edges   : ${summary.sawtoothEdges}`)
  console.log(`  3. interior roof craters      : ${summary.roofCraters}`)
  console.log(`  4. roof-sliced top windows    : ${summary.slicedWindows}`)
  console.log(`  5. bare steep rubble lots     : ${summary.rubbleLots} (${summary.rubbleLotsAreaM2} m^2)`)

  const printTop = (label, list, fmt) => {
    if (!list.length || topN <= 0) return
    console.log(`\nTop ${Math.min(topN, list.length)} ${label}:`)
    for (const item of list.slice(0, topN)) {
      console.log(`  ${fmt(item)}  cam=${item.camera.url}`)
    }
  }
  printTop('eave-drop cliffs', merged.eaveCliffs, (x) => `tile=${x.tile} bldg=${x.bi} drop=${x.maxDropM}m step=${x.maxStepM}m len=${x.cliffLenM}m sev=${x.severity} at=[${x.at}]`)
  printTop('sawtooth edges', merged.sawtoothEdges, (x) => `tile=${x.tile} bldg=${x.bi} tv=${x.excessTvM}m abrupt=${x.abruptSteps} rev=${x.reversals} len=${x.lenM}m sev=${x.severity}`)
  printTop('interior roof craters', merged.roofCraters, (x) => `tile=${x.tile} bldg=${x.bi} depth=${x.maxDepthM}m area=${x.areaM2}m^2 sev=${x.severity} at=[${x.at}]`)
  printTop('roof-sliced windows', merged.slicedWindows, (x) => `tile=${x.tile} bldg=${x.bi} cols=${x.slicedCols} ${x.reason} at=[${x.at}]`)
  printTop('bare steep rubble lots', merged.rubbleLots, (x) => `tile=${x.tile} area=${x.areaM2}m^2 slope=${x.meanSlopePct}%/${x.maxSlopePct}% (${x.adjoins}) at=[${x.at}]`)

  if (jsonOut) {
    writeFileSync(
      resolve(jsonOut),
      JSON.stringify(
        {
          summary,
          top: {
            eaveCliffs: merged.eaveCliffs.slice(0, Math.max(topN, 50)),
            sawtoothEdges: merged.sawtoothEdges.slice(0, Math.max(topN, 50)),
            roofCraters: merged.roofCraters.slice(0, Math.max(topN, 50)),
            slicedWindows: merged.slicedWindows.slice(0, Math.max(topN, 50)),
            rubbleLots: merged.rubbleLots.slice(0, Math.max(topN, 50)),
          },
        },
        null,
        2,
      ) + '\n',
    )
    console.log(`\nWrote JSON report to ${resolve(jsonOut)}`)
  }

  if (ratchetPath) {
    const ceiling = JSON.parse(readFileSync(resolve(ratchetPath), 'utf8'))
    const failures = []
    for (const key of ['ruinedBuildingsUnique', 'eaveCliffs', 'sawtoothEdges', 'roofCraters', 'slicedWindows', 'rubbleLots']) {
      if (typeof ceiling.max?.[key] === 'number' && summary[key] > ceiling.max[key]) {
        failures.push(`${key}: ${summary[key]} > ceiling ${ceiling.max[key]}`)
      }
    }
    if (failures.length) {
      console.error(`\nFAIL: roof integrity ratchet exceeded:\n  ${failures.join('\n  ')}`)
      process.exit(1)
    }
    console.log(`\nPASS: all roof integrity metrics within ratchet (${ratchetPath})`)
  }
}
