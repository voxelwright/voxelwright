// Cable car timetables, coordinated phases, and Muni streetcar/tram rail simulation.
import { DEVICE } from '../../../engine/page/bay.ts'
import type { View } from '../../../engine/page/march.ts'
import { chance } from '../../../engine/page/residents.ts'
import { lightFor, phaseOf, phaseTiming } from '../../../engine/sf-walks.mjs'
import {
  AMBER,
  BRAKE,
  CABLE_EVERY,
  CABLE_SPEED,
  CYCLE,
  DRIVEN,
  GATHER,
  GRID,
  TRAFFIC_DRAWN,
  TRAFFIC_DRIVEN,
  cellKeyOf,
  type Car,
  type Line,
  type SignalledLine,
  type TramLine,
} from './types.ts'
import { VF_HAS_GROUND, VF_PASS_HEARD } from './vehicles.ts'
import { RAIL_HALF_BASE, along, coordinateCablePhases, railPose, stepDeepensOverlap } from './geometry.ts'
import {
  CABLE_BRAKE, CABLE_GATHER, RAIL_AHEAD, RAIL_STEP, STEP, TRAM_APART, TRAM_EVERY, TRAM_SPEED,
  type TrafficShared,
} from './traffic-state.ts'

export function createTrafficTransit(tc: TrafficShared) {
  const {
    roads,
    roadsFrom,
    roadsTo,
    slots,
    takenSlots,
    lines,
    tramLines,
    busPieces,
    busRoutes,
    roadGrid,
    slotGrid,
    squares,
    blockedRoads,
    markSlotTaken,
    roadsAroundSlot,
    roadsNearPoint,
    junctionOf,
    busyJunction,
    laneOff,
    lanePoint,
    inLane,
    carInTrack,
    feetAt,
    changedNear,
    tunnelSurfaceAt,
    bridgeSurfaceAt,
    specialSurfaceAt,
    hasLoadedGround,
  } = tc.world
  const {
    ready,
    patrolCar,
    serviceById,
    robotaxiModels,
    serviceOf,
    lods,
    wakeParts,
    carvedProfiles,
    fineKept,
    fineKeptSync,
    askedAhead,
    preFallbackKeys,
    KITS_ON,
    isHuskModel,
    ownWheelsOf,
    huskWheelsOf,
    paletteOf,
    bodyPaletteOf,
    wakesCoarseHero,
    bornOf,
    fineCells,
    trimIdleFineKept,
    settle,
    show,
    hide,
    carLampState,
  } = tc.models

  const lightsOf = (l: SignalledLine) => {
    if (tc.lightsDone.has(l)) return l.lights
    l.lights.length = 0
    const seen = new Set<number>()
    for (let s = 0; s < l.len; s += 40) {
      along(l.p, l.cum, s, tc.P)
      for (const r of roadGrid.get(cellKeyOf(Math.floor(tc.P.x / GRID), Math.floor(tc.P.z / GRID))) ?? []) {
        if (r.ctl < 2 || seen.has(r.b)) continue
        const j = junctionOf(r.b)
        if (Math.hypot(j.x - tc.P.x, j.z - tc.P.z) < 100) {
          seen.add(r.b)
          if (!l.lights.some((L) => Math.abs(L.s - Math.max(0, s - 60)) < 150)) {
            l.lights.push({ s: Math.max(0, s - 60), node: r.b, dx: tc.P.tx, dz: tc.P.tz })
          }
        }
      }
    }
    l.lights.sort((a, b) => a.s - b.s)
    if (squares.size && [...squares.values()].every((v) => v !== 'asked')) tc.lightsDone.add(l)
    return l.lights
  }

  const timetable = (l: Line, left: number): Float32Array => {
    let kept = tc.timetables.get(l)
    if (!kept) tc.timetables.set(l, kept = new Map())
    let tt = kept.get(left)
    if (tt) return tt
    const rawLights = tc.cableLights ? lightsOf(l as SignalledLine) : []
    const nL = rawLights.length
    const lS = new Float64Array(nL), lOff = new Float64Array(nL), lShift = new Float64Array(nL), lGreen = new Float64Array(nL)
    for (let k = 0; k < nL; k++) {
      const L = rawLights[k]
      const j = junctionOf(L.node)
      const timing = phaseTiming(j)
      lS[k] = L.s; lOff[k] = j.offset; lShift[k] = phaseOf(j, L.dx, L.dz) * timing.slot; lGreen[k] = timing.green
    }
    let s = 0, v = CABLE_SPEED, tau = 0, braking = -1, lightIdx = 0, len = 0
    while (s < l.len && len < 40000) {
      tc.ttScratch[len++] = s
      while (lightIdx < nL && lS[lightIdx] < s) lightIdx++
      let stop = Infinity
      for (let i = lightIdx; i < nL; i++) {
        const d = lS[i] - s
        if (d > 400) break
        const u = (((left + tau + lOff[i]) % CYCLE) + CYCLE) % CYCLE - lShift[i]
        const isGreen = u >= 0 && u < lGreen[i]
        const isAmber = !isGreen && u >= lGreen[i] && u < lGreen[i] + AMBER
        if ((!isGreen && !isAmber) || (isAmber && (braking === i || d > (v * v) / (2 * CABLE_BRAKE)))) { stop = d; braking = i; break }
        if (braking === i) braking = -1
      }
      const most = stop === Infinity ? CABLE_SPEED : Math.sqrt(2 * CABLE_BRAKE * Math.max(0, stop - 2))
      v = Math.min(CABLE_SPEED, most, v + CABLE_GATHER * STEP)
      s += v * STEP; tau += STEP
    }
    tc.ttScratch[len++] = l.len
    kept.set(left, tt = tc.ttScratch.slice(0, len))
    return tt
  }

  const freshLights = (l: Line) => {
    if (!tc.cableLights || tc.lightsDone.has(l)) return
    const sig = lightsOf(l as SignalledLine).map((L) => { const j = junctionOf(L.node); return `${L.node}:${L.s}:${j.phases}:${phaseOf(j, L.dx, L.dz)}:${j.offset}` }).join()
    if (tc.lightsSeen.get(l) !== sig) { tc.lightsSeen.set(l, sig); tc.timetables.delete(l); tc.cableDirty = true; tc.cableWarmIdx = 0; tc.cableWarmLeft = 0 }
  }

  const ensureCablePhases = () => {
    const now = performance.now()
    let streaming = false
    for (const v of squares.values()) { if (v === 'asked') { streaming = true; break } }
    if (streaming) {
      if (tc.cableWaitSince < 0) tc.cableWaitSince = now
      if (now - tc.cableWaitSince < 1200) return
    }
    for (const ln of lines) freshLights(ln)
    if (!tc.cableDirty && tc.cableBases.size === lines.length) return
    if (tc.cableCoordAt >= 0 && now - tc.cableCoordAt < 350 && tc.cableWarmIdx === 0 && tc.cableWarmLeft === 0) return
    const warmStart = performance.now()
    while (tc.cableWarmIdx < lines.length) {
      const ln = lines[tc.cableWarmIdx]
      timetable(ln, tc.cableWarmLeft)
      tc.cableWarmLeft += 4
      if (tc.cableWarmLeft >= CYCLE) { tc.cableWarmLeft = 0; tc.cableWarmIdx++ }
      if (performance.now() - warmStart >= 2.0) return
    }
    tc.cableWaitSince = -1
    tc.cableCoordAt = now
    tc.cableDirty = false
    tc.cableWarmIdx = 0
    tc.cableWarmLeft = 0
    tc.cableBases = coordinateCablePhases(lines, timetable)
  }

  const departures = (l: Line) => { ensureCablePhases(); return { every: CABLE_EVERY, base: tc.cableBases.get(l) ?? 0 } }

  const cableAt = (l: Line, t: number, each: (s: number, v: number, dep: number) => void) => {
    const { every, base } = departures(l), most = (2 * l.len) / CABLE_SPEED + 300
    for (let n = Math.ceil((t - most - base) / every); n <= Math.floor((t - base) / every); n++) {
      const t0 = base + n * every, tt = timetable(l, ((t0 % CYCLE) + CYCLE) % CYCLE), f = (t - t0) / STEP, i = Math.floor(f)
      if (i < 0 || i + 1 >= tt.length) continue
      each(tt[i] + (tt[i + 1] - tt[i]) * (f - i), (tt[i + 1] - tt[i]) / STEP, n)
    }
  }

  const cableCars = (dt: number, t: number, view: View) => {
    const m = ready.get('cable-car')
    if (!m || tc.placeConfig.trafficDensity <= 0) return
    ensureCablePhases()
    if (tc.cableBases.size !== lines.length) return
    const halfL = m.long / 2, halfW = m.wide / 2
    const railObs: { x: number; z: number; hx: number; hz: number; long: number; wide: number }[] = []
    tc.liveVehicleGrid.clear()
    for (const list of [tc.traffic, tc.depotCars, tc.trams]) {
      for (let j = 0; j < list.length; j++) {
        const vCar = list[j]
        const idx = railObs.length
        const hl = vCar.model.long / 2, hw = vCar.model.wide / 2
        railObs.push({ x: vCar.x, z: vCar.z, hx: Math.cos(vCar.heading), hz: Math.sin(vCar.heading), long: hl, wide: hw })
        tc.liveVehicleGrid.insertCircle(idx, vCar.x, vCar.z, Math.max(hl, hw) + 16)
      }
    }
    for (const th of tc.o.alive.things) {
      const w = tc.o.alive.where(th)
      if (!w) continue
      const hl = Math.max(th.size[0], th.size[2]) / 2, hw = Math.min(th.size[0], th.size[2]) / 2
      const idx = railObs.length
      railObs.push({ x: w.at[0], z: w.at[2], hx: w.front[0], hz: w.front[2], long: hl, wide: hw })
      tc.liveVehicleGrid.insertCircle(idx, w.at[0], w.at[2], Math.max(hl, hw) + 16)
    }
    const cableBlockedAt = (x: number, z: number, tx: number, tz: number, margin: number): boolean => {
      const cnt = tc.liveVehicleGrid.queryRadius(x, z, 180, tc.lvIdxScratch)
      for (let j = 0; j < cnt; j++) {
        const ob = railObs[tc.lvIdxScratch[j]]
        if (Math.abs(ob.x - x) > 160 || Math.abs(ob.z - z) > 160) continue
        if (tc.obbOverlap(x, z, tx, tz, halfL + margin, halfW + 1, ob.x, ob.z, ob.hx, ob.hz, ob.long, ob.wide) < 0) return true
      }
      return false
    }
    const seenKeys = new Set<string>()
    let n = 0
    for (const l of lines) {
      along(l.p, l.cum, l.len / 2, tc.P)
      if (Math.hypot(tc.P.x - view.eye[0], tc.P.z - view.eye[2]) > l.len / 2 + TRAFFIC_DRAWN) continue
      cableAt(l, t, (schedS, schedV, dep) => {
        const key = `${l.seed}:${dep}`
        let st = tc.cableLive.get(key)
        let s = schedS
        let v = schedV
        if (st) {
          seenKeys.add(key)
          const stepS = dt > 0 ? Math.min(schedS, st.s + Math.max(schedV, CABLE_SPEED) * dt) : Math.min(schedS, st.s)
          railPose(l.p, l.cum, st.s, RAIL_HALF_BASE.cable, tc.Q)
          railPose(l.p, l.cum, stepS, RAIL_HALF_BASE.cable, tc.P)
          const prevBox = { x: tc.Q.x, z: tc.Q.z, heading: Math.atan2(tc.Q.tz, tc.Q.tx), halfL, halfW }
          const nextBox = { x: tc.P.x, z: tc.P.z, heading: Math.atan2(tc.P.tz, tc.P.tx), halfL, halfW }
          let blocked = false
          const probeS = Math.min(l.len, stepS + 14)
          railPose(l.p, l.cum, probeS, RAIL_HALF_BASE.cable, tc.Q)
          const cnt = tc.liveVehicleGrid.queryRadius(tc.P.x, tc.P.z, 190, tc.lvIdxScratch)
          for (let j = 0; j < cnt; j++) {
            const ob = railObs[tc.lvIdxScratch[j]]
            if (Math.abs(ob.x - tc.P.x) > 180 || Math.abs(ob.z - tc.P.z) > 180) continue
            const obBox = { x: ob.x, z: ob.z, heading: Math.atan2(ob.hz, ob.hx), halfL: ob.long, halfW: ob.wide }
            if (stepDeepensOverlap(prevBox, nextBox, obBox)) { blocked = true; break }
            const gapProbe = tc.obbOverlap(tc.Q.x, tc.Q.z, tc.Q.tx, tc.Q.tz, halfL, halfW + 1, ob.x, ob.z, ob.hx, ob.hz, ob.long, ob.wide)
            if (gapProbe < 2) {
              const gapNow = tc.obbOverlap(prevBox.x, prevBox.z, Math.cos(prevBox.heading), Math.sin(prevBox.heading), halfL, halfW + 1, ob.x, ob.z, ob.hx, ob.hz, ob.long, ob.wide)
              if (gapProbe <= gapNow) { blocked = true; break }
            }
          }
          if (blocked) { s = st.s; v = 0 }
          else { s = stepS; v = dt > 0 ? Math.min(CABLE_SPEED, (s - st.s) / dt) : schedV }
          st.s = s; st.v = v
        } else {
          railPose(l.p, l.cum, schedS, RAIL_HALF_BASE.cable, tc.P)
          if (Math.hypot(tc.P.x - view.eye[0], tc.P.z - view.eye[2]) > TRAFFIC_DRAWN || !hasLoadedGround(tc.P.x, tc.P.z)) return
          if (cableBlockedAt(tc.P.x, tc.P.z, tc.P.tx, tc.P.tz, 6)) return
          st = { s: schedS, v: schedV }
          tc.cableLive.set(key, st)
          seenKeys.add(key)
        }
        railPose(l.p, l.cum, s, RAIL_HALF_BASE.cable, tc.P)
        if (Math.hypot(tc.P.x - view.eye[0], tc.P.z - view.eye[2]) > TRAFFIC_DRAWN) return
        for (let k = 0; k < n; k++) {
          const prev = tc.cables[k]
          if (Math.abs(tc.P.x - prev.x) > 140 || Math.abs(tc.P.z - prev.z) > 140) continue
          if (tc.obbOverlap(tc.P.x, tc.P.z, tc.P.tx, tc.P.tz, halfL, halfW, prev.x, prev.z, Math.cos(prev.heading), Math.sin(prev.heading), prev.model.long / 2, prev.model.wide / 2) < 1) return
        }
        let c = tc.cables[n]
        if (!c) {
          c = tc.vehicles.alloc({
            id: tc.ids++, model: m, paint: -1, kind: 'cable', seed: n,
            lifecycle: { kind: 'rail', railKind: 'cable' },
            occupant: 'none',
            x: 0, y: 0, z: 0, heading: 0, pitch: 0, v: 0,
          })
          tc.cables[n] = c
        }
        if (c.routeKey !== key) { c.routeKey = key; c.passDistance = undefined; tc.vehicles.setFlag(c, VF_PASS_HEARD, false) }
        c.x = tc.P.x; c.z = tc.P.z; c.heading = Math.atan2(tc.P.tz, tc.P.tx); c.v = v
        settle(c)
        tc.syncVehicle(c)
        n++
      })
    }
    for (const key of tc.cableLive.keys()) {
      if (!seenKeys.has(key)) tc.cableLive.delete(key)
    }
    for (let i = tc.cables.length - 1; i >= n; i--) { tc.freeVehicle(tc.cables[i]); tc.cables.pop() }
  }

  // ── Streetcars (trams) ──
  const forgetTrams = () => {
    for (const c of tc.trams) tc.freeVehicle(c)
    tc.trams.length = 0
    for (const l of tramLines) l.admitted.clear()
  }
  /** A streetcar's wheel sets, or a cable car's where the release has no streetcar to run. */
  const halfBase = (m: { kind: string }) => m.kind === 'cable' ? RAIL_HALF_BASE.cable : RAIL_HALF_BASE.tram
  const railAhead = (c: Car) => {
    const l = c.track!, half = halfBase(c.model)
    let n = 0
    for (let d = 0; d <= RAIL_AHEAD && c.s! + d <= l.len; d += RAIL_STEP, n++) {
      railPose(l.p, l.cum, c.s! + d, half, tc.Q)
      ;(tc.rail[n] ??= { x: 0, z: 0, tx: 1, tz: 0 })
      tc.rail[n].x = tc.Q.x; tc.rail[n].z = tc.Q.z; tc.rail[n].tx = tc.Q.tx; tc.rail[n].tz = tc.Q.tz
    }
    return n
  }
  const railGap = (c: Car, n: number, ob: { x: number; z: number; long: number; wide: number; hx: number; hz: number }) => {
    const halfL = c.model.long / 2, halfW = c.model.wide / 2 + 1
    const reach = halfL + ob.long + halfW + ob.wide + 2
    if (Math.hypot(ob.x - c.x, ob.z - c.z) > RAIL_AHEAD + reach) return Infinity
    const within = (k: number) => Math.abs(tc.rail[k].x - ob.x) <= reach && Math.abs(tc.rail[k].z - ob.z) <= reach && tc.obbOverlap(tc.rail[k].x, tc.rail[k].z, tc.rail[k].tx, tc.rail[k].tz, halfL, halfW, ob.x, ob.z, ob.hx, ob.hz, ob.long, ob.wide) < 0
    const inNow = n > 0 && within(0)
    for (let k = 1; k < n; k++) {
      if (!within(k)) continue
      if (k === 1 && inNow && (ob.x - c.x) * tc.rail[0].tx + (ob.z - c.z) * tc.rail[0].tz < 0) return Infinity
      return (k - 1) * RAIL_STEP
    }
    return Infinity
  }
  const tramsDrive = (dt: number, view: View, t: number, any: boolean) => {
    const m = ready.get('streetcar') ?? ready.get('cable-car')
    if (!m || tc.placeConfig.trafficDensity <= 0) return
    if (dt <= 0 && tc.trams.length) return
    const eye = view.eye
    for (const l of tramLines) {
      const phase = t / TRAM_EVERY + chance(l.seed, 1) - l.offset / TRAM_APART
      const newest = Math.floor(phase), oldest = Math.floor(phase - l.len / TRAM_APART) + 1
      for (const trip of l.admitted) {
        if (trip > newest || trip < oldest) l.admitted.delete(trip)
      }
      for (let trip = newest; trip >= oldest; trip--) {
        const s = (phase - trip) * TRAM_APART
        railPose(l.p, l.cum, s, halfBase(m), tc.P)
        if (Math.hypot(tc.P.x - eye[0], tc.P.z - eye[2]) > TRAFFIC_DRIVEN) { l.admitted.delete(trip); continue }
        if (l.admitted.has(trip) || !hasLoadedGround(tc.P.x, tc.P.z) || (!any && !tc.unseen(tc.P.x, tc.P.z, view))) continue
        if (tc.trams.some((c) => c.track.route === l.route &&
          (c.trip === trip || Math.abs(c.track.offset + c.s - (l.offset + s)) < TRAFFIC_DRIVEN))) continue
        if (tc.taken(tc.P.x, tc.P.z, tc.P.tx, tc.P.tz, m.long / 2 + 60, m.wide / 2, 3)) continue
        const id = tc.ids++
        const c = tc.vehicles.alloc({
          id, model: m, paint: -1, kind: 'tram', seed: tc.ids,
          lifecycle: { kind: 'rail', railKind: 'tram' },
          occupant: 'none',
          x: tc.P.x, y: 0, z: tc.P.z, heading: Math.atan2(tc.P.tz, tc.P.tx), pitch: 0, v: TRAM_SPEED * 0.6,
        }) as Car & { track: TramLine; trip: number; s: number }
        c.track = l; c.trip = trip; c.s = s; c.stuck = 0
        settle(c)
        tc.indexVehicleImmediate(c)
        tc.trams.push(c)
        l.admitted.add(trip)
      }
    }
    const liveVehicles: { x: number; y: number; z: number; long: number; wide: number; v: number; hx: number; hz: number; heading: number; car?: Car }[] = []
    tc.liveVehicleGrid.clear()
    for (const list of [tc.traffic, tc.depotCars, tc.trams, tc.cables]) {
      for (let j = 0; j < list.length; j++) {
        const vCar = list[j]
        const idx = liveVehicles.length
        const hl = vCar.model.long / 2, hw = vCar.model.wide / 2
        liveVehicles.push({ x: vCar.x, y: vCar.y, z: vCar.z, long: hl, wide: hw, v: vCar.v, hx: Math.cos(vCar.heading), hz: Math.sin(vCar.heading), heading: vCar.heading, car: vCar })
        tc.liveVehicleGrid.insertCircle(idx, vCar.x, vCar.z, Math.max(hl, hw) + 24)
      }
    }
    for (const th of tc.o.alive.things) {
      const w = tc.o.alive.where(th)
      if (!w) continue
      const hl = Math.max(th.size[0], th.size[2]) / 2, hw = Math.min(th.size[0], th.size[2]) / 2
      const v = th.state ? Math.abs(th.state.speed ?? 0) : 0
      const idx = liveVehicles.length
      liveVehicles.push({ x: w.at[0], y: w.at[1] - th.size[1] / 2, z: w.at[2], long: hl, wide: hw, v, hx: w.front[0], hz: w.front[2], heading: Math.atan2(w.front[2], w.front[0]) })
      tc.liveVehicleGrid.insertCircle(idx, w.at[0], w.at[2], Math.max(hl, hw) + 24)
    }
    for (let i = tc.trams.length - 1; i >= 0; i--) {
      const c = tc.trams[i], l = c.track, hx = Math.cos(c.heading), hz = Math.sin(c.heading)
      let gap = Infinity, lead = 0, held = false
      const poses = railAhead(c)
      const nLv = tc.liveVehicleGrid.queryRadius(c.x, c.z, 520, tc.lvIdxScratch)
      for (let j = 0; j < nLv; j++) {
        const ob = liveVehicles[tc.lvIdxScratch[j]]
        if (ob.car === c) continue
        if (Math.abs(ob.x - c.x) > 520 || Math.abs(ob.z - c.z) > 520 || Math.abs(ob.y - c.y) > 25) continue
        const g = railGap(c, poses, ob)
        if (g < gap) { gap = g; lead = Math.max(0, ob.v * (ob.hx * hx + ob.hz * hz)) }
      }
      const nOb = tc.obstacleGrid.queryRadius(c.x, c.z, 500, tc.obIdxScratch)
      for (let j = 0; j < nOb; j++) {
        const ob = tc.obstacles[tc.obIdxScratch[j]]
        if (ob.car || ob.alive) continue
        const dx = ob.x - c.x, dz = ob.z - c.z
        if (Math.abs(dx) > 500 || Math.abs(dz) > 500) continue
        if (ob.long > 3 && ob.hx * hx + ob.hz * hz < -0.3) continue
        const ahead = dx * hx + dz * hz, across = Math.abs(dx * hz - dz * hx)
        if (ahead <= 0 || ahead > 500 || across > c.model.wide / 2 + ob.wide + 2) continue
        const g = ahead - c.model.long / 2 - ob.long
        if (g < gap) { gap = g; lead = ob.v * (ob.hx * hx + ob.hz * hz) }
      }
      for (const L of lightsOf(l)) {
        const left = L.s - c.s!
        if (left < 0 || left > 250) continue
        const light = lightFor(junctionOf(L.node), L.dx, L.dz, t)
        if (light === 'red' || (light === 'amber' && left > (c.v * c.v) / (2 * BRAKE * 0.6))) { if (left < gap) { gap = left; lead = 0 } held = true; break }
      }
      if (l.len - c.s! < 300 && l.len - c.s! < gap) { gap = l.len - c.s!; lead = 0 }
      const want = 30 + c.v * 1.5 + (c.v * (c.v - lead)) / (2 * Math.sqrt(GATHER * BRAKE))
      const acc = GATHER * 0.6 * (1 - (c.v / TRAM_SPEED) ** 4 - (gap < Infinity ? (Math.max(0, want) / Math.max(1, gap)) ** 2 : 0))
      c.v = Math.max(0, Math.min(TRAM_SPEED, c.v + Math.max(-BRAKE * 2, acc) * dt))
      if (gap < 5) c.v = Math.min(c.v, Math.max(0, gap) * 2)
      const prevS = c.s!, prevX = c.x, prevZ = c.z, prevHeading = c.heading
      c.s! += c.v * dt
      railPose(l.p, l.cum, c.s!, halfBase(c.model), tc.P)
      const nextHeading = Math.atan2(tc.P.tz, tc.P.tx)
      if (c.v > 0.1) {
        const pBox = { x: prevX, z: prevZ, heading: prevHeading, halfL: c.model.long / 2, halfW: c.model.wide / 2 }
        const nBox = { x: tc.P.x, z: tc.P.z, heading: nextHeading, halfL: c.model.long / 2, halfW: c.model.wide / 2 }
        let blocked = false
        const cnt = tc.liveVehicleGrid.queryRadius(tc.P.x, tc.P.z, 230, tc.lvIdxScratch)
        for (let j = 0; j < cnt; j++) {
          const ob = liveVehicles[tc.lvIdxScratch[j]]
          if (ob.car === c || Math.abs(ob.x - tc.P.x) > 220 || Math.abs(ob.z - tc.P.z) > 220 || Math.abs(ob.y - c.y) > 25) continue
          if (stepDeepensOverlap(pBox, nBox, { x: ob.x, z: ob.z, heading: ob.heading, halfL: ob.long, halfW: ob.wide })) {
            blocked = true; break
          }
        }
        if (blocked) {
          c.s = prevS; c.v = 0; c.wait = 'car'
          tc.P.x = prevX; tc.P.z = prevZ; tc.P.tx = Math.cos(prevHeading); tc.P.tz = Math.sin(prevHeading)
        }
      }
      c.held = held && c.v < 2 ? (c.held ?? 0) + dt : 0
      c.stuck = c.v < 2 && !held ? c.stuck! + dt : 0
      c.x = tc.P.x; c.z = tc.P.z; c.heading = Math.atan2(tc.P.tz, tc.P.tx)
      for (let j = 0; j < liveVehicles.length; j++) {
        if (liveVehicles[j].car === c) {
          liveVehicles[j].x = c.x; liveVehicles[j].z = c.z; liveVehicles[j].heading = c.heading
          liveVehicles[j].hx = Math.cos(c.heading); liveVehicles[j].hz = Math.sin(c.heading); liveVehicles[j].v = c.v
          break
        }
      }
      if (c.s !== prevS || c.y === 0 || !tc.vehicles.hasFlag(c, VF_HAS_GROUND) || changedNear(c.x, c.z)) settle(c)
      tc.syncVehicle(c)
      const tramRetire = DEVICE === 'phone' ? TRAFFIC_DRAWN : DRIVEN * 1.3
      if (Math.hypot(c.x - eye[0], c.z - eye[2]) > tramRetire || (c.s! >= l.len - 40 && tc.unseen(c.x, c.z, view)) || (c.stuck! > 60 && tc.unseen(c.x, c.z, view))) {
        tc.trams.splice(i, 1)
        tc.freeVehicle(c)
      }
    }
  }

  // ── Blasts, craters & cutter damage probes ──
  return {
    lightsOf, timetable, freshLights, ensureCablePhases, departures,
    cableAt, cableCars, forgetTrams, railAhead, railGap, tramsDrive,
  }
}
