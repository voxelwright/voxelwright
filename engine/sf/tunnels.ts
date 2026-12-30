// San Francisco streamed twin-bore road tunnel pack (`TUN1`, #1505).
// Moved out of `engine/core/src/bay/` so `core.wasm` carries zero hardcoded SF
// coordinates. Loaded at runtime via `world_tunnel_load`.

import type { CoreSubset } from '../page/core-abi.d.ts'

const MAGIC_TUN1 = 0x314e5554 // 'TUN1'
const TUN1_VERSION = 1

/** A road tunnel of two bores, as the core has it. Lengths and heights are cells (10 cm). */
export interface Tunnel {
  name: string
  /** Where it begins: whole cells, and the part of a cell past them. */
  px_i: number; pz_i: number; px_f: number; pz_f: number
  /** The way it runs, and the way across it. */
  ux: number; uz: number; vx: number; vz: number
  len: number
  crown: number
  entry_portal_h: number; exit_portal_h: number
  entry_bore_off: number; exit_bore_off: number
  entry_bore_half: number; exit_bore_half: number
  approach_entry: number; approach_exit: number
  /** The road's height and slope at distances along it. */
  knots: { d: number; y: number; slope: number }[]
}

/** San Francisco Robert C. Levy Broadway Tunnel specification (10 cm cells in SF Bay UTM frame). */
export const SF_TUNNELS: readonly Tunnel[] = [
  {
    name: 'Broadway Tunnel',
    px_i: 518304,
    pz_i: 665182,
    px_f: 0.0,
    pz_f: 0.6,
    ux: -0.9859887,
    uz: 0.1668122,
    vx: 0.1668122,
    vz: 0.9859887,
    len: 5838.302,
    crown: 48,
    entry_portal_h: 69,
    exit_portal_h: 87,
    entry_bore_off: 48.0,
    exit_bore_off: 47.0,
    entry_bore_half: 40.0,
    exit_bore_half: 39.0,
    approach_entry: 205.0,
    approach_exit: 250.0,
    knots: [
      { d: 0.0, y: 395.0, slope: 0.0 },
      { d: 550.0, y: 393.0, slope: 0.0 },
      { d: 1100.0, y: 405.0, slope: 0.0315 },
      { d: 5250.0, y: 535.725, slope: 0.0315 },
      { d: 5838.302, y: 545.0, slope: 0.0 },
    ],
  },
]

/** Encodes a list of tunnel specs into little-endian `TUN1` binary bytes. */
export function encodeTunnels(specs = SF_TUNNELS) {
  let words = 4
  for (const t of specs) words += 19 + t.knots.length * 3
  const buf = new ArrayBuffer(words * 4)
  const dv = new DataView(buf)
  let off = 0
  const wu32 = (v: number) => { dv.setUint32(off, v >>> 0, true); off += 4 }
  const wi32 = (v: number) => { dv.setInt32(off, v | 0, true); off += 4 }
  const wf32 = (v: number) => { dv.setFloat32(off, v, true); off += 4 }

  wu32(MAGIC_TUN1)
  wu32(TUN1_VERSION)
  wu32(specs.length)
  wu32(0)

  for (const t of specs) {
    wi32(t.px_i)
    wi32(t.pz_i)
    wf32(t.px_f)
    wf32(t.pz_f)
    wf32(t.ux)
    wf32(t.uz)
    wf32(t.vx)
    wf32(t.vz)
    wf32(t.len)
    wi32(t.crown)
    wi32(t.entry_portal_h)
    wi32(t.exit_portal_h)
    wf32(t.entry_bore_off)
    wf32(t.exit_bore_off)
    wf32(t.entry_bore_half)
    wf32(t.exit_bore_half)
    wf32(t.approach_entry)
    wf32(t.approach_exit)
    wu32(t.knots.length)
    for (const k of t.knots) {
      wf32(k.d)
      wf32(k.y)
      wf32(k.slope)
    }
  }
  return new Uint8Array(buf)
}

let cached: Uint8Array<ArrayBuffer> | null = null

/** Returns cached `TUN1` bytes for San Francisco. */
export function tunnelsBin() {
  if (!cached) cached = encodeTunnels(SF_TUNNELS)
  return cached
}

/** Stages and loads SF's streamed `TUN1` tunnels into a Wasm core instance. */
export function loadTunnelsInto(core: CoreSubset<'bay_room', 'world_tunnel_load'>): number {
  if (typeof core.world_tunnel_load !== 'function') return 0
  const bytes = tunnelsBin()
  const ptr = core.bay_room(bytes.length)
  new Uint8Array(core.memory.buffer, ptr, bytes.length).set(bytes)
  const n = core.world_tunnel_load()
  if (n < 0) throw new Error('world_tunnel_load rejected SF TUN1 pack')
  return n
}
