// @ts-nocheck
// Streamed San Francisco landmark pack loader (`LNDB` / `LND1`, #1505).
// Reads the pre-baked Brotli-compressed `engine/sf/landmarks/landmarks.bin.br`
// produced by `engine/sf/landmark-baker` so `core.wasm` contains zero hardcoded
// SF landmark builders.
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliDecompressSync } from 'node:zlib'
import type { LandmarkCore } from '../bay/landmark_lots.ts'
import type { CoreSubset } from '../page/core-abi'
import type { FacesCore } from './far/landmark-faces.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
export const LANDMARKS_BR_PATH = join(HERE, 'landmarks', 'landmarks.bin.br')
export const LANDMARKS_BIN_PATH = join(HERE, 'landmarks', 'landmarks.bin')

let cached: Uint8Array<ArrayBuffer> | null = null

/** Returns raw `LNDB` bytes for San Francisco's streamed landmarks. */
export function landmarksBin() {
  if (cached) return cached
  if (existsSync(LANDMARKS_BR_PATH)) {
    cached = new Uint8Array(brotliDecompressSync(readFileSync(LANDMARKS_BR_PATH)))
    return cached
  }
  if (existsSync(LANDMARKS_BIN_PATH)) {
    cached = new Uint8Array(readFileSync(LANDMARKS_BIN_PATH))
    return cached
  }
  throw new Error(
    `Missing baked SF landmarks pack at ${LANDMARKS_BR_PATH}. Rebuild with:\n` +
      '  cargo run --release --manifest-path engine/sf/landmark-baker/Cargo.toml -- --out engine/sf/landmarks/landmarks.bin',
  )
}

/** Returns raw Brotli-compressed `landmarks.bin.br` bytes for HTTP serving. */
export function landmarksBrotliBin() {
  return new Uint8Array(readFileSync(LANDMARKS_BR_PATH))
}

/** Stages and loads SF's streamed `LNDB` landmarks into a Wasm core instance. */
export function loadLandmarksInto(core, bytes?: Uint8Array<ArrayBufferLike> | NonSharedBuffer | Uint8Array<ArrayBuffer> | undefined) {
  if (typeof core.world_landmark_load !== 'function') return 0
  bytes ??= landmarksBin()
  const ptr = core.bay_room(bytes.length)
  new Uint8Array(core.memory.buffer, ptr, bytes.length).set(bytes)
  const n = core.world_landmark_load()
  if (n < 0) throw new Error('world_landmark_load rejected SF LNDB pack')
  return n
}

/** Place the same authored volumes for survey clearance and bridge decks. */
export async function placeLandmarks(api: import('../page/core-abi').CoreSubset<'bay_room' | 'bay_begin' | 'bay_bridges' | 'bay_bridge_y'> | import('../page/core-abi').CoreExports, heroes: readonly import('./marks.ts').PlacedLandmark[], bytes?: Uint8Array<ArrayBufferLike> | undefined) {
  const { place } = await import('../page/bay.ts')
  loadLandmarksInto(api, bytes)
  for (const h of heroes) {
    if (h.only === 'night') continue
    const p = place(h.at[0], h.at[1]), toward = place(h.toward[0], h.toward[1])
    api.bay_hero(h.sort, Math.round(p.x), Math.round(p.z), Math.round(h.foot * 10), Math.round(Math.atan2(toward.z - p.z, toward.x - p.x) * 1e6))
  }
}

/** FAR1 has no near-pane shader. Indices 242–255 on glass store room
 * lighting. Zero selects the glass material and avoids pink panes at 242. */
export function landmarkPaint(kind: number) {
  const colour = kind >> 8
  return (kind & 15) === 11 && colour >= 242 ? 0 : colour
}
