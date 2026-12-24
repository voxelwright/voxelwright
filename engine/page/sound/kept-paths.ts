/**
 * How sound that goes on reaches the ear, kept between askings (#2590).
 *
 * A siren, a motor or a hum is placed every frame, and the way from it to the ear through walls and round corners is a
 * search among up to forty openings: about a millisecond in a street. Asked every frame for a siren that drives, it took
 * a tenth of the frame. An ear does not hear the way change sixty times a second. So each sound that goes on keeps its
 * own way, asks again eight times a second, only one of them in a frame, and what it hears goes to the new way smoothly.
 */
import type { PathAcoustics } from './acoustics.ts'

/** How long a way is kept (s), and how fast what is heard goes to a new one (s). */
export const KEPT_S = 0.125, EASE_S = 0.08
/** A sound that has gone this far (cells) since it was asked about is somewhere else: asked at once. */
const JUMP = 120
/** Sounds nobody has placed for this long (s) are forgotten. */
const FORGET_S = 5

type Vec3 = readonly [number, number, number]
type Way = Omit<PathAcoustics, 'apparentDir'> & { apparentDir: [number, number, number] }
interface Kept { x: number; y: number; z: number; asked: number; eased: number; used: number; goal: Way; now: Way }

const copy = (p: PathAcoustics): Way => ({ ...p, apparentDir: [p.apparentDir[0], p.apparentDir[1], p.apparentDir[2]] })

export interface KeptPaths {
  /** The way from a sound that goes on to the ear: `key` names the sound, `t` is the time (s), `ask` searches for the way. */
  path(key: string, at: Vec3, t: number, ask: () => PathAcoustics): PathAcoustics
  /** A new frame: one more way may be asked again. */
  frame(t: number): void
  /** Forgets every way: another probe, another world. */
  clear(): void
  readonly size: number
}

/** The kept ways of the sounds that go on. */
export function createKeptPaths(): KeptPaths {
  const kept = new Map<string, Kept>()
  let spent = false, swept = 0
  return {
    path(key, at, t, ask) {
      let k = kept.get(key)
      if (!k || Math.abs(at[0] - k.x) + Math.abs(at[1] - k.y) + Math.abs(at[2] - k.z) > JUMP) {
        const first = copy(ask())
        spent = true
        k = { x: at[0], y: at[1], z: at[2], asked: t, eased: t, used: t, goal: first, now: copy(first) }
        kept.set(key, k)
        return k.now
      }
      k.used = t
      if (!spent && t - k.asked >= KEPT_S) {
        spent = true
        k.goal = copy(ask())
        k.x = at[0]; k.y = at[1]; k.z = at[2]; k.asked = t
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
      spent = false
      if (t - swept < 1 && t >= swept) return
      swept = t
      for (const [key, k] of kept) if (t - k.used > FORGET_S) kept.delete(key)
    },
    clear() { kept.clear(); spent = false },
    get size() { return kept.size },
  }
}
