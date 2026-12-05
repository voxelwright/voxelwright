// The Studio lighting deck's pure values (#704): preset list, debug-view list and colour-picker conversions.
// Dependency-free on purpose: the Studio module server (studio/game-hub.mjs `studioModuleHandler`) answers only
// `page/studio/` and `kit/src/`, so `workbench-ext.ts` must reach these here and not through `../workbench.ts`
// (which pulls in hero-mesh, wasm and half the page). Type imports are erased and may point anywhere.
// Uses strictly erasable TypeScript syntax (Node stripTypeScriptTypes).
import type { PieceDebugView } from '../pieces.ts'

export type StudioLightPresetId =
  | 'nfs-white'
  | 'nfs-neon'
  | 'nfs-cyber'
  | 'zebra-tunnel'
  | 'sunlight'
  | 'golden-hour'
  | 'overcast'
  | 'street-night'

export interface StudioLightPresetMeta {
  id: StudioLightPresetId
  label: string
  description: string
  category: 'studio' | 'outdoor' | 'night'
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

export const WORKBENCH_DEBUG_VIEWS: readonly PieceDebugView[] = ['beauty', 'role', 'material', 'atlas', 'normal', 'deform']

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
  const toByte = (v: number) => Math.round(Math.pow(Math.max(0, Math.min(1, v)), 1 / 2.2) * 255).toString(16).padStart(2, '0')
  return `#${toByte(rgb[0])}${toByte(rgb[1])}${toByte(rgb[2])}`
}
