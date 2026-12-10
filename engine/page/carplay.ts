// Live 3D CarPlay-style in-car infotainment system (#571): renders a crisp Apple CarPlay split-screen dashboard
// directly onto the driven vehicle's physical 3D display via screens.ts — blitting the live 3D minimap canvas +
// overlay, turn-by-turn GPS banner, live radio now-playing card with equalizer, speed/gear/clock dock, and
// automatically docking the bottom-left `#minimap` DOM widget whenever driving in first-person seat view.
import type { Target } from '../probe/gpu.ts'
import type { OverlayTemporal, View } from './march.ts'
import type { Living, Thing } from './living.ts'
import { kindsOf, powertrainOf } from './living.ts'
import type { CockpitQuadAnchor } from './hero-vehicle.ts'
import type { MapSystem } from './minimap.ts'
import { formatDistance } from './gps.ts'
import { screens as screensOf, type CameraDescriptor, type CameraFeed, type Screen, type Screens, type Under } from './screens.ts'
import type { RadioState } from './sound/radio.ts'

export type CarPlayProfile = 'saloon' | 'suv'

/** Exact local-space geometry (in 10 cm body cells, origin at vehicle low corner) matching `engine/sf/cabin.mjs`. */
export interface CarPlayScreenSpec {
  readonly profile: CarPlayProfile
  /** Screen front-face center in body cells from vehicle low corner. */
  readonly center: readonly [number, number, number]
  /** Right-pointing half-width vector in body cells (s: 0 -> 1, left to right as seen from the driver's seat). */
  readonly hu: readonly [number, number, number]
  /** Up-pointing half-height vector in body cells (t: 0 -> 1, bottom to top along the tilted display face). */
  readonly hv: readonly [number, number, number]
  /** Outward front normal facing the driver (unit vector in body space). */
  readonly normal: readonly [number, number, number]
  /** Inner display dimensions in metres. */
  readonly widthM: number
  readonly heightM: number
  /** Backing OffscreenCanvas texture resolution in pixels. */
  readonly pixels: readonly [number, number]
}

export interface CarPlayPaintState {
  readonly profile: CarPlayProfile
  readonly time: number
  readonly hour: number
  readonly kmh: number
  readonly gearLabel: string
  readonly isEv: boolean
  readonly rpm: number
  readonly drifting: boolean
  readonly boosting: boolean
  readonly surface: 'paved' | 'wet' | 'offroad'
  readonly headingDeg: number
  readonly district: string
  readonly reducedMotion: boolean
  readonly mapReady: boolean
  /** The live minimap's last frame, a texture of the page's device (minimap.ts `kept`): laid under the paint on the GPU, never drawn with the pen. */
  readonly mapKept: { view: GPUTextureView; w: number; h: number } | null
  readonly mapOverlayCanvas: HTMLCanvasElement | null
  readonly destination: { readonly x: number; readonly z: number; readonly name: string } | null
  readonly remainingM: number | null
  readonly totalM: number | null
  readonly nextStreet: string
  readonly radio: RadioState | null
}

export interface CarPlayStatus {
  readonly active: boolean
  readonly visible: boolean
  readonly docked: boolean
  readonly profile: CarPlayProfile | null
  readonly vehicleName: string | null
  readonly paints: number
  readonly mapBlitted: boolean
  readonly at: readonly [number, number, number]
  readonly hu: readonly [number, number, number]
  readonly hv: readonly [number, number, number]
  readonly pixels: readonly [number, number] | null
}

export interface CarPlay {
  readonly enabled: boolean
  readonly visible: boolean
  readonly docked: boolean
  readonly state: CarPlayStatus
  /** Enables or disables CarPlay at runtime (disabled whenever behind-the-wheel camera is off). */
  setEnabled(enabled: boolean): void
  /** When selected in the seat, show the forward dashcam. Reverse takes precedence. */
  dashcam(enabled: boolean): void
  /** Active camera requests after frame(), for the shared feed renderer. */
  cameraViews(): CameraDescriptor[]
  /** Updates 3D screen placement, HUD minimap docking, and throttled ~20 Hz canvas repaint. */
  frame(nowMs: number, timeSec: number, viewEye?: readonly [number, number, number]): void
  /** Updates dirty CarPlay screen mips before an enclosing render pass begins (#957). */
  prepareMips(encoder: GPUCommandEncoder): boolean
  /** Records the 3D CarPlay screen into an active render pass (e.g. `overlay-tbdr`) without opening a separate pass. */
  record(pass: GPURenderPassEncoder, to: Target, view: View, time: number, day: number, dull?: number, faced?: GPUTextureView | null, writeVel?: boolean, temporal?: OverlayTemporal): void
  /** Draws the 3D CarPlay screen into the active linear HDR scene target (zero GPU pass when hidden). */
  draw(encoder: GPUCommandEncoder, to: Target, view: View, time: number, day: number, dull?: number, faced?: GPUTextureView | null, velocityView?: GPUTextureView | null, temporal?: OverlayTemporal): void
  /** Releases GPU screen resources and restores minimap docking state. */
  destroy(): void
}

const M = 10
const GLASS = 11
const PAINT_INTERVAL_MS = 50 // ~20 Hz smooth animation inside cabin
const EXTERIOR_PAINT_INTERVAL_MS = 250 // ~4 Hz when viewed from exterior chase camera through cabin glass
const EXTERIOR_MAX_DIST_CELLS = 260 // 26 m — visible through cabin glass up close, hidden when far away
const FRONTS: readonly (readonly [number, number, number])[] = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 0, 1],
  [0, 0, -1],
]

const SALOON_PIXELS: readonly [number, number] = [1024, 600]
const SUV_PIXELS: readonly [number, number] = [1024, 480]
const CLUSTER_PIXELS: readonly [number, number] = [512, 220]
const HUB_BADGE_PIXELS: readonly [number, number] = [192, 192]

/**
 * Canvas pixels for a baked display quad of `aspect` (width / height): `height` rows and as many columns, in
 * steps of 16 within [minWidth, maxWidth], so a 3.3:1 modular-cockpit display paints square pixels (1600 x 480)
 * instead of stretching a 2.13:1 canvas across it.
 */
export function anchoredPixels(aspect: number, height: number, minWidth: number, maxWidth: number): readonly [number, number] {
  const wide = Number.isFinite(aspect) && aspect > 0 ? Math.round((height * aspect) / 16) * 16 : minWidth
  return [Math.max(minWidth, Math.min(maxWidth, wide)), height]
}
const anchorAspect = (anchor: CockpitQuadAnchor) => anchor.halfW / anchor.halfH

/** One live screen quad from a baked anchor, oriented like `computeCarPlayScreenLocal` for the vehicle's front. */
export function cockpitQuadSpec(profile: CarPlayProfile, anchor: CockpitQuadAnchor, front: number | undefined, pixels: readonly [number, number]): CarPlayScreenSpec {
  const lean = (anchor.leanDeg * Math.PI) / 180, cosL = Math.cos(lean), sinL = Math.sin(lean)
  const f = FRONTS[(front ?? 0) & 3] ?? FRONTS[0]
  const r: readonly [number, number, number] = [-f[2], 0, f[0]]
  const { halfW, halfH } = anchor
  return {
    profile,
    center: [anchor.center[0], anchor.center[1], anchor.center[2]],
    hu: [r[0] * halfW, 0, r[2] * halfW],
    hv: [f[0] * sinL * halfH, cosL * halfH, f[2] * sinL * halfH],
    normal: [-f[0] * cosL, sinL, -f[2] * cosL],
    widthM: (halfW * 2) / M,
    heightM: (halfH * 2) / M,
    pixels,
  }
}

/**
 * Identifies whether a driven vehicle has a `cabin.mjs` CarPlay-capable dashboard screen (`saloon` or `suv`).
 * Requires an intact 1.25 cm cabin interior look (`parts.length >= 2 && parts[1].per >= 8`) so vehicles
 * without a physical dashboard screen bezel (e.g. hand-written coupe, hatch, van, truck, scooter) stay clean.
 */
export function detectCarPlayProfile(
  thing: { name?: string; controls?: string; size: readonly [number, number, number]; eye?: readonly [number, number, number]; hero?: unknown },
  parts: readonly { per: number; low: readonly [number, number, number]; size: readonly [number, number, number] }[],
): CarPlayProfile | null {
  if ((thing.controls ?? 'drive') !== 'drive') return null
  if (!parts.length) return null
  const hasCabin = parts.some((p, i) => i > 0 && p.per >= 8)
  if (!hasCabin) return null
  // Hero vehicles all use cabin.mjs's centred dashDisplay layout ('suv' profile), regardless of roof height or name
  // (e.g. "Adler V8 GT", "Marconi Polygon" whose name contains "marconi").
  if (thing.hero) return 'suv'
  const n = (thing.name ?? '').toLowerCase()
  if (/\b(suv|richter)\b/.test(n)) return 'suv'
  if (/\b(saloon|marconi|sedan)\b/.test(n)) return 'saloon'
  // Geometry fallback for future renamed kept cabins with 1.25 cm interiors: SUV is taller (16 vs 14 cells, eye y ~11 vs ~9.8).
  if (thing.size[1] >= 15 || (thing.eye && thing.eye[1] >= 10.4)) return 'suv'
  return 'saloon'
}

/** Metres the dash face stands before the eye when the windscreen leaves it room (the Richter K3's and Marconi 3's). */
export const DASH_REACH = 0.62
/**
 * Metres the dash face stays behind the windscreen's foot at the car's middle (#584): a hero's windscreen socket turns
 * in and down about 13 cm behind its glass, and the display leans back from the face. Every hero that baked clear
 * before has its middle foot at least 0.72 m before the eye (the patrol's, 2 cm to spare), so it keeps `DASH_REACH`;
 * the Adler's, 0.42 m, brings its face to 0.34 m, 2.5 cm nearer than where its display rays stop clearing.
 */
export const DASH_SETBACK = 0.08

type OutsideCells = { low: readonly [number, number, number]; size: readonly [number, number, number]; per: number; cells?: Uint16Array | string }

/** How far before the eye `windscreenFoot` looks for glass (metres). */
const FOOT_REACH = 1.6
/**
 * The windscreen's foot before the eye at depth `zM` (metres): the foremost glass cell from the eye to 1.6 m before
 * it, between 45 cm under the eye and 40 cm over it, and the lowest glass in that column, in metres. Null when the
 * outside look's cells are not in hand or no glass stands there.
 */
export function windscreenFoot(out: OutsideCells, eye: readonly [number, number, number], zM: number): readonly [number, number] | null {
  if (!(out.cells instanceof Uint16Array) || out.cells.length !== out.size[0] * out.size[1] * out.size[2]) return null
  const [ex, ey] = [eye[0] / M, eye[1] / M]
  const [W, H, D] = out.size, P = out.per, LO = out.low, OK = out.cells
  const ox = (X: number) => Math.floor((X * M - LO[0]) * P)
  const oy = (Y: number) => Math.floor((Y * M - LO[1]) * P)
  const zc = Math.floor((zM * M - LO[2]) * P)
  if (zc < 0 || zc >= D) return null
  let fx = -1, fy = 1e9
  const x0 = Math.max(0, ox(ex)), x1 = Math.min(W, ox(ex + FOOT_REACH))
  const y0 = Math.max(0, oy(ey - 0.45)), y1 = Math.min(H, oy(ey + 0.4))
  for (let x = x0; x < x1; x++) {
    for (let y = y0; y < y1; y++) {
      const k = OK[x + W * (zc + D * y)]
      if ((k & 15) === GLASS && (x > fx || (x === fx && y < fy))) {
        if (x > fx) fy = 1e9
        fx = x
        fy = Math.min(fy, y)
      }
    }
  }
  return fx < 0 ? null : [(LO[0] + (fx + 0.5) / P) / M, (LO[1] + fy / P) / M]
}

/**
 * Where a car's dash stands (#584), the one rule the live screens, the voxel cabin (`sf/cabin.mjs`) and the hero bake's
 * clearance check (`sf/hero-cabin.mjs`) all read: its face `DASH_REACH` before the eye, or `DASH_SETBACK` behind the
 * windscreen's foot at the car's middle (where the display stands) when that is nearer, so a long-hooded GT's display
 * stays under its own glass instead of sinking into its cowl. A foot over the eye is no windscreen foot before the
 * driver and is not read. `x` is the face in metres; `shift` how far it moved back (0 or less), which the wheel, the
 * cluster and the hub move with; `foot` the middle foot read, if any.
 */
export function dashStation(eye: readonly [number, number, number], out: OutsideCells): { readonly x: number; readonly shift: number; readonly foot: readonly [number, number] | null } {
  const ex = eye[0] / M, ey = eye[1] / M
  const foot = windscreenFoot(out, eye, (out.low[2] + out.size[2] / out.per / 2) / M)
  const reach = ex + DASH_REACH
  const x = foot && foot[1] < ey ? Math.min(reach, foot[0] - DASH_SETBACK) : reach
  return { x, shift: x - reach, foot }
}

/**
 * How far the eye stands behind the windscreen's foot at the car's middle, in metres (#584), or null when the look has
 * no windscreen foot to read: no glass there, a foot over the eye (the Polygon's glass roof), or one at the end of the
 * search window (`FOOT_REACH`), which is the hood's glass or a roof pane running on, not a windscreen (the Pious's,
 * Rove's and Furia's windows end at 1.56 m, with no glass on the middle between). The seat rule
 * (`bake-mesh.mjs` `computeCabinSeatsAndEye`) and its bake check read the foot only here.
 */
export function eyeToWindscreenFoot(eye: readonly [number, number, number], out: OutsideCells): number | null {
  const ex = eye[0] / M
  const foot = windscreenFoot(out, eye, (out.low[2] + out.size[2] / out.per / 2) / M)
  if (!foot || foot[1] >= eye[1] / M || foot[0] - ex <= 0 || foot[0] - ex >= FOOT_REACH - 0.15) return null
  return foot[0] - ex
}

/** The dash top before the eye at the dash face `xf` (metres), under the sight line over the windscreen's foot at the driver's depth. */
function dashTopAt(eye: readonly [number, number, number], out: OutsideCells, xf: number): number {
  const [ex, ey, ez] = [eye[0] / M, eye[1] / M, eye[2] / M]
  let top0 = ey - 0.215
  const foot = windscreenFoot(out, eye, ez)
  if (foot && Math.abs(foot[0] - ex) > 1e-4) top0 = Math.min(top0, ey + (xf - ex) * ((foot[1] - ey) / (foot[0] - ex)) - 0.03)
  return top0
}

/**
 * The Richter K3 layout's display on the dash (#584), metres, the one `cabin.mjs` lays its bezel by and the live screen
 * stands on: its centre `x0`, `y0` (the bezel standing 1.2 cm over the dash top at `dashStation`'s face, leaning back
 * 14 degrees) and its half height `dh` and half width `dw`, 8 and 15 cm. On a dash `dashStation` pulled back under
 * its windscreen (the Adler's, with 10 cm of room under the driver's sight line over the windscreen's foot), the bezel
 * keeps its top 1 cm under that line and is that much slimmer, as its interior references show a slim screen, and no
 * its screen more than 3.2 times as wide as tall. Elsewhere the bezel stands as it always has: the patrol's, pious's,
 * rove's and furia's measure over that line (their driver-seat frames were not looked at for this), so changing them
 * needs its own look.
 */
export function dashDisplay(eye: readonly [number, number, number], out: OutsideCells): { readonly x0: number; readonly y0: number; readonly dh: number; readonly dw: number } {
  const ex = eye[0] / M, ey = eye[1] / M
  const lean = (14 * Math.PI) / 180, cosL = Math.cos(lean), sinL = Math.sin(lean)
  const station = dashStation(eye, out), xf = station.x
  const top0 = dashTopAt(eye, out, xf)
  const x0 = xf + 0.05
  let dh = 0.080, dw = 0.15
  const foot = station.shift < 0 ? windscreenFoot(out, eye, eye[2] / M) : null
  if (foot && foot[1] < ey && foot[0] - ex > 1e-4) {
    // The bezel's top edge (x0 + sin dh, top0 + 0.012 + 2 dh cos) 1 cm under the sight line ey + (x - ex) slope.
    const slope = (foot[1] - ey) / (foot[0] - ex)
    const room = (ey + (x0 - ex) * slope - 0.01 - top0 - 0.012) / (2 * cosL - sinL * slope)
    if (room < dh) {
      dh = Math.max(0.035, room)
      // Its screen (the bezel less 1.2 cm a side) at most 3.2:1, which a 480-row canvas paints in square pixels.
      dw = Math.min(dw, 0.012 + 3.2 * (dh - 0.012))
    }
  }
  return { x0, y0: top0 + 0.012 + dh * cosL, dh, dw }
}

/**
 * Computes the exact local-space dashboard screen placement (in 10 cm body cells) matching `engine/sf/cabin.mjs`
 * lines 195–242, positioned 2.5 mm proud of the dark voxel screen face so it sits flush inside the bezel with zero z-fighting.
 */
export function computeCarPlayScreenLocal(
  profile: CarPlayProfile,
  opts: {
    eye: readonly [number, number, number]
    outside: { low: readonly [number, number, number]; size: readonly [number, number, number]; per: number; cells?: Uint16Array | string }
    front?: number
    /** A baked modular-cockpit display (`record.heroCockpit.screen`) wins over the voxel dash's layout. */
    anchor?: CockpitQuadAnchor
  },
): CarPlayScreenSpec {
  if (opts.anchor) {
    const base = profile === 'saloon' ? SALOON_PIXELS : SUV_PIXELS
    return cockpitQuadSpec(profile, opts.anchor, opts.front, anchoredPixels(anchorAspect(opts.anchor), base[1], 768, 1600))
  }
  const out = opts.outside
  const middle = (out.low[2] + out.size[2] / out.per / 2) / M
  // The dash face (`dashStation`) and its top under the driver's sight line, as `cabin.mjs` lays them.
  const xf = dashStation(opts.eye, out).x
  const top0 = dashTopAt(opts.eye, out, xf)

  let leanRad: number
  let cxM: number, cyM: number, czM: number
  let halfWM: number, halfHM: number
  let pixels: readonly [number, number]

  if (profile === 'saloon') {
    // Marconi 3: 12 deg lean, bezel front a = +0.012 m, screen proud at a = +0.022 m, +0.05 m right of centerline.
    leanRad = (12 * Math.PI) / 180
    const cosL = Math.cos(leanRad), sinL = Math.sin(leanRad)
    const sx0 = xf - 0.02
    const sh = 0.115, sw = 0.19
    const sy0 = top0 - 0.015 + sh * cosL
    const proud = 0.022
    cxM = sx0 - cosL * proud
    cyM = sy0 + sinL * proud
    czM = middle + 0.05
    halfWM = sw - 0.014 // 0.176 m -> 0.352 m wide
    halfHM = sh - 0.014 // 0.101 m -> 0.202 m tall
    pixels = SALOON_PIXELS
  } else {
    // Richter K3: 14 deg lean, bezel front a = +0.010 m, screen proud at a = +0.018 m (30 x 16 cm bezel).
    leanRad = (14 * Math.PI) / 180
    const cosL = Math.cos(leanRad), sinL = Math.sin(leanRad)
    const { x0: dx0, y0: dy0, dh, dw } = dashDisplay(opts.eye, out)
    const proud = 0.018
    cxM = dx0 - cosL * proud
    cyM = dy0 + sinL * proud
    czM = middle
    halfWM = dw - 0.012 // 0.138 m -> 0.276 m wide
    halfHM = dh - 0.012 // 0.068 m -> 0.136 m tall
    // A slimmer display (`dashDisplay`) paints square pixels at its own aspect.
    pixels = dh < 0.080 ? anchoredPixels(halfWM / halfHM, SUV_PIXELS[1], 768, 1600) : SUV_PIXELS
  }

  const cosL = Math.cos(leanRad), sinL = Math.sin(leanRad)
  const f = FRONTS[(opts.front ?? 0) & 3] ?? FRONTS[0]
  const r: readonly [number, number, number] = [-f[2], 0, f[0]]

  // +hu points right as seen from the driver's seat (+z when front = +x); +hv points up along the tilted face.
  // cross(hu, hv) = [-cos(lean), +sin(lean), 0] facing back toward the driver so screens.ts evaluates `in.front = 1`
  // with `across = s` (left->right) and `at.y = 1 - t` (top->bottom), never mirrored or upside-down!
  const hu: [number, number, number] = [r[0] * halfWM * M, 0, r[2] * halfWM * M]
  const hv: [number, number, number] = [f[0] * sinL * halfHM * M, cosL * halfHM * M, f[2] * sinL * halfHM * M]
  const normal: [number, number, number] = [-f[0] * cosL, sinL, -f[2] * cosL]

  return {
    profile,
    center: [cxM * M, cyM * M, czM * M],
    hu,
    hv,
    normal,
    widthM: halfWM * 2,
    heightM: halfHM * 2,
    pixels,
  }
}

/** Computes the digital instrument cluster quad behind the steering wheel for Richter K3 and Marconi 3 (#262). */
function computeClusterLocal(
  profile: CarPlayProfile,
  opts: {
    eye: readonly [number, number, number]
    outside: { low: readonly [number, number, number]; size: readonly [number, number, number]; per: number; cells?: Uint16Array | string }
    front?: number
  },
): CarPlayScreenSpec {
  const ez = opts.eye[2] / M
  const xf = dashStation(opts.eye, opts.outside).x
  const top0 = dashTopAt(opts.eye, opts.outside, xf)
  const leanRad = (10 * Math.PI) / 180
  const cosL = Math.cos(leanRad), sinL = Math.sin(leanRad)
  const cxM = profile === 'saloon' ? xf - 0.008 : xf - 0.006
  const cyM = profile === 'saloon' ? top0 - 0.068 : top0 - 0.035
  const czM = ez
  const halfWM = profile === 'saloon' ? 0.122 : 0.132
  const halfHM = profile === 'saloon' ? 0.044 : 0.046
  const f = FRONTS[(opts.front ?? 0) & 3] ?? FRONTS[0]
  const r: readonly [number, number, number] = [-f[2], 0, f[0]]
  return {
    profile,
    center: [cxM * M, cyM * M, czM * M],
    hu: [r[0] * halfWM * M, 0, r[2] * halfWM * M],
    hv: [f[0] * sinL * halfHM * M, cosL * halfHM * M, f[2] * sinL * halfHM * M],
    normal: [-f[0] * cosL, sinL, -f[2] * cosL],
    widthM: halfWM * 2,
    heightM: halfHM * 2,
    pixels: CLUSTER_PIXELS,
  }
}

/** Computes the circular steering-wheel hub roundel quad flush on the Richter K3 airbag pad (`cabin.mjs`). */
function computeHubBadgeLocal(
  profile: CarPlayProfile,
  opts: { eye: readonly [number, number, number]; front?: number; /** `dashStation`'s shift: the wheel moves with the dash. */ shift?: number },
): CarPlayScreenSpec | undefined {
  if (profile !== 'suv') return undefined
  const [ex, ey, ez] = [opts.eye[0] / M, opts.eye[1] / M, opts.eye[2] / M]
  const leanRad = (22 * Math.PI) / 180
  const cosL = Math.cos(leanRad), sinL = Math.sin(leanRad)
  const wx = ex + 0.46 + (opts.shift ?? 0), wy = ey - 0.272
  const offA = 0.029 // 3 mm proud of cabin.mjs hub front face (`a = 0.026 m`)
  const cxM = wx - cosL * offA
  const cyM = wy + sinL * offA
  const czM = ez
  const radM = 0.028 // 5.6 cm diameter steering-wheel metallic roundel
  const f = FRONTS[(opts.front ?? 0) & 3] ?? FRONTS[0]
  const r: readonly [number, number, number] = [-f[2], 0, f[0]]
  return {
    profile,
    center: [cxM * M, cyM * M, czM * M],
    hu: [r[0] * radM * M, 0, r[2] * radM * M],
    hv: [f[0] * sinL * radM * M, cosL * radM * M, f[2] * sinL * radM * M],
    normal: [-f[0] * cosL, sinL, -f[2] * cosL],
    widthM: radM * 2,
    heightM: radM * 2,
    pixels: HUB_BADGE_PIXELS,
  }
}

/** Paints the crisp circular Ref-1 Richter metallic roundel onto a transparent canvas for the steering-wheel hub. */
function paintRichterHubBadge(
  ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D,
  w: number,
  h: number,
): void {
  ctx.save()
  ctx.clearRect(0, 0, w, h)
  const cx = w * 0.5, cy = h * 0.5, R = Math.min(w, h) * 0.48
  ctx.beginPath()
  ctx.arc(cx, cy, R, 0, Math.PI * 2)
  ctx.clip()

  const bg = ctx.createLinearGradient(cx - R, cy - R, cx + R, cy + R)
  bg.addColorStop(0, '#323844')
  bg.addColorStop(0.45, '#191d24')
  bg.addColorStop(0.72, '#2a303b')
  bg.addColorStop(1, '#14171d')
  ctx.fillStyle = bg
  ctx.fillRect(0, 0, w, h)

  const ringGrad = ctx.createLinearGradient(cx - R, cy - R, cx + R, cy + R)
  ringGrad.addColorStop(0, '#eef2f6')
  ringGrad.addColorStop(0.28, '#8d96a3')
  ringGrad.addColorStop(0.55, '#f4f7fb')
  ringGrad.addColorStop(0.82, '#7d8694')
  ringGrad.addColorStop(1, '#e2e8f0')

  ctx.strokeStyle = '#0d1015'
  ctx.lineWidth = R * 0.04
  ctx.beginPath(); ctx.arc(cx, cy, R * 0.98, 0, Math.PI * 2); ctx.stroke()

  ctx.strokeStyle = ringGrad
  ctx.lineWidth = R * 0.055
  ctx.beginPath(); ctx.arc(cx, cy, R * 0.945, 0, Math.PI * 2); ctx.stroke()

  ctx.lineWidth = R * 0.036
  ctx.beginPath(); ctx.arc(cx, cy, R * 0.84, 0, Math.PI * 2); ctx.stroke()

  ctx.save()
  ctx.beginPath()
  ctx.arc(cx, cy, R * 0.725, -Math.PI * 0.76, Math.PI * 0.76, false)
  ctx.arc(cx - R * 0.155, cy, R * 0.618, Math.PI * 0.68, -Math.PI * 0.68, true)
  ctx.closePath()
  const blueGrad = ctx.createLinearGradient(cx - R * 0.4, cy - R * 0.6, cx + R * 0.7, cy + R * 0.5)
  blueGrad.addColorStop(0, '#1e429f')
  blueGrad.addColorStop(0.45, '#3b82f6')
  blueGrad.addColorStop(0.75, '#1d4ed8')
  blueGrad.addColorStop(1, '#60a5fa')
  ctx.fillStyle = blueGrad
  ctx.fill()
  ctx.strokeStyle = 'rgba(8, 12, 20, 0.75)'
  ctx.lineWidth = R * 0.018
  ctx.stroke()
  ctx.restore()

  ctx.beginPath()
  ctx.arc(cx, cy, R * 0.328, 0, Math.PI * 2)
  ctx.fillStyle = '#0b0c10'
  ctx.fill()

  const redGrad = ctx.createLinearGradient(cx - R * 0.31, cy - R * 0.31, cx + R * 0.31, cy + R * 0.31)
  redGrad.addColorStop(0, '#991b1b')
  redGrad.addColorStop(0.32, '#ef4444')
  redGrad.addColorStop(0.50, '#7f1d1d')
  redGrad.addColorStop(0.72, '#dc2626')
  redGrad.addColorStop(1, '#991b1b')
  ctx.beginPath()
  ctx.arc(cx, cy, R * 0.31, 0, Math.PI * 2)
  ctx.fillStyle = redGrad
  ctx.fill()

  ctx.restore()
}

/** Paints crisp BMW-style digital instrument gauges for the Richter K3 cockpit cluster (#262). */
function paintRichterCluster(
  ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D,
  w: number,
  h: number,
  state: CarPlayPaintState,
): void {
  ctx.save()
  ctx.clearRect(0, 0, w, h)
  roundRectPath(ctx, 0, 0, w, h, 14)
  ctx.clip()

  ctx.fillStyle = '#17181c'
  ctx.fillRect(0, 0, w, h)

  const cy = h * 0.54
  const r = h * 0.37
  const drawDial = (cx: number, frac: number, valStr: string, unit: string, accent: string, cwSweep: boolean) => {
    // Outer track arc
    const aStart = Math.PI * 0.78
    const aSpan = Math.PI * 1.44
    ctx.lineWidth = 10
    ctx.lineCap = 'round'
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.22)'
    ctx.beginPath()
    ctx.arc(cx, cy, r, aStart, aStart + aSpan)
    ctx.stroke()

    // Active neon arc
    const endA = cwSweep ? aStart + aSpan * clamp01(frac) : aStart + aSpan
    const begA = cwSweep ? aStart : aStart + aSpan * (1 - clamp01(frac))
    ctx.strokeStyle = accent
    ctx.beginPath()
    ctx.arc(cx, cy, r, begA, endA)
    ctx.stroke()

    // Subtle tick marks
    for (let i = 0; i <= 8; i++) {
      const a = aStart + (aSpan * i) / 8
      const rIn = r - 12, rOut = r - 5
      ctx.strokeStyle = i >= 7 ? '#d47245' : 'rgba(242, 236, 225, 0.75)'
      ctx.lineWidth = 2.5
      ctx.beginPath()
      ctx.moveTo(cx + Math.cos(a) * rIn, cy + Math.sin(a) * rIn)
      ctx.lineTo(cx + Math.cos(a) * rOut, cy + Math.sin(a) * rOut)
      ctx.stroke()
    }

    // Center digital readout
    ctx.fillStyle = '#f2ece1'
    ctx.font = `800 40px ${FONT_UI}`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(valStr, cx, cy - 4)
    ctx.fillStyle = '#b4a698'
    ctx.font = `700 15px ${FONT_UI}`
    ctx.fillText(unit, cx, cy + 28)
  }
  const clamp01 = (v: number) => Math.max(0, Math.min(1, v))

  const speedFrac = clamp01(state.kmh / 200)
  drawDial(w * 0.23, speedFrac, String(Math.round(state.kmh)), 'KM/H', '#5eead4', true)
  const parked = state.gearLabel === 'P' || state.gearLabel === 'N'
  const tachFrac = parked ? (state.isEv ? 0 : 0.09) : clamp01(state.rpm)
  const rpmNum = parked ? '0.8' : (0.8 + tachFrac * 6.7).toFixed(1)
  drawDial(w * 0.77, tachFrac, state.isEv ? `${Math.round(tachFrac * 100)}%` : rpmNum, state.isEv ? 'PWR' : 'x1000', tachFrac > 0.78 ? '#e69775' : (state.isEv ? '#5eead4' : '#dcb382'), true)

  // Center gear + heading badge between twin dials (lifted cleanly above the steering-wheel hub!).
  const midX = w * 0.5
  const gc = gearColors(state.gearLabel)
  ctx.fillStyle = gc.bg
  roundRectPath(ctx, midX - 24, h * 0.13, 48, 34, 9)
  ctx.fill()
  ctx.fillStyle = gc.fg
  ctx.font = `800 23px ${FONT_UI}`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText(state.gearLabel, midX, h * 0.13 + 17.5)

  ctx.fillStyle = '#c7baab'
  ctx.font = `700 17px ${FONT_UI}`
  ctx.fillText(compassOf(state.headingDeg), midX, h * 0.44)
  ctx.fillStyle = '#5eead4'
  ctx.font = `700 15px ${FONT_UI}`
  ctx.fillText(state.isEv ? '94% · 412 KM' : 'AWD · AUTO', midX, h * 0.61)

  ctx.strokeStyle = 'rgba(148, 163, 184, 0.25)'
  ctx.lineWidth = 2
  roundRectPath(ctx, 1, 1, w - 2, h - 2, 13)
  ctx.stroke()
  ctx.restore()
}

/** Rotates vector `(vx, vy, vz)` by unit quaternion `q = [x, y, z, w]` into `out` with zero allocations. */
function rotateInto(q: readonly [number, number, number, number], vx: number, vy: number, vz: number, out: [number, number, number]): void {
  const qx = q[0], qy = q[1], qz = q[2], qw = q[3]
  const tx = 2 * (qy * vz - qz * vy)
  const ty = 2 * (qz * vx - qx * vz)
  const tz = 2 * (qx * vy - qy * vx)
  out[0] = vx + qw * tx + (qy * tz - qz * ty)
  out[1] = vy + qw * ty + (qz * tx - qx * tz)
  out[2] = vz + qw * tz + (qx * ty - qy * tx)
}

/**
 * Transforms a local-space `CarPlayScreenSpec` into world cells using `part0` (`alive.look(thing).parts[0]`).
 * Since `part0.pos = body.pos + rot(part0.low - (b.low - thing.low) - b.com)`, adding `rot(center - part0.low)`
 * matches `living.ts`'s `placeOf()` identically without needing private body COM offsets, and allocates nothing.
 */
export function transformCarPlayScreenWorld(
  spec: CarPlayScreenSpec,
  part0: { pos: readonly [number, number, number]; rot: readonly [number, number, number, number]; low: readonly [number, number, number] },
  outAt: [number, number, number],
  outHu: [number, number, number],
  outHv: [number, number, number],
): void {
  const lx = spec.center[0] - part0.low[0]
  const ly = spec.center[1] - part0.low[1]
  const lz = spec.center[2] - part0.low[2]
  rotateInto(part0.rot, lx, ly, lz, outAt)
  outAt[0] += part0.pos[0]
  outAt[1] += part0.pos[1]
  outAt[2] += part0.pos[2]
  rotateInto(part0.rot, spec.hu[0], spec.hu[1], spec.hu[2], outHu)
  rotateInto(part0.rot, spec.hv[0], spec.hv[1], spec.hv[2], outHv)
}

// ── 2D Canvas Drawing Helpers (Apple CarPlay Dashboard Chrome) ──

const FONT_UI = '-apple-system, BlinkMacSystemFont, "SF Pro Display", "Helvetica Neue", Arial, sans-serif'
const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'] as const

function roundRectPath(ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rad = Math.min(r, w * 0.5, h * 0.5)
  ctx.beginPath()
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(x, y, w, h, rad)
  } else {
    ctx.moveTo(x + rad, y)
    ctx.arcTo(x + w, y, x + w, y + h, rad)
    ctx.arcTo(x + w, y + h, x, y + h, rad)
    ctx.arcTo(x, y + h, x, y, rad)
    ctx.arcTo(x, y, x + w, y, rad)
    ctx.closePath()
  }
}

function fitText(ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D, raw: string, maxW: number): string {
  if (!raw) return ''
  if (ctx.measureText(raw).width <= maxW) return raw
  let end = raw.length
  while (end > 1 && ctx.measureText(`${raw.slice(0, end)}…`).width > maxW) end--
  return `${raw.slice(0, end)}…`
}

function formatClock(hour: number): string {
  const norm = ((hour % 24) + 24) % 24
  let h = Math.floor(norm)
  const m = Math.floor((norm - h) * 60)
  h = h % 12 || 12
  return `${h}:${m < 10 ? '0' : ''}${m}`
}

function compassOf(deg: number): string {
  const norm = ((deg % 360) + 360) % 360
  return COMPASS[Math.round(norm / 45) % 8]
}

function gearColors(label: string): { bg: string; fg: string } {
  if (label === 'R') return { bg: '#96442f', fg: '#f2ece1' }
  if (label === 'EV' || label === 'D') return { bg: '#5eead4', fg: '#172420' }
  return { bg: '#393637', fg: '#e1d6c9' }
}

function radioDisplayOf(radio: RadioState | null): {
  title: string
  subtitle: string
  badge: string
  accent: string
  playing: boolean
  active: boolean
} {
  if (!radio || !radio.active) {
    return {
      title: 'Radio Off',
      subtitle: 'Press N to tune FM',
      badge: 'FM RADIO',
      accent: '#b8aea2',
      playing: false,
      active: false,
    }
  }
  const prov = radio.provider
  const station = radio.station
  const playlist = radio.playlist
  const track = radio.track
  const badge = prov === 'youtube' ? 'YOUTUBE'
    : prov === 'spotify' ? 'SPOTIFY'
      : prov === 'apple' ? 'APPLE'
        : station.freq ? `FM ${station.freq}` : 'AI RADIO'
  const title = track?.title?.trim() || playlist?.name || station.name || 'Bay Drive FM'
  const subtitle = track?.artist?.trim()
    || playlist?.subtitle
    || station.subtitle
    || (prov === 'fm' && station.freq ? `${station.name}` : 'Live Stream')
  return {
    title,
    subtitle,
    badge,
    accent: '#d47245',
    playing: radio.playing,
    active: true,
  }
}

/** The live map card inside `(mx, my, mw, mh)`: its place left clear for the minimap's kept frame, aspect-cropped, with the 2D overlay drawn over it. Returns the frame to lay under the paint, or null where there is no map yet (a radar stands in). */
function drawLiveMapCard(
  ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D,
  mx: number,
  my: number,
  mw: number,
  mh: number,
  r: number,
  state: CarPlayPaintState,
  compact: boolean,
): Under | null {
  let blitted = false
  let under: Under | null = null
  ctx.save()
  roundRectPath(ctx, mx, my, mw, mh, r)
  ctx.clip()

  // Base slate-marine fill (matches GTA VI dark minimap palette).
  ctx.fillStyle = '#142530'
  ctx.fillRect(mx, my, mw, mh)

  const src = state.mapKept
  if (state.mapReady && src && src.w > 1 && src.h > 1) {
    const sw = src.w, sh = src.h
    const srcAspect = sw / sh, dstAspect = mw / mh
    let cx = 0, cy = 0, cw = sw, ch = sh
    if (srcAspect > dstAspect) {
      cw = sh * dstAspect
      cx = (sw - cw) * 0.5
    } else {
      ch = sw / dstAspect
      // Bias slightly downward so the player chevron in the lower third stays framed.
      cy = (sh - ch) * 0.65
    }
    // The map is the GPU's: its place is left clear (inside the card's rounded clip) and the screen lays it under the
    // paint there (screens.ts `Under`). Drawn with the pen it was read back from the GPU, or crossed renderers (#942).
    ctx.clearRect(mx, my, mw, mh)
    const m = ctx.getTransform()
    under = { view: src.view, rect: [m.a * mx + m.e, m.d * my + m.f, m.a * mw, m.d * mh], crop: [cx / sw, cy / sh, cw / sw, ch / sh] }
    blitted = true

    const ov = state.mapOverlayCanvas
    if (blitted && ov && ov.width > 1 && ov.height > 1) {
      // Map GPU crop normalized coordinates into mmOv's inner area (mmOv extends `pad` px past mmGpu on every edge).
      const cssW = 244, pad = 8
      const padPxX = (pad / (cssW + pad * 2)) * ov.width
      const padPxY = padPxX
      const innerW = Math.max(1, ov.width - padPxX * 2)
      const innerH = Math.max(1, ov.height - padPxY * 2)
      const ox = padPxX + (cx / sw) * innerW
      const oy = padPxY + (cy / sh) * innerH
      const ow = (cw / sw) * innerW
      const oh = (ch / sh) * innerH
      try {
        ctx.drawImage(ov, ox, oy, ow, oh, mx, my, mw, mh)
      } catch { /* ignore overlay read error */ }
    }
  }

  if (!blitted) {
    // Crisp dark radar fallback while map tiles load (or if map data unavailable).
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.13)'
    ctx.lineWidth = 1
    const step = 28
    for (let x = mx + step; x < mx + mw; x += step) {
      ctx.beginPath(); ctx.moveTo(x, my); ctx.lineTo(x, my + mh); ctx.stroke()
    }
    for (let y = my + step; y < my + mh; y += step) {
      ctx.beginPath(); ctx.moveTo(mx, y); ctx.lineTo(mx + mw, y); ctx.stroke()
    }
    // Centered navigation arrow.
    const px = mx + mw * 0.5, py = my + mh * 0.64
    ctx.fillStyle = '#5eead4'
    ctx.beginPath(); ctx.arc(px, py, 12, 0, Math.PI * 2); ctx.fill()
    ctx.fillStyle = '#172420'
    ctx.beginPath()
    ctx.moveTo(px, py - 6.5)
    ctx.lineTo(px + 5.5, py + 5.5)
    ctx.lineTo(px, py + 2.5)
    ctx.lineTo(px - 5.5, py + 5.5)
    ctx.closePath()
    ctx.fill()
  }

  // Turn-by-turn banner when navigating to a destination.
  if (state.destination && state.remainingM !== null) {
    const pad = 6
    const bh = compact ? 48 : 54
    const bx = mx + pad, by = my + pad, bw = mw - pad * 2
    const grad = ctx.createLinearGradient(bx, by, bx, by + bh)
    grad.addColorStop(0, '#285e55')
    grad.addColorStop(1, '#214842')
    ctx.fillStyle = grad
    roundRectPath(ctx, bx, by, bw, bh, 9)
    ctx.fill()
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.26)'
    ctx.lineWidth = 1.2
    ctx.stroke()

    // Crisp white directional arrow glyph on left.
    const ax = bx + (compact ? 19 : 21), ay = by + bh * 0.5
    ctx.fillStyle = '#f2ece1'
    ctx.beginPath()
    ctx.moveTo(ax, ay - 10)
    ctx.lineTo(ax + 8, ay - 1)
    ctx.lineTo(ax + 3, ay - 1)
    ctx.lineTo(ax + 3, ay + 10)
    ctx.lineTo(ax - 3, ay + 10)
    ctx.lineTo(ax - 3, ay - 1)
    ctx.lineTo(ax - 8, ay - 1)
    ctx.closePath()
    ctx.fill()

    const distStr = formatDistance(state.remainingM)
    const speedMs = Math.max(9, state.kmh / 3.6)
    const etaMin = Math.max(1, Math.round(state.remainingM / speedMs / 60))
    const etaStr = state.remainingM < 90 ? 'NOW' : `${etaMin}m`

    // ETA pill on right edge of banner.
    ctx.font = `800 17px ${FONT_UI}`
    const etaW = Math.max(46, ctx.measureText(etaStr).width + 16)
    const ex = bx + bw - etaW - 6, ey = by + (bh - 30) * 0.5
    ctx.fillStyle = 'rgba(4, 24, 12, 0.45)'
    roundRectPath(ctx, ex, ey, etaW, 30, 7)
    ctx.fill()
    ctx.fillStyle = '#d0efeb'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(etaStr, ex + etaW * 0.5, ey + 15.5)

    // Distance & street/destination name.
    const tx = bx + (compact ? 36 : 40)
    const maxTextW = Math.max(40, ex - tx - 8)
    ctx.textAlign = 'left'
    ctx.textBaseline = 'alphabetic'
    ctx.fillStyle = '#f2ece1'
    ctx.font = `800 22px ${FONT_UI}`
    ctx.fillText(fitText(ctx, distStr, maxTextW), tx, by + (compact ? 23 : 25))

    ctx.fillStyle = '#f2ece1'
    ctx.font = `700 17px ${FONT_UI}`
    const label = state.nextStreet || state.destination.name
    ctx.fillText(fitText(ctx, label, maxTextW), tx, by + (compact ? 43 : 46))
  } else {
    // Bold high-contrast bottom-left heading + neighborhood glass pill when cruising without a route.
    const distName = state.district && state.district.length <= 10 ? state.district : 'SF Bay'
    const pillText = `${compassOf(state.headingDeg)} · ${distName}`
    ctx.font = `800 ${compact ? 23 : 20}px ${FONT_UI}`
    const pw = Math.min(mw - 14, ctx.measureText(pillText).width + (compact ? 26 : 24))
    const ph = compact ? 40 : 36
    const px = mx + 7, py = my + mh - ph - 7
    ctx.fillStyle = 'rgba(9, 13, 20, 0.88)'
    roundRectPath(ctx, px, py, pw, ph, 9)
    ctx.fill()
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)'
    ctx.lineWidth = 1.4
    ctx.stroke()
    ctx.fillStyle = '#f2ece1'
    ctx.textAlign = 'left'
    ctx.textBaseline = 'middle'
    ctx.fillText(fitText(ctx, pillText, pw - 18), px + 11, py + ph * 0.5 + 0.5)
  }

  ctx.restore()

  // Crisp card rim.
  roundRectPath(ctx, mx + 0.5, my + 0.5, mw - 1, mh - 1, r)
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.13)'
  ctx.lineWidth = 1
  ctx.stroke()

  return under
}

function drawEqualizer(
  ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  bars: number,
  playing: boolean,
  time: number,
  reducedMotion: boolean,
): void {
  const gap = 3
  const bw = Math.max(3, (w - gap * (bars - 1)) / bars)
  ctx.fillStyle = 'rgba(255, 255, 255, 0.92)'
  for (let i = 0; i < bars; i++) {
    let frac: number
    if (!playing) {
      frac = 0.22 + (i % 2) * 0.08
    } else if (reducedMotion) {
      frac = 0.35 + ((i * 37) % 5) * 0.13
    } else {
      const wave = 0.5 + 0.5 * Math.sin(time * (4.4 + i * 0.85) + i * 1.4)
      const wave2 = 0.5 + 0.5 * Math.cos(time * (2.6 + i * 0.5) - i * 0.9)
      frac = 0.22 + 0.74 * (wave * 0.65 + wave2 * 0.35)
    }
    const bh = Math.max(4, h * frac)
    const bx = x + i * (bw + gap)
    const by = y + h - bh
    roundRectPath(ctx, bx, by, bw, bh, bw * 0.5)
    ctx.fill()
  }
}

function drawSignalBars(ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D, x: number, y: number): void {
  const heights = [4, 6.5, 9, 11.5]
  for (let i = 0; i < heights.length; i++) {
    ctx.fillStyle = i < 3 ? 'rgba(248, 250, 252, 0.88)' : 'rgba(248, 250, 252, 0.32)'
    roundRectPath(ctx, x + i * 4.5, y + (11.5 - heights[i]), 3, heights[i], 1)
    ctx.fill()
  }
}

/** Paints the complete Apple CarPlay split-screen dashboard onto `ctx`. Returns whether the live map is on it (`mapBlitted`) and, where it is, the map's frame for the screen to lay under the paint (`under`). */
export function paintCarPlay(
  ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D,
  w: number,
  h: number,
  state: CarPlayPaintState,
): { mapBlitted: boolean; under: Under | null } {
  const lh = state.profile === 'saloon' ? 300 : 240
  // The SUV layout keeps square logical pixels on a wider anchored canvas: the live map takes the extra width.
  const lw = state.profile === 'saloon' ? 512 : Math.max(512, Math.round((lh * w) / h))
  const sx = w / lw, sy = h / lh
  const outerR = (state.profile === 'saloon' ? 16 : 12) * Math.min(sx, sy)
  const media = radioDisplayOf(state.radio)

  ctx.save()
  ctx.clearRect(0, 0, w, h)
  roundRectPath(ctx, 0, 0, w, h, outerR)
  ctx.clip()

  ctx.save()
  ctx.scale(sx, sy)

  // Warm charcoal with a subtle terracotta wash behind the media card.
  ctx.fillStyle = '#17181c'
  ctx.fillRect(0, 0, lw, lh)
  const glow = ctx.createRadialGradient(lw * 0.86, lh * 0.14, 12, lw * 0.86, lh * 0.14, lw * 0.55)
  glow.addColorStop(0, media.active ? `${media.accent}28` : 'rgba(212, 114, 69, 0.06)')
  glow.addColorStop(1, 'rgba(23, 24, 28, 0)')
  ctx.fillStyle = glow
  ctx.fillRect(0, 0, lw, lh)

  let mapBlitted = false
  let under: Under | null = null

  if (state.profile === 'saloon') {
    // ── SALOON LAYOUT (logical 512 × 300 @ 1024×600): Left CarPlay Dock + Split-Screen Live Map + Radio & Status ──
    const dockX = 6, dockY = 6, dockW = 82, dockH = lh - 12
    ctx.fillStyle = '#212329'
    roundRectPath(ctx, dockX, dockY, dockW, dockH, 12)
    ctx.fill()
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)'
    ctx.lineWidth = 1.2
    ctx.stroke()

    const dcx = dockX + dockW * 0.5

    // Crisp clock at top of dock (no micro 4 px bars that smear on angled projections).
    ctx.fillStyle = '#f2ece1'
    ctx.font = `800 22px ${FONT_UI}`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(formatClock(state.hour), dcx, 28)

    // Divider line.
    ctx.fillStyle = 'rgba(255, 255, 255, 0.12)'
    ctx.fillRect(dockX + 12, 48, dockW - 24, 1.4)

    // Bold live speed readout + unit + gear pill.
    ctx.fillStyle = '#f2ece1'
    ctx.font = `800 38px ${FONT_UI}`
    ctx.fillText(String(Math.max(0, Math.round(state.kmh))), dcx, 78)
    ctx.fillStyle = '#e1d6c9'
    ctx.font = `800 17px ${FONT_UI}`
    ctx.fillText('KM/H', dcx, 108)

    const gc = gearColors(state.gearLabel)
    ctx.fillStyle = gc.bg
    roundRectPath(ctx, dcx - 24, 123, 48, 30, 8)
    ctx.fill()
    ctx.fillStyle = gc.fg
    ctx.font = `800 22px ${FONT_UI}`
    ctx.fillText(state.gearLabel, dcx, 139)

    // Divider line.
    ctx.fillStyle = 'rgba(255, 255, 255, 0.12)'
    ctx.fillRect(dockX + 12, 163, dockW - 24, 1.4)

    // Minimal CarPlay App Icons: Nav Pin, Radio Wave, Home Grid.
    ctx.fillStyle = '#285e55'
    roundRectPath(ctx, dcx - 17, 174, 34, 34, 8)
    ctx.fill()
    ctx.fillStyle = '#f2ece1'
    ctx.beginPath()
    ctx.moveTo(dcx, 181)
    ctx.lineTo(dcx + 8, 199)
    ctx.lineTo(dcx, 195)
    ctx.lineTo(dcx - 8, 199)
    ctx.closePath()
    ctx.fill()

    ctx.fillStyle = media.active ? media.accent : '#393637'
    roundRectPath(ctx, dcx - 17, 215, 34, 34, 8)
    ctx.fill()
    ctx.strokeStyle = media.active ? '#211915' : '#f2ece1'
    ctx.lineWidth = 2.4
    ctx.lineCap = 'round'
    ctx.beginPath()
    ctx.arc(dcx, 232, 3.2, 0, Math.PI * 2)
    ctx.stroke()
    ctx.beginPath()
    ctx.arc(dcx, 232, 8.2, -Math.PI * 0.75, -Math.PI * 0.25)
    ctx.stroke()
    ctx.beginPath()
    ctx.arc(dcx, 232, 8.2, Math.PI * 0.25, Math.PI * 0.75)
    ctx.stroke()

    ctx.fillStyle = 'rgba(242, 236, 225, 0.85)'
    for (let r = 0; r < 2; r++) {
      for (let c = 0; c < 4; c++) {
        roundRectPath(ctx, dcx - 14 + c * 7.8, 261 + r * 7.8, 5.2, 5.2, 1.5)
        ctx.fill()
      }
    }

    // ── Primary Split-Screen Live Map Card ──
    under = drawLiveMapCard(ctx, 94, 6, 224, lh - 12, 12, state, false)
    mapBlitted = !!under

    // ── Right Split-Screen Radio Now-Playing Card ──
    const rx = 324, ry = 6, rw = lw - rx - 6, rh = 212
    const rGrad = ctx.createLinearGradient(rx, ry, rx, ry + rh)
    rGrad.addColorStop(0, '#282427')
    rGrad.addColorStop(1, '#1b1b20')
    ctx.fillStyle = rGrad
    roundRectPath(ctx, rx, ry, rw, rh, 12)
    ctx.fill()
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)'
    ctx.lineWidth = 1.2
    ctx.stroke()

    ctx.fillStyle = media.accent
    ctx.beginPath()
    ctx.arc(rx + 16, ry + 20, 5.5, 0, Math.PI * 2)
    ctx.fill()

    ctx.fillStyle = '#f2ece1'
    ctx.font = `800 18px ${FONT_UI}`
    ctx.textAlign = 'left'
    ctx.textBaseline = 'middle'
    const shortBadge = media.badge.replace('FM RADIO', 'FM').replace('AI RADIO', 'RADIO')
    ctx.fillText(fitText(ctx, shortBadge, rw - 38), rx + 27, ry + 21)

    const ax = rx + 12, ay = ry + 40, aw = rw - 24, ah = 58
    const artGrad = ctx.createLinearGradient(ax, ay, ax + aw, ay + ah)
    artGrad.addColorStop(0, media.accent)
    artGrad.addColorStop(1, '#28262c')
    ctx.fillStyle = artGrad
    roundRectPath(ctx, ax, ay, aw, ah, 10)
    ctx.fill()
    ctx.fillStyle = 'rgba(9, 13, 20, 0.28)'
    roundRectPath(ctx, ax, ay, aw, ah, 10)
    ctx.fill()
    drawEqualizer(ctx, ax + 20, ay + 12, aw - 40, ah - 24, 6, media.playing, state.time, state.reducedMotion)

    ctx.textAlign = 'left'
    ctx.textBaseline = 'alphabetic'
    ctx.fillStyle = '#f2ece1'
    ctx.font = `800 24px ${FONT_UI}`
    ctx.fillText(fitText(ctx, media.title, rw - 24), rx + 12, ry + 128)

    ctx.fillStyle = '#c7baab'
    ctx.font = `700 18px ${FONT_UI}`
    const shortSub = media.subtitle.replace('Press N to tune FM', 'Press N · FM')
    ctx.fillText(fitText(ctx, shortSub, rw - 24), rx + 12, ry + 153)

    const cy = ry + 184, cx = rx + rw * 0.5
    ctx.fillStyle = 'rgba(255, 255, 255, 0.96)'
    ctx.beginPath(); ctx.arc(cx, cy, 15, 0, Math.PI * 2); ctx.fill()
    ctx.fillStyle = '#17181c'
    if (media.playing) {
      ctx.fillRect(cx - 4.5, cy - 6, 3.2, 12)
      ctx.fillRect(cx + 1.4, cy - 6, 3.2, 12)
    } else {
      ctx.beginPath()
      ctx.moveTo(cx - 4, cy - 6.5)
      ctx.lineTo(cx + 6.5, cy)
      ctx.lineTo(cx - 4, cy + 6.5)
      ctx.closePath()
      ctx.fill()
    }
    ctx.fillStyle = 'rgba(226, 232, 240, 0.90)'
    ctx.beginPath()
    ctx.moveTo(cx - 42, cy); ctx.lineTo(cx - 31, cy - 6); ctx.lineTo(cx - 31, cy + 6); ctx.closePath(); ctx.fill()
    ctx.fillRect(cx - 45, cy - 6, 2.5, 12)
    ctx.beginPath()
    ctx.moveTo(cx + 42, cy); ctx.lineTo(cx + 31, cy - 6); ctx.lineTo(cx + 31, cy + 6); ctx.closePath(); ctx.fill()
    ctx.fillRect(cx + 42.5, cy - 6, 2.5, 12)

    // ── Bottom-Right Driving / Route Quick Card ──
    const qy = ry + rh + 6, qh = lh - qy - 6
    ctx.fillStyle = '#212329'
    roundRectPath(ctx, rx, qy, rw, qh, 12)
    ctx.fill()
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)'
    ctx.lineWidth = 1.2
    ctx.stroke()

    if (state.destination && state.remainingM !== null && state.totalM && state.totalM > 0) {
      const pct = Math.max(0, Math.min(1, 1 - state.remainingM / state.totalM))
      ctx.fillStyle = '#c7baab'
      ctx.font = `800 17px ${FONT_UI}`
      ctx.textAlign = 'left'
      ctx.textBaseline = 'alphabetic'
      ctx.fillText('ROUTE', rx + 12, qy + 22)
      ctx.fillStyle = '#f2ece1'
      ctx.font = `800 19px ${FONT_UI}`
      ctx.fillText(fitText(ctx, state.destination.name, rw - 24), rx + 12, qy + 44)
      ctx.fillStyle = 'rgba(255, 255, 255, 0.16)'
      roundRectPath(ctx, rx + 12, qy + 53, rw - 24, 10, 5)
      ctx.fill()
      ctx.fillStyle = '#5eead4'
      roundRectPath(ctx, rx + 12, qy + 53, Math.max(10, (rw - 24) * pct), 10, 5)
      ctx.fill()
    } else {
      const modeTag = state.drifting ? 'DRIFT' : state.boosting ? 'BOOST' : state.surface === 'wet' ? 'WET' : state.isEv ? 'EV' : 'SPORT'
      const tagCol = state.drifting ? '#e69775' : state.boosting ? '#dcb382' : state.surface === 'wet' ? '#5eead4' : '#5eead4'
      ctx.fillStyle = '#f2ece1'
      ctx.font = `800 18px ${FONT_UI}`
      ctx.textAlign = 'left'
      ctx.textBaseline = 'alphabetic'
      ctx.fillText(state.isEv ? 'POWER' : 'RPM', rx + 12, qy + 25)

      ctx.fillStyle = tagCol
      ctx.font = `800 18px ${FONT_UI}`
      ctx.textAlign = 'right'
      ctx.fillText(modeTag, rx + rw - 12, qy + 25)

      const segs = 9, segGap = 4
      const barW = rw - 24, segW = (barW - segGap * (segs - 1)) / segs
      const lit = Math.max(1, Math.min(segs, Math.round(state.rpm * segs)))
      for (let i = 0; i < segs; i++) {
        ctx.fillStyle = i < lit ? (i >= 7 ? '#ad5039' : i >= 5 ? '#dcb382' : '#5eead4') : 'rgba(255, 255, 255, 0.16)'
        roundRectPath(ctx, rx + 12 + i * (segW + segGap), qy + 37, segW, 18, 4)
        ctx.fill()
      }
    }
  } else {
    // ── SUV WIDESCREEN LAYOUT (logical 512+ × 240 @ 1024×480 or wider): Bold Split (Live Map | Telemetry + Radio) ──
    const rx = lw - 214, rw = lw - rx - 6
    under = drawLiveMapCard(ctx, 6, 6, rx - 12, lh - 12, 11, state, true)
    mapBlitted = !!under

    // Top telemetry strip: Speed + Gear Pill + Bold SF Clock (no tiny signal bar clutter).
    ctx.fillStyle = '#212329'
    roundRectPath(ctx, rx, 6, rw, 68, 11)
    ctx.fill()
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)'
    ctx.lineWidth = 1.2
    ctx.stroke()

    ctx.fillStyle = '#f2ece1'
    ctx.font = `800 36px ${FONT_UI}`
    ctx.textAlign = 'left'
    ctx.textBaseline = 'middle'
    const spdStr = String(Math.max(0, Math.round(state.kmh)))
    ctx.fillText(spdStr, rx + 10, 39)
    const spdW = ctx.measureText(spdStr).width
    ctx.fillStyle = '#e1d6c9'
    ctx.font = `800 18px ${FONT_UI}`
    ctx.fillText('KM/H', rx + 14 + spdW, 43)

    const gc = gearColors(state.gearLabel)
    const gx = rx + rw - 110
    ctx.fillStyle = gc.bg
    roundRectPath(ctx, gx, 22, 38, 34, 8)
    ctx.fill()
    ctx.fillStyle = gc.fg
    ctx.font = `800 24px ${FONT_UI}`
    ctx.textAlign = 'center'
    ctx.fillText(state.gearLabel, gx + 19, 40)

    ctx.fillStyle = '#f2ece1'
    ctx.font = `800 24px ${FONT_UI}`
    ctx.textAlign = 'right'
    ctx.fillText(formatClock(state.hour), rx + rw - 8, 40)

    // Bottom Now-Playing Radio Card (clean bold hierarchy legible at ~210px screen width).
    const ry = 80, rh = lh - ry - 6
    const rGrad = ctx.createLinearGradient(rx, ry, rx, ry + rh)
    rGrad.addColorStop(0, '#282427')
    rGrad.addColorStop(1, '#1b1b20')
    ctx.fillStyle = rGrad
    roundRectPath(ctx, rx, ry, rw, rh, 11)
    ctx.fill()
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)'
    ctx.lineWidth = 1.2
    ctx.stroke()

    const ax = rx + 10, ay = ry + 14, aSize = 46
    const artGrad = ctx.createLinearGradient(ax, ay, ax + aSize, ay + aSize)
    artGrad.addColorStop(0, media.accent)
    artGrad.addColorStop(1, '#28262c')
    ctx.fillStyle = artGrad
    roundRectPath(ctx, ax, ay, aSize, aSize, 9)
    ctx.fill()
    ctx.fillStyle = 'rgba(9, 13, 20, 0.28)'
    roundRectPath(ctx, ax, ay, aSize, aSize, 9)
    ctx.fill()
    drawEqualizer(ctx, ax + 7, ay + 9, aSize - 14, aSize - 18, 4, media.playing, state.time, state.reducedMotion)

    const tx = ax + aSize + 10
    const maxW = rx + rw - tx - 10
    ctx.fillStyle = media.accent
    ctx.beginPath()
    ctx.arc(tx + 5, ry + 26, 5, 0, Math.PI * 2)
    ctx.fill()

    ctx.textAlign = 'left'
    ctx.textBaseline = 'alphabetic'
    ctx.fillStyle = '#f2ece1'
    ctx.font = `800 21px ${FONT_UI}`
    const shortBadge = media.badge.replace('FM RADIO', 'FM').replace('AI RADIO', 'RADIO')
    ctx.fillText(fitText(ctx, shortBadge, maxW - 16), tx + 15, ry + 32)

    ctx.fillStyle = '#f2ece1'
    ctx.font = `800 25px ${FONT_UI}`
    ctx.fillText(fitText(ctx, media.title, rw - 20), rx + 10, ry + 86)

    ctx.fillStyle = '#c7baab'
    ctx.font = `700 20px ${FONT_UI}`
    const shortSub = media.subtitle.replace('Press N to tune FM', 'Press N · FM')
    ctx.fillText(fitText(ctx, shortSub, rw - 20), rx + 10, ry + 111)

    const cy = ry + 135, cx = rx + rw * 0.5
    ctx.fillStyle = 'rgba(255, 255, 255, 0.96)'
    ctx.beginPath(); ctx.arc(cx, cy, 13, 0, Math.PI * 2); ctx.fill()
    ctx.fillStyle = '#17181c'
    if (media.playing) {
      ctx.fillRect(cx - 4, cy - 5, 2.8, 10)
      ctx.fillRect(cx + 1.2, cy - 5, 2.8, 10)
    } else {
      ctx.beginPath()
      ctx.moveTo(cx - 3.5, cy - 5.5); ctx.lineTo(cx + 5.5, cy); ctx.lineTo(cx - 3.5, cy + 5.5); ctx.closePath(); ctx.fill()
    }
    ctx.fillStyle = 'rgba(226, 232, 240, 0.90)'
    ctx.beginPath()
    ctx.moveTo(cx - 38, cy); ctx.lineTo(cx - 28, cy - 5.5); ctx.lineTo(cx - 28, cy + 5.5); ctx.closePath(); ctx.fill()
    ctx.beginPath()
    ctx.moveTo(cx + 38, cy); ctx.lineTo(cx + 28, cy - 5.5); ctx.lineTo(cx + 28, cy + 5.5); ctx.closePath(); ctx.fill()
  }

  ctx.restore()

  // Subtle outer hairline bezel rim.
  roundRectPath(ctx, 1, 1, w - 2, h - 2, outerR)
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.16)'
  ctx.lineWidth = 2
  ctx.stroke()

  ctx.restore()
  return { mapBlitted, under }
}

export interface CarPlayOptions {
  device: GPUDevice
  format: GPUTextureFormat
  living: Living
  minimap(): MapSystem | null
  radio(): RadioState | null
  hour(): number
  district?(): string
  /** Resolves the latest completed capture just before the dashboard draws. */
  cameraFeed?(id: string): CameraFeed | null
  /** Live gate: when false, CarPlay stays completely disabled and undocks `#minimap`. */
  enabled?(): boolean
}

type CameraPart = Pick<ReturnType<Living['look']>['parts'][number], 'pos' | 'rot' | 'low'>
const carPlayCameraId = (id: number, kind: 'dashcam' | 'backup') => `carplay:${id}:${kind}`

/** Exterior vehicle cameras in the rendered body's frame, including suspension pitch and roll. */
export function carPlayCameraView(kind: 'dashcam' | 'backup', vehicle: Pick<Thing, 'id' | 'size' | 'motor'>, part: CameraPart): CameraDescriptor {
  const front = FRONTS[vehicle.motor.front] ?? FRONTS[0]
  const rear = kind === 'backup', sign = rear ? -1 : 1
  const fx = front[0] * sign, fz = front[2] * sign
  const yawRightX = -fz, yawRightZ = fx
  const pitch = rear ? 0.26 : 0.04
  const cos = Math.cos(pitch), sin = Math.sin(pitch)
  const eye: [number, number, number] = [0, 0, 0], forward: [number, number, number] = [0, 0, 0]
  const right: [number, number, number] = [0, 0, 0], up: [number, number, number] = [0, 0, 0]
  const [width, height, length] = vehicle.size
  // Clear the vehicle's outer face by one cell. The backup camera is lower for seeing the curb.
  rotateInto(part.rot, width / 2 + fx * (width / 2 + 1) - part.low[0], height * (rear ? 0.48 : 0.83) - part.low[1], length / 2 + fz * (length / 2 + 1) - part.low[2], eye)
  eye[0] += part.pos[0]; eye[1] += part.pos[1]; eye[2] += part.pos[2]
  rotateInto(part.rot, fx * cos, -sin, fz * cos, forward)
  rotateInto(part.rot, yawRightX, 0, yawRightZ, right)
  rotateInto(part.rot, fx * sin, cos, fz * sin, up)
  return { id: carPlayCameraId(vehicle.id, kind), kind, scale: rear ? 0.5 : 0.4, intervalMs: 50, mirrorX: rear, view: { eye, forward, right, up, tanHalf: Math.tan((rear ? 35 : 27) * Math.PI / 180) } }
}

/**
 * Creates the live 3D CarPlay dashboard controller wired to `screens.ts`, `living.ts`, `minimap.ts`, and `radio.ts`.
 */
export async function createCarPlay(opts: CarPlayOptions): Promise<CarPlay> {
  const scr: Screens = await screensOf(opts.device, opts.format)
  const style = { ground: '#17181c', ink: '#f2ece1', glows: true, glow: 0.35, dim: 0.92 }
  const hubStyle = { ground: 'transparent', ink: '#f2ece1', glows: false, least: 0.34 }
  // A screen's texture size is fixed when it is added, so each (role, pixel size) gets its own screen: the stock
  // saloon, SUV and cluster sizes up front, and an anchored modular-cockpit size the first time one is driven.
  const pool = new Map<string, Screen>()
  const screenOf = (role: 'main' | 'cluster', pixels: readonly [number, number]): Screen => {
    const key = `${role}:${pixels[0]}x${pixels[1]}`
    let screen = pool.get(key)
    if (!screen) {
      // The main screen's picture has the map on it, drawn from the map's own WebGPU canvas and its accelerated
      // overlay: its paper is kept on the GPU, or every repaint reads both back while the page's thread waits (#942).
      screen = scr.add({ pixels: [pixels[0], pixels[1]], both: false, style })
      screen.hidden = true
      pool.set(key, screen)
    }
    return screen
  }
  /** Hide every screen of `role` except `keep`. */
  const hideRole = (role: 'main' | 'cluster', keep: Screen | null = null) => {
    for (const [key, screen] of pool) if (key.startsWith(`${role}:`) && screen !== keep) screen.hidden = true
  }
  screenOf('main', SALOON_PIXELS)
  screenOf('main', SUV_PIXELS)
  screenOf('cluster', CLUSTER_PIXELS)
  const hubBadgeScreen: Screen = scr.add({ pixels: [HUB_BADGE_PIXELS[0], HUB_BADGE_PIXELS[1]], both: false, style: hubStyle })
  hubBadgeScreen.hidden = true
  let hubBadgePainted = false

  const specCache = new WeakMap<Thing, { eyeKey: string; spec: CarPlayScreenSpec; clusterSpec?: CarPlayScreenSpec; hubBadgeSpec?: CarPlayScreenSpec }>()
  const reducedMotion = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : { matches: false }

  // Pre-allocated scratch vectors for zero-GC per-frame 3D transform updates.
  const curAt: [number, number, number] = [0, 0, 0]
  const curHu: [number, number, number] = [1, 0, 0]
  const curHv: [number, number, number] = [0, 1, 0]
  const clAt: [number, number, number] = [0, 0, 0]
  const clHu: [number, number, number] = [1, 0, 0]
  const clHv: [number, number, number] = [0, 1, 0]
  const hbAt: [number, number, number] = [0, 0, 0]
  const hbHu: [number, number, number] = [1, 0, 0]
  const hbHv: [number, number, number] = [0, 1, 0]

  let active = false
  let visible = false
  let docked = false
  let activePixels: readonly [number, number] | null = null
  let activeProfile: CarPlayProfile | null = null
  let vehicleName: string | null = null
  let paints = 0
  let mapBlitted = false
  let lastPaintMs = -1e9
  let lastSignature = ''
  let dashcamEnabled = false
  let cameraVehicle: { thing: Thing; part: CameraPart } | null = null
  let cameraScreen: Screen | null = null
  let reversing = false
  const displayCamera = (): 'backup' | 'dashcam' | null => reversing ? 'backup' : dashcamEnabled ? 'dashcam' : null

  const resolveSpecs = (thing: Thing, parts: ReturnType<Living['look']>['parts']): { spec: CarPlayScreenSpec; clusterSpec?: CarPlayScreenSpec; hubBadgeSpec?: CarPlayScreenSpec } | null => {
    const profile = detectCarPlayProfile(thing, parts)
    if (!profile) return null
    const eye = thing.eye ?? (thing.seats?.[0] ? [thing.seats[0][0], thing.seats[0][1] + 12, thing.seats[0][2]] as [number, number, number] : [thing.size[0] / 2, thing.size[1] * 0.72, thing.size[2] / 2] as [number, number, number])
    const eyeKey = `${profile}:${eye[0]},${eye[1]},${eye[2]}`
    const cached = specCache.get(thing)
    if (cached && cached.eyeKey === eyeKey) return cached
    const p0 = parts[0]
    // Its outside cells as kinds even while still base64: the dash's place (`dashStation`) is read from its glass, and
    // the spec is cached by the eye alone.
    const rawCells = thing.fine?.[0] ? kindsOf(thing.fine[0]) : null
    const outside = { low: p0.low, size: p0.size, per: p0.per, ...(rawCells ? { cells: rawCells } : {}) }
    // A modular cockpit's bake publishes where its display, cluster recess and hub are (`record.heroCockpit`).
    const cockpit = thing.hero?.cockpit
    const front = thing.motor.front
    const spec = computeCarPlayScreenLocal(profile, { eye, outside, front, ...(cockpit?.screen ? { anchor: cockpit.screen } : {}) })
    const clusterSpec = cockpit?.cluster
      ? cockpitQuadSpec(profile, cockpit.cluster, front, anchoredPixels(anchorAspect(cockpit.cluster), CLUSTER_PIXELS[1], 384, 800))
      : computeClusterLocal(profile, { eye, outside, front })
    const hubBadgeSpec = cockpit?.hub === null ? undefined
      : cockpit?.hub ? cockpitQuadSpec(profile, cockpit.hub, front, HUB_BADGE_PIXELS) : computeHubBadgeLocal(profile, { eye, front, shift: dashStation(eye, outside).shift })
    const next = { eyeKey, spec, clusterSpec, hubBadgeSpec }
    specCache.set(thing, next)
    return next
  }

  const syncDock = (want: boolean, mm: MapSystem | null) => {
    if (mm) mm.setCarPlayDocked(want)
    docked = want && !!mm
  }

  let manualEnabled = true
  const isEnabled = () => manualEnabled && (opts.enabled ? opts.enabled() : true)
  const disableAll = (mm: MapSystem | null) => {
    active = false
    visible = false
    activeProfile = null
    activePixels = null
    vehicleName = null
    cameraVehicle = null
    cameraScreen = null
    reversing = false
    hideRole('main')
    hideRole('cluster')
    hubBadgeScreen.hidden = true
    syncDock(false, mm)
  }

  return {
    get enabled() { return isEnabled() },
    get visible() { return visible },
    get docked() { return docked },
    setEnabled(enabled) {
      manualEnabled = Boolean(enabled)
      if (!isEnabled()) disableAll(opts.minimap())
    },
    dashcam(enabled) { dashcamEnabled = enabled },
    cameraViews() {
      if (!isEnabled()) return []
      const kind = displayCamera()
      if (!cameraVehicle || !kind) return []
      const [w, h] = activePixels ?? (activeProfile === 'suv' ? SUV_PIXELS : SALOON_PIXELS)
      return [{ ...carPlayCameraView(kind, cameraVehicle.thing, cameraVehicle.part), aspect: w / h }]
    },
    get state(): CarPlayStatus {
      return {
        active,
        visible,
        docked,
        profile: activeProfile,
        vehicleName,
        paints,
        mapBlitted,
        at: [curAt[0], curAt[1], curAt[2]],
        hu: [curHu[0], curHu[1], curHu[2]],
        hv: [curHv[0], curHv[1], curHv[2]],
        pixels: activePixels,
      }
    },
    frame(nowMs, timeSec, viewEye) {
      cameraVehicle = null
      cameraScreen = null
      reversing = false
      const riding = opts.living.riding
      const mm = opts.minimap()

      if (!isEnabled()) {
        if (active || visible || docked) disableAll(mm)
        return
      }

      if (!riding || !riding.alive || opts.living.carved(riding)) {
        disableAll(mm)
        return
      }

      const look = opts.living.look(riding)
      const resolved = resolveSpecs(riding, look.parts)
      if (!resolved) {
        active = false
        visible = false
        activeProfile = null
        activePixels = null
        vehicleName = null
        hideRole('main')
        hideRole('cluster')
        hubBadgeScreen.hidden = true
        syncDock(false, mm)
        return
      }
      const { spec, clusterSpec, hubBadgeSpec } = resolved

      const p0 = look.parts[0]
      transformCarPlayScreenWorld(spec, p0, curAt, curHu, curHv)

      active = true
      activeProfile = spec.profile
      activePixels = spec.pixels
      vehicleName = riding.name

      const inside = opts.living.inside
      const mapOpen = !!mm?.open
      // Automatic HUD handoff: hide corner #minimap while driving in first-person seat view (unless fullscreen map is open).
      syncDock(inside && !mapOpen, mm)

      // Always visible in seat view; also visible through cabin glass up close from exterior views.
      let show = inside
      if (!show && viewEye) {
        const dx = curAt[0] - viewEye[0], dy = curAt[1] - viewEye[1], dz = curAt[2] - viewEye[2]
        show = dx * dx + dy * dy + dz * dz <= EXTERIOR_MAX_DIST_CELLS * EXTERIOR_MAX_DIST_CELLS
      }
      visible = show && !mapOpen

      const targetScreen = screenOf('main', spec.pixels)
      hideRole('main', targetScreen)
      targetScreen.hidden = !visible
      if (visible) cameraScreen = targetScreen
      targetScreen.at[0] = curAt[0]; targetScreen.at[1] = curAt[1]; targetScreen.at[2] = curAt[2]
      targetScreen.hu[0] = curHu[0]; targetScreen.hu[1] = curHu[1]; targetScreen.hu[2] = curHu[2]
      targetScreen.hv[0] = curHv[0]; targetScreen.hv[1] = curHv[1]; targetScreen.hv[2] = curHv[2]

      const showCluster = Boolean(visible && inside && clusterSpec)
      const clusterScreen = clusterSpec ? screenOf('cluster', clusterSpec.pixels) : null
      hideRole('cluster', clusterScreen)
      if (clusterScreen) clusterScreen.hidden = !showCluster
      if (showCluster && clusterSpec && clusterScreen) {
        transformCarPlayScreenWorld(clusterSpec, p0, clAt, clHu, clHv)
        clusterScreen.at[0] = clAt[0]; clusterScreen.at[1] = clAt[1]; clusterScreen.at[2] = clAt[2]
        clusterScreen.hu[0] = clHu[0]; clusterScreen.hu[1] = clHu[1]; clusterScreen.hu[2] = clHu[2]
        clusterScreen.hv[0] = clHv[0]; clusterScreen.hv[1] = clHv[1]; clusterScreen.hv[2] = clHv[2]
      }
      const showHubBadge = Boolean(visible && inside && hubBadgeSpec)
      hubBadgeScreen.hidden = !showHubBadge
      if (showHubBadge && hubBadgeSpec) {
        transformCarPlayScreenWorld(hubBadgeSpec, p0, hbAt, hbHu, hbHv)
        hubBadgeScreen.at[0] = hbAt[0]; hubBadgeScreen.at[1] = hbAt[1]; hubBadgeScreen.at[2] = hbAt[2]
        hubBadgeScreen.hu[0] = hbHu[0]; hubBadgeScreen.hu[1] = hbHu[1]; hubBadgeScreen.hu[2] = hbHu[2]
        hubBadgeScreen.hv[0] = hbHv[0]; hubBadgeScreen.hv[1] = hbHv[1]; hubBadgeScreen.hv[2] = hbHv[2]
        if (!hubBadgePainted) {
          hubBadgeScreen.paint((pen, pw, ph) => paintRichterHubBadge(pen, pw, ph))
          hubBadgePainted = true
        }
      }

      if (!visible) return

      const tel = opts.living.telemetry
      const kmh = tel ? tel.kmh : 0
      const g = tel ? tel.gear : 0
      if (inside) {
        cameraVehicle = { thing: riding, part: p0 }
        reversing = g < 0
      }
      const isEv = spec.profile === 'saloon' || powertrainOf(riding) === 'electric'
      const gearLabel = g < 0 ? 'R' : g === 0 ? (kmh < 1 ? 'P' : 'N') : isEv ? 'EV' : 'D'
      const radioState = opts.radio()
      const dest = mm?.destination ?? null
      const route = mm?.route ?? null
      const prog = mm?.progress ?? null

      // Repaint immediately on discrete UI state changes (radio, gear, destination, profile, cabin view),
      // at ~20 Hz inside the cabin, or ~4 Hz when seen from the exterior chase camera.
      const sig = `${inside ? 1 : 0}|${spec.profile}|${spec.pixels[0]}x${spec.pixels[1]}|${gearLabel}|${dest?.name ?? ''}|${radioState?.provider ?? ''}:${radioState?.station?.id ?? ''}:${radioState?.track?.title ?? ''}:${radioState?.playing ? 1 : 0}`
      const paintIntervalMs = inside ? PAINT_INTERVAL_MS : EXTERIOR_PAINT_INTERVAL_MS
      if (sig === lastSignature && nowMs - lastPaintMs < paintIntervalMs) return
      lastSignature = sig
      lastPaintMs = nowMs

      const riderYaw = opts.living.rider?.yaw ?? 0
      const paintState: CarPlayPaintState = {
        profile: spec.profile,
        time: timeSec,
        hour: opts.hour(),
        kmh,
        gearLabel,
        isEv,
        rpm: tel?.rpm ?? 0.16,
        drifting: tel?.drifting ?? false,
        boosting: tel?.boosting ?? false,
        surface: tel?.surface ?? 'paved',
        headingDeg: (riderYaw * 180) / Math.PI,
        district: opts.district?.() ?? '',
        reducedMotion: reducedMotion.matches || document.documentElement.dataset.vxMotion === 'reduce',
        mapReady: !!mm?.ready,
        mapKept: mm?.kept ?? null,
        mapOverlayCanvas: mm?.overlayCanvas ?? null,
        destination: dest,
        remainingM: dest && route ? (prog ? prog.remainingM : route.totalM) : null,
        totalM: route?.totalM ?? null,
        nextStreet: prog?.nextStreet || dest?.name || '',
        radio: radioState,
      }

      targetScreen.paint((pen, pw, ph) => {
        const res = paintCarPlay(pen, pw, ph, paintState)
        mapBlitted = res.mapBlitted
        return res.under
      })
      if (showCluster && clusterScreen) {
        clusterScreen.paint((pen, pw, ph) => {
          paintRichterCluster(pen, pw, ph, paintState)
        })
      }
      paints++
    },
    prepareMips(encoder) {
      if (!isEnabled() || !visible) return false
      const kind = displayCamera()
      if (cameraScreen) cameraScreen.feed = kind && cameraVehicle ? opts.cameraFeed?.(carPlayCameraId(cameraVehicle.thing.id, kind)) ?? null : null
      return scr.prepareMips(encoder)
    },
    record(pass, to, view, time, day, dull = 0, faced = null, writeVel = false, temporal) {
      if (!isEnabled() || !visible) return
      scr.record(pass, to, view, time, day, dull, faced, writeVel, temporal)
    },
    draw(encoder, to, view, time, day, dull = 0, faced = null, velocityView = null, temporal) {
      if (!isEnabled() || !visible) return
      const kind = displayCamera()
      if (cameraScreen) cameraScreen.feed = kind && cameraVehicle ? opts.cameraFeed?.(carPlayCameraId(cameraVehicle.thing.id, kind)) ?? null : null
      scr.draw(encoder, to, view, time, day, dull, faced, velocityView, temporal)
    },
    destroy() {
      syncDock(false, opts.minimap())
      for (const screen of pool.values()) screen.destroy()
      pool.clear()
      hubBadgeScreen.destroy()
      active = false
      visible = false
      cameraScreen = null
      cameraVehicle = null
    },
  }
}
