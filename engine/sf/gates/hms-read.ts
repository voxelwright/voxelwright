// Reads a baked car for the output gates (#584): the record `<bakeDir>/<id>.json` and its HMS1 sidecars, decoded into
// plain arrays. Shared by the geometry gates, so one reader owns the wire layout (`core/src/hero_format.rs`).
// No wasm, no GPU: a baked exterior is at most `MAX_HMS_TRIANGLES` triangles, so JavaScript walks it in milliseconds.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BakedCarRecord, HmsMesh, Vec3 } from '../shapes.ts'

const VERTEX_BYTES = 20, HEADER = 32, RANGE_BYTES = 16

/** IEEE binary16 to a number. */
function half(h: number) {
  const sign = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, f = h & 1023
  return e === 0 ? sign * 2 ** -14 * (f / 1024) : e === 31 ? NaN : sign * 2 ** (e - 15) * (1 + f / 1024)
}

/** Octahedral normal (two i16) to a unit vector. */
function unoct(a: number, b: number): Vec3 {
  let x = a / 32767, y = b / 32767
  const z = 1 - Math.abs(x) - Math.abs(y)
  if (z < 0) { const ox = x; x = (1 - Math.abs(y)) * Math.sign(ox || 1); y = (1 - Math.abs(ox)) * Math.sign(y || 1) }
  const l = Math.hypot(x, y, z) || 1
  return [x / l, y / l, z / l]
}

/**
 * One HMS1 payload as `{ positions, normals, uvs, layer, flags, sub, part, indices, triLayer, triSub, triPart }`:
 * per vertex arrays (positions in the bake's fine cells), per index a triangle list, and per triangle its range's
 * layer and sub-role and its first vertex's part. Throws on a payload that is not HMS1.
 */
export function decodeHms(bytes: Uint8Array): HmsMesh {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (bytes.byteLength < HEADER || dv.getUint32(0, true) !== 0x31534d48 || dv.getUint32(4, true) !== bytes.byteLength) throw new Error('not an HMS1 payload')
  const vc = dv.getUint32(8, true), ic = dv.getUint32(12, true), rc = dv.getUint32(16, true)
  const vAt = HEADER + rc * RANGE_BYTES, iAt = vAt + vc * VERTEX_BYTES
  const positions = new Float32Array(vc * 3), normals = new Float32Array(vc * 3), uvs = new Float32Array(vc * 2)
  const layer = new Uint8Array(vc), flags = new Uint8Array(vc), sub = new Uint8Array(vc), part = new Uint8Array(vc)
  for (let v = 0; v < vc; v++) {
    const o = vAt + v * VERTEX_BYTES
    for (let k = 0; k < 3; k++) positions[v * 3 + k] = half(dv.getUint16(o + k * 2, true))
    const n = unoct(dv.getInt16(o + 8, true), dv.getInt16(o + 10, true))
    normals.set(n, v * 3)
    uvs[v * 2] = dv.getUint16(o + 12, true) / 65535; uvs[v * 2 + 1] = dv.getUint16(o + 14, true) / 65535
    layer[v] = bytes[o + 16]; flags[v] = bytes[o + 17]; sub[v] = bytes[o + 18]; part[v] = bytes[o + 19]
  }
  const indices = new Uint16Array(ic)
  for (let i = 0; i < ic; i++) indices[i] = dv.getUint16(iAt + i * 2, true)
  const tris = ic / 3
  const triLayer = new Uint8Array(tris), triSub = new Uint8Array(tris), triPart = new Uint8Array(tris)
  for (let r = 0; r < rc; r++) {
    const o = HEADER + r * RANGE_BYTES
    const first = dv.getUint32(o, true) / 3, len = dv.getUint32(o + 4, true) / 3, l = dv.getUint32(o + 8, true), s = dv.getUint32(o + 12, true)
    for (let t = first; t < first + len; t++) { triLayer[t] = l; triSub[t] = s; triPart[t] = part[indices[t * 3]] }
  }
  return { positions, normals, uvs, layer, flags, sub, part, indices, triLayer, triSub, triPart, triangles: tris }
}

/** A baked car as the gates read it. `lod1` is its far skin. */
export interface Bake { record: BakedCarRecord; mesh: HmsMesh; lod1: HmsMesh | null }

/** The record of car `id` and its decoded exterior (and far skin when present): `{ record, mesh, lod1 }`, or null. */
export function readBake(bakeDir: string, id: string): Bake | null {
  const path = join(bakeDir, `${id}.json`)
  if (!existsSync(path)) return null
  // The bake wrote it. A record without a hero mesh is not a baked car, and that is all that is checked.
  const record: BakedCarRecord = JSON.parse(readFileSync(path, 'utf8'))
  if (!record.heroMesh?.url) return null
  const load = (d: { url: string }) => decodeHms(new Uint8Array(readFileSync(join(bakeDir, d.url))))
  return { record, mesh: load(record.heroMesh), lod1: record.heroLod1?.url ? load(record.heroLod1) : null }
}
