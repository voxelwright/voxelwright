import { chance } from '../../../engine/page/residents.ts'
import type { EvaluatedPedestrian } from '../../../engine/sf-walks.mjs'
import { evaluateCarThreat, evaluateRollingCarYield } from '../../../engine/page/vehicle-pedestrian.ts'
import { CROWD_FLAG_IGNORE_WORLD, CROWD_FLAG_STATIC, PED_RVO_RADIUS, ease, type ActiveThreat } from './types.ts'
import { PF_CROUCHED, PF_HAS_PANIC_AT, PF_HAS_YIELD_UNTIL, type PedMode } from './peds.ts'
import type { PedFrame, PedPrep } from './ped-frame.ts'
import { steerWalk } from './ped-steering.ts'

const YIELD_ROUTE_PULL_PER_S = 3.2
/** Up off the road they walk the way they face and come round to their route as they go: how fast they turn (radians a
 * second), how long until they are at their pace (seconds), and the least of it they keep while they turn about. */
const SETS_OFF_TURN = 2.6, SETS_OFF_IN = 0.5, SETS_OFF_LEAST = 0.45
/** This near the way they go (radians) they are on it, or after this long (seconds) whatever is in the way. */
const SET_OFF = 0.12, SETS_OFF_MOST = 3

/** Resolve shock, traffic and shelter in priority order before applying walking and acceleration limits.
 * Use the queried LOD for threats even if a diverged walker kept a closer simulation slot. */
export function chooseMotion(frame: PedFrame, pr: PedPrep, lod: EvaluatedPedestrian['lod'], distNom: number): PedMode {
  const { o, graph, pedTable, seconds, t, rain, dt, activeThreats, rvoDt, rollingCars, fastCars, panicCounts } = frame
  const { probeYieldClearance, seesCar } = frame.obstacles
  const { hasAwningAt, findAwningNear, sampleFlow } = frame.flow
  const { ev, slot, nomX, nomZ, y, rtReact } = pr
  const { seed, down, hx, hz } = ev
  let { mode, panicRole, panicThreat, panicEnv, crouched, rainSheltered, carYield, threat,
    prefVx, prefVz, maxSpeed, flags, shockDown } = pr
  const cold = pedTable.cold[slot]
  const sx = pedTable.x[slot], sy = pedTable.y[slot], sz = pedTable.z[slot]

  if (o.shocks.length && down <= 0.3) {
    for (let si = o.shocks.length - 1; si >= 0; si--) {
      const sh = o.shocks[si]
      if (sh.kind === 'gunshot') continue
      const age = t - sh.t
      if (age > 6.5) break
      if (age < 0) continue
      const d3 = Math.hypot(sx - sh.at[0], sz - sh.at[2], (sy + 9) - sh.at[1])
      const close = sh.radius * 2.5 + 10
      if (d3 < close) {
        const heldDur = 4.4 + 1.4 * chance(seed, 31)
        if (age < heldDur) shockDown = Math.max(shockDown, ease(age / 0.3) * (1 - ease((age - heldDur + 1.2) / 1.2)))
      }
    }
  }
  const effDown = Math.max(down, shockDown)

  let perimeterWait = false
  if (activeThreats.length && effDown <= 0.3) {
    let bestTh: ActiveThreat | null = null, bestRatio = 1, bestDist = Infinity
    const hysteresisPad = (pedTable.flags[slot] & PF_HAS_PANIC_AT) !== 0 ? 32 : 0
    for (let ti = 0; ti < activeThreats.length; ti++) {
      const th = activeThreats[ti]
      const d = Math.hypot(sx - th.x, sz - th.z)
      if (d < th.radius + hysteresisPad && Math.abs(sy - th.y) < 80) {
        const ratio = d / (th.radius + hysteresisPad)
        if (ratio < bestRatio) { bestRatio = ratio; bestTh = th; bestDist = d }
      }
    }
    if (bestTh) {
      const wasShot = down > 0.05 || Boolean(o.injured?.(seed))
      panicThreat = bestTh
      const maxAge = bestTh.maxAge
      panicEnv = ease(bestTh.age / 0.25) * (1 - ease((bestTh.age - (maxAge - 3)) / 3))
      const u = chance(seed, 513)
      panicRole = wasShot
        ? (u < 0.35 ? 'shelter' : 'flee')
        : (u < 0.45 ? 'flee' : u < 0.65 ? 'shelter' : u < 0.90 ? 'film' : 'glance')
      mode = panicRole
      panicCounts[panicRole]++
      if ((pedTable.flags[slot] & PF_HAS_PANIC_AT) === 0) {
        pedTable.flags[slot] |= PF_HAS_PANIC_AT
        pedTable.panicAt[slot] = seconds
      }

      if (panicRole === 'flee') {
        pedTable.flags[slot] &= ~PF_CROUCHED
        if (bestDist >= bestTh.radius) {
          prefVx = 0; prefVz = 0; maxSpeed = 10
          flags = 0
          perimeterWait = true
        } else {
          const [fx, fz] = sampleFlow(sx, sy, sz, bestTh)
          maxSpeed = Math.max(25, ev.speed * 1.7)
          prefVx = fx * maxSpeed
          prefVz = fz * maxSpeed
          flags = frame.flow.flowSpansActive > 0 ? 0 : CROWD_FLAG_IGNORE_WORLD
        }
      } else if (panicRole === 'shelter') {
        flags = 0
        if (cold.coverSpot === undefined) {
          cold.coverSpot = findAwningNear(Math.round(sx), Math.round(sy), Math.round(sz))
        }
        if (cold.coverSpot) {
          const cdx = cold.coverSpot.x - sx, cdz = cold.coverSpot.z - sz, cd = Math.hypot(cdx, cdz)
          const wasCrouched = (pedTable.flags[slot] & PF_CROUCHED) !== 0
          const stayCrouched = wasCrouched ? cd <= 10 : cd <= 5
          if (stayCrouched) pedTable.flags[slot] |= PF_CROUCHED
          else pedTable.flags[slot] &= ~PF_CROUCHED
          if (!stayCrouched) {
            maxSpeed = Math.max(20, ev.speed * 1.4)
            const spd = rvoDt > 0 ? Math.min(maxSpeed, cd / rvoDt) : 0
            prefVx = (cdx / cd) * spd
            prefVz = (cdz / cd) * spd
          } else {
            prefVx = 0; prefVz = 0; maxSpeed = 10; crouched = true
          }
        } else {
          prefVx = 0; prefVz = 0; maxSpeed = 10; crouched = true
          pedTable.flags[slot] |= PF_CROUCHED
        }
      } else if (panicRole === 'film') {
        flags = 0
        pedTable.flags[slot] &= ~PF_CROUCHED
        const fdx = sx - bestTh.x, fdz = sz - bestTh.z, fd = Math.hypot(fdx, fdz) || 1
        if (fd < 72) {
          maxSpeed = 18
          prefVx = (fdx / fd) * 16
          prefVz = (fdz / fd) * 16
        } else {
          prefVx = 0; prefVz = 0; maxSpeed = 10
        }
      } else {
        flags = 0
        pedTable.flags[slot] &= ~PF_CROUCHED
        if (bestTh.age < 3.5) {
          prefVx = 0; prefVz = 0; maxSpeed = 10
        } else {
          const routeVx = !ev.frozen && ev.walking > 0.05 ? hx * ev.speed : 0
          const routeVz = !ev.frozen && ev.walking > 0.05 ? hz * ev.speed : 0
          prefVx = routeVx + (nomX - sx) * 2.5
          prefVz = routeVz + (nomZ - sz) * 2.5
        }
      }
    } else {
      cold.coverSpot = undefined
      pedTable.flags[slot] &= ~(PF_HAS_PANIC_AT | PF_CROUCHED)
    }
  } else {
    cold.coverSpot = undefined
    pedTable.flags[slot] &= ~(PF_HAS_PANIC_AT | PF_CROUCHED)
  }

  const prevYieldAction = cold.yieldAction
  // A fast car is a threat from further off than the first ring goes: the player's own camera is behind it.
  if (!panicRole && effDown <= 0.3 && (lod === 1 || lod === 2 && (fastCars || cold.threat)) && rollingCars.length > 0) {
    const nomRouteVx = !ev.frozen && ev.walking > 0.05 ? hx * ev.speed : 0
    const nomRouteVz = !ev.frozen && ev.walking > 0.05 ? hz * ev.speed : 0
    const wantVx = nomRouteVx + (nomX - sx) * YIELD_ROUTE_PULL_PER_S
    const wantVz = nomRouteVz + (nomZ - sz) * YIELD_ROUTE_PULL_PER_S
    // No faster than they walk: the pull back to their route from a step aside is not where they will be.
    const walk = Math.min(1, Math.max(16, ev.speed * 1.35) / Math.max(1e-6, Math.hypot(wantVx, wantVz)))
    const known = fastCars || cold.threat ? evaluateCarThreat(
      sx, sy, sz, wantVx * walk, wantVz * walk, pedTable.yaw[slot], PED_RVO_RADIUS, chance(seed, 631), rollingCars,
      seconds, dt, cold.threat, probeYieldClearance, (c) => seesCar(sx, sy, sz, c), (x, z) => graph.inLane(x, z, 0),
    ) : null
    cold.threat = known?.state
    threat = known?.threat ?? null
    const acts = threat !== null && threat.stage !== 'look'
    if (!acts && lod === 1) carYield = evaluateRollingCarYield(
      sx, sy, sz, wantVx, wantVz, PED_RVO_RADIUS, rollingCars,
      cold.yieldCarId, cold.yieldSide, cold.yieldAction,
      probeYieldClearance,
    )
    if (threat && acts) {
      mode = 'yield'
      cold.yieldCarId = threat.carId
      cold.yieldSide = undefined
      cold.yieldAction = threat.stage === 'escape' ? 'step' : 'wait'
      pedTable.flags[slot] &= ~PF_HAS_YIELD_UNTIL
      flags = CROWD_FLAG_IGNORE_WORLD
      prefVx = threat.dirX * threat.pace
      prefVz = threat.dirZ * threat.pace
      maxSpeed = Math.max(10, threat.pace)
    } else if (carYield) {
      mode = 'yield'
      cold.yieldCarId = carYield.carId
      cold.yieldSide = carYield.side
      cold.yieldAction = carYield.action
      pedTable.flags[slot] &= ~PF_HAS_YIELD_UNTIL
      flags = CROWD_FLAG_IGNORE_WORLD
      if (carYield.action === 'step') {
        maxSpeed = Math.max(24, ev.speed * 1.8)
        prefVx = carYield.dirX * maxSpeed
        prefVz = carYield.dirZ * maxSpeed
      } else {
        prefVx = 0; prefVz = 0; maxSpeed = 10
      }
    } else {
      cold.yieldCarId = undefined
      cold.yieldSide = undefined
      cold.yieldAction = undefined
    }
  } else {
    cold.yieldCarId = undefined
    cold.yieldSide = undefined
    cold.yieldAction = undefined
    cold.threat = undefined
  }

  if (!panicRole && mode !== 'yield' && rain > 0.3 && down <= 0.3 && !ev.crossing && ev.kind !== 1 && !rtReact && chance(seed, 521) < 0.82) {
    if (cold.rainSpot === undefined) {
      const baseAwning = findAwningNear(Math.round(nomX), Math.round(y), Math.round(nomZ))
      if (baseAwning) {
        const ang = chance(seed, 523) * Math.PI * 2
        const offR = 3 + chance(seed, 524) * 7
        const rx = Math.round(baseAwning.x + Math.cos(ang) * offR)
        const rz = Math.round(baseAwning.z + Math.sin(ang) * offR)
        const ry = !graph.inLane(rx, rz, 6) ? hasAwningAt(rx, rz, baseAwning.y) : null
        cold.rainSpot = ry !== null ? { x: rx, z: rz, y: ry } : baseAwning
      } else {
        cold.rainSpot = null
      }
    }
    if (cold.rainSpot) {
      mode = 'rain'
      flags = 0
      const adx = cold.rainSpot.x - sx, adz = cold.rainSpot.z - sz, ad = Math.hypot(adx, adz)
      if (ad > 6 && hasAwningAt(sx, sz, sy) === null) {
        maxSpeed = Math.max(16, ev.speed * 1.25)
        const spd = rvoDt > 0 ? Math.min(maxSpeed, ad / rvoDt) : 0
        prefVx = (adx / ad) * spd
        prefVz = (adz / ad) * spd
      } else {
        prefVx = 0; prefVz = 0; maxSpeed = 10
        rainSheltered = true
        frame.rainShelteredNow++
      }
    }
  } else if (rain <= 0.3) {
    cold.rainSpot = undefined
  }

  pr.mode = mode
  pr.panicRole = panicRole
  pr.panicThreat = panicThreat
  pr.panicEnv = panicEnv
  pr.crouched = crouched
  pr.rainSheltered = rainSheltered
  pr.carYield = carYield
  pr.threat = threat
  pr.prefVx = prefVx
  pr.prefVz = prefVz
  pr.maxSpeed = maxSpeed
  pr.flags = flags
  pr.shockDown = shockDown

  if (mode === 'walk') {
    if (effDown > 0.3) {
      pr.prefVx = 0; pr.prefVz = 0; pr.maxSpeed = 0; pr.flags = CROWD_FLAG_STATIC
    } else {
      steerWalk(frame, pr, distNom)
    }
  }
  return limitMotion(frame, pr, perimeterWait, cold.yieldAction !== prevYieldAction)
}

/** Reset the stuck timer on a change of intent, then enforce the turn and acceleration limits. */
function limitMotion(frame: PedFrame, pr: PedPrep, perimeterWait: boolean, yieldChanged: boolean): PedMode {
  const { pedTable, seconds, dt, wasmRvo } = frame
  const { isPedSpotClear } = frame.obstacles
  const { slot, mode, flags, ev: { seed } } = pr
  let { prefVx, prefVz, maxSpeed } = pr
  const cold = pedTable.cold[slot]
  const sx = pedTable.x[slot], sy = pedTable.y[slot], sz = pedTable.z[slot]
  const prevMode = pedTable.getMode(slot)
  if (prevMode !== mode || (mode === 'yield' && yieldChanged)) {
    pedTable.anchorX[slot] = sx
    pedTable.anchorZ[slot] = sz
    pedTable.anchorAt[slot] = seconds
    const pHyp = Math.hypot(prefVx, prefVz)
    pedTable.netSpeed[slot] = pHyp > 2 ? Math.min(maxSpeed, pHyp) : 0
    pedTable.stuckS[slot] = 0
    pedTable.flags[slot] &= ~PF_HAS_YIELD_UNTIL
  }

  if (mode !== 'yield' && (flags & CROWD_FLAG_STATIC) === 0 && !perimeterWait) {
    if ((pedTable.flags[slot] & PF_HAS_YIELD_UNTIL) !== 0 && seconds < pedTable.yieldUntil[slot]) {
      prefVx = 0; prefVz = 0; maxSpeed = 10
    } else {
      pedTable.flags[slot] &= ~PF_HAS_YIELD_UNTIL
      const pMag = Math.hypot(prefVx, prefVz)
      if (pedTable.stuckS[slot] >= 2.2 && pMag > 2.0) {
        pedTable.flags[slot] |= PF_HAS_YIELD_UNTIL
        pedTable.yieldUntil[slot] = seconds + 2.5
        pedTable.stuckS[slot] = 0
        prefVx = 0; prefVz = 0; maxSpeed = 10
      } else if (pedTable.stuckS[slot] >= 0.9 && pMag > 2.0 && cold.avoidSign === undefined) {
        if (cold.detourSign === undefined) {
          const ux = prefVx / pMag, uz = prefVz / pMag
          const lClear = isPedSpotClear(sx - uz * 8, sy, sz + ux * 8, true, 1.4)
          const rClear = isPedSpotClear(sx + uz * 8, sy, sz - ux * 8, true, 1.4)
          cold.detourSign = !lClear && rClear ? -1 : !rClear && lClear ? 1 : (chance(seed, 611) < 0.5 ? 1 : -1)
        } else if (pedTable.stuckS[slot] >= 1.65) {
          cold.detourSign = -cold.detourSign
        }
        const ang = cold.detourSign * 1.25
        const ca = Math.cos(ang), sa = Math.sin(ang)
        const nvx = prefVx * ca - prefVz * sa
        const nvz = prefVx * sa + prefVz * ca
        prefVx = nvx; prefVz = nvz
      } else if (pedTable.stuckS[slot] < 0.3) {
        cold.detourSign = undefined
      }
    }
  }

  const off = cold.setsOff
  // (Without the crowd's own steps they go along their route whichever way they are told to.)
  if (off && (!wasmRvo || mode !== 'walk' || (flags & CROWD_FLAG_STATIC) !== 0 || seconds < off.since || seconds - off.since > SETS_OFF_MOST)) cold.setsOff = undefined
  else if (off && dt > 1e-4) {
    // Going the way they face: their route at once, at a walk, had both shoes slide along under them.
    const pace = Math.min(maxSpeed, Math.hypot(prefVx, prefVz))
    if (pace <= 2) cold.setsOff = undefined
    else {
      // (On their way from the first frame, as after any other halt: they stood there until then.)
      if (seconds - off.since < SETS_OFF_IN) pedTable.netSpeed[slot] = Math.max(pedTable.netSpeed[slot], pace)
      let by = Math.atan2(prefVx, -prefVz) - off.yaw
      by -= Math.round(by / (Math.PI * 2)) * Math.PI * 2
      const most = SETS_OFF_TURN * dt
      off.yaw += Math.max(-most, Math.min(most, by))
      const goes = pace * Math.min(1, (seconds - off.since) / SETS_OFF_IN) * Math.max(SETS_OFF_LEAST, Math.cos(by))
      prefVx = Math.sin(off.yaw) * goes; prefVz = -Math.cos(off.yaw) * goes
      if (Math.abs(by) < SET_OFF && seconds - off.since > SETS_OFF_IN) cold.setsOff = undefined
    }
  }

  if (mode === 'walk' && dt > 1e-4 && (flags & CROWD_FLAG_STATIC) === 0) {
    const pMag = Math.hypot(prefVx, prefVz)
    const cPrefVx = pMag > maxSpeed && pMag > 1e-4 ? (prefVx * maxSpeed) / pMag : prefVx
    const cPrefVz = pMag > maxSpeed && pMag > 1e-4 ? (prefVz * maxSpeed) / pMag : prefVz
    const dvx = cPrefVx - pedTable.prefVx[slot], dvz = cPrefVz - pedTable.prefVz[slot]
    const dv = Math.hypot(dvx, dvz)
    const maxDv = 68 * dt
    if (dv > maxDv && dv > 1e-4) {
      prefVx = pedTable.prefVx[slot] + (dvx * maxDv) / dv
      prefVz = pedTable.prefVz[slot] + (dvz * maxDv) / dv
    } else {
      prefVx = cPrefVx
      prefVz = cPrefVz
    }
  }
  // (Asked again with no time gone by, nothing about them changes.)
  if (dt > 1e-4) {
    pedTable.prefVx[slot] = prefVx
    pedTable.prefVz[slot] = prefVz
  }

  if (dt <= 1e-4 && (flags & CROWD_FLAG_STATIC) === 0) {
    prefVx = 0; prefVz = 0
  }

  pr.prefVx = prefVx
  pr.prefVz = prefVz
  pr.maxSpeed = maxSpeed
  return prevMode
}
