// Live architectural proportion tuning (`HTUN` v1, 64 bytes) matching `engine/core/src/houses/tuning.rs` (#2580).
// Appended as an optional trailing section behind `WRL1`/`HSE1`/`ARC1` in the rules pack and applied via `engine.reloadRules()`.

export const HTUN_MAGIC = 'HTUN'
export const HTUN_VERSION = 1
export const HTUN_BYTES = 64
const VALUES_OFFSET = 12

export interface HouseTuning {
  storeyScale: number
  groundScale: number
  winWScale: number
  winHScale: number
  sillOffsetQ: number
  bayWScale: number
  bayOutScale: number
  corniceOutScale: number
  parapetOffsetQ: number
  brickWearPct: number
  winTrimScale: number
  floorBeltScale: number
}

export const HOUSE_TUNING_DEFAULTS: Readonly<HouseTuning> = Object.freeze({
  storeyScale: 1.0,
  groundScale: 1.0,
  winWScale: 1.0,
  winHScale: 1.0,
  sillOffsetQ: 0.0,
  bayWScale: 1.0,
  bayOutScale: 1.0,
  corniceOutScale: 1.0,
  parapetOffsetQ: 0.0,
  brickWearPct: -1.0,
  winTrimScale: 1.0,
  floorBeltScale: 1.0,
})

const KEYS: readonly (keyof HouseTuning)[] = [
  'storeyScale',
  'groundScale',
  'winWScale',
  'winHScale',
  'sillOffsetQ',
  'bayWScale',
  'bayOutScale',
  'corniceOutScale',
  'parapetOffsetQ',
  'brickWearPct',
  'winTrimScale',
  'floorBeltScale',
]

const BOUNDS: Readonly<Record<keyof HouseTuning, readonly [number, number]>> = {
  storeyScale: [0.75, 1.35],
  groundScale: [0.75, 1.40],
  winWScale: [0.65, 1.45],
  winHScale: [0.65, 1.35],
  sillOffsetQ: [-14.0, 18.0],
  bayWScale: [0.75, 1.30],
  bayOutScale: [0.50, 1.60],
  corniceOutScale: [0.40, 2.00],
  parapetOffsetQ: [-16.0, 40.0],
  brickWearPct: [-1.0, 80.0],
  winTrimScale: [0.50, 1.80],
  floorBeltScale: [0.0, 2.0],
}

export function clampHouseTuning(input: Partial<HouseTuning>, base: Readonly<HouseTuning> = HOUSE_TUNING_DEFAULTS): HouseTuning {
  const out = { ...base }
  for (const key of KEYS) {
    const raw = input[key]
    if (raw === undefined) continue
    if (!Number.isFinite(raw)) {
      out[key] = HOUSE_TUNING_DEFAULTS[key]
      continue
    }
    if (key === 'brickWearPct' && raw < 0) {
      out[key] = -1.0
      continue
    }
    const [lo, hi] = BOUNDS[key]
    out[key] = Math.max(lo, Math.min(hi, raw))
  }
  return out
}

export function isDefaultHouseTuning(t: Readonly<HouseTuning>): boolean {
  for (const key of KEYS) {
    if (Math.abs(t[key] - HOUSE_TUNING_DEFAULTS[key]) > 1e-5) return false
  }
  return true
}

export function encodeHtunSection(t: Readonly<HouseTuning>): Uint8Array<ArrayBuffer> {
  const clamped = clampHouseTuning(t)
  const buf = new ArrayBuffer(HTUN_BYTES)
  const bytes = new Uint8Array(buf)
  const view = new DataView(buf)
  bytes[0] = 0x48 // 'H'
  bytes[1] = 0x54 // 'T'
  bytes[2] = 0x55 // 'U'
  bytes[3] = 0x4e // 'N'
  view.setUint32(4, HTUN_VERSION, true)
  view.setUint32(8, 0, true)
  for (let i = 0; i < KEYS.length; i++) {
    view.setFloat32(VALUES_OFFSET + i * 4, clamped[KEYS[i]], true)
  }
  view.setUint32(60, 0, true)
  return bytes
}

export function hasTrailingHtun(bytes: Uint8Array): boolean {
  if (bytes.byteLength < HTUN_BYTES) return false
  const at = bytes.byteLength - HTUN_BYTES
  return bytes[at] === 0x48 && bytes[at + 1] === 0x54 && bytes[at + 2] === 0x55 && bytes[at + 3] === 0x4e
}

/** Read the editor values from a rules pack accepted by the core. */
export function readHouseTuning(bytes: Uint8Array): HouseTuning {
  const tuning = { ...HOUSE_TUNING_DEFAULTS }
  if (!hasTrailingHtun(bytes)) return tuning
  const view = new DataView(bytes.buffer, bytes.byteOffset + bytes.byteLength - HTUN_BYTES, HTUN_BYTES)
  for (let i = 0; i < KEYS.length; i++) {
    tuning[KEYS[i]] = view.getFloat32(VALUES_OFFSET + i * 4, true)
  }
  return clampHouseTuning(tuning)
}

export function stripTrailingHtun(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const end = hasTrailingHtun(bytes) ? bytes.byteLength - HTUN_BYTES : bytes.byteLength
  const out = new Uint8Array(new ArrayBuffer(end))
  out.set(bytes.subarray(0, end))
  return out
}

/** Returns a rules pack buffer carrying `tuning` as its trailing `HTUN` section (or bare base rules when neutral). */
export function attachHouseTuning(baseRules: Uint8Array, tuning: Readonly<HouseTuning>): Uint8Array<ArrayBuffer> {
  const bare = stripTrailingHtun(baseRules)
  if (isDefaultHouseTuning(tuning)) return bare
  const section = encodeHtunSection(tuning)
  const combined = new Uint8Array(new ArrayBuffer(bare.byteLength + section.byteLength))
  combined.set(bare, 0)
  combined.set(section, bare.byteLength)
  return combined
}
