// What the world's process does with what a page's weapons fired (#2447, rules/shots.ts): the same calls of the same
// core a page alone makes (page/mover.ts `fight`), so a hole here is the hole there, once, for everyone. A shot is
// moved on by the steps after it, which tell what it broke as they tell of everything else.
import { BLADE, CUT, DENT, FIRE, FIRE_WIDE, LASER, LASER_POWER, lineOf, PANE, ROUND, TYRE, triples, WAVE } from './shots.ts'
import type { Pane, Shot } from './shots.ts'
import type { Alive, CoreNow, Living, Vec3 } from './records.ts'

/** A dent a round or a knock puts in a car: where in the world, the way the face looks, how fast and how hard. */
export interface DentHit { at: Vec3; normal: Vec3; speed: number; push: number }
/** What the world's process gives `shooting`. */
export interface ShootingOptions {
  core: CoreNow
  look: (from: Vec3, way: Vec3) => { at: number[] | null; far: number }
  carved: (rows: number[][], at: Vec3) => void
  told: (words: number) => void
  alive: Alive
  dent: (id: string, a: Living, hit: DentHit) => void
  pane: (id: string, a: Living, hit: Pane) => boolean
  heard: (at: number[], radius: number) => void
  may?: (by: string | null, shot: Shot) => boolean
  hit?: (by: string | null, id: string) => void
}

/** How long a round or a wave may still be on its way (ms): the world is stepped at least as long. */
export const IN_FLIGHT = 1500
/** How far short of someone else's work a line must have met something, to be let go on (cells): a round goes through a thin wall. */
const SHORT = 8

/**
 * `core()`: the world's core. `look(from, way)`: the first solid cell along a line ({far}, `at` null for none).
 * `carved(rows)`: cells taken out, [x0, x1, y, z, 0] each. `told(n)`: what the core's last call wrote is said.
 * `alive`: the living things by their record's id. `dent(id, a, hit)`, `pane(id, a, hit)`: a car's damage, kept and said (a pane: whether it was one).
 * `heard(at, radius)`: a shot was fired there. `may(by, shot)`: whether it is to be done at all, and `hit(by, id)`: it has
 * hurt that living thing (rules/harm.ts).
 */
export function shooting({ core, look, carved, told, alive, dent, pane, heard, may = () => true, hit = () => {} }: ShootingOptions) {
  const car = (id: string) => { const a = alive.get(id); return a?.body && a.controls.scheme === 'drive' ? a : null }
  /** Which living things the core's last call, of so many words, cut or broke. */
  const hurt = (n: number) => {
    const c = core(), words = new Uint32Array(c.memory.buffer, c.bodies_words(), n), bodies = new Set<number>(), out: string[] = []
    // (6: a body broke; 16: a car's skin cut, the piece and what it is of.)
    for (let i = 0; i < words.length; i += 2 + words[i + 1]) if (words[i] === 6) bodies.add(words[i + 2]); else if (words[i] === 16) bodies.add(words[i + 3])
    if (bodies.size) for (const [id, a] of alive) if (bodies.has(a.body)) out.push(id)
    return out
  }
  /** `shots` as `shotsTold` lets them through; `guard`: for a line that would meet what someone else built, how far off that is, by its place in the list. */
  return (shots: readonly Shot[], guard: Partial<Record<number, number>> = {}, by: string | null = null) => {
    const c = core()
    let bang = null as [at: number[], radius: number] | null
    shots.forEach((s, i) => {
      const line = lineOf(s)
      if (line && guard[i] !== undefined) { const met = look(line.from, line.way); if (!met.at || met.far > guard[i] - SHORT) return }
      if (!may(by, s)) return
      switch (s[0]) {
        case ROUND: c.ballistics_fire(s[1], s[2], s[3], s[4], s[5], s[6], s[7]); bang ??= [[s[2], s[3], s[4]], s[1] === 2 || s[1] === 6 ? 28 : s[1] === 1 ? 22 : 18]; break
        case WAVE: c.shockwave_blast(s[1], s[2], s[3], s[4], s[5], s[6]); break
        case LASER: c.beams_fire(s[1], s[2], s[3], s[4], s[5], s[6], LASER_POWER, s[7]); { const n = c.bodies_said(); for (const id of hurt(n)) hit(by, id); told(n) } bang ??= [[s[1], s[2], s[3]], 16]; break
        case FIRE: c.bodies_ignite(Math.round(s[1]), Math.round(s[2]), Math.round(s[3]), FIRE_WIDE); told(c.bodies_flush ? c.bodies_flush() : c.bodies_advance(0)); break
        case TYRE: { const a = car(s[1]); if (a && s[2] < a.controls.motor.feet.length && c.living_puncture_tire?.(a.body, s[2])) hit(by, s[1]); break }
        case DENT: { const a = car(s[1]), at = (a?.pose ?? a?.born)?.at; if (at && Math.hypot(s[2] - at[0], s[3] - at[1], s[4] - at[2]) <= Math.hypot(...a!.size) / 2 + 24) { dent(s[1], a!, { at: [s[2], s[3], s[4]], normal: [s[5], s[6], s[7]], speed: s[8], push: s[9] }); hit(by, s[1]) } break }
        case PANE: { const a = car(s[1]); if (a && pane(s[1], a, s[2])) hit(by, s[1]); break }
        case CUT: { const rows = triples(s).filter(([x, y, z]) => c.world_kind(x, y, z)).map(([x, y, z]) => [x, x + 1, y, z, 0]); if (rows.length) carved(rows, [s[1], s[2], s[3]]); break }
        case BLADE: { const n = c.bodies_carve_capsule(s[1], s[2], s[3], s[4], s[5], s[6], s[7], s[8]); if (n) for (const [id, a] of alive) if (a.body === s[1]) hit(by, id); told(n); break }
      }
    })
    if (bang) heard(...bang)
  }
}
