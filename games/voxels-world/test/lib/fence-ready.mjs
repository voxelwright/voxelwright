// Bounded readiness probe for streamed shortcut fences in sf-free-roam.mjs.
// Waits for both outer timber sections to stream in before judging the middle
// section on entry (intact) or reload (open). Checked without a page in free-roam.mjs.

export const DEFAULT_FENCE_TIMEOUT_MS = 10_000
export const DEFAULT_FENCE_POLL_MS = 200

const formatCounts = ([left, middle, right]) => `[${left}, ${middle}, ${right}]`

function assertValidCounts(counts, label) {
  if (!Array.isArray(counts) || counts.length !== 3 ||
      counts.some(n => typeof n !== 'number' || !Number.isFinite(n) || n < 0)) {
    throw new TypeError(`${label}: expected [left, middle, right] counts, got ${JSON.stringify(counts)}`)
  }
}

function assertValidMiddle(middle) {
  if (middle !== 'intact' && middle !== 'open') {
    throw new RangeError(`Expected middle to be "intact" or "open", got ${String(middle)}`)
  }
}

/**
 * Checks already-sampled `[left, middle, right]` timber counts against the
 * expected middle state (`'intact'` on entry, `'open'` after breaking + reload).
 * Throws an Error with the actual counts when the fence is missing or disagrees.
 */
export function checkFenceBoards(counts, middle, label = 'shortcut fence') {
  assertValidMiddle(middle)
  assertValidCounts(counts, label)
  const [left, center, right] = counts
  if (!(left > 0 && right > 0)) {
    throw new Error(`${label}: outer fence sections missing (counts ${formatCounts(counts)})`)
  }
  if (middle === 'intact' && !(center > 0)) {
    throw new Error(`${label}: striped timber is present in the world (counts ${formatCounts(counts)})`)
  }
  if (middle === 'open' && center !== 0) {
    throw new Error(`${label}: only the broken sections stay open (counts ${formatCounts(counts)})`)
  }
  return counts
}

/**
 * Polls `sample()` for `[left, middle, right]` timber counts until both outer
 * sections are present (`left > 0 && right > 0`) or `timeoutMs` elapses, then
 * checks the middle section against `middle` (`'intact'` or `'open'`).
 */
export async function waitForFence(sample, {
  middle,
  timeoutMs = DEFAULT_FENCE_TIMEOUT_MS,
  pollMs = DEFAULT_FENCE_POLL_MS,
  label = 'shortcut fence',
  now = Date.now,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
} = {}) {
  assertValidMiddle(middle)
  if (!(typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs >= 0)) {
    throw new RangeError(`Expected non-negative timeoutMs, got ${String(timeoutMs)}`)
  }
  if (timeoutMs > 0 && !(typeof pollMs === 'number' && Number.isFinite(pollMs) && pollMs > 0)) {
    throw new RangeError(`Expected positive pollMs, got ${String(pollMs)}`)
  }

  const startedAt = now()
  let samples = 0
  let waitedMs = 0
  let counts = await sample()
  samples++
  assertValidCounts(counts, label)

  while (!(counts[0] > 0 && counts[2] > 0)) {
    const elapsed = Math.max(0, now() - startedAt, waitedMs)
    if (elapsed >= timeoutMs) {
      throw new Error(
        `${label}: outer fence sections not ready after ${elapsed} ms ` +
        `(${samples} ${samples === 1 ? 'sample' : 'samples'}, counts ${formatCounts(counts)})`
      )
    }
    const waitMs = Math.min(pollMs, timeoutMs - elapsed)
    await sleep(waitMs)
    waitedMs += waitMs
    counts = await sample()
    samples++
    assertValidCounts(counts, label)
  }

  checkFenceBoards(counts, middle, label)
  return { counts, samples, elapsedMs: Math.max(0, now() - startedAt, waitedMs) }
}
