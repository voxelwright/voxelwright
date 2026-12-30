// Bakes generated buildings (HSE1/HSX2/HSV1, core/src/houses/) into FAR1 distant faces in all three bands, removes
// replaced surveyed building faces, and writes changed tiles and listing (`far.json`) for a private build (#2580).
//
//   node engine/sf/far/houses.ts --houses <file.hse|records.json> --release <dir> --out <dir> \
//     [--step 8] [--workers 2] [--whole-city | --partial] [--brotli [5|11]]
//
// Without a mode, the note beside the pack says whether it is the whole city (`city.json`, bay/bake_city.py). A
// whole-city `far.json` names its pack (`houses`), and `sf/release.py --restock` asks for the same one.
//
// `--release` may point to a built SF dist folder (`sf/current.json`), a release folder (`manifest.json`), or a far
// folder (`far.json`).
//
// Modes:
//   - Partial (default, or `--partial`): replaces only the selected lots, preserves untouched tiles
//     byte-identically, and bakes every selected building at full `step` detail.
//   - Whole-city (a pack noted as whole, or `--whole-city`): streams tile by tile with bounded memory (< 6 GB)
//     across 1 or 2 deterministic worker processes. Removes every surveyed building face except authored landmarks and
//     unreplaced tile-drawn landmarks (Coit Tower, Transamerica Pyramid, unreplaced `special` outlines), while keeping
//     ground, streets, trees, piers, and unclassified non-tree `bid=0` structures. Buildings >= 24 m keep full `step=8`
//     detail + Band-0 backing shell; low houses (< 24 m) bake into shared angle-bucket 2.5D heightfields with dominant
//     wall/roof colours and procedural window rows (zero Band-2 flicker faces).
import { fork } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HOUSE_BYTES, give, openCore, readHouseSection, type OfflineCore } from '../houses.ts'
import { placeRulesBin, type ReleaseFile, type ReleaseManifest, type ReleasePointer, type TileList } from '../place-rules.ts'
import { BANDS, SIZE, extent, measure, packFaces, readFaces, type BandFiles, type FarFaces, type FarHead, type FarListing, type FarSection } from './codec.ts'
import { NUMBER, boxOf, tilesOf } from './codec.ts'
import { loadGroundSurveys } from './ground-tile.ts'
import {
  BESIDE,
  DEFAULT_STYLES,
  HOUSES_SORT,
  HOUSE_FACE_ID,
  TILE_MARGIN,
  auditWholeCityBid0,
  bakeTallHouse,
  isCity,
  loadAuthoredLandmarkBoxes,
  mergeHouseFaces2D,
  packNote,
  parseHousePack,
  processWholeCityTile,
  scanSpecialOutlines,
  selectProtectedSpecials,
  sha,
  type AmbiguousFace,
  type BakedSection,
  type CityBake,
  type CityTileResult,
  type HousePack,
  type PlacedHouse,
  type SpecialOutline,
} from './houses-tile.ts'

export { HOUSES_SORT, HOUSE_FACE_ID, mergeHouseFaces2D }

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_WASM = resolve(HERE, '../../page/core.wasm')
const DEFAULT_HEROES = resolve(HERE, '../heroes.json')
const WORKER_SCRIPT = resolve(HERE, 'houses-worker.ts')

/** City-wide building counts for partial-bake whole-city extrapolation. */
const CITY_TALL = 2_060
const CITY_ALL = 184_000
const TALL_M = 25

const expandHome = (p: string | null) => (p ? resolve(p.replace(/^~(?=\/|$)/, homedir())) : null)

/** A release to bake on: its folder and far listing, and its manifest and level 0 tiles where it has them. */
export interface FarRelease { releaseDir: string; manifestPath: string | null; far: FarListing; tiles0: TileList | undefined }

/** What a bake gives back: the new listing, the changed files by their path in the release, and the report of the way it was baked. */
export type HouseFarBake = ReturnType<typeof bakePartial> | Awaited<ReturnType<typeof bakeWholeCity>>

/** What the two ways to bake are both told. */
interface BakeSettings {
  releaseDir: string
  far: FarListing
  tiles0: TileList | undefined
  out: string | null
  /** The cells a building is sampled at. */
  step: number
  wasmPath: string
  quiet: boolean
  tStart: number
}

/** One building of a partial bake, its numbers by band. */
interface BuildingReport {
  index: number
  key: string
  faceId: number
  heightM: number
  bakeMs: number
  oldFaces: number[]
  newFaces: number[]
  oldBytes: number[]
  newBytes: number[]
  replacedBids: number[]
}

/** A building of a partial bake, with its key, its lot's size (metres) and the tiles it touches. */
interface SelectedHouse extends PlacedHouse { index: number; key: string; turn: number; wide: number; deep: number; tiles: string[] }

/** What houses-worker.ts is told once, before its tiles: a `CityBake` as a message can hold it. */
export interface WorkerInit extends Required<Pick<CityBake, 'releaseDir' | 'outDir' | 'step' | 'protectedSpecials' | 'authoredLandmarks' | 'brotliQuality' | 'tiles0'>> {
  type: 'init'
  wasmPath: string
  wrlBase64: string
  housesPath: string
  heroesJsonPath: string | null
}
export type WorkerOrder = WorkerInit | { type: 'tile'; tk: string; houseIndices: number[]; oldRecs: BandFiles } | { type: 'done' }
/** What a tile came to, without its files: a worker sends those beside it, as base64, where they were not written. */
export type CityTileMeta = Omit<CityTileResult, 'outFiles'>
/** What it answers. */
export type WorkerReply =
  | { type: 'ready' }
  | { type: 'result'; meta: CityTileMeta; files: [path: string, base64: string][] | null; rssBytes: number }
  | { type: 'error'; message: string }

/**
 * Resolves a `--release` directory (built SF dist, release folder, or far folder) into its `far` listing, the base
 * folder holding `far/<band>/<x>_<z>.far`, and optional level-0 tiles map for `placeRulesBin` and `special` discovery.
 */
export function resolveRelease(dir: string): FarRelease {
  // (Every file read here is the city build's own: sf/build.ts, sf/release.py and far/pack.ts write them.)
  const root = expandHome(dir)
  if (!root || !existsSync(root)) throw new Error(`missing release directory: ${dir}`)
  const current = join(root, 'sf', 'current.json')
  if (existsSync(current)) {
    const pointer: ReleasePointer = JSON.parse(readFileSync(current, 'utf8'))
    const manifestPath = join(root, 'sf', pointer.manifest)
    const manifest: ReleaseManifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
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
    const manifest: ReleaseManifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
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

function insideBox(box: number[], x: number, z: number, pad = BESIDE) {
  return x >= box[0] - pad && x <= box[2] + pad && z >= box[1] - pad && z <= box[3] + pad
}

function inHouseLot(core: OfflineCore, h: PlacedHouse, wx: number, wz: number) {
  if (wx < h.wx0 - 15 || wx > h.wx1 + 15 || wz < h.wz0 - 15 || wz > h.wz1 + 15) return false
  const dx = wx - h.x, dz = wz - h.z
  const u = (dx * h.cos + dz * h.sin) * 0.1
  const w = (dz * h.cos - dx * h.sin) * 0.1
  if (u < h.reach[0] - 1 || u > h.reach[3] + 1 || w < h.reach[2] - 1 || w > h.reach[5] + 1) return false
  return core.hero_owns_tree(h.sort, u, w) !== 0
}

/** Fast in-process partial bake: replaces only selected lots, leaves untouched tiles byte-identical. */
function bakePartial({ hseBytes, releaseDir, far, tiles0, out, step, wasmPath, quiet, tStart }: BakeSettings & { hseBytes: Buffer }) {
  const wrl = placeRulesBin(tiles0)
  const count = hseBytes.readUInt32LE(4)
  if (!count) throw new Error('houses file contains 0 records')

  const core = openCore(wasmPath) as OfflineCore
  give(core, Buffer.concat([wrl, hseBytes]), core.world_rules_load, 'houses')

  const list: SelectedHouse[] = []
  const BUCKET = 500
  const grid = new Map<string, number[]>()
  for (let i = 0; i < count; i++) {
    const key = hseBytes.readBigUInt64LE(8 + i * HOUSE_BYTES).toString(16).padStart(16, '0')
    const [sort, x, y, z, turn, wide, deep] = [0, 1, 2, 3, 4, 5, 6].map((w) => core.whole_house(i, w))
    if (!Number.isFinite(sort)) throw new Error(`core did not register house ${i} (${key})`)
    const reach = [0, 1, 2, 3, 4, 5].map((w) => core.hero_reach(sort, w))
    if (reach.some(Number.isNaN)) throw new Error(`core has no reach for house ${i} (${key})`)
    const cos = Math.cos(turn), sin = Math.sin(turn)
    const box = boxOf(key)
    let wx0 = Infinity, wx1 = -Infinity, wz0 = Infinity, wz1 = -Infinity
    const xs = [box[0] - BESIDE, box[2] + BESIDE], zs = [box[1] - BESIDE, box[3] + BESIDE]
    for (const u of [reach[0], reach[3]]) for (const w of [reach[2], reach[5]]) {
      const wx = x + (u * cos - w * sin) * 10
      const wz = z + (u * sin + w * cos) * 10
      xs.push(wx); zs.push(wz)
      if (wx < wx0) wx0 = wx; if (wx > wx1) wx1 = wx
      if (wz < wz0) wz0 = wz; if (wz > wz1) wz1 = wz
    }
    const touched = new Set(tilesOf(key))
    for (let tx = Math.floor(Math.min(...xs) / SIZE); tx <= Math.floor(Math.max(...xs) / SIZE); tx++) {
      for (let tz = Math.floor(Math.min(...zs) / SIZE); tz <= Math.floor(Math.max(...zs) / SIZE); tz++) {
        const tk = `${tx}_${tz}`
        if (far.tiles[tk]) touched.add(tk)
      }
    }
    list.push({ index: i, origIndex: i, key, sort, x, y, z, turn, cos, sin, wide, deep, reach, box, wx0, wz0, wx1, wz1, tiles: [...touched].sort(), styleByte: hseBytes[8 + i * HOUSE_BYTES + 28] })
    for (let bx = Math.floor((Math.min(wx0, box[0]) - 60) / BUCKET); bx <= Math.floor((Math.max(wx1, box[2]) + 60) / BUCKET); bx++) {
      for (let bz = Math.floor((Math.min(wz0, box[1]) - 60) / BUCKET); bz <= Math.floor((Math.max(wz1, box[3]) + 60) / BUCKET); bz++) {
        const bk = `${bx}_${bz}`
        let arr = grid.get(bk)
        if (!arr) grid.set(bk, (arr = []))
        arr.push(i)
      }
    }
  }
  const candsAt = (mx: number, mz: number) => grid.get(`${Math.floor(mx / BUCKET)}_${Math.floor(mz / BUCKET)}`) ?? null

  // Step 1: Bake each house from the core rule.
  const tBake0 = performance.now()
  const newByTileBand = new Map<string, BakedSection[][]>()
  const buildingReport: BuildingReport[] = []
  for (const h of list) {
    const t0 = performance.now()
    const baked = bakeTallHouse(core, h, step, null)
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

  // Step 2: Inspect touched release tiles using spatial grid to identify replaced old building IDs.
  const touchedTiles = [...new Set([...list.flatMap((h) => h.tiles), ...newByTileBand.keys()])].filter((tk) => far.tiles[tk]).sort()
  const decodedRelease = new Map<string, ({ rec: ReleaseFile; raw: Uint8Array; decoded: FarFaces } | null)[]>()
  const bidTotal = new Map<number, number>()
  const bidByHouse = new Map<number, Map<number, number>>()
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
        if (s.layer.startsWith('ground') || s.layer === 'hero' || s.layer.includes('crown') || s.layer === 'land') continue
        const w = decoded.words.subarray(s.start * 5, (s.start + s.count) * 5)
        for (let f = 0; f < w.length; f += 5) {
          const bid = w[f + 4] & NUMBER
          if (!bid) continue
          bidTotal.set(bid, (bidTotal.get(bid) ?? 0) + 1)
          const e = extent(w[f], w[f + 1], w[f + 2])
          const mx = s.pos[0] + (s.c0[0] * (e.x0 + e.x1) + s.c2[0] * (e.z0 + e.z1)) * s.cell * 0.5
          const mz = s.pos[2] + (s.c0[2] * (e.x0 + e.x1) + s.c2[2] * (e.z0 + e.z1)) * s.cell * 0.5
          const cands = candsAt(mx, mz)
          if (!cands) continue
          for (let ci = 0; ci < cands.length; ci++) {
            const h = list[cands[ci]]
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

  const replacedBidOwner = new Map<number, SelectedHouse>()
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
  const changedFiles = new Map<string, Uint8Array>()
  const changedTiles: string[] = []
  let oldTileBytesTotal = 0, newTileBytesTotal = 0

  for (const tk of touchedTiles) {
    const bands = decodedRelease.get(tk)!
    const addedBands = newByTileBand.get(tk) ?? [[], [], []]
    const nextRecs = [...listing.tiles[tk]]
    let tileChanged = false

    for (let band = 0; band < BANDS.length; band++) {
      const entry = bands[band]
      const added = addedBands[band]
      if (!entry && !added.length) continue
      const oldHead = entry?.decoded.head
      const oldWords = entry?.decoded.words
      const sections: FarSection[] = []
      const chunks: Uint32Array[] = []
      let start = 0
      let removedHere = 0

      for (const s of oldHead?.sections ?? []) {
        const w = oldWords!.subarray(s.start * 5, (s.start + s.count) * 5)
        if (s.layer.startsWith('ground') || s.layer === 'hero' || s.layer.includes('crown') || s.layer === 'land') {
          const kept = w.slice()
          const at = start
          sections.push({ ...s, start: at, runs: s.runs.map((r) => ({ ...r, start: r.start - s.start + at })) })
          chunks.push(kept)
          start += s.count
          continue
        }
        const keepIndices: number[] = []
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
            const cands = candsAt(mx, mz)
            if (cands) {
              for (let ci = 0; ci < cands.length; ci++) {
                const h = list[cands[ci]]
                if (inHouseLot(core, h, mx, mz)) { ownerIdx = h.index; break }
              }
              if (ownerIdx < 0 && bid === 0 && s.layer === 'far' && (w[o + 3] & 0xffffff) !== 0x544230) {
                const topY = s.pos[1] + e.y1
                for (let ci = 0; ci < cands.length; ci++) {
                  const h = list[cands[ci]]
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
      const styles = oldHead?.styles?.length ? oldHead.styles : DEFAULT_STYLES
      const baseHead: FarHead = oldHead
        ? { version: oldHead.version ?? 1, sections, styles, sun: oldHead.sun, grouped: true }
        : { version: 1, sections, styles, sun: null, grouped: true }
      const body = packFaces(baseHead, new Uint8Array(flat.buffer), oldHead ? Boolean(oldHead.delta) : band === 1)
      oldTileBytesTotal += entry?.raw.length ?? 0
      newTileBytesTotal += body.length
      changedFiles.set(relPath, body)
      nextRecs[band] = { path: relPath, bytes: body.length, sha256: sha(body) }
    }

    if (tileChanged) {
      changedTiles.push(tk)
      listing.tiles[tk] = nextRecs
      if (listing.landing?.tiles?.[tk]) delete listing.landing.tiles[tk]
    }
  }

  const tall = buildingReport.filter((b) => b.heightM >= TALL_M)
  const low = buildingReport.filter((b) => b.heightM < TALL_M)
  const avg = (arr: BuildingReport[], fn: (b: BuildingReport) => number) => arr.length ? arr.reduce((s, x) => s + fn(x), 0) / arr.length : 0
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
    version: 2,
    mode: 'partial',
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
    const outDir = expandHome(out)!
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
    const oAll = totals.oldFaces.reduce((x, y) => x + y, 0), nAll = totals.newFaces.reduce((x, y) => x + y, 0)
    console.log(`  TOTAL old=${oAll} faces (${(oAll * 20 / 1024).toFixed(1)} KB) -> new=${nAll} faces (${(nAll * 20 / 1024).toFixed(1)} KB), ratio=${oAll ? (nAll / oAll).toFixed(2) : 'n/a'}x`)
  }
  return { listing, files: changedFiles, report }
}

/** Tile-by-tile, bounded-memory whole-city baker across 1 or 2 deterministic worker processes. */
async function bakeWholeCity({
  housesPathOnDisk, packSha, pack, releaseDir, far, tiles0, out, step, wasmPath, quiet, workers, brotliQuality,
  extraSpecials, heroesJsonPath, onlyTiles = null, tStart,
}: BakeSettings & {
  /** Where the pack lies as it is, or null where the workers need a copy written. */
  housesPathOnDisk: string | null
  packSha: string
  pack: HousePack
  workers: number
  brotliQuality: number | null
  extraSpecials: SpecialOutline[]
  heroesJsonPath: string
  onlyTiles?: string[] | null
}) {
  const outDir = out ? expandHome(out) : null
  if (outDir) mkdirSync(outDir, { recursive: true })

  const wrl = placeRulesBin(tiles0)
  const rawSpecials = [...scanSpecialOutlines(releaseDir, tiles0), ...extraSpecials]
  const protectedSpecials = selectProtectedSpecials(rawSpecials, pack)
  const authoredLandmarks = tiles0 ? loadAuthoredLandmarkBoxes(wasmPath, heroesJsonPath) : []

  // Map every release tile to the sorted list of valid house indices touching it (+ seam margin).
  const onlySet = onlyTiles?.length ? new Set(onlyTiles) : null
  const allTiles = Object.keys(far.tiles).filter((tk) => !onlySet || onlySet.has(tk)).sort()
  const tileHouses = new Map<string, number[]>(allTiles.map((tk) => [tk, []]))
  for (let i = 0; i < pack.count; i++) {
    if (!pack.valid[i]) continue
    const [b0, b1, b2, b3] = pack.spans.subarray(i * 4, i * 4 + 4)
    const tx0 = Math.floor((b0 - TILE_MARGIN) / SIZE)
    const tx1 = Math.floor((b2 + TILE_MARGIN) / SIZE)
    const tz0 = Math.floor((b1 - TILE_MARGIN) / SIZE)
    const tz1 = Math.floor((b3 + TILE_MARGIN) / SIZE)
    for (let tx = tx0; tx <= tx1; tx++) {
      for (let tz = tz0; tz <= tz1; tz++) {
        const arr = tileHouses.get(`${tx}_${tz}`)
        if (arr) arr.push(i)
      }
    }
  }

  // Sort work queue heaviest-tiles-first for balanced 2-worker utilization (output assembly still uses sorted `allTiles`!).
  const workOrder = [...allTiles].sort((a, b) => tileHouses.get(b)!.length - tileHouses.get(a)!.length || (a < b ? -1 : a > b ? 1 : 0))
  const resultsByTile = new Map<string, CityTileMeta>()
  const changedFiles = new Map<string, Uint8Array>()
  let peakRssBytes = process.memoryUsage().rss
  const workerRss = new Map<number, number>()
  const updatePeakRss = () => {
    let total = process.memoryUsage().rss
    for (const r of workerRss.values()) total += r
    if (total > peakRssBytes) peakRssBytes = total
  }

  const tBake0 = performance.now()
  if (workers <= 1) {
    const core = openCore(wasmPath) as OfflineCore
    const surveys = loadGroundSurveys(core, releaseDir, heroesJsonPath)
    let done = 0
    for (const tk of workOrder) {
      const res = processWholeCityTile({
        core, wrl, pack, tk,
        houseIndices: tileHouses.get(tk)!,
        releaseDir,
        oldRecs: far.tiles[tk],
        outDir,
        step,
        protectedSpecials,
        authoredLandmarks,
        brotliQuality,
        tiles0: tiles0 ?? null,
        surveys,
      })
      if (res.outFiles) {
        for (const [p, b] of res.outFiles) changedFiles.set(p, b)
        res.outFiles = null
      }
      resultsByTile.set(tk, res)
      done++
      if (done % 50 === 0) updatePeakRss()
      if (!quiet && (done % 200 === 0 || done === workOrder.length)) {
        const sec = ((performance.now() - tBake0) / 1000).toFixed(1)
        console.log(`  far/houses: ${done}/${workOrder.length} tiles (${sec}s, rss ${(peakRssBytes / 1048576).toFixed(0)} MiB)`)
      }
    }
    updatePeakRss()
  } else {
    let tempDir: string | null = null
    let hPath = housesPathOnDisk
    if (!hPath) {
      tempDir = mkdtempSync(join(tmpdir(), 'vw-far-houses-hse-'))
      hPath = join(tempDir, 'houses.hse')
      writeFileSync(hPath, pack.buf)
    }
    try {
      const wrlBase64 = Buffer.from(wrl).toString('base64')
      const nWorkers = Math.min(workers, Math.max(1, workOrder.length))
      let nextIdx = 0
      let done = 0

      await new Promise<void>((resolveDone, rejectDone) => {
        const pool: import('node:child_process').ChildProcess[] = []
        let settled = false
        const fail = (err: Error) => {
          if (settled) return
          settled = true
          for (const w of pool) try { w.kill() } catch {}
          rejectDone(err)
        }
        for (let wi = 0; wi < nWorkers; wi++) {
          const child = fork(WORKER_SCRIPT, [], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })
          pool.push(child)
          const sendNext = () => {
            if (settled) return
            if (nextIdx < workOrder.length) {
              const tk = workOrder[nextIdx++]
              child.send({ type: 'tile', tk, houseIndices: tileHouses.get(tk)!, oldRecs: far.tiles[tk] })
            } else {
              child.send({ type: 'done' })
            }
          }
          child.on('message', (msg: WorkerReply) => {
            if (settled) return
            if (msg.type === 'ready') {
              sendNext()
            } else if (msg.type === 'result') {
              if (msg.files) {
                for (const [p, b64] of msg.files) changedFiles.set(p, Buffer.from(b64, 'base64'))
              }
              resultsByTile.set(msg.meta.tk, msg.meta)
              workerRss.set(wi, msg.rssBytes ?? 0)
              updatePeakRss()
              done++
              if (!quiet && (done % 200 === 0 || done === workOrder.length)) {
                const sec = ((performance.now() - tBake0) / 1000).toFixed(1)
                console.log(`  far/houses: ${done}/${workOrder.length} tiles (${sec}s, peak rss ${(peakRssBytes / 1048576).toFixed(0)} MiB)`)
              }
              if (done === workOrder.length) {
                settled = true
                for (const w of pool) try { w.send({ type: 'done' }) } catch {}
                resolveDone()
              } else {
                sendNext()
              }
            } else if (msg.type === 'error') {
              fail(new Error(`houses-worker[${wi}]: ${msg.message}`))
            }
          })
          child.on('error', fail)
          child.on('exit', (code) => {
            if (!settled && code !== 0) fail(new Error(`houses-worker[${wi}] exited with code ${code}`))
          })
          child.send({
            type: 'init',
            wasmPath,
            wrlBase64,
            housesPath: hPath,
            releaseDir,
            outDir,
            step,
            protectedSpecials,
            authoredLandmarks,
            brotliQuality,
            tiles0: tiles0 ?? null,
            heroesJsonPath,
          })
        }
      })
    } finally {
      if (tempDir) rmSync(tempDir, { recursive: true, force: true })
    }
  }
  const totalBakeMs = performance.now() - tBake0

  // Deterministically assemble listing & aggregate statistics in sorted `allTiles` order.
  const listing = structuredClone(far)
  const changedTiles: string[] = []
  let changedBands = 0
  let tallCount = 0, lowCount = 0, treeCount = 0
  const tallFaces = [0, 0, 0], lowFaces = [0, 0, 0], treeFaces = [0, 0, 0], replacedOldTreeFaces = [0, 0, 0]
  const groundFaces = [0, 0, 0], bridgeFaces = [0, 0, 0], replacedOldGroundFaces = [0, 0, 0]
  const oldBandFaces = [0, 0, 0], newBandFaces = [0, 0, 0]
  const oldBandRawBytes = [0, 0, 0], newBandRawBytes = [0, 0, 0]
  const oldBandBrBytes = [0, 0, 0], newBandBrBytes = [0, 0, 0]
  const removedOldFaces = [0, 0, 0]
  const keptReasons: Record<string, number> = {}
  const ambiguousExamples: AmbiguousFace[] = []

  for (const tk of allTiles) {
    const res = resultsByTile.get(tk)!
    tallCount += res.tallCount
    lowCount += res.lowCount
    treeCount += res.treeCount ?? 0
    for (let b = 0; b < 3; b++) {
      tallFaces[b] += res.tallFaces[b]
      lowFaces[b] += res.lowFaces[b]
      treeFaces[b] += res.treeFaces?.[b] ?? 0
      replacedOldTreeFaces[b] += res.replacedOldTreeFaces?.[b] ?? 0
      groundFaces[b] += res.groundFaces?.[b] ?? 0
      bridgeFaces[b] += res.bridgeFaces?.[b] ?? 0
      replacedOldGroundFaces[b] += res.replacedOldGroundFaces?.[b] ?? 0
      oldBandFaces[b] += res.oldBandFaces[b]
      newBandFaces[b] += res.newBandFaces[b]
      oldBandRawBytes[b] += res.oldBandRawBytes[b]
      newBandRawBytes[b] += res.newBandRawBytes[b]
      oldBandBrBytes[b] += res.oldBandBrBytes[b]
      newBandBrBytes[b] += res.newBandBrBytes[b]
      removedOldFaces[b] += res.removedOldFaces[b]
    }
    for (const [k, v] of Object.entries(res.keptReasons)) {
      keptReasons[k] = (keptReasons[k] ?? 0) + v
    }
    if (res.ambiguousExample && ambiguousExamples.length < 10) {
      ambiguousExamples.push(res.ambiguousExample)
    }
    if (res.tileChanged) {
      changedTiles.push(tk)
      for (let b = 0; b < 3; b++) {
        if (res.nextRecs[b]?.sha256 !== far.tiles[tk]?.[b]?.sha256) changedBands++
      }
      listing.tiles[tk] = res.nextRecs
      if (listing.landing?.tiles?.[tk]) delete listing.landing.tiles[tk]
    }
  }
  // A full whole-city bake replaces the city's tiles; drop the stale landing cut so the arrival view renders real bands
  // instead of skipping every replaced tile (`exact && !t.listed[C]` in `page/far.ts`) until `landing.ts` cuts a new one.
  if (listing.landing && changedTiles.length > 0 && !onlySet) delete listing.landing
  if (!onlySet) listing.houses = packSha

  const sortedKeptReasons = Object.fromEntries(Object.entries(keptReasons).sort((a, b) => b[1] - a[1]))
  const leftoverBid0 = auditWholeCityBid0({
    releaseDir,
    listing,
    outDir,
    files: changedFiles,
    tiles0,
    authoredLandmarks,
    protectedSpecials,
  })
  const report = {
    version: 2,
    mode: 'whole-city',
    step,
    workers,
    brotliQuality,
    releaseDir,
    buildingsCount: pack.count,
    validBuildings: pack.count - pack.skippedInvalid,
    clampedSliverForms: pack.clampedSliverForms,
    skippedInvalid: pack.skippedInvalid,
    badFormIndices: pack.badFormIndices,
    tallCount,
    lowCount,
    treeCount,
    totalTiles: allTiles.length,
    changedTilesCount: changedTiles.length,
    changedTiles,
    changedBands,
    bakeMs: Number(totalBakeMs.toFixed(1)),
    totalMs: Number((performance.now() - tStart).toFixed(1)),
    peakRssMB: Number((peakRssBytes / 1048576).toFixed(1)),
    protectedSpecials: protectedSpecials.map((s) => ({ name: s.name, special: s.special, box: s.box })),
    bands: [0, 1, 2].map((b) => ({
      band: b,
      oldFaces: oldBandFaces[b],
      newFaces: newBandFaces[b],
      faceRatio: oldBandFaces[b] ? Number((newBandFaces[b] / oldBandFaces[b]).toFixed(4)) : null,
      removedOldFaces: removedOldFaces[b],
      tallFaces: tallFaces[b],
      lowFaces: lowFaces[b],
      treeFaces: treeFaces[b],
      replacedOldTreeFaces: replacedOldTreeFaces[b],
      groundFaces: groundFaces[b],
      bridgeFaces: bridgeFaces[b],
      replacedOldGroundFaces: replacedOldGroundFaces[b],
      oldRawBytes: oldBandRawBytes[b],
      newRawBytes: newBandRawBytes[b],
      oldBrBytes: oldBandBrBytes[b],
      newBrBytes: brotliQuality !== null ? newBandBrBytes[b] : null,
    })),
    keptSurveyedFaces: sortedKeptReasons,
    ambiguousBid0Examples: ambiguousExamples,
    leftoverBid0,
  }

  if (outDir) {
    writeFileSync(join(outDir, 'far.json'), JSON.stringify(listing))
    writeFileSync(join(outDir, 'report.json'), JSON.stringify(report, null, 2) + '\n')
  }

  if (!quiet) {
    const mb = (n: number) => (n / 1e6).toFixed(1)
    console.log(`far/houses [whole-city]: ${pack.count} records (${tallCount} >=24m, ${lowCount} <24m, ${treeCount} trees, ${pack.clampedSliverForms} clamped sliver forms, ${pack.skippedInvalid} invalid) across ${changedTiles.length}/${allTiles.length} tiles (${changedBands} bands) in ${(report.totalMs / 1000).toFixed(1)} s, peak RSS ${report.peakRssMB} MiB (${workers} worker${workers > 1 ? 's' : ''})`)
    console.log('  band   old faces -> new faces (ratio)     old raw -> new raw MB   old br -> new br MB')
    for (const row of report.bands) {
      const ratio = row.faceRatio !== null ? `${(row.faceRatio * 100).toFixed(1)}%` : 'n/a'
      const brStr = row.newBrBytes !== null ? `${mb(row.oldBrBytes)} -> ${mb(row.newBrBytes)}` : `${mb(row.oldBrBytes)} -> n/a`
      console.log(`    ${row.band}    ${String(row.oldFaces).padStart(10)} -> ${String(row.newFaces).padStart(10)} (${ratio.padStart(6)})   ${mb(row.oldRawBytes).padStart(6)} -> ${mb(row.newRawBytes).padStart(6)} MB   ${brStr} MB`)
    }
    console.log('  kept surveyed faces:', JSON.stringify(sortedKeptReasons))
    const where = leftoverBid0.clusters.slice(0, 8).map((c) => `(${c.xM},${c.zM}):${c.count}/${c.maxOverM}m`).join(' ')
    console.log(`  bid0 guard: ${leftoverBid0.count} leftover non-tree faces >12m off water/bridges/landmarks in ${leftoverBid0.spotCount} spots${where ? ': ' + where : ''}`)
  }

  return { listing, files: changedFiles, report }
}

/** What to bake and how. What is left out is decided from the pack and its note. */
export interface HouseFarOptions {
  /** A pack or a list of records by its path, or a whole city's pack as bytes. */
  houses: string | Uint8Array
  release: string
  out?: string | null
  step?: number
  wasmPath?: string
  quiet?: boolean
  wholeCity?: boolean | null
  workers?: number | null
  brotliQuality?: number | null
  /** Outlines to keep besides those the release's own tiles tell of. */
  extraSpecials?: SpecialOutline[]
  heroesJsonPath?: string
  /** Bake only these tiles, `<x>_<z>`. */
  onlyTiles?: string[] | null
}

/**
 * Bakes generated buildings in `houses` into FAR1 tiles against `release`, removing replaced old building faces and
 * writing changed tiles, updated `far.json`, and `report.json` into `out` (when provided).
 */
export async function bakeHouseFar({
  houses,
  release,
  out = null,
  step = 8,
  wasmPath = DEFAULT_WASM,
  quiet = false,
  wholeCity = null,
  workers = null,
  brotliQuality = null,
  extraSpecials = [],
  heroesJsonPath = DEFAULT_HEROES,
  onlyTiles = null,
}: HouseFarOptions): Promise<HouseFarBake> {
  const tStart = performance.now()
  const { releaseDir, manifestPath, far, tiles0 } = resolveRelease(release)
  const resolvedPath = typeof houses === 'string' ? expandHome(houses) : null

  // Peek raw HSE1 vs JSON without running `core.world_rules_load` on a 192K whole-city file up front.
  let rawHse: Buffer | null = null
  let isBinaryHseOnDisk = false
  if (resolvedPath) {
    const raw = readFileSync(resolvedPath)
    if (raw.length >= 8 && raw.subarray(0, 4).toString('latin1') === 'HSE1') {
      rawHse = raw
      isBinaryHseOnDisk = true
    }
  } else if (Buffer.isBuffer(houses) || houses instanceof Uint8Array) {
    const b = Buffer.isBuffer(houses) ? houses : Buffer.from(houses.buffer, houses.byteOffset, houses.byteLength)
    if (b.length >= 8 && b.subarray(0, 4).toString('latin1') === 'HSE1') rawHse = b
  }

  const note = isBinaryHseOnDisk ? packNote(resolvedPath, rawHse!) : null
  const isWholeCity = isCity({ asked: wholeCity, note, count: rawHse?.readUInt32LE(4) ?? 0, manifestPath, far })
  const clampedWorkers = Math.max(1, Math.min(2, workers ?? (isWholeCity ? 2 : 1)))

  if (isWholeCity) {
    const hseBytes = rawHse ?? readHouseSection(resolvedPath ?? houses as string /* bytes that are no pack: read as a path, and refused */, wasmPath, placeRulesBin(tiles0))
    const pack = parseHousePack(hseBytes)
    if (!pack.count) throw new Error('houses file contains 0 records')
    return await bakeWholeCity({
      housesPathOnDisk: isBinaryHseOnDisk ? resolvedPath : null,
      packSha: sha(hseBytes),
      pack,
      releaseDir,
      far,
      tiles0,
      out,
      step,
      wasmPath,
      quiet,
      workers: clampedWorkers,
      brotliQuality,
      extraSpecials,
      heroesJsonPath,
      onlyTiles,
      tStart,
    })
  }

  const wrl = placeRulesBin(tiles0)
  const hseBytes = resolvedPath
    ? readHouseSection(resolvedPath, wasmPath, wrl)
    // A pack's bytes come here too, and are read as a path: only a whole city can be given in memory.
    : readHouseSection(houses as string, wasmPath, wrl)
  return bakePartial({ hseBytes, releaseDir, far, tiles0, out, step, wasmPath, quiet, tStart })
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === import.meta.filename) {
  const arg = (name: string, fallback: string | null = null) => {
    const i = process.argv.indexOf(`--${name}`)
    return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : fallback
  }
  const has = (flag: string) => process.argv.includes(flag)
  const houses = arg('houses'), release = arg('release'), out = arg('out')
  const step = Number(arg('step', '8'))
  const wasmPath = arg('wasm', DEFAULT_WASM)!
  const workers = arg('workers', null) !== null ? Number(arg('workers')) : null
  const wholeCity = has('--whole-city') ? true : has('--partial') ? false : null
  const brotliArg = arg('brotli', null)
  const brotliQuality = brotliArg !== null ? Number(brotliArg) : has('--brotli') ? 5 : null
  const tilesArg = arg('tiles', null)
  const onlyTiles = tilesArg ? tilesArg.split(',').map((s) => s.trim()).filter(Boolean) : null
  if (!houses || !release || !out) {
    console.error('usage: node engine/sf/far/houses.ts --houses <file.hse|records.json> --release <dir> --out <dir> [--step 8] [--workers 2] [--whole-city|--partial] [--brotli [5|11]]')
    process.exit(2)
  }
  await bakeHouseFar({ houses, release, out, step, wasmPath, wholeCity, workers, brotliQuality, onlyTiles })
}
