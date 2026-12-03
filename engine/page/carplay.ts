// Live 3D CarPlay-style in-car infotainment system (#571): renders a crisp Apple CarPlay split-screen dashboard
// directly onto the driven vehicle's physical 3D display via screens.ts — blitting the live 3D minimap canvas +
// overlay, turn-by-turn GPS banner, live radio now-playing card with equalizer, speed/gear/clock dock, and
// automatically docking the bottom-left `#minimap` DOM widget whenever driving in first-person seat view.
import type { Target } from '../probe/gpu.ts'
import type { OverlayTemporal, View } from './march.ts'
import type { Living, Thing } from './living.ts'
import { powertrainOf } from './living.ts'
import type { MapSystem } from './minimap.ts'
import { formatDistance } from './gps.ts'
import { screens as screensOf, type CameraDescriptor, type CameraFeed, type Screen, type Screens } from './screens.ts'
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
  readonly mapCanvas: HTMLCanvasElement | null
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
  readonly visible: boolean
  readonly docked: boolean
  readonly state: CarPlayStatus
  /** When selected in the seat, show the forward dashcam. Reverse takes precedence. */
  dashcam(enabled: boolean): void
  /** Active camera requests after frame(), for the shared feed renderer. */
  cameraViews(): CameraDescriptor[]
  /** Updates 3D screen placement, HUD minimap docking, and throttled ~20 Hz canvas repaint. */
  frame(nowMs: number, timeSec: number, viewEye?: readonly [number, number, number]): void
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

const SALOON_PIXELS: readonly [number, number] = [512, 300]
const SUV_PIXELS: readonly [number, number] = [512, 200]

/**
 * Identifies whether a driven vehicle has a `cabin.mjs` CarPlay-capable dashboard screen (`saloon` or `suv`).
 * Requires an intact 1.25 cm cabin interior look (`parts.length >= 2 && parts[1].per >= 8`) so vehicles
 * without a physical dashboard screen bezel (e.g. hand-written coupe, hatch, van, truck, scooter) stay clean.
 */
export function detectCarPlayProfile(
  thing: { name?: string; controls?: string; size: readonly [number, number, number]; eye?: readonly [number, number, number] },
  parts: readonly { per: number; low: readonly [number, number, number]; size: readonly [number, number, number] }[],
): CarPlayProfile | null {
  if ((thing.controls ?? 'drive') !== 'drive') return null
  if (!parts.length) return null
  const hasCabin = parts.some((p, i) => i > 0 && p.per >= 8)
  if (!hasCabin) return null
  const n = (thing.name ?? '').toLowerCase()
  if (/\b(suv|richter)\b/.test(n)) return 'suv'
  if (/\b(saloon|marconi|sedan)\b/.test(n)) return 'saloon'
  // Geometry fallback for future renamed kept cabins with 1.25 cm interiors: SUV is taller (16 vs 14 cells, eye y ~11 vs ~9.8).
  if (thing.size[1] >= 15 || (thing.eye && thing.eye[1] >= 10.4)) return 'suv'
  return 'saloon'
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
  },
): CarPlayScreenSpec {
  const [ex, ey, ez] = [opts.eye[0] / M, opts.eye[1] / M, opts.eye[2] / M]
  const out = opts.outside
  const middle = (out.low[2] + out.size[2] / out.per / 2) / M
  const xf = ex + 0.62

  // Match cabin.mjs `dashTop(xf) = Math.min(ey - 0.215, sight(xf) - 0.03)` when outside shell cells are available.
  let top0 = ey - 0.215
  if (out.cells instanceof Uint16Array && out.cells.length === out.size[0] * out.size[1] * out.size[2]) {
    const [W, H, D] = out.size, P = out.per, LO = out.low, OK = out.cells
    const ox = (X: number) => Math.floor((X * M - LO[0]) * P)
    const oy = (Y: number) => Math.floor((Y * M - LO[1]) * P)
    const oz = (Z: number) => Math.floor((Z * M - LO[2]) * P)
    const zc = oz(ez)
    if (zc >= 0 && zc < D) {
      let fx = -1, fy = 1e9
      const x0 = Math.max(0, ox(ex)), x1 = Math.min(W, ox(ex + 1.6))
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
      if (fx >= 0) {
        const footX = (LO[0] + (fx + 0.5) / P) / M
        const footY = (LO[1] + fy / P) / M
        const denom = footX - ex
        if (Math.abs(denom) > 1e-4) {
          const sightXf = ey + (xf - ex) * ((footY - ey) / denom)
          top0 = Math.min(top0, sightXf - 0.03)
        }
      }
    }
  }

  let leanRad: number
  let cxM: number, cyM: number, czM: number
  let halfWM: number, halfHM: number
  let pixels: readonly [number, number]

  if (profile === 'saloon') {
    // Marconi 3: 12 deg lean, bezel front a = +0.012 m, screen proud at a = +0.0145 m.
    leanRad = (12 * Math.PI) / 180
    const cosL = Math.cos(leanRad), sinL = Math.sin(leanRad)
    const sx0 = xf - 0.02
    const sh = 0.115, sw = 0.19
    const sy0 = top0 - 0.015 + sh * cosL
    const proud = 0.0145
    cxM = sx0 - cosL * proud
    cyM = sy0 + sinL * proud
    czM = middle
    halfWM = sw - 0.014 // 0.176 m -> 0.352 m wide
    halfHM = sh - 0.014 // 0.101 m -> 0.202 m tall
    pixels = SALOON_PIXELS
  } else {
    // Richter K3: 14 deg lean, bezel front a = +0.010 m, screen proud at a = +0.0125 m.
    leanRad = (14 * Math.PI) / 180
    const cosL = Math.cos(leanRad), sinL = Math.sin(leanRad)
    const dx0 = xf + 0.05
    const dh = 0.065, dw = 0.15
    const dy0 = top0 + 0.012 + dh * cosL
    const proud = 0.0125
    cxM = dx0 - cosL * proud
    cyM = dy0 + sinL * proud
    czM = middle
    halfWM = dw - 0.012 // 0.138 m -> 0.276 m wide
    halfHM = dh - 0.012 // 0.053 m -> 0.106 m tall
    pixels = SUV_PIXELS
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
  if (label === 'R') return { bg: '#ef4444', fg: '#ffffff' }
  if (label === 'EV') return { bg: '#22c55e', fg: '#04130a' }
  if (label === 'D') return { bg: '#38bdf8', fg: '#04121d' }
  return { bg: '#334155', fg: '#e2e8f0' }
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
      accent: '#64748b',
      playing: false,
      active: false,
    }
  }
  const prov = radio.provider
  const station = radio.station
  const playlist = radio.playlist
  const track = radio.track
  const accent = playlist?.accent || station.accent || '#ff4fa0'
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
    accent,
    playing: radio.playing,
    active: true,
  }
}

/** Draws the live minimap GPU + 2D overlay canvases cleanly aspect-cropped inside `(mx, my, mw, mh)`. Returns true if blitted. */
function drawLiveMapCard(
  ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D,
  mx: number,
  my: number,
  mw: number,
  mh: number,
  r: number,
  state: CarPlayPaintState,
  compact: boolean,
): boolean {
  let blitted = false
  ctx.save()
  roundRectPath(ctx, mx, my, mw, mh, r)
  ctx.clip()

  // Base slate-marine fill (matches GTA VI dark minimap palette).
  ctx.fillStyle = '#142530'
  ctx.fillRect(mx, my, mw, mh)

  const src = state.mapCanvas
  if (state.mapReady && src && src.width > 1 && src.height > 1) {
    const sw = src.width, sh = src.height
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
    try {
      ctx.drawImage(src, cx, cy, cw, ch, mx, my, mw, mh)
      blitted = true
    } catch { /* WebGPU canvas not ready on this frame */ }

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
    ctx.fillStyle = '#0ea5e9'
    ctx.beginPath(); ctx.arc(px, py, 12, 0, Math.PI * 2); ctx.fill()
    ctx.fillStyle = '#ffffff'
    ctx.beginPath()
    ctx.moveTo(px, py - 6.5)
    ctx.lineTo(px + 5.5, py + 5.5)
    ctx.lineTo(px, py + 2.5)
    ctx.lineTo(px - 5.5, py + 5.5)
    ctx.closePath()
    ctx.fill()
  }

  // Top turn-by-turn Apple CarPlay emerald green banner when navigating to a GPS destination.
  if (state.destination && state.remainingM !== null) {
    const pad = 6
    const bh = compact ? 42 : 48
    const bx = mx + pad, by = my + pad, bw = mw - pad * 2
    const grad = ctx.createLinearGradient(bx, by, bx, by + bh)
    grad.addColorStop(0, '#16a34a')
    grad.addColorStop(1, '#15803d')
    ctx.fillStyle = grad
    roundRectPath(ctx, bx, by, bw, bh, 9)
    ctx.fill()
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.24)'
    ctx.lineWidth = 1
    ctx.stroke()

    // Crisp white directional arrow glyph on left.
    const ax = bx + (compact ? 18 : 20), ay = by + bh * 0.5
    ctx.fillStyle = '#ffffff'
    ctx.beginPath()
    ctx.moveTo(ax, ay - 9)
    ctx.lineTo(ax + 7, ay - 1)
    ctx.lineTo(ax + 2.5, ay - 1)
    ctx.lineTo(ax + 2.5, ay + 9)
    ctx.lineTo(ax - 2.5, ay + 9)
    ctx.lineTo(ax - 2.5, ay - 1)
    ctx.lineTo(ax - 7, ay - 1)
    ctx.closePath()
    ctx.fill()

    const distStr = formatDistance(state.remainingM)
    const speedMs = Math.max(9, state.kmh / 3.6)
    const etaMin = Math.max(1, Math.round(state.remainingM / speedMs / 60))
    const etaStr = state.remainingM < 90 ? 'NOW' : `${etaMin}m`

    // ETA pill on right edge of banner.
    ctx.font = `700 ${compact ? 11 : 11}px ${FONT_UI}`
    const etaW = Math.max(32, ctx.measureText(etaStr).width + 12)
    const ex = bx + bw - etaW - 6, ey = by + (bh - 22) * 0.5
    ctx.fillStyle = 'rgba(4, 24, 12, 0.38)'
    roundRectPath(ctx, ex, ey, etaW, 22, 6)
    ctx.fill()
    ctx.fillStyle = '#dcfce7'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(etaStr, ex + etaW * 0.5, ey + 11.5)

    // Distance & street/destination name.
    const tx = bx + (compact ? 34 : 38)
    const maxTextW = Math.max(40, ex - tx - 8)
    ctx.textAlign = 'left'
    ctx.textBaseline = 'alphabetic'
    ctx.fillStyle = '#ffffff'
    ctx.font = `800 ${compact ? 16 : 16.5}px ${FONT_UI}`
    ctx.fillText(fitText(ctx, distStr, maxTextW), tx, by + (compact ? 19 : 22))

    ctx.fillStyle = '#f0fdf4'
    ctx.font = `600 ${compact ? 11.5 : 11.5}px ${FONT_UI}`
    const label = state.nextStreet || state.destination.name
    ctx.fillText(fitText(ctx, label, maxTextW), tx, by + (compact ? 35 : 39))
  } else {
    // Clean bottom-left heading + neighborhood glass pill when cruising without a route.
    const pillText = `${compassOf(state.headingDeg)} · ${state.district || 'San Francisco'}`
    ctx.font = `600 ${compact ? 10 : 11}px ${FONT_UI}`
    const pw = Math.min(mw - 14, ctx.measureText(pillText).width + 18)
    const ph = compact ? 20 : 22
    const px = mx + 7, py = my + mh - ph - 7
    ctx.fillStyle = 'rgba(9, 13, 20, 0.78)'
    roundRectPath(ctx, px, py, pw, ph, 7)
    ctx.fill()
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)'
    ctx.lineWidth = 1
    ctx.stroke()
    ctx.fillStyle = '#f1f5f9'
    ctx.textAlign = 'left'
    ctx.textBaseline = 'middle'
    ctx.fillText(fitText(ctx, pillText, pw - 14), px + 8, py + ph * 0.5 + 0.5)
  }

  ctx.restore()

  // Crisp card rim.
  roundRectPath(ctx, mx + 0.5, my + 0.5, mw - 1, mh - 1, r)
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.13)'
  ctx.lineWidth = 1
  ctx.stroke()

  return blitted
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

/** Paints the complete Apple CarPlay split-screen dashboard onto `ctx`. Returns `{ mapBlitted }`. */
export function paintCarPlay(
  ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D,
  w: number,
  h: number,
  state: CarPlayPaintState,
): { mapBlitted: boolean } {
  const outerR = state.profile === 'saloon' ? 16 : 12
  const media = radioDisplayOf(state.radio)

  ctx.save()
  ctx.clearRect(0, 0, w, h)
  roundRectPath(ctx, 0, 0, w, h, outerR)
  ctx.clip()

  // Deep obsidian dark-glass chassis with subtle station-accent glow top-right.
  ctx.fillStyle = '#090d14'
  ctx.fillRect(0, 0, w, h)
  const glow = ctx.createRadialGradient(w * 0.86, h * 0.14, 12, w * 0.86, h * 0.14, w * 0.55)
  glow.addColorStop(0, media.active ? `${media.accent}26` : 'rgba(56, 189, 248, 0.08)')
  glow.addColorStop(1, 'rgba(9, 13, 20, 0)')
  ctx.fillStyle = glow
  ctx.fillRect(0, 0, w, h)

  let mapBlitted = false

  if (state.profile === 'saloon') {
    // ── SALOON LAYOUT (512 × 300): Left CarPlay Dock + Split-Screen Live Map + Radio & Status Stack ──
    const dockX = 6, dockY = 6, dockW = 68, dockH = h - 12
    ctx.fillStyle = '#111827'
    roundRectPath(ctx, dockX, dockY, dockW, dockH, 12)
    ctx.fill()
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.09)'
    ctx.lineWidth = 1
    ctx.stroke()

    const dcx = dockX + dockW * 0.5

    // Clock & signal bars at top of dock.
    ctx.fillStyle = '#f8fafc'
    ctx.font = `700 16px ${FONT_UI}`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(formatClock(state.hour), dcx, 26)
    drawSignalBars(ctx, dcx - 8.5, 38)

    // Divider line.
    ctx.fillStyle = 'rgba(255, 255, 255, 0.08)'
    ctx.fillRect(dockX + 12, 58, dockW - 24, 1)

    // Bold live speed readout + unit + gear pill.
    ctx.fillStyle = '#f8fafc'
    ctx.font = `800 28px ${FONT_UI}`
    ctx.fillText(String(Math.max(0, Math.round(state.kmh))), dcx, 88)
    ctx.fillStyle = '#cbd5e1'
    ctx.font = `700 10.5px ${FONT_UI}`
    ctx.fillText('KM/H', dcx, 108)

    const gc = gearColors(state.gearLabel)
    ctx.fillStyle = gc.bg
    roundRectPath(ctx, dcx - 20, 120, 40, 24, 8)
    ctx.fill()
    ctx.fillStyle = gc.fg
    ctx.font = `800 13px ${FONT_UI}`
    ctx.fillText(state.gearLabel, dcx, 132.5)

    // Divider line.
    ctx.fillStyle = 'rgba(255, 255, 255, 0.08)'
    ctx.fillRect(dockX + 12, 156, dockW - 24, 1)

    // Minimal CarPlay App Icons: Nav Pin, Radio Wave, Home Grid.
    // 1. Navigation icon tile
    ctx.fillStyle = '#16a34a'
    roundRectPath(ctx, dcx - 16, 170, 32, 32, 8)
    ctx.fill()
    ctx.fillStyle = '#ffffff'
    ctx.beginPath()
    ctx.moveTo(dcx, 177)
    ctx.lineTo(dcx + 7.5, 194)
    ctx.lineTo(dcx, 190.5)
    ctx.lineTo(dcx - 7.5, 194)
    ctx.closePath()
    ctx.fill()

    // 2. Radio / Media icon tile
    ctx.fillStyle = media.active ? media.accent : '#334155'
    roundRectPath(ctx, dcx - 16, 212, 32, 32, 8)
    ctx.fill()
    ctx.strokeStyle = '#ffffff'
    ctx.lineWidth = 2.2
    ctx.lineCap = 'round'
    ctx.beginPath()
    ctx.arc(dcx, 228, 3, 0, Math.PI * 2)
    ctx.stroke()
    ctx.beginPath()
    ctx.arc(dcx, 228, 7.5, -Math.PI * 0.75, -Math.PI * 0.25)
    ctx.stroke()
    ctx.beginPath()
    ctx.arc(dcx, 228, 7.5, Math.PI * 0.25, Math.PI * 0.75)
    ctx.stroke()

    // 3. CarPlay home grid dot cluster (2×4 subtle rounded squares).
    ctx.fillStyle = 'rgba(248, 250, 252, 0.76)'
    for (let r = 0; r < 2; r++) {
      for (let c = 0; c < 4; c++) {
        roundRectPath(ctx, dcx - 13 + c * 7.2, 262 + r * 7.2, 4.8, 4.8, 1.5)
        ctx.fill()
      }
    }

    // ── Primary Split-Screen Live Map Card (~58% of main area) ──
    mapBlitted = drawLiveMapCard(ctx, 80, 6, 248, h - 12, 12, state, false)

    // ── Right Split-Screen Radio Now-Playing Card (~40% of main area) ──
    const rx = 336, ry = 6, rw = w - rx - 6, rh = 212
    const rGrad = ctx.createLinearGradient(rx, ry, rx, ry + rh)
    rGrad.addColorStop(0, '#161e2e')
    rGrad.addColorStop(1, '#0e1420')
    ctx.fillStyle = rGrad
    roundRectPath(ctx, rx, ry, rw, rh, 12)
    ctx.fill()
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.10)'
    ctx.lineWidth = 1
    ctx.stroke()

    // Provider / frequency badge (top-left) + status pill (top-right).
    ctx.fillStyle = media.accent
    ctx.beginPath()
    ctx.arc(rx + 14, ry + 18, 4, 0, Math.PI * 2)
    ctx.fill()

    ctx.fillStyle = '#e2e8f0'
    ctx.font = `700 10px ${FONT_UI}`
    ctx.textAlign = 'left'
    ctx.textBaseline = 'middle'
    ctx.fillText(fitText(ctx, media.badge, 84), rx + 23, ry + 18.5)

    const statusLabel = media.playing ? 'PLAYING' : media.active ? 'PAUSED' : 'OFF'
    ctx.fillStyle = media.playing ? 'rgba(34, 197, 94, 0.18)' : 'rgba(148, 163, 184, 0.16)'
    roundRectPath(ctx, rx + rw - 58, ry + 9, 48, 18, 6)
    ctx.fill()
    ctx.fillStyle = media.playing ? '#86efac' : '#cbd5e1'
    ctx.font = `700 8.5px ${FONT_UI}`
    ctx.textAlign = 'center'
    ctx.fillText(statusLabel, rx + rw - 34, ry + 18.5)

    // Station / album artwork swatch with live glowing equalizer bars.
    const ax = rx + 12, ay = ry + 36, aw = rw - 24, ah = 74
    const artGrad = ctx.createLinearGradient(ax, ay, ax + aw, ay + ah)
    artGrad.addColorStop(0, media.accent)
    artGrad.addColorStop(1, '#1e293b')
    ctx.fillStyle = artGrad
    roundRectPath(ctx, ax, ay, aw, ah, 10)
    ctx.fill()
    ctx.fillStyle = 'rgba(9, 13, 20, 0.28)'
    roundRectPath(ctx, ax, ay, aw, ah, 10)
    ctx.fill()
    drawEqualizer(ctx, ax + 24, ay + 16, aw - 48, ah - 32, 7, media.playing, state.time, state.reducedMotion)

    // Track title & artist / station subtitle.
    ctx.textAlign = 'left'
    ctx.textBaseline = 'alphabetic'
    ctx.fillStyle = '#f8fafc'
    ctx.font = `700 14px ${FONT_UI}`
    ctx.fillText(fitText(ctx, media.title, rw - 24), rx + 12, ry + 132)

    ctx.fillStyle = '#94a3b8'
    ctx.font = `500 11px ${FONT_UI}`
    ctx.fillText(fitText(ctx, media.subtitle, rw - 24), rx + 12, ry + 149)

    // Playback transport glyphs (prev, play/pause circle, next) + key hint.
    const cy = ry + 176, cx = rx + rw * 0.5
    ctx.fillStyle = 'rgba(255, 255, 255, 0.94)'
    ctx.beginPath(); ctx.arc(cx, cy, 13, 0, Math.PI * 2); ctx.fill()
    ctx.fillStyle = '#090d14'
    if (media.playing) {
      ctx.fillRect(cx - 4, cy - 5, 2.8, 10)
      ctx.fillRect(cx + 1.2, cy - 5, 2.8, 10)
    } else {
      ctx.beginPath()
      ctx.moveTo(cx - 3.5, cy - 5.5)
      ctx.lineTo(cx + 5.5, cy)
      ctx.lineTo(cx - 3.5, cy + 5.5)
      ctx.closePath()
      ctx.fill()
    }
    // Prev / Next chevrons
    ctx.fillStyle = 'rgba(226, 232, 240, 0.78)'
    ctx.beginPath()
    ctx.moveTo(cx - 36, cy); ctx.lineTo(cx - 27, cy - 5); ctx.lineTo(cx - 27, cy + 5); ctx.closePath(); ctx.fill()
    ctx.fillRect(cx - 38.5, cy - 5, 2, 10)
    ctx.beginPath()
    ctx.moveTo(cx + 36, cy); ctx.lineTo(cx + 27, cy - 5); ctx.lineTo(cx + 27, cy + 5); ctx.closePath(); ctx.fill()
    ctx.fillRect(cx + 36.5, cy - 5, 2, 10)

    ctx.fillStyle = '#cbd5e1'
    ctx.font = `600 10px ${FONT_UI}`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText('[N] Tune · [, / .] Skip', cx, ry + 201)

    // ── Bottom-Right Driving / Route Quick Card ──
    const qy = ry + rh + 8, qh = h - qy - 6
    ctx.fillStyle = '#111827'
    roundRectPath(ctx, rx, qy, rw, qh, 12)
    ctx.fill()
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.09)'
    ctx.lineWidth = 1
    ctx.stroke()

    if (state.destination && state.remainingM !== null && state.totalM && state.totalM > 0) {
      const pct = Math.max(0, Math.min(1, 1 - state.remainingM / state.totalM))
      ctx.fillStyle = '#cbd5e1'
      ctx.font = `700 9.5px ${FONT_UI}`
      ctx.textAlign = 'left'
      ctx.textBaseline = 'alphabetic'
      ctx.fillText('ROUTE PROGRESS', rx + 12, qy + 18)
      ctx.fillStyle = '#f8fafc'
      ctx.font = `700 13px ${FONT_UI}`
      ctx.fillText(fitText(ctx, state.destination.name, rw - 24), rx + 12, qy + 36)
      ctx.fillStyle = 'rgba(255, 255, 255, 0.14)'
      roundRectPath(ctx, rx + 12, qy + 47, rw - 24, 7, 3.5)
      ctx.fill()
      ctx.fillStyle = '#22c55e'
      roundRectPath(ctx, rx + 12, qy + 47, Math.max(8, (rw - 24) * pct), 7, 3.5)
      ctx.fill()
    } else {
      const modeTag = state.drifting ? 'DRIFT' : state.boosting ? 'BOOST' : state.surface === 'wet' ? 'WET' : state.isEv ? 'EV DRIVE' : 'SPORT'
      const tagCol = state.drifting ? '#f43f5e' : state.boosting ? '#f59e0b' : state.surface === 'wet' ? '#38bdf8' : '#22c55e'
      ctx.fillStyle = '#cbd5e1'
      ctx.font = `700 9.5px ${FONT_UI}`
      ctx.textAlign = 'left'
      ctx.textBaseline = 'alphabetic'
      ctx.fillText(state.isEv ? 'POWER' : 'RPM', rx + 12, qy + 18)

      ctx.fillStyle = tagCol
      ctx.font = `800 10px ${FONT_UI}`
      ctx.textAlign = 'right'
      ctx.fillText(modeTag, rx + rw - 12, qy + 18)

      // 10-segment power/RPM meter bar
      const segs = 10, segGap = 3
      const barW = rw - 24, segW = (barW - segGap * (segs - 1)) / segs
      const lit = Math.max(1, Math.min(segs, Math.round(state.rpm * segs)))
      for (let i = 0; i < segs; i++) {
        ctx.fillStyle = i < lit ? (i >= 8 ? '#ef4444' : i >= 6 ? '#f59e0b' : '#38bdf8') : 'rgba(255, 255, 255, 0.12)'
        roundRectPath(ctx, rx + 12 + i * (segW + segGap), qy + 27, segW, 11, 3)
        ctx.fill()
      }
      ctx.fillStyle = '#cbd5e1'
      ctx.font = `600 10px ${FONT_UI}`
      ctx.textAlign = 'left'
      ctx.fillText('[M] Full Map · [V] Cam', rx + 12, qy + 56)
    }
  } else {
    // ── SUV WIDESCREEN LAYOUT (512 × 200): Tight 2-column split (60% Live Map | 40% Telemetry + Radio) ──
    mapBlitted = drawLiveMapCard(ctx, 6, 6, 302, h - 12, 10, state, true)

    const rx = 314, rw = w - rx - 6

    // Top telemetry strip: Speed + Gear Pill + Live SF Clock + Signal Bars.
    ctx.fillStyle = '#111827'
    roundRectPath(ctx, rx, 6, rw, 54, 10)
    ctx.fill()
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.11)'
    ctx.lineWidth = 1
    ctx.stroke()

    ctx.fillStyle = '#f8fafc'
    ctx.font = `800 28px ${FONT_UI}`
    ctx.textAlign = 'left'
    ctx.textBaseline = 'middle'
    const spdStr = String(Math.max(0, Math.round(state.kmh)))
    ctx.fillText(spdStr, rx + 10, 31)
    const spdW = ctx.measureText(spdStr).width
    ctx.fillStyle = '#cbd5e1'
    ctx.font = `700 10px ${FONT_UI}`
    ctx.fillText('KM/H', rx + 13 + spdW, 37)

    const gc = gearColors(state.gearLabel)
    const gx = rx + rw - 88
    ctx.fillStyle = gc.bg
    roundRectPath(ctx, gx, 19, 32, 26, 7)
    ctx.fill()
    ctx.fillStyle = gc.fg
    ctx.font = `800 13.5px ${FONT_UI}`
    ctx.textAlign = 'center'
    ctx.fillText(state.gearLabel, gx + 16, 32.5)

    ctx.fillStyle = '#f8fafc'
    ctx.font = `700 13.5px ${FONT_UI}`
    ctx.textAlign = 'right'
    ctx.fillText(formatClock(state.hour), rx + rw - 10, 25)
    drawSignalBars(ctx, rx + rw - 28, 37)

    // Bottom Now-Playing Radio Card.
    const ry = 66, rh = h - ry - 6
    const rGrad = ctx.createLinearGradient(rx, ry, rx, ry + rh)
    rGrad.addColorStop(0, '#161e2e')
    rGrad.addColorStop(1, '#0e1420')
    ctx.fillStyle = rGrad
    roundRectPath(ctx, rx, ry, rw, rh, 10)
    ctx.fill()
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.11)'
    ctx.lineWidth = 1
    ctx.stroke()

    // Compact artwork swatch + 5-bar equalizer on left.
    const ax = rx + 10, ay = ry + 12, aSize = 56
    const artGrad = ctx.createLinearGradient(ax, ay, ax + aSize, ay + aSize)
    artGrad.addColorStop(0, media.accent)
    artGrad.addColorStop(1, '#1e293b')
    ctx.fillStyle = artGrad
    roundRectPath(ctx, ax, ay, aSize, aSize, 8)
    ctx.fill()
    ctx.fillStyle = 'rgba(9, 13, 20, 0.28)'
    roundRectPath(ctx, ax, ay, aSize, aSize, 8)
    ctx.fill()
    drawEqualizer(ctx, ax + 10, ay + 12, aSize - 20, aSize - 24, 5, media.playing, state.time, state.reducedMotion)

    // Station badge + Title + Artist to the right of artwork.
    const tx = ax + aSize + 10
    const maxW = rx + rw - tx - 10
    ctx.fillStyle = media.accent
    ctx.beginPath()
    ctx.arc(tx + 4, ry + 20, 4, 0, Math.PI * 2)
    ctx.fill()

    ctx.textAlign = 'left'
    ctx.textBaseline = 'alphabetic'
    ctx.fillStyle = '#e2e8f0'
    ctx.font = `700 11px ${FONT_UI}`
    ctx.fillText(fitText(ctx, media.badge, maxW - 12), tx + 12, ry + 24)

    ctx.fillStyle = '#ffffff'
    ctx.font = `700 15px ${FONT_UI}`
    ctx.fillText(fitText(ctx, media.title, maxW), tx, ry + 45)

    ctx.fillStyle = '#cbd5e1'
    ctx.font = `500 12px ${FONT_UI}`
    ctx.fillText(fitText(ctx, media.subtitle, maxW), tx, ry + 63)

    // Bottom compact transport bar + tune hint.
    ctx.fillStyle = 'rgba(255, 255, 255, 0.10)'
    ctx.fillRect(rx + 10, ry + 78, rw - 20, 1)

    const cy = ry + 102, cx = rx + 42
    ctx.fillStyle = 'rgba(255, 255, 255, 0.94)'
    ctx.beginPath(); ctx.arc(cx, cy, 11.5, 0, Math.PI * 2); ctx.fill()
    ctx.fillStyle = '#090d14'
    if (media.playing) {
      ctx.fillRect(cx - 3.5, cy - 4.5, 2.5, 9)
      ctx.fillRect(cx + 1, cy - 4.5, 2.5, 9)
    } else {
      ctx.beginPath()
      ctx.moveTo(cx - 3, cy - 4.5); ctx.lineTo(cx + 4.5, cy); ctx.lineTo(cx - 3, cy + 4.5); ctx.closePath(); ctx.fill()
    }
    ctx.fillStyle = 'rgba(226, 232, 240, 0.84)'
    ctx.beginPath()
    ctx.moveTo(cx - 26, cy); ctx.lineTo(cx - 19, cy - 4.5); ctx.lineTo(cx - 19, cy + 4.5); ctx.closePath(); ctx.fill()
    ctx.beginPath()
    ctx.moveTo(cx + 26, cy); ctx.lineTo(cx + 19, cy - 4.5); ctx.lineTo(cx + 19, cy + 4.5); ctx.closePath(); ctx.fill()

    ctx.fillStyle = '#cbd5e1'
    ctx.font = `600 11px ${FONT_UI}`
    ctx.textAlign = 'right'
    ctx.textBaseline = 'middle'
    ctx.fillText('[N] Tune · [M] Map', rx + rw - 10, cy + 0.5)
  }

  // Subtle outer hairline bezel rim.
  roundRectPath(ctx, 0.75, 0.75, w - 1.5, h - 1.5, outerR)
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)'
  ctx.lineWidth = 1.5
  ctx.stroke()

  ctx.restore()
  return { mapBlitted }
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
  const style = { ground: '#0a0d14', ink: '#f8fafc', glows: true, glow: 0.35, dim: 0.92 }
  const saloonScreen: Screen = scr.add({ pixels: [SALOON_PIXELS[0], SALOON_PIXELS[1]], both: false, style })
  const suvScreen: Screen = scr.add({ pixels: [SUV_PIXELS[0], SUV_PIXELS[1]], both: false, style })
  saloonScreen.hidden = true
  suvScreen.hidden = true

  const specCache = new WeakMap<Thing, { eyeKey: string; spec: CarPlayScreenSpec }>()
  const reducedMotion = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : { matches: false }

  // Pre-allocated scratch vectors for zero-GC per-frame 3D transform updates.
  const curAt: [number, number, number] = [0, 0, 0]
  const curHu: [number, number, number] = [1, 0, 0]
  const curHv: [number, number, number] = [0, 1, 0]

  let active = false
  let visible = false
  let docked = false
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

  const resolveSpec = (thing: Thing, parts: ReturnType<Living['look']>['parts']): CarPlayScreenSpec | null => {
    const profile = detectCarPlayProfile(thing, parts)
    if (!profile) return null
    const eye = thing.eye ?? (thing.seats?.[0] ? [thing.seats[0][0], thing.seats[0][1] + 12, thing.seats[0][2]] as [number, number, number] : [thing.size[0] / 2, thing.size[1] * 0.72, thing.size[2] / 2] as [number, number, number])
    const eyeKey = `${profile}:${eye[0]},${eye[1]},${eye[2]}`
    const cached = specCache.get(thing)
    if (cached && cached.eyeKey === eyeKey) return cached.spec
    const p0 = parts[0]
    const rawCells = thing.fine?.[0]?.cells
    const spec = computeCarPlayScreenLocal(profile, {
      eye,
      outside: { low: p0.low, size: p0.size, per: p0.per, ...(rawCells instanceof Uint16Array ? { cells: rawCells } : {}) },
      front: thing.motor.front,
    })
    specCache.set(thing, { eyeKey, spec })
    return spec
  }

  const syncDock = (want: boolean, mm: MapSystem | null) => {
    if (mm) mm.setCarPlayDocked(want)
    docked = want && !!mm
  }

  return {
    get visible() { return visible },
    get docked() { return docked },
    dashcam(enabled) { dashcamEnabled = enabled },
    cameraViews() {
      const kind = displayCamera()
      if (!cameraVehicle || !kind) return []
      const [w, h] = activeProfile === 'suv' ? SUV_PIXELS : SALOON_PIXELS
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
        pixels: activeProfile === 'saloon' ? SALOON_PIXELS : activeProfile === 'suv' ? SUV_PIXELS : null,
      }
    },
    frame(nowMs, timeSec, viewEye) {
      cameraVehicle = null
      cameraScreen = null
      reversing = false
      const riding = opts.living.riding
      const mm = opts.minimap()

      if (!riding || !riding.alive || opts.living.carved(riding)) {
        active = false
        visible = false
        activeProfile = null
        vehicleName = null
        saloonScreen.hidden = true
        suvScreen.hidden = true
        syncDock(false, mm)
        return
      }

      const look = opts.living.look(riding)
      const spec = resolveSpec(riding, look.parts)
      if (!spec) {
        active = false
        visible = false
        activeProfile = null
        vehicleName = null
        saloonScreen.hidden = true
        suvScreen.hidden = true
        syncDock(false, mm)
        return
      }

      const p0 = look.parts[0]
      transformCarPlayScreenWorld(spec, p0, curAt, curHu, curHv)

      active = true
      activeProfile = spec.profile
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

      const targetScreen = spec.profile === 'saloon' ? saloonScreen : suvScreen
      const otherScreen = spec.profile === 'saloon' ? suvScreen : saloonScreen
      otherScreen.hidden = true
      targetScreen.hidden = !visible
      if (visible) cameraScreen = targetScreen
      targetScreen.at[0] = curAt[0]; targetScreen.at[1] = curAt[1]; targetScreen.at[2] = curAt[2]
      targetScreen.hu[0] = curHu[0]; targetScreen.hu[1] = curHu[1]; targetScreen.hu[2] = curHu[2]
      targetScreen.hv[0] = curHv[0]; targetScreen.hv[1] = curHv[1]; targetScreen.hv[2] = curHv[2]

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
      const sig = `${inside ? 1 : 0}|${spec.profile}|${gearLabel}|${dest?.name ?? ''}|${radioState?.provider ?? ''}:${radioState?.station?.id ?? ''}:${radioState?.track?.title ?? ''}:${radioState?.playing ? 1 : 0}`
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
        reducedMotion: reducedMotion.matches,
        mapReady: !!mm?.ready,
        mapCanvas: mm?.canvas ?? null,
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
      })
      paints++
    },
    draw(encoder, to, view, time, day, dull = 0, faced = null, velocityView = null, temporal) {
      if (!visible) return
      const kind = displayCamera()
      if (cameraScreen) cameraScreen.feed = kind && cameraVehicle ? opts.cameraFeed?.(carPlayCameraId(cameraVehicle.thing.id, kind)) ?? null : null
      scr.draw(encoder, to, view, time, day, dull, faced, velocityView, temporal)
    },
    destroy() {
      syncDock(false, opts.minimap())
      saloonScreen.destroy()
      suvScreen.destroy()
      active = false
      visible = false
      cameraScreen = null
      cameraVehicle = null
    },
  }
}
