// What this page's person fires in a shared world (#2447), told to the world a few times a second and not once a round:
// the first shot goes at once, and what is fired meanwhile goes with the next. No trigger waits for an answer. What an
// ask holds and how it is checked: rules/shots.mjs.
import { LASER, LASER_MOST, ROUND, SHOTS_MOST } from '../rules/shots.mjs'

/** One shot as it goes over the wire: its kind, then its numbers (rules/shots.mjs). */
export type Shot = readonly (number | string | readonly number[])[]
export interface Shots {
  /** Fired now. A round is stamped with how long after the ask's first it was, and one line of laser held on is one shot. */
  fire(shot: Shot): void
  /** Sends what waits, now. */
  flush(): void
  readonly stats: { asks: number; shots: number; dropped: number; refused: number }
}
/** Between one ask and the next (ms); how many may be unanswered; and when one without an answer no longer counts (ms). */
export const FOLD = 250, UNANSWERED = 2, FORGOTTEN = 2000
/** How little a laser's line turns to be the same line still. */
const STEADY = 0.99995
/** The most lines one ask cuts a sweep of the laser into. */
const SWEEP = 6

const short = (v: Shot[number]): Shot[number] => typeof v === 'number' ? Math.round(v * 1e4) / 1e4 : Array.isArray(v) ? v.map((n: number) => Math.round(n * 1e4) / 1e4) : v

export function shotQueue(send: (shots: Shot[]) => Promise<boolean>, now: () => number = () => performance.now(), later: (f: () => void, ms: number) => void = (f, ms) => void setTimeout(f, ms)): Shots {
  let waits: (number | string | readonly number[])[][] = [], began = 0, last = -Infinity, timed = false
  const out: number[] = [], stats = { asks: 0, shots: 0, dropped: 0, refused: 0 }
  const flush = () => {
    if (!waits.length) return
    const t = now(), shots = waits.map((s) => s.map(short))
    waits = []; last = t
    stats.asks++; stats.shots += shots.length
    out.push(t)
    const back = () => { const i = out.indexOf(t); if (i >= 0) out.splice(i, 1) }
    void send(shots).then((ok) => { back(); if (!ok) stats.refused++ }, back)
  }
  const step = () => {
    timed = false
    if (!waits.length) return
    const t = now()
    while (out.length && t - out[0] > FORGOTTEN) out.shift()
    if (out.length < UNANSWERED && t - last >= FOLD) return flush()
    timed = true
    later(step, Math.max(10, out.length < UNANSWERED ? FOLD - (t - last) : 50))
  }
  return {
    stats,
    flush,
    fire(shot) {
      const t = now(), one = [...shot]
      if (one[0] === LASER) {
        const lines = waits.filter((s) => s[0] === LASER) as number[][], held = lines.at(-1), burnt = lines.reduce((n, s) => n + s[7], 0)
        const more = Math.min(one[7] as number, LASER_MOST - burnt)
        if (more < 0.001) { stats.dropped++; return }
        if (held) {
          const steady = [4, 5, 6].reduce((n, i) => n + held[i] * (one[i] as number), 0) > STEADY
          // (A line swept across a wall is a few lines, and then the last of them goes where it points now.)
          if (steady || lines.length >= SWEEP) { if (!steady) for (let i = 1; i < 7; i++) held[i] = one[i] as number; held[7] += more; if (!timed) step(); return }
        }
        one[7] = more
      }
      if (!waits.length) began = t
      if (one[0] === ROUND) one[9] = Math.min(1000, t - began)
      waits.push(one)
      while (waits.length > SHOTS_MOST) { waits.shift(); stats.dropped++ }
      if (!timed) step()
    },
  }
}
