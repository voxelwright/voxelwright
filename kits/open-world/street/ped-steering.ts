import { chance } from '../../../engine/page/residents.ts'
import { SETTLED_APART } from './types.ts'
import { PF_HAS_YIELD_UNTIL } from './peds.ts'
import { BACK_WITHIN, type PedFrame, type PedPrep } from './ped-frame.ts'

/** A place their route waits at that a car stands on: this near (cells), in the middle of it or not, is there. */
const STOP_TAKEN = 28

/** Follow the sidewalk or crossing, steering around settled bodies and blocked stops. */
export function steerWalk(frame: PedFrame, pr: PedPrep, distNom: number) {
  const { o, graph, pedTable, seconds, settled, dt, activeThreats } = frame
  const { isPedSpotClear } = frame.obstacles
  const { ev, slot, nomX, nomZ, rtReact } = pr
  const { seed, lod, hx, hz } = ev
  const cold = pedTable.cold[slot]
  const sx = pedTable.x[slot], sy = pedTable.y[slot], sz = pedTable.z[slot]
  let holdOutsideThreat = false
  for (let ti = 0; ti < activeThreats.length; ti++) {
    const th = activeThreats[ti]
    if (Math.abs(sy - th.y) >= 80) continue
    const dSelf = Math.hypot(sx - th.x, sz - th.z)
    const dNomTh = Math.hypot(nomX - th.x, nomZ - th.z)
    if (dSelf < th.radius + 45 && dNomTh < th.radius + 16 && dNomTh < dSelf) {
      holdOutsideThreat = true
      break
    }
  }
  if (holdOutsideThreat) {
    pr.prefVx = 0; pr.prefVz = 0; pr.maxSpeed = 10
    return
  }

  let flags = pr.flags
  let goalX = nomX, goalZ = nomZ
  const keepR = SETTLED_APART + 0.6
  for (let si = 0; si < settled.length; si++) {
    const b = settled[si].at
    if (Math.abs(sy - b[1]) > 12) continue
    const gdx = goalX - b[0], gdz = goalZ - b[2], gd = Math.hypot(gdx, gdz)
    if (gd < keepR) {
      let ux = sx - b[0], uz = sz - b[2]
      const ul = Math.hypot(ux, uz)
      if (ul > 1e-3) { ux /= ul; uz /= ul }
      else if (gd > 1e-3) { ux = gdx / gd; uz = gdz / gd }
      else { ux = Math.cos(seed); uz = Math.sin(seed) }
      let candX = b[0] + ux * keepR, candZ = b[2] + uz * keepR
      const cfy = graph.feetAt(candX, candZ)
      if (cfy > -25 && (o.land.world_kind(Math.round(candX), cfy + 6, Math.round(candZ)) !== 0 || o.land.world_kind(Math.round(candX), cfy + 14, Math.round(candZ)) !== 0)) {
        for (const [px, pz] of [[-uz, ux], [uz, -ux], [-ux, -uz]] as const) {
          const tx = b[0] + px * keepR, tz = b[2] + pz * keepR
          const tfy = graph.feetAt(tx, tz)
          if (tfy > -25 && o.land.world_kind(Math.round(tx), tfy + 6, Math.round(tz)) === 0 && o.land.world_kind(Math.round(tx), tfy + 14, Math.round(tz)) === 0) {
            candX = tx; candZ = tz; break
          }
        }
      }
      goalX = candX; goalZ = candZ
    }
  }
  const routeVx = !ev.frozen && !rtReact && ev.walking > 0.05 ? hx * ev.speed : 0
  const routeVz = !ev.frozen && !rtReact && ev.walking > 0.05 ? hz * ev.speed : 0
  const pull = ev.crossing || ev.kind === 1 ? 5.0 : 3.2
  let prefVx = routeVx + (goalX - sx) * pull
  let prefVz = routeVz + (goalZ - sz) * pull
  const maxSpeed = distNom > 450 ? Math.max(26, ev.speed * 1.8) : rtReact ? Math.max(22, ev.speed * 1.6) : Math.max(16, ev.speed * 1.4)
  if (lod === 1 && (distNom > 3 || cold.avoidSign !== undefined)) flags = 0

  const wantSpd = Math.hypot(prefVx, prefVz), maxTurn = Math.max(0.15, 5.5 * Math.max(dt, 1 / 60))
  const hasYieldUntil = (pedTable.flags[slot] & PF_HAS_YIELD_UNTIL) !== 0
  // (Asked again with no time gone by, they choose nothing new.)
  if (dt > 1e-4 && lod === 1 && !ev.frozen && !rtReact && wantSpd > 2.5 && (!hasYieldUntil || seconds >= pedTable.yieldUntil[slot])) {
    const routeSpd = Math.hypot(routeVx, routeVz)
    let baseUx = prefVx / wantSpd, baseUz = prefVz / wantSpd
    // (Not when their route goes the other way: thrown across a car from it, they went its way and back to the car by turns.)
    if (cold.avoidSign !== undefined && routeSpd > 1.5 && routeVx * prefVx + routeVz * prefVz > 0) {
      baseUx = routeVx / routeSpd
      baseUz = routeVz / routeSpd
    }
    const directUx = prefVx / wantSpd, directUz = prefVz / wantSpd
    const probeRay = (ux: number, uz: number, maxD: number, stepD = 4): number => {
      let clearD = 0
      let prevY = sy
      for (let d = stepD; d <= maxD; d += stepD) {
        const px = sx + ux * d, pz = sz + uz * d
        if (!isPedSpotClear(px, prevY, pz, true, 1.4)) break
        prevY = graph.feetAt(px, pz)
        clearD = d
      }
      return clearD
    }
    // (Where their route stands still they look no further than that: a car behind the place turned them about before it.)
    const goalD = Math.hypot(goalX - sx, goalZ - sz)
    // (And go no faster than brings them there: they went past it and back.)
    const cruise = Math.min(maxSpeed, Math.max(ev.speed, 13), routeSpd > 1.5 ? Infinity : wantSpd)
    const ahead = routeSpd > 1.5 ? 16 : Math.min(16, Math.max(1, Math.floor(goalD / 4)) * 4)
    const directClear = probeRay(directUx, directUz, ahead, 4)
    const fwdClear = cold.avoidSign !== undefined ? probeRay(baseUx, baseUz, ahead, 4) : directClear
    const needAvoid = fwdClear < ahead || (cold.avoidSign !== undefined && directClear < ahead)
    if (routeSpd <= 1.5 && directClear < ahead && (goalD < BACK_WITHIN || goalD < STOP_TAKEN && !isPedSpotClear(goalX, sy, goalZ, true, 1.4))) {
      // Something stands where they would: they stay beside it. They went round and round it.
      prefVx = 0; prefVz = 0
    } else if (needAvoid) {
      flags = 0
      pedTable.avoidClearS[slot] = 0
      if (fwdClear < ahead) {
        let bestScore = -1e9
        let bestAng = pedTable.avoidAngle[slot]
        let bestSign: 1 | -1 = cold.avoidSign ?? (chance(seed, 611) < 0.5 ? 1 : -1)
        let bestFree = 0
        // Reuse a recently selected avoidance ray while it remains clear to avoid running the full
        // 10-ray fan every frame for obstructed pedestrians (#2120).
        let reusedFan = false
        if (
          cold.avoidSign !== undefined &&
          cold.avoidTargetAng !== undefined &&
          cold.avoidScanAt !== undefined &&
          seconds < cold.avoidScanAt
        ) {
          const ca = Math.cos(cold.avoidTargetAng), sa = Math.sin(cold.avoidTargetAng)
          const dx = baseUx * ca - baseUz * sa
          const dz = baseUx * sa + baseUz * ca
          const curFree = probeRay(dx, dz, 16, 4)
          if (curFree >= 8) {
            bestAng = cold.avoidTargetAng
            bestSign = cold.avoidSign
            bestFree = curFree
            reusedFan = true
          }
        }
        if (!reusedFan) {
          const mags = [0.52, 0.90, 1.28, 1.66, 2.08]
          for (const sign of [1, -1] as const) {
            for (let mi = 0; mi < mags.length; mi++) {
              const mag = mags[mi]
              const ang = sign * mag
              const ca = Math.cos(ang), sa = Math.sin(ang)
              const dx = baseUx * ca - baseUz * sa
              const dz = baseUx * sa + baseUz * ca
              const freeD = probeRay(dx, dz, 32, 4)
              if (freeD < 4) continue
              const stepOut = Math.min(20, freeD)
              const ox = sx + dx * stepOut, oz = sz + dz * stepOut
              const oy = graph.feetAt(ox, oz)
              let wrapBonus = 0
              if (oy > -25 && isPedSpotClear(ox + baseUx * 10, oy, oz + baseUz * 10, true, 1.4)) wrapBonus += 10
              if (wrapBonus > 0) {
                const oy1 = graph.feetAt(ox + baseUx * 10, oz + baseUz * 10)
                if (oy1 > -25 && isPedSpotClear(ox + baseUx * 20, oy1, oz + baseUz * 20, true, 1.4)) wrapBonus += 12
              }
              if (freeD >= 24) {
                const ox2 = sx + dx * 28, oz2 = sz + dz * 28
                const oy2 = graph.feetAt(ox2, oz2)
                if (oy2 > -25 && isPedSpotClear(ox2 + baseUx * 12, oy2, oz2 + baseUz * 12, true, 1.4)) wrapBonus += 14
              }
              const hyst = cold.avoidSign === sign && freeD >= 8 ? 10 : 0
              const fwdDot = dx * baseUx + dz * baseUz
              const score = freeD + wrapBonus + hyst + fwdDot * 6 - mag * 3.5
              if (score > bestScore) {
                bestScore = score
                bestAng = ang
                bestSign = sign
                bestFree = freeD
              }
            }
          }
          if (bestFree >= 4) {
            cold.avoidTargetAng = bestAng
            cold.avoidScanAt = seconds + 0.14 + (slot & 7) * 0.015
          }
        }
        if (bestFree >= 4) {
          cold.avoidSign = bestSign
          const prevAng = pedTable.avoidAngle[slot]
          const dAng = Math.max(-maxTurn, Math.min(maxTurn, bestAng - prevAng))
          pedTable.avoidAngle[slot] = prevAng + dAng
          const ca = Math.cos(pedTable.avoidAngle[slot]), sa = Math.sin(pedTable.avoidAngle[slot])
          prefVx = (baseUx * ca - baseUz * sa) * cruise
          prefVz = (baseUx * sa + baseUz * ca) * cruise
        }
      } else {
        const prevAng = pedTable.avoidAngle[slot]
        pedTable.avoidAngle[slot] = Math.abs(prevAng) <= maxTurn ? 0 : prevAng - Math.sign(prevAng) * maxTurn
        const ca = Math.cos(pedTable.avoidAngle[slot]), sa = Math.sin(pedTable.avoidAngle[slot])
        prefVx = (baseUx * ca - baseUz * sa) * cruise
        prefVz = (baseUx * sa + baseUz * ca) * cruise
      }
    } else if (cold.avoidSign !== undefined) {
      pedTable.avoidClearS[slot] += dt
      const prevAng = pedTable.avoidAngle[slot]
      pedTable.avoidAngle[slot] = Math.abs(prevAng) <= maxTurn ? 0 : prevAng - Math.sign(prevAng) * maxTurn
      if (pedTable.avoidClearS[slot] >= 0.45 && Math.abs(pedTable.avoidAngle[slot]) < 0.08) {
        cold.avoidSign = undefined
        cold.avoidTargetAng = undefined
        cold.avoidScanAt = undefined
        pedTable.avoidAngle[slot] = 0
        pedTable.avoidClearS[slot] = 0
      }
    }
  }
  pr.prefVx = prefVx
  pr.prefVz = prefVz
  pr.maxSpeed = maxSpeed
  pr.flags = flags
}
