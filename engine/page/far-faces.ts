// Shared by the unpack worker and offline readers (landing, boards and surveyed water).
export interface FarCodec {
  memory: WebAssembly.Memory
  input(n: number): number
  far_delta(encode: number, first: number): number
}

const decoder = new TextDecoder()
export function farHeader<H extends { grouped?: boolean }>(bytes: Uint8Array) {
  const offset = 8 + new DataView(bytes.buffer, bytes.byteOffset, bytes.length).getUint32(4, true)
  if (offset > bytes.length || (bytes.length - offset) % 20) throw new Error('invalid far tile length')
  const head = JSON.parse(decoder.decode(bytes.subarray(8, offset))) as H & { delta?: number }
  if (head.delta !== undefined && (head.delta !== 1 || !head.grouped)) throw new Error('unsupported far delta layout')
  return { head, offset }
}

/** Undo byte planes, then the tile-wide deltas. Keep the worker's Wasm scratch below 256 KiB.
 * No await between chunks: the next tile or Brotli stream may reuse the same input buffer. */
export function farFaces(raw: Uint8Array, codec?: FarCodec): Uint8Array<ArrayBuffer> {
  const n = raw.length / 20
  const flat = new Uint8Array(raw.length)
  const step = codec ? 8192 : n
  for (let start = 0; start < n; start += step) {
    const count = Math.min(n - start, step)
    const ptr = codec ? codec.input(count * 20) >>> 0 : 0
    const chunk = codec ? new Uint8Array(codec.memory.buffer, ptr, count * 20) : flat
    for (let j = 0; j < 20; j++) {
      const from = j * n + start
      for (let i = 0; i < count; i++) chunk[i * 20 + j] = raw[from + i]
    }
    if (codec) {
      if (!codec.far_delta(0, Number(start === 0))) throw new Error('invalid far delta payload')
      flat.set(new Uint8Array(codec.memory.buffer, ptr, count * 20), start * 20)
    }
  }
  return flat
}
