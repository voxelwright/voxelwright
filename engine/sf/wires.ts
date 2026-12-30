// Compact pole-to-pole overhead catenary wire metadata (`bay/wires.bin`, #836) built from a release's L0 `.bay`
// `SFST` trailers so the page draws thin anti-aliased analytic catenary curves (`page/catenary-wires.ts`) instead of
// chunky 10 cm voxel wire rods, while leaving existing poles, crossarms, lamps, signs, and hydrants untouched.
//
// Binary format (`SFWR`, little-endian, identical to `engine/bay/street_furniture.py`):
//   Header (12 bytes):
//     [0..4]  magic   = 'SFWR' (0x52574653)
//     [4..8]  version = 1 (uint32)
//     [8..12] count   = N (uint32)
//   Then N records (28 bytes each):
//     int32  ax, ay, az  (endpoint A in 10 cm world cells)
//     int32  bx, by, bz  (endpoint B in 10 cm world cells)
//     uint16 sagMm       (mid-span downward catenary sag in millimetres)
//     uint16 flags       (bits 0..3: kind 0=trolley 1=utility 2=span; bits 4..11: radius in mm)
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ReleaseLevel } from './place-rules.ts'

/** One overhead wire: its two ends in cells, how far it sags in the middle (mm) and its flags (WIRE_KIND_* and its radius). */
export type Wire = [ax: number, ay: number, az: number, bx: number, by: number, bz: number, sagMm: number, flags: number]

export const WIRE_MAGIC = 0x52574653 // 'SFWR'
export const WIRE_VERSION = 1
export const WIRE_RECORD_BYTES = 28
export const WIRE_DARK_KIND = 12 | (14 << 8)
export const WIRE_MAX_RADIUS = 3
export const WIRE_MIN_CLEARANCE = 45 // 4.5 m over ground (matches core/src/bay.rs CABLE_CLEAR)
export const WIRE_KIND_TROLLEY = 0
export const WIRE_KIND_UTILITY = 1
export const WIRE_KIND_SPAN = 2

/** Extract deduplicated overhead wire spans (collapsing lidar V-midpoint pairs) from one `.bay` tile buffer. */
export function extractBayTileWires(buf: Uint8Array | ArrayBuffer, out: Map<string, Wire>) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf)
  if (bytes.byteLength < 72) return 0
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (view.getInt32(0, true) !== 0x31594142) return 0
  const gstep = view.getInt32(16, true)
  const gw = view.getInt32(20, true)
  const gx0 = view.getInt32(24, true)
  const gz0 = view.getInt32(28, true)
  const tstep = view.getInt32(32, true)
  const tw = tstep > 0 ? view.getInt32(36, true) : 0
  const nb = view.getInt32(48, true)
  const nv = view.getInt32(52, true)
  const nt = view.getInt32(56, true)
  const flags = view.getInt32(60, true)
  if (gw <= 1 || gw > 8192 || gstep <= 0 || tw < 0 || tw > 8192 || nb < 0 || nv < 0 || nt < 0) return 0
  const samples = tw * tw
  const topBytes = samples * 2
  const from = 64 + gw * gw * 2 + topBytes + samples + samples + ((flags & 1) === 1 ? topBytes : 0) + nb * 24 + nv * 12 + nt * 16
  if (from + 8 > bytes.byteLength) return 0
  if (bytes[from] !== 0x53 || bytes[from + 1] !== 0x46 || bytes[from + 2] !== 0x53 || bytes[from + 3] !== 0x54) return 0
  const n = view.getUint32(from + 4, true)
  if (from + 8 + n * 32 > bytes.byteLength) return 0

  const groundAt = (x: number, z: number) => {
    const i = Math.max(0, Math.min(gw - 1, Math.round((x - gx0) / gstep)))
    const j = Math.max(0, Math.min(gw - 1, Math.round((z - gz0) / gstep)))
    return view.getInt16(64 + (j * gw + i) * 2, true)
  }

  const raw: number[][] = []
  for (let i = 0, o = from + 8; i < n; i++, o += 32) {
    const r = view.getInt32(o + 24, true)
    const mat = view.getInt32(o + 28, true)
    if (r > WIRE_MAX_RADIUS || mat !== WIRE_DARK_KIND) continue
    const ax = view.getInt32(o, true), ay = view.getInt32(o + 4, true), az = view.getInt32(o + 8, true)
    const bx = view.getInt32(o + 12, true), by = view.getInt32(o + 16, true), bz = view.getInt32(o + 20, true)
    if (ax === bx && ay === by && az === bz) continue
    raw.push([ax, ay, az, bx, by, bz])
  }
  if (!raw.length) return 0

  // By an end of a wire: each wire that has it, and where that wire's other end is.
  const adj = new Map<string, [wire: number, x: number, y: number, z: number][]>()
  const ptKey = (x: number, y: number, z: number) => `${x},${y},${z}`
  for (let i = 0; i < raw.length; i++) {
    const [ax, ay, az, bx, by, bz] = raw[i]
    const ka = ptKey(ax, ay, az), kb = ptKey(bx, by, bz)
    let la = adj.get(ka); if (!la) { la = []; adj.set(ka, la) }
    la.push([i, bx, by, bz])
    let lb = adj.get(kb); if (!lb) { lb = []; adj.set(kb, lb) }
    lb.push([i, ax, ay, az])
  }

  const used = new Uint8Array(raw.length)
  let added = 0
  const emit = (ax: number, ay: number, az: number, bx: number, by: number, bz: number, sagCells: number, wireFlags: number) => {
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
    const key = `${x0},${y0},${z0}|${x1},${y1},${z1}`
    if (out.has(key)) return
    const sagMm = Math.max(10, Math.min(65535, Math.round(clampedSag * 100)))
    out.set(key, [x0, y0, z0, x1, y1, z1, sagMm, wireFlags])
    added++
  }

  // Collapse V-midpoint lidar span halves into single smooth pole-to-pole catenary spans.
  for (const [k, links] of adj) {
    if (links.length !== 2) continue
    const [i0, ax, ay, az] = links[0]
    const [i1, bx, by, bz] = links[1]
    if (used[i0] || used[i1]) continue
    if (ax === bx && ay === by && az === bz) continue
    const [mx, my, mz] = k.split(',').map(Number)
    const ex = 0.5 * (ax + bx), ey = 0.5 * (ay + by), ez = 0.5 * (az + bz)
    if (Math.abs(mx - ex) <= 2.5 && Math.abs(mz - ez) <= 2.5 && my < ey - 2.0 && Math.hypot(bx - ax, bz - az) >= 20) {
      used[i0] = 1
      used[i1] = 1
      emit(ax, ay, az, bx, by, bz, ey - my, WIRE_KIND_SPAN | (16 << 4))
    }
  }

  for (let i = 0; i < raw.length; i++) {
    if (used[i]) continue
    const [ax, ay, az, bx, by, bz] = raw[i]
    const len = Math.hypot(bx - ax, bz - az)
    const sagCells = Math.max(0.12, Math.min(3.2, len * len * 0.000025))
    emit(ax, ay, az, bx, by, bz, sagCells, WIRE_KIND_TROLLEY | (15 << 4))
  }
  return added
}

/** Encode an iterable of `[ax, ay, az, bx, by, bz, sagMm, flags]` spans into an `SFWR` Buffer. */
export function encodeWiresBin(spans: Iterable<Wire>) {
  const list: readonly Wire[] = Array.isArray(spans) ? spans : [...spans]
  const buf = Buffer.allocUnsafe(12 + list.length * WIRE_RECORD_BYTES)
  buf.writeUInt32LE(WIRE_MAGIC, 0)
  buf.writeUInt32LE(WIRE_VERSION, 4)
  buf.writeUInt32LE(list.length, 8)
  for (let i = 0, o = 12; i < list.length; i++, o += WIRE_RECORD_BYTES) {
    const s = list[i]
    buf.writeInt32LE(s[0], o)
    buf.writeInt32LE(s[1], o + 4)
    buf.writeInt32LE(s[2], o + 8)
    buf.writeInt32LE(s[3], o + 12)
    buf.writeInt32LE(s[4], o + 16)
    buf.writeInt32LE(s[5], o + 20)
    buf.writeUInt16LE(s[6], o + 24)
    buf.writeUInt16LE(s[7], o + 26)
  }
  return buf
}

/** Scan all L0 `.bay` tiles in a release directory and return compact `SFWR` bytes and summary counts. */
export function wiresForRelease(relDir: string, manifest: { levels: readonly Pick<ReleaseLevel, 'tiles'>[] }) {
  const l0 = manifest?.levels?.[0]?.tiles ?? {}
  const spans = new Map<string, Wire>()
  let tilesScanned = 0
  let tilesWithWires = 0
  for (const rec of Object.values(l0)) {
    const path = join(relDir, rec.path)
    if (!existsSync(path)) continue
    tilesScanned++
    if (extractBayTileWires(readFileSync(path), spans) > 0) tilesWithWires++
  }
  const sorted = [...spans.values()].sort((a, b) => a[0] - b[0] || a[2] - b[2] || a[1] - b[1] || a[3] - b[3] || a[5] - b[5])
  const bytes = encodeWiresBin(sorted)
  return { bytes, count: sorted.length, tilesScanned, tilesWithWires }
}

export function said(bytes: Buffer) {
  const n = bytes.length >= 12 ? bytes.readUInt32LE(8) : 0
  return `${n.toLocaleString()} catenary spans (${(bytes.length / 1024).toFixed(0)} KB)`
}
