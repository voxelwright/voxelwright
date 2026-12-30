// The valet of a shared world (#2447), for the world's process: each person has one car out. It comes to the first of
// the places their page found that is free here and now, so two who ask at once both get theirs; the one they had
// before goes as the new one comes, unless somebody sits in it: then it is a street car, and goes a while after it is
// left. A car whose person has gone, or that nobody has touched for long with nobody near, goes too. Its cells are
// never in the world (it is a body from the start), so a car that goes leaves the street as it was. On a hill it stands
// along the road (page/living/parked.ts), by the world's own ground: the page says where, not how it lies there (#2496).
import { roadUnder, type Spot } from '../page/living/parked.ts'
import type { Controls } from '../page/living/types.ts'
import type { Alive, Folk, Quat, Solid, Vec3 } from './records.ts'

/** A car asked for, as serve/valet.mjs has checked it: whose it is to be, its cells as rows in its own box, and where it may stand, best first. */
export interface ValetAsk { by: string; id: string; name: string; size: Vec3; cells: number[]; controls: Controls; spots: Spot[] }
/** A box as it is turned, seen from above (`flat`). */
export interface Flat { at: readonly number[]; ways: [number, number][]; half: [number, number]; tall: number }
/** What `valet` is made with. */
export interface ValetWorld {
  alive: Alive; folk: Folk
  riders: (id: string) => boolean
  seatOf: (by: string) => string | null
  pose: (ask: ValetAsk, spot: Spot) => { at: Vec3; rot: Quat }
  solid: Solid
  raise: (ask: ValetAsk, spot: Spot) => boolean
  take: (id: string) => void
  left?: number; idle?: number; minute?: number
}

/** How far from a person their car may be set down, and how near someone must be for a car nobody touches to stay (cells). */
export const REACH = 750, NEAR = 1000
/** Seconds after a car's person has gone (or a street car was left) that it goes; seconds untouched, with nobody near, that one goes; and how many a person may have brought in a minute. */
export const LEFT = 120, IDLE = 900, A_MINUTE = 6

/** A car's box on the ground, as it is turned: its middle, its two ways and half its sides. */
const flat = (at: readonly number[], [qx, qy, qz, qw]: Quat, size: readonly number[], room = 0): Flat => ({ at, ways: [[1 - 2 * (qy * qy + qz * qz), 2 * (qx * qz - qw * qy)], [2 * (qx * qz + qw * qy), 1 - 2 * (qx * qx + qy * qy)]], half: [size[0] / 2 + room, size[2] / 2 + room], tall: size[1] })
/** How far a box reaches along a way. */
const reaches = (b: Flat, w: [number, number]) => b.half[0] * Math.abs(b.ways[0][0] * w[0] + b.ways[0][1] * w[1]) + b.half[1] * Math.abs(b.ways[1][0] * w[0] + b.ways[1][1] * w[1])
/** Whether two boxes meet, looked at from above, at heights that meet too. */
export function meet(a: Flat, b: Flat) {
  if (Math.abs(a.at[1] - b.at[1]) > (a.tall + b.tall) / 2 + 4) return false
  const d = [b.at[0] - a.at[0], b.at[2] - a.at[2]]
  return [...a.ways, ...b.ways].every((w) => Math.abs(d[0] * w[0] + d[1] * w[1]) < reaches(a, w) + reaches(b, w))
}
/** Whether a place on the ground is in a box, or within `room` cells of it. */
const under = (b: Flat, x: number, z: number, room: number) => b.ways.every((w, i) => Math.abs((x - b.at[0]) * w[0] + (z - b.at[2]) * w[1]) < b.half[i] + room)

/**
 * `alive`: the world's living things. `folk`: its people. `riders(id)`: whether anyone sits in one. `seatOf(by)`: what
 * someone sits in. `pose(ask, spot)`: where a car's middle would be there, and its turn. `solid(x, y, z)`: whether a
 * cell is. `raise(ask, spot)`: brings it to life there, and says whether it lives. `take(id)`: takes one out.
 */
export function valet({ alive, folk, riders, seatOf, pose, solid, raise, take, left = LEFT, idle = IDLE, minute = A_MINUTE }: ValetWorld) {
  /** Every car the valet has out: whose, when it was last ridden (or came), when its person was last here, and whether it is a street car now. */
  const cars = new Map<string, { by: string; touched: number; seen: number; loose: boolean }>()
  /** When each person's last cars came. */
  const came = new Map<string, number[]>()
  const no = (error: string, status = 409) => ({ error, status })
  const free = (spot: Spot, ask: ValetAsk, going: Set<string>) => {
    const p = pose(ask, spot), box = flat(p.at, p.rot, ask.size, 4)
    for (const [id, a] of alive) { const at = a.pose ?? a.born; if (at && !going.has(id) && meet(box, flat(at.at, at.rot, a.size))) return false }
    for (const f of folk.values()) if (Math.abs(f.at[1] - spot.y) < 40 && under(box, f.at[0], f.at[2], 5)) return false
    // Nothing of the city in it, and a street under it: five places along it and three across, each by the road's height there.
    const { y: middle, rise } = spot.road ?? { y: spot.y, rise: [0, 0] }
    for (let i = -2; i <= 2; i++) for (let k = -1; k <= 1; k++) {
      const [u, v] = [(i / 2) * ask.size[0] / 2, k * ask.size[2] / 2], x = Math.floor(spot.x + box.ways[0][0] * u + box.ways[1][0] * v), z = Math.floor(spot.z + box.ways[0][1] * u + box.ways[1][1] * v)
      const road = Math.round(middle + rise[0] * (x - spot.x) + rise[1] * (z - spot.z))
      for (let y = 6; y <= ask.size[1] + 2; y += 3) if (solid(x, road + y, z)) return false
      if (![-12, -9, -6, -3, -2, -1, 0, 1, 2, 3, 4, 5].some((y) => solid(x, road + y, z))) return false
    }
    return true
  }
  return {
    cars,
    /** A car is asked for. Answers where it stands, or why not in words for whoever asked. */
    bring(ask: ValetAsk, now = Date.now()) {
      const p = folk.get(ask.by)
      if (!p) return no('Valet can’t find you yet. Try again in a moment.')
      if (seatOf(ask.by)) return no('Get out first to request a car.')
      if (alive.has(ask.id)) return no('That car is here already.')
      const lately = (came.get(ask.by) ?? []).filter((t: number) => now - t < 60_000)
      if (lately.length >= minute) return no(`Valet needs a break. Try again in ${Math.ceil((60_000 - now + lately[0]) / 1000)} s.`, 429)
      const mine = [...cars].filter(([, c]) => !c.loose && c.by === ask.by).map(([id]) => id), going = new Set(mine.filter((id) => !riders(id)))
      let spot = null
      for (const s of ask.spots) {
        if (Math.hypot(s.x - p.at[0], s.z - p.at[2]) > REACH || Math.abs(s.y - p.at[1]) > REACH) continue
        const lies = { ...s, road: roadUnder(solid, ask.size, ask.controls.motor.front, s) }
        if (free(lies, ask, going)) { spot = lies; break }
      }
      if (!spot) return no('No space nearby. Try a clearer street.')
      if (!raise(ask, spot)) return no('Couldn’t park here. Try another spot.')
      for (const id of mine) if (going.has(id)) { cars.delete(id); take(id) } else cars.get(id)!.loose = true
      cars.set(ask.id, { by: ask.by, touched: now, seen: now, loose: false })
      came.set(ask.by, [...lately, now])
      return { car: ask.id, at: [spot.x, spot.y, spot.z] }
    },
    /** Once a second: which cars go. */
    sweep(now = Date.now()) {
      for (const [by, times] of came) if (now - times.at(-1)! > 60_000) came.delete(by)
      for (const [id, c] of cars) {
        const a = alive.get(id)
        if (!a) { cars.delete(id); continue }
        if (folk.has(c.by)) c.seen = now
        if (riders(id)) { c.touched = now; continue }
        const at = (a.pose ?? a.born)?.at, since = now - c.touched
        const near = () => at && [...folk.values()].some((f) => !f.rule && Math.hypot(f.at[0] - at[0], f.at[2] - at[2]) < NEAR)
        if ((since > left * 1000 && (c.loose || now - c.seen > left * 1000)) || (since > idle * 1000 && !near())) { cars.delete(id); take(id) }
      }
    },
  }
}
