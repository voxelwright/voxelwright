/// <reference lib="dom.asynciterable" />
// Content keys belong to the verified manifest, independently of the URL serving this visit.
// Web Locks serialize space reservations across tabs and the far unpack worker. Reads never queue
// behind writes. An interrupted write leaves a reservation, never an unaccounted-for payload.
const HASH = /^[a-f0-9]{64}$/
const MiB = 1024 * 1024
const directory = 'vw-tiles-v1'
type Index = { files: Record<string, [number, number]> }
type Places = Record<string, { pinned: boolean; used: number; hashes: string[] }>
const write = async (dir: FileSystemDirectoryHandle, key: string, data: Blob | string) => {
  const out = await (await dir.getFileHandle(key, { create: true })).createWritable()
  try { await out.write(data); await out.close() } catch (e) { await out.abort().catch(() => {}); throw e }
}
const file = async (dir: FileSystemDirectoryHandle, key: string) => (await dir.getFileHandle(key)).getFile()
export const sha256 = async (bytes: ArrayBuffer) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(x => x.toString(16).padStart(2, '0')).join('')

export class TileStore {
  private backend?: StorageManager
  private get storage() { return this.backend ?? globalThis.navigator?.storage }
  private limit: number
  private root?: Promise<FileSystemDirectoryHandle>
  private touched = new Map<string, number>()
  private pending = 0
  private idle: (() => void)[] = []
  settled(): Promise<void> {
    return this.pending ? new Promise(resolve => this.idle.push(resolve)) : Promise.resolve()
  }
  constructor(storage = globalThis.navigator?.storage, limit = 1024 * MiB) {
    this.backend = storage
    this.limit = limit
  }
  get enabled() { return !!this.storage?.getDirectory && !!globalThis.navigator?.locks && !!globalThis.crypto?.subtle }
  private dir() {
    return this.root ??= this.storage!.getDirectory().then(d => d.getDirectoryHandle(directory, { create: true }))
  }
  private async mutate(change: ((places: Places) => void) | null, key = '', data?: Blob): Promise<void> {
    if (!this.enabled || (data && (data.size > this.limit || this.pending + data.size > 64 * MiB))) return
    this.pending += data?.size ?? 0
    try {
      const dir = await this.dir()
      await navigator.locks.request(directory, async () => {
        let index: Index
        try { index = JSON.parse(await (await file(dir, 'index')).text()) }
        catch (e) {
          if (!(e instanceof SyntaxError) && (e as Error).name !== 'NotFoundError') throw e
          index = { files: {} }
          // Recover the actual reservations before admitting more bytes. Treat
          // files with no recency data as the first candidates for eviction.
          for await (const [name, handle] of dir.entries()) {
            if (handle.kind !== 'file' || !/^[a-f0-9]{64}\./.test(name)) continue
            index.files[name] = [(await (handle as FileSystemFileHandle).getFile()).size, 0]
          }
        }
        for (const [name, time] of this.touched) if (index.files[name]) index.files[name][1] = time
        this.touched.clear()
        let live: Set<string> | undefined
        if (change) {
          let places: Places = {}
          try { places = JSON.parse(await (await file(dir, 'places')).text()) }
          catch (e) { if (!(e instanceof SyntaxError) && (e as Error).name !== 'NotFoundError') throw e }
          change(places)
          await write(dir, 'places', JSON.stringify(places))
          live = new Set(Object.values(places).flatMap(p => p.hashes))
        }
        const est = await this.storage!.estimate()
        const limit = Math.min(this.limit, Math.floor((est.quota ?? Infinity) * 0.35))
        if (data && data.size > limit) return
        // The immutable key can be overwritten on repair. Reserve the larger size until close.
        if (data) index.files[key] = [Math.max(data.size, index.files[key]?.[0] ?? 0), Date.now()]
        const files = Object.entries(index.files)
        let used = files.reduce((n, [, [bytes]]) => n + bytes, 0)
        if (live || used > limit) {
          files.sort((a, b) => a[1][1] - b[1][1])
          for (const [name, [bytes]] of files) {
            if (name === key || (used <= limit && (!live || live.has(name.slice(0, 64))))) continue
            try { await dir.removeEntry(name) } catch (e) { if ((e as Error).name !== 'NotFoundError') throw e }
            used -= bytes
            delete index.files[name]
          }
        }
        await write(dir, 'index', JSON.stringify(index))
        if (data) await write(dir, key, data)
      })
    } catch { /* Private mode, revoked access, quota or damaged index: the network remains authoritative. */ }
    finally {
      this.pending -= data?.size ?? 0
      if (!this.pending) for (const done of this.idle.splice(0)) done()
    }
  }
  async remember(id: string, hashes: string[], pinned = false): Promise<void> {
    if (!HASH.test(id)) return
    await this.mutate(places => {
      places[id] = { hashes: hashes.filter(h => HASH.test(h)), used: Date.now(), pinned: pinned || !!places[id]?.pinned }
      const recent = Object.keys(places).filter(k => !places[k].pinned).sort((a, b) => places[b].used - places[a].used)
      for (const old of recent.slice(2)) delete places[old]
    })
  }
  async read(hash: string, kind: string): Promise<ArrayBuffer | null> {
    if (!this.enabled || !HASH.test(hash)) return null
    const key = hash + '.' + kind
    try {
      const f = await file(await this.dir(), key)
      if (!f.size || f.size > this.limit) return null
      const bytes = await f.arrayBuffer()
      this.touched.set(key, Date.now())
      return bytes
    } catch { return null }
  }
  put(hash: string, kind: string, bytes: Blob) {
    if (!HASH.test(hash)) return Promise.resolve()
    return this.mutate(null, hash + '.' + kind, bytes)
  }
}
export const tileStore = new TileStore()
