// Configurable Studio Lighting Rig & NFS Heat–inspired linear LED tube presets (#630).
// Generalized for any asset on the Studio Podium or in the city; auto-scales around asset bounds.
// Uses strictly erasable TypeScript syntax (Node stripTypeScriptTypes).

import { LIGHT_CAR, type LocalLightSink } from './lights.ts'
import type { TubeLightSpec, TubeLightsConfig } from './tube-lights.ts'

export type StudioLightPresetId =
  | 'nfs-white'
  | 'nfs-neon'
  | 'nfs-cyber'
  | 'zebra-tunnel'
  | 'sunlight'
  | 'golden-hour'
  | 'overcast'
  | 'street-night'

export interface StudioTubeLocalSpec {
  id: string
  label: string
  group: string
  /** Stage-local endpoints in 10 cm cells relative to floor center (0, 0, 0), before rigYawDeg rotation & scale. */
  a: [number, number, number]
  b: [number, number, number]
  radius: number
  color: [number, number, number]
  intensity: number
  enabled: boolean
}

export interface StudioPointLightSpec {
  id: string
  label: string
  /** Stage-local position in 10 cm cells relative to floor center (0, 0, 0). */
  pos: [number, number, number]
  color: [number, number, number]
  intensity: number
  range: number
  enabled: boolean
}

export interface StudioLightPresetMeta {
  id: StudioLightPresetId
  label: string
  description: string
  category: 'studio' | 'outdoor' | 'night'
}

export interface StudioLightingState {
  preset: StudioLightPresetId | 'custom'
  rigYawDeg: number
  sunAzimuthDeg: number
  sunElevationDeg: number
  overcast: number
  rain: number
  fog: number
  darkBackdrop: number
  floorGloss: number
  envDim: number
  tubes: StudioTubeLocalSpec[]
  points: StudioPointLightSpec[]
}

export interface StudioLightingPatch {
  preset?: StudioLightPresetId
  hour?: number | null
  rigYawDeg?: number
  sunAzimuthDeg?: number
  sunElevationDeg?: number
  overcast?: number
  rain?: number
  fog?: number
  weather?: string
  darkBackdrop?: number
  floorGloss?: number
  envDim?: number
  toggleLight?: { id: string; enabled?: boolean }
  updateTube?: { id: string; enabled?: boolean; color?: [number, number, number]; intensity?: number; radius?: number; a?: [number, number, number]; b?: [number, number, number] }
  updatePoint?: { id: string; enabled?: boolean; color?: [number, number, number]; intensity?: number; range?: number; pos?: [number, number, number] }
  addTube?: Partial<StudioTubeLocalSpec>
  addPoint?: Partial<StudioPointLightSpec>
  removeLight?: string
  clearLights?: boolean
  tubes?: StudioTubeLocalSpec[]
  points?: StudioPointLightSpec[]
}

export const STUDIO_LIGHT_PRESETS: readonly StudioLightPresetMeta[] = [
  { id: 'nfs-white', label: 'Night Garage', description: 'White LED frames and an overhead loop over a dark gloss floor: the tuning garage after midnight', category: 'studio' },
  { id: 'nfs-neon', label: 'Heat Neon', description: 'Twin magenta chevrons in a dark room, drawing hot ribbons down the paint and glass', category: 'studio' },
  { id: 'nfs-cyber', label: 'Palm Split', description: 'Cyan from one side, magenta from the other: a coastal city after dark', category: 'studio' },
  { id: 'zebra-tunnel', label: 'Zebra Tunnel', description: 'Class-A surfacing inspection light strips to catch sub-degree ripples & creases', category: 'studio' },
  { id: 'sunlight', label: 'Direct Sun', description: 'Clear midday direct sunlight on open Studio Podium', category: 'outdoor' },
  { id: 'golden-hour', label: 'Golden Hour', description: 'Low warm grazing sunlight (11 deg) that exposes flank & hood surface waves', category: 'outdoor' },
  { id: 'overcast', label: 'Overcast', description: 'Diffused softbox overcast sky for true base albedo & glass tint balance', category: 'outdoor' },
  { id: 'street-night', label: 'Street Night', description: 'Night podium with warm sodium + cool storefront LEDs and wet sheen', category: 'night' },
]

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))

const t = (
  id: string,
  label: string,
  group: string,
  a: [number, number, number],
  b: [number, number, number],
  color: [number, number, number],
  intensity: number,
  radius = 0.44,
): StudioTubeLocalSpec => ({ id, label, group, a, b, radius, color, intensity, enabled: true })

export function buildPresetState(id: StudioLightPresetId): StudioLightingState {
  const white: [number, number, number] = [0.94, 0.97, 1.0]
  const crispWhite: [number, number, number] = [1.0, 1.0, 1.0]
  const magenta: [number, number, number] = [1.0, 0.08, 0.44]
  const hotPink: [number, number, number] = [1.0, 0.34, 0.66]
  const cyan: [number, number, number] = [0.06, 0.86, 1.0]
  const sodium: [number, number, number] = [1.0, 0.68, 0.28]

  switch (id) {
    case 'nfs-white':
      return {
        preset: 'nfs-white',
        rigYawDeg: 0,
        sunAzimuthDeg: 35,
        sunElevationDeg: -22,
        overcast: 0,
        rain: 0,
        fog: 0,
        darkBackdrop: 1,
        floorGloss: 0.94,
        envDim: 1,
        tubes: [
          // Large crisp overhead rectangular light loop (y = 29 = 2.9 m, frames top of hero shot like NFS Heat Refs A & C)
          t('ov-left', 'Overhead Left', 'overhead', [-32, 29, -22], [32, 29, -22], white, 3.8, 0.42),
          t('ov-right', 'Overhead Right', 'overhead', [-32, 29, 22], [32, 29, 22], white, 3.8, 0.42),
          t('ov-front', 'Overhead Front', 'overhead', [32, 29, -22], [32, 29, 22], white, 3.6, 0.42),
          t('ov-rear', 'Overhead Rear', 'overhead', [-32, 29, -22], [-32, 29, 22], white, 3.6, 0.42),
          // Angled mid-height side reflection ribs placed behind the 3/4 camera (+z = 52..56) so crisp diagonal white LED
          // ribbons slice across the glossy side doors & fenders (Ref A) without ever crossing in front of the vehicle!
          t('side-refl-r1', 'Side Rib Right Lower', 'arches', [-22, 19, 54], [24, 9, 52], crispWhite, 4.4, 0.34),
          t('side-refl-r2', 'Side Rib Right Upper', 'arches', [-24, 28, 56], [26, 20, 54], white, 4.0, 0.34),
          // Grounded geometric trapezoidal arch on -Z flank (base ends flush on floor y = 0.0)
          t('arch-l-rise', 'Left Arch Upright', 'arches', [-36, 0.0, -26], [-24, 24, -24], white, 3.8, 0.30),
          t('arch-l-beam', 'Left Arch Top Beam', 'arches', [-24, 24, -24], [24, 17, -26], white, 3.9, 0.30),
          t('arch-l-drop', 'Left Arch Front Leg', 'arches', [24, 17, -26], [33, 0.0, -25], white, 3.7, 0.30),
          // Grounded rear angled portal behind -X (cleanly frames rear without floating loose ends)
          t('arch-r-rise', 'Rear Arch Upright', 'arches', [-36, 0.0, 22], [-32, 22, 14], white, 3.6, 0.30),
          t('arch-r-beam', 'Rear Arch Beam', 'arches', [-32, 22, 14], [-36, 14, -22], white, 3.6, 0.30),
          t('arch-r-drop', 'Rear Arch Far Leg', 'arches', [-36, 14, -22], [-36, 0.0, -24], white, 3.5, 0.30),
          // Sleek low floor perimeter LED bars resting flush on the concrete floor
          t('fl-front', 'Floor Front Bar', 'floor', [12, 0.35, -24], [36, 0.35, -14], crispWhite, 3.6, 0.28),
          t('fl-side', 'Floor Side Bar', 'floor', [-28, 0.35, 23], [8, 0.35, 28], crispWhite, 3.6, 0.28),
          t('fl-rear', 'Floor Rear Bar', 'floor', [-36, 0.35, -8], [-22, 0.35, -25], crispWhite, 3.4, 0.28),
        ],
        points: [
          { id: 'pt-key-fill', label: 'Soft Studio Key', pos: [18, 26, 20], color: [0.95, 0.97, 1.0], intensity: 0.32, range: 68, enabled: true },
          { id: 'pt-rim-fill', label: 'Soft Rear Rim', pos: [-20, 22, -14], color: [0.92, 0.96, 1.0], intensity: 0.18, range: 64, enabled: true },
        ],
      }

    case 'nfs-neon':
      return {
        preset: 'nfs-neon',
        rigYawDeg: 0,
        sunAzimuthDeg: 35,
        sunElevationDeg: -22,
        overcast: 0,
        rain: 0,
        fog: 0,
        darkBackdrop: 1,
        floorGloss: 0.96,
        envDim: 1,
        tubes: [
          // Clean monumental double-rail magenta V-chevrons grounded on the floor towering past frame top (NFS Heat Ref B).
          // Inner & outer V-rails meet cleanly at floor apex (y = 0.0) and extend past y = 78 so zero ends dangle in frame!
          t('chev-f1-l', 'Front Chevron 1L', 'chevron', [36, 0.0, -3], [36, 78, -56], magenta, 3.8, 0.38),
          t('chev-f1-r', 'Front Chevron 1R', 'chevron', [36, 0.0, -3], [36, 78, 50], magenta, 3.8, 0.38),
          t('chev-f2-l', 'Front Chevron 2L', 'chevron', [37.5, 0.0, 5], [37.5, 78, -48], magenta, 3.4, 0.34),
          t('chev-f2-r', 'Front Chevron 2R', 'chevron', [37.5, 0.0, 5], [37.5, 78, 58], magenta, 3.4, 0.34),
          // Matching nested V-chevron on the -Z side wall towering past frame top (zero dangling mid-air ends)
          t('chev-b1-l', 'Side Chevron 1L', 'chevron', [-8, 0.0, -30], [-64, 78, -30], magenta, 3.5, 0.36),
          t('chev-b1-r', 'Side Chevron 1R', 'chevron', [-8, 0.0, -30], [48, 78, -30], magenta, 3.5, 0.36),
          t('chev-b2-l', 'Side Chevron 2L', 'chevron', [0, 0.0, -32], [-56, 78, -32], magenta, 3.2, 0.32),
          t('chev-b2-r', 'Side Chevron 2R', 'chevron', [0, 0.0, -32], [56, 78, -32], magenta, 3.2, 0.32),
          // Low horizontal neon base rails flush along floor edges
          t('neon-fl-l', 'Floor Rail Left', 'floor', [-36, 0.35, -28], [36, 0.35, -28], magenta, 3.2, 0.32),
          t('neon-fl-r', 'Floor Rail Right', 'floor', [-36, 0.35, 28], [36, 0.35, 28], magenta, 3.2, 0.32),
          // Clean twin overhead ceiling ribbons for crisp specular reflection bands down roof & rear glass
          t('neon-ov-1', 'Overhead Ribbon 1', 'overhead', [-30, 29, -8], [30, 29, -8], hotPink, 3.6, 0.32),
          t('neon-ov-2', 'Overhead Ribbon 2', 'overhead', [-30, 29, 8], [30, 29, 8], hotPink, 3.6, 0.32),
          // Rich off-camera rear softbox magenta fill bars behind the rear camera (-x = -66) so the rear hatch & fenders
          // glow with vivid NFS Heat Ref B magenta paint sheen instead of dark brown!
          t('neon-rear-fill', 'Rear Bounce Fill', 'overhead', [-66, 22, -32], [-66, 22, 32], hotPink, 5.8, 0.55),
          t('neon-rear-low', 'Rear Lower Key', 'overhead', [-66, 10, -24], [-66, 10, 24], magenta, 4.8, 0.50),
        ],
        points: [
          { id: 'pt-neon-wash', label: 'Magenta Rear Fill L', pos: [-34, 15, -18], color: [1.0, 0.10, 0.50], intensity: 0.95, range: 72, enabled: true },
          { id: 'pt-neon-wash-r', label: 'Magenta Rear Fill R', pos: [-34, 15, 18], color: [1.0, 0.14, 0.54], intensity: 0.95, range: 72, enabled: true },
        ],
      }

    case 'nfs-cyber':
      return {
        preset: 'nfs-cyber',
        rigYawDeg: 0,
        sunAzimuthDeg: 35,
        sunElevationDeg: -22,
        overcast: 0,
        rain: 0,
        fog: 0,
        darkBackdrop: 1,
        floorGloss: 0.94,
        envDim: 1,
        tubes: [
          // Left (-Z) electric cyan geometric frame + floor bar + overhead strip
          t('cy-l-rise', 'Cyan Left Upright', 'cyan', [-34, 0.8, -25], [-22, 25, -24], cyan, 4.0, 0.34),
          t('cy-l-beam', 'Cyan Left Beam', 'cyan', [-22, 25, -24], [28, 18, -26], cyan, 4.0, 0.34),
          t('cy-l-floor', 'Cyan Floor Bar', 'cyan', [-28, 0.6, -24], [32, 0.6, -24], cyan, 3.6, 0.30),
          t('cy-ov-l', 'Cyan Overhead', 'cyan', [-30, 29, -15], [30, 29, -15], cyan, 3.6, 0.36),
          // Right (+Z) & Rear (-X) hot magenta frame (kept clear of +X/+Z camera corridor so car silhouette is never blocked!)
          t('mg-r-rise', 'Magenta Rear Upright', 'magenta', [-34, 0.8, 22], [-28, 25, 18], magenta, 4.0, 0.34),
          t('mg-r-beam', 'Magenta Right Beam', 'magenta', [-28, 25, 18], [24, 24, 26], magenta, 4.0, 0.34),
          t('mg-r-floor', 'Magenta Floor Bar', 'magenta', [-28, 0.6, 23], [16, 0.6, 26], magenta, 3.6, 0.30),
          t('mg-ov-r', 'Magenta Overhead', 'magenta', [-30, 29, 15], [30, 29, 15], magenta, 3.6, 0.36),
          // Centerline pure-white spine bar (splits cyan & magenta reflections cleanly down hood/roof axis)
          t('spine-white', 'Center White Spine', 'overhead', [-34, 31, 0], [34, 31, 0], crispWhite, 3.6, 0.32),
        ],
        points: [],
      }

    case 'zebra-tunnel': {
      // 7 crisp parallel light-tunnel strips arcing over the car + 2 transverse crossbars
      const tubes: StudioTubeLocalSpec[] = []
      const anglesDeg = [-64, -44, -22, 0, 22, 44, 64]
      const arcR = 34
      for (let i = 0; i < anglesDeg.length; i++) {
        const rad = (anglesDeg[i] * Math.PI) / 180
        const y = Math.max(4, Math.cos(rad) * arcR + 4)
        const z = Math.sin(rad) * arcR
        tubes.push(t(`zebra-${i + 1}`, `Zebra Strip ${anglesDeg[i]}°`, 'zebra', [-42, y, z], [42, y, z], crispWhite, 4.8, 0.30))
      }
      tubes.push(t('zebra-x-front', 'Crossbar Front', 'zebra', [24, 34, -26], [24, 34, 26], crispWhite, 4.2, 0.30))
      tubes.push(t('zebra-x-rear', 'Crossbar Rear', 'zebra', [-24, 34, -26], [-24, 34, 26], crispWhite, 4.2, 0.30))
      return {
        preset: 'zebra-tunnel',
        rigYawDeg: 0,
        sunAzimuthDeg: 35,
        sunElevationDeg: -22,
        overcast: 0,
        rain: 0,
        fog: 0,
        darkBackdrop: 1,
        floorGloss: 0.78,
        envDim: 2.0,
        tubes,
        points: [],
      }
    }

    case 'sunlight':
      return {
        preset: 'sunlight',
        rigYawDeg: 0,
        sunAzimuthDeg: 38,
        sunElevationDeg: 52,
        overcast: 0.04,
        rain: 0,
        fog: 0,
        darkBackdrop: 0,
        floorGloss: 0.10,
        envDim: 0,
        tubes: [],
        points: [],
      }

    case 'golden-hour':
      return {
        preset: 'golden-hour',
        rigYawDeg: 0,
        sunAzimuthDeg: 64,
        sunElevationDeg: 11,
        overcast: 0.16,
        rain: 0,
        fog: 0.08,
        darkBackdrop: 0,
        floorGloss: 0.24,
        envDim: 0,
        tubes: [],
        points: [],
      }

    case 'overcast':
      return {
        preset: 'overcast',
        rigYawDeg: 0,
        sunAzimuthDeg: 28,
        sunElevationDeg: 44,
        overcast: 0.92,
        rain: 0,
        fog: 0.82,
        darkBackdrop: 0,
        floorGloss: 0.08,
        envDim: 0,
        tubes: [],
        points: [],
      }

    case 'street-night':
      return {
        preset: 'street-night',
        rigYawDeg: 0,
        sunAzimuthDeg: 210,
        sunElevationDeg: -24,
        overcast: 0.14,
        rain: 0.35,
        fog: 0.12,
        darkBackdrop: 0.22,
        floorGloss: 0.86,
        envDim: 0.22,
        tubes: [
          t('st-sodium-1', 'Warm Streetlamp 1', 'street', [24, 34, -22], [36, 34, -22], sodium, 5.2, 0.56),
          t('st-sodium-2', 'Warm Streetlamp 2', 'street', [-36, 34, 22], [-24, 34, 22], sodium, 4.8, 0.56),
          t('st-neon-shop', 'Storefront Cyan Sign', 'street', [-32, 16, -28], [16, 16, -28], cyan, 4.0, 0.42),
          t('st-neon-bar', 'Storefront Warm Bar', 'street', [-36, 14, 18], [-36, 14, -14], [1.0, 0.26, 0.16], 3.8, 0.40),
        ],
        points: [
          { id: 'pt-sodium', label: 'Sodium Lamp Pool', pos: [26, 32, -20], color: [1.0, 0.72, 0.34], intensity: 1.5, range: 64, enabled: true },
          { id: 'pt-cool-rim', label: 'Cool Rim Light', pos: [-26, 20, 22], color: [0.35, 0.76, 1.0], intensity: 0.8, range: 60, enabled: true },
        ],
      }
    default:
      throw new Error(`Unknown studio lighting preset "${String(id)}". Valid presets: ${STUDIO_LIGHT_PRESETS.map((p) => p.id).join(', ')}`)
  }
}

function rotateXZ(p: readonly [number, number, number], cosA: number, sinA: number, scale: number, center: readonly [number, number, number]): [number, number, number] {
  const lx = p[0] * scale
  const ly = p[1] * scale
  const lz = p[2] * scale
  return [
    center[0] + lx * cosA - lz * sinA,
    center[1] + ly,
    center[2] + lx * sinA + lz * cosA,
  ]
}

/** Transforms stage-local tube specs into world-cell `TubeLightsConfig` anchored around `stageFloorCenter`. */
export function buildWorldTubeConfig(
  state: StudioLightingState,
  stageFloorCenter: readonly [number, number, number],
  assetSpanM = 4.6,
): TubeLightsConfig {
  const scale = clamp(assetSpanM / 4.6, 0.75, 2.6)
  const rad = (state.rigYawDeg * Math.PI) / 180
  const cosA = Math.cos(rad)
  const sinA = Math.sin(rad)
  const tubes: TubeLightSpec[] = state.tubes.map((src) => ({
    id: src.id,
    label: src.label,
    group: src.group,
    a: rotateXZ(src.a, cosA, sinA, scale, stageFloorCenter),
    b: rotateXZ(src.b, cosA, sinA, scale, stageFloorCenter),
    radius: src.radius * Math.max(0.85, Math.min(1.6, scale)),
    color: [src.color[0], src.color[1], src.color[2]],
    intensity: src.intensity,
    enabled: src.enabled,
  }))
  return {
    tubes,
    darkBackdrop: state.darkBackdrop,
    floorGloss: state.floorGloss,
    envDim: state.envDim,
    stageCenter: [stageFloorCenter[0], stageFloorCenter[1], stageFloorCenter[2]],
    fadeRadius: 230 * scale,
  }
}

/** Emits configured stage-local point lights into `march.localLights` (uses `LIGHT_CAR` so saturated neon colors are never damped). */
export function emitStudioPoints(
  state: StudioLightingState,
  stageFloorCenter: readonly [number, number, number],
  assetSpanM: number,
  sink: LocalLightSink,
): void {
  if (!state.points.length) return
  const scale = clamp(assetSpanM / 4.6, 0.75, 2.6)
  const rad = (state.rigYawDeg * Math.PI) / 180
  const cosA = Math.cos(rad)
  const sinA = Math.sin(rad)
  for (let i = 0; i < state.points.length; i++) {
    const pt = state.points[i]
    if (!pt.enabled || pt.intensity <= 0) continue
    const w = rotateXZ(pt.pos, cosA, sinA, scale, stageFloorCenter)
    // Keep range < 70 or use LIGHT_CAR so saturated studio colors bypass lights.ts's traffic-signal damper.
    sink.addPoint(w[0], w[1], w[2], pt.color[0] * pt.intensity, pt.color[1] * pt.intensity, pt.color[2] * pt.intensity, Math.max(10, pt.range * scale), 6, 1.0, 95, LIGHT_CAR)
  }
}

/** Converts hex `#rrggbb` to linear-ish RGB `[0..1, 0..1, 0..1]` for UI color pickers. */
export function hexToLinearRgb(hex: string): [number, number, number] {
  const clean = hex.replace(/^#/, '')
  const n = Number.parseInt(clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean, 16)
  if (!Number.isFinite(n)) return [1, 1, 1]
  const srgb = (c: number) => Math.pow(c / 255, 2.2)
  return [srgb((n >> 16) & 255), srgb((n >> 8) & 255), srgb(n & 255)]
}

/** Converts linear RGB `[0..1]` to `#rrggbb` for UI color pickers. */
export function linearRgbToHex(rgb: readonly [number, number, number]): string {
  const toByte = (v: number) => Math.round(Math.pow(clamp(v, 0, 1), 1 / 2.2) * 255).toString(16).padStart(2, '0')
  return `#${toByte(rgb[0])}${toByte(rgb[1])}${toByte(rgb[2])}`
}
