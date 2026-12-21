import { chance } from '../../../engine/page/residents.ts'
import type { EvaluatedPedestrian } from '../../../engine/sf-walks.mjs'
import { CROWD_FLAG_IGNORE_WORLD, CROWD_FLAG_STATIC, PED_RVO_RADIUS, ease, type Car } from './types.ts'
import { vehicleRtStuckOf } from './vehicles.ts'
import type { PedFrame, PedPrep } from './ped-frame.ts'
import { AWNING_DIRS } from './ped-flow.ts'
import { chooseMotion } from './ped-intent.ts'

const aside = (x: number, z: number, high: number, hx: number, hz: number, bodies: readonly (readonly [number, number, number])[]) => {
  let step = 0
  const ix = -hz, iz = hx
  for (const b of bodies) {
    const dx = b[0] - x, dz = b[2] - z
    if (Math.abs(dx) > 36 || Math.abs(dz) > 36 || Math.abs(b[1] - high) > 25) continue
    const ahead = dx * hx + dz * hz, across = dx * ix + dz * iz
    const near = ease((ahead + 22) / 18) * (1 - ease((ahead - 8) / 28))
    if (near <= 0 || Math.abs(across) >= 7) continue
    step -= (across > -1 ? 1 : -1) * (7 - Math.abs(across)) * near
  }
  return Math.max(-12, Math.min(12, step))
}

/** Trace a curb-safe approach once when somebody stops to watch a stuck car. */
function gatherPath(frame: PedFrame, ev: EvaluatedPedestrian, bestC: Car, high: number) {
  const { graph, o } = frame
  const { x, z, seed } = ev
  const curbSafe = (tx: number, tz: number, curY: number): number | null => {
    if (graph.inLane(tx, tz, 7)) return null
    const ix = Math.round(tx), iz = Math.round(tz), fy = graph.feetAt(tx, tz)
    if (Math.abs(fy - curY) > 4 || Math.abs(fy - bestC.y) >= 35) return null
    const groundCell = o.land.world_kind(ix, fy - 1, iz)
    const groundMat = groundCell & 15
    if (groundMat === 6 || groundMat === 12 || groundMat === 5 || groundMat === 4 || (groundCell & 16) !== 0 || (groundMat === 7 && (groundCell >> 8) === 2)) return null
    return o.land.world_kind(ix, fy + 6, iz) === 0
      && o.land.world_kind(ix, fy + 10, iz) === 0
      && o.land.world_kind(ix, fy + 14, iz) === 0
      ? fy
      : null
  }
  const openSky = (tx: number, tz: number) => {
    const ix = Math.round(tx), iz = Math.round(tz), fy = graph.feetAt(tx, tz)
    for (let yy = 18; yy <= 40; yy += 4) if (o.land.world_kind(ix, fy + yy, iz) !== 0) return false
    return true
  }
  const cfx = Math.cos(bestC.heading), cfz = Math.sin(bestC.heading)
  const alongOff = (chance(seed, 74) - 0.5) * 44
  const tgtX = bestC.x + cfx * alongOff, tgtZ = bestC.z + cfz * alongOff
  let cx = x, cz = z, curY = high, walked = 0
  const path: [number, number][] = [[0, 0]]
  const STEP = 4
  for (let s = 0; s < 35; s++) {
    const toCar = Math.hypot(bestC.x - cx, bestC.z - cz)
    const tdx = tgtX - cx, tdz = tgtZ - cz, toTgt = Math.hypot(tdx, tdz)
    if (toCar <= 44 || toTgt <= 10) break
    if (walked >= 24 && toCar <= 58 && openSky(cx, cz)) break
    const ux = tdx / toTgt, uz = tdz / toTgt
    const parSign = (tdx * cfx + tdz * cfz) >= 0 ? 1 : -1
    const px = cfx * parSign, pz = cfz * parSign
    const bx = ux + px, bz = uz + pz, bl = Math.hypot(bx, bz) || 1
    const c35 = 0.819152, s35 = 0.573576, c65 = 0.422618, s65 = 0.906308
    const dirs: readonly [number, number][] = [
      [ux, uz],
      [bx / bl, bz / bl],
      [px, pz],
      [ux * c35 - uz * s35, ux * s35 + uz * c35],
      [ux * c35 + uz * s35, -ux * s35 + uz * c35],
      [ux * c65 - uz * s65, ux * s65 + uz * c65],
      [ux * c65 + uz * s65, -ux * s65 + uz * c65],
    ]
    let moved = false
    for (let di = 0; di < dirs.length; di++) {
      const nx = cx + dirs[di][0] * STEP, nz = cz + dirs[di][1] * STEP
      if (Math.hypot(tgtX - nx, tgtZ - nz) >= toTgt - 0.8) continue
      if (Math.hypot(bestC.x - nx, bestC.z - nz) < 40) continue
      const nfy = curbSafe(nx, nz, curY)
      if (nfy === null) continue
      cx = nx; cz = nz; curY = nfy; walked += STEP
      path.push([cx - x, cz - z])
      moved = true; break
    }
    if (!moved) break
  }
  return { path, dist: walked }
}

/** Apply local reactions, retain diverged slots and queue walkers for the solver.
 * Without a solver slot, integrate motion here in the same pedestrian order. */
export function preparePedestrians(frame: PedFrame, people: readonly EvaluatedPedestrian[]) {
  const { o, graph, pedTable, held, watching, eye, bodies, seconds, t, dt, simTime, activeThreats, activeHorn,
    nearMissCues, stuckRT, pausedGap, rewound, prevSeconds, prevFolkClock, folkPass, wasmRvo, separateFromBodies,
    preps, rvoIndices, maxRvoPeds } = frame
  const { isPedSpotClear, propPush } = frame.obstacles
  for (let idx = 0; idx < people.length; idx++) {
    const ev = people[idx]
    const { seed, down, flinch, lod } = ev
    let x = ev.x, z = ev.z, y = ev.at[1], yaw = ev.yaw
    const gNom = graph.groundAt(x, z)
    if (!Number.isFinite(y) || y <= -25 || !Number.isFinite(gNom) || gNom <= -25) continue
    y = graph.clampPedY(y, x, z, 10)
    const hx = ev.hx, hz = ev.hz
    const lies = lod <= 2 ? o.lying?.(seed) ?? null : null
    if (lies) {
      // Down in the road, or getting up off it: there they are, whatever goes on about them, and their route waits.
      const hold = watching.get(seed)
      if (!hold || hold.car !== null || hold.left !== undefined) watching.set(seed, { car: null, when: ev.routeTime, seen: seconds })
      held.delete(seed)
      const [lx, , lz] = lies.at, was = pedTable.slotOfSeed(seed)
      const ly = graph.clampPedY(Math.max(graph.groundAt(lx, lz) + 1, Math.min(lies.at[1], graph.feetAt(lx, lz))), lx, lz, 10)
      const facing = lies.yaw ?? (was >= 0 ? pedTable.yaw[was] : yaw)
      const slot = pedTable.upsert({ seed, x: lx, y: ly, z: lz, vx: 0, vz: 0, seen: seconds, clock: t, r2Pass: folkPass, mode: 'walk', yaw: facing, netSpeed: 0, prefVx: 0, prefVz: 0 }).slot
      pedTable.cold[slot].setsOff = { yaw: facing, since: seconds }
      pedTable.cold[slot].behind = true
      preps.push({
        ev, slot, x: lx, y: ly, z: lz, yaw: facing, nomX: x, nomZ: z, prefVx: 0, prefVz: 0, maxSpeed: 0, flags: CROWD_FLAG_STATIC,
        mode: 'walk', panicRole: null, panicThreat: null, panicEnv: 0, crouched: false, rainSheltered: false, carYield: null, threat: null,
        hornFlinch: 0, hornTurn: 0, hornToward: 0, hornGlance: 0, rtReact: null, shockDown: 0, movedSpeed: 0, lies: true,
      })
      continue
    }
    let hornFlinch = 0, hornTurn = 0, hornToward = 0, hornGlance = 0
    let rtReact: PedPrep['rtReact'] = null
    let hdx = 0, hdz = 0, rtdx = 0, rtdz = 0
    let want = 0

    if (lod === 1) {
      const high = graph.feetAt(x, z)
      if (!wasmRvo) want = bodies.length && !down ? aside(x, z, high, hx, hz, bodies) : 0
      if (activeHorn && !down) {
        const dx = x - activeHorn.x, dz = z - activeHorn.z, d = Math.hypot(dx, dz)
        if (d < 140 && Math.abs(high - activeHorn.y) < 30) {
          const age = simTime - activeHorn.t
          const nearness = 1 - ease((d - 30) / 110)
          hornFlinch = ease(age / 0.14) * (1 - ease((age - 0.55) / 0.85)) * nearness * 0.65
          hornToward = Math.atan2(activeHorn.x - x, -(activeHorn.z - z))
          const turnEnv = ease(age / 0.18) * (1 - ease((age - 1.4) / 1.1))
          if (d < 95) hornTurn = 0.65 * turnEnv * nearness
          else hornGlance = turnEnv * nearness
          const ahead = dx * activeHorn.fx + dz * activeHorn.fz
          const lat = dx * (-activeHorn.fz) + dz * activeHorn.fx
          if (ahead > -25 && ahead < 140 && Math.abs(lat) < 55) {
            const sideSign = lat >= 0 ? 1 : -1
            const clear = (1 - ease((Math.abs(lat) - 16) / 39)) * ease(age / 0.22) * (1 - ease((age - 1.55) / 1.0)) * 14
            hdx = -activeHorn.fz * sideSign * clear
            hdz = activeHorn.fx * sideSign * clear
          }
        }
      }
      if (nearMissCues.length && !down) {
        for (let ci = 0; ci < nearMissCues.length; ci++) {
          const cue = nearMissCues[ci]
          const age = simTime - cue.at
          if (age < 0 || age > 2.2) continue
          const distC = Math.hypot(x - cue.pedX, z - cue.pedZ)
          if (distC > 38) continue
          const nearEnv = 1 - ease((distC - 12) / 26)
          const flinchEnv = ease(age / 0.12) * (1 - ease((age - 0.55) / 0.9)) * cue.severity * nearEnv * 0.85
          if (flinchEnv > hornFlinch) {
            hornFlinch = flinchEnv
            hornToward = Math.atan2(cue.carX - x, -(cue.carZ - z))
            hornGlance = Math.max(hornGlance, Math.min(1, flinchEnv * 1.1))
          }
          const stepAmt = ease(age / 0.16) * (1 - ease((age - 0.75) / 1.1)) * (10 + 10 * cue.severity) * nearEnv
          hdx += cue.stepDirX * stepAmt
          hdz += cue.stepDirZ * stepAmt
        }
      }
    }

    if (lod <= 2 && stuckRT.length && !down && !flinch && !ev.crossing && !activeThreats.length) {
      const high = graph.feetAt(x, z)
      let bestD = 280, bestC: Car | null = null
      for (const sc of stuckRT) {
        const d = Math.hypot(sc.x - x, sc.z - z)
        if (d < bestD && Math.abs(sc.y - high) < 40) { bestD = d; bestC = sc }
      }
      if (bestC) {
        const rtSt = vehicleRtStuckOf(bestC.lifecycle)!
        const age = simTime - rtSt.at
        const env = ease((age - 0.5) / 0.7) * (1 - ease((bestD - 200) / 80))
        if (env > 0.05) {
          rtReact = { car: bestC, env, toward: Math.atan2(bestC.x - x, -(bestC.z - z)), dist: bestD }
          let watch = watching.get(seed)
          if (!watch || watch.car !== bestC.id || watch.left !== undefined) {
            watch = { car: bestC.id, when: ev.routeTime, seen: seconds }
            watching.set(seed, watch)
          }
          if (!watch.gather) {
            watch.gather = gatherPath(frame, ev, bestC, high)
          }
          if (watch.gather.dist > 0.5 && watch.gather.path.length > 1) {
            const moveDur = Math.max(0.9, watch.gather.dist / 30)
            const moveEnv = ease((age - 0.35) / moveDur)
            const lastIdx = watch.gather.path.length - 1
            const pos = moveEnv * lastIdx
            const i0 = Math.min(lastIdx, Math.floor(pos))
            const i1 = Math.min(lastIdx, i0 + 1)
            const frac = pos - i0
            rtdx = watch.gather.path[i0][0] + (watch.gather.path[i1][0] - watch.gather.path[i0][0]) * frac
            rtdz = watch.gather.path[i0][1] + (watch.gather.path[i1][1] - watch.gather.path[i0][1]) * frac
          }
        }
      }
    }

    const nomX = x + hdx + rtdx
    const nomZ = z + hdz + rtdz
    const isSlotClockJump = (slotIdx: number): boolean =>
      pausedGap
        ? Math.abs((t - prevFolkClock) - (seconds - prevSeconds)) > 1.5
        : Math.abs((t - pedTable.clock[slotIdx]) - (seconds - pedTable.seen[slotIdx])) > 1.0
    let effLod = lod
    if (effLod === 3) {
      const prevSlot = pedTable.slotOfSeed(seed)
      if (prevSlot >= 0) {
        const prevGap = pausedGap ? prevSeconds - pedTable.seen[prevSlot] : seconds - pedTable.seen[prevSlot]
        const prevDist = Math.hypot(pedTable.x[prevSlot] - nomX, pedTable.z[prevSlot] - nomZ)
        const prevDistEye = Math.hypot(pedTable.x[prevSlot] - eye[0], pedTable.z[prevSlot] - eye[2])
        const prevGround = graph.groundAt(pedTable.x[prevSlot], pedTable.z[prevSlot])
        const prevSettled = pedTable.getMode(prevSlot) === 'walk' && prevDist <= 2.0
        // Keep diverged / visible walkers in Ring 2 across brief stalls, Ring 3 caps, or 1-frame misses; only retire once back on-route or far off-camera.
        const keepSlot = !rewound
          && !isSlotClockJump(prevSlot)
          && seconds >= pedTable.seen[prevSlot] - 0.5
          && !prevSettled
          && Number.isFinite(prevGround) && prevGround > -25
          && (prevDistEye <= 750 || (prevGap <= 4.0 && prevDist <= 800))
        if (keepSlot) {
          effLod = 2
          ev.lod = 2
        } else {
          pedTable.freeSlot(prevSlot)
        }
      }
    }

    const pr: PedPrep = {
      ev, slot: -1, x, y, z, yaw, nomX, nomZ, prefVx: 0, prefVz: 0, maxSpeed: Math.max(16, ev.speed * 1.35),
      flags: CROWD_FLAG_IGNORE_WORLD, mode: 'walk', panicRole: null, panicThreat: null, panicEnv: 0,
      crouched: false, rainSheltered: false, carYield: null, threat: null,
      hornFlinch, hornTurn, hornToward, hornGlance, rtReact, shockDown: 0, movedSpeed: ev.speed, lies: false,
    }
    if (effLod <= 2) {
      let slot = pedTable.slotOfSeed(seed)
      const distNom = slot >= 0 ? Math.hypot(pedTable.x[slot] - nomX, pedTable.z[slot] - nomZ) : 0
      const distEye = slot >= 0 ? Math.hypot(pedTable.x[slot] - eye[0], pedTable.z[slot] - eye[2]) : Infinity
      const clockJump = slot >= 0 ? isSlotClockJump(slot) : false
      const gapSinceSeen = slot >= 0 ? (pausedGap ? prevSeconds - pedTable.seen[slot] : seconds - pedTable.seen[slot]) : Infinity
      const stGround = slot >= 0 ? graph.groundAt(pedTable.x[slot], pedTable.z[slot]) : gNom
      // Never teleport an active nearby walker back to its nominal route across frame-stall gaps or >80 m diversions.
      const farAbandoned = distEye > 750 && (gapSinceSeen > 4.0 || distNom > 800)
      const stale = slot < 0 || rewound || clockJump || seconds < pedTable.seen[slot] - 0.5 || farAbandoned || !Number.isFinite(stGround) || stGround <= -25
      if (stale) {
        let sx = nomX, sz = nomZ
        const gNomPos = graph.groundAt(sx, sz)
        let sy = Number.isFinite(gNomPos) && gNomPos > -25
          ? ((sx === x && sz === z) ? y : Math.max(gNomPos + 1, graph.feetAt(sx, sz)))
          : (sx = x, sz = z, y)
        if (effLod === 1 && !isPedSpotClear(sx, sy, sz, true, 1.3)) {
          outerSpawn: for (const rad of [4, 8, 13, 18]) {
            for (let di = 0; di < AWNING_DIRS.length; di++) {
              const cx = nomX + AWNING_DIRS[di][0] * rad
              const cz = nomZ + AWNING_DIRS[di][1] * rad
              const cg = graph.groundAt(cx, cz)
              if (!Number.isFinite(cg) || cg <= -25) continue
              const cfy = Math.max(cg + 1, graph.feetAt(cx, cz))
              if (Math.abs(cfy - sy) <= 18 && isPedSpotClear(cx, cfy, cz, true, 1.3)) {
                sx = cx; sz = cz; sy = cfy
                break outerSpawn
              }
            }
          }
        }
        const initVx = ev.walking > 0.1 ? hx * ev.speed : 0
        const initVz = ev.walking > 0.1 ? hz * ev.speed : 0
        slot = pedTable.upsert({
          seed,
          x: sx,
          y: sy,
          z: sz,
          vx: initVx,
          vz: initVz,
          seen: seconds,
          clock: t,
          r2Pass: folkPass,
          mode: 'walk',
          yaw: ev.yaw,
          netSpeed: ev.walking > 0.1 ? ev.speed : 0,
          prefVx: initVx,
          prefVz: initVz,
        }).slot
      } else {
        pedTable.seen[slot] = seconds
        pedTable.clock[slot] = t
        pedTable.r2Pass[slot] = folkPass
        pedTable.y[slot] = graph.clampPedY(pedTable.y[slot], pedTable.x[slot], pedTable.z[slot], 10)
      }

      pr.slot = slot
      const prevMode = chooseMotion(frame, pr, lod, distNom)
      const { mode, prefVx, prefVz, maxSpeed, panicRole } = pr
      let movedSpeed = ev.speed
      pedTable.setMode(slot, mode)
      if (wasmRvo && rvoIndices.length < maxRvoPeds) {
        rvoIndices.push(preps.length)
      } else if (wasmRvo) {
        // RVO capacity overflow: integrate smoothly along preferred velocity instead of freezing or snapping.
        if (dt > 1e-4) {
          const prevX = pedTable.x[slot], prevZ = pedTable.z[slot]
          const pLen = Math.hypot(prefVx, prefVz)
          const clamped = pLen > maxSpeed && pLen > 1e-4 ? maxSpeed / pLen : 1
          const vx = prefVx * clamped, vz = prefVz * clamped
          const nx = prevX + vx * dt, nz = prevZ + vz * dt
          const ng = graph.groundAt(nx, nz)
          if (Number.isFinite(ng) && ng > -25) {
            pedTable.x[slot] = nx; pedTable.z[slot] = nz
            pedTable.y[slot] = graph.surfaceFoot(o.land.feet_at(Math.round(nx), Math.round(nz)), ng)
            pedTable.vx[slot] = vx; pedTable.vz[slot] = vz
          } else {
            pedTable.vx[slot] = 0; pedTable.vz[slot] = 0
          }
          movedSpeed = Math.hypot(pedTable.x[slot] - prevX, pedTable.z[slot] - prevZ) / dt
        }
        x = pedTable.x[slot]; z = pedTable.z[slot]; y = pedTable.y[slot]
      } else {
        if (mode !== 'walk') {
          if (dt > 1e-4) {
            const prevX = pedTable.x[slot], prevZ = pedTable.z[slot]
            const pLen = Math.hypot(prefVx, prefVz)
            const clamped = pLen > maxSpeed && pLen > 1e-4 ? maxSpeed / pLen : 1
            pedTable.vx[slot] = prefVx * clamped; pedTable.vz[slot] = prefVz * clamped
            const [tx, tz] = separateFromBodies(prevX + pedTable.vx[slot] * dt, pedTable.y[slot], prevZ + pedTable.vz[slot] * dt, seed, panicRole || activeThreats.length ? 9.5 : 7.0, Math.max(1.5, 22 * dt))
            const ng = graph.groundAt(tx, tz)
            const nfy = Number.isFinite(ng) && ng > -25 ? graph.surfaceFoot(o.land.feet_at(Math.round(tx), Math.round(tz)), ng) : -29
            let hitWall = false
            if (mode === 'yield' && Number.isFinite(ng) && ng > -25 && nfy > -25) {
              const steps = Math.max(1, Math.ceil(Math.hypot(tx - prevX, tz - prevZ)))
              for (let s = 1; s <= steps; s++) {
                const kx = Math.round(prevX + ((tx - prevX) * s) / steps)
                const kz = Math.round(prevZ + ((tz - prevZ) * s) / steps)
                const sfy = graph.surfaceFoot(o.land.feet_at(kx, kz), graph.groundAt(kx, kz))
                if (o.land.world_kind(kx, sfy + 6, kz) !== 0 || o.land.world_kind(kx, sfy + 14, kz) !== 0) { hitWall = true; break }
              }
            }
            if (Number.isFinite(ng) && ng > -25 && !hitWall) {
              pedTable.x[slot] = tx; pedTable.z[slot] = tz; pedTable.y[slot] = nfy
            } else {
              pedTable.vx[slot] = 0; pedTable.vz[slot] = 0
            }
            movedSpeed = Math.hypot(pedTable.x[slot] - prevX, pedTable.z[slot] - prevZ) / dt
          }
          x = pedTable.x[slot]; z = pedTable.z[slot]; y = pedTable.y[slot]
        } else if (dt <= 1e-4 && !stale) {
          pedTable.y[slot] = graph.clampPedY(pedTable.y[slot], pedTable.x[slot], pedTable.z[slot], 10)
          x = pedTable.x[slot]; z = pedTable.z[slot]; y = pedTable.y[slot]
        } else if (lod === 1) {
          const prevX = pedTable.x[slot], prevZ = pedTable.z[slot]
          if (prevMode === 'yield' && !stale) {
            held.set(seed, { x: prevX - x, z: prevZ - z, at: seconds })
          }
          let a = held.get(seed)
          if (want || hdx || hdz || rtdx || rtdz || a) {
            if (!a) held.set(seed, a = { x: 0, z: 0, at: seconds })
            if (seconds - a.at > 1) { a.x = 0; a.z = 0 }
            const tx = -hz * want + hdx + rtdx, tz = hx * want + hdz + rtdz
            const k = 1 - Math.exp(-dt * 9), dx = (tx - a.x) * k, dz = (tz - a.z) * k
            const d = Math.hypot(dx, dz), most = (hdx || hdz || rtdx || rtdz ? 18 : 11) * dt
            a.x += d > most ? (dx * most) / d : dx; a.z += d > most ? (dz * most) / d : dz; a.at = seconds
            x += a.x; z += a.z
            if (!want && !hdx && !hdz && !rtdx && !rtdz && Math.abs(a.x) + Math.abs(a.z) < 0.05) held.delete(seed)
          }
          ;[x, z] = separateFromBodies(x, y, z, seed, panicRole || activeThreats.length ? 9.5 : 7.0, Math.max(1.5, 22 * dt))
          y = graph.smoothFeetAt(x, z, hx, hz, graph.feetAt(x, z))
          pedTable.x[slot] = x; pedTable.z[slot] = z; pedTable.y[slot] = y
          if (dt > 1e-4) {
            pedTable.vx[slot] = (x - prevX) / dt
            pedTable.vz[slot] = (z - prevZ) / dt
            movedSpeed = Math.hypot(pedTable.vx[slot], pedTable.vz[slot])
          }
        } else {
          // Non-Wasm Ring 2: preserve divergence instead of snapping directly to nominal (x, z).
          const prevX = pedTable.x[slot], prevZ = pedTable.z[slot]
          let nx = x, nz = z, ny = y
          if (!stale && dt > 1e-4) {
            const dx = x - prevX, dz = z - prevZ
            const dist = Math.hypot(dx, dz)
            const step = Math.max(maxSpeed, 1) * dt
            if (dist > step && dist > 1e-4) {
              const candX = prevX + (dx * step) / dist
              const candZ = prevZ + (dz * step) / dist
              const cg = graph.groundAt(candX, candZ)
              if (Number.isFinite(cg) && cg > -25) {
                nx = candX; nz = candZ; ny = graph.feetAt(nx, nz)
              } else {
                nx = prevX; nz = prevZ; ny = pedTable.y[slot]
              }
            }
          }
          const prop = o.pushOutProps?.(nx, ny, nz, PED_RVO_RADIUS, propPush)
          if (prop) {
            const px = nx + prop[0], pz = nz + prop[2]
            const pg = graph.groundAt(px, pz)
            if (Number.isFinite(pg) && pg > -25) {
              nx = px
              nz = pz
              ny = graph.feetAt(nx, nz)
            }
          }
          x = nx; z = nz; y = ny
          pedTable.x[slot] = x; pedTable.z[slot] = z; pedTable.y[slot] = y
          if (dt > 1e-4) {
            pedTable.vx[slot] = (x - prevX) / dt
            pedTable.vz[slot] = (z - prevZ) / dt
            movedSpeed = Math.hypot(pedTable.vx[slot], pedTable.vz[slot])
          }
        }
      }
      pr.x = x; pr.y = y; pr.z = z
      pr.movedSpeed = movedSpeed
    }
    preps.push(pr)
  }
}
