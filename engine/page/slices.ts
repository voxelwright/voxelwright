// Work that a frame does a slice of (#2590). It is written as a generator that stops (`yield`) wherever it may be left till
// the next frame; what it returns is the whole result, so half of it is never seen. A check, or a page behind its loader, runs it whole.

/** Runs it to its end. */
export function finish<T>(steps: Generator<void, T, void>): T {
  for (;;) { const step = steps.next(); if (step.done) return step.value }
}

/** Runs it for about so many milliseconds, one step at the least: its result, or null while there is more to do. */
export function goOnFor<T>(steps: Generator<void, T, void>, ms: number): { value: T } | null {
  const until = performance.now() + ms
  do { const step = steps.next(); if (step.done) return { value: step.value } } while (performance.now() < until)
  return null
}
