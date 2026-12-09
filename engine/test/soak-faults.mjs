// What fails a soak whenever the flight recorder files it at all, however the phone budget went (#370): the kinds of
// anomaly that are faults by themselves. One owner, read by test/drive-soak.mjs and test/chaos-soak.mjs from what the
// recorder filed (`anomaliesByKind`), and checked without a browser by test/sleep-watch.mjs.
//
// Soft / pile-up-sensitive kinds (`vehicle_overlap`, `vehicle_flipped`, `frame_stall`) stay out of hard-count
// `SOAK_FAULTS` since pile-up soaks need baselined or windowed thresholds (`windowedStallCheck`).

/** The anomaly kinds of which none may be filed in a soak, and what each run is told of them. */
export const SOAK_FAULTS = [
  { kind: 'asleep_unsupported', what: 'nothing sleeps with nothing under it' },
  { kind: 'nan_state', what: 'simulation state stays finite' },
  { kind: 'worker_lost', what: 'physics and tile workers stay alive' },
  { kind: 'gpu_fault', what: 'zero WebGPU validation or device faults' },
  { kind: 'tile_load_failure', what: 'streamed city tiles load without failure' },
  { kind: 'physics_explosion', what: 'bodies never explode to extreme speeds' },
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

/**
 * Windowed frame-smoothness check shared by soaks and scenario beats: evaluates stall count and worst frame gap
 * against explicit ceilings (ignoring boot/setup windows).
 */
export function windowedStallCheck(
  { stalls = 0, worstGapMs = 0 } = {},
  { maxStalls = 0, maxWorstGapMs = 250 } = {},
  say = console.log,
) {
  const failures = [], checks = []
  if (maxStalls !== null && maxStalls !== undefined) {
    const n = Number(stalls ?? 0)
    const ok = Number.isFinite(n) && n <= maxStalls
    const line = `windowed stalls at most ${maxStalls} (${n})`
    checks.push({ ok, what: line })
    say(`  ${ok ? 'ok  ' : 'FAIL'} ${line}`)
    if (!ok) failures.push(line)
  }
  if (maxWorstGapMs !== null && maxWorstGapMs !== undefined) {
    const ms = Number(worstGapMs ?? 0)
    const ok = Number.isFinite(ms) && ms <= maxWorstGapMs
    const line = `worst frame gap at most ${maxWorstGapMs} ms (${Math.round(ms * 10) / 10} ms)`
    checks.push({ ok, what: line })
    say(`  ${ok ? 'ok  ' : 'FAIL'} ${line}`)
    if (!ok) failures.push(line)
  }
  return { ok: failures.length === 0, failures, checks }
}
