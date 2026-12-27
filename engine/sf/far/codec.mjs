// The baker and offline readers use the same FAR1 codec as the unpack worker.
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { farFaces, farHeader } from '../../page/far-faces.ts'

/** A tile's side, in 10 cm cells: 500 m. */
export const SIZE = 5000
/** The least size of a face in each band, metres. */
export const BANDS = [4, 1, 0]
/** The sizes a section counts its faces down to, metres: the page draws only those a pixel or so across. */
export const LODS = [16, 8, 4, 2, 1, 0.5, 0.25]

/** A face's corners in its block's cells, its low and high y (10 cm), which way it lies, its two sides. */
export const extent = (w0, w1, w2) => {
  const x = w0 & 0x7ff, z = (w0 >>> 11) & 0x7ff, lu = w0 >>> 22, lw = w2 & 0x3ff, axis = (w2 >>> 10) & 3
  const [x0, x1, z0, z1] = axis === 0 ? [x, x + lu, z, z + lw] : axis === 1 ? [x, x + 1, z, z + lw] : [x, x + lu, z, z + 1]
  return { x0, x1, z0, z1, y0: axis === 0 ? w1 >>> 16 : w1 & 0xffff, y1: w1 >>> 16, axis, lu, lw }
}
/** Its size in metres: a top's sides, a wall's length and height. */
export const sizeOf = (e, cell) => e.axis === 0 ? Math.sqrt(e.lu * e.lw) * cell / 10 : Math.sqrt((e.axis === 1 ? e.lw : e.lu) * cell / 10 * Math.max(0.1, (e.y1 - e.y0) / 10))
/** Which way it looks: 1 up, 2 to 5 the walls. */
export const wayOf = (w2) => { const axis = (w2 >>> 10) & 3; return axis === 0 ? 1 : 2 + (axis - 1) * 2 + ((w2 >>> 12) & 1) }

/**
 * What a section's header says of its faces, worked out from the faces: runs by way with their LOD counts, and bounds in
 * the world's cells. `start` is where the section's first face lies in its file, `sized` how large a face counts as. Null where the faces are not grouped by
 * way with every LOD a prefix of its run, for then no header can be right.
 */
export function measure(words, { pos, cell, c0, c2 }, start = 0, sized = sizeOf) {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity], runs = []
  let run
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

let wasm
const codec = () => wasm ??= new WebAssembly.Instance(new WebAssembly.Module(
  readFileSync(new URL('../../page/brotli.wasm', import.meta.url)))).exports

export function readFaces(bytes) {
  const { head, offset } = farHeader(bytes)
  const raw = bytes.subarray(offset)
  const flat = head.grouped ? farFaces(raw, head.delta ? codec() : undefined) : Uint8Array.from(raw)
  return { head, words: new Uint32Array(flat.buffer), n: flat.length / 20 }
}

export function packFaces(head, flat, delta) {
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
