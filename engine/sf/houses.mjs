// Buildings that are made whole, inside and out, from a style's rules (#2580): the section `HSE1` behind the place rules.
// core/src/houses reads it, and says what a record holds.
//
//   node engine/sf/houses.mjs measure <built city> <records>   reads the pavement round each lot and writes it to the records
//   node engine/sf/houses.mjs write <file> <records>           writes the section, for core/examples/house.rs
//   node engine/sf/build.mjs --houses <records>                builds a city with them
//
// A file of records is a JSON list, one for each building: the survey's outline it stands in for (`replaces`: low x, z, high
// x, z), the lot's front corner and the other end of its front, in cells, how deep the lot is, and what is built on it. `a`
// runs from `corner` to `toward`, and the lot lies on its right hand. test/house-lamps.mjs has one written out. The lots are
// the city's own (DataSF, "Parcels - Active and Retired", public domain).
//
// There is no such list in the repository, and no release has a building of this kind: which real building gets which rules is
// to come from photographs and the city's records of that very building.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { rulesFile } from './place-rules.mjs'

export const STYLES = ['Edwardian', 'BrickCommercial', 'StuccoApartment', 'VictorianFlat', 'ModernFlat']
export const TRADES = ['grocery', 'garages', 'lobby', 'cafe', 'stoop']
export const SIDES = ['front', 'left', 'right', 'back']
export const MAX_WALL_CI = 247
export const MAX_FLOORS = 10
const KNOTS = 9
export const HOUSE_BYTES = 40 + 2 * 4 * KNOTS
export const HSX1_BYTES = 8
export const HOUSE_EXTRAS_BYTES = 16
export const HOUSE_BAY_BYTES = 12
const ORN_SECONDARY_WING = 1 << 6
export const BAY_SHAPES = ['canted', 'square', 'round']

export const GROUND_PATTERNS = ['auto', 'garage_stoop', 'court', 'shop_stair']
export const SIDE_GROUNDS = ['auto', 'plain', 'windows', 'garages', 'shop']
export const CLADDINGS = ['auto', 'brick', 'stucco', 'clapboard', 'slats', 'concrete', 'stone']
export const BAY_EXTRAS = ['auto', 'round', 'turret', 'recessed', 'plain_square']
export const ENTRY_STYLES = ['auto', 'standard', 'deco_portal', 'modern_side', 'arched_portal', 'recessed_alcove']
export const WIN_EXTRAS = ['auto', 'full_height', 'tripartite', 'arched']
export const ROOF_ACCESSES = ['auto', 'hatch', 'bulkhead']

function resolveEnumByte(value, names, label, id) {
  if (value == null) return 0
  if (Number.isInteger(value)) {
    if (value < 0 || value > 255) throw new Error(`${id}: invalid ${label} ${value}`)
    return value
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

function resolveStyle(value) {
  if (Number.isInteger(value) && value >= 0 && value < STYLES.length) return value
  if (typeof value !== 'string') return -1
  const exact = STYLES.indexOf(value)
  if (exact >= 0) return exact
  return STYLE_ALIASES.get(value.trim().toLowerCase()) ?? -1
}

function resolveTrade(value) {
  if (Number.isInteger(value) && value >= 0 && value < TRADES.length) return value
  if (typeof value !== 'string') return -1
  const exact = TRADES.indexOf(value)
  if (exact >= 0) return exact
  return TRADE_ALIASES.get(value.trim().toLowerCase()) ?? -1
}

function resolveStreets(streets, id, allowNoFront = false) {
  if (Number.isInteger(streets)) {
    if (streets < 0 || streets > 15 || (!allowNoFront && (streets & 1) === 0)) throw new Error(`${id}: invalid streets mask ${streets}`)
    return streets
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

function resolveWingSeams(seams, id) {
  if (seams == null) return 0
  if (Number.isInteger(seams)) {
    if (seams < 0 || seams > 15) throw new Error(`${id}: invalid wingSeams mask ${seams}`)
    return seams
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

function isHse1Buffer(value) {
  return Buffer.isBuffer(value) || value instanceof Uint8Array
}

function validateHse1Buffer(buf, label = 'HSE1') {
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength)
  if (bytes.length < 8 || bytes.subarray(0, 4).toString('latin1') !== 'HSE1') {
    throw new Error(`${label}: invalid HSE1 magic`)
  }
  const count = bytes.readUInt32LE(4)
  let pos = 8 + count * HOUSE_BYTES
  if (bytes.length < pos) {
    throw new Error(`${label}: expected at least ${pos} bytes for ${count} houses, got ${bytes.length}`)
  }
  let seenHsx = false, seenHsb = false
  while (pos < bytes.length) {
    if (pos + 8 > bytes.length) throw new Error(`${label}: truncated trailing section at offset ${pos}`)
    const magic = bytes.subarray(pos, pos + 4).toString('latin1')
    const n = bytes.readUInt32LE(pos + 4)
    if ((magic === 'HSX2' || magic === 'HSX1') && !seenHsx) {
      if (n !== count) throw new Error(`${label}: ${magic} count ${n} != HSE1 count ${count}`)
      const stride = magic === 'HSX2' ? HOUSE_EXTRAS_BYTES : HSX1_BYTES
      pos += 8 + n * stride
      seenHsx = true
    } else if (magic === 'HSB1' && !seenHsb) {
      pos += 8 + n * HOUSE_BAY_BYTES
      seenHsb = true
    } else {
      throw new Error(`${label}: unexpected trailing section ${JSON.stringify(magic)} at offset ${pos}`)
    }
  }
  if (pos !== bytes.length) {
    throw new Error(`${label}: trailing section length mismatch (expected ${pos}, got ${bytes.length})`)
  }
  return bytes
}

/** An outline's bounds as `houses::record::key` has them. */
function key([x0, z0, x1, z1]) {
  const corner = (v) => BigInt(v + (1 << 20)), size = (a, b) => BigInt(Math.min(2047, b - a))
  return corner(x0) << 43n | corner(z0) << 22n | size(x0, x1) << 11n | size(z0, z1)
}

const frame = (r) => {
  const along = [r.toward[0] - r.corner[0], r.toward[1] - r.corner[1]], width = Math.hypot(...along)
  return { width, c: along[0] / width, s: along[1] / width }
}

/** Strip `_w<N>` wing suffix from a house record ID to obtain its base building ID. */
export function baseHouseId(id) {
  return String(id ?? '').replace(/_w\d+$/, '')
}

/**
 * Reject JSON house packs that dropped sibling wings of a multi-part building (#2580).
 * Catches missing wings via explicit `wingCount`, `wingSeams`/`ORN_SECONDARY_WING`, `_wN` suffix gaps,
 * and (when `sourceRecords` is supplied) exact comparison against the source bake's wing sets.
 */
export function validateHouseWings(list, sourceRecords = null) {
  const byKey = new Map()
  for (const r of list) {
    const k = key(r.replaces)
    let group = byKey.get(k)
    if (!group) {
      group = []
      byKey.set(k, group)
    }
    group.push(r)
  }
  for (const [k, group] of byKey.entries()) {
    const label = baseHouseId(group[0]?.id) || k.toString(16).padStart(16, '0')
    const declaredCounts = new Set()
    let hasMultiSignal = false
    const wingIndices = []
    for (const r of group) {
      const wc = r.wingCount ?? r.wing_count
      if (wc != null) {
        if (!Number.isInteger(wc) || wc < 1) throw new Error(`${r.id}: invalid wingCount ${wc}`)
        declaredCounts.add(wc)
        if (wc > 1) hasMultiSignal = true
      }
      const seams = resolveWingSeams(r.wingSeams ?? r.wing_seams ?? 0, r.id)
      const orn = r.ornament ?? 0
      if (seams !== 0 || (orn & ORN_SECONDARY_WING) !== 0) hasMultiSignal = true
      const m = String(r.id ?? '').match(/_w(\d+)$/)
      wingIndices.push(m ? Number(m[1]) : 0)
    }
    if (declaredCounts.size > 1) {
      throw new Error(`${label}: inconsistent wingCount values across sibling wings (${[...declaredCounts].join(', ')})`)
    }
    if (declaredCounts.size === 1) {
      const expected = [...declaredCounts][0]
      if (group.length !== expected) {
        throw new Error(`${label}: incomplete multi-wing building (expected ${expected} wings, found ${group.length}: ${group.map((r) => r.id).join(', ')})`)
      }
    }
    if (hasMultiSignal && group.length < 2) {
      throw new Error(`${label}: incomplete multi-wing building (only 1 wing present with wingSeams/secondary/wingCount flag)`)
    }
    if (wingIndices.some((idx) => idx > 0)) {
      const sorted = [...wingIndices].sort((a, b) => a - b)
      for (let i = 0; i < sorted.length; i++) {
        if (sorted[i] !== i) {
          throw new Error(`${label}: non-contiguous or missing wing index (have [${sorted.join(', ')}] for ${group.map((r) => r.id).join(', ')})`)
        }
      }
    }
  }
  if (sourceRecords) {
    const srcByKey = new Map()
    for (const r of sourceRecords) {
      const k = key(r.replaces)
      let ids = srcByKey.get(k)
      if (!ids) {
        ids = new Set()
        srcByKey.set(k, ids)
      }
      ids.add(String(r.id))
    }
    for (const [k, group] of byKey.entries()) {
      const want = srcByKey.get(k)
      if (!want) continue
      const have = new Set(group.map((r) => String(r.id)))
      const missing = [...want].filter((id) => !have.has(id))
      if (missing.length > 0) {
        const label = baseHouseId(group[0]?.id) || k.toString(16).padStart(16, '0')
        throw new Error(`${label}: missing ${missing.length} wing(s) vs source bake (${missing.join(', ')})`)
      }
    }
  }
}

export function encodeHouses(records) {
  if (isHse1Buffer(records)) return Buffer.from(validateHse1Buffer(records))
  const list = Array.isArray(records) ? records : (Array.isArray(records?.houses) ? records.houses : null)
  if (!list) throw new Error('encodeHouses expects a JSON array of records or a pre-encoded HSE1 buffer')
  validateHouseWings(list)
  const out = Buffer.alloc(8 + list.length * HOUSE_BYTES)
  out.write('HSE1', 'latin1')
  out.writeUInt32LE(list.length, 4)
  let anyExtras = false
  const extrasRows = new Array(list.length)
  const bayRows = []
  list.forEach((r, i) => {
    const at = 8 + i * HOUSE_BYTES, { width, c, s } = frame(r)
    const [style, trade] = [resolveStyle(r.style), resolveTrade(r.trade)]
    if (style < 0 || trade < 0 || !r.ground) throw new Error(`${r.id}: no such style or trade, or its ground was not measured`)
    const floors = r.floors
    if (!Number.isInteger(floors) || floors < 0 || floors > MAX_FLOORS) {
      throw new Error(`${r.id}: floors must be an integer in 0..=${MAX_FLOORS}, got ${floors}`)
    }
    const roofExtra = r.roofExtra ?? r.roof_extra ?? 0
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
    const roofAccess = resolveEnumByte(r.roofAccess ?? r.roof_access, ROOF_ACCESSES, 'roofAccess', r.id)
    const shopUnits = r.shopUnits ?? r.shop_units ?? 0
    if (!Number.isInteger(roofExtra) || roofExtra < 0 || roofExtra > 255) throw new Error(`${r.id}: invalid roofExtra ${roofExtra}`)
    if (!Number.isInteger(ornament) || ornament < 0 || ornament > 255) throw new Error(`${r.id}: invalid ornament ${ornament}`)
    if (!Number.isInteger(bayCols) || bayCols < 0 || bayCols > 255) throw new Error(`${r.id}: invalid bayCols ${bayCols}`)
    if (!Number.isInteger(trimCi) || trimCi < 0 || trimCi > MAX_WALL_CI) throw new Error(`${r.id}: trimCi must be in 0..=${MAX_WALL_CI}, got ${trimCi}`)
    if (!Number.isInteger(shopBays) || shopBays < 0 || shopBays > 255) throw new Error(`${r.id}: invalid shopBays ${shopBays}`)
    if (!Number.isInteger(ornament2) || ornament2 < 0 || ornament2 > 255) throw new Error(`${r.id}: invalid ornament2 ${ornament2}`)
    if (!Number.isInteger(baseCi) || baseCi < 0 || baseCi > MAX_WALL_CI) throw new Error(`${r.id}: baseCi must be in 0..=${MAX_WALL_CI}, got ${baseCi}`)
    if (roofAccess > 2) throw new Error(`${r.id}: invalid roofAccess ${roofAccess}`)
    if (!Number.isInteger(shopUnits) || shopUnits < 0 || shopUnits > 8) throw new Error(`${r.id}: invalid shopUnits ${shopUnits}`)
    if (roofExtra || ornament || bayCols || trimCi || wingSeams || shopBays
      || groundPattern || sideGround || cladding || bayExtra || ornament2 || entryStyle || baseCi || winExtra || roofAccess || shopUnits) {
      anyExtras = true
    }
    extrasRows[i] = [
      roofExtra, ornament, bayCols, trimCi, wingSeams, shopBays,
      groundPattern, sideGround, cladding, bayExtra, ornament2, entryStyle, baseCi, winExtra, roofAccess,
      shopUnits,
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
    if (Array.isArray(r.bays) && r.bays.length > 0) {
      for (const b of r.bays) {
        const sideIdx = typeof b.side === 'number' ? b.side : SIDES.indexOf(String(b.side ?? '').toLowerCase())
        const shapeIdx = typeof b.shape === 'number' ? b.shape : BAY_SHAPES.indexOf(String(b.shape ?? '').toLowerCase())
        const atCm = Math.round(Number(b.at) * 10)
        const wCm = Math.round(Number(b.w) * 10)
        const outCm = Math.round(Number(b.out) * 10)
        if (sideIdx < 0 || sideIdx > 3) throw new Error(`${r.id}: invalid bay side ${JSON.stringify(b.side)}`)
        if (shapeIdx < 0 || shapeIdx > 2) throw new Error(`${r.id}: invalid bay shape ${JSON.stringify(b.shape)}`)
        if (!Number.isFinite(atCm) || atCm < 0 || atCm > 8000 || wCm < 80 || wCm > 600 || outCm < 30 || outCm > 200) {
          throw new Error(`${r.id}: bay dimensions out of range (${atCm}, ${wCm}, ${outCm} cm)`)
        }
        bayRows.push([i, sideIdx, shapeIdx, atCm, wCm, outCm])
      }
    }
  })
  const parts = [out]
  if (anyExtras) {
    const hsx = Buffer.alloc(8 + list.length * HOUSE_EXTRAS_BYTES)
    hsx.write('HSX2', 'latin1')
    hsx.writeUInt32LE(list.length, 4)
    for (let i = 0; i < list.length; i++) {
      const row = extrasRows[i], at = 8 + i * HOUSE_EXTRAS_BYTES
      for (let j = 0; j < HOUSE_EXTRAS_BYTES; j++) hsx.writeUInt8(row[j], at + j)
    }
    parts.push(hsx)
  }
  if (bayRows.length > 0) {
    const hsb = Buffer.alloc(8 + bayRows.length * HOUSE_BAY_BYTES)
    hsb.write('HSB1', 'latin1')
    hsb.writeUInt32LE(bayRows.length, 4)
    for (let k = 0; k < bayRows.length; k++) {
      const [houseIdx, sideIdx, shapeIdx, atCm, wCm, outCm] = bayRows[k]
      const at = 8 + k * HOUSE_BAY_BYTES
      hsb.writeUInt32LE(houseIdx, at)
      hsb.writeUInt8(sideIdx, at + 4)
      hsb.writeUInt8(shapeIdx, at + 5)
      hsb.writeUInt16LE(atCm, at + 6)
      hsb.writeUInt16LE(wCm, at + 8)
      hsb.writeUInt16LE(outCm, at + 10)
    }
    parts.push(hsb)
  }
  return parts.length === 1 ? out : Buffer.concat(parts)
}

export function readHouses(file) {
  const raw = readFileSync(file)
  if (raw.length >= 4 && raw.subarray(0, 4).toString('latin1') === 'HSE1') {
    return validateHse1Buffer(raw, String(file))
  }
  const parsed = JSON.parse(raw.toString('utf8'))
  if (Array.isArray(parsed)) return parsed
  if (parsed && Array.isArray(parsed.houses)) return parsed.houses
  throw new Error(`${file}: expected a JSON array of house records or a binary HSE1 pack`)
}

/** The core by itself, with the finer cells on. */
export function openCore(path) {
  const { exports: core } = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(path)), {})
  core.bay_begin()
  core.fine_cells(1)
  return core
}

export function give(core, bytes, take, name) {
  const at = core.bay_room(bytes.length)
  new Uint8Array(core.memory.buffer, at, bytes.length).set(bytes)
  if (take() < 0) throw new Error(`the core refused ${name}`)
}

/** Loads the tiles of a built city round a place, in cells, with the rules it ships. */
function loadCity(core, dist, [x, z]) {
  const pointer = JSON.parse(readFileSync(join(dist, 'sf/current.json'), 'utf8'))
  const manifest = join(dist, 'sf', pointer.manifest)
  const { tiles } = JSON.parse(readFileSync(manifest, 'utf8')).levels.find((l) => l.level === 0)
  for (const [name, take] of [['kerbs.bin', core.bay_kerbs], ['bridges.bin', core.bay_bridges]]) {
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
export function measure(record, feet) {
  const { width, c, s } = frame(record), long = [width, record.depth, record.depth, width]
  const at = (a, o) => [record.corner[0] + a * c - o * s, record.corner[1] + a * s + o * c]
  const out = 26
  const place = [(t) => at(t, -out), (t) => at(-out, t), (t) => at(width + out, t), (t) => at(t, record.depth + out)]
  const heights = SIDES.map((side, i) => record.streets.includes(side) && Array.from({ length: KNOTS }, (_, k) => {
    // The middle of a few, for a single step of the survey is not the street's own.
    const near = [-8, -4, 0, 4, 8].map((d) => place[i](Math.min(long[i], Math.max(0, long[i] * k / (KNOTS - 1) + d)))).map(([x, z]) => feet(Math.round(x), Math.round(z))).sort((a, b) => a - b)
    return near[2]
  }))
  // Beside a neighbour there is no pavement to read: the ground there is taken to climb as it does along the other side.
  const [front, left] = [heights[0], heights[1] || Array(KNOTS).fill(heights[0][0])]
  heights[1] = left
  heights[2] ||= left.map((v) => v - left[0] + front[KNOTS - 1])
  heights[3] ||= front.map((v) => v - front[0] + left[KNOTS - 1])
  const foot = Math.min(...heights.flat()) - 4
  return { foot, ground: Object.fromEntries(SIDES.map((side, i) => [side, heights[i].map((v) => (v - foot) * 10)])) }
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
