// Passive mode in a shared city (#2447): the switch (engine/page/passive.ts) is asked of the world, and whoever is
// passive is drawn as a ghost (ghost-look.ts), this page's own person too, with the car they drive.
import { towardGhost } from '../../../../../engine/page/ghost-look.ts'
import type { Link } from '../../../../../engine/page/link.ts'
import type { Living, Thing } from '../../../../../engine/page/living/types.ts'
import { passiveMode, passiveSwitch, setPassiveMode } from '../../../../../engine/page/passive.ts'
import { COASTS } from '../../../../../engine/rules/passive.mjs'
import type { People } from '../../../../../engine/page/people.ts'
import type { Ghostly } from '../../../../../engine/page/presence.ts'
import { save } from '../../../../../engine/page/save.ts'

/** A car nobody drives any more is its last driver's while it goes faster than this (cells a second), and until it has not for so long (ms): rules/harm.mjs `cover`. */
const ROLLS = 2, STOPS = 500
/** What this adds to the people of a frame: nobody. */
const NOBODY: ReturnType<People['from'][number]> = []

export function wirePassive(o: {
  far: Pick<Link, 'passive' | 'live' | 'onpassive'>
  others: { ghosts(out: Ghostly[]): void; driven(ref: string): boolean }
  folk: Pick<People, 'from' | 'ownGhost'>
  alive: Pick<Living, 'things' | 'driving'>
  say(line: string): void
  prefs?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
  now?(): number
}): void {
  const { far, folk, alive, others } = o, now = o.now ?? (() => performance.now())
  const mine = passiveSwitch({ ask: (what) => far.passive(what), live: () => far.live, say: o.say, known: () => setPassiveMode(mine), prefs: o.prefs ?? save.prefs, now })
  far.onpassive = (is) => mine.told(is)
  /** Everybody else who is passive or looks it, and by the thing they drive. */
  const them: Ghostly[] = [], cars = new Map<string, Ghostly>()
  /** The cars that are not as they were: whose passive mode they have (this page's own person: null), when each last moved, and when they last drove it. */
  const kept = new Map<Thing, { by: string | null; at: number; drove: number }>()
  let own = 0, last = now()
  folk.ownGhost = () => own
  folk.from.unshift(() => {
    const t = now(), dt = Math.min(0.1, (t - last) / 1000)
    last = t
    mine.step()
    own = towardGhost(own, mine.passive, dt)
    others.ghosts(them)
    if (!them.length && !own && !mine.passive && !kept.size) return NOBODY
    cars.clear()
    for (const p of them) if (p.drives !== undefined) cars.set(p.drives, p)
    const ride = alive.driving
    for (const car of alive.things) {
      const driver = car === ride ? null : cars.get(car.ref ?? ''), was = kept.get(car), taken = car.ref !== undefined && others.driven(car.ref)
      // Whose it is now, or whose it still is: jumped out of, it goes on as it was until it stops or somebody has it.
      const by = driver ? driver.by : car === ride ? (own || mine.passive ? null : undefined) : was && !taken && t - was.at < STOPS && t - was.drove < COASTS ? was.by : undefined
      const is = by === undefined ? undefined : by === null ? { passive: mine.passive, ghost: own } : driver ?? them.find((p) => p.by === by)
      if (is && by !== undefined) {
        const drives = car === ride || !!driver, at = drives || Math.abs(car.state?.speed ?? 0) > ROLLS ? t : was!.at, drove = drives ? t : was!.drove
        if (was) { was.by = by; was.at = at; was.drove = drove } else kept.set(car, { by, at, drove })
      }
      else if (was) kept.delete(car)
      if (is || was) car.ghost = is?.ghost ?? 0
      // (Their own car is hurt by whoever sits in it, as before.)
      car.spared = car !== ride && ((is?.passive ?? false) || (mine.passive && taken))
    }
    for (const car of kept.keys()) if (!car.alive) kept.delete(car)
    return NOBODY
  })
}
/** Whether a crash is no harm to this page's person: they are passive, and another drove what they rode in. */
export const sparedPassenger = (driven: boolean): boolean => driven && !!passiveMode()?.passive
