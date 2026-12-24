// Per-frame driving physics/audio/FX/camera loop and dynamic vehicle light emission.
import { actions } from "../../../engine/page/actions.ts"
import { getActiveSimClock } from "../../../engine/runtime/sim-clock.ts"
import { enterRank, type Footprint } from "../../../engine/page/hud-enter.ts"
import { damageOf } from "../../../engine/page/vehicle-damage.ts"
import { AHEAD, clearWay, roomAfter } from "../../../engine/page/eye.ts"
import { crashGridShown, ENGINE_FIRE, engineLevel } from "../../../engine/page/crash-field.ts"
import { getSculptedCarManifest } from "../../../engine/page/sculpted-car-manifest.ts"
import { syncCockpitWindshieldDamage } from "../../../engine/page/vehicle-damage-glass.ts"
import {
  computeUnderstructureEffectAnchorsInto,
  createUnderstructureEffectAnchorsScratch,
} from "../../../engine/page/vehicle-damage-understructure.ts"
import { MARKED_PATROL, emitEmergencyFlashers } from "../../../engine/page/traffic-ai.ts"
import { huskStreet } from "../../../engine/page/husk-car.ts"
import type { Piece } from "../../../engine/page/pieces.ts"
import { setVehicleSteer } from "../../../engine/page/wheels.ts"
import {
  AHEADS, ENGINE_SEEN, EYE_OUT, FRONTS, HEAD_ROOM, RUBBER_SLIP, SCHEMES, SITTING_EYE,
  curveSteer, driftRise, powertrainOf, schemeCodeOf, shouldEmitPatrolFlashers, stepPoliceHornSiren, turned,
  type Living, type Thing,
} from "../../../engine/page/living/types.ts"
import { feelTyres, resetTyres } from "../../../engine/page/living/tyres.ts"
import { feelScrape, hearScrape, resetScrape } from "../../../engine/page/living/scrape.ts"
import { clearEye, fitCabin, landed, rollingOn } from "../../../engine/page/living/cabin.ts"
import { isSculptedThing, type LivingShared } from "./state.ts"
import { createSteam } from "./steam.ts"

/** A police car by its model, which has no other paint. A summoned car names its mesh in `husk`, a street car in `modelId`. */
const marked = (car: Thing): boolean => (car.husk?.id ?? car.modelId) === MARKED_PATROL

/** The core tells of the driven car in every step it takes. After this long without a word (the world's seconds) what it said last is over. */
const UNHEARD = 0.3
const NO_WAY = [0, 0, 0] as const
/** The share of a fall that the eye outside is thrown down by as the wheels come down: the springs take the rest of it slowly. */
const LANDS = 0.5

/** The box round everything drawn of a thing, in its own cells: `[x0, y0, z0, x1, y1, z1]`. */
const visualBoxOf = (thing: Thing): [number, number, number, number, number, number] => {
  const box: [number, number, number, number, number, number] = [0, 0, 0, thing.size[0], thing.size[1], thing.size[2]]
  for (const p of thing.fine ?? thing.kept ?? []) {
    for (let a = 0; a < 3; a++) {
      box[a] = Math.min(box[a], p.low[a])
      box[a + 3] = Math.max(box[a + 3], p.low[a] + p.size[a] / p.per)
    }
  }
  return box
}

/** The longest a driver who asked to get out goes on braking before they are set down as they are (seconds). */
const EXIT_BRAKE_SECONDS = 4
/** Longer than this with no wheel on the ground (seconds) is a flight, not a kerb: there is nothing to brake on. */
const EXIT_AIR_SECONDS = 0.15
/** However it goes, they are out of the seat by then (seconds). */
const EXIT_GIVE_UP_SECONDS = EXIT_BRAKE_SECONDS + 2
/** Slower than this (cells a second) the handbrake finishes the stop. */
const EXIT_HANDBRAKE_SPEED = 10

const WET_SPRAY_COL: readonly [number, number, number, number] = [0.46, 0.52, 0.58, 0.42]
const WET_DRIFT_COL: readonly [number, number, number] = [0.76, 0.83, 0.90]
const DRY_PAVED_COL: readonly [number, number, number] = [0.86, 0.87, 0.90]
const DIRT_DUST_COL: readonly [number, number, number] = [0.64, 0.52, 0.36]

/** Zero-GC tire smoke/spray colour: darker translucent mist (4th component alphaScale=0.42) for wet non-drift braking so rear road crimson reflections stay clear (#2096). */
export function wetTireSmokeColor(wet: boolean, drifting: boolean, paved: boolean): readonly [number, number, number] | readonly [number, number, number, number] {
  return wet ? (drifting ? WET_DRIFT_COL : WET_SPRAY_COL) : paved ? DRY_PAVED_COL : DIRT_DUST_COL
}

/** Zero-GC tire smoke/spray intensity: suppresses non-drift wet braking/cruising puff veil (roosterTail handles wet tire spray) while keeping full drift and dry brake smoke (#2096). */
export function wetTireSmokeLevel(
  wet: boolean,
  drifting: boolean,
  paved: boolean,
  wheelSlip: number,
  horizSpeed: number,
  frontSteerOnly: boolean,
): number {
  const raw = frontSteerOnly
    ? wheelSlip
    : Math.max(
        wheelSlip,
        wet && horizSpeed > 55 ? Math.min(0.32, (horizSpeed - 50) / 220) : 0,
        !paved && horizSpeed > 30 ? Math.min(0.65, horizSpeed / 120) : 0,
      )
  return wet && !drifting ? 0 : raw
}

const thrown: [number, number, number] = [0, 0, 0]
/**
 * Where a tyre throws its smoke (#2573), in the units `fx.smoke` takes. The car's own air drags it along, so a fast slide leaves
 * a trail behind the car and not a puff behind the eye; a wheel that spins on the spot throws it back and out from the car's side.
 */
export function tyreThrow(vel: readonly number[], front: readonly number[], right: readonly number[], side: number, spin: number, speed: number, up: number): readonly [number, number, number] {
  const back = spin * Math.max(0, 1 - speed / 110) * 120, out = (18 + 34 * spin) * Math.sign(side)
  thrown[0] = vel[0] * 0.9 - front[0] * back + right[0] * out
  thrown[1] = up
  thrown[2] = vel[2] * 0.9 - front[2] * back + right[2] * out
  return thrown
}

export function createLivingFrame(ls: LivingShared): Pick<Living, "lights" | "frame"> {
  const sculptedEngineAnchorScratch = createUnderstructureEffectAnchorsScratch()
  const sculptedPoseOffScratch: [number, number, number] = [0, 0, 0]
  let cockpitWindshieldActive = false
  const steamLeft = createSteam()
  const __methods: Pick<Living, "lights" | "frame"> = {
    lights(sink) {
      const emitFor = (car: Thing, head: number, brake: number, rev: number, boost: number, isPlayer: boolean) => {
        if (head <= 0.01 && brake <= 0.04 && rev <= 0.05 && boost <= 0.05) return
        const at = ls.where(car)
        if (!at) return
        const deform = ls.dents.get(ls.dentId(car, 0))
        const dmg = deform?.hoodDamage ?? 0
        const mask = ls.computeLampMask(deform, ls.lampClock, car.id)
        const headMul = Math.max(0.45, 1 - dmg * 0.45)
        const effHead = head * headMul
        if (effHead <= 0.01 && brake <= 0.04 && rev <= 0.05 && boost <= 0.05) return
        const fwd = turned(at.rot, FRONTS[car.motor.front])
        const up = turned(at.rot, [0, 1, 0])
        const rx = fwd[1] * up[2] - fwd[2] * up[1]
        const ry = fwd[2] * up[0] - fwd[0] * up[2]
        const rz = fwd[0] * up[1] - fwd[1] * up[0]
        const rl = Math.hypot(rx, ry, rz) || 1
        const halfLen = (car.motor.front < 2 ? car.size[0] : car.size[2]) * 0.5
        const halfWide = (car.motor.front < 2 ? car.size[2] : car.size[0]) * 0.5
        const halfH = car.size[1] * 0.5
        const boxFloor = ls.placeOf(car, [car.size[0] * 0.5, 0, car.size[2] * 0.5])
        const bx = boxFloor ? boxFloor[0] : at.at[0] - up[0] * halfH
        const by = boxFloor ? boxFloor[1] : at.at[1] - up[1] * halfH
        const bz = boxFloor ? boxFloor[2] : at.at[2] - up[2] * halfH
        // A summoned car names its mesh in `husk`; a street car woken and taken has only its `modelId` (#1984).
        const meshId = car.husk?.id ?? car.modelId
        const exhaustTips = powertrainOf(car) !== 'combustion'
          ? []
          : (meshId ? huskStreet()?.exhaustTipsFor?.(meshId) ?? null : null)
        sink.addVehicle(
          bx, by, bz,
          fwd[0], fwd[1], fwd[2],
          rx / rl, ry / rl, rz / rl,
          up[0], up[1], up[2],
          halfLen, halfWide, car.size[1],
          effHead, brake, rev, 0, boost, isPlayer,
          mask, meshId ? huskStreet()?.lampAtFor(meshId) ?? null : null,
          exhaustTips,
        )
      }
      if (ls.riding && ls.riding.alive && (ls.riding.controls ?? 'drive') === 'drive') {
        emitFor(ls.riding, ls.lampState[2], ls.lampState[0], ls.lampState[1], ls.telemetryNow?.boosting ? 1 : 0, true)
      }
      // Also project real headlight cones, brake-light road glow, and police emergency strobes for all living vehicles.
      for (const car of ls.things) {
        if (!car.alive || (car.controls ?? 'drive') !== 'drive') continue
        const p = ls.looks.get(car)?.[0]?.piece ?? ls.o.piece(car.id)
        if (car !== ls.riding) {
          const lamps = p?.lamps
          if (lamps && (lamps[2] > 0.05 || lamps[0] > 0.05 || lamps[1] > 0.05)) {
            emitFor(car, lamps[2], lamps[0], lamps[1], 0, true)
          }
        }
        // Only an active patrol car (wearing its patrol livery, driven by the player) emits roof/body strobes here;
        // civilian Caliber Interceptors and parked patrol cars stay dark, and AI emergency vehicles emit in street.ts.
        // A marked car off the street is lit by the street, with its lenses. One that was summoned is drawn and lit here.
        if (shouldEmitPatrolFlashers(car === ls.riding, car.alive, p?.hero?.liveryOn || car.husk?.id === MARKED_PATROL, car.strobes)) {
          const at = ls.where(car)
          if (at) {
            const fwd = turned(at.rot, FRONTS[car.motor.front])
            const hdg = Math.atan2(fwd[2], fwd[0])
            const up = turned(at.rot, [0, 1, 0])
            const by = at.at[1] - up[1] * car.size[1] * 0.5
            emitEmergencyFlashers(sink, {
              x: at.at[0], y: by, z: at.at[2], heading: hdg, height: car.size[1],
              emergency: 'police', sirenActive: true, seed: car.id,
            }, ls.lampClock)
          }
        }
      }
    },
    frame(dt) {
      ls.follow()
      ls.breakOwedWindow()
      ls.tendPanes()
      ls.syncGrip()
      ls.syncKeep()
      const rawRate = ls.o.rate ? ls.o.rate() : 1
      const worldRate = Number.isFinite(rawRate) && rawRate > 0 ? rawRate : 0
      const worldDt = dt * worldRate
      ls.lampClock += worldDt
      // Sync per-corner lamp masks (knockout + damaged electrical flicker) on vehicles wearing looks and legacy carved hulls.
      for (const [thing, worn] of ls.looks) {
        const deform = ls.dents.get(ls.dentId(thing, 0))
        const mask = deform ? ls.computeLampMask(deform, ls.lampClock, thing.id) : undefined
        for (const w of worn) w.piece.lampMask = mask
      }
      for (const thing of ls.things) {
        if (!ls.isCarved(thing) || ls.looks.has(thing)) continue
        const body = ls.o.piece(thing.id)
        if (!body) continue
        const deform = ls.dents.get(ls.dentId(thing, 0))
        body.lampMask = deform ? ls.computeLampMask(deform, ls.lampClock, thing.id) : undefined
      }
      // A struck engine steams (0.25), then smokes (0.52), then burns (0.78, #37, #584), under the bonnet at its front:
      // how far it goes is crash-field.ts `engineLevel`'s, by how near the car is to breaking (#704).
      if (ls.o.fx?.engine) {
        for (const [thing, worn] of ls.looks) {
          let level = 0, source: Piece | undefined
          for (const { piece } of worn) {
            const heat = piece.deform ? engineLevel(piece.deform.hoodDamage, ls.chassisOf(thing), piece.deform.health) : 0
            if (heat > level) { level = heat; source = piece }
          }
          if (level < 0.25 || !source) continue
          const engineDt = (ls.reducedMotion.matches ? dt * 0.4 : dt) * steamLeft(thing, level, ls.lampClock)
          const f = FRONTS[thing.motor.front], half = (thing.motor.front < 2 ? thing.size[0] : thing.size[2]) * 0.5
          const lat = [-f[2], 0, f[0]]
          const halfW = (thing.motor.front < 2 ? thing.size[2] : thing.size[0]) * 0.5
          const cd = source.deform?.cornerDamage
          const sideBias = cd && (cd[0] > 0.1 || cd[1] > 0.1) ? (cd[1] - cd[0]) / Math.max(cd[0] + cd[1], 0.1) : 0
          // Emit radiator steam right from the crushed front corner / popped hood-fender lip (not through intact center hood!).
          const ventFrac = level < 0.52 ? 0.88 : 0.82
          const ventY = level < 0.52 ? 0.40 : 0.52
          const latOff = level < 0.52 ? sideBias * halfW * 0.46 : 0
          const at = ls.placeOf(thing, [
            thing.size[0] / 2 + f[0] * half * ventFrac + lat[0] * latOff,
            thing.size[1] * ventY,
            thing.size[2] / 2 + f[2] * half * ventFrac + lat[2] * latOff,
          ])
          if (at && Math.hypot(at[0] - ls.o.pose.x * ls.M, at[1] - ls.o.pose.y * ls.M, at[2] - ls.o.pose.z * ls.M) < ENGINE_SEEN) ls.o.fx.engine(at, level, engineDt, source)
        }
        // Sculpted vehicles with `looks: []` emit radiator steam -> smoke -> engine-bay fire from under-structure anchors (#2188, #2189).
        const hsEngine = huskStreet()
        for (const thing of ls.things) {
          if (!thing.alive || ls.looks.has(thing) || !isSculptedThing(thing)) continue
          const deform = ls.dents.get(ls.dentId(thing, 0))
          const body = ls.o.piece(thing.id)
          if (!deform || !body) continue
          const quickLevel = engineLevel(deform.hoodDamage, ls.chassisOf(thing), deform.health)
          if (quickLevel < 0.25) continue
          const engineDt = (ls.reducedMotion.matches ? dt * 0.4 : dt) * steamLeft(thing, quickLevel, ls.lampClock)
          const modelId = thing.husk?.id ?? thing.modelId
          const manifest = modelId ? getSculptedCarManifest(modelId) : null
          const anchors = modelId ? (hsEngine?.understructureAnchorsFor?.(modelId) ?? null) : null
          const b = body.born
          sculptedPoseOffScratch[0] = b.low[0] - thing.low[0] + b.com[0]
          sculptedPoseOffScratch[1] = b.low[1] - thing.low[1] + b.com[1]
          sculptedPoseOffScratch[2] = b.low[2] - thing.low[2] + b.com[2]
          computeUnderstructureEffectAnchorsInto(
            {
              manifest,
              scaleFit: manifest ?? 1,
              anchors,
              pose: { pos: body.pos, rot: body.rot, size: thing.size, off: sculptedPoseOffScratch },
              hoodDamage: deform.hoodDamage,
              chassis: ls.chassisOf(thing),
              health: deform.health,
              crashGrid: crashGridShown(deform) ?? null,
              coarseSize: thing.size,
              per: deform.per > 0 ? deform.per : 4,
            },
            sculptedEngineAnchorScratch,
          )
          if (!sculptedEngineAnchorScratch.active) continue
          // Emit fire from inside the open radiator/engine bay when the hood is still attached so flames lick
          // out through the unlatched hood gap rather than floating on top of outer hood skin (#2188, #2189).
          const hoodDetached = (((thing.detachedPanels ?? 0) | (thing.durableDamage?.detached_panels ?? 0)) & (1 << 2)) !== 0
          const at =
            sculptedEngineAnchorScratch.stage === 'fire' && !hoodDetached
              ? sculptedEngineAnchorScratch.radiatorWorld
              : sculptedEngineAnchorScratch.primaryEmitWorld
          if (Math.hypot(at[0] - ls.o.pose.x * ls.M, at[1] - ls.o.pose.y * ls.M, at[2] - ls.o.pose.z * ls.M) < ENGINE_SEEN) {
            ls.o.fx.engine(at, sculptedEngineAnchorScratch.level, engineDt, undefined, sculptedEngineAnchorScratch.outDir)
          }
        }
        // Stationary / tumbling charred wreck hulks emit Stage-3 fire & thick soot that gradually settle to dark smoke.
        for (const [id, wreck] of ls.smolderingWrecks) {
          const body = ls.o.piece(id)
          if (!body) { ls.smolderingWrecks.delete(id); continue }
          wreck.age += worldDt
          if (wreck.age >= wreck.maxAge) { ls.smolderingWrecks.delete(id); continue }
          const off = turned(body.rot, wreck.hoodFromCom)
          const at: [number, number, number] = [body.pos[0] + off[0], body.pos[1] + off[1], body.pos[2] + off[2]]
          const level = wreck.age < 15 ? 1.0 : Math.max(0.42, 1.0 - ((wreck.age - 15) / (wreck.maxAge - 15)) * 0.58)
          if (Math.hypot(at[0] - ls.o.pose.x * ls.M, at[1] - ls.o.pose.y * ls.M, at[2] - ls.o.pose.z * ls.M) < ENGINE_SEEN) {
            const wreckPiece = ls.chunkSkins.get(id)?.piece
            ls.o.fx.engine(at, level, ls.reducedMotion.matches ? dt * 0.4 : dt, wreckPiece?.hero ? wreckPiece : undefined)
          }
        }
      }
      if (!ls.riding) {
        if (cockpitWindshieldActive) {
          syncCockpitWindshieldDamage(ls.cabin, { inside: false })
          cockpitWindshieldActive = false
        }
        if (ls.fovLeft) {
          ls.fovLeft = Math.abs(ls.fovLeft) < 0.05 ? 0 : ls.fovLeft * Math.exp(-dt / 0.12)
          ls.o.lens?.(ls.fovLeft, 0, 0, 0)
        }
        if (ls.o.suppressEnter?.()) {
          ls.near = null
          ls.company.onFoot(dt)
          ls.reach(null)
          return false
        }
        // The nearest thing to get into. On foot that is one within two metres of the body and looked at (#1277), the one
        // faced before one a little nearer (#2359); with
        // the free camera, which has no body to stand beside a thing, one within a few steps of the eye.
        const body = ls.o.body?.() ?? null
        const lookX = Math.sin(ls.o.pose.yaw), lookZ = -Math.cos(ls.o.pose.yaw)
        ls.near = null
        let best = Infinity
        for (const thing of ls.things) {
          const at = ls.where(thing)
          if (!at) continue
          let far: number | null
          if (body) {
            const alongX = thing.motor.front < 2
            // About the box's middle, not `at.at`: that is the middle of mass, which can sit well off it. The height
            // stays the mass's, which is what ENTER_DROP is measured from.
            const middle = ls.placeOf(thing, [thing.size[0] / 2, thing.size[1] / 2, thing.size[2] / 2]) ?? at.at
            ls.outline.x = middle[0]; ls.outline.y = at.at[1]; ls.outline.z = middle[2]; ls.outline.fx = at.front[0]; ls.outline.fz = at.front[2]
            ls.outline.halfLong = thing.size[alongX ? 0 : 2] / 2; ls.outline.halfWide = thing.size[alongX ? 2 : 0] / 2
            far = enterRank(body, lookX, lookZ, ls.outline)
          } else {
            far = Math.hypot(at.at[0] - ls.o.pose.x * ls.M, at.at[1] - ls.o.pose.y * ls.M, at.at[2] - ls.o.pose.z * ls.M) - Math.max(...thing.size) / 2
            if (far >= 45) far = null
          }
          if (far !== null && far < best) { best = far; ls.near = thing }
        }
        ls.reach(ls.near)
        ls.company.onFoot(dt)
        return false
      }
      ls.reach(null)
      const scheme = SCHEMES[ls.riding.controls ?? 'drive'], axes = { go: 0, turn: 0, rise: 0 }
      const isDrive = scheme.name === 'drive', passenger = ls.seatName !== 'driver'
      if (isDrive) ls.company.listen(ls.riding, dt)
      if (passenger) ls.company.riding(ls.riding, dt)
      else for (const line of scheme.lines) {
        if (line.once) continue
        const k0 = schemeCodeOf(line.keys[0]), k1 = schemeCodeOf(line.keys[1])
        const way = (k0 && ls.o.input.held(k0) ? 1 : 0) - (k1 && ls.o.input.held(k1) ? 1 : 0)
        for (const axis of ls.AXES_3) if (line[axis]) axes[axis] += way * line[axis]
      }
      // A pad's analog axes (triggers and a curved left stick), and by touch the scheme's keys (drive-touch.ts), added to
      // what the keys say. A car by touch never reads the move stick but through its scheme (slide steers by it, across only).
      const gp = ls.o.input.driveAxes ?? null
      const blocked = ls.o.input.movementBlocked
      const t = isDrive && !passenger && !blocked ? ls.touch.read() : null
      if (passenger) {
        // What the driver asks of it, as the world tells it: the engine, the lamps and the wheels are heard and seen to answer that.
        axes.go = ls.riding.state?.go ?? 0; axes.turn = ls.riding.state?.turn ?? 0; axes.rise = 0
      }
      if (isDrive && !passenger) { const n = ls.touch.note(); if (n !== ls.lastNote) { ls.lastNote = n; ls.dhNote.textContent = n; ls.dhNote.hidden = !n } }
      if (isDrive && t) {
        axes.go = Math.max(-1, Math.min(1, axes.go + t.go + (gp?.go ?? 0)))
        axes.turn = Math.max(-1, Math.min(1, axes.turn + t.turn + (gp?.turn ?? 0)))
        axes.rise = Math.max(-1, Math.min(1, axes.rise + t.rise + (gp?.handbrake ?? 0)))
      } else if (!passenger) {
        const stick = ls.o.input.stick
        axes.go = Math.max(-1, Math.min(1, axes.go - stick[1]))
        axes.turn = Math.max(-1, Math.min(1, axes.turn + stick[0]))
        axes.rise = Math.max(-1, Math.min(1, axes.rise + ls.held.rise))
      }
      if (blocked && !passenger) axes.go = axes.turn = axes.rise = 0
      if (isDrive && !passenger) {
        axes.turn = curveSteer(axes.turn, ls.tune.steerCurve)
        axes.rise = driftRise(axes.rise, axes.turn, axes.go, ls.telemetryNow?.kmh ?? 0, ls.tune.driftBias)
        if (ls.race.hold) { axes.go = 0; axes.rise = 1 }
      }
      const asked = blocked ? undefined : ls.once
      ls.once = undefined
      if (passenger && asked === 'leave' && ls.company.leave(ls.riding) && !ls.riding) return false
      if (!passenger && (asked === 'leave' || ls.leaving !== null)) {
        // Nobody steps out of a rolling car: the driver stops it first, or jumps. Asked again, off the ground or not stopping, they go at once.
        const air = ls.riding.state?.feet === 0
        ls.leavingAir = air && ls.leaving !== null ? ls.leavingAir + dt : 0
        const hurry = (asked === 'leave' && ls.leaving !== null) || (air && (ls.leaving === null || ls.leavingAir > EXIT_AIR_SECONDS)) || (ls.leaving ?? 0) > EXIT_BRAKE_SECONDS
        const first = isDrive && (ls.leaving ?? 0) <= EXIT_GIVE_UP_SECONDS && ls.o.exitWaits?.(ls.riding, hurry)
        if (!first) {
          ls.leaving = null
          if (!isDrive || !ls.o.onExit?.(ls.riding)) ls.mount(null)
          return false
        }
        ls.leaving = (ls.leaving ?? 0) + dt
        // The pedal is theirs no more, the wheel still is. The brake is let go of before it is reverse, and the handbrake holds.
        const along = ls.riding.state?.speed ?? 0
        axes.go = first === 'brake' && Math.abs(along) > EXIT_HANDBRAKE_SPEED ? -Math.sign(along) : 0
        axes.rise = first === 'brake' && !axes.go ? 1 : 0
      }
      const once = asked === 'leave' ? undefined : asked
      const boostAsk = isDrive && !passenger && !blocked && ls.leaving === null && !ls.race.hold && (ls.race.boost ?? (actions.held(ls.o.input, 'sprint') || ls.o.input.held('ShiftRight') || !!t?.boost || (gp?.boost ?? 0) > 0.5))
      const rainWet = isDrive && ls.o.fx ? Math.max(0, Math.min(1, ls.o.fx.rain())) : 0
      // Said when it changes, and again four times a second: what a thing is told holds for a second only.
      // Rain wetness is owned by the core's `bodies_set_env` (`rain_intensity`) for every vehicle (#307), so
      // `tell` no longer duplicates wetness per rider.
      const qGo = Math.round(axes.go * 1000)
      const qTurn = Math.round(axes.turn * 1000)
      const qRise = Math.round(axes.rise * 1000)
      const qBoost = boostAsk ? 1 : 0
      ls.since += dt
      // A world on a server is told at a pace it takes (drive-pace.ts, #2387); one of the page's own, every frame.
      if (passenger) { /* Theirs is not the word on what it does. */ }
      else if (ls.o.world) ls.tellPaced(ls.riding, axes.go, axes.turn, axes.rise, once, isDrive ? boostAsk : undefined)
      else if (qGo !== ls.saidGo || qTurn !== ls.saidTurn || qRise !== ls.saidRise || qBoost !== ls.saidBoost || once || (ls.since > 0.25 && (axes.go !== 0 || axes.turn !== 0 || axes.rise !== 0 || boostAsk))) {
        ls.tell(ls.riding, axes.go, axes.turn, axes.rise, once, isDrive ? boostAsk : undefined)
        ls.saidGo = qGo; ls.saidTurn = qTurn; ls.saidRise = qRise; ls.saidBoost = qBoost
        ls.since = 0
      }
      // The head still turns, round the thing.
      const [right, up] = ls.o.input.turn()
      const at = ls.where(ls.riding)
      // Driving telemetry, 6-speed gearbox, procedural engine/tire/road audio, and tire smoke / skidmarks.
      let longAcc = 0, latSpeed = 0, fwdSpeed = 0, horizSpeed = 0, slipAmt = 0, drifting = false, onWheels = ls.riding.motor.feet.length, rough = 0, tyreSmoke = 0
      let boostFuel = 1, boosting = false, launching = false, burnoutCharge = 0
      if (isDrive && at && dt > 0) {
        const pt = powertrainOf(ls.riding)
        const isCombustion = pt === 'combustion'
        const isPolice = marked(ls.riding) || Boolean(ls.looks.get(ls.riding)?.[0]?.piece.hero?.liveryOn)
        const wantHorn = !passenger && (actions.held(ls.o.input, 'horn') || ls.held.horn)
        stepPoliceHornSiren(ls.policeHornSiren, isPolice, wantHorn, dt)
        if (ls.policeHornSiren.hornOn !== ls.hornOn) { ls.hornOn = ls.policeHornSiren.hornOn; ls.o.audio?.horn(ls.hornOn, pt) }
        ls.riding.strobes = isPolice && ls.policeHornSiren.sirenOn
        if (isPolice && ls.policeHornSiren.sirenOn) {
          ls.sirenAudioOn = true
          ls.o.audio?.siren?.({ at: at.at, intensity: 1, yelp: ls.policeHornSiren.sirenYelp })
        } else if (ls.sirenAudioOn) {
          ls.sirenAudioOn = false
          ls.o.audio?.siren?.(null)
        }
        const reported = ls.prevAt && ls.riding.state
        if (ls.prevAt) {
          const ivx = (at.at[0] - ls.prevAt[0]) / dt, ivy = (at.at[1] - ls.prevAt[1]) / dt, ivz = (at.at[2] - ls.prevAt[2]) / dt
          if (Math.hypot(ivx, ivy, ivz) < 2500) {
            const k = 1 - Math.exp(-dt * 16)
            ls.velSm[0] += (ivx - ls.velSm[0]) * k; ls.velSm[1] += (ivy - ls.velSm[1]) * k; ls.velSm[2] += (ivz - ls.velSm[2]) * k
          }
        }
        ls.prevAtScratch[0] = at.at[0]; ls.prevAtScratch[1] = at.at[1]; ls.prevAtScratch[2] = at.at[2]
        ls.prevAt = ls.awaitingDrivePose ? null : ls.prevAtScratch
        const rightX = -at.front[2], rightZ = at.front[0]
        const rawFwd = ls.velSm[0] * at.front[0] + ls.velSm[2] * at.front[2]
        // A late sample or a correction to a prediction isn't braking. Use the
        // motor's speed for the gauge, wheel drive and camera acceleration.
        fwdSpeed = reported?.speed ?? rawFwd
        latSpeed = ls.velSm[0] * rightX + ls.velSm[2] * rightZ
        horizSpeed = reported?.horizontalSpeed ?? Math.hypot(ls.velSm[0], ls.velSm[2])
        longAcc = Math.max(-220, Math.min(220, (fwdSpeed - ls.prevFwd) / Math.max(dt, 0.008)))
        ls.prevFwd = fwdSpeed
        onWheels = ls.riding.state ? ls.riding.state.feet : ls.riding.motor.feet.length
        const grounded = onWheels >= 2
        // What the tyres do is the core's to say (#2017). Until it has told of this car, and with the tuner's `tyreCues`
        // at 0, it is guessed from the car's motion and the keys, as it was.
        ls.unheard += worldDt
        if (ls.unheard > UNHEARD) { resetTyres(ls.tyres); hearScrape(ls.scrape, undefined, ls.riding.id) }
        if (ls.tyres.heard) feelTyres(ls.tyres, ls.riding.motor.feet, dt)
        const tyres = ls.tyres.heard && ls.tune.tyreCues > 0 && !ls.awaitingDrivePose ? ls.tyres : null
        boostFuel = ls.riding.state ? ls.riding.state.boost : 1
        boosting = !ls.awaitingDrivePose && (ls.riding.state?.boosting ?? false)
        launching = !ls.awaitingDrivePose && (ls.riding.state?.launching ?? false)
        burnoutCharge = ls.awaitingDrivePose ? 0 : ls.riding.state?.burnout ?? 0
        // Suspension landing thump, camera punch & bottom-out scrape sparks after cresting an SF hill.
        const guessed = landed(ls.air, onWheels, ls.velSm[1]), fall = tyres ? -tyres.land : guessed
        if (fall < -20) {
          const drop = Math.min(1, (-fall - 18) / 70)
          ls.o.audio?.event('thump', 0.4 + drop * 0.6, pt)
          ls.o.input.pulse?.('land', 0.4 + drop * 0.6)
          ls.cam.shake(0.01 + drop * 0.024)
          ls.cam.jolt([0, ls.raised(-fall * LANDS), 0])
          if (ls.inside) ls.cabin.jolt('land', 0.35 + drop * 0.65)
          if (drop > 0.5 && !ls.reducedMotion.matches) {
            ls.o.fx?.sparks([at.at[0], at.at[1] - ls.riding.size[1] * 0.45, at.at[2]], 0.35 + drop * 0.55)
          }
        }
        const handbraking = axes.rise > 0.1
        ls.handbrakeCool = Math.max(0, ls.handbrakeCool - dt)
        if (handbraking && !ls.wasHandbraking && ls.handbrakeCool <= 0 && !ls.race.hold && pt !== 'scooter') {
          ls.handbrakeCool = 0.35
          ls.o.audio?.event('handbrake', 0.68 + Math.min(0.28, horizSpeed / 120), pt)
        }
        ls.wasHandbraking = handbraking
        const braking = (axes.go < -0.1 && fwdSpeed > 8) || (axes.go > 0.1 && fwdSpeed < -8)
        const slipAngle = horizSpeed > 18 ? Math.abs(Math.atan2(latSpeed, Math.abs(fwdSpeed) + 8)) : 0
        drifting = grounded && horizSpeed > 26 && (slipAngle > 0.17 || (tyres ? tyres.side > 0.35 : handbraking && Math.abs(axes.turn) > 0.15 && horizSpeed > 28))
        const burnout = grounded && ((handbraking && axes.go > 0.5 && horizSpeed < 38) || burnoutCharge > 0.05) ? Math.min(1, 0.75 + burnoutCharge * 0.25) : 0
        // The core pins the steering wheels only while it is in a burnout itself (living.rs `in_burnout`): slow, throttle
        // and handbrake both past half. The page's `burnout` look lasts longer (charge decay, up to 38 cells/s), so the
        // front-wheel lock follows the core's own test, not the look (#349 review).
        const pinned = grounded && axes.rise > 0.5 && axes.go > 0.5 && Math.abs(fwdSpeed) < 18
        const launchSlip = grounded && launching ? 0.58 : 0
        const lockup = grounded && braking && Math.abs(fwdSpeed) > 35 && Math.abs(axes.go) > 0.6 ? 0.45 : 0
        const slideSlip = (slipAngle - 0.12) * 1.9
        const slipRolling = Math.max(launchSlip, lockup, slideSlip + (handbraking && horizSpeed > 24 ? 0.42 : 0))
        slipAmt = tyres ? tyres.slip : grounded ? Math.max(0, Math.min(1, Math.max(burnout, slipRolling))) : 0
        // The burnout look belongs to the driven rear wheels; front (steering) wheels show only their own slip.
        // The handbrake acts on the rear axle only, so its slip is not the front wheels' either.
        const slipFront = grounded ? Math.max(0, Math.min(1, Math.max(launchSlip, lockup, slideSlip))) : 0
        // 6-speed gearbox + rev limiter for combustion vehicles; smooth single-speed direct-drive curve for EVs & e-scooters.
        const top = Math.max(120, ls.riding.motor.top)
        const RATIOS = ls.GEAR_RATIOS
        // The engine turns with the driven wheels: it flares as they spin up and falls as they lock. The gears are still
        // chosen by how fast the car goes, or a spinning wheel would change up.
        const rolls = tyres?.geared ? tyres.spin : fwdSpeed, turning = Math.max(0, rolls)
        /** What the engine wants to turn at in gear `g`, 0 to 1, with its wheels going round at `speed`. */
        const revs = (g: number, speed: number): number => {
          const hi = top * RATIOS[g], lo = g === 1 ? 0 : top * RATIOS[g - 1] * 0.62
          let want = 0.2 + 0.78 * Math.max(0, Math.min(1.05, (speed - lo) / Math.max(18, hi - lo)))
          // A hand on the brake has a foot on the clutch.
          if (tyres && axes.rise > 0.5) want = Math.max(want, 0.22 + Math.max(0, axes.go) * 0.45)
          if (!tyres && (burnout > 0 || !grounded)) want = Math.max(want, 0.22 + Math.max(0, axes.go) * 0.74)
          if (boosting) want = Math.max(want, 0.78 + Math.min(0.2, fwdSpeed / top * 0.2))
          if (!tyres && drifting && axes.go > 0.2) want = Math.max(want, 0.68 + slipAmt * 0.24)
          return want
        }
        ls.shiftCool = Math.max(0, ls.shiftCool - dt)
        ls.shiftCut = Math.max(0, ls.shiftCut - dt)
        ls.popCool = Math.max(0, ls.popCool - dt)
        const exhaustDir = [-at.front[0], 0.05, -at.front[2]] as const
        // Place exhaust tips cleanly at the rear bumper diffuser (combustion vehicles only — EVs & e-scooters have zero tailpipes).
        const fAxis = ls.riding.motor.front
        const lf = FRONTS[fAxis] ?? FRONTS[0], lr = [-lf[2], 0, lf[0]] as const
        const fineParts = ls.riding.fine ?? ls.riding.kept
        let ex0 = 0, ey0 = 0, ez0 = 0, ex1 = ls.riding.size[0], ez1 = ls.riding.size[2]
        if (fineParts?.length) {
          for (const p of fineParts) {
            ex0 = Math.min(ex0, p.low[0]); ey0 = Math.min(ey0, p.low[1]); ez0 = Math.min(ez0, p.low[2])
            ex1 = Math.max(ex1, p.low[0] + p.size[0] / p.per)
            ez1 = Math.max(ez1, p.low[2] + p.size[2] / p.per)
          }
        }
        const cx = (ex0 + ex1) * 0.5, cz = (ez0 + ez1) * 0.5
        const halfL = (fAxis < 2 ? ex1 - ex0 : ez1 - ez0) * 0.5
        const halfW = (fAxis < 2 ? ez1 - ez0 : ex1 - ex0) * 0.5
        const dualPipes = top >= 460 || /coupe|^car$/i.test(ls.riding.name)
        // The Toro has four adjacent centre pipes under its number plate.
        // Draw one jet for each pair. Other cars keep their outboard tips.
        const centrePipes = ls.riding.modelId === 'furia'
        const pipeY = ey0 + (centrePipes ? 1.9 : 2.35)
        const pipeOffsets = centrePipes ? [-1.35, 1.35] : dualPipes ? [halfW * 0.58, -halfW * 0.58] : [halfW * 0.62]
        const rearTips: [number, number, number][] = []
        if (isCombustion) {
          const meshId = ls.riding.husk?.id ?? ls.riding.modelId
          const packTips = meshId ? huskStreet()?.exhaustTipsFor?.(meshId) ?? null : null
          if (packTips !== null) {
            const bx = ls.riding.size[0] * 0.5, bz = ls.riding.size[2] * 0.5
            for (const [fwd, up, right] of packTips) {
              // HSK1 packs are canonicalized to +X forward, +Z right and rendered with raw `body.rot` (`huskModelMatrix`).
              const tip = ls.placeOf(ls.riding, [bx + fwd, up, bz + right])
              if (tip) rearTips.push(tip)
            }
          } else {
            for (const sideOff of pipeOffsets) {
              const tip = ls.placeOf(ls.riding, [cx - lf[0] * (halfL + 0.15) + lr[0] * sideOff, pipeY, cz - lf[2] * (halfL + 0.15) + lr[2] * sideOff])
              if (tip) rearTips.push(tip)
            }
          }
        }
        const fireExhaust = (pop: boolean, boost: boolean) => {
          if (!isCombustion || worldRate <= 0) return
          for (const tip of rearTips) ls.o.fx?.exhaust(tip, exhaustDir, pop, boost)
        }
        if (boosting && !ls.wasBoosting) ls.o.audio?.event('pop', 0.85, pt)
        if (launching && !ls.wasLaunching) {
          ls.o.audio?.event('pop', 0.72, pt)
          fireExhaust(true, false)
        }
        if (boosting && worldDt > 0) fireExhaust(false, true)
        ls.wasBoosting = boosting
        ls.wasLaunching = launching
        if (!isCombustion) {
          // Single-speed electric car or e-scooter: smooth continuous motor RPM proportional to wheel speed + throttle/regen load.
          if (fwdSpeed < -6 && axes.go < -0.1) {
            ls.gear = -1
            const want = 0.14 + Math.min(0.62, Math.abs(rolls) / (top * 0.45))
            ls.rpm += (want - ls.rpm) * Math.min(1, dt * 10)
          } else if (Math.abs(fwdSpeed) < 2 && Math.abs(axes.go) < 0.05) {
            ls.gear = 0
            // Subtle idle AVAS readiness on EVs; completely silent standstill on e-scooters.
            const idleTarget = pt === 'electric' ? 0.055 : 0
            ls.rpm += (idleTarget - ls.rpm) * Math.min(1, dt * 7)
          } else {
            ls.gear = 1
            const speedNorm = Math.min(1, Math.abs(rolls) / Math.max(80, top * 0.92))
            let want = (pt === 'electric' ? 0.08 : 0.04) + 0.88 * speedNorm + Math.max(0, axes.go) * 0.12
            if (boosting) want = Math.max(want, 0.72 + speedNorm * 0.25)
            ls.rpm += (Math.min(1, want) - ls.rpm) * Math.min(1, dt * 10)
          }
        } else if (fwdSpeed < -6 && axes.go < -0.1) {
          ls.gear = -1
          const want = 0.22 + Math.min(0.68, Math.abs(rolls) / (top * 0.35))
          ls.rpm += (want - ls.rpm) * Math.min(1, dt * 10)
        } else if (Math.abs(fwdSpeed) < 5 && Math.abs(axes.go) < 0.05) {
          ls.gear = 0
          ls.rpm += (0.15 - ls.rpm) * Math.min(1, dt * 6)
        } else {
          if (ls.gear <= 0 || (burnout > 0 && fwdSpeed < 22)) ls.gear = 1
          const hi = top * RATIOS[ls.gear], want = revs(ls.gear, Math.max(0, fwdSpeed))
          // Up on the throttle near the top of the gear, or past its top whatever the keys say: a car driven by the core
          // (pilot.rs, #712) or rolling downhill gets there with no throttle of the rider's, and held 1 at 150 km/h.
          if (ls.gear < 6 && ls.shiftCool <= 0 && grounded && burnout === 0 && ((want > 0.91 && axes.go > 0.2) || fwdSpeed > hi)) {
            ls.gear++
            ls.shiftCool = 0.32
            ls.shiftCut = 0.14
            ls.o.audio?.event('shift', 0.68 + Math.min(0.3, Math.abs(axes.go) * 0.25), pt)
            ls.o.input.pulse?.('shift', 0.5 + Math.min(0.4, Math.abs(axes.go) * 0.4))
            if (ls.inside) ls.cabin.jolt('shift', 0.45 + Math.min(0.45, Math.abs(axes.go) * 0.45))
            if (ls.gear >= 2 && top >= 180 && ls.popCool <= 0) {
              ls.popCool = 0.45
              ls.o.audio?.event('pop', 0.68, pt)
              fireExhaust(true, false)
            }
          } else if (ls.gear > 1 && want < 0.32 && ls.shiftCool <= 0 && !(tyres && drifting)) { // (Sideways the car goes forward slowly, and a driver keeps the gear.)
            ls.gear--
            ls.shiftCool = 0.24
            // Crisp downshift exhaust backfire pop on high-speed braking / deceleration (#1567).
            if (top >= 180 && horizSpeed > 32 && ls.popCool <= 0) {
              ls.popCool = 0.42
              ls.o.audio?.event('pop', 0.72, pt)
              fireExhaust(true, false)
            }
          }
          // Recompute target RPM for the active gear so shifts ramp smoothly over ~140 ms instead of teleporting in one frame.
          const curWant = revs(ls.gear, turning)
          const rpmRate = ls.shiftCut > 0 ? 15 : (curWant > ls.rpm ? 11 : 7)
          ls.rpm += (Math.min(0.99, curWant) - ls.rpm) * Math.min(1, dt * rpmRate)
          // High-RPM throttle lift-off overrun backfire pop, or aggressive drift entry pop!
          if (((ls.wasThrottle > 0.65 && axes.go <= 0.05 && ls.rpm > 0.54) || (drifting && !ls.wasDrifting && ls.rpm > 0.55)) && ls.popCool <= 0 && horizSpeed > 32) {
            ls.popCool = 0.72
            ls.o.audio?.event('pop', 0.78, pt)
            fireExhaust(true, false)
          }
        }
        ls.wasThrottle = axes.go
        ls.wasDrifting = drifting
        const kmh = Math.abs(fwdSpeed) * 0.36
        // The column under its middle and how high its body is over the ground there, as the core reads them.
        const sx = Math.floor(at.at[0]), sz = Math.floor(at.at[2]), body = ls.o.piece(ls.riding.id)
        const elevated = !!body && at.at[1] - body.born.com[1] > ls.o.ground(sx / ls.M, sz / ls.M) * ls.M + 10
        const on = rollingOn(ls.o.fx ? ls.o.fx.surface(sx, sz) : 6, elevated, rainWet)
        const offroad = on.surface === 'offroad'
        const paved = !offroad
        const wet = on.surface === 'wet'
        // A short peak survives a 120 Hz crossing between two pad refreshes.
        if (!grounded || horizSpeed < 8 || worldRate <= 0) ls.roadPulse = 0
        rough = grounded ? Math.max(on.rough, ls.roadPulse * 0.46) : 0
        const tone = Math.max(0, Math.min(1, (top - 180) / 360))
        const regenLoad = !isCombustion && braking ? 0.42 : 0
        const loadRaw = Math.max(0, Math.min(1, (axes.go > 0.05 ? 0.45 + 0.55 * axes.go : 0.1 + regenLoad) + (drifting || boosting ? 0.25 : 0)))
        // Traction control is heard as the engine held back.
        const loadTarget = isCombustion && ls.shiftCut > 0 ? 0.08 : loadRaw * (1 - 0.6 * (tyres?.cut ?? 0))
        ls.loadSmooth += (loadTarget - ls.loadSmooth) * Math.min(1, dt * (loadTarget > ls.loadSmooth ? 16 : 12))
        const load = ls.loadSmooth
        const turbo = boosting ? 1 : Math.min(0.65, burnoutCharge * 0.5 + (launching ? 0.55 : 0))
        const rollNorm = pt === 'scooter' ? Math.min(1, horizSpeed / 135) : Math.min(1, horizSpeed / 260)
        ls.o.audio?.drive({ rpm: ls.rpm, load, tone, slip: slipAmt, roll: grounded ? rollNorm : 0, rough, boost: turbo, kind: pt, car: ls.riding.name })
        if (ls.tune.crashFeel < 0.5) resetScrape(ls.scrape)
        const thrown = feelScrape(ls.scrape, worldDt)
        if (thrown > 0 && !ls.reducedMotion.matches) ls.o.fx?.sparks(ls.scrape.at, 0.2 + 0.5 * ls.scrape.level)
        ls.o.input.rumble?.(worldRate <= 0 ? null : { rpm: ls.rpm, slip: slipAmt, scrape: ls.scrape.level, rough, roadPulse: ls.roadPulse, speed: horizSpeed, grounded, drifting, boost: boosting ? 1 : (gp?.boost ?? 0) })
        ls.roadPulse = Math.max(0, ls.roadPulse - dt * 10)
        const motion = ls.reducedMotion.matches ? 0 : 1
        ls.boostFovPunch += (motion * (boosting ? 5.5 : launching ? 2.2 : 0) - ls.boostFovPunch) * Math.min(1, dt * 6.5)
        ls.boostEnergyPunch += (motion * (boosting ? 0.35 : 0) - ls.boostEnergyPunch) * Math.min(1, dt * 5.5)
        ls.updateDriveHud(kmh, ls.gear, ls.rpm, drifting, boostFuel, boosting, burnoutCharge, pt === 'electric')
        ls.telemetryNow = { kmh, gear: ls.gear, rpm: ls.rpm, slip: slipAmt, drifting, cam: ls.cam.mode, fovAdd: ls.cam.fovAdd + ls.boostFovPunch, boost: boostFuel, boosting, burnout: burnoutCharge, surface: offroad ? 'offroad' : wet ? 'wet' : 'paved' }
        ls.wheelDriveNow = { id: ls.riding.id, steer: axes.turn, throttle: axes.go, brake: braking ? Math.min(1, Math.abs(axes.go)) : 0, handbrake: handbraking, fwdSpeed, latSpeed, slip: slipAmt, drifting, burnout, pinned, decel: Math.max(0, -longAcc), ...(tyres ? { rims: tyres.now.rim } : {}) }
        // Populate zero-GC hero chassis OBB, wheel spheres, mirror/spoiler aero anchors & exhaust tips (#1567).
        {
          const ey1 = ey0 + ls.riding.size[1]
          const halfH = Math.max(4, (ey1 - ey0) * 0.5)
          const cyBody = ey0 + halfH
          if (!ls.placeOfInto(ls.riding, cx, cyBody, cz, ls.dvCenter)) {
            ls.dvCenter[0] = at.at[0]; ls.dvCenter[1] = at.at[1]; ls.dvCenter[2] = at.at[2]
          }
          const q = at.rot
          ls.rotVecQuat(q, lr[0], lr[1], lr[2], ls.dvRight)
          ls.rotVecQuat(q, 0, 1, 0, ls.dvUp)
          ls.rotVecQuat(q, lf[0], lf[1], lf[2], ls.dvFwd)
          ls.dvHalf[0] = halfW; ls.dvHalf[1] = halfH; ls.dvHalf[2] = halfL
          for (let wi = 0; wi < 4; wi++) {
            const ft = ls.riding.motor.feet[wi]
            if (ft && ls.placeOfInto(ls.riding, ft.at[0], ft.at[1] - ft.reach * 0.45, ft.at[2], ls.dvWheels[wi])) {
              ls.dvWheels[wi][3] = Math.max(3.6, ft.reach * 0.65)
            } else {
              ls.dvWheels[wi][3] = 0
            }
          }
          const mirrorY = ey0 + (ey1 - ey0) * 0.66
          const mirrorFwd = halfL * 0.22
          const mirrorLat = halfW + 1.05
          const spoilerY = ey0 + (ey1 - ey0) * 0.74
          const spoilerFwd = -halfL * 0.94
          const spoilerLat = halfW * 0.88
          ls.placeOfInto(ls.riding, cx + lf[0] * mirrorFwd - lr[0] * mirrorLat, mirrorY, cz + lf[2] * mirrorFwd - lr[2] * mirrorLat, ls.dvAero[0])
          ls.placeOfInto(ls.riding, cx + lf[0] * mirrorFwd + lr[0] * mirrorLat, mirrorY, cz + lf[2] * mirrorFwd + lr[2] * mirrorLat, ls.dvAero[1])
          ls.placeOfInto(ls.riding, cx + lf[0] * spoilerFwd - lr[0] * spoilerLat, spoilerY, cz + lf[2] * spoilerFwd - lr[2] * spoilerLat, ls.dvAero[2])
          ls.placeOfInto(ls.riding, cx + lf[0] * spoilerFwd + lr[0] * spoilerLat, spoilerY, cz + lf[2] * spoilerFwd + lr[2] * spoilerLat, ls.dvAero[3])
          ls.dvExhaustTips.length = 0
          for (let ti = 0; ti < rearTips.length; ti++) ls.dvExhaustTips.push(rearTips[ti])
          ls.dvExhaustDir[0] = exhaustDir[0]; ls.dvExhaustDir[1] = exhaustDir[1]; ls.dvExhaustDir[2] = exhaustDir[2]
          ls.dvScratch.kmh = kmh
          ls.dvScratch.slip = slipAmt
          ls.dvScratch.drifting = drifting
          ls.dvScratch.boosting = boosting
          ls.dvScratch.boostEnergy = Math.max(boosting ? 1 : 0, ls.boostEnergyPunch / 0.35)
          ls.dvScratch.rainWet = rainWet
          ls.drivingVisualsNow = ls.dvScratch
        }
        // Sync dynamic vehicle lamp emissives (brake, reverse, headlights) on the vehicle body & fine look pieces.
        const dark = ls.o.fx ? Math.max(0, Math.min(1, 1 - ls.o.fx.day() * 1.15)) : 0
        const headLevel = ls.headlightLevel(dark)
        const baseBrake = braking || handbraking || (axes.go < -0.1 && fwdSpeed >= -2 && ls.gear !== -1) ? (handbraking ? 1.35 : 1.05) : 0
        const lampBrake = Math.max(baseBrake, drifting && dark > 0.15 ? 0.62 : 0)
        const lampRev = ls.gear === -1 ? 1 : 0
        ls.lampState[0] = lampBrake; ls.lampState[1] = lampRev; ls.lampState[2] = headLevel; ls.lampState[3] = ls.riding.motor.front + 1
        ls.setLamps(ls.riding, ls.lampState)
        // Tire smoke, skidmarks, and missing-wheel hubcap/chassis rim scrape sparks (#414, #584).
        if (ls.o.fx) {
          const detached = ls.riding.state?.detachedWheels ?? 0
          const rearFeet = ls.riding.motor.feet.filter((f) => f.drives || !f.steers)
          // Told of each wheel, the front ones mark and smoke too, when it is they that slide.
          const wheels = tyres || !rearFeet.length ? ls.riding.motor.feet : rearFeet, firstRear = ls.riding.motor.feet.indexOf(rearFeet[0] ?? ls.riding.motor.feet[0])
          ls.smokeAcc += worldDt * (18 + slipAmt * 38)
          const emitSmoke = worldRate > 0 && ls.smokeAcc >= 1
          if (emitSmoke) ls.smokeAcc -= Math.floor(ls.smokeAcc)
          const smokeCol = wetTireSmokeColor(wet, drifting, paved)
          const roadCol: readonly [number, number, number] = wet ? [0.025, 0.035, 0.05] : [0.03, 0.03, 0.035], earthCol: readonly [number, number, number] = [0.16, 0.11, 0.07]
          for (let i = 0; i < wheels.length; i++) {
            const f = wheels[i], footIdx = ls.riding.motor.feet.indexOf(f)
            const p = ls.placeOf(ls.riding, [f.at[0], f.at[1] - f.reach * 0.72, f.at[2]])
            if ((footIdx >= 0 && (detached & (1 << footIdx)) !== 0) || !p || !(tyres ? tyres.now.down[footIdx] : grounded)) { ls.o.fx.lift(i); ls.o.fx.rubberLift?.(i); continue }
            // While the core holds a burnout it locks the steering (front) wheels and spins only the rear ones (#333);
            // as the burnout look fades (charge decay, partial handbrake) the fronts keep only their own slip.
            const wheelSlip = tyres ? tyres.each[footIdx] ?? 0 : !f.steers ? slipAmt : pinned ? 0 : slipFront
            const onRoad = tyres ? tyres.now.surface[footIdx] !== 2 : paved
            const rubbed = tyres ? tyres.marks[footIdx] ?? 0 : wheelSlip, markStrength = rubbed > 0.14 ? Math.min(1, rubbed * 1.12) : 0
            if (markStrength > 0) ls.o.fx.track(i, p, markStrength, onRoad ? roadCol : earthCol)
            else ls.o.fx.lift(i)
            // Rubber that outlasts the lap: only a sideways slide on a paved road lays it, not a burnout on the spot.
            const lateral = tyres ? tyres.across[footIdx] ?? 0 : Math.max(0, Math.min(1, slideSlip))
            if (onRoad && lateral >= RUBBER_SLIP && horizSpeed > 20) ls.o.fx.rubber?.(i, p, lateral)
            else ls.o.fx.rubberLift?.(i)
            // Spray and dust come off the rear wheels only, as they did; wet non-drift spray stays subtle so crimson brake reflections remain clear (#2096).
            const puffLevel = wetTireSmokeLevel(wet, drifting, paved, wheelSlip, horizSpeed, Boolean(tyres && f.steers && !f.drives))
            // The chase eye rises over the cloud a slide lays (#333): derive from effective emitted slip so suppressed wet non-drift braking does not lift the camera (#2096).
            const effectiveSlip = wet && !drifting ? 0 : wheelSlip
            if (!f.steers && effectiveSlip > 0.13 && worldRate > 0) tyreSmoke = Math.max(tyreSmoke, effectiveSlip)
            if (emitSmoke && puffLevel > 0.13) ls.o.fx.smoke(p, tyreThrow(ls.velSm, ls.dvFwd, ls.dvRight, (f.at[0] - cx) * lr[0] + (f.at[2] - cz) * lr[2], braking || (handbraking && !burnout) ? 0 : puffLevel, horizSpeed, 4.2 + puffLevel * 9), puffLevel, smokeCol)
            // Volumetric 3D froxel drift-smoke haze lit from inside by red taillights & streetlights (#1567).
            if (emitSmoke && drifting && wheelSlip > 0.22 && footIdx === firstRear) {
              ls.o.fx.driftWake?.(p, [-ls.velSm[0] * 0.16, 4.0, -ls.velSm[2] * 0.16], Math.min(1, wheelSlip))
            }
            // Velocity-scaled GPU rain tire rooster-tails behind grounded wheels on wet asphalt (#1567).
            if (wet && rainWet > 0.06 && kmh > 28 && worldRate > 0) {
              ls.o.fx.roosterTail?.(p, ls.velSm, [rightX, 0, rightZ], kmh, rainWet)
            }
          }
          if (detached !== 0 && grounded && horizSpeed > 8 && worldRate > 0 && !ls.reducedMotion.matches) {
            ls.rimSparkAcc += worldDt * (10 + Math.min(28, horizSpeed * 0.22))
            if (ls.rimSparkAcc >= 1) {
              ls.rimSparkAcc -= Math.floor(ls.rimSparkAcc)
              const sparkStrength = Math.min(1, 0.25 + horizSpeed / 140)
              for (let fi = 0; fi < ls.riding.motor.feet.length; fi++) {
                if ((detached & (1 << fi)) === 0) continue
                const f = ls.riding.motor.feet[fi]
                const p = ls.placeOf(ls.riding, [f.at[0], f.at[1] - f.reach * 0.78, f.at[2]])
                if (p) ls.o.fx.sparks(p, sparkStrength)
              }
            }
          } else {
            ls.rimSparkAcc = 0
          }
        }
      } else if (ls.telemetryNow || ls.wheelDriveNow || ls.drivingVisualsNow) {
        ls.telemetryNow = null
        ls.wheelDriveNow = null
        ls.drivingVisualsNow = null
        ls.o.audio?.drive(null)
        ls.o.input.rumble?.(null)
      }

      if (ls.inside && at) {
        if (isSculptedThing(ls.riding)) {
          cockpitWindshieldActive = true
          const ridingDeform = ls.dents.get(ls.dentId(ls.riding, 0))
          const ridingW0 = ls.looks.get(ls.riding)?.[0]
          syncCockpitWindshieldDamage(ls.cabin, {
            inside: true,
            damage: {
              glassCrack: ridingDeform?.glassCrack ?? ls.riding.durableDamage?.glassCrack ?? null,
              shatteredGlass: ((ls.riding.shatteredGlass ?? 0) | (ridingW0?.shatteredGlass ?? 0)) & 0x0f,
              detachedPanels: ((ls.riding.detachedPanels ?? 0) | (ls.riding.durableDamage?.detached_panels ?? 0)) & 0x3f,
              partMask: ls.riding.partMask ?? ridingW0?.heroPartMask,
              wrecked: Boolean(ls.riding.state?.wrecked || ls.riding.durableDamage?.wrecked),
            },
          })
        } else if (cockpitWindshieldActive) {
          syncCockpitWindshieldDamage(ls.cabin, { inside: false })
          cockpitWindshieldActive = false
        }
        // In the seat: spring-damped head G-force inertia, windshield rain/wipers, and interior night dash glow (cockpit.ts).
        const g = ls.cabin.frame({
          dt, longAcc, latSpeed, fwdSpeed, vertVel: ls.velSm[1], steer: axes.turn, rough,
          rain: ls.o.fx ? ls.o.fx.rain() : 0, day: ls.o.fx ? ls.o.fx.day() : 1, rpm: ls.rpm, drifting,
          reducedMotion: ls.reducedMotion.matches, isDrive, topSpeed: Math.max(120, ls.riding.motor.top),
        })
        if (g.wiperStarted && isDrive && powertrainOf(ls.riding) !== 'scooter') {
          ls.o.audio?.event('wiper', 0.45 + 0.35 * Math.min(1, ls.o.fx ? ls.o.fx.rain() : 0.5), powertrainOf(ls.riding))
        }
        const by = passenger ? ls.company.from(ls.riding, ls.seatName) : NO_WAY, wheelEye = ls.eyeOf(ls.riding), baseEye = [wheelEye[0] + by[0], wheelEye[1] + by[1], wheelEye[2] + by[2]], f = FRONTS[ls.riding.motor.front], r = [-f[2], 0, f[0]]
        const sitting = ls.placeOf(ls.riding, [baseEye[0] + f[0] * g.fwd + r[0] * g.lat, baseEye[1] + g.up, baseEye[2] + f[2] * g.fwd + r[2] * g.lat])
        if (sitting) {
          ls.head[0] += right
          ls.head[1] = Math.max(-1.4, Math.min(1.2, ls.head[1] + up))
          ls.o.pose.x = sitting[0] / ls.M; ls.o.pose.y = sitting[1] / ls.M; ls.o.pose.z = sitting[2] / ls.M
          ls.o.pose.tilt = [...at.rot]
          ls.o.pose.yaw = AHEADS[ls.riding.motor.front] + ls.head[0] + g.yaw + (gp?.lookBack || actions.held(ls.o.input, 'lookBack') ? Math.PI : 0)
          ls.o.pose.pitch = Math.max(-1.45, Math.min(1.25, ls.head[1] + g.pitch))
          ls.facing = Math.atan2(at.front[0], -at.front[2])
          ls.was = null
          ls.seatRoll = g.roll
          if (isDrive) {
            ls.cam.frameSeat(dt, fwdSpeed, Math.max(120, ls.riding.motor.top), ls.reducedMotion.matches)
            if (ls.telemetryNow) ls.telemetryNow.fovAdd = ls.cam.fovAdd + ls.boostFovPunch
          } else {
            ls.o.lens?.(0, g.roll, 0)
          }
          return true
        }
      }
      if (cockpitWindshieldActive && !ls.inside) {
        syncCockpitWindshieldDamage(ls.cabin, { inside: false })
        cockpitWindshieldActive = false
      }
      if (at && isDrive) {
        ls.facing = Math.atan2(at.front[0], -at.front[2])
        ls.cam.frame({
          dt, worldDt, at: at.at, rot: at.rot, front: at.front,
          size: ls.riding.size, visualBox: visualBoxOf(ls.riding),
          frontAxis: ls.riding.motor.front, topSpeed: Math.max(120, ls.riding.motor.top),
          place: (local) => ls.placeOf(ls.riding!, local),
          vel: ls.velSm, fwdSpeed, latSpeed, horizSpeed, longAcc: longAcc + (boosting ? 75 : launching ? 45 : 0), steer: axes.turn, drifting,
          feet: onWheels, touches: ls.riding.state ? ls.riding.state.touches : 0, turn: [right, up], lookBack: actions.held(ls.o.input, 'lookBack') || !!gp?.lookBack, reducedMotion: ls.reducedMotion.matches,
          smoke: tyreSmoke,
        })
        if (ls.telemetryNow) ls.telemetryNow.fovAdd = ls.cam.fovAdd + ls.boostFovPunch
        return true
      }
      ls.o.pose.yaw += right
      ls.o.pose.pitch = Math.max(-1.4, Math.min(1.2, ls.o.pose.pitch + up))
      if (at) {
        // The eye turns with the thing, and stays behind and above it wherever the head is turned.
        const yaw = Math.atan2(at.front[0], -at.front[2])
        let by = yaw - ls.facing
        if (by > Math.PI) by -= 2 * Math.PI
        if (by < -Math.PI) by += 2 * Math.PI
        ls.o.pose.yaw += by
        ls.facing = yaw
        const cp = Math.cos(ls.o.pose.pitch), look = [Math.sin(ls.o.pose.yaw) * cp, Math.sin(ls.o.pose.pitch), -Math.cos(ls.o.pose.yaw) * cp]
        const back = (Math.max(...ls.riding.size) * 1.5 + 25) / ls.M, high = (ls.riding.size[1] * 0.6 + 6) / ls.M
        // Not through a wall (#367), as the eye on foot (person.ts `clearWay`): from over the thing's middle out to where
        // the eye would ride, as far as the way is clear; in at once, out again slowly. Driven beside house fronts the
        // eye was inside them for 70 frames of 166, and a frame drawn from inside a wall took 50 ms.
        const head = [at.at[0], at.at[1] + ls.riding.size[1] / 2 + 6, at.at[2]]
        const surfG = ls.o.ground(at.at[0] / ls.M - look[0] * back, at.at[2] / ls.M - look[2] * back) * ls.M
        const wantY = Math.max(at.at[1] + (high - look[1] * back) * ls.M, surfG > at.at[1] + 25 ? -1e9 : surfG + 4)
        const off = [-look[0] * back * ls.M, wantY - head[1], -look[2] * back * ls.M], free = clearWay(ls.stands, head, off)
        // Where the thing will be in a third of a second, by how it moved since the last frame.
        const going = ls.was && dt > 0 ? [(head[0] - ls.was[0]) / dt * AHEAD, (head[2] - ls.was[2]) / dt * AHEAD] : [0, 0], far = Math.hypot(going[0], going[1])
        ls.was = [head[0], head[1], head[2]]
        ls.room = roomAfter(ls.room, free, far > 0.5 && far < 60 ? clearWay(ls.stands, [head[0] + going[0], head[1], head[2] + going[1]], off) : 1, dt)
        ls.o.pose.x = (head[0] + off[0] * ls.room) / ls.M
        ls.o.pose.y = (head[1] + off[1] * ls.room) / ls.M
        ls.o.pose.z = (head[2] + off[2] * ls.room) / ls.M
      }
      return true
    },
  }
  return __methods
}
