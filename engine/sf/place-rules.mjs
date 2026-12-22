// San Francisco streamed world rules & facade override pack (`WRL1`, #1505).
// Moved out of `engine/core/src/bay/` so `core.wasm` carries zero hardcoded SF
// palette overrides or building coordinates. Loaded at runtime via `world_rules_load`.

import { readFileSync } from 'node:fs'

const MAGIC_WRL1 = 0x314c5257 // 'WRL1'
const WRL1_VERSION = 1

const grey = (step) => 1 + Math.min(step, 14)
const colour = (hue, tone) => 16 + (hue % 24) * 10 + (tone % 10)
const bitmask = (indices) => indices.reduce((m, i) => (m | (1 << i)) >>> 0, 0)

/** San Francisco Style C palette & facade overrides (`WRL1`). */
export const SF_PLACE_RULES = {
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
export function reviewedLots(tiles) {
  const lots = []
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

// Only the digest comes from a release pointer, never a relative path.
export function rulesFile(pointer) {
  if (pointer.rulesSha256 == null) return 'rules.bin'
  if (!/^[a-f0-9]{64}$/.test(pointer.rulesSha256)) throw Error('invalid place rules digest')
  return `rules-${pointer.rulesSha256}.bin`
}

/** Encodes a place rules object into compact little-endian `WRL1` binary bytes. */
export function encodePlaceRules(rules = SF_PLACE_RULES) {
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
export function placeRulesBin(tiles) {
  if (!tiles) return encodePlaceRules()
  return encodePlaceRules({ ...SF_PLACE_RULES, clearedLots: reviewedLots(tiles), noShops: noShops() })
}

/** Stages and loads SF's streamed `WRL1` rules into a Wasm core instance. */
export function loadPlaceRulesInto(core) {
  if (typeof core.world_rules_load !== 'function') return 0
  const bytes = placeRulesBin()
  const ptr = core.bay_room(bytes.length)
  new Uint8Array(core.memory.buffer, ptr, bytes.length).set(bytes)
  const n = core.world_rules_load()
  if (n < 0) throw new Error('world_rules_load rejected SF WRL1 pack')
  return n
}
