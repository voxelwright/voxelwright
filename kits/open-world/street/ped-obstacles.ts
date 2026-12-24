import { RING2_RADIUS } from '../../../engine/sf-walks.mjs'
import { goesItsOwnWay, ROLL_YIELD_MAX_SPEED, rollingCarOf, vehicleBoxCenter, type RollingCar } from '../../../engine/page/vehicle-pedestrian.ts'
import { PED_RVO_RADIUS, SETTLED_APART, type Car, type PedCarBox, type StreetOptions } from './types.ts'
import { followed, wayOut } from './geometry.ts'
import { SpatialHashGrid } from './spatial-grid.ts'
import { isEvicted, vehicleThingOf, type VehicleTable } from './vehicles.ts'
import type { StreetWorldGraph } from './world-graph.ts'

const YIELD_PROBE_DISTS = [6, 12, 18, 24] as const

export function pedCarBoxPen(b: PedCarBox, px: number, py: number, pz: number, radius: number): number {
  if (py >= b.cy + b.tall - 2.0 || py + 17 <= b.cy + 1) return 0
  const maxR = Math.max(b.hl, b.hw) + radius + 2
  const dx = px - b.cx, dz = pz - b.cz
  if (Math.abs(dx) > maxR || Math.abs(dz) > maxR) return 0
  const rx = -b.fz, rz = b.fx
  const lx = dx * b.fx + dz * b.fz
  const lz = dx * rx + dz * rz
  const cx = lx < -b.hl ? -b.hl : lx > b.hl ? b.hl : lx
  const cz = lz < -b.hw ? -b.hw : lz > b.hw ? b.hw : lz
  const ex = lx - cx, ez = lz - cz
  const d2 = ex * ex + ez * ez
  if (d2 >= radius * radius) return 0
  if (d2 > 1e-8) return radius - Math.sqrt(d2)
  const dF = b.hl - lx, dB = lx + b.hl, dR = b.hw - lz, dL = lz + b.hw
  return Math.min(dF, dB, dR, dL) + radius
}

/** Vehicle broad phase, swept clearance and voxel probes. Each query owns its scratch across nested probes. */
export function createPedObstacles(o: StreetOptions, graph: StreetWorldGraph, vehicles: VehicleTable, getParked: () => Iterable<Car>) {
  const pedCarGrid = new SpatialHashGrid(64, 1024, 512, 512)
  const carQueryScratch: number[] = []
  const depenCarQueryScratch: number[] = []

  const pedCarBoxes: PedCarBox[] = []
  /** Cars that knock people down at the speed they go, so that nobody steps out of their way as out of a standing car's. */
  const pedCarsFast: PedCarBox[] = []
  /** How the player's car and the one they left go over the ground, sideways too. */
  const carGoes = new WeakMap<object, NonNullable<Car['going']> & { own?: boolean }>()
  const propPush: [number, number, number] = [0, 0, 0]

  function indexCars(
    eye: readonly number[], dt: number, traffic: readonly Car[], depotCars: readonly Car[],
    trams: readonly Car[], cables: readonly Car[],
  ) {
    // Build spatially-indexed nearby vehicle OBBs once per folk() frame (O(1) per-ped lookup via `pedCarGrid`).
    pedCarBoxes.length = pedCarsFast.length = 0
    pedCarGrid.clear()
    const pushPedCarBox = (cx: number, cy: number, cz: number, fx: number, fz: number, hl: number, hw: number, tall: number, vx: number, vz: number) => {
      if (Math.hypot(cx - eye[0], cz - eye[2]) > 460) return
      const idx = pedCarBoxes.length
      pedCarBoxes.push({ cx, cy, cz, fx, fz, hl, hw, tall, vx, vz })
      pedCarGrid.insertCircle(idx, cx, cz, Math.max(hl, hw) + 4)
    }
    const pushPedCar = (c: Car) => {
      if (isEvicted(c.lifecycle)) return
      const slot = vehicles.slotOfHandle(c.handle)
      const fx = slot >= 0 ? vehicles.cosH[slot] : Math.cos(c.heading)
      const fz = slot >= 0 ? vehicles.sinH[slot] : Math.sin(c.heading)
      pushPedCarBox(c.x, c.y, c.z, fx, fz, c.model.long * 0.5, c.model.wide * 0.5, c.model.size[1], fx * c.v, fz * c.v)
    }
    for (const th of o.alive.things) {
      if (th.alive === false) continue
      const w = o.alive.where(th)
      if (!w) continue
      const spd = th.state?.speed ?? 0
      // At speed, sideways too, the player's car and the one they jumped out of knock people down instead of pushing them along.
      const drives = (th.controls ?? 'drive') === 'drive', knocks = o.vehicleRagdolls && (th === o.alive.riding || th === o.alive.left) && drives
      const box = vehicleBoxCenter(w.at, w.front, w.size ?? th.size, w.com, th.motor?.front)
      if (!box) continue
      const sz = w.size ?? th.size
      let goes = drives ? carGoes.get(th) : undefined
      if (goes) followed(goes, box.cx, box.cz, dt, th.state?.horizontalSpeed)
      else if (drives) carGoes.set(th, goes = { x: box.cx, z: box.cz, vx: box.fx * spd, vz: box.fz * spd, dt: 0 })
      if (knocks && goes && Math.max(Math.abs(spd), th.state?.horizontalSpeed ?? 0) > ROLL_YIELD_MAX_SPEED) pedCarsFast.push({ cx: box.cx, cy: box.cy, cz: box.cz, fx: box.fx, fz: box.fz, hl: box.hl, hw: box.hw, tall: sz[1], vx: goes.vx, vz: goes.vz })
      else pushPedCarBox(box.cx, box.cy, box.cz, box.fx, box.fz, box.hl, box.hw, sz[1], box.fx * spd, box.fz * spd)
    }
    for (let ci = 0; ci < traffic.length; ci++) pushPedCar(traffic[ci])
    for (let ci = 0; ci < depotCars.length; ci++) pushPedCar(depotCars[ci])
    for (let ci = 0; ci < trams.length; ci++) pushPedCar(trams[ci])
    for (let ci = 0; ci < cables.length; ci++) pushPedCar(cables[ci])
    for (const pc of getParked()) { if (!vehicleThingOf(pc.lifecycle)) pushPedCar(pc) }
  }

  function rollingNear(eye: readonly number[]) {
    const rollingCars: RollingCar[] = []
    for (let ti = 0; ti < o.alive.things.length; ti++) {
      const th = o.alive.things[ti]
      if (th.alive === false || (th.controls ?? 'drive') !== 'drive') continue
      const w = o.alive.where(th)
      // A fast one is seen coming by everybody in the second ring, from wherever it is.
      const fast = Math.max(Math.abs(th.state?.speed ?? 0), th.state?.horizontalSpeed ?? 0) > ROLL_YIELD_MAX_SPEED
      if (!w || Math.hypot(w.at[0] - eye[0], w.at[2] - eye[2]) > (fast ? RING2_RADIUS + 470 : 470)) continue
      // (Only with the speed it tells: one that has been put somewhere else has not gone there.)
      const goes = th.state?.horizontalSpeed === undefined ? undefined : carGoes.get(th)
      if (goes) goes.own = goesItsOwnWay(goes.own ?? false, th.state!.horizontalSpeed!, goes, w.front)
      const rc = rollingCarOf(th.id ?? (ti + 1), w.at, w.front, w.size ?? th.size, th.state?.speed ?? 0, th.state?.go ?? 0, w.com, th.motor?.front, goes?.own ? goes : undefined)
      if (rc) rollingCars.push(rc)
    }
    const fastCars = rollingCars.some((c) => c.speed > ROLL_YIELD_MAX_SPEED)
    return { rollingCars, fastCars }
  }

  const probeYieldClearance = (sx: number, sy: number, sz: number, rx: number, rz: number, sign: 1 | -1): number => {
    let clear = 0
    for (let i = 0; i < YIELD_PROBE_DISTS.length; i++) {
      const d = YIELD_PROBE_DISTS[i]
      const px = sx + rx * sign * d, pz = sz + rz * sign * d
      const ix = Math.round(px), iz = Math.round(pz)
      const g = graph.groundAt(ix, iz)
      if (!Number.isFinite(g) || g <= -25) break
      const fy = graph.surfaceFoot(o.land.feet_at(ix, iz), g)
      if (fy <= -25 || Math.abs(fy - sy) > 10) break
      if (o.land.world_kind(ix, fy + 6, iz) !== 0 || o.land.world_kind(ix, fy + 14, iz) !== 0) break
      if (o.pushOutProps?.(px, fy, pz, PED_RVO_RADIUS - 0.5, propPush)) break
      clear = d
    }
    return clear
  }

  /** Whether they can see a car from where they stand: one of its corners, past walls, decks and the brow of a hill. */
  const seesCar = (x: number, y: number, z: number, c: RollingCar): boolean => {
    const { world_los } = o.land
    if (!world_los) return true
    const front = (side: number): readonly [number, number, number] => [c.cx + c.mx * c.hl - c.mz * c.hw * side, c.cy + (c.climb ?? 0) * c.hl + 9, c.cz + c.mz * c.hl + c.mx * c.hw * side]
    for (const at of c.seen ?? [front(-0.8), front(0.8)]) {
      if (world_los(x, y + 15, z, at[0], at[1], at[2])) return true
    }
    return false
  }

  /** Whether any car's box is within `radius`. The grid holds each box with room around it, so only the cells next to the place count. */
  const touchesCar = (px: number, py: number, pz: number, radius: number): boolean => {
    const count = pedCarGrid.queryRadius(px, pz, radius, carQueryScratch), r2 = radius * radius
    for (let qi = 0; qi < count; qi++) {
      const b = pedCarBoxes[carQueryScratch[qi]]
      if (py >= b.cy + b.tall - 2.0 || py + 17 <= b.cy + 1) continue
      const maxR = Math.max(b.hl, b.hw) + radius + 2
      const dx = px - b.cx, dz = pz - b.cz
      if (Math.abs(dx) > maxR || Math.abs(dz) > maxR) continue
      const lx = dx * b.fx + dz * b.fz
      const lz = dx * -b.fz + dz * b.fx
      const ex = lx - (lx < -b.hl ? -b.hl : lx > b.hl ? b.hl : lx), ez = lz - (lz < -b.hw ? -b.hw : lz > b.hw ? b.hw : lz)
      if (ex * ex + ez * ez < r2) return true
    }
    return false
  }

  const pedCarPush: [number, number] = [0, 0]
  const pedCarBoxPushOut = (px: number, py: number, pz: number, radius: number): boolean => {
    if (!touchesCar(px, py, pz, radius)) {
      pedCarPush[0] = 0; pedCarPush[1] = 0
      return false
    }
    // (Out of one box may be into the next: those further off come into it as well.)
    const count = pedCarGrid.queryRadius(px, pz, radius + 65, carQueryScratch)
    let sx = px, sz = pz, hit = false
    const r2 = radius * radius
    for (let qi = 0; qi < count; qi++) {
      const b = pedCarBoxes[carQueryScratch[qi]]
      if (py >= b.cy + b.tall - 2.0 || py + 17 <= b.cy + 1) continue
      const maxR = Math.max(b.hl, b.hw) + radius + 2
      const dx = sx - b.cx, dz = sz - b.cz
      if (Math.abs(dx) > maxR || Math.abs(dz) > maxR) continue
      const rx = -b.fz, rz = b.fx
      const lx = dx * b.fx + dz * b.fz
      const lz = dx * rx + dz * rz
      const cx = lx < -b.hl ? -b.hl : lx > b.hl ? b.hl : lx
      const cz = lz < -b.hw ? -b.hw : lz > b.hw ? b.hw : lz
      const ex = lx - cx, ez = lz - cz
      const d2 = ex * ex + ez * ez
      if (d2 >= r2) continue
      hit = true
      let nlx = 0, nlz = 0, pen = 0
      if (d2 > 1e-8) {
        const d = Math.sqrt(d2)
        pen = radius - d + 0.05
        nlx = ex / d; nlz = ez / d
      } else {
        const dF = b.hl - lx, dB = lx + b.hl, dR = b.hw - lz, dL = lz + b.hw
        if (dF <= dB && dF <= dR && dF <= dL) { nlx = 1; pen = dF + radius + 0.05 }
        else if (dB <= dR && dB <= dL) { nlx = -1; pen = dB + radius + 0.05 }
        else if (dR <= dL) { nlz = 1; pen = dR + radius + 0.05 }
        else { nlz = -1; pen = dL + radius + 0.05 }
      }
      sx += (nlx * b.fx + nlz * rx) * pen
      sz += (nlx * b.fz + nlz * rz) * pen
    }
    pedCarPush[0] = sx - px
    pedCarPush[1] = sz - pz
    return hit
  }

  const pedCarMaxPen = (px: number, py: number, pz: number, radius: number): number => {
    const count = pedCarGrid.queryRadius(px, pz, radius, carQueryScratch)
    let maxP = 0
    for (let qi = 0; qi < count; qi++) {
      const p = pedCarBoxPen(pedCarBoxes[carQueryScratch[qi]], px, py, pz, radius)
      if (p > maxP) maxP = p
    }
    return maxP
  }

  const carAt = (x: number, y: number, z: number, radius: number, seconds = 0): boolean =>
    carIn(pedCarBoxes, x, y, z, radius, seconds) || carIn(pedCarsFast, x, y, z, radius, seconds)
  const carIn = (cars: readonly PedCarBox[], x: number, y: number, z: number, radius: number, seconds: number): boolean => {
    for (const b of cars) {
      // (As if the place came to the car: it goes as it went, no further at a time than the car is wide, as it may slide.)
      const far = Math.hypot(b.vx, b.vz) * seconds, steps = Math.ceil(far / (Math.min(b.hl, b.hw) * 2 || 1))
      for (let k = 0; k <= steps; k++) {
        const s = steps ? (seconds * k) / steps : 0
        if (pedCarBoxPen(b, x - b.vx * s, y, z - b.vz * s, radius) > 0) return true
      }
    }
    return false
  }

  const pedVoxelBlocked = (px: number, fy: number, pz: number, pad = 1.4): boolean => {
    if (o.land.world_ped_blocked) return o.land.world_ped_blocked(px, fy, pz, pad) !== 0
    const ix = Math.round(px), iz = Math.round(pz)
    for (let h = 3; h <= 17; h++) if (o.land.world_kind(ix, fy + h, iz) !== 0) return true
    if (pad > 0) {
      for (let k = 0; k < 4; k++) {
        const ox = k === 0 ? pad : k === 1 ? -pad : 0
        const oz = k === 2 ? pad : k === 3 ? -pad : 0
        const sx = Math.round(px + ox), sz = Math.round(pz + oz)
        if (sx === ix && sz === iz) continue
        if (
          o.land.world_kind(sx, fy + 6, sz) !== 0 ||
          o.land.world_kind(sx, fy + 12, sz) !== 0 ||
          o.land.world_kind(sx, fy + 16, sz) !== 0
        ) return true
      }
    }
    return false
  }

  const isPedSpotClear = (px: number, baseY: number, pz: number, checkCars = true, pad = 1.4): boolean => {
    const ix = Math.round(px), iz = Math.round(pz)
    const ng = o.land.ground_at(ix, iz)
    if (!Number.isFinite(ng) || ng <= -25) return false
    const nfy = graph.surfaceFoot(o.land.feet_at(ix, iz), ng)
    if (nfy <= -25 || Math.abs(nfy - baseY) > 10) return false
    if (pedVoxelBlocked(px, nfy, pz, pad)) return false
    if (o.pushOutProps?.(px, nfy, pz, PED_RVO_RADIUS - 0.6, propPush)) return false
    if (checkCars && pedCarBoxPushOut(px, nfy, pz, PED_RVO_RADIUS - 0.35)) return false
    return true
  }

  const isPedStepClear = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, checkCars = true): boolean => {
    const dist = Math.hypot(x1 - x0, z1 - z0)
    const steps = Math.max(1, Math.ceil(dist / 1.2))
    let prevY = y0
    for (let s = 1; s <= steps; s++) {
      const u = s / steps
      const sx = x0 + (x1 - x0) * u
      const sz = z0 + (z1 - z0) * u
      const ix = Math.round(sx), iz = Math.round(sz)
      const ng = o.land.ground_at(ix, iz)
      if (!Number.isFinite(ng) || ng <= -25) return false
      const nfy = graph.surfaceFoot(o.land.feet_at(ix, iz), ng)
      if (nfy <= -25 || Math.abs(nfy - prevY) > 10) return false
      if (pedVoxelBlocked(sx, nfy, sz, 1.3)) return false
      if (o.pushOutProps?.(sx, nfy, sz, PED_RVO_RADIUS - 0.6, propPush)) return false
      if (checkCars && pedCarBoxPushOut(sx, nfy, sz, PED_RVO_RADIUS - 0.35)) return false
      prevY = nfy
    }
    return Math.abs(y1 - prevY) <= 12
  }

  /** One step, `most` cells long, for somebody who stands in what fell on them (a shop's stand that a car threw over): by the
   *  nearest way out of it. Null for whoever stands in nothing, or cannot get out. */
  const stepOutOfProp = (x: number, y: number, z: number, most: number): [number, number, number] | null => {
    const push = o.pushOutProps?.(x, y, z, PED_RVO_RADIUS - 0.6, propPush)
    if (!push) return null
    const to = wayOut(x, z, push[0], push[2], 45, (px, pz) => {
      const ix = Math.round(px), iz = Math.round(pz), ng = o.land.ground_at(ix, iz)
      if (!Number.isFinite(ng) || ng <= -25) return 'shut'
      const nfy = graph.surfaceFoot(o.land.feet_at(ix, iz), ng)
      if (nfy <= -25 || Math.abs(nfy - y) > 10 || pedVoxelBlocked(px, nfy, pz, 1.3)) return 'shut'
      return o.pushOutProps!(px, nfy, pz, PED_RVO_RADIUS - 0.6, propPush) || pedCarBoxPushOut(px, nfy, pz, PED_RVO_RADIUS - 0.35) ? 'in' : 'clear'
    })
    if (!to) return null
    const far = Math.hypot(to[0] - x, to[1] - z), part = Math.min(1, most / far)
    const nx = x + (to[0] - x) * part, nz = z + (to[1] - z) * part, ix = Math.round(nx), iz = Math.round(nz)
    return [nx, graph.surfaceFoot(o.land.feet_at(ix, iz), o.land.ground_at(ix, iz)), nz]
  }

  const isPedDepenetrationClear = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): boolean => {
    const carR = PED_RVO_RADIUS - 0.35
    const origMax = pedCarMaxPen(x0, y0, z0, carR)
    if (origMax <= 0) return false
    const destMax = pedCarMaxPen(x1, y1, z1, carR)
    if (destMax > 0 && destMax >= origMax - 0.05) return false
    if (!isPedStepClear(x0, y0, z0, x1, y1, z1, false)) return false
    const dist = Math.hypot(x1 - x0, z1 - z0)
    const steps = Math.max(1, Math.ceil(dist / 1.2))
    const midX = (x0 + x1) * 0.5, midZ = (z0 + z1) * 0.5
    const count = pedCarGrid.queryRadius(midX, midZ, dist * 0.5 + carR + 65, depenCarQueryScratch)
    for (let qi = 0; qi < count; qi++) {
      const b = pedCarBoxes[depenCarQueryScratch[qi]]
      const p0 = pedCarBoxPen(b, x0, y0, z0, carR)
      let prevP = p0
      for (let s = 1; s <= steps; s++) {
        const u = s / steps
        const ps = pedCarBoxPen(b, x0 + (x1 - x0) * u, y0 + (y1 - y0) * u, z0 + (z1 - z0) * u, carR)
        if (p0 <= 0) {
          if (ps > 0) return false
        } else {
          if (ps > prevP + 0.15) return false
          prevP = ps
        }
      }
    }
    return true
  }

  function reset() {
    pedCarBoxes.length = pedCarsFast.length = 0
    pedCarGrid.clear()
  }

  return {
    indexCars, rollingNear, reset, pedCarGrid, pedCarBoxes, propPush, carAt, probeYieldClearance, seesCar,
    pedCarPush, pedCarBoxPushOut, pedCarMaxPen, isPedSpotClear, isPedStepClear, isPedDepenetrationClear, stepOutOfProp,
  }
}

export type PedObstacles = ReturnType<typeof createPedObstacles>

export function bodySeparation(
  o: StreetOptions, propPush: [number, number, number],
  bodies: ReturnType<StreetOptions['bodies']>, settled: ReturnType<NonNullable<StreetOptions['settled']>>,
) {
  return (px: number, py: number, pz: number, seed: number, minR: number, maxStep = Infinity): [number, number] => {
    let tx = px, tz = pz
    for (let bi = 0; bi < bodies.length; bi++) {
      const b = bodies[bi]
      if (Math.abs(py - b[1]) > 24) continue
      const dx = tx - b[0], dz = tz - b[2], d = Math.hypot(dx, dz)
      if (d < minR) {
        const ux = d > 1e-3 ? dx / d : Math.cos(seed)
        const uz = d > 1e-3 ? dz / d : Math.sin(seed)
        const need = minR - d
        const hardNeed = Math.max(0, 6.35 - d)
        const move = Math.max(hardNeed, Math.min(need, maxStep))
        tx += ux * move
        tz += uz * move
      }
    }
    for (let si = 0; si < settled.length; si++) {
      const b = settled[si].at
      if (Math.abs(py - b[1]) > 12) continue
      const dx = tx - b[0], dz = tz - b[2], d = Math.hypot(dx, dz)
      if (d < SETTLED_APART) {
        const ux = d > 1e-3 ? dx / d : Math.cos(seed)
        const uz = d > 1e-3 ? dz / d : Math.sin(seed)
        tx = b[0] + ux * SETTLED_APART
        tz = b[2] + uz * SETTLED_APART
      }
    }
    const prop = o.pushOutProps?.(tx, py, tz, PED_RVO_RADIUS, propPush)
    return prop ? [tx + prop[0], tz + prop[2]] : [tx, tz]
  }
}
