import { actions } from '../actions.ts'
import { FRAME, ON as BAY_ON, STREAM, holds, place, underfoot } from '../bay.ts'
import type { Hud } from '../hud.ts'
import type { Input } from '../input.ts'
import type { Living, Thing } from '../living.ts'
import type { MapData } from '../nav-data.ts'
import type { Me } from '../person.ts'
import { findLanding, hospitalNear, nearestPlace, ON_FOOT_LANDING, shoreNear, stuckDetector, tipped, type Column, type Footprint, type RecoveryGround } from '../player-recovery.ts'
import type { Pose } from '../realms.ts'
import { SF_POLICE_STATIONS } from '../sf-police-stations.ts'
import { wasmView } from '../wasm.ts'
import { headingQuat, M, type Core } from './types.ts'

type RecoveryReason = 'unstuck' | 'shore' | 'busted' | 'wasted'

interface RecoveryOptions {
  core: Core
  inner(): object
  controls: Input
  me: Me
  alive: Living
  pose: Pose
  home: Column
  hud: Hud
  map(): MapData | null
  ensureMap(): Promise<boolean>
  available(): boolean
  promptAllowed(): boolean
  outcomePending(): boolean
  occupied(x: number, y: number, z: number, radius: number, ignore: Thing | null): boolean
  prepare(x: number, z: number): void
  jumpEye(to: Partial<Pose>): void
  onRelocate(): void
}

const stations = SF_POLICE_STATIONS.map(([name, lat, lon]) => ({ ...place(lat, lon), name }))
const drive = (thing: Thing | null): thing is Thing => !!thing?.alive && (thing.controls ?? 'drive') === 'drive'
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Solo recovery owns the move from request through placement. Reset invalidates any outstanding tile/map work. */
export function createRecovery(o: RecoveryOptions) {
  const { core, controls, me, alive, pose } = o
  const scrim = document.createElement('div')
  scrim.id = 'recovery-fade'
  scrim.setAttribute('aria-hidden', 'true')
  document.body.append(scrim)
  const prompt = document.createElement('div')
  prompt.id = 'recovery-prompt'
  prompt.hidden = true
  const label = document.createElement('span')
  label.setAttribute('role', 'status')
  const touch = document.createElement('button')
  touch.type = 'button'
  touch.className = 'vx-button'
  touch.textContent = 'Unstuck'
  prompt.append(label, touch)
  document.body.append(prompt)

  let active: symbol | null = null, releaseInput: (() => void) | null = null
  let lastDry: Column | null = null, submerged = 0, retryDelay = 0
  let sampled = 0, embedded = false, stuck = false
  const jam = stuckDetector()
  const loaded = (x: number, z: number, radius: number) => holds(o.inner(), x - radius, z - radius, x + radius, z + radius, 1)
  const solid = (x: number, y: number, z: number) => core.world_solid ? Boolean(core.world_solid(x, y, z)) : Boolean(core.world_kind(x, y, z))
  const canRecover = () => o.available() && !o.outcomePending() && !active
  const reset = () => {
    active = null
    releaseInput?.()
    releaseInput = null
    scrim.classList.remove('covered')
    prompt.hidden = true
    lastDry = null
    submerged = retryDelay = sampled = 0
    stuck = embedded = false
    jam.reset()
  }

  const recover = async (reason: RecoveryReason): Promise<void> => {
    if (!canRecover()) return
    const initialRide = alive.riding, seated = initialRide ? alive.where(initialRide) : null
    const feet = me.feet
    const at = seated?.at ?? feet?.at
    const from = { x: at?.[0] ?? pose.x * M, z: at?.[2] ?? pose.z * M }
    const car = (reason === 'unstuck' || reason === 'shore') && drive(initialRide) && seated ? initialRide : null
    const yaw = seated ? Math.atan2(seated.front[0], -seated.front[2]) : feet?.yaw ?? pose.yaw
    const body: Footprint = car ? {
      // Cover the whole vehicle at its current heading, including axles and body overhang.
      radius: Math.ceil(Math.hypot(car.size[0], car.size[2]) * 0.6 + 2),
      height: Math.ceil(car.size[1] + 10),
      rise: 5,
    } : ON_FOOT_LANDING
    const ground: RecoveryGround = {
      loaded, ground: core.ground_at, feet: core.feet_at, kind: core.world_kind,
      occupied(x, y, z, radius, height) {
        if (o.occupied(x, y, z, radius, car)) return true
        const width = radius * 2 + 1
        const ptr = core.world_solid_box?.(x - radius, y + 1, z - radius, 1, width, height, width)
        if (ptr) return wasmView(Uint8Array, core.memory, ptr, width * height * width).includes(1)
        for (let dz = -radius; dz <= radius; dz++) for (let dx = -radius; dx <= radius; dx++) {
          for (let dy = 1; dy <= height; dy++) if (solid(x + dx, y + dy, z + dz)) return true
        }
        return false
      },
    }
    const token = Symbol(reason)
    active = token
    prompt.hidden = true
    releaseInput = controls.push({ name: 'recovery', solid: true, every: true, key: () => true, use: () => true, move: () => true })
    scrim.classList.add('covered')
    const covered = wait(160)
    const current = () => active === token && o.available()
    const search = (center: Column, nearest: Column, min = 0) => findLanding(ground, center, nearest, body, BAY_ON, min)
    const searchThere = async (center: Column, nearest = center) => {
      if (!loaded(Math.round(center.x), Math.round(center.z), 650)) {
        await Promise.race([underfoot(o.inner(), center.x, center.z), wait(1800)])
      }
      return current() ? search(center, nearest) : null
    }
    let destination = '', land = null
    try {
      if (reason === 'busted') {
        const station = nearestPlace(stations, from, (p) => p.frame === FRAME)
        if (station) {
          land = await searchThere(station)
          if (land) destination = station.name
        }
      } else if (reason === 'wasted') {
        if (!o.map()) await Promise.race([o.ensureMap(), wait(1800)])
        const hospital = hospitalNear(o.map()?.places ?? [], from)
        if (current() && hospital) {
          land = await searchThere({ x: hospital.x * M, z: hospital.z * M })
          if (land) destination = hospital.name
        }
      } else {
        land = search(from, from, reason === 'unstuck' ? Math.max(10, body.radius) : 0)
        if (!land && reason === 'shore') {
          if (!o.map()) await Promise.race([o.ensureMap(), wait(1800)])
          const map = o.map(), shore = map ? shoreNear(map, from) : null
          if (current() && shore) land = await searchThere(shore, from)
        }
      }
      if (current() && !land && lastDry) land = await searchThere(lastDry)
      if (current() && !land) land = await searchThere(o.home)
      await covered
      if (!current()) return
      if (!land) {
        o.hud.notice('No clear ground found. Try Unstuck again.', 3000)
        retryDelay = 2
        return
      }
      const { x, y, z } = land
      o.prepare(x, z)
      if (car?.alive && alive.riding === car && seated) {
        // The solver's place command clears velocity, spin and water stall while retaining damage and the rider.
        alive.place(car, [x, y + (seated.com?.[1] ?? car.size[1] / 2) + 5, z], headingQuat(car.motor.front, yaw - Math.PI / 2))
      } else {
        const ride = alive.riding
        if (ride) {
          alive.drive(ride, 0, 0, 0)
          alive.mount(null, { suppressDismount: true })
        }
        me.walk(false)
        me.down(0)
        me.standOff = 0
        o.jumpEye({ x: x / M, y: (y + 18.5) / M, z: z / M, yaw, pitch: 0 })
        // Complete the dismount at the destination so the rider's foot body spawns there once.
        if (ride) alive.mount(null)
        me.walk(true)
      }
      o.onRelocate()
      lastDry = { x, z }
      const message = destination ? (reason === 'busted' ? `Released at ${destination}.` : `Recovered at ${destination}.`)
        : reason === 'shore' ? 'Back on dry ground.' : 'Moved to clear ground.'
      o.hud.notice(message, 3200)
      await wait(130)
    } catch (error) {
      if (current()) {
        console.warn('Player recovery could not finish:', error)
        o.hud.notice('Recovery could not finish. Try Unstuck again.', 3000)
        retryDelay = 2
      }
    } finally {
      if (active === token) {
        active = null
        releaseInput?.()
        releaseInput = null
        scrim.classList.remove('covered')
        submerged = sampled = 0
        stuck = embedded = false
        jam.reset()
      }
    }
  }

  const unstuck = () => {
    if (!canRecover()) return false
    void recover('unstuck')
    return true
  }
  touch.addEventListener('click', unstuck)
  let key = actions.codeOf('unstuck')
  const keydown = (e: KeyboardEvent) => {
    if (!stuck || !o.promptAllowed() || e.repeat || e.altKey || e.ctrlKey || e.metaKey) return false
    return unstuck()
  }
  let unbind = controls.always(key, keydown)
  actions.onChange(() => {
    const next = actions.codeOf('unstuck')
    if (key === next) return
    unbind?.()
    key = next
    unbind = controls.always(key, keydown)
  })

  return {
    get busy() { return active !== null },
    canRecover,
    recover,
    unstuck,
    reset,
    frame(dt: number) {
      if (dt <= 0 || !canRecover() || !o.promptAllowed()) {
        prompt.hidden = true
        submerged = sampled = 0
        stuck = embedded = false
        jam.reset()
        return
      }
      retryDelay = Math.max(0, retryDelay - dt)
      const car = drive(alive.riding) ? alive.riding : null
      const here = car ? alive.where(car) : null
      const feet = me.feet
      const at = here?.at ?? feet?.at
      if (!at) { prompt.hidden = true; stuck = false; jam.reset(); return }
      const x = Math.round(at[0]), y = Math.round(at[1]), z = Math.round(at[2])
      const overturned = !!here && tipped(here.rot) && (car?.state?.touches ?? 0) > 0
      const belowWaterline = BAY_ON && y < (car ? 5 : -3)
      const tunnel = belowWaterline ? core.bay_tunnel_y?.(x, z) ?? -Infinity : -Infinity
      const wet = belowWaterline && !(y >= tunnel && y < tunnel + 55) && loaded(x, z, 0) && core.ground_at(x, z) < -4
      submerged = wet ? submerged + dt : 0
      if (submerged > 0.2 && !retryDelay) { void recover('shore'); return }
      // Only sample embedded geometry and viable dry fallback columns at 5 Hz.
      sampled -= dt
      if (sampled <= 0) {
        sampled = 0.2
        if (loaded(x, z, 0)) {
          embedded = car ? solid(x, y, z) : !!feet && solid(x, y + 7, z) && solid(x, y + 12, z)
          if (BAY_ON && !wet && !embedded && !overturned && !me.aloft && Math.abs(y - core.ground_at(x, z)) < 20) lastDry = { x, z }
        } else embedded = false
      }
      const motor = alive.wheelDrive
      const wantsMove = car ? (Math.abs(motor?.throttle ?? 0) > 0.2 && !motor?.handbrake) ||
        (overturned && Math.abs(motor?.steer ?? 0) > 0.2) :
        !me.aloft && (Math.hypot(...controls.stick) > 0.2 || actions.held(controls, 'moveForward') ||
          actions.held(controls, 'moveBack') || actions.held(controls, 'moveLeft') || actions.held(controls, 'moveRight'))
      stuck = jam.tick(dt, car?.id ?? -me.id, x, y, z, wantsMove, embedded)
      const device = controls.device
      const keyboard = device !== 'pad' && device !== 'touch'
      const text = stuck ? (keyboard ? `Stuck? Press ${actions.glyph('unstuck', 'keyboard')} to recover` : device === 'pad' ? 'Stuck? Open Menu and choose Unstuck' : '') :
        overturned ? (keyboard ? `Hold ${actions.glyph('moveLeft', 'keyboard')} or ${actions.glyph('moveRight', 'keyboard')} to flip` :
          device === 'pad' ? 'Hold the left stick sideways to flip' : 'Steer left or right to flip') : ''
      if (label.textContent !== text) label.textContent = text
      touch.hidden = !stuck || device !== 'touch'
      prompt.hidden = !text && touch.hidden
    },
  }
}
