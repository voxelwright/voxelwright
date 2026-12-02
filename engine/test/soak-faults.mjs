// What fails a soak whenever the flight recorder files it at all, however the phone budget went (#370): the kinds of
// anomaly that are faults by themselves. One owner, read by test/drive-soak.mjs and test/chaos-soak.mjs from what the
// recorder filed (`anomaliesByKind`), and checked without a browser by test/sleep-watch.mjs.
//
// `asleep_unsupported`: a body asleep with nothing under it (engine/core/src/bodies/sleep.rs). Nothing sleeps without
// support, so one is a fault. Sleepers the core could not judge are told in the anomaly's detail and are not counted.

/** The anomaly kinds of which none may be filed in a soak, and what each run is told of them. */
export const SOAK_FAULTS = [
  { kind: 'asleep_unsupported', what: 'nothing sleeps with nothing under it' },
]

/**
 * Judges a soak's recorded anomalies by kind: `{ ok, failures, checks }`, as `evaluatePhoneBudget` returns, one check
 * a kind. `byKind` is the recorder's count of anomalies by kind (missing or empty: none were filed).
 */
export function soakFaults(byKind, say = console.log) {
  const failures = [], checks = []
  for (const { kind, what } of SOAK_FAULTS) {
    const n = Number(byKind?.[kind] ?? 0)
    const ok = !(n > 0), line = `${what} (${kind} ${n})`
    checks.push({ ok, what: line })
    say(`  ${ok ? 'ok  ' : 'FAIL'} ${line}`)
    if (!ok) failures.push(line)
  }
  return { ok: failures.length === 0, failures, checks }
}
