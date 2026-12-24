// Which full mesh cars (HSK1 packs) are on the GPU (#1861). A desktop pack holds about 60 MB of GPU memory and a phone
// pack about 23 MB, so a fleet of twenty cannot all load at boot. The page asks for the models it needs now, nearest
// first, and this keeps at most `HUSK_RESIDENT_CAP` of them. Everything else draws as the preloaded polygon fleet.
//
// The planner and the cast are pure, so a check can drive them without a GPU (engine/test/husk-residency.mjs).
import type { HuskVariant } from './husk-car.ts'

/** Most full packs on the GPU at once: about 490 MB on a desktop and 69 MB on a phone (street cast 2 + driven/priority car, #2641). */
export const HUSK_RESIDENT_CAP: Readonly<Record<HuskVariant, number>> = Object.freeze({ desktop: 8, phone: 3 })
/** Ordinary car models that street traffic draws from at one time. The rest of the cap is left for the car being driven, robotaxis and transit. */
export const STREET_CAST: Readonly<Record<HuskVariant, number>> = Object.freeze({ desktop: 5, phone: 2 })
/** One model of the street cast changes this often, so a long drive meets the whole fleet. */
export const CAST_TURN_MS = 180_000
/** A wanted model is only displaced by one this much nearer, so two cars at similar distances do not swap every second. */
export const DISPLACE_RATIO = 0.7
/** A failed pack is not asked for again for this long. */
export const HUSK_RETRY_MS = 60_000

/** Distances (cells) that stand for a need rather than a place. */
export const NEED_RIDDEN = -2
/** Spawned but not placed yet, or named in the URL. */
export const NEED_SUMMONED = -1
/** The street cast before any of its cars are near: wanted, but after everything in sight. */
export const NEED_CAST = 1e9

const expected = new Set<string>()
const expectListeners = new Set<() => void>()
/** Asks for a model whose car is not in the world yet, such as one the camera is about to cut to. It loads as a summoned
 * car's does and keeps its place until the returned call. */
export function expectModel(id: string): () => void {
  expected.add(id)
  for (const fn of expectListeners) fn()
  return () => { expected.delete(id) }
}
/** True while `expectModel(id)` is actively holding a preload request (#1645). */
export function isModelExpected(id: string): boolean {
  return expected.has(id)
}
/** Subscribes to new `expectModel` requests so the residency loop can wake immediately instead of waiting for its idle timer (#1645). */
export function onExpectModel(fn: () => void): () => void {
  expectListeners.add(fn)
  return () => { expectListeners.delete(fn) }
}
/** Writes what `expectModel` asked for into `out`, beside what the world's own cars need. */
export function expectedNeeds(out: Map<string, number>): void {
  for (const id of expected) out.set(id, Math.min(out.get(id) ?? Infinity, NEED_SUMMONED))
}

export interface HuskResidencyPlan {
  /** The next pack to load, or null. One at a time: packs uploading together share the frame's slice and all finish last. */
  load: string | null
  /** Packs to drop first, to make room for `load`. */
  evict: string[]
}

/**
 * Picks the next load and what it displaces. `wants` is each model's nearest need in cells. A model in use on the GPU is
 * kept unless the cap is reached and something clearly nearer is waiting. Unwanted models go first.
 */
export function planHuskResidency(wants: ReadonlyMap<string, number>, resident: readonly string[], cap: number, blocked: ReadonlySet<string> = new Set()): HuskResidencyPlan {
  const held = new Set(resident)
  let load: string | null = null, need = Infinity
  for (const [id, d] of wants) if (!held.has(id) && !blocked.has(id) && (d < need || (d === need && load !== null && id < load))) { load = id; need = d }
  if (load === null) return { load: null, evict: [] }
  const far = [...resident].sort((a, b) => (wants.get(b) ?? Infinity) - (wants.get(a) ?? Infinity))
  const evict: string[] = []
  for (let i = 0; resident.length - evict.length + 1 > cap; i++) {
    const id = far[i]
    if (id === undefined) return { load: null, evict: [] }
    const d = wants.get(id)
    // The car in the player's hands is never dropped, and neither is a wanted one for something only slightly nearer.
    if (d !== undefined && (d <= NEED_SUMMONED || need >= d * DISPLACE_RATIO)) return { load: null, evict: [] }
    evict.push(id)
  }
  return { load, evict }
}

const mix = (n: number) => { let h = Math.imul(n ^ (n >>> 16), 0x45d9f3b); h = Math.imul(h ^ (h >>> 16), 0x45d9f3b); return (h ^ (h >>> 16)) >>> 0 }
const idHash = (id: string) => { let h = 2166136261; for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619); return h >>> 0 }

/**
 * The `size` models street traffic draws from at `nowMs`. The fleet stands in one shuffled ring and the cast is a window
 * on it that moves by one model each `CAST_TURN_MS`. With a fleet no larger than `size` the cast is the fleet.
 */
export function streetCast(ids: readonly string[], size: number, nowMs: number, seed = 0): string[] {
  const ring = [...ids].sort((a, b) => mix(idHash(a) ^ seed) - mix(idHash(b) ^ seed) || (a < b ? -1 : 1))
  if (ring.length <= size) return ring
  const at = Math.floor(nowMs / CAST_TURN_MS) % ring.length
  return Array.from({ length: size }, (_, i) => ring[(at + i) % ring.length])
}

/** What the controller needs of the street pass (husk-street.ts). */
export interface HuskResidencyHost {
  /** `onDecoded` runs once the pack is fetched and decoded and only its upload is left. */
  loadModel(name: string, urls: string | readonly string[], onDecoded?: () => void): Promise<unknown>
  /** Fetches and decodes one pack while another uploads, for its own `loadModel` to find; null lets it go (#2269). */
  readAhead?(name: string | null): void
  demoteToLod2(name: string): boolean
  /** Evicts GPU resources for a far model (preferred over `demoteToLod2` for sculpted cars, #2509). */
  evictModel?(name: string): boolean
  /** Resolves once the pack's levels are on the GPU. They are written a slice per frame, shared by every pack in hand. */
  whenModelReady(name: string): Promise<void>
}

export interface HuskResidency {
  /** Plans once and starts at most one load. Resolves when that pack can be drawn or has failed, with the model it loaded. */
  tick(now: number): Promise<string | null> | null
  readonly resident: readonly string[]
  readonly loading: string | null
  readonly cap: number
}

export function createHuskResidency(opts: {
  host: HuskResidencyHost
  /** Shipped model id to its pack URLs. */
  urls: ReadonlyMap<string, readonly string[]>
  variant: HuskVariant
  /** Writes each model's nearest need (cells) into `out`. */
  demand(out: Map<string, number>): void
  onLoaded?(id: string, result: unknown): void
  onFailed?(id: string, error: unknown): void
  cap?: number
  /** Re-evaluate each idle tick so switching presets also sheds already loaded packs. */
  phoneMin?: () => boolean
}): HuskResidency {
  const normalCap = opts.cap ?? HUSK_RESIDENT_CAP[opts.variant]
  const limit = () => opts.phoneMin?.() ? Math.min(normalCap, 2) : normalCap
  let holdUntil = -Infinity
  const resident: string[] = []
  const failedUntil = new Map<string, number>()
  const wants = new Map<string, number>(), blocked = new Set<string>()
  let loading: string | null = null
  let ahead: string | null = null
  let clock = 0
  // The next car is decoded while this one uploads, where memory allows a second decoded car (#2269).
  const readNext = () => {
    if (!opts.host.readAhead || opts.variant !== 'desktop' || limit() < normalCap || loading === null) return
    look()
    ahead = planHuskResidency(wants, [...resident, loading], limit(), blocked).load
    if (ahead !== null) opts.host.readAhead(ahead)
  }
  const letGo = () => {
    if (ahead !== null) opts.host.readAhead?.(null)
    ahead = null
  }
  const evict = (id: string) => (opts.host.evictModel ? opts.host.evictModel(id) : opts.host.demoteToLod2(id))
  /** What is needed now, and what may not be asked for yet. */
  const look = () => {
    wants.clear(); blocked.clear()
    opts.demand(wants)
    for (const id of wants.keys()) if (!opts.urls.has(id)) wants.delete(id)
    for (const [id, until] of failedUntil) if (until > clock) blocked.add(id); else failedUntil.delete(id)
  }
  return {
    tick(now) {
      if (loading !== null) return null
      clock = now
      look()
      const cap = limit()
      if (resident.length > cap) {
        // A downshift can leave us over budget even with no new requests.
        const distance = (id: string) => wants.get(id) ?? Infinity
        resident.sort((a, b) => distance(a) - distance(b))
        while (resident.length > cap && distance(resident.at(-1)!) > NEED_SUMMONED) {
          evict(resident.pop()!)
        }
      }
      const plan = planHuskResidency(wants, resident, cap, blocked)
      // Something nearer came up, or nothing is wanted any more: the car decoded ahead gives its memory back.
      if (ahead !== plan.load) letGo()
      if (plan.load === null) return null
      // With one slot beside the driven car, passing traffic can otherwise
      // trade ~23 MB every tick. Summons and the driver take priority immediately.
      if (cap < normalCap && plan.evict.length && now < holdUntil && wants.get(plan.load)! > NEED_SUMMONED) { letGo(); return null }
      for (const id of plan.evict) { evict(id); resident.splice(resident.indexOf(id), 1) }
      const id = plan.load
      loading = id
      ahead = null
      if (cap < normalCap) holdUntil = now + 5000
      return opts.host.loadModel(id, opts.urls.get(id)!, readNext).then(
        async (result) => {
          resident.push(id)
          opts.onLoaded?.(id, result)
          try {
            await opts.host.whenModelReady(id)
          } catch (error) {
            // A pack that was fetched but never got to the GPU whole draws nothing: it gives its slot and memory back.
            evict(id)
            resident.splice(resident.indexOf(id), 1)
            throw error
          }
          return id
        },
      ).catch((error: unknown) => {
        failedUntil.set(id, now + HUSK_RETRY_MS)
        opts.onFailed?.(id, error)
        return null
      }).finally(() => { loading = null })
    },
    get resident() { return resident },
    get loading() { return loading },
    get cap() { return limit() },
  }
}
