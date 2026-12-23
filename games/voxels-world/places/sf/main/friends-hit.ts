// Hitting another player in a shared city (#2447): what this page's weapons meet of the others, as it draws them, said to
// the world with the round and with when it was drawing them. The world decides (engine/rules/hits.mjs) and tells whoever
// was hit; here the mark of a hit is shown at once, as with anybody in the street. Whoever is passive, or down, shows none,
// and to whoever is passive, or behind their own shield, nobody does.
import type { Link } from '../../../../../engine/page/link.ts'
import type { Hit } from '../../../../../engine/page/fired.ts'
import type { Person } from '../../../../../engine/page/people.ts'
import type { Aimed } from '../../../../../engine/page/presence.ts'
import type { RayHit } from '../../../../../engine/page/combat-api.ts'
import { BONE } from '../../../../../engine/page/ragdoll-bridge.ts'
import { BLADE_FAR, BLADE_HIT, HURTS, LASER_HIT } from '../../../../../engine/rules/shots.mjs'

type P3 = readonly [number, number, number]
/** How near a line passes someone in a car, from their seat up to their head, and a blade somebody's middle (cells). */
const SEATED = 5, SITS = [2, 5, 8, 11], BLADE_WIDE = 5
/** How far under the seat the feet would be of somebody who stood with their head where a rider's is (cells). */
const SADDLE = 5
/** How high the shoulder is, and how far an arm with the blade reaches from it (cells). */
const SHOULDER = 13.6, ARM_AND_BLADE = 15
const HEAD = 0, BODY = 1, LIMB = 2
const LIMBS: ReadonlySet<number> = new Set([BONE.UpperArmL, BONE.ForearmL, BONE.UpperArmR, BONE.ForearmR, BONE.ThighL, BONE.ShinL, BONE.FootL, BONE.ThighR, BONE.ShinR, BONE.FootR])

/** Whether a player sits in something with a roof: a ray finds those by the car. On a scooter or a board the rider is there to be met. */
const roofed = (p: Aimed): boolean => p.riding !== undefined && p.person.inCar === true
/** Where a player's feet are, or would be under a rider's head. */
const feetOf = (p: Aimed): P3 => (p.riding === undefined ? p.at : [p.at[0], p.at[1] - SADDLE, p.at[2]])
/** Whom a ray may meet: everyone of the street, and every player who can be hit and has no roof over them. */
export function* shootable(street: Iterable<Person>, players: readonly Aimed[]): Generator<Person> {
  yield* street
  for (const p of players) if (!p.passive && !p.out && !roofed(p)) yield p.riding === undefined ? p.person : { ...p.person, at: feetOf(p) }
}

export interface FriendsHit {
  /** A round of this page's met `met`: the hit to send with it, or null. */
  round(calibre: number, from: P3, way: P3, met: RayHit | null): Hit | null
  /**
   * Who is seen in the car that the sight met: how far along it they are, as a place, or null. The gun is beside the eye,
   * a metre or two: aimed at where the sight meets the car's side, it shoots past whoever sits further in.
   */
  within(eye: P3, way: P3, met: RayHit): P3 | null
  /** The laser was on whatever `met` is for `dt` seconds. Whether that was a player. */
  laser(from: P3, way: P3, met: RayHit, dt: number): boolean
  /** The blade went from the hand to its tip. */
  blade(hand: P3, tip: P3): void
  /**
   * The blade is swung by whoever stands at `feet`, towards `to` at this moment of the swing (weapon-pose.ts): as far as an
   * arm and the blade reach. By the swing and not by the hand drawn, for a body with bones has no swing of its own: its arm hangs.
   */
  swing(feet: P3, to: P3): void
}

export function friendsHit({ far, aimed, thing, clear, harmless = () => false, mark, now }: {
  readonly far: Pick<Link, 'shots' | 'clock'>
  /** Everyone else, as they are drawn now (presence.ts). */
  readonly aimed: () => readonly Aimed[]
  /** The record's id of a living thing by its body here. */
  readonly thing: (body: number) => string | undefined
  /** Whether nothing of the world stands in a line that long. */
  readonly clear: (from: P3, way: P3, long: number) => boolean
  /** Whether this page's person hurts nobody now: passive, or behind their own shield. */
  readonly harmless?: () => boolean
  /** Shows the mark of a hit. */
  readonly mark: (weapon: 'round' | 'laser' | 'blade', head: boolean) => void
  readonly now: () => number
}): FriendsHit {
  const ways = new Map<string, number>()
  const hit = (who: Aimed, weapon: number, part: number, from: P3, way: P3, much = 0): Hit => {
    // (The world looks for them where they were when they are drawn: the moment of the picture that was aimed at, and not of
    // this one, or a fast car is a metre and a half further on for a slow page. By the world's own time, whatever the clock here says.)
    return [who.by, weapon, part, Math.round(far.clock() * 1000), Math.max(0, Math.round(who.seen)), ...from, ...way, much]
  }
  /** How far along the line whoever sits in a car was, the last time one was looked for. */
  let deep = 0
  /** Whoever `met` is: by the figure drawn, the nearest of that number, or whoever sits where the line goes through a car. */
  const whom = (from: P3, way: P3, met: RayHit): Aimed | null => {
    deep = 0
    let best: Aimed | null = null, least = Infinity
    if (harmless()) return null
    const seat = met.npcSeed === undefined && met.bodyId ? thing(met.bodyId) : undefined
    if (met.npcSeed === undefined && seat === undefined) return null
    for (const p of aimed()) {
      if (p.passive || p.out) continue
      if (seat !== undefined) {
        if (p.riding !== seat) continue
        for (const up of SITS) {
          const to = [p.at[0] - from[0], p.at[1] + up - from[1], p.at[2] - from[2]], s = to[0] * way[0] + to[1] * way[1] + to[2] * way[2]
          const off = Math.hypot(to[0] - way[0] * s, to[1] - way[1] * s, to[2] - way[2] * s)
          // (Two sit side by side: whoever it goes nearest to.)
          if (s > 0 && off < SEATED && off < least) { least = off; best = p; deep = s }
        }
      } else if (p.seed === met.npcSeed) {
        const at = feetOf(p), off = Math.hypot(at[0] - met.pos[0], at[1] + 9 - met.pos[1], at[2] - met.pos[2])
        if (off < least) { least = off; best = p }
      }
    }
    return best
  }
  const self: FriendsHit = {
    round(calibre, from, way, met) {
      const who = met && whom(from, way, met)
      if (!who || !Object.hasOwn(HURTS, calibre)) return null
      const part = met.npcBone === BONE.Head ? HEAD : met.npcBone !== undefined && LIMBS.has(met.npcBone) ? LIMB : BODY
      mark('round', part === HEAD)
      return hit(who, calibre, part, from, way)
    },
    within(eye, way, met) {
      return met.bodyId && whom(eye, way, met) && deep > met.dist ? [eye[0] + way[0] * deep, eye[1] + way[1] * deep, eye[2] + way[2] * deep] : null
    },
    laser(from, way, met, dt) {
      const who = whom(from, way, met)
      if (!who) return false
      mark('laser', false)
      far.shots.hit(hit(who, LASER_HIT, BODY, from, way, dt))
      return true
    },
    blade(hand, tip) {
      const to = [tip[0] - hand[0], tip[1] - hand[1], tip[2] - hand[2]], long = Math.hypot(...to)
      if (!(long > 1) || long > BLADE_FAR || harmless()) return
      const way: P3 = [to[0] / long, to[1] / long, to[2] / long], t = now()
      for (const p of aimed()) {
        if (p.passive || p.out || roofed(p) || t - (ways.get(p.by) ?? -Infinity) < HURTS[BLADE_HIT].every) continue
        const at = feetOf(p)
        // (Along the blade, a cell at a time: it is a dozen long.)
        for (let s = 0; s <= long; s++) {
          const y = hand[1] + way[1] * s - at[1]
          if (y < -2 || y > 20 || Math.hypot(hand[0] + way[0] * s - at[0], hand[2] + way[2] * s - at[2]) > BLADE_WIDE) continue
          // (What it has not cut through yet is between them.)
          if (!clear(hand, way, s)) break
          ways.set(p.by, t)
          mark('blade', false)
          far.shots.hit(hit(p, BLADE_HIT, BODY, hand, way))
          break
        }
      }
    },
    swing(feet, to) {
      const from: P3 = [feet[0], feet[1] + SHOULDER, feet[2]], d = [to[0] - from[0], to[1] - from[1], to[2] - from[2]], k = ARM_AND_BLADE / (Math.hypot(...d) || 1)
      self.blade(from, [from[0] + d[0] * k, from[1] + d[1] * k, from[2] + d[2] * k])
    },
  }
  return self
}
