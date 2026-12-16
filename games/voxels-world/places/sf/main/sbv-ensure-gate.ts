// One dynamic-SBV build at a time for the mover bridge, with a pause after a failure (#1878).

/** After a failed dynamic-SBV build, no retry for this long: a forgotten failure recompiles when asked again. */
export const SBV_RETRY_AFTER_FAIL_MS = 2000

/**
 * `reset()` is the device being replaced: every build begun before it is stale, and when one settles late (a rejection
 * from the lost device) it changes nothing, neither the in-flight flag of the build now running nor the retry
 * deadline of the new device.
 */
export function createSbvEnsureGate(now: () => number, retryAfterMs: number = SBV_RETRY_AFTER_FAIL_MS) {
  let generation = 0
  let inFlight = false
  let retryAt = 0
  return {
    /** A ticket to settle with when a build may start now, or null when one is running or the pause after a failure isn't over. */
    begin(): number | null {
      if (inFlight || now() < retryAt) return null
      inFlight = true
      return generation
    },
    /** Reports a build's end; false when it belonged to a device already replaced (and so changed nothing). */
    settle(ticket: number, ok: boolean): boolean {
      if (ticket !== generation) return false
      inFlight = false
      if (!ok) retryAt = now() + retryAfterMs
      return true
    },
    reset(): void {
      generation++
      inFlight = false
      retryAt = 0
    },
  }
}

export type SbvEnsureGate = ReturnType<typeof createSbvEnsureGate>
