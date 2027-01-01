import type { View } from '../../../engine/page/march.ts'
import type { Person } from '../../../engine/page/people.ts'
import { chance } from '../../../engine/page/residents.ts'
import { NAMED as NAMED_MOVES } from '../../../engine/page/moves.ts'
import { carThreatFlinch, type RollingCarYield } from '../../../engine/page/vehicle-pedestrian.ts'
import { ease, mix, type Car, type PanicRole, type StreetOptions } from './types.ts'
import { type PedTable, PF_HAS_PANIC_AT, PF_HAS_YIELD_UNTIL } from './peds.ts'
import type { StreetModelsRender } from './models-render.ts'
import type { StreetWorldGraph } from './world-graph.ts'
import { BACK_WITHIN, OFF_PACE, type PedFrame } from './ped-frame.ts'

/** Pre-impact threat readability (#1812): stepping out of a brisk oncoming car's path raises a defensive flinch,
 * a fast close shave within 0.5 m (`sideGap < 5` cells) at `>= 2.8 m/s` flinches mildly, and calm passing cars
 * (slow crawl or safe lateral clearance) stay at a glance only (`0`). */
export function carYieldFlinch(cy: Pick<RollingCarYield, 'action' | 'urgency' | 'sideGap' | 'speed'> | null): number {
  if (!cy) return 0
  if (cy.action === 'step') {
    return cy.speed >= 20 && cy.urgency > 0.30 && cy.sideGap < 6 ? Math.min(0.85, 0.38 + cy.urgency * 0.50) : 0
  }
  if (cy.sideGap < 5 && cy.speed >= 28 && cy.urgency > 0.65) {
    const closeness = 1 - Math.max(0, cy.sideGap) / 5
    return Math.min(0.62, (cy.urgency - 0.65) * 1.45 * closeness)
  }
  return 0
}

/** How fast somebody turns to a car, and to get out of its way (radians a second). */
const YIELD_TURN = 5, ESCAPE_TURN = 12
/** How fast somebody walking comes round to the way they go (radians a second). */
const WALK_TURN = 8
/** How fast the height somebody near is told at may change where they stand (cells a second), and by half their own pace more. */
const STEPS_UP = 4
/** How far round the head goes to watch a car without the body (radians). */
const NECK = 1.1

/** Stage visible walkers, animation and speech into the reused Person array. */
export function createPedPoses(
  o: StreetOptions, graph: StreetWorldGraph, render: StreetModelsRender, pedTable: PedTable, shown: Person[],
) {
  const crossing: [number, number, number][] = []
  const nearPeds: [number, number][] = []
  let lastCrowdShout = -99, crowdShoutsStat = 0, rtFilmersStat = 0, rtYellersStat = 0

  function speechBubbles(view: View, nearCars: readonly Car[], eye: View['eye']) {
    const bubblePts: [number, number, number, number][] = []
    const rayFree = (tx: number, ty: number, tz: number, pull: number) => {
      const dx = tx - eye[0], dy = ty - eye[1], dz = tz - eye[2]
      const dist = Math.hypot(dx, dy, dz)
      const end = dist - pull
      if (end <= 12) return true
      const steps = Math.min(48, Math.max(10, Math.ceil(end / 4)))
      const uMax = end / dist
      for (let k = 1; k <= steps; k++) {
        const u = 0.06 + (k / steps) * (uMax - 0.06)
        if (u <= 0.05 || u >= uMax) continue
        if (o.land.world_kind(Math.floor(eye[0] + dx * u), Math.floor(eye[1] + dy * u), Math.floor(eye[2] + dz * u)) !== 0) return false
      }
      return true
    }
    const bubblePos = (px: number, py: number, pz: number): [number, number] | null => {
      if (bubblePts.length >= 8) return null
      const dx = px - eye[0], dy = py + 23 - eye[1], dz = pz - eye[2]
      const ahead = dx * view.forward[0] + dy * view.forward[1] + dz * view.forward[2]
      if (ahead < 18) return null
      const sx = (dx * view.right[0] + dy * view.right[1] + dz * view.right[2]) / (ahead * view.tanHalf * 1.78)
      const sy = (dx * view.up[0] + dy * view.up[1] + dz * view.up[2]) / (ahead * view.tanHalf)
      if (Math.abs(sx) > 0.88 || Math.abs(sy) > 0.86) return null
      if (Math.abs(sx) < 0.28 && Math.abs(sy) < 0.28) return null
      for (const b of bubblePts) {
        if (Math.hypot(px - b[0], pz - b[1]) <= 44) return null
        if (Math.abs(sx - b[2]) < 0.44 && Math.abs(sy - b[3]) < 0.26) return null
      }
      const l2 = dx * dx + dz * dz
      if (l2 > 16) {
        for (const c of nearCars) {
          const tc = ((c.x - eye[0]) * dx + (c.z - eye[2]) * dz) / l2
          if (tc <= 0.04 || tc >= 0.96) continue
          const perp = Math.hypot(c.x - (eye[0] + dx * tc), c.z - (eye[2] + dz * tc))
          const rad = Math.max(c.model.long, c.model.wide) * 0.58 + 7
          const rayY = eye[1] + (py + 19 - eye[1]) * tc
          if (perp < rad && rayY < c.y + c.model.size[1] + 10) return null
        }
        for (const h of graph.headsShown) {
          const th = ((h.x - eye[0]) * dx + (h.z - eye[2]) * dz) / l2
          if (th <= 0.04 || th >= 0.96) continue
          const perp = Math.hypot(h.x - (eye[0] + dx * th), h.z - (eye[2] + dz * th))
          if (perp < 11) return null
        }
      }
      if (!rayFree(px, py + 15, pz, 12)) return null
      for (const oy of [20, 26, 32, 38]) {
        for (const ox of [-2, 0, 2]) {
          if (o.land.world_kind(Math.floor(px + view.right[0] * ox), Math.floor(py + oy), Math.floor(pz + view.right[2] * ox)) !== 0) return null
        }
      }
      const pillTall = Math.max(0.038 * 2 * view.tanHalf * ahead, 2.8) * 1.45
      const pillHalfW = Math.max(16, pillTall * 2.5)
      for (const fy of [0.2, 0.8]) {
        const ty = py + 19.5 + pillTall * fy
        for (const fx of [-0.8, 0, 0.8]) {
          const off = pillHalfW * fx
          const tx = px + view.right[0] * off, tz = pz + view.right[2] * off
          if (!rayFree(tx, ty, tz, 22)) return null
        }
        for (const back of [4, 12]) {
          const bx = Math.floor(px + view.forward[0] * back)
          const by = Math.floor(ty + view.forward[1] * back)
          const bz = Math.floor(pz + view.forward[2] * back)
          if (o.land.world_kind(bx, by, bz) !== 0 && o.land.world_kind(bx, by - 12, bz) === 0) return null
        }
      }
      return [sx, sy]
    }
    return { bubblePts, bubblePos }
  }

  function emit(frame: PedFrame, view: View, nearCars: readonly Car[]) {
    const { eye, bodies, seconds, dt, activeThreats, simTime: nowPerf, preps } = frame
    const { bubblePts, bubblePos } = speechBubbles(view, nearCars, eye)

    // Pass 2: finalize orientation, gaze, animation state, and emit Person records.
    let filmersNow = 0, yellersNow = 0
    let n = 0
    crossing.length = 0
    nearPeds.length = 0
    for (let idx = 0; idx < preps.length; idx++) {
      const pr = preps[idx]
      const ev = pr.ev
      const s = pr.slot
      const { seed, down, flinch, turned, frozen, lod } = ev
      const { x, z, rtReact, hornFlinch, hornTurn, hornToward, hornGlance, panicRole, panicThreat, panicEnv } = pr
      const gFinal = graph.groundAt(x, z)
      if (!Number.isFinite(gFinal) || gFinal <= -25 || !Number.isFinite(pr.y) || pr.y <= -25) {
        if (s >= 0) pedTable.deleteBySeed(seed)
        continue
      }
      let y = graph.clampPedY(pr.y, x, z, 10)
      if (y <= -25) {
        if (s >= 0) pedTable.deleteBySeed(seed)
        continue
      }
      if (s >= 0 && y !== pr.y) pedTable.y[s] = y
      if (s >= 0 && lod === 1) {
        // The ground is evened out along the way they go. Somebody who comes round at a crawl by a kerb has that way swing from
        // one frame to the next, and both their shoes went up and down with it by 6 cm at a time.
        const stood = pedTable.cold[s].stood ??= { y, at: -1 }, past = seconds - stood.at
        if (!pr.lies && past >= 0 && past < 0.25 && Math.abs(y - stood.y) < 3) {
          const most = (STEPS_UP + Math.hypot(pedTable.vx[s], pedTable.vz[s]) / 2) * past
          // (Never under ground that has just come up, as a tile does when it loads.)
          y = graph.clampPedY(stood.y + Math.max(-most, Math.min(most, y - stood.y)), x, z, 10)
        }
        stood.y = y; stood.at = seconds
      }
      let yaw = pr.yaw
      let glance = 0

      if (panicRole && panicThreat) {
        const towardThreat = Math.atan2(panicThreat.x - x, -(panicThreat.z - z))
        if (panicRole === 'flee' && s >= 0 && Math.hypot(pedTable.vx[s], pedTable.vz[s]) > 1.5) {
          yaw = Math.atan2(pedTable.vx[s], -pedTable.vz[s])
        } else if (panicRole === 'film') {
          let by = towardThreat - yaw; by -= Math.round(by / (Math.PI * 2)) * Math.PI * 2
          yaw += by * Math.min(1, panicEnv * 1.15)
        } else if (panicRole === 'shelter' && s >= 0 && Math.hypot(pedTable.vx[s], pedTable.vz[s]) > 1.5) {
          yaw = Math.atan2(pedTable.vx[s], -pedTable.vz[s])
        } else if (panicRole === 'glance') {
          let to = towardThreat - yaw; to -= Math.round(to / (Math.PI * 2)) * Math.PI * 2
          glance = Math.max(-1, Math.min(1, to)) * panicEnv
        }
      } else if (pr.mode === 'yield' && (pr.threat || pr.carYield)) {
        const escapes = (pr.threat?.pace ?? 0) > 0, towardCar = pr.threat?.towardCar ?? pr.carYield!.towardCar
        const urgency = pr.threat ? 1 : pr.carYield!.urgency
        const steps = (escapes || pr.carYield?.action === 'step') && s >= 0 && Math.hypot(pedTable.vx[s], pedTable.vz[s]) > 1.5
        if (steps) yaw = Math.atan2(pedTable.vx[s], -pedTable.vz[s])
        else if (s >= 0) {
          // The head follows it, and the body only as far as the neck does not go: the shoes stay where they are.
          let by = towardCar - pedTable.yaw[s]; by -= Math.round(by / (Math.PI * 2)) * Math.PI * 2
          yaw = pedTable.yaw[s] + Math.sign(by) * Math.max(0, Math.abs(by) - NECK)
        }
        // The body turns there from the way it was facing, and walks on from the way it then faces.
        if (s >= 0) {
          let by = yaw - pedTable.yaw[s]; by -= Math.round(by / (Math.PI * 2)) * Math.PI * 2
          const most = (escapes ? ESCAPE_TURN : YIELD_TURN) * Math.max(0, dt)
          yaw = pedTable.yaw[s] += Math.max(-most, Math.min(most, by))
        }
        let to = towardCar - yaw; to -= Math.round(to / (Math.PI * 2)) * Math.PI * 2
        glance = Math.max(-1, Math.min(1, to)) * (steps ? 0.55 + 0.45 * urgency : 1)
      } else if (pr.mode === 'rain' && s >= 0 && Math.hypot(pedTable.vx[s], pedTable.vz[s]) > 1.5) {
        yaw = Math.atan2(pedTable.vx[s], -pedTable.vz[s])
      } else if (s >= 0 && pr.mode === 'walk' && pedTable.cold[s].setsOff && (dt <= 1e-4 || Math.hypot(pr.prefVx, pr.prefVz) > 0.01)) {
        yaw = pedTable.yaw[s] = pedTable.cold[s].setsOff!.yaw
      } else if (lod === 1 || rtReact) {
        if (!turned && !rtReact && !hornTurn && s >= 0 && pr.mode === 'walk') {
          const vSpd = Math.hypot(pedTable.vx[s], pedTable.vz[s])
          const targetYaw = vSpd > 2.5 ? Math.atan2(pedTable.vx[s], -pedTable.vz[s]) : yaw
          const curYaw = pedTable.yaw[s]
          let dyaw = targetYaw - curYaw
          dyaw -= Math.round(dyaw / (Math.PI * 2)) * Math.PI * 2
          const maxTurn = dt > 1e-4 ? (vSpd > 2.5 ? WALK_TURN : 4.0) * Math.max(dt, 1 / 60) : 0
          pedTable.yaw[s] = curYaw + Math.max(-maxTurn, Math.min(maxTurn, dyaw))
          yaw = pedTable.yaw[s]
        } else if (!turned) {
          if (rtReact) { let by = rtReact.toward - yaw; by -= Math.round(by / (Math.PI * 2)) * Math.PI * 2; yaw += by * Math.min(1, rtReact.env * 1.15) }
          else if (hornTurn) { let by = hornToward - yaw; by -= Math.round(by / (Math.PI * 2)) * Math.PI * 2; yaw += by * hornTurn }
          if (s >= 0) pedTable.yaw[s] = yaw
        }
        if (lod === 1 && !rtReact) {
          for (const b of bodies) {
            const dx = b[0] - x, dz = b[2] - z, d = Math.hypot(dx, dz)
            if (d > 32 || d < 1 || Math.abs(b[1] - y) > 25) continue
            let to = Math.atan2(dx, -dz) - yaw
            to -= Math.round(to / (Math.PI * 2)) * Math.PI * 2
            const keen = (1 - ease((d - 12) / 20)) * (1 - ease((Math.abs(to) - 1.3) / 0.9))
            if (Math.abs(to * keen) > Math.abs(glance)) glance = Math.max(-1, Math.min(1, to)) * keen
          }
          if (hornGlance && Math.abs(glance) < 0.2) {
            let to = hornToward - yaw
            to -= Math.round(to / (Math.PI * 2)) * Math.PI * 2
            glance = Math.max(-1, Math.min(1, to)) * hornGlance
          }
        }
      } else if (s >= 0 && pr.mode === 'walk') {
        // Further off they face along their route, and come round to it from wherever a car had them looking.
        let by = yaw - pedTable.yaw[s]; by -= Math.round(by / (Math.PI * 2)) * Math.PI * 2
        const most = WALK_TURN * Math.max(dt, 1 / 60)
        yaw = pedTable.yaw[s] += Math.max(-most, Math.min(most, by))
      }
      // A car coming fast is worth a look before anything else is.
      if (pr.threat?.stage === 'look') {
        let to = pr.threat.towardCar - yaw
        to -= Math.round(to / (Math.PI * 2)) * Math.PI * 2
        glance = Math.max(-1, Math.min(1, to))
      }

      if (s >= 0 && dt > 1e-4) pedTable.cold[s].went = pr.movedSpeed
      const actualSpeed = s >= 0 ? Math.min(Math.hypot(pedTable.vx[s], pedTable.vz[s]), pedTable.cold[s].went ?? pr.movedSpeed) : ev.speed
      const p = (shown[n] ??= { at: [0, 0, 0], yaw: 0, seed: 0, sfResident: true }) as { -readonly [K in keyof Person]: Person[K] }
      const at = (p.at as [number, number, number])
      at[0] = x; at[1] = y; at[2] = z
      p.yaw = yaw; p.seed = seed
      p.sfResident = true
      p.sfSpecialist = undefined
      p.carEntry = undefined
      p.inCar = p.inCabin = undefined
      p.cabinHeight = undefined
      p.cabinHalfW = undefined
      p.cabinFloorOffset = undefined
      p.frame = undefined
      p.stride = ev.stride
      let walkingVal = frozen || pr.shockDown > 0.3 ? 0 : rtReact ? (actualSpeed > 2.0 ? 0.65 : 0) : ev.walking
      let paceVal = ev.speed
      let activityVal = ev.activity
      if (panicRole === 'flee') {
        walkingVal = actualSpeed > 1.5 ? 1 : 0
        paceVal = Math.max(24, actualSpeed)
        activityVal = walkingVal > 0 ? 'fleeing' : 'startled'
      } else if (panicRole === 'shelter') {
        walkingVal = pr.crouched ? 0 : (actualSpeed > 2 ? 1 : 0)
        paceVal = Math.max(ev.speed, actualSpeed)
        activityVal = 'sheltering'
      } else if (panicRole === 'film') {
        walkingVal = actualSpeed > 2 ? 0.6 : 0
        activityVal = 'filming_incident'
      } else if (panicRole === 'glance') {
        walkingVal = panicThreat && panicThreat.age < 3.5 ? 0 : ev.walking
        activityVal = 'startled'
      } else if (pr.mode === 'yield' && (pr.threat || pr.carYield)) {
        walkingVal = (pr.threat ? pr.threat.pace > 0 : pr.carYield!.action === 'step') && actualSpeed > 1.5 ? 1 : 0
        paceVal = walkingVal > 0 ? Math.max(ev.speed, actualSpeed) : ev.speed
        activityVal = pr.threat ? (walkingVal > 0 ? 'fleeing' : pr.threat.stage === 'watch' ? 'yielding_wait' : 'startled') : walkingVal > 0 ? 'yielding_step' : 'yielding_wait'
      } else if (pr.mode === 'rain') {
        walkingVal = pr.rainSheltered ? 0 : (actualSpeed > 1.5 ? 1 : 0)
        activityVal = pr.rainSheltered ? 'sheltering' : 'seeking_shelter'
      }
      // Still on their way to where their route already stands, they walk there. They stood as they would there, and slid.
      const coming = s >= 0 && pr.mode === 'walk' && !panicRole && !frozen && !rtReact && pr.shockDown <= 0.3 && ev.walking < 1
        && actualSpeed > 2 && Math.hypot(x - pr.nomX, z - pr.nomZ) > BACK_WITHIN
      if (coming) walkingVal = 1
      if (s >= 0) {
        const yielding = (pedTable.flags[s] & PF_HAS_YIELD_UNTIL) !== 0 && seconds < pedTable.yieldUntil[s]
        const stalled = ((dt > 1e-4 || pedTable.cold[s].went !== undefined) && actualSpeed < 1.5) || pedTable.netSpeed[s] < 1.2 || pedTable.stuckS[s] >= 1.0 || yielding
        if (stalled) walkingVal = 0
      }
      p.walking = walkingVal
      // Held up, setting off, or catching up with their route, they take the steps that take them there, and not their route's
      // own. Nobody else hurries: passed or pushed aside they go faster for a moment, and are no runners for it.
      if (s >= 0 && pr.mode === 'walk' && !panicRole && walkingVal > 0 && (coming || pedTable.cold[s].behind || actualSpeed < ev.speed - OFF_PACE)) {
        paceVal = actualSpeed
        if (!pedTable.cold[s].setsOff && Math.abs(actualSpeed - ev.speed) <= OFF_PACE && Math.hypot(x - pr.nomX, z - pr.nomZ) <= BACK_WITHIN) pedTable.cold[s].behind = undefined
      }
      p.pace = paceVal
      p.running = paceVal > 16.5 && walkingVal > 0.2 ? Math.min(1, (paceVal - 16.5) / 8) : 0
      p.reading = lod <= 2 && !rtReact && !panicRole && pr.mode !== 'yield' && !coming && ev.still && ev.far && chance(seed, 29) < 0.45 && !hornFlinch ? ease((ev.stood - 2.5) / 1.2) : 0
      const wasShot = Math.max(down, pr.shockDown) > 0.05 || Boolean(o.injured?.(seed))
      p.filming = !wasShot && panicRole === 'film' ? panicEnv : 0
      p.robotaxiId = rtReact?.car.id
      const panicStart = s >= 0 && (pedTable.flags[s] & PF_HAS_PANIC_AT) !== 0 ? pedTable.panicAt[s] : seconds
      p.move = panicRole === 'shelter' && pr.crouched ? { move: NAMED_MOVES.duck, t: Math.max(0.2, seconds - panicStart) } : undefined
      p.name = undefined
      p.says = undefined
      if (rtReact && !panicRole && pr.mode !== 'yield' && !wasShot && activeThreats.length === 0) {
        const svc = render.serviceOf(rtReact.car)
        const isFilmer = chance(seed, 71) < 0.54
        const phaseIdx = Math.floor((nowPerf + chance(seed, 72) * 10) / 5.5)
        if (isFilmer) {
          p.filming = rtReact.env
          filmersNow++
          if (rtReact.dist < 260 && chance(seed, 75 + (phaseIdx % 4)) < 0.72 && svc.filmLines.length) {
            const bp = bubblePos(x, at[1], z)
            if (bp) {
              p.says = svc.filmLines[Math.abs(mix(seed, phaseIdx)) % svc.filmLines.length]
              bubblePts.push([x, z, bp[0], bp[1]])
            }
          }
        } else {
          p.move = { move: NAMED_MOVES.yell, t: (seconds + chance(seed, 73) * 5) % 120 }
          yellersNow++
          const line = svc.yellLines[Math.abs(mix(seed, phaseIdx)) % svc.yellLines.length] ?? 'MOVE IT!'
          if (rtReact.dist < 265 && chance(seed, 76 + (phaseIdx % 4)) < 0.88) {
            const bp = bubblePos(x, at[1], z)
            if (bp) {
              p.says = line
              bubblePts.push([x, z, bp[0], bp[1]])
            }
          }
          const shoutSlot = Math.floor(nowPerf / 2.8)
          if (o.onShout && nowPerf - lastCrowdShout > 2.4 && Math.hypot(x - eye[0], z - eye[2]) < 360 && chance(seed, 79 + (shoutSlot & 15)) < 0.78) {
            lastCrowdShout = nowPerf
            crowdShoutsStat++
            o.onShout({ service: svc.id, serviceName: svc.name, name: `Bystander ${(seed >>> 0) % 64}`, text: line, at: [x, at[1] + 15, z] })
          }
        }
      }
      p.umbrella = pr.rainSheltered ? false : ev.umbrella
      p.time = seconds
      const panicFlinch = panicRole === 'shelter' ? 0.75 * panicEnv : panicRole === 'glance' ? 0.65 * panicEnv : panicRole === 'flee' ? 0.35 * panicEnv : 0
      const cy = pr.mode === 'yield' ? pr.carYield : null
      const yieldFlinch = Math.max(carYieldFlinch(cy), carThreatFlinch(pr.threat))
      p.flinch = Math.max(flinch, hornFlinch, panicFlinch, yieldFlinch)
      p.down = Math.max(down, pr.shockDown)
      p.struck = undefined
      p.glance = glance
      const q = p as { waiting?: boolean; crossing?: boolean; sig?: number; cdx?: number; cdz?: number; lod?: number; archetype?: string; activity?: string; phase?: string; panicRole?: PanicRole; sheltered?: boolean }
      q.waiting = ev.waiting; q.crossing = ev.crossing || undefined; q.sig = ev.sig; q.cdx = ev.cdx; q.cdz = ev.cdz
      q.lod = lod; q.archetype = ev.archetype; q.activity = activityVal; q.phase = ev.phase
      q.panicRole = panicRole ?? undefined
      q.sheltered = pr.rainSheltered || undefined
      const divergedOffRoute = !!(pr.lies || panicRole || (s >= 0 && Math.hypot(x - ev.x, z - ev.z) > 6))
      if (ev.crossing || ev.kind === 1 || (divergedOffRoute && graph.inLane(x, z, 3))) crossing.push([x, at[1], z])
      else if (lod === 1 && !p.down) nearPeds.push([x, z])
      n++
    }
    return { n, filmersNow, yellersNow }
  }

  function reset() {
    lastCrowdShout = -99; crowdShoutsStat = 0; rtFilmersStat = 0; rtYellersStat = 0
  }

  function finish(filmersNow: number, yellersNow: number) {
    rtFilmersStat = filmersNow
    rtYellersStat = yellersNow
  }

  return {
    emit, finish, reset, crossing, nearPeds,
    get reactions() { return { shouts: crowdShoutsStat, filmers: rtFilmersStat, yellers: rtYellersStat } },
  }
}
