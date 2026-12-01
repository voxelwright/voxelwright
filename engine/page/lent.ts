// A worker had only while there is work for it (#255). A worker with a core of its own holds that core's memory, and
// a WebAssembly memory only grows: the worker that sculpts the player's car was left holding 168 MB after its one
// sculpt, and the one that makes the street's cars' faces 111 MB, for as long as the page lived. On a phone that is
// what the tab is killed for. Ended, a worker gives all of it back; asked again, another is made (the core's module
// is in the browser's cache, and a new worker starts in tens of milliseconds, off the page's thread).

/** How long a worker with nothing asked of it is kept, ms: a street of cars' looks come one after another. */
export const LENT_IDLE = 4000

export interface Lent {
  /** The worker, made if there is none. Whoever posts to it has said what it owes first (`busy` is then true). */
  get(): Worker
  /** An answer came, or was given up on: with nothing more owed, the worker is ended after `idle` ms of nothing asked. */
  rest(): void
  /** Ends the worker now, whatever it owes. */
  end(): void
  /** Whether there is a worker now. */
  readonly live: boolean
  /** How many workers have been made. */
  readonly made: number
}

/** A worker made by `make` when first asked for and ended once `busy()` has been false for `idle` ms after an answer. */
export function lent(make: () => Worker, busy: () => boolean, idle = LENT_IDLE): Lent {
  let worker: Worker | null = null, timer: ReturnType<typeof setTimeout> | undefined, made = 0
  const end = () => { clearTimeout(timer); timer = undefined; worker?.terminate(); worker = null }
  return {
    get() { clearTimeout(timer); timer = undefined; if (!worker) { worker = make(); made++ } return worker },
    rest() {
      clearTimeout(timer)
      timer = worker && !busy() ? setTimeout(() => { timer = undefined; if (!busy()) end() }, idle) : undefined
    },
    end,
    get live() { return !!worker },
    get made() { return made },
  }
}

export interface SharedLentPeer {
  busy(): boolean
  onMessage(e: MessageEvent): void
  onError?(reason: string): void
}

export interface SharedLent {
  attach(peer: SharedLentPeer): Lent
}

/**
 * Shares one lent worker across multiple callers (#255) so two stateless Wasm workers (e.g. `main.ts` and
 * `street.ts` both calling `streetfaces.ts`) never coexist on tight-memory phones. Each peer handles only its
 * own messages, and the single worker terminates once every peer reports `busy() === false` for `idle` ms.
 */
export function sharedLent(make: () => Worker, idle = LENT_IDLE): SharedLent {
  const peers = new Set<SharedLentPeer>()
  let worker: Worker | null = null, timer: ReturnType<typeof setTimeout> | undefined, made = 0
  const anyBusy = () => { for (const p of peers) if (p.busy()) return true; return false }
  const end = () => { clearTimeout(timer); timer = undefined; worker?.terminate(); worker = null }
  const rest = () => {
    clearTimeout(timer)
    timer = worker && !anyBusy() ? setTimeout(() => { timer = undefined; if (!anyBusy()) end() }, idle) : undefined
  }
  const fail = (w: Worker, reason: string) => {
    if (w !== worker) return
    end()
    for (const p of peers) p.onError?.(reason)
  }
  const get = () => {
    clearTimeout(timer); timer = undefined
    if (!worker) {
      const w = make()
      worker = w
      made++
      w.onmessage = (e) => { if (w !== worker) return; for (const p of peers) p.onMessage(e); rest() }
      w.onerror = (e) => { e.preventDefault?.(); fail(w, `shared worker error: ${e.message || 'unknown'}`) }
      w.onmessageerror = () => fail(w, 'shared worker messageerror')
    }
    return worker
  }
  return {
    attach(peer) {
      peers.add(peer)
      return {
        get,
        rest,
        end,
        get live() { return !!worker },
        get made() { return made },
      }
    },
  }
}
