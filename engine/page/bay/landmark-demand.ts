import { place } from '../../runtime/utm.ts'
import { releaseBuffer } from '../wasm.ts'
import type { Landmark, TileBuffer } from './context.ts'

export const LND1_MAGIC = 0x31444e4c
export const LND1_VERSION = 1
export const LNDB_MAGIC = 0x42444e4c
export const LNDB_VERSION = 1
export const LNDB_MAX_PACKS = 256
export const LANDMARK_STUB_STEP = 65535
export const PHONE_MAX_LOADED_LANDMARKS = 6

const VOL_FLAG_OVER_GROUND = 0x8000
const FLAG_REPLACES_LOT = 1 << 4
const SECTION_SHAPES = 1 << 4
const LND1_HEADER_BYTES = 104
const LANDMARK_BOX_PAD_CELLS = 16

export interface LandmarkPackMeta {
  readonly id: number
  readonly flags: number
  readonly replacesLot: boolean
  readonly reach: readonly [number, number, number, number, number, number]
  readonly steps: readonly number[]
}

export interface LandmarkBox {
  readonly id: number
  readonly minX: number
  readonly minZ: number
  readonly maxX: number
  readonly maxZ: number
  readonly replacesLot: boolean
  readonly steps: readonly number[]
}

interface Lnd1VolumeSpan {
  readonly offset: number
  readonly end: number
  readonly stepDm: number
}

interface Lnd1Layout {
  readonly meta: LandmarkPackMeta
  readonly volumes: readonly Lnd1VolumeSpan[]
  readonly gridsStart: number
  readonly tailStart: number
  readonly tailEnd: number
}

export interface SplitLandmarkBundle {
  readonly stubBundle: ArrayBuffer
  readonly meta: LandmarkPackMeta[]
  readonly rawPacks: Map<number, Uint8Array>
}

export interface LandmarkDemandStore {
  readonly stubBundle: ArrayBuffer
  readonly meta: readonly LandmarkPackMeta[]
  getPack(id: number, minStep: number): Promise<ArrayBuffer | null>
  /** Test/telemetry helper: total bytes currently held in JS for per-ID landmark packs. */
  storedBytes(): number
  /** Resolves once background compression of all slices has settled. */
  ready(): Promise<void>
}

const align4 = (n: number) => (n + 3) & ~3

function inspectLnd1(bytes: Uint8Array): Lnd1Layout | null {
  const len = bytes.byteLength
  if (len < LND1_HEADER_BYTES) return null
  const dv = new DataView(bytes.buffer, bytes.byteOffset, len)
  if (dv.getUint32(0, true) !== LND1_MAGIC || dv.getUint32(4, true) !== LND1_VERSION) return null
  const id = dv.getUint32(8, true)
  const flags = dv.getUint32(12, true)
  const volN = dv.getUint32(16, true)
  const sections = dv.getUint32(24, true)
  if (volN > 16) return null
  const reach: [number, number, number, number, number, number] = [
    dv.getFloat32(32, true), dv.getFloat32(36, true), dv.getFloat32(40, true),
    dv.getFloat32(44, true), dv.getFloat32(48, true), dv.getFloat32(52, true),
  ]
  let cursor = LND1_HEADER_BYTES
  const volumes: Lnd1VolumeSpan[] = []
  const stepSet = new Set<number>()
  for (let i = 0; i < volN; i++) {
    if (cursor + 12 > len) return null
    const start = cursor
    const rawStep = dv.getUint32(cursor, true)
    const brickN = dv.getUint32(cursor + 4, true)
    const poolN = dv.getUint32(cursor + 8, true)
    cursor += 12
    const end = align4(cursor + brickN * 24 + poolN * 2)
    if (end > len) return null
    const stepDm = rawStep & ~VOL_FLAG_OVER_GROUND
    if (stepDm === 0) return null
    volumes.push({ offset: start, end, stepDm })
    stepSet.add(stepDm)
    cursor = end
  }
  const gridsStart = cursor
  const gridBytesPerRun = [8, 4, 4, 4]
  for (let bit = 0; bit < 4; bit++) {
    if ((sections & (1 << bit)) === 0) continue
    if (cursor + 24 > len) return null
    const runs = dv.getUint32(cursor + 20, true)
    cursor += 24 + runs * gridBytesPerRun[bit]
    if (cursor > len) return null
  }
  const steps = [...stepSet].sort((a, b) => a - b)
  return {
    meta: { id, flags, replacesLot: (flags & FLAG_REPLACES_LOT) !== 0, reach, steps },
    volumes,
    gridsStart,
    tailStart: cursor,
    tailEnd: len,
  }
}

/**
 * Produces a standalone valid `LND1` `ArrayBuffer` filtered to volumes with `step_dm >= minStep`.
 * Passing `LANDMARK_STUB_STEP` strips all voxel volumes and dense 2D grids while preserving
 * `id`, `flags`, `reach`, `night`, `decks`, and `shapes` verbatim.
 */
export function filterLnd1ByMinStep(raw: Uint8Array, minStep: number): ArrayBuffer {
  const eff = Math.max(1, Math.min(LANDMARK_STUB_STEP, Math.floor(minStep)))
  if (eff <= 1) {
    const out = new Uint8Array(raw.byteLength)
    out.set(raw)
    return out.buffer
  }
  const layout = inspectLnd1(raw)
  if (!layout) {
    const out = new Uint8Array(raw.byteLength)
    out.set(raw)
    return out.buffer
  }
  if (eff >= LANDMARK_STUB_STEP) {
    const tailLen = layout.tailEnd - layout.tailStart
    const out = new Uint8Array(LND1_HEADER_BYTES + tailLen)
    out.set(raw.subarray(0, LND1_HEADER_BYTES), 0)
    const dv = new DataView(out.buffer)
    dv.setUint32(16, 0, true) // vol_n = 0
    dv.setUint32(24, dv.getUint32(24, true) & SECTION_SHAPES, true) // keep shapes bit only
    if (tailLen > 0) out.set(raw.subarray(layout.tailStart, layout.tailEnd), LND1_HEADER_BYTES)
    return out.buffer
  }
  const kept = layout.volumes.filter((v) => v.stepDm >= eff)
  if (kept.length === layout.volumes.length) {
    const out = new Uint8Array(raw.byteLength)
    out.set(raw)
    return out.buffer
  }
  let volBytes = 0
  for (const v of kept) volBytes += v.end - v.offset
  const restLen = layout.tailEnd - layout.gridsStart
  const out = new Uint8Array(LND1_HEADER_BYTES + volBytes + restLen)
  out.set(raw.subarray(0, LND1_HEADER_BYTES), 0)
  new DataView(out.buffer).setUint32(16, kept.length, true)
  let pos = LND1_HEADER_BYTES
  for (const v of kept) {
    const slice = raw.subarray(v.offset, v.end)
    out.set(slice, pos)
    pos += slice.byteLength
  }
  if (restLen > 0) out.set(raw.subarray(layout.gridsStart, layout.tailEnd), pos)
  return out.buffer
}

/**
 * Splits an `LNDB` bundle (or single `LND1` pack) into a tiny `LNDB` metadata stub bundle
 * (~150-250 KB for all of SF) plus per-ID `LND1` slices for on-demand loading (#2509).
 */
export function splitLandmarkBundle(bundle: TileBuffer): SplitLandmarkBundle | null {
  const total = bundle.byteLength
  if (total < 16) return null
  const view = new DataView(bundle)
  const magic = view.getUint32(0, true)
  const version = view.getUint32(4, true)
  const slices: Uint8Array[] = []
  if (magic === LNDB_MAGIC && version === LNDB_VERSION) {
    const count = view.getUint32(8, true)
    if (count === 0 || count > LNDB_MAX_PACKS) return null
    let cursor = 16
    for (let i = 0; i < count; i++) {
      if (cursor + 4 > total) return null
      const len = view.getUint32(cursor, true)
      cursor += 4
      if (len === 0 || cursor + len > total) return null
      const copy = new Uint8Array(len)
      copy.set(new Uint8Array(bundle, cursor, len))
      slices.push(copy)
      cursor += len
    }
    if (cursor !== total) return null
  } else if (magic === LND1_MAGIC && version === LND1_VERSION) {
    const copy = new Uint8Array(total)
    copy.set(new Uint8Array(bundle))
    slices.push(copy)
  } else {
    return null
  }

  const meta: LandmarkPackMeta[] = []
  const rawPacks = new Map<number, Uint8Array>()
  const stubs: Uint8Array[] = []
  let stubBodyBytes = 0
  for (const slice of slices) {
    const layout = inspectLnd1(slice)
    if (!layout) return null
    meta.push(layout.meta)
    rawPacks.set(layout.meta.id, slice)
    const stub = new Uint8Array(filterLnd1ByMinStep(slice, LANDMARK_STUB_STEP))
    stubs.push(stub)
    stubBodyBytes += 4 + stub.byteLength
  }

  const stubBundle = new Uint8Array(16 + stubBodyBytes)
  const outView = new DataView(stubBundle.buffer)
  outView.setUint32(0, LNDB_MAGIC, true)
  outView.setUint32(4, LNDB_VERSION, true)
  outView.setUint32(8, stubs.length, true)
  outView.setUint32(12, 0, true)
  let pos = 16
  for (const stub of stubs) {
    outView.setUint32(pos, stub.byteLength, true)
    pos += 4
    stubBundle.set(stub, pos)
    pos += stub.byteLength
    releaseBuffer(stub.buffer)
  }
  return { stubBundle: stubBundle.buffer, meta, rawPacks }
}

/**
 * Computes conservative world-cell XZ bounding boxes for every placed landmark hero,
 * matching `engine/core/src/bay/pack.rs::hero` exactly so on-demand loading triggers
 * before any tile load, sector build, or physics query can touch the landmark.
 */
export function computeLandmarkBoxes(heroes: readonly Landmark[], meta: readonly LandmarkPackMeta[]): LandmarkBox[] {
  const byId = new Map<number, LandmarkPackMeta>()
  for (const m of meta) byId.set(m.id, m)
  const boxes: LandmarkBox[] = []
  for (const h of heroes) {
    if (h.only === 'night') continue
    const m = byId.get(h.sort)
    if (!m) continue
    const at = place(h.at[0], h.at[1])
    const toward = place(h.toward[0], h.toward[1])
    const x = Math.round(at.x)
    const z = Math.round(at.z)
    const turn = Math.round(Math.atan2(toward.z - at.z, toward.x - at.x) * 1e6)
    const t = turn * 1e-6
    const along0 = Math.cos(t)
    const along1 = Math.sin(t)
    const r = m.reach
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity
    for (const [u, w] of [[r[0], r[2]], [r[3], r[2]], [r[0], r[5]], [r[3], r[5]]] as const) {
      const cx = x + Math.trunc((u * along0 - w * along1) * 10)
      const cz = z + Math.trunc((u * along1 + w * along0) * 10)
      if (cx - 1 < minX) minX = cx - 1
      if (cz - 1 < minZ) minZ = cz - 1
      if (cx + 1 > maxX) maxX = cx + 1
      if (cz + 1 > maxZ) maxZ = cz + 1
    }
    boxes.push({
      id: h.sort,
      minX: minX - LANDMARK_BOX_PAD_CELLS,
      minZ: minZ - LANDMARK_BOX_PAD_CELLS,
      maxX: maxX + LANDMARK_BOX_PAD_CELLS,
      maxZ: maxZ + LANDMARK_BOX_PAD_CELLS,
      replacesLot: m.replacesLot,
      steps: m.steps,
    })
  }
  return boxes
}

/**
 * Picks the exact `minStep` needed so `landmarks::volume_for_step_mode(cell)` returns the
 * identical volume as a full load: full detail (`1`) at fine L0 range (`cell <= 8`) or for
 * lot-replacing buildings, and coarsest `step <= cell` at distant L1/L2 range.
 */
export function wantedLandmarkStep(box: LandmarkBox, cell: number): number {
  if (cell <= 8 || box.replacesLot || !box.steps.length) return 1
  let best = 0
  for (const s of box.steps) {
    if (s <= cell && s > best) best = s
  }
  return best > 0 ? best : box.steps[0]
}

export function boxesOverlap(ax0: number, az0: number, ax1: number, az1: number, b: LandmarkBox): boolean {
  return ax1 >= b.minX && ax0 <= b.maxX && az1 >= b.minZ && az0 <= b.maxZ
}

async function pipeStream(bytes: Uint8Array, stream: TransformStream<Uint8Array, Uint8Array>): Promise<Uint8Array> {
  const writer = stream.writable.getWriter()
  const writeP = writer.write(bytes).then(() => writer.close())
  const reader = stream.readable.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    total += value.byteLength
  }
  await writeP
  const out = new Uint8Array(total)
  let off = 0
  for (const c of chunks) {
    out.set(c, off)
    off += c.byteLength
    releaseBuffer(c.buffer)
  }
  return out
}

const canStreamGzip = (): boolean =>
  typeof CompressionStream === 'function' && typeof DecompressionStream === 'function'

/**
 * Holds all per-landmark `LND1` packs on the page in compact gzip-compressed form (~4-5 MB vs 36.4 MB raw),
 * immediately releasing the raw `landmarks.bin` ArrayBuffer so phone JS heap stays lean (#2509).
 */
export function createLandmarkDemandStore(rawBundle: TileBuffer): LandmarkDemandStore | null {
  const split = splitLandmarkBundle(rawBundle)
  if (!split) return null
  if (rawBundle instanceof ArrayBuffer) releaseBuffer(rawBundle)

  const rawPacks = split.rawPacks
  const compressed = new Map<number, Uint8Array>()
  const compressDone = (async () => {
    if (!canStreamGzip()) return
    // Compress largest packs first so JS heap drops quickly without blocking boot.
    const entries = [...rawPacks.entries()].sort((a, b) => b[1].byteLength - a[1].byteLength)
    for (const [id, raw] of entries) {
      try {
        const gz = await pipeStream(raw, new CompressionStream('gzip') as unknown as TransformStream<Uint8Array, Uint8Array>)
        if (gz.byteLength < raw.byteLength) {
          compressed.set(id, gz)
          rawPacks.delete(id)
          releaseBuffer(raw.buffer)
        } else {
          releaseBuffer(gz.buffer)
        }
      } catch {
        // Keep raw slice if gzip fails on this platform.
      }
    }
  })()

  async function readRaw(id: number): Promise<{ bytes: Uint8Array; owned: boolean } | null> {
    const raw = rawPacks.get(id)
    if (raw) return { bytes: raw, owned: false }
    const gz = compressed.get(id)
    if (!gz) return null
    try {
      const bytes = await pipeStream(gz, new DecompressionStream('gzip') as unknown as TransformStream<Uint8Array, Uint8Array>)
      return { bytes, owned: true }
    } catch {
      return null
    }
  }

  return {
    stubBundle: split.stubBundle,
    meta: split.meta,
    async getPack(id: number, minStep: number): Promise<ArrayBuffer | null> {
      const got = await readRaw(id)
      if (!got) return null
      if (got.owned && minStep <= 1 && got.bytes.byteOffset === 0 && got.bytes.byteLength === got.bytes.buffer.byteLength) {
        return got.bytes.buffer as ArrayBuffer
      }
      try {
        return filterLnd1ByMinStep(got.bytes, minStep)
      } finally {
        if (got.owned) releaseBuffer(got.bytes.buffer)
      }
    },
    storedBytes() {
      let sum = split.stubBundle.byteLength
      for (const b of rawPacks.values()) sum += b.byteLength
      for (const b of compressed.values()) sum += b.byteLength
      return sum
    },
    ready: () => compressDone,
  }
}
