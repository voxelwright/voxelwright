// Streamed San Francisco landmark pack loader (`LNDB` / `LND1`, #1505).
// Reads the pre-baked Brotli-compressed `engine/sf/landmarks/landmarks.bin.br`
// produced by `engine/sf/landmark-baker` so `core.wasm` contains zero hardcoded
// SF landmark builders.
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliDecompressSync } from 'node:zlib'

const HERE = dirname(fileURLToPath(import.meta.url))
export const LANDMARKS_BR_PATH = join(HERE, 'landmarks', 'landmarks.bin.br')
export const LANDMARKS_BIN_PATH = join(HERE, 'landmarks', 'landmarks.bin')

let cached = null

/** Returns raw `LNDB` bytes for San Francisco's 17 streamed landmarks. */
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
export function loadLandmarksInto(core, bytes) {
  if (typeof core.world_landmark_load !== 'function') return 0
  bytes ??= landmarksBin()
  const ptr = core.bay_room(bytes.length)
  new Uint8Array(core.memory.buffer, ptr, bytes.length).set(bytes)
  const n = core.world_landmark_load()
  if (n < 0) throw new Error('world_landmark_load rejected SF LNDB pack')
  return n
}

/** FAR1 has no near-pane shader. Indices 242–255 on glass store room
 * lighting. Zero selects the glass material and avoids pink panes at 242. */
export function landmarkPaint(kind) {
  const colour = kind >> 8
  return (kind & 15) === 11 && colour >= 242 ? 0 : colour
}
