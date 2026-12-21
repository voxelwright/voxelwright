import { releaseBuffer } from '../wasm.ts'
import type { CoreCache } from './compile.ts'
import { LEVELS, type Core, type StreamContext } from './context.ts'
import { isFineBay1 } from './cook.ts'
import { createIngestQueue } from './ingest.ts'
import type { ManifestSource } from './manifest.ts'
import type { Tally } from './telemetry.ts'
import type { Tiles } from './tiles.ts'
import type { WorkerPort } from './worker-port.ts'

/** Why the ground was not had: on its way too long, resting after it failed, failed now, or more than a core may hold. */
export type Unheld = 'slow' | 'resting' | 'failed' | 'full'

/** What each core holds: a tile by level and place, when it was last wanted, and its coming. */
interface Held { level: number; x0: number; z0: number; gstep: number; used: number; /** When it was last wanted, ms since 1970. */ seen: number; came: Promise<boolean>; failed?: boolean; /** Whether it has come (as a pack or as water). */ ready?: boolean; /** Whether `take` loaded a non-sea pack into the core. */ took?: boolean; /** How many asks wait on it now: such a tile is never let go. */ waiters?: number }

/**
 * Tiles `ground` was given `pins` for are waited on no longer. Each pin is let go once (#1685): the list is emptied, so
 * a second `unpin` of it changes nothing, and a count never goes below zero (`free` reads a negative one as held).
 */
export const unpin = (pins: object[]) => {
  letGo(pins as Held[])
  pins.length = 0
}
/** Lowers each tile's waiter count once without emptying the list: `ground` still reads its tiles afterwards. */
function letGo(tiles: readonly Held[]) { for (const t of tiles) t.waiters = Math.max(0, (t.waiters ?? 1) - 1) }

export function createResidency(
  env: StreamContext, { where }: ManifestSource, worker: WorkerPort, { tileBuild }: CoreCache,
  { acquireTile, tileCache: { isBreadcrumbTile } }: Tiles, tally: Tally, opened: Core[],
  bridgesReady: (core: object) => Promise<void>,
) {
  const { HOLD } = env
  const { fromPage } = worker
  const { scheduleMainTake } = createIngestQueue()

  /** Told that a core has taken a tile, by where it starts and how wide it is (the world's process has its solver make again what it kept of the cells there). */
  let taken: (core: object, x0: number, z0: number, size: number) => void = () => {}
  /** Registers a callback invoked when a core ingests a streamed Bay tile (`ground`), so callers (e.g. `mover.ts`) can regrow cached cells there (#398). */
  function setTaken(fn: (core: object, x0: number, z0: number, size: number) => void): void { taken = fn }
  /** Where tiles that did not come are not asked for again until a while has passed (the world's process, `hold`): by `level/key`, until when (Infinity: still on its way after it was given up on). */
  const resting = new Map<string, number>()
  /** How long each tile that did not come rests next time: doubled each time it fails again, up to a minute. */
  const restFor = new Map<string, number>()
  let rest = 0
  /**
   * The most tiles a core may hold beyond its own ground (`owning`; the world's process, `hold`): past it the least
   * lately wanted that nothing waits on and that is nobody's own is let go, or what is asked is refused.
   */
  let most = Infinity
  /** The finest tiles each core holds as someone's own ground (the world's process: where people are, and the arrival): never counted against `most`, never let go. */
  const own = new WeakMap<object, Set<string>>()
  /** Says which finest tiles are a core's own ground from now on: the tiles boxes of cells ([x0, z0, x1, z1]) need. */
  function owning(core: object, boxes: number[][]): void {
    const size = (worker.levels()[0] ?? LEVELS[0]).size, keys = new Set<string>()
    for (const b of boxes) for (const { key } of keysOf(b[0], b[1], b[2], b[3], 0, size)) keys.add(key)
    own.set(core, keys)
  }
  /** Whether every finest tile a box needs is a core's own ground. */
  function owned(core: object, x0: number, z0: number, x1: number, z1: number): boolean {
    const keys = own.get(core), size = (worker.levels()[0] ?? LEVELS[0]).size
    return !!keys && keysOf(x0, z0, x1, z1, 0, size).every(({ key }) => keys.has(key))
  }
  const held = new WeakMap<object, Map<string, Held>>()
  let clock = 0

  /**
   * Has a core hold the tiles that know the cells from (x0, z0) to (x1, z1), for making or asking in cells `cell`
   * wide (the core picks a pack by the same rule: bay.rs `least_step`), and lets go of those longest unwanted.
   * Until it resolves the core answers water there. A place no tile knows stays water. Resolves false where a tile
   * that should be there did not come: what was made from it is water there, and is to be made again later.
   */
  async function need(core: object, x0: number, z0: number, x1: number, z1: number, cell: number, within?: number, mode?: 'staged'): Promise<boolean> {
    return (await ground(core, x0, z0, x1, z1, cell, within, undefined, mode)) === null
  }
  /** The tiles a box of cells `cell` wide needs, by key, and where each starts. */
  const keysOf = (x0: number, z0: number, x1: number, z1: number, level: number, size: number) => {
    // What stands just past a sector's edge shapes it: a crown's trunk, a bay window's wall.
    const reach = level ? 0 : 96, out: { key: string; tx: number; tz: number }[] = []
    for (let tz = Math.floor((z0 - reach) / size); tz <= Math.floor((z1 - 1 + reach) / size); tz++) for (let tx = Math.floor((x0 - reach) / size); tx <= Math.floor((x1 - 1 + reach) / size); tx++) out.push({ key: `${level}/${tx}_${tz}`, tx, tz })
    return out
  }
  /**
   * `need`, saying why not (`Unheld`) or null where the ground is had. `within` (ms) is the longest it waits: past it,
   * what is still on its way is given up on for now (it rests until it comes or fails), and it says `slow`. With `pins`,
   * every tile it waited on stays waited on (never let go) after it resolves, until `unpin`: what was asked is done on
   * the ground it waited for, however long it then waits its turn.
   */
  async function ground(core: object, x0: number, z0: number, x1: number, z1: number, cell: number, within?: number, pins?: object[], mode?: 'staged'): Promise<Unheld | null> {
    if (!env.STREAM) return null
    const levels = env.owns ? (await where()).levels : worker.levels(), keep = env.owns ? HOLD.pageKeep : worker.toldKeep
    if (retired.has(core)) return 'failed'
    const level = cell <= 8 ? 0 : cell <= 16 ? 1 : 2, { size, gstep } = levels[level]
    let mine = held.get(core)
    if (!mine) held.set(core, (mine = new Map()))
    const coming: Promise<boolean>[] = [], wanted: Held[] = [], stamp = ++clock
    let why: Unheld | null = null
    const reqKeys = keysOf(x0, z0, x1, z1, level, size)
    // Pre-evict oldest unwanted tiles of this level BEFORE loading incoming packs so Wasm linear memory
    // reuses freed Pack memory instead of growing to hold old + new packs simultaneously (#255).
    if (Number.isFinite(keep[level])) {
      const reqSet = new Set(reqKeys.map((k) => k.key))
      let neededNew = 0
      for (const { key } of reqKeys) if (!mine.has(key)) neededNew++
      if (neededNew > 0) {
        let curCount = 0
        for (const t of mine.values()) if (t.level === level) curCount++
        if (curCount + neededNew > keep[level]) {
          const nowPerf = performance.now()
          const dropCand = [...mine]
            .filter(([k, t]) => t.level === level && !reqSet.has(k) && free(core, k, t))
            .sort((a, b) => (Number(isBreadcrumbTile(a[0], nowPerf)) - Number(isBreadcrumbTile(b[0], nowPerf))) || (a[1].used - b[1].used))
          for (let over = curCount + neededNew - keep[level]; over > 0 && dropCand.length; over--) {
            const [k, t] = dropCand.shift()!
            evict(core, mine, k, t)
          }
        }
      }
    }
    let late = false
    let timer: ReturnType<typeof setTimeout> | undefined
    // Every tile counted as waited on below is let go (or handed to `pins`) in `finally`, even when asking for one
    // throws part way (a core that traps in `bay_drop`): a count left raised would hold its tile for good (#1685).
    try {
      for (const { key, tx, tz } of reqKeys) {
        let t = mine.get(key)
        // A tile that did not come a moment ago is not asked for again yet: whoever asks there hears so at once.
        if (!t && rest && (resting.get(key) ?? 0) > Date.now()) { why ??= 'resting'; continue }
        // One given up on while still on its way: nobody waits on it again until it has come.
        if (t && !t.ready && resting.get(key) === Infinity) { why ??= 'slow'; continue }
        // No more than a core may hold beyond its own ground: the least lately wanted that nothing waits on and that is
        // nobody's own makes room, or nothing is asked for.
        if (!t && !own.get(core)?.has(key) && spare(core, mine) >= most && !roomIn(core, mine, stamp)) { why ??= 'full'; continue }
        if (!t) {
          const consumer = tileBuild.get(core)
          const got = env.owns ? acquireTile(level, `${tx}_${tz}`, false, consumer)
            : fromPage(level, `${tx}_${tz}`, consumer).then((b) => ({ body: b, release: () => releaseBuffer(b) }))
          const entry: Held = { level, x0: tx * size, z0: tz * size, gstep, used: stamp, seen: 0, came: Promise.resolve(false), waiters: 0 }
          // Failed, it is let go of (the next ask tries again), and every ask that waited on it hears so: each column made
          // meanwhile is made again (world.ts `lacking`), not only the one that first asked.
          let fetchedOk = false
          entry.came = got.then(async ({ body: b, release }) => {
            try {
              fetchedOk = true
              if (mine!.get(key) !== entry) {
                if (!mine!.has(key) && resting.get(key) === Infinity) resting.delete(key)
                return false
              }
              // Raw fine L0 `BAY1` fallback tiles run `level_street_mounds` inside `bay_load`, so wait for `bridges.bin`
              // independently of `kerbs.bin`; coarse L1/L2 and cooked `BAYC` tiles ingest immediately (#1115).
              if (isFineBay1(b)) {
                await bridgesReady(core)
                if (mine!.get(key) !== entry) {
                  if (!mine!.has(key) && resting.get(key) === Infinity) resting.delete(key)
                  return false
                }
              }
              const pace = env.owns && mine!.size > 4
              const took = await scheduleMainTake(core as Core, b, pace, () => mine!.get(key) === entry, mode)
              if (mine!.get(key) !== entry) {
                if (!mine!.has(key) && resting.get(key) === Infinity) resting.delete(key)
                if (took && !retired.has(core) && !mine!.has(key)) (core as Core).bay_drop(entry.x0, entry.z0, gstep)
                return false
              }
              entry.took = took
              entry.ready = true; resting.delete(key); restFor.delete(key)
              // Only fine L0 packs refine collision/nav ground; coarse L1/L2 loads must not invoke `world_regrow`
              // (which passes `gstep = None` to `ground_came` and would wipe 1 km of fine sectors, nav tiles, and Far jobs, #544).
              if (took && level === 0) taken(core, entry.x0, entry.z0, size)
              return took
            } finally {
              // Release refcounted tile buffer (or worker-side cloned buffer) immediately after Wasm ingestion (#544).
              release()
            }
          }).catch((err) => {
            if (mine!.get(key) === entry) mine!.delete(key)
            entry.failed = true
            if (fetchedOk) {
              // Tile fetched cleanly but failed during WASM ingest (`bay_load` / OOM): tally & record so telemetry sees it (#392).
              tally.failed++
              tally.lastError = `${key}: ${err instanceof Error ? err.message : String(err)}`
            }
            if (rest && !mine!.has(key)) { const r = Math.min(60_000, restFor.get(key) ?? rest); restFor.set(key, r * 2); resting.set(key, Date.now() + r) }
            return false
          })
          mine.set(key, (t = entry))
        }
        t.used = stamp; t.seen = Date.now(); t.waiters = (t.waiters ?? 0) + 1
        coming.push(t.came)
        wanted.push(t)
      }
      if (within === undefined) await Promise.all(coming)
      else await Promise.race([Promise.all(coming), new Promise((r) => { timer = setTimeout(() => { late = true; r(null) }, within) })])
    } finally {
      clearTimeout(timer)
      if (pins) pins.push(...wanted); else letGo(wanted)
    }
    if (retired.has(core)) return 'failed'
    if (late) for (const { key } of keysOf(x0, z0, x1, z1, level, size)) { const t = mine.get(key); if (t && !t.ready && rest) resting.set(key, Infinity) }
    why ??= wanted.some((t) => t.failed) ? 'failed' : late && wanted.some((t) => !t.ready) ? 'slow' : null
    trimCoreTiles(core, mine, level, keep[level], stamp)
    return why
  }

  /** A swap needs every owned tile. The normal streaming path can report a
   * temporary miss as a value, which must abort a replacement core. */
  async function preloadGround(core: object, boxes: readonly (readonly number[])[]) {
    const loaded = await Promise.all(boxes.map(([x0, z0, x1, z1]) => ground(core, x0, z0, x1, z1, 1)))
    const why = loaded.find(reason => reason !== null)
    if (why) throw new Error('terrain preload ' + why)
  }
  /** Load and pin just the fine tiles a placement probe reads. Each place gets its own readiness result. */
  async function withGroundAt<T>(
    core: object, places: readonly { x: number; z: number }[], radius: number, within: number,
    read: (ready: readonly boolean[]) => T,
  ): Promise<T> {
    const pins: object[] = []
    try {
      const ready = await Promise.all(places.map(async ({ x, z }) => {
        try {
          return (await ground(core, x - radius, z - radius, x + radius + 1, z + radius + 1, 1, within, pins, 'staged')) === null
        } catch {
          return false
        }
      }))
      return read(ready)
    } finally {
      // Keep the placements' tiles through the caller's next ground queries. The next ordinary load may evict them.
      const oldestPin = pins.length ? Math.min(...(pins as Held[]).map((tile) => tile.used)) : Infinity
      unpin(pins)
      const mine = held.get(core)
      if (mine && oldestPin !== Infinity) trimCoreTiles(core, mine, 0, (env.owns ? HOLD.pageKeep : worker.toldKeep)[0], oldestPin)
    }
  }

  /** Drops every unpinned non-owned tile from a lean maker worker core when idle (#1613). */
  function releaseMakerTiles(core: object): number {
    const mine = held.get(core)
    if (!mine || !mine.size) return 0
    let droppedCount = 0
    for (const [key, tile] of [...mine]) {
      if (!free(core, key, tile)) continue
      evict(core, mine, key, tile)
      droppedCount++
    }
    return droppedCount
  }

  /** Let go of the oldest unpinned tiles over the budget (breadcrumb tiles evicted last, #1617). After an ordinary load, keep its own and newer tiles. */
  function trimCoreTiles(core: object, mine: Map<string, Held>, level: number, keep: number, before = Infinity): void {
    let count = 0
    for (const t of mine.values()) if (t.level === level) count++
    if (count <= keep) return
    const nowPerf = performance.now()
    const oldest = [...mine]
      .filter(([k, t]) => t.level === level && t.used < before && free(core, k, t))
      .sort((a, b) => (Number(isBreadcrumbTile(a[0], nowPerf)) - Number(isBreadcrumbTile(b[0], nowPerf))) || (a[1].used - b[1].used))
    for (const [key, tile] of oldest.slice(0, count - keep)) evict(core, mine, key, tile)
  }
  /** How many tiles a core holds (or is waiting for) that are not its own ground. */
  const spare = (core: object, mine: Map<string, Held>) => { const keys = own.get(core); let n = 0; for (const key of mine.keys()) if (!keys?.has(key)) n++; return n }
  /**
   * Whether a tile may be let go: nothing waits on it and it is nobody's own ground. One still on its way that nothing
   * waits on was given up on (`within`), so it rests (`resting`, Infinity) and is not asked for again until it has come:
   * let go, it is dropped from the core as it comes, and no newer ask of the same tile can have taken it meanwhile.
   */
  const free = (core: object, key: string, t: Held) => !t.waiters && !own.get(core)?.has(key)
  /** Evicts a tile from `mine` and drops its WASM pack synchronously if ready, or deferred only if no newer entry reloaded `key` (#330, #398). */
  const evict = (core: object, mine: Map<string, Held>, key: string, t: Held) => {
    mine.delete(key)
    if (resting.get(key) === Infinity) resting.delete(key)
    if (t.ready) { if (t.took) (core as Core).bay_drop(t.x0, t.z0, t.gstep) }
    else void t.came.then((took) => { if (took && !retired.has(core) && !mine.has(key)) (core as Core).bay_drop(t.x0, t.z0, t.gstep) })
  }
  /** Makes room for one more tile in a core that holds `most` beyond its own: lets go of the least lately wanted that has come, may be let go, and nobody wanted in the last two seconds (evicting non-breadcrumb tiles first, #1617). */
  function roomIn(core: object, mine: Map<string, Held>, stamp: number): boolean {
    const now = Date.now(), nowPerf = performance.now()
    let oldest: [string, Held] | null = null
    let oldestCrumb = true
    for (const e of mine) {
      if (!free(core, e[0], e[1]) || e[1].used >= stamp || now - e[1].seen <= 2000) continue
      const crumb = isBreadcrumbTile(e[0], nowPerf)
      if (!oldest || (!crumb && oldestCrumb) || (crumb === oldestCrumb && e[1].seen < oldest[1].seen)) {
        oldest = e
        oldestCrumb = crumb
      }
    }
    if (!oldest) return false
    evict(core, mine, ...oldest)
    return true
  }
  /** Whether a core holds, now, every tile a box needs (has come, as a pack or as water): what is answered there is the place's. Counts as wanting them. */
  function holds(core: object, x0: number, z0: number, x1: number, z1: number, cell: number): boolean {
    if (!env.STREAM) return true
    const mine = held.get(core), level = cell <= 8 ? 0 : cell <= 16 ? 1 : 2, size = (worker.levels()[level] ?? LEVELS[level]).size, now = Date.now()
    for (const { key } of keysOf(x0, z0, x1, z1, level, size)) { const t = mine?.get(key); if (!t?.ready || t.failed) return false; t.seen = now }
    return true
  }
  /**
   * Lets go of every tile a core has not been made to hold (`need`) within the last `ms`: what the world's process
   * does in place of a count, since it holds what is round everyone in it at once (#526). Says how many it let go.
   */
  function forget(core: object, ms: number): number {
    const mine = held.get(core), before = Date.now() - ms
    let n = 0
    if (mine) for (const [key, t] of [...mine]) if (t.seen < before && free(core, key, t)) { evict(core, mine, key, t); n++ }
    return n
  }
  /** How many finest tiles are a core's own ground (`owning`), and how many it holds beyond them. */
  const shares = (core: object): { own: number; spare: number } => ({ own: own.get(core)?.size ?? 0, spare: spare(core, held.get(core) ?? new Map()) })
  /** How many tiles a core holds (or is waiting for) at each level. */
  const holding = (core: object): number[] => { const n = [0, 0, 0]; for (const t of held.get(core)?.values() ?? []) n[t.level]++; return n }
  /** A core that is no more (one swapped for another build): what it held is not counted again. */
  const retired = new WeakSet<object>()
  function dropped(core: object) {
    const at = opened.indexOf(core as Core)
    if (at >= 0) opened.splice(at, 1)
    // Invalidate every queued ingest before the shared fetch can settle.
    // A late manifest must not create a fresh map for this instance.
    retired.add(core)
    const mine = held.get(core)
    if (mine) {
      // The module and all of its packs retire together. Calling bay_drop
      // on a trapped instance could interrupt publication of its replacement.
      for (const key of mine.keys()) if (resting.get(key) === Infinity) resting.delete(key)
      mine.clear()
      held.delete(core)
    }
  }

  function useServer(take?: typeof taken, limit?: number) {
    taken = take ?? taken
    most = limit ?? most
    rest = 5000
  }

  return {
    useServer, setTaken, owning, owned, need, ground, preloadGround, withGroundAt,
    releaseMakerTiles, holds, forget, shares, holding, dropped,
  }
}

export type Residency = ReturnType<typeof createResidency>
