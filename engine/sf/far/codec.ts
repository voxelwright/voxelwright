// The baker and offline readers use the same FAR1 codec as the unpack worker.
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { farFaces, farHeader, type FarCodec } from '../../page/far-faces.ts'
import type { Listing, Section } from '../../page/far.ts'
import type { Box, ReleaseFile } from '../place-rules.ts'
import type { Vec3 } from '../shapes.ts'

/** A run of a tile's faces that share a place, a cell size and a layer, as the tile's header tells of it. */
export type FarSection = Section
/** Where a section's faces lie and what they are of: `c0` and `c2` are the ways its x and z run in the world. */
export type FarFrame = Pick<FarSection, 'layer' | 'pos' | 'cell' | 'c0' | 'c2' | 'uw'>
/** The faces of a section that look one way, and how many of them are at least each size of `LODS`. */
export type FaceRun = FarSection['runs'][number]
/** How a wall's windows are drawn from afar, metres and shares. */
export interface FarStyle { name?: string; storey: number; bay: number; wide: number; tall: number; glass: number[] }
/** What a far tile says of itself before its faces. */
export interface FarHead {
  version?: number
  sections: FarSection[]
  styles: FarStyle[]
  /** The sun the faces' colours were fitted under. */
  sun: { vector: Vec3 } | null
  /** Whether the faces are kept as twenty planes of bytes, and `delta` whether as differences, too. */
  grouped: boolean
  delta?: number
}
/** A far tile unpacked: five words a face, `n` faces. */
export interface FarFaces { head: FarHead; words: Uint32Array<ArrayBuffer>; n: number }
/** A tile's file for each band, null where it has no face so large. */
export type BandFiles = (ReleaseFile | null)[]
/** The far model's listing (`far.json`, a manifest's `far`). `houses` is the digest of the generated buildings its faces are of, where they are. */
export interface FarListing extends Listing { version?: number; tiles: Record<string, BandFiles>; houses?: string }

/** One face, unpacked by `extent`. */
export interface FaceExtent { x0: number; x1: number; z0: number; z1: number; y0: number; y1: number; axis: number; lu: number; lw: number }

/** A tile's side, in 10 cm cells: 500 m. */
export const SIZE = 5000
/** The least size of a face in each band, metres. */
export const BANDS = [4, 1, 0]
/** The sizes a section counts its faces down to, metres: the page draws only those a pixel or so across. */
export const LODS = [16, 8, 4, 2, 1, 0.5, 0.25]

/** A face's corners in its block's cells, its low and high y (10 cm), which way it lies, its two sides. */
export const extent = (w0: number, w1: number, w2: number): FaceExtent => {
  const x = w0 & 0x7ff, z = (w0 >>> 11) & 0x7ff, lu = w0 >>> 22, lw = w2 & 0x3ff, axis = (w2 >>> 10) & 3
  const [x0, x1, z0, z1] = axis === 0 ? [x, x + lu, z, z + lw] : axis === 1 ? [x, x + 1, z, z + lw] : [x, x + lu, z, z + 1]
  return { x0, x1, z0, z1, y0: axis === 0 ? w1 >>> 16 : w1 & 0xffff, y1: w1 >>> 16, axis, lu, lw }
}
/** Its size in metres: a top's sides, a wall's length and height. */
export const sizeOf = (e: FaceExtent, cell: number) => e.axis === 0 ? Math.sqrt(e.lu * e.lw) * cell / 10 : Math.sqrt((e.axis === 1 ? e.lw : e.lu) * cell / 10 * Math.max(0.1, (e.y1 - e.y0) / 10))
/** Which way it looks: 1 up, 2 to 5 the walls. */
export const wayOf = (w2: number) => { const axis = (w2 >>> 10) & 3; return axis === 0 ? 1 : 2 + (axis - 1) * 2 + ((w2 >>> 12) & 1) }

/**
 * What a section's header says of its faces, worked out from the faces: runs by way with their LOD counts, and bounds in
 * the world's cells. `start` is where the section's first face lies in its file, `sized` how large a face counts as. Null where the faces are not grouped by
 * way with every LOD a prefix of its run, for then no header can be right.
 */
export function measure(words: ArrayLike<number>, { pos, cell, c0, c2 }: Pick<FarFrame, 'pos' | 'cell' | 'c0' | 'c2'>, start = 0, sized = sizeOf): Pick<FarSection, 'runs' | 'lo' | 'hi'> | null {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity], runs: FaceRun[] = []
  let run: FaceRun | undefined
  for (let k = 0; k * 5 < words.length; k++) {
    const e = extent(words[k * 5], words[k * 5 + 1], words[k * 5 + 2]), way = wayOf(words[k * 5 + 2]), size = sized(e, cell)
    if (way !== run?.way) {
      if (run && way < run.way) return null
      runs.push(run = { way, start: start + k, count: 0, lods: LODS.map(() => 0) })
    }
    for (const [i, least] of LODS.entries()) if (size >= least && run.lods[i]++ !== run.count) return null
    run.count++
    lo[1] = Math.min(lo[1], pos[1] + e.y0); hi[1] = Math.max(hi[1], pos[1] + e.y1)
    for (const px of [e.x0, e.x1]) for (const pz of [e.z0, e.z1]) for (const a of [0, 2]) {
      const v = pos[a] + (c0[a] * px + c2[a] * pz) * cell
      lo[a] = Math.min(lo[a], v); hi[a] = Math.max(hi[a], v)
    }
  }
  // Never -0, which a header cannot hold.
  return { runs, lo: lo.map((v) => Math.floor(v) + 0), hi: hi.map((v) => Math.ceil(v) + 0) }
}

/** What page/brotli.wasm (core/brotli/src/far.rs) exports of the far codec: the page's part, and the sort that only a baker needs. */
interface FarPacker extends FarCodec { far_sort(from: number, to: number): number }
let wasm: FarPacker | undefined
const codec = () => wasm ??= new WebAssembly.Instance(new WebAssembly.Module(
  readFileSync(new URL('../../page/brotli.wasm', import.meta.url)))).exports as unknown as FarPacker /* this repository's own module; the type system knows nothing of what a .wasm file exports */

export function readFaces(bytes: Uint8Array): FarFaces {
  const { head, offset } = farHeader<FarHead>(bytes)
  const raw = bytes.subarray(offset)
  const flat = head.grouped ? farFaces(raw, head.delta ? codec() : undefined) : Uint8Array.from(raw)
  return { head, words: new Uint32Array(flat.buffer), n: flat.length / 20 }
}

export function packFaces(head: FarHead, flat: Uint8Array, delta: boolean) {
  const n = flat.length / 20
  if (delta) {
    const x = codec(), ptr = x.input(flat.length) >>> 0
    new Uint8Array(x.memory.buffer, ptr, flat.length).set(flat)
    for (const section of head.sections) for (const run of section.runs) {
      let from = run.start
      for (const count of [...run.lods, run.count]) {
        const end = run.start + count
        if (end !== from && !x.far_sort(from, end)) throw new Error('invalid far LOD slice')
        from = end
      }
    }
    if (!x.far_delta(1, 1)) throw new Error('invalid far face length')
    // The stable sort can grow memory.
    flat = new Uint8Array(x.memory.buffer, ptr, flat.length)
  }
  const grouped = new Uint8Array(flat.length)
  for (let i = 0; i < n; i++) for (let j = 0; j < 20; j++) grouped[j * n + i] = flat[i * 20 + j]
  const json = Buffer.from(JSON.stringify(delta ? { ...head, delta: 1 } : head))
  const padded = (json.length + 3) & ~3
  const prefix = Buffer.alloc(8 + padded, 32)
  prefix.write('FAR1')
  prefix.writeUInt32LE(padded, 4)
  json.copy(prefix, 8)
  return Buffer.concat([prefix, grouped])
}

// check_water.py needs the same interleaved face words.
if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === import.meta.filename) {
  process.stdout.write(new Uint8Array(readFaces(readFileSync(0)).words.buffer))
}

/** What every face keeps of its building's number: a roof has no room for more (matte.py `faces`). */
export const NUMBER = 0x7ffff

/** Where a survey key says its building stands (core/src/houses/record.rs `key`), in cells. */
export function boxOf(id: string): Box {
  const key = BigInt(`0x${id}`), field = (shift: number, bits: number) => Number(key >> BigInt(shift) & (1n << BigInt(bits)) - 1n)
  const x = field(43, 21) - (1 << 20), z = field(22, 21) - (1 << 20)
  return [x, z, x + field(11, 11), z + field(0, 11)]
}

/** The tiles a building's faces can lie in: its box and a cell round it. */
export function tilesOf(id: string) {
  const [x0, z0, x1, z1] = boxOf(id).map((v, i) => Math.floor((v + (i < 2 ? -10 : 10)) / SIZE)), out: string[] = []
  for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) out.push(`${x}_${z}`)
  return out
}
