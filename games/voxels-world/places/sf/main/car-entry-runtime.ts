// Live runtime bridge for the physical car-entry sequence (#1279):
// connects `car-entry.ts` (`CarEntryController`) to `Me`, `Living`, `Street`, `Input`, `PlayerHealth`,
// audio, and roof-safe exterior third-person camera placement.
import { actions } from '../../../../../engine/page/actions.ts'
import {
  createCarEntryController,
  rotateQuat,
  type CarEntryAbortReason,
  type CarEntryController,
  type CarEntryTarget,
} from '../../../../../engine/page/car-entry.ts'
import { clearWay, roomAfter, standsBy } from '../../../../../engine/page/eye.ts'
import type { Input } from '../../../../../engine/page/input.ts'
import { powertrainOf, type Living, type Thing } from '../../../../../engine/page/living.ts'
import { behindAt, type Me } from '../../../../../engine/page/person.ts'
import { wrap } from '../../../../../engine/page/eye.ts'
import type { PlayerHealth } from '../../../../../engine/page/damage-events.ts'
import type { Pose } from '../../../../../engine/page/realms.ts'
import type { Street } from '../../../../../engine/page/street-api.ts'
import { RISE_WALKS } from '../../../../../kits/characters/character-rise.ts'
import { createCarBailout, type CarBailoutDeps } from './car-bailout.ts'
import { M } from '../../../../../engine/page/main/types.ts'

const EYES_CELLS = 16.5
/** Vertical focus height above the player's feet during car entry (cells; 1.2 m chest/door beltline). */
export const ENTRY_CAM_FOCUS_Y = 12.0
/** Camera distance behind focus during approach/open/pull (cells; expands toward `drive-cam` `close` during `enter`). */
export const ENTRY_CAM_BACK = 50
/** Vertical offset above focus (cells; compared to `BEHIND.desk.over = 2` on `EYES = 16.5` in `person.ts`). */
export const ENTRY_CAM_OVER = 1.5
/** Horizontal shoulder offset during exterior phases (cells; fades to 0 by seated handoff). */
export const ENTRY_CAM_ASIDE = 5.0
/** Gentle downward framing pitch matching `drive-cam.ts` `close` mode (radians; ~-6 deg). */
export const ENTRY_CAM_PITCH = -0.105

/** The fastest a car rolls (cells a second, about 30 km/h) and is still stopped for its driver to step out. Faster, they jump. */
export const EXIT_STOP_SPEED = 85
/** How hard the brake stops it (cells a second, each second; 58 cells a second are gone in 0.45 s), to know where it will stand. */
const EXIT_BRAKING = 125

/** How fast the eye comes in from the view before the sequence (a second): most of the way within a third of one. */
const EYE_COMES_IN = 7

export interface CarEntryRuntimeDeps {
  readonly getMe: () => Me
  readonly getAlive: () => Living
  readonly getStreetLife: () => Street | null
  readonly input: Input
  readonly pose: Pose & { tilt?: [number, number, number, number] }
  readonly playerHealth: PlayerHealth
  readonly kind: (x: number, y: number, z: number) => number
  readonly clearWay?: (hx: number, hy: number, hz: number, ox: number, oy: number, oz: number) => number
  readonly groundUnder: (x: number, y: number, z: number) => number
  readonly onDoorOpenSound?: (powertrain?: string) => void
  /** What a jump out of a moving car needs; without it nobody jumps. */
  readonly bailout?: Omit<CarBailoutDeps, 'ground' | 'clear'>
}

export interface CarEntryRuntime {
  readonly controller: CarEntryController
  readonly active: boolean
  /** The player's car or body was struck: `hit` hurts them, unless they are out of the car and tumbling (`car-bailout.ts`). */
  crashed(hit: () => void): void
  startForLiving(thing: Thing): boolean
  exitLiving(thing: Thing): boolean
  /** What a driver who asked to get out does first (`LivingOptions.exitWaits`). */
  exitWaits(thing: Thing, now: boolean): 'brake' | 'coast' | false
  /** The game took that wish away (`LivingOptions.exitDropped`). */
  exitDropped(): void
  startForStreet(target: CarEntryTarget): boolean
  frame(dt: number): boolean
  cancel(reason?: CarEntryAbortReason): boolean
  reset(): void
}

export function createCarEntryRuntime(deps: CarEntryRuntimeDeps): CarEntryRuntime {
  const { getMe, getAlive, getStreetLife, input, pose, playerHealth, kind, clearWay: clearWayFast, groundUnder, onDoorOpenSound } = deps
  const stands = standsBy(kind, clearWayFast)
  const ctrl = createCarEntryController({ solidAt: stands })

  /** Room for someone's legs and chest at a place to stand, or only to crawl through. */
  const clear = ([x, y, z]: readonly [number, number, number], lying = false): boolean => (lying ? [2] : [4, 9, 14]).every((up) => kind(Math.floor(x), Math.floor(y + up), Math.floor(z)) === 0)
  const bail = deps.bailout ? createCarBailout({ ...deps.bailout, ground: groundUnder, clear }) : null
  /** Where the tumbling body was seen last (cells). */
  let fallenAt: readonly number[] = [0, 0, 0]
  /** They asked for this jump in a hurry: the key twice, or the car off the ground. */
  let jumpsNow = false

  let modeLeave: (() => void) | null = null
  let cancelPressed = false
  let freshMovePress = false
  let jumpWas = false
  let escapeLeave: (() => void) | null = null
  let camRoom = 1
  let camFocusX = 0
  let camFocusY = 0
  let camFocusZ = 0
  let hasCamFocus = false
  let userPitched = false
  let userOrbited = false
  let chaseBlend = 0
  // The eye drawn last before the sequence (cells), and how far the sequence's own eye still is from it. Cut instead,
  // the view jumped up to a metre as a driver began to get out.
  let eyeBefore: readonly [number, number, number] | null = null
  const eyeBy: [number, number, number] = [0, 0, 0]

  const releaseMode = (): void => {
    modeLeave?.()
    modeLeave = null
    escapeLeave?.()
    escapeLeave = null
    cancelPressed = false
    freshMovePress = false
  }

  const drawnEye = (): [number, number, number] => [pose.x * M, pose.y * M, pose.z * M]

  /** `from`: the eye to come in from. With none it is cut to, as out of the player's own head, which would come out through the body. */
  const attachMode = (from: readonly [number, number, number] | null): void => {
    releaseMode()
    eyeBefore = from
    camRoom = 1
    hasCamFocus = false
    userPitched = false
    userOrbited = false
    chaseBlend = 0
    jumpWas = actions.held(input, 'jump')
    // A browser may release the pointer on Escape without ever sending the key.
    escapeLeave = input.onPointerEscape?.(() => { cancelPressed = true; return true }) ?? null
    modeLeave = input.push({
      name: 'car-entry',
      keepHeld: true,
      key: (code, e) => {
        if (code === 'Escape' || actions.matches('jump', code)) {
          if (code === 'Escape') e?.preventDefault()
          cancelPressed = true
          return true
        }
        // Swallow duplicate Enter-Vehicle presses while already entering so nothing resets mid-sequence.
        if (actions.matches('vehicle', code)) return true
        if (!e?.repeat && (
          actions.matches('moveForward', code) ||
          actions.matches('moveBack', code) ||
          actions.matches('moveLeft', code) ||
          actions.matches('moveRight', code)
        )) {
          freshMovePress = true
        }
        return false
      },
    })
  }

  const wrapLivingThing = (thing: Thing): CarEntryTarget => {
    const alive = getAlive()
    const pt = powertrainOf(thing)
    return {
      id: `living:${thing.id}`,
      owner: thing,
      spec: {
        size: thing.size,
        front: thing.motor.front,
        seats: thing.seats,
        door: alive.driverDoor?.(thing) ?? getStreetLife()?.entryTargetForThing?.(thing)?.spec.door,
        ...(thing.cabin ? { cabin: thing.cabin } : {}),
        kind: thing.controls === 'drive' && pt === 'scooter' ? 'scooter' : 'car',
      },
      powertrain: pt,
      sample() {
        if (!thing.alive) return null
        const w = alive.where(thing)
        if (!w) return null
        const center = alive.placeLocal?.(thing, [thing.size[0] * 0.5, thing.size[1] * 0.5, thing.size[2] * 0.5]) ?? w.at
        const speed = thing.state?.horizontalSpeed ?? Math.abs(thing.state?.speed ?? 0)
        return {
          alive: true,
          center,
          rot: w.rot,
          speed,
          placeLocal(local) {
            const p = alive.placeLocal?.(thing, local)
            if (p) return p
            const com = w.com ?? [thing.size[0] * 0.5, thing.size[1] / 3, thing.size[2] * 0.5]
            const off = rotateQuat(w.rot, [local[0] - com[0], local[1] - com[1], local[2] - com[2]])
            return [w.at[0] + off[0], w.at[1] + off[1], w.at[2] + off[2]]
          },
        }
      },
      hasOccupant() { return false },
      setDoorAngle(rad) {
        thing.doorFL = rad > 0.001 ? rad : 0
      },
      completeMount() {
        if (!thing.alive) return 'failed'
        thing.doorFL = 0
        alive.mount(thing, { byPlayer: true })
        return 'mounted'
      },
    }
  }

  const canStart = (): { me: Me; feet: NonNullable<Me['feet']> } | null => {
    const me = getMe()
    const alive = getAlive()
    if (!me.on || !me.feet || alive.riding || ctrl.active) return null
    if (playerHealth.health <= 0 || me.isDown) return null
    return { me, feet: me.feet }
  }

  /**
   * True when the request is the sequence's to accept or refuse, so the caller must not mount instantly.
   * False only when there is no body on foot to animate (the free camera).
   */
  const startTarget = (target: CarEntryTarget): boolean => {
    const me = getMe()
    if (!me.on || !me.feet) return false
    const ready = canStart()
    if (ready && ctrl.start(target, ready.feet.at, ready.feet.yaw)) {
      attachMode(ready.me.view === 'head' ? null : drawnEye())
      ready.me.carEntryPose = ctrl.pose
    }
    return true
  }

  const startForLiving = (thing: Thing): boolean => {
    // Flying, hovering and ridden things have no car door: they are mounted directly.
    if (thing.controls && thing.controls !== 'drive') return false
    const streetTarget = getStreetLife()?.entryTargetForThing?.(thing) ?? null
    return startTarget(streetTarget ?? wrapLivingThing(thing))
  }

  const startForStreet = (target: CarEntryTarget): boolean => startTarget(target)

  const groundAt = (x: number, z: number, refY: number): number => groundUnder(x, refY + 10, z)

  const exitWaits = (thing: Thing, now: boolean): 'brake' | 'coast' | false => {
    if (getAlive().riding !== thing || !thing.cabin?.enclosed || playerHealth.health <= 0) { bail?.stop(); return false }
    const target = wrapLivingThing(thing), speed = target.sample()?.speed ?? Infinity
    if (bail && !bail.leaving(thing) && (now || speed > EXIT_STOP_SPEED) && bail.start(thing, target)) { jumpsNow = false; onDoorOpenSound?.(target.powertrain) }
    if (bail?.leaving(thing)) {
      jumpsNow ||= now
      const at = bail.step()
      if (at !== 'no') return at === 'wait' ? 'coast' : false
      // Nowhere to land on either side. One who will not wait is set down the ordinary way, and the rest stop the car first.
      if (jumpsNow) { bail.stop(); return false }
      if (speed > EXIT_STOP_SPEED) return 'brake'
      bail.stop()
    }
    const along = thing.state?.speed ?? 0
    return !now && speed <= EXIT_STOP_SPEED && ctrl.exitRolls(target, groundAt, along * Math.abs(along) / (2 * EXIT_BRAKING)) ? 'brake' : false
  }

  /** The body is out on the road already (`exitWaits`): the player lets go of the car and goes with it. */
  const jumpOut = (thing: Thing): boolean => {
    const at = bail?.leaving(thing) && bail.step() === 'go' ? bail.pose(false) : null
    if (!bail || !at || !('limbs' in at)) { bail?.stop(); return false }
    const eye = drawnEye(), yaw = pose.yaw
    pose.x = at.pelvisPos[0] / M
    pose.y = (groundUnder(at.pelvisPos[0], at.pelvisPos[1] + 4, at.pelvisPos[2]) + EYES_CELLS) / M
    pose.z = at.pelvisPos[2] / M
    pose.tilt = undefined
    getAlive().mount(null, { keepEyePosition: true, keepHeld: true })
    pose.yaw = yaw
    bail.out()
    attachMode(eye)
    getMe().tumble = at
    return true
  }

  /** Ends a jump wherever it has got to: true if the player was out of the car. */
  const endJump = (): boolean => {
    const out = Boolean(bail?.tumbling)
    bail?.stop()
    if (out) { getMe().tumble = null; releaseMode() }
    return out
  }

  /** The player tumbling after a jump and getting up: true until they can walk. */
  const tumbleFrame = (dt: number): boolean => {
    bail?.frame(dt)
    if (!bail?.tumbling) return false
    const me = getMe()
    // (Stood up somewhere else by the game, they are not fetched back.)
    if (!me.on || !me.tumble) { endJump(); return false }
    const wants = actions.held(input, 'moveForward') || actions.held(input, 'moveBack') || actions.held(input, 'moveLeft')
      || actions.held(input, 'moveRight') || actions.held(input, 'jump') || Math.hypot(input.stick[0], input.stick[1]) > 0.25
    const at = bail.pose(wants)
    if (!at) { endJump(); return false }
    me.tumble = at
    if ('on' in at) {
      me.standAt(at.at)
      tumbleCamera(fallenAt, dt, at.t / (at.duration * RISE_WALKS))
      return true
    }
    const [x, y, z] = fallenAt = at.pelvisPos
    me.standAt([x, Math.max(groundUnder(x, y + 4, z), y - 12), z])
    tumbleCamera(fallenAt, dt, 0)
    return true
  }

  /** Behind the body at the height it lies, coming in from the car's own view. `up`: how far they have got up (0 to 1), and
   * the view with them to where it is on foot. */
  const tumbleCamera = (at: readonly number[], dt: number, up: number): void => {
    const [rightTurn, upTurn] = input.turn()
    pose.yaw += rightTurn
    pose.pitch = Math.max(-1.05, Math.min(0.65, pose.pitch + upTurn))
    pose.tilt = undefined
    // Sideways and along it keeps up with them; up and down it is eased, so that a roll does not shake the view.
    camFocusX = at[0]; camFocusZ = at[2]
    camFocusY = hasCamFocus ? camFocusY + (at[1] + 8 - camFocusY) * (1 - Math.exp(-dt * 8)) : at[1] + 8
    hasCamFocus = true
    const cp = Math.cos(pose.pitch), back = ENTRY_CAM_BACK
    const focus = [camFocusX, camFocusY, camFocusZ]
    const offset = [-Math.sin(pose.yaw) * cp * back, 4 - Math.sin(pose.pitch) * back, Math.cos(pose.yaw) * cp * back]
    towardsWalking(focus, offset, at, up)
    placeEye(focus, offset, dt)
  }

  /** Takes a view over to the one the player has on foot as `u` goes from 0 to 1. */
  const towardsWalking = (focus: number[], offset: number[], at: readonly number[], u: number): void => {
    const me = getMe(), feet = me.feet?.at ?? at
    const head = [feet[0], feet[1] + EYES_CELLS, feet[2]]
    const eye = me.view === 'head' ? head : behindAt(feet, pose.yaw, pose.pitch, me.standOff)
    const x = Math.max(0, Math.min(1, u)), weight = x * x * (3 - 2 * x)
    for (let i = 0; i < 3; i++) {
      focus[i] += (head[i] - focus[i]) * weight
      offset[i] += (eye[i] - head[i] - offset[i]) * weight
    }
  }

  const exitLiving = (thing: Thing): boolean => {
    const alive = getAlive()
    if (alive.riding !== thing || !thing.cabin?.enclosed || playerHealth.health <= 0) return false
    if (bail?.leaving(thing)) return jumpOut(thing)
    if (!ctrl.startExit(wrapLivingThing(thing), groundAt)) return false
    // Release control through the usual ride path. Spawn the on-foot body once,
    // at the checked sill. The sequence draws and turns the body
    // until its feet catch up, so no second driver is visible inside the car.
    const outside = ctrl.walkerAt!
    const eye = drawnEye()
    const cameraYaw = pose.yaw
    pose.x = outside[0] / M
    pose.y = (outside[1] + EYES_CELLS) / M
    pose.z = outside[2] / M
    pose.tilt = undefined
    alive.mount(null, { keepEyePosition: true, keepHeld: true })
    pose.yaw = cameraYaw
    attachMode(eye)
    const me = getMe()
    me.wayRound = ctrl.wayRound
    me.carEntryPose = ctrl.pose
    return true
  }

  const restoreOnFoot = (me: Me, leaving: boolean): void => {
    me.carEntryPose = null
    // (Getting out, the body is under the animated one already.)
    if (leaving || !me.on || playerHealth.health <= 0) return
    const safe = ctrl.safeExteriorAt
    const cur = me.feet
    if (safe && (!cur || Math.hypot(safe[0] - cur.at[0], safe[2] - cur.at[2]) > 2.0)) {
      // `walk(false)` puts the eye back on the old body, so the safe spot is written after it.
      me.walk(false)
      pose.x = safe[0] / M
      pose.y = (safe[1] + EYES_CELLS) / M
      pose.z = safe[2] / M
      pose.tilt = undefined
      me.walk(true)
    }
  }

  /** Puts the eye at `offset` from `focus`, come in from the view before and never through a wall. */
  const placeEye = (focus: readonly number[], offset: number[], dt: number): void => {
    if (eyeBefore) {
      for (let i = 0; i < 3; i++) eyeBy[i] = eyeBefore[i] - focus[i] - offset[i]
      eyeBefore = null
      if (Math.hypot(...eyeBy) > 80) eyeBy.fill(0)
    }
    const left = Math.exp(-EYE_COMES_IN * dt)
    for (let i = 0; i < 3; i++) offset[i] += eyeBy[i] *= left
    camRoom = roomAfter(camRoom, clearWay(stands, focus, offset), 1, dt)
    pose.x = (focus[0] + offset[0] * camRoom) / M
    pose.y = (focus[1] + offset[1] * camRoom) / M
    pose.z = (focus[2] + offset[2] * camRoom) / M
  }

  const updateCamera = (dt: number): void => {
    const p = ctrl.pose
    if (!p) return
    const [rightTurn, upTurn] = input.turn()
    pose.yaw += rightTurn
    if (Math.abs(upTurn) > 1e-4) userPitched = true
    if (Math.abs(rightTurn) > 1e-4) userOrbited = true
    // Follow the driver's side of the car through the action. Leave the
    // orbit alone as soon as the player takes it, in either direction.
    const sample = ctrl.target?.sample()
    const anchors = ctrl.anchors
    const seatBlend = p.seatBlend
    const u = Math.min(1, ctrl.phaseTime / 0.55)
    const ease = u * u * (3 - 2 * u)
    const close = anchors?.hasDoor && p.carEntry ? (1 - seatBlend) * (ctrl.phase === 'open' ? ease : 1) : 0
    if (!userOrbited && close && sample && anchors && ctrl.phase !== 'enter') {
      const f = rotateQuat(sample.rot, anchors.frontLocal)
      const rearQuarter = Math.atan2(f[0], -f[2]) + 0.89
      const delta = wrap(rearQuarter - pose.yaw)
      const limit = 2.5 * dt
      pose.yaw += Math.max(-limit, Math.min(limit, delta * (1 - Math.exp(-5 * dt)))) * close
    }
    if (userPitched) {
      pose.pitch = Math.max(-1.05, Math.min(0.65, pose.pitch + upTurn))
    } else {
      const pitchK = 1 - Math.exp(-Math.max(dt, 1 / 120) * 5)
      pose.pitch = Math.max(-1.05, Math.min(0.65, pose.pitch + (ENTRY_CAM_PITCH - 0.19 * close - pose.pitch) * pitchK))
    }
    pose.tilt = undefined

    // Mounting aligns the view with the car. Share that turn across the climb
    // instead of cutting from a side view to the chase view on the last frame,
    // without snapping over user orbit or fighting the final 5% once aligned.
    if (!userOrbited && ctrl.phase === 'enter' && sample && ctrl.anchors) {
      const f = rotateQuat(sample.rot, ctrl.anchors.frontLocal)
      const u = Math.min(1, ctrl.phaseTime / (0.95 * ctrl.phaseDuration))
      const weight = u * u * (3 - 2 * u)
      if (weight > chaseBlend && chaseBlend < 1) {
        const delta = wrap(Math.atan2(f[0], -f[2]) - pose.yaw)
        pose.yaw += delta * ((weight - chaseBlend) / (1 - chaseBlend))
      }
      chaseBlend = weight
    }
    let fx = p.at[0]
    let fy = p.at[1] + ENTRY_CAM_FOCUS_Y
    let fz = p.at[2]
    if (sample && p.carEntry) {
      // Look between the two people while the driver passes the player.
      // The camera should not lurch back as the player loads the rear foot.
      fy -= close * 3
      if (anchors && (ctrl.phase === 'pull' || (ctrl.phase === 'enter' && ctrl.occupantEjected))) {
        const landing = sample.placeLocal(anchors.ejectLocal)
        const weight = 0.58 * (ctrl.phase === 'pull' ? ease : 1 - ease)
        fx += (landing[0] - fx) * weight
        fz += (landing[2] - fz) * weight
        fy -= 1.7 * weight
      }
      // Frame player + swinging driver door + hijacked car together during open/pull,
      // then center cleanly on the vehicle roofline as `seatBlend -> 1` for a seamless handoff to `drive-cam`.
      const carBias = 0.25 + seatBlend * 0.55 - 0.17 * close
      fx += (sample.center[0] - fx) * carBias
      fz += (sample.center[2] - fz) * carBias
      if (seatBlend > 0) {
        const carFocusY = sample.center[1] + (ctrl.target?.spec.size[1] ?? 15) * 0.45
        fy += (carFocusY - fy) * seatBlend
      }
    }
    if (!hasCamFocus) {
      camFocusX = fx
      camFocusY = fy
      camFocusZ = fz
      hasCamFocus = true
    } else {
      const k = 1 - Math.exp(-Math.max(dt, 1 / 120) * 12)
      camFocusX += (fx - camFocusX) * k
      camFocusY += (fy - camFocusY) * k
      camFocusZ += (fz - camFocusZ) * k
    }

    const cp = Math.cos(pose.pitch)
    const look = [Math.sin(pose.yaw) * cp, Math.sin(pose.pitch), -Math.cos(pose.yaw) * cp]
    const right = [Math.cos(pose.yaw), 0, Math.sin(pose.yaw)]
    const back = ENTRY_CAM_BACK + seatBlend * 12 - 17 * close
    const over = ENTRY_CAM_OVER
    const aside = ENTRY_CAM_ASIDE * (1 - seatBlend) * (1 - 0.75 * close)
    const offset = [
      -look[0] * back + right[0] * aside,
      over - look[1] * back,
      -look[2] * back + right[2] * aside,
    ]
    const focus = [camFocusX, camFocusY, camFocusZ]
    if (ctrl.phase === 'close') {
      // Finish the camera move before the earliest point the player can walk.
      towardsWalking(focus, offset, p.at, ctrl.phaseTime / (ctrl.phaseDuration * 0.6))
    }
    placeEye(focus, offset, dt)
  }

  const frame = (dt: number): boolean => {
    if (tumbleFrame(dt)) return true
    const wasActive = ctrl.active
    const me = getMe()
    if (wasActive && !me.on) {
      ctrl.cancel('cancel')
      releaseMode()
      me.carEntryPose = null
      return false
    }

    const go = (actions.held(input, 'moveForward') ? 1 : 0) - (actions.held(input, 'moveBack') ? 1 : 0)
    const side = (actions.held(input, 'moveRight') ? 1 : 0) - (actions.held(input, 'moveLeft') ? 1 : 0)
    const moveMagnitude = Math.min(1, Math.hypot(go - input.stick[1], side + input.stick[0]))
    const leaving = ctrl.walkerAt !== null
    // Somebody already on their way keeps the view they steer by.
    if (leaving && moveMagnitude > 0.25) userOrbited = true
    const activePowertrain = ctrl.target?.powertrain
    // The touch Jump button only holds the key (`Input.hold`), so the mode's key handler never hears it.
    const jump = actions.held(input, 'jump')
    if (wasActive && jump && !jumpWas) cancelPressed = true
    jumpWas = jump

    const res = ctrl.step({
      dt,
      playerDown: playerHealth.health <= 0 || me.isDown,
      cancelPressed,
      moveMagnitude,
      freshMovePress,
      groundAt,
      walkerAt: me.on ? me.feet?.at : null,
    })
    cancelPressed = false
    freshMovePress = false

    if (res.doorOpenedNow) onDoorOpenSound?.(activePowertrain)

    if (res.active && ctrl.pose) {
      me.carEntryPose = ctrl.pose
      if (ctrl.walkerAt) me.standAt(ctrl.walkerAt)
      updateCamera(dt)
      return true
    }

    if (wasActive) {
      releaseMode()
      if (res.completed) {
        me.carEntryPose = null
        // On foot the body takes this very frame: held back one, a runner stood still for it.
        return !leaving
      }
      restoreOnFoot(me, leaving)
    }
    return false
  }

  const cancel = (reason: CarEntryAbortReason = 'cancel'): boolean => {
    const jumped = endJump()
    if (!ctrl.active) return jumped
    const leaving = ctrl.walkerAt !== null
    const ok = ctrl.cancel(reason)
    releaseMode()
    restoreOnFoot(getMe(), leaving)
    return ok
  }

  const reset = (): void => {
    endJump()
    ctrl.reset()
    releaseMode()
    getMe().carEntryPose = null
  }

  return {
    controller: ctrl,
    get active() { return ctrl.active || Boolean(bail?.tumbling) },
    crashed: (hit) => { if (bail) bail.crashed(hit); else hit() },
    startForLiving,
    exitLiving,
    exitWaits,
    exitDropped: () => { if (!bail?.tumbling) bail?.stop() },
    startForStreet,
    frame,
    cancel,
    reset,
  }
}
