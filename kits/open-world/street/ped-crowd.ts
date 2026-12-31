import { RING2_RADIUS } from '../../../engine/sf-walks.mjs'
import { wasmView } from '../../../engine/page/wasm.ts'
import {
  CROWD_FLAGS,
  CROWD_FLAG_STATIC,
  CROWD_MAX_SPEED,
  CROWD_POS_X,
  CROWD_POS_Y,
  CROWD_POS_Z,
  CROWD_PREF_VX,
  CROWD_PREF_VZ,
  CROWD_RADIUS,
  CROWD_VEL_X,
  CROWD_VEL_Z,
  PED_RVO_RADIUS,
} from './types.ts'
import { SpatialHashGrid } from './spatial-grid.ts'
import type { PedFrame, PedPrep } from './ped-frame.ts'
import { pedCarBoxPen } from './ped-obstacles.ts'

/** How fast somebody steps out of a thing that fell on them (cells/s). */
const STEP_OUT = 14

/** How far round somebody down in the road others walk (cells). */
const LIES_RADIUS = 6

/** Batch the Wasm solve, clamp motion against the world, then separate clamped neighbors. */
export function createCrowdSolver() {
  const pedGrid = new SpatialHashGrid(16, 1024, 512, 512)
  const pedQueryScratch: number[] = []
  const carEscapeQueryScratch: number[] = []

  // Restore separation after clamping with a local spatial query for each pedestrian.
  function separateClamped(frame: PedFrame, rvoPedCount: number) {
    const { graph, pedTable, preps, rvoIndices } = frame
    const { isPedSpotClear } = frame.obstacles
    const syncSeparatedY = (p: PedPrep, s: number) => {
      const g = graph.groundAt(pedTable.x[s], pedTable.z[s])
      if (!Number.isFinite(g) || g <= -25) return
      const fy = Math.max(g + 1, graph.feetAt(pedTable.x[s], pedTable.z[s]))
      pedTable.y[s] = fy
      if (p.ev.lod === 1) {
        const spd = Math.hypot(pedTable.vx[s], pedTable.vz[s])
        const ux = spd > 1.5 ? pedTable.vx[s] / spd : p.ev.hx
        const uz = spd > 1.5 ? pedTable.vz[s] / spd : p.ev.hz
        p.y = graph.smoothFeetAt(p.x, p.z, ux, uz, fy)
      } else {
        p.y = fy
      }
    }
    const minPedDist = PED_RVO_RADIUS * 2 + 0.02
    const minPedDistSq = minPedDist * minPedDist
    for (let pass = 0; pass < 2; pass++) {
      pedGrid.clear()
      for (let i = 0; i < rvoPedCount; i++) {
        const pa = preps[rvoIndices[i]]
        if ((pa.flags & CROWD_FLAG_STATIC) !== 0) continue
        pedGrid.insertPoint(i, pedTable.x[pa.slot], pedTable.z[pa.slot])
      }
      let movedAny = false
      for (let i = 0; i < rvoPedCount; i++) {
        const pa = preps[rvoIndices[i]], sa = pa.slot
        if ((pa.flags & CROWD_FLAG_STATIC) !== 0) continue
        const ax0 = pedTable.x[sa], az0 = pedTable.z[sa], ay0 = pedTable.y[sa]
        const nNeighbors = pedGrid.queryRadius(ax0, az0, minPedDist, pedQueryScratch)
        for (let qi = 0; qi < nNeighbors; qi++) {
          const j = pedQueryScratch[qi]
          if (j <= i) continue
          const pb = preps[rvoIndices[j]], sb = pb.slot
          if ((pb.flags & CROWD_FLAG_STATIC) !== 0) continue
          if (Math.abs(ay0 - pedTable.y[sb]) >= 18) continue
          const dx = pedTable.x[sb] - pedTable.x[sa], dz = pedTable.z[sb] - pedTable.z[sa]
          const d2 = dx * dx + dz * dz
          if (d2 >= minPedDistSq) continue
          const d = Math.sqrt(d2)
          const ux = d > 1e-4 ? dx / d : Math.cos(pa.ev.seed)
          const uz = d > 1e-4 ? dz / d : Math.sin(pa.ev.seed)
          const pen = minPedDist - d
          const half = pen * 0.5
          const ax = pedTable.x[sa] - ux * half, az = pedTable.z[sa] - uz * half
          const bx = pedTable.x[sb] + ux * half, bz = pedTable.z[sb] + uz * half
          const aOk = isPedSpotClear(ax, pedTable.y[sa], az, true, 1.3)
          const bOk = isPedSpotClear(bx, pedTable.y[sb], bz, true, 1.3)
          if (aOk && bOk) {
            pedTable.x[sa] = ax; pedTable.z[sa] = az; pa.x = ax; pa.z = az; syncSeparatedY(pa, sa)
            pedTable.x[sb] = bx; pedTable.z[sb] = bz; pb.x = bx; pb.z = bz; syncSeparatedY(pb, sb)
            movedAny = true
          } else if (bOk && isPedSpotClear(pedTable.x[sb] + ux * pen, pedTable.y[sb], pedTable.z[sb] + uz * pen, true, 1.3)) {
            pedTable.x[sb] += ux * pen; pedTable.z[sb] += uz * pen; pb.x = pedTable.x[sb]; pb.z = pedTable.z[sb]; syncSeparatedY(pb, sb)
            movedAny = true
          } else if (aOk && isPedSpotClear(pedTable.x[sa] - ux * pen, pedTable.y[sa], pedTable.z[sa] - uz * pen, true, 1.3)) {
            pedTable.x[sa] -= ux * pen; pedTable.z[sa] -= uz * pen; pa.x = pedTable.x[sa]; pa.z = pedTable.z[sa]; syncSeparatedY(pa, sa)
            movedAny = true
          }
        }
      }
      if (!movedAny) break
    }
  }

  function step(frame: PedFrame) {
    const { o, graph, pedTable, seconds, eye, bodies, settled, dt, activeThreats, separateFromBodies,
      wasmRvo, rvoDt, preps, rvoIndices, cap } = frame
    const { pedCarGrid, pedCarBoxes, propPush, pedCarPush, pedCarBoxPushOut, pedCarMaxPen,
      isPedStepClear, isPedDepenetrationClear, stepOutOfProp } = frame.obstacles
    // Batched WASM ORCA/RVO2 step across all Ring 1 & Ring 2 pedestrians + static obstacle agents.
    let rvoStepMs = 0
    const rvoPedCount = rvoIndices.length
    if (wasmRvo && rvoPedCount > 0 && rvoDt > 0) {
      const useOrigin = typeof o.land.crowd_set_origin === 'function'
      const ox = useOrigin ? Math.floor(eye[0] / 64) * 64 : 0
      const oz = useOrigin ? Math.floor(eye[2] / 64) * 64 : 0
      o.land.crowd_clear_obstacles?.()
      o.land.crowd_set_origin?.(ox, oz)

      const carCircles: { x: number; y: number; z: number; vx: number; vz: number; rad: number }[] = []
      for (let bi = 0; bi < pedCarBoxes.length; bi++) {
        const b = pedCarBoxes[bi]
        const rx = -b.fz, rz = b.fx
        if (o.land.crowd_add_obstacle) {
          const hl = b.hl + 0.8, hw = b.hw + 0.8
          const lcx = b.cx - ox, lcz = b.cz - oz
          const flx = lcx + b.fx * hl - rx * hw, flz = lcz + b.fz * hl - rz * hw
          const frx = lcx + b.fx * hl + rx * hw, frz = lcz + b.fz * hl + rz * hw
          const rrx = lcx - b.fx * hl + rx * hw, rrz = lcz - b.fz * hl + rz * hw
          const rlx = lcx - b.fx * hl - rx * hw, rlz = lcz - b.fz * hl - rz * hw
          o.land.crowd_add_obstacle(flx, flz, frx, frz)
          o.land.crowd_add_obstacle(frx, frz, rrx, rrz)
          o.land.crowd_add_obstacle(rrx, rrz, rlx, rlz)
          o.land.crowd_add_obstacle(rlx, rlz, flx, flz)
        }
        const rad = Math.max(8, b.hw * 1.05)
        const count = b.hl > 38 ? 3 : 2
        const span = Math.max(0, b.hl - rad * 0.72)
        for (let k = 0; k < count; k++) {
          const off = (-1 + (2 * k) / (count - 1)) * span
          carCircles.push({ x: b.cx + b.fx * off - ox, y: b.cy, z: b.cz + b.fz * off - oz, vx: b.vx, vz: b.vz, rad })
        }
      }

      const mem = o.land.memory!
      let soa = wasmView(Float32Array, mem, o.land.crowd_agents_ptr!(), cap * 10)
      for (let i = 0; i < rvoPedCount; i++) {
        const pr = preps[rvoIndices[i]], s = pr.slot
        soa[CROWD_POS_X * cap + i] = pedTable.x[s] - ox
        soa[CROWD_POS_Z * cap + i] = pedTable.z[s] - oz
        soa[CROWD_POS_Y * cap + i] = pedTable.y[s]
        soa[CROWD_VEL_X * cap + i] = pedTable.vx[s]
        soa[CROWD_VEL_Z * cap + i] = pedTable.vz[s]
        soa[CROWD_PREF_VX * cap + i] = pr.prefVx
        soa[CROWD_PREF_VZ * cap + i] = pr.prefVz
        soa[CROWD_RADIUS * cap + i] = PED_RVO_RADIUS
        soa[CROWD_MAX_SPEED * cap + i] = pr.maxSpeed
        soa[CROWD_FLAGS * cap + i] = pr.flags
      }
      let totalSlots = rvoPedCount
      for (let bi = 0; bi < bodies.length && totalSlots < cap; bi++) {
        const b = bodies[bi]
        if (Math.hypot(b[0] - eye[0], b[2] - eye[2]) > 1160) continue
        soa[CROWD_POS_X * cap + totalSlots] = b[0] - ox
        soa[CROWD_POS_Z * cap + totalSlots] = b[2] - oz
        soa[CROWD_POS_Y * cap + totalSlots] = b[1]
        soa[CROWD_VEL_X * cap + totalSlots] = 0
        soa[CROWD_VEL_Z * cap + totalSlots] = 0
        soa[CROWD_PREF_VX * cap + totalSlots] = 0
        soa[CROWD_PREF_VZ * cap + totalSlots] = 0
        soa[CROWD_RADIUS * cap + totalSlots] = activeThreats.length ? 10.0 : 6.0
        soa[CROWD_MAX_SPEED * cap + totalSlots] = 0
        soa[CROWD_FLAGS * cap + totalSlots] = CROWD_FLAG_STATIC
        totalSlots++
      }
      for (let si = 0; si < settled.length && totalSlots < cap; si++) {
        const b = settled[si].at
        if (Math.abs(b[0] - eye[0]) > RING2_RADIUS + 60 || Math.abs(b[2] - eye[2]) > RING2_RADIUS + 60) continue
        soa[CROWD_POS_X * cap + totalSlots] = b[0] - ox
        soa[CROWD_POS_Z * cap + totalSlots] = b[2] - oz
        soa[CROWD_POS_Y * cap + totalSlots] = b[1]
        soa[CROWD_VEL_X * cap + totalSlots] = 0
        soa[CROWD_VEL_Z * cap + totalSlots] = 0
        soa[CROWD_PREF_VX * cap + totalSlots] = 0
        soa[CROWD_PREF_VZ * cap + totalSlots] = 0
        soa[CROWD_RADIUS * cap + totalSlots] = PED_RVO_RADIUS
        soa[CROWD_MAX_SPEED * cap + totalSlots] = 0
        soa[CROWD_FLAGS * cap + totalSlots] = CROWD_FLAG_STATIC
        totalSlots++
      }
      for (let pi = 0; pi < preps.length && totalSlots < cap; pi++) {
        const pr = preps[pi]
        if (!pr.lies) continue
        soa[CROWD_POS_X * cap + totalSlots] = pr.x - ox
        soa[CROWD_POS_Z * cap + totalSlots] = pr.z - oz
        soa[CROWD_POS_Y * cap + totalSlots] = pr.y
        soa[CROWD_VEL_X * cap + totalSlots] = 0
        soa[CROWD_VEL_Z * cap + totalSlots] = 0
        soa[CROWD_PREF_VX * cap + totalSlots] = 0
        soa[CROWD_PREF_VZ * cap + totalSlots] = 0
        soa[CROWD_RADIUS * cap + totalSlots] = LIES_RADIUS
        soa[CROWD_MAX_SPEED * cap + totalSlots] = 0
        soa[CROWD_FLAGS * cap + totalSlots] = CROWD_FLAG_STATIC
        totalSlots++
      }
      for (let ci = 0; ci < carCircles.length && totalSlots < cap; ci++) {
        const cc = carCircles[ci]
        soa[CROWD_POS_X * cap + totalSlots] = cc.x
        soa[CROWD_POS_Z * cap + totalSlots] = cc.z
        soa[CROWD_POS_Y * cap + totalSlots] = cc.y
        soa[CROWD_VEL_X * cap + totalSlots] = cc.vx
        soa[CROWD_VEL_Z * cap + totalSlots] = cc.vz
        soa[CROWD_PREF_VX * cap + totalSlots] = 0
        soa[CROWD_PREF_VZ * cap + totalSlots] = 0
        soa[CROWD_RADIUS * cap + totalSlots] = cc.rad
        soa[CROWD_MAX_SPEED * cap + totalSlots] = 0
        soa[CROWD_FLAGS * cap + totalSlots] = CROWD_FLAG_STATIC
        totalSlots++
      }

      const tRvo0 = performance.now()
      o.land.crowd_step!(totalSlots, rvoDt, 1.4)
      rvoStepMs = performance.now() - tRvo0

      const yBlend = Math.min(1, 1 - Math.exp(-rvoDt * 14))
      soa = wasmView(Float32Array, mem, o.land.crowd_agents_ptr!(), cap * 10)
      let anyClamped = false
      for (let i = 0; i < rvoPedCount; i++) {
        const pr = preps[rvoIndices[i]], s = pr.slot
        const prevX = pedTable.x[s], prevZ = pedTable.z[s], curY = pedTable.y[s]
        const nx = soa[CROWD_POS_X * cap + i] + ox, nz = soa[CROWD_POS_Z * cap + i] + oz
        const vx = soa[CROWD_VEL_X * cap + i], vz = soa[CROWD_VEL_Z * cap + i]
        if (Number.isFinite(nx) && Number.isFinite(nz)) {
          const minSep = pr.panicRole || activeThreats.length ? 9.5 : 7.0
          let [tx, tz] = separateFromBodies(nx, curY, nz, pr.ev.seed, minSep, Math.max(1.5, 22 * rvoDt))
          for (let pass = 0; pass < 2; pass++) {
            if (pedCarBoxPushOut(tx, curY, tz, PED_RVO_RADIUS)) {
              tx += pedCarPush[0]
              tz += pedCarPush[1]
            }
            const prop = o.pushOutProps?.(tx, curY, tz, PED_RVO_RADIUS, propPush)
            if (prop) {
              tx += prop[0]
              tz += prop[2]
            }
          }
          const ix = Math.round(tx), iz = Math.round(tz)
          const ng = o.land.ground_at(ix, iz)
          const nfy = Number.isFinite(ng) && ng > -25 ? graph.surfaceFoot(o.land.feet_at(ix, iz), ng) : -29
          const unloadedDest = !Number.isFinite(ng) || ng <= -25 || nfy <= -25
          let acceptX = tx, acceptZ = tz, acceptFy = nfy, acceptNg = ng, accepted = false, usedDepen = false
          const originCarPen = pedCarMaxPen(prevX, curY, prevZ, PED_RVO_RADIUS - 0.35)
          if (!unloadedDest) {
            const stepOk = isPedStepClear(prevX, curY, prevZ, tx, nfy, tz, true)
            // (Every step of somebody who is inside a thing begins inside it: they would never get out by a clear one.)
            const out = stepOk || originCarPen > 0 ? null : stepOutOfProp(prevX, curY, prevZ, STEP_OUT * rvoDt)
            if (stepOk) {
              accepted = true
            } else if (out) {
              acceptX = out[0]; acceptFy = out[1]; acceptZ = out[2]; acceptNg = o.land.ground_at(Math.round(out[0]), Math.round(out[2])); accepted = true
            } else if (originCarPen > 0) {
              const tryDepen = (cx: number, cz: number): boolean => {
                if (Math.hypot(cx - prevX, cz - prevZ) < 1e-3) return false
                const cix = Math.round(cx), ciz = Math.round(cz)
                const cng = o.land.ground_at(cix, ciz)
                const cnfy = Number.isFinite(cng) && cng > -25 ? graph.surfaceFoot(o.land.feet_at(cix, ciz), cng) : -29
                if (cnfy > -25 && isPedDepenetrationClear(prevX, curY, prevZ, cx, cnfy, cz)) {
                  acceptX = cx; acceptZ = cz; acceptFy = cnfy; acceptNg = cng; accepted = true; usedDepen = true
                  return true
                }
                return false
              }
              if (!tryDepen(tx, tz)) {
                const dx = tx - prevX, dz = tz - prevZ
                const candA: [number, number] = Math.abs(dx) >= Math.abs(dz) ? [tx, prevZ] : [prevX, tz]
                const candB: [number, number] = Math.abs(dx) >= Math.abs(dz) ? [prevX, tz] : [tx, prevZ]
                if (!tryDepen(candA[0], candA[1]) && !tryDepen(candB[0], candB[1])) {
                  const carR = PED_RVO_RADIUS - 0.35
                  const nCand = pedCarGrid.queryRadius(prevX, prevZ, carR + 65, carEscapeQueryScratch)
                  for (let qi = 0; qi < nCand && !accepted; qi++) {
                    const b = pedCarBoxes[carEscapeQueryScratch[qi]]
                    if (pedCarBoxPen(b, prevX, curY, prevZ, carR) <= 0) continue
                    const rx = -b.fz, rz = b.fx
                    const rdx = prevX - b.cx, rdz = prevZ - b.cz
                    const lx = rdx * b.fx + rdz * b.fz
                    const lz = rdx * rx + rdz * rz
                    const padOut = PED_RVO_RADIUS + 0.25
                    const escapes: [number, number][] = [
                      [b.cx + b.fx * lx + rx * (b.hw + padOut), b.cz + b.fz * lx + rz * (b.hw + padOut)],
                      [b.cx + b.fx * lx - rx * (b.hw + padOut), b.cz + b.fz * lx - rz * (b.hw + padOut)],
                      [b.cx + b.fx * (b.hl + padOut) + rx * lz, b.cz + b.fz * (b.hl + padOut) + rz * lz],
                      [b.cx - b.fx * (b.hl + padOut) + rx * lz, b.cz - b.fz * (b.hl + padOut) + rz * lz],
                    ]
                    escapes.sort((a, c) => Math.hypot(a[0] - prevX, a[1] - prevZ) - Math.hypot(c[0] - prevX, c[1] - prevZ))
                    for (const [ex, ez] of escapes) {
                      if (tryDepen(ex, ez)) break
                    }
                  }
                }
              }
              if (!accepted) anyClamped = true
            } else if (pr.ev.lod === 1) {
              anyClamped = true
              const dx = tx - prevX, dz = tz - prevZ
              const candA: [number, number] = Math.abs(dx) >= Math.abs(dz) ? [tx, prevZ] : [prevX, tz]
              const candB: [number, number] = Math.abs(dx) >= Math.abs(dz) ? [prevX, tz] : [tx, prevZ]
              for (const [cx, cz] of [candA, candB] as const) {
                if (Math.hypot(cx - prevX, cz - prevZ) < 1e-3) continue
                const cix = Math.round(cx), ciz = Math.round(cz)
                const cng = o.land.ground_at(cix, ciz)
                const cnfy = Number.isFinite(cng) && cng > -25 ? graph.surfaceFoot(o.land.feet_at(cix, ciz), cng) : -29
                if (cnfy > -25 && isPedStepClear(prevX, curY, prevZ, cx, cnfy, cz, true)) {
                  acceptX = cx; acceptZ = cz; acceptFy = cnfy; acceptNg = cng; accepted = true
                  break
                }
              }
            } else {
              anyClamped = true
            }
          } else {
            anyClamped = true
          }
          if (!accepted) {
            pedTable.vx[s] = 0; pedTable.vz[s] = 0
            const curG = graph.groundAt(pedTable.x[s], pedTable.z[s])
            if (Number.isFinite(curG) && curG > -25) {
              const curFy = graph.feetAt(pedTable.x[s], pedTable.z[s])
              if (!Number.isFinite(pedTable.y[s]) || pedTable.y[s] < curG || pedTable.y[s] > curFy + 10) pedTable.y[s] = Math.max(curG + 1, curFy)
              else if (rvoDt > 0) pedTable.y[s] += (curFy - pedTable.y[s]) * yBlend
            }
          } else {
            pedTable.x[s] = acceptX; pedTable.z[s] = acceptZ
            if (usedDepen) {
              const dvx = (acceptX - prevX) / Math.max(rvoDt, 1e-4)
              const dvz = (acceptZ - prevZ) / Math.max(rvoDt, 1e-4)
              const dspd = Math.hypot(dvx, dvz)
              const capV = Math.min(dspd, 14)
              pedTable.vx[s] = dspd > 1e-3 ? (dvx / dspd) * capV : 0
              pedTable.vz[s] = dspd > 1e-3 ? (dvz / dspd) * capV : 0
            } else {
              pedTable.vx[s] = Number.isFinite(vx) ? (acceptX === tx ? vx : (acceptX - prevX) / Math.max(rvoDt, 1e-4)) : 0
              pedTable.vz[s] = Number.isFinite(vz) ? (acceptZ === tz ? vz : (acceptZ - prevZ) / Math.max(rvoDt, 1e-4)) : 0
            }
            const nextY = Math.abs(acceptFy - pedTable.y[s]) > 10 ? acceptFy : pedTable.y[s] + (acceptFy - pedTable.y[s]) * yBlend
            pedTable.y[s] = nextY < acceptNg ? Math.max(acceptNg + 1, acceptFy) : nextY
          }
        }
        pr.movedSpeed = dt > 1e-4 ? Math.hypot(pedTable.x[s] - prevX, pedTable.z[s] - prevZ) / dt : Math.hypot(pedTable.vx[s], pedTable.vz[s])
        if (dt > 1e-4) {
          const winDt = seconds - pedTable.anchorAt[s]
          const winDist = Math.hypot(pedTable.x[s] - pedTable.anchorX[s], pedTable.z[s] - pedTable.anchorZ[s])
          if (winDt >= 0.45) {
            pedTable.netSpeed[s] = winDist / Math.max(0.05, winDt)
            pedTable.anchorX[s] = pedTable.x[s]; pedTable.anchorZ[s] = pedTable.z[s]; pedTable.anchorAt[s] = seconds
          } else if (winDist >= 1.5 && winDt > 0.05) {
            pedTable.netSpeed[s] = Math.max(pedTable.netSpeed[s], winDist / winDt)
          }
          const wantsMove = Math.hypot(pr.prefVx, pr.prefVz) > 2.5 && (pr.flags & CROWD_FLAG_STATIC) === 0
          if (wantsMove && pedTable.netSpeed[s] < 1.2) {
            pedTable.stuckS[s] += dt
          } else if (pedTable.netSpeed[s] >= 1.5 || !wantsMove) {
            pedTable.stuckS[s] = Math.max(0, pedTable.stuckS[s] - dt * 2)
          }
        }
        pr.x = pedTable.x[s]; pr.z = pedTable.z[s]
        if (pr.ev.lod === 1) {
          const spd = Math.hypot(pedTable.vx[s], pedTable.vz[s])
          const ux = spd > 1.5 ? pedTable.vx[s] / spd : pr.ev.hx
          const uz = spd > 1.5 ? pedTable.vz[s] / spd : pr.ev.hz
          pr.y = graph.smoothFeetAt(pr.x, pr.z, ux, uz, pedTable.y[s])
        } else {
          pr.y = graph.clampPedY(pedTable.y[s], pr.x, pr.z, 4)
        }
        const rainSpot = pedTable.cold[s].rainSpot
        if (pr.mode === 'rain' && !pr.rainSheltered && rainSpot && Math.hypot(rainSpot.x - pedTable.x[s], rainSpot.z - pedTable.z[s]) <= 6) {
          pr.rainSheltered = true
          frame.rainShelteredNow++
        }
      }

      if (anyClamped && rvoPedCount > 1) separateClamped(frame, rvoPedCount)
    } else if (wasmRvo && rvoPedCount > 0) {
      for (let i = 0; i < rvoPedCount; i++) {
        const pr = preps[rvoIndices[i]], s = pr.slot
        pr.x = pedTable.x[s]; pr.z = pedTable.z[s]
        if (pr.ev.lod === 1) {
          const spd = Math.hypot(pedTable.vx[s], pedTable.vz[s])
          const ux = spd > 1.5 ? pedTable.vx[s] / spd : pr.ev.hx
          const uz = spd > 1.5 ? pedTable.vz[s] / spd : pr.ev.hz
          pr.y = graph.smoothFeetAt(pr.x, pr.z, ux, uz, pedTable.y[s])
        } else {
          pr.y = graph.clampPedY(pedTable.y[s], pr.x, pr.z, 4)
        }
        pr.movedSpeed = Math.hypot(pedTable.vx[s], pedTable.vz[s])
        const rainSpot = pedTable.cold[s].rainSpot
        if (pr.mode === 'rain' && !pr.rainSheltered && rainSpot && Math.hypot(rainSpot.x - pedTable.x[s], rainSpot.z - pedTable.z[s]) <= 6) {
          pr.rainSheltered = true
          frame.rainShelteredNow++
        }
      }
    }
    return rvoStepMs
  }

  return { pedGrid, step }
}
