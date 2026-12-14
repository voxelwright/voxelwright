// Approach, aim point and target on the SF map. The mark is the lip of a
// ramp, the middle of a drift zone, or the line between the trap boards.
import type { Living, Thing } from '../../../../engine/page/living.ts'
import type { Street } from '../../../../engine/page/street-api.ts'
import { boxGap } from '../../../../kits/open-world/street/geometry.ts'
import { along, rampEdit, timber, type Line, type StreetSite } from './street-course.ts'

type Layout =
  | { kind: 'air'; cut: { fence: number; scaffold: number } }
  | { kind: 'drift' | 'speed'; boards: [number, number]; cut?: never }

export type Spot = Line & Layout & {
  id: string
  name: string
  mark: number
  target: number // metres, or km/h
}

function spot(id: string, name: string, x: number, z: number, endX: number, endZ: number,
  mark: number, target: number, layout: Layout): Spot {
  const len = Math.hypot(endX - x, endZ - z)
  return { id, name, x, z, ax: (endX - x) / len, az: (endZ - z) / len, mark, target, ...layout }
}

// Board centres are signed metres to the shoulders, surveyed separately
// because the approach can follow one side of a multi-lane street.
// Each scaffold fits inside one 64-cell render column for removal.
export const SPOTS = [
  spot('plaza', 'Civic Center', 51234.1, 68524.6, 51314.7, 68372.3, 65, 6, { kind: 'air', cut: { fence: 35, scaffold: 111.5 } }),
  spot('marina', 'Marina Green', 49109, 65505, 49314, 65550, 90, 12, { kind: 'air', cut: { fence: 57, scaffold: 131 } }),
  spot('pier', 'Pier 39', 51778, 65275, 51988, 65307, 127, 72, { kind: 'speed', boards: [-8.5, 5.8] }),
  spot('ocean', 'Ocean Beach', 43122, 70027, 43118.3, 70236, 168, 96, { kind: 'speed', boards: [-5.8, 5.8] }),
  spot('palace', 'Palace of Fine Arts', 48449.35, 65890.55, 48469.35, 65985.55, 84, 8, { kind: 'drift', boards: [-4.6, 9.7] }),
  spot('park', 'Music Concourse', 46845, 69652, 47023, 69480, 113, 14, { kind: 'drift', boards: [-8, 8] }),
]

// The boards, HUD and scorer use the same line. A slide may begin in
// the next 74 m, with some room beyond the zone to straighten up.
export const DRIFT_ZONE = 74
export function entry(spot: Spot) {
  return spot.kind === 'drift' ? spot.mark - 48 : spot.mark
}

export function project(spot: Spot, x: number, z: number) {
  const dx = x - spot.x, dz = z - spot.z
  return { s: dx * spot.ax + dz * spot.az, t: dz * spot.ax - dx * spot.az }
}

// Shared with lane traffic. A car parked beside a narrow road can be well
// inside the search radius while leaving more than a full lane to start in.
function halfSize(car: Thing) {
  const alongX = car.motor.front < 2
  return [car.size[alongX ? 0 : 2] / 2, car.size[alongX ? 2 : 0] / 2] as const
}

export function clearStart(spot: Spot, car: Thing, alive: Pick<Living, 'things' | 'where'>,
  traffic: Pick<Street, 'people' | 'snapshot'> | null, core: StreetSite['land'] & { world_kind(x: number, y: number, z: number): number }) {
  const { ax, az } = spot, [hl, hw] = halfSize(car)
  const margin = 4, radius = Math.hypot(hl, hw) + margin
  // Stay on the park side of cross traffic at the cuts.
  lanes: for (const s of spot.cut ? [0, 5, -4] : [0, -7, -14]) {
    const x = Math.round((spot.x + s * ax) * 10), z = Math.round((spot.z + s * az) * 10)
    const y = core.feet_at(x, z)
    if (y <= 0 || traffic?.snapshot(x, z, radius, 'extent').some(c => !c.living && Math.abs(c.y - y) < 24 &&
      boxGap(x, z, ax, az, hl, hw, c.x, c.z, Math.cos(c.heading), Math.sin(c.heading), c.long / 2, c.wide / 2) < margin) ||
      traffic?.people.some(p => !p.inCar && Math.abs(p.at[1] - y) < 24 && Math.hypot(p.at[0] - x, p.at[2] - z) < radius + 6)) continue
    for (const t of alive.things) {
      if (t === car || !t.alive) continue
      const pose = alive.where(t)
      if (!pose || Math.abs(pose.at[1] - y) >= 24) continue
      const { at, front } = pose
      if (boxGap(x, z, ax, az, hl, hw, at[0], at[2], front[0], front[2], ...halfSize(t)) < margin) continue lanes
    }
    // feet_at is the original street. Scan the actual columns inside the
    // rotated car once per retry, including edits below the wheels.
    const dx = Math.ceil(hl * Math.abs(ax) + hw * Math.abs(az))
    const dz = Math.ceil(hl * Math.abs(az) + hw * Math.abs(ax))
    for (let u = -dx; u <= dx; u++) for (let v = -dz; v <= dz; v++) {
      if (Math.abs(u * ax + v * az) > hl || Math.abs(v * ax - u * az) > hw) continue
      const a = x + u, b = z + v, floor = core.feet_at(a, b)
      if (floor <= 0 || Math.abs(y - floor) > 3) continue lanes
      const under = core.world_kind(a, floor - 1, b) & 15
      if (!under || under === 5) continue lanes
      for (let h = floor; h < y + car.size[1]; h++) if (core.world_kind(a, h, b)) continue lanes
    }
    return [x, y + Math.ceil(car.size[1] / 2), z] as const
  }
  return null
}

export type Smash = 'fence' | 'barrier' | 'scaffold' | 'post'
export type SmashHit = (type: Smash, x: number, y: number, z: number, spot: Spot, bits: number) => void

/** Only stamp a piece when its own terrain tile is resident. A cut stays open.
 * Workers replace temporary roadside boards after the driver leaves the block. */
export function streetFurniture(site: StreetSite, spot: Spot) {
  const at = (s: number, t = 0) => ({ ...along(spot, s, t), ax: spot.ax, az: spot.az })
  const ramp = at(spot.mark - 12)
  let rampSeq = 0
  function prop(line: Line, kind: Exclude<Smash, 'post'>) {
    const boards = timber(site, line, kind)
    let replaceAt = 0
    return {
      reset() { boards.reset(); replaceAt = 0 },
      prepare(x: number, z: number, now: number, gap: number) {
        const far = Math.abs(x - line.x) > 175 || Math.abs(z - line.z) > 175
        if (far && replaceAt && now >= replaceAt) this.reset()
        if (!far && !replaceAt && site.ready(line.x, line.z)) boards.prepare(kind === 'fence' ? gap : 0)
      },
      contact(driver: number, cuts: readonly Int32Array[], now: number, smash: SmashHit) {
        if (replaceAt) return
        const bits = boards.hit(driver, cuts)
        if (!bits) return
        if (kind !== 'fence') replaceAt = now + 60
        const x = Math.round(line.x * 10), z = Math.round(line.z * 10)
        smash(kind, x, site.land.feet_at(x, z), z, spot, bits)
      },
    }
  }
  const props = spot.cut
    ? [prop(at(spot.cut.fence), 'fence'), prop(at(spot.cut.scaffold), 'scaffold')]
    : spot.boards.map(t => prop(at(entry(spot), t), 'barrier'))
  // Traffic follows the public streets, away from the park jumps. The
  // right shoulder of each speed run puts a breaker beside a live lane.
  if (spot.kind === 'speed') props.push(prop(at(spot.mark - 27, 6.1), 'scaffold'))
  return {
    reset() { rampSeq = 0; for (const p of props) p.reset() },
    prepare(x: number, z: number, now: number, gap: number) {
      if (spot.cut && Math.abs(x - ramp.x) < 175 && Math.abs(z - ramp.z) < 175 &&
        (!rampSeq || !site.retained(rampSeq)) && site.ready(ramp.x, ramp.z)) {
        rampSeq = site.lay(rampEdit(site.land, ramp))
      }
      for (const p of props) p.prepare(x, z, now, gap)
    },
    contact(driver: number, cuts: readonly Int32Array[], now: number, smash: SmashHit) {
      for (const p of props) p.contact(driver, cuts, now, smash)
    },
  }
}
