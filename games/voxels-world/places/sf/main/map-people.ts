// What the maps show of people and of the player's own car (#2447): who else is here and where (presence.ts `everyone`),
// which car is the player's, and whether and where they may be set down beside someone. The maps draw it
// (engine/page/minimap/people.ts, friends.ts); the trip itself is the arrival's (entry.ts `visit`).
import { footing, type Ground } from '../../../../../engine/page/arrival.ts'
import type { Living } from '../../../../../engine/page/living.ts'
import type { MapCar, MapPerson } from '../../../../../engine/page/minimap.ts'
import type { Me } from '../../../../../engine/page/person.ts'
import type { Here } from '../../../../../engine/page/presence.ts'
import { M } from '../../../../../engine/page/main/types.ts'

type Thing = Living['things'][number]

/** Players marked at most: a server that tells of more is not believed. */
const MOST = 64
/** Nearer than this, metres, one is with them already. */
const NEAR_THEM = 12
/** A car in a shared world that is not there is waited for this long, seconds: its record may be being made anew. */
const CAR_GONE_S = 4

export interface MapPeopleNeeds {
  /** Everyone else in a shared world, or null alone. */
  everyone(): readonly Here[] | null
  readonly alive: Pick<Living, 'riding' | 'driving' | 'things' | 'where'>
  readonly me: Pick<Me, 'feet' | 'on' | 'aloft' | 'isDown'>
  readonly pose: { readonly x: number; readonly z: number }
  /** The car the garage, the valet or the last visit keeps for the player (summon.ts), or null. */
  keptCar(): Thing | null
  /** What is under way that a trip would break off, in words for the player, or null. */
  busy(): string | null
}

export interface MapPeople {
  /** A frame: reads who is here, and whose car is whose. */
  step(dt: number): void
  people(): readonly MapPerson[]
  myCar(): MapCar | null
  /** Why the player cannot be set down beside them now, or null. */
  why(by: string): string | null
  /** Where to be set down beside them, by where they are now: for the arrival's `spot`. */
  spot(by: string, ground: Ground): { at: [number, number, number]; yaw: number } | null
}

const PAVEMENT = 7, ROAD = 6
/** What standing on a material is worth, in cells of distance: pavement first, then a road, then grass and the rest. */
const footed = (kind: number) => { const m = kind & 15; return m === PAVEMENT ? 0 : m === ROAD ? 45 : 60 }

/**
 * A place to stand a few metres from someone at `him` (their feet, cells), facing them: 2.5 to 12 m off, level with them
 * (or with the street under them, if they are high up), on pavement where there is some, with nothing solid between, and
 * clear of what stands round there already (`taken`: x, z and how near, cells). Null where there is no such place.
 */
export function beside(ground: Ground, him: readonly [number, number, number], taken: readonly (readonly [number, number, number])[]): { at: [number, number, number]; yaw: number } | null {
  const x0 = Math.round(him[0]), z0 = Math.round(him[2]), street = ground.feet(x0, z0)
  if (!Number.isFinite(street)) return null
  const level = Math.abs(him[1] - street) <= 30 ? him[1] : street
  let best: { at: [number, number, number]; yaw: number } | null = null, least = Infinity
  for (let r = 25; r <= 120; r += r < 60 ? 10 : 20) {
    // (A nearer ring's place on pavement is not bettered by any further one.)
    if (r - 35 > least) break
    const n = Math.max(12, Math.round(r / 4))
    for (let k = 0; k < n; k++) {
      const a = k / n * Math.PI * 2, x = Math.round(x0 + Math.sin(a) * r), z = Math.round(z0 - Math.cos(a) * r)
      if (taken.some(([tx, tz, near]) => Math.hypot(tx - x, tz - z) < near)) continue
      const f = footing(ground, x, z)
      if (f === null || Math.abs(f - level) > 12 + r * 0.2) continue
      let cost = Math.abs(r - 35) + footed(ground.kind(x, f - 1, z)) + Math.abs(f - level)
      if (cost >= least) continue
      // At chest height, all the way to them: not the other side of a wall.
      for (let d = 6; d < r - 6; d += 4) {
        const t = d / r, y = Math.round(f + (level - f) * t) + 12
        if (ground.kind(Math.round(x + (x0 - x) * t), y, Math.round(z + (z0 - z) * t))) { cost += 90; break }
      }
      if (cost < least) { least = cost; best = { at: [x, f, z], yaw: Math.atan2(x0 - x, -(z0 - z)) } }
    }
  }
  return best
}

export function createMapPeople(o: MapPeopleNeeds): MapPeople {
  const { alive, me, pose } = o
  const pool: MapPerson[] = [], shown: MapPerson[] = [], NOBODY: readonly MapPerson[] = []
  let all: readonly Here[] = []

  let mine: Thing | null = null, kept: Thing | null = null, gone = 0, placed = false
  const car: MapCar = { x: 0, z: 0, yaw: 0 }
  const isCar = (t: Thing) => (t.controls ?? 'drive') === 'drive'
  const stepCar = (dt: number) => {
    const ride = alive.driving, now = o.keptCar()
    if (now !== kept) { kept = now; if (now && !ride) { mine = now; gone = 0; placed = false } }
    if (ride && isCar(ride)) { mine = ride; gone = 0; placed = false; return }
    // (A passenger's car is a friend's, and does not become theirs; in their own, beside a friend at the wheel, they are where it is.)
    if (mine && alive.riding === mine) { placed = false; return }
    if (!mine) { placed = false; return }
    if (!mine.alive || !alive.things.includes(mine)) {
      // In a shared world a car whose body changes is a new thing with the same record.
      const ref = mine.ref, again = ref === undefined ? undefined : alive.things.find((t) => t.ref === ref && t.alive)
      if (again) { mine = again; gone = 0 } else if (ref === undefined || (gone += dt) > CAR_GONE_S) { mine = null; placed = false; return }
    } else gone = 0
    if (mine.state?.wrecked) { mine = null; placed = false; return }
    const at = alive.where(mine)
    if (!at || !Number.isFinite(at.at[0] + at.at[2])) return
    car.x = at.at[0] / M; car.z = at.at[2] / M; car.yaw = Math.atan2(at.front[0], -at.front[2]); placed = true
  }

  const find = (by: string) => all.find((p) => p.by === by && p.player)

  return {
    step(dt) {
      all = o.everyone() ?? []
      shown.length = 0
      for (const p of all) {
        if (!p.player || shown.length >= MOST || !Number.isFinite(p.at[0] + p.at[2] + p.yaw)) continue
        const m = pool[shown.length] ??= { by: '', name: '', colour: '', x: 0, z: 0, yaw: 0, riding: false, passive: false }
        m.by = p.by; m.name = p.name; m.colour = p.colour; m.x = p.at[0] / M; m.z = p.at[2] / M; m.yaw = p.yaw; m.riding = p.riding !== undefined; m.passive = p.passive
        shown.push(m)
      }
      stepCar(dt)
    },
    people: () => (shown.length ? shown : NOBODY),
    myCar: () => (placed ? car : null),
    why(by) {
      const p = find(by)
      if (!p) return 'They have left'
      if (alive.riding) return 'Get out of the car first'
      if (me.isDown) return 'Get back on your feet first'
      if (me.on && me.aloft) return 'Land first'
      const busy = o.busy()
      if (busy) return busy
      const x = me.feet ? me.feet.at[0] / M : pose.x, z = me.feet ? me.feet.at[2] / M : pose.z
      return Math.hypot(p.at[0] / M - x, p.at[2] / M - z) < NEAR_THEM ? 'You are already with them' : null
    },
    spot(by, ground) {
      const p = find(by)
      if (!p) return null
      const taken: [number, number, number][] = all.map((q): [number, number, number] => [q.at[0], q.at[2], 15])
      for (const t of alive.things) { const w = t.alive ? alive.where(t) : null; if (w && Math.hypot(w.at[0] - p.at[0], w.at[2] - p.at[2]) < 200) taken.push([w.at[0], w.at[2], 34]) }
      return beside(ground, p.at, taken)
    },
  }
}
