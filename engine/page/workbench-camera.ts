// What a workbench shot's camera and strobes are made of (#584): pure functions of the shot spec and the car, with
// no viewport, device pixel ratio, aspect or clock in them, so the same shot is the same picture on every host.
// Strictly erasable TypeScript: the capture tooling (sf/workbench.mjs, sf/gates) and the tests import it in Node.

/** A camera as the page holds it: the eye in metres, yaw and pitch in radians, the vertical field of view in degrees. */
export interface ShotCamera {
  x: number
  y: number
  z: number
  yaw: number
  pitch: number
  fov?: number
}

/**
 * The eye that looks from `target + eyeOffset` at `target` (both in cells; the page's pose is in metres, 10 cells).
 * This is the whole of a named preset's pose: the car's origin and the preset's offsets, nothing of the screen.
 */
export function lookAtCamera(target: readonly [number, number, number], eyeOffset: readonly [number, number, number], fov?: number): ShotCamera {
  const ex = (target[0] + eyeOffset[0]) / 10, ey = (target[1] + eyeOffset[1]) / 10, ez = (target[2] + eyeOffset[2]) / 10
  const dx = target[0] / 10 - ex, dy = target[1] / 10 - ey, dz = target[2] / 10 - ez
  return { x: ex, y: ey, z: ez, yaw: Math.atan2(dx, -dz), pitch: Math.atan2(dy, Math.max(0.001, Math.hypot(dx, dz))), ...(fov !== undefined ? { fov } : {}) }
}

/** The preset's camera for a car standing at `origin` (cells): its `lookOffset` is the target, its `offset` the eye from it. */
export function presetCamera(preset: { offset: readonly [number, number, number]; lookOffset: readonly [number, number, number]; fov?: number }, origin: readonly [number, number, number]): ShotCamera {
  return lookAtCamera([origin[0] + preset.lookOffset[0], origin[1] + preset.lookOffset[1], origin[2] + preset.lookOffset[2]], preset.offset, preset.fov)
}

/** The seat view's lens (degrees, vertical): the page's default `fov`, pinned so the shot never inherits the last shot's (a warm page kept it: the Ally's seat frame was 1.6 times zoomed). */
export const SEAT_FOV = 70

/** The sight a driver's eye has at rest (rad): the head's own pitch in `living.ts` `view(true)`, `head[1]`. */
export const SEAT_HEAD_PITCH = -0.08

/**
 * Where the driver's eye is at rest and which way it looks, from the shot spec and the car alone: `seat` is the eye's
 * offset from the car's origin (cells, as the vehicle presets build it), `aheadYaw` the way the car's front faces
 * (radians, 0 north). The page's live camera is what the shot photographs; this is the pose it must settle to.
 */
export function seatCamera(preset: { fov?: number }, origin: readonly [number, number, number], seat: readonly [number, number, number], aheadYaw: number): ShotCamera {
  return { x: (origin[0] + seat[0]) / 10, y: (origin[1] + seat[1]) / 10, z: (origin[2] + seat[2]) / 10, yaw: aheadYaw, pitch: SEAT_HEAD_PITCH, ...(preset.fov !== undefined ? { fov: preset.fov } : {}) }
}

/** True when two cameras are the same to within `eps` (metres and radians; degrees for the field of view). */
export function sameCamera(a: ShotCamera, b: ShotCamera, eps = 1e-4): boolean {
  const turn = (p: number, q: number) => { const d = Math.abs(p - q) % (2 * Math.PI); return Math.min(d, 2 * Math.PI - d) }
  return Math.abs(a.x - b.x) <= eps && Math.abs(a.y - b.y) <= eps && Math.abs(a.z - b.z) <= eps
    && turn(a.yaw, b.yaw) <= eps && Math.abs(a.pitch - b.pitch) <= eps && Math.abs((a.fov ?? 0) - (b.fov ?? 0)) <= eps
}

// ── Strobes ──
// The patrol's light bar flashes on a clock (`patrolPulseMask(seconds)`, hero-mesh.ts: four staggered double pulses,
// bits 0 and 1 the red lenses, 2 and 3 the blue), so a frame caught whenever it was caught shows them lit or dark.
// A shot names the phase it wants and the page draws exactly that mask, lenses and the light they throw alike.

/** The phases a shot can pin, each the mask the page draws: `off` none lit, `red` and `blue` that colour's two lenses, `both` all four. */
export const STROBE_PHASES = Object.freeze({ off: 0b0000, red: 0b0011, blue: 0b1100, both: 0b1111 })
export type StrobePhase = keyof typeof STROBE_PHASES

/** The phase every shot is pinned to when its spec names none: strobes dark, so a frame never depends on when it was taken. */
export const DEFAULT_STROBE: StrobePhase = 'off'

/** The phase a shot asked for (`strobe`), or the default; throws on a name that is no phase. */
export function strobePhase(name: unknown): StrobePhase {
  if (name === undefined || name === null) return DEFAULT_STROBE
  if (typeof name === 'string' && Object.hasOwn(STROBE_PHASES, name)) return name as StrobePhase
  throw new Error(`unknown strobe phase ${JSON.stringify(name)} (${Object.keys(STROBE_PHASES).join(', ')})`)
}

/** The mask a phase draws. */
export const strobeMask = (name: unknown): number => STROBE_PHASES[strobePhase(name)]

/** Whether a pinned mask lights lenses of `colour` (`red` or `blue`). */
export const strobeLights = (mask: number, colour: 'red' | 'blue'): boolean => (mask & (colour === 'blue' ? 0b1100 : 0b0011)) !== 0
