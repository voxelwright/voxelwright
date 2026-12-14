// The third-person combat optics' input (#1566): what glow.ts is told of this frame (bullet wakes, thermal emitters,
// the projected reticle, directional hit pulses, ADS bokeh) and the settings behind it. Every buffer is made once, and a
// frame with nothing to show returns null before any entity is scanned.
import { behind } from './behind-loader.ts'
import { actions } from '../../../../../engine/page/actions.ts'
import type { Offscreen } from '../../../../../engine/probe/gpu.ts'
import type { CombatTools } from '../../../../../engine/page/combat-api.ts'
import {
  extractHeroHeatEmitters,
  gateHitPulseTrigger,
  isCombatOpticsActive,
  MAX_HEAT_WAKES,
  MAX_THERMAL_EMITTERS,
  THERMAL_KIND_BRAKE,
  THERMAL_KIND_CHARACTER,
  THERMAL_KIND_ENGINE,
  THERMAL_KIND_FIRE,
  type CombatOpticsInput,
  type CombatOpticsWake,
  type CombatProjectedReticle,
  type CombatThermalMode,
  type ThermalEmitter,
} from '../../../../../engine/page/combat-optics.ts'
import type { HeroHeat } from '../../../../../engine/page/hero-mesh/heat.ts'
import type { ShooterTelemetry } from '../../../../../engine/page/hud-shell.ts'
import type { Thing } from '../../../../../engine/page/living.ts'
import type { View } from '../../../../../engine/page/march.ts'
import type { Piece } from '../../../../../engine/page/pieces.ts'

import type { CombatSpellsDeps } from './combat-spells.ts'

export interface CombatOpticsFeedContext {
  readonly deps: CombatSpellsDeps
  readonly reducedMotion: MediaQueryList | null
  /** The combat tools as they are now: null until loaded, and again while a lost device is replaced. */
  readonly combat: () => CombatTools | null
  readonly shooter: () => ShooterTelemetry
}

export function createCombatOpticsFeed({ deps, reducedMotion, combat: getCombat, shooter }: CombatOpticsFeedContext) {
  const {
    alive,
    me,
    moving,
    folkSeen,
    off,
    view,
    baseAimForward,
    getStreetLife,
    getPodiumActive,
  } = deps

  // Third-person combat optics state (#1566): zero-GC pre-allocated scratch buffers so idle frames do 0 work.
  let thermalMode: CombatThermalMode = 'off'
  let reducedFlashOverride: boolean | null = null
  let projectedReticleOn = true
  let adsBokehOverride: number | null = null
  let ambientRimStrength = 0.75
  let rawHitPulse = 0
  let hitPulseAngle = 0
  let rawSuppression = 0
  let lastHitFlashAt = -10
  let adsBokehBlend = 0

  const emitterScratch: ThermalEmitter[] = Array.from({ length: MAX_THERMAL_EMITTERS }, () => ({
    ax: 0, ay: 0, az: 0, bx: 0, by: 0, bz: 0, radius: 0, heat: 0, kind: 0,
  }))
  const wakeScratch: { ax: number; ay: number; az: number; bx: number; by: number; bz: number; radius: number; heat: number }[] =
    Array.from({ length: MAX_HEAT_WAKES }, () => ({ ax: 0, ay: 0, az: 0, bx: 0, by: 0, bz: 0, radius: 0, heat: 0 }))
  const reticlePosScratch: [number, number, number] = [0, 0, 0]
  const reticleNormScratch: [number, number, number] = [0, 1, 0]
  const reticleDirScratch: [number, number, number] = [0, 0, 1]
  const reticleColorScratch: [number, number, number] = [0.22, 1.05, 0.68]
  const reticleScratch: CombatProjectedReticle = {
    pos: reticlePosScratch,
    normal: reticleNormScratch,
    aimDir: reticleDirScratch,
    radius: 0,
    color: reticleColorScratch,
  }
  const opticsOutScratch: {
    view: View
    time: number
    depth: GPUTextureView | null
    depthSize: [number, number]
    night: number
    adsBokeh: number
    adsFocusDepth: number
    thermalMode: CombatThermalMode
    reticle: CombatProjectedReticle | null
    ambientRim: number
    hitPulse: number
    hitAngleRad: number
    suppression: number
    reducedFlash: boolean
    wakes: readonly CombatOpticsWake[]
    wakeCount: number
    emitters: readonly ThermalEmitter[]
    emitterCount: number
  } = {
    view: null as unknown as View,
    time: 0,
    depth: null,
    depthSize: [1, 1],
    night: 0,
    adsBokeh: 0,
    adsFocusDepth: 0,
    thermalMode: 'off',
    reticle: null,
    ambientRim: 0,
    hitPulse: 0,
    hitAngleRad: 0,
    suppression: 0,
    reducedFlash: false,
    wakes: wakeScratch,
    wakeCount: 0,
    emitters: emitterScratch,
    emitterCount: 0,
  }
  const FRONT_AXIS_DIRS: readonly (readonly [number, number, number])[] = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]
  const turnScratch: [number, number, number] = [0, 0, 0]
  const restOriginScratch: [number, number, number] = [0, 0, 0]
  const vehicleById = new Map<number, Thing>()
  const heroHeatRecency = new WeakMap<HeroHeat, { rev: number; lastHotSec: number }>()

  const turnVInto = (q: readonly number[], vx: number, vy: number, vz: number, out: [number, number, number]): [number, number, number] => {
    const qx = q[0], qy = q[1], qz = q[2], qw = q[3]
    const tx = 2 * (qy * vz - qz * vy)
    const ty = 2 * (qz * vx - qx * vz)
    const tz = 2 * (qx * vy - qy * vx)
    out[0] = vx + qw * tx + (qy * tz - qz * ty)
    out[1] = vy + qw * ty + (qz * tx - qx * tz)
    out[2] = vz + qw * tz + (qx * ty - qy * tx)
    return out
  }

  let vehicleMapLen = -1
  let vehicleMapFirstId = -1
  let vehicleMapLastId = -1
  let vehicleMapBuiltThisFrame = false
  const rebuildVehicleMap = () => {
    const list = alive.things
    vehicleById.clear()
    for (let i = 0; i < list.length; i++) {
      const item = list[i]
      if ((item.controls ?? 'drive') === 'drive') vehicleById.set(item.id, item)
    }
    vehicleMapLen = list.length
    vehicleMapFirstId = list.length > 0 ? list[0].id : -1
    vehicleMapLastId = list.length > 0 ? list[list.length - 1].id : -1
    vehicleMapBuiltThisFrame = true
  }
  const refreshVehicleMap = () => {
    const list = alive.things
    const firstId = list.length > 0 ? list[0].id : -1
    const lastId = list.length > 0 ? list[list.length - 1].id : -1
    if (list.length === vehicleMapLen && firstId === vehicleMapFirstId && lastId === vehicleMapLastId) return
    rebuildVehicleMap()
  }
  // Hoisted visitor state + callback so thermal collection allocates 0 closures per frame.
  let tmEx = 0, tmEy = 0, tmEz = 0, tmNowSec = 0, tmEmitCount = 0
  let tmCarWheels: ReturnType<NonNullable<typeof deps.getCarWheels>> = null
  const visitMovingThermal = (p: Piece, id: number) => {
    if (tmEmitCount >= MAX_THERMAL_EMITTERS) return
    const dx = p.pos[0] - tmEx, dy = p.pos[1] - tmEy, dz = p.pos[2] - tmEz
    if (dx * dx + dy * dy + dz * dz > 1400 * 1400) return
    const heroHeat = p.hero?.skin.heat
    if (heroHeat?.values) {
      const rest = heroHeat.restSize
      const cell = p.cell || 1
      restOriginScratch[0] = rest[0] * 0.5 * cell
      restOriginScratch[1] = rest[1] * 0.5 * cell
      restOriginScratch[2] = rest[2] * 0.5 * cell
      const hScale = heroHeatTempScale(heroHeat, tmNowSec)
      tmEmitCount = extractHeroHeatEmitters(
        heroHeat,
        p.pos,
        p.rot,
        restOriginScratch,
        cell,
        emitterScratch,
        tmEmitCount,
        4,
        hScale,
      )
    }
    let th = vehicleById.get(id)
    if (!th && !vehicleMapBuiltThisFrame) {
      rebuildVehicleMap()
      th = vehicleById.get(id)
    }
    if (th) {
      const fLocal = FRONT_AXIS_DIRS[(th.motor.front ?? 0) & 3]
      const fwd = turnVInto(p.rot, fLocal[0], fLocal[1], fLocal[2], turnScratch)
      const fwdX = fwd[0], fwdY = fwd[1], fwdZ = fwd[2]
      const engX = p.pos[0] + fwdX * 14.5
      const engY = p.pos[1] + fwdY * 14.5 + 3.8
      const engZ = p.pos[2] + fwdZ * 14.5
      tmEmitCount = pushEmitter(
        tmEmitCount,
        engX - fwdX * 4.5, engY, engZ - fwdZ * 4.5,
        engX + fwdX * 4.5, engY + 1.5, engZ + fwdZ * 4.5,
        7.8, 0.88, THERMAL_KIND_ENGINE,
      )
      const ws = tmCarWheels?.state.get(id)
      if (ws && th.motor.feet) {
        for (let wi = 0; wi < th.motor.feet.length && wi < ws.wheels.length && tmEmitCount < MAX_THERMAL_EMITTERS; wi++) {
          const bh = ws.wheels[wi].heat
          if (bh <= 0.12) continue
          const ft = th.motor.feet[wi]
          const lw = turnVInto(p.rot, ft.at[0], ft.at[1], ft.at[2], turnScratch)
          const wx = p.pos[0] + lw[0], wy = p.pos[1] + lw[1], wz = p.pos[2] + lw[2]
          tmEmitCount = pushEmitter(
            tmEmitCount,
            wx, wy - 1.2, wz,
            wx, wy + 1.2, wz,
            3.8, Math.min(1.35, 0.52 + bh * 0.85), THERMAL_KIND_BRAKE,
          )
        }
      }
    }
  }

  const heroHeatTempScale = (h: HeroHeat, nowSec: number): number => {
    let rec = heroHeatRecency.get(h)
    if (!rec) {
      rec = { rev: h.revision, lastHotSec: nowSec }
      heroHeatRecency.set(h, rec)
      return 1.0
    }
    if (h.revision !== rec.rev) {
      rec.rev = h.revision
      rec.lastHotSec = nowSec
      return 1.0
    }
    // Smoothly cool static burn-dose grids (e.g. old charred wrecks) after active heating stops.
    const idleSec = Math.max(0, nowSec - rec.lastHotSec)
    return 0.16 + 0.84 * Math.exp(-idleSec / 18.0)
  }

  const isReducedFlash = (): boolean =>
    reducedFlashOverride !== null
      ? reducedFlashOverride
      : Boolean((reducedMotion?.matches ?? false) || document.documentElement.dataset.vxMotion === 'reduce')

  const pushEmitter = (
    count: number,
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    radius: number, heat: number, kind: number,
  ): number => {
    if (count >= MAX_THERMAL_EMITTERS) return count
    const e = emitterScratch[count]
    e.ax = ax; e.ay = ay; e.az = az
    e.bx = bx; e.by = by; e.bz = bz
    e.radius = radius; e.heat = heat; e.kind = kind
    return count + 1
  }

  /**
   * Builds the zero-allocation `CombatOpticsInput` for `glow.ts` (#1566), or returns `null` when idle
   * so inactive frames pay strictly 0 Render Graph passes and 0 ms GPU overhead.
   */
  const combatOptics = (to: Offscreen, v: View, t: number, night: number): CombatOpticsInput | null => {
    if (off.has('combatOptics') || getPodiumActive()) return null
    const reduce = isReducedFlash()
    const shooterOn = shooter().active
    const aimForward = baseAimForward()
    const combat = getCombat()
    const feed = combat && (shooterOn || thermalMode !== 'off') ? combat.opticsFeed(v.eye, aimForward) : null

    // 1. Collect active bullet heat wakes + sustained-fire barrel shimmer plume (0 when idle or reducedFlash).
    let wakeCount = 0
    if (feed && !reduce) {
      const lim = Math.min(feed.wakes.length, MAX_HEAT_WAKES - 1)
      for (let i = 0; i < lim; i++) {
        const w = feed.wakes[i]
        const dst = wakeScratch[wakeCount++]
        dst.ax = w.a[0]; dst.ay = w.a[1]; dst.az = w.a[2]
        dst.bx = w.b[0]; dst.by = w.b[1]; dst.bz = w.b[2]
        dst.radius = w.radius; dst.heat = w.strength
      }
      if (feed.barrelHeat > 0.22 && feed.barrelPos && feed.barrelDir && wakeCount < MAX_HEAT_WAKES) {
        const dst = wakeScratch[wakeCount++]
        const b = feed.barrelPos
        const d = feed.barrelDir
        dst.ax = b[0] + d[0] * 1.4; dst.ay = b[1] + d[1] * 1.4 + 0.4; dst.az = b[2] + d[2] * 1.4
        dst.bx = dst.ax + d[0] * 2.2; dst.by = dst.ay + 3.4; dst.bz = dst.az + d[2] * 2.2
        dst.radius = 2.1 + feed.barrelHeat * 1.4
        dst.heat = Math.min(1, (feed.barrelHeat - 0.22) * 1.35)
      }
    }

    // 2. Projected world-surface-conforming laser/reticle when aiming/raised in shooter mode.
    let reticle: CombatProjectedReticle | null = null
    if (projectedReticleOn && shooterOn && (shooter().ads || shooter().raised) && feed?.reticle) {
      const rt = feed.reticle
      reticlePosScratch[0] = rt.pos[0]; reticlePosScratch[1] = rt.pos[1]; reticlePosScratch[2] = rt.pos[2]
      reticleNormScratch[0] = rt.normal[0]; reticleNormScratch[1] = rt.normal[1]; reticleNormScratch[2] = rt.normal[2]
      reticleDirScratch[0] = aimForward[0]; reticleDirScratch[1] = aimForward[1]; reticleDirScratch[2] = aimForward[2]
      reticleColorScratch[0] = thermalMode !== 'off' ? 0.25 : 0.20
      reticleColorScratch[1] = thermalMode !== 'off' ? 1.15 : 1.05
      reticleColorScratch[2] = thermalMode !== 'off' ? 1.05 : 0.65
      // Scale reticle radius smoothly with target distance (10 cm cells) so it stays crisp at 5 m..80 m.
      const rScale = Math.max(0.85, Math.min(4.8, 0.75 + rt.dist * 0.0085))
      ;(reticleScratch as { radius: number }).radius = rScale
      reticle = reticleScratch
    }

    // 3. Directional hit / suppression pulse (already WCAG trigger-gated in triggerHitPulse; zero per-frame spikes or allocs).
    const hitPulseNow = rawHitPulse
    const suppNow = rawSuppression

    // 4. Half-res ADS bokeh strength (0 when not ADS and no override).
    const effBokeh = adsBokehOverride !== null ? Math.max(0, Math.min(1, adsBokehOverride)) : (shooterOn ? adsBokehBlend : 0)

    // 5. Ambient character rim light (active during shooter combat in dark alleys, 0 when roaming idle).
    const wantRim = shooterOn && night > 0.22 && ambientRimStrength > 0.01 ? ambientRimStrength : 0
    const wantThermal = thermalMode !== 'off'

    // Fast exit BEFORE scanning entities if nothing is active: strict 0 CPU + 0 GPU + 0 alloc idle cost!
    if (!wantThermal && effBokeh <= 0.01 && !reticle && hitPulseNow <= 0.004 && suppNow <= 0.004 && wakeCount === 0 && wantRim <= 0.01) {
      return null
    }

    // 6. Populate 3D thermal/character emitter capsules (characters, HeroHeat grids, warm engines, glowing brakes, fires).
    let emitCount = 0
    if (wantThermal || wantRim > 0.01) {
      const ex = v.eye[0], ey = v.eye[1], ez = v.eye[2]
      const nowSec = performance.now() * 0.001
      // 6a. Nearby characters (`folkSeen` pedestrians + NPCs).
      const charRange2 = wantThermal ? 1100 * 1100 : 520 * 520
      for (const p of folkSeen.values()) {
        if (emitCount >= MAX_THERMAL_EMITTERS) break
        if (p.inCar) continue
        const dx = p.at[0] - ex, dy = p.at[1] - ey, dz = p.at[2] - ez
        if (dx * dx + dy * dy + dz * dz > charRange2) continue
        emitCount = pushEmitter(
          emitCount,
          p.at[0], p.at[1] + 2.5, p.at[2],
          p.at[0], p.at[1] + 15.8, p.at[2],
          4.1, 0.84, THERMAL_KIND_CHARACTER,
        )
      }
      if (wantThermal) {
        // 6b. Hero vehicle `HeroHeat` 3D `heatGrid` hotspots + warm engines + glowing brake rotors (zero-alloc O(1) lookup).
        vehicleMapBuiltThisFrame = false
        refreshVehicleMap()
        tmEx = ex; tmEy = ey; tmEz = ez; tmNowSec = nowSec; tmEmitCount = emitCount
        tmCarWheels = deps.getCarWheels?.() ?? null
        moving.forEach(visitMovingThermal)
        emitCount = tmEmitCount
        // 6c. Nearby ambient street traffic cars (warm engines + exhausts).
        const streetCars = getStreetLife()?.snapshot(ex, ez, 850) ?? null
        if (streetCars) {
          for (let i = 0; i < streetCars.length && emitCount < MAX_THERMAL_EMITTERS; i++) {
            const c = streetCars[i]
            const hx = Math.sin(c.heading), hz = Math.cos(c.heading)
            const engX = c.x + hx * 13.5
            const engY = c.y + 5.0
            const engZ = c.z + hz * 13.5
            emitCount = pushEmitter(
              emitCount,
              engX - hx * 4.0, engY, engZ - hz * 4.0,
              engX + hx * 4.0, engY + 1.2, engZ + hz * 4.0,
              7.2, 0.78, THERMAL_KIND_ENGINE,
            )
          }
        }
        // 6d. Hot firearm barrel signature when sustained firing in thermal mode.
        if (feed && feed.barrelHeat > 0.18 && feed.barrelPos && feed.barrelDir && emitCount < MAX_THERMAL_EMITTERS) {
          const b = feed.barrelPos
          const d = feed.barrelDir
          emitCount = pushEmitter(
            emitCount,
            b[0], b[1], b[2],
            b[0] + d[0] * 3.0, b[1] + d[1] * 3.0, b[2] + d[2] * 3.0,
            2.6, Math.min(1.25, 0.55 + feed.barrelHeat * 0.75), THERMAL_KIND_FIRE,
          )
        }
      }
    }

    opticsOutScratch.view = v
    opticsOutScratch.time = t
    opticsOutScratch.depth = to.depth
    opticsOutScratch.depthSize[0] = to.size[0]
    opticsOutScratch.depthSize[1] = to.size[1]
    opticsOutScratch.night = night
    opticsOutScratch.adsBokeh = effBokeh
    // Lock ADS focus plane to projected reticle's forward view depth when locked onto a target (else 0 = auto-focus).
    opticsOutScratch.adsFocusDepth = reticle
      ? Math.max(4, (reticle.pos[0] - v.eye[0]) * v.forward[0] + (reticle.pos[1] - v.eye[1]) * v.forward[1] + (reticle.pos[2] - v.eye[2]) * v.forward[2])
      : 0
    opticsOutScratch.thermalMode = thermalMode
    opticsOutScratch.reticle = reticle
    opticsOutScratch.ambientRim = wantRim
    opticsOutScratch.hitPulse = hitPulseNow
    opticsOutScratch.hitAngleRad = hitPulseAngle
    opticsOutScratch.suppression = suppNow
    opticsOutScratch.reducedFlash = reduce
    opticsOutScratch.wakeCount = wakeCount
    opticsOutScratch.emitterCount = emitCount
    return isCombatOpticsActive(opticsOutScratch) ? opticsOutScratch : null
  }

  /** Converts a world-space damage origin into a screen-space directional hit pulse, or radial suppression for self-origin collisions (#1566). */
  const onPlayerDamage = (from: { readonly x: number; readonly z: number }, strength = 0.75) => {
    const v = view()
    const ridePos = alive.riding ? moving.get(alive.riding.id)?.pos : null
    const selfX = ridePos ? ridePos[0] : (me.feet ? me.feet.at[0] : v.eye[0])
    const selfZ = ridePos ? ridePos[2] : (me.feet ? me.feet.at[2] : v.eye[2])
    const dx = from.x - selfX, dz = from.z - selfZ
    if (dx * dx + dz * dz < 2.25) {
      // Self-origin damage (e.g. vehicle collision passing player position) has no external bearing:
      // emit a non-directional radial impact jolt instead of a misleading top-of-screen directional arrow.
      setSuppression(Math.min(1, (Number(strength) || 0.5) * 0.55))
      return
    }
    const rightDot = dx * v.right[0] + dz * v.right[2]
    const fwdDot = dx * v.forward[0] + dz * v.forward[2]
    // Screen-space angle matching combat-optics.ts `atan2(-ndc.y, ndc.x)`: 0 = right, -pi/2 = ahead/top, pi/2 = behind/bottom, pi = left.
    const angle = Math.atan2(-fwdDot, rightDot)
    triggerHitPulse(angle, strength)
  }

  const triggerHitPulse = (angleRad: number, strength = 0.75) => {
    hitPulseAngle = Number.isFinite(angleRad) ? angleRad : 0
    const nowSec = performance.now() * 0.001
    const gated = gateHitPulseTrigger(Number(strength) || 0, rawSuppression, isReducedFlash(), nowSec, lastHitFlashAt)
    lastHitFlashAt = gated.nextLastFlashAt
    rawHitPulse = Math.max(rawHitPulse, gated.hitPulse)
  }
  const setSuppression = (strength: number) => {
    const gated = gateHitPulseTrigger(0, Number(strength) || 0, isReducedFlash(), 0, lastHitFlashAt)
    rawSuppression = Math.max(rawSuppression, gated.suppression)
  }

  return {
    combatOptics,
    onPlayerDamage,
    isReducedFlash,
    triggerHitPulse,
    setSuppression,
    /** Exponential decay of the directional hit and suppression edge pulses. */
    decayPulses(dt: number) {
      if (rawHitPulse > 0) {
        rawHitPulse *= Math.exp(-dt * 4.4)
        if (rawHitPulse < 0.003) rawHitPulse = 0
      }
      if (rawSuppression > 0) {
        rawSuppression *= Math.exp(-dt * 1.65)
        if (rawSuppression < 0.003) rawSuppression = 0
      }
    },
    /** Eases the ADS bokeh toward `wanted`, or toward the override where one is set; at once under reduced flash. */
    followAdsBokeh(wanted: number, dt: number, reduce: boolean) {
      const target = adsBokehOverride ?? wanted
      adsBokehBlend = reduce ? target : adsBokehBlend + (target - adsBokehBlend) * (1 - Math.exp(-dt / 0.05))
      if (Math.abs(adsBokehBlend - target) < 0.005) adsBokehBlend = target
    },
    get thermalMode() { return thermalMode },
    set thermalMode(mode: CombatThermalMode) { thermalMode = mode },
    set reducedFlashOverride(on: boolean | null) { reducedFlashOverride = on },
    get projectedReticle() { return projectedReticleOn },
    set projectedReticle(on: boolean) { projectedReticleOn = on },
    get adsBokeh() { return adsBokehOverride },
    set adsBokeh(strength: number | null) { adsBokehOverride = strength },
    get ambientRim() { return ambientRimStrength },
    set ambientRim(strength: number) { ambientRimStrength = strength },
  }
}
