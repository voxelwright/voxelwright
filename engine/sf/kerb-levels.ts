// @ts-nocheck
// A sidewalk and its gutter can be on different terrain tiles. Supply
// the common survey with the missing heights once at build time. Only
// Rust knows how to fit or pack them. No cooked tile or neighbour cache.
import { openSync, readSync, closeSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export function kerbLevels(kerbs: Buffer<ArrayBuffer>, { release, wasm = readFileSync(new URL('../page/core.wasm', import.meta.url)) }: { release: string; wasm?: NonSharedBuffer }) {
  const { levels: [level] } = JSON.parse(readFileSync(join(release, 'manifest.json')))
  if (level.gstep !== 10 || level.size !== 2500) throw Error('Expected the fine BAY1 grid for curb levels')
  const core = new WebAssembly.Instance(new WebAssembly.Module(wasm), {}).exports
  core.bay_begin()
  const send = (bytes: Buffer<ArrayBuffer>) => {
    const ptr = core.bay_room(bytes.length)
    new Uint8Array(core.memory.buffer, ptr, bytes.length).set(bytes)
  }
  const packed = (n: number | undefined, name: string) => {
    if (n < 0) throw Error(`Invalid gutter data in ${name}`)
    return Buffer.from(new Uint8Array(core.memory.buffer, core.bay_cooked(), n))
  }
  send(kerbs)
  if (core.bay_kerbs() < 0) throw Error('Invalid curb survey')
  const prefix = Buffer.alloc(64 + 2 * (1 + level.size / level.gstep) ** 2)
  const pieces: Buffer<ArrayBuffer>[] = []
  for (const { path } of Object.values(level.tiles)) {
    const file = openSync(join(release, path), 'r')
    try {
      let off = 0
      while (off < prefix.length) {
        const n = readSync(file, prefix, off, prefix.length - off, off)
        if (!n) throw Error(`Incomplete fine terrain in ${path}`)
        off += n
      }
    } finally {
      closeSync(file)
    }
    send(prefix)
    const n = core.bay_gutter_samples()
    if (n) pieces.push(packed(n, path))
  }
  if (!pieces.length) return Buffer.alloc(0)
  send(Buffer.concat(pieces))
  return packed(core.bay_pack_gutters(), 'combined survey')
}
