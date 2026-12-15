// What the game needs before it is playable, loaded behind the loader (owner, 2026-12-09: "Loading screen ends long
// before the game actually finishes loading ... it takes another 10-20 seconds until it's interactive"). Each piece
// that starts at `afterDissolve` (street life, play features, the tools, the boards, the shaders) says so here, and
// the arrival (entry.ts `runArrival`) keeps the loader up until all of them have settled. A failed piece settles too:
// the game opens without it, as it did before, rather than waiting forever.

const loads = new Map<Promise<void>, string>()

/** Says that `p` (named `what`, for whoever asks what the loader waits for) is part of what makes the game playable.
 * Returns `p` unchanged. (Its failure is said here: the handler below takes it, so it is not an unhandled rejection.) */
export const behind = <T>(what: string, p: Promise<T>): Promise<T> => {
  const settled = p.then(() => {}, (e: unknown) => { console.warn(`${what} did not load:`, e) })
  loads.set(settled, what)
  void settled.then(() => { loads.delete(settled) })
  return p
}

/** The names of the said loads that have not settled yet (`engine.behind`, for the checks). */
export const behindNames = (): string[] => [...loads.values()]

/** Settles once every said load has settled, including any said while waiting (a load may start another as it ends). */
export const behindSettled = async (): Promise<void> => {
  while (loads.size) {
    await Promise.all([...loads.keys()])
    await new Promise<void>((r) => setTimeout(r, 0))
  }
}

/** How long a thing waited for may make no headway before the loader stops waiting for it (ms, #1063). */
export const STALL_MS = 5000

/**
 * Whether something counted (the world's boxes still wanted, street life's roads and cars) is still getting on: it has
 * reached a new best (lower when `lower`, else higher) within `STALL_MS`. A pool with no room, a tile backing off or a
 * fetch that failed stands still, and the loader then shows the game as it is rather than waiting out its last resort.
 * Churn that comes back to where it was is no headway; `reset` once it is done, so new work later starts afresh.
 */
export const headway = (lower: boolean, stallMs = STALL_MS) => {
  let best = lower ? Infinity : -Infinity, since = 0
  const on = (at: number, now: number): boolean => {
    if (lower ? at < best : at > best) { best = at; since = now }
    return now - since < stallMs
  }
  return Object.assign(on, { reset: () => { best = lower ? Infinity : -Infinity } })
}

/** A slow boot may outlast the handoff watchdog. Leave both compilation and retry to the gate,
 * then lift a stuck cover once the gate has passed. The caller cancels on ordinary dismissal. */
export function handoffFallback(delayMs: number, ready: () => boolean, dismiss: () => void) {
  const check = () => {
    if (ready()) dismiss()
    else timer = setTimeout(check, 10_000)
  }
  let timer = setTimeout(check, delayMs)
  return () => clearTimeout(timer)
}
