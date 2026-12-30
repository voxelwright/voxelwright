// Used by bay/roof_samples.py to measure the upward faces emitted by a compiled landmark.
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import type { FacesCore } from './far/landmark-faces.ts'

/** Highest upward face at one surveyed point, in metres above the landmark datum. */
export function roofAt(core: FacesCore, sort: number, step: number, u: number, w: number): number | null {
  const cell = step / 10
  const bottom = Math.floor(core.hero_reach(sort, 1) / cell)
  const end = Math.ceil(core.hero_reach(sort, 4) / cell)
  if (!Number.isFinite(bottom) || !Number.isFinite(end)) throw Error(`No compiled landmark for sort ${sort}`)
  const column = Math.floor(u / cell), row = Math.floor(w / cell)
  for (let high = end; high > bottom; high -= 1023) {
    const low = Math.max(bottom, high - 1023)
    const length = core.hero_faces(sort, step, column, low, row, 1, high - low, 1)
    const faces = new Uint32Array(core.memory.buffer, core.hero_faces_at(), length)
    let top: number | null = null
    for (let n = 0; n < length; n += 2) {
      const position = faces[n], face = faces[n + 1]
      if (((face >> 8) & 7) !== 5) continue // y-axis, positive side
      const elevation = (low + ((position >> 10) & 1023) + 1) * cell
      if (top === null || elevation > top) top = elevation
    }
    if (top !== null) return top
  }
  return null
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // (roof_samples.py writes this. The core it names is this repository's, built with `offline-tools`.)
  const { wasm, sort, step, us, ws }: { wasm: string; sort: number; step: number; us: number[]; ws: number[] } = JSON.parse(readFileSync(0, 'utf8'))
  const core = (await WebAssembly.instantiate(readFileSync(wasm))).instance.exports as FacesCore
  console.log(JSON.stringify(ws.map((w) => us.map((u) => roofAt(core, sort, step, u, w)))))
}
