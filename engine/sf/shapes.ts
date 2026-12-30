// Shapes that the car tools of this folder hand to each other. Types only: nothing here runs, so import it with
// `import type`. What only one module makes and reads is described there, not here.
import type { HeroLamps } from '../page/hero-livery.ts'
import type { Fine, MassSpec, Motor } from '../page/living/types.ts'
import type { FootProfile } from '../page/wheel-carve.ts'
import type { WheelSpec } from '../page/wheel-spec.ts'
import type { StrobePhase } from '../page/workbench-camera.ts'
import type { FairFilter } from './fair-native.ts'
import type { ReleaseFile, ReleaseManifest, TileList } from './place-rules.ts'

/** Along, up and across. */
export type Vec3 = [number, number, number]
export type Bytes = Uint8Array<ArrayBuffer>
export type Floats = Float32Array<ArrayBuffer>
/** A byte a pixel (or a cell): 1 where it holds, 0 elsewhere. */
export type Mask = Bytes
/** The corners of triangles as a GLB holds them: one, two or four bytes a number. */
export type Indices = Uint8Array<ArrayBuffer> | Uint16Array<ArrayBuffer> | Uint32Array<ArrayBuffer>

/** `Number.isFinite` as a filter: it takes anything, and does not say itself that what it lets through is a number. */
export type FiniteOnly = (value: number | undefined) => value is number

/** What `turn` and `quiet` of test/kit.mjs take, for a tool that says how long it holds the GPU. That file is JavaScript, and what is read off it leaves `maxMs` out. */
export interface TurnOptions { mine?: boolean; /** Milliseconds. */ maxMs?: number }

// ── The city's release ──

/** A library of a release: its index and the files that names, each by its id. */
export interface ReleaseLibrary { index: ReleaseFile; objects: TileList }
/** A city release's `manifest.json` whole, as sf/release.py writes it. What the tiles' own readers need of it is place-rules.ts `ReleaseManifest`; the street checks' is `CityManifest` below. */
export interface WholeManifest extends ReleaseManifest {
  version: number
  frame: string
  /** By survey square: its streets' names, and its street graph (a release may be made without). */
  names: TileList
  graph?: TileList
  life?: ReleaseLibrary
  cars?: ReleaseLibrary
  credits: string[]
  attribution?: ReleaseFile
  /** Only an old release with rebuilt buildings of its own has this, and no build takes one. */
  buildings?: unknown
}

// ── Pictures ──

/** Eight bits a sample, RGBA, rows from the top. */
export interface Picture { width: number; height: number; data: Bytes }
/** A PNG at full precision: samples 0 to 65535, RGBA. `depth` is what the file had. */
export interface DeepPicture { width: number; height: number; depth: number; data: Uint16Array<ArrayBuffer> }

// ── Meshes ──

/** A triangle list with a normal and a picture coordinate for each vertex. */
export interface Mesh { positions: Floats; normals: Floats; uvs: Floats; indices: Uint32Array<ArrayBuffer> }

/** A picture in a GLB. A file outside the GLB has no `bufferView`. */
export interface GlbImage { name?: string; mimeType?: string; bufferView?: number }
/** Where a material names a texture. */
export interface GlbTextureInfo { index: number; extras?: { edges?: string } }
/**
 * What the readers here take from the JSON of a GLB that Blender or assemble/ wrote. Nothing checks a file against it: a
 * reader refuses what it cannot read. The lists that are not optional are in every GLB with a mesh.
 */
export interface GlbJson {
  nodes?: { name?: string; mesh?: number; matrix?: number[]; translation?: number[]; rotation?: number[]; scale?: number[]; extras?: Record<string, unknown> }[]
  meshes: { name?: string; primitives: { attributes: Record<string, number>; indices: number; material?: number }[] }[]
  accessors: { bufferView: number; byteOffset?: number; componentType: number; count: number; type: string }[]
  bufferViews: { byteOffset?: number; byteLength: number; byteStride?: number }[]
  materials?: {
    pbrMetallicRoughness?: { baseColorTexture?: GlbTextureInfo; baseColorFactor?: number[]; roughnessFactor?: number }
    normalTexture?: GlbTextureInfo
    alphaMode?: string
    /** The maps glTF has no place for (assemble/partmaps.py). */
    extras?: { maskTexture?: GlbTextureInfo; materialTexture?: GlbTextureInfo }
  }[]
  textures?: { source?: number }[]
  images?: GlbImage[]
}

/** The one mesh of a simple GLB, with its pictures as the PNG files in it (oracle-diff.ts `readSimpleGlb`). */
export interface SimpleGlb extends Mesh { basePng: Bytes | null; normalPng: Bytes | null }

/** One node of an assembled car's GLB (husk-read.ts `readGlbParts`). */
export interface GlbPart {
  name: string
  positions: Floats
  normals: Floats
  uvs: Floats | null
  indices: Uint32Array<ArrayBuffer>
  /** PNG files, null where the node has none. */
  basePng: Bytes | null
  normalPng: Bytes | null
  maskPng: Bytes | null
  materialPng: Bytes | null
  /** 'distance' when assemble/partmaps.py wrote the map, null for hard texels. */
  maskEdges: string | null
  materialEdges: string | null
  baseColor: number[]
  roughness: number
  blend: boolean
  /** What the modeller wrote on the node. Each reader checks what it takes from it. */
  extras: Record<string, unknown> | null
}

/** A baked car's HMS1 payload (gates/hms-read.ts `decodeHms`). Positions are fine cells. */
export interface HmsMesh {
  positions: Floats
  normals: Floats
  uvs: Floats
  /** One value for each vertex. */
  layer: Bytes
  flags: Bytes
  sub: Bytes
  part: Bytes
  indices: Uint16Array<ArrayBuffer>
  /** One value for each triangle. */
  triLayer: Bytes
  triSub: Bytes
  triPart: Bytes
  triangles: number
}

/** Cells of a car: a kind each (0: empty), along x first, then across (z), then up (y). */
export type Kinds = Uint16Array<ArrayBuffer>
/** Whether a kind is the car's paint. */
export type IsPaint = (kind: number) => boolean
/** Where a wheel stands in a car's cells: its hub along and up, and its radius. */
export interface WheelWell { x: number; y: number; r: number }

// ── Captures: the baked car and its source, drawn from one camera (oracle-diff.ts) ──

export interface CaptureHeader {
  width: number
  height: number
  /** Pixels of the capture to one of the canvas, each way. */
  ss?: number
  near: number
  far: number
  cellScale?: number
  /** 1 is near and 0 is far. Left out by the oldest captures. */
  reversedZ?: boolean
  /** The camera's view and projection, column-major. Only the zebra overlay needs it. */
  vp?: number[]
  [more: string]: unknown
}

/** What the page drew: `CAPTURE_PLANES` says how many values each plane has for a pixel. */
export type CapturePlanes = {
  bakedLayer: Bytes
  bakedAlbedo: Bytes
  bakedNormal: Int8Array<ArrayBuffer>
  bakedDepth: Floats
  rawAlbedo: Bytes
  rawNormal: Int8Array<ArrayBuffer>
  rawWheel: Bytes
  rawDepth: Floats
  /** Layer, flags, sub-role and part. */
  bakedTags: Bytes
}
/** A capture as `decodeCapture` gives it. */
export interface Capture extends CapturePlanes { header: CaptureHeader }

/** Pixels that hang together and are wrong together. Pixels of the capture. */
export interface Blob {
  id: number
  area: number
  meanError: number
  peak: number
  score: number
  /** Left, top, width, height. */
  bbox: [number, number, number, number]
  centroid: [number, number]
  pickPx: [number, number]
}

// ── A car's source model, before it is baked (source-gate.ts) ──

/** The body of a split GLB. One without normals is refused, and one without coordinates has no paint to read. */
export interface SplitBody { positions: Floats; normals: Floats; uvs: Floats | null; indices: Indices }
export interface SplitWheel { /** `fl`, `rr` and so on, from the node's name. */ tag: string; positions: Floats }
export interface SplitCar { body: SplitBody; wheels: SplitWheel[]; texture: Picture | null }
/** A split car in the gate's frame: y up, x along, in cells. */
export interface PosedCar { size: Vec3; cellsPerUnit: number; body: SplitBody; wheels: SplitWheel[] }

/** The posed body as one of the five views sees it. `depth` is not finite where nothing is drawn. */
export interface SourceView {
  name: string
  W: number
  H: number
  depth: Floats
  normal: Floats
  uv: Floats
  /** `paintViews` adds these two. No colours for a car without a picture. */
  paint?: Mask
  rgb?: Bytes | null
}
export type SourceViews = Record<string, SourceView>

// ── Assembled cars (husk-read.ts) ──

/** A wheel in the manifest that assemble/ writes beside a car's GLB. Millimetres. */
export interface ManifestWheel {
  /** Along and up. */
  arch_centre_mm: [number, number]
  arch_radius_mm: number
  default_centre_y_mm: number
  default_outer_face_outboard_mm: number
  lip_plane_outboard_mm: number
  radius_mm: { default: number }
  width_mm: { default: number }
}
export interface CarManifest {
  car_length_mm: number
  wheel_id?: string
  /** By name: `front_left` and so on. */
  wheels: { wheels: Record<string, ManifestWheel> }
  [more: string]: unknown
}

/** How a manifest's millimetres lie in the pack's fine cells (`huskFrame`). */
export interface HuskFrame {
  mmPerUnit: number
  /** 1 when the model already faces +x, -1 when it is turned. */
  sx: 1 | -1
  groundMm: number
  centre: Vec3
  lengthMm: number
  point: (x: number, y: number, z: number) => Vec3
}

/** A default wheel in the pack's frame (`huskWheels`). Fine cells. */
export interface HuskWheel {
  name: string
  axle: 'front' | 'rear'
  centre: Vec3
  radius: number
  width: number
  /** Along and up. */
  arch: { centre: [number, number]; radius: number }
  lip: number
}

// ── The record of a car, as the game loads it ──

/** Cells as runs: `runs` is base64 of LEB128 pairs, how many and which entry of `palette`. */
export interface CoarseRuns { palette: number[]; runs: string; /** What each palette entry is: `paint`, `glass` and so on. */ roles?: string[] }

/** What coarse-core.ts writes. Records from other tools have more. */
export interface CoarseCarRecord {
  name: string
  kind: 'car'
  size: Vec3
  body: CoarseRuns
  motor: Motor
  controls: string
  seats: Vec3[]
  eye: Vec3
  /** Front left, front right, rear left, rear right. */
  wheelProfile: FootProfile[]
  looks: unknown[]
  variants: { name: string; body: number[]; looks: unknown[] }[]
  coreFrom: string
}

/** A drawn wheel at rest, in the car's coarse cells. The lowest point is `minY`. */
export interface HeroWheelProfile { restHubY: number; centerLat: number; radius: number; width: number; minY?: number }

/** The record beside a baked car's HMS1 files (gates/hms-read.ts `readBake`). The bake is retired (#1601): these are kept files. */
export interface BakedCarRecord {
  name?: string
  size: number[]
  eye: number[]
  seats: number[][]
  motor?: Motor
  body?: CoarseRuns
  looks?: Fine[]
  heroWheels?: HeroWheelProfile[]
  heroMesh: { url: string }
  /** The far skin. */
  heroLod1?: { url: string }
  heroSubMeshes?: { id: string; slot: string; descriptor?: { url: string }; transform: number[] }[]
  heroSurfaceMask?: { url: string }
  heroRestBox?: { size: number[]; per: number; low: number[] }
  [more: string]: unknown
}

// ── The table of hero cars (hero-vehicles.ts) ──

/** From and to, as shares of 0 to 1. */
export type Share = [number, number]
/** A named box of a car's shell, for a gate. */
export interface HeroPart { name: string; layer: string; minArea: number; side?: 'left' | 'right'; zone?: { x?: Share; y?: Share; z?: Share } }
export type { HeroLamps }
/** The rubber round the cabin's glass: five columns, by hand (`top` and `foot`) or measured (`columns`). */
export interface HeroSeals { top?: Vec3[]; foot?: Vec3[]; columns?: Vec3[]; inset?: number }
export interface HeroPose { long: number; pad: number; fitTall: number; fitWide: number; flipFront: boolean; symmetrize: boolean; bilateralIters: number; creaseCos: number }
/** What a car's cabin is laid in: a kind (cabin-kinds.ts) for each surface, and which screen, wheel and headrests. */
export interface CabinLook {
  seat: number; bolster: number; seam: number; base: number
  dashTop: number; dashFace: number; strip: number; slot: number; lower: number
  card: number; cap: number; insert: number; armrest: number; floor: number
  rim: number; spoke: number; hub: number; accent: number
  screen: 'marconi' | 'richter'
  spokes: 'two' | 'three'
  headrest: 'one-piece' | 'apart'
}
/** How a vehicle drives: what replaces these numbers of its motor. Speeds are cells a second. */
export interface Handling { power: number; top: number; grip: number; steer: number; tough: number; sport?: number; heavy?: number; /** Kilograms, or the whole ballast. */ mass?: number | MassSpec; /** Height of the middle of mass over the road, cells. */ low?: number }
/** The real car's published sizes, millimetres. */
export interface RealCarDims { length: number; width: number; height: number; wheelbase: number; trackFront: number; trackRear: number; overhangFront?: number; overhangRear?: number; clearance?: number; source: string }
/** The gap over each tyre in a square-on photograph of the real car, as a share of the tyre's radius. */
export interface ArchPhoto { frontOverRadius?: number; rearOverRadius?: number; source?: string }
export interface HeroWheelSpec extends WheelSpec { dims?: RealCarDims; archPhoto?: ArchPhoto }
/** `[x0, x1, y0, y1, z0, z1]` in posed fine cells, and whether its mirror image across the car's middle counts too. */
export type EraseBox = [x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, mirror?: boolean]
export type Axis = 'x' | 'y' | 'z'
/** A part to thicken about its own middle plane (source-fair.ts `thickenBoxes`). */
export interface ThickenSpec { box: [number, number, number, number, number, number]; mirror?: boolean; axis?: Axis; factor: number; fade?: { axis: Axis; full: number; none: number } }
/** One picture the workbench takes. `strobe` is the phase a livery's strobes are pinned in (page/workbench-camera.ts). */
export interface WorkbenchShot { name: string; env: string; light?: string; hour?: number; scenario?: string; preset?: string; variant?: string; strobe?: StrobePhase }
/** A box of a shot to look at closely, in pixels of a 1280 x 720 picture. It is drawn `scale` times as large (4). */
export interface ShotCrop { roi: string; x: number; y: number; w: number; h: number; scale?: number }

export interface HeroVehicle {
  id: string
  name: string
  pose: HeroPose
  cabin: {
    look: CabinLook
    panes: number
    dPillarBaffles: boolean
    windscreenApron?: boolean
    seals: HeroSeals
  }
  wheels: HeroWheelSpec
  /** What differs from `DEFAULT_HERO_LAMPS`. */
  lamps?: Partial<HeroLamps>
  parts?: HeroPart[]
  handling: Handling
  bakeHandlingTraits?: boolean
  panoramicRoof?: boolean
  tail?: string
  powertrain?: string
  badges?: boolean
  colours: string[]
  /** The colour behind a paint's name, where it is not the usual one. */
  paints?: Record<string, string>
  shelf?: string
  glbs: string[]
  /** Paths on the machine that bakes. */
  glb: string
  refs: string
  /** How source-fair.ts turns `from` into `glb`. */
  sourceFix?: { from: string; erase: EraseBox[]; thicken?: ThickenSpec[]; /** What differs from `SOURCE_FAIR_DEFAULTS`, or false for no fairing. */ fair?: false | { graph?: Partial<FairFilter['graph']>; ball?: Partial<FairFilter['ball']> } }
  workbench: {
    suites: Record<string, readonly WorkbenchShot[]>
    /** By the shot's name. */
    crops: Record<string, readonly ShotCrop[]>
  }
}

// ── A built city, as its checks read it (check-*.ts, intro/route.ts). build.ts and bay/street_graph.py write it. ──

/** A release's manifest, which names a street graph for each square by its south-west corner ('550.7_4179.5'). */
export interface CityManifest extends ReleaseManifest { graph: TileList }
/** A file beside the tiles and the call of the core that reads it. */
export type CoreFile = [file: string, call: () => number]
/** What the core drops a loaded tile by. */
export type LoadedTile = [gx0: number, gz0: number, gstep: number]
/** The classes of a tile's surface: `tw` samples each way, `tstep` cells apart, from (`tx0`, `tz0`). */
export interface ClassGrid { tw: number; tx0: number; tz0: number; tstep: number; cls: Bytes }
