// Weapons in a shared world (#2447): what this person fires is told to the world, which breaks what it breaks for
// everyone, and where the shots of others land is drawn and heard here, and their laser. (That they fired, the flash, the
// streak and the bang, comes from the person who does it: friends-fire.ts.) A hole is only ever the world's, so there is
// never one that has to be taken back.
import type { Combat } from '../../../../../engine/page/worker-messages.ts'
import type { CombatSound } from '../../../../../engine/page/sound/combat.ts'
import type { Link } from '../../../../../engine/page/link.ts'
import type { Hit, Shot } from '../../../../../engine/page/fired.ts'
import type { CombatTools, RayHit } from '../../../../../engine/page/combat-api.ts'
import { BLADE, CUT, CUT_MOST, DENT, FIRE, LASER, LASER_FAR, PANE, ROUND, ROUND_FAR, TYRE, WAVE } from '../../../../../engine/rules/shots.mjs'

type P3 = readonly [number, number, number]
/** How heavy a round of each calibre lands. */
const WEIGHT: Record<number, 0 | 1 | 2> = { 0: 0, 1: 1, 2: 2, 5: 0, 6: 2 }
/** How far off a shot is still seen to land (cells), and how long a beam stays without word of it (ms). */
const DRAWN = 3500, BEAM_STAYS = 450

export interface SharedFireDeps {
  readonly far: Link
  readonly eye: () => readonly number[]
  readonly combat: () => CombatTools | null
  readonly ears: () => CombatSound | null | undefined
  /** What a line meets on this page, within so many cells. */
  readonly meets: (from: P3, way: P3, most: number) => RayHit | null
  readonly spark: (at: P3, count: number, dir: P3) => void
  readonly dust: (at: P3, normal: P3, material: RayHit['material'], weight: number) => void
  /** The mark a round leaves on what stands. */
  readonly mark: (at: P3, normal: P3, material: RayHit['material'], weight: number) => void
}

const along = (from: P3, way: P3, far: number): P3 => [from[0] + way[0] * far, from[1] + way[1] * far, from[2] + way[2] * far]
export function sharedFire(deps: SharedFireDeps) {
  const { far, eye, combat, ears } = deps
  const fire = (shot: Shot, hit?: Hit | null) => far.shots.fire(shot, hit)
  const round = (s: number[]) => {
    const [, calibre, x, y, z, dx, dy, dz, flown] = s, weight = WEIGHT[calibre] ?? 1
    const from: P3 = [x, y, z], way: P3 = [dx, dy, dz], end = along(from, way, flown), ear = eye()
    if (!flown || Math.hypot(end[0] - ear[0], end[1] - ear[1], end[2] - ear[2]) > DRAWN) return
    // (What it met, looked for only round where its own page saw it end: here a wall may be gone by now, or a car a step on.)
    const met = deps.meets(along(from, way, Math.max(0, flown - 10)), way, 20), out = met?.normal ?? [-dx, -dy + 0.3, -dz] as P3
    deps.spark(end, 6, out)
    deps.dust(end, out, met?.material, weight)
    if (met && !met.bodyId) deps.mark(met.pos, met.normal, met.material, weight)
    ears()?.bulletImpact(met?.material ?? 'steel', { at: end, dist: flown, caliber: weight })
  }
  far.onshots = ({ by, shots }) => {
    for (const s of shots as number[][]) {
      // (In the order and at the pace they were fired, not all at once as they were told.)
      if (s[0] === ROUND) setTimeout(() => round(s), s[9])
      else if (s[0] === LASER) {
        const from: P3 = [s[1], s[2], s[3]], way: P3 = [s[4], s[5], s[6]], end = along(from, way, deps.meets(from, way, LASER_FAR)?.dist ?? LASER_FAR)
        combat()?.addBeam?.(by, from, end, BEAM_STAYS)
      }
    }
  }
  return {
    /** A weapon's work, as a page alone tells its mover (mover.ts `Combat`), and whom a round hit (friends-hit.ts). */
    fight(c: Combat, flown = 0, hit: Hit | null = null) {
      switch (c.op) {
        case 'ballistics': return fire([ROUND, c.caliber, ...c.from, ...c.dir, Math.min(ROUND_FAR, flown), 0], hit)
        case 'shockwave': return fire([WAVE, ...c.at, c.radius, c.pressure, Math.round(c.shrapnel)])
        case 'beams': return fire([LASER, ...c.from, ...c.dir, c.dt])
        case 'carveCapsule': return fire([BLADE, c.body, ...c.a, ...c.b, c.radius])
      }
    },
    lit: (at: readonly number[]) => fire([FIRE, at[0], at[1], at[2]]),
    /** Cells a blade took out: their places, three numbers each. */
    cut(cells: Int32Array) { for (let i = 0; i < cells.length; i += CUT_MOST * 3) fire([CUT, ...cells.subarray(i, i + CUT_MOST * 3)]) },
    tyre: (thing: string, wheel: number) => fire([TYRE, thing, wheel]),
    dent: (thing: string, at: readonly number[], normal: readonly number[], speed: number, push: number) => fire([DENT, thing, at[0], at[1], at[2], normal[0], normal[1], normal[2], speed, push]),
    pane: (thing: string, hit: number | readonly number[]) => fire([PANE, thing, hit]),
  }
}
export type SharedFire = ReturnType<typeof sharedFire>
