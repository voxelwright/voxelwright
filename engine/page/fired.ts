// What this page's person fires in a shared world (#2447), told to the world a few times a second and not once a round:
// the first shot goes at once, and what is fired meanwhile goes with the next. No trigger waits for an answer. What an
// ask holds and how it is checked: rules/shots.mjs.
import { HITS_MOST, LASER, LASER_HIT, LASER_MOST, ROUND, SHOTS_MOST } from '../rules/shots.mjs'

/** One shot as it goes over the wire: its kind, then its numbers (rules/shots.mjs). */
export type Shot = readonly (number | string | readonly number[])[]
/** Whom a shot hit, as this page saw it (rules/shots.mjs `hitsTold`): whom, with what, where on them, when, as of when they were drawn, from where, which way, and the laser's seconds. */
export type Hit = readonly [whom: string, weapon: number, part: number, fired: number, seen: number, x: number, y: number, z: number, dx: number, dy: number, dz: number, much: number]
export interface Shots {
  /** Fired now. A round is stamped with how long after the ask's first it was, and one line of laser held on is one shot. */
  fire(shot: Shot, hit?: Hit | null): void
  /** Somebody was hit with nothing fired beside it (a blade), or held in the laser. */
  hit(hit: Hit): void
  /** Sends what waits, now. */
  flush(): void
  readonly stats: { asks: number; shots: number; dropped: number; refused: number; hits: number }
}
/** Between one ask and the next (ms); how many may be unanswered; and when one without an answer no longer counts (ms). */
export const FOLD = 250, UNANSWERED = 2, FORGOTTEN = 2000
/**
 * With somebody hit it goes sooner, and over more that is unanswered: the world looks for them where they were, and does
 * not remember that for long (rules/hits.mjs). No more of them than leave room at the door beside where a page says it is
 * (door.mjs INFLIGHT_MOST), should a line that stood still bring them all at once. The laser, which goes on, is told of
 * half as often: each ask of it has its lines too, and they cost the most.
 */
export const HIT_FOLD = 80, HIT_UNANSWERED = 5, LASER_FOLD = 160
/** How little a laser's line turns to be the same line still. */
const STEADY = 0.99995
/** The most lines one ask cuts a sweep of the laser into, and how long each is at least (ms): so that one may sweep for as long as one likes within what the door lets a visitor fire. */
const SWEEP = 6, LINE = 80

const short = (v: Shot[number]): Shot[number] => typeof v === 'number' ? Math.round(v * 1e4) / 1e4 : Array.isArray(v) ? v.map((n: number) => Math.round(n * 1e4) / 1e4) : v

export function shotQueue(send: (shots: Shot[], hits: Hit[]) => Promise<boolean>, now: () => number = () => performance.now(), later: (f: () => void, ms: number) => void = (f, ms) => void setTimeout(f, ms)): Shots {
  let waits: (number | string | readonly number[])[][] = [], began = 0, lined = -Infinity, last = -Infinity, timed = false, turn = 0, soon = false
  let hits: Hit[] = []
  const out: number[] = [], stats = { asks: 0, shots: 0, dropped: 0, refused: 0, hits: 0 }
  /** (Only the last timer set counts.) */
  const again = (ms: number) => { const n = ++turn; timed = true; later(() => { if (n === turn) step() }, ms) }
  const flush = () => {
    if (!waits.length && !hits.length) return
    const t = now(), shots = waits.map((s) => s.map(short)), hit = hits.map((h) => h.map(short) as unknown as Hit)
    waits = []; hits = []; last = t; soon = false
    stats.asks++; stats.shots += shots.length; stats.hits += hit.length
    out.push(t)
    const back = () => { const i = out.indexOf(t); if (i >= 0) out.splice(i, 1) }
    void send(shots, hit).then((ok) => { back(); if (!ok) stats.refused++ }, back)
  }
  const step = () => {
    timed = false
    if (!waits.length && !hits.length) return
    const t = now()
    while (out.length && t - out[0] > FORGOTTEN) out.shift()
    const fold = !hits.length ? FOLD : hits.every((h) => h[1] === LASER_HIT) ? LASER_FOLD : HIT_FOLD, most = hits.length ? HIT_UNANSWERED : UNANSWERED
    if (out.length < most && t - last >= fold) return flush()
    again(Math.max(10, out.length < most ? fold - (t - last) : 50))
  }
  const told = (h: Hit) => {
    // (The laser on somebody is one hit, as of now, though it went over others meanwhile.)
    const i = h[1] === LASER_HIT ? hits.findIndex((o) => o[1] === LASER_HIT && o[0] === h[0]) : -1
    if (i >= 0) hits[i] = [...h.slice(0, 11), Math.min(LASER_MOST, hits[i][11] + h[11])] as unknown as Hit
    else hits.push(h)
    while (hits.length > HITS_MOST) hits.shift()
  }
  /** What waits goes at the pace of a hit from now on. */
  const hurry = () => { if (!timed || !soon) { soon = true; step() } }
  return {
    stats,
    flush,
    hit(h) { told(h); hurry() },
    fire(shot, hit) {
      const t = now(), one = [...shot]
      if (one[0] === LASER) {
        const lines = waits.filter((s) => s[0] === LASER) as number[][], held = lines.at(-1), burnt = lines.reduce((n, s) => n + s[7], 0)
        const more = Math.min(one[7] as number, LASER_MOST - burnt)
        if (more < 0.001) { stats.dropped++; return }
        if (held) {
          const steady = [4, 5, 6].reduce((n, i) => n + held[i] * (one[i] as number), 0) > STEADY
          // (A line swept across a wall is a few lines, and then the last of them goes where it points now.)
          if (steady || lines.length >= SWEEP || t - lined < LINE) { if (!steady) for (let i = 1; i < 7; i++) held[i] = one[i] as number; held[7] += more; if (!timed) step(); return }
        }
        one[7] = more
        lined = t
      }
      if (!waits.length) began = t
      if (one[0] === ROUND) one[9] = Math.min(1000, t - began)
      waits.push(one)
      while (waits.length > SHOTS_MOST) { waits.shift(); stats.dropped++ }
      if (hit) { told(hit); hurry() } else if (!timed) step()
    },
  }
}
