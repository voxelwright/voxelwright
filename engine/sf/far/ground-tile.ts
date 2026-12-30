// Per-tile far-face baking for SF ground, streets, pavements, lawns, piers, retaining walls,
// elevated bridges/viaducts (decks, parapets, piers), and tunnel portals (#2838).
// Samples the game's own core cells over each 500 m tile's level-0 `BAY1` packs (with a 1-pack
// halo for seamless kerbs, ground heights, and inter-tile risers), greedy-merges faces by kind,
// and writes `layer: 'ground-own'` (`farWhole() === 6`) into FAR1 bands by face size.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { brotliDecompressSync } from 'node:zlib'
import { place } from '../../page/bay.ts'
import type { Landmark } from '../../page/bay/context.ts'
import type { CoreExports } from '../../page/core-abi.d.ts'
import { give } from '../houses.ts'
import { loadLandmarksInto } from '../landmarks.mjs'
import type { Box, TileList } from '../place-rules.ts'
import { BANDS, SIZE, extent, sizeOf, wayOf, type FarFrame } from './codec.ts'
import { kindRgb, mergeHouseFaces2D, type BakedSection, type RankedFace } from './houses-tile.ts'

/** Whether a place of the world, cells, is one of some. */
export type PlaceTest = (mx: number, mz: number) => boolean

/** What a length of a bridge and a pier have both: the reach round the line or the point, squared too, the wider one for clearing old faces, and its low and high. */
interface BridgeBody { r: number; r2: number; rMask2: number; y0: number; y1: number }
interface BridgeSpan extends BridgeBody { pier: false; ax: number; az: number; bx: number; bz: number }
interface BridgePier extends BridgeBody { pier: true; x: number; z: number }
export type BridgeItem = BridgeSpan | BridgePier
/** The box round a tunnel and its approaches, cells. */
export interface TunnelBox { x0: number; x1: number; y0: number; y1: number; z0: number; z1: number }
/** What the city's own surveys gave a core, and what a tile is baked by of them. A list is by far tile. */
export interface GroundSurveys {
  bayDir: string | null
  hasKerbs: boolean
  hasBridges: boolean
  hasTunnels: boolean
  hasLandmarks: boolean
  bridgesByTile: Map<string, BridgeItem[]> | null
  tunnelsByTile: Map<string, TunnelBox[]> | null
  makeBridgeMask(tk: string): PlaceTest
}

/** What a level 0 pack was loaded with, which is what drops it again. */
export type LoadedPack = [gx0: number, gz0: number, gstep: number]
/** A quarter of a far tile's surface classes, from its level 0 pack. */
interface QuadCanopy { tstep: number; tw: number; tx0: number; tz0: number; cl: Uint8Array }
/** The level 0 packs round a far tile, while a core holds them. A quarter of the tile is covered where its own pack is there. */
export interface TileRing {
  loaded: LoadedPack[]
  loadedKeys: Set<string>
  hasQuad: boolean[]
  coveredQuads: number
  allQuadsCovered: boolean
  inCoveredQuad: PlaceTest
  hasL0Canopy: PlaceTest
}

/** The ground and bridges of a tile as far sections, and what of the old ground they replace. */
export interface GroundBake {
  sectionsByBand: BakedSection[][]
  facesByBand: number[]
  groundFaces: number[]
  bridgeFaces: number[]
  coveredQuads: number
  allQuadsCovered: boolean
  inCoveredQuad: PlaceTest
  hasL0Canopy: PlaceTest
  onBridge: PlaceTest
}

/** FAR1 layer name mapped to `b.whole = 6` in `engine/page/far.ts`. */
export const GROUND_LAYER = 'ground-own'
/** Horizontal ground grid step in 10 cm cells (1.6 m), globally aligned so adjacent tiles share exact edges. */
export const GROUND_CELL = 16
/** Vertical ground quantization in 10 cm cells (0.8 m), matching `core.wasm` LOD-3 (`size = 8`) ground tops. */
export const GROUND_YQ = 8
/** 3D grid step in 10 cm cells (0.8 m = LOD 3) for elevated bridges, viaducts, parapets, piers, and tunnel portals. */
export const BRIDGE_CELL = 8
/** Sea datum in 10 cm cells (1.0 m); open-water columns at or below this are left to `far.ts` `fsHorizon`. */
export const SEA_LEVEL = 10

/** Material & shading tags packed into the top byte (`w3 >>> 24`) of `ground-own` (`b.whole == 6`) faces. */
export const GROUND_STYLE_CONCRETE = 0
export const GROUND_STYLE_ASPHALT = 1
export const GROUND_STYLE_GRASS = 2
export const GROUND_STYLE_WATER = 3
export const GROUND_STYLE_RISER = 4
export const GROUND_STYLE_ASPHALT_RISER = 5

const EARTH = 1
const ROCK = 2
const GRASS = 3
const SAND = 4
const WATER = 5
const ASPHALT = 6
const CONCRETE = 7
const STEEL = 10

const MEASURED_ASPHALT_CI = 10 // grey(9)
const GRASS_CI = 81 // colour(6, 5)
const INLAND_WATER_CI = 151 // colour(13, 5)

const L0_SIZE = 2500
const UNCOVERED = -32767
const SEA_EMPTY = -32768
/** Steepness threshold (10 cm cells = 1.6 m): risers above this keep true vertical normals (retaining walls, seawalls). */
const SHALLOW_RISER_MAX = 16
/** Inset (10 cm cells = 2.0 m) inside solid building footprints where hidden ground colour unifies for harder merging. */
const BUILDING_INTERIOR_INSET = 20

const packFaceWord = (r: number, g: number, b: number, style = 0) => (((style & 255) << 24) | ((r & 255) << 16) | ((g & 255) << 8) | (b & 255)) >>> 0

/** Resolves the sibling `bay/` directory holding `kerbs.bin`, `bridges.bin`, `tunnels.bin`, etc. for a release dir. */
export function resolveBayDir(releaseDir: string) {
  if (!releaseDir) return null
  const candidates = [
    join(releaseDir, '../../../bay'),
    join(releaseDir, '../../bay'),
    join(releaseDir, '../bay'),
    join(releaseDir, 'bay'),
  ]
  for (const dir of candidates) {
    if (existsSync(join(dir, 'bridges.bin')) || existsSync(join(dir, 'kerbs.bin'))) return dir
  }
  return null
}

/** Parses `bay/bridges.bin` (`BRDG`) into per-tile span segments and piers for both extraction and cleanup masks. */
function parseBridgesBin(buf: Buffer) {
  if (!buf || buf.length < 20 || buf.subarray(0, 4).toString('latin1') !== 'BRDG') return null
  const nSpans = buf.readInt32LE(8)
  const nPiers = buf.readInt32LE(16)
  let off = 20
  const byTile = new Map<string, BridgeItem[]>()
  const addItem = (x0: number, x1: number, z0: number, z1: number, item: BridgeItem) => {
    const tx0 = Math.floor(x0 / SIZE), tx1 = Math.floor(x1 / SIZE)
    const tz0 = Math.floor(z0 / SIZE), tz1 = Math.floor(z1 / SIZE)
    for (let tx = tx0; tx <= tx1; tx++) {
      for (let tz = tz0; tz <= tz1; tz++) {
        const tk = `${tx}_${tz}`
        let arr = byTile.get(tk)
        if (!arr) byTile.set(tk, (arr = []))
        arr.push(item)
      }
    }
  }
  for (let s = 0; s < nSpans; s++) {
    const thick = buf[off + 2]
    const m = buf.readUInt16LE(off + 4)
    off += 8
    let cx = buf.readInt32LE(off)
    let cz = buf.readInt32LE(off + 4)
    let cy4 = buf.readInt32LE(off + 8)
    let hl0 = buf[off + 12], hr0 = buf[off + 13]
    off += 16
    for (let v = 1; v < m; v++) {
      const nx = cx + buf.readInt16LE(off)
      const nz = cz + buf.readInt16LE(off + 2)
      const ny4 = cy4 + buf.readInt16LE(off + 4)
      const hl1 = buf[off + 6], hr1 = buf[off + 7]
      off += 10
      const cy = Math.floor(cy4 / 4), ny = Math.floor(ny4 / 4)
      const r = Math.max(hl0, hr0, hl1, hr1) + 12
      const rMask = r + 60
      const item: BridgeSpan = {
        pier: false,
        ax: cx, az: cz, bx: nx, bz: nz,
        r, r2: r * r, rMask2: rMask * rMask,
        y0: Math.min(cy, ny) - thick - 24,
        y1: Math.max(cy, ny) + 24,
      }
      addItem(Math.min(cx, nx) - rMask, Math.max(cx, nx) + rMask, Math.min(cz, nz) - rMask, Math.max(cz, nz) + rMask, item)
      cx = nx; cz = nz; cy4 = ny4; hl0 = hl1; hr0 = hr1
    }
  }
  for (let p = 0; p < nPiers; p++) {
    const px = buf.readInt32LE(off)
    const pz = buf.readInt32LE(off + 4)
    const yTop = buf.readInt16LE(off + 8)
    const yBot = buf.readInt16LE(off + 10)
    const rad = buf[off + 12], capL = buf[off + 16], capR = buf[off + 17]
    off += 20
    const r = Math.max(rad, capL, capR) + 16
    const rMask = r + 60
    const item: BridgePier = {
      pier: true,
      x: px, z: pz,
      r, r2: r * r, rMask2: rMask * rMask,
      y0: Math.min(yBot, yTop) - 16,
      y1: Math.max(yBot, yTop) + 16,
    }
    addItem(px - rMask, px + rMask, pz - rMask, pz + rMask, item)
  }
  return byTile
}

/** Parses `bay/tunnels.bin` (`TUN1`) into conservative world-space AABBs per tile for portal & retaining-wall baking. */
function parseTunnelsBin(buf: Buffer) {
  if (!buf || buf.length < 16 || buf.subarray(0, 4).toString('latin1') !== 'TUN1') return null
  const count = buf.readUInt32LE(8)
  let off = 16
  const byTile = new Map<string, TunnelBox[]>()
  for (let i = 0; i < count; i++) {
    if (off + 76 > buf.length) break
    const px = buf.readInt32LE(off) + buf.readFloatLE(off + 8)
    const pz = buf.readInt32LE(off + 4) + buf.readFloatLE(off + 12)
    const ux = buf.readFloatLE(off + 16), uz = buf.readFloatLE(off + 20)
    const vx = buf.readFloatLE(off + 24), vz = buf.readFloatLE(off + 28)
    const len = buf.readFloatLE(off + 32)
    const crown = buf.readInt32LE(off + 36)
    const entryH = buf.readInt32LE(off + 40), exitH = buf.readInt32LE(off + 44)
    const appEntry = buf.readFloatLE(off + 64), appExit = buf.readFloatLE(off + 68)
    const kn = buf.readUInt32LE(off + 72)
    off += 76
    let minY = Infinity, maxY = -Infinity
    for (let k = 0; k < kn; k++) {
      const ky = buf.readFloatLE(off + 4)
      if (ky < minY) minY = ky
      if (ky > maxY) maxY = ky
      off += 12
    }
    if (!Number.isFinite(minY)) { minY = 0; maxY = 800 }
    const y0 = Math.floor(minY) - 24
    const y1 = Math.ceil(maxY) + Math.max(crown, entryH, exitH) + 32
    const dLo = -(appEntry + 16), dHi = len + appExit + 16
    const wLo = -132, wHi = 148
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity
    for (const d of [dLo, dHi]) {
      for (const w of [wLo, wHi]) {
        const x = px + d * ux + w * vx
        const z = pz + d * uz + w * vz
        if (x < x0) x0 = x; if (x > x1) x1 = x
        if (z < z0) z0 = z; if (z > z1) z1 = z
      }
    }
    const box = {
      x0: Math.floor(x0), x1: Math.ceil(x1),
      y0, y1,
      z0: Math.floor(z0), z1: Math.ceil(z1),
    }
    for (let tx = Math.floor(box.x0 / SIZE); tx <= Math.floor(box.x1 / SIZE); tx++) {
      for (let tz = Math.floor(box.z0 / SIZE); tz <= Math.floor(box.z1 / SIZE); tz++) {
        const tk = `${tx}_${tz}`
        let arr = byTile.get(tk)
        if (!arr) byTile.set(tk, (arr = []))
        arr.push(box)
      }
    }
  }
  return byTile
}

/**
 * Loads one-time city survey data (`kerbs.bin`, `bridges.bin`, `tunnels.bin`, and landscape landmark ground surfaces)
 * into a worker's `core.wasm` instance and returns parsed spatial indices for per-tile ground & bridge baking.
 * Missing optional files degrade cleanly so synthetic unit tests work without full SF assets.
 */
export function loadGroundSurveys(core: CoreExports, releaseDir: string, heroesJsonPath: string | null = null): GroundSurveys {
  const bayDir = resolveBayDir(releaseDir)
  let bridgesByTile: GroundSurveys['bridgesByTile'] = null
  let tunnelsByTile: GroundSurveys['tunnelsByTile'] = null
  let hasKerbs = false
  let hasBridges = false
  let hasTunnels = false
  let hasLandmarks = false

  if (typeof core.bay_furniture_drawn === 'function') core.bay_furniture_drawn(0)

  if (bayDir) {
    const kerbsPath = join(bayDir, 'kerbs.bin')
    if (existsSync(kerbsPath) && typeof core.bay_kerbs === 'function') {
      give(core, readFileSync(kerbsPath), core.bay_kerbs, 'kerbs.bin')
      hasKerbs = true
    }
    const bridgesPath = join(bayDir, 'bridges.bin')
    if (existsSync(bridgesPath) && typeof core.bay_bridges === 'function') {
      const bBuf = readFileSync(bridgesPath)
      give(core, bBuf, core.bay_bridges, 'bridges.bin')
      bridgesByTile = parseBridgesBin(bBuf)
      hasBridges = true
    }
    const tunnelsPath = join(bayDir, 'tunnels.bin')
    if (existsSync(tunnelsPath) && typeof core.world_tunnel_load === 'function') {
      const tBuf = readFileSync(tunnelsPath)
      give(core, tBuf, core.world_tunnel_load, 'tunnels.bin')
      tunnelsByTile = parseTunnelsBin(tBuf)
      hasTunnels = true
    }
    // Load authored landscape ground surfaces (Palace of Fine Arts lagoon, park gardens, bluffs)
    // so `ground_kind` evaluates `landmarks::surface_at_world` identically to the near cells.
    const resolvedHeroes = heroesJsonPath && existsSync(heroesJsonPath)
      ? heroesJsonPath
      : existsSync(join(bayDir, 'heroes.json')) ? join(bayDir, 'heroes.json') : null
    if (resolvedHeroes && typeof core.bay_hero === 'function') {
      try {
        const lndPath = join(bayDir, 'landmarks.bin')
        const lndBytes = existsSync(lndPath) ? readFileSync(lndPath) : undefined
        loadLandmarksInto(core, lndBytes)
        const heroes: Landmark[] = JSON.parse(readFileSync(resolvedHeroes, 'utf8')) // (this folder's own heroes.json, or the build's copy)
        for (const h of heroes) {
          if (h.only === 'night') continue
          const p = place(h.at[0], h.at[1])
          const toward = place(h.toward[0], h.toward[1])
          core.bay_hero(
            h.sort,
            Math.round(p.x),
            Math.round(p.z),
            Math.round(h.foot * 10),
            Math.round(Math.atan2(toward.z - p.z, toward.x - p.x) * 1e6),
          )
        }
        hasLandmarks = true
      } catch {
        // Optional in minimal synthetic tests without landmarks.bin
      }
    }
  }

  return {
    bayDir,
    hasKerbs,
    hasBridges,
    hasTunnels,
    hasLandmarks,
    bridgesByTile,
    tunnelsByTile,
    /** Fast per-tile predicate: is world point `(mx, mz)` within a bridge span/pier footprint? */
    makeBridgeMask(tk: string) {
      const items = bridgesByTile?.get(tk)
      if (!items?.length) return () => false
      return (mx: number, mz: number) => {
        for (let i = 0; i < items.length; i++) {
          const it = items[i]
          if (it.pier) {
            const dx = mx - it.x, dz = mz - it.z
            if (dx * dx + dz * dz <= it.rMask2) return true
          } else {
            const dx = it.bx - it.ax, dz = it.bz - it.az
            const l2 = dx * dx + dz * dz
            const t = l2 > 0 ? Math.max(0, Math.min(1, ((mx - it.ax) * dx + (mz - it.az) * dz) / l2)) : 0
            const ex = mx - (it.ax + dx * t), ez = mz - (it.az + dz * t)
            if (ex * ex + ez * ez <= it.rMask2) return true
          }
        }
        return false
      }
    },
  }
}

/**
 * Loads the 4×4 ring of level-0 `BAY1` packs (`dx = -1..2, dz = -1..2`) around 500 m tile `(tx, tz)` into `core`.
 * Records exact 2×2 interior quadrant coverage and parses the interior `cl` (canopy/surface) grids so tree cleanup
 * and ground baking share a single L0 load/drop cycle per tile.
 */
export function loadTileL0Ring(core: Pick<CoreExports, 'memory' | 'bay_room' | 'bay_load'>, releaseDir: string, tiles0: TileList | null | undefined, tx: number, tz: number): TileRing {
  const loaded: LoadedPack[] = []
  const loadedKeys = new Set<string>()
  const hasQuad = [false, false, false, false] // [dz * 2 + dx]
  const quadCanopy: (QuadCanopy | null)[] = [null, null, null, null]
  let coveredQuads = 0

  if (tiles0 && releaseDir) {
    for (let dx = -1; dx <= 2; dx++) {
      for (let dz = -1; dz <= 2; dz++) {
        const lx = tx * 2 + dx
        const lz = tz * 2 + dz
        const lk = `${lx}_${lz}`
        const rec = tiles0[lk]
        if (!rec?.path) continue
        const p = join(releaseDir, rec.path)
        if (!existsSync(p)) continue
        let raw = readFileSync(p)
        if (raw.byteLength >= 4 && raw.subarray(0, 4).toString('latin1') !== 'BAY1') {
          try { raw = brotliDecompressSync(raw) } catch { continue }
        }
        if (raw.byteLength < 64) continue
        const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
        if (dv.getInt32(0, true) !== 0x31594142) continue
        const gstep = dv.getInt32(16, true)
        const gw = dv.getInt32(20, true)
        const gx0 = dv.getInt32(24, true)
        const gz0 = dv.getInt32(28, true)
        give(core, raw, core.bay_load, lk)
        loaded.push([gx0, gz0, gstep])
        loadedKeys.add(lk)

        if (dx >= 0 && dx <= 1 && dz >= 0 && dz <= 1) {
          const qi = dz * 2 + dx
          hasQuad[qi] = true
          coveredQuads++
          const tstep = dv.getInt32(32, true)
          const tw = dv.getInt32(36, true)
          const tx0 = dv.getInt32(40, true)
          const tz0 = dv.getInt32(44, true)
          const clOff = 64 + gw * gw * 2 + tw * tw * 2
          if (tstep > 0 && tw > 0 && clOff + tw * tw <= raw.byteLength) {
            const cl = new Uint8Array(tw * tw)
            cl.set(raw.subarray(clOff, clOff + tw * tw))
            quadCanopy[qi] = { tstep, tw, tx0, tz0, cl }
          }
        }
      }
    }
  }

  const tileX0 = tx * SIZE
  const tileZ0 = tz * SIZE

  return {
    loaded,
    loadedKeys,
    hasQuad,
    coveredQuads,
    allQuadsCovered: coveredQuads === 4,
    inCoveredQuad(mx: number, mz: number) {
      if (!coveredQuads) return false
      if (coveredQuads === 4) return true
      const qx = mx >= tileX0 + L0_SIZE ? 1 : 0
      const qz = mz >= tileZ0 + L0_SIZE ? 1 : 0
      return hasQuad[qz * 2 + qx]
    },
    /** Returns true when L0 `BAY1` marks real tree canopy (`cl & 8`) at world `(mx, mz)` (within 1 m tolerance). */
    hasL0Canopy(mx: number, mz: number) {
      if (!coveredQuads) return false
      const qx = mx < tileX0 ? 0 : mx >= tileX0 + L0_SIZE ? 1 : 0
      const qz = mz < tileZ0 ? 0 : mz >= tileZ0 + L0_SIZE ? 1 : 0
      const q = quadCanopy[qz * 2 + qx]
      if (!q) return false
      const ci = Math.max(0, Math.min(q.tw - 1, Math.floor((mx - q.tx0) / q.tstep)))
      const cj = Math.max(0, Math.min(q.tw - 1, Math.floor((mz - q.tz0) / q.tstep)))
      if ((q.cl[cj * q.tw + ci] & 8) !== 0) return true
      // Check 4-connected neighbors (0.5 m) so canopy edges do not clip genuine coastal scrub.
      if (ci > 0 && (q.cl[cj * q.tw + ci - 1] & 8) !== 0) return true
      if (ci + 1 < q.tw && (q.cl[cj * q.tw + ci + 1] & 8) !== 0) return true
      if (cj > 0 && (q.cl[(cj - 1) * q.tw + ci] & 8) !== 0) return true
      if (cj + 1 < q.tw && (q.cl[(cj + 1) * q.tw + ci] & 8) !== 0) return true
      return false
    },
  }
}

/** Drops all level-0 packs loaded by `loadTileL0Ring`. */
export function dropTileL0Ring(core: Pick<CoreExports, 'bay_drop'>, ring: Pick<TileRing, 'loaded'> | null | undefined) {
  if (!ring?.loaded?.length) return
  for (let i = 0; i < ring.loaded.length; i++) {
    const [gx0, gz0, gstep] = ring.loaded[i]
    core.bay_drop(gx0, gz0, gstep)
  }
}

/**
 * Normalizes a core ground cell kind into merge-friendly surface classes while preserving the exact
 * visual tone of streets, pavements, lawns, yards, beaches, cliffs, piers, and inland ponds at 500 m.
 */
export function normalizeGroundKind(k: number) {
  const mat = k & 15
  const ci = (k >>> 8) & 255
  if (mat === ASPHALT) return ASPHALT | (MEASURED_ASPHALT_CI << 8)
  if (mat === GRASS) return GRASS | (GRASS_CI << 8)
  if (mat === WATER) return WATER | (INLAND_WATER_CI << 8)
  if (mat === SAND) return SAND
  if (mat === EARTH) return EARTH
  if (mat === ROCK) return ROCK | (ci << 8)
  if (mat === STEEL) return ASPHALT | (MEASURED_ASPHALT_CI << 8) // fine streetcar rail -> road asphalt at 500 m
  if (mat === CONCRETE) {
    if (ci === 2) return ASPHALT | (MEASURED_ASPHALT_CI << 8) // road paint/crosswalk stripe -> road asphalt at 500 m
    if (ci <= 6) return CONCRETE | (6 << 8) // light pavement / steps
    if (ci <= 8) return CONCRETE | (7 << 8) // mid concrete / yard
    if (ci <= 15) return CONCRETE | (9 << 8) // dark concrete / apron
    return CONCRETE | (7 << 8) // speckled tinted yard -> clean mid concrete
  }
  return CONCRETE | (7 << 8)
}

/** Converts a normalized ground kind into a FAR1 `w3` (`rgb | (style << 24)`) word. */
export function groundFaceWord(normKind: number, isShallowRiser = false) {
  const mat = normKind & 15
  const [r, g, b] = kindRgb(normKind)
  let style = GROUND_STYLE_CONCRETE
  if (mat === ASPHALT) style = isShallowRiser ? GROUND_STYLE_ASPHALT_RISER : GROUND_STYLE_ASPHALT
  else if (mat === GRASS) style = GROUND_STYLE_GRASS
  else if (mat === WATER) style = GROUND_STYLE_WATER
  else if (isShallowRiser) style = GROUND_STYLE_RISER
  return packFaceWord(r, g, b, style)
}

/** Packs one axis-aligned FAR1 face word tuple into `out` if coordinates fit 11/10/16-bit fields. */
function pushFarFace(out: number[], x: number, z: number, lu: number, lw: number, y0: number, y1: number, axis: number, side: number, word3: number) {
  if (x < 0 || x > 2047 || z < 0 || z > 2047) return
  if (lu <= 0 || lu > 1023 || lw <= 0 || lw > 1023) return
  if (y0 < 0 || y1 < 0 || y0 > 65535 || y1 > 65535) return
  if (axis !== 0 && y1 <= y0) return
  out.push(
    (x | (z << 11) | (lu << 22)) >>> 0,
    (y0 | (y1 << 16)) >>> 0,
    (lw | (axis << 10) | (side << 12)) >>> 0,
    word3 >>> 0,
    0,
  )
}

const pop32 = (v: number) => {
  v = v - ((v >>> 1) & 0x55555555)
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333)
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24
}
const bitHas = (lo: number, hi: number, b: number) => (b < 32 ? (lo >>> b) & 1 : (hi >>> (b - 32)) & 1) !== 0
const bitsBefore = (lo: number, hi: number, b: number) => (b < 32 ? pop32(lo & ((1 << b) - 1)) : pop32(lo) + (b === 32 ? 0 : pop32(hi & ((1 << (b - 32)) - 1))))

/** Walks every filled cell `(x, y, z, kind)` of a packed `core.make_sector` tree buffer. */
export function walkSectorTree(words: Uint32Array, visit: (lx: number, ly: number, lz: number, k: number) => void) {
  if (!words.length) return
  if (words[3] & 0x80000000) {
    const k = words[3] & 0xffff
    if (k) {
      for (let y = 0; y < 64; y++) for (let z = 0; z < 64; z++) for (let x = 0; x < 64; x++) visit(x, y, z, k)
    }
    return
  }
  const rLo = words[0], rHi = words[1], rChild = words[2] & 0xfffff
  for (let b0 = 0; b0 < 64; b0++) {
    if (!bitHas(rLo, rHi, b0)) continue
    const x0 = (b0 & 3) << 4, z0 = ((b0 >>> 2) & 3) << 4, y0 = (b0 >>> 4) << 4
    const n1 = rChild + 4 * bitsBefore(rLo, rHi, b0)
    if (words[n1 + 3] & 0x80000000) {
      const k = words[n1 + 3] & 0xffff
      if (k) {
        for (let dy = 0; dy < 16; dy++) for (let dz = 0; dz < 16; dz++) for (let dx = 0; dx < 16; dx++) visit(x0 + dx, y0 + dy, z0 + dz, k)
      }
      continue
    }
    const l1Lo = words[n1], l1Hi = words[n1 + 1], l1Child = words[n1 + 2] & 0xfffff
    for (let b1 = 0; b1 < 64; b1++) {
      if (!bitHas(l1Lo, l1Hi, b1)) continue
      const x1 = x0 | ((b1 & 3) << 2), z1 = z0 | (((b1 >>> 2) & 3) << 2), y1 = y0 | ((b1 >>> 4) << 2)
      const n2 = l1Child + 4 * bitsBefore(l1Lo, l1Hi, b1)
      if (words[n2 + 3] & 0x80000000) {
        const k = words[n2 + 3] & 0xffff
        if (k) {
          for (let dy = 0; dy < 4; dy++) for (let dz = 0; dz < 4; dz++) for (let dx = 0; dx < 4; dx++) visit(x1 + dx, y1 + dy, z1 + dz, k)
        }
        continue
      }
      const l2Lo = words[n2], l2Hi = words[n2 + 1], l2Child = words[n2 + 2] & 0xfffff
      for (let b2 = 0; b2 < 64; b2++) {
        if (!bitHas(l2Lo, l2Hi, b2)) continue
        const idx = bitsBefore(l2Lo, l2Hi, b2)
        const word = words[l2Child + (idx >>> 1)]
        const k = (idx & 1) ? (word >>> 16) : (word & 0xffff)
        if (k) visit(x1 | (b2 & 3), y1 | (b2 >>> 4), z1 | ((b2 >>> 2) & 3), k)
      }
    }
  }
}

/** Buckets raw FAR1 face tuples into Bands `[0, 1, 2]`, sorting deterministically by `(way, -size, idx)`. */
function emitBandSections(tk: string, rawList: number[], frame: FarFrame, sectionsByBand: BakedSection[][], facesByBand: number[]) {
  const count = rawList.length / 5
  if (!count) return
  const perBand: RankedFace[][] = [[], [], []]
  for (let f = 0; f < count; f++) {
    const o = f * 5
    const sz = sizeOf(extent(rawList[o], rawList[o + 1], rawList[o + 2]), frame.cell)
    const band = BANDS.findIndex((least) => sz >= least)
    perBand[band].push([f, sz, wayOf(rawList[o + 2])])
  }
  for (let band = 0; band < 3; band++) {
    const list = perBand[band]
    if (!list.length) continue
    list.sort((p, q) => p[2] - q[2] || q[1] - p[1] || p[0] - q[0])
    const sorted = new Uint32Array(list.length * 5)
    for (let k = 0; k < list.length; k++) {
      const o = list[k][0] * 5
      sorted[k * 5] = rawList[o]
      sorted[k * 5 + 1] = rawList[o + 1]
      sorted[k * 5 + 2] = rawList[o + 2]
      sorted[k * 5 + 3] = rawList[o + 3]
      sorted[k * 5 + 4] = rawList[o + 4]
    }
    facesByBand[band] += list.length
    sectionsByBand[band].push({ tileKey: tk, band, frame, words: sorted, count: list.length })
  }
}

/**
 * Bakes core ground (1.6 m heightfield, 0.8 m vertical quantization) and elevated bridges/viaducts/parapets/piers
 * + tunnel portals (0.8 m 3D LOD-3 sectors) for 500 m tile `tk` using its already-loaded L0 `BAY1` ring.
 */
export function bakeGroundForTile({ core, surveys, ring, tk, tileX0, tileZ0, houseBoxes = null }: {
  core: Pick<CoreExports, 'memory' | 'ground_at' | 'world_kind' | 'make_sector' | 'tree_words'>
  surveys: GroundSurveys | null | undefined
  ring: TileRing | null | undefined
  tk: string
  tileX0: number
  tileZ0: number
  /** The outlines of the tile's buildings: the ground under them is all one kind. */
  houseBoxes?: Box[] | null
}): GroundBake {
  const sectionsByBand: BakedSection[][] = [[], [], []]
  const groundFaces = [0, 0, 0]
  const bridgeFaces = [0, 0, 0]
  const onBridge = surveys?.makeBridgeMask?.(tk) ?? (() => false)

  if (!ring || !ring.coveredQuads) {
    return {
      sectionsByBand,
      facesByBand: [0, 0, 0],
      groundFaces,
      bridgeFaces,
      coveredQuads: 0,
      allQuadsCovered: false,
      inCoveredQuad: () => false,
      hasL0Canopy: () => false,
      onBridge,
    }
  }

  // ── 1. Ground heightfield on globally aligned 1.6 m grid with 1-cell border ring ──
  const gx0 = Math.floor(tileX0 / GROUND_CELL)
  const gx1 = Math.floor((tileX0 + SIZE) / GROUND_CELL)
  const gz0 = Math.floor(tileZ0 / GROUND_CELL)
  const gz1 = Math.floor((tileZ0 + SIZE) / GROUND_CELL)
  const nx = gx1 - gx0
  const nz = gz1 - gz0
  const stride = nx + 2
  const H = new Int16Array((nx + 2) * (nz + 2)).fill(UNCOVERED)
  const K = new Uint16Array((nx + 2) * (nz + 2))

  // Mark cells strictly inside solid building footprints (inset by 2 m) so hidden lot ground merges cleanly.
  let inBuilding: Uint8Array<ArrayBuffer> | null = null
  if (houseBoxes?.length) {
    inBuilding = new Uint8Array(nx * nz)
    for (let bi = 0; bi < houseBoxes.length; bi++) {
      const b = houseBoxes[bi]
      const bx0 = b[0] + BUILDING_INTERIOR_INSET
      const bx1 = b[2] - BUILDING_INTERIOR_INSET
      const bz0 = b[1] + BUILDING_INTERIOR_INSET
      const bz1 = b[3] - BUILDING_INTERIOR_INSET
      if (bx1 <= bx0 || bz1 <= bz0) continue
      const ix0 = Math.max(0, Math.ceil((bx0 - gx0 * GROUND_CELL) / GROUND_CELL))
      const ix1 = Math.min(nx - 1, Math.floor((bx1 - gx0 * GROUND_CELL) / GROUND_CELL))
      const iz0 = Math.max(0, Math.ceil((bz0 - gz0 * GROUND_CELL) / GROUND_CELL))
      const iz1 = Math.min(nz - 1, Math.floor((bz1 - gz0 * GROUND_CELL) / GROUND_CELL))
      for (let iz = iz0; iz <= iz1; iz++) {
        const ro = iz * nx
        for (let ix = ix0; ix <= ix1; ix++) inBuilding[ro + ix] = 1
      }
    }
  }

  let minY = 0
  let landCells = 0
  for (let iz = -1; iz <= nz; iz++) {
    const wz = (gz0 + iz) * GROUND_CELL + (GROUND_CELL >> 1)
    const row = (iz + 1) * stride
    const lz = Math.floor(wz / L0_SIZE)
    const insideZ = iz >= 0 && iz < nz
    for (let ix = -1; ix <= nx; ix++) {
      const wx = (gx0 + ix) * GROUND_CELL + (GROUND_CELL >> 1)
      const lx = Math.floor(wx / L0_SIZE)
      const inside = insideZ && ix >= 0 && ix < nx
      if (inside) {
        if (!ring.inCoveredQuad(wx, wz)) continue
      } else {
        if (!ring.loadedKeys.has(`${lx}_${lz}`)) continue
      }
      const g = core.ground_at(wx, wz)
      const k = core.world_kind(wx, g - 1, wz)
      const mat = k & 15
      // Open Bay / ocean: leave to `far.ts` `fsHorizon` analytic sea. Keep inland ponds (`g > 10 && mat === WATER`).
      if (g <= SEA_LEVEL && (mat === SAND || mat === WATER)) {
        H[row + ix + 1] = SEA_EMPTY
        continue
      }
      const qy = Math.floor((g + (GROUND_YQ >> 1)) / GROUND_YQ) * GROUND_YQ
      H[row + ix + 1] = qy
      let nk = normalizeGroundKind(k)
      if (inside && inBuilding && inBuilding[iz * nx + ix]) {
        nk = CONCRETE | (7 << 8)
      }
      K[row + ix + 1] = nk
      if (inside) {
        landCells++
        if (qy < minY) minY = qy
      }
    }
  }

  if (landCells > 0) {
    const posY = minY < 0 ? Math.floor(minY / GROUND_YQ) * GROUND_YQ : 0
    const groundRaw: number[] = []

    // Precompute top-face w3 word for interior cells
    const topWord = new Uint32Array(nx * nz)
    for (let iz = 0; iz < nz; iz++) {
      const row = (iz + 1) * stride + 1
      const to = iz * nx
      for (let ix = 0; ix < nx; ix++) {
        if (H[row + ix] > UNCOVERED) topWord[to + ix] = groundFaceWord(K[row + ix], false)
      }
    }

    // Greedy 2D merge for +Y top faces (and record cells already covered by Band-0 faces >= 4 m).
    const used = new Uint8Array(nx * nz)
    const coveredB0 = new Uint8Array(nx * nz)
    for (let iz = 0; iz < nz; iz++) {
      const hRow = (iz + 1) * stride + 1
      const uRow = iz * nx
      for (let ix = 0; ix < nx; ix++) {
        if (used[uRow + ix]) continue
        const h = H[hRow + ix]
        if (h <= UNCOVERED) continue
        const word = topWord[uRow + ix]
        let w = 1
        while (ix + w < nx && w < 1023 && !used[uRow + ix + w] && H[hRow + ix + w] === h && topWord[uRow + ix + w] === word) w++
        let d = 1
        outer: while (iz + d < nz && d < 1023) {
          const hr = (iz + d + 1) * stride + 1 + ix
          const ur = (iz + d) * nx + ix
          for (let c = 0; c < w; c++) {
            if (used[ur + c] || H[hr + c] !== h || topWord[ur + c] !== word) break outer
          }
          d++
        }
        const isBand0 = w * d * (GROUND_CELL * GROUND_CELL) >= BANDS[0] * BANDS[0] * 100
        for (let dz = 0; dz < d; dz++) {
          const ur = (iz + dz) * nx + ix
          for (let dx = 0; dx < w; dx++) {
            used[ur + dx] = 1
            if (isBand0) coveredB0[ur + dx] = 1
          }
        }
        const yTop = h - posY
        pushFarFace(groundRaw, ix, iz, w, d, yTop, yTop, 0, 1, word)
      }
    }

    // Band-0 coarse inset backing skirt (6.4 m cells, 80 cm below min sub-cell height) wherever steep hills
    // or narrow strips fall solely into Band 1, so distant hills past Band 1 reach remain 100% watertight
    // with zero z-fighting when Band 1 arrives.
    const BACK_MUL = 4
    const BACK_CELL = GROUND_CELL * BACK_MUL // 64 (6.4 m)
    const bnx = Math.floor(nx / BACK_MUL)
    const bnz = Math.floor(nz / BACK_MUL)
    const bH = new Int16Array(bnx * bnz).fill(UNCOVERED)
    const bW = new Uint32Array(bnx * bnz)
    let backCells = 0
    for (let bz = 0; bz < bnz; bz++) {
      for (let bx = 0; bx < bnx; bx++) {
        let minSubH = 32767
        let valid = 0
        let uncovered = 0
        let pickWord = 0
        for (let dz = 0; dz < BACK_MUL; dz++) {
          const iz = bz * BACK_MUL + dz
          const hRow = (iz + 1) * stride + 1
          const uRow = iz * nx
          for (let dx = 0; dx < BACK_MUL; dx++) {
            const ix = bx * BACK_MUL + dx
            const h = H[hRow + ix]
            if (h <= UNCOVERED) continue
            valid++
            if (h < minSubH) minSubH = h
            if (!coveredB0[uRow + ix]) {
              uncovered++
              if (!pickWord) pickWord = topWord[uRow + ix]
            }
          }
        }
        if (valid >= 8 && uncovered >= 4) {
          const insetH = Math.floor((minSubH - GROUND_YQ) / 16) * 16
          if (insetH >= posY) {
            bH[bz * bnx + bx] = insetH
            bW[bz * bnx + bx] = pickWord
            backCells++
          }
        }
      }
    }
    if (backCells > 0) {
      const bUsed = new Uint8Array(bnx * bnz)
      const backRaw: number[] = []
      for (let bz = 0; bz < bnz; bz++) {
        const ro = bz * bnx
        for (let bx = 0; bx < bnx; bx++) {
          if (bUsed[ro + bx]) continue
          const h = bH[ro + bx]
          if (h <= UNCOVERED) continue
          const word = bW[ro + bx]
          let w = 1
          while (bx + w < bnx && w < 1023 && !bUsed[ro + bx + w] && bH[ro + bx + w] === h && bW[ro + bx + w] === word) w++
          let d = 1
          outerB: while (bz + d < bnz && d < 1023) {
            const r2 = (bz + d) * bnx + bx
            for (let c = 0; c < w; c++) {
              if (bUsed[r2 + c] || bH[r2 + c] !== h || bW[r2 + c] !== word) break outerB
            }
            d++
          }
          for (let dz = 0; dz < d; dz++) {
            const r2 = (bz + dz) * bnx + bx
            for (let dx = 0; dx < w; dx++) bUsed[r2 + dx] = 1
          }
          const yTop = h - posY
          pushFarFace(backRaw, bx, bz, w, d, yTop, yTop, 0, 1, word)
        }
      }
      if (backRaw.length) {
        const backFrame: FarFrame = {
          layer: GROUND_LAYER,
          pos: [gx0 * GROUND_CELL, posY, gz0 * GROUND_CELL],
          cell: BACK_CELL,
          c0: [1, 0, 0],
          c2: [0, 0, 1],
          uw: [0, 0],
        }
        emitBandSections(tk, backRaw, backFrame, sectionsByBand, groundFaces)
      }
    }

    // 1D merged side risers along Z faces (axis 2, side 0 = -Z, side 1 = +Z)
    for (let iz = 0; iz < nz; iz++) {
      const row = (iz + 1) * stride + 1
      for (const side of [0, 1]) {
        const nRow = (iz + (side === 0 ? 0 : 2)) * stride + 1
        let ix = 0
        while (ix < nx) {
          const h = H[row + ix]
          if (h <= UNCOVERED) { ix++; continue }
          const nh = H[nRow + ix]
          if (nh === UNCOVERED) { ix++; continue }
          const loAbs = nh === SEA_EMPTY ? Math.min(h - GROUND_YQ, SEA_LEVEL) : nh
          if (h <= loAbs) { ix++; continue }
          const dh = h - loAbs
          const shallow = nh !== SEA_EMPTY && dh <= SHALLOW_RISER_MAX
          const word = groundFaceWord(K[row + ix], shallow)
          let w = 1
          while (ix + w < nx && w < 1023) {
            const h2 = H[row + ix + w]
            if (h2 !== h) break
            const nh2 = H[nRow + ix + w]
            if (nh2 === UNCOVERED) break
            const lo2 = nh2 === SEA_EMPTY ? Math.min(h2 - GROUND_YQ, SEA_LEVEL) : nh2
            if (lo2 !== loAbs) break
            const sh2 = nh2 !== SEA_EMPTY && (h2 - lo2) <= SHALLOW_RISER_MAX
            if (groundFaceWord(K[row + ix + w], sh2) !== word) break
            w++
          }
          const y0 = Math.max(0, loAbs - posY)
          const y1 = h - posY
          if (y1 > y0) pushFarFace(groundRaw, ix, iz, w, 1, y0, y1, 2, side, word)
          ix += w
        }
      }
    }

    // 1D merged side risers along X faces (axis 1, side 0 = -X, side 1 = +X)
    for (let ix = 0; ix < nx; ix++) {
      for (const side of [0, 1]) {
        const nxOff = side === 0 ? -1 : 1
        let iz = 0
        while (iz < nz) {
          const idx = (iz + 1) * stride + 1 + ix
          const h = H[idx]
          if (h <= UNCOVERED) { iz++; continue }
          const nh = H[idx + nxOff]
          if (nh === UNCOVERED) { iz++; continue }
          const loAbs = nh === SEA_EMPTY ? Math.min(h - GROUND_YQ, SEA_LEVEL) : nh
          if (h <= loAbs) { iz++; continue }
          const dh = h - loAbs
          const shallow = nh !== SEA_EMPTY && dh <= SHALLOW_RISER_MAX
          const word = groundFaceWord(K[idx], shallow)
          let w = 1
          while (iz + w < nz && w < 1023) {
            const idx2 = (iz + w + 1) * stride + 1 + ix
            const h2 = H[idx2]
            if (h2 !== h) break
            const nh2 = H[idx2 + nxOff]
            if (nh2 === UNCOVERED) break
            const lo2 = nh2 === SEA_EMPTY ? Math.min(h2 - GROUND_YQ, SEA_LEVEL) : nh2
            if (lo2 !== loAbs) break
            const sh2 = nh2 !== SEA_EMPTY && (h2 - lo2) <= SHALLOW_RISER_MAX
            if (groundFaceWord(K[idx2], sh2) !== word) break
            w++
          }
          const y0 = Math.max(0, loAbs - posY)
          const y1 = h - posY
          if (y1 > y0) pushFarFace(groundRaw, ix, iz, 1, w, y0, y1, 1, side, word)
          iz += w
        }
      }
    }

    const groundFrame: FarFrame = {
      layer: GROUND_LAYER,
      pos: [gx0 * GROUND_CELL, posY, gz0 * GROUND_CELL],
      cell: GROUND_CELL,
      c0: [1, 0, 0],
      c2: [0, 0, 1],
      uw: [0, 0],
    }
    emitBandSections(tk, groundRaw, groundFrame, sectionsByBand, groundFaces)
  }

  // ── 2. Elevated bridges, viaducts, parapets, piers, ramps, and tunnel portals at LOD 3 (0.8 m) ──
  const bridgeItems = surveys?.bridgesByTile?.get(tk) ?? null
  const tunnelBoxes = surveys?.tunnelsByTile?.get(tk) ?? null
  if (bridgeItems?.length || tunnelBoxes?.length) {
    const secSet = new Set<string>()
    const addSecBox = (bx0: number, bx1: number, by0: number, by1: number, bz0: number, bz1: number) => {
      const cx0 = Math.max(tileX0, bx0), cx1 = Math.min(tileX0 + SIZE - 1, bx1)
      const cz0 = Math.max(tileZ0, bz0), cz1 = Math.min(tileZ0 + SIZE - 1, bz1)
      if (cx1 < cx0 || cz1 < cz0) return
      const sy0 = Math.max(0, Math.floor(by0 / 512))
      const sy1 = Math.floor(by1 / 512)
      for (let sx = Math.floor(cx0 / 512); sx <= Math.floor(cx1 / 512); sx++) {
        for (let sz = Math.floor(cz0 / 512); sz <= Math.floor(cz1 / 512); sz++) {
          for (let sy = sy0; sy <= sy1; sy++) secSet.add(`${sx},${sy},${sz}`)
        }
      }
    }
    if (bridgeItems) {
      for (let i = 0; i < bridgeItems.length; i++) {
        const it = bridgeItems[i]
        if (it.pier) addSecBox(it.x - it.r, it.x + it.r, it.y0, it.y1, it.z - it.r, it.z + it.r)
        else addSecBox(Math.min(it.ax, it.bx) - it.r, Math.max(it.ax, it.bx) + it.r, it.y0, it.y1, Math.min(it.az, it.bz) - it.r, Math.max(it.az, it.bz) + it.r)
      }
    }
    if (tunnelBoxes) {
      for (let i = 0; i < tunnelBoxes.length; i++) {
        const b = tunnelBoxes[i]
        addSecBox(b.x0, b.x1, b.y0, b.y1, b.z0, b.z1)
      }
    }

    const inElevatedVolume = (wx: number, wy: number, wz: number, mat: number) => {
      if (bridgeItems && (mat === CONCRETE || mat === ASPHALT)) {
        for (let i = 0; i < bridgeItems.length; i++) {
          const it = bridgeItems[i]
          if (wy < it.y0 || wy > it.y1) continue
          if (it.pier) {
            const dx = wx - it.x, dz = wz - it.z
            if (dx * dx + dz * dz <= it.r2) return true
          } else {
            const dx = it.bx - it.ax, dz = it.bz - it.az
            const l2 = dx * dx + dz * dz
            const t = l2 > 0 ? Math.max(0, Math.min(1, ((wx - it.ax) * dx + (wz - it.az) * dz) / l2)) : 0
            const ex = wx - (it.ax + dx * t), ez = wz - (it.az + dz * t)
            if (ex * ex + ez * ez <= it.r2) return true
          }
        }
      }
      if (tunnelBoxes && (mat === CONCRETE || mat === ASPHALT || mat === ROCK || mat === STEEL)) {
        for (let i = 0; i < tunnelBoxes.length; i++) {
          const b = tunnelBoxes[i]
          if (wx >= b.x0 && wx <= b.x1 && wz >= b.z0 && wz <= b.z1 && wy >= b.y0 && wy <= b.y1) return true
        }
      }
      return false
    }

    const bNx = SIZE / BRIDGE_CELL // 625
    const bNz = SIZE / BRIDGE_CELL // 625
    const gCache = new Int16Array(bNx * bNz).fill(-32768)
    const groundAt8 = (ix: number, iz: number) => {
      const idx = iz * bNx + ix
      let g = gCache[idx]
      if (g === -32768) {
        g = core.ground_at(tileX0 + ix * BRIDGE_CELL + 4, tileZ0 + iz * BRIDGE_CELL + 4)
        gCache[idx] = g
      }
      return g
    }

    const vox = new Map<number, number>()
    let minIy = 32767, maxIy = -32768
    const sortedSectors = [...secSet].sort()
    for (let si = 0; si < sortedSectors.length; si++) {
      const [sx, sy, sz] = sortedSectors[si].split(',').map(Number)
      const wc = core.make_sector(sx, sy, sz, 3)
      if (!wc) continue
      const words = new Uint32Array(core.memory.buffer, core.tree_words(), wc)
      const sx0 = sx * 512, sy0 = sy * 512, sz0 = sz * 512
      walkSectorTree(words, (lx, ly, lz, k) => {
        const mat = k & 15
        if (mat !== CONCRETE && mat !== ASPHALT && mat !== ROCK && mat !== STEEL) return
        const wx = sx0 + lx * BRIDGE_CELL + 4
        const wy = sy0 + ly * BRIDGE_CELL + 4
        const wz = sz0 + lz * BRIDGE_CELL + 4
        if (wx < tileX0 || wx >= tileX0 + SIZE || wz < tileZ0 || wz >= tileZ0 + SIZE) return
        if (!ring.inCoveredQuad(wx, wz)) return
        const ix = Math.floor((wx - tileX0) / BRIDGE_CELL)
        const iz = Math.floor((wz - tileZ0) / BRIDGE_CELL)
        if (wy <= groundAt8(ix, iz)) return
        if (!inElevatedVolume(wx, wy, wz, mat)) return
        const iy = Math.floor(wy / BRIDGE_CELL)
        if (iy < 0 || iy > 2047) return
        const clean = k & 0xff0f
        vox.set((iy << 20) | (iz << 10) | ix, clean)
        if (iy < minIy) minIy = iy
        if (iy > maxIy) maxIy = iy
      })
    }

    if (vox.size > 0) {
      const ny = maxIy - minIy + 1
      const two: number[] = []
      for (const [key, k] of vox) {
        const ix = key & 1023
        const iz = (key >>> 10) & 1023
        const iy = key >>> 20
        const ly = iy - minIy
        const a = ix | (ly << 10) | (iz << 20)
        if (!vox.has(((iy + 1) << 20) | (iz << 10) | ix)) two.push(a, 1 | (1 << 8) | (1 << 10) | (k << 16))
        if (!vox.has((iy << 20) | (iz << 10) | (ix - 1))) two.push(a, 1 | (0 << 8) | (0 << 10) | (k << 16))
        if (!vox.has((iy << 20) | (iz << 10) | (ix + 1))) two.push(a, 1 | (0 << 8) | (1 << 10) | (k << 16))
        if (!vox.has((iy << 20) | ((iz - 1) << 10) | ix)) two.push(a, 1 | (2 << 8) | (0 << 10) | (k << 16))
        if (!vox.has((iy << 20) | ((iz + 1) << 10) | ix)) two.push(a, 1 | (2 << 8) | (1 << 10) | (k << 16))
      }
      const merged = mergeHouseFaces2D(two, bNx, ny, bNz)
      const posY = minIy < 0 ? minIy * BRIDGE_CELL : 0
      const bridgeRaw: number[] = []
      for (let m = 0; m < merged.length; m++) {
        const f = merged[m]
        const mat = f.kind & 15
        const [r, g, b] = kindRgb(f.kind)
        const style = mat === ASPHALT ? GROUND_STYLE_ASPHALT : GROUND_STYLE_CONCRETE
        const word = packFaceWord(r, g, b, style)
        if (f.axis === 1) {
          const yTop = (minIy + f.slice + 1) * BRIDGE_CELL - posY
          pushFarFace(bridgeRaw, f.c, f.r, f.w, f.h, yTop, yTop, 0, 1, word)
        } else if (f.axis === 2) {
          const y0 = (minIy + f.r) * BRIDGE_CELL - posY
          const y1 = (minIy + f.r + f.h) * BRIDGE_CELL - posY
          pushFarFace(bridgeRaw, f.c, f.slice, f.w, 1, y0, y1, 2, f.side, word)
        } else {
          const y0 = (minIy + f.r) * BRIDGE_CELL - posY
          const y1 = (minIy + f.r + f.h) * BRIDGE_CELL - posY
          pushFarFace(bridgeRaw, f.slice, f.c, 1, f.w, y0, y1, 1, f.side, word)
        }
      }
      const bridgeFrame: FarFrame = {
        layer: GROUND_LAYER,
        pos: [tileX0, posY, tileZ0],
        cell: BRIDGE_CELL,
        c0: [1, 0, 0],
        c2: [0, 0, 1],
        uw: [0, 0],
      }
      emitBandSections(tk, bridgeRaw, bridgeFrame, sectionsByBand, bridgeFaces)
    }
  }

  return {
    sectionsByBand,
    facesByBand: [
      groundFaces[0] + bridgeFaces[0],
      groundFaces[1] + bridgeFaces[1],
      groundFaces[2] + bridgeFaces[2],
    ],
    groundFaces,
    bridgeFaces,
    coveredQuads: ring.coveredQuads,
    allQuadsCovered: ring.allQuadsCovered,
    inCoveredQuad: ring.inCoveredQuad,
    hasL0Canopy: ring.hasL0Canopy,
    onBridge,
  }
}
