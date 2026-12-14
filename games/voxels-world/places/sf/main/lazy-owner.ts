// The one owner of a lazily built GPU resource (#1684): creation is asynchronous, so the request can change while it is
// pending. When a creation resolves, the latest request is read again: a result nobody wants any more is destroyed at
// once and the newest one is built, so an older configuration can never be installed over a newer one.

export interface LazySpec<C, R> {
  /** What is asked for now, read live each time; null when nothing is (disabled, or never possible here). */
  wanted(): C | null
  /** The configuration of what is installed now, or null. */
  installed(): C | null
  /** Whether a creation made for `have` still answers a request for `want`. Default: the same value. */
  same?(have: C, want: C): boolean
  /** Whether the installed resource needs no replacing for `want`. Default: `same`. */
  keeps?(have: C, want: C): boolean
  create(config: C): Promise<R>
  /** Takes over a resource that is still wanted, and disposes whatever it replaces. */
  install(resource: R, config: C): void
  /** Destroys a resource that was never installed. */
  dispose(resource: R): void
  /** The latest request failed to build. A stale request's failure is not reported: the newer one is tried. */
  failed(error: unknown, config: C): void
}

export interface LazyTrace {
  readonly name: string
  readonly requested: unknown
  readonly installed: unknown
  readonly pending: boolean
  /** Creations started so far: each one is a generation of the resource. */
  readonly generation: number
  /** Resolved creations destroyed because the request had moved on. */
  readonly discarded: number
}

export interface LazyOwner {
  /** Brings the installed resource to the latest request. Resolves when nothing is pending; never rejects. */
  ensure(): Promise<void>
  pending(): Promise<void> | null
  /** The requested and installed settings as of this call (one reused object: nothing is allocated per frame). */
  trace(): LazyTrace
}

/** `stopped` is the owner going away (`destroy()`); `lost` is a lost device, whose failures say nothing about the setting. */
export function createLazyOwner<C, R>(
  name: string,
  spec: LazySpec<C, R>,
  stopped: () => boolean,
  lost: () => boolean = () => false,
): LazyOwner {
  const same = (have: C, want: C) => (spec.same ? spec.same(have, want) : Object.is(have, want))
  const keeps = (have: C, want: C) => (spec.keeps ? spec.keeps(have, want) : same(have, want))
  const satisfied = (want: C): boolean => {
    const have = spec.installed()
    return have !== null && keeps(have, want)
  }
  const discard = (resource: R) => {
    record.discarded++
    try { spec.dispose(resource) } catch { /* the device is already gone */ }
  }

  const record = { name, requested: null as unknown, installed: null as unknown, pending: false, generation: 0, discarded: 0 }
  let inFlight: Promise<void> | null = null

  // The slot is cleared in the loop's own `finally`, with no extra `await` hop before `inFlight = null`,
  // and any new request made synchronously inside `install()` continues in the same loop instead of being lost.
  const run = async (): Promise<void> => {
    try {
      for (;;) {
        if (stopped()) return
        const want = spec.wanted()
        if (want === null || satisfied(want)) return
        record.generation++
        let resource: R
        try {
          // (Through an async function, so a `create` that throws on the spot still leaves this turn first.)
          resource = await (async () => spec.create(want))()
        } catch (error) {
          if (stopped() || lost()) return
          const now = spec.wanted()
          if (now !== null && !same(want, now)) continue
          if (now !== null) spec.failed(error, want)
          return
        }
        const now = stopped() ? null : spec.wanted()
        if (now === null || !same(want, now) || satisfied(now)) {
          discard(resource)
          continue
        }
        spec.install(resource, want)
        const after = stopped() ? null : spec.wanted()
        if (after !== null && !same(want, after) && !satisfied(after)) continue
        return
      }
    } catch (e) {
      console.warn(`${name} install failed:`, e)
    } finally {
      inFlight = null
    }
  }

  return {
    ensure() {
      if (stopped()) return Promise.resolve()
      if (inFlight) return inFlight
      const want = spec.wanted()
      if (want === null || satisfied(want)) return Promise.resolve()
      return (inFlight = run())
    },
    pending: () => inFlight,
    trace() {
      record.requested = spec.wanted()
      record.installed = spec.installed()
      record.pending = inFlight !== null
      return record
    },
  }
}
