// San Francisco streamed world rules & facade override pack (`WRL1`, #1505).
// Moved out of `engine/core/src/bay/` so `core.wasm` carries zero hardcoded SF
// palette overrides or building coordinates. Loaded at runtime via `world_rules_load`.

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { housesIn, type Houses } from '../page/building-inputs.ts'
import type { CoreExports } from '../page/core-abi.d.ts'
import type { FarListing } from './far/codec.ts'
import type { Bytes } from './shapes.ts'

/** Along x and z, in the world's 10 cm cells. */
export type Point = [x: number, z: number]
/** The box round an outline, in cells: its low corner and its high one. */
export type Box = [x0: number, z0: number, x1: number, z1: number]

/** An object of a release as its manifest lists it: where it is from the manifest's own folder, and what it must be. */
export interface ReleaseFile { path: string; bytes: number; sha256: string }
/** The tiles of one level of detail by their place, `<x>_<z>` in tiles. */
export type TileList = Record<string, ReleaseFile>
/** One level of detail of a release's survey. Level 0 is the finest. `size` is a tile's side and `gstep` the ground grid's step, in cells. */
export interface ReleaseLevel { level: number; size: number; gstep: number; tiles: TileList; sea: string[] }
/** A release's manifest (engine/sf/release.py `manifest.json`), as far as the buildings and the far view read it. */
export interface ReleaseManifest { levels: ReleaseLevel[]; houses?: Houses; far?: FarListing }
/** What `sf/current.json` of a built city says is played: the release, its manifest from `sf/`, and the digest of the rules it needs, if any. */
export interface ReleasePointer { release: string; manifest: string; rulesSha256?: string | null; trial?: number }

/** What the reviewed lots ask of a tile: which survey it holds. A tile that says nothing of it holds none that was reviewed. */
type SurveyedTiles = Readonly<Record<string, { readonly sha256?: string }>>

const MAGIC_WRL1 = 0x314c5257 // 'WRL1'
const WRL1_VERSION = 1
export const MAGIC_ARC1 = 0x31435241 // 'ARC1'
export const ARC1_RECORD_BYTES = 20

export const BAY_FORMS = Object.freeze({
  inherit: 0,
  none: 1,
  flat: 1,
  recessed: 2,
  canted: 3,
  round: 4,
  square: 5,
  turret: 6,
})

export const GROUND_STYLES = Object.freeze({
  inherit: 0,
  plain: 1,
  shop: 2,
  garage: 3,
  lobbyPortal: 4,
  lobby_portal: 4,
  lobby: 4,
  arcade: 5,
  stoop: 6,
  garageStoop: 7,
  garage_stoop: 7,
})

export const ROOF_EDGES = Object.freeze({
  inherit: 0,
  flat: 1,
  parapet: 2,
  cornice: 3,
  gable: 4,
  mansard: 5,
})

export const WINDOW_STYLES = Object.freeze({
  inherit: 0,
  sash: 1,
  grouped: 2,
  arched: 3,
  ribbon: 4,
  fullHeight: 5,
  full_height: 5,
})

export const TRAIT_SOCKETS = Object.freeze({
  awning: 1,
  fireEscape: 2,
  fire_escape: 2,
  twoFireEscapes: 4,
  two_fire_escapes: 4,
  garages: 8,
  centralPortal: 16,
  central_portal: 16,
  darkBase: 32,
  dark_base: 32,
  authoritative: 64,
  socketsAuthoritative: 64,
  sockets_authoritative: 64,
})

/**
 * What one building's record says of its front, for `encodeBuildingTraits`. A name may be written in either way, and what is
 * left out is inherited from the survey. The building is told by its `key`, its `bounds`, or its `low` and `high` corner.
 */
export interface BuildingTraits {
  key?: bigint | number | string
  bounds?: number[]
  low?: number[]
  high?: number[]
  /** Palette indices. */
  wall?: number
  trim?: number
  floors?: number
  /** A name of `BAY_FORMS` or its number, and how many bays: together in one byte where `bayFormCount` is given. */
  bayForm?: string | number
  bay_form?: string | number
  bayCount?: number
  bay_count?: number
  bayFormCount?: number
  bay_form_count?: number
  /** Names of `GROUND_STYLES` and `ROOF_EDGES`: together in one byte where `groundRoof` is given. */
  ground?: string | number
  roofEdge?: string | number
  roof_edge?: string | number
  groundRoof?: number
  ground_roof?: number
  /** Names of `TRAIT_SOCKETS` or their bits, or all bits at once. */
  sockets?: number | (string | number)[]
  baseKind?: number
  base_kind?: number
  /** A name of `WINDOW_STYLES`, or its number as `winFlags`. */
  windowStyle?: string | number
  window_style?: string | number
  winFlags?: number
  win_flags?: number
}

/** The same as an `ARC1` record has it: every field, each name as its number. */
export interface PackedTraits {
  key: bigint
  wall: number
  trim: number
  floors: number
  bayForm: number
  bayCount: number
  ground: number
  roofEdge: number
  sockets: number
  baseKind: number
  windowStyle: number
}

/** Whole-building architectural styles stored in byte 28 (`style`) of `HSE1` records (#2580). */
export const HOUSE_STYLES = Object.freeze({
  edwardian: 0,
  brickCommercial: 1,
  brick_commercial: 1,
  stuccoApartment: 2,
  stucco_apartment: 2,
  victorianFlat: 3,
  victorian_flat: 3,
  modernFlat: 4,
  modern_flat: 4,
})

/** Whole-building ground-floor trades stored in byte 31 (`trade`) of `HSE1` records (#2580). */
export const HOUSE_TRADES = Object.freeze({
  grocery: 0,
  garages: 1,
  lobby: 2,
  cafe: 3,
  stoop: 4,
})

/** Architectural detail override masks & values packed in byte 35 (`detail_flags`) of `HSE1` records (#2580). */
export const HOUSE_DETAIL_FLAGS = Object.freeze({
  bayShift: 0,
  bay_shift: 0,
  bayMask: 0x03,
  bay_mask: 0x03,
  bayDefault: 0,
  bay_default: 0,
  bayNone: 1,
  bay_none: 1,
  bayCanted: 2,
  bay_canted: 2,
  baySquare: 3,
  bay_square: 3,
  roofShift: 2,
  roof_shift: 2,
  roofMask: 0x0c,
  roof_mask: 0x0c,
  roofDefault: 0 << 2,
  roof_default: 0 << 2,
  roofFlat: 1 << 2,
  roof_flat: 1 << 2,
  roofParapet: 2 << 2,
  roof_parapet: 2 << 2,
  roofCornice: 3 << 2,
  roof_cornice: 3 << 2,
  windowShift: 4,
  window_shift: 4,
  windowMask: 0x30,
  window_mask: 0x30,
  windowDefault: 0 << 4,
  window_default: 0 << 4,
  windowSash: 1 << 4,
  window_sash: 1 << 4,
  windowGrouped: 2 << 4,
  window_grouped: 2 << 4,
  windowRibbon: 3 << 4,
  window_ribbon: 3 << 4,
  fireEscape: 1 << 6,
  fire_escape: 1 << 6,
  darkBase: 1 << 7,
  dark_base: 1 << 7,
})

const grey = (step: number) => 1 + Math.min(step, 14)
const colour = (hue: number, tone: number) => 16 + (hue % 24) * 10 + (tone % 10)
const bitmask = (indices: number[]) => indices.reduce((m, i) => (m | (1 << i)) >>> 0, 0)

/** A colour of its own for the walls seen in a box of cells: those of one building, by its outline's low and high corner. */
export interface WallOverride {
  minX: number
  maxX: number
  minZ: number
  maxZ: number
  minY: number
  minRoof: number
  bldgLow: Point
  bldgHigh: Point
  colour: number
}
/** What a place decides of its buildings' colours. A colour is an index of the palette, and a mask has a bit for each hue or tone. */
export interface PlaceRules {
  /** A roof's deck and its lip. */
  roofPairs: [deck: number, lip: number][]
  loudHueMask: number
  offPlateMask: number
  guessHueMask: number
  guessToneMask: number
  /** What each of the 24 hues is drawn as. */
  hueRemap: number[]
  splitHue: number
  splitTone: number
  splitTarget: number
  wallOverrides: WallOverride[]
  /** Outlines that were looked at and stay clear of buildings (`reviewedLots`). */
  clearedLots?: Box[]
  /** Records of 16 bytes, one for each building whose shop front nothing speaks for (`noShops`). */
  noShops?: Uint8Array
}

/** San Francisco Style C palette & facade overrides (`WRL1`). */
export const SF_PLACE_RULES: PlaceRules = {
  roofPairs: [
    [grey(8), grey(7)],
    [grey(10), grey(7)],
    [grey(10), grey(8)],
    [colour(3, 8), colour(3, 7)],
    [grey(9), grey(7)],
    [colour(1, 8), colour(1, 7)],
    [grey(10), grey(8)],
    [colour(2, 8), colour(2, 7)],
    [grey(9), grey(7)],
    [colour(2, 9), colour(2, 8)],
    [grey(10), grey(7)],
    [colour(1, 9), colour(1, 8)],
  ],
  loudHueMask: bitmask([4, 5, 6, 7, 8, 9, 10, 11, 17, 18, 19]),
  offPlateMask: bitmask([4, 5, 15, 16, 17, 18, 19, 20, 21, 22]),
  guessHueMask: bitmask([1, 2, 3, 4, 5, 9, 14, 16, 22]),
  guessToneMask: bitmask([0, 1, 7]),
  hueRemap: Array.from({ length: 24 }, (_, h) => {
    if (h === 4) return 13
    if (h === 5 || h === 20 || h === 21 || h === 22) return 23
    if (h === 16) return 12
    return h
  }),
  splitHue: 3,
  splitTone: 7,
  splitTarget: 1,
  wallOverrides: [
    // Vallejo St at Prescott Court (#1505: extracted from core query.rs).
    {
      minX: 525578,
      maxX: 525640,
      minZ: 662950,
      maxZ: 663000,
      minY: 226,
      minRoof: 280,
      bldgLow: [525578, 662858],
      bldgHigh: [526063, 663342],
      colour: grey(4),
    },
  ],
}

// #1826. The original 25 cm returns and aerial imagery cover the whole
// outline. Keep each decision only while every tile it covers is unchanged.
export function reviewedLots(tiles: SurveyedTiles): Box[] {
  const lots: Box[] = []
  if (tiles?.['212_277']?.sha256 === 'c5f40762fcc81e8fe2929fdc9823b9d0e22dcd1f03a783c005a85b2b84263d12' &&
      tiles?.['213_277']?.sha256 === '796c3d50c7a28235b8940652717573d36a1530a5e1fd03228b35b70fbdf47dec') {
    lots.push([532330, 693860, 533029, 694556]) // ground on both sides of the seam
  }
  if (tiles?.['213_278']?.sha256 === '37a2ab47c4d8065100e2aa10748fc74f6b95f767a52b0f01ca6ba43739c68085') {
    lots.push([533933, 696795, 533971, 696832]) // multiple returns along the tree canopy
    lots.push([534019, 696650, 534048, 696680]) // low planting, no return above 1.76 m
  }
  return lots
}

/** Buildings whose baked shop fronts have no evidence (#2319), written by `engine/bay/shop_evidence.py`. Each is keyed
 * by its exact outline, so a tile whose survey changes keeps what its own bake decided. */
export function noShops() {
  return readFileSync(new URL('no-shops.bin', import.meta.url))
}

/** Single-tenant anchor supermarket house keys (`ANC1`, #3232), written by `engine/bay/anchor_houses.py`. */
export function anchorHouses() {
  return readFileSync(new URL('anchor-houses.bin', import.meta.url))
}

/** Surveyed surface parking lot polygons (`PKL1`, #3232), written by `engine/bay/parking_lots.py`. */
export function parkingLots() {
  return readFileSync(new URL('parking-lots.bin', import.meta.url))
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

/**
 * The rules of a release's place as a core takes them: this checkout's, and behind them the generated buildings the
 * release holds (its manifest's `houses`, #2844), where it has any. `read` gives an object of the release by its path there.
 */
export function releaseRules(manifest: Pick<ReleaseManifest, 'levels' | 'houses'>, read: (path: string) => Uint8Array | undefined) {
  const place = Buffer.from(placeRulesBin(manifest.levels?.[0]?.tiles)), { houses } = manifest
  if (!houses) return place
  const pack = read(houses.path)
  if (pack?.length !== houses.bytes || sha256(pack) !== houses.sha256) throw new Error(`${houses.path} is not the one its release names`)
  return Buffer.concat([place, pack])
}

/** Generated buildings as a release or a landing's view names them. A view's record is not checked before it comes here. */
type NamedHouses = Partial<Pick<Houses, 'bytes' | 'sha256'>> & { of?: string }

/**
 * Whether these are the rules of a place with `houses` behind them, told without their pack: this checkout's, and the
 * very buildings that are named. (A deploy checks the landing, whose file has them together, by its shipped files alone.)
 */
export function areReleaseRules(rules: Uint8Array, manifest: Partial<Pick<ReleaseManifest, 'levels'>> & { houses?: NamedHouses }) {
  const place = Buffer.from(placeRulesBin(manifest.levels?.[0]?.tiles)), { houses } = manifest
  if (!houses) return place.equals(rules)
  const behind = housesIn(rules, houses as Pick<Houses, 'bytes'>) // (without a length it finds none, and the answer is no)
  return !!behind && sha256(behind) === houses.sha256 && place.equals(rules.subarray(0, rules.length - behind.length))
}

// Only the digest comes from a release pointer, never a relative path.
export function rulesFile(pointer: Pick<ReleasePointer, 'rulesSha256'>) {
  if (pointer.rulesSha256 == null) return 'rules.bin'
  if (!/^[a-f0-9]{64}$/.test(pointer.rulesSha256)) throw Error('invalid place rules digest')
  return `rules-${pointer.rulesSha256}.bin`
}

/** Encodes a place rules object into compact little-endian `WRL1` binary bytes. */
export function encodePlaceRules(rules: PlaceRules = SF_PLACE_RULES): Bytes {
  const roofN = rules.roofPairs.length
  const ovN = rules.wallOverrides.length
  const lots = rules.clearedLots ?? []
  if (lots.length > 255) throw new RangeError('too many reviewed lots for WRL1')
  const shops = rules.noShops ?? new Uint8Array(0)
  const shopN = shops.length / 16
  if (!Number.isInteger(shopN) || shopN > 65535) throw new RangeError('WRL1 takes up to 65535 whole no-shop records')
  const roofBytes = roofN * 2
  const paddedRoofBytes = (roofBytes + 3) & ~3
  const totalBytes = 32 + 24 + paddedRoofBytes + ovN * 44 + lots.length * 16 + shops.length
  const buf = new ArrayBuffer(totalBytes)
  const u8 = new Uint8Array(buf)
  const dv = new DataView(buf)

  dv.setUint32(0, MAGIC_WRL1, true)
  dv.setUint32(4, WRL1_VERSION, true)
  dv.setUint32(8, rules.loudHueMask >>> 0, true)
  dv.setUint32(12, rules.offPlateMask >>> 0, true)
  dv.setUint32(16, rules.guessHueMask >>> 0, true)
  dv.setUint32(
    20,
    ((rules.guessToneMask & 0xffff) | ((rules.splitHue & 0xff) << 16) | ((rules.splitTone & 0xff) << 24)) >>> 0,
    true,
  )
  dv.setUint32(24, ((rules.splitTarget & 0xff) | ((roofN & 0xffff) << 8) | (lots.length << 24)) >>> 0, true)
  dv.setUint32(28, (ovN | (shopN << 16)) >>> 0, true)

  for (let i = 0; i < 24; i++) u8[32 + i] = rules.hueRemap[i] & 0xff
  let off = 56
  for (const [deck, lip] of rules.roofPairs) {
    u8[off++] = deck & 0xff
    u8[off++] = lip & 0xff
  }
  off = 56 + paddedRoofBytes
  for (const ov of rules.wallOverrides) {
    dv.setInt32(off + 0, ov.minX, true)
    dv.setInt32(off + 4, ov.maxX, true)
    dv.setInt32(off + 8, ov.minZ, true)
    dv.setInt32(off + 12, ov.maxZ, true)
    dv.setInt32(off + 16, ov.minY, true)
    dv.setInt32(off + 20, ov.minRoof, true)
    dv.setInt32(off + 24, ov.bldgLow[0], true)
    dv.setInt32(off + 28, ov.bldgLow[1], true)
    dv.setInt32(off + 32, ov.bldgHigh[0], true)
    dv.setInt32(off + 36, ov.bldgHigh[1], true)
    dv.setInt32(off + 40, ov.colour & 0xff, true)
    off += 44
  }
  for (const bounds of lots) {
    for (const v of bounds) {
      dv.setInt32(off, v, true)
      off += 4
    }
  }
  u8.set(shops, off)
  return u8
}

/** SF place rules. Unlisted tiles keep the ordinary survey checks. Without tiles this is the original pack, which
 * cores from before the reviewed lots and the no-shop list can still read. */
export function placeRulesBin(tiles?: SurveyedTiles | null): Bytes {
  if (!tiles) return encodePlaceRules()
  return Buffer.concat([
    encodePlaceRules({ ...SF_PLACE_RULES, clearedLots: reviewedLots(tiles), noShops: noShops() }),
    anchorHouses(),
    parkingLots(),
  ])
}

/** Stages and loads SF's streamed `WRL1` rules into a Wasm core instance. */
export function loadPlaceRulesInto(core: Pick<CoreExports, 'memory' | 'bay_room' | 'world_rules_load'>) {
  if (typeof core.world_rules_load !== 'function') return 0
  const bytes = placeRulesBin()
  const ptr = core.bay_room(bytes.length)
  new Uint8Array(core.memory.buffer, ptr, bytes.length).set(bytes)
  const n = core.world_rules_load()
  if (n < 0) throw new Error('world_rules_load rejected SF WRL1 pack')
  return n
}

/** Building footprint key matching `houses::record::key(low, high)` bit-for-bit. Takes the two corners, or the whole box alone. */
export function buildingKey(low: readonly number[], high?: readonly number[]) {
  const [x0, z0, x1, z1] = high ? [low[0], low[1], high[0], high[1]] : low
  const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v)
  const corner = (v: number) => BigInt(clamp(Math.trunc(v) + (1 << 20), 0, (1 << 21) - 1))
  const size = (a: number, b: number) => BigInt(clamp(Math.trunc(b) - Math.trunc(a), 0, 2047))
  return (corner(x0) << 43n) | (corner(z0) << 22n) | (size(x0, x1) << 11n) | size(z0, z1)
}

/** One of a table's names, or its number. */
function parseEnum(value: string | number | null | undefined, table: Readonly<Record<string, number>>, max: number, label: string) {
  if (value == null) return 0
  if (typeof value === 'string') {
    const code = table[value] ?? table[value.toLowerCase()]
    if (code === undefined) throw new RangeError(`unknown ${label}: ${value}`)
    return code
  }
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw new RangeError(`invalid ${label}: ${value}`)
  }
  return value
}

function parseSockets(value: BuildingTraits['sockets']) {
  if (value == null) return 0
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 0 || value > 0x7f) {
      throw new RangeError(`invalid sockets bitmask: ${value}`)
    }
    return value
  }
  if (Array.isArray(value)) {
    let mask = 0
    for (const item of value) {
      const bit = typeof item === 'number' ? item : ((TRAIT_SOCKETS as Readonly<Record<string, number>>)[item] ?? (TRAIT_SOCKETS as Readonly<Record<string, number>>)[String(item).toLowerCase()])
      if (!Number.isInteger(bit) || bit < 0 || bit > 0x7f) {
        throw new RangeError(`unknown trait socket flag: ${item}`)
      }
      mask |= bit
    }
    return mask
  }
  throw new RangeError(`invalid sockets value: ${value}`)
}

function parseKey(rec: BuildingTraits) {
  if (rec.key != null) {
    const k = typeof rec.key === 'bigint' ? rec.key : BigInt(rec.key)
    if (k < 0n || k > 0xffff_ffff_ffff_ffffn) throw new RangeError(`out-of-range trait key: ${rec.key}`)
    return k
  }
  if (Array.isArray(rec.bounds) && rec.bounds.length === 4) return buildingKey(rec.bounds)
  if (Array.isArray(rec.low) && Array.isArray(rec.high) && rec.low.length === 2 && rec.high.length === 2) {
    return buildingKey(rec.low, rec.high)
  }
  throw new RangeError('building trait record requires key, bounds [x0,z0,x1,z1], or low/high')
}

function parseU16(v: number | null | undefined, label: string) {
  const n = v ?? 0
  if (!Number.isInteger(n) || n < 0 || n > 0xffff) throw new RangeError(`invalid ${label}: ${v}`)
  return n
}

function parseU8(v: number | null | undefined, max: number, label: string) {
  const n = v ?? 0
  if (!Number.isInteger(n) || n < 0 || n > max) throw new RangeError(`invalid ${label}: ${v}`)
  return n
}

/**
 * Encodes per-building compositional trait records into a sorted `ARC1` binary trailer (`20` bytes/record).
 * Returns an empty `Uint8Array` when `records` is empty so omitted traits add zero bytes.
 */
export function encodeBuildingTraits(records: BuildingTraits[] | null | undefined): Bytes {
  if (!records || records.length === 0) return new Uint8Array(0)
  const normalized = records.map((rec) => {
    const key = parseKey(rec)
    const wall = parseU16(rec.wall, 'wall')
    const trim = parseU16(rec.trim, 'trim')
    const floors = parseU8(rec.floors, 255, 'floors')
    let bayFormCount: number
    if (rec.bayFormCount != null || rec.bay_form_count != null) {
      bayFormCount = parseU8(rec.bayFormCount ?? rec.bay_form_count, 255, 'bayFormCount')
      if ((bayFormCount & 0x0f) > 6) throw new RangeError(`invalid bayForm in bayFormCount: ${bayFormCount & 0x0f}`)
    } else {
      const bayForm = parseEnum(rec.bayForm ?? rec.bay_form, BAY_FORMS, 6, 'bayForm')
      const bayCount = parseU8(rec.bayCount ?? rec.bay_count, 15, 'bayCount')
      bayFormCount = (bayForm & 0x0f) | ((bayCount & 0x0f) << 4)
    }
    let groundRoof: number
    if (rec.groundRoof != null || rec.ground_roof != null) {
      groundRoof = parseU8(rec.groundRoof ?? rec.ground_roof, 255, 'groundRoof')
      if ((groundRoof & 0x0f) > 7 || (groundRoof >> 4) > 5) {
        throw new RangeError(`invalid groundRoof byte: ${groundRoof}`)
      }
    } else {
      const ground = parseEnum(rec.ground, GROUND_STYLES, 7, 'ground')
      const roofEdge = parseEnum(rec.roofEdge ?? rec.roof_edge, ROOF_EDGES, 5, 'roofEdge')
      groundRoof = (ground & 0x0f) | ((roofEdge & 0x0f) << 4)
    }
    const sockets = parseSockets(rec.sockets)
    const baseKind = parseU16(rec.baseKind ?? rec.base_kind, 'baseKind')
    let winFlags: number
    if (rec.winFlags != null || rec.win_flags != null) {
      winFlags = parseU16(rec.winFlags ?? rec.win_flags, 'winFlags')
      if ((winFlags & ~0x000f) !== 0 || (winFlags & 0x000f) > 5) {
        throw new RangeError(`invalid winFlags: ${winFlags}`)
      }
    } else {
      winFlags = parseEnum(rec.windowStyle ?? rec.window_style, WINDOW_STYLES, 5, 'windowStyle')
    }
    return { key, wall, trim, floors, bayFormCount, groundRoof, sockets, baseKind, winFlags }
  })
  normalized.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  for (let i = 1; i < normalized.length; i++) {
    if (normalized[i].key === normalized[i - 1].key) {
      throw new RangeError(`duplicate ARC1 building trait key: ${normalized[i].key}`)
    }
  }
  const buf = new ArrayBuffer(8 + normalized.length * ARC1_RECORD_BYTES)
  const u8 = new Uint8Array(buf)
  const dv = new DataView(buf)
  dv.setUint32(0, MAGIC_ARC1, true)
  dv.setUint32(4, normalized.length, true)
  let off = 8
  for (const r of normalized) {
    dv.setBigUint64(off, r.key, true)
    dv.setUint16(off + 8, r.wall, true)
    dv.setUint16(off + 10, r.trim, true)
    u8[off + 12] = r.floors
    u8[off + 13] = r.bayFormCount
    u8[off + 14] = r.groundRoof
    u8[off + 15] = r.sockets
    dv.setUint16(off + 16, r.baseKind, true)
    dv.setUint16(off + 18, r.winFlags, true)
    off += ARC1_RECORD_BYTES
  }
  return u8
}

/** Decodes an `ARC1` binary buffer back into normalized trait objects (validating magic, length, and key order). */
export function decodeBuildingTraits(bytes: Uint8Array | ArrayBuffer): PackedTraits[] {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  if (u8.byteLength === 0) return []
  if (u8.byteLength < 8) throw new RangeError('ARC1 buffer truncated')
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength)
  if (dv.getUint32(0, true) !== MAGIC_ARC1) throw new RangeError('invalid ARC1 magic')
  const count = dv.getUint32(4, true)
  if (u8.byteLength !== 8 + count * ARC1_RECORD_BYTES) {
    throw new RangeError(`ARC1 length mismatch: expected ${8 + count * ARC1_RECORD_BYTES}, got ${u8.byteLength}`)
  }
  const out: PackedTraits[] = []
  let prevKey: bigint | null = null
  for (let i = 0; i < count; i++) {
    const off = 8 + i * ARC1_RECORD_BYTES
    const key = dv.getBigUint64(off, true)
    if (prevKey !== null && key <= prevKey) throw new RangeError('ARC1 keys must be strictly ascending')
    prevKey = key
    const bayFormCount = u8[off + 13]
    const groundRoof = u8[off + 14]
    const sockets = u8[off + 15]
    const winFlags = dv.getUint16(off + 18, true)
    if ((bayFormCount & 0x0f) > 6 || (groundRoof & 0x0f) > 7 || (groundRoof >> 4) > 5 || (sockets & ~0x7f) !== 0 || (winFlags & ~0x000f) !== 0 || (winFlags & 0x000f) > 5) {
      throw new RangeError(`invalid ARC1 record at index ${i}`)
    }
    out.push({
      key,
      wall: dv.getUint16(off + 8, true),
      trim: dv.getUint16(off + 10, true),
      floors: u8[off + 12],
      bayForm: bayFormCount & 0x0f,
      bayCount: bayFormCount >> 4,
      ground: groundRoof & 0x0f,
      roofEdge: groundRoof >> 4,
      sockets,
      baseKind: dv.getUint16(off + 16, true),
      windowStyle: winFlags & 0x000f,
    })
  }
  return out
}

/** Reads an `ARC1` binary file or JSON trait list (`[...]` or `{ traits: [...] }`) into validated `ARC1` bytes. */
export function readBuildingTraits(file: string): Bytes {
  const raw = readFileSync(file)
  if (raw.byteLength >= 4 && raw.readUInt32LE(0) === MAGIC_ARC1) {
    decodeBuildingTraits(raw)
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
  }
  // (Written by hand or by a survey's script. `encodeBuildingTraits` checks every field of it.)
  const parsed: BuildingTraits[] | { traits?: BuildingTraits[] } | null = JSON.parse(raw.toString('utf8'))
  const list = Array.isArray(parsed) ? parsed : parsed?.traits
  if (!Array.isArray(list)) throw new Error(`${file}: expected JSON array or { traits: [...] }`)
  return encodeBuildingTraits(list)
}
