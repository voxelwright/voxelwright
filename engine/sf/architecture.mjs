// The architecture of San Francisco's buildings as the core reads it (#2580): `ARC1`, a section after the place rules
// (place-rules.mjs, core/src/bay/architecture.rs has the format). The forms, programmes and colour schemes are data in
// `architecture/`. Which building is which is decided by `bay/architecture.py` and kept in `architecture/city.bin.br`.
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { brotliDecompressSync } from 'node:zlib'

const read = (name) => JSON.parse(readFileSync(new URL(`architecture/${name}.json`, import.meta.url), 'utf8'))
export const { forms: FORMS, programmes: PROGRAMMES } = read('forms')
export const SCHEMES = read('schemes')
const MATERIALS = { concrete: 7, brick: 8, plaster: 9, wood: 10, glass: 11, steel: 12, roofing: 14 }

/** A kind from `material colour`: `g0` to `g14` white to black, `hue.tone` one of 24 hues in ten tones (kinds.rs). */
export function kindOf(text) {
  const m = /^(\w+) (?:g(\d+)|(\d+)\.(\d))$/.exec(text)
  const grey = m?.[2] && Number(m[2]), hue = m?.[3] && Number(m[3])
  if (!m || !MATERIALS[m[1]] || grey > 14 || hue > 23) throw new Error(`not a material and a colour: ${text}`)
  return MATERIALS[m[1]] | (m[2] ? 1 + grey : 16 + hue * 10 + Number(m[4])) << 8
}

const PARTS = ['body', 'base', 'trim', 'accent', 'sash', 'door', 'roof']

/** One building's word: its form, scheme, programme, age and variant, each by number. */
export const wordOf = (r) => r.form | (r.scheme & 1023) << 6 | (r.scheme >> 10) << 27 | (r.programme ?? 0) << 16 | (r.age ?? 0) << 21 | (r.variant ?? 0) << 23

/** An outline's bounds as one 64-bit number (architecture.rs `key`). */
export function keyOf(low, high) {
  const corner = (v) => BigInt(Math.min(2 ** 21 - 1, Math.max(0, v + 2 ** 20))), size = (i) => BigInt(Math.min(2047, Math.max(0, high[i] - low[i])))
  return corner(low[0]) << 43n | corner(low[1]) << 22n | size(0) << 11n | size(1)
}

/** The whole section, from `[{ low, high, form, scheme, ... }]` in cells. */
export function encodeArchitecture(records, schemes = SCHEMES) {
  const rows = records.map((r) => [keyOf(r.low, r.high), wordOf(r)]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  return section(schemes, BigUint64Array.from(rows, (r) => r[0]), Uint32Array.from(rows, (r) => r[1]))
}

function section(schemes, keys, words) {
  const out = Buffer.alloc(16 + schemes.length * 16 + keys.length * 12)
  out.write('ARC1', 'latin1')
  out.writeUInt32LE(schemes.length, 4)
  out.writeUInt32LE(keys.length, 8)
  schemes.forEach((s, i) => PARTS.forEach((part, j) => out.writeUInt16LE(kindOf(s[part]), 16 + i * 16 + j * 2)))
  const at = 16 + schemes.length * 16
  keys.forEach((k, i) => out.writeBigUInt64LE(k, at + i * 8))
  words.forEach((w, i) => out.writeUInt32LE(w, at + keys.length * 8 + i * 4))
  return out
}

/**
 * The city as `bay/architecture.py` left it: the keys, then the words, both little-endian. Beside it are the schemes made
 * for the walls that were measured, numbered on from the designed ones.
 */
export function cityArchitecture(path = new URL('architecture/city.bin.br', import.meta.url)) {
  if (!existsSync(path)) return Buffer.alloc(0)
  const beside = String(path instanceof URL ? fileURLToPath(path) : path).replace(/(\.\w+)+$/, '-schemes.json')
  const schemes = existsSync(beside) ? [...SCHEMES, ...JSON.parse(readFileSync(beside, 'utf8'))] : SCHEMES
  const raw = brotliDecompressSync(readFileSync(path)), n = raw.length / 12
  if (!Number.isInteger(n)) throw new Error(`${path} is cut short`)
  const bytes = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length)
  return section(schemes, new BigUint64Array(bytes, 0, n), new Uint32Array(bytes, n * 8, n))
}
