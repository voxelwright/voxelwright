// Live runtime bridge for the physical car-entry sequence (#1279):
// connects `car-entry.ts` (`CarEntryController`) to `Me`, `Living`, `Street`, `Input`, `PlayerHealth`,
// audio, and roof-safe exterior third-person camera placement.
import { actions } from '../actions.ts'
import {
  createCarEntryController,
  rotateQuat,
  type CarEntryAbortReason,
  type CarEntryController,
  type CarEntryTarget,
} from '../car-entry.ts'
import { clearWay, roomAfter, standsBy } from '../eye.ts'
import type { Input } from '../input.ts'
import { powertrainOf, type Living, type Thing } from '../living.ts'
import type { Me } from '../person.ts'
import type { PlayerHealth } from '../player-health.ts'
import type { Pose } from '../realms.ts'
import type { Street } from '../street.ts'
import { M } from './types.ts'

const EYES_CELLS = 16.5
const ENTRY_CAM_BACK = 48
const ENTRY_CAM_OVER = 6.5
const ENTRY_CAM_ASIDE = 5.5

export interface CarEntryRuntimeDeps {
  readonly getMe: () => Me
  readonly getAlive: () => Living
  readonly getStreetLife: () => Street | null
  readonly input: Input
  readonly pose: Pose & { tilt?: [number, number, number, number] }
  readonly playerHealth: PlayerHealth
  readonly kind: (x: number, y: number, z: number) => number
  readonly groundUnder: (x: number, y: number, z: number) => number
  readonly onDoorOpenSound?: (powertrain?: string) => void
}

export interface CarEntryRuntime {
  readonly controller: CarEntryController
  readonly active: boolean
  startForLiving(thing: Thing): boolean
  startForStreet(target: CarEntryTarget): boolean
  frame(dt: number): boolean
  cancel(reason?: CarEntryAbortReason): boolean
  reset(): void
}

export function createCarEntryRuntime(deps: CarEntryRuntimeDeps): CarEntryRuntime {
  const { getMe, getAlive, getStreetLife, input, pose, playerHealth, kind, groundUnder, onDoorOpenSound } = deps
  const stands = standsBy(kind)
  const ctrl = createCarEntryController({ solidAt: stands })

  let modeLeave: (() => void) | null = null
  let cancelPressed = false
  let freshMovePress = false
  let jumpWas = false
  let escapeLeave: (() => void) | null = null
  let camRoom = 1
  let camFocusY = 0
  let hasCamFocusY = false

  const releaseMode = (): void => {
    modeLeave?.()
    modeLeave = null
    escapeLeave?.()
    escapeLeave = null
    cancelPressed = false
    freshMovePress = false
  }

  const attachMode = (): void => {
    releaseMode()
    camRoom = 1
    hasCamFocusY = false
    jumpWas = actions.held(input, 'jump')
    // A browser may release the pointer on Escape without ever sending the key.
    escapeLeave = input.onPointerEscape?.(() => { cancelPressed = true }) ?? null
    modeLeave = input.push({
      name: 'car-entry',
      keepHeld: true,
      key: (code, e) => {
        if (code === 'Escape' || actions.matches('jump', code)) {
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
      spec: {
        size: thing.size,
        front: thing.motor.front,
        seats: thing.seats,
        ...(thing.cabin ? { cabin: thing.cabin } : {}),
        kind: thing.controls === 'drive' && pt === 'scooter' ? 'scooter' : 'car',
      },
      powertrain: pt,
      sample() {
        if (!thing.alive) return null
        const w = alive.where(thing)
        if (!w) return null
        const center = alive.placeLocal?.(thing, [thing.size[0] * 0.5, thing.size[1] * 0.5, thing.size[2] * 0.5]) ?? w.at
        const speed = Math.abs(thing.state?.speed ?? 0)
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
      attachMode()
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

  const restoreOnFoot = (me: Me): void => {
    me.carEntryPose = null
    if (!me.on || playerHealth.health <= 0) return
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

  const updateCamera = (dt: number): void => {
    const p = ctrl.pose
    if (!p) return
    const [rightTurn, upTurn] = input.turn()
    pose.yaw += rightTurn
    pose.pitch = Math.max(-1.05, Math.min(0.65, pose.pitch + upTurn))
    pose.tilt = undefined

    const sample = ctrl.target?.sample()
    const seatBlend = p.seatBlend
    let fx = p.at[0]
    let fy = p.at[1] + EYES_CELLS
    let fz = p.at[2]
    if (sample && seatBlend > 0) {
      const carTop = sample.center[1] + (ctrl.target?.spec.size[1] ?? 15) * 0.55 + 4
      fx += (sample.center[0] - fx) * seatBlend * 0.6
      fy += (Math.max(fy, carTop) - fy) * seatBlend * 0.55
      fz += (sample.center[2] - fz) * seatBlend * 0.6
    }
    if (!hasCamFocusY) {
      camFocusY = fy
      hasCamFocusY = true
    } else {
      camFocusY += (fy - camFocusY) * (1 - Math.exp(-Math.max(dt, 1 / 120) * 12))
    }

    const cp = Math.cos(pose.pitch)
    const look = [Math.sin(pose.yaw) * cp, Math.sin(pose.pitch), -Math.cos(pose.yaw) * cp]
    const right = [Math.cos(pose.yaw), 0, Math.sin(pose.yaw)]
    const back = ENTRY_CAM_BACK + seatBlend * 8
    const over = ENTRY_CAM_OVER + seatBlend * 2
    const aside = ENTRY_CAM_ASIDE * (1 - seatBlend)
    const offset = [
      -look[0] * back + right[0] * aside,
      over - look[1] * back,
      -look[2] * back + right[2] * aside,
    ]
    const focus = [fx, camFocusY, fz]
    camRoom = roomAfter(camRoom, clearWay(stands, focus, offset), 1, dt)
    pose.x = (focus[0] + offset[0] * camRoom) / M
    pose.y = (focus[1] + offset[1] * camRoom) / M
    pose.z = (focus[2] + offset[2] * camRoom) / M
  }

  const frame = (dt: number): boolean => {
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
      groundAt: (x, z, refY) => groundUnder(x, refY + 10, z),
    })
    cancelPressed = false
    freshMovePress = false

    if (res.doorOpenedNow) onDoorOpenSound?.(activePowertrain)

    if (res.active && ctrl.pose) {
      me.carEntryPose = ctrl.pose
      updateCamera(dt)
      return true
    }

    if (wasActive) {
      releaseMode()
      if (res.completed) {
        me.carEntryPose = null
        return true
      }
      restoreOnFoot(me)
    }
    return false
  }

  const cancel = (reason: CarEntryAbortReason = 'cancel'): boolean => {
    if (!ctrl.active) return false
    const ok = ctrl.cancel(reason)
    releaseMode()
    restoreOnFoot(getMe())
    return ok
  }

  const reset = (): void => {
    ctrl.reset()
    releaseMode()
    getMe().carEntryPose = null
  }

  return {
    controller: ctrl,
    get active() { return ctrl.active },
    startForLiving,
    startForStreet,
    frame,
    cancel,
    reset,
  }
}
