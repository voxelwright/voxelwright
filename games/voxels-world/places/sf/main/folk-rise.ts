// Getting up off the road (#1405). Whoever a car, a shot or a blast knocked down lies there as their ragdoll does, for a
// car to run into again, until they have been still for a moment. Then, if they can stand, and where no car is or is
// about to be, the ragdoll is let go and the recorded rise takes over from where they lie (`character-rise.ts`), as it
// does for the player (`car-bailout.ts`). The street holds their way for them meanwhile (`StreetOptions.lying`). If what they
// lie or stand on goes as they do, they are a ragdoll again, and fall.
import type { RagdollLiveController } from '../../../../../engine/page/ragdoll-live.ts'
import type { Person } from '../../../../../engine/page/people.ts'
import type { Tumble } from '../../../../../engine/page/person.ts'
import { BONE, RAGDOLL_MODE, type RagdollRenderPose } from '../../../../../engine/page/ragdoll-bridge.ts'
import { placeRise, riseAt, riseBorne, riseFrame, riseSeconds, type RisePlace } from '../../../../../kits/characters/character-rise.ts'
import type { LimpEntry } from './combat-spells.ts'

type Vec = readonly [number, number, number]

/** How long someone lies still before they get up (seconds): no two who were struck together rise as one. */
const LIES_LEAST = 0.9, LIES_MORE = 1.2
/** Their hips moved this far (cells) from where they were so long ago (seconds) have not lain still. A limp body may creep
 * down a hill for ten seconds, slower than that. */
const STIRS = 1, STIRS_IN = 0.2
/** With the hips, the chest and the head this near the ground they lie on it (cells), and not on a car. */
const LIES_LOW = 6
/** With their hips higher than this over the ground they fall, or hang from an edge by their hands (cells), and wait for neither. */
const HANGS = 14
/** The room someone needs among cars to stand up (cells), and how far ahead a car that rolls is looked at (seconds). */
export const ROOM = 4
const LOOKS_AHEAD = 2
/** With nowhere clear of cars to stand, they get up where they are after this long (seconds). */
const WAITS_MOST = 12
/** How hard someone left lying on a car rolls off it (kg cells a second), and up with it (of that), and how long they lie there first (seconds). */
const ROLLS_OFF = 2600, ROLLS_UP = 0.25, LIES_ON_CAR = 0.8
/** This near a car with their hips, chest or head off the ground they lean on it (cells). */
const LEANS = 3
/** Whoever only leans on it, or cannot get clear of it, gets up where they are after so many tries. */
const ROLLS_MOST = 5
/** Whoever fell as they got up is drawn getting up until the core has told how they fall, and no longer than this (seconds). */
export const FALL_TOLD = 1
/** Further than this (cells, about from their hips to their feet) they do not crawl as they get up. They roll there first. */
const CRAWLS_MOST = 7

export interface FolkRiseDeps {
  /** Who is limp, by seed: from being struck until they are on their feet again. Whoever is `ko` stays down. */
  readonly limp: Map<number, LimpEntry>
  readonly ragdolls: () => Pick<RagdollLiveController, 'poseFor' | 'isKnockedOut' | 'release' | 'nudge'>
  /** The world's own seconds: slowed or held, they get up with it. */
  readonly now: () => number
  /** The top of what is under a place, and whether someone has room in the world to stand there, or (`lying`) to crawl. */
  readonly ground: (x: number, y: number, z: number) => number
  readonly clear: (at: Vec, lying?: boolean) => boolean
  /** Whether a car stands there or will have rolled there within so many seconds (`Street.carAt`). */
  readonly carAt: (x: number, y: number, z: number, radius: number, seconds: number) => boolean
  /** What they lay or stood on is gone as they got up: a ragdoll of them, limp, from how they are drawn. */
  readonly falls?: (seed: number) => void
}

export interface FolkRise {
  /** A frame: whoever has lain long enough gets up, and whoever is up is nobody's ragdoll any more. */
  step(): void
  /** How somebody getting up is drawn, or null. */
  drawn(seed: number): Tumble | null
  /** Where somebody is who is down or getting up, for the street (`StreetOptions.lying`). */
  lying(seed: number): { readonly at: Vec; readonly yaw?: number } | null
  rises(seed: number): boolean
  /** Struck again as they got up. */
  stop(seed: number): void
}

interface Down { at: Vec; seen: number; since: number; rolls: number; rise: RisePlace | null; rose: number; last: RagdollRenderPose; borne?: (u: number) => boolean; fell?: number }

/** Somebody of the street, or anyone else's, as they are drawn while they get up. */
export function gettingUp(p: Person, tumble: Tumble): Person {
  const lies = 'limbs' in tumble ? tumble : undefined, gets = 'limbs' in tumble ? undefined : tumble
  return {
    ...p, at: lies?.feetPos ?? gets!.at, yaw: tumble.yaw, frame: tumble.frame, ragdollPose: lies, gettingUp: gets,
    walking: 0, running: 0, pace: 0, down: 0, flinch: 0, glance: 0, reading: 0, filming: 0,
    struck: undefined, move: undefined, was: undefined, says: undefined, carEntry: undefined, inCar: undefined,
  }
}

const chance = (seed: number) => { const x = Math.sin(seed * 12.9898) * 43758.5453; return x - Math.floor(x) }

export function createFolkRise(deps: FolkRiseDeps): FolkRise {
  const down = new Map<number, Down>()

  const step = () => {
    const t = deps.now(), dolls = deps.ragdolls()
    for (const seed of down.keys()) if (!deps.limp.has(seed)) down.delete(seed)
    for (const [seed, { ko }] of deps.limp) {
      const d = down.get(seed)
      if (d?.fell !== undefined) {
        if (dolls.poseFor(seed)) down.delete(seed)
        // (The core never told of a fall: they stand, and nothing of it is left to come later.)
        else if (t - d.fell > FALL_TOLD || t < d.fell) { down.delete(seed); deps.limp.delete(seed); dolls.release(seed) }
        continue
      }
      if (d?.rise) {
        const u = (t - d.rose) / riseSeconds(d.rise)
        if (u >= 1 || u < 0) { down.delete(seed); deps.limp.delete(seed) }
        else if (deps.falls && d.borne && !d.borne(u)) {
          deps.falls(seed)
          if (deps.limp.has(seed)) down.set(seed, { ...d, fell: t })
        }
        continue
      }
      const pose = dolls.poseFor(seed)
      if (!pose || pose.mode !== RAGDOLL_MODE.FullRagdoll || pose.missingLimbs || ko || dolls.isKnockedOut(seed)) { down.delete(seed); continue }
      const [x, y, z] = pose.pelvisPos
      // (At rest the core says no more about them: the pose is then the same one.)
      const moved = d ? Math.hypot(x - d.at[0], y - d.at[1], z - d.at[2]) > STIRS : true
      if (!d || t < d.since || moved) {
        down.set(seed, { at: [x, y, z], seen: t, since: t, rolls: d?.rolls ?? 0, rise: null, rose: 0, last: pose })
        continue
      }
      // (Where they were is never longer ago than this: a car that shoves them after a second of rest has moved them.)
      if (t - d.seen >= STIRS_IN) { d.at = [x, y, z]; d.seen = t }
      d.last = pose
      const still = t - d.since, high = y - deps.ground(x, y + 4, z)
      // On a car that has stopped, or against it: off it the short way. Getting up from there, they came up through its bonnet.
      if (d.rolls < ROLLS_MOST && [pose.pelvisPos, pose.limbs[BONE.Chest]?.com, pose.limbs[BONE.Head]?.com].some((at) => {
        const g = at ? deps.ground(at[0], at[1] + 4, at[2]) : 0
        return at && at[1] - g > LIES_LOW && deps.carAt(at[0], g, at[2], LEANS, 0)
      })) {
        if (still < LIES_ON_CAR) continue
        roll(seed, d, offCar(x, deps.ground(x, y + 4, z), z, d.rolls))
        continue
      }
      // (On a car's roof they lie higher than that, so only now.)
      if (high > HANGS) { d.since = t; continue }
      // Over a fence, or on somebody: off that any way.
      if (high > LIES_LOW && d.rolls < ROLLS_MOST) {
        const way = 2 * Math.PI * chance(seed + d.rolls)
        if (still >= LIES_ON_CAR) roll(seed, d, [Math.cos(way), Math.sin(way)])
        continue
      }
      if (still < LIES_LEAST + LIES_MORE * chance(seed)) continue
      const clear = (at: Vec, lying = false) => deps.clear(at, lying) && (lying || !deps.carAt(at[0], at[1], at[2], ROOM, LOOKS_AHEAD))
      const place = placeRise(pose, deps.ground, clear)
      if (!clear(place.at) && still < WAITS_MOST) continue
      const dx = place.at[0] - place.from[0], dz = place.at[2] - place.from[2], off = Math.hypot(dx, dz)
      if (off > CRAWLS_MOST && d.rolls < ROLLS_MOST) {
        roll(seed, d, [dx / off, dz / off])
        continue
      }
      d.rise = place; d.rose = t; d.borne = riseBorne(place, deps.ground)
      dolls.release(seed)
    }
  }

  const roll = (seed: number, d: Down, [dx, dz]: readonly [number, number]) => {
    deps.ragdolls().nudge(seed, [dx * ROLLS_OFF, ROLLS_OFF * ROLLS_UP, dz * ROLLS_OFF])
    d.rolls++; d.since = deps.now()
  }
  /** Their rise. (Nobody is limp any more once the world was reset or its worker lost, and then nobody gets up either.) */
  const riseOf = (seed: number) => deps.limp.has(seed) ? down.get(seed)?.rise ?? null : null
  /** The shortest way off a car from here, or with a try behind them one of the next shortest. */
  const offCar = (x: number, y: number, z: number, tries: number): readonly [number, number] => {
    const ways = Array.from({ length: 16 }, (_, k) => {
      const dx = Math.cos(k * Math.PI / 8), dz = Math.sin(k * Math.PI / 8)
      let far = 1
      while (far < 40 && deps.carAt(x + dx * far, y, z + dz * far, LEANS, 0)) far += 1
      return { far, dx, dz }
    }).sort((a, b) => a.far - b.far)
    const { dx, dz } = ways[tries * 3 % ways.length]
    return [dx, dz]
  }

  return {
    step,
    drawn(seed) {
      const d = down.get(seed)
      if (!d?.rise || !riseOf(seed)) return null
      const t = deps.now() - d.rose, seconds = riseSeconds(d.rise)
      // The ragdoll's last pose, told once more from where the rise stands, so that nothing moves as one takes over from the other.
      if (t <= 0) return { ...d.last, feetPos: [...d.rise.from], yaw: d.rise.yaw, frame: d.rise.frame }
      return { on: d.rise.on, at: riseAt(d.rise, t / seconds), yaw: d.rise.yaw, frame: riseFrame(d.rise.frame, t / seconds), lie: d.rise.frame, t, duration: seconds }
    },
    lying(seed) {
      const entry = deps.limp.get(seed)
      if (!entry) return null
      const rise = riseOf(seed)
      if (rise) return rise
      const pose = deps.ragdolls().poseFor(seed)
      return pose ? { at: pose.pelvisPos, yaw: pose.yaw } : { at: entry.at }
    },
    rises: (seed) => Boolean(riseOf(seed)),
    stop: (seed) => { down.delete(seed) },
  }
}
