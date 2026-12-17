// A clock of its own for the in-page drivers' unit tests (#1924): `setTimeout`, `requestAnimationFrame` and
// `performance.now` run as fast as they are asked, so that seconds of made-up play take milliseconds.

/** Puts the clock in place until the returned `restore()`. `tick(ms)` moves the made-up world on as time passes. */
export function virtualClock(tick = () => {}) {
  const had = { raf: globalThis.requestAnimationFrame, timeout: globalThis.setTimeout, now: performance.now }
  const due = []
  let clock = 1000, running = true
  const later = (fn, ms) => due.push({ at: clock + Math.max(1, ms), fn })
  performance.now = () => clock
  globalThis.setTimeout = (fn, ms = 0) => later(fn, ms)
  globalThis.requestAnimationFrame = (step) => later(() => step(clock), 16)
  const pump = () => {
    if (!running) return
    due.sort((a, b) => a.at - b.at)
    const next = due.shift()
    if (next) { tick(next.at - clock); clock = next.at; next.fn() }
    setImmediate(pump)
  }
  setImmediate(pump)
  return () => {
    running = false
    performance.now = had.now; globalThis.setTimeout = had.timeout; globalThis.requestAnimationFrame = had.raf
  }
}
