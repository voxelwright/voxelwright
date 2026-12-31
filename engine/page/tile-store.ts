/// <reference lib="dom.asynciterable" />
// Content keys belong to the verified manifest, independently of the URL serving this visit.
// Web Locks serialize space reservations across tabs and the far unpack worker. Reads never queue
// behind writes. An interrupted write leaves a reservation, never an unaccounted-for payload.
//
// Three kinds of payload share the directory (#1623):
//   - wire copies (`<sha256>.wire`: the Brotli bytes as they came, or the plain bytes where there were none) a player
//     chose to keep for a Place (`offline` places). These are never evicted for room. Only clearing the Place, or a
//     newer release of it no longer listing them, takes them away;
//   - other wire copies, the cache of what play fetched, evicted least recently used to fit `limit`;
//   - cooked tiles (`<sha256>.<recipe>`), evicted least recently used to fit `cookedLimit` and, with the cache, `limit`.
const HASH = /^[a-f0-9]{64}$/
const MiB = 1024 * 1024
const directory = 'vw-tiles-v1'
/** Each payload's bytes and last use; a third element 1 marks a reservation whose payload is not written yet. */
type Index = { files: Record<string, [number, number] | [number, number, 1]> }
/** One kept set of hashes: a release seen recently (keyed by its manifest sha256), or a Place kept for offline play (`place:<id>`). */
export interface InstalledCity {
  manifest: string
  files: Record<string, string>
  /** Null for a survey without mandatory rules. Older records omit this field. */
  buildingRules?: string | null
}
export interface PlaceRecord { city?: InstalledCity; pinned: boolean; used: number; hashes: string[]; offline?: boolean; release?: string; tier?: string; complete?: boolean; pointer?: string }
type Places = Record<string, PlaceRecord>
/** What the store holds, in bytes: kept Places' wire copies, the wire cache and cooked tiles. */
export interface StoreUsage { offline: number; cache: number; cooked: number; files: number }
const write = async (dir: FileSystemDirectoryHandle, key: string, data: Blob | string) => {
  const out = await (await dir.getFileHandle(key, { create: true })).createWritable()
  try { await out.write(data); await out.close() } catch (e) { await out.abort().catch(() => {}); throw e }
}
const file = async (dir: FileSystemDirectoryHandle, key: string) => (await dir.getFileHandle(key)).getFile()
export const sha256 = async (bytes: BufferSource) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(x => x.toString(16).padStart(2, '0')).join('')
const missing = (e: unknown) => e instanceof SyntaxError || (e as Error)?.name === 'NotFoundError'
const kept = (places: Places) => new Set(Object.values(places).filter(p => p.offline).flatMap(p => p.hashes))

export class TileStore {
  private backend?: StorageManager
  private get storage() { return this.backend ?? globalThis.navigator?.storage }
  private limit: number
  private cookedLimit: number
  private pendingLimit: number = 64 * MiB
  private touched = new Map<string, number>()
  private pending = 0
  private idle: (() => void)[] = []
  settled(): Promise<void> {
    return this.pending ? new Promise(resolve => this.idle.push(resolve)) : Promise.resolve()
  }
  constructor(storage = globalThis.navigator?.storage, limit = 1024 * MiB, cookedLimit = 192 * MiB) {
    this.backend = storage
    this.limit = limit
    this.cookedLimit = cookedLimit
  }
  /** The cooked tiles' own cap (bay.ts sets a phone's lower). */
  setCookedLimit(bytes: number) { this.cookedLimit = Math.max(0, bytes) }
  /** Caps bytes queued behind OPFS writes so pending Blobs stay bounded on phones (#2855). */
  setPendingLimit(bytes: number) { this.pendingLimit = Math.max(0, bytes) }
  /** True when `bytes` fits within the in-flight OPFS write queue budget. */
  canQueue(bytes: number): boolean { return this.enabled && this.pending + bytes <= this.pendingLimit }
  get caps() { return { limit: this.limit, cookedLimit: this.cookedLimit, pendingLimit: this.pendingLimit } }
  get enabled() { return !!this.storage?.getDirectory && !!globalThis.navigator?.locks && !!globalThis.crypto?.subtle }
  // Resolved on every call, never cached: another tab or the far worker may have cleared (removed) the directory, and
  // a handle to a removed directory fails every read and write until the page reloads.
  private dir() {
    return this.storage!.getDirectory().then(d => d.getDirectoryHandle(directory, { create: true }))
  }
  private async readIndex(dir: FileSystemDirectoryHandle): Promise<Index> {
    try { return JSON.parse(await (await file(dir, 'index')).text()) }
    catch (e) {
      if (!missing(e)) throw e
      const index: Index = { files: {} }
      // Recover the actual reservations before admitting more bytes. Treat
      // files with no recency data as the first candidates for eviction.
      for await (const [name, handle] of dir.entries()) {
        if (handle.kind !== 'file' || !/^[a-f0-9]{64}\./.test(name)) continue
        index.files[name] = [(await (handle as FileSystemFileHandle).getFile()).size, 0]
      }
      return index
    }
  }
  private async readPlaces(dir: FileSystemDirectoryHandle): Promise<Places> {
    try { return JSON.parse(await (await file(dir, 'places')).text()) }
    catch (e) { if (!missing(e)) throw e; return {} }
  }
  /**
   * The one writer. `change` edits the kept sets (and removes every payload no set lists); `batch` reserves and writes
   * payloads. Resolves with whether it committed and the keys written: a payload past a cap, over the in-flight budget,
   * refused by the browser or not admitted is left out, never reported as kept.
   *
   * Reservations are two-phase: the index names each payload as pending (`[bytes, time, 1]`) before it is written and
   * as held after, so a tab that dies mid-batch leaves space accounted for but never a payload `held` reports.
   */
  private async mutate(change: ((places: Places) => void) | null, batch: { key: string; data: Blob }[] = [], valid?: () => boolean): Promise<{ ok: boolean; done: Set<string> }> {
    const done = new Set<string>()
    const size = batch.reduce((n, b) => n + b.data.size, 0)
    if (!this.enabled || this.pending + size > this.pendingLimit) return { ok: false, done }
    this.pending += size
    let ok = false
    try {
      await navigator.locks.request(directory, async () => {
        // Check ownership at the serialization point. A later removal takes this same lock.
        if (valid && !valid()) return
        // Resolved under the lock, every time: another tab or the far worker may have cleared the directory since.
        const dir = await this.dir()
        const index = await this.readIndex(dir)
        for (const [name, time] of this.touched) if (index.files[name]) index.files[name][1] = time
        this.touched.clear()
        const places = await this.readPlaces(dir)
        let live: Set<string> | undefined
        if (change) {
          change(places)
          await write(dir, 'places', JSON.stringify(places))
          live = new Set(Object.values(places).flatMap(p => p.hashes))
        }
        const keep = kept(places)
        const protectedFile = (name: string) => name.endsWith('.wire') && keep.has(name.slice(0, 64))
        const est = await this.storage!.estimate()
        const limit = Math.min(this.limit, Math.floor((est.quota ?? Infinity) * 0.35))
        const cookedLimit = Math.min(this.cookedLimit, limit)
        // Everything together may use nine tenths of the quota; kept Places come first, the cache gives way to them.
        let cache = 0, cooked = 0, offline = 0
        for (const [name, [bytes]] of Object.entries(index.files)) {
          if (protectedFile(name)) offline += bytes
          else { cache += bytes; if (!name.endsWith('.wire')) cooked += bytes }
        }
        const other = Math.max(0, (est.usage ?? 0) - offline - cache)
        const room = Math.floor((est.quota ?? Infinity) * 0.9) - other
        const now = Date.now()
        // LRU can reclaim everything except offline pins and this batch. Charge those first,
        // keeping the old size until an atomic replacement actually closes.
        const writing = new Map<string, { data: Blob; previous?: Index['files'][string] }>()
        let reserved = 0, reservedCooked = 0
        for (const { key, data } of batch.sort((a, b) => Number(protectedFile(b.key)) - Number(protectedFile(a.key)))) {
          const prot = protectedFile(key), isCooked = !key.endsWith('.wire')
          const previous = index.files[key]
          const before = previous?.[0] ?? 0, bytes = Math.max(before, data.size), grow = bytes - before
          if (!data.size || offline + reserved + (prot ? grow : bytes) > room) continue
          if (!prot && (reserved + bytes > limit || (isCooked && reservedCooked + bytes > cookedLimit))) continue
          index.files[key] = [bytes, now, 1]
          if (prot) offline += grow
          else {
            reserved += bytes
            cache += grow
            if (isCooked) { reservedCooked += bytes; cooked += grow }
          }
          writing.set(key, { data, previous })
        }
        if (live || cache > limit || cooked > cookedLimit || offline + cache > room) {
          const files = Object.entries(index.files).sort((a, b) => a[1][1] - b[1][1])
          for (const [name, [bytes]] of files) {
            const orphan = !!live && !live.has(name.slice(0, 64))
            const isCooked = !name.endsWith('.wire'), prot = protectedFile(name)
            const over = !prot && (cache > limit || (isCooked && cooked > cookedLimit) || offline + cache > room)
            if (!orphan && (writing.has(name) || !over)) continue
            try { await dir.removeEntry(name) } catch (e) { if ((e as Error).name !== 'NotFoundError') throw e }
            if (prot) offline -= bytes
            else { cache -= bytes; if (isCooked) cooked -= bytes }
            delete index.files[name]
            writing.delete(name)
          }
        }
        await write(dir, 'index', JSON.stringify(index))
        for (const [key, { data }] of writing) {
          // Any failure (quota, a revoked handle) stops the batch; what did not land is released below.
          try { await write(dir, key, data); done.add(key) } catch { break }
        }
        for (const [key, { data, previous }] of writing) {
          if (done.has(key)) index.files[key] = [data.size, now]
          else if (previous) index.files[key] = previous
          else { delete index.files[key]; try { await dir.removeEntry(key) } catch { /* never written */ } }
        }
        if (writing.size) await write(dir, 'index', JSON.stringify(index))
        ok = true
      })
    } catch { /* Private mode, revoked access, quota or damaged index: the network remains authoritative. */ }
    finally {
      this.pending -= size
      if (!this.pending) for (const resolve of this.idle.splice(0)) resolve()
    }
    // A batch whose index was not committed is not kept, whatever payloads landed (they stay pending, never held).
    return { ok, done: ok ? done : new Set() }
  }
  async remember(id: string, hashes: string[], pinned = false): Promise<void> {
    if (!HASH.test(id)) return
    await this.mutate(places => {
      places[id] = { hashes: hashes.filter(h => HASH.test(h)), used: Date.now(), pinned: pinned || !!places[id]?.pinned }
      const recent = Object.keys(places).filter(k => !places[k].pinned).sort((a, b) => places[b].used - places[a].used)
      for (const old of recent.slice(2)) delete places[old]
    })
  }
  /**
   * Keeps a Place for offline play (#1623): its wire copies are never evicted for room. `hashes` is everything it must
   * keep; while a newer release is still coming, the caller passes the old and new sets together and swaps to the new
   * one alone when it is complete, which removes the old release's orphans.
   */
  async keepPlace(id: string, record: Omit<PlaceRecord, 'pinned' | 'used' | 'offline'>, valid?: () => boolean): Promise<boolean> {
    return (await this.mutate(places => {
      places['place:' + id] = { ...record, hashes: record.hashes.filter(h => HASH.test(h)), offline: true, pinned: true, used: Date.now() }
    }, [], valid)).ok
  }
  /** Lets a kept Place go: its copies become ordinary cache, and those no recent release lists are removed now. */
  async dropPlace(id: string): Promise<void> {
    await this.mutate(places => { delete places['place:' + id] })
  }
  /** A kept Place's record, or null. */
  async place(id: string): Promise<PlaceRecord | null> {
    if (!this.enabled) return null
    try { return (await this.readPlaces(await this.dir()))['place:' + id] ?? null } catch { return null }
  }
  /** Check the offline inventory against OPFS. A lost file can leave its index entry
   * behind. Reconcile under the writer lock so a new batch cannot lose its entries. */
  async reconcileWire(): Promise<void> {
    if (!this.enabled) return
    await navigator.locks.request(directory, async () => {
      const dir = await this.dir()
      const index = await this.readIndex(dir)
      const absent = new Set(Object.keys(index.files).filter(name => name.endsWith('.wire')))
      if (!absent.size) return
      for await (const [name, handle] of dir.entries()) if (handle.kind === 'file') absent.delete(name)
      if (!absent.size) return
      for (const name of absent) delete index.files[name]
      await write(dir, 'index', JSON.stringify(index))
    })
  }
  /** The hashes held as `kind` (the index, read without a lock: a write in flight may be missing). */
  async held(kind = 'wire'): Promise<Map<string, number>> {
    const out = new Map<string, number>()
    if (!this.enabled) return out
    try {
      const index = await this.readIndex(await this.dir())
      const end = '.' + kind
      for (const [name, [bytes, , pending]] of Object.entries(index.files)) if (name.endsWith(end) && !pending) out.set(name.slice(0, 64), bytes)
    } catch { /* nothing readable is nothing held */ }
    return out
  }
  /** What is held, by kind of payload. */
  async usage(): Promise<StoreUsage> {
    const u: StoreUsage = { offline: 0, cache: 0, cooked: 0, files: 0 }
    if (!this.enabled) return u
    try {
      const dir = await this.dir()
      const [index, places] = [await this.readIndex(dir), await this.readPlaces(dir)]
      const keep = kept(places)
      for (const [name, [bytes, , pending]] of Object.entries(index.files)) {
        if (pending) continue
        u.files++
        if (!name.endsWith('.wire')) u.cooked += bytes
        else if (keep.has(name.slice(0, 64))) u.offline += bytes
        else u.cache += bytes
      }
    } catch { /* nothing readable is nothing held */ }
    return u
  }
  /** Removes everything: kept Places, the cache and cooked tiles. */
  async clear(): Promise<void> {
    if (!this.enabled) return
    try {
      const top = await this.storage!.getDirectory()
      await navigator.locks.request(directory, async () => {
        await top.removeEntry(directory, { recursive: true }).catch((e: Error) => { if (e.name !== 'NotFoundError') throw e })
        this.touched.clear()
      })
    } catch { /* a store that cannot be reached holds nothing this page can clear */ }
  }
  async read(hash: string, kind: string): Promise<ArrayBuffer | null> {
    if (!this.enabled || !HASH.test(hash)) return null
    const key = hash + '.' + kind
    try {
      const f = await file(await this.dir(), key)
      if (!f.size) return null
      const bytes = await f.arrayBuffer()
      this.touched.set(key, Date.now())
      return bytes
    } catch { return null }
  }
  /** Writes one payload. Resolves true when it is stored. */
  async put(hash: string, kind: string, bytes: Blob): Promise<boolean> {
    if (!HASH.test(hash)) return false
    return (await this.mutate(null, [{ key: hash + '.' + kind, data: bytes }])).done.size === 1
  }
  /** Writes several payloads under one lock and one index write. Resolves with the hashes stored. */
  async putMany(kind: string, items: { hash: string; data: Blob }[], valid?: () => boolean): Promise<Set<string>> {
    const unique = new Map(items.filter(i => HASH.test(i.hash)).map(i => [i.hash, i.data]))
    const batch = Array.from(unique, ([hash, data]) => ({ key: hash + '.' + kind, data }))
    if (!batch.length) return new Set()
    return new Set([...(await this.mutate(null, batch, valid)).done].map(k => k.slice(0, 64)))
  }
}
export const tileStore = new TileStore()
