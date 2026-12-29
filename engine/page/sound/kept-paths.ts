/**
 * How sound that goes on reaches the ear, kept between askings (#2590).
 *
 * A siren, a motor or a hum is placed every frame, and the way from it to the ear through walls and round corners is a
 * search among up to forty openings: 3 to 7 ms in a street of houses. Asked every frame for a siren that drives, it was
 * most of what made the slowest frames slow. An ear does not hear the way change sixty times a second. So each sound
 * that goes on keeps its own way and asks again eight times a second; one search runs at a time, a few openings a frame;
 * and what is heard goes to the new way smoothly.
 *
 * What falls and breaks comes in volleys: up to eight sounds in one telling of the solver, each with a whole search. Under
 * rockets they took 9 ms of a frame and once 23 (#2855). They wait their turn (`soon`): a millisecond of searches a
 * frame, and sounds that are near one another have one way.
 */
import type { PathAcoustics, PathSearch } from './acoustics.ts'

/** How long a way is kept (s), and how fast what is heard goes to a new one (s). */
export const KEPT_S = 0.125, EASE_S = 0.08
/** A sound that has gone this far (cells) since it was asked about is somewhere else: asked at once. */
const JUMP = 120
/** Sounds nobody has placed for this long (s) are not asked about, and later forgotten. */
const QUIET_S = 0.25, FORGET_S = 5
/** How long a frame searches for sounds that wait (ms); one search is made whatever it takes. */
export const SOON_MS = 1
/** Sounds this near one another (cells) have one way, while it is kept. */
const NEAR = 15
/** A sound that has waited so long (s) takes the way of one within so many cells: more sounds come than there is time for. */
const LATE = [[0.2, Infinity], [0.06, 100], [-Infinity, NEAR]] as const
/** Of a page that draws no frames, the last so many sounds wait, and none longer than this (s). */
const WAITING = 256, STALE_S = 0.5

type Vec3 = readonly [number, number, number]
type Way = Omit<PathAcoustics, 'apparentDir'> & { apparentDir: [number, number, number] }
interface Waiting { at: Vec3; t: number; ask: () => PathAcoustics; heard: (way: PathAcoustics) => void }
interface Found { at: Vec3; t: number; way: Way }
interface Kept { x: number; y: number; z: number; asked: number; eased: number; used: number; at: Vec3; ask: () => PathSearch; goal: Way; now: Way }

const copy = (p: PathAcoustics): Way => ({ ...p, apparentDir: [p.apparentDir[0], p.apparentDir[1], p.apparentDir[2]] })

export interface KeptPaths {
  /**
   * The way from a sound that goes on to the ear: `key` names the sound, `t` is the time (s), `ask` begins a search for
   * the way. A sound heard for the first time has what the straight line lets through, and the rest once it is found.
   */
  path(key: string, at: Vec3, t: number, ask: () => PathSearch): PathAcoustics
  /**
   * The way of a sound that is struck once and can wait a frame or two: `heard` is told it, at once where a sound near by
   * has just had one, else from a coming `frame`. `ask` makes the whole search.
   */
  soon(at: Vec3, t: number, ask: () => PathAcoustics, heard: (way: PathAcoustics) => void): void
  /** A new frame: the search under way goes on, or the sound that has waited longest is asked about; then those that wait. */
  frame(t: number): void
  /** Forgets every way: another probe, another world. */
  clear(): void
  readonly size: number
}

/** The kept ways of the sounds that go on. */
export function createKeptPaths(clock: () => number = () => performance.now()): KeptPaths {
  const kept = new Map<string, Kept>()
  let job: { of: Kept; search: PathSearch } | null = null, swept = 0
  let waiting: Waiting[] = [], found: Found[] = []
  const nearest = (at: Vec3, t: number, within: number) => {
    let best: Way | null = null
    for (const f of found) {
      if (t - f.t >= KEPT_S) continue
      const d = Math.abs(at[0] - f.at[0]) + Math.abs(at[1] - f.at[1]) + Math.abs(at[2] - f.at[2])
      if (d <= within) { best = f.way; within = d }
    }
    return best
  }
  const search = (at: Vec3, t: number, ask: () => PathAcoustics) => {
    const way = copy(ask())
    found.push({ at, t, way })
    return way
  }
  const begin = (k: Kept, t: number) => {
    // One search runs at a time: the one this ends is asked for again when its turn comes.
    if (job) job.of.asked = -Infinity
    const search = k.ask()
    k.x = k.at[0]; k.y = k.at[1]; k.z = k.at[2]; k.asked = t
    job = search.done ? null : { of: k, search }
    return search
  }
  return {
    path(key, at, t, ask) {
      let k = kept.get(key)
      if (k) { k.at = at; k.ask = ask; k.used = t }
      if (!k || Math.abs(at[0] - k.x) + Math.abs(at[1] - k.y) + Math.abs(at[2] - k.z) > JUMP) {
        const none = copy({ transmission: 1, occlusion: 0, diffraction: 0, cutoffHz: 20000, directTransmission: 1, apparentDir: [0, 0, -1] })
        k = { x: 0, y: 0, z: 0, asked: t, eased: t, used: t, at, ask, goal: none, now: none }
        kept.set(key, k)
        k.goal = copy(begin(k, t).path)
        k.now = copy(k.goal)
        return k.now
      }
      const a = 1 - Math.exp(-Math.max(0, t - k.eased) / EASE_S), { now, goal } = k
      k.eased = t
      now.transmission += (goal.transmission - now.transmission) * a
      now.occlusion += (goal.occlusion - now.occlusion) * a
      now.diffraction += (goal.diffraction - now.diffraction) * a
      now.cutoffHz += (goal.cutoffHz - now.cutoffHz) * a
      now.directTransmission += (goal.directTransmission - now.directTransmission) * a
      for (let i = 0; i < 3; i++) now.apparentDir[i] += (goal.apparentDir[i] - now.apparentDir[i]) * a
      return now
    },
    soon(at, t, ask, heard) {
      const way = nearest(at, t, NEAR)
      if (way) { heard(way); return }
      if (waiting.length >= WAITING) waiting.shift()
      waiting.push({ at, t, ask, heard })
    },
    frame(t) {
      found = found.filter((f) => t - f.t < KEPT_S)
      if (waiting.length) {
        const from = clock(), all = waiting
        waiting = []
        let searched = false
        for (const w of all) {
          if (t - w.t > STALE_S) continue
          let way = nearest(w.at, t, LATE.find(([s]) => t - w.t >= s)?.[1] ?? NEAR)
          if (!way && (!searched || clock() - from < SOON_MS)) { way = search(w.at, t, w.ask); searched = true }
          if (way) w.heard(way)
          else waiting.push(w)
        }
      }
      if (job) {
        job.search.step()
        if (job.search.done) { job.of.goal = copy(job.search.path); job = null }
      } else {
        let next: Kept | null = null
        for (const k of kept.values()) if (t - k.used < QUIET_S && t - k.asked >= KEPT_S && (!next || k.asked < next.asked)) next = k
        if (next) { const s = begin(next, t); if (s.done) next.goal = copy(s.path) }
      }
      if (t - swept < 1 && t >= swept) return
      swept = t
      for (const [key, k] of kept) if (t - k.used > FORGET_S) kept.delete(key)
    },
    clear() { kept.clear(); job = null; waiting = []; found = [] },
    get size() { return kept.size },
  }
}
