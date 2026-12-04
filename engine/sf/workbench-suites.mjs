// Built-in canonical Richter K3 17-shot Asset Workbench suites (#584).
// Matches exact presets, scenarios, and lighting names in `engine/page/workbench-vehicle.ts`
// and `engine/page/workbench-lights.ts`.
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export const DEFAULT_RICHTER_GLB = join(
  homedir(),
  '.village',
  'engine',
  'asset-bench',
  '2026-11-28-kill-test',
  'fal-out',
  'bmw-views2-colour.glb',
)

export const RICHTER_PODIUM_SHOTS = [
  { name: 'podium-white-3q', env: 'podium', light: 'nfs-white', scenario: 'pristine', preset: 'three-quarter' },
  { name: 'podium-white-front', env: 'podium', light: 'nfs-white', scenario: 'pristine', preset: 'front' },
  { name: 'podium-white-rear', env: 'podium', light: 'nfs-white', scenario: 'pristine', preset: 'rear' },
  { name: 'podium-white-side', env: 'podium', light: 'nfs-white', scenario: 'pristine', preset: 'side' },
  { name: 'podium-neon-rear', env: 'podium', light: 'nfs-neon', scenario: 'pristine', preset: 'close-rear' },
  { name: 'podium-headlight', env: 'podium', light: 'nfs-white', scenario: 'pristine', preset: 'close-front' },
  { name: 'podium-badge-front', env: 'podium', light: 'nfs-white', scenario: 'pristine', preset: 'close-badge-front' },
  { name: 'podium-badge-rear', env: 'podium', light: 'nfs-white', scenario: 'pristine', preset: 'close-badge-rear' },
  { name: 'podium-wheel', env: 'podium', light: 'nfs-white', scenario: 'pristine', preset: 'close-wheel' },
]

export const RICHTER_CITY_SHOTS = [
  { name: 'city-day-3q', env: 'city', light: 'sunlight', hour: 12.5, scenario: 'pristine', preset: 'three-quarter' },
  { name: 'city-night-front', env: 'city', scenario: 'night-front', preset: 'night-front' },
  { name: 'city-night-braking', env: 'city', scenario: 'night-braking', preset: 'night-braking' },
  { name: 'driver-seat', env: 'city', light: 'sunlight', hour: 12.5, scenario: 'driver-seat', preset: 'seat' },
]

export const RICHTER_TRACKB_SHOTS = [
  { name: 'trackb-crashed-fl', env: 'city', light: 'sunlight', hour: 12.5, scenario: 'crashed-fl', preset: 'close-front-left' },
  { name: 'trackb-sliced-engine', env: 'city', light: 'sunlight', hour: 12.5, scenario: 'sliced-engine', preset: 'engine-bay' },
  { name: 'trackb-wreck-front', env: 'city', light: 'sunlight', hour: 12.5, scenario: 'wreck', preset: 'wreck-front' },
  { name: 'trackb-wreck-rear', env: 'city', light: 'sunlight', hour: 12.5, scenario: 'wreck', preset: 'wreck-rear' },
]

export const WORKBENCH_SUITES = {
  'richter-podium': RICHTER_PODIUM_SHOTS,
  'richter-city': RICHTER_CITY_SHOTS,
  'richter-trackb': RICHTER_TRACKB_SHOTS,
  'richter-all': [...RICHTER_PODIUM_SHOTS, ...RICHTER_CITY_SHOTS, ...RICHTER_TRACKB_SHOTS],
}

export const RICHTER_SHOTS_BY_NAME = Object.fromEntries(
  WORKBENCH_SUITES['richter-all'].map((s) => [s.name, s]),
)

export const RICHTER_ROI_REF_SIZE = [1280, 720]

/**
 * Canonical 4x zoomed ROI crop boxes for Richter K3 Track A + Track B inspection (#584).
 * Coordinates are defined at 1280x720 and scaled proportionally if the capture viewport differs.
 */
export const RICHTER_ROI_CROPS = {
  'city-day-3q': [{ roi: 'day-bumper', x: 640, y: 440, w: 180, h: 110, scale: 4 }],
  'podium-white-front': [
    { roi: 'front-bumper', x: 335, y: 335, w: 610, h: 285, scale: 4 },
    { roi: 'headlight-l', x: 345, y: 350, w: 155, h: 105, scale: 4 },
    { roi: 'grille', x: 475, y: 375, w: 330, h: 130, scale: 4 },
  ],
  'podium-headlight': [
    { roi: 'headlight-l-3q', x: 470, y: 295, w: 175, h: 90, scale: 4 },
  ],
  'podium-wheel': [{ roi: 'wheel-corner', x: 620, y: 340, w: 260, h: 170, scale: 4 }],
  'podium-white-side': [{ roi: 'side-paint', x: 340, y: 270, w: 600, h: 220, scale: 4 }],
  'podium-white-rear': [
    { roi: 'rear-paint', x: 380, y: 200, w: 520, h: 320, scale: 4 },
    { roi: 'taillight-l', x: 295, y: 290, w: 210, h: 105, scale: 4 },
  ],
  'podium-neon-rear': [{ roi: 'neon-glass', x: 760, y: 170, w: 200, h: 140, scale: 4 }],
  'driver-seat': [
    { roi: 'seat-left', x: 0, y: 120, w: 240, h: 260, scale: 4 },
    { roi: 'seat-wheel', x: 180, y: 310, w: 460, h: 410, scale: 4 },
    { roi: 'seat-right', x: 1020, y: 380, w: 260, h: 340, scale: 4 },
  ],
  'podium-badge-front': [{ roi: 'badge-front', x: 480, y: 200, w: 320, h: 320, scale: 4 }],
  'podium-badge-rear': [{ roi: 'badge-rear', x: 480, y: 200, w: 320, h: 320, scale: 4 }],
  'city-night-front': [{ roi: 'night-road', x: 240, y: 320, w: 800, h: 360, scale: 4 }],
  'trackb-crashed-fl': [{ roi: 'b-crash', x: 360, y: 220, w: 560, h: 320, scale: 4 }],
  'trackb-sliced-engine': [{ roi: 'b-slice', x: 340, y: 210, w: 600, h: 320, scale: 4 }],
  'trackb-wreck-front': [{ roi: 'b-wfront', x: 180, y: 210, w: 920, h: 420, scale: 4 }],
  'trackb-wreck-rear': [{ roi: 'b-wrear', x: 220, y: 210, w: 860, h: 420, scale: 4 }],
}

/** Resolves canonical ROI crops for a shot name, proportionally scaled and clamped to `(width, height)`. */
export function resolveShotRoiCrops(shotName, width = RICHTER_ROI_REF_SIZE[0], height = RICHTER_ROI_REF_SIZE[1]) {
  const defs = RICHTER_ROI_CROPS[String(shotName)]
  if (!defs || !defs.length || !(width > 0) || !(height > 0)) return []
  const sx = width / RICHTER_ROI_REF_SIZE[0]
  const sy = height / RICHTER_ROI_REF_SIZE[1]
  return defs.map((d) => {
    const x = Math.max(0, Math.min(width - 1, Math.round(d.x * sx)))
    const y = Math.max(0, Math.min(height - 1, Math.round(d.y * sy)))
    const w = Math.max(1, Math.min(width - x, Math.round(d.w * sx)))
    const h = Math.max(1, Math.min(height - y, Math.round(d.h * sy)))
    return { roi: d.roi, x, y, w, h, scale: d.scale ?? 4 }
  })
}

export function resolveWorkbenchShot(name) {
  const shot = RICHTER_SHOTS_BY_NAME[String(name)]
  if (!shot) {
    throw new Error(`Unknown canonical shot "${name}". Available: ${Object.keys(RICHTER_SHOTS_BY_NAME).join(', ')}`)
  }
  return { ...shot }
}

/**
 * Resolves a named built-in suite (`richter-podium`, `richter-city`, `richter-trackb`, `richter-all`)
 * or a JSON spec file (`{ assetId?, glb?, shots: [...] }` or array of shot definitions),
 * optionally filtered by a comma-separated shot name list.
 */
export function resolveWorkbenchSuite(suiteOrPath, shotFilter = null) {
  let suiteName = String(suiteOrPath ?? 'richter-all').trim()
  let shots = null
  let assetId = 'suv'
  let glb = DEFAULT_RICHTER_GLB

  if (Object.prototype.hasOwnProperty.call(WORKBENCH_SUITES, suiteName)) {
    shots = WORKBENCH_SUITES[suiteName].map((s) => ({ ...s }))
  } else {
    const abs = resolve(suiteName)
    if (!existsSync(abs)) {
      throw new Error(`Unknown workbench suite or missing spec file "${suiteName}". Built-in suites: ${Object.keys(WORKBENCH_SUITES).join(', ')}`)
    }
    const raw = JSON.parse(readFileSync(abs, 'utf8'))
    if (Array.isArray(raw)) {
      shots = raw.map((s, idx) => ({ name: s.name ?? `shot-${idx + 1}`, ...s }))
    } else if (raw && typeof raw === 'object' && Array.isArray(raw.shots)) {
      shots = raw.shots.map((s, idx) => ({ name: s.name ?? `shot-${idx + 1}`, ...s }))
      if (typeof raw.assetId === 'string' && raw.assetId) assetId = raw.assetId
      if (typeof raw.glb === 'string' && raw.glb) glb = resolve(raw.glb)
      if (typeof raw.name === 'string' && raw.name) suiteName = raw.name
    } else {
      throw new Error(`Invalid workbench suite spec in ${abs}: expected JSON array or { shots: [...] }`)
    }
  }

  if (shotFilter) {
    const wanted = new Set(
      (Array.isArray(shotFilter) ? shotFilter : String(shotFilter).split(','))
        .map((s) => s.trim())
        .filter(Boolean),
    )
    const byName = new Map(shots.map((s) => [s.name, s]))
    const missing = [...wanted].filter((name) => !byName.has(name))
    if (missing.length) {
      throw new Error(`Shot(s) not found in suite "${suiteName}": ${missing.join(', ')}. Available: ${shots.map((s) => s.name).join(', ')}`)
    }
    shots = [...wanted].map((name) => byName.get(name))
  }

  if (!shots.length) {
    throw new Error(`Suite "${suiteName}" resolved to 0 shots`)
  }
  return { suite: suiteName, assetId, glb, shots }
}
