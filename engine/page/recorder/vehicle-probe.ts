// Vehicle invariants & `alive.place`/`alive.mount` teleport observation probe (#1686).
// Owns ref-counted wrapping of `deps.alive.place` & `deps.alive.mount` (restoring exact originals on last detach),
// 10 Hz vehicle overlap/tunneling/solid/flip/explosion/stuck detectors, and ride/impact tracking.
import type { RecorderDeps, VehicleSnap } from '../recorder.ts'
import {
  BUILDING_MATERIALS,
  MAT_LEAVES,
  MAT_WATER,
  installHooksAtomic,
  r1,
  r2,
  r3,
  type PushAnomalyFn,
  type PushCrashEventFn,
  type PushEventFn,
  type RecorderProbe,
} from './shared.ts'

const VALID_TRAFFIC_WAITS = new Set(['lights', 'stop sign', 'bus stop', 'blast', 'person', 'queue'])
/** Normal stall threshold (seconds) vs extended ceiling for legitimately queued traffic behind an unbypassable living obstruction. */
export const VEHICLE_STUCK_THRESHOLD_S = 12
export const VEHICLE_OBSTRUCTION_QUEUE_CEILING_S = 45

const OVERLAP_MIN_CELLS = 4.0 // 40 cm overlap threshold
const OVERLAP_DEEP_CELLS = 8.0 // 80 cm instant overlap / high-speed tunneling threshold

/** Returns true when a traffic vehicle snapshot should trigger a `vehicle_stuck` anomaly. */
export function isVehicleStuckAnomaly(a: VehicleSnap): boolean {
  if (a.kind !== 'traffic' || a.blocked || VALID_TRAFFIC_WAITS.has(a.wait)) return false
  const threshold = a.waitReason === 'obstruction-no-bypass' ? VEHICLE_OBSTRUCTION_QUEUE_CEILING_S : VEHICLE_STUCK_THRESHOLD_S
  return a.stuck > threshold
}

/** True only when a ridden vehicle jumps faster than 720 km/h (`2000 cells/s`) and > 20 m in < 0.25 s (#393). */
export function isExplosionJump(jumpCells: number, fastDt: number): boolean {
  return fastDt > 0 && fastDt < 0.25 && jumpCells > 200 && (jumpCells / fastDt) > 2000
}

/** Controllable vehicle schemes from living.ts `SCHEMES` (excludes handheld weapons/props). */
export const VEHICLE_CONTROLS: ReadonlySet<string> = new Set(['drive', 'ride', 'fly', 'hover'])

/** True only for living things that are actual controllable vehicles, never handheld props/weapons. */
export function isLivingVehicle(t: { alive?: boolean; controls?: unknown } | null | undefined): boolean {
  return Boolean(t?.alive && typeof t.controls === 'string' && VEHICLE_CONTROLS.has(t.controls))
}

/** Exact 2D Separating Axis Theorem penetration depth between two oriented rectangles (in cells). Positive means overlapping. */
export function obbPenetration(
  ax: number, az: number, aHeading: number, aHalfL: number, aHalfW: number,
  bx: number, bz: number, bHeading: number, bHalfL: number, bHalfW: number,
): number {
  const afx = Math.cos(aHeading), afz = Math.sin(aHeading), arx = -afz, arz = afx
  const bfx = Math.cos(bHeading), bfz = Math.sin(bHeading), brx = -bfz, brz = bfx
  const dx = bx - ax, dz = bz - az
  let maxGap = -Infinity
  const axes: [number, number][] = [[afx, afz], [arx, arz], [bfx, bfz], [brx, brz]]
  for (const [ux, uz] of axes) {
    const d = Math.abs(dx * ux + dz * uz)
    const pA = aHalfL * Math.abs(afx * ux + afz * uz) + aHalfW * Math.abs(arx * ux + arz * uz)
    const pB = bHalfL * Math.abs(bfx * ux + bfz * uz) + bHalfW * Math.abs(brx * ux + brz * uz)
    const g = d - (pA + pB)
    if (g > maxGap) maxGap = g
  }
  return -maxGap
}

export interface TeleportInfo {
  thingId?: number
  target?: readonly [number, number, number] | null
  reason?: string
}

type AliveTeleportListener = (info: { thingId?: number; target?: readonly [number, number, number] | null; reason: string }) => void

type AliveHookable = {
  place?: (thing: { id: number }, at: readonly [number, number, number], rot: readonly [number, number, number, number]) => void
  mount?: (thing: { id: number } | null, opts?: unknown) => void
}

interface AliveMethodBackup<F> {
  readonly orig: F
  readonly hadOwnProp: boolean
  readonly origDesc: PropertyDescriptor | undefined
  readonly wrapper: F
}

interface AliveHookState {
  readonly listeners: Set<AliveTeleportListener>
  readonly place?: AliveMethodBackup<NonNullable<AliveHookable['place']>>
  readonly mount?: AliveMethodBackup<NonNullable<AliveHookable['mount']>>
}

const aliveHooks = new WeakMap<object, AliveHookState>()

function restoreMethod<K extends 'place' | 'mount'>(
  obj: AliveHookable,
  key: K,
  backup: AliveMethodBackup<NonNullable<AliveHookable[K]>> | undefined,
): void {
  if (!backup || obj[key] !== backup.wrapper) return
  if (backup.hadOwnProp && backup.origDesc) {
    try {
      Object.defineProperty(obj, key, backup.origDesc)
    } catch {
      obj[key] = backup.orig
    }
  } else if (!backup.hadOwnProp) {
    try {
      delete obj[key]
    } catch {
      obj[key] = backup.orig
    }
  } else {
    obj[key] = backup.orig
  }
}

function attachAliveTeleportListener(
  aliveObj: AliveHookable,
  listener: AliveTeleportListener,
): () => void {
  let state = aliveHooks.get(aliveObj)
  if (!state) {
    const listeners = new Set<AliveTeleportListener>()
    let placeBackup: AliveMethodBackup<NonNullable<AliveHookable['place']>> | undefined
    let mountBackup: AliveMethodBackup<NonNullable<AliveHookable['mount']>> | undefined

    const rollback = installHooksAtomic([
      () => {
        if (typeof aliveObj.place !== 'function') return () => {}
        const orig = aliveObj.place
        const hadOwnProp = Object.prototype.hasOwnProperty.call(aliveObj, 'place')
        const origDesc = hadOwnProp ? Object.getOwnPropertyDescriptor(aliveObj, 'place') : undefined
        const wrapper: NonNullable<AliveHookable['place']> = function (this: unknown, thing, at, rot) {
          for (const fn of listeners) {
            try { fn({ thingId: thing?.id, target: at, reason: 'place' }) } catch { /* passive observer */ }
          }
          return orig.call(this, thing, at, rot)
        }
        placeBackup = { orig, hadOwnProp, origDesc, wrapper }
        aliveObj.place = wrapper
        return () => restoreMethod(aliveObj, 'place', placeBackup)
      },
      () => {
        if (typeof aliveObj.mount !== 'function') return () => {}
        const orig = aliveObj.mount
        const hadOwnProp = Object.prototype.hasOwnProperty.call(aliveObj, 'mount')
        const origDesc = hadOwnProp ? Object.getOwnPropertyDescriptor(aliveObj, 'mount') : undefined
        const wrapper: NonNullable<AliveHookable['mount']> = function (this: unknown, thing, opts) {
          for (const fn of listeners) {
            try { fn({ thingId: thing?.id, target: null, reason: 'mount' }) } catch { /* passive observer */ }
          }
          return orig.call(this, thing, opts)
        }
        mountBackup = { orig, hadOwnProp, origDesc, wrapper }
        aliveObj.mount = wrapper
        return () => restoreMethod(aliveObj, 'mount', mountBackup)
      },
    ])
    // Keep clean state; rollback is invoked manually when the last listener detaches.
    void rollback
    state = { listeners, place: placeBackup, mount: mountBackup }
    aliveHooks.set(aliveObj, state)
  }

  state.listeners.add(listener)
  let removed = false
  return () => {
    if (removed) return
    removed = true
    const current = aliveHooks.get(aliveObj)
    if (!current) return
    current.listeners.delete(listener)
    if (current.listeners.size === 0) {
      aliveHooks.delete(aliveObj)
      restoreMethod(aliveObj, 'mount', current.mount)
      restoreMethod(aliveObj, 'place', current.place)
    }
  }
}

export interface VehicleProbeOptions {
  alive: RecorderDeps['alive']
  street: RecorderDeps['street']
  groundAt: RecorderDeps['groundAt']
  tunnelY?: RecorderDeps['tunnelY']
  topAt: RecorderDeps['topAt']
  worldKind: RecorderDeps['worldKind']
  playerCell: () => [number, number, number]
  getClockNow: () => number
  onPlayerTeleport: () => void
  onVehicleCrash: () => void
  pushEvent: PushEventFn
  pushCrashEvent: PushCrashEventFn
  pushAnomaly: PushAnomalyFn
}

export interface VehicleProbe extends RecorderProbe {
  readonly drivenCount: number
  readonly lastNearbyCarsCount: number
  noteTeleport(info?: TeleportInfo): void
  nearbyVehicles(center: readonly [number, number, number], radius?: number): VehicleSnap[]
  trackRideTransition(): void
  checkVehiclesFast(fastDt: number, cars: VehicleSnap[], now: number): void
  sampleStruck(): void
  clear(): void
}

export function createVehicleProbe(opts: VehicleProbeOptions): VehicleProbe {
  let attached = false
  let cleanup: (() => void) | null = null

  const drivenIds = new Set<number>()
  let lastRidingId = 0
  let lastNearbyCarsCount = 0
  let flippedElapsed = 0
  let lastRidePos: { id: number; at: [number, number, number] } | null = null
  const pendingPlaces = new Map<number, { target: [number, number, number] | null; expiresAt: number }>()
  let untargetedTeleportUntil = -Infinity
  const overlapStreak = new Map<string, number>()
  const seenStruck = new WeakSet<object>()

  const noteTeleport = (info?: TeleportInfo) => {
    const clockNow = opts.getClockNow()
    const tNow = clockNow > 0 ? clockNow : performance.now()
    const rid = opts.alive.riding?.id
    const targetId = info?.thingId ?? rid
    if (info?.thingId === undefined || info.thingId === rid || !rid) {
      lastRidePos = null
      flippedElapsed = 0
      opts.onPlayerTeleport()
    }
    const target: [number, number, number] | null =
      info?.target && info.target.length >= 3 && info.target.every(Number.isFinite)
        ? [info.target[0], info.target[1], info.target[2]]
        : null
    if (targetId) {
      pendingPlaces.set(targetId, { target, expiresAt: tNow + 1500 })
    } else {
      untargetedTeleportUntil = Math.max(untargetedTeleportUntil, tNow + 1500)
    }
  }

  const nearbyVehicles = (center: readonly [number, number, number], radius = 900): VehicleSnap[] => {
    const out: VehicleSnap[] = []
    for (const t of opts.alive.things) {
      if (!isLivingVehicle(t)) continue
      const w = opts.alive.where(t)
      if (!w || Math.hypot(w.at[0] - center[0], w.at[2] - center[2]) >= radius) continue
      const heading = Math.atan2(w.front[2], w.front[0])
      const long = t.motor.front < 2 ? t.size[0] : t.size[2]
      const wide = t.motor.front < 2 ? t.size[2] : t.size[0]
      const dmg = opts.alive.damage?.(t)
      const crushCells = dmg && dmg.hoodDamage > 0 ? Math.min(2.35, dmg.hoodDamage * 2.35) : 0
      out.push({
        id: -t.id,
        kind: 'living',
        model: t.controls!,
        name: t.name,
        x: r1(w.at[0]), y: r1(w.at[1]), z: r1(w.at[2]),
        heading: r3(heading),
        v: r1(Math.abs(t.state?.speed ?? 0)),
        long, wide,
        road: '', lane: 0, s: 0, wait: '', stuck: 0, blocked: false, living: true, crushCells,
      })
    }
    const livingCount = out.length
    const st = opts.street()
    if (st) {
      const snaps = st.snapshot(center[0], center[2], radius)
      lastNearbyCarsCount = livingCount + snaps.length
      snaps.sort((a, b) => Math.hypot(a.x - center[0], a.z - center[2]) - Math.hypot(b.x - center[0], b.z - center[2]))
      for (const s of snaps) {
        if (out.length >= 24) break
        out.push(s)
      }
    } else {
      lastNearbyCarsCount = livingCount
    }
    return out
  }

  return {
    name: 'vehicle',
    get attached() { return attached },
    get drivenCount() { return drivenIds.size },
    get lastNearbyCarsCount() { return lastNearbyCarsCount },

    attach() {
      if (attached) return
      if (opts.alive && typeof opts.alive === 'object') {
        cleanup = attachAliveTeleportListener(opts.alive as unknown as AliveHookable, noteTeleport)
      } else {
        cleanup = () => {}
      }
      attached = true
    },

    dispose() {
      if (!attached && !cleanup) return
      const fn = cleanup
      cleanup = null
      attached = false
      fn?.()
    },

    noteTeleport,
    nearbyVehicles,

    trackRideTransition() {
      const riding = opts.alive.riding
      const rid = riding?.id ?? 0
      if (rid !== lastRidingId) {
        lastRidePos = null
        if (rid && riding) {
          drivenIds.add(rid)
          const w = opts.alive.where(riding)
          opts.pushEvent('mount', { id: rid, name: riding.name, ref: riding.ref, at: w?.at.map(r1) })
        } else if (lastRidingId) {
          opts.pushEvent('dismount', { id: lastRidingId, at: opts.playerCell().map(r1) })
        }
        lastRidingId = rid
      }
    },

    sampleStruck() {
      const riding = opts.alive.riding
      for (const s of opts.alive.struck) {
        if (seenStruck.has(s)) continue
        seenStruck.add(s)
        if (s.speed >= 25) {
          opts.pushEvent('impact', { a: s.a, b: s.b, speed: r1(s.speed), push: r1(s.push), flags: s.flags, at: s.at.map(r1) })
          if (riding && s.speed >= 35 && (s.a === riding.id || s.b === riding.id)) {
            opts.onVehicleCrash()
            opts.pushCrashEvent('crash', { speed: r1(s.speed), vehicle: riding.name })
          }
        }
      }
    },

    checkVehiclesFast(fastDt, cars, now) {
      const riding = opts.alive.riding
      const rw = riding ? opts.alive.where(riding) : null

      // 9a. Ridden vehicle flipped upside-down or physics explosion
      if (riding && rw && rw.at.every(Number.isFinite) && rw.rot.every(Number.isFinite)) {
        const upY = 1 - 2 * (rw.rot[0] * rw.rot[0] + rw.rot[2] * rw.rot[2])
        const speed = Math.abs(riding.state?.speed ?? 0)
        if (upY < -0.35 && speed < 8) {
          flippedElapsed += fastDt
          if (flippedElapsed >= 2.0) {
            opts.pushAnomaly(
              'vehicle_flipped',
              'medium',
              `Vehicle "${riding.name}" rolled over / upside down for ${flippedElapsed.toFixed(1)} s`,
              { id: riding.id, name: riding.name, upY: r2(upY), speed: r1(speed), at: rw.at.map(r1) },
              rw.at,
              `vehicle_flipped:${riding.id}`,
              8000,
            )
            flippedElapsed = 0
          }
        } else {
          flippedElapsed = 0
        }

        if (speed > 1100) {
          opts.pushAnomaly(
            'physics_explosion',
            'critical',
            `Vehicle "${riding.name}" hit impossible speed ${Math.round(speed * 0.36)} km/h`,
            { id: riding.id, name: riding.name, speedCells: r1(speed), kmh: Math.round(speed * 0.36), at: rw.at.map(r1) },
            rw.at,
            `physics_explosion:speed:${riding.id}`,
            4000,
          )
        }
        const pending = pendingPlaces.get(riding.id)
        if (pending && now > pending.expiresAt) pendingPlaces.delete(riding.id)
        const activePending = pendingPlaces.get(riding.id)
        if (lastRidePos && lastRidePos.id === riding.id && fastDt > 0 && fastDt < 0.25) {
          const jump = Math.hypot(rw.at[0] - lastRidePos.at[0], rw.at[1] - lastRidePos.at[1], rw.at[2] - lastRidePos.at[2])
          if (isExplosionJump(jump, fastDt)) {
            const matchesTargeted = Boolean(
              activePending
              && (activePending.target === null
                || Math.hypot(rw.at[0] - activePending.target[0], rw.at[1] - activePending.target[1], rw.at[2] - activePending.target[2]) <= Math.max(250, jump * 0.5)),
            )
            const matchesUntargeted = !activePending && now <= untargetedTeleportUntil
            if (matchesTargeted) {
              pendingPlaces.delete(riding.id)
            } else if (matchesUntargeted) {
              untargetedTeleportUntil = -Infinity
            } else {
              opts.pushAnomaly(
                'physics_explosion',
                'critical',
                `Vehicle "${riding.name}" jumped ${(jump / 10).toFixed(1)} m in ${Math.round(fastDt * 1000)} ms`,
                { id: riding.id, name: riding.name, jumpCells: r1(jump), dtMs: Math.round(fastDt * 1000), from: lastRidePos.at.map(r1), to: rw.at.map(r1) },
                rw.at,
                `physics_explosion:jump:${riding.id}`,
                4000,
              )
            }
          }
        }
        if (activePending?.target) {
          const toTarget = Math.hypot(rw.at[0] - activePending.target[0], rw.at[1] - activePending.target[1], rw.at[2] - activePending.target[2])
          if (toTarget <= 120) pendingPlaces.delete(riding.id)
        } else if (activePending && !lastRidePos) {
          pendingPlaces.delete(riding.id)
        }
        if (!lastRidePos && now <= untargetedTeleportUntil) untargetedTeleportUntil = -Infinity
        lastRidePos = { id: riding.id, at: [rw.at[0], rw.at[1], rw.at[2]] }
      } else {
        flippedElapsed = 0
        lastRidePos = null
      }

      // 9b. Vehicle-vehicle overlap / high-speed tunneling, 5-point building clipping, floating/sunk
      const activePairs = new Set<string>()
      const checkable = cars.filter((c) => !(c.kind !== 'living' && c.living))
      for (let i = 0; i < checkable.length; i++) {
        const a = checkable[i]
        if (isVehicleStuckAnomaly(a)) {
          opts.pushAnomaly(
            'vehicle_stuck',
            'medium',
            `Traffic ${a.name} stuck ${a.stuck.toFixed(1)} s on road ${a.road || '?'} (wait: ${a.wait || 'none'}${a.waitReason ? `, reason: ${a.waitReason}` : ''})`,
            { id: a.id, name: a.name, model: a.model, road: a.road, lane: a.lane, s: a.s, stuck: a.stuck, wait: a.wait, ...(a.waitReason ? { waitReason: a.waitReason } : {}) },
            [a.x, a.y, a.z],
            `vehicle_stuck:${a.id}`,
            15000,
          )
        }

        if (a.kind === 'living' || (a.kind === 'traffic' && a.v > 2)) {
          const fx = Math.cos(a.heading), fz = Math.sin(a.heading)
          const rx = -fz, rz = fx
          const hl = a.long * 0.38, hw = a.wide * 0.38
          const by = Math.floor(a.kind === 'living' ? a.y : a.y + 8)
          const pts: [number, number][] = [
            [a.x, a.z],
            [a.x + fx * hl + rx * hw, a.z + fz * hl + rz * hw],
            [a.x + fx * hl - rx * hw, a.z + fz * hl - rz * hw],
            [a.x - fx * hl + rx * hw, a.z - fz * hl + rz * hw],
            [a.x - fx * hl - rx * hw, a.z - fz * hl - rz * hw],
          ]
          let hitMat = 0, hitPts = 0
          for (const [px, pz] of pts) {
            const m = opts.worldKind(Math.floor(px), by, Math.floor(pz)) & 15
            if (BUILDING_MATERIALS.has(m)) { hitMat = m; hitPts++ }
          }
          const centerMat = opts.worldKind(Math.floor(a.x), by, Math.floor(a.z)) & 15
          if (BUILDING_MATERIALS.has(centerMat) || hitPts >= 2) {
            opts.pushAnomaly(
              'vehicle_in_solid',
              'high',
              `Vehicle ${a.name} [${a.kind}] embedded in solid building (mat ${hitMat}, ${hitPts}/5 pts)`,
              { id: a.id, kind: a.kind, name: a.name, model: a.model, road: a.road, v: a.v, material: hitMat, hitPts },
              [a.x, a.y, a.z],
              `vehicle_in_solid:${a.id}`,
              6000,
            )
          }
        }

        if (a.kind === 'traffic' || a.kind === 'parked') {
          const rx = Math.round(a.x), rz = Math.round(a.z)
          const rawG = opts.groundAt(rx, rz)
          const tunY = opts.tunnelY?.(rx, rz) ?? -1_000_000_000
          const g = tunY > -1_000_000 && a.y < rawG - 10 ? tunY : rawG
          const topMat = opts.topAt(rx, rz) & 15
          if (Number.isFinite(g) && g > -25 && topMat !== MAT_WATER && topMat !== MAT_LEAVES) {
            const dy = a.y - g
            if (dy < -8) {
              opts.pushAnomaly(
                'vehicle_ground_glitch',
                'medium',
                `${a.kind} ${a.name} sunk ${(Math.abs(dy) / 10).toFixed(1)} m into ground`,
                { id: a.id, kind: a.kind, name: a.name, model: a.model, road: a.road, y: a.y, ground: r1(g), deltaCells: r1(dy) },
                [a.x, a.y, a.z],
                `vehicle_ground_glitch:${a.id}`,
                15000,
              )
            } else if (dy > 12) {
              let support = false
              for (let k = 1; k <= 8; k++) {
                if ((opts.worldKind(Math.floor(a.x), Math.floor(a.y) - k, Math.floor(a.z)) & 15) !== 0) { support = true; break }
              }
              if (!support) {
                opts.pushAnomaly(
                  'vehicle_ground_glitch',
                  'medium',
                  `${a.kind} ${a.name} floating ${(dy / 10).toFixed(1)} m above ground`,
                  { id: a.id, kind: a.kind, name: a.name, model: a.model, road: a.road, y: a.y, ground: r1(g), deltaCells: r1(dy) },
                  [a.x, a.y, a.z],
                  `vehicle_ground_glitch:${a.id}`,
                  15000,
                )
              }
            }
          }
        }

        for (let j = i + 1; j < checkable.length; j++) {
          const b = checkable[j]
          if (Math.abs(a.x - b.x) > 120 || Math.abs(a.z - b.z) > 120 || Math.abs(a.y - b.y) > 25) continue
          if (a.kind === 'parked' && b.kind === 'parked') continue
          const aHalfLong = Math.max(2, a.long * 0.5 - (a.crushCells ?? 0) * 0.5)
          const bHalfLong = Math.max(2, b.long * 0.5 - (b.crushCells ?? 0) * 0.5)
          const pen = obbPenetration(a.x, a.z, a.heading, aHalfLong, a.wide * 0.5, b.x, b.z, b.heading, bHalfLong, b.wide * 0.5)
          if (pen >= OVERLAP_MIN_CELLS) {
            const pairKey = a.id < b.id ? `${a.id}:${b.id}` : `${b.id}:${a.id}`
            activePairs.add(pairKey)
            const streak = (overlapStreak.get(pairKey) ?? 0) + 1
            overlapStreak.set(pairKey, streak)
            if (pen >= OVERLAP_DEEP_CELLS || streak >= 2) {
              const mid: [number, number, number] = [(a.x + b.x) * 0.5, (a.y + b.y) * 0.5, (a.z + b.z) * 0.5]
              opts.pushAnomaly(
                'vehicle_overlap',
                'high',
                `Vehicles overlapping (${a.name} [${a.kind}] & ${b.name} [${b.kind}], depth ${(pen / 10).toFixed(2)} m)`,
                {
                  penetrationCells: r1(pen),
                  streak,
                  a: { id: a.id, kind: a.kind, model: a.model, name: a.name, x: a.x, y: a.y, z: a.z, heading: a.heading, v: a.v, road: a.road, lane: a.lane, s: a.s },
                  b: { id: b.id, kind: b.kind, model: b.model, name: b.name, x: b.x, y: b.y, z: b.z, heading: b.heading, v: b.v, road: b.road, lane: b.lane, s: b.s },
                },
                mid,
                `vehicle_overlap:${pairKey}`,
                5000,
              )
            }
          }
        }
      }
      for (const k of overlapStreak.keys()) if (!activePairs.has(k)) overlapStreak.delete(k)
    },

    clear() {
      drivenIds.clear()
      overlapStreak.clear()
      flippedElapsed = 0
      lastRidePos = null
      pendingPlaces.clear()
      untargetedTeleportUntil = -Infinity
    },
  }
}
