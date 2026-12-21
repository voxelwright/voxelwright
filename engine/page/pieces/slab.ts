import { DEVICE } from '../bay.ts'
import type { DeformState } from '../crash-field.ts'
import type { CrashOpening } from '../crash-opening.ts'
import { sortFaces, type SortFacesScratch, type SortedFaces } from '../sort-faces.ts'
import type { Born } from '../told.ts'
import { releaseBuffer } from '../wasm.ts'
import type { Faces, FaceSlab, Held } from './types.ts'

export function createFaceStorage(device: GPUDevice, liveList: readonly Held[], deferDestroy: (buf: GPUBuffer) => void) {
  // Consolidated growable Mega Face Slab (24 bytes/face, VERTEX | STORAGE | COPY_DST | COPY_SRC, #1495):
  // holds all transient debris AND shared pieces <= SLAB_MAX_PIECE in one GPU buffer so compute-culled
  // `drawIndirect` renders every standard piece in a single draw call with zero per-piece vertex-buffer switches.
  // Oversized refitted meshes (> SLAB_MAX_PIECE, e.g. 60-90K smooth car refits) keep dedicated sliced buffers (#958).
  const SLAB_INITIAL_FACES = DEVICE === 'phone' ? 16_384 : 65_536
  const SLAB_MAX_FACES = DEVICE === 'phone' ? 131_072 : 524_288
  const SLAB_MAX_PIECE = 32_768
  const megaSlab: FaceSlab = {
    buffer: device.createBuffer({
      label: 'piece mega face slab',
      size: SLAB_INITIAL_FACES * 24,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    }),
    free: [{ at: 0, size: SLAB_INITIAL_FACES }],
    used: 0,
    cap: SLAB_INITIAL_FACES,
    isMega: true,
  }
  let megaSlabVersion = 1
  const slabs: FaceSlab[] = [megaSlab]
  const growMegaSlab = (needExtra: number): boolean => {
    const canCopy = typeof device.createCommandEncoder === 'function' && typeof device.queue.submit === 'function'
    if (!canCopy) return false
    const minCap = megaSlab.cap + needExtra
    if (minCap > SLAB_MAX_FACES) return false
    let nextCap = megaSlab.cap
    while (nextCap < minCap) nextCap = Math.min(SLAB_MAX_FACES, nextCap * 2)
    if (nextCap <= megaSlab.cap) return false
    const oldBuf = megaSlab.buffer
    const oldCap = megaSlab.cap
    const newBuf = device.createBuffer({
      label: 'piece mega face slab',
      size: nextCap * 24,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    })
    const enc = device.createCommandEncoder({ label: 'piece-mega-slab-grow' })
    enc.copyBufferToBuffer(oldBuf, 0, newBuf, 0, oldCap * 24)
    device.queue.submit([enc.finish()])
    megaSlab.buffer = newBuf
    megaSlab.cap = nextCap
    megaSlabVersion++
    // Append newly grown free tail and coalesce with any trailing free run.
    const added = { at: oldCap, size: nextCap - oldCap }
    const tail = megaSlab.free.length ? megaSlab.free[megaSlab.free.length - 1] : null
    if (tail && tail.at + tail.size === added.at) tail.size += added.size
    else megaSlab.free.push(added)
    // Refresh buffer pointers on all live pieces referencing the mega slab.
    for (let i = 0; i < liveList.length; i++) {
      const p = liveList[i]
      if (p.held.slab === megaSlab) {
        p.held.faces = newBuf
        p.faces = newBuf
      }
      if (p.bent && p.bent.mesh.slab === megaSlab) {
        p.bent.mesh.faces = newBuf
      }
    }
    deferDestroy(oldBuf)
    return true
  }
  const allocSlab = (count: number): { slab: FaceSlab; first: number; size: number } | null => {
    const size = (count + 3) & ~3
    if (size <= 0 || size > SLAB_MAX_PIECE) return null
    for (let attempt = 0; attempt < 2; attempt++) {
      for (let i = 0; i < megaSlab.free.length; i++) {
        const run = megaSlab.free[i]
        if (run.size < size) continue
        const first = run.at
        if (run.size === size) megaSlab.free.splice(i, 1)
        else { run.at += size; run.size -= size }
        megaSlab.used += size
        return { slab: megaSlab, first, size }
      }
      if (attempt === 0 && growMegaSlab(size)) continue
      break
    }
    return null
  }
  const freeSlab = (slab: FaceSlab, at: number, size: number) => {
    slab.used -= size
    let i = 0
    while (i < slab.free.length && slab.free[i].at < at) i++
    slab.free.splice(i, 0, { at, size })
    const here = slab.free[i], next = slab.free[i + 1], before = slab.free[i - 1]
    if (next && here.at + here.size === next.at) { here.size += next.size; slab.free.splice(i + 1, 1) }
    if (before && before.at + before.size === here.at) { before.size += here.size; slab.free.splice(i, 1) }
  }

  // Bounded reusable upload staging buffers for `sortFaces` (`queue.writeBuffer` copies synchronously per WebGPU spec, #544).
  const MAX_SORT_WORDS = DEVICE === 'phone' ? 524_288 : 1_048_576
  const MAX_MASK_BYTES = DEVICE === 'phone' ? 262_144 : 524_288
  let sortWords = new Uint32Array(0)
  let sortMask = new Uint8Array(0)
  const unpooledMasks: Uint8Array<ArrayBuffer>[] = []
  const sortScratch: SortFacesScratch = {
    words(need) {
      if (need > MAX_SORT_WORDS) return new Uint32Array(need)
      if (need > sortWords.length) {
        let cap = Math.max(4096, sortWords.length)
        while (cap < need) cap *= 2
        sortWords = new Uint32Array(Math.min(cap, MAX_SORT_WORDS))
      }
      return sortWords
    },
    mask(need) {
      if (need > MAX_MASK_BYTES) {
        const m = new Uint8Array(need)
        unpooledMasks.push(m)
        return m
      }
      if (need > sortMask.length) {
        let cap = Math.max(4096, sortMask.length)
        while (cap < need) cap *= 2
        sortMask = new Uint8Array(Math.min(cap, MAX_MASK_BYTES))
      }
      return sortMask
    },
  }
  /** Sorted faces on the GPU: in a debris slab when asked and they fit, else in a buffer of their own. */
  const toGpu = (res: SortedFaces, torn: boolean, useSlab = false): Faces => {
    const { sorted, count, glass, hasLamp } = res
    if (useSlab && count > 0 && count <= SLAB_MAX_PIECE) {
      const alloc = allocSlab(count)
      if (alloc) {
        device.queue.writeBuffer(alloc.slab.buffer, alloc.first * 24, sorted)
        return { faces: alloc.slab.buffer, first: alloc.first, count, glass, hasLamp, slab: alloc.slab, slabSize: alloc.size }
      }
    }
    const faces = device.createBuffer({ label: torn ? 'torn body mesh' : 'piece faces', size: Math.max(24, sorted.byteLength), usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
    if (sorted.byteLength > 0) device.queue.writeBuffer(faces, 0, sorted)
    return { faces, first: 0, count, glass, hasLamp }
  }
  /** A look's faces on the GPU: the solid ones first, then the glass, each with its corners' smooth words. */
  const upload = (born: Born, deform?: DeformState, openings: readonly CrashOpening[] = [], useSlab = false): Faces => {
    unpooledMasks.length = 0
    let sorted: Uint32Array<ArrayBuffer> | null = null
    try {
      const res = sortFaces(born, deform, openings, sortScratch)
      sorted = res.sorted
      return toGpu(res, openings.length > 0, useSlab)
    } finally {
      if (sorted && sorted.buffer !== sortWords.buffer) releaseBuffer(sorted.buffer)
      for (const m of unpooledMasks) releaseBuffer(m.buffer)
      unpooledMasks.length = 0
    }
  }
  const release = (held: Faces) => {
    if (held.slab && held.slabSize) freeSlab(held.slab, held.first, held.slabSize)
    // Defer destruction past the current frame's synchronous `queue.submit` and GPU completion so a buffer
    // bound earlier in the same encoder (e.g. `castShadows` before `prepare`) is never destroyed before submit (#544).
    else queueMicrotask(() => deferDestroy(held.faces))
  }

  return {
    upload, release, megaSlab,
    get version() { return megaSlabVersion },
    destroy() {
      for (const slab of slabs) {
        try { slab.buffer.destroy() } catch { /* ignore */ }
      }
      slabs.length = 0
    },
  }
}
