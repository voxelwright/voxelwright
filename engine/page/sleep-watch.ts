/**
 * When the mover asks its core what sleeps with nothing under it (#370, `Bodies::asleep_unsupported`), and of how
 * much. The check is for the flight recorder and must cost a frame nothing: of 1,200 sleepers the whole of it took
 * 6 ms, and it was asked on every step while nothing moved, which with the world alight or water running is every
 * frame.
 *
 * - In the step in which everything has come to rest: all of it, once (`'all'`). The page then stops asking for
 *   steps, so this is the last word on the scene as it lies.
 * - Otherwise at most once every `LOOK_EVERY_MS`, and then of `SLEEPERS_A_LOOK` sleepers (`'some'`,
 *   `asleep_unsupported_some`): the core goes on from where it stopped, and what a look costs does not grow with
 *   the scene.
 * - Else not at all (`null`).
 */
export const LOOK_EVERY_MS = 500
export const SLEEPERS_A_LOOK = 48

export type Look = 'all' | 'some' | null

/** One mover's watch: told after each step whether anything moves (`busy`) and the time (ms), says what to ask. */
export function sleepWatch(): (busy: boolean, now: number) => Look {
  let askedAt = -Infinity, wasBusy = false
  return (busy, now) => {
    const settled = wasBusy && !busy
    wasBusy = busy
    if (!settled && now - askedAt < LOOK_EVERY_MS) return null
    askedAt = now
    return settled ? 'all' : 'some'
  }
}
