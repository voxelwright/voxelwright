// Shared BAY1 coarse-tile I/O, bridge/landmark protection, L1 house rasterization, and L2 coarsening (#2580).
// Used identically by single-worker in-process runs and multi-worker child processes so 1-worker and 2-worker runs
// produce bit-for-bit identical `.bay` files and `coarse.json`.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { brotliDecompressSync } from 'node:zlib'
import { give, type OfflineCore } from '../houses.ts'
import type { ReleaseFile, TileList } from '../place-rules.ts'
import { buildSubsetHse, extractHouseCoarse, sha, type AuthoredLandmark, type HousePack, type ProtectedSpecial } from './houses-tile.ts'

/**
 * A `BAY1` tile of level 1 or 2 (core/src/bay/pack.rs). Places are in cells: the ground is sampled at `gw` by `gw` points
 * `gstep` apart from `gx0`, `gz0`, and the tops in `tw` by `tw` squares of `tstep` from `tx0`, `tz0`.
 */
export interface CoarseTile {
  magic: number
  x0: number
  z0: number
  size: number
  gstep: number
  gw: number
  gx0: number
  gz0: number
  tstep: number
  tw: number
  tx0: number
  tz0: number
  /** Buildings, corners and trees: a coarse tile has none. */
  nb: number
  nv: number
  nt: number
  /** 1: it has walls. `GENERATED`. */
  flags: number
  ground: Int16Array<ArrayBuffer>
  /** The height of what stands on a square, `NONE` where nothing does. */
  top: Int16Array<ArrayBuffer>
  /** `BUILT`, `CANOPY`, and in the low three bits what the ground is. */
  cls: Uint8Array<ArrayBuffer>
  /** The roof's palette index. */
  tint: Uint8Array<ArrayBuffer>
  /** The kind the walls are of. */
  walls: Uint16Array<ArrayBuffer>
  /** What the file has behind these, kept as it is. */
  tail: Buffer<ArrayBuffer>
}
/** A bridge's deck from one point to the next, in cells, and how far from that line it reaches. */
export type BridgeSegment = [ax: number, az: number, bx: number, bz: number, reach: number]
/** What a bake leaves as the survey has it. */
export interface KeptPlaces {
  authoredLandmarks?: AuthoredLandmark[]
  protectedSpecials?: ProtectedSpecial[]
  bridgeSegments?: BridgeSegment[]
}
/** Where a surveyed building that no generated one replaces is taken away: everywhere, nowhere, or in the listed far tiles (500 m) and level 0 tiles (250 m), `<x>_<z>`. */
export interface PurgeConfig {
  mode: 'all' | 'none' | 'regions'
  farGroundSet?: Set<string> | null
  houseL0Set?: Set<string> | null
}
/** What every tile of one bake shares. */
export interface CoarseBake extends KeptPlaces {
  core: OfflineCore
  /** The place's rules, which go before the houses of a tile. */
  wrl: Uint8Array
  pack: HousePack
  releaseDir: string
  /** Where changed tiles are written, or null to have them back. */
  outDir: string | null
  /** The cells a tall building is sampled at. */
  step?: number
  purgeConfig?: PurgeConfig | null
}
/** One tile of it. `houseIndices` are the pack's houses that can reach it. */
export interface CoarseTileJob extends CoarseBake { level: number; tk: string; rec: ReleaseFile; houseIndices: number[] }
/** One level 2 tile to make from level 1. `l1FilesMap` has the changed level 1 files that were not written, by their path. */
export interface CoarsenJob extends KeptPlaces, Pick<CoarseBake, 'releaseDir' | 'outDir' | 'purgeConfig'> {
  tk: string
  rec: ReleaseFile
  l1TilesMap?: TileList | null
  l1FilesMap?: ReadonlyMap<string, Uint8Array> | null
}
/** What became of one tile. */
export interface CoarseTileResult {
  level: number
  tk: string
  tileChanged: boolean
  nextRec: ReleaseFile
  /** The new file, where it changed and was not written. */
  outBytes: Buffer<ArrayBuffer> | null
  oldBytes: number
  newBytes: number
  housesBaked: number
  /** Squares that now have a generated building, that lost a surveyed one, that were kept, and built ones of glass. */
  builtCells: number
  clearedCells: number
  keptProtected: number
  glassCells: number
  ms: number
}

export const MAGIC_BAY1 = 0x31594142 // 'BAY1'
export const MAGIC_BRDG = 0x47445242 // 'BRDG'
export const NONE = -32768
export const CANOPY = 8
export const BUILT = 16
/** Of a tile's flags: its samples were made from the generated buildings (`Pack::generated` in core/src/bay/pack.rs). */
export const GENERATED = 2
export const COARSE_MARGIN_PAD = 250 // 25 m seam pad when gathering houses for a coarse tile

const POP16 = new Uint8Array(65536)
for (let i = 1; i < 65536; i++) POP16[i] = POP16[i >> 1] + (i & 1)

/** Parses an uncompressed (or brotli-compressed) coarse `BAY1` tile into writable typed arrays. */
export function readBay1Coarse(rawBytes: Uint8Array): CoarseTile {
  let buf: Buffer = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength)
  if (buf.length >= 4 && buf.readInt32LE(0) !== MAGIC_BAY1) {
    buf = brotliDecompressSync(buf)
  }
  if (buf.length < 64 || buf.readInt32LE(0) !== MAGIC_BAY1) {
    throw new Error('readBay1Coarse: invalid BAY1 magic')
  }
  const head = new Int32Array(16)
  for (let i = 0; i < 16; i++) head[i] = buf.readInt32LE(i * 4)
  const [magic, x0, z0, size, gstep, gw, gx0, gz0, tstep, tw, tx0, tz0, nb, nv, nt, flags] = head
  if (tstep <= 5 || gw < 2 || tw < 2 || nb !== 0 || nv !== 0 || nt !== 0) {
    throw new Error(`readBay1Coarse: expected coarse-only BAY1 (tstep=${tstep}, gw=${gw}, tw=${tw}, nb=${nb})`)
  }
  let off = 64
  const groundN = gw * gw
  const topN = tw * tw
  const ground = new Int16Array(groundN)
  for (let i = 0; i < groundN; i++, off += 2) ground[i] = buf.readInt16LE(off)
  const top = new Int16Array(topN)
  for (let i = 0; i < topN; i++, off += 2) top[i] = buf.readInt16LE(off)
  const cls = new Uint8Array(buf.subarray(off, off + topN))
  off += topN
  const tint = new Uint8Array(buf.subarray(off, off + topN))
  off += topN
  const hasWalls = (flags & 1) !== 0
  const walls = new Uint16Array(topN)
  if (hasWalls) {
    for (let i = 0; i < topN; i++, off += 2) walls[i] = buf.readUInt16LE(off)
  }
  const tail = off < buf.length ? Buffer.from(buf.subarray(off)) : Buffer.alloc(0)
  return {
    magic, x0, z0, size, gstep, gw, gx0, gz0, tstep, tw, tx0, tz0, nb, nv, nt,
    flags: flags | 1,
    ground, top, cls, tint, walls, tail,
  }
}

/** Encodes a coarse `BAY1` tile back into its exact binary wire format (`flags |= 1` for walls). */
export function writeBay1Coarse(tile: Omit<CoarseTile, 'magic' | 'nb' | 'nv' | 'nt' | 'tail'> & { tail?: Buffer }) {
  const groundBytes = tile.ground.length * 2
  const topN = tile.top.length
  const total = 64 + groundBytes + topN * 2 + topN + topN + topN * 2 + (tile.tail?.length ?? 0)
  const out = Buffer.allocUnsafe(total)
  const head = [
    MAGIC_BAY1, tile.x0, tile.z0, tile.size, tile.gstep, tile.gw, tile.gx0, tile.gz0,
    tile.tstep, tile.tw, tile.tx0, tile.tz0, 0, 0, 0, tile.flags | 1,
  ]
  for (let i = 0; i < 16; i++) out.writeInt32LE(head[i], i * 4)
  let off = 64
  for (let i = 0; i < tile.ground.length; i++, off += 2) out.writeInt16LE(tile.ground[i], off)
  for (let i = 0; i < topN; i++, off += 2) out.writeInt16LE(tile.top[i], off)
  out.set(tile.cls, off); off += topN
  out.set(tile.tint, off); off += topN
  for (let i = 0; i < topN; i++, off += 2) out.writeUInt16LE(tile.walls[i], off)
  if (tile.tail?.length) tile.tail.copy(out, off)
  return out
}

/** Marks a tile whose samples were made from generated buildings. Whether that changed it. */
function tellGenerated(tile: Pick<CoarseTile, 'flags'>, made: boolean) {
  if (!made || tile.flags & GENERATED) return false
  tile.flags |= GENERATED
  return true
}

/** Bilinear ground height in decimetres at world `(wx, wz)`, matching `Pack::ground`. */
export function groundAt(tile: Pick<CoarseTile, 'gx0' | 'gz0' | 'gstep' | 'gw' | 'ground'>, wx: number, wz: number) {
  const { gx0, gz0, gstep, gw, ground } = tile
  const fx = Math.max(0, Math.min(gw - 1.0001, (wx - gx0) / gstep))
  const fz = Math.max(0, Math.min(gw - 1.0001, (wz - gz0) / gstep))
  const i = Math.floor(fx), j = Math.floor(fz)
  const u = fx - i, v = fz - j
  const r0 = j * gw + i, r1 = r0 + gw
  const a = ground[r0], b = ground[r0 + 1], c = ground[r1], d = ground[r1 + 1]
  const top = a + (b - a) * u
  const bot = c + (d - c) * u
  return Math.round(top + (bot - top) * v)
}

/** Parses surveyed bridge segments from `bay/bridges.bin` (`BRDG` v1) into flat `[ax, az, bx, bz, halfW]` records. */
export function loadBridgeSegments(bridgesPath: string | null): BridgeSegment[] {
  if (!bridgesPath || !existsSync(bridgesPath)) return []
  const buf = readFileSync(bridgesPath)
  if (buf.length < 20 || buf.readInt32LE(0) !== MAGIC_BRDG || buf.readInt32LE(4) !== 1) return []
  const nSpans = buf.readInt32LE(8)
  let off = 20
  const segs: BridgeSegment[] = []
  for (let s = 0; s < nSpans; s++) {
    if (off + 8 > buf.length) break
    const m = buf.readUInt16LE(off + 4)
    off += 8
    if (m < 2 || off + 16 + (m - 1) * 10 > buf.length) break
    let x = buf.readInt32LE(off)
    let z = buf.readInt32LE(off + 4)
    let hl = buf[off + 12], hr = buf[off + 13]
    off += 16
    for (let k = 1; k < m; k++) {
      const dx = buf.readInt16LE(off)
      const dz = buf.readInt16LE(off + 2)
      const hl2 = buf[off + 6], hr2 = buf[off + 7]
      off += 10
      const nx = x + dx, nz = z + dz
      const r = Math.max(hl, hr, hl2, hr2) + 12
      segs.push([x, z, nx, nz, r])
      x = nx; z = nz; hl = hl2; hr = hr2
    }
  }
  return segs
}

/** Builds a fast per-tile predicate checking whether a cell centred at `(cx, cz)` belongs to a landmark or bridge. */
export function makeProtectionPredicate({ tx0, tz0, span, half, authoredLandmarks = [], protectedSpecials = [], bridgeSegments = [] }: KeptPlaces & Pick<CoarseTile, 'tx0' | 'tz0'> & { /** The tile's side. */ span: number; /** Half a square's. */ half: number }): (cx: number, cz: number) => boolean {
  const x0 = tx0 - half, z0 = tz0 - half, x1 = tx0 + span + half, z1 = tz0 + span + half
  const localHeroes = authoredLandmarks.filter((h) =>
    !(h.box[2] < x0 - 20 || h.box[0] > x1 + 20 || h.box[3] < z0 - 20 || h.box[1] > z1 + 20))
  const localSpecials = protectedSpecials.filter((s) =>
    !(s.box[2] < x0 - 20 || s.box[0] > x1 + 20 || s.box[3] < z0 - 20 || s.box[1] > z1 + 20))
  const localBridges = bridgeSegments.filter(([ax, az, bx, bz, r]) =>
    Math.max(ax, bx) + r >= x0 && Math.min(ax, bx) - r <= x1 && Math.max(az, bz) + r >= z0 && Math.min(az, bz) - r <= z1)

  if (!localHeroes.length && !localSpecials.length && !localBridges.length) return () => false

  const padM = Math.max(0.5, half * 0.05)
  return (cx: number, cz: number) => {
    for (let i = 0; i < localHeroes.length; i++) {
      const h = localHeroes[i]
      if (cx + half < h.box[0] || cx - half > h.box[2] || cz + half < h.box[1] || cz - half > h.box[3]) continue
      if (h.at && h.reach) {
        const dx = cx - h.at[0], dz = cz - h.at[1]
        const u = (dx * h.cos + dz * h.sin) * 0.1
        const w = (dz * h.cos - dx * h.sin) * 0.1
        if (u >= h.reach[0] - padM && u <= h.reach[3] + padM && w >= h.reach[2] - padM && w <= h.reach[5] + padM) {
          return true
        }
      } else {
        return true
      }
    }
    for (let i = 0; i < localSpecials.length; i++) {
      const b = localSpecials[i].box
      if (cx + half >= b[0] && cx - half <= b[2] && cz + half >= b[1] && cz - half <= b[3]) return true
    }
    for (let i = 0; i < localBridges.length; i++) {
      const [ax, az, bx, bz, r] = localBridges[i]
      const rr = r + half
      if (cx < Math.min(ax, bx) - rr || cx > Math.max(ax, bx) + rr || cz < Math.min(az, bz) - rr || cz > Math.max(az, bz) + rr) continue
      const dx = bx - ax, dz = bz - az
      const len2 = dx * dx + dz * dz
      let t = len2 > 1e-4 ? ((cx - ax) * dx + (cz - az) * dz) / len2 : 0
      if (t < 0) t = 0; else if (t > 1) t = 1
      const px = ax + dx * t - cx, pz = az + dz * t - cz
      if (px * px + pz * pz <= rr * rr) return true
    }
    return false
  }
}

/** Builds a fast predicate checking whether `(cx, cz)` lies inside the surveyed city region to purge unreplaced blocks. */
export function makePurgePredicate(purgeConfig: PurgeConfig | null | undefined): (cx: number, cz: number) => boolean {
  if (!purgeConfig || purgeConfig.mode === 'all') return () => true
  if (purgeConfig.mode === 'none') return () => false
  const farSet = purgeConfig.farGroundSet ?? null
  const l0Set = purgeConfig.houseL0Set ?? null
  return (cx: number, cz: number) => {
    if (farSet && farSet.has(`${Math.floor(cx / 5000)}_${Math.floor(cz / 5000)}`)) return true
    if (l0Set && l0Set.has(`${Math.floor(cx / 2500)}_${Math.floor(cz / 2500)}`)) return true
    return false
  }
}

/**
 * Processes one coarse tile (`tiles/1` or direct `tiles/2` fallback) directly from generated houses loaded into
 * `core.wasm`. Writes the updated `.bay` file to `outDir` when changed (or returns its buffer when `outDir` is null).
 */
export function processDirectCoarseTile({
  core, wrl, pack, level, tk, rec, houseIndices, releaseDir, outDir, step = 8,
  authoredLandmarks = [], protectedSpecials = [], bridgeSegments = [], purgeConfig = null,
}: CoarseTileJob): CoarseTileResult {
  const t0 = performance.now()
  const raw = readFileSync(join(releaseDir, rec.path))
  const tile = readBay1Coarse(raw)
  const { tw, tstep, tx0, tz0, top, cls, tint, walls } = tile
  const nCells = tw * tw
  const span = tw * tstep
  const half = tstep * 0.5

  const occMask = new Uint16Array(nCells)
  const winCov = new Uint8Array(nCells)
  const winTop = new Int16Array(nCells).fill(NONE)
  const winWall = new Uint16Array(nCells)
  const winTint = new Uint8Array(nCells)
  const winIdx = new Int32Array(nCells).fill(0x7fffffff)

  let housesBaked = 0
  if (houseIndices.length) {
    const sub = buildSubsetHse(pack, houseIndices)
    give(core, Buffer.concat([wrl, sub]), core.world_rules_load, `coarse L${level} ${tk}`)
    const subStep = tstep / 4
    const subOff = subStep * 0.5
    for (let k = 0; k < houseIndices.length; k++) {
      const origIndex = houseIndices[k]
      const sort = core.whole_house(k, 0)
      const x = core.whole_house(k, 1), y = core.whole_house(k, 2), z = core.whole_house(k, 3), turn = core.whole_house(k, 4)
      if (!Number.isFinite(sort)) throw new Error(`core did not register house ${origIndex} in coarse L${level} ${tk}`)
      const reach = [0, 1, 2, 3, 4, 5].map((w) => core.hero_reach(sort, w))
      const cos = Math.cos(turn), sin = Math.sin(turn)
      const h = extractHouseCoarse(core, { origIndex, sort, x, y, z, cos, sin, reach, styleByte: pack.styles[origIndex] }, step)
      if (!h) continue
      housesBaked++

      let wx0 = Infinity, wx1 = -Infinity, wz0 = Infinity, wz1 = -Infinity
      for (const lu of [h.low[0], h.low[0] + h.nu * h.s]) {
        for (const lw of [h.low[2], h.low[2] + h.nw * h.s]) {
          const wx = x + (lu * cos - lw * sin) * 10
          const wz = z + (lu * sin + lw * cos) * 10
          if (wx < wx0) wx0 = wx; if (wx > wx1) wx1 = wx
          if (wz < wz0) wz0 = wz; if (wz > wz1) wz1 = wz
        }
      }
      const i0 = Math.max(0, Math.floor((wx0 - tx0) / tstep))
      const i1 = Math.min(tw - 1, Math.floor((wx1 - tx0) / tstep))
      const j0 = Math.max(0, Math.floor((wz0 - tz0) / tstep))
      const j1 = Math.min(tw - 1, Math.floor((wz1 - tz0) / tstep))
      if (i0 > i1 || j0 > j1) continue

      const invS = 1 / h.s
      const uOrigin = h.low[0], wOrigin = h.low[2]
      const dluX = cos * 0.1 * subStep, dlwX = -sin * 0.1 * subStep
      const dluZ = sin * 0.1 * subStep, dlwZ = cos * 0.1 * subStep
      const { nu, nw, topArr, wallKind, roofTint } = h

      for (let j = j0; j <= j1; j++) {
        const cellZ0 = tz0 + j * tstep + subOff
        const rowBase = j * tw
        for (let i = i0; i <= i1; i++) {
          const cellX0 = tx0 + i * tstep + subOff
          const dx0 = cellX0 - x, dz0 = cellZ0 - z
          let rowU = (dx0 * cos + dz0 * sin) * 0.1
          let rowW = (dz0 * cos - dx0 * sin) * 0.1
          let localMask = 0
          let cov = 0
          let sumTop = 0
          for (let sz = 0; sz < 4; sz++) {
            let lu = rowU, lw = rowW
            for (let sx = 0; sx < 4; sx++) {
              const hi = Math.floor((lu - uOrigin) * invS)
              const hj = Math.floor((lw - wOrigin) * invS)
              if (hi >= 0 && hi < nu && hj >= 0 && hj < nw) {
                const t = topArr[hj * nu + hi]
                if (t !== NONE) {
                  localMask |= 1 << ((sz << 2) | sx)
                  cov++
                  sumTop += t
                }
              }
              lu += dluX
              lw += dlwX
            }
            rowU += dluZ
            rowW += dlwZ
          }
          if (!cov) continue
          const cellTop = Math.round(sumTop / cov)
          const idx = rowBase + i
          occMask[idx] |= localMask
          const prevCov = winCov[idx]
          if (
            cov > prevCov
            || (cov === prevCov && (cellTop > winTop[idx] || (cellTop === winTop[idx] && origIndex < winIdx[idx])))
          ) {
            winCov[idx] = cov
            winTop[idx] = cellTop
            winWall[idx] = wallKind
            winTint[idx] = roofTint
            winIdx[idx] = origIndex
          }
        }
      }
    }
  }

  const isProtected = makeProtectionPredicate({ tx0, tz0, span, half, authoredLandmarks, protectedSpecials, bridgeSegments })
  const inPurge = makePurgePredicate(purgeConfig)

  let tileChanged = false
  let builtCells = 0, clearedCells = 0, keptProtected = 0, glassCells = 0
  for (let j = 0; j < tw; j++) {
    const cz = tz0 + j * tstep + half
    const rowBase = j * tw
    for (let i = 0; i < tw; i++) {
      const idx = rowBase + i
      const cx = tx0 + i * tstep + half
      if (isProtected(cx, cz)) {
        if ((cls[idx] & BUILT) !== 0) keptProtected++
        continue
      }
      const totalCov = POP16[occMask[idx]]
      const wasBuilt = (cls[idx] & BUILT) !== 0
      const wasCanopy = (cls[idx] & CANOPY) !== 0 && !wasBuilt
      if (totalCov >= 7 && (!wasCanopy || totalCov >= 9)) {
        const g = groundAt(tile, cx, cz)
        const nextTop = Math.max(-32767, Math.min(32767, winTop[idx]))
        if (nextTop > g) {
          const nextCls = (cls[idx] & 7) | BUILT
          const nextTint = winTint[idx]
          const nextWall = winWall[idx]
          if (top[idx] !== nextTop || cls[idx] !== nextCls || tint[idx] !== nextTint || walls[idx] !== nextWall) {
            top[idx] = nextTop
            cls[idx] = nextCls
            tint[idx] = nextTint
            walls[idx] = nextWall
            tileChanged = true
          }
          builtCells++
          if ((nextWall & 15) === 11) glassCells++
          continue
        }
      }
      if (wasBuilt && inPurge(cx, cz)) {
        top[idx] = NONE
        cls[idx] = cls[idx] & ~BUILT
        walls[idx] = 0
        tileChanged = true
        clearedCells++
      }
    }
  }

  tileChanged = tellGenerated(tile, housesBaked > 0) || tileChanged
  let outBytes: Buffer<ArrayBuffer> | null = null
  let nextRec = rec
  if (tileChanged) {
    const encoded = writeBay1Coarse(tile)
    if (outDir) {
      const dest = join(outDir, rec.path)
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, encoded)
    } else {
      outBytes = encoded
    }
    nextRec = { path: rec.path, bytes: encoded.length, sha256: sha(encoded) }
  }

  return {
    level,
    tk,
    tileChanged,
    nextRec,
    outBytes,
    oldBytes: raw.length,
    newBytes: nextRec.bytes,
    housesBaked,
    builtCells,
    clearedCells,
    keptProtected,
    glassCells,
    ms: Number((performance.now() - t0).toFixed(1)),
  }
}

/**
 * Coarsens one `tiles/2` (`tstep = 160`, 16 m) tile directly from its covering baked `tiles/1` (`tstep = 20`, 2 m)
 * tiles. Each 16 m cell aggregates its exact `8 x 8 = 64` 2 m cells, choosing the dominant `(wall, tint)` covering
 * most of the cell, keeping protected landmark/bridge/tree/ground cells untouched, and clearing unreplaced surveyed
 * `BUILT` cells inside the purge region.
 */
export function coarsenL2TileFromL1({
  tk, rec, releaseDir, outDir, l1TilesMap, l1FilesMap,
  authoredLandmarks = [], protectedSpecials = [], bridgeSegments = [], purgeConfig = null,
}: CoarsenJob): CoarseTileResult | null {
  const t0 = performance.now()
  const raw = readFileSync(join(releaseDir, rec.path))
  const tile = readBay1Coarse(raw)
  const { tw, tstep, tx0, tz0, top, cls, tint, walls } = tile
  if (tstep % 20 !== 0) {
    throw new Error(`coarsenL2TileFromL1: unexpected L2 tstep ${tstep}`)
  }
  const ratio = tstep / 20 // 8 for standard L2 (160 / 20)
  const totalSub = ratio * ratio // 64
  const span = tw * tstep
  const half = tstep * 0.5

  // Load all covering L1 tiles (baked from `outDir` / `l1FilesMap` when changed, else from `releaseDir`).
  const l1x0 = Math.floor(tx0 / 10000), l1x1 = Math.floor((tx0 + span - 1) / 10000)
  const l1z0 = Math.floor(tz0 / 10000), l1z1 = Math.floor((tz0 + span - 1) / 10000)
  const l1Cache = new Map<string, CoarseTile>()
  for (let lz = l1z0; lz <= l1z1; lz++) {
    for (let lx = l1x0; lx <= l1x1; lx++) {
      const k = `${lx}_${lz}`
      const l1Rec = l1TilesMap?.[k]
      if (!l1Rec) continue
      let bytes = l1FilesMap?.get(l1Rec.path) ?? null
      if (!bytes && outDir) {
        const pOut = join(outDir, l1Rec.path)
        if (existsSync(pOut)) bytes = readFileSync(pOut)
      }
      if (!bytes) {
        const pRel = join(releaseDir, l1Rec.path)
        if (existsSync(pRel)) bytes = readFileSync(pRel)
      }
      if (bytes) l1Cache.set(k, readBay1Coarse(bytes))
    }
  }
  if (!l1Cache.size) return null

  const isProtected = makeProtectionPredicate({ tx0, tz0, span, half, authoredLandmarks, protectedSpecials, bridgeSegments })
  const inPurge = makePurgePredicate(purgeConfig)
  const minBuilt = Math.ceil(totalSub * 0.4) // 26 / 64 (matches earth.py >= 0.4)
  const minTallBuilt = Math.ceil(totalSub * 0.25) // 16 / 64 for tall buildings (>= 24 m)

  let tileChanged = false
  let builtCells = 0, clearedCells = 0, keptProtected = 0, glassCells = 0

  // Reusable per-cell scratch arrays for grouping the 64 sub-cells by `(wall << 8) | tint`.
  const groupKeys = new Int32Array(totalSub)
  const groupCounts = new Uint8Array(totalSub)
  const groupMaxTop = new Int16Array(totalSub)
  const subKey = new Int32Array(totalSub)
  const subTop = new Int16Array(totalSub)
  const winTops = new Int16Array(totalSub)

  for (let j = 0; j < tw; j++) {
    const cz = tz0 + j * tstep + half
    const cellZ0 = tz0 + j * tstep
    const rowBase = j * tw
    for (let i = 0; i < tw; i++) {
      const idx = rowBase + i
      const cx = tx0 + i * tstep + half
      const cellX0 = tx0 + i * tstep
      if (isProtected(cx, cz)) {
        if ((cls[idx] & BUILT) !== 0) keptProtected++
        continue
      }
      if (!inPurge(cx, cz)) continue

      let coveredL1 = 0
      let builtN = 0
      let nGroups = 0
      let maxBuiltTop = NONE
      for (let sz = 0; sz < ratio; sz++) {
        const wz = cellZ0 + sz * 20 + 10
        const lz = Math.floor(wz / 10000)
        for (let sx = 0; sx < ratio; sx++) {
          const wx = cellX0 + sx * 20 + 10
          const lx = Math.floor(wx / 10000)
          const src = l1Cache.get(`${lx}_${lz}`)
          if (!src) continue
          const si = Math.floor((wx - src.tx0) / src.tstep)
          const sj = Math.floor((wz - src.tz0) / src.tstep)
          if (si < 0 || si >= src.tw || sj < 0 || sj >= src.tw) continue
          coveredL1++
          const sk = sj * src.tw + si
          if ((src.cls[sk] & BUILT) === 0 || src.top[sk] === NONE) continue
          const st = src.top[sk]
          const key = (src.walls[sk] << 8) | src.tint[sk]
          subKey[builtN] = key
          subTop[builtN] = st
          builtN++
          if (st > maxBuiltTop) maxBuiltTop = st
          let gIdx = -1
          for (let g = 0; g < nGroups; g++) {
            if (groupKeys[g] === key) { gIdx = g; break }
          }
          if (gIdx < 0) {
            groupKeys[nGroups] = key
            groupCounts[nGroups] = 1
            groupMaxTop[nGroups] = st
            nGroups++
          } else {
            groupCounts[gIdx]++
            if (st > groupMaxTop[gIdx]) groupMaxTop[gIdx] = st
          }
        }
      }
      if (coveredL1 < Math.ceil(totalSub * 0.5)) continue

      const wasBuilt = (cls[idx] & BUILT) !== 0
      const wasCanopy = (cls[idx] & CANOPY) !== 0 && !wasBuilt
      const g = groundAt(tile, cx, cz)
      const isTall = maxBuiltTop - g >= 240
      const needBuilt = isTall ? minTallBuilt : minBuilt

      if (builtN >= needBuilt && (!wasCanopy || builtN >= Math.ceil(totalSub * 0.5))) {
        let bestG = 0
        for (let u = 1; u < nGroups; u++) {
          if (
            groupCounts[u] > groupCounts[bestG]
            || (groupCounts[u] === groupCounts[bestG] && (
              groupMaxTop[u] > groupMaxTop[bestG]
              || (groupMaxTop[u] === groupMaxTop[bestG] && groupKeys[u] < groupKeys[bestG])
            ))
          ) {
            bestG = u
          }
        }
        const winKey = groupKeys[bestG]
        const nextWall = (winKey >>> 8) & 0xffff
        const nextTint = winKey & 255
        let wtCount = 0
        for (let b = 0; b < builtN; b++) {
          if (subKey[b] === winKey) winTops[wtCount++] = subTop[b]
        }
        // Upper-quartile height of the winning building's sub-cells (matches earth.py rank = k*k // 4).
        const slice = winTops.subarray(0, wtCount)
        slice.sort()
        const nextTop = slice[Math.min(wtCount - 1, Math.floor(wtCount * 0.75))]
        if (nextTop > g) {
          const nextCls = (cls[idx] & 7) | BUILT
          if (top[idx] !== nextTop || cls[idx] !== nextCls || tint[idx] !== nextTint || walls[idx] !== nextWall) {
            top[idx] = nextTop
            cls[idx] = nextCls
            tint[idx] = nextTint
            walls[idx] = nextWall
            tileChanged = true
          }
          builtCells++
          if ((nextWall & 15) === 11) glassCells++
          continue
        }
      }
      if (wasBuilt) {
        top[idx] = NONE
        cls[idx] = cls[idx] & ~BUILT
        walls[idx] = 0
        tileChanged = true
        clearedCells++
      }
    }
  }

  tileChanged = tellGenerated(tile, [...l1Cache.values()].some((src) => src.flags & GENERATED)) || tileChanged
  let outBytes: Buffer<ArrayBuffer> | null = null
  let nextRec = rec
  if (tileChanged) {
    const encoded = writeBay1Coarse(tile)
    if (outDir) {
      const dest = join(outDir, rec.path)
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, encoded)
    } else {
      outBytes = encoded
    }
    nextRec = { path: rec.path, bytes: encoded.length, sha256: sha(encoded) }
  }

  return {
    level: 2,
    tk,
    tileChanged,
    nextRec,
    outBytes,
    oldBytes: raw.length,
    newBytes: nextRec.bytes,
    housesBaked: 0,
    builtCells,
    clearedCells,
    keptProtected,
    glassCells,
    ms: Number((performance.now() - t0).toFixed(1)),
  }
}
