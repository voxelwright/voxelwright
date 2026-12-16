// Reusable bespoke 3D wheel asset container (`WHL1`, #1094): one binary pack per wheel design, indexed strictly by
// in-game wheel IDs (never real-world vehicle or wheel brand names).
//
// Layout matches `ORC1` / `HSK1`:
//   [4 B magic 'WHL1'][u32 LE headerLen (4-byte padded JSON)][4-byte-aligned binary sections]
//
// Each pack ships 3 indexed LODs (`L0`, `L1`, `L2`) in the exact `VERT_FLOATS = 15` vertex layout of `page/wheels.ts`
// with outward CCW triangle winding (`cullMode: 'back'`), closed silhouette coverage (zero see-through holes),
// spinning vs static part flags (rotating rim/tyre/rotor vs fixed caliper/dust shield), and PBR material attributes
// (metallic, roughness, finish kind). Cars bind a `wheelId` in their manifest/pack (`WheelLook.wheelId`), decoupling
// wheel art from car bodies and enabling wheel swapping across vehicles.

import { huskCandidate } from './husk-candidate.ts'

export const WHEEL_PACK_MAGIC = 'WHL1'
export const WHEEL_PACK_VERSION = 1
export const WHEEL_VERT_FLOATS = 15
export const WHEEL_LOD_COUNT = 3

/** Strictly in-game wheel IDs: lowercase ASCII letters, digits, underscores or hyphens (1..64 chars). */
export const WHEEL_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/

/** FNV-1a 32-bit hash for lowercase ASCII tokens (avoids embedding real-world brand strings in source or bundles). */
function fnv1a32(token: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < token.length; i++) {
    h ^= token.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h
}

/** Rejects real-world automotive or wheel-maker tokens in wheel IDs/filenames (IP hygiene rule, stored as FNV-1a hashes). */
const FORBIDDEN_WHEEL_TOKEN_HASHES = new Set<number>([
  0x0bb843b0, 0x0f6c49c3, 0x11586417, 0x13946aae, 0x1432148d, 0x14981e49, 0x156816b9, 0x18da2f12,
  0x19c6eb4d, 0x1bb4fe9c, 0x1d7a7b7a, 0x1e37f00e, 0x1e5a0074, 0x1f9ddc17, 0x20628bb9, 0x213d2f02,
  0x22f89336, 0x232c53d0, 0x2712f234, 0x2d80c9d6, 0x32a06a98, 0x34c28aa0, 0x3758b91c, 0x3a860f2a,
  0x3b95f850, 0x444757f5, 0x4d480050, 0x537801fd, 0x53ad6ea9, 0x551a7a0d, 0x560f4929, 0x595ef624,
  0x5d2040e3, 0x5e59781c, 0x64809865, 0x67bfb442, 0x69745f51, 0x6cabe59e, 0x6dbdfb63, 0x73c205bd,
  0x746683cc, 0x7598eb7f, 0x77f7cc88, 0x7d995897, 0x7fd2906a, 0x8689dbbc, 0x9a7842af, 0xa0cdb297,
  0xa0fac112, 0xa1552974, 0xa47b3de4, 0xaeeccc61, 0xafb63e28, 0xb153ee57, 0xbe1206a7, 0xc2c7e2d1,
  0xc3a4dcd6, 0xc4ed61ce, 0xcbcd2dca, 0xce06faf1, 0xd18e87f6, 0xe1035853, 0xe111a487, 0xe18869de,
  0xe9b0c8cd, 0xf2381a57, 0xfd3125e1,
])
const validIdCache = new Map<string, boolean>()

export type WheelPackLod = 0 | 1 | 2
export type WheelPackSource = 'reference-image' | 'glb' | 'procedural'

export interface WheelPackLevelMeta {
  readonly lod: WheelPackLod
  readonly vertexCount: number
  readonly indexCount: number
  readonly indexFormat: 'uint16' | 'uint32'
  readonly triangles: number
}

export interface WheelPackFinishMeta {
  readonly color: readonly [number, number, number]
  readonly lipColor?: readonly [number, number, number]
  readonly metallic: number
  readonly roughness: number
  readonly clearcoat: number
}

export interface WheelPackHeader {
  readonly version: number
  readonly id: string
  readonly source: WheelPackSource
  readonly rimShare: number
  readonly spokeCount?: number
  readonly style?: string
  readonly tread: 'rib' | 'block' | 'slick'
  readonly shoulder: number
  readonly lettering: boolean
  readonly caliper: readonly [number, number, number]
  readonly cap: readonly [number, number, number]
  readonly finish: WheelPackFinishMeta
  readonly levels: readonly WheelPackLevelMeta[]
  readonly sections?: Readonly<Record<string, readonly [number, number]>>
}

export interface WheelPackLodData {
  readonly vertices: Float32Array<ArrayBuffer>
  readonly indices: Uint16Array<ArrayBuffer> | Uint32Array<ArrayBuffer>
  readonly indexFormat: 'uint16' | 'uint32'
  readonly vertexCount: number
  readonly indexCount: number
  readonly lod: WheelPackLod
}

export interface DecodedWheelPack {
  readonly header: WheelPackHeader
  readonly lods: readonly [WheelPackLodData, WheelPackLodData, WheelPackLodData]
}

/** Validates that `id` is a safe, strictly in-game wheel identifier with zero real-world brand tokens. */
export function isValidWheelId(id: string): boolean {
  if (typeof id !== 'string') return false
  const cached = validIdCache.get(id)
  if (cached !== undefined) return cached
  let ok = WHEEL_ID_RE.test(id)
  if (ok) {
    const tokens = id.toLowerCase().split(/[_-]+/)
    for (let i = 0; i < tokens.length; i++) {
      if (FORBIDDEN_WHEEL_TOKEN_HASHES.has(fnv1a32(tokens[i]))) { ok = false; break }
    }
    if (ok && tokens.length > 1 && FORBIDDEN_WHEEL_TOKEN_HASHES.has(fnv1a32(tokens.join('')))) ok = false
  }
  if (validIdCache.size < 256) validIdCache.set(id, ok)
  return ok
}

/** Asserts `id` is a valid strictly in-game wheel ID; throws with a clear reason otherwise. */
export function assertValidWheelId(id: string): string {
  if (!isValidWheelId(id)) {
    throw new Error(`invalid wheel id "${id}": must match ${WHEEL_ID_RE} and contain no real-world brand names`)
  }
  return id
}

/** Encodes a validated 3-LOD bespoke wheel into a `WHL1` binary container. */
export function encodeWheelPack(
  headerInput: Omit<WheelPackHeader, 'version' | 'levels' | 'sections'>,
  lods: readonly [WheelPackLodData, WheelPackLodData, WheelPackLodData],
): Uint8Array<ArrayBuffer> {
  assertValidWheelId(headerInput.id)
  if (lods.length !== WHEEL_LOD_COUNT) throw new Error(`WHL1 requires ${WHEEL_LOD_COUNT} LODs`)
  const sections: Record<string, ArrayBufferView> = {}
  const levels: WheelPackLevelMeta[] = []
  for (let i = 0; i < WHEEL_LOD_COUNT; i++) {
    const lod = lods[i]
    if (lod.lod !== i) throw new Error(`WHL1 LOD ${i} has mismatched lod tag ${lod.lod}`)
    if (lod.vertexCount <= 0 || lod.vertices.length !== lod.vertexCount * WHEEL_VERT_FLOATS) {
      throw new Error(`WHL1 LOD ${i} vertex count/length mismatch`)
    }
    if (lod.indexCount <= 0 || lod.indexCount % 3 !== 0 || lod.indices.length !== lod.indexCount) {
      throw new Error(`WHL1 LOD ${i} index count/length mismatch`)
    }
    const wantFmt = lod.indices instanceof Uint32Array ? 'uint32' : 'uint16'
    if (lod.indexFormat !== wantFmt) throw new Error(`WHL1 LOD ${i} indexFormat ${lod.indexFormat} != ${wantFmt}`)
    sections[`L${i}.vertex`] = lod.vertices
    sections[`L${i}.index`] = lod.indices
    levels.push({
      lod: i as WheelPackLod,
      vertexCount: lod.vertexCount,
      indexCount: lod.indexCount,
      indexFormat: lod.indexFormat,
      triangles: lod.indexCount / 3,
    })
  }
  let at = 0
  const placed: Record<string, [number, number]> = {}
  for (const [name, view] of Object.entries(sections)) {
    placed[name] = [at, view.byteLength]
    at += Math.ceil(view.byteLength / 4) * 4
  }
  const fullHeader: WheelPackHeader = {
    ...headerInput,
    version: WHEEL_PACK_VERSION,
    levels,
    sections: placed,
  }
  const json = new TextEncoder().encode(JSON.stringify(fullHeader))
  const headLen = Math.ceil(json.length / 4) * 4
  const out = new Uint8Array(new ArrayBuffer(8 + headLen + at))
  out.set(new TextEncoder().encode(WHEEL_PACK_MAGIC), 0)
  new DataView(out.buffer).setUint32(4, headLen, true)
  out.set(json, 8)
  out.fill(0x20, 8 + json.length, 8 + headLen)
  for (const [name, view] of Object.entries(sections)) {
    out.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength), 8 + headLen + placed[name][0])
  }
  return out
}

/** Decodes and validates a `WHL1` binary container into 3 GPU-ready indexed LOD meshes. */
export function decodeWheelPack(raw: ArrayBuffer | Uint8Array): DecodedWheelPack {
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw)
  if (bytes.byteLength < 12) throw new Error('WHL1 pack too small')
  const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3])
  if (magic !== WHEEL_PACK_MAGIC) throw new Error(`not a ${WHEEL_PACK_MAGIC} wheel pack (got "${magic}")`)
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const headLen = dv.getUint32(4, true)
  if (headLen === 0 || 8 + headLen > bytes.byteLength) throw new Error('WHL1 header length out of bounds')
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + headLen))) as WheelPackHeader
  if (header.version !== WHEEL_PACK_VERSION) throw new Error(`unsupported WHL1 version ${header.version}`)
  assertValidWheelId(header.id)
  if (typeof header.rimShare !== 'number' || !Number.isFinite(header.rimShare) || header.rimShare <= 0.25 || header.rimShare >= 0.92) {
    throw new Error(`WHL1 ${header.id}: invalid rimShare ${String(header.rimShare)}`)
  }
  if (!Array.isArray(header.levels) || header.levels.length !== WHEEL_LOD_COUNT) {
    throw new Error(`WHL1 ${header.id}: expected ${WHEEL_LOD_COUNT} LODs`)
  }
  const section = (name: string): Uint8Array => {
    const s = header.sections?.[name]
    if (!s || s.length !== 2) throw new Error(`WHL1 ${header.id}: missing section ${name}`)
    const start = 8 + headLen + s[0]
    const end = start + s[1]
    if (s[0] < 0 || s[1] < 0 || end > bytes.byteLength) throw new Error(`WHL1 ${header.id}: section ${name} out of bounds`)
    return bytes.subarray(start, end)
  }
  const lods: WheelPackLodData[] = []
  for (let i = 0; i < WHEEL_LOD_COUNT; i++) {
    const meta = header.levels[i]
    if (!meta || meta.lod !== i) throw new Error(`WHL1 ${header.id}: missing LOD ${i}`)
    if (!Number.isSafeInteger(meta.vertexCount) || meta.vertexCount <= 0) throw new Error(`WHL1 ${header.id} L${i}: bad vertexCount`)
    if (!Number.isSafeInteger(meta.indexCount) || meta.indexCount <= 0 || meta.indexCount % 3 !== 0) {
      throw new Error(`WHL1 ${header.id} L${i}: bad indexCount`)
    }
    const vRaw = section(`L${i}.vertex`)
    if (vRaw.byteLength !== meta.vertexCount * WHEEL_VERT_FLOATS * 4) {
      throw new Error(`WHL1 ${header.id} L${i}: vertex byte length mismatch`)
    }
    const vCopy = new ArrayBuffer(vRaw.byteLength)
    new Uint8Array(vCopy).set(vRaw)
    const vertices = new Float32Array(vCopy)
    for (let k = 0; k < vertices.length; k++) {
      if (!Number.isFinite(vertices[k])) throw new Error(`WHL1 ${header.id} L${i}: non-finite vertex float at ${k}`)
    }
    const iRaw = section(`L${i}.index`)
    if (meta.indexFormat !== 'uint16' && meta.indexFormat !== 'uint32') {
      throw new Error(`WHL1 ${header.id} L${i}: unsupported indexFormat ${String(meta.indexFormat)}`)
    }
    const use32 = meta.indexFormat === 'uint32'
    const stride = use32 ? 4 : 2
    if (iRaw.byteLength !== meta.indexCount * stride) {
      throw new Error(`WHL1 ${header.id} L${i}: index byte length mismatch`)
    }
    const iCopy = new ArrayBuffer(iRaw.byteLength)
    new Uint8Array(iCopy).set(iRaw)
    const indices = use32 ? new Uint32Array(iCopy) : new Uint16Array(iCopy)
    for (let k = 0; k < indices.length; k++) {
      if (indices[k] >= meta.vertexCount) throw new Error(`WHL1 ${header.id} L${i}: index ${indices[k]} >= ${meta.vertexCount}`)
    }
    lods.push({
      vertices,
      indices,
      indexFormat: use32 ? 'uint32' : 'uint16',
      vertexCount: meta.vertexCount,
      indexCount: meta.indexCount,
      lod: i as WheelPackLod,
    })
  }
  return {
    header,
    lods: [lods[0], lods[1], lods[2]],
  }
}

/** Candidate URLs for a reusable wheel pack in priority order (shipped SF build, dev page folder, studio workbench). */
export function wheelPackUrls(wheelId: string, baseHref?: string): string[] {
  assertValidWheelId(wheelId)
  const file = `${wheelId}.bin`
  // A starter can be preloaded before the garage asks for its core. Even
  // the first request must read the candidate when its ID is already in use.
  if (baseHref && huskCandidate(baseHref)?.wheel === wheelId) return [`/workbench/asset/wheels/${file}`]
  const urls: string[] = []
  const push = (u: string) => { if (!urls.includes(u)) urls.push(u) }
  // Prefer module-relative URL first: resolves to `/page/wheels/<id>.bin` in dev and `sf/wheels/<id>.bin` in built realms with zero 404s.
  try {
    push(new URL(`./wheels/${file}`, import.meta.url).href)
  } catch { /* non-URL import environment */ }
  if (baseHref) push(new URL(`wheels/${file}`, baseHref).href)
  else push(`wheels/${file}`)
  push(`/workbench/asset/wheels/${file}`)
  return urls
}

import { releaseBuffer } from './wasm.ts'

/** Shared in-memory cache of decoded reusable wheel packs (pre-registered or fetched on demand by wheel ID). */
const packCache = new Map<string, DecodedWheelPack>()
const pendingLoads = new Map<string, Promise<DecodedWheelPack | null>>()
const failedIds = new Set<string>()
const packListeners = new Set<(id: string, pack: DecodedWheelPack) => void>()
const PHONE_MAX_WHEEL_PACKS = 8

function releaseWheelPackBuffers(pack: DecodedWheelPack): void {
  for (const lod of pack.lods) {
    releaseBuffer(lod.vertices.buffer)
    releaseBuffer(lod.indices.buffer)
  }
}

function evictWheelPacks(maxPacks = Infinity): void {
  if (!Number.isFinite(maxPacks)) return
  while (packCache.size > maxPacks) {
    const oldest = packCache.keys().next().value
    if (oldest === undefined) break
    const pack = packCache.get(oldest)
    packCache.delete(oldest)
    if (pack) releaseWheelPackBuffers(pack)
  }
}

let wheelPackCacheCap = Infinity
/** Bounds the in-memory decoded WHL1 CPU pack cache (phones evict LRU packs after GPU upload, #544). */
export function setWheelPackCacheCap(maxPacks: number): void {
  wheelPackCacheCap = Number.isFinite(maxPacks) ? Math.max(1, maxPacks | 0) : Infinity
  evictWheelPacks(wheelPackCacheCap)
}
export { PHONE_MAX_WHEEL_PACKS }

/** Registers a decoded or raw `WHL1` wheel pack in memory (usable in tests, tools, and preloaded bundles). */
export function registerWheelPack(packOrBytes: DecodedWheelPack | ArrayBuffer | Uint8Array): DecodedWheelPack {
  const pack = packOrBytes instanceof ArrayBuffer || packOrBytes instanceof Uint8Array
    ? decodeWheelPack(packOrBytes)
    : packOrBytes
  assertValidWheelId(pack.header.id)
  packCache.delete(pack.header.id)
  packCache.set(pack.header.id, pack)
  failedIds.delete(pack.header.id)
  evictWheelPacks(wheelPackCacheCap)
  for (const fn of packListeners) fn(pack.header.id, pack)
  return pack
}

/** Returns a cached decoded wheel pack synchronously if already loaded, or `null`. */
export function getCachedWheelPack(wheelId: string): DecodedWheelPack | null {
  if (!isValidWheelId(wheelId)) return null
  const hit = packCache.get(wheelId) ?? null
  if (hit) {
    packCache.delete(wheelId)
    packCache.set(wheelId, hit)
  }
  return hit
}

/** Clears cached wheel packs and failure state (primarily for tests or hot reload). */
export function clearWheelPackCache(): void {
  packCache.clear()
  pendingLoads.clear()
  failedIds.clear()
}

/** Subscribes to newly loaded wheel packs (returns an unsubscribe function). */
export function onWheelPackLoaded(fn: (id: string, pack: DecodedWheelPack) => void): () => void {
  packListeners.add(fn)
  return () => { packListeners.delete(fn) }
}

/**
 * Fetches and caches a reusable `WHL1` wheel pack asynchronously from candidate URLs.
 * Returns `null` cleanly if absent (never throws on 404 so cars fall back to procedural wheels without blocking).
 */
export function loadWheelPack(
  wheelId: string,
  opts?: { baseHref?: string; urls?: readonly string[]; fetchImpl?: typeof fetch },
): Promise<DecodedWheelPack | null> {
  if (!isValidWheelId(wheelId)) return Promise.resolve(null)
  const hit = packCache.get(wheelId)
  if (hit) return Promise.resolve(hit)
  if (failedIds.has(wheelId) && !opts?.urls) return Promise.resolve(null)
  const existing = pendingLoads.get(wheelId)
  if (existing && !opts?.urls) return existing
  const fetchFn = opts?.fetchImpl ?? (typeof fetch === 'function' ? fetch : null)
  if (!fetchFn) return Promise.resolve(null)
  const baseHref = opts?.baseHref ?? (typeof location !== 'undefined' ? location.href : undefined)
  const candidates = opts?.urls ?? wheelPackUrls(wheelId, baseHref)
  const task = (async () => {
    let allNotFound = candidates.length > 0
    for (const url of candidates) {
      try {
        const res = await fetchFn(url)
        if (!res.ok) {
          if (res.status !== 404) allNotFound = false
          continue
        }
        const buf = await res.arrayBuffer()
        let pack: DecodedWheelPack
        try {
          pack = decodeWheelPack(buf)
        } finally {
          releaseBuffer(buf)
        }
        if (pack.header.id !== wheelId) {
          releaseWheelPackBuffers(pack)
          continue
        }
        packCache.delete(wheelId)
        packCache.set(wheelId, pack)
        failedIds.delete(wheelId)
        evictWheelPacks(wheelPackCacheCap)
        for (const fn of packListeners) fn(wheelId, pack)
        return pack
      } catch {
        allNotFound = false
      }
    }
    if (allNotFound) failedIds.add(wheelId)
    return null
  })().finally(() => {
    pendingLoads.delete(wheelId)
  })
  pendingLoads.set(wheelId, task)
  return task
}
