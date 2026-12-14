// What the game remembers of where a player was (#709): the owner of the save's `place`, `car` and `visit` records
// (save.ts). main.ts gives it what it reads each frame; it writes a record only when something moved, and at most
// every `everyMs`, so a player standing still writes nothing.
//
// Nothing is written while something holds it (`hold`): a shared world, a scenario, the landing's first view, the
// intro (#712) and the arrival (#711), each by its own reason, so one lifting its hold does not lift another's.
import type { CarKind, Pinned, Pose, Save } from './save.ts'

/** How far the player must move on foot before the place is written again (cells, 10 cm). */
export const MOVED = 10
/** How far a left car must roll before it is written again (cells). */
export const ROLLED = 5
/** How much the facing must turn before the place is written again (radians). */
export const TURNED = 0.2
/** A visit is counted when the last one ended this long ago (ms). */
export const VISIT_GAP = 30 * 60_000

export interface RememberOptions<T> {
  save: Save
  /** The realm and release the world is drawn from. */
  pinned(): Pinned
  /** The player's feet while on foot (not riding, not flying as an eye), else null. */
  feet(): Pose | null
  /** What the player drives now and what it is, else null. */
  riding(): { thing: T; car: CarKind } | null
  /** Where a car is (its middle, cells) and its facing, or null once it is gone. */
  where(thing: T): Pose | null
  now?: () => number
  /** How often the player is looked at (ms). */
  everyMs?: number
}

export interface Remember {
  /** Each frame: cheap until `everyMs` has passed. */
  tick(): void
  /** Stops (or, with false, lets go of) writing for one reason: 'shared', 'scenario', 'first', 'intro', 'arrival'. */
  hold(reason: string, on: boolean): void
  /** Why nothing is written now, or an empty list. */
  readonly held: readonly string[]
  /** Counts this page load as a visit (once a page load). */
  visit(): void
}

const far = (a: Pose, b: Pose, d: number) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) > d
const turned = (a: Pose, b: Pose) => Math.abs(Math.atan2(Math.sin(a.yaw - b.yaw), Math.cos(a.yaw - b.yaw))) > TURNED
const sound = (p: Pose | null): p is Pose => !!p && Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z) && Number.isFinite(p.yaw)

export function remember<T>(o: RememberOptions<T>): Remember {
  const now = o.now ?? Date.now
  const everyMs = o.everyMs ?? 1000
  const holds = new Set<string>()
  let next = 0
  /** What was written last, to write again only on a change. */
  let place: Pose | null = o.save.get('place')
  /** The car driven last in this page: it is followed after the player gets out, until it is gone. */
  let last: { thing: T; car: CarKind; pose: Pose } | null = null
  let visitAt = 0

  const writeCar = (car: CarKind, pose: Pose) => {
    o.save.set('car', { car, pose: { x: pose.x, y: pose.y, z: pose.z, yaw: pose.yaw }, left: now(), ...o.pinned() })
  }

  return {
    get held() { return [...holds] },
    hold(reason, on) {
      if (on) holds.add(reason)
      // A checkpoint may flush immediately after releasing the last hold.
      else if (holds.delete(reason) && !holds.size) next = 0
    },
    visit() {
      const t = now(), v = o.save.get('visit')
      o.save.set('visit', v ? { first: v.first, last: t, count: v.count + (t - v.last > VISIT_GAP ? 1 : 0) } : { first: t, last: t, count: 1 })
      visitAt = t
    },
    tick() {
      const t = now()
      if (t < next) return
      next = t + everyMs
      if (holds.size) { last = null; return }
      // Last seen: once a minute while the page is open.
      if (visitAt && t - visitAt > 60_000) { const v = o.save.get('visit'); if (v) o.save.set('visit', { ...v, last: t }); visitAt = t }
      const r = o.riding()
      if (r) {
        const pose = o.where(r.thing)
        if (!sound(pose)) return
        if (!last || last.thing !== r.thing || far(pose, last.pose, ROLLED)) { writeCar(r.car, pose); last = { thing: r.thing, car: r.car, pose } }
        return
      }
      // Out of the car: it is followed while it rolls to a stop, and the record says where it came to rest.
      if (last) {
        const pose = o.where(last.thing)
        if (!sound(pose)) last = null
        else if (far(pose, last.pose, ROLLED)) { writeCar(last.car, pose); last.pose = pose }
      }
      const f = o.feet()
      if (!sound(f)) return
      if (!place || far(f, place, MOVED) || turned(f, place)) {
        place = { x: f.x, y: f.y, z: f.z, yaw: f.yaw }
        o.save.set('place', { ...place, ...o.pinned() })
      }
    },
  }
}

/** Forgets where the player was and what they drove (the settings' "Reset saved place & car"). */
export function forgetPlace(save: Save): void {
  save.clear('place')
  save.clear('car')
  save.flush()
}

/** The address that plays the intro now, from the page's own (the settings' "Play the intro"): where the player was
 * (`at`, `look`) is dropped, as the intro sets its own start on the bridge. */
export function introAddress(href: string): string {
  const u = new URL(href)
  for (const k of ['at', 'look', 'garages', 'first', 'arrival', 'delivery', 'from', 'handover', 'police', 'route']) u.searchParams.delete(k)
  u.searchParams.set('intro', '1')
  return u.toString()
}

/** Marks the intro unseen (the settings' "Play the intro" does, before it plays it). */
export function replayIntro(save: Save): void {
  save.flush()
  save.set('intro', { state: 'unseen', run: (save.get('intro')?.run ?? 0) + 1 })
  save.flush()
}
