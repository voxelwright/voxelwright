// The player with a pistol in hand on a flat road, for the checks of how it is carried and where it fires (#2962).
import { sampleClipPose, type CharacterAnimInstance } from '../../characters/character-anim.ts'
import { wearMotion } from '../../characters/motion-match.ts'
import { parseMotionSet } from '../../characters/motion-set.ts'
import { WEAPONS } from '../../combat/combat-tools.ts'
import type { Person } from '../../../engine/page/people.ts'
import { WEAPON_MESHES } from '../../../engine/page/weapon-mesh.ts'
import { file, player } from './cast.mjs'
import { course } from './course.mjs'

/** The player's body with their recordings: another one each time. */
export const worn = () => wearMotion(player!, parseMotionSet(file('sf/characters/player.mot')), sampleClipPose)
export const fitted = worn()
export const SPRINT = ['KeyW', 'ShiftLeft'], JOG = ['KeyW'], PISTOLS = ['sixSeven', 'deagle'] as const
export type Step = { inst: CharacterAnimInstance; p: Person; anchor: [number, number, number]; t: number }
type Course = { me: { weapon: unknown; weaponSpeed: number; packed?: boolean; flinch(way: number[]): void; push(speed: number[]): void }; step(keys: readonly string[]): Step }
/** The player over a flat road with a pistol; `fires` shoots `age` seconds ago. */
export function armed(tool: (typeof PISTOLS)[number] | 'mac10', fps = 60, asset = fitted) {
  const c = (course as unknown as (o: object) => Course)({ asset, fps })
  const fires = (age: number) => { c.me.weapon = { model: WEAPON_MESHES[tool], anim: { tool, ads: false, fireAge: age } } }
  fires(Infinity)
  c.me.weaponSpeed = WEAPONS[tool].maxMoveSpeed
  const run = (seconds: number, keys: readonly string[]) => { let s!: Step; for (let i = 0; i < Math.round(seconds * fps); i++) s = c.step(keys); return s }
  return { me: c.me, run, fires, step: (keys: readonly string[]) => c.step(keys) }
}
/** Where the gun is drawn. */
export const drawnHand = (p: Person) => p.handDrawn ?? p.handR!
