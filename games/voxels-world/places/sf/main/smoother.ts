// Off-thread smooth-normal and fine-car look worker pool (`streetfaces.ts`) extracted from `engine/page/main.ts` (#38, #129, #255, #330).
import { DEVICE, shareCore, WASM_SHARED_QUERY } from '../../../../../engine/page/bay.ts'
import type { Lent, SharedLent, lent as lentFn, sharedLent as sharedLentFn } from '../../../../../engine/page/lent.ts'
import type { FINE_CAR_SPEC } from '../../../../../engine/page/living.ts'
import type { Piece, SortedFaces } from '../../../../../engine/page/pieces.ts'
import type { RobotaxiModel } from '../../../../../engine/page/robotaxi.ts'
import { HELD, streamHeld, streamOn } from '../../../../../engine/page/stream-probe.ts'
import type { Born } from '../../../../../engine/page/told.ts'

export type FaceAnswer = {
  key: number
  faces?: Uint32Array<ArrayBuffer>
  smooth?: Uint32Array<ArrayBuffer>
  /** `faces` sorted for the GPU (sort-faces.ts), when asked with `sort`: pieces.ts `refit` then writes them as they are (#958). */
  sortedFaces?: SortedFaces
  cells?: Uint16Array
  size?: [number, number, number]
  coarseKinds?: Uint16Array
  coarseSize?: [number, number, number]
  filled?: number
  robotaxis?: RobotaxiModel[]
  error?: string
}

type PendingSmooth = {
  resolve: (ans: FaceAnswer) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

type SmoothKeyEntry = {
  born: Born
  kinds?: Uint16Array
  onDrop?: () => void
  timer: ReturnType<typeof setTimeout>
}

export interface SmootherDeps {
  readonly lent: typeof lentFn
  readonly sharedLent: typeof sharedLentFn
  readonly refit: (piece: Piece, faces: Uint32Array<ArrayBuffer>, smooth?: Uint32Array<ArrayBuffer>, sorted?: SortedFaces) => void
  readonly fineCarSpec: typeof FINE_CAR_SPEC
  readonly adoptFineCarLook: (cells: Uint16Array, size: [number, number, number]) => void
  readonly setFineCarLoader?: (loader: () => Promise<{ cells: Uint16Array; size: [number, number, number] }>) => void
  readonly firstPicture?: Promise<void>
}

export interface SmootherController {
  readonly lookFaces: WeakMap<Uint16Array, Map<string, Born>>
  readonly smoothing: Map<Born, Piece[]>
  readonly facePool: SharedLent | null
  readonly smootherLent: Lent
  readonly losses: number
  readonly lastReason: string
  resetSmoother(reason: string): void
  heardSmoothNow(e: MessageEvent<FaceAnswer>): void
  askSmoother(msg: Record<string, unknown>, timeoutMs?: number, transfer?: Transferable[]): Promise<FaceAnswer>
  prebakeLook(kinds: Uint16Array, size: readonly [number, number, number], smooth: boolean, surface?: string): Promise<Born>
  smoothen(kinds: Uint16Array, size: readonly [number, number, number], born: Born, timeoutMs?: number, surface?: Uint32Array, onDrop?: () => void): void
  bakeFineCar(): Promise<{ cells: Uint16Array; size: [number, number, number] }>
}

/**
 * Manages the `streetfaces.ts` smoother worker pool, smooth-normal refit queue,
 * look-face cache, and off-thread default coupe prebake.
 */
export function createSmoother(deps: SmootherDeps): SmootherController {
  // A living thing's look, its faces made once for each part's cells (a car's are 4.8 million cells and half a second
  // to make): a page fetches each part once (living.ts), so a second car of a kind shares them and makes nothing.
  // (By the cells and by their size: the same cells may be a part of another shape.)
  const lookFaces = new WeakMap<Uint16Array, Map<string, Born>>()
  // A look made on the page's thread is made square (fine.ts `thing`), and its smooth faces (#38) off it, by a worker
  // of the street's kind (streetfaces.ts): several times the cost, a hitch as someone gets in. Until they come, the
  // pieces wearing it are drawn square; then they are given them (pieces.ts `refit`), and so is every later one.
  const smoothing = new Map<Born, Piece[]>()
  let smoother: Worker | null = null
  const smoothPending = new Map<number, PendingSmooth>()
  const smoothKeys = new Map<number, SmoothKeyEntry>()
  let smoothAsked = 0
  let smootherLosses = 0
  let lastSmootherReason = ''
  /** Time the page's thread could not listen since the worker last spoke, ms (#1706), and how far into the clock it has been counted. */
  let stalledMs = 0
  let stalledTo = 0

  const resetSmoother = (reason: string): void => {
    smootherLosses++
    stalledMs = 0
    lastSmootherReason = reason
    smoother = null
    smootherLent.end()
    const err = new Error(reason)
    for (const [k, p] of smoothPending) {
      clearTimeout(p.timer)
      smoothPending.delete(k)
      p.reject(err)
    }
    const dropped = [...smoothKeys.values()]
    for (const entry of dropped) clearTimeout(entry.timer)
    smoothKeys.clear()
    smoothing.clear()
    for (const entry of dropped) entry.onDrop?.()
  }

  // Had only while something is owed (lent.ts): the sculpt of the player's car left its core holding 168 MB.
  // On phones, share one `streetfaces.ts` worker with `street.ts` so two Wasm instances never coexist (#255).
  const facePool = DEVICE === 'phone'
    ? deps.sharedLent(() => shareCore(new Worker(new URL(`../../../../../engine/page/streetfaces.ts${WASM_SHARED_QUERY}`, import.meta.url), { type: 'module' })), 350)
    : null

  const heardSmooth = (e: MessageEvent<FaceAnswer>): void => {
    const t0 = streamOn() ? performance.now() : 0
    try { heardSmoothNow(e) } finally { if (t0) streamHeld(HELD.smoother, performance.now() - t0) }
  }

  const heardSmoothNow = (e: MessageEvent<FaceAnswer>): void => {
    stalledMs = 0
    if (typeof e.data?.key !== 'number') return
    const pending = smoothPending.get(e.data.key)
    if (pending) {
      clearTimeout(pending.timer)
      smoothPending.delete(e.data.key)
      if (e.data.error) pending.reject(new Error(e.data.error))
      else pending.resolve(e.data)
      return
    }
    const entry = smoothKeys.get(e.data.key)
    smoothKeys.delete(e.data.key)
    if (entry) clearTimeout(entry.timer)
    const born = entry?.born
    if (!born || !e.data.faces || !e.data.smooth) {
      if (born) smoothing.delete(born)
      entry?.onDrop?.()
      return
    }
    const expectedKinds = entry?.kinds
    born.faces = e.data.faces
    born.smooth = e.data.smooth
    // One sorted copy for every piece wearing the look: pieces.ts holds it once, by its faces (#958).
    for (const piece of smoothing.get(born) ?? []) {
      if (expectedKinds && piece.skin && piece.skin !== expectedKinds) continue
      deps.refit(piece, e.data.faces, e.data.smooth, e.data.sortedFaces)
    }
    smoothing.delete(born)
  }

  const smootherLent = facePool
    ? facePool.attach({
        busy: () => smoothPending.size > 0 || smoothKeys.size > 0,
        onMessage: heardSmooth,
        onError: resetSmoother,
      })
    : deps.lent(() => {
        const w = shareCore(new Worker(new URL(`../../../../../engine/page/streetfaces.ts${WASM_SHARED_QUERY}`, import.meta.url), { type: 'module' }))
        smoother = w
        w.onmessage = (e: MessageEvent<FaceAnswer>) => { if (w !== smoother) return; heardSmooth(e); smootherLent.rest() }
        w.onerror = (e) => {
          e.preventDefault?.()
          if (w === smoother) resetSmoother(`streetfaces worker error: ${e.message || 'unknown'}`)
        }
        w.onmessageerror = () => {
          if (w === smoother) resetSmoother('streetfaces worker messageerror')
        }
        return w
      }, () => smoothPending.size > 0 || smoothKeys.size > 0)

  const ensureSmoother = (): Worker => smootherLent.get()

  // The worker is given up on only once it has said nothing, to anyone who shares it, for `SMOOTHER_HUNG` while owed
  // something (#330). An ask's own time is when that is first looked at: on a phone the robotaxis and the coupe wait
  // behind a core still loading and the street's faces, and a worker answering others in turn is slow, not hung. A tab
  // put away stops the worker with its timers, so the quiet is counted again from its return. Given up, a worker
  // shared with the street is ended through the pool, which tells the street to ask again (lent.ts `fail`).
  // Time the page's own thread could not listen is not the worker's quiet (#1706): a phone's opening zoom held that
  // thread 7 to 9 s at a time, so a check came late with the worker's answers (or the core module it waits for) still
  // queued behind it, and two healthy workers were read as 32 s and 20 s silent. A check that comes later than it was
  // set for by more than `SMOOTHER_STALL` is that stall: the lateness is taken off the quiet until the worker next
  // speaks, and the next look waits for the queued messages. A worker silent while the page is listening is still
  // given up on at `SMOOTHER_HUNG`.
  const SMOOTHER_HUNG = 20_000
  /** How much later than set a check must come to have been the page's thread held, not a timer's ordinary slop, ms. */
  const SMOOTHER_STALL = 750
  /** How long one ask is waited for while the worker answers others: then it alone is given up, the worker kept. */
  const SMOOTH_ASK_CAP = 60_000
  let smootherBack = 0
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => { if (!document.hidden) smootherBack = performance.now() })
  }
  const giveUpSmoother = (reason: string): void => {
    stalledMs = 0
    if (facePool) smootherLent.fail(reason); else resetSmoother(reason)
  }
  /** Counts the part of a late check not yet counted by another, once, so asks checked together share one stall. */
  const noteStall = (due: number, now: number): void => {
    const from = Math.max(due, stalledTo)
    if (now - from > SMOOTHER_STALL) stalledMs += now - from
    stalledTo = Math.max(stalledTo, now)
  }

  const watchSmooth = (
    owed: () => boolean,
    timeoutMs: number,
    dropOne: (reason: string) => void,
    setTimer: (t: ReturnType<typeof setTimeout>) => void,
  ): ReturnType<typeof setTimeout> => {
    const asked = performance.now()
    let due = asked + timeoutMs
    const rearm = (ms: number) => { due = performance.now() + ms; setTimer(setTimeout(look, ms)) }
    const look = () => {
      if (!owed()) return
      const now = performance.now()
      const late = now - due
      if (late > SMOOTHER_STALL) {
        // Nothing is judged on a check the page's thread held: its queued messages come first.
        noteStall(due, now)
        rearm(250)
        return
      }
      if (typeof document !== 'undefined' && document.hidden) { rearm(1000); return }
      const quiet = Math.min(smootherLent.live ? smootherLent.quiet() - stalledMs : Infinity, now - smootherBack)
      if (quiet >= SMOOTHER_HUNG) { giveUpSmoother(`streetfaces worker said nothing for ${Math.round(Math.min(quiet, 1e9))} ms`); return }
      if (now - asked >= SMOOTH_ASK_CAP) { dropOne(`streetfaces ask not answered in ${SMOOTH_ASK_CAP} ms`); smootherLent.rest(); return }
      rearm(Math.max(500, Math.min(SMOOTHER_HUNG - quiet, SMOOTH_ASK_CAP - (now - asked))))
    }
    return setTimeout(look, timeoutMs)
  }

  const askSmoother = (
    msg: Record<string, unknown>,
    timeoutMs = 15_000,
    transfer?: Transferable[],
  ): Promise<FaceAnswer> => new Promise((resolve, reject) => {
    const key = ++smoothAsked
    const pending: PendingSmooth = { resolve, reject, timer: undefined as unknown as ReturnType<typeof setTimeout> }
    pending.timer = watchSmooth(() => smoothPending.get(key) === pending, timeoutMs, (reason) => { smoothPending.delete(key); reject(new Error(reason)) }, (t) => { pending.timer = t })
    smoothPending.set(key, pending)
    try {
      ensureSmoother().postMessage({ key, ...msg }, transfer ?? [])
    } catch (err) {
      clearTimeout(pending.timer)
      smoothPending.delete(key)
      smootherLent.rest()
      reject(err instanceof Error ? err : new Error(String(err)))
    }
  })

  /** Builds a fine look's faces (and optional smooth normals) off the page thread and registers them in `lookFaces` (#129). */
  const prebakeLook = async (
    kinds: Uint16Array,
    size: readonly [number, number, number],
    smooth: boolean,
    surface?: string,
  ): Promise<Born> => {
    const key = size.join()
    let by = lookFaces.get(kinds); if (!by) lookFaces.set(kinds, by = new Map())
    const existing = by.get(key)
    if (existing) return existing
    const raw = kinds.slice()
    const ans = await askSmoother(
      { raw, size: [size[0], size[1], size[2]], ...(smooth ? { reach: 5 } : {}), ...(surface ? { surface } : {}) },
      15_000,
      [raw.buffer],
    )
    if (!ans.faces) throw new Error('streetfaces returned no faces')
    const born: Born = {
      id: 0,
      cells: ans.filled ?? 0,
      low: [0, 0, 0],
      size: [size[0], size[1], size[2]],
      com: [size[0] / 2, size[1] / 2, size[2] / 2],
      faces: ans.faces,
      ...(ans.smooth ? { smooth: ans.smooth } : {}),
    }
    by.set(key, born)
    return born
  }

  const smoothen = (
    kinds: Uint16Array,
    size: readonly [number, number, number],
    born: Born,
    timeoutMs = 15_000,
    surface?: Uint32Array,
    onDrop?: () => void,
  ): void => {
    smoothing.set(born, [])
    const key = ++smoothAsked
    const entry: SmoothKeyEntry = { born, kinds, onDrop, timer: undefined as unknown as ReturnType<typeof setTimeout> }
    entry.timer = watchSmooth(() => smoothKeys.get(key) === entry, timeoutMs, () => { smoothKeys.delete(key); smoothing.delete(born); onDrop?.() }, (t) => { entry.timer = t })
    smoothKeys.set(key, entry)
    const raw = kinds.slice()
    const surf = surface?.length ? surface.slice() : undefined
    const xfer: Transferable[] = surf ? [raw.buffer, surf.buffer] : [raw.buffer]
    try {
      // `sort`: the worker sorts the faces for the GPU too, so the pieces refitted to them are not sorted on this thread (#958).
      ensureSmoother().postMessage({ key, raw, size: [size[0], size[1], size[2]], reach: 5, sort: true, ...(surf ? { surface: surf } : {}) }, xfer)
    } catch {
      clearTimeout(entry.timer)
      smoothKeys.delete(key)
      smoothing.delete(born)
      smootherLent.rest()
      onDrop?.()
    }
  }

  let fineCarPromise: Promise<{ cells: Uint16Array; size: [number, number, number] }> | null = null
  /** Sculpts and pre-meshes the default `fineCar` coupe off the main thread in `streetfaces.ts` (#255). */
  const bakeFineCar = (): Promise<{ cells: Uint16Array; size: [number, number, number] }> => (
    fineCarPromise ??= askSmoother({ sculptCoupe: deps.fineCarSpec, coarserBy: 4, reach: 5 }, 10_000).then((ans) => {
      const cells = ans.cells, size = ans.size
      if (!cells || !size) throw new Error('streetfaces returned no coupe cells')
      if (ans.faces) {
        const born: Born = {
          id: 0, cells: ans.filled ?? 0, low: [0, 0, 0],
          size: [size[0], size[1], size[2]],
          com: [size[0] / 2, size[1] / 2, size[2] / 2],
          faces: ans.faces,
          ...(ans.smooth ? { smooth: ans.smooth } : {}),
        }
        let by = lookFaces.get(cells); if (!by) lookFaces.set(cells, by = new Map())
        by.set(size.join(), born)
      }
      deps.adoptFineCarLook(cells, size)
      return { cells, size }
    }, (err) => {
      fineCarPromise = null
      throw err
    })
  )

  deps.setFineCarLoader?.(bakeFineCar)
  if (deps.firstPicture) void deps.firstPicture.then(() => { setTimeout(() => void bakeFineCar().catch(() => {}), 250) })

  return {
    lookFaces,
    smoothing,
    facePool,
    smootherLent,
    get losses() { return smootherLosses },
    get lastReason() { return lastSmootherReason },
    resetSmoother,
    heardSmoothNow,
    askSmoother,
    prebakeLook,
    smoothen,
    bakeFineCar,
  }
}
