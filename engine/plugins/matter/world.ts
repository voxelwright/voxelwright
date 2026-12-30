// What a material weighs, set by a rule (#264): the first of the core's tables to be data. `world.matter({of,
// weighs})` sets how heavy a cell of a material is against water, in this world, from now on; `weighs: null` puts
// back the engine's own. It changes what moves (how a falling wall lands, what a thrown thing does to what it hits),
// never where any cell of the world is. Set again in a new core when the core is swapped; a world started again has
// the engine's own until a rule sets it (a rule's `start` is where to do that).
import type { CoreExports } from '../../page/core-abi.d.ts'
import type { Does, World, WorldPlugin } from '../doors.ts'

const MATERIALS = ['air', 'earth', 'rock', 'grass', 'sand', 'water', 'asphalt', 'concrete', 'brick', 'plaster', 'wood', 'glass', 'steel', 'leaves', 'roofing', 'lamp']

/** What a material was set to weigh, and by which rule. */
export interface Weighed { weighs: number; rule: string | null }
/** What a version before this one hands on. An older one handed on the weight alone. */
export interface Handed { set?: [material: number, weighed: number | Weighed][] }
export interface MatterPlugin extends WorldPlugin {
  does: Does
  dropped(rule: string): void
  /** What is set now, as the core has it: for the check. */ weighs(of: string): number
}

/** The world's doors, with a core that has the table: the first thing below refuses one that has not. */
export interface Doors extends World<Handed> { core: () => CoreExports & Required<Pick<CoreExports, 'material_weighs'>> }

export default ({ core, was }: Doors): MatterPlugin => {
  if (typeof core().material_weighs !== 'function') throw new Error('this build of the core has no material_weighs: build it again (npm run core) and have the game take it (POST /core/look)')
  /** What has been set, by material: { weighs, rule } so it can be reset when its rule is dropped, set again in another core, and handed to the next version. */
  const set = new Map<number, Weighed>((was?.set ?? []).map(([m, v]) => [m, typeof v === 'number' ? { weighs: v, rule: null } : v]))
  const put = () => { for (const [m, v] of set) core().material_weighs(m, v.weighs) }
  put()
  return {
    does: {
      matter(rule, w, now, wrong) {
        // What is not the name of a material is not found.
        const m = MATERIALS.indexOf(w.of as string)
        if (m < 1) return wrong(`what matter is of is one of ${MATERIALS.slice(1).join(', ')}`)
        if (w.weighs === null) { set.delete(m); core().material_weighs(m, 0); return }
        // A number once `isFinite` has passed it: nothing else is compared, kept or given to the core.
        if (!Number.isFinite(w.weighs) || (w.weighs as number) < 0.05 || (w.weighs as number) > 50) return wrong('what it weighs is a number against water (1): 0.05 to 50, or null for the engine\'s own')
        set.set(m, { weighs: w.weighs as number, rule: rule.id })
        core().material_weighs(m, w.weighs as number)
      },
    },
    dropped(ruleId) {
      for (const [m, v] of [...set]) if (v.rule === ruleId) { set.delete(m); core().material_weighs(m, 0) }
    },
    state: () => ({ set: [...set] }),
    recored: put,
    weighs: (of) => core().material_weighs(MATERIALS.indexOf(of), set.get(MATERIALS.indexOf(of))?.weighs ?? 0),
  }
}
