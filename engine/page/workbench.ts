import type { HeroHit, HeroInstance } from './hero-mesh.ts'
import { getActiveAppHsm } from '../runtime/app-hsm.ts'
import { heroFaceCovered } from './hero-vehicle.ts'
// Generalized Asset Workbench runtime (#630): hot-swappable inspection, false-color shader views,
// Pixel-to-Source 3D DDA picking + bake provenance join, and extensible asset-type adapters.
// Uses strictly erasable TypeScript syntax (Node stripTypeScriptTypes).
import { decodeSurface, faces as facesOf, thing as buildPiece } from './fine.ts'
import type { LocalLightSink } from './lights.ts'
import type { Piece, PieceDebugView, Pieces } from './pieces.ts'
import { clipFineSkin } from './skin-clip.ts'
import type { Born } from './told.ts'
import type { TubeLights } from './tube-lights.ts'
import { releaseBuffer } from './wasm.ts'
import { HUSK_PAINT_FINISHES, type HuskPaintOverride } from './husk-materials.ts'
import { lookAtCamera, presetCamera, sameCamera, type ShotCamera } from './workbench-camera.ts'
import { WORKBENCH_DEBUG_VIEWS } from './studio/workbench-presets.ts'
import type { ShaderProbeBreakdown } from './shader-probe.ts'
import {
  defaultWorkbenchKnobs,
  isWorkbenchKnobsNeutral,
  type WorkbenchKnobs,
  type WorkbenchKnobsGpu,
} from './workbench-knobs.ts'
import {
  STUDIO_LIGHT_PRESETS,
  buildPresetState,
  buildWorldTubeConfig,
  emitStudioPoints,
  hexToLinearRgb,
  linearRgbToHex,
  type StudioLightPresetId,
  type StudioLightPresetMeta,
  type StudioLightingPatch,
  type StudioLightingState,
  type StudioPointLightSpec,
  type StudioTubeLocalSpec,
} from './workbench-lights.ts'

export {
  WORKBENCH_DEBUG_VIEWS,
  STUDIO_LIGHT_PRESETS,
  hexToLinearRgb,
  linearRgbToHex,
  type StudioLightPresetId,
  type StudioLightPresetMeta,
  type StudioLightingPatch,
  type StudioLightingState,
  type StudioPointLightSpec,
  type StudioTubeLocalSpec,
}

const DETAIL_SIZE_W = 1416
const DETAIL_SIZE_H = 1040
const DETAIL_LAMPS_X = 1032
const DETAIL_LAMPS_Y = 656
const DETAIL_T = 4

const SLOTS: Record<'right' | 'left' | 'top' | 'front' | 'rear', readonly [number, number, number, number]> = {
  right: [0, 0, 1024, 320],
  left: [0, 328, 1024, 320],
  top: [0, 656, 1024, 384],
  front: [1032, 0, 384, 320],
  rear: [1032, 328, 384, 320],
}

const DEFAULT_MAT_NAMES = [
  'air', 'grass', 'dirt', 'stone', 'wood', 'leaves', 'asphalt', 'brick',
  'paint', 'plaster', 'tile', 'glass', 'steel', 'water', 'roof', 'lamp',
] as const

const CLS_NAMES: Record<number, string> = {
  0: 'PAINT',
  1: 'GLASS',
  2: 'TRIM',
  3: 'METAL',
  4: 'LAMP',
  5: 'BADGE',
  6: 'RUBBER',
  7: 'WHEEL',
  255: 'NONE',
}

export interface RunsData {
  palette: number[]
  runs: string
  roles?: string[]
}

export interface AssetLoadSpec {
  type?: string
  id?: string
  url?: string
  data?: unknown
  variant?: number | string
  at?: readonly [number, number, number]
  yaw?: number
  provenanceUrl?: string
}

export interface ProvenanceViewData {
  W: number
  H: number
  rgba: Uint8Array
  mr: Uint8Array
  cls: Uint8Array
  ruleId: Uint8Array
}

export interface ProvenanceData {
  version: number
  id?: string
  size?: [number, number, number]
  per?: number
  hasMR?: boolean
  ruleNames: string[]
  voxelRuleNames?: string[]
  voxelRule?: Uint8Array | null
  views: Record<string, ProvenanceViewData>
}

export interface InspectablePiece {
  piece: Piece
  kinds: Uint16Array
  size: [number, number, number]
  per: number
  low: [number, number, number]
  surface?: Uint32Array
  detailRgba?: Uint8ClampedArray
  detailSize?: readonly [number, number]
  label?: string
  roleOf?: (kind: number) => string
  provenance?: ProvenanceData | null
}

export interface AssetCameraPreset {
  name: string
  offset: readonly [number, number, number]
  lookOffset: readonly [number, number, number]
  fov?: number
  hour?: number
  seat?: boolean
}

export interface AssetPickResult {
  hit: boolean
  u?: number
  v?: number
  pieceIndex?: number
  label?: string
  distanceM?: number
  worldPos?: [number, number, number]
  localCell?: [number, number, number]
  cellKind?: number
  mat?: number
  colourIdx?: number
  polished?: boolean
  role?: string
  voxelRule?: string | null
  surfaceFairing?: string | null
  localNormal?: [number, number, number]
  smoothNormal?: [number, number, number]
  detailView?: 'front' | 'rear' | 'left' | 'right' | 'top' | null
  detailTexel?: [number, number] | null
  atlasPixel?: [number, number] | null
  detailRgba?: [number, number, number, number] | null
  lampRgb?: [number, number, number] | null
  detailCovered?: boolean
  depthOccluded?: boolean
  provenance?: {
    rawRgb: [number, number, number]
    rawAlpha: number
    metal: number
    rough: number
    classified: string
    ruleId: number
    rule: string
    neighbors3x3: string[][]
  } | null
  hero?: HeroHit
  shader?: ShaderProbeBreakdown | null
}

export interface AssetPickBoxQuery {
  box: readonly [number, number, number, number]
  grid?: number
}

export interface ChannelStats {
  min: number
  median: number
  max: number
}

export interface AssetBoxPickSummary {
  dominantMaterial: string | null
  dominantVoxelRule: string | null
  dominantAtlasRule: string | null
  dominantShaderSource: string | null
  hdrClippingFraction: number
  channels: {
    albedoLuma: ChannelStats
    roughness: ChannelStats
    diffuseLuma: ChannelStats
    clearcoatFactor: ChannelStats
    clearcoatLuma: ChannelStats
    envLuma: ChannelStats
    contactShadow: ChannelStats
    transmissionOpacity: ChannelStats
    voidFade: ChannelStats
    preTonemapHdrLuma: ChannelStats
  }
}

export interface AssetBoxPickResult {
  box: [number, number, number, number]
  grid: number
  sampleCount: number
  hitCount: number
  samples: AssetPickResult[]
  summary: AssetBoxPickSummary
}

export interface LoadedAssetHandle {
  type: string
  id: string
  variant: number
  variants: readonly string[]
  origin: [number, number, number]
  yaw: number
  boundsM: [number, number, number]
  /** Place a preloaded showroom car on its mark, or in its offstage bay (world cells). */
  setShowroomX?(x: number): void
  emitLampLights?(sink: LocalLightSink, phases: number): void
  inspectHero?(): readonly HeroInstance[]
  inspectPieces(): readonly InspectablePiece[]
  setVariant?(v: number | string): Promise<void> | void
  dispose(): Promise<void> | void
  meta?(): Record<string, unknown>
}

export interface AssetWorkbenchHost {
  readonly pieces: Pieces
  readonly pose: { x: number; y: number; z: number; yaw: number; pitch: number; tilt?: [number, number, number, number] }
  readonly canvas: HTMLCanvasElement
  view(): {
    eye: readonly [number, number, number]
    forward: readonly [number, number, number]
    right: readonly [number, number, number]
    up: readonly [number, number, number]
    tanHalf: number
  }
  groundAt?(xCells: number, zCells: number): number
  setHour?(h: number | null): void
  getHour?(): number | null
  setSunAngles?(azimuthDeg: number, elevationDeg: number): void
  setCloud?(v: number): void
  getCloud?(): number
  setRain?(r: number): void
  getRain?(): number
  setFog?(f: number): void
  getFog?(): number
  setWeather?(w: string): void
  setFov?(fov: number): void
  getFov?(): number
  tubeLights?: TubeLights
  knobs?: WorkbenchKnobsGpu
  onKnobsChange?(): void
  probePixels?(uvs: readonly (readonly [number, number])[]): Promise<ShaderProbeBreakdown[]>
  setWorkbenchLights?(fn: ((sink: LocalLightSink, phases: number) => void) | null): void
  setEnvironment?(env: 'podium' | 'city'): Promise<void> | void
  getEnvironment?(): 'podium' | 'city'
  clearStage?(): Promise<void> | void
  resetTaa?(): void
  smoothen?(kinds: Uint16Array, size: readonly [number, number, number], born: Born, timeoutMs?: number, surface?: Uint32Array): void
}

export interface AssetWorkbenchAdapter {
  type: string
  load(spec: AssetLoadSpec, host: AssetWorkbenchHost): Promise<LoadedAssetHandle>
  presets(handle: LoadedAssetHandle): readonly AssetCameraPreset[]
  actions?: Record<string, (handle: LoadedAssetHandle, params: Record<string, unknown>, host: AssetWorkbenchHost) => Promise<unknown> | unknown>
}

export interface WorkbenchStageShotOptions {
  variant?: number | string
  env?: 'podium' | 'city'
  scenario?: string
  light?: StudioLightPresetId
  rigYawDeg?: number
  hour?: number | null
  fog?: number
  rain?: number
  preset?: string
  at?: readonly [number, number, number]
  look?: readonly [number, number]
  lookAt?: readonly [number, number, number]
  fov?: number
}

export interface AssetWorkbench {
  registerAdapter(adapter: AssetWorkbenchAdapter): void
  adapters(): string[]
  load(spec: AssetLoadSpec): Promise<Record<string, unknown>>
  preloadShowroom(urls: string[], unavailable: (url: string, error: unknown) => void): Promise<(url: string) => void>
  hotSwap(spec: AssetLoadSpec): Promise<Record<string, unknown>>
  bakeAndSwap(opts: Record<string, unknown>): Promise<Record<string, unknown>>
  patchMaskAndSwap(opts: Record<string, unknown>): Promise<Record<string, unknown>>
  unload(): Promise<void>
  setVariant(v: number | string): Promise<Record<string, unknown>>
  setLighting(opts: StudioLightingPatch): Promise<Record<string, unknown>>
  getLighting(): StudioLightingState
  lightPresets(): readonly StudioLightPresetMeta[]
  setEnvironment(env: 'podium' | 'city'): Promise<Record<string, unknown>>
  getEnvironment(): 'podium' | 'city'
  setDebugView(mode: PieceDebugView): PieceDebugView
  setCamera(presetOrPose: string | { preset?: string; at?: readonly [number, number, number]; look?: readonly [number, number]; lookAt?: readonly [number, number, number]; fov?: number }): Promise<Record<string, unknown>>
  /** Orbit the camera around the loaded asset: drag deltas in degrees, `zoom` multiplies the distance; `reset` starts from the current eye. */
  orbit(opts: { dAzimuthDeg?: number; dElevationDeg?: number; zoom?: number; reset?: boolean; preserveFraming?: boolean }): { azimuthDeg: number; elevationDeg: number; distanceM: number } | null
  stageShot(opts: WorkbenchStageShotOptions): Promise<Record<string, unknown>>
  action(name: string, params?: Record<string, unknown>): Promise<unknown>
  pick(u?: number, v?: number): Promise<AssetPickResult>
  pick(query: AssetPickBoxQuery): Promise<AssetBoxPickResult>
  pick(uOrQuery?: number | AssetPickBoxQuery, v?: number): Promise<AssetPickResult | AssetBoxPickResult>
  getKnobs(): WorkbenchKnobs
  patchKnobs(patch: Record<string, unknown>): Promise<WorkbenchKnobs>
  resetKnobs(): Promise<WorkbenchKnobs>
  status(): Record<string, unknown>
  presets(): readonly AssetCameraPreset[]
  getSourceDisplay?(): boolean
  /** The drawn copy: `full`, `300k`, `150k`, `60k`, or `url` for a pack URL override (#947). */
  getSourceLevel?(): string
  /** `choice` is a level (`full`, `300k`, `150k`, `60k`) or a pack URL; absent keeps the current level. */
  setSourceDisplay?(on: boolean, choice?: string): Promise<boolean>
  /** A generated car that is not in the registry, drawn where the staged car stands (#961, dev only). */
  getHuskDisplay?(): boolean
  getHuskName?(): string
  /** `name` picks `<workbench dir>/husk/<name>.bin`; absent keeps the loaded one (or `?husk=`). */
  setHuskDisplay?(on: boolean, name?: string, reload?: boolean): Promise<boolean>
  previewMaterial?(edit: import('../shader/preview.ts').PreviewEdit): Promise<import('../shader/preview.ts').PreviewResult>
  cancelMaterial?(clear?: boolean): void
  shaderEditor?(ctx: import('./studio/types.ts').StudioCtx): Promise<HTMLElement>
  inspectMaterial?: import('./husk-view.ts').HuskView['inspectMaterial']
  materialRevision?(): string | null
  setHuskPaint?(paint: HuskPaintOverride | null): boolean
  setHuskLamps?(head: number, brake: number): boolean
}

/** Decodes base64 unsigned-LEB128 RLE palette runs into a dense typed array. */
export function unrunCells<T extends Int32Array | Uint16Array>(
  r: { palette: number[]; runs: string },
  n: number,
  As: { new (n: number): T },
  paletteCounts?: Uint32Array,
): T {
  const bytes = Uint8Array.from(atob(r.runs), (c) => c.charCodeAt(0))
  const out = new As(n)
  let at = 0
  let i = 0
  const leb = () => {
    let v = 0
    let shift = 1
    let b = 0
    do {
      b = bytes[i++]
      v += (b & 127) * shift
      shift *= 128
    } while ((b & 128) !== 0 && i < bytes.length)
    return v
  }
  while (i < bytes.length) {
    const count = leb()
    const index = leb()
    const kind = r.palette[index]
    if (at + count > n || kind === undefined) throw new Error('workbench asset runs do not fit bounds')
    if (paletteCounts) paletteCounts[index] += count
    out.fill(kind, at, at + count)
    at += count
  }
  if (at !== n) throw new Error(`workbench asset runs decoded ${at} cells, expected ${n}`)
  return out
}

/** Decodes a PNG data-URL, raw base64 string, or URL into an ImageBitmap plus CPU RGBA bytes for picking. */
export async function decodeImageRgba(pngSource: string): Promise<{
  bitmap: ImageBitmap
  rgba: Uint8ClampedArray
  width: number
  height: number
}> {
  const src = pngSource.startsWith('data:') || pngSource.startsWith('http') || pngSource.startsWith('/') || pngSource.startsWith('blob:')
    ? pngSource
    : `data:image/png;base64,${pngSource}`
  const blob = await fetch(src).then((r) => {
    if (!r.ok) throw new Error(`detail png fetch failed (${r.status})`)
    return r.blob()
  })
  const bitmap = await createImageBitmap(blob, { premultiplyAlpha: 'premultiply' })
  const unpremul = await createImageBitmap(blob, { premultiplyAlpha: 'none' })
  const c = new OffscreenCanvas(unpremul.width, unpremul.height)
  const ctx = c.getContext('2d')
  if (!ctx) throw new Error('2d context unavailable for detail atlas decode')
  ctx.drawImage(unpremul, 0, 0)
  const imgData = ctx.getImageData(0, 0, unpremul.width, unpremul.height)
  unpremul.close()
  return { bitmap, rgba: imgData.data, width: imgData.width, height: imgData.height }
}

/** Fetches optional `.prov.json` + `.prov.bin` provenance sidecar produced by `sf/bake-mesh.mjs`. Returns null when absent. */
export async function fetchProvenance(urlOrStem: string): Promise<ProvenanceData | null> {
  if (!urlOrStem) return null
  const stem = urlOrStem.replace(/\.(json|prov\.json|prov\.bin)(\?.*)?$/, '')
  const jsonUrl = `${stem}.prov.json`
  const binUrl = `${stem}.prov.bin`
  try {
    const [jr, br] = await Promise.all([fetch(jsonUrl), fetch(binUrl)])
    if (!jr.ok || !br.ok) return null
    const meta = (await jr.json()) as {
      version?: number
      id?: string
      size?: [number, number, number]
      per?: number
      hasMR?: boolean
      ruleNames?: string[]
      voxelRuleNames?: string[]
      voxelRules?: { offset: number; len: number; size?: [number, number, number] }
      views?: Record<string, { W: number; H: number; offset: number; len: number }>
    }
    const buf = new Uint8Array(await br.arrayBuffer())
    const views: Record<string, ProvenanceViewData> = {}
    for (const [name, info] of Object.entries(meta.views ?? {})) {
      const n = info.len | 0
      let at = info.offset | 0
      const rgba = buf.subarray(at, at + n * 4); at += n * 4
      const mr = buf.subarray(at, at + n * 4); at += n * 4
      const cls = buf.subarray(at, at + n); at += n
      const ruleId = buf.subarray(at, at + n)
      views[name] = { W: info.W, H: info.H, rgba, mr, cls, ruleId }
    }
    const voxelRule = meta.voxelRules && meta.voxelRules.len > 0
      ? buf.subarray(meta.voxelRules.offset | 0, (meta.voxelRules.offset | 0) + (meta.voxelRules.len | 0))
      : null
    return {
      version: meta.version ?? 1,
      id: meta.id,
      size: meta.size,
      per: meta.per,
      hasMR: meta.hasMR,
      ruleNames: Array.isArray(meta.ruleNames) ? meta.ruleNames : [],
      ...(Array.isArray(meta.voxelRuleNames) ? { voxelRuleNames: meta.voxelRuleNames } : {}),
      voxelRule,
      views,
    }
  } catch {
    return null
  }
}

/** Unfolds a packed smooth word (`pieces.ts` octahedral 10+10 encoding) into a unit local normal. */
export function unfoldSmoothNormal(word: number): [number, number, number] {
  const fx = ((word & 1023) / 1022) * 2 - 1
  const fy = (((word >>> 10) & 1023) / 1022) * 2 - 1
  let nx = fx
  let ny = fy
  let nz = 1 - Math.abs(fx) - Math.abs(fy)
  const t = Math.max(-nz, 0)
  nx += nx >= 0 ? -t : t
  ny += ny >= 0 ? -t : t
  const len = Math.hypot(nx, ny, nz) || 1
  return [nx / len, ny / len, nz / len]
}

function rotateByQuat(q: readonly [number, number, number, number], v: readonly [number, number, number]): [number, number, number] {
  const [qx, qy, qz, qw] = q
  const tx = 2 * (qy * v[2] - qz * v[1])
  const ty = 2 * (qz * v[0] - qx * v[2])
  const tz = 2 * (qx * v[1] - qy * v[0])
  return [
    v[0] + qw * tx + (qy * tz - qz * ty),
    v[1] + qw * ty + (qz * tx - qx * tz),
    v[2] + qw * tz + (qx * ty - qy * tx),
  ]
}

function lookupSurfaceWord(surface: Uint32Array | undefined, cornerIdx: number): number {
  if (!surface || surface.length < 2) return 0
  let lo = 0
  let hi = (surface.length >>> 1) - 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const c = surface[mid * 2]
    if (c === cornerIdx) return surface[mid * 2 + 1]
    if (c < cornerIdx) lo = mid + 1
    else hi = mid - 1
  }
  return 0
}

function sampleFaceSmoothNormal(
  surface: Uint32Array | undefined,
  size: readonly [number, number, number],
  vx: number,
  vy: number,
  vz: number,
  faceNormal: readonly [number, number, number],
): [number, number, number] {
  if (!surface || !surface.length) return [faceNormal[0], faceNormal[1], faceNormal[2]]
  const [w, h, d] = size
  const sx = w + 1
  const sz = d + 1
  const corners: [number, number, number][] = []
  if (faceNormal[0] !== 0) {
    const cx = faceNormal[0] > 0 ? vx + 1 : vx
    corners.push([cx, vy, vz], [cx, vy + 1, vz], [cx, vy, vz + 1], [cx, vy + 1, vz + 1])
  } else if (faceNormal[1] !== 0) {
    const cy = faceNormal[1] > 0 ? vy + 1 : vy
    corners.push([vx, cy, vz], [vx + 1, cy, vz], [vx, cy, vz + 1], [vx + 1, cy, vz + 1])
  } else {
    const cz = faceNormal[2] > 0 ? vz + 1 : vz
    corners.push([vx, vy, cz], [vx + 1, vy, cz], [vx, vy + 1, cz], [vx + 1, vy + 1, cz])
  }
  let ax = 0
  let ay = 0
  let az = 0
  let count = 0
  for (const [cx, cy, cz] of corners) {
    if (cx < 0 || cx > w || cy < 0 || cy > h || cz < 0 || cz > d) continue
    const word = lookupSurfaceWord(surface, (cy * sz + cz) * sx + cx)
    if ((word >>> 31) === 0) continue
    const [nx, ny, nz] = unfoldSmoothNormal(word)
    ax += nx
    ay += ny
    az += nz
    count++
  }
  if (!count) return [faceNormal[0], faceNormal[1], faceNormal[2]]
  const len = Math.hypot(ax, ay, az) || 1
  return [ax / len, ay / len, az / len]
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))
const smoothstep = (e0: number, e1: number, x: number) => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1)
  return t * t * (3 - 2 * t)
}

/** Exact CPU mirror of `pieces.ts` `detailAt` for a local point and smooth normal on a piece. */
export function sampleDetailAtlasAt(
  localPos: readonly [number, number, number],
  localNormal: readonly [number, number, number],
  piece: Pick<Piece, 'texOffset' | 'detailSpan' | 'detail'>,
  size: readonly [number, number, number],
  per: number,
  detailRgba: Uint8ClampedArray | undefined,
  detailSize: readonly [number, number] = [DETAIL_SIZE_W, DETAIL_SIZE_H],
): {
  view: 'front' | 'rear' | 'left' | 'right' | 'top' | null
  texel: [number, number] | null
  atlasPixel: [number, number] | null
  rgba: [number, number, number, number] | null
  lampRgb: [number, number, number] | null
  covered: boolean
  depthOccluded: boolean
} {
  const empty = { view: null, texel: null, atlasPixel: null, rgba: null, lampRgb: null, covered: false, depthOccluded: false }
  if (!detailRgba || !detailRgba.length) return empty
  const off = piece.texOffset ?? [0, 0, 0]
  const texPerCell = piece.detail && piece.detail >= 64 ? (piece.detail & 63) : Math.round(16 / Math.max(1, per))
  const px = (localPos[0] + off[0]) * texPerCell
  const py = (localPos[1] + off[1]) * texPerCell
  const pz = (localPos[2] + off[2]) * texPerCell
  const full = piece.detailSpan ?? size
  const farX = full[0] * texPerCell
  const farY = full[1] * texPerCell
  const farZ = full[2] * texPerCell
  const nl = Math.hypot(localNormal[0], localNormal[1], localNormal[2]) || 1
  const nx = localNormal[0] / nl
  const ny = localNormal[1] / nl
  const nz = localNormal[2] / nl

  const wx = Math.abs(nz) ** 6
  const wy = Math.max(ny, 0) ** 6
  const wz = Math.max(nx, 0) ** 6
  const ww = Math.max(-nx, 0) ** 6
  const sum = wx + wy + wz + ww
  if (sum < 0.0001) return empty

  const cropped = piece.texOffset !== undefined || (full[0] !== size[0] || full[1] !== size[1] || full[2] !== size[2])
  const W = detailSize[0]
  const H = detailSize[1]

  const sampleView = (
    name: 'front' | 'rear' | 'left' | 'right' | 'top',
    atX: number,
    atY: number,
    deep: number,
    weight: number,
  ) => {
    const [sx, sy, sw, sh] = SLOTS[name]
    const cx = clamp(atX, 0.5, sw - 0.5)
    const cy = clamp(atY, 0.5, sh - 0.5)
    const ax = clamp(Math.floor(sx + cx), 0, W - 1)
    const ay = clamp(Math.floor(sy + cy), 0, H - 1)
    const o = (ay * W + ax) * 4
    const lx = clamp(Math.floor(DETAIL_LAMPS_X + (sx + clamp(atX, 2, sw - 2)) * 0.25), 0, W - 1)
    const ly = clamp(Math.floor(DETAIL_LAMPS_Y + (sy + clamp(atY, 2, sh - 2)) * 0.25), 0, H - 1)
    const lo = (ly * W + lx) * 4
    const lampR = detailRgba[lo] ?? 0
    const lampG = detailRgba[lo + 1] ?? 0
    const lampB = detailRgba[lo + 2] ?? 0
    const seen = cropped ? 1 : 1 - smoothstep(3.5, 5.5, deep - lampB)
    return {
      name,
      tx: clamp(Math.floor(atX), 0, sw - 1),
      ty: clamp(Math.floor(atY), 0, sh - 1),
      ax,
      ay,
      rgba: [detailRgba[o], detailRgba[o + 1], detailRgba[o + 2], detailRgba[o + 3]] as [number, number, number, number],
      lampRgb: [lampR, lampG, lampB] as [number, number, number],
      seen,
      rawWeight: weight,
      by: weight * seen,
    }
  }

  const candidates = [
    wx > 0.02 * sum ? sampleView(nz > 0 ? 'right' : 'left', px, py, (nz > 0 ? farZ - pz : pz) * 0.25, wx) : null,
    wy > 0.02 * sum ? sampleView('top', px, pz, (farY - py) * 0.25, wy) : null,
    wz > 0.02 * sum ? sampleView('front', pz, py, (farX - px) * 0.25, wz) : null,
    ww > 0.02 * sum ? sampleView('rear', pz, py, px * 0.25, ww) : null,
  ].filter((c): c is NonNullable<typeof c> => c !== null)

  if (!candidates.length) return empty
  let best = candidates[0]
  for (let i = 1; i < candidates.length; i++) {
    if (candidates[i].by > best.by || (candidates[i].by === best.by && candidates[i].rawWeight > best.rawWeight)) {
      best = candidates[i]
    }
  }
  const allBy = candidates.reduce((s, c) => s + c.by, 0)
  return {
    view: best.name,
    texel: [best.tx, best.ty],
    atlasPixel: [best.ax, best.ay],
    rgba: best.rgba,
    lampRgb: best.lampRgb,
    covered: best.rgba[3] > 2,
    depthOccluded: allBy < 0.02 * sum || best.seen < 0.5,
  }
}

function joinProvenance(
  prov: ProvenanceData | null | undefined,
  view: 'front' | 'rear' | 'left' | 'right' | 'top' | null,
  texel: readonly [number, number] | null,
): AssetPickResult['provenance'] {
  if (!prov || !view || !texel) return null
  const vd = prov.views[view]
  if (!vd) return null
  const [tx, ty] = texel
  if (tx < 0 || tx >= vd.W || ty < 0 || ty >= vd.H) return null
  const idx = ty * vd.W + tx
  const ro = idx * 4
  const ruleId = vd.ruleId[idx] ?? 0
  const cls = vd.cls[idx] ?? 255
  const neighbors3x3: string[][] = []
  for (let dy = 1; dy >= -1; dy--) {
    const row: string[] = []
    for (let dx = -1; dx <= 1; dx++) {
      const nx = tx + dx
      const ny = ty + dy
      if (nx < 0 || nx >= vd.W || ny < 0 || ny >= vd.H) {
        row.push('OOB')
      } else {
        const c = vd.cls[ny * vd.W + nx] ?? 255
        row.push(CLS_NAMES[c] ?? `CLS_${c}`)
      }
    }
    neighbors3x3.push(row)
  }
  return {
    rawRgb: [vd.rgba[ro] ?? 0, vd.rgba[ro + 1] ?? 0, vd.rgba[ro + 2] ?? 0],
    rawAlpha: vd.rgba[ro + 3] ?? 0,
    metal: vd.mr[ro] ?? 0,
    rough: vd.mr[ro + 1] ?? 0,
    classified: CLS_NAMES[cls] ?? `CLS_${cls}`,
    ruleId,
    rule: prov.ruleNames[ruleId] ?? `rule_${ruleId}`,
    neighbors3x3,
  }
}

function joinVoxelRule(
  prov: ProvenanceData | null | undefined,
  cell: readonly [number, number, number],
  pieceSize: readonly [number, number, number],
  texOffset?: readonly [number, number, number],
): { voxelRule: string | null; surfaceFairing: string | null } {
  if (!prov?.voxelRule || !prov.size) return { voxelRule: null, surfaceFairing: null }
  const [pw, ph, pd] = prov.size
  const ox = Math.round(texOffset?.[0] ?? 0)
  const oy = Math.round(texOffset?.[1] ?? 0)
  const oz = Math.round(texOffset?.[2] ?? 0)
  const x = cell[0] + ox
  const y = cell[1] + oy
  const z = cell[2] + oz
  if (x < 0 || y < 0 || z < 0 || x >= pw || y >= ph || z >= pd) {
    if (pieceSize[0] !== pw || pieceSize[1] !== ph || pieceSize[2] !== pd) {
      return { voxelRule: null, surfaceFairing: null }
    }
    return { voxelRule: null, surfaceFairing: null }
  }
  const code = prov.voxelRule[(y * pd + z) * pw + x] ?? 0
  const rid = code & 63
  const voxelRule = prov.voxelRuleNames?.[rid] ?? (rid > 0 ? `voxel_rule_${rid}` : 'air')
  const fairTags: string[] = []
  if ((code & 64) !== 0) fairTags.push('glass-corner-fair')
  if ((code & 128) !== 0) fairTags.push('cabin-interior-fair')
  return { voxelRule, surfaceFairing: fairTags.length ? fairTags.join('+') : null }
}

const rgbLuma = (rgb: readonly [number, number, number]) => 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]
const r4 = (v: number) => Number((Number.isFinite(v) ? v : 0).toFixed(4))

function channelStats(values: number[]): ChannelStats {
  if (!values.length) return { min: 0, median: 0, max: 0 }
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length >>> 1
  const med = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) * 0.5
  return { min: r4(sorted[0]), median: r4(med), max: r4(sorted[sorted.length - 1]) }
}

function dominantKey(items: (string | null | undefined)[]): string | null {
  const counts = new Map<string, number>()
  for (const it of items) {
    if (!it) continue
    counts.set(it, (counts.get(it) ?? 0) + 1)
  }
  let best: string | null = null
  let bestC = 0
  for (const [k, c] of counts) {
    if (c > bestC || (c === bestC && best !== null && k < best)) {
      best = k
      bestC = c
    }
  }
  return best
}

/** Summarizes a box pick's samples into dominant material/tagger rule, channel min/median/max, and HDR clipping fraction. */
export function summarizeBoxPick(samples: readonly AssetPickResult[]): AssetBoxPickSummary {
  const withShader = samples.filter((s) => s.shader != null)
  const clipped = withShader.filter((s) => s.shader!.hdrClipped).length
  return {
    dominantMaterial: dominantKey(samples.map((s) => s.role ?? s.shader?.source ?? null)),
    dominantVoxelRule: dominantKey(samples.map((s) => s.voxelRule ?? null)),
    dominantAtlasRule: dominantKey(samples.map((s) => s.provenance?.rule ?? null)),
    dominantShaderSource: dominantKey(withShader.map((s) => s.shader!.source)),
    hdrClippingFraction: withShader.length ? r4(clipped / withShader.length) : 0,
    channels: {
      albedoLuma: channelStats(withShader.map((s) => rgbLuma(s.shader!.albedo))),
      roughness: channelStats(withShader.map((s) => s.shader!.roughness)),
      diffuseLuma: channelStats(withShader.map((s) => rgbLuma(s.shader!.diffuse))),
      clearcoatFactor: channelStats(withShader.map((s) => s.shader!.clearcoat.factor)),
      clearcoatLuma: channelStats(withShader.map((s) => rgbLuma(s.shader!.clearcoat.rgb))),
      envLuma: channelStats(withShader.map((s) => rgbLuma(s.shader!.env))),
      contactShadow: channelStats(withShader.map((s) => s.shader!.contactShadow)),
      transmissionOpacity: channelStats(withShader.map((s) => s.shader!.transmission.opacity)),
      voidFade: channelStats(withShader.map((s) => s.shader!.voidFade)),
      preTonemapHdrLuma: channelStats(withShader.map((s) => rgbLuma(s.shader!.preTonemapHdr))),
    },
  }
}

/** Builds normalized `(u, v)` sample grid points for a box query `[u0, v0, u1, v1]` with `grid x grid` points (clamped 1..8). */
export function buildBoxSampleGrid(box: readonly [number, number, number, number], grid = 5): {
  box: [number, number, number, number]
  grid: number
  uvs: [number, number][]
} {
  const u0 = clamp(Math.min(box[0], box[2]), 0, 1)
  const v0 = clamp(Math.min(box[1], box[3]), 0, 1)
  const u1 = clamp(Math.max(box[0], box[2]), 0, 1)
  const v1 = clamp(Math.max(box[1], box[3]), 0, 1)
  const g = Math.max(1, Math.min(8, Math.round(Number(grid) || 5)))
  const uvs: [number, number][] = []
  for (let iy = 0; iy < g; iy++) {
    const ty = g === 1 ? 0.5 : iy / (g - 1)
    const v = v0 + (v1 - v0) * ty
    for (let ix = 0; ix < g; ix++) {
      const tx = g === 1 ? 0.5 : ix / (g - 1)
      const u = u0 + (u1 - u0) * tx
      uvs.push([r4(u), r4(v)])
    }
  }
  return { box: [r4(u0), r4(v0), r4(u1), r4(v1)], grid: g, uvs }
}

/** Exact CPU 3D Amanatides-Woo DDA raycast against loaded fine pieces + smooth normal & provenance join. */
export function pickFinePieces(
  rayOriginCells: readonly [number, number, number],
  rayDir: readonly [number, number, number],
  items: readonly InspectablePiece[],
): AssetPickResult {
  const dirLen = Math.hypot(rayDir[0], rayDir[1], rayDir[2]) || 1
  const rdx = rayDir[0] / dirLen
  const rdy = rayDir[1] / dirLen
  const rdz = rayDir[2] / dirLen
  let bestT = Infinity
  let bestHit: AssetPickResult = { hit: false }

  for (let pieceIndex = 0; pieceIndex < items.length; pieceIndex++) {
    const item = items[pieceIndex]
    const cell = item.piece.cell
    if (!(cell > 0)) continue
    const [sx, sy, sz] = item.size
    if (item.kinds.length < sx * sy * sz) continue

    const q = item.piece.rot
    const invQ: [number, number, number, number] = [-q[0], -q[1], -q[2], q[3]]
    const com = item.piece.born.com
    const rel = rotateByQuat(invQ, [
      rayOriginCells[0] - item.piece.pos[0],
      rayOriginCells[1] - item.piece.pos[1],
      rayOriginCells[2] - item.piece.pos[2],
    ])
    const ox = rel[0] / cell + com[0]
    const oy = rel[1] / cell + com[1]
    const oz = rel[2] / cell + com[2]
    const ldir = rotateByQuat(invQ, [rdx, rdy, rdz])
    const [dx, dy, dz] = ldir

    const invX = dx !== 0 ? 1 / dx : 1e30
    const invY = dy !== 0 ? 1 / dy : 1e30
    const invZ = dz !== 0 ? 1 / dz : 1e30

    const tx0 = (0 - ox) * invX, tx1 = (sx - ox) * invX
    const ty0 = (0 - oy) * invY, ty1 = (sy - oy) * invY
    const tz0 = (0 - oz) * invZ, tz1 = (sz - oz) * invZ
    const tminX = Math.min(tx0, tx1), tmaxX = Math.max(tx0, tx1)
    const tminY = Math.min(ty0, ty1), tmaxY = Math.max(ty0, ty1)
    const tminZ = Math.min(tz0, tz1), tmaxZ = Math.max(tz0, tz1)
    const tEnter = Math.max(0, tminX, tminY, tminZ)
    const tExit = Math.min(tmaxX, tmaxY, tmaxZ)
    if (tExit < tEnter) continue

    const eps = 1e-4
    const startT = Math.max(0, tEnter + eps)
    let x = clamp(Math.floor(ox + dx * startT), 0, sx - 1)
    let y = clamp(Math.floor(oy + dy * startT), 0, sy - 1)
    let z = clamp(Math.floor(oz + dz * startT), 0, sz - 1)

    const stepX = dx >= 0 ? 1 : -1
    const stepY = dy >= 0 ? 1 : -1
    const stepZ = dz >= 0 ? 1 : -1
    const tDeltaX = dx !== 0 ? Math.abs(1 / dx) : 1e30
    const tDeltaY = dy !== 0 ? Math.abs(1 / dy) : 1e30
    const tDeltaZ = dz !== 0 ? Math.abs(1 / dz) : 1e30
    let tMaxX = dx !== 0 ? (((x + (stepX > 0 ? 1 : 0)) - ox) / dx) : 1e30
    let tMaxY = dy !== 0 ? (((y + (stepY > 0 ? 1 : 0)) - oy) / dy) : 1e30
    let tMaxZ = dz !== 0 ? (((z + (stepZ > 0 ? 1 : 0)) - oz) / dz) : 1e30

    let enterAxis = 0
    if (tminY >= tminX && tminY >= tminZ) enterAxis = 1
    else if (tminZ >= tminX && tminZ >= tminY) enterAxis = 2
    let lastAxis = enterAxis
    let hitT = tEnter
    let hitKind = 0
    let previousKind = 0

    const maxSteps = sx + sy + sz + 8
    for (let s = 0; s < maxSteps; s++) {
      const k = item.kinds[(y * sz + z) * sx + x]
      if (k !== 0 && (!item.piece.hero || (hitT > 0 && previousKind === 0
          && !heroFaceCovered(item.piece, x, y, z, lastAxis, ldir[lastAxis] < 0 ? 1 : 0, k)))) {
        hitKind = k
        break
      }
      previousKind = k
      if (tMaxX < tMaxY) {
        if (tMaxX < tMaxZ) {
          hitT = tMaxX
          x += stepX
          tMaxX += tDeltaX
          lastAxis = 0
        } else {
          hitT = tMaxZ
          z += stepZ
          tMaxZ += tDeltaZ
          lastAxis = 2
        }
      } else if (tMaxY < tMaxZ) {
        hitT = tMaxY
        y += stepY
        tMaxY += tDeltaY
        lastAxis = 1
      } else {
        hitT = tMaxZ
        z += stepZ
        tMaxZ += tDeltaZ
        lastAxis = 2
      }
      if (x < 0 || x >= sx || y < 0 || y >= sy || z < 0 || z >= sz || hitT > tExit + 1e-3) break
    }

    if (!hitKind) continue
    const worldCellsDist = hitT * cell
    if (worldCellsDist >= bestT) continue
    bestT = worldCellsDist

    const localPos: [number, number, number] = [ox + dx * hitT, oy + dy * hitT, oz + dz * hitT]
    const localNormal: [number, number, number] = lastAxis === 0
      ? [-stepX, 0, 0]
      : lastAxis === 1
        ? [0, -stepY, 0]
        : [0, 0, -stepZ]
    const smoothNormal = sampleFaceSmoothNormal(item.surface, item.size, x, y, z, localNormal)
    const detail = sampleDetailAtlasAt(localPos, smoothNormal, item.piece, item.size, item.per, item.detailRgba, item.detailSize)
    const worldLocal = rotateByQuat(q, [(localPos[0] - com[0]) * cell, (localPos[1] - com[1]) * cell, (localPos[2] - com[2]) * cell])
    const worldPos: [number, number, number] = [
      Number((item.piece.pos[0] + worldLocal[0]).toFixed(3)),
      Number((item.piece.pos[1] + worldLocal[1]).toFixed(3)),
      Number((item.piece.pos[2] + worldLocal[2]).toFixed(3)),
    ]
    const mat = hitKind & 15
    const role = item.roleOf?.(hitKind) ?? DEFAULT_MAT_NAMES[mat] ?? `mat_${mat}`
    const voxTag = joinVoxelRule(item.provenance, [x, y, z], item.size, item.piece.texOffset)
    bestHit = {
      hit: true,
      pieceIndex,
      label: item.label,
      distanceM: Number((worldCellsDist / 10).toFixed(3)),
      worldPos,
      localCell: [x, y, z],
      cellKind: hitKind,
      mat,
      colourIdx: (hitKind >>> 8) & 255,
      polished: (hitKind & 128) !== 0,
      role,
      voxelRule: voxTag.voxelRule,
      ...(voxTag.surfaceFairing ? { surfaceFairing: voxTag.surfaceFairing } : {}),
      localNormal,
      smoothNormal: [
        Number(smoothNormal[0].toFixed(4)),
        Number(smoothNormal[1].toFixed(4)),
        Number(smoothNormal[2].toFixed(4)),
      ],
      detailView: detail.view,
      detailTexel: detail.texel,
      atlasPixel: detail.atlasPixel,
      detailRgba: detail.rgba,
      lampRgb: detail.lampRgb,
      detailCovered: detail.covered,
      depthOccluded: detail.depthOccluded,
      provenance: joinProvenance(item.provenance, detail.view, detail.texel),
    }
  }
  return bestHit
}

/** Resolves default flat stage pad coordinates (world cells) when `spec.at` is omitted. */
export function defaultStageAnchor(host: AssetWorkbenchHost, spec: Pick<AssetLoadSpec, 'at'>): [number, number, number] {
  if (spec.at) return [Math.round(spec.at[0]), Math.round(spec.at[1]), Math.round(spec.at[2])]
  if (host.getEnvironment?.() === 'podium') {
    const y = host.groundAt ? host.groundAt(0, 0) : 255
    return [0, y, 0]
  }
  const nearPad = Math.hypot(host.pose.x * 10 - 740, host.pose.z * 10 - 4060) < 500
  const x = nearPad ? 740 : Math.round(host.pose.x * 10)
  const z = nearPad ? 4060 : Math.round(host.pose.z * 10)
  const y = host.groundAt ? host.groundAt(x, z) : Math.round(host.pose.y * 10)
  return [x, y, z]
}

interface GenericPartSpec {
  size: [number, number, number]
  per?: number
  low?: [number, number, number]
  palette?: number[]
  runs?: string
  cells?: ArrayLike<number>
  roles?: string[]
  surface?: string | Uint32Array
}

interface GenericAssetDoc {
  id?: string
  name?: string
  type?: string
  size?: [number, number, number]
  body?: RunsData
  fine?: GenericPartSpec[]
  looks?: GenericPartSpec[]
  detail?: { png?: string }
  variants?: { name: string; body?: number[]; looks?: number[][] }[]
}

/** Generic `'piece'` adapter for arbitrary fine-voxel assets (buildings, props, interiors, characters). */
function createGenericPieceAdapter(): AssetWorkbenchAdapter {
  const defaultPresets = (handle: LoadedAssetHandle): readonly AssetCameraPreset[] => {
    const span = Math.max(2.4, ...handle.boundsM) * 10
    return [
      { name: 'three-quarter', offset: [span * 1.15, span * 0.55, span * 1.15], lookOffset: [0, 0, 0] },
      { name: 'front', offset: [span * 1.45, span * 0.25, 0], lookOffset: [0, 0, 0] },
      { name: 'rear', offset: [-span * 1.45, span * 0.25, 0], lookOffset: [0, 0, 0] },
      { name: 'side', offset: [0, span * 0.25, span * 1.55], lookOffset: [0, 0, 0] },
      { name: 'top', offset: [0, span * 1.8, span * 0.25], lookOffset: [0, 0, 0] },
      { name: 'close', offset: [span * 0.72, span * 0.28, span * 0.72], lookOffset: [0, 0, 0], fov: 48 },
    ]
  }

  return {
    type: 'piece',
    presets: defaultPresets,
    async load(spec, host) {
      const doc = (spec.data ?? (spec.url ? await fetch(spec.url).then((r) => {
        if (!r.ok) throw new Error(`piece fetch failed (${r.status}): ${spec.url}`)
        return r.json()
      }) : null)) as GenericAssetDoc | null
      if (!doc || typeof doc !== 'object') throw new Error('piece adapter requires spec.url or spec.data')

      const id = spec.id || doc.id || doc.name || 'piece'
      const rawParts: GenericPartSpec[] = doc.fine?.length
        ? doc.fine
        : doc.looks?.length
          ? doc.looks
          : doc.body && doc.size
            ? [{ size: doc.size, per: 1, low: [0, 0, 0], ...doc.body }]
            : []
      if (!rawParts.length) throw new Error('piece asset has no fine/looks/body geometry')

      const detail = doc.detail?.png ? await decodeImageRgba(doc.detail.png) : null
      const provTarget = spec.provenanceUrl !== undefined ? spec.provenanceUrl : (doc.detail?.png ? (spec.url ?? '') : '')
      const provenance = provTarget ? await fetchProvenance(provTarget) : null
      const detailId = detail ? host.pieces.detail('workbench:active', detail.bitmap, true) : 0
      const anchor = defaultStageAnchor(host, spec)
      const basePos: [number, number, number] = [anchor[0], spec.at ? anchor[1] : anchor[1] + 4, anchor[2]]

      let variantIdx = 0
      const variants = (doc.variants ?? []).map((v) => v.name)
      const builtParts: {
        piece: Piece
        kinds: Uint16Array
        origKinds: Uint16Array
        size: [number, number, number]
        per: number
        low: [number, number, number]
        surface?: Uint32Array
        origSurface?: Uint32Array
      }[] = []

      let minX = Infinity, minY = Infinity, minZ = Infinity
      let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity
      for (let i = 0; i < rawParts.length; i++) {
        const part = rawParts[i]
        const n = part.size[0] * part.size[1] * part.size[2]
        const palette = part.roles && part.palette
          ? part.palette.map((v, p) => (v && part.roles![p] === 'paint' ? v | 128 : v))
          : (part.palette ?? [])
        const kinds = part.cells
          ? new Uint16Array(part.cells)
          : part.runs
            ? unrunCells({ palette, runs: part.runs }, n, Uint16Array)
            : new Uint16Array(n)
        const surf = typeof part.surface === 'string'
          ? decodeSurface(part.surface)
          : part.surface instanceof Uint32Array
            ? new Uint32Array(part.surface)
            : undefined
        const per = part.per ?? 4
        const low: [number, number, number] = part.low ?? [0, 0, 0]
        const born = buildPiece(kinds, part.size)
        const piece = host.pieces.add({ ...born, com: [part.size[0] / 2, part.size[1] / 2, part.size[2] / 2], low: [...low] })
        piece.cell = 1 / per
        const px = basePos[0] + (low[0] + part.size[0] / 2) * (1 / per)
        const py = basePos[1] + (low[1] + part.size[1] / 2) * (1 / per)
        const pz = basePos[2] + (low[2] + part.size[2] / 2) * (1 / per)
        piece.pos = [px, py, pz]
        const hx = (part.size[0] / 2) * (1 / per), hy = (part.size[1] / 2) * (1 / per), hz = (part.size[2] / 2) * (1 / per)
        minX = Math.min(minX, px - hx); maxX = Math.max(maxX, px + hx)
        minY = Math.min(minY, py - hy); maxY = Math.max(maxY, py + hy)
        minZ = Math.min(minZ, pz - hz); maxZ = Math.max(maxZ, pz + hz)
        if (detailId && i === 0) piece.detail = detailId + Math.round(16 / per)
        if (surf?.length) host.smoothen?.(kinds, part.size, piece.born, 15_000, surf)
        builtParts.push({
          piece,
          kinds,
          origKinds: kinds.slice(),
          size: [...part.size] as [number, number, number],
          per,
          low: [...low] as [number, number, number],
          surface: surf,
          origSurface: surf?.slice(),
        })
      }
      const origin: [number, number, number] = Number.isFinite(minX)
        ? [(minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2]
        : basePos

      const maxSpanM: [number, number, number] = [0, 0, 0]
      for (const p of builtParts) {
        maxSpanM[0] = Math.max(maxSpanM[0], (p.size[0] / p.per) / 10)
        maxSpanM[1] = Math.max(maxSpanM[1], (p.size[1] / p.per) / 10)
        maxSpanM[2] = Math.max(maxSpanM[2], (p.size[2] / p.per) / 10)
      }

      const applyVariant = (v: number | string) => {
        if (!variants.length) return
        const idx = typeof v === 'number'
          ? clamp(Math.floor(v), 0, variants.length - 1)
          : Math.max(0, variants.indexOf(String(v)))
        variantIdx = idx
        const pal = doc.variants?.[idx]?.looks?.[0]
        if (!pal) return
        const p = builtParts[0]
        const src = rawParts[0]
        if (!p || !src?.runs) return
        const n = p.size[0] * p.size[1] * p.size[2]
        const polished = src.roles ? pal.map((val, pi) => (val && src.roles![pi] === 'paint' ? val | 128 : val)) : pal
        p.kinds = unrunCells({ palette: polished, runs: src.runs }, n, Uint16Array)
        p.piece.skin = p.kinds
        const faces = facesOf(p.kinds, p.size)
        host.pieces.refit(p.piece, faces, p.piece.born.smooth)
      }

      if (spec.variant !== undefined) applyVariant(spec.variant)

      return {
        type: 'piece',
        id,
        get variant() { return variantIdx },
        variants,
        origin,
        yaw: spec.yaw ?? 0,
        boundsM: maxSpanM,
        inspectPieces: () => builtParts.map((p, i) => ({
          piece: p.piece,
          kinds: p.kinds,
          size: p.size,
          per: p.per,
          low: p.low,
          surface: p.surface,
          detailRgba: detail?.rgba,
          detailSize: detail ? [detail.width, detail.height] : undefined,
          label: `${id}#${i}`,
          provenance: i === 0 ? provenance : null,
        })),
        setVariant: applyVariant,
        dispose() {
          for (const p of builtParts) {
            p.piece.destroy()
            if (p.surface) releaseBuffer(p.surface.buffer)
            if (p.origSurface) releaseBuffer(p.origSurface.buffer)
          }
        },
        meta: () => ({ parts: builtParts.length, hasDetail: !!detail, hasProvenance: !!provenance }),
      }
    },
    actions: {
      carveSphere(handle, params, host) {
        const inspect = handle.inspectPieces()[0]
        if (!inspect) return { carved: false }
        const [sx, sy, sz] = inspect.size
        const cx = Number(params.cx ?? sx / (2 * inspect.per))
        const cy = Number(params.cy ?? sy / (2 * inspect.per))
        const cz = Number(params.cz ?? sz / (2 * inspect.per))
        const r = Number(params.radius ?? Math.min(sx, sy, sz) / (4 * inspect.per))
        const mask = new Uint32Array(Math.ceil((sx * sy * sz) / 32)).fill(0xffffffff)
        const clipped = clipFineSkin({
          kinds: inspect.kinds,
          size: inspect.size,
          per: inspect.per,
          surface: inspect.surface,
          maskBits: mask,
          maskOffset: [0, 0, 0],
          maskSize: [Math.ceil(sx / inspect.per), Math.ceil(sy / inspect.per), Math.ceil(sz / inspect.per)],
          cutKind: 1,
          cutParams: [cx, cy, cz, r],
          crop: false,
        })
        inspect.kinds.set(clipped.kinds)
        inspect.piece.skin = inspect.kinds
        const f = facesOf(inspect.kinds, inspect.size)
        host.pieces.refit(inspect.piece, f, inspect.piece.born.smooth)
        return { carved: true, removedCount: clipped.removedCount }
      },
    },
  }
}

function lookAtPose(
  host: AssetWorkbenchHost,
  targetCells: readonly [number, number, number],
  eyeOffsetCells: readonly [number, number, number],
  fov?: number,
) {
  const cam = lookAtCamera(targetCells, eyeOffsetCells)
  host.pose.x = cam.x
  host.pose.y = cam.y
  host.pose.z = cam.z
  host.pose.yaw = cam.yaw
  host.pose.pitch = cam.pitch
  if (fov !== undefined) host.setFov?.(fov)
}

/** Frames the seat's eye is watched for before its pose counts as settled, and how many in a row must agree. */
const SEAT_SETTLE_MAX = 90, SEAT_SETTLE_STILL = 4
/**
 * Waits for the eye in the seat to stop moving: the car settles on its springs and the head sways for a few frames
 * after mounting, and a fixed frame count caught a different moment on a slower host. Resolves true once
 * `SEAT_SETTLE_STILL` frames in a row agree, false after `SEAT_SETTLE_MAX` frames.
 */
async function settleSeat(host: AssetWorkbenchHost): Promise<boolean> {
  let last: ShotCamera | null = null, still = 0
  for (let n = 0; n < SEAT_SETTLE_MAX; n++) {
    await nextFrames(1)
    const now: ShotCamera = { x: host.pose.x, y: host.pose.y, z: host.pose.z, yaw: host.pose.yaw, pitch: host.pose.pitch, tilt: host.pose.tilt ? [...host.pose.tilt] : null }
    still = last && sameCamera(last, now, 1e-4) ? still + 1 : 0
    if (still >= SEAT_SETTLE_STILL) return true
    last = now
  }
  return false
}

const nextFrames = (n = 2) => new Promise<void>((resolve) => {
  const step = (left: number) => left <= 0 ? resolve() : requestAnimationFrame(() => step(left - 1))
  step(n)
})

/** Creates a generalized Asset Workbench controller around an engine host. */
export function createAssetWorkbench(host: AssetWorkbenchHost): AssetWorkbench {
  const adapters = new Map<string, AssetWorkbenchAdapter>()
  adapters.set('piece', createGenericPieceAdapter())

  let active: LoadedAssetHandle | null = null
  const showroom = new Map<string, { asset: LoadedAssetHandle; spec: AssetLoadSpec; bay: number }>()
  let lastSpec: AssetLoadSpec | null = null
  let lastPick: AssetPickResult | null = null
  let lastScenario: string | null = null
  let lighting: StudioLightingState = buildPresetState('sunlight')
  let customSeq = 1

  const stageFloorCenter = (): [number, number, number] => {
    if (showroom.size) {
      const [x, y, z] = defaultStageAnchor(host, {})
      return [x, y + 1, z]
    }
    if (active) {
      const gx = active.origin[0]
      const gz = active.origin[2]
      const gy = (host.groundAt ? host.groundAt(gx, gz) : Math.round(active.origin[1] - 4)) + 1
      return [gx, gy, gz]
    }
    if (host.getEnvironment?.() === 'podium') return [0, (host.groundAt ? host.groundAt(0, 0) : 255) + 1, 0]
    return [740, (host.groundAt ? host.groundAt(740, 4060) : 120) + 1, 4060]
  }

  const syncLightingRig = () => {
    const center = stageFloorCenter()
    const spanM = active ? Math.max(...active.boundsM) : 4.6
    // In city mode without darkroom tubes, disable the outdoor podium concrete plinth override (`floorGloss: 0`)
    // so real city asphalt, lane lines, streetlamps, and car headlight/brake-light cones render untouched (#262).
    const isCity = host.getEnvironment?.() === 'city'
    const effective = isCity && lighting.darkBackdrop <= 0.001 && !lighting.tubes.some((t) => t.enabled)
      ? { ...lighting, floorGloss: 0 }
      : lighting
    host.tubeLights?.setConfig(buildWorldTubeConfig(effective, center, spanM))
    if ((!isCity && active?.emitLampLights) || lighting.points.some((p) => p.enabled && p.intensity > 0)) {
      host.setWorkbenchLights?.((sink, phases) => {
        emitStudioPoints(lighting, center, spanM, sink)
        if (!isCity) active?.emitLampLights?.(sink, phases)
      })
    } else {
      host.setWorkbenchLights?.(null)
    }
  }

  const applyLightingToHost = (useHour?: number | null) => {
    if (useHour !== undefined) {
      host.setHour?.(useHour)
    } else {
      host.setSunAngles?.(lighting.sunAzimuthDeg, lighting.sunElevationDeg)
    }
    host.setCloud?.(lighting.overcast)
    host.setRain?.(lighting.rain)
    host.setFog?.(lighting.fog)
    syncLightingRig()
    host.resetTaa?.()
  }

  const applyLightingPatch = (opts: StudioLightingPatch) => {
    let useHour: number | null | undefined = undefined
    if (opts.preset) {
      lighting = buildPresetState(opts.preset)
    }
    if (opts.clearLights) {
      lighting.tubes = []
      lighting.points = []
      lighting.preset = 'custom'
    }
    if (opts.tubes) {
      lighting.tubes = opts.tubes.map((t) => ({
        ...t,
        a: [t.a[0], t.a[1], t.a[2]],
        b: [t.b[0], t.b[1], t.b[2]],
        color: [t.color[0], t.color[1], t.color[2]],
      }))
      lighting.preset = 'custom'
    }
    if (opts.points) {
      lighting.points = opts.points.map((p) => ({
        ...p,
        pos: [p.pos[0], p.pos[1], p.pos[2]],
        color: [p.color[0], p.color[1], p.color[2]],
      }))
      lighting.preset = 'custom'
    }
    if (opts.addTube) {
      const id = opts.addTube.id || `tube-${customSeq++}`
      lighting.tubes.push({
        id,
        label: opts.addTube.label || `Custom Tube ${customSeq - 1}`,
        group: opts.addTube.group || 'custom',
        a: opts.addTube.a ? [opts.addTube.a[0], opts.addTube.a[1], opts.addTube.a[2]] : [-26, 22, -24],
        b: opts.addTube.b ? [opts.addTube.b[0], opts.addTube.b[1], opts.addTube.b[2]] : [26, 22, -24],
        radius: opts.addTube.radius ?? 0.45,
        color: opts.addTube.color ? [opts.addTube.color[0], opts.addTube.color[1], opts.addTube.color[2]] : [0.95, 0.97, 1.0],
        intensity: opts.addTube.intensity ?? 4.2,
        enabled: opts.addTube.enabled !== false,
      })
      lighting.preset = 'custom'
    }
    if (opts.addPoint) {
      const id = opts.addPoint.id || `point-${customSeq++}`
      lighting.points.push({
        id,
        label: opts.addPoint.label || `Point Light ${customSeq - 1}`,
        pos: opts.addPoint.pos ? [opts.addPoint.pos[0], opts.addPoint.pos[1], opts.addPoint.pos[2]] : [16, 20, 16],
        color: opts.addPoint.color ? [opts.addPoint.color[0], opts.addPoint.color[1], opts.addPoint.color[2]] : [1.0, 0.9, 0.75],
        intensity: opts.addPoint.intensity ?? 1.2,
        range: opts.addPoint.range ?? 60,
        enabled: opts.addPoint.enabled !== false,
      })
      lighting.preset = 'custom'
    }
    if (opts.removeLight) {
      lighting.tubes = lighting.tubes.filter((t) => t.id !== opts.removeLight)
      lighting.points = lighting.points.filter((p) => p.id !== opts.removeLight)
      lighting.preset = 'custom'
    }
    if (opts.toggleLight) {
      const { id, enabled } = opts.toggleLight
      const tube = lighting.tubes.find((t) => t.id === id)
      if (tube) tube.enabled = enabled !== undefined ? enabled : !tube.enabled
      const pt = lighting.points.find((p) => p.id === id)
      if (pt) pt.enabled = enabled !== undefined ? enabled : !pt.enabled
    }
    if (opts.updateTube) {
      const u = opts.updateTube
      const tube = lighting.tubes.find((t) => t.id === u.id)
      if (tube) {
        if (u.enabled !== undefined) tube.enabled = u.enabled
        if (u.color) tube.color = [u.color[0], u.color[1], u.color[2]]
        if (u.intensity !== undefined) tube.intensity = Math.max(0, u.intensity)
        if (u.radius !== undefined) tube.radius = clamp(u.radius, 0.15, 2.0)
        if (u.a) tube.a = [u.a[0], u.a[1], u.a[2]]
        if (u.b) tube.b = [u.b[0], u.b[1], u.b[2]]
      }
    }
    if (opts.updatePoint) {
      const u = opts.updatePoint
      const pt = lighting.points.find((p) => p.id === u.id)
      if (pt) {
        if (u.enabled !== undefined) pt.enabled = u.enabled
        if (u.color) pt.color = [u.color[0], u.color[1], u.color[2]]
        if (u.intensity !== undefined) pt.intensity = Math.max(0, u.intensity)
        if (u.range !== undefined) pt.range = clamp(u.range, 8, 68)
        if (u.pos) pt.pos = [u.pos[0], u.pos[1], u.pos[2]]
      }
    }
    if (opts.rigYawDeg !== undefined) lighting.rigYawDeg = ((opts.rigYawDeg % 360) + 360) % 360
    if (opts.sunAzimuthDeg !== undefined) lighting.sunAzimuthDeg = ((opts.sunAzimuthDeg % 360) + 360) % 360
    if (opts.sunElevationDeg !== undefined) lighting.sunElevationDeg = clamp(opts.sunElevationDeg, -30, 88)
    if (opts.overcast !== undefined) lighting.overcast = clamp(opts.overcast, 0, 1)
    if (opts.rain !== undefined) lighting.rain = clamp(opts.rain, 0, 1)
    if (opts.fog !== undefined) lighting.fog = clamp(opts.fog, 0, 1)
    if (opts.darkBackdrop !== undefined) lighting.darkBackdrop = clamp(opts.darkBackdrop, 0, 1)
    if (opts.floorGloss !== undefined) lighting.floorGloss = clamp(opts.floorGloss, 0, 1)
    if (opts.envDim !== undefined) lighting.envDim = clamp(opts.envDim, 0, 1)
    if (opts.hour !== undefined) {
      useHour = opts.hour
      // If caller explicitly sets an outdoor hour without specifying darkBackdrop/preset, reveal the sky/sunlight.
      if (!opts.preset && opts.darkBackdrop === undefined && opts.envDim === undefined) {
        lighting.darkBackdrop = 0
        lighting.envDim = 0
        lighting.preset = 'custom'
      }
    }
    if (opts.weather !== undefined) host.setWeather?.(opts.weather)
    applyLightingToHost(useHour)
  }

  /** Whether the last staged seat eye stopped moving before the frame (null: the last camera was no seat). */
  let seatSettled: boolean | null = null
  /** How far (metres) the settled seat eye is from where the preset puts it, for the manifest; null when the last camera was no seat. */
  let seatEyeDelta: number | null = null
  let orbitState: { azimuth: number; elevation: number; distance: number; yawOffset: number; pitchOffset: number } | null = null
  const applyCameraPose = async (
    presetOrPose: string | { preset?: string; at?: readonly [number, number, number]; look?: readonly [number, number]; lookAt?: readonly [number, number, number]; fov?: number },
  ) => {
    seatSettled = null
    seatEyeDelta = null
    if (typeof presetOrPose === 'string' || presetOrPose.preset) {
      if (!active) throw new Error('no asset loaded in workbench')
      const name = typeof presetOrPose === 'string' ? presetOrPose : presetOrPose.preset!
      const list = workbench.presets()
      const preset = list.find((p) => p.name === name)
      if (!preset) throw new Error(`unknown camera preset "${name}". Available: ${list.map((p) => p.name).join(', ')}`)
      if (preset.hour !== undefined) host.setHour?.(preset.hour)
      const enterSeat = adapters.get(active.type)?.actions?.enterSeat
      if (preset.seat && enterSeat) {
        const seated = await enterSeat(active, { inside: true }, host) as { inside?: boolean } | undefined
        // The seat view is the player's own (`?seat=1`, and never on an upright screen): where it is not offered the
        // shot would be the chase camera under the seat's name, so it fails instead.
        if (seated?.inside !== true) throw new Error(`the seat view was not entered (${JSON.stringify(seated)}): it is off with ?seat=0 and on an upright (portrait) viewport`)
        // The seat's lens is the shot's own, never whatever the page had before (a warm page keeps the last shot's).
        if (preset.fov !== undefined) host.setFov?.(preset.fov)
        seatSettled = await settleSeat(host)
        // Where the preset puts the eye, against where the game's own seat camera settled it: recorded, not enforced.
        const want = presetCamera(preset, active.origin)
        seatEyeDelta = Math.hypot(host.pose.x - want.x, host.pose.y - want.y, host.pose.z - want.z)
        lastScenario = null
      } else {
        if (enterSeat && active.meta?.()?.riding) {
          await enterSeat(active, { inside: false }, host)
        }
        const target: [number, number, number] = [
          active.origin[0] + preset.lookOffset[0],
          active.origin[1] + preset.lookOffset[1],
          active.origin[2] + preset.lookOffset[2],
        ]
        lookAtPose(host, target, preset.offset, preset.fov)
      }
      return
    }
    if (presetOrPose.at) {
      host.pose.x = Number(presetOrPose.at[0])
      host.pose.y = Number(presetOrPose.at[1])
      host.pose.z = Number(presetOrPose.at[2])
    }
    if (presetOrPose.look) {
      host.pose.yaw = (Number(presetOrPose.look[0]) * Math.PI) / 180
      host.pose.pitch = (Number(presetOrPose.look[1]) * Math.PI) / 180
    }
    if (presetOrPose.lookAt) {
      const dx = Number(presetOrPose.lookAt[0]) - host.pose.x
      const dy = Number(presetOrPose.lookAt[1]) - host.pose.y
      const dz = Number(presetOrPose.lookAt[2]) - host.pose.z
      host.pose.yaw = Math.atan2(dx, -dz)
      host.pose.pitch = Math.atan2(dy, Math.max(0.001, Math.hypot(dx, dz)))
    }
    if (presetOrPose.fov !== undefined) host.setFov?.(presetOrPose.fov)
  }

  const switchEnvironment = async (targetEnv: 'podium' | 'city', resetCamera: boolean) => {
    if (targetEnv === 'city' && (lighting.darkBackdrop > 0.001 || lighting.envDim > 0.001 || lighting.tubes.length > 0 || lighting.points.length > 0)) {
      lighting = buildPresetState('sunlight')
      applyLightingToHost(12.5)
    }
    await host.setEnvironment?.(targetEnv)
    if (targetEnv === 'city') {
      syncLightingRig()
    }
    await nextFrames(targetEnv === 'city' ? 6 : 2)
    if (active && lastSpec) {
      const reloadSpec: AssetLoadSpec = { ...lastSpec }
      delete reloadSpec.at
      // Keep the paint chosen since the load: the load-time spec's variant would silently repaint the car (#584).
      if (active.variants.length) reloadSpec.variant = active.variants[active.variant] ?? active.variant
      await workbench.load(reloadSpec)
      if (resetCamera) {
        try { await applyCameraPose('three-quarter') } catch {}
      }
    } else {
      syncLightingRig()
    }
  }

  const inferType = async (spec: AssetLoadSpec): Promise<{ type: string; data?: unknown }> => {
    if (spec.type && adapters.has(spec.type)) return { type: spec.type, data: spec.data }
    let data = spec.data
    if (!data && spec.url) {
      const r = await fetch(spec.url)
      if (!r.ok) throw new Error(`asset fetch failed (${r.status}): ${spec.url}`)
      data = await r.json()
    }
    const obj = data as { motor?: unknown; controls?: unknown; type?: string } | null
    if (obj?.type && adapters.has(obj.type)) return { type: obj.type, data }
    if ((obj?.motor || obj?.controls === 'drive') && adapters.has('vehicle')) return { type: 'vehicle', data }
    return { type: 'piece', data }
  }

  function pick(u?: number, v?: number): Promise<AssetPickResult>
  function pick(query: AssetPickBoxQuery): Promise<AssetBoxPickResult>
  function pick(uOrQuery?: number | AssetPickBoxQuery, vArg?: number): Promise<AssetPickResult | AssetBoxPickResult>
  async function pick(uOrQuery: number | AssetPickBoxQuery = 0.5, vArg = 0.5): Promise<AssetPickResult | AssetBoxPickResult> {
    const cam = host.view()
    const aspect = host.canvas.width > 0 && host.canvas.height > 0 ? host.canvas.width / host.canvas.height : 16 / 9
    const inspectList = active ? active.inspectPieces() : []
    const heroes = active?.inspectHero?.() ?? []
    const rayPickOne = (u: number, v: number): AssetPickResult => {
      const cu = clamp(u, 0, 1)
      const cv = clamp(v, 0, 1)
      if (!inspectList.length && !heroes.length) return { hit: false, u: r4(cu), v: r4(cv) }
      const ndcX = cu * 2 - 1
      const ndcY = 1 - cv * 2
      const dx = cam.forward[0] + cam.right[0] * (ndcX * cam.tanHalf * aspect) + cam.up[0] * (ndcY * cam.tanHalf)
      const dy = cam.forward[1] + cam.right[1] * (ndcX * cam.tanHalf * aspect) + cam.up[1] * (ndcY * cam.tanHalf)
      const dz = cam.forward[2] + cam.right[2] * (ndcX * cam.tanHalf * aspect) + cam.up[2] * (ndcY * cam.tanHalf)
      const dir: [number, number, number] = [dx, dy, dz]
      let res = pickFinePieces(cam.eye, dir, inspectList)
      for (const instance of heroes) {
        const hero = instance.skin.pick(instance, cam.eye, dir, (res.distanceM ?? Infinity) * 10)
        if (!hero) continue
        const len = Math.hypot(...dir)
        res = { hit: true, label: hero.layer === 1 ? 'hero-glass' : 'hero-solid', distanceM: hero.distanceCells / 10, hero,
          worldPos: [cam.eye[0] + dx / len * hero.distanceCells, cam.eye[1] + dy / len * hero.distanceCells, cam.eye[2] + dz / len * hero.distanceCells] }
      }
      return { ...res, u: r4(cu), v: r4(cv) }
    }

    if (typeof uOrQuery === 'object' && uOrQuery !== null && Array.isArray(uOrQuery.box)) {
      const { box, grid, uvs } = buildBoxSampleGrid(uOrQuery.box, uOrQuery.grid ?? 5)
      const cpuSamples = uvs.map(([u, v]) => rayPickOne(u, v))
      let gpuSamples: ShaderProbeBreakdown[] | null = null
      if (host.probePixels) {
        try {
          gpuSamples = await host.probePixels(uvs)
        } catch {
          gpuSamples = null
        }
      }
      const samples = cpuSamples.map((s, i) => ({
        ...s,
        shader: gpuSamples?.[i] ?? null,
      }))
      const hitCount = samples.filter((s) => s.hit).length
      const centerSample = samples[samples.length >>> 1] ?? samples[0] ?? null
      if (centerSample) lastPick = centerSample
      return {
        box,
        grid,
        sampleCount: samples.length,
        hitCount,
        samples,
        summary: summarizeBoxPick(samples),
      }
    }

    const u = typeof uOrQuery === 'number' ? uOrQuery : 0.5
    const v = typeof vArg === 'number' ? vArg : 0.5
    const cpu = rayPickOne(u, v)
    let shader: ShaderProbeBreakdown | null = null
    if (host.probePixels) {
      try {
        const list = await host.probePixels([[clamp(u, 0, 1), clamp(v, 0, 1)]])
        shader = list[0] ?? null
      } catch {
        shader = null
      }
    }
    const res: AssetPickResult = { ...cpu, shader }
    lastPick = res
    return res
  }

  let huskPaintColor: readonly [number, number, number] | null = null
  let huskPaintFinish: HuskPaintOverride['finish'] | null = null
  const huskFinishById = (id: unknown): HuskPaintOverride['finish'] | null => {
    if (id === 0) return HUSK_PAINT_FINISHES.metallicFlake
    if (id === 1) return HUSK_PAINT_FINISHES.pearlFlake
    if (id === 2) return HUSK_PAINT_FINISHES.satinWrap
    if (id === 3) return { roughness: 0.30, metallic: 0.92, clearcoat: 0.15, flake: 0.30 }
    if (id === 4) return HUSK_PAINT_FINISHES.solidGloss
    if (id === 10) return HUSK_PAINT_FINISHES.matteWrap
    return null
  }
  const workbench: AssetWorkbench = {
    registerAdapter(adapter) {
      adapters.set(adapter.type, adapter)
    },
    adapters() {
      return [...adapters.keys()]
    },
    async unload() {
      for (const entry of showroom.values()) {
        if (entry.asset !== active) await entry.asset.dispose()
      }
      showroom.clear()
      if (!active) return
      const cur = active
      active = null
      lastPick = null
      lastScenario = null
      await cur.dispose()
    },
    async load(spec) {
      await workbench.unload()
      await host.clearStage?.()
      const resolved = await inferType(spec)
      const adapter = adapters.get(resolved.type)
      if (!adapter) throw new Error(`no workbench adapter registered for "${resolved.type}"`)
      active = await adapter.load({ ...spec, type: resolved.type, ...(resolved.data !== undefined ? { data: resolved.data } : {}) }, host)
      lastSpec = { ...spec, type: resolved.type }
      lastScenario = 'pristine'
      syncLightingRig()
      await nextFrames(2)
      return workbench.status()
    },
    async preloadShowroom(urls, unavailable) {
      const adapter = adapters.get('vehicle')
      if (!active?.setShowroomX || !lastSpec?.url || !adapter) throw new Error('The showroom needs an active vehicle')
      const initial = lastSpec.url
      const [, floor, z] = defaultStageAnchor(host, {})
      // The solver keeps each suspension settled on the flat podium floor. Bays beyond the
      // view range leave the stage clear while the meshes, wheels and paint stay resident.
      const baySpacing = 32768
      showroom.set(initial, { asset: active, spec: lastSpec, bay: baySpacing })
      for (const url of urls) {
        if (showroom.has(url)) continue
        const bay = (showroom.size + 1) * baySpacing
        const spec: AssetLoadSpec = { url, type: 'vehicle', provenanceUrl: '', at: [bay, floor + 1, z] }
        try {
          const asset = await adapter.load(spec, host)
          showroom.set(url, { asset, spec, bay })
        } catch (error) {
          unavailable(url, error)
        }
      }
      let selected = initial
      return (url) => {
        const next = showroom.get(url), previous = showroom.get(selected)
        if (!next || !previous) throw new Error('The model is unavailable')
        if (selected === url) return
        previous.asset.setShowroomX!(previous.bay)
        next.asset.setShowroomX!(0)
        active = next.asset
        lastSpec = next.spec
        selected = url
        lastPick = null
        orbitState = null
        syncLightingRig()
        host.resetTaa?.()
      }
    },
    async hotSwap(spec) {
      const savedPose = { x: host.pose.x, y: host.pose.y, z: host.pose.z, yaw: host.pose.yaw, pitch: host.pose.pitch }
      const savedFov = host.getFov?.()
      const savedDebug = host.pieces.debugView
      const nextSpec: AssetLoadSpec = {
        ...(lastSpec ? {
          type: lastSpec.type,
          ...(lastSpec.at ? { at: lastSpec.at } : {}),
          yaw: active?.yaw ?? lastSpec.yaw,
          ...(active?.variants?.length ? { variant: active.variants[active.variant] ?? active.variant } : lastSpec.variant !== undefined ? { variant: lastSpec.variant } : {}),
        } : {}),
        ...spec,
      }
      await workbench.load(nextSpec)
      host.pose.x = savedPose.x
      host.pose.y = savedPose.y
      host.pose.z = savedPose.z
      host.pose.yaw = savedPose.yaw
      host.pose.pitch = savedPose.pitch
      if (savedFov !== undefined) host.setFov?.(savedFov)
      host.pieces.debugView = savedDebug
      syncLightingRig()
      await nextFrames(2)
      return workbench.status()
    },
    async bakeAndSwap(opts) {
      const res = await fetch('/workbench/bake', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(opts),
      })
      const payload = (await res.json()) as {
        ok?: boolean
        error?: string
        id?: string
        assetUrl?: string
        provenanceUrl?: string
        cacheHit?: boolean
        stage1Ms?: number
        stage2Ms?: number
        totalMs?: number
        stats?: Record<string, unknown>
      }
      if (!res.ok || !payload.ok || !payload.assetUrl) {
        throw new Error(payload.error || `workbench bake failed (${res.status})`)
      }
      const status = active
        ? await workbench.hotSwap({ type: (opts.type as string) || active.type, id: payload.id, url: `${payload.assetUrl}?t=${Date.now()}`, provenanceUrl: payload.provenanceUrl })
        : await workbench.load({ type: (opts.type as string) || undefined, id: payload.id, url: `${payload.assetUrl}?t=${Date.now()}`, provenanceUrl: payload.provenanceUrl })
      return { ...status, bake: payload }
    },
    async patchMaskAndSwap(opts) {
      const res = await fetch('/workbench/mask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(opts),
      })
      const payload = (await res.json()) as {
        ok?: boolean
        error?: string
        changedPixels?: number
        assetUrl?: string
        provenanceUrl?: string
        id?: string
      }
      if (!res.ok || !payload.ok) {
        throw new Error(payload.error || `workbench mask patch failed (${res.status})`)
      }
      if (payload.assetUrl) {
        const status = active
          ? await workbench.hotSwap({ type: active.type, id: payload.id, url: `${payload.assetUrl}?t=${Date.now()}`, provenanceUrl: payload.provenanceUrl })
          : await workbench.load({ id: payload.id, url: `${payload.assetUrl}?t=${Date.now()}`, provenanceUrl: payload.provenanceUrl })
        return { ...status, mask: payload }
      }
      return { mask: payload, status: workbench.status() }
    },
    async setVariant(v) {
      if (!active) throw new Error('no asset loaded in workbench')
      if (!active.setVariant) throw new Error(`adapter "${active.type}" has no variants`)
      await active.setVariant(v)
      await nextFrames(2)
      return workbench.status()
    },
    async setLighting(opts) {
      applyLightingPatch(opts)
      await nextFrames(2)
      return workbench.status()
    },
    getLighting() {
      return {
        ...lighting,
        tubes: lighting.tubes.map((t) => ({ ...t, a: [...t.a] as [number, number, number], b: [...t.b] as [number, number, number], color: [...t.color] as [number, number, number] })),
        points: lighting.points.map((p) => ({ ...p, pos: [...p.pos] as [number, number, number], color: [...p.color] as [number, number, number] })),
      }
    },
    lightPresets() {
      return STUDIO_LIGHT_PRESETS
    },
    async setEnvironment(env) {
      const targetEnv = env === 'city' ? 'city' : 'podium'
      await switchEnvironment(targetEnv, true)
      await nextFrames(3)
      return workbench.status()
    },
    getEnvironment() {
      return host.getEnvironment?.() ?? 'city'
    },
    setDebugView(mode) {
      host.pieces.debugView = WORKBENCH_DEBUG_VIEWS.includes(mode) ? mode : 'beauty'
      return host.pieces.debugView
    },
    async setCamera(presetOrPose) {
      await applyCameraPose(presetOrPose)
      await nextFrames(2)
      orbitState = null
      return workbench.status()
    },
    orbit(opts) {
      if (!active) return null
      // Target: the asset's centre, raised to half its height. Origin is in decimetre cells, pose in metres.
      const tx = active.origin[0] / 10
      const ty = active.origin[1] / 10
      const tz = active.origin[2] / 10
      if (!orbitState || opts.reset) {
        const dx = host.pose.x - tx, dy = host.pose.y - ty, dz = host.pose.z - tz
        orbitState = {
          azimuth: Math.atan2(dz, dx),
          elevation: Math.atan2(dy, Math.max(0.001, Math.hypot(dx, dz))),
          distance: Math.max(opts.preserveFraming ? 0.05 : 1, Math.hypot(dx, dy, dz)),
          yawOffset: opts.preserveFraming ? host.pose.yaw - Math.atan2(-dx, dz) : 0,
          pitchOffset: opts.preserveFraming ? host.pose.pitch + Math.atan2(dy, Math.max(0.001, Math.hypot(dx, dz))) : 0,
        }
      }
      const o = orbitState
      o.azimuth += ((opts.dAzimuthDeg ?? 0) * Math.PI) / 180
      o.elevation = clamp(o.elevation + ((opts.dElevationDeg ?? 0) * Math.PI) / 180, (-5 * Math.PI) / 180, (85 * Math.PI) / 180)
      const span = Math.max(...active.boundsM)
      if (!opts.preserveFraming || opts.zoom !== undefined) o.distance = clamp(o.distance * (opts.zoom ?? 1), opts.preserveFraming ? 0.05 : Math.max(0.6, span * 0.25), span * 12)
      const ce = Math.cos(o.elevation)
      const ex = tx + Math.cos(o.azimuth) * ce * o.distance
      const ey = ty + Math.sin(o.elevation) * o.distance
      const ez = tz + Math.sin(o.azimuth) * ce * o.distance
      host.pose.x = ex
      host.pose.y = ey
      host.pose.z = ez
      host.pose.yaw = Math.atan2(tx - ex, -(tz - ez)) + o.yawOffset
      host.pose.pitch = clamp(Math.atan2(ty - ey, Math.max(0.001, Math.hypot(tx - ex, tz - ez))) + o.pitchOffset, -Math.PI / 2, Math.PI / 2)
      return { azimuthDeg: (o.azimuth * 180) / Math.PI, elevationDeg: (o.elevation * 180) / Math.PI, distanceM: o.distance }
    },
    async stageShot(opts) {
      let envChanged = false
      let targetEnv: 'podium' | 'city' = workbench.getEnvironment()
      if (opts.variant !== undefined) {
        if (!active) throw new Error('no asset loaded in workbench')
        if (!active.setVariant) throw new Error(`adapter "${active.type}" has no variants`)
        const wantedIdx = typeof opts.variant === 'number'
          ? clamp(Math.floor(opts.variant), 0, Math.max(0, active.variants.length - 1))
          : active.variants.indexOf(String(opts.variant))
        if (wantedIdx < 0 || wantedIdx !== active.variant) {
          await active.setVariant(opts.variant)
          lastScenario = 'pristine'
        }
      }
      if (opts.env !== undefined) {
        targetEnv = opts.env === 'city' ? 'city' : 'podium'
        if (targetEnv !== workbench.getEnvironment()) {
          envChanged = true
          const hasExplicitCamera = Boolean(opts.preset || opts.at || opts.look || opts.lookAt)
          await switchEnvironment(targetEnv, !hasExplicitCamera)
        }
      }
      let skippedPristine = false
      if (opts.scenario !== undefined) {
        if (!active) throw new Error('no asset loaded in workbench')
        const scenario = String(opts.scenario)
        const meta = active.meta?.() as Record<string, unknown> | undefined
        const isAlreadyPristine = Boolean(
          scenario === 'pristine'
          && lastScenario === 'pristine'
          && meta
          && meta.alive === true
          && meta.carved === false
          && meta.riding === false
          && meta.inside === false
          && meta.needsRepair === false
          && Number(meta.dentCount ?? 0) === 0
          && Number(meta.hoodDamage ?? 0) === 0
          && Number(meta.chunkCount ?? 0) === 0,
        )
        if (isAlreadyPristine) {
          skippedPristine = true
          if (opts.light === undefined && opts.hour === undefined) host.setHour?.(12.5)
        } else {
          const fn = adapters.get(active.type)?.actions?.stageScenario
          if (!fn) throw new Error(`unknown workbench action "stageScenario" for adapter "${active.type}"`)
          await fn(active, { scenario }, host)
          lastScenario = scenario
        }
      }
      if (opts.light !== undefined || opts.rigYawDeg !== undefined || opts.hour !== undefined || opts.fog !== undefined || opts.rain !== undefined) {
        applyLightingPatch({
          ...(opts.light !== undefined ? { preset: opts.light } : {}),
          ...(opts.rigYawDeg !== undefined ? { rigYawDeg: opts.rigYawDeg } : {}),
          ...(opts.hour !== undefined ? { hour: opts.hour } : {}),
          ...(opts.fog !== undefined ? { fog: opts.fog } : {}),
          ...(opts.rain !== undefined ? { rain: opts.rain } : {}),
        })
      }
      if (opts.preset !== undefined || opts.at !== undefined || opts.look !== undefined || opts.lookAt !== undefined || opts.fov !== undefined) {
        await applyCameraPose({
          ...(opts.preset !== undefined ? { preset: opts.preset } : {}),
          ...(opts.at !== undefined ? { at: opts.at } : {}),
          ...(opts.look !== undefined ? { look: opts.look } : {}),
          ...(opts.lookAt !== undefined ? { lookAt: opts.lookAt } : {}),
          ...(opts.fov !== undefined ? { fov: opts.fov } : {}),
        })
      }
      await nextFrames(envChanged && targetEnv === 'city' ? 6 : 2)
      return {
        ...workbench.status(),
        staged: { envChanged, skippedPristine, seatSettled, seatEyeDelta },
      }
    },
    async action(name, params = {}) {
      if (workbench.getHuskDisplay?.()) {
        if (name === 'setPaint') {
          if (params.reset) {
            huskPaintColor = null
            huskPaintFinish = null
            const ok = workbench.setHuskPaint?.(null) ?? false
            await nextFrames(2)
            return { ok, painted: 0, husk: true }
          }
          if ('colour' in params) {
            if (params.colour === null) {
              huskPaintColor = null
            } else {
              const raw = Array.isArray(params.colour) ? params.colour.map(Number) : null
              if (!raw || raw.length !== 3 || raw.some((v) => !Number.isFinite(v))) {
                throw new Error('setPaint colour must be [r,g,b]')
              }
              huskPaintColor = [raw[0], raw[1], raw[2]]
            }
          }
          if ('material' in params) {
            if (params.material === null) {
              huskPaintFinish = null
            } else {
              const nextFinish = huskFinishById(params.material)
              if (!nextFinish) throw new Error(`unknown setPaint material "${String(params.material)}"`)
              huskPaintFinish = nextFinish
            }
          }
          if (!huskPaintColor && huskPaintFinish) {
            throw new Error('HSK1 finish override requires a custom colour')
          }
          const ok = workbench.setHuskPaint?.(
            huskPaintColor ? { color: huskPaintColor, ...(huskPaintFinish ? { finish: huskPaintFinish } : {}) } : null,
          ) ?? false
          await nextFrames(2)
          return { ok, painted: ok && huskPaintColor ? 1 : 0, husk: true }
        }
        if (name === 'setLamps') {
          const head = Number(params.head ?? 0), brake = Number(params.brake ?? 0)
          const ok = workbench.setHuskLamps?.(head, brake) ?? false
          await nextFrames(2)
          return { ok, head, brake, husk: true }
        }
      }
      if (!active) throw new Error('no asset loaded in workbench')
      const adapter = adapters.get(active.type)
      const fn = adapter?.actions?.[name]
      if (!fn) throw new Error(`unknown workbench action "${name}" for adapter "${active.type}"`)
      const out = await fn(active, params, host)
      if (name === 'stageScenario') lastScenario = String(params.scenario ?? 'pristine')
      else if (name === 'repair') lastScenario = 'pristine'
      // A paint is the viewer's alone (#938): the car's pose, damage and lamps stay as staged.
      else if (name !== 'setPaint') lastScenario = null
      await nextFrames(2)
      return out
    },
    pick,
    getKnobs() {
      return host.knobs ? host.knobs.get() : defaultWorkbenchKnobs()
    },
    async patchKnobs(patch) {
      if (!host.knobs) throw new Error('workbench knobs GPU buffer unavailable on this host')
      const next = host.knobs.patch(patch)
      host.onKnobsChange?.()
      await nextFrames(2)
      return next
    },
    async resetKnobs() {
      if (!host.knobs) return defaultWorkbenchKnobs()
      const next = host.knobs.reset()
      host.onKnobsChange?.()
      await nextFrames(2)
      return next
    },
    presets() {
      if (!active) return []
      return adapters.get(active.type)?.presets(active) ?? []
    },
    status() {
      return {
        adapters: workbench.adapters(),
        environment: workbench.getEnvironment(),
        debugView: host.pieces.debugView,
        hour: host.getHour?.() ?? null,
        rain: host.getRain?.() ?? 0,
        fog: host.getFog?.() ?? 0,
        fov: host.getFov?.() ?? 70,
        lighting: {
          preset: lighting.preset,
          rigYawDeg: lighting.rigYawDeg,
          sunAzimuthDeg: lighting.sunAzimuthDeg,
          sunElevationDeg: lighting.sunElevationDeg,
          overcast: lighting.overcast,
          darkBackdrop: lighting.darkBackdrop,
          floorGloss: lighting.floorGloss,
          envDim: lighting.envDim,
          tubeCount: lighting.tubes.length,
          enabledTubes: lighting.tubes.filter((t) => t.enabled && t.intensity > 0).length,
          pointCount: lighting.points.length,
        },
        pose: {
          x: Number(host.pose.x.toFixed(2)),
          y: Number(host.pose.y.toFixed(2)),
          z: Number(host.pose.z.toFixed(2)),
          yawDeg: Number(((host.pose.yaw * 180) / Math.PI).toFixed(2)),
          pitchDeg: Number(((host.pose.pitch * 180) / Math.PI).toFixed(2)),
        },
        asset: workbench.getHuskDisplay?.() ? {
          ...(active ? {
            type: active.type,
            id: active.id,
            variant: active.variant,
            variants: active.variants,
            origin: active.origin,
            boundsM: active.boundsM,
            pieceCount: active.inspectPieces().length,
            ...(active.meta?.() ?? {}),
          } : {
            type: 'vehicle',
            id: workbench.getHuskName?.() || 'husk',
          }),
          renderer: 'husk',
          huskName: workbench.getHuskName?.() || null,
        } : active ? {
          type: active.type,
          id: active.id,
          variant: active.variant,
          variants: active.variants,
          origin: active.origin,
          boundsM: active.boundsM,
          pieceCount: active.inspectPieces().length,
          ...(active.meta?.() ?? {}),
        } : null,
        knobsActive: host.knobs ? !isWorkbenchKnobsNeutral(host.knobs.values) : false,
        lastPick,
      }
    },
  }

  return workbench
}

/** Mouse/touch orbit for a person viewing the podium (#584): left-drag orbits the loaded asset, wheel or pinch
 *  zooms. It takes the canvas's pointer before the player's pointer-lock look; hold Shift to fall through to it. */
export function attachOrbitControls(canvas: HTMLCanvasElement, workbench: Pick<AssetWorkbench, 'orbit'>, hosted = false): () => void {
  const touches = new Map<number, [number, number]>()
  let last: [number, number] | null = null
  let pinch = 0
  const onCanvas = (e: Event) => e.target === canvas && (hosted || !(e as MouseEvent).shiftKey)
  const swallow = (e: Event) => { e.preventDefault(); e.stopImmediatePropagation() }
  const down = (e: PointerEvent) => {
    if (!onCanvas(e) || e.button !== 0) return
    swallow(e)
    getActiveAppHsm().releasePointerLock('workbench')
    try { canvas.setPointerCapture(e.pointerId) } catch { /* a pointer the browser no longer tracks */ }
    touches.set(e.pointerId, [e.clientX, e.clientY])
    last = [e.clientX, e.clientY]
    if (touches.size === 2) { const [a, b] = [...touches.values()]; pinch = Math.hypot(a[0] - b[0], a[1] - b[1]) }
    if (!hosted) workbench.orbit({ reset: touches.size === 1 })
  }
  const move = (e: PointerEvent) => {
    if (!touches.has(e.pointerId)) {
      if (hosted && !touches.size && onCanvas(e) && e.pointerType === 'mouse' && (e.movementX || e.movementY)) {
        workbench.orbit({ dAzimuthDeg: e.movementX * 0.22, dElevationDeg: e.movementY * 0.16 })
      }
      return
    }
    swallow(e)
    touches.set(e.pointerId, [e.clientX, e.clientY])
    if (touches.size >= 2) {
      const [a, b] = [...touches.values()]
      const d = Math.hypot(a[0] - b[0], a[1] - b[1])
      if (pinch > 0 && d > 0) workbench.orbit({ zoom: pinch / d })
      pinch = d
      return
    }
    if (!last) return
    const dx = e.clientX - last[0], dy = e.clientY - last[1]
    last = [e.clientX, e.clientY]
    workbench.orbit({ dAzimuthDeg: dx * 0.35, dElevationDeg: dy * 0.25 })
  }
  const up = (e: PointerEvent) => {
    if (!touches.delete(e.pointerId)) return
    swallow(e)
    last = touches.size ? [...touches.values()][0] : null
    pinch = 0
  }
  const wheel = (e: WheelEvent) => {
    if (!onCanvas(e)) return
    swallow(e)
    workbench.orbit({ zoom: Math.exp(e.deltaY * 0.0015) })
  }
  // Capture on window runs before input.ts's canvas mousedown (pointer lock) and its window wheel listener.
  const mouseDown = (e: MouseEvent) => { if (onCanvas(e) && e.button === 0) swallow(e) }
  addEventListener('pointerdown', down, true)
  addEventListener('pointermove', move, true)
  addEventListener('pointerup', up, true)
  addEventListener('pointercancel', up, true)
  addEventListener('mousedown', mouseDown, true)
  addEventListener('wheel', wheel, { capture: true, passive: false })
  canvas.style.touchAction = 'none'
  return () => {
    removeEventListener('pointerdown', down, true)
    removeEventListener('pointermove', move, true)
    removeEventListener('pointerup', up, true)
    removeEventListener('pointercancel', up, true)
    removeEventListener('mousedown', mouseDown, true)
    removeEventListener('wheel', wheel, true)
  }
}
