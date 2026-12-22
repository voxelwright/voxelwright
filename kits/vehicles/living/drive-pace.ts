// When the driver's axes go to a world on a server (#2387). A stick or a trigger moves on nearly every frame, and a
// server takes 12 drive requests a second from one page (engine/door.mjs `LIMITS`): told of each, it refused most of
// them, the driver letting go among them, and the car went on for a second. So the newest axes go at a steady rate,
// what is in between is never kept, and letting go does not wait its turn. A world of the page's own is told every frame.
//
// Pure: time is passed in (ms, any clock that only goes forward), and what is to be sent is handed back.

/** The least time between two tellings while the axes keep changing (ms): 9 a second. */
export const EVERY_MS = 110
/** What the world is told again though nothing changed, while anything is asked of the car (ms): it holds axes for a second. */
export const REFRESH_MS = 250
/** How soon what the server refused as too much is told again (ms): its door has room for one more by then. */
export const REFUSED_MS = 100
/** How long an answer is waited for, or any other refusal left, before the same is told again (ms). */
export const LOST_MS = 500
/** An axis that moved this much since it was last told does not wait its turn: full throttle to brake, a flick of the wheel. */
export const LEAP = 0.5
/** This page's own allowance, inside the door's (12 at once, 12 a second), so that getting in and out and the line's unevenness have room too. */
export const BURST = 8
export const A_SECOND = 10
/** What of the allowance only a release, a leap or a one-shot may use. */
const KEPT = 3

export type DriveOnce = 'roll' | 'jump'
export interface DriveTold { readonly n: number; readonly go: number; readonly turn: number; readonly rise: number; readonly boost: boolean | undefined; readonly once: DriveOnce | undefined }

export interface DrivePace {
  /** What the driver of `car` wants now, each frame. Hands back what is to be sent now, or null. `once` is asked in one frame only. */
  step(now: number, car: number, go: number, turn: number, rise: number, boost: boolean | undefined, once?: DriveOnce): DriveTold | null
  /** The answer to the telling numbered `n`: an HTTP status, 0 when it never got there. */
  answered(now: number, n: number, status: number): void
  /** Out of the car: nothing of it is told any more. What was spent stays spent, since the server counts it too. */
  forget(): void
}

export function createDrivePace(): DrivePace {
  let n = 0, car: number | null = null
  let left = BURST, filled = -Infinity
  /** What was told last, and when. */
  let last: DriveTold | null = null, sentAt = -Infinity
  /** The first telling of what `last` says: an answer to that or any after it is an answer to `last`. */
  let first = 0, taken = false, againAt = Infinity
  /** One-shots still to go, in order, and not before `onceAt`; those under way, by their telling. */
  let onces: DriveOnce[] = [], onceAt = -Infinity
  const underWay = new Map<number, DriveOnce>()

  const forget = () => {
    car = null; last = null; sentAt = -Infinity; first = n + 1; taken = false; againAt = Infinity
    onces = []; onceAt = -Infinity
    underWay.clear()
  }
  const same = (a: number, b: number) => Math.round(a * 1000) === Math.round(b * 1000)
  const urgent = (was: number, is: number) => (Math.round(is * 1000) === 0 && !same(was, is)) || Math.abs(is - was) >= LEAP

  return {
    step(now, id, go, turn, rise, boost, once) {
      if (id !== car) { forget(); car = id }
      if (once) onces.push(once)
      left = Math.min(BURST, left + Math.max(0, now - filled) / 1000 * A_SECOND)
      filled = now
      const shot = onces.length > 0 && now >= onceAt
      const changed = !last || !same(last.go, go) || !same(last.turn, turn) || !same(last.rise, rise) || Boolean(last.boost) !== Boolean(boost)
      const hurry = shot || !last || (changed && (urgent(last.go, go) || urgent(last.turn, turn) || urgent(last.rise, rise) || Boolean(last.boost) !== Boolean(boost)))
        // The server has not taken it, a release above all: as pressing as the first time.
        || (!changed && !taken && now >= againAt)
      const asks = go !== 0 || turn !== 0 || rise !== 0 || Boolean(boost)
      const due = hurry || (changed && now - sentAt >= EVERY_MS) || (!changed && asks && now - sentAt >= REFRESH_MS)
      if (!due || left < (hurry ? 1 : 1 + KEPT)) return null
      left--
      const told: DriveTold = { n: ++n, go, turn, rise, boost, once: shot ? onces.shift() : undefined }
      if (told.once) underWay.set(n, told.once)
      if (changed) { first = n; taken = false }
      last = told
      sentAt = now
      againAt = taken ? Infinity : now + LOST_MS
      return told
    },
    answered(now, k, status) {
      const once = underWay.get(k)
      underWay.delete(k)
      // Refused as too much, a jump was not done, and is asked again. Never heard of, it may have been: it is not.
      if (once && status === 429) { onces.unshift(once); onceAt = now + REFUSED_MS }
      if (!last || k < first) return
      if (status >= 200 && status < 300) { taken = true; againAt = Infinity }
      else if (status === 429 && k === last.n && !taken) againAt = now + REFUSED_MS
    },
    forget,
  }
}
