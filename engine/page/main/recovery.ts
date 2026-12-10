import { actions } from '../actions.ts'
import { FRAME, ON as BAY_ON, STREAM, holds, need, place } from '../bay.ts'
import type { Hud } from '../hud.ts'
import type { Input } from '../input.ts'
import type { Living, Thing } from '../living.ts'
import type { LandingGroundAsk } from '../mover.ts'
import type { MapData } from '../nav-data.ts'
import type { Me } from '../person.ts'
import type { PlayerDeath } from '../player-health.ts'
import { findLanding, hospitalNear, landingAt, LANDING_REACH, nearestPlace, ON_FOOT_LANDING, shoreNear, stuckDetector, tipped, type Column, type Footprint, type Landing, type RecoveryGround } from '../player-recovery.ts'
import type { Pose } from '../realms.ts'
import { SF_POLICE_STATIONS } from '../sf-police-stations.ts'
import { wasmView } from '../wasm.ts'
import { headingQuat, M, type Core } from './types.ts'

type RecoveryReason = 'unstuck' | 'shore' | 'busted' | 'wasted'
type FacilityOutcome = 'busted' | 'wasted'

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
  racing(): boolean
  localRecovery?: boolean
  promptAllowed(): boolean
  outcomePending(): boolean
  occupied(x: number, y: number, z: number, radius: number, ignore: Thing | null): boolean
  prepare(x: number, z: number, radius: number): Promise<(() => void) | null>
  jumpEye(to: Partial<Pose>): void
  onRelocate(): void
  onFacilityRecovered?(): void
  onPlayerDeath?(): void
}

const stations = SF_POLICE_STATIONS.map(([name, lat, lon]) => ({ ...place(lat, lon), name }))
const drive = (thing: Thing | null): thing is Thing => !!thing?.alive && (thing.controls ?? 'drive') === 'drive'
const WASTED_HOLD_MS = 2800
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
let nextLandingId = 0

/** The mover holds these tiles until the placement and its release have reached its queue. */
export function stageRecoveryGround(worker: Worker, x: number, z: number, radius: number): Promise<(() => void) | null> {
  const id = ++nextLandingId
  const channel = new MessageChannel()
  const release = () => { worker.postMessage({ finishLanding: id }) }
  return new Promise((resolve) => {
    const finish = (loaded: boolean) => {
      clearTimeout(timeout)
      channel.port1.close()
      if (!loaded) release()
      resolve(loaded ? release : null)
    }
    const timeout = setTimeout(() => finish(false), 2500)
    channel.port1.onmessage = (event: MessageEvent<boolean>) => finish(event.data === true)
    const prepareLanding: LandingGroundAsk = { id, x, z, radius, reply: channel.port2 }
    try {
      worker.postMessage({ prepareLanding }, [channel.port2])
    } catch {
      clearTimeout(timeout)
      channel.port1.close()
      channel.port2.close()
      resolve(null)
    }
  })
}

/** Recovery owns the move from request through placement. Reset invalidates any outstanding tile/map work. */
export function createRecovery(o: RecoveryOptions, tiles = { holds, need }) {
  const { core, controls, me, alive, pose } = o
  const scrim = document.createElement('div')
  scrim.id = 'recovery-fade'
  scrim.setAttribute('aria-hidden', 'true')
  const wastedBanner = document.createElement('div')
  wastedBanner.id = 'recovery-wasted'
  wastedBanner.setAttribute('role', 'status')
  wastedBanner.hidden = true
  document.body.append(scrim, wastedBanner)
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
  let pendingOutcome: { kind: FacilityOutcome; from: Column } | null = null
  let wastedAt = 0
  let loadingMap = false, nextMapRequestAt = 0
  let facilityRetryAt = 0
  let lastDry: Column | null = null, submerged = 0, retryDelay = 0
  let sampled = 0, embedded = false, stuck = false
  const jam = stuckDetector()
  const loaded = (x: number, z: number, radius: number) => tiles.holds(o.inner(), x - radius, z - radius, x + radius, z + radius, 1)
  const solid = (x: number, y: number, z: number) => core.world_solid ? Boolean(core.world_solid(x, y, z)) : Boolean(core.world_kind(x, y, z))
  const available = () => o.available() && !o.racing()
  const ready = () => available() && !o.outcomePending() && !active && (!me.on || !!me.feet)
  const waitingForHospitalMap = () => pendingOutcome?.kind === 'wasted' && BAY_ON && !o.map()
  const canRecover = () => o.localRecovery !== false && ready() && (!pendingOutcome || waitingForHospitalMap() || performance.now() < facilityRetryAt)
  const reset = () => {
    active = null
    pendingOutcome = null
    facilityRetryAt = 0
    releaseInput?.()
    releaseInput = null
    scrim.classList.remove('covered')
    wastedBanner.hidden = true
    wastedBanner.textContent = ''
    prompt.hidden = true
    lastDry = null
    submerged = retryDelay = sampled = 0
    stuck = embedded = false
    jam.reset()
  }

  const recover = async (reason: RecoveryReason, origin?: Column): Promise<void> => {
    if (!ready()) return
    const initialRide = alive.riding, seated = initialRide ? alive.where(initialRide) : null
    const feet = me.feet
    const at = seated?.at ?? feet?.at
    const from = origin ?? { x: at?.[0] ?? pose.x * M, z: at?.[2] ?? pose.z * M }
    const car = (reason === 'unstuck' || reason === 'shore') && drive(initialRide) && seated ? initialRide : null
    const yaw = seated ? Math.atan2(seated.front[0], -seated.front[2]) : feet?.yaw ?? pose.yaw
    const rotation = car ? headingQuat(car.motor.front, yaw - Math.PI / 2) : null
    const comX = seated?.com?.[0] ?? (car?.size[0] ?? 0) / 2
    const comZ = seated?.com?.[2] ?? (car?.size[2] ?? 0) / 2
    const sin = rotation ? 2 * rotation[1] * rotation[3] : 0
    const cos = rotation ? 1 - 2 * rotation[1] ** 2 : 1
    const wheels = car?.motor.feet.map(({ at }) => {
      const x = at[0] - comX, z = at[2] - comZ
      return { x: x * cos + z * sin, z: z * cos - x * sin }
    })
    const body: Footprint = car ? {
      // A damaged car's center of mass can shift away from the center of its hull.
      radius: Math.ceil(Math.max(Math.hypot(car.size[0], car.size[2]) * 0.6,
        Math.hypot(Math.max(comX, car.size[0] - comX), Math.max(comZ, car.size[2] - comZ))) + 2),
      height: Math.ceil(car.size[1] + 10),
      rise: 5,
      wheels,
    } : ON_FOOT_LANDING
    const groundFor = (moving: Thing | null): RecoveryGround => ({
      loaded, ground: core.ground_at, feet: core.feet_at, under: core.world_under, kind: core.world_kind,
      occupied(x, y, z, radius, height) {
        if (o.occupied(x, y, z, radius, moving)) return true
        const width = radius * 2 + 1
        // Stay within the solver's byte limit even for long vehicles.
        const slab = Math.max(1, Math.floor(262144 / (width * width)))
        for (let dy = 1; dy <= height; dy += slab) {
          const rows = Math.min(slab, height - dy + 1)
          const ptr = core.world_solid_box?.(x - radius, y + dy, z - radius, 1, width, rows, width)
          if (ptr) {
            if (wasmView(Uint8Array, core.memory, ptr, width * rows * width).includes(1)) return true
          } else {
            for (let dz = -radius; dz <= radius; dz++) for (let dx = -radius; dx <= radius; dx++) {
              for (let h = dy, end = dy + rows; h < end; h++) if (solid(x + dx, y + h, z + dz)) return true
            }
          }
        }
        return false
      },
    })
    const ground = groundFor(car)
    const footGround = car ? groundFor(null) : ground
    const token = Symbol(reason)
    active = token
    prompt.hidden = true
    releaseInput = controls.push({ name: 'recovery', solid: true, every: true, neutralMovement: true, key: () => true, use: () => true, move: () => true })
    scrim.classList.add('covered')
    const current = () => active === token && available()
    const searchThere = async (center: Column, nearest = center) => {
      const x = Math.round(center.x), z = Math.round(center.z), r = LANDING_REACH + body.radius
      if (!loaded(x, z, r)) {
        // The landing probe only needs its search disc. Loading the full view while black delays the move unnecessarily.
        await tiles.need(o.inner(), x - r, z - r, x + r + 1, z + r + 1, 1, 2500, 'staged')
      }
      return current() ? findLanding(ground, center, nearest, body, BAY_ON) : null
    }
    const retryFacility = () => {
      if (reason !== 'busted' && reason !== 'wasted') return false
      pendingOutcome = { kind: reason, from }
      facilityRetryAt = performance.now() + 2000
      return true
    }
    const landingAtFacility = async (center: Column) => {
      const landing = await searchThere(center)
      if (!landing && current() && !loaded(Math.round(center.x), Math.round(center.z), LANDING_REACH + body.radius)) {
        retryFacility()
      }
      return landing
    }
    const search = async () => {
      let destination = '', land = null, keepCar = !!car, level: number | undefined
      if (reason === 'busted') {
        const station = nearestPlace(stations, from, (p) => p.frame === FRAME)
        if (station) {
          land = await landingAtFacility(station)
          if (land) destination = station.name
        }
      } else if (reason === 'wasted') {
        const map = o.map()
        if (!map && BAY_ON) {
          pendingOutcome = { kind: reason, from }
          return null
        }
        const hospital = map && hospitalNear(map.places, from)
        if (hospital) {
          land = await landingAtFacility({ x: hospital.x * M, z: hospital.z * M })
          if (land) destination = hospital.name
        }
      } else {
        const min = reason === 'unstuck' ? Math.max(10, body.radius) : 0
        if (reason === 'unstuck' && at) {
          const floor = Math.round(at[1] - (seated?.com?.[1] ?? 0))
          const gx = Math.round(from.x), gz = Math.round(from.z)
          const tunnel = core.bay_tunnel_y?.(gx, gz) ?? -Infinity
          if (floor > core.ground_at(gx, gz) + 18 || Math.abs(tunnel - floor) <= 18) {
            land = findLanding(ground, from, from, body, BAY_ON, min, floor)
            if (land) level = floor
          }
        }
        land ??= findLanding(ground, from, from, body, BAY_ON, min)
        // A narrow bank may fit a person even when the car cannot land there.
        if (!land && reason === 'shore' && car) {
          land = findLanding(footGround, from, from, ON_FOOT_LANDING, BAY_ON)
          if (land) keepCar = false
        }
        if (!land && reason === 'shore') {
          if (!o.map()) await Promise.race([o.ensureMap(), wait(1800)])
          const map = o.map(), shore = map ? shoreNear(map, from) : null
          if (current() && shore) {
            land = await searchThere(shore, from)
            // A seawall or pier may have room to stand but no room to park the vehicle.
            if (!land && car && current()) {
              land = findLanding(footGround, shore, from, ON_FOOT_LANDING, BAY_ON)
              if (land) keepCar = false
            }
          }
        }
      }
      if (pendingOutcome && (reason === 'busted' || reason === 'wasted')) return null
      if (reason !== 'unstuck') {
        if (current() && !land && lastDry) land = await searchThere(lastDry)
        if (current() && !land) land = await searchThere(o.home)
      }
      return land ? { land, destination, keepCar, level } : null
    }
    const retry = (message: string) => {
      if (!retryFacility()) {
        o.hud.notice(message, 3000)
        retryDelay = 2
      }
    }
    let releaseGround: (() => void) | null = null
    let moved = false
    try {
      await wait(160)
      if (!current()) return
      let choice: Awaited<ReturnType<typeof search>> = null
      let confirmed: Landing | null = null
      for (let attempt = 0; attempt < 2; attempt++) {
        choice = await search()
        if (!current()) return
        if (!choice) {
          if (!pendingOutcome) retry(reason === 'unstuck' ? 'No clear ground nearby.' : 'No clear ground found. Try Unstuck again.')
          return
        }
        const footprint = choice.keepCar ? body : ON_FOOT_LANDING
        const { x, z } = choice.land
        releaseGround = await o.prepare(x, z, footprint.radius)
        if (!current()) return
        if (!releaseGround) {
          retry('Ground is still loading. Try Unstuck again.')
          return
        }
        // Traffic or a world edit can enter the footprint while the mover stages its terrain.
        const moving = choice.keepCar && car?.alive && alive.riding === car
        confirmed = landingAt(moving ? ground : footGround, x, z, footprint, BAY_ON, choice.level)
        if (confirmed) break
        releaseGround()
        releaseGround = null
      }
      if (!confirmed || !choice) {
        retry('The landing became blocked. Try Unstuck again.')
        return
      }
      const { x, y, z } = confirmed
      const { destination, keepCar } = choice
      if (keepCar && car?.alive && alive.riding === car && seated && rotation) {
        // The solver's place command clears velocity, spin and water stall while retaining damage and the rider.
        alive.place(car, [x, y + (seated.com?.[1] ?? car.size[1] / 2) + 5, z], rotation)
      } else {
        me.walk(false)
        me.down(0)
        me.standOff = 0
        o.jumpEye({ x: x / M, y: (y + 18.5) / M, z: z / M, yaw, pitch: 0 })
        me.walk(true, STREAM)
        // Take the normal exit path, preserving the prepared foot spawn and stopping the car radio.
        if (alive.riding) alive.mount(null, { keepEyePosition: true })
      }
      moved = true
      o.onRelocate()
      lastDry = { x, z }
      const message = destination ? (reason === 'busted' ? `Released at ${destination}.` : `Recovered at ${destination}.`)
        : reason === 'shore' ? 'Back on dry ground.' : 'Moved to clear ground.'
      o.hud.notice(message, 3200)
      await wait(reason === 'wasted' ? Math.max(130, WASTED_HOLD_MS - (performance.now() - wastedAt)) : 130)
    } catch (error) {
      if (current()) {
        console.warn('Player recovery could not finish:', error)
        retry('Recovery could not finish. Try Unstuck again.')
      }
    } finally {
      releaseGround?.()
      if (active === token) {
        if (!moved && !pendingOutcome && !available()) retryFacility()
        active = null
        releaseInput?.()
        releaseInput = null
        scrim.classList.remove('covered')
        if (moved && reason === 'wasted') {
          wastedBanner.hidden = true
          wastedBanner.textContent = ''
        }
        if (moved && (reason === 'busted' || reason === 'wasted')) o.onFacilityRecovered?.()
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
  const release = (kind: FacilityOutcome, from: Column) => {
    if (active || pendingOutcome) return
    pendingOutcome = { kind, from }
    facilityRetryAt = 0
    if (kind === 'wasted') {
      wastedAt = performance.now()
      wastedBanner.hidden = false
      wastedBanner.textContent = 'WASTED'
      o.onPlayerDeath?.()
    }
    if (waitingForHospitalMap()) o.hud.notice('Finding the nearest hospital…', 3000)
  }
  touch.addEventListener('click', unstuck)
  let key = actions.codeOf('unstuck')
  const keydown = (e: KeyboardEvent) => {
    if (!stuck || !o.promptAllowed() || e.repeat || e.altKey || e.ctrlKey || e.metaKey) return false
    return unstuck()
  }
  let unbind = key ? controls.always(key, keydown) : undefined
  actions.onChange(() => {
    const next = actions.codeOf('unstuck')
    if (key === next) return
    unbind?.()
    key = next
    unbind = key ? controls.always(key, keydown) : undefined
  })

  return {
    get busy() { return active !== null },
    get facilityPending() { return pendingOutcome !== null },
    canRecover,
    release,
    onDeath({ from }: PlayerDeath) {
      release('wasted', from)
    },
    unstuck,
    reset,
    frame(dt: number) {
      if (dt > 0 && pendingOutcome && ready() && performance.now() >= facilityRetryAt) {
        if (!waitingForHospitalMap()) {
          const { kind, from } = pendingOutcome
          pendingOutcome = null
          void recover(kind, from)
          return
        }
        // Keep play available while the shared map loader retries. Fade only once it knows the destination.
        if (!loadingMap && performance.now() >= nextMapRequestAt) {
          loadingMap = true
          void o.ensureMap().catch(() => false).finally(() => {
            loadingMap = false
            nextMapRequestAt = performance.now() + 2500
          })
        }
      }
      if (dt <= 0 || !canRecover()) {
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
      if (!o.promptAllowed()) {
        prompt.hidden = true
        stuck = embedded = false
        sampled = 0
        jam.reset()
        return
      }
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
      const text = stuck ? (keyboard && key ? `Stuck? Press ${actions.glyph('unstuck', 'keyboard')} to recover` : device !== 'touch' ? 'Stuck? Open Menu and choose Unstuck' : '') :
        overturned ? (keyboard ? `Hold ${actions.glyph('moveLeft', 'keyboard')} or ${actions.glyph('moveRight', 'keyboard')} to flip` :
          device === 'pad' ? 'Hold the left stick sideways to flip' : 'Steer left or right to flip') : ''
      if (label.textContent !== text) label.textContent = text
      touch.hidden = !stuck || device !== 'touch'
      prompt.hidden = !text && touch.hidden
    },
  }
}
