// Built-in Asset Workbench suites (#584): each hero's own suites and 4x crop boxes, from its entry in
// sf/hero-vehicles.ts (`workbench`), over the shared framings of sf/workbench-shots.ts. Names match the presets,
// scenarios and lights in `engine/page/workbench-vehicle.ts` and `engine/page/workbench-lights.ts`.
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { strobePhase, type StrobePhase } from '../page/workbench-camera.ts'
import { HERO_VEHICLES } from './hero-vehicles.ts'
import type { HeroVehicle, WorkbenchCrop, WorkbenchShot } from './shapes.ts'
import { CITY_SHOTS, NIGHT_SHOTS, PODIUM_SHOTS, ROI_REF_SIZE, TRACKB_SHOTS } from './workbench-shots.ts'

export { CITY_SHOTS, NIGHT_SHOTS, PODIUM_SHOTS, ROI_REF_SIZE, TRACKB_SHOTS }

/**
 * What a shot can say of its picture. The built-in suites say less (`WorkbenchShot`). A spec file is somebody's JSON
 * and is taken for this unchecked, but for its strobe: the page and `cmdShot` (sf/workbench.ts) refuse what they cannot use.
 */
export interface ShotSpec {
  /** `podium` or `city`. */
  env?: string
  light?: string
  hour?: number
  fog?: number
  rain?: number
  scenario?: string
  preset?: string
  /** The camera's place (metres), and its yaw and pitch. */
  at?: number[]
  look?: number[]
  fov?: number
  /** A paint of the car, by name or index. */
  variant?: string | number
  /** Linear RGB, 0 to 1: three numbers or `r,g,b`. */
  paint?: string | number[]
  strobe?: string
  probeSize?: number
  debug?: string
  crop?: string
  allowBlank?: boolean
}
interface NamedShot extends ShotSpec { name: string }
/** A shot of a suite, ready to be taken: it says how its strobes are pinned. */
export interface SuiteShot extends NamedShot { strobe: StrobePhase }
export interface ResolvedSuite { suite: string; assetId: string; glb: string; shots: SuiteShot[] }

/** The workbench's default asset when a suite names none: the Richter K3's source GLB. */
export const DEFAULT_HERO_GLB: string = HERO_VEHICLES.suv.glb

/** Every hero's built-in suites, by name. */
export const WORKBENCH_SUITES = Object.freeze(Object.fromEntries(Object.values<HeroVehicle>(HERO_VEHICLES).flatMap((h) => Object.entries(h.workbench.suites))))

/** The hero each built-in suite bakes and loads. */
export const WORKBENCH_SUITE_ASSETS = Object.freeze(Object.fromEntries(Object.values<HeroVehicle>(HERO_VEHICLES).flatMap((h) => Object.keys(h.workbench.suites).map((suite): [string, string] => [suite, h.id]))))

/**
 * Single shots by name (`--shot`): the shared framings, then each hero's own (its livery views). A shared name keeps
 * the shared framing, with no paint of its own.
 */
export const SHOTS_BY_NAME = Object.freeze(Object.fromEntries([
  ...Object.values<HeroVehicle>(HERO_VEHICLES).flatMap((h) => Object.values(h.workbench.suites).flat()),
  ...PODIUM_SHOTS, ...CITY_SHOTS, ...NIGHT_SHOTS, ...TRACKB_SHOTS,
].map((s): [string, Readonly<WorkbenchShot>] => [s.name, s])))

/**
 * The 4x crops of shot `shotName` on hero `assetId` (its entry's `workbench.crops`), scaled from `ROI_REF_SIZE` and
 * clamped to `(width, height)`; none for a shot it lists none for or an asset that is no hero. The asset is required:
 * the same framing lands on different parts of different cars.
 */
export function resolveShotRoiCrops(assetId: string, shotName: string, width = ROI_REF_SIZE[0], height = ROI_REF_SIZE[1]): Required<WorkbenchCrop>[] {
  if (typeof assetId !== 'string' || !assetId) throw new Error('resolveShotRoiCrops needs the asset id the shot was taken of')
  const crops: Readonly<HeroVehicle['workbench']['crops']> = Object.hasOwn(HERO_VEHICLES, assetId) ? HERO_VEHICLES[assetId].workbench.crops : {}
  const defs = Object.hasOwn(crops, String(shotName)) ? crops[String(shotName)] : null
  if (!defs || !defs.length || !(width > 0) || !(height > 0)) return []
  const sx = width / ROI_REF_SIZE[0]
  const sy = height / ROI_REF_SIZE[1]
  return defs.map((d) => {
    const x = Math.max(0, Math.min(width - 1, Math.round(d.x * sx)))
    const y = Math.max(0, Math.min(height - 1, Math.round(d.y * sy)))
    const w = Math.max(1, Math.min(width - x, Math.round(d.w * sx)))
    const h = Math.max(1, Math.min(height - y, Math.round(d.h * sy)))
    return { roi: d.roi, x, y, w, h, scale: d.scale ?? 4 }
  })
}

export function resolveWorkbenchShot(name: string): WorkbenchShot {
  const shot = Object.hasOwn(SHOTS_BY_NAME, String(name)) ? SHOTS_BY_NAME[String(name)] : null
  if (!shot) {
    throw new Error(`Unknown canonical shot "${name}". Available: ${Object.keys(SHOTS_BY_NAME).join(', ')}`)
  }
  return { ...shot }
}

/** A spec file that is no bare list of shots. Whoever wrote it may have left anything out. */
interface SuiteSpec { name?: unknown; assetId?: unknown; glb?: unknown; shots?: Partial<NamedShot>[] }

/**
 * Resolves a named built-in suite (any hero's: `richter-podium`, `richter-all`, `patrol-livery`, `patrol-all`, ...)
 * or a JSON spec file (`{ assetId?, glb?, shots: [...] }` or array of shot definitions),
 * optionally filtered by a comma-separated shot name list.
 */
export function resolveWorkbenchSuite(suiteOrPath: string, shotFilter: string | string[] | null = null): ResolvedSuite {
  let suiteName = String(suiteOrPath ?? 'richter-all').trim()
  let shots: NamedShot[] | null = null
  let assetId = 'suv'
  let glb = DEFAULT_HERO_GLB

  if (Object.prototype.hasOwnProperty.call(WORKBENCH_SUITES, suiteName)) {
    shots = WORKBENCH_SUITES[suiteName].map((s) => ({ ...s }))
    assetId = WORKBENCH_SUITE_ASSETS[suiteName] ?? 'suv'
    glb = HERO_VEHICLES[assetId].glb
  } else {
    const abs = resolve(suiteName)
    if (!existsSync(abs)) {
      throw new Error(`Unknown workbench suite or missing spec file "${suiteName}". Built-in suites: ${Object.keys(WORKBENCH_SUITES).join(', ')}`)
    }
    const raw: SuiteSpec | Partial<NamedShot>[] | null = JSON.parse(readFileSync(abs, 'utf8'))
    if (Array.isArray(raw)) {
      shots = raw.map((s, idx) => ({ name: s.name ?? `shot-${idx + 1}`, ...s }))
    } else if (raw && typeof raw === 'object' && Array.isArray(raw.shots)) {
      shots = raw.shots.map((s, idx) => ({ name: s.name ?? `shot-${idx + 1}`, ...s }))
      if (typeof raw.assetId === 'string' && raw.assetId) assetId = raw.assetId
      if (Object.hasOwn(HERO_VEHICLES, assetId)) glb = HERO_VEHICLES[assetId].glb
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
    shots = [...wanted].map((name) => byName.get(name)!)
  }

  if (!shots.length) {
    throw new Error(`Suite "${suiteName}" resolved to 0 shots`)
  }
  // Every shot carries the strobe phase it is taken in (#584), the default's name when its spec says none, and a name
  // that is no phase fails here, before any GPU time is spent.
  shots = shots.map((s) => ({ ...s, strobe: strobePhase(s.strobe) }))
  return { suite: suiteName, assetId, glb, shots: shots as SuiteShot[] }
}
