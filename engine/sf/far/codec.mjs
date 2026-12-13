// The baker and offline readers use the same FAR1 codec as the unpack worker.
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { farFaces, farHeader } from '../../page/far-faces.ts'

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
