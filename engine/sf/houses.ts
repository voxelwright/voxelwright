// Buildings that are made whole, inside and out, from a style's rules (#2580): the section `HSE1` behind the place rules.
// core/src/houses reads it, and says what a record holds.
//
//   node engine/sf/houses.ts measure <built city> <records>   reads the pavement round each lot and writes it to the records
//   node engine/sf/houses.ts write <file> <records>           writes the section, for core/examples/house.rs
//   node engine/sf/build.ts --houses <records>                builds a city with them
//
// A file of records is a JSON list, one for each building: the survey's outline it stands in for (`replaces`: low x, z, high
// x, z), the lot's front corner and the other end of its front, in cells, how deep the lot is, and what is built on it. `a`
// runs from `corner` to `toward`, and the lot lies on its right hand. test/house-lamps.mjs has one written out. The lots are
// the city's own (DataSF, "Parcels - Active and Retired", public domain).
//
// There is no such list in the repository. The whole city's is baked (bay/bake_city.py) and ships in the release as
// houses/city.hse (#2844); `--houses` puts others in its place for a trial.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { CoreExports, CoreOfflineExports } from '../page/core-abi.d.ts'
import { placeRulesBin, rulesFile, type Box, type Point, type ReleaseLevel, type ReleasePointer } from './place-rules.ts'

/** A side of a lot, seen from the street before it. */
export type Side = 'front' | 'left' | 'right' | 'back'

/**
 * One building of a file of records (bay/bake_houses.py writes them, a trial's are by hand). Lengths are in cells of 10 cm.
 * A field with two spellings may have either. A name may also be its number in the list that is named beside it.
 */
export interface HouseRecord {
  id: string
  /** The survey's outline it stands in for. */
  replaces: Box
  /** The lot's front corner and the other end of its front. */
  corner: Point
  toward: Point
  depth: number
  /** `STYLES` and `TRADES`. */
  style: string | number
  trade: string | number
  floors: number
  /** The sides that have a street, or a bit for each as `SIDES` has them. */
  streets: Side[] | number
  seed: number
  /** The lowest of the pavement round it, and how far the pavement stands over that at nine places along each side, cm. `measure` finds both. */
  foot: number
  ground: Record<Side, number[]>
  /** Which of the style's colours. */
  scheme?: number
  /** Palette indices of the wall, the trim and the ground floor. */
  wallCi?: number
  wall_ci?: number
  trimCi?: number
  trim_ci?: number
  baseCi?: number
  base_ci?: number
  /** The eave over the foot, in steps of 20 cm. */
  eave2dm?: number
  eave_2dm?: number
  /** `HOUSE_DETAIL_FLAGS` of place-rules.ts. */
  detailFlags?: number
  detail_flags?: number
  roofExtra?: number
  roof_extra?: number
  /** A measured gable's rise above the eave. */
  gableRiseDm?: number
  gable_rise_dm?: number
  singleHome?: boolean
  single_home?: boolean
  /** Bits, `ORN_...` and `ORN2_...`. */
  ornament?: number
  ornament2?: number
  bayCols?: number
  bay_cols?: number
  shopBays?: number
  shop_bays?: number
  /** The sides that join another wing, as `streets` has them. */
  wingSeams?: Side[] | number
  wing_seams?: Side[] | number
  /** `GROUND_PATTERNS`, `SIDE_GROUNDS`, `CLADDINGS`, `BAY_EXTRAS`, `ENTRY_STYLES` and `WIN_EXTRAS`. */
  groundPattern?: string | number
  ground_pattern?: string | number
  sideGround?: string | number
  side_ground?: string | number
  cladding?: string | number
  bayExtra?: string | number
  bay_extra?: string | number
  entryStyle?: string | number
  entry_style?: string | number
  winExtra?: string | number
  win_extra?: string | number
}

/** A core built with `offline-tools`, as the repository's own page/core.wasm is. A page's own core may lack them. */
export type OfflineCore = CoreExports & CoreOfflineExports
/** What of a core takes a section of a place's data: room for its bytes, before the call that reads them. */
export type LoadingCore = Pick<CoreExports, 'memory' | 'bay_room'>
type Named = string | number | null | undefined
type WasmPath = string | URL

export const STYLES = ['Edwardian', 'BrickCommercial', 'StuccoApartment', 'VictorianFlat', 'ModernFlat']
export const TRADES = ['grocery', 'garages', 'lobby', 'cafe', 'stoop']
export const SIDES: Side[] = ['front', 'left', 'right', 'back']
export const MAX_WALL_CI = 247
export const MAX_FLOORS = 10
const KNOTS = 9
export const HOUSE_BYTES = 40 + 2 * 4 * KNOTS
export const HSX1_BYTES = 8
export const HOUSE_EXTRAS_BYTES = 16
export const ORN_SECONDARY_WING = 1 << 6
const ORN_AWNING = 1 << 3
const ORN2_FASCIA = 1 << 1, ORN2_BLADE = 1 << 2

export const GROUND_PATTERNS = ['auto', 'garage_stoop', 'court', 'shop_stair']
export const SIDE_GROUNDS = ['auto', 'plain', 'windows', 'garages', 'shop']
export const CLADDINGS = ['auto', 'brick', 'stucco', 'clapboard', 'slats', 'concrete', 'stone']
export const BAY_EXTRAS = ['auto', 'round', 'turret', 'recessed']
export const ENTRY_STYLES = ['auto', 'standard', 'deco_portal', 'modern_side', 'arched_portal', 'recessed_alcove']
export const WIN_EXTRAS = ['auto', 'full_height', 'tripartite', 'arched']

function resolveEnumByte(value: Named, names: string[], label: string, id: string) {
  if (value == null) return 0
  // (`Number.isInteger` says this of a value, but not to the compiler: here and below.)
  if (Number.isInteger(value)) {
    if ((value as number) < 0 || (value as number) > 255) throw new Error(`${id}: invalid ${label} ${value}`)
    return value as number
  }
  if (typeof value === 'string') {
    const idx = names.indexOf(value.trim().toLowerCase())
    if (idx >= 0) return idx
  }
  throw new Error(`${id}: unknown ${label} ${JSON.stringify(value)}`)
}

const STYLE_ALIASES = new Map([
  ['edwardian', 0],
  ['brickcommercial', 1],
  ['brick_commercial', 1],
  ['stuccoapartment', 2],
  ['stucco_apartment', 2],
  ['victorianflat', 3],
  ['victorian_flat', 3],
  ['modernflat', 4],
  ['modern_flat', 4],
])

const TRADE_ALIASES = new Map(TRADES.map((name, i) => [name, i]))

function resolveStyle(value: Named) {
  if (Number.isInteger(value) && (value as number) >= 0 && (value as number) < STYLES.length) return value as number
  if (typeof value !== 'string') return -1
  const exact = STYLES.indexOf(value)
  if (exact >= 0) return exact
  return STYLE_ALIASES.get(value.trim().toLowerCase()) ?? -1
}

function resolveTrade(value: Named) {
  if (Number.isInteger(value) && (value as number) >= 0 && (value as number) < TRADES.length) return value as number
  if (typeof value !== 'string') return -1
  const exact = TRADES.indexOf(value)
  if (exact >= 0) return exact
  return TRADE_ALIASES.get(value.trim().toLowerCase()) ?? -1
}

/** Even an unconfirmed shop bay needs review before a residential trial (#2580). */
export function proposesRetail(r: HouseRecord) {
  const side = SIDE_GROUNDS[resolveEnumByte(r.sideGround ?? r.side_ground, SIDE_GROUNDS, 'sideGround', r.id)]
  const pattern = GROUND_PATTERNS[resolveEnumByte(r.groundPattern ?? r.ground_pattern, GROUND_PATTERNS, 'groundPattern', r.id)]
  if (!side || !pattern) throw new Error('unknown ground-floor treatment')
  // (The bake leaves out an ornament of 0, and `undefined & x` is 0 too.)
  return ['grocery', 'cafe'].includes(TRADES[resolveTrade(r.trade)]) || side === 'shop' || pattern === 'shop_stair' ||
    (r.shopBays ?? r.shop_bays ?? 0) > 0 || (r.ornament! & ORN_AWNING) !== 0 || (r.ornament2! & (ORN2_FASCIA | ORN2_BLADE)) !== 0
}

function resolveStreets(streets: HouseRecord['streets'], id: string, allowNoFront = false) {
  if (Number.isInteger(streets)) {
    if ((streets as number) < 0 || (streets as number) > 15 || (!allowNoFront && ((streets as number) & 1) === 0)) throw new Error(`${id}: invalid streets mask ${streets}`)
    return streets as number
  }
  if (!Array.isArray(streets)) throw new Error(`${id}: streets must be an array or bitmask`)
  let bits = 0
  for (const side of streets) {
    const idx = SIDES.indexOf(side)
    if (idx < 0) throw new Error(`${id}: unknown street side ${JSON.stringify(side)}`)
    bits |= 1 << idx
  }
  if (!allowNoFront && (bits & 1) === 0) throw new Error(`${id}: streets must include front`)
  return bits
}

function resolveWingSeams(seams: HouseRecord['wingSeams'], id: string) {
  if (seams == null) return 0
  if (Number.isInteger(seams)) {
    if ((seams as number) < 0 || (seams as number) > 15) throw new Error(`${id}: invalid wingSeams mask ${seams}`)
    return seams as number
  }
  if (!Array.isArray(seams)) throw new Error(`${id}: wingSeams must be an array or bitmask`)
  let bits = 0
  for (const side of seams) {
    const idx = SIDES.indexOf(side)
    if (idx < 0) throw new Error(`${id}: unknown wing seam side ${JSON.stringify(side)}`)
    bits |= 1 << idx
  }
  return bits
}

function isHse1Buffer(value: unknown): value is Uint8Array {
  return Buffer.isBuffer(value) || value instanceof Uint8Array
}

/** Only look at the boundary after all HSX2 rows. Record bodies can contain arbitrary bytes. */
export function hasShopOrder(bytes: Buffer) {
  const at = 16 + bytes.readUInt32LE(4) * (HOUSE_BYTES + HOUSE_EXTRAS_BYTES)
  return bytes.length === at + 8 + HOUSE_BYTES + HOUSE_EXTRAS_BYTES && bytes.toString('latin1', at, at + 4) === 'HSU1'
}

/** Whether buildings of any outline (`HSV1`, core/src/houses/form.rs) stand behind the rows and what is told of them. */
export function hasForms(bytes: Buffer) {
  const count = bytes.readUInt32LE(4), end = 8 + count * HOUSE_BYTES
  const magic = (at: number) => bytes.length >= at + 8 ? bytes.toString('latin1', at, at + 4) : ''
  const row = ({ HSX1: HSX1_BYTES, HSX2: HOUSE_EXTRAS_BYTES } as Partial<Record<string, number>>)[magic(end)]
  return magic(row ? end + 8 + count * row : end) === 'HSV1'
}

// HSX2 byte 14 gives the measured rise above the eave. Older gables leave it zero.
export const GABLE_PEAK = 1
const validRise = (roof: number, dm: number) => dm === 0 || (roof === GABLE_PEAK && Number.isInteger(dm) && dm >= 10 && dm <= 30)

function validateHse1Buffer(buf: Uint8Array, label = 'HSE1', wasmPath: WasmPath = new URL('../page/core.wasm', import.meta.url), rules?: Uint8Array): Buffer {
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength)
  if (bytes.length < 8 || bytes.subarray(0, 4).toString('latin1') !== 'HSE1') {
    throw new Error(`${label}: invalid HSE1 magic`)
  }
  const count = bytes.readUInt32LE(4)
  const hseEnd = 8 + count * HOUSE_BYTES
  if (bytes.length === hseEnd) return bytes
  if (hasForms(bytes)) {
    // Only Rust reads what a building of any outline holds.
    const core = openCore(wasmPath)
    give(core, Buffer.concat([rules ?? placeRulesBin(), bytes]), core.world_rules_load, `${label} with forms`)
    return bytes
  }
  if (bytes.length >= hseEnd + 8) {
    const xMagic = bytes.subarray(hseEnd, hseEnd + 4).toString('latin1')
    const xCount = bytes.readUInt32LE(hseEnd + 4)
    if (xMagic === 'HSX2' && xCount === count) {
      let measured = false, single = false
      for (let i = 0, at = hseEnd + 8; i < count; i++, at += HOUSE_EXTRAS_BYTES) {
        const rise = bytes[at + 14], home = bytes[at + 15]
        if (!validRise(bytes[at], rise) || !(home === 0 || (home === 1 && rise === 0))) {
          throw new Error(`${label}: invalid HSX2 tail at house ${i}`)
        }
        measured ||= rise !== 0
        single ||= home !== 0
      }
      const ordered = hasShopOrder(bytes)
      if (ordered || bytes.length === hseEnd + 8 + count * HOUSE_EXTRAS_BYTES) {
        if (!ordered && !measured && !single) return bytes
        // Only Rust can resolve the exact wings, room plans and surveyed heights.
        const core = openCore(wasmPath)
        const plan = [ordered && 'HSU1', measured && 'a measured gable', single && 'a single home'].filter(Boolean).join(' and ')
        give(core, Buffer.concat([rules ?? placeRulesBin(), bytes]), core.world_rules_load, `${label} with ${plan}`)
        return bytes
      }
    }
    if (xMagic === 'HSX1' && xCount === count && bytes.length === hseEnd + 8 + count * HSX1_BYTES) {
      return bytes
    }
  }
  throw new Error(`${label}: expected ${hseEnd} bytes (or trailing HSX1, HSX2 or HSX2 + HSU1) for ${count} houses, got ${bytes.length}`)
}

/** An outline's bounds as `houses::record::key` has them. */
function key([x0, z0, x1, z1]: Box) {
  const corner = (v: number) => BigInt(v + (1 << 20)), size = (a: number, b: number) => BigInt(Math.min(2047, b - a))
  return corner(x0) << 43n | corner(z0) << 22n | size(x0, x1) << 11n | size(z0, z1)
}

const frame = (r: Pick<HouseRecord, 'corner' | 'toward'>) => {
  const along = [r.toward[0] - r.corner[0], r.toward[1] - r.corner[1]], width = Math.hypot(...along)
  return { width, c: along[0] / width, s: along[1] / width }
}

export function encodeHouses(records: HouseRecord[] | { houses: HouseRecord[] } | Uint8Array, wasmPath?: WasmPath, rules?: Uint8Array): Buffer {
  if (isHse1Buffer(records)) return Buffer.from(validateHse1Buffer(records, 'HSE1', wasmPath, rules))
  const list = Array.isArray(records) ? records : (Array.isArray(records?.houses) ? records.houses : null)
  if (!list) throw new Error('encodeHouses expects a JSON array of records or a pre-encoded HSE1 buffer')
  return validateHse1Buffer(packRecords(list), 'HSE1', wasmPath, rules)
}

/** A single speculative layout may be rejected without invalidating the original home. */
export function fitsHouse(core: LoadingCore & Pick<CoreExports, 'world_rules_load'>, rules: Uint8Array, proposal: HouseRecord) {
  return tryGive(core, Buffer.concat([rules, packRecords([proposal])]), core.world_rules_load) >= 0
}

function packRecords(list: HouseRecord[]) {
  const out = Buffer.alloc(8 + list.length * HOUSE_BYTES)
  out.write('HSE1', 'latin1')
  out.writeUInt32LE(list.length, 4)
  let anyExtras = false
  const extrasRows: number[][] = new Array(list.length)
  list.forEach((r, i) => {
    const at = 8 + i * HOUSE_BYTES, { width, c, s } = frame(r)
    const [style, trade] = [resolveStyle(r.style), resolveTrade(r.trade)]
    if (style < 0 || trade < 0 || !r.ground) throw new Error(`${r.id}: no such style or trade, or its ground was not measured`)
    const floors = r.floors
    if (!Number.isInteger(floors) || floors < 0 || floors > MAX_FLOORS) {
      throw new Error(`${r.id}: floors must be an integer in 0..=${MAX_FLOORS}, got ${floors}`)
    }
    const roofExtra = r.roofExtra ?? r.roof_extra ?? 0
    const gableRiseDm = r.gableRiseDm ?? r.gable_rise_dm ?? 0
    if (!validRise(roofExtra, gableRiseDm)) throw new Error(`${r.id}: invalid gableRiseDm ${gableRiseDm}`)
    const singleHome = 'singleHome' in r ? r.singleHome : 'single_home' in r ? r.single_home : false
    if (typeof singleHome !== 'boolean' || (singleHome && gableRiseDm) || ('single_home' in r && r.single_home !== singleHome)) {
      throw new Error(`${r.id}: invalid singleHome`)
    }
    const ornament = r.ornament ?? 0
    const bayCols = r.bayCols ?? r.bay_cols ?? 0
    const trimCi = r.trimCi ?? r.trim_ci ?? 0
    const wingSeams = resolveWingSeams(r.wingSeams ?? r.wing_seams ?? 0, r.id)
    const shopBays = r.shopBays ?? r.shop_bays ?? 0
    const groundPattern = resolveEnumByte(r.groundPattern ?? r.ground_pattern, GROUND_PATTERNS, 'groundPattern', r.id)
    const sideGround = resolveEnumByte(r.sideGround ?? r.side_ground, SIDE_GROUNDS, 'sideGround', r.id)
    const cladding = resolveEnumByte(r.cladding, CLADDINGS, 'cladding', r.id)
    const bayExtra = resolveEnumByte(r.bayExtra ?? r.bay_extra, BAY_EXTRAS, 'bayExtra', r.id)
    const ornament2 = r.ornament2 ?? 0
    const entryStyle = resolveEnumByte(r.entryStyle ?? r.entry_style, ENTRY_STYLES, 'entryStyle', r.id)
    const baseCi = r.baseCi ?? r.base_ci ?? 0
    const winExtra = resolveEnumByte(r.winExtra ?? r.win_extra, WIN_EXTRAS, 'winExtra', r.id)
    if (!Number.isInteger(roofExtra) || roofExtra < 0 || roofExtra > 255) throw new Error(`${r.id}: invalid roofExtra ${roofExtra}`)
    if (!Number.isInteger(ornament) || ornament < 0 || ornament > 255) throw new Error(`${r.id}: invalid ornament ${ornament}`)
    if (!Number.isInteger(bayCols) || bayCols < 0 || bayCols > 255) throw new Error(`${r.id}: invalid bayCols ${bayCols}`)
    if (!Number.isInteger(trimCi) || trimCi < 0 || trimCi > MAX_WALL_CI) throw new Error(`${r.id}: trimCi must be in 0..=${MAX_WALL_CI}, got ${trimCi}`)
    if (!Number.isInteger(shopBays) || shopBays < 0 || shopBays > 255) throw new Error(`${r.id}: invalid shopBays ${shopBays}`)
    if (!Number.isInteger(ornament2) || ornament2 < 0 || ornament2 > 255) throw new Error(`${r.id}: invalid ornament2 ${ornament2}`)
    if (!Number.isInteger(baseCi) || baseCi < 0 || baseCi > MAX_WALL_CI) throw new Error(`${r.id}: baseCi must be in 0..=${MAX_WALL_CI}, got ${baseCi}`)
    if (roofExtra || ornament || bayCols || trimCi || wingSeams || shopBays
      || groundPattern || sideGround || cladding || bayExtra || ornament2 || entryStyle || baseCi || winExtra || singleHome) {
      anyExtras = true
    }
    extrasRows[i] = [
      roofExtra, ornament, bayCols, trimCi, wingSeams, shopBays,
      groundPattern, sideGround, cladding, bayExtra, ornament2, entryStyle, baseCi, winExtra,
      gableRiseDm, Number(singleHome),
    ]

    const streets = resolveStreets(r.streets, r.id, (ornament & ORN_SECONDARY_WING) !== 0)
    const scheme = r.scheme ?? 255
    const wallCi = r.wallCi ?? r.wall_ci ?? 0
    const eave2dm = r.eave2dm ?? r.eave_2dm ?? 0
    const detailFlags = r.detailFlags ?? r.detail_flags ?? 0
    if (!Number.isInteger(scheme) || scheme < 0 || scheme > 255) throw new Error(`${r.id}: invalid scheme ${scheme}`)
    if (!Number.isInteger(wallCi) || wallCi < 0 || wallCi > MAX_WALL_CI) {
      throw new Error(`${r.id}: wallCi must be in 0..=${MAX_WALL_CI}, got ${wallCi}`)
    }
    if (!Number.isInteger(eave2dm) || eave2dm < 0 || eave2dm > 255) {
      throw new Error(`${r.id}: eave2dm must be in 0..=255, got ${eave2dm}`)
    }
    if (!Number.isInteger(detailFlags) || detailFlags < 0 || detailFlags > 255) {
      throw new Error(`${r.id}: detailFlags must be in 0..=255, got ${detailFlags}`)
    }
    out.writeBigUInt64LE(key(r.replaces), at)
    r.corner.forEach((v, j) => out.writeInt32LE(Math.round(v * 10), at + 8 + j * 4))
    out.writeInt32LE(Math.round(Math.atan2(s, c) * 1e6), at + 16)
    out.writeInt32LE(Math.round(r.foot), at + 20)
    out.writeUInt16LE(Math.round(width * 10), at + 24)
    out.writeUInt16LE(Math.round(r.depth * 10), at + 26)
    out.writeUInt8(style, at + 28)
    out.writeUInt8(floors, at + 29)
    out.writeUInt8(streets, at + 30)
    out.writeUInt8(trade, at + 31)
    out.writeUInt8(scheme, at + 32)
    out.writeUInt8(wallCi, at + 33)
    out.writeUInt8(eave2dm, at + 34)
    out.writeUInt8(detailFlags, at + 35)
    out.writeUInt32LE(r.seed >>> 0, at + 36)
    SIDES.forEach((side, j) => {
      const knots = r.ground[side]
      if (!Array.isArray(knots) || knots.length !== KNOTS) throw new Error(`${r.id}: ground.${side} must have ${KNOTS} knots`)
      knots.forEach((v, k) => {
        if (!Number.isInteger(v) || v < -1000 || v > 3000) throw new Error(`${r.id}: ground.${side}[${k}] out of range (${v})`)
        out.writeInt16LE(v, at + 40 + 2 * (j * KNOTS + k))
      })
    })
  })
  if (!anyExtras) return out
  const hsx = Buffer.alloc(8 + list.length * HOUSE_EXTRAS_BYTES)
  hsx.write('HSX2', 'latin1')
  hsx.writeUInt32LE(list.length, 4)
  for (let i = 0; i < list.length; i++) {
    const row = extrasRows[i], at = 8 + i * HOUSE_EXTRAS_BYTES
    for (let j = 0; j < HOUSE_EXTRAS_BYTES; j++) hsx.writeUInt8(row[j], at + j)
  }
  return Buffer.concat([out, hsx])
}

export function readHouses(file: string, wasmPath?: WasmPath, rules?: Uint8Array): Buffer | HouseRecord[] {
  const raw = readFileSync(file)
  if (raw.length >= 4 && raw.subarray(0, 4).toString('latin1') === 'HSE1') {
    return validateHse1Buffer(raw, String(file), wasmPath, rules)
  }
  // (`packRecords` checks each field of a record as it packs it.)
  const parsed: HouseRecord[] | { houses?: HouseRecord[] } | null = JSON.parse(raw.toString('utf8'))
  if (Array.isArray(parsed)) return parsed
  if (parsed && Array.isArray(parsed.houses)) return parsed.houses
  throw new Error(`${file}: expected a JSON array of house records or a binary HSE1 pack`)
}

/** Use the same release rules and core for a baked pack and a live reload. */
export function readHouseSection(file: string, wasmPath: WasmPath, rules: Uint8Array) {
  const records = readHouses(file, wasmPath, rules)
  return Array.isArray(records) ? encodeHouses(records, wasmPath, rules) : records
}

/** The core by itself, from its file or its bytes, with the finer cells on. */
export function openCore(from: WasmPath | Uint8Array<ArrayBuffer>): CoreExports {
  const { exports: core } = new WebAssembly.Instance(new WebAssembly.Module(from instanceof Uint8Array ? from : readFileSync(from)), {}) as unknown as { exports: CoreExports } /* what core.wasm exports, from the generated core-abi.d.ts */
  core.bay_begin()
  core.fine_cells(1)
  return core
}

/** Some offline callers need a refusal to distinguish a candidate that does not fit. */
function tryGive(core: LoadingCore, bytes: Uint8Array, take: () => number) {
  const at = core.bay_room(bytes.length)
  new Uint8Array(core.memory.buffer, at, bytes.length).set(bytes)
  return take()
}

/** Hands a core a section's bytes. `take` is the core's own call that reads them, below zero where it will not have them. */
export function give(core: LoadingCore, bytes: Uint8Array, take: () => number, name: string) {
  if (tryGive(core, bytes, take) < 0) throw new Error(`the core refused ${name}`)
}

/** Loads the tiles of a built city round a place, in cells, with the rules it ships. */
function loadCity(core: CoreExports, dist: string, [x, z]: Point) {
  // (Both files are the city build's own, sf/build.ts and sf/release.py.)
  const pointer: ReleasePointer = JSON.parse(readFileSync(join(dist, 'sf/current.json'), 'utf8'))
  const manifest = join(dist, 'sf', pointer.manifest)
  const { tiles }: ReleaseLevel = JSON.parse(readFileSync(manifest, 'utf8')).levels.find((l: ReleaseLevel) => l.level === 0)
  for (const [name, take] of [['kerbs.bin', core.bay_kerbs], ['bridges.bin', core.bay_bridges]] satisfies [string, () => number][]) {
    if (existsSync(join(dist, 'bay', name))) give(core, readFileSync(join(dist, 'bay', name)), take, name)
  }
  const rules = join(dist, 'bay', rulesFile(pointer))
  give(core, readFileSync(existsSync(rules) ? rules : join(dist, 'bay/rules.bin')), core.world_rules_load, 'the rules')
  for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
    const t = tiles[`${Math.floor(x / 2500) + i}_${Math.floor(z / 2500) + j}`]
    if (t) give(core, readFileSync(join(manifest, '..', t.path)), core.bay_load, t.path)
  }
}

/** The pavement along each side of a lot, cm over the lowest of it: read past what the survey has standing on the line. */
export function measure(record: Pick<HouseRecord, 'corner' | 'toward' | 'depth' | 'streets'>, feet: (x: number, z: number) => number): Pick<HouseRecord, 'foot' | 'ground'> {
  const { width, c, s } = frame(record), long = [width, record.depth, record.depth, width]
  const at = (a: number, o: number) => [record.corner[0] + a * c - o * s, record.corner[1] + a * s + o * c]
  const out = 26
  const place = [(t: number) => at(t, -out), (t: number) => at(-out, t), (t: number) => at(width + out, t), (t: number) => at(t, record.depth + out)]
  // (A record to be measured lists its streets by name. A side with none is false until it is filled below.)
  const heights = SIDES.map((side, i) => (record.streets as Side[]).includes(side) && Array.from({ length: KNOTS }, (_, k) => {
    // The middle of a few, for a single step of the survey is not the street's own.
    const near = [-8, -4, 0, 4, 8].map((d) => place[i](Math.min(long[i], Math.max(0, long[i] * k / (KNOTS - 1) + d)))).map(([x, z]) => feet(Math.round(x), Math.round(z))).sort((a, b) => a - b)
    return near[2]
  })) as number[][]
  // Beside a neighbour there is no pavement to read: the ground there is taken to climb as it does along the other side.
  const [front, left] = [heights[0], heights[1] || Array(KNOTS).fill(heights[0][0])]
  heights[1] = left
  heights[2] ||= left.map((v) => v - left[0] + front[KNOTS - 1])
  heights[3] ||= front.map((v) => v - front[0] + left[KNOTS - 1])
  const foot = Math.min(...heights.flat()) - 4
  return { foot, ground: Object.fromEntries(SIDES.map((side, i) => [side, heights[i].map((v) => (v - foot) * 10)])) as HouseRecord['ground'] }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [what, where, file] = process.argv.slice(2)
  if (!where || !file || !['measure', 'write'].includes(what)) throw new Error('measure <built city> <records> | write <file> <records>')
  const records = readHouses(file)
  if (what === 'write') writeFileSync(where, encodeHouses(records))
  else {
    if (!Array.isArray(records)) throw new Error('measure requires a JSON list of house records')
    for (const r of records) {
      const core = openCore(new URL('../page/core.wasm', import.meta.url).pathname)
      loadCity(core, where, r.corner)
      Object.assign(r, measure(r, core.feet_at))
      console.log(r.id, JSON.stringify(r.ground), r.foot)
    }
    writeFileSync(file, JSON.stringify(records, null, 1).replace(/\[\s+([-\d.,\s]+?)\s+\]/g, (_, v) => `[${v.split(/,\s*/).join(', ')}]`) + '\n')
  }
}
