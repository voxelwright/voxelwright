// Bakes generated buildings (HSE1, core/src/houses/) into FAR1 distant faces in all three bands, removes the old
// surveyed building faces from exactly those lots, and writes the changed tiles and listing for a private build (#2580).
//
//   node engine/sf/far/houses.mjs --houses <file.hse|records.json> --release <dir> --out <dir> [--step 8]
//
// `--release` may point to a built SF dist folder (containing `sf/current.json`), a release folder (containing
// `manifest.json`), or a far folder (containing `far.json`). Only changed tiles are written under `<out>/far/<band>/`;
// `<out>/far.json` holds the full listing with updated records for changed tiles and untouched records preserved verbatim,
// and `<out>/report.json` reports per-building faces and bytes per band against the replaced building plus a whole-city
// bake cost estimate.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FAR_HALL, FAR_LAMP, FAR_SPANDREL } from '../../page/far.ts'
import { materials, palette } from '../../page/march.ts'
import { HOUSE_BYTES, give, openCore, readHouseSection } from '../houses.mjs'
import { landmarkPaint } from '../landmarks.mjs'
import { placeRulesBin } from '../place-rules.mjs'
import { BANDS, SIZE, extent, measure, packFaces, readFaces, sizeOf, wayOf } from './codec.mjs'
import { NUMBER, boxOf, tilesOf } from './delta.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_WASM = resolve(HERE, '../../page/core.wasm')

/** Base landmark sort id for generated houses (core/src/landmarks.rs `HOUSES`). */
export const HOUSES_SORT = 0x4853_0000
/** First face building ID reserved for baked generated houses (past surveyed IDs < 0x7ffff and landmarks 900100+). */
export const HOUSE_FACE_ID = 950_000
/** Maximum distance (10 cm cells) past a house's `boxOf(key)` that a replaced surveyed building's perimeter faces reach. */
const BESIDE = 40
/** City-wide building counts for whole-city bake extrapolation. */
const CITY_TALL = 2_060
const CITY_ALL = 184_000
const TALL_M = 25

const GLASS = 11
const LAMP = 15
const CHARGED = 32
const POLISHED = 128

const colours = palette()
const stuff = materials()
const byte = (linear) => Math.max(0, Math.min(255, Math.round(255 * Math.max(0, linear) ** (1 / 2.2))))
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const expandHome = (p) => (p ? resolve(p.replace(/^~(?=\/|$)/, homedir())) : null)

function kindRgb(kind) {
  const mat = kind & 15
  const c = landmarkPaint(kind)
  if (mat === GLASS && c === 0) return [0, 0, 0]
  const from = c ? colours.subarray(c * 4, c * 4 + 3) : stuff.subarray(mat * 8, mat * 8 + 3)
  return [byte(from[0]), byte(from[1]), byte(from[2])]
}

function kindStyle(kind) {
  const mat = kind & 15
  if (mat === LAMP) return FAR_LAMP
  if (mat !== GLASS) return 0
  if (kind & CHARGED) return FAR_HALL
  if (kind & POLISHED) return FAR_SPANDREL
  return 15
}

/**
 * Resolves a `--release` directory (built SF dist, release folder, or far folder) into its `far` listing, the base
 * folder holding `far/<band>/<x>_<z>.far`, and optional level-0 tiles map for `placeRulesBin`.
 */
export function resolveRelease(dir) {
  const root = expandHome(dir)
  if (!root || !existsSync(root)) throw new Error(`missing release directory: ${dir}`)
  const current = join(root, 'sf', 'current.json')
  if (existsSync(current)) {
    const pointer = JSON.parse(readFileSync(current, 'utf8'))
    const manifestPath = join(root, 'sf', pointer.manifest)
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (!manifest.far) throw new Error(`manifest has no far listing: ${manifestPath}`)
    return {
      releaseDir: dirname(manifestPath),
      manifestPath,
      far: manifest.far,
      tiles0: manifest.levels?.find((l) => l.level === 0)?.tiles,
    }
  }
  const manifestPath = join(root, 'manifest.json')
  if (existsSync(manifestPath)) {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (!manifest.far) throw new Error(`manifest has no far listing: ${manifestPath}`)
    return {
      releaseDir: root,
      manifestPath,
      far: manifest.far,
      tiles0: manifest.levels?.find((l) => l.level === 0)?.tiles,
    }
  }
  const farJson = join(root, 'far.json')
  if (existsSync(farJson)) {
    return { releaseDir: root, manifestPath: null, far: JSON.parse(readFileSync(farJson, 'utf8')), tiles0: undefined }
  }
  throw new Error(`${root}: expected sf/current.json, manifest.json, or far.json`)
}

/**
 * 2D maximal-rectangle greedy merge over `hero_faces` 1D run-length output (omitting downward `axis === 1 && side === 0`
 * faces, since the far model draws level faces from above). When `uniform` is true, all occupied faces on each slice
 * plane are merged regardless of `kind`, producing a minimal watertight backing shell.
 */
export function mergeHouseFaces2D(two, nu, ny, nw, { uniform = false } = {}) {
  const planes = new Map()
  for (let i = 0; i < two.length; i += 2) {
    const a = two[i], b = two[i + 1]
    const x = a & 1023, y = (a >>> 10) & 1023, z = (a >>> 20) & 1023
    const long = b & 255, axis = (b >>> 8) & 3, side = (b >>> 10) & 1, kind = uniform ? 1 : (b >>> 16)
    if (axis === 1 && side === 0) continue
    const slice = axis === 1 ? y : axis === 2 ? z : x
    const pkey = (axis << 12) | (side << 11) | slice
    let grid = planes.get(pkey)
    const W = axis === 0 ? nw : nu
    const H = axis === 1 ? nw : ny
    if (!grid) {
      grid = { axis, side, slice, W, H, cells: new Uint16Array(W * H) }
      planes.set(pkey, grid)
    }
    const c0 = axis === 0 ? z : x
    const r0 = axis === 1 ? z : y
    const rowOff = r0 * W
    for (let k = 0; k < long; k++) grid.cells[rowOff + c0 + k] = kind
  }
  const out = []
  for (const { axis, side, slice, W, H, cells } of planes.values()) {
    for (let r = 0; r < H; r++) {
      let c = 0
      const rowOff = r * W
      while (c < W) {
        const kind = cells[rowOff + c]
        if (!kind) { c++; continue }
        let w = 1
        while (c + w < W && w < 1023 && cells[rowOff + c + w] === kind) w++
        let h = 1
        outer: while (r + h < H && h < 1023) {
          const ro = (r + h) * W
          for (let k = 0; k < w; k++) if (cells[ro + c + k] !== kind) break outer
          h++
        }
        for (let dr = 0; dr < h; dr++) {
          const ro = (r + dr) * W
          for (let dc = 0; dc < w; dc++) cells[ro + c + dc] = 0
        }
        out.push({ axis, side, slice, c, r, w, h, kind })
        c += w
      }
    }
  }
  return out
}

/** Packs one merged face from `mergeHouseFaces2D` into 5 FAR1 u32 words. */
function packMergedFace(out, offset, f, step, id, rgbStyle) {
  const { axis, side, slice, c, r, w, h } = f
  let x, z, lu, lw, y0, y1, farAxis
  if (axis === 1) {
    // Horizontal top face (farAxis = 0)
    x = c; z = r; lu = w; lw = h; y0 = y1 = (slice + 1) * step; farAxis = 0
  } else if (axis === 2) {
    // Wall facing +/- w (farAxis = 2)
    x = c; z = slice; lu = w; lw = 1; y0 = r * step; y1 = (r + h) * step; farAxis = 2
  } else {
    // Wall facing +/- u (farAxis = 1)
    x = slice; z = c; lu = 1; lw = w; y0 = r * step; y1 = (r + h) * step; farAxis = 1
  }
  out[offset] = (x | (z << 11) | (lu << 22)) >>> 0
  out[offset + 1] = (y0 | (y1 << 16)) >>> 0
  out[offset + 2] = (lw | (farAxis << 10) | (side << 12)) >>> 0
  out[offset + 3] = rgbStyle >>> 0
  out[offset + 4] = id >>> 0
}

/**
 * Packs a Band 0 solid backing shell inset inward by `inset` (10 cm cells, using `backCell = inset`) so it sits strictly
 * behind the detailed `step` faces (zero z-fighting at 550 m, hardware Early-Z skips shading it) while keeping punched
 * window buildings 100% watertight when only Band 0 is drawn at >1.5 km.
 */
function buildBackingFaces(two, nu, ny, nw, step, id, wallRgb, roofRgb, wallStyle) {
  const backCell = 2 // 20 cm grid (step=8 is 4x, step=4 is 2x)
  if (step % backCell !== 0) return null
  const mul = step / backCell
  if (nu * mul > 1020 || nw * mul > 1020) return null
  const shell = mergeHouseFaces2D(two, nu, ny, nw, { uniform: true })
  const wallWord = ((wallRgb[0] << 16) | (wallRgb[1] << 8) | wallRgb[2] | (wallStyle << 24)) >>> 0
  const roofWord = ((roofRgb[0] << 16) | (roofRgb[1] << 8) | roofRgb[2]) >>> 0
  const kept = []
  for (const f of shell) {
    const { axis, side, slice, c, r, w, h } = f
    let x, z, lu, lw, y0, y1, farAxis, rgbStyle
    if (axis === 1) {
      lu = w * mul - 2; lw = h * mul - 2
      if (lu <= 0 || lw <= 0) continue
      x = c * mul + 1; z = r * mul + 1
      y0 = y1 = Math.max(0, (slice + 1) * step - backCell)
      farAxis = 0; rgbStyle = roofWord
    } else if (axis === 2) {
      lu = w * mul - 2
      if (lu <= 0) continue
      x = c * mul + 1
      z = side ? slice * mul + (mul - 2) : slice * mul + 1
      if (z < 0 || z > 2047) continue
      lw = 1; y0 = r * step; y1 = (r + h) * step
      if (y1 - y0 > backCell * 2) { y0 += backCell; y1 -= backCell }
      farAxis = 2; rgbStyle = wallWord
    } else {
      lw = w * mul - 2
      if (lw <= 0) continue
      x = side ? slice * mul + (mul - 2) : slice * mul + 1
      if (x < 0 || x > 2047) continue
      z = c * mul + 1; lu = 1; y0 = r * step; y1 = (r + h) * step
      if (y1 - y0 > backCell * 2) { y0 += backCell; y1 -= backCell }
      farAxis = 1; rgbStyle = wallWord
    }
    const w0 = (x | (z << 11) | (lu << 22)) >>> 0
    const w1 = (y0 | (y1 << 16)) >>> 0
    const w2 = (lw | (farAxis << 10) | (side << 12)) >>> 0
    const sz = sizeOf(extent(w0, w1, w2), backCell)
    if (sz < BANDS[0]) continue
    kept.push(w0, w1, w2, rgbStyle, id >>> 0)
  }
  return kept.length ? { cell: backCell, words: new Uint32Array(kept), count: kept.length / 5 } : null
}

/** Picks dominant non-glass wall colour, roof colour, and procedural Band-0 window style from a building's baked faces. */
function dominantFinish(merged, step, heightM) {
  const s = step / 10
  const wallArea = new Map(), roofArea = new Map()
  let glassArea = 0, totalWallArea = 0
  for (const f of merged) {
    const area = f.w * f.h * s * s
    const mat = f.kind & 15
    if (f.axis === 1) {
      roofArea.set(f.kind, (roofArea.get(f.kind) ?? 0) + area)
    } else if (mat === GLASS) {
      glassArea += area
      totalWallArea += area
    } else if (mat !== LAMP) {
      wallArea.set(f.kind, (wallArea.get(f.kind) ?? 0) + area)
      totalWallArea += area
    }
  }
  const bestOf = (map, fallback) => {
    let best = fallback, bestA = -1
    for (const [k, a] of map) if (a > bestA) { best = k; bestA = a }
    return kindRgb(best)
  }
  const wallRgb = bestOf(wallArea, 7)
  const roofRgb = bestOf(roofArea, 14)
  const glassShare = totalWallArea > 0 ? glassArea / totalWallArea : 0
  let wallStyle = 0
  if (glassShare > 0.05) {
    wallStyle = glassShare > 0.65 ? 5 : heightM >= 35 ? 4 : heightM >= 18 ? 3 : heightM >= 10 ? 2 : 1
  }
  return { wallRgb, roofRgb, wallStyle }
}

/** Bakes one loaded house (`HOUSES_SORT + index`) into FAR1 sections grouped by tile and band. */
function bakeOneHouse(core, house, step) {
  const s = step / 10
  const box = house.reach
  const low = [0, 1, 2].map((a) => Math.floor(box[a] / s) * s)
  const from = low.map((v) => Math.round(v / s))
  const cells = [0, 1, 2].map((a) => Math.min(1023, Math.ceil((box[a + 3] - low[a]) / s - 1e-6)))
  const wordsCount = core.hero_faces(house.sort, step, ...from, ...cells)
  if (!wordsCount) return { sections: [], facesByBand: [0, 0, 0], heightM: box[4] - box[1] }
  const two = new Uint32Array(core.memory.buffer, core.hero_faces_at(), wordsCount).slice()
  const merged = mergeHouseFaces2D(two, ...cells)
  const pos = [
    house.x + (low[0] * house.cos - low[2] * house.sin) * 10,
    house.y + low[1] * 10,
    house.z + (low[0] * house.sin + low[2] * house.cos) * 10,
  ]
  const c0 = [house.cos, 0, house.sin]
  const c2 = [-house.sin, 0, house.cos]
  const faceId = HOUSE_FACE_ID + house.index
  const raw = new Uint32Array(merged.length * 5)
  for (let i = 0; i < merged.length; i++) {
    const f = merged[i]
    const [r, g, b] = kindRgb(f.kind)
    const style = kindStyle(f.kind)
    const rgbStyle = ((r << 16) | (g << 8) | b | (style << 24)) >>> 0
    packMergedFace(raw, i * 5, f, step, faceId, rgbStyle)
  }

  // Partition faces into (tileKey, band) buckets matching pack.mjs's low-corner rule.
  const outSections = []
  const facesByBand = [0, 0, 0]
  const addSectionWords = (words, count, cell) => {
    const byTileBand = new Map()
    for (let f = 0; f < count; f++) {
      const o = f * 5
      const e = extent(words[o], words[o + 1], words[o + 2])
      const wx = pos[0] + (c0[0] * e.x0 + c2[0] * e.z0) * cell
      const wz = pos[2] + (c0[2] * e.x0 + c2[2] * e.z0) * cell
      const tileKey = `${Math.floor(wx / SIZE)}_${Math.floor(wz / SIZE)}`
      const sz = sizeOf(e, cell)
      const band = BANDS.findIndex((least) => sz >= least)
      const bk = `${tileKey}|${band}`
      let list = byTileBand.get(bk)
      if (!list) byTileBand.set(bk, (list = []))
      list.push([f, sz, wayOf(words[o + 2])])
    }
    for (const [bk, list] of byTileBand) {
      const [tileKey, bandStr] = bk.split('|')
      const band = Number(bandStr)
      list.sort((p, q) => p[2] - q[2] || q[1] - p[1] || p[0] - q[0])
      const sorted = new Uint32Array(list.length * 5)
      for (let k = 0; k < list.length; k++) {
        const f = list[k][0]
        sorted.set(words.subarray(f * 5, f * 5 + 5), k * 5)
      }
      facesByBand[band] += list.length
      outSections.push({
        tileKey,
        band,
        houseIndex: house.index,
        frame: { layer: 'house', pos, cell, c0, c2, uw: [0, 0] },
        words: sorted,
        count: list.length,
      })
    }
  }

  addSectionWords(raw, merged.length, step)

  // Add a minimal inset Band 0 backing shell so punched-window towers remain 100% solid at >1.5 km (Band 0 only).
  const heightM = Math.max(0, box[4] - Math.max(0, box[1]))
  const { wallRgb, roofRgb, wallStyle } = dominantFinish(merged, step, heightM)
  const backing = buildBackingFaces(two, ...cells, step, faceId, wallRgb, roofRgb, wallStyle)
  if (backing) addSectionWords(backing.words, backing.count, backing.cell)

  return { sections: outSections, facesByBand, heightM }
}

/** Tests whether a world point `(wx, wz)` (10 cm cells) lies inside a house's lot polygon (`house.in_lot`). */
function inHouseLot(core, h, wx, wz) {
  const dx = wx - h.x, dz = wz - h.z
  const u = (dx * h.cos + dz * h.sin) * 0.1
  const w = (dz * h.cos - dx * h.sin) * 0.1
  if (u < h.reach[0] - 1 || u > h.reach[3] + 1 || w < h.reach[2] - 1 || w > h.reach[5] + 1) return false
  return core.hero_owns_tree(h.sort, u, w) !== 0
}

function insideBox(box, x, z, pad = BESIDE) {
  return x >= box[0] - pad && x <= box[2] + pad && z >= box[1] - pad && z <= box[3] + pad
}

/**
 * Bakes all generated buildings in `houses` into FAR1 tiles against `release`, removing the old buildings' faces on
 * their lots and writing the changed tiles, updated `far.json`, and `report.json` into `out` (when provided).
 */
export function bakeHouseFar({ houses, release, out = null, step = 8, wasmPath = DEFAULT_WASM, quiet = false }) {
  const tStart = performance.now()
  const { releaseDir, far, tiles0 } = resolveRelease(release)
  const wrl = placeRulesBin(tiles0)
  const hseBytes = typeof houses === 'string'
    ? readHouseSection(expandHome(houses), wasmPath, wrl)
    : readHouseSection(houses, wasmPath, wrl)
  const count = hseBytes.readUInt32LE(4)
  if (!count) throw new Error('houses file contains 0 records')

  const core = openCore(wasmPath)
  give(core, Buffer.concat([wrl, hseBytes]), core.world_rules_load, 'houses')

  const list = []
  for (let i = 0; i < count; i++) {
    const key = hseBytes.readBigUInt64LE(8 + i * HOUSE_BYTES).toString(16).padStart(16, '0')
    const [sort, x, y, z, turn, wide, deep] = [0, 1, 2, 3, 4, 5, 6].map((w) => core.whole_house(i, w))
    if (!Number.isFinite(sort)) throw new Error(`core did not register house ${i} (${key})`)
    const reach = [0, 1, 2, 3, 4, 5].map((w) => core.hero_reach(sort, w))
    if (reach.some(Number.isNaN)) throw new Error(`core has no reach for house ${i} (${key})`)
    const cos = Math.cos(turn), sin = Math.sin(turn)
    // Include both `boxOf(key)` and the actual baked reach corners in world cells when finding touched tiles.
    const box = boxOf(key)
    const xs = [box[0] - BESIDE, box[2] + BESIDE], zs = [box[1] - BESIDE, box[3] + BESIDE]
    for (const u of [reach[0], reach[3]]) for (const w of [reach[2], reach[5]]) {
      xs.push(x + (u * cos - w * sin) * 10)
      zs.push(z + (u * sin + w * cos) * 10)
    }
    const touched = new Set(tilesOf(key))
    for (let tx = Math.floor(Math.min(...xs) / SIZE); tx <= Math.floor(Math.max(...xs) / SIZE); tx++) {
      for (let tz = Math.floor(Math.min(...zs) / SIZE); tz <= Math.floor(Math.max(...zs) / SIZE); tz++) {
        const tk = `${tx}_${tz}`
        if (far.tiles[tk]) touched.add(tk)
      }
    }
    list.push({ index: i, key, sort, x, y, z, turn, cos, sin, wide, deep, reach, box, tiles: [...touched].sort() })
  }

  // Step 1: Bake each house from the core rule.
  const tBake0 = performance.now()
  const newByTileBand = new Map() // tileKey -> [sections[], sections[], sections[]]
  const buildingReport = []
  for (const h of list) {
    const t0 = performance.now()
    const baked = bakeOneHouse(core, h, step)
    const bakeMs = performance.now() - t0
    for (const sec of baked.sections) {
      let arr = newByTileBand.get(sec.tileKey)
      if (!arr) newByTileBand.set(sec.tileKey, (arr = [[], [], []]))
      arr[sec.band].push(sec)
    }
    buildingReport.push({
      index: h.index,
      key: h.key,
      faceId: HOUSE_FACE_ID + h.index,
      heightM: Number(baked.heightM.toFixed(1)),
      bakeMs: Number(bakeMs.toFixed(1)),
      oldFaces: [0, 0, 0],
      newFaces: baked.facesByBand,
      oldBytes: [0, 0, 0],
      newBytes: baked.facesByBand.map((n) => n * 20),
      replacedBids: [],
    })
  }
  const totalBakeMs = performance.now() - tBake0

  // Step 2: Inspect touched release tiles to identify old building IDs replaced by our houses.
  const touchedTiles = [...new Set([...list.flatMap((h) => h.tiles), ...newByTileBand.keys()])].filter((tk) => far.tiles[tk]).sort()
  const decodedRelease = new Map() // tileKey -> [decodedBand0, decodedBand1, decodedBand2]
  // Track per-(bid) total faces across touched tiles vs faces inside each house's lot.
  const bidTotal = new Map()
  const bidByHouse = new Map() // bid -> Map<houseIndex, count>
  for (const tk of touchedTiles) {
    const recs = far.tiles[tk]
    const bands = recs.map((rec) => {
      if (!rec) return null
      const raw = readFileSync(join(releaseDir, rec.path))
      return { rec, raw, decoded: readFaces(raw) }
    })
    decodedRelease.set(tk, bands)
    for (const entry of bands) {
      if (!entry) continue
      const { decoded } = entry
      for (const s of decoded.head.sections) {
        if (s.layer.startsWith('ground') || s.layer === 'hero') continue
        const w = decoded.words.subarray(s.start * 5, (s.start + s.count) * 5)
        for (let f = 0; f < w.length; f += 5) {
          const bid = w[f + 4] & NUMBER
          if (!bid) continue
          bidTotal.set(bid, (bidTotal.get(bid) ?? 0) + 1)
          const e = extent(w[f], w[f + 1], w[f + 2])
          const mx = s.pos[0] + (s.c0[0] * (e.x0 + e.x1) + s.c2[0] * (e.z0 + e.z1)) * s.cell * 0.5
          const mz = s.pos[2] + (s.c0[2] * (e.x0 + e.x1) + s.c2[2] * (e.z0 + e.z1)) * s.cell * 0.5
          for (const h of list) {
            if (!inHouseLot(core, h, mx, mz)) continue
            let hm = bidByHouse.get(bid)
            if (!hm) bidByHouse.set(bid, (hm = new Map()))
            hm.set(h.index, (hm.get(h.index) ?? 0) + 1)
            break
          }
        }
      }
    }
  }

  // A surveyed building ID is replaced when >= 50% of its faces in touched tiles fall inside selected houses' lots.
  // Associate each replaced bid with the house holding the most of its faces so its box bounds removal safely.
  const replacedBidOwner = new Map() // bid -> house
  for (const [bid, hm] of bidByHouse) {
    let sum = 0, bestH = -1, bestN = 0
    for (const [hi, n] of hm) { sum += n; if (n > bestN) { bestN = n; bestH = hi } }
    const total = bidTotal.get(bid) ?? sum
    if (sum / total >= 0.5 && bestH >= 0) {
      replacedBidOwner.set(bid, list[bestH])
      buildingReport[bestH].replacedBids.push(bid)
    }
  }

  // Step 3: Filter old faces out of touched tiles, splice in new `layer: 'house'` sections, and repack.
  const listing = structuredClone(far)
  const changedFiles = new Map() // relPath -> Buffer
  const changedTiles = []
  let oldTileBytesTotal = 0, newTileBytesTotal = 0

  for (const tk of touchedTiles) {
    const bands = decodedRelease.get(tk)
    const addedBands = newByTileBand.get(tk) ?? [[], [], []]
    const nextRecs = [...listing.tiles[tk]]
    let tileChanged = false

    for (let band = 0; band < BANDS.length; band++) {
      const entry = bands[band]
      const added = addedBands[band]
      if (!entry && !added.length) continue
      const oldHead = entry?.decoded.head
      const oldWords = entry?.decoded.words
      const sections = []
      const chunks = []
      let start = 0
      let removedHere = 0

      for (const s of oldHead?.sections ?? []) {
        const w = oldWords.subarray(s.start * 5, (s.start + s.count) * 5)
        if (s.layer.startsWith('ground') || s.layer === 'hero') {
          const kept = w.slice()
          const at = start
          sections.push({ ...s, start: at, runs: s.runs.map((r) => ({ ...r, start: r.start - s.start + at })) })
          chunks.push(kept)
          start += s.count
          continue
        }
        const keepIndices = []
        for (let f = 0; f < s.count; f++) {
          const o = f * 5
          const e = extent(w[o], w[o + 1], w[o + 2])
          const mx = s.pos[0] + (s.c0[0] * (e.x0 + e.x1) + s.c2[0] * (e.z0 + e.z1)) * s.cell * 0.5
          const mz = s.pos[2] + (s.c0[2] * (e.x0 + e.x1) + s.c2[2] * (e.z0 + e.z1)) * s.cell * 0.5
          const bid = w[o + 4] & NUMBER
          const bidOwner = bid ? replacedBidOwner.get(bid) : null
          let ownerIdx = -1
          if (bidOwner && insideBox(bidOwner.box, mx, mz, BESIDE)) {
            ownerIdx = bidOwner.index
          } else {
            for (const h of list) {
              if (inHouseLot(core, h, mx, mz)) { ownerIdx = h.index; break }
            }
            // Remove unnumbered (`bid === 0`) tall lidar building overhang columns around replaced lots
            // (the Ina wedge assigns id=0 to skyscraper facade returns that overhang the parcel onto the sidewalk).
            if (ownerIdx < 0 && bid === 0 && s.layer === 'far' && (w[o + 3] & 0xffffff) !== 0x544230) {
              const topY = s.pos[1] + e.y1
              for (const h of list) {
                const dy = (topY - h.y) * 0.1
                if (dy <= 6 || dy > h.reach[4] + 45) continue
                const dx = mx - h.x, dz = mz - h.z
                const u = (dx * h.cos + dz * h.sin) * 0.1
                const v = (dz * h.cos - dx * h.sin) * 0.1
                if (u >= h.reach[0] - 5.5 && u <= h.reach[3] + 5.5 && v >= h.reach[2] - 5.5 && v <= h.reach[5] + 5.5) {
                  ownerIdx = h.index
                  break
                }
              }
            }
          }
          if (ownerIdx >= 0) {
            removedHere++
            buildingReport[ownerIdx].oldFaces[band]++
            buildingReport[ownerIdx].oldBytes[band] += 20
          } else {
            keepIndices.push(f)
          }
        }
        if (keepIndices.length === s.count) {
          const kept = w.slice()
          const at = start
          sections.push({ ...s, start: at, runs: s.runs.map((r) => ({ ...r, start: r.start - s.start + at })) })
          chunks.push(kept)
          start += s.count
        } else if (keepIndices.length > 0) {
          const kept = new Uint32Array(keepIndices.length * 5)
          for (let k = 0; k < keepIndices.length; k++) {
            const f = keepIndices[k]
            kept.set(w.subarray(f * 5, f * 5 + 5), k * 5)
          }
          const measured = measure(kept, s, start)
          if (!measured) throw new Error(`re-measuring filtered section ${s.layer} in ${tk}/${band} failed`)
          sections.push({
            layer: s.layer, pos: s.pos, cell: s.cell, c0: s.c0, c2: s.c2, uw: s.uw ?? [0, 0],
            start, count: keepIndices.length, runs: measured.runs, lo: measured.lo, hi: measured.hi,
          })
          chunks.push(kept)
          start += keepIndices.length
        }
      }

      for (const sec of added) {
        const measured = measure(sec.words, sec.frame, start)
        if (!measured) throw new Error(`measuring baked house section in ${tk}/${band} failed`)
        sections.push({
          ...sec.frame, start, count: sec.count, runs: measured.runs, lo: measured.lo, hi: measured.hi,
        })
        chunks.push(sec.words)
        start += sec.count
      }

      if (!removedHere && !added.length) continue
      tileChanged = true
      const relPath = entry?.rec.path ?? `far/${band}/${tk}.far`
      if (!start) {
        nextRecs[band] = null
        continue
      }
      const flat = new Uint32Array(start * 5)
      let at = 0
      for (const c of chunks) { flat.set(c, at); at += c.length }
      const baseHead = oldHead
        ? { version: oldHead.version ?? 1, sections, styles: oldHead.styles, sun: oldHead.sun, grouped: true }
        : { version: 1, sections, styles: [], sun: null, grouped: true }
      const body = packFaces(baseHead, new Uint8Array(flat.buffer), Boolean(oldHead?.delta))
      oldTileBytesTotal += entry?.raw.length ?? 0
      newTileBytesTotal += body.length
      changedFiles.set(relPath, body)
      nextRecs[band] = { path: relPath, bytes: body.length, sha256: sha(body) }
    }

    if (tileChanged) {
      changedTiles.push(tk)
      listing.tiles[tk] = nextRecs
      // Drop touched tiles from the arrival landing cut so even from the arrival eye the browser fetches updated bands.
      if (listing.landing?.tiles?.[tk]) delete listing.landing.tiles[tk]
    }
  }

  // Whole-city extrapolation based on measured tall vs low buildings.
  const tall = buildingReport.filter((b) => b.heightM >= TALL_M)
  const low = buildingReport.filter((b) => b.heightM < TALL_M)
  const avg = (arr, fn) => arr.length ? arr.reduce((s, x) => s + fn(x), 0) / arr.length : 0
  const tallFaces = avg(tall, (b) => b.newFaces.reduce((a, c) => a + c, 0))
  const tallMs = avg(tall, (b) => b.bakeMs)
  const lowFaces = low.length ? avg(low, (b) => b.newFaces.reduce((a, c) => a + c, 0)) : tallFaces * 0.15
  const lowMs = low.length ? avg(low, (b) => b.bakeMs) : tallMs * 0.15
  const cityLowCount = CITY_ALL - CITY_TALL
  const cityFaces = Math.round(CITY_TALL * tallFaces + cityLowCount * lowFaces)
  const cityRawBytes = cityFaces * 20
  const cityBakeSec = (CITY_TALL * tallMs + cityLowCount * lowMs) / 1000

  const totals = {
    oldFaces: [0, 1, 2].map((b) => buildingReport.reduce((s, r) => s + r.oldFaces[b], 0)),
    newFaces: [0, 1, 2].map((b) => buildingReport.reduce((s, r) => s + r.newFaces[b], 0)),
    oldBytes: [0, 1, 2].map((b) => buildingReport.reduce((s, r) => s + r.oldBytes[b], 0)),
    newBytes: [0, 1, 2].map((b) => buildingReport.reduce((s, r) => s + r.newBytes[b], 0)),
    oldTileBytesTotal,
    newTileBytesTotal,
  }
  const report = {
    version: 1,
    step,
    releaseDir,
    buildingsCount: count,
    changedTiles,
    changedBands: changedFiles.size,
    bakeMs: Number(totalBakeMs.toFixed(1)),
    totalMs: Number((performance.now() - tStart).toFixed(1)),
    totals,
    buildings: buildingReport,
    cityEstimate: {
      tallCount: CITY_TALL,
      lowCount: cityLowCount,
      allCount: CITY_ALL,
      avgTallFaces: Math.round(tallFaces),
      avgTallBytes: Math.round(tallFaces * 20),
      avgTallBakeMs: Number(tallMs.toFixed(1)),
      avgLowFaces: Math.round(lowFaces),
      avgLowBytes: Math.round(lowFaces * 20),
      avgLowBakeMs: Number(lowMs.toFixed(1)),
      estimatedFaces: cityFaces,
      estimatedRawMB: Number((cityRawBytes / 1048576).toFixed(1)),
      estimatedBrotliMB: Number((cityRawBytes * 0.3 / 1048576).toFixed(1)),
      estimatedBakeSecSingleCore: Number(cityBakeSec.toFixed(1)),
    },
  }

  if (out) {
    const outDir = expandHome(out)
    mkdirSync(outDir, { recursive: true })
    for (const [relPath, bytes] of changedFiles) {
      const dest = join(outDir, relPath)
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, bytes)
    }
    writeFileSync(join(outDir, 'far.json'), JSON.stringify(listing))
    writeFileSync(join(outDir, 'report.json'), JSON.stringify(report, null, 2) + '\n')
  }

  if (!quiet) {
    console.log(`far/houses: ${count} buildings baked at step=${step / 10}m in ${report.bakeMs} ms (${report.totalMs} ms total); ${changedFiles.size} bands in ${changedTiles.length} tiles (${changedTiles.join(', ')})`)
    console.log('  idx  key               h(m)   old [b0,b1,b2] (KB)       new [b0,b1,b2] (KB)       ratio')
    for (const b of buildingReport) {
      const oSum = b.oldFaces.reduce((x, y) => x + y, 0), nSum = b.newFaces.reduce((x, y) => x + y, 0)
      const ratio = oSum ? (nSum / oSum).toFixed(2) + 'x' : 'n/a'
      console.log(`  ${String(b.index).padStart(3)}  ${b.key}  ${String(b.heightM).padStart(5)}  ${JSON.stringify(b.oldFaces).padEnd(18)} ${((oSum * 20) / 1024).toFixed(1).padStart(5)}  ${JSON.stringify(b.newFaces).padEnd(18)} ${((nSum * 20) / 1024).toFixed(1).padStart(5)}  ${ratio}`)
    }
    const oAll = totals.oldFaces.reduce((x, y) => x + y, 0), nAll = totals.newFaces.reduce((x, y) => x + y, 0)
    console.log(`  TOTAL old=${oAll} faces (${(oAll * 20 / 1024).toFixed(1)} KB) -> new=${nAll} faces (${(nAll * 20 / 1024).toFixed(1)} KB), ratio=${oAll ? (nAll / oAll).toFixed(2) : 'n/a'}x`)
    console.log(`  CITY ESTIMATE (${CITY_TALL} tall + ${cityLowCount} low): ~${(cityFaces / 1e6).toFixed(1)}M faces, ~${report.cityEstimate.estimatedRawMB} MB raw (~${report.cityEstimate.estimatedBrotliMB} MB Brotli), ~${report.cityEstimate.estimatedBakeSecSingleCore} s single-core`)
  }

  return { listing, files: changedFiles, report }
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === import.meta.filename) {
  const arg = (name, fallback = null) => {
    const i = process.argv.indexOf(`--${name}`)
    return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : fallback
  }
  const houses = arg('houses'), release = arg('release'), out = arg('out')
  const step = Number(arg('step', '8'))
  const wasmPath = arg('wasm', DEFAULT_WASM)
  if (!houses || !release || !out) {
    console.error('usage: node engine/sf/far/houses.mjs --houses <file.hse|records.json> --release <dir> --out <dir> [--step 8]')
    process.exit(2)
  }
  bakeHouseFar({ houses, release, out, step, wasmPath })
}
