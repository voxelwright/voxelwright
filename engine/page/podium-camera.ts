// A showroom shot travels round the car. Its aim and field of view travel with it, including
// the close-ups whose subject is offset from the car's centre.
import type { Input } from './input.ts'
import { getActiveAppHsm } from '../runtime/app-hsm.ts'
import { attachOrbitControls, type AssetWorkbench, type AssetWorkbenchHost } from './workbench.ts'

type Pose = AssetWorkbenchHost['pose']
type Eye = Pose & { fov: number }
type Point = readonly [number, number, number]
type Shot = { aim: Point; radius: number; yaw: number; pitch: number; fov: number }
const mix = (a: number, b: number, t: number) => a + (b - a) * t
const shortest = (a: number, b: number) => Math.atan2(Math.sin(b - a), Math.cos(b - a))

// Project the starting gaze onto a plane through the car to recover its framing exactly.
function currentShot(eye: Eye, centre: Point): Shot {
  const c = Math.cos(eye.pitch)
  const dx = Math.sin(eye.yaw) * c, dy = Math.sin(eye.pitch), dz = -Math.cos(eye.yaw) * c
  const radius = Math.max(0.25, dx * (centre[0] - eye.x) + dy * (centre[1] - eye.y) + dz * (centre[2] - eye.z))
  return { aim: [eye.x + dx * radius, eye.y + dy * radius, eye.z + dz * radius], radius, yaw: eye.yaw, pitch: eye.pitch, fov: eye.fov }
}

export function shotTransition(eye: Eye, originCells: Point, preset: { lookOffset: Point; offset: Point; fov?: number }) {
  const centre: Point = [originCells[0] / 10, originCells[1] / 10, originCells[2] / 10]
  const from = currentShot(eye, centre)
  const [x, y, z] = preset.offset
  const yaw = Math.atan2(-x, z), pitch = Math.atan2(-y, Math.hypot(x, z))
  const turn = shortest(from.yaw, yaw)
  const radius = Math.hypot(x, y, z) / 10
  const duration = 230 + 150 * Math.abs(turn) / Math.PI + 65 * Math.min(1, Math.abs(Math.log(Math.max(0.05, radius) / from.radius)))
  return { duration, sample(fraction: number): Eye {
    const u = Math.max(0, Math.min(1, fraction)), t = u * u * (3 - 2 * u)
    const r = mix(from.radius, radius, t), h = from.yaw + turn * t, v = mix(from.pitch, pitch, t)
    const aim = (i: number) => mix(from.aim[i], centre[i] + preset.lookOffset[i] / 10, t)
    return { x: aim(0) - r * Math.sin(h) * Math.cos(v), y: aim(1) - r * Math.sin(v), z: aim(2) + r * Math.cos(h) * Math.cos(v),
      yaw: h, pitch: v, fov: mix(eye.fov, preset.fov ?? eye.fov, t) }
  } }
}

export interface PodiumCamera {
  setFree(on: boolean): void
  go(id: string): void
}

export function podiumCamera(canvas: HTMLCanvasElement, wb: AssetWorkbench, input: Input, pose: Pose,
  getFov: () => number, setFov: (value: number) => void, watch: (frame: (gapMs: number) => void) => void): PodiumCamera {
  let leaveMode: (() => void) | undefined
  let detach: (() => void) | undefined
  let flight: { start: number; path: ReturnType<typeof shotTransition> } | undefined
  let resetOrbit = true
  const orbit: AssetWorkbench['orbit'] = (opts) => {
    flight = undefined
    const result = wb.orbit({ ...opts, reset: resetOrbit || opts.reset, preserveFraming: true })
    resetOrbit = false
    return result
  }
  const setFree = (on: boolean) => {
    flight = undefined
    resetOrbit = true
    detach?.()
    leaveMode?.()
    detach = leaveMode = undefined
    if (on) return
    if (document.pointerLockElement === canvas) getActiveAppHsm().releasePointerLock('podium-orbit')
    leaveMode = input.push({ name: 'podium-orbit', solid: true, still: true })
    detach = attachOrbitControls(canvas, { orbit }, true)
  }
  setFree(false)
  watch((gap) => {
    if (leaveMode && input.live('podium-orbit')) {
      const turn = Number(input.held('KeyD')) - Number(input.held('KeyA'))
      if (turn) orbit({ dAzimuthDeg: turn * Math.min(100, gap) * 0.105 })
    }
    if (!flight) return
    const t = (performance.now() - flight.start) / flight.path.duration
    const p = flight.path.sample(t)
    pose.x = p.x; pose.y = p.y; pose.z = p.z; pose.yaw = p.yaw; pose.pitch = p.pitch
    setFov(p.fov)
    if (t >= 1) flight = undefined
  })
  return { setFree, go(id) {
    const preset = wb.presets().find((p) => p.name === id)
    const asset = wb.status().asset as { origin: Point } | null
    if (!preset || !asset) return
    const path = shotTransition({ ...pose, fov: getFov() }, asset.origin, preset)
    resetOrbit = true
    flight = { start: performance.now() - (matchMedia('(prefers-reduced-motion: reduce)').matches ? path.duration : 0), path }
  } }
}
