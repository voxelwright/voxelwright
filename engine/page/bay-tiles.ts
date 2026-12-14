// Who owns a Bay tile's bytes on the page (#1685). bay.ts fetches, cooks and hands tiles to the cores of the page and
// its makers; this file keeps them, and decides when their bytes may go:
//
// - A tile is loaded once however many ask for it at once: the first ask publishes the load in the same turn, and
//   every later one waits on it.
// - Each ask is a reader with its own `release`, which counts once however often it is called. Bytes evicted while
//   read go only when the last reader lets go; a pinned tile's bytes (handed out to a caller who keeps them) never go.
// - A load that fails is forgotten (the next ask loads again) and every reader waiting on it hears so.
// - Over the budget, the least wanted tile nobody reads is packed (deflated) or dropped; the one just added stays.
//
// Fixtures (lamps and wires read from a tile's bytes) are kept by tile with the hash of the bytes they were read from,
// so a cooked copy saved under one hash never carries fixtures read from other bytes (`owns`).
//
// No bay.ts import: everything bay.ts decides (the budget, the score, freeing a buffer, deflating) is passed in, so
// this loads in Node and is tested headlessly (engine/test/world-ownership.mjs).

export type TileBytes = ArrayBuffer | SharedArrayBuffer

export interface HeldTile {
  /** In-flight fetch or cold-decompression promise; cleared once settled so cold demotion frees raw bytes. */
  pending: Promise<TileBytes | null> | null
  /** Hot uncompressed tile bytes (null while fetching, for water, or while demoted to `packed`). */
  raw: TileBytes | null
  /** Cold deflate-raw compressed tile bytes (counted honestly in `total`). */
  packed: ArrayBuffer | null
  /** Bytes currently counted in `total` (`raw.byteLength` or `packed.byteLength`). */
  size: number
  used: number
  hits: number
  /** Asks that hold the bytes now: each `release` takes one away, once. */
  readers: number
  /** No longer held (dropped over budget or failed): its bytes go once nobody reads them. */
  evicted: boolean
  /** Handed to a caller that keeps the bytes (bay.ts `tile`): they are never freed here. */
  pinned: boolean
  packing?: boolean
}

export interface TileHoldOptions {
  /** Bytes to hold before packing or dropping (bay.ts `HOLD.bytes`). */
  budget(): number
  /** Whether cold tiles may be deflated instead of dropped. */
  canPack(): boolean
  /** Frees a buffer's native backing (wasm.ts `releaseBuffer`). */
  release(buf: ArrayBufferLike | null): void
  /** How much a tile is wanted: the least is let go first. */
  score(name: string, e: HeldTile, now: number): number
  deflate?(raw: TileBytes): Promise<ArrayBuffer>
  inflate?(packed: ArrayBuffer): Promise<TileBytes>
  /** Told the bytes held after every change of them. */
  onTotal?(bytes: number): void
  /** Told each ask served by a tile already held or on its way. */
  onShared?(): void
  now?(): number
}

export interface TileRead {
  readonly body: TileBytes | null
  /** Lets go of this ask's hold on the bytes. Counted once, however often it is called. */
  readonly release: () => void
}

export interface TileHold {
  /**
   * Holds tile `name`, loading it with `load` unless it is held or on its way. `pin` keeps its bytes for good.
   * `loaded` runs once, after a fresh load is held. The entry is published before this returns.
   */
  acquire(name: string, load: () => Promise<TileBytes | null>, pin?: boolean, loaded?: () => void): Promise<TileRead>
  get(name: string): HeldTile | undefined
  has(name: string): boolean
  /** Lets go of a tile now: its bytes go once nobody reads them. */
  drop(name: string): void
  /** Bytes held. */
  readonly total: number
  /** The packing pass running, if any. */
  readonly packing: Promise<void> | null
}

export function createTileHold(opts: TileHoldOptions): TileHold {
  const held = new Map<string, HeldTile>()
  let total = 0, clock = 0
  let lastAdded: HeldTile | null = null
  let packingLoop: Promise<void> | null = null
  let packDirty = false
  const now = opts.now ?? (() => performance.now())
  const told = () => opts.onTotal?.(total)
  const canPack = () => opts.budget() > 0 && opts.canPack() && !!opts.deflate && !!opts.inflate

  /** Frees what an evicted tile no longer needs: packed bytes at once, raw bytes once unread and unpinned. */
  function tryRelease(e: HeldTile) {
    if (!e.evicted || e.packing || e.pending) return
    if (e.packed) {
      const p = e.packed
      e.packed = null
      opts.release(p)
    }
    if (e.pinned || e.readers > 0) return
    if (e.raw) {
      const buf = e.raw
      e.raw = null
      opts.release(buf)
    }
  }
  function dropHeld(k: string, e: HeldTile) {
    held.delete(k)
    total -= e.size
    e.evicted = true
    tryRelease(e)
  }
  const byScore = (t: number) => (a: [string, HeldTile], b: [string, HeldTile]) => opts.score(a[0], a[1], t) - opts.score(b[0], b[1], t)
  function schedulePack() {
    packDirty = true
    if (packingLoop) return
    let run: Promise<void> | null = null
    run = (async () => {
      // Yield once so `packingLoop = run` is visible before `finally` can run even on a synchronous exit.
      await Promise.resolve()
      try {
        while (packDirty) {
          packDirty = false
          await drainPack()
        }
      } finally {
        if (packingLoop === run) packingLoop = null
      }
    })()
    packingLoop = run
  }
  async function drainPack(): Promise<void> {
    while (total > opts.budget()) {
      const t = now()
      let victimK: string | null = null, victimE: HeldTile | null = null, bestScore = Infinity
      for (const [k, e] of held) {
        if (!e.raw || e.pending || e.packing || e.readers > 0 || e === lastAdded) continue
        const s = opts.score(k, e, t)
        if (s < bestScore) { bestScore = s; victimK = k; victimE = e }
      }
      if (!victimK || !victimE) {
        let coldK: string | null = null, coldE: HeldTile | null = null, coldScore = Infinity
        for (const [k, e] of held) {
          if (!e.packed || e.pending || e.readers > 0 || e === lastAdded) continue
          const s = opts.score(k, e, t)
          if (s < coldScore) { coldScore = s; coldK = k; coldE = e }
        }
        if (!coldK || !coldE) break
        dropHeld(coldK, coldE)
        told()
        continue
      }
      const raw = victimE.raw!, usedAt = victimE.used
      victimE.packing = true
      let packed: ArrayBuffer | null = null
      try { packed = await opts.deflate!(raw) } catch { packed = null }
      victimE.packing = false
      if (held.get(victimK) !== victimE || victimE.raw !== raw || victimE.pending) {
        if (packed) opts.release(packed)
        tryRelease(victimE)
        continue
      }
      if (victimE.used !== usedAt || victimE.readers > 0) {
        if (packed) opts.release(packed)
        continue
      }
      if (packed && packed.byteLength < raw.byteLength) {
        victimE.raw = null
        victimE.packed = packed
        total -= victimE.size - packed.byteLength
        victimE.size = packed.byteLength
        told()
        if (!victimE.pinned) opts.release(raw)
      } else {
        if (packed) opts.release(packed)
        dropHeld(victimK, victimE)
        told()
      }
    }
  }
  function trim(keep: HeldTile) {
    lastAdded = keep
    const budget = opts.budget()
    if (total <= budget) { told(); return }
    const t = now()
    if (!canPack()) {
      for (const [k, e] of [...held].sort(byScore(t))) {
        if (total <= budget) break
        if (e === keep || !e.size || e.pending || e.packing) continue
        dropHeld(k, e)
      }
      told()
      return
    }
    let coldBytes = 0
    for (const e of held.values()) if (e.packed && !e.raw) coldBytes += e.size
    const maxCold = budget >> 1
    if (coldBytes > maxCold) {
      for (const [k, e] of [...held].filter(([, e]) => e.packed && !e.raw && !e.pending && !e.packing && e !== keep).sort(byScore(t))) {
        if (coldBytes <= maxCold) break
        coldBytes -= e.size
        dropHeld(k, e)
      }
    }
    const burstCap = budget + Math.min(8 << 20, Math.max(budget >> 2, 1 << 20))
    if (total > burstCap) {
      for (const [k, e] of [...held].sort(byScore(t))) {
        if (total <= burstCap) break
        if (e === keep || !e.size || e.pending || e.packing) continue
        dropHeld(k, e)
      }
    }
    told()
    if (total > budget) schedulePack()
  }
  const readerOf = (e: HeldTile) => {
    let released = false
    return () => {
      if (released) return
      released = true
      e.readers--
      tryRelease(e)
      if (!e.evicted && e.readers === 0 && total > opts.budget() && canPack()) schedulePack()
    }
  }
  async function waitFor(pending: Promise<TileBytes | null>, release: () => void): Promise<TileRead> {
    try {
      return { body: await pending, release }
    } catch (err) {
      release()
      throw err
    }
  }

  function acquire(name: string, load: () => Promise<TileBytes | null>, pin = false, loaded?: () => void): Promise<TileRead> {
    const had = held.get(name)
    if (had) {
      had.used = ++clock
      had.hits++
      if (pin) had.pinned = true
      had.readers++
      opts.onShared?.()
      const release = readerOf(had)
      if (had.pending) return waitFor(had.pending, release)
      if (had.packed) {
        const packed = had.packed
        const inflating = opts.inflate!(packed).then((body) => {
          if (held.get(name) === had && had.pending === inflating) {
            had.pending = null
            had.raw = body
            had.packed = null
            opts.release(packed)
            total += body.byteLength - had.size
            had.size = body.byteLength
            trim(had)
          }
          return body
        }, (err) => {
          if (held.get(name) === had && had.pending === inflating) {
            had.pending = null
            dropHeld(name, had)
            told()
          }
          throw err
        })
        had.pending = inflating
        return waitFor(inflating, release)
      }
      return Promise.resolve({ body: had.raw, release })
    }
    const req = load()
    const entry: HeldTile = { pending: req, raw: null, packed: null, size: 0, used: ++clock, hits: 1, readers: 1, evicted: false, pinned: pin }
    held.set(name, entry)
    const release = readerOf(entry)
    return req.then((body) => {
      entry.pending = null
      entry.raw = body
      entry.size = body?.byteLength ?? 0
      total += entry.size
      trim(entry)
      loaded?.()
      return { body, release }
    }, (err) => {
      // Not kept: the next ask loads again.
      entry.pending = null
      if (held.get(name) === entry) held.delete(name)
      entry.evicted = true
      release()
      throw err
    })
  }

  return {
    acquire,
    get: (name) => held.get(name),
    has: (name) => held.has(name),
    drop(name) {
      const e = held.get(name)
      if (e && !e.pending) { dropHeld(name, e); told() }
    },
    get total() { return total },
    get packing() { return packingLoop },
  }
}

export interface FixtureLedgerOptions {
  /** Reads a tile's lamps and wires from its bytes. */
  extract(name: string, body: ArrayBuffer): void
  /** Forgets a tile's lamps and wires. */
  evict(name: string): void
  /** Whether the page still holds the tile's bytes (its fixtures are then kept past the cap). */
  held(name: string): boolean
  /** Tiles whose fixtures are kept once their bytes are gone (the street they were of is still drawn, #1450). */
  cap: number
}

export interface FixtureLedger {
  /** Reads `name`'s fixtures from `body`, unless they were read from the same bytes (`hash`) already. */
  fit(name: string, body: ArrayBuffer | null, hash?: string): void
  /**
   * Takes cooked fixtures stored under `hash` as `name`'s: true when they differ from what is held (the caller then
   * replaces them), false when they are the same and nothing need change.
   */
  adopt(name: string, hash: string): boolean
  /** Whether `name`'s fixtures were read from the bytes of `hash`: only then may a cook of those bytes save them. */
  owns(name: string, hash: string): boolean
  /** Marks `name` as the latest wanted; over the cap, the oldest whose bytes are gone forget their fixtures. */
  remember(name: string): void
}

export function createFixtureLedger(opts: FixtureLedgerOptions): FixtureLedger {
  const fitted = new Set<string>()
  const hashOf = new Map<string, string>()
  function remember(name: string) {
    fitted.delete(name)
    fitted.add(name)
    if (fitted.size <= opts.cap) return
    for (const old of fitted) {
      if (old === name || opts.held(old)) continue
      fitted.delete(old)
      hashOf.delete(old)
      opts.evict(old)
      if (fitted.size <= opts.cap) break
    }
  }
  return {
    fit(name, body, hash) {
      if (!body) return
      if (hash && hashOf.get(name) === hash) { remember(name); return }
      // Always replace stale fixtures when a tile is refetched with new or unhashed bytes (#1655).
      opts.evict(name)
      opts.extract(name, body)
      if (hash) hashOf.set(name, hash)
      else hashOf.delete(name)
      remember(name)
    },
    adopt(name, hash) {
      if (hashOf.get(name) === hash) return false
      hashOf.set(name, hash)
      return true
    },
    owns: (name, hash) => hashOf.get(name) === hash,
    remember,
  }
}
