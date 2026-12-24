/**
 * How sound that goes on reaches the ear, kept between askings (#2590).
 *
 * A siren, a motor or a hum is placed every frame, and the way from it to the ear through walls and round corners is a
 * search among up to forty openings: 3 to 7 ms in a street of houses. Asked every frame for a siren that drives, it was
 * most of what made the slowest frames slow. An ear does not hear the way change sixty times a second. So each sound
 * that goes on keeps its own way and asks again eight times a second; one search runs at a time, a few openings a frame;
 * and what is heard goes to the new way smoothly.
 */
import type { PathAcoustics, PathSearch } from './acoustics.ts'

/** How long a way is kept (s), and how fast what is heard goes to a new one (s). */
export const KEPT_S = 0.125, EASE_S = 0.08
/** A sound that has gone this far (cells) since it was asked about is somewhere else: asked at once. */
const JUMP = 120
/** Sounds nobody has placed for this long (s) are not asked about, and later forgotten. */
const QUIET_S = 0.25, FORGET_S = 5

type Vec3 = readonly [number, number, number]
type Way = Omit<PathAcoustics, 'apparentDir'> & { apparentDir: [number, number, number] }
interface Kept { x: number; y: number; z: number; asked: number; eased: number; used: number; at: Vec3; ask: () => PathSearch; goal: Way; now: Way }

const copy = (p: PathAcoustics): Way => ({ ...p, apparentDir: [p.apparentDir[0], p.apparentDir[1], p.apparentDir[2]] })

export interface KeptPaths {
  /**
   * The way from a sound that goes on to the ear: `key` names the sound, `t` is the time (s), `ask` begins a search for
   * the way. A sound heard for the first time has what the straight line lets through, and the rest once it is found.
   */
  path(key: string, at: Vec3, t: number, ask: () => PathSearch): PathAcoustics
  /** A new frame: the search under way goes on, or the sound that has waited longest is asked about. */
  frame(t: number): void
  /** Forgets every way: another probe, another world. */
  clear(): void
  readonly size: number
}

/** The kept ways of the sounds that go on. */
export function createKeptPaths(): KeptPaths {
  const kept = new Map<string, Kept>()
  let job: { of: Kept; search: PathSearch } | null = null, swept = 0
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
    frame(t) {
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
    clear() { kept.clear(); job = null },
    get size() { return kept.size },
  }
}
