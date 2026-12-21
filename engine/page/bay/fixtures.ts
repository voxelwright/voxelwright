import { createFixtureLedger, type FixtureLedger, type TileHold } from '../bay-tiles.ts'
import type { TileBuffer } from './context.ts'

/** Overhead catenary wire spans `[ax, ay, az, bx, by, bz, sagCells, radiusCells]` (world cells) bucketed into 125 m spatial cells (#836). */
const WIRE_CELL = 1250
const WIRE_DARK_KIND = 12 | (14 << 8)
const WIRE_MAX_RADIUS = 3
const WIRE_MIN_CLEARANCE = 45
const WIRE_MAGIC = 0x52574653 // 'SFWR'
const WIRE_VERSION = 1
const WIRE_RECORD_BYTES = 28
const WIRE_FLOATS = 8

/**
 * Strips voxelized overhead cable segments (`r <= 3 && mat === DARK`) from a `.bay` tile's `SFST` trailer while
 * keeping all poles, crossarms, lamps, signs, hydrants, and any trailing `SFPT` wall paint intact (#836).
 */
export function stripWireFixtures(body: ArrayBuffer): ArrayBuffer {
  if (body.byteLength < 72) return body
  const view = new DataView(body)
  if (view.getInt32(0, true) !== 0x31594142) return body
  const gw = view.getInt32(20, true), tstep = view.getInt32(32, true), tw = tstep > 0 ? view.getInt32(36, true) : 0
  const nb = view.getInt32(48, true), nv = view.getInt32(52, true), nt = view.getInt32(56, true)
  const flags = view.getInt32(60, true)
  if (gw <= 1 || gw > 8192 || tw < 0 || tw > 8192 || nb < 0 || nv < 0 || nt < 0) return body
  const samples = tw * tw, topBytes = samples * 2
  const from = 64 + gw * gw * 2 + topBytes + samples + samples + ((flags & 1) === 1 ? topBytes : 0) + nb * 24 + nv * 12 + nt * 16
  if (from + 8 > body.byteLength) return body
  const src = new Uint8Array(body)
  if (src[from] !== 0x53 || src[from + 1] !== 0x46 || src[from + 2] !== 0x53 || src[from + 3] !== 0x54) return body
  const n = view.getUint32(from + 4, true)
  const sfstEnd = from + 8 + n * 32
  if (sfstEnd > body.byteLength) return body
  let kept = 0
  for (let i = 0, o = from + 8; i < n; i++, o += 32) {
    const r = view.getInt32(o + 24, true)
    const mat = view.getInt32(o + 28, true)
    if (!(r <= WIRE_MAX_RADIUS && mat === WIRE_DARK_KIND)) kept++
  }
  if (kept === n) return body
  const tailBytes = body.byteLength - sfstEnd
  const newSfstBytes = kept > 0 ? 8 + kept * 32 : 0
  const out = new ArrayBuffer(from + newSfstBytes + tailBytes)
  const dst = new Uint8Array(out)
  dst.set(src.subarray(0, from), 0)
  if (kept > 0) {
    dst[from] = 0x53; dst[from + 1] = 0x46; dst[from + 2] = 0x53; dst[from + 3] = 0x54
    new DataView(out).setUint32(from + 4, kept, true)
    let w = from + 8
    for (let i = 0, o = from + 8; i < n; i++, o += 32) {
      const r = view.getInt32(o + 24, true)
      const mat = view.getInt32(o + 28, true)
      if (r <= WIRE_MAX_RADIUS && mat === WIRE_DARK_KIND) continue
      dst.set(src.subarray(o, o + 32), w)
      w += 32
    }
  }
  if (tailBytes > 0) dst.set(src.subarray(sfstEnd), from + newSfstBytes)
  return out
}

/**
 * Peels overlapping collinear duplicate wire chains from their free (`degree <= 1`) ends (#836).
 * Overlapping OSM trolleybus relations often emit two slightly longitudinally shifted 12 m chains
 * along the exact same 3D cable (`< 0.25 m` lateral/vertical offset), creating dangling stubs and
 * double-vision forks where one chain starts mid-block. Peeling only from `degree <= 1` endpoints
 * removes the duplicate chain cleanly while never breaking continuous wires or merging real `0.6 m`
 * parallel twin trolley wires. Mutates and returns `flat`.
 */
export function peelCollinearWireDuplicates(flat: number[]): number[] {
  const n = (flat.length / WIRE_FLOATS) | 0
  if (n < 2) return flat
  const ux = new Float64Array(n), uy = new Float64Array(n), uz = new Float64Array(n), lens = new Float64Array(n)
  const alive = new Uint8Array(n)
  const aKeys = new Array<string>(n), bKeys = new Array<string>(n)
  const deg = new Map<string, number>()
  const grid = new Map<string, number[]>()
  const CELL = 256 // 25.6 m spatial bucket for O(1) neighbor checks
  for (let i = 0; i < n; i++) {
    const o = i * WIRE_FLOATS
    const ax = flat[o], ay = flat[o + 1], az = flat[o + 2]
    const bx = flat[o + 3], by = flat[o + 4], bz = flat[o + 5]
    const dx = bx - ax, dy = by - ay, dz = bz - az
    const len = Math.hypot(dx, dy, dz) || 1
    ux[i] = dx / len; uy[i] = dy / len; uz[i] = dz / len; lens[i] = len
    alive[i] = 1
    const ak = `${Math.round(ax)},${Math.round(ay)},${Math.round(az)}`
    const bk = `${Math.round(bx)},${Math.round(by)},${Math.round(bz)}`
    aKeys[i] = ak; bKeys[i] = bk
    deg.set(ak, (deg.get(ak) ?? 0) + 1)
    deg.set(bk, (deg.get(bk) ?? 0) + 1)
    const gx0 = Math.floor(Math.min(ax, bx) / CELL), gx1 = Math.floor(Math.max(ax, bx) / CELL)
    const gz0 = Math.floor(Math.min(az, bz) / CELL), gz1 = Math.floor(Math.max(az, bz) / CELL)
    for (let gz = gz0; gz <= gz1; gz++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        const gk = `${gx}_${gz}`
        let list = grid.get(gk)
        if (!list) { list = []; grid.set(gk, list) }
        list.push(i)
      }
    }
  }
  const perpMax2 = 2.5 * 2.5 // 0.25 m lateral/vertical tolerance (twin trolley wires are ~0.6 m apart)
  let droppedAny = false
  for (let pass = 0; pass < 24; pass++) {
    let droppedPass = 0
    for (let i = 0; i < n; i++) {
      if (!alive[i]) continue
      const da = deg.get(aKeys[i]) ?? 0
      const db = deg.get(bKeys[i]) ?? 0
      if (da > 1 && db > 1) continue
      const oi = i * WIRE_FLOATS
      const ax = flat[oi], ay = flat[oi + 1], az = flat[oi + 2]
      const bx = flat[oi + 3], by = flat[oi + 4], bz = flat[oi + 5]
      const mx = (ax + bx) * 0.5, mz = (az + bz) * 0.5
      const candidates = grid.get(`${Math.floor(mx / CELL)}_${Math.floor(mz / CELL)}`)
      if (!candidates) continue
      let dup = false
      for (let c = 0; c < candidates.length; c++) {
        const j = candidates[c]
        if (j === i || !alive[j]) continue
        const dot = ux[i] * ux[j] + uy[i] * uy[j] + uz[i] * uz[j]
        if (Math.abs(dot) < 0.992) continue
        const oj = j * WIRE_FLOATS
        const jx = flat[oj], jy = flat[oj + 1], jz = flat[oj + 2]
        const rx = ax - jx, ry = ay - jy, rz = az - jz
        const ta = rx * ux[j] + ry * uy[j] + rz * uz[j]
        const px = rx - ta * ux[j], py = ry - ta * uy[j], pz = rz - ta * uz[j]
        if (px * px + py * py + pz * pz > perpMax2) continue
        const tb = (bx - jx) * ux[j] + (by - jy) * uy[j] + (bz - jz) * uz[j]
        const lo = Math.min(ta, tb), hi = Math.max(ta, tb)
        const overlap = Math.min(hi, lens[j]) - Math.max(lo, 0)
        if (overlap > 0.45 * Math.min(lens[i], lens[j])) { dup = true; break }
      }
      if (dup) {
        alive[i] = 0
        deg.set(aKeys[i], da - 1)
        deg.set(bKeys[i], db - 1)
        droppedPass++
        droppedAny = true
      }
    }
    if (!droppedPass) break
  }
  if (!droppedAny) return flat
  let w = 0
  for (let i = 0; i < n; i++) {
    if (!alive[i]) continue
    const o = i * WIRE_FLOATS
    if (w !== o) {
      for (let k = 0; k < WIRE_FLOATS; k++) flat[w + k] = flat[o + k]
    }
    w += WIRE_FLOATS
  }
  flat.length = w
  return flat
}

export function createFixtures(tiles: TileHold) {
  /**
   * The tiles whose lamps and lines are known, the first read first. They outlive the tile's bytes: those go when the page
   * holds too many of them, and the street they were of is still drawn, so its wires went out of the sky over it (#1450).
   */
  const fixtures: FixtureLedger = createFixtureLedger({
    extract: (name, body) => { extractLamps(name, body); extractWires(name, body) },
    evict: (name) => { evictLamps(name); evictWires(name) },
    held: (name) => tiles.has(name) || tiles.has('raw:' + name),
    cap: 400,
  })
  const fit = (name: string, body: ArrayBuffer | null, contentHash?: string) => fixtures.fit(name, body, contentHash)
  /** Street-lamp head positions `[x, y, z, ...]` (world cells) bucketed into 125 m spatial cells for O(9) lookup. */
  const LAMP_CELL = 1250
  const lampTiles = new Map<string, string[]>()
  const lampBuckets = new Map<string, Map<string, Float32Array>>()
  const LAMP_KIND = 15 | (46 << 8)
  function evictLamps(name: string) {
    const keys = lampTiles.get(name)
    if (!keys) return
    lampTiles.delete(name)
    for (let i = 0; i < keys.length; i++) {
      const b = lampBuckets.get(keys[i])
      if (b) { b.delete(name); if (b.size === 0) lampBuckets.delete(keys[i]) }
    }
  }
  function extractLamps(name: string, body: TileBuffer | null) {
    if (!body || body.byteLength < 72 || lampTiles.has(name)) return
    const view = new DataView(body)
    if (view.getInt32(0, true) !== 0x31594142) return
    const gw = view.getInt32(20, true), tstep = view.getInt32(32, true), tw = tstep > 0 ? view.getInt32(36, true) : 0
    const nb = view.getInt32(48, true), nv = view.getInt32(52, true), nt = view.getInt32(56, true)
    const flags = view.getInt32(60, true)
    if (gw <= 1 || gw > 8192 || tw < 0 || tw > 8192 || nb < 0 || nv < 0 || nt < 0) return
    const samples = tw * tw, topBytes = samples * 2
    let from = 64 + gw * gw * 2 + topBytes + samples + samples + ((flags & 1) === 1 ? topBytes : 0) + nb * 24 + nv * 12 + nt * 16
    if (from + 8 > body.byteLength) return
    const b = new Uint8Array(body)
    if (b[from] !== 0x53 || b[from + 1] !== 0x46 || b[from + 2] !== 0x53 || b[from + 3] !== 0x54) return
    const n = view.getUint32(from + 4, true)
    if (from + 8 + n * 32 > body.byteLength) return
    const perCell = new Map<string, number[]>()
    for (let i = 0, o = from + 8; i < n; i++, o += 32) {
      if (view.getInt32(o + 28, true) !== LAMP_KIND) continue
      const x = (view.getInt32(o, true) + view.getInt32(o + 12, true)) * 0.5
      const y = (view.getInt32(o + 4, true) + view.getInt32(o + 16, true)) * 0.5
      const z = (view.getInt32(o + 8, true) + view.getInt32(o + 20, true)) * 0.5
      const ck = `${Math.floor(x / LAMP_CELL)}_${Math.floor(z / LAMP_CELL)}`
      let list = perCell.get(ck)
      if (!list) { list = []; perCell.set(ck, list) }
      list.push(x, y, z)
    }
    storeLampBuckets(name, perCell)
  }
  function storeLampBuckets(name: string, perCell: Map<string, number[]>) {
    if (!perCell.size) return
    const touched: string[] = []
    for (const [ck, pts] of perCell) {
      touched.push(ck)
      let bucket = lampBuckets.get(ck)
      if (!bucket) { bucket = new Map(); lampBuckets.set(ck, bucket) }
      bucket.set(name, new Float32Array(pts))
    }
    lampTiles.set(name, touched)
  }
  const lampScratch: number[] = []
  /** Nearby San Francisco street-lamp head positions `[x, y, z, ...]` (world cells) within `radius` of `(x, z)`. */
  function streetLamps(x: number, z: number, radius: number): readonly number[] {
    lampScratch.length = 0
    if (!lampBuckets.size) return lampScratch
    const r2 = radius * radius
    const gx0 = Math.floor((x - radius) / LAMP_CELL), gx1 = Math.floor((x + radius) / LAMP_CELL)
    const gz0 = Math.floor((z - radius) / LAMP_CELL), gz1 = Math.floor((z + radius) / LAMP_CELL)
    for (let gz = gz0; gz <= gz1; gz++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        const bucket = lampBuckets.get(`${gx}_${gz}`)
        if (!bucket) continue
        for (const a of bucket.values()) {
          for (let i = 0; i < a.length; i += 3) {
            const lx = a[i], lz = a[i + 2]
            const dx = lx - x, dz = lz - z
            if (dx * dx + dz * dz > r2) continue
            let dup = false
            for (let j = 0; j < lampScratch.length; j += 3) {
              const ux = lampScratch[j] - lx, uz = lampScratch[j + 2] - lz
              if (ux * ux + uz * uz < 400) { dup = true; break }
            }
            if (!dup) lampScratch.push(lx, a[i + 1], lz)
          }
        }
      }
    }
    return lampScratch
  }
  const wireTiles = new Map<string, string[]>()
  const wireBuckets = new Map<string, Map<string, Float64Array>>()
  let wireRevision = 0
  // The poles as the bake has them, four numbers each (`tieWires`): the core may have stood one elsewhere.
  const wireMasts = new Map<string, number[]>()

  function evictWires(name: string) {
    wireMasts.delete(name)
    const keys = wireTiles.get(name)
    if (!keys) return
    wireTiles.delete(name)
    for (let i = 0; i < keys.length; i++) {
      const b = wireBuckets.get(keys[i])
      if (b) { b.delete(name); if (b.size === 0) wireBuckets.delete(keys[i]) }
    }
    wireRevision++
  }

  function storeWireBuckets(name: string, perCell: Map<string, number[]>) {
    if (!perCell.size) return
    const touched: string[] = []
    for (const [ck, spans] of perCell) {
      touched.push(ck)
      let bucket = wireBuckets.get(ck)
      if (!bucket) { bucket = new Map(); wireBuckets.set(ck, bucket) }
      bucket.set(name, new Float64Array(spans))
    }
    wireTiles.set(name, touched)
    wireRevision++
  }

  /** Parses compact `SFWR` catenary wire binary metadata into spatial buckets (for wire-free future tiles or standalone tests). */
  function loadWireSpans(name: string, body: ArrayBuffer | null): number {
    if (!body || body.byteLength < 12) return 0
    if (wireTiles.has(name)) evictWires(name)
    const view = new DataView(body)
    if (view.getUint32(0, true) !== WIRE_MAGIC || view.getUint32(4, true) !== WIRE_VERSION) return 0
    const count = view.getUint32(8, true)
    if (12 + count * WIRE_RECORD_BYTES > body.byteLength) return 0
    const perCell = new Map<string, number[]>()
    for (let i = 0, o = 12; i < count; i++, o += WIRE_RECORD_BYTES) {
      const ax = view.getInt32(o, true), ay = view.getInt32(o + 4, true), az = view.getInt32(o + 8, true)
      const bx = view.getInt32(o + 12, true), by = view.getInt32(o + 16, true), bz = view.getInt32(o + 20, true)
      const sagCells = view.getUint16(o + 24, true) * 0.01
      const flags = view.getUint16(o + 26, true)
      const radiusMm = (flags >> 4) & 0xff
      const radiusCells = (radiusMm > 0 ? radiusMm : 15) * 0.01
      const mx = (ax + bx) * 0.5, mz = (az + bz) * 0.5
      const ck = `${Math.floor(mx / WIRE_CELL)}_${Math.floor(mz / WIRE_CELL)}`
      let list = perCell.get(ck)
      if (!list) { list = []; perCell.set(ck, list) }
      list.push(ax, ay, az, bx, by, bz, sagCells, radiusCells)
    }
    storeWireBuckets(name, perCell)
    return count
  }
  function extractWires(name: string, body: ArrayBuffer | null) {
    if (!body || body.byteLength < 72 || wireTiles.has(name)) return
    const view = new DataView(body)
    if (view.getInt32(0, true) !== 0x31594142) return
    const gstep = view.getInt32(16, true), gw = view.getInt32(20, true)
    const gx0 = view.getInt32(24, true), gz0 = view.getInt32(28, true)
    const tstep = view.getInt32(32, true), tw = tstep > 0 ? view.getInt32(36, true) : 0
    const nb = view.getInt32(48, true), nv = view.getInt32(52, true), nt = view.getInt32(56, true)
    const flags = view.getInt32(60, true)
    if (gw <= 1 || gw > 8192 || gstep <= 0 || tw < 0 || tw > 8192 || nb < 0 || nv < 0 || nt < 0) return
    const samples = tw * tw, topBytes = samples * 2
    let from = 64 + gw * gw * 2 + topBytes + samples + samples + ((flags & 1) === 1 ? topBytes : 0) + nb * 24 + nv * 12 + nt * 16
    if (from + 8 > body.byteLength) return
    const b = new Uint8Array(body)

    // Check optional SFST trailer for inline cable segments (existing SF releases).
    const raw: number[][] = [], masts: number[] = []
    if (b[from] === 0x53 && b[from + 1] === 0x46 && b[from + 2] === 0x53 && b[from + 3] === 0x54) {
      const n = view.getUint32(from + 4, true)
      const sfstEnd = from + 8 + n * 32
      if (sfstEnd > body.byteLength) return
      for (let i = 0, o = from + 8; i < n; i++, o += 32) {
        const r = view.getInt32(o + 24, true)
        const mat = view.getInt32(o + 28, true)
        if (r === 14 || r === 16) {
          const x = view.getInt32(o, true), y = view.getInt32(o + 4, true), z = view.getInt32(o + 8, true), high = view.getInt32(o + 16, true) - y
          if (high >= 40 && x === view.getInt32(o + 12, true) && z === view.getInt32(o + 20, true)) masts.push(x, y, z, high)
        }
        if (r > WIRE_MAX_RADIUS || mat !== WIRE_DARK_KIND) continue
        const ax = view.getInt32(o, true), ay = view.getInt32(o + 4, true), az = view.getInt32(o + 8, true)
        const bx = view.getInt32(o + 12, true), by = view.getInt32(o + 16, true), bz = view.getInt32(o + 20, true)
        if (ax === bx && ay === by && az === bz) continue
        raw.push([ax, ay, az, bx, by, bz])
      }
      from = sfstEnd
    }
    if (masts.length) wireMasts.set(name, masts)

    // Also support future tiles carrying an explicit SFWR trailer directly after SFST.
    if (raw.length === 0 && from + 12 <= body.byteLength && view.getUint32(from, true) === WIRE_MAGIC) {
      loadWireSpans(name, body.slice(from))
      return
    }
    if (!raw.length) return

    const groundAt = (x: number, z: number) => {
      const i = Math.max(0, Math.min(gw - 1, Math.round((x - gx0) / gstep)))
      const j = Math.max(0, Math.min(gw - 1, Math.round((z - gz0) / gstep)))
      return view.getInt16(64 + (j * gw + i) * 2, true)
    }

    const adj = new Map<string, [number, number, number, number][]>()
    for (let i = 0; i < raw.length; i++) {
      const s = raw[i]
      const ka = `${s[0]},${s[1]},${s[2]}`, kb = `${s[3]},${s[4]},${s[5]}`
      let la = adj.get(ka); if (!la) { la = []; adj.set(ka, la) }
      la.push([i, s[3], s[4], s[5]])
      let lb = adj.get(kb); if (!lb) { lb = []; adj.set(kb, lb) }
      lb.push([i, s[0], s[1], s[2]])
    }

    const used = new Uint8Array(raw.length)
    const perCell = new Map<string, number[]>()
    const emit = (ax: number, ay: number, az: number, bx: number, by: number, bz: number, sagCells: number, radiusCells: number) => {
      const len = Math.hypot(bx - ax, bz - az)
      if (len < 1) return
      const ga = groundAt(ax, az), gb = groundAt(bx, bz), gm = groundAt((ax + bx) * 0.5, (az + bz) * 0.5)
      if (Math.min(ay - ga, by - gb) < WIRE_MIN_CLEARANCE - 10) return
      const midY = (ay + by) * 0.5
      const maxSag = Math.max(0.1, midY - (gm + WIRE_MIN_CLEARANCE))
      const clampedSag = Math.min(sagCells, maxSag)
      let x0 = ax, y0 = ay, z0 = az, x1 = bx, y1 = by, z1 = bz
      if (x1 < x0 || (x1 === x0 && (z1 < z0 || (z1 === z0 && y1 < y0)))) {
        x0 = bx; y0 = by; z0 = bz; x1 = ax; y1 = ay; z1 = az
      }
      const ck = `${Math.floor(((x0 + x1) * 0.5) / WIRE_CELL)}_${Math.floor(((z0 + z1) * 0.5) / WIRE_CELL)}`
      let list = perCell.get(ck)
      if (!list) { list = []; perCell.set(ck, list) }
      list.push(x0, y0, z0, x1, y1, z1, clampedSag, radiusCells)
    }

    // Collapse V-midpoint lidar spans into smooth pole-to-pole catenary curves.
    for (const [k, links] of adj) {
      if (links.length !== 2) continue
      const [i0, ax, ay, az] = links[0]
      const [i1, bx, by, bz] = links[1]
      if (used[i0] || used[i1] || (ax === bx && ay === by && az === bz)) continue
      const parts = k.split(',')
      const mx = Number(parts[0]), my = Number(parts[1]), mz = Number(parts[2])
      const ex = 0.5 * (ax + bx), ey = 0.5 * (ay + by), ez = 0.5 * (az + bz)
      if (Math.abs(mx - ex) <= 2.5 && Math.abs(mz - ez) <= 2.5 && my < ey - 2.0 && Math.hypot(bx - ax, bz - az) >= 20) {
        used[i0] = 1; used[i1] = 1
        emit(ax, ay, az, bx, by, bz, ey - my, 0.16)
      }
    }

    for (let i = 0; i < raw.length; i++) {
      if (used[i]) continue
      const s = raw[i]
      const len = Math.hypot(s[3] - s[0], s[5] - s[2])
      const sagCells = Math.max(0.12, Math.min(3.2, len * len * 0.000025))
      emit(s[0], s[1], s[2], s[3], s[4], s[5], sagCells, 0.15)
    }

    storeWireBuckets(name, perCell)
  }

  const wireScratch: number[] = []
  const wireSeen = new Set<string>()
  /** Monotonic revision incremented whenever streamed L0 wire spans are extracted or evicted. */
  function overheadWiresRevision(): number { return wireRevision }
  /**
   * Deduplicated nearby San Francisco overhead catenary wire spans within `radius` cells of `(x, z)`.
   * Flat stride-8 tuple list: `[ax, ay, az, bx, by, bz, sagCells, radiusCells, ...]`.
   */
  function overheadWires(x: number, z: number, radius: number): readonly number[] {
    wireScratch.length = 0
    if (!wireBuckets.size) return wireScratch
    wireSeen.clear()
    const r2 = radius * radius
    const gx0 = Math.floor((x - radius) / WIRE_CELL), gx1 = Math.floor((x + radius) / WIRE_CELL)
    const gz0 = Math.floor((z - radius) / WIRE_CELL), gz1 = Math.floor((z + radius) / WIRE_CELL)
    for (let gz = gz0; gz <= gz1; gz++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        const bucket = wireBuckets.get(`${gx}_${gz}`)
        if (!bucket) continue
        for (const a of bucket.values()) {
          for (let i = 0; i < a.length; i += WIRE_FLOATS) {
            const ax = a[i], ay = a[i + 1], az = a[i + 2]
            const bx = a[i + 3], by = a[i + 4], bz = a[i + 5]
            const mx = (ax + bx) * 0.5 - x, mz = (az + bz) * 0.5 - z
            if (mx * mx + mz * mz > r2) continue
            const key = `${ax},${ay},${az}|${bx},${by},${bz}`
            if (wireSeen.has(key)) continue
            wireSeen.add(key)
            wireScratch.push(ax, ay, az, bx, by, bz, a[i + 6], a[i + 7])
          }
        }
      }
    }
    return peelCollinearWireDuplicates(wireScratch)
  }
  /** The poles within `radius` of `(x, z)` where the bake put them, four numbers each: their foot, and how high they are. */
  function overheadMasts(x: number, z: number, radius: number): number[] {
    const out: number[] = [], seen = new Set<string>()
    for (const m of wireMasts.values()) for (let i = 0; i < m.length; i += 4) {
      if (Math.abs(m[i] - x) > radius || Math.abs(m[i + 2] - z) > radius || seen.has(`${m[i]},${m[i + 2]}`)) continue
      seen.add(`${m[i]},${m[i + 2]}`)
      out.push(m[i], m[i + 1], m[i + 2], m[i + 3])
    }
    return out
  }

  function snapshot(tile: string, hash: string) {
    // The fixtures saved beside the cook must be the ones read from these very bytes (#1685): another fetch of the
    // tile may have fitted other bytes while this one cooked, and its fixtures must not be stored under this hash.
    if (tile.startsWith('0/') && !fixtures.owns(tile, hash)) return
    const lamps = lampTiles.get(tile)?.map(k => [k, Array.from(lampBuckets.get(k)!.get(tile)!)])
    const wires = wireTiles.get(tile)?.map(k => [k, Array.from(wireBuckets.get(k)!.get(tile)!)])
    return JSON.stringify({ lamps, wires, masts: wireMasts.get(tile) })
  }

  function restore(tile: string, hash: string, json: string) {
    const { lamps, wires, masts } = JSON.parse(json)
    if (fixtures.adopt(tile, hash)) {
      evictLamps(tile)
      evictWires(tile)
      if (lamps) storeLampBuckets(tile, new Map(lamps))
      if (wires) storeWireBuckets(tile, new Map(wires))
      if (masts) wireMasts.set(tile, masts)
    }
    if (tile.startsWith('0/')) fixtures.remember(tile)
  }

  return {
    fit, snapshot, restore, streetLamps, loadWireSpans, overheadWiresRevision, overheadWires, overheadMasts,
  }
}

export type Fixtures = ReturnType<typeof createFixtures>
