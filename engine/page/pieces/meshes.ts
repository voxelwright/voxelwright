import { createHeroFaceCoverer, hasHeroCockpit, hasHeroEngineBay, releaseWornHero, type WornHero } from '../hero-vehicle.ts'
import type { CrashOpening } from '../crash-opening.ts'
import { DEVICE } from '../bay.ts'
import { crashGridShown, type DeformState } from '../crash-field.ts'
import { sortFacesJob, type SortFacesJob, type SortedFaces } from '../sort-faces.ts'
import { releaseBuffer } from '../wasm.ts'
import { createFaceStorage } from './slab.ts'
import type { Faces, Held, Pieces, Shared } from './types.ts'

/** Drawn frames between publication of a bent mesh and the next sort for new blows (#958). */
export const BENT_GAP = 4
/** Work per sort slice: one unit per row and one per cell in it. */
const FACE_SORT_UNITS = 24_000

/** Hero visuals handle new blows in their crash field and skip rebuilding the voxel mesh (#929). */
export function bentMeshStale(
  bent: { readonly state?: DeformState; readonly revision?: number; readonly hero?: WornHero; readonly nose?: CrashOpening },
  hero: WornHero | undefined,
  state: DeformState | undefined,
  nose: CrashOpening | undefined,
): boolean {
  if (bent.hero !== hero) return true
  if (hero) return false
  return bent.nose !== nose || bent.state !== state || bent.revision !== state?.revision
}

export function createPieceMeshes(device: GPUDevice, deferDestroy: (buf: GPUBuffer) => void) {
  const live = new Set<Held>()
  /** Dense swap-remove array of live pieces for zero-allocation indexed iteration during big debris collapses. */
  const liveList: Held[] = []
  /** Faces already on the GPU, by the array they came from: many pieces of one look (the street's cars, #450) draw from one buffer. */
  const common = new WeakMap<Uint32Array, Shared>()
  const storage = createFaceStorage(device, liveList, deferDestroy)
  const { upload, release } = storage

  /**
   * A refitted look's sorted words, one for every piece refitted to the same faces: sorted once, by the worker that
   * made them (smoother.ts) or here when the first of its pieces' turn comes, and let go when the last has them.
   */
  interface RefitLook {
    faces: Uint32Array<ArrayBuffer>
    smooth: Uint32Array<ArrayBuffer> | undefined
    res: SortedFaces | null
    sort?: SortFacesJob
    users: number
  }
  const refitLooks = new Map<Uint32Array, RefitLook>()
  /** Takes a hold on the look of these faces, with the worker's sorted words when they are whole and its own are not yet. */
  const holdLook = (faces: Uint32Array<ArrayBuffer>, smooth: Uint32Array<ArrayBuffer> | undefined, sorted: SortedFaces | undefined): RefitLook => {
    let look = refitLooks.get(faces)
    if (!look || look.smooth !== smooth) refitLooks.set(faces, look = { faces, smooth, res: null, users: 0 })
    // Words that are not one sorted copy of these faces (an older worker, a detached buffer) are not used: sorted here.
    if (!look.res && sorted && sorted.count * 2 === faces.length && sorted.sorted.length === sorted.count * 6 && sorted.glass <= sorted.count) {
      look.res = sorted
      look.sort = undefined
    }
    look.users++
    return look
  }
  const letLook = (look: RefitLook) => {
    if (--look.users > 0) return
    if (refitLooks.get(look.faces) === look) refitLooks.delete(look.faces)
    if (look.res) releaseBuffer(look.res.sorted.buffer)
    look.res = null
  }
  /** A refit's faces on their way to the GPU: written a slab a frame to a buffer nothing draws yet. */
  interface Refitting {
    piece: Held
    /** What the piece was drawing when asked: the swap is made only if it still is. */
    from: Shared
    look: RefitLook
    buffer: GPUBuffer | null
    /** Bytes written so far. */
    at: number
  }
  const refitting: Refitting[] = []
  /** Shared by crash rebuilds and refits. A 2 MB face write held the page 40–48 ms on a busy GPU (#958). */
  const FACE_BYTES_PER_FRAME = DEVICE === 'phone' ? 49_152 : 196_608
  const writeFaceSlab = (buffer: GPUBuffer, at: number, sorted: Uint32Array<ArrayBuffer>, budget: number): number => {
    const bytes = Math.min(sorted.byteLength - at, budget)
    if (bytes > 0) device.queue.writeBuffer(buffer, at, sorted, at / 4, bytes / 4)
    return bytes
  }
  const dropRefit = (r: Refitting) => {
    const buffer = r.buffer
    if (buffer) queueMicrotask(() => deferDestroy(buffer))
    r.buffer = null
    letLook(r.look)
  }
  const cancelRefit = (piece: Held) => {
    const i = refitting.findIndex((r) => r.piece === piece)
    if (i < 0) return
    dropRefit(refitting[i])
    refitting.splice(i, 1)
  }
  /**
   * Writes up to the remaining frame budget and swaps in each refit that is whole. When the worker did not
   * provide sorted words, advance one sort slice before writing anything for that look.
   */
  const pumpRefits = (budget: number) => {
    let sortedNow = false
    while (budget > 0 && refitting.length) {
      const r = refitting[0]
      if (!live.has(r.piece) || r.piece.held !== r.from) { refitting.shift(); dropRefit(r); continue }
      const look = r.look
      if (!look.res) {
        if (sortedNow) break
        sortedNow = true
        look.sort ??= sortFacesJob(look, undefined, [])
        look.res = look.sort.step(FACE_SORT_UNITS)
        if (!look.res) break
        look.sort = undefined
      }
      const res = look.res
      if (!r.buffer) r.buffer = device.createBuffer({ label: 'piece faces', size: Math.max(24, res.sorted.byteLength), usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
      const written = writeFaceSlab(r.buffer, r.at, res.sorted, budget)
      r.at += written
      budget -= written
      if (r.at < res.sorted.byteLength) break
      refitting.shift()
      const piece = r.piece
      release(piece.held)
      piece.held = { faces: r.buffer, first: 0, count: res.count, glass: res.glass, hasLamp: res.hasLamp, users: 1 }
      piece.faces = piece.held.faces; piece.first = 0; piece.count = res.count; piece.glass = res.glass; piece.hasLamp = res.hasLamp
      piece.hasPrev = false
      r.buffer = null
      letLook(look)
    }
  }

  const releaseBent = (piece: Held) => {
    const bent = piece.bent
    if (!bent) return
    piece.bent = undefined
    if (bent.sharedHero) {
      const { map, key, held } = bent.sharedHero
      if (--held.users === 0) {
        release(held)
        if (map.get(key) === held) map.delete(key)
      }
      return
    }
    release(bent.mesh)
  }
  /** Intact hero-filtered face buffers shared across cars of the same model/config (`(orig.kinds, born.faces, key)`). */
  const commonHero = new WeakMap<Uint16Array, WeakMap<Uint32Array, Map<string, Shared>>>()
  const heroShareKey = (piece: Held, hero: WornHero): string | null => {
    if (hero.hulk || hero.ejected || hero.planes.length > 0 || hero.live) return null
    const to = piece.texOffset
    return `${hasHeroEngineBay(hero) ? 1 : 0}:${hasHeroCockpit(hero) ? 1 : 0}:${Math.round((hero.original.cabinSill ?? 0) * 100)}:${to ? `${to[0]},${to[1]},${to[2]}` : '0,0,0'}`
  }
  const heroShareMap = (kinds: Uint16Array, faces: Uint32Array): Map<string, Shared> => {
    let byFaces = commonHero.get(kinds)
    if (!byFaces) commonHero.set(kinds, (byFaces = new WeakMap()))
    let byKey = byFaces.get(faces)
    if (!byKey) byFaces.set(faces, (byKey = new Map()))
    return byKey
  }
  /** Frames drawn (`prepare` with `advanceHistory`): the clock `BENT_GAP` goes by. */
  let drawnFrame = 0
  /** One replacement mesh at a time. Keep the previous visible mesh until the last byte has been written. */
  let bentJob: {
    readonly piece: Held
    readonly hero?: WornHero
    readonly faces: Uint32Array
    readonly state?: DeformState
    readonly revision?: number
    readonly repairEpoch?: number
    readonly nose?: CrashOpening
    readonly sharing?: { key: string; map: Map<string, Shared> }
    sort: SortFacesJob | null
    res: SortedFaces | null
    buffer: GPUBuffer | null
    at: number
  } | null = null
  const cancelBentJob = () => {
    const buffer = bentJob?.buffer
    if (buffer) queueMicrotask(() => deferDestroy(buffer))
    if (bentJob?.res) releaseBuffer(bentJob.res.sorted.buffer)
    bentJob = null
  }
  const pumpBent = (nowMs: number): number => {
    const job = bentJob
    if (!job) return FACE_BYTES_PER_FRAME
    const { piece, hero, state, revision, repairEpoch, nose, sharing } = job
    if (!live.has(piece) || !piece.cell || piece.meshDrawn || piece.sbvDrawn || piece.hero !== hero || piece.born.faces !== job.faces
      || (!hero && (piece.deform !== state || state?.repairEpoch !== repairEpoch || !state?.impactCount))
      || ((piece.deform?.hoodDamage ?? 0) >= 0.35 ? piece.opening : undefined) !== nose) {
      cancelBentJob()
      return FACE_BYTES_PER_FRAME
    }
    if (job.sort) {
      job.res = job.sort.step(FACE_SORT_UNITS)
      if (!job.res) return FACE_BYTES_PER_FRAME
      job.sort = null
    }
    const res = job.res!
    job.buffer ??= device.createBuffer({ label: nose ? 'torn body mesh' : 'piece faces', size: Math.max(24, res.sorted.byteLength), usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
    const written = writeFaceSlab(job.buffer, job.at, res.sorted, FACE_BYTES_PER_FRAME)
    job.at += written
    if (job.at === res.sorted.byteLength) {
      releaseBent(piece)
      const mesh: Shared = { faces: job.buffer, first: 0, count: res.count, glass: res.glass, hasLamp: res.hasLamp, users: 1 }
      const sharedHero = sharing && { ...sharing, held: mesh }
      sharedHero?.map.set(sharedHero.key, mesh)
      piece.bent = { state, revision, repairEpoch, hero, nose, mesh, sharedHero, usedAt: nowMs, sorted: drawnFrame }
      releaseBuffer(res.sorted.buffer)
      bentJob = null
    }
    return FACE_BYTES_PER_FRAME - written
  }
  /** Use the current faces in all views. Only the main draw requests new work. */
  const facesOf = (piece: Held, request = false, nowMs = performance.now()): Faces => {
    const state = piece.deform, hero = piece.hero
    if (piece.meshDrawn || piece.sbvDrawn || piece.born.faces.length === 0 || (!state?.impactCount && !hero)) {
      if (piece.bent) releaseBent(piece)
      return piece
    }
    const nose = (state?.hoodDamage ?? 0) >= 0.35 ? piece.opening : undefined
    if (piece.bent && (piece.bent.hero !== hero
      || (!hero && (piece.bent.state !== state || piece.bent.repairEpoch !== state?.repairEpoch)))) releaseBent(piece)
    const bent = piece.bent
    if ((!bent || (bentMeshStale(bent, hero, state, nose) && drawnFrame - bent.sorted >= BENT_GAP)) && request) {
      const key = hero && !nose ? heroShareKey(piece, hero) : null
      const map = hero && key !== null ? heroShareMap(hero.original.kinds, piece.born.faces) : null
      const shared = key !== null ? map?.get(key) : undefined
      if (shared && map && key !== null) {
        shared.users++
        piece.bent = { state, revision: state?.revision, hero, nose, mesh: shared, sharedHero: { map, key, held: shared }, usedAt: nowMs, sorted: drawnFrame }
        return shared
      }
      if (!bentJob) {
        // The displayed grid can lag fresh impacts. Keep the revision of the bounds this sort actually uses.
        const revision = crashGridShown(state)?.revision ?? state?.revision
        bentJob = {
          piece, hero, state, revision, repairEpoch: state?.repairEpoch, nose, faces: piece.born.faces,
          sharing: key !== null && map ? { key, map } : undefined,
          sort: sortFacesJob(piece.born, key !== null ? undefined : state, nose ? [nose] : [], hero ? createHeroFaceCoverer(piece) : undefined),
          res: null, buffer: null, at: 0,
        }
      }
    }
    if (bent) {
      if (request) bent.usedAt = nowMs
      return bent.mesh
    }
    return hero ? { faces: piece.faces, first: 0, count: 0, glass: 0, hasLamp: false } : piece
  }

  const handles: Pick<Pieces, 'add' | 'refit'> = {
    add(born, share = false) {
      let made = share ? common.get(born.faces) : undefined
      if (!made) {
        // Pack BOTH transient debris and shared pieces (<= SLAB_MAX_PIECE) into the consolidated Mega Face Slab (#1495).
        made = { ...upload(born, undefined, [], true), users: 0 }
        if (share) common.set(born.faces, made)
      }
      made.users++
      const held = made
      const piece: Held = {
        born,
        pos: [born.low[0] + born.com[0], born.low[1] + born.com[1], born.low[2] + born.com[2]],
        rot: [0, 0, 0, 1],
        cell: 1,
        faces: held.faces,
        first: held.first,
        count: held.count,
        glass: held.glass,
        hasLamp: held.hasLamp,
        held,
        slot: liveList.length,
        prevPos: [born.low[0] + born.com[0], born.low[1] + born.com[1], born.low[2] + born.com[2]],
        prevRot: [0, 0, 0, 1],
        hasPrev: false,
        destroy() {
          if (!live.delete(piece)) return
          const last = liveList.pop()!
          if (last !== piece) {
            liveList[piece.slot] = last
            last.slot = piece.slot
          }
          piece.slot = -1
          cancelRefit(piece)
          if (bentJob?.piece === piece) cancelBentJob()
          releaseWornHero(piece.hero)
          piece.hero = undefined
          piece.skin = undefined
          piece.opening = undefined
          piece.cracks = undefined
          if (piece.bent) releaseBent(piece)
          if (--piece.held.users === 0) {
            release(piece.held)
            if (common.get(piece.born.faces) === piece.held) common.delete(piece.born.faces)
          }
        },
      }
      live.add(piece)
      liveList.push(piece)
      return piece
    },
    refit(p, faces, smooth, sorted) {
      const piece = p as Held
      if (!live.has(piece) || piece.held.users !== 1 || common.get(piece.born.faces) === piece.held) return
      if (piece.bent) releaseBent(piece)
      if (bentJob?.piece === piece) cancelBentJob()
      piece.born.faces = faces
      piece.born.smooth = smooth
      // The new faces are written to a buffer of their own a slab a frame (`pumpRefits`, #958); the old ones keep
      // drawing until the last byte is there. A car's smooth faces are 2 MB, which one call held for 48 ms. They come
      // sorted from the worker that made them; sorting them here took 128 ms in one frame on an Ally.
      const look = holdLook(faces, smooth, sorted)
      cancelRefit(piece)
      refitting.push({ piece, from: piece.held, look, buffer: null, at: 0 })
    },
  }

  return {
    ...handles, liveList, storage, facesOf, releaseBent,
    advance(now: number) {
      drawnFrame++
      pumpRefits(pumpBent(now))
    },
    get drawnFrame() { return drawnFrame },
    destroy() {
      cancelBentJob()
      for (let i = liveList.length - 1; i >= 0; i--) {
        try { liveList[i].destroy() } catch { /* already destroyed */ }
      }
    },
  }
}

export type PieceMeshes = ReturnType<typeof createPieceMeshes>
