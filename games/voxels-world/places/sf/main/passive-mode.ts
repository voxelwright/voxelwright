// Passive mode in a shared city (#2447): the switch (engine/page/passive.ts) is asked of the world, and whoever is
// passive is drawn as a ghost (ghost-look.ts), this page's own person too, with the car they drive.
import { towardGhost } from '../../../../../engine/page/ghost-look.ts'
import type { Link } from '../../../../../engine/page/link.ts'
import type { Living, Thing } from '../../../../../engine/page/living/types.ts'
import { passiveMode, passiveSwitch, setPassiveMode } from '../../../../../engine/page/passive.ts'
import type { People } from '../../../../../engine/page/people.ts'
import type { Here } from '../../../../../engine/page/presence.ts'
import { save } from '../../../../../engine/page/save.ts'

export function wirePassive(o: {
  far: Pick<Link, 'passive' | 'live'>
  others: { everyone(): readonly Here[] }
  folk: Pick<People, 'from' | 'ownGhost'>
  alive: Pick<Living, 'things' | 'driving'>
  say(line: string): void
}): void {
  const { far, folk, alive } = o
  const mine = passiveSwitch({ ask: (what) => far.passive(what), live: () => far.live, say: o.say, known: () => setPassiveMode(mine), prefs: save.prefs, now: () => performance.now() })
  const cars = new Map<string, number>(), shown = new Set<Thing>()
  let own = 0
  folk.ownGhost = () => own
  folk.from.unshift((_view, seconds) => {
    mine.step()
    own = towardGhost(own, mine.passive, seconds)
    cars.clear()
    for (const p of o.others.everyone()) if (p.riding !== undefined && p.drives && p.ghost > 0) cars.set(p.riding, p.ghost)
    const ride = alive.driving
    // (A car nobody drives any more is whole again at once: it can be hit.)
    for (const t of shown) if (t !== ride && !cars.has(t.ref ?? '')) { t.ghost = 0; shown.delete(t) }
    if (cars.size) for (const t of alive.things) { const g = t.ref === undefined ? undefined : cars.get(t.ref); if (g !== undefined && t !== ride) { t.ghost = g; shown.add(t) } }
    if (ride) { ride.ghost = own; shown.add(ride) }
    return []
  })
}
/** Whether a crash of the car they ride in is no harm to this page's person: they are passive, and another drives. */
export const sparedPassenger = (riding: unknown, driving: unknown): boolean => !!riding && !driving && !!passiveMode()?.passive
