// One entry owns a variant until a synchronous draw, module swap or teardown supersedes it.
type Entry<T> =
  | { state: 'warming'; pending: Promise<void>; upgrade: boolean }
  | { state: 'ready'; value: T }
  | { state: 'failed'; retryAt: number; delay: number }

export class PipelineVariants<T> {
  private readonly entries = new Map<string, Entry<T>>()

  get size() { return this.entries.size }
  keys() { return this.entries.keys() }
  hasKey(key: string) { return this.entries.has(key) }
  status(key: string) { return this.entries.get(key)?.state ?? 'cold' }
  has(key: string) { return this.status(key) === 'ready' }
  get(key: string) {
    const entry = this.entries.get(key)
    return entry?.state === 'ready' ? entry.value : undefined
  }
  set(key: string, value: T) { this.entries.set(key, { state: 'ready', value }) }
  delete(key: string) { return this.entries.delete(key) }
  clear() { this.entries.clear() }
  /** What a caller waits for. An upgrade has a stand-in, so nothing waits for it. */
  *pending() {
    for (const entry of this.entries.values()) if (entry.state === 'warming' && !entry.upgrade) yield entry.pending
  }

  // Retry on demand. A broken optional specialization must not queue a compile every frame.
  warm(key: string, label: string, compile: () => Promise<T | null>, upgrade = false) {
    const prev = this.entries.get(key)
    // Asked for again by a frame that has nothing fit to stand in for it: from now on it is waited for.
    if (prev?.state === 'warming' && !upgrade) prev.upgrade = false
    if (prev && (prev.state !== 'failed' || performance.now() < prev.retryAt)) return
    const pending = compile().then(
      value => {
        if (this.entries.get(key) !== entry) return
        if (value === null) this.entries.delete(key)
        else this.set(key, value)
      },
      (error: unknown) => {
        if (this.entries.get(key) !== entry) return
        const delay = prev ? Math.min(30000, prev.delay * 2) : 1000
        this.entries.set(key, { state: 'failed', retryAt: performance.now() + delay, delay })
        console.error(`Could not compile ${label} variant ${key}`, error)
      },
    )
    const entry: Entry<T> = { state: 'warming', pending, upgrade }
    this.entries.set(key, entry)
  }
}
