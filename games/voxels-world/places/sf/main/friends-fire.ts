// The weapons of the others in a shared city as this page sees and hears them (#2447): the flash at their barrel, the
// round on its way along their aim, and the sound from where they stand. (Where it lands is combat-shared.ts's.) What they did comes
// from presence.ts (figure-told.ts `Deed`), at the moment they are drawn doing it. Only to be seen and heard: nothing
// is broken and nobody is hurt by it.
import type { CombatTools, RayHit } from '../../../../../engine/page/combat-api.ts'
import type { Deed } from '../../../../../engine/page/figure-told.ts'
import type { CombatSound, FirearmId } from '../../../../../engine/page/sound/combat.ts'

type V3 = [number, number, number]
/** The sound of each weapon that fires rounds. */
const SOUNDS: Partial<Record<Deed['tool'], FirearmId>> = { sixSeven: 'sixSeven', deagle: 'deagle', mac10: 'mac10', ak47: 'ak47', awp: 'awp', rifle: 'ak47' }
/** How far a round is followed, cells, and how fast it and a rocket go, cells a second. */
const REACH = 3000, ROUND = 7600, ROCKET = 650

export function friendsFire(deps: {
  readonly smoke: () => { glint(at: V3, size: number): void }
  readonly combat: () => Pick<CombatTools, 'addTracer'> | null
  readonly ears: () => { readonly combat: Pick<CombatSound, 'gunshot' | 'reload' | 'rocketLaunch'> } | null
  /** What a shot of theirs meets: `seed` is the shooter's own figure, which it does not. */
  readonly trace: (from: V3, way: V3, reach: number, seed: number) => RayHit | null
}): (deed: Deed, seed: number) => void {
  return (deed, seed) => {
    const { at, way, tool } = deed, ears = deps.ears()?.combat, sound = SOUNDS[tool]
    if (deed.kind === 'reload') { if (sound) ears?.reload({ at, weapon: sound }); return }
    if (deed.kind !== 'shot') return
    const rocket = tool === 'rocket'
    if (!rocket && !sound) return
    const hit = deps.trace(at, way, REACH, seed), far = hit ? hit.dist : REACH
    const to: V3 = [at[0] + way[0] * far, at[1] + way[1] * far, at[2] + way[2] * far]
    deps.smoke().glint(at, rocket ? 4 : 1.4)
    deps.combat()?.addTracer(at, to, { speed: rocket ? ROCKET : ROUND })
    if (rocket) { ears?.rocketLaunch({ at, force: 0.8 }); return }
    ears?.gunshot(sound!, { at, force: 0.8, crack: true, shell: false })
  }
}
