#!/usr/bin/env node
// Single repo SF verification and Gate 1 CLI for sculpted vehicles (#2213).
// Serves directly from this repository checkout (zero private engine forks),
// routes GPU captures through `node engine/heavy.mjs` (never private locks),
// and runs exact skinned-driver-vs-exported-GLB-triangle fit checks with hard zero-match guards.
//
// Usage:
//   node engine/factory/sculpt/sf-verify.ts --gate1 <exterior.glb> --out <dir> [--paint mirror|silver|authored]
//   node engine/factory/sculpt/sf-verify.ts --full <pkg-or-glb> --spec <rig.json> --out <dir> [--day-only] [--skip-gpu]
//   node engine/factory/sculpt/sf-verify.ts --check-driver <glb-or-pkg> --spec <rig.json> [--out <dir>]

import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type CharacterAsset, type CharacterClip, parseCharacterAuto } from '../../page/character-format.ts'
import type { EnvProbeStats } from '../../page/env-probe.ts'
import { decodeSculptedGlb, SCULPTED_VERTEX_STRIDE, type SculptedTierKind } from '../../page/sculpted-car-decode.ts'
import { defaultSculptedCarManifest, getSculptedCarManifest } from '../../page/sculpted-car-manifest.ts'
import type { Gltf, GltfMaterial, GltfNode, GltfPrimitive } from '../../sf/glb-read.ts'
import {
  GLB_CHUNK_BIN,
  GLB_CHUNK_JSON,
  GLB_MAGIC,
  GLB_VERSION,
  inspectSculptedGlbFile,
  inspectVlodFile,
  type VlodInfo,
  type VlodTier,
} from '../../sf/vlod-read.ts'
import {
  assertNonBlankFrame,
  assertZeroSessionErrors,
  gitStamp,
  stopStartedDaemon,
  type DaemonState,
  type GitStamp,
  type ImageLuma,
  type SessionAssert,
  type StagedAsset,
} from '../../sf/workbench.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
export const ENGINE_ROOT = resolve(HERE, '../..')
export const REPO_ROOT = resolve(ENGINE_ROOT, '..')
const HEAVY_SCRIPT = join(ENGINE_ROOT, 'heavy.mjs')
const WORKBENCH_SCRIPT = join(ENGINE_ROOT, 'sf', 'workbench.ts')
const DEFAULT_DRIVER_CHR = join(ENGINE_ROOT, 'sf', 'characters', 'style-c.chr')

export const VALID_PAINTS = Object.freeze(['mirror', 'silver', 'authored'])
export const DEFAULT_DRIVER_THRESHOLDS = Object.freeze({
  maxHandToRimMm: 15,
  minPedalClearanceMm: 0.1,
  maxPedalReachMm: 25,
  minHeadroomMm: 35,
})

const DEFAULT_SHOE_SIZE_M = Object.freeze([0.275, 0.092, 0.098]) // length (+X), height (+Y), width (+Z)
const DEFAULT_STEER_CHECK_ANGLES = Object.freeze([0, 0.55, -0.55])
const DEFAULT_THROTTLE_STROKES = Object.freeze([0, 0.5, 1.0])
const DEFAULT_BRAKE_STROKES = Object.freeze([0, 1.0])
const MAX_LEG_REACH_M = 1.05

// ── What goes in and what comes out ───────────────────────────────────────────

/** A point or a direction: x forward, y up, z right, in meters of the vehicle. Always three numbers (`isVec3`). */
export type Vec3 = readonly number[]
/** 16 numbers, column by column. */
type Mat4 = ArrayLike<number>
interface Sides<T> { left: T; right: T }
export interface ModelBounds { min: number[]; max: number[]; size: number[] }

/** A material as glTF 2.0 names it, with what tells paint from the rest and what the check coat overrides. */
export interface CarMaterial extends GltfMaterial {
  name?: string
  alphaMode?: string
  emissiveFactor?: number[]
  emissiveTexture?: unknown
  /** `vwRole` is the sculpt tools' own mark: `paint`, `cabin`, ... */
  extras?: { vwRole?: unknown; role?: unknown; [more: string]: unknown }
  extensions?: {
    KHR_materials_transmission?: { transmissionFactor?: number }
    KHR_materials_clearcoat?: { clearcoatFactor?: number; clearcoatRoughnessFactor?: number }
    [more: string]: unknown
  }
  pbrMetallicRoughness?: GltfMaterial['pbrMetallicRoughness'] & { baseColorFactor?: number[]; metallicFactor?: number; roughnessFactor?: number }
}
/** A car GLB's JSON as its file has it: any list may be missing. */
export interface CarGltf extends Partial<Omit<Gltf, 'nodes' | 'meshes' | 'materials'>> {
  nodes?: (GltfNode & { extras?: Record<string, unknown> })[]
  meshes?: { name?: string; primitives?: GltfPrimitive[] }[]
  materials?: CarMaterial[]
  extensionsUsed?: string[]
}

/** A triangle with what the distance checks need of it. `n` is the normal, not of unit length; `n2` is its square. */
export interface Tri { p: readonly Vec3[]; edges: number[][]; n: number[]; n2: number; lo: number[]; hi: number[] }
/** Where in the GLB a triangle is from. `nodePath` is every node from the root, with `/` between. */
export interface TriSource { nodeName: string; nodePath: string; meshName: string; materialName: string }
export interface GlbTri extends Tri, TriSource {}
export interface GlbNode {
  index: number
  name: string
  path: string
  worldMat: number[]
  worldOrigin: number[]
  extras: Record<string, unknown> | null
}
export interface GlbTriangles {
  gltf: CarGltf
  triangles: GlbTri[]
  nodesByName: Map<string, GlbNode>
  nodeNames: string[]
  materialNames: string[]
  bounds: ModelBounds
}
/** A box of the tree: a leaf has `tris`, any other has two boxes in it. */
export type BvhNode = { lo: number[]; hi: number[] } & (
  | { tris: readonly GlbTri[]; left?: undefined; right?: undefined }
  | { tris?: undefined; left: BvhNode; right: BvhNode }
)
/** How far the roof is over a point. With no roof over it there is nothing to measure. */
export type Headroom =
  | { covered: false; penetrated: false; roofYM: null; clearanceMm: null }
  | { covered: true; penetrated: boolean; roofYM: number; clearanceMm: number }

/** Joints of one arm, and every node that moves with the arm or with the forearm. */
interface ArmChain { arm: number; foreArm: number; hand: number; armSubtree: number[]; foreArmSubtree: number[] }
type SkinPart = 'leftHand' | 'rightHand' | 'leftFoot' | 'rightFoot' | 'head'
/** The skinned driver: its file, its `Driving` clip, and the vertices and faces of each part that is checked. */
interface DriverModel {
  asset: CharacterAsset
  driveClip: CharacterClip
  groups: Record<SkinPart | 'hips', Set<number>>
  arms: Sides<ArmChain | null>
  faces: Record<SkinPart, number[][]>
}
/** The driver in the seat, in vehicle meters. */
interface DriverPose {
  source: 'skinned-chr' | 'synthetic-rig'
  hipCenter: number[]
  headTop: Vec3
  headTris: Tri[]
  leftHandTris: Tri[]
  rightHandTris: Tri[]
  /** The shoes with the accelerator pressed this far, 0 to 1. */
  buildShoes(stroke?: number): { leftShoeTris: Tri[]; rightShoeTris: Tri[] }
}

// ── The rig spec ──

/** Which triangles of the GLB a part is: those that match the nodes, the materials and the box. */
export interface TriSelector {
  nodes: string[]
  materials: string[]
  nodePattern: string | null
  materialPattern: string | null
  /** The low corner and the high one. */
  boxMeters: Vec3[] | null
}
/** The same as a person may write it: `normalizeSelector` takes all of these names. */
export interface SelectorInput {
  node?: string
  nodes?: string[]
  names?: string[]
  rimNode?: string
  rimNodes?: string[]
  material?: string
  materials?: string[]
  rimMaterial?: string
  rimMaterials?: string[]
  nodePattern?: string
  materialPattern?: string
  boxMeters?: Vec3[]
}
/** Left and right, as `{ left, right }` or as `[left, right]`. */
interface SidesInput<T> { left?: T; right?: T; [index: number]: T | undefined }
interface PedalInput extends SelectorInput { pivot: Vec3; axis: Vec3; maxTravelRad: number; strokes?: number[] }
interface DoorInput { node?: string; pivot: Vec3; axis: Vec3; openRadians: number }
/** A wheel's middle is its `pivot`, or its `hub`. */
type WheelInput = { node?: string; radiusMeters: number } & ({ pivot: Vec3; hub?: Vec3 } | { pivot?: undefined; hub: Vec3 })
type WheelCorner = 'fl' | 'fr' | 'rl' | 'rr'
/** Joints of a stand-in driver, from `animOrigin`. */
type RigOffsets = Record<'leftHandOffset' | 'rightHandOffset' | 'leftAnkleOffset' | 'rightAnkleOffset' | 'headTopOffset', Vec3>
export interface DriverThresholds { maxHandToRimMm: number; minPedalClearanceMm: number; maxPedalReachMm: number; minHeadroomMm: number }

/**
 * A rig spec as a person writes it, a JSON file. This is what a right one holds: `validateRigSpec` checks each field
 * that is not optional and says what is missing or wrong. Points are in meters of the vehicle.
 */
export interface RigSpecInput {
  id?: string
  axes: { forward: string; up: string; right: string }
  fit?: number
  /** Either is read when `driver.seatHip` is missing. */
  seatHip?: Vec3
  seat?: Vec3
  driver: {
    /** Where the hips sit, as measured from the seat. */
    seatHip?: Vec3
    /** Where the character's root is put; `origin` is its older name. */
    animOrigin?: Vec3
    origin?: Vec3
    allowCoincidentOrigin?: boolean
    ankles?: SidesInput<Vec3> | null
    eye?: Vec3
    headTop?: Vec3
    rig?: RigOffsets
    shoePitch?: SidesInput<number>
    shoeSizeMeters?: Vec3
    handOffsetMeters?: Vec3
    throttleFollowRad?: number
    throttleAnkleShiftMeters?: Vec3
    cabinHeightMeters?: number
    cabinHalfWidthMeters?: number
    useArmIk?: boolean
    characterChr?: string
    donorChr?: string
  }
  steering: SelectorInput & {
    pivot: Vec3
    axis: Vec3
    radiusMeters: number
    gripOffsetMeters?: number
    gripAngleRad?: number
    checkTurnAngles?: number[]
  }
  pedals: { accelerator: PedalInput; brake: PedalInput; footrest?: SelectorInput | null }
  roof: SelectorInput
  doors: Record<'fl' | 'fr', DoorInput>
  wheels: Record<WheelCorner, WheelInput>
  thresholds?: Partial<DriverThresholds>
}

interface PedalSpec {
  node: string | null
  pivot: number[]
  axis: number[]
  maxTravelRad: number
  /** How far it is pressed at each check, 0 to 1. Rest is always one. */
  strokes: number[]
  selector: TriSelector
}
interface DoorSpec { node: string; pivot: number[]; axis: number[]; openRadians: number }
interface WheelSpec { node: string; pivot: number[]; radiusMeters: number }
/** A checked spec with every default filled in. */
export interface RigSpec {
  id: string
  axes: RigSpecInput['axes']
  fit: number
  driver: {
    seatHip: number[]
    animOrigin: number[]
    eye: number[]
    explicitHeadTop: number[] | null
    ankles: Sides<number[]> | null
    /** Left, right; radians. */
    shoePitch: number[]
    /** Length, height, width. */
    shoeSizeMeters: number[]
    handOffsetMeters: number[]
    throttleFollowRad: number
    throttleAnkleShiftMeters: number[]
    cabinHeightMeters: number
    cabinHalfWidthMeters: number
    useArmIk: boolean
    characterChr: string | null
    donorChr: string | null
    /** Instead of the skinned character. */
    rig: RigOffsets | null
  }
  steering: {
    node: string | null
    pivot: number[]
    axis: number[]
    radiusMeters: number
    gripOffsetMeters: number
    gripAngleRad: number
    checkTurnAngles: number[]
    selector: TriSelector
  }
  pedals: { accelerator: PedalSpec; brake: PedalSpec; footrest: { selector: TriSelector } | null }
  roof: { selector: TriSelector }
  doors: Record<'fl' | 'fr', DoorSpec>
  wheels: Record<WheelCorner, WheelSpec>
  thresholds: DriverThresholds
}
export type RigSpecVerdict =
  | { ok: true; errors: string[]; warnings: string[]; normalized: RigSpec }
  | { ok: false; errors: string[]; warnings: string[]; normalized: null }

// ── The verdicts ──

/** Something that fails a check. `code` is for a program to read, `message` for a person. */
export interface Finding { code: string; message: string; renderProbe?: RenderProbe | null }
/** Something the driver does not fit, with the numbers that the check had. */
export interface FitFailure extends Finding {
  part?: string
  selector?: TriSelector
  side?: 'left' | 'right'
  pedal?: 'accelerator' | 'brake'
  stroke?: number
  steerAngleRad?: number
  hitPairs?: number
  penetrationMm?: number
  clearanceMm?: number
  distanceMm?: number
  limitMm?: number
  /** Which head: the skinned one or the spec's own point. */
  source?: string
  headTopMeters?: Vec3
  roofYMeters?: number
  headToRoofVerticalMm?: number
}
interface PedalPose {
  stroke: number
  pedalAngleRad: number
  rightClearanceMm: number
  rightHitPairs: number
  rightPenetrationMm: number
  leftHitPairs: number
  leftPenetrationMm: number
}
/** One pose that was measured. */
export type FitPose =
  | { kind: 'steering'; steerAngleRad: number; leftHandToRimMm: number; rightHandToRimMm: number }
  | (PedalPose & { kind: 'accelerator' })
  | (PedalPose & { kind: 'brake'; leftClearanceMm: number })
  | {
    kind: 'headroom'
    source: string
    headTopMeters: number[]
    coveredByRoof: boolean
    penetrated: boolean
    roofYMeters: number | null
    headToRoofVerticalMm: number | null
    headToRoof3dMm: number
    headHitPairs: number
  }
/** The worst over all poses. The two of the head are null when no roof covers it. */
export interface FitMetrics {
  leftHandToRimMaxMm: number
  rightHandToRimMaxMm: number
  rightShoeToAcceleratorMinMm: number
  rightShoeToAcceleratorMaxMm: number
  rightShoeToAcceleratorMaxPenetrationMm: number
  rightShoeToBrakeMinMm: number
  leftShoeToBrakeMinMm: number
  shoeMaxPenetrationMm: number
  headToRoofClearanceMm: number | null
  headToRoofVerticalMm: number | null
}
/** `source` and `metricsMm` are null when the spec is wrong or a part has no triangles: then nothing was measured. */
export interface DriverFitReport {
  ok: boolean
  specValid: boolean
  source: DriverPose['source'] | null
  specErrors: string[]
  specWarnings: string[]
  matchedTriangles: Record<'steeringRim' | 'accelerator' | 'brake' | 'roof' | 'footrest', number>
  metricsMm: FitMetrics | null
  poses: FitPose[]
  failures: FitFailure[]
}

// ── The views ──

/** One picture to take. `atRel` and `lookRel` are meters from the middle of the car, on the floor. */
export interface CaptureShot {
  name: string
  file: string
  env: 'city' | 'podium'
  hour: number
  light: string
  atRel: number[]
  lookRel: number[]
  /** Degrees. */
  fov: number
  /** How far the left and the right door are open, radians. */
  doors: number[]
  lamps: { head: number; brake: number; reverse: number }
}
export interface Gate1Plan { mode: 'gate1'; paint: string; shots: CaptureShot[] }
export interface FullPlan { mode: 'full'; night: boolean; shots: CaptureShot[] }
/** The files of a car. Those of a bare GLB are null but for `hiPath`. */
export interface SculptPackage {
  kind: 'glb' | 'dir'
  id: string
  hiPath: string
  basePath: string | null
  understructurePath: string | null
  corePath: string | null
}

// ── The page and its workbench ──
// This checkout's own workbench page answers through the Studio bridge as JSON (sf/workbench.ts, "What the page
// answers"). Its answers are taken for these shapes, which name only what is read here.

/** `ok: false` and `error` when it was refused. */
interface StudioAnswer { ok?: boolean; error?: string; result?: unknown }
/** What each workbench tool that is called here answers. `origin` is in cells of 10 cm. */
interface StageStatus { asset?: (StagedAsset & { origin?: number[]; boundsM?: number[] }) | null }
interface OpAnswers {
  assert: SessionAssert | null
  /** `value` is whatever the expression gave. */
  eval: { value?: unknown } | null
  frame: { width: number; height: number; imageBase64?: string }
}
/** Whether the page draws the car in the street, and whether the street's reflections are ready. */
export interface RenderProbe {
  environment: string | null
  renderer: string | null
  sculpted: { on: boolean; loaded: boolean; hiReady: boolean; draws: number; triangles: number; name: string | null } | null
  envProbe: Pick<EnvProbeStats, 'active' | 'warmed' | 'size' | 'mips' | 'warmups' | 'faceUpdates' | 'lastTraceFaces'> | null
}
interface ProbeWarning { code: string; message: string; envProbe: RenderProbe['envProbe'] }
/** What went wrong in the page while it was drawing. */
export interface SessionErrors { ok: boolean; pageErrors: number; consoleErrors: number; httpErrors: number; gpuFaults: number; failures: string[] }
/** What `assertZeroSessionErrors` throws has this on it; any other error has none. */
interface SessionCheckPayload { failures?: string[]; diagnostics?: SessionAssert['diagnostics']; gpuFaults?: unknown[] }
interface SessionCheckError extends Error { payload?: SessionCheckPayload }
interface IsolatedWorkbench { st: DaemonState; pid: number | undefined; statePath: string; logPath: string; wbDir: string }
export interface CapturedFrame extends Pick<CaptureShot, 'name' | 'file' | 'env' | 'hour' | 'light'> {
  path: string
  width: number
  height: number
  bytes: number
  sha256: string
  luma: ImageLuma
}
interface CaptureRequest {
  stagedGlbBytes: Uint8Array
  stagedGlbSha256: string
  baseVlodPath?: string | null
  understructurePath?: string | null
  stageName: string
  bounds: ModelBounds
  spec?: RigSpec | null
  fit?: number
  shots: CaptureShot[]
  outDir: string
  viewport?: string
}
interface CaptureResult { frames: CapturedFrame[]; sessionErrors: SessionErrors; renderProbe: RenderProbe | null }

// ── The command line and the reports ──

/** `parseSfVerifyArgs` refuses a mode without the paths it needs, and gives `night` and `paint` once the mode is known. */
export interface SfVerifyOptions {
  mode: 'gate1' | 'full' | 'check-driver' | null
  gate1: string | null
  full: string | null
  checkDriver: boolean
  checkDriverTarget: string | null
  spec: string | null
  out: string | null
  /** One of `VALID_PAINTS`. */
  paint: string | null
  night: boolean | null
  dayOnly: boolean
  skipGpu: boolean
  dryRun: boolean
  noQueue: boolean
  /** `1280,720` */
  viewport: string
  help: boolean
}
export interface Gate1Options extends SfVerifyOptions { gate1: string; paint: string }
/** For `--full` and for `--check-driver`. */
export interface FullOptions extends SfVerifyOptions { mode: 'full' | 'check-driver'; spec: string; night: boolean }

export interface GlbGeometry {
  fileSha256: string
  bytes: number
  vertices: number
  triangles: number
  materials: number
  textures: number
  /** Null when the GLB has not all four wheels. */
  wheelbaseMeters: number | null
  bounds: ModelBounds
}
interface InputFile { path: string; sha256: string }
interface VerifyReport {
  dryRun: boolean
  ok: boolean
  geometry: GlbGeometry
  renderProbe: RenderProbe | null
  frames: CapturedFrame[]
  /** Null when nothing was drawn. */
  sessionErrors: SessionErrors | null
  findings: Finding[]
  warnings: ProbeWarning[]
  git: GitStamp
  timestamp: string
}
/** `gate1-report.json` */
export interface Gate1Report extends VerifyReport {
  mode: 'gate1'
  paint: string
  input: InputFile & { bytes: number }
  staged: { sha256: string; bytes: number; patchedMaterials: string[] }
  plan: Gate1Plan
  driverFit?: undefined
}
/** `sf-verify-report.json` */
export interface FullReport extends VerifyReport {
  mode: 'full' | 'check-driver'
  gpuExecuted: boolean
  inputs: {
    hi: InputFile & { bytes: number }
    baseVlod: { path: string; sha256: string | null; tiers: VlodTier[] } | null
    understructure: InputFile | null
    spec: InputFile
  }
  driverFit: DriverFitReport
  plan: FullPlan
}

// ── Vector & Matrix Math ──────────────────────────────────────────────────────

const sub3 = (a: Vec3, b: Vec3) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const add3 = (a: Vec3, b: Vec3) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
const scale3 = (a: Vec3, s: number) => [a[0] * s, a[1] * s, a[2] * s]
const dot3 = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross3 = (a: Vec3, b: Vec3) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
]
const len3 = (a: Vec3) => Math.hypot(a[0], a[1], a[2])
const dist3 = (a: Vec3, b: Vec3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x)
const unit3 = (a: Vec3) => {
  const l = len3(a)
  return l > 1e-12 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 0]
}
const isVec3 = (v: unknown): v is number[] => Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && Number.isFinite(n))

const MAT4_ID = Object.freeze([
  1, 0, 0, 0,
  0, 1, 0, 0,
  0, 0, 1, 0,
  0, 0, 0, 1,
])

function mulMat4(a: Mat4, b: Mat4) {
  const out: number[] = new Array(16)
  for (let c = 0; c < 4; c++) {
    const b0 = b[c * 4], b1 = b[c * 4 + 1], b2 = b[c * 4 + 2], b3 = b[c * 4 + 3]
    out[c * 4 + 0] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3
    out[c * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3
    out[c * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3
    out[c * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3
  }
  return out
}

function trsToMat4(t: readonly number[] | undefined, r: readonly number[] | undefined, s: readonly number[] | undefined) {
  const tx = t?.[0] ?? 0, ty = t?.[1] ?? 0, tz = t?.[2] ?? 0
  const sx = s?.[0] ?? 1, sy = s?.[1] ?? 1, sz = s?.[2] ?? 1
  const qx = r?.[0] ?? 0, qy = r?.[1] ?? 0, qz = r?.[2] ?? 0, qw = r?.[3] ?? 1
  const ql = Math.hypot(qx, qy, qz, qw) || 1
  const x = qx / ql, y = qy / ql, z = qz / ql, w = qw / ql
  const xx = x * x, yy = y * y, zz = z * z
  const xy = x * y, xz = x * z, yz = y * z
  const wx = w * x, wy = w * y, wz = w * z
  return [
    (1 - 2 * (yy + zz)) * sx, (2 * (xy + wz)) * sx, (2 * (xz - wy)) * sx, 0,
    (2 * (xy - wz)) * sy, (1 - 2 * (xx + zz)) * sy, (2 * (yz + wx)) * sy, 0,
    (2 * (xz + wy)) * sz, (2 * (yz - wx)) * sz, (1 - 2 * (xx + yy)) * sz, 0,
    tx, ty, tz, 1,
  ]
}

function transformPoint(m: Mat4, p: Vec3) {
  return [
    m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
    m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
    m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
  ]
}

function mulMat4Off(m: Mat4, o: number, v: ArrayLike<number>) {
  return [
    m[o + 12] + m[o + 0] * v[0] + m[o + 4] * v[1] + m[o + 8] * v[2],
    m[o + 13] + m[o + 1] * v[0] + m[o + 5] * v[1] + m[o + 9] * v[2],
    m[o + 14] + m[o + 2] * v[0] + m[o + 6] * v[1] + m[o + 10] * v[2],
  ]
}

/** Rodrigues rotation of point `p` around `[pivot, unit(axis)]` by `angleRad`. */
export function rotatePointAroundAxis(p: Vec3, pivot: Vec3, axis: Vec3, angleRad: number): number[] {
  if (Math.abs(angleRad) < 1e-12) return [p[0], p[1], p[2]]
  const k = unit3(axis)
  const v = sub3(p, pivot)
  const c = Math.cos(angleRad)
  const s = Math.sin(angleRad)
  const kv = cross3(k, v)
  const kdotv = dot3(k, v)
  return [
    pivot[0] + v[0] * c + kv[0] * s + k[0] * kdotv * (1 - c),
    pivot[1] + v[1] * c + kv[1] * s + k[1] * kdotv * (1 - c),
    pivot[2] + v[2] * c + kv[2] * s + k[2] * kdotv * (1 - c),
  ]
}

// ── File & Hashing Utilities ──────────────────────────────────────────────────

export function sha256Buffer(bytes: Uint8Array) {
  return createHash('sha256').update(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)).digest('hex')
}

export function sha256File(filePath: string) {
  return sha256Buffer(readFileSync(filePath))
}

function writeJsonAtomic(filePath: string, value: unknown) {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n')
  renameSync(tmp, filePath)
}

function encodeUniformRuns(cellCount: number) {
  const bytes: number[] = []
  let v = cellCount >>> 0
  do {
    let b = v & 127
    v >>>= 7
    if (v) b |= 128
    bytes.push(b)
  } while (v)
  bytes.push(0)
  return Buffer.from(bytes).toString('base64')
}

// ── GLB Chunk Parsing, Paint Check-Coat Patching, and Triangle Reader ─────────

export function parseGlbChunks(bytes: Uint8Array): { gltf: CarGltf; bin: Buffer; byteLength: number } {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  if (buf.byteLength < 20) throw new Error(`GLB truncated: ${buf.byteLength} bytes (need >= 20)`)
  const magic = buf.readUInt32LE(0)
  if (magic !== GLB_MAGIC) throw new Error(`Invalid GLB magic 0x${magic.toString(16)} (expected 0x${GLB_MAGIC.toString(16)})`)
  const version = buf.readUInt32LE(4)
  if (version !== GLB_VERSION) throw new Error(`Unsupported GLB version ${version} (expected 2)`)
  const totalLen = buf.readUInt32LE(8)
  if (totalLen !== buf.byteLength) {
    throw new Error(`GLB header byteLength (${totalLen}) does not match file size (${buf.byteLength})`)
  }
  const jsonLen = buf.readUInt32LE(12)
  const jsonType = buf.readUInt32LE(16)
  if (jsonType !== GLB_CHUNK_JSON || 20 + jsonLen > totalLen) {
    throw new Error(`Invalid GLB JSON chunk (type=0x${jsonType.toString(16)}, len=${jsonLen})`)
  }
  const gltf: CarGltf = JSON.parse(buf.toString('utf8', 20, 20 + jsonLen))
  let bin: Buffer = Buffer.alloc(0)
  const binHeaderOff = 20 + jsonLen
  if (binHeaderOff + 8 <= totalLen) {
    const binLen = buf.readUInt32LE(binHeaderOff)
    const binType = buf.readUInt32LE(binHeaderOff + 4)
    if (binType !== GLB_CHUNK_BIN || binHeaderOff + 8 + binLen > totalLen) {
      throw new Error(`Invalid GLB BIN chunk (type=0x${binType.toString(16)}, len=${binLen})`)
    }
    bin = buf.subarray(binHeaderOff + 8, binHeaderOff + 8 + binLen)
  }
  return { gltf, bin, byteLength: buf.byteLength }
}

export function packGlbChunks(gltf: CarGltf, binBytes: Uint8Array) {
  const jsonRaw = Buffer.from(JSON.stringify(gltf), 'utf8')
  const jsonPad = (4 - (jsonRaw.length % 4)) % 4
  const jsonChunkLen = jsonRaw.length + jsonPad
  const binBuf = Buffer.isBuffer(binBytes) ? binBytes : Buffer.from(binBytes)
  const binPad = (4 - (binBuf.byteLength % 4)) % 4
  const binChunkLen = binBuf.byteLength + binPad
  const hasBin = binBuf.byteLength > 0
  const totalLen = 12 + 8 + jsonChunkLen + (hasBin ? 8 + binChunkLen : 0)
  const out = Buffer.alloc(totalLen)
  out.writeUInt32LE(GLB_MAGIC, 0)
  out.writeUInt32LE(GLB_VERSION, 4)
  out.writeUInt32LE(totalLen, 8)
  let off = 12
  out.writeUInt32LE(jsonChunkLen, off); off += 4
  out.writeUInt32LE(GLB_CHUNK_JSON, off); off += 4
  jsonRaw.copy(out, off); off += jsonRaw.length
  for (let i = 0; i < jsonPad; i++) out[off++] = 0x20
  if (hasBin) {
    out.writeUInt32LE(binChunkLen, off); off += 4
    out.writeUInt32LE(GLB_CHUNK_BIN, off); off += 4
    binBuf.copy(out, off); off += binBuf.byteLength
  }
  return out
}

const PAINT_EXCLUDE_TOKENS = new Set([
  'glass', 'solar', 'windshield', 'windscreen', 'backlight', 'pane', 'window', 'frit', 'ceramic',
  'tire', 'tyre', 'rubber', 'weatherstrip', 'seal', 'gasket', 'chrome', 'nickel', 'alloy', 'forging',
  'brake', 'rotor', 'caliper', 'disc', 'lens', 'lamp', 'light', 'diode', 'led', 'optic', 'optics',
  'mirror', 'plastic', 'grille', 'grill', 'mesh', 'vent', 'liner', 'flocked', 'shut', 'carpet',
  'leather', 'cloth', 'alcantara', 'suede', 'seat', 'cabin', 'interior', 'dashboard', 'dash', 'pedal',
  'steering', 'steel', 'zinc', 'iron', 'graphite', 'basalt', 'obsidian', 'carbon', 'matte', 'satin',
  'badge', 'emblem', 'crest', 'roundel', 'logo', 'stag', 'wordmark', 'lettering', 'sign', 'decal', 'plate', 'exhaust', 'headliner', 'piano',
])
const PAINT_INCLUDE_TOKENS = new Set([
  'paint', 'clearcoat', 'lacquer', 'enamel', 'urethane', 'body', 'shell', 'exterior', 'fender',
  'hood', 'bonnet', 'door', 'quarter', 'roof', 'bumper', 'argent', 'returns', 'metallic', 'pearl', 'coat',
])

function nameTokens(name: string) {
  return String(name ?? '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
}

export function classifyPaintMaterials(gltf: CarGltf): number[] {
  const mats = Array.isArray(gltf?.materials) ? gltf.materials : []
  const explicit: number[] = []
  const heuristic: number[] = []
  const fallback: number[] = []
  for (let i = 0; i < mats.length; i++) {
    const m: CarMaterial = mats[i] ?? {}
    const tokens = nameTokens(m.name ?? `material_${i}`)
    const role = String(m.extras?.vwRole ?? m.extras?.role ?? '').toLowerCase()
    if (role === 'paint') {
      explicit.push(i)
      continue
    }
    if (role && role !== 'ordinary') continue
    const trans = Number(m.extensions?.KHR_materials_transmission?.transmissionFactor ?? 0)
    const alpha = m.alphaMode === 'BLEND' || (m.pbrMetallicRoughness?.baseColorFactor?.[3] ?? 1) < 0.99
    const emissive = (m.emissiveFactor ?? [0, 0, 0]).some((v: number) => v > 0.05) || Boolean(m.emissiveTexture)
    const textured = Boolean(m.pbrMetallicRoughness?.baseColorTexture)
    if (trans > 0.05 || alpha || emissive || textured) continue
    if (tokens.some((tok) => PAINT_EXCLUDE_TOKENS.has(tok))) continue
    if (tokens.some((tok) => PAINT_INCLUDE_TOKENS.has(tok))) heuristic.push(i)
    else fallback.push(i)
  }
  if (explicit.length > 0) return explicit
  if (heuristic.length > 0) return heuristic
  return fallback
}

/**
 * Returns staged GLB bytes with exterior paint overridden to a high-gloss mirror or metallic silver
 * reflection check coat (leaving the binary geometry chunk byte-identical).
 */
export function patchGlbPaintCoat(glbBytes: Uint8Array, paintMode = 'mirror'): { bytes: Buffer; patchedMaterials: string[]; sha256: string } {
  if (!VALID_PAINTS.includes(paintMode)) {
    throw new Error(`Invalid --paint "${paintMode}". Expected one of: ${VALID_PAINTS.join(', ')}`)
  }
  const buf = Buffer.isBuffer(glbBytes) ? glbBytes : Buffer.from(glbBytes)
  if (paintMode === 'authored') {
    return { bytes: buf, patchedMaterials: [], sha256: sha256Buffer(buf) }
  }
  const { gltf, bin } = parseGlbChunks(buf)
  const targets = classifyPaintMaterials(gltf)
  if (targets.length === 0) {
    throw new Error(
      `Cannot apply "${paintMode}" check coat: 0 exterior paint materials matched in GLB ` +
      `(materials: ${(gltf.materials ?? []).map((m, i) => m?.name ?? `#${i}`).join(', ') || 'none'}). ` +
      `Use --paint authored or tag paint materials with extras.vwRole = "paint".`,
    )
  }
  const cloned = structuredClone(gltf)
  const exts = new Set(Array.isArray(cloned.extensionsUsed) ? cloned.extensionsUsed : [])
  exts.add('KHR_materials_clearcoat')
  cloned.extensionsUsed = [...exts]

  const coatSpec = paintMode === 'mirror'
    ? {
        baseColorFactor: [0.84, 0.86, 0.90, 1.0],
        metallicFactor: 0.98,
        roughnessFactor: 0.035,
        clearcoatFactor: 1.0,
        clearcoatRoughnessFactor: 0.02,
        stripTextures: true,
      }
    : {
        baseColorFactor: [0.68, 0.71, 0.75, 1.0],
        metallicFactor: 0.85,
        roughnessFactor: 0.16,
        clearcoatFactor: 1.0,
        clearcoatRoughnessFactor: 0.04,
        stripTextures: false,
      }

  const patchedMaterials: string[] = []
  for (const idx of targets) {
    const mat = cloned.materials![idx] // (`targets` are places in this list.)
    patchedMaterials.push(mat.name ?? `material_${idx}`)
    const pbr = { ...(mat.pbrMetallicRoughness ?? {}) }
    pbr.baseColorFactor = [...coatSpec.baseColorFactor]
    pbr.metallicFactor = coatSpec.metallicFactor
    pbr.roughnessFactor = coatSpec.roughnessFactor
    if (coatSpec.stripTextures) {
      delete pbr.baseColorTexture
      delete pbr.metallicRoughnessTexture
      delete mat.normalTexture
    }
    mat.pbrMetallicRoughness = pbr
    mat.extensions = {
      ...(mat.extensions ?? {}),
      KHR_materials_clearcoat: {
        clearcoatFactor: coatSpec.clearcoatFactor,
        clearcoatRoughnessFactor: coatSpec.clearcoatRoughnessFactor,
      },
    }
    mat.extras = { ...(mat.extras ?? {}), vwRole: 'paint' }
  }
  const bytes = packGlbChunks(cloned, bin)
  return { bytes, patchedMaterials, sha256: sha256Buffer(bytes) }
}

/** Precomputes triangle edges, normal, and tight AABB for exact distance/intersection queries. */
export function makeTri(p: readonly Vec3[], meta: TriSource): GlbTri
export function makeTri(p: readonly Vec3[], meta?: null): Tri
export function makeTri(p: readonly Vec3[], meta: TriSource | null = null): Tri {
  const e0 = sub3(p[1], p[0])
  const e1 = sub3(p[2], p[1])
  const e2 = sub3(p[0], p[2])
  const n = cross3(e0, sub3(p[2], p[0]))
  const n2 = dot3(n, n)
  const lo = [
    Math.min(p[0][0], p[1][0], p[2][0]),
    Math.min(p[0][1], p[1][1], p[2][1]),
    Math.min(p[0][2], p[1][2], p[2][2]),
  ]
  const hi = [
    Math.max(p[0][0], p[1][0], p[2][0]),
    Math.max(p[0][1], p[1][1], p[2][1]),
    Math.max(p[0][2], p[1][2], p[2][2]),
  ]
  return { p, edges: [e0, e1, e2], n, n2, lo, hi, ...(meta ?? {}) }
}

export function rotateTriAroundAxis(t: GlbTri, pivot: Vec3, axis: Vec3, angleRad: number): GlbTri {
  if (Math.abs(angleRad) < 1e-12) return t
  return makeTri(
    [
      rotatePointAroundAxis(t.p[0], pivot, axis, angleRad),
      rotatePointAroundAxis(t.p[1], pivot, axis, angleRad),
      rotatePointAroundAxis(t.p[2], pivot, axis, angleRad),
    ],
    {
      nodeName: t.nodeName,
      nodePath: t.nodePath,
      meshName: t.meshName,
      materialName: t.materialName,
    },
  )
}

/** Pure Node/JS GLB triangle reader resolving full node hierarchy transforms into vehicle meters. */
export function readGlbTriangles(glbBytes: Uint8Array): GlbTriangles {
  const { gltf, bin } = parseGlbChunks(glbBytes)
  const nodes = Array.isArray(gltf.nodes) ? gltf.nodes : []
  const meshes = Array.isArray(gltf.meshes) ? gltf.meshes : []
  const materials = Array.isArray(gltf.materials) ? gltf.materials : []
  const accessors = Array.isArray(gltf.accessors) ? gltf.accessors : []
  const bufferViews = Array.isArray(gltf.bufferViews) ? gltf.bufferViews : []
  const sceneIdx = gltf.scene ?? 0
  const scene = gltf.scenes?.[sceneIdx]
  if (!scene || !Array.isArray(scene.nodes)) {
    throw new Error(`GLB has no valid default scene (scene=${sceneIdx})`)
  }

  const readPositions = (accIdx: number) => {
    const acc = accessors[accIdx]
    if (!acc || acc.type !== 'VEC3' || acc.componentType !== 5126) {
      throw new Error(`Unsupported POSITION accessor ${accIdx} (expected float32 VEC3)`)
    }
    const bv = bufferViews[acc.bufferView]
    if (!bv) throw new Error(`Missing bufferView ${acc.bufferView} for POSITION accessor ${accIdx}`)
    const baseOff = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0)
    const stride = bv.byteStride ?? 12
    const pts: number[][] = new Array(acc.count)
    for (let i = 0; i < acc.count; i++) {
      const o = baseOff + i * stride
      pts[i] = [bin.readFloatLE(o), bin.readFloatLE(o + 4), bin.readFloatLE(o + 8)]
    }
    return pts
  }

  const readIndices = (accIdx: number | null | undefined, vertCount: number) => {
    if (accIdx === undefined || accIdx === null) {
      const seq = new Uint32Array(vertCount)
      for (let i = 0; i < vertCount; i++) seq[i] = i
      return seq
    }
    const acc = accessors[accIdx]
    if (!acc || acc.type !== 'SCALAR') throw new Error(`Unsupported indices accessor ${accIdx}`)
    const bv = bufferViews[acc.bufferView]
    if (!bv) throw new Error(`Missing bufferView ${acc.bufferView} for indices accessor ${accIdx}`)
    const baseOff = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0)
    const compSize = acc.componentType === 5121 ? 1 : acc.componentType === 5123 ? 2 : acc.componentType === 5125 ? 4 : 0
    if (!compSize) throw new Error(`Unsupported index componentType ${acc.componentType}`)
    const stride = bv.byteStride ?? compSize
    const out = new Uint32Array(acc.count)
    for (let i = 0; i < acc.count; i++) {
      const o = baseOff + i * stride
      out[i] = compSize === 1 ? bin.readUInt8(o) : compSize === 2 ? bin.readUInt16LE(o) : bin.readUInt32LE(o)
    }
    return out
  }

  const triangles: GlbTri[] = []
  const nodesByName = new Map<string, GlbNode>()
  const nodeNames: string[] = []
  const materialNames = materials.map((m, i) => String(m?.name ?? `material_${i}`))
  const lo = [Infinity, Infinity, Infinity]
  const hi = [-Infinity, -Infinity, -Infinity]

  const walk = (nodeIdx: number, parentMat: Mat4, parentPath: string) => {
    const n = nodes[nodeIdx]
    if (!n) return
    const nodeName = String(n.name ?? `node_${nodeIdx}`)
    const nodePath = parentPath ? `${parentPath}/${nodeName}` : nodeName
    const localMat = Array.isArray(n.matrix) && n.matrix.length === 16
      ? n.matrix
      : trsToMat4(n.translation, n.rotation, n.scale)
    const worldMat = mulMat4(parentMat, localMat)
    const worldOrigin = [worldMat[12], worldMat[13], worldMat[14]]
    nodeNames.push(nodeName)
    nodesByName.set(nodeName, {
      index: nodeIdx,
      name: nodeName,
      path: nodePath,
      worldMat,
      worldOrigin,
      extras: n.extras ?? null,
    })

    if (n.mesh !== undefined && meshes[n.mesh]) {
      const mesh = meshes[n.mesh]
      const meshName = String(mesh.name ?? nodeName)
      for (const prim of mesh.primitives ?? []) {
        if (prim.mode !== undefined && prim.mode !== 4) continue
        if (prim.attributes?.POSITION === undefined) continue
        const rawPts = readPositions(prim.attributes.POSITION)
        const worldPts = rawPts.map((pt) => {
          const wp = transformPoint(worldMat, pt)
          for (let d = 0; d < 3; d++) {
            if (wp[d] < lo[d]) lo[d] = wp[d]
            if (wp[d] > hi[d]) hi[d] = wp[d]
          }
          return wp
        })
        const idx = readIndices(prim.indices, worldPts.length)
        const materialName = prim.material !== undefined ? (materialNames[prim.material] ?? `material_${prim.material}`) : 'default'
        for (let i = 0; i + 2 < idx.length; i += 3) {
          triangles.push(
            makeTri(
              [worldPts[idx[i]], worldPts[idx[i + 1]], worldPts[idx[i + 2]]],
              { nodeName, nodePath, meshName, materialName },
            ),
          )
        }
      }
    }
    for (const child of n.children ?? []) walk(child, worldMat, nodePath)
  }

  for (const rootId of scene.nodes) walk(rootId, MAT4_ID, '')

  const bounds = Number.isFinite(lo[0])
    ? { min: lo, max: hi, size: [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]] }
    : { min: [0, 0, 0], max: [0, 0, 0], size: [0, 0, 0] }

  return {
    gltf,
    triangles,
    nodesByName,
    nodeNames,
    materialNames,
    bounds,
  }
}

// ── Exact BVH & Triangle-Triangle Distance / Ray-Triangle Engine ──────────────

function pointInTriPlane(p: Vec3, t: Tri) {
  for (let i = 0; i < 3; i++) {
    if (dot3(t.n, cross3(t.edges[i], sub3(p, t.p[i]))) < -1e-9 * t.n2) return false
  }
  return true
}

function faceDistanceSq(a: Tri, b: Tri, bestSq: number) {
  const d0 = dot3(b.n, sub3(a.p[0], b.p[0]))
  const d1 = dot3(b.n, sub3(a.p[1], b.p[0]))
  const d2 = dot3(b.n, sub3(a.p[2], b.p[0]))
  const d = [d0, d1, d2]
  for (let i = 0; i < 3; i++) {
    const x = d[i], y = d[(i + 1) % 3], p = a.p[i]
    if (x * y < 0) {
      const t = x / (x - y)
      const hit = [p[0] + a.edges[i][0] * t, p[1] + a.edges[i][1] * t, p[2] + a.edges[i][2] * t]
      if (pointInTriPlane(hit, b)) return 0
    }
    if (x * x < bestSq * b.n2 && pointInTriPlane(p, b)) {
      bestSq = (x * x) / b.n2
    }
  }
  return bestSq
}

/** Exact squared Euclidean distance between two 3D triangles (`0` when intersecting or touching). */
export function triTriDistanceSq(a: Tri, b: Tri, bestSq = Infinity): number {
  if (a.n2 <= 1e-18 || b.n2 <= 1e-18) return bestSq
  bestSq = faceDistanceSq(a, b, bestSq)
  if (bestSq <= 0) return 0
  bestSq = faceDistanceSq(b, a, bestSq)
  if (bestSq <= 0) return 0
  for (let i = 0; i < 3; i++) {
    const u = a.edges[i]
    const A = dot3(u, u)
    if (A <= 1e-18) continue
    for (let j = 0; j < 3; j++) {
      const v = b.edges[j]
      const C = dot3(v, v)
      if (C <= 1e-18) continue
      const w = sub3(a.p[i], b.p[j])
      const B = dot3(u, v)
      const D = dot3(u, w)
      const E = dot3(v, w)
      const det = A * C - B * B
      let s = det > 1e-12 * A * C ? clamp01((B * E - C * D) / det) : 0
      const t = clamp01((B * s + E) / C)
      s = clamp01((B * t - D) / A)
      const dx = w[0] + s * u[0] - t * v[0]
      const dy = w[1] + s * u[1] - t * v[1]
      const dz = w[2] + s * u[2] - t * v[2]
      const sq = dx * dx + dy * dy + dz * dz
      if (sq < bestSq) bestSq = sq
    }
  }
  return bestSq
}

/** Exact squared distance from point `p` to triangle `t` (all 7 Voronoi regions). */
export function pointTriDistanceSq(p: Vec3, t: Tri): number {
  const a = t.p[0], b = t.p[1], c = t.p[2]
  const ab = sub3(b, a), ac = sub3(c, a), ap = sub3(p, a)
  const d1 = dot3(ab, ap), d2 = dot3(ac, ap)
  if (d1 <= 0 && d2 <= 0) return dot3(ap, ap)
  const bp = sub3(p, b)
  const d3 = dot3(ab, bp), d4 = dot3(ac, bp)
  if (d3 >= 0 && d4 <= d3) return dot3(bp, bp)
  const vc = d1 * d4 - d3 * d2
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3)
    const q = add3(a, scale3(ab, v))
    const d = sub3(p, q)
    return dot3(d, d)
  }
  const cp = sub3(p, c)
  const d5 = dot3(ab, cp), d6 = dot3(ac, cp)
  if (d6 >= 0 && d5 <= d6) return dot3(cp, cp)
  const vb = d5 * d2 - d1 * d6
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6)
    const q = add3(a, scale3(ac, w))
    const d = sub3(p, q)
    return dot3(d, d)
  }
  const va = d3 * d6 - d5 * d4
  if (va <= 0 && (d4 - d3) >= 0 && (d5 - d6) >= 0) {
    const w = (d4 - d3) / ((d4 - d3) + (d5 - d6))
    const q = add3(b, scale3(sub3(c, b), w))
    const d = sub3(p, q)
    return dot3(d, d)
  }
  const denom = 1 / (va + vb + vc)
  const v = vb * denom
  const w = vc * denom
  const q = add3(a, add3(scale3(ab, v), scale3(ac, w)))
  const d = sub3(p, q)
  return dot3(d, d)
}

/**
 * Exact vertical ray-triangle intersection along vehicle up (+Y) at horizontal `(x, z)`.
 * Returns interpolated surface `yHit` if `(x, z)` lies inside triangle `t`'s XZ projection, else `null`.
 */
export function verticalRayHitRoofY(x: number, z: number, t: Tri): number | null {
  if (x < t.lo[0] - 1e-7 || x > t.hi[0] + 1e-7 || z < t.lo[2] - 1e-7 || z > t.hi[2] + 1e-7) return null
  const [ax, ay, az] = t.p[0]
  const [bx, by, bz] = t.p[1]
  const [cx, cy, cz] = t.p[2]
  const v0x = bx - ax, v0z = bz - az
  const v1x = cx - ax, v1z = cz - az
  const det = v0x * v1z - v1x * v0z
  if (Math.abs(det) < 1e-12) return null
  const px = x - ax, pz = z - az
  const inv = 1 / det
  const v = (px * v1z - v1x * pz) * inv
  const w = (v0x * pz - px * v0z) * inv
  const u = 1 - v - w
  if (u < -1e-7 || v < -1e-7 || w < -1e-7) return null
  return u * ay + v * by + w * cy
}

/**
 * Evaluates vertical headroom along +Y from `headTop` against roof triangles using exact barycentric
 * ray-triangle intersection. Fails when no roof covers `(headTop[0], headTop[2])` or when `headTop[1]`
 * penetrates/pokes above the roof.
 */
export function measureHeadroomVertical(headTop: Vec3, roofTris: readonly Tri[]): Headroom {
  const [hx, hy, hz] = headTop
  const hits: number[] = []
  for (const t of roofTris) {
    const yHit = verticalRayHitRoofY(hx, hz, t)
    if (yHit !== null) hits.push(yHit)
  }
  if (hits.length === 0) {
    return { covered: false, penetrated: false, roofYM: null, clearanceMm: null }
  }
  const above = hits.filter((y) => y > hy)
  const atOrBelow = hits.filter((y) => y <= hy)
  const maxRoofY = Math.max(...hits)
  if (above.length === 0) {
    // Head crown is at or strictly above every roof surface at (hx, hz) -> poking through roof!
    return {
      covered: true,
      penetrated: true,
      roofYM: maxRoofY,
      clearanceMm: (maxRoofY - hy) * 1000,
    }
  }
  const minAbove = Math.min(...above)
  // Check if any lower roof/headliner layer sits below headTop (between head base and crown):
  const hitInsideHead = atOrBelow.some((y) => y >= hy - 0.22)
  return {
    covered: true,
    penetrated: hitInsideHead,
    roofYM: hitInsideHead ? Math.max(...atOrBelow) : minAbove,
    clearanceMm: ((hitInsideHead ? Math.max(...atOrBelow) : minAbove) - hy) * 1000,
  }
}

/** Measures penetration depth (meters) across an intersecting triangle pair `(queryTri, targetTri)`. */
function pairPenetrationMeters(a: Tri, b: Tri) {
  let maxDepth = 0
  const measureSide = (triA: Tri, triB: Tri) => {
    const nLen = Math.sqrt(triB.n2)
    if (nLen <= 1e-12) return
    const ds = triA.p.map((v) => dot3(triB.n, sub3(v, triB.p[0])) / nLen)
    const minD = Math.min(...ds)
    const maxD = Math.max(...ds)
    if (minD < 0 && maxD > 0) {
      const depth = Math.min(-minD, maxD)
      if (depth > maxDepth) maxDepth = depth
    }
  }
  measureSide(a, b)
  measureSide(b, a)
  return maxDepth
}

function boxBoxDistSq(loA: Vec3, hiA: Vec3, loB: Vec3, hiB: Vec3) {
  let sq = 0
  for (let d = 0; d < 3; d++) {
    if (hiA[d] < loB[d]) { const e = loB[d] - hiA[d]; sq += e * e }
    else if (hiB[d] < loA[d]) { const e = loA[d] - hiB[d]; sq += e * e }
  }
  return sq
}

function pointBoxDistSq(p: Vec3, lo: Vec3, hi: Vec3) {
  let sq = 0
  for (let d = 0; d < 3; d++) {
    if (p[d] < lo[d]) { const e = lo[d] - p[d]; sq += e * e }
    else if (p[d] > hi[d]) { const e = p[d] - hi[d]; sq += e * e }
  }
  return sq
}

/** Binary AABB BVH over triangle list for fast exact spatial queries. */
export function buildBvh(tris: readonly GlbTri[], maxLeaf = 8): BvhNode | null {
  if (!tris.length) return null
  const build = (list: readonly GlbTri[]): BvhNode => {
    const lo = [Infinity, Infinity, Infinity]
    const hi = [-Infinity, -Infinity, -Infinity]
    for (const t of list) {
      for (let d = 0; d < 3; d++) {
        if (t.lo[d] < lo[d]) lo[d] = t.lo[d]
        if (t.hi[d] > hi[d]) hi[d] = t.hi[d]
      }
    }
    if (list.length <= maxLeaf) return { lo, hi, tris: list }
    const span = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]]
    const axis = span[0] >= span[1] && span[0] >= span[2] ? 0 : span[1] >= span[2] ? 1 : 2
    const sorted = [...list].sort((a, b) => (a.lo[axis] + a.hi[axis]) - (b.lo[axis] + b.hi[axis]))
    const mid = sorted.length >> 1
    return { lo, hi, left: build(sorted.slice(0, mid)), right: build(sorted.slice(mid)) }
  }
  return build(tris)
}

export function bvhPointMinDist(bvh: BvhNode | null, pt: Vec3): number {
  if (!bvh) return Infinity
  let bestSq = Infinity
  const visit = (node: BvhNode) => {
    if (!node || pointBoxDistSq(pt, node.lo, node.hi) >= bestSq) return
    if (node.tris) {
      for (const t of node.tris) {
        const sq = pointTriDistanceSq(pt, t)
        if (sq < bestSq) bestSq = sq
      }
      return
    }
    const dl = pointBoxDistSq(pt, node.left.lo, node.left.hi)
    const dr = pointBoxDistSq(pt, node.right.lo, node.right.hi)
    if (dl <= dr) { visit(node.left); visit(node.right) }
    else { visit(node.right); visit(node.left) }
  }
  visit(bvh)
  return Math.sqrt(bestSq)
}

/** Exact BVH mesh-vs-mesh distance & intersection check (returns meters + penetration count/depth). */
export function bvhMeshContact(bvh: BvhNode | null, queryTris: readonly Tri[]): { minDistM: number; hitPairs: number; maxPenetrationM: number; hitTargets: string[] } {
  if (!bvh || !queryTris.length) {
    return { minDistM: Infinity, hitPairs: 0, maxPenetrationM: 0, hitTargets: [] }
  }
  let bestSq = Infinity
  let hitPairs = 0
  let maxPenetrationM = 0
  const hitTargets = new Set<string>()

  for (const q of queryTris) {
    const visit = (node: BvhNode) => {
      if (!node) return
      const lb = boxBoxDistSq(q.lo, q.hi, node.lo, node.hi)
      if (lb > 1e-12 && lb >= bestSq) return
      if (node.tris) {
        for (const t of node.tris) {
          const tlb = boxBoxDistSq(q.lo, q.hi, t.lo, t.hi)
          if (tlb > 1e-12 && tlb >= bestSq) continue
          const sq = triTriDistanceSq(q, t, Math.max(bestSq, 1e-10))
          if (sq < bestSq) bestSq = sq
          if (sq < 1e-11) {
            hitPairs++
            hitTargets.add(`${t.nodeName}/${t.materialName}`)
            const pen = pairPenetrationMeters(q, t)
            if (pen > maxPenetrationM) maxPenetrationM = pen
          }
        }
        return
      }
      const dl = boxBoxDistSq(q.lo, q.hi, node.left.lo, node.left.hi)
      const dr = boxBoxDistSq(q.lo, q.hi, node.right.lo, node.right.hi)
      if (dl <= dr) { visit(node.left); visit(node.right) }
      else { visit(node.right); visit(node.left) }
    }
    visit(bvh)
  }

  return {
    minDistM: hitPairs > 0 ? 0 : Math.sqrt(bestSq),
    hitPairs,
    maxPenetrationM,
    hitTargets: [...hitTargets],
  }
}

// ── Pure Layer-1 Skinned Character Evaluator (parseCharacterAuto + FK + 2-Bone Arm IK) ──

const CHR_CACHE = new Map<string, DriverModel>()

function rotBetweenVec3(from: Vec3, to: Vec3) {
  const a = unit3(from)
  const b = unit3(to)
  const d = Math.max(-1, Math.min(1, dot3(a, b)))
  if (d > 0.999999) return { axis: [0, 1, 0], angle: 0 }
  if (d < -0.999999) {
    const ortho = Math.abs(a[0]) < 0.9 ? cross3(a, [1, 0, 0]) : cross3(a, [0, 1, 0])
    return { axis: unit3(ortho), angle: Math.PI }
  }
  return { axis: unit3(cross3(a, b)), angle: Math.acos(d) }
}

/** 4x4 rotation matrix around world-space `[pivot, unit(axis)]` by `angleRad`. */
function rotMat4AroundPivot(pivot: Vec3, axis: Vec3, angleRad: number): readonly number[] {
  if (Math.abs(angleRad) < 1e-10) return MAT4_ID
  const [kx, ky, kz] = unit3(axis)
  const c = Math.cos(angleRad), s = Math.sin(angleRad), t = 1 - c
  const r00 = t * kx * kx + c, r01 = t * kx * ky - s * kz, r02 = t * kx * kz + s * ky
  const r10 = t * kx * ky + s * kz, r11 = t * ky * ky + c, r12 = t * ky * kz - s * kx
  const r20 = t * kx * kz - s * ky, r21 = t * ky * kz + s * kx, r22 = t * kz * kz + c
  const [px, py, pz] = pivot
  const tx = px - (r00 * px + r01 * py + r02 * pz)
  const ty = py - (r10 * px + r11 * py + r12 * pz)
  const tz = pz - (r20 * px + r21 * py + r22 * pz)
  return [
    r00, r10, r20, 0,
    r01, r11, r21, 0,
    r02, r12, r22, 0,
    tx, ty, tz, 1,
  ]
}

function loadSkinnedDriverAsset(chrPath = DEFAULT_DRIVER_CHR): DriverModel {
  if (CHR_CACHE.has(chrPath)) return CHR_CACHE.get(chrPath)!
  if (!existsSync(chrPath)) {
    throw new Error(
      `Missing skinned driver character asset (${chrPath}). ` +
      `Ensure engine/sf/characters/style-c.chr exists or supply driver.characterChr.`,
    )
  }
  const buf = readFileSync(chrPath)
  const asset = parseCharacterAuto(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength))
  const driveIdx = asset.clipAliases.drive ?? asset.clips.findIndex((c) => /driv/i.test(c.name))
  if (driveIdx < 0 || !asset.clips[driveIdx]) {
    throw new Error(`Character asset "${chrPath}" is missing a "Driving" animation clip.`)
  }

  const nodeByShort = new Map<string, number>()
  const childrenOf = Array.from({ length: asset.nodes.length }, (): number[] => [])
  for (let i = 0; i < asset.nodes.length; i++) {
    const short = asset.nodes[i].name.replace(/^mixamorig:?/, '')
    if (!nodeByShort.has(short)) nodeByShort.set(short, i)
    const p = asset.nodes[i].parent
    if (p >= 0 && p < asset.nodes.length) childrenOf[p].push(i)
  }
  const collectSubtree = (rootIdx: number) => {
    const out: number[] = []
    if (rootIdx === undefined || rootIdx < 0) return out
    const stack = [rootIdx]
    while (stack.length) {
      const cur = stack.pop()!
      out.push(cur)
      for (const ch of childrenOf[cur]) stack.push(ch)
    }
    return out
  }

  const groups = {
    leftHand: new Set<number>(),
    rightHand: new Set<number>(),
    leftFoot: new Set<number>(),
    rightFoot: new Set<number>(),
    head: new Set<number>(),
    hips: new Set<number>(),
  }
  for (let i = 0; i < asset.vertexCount; i++) {
    let best = i * 4
    for (let k = best + 1; k < i * 4 + 4; k++) {
      if (asset.skinWeights[k] > asset.skinWeights[best]) best = k
    }
    const name = asset.nodes[asset.jointNodes[asset.skinJoints[best]]].name.replace(/^mixamorig:?/, '')
    if (/^LeftHand/.test(name)) groups.leftHand.add(i)
    else if (/^RightHand/.test(name)) groups.rightHand.add(i)
    else if (/^Left(Foot|Toe)/.test(name)) groups.leftFoot.add(i)
    else if (/^Right(Foot|Toe)/.test(name)) groups.rightFoot.add(i)
    else if (/^Head$/.test(name)) groups.head.add(i)
    else if (/^Hips$/.test(name)) groups.hips.add(i)
  }
  const facesFor = (vertSet: Set<number>) => {
    const faces: number[][] = []
    const ix = asset.indices
    for (let i = 0; i + 2 < ix.length; i += 3) {
      if (vertSet.has(ix[i]) || vertSet.has(ix[i + 1]) || vertSet.has(ix[i + 2])) {
        faces.push([ix[i], ix[i + 1], ix[i + 2]])
      }
    }
    return faces
  }
  const armChain = (side: 'Left' | 'Right'): ArmChain | null => {
    const arm = nodeByShort.get(`${side}Arm`)
    const foreArm = nodeByShort.get(`${side}ForeArm`)
    const hand = nodeByShort.get(`${side}Hand`)
    if (arm === undefined || foreArm === undefined || hand === undefined) return null
    return { arm, foreArm, hand, armSubtree: collectSubtree(arm), foreArmSubtree: collectSubtree(foreArm) }
  }
  const bundle: DriverModel = {
    asset,
    driveClip: asset.clips[driveIdx],
    groups,
    arms: { left: armChain('Left'), right: armChain('Right') },
    faces: {
      leftHand: facesFor(groups.leftHand),
      rightHand: facesFor(groups.rightHand),
      leftFoot: facesFor(groups.leftFoot),
      rightFoot: facesFor(groups.rightFoot),
      head: facesFor(groups.head),
    },
  }
  CHR_CACHE.set(chrPath, bundle)
  return bundle
}

/**
 * Analytical 2-bone arm IK in vehicle-meter world space (shoulder -> elbow -> wrist).
 * Clamps strictly to physical arm reach `upperLen + lowerLen` (never teleports hands onto the rim).
 */
function applyTwoBoneArmIk(worldM: number[][], chain: ArmChain | null, targetM: Vec3) {
  if (!chain || !targetM) return
  const posOf = (idx: number) => [worldM[idx][12], worldM[idx][13], worldM[idx][14]]
  const applyDelta = (subtree: readonly number[], rotM: Mat4) => {
    for (const idx of subtree) worldM[idx] = mulMat4(rotM, worldM[idx])
  }
  const S = posOf(chain.arm)
  const E = posOf(chain.foreArm)
  const W = posOf(chain.hand)
  const upperLen = dist3(S, E)
  const lowerLen = dist3(E, W)
  if (upperLen < 1e-4 || lowerLen < 1e-4) return

  const toTarget = sub3(targetM, S)
  const rawDist = len3(toTarget)
  if (rawDist < 1e-4) return
  const minDist = Math.abs(upperLen - lowerLen) + 1e-3
  const maxDist = (upperLen + lowerLen) * 0.996
  const wantDist = Math.max(minDist, Math.min(maxDist, rawDist))

  // Step 1: bend/extend elbow so |W - S| equals `wantDist` (law of cosines).
  const curDist = dist3(S, W)
  const cosCur = Math.max(-1, Math.min(1, (upperLen * upperLen + lowerLen * lowerLen - curDist * curDist) / (2 * upperLen * lowerLen)))
  const cosWant = Math.max(-1, Math.min(1, (upperLen * upperLen + lowerLen * lowerLen - wantDist * wantDist) / (2 * upperLen * lowerLen)))
  const curAngle = Math.acos(cosCur)
  const wantAngle = Math.acos(cosWant)
  const dElbow = wantAngle - curAngle
  if (Math.abs(dElbow) > 1e-5) {
    const vU = sub3(S, E)
    const vL = sub3(W, E)
    let bendAxis = cross3(vU, vL)
    if (len3(bendAxis) < 1e-6) bendAxis = [0, 0, 1]
    const rotE = rotMat4AroundPivot(E, bendAxis, dElbow)
    applyDelta(chain.foreArmSubtree, rotE)
  }

  // Step 2: swing the whole arm around shoulder `S` so the new shoulder->wrist ray points at `targetM`.
  const W2 = posOf(chain.hand)
  const curRay = sub3(W2, S)
  const { axis, angle } = rotBetweenVec3(curRay, toTarget)
  if (angle > 1e-5) {
    const rotS = rotMat4AroundPivot(S, axis, angle)
    applyDelta(chain.armSubtree, rotS)
  }
}

/**
 * Evaluates the real repo skinned `.chr` driver strictly from `spec.driver.animOrigin`
 * using `parseCharacterAuto`, the native `Driving` clip, cabin scaling, and analytical 2-bone arm IK.
 * Never synthesizes hand/foot/head coordinates from the steering rim or pedals.
 */
function evaluateSkinnedChrPose(spec: RigSpec, steeringGripTargets: Sides<Vec3>): DriverPose {
  const bundle = loadSkinnedDriverAsset(spec.driver.characterChr ?? DEFAULT_DRIVER_CHR)
  const { asset, driveClip, groups, arms, faces } = bundle

  // 1. Sample native `Driving` clip keyframes at t = 0.5 s.
  const lt = asset.nodes.map((nd) => [...nd.translation])
  const lr = asset.nodes.map((nd) => [...nd.rotation])
  const ls = asset.nodes.map((nd) => [...nd.scale])
  const sampleT = 0.5
  for (const ch of driveClip.channels) {
    const times = ch.times
    let i0 = 0
    for (let k = 0; k < times.length - 1; k++) if (times[k] <= sampleT) i0 = k
    const i1 = Math.min(i0 + 1, times.length - 1)
    const f = times[i1] > times[i0] ? (sampleT - times[i0]) / (times[i1] - times[i0]) : 0
    if (ch.path === 'translation') {
      for (let d = 0; d < 3; d++) lt[ch.node][d] = ch.values[i0 * 3 + d] * (1 - f) + ch.values[i1 * 3 + d] * f
    } else if (ch.path === 'rotation') {
      let d4 = 0
      for (let d = 0; d < 4; d++) d4 += ch.values[i0 * 4 + d] * ch.values[i1 * 4 + d]
      const sign = d4 < 0 ? -1 : 1
      const q = [0, 1, 2, 3].map((d) => ch.values[i0 * 4 + d] * (1 - f) + sign * ch.values[i1 * 4 + d] * f)
      const ql = Math.hypot(q[0], q[1], q[2], q[3]) || 1
      lr[ch.node] = q.map((x) => x / ql)
    }
  }

  // 2. Forward kinematics in character-local space.
  const localWm: number[][] = new Array(asset.nodes.length)
  for (const idx of asset.evalOrder) {
    const loc = trsToMat4(lt[idx], lr[idx], ls[idx])
    localWm[idx] = asset.nodes[idx].parent >= 0 ? mulMat4(localWm[asset.nodes[idx].parent], loc) : loc
  }

  // 3. Vehicle-space placement strictly from `spec.driver.animOrigin` (facing +X, cabin-scaled, in meters).
  const cabinH = spec.driver.cabinHeightMeters * 10
  const cabinHalfW = spec.driver.cabinHalfWidthMeters * 10
  const hScale = Math.max(0.62, Math.min(0.95, (cabinH - 0.8) / Math.max(8, asset.bounds.heightCells * 0.68)))
  const wScale = Math.max(0.65, Math.min(1, (cabinHalfW - 0.25) / Math.max(2.2, asset.bounds.radiusCells * 0.72)))
  const carScale = Math.min(hScale, wScale)
  const yLiftM = -asset.bounds.seatHipYCells * carScale * 0.42 * 0.1
  const sm = carScale * 0.1
  const [ox, oy, oz] = spec.driver.animOrigin
  // Character model -Z faces +X (yaw = PI/2), model +X maps to +Z, model +Y maps to +Y.
  const modelM = [
    0, 0, sm, 0,
    0, sm, 0, 0,
    -sm, 0, 0, 0,
    ox, oy + yLiftM, oz, 1,
  ]
  const rootToWorldM = mulMat4(modelM, asset.rootNorm)
  const worldM = localWm.map((m) => mulMat4(rootToWorldM, m))

  // 4. Real 2-bone arm IK from skinned shoulders toward steering grip targets (physically reach-clamped!).
  if (spec.driver.useArmIk && steeringGripTargets) {
    applyTwoBoneArmIk(worldM, arms.left, steeringGripTargets.left)
    applyTwoBoneArmIk(worldM, arms.right, steeringGripTargets.right)
  }

  // 5. Compute joint skinning matrices in vehicle meters and skin vertices on demand.
  const jointMats = Array.from(asset.jointNodes, (ni, j) =>
    mulMat4(worldM[ni], asset.inverseBindMatrices.subarray(j * 16, j * 16 + 16)),
  )
  const cache = new Map<number, number[]>()
  const skinMeters = (i: number): number[] => {
    if (cache.has(i)) return cache.get(i)!
    const v = [0, 0, 0]
    for (let k = i * 4; k < i * 4 + 4; k++) {
      const w = asset.skinWeights[k] / 65535
      if (!w) continue
      const b = mulMat4Off(jointMats[asset.skinJoints[k]], 0, asset.staticVertices.subarray(i * 12, i * 12 + 3))
      v[0] += w * b[0]
      v[1] += w * b[1]
      v[2] += w * b[2]
    }
    cache.set(i, v)
    return v
  }

  const trisFor = (faceList: readonly number[][], offset: Vec3 = [0, 0, 0]): Tri[] =>
    faceList.map(([a, b, c]) =>
      makeTri([
        add3(skinMeters(a), offset),
        add3(skinMeters(b), offset),
        add3(skinMeters(c), offset),
      ]),
    )

  const hipPts = [...groups.hips].map(skinMeters)
  const hipCenter = hipPts.length
    ? [
        hipPts.reduce((s, v) => s + v[0], 0) / hipPts.length,
        hipPts.reduce((s, v) => s + v[1], 0) / hipPts.length,
        hipPts.reduce((s, v) => s + v[2], 0) / hipPts.length,
      ]
    : [...spec.driver.animOrigin]

  const headPts = [...groups.head].map(skinMeters)
  let headTop = headPts[0] ?? [...spec.driver.animOrigin]
  for (const pt of headPts) {
    if (pt[1] > headTop[1]) headTop = pt
  }

  const adjustShoe = (faceList: readonly number[][], vertSet: ReadonlySet<number>, targetAnkle: Vec3 | null, pitchDeltaRad: number, strokeShiftM: Vec3 = [0, 0, 0]): Tri[] => {
    const baseTris = trisFor(faceList)
    const hasShift = strokeShiftM[0] !== 0 || strokeShiftM[1] !== 0 || strokeShiftM[2] !== 0
    if (!targetAnkle && !hasShift && Math.abs(pitchDeltaRad) < 1e-9) return baseTris
    const pts = [...vertSet].map(skinMeters)
    const rawMinX = Math.min(...pts.map((v) => v[0]))
    const rawMinY = Math.min(...pts.map((v) => v[1]))
    const rawAvgZ = pts.reduce((s, v) => s + v[2], 0) / Math.max(1, pts.length)
    const rawAnkle = [rawMinX + 0.06, rawMinY + 0.075, rawAvgZ]
    const desiredAnkle = add3(targetAnkle ?? rawAnkle, strokeShiftM)
    const legVec = sub3(desiredAnkle, hipCenter)
    const legDist = len3(legVec)
    const effectiveAnkle = legDist > MAX_LEG_REACH_M
      ? add3(hipCenter, scale3(unit3(legVec), MAX_LEG_REACH_M))
      : desiredAnkle
    const delta = sub3(effectiveAnkle, rawAnkle)
    return baseTris.map((t) => {
      const shifted = t.p.map((v) => add3(v, delta))
      if (Math.abs(pitchDeltaRad) < 1e-9) return makeTri(shifted)
      return makeTri(shifted.map((v) => rotatePointAroundAxis(v, effectiveAnkle, [0, 0, 1], pitchDeltaRad)))
    })
  }

  return {
    source: 'skinned-chr',
    hipCenter,
    headTop,
    headTris: trisFor(faces.head),
    leftHandTris: trisFor(faces.leftHand, spec.driver.handOffsetMeters),
    rightHandTris: trisFor(faces.rightHand, spec.driver.handOffsetMeters),
    buildShoes(stroke = 0) {
      const throttlePitchDelta = stroke * spec.driver.throttleFollowRad
      const throttleShift = scale3(spec.driver.throttleAnkleShiftMeters, stroke)
      return {
        leftShoeTris: adjustShoe(faces.leftFoot, groups.leftFoot, spec.driver.ankles?.left ?? null, spec.driver.shoePitch[0]),
        rightShoeTris: adjustShoe(
          faces.rightFoot,
          groups.rightFoot,
          spec.driver.ankles?.right ?? null,
          spec.driver.shoePitch[1] + throttlePitchDelta,
          throttleShift,
        ),
      }
    },
  }
}

// ── Rig Spec Validation ───────────────────────────────────────────────────────

export function isNonEmptySelector(sel: Partial<TriSelector> | null | undefined): boolean {
  if (!sel || typeof sel !== 'object') return false
  return (
    (Array.isArray(sel.nodes) && sel.nodes.length > 0) ||
    (Array.isArray(sel.materials) && sel.materials.length > 0) ||
    Boolean(sel.nodePattern) ||
    Boolean(sel.materialPattern)
  )
}

function normalizeSelector(sel: SelectorInput | string, fallbackNode: string | null = null): TriSelector | null {
  if (!sel && !fallbackNode) return null
  if (typeof sel === 'string') {
    const trimmed = sel.trim()
    return trimmed ? { nodes: [trimmed], materials: [], nodePattern: null, materialPattern: null, boxMeters: null } : null
  }
  if (typeof sel !== 'object' || Array.isArray(sel)) return null
  const nodes: string[] = []
  if (typeof sel.node === 'string' && sel.node.trim()) nodes.push(sel.node.trim())
  if (Array.isArray(sel.nodes)) for (const s of sel.nodes) if (typeof s === 'string' && s.trim()) nodes.push(s.trim())
  if (Array.isArray(sel.names)) for (const s of sel.names) if (typeof s === 'string' && s.trim()) nodes.push(s.trim())
  if (Array.isArray(sel.rimNodes)) for (const s of sel.rimNodes) if (typeof s === 'string' && s.trim()) nodes.push(s.trim())
  if (typeof sel.rimNode === 'string' && sel.rimNode.trim()) nodes.push(sel.rimNode.trim())
  if (nodes.length === 0 && typeof fallbackNode === 'string' && fallbackNode.trim()) nodes.push(fallbackNode.trim())
  const materials: string[] = []
  if (typeof sel.material === 'string' && sel.material.trim()) materials.push(sel.material.trim())
  if (Array.isArray(sel.materials)) for (const s of sel.materials) if (typeof s === 'string' && s.trim()) materials.push(s.trim())
  if (Array.isArray(sel.rimMaterials)) for (const s of sel.rimMaterials) if (typeof s === 'string' && s.trim()) materials.push(s.trim())
  if (typeof sel.rimMaterial === 'string' && sel.rimMaterial.trim()) materials.push(sel.rimMaterial.trim())
  const nodePattern = typeof sel.nodePattern === 'string' && sel.nodePattern.trim() ? sel.nodePattern.trim() : null
  const materialPattern = typeof sel.materialPattern === 'string' && sel.materialPattern.trim() ? sel.materialPattern.trim() : null
  const boxMeters =
    Array.isArray(sel.boxMeters) && sel.boxMeters.length === 2 && isVec3(sel.boxMeters[0]) && isVec3(sel.boxMeters[1])
      ? sel.boxMeters
      : null
  return {
    nodes: [...new Set(nodes)],
    materials: [...new Set(materials)],
    nodePattern,
    materialPattern,
    boxMeters,
  }
}

/** Validates a vehicle rig/delivery spec JSON before running driver-fit or SF verification. */
export function validateRigSpec(rawSpec: RigSpecInput, glbData: GlbTriangles | null = null): RigSpecVerdict {
  const errors: string[] = []
  const warnings: string[] = []
  if (!rawSpec || typeof rawSpec !== 'object' || Array.isArray(rawSpec)) {
    return { ok: false, errors: ['Rig spec must be a JSON object.'], warnings, normalized: null }
  }

  // 1. Axes check: vehicle coordinate frame must be explicit right-handed (+X forward, +Y up, +Z right).
  const axes = rawSpec.axes
  if (!axes || typeof axes !== 'object') {
    errors.push('Missing spec.axes: declare {"forward":"+X","up":"+Y","right":"+Z"} explicitly.')
  } else if (axes.forward !== '+X' || axes.up !== '+Y' || axes.right !== '+Z') {
    errors.push(
      `Invalid spec.axes ${JSON.stringify(axes)}: Voxelwright sculpted GLBs require {"forward":"+X","up":"+Y","right":"+Z"}.`,
    )
  }

  // 2. Driver seat/hip datum separate from animation origin.
  const driver = rawSpec.driver
  // A spec that names neither point under any of these names gets an error below, and then nothing reads them.
  const seatHip = (driver?.seatHip ?? rawSpec.seatHip ?? rawSpec.seat) as Vec3
  const animOrigin = (driver?.animOrigin ?? driver?.origin) as Vec3
  let leftAnkle: Vec3 | null | undefined = null
  let rightAnkle: Vec3 | null | undefined = null
  if (!driver || typeof driver !== 'object') {
    errors.push('Missing spec.driver section.')
  } else {
    if (!isVec3(seatHip)) {
      errors.push('Missing or invalid spec.driver.seatHip (expected [x, y, z] meters for physical seat H-point).')
    }
    if (!isVec3(animOrigin)) {
      errors.push('Missing or invalid spec.driver.animOrigin (expected [x, y, z] meters for character animation root).')
    }
    if (isVec3(seatHip) && isVec3(animOrigin)) {
      const sep = dist3(seatHip, animOrigin)
      if (sep < 0.005 && !driver.allowCoincidentOrigin) {
        errors.push(
          `spec.driver.seatHip (${seatHip.join(',')}) and spec.driver.animOrigin (${animOrigin.join(',')}) are identical ` +
          `(${(sep * 1000).toFixed(1)} mm apart): seat/hip datum must be measured separately from character animation origin ` +
          `(set driver.allowCoincidentOrigin: true only if genuinely coincident).`,
        )
      }
    }
    if (driver.ankles !== undefined && driver.ankles !== null) {
      leftAnkle = driver.ankles?.left ?? (Array.isArray(driver.ankles) ? driver.ankles[0] : null)
      rightAnkle = driver.ankles?.right ?? (Array.isArray(driver.ankles) ? driver.ankles[1] : null)
      if (!isVec3(leftAnkle) || !isVec3(rightAnkle)) {
        errors.push('Invalid spec.driver.ankles (expected { left: [x,y,z], right: [x,y,z] } in meters).')
      }
    }
    if (driver.eye !== undefined && !isVec3(driver.eye)) {
      errors.push('Invalid spec.driver.eye (expected [x, y, z] meters).')
    }
    if (driver.headTop !== undefined && !isVec3(driver.headTop)) {
      errors.push('Invalid spec.driver.headTop (expected [x, y, z] meters).')
    }
    if (driver.rig !== undefined) {
      const r = driver.rig
      if (!r || typeof r !== 'object' || !isVec3(r.leftHandOffset) || !isVec3(r.rightHandOffset) || !isVec3(r.leftAnkleOffset) || !isVec3(r.rightAnkleOffset) || !isVec3(r.headTopOffset)) {
        errors.push('Invalid spec.driver.rig: requires leftHandOffset, rightHandOffset, leftAnkleOffset, rightAnkleOffset, headTopOffset as [x,y,z] offsets from animOrigin.')
      }
    }
  }

  // 3. Steering leather centreline & pivot.
  const steering = rawSpec.steering
  let steeringSel: TriSelector | null = null
  if (!steering || typeof steering !== 'object') {
    errors.push('Missing spec.steering section (pivot, axis, radiusMeters, and rim mesh/material selector).')
  } else {
    if (!isVec3(steering.pivot)) errors.push('Missing or invalid spec.steering.pivot ([x, y, z] meters).')
    if (!isVec3(steering.axis) || len3(steering.axis) < 0.5) {
      errors.push('Missing or invalid spec.steering.axis (non-zero [x, y, z] unit column axis).')
    }
    const r = Number(steering.radiusMeters)
    if (!Number.isFinite(r) || r < 0.10 || r > 0.28) {
      errors.push(`Invalid spec.steering.radiusMeters (${steering.radiusMeters}): expected 0.10..0.28 m.`)
    }
    steeringSel = normalizeSelector(steering, steering.node ?? null)
    if (!isNonEmptySelector(steeringSel)) {
      errors.push('Missing or empty steering leather rim selector (set steering.node, steering.rimNodes, steering.rimMaterials, or pattern).')
    }
  }

  // 4. Final exported pedal meshes (accelerator & brake required; optional footrest must have non-empty selector).
  const pedals = rawSpec.pedals
  const pedalSels: { accelerator?: TriSelector | null; brake?: TriSelector | null; footrest?: TriSelector | null } = {}
  if (!pedals || typeof pedals !== 'object') {
    errors.push('Missing spec.pedals section (accelerator and brake entries with pivot, axis, maxTravelRad, and mesh selector).')
  } else {
    for (const key of ['accelerator', 'brake'] as const) {
      const p = pedals[key]
      if (!p || typeof p !== 'object') {
        errors.push(`Missing spec.pedals.${key}.`)
        continue
      }
      if (!isVec3(p.pivot)) errors.push(`Missing or invalid spec.pedals.${key}.pivot ([x, y, z] meters).`)
      if (!isVec3(p.axis) || len3(p.axis) < 0.5) errors.push(`Missing or invalid spec.pedals.${key}.axis (non-zero [x, y, z]).`)
      const tr = Number(p.maxTravelRad)
      if (!Number.isFinite(tr) || tr <= 0 || tr > 1.2) {
        errors.push(`Invalid spec.pedals.${key}.maxTravelRad (${p.maxTravelRad}): expected (0, 1.2] radians.`)
      }
      if (p.strokes !== undefined) {
        if (!Array.isArray(p.strokes) || p.strokes.length === 0 || p.strokes.some((s) => typeof s !== 'number' || !Number.isFinite(s) || s < 0 || s > 1)) {
          errors.push(`Invalid spec.pedals.${key}.strokes: expected non-empty array of numbers in [0, 1].`)
        }
      }
      const sel = normalizeSelector(p)
      if (!isNonEmptySelector(sel)) {
        errors.push(`Empty or missing mesh selector on spec.pedals.${key} (set node, nodes, materials, or pattern).`)
      }
      pedalSels[key] = sel
    }
    if (pedals.footrest !== undefined && pedals.footrest !== null) {
      const fSel = normalizeSelector(pedals.footrest)
      if (!isNonEmptySelector(fSel)) {
        errors.push('Empty selector on spec.pedals.footrest: declare at least one non-empty match criterion (node, nodes, materials, or pattern).')
      }
      pedalSels.footrest = fSel
    }
  }

  // 5. Roof / headliner selector.
  const roof = rawSpec.roof
  let roofSel: TriSelector | null = null
  if (!roof || typeof roof !== 'object') {
    errors.push('Missing spec.roof section (node, nodes, or materials selector for exported roof/headliner mesh).')
  } else {
    roofSel = normalizeSelector(roof)
    if (!isNonEmptySelector(roofSel)) {
      errors.push('Empty or missing mesh selector on spec.roof (set node, nodes, materials, or pattern).')
    }
  }

  // 6. Door pivots (FL & FR required).
  const doors = rawSpec.doors
  if (!doors || typeof doors !== 'object') {
    errors.push('Missing spec.doors section (fl and fr pivots/axes/openRadians).')
  } else {
    for (const [side, expectedZSign] of [['fl', -1], ['fr', 1]] as const) {
      const d = doors[side]
      if (!d || typeof d !== 'object') {
        errors.push(`Missing spec.doors.${side}.`)
        continue
      }
      if (!isVec3(d.pivot)) {
        errors.push(`Missing or invalid spec.doors.${side}.pivot.`)
      } else if (Math.sign(d.pivot[2]) !== expectedZSign) {
        errors.push(`spec.doors.${side}.pivot[2] (${d.pivot[2]}) has wrong lateral sign (expected ${expectedZSign < 0 ? '< 0 (left)' : '> 0 (right)'}).`)
      }
      if (!isVec3(d.axis) || len3(d.axis) < 0.5) errors.push(`Missing or invalid spec.doors.${side}.axis.`)
      const openRad = Number(d.openRadians)
      if (!Number.isFinite(openRad) || openRad < 0.2 || openRad > 1.65) {
        errors.push(`Invalid spec.doors.${side}.openRadians (${d.openRadians}): expected 0.2..1.65 rad.`)
      }
      if (glbData && d.node && !glbData.nodesByName.has(d.node)) {
        errors.push(`Door node "${d.node}" declared in spec.doors.${side}.node not found in exported GLB.`)
      }
    }
  }

  // 7. Wheel pivots (FL, FR, RL, RR required).
  const wheels = rawSpec.wheels
  if (!wheels || typeof wheels !== 'object') {
    errors.push('Missing spec.wheels section (fl, fr, rl, rr hubs/pivots and radiusMeters).')
  } else {
    const pivots: Partial<Record<WheelCorner, Vec3>> = {}
    for (const [corner, expectedZSign] of [['fl', -1], ['fr', 1], ['rl', -1], ['rr', 1]] as const) {
      const w = wheels[corner]
      const piv = w?.pivot ?? w?.hub
      if (!w || typeof w !== 'object') {
        errors.push(`Missing spec.wheels.${corner}.`)
        continue
      }
      if (!isVec3(piv)) {
        errors.push(`Missing or invalid spec.wheels.${corner}.pivot.`)
      } else {
        pivots[corner] = piv
        if (Math.sign(piv[2]) !== expectedZSign) {
          errors.push(`spec.wheels.${corner}.pivot[2] (${piv[2]}) has wrong lateral sign (expected ${expectedZSign < 0 ? '< 0' : '> 0'}).`)
        }
      }
      const rad = Number(w.radiusMeters)
      if (!Number.isFinite(rad) || rad < 0.18 || rad > 0.65) {
        errors.push(`Invalid spec.wheels.${corner}.radiusMeters (${w.radiusMeters}): expected 0.18..0.65 m.`)
      }
      if (glbData && w.node && !glbData.nodesByName.has(w.node)) {
        errors.push(`Wheel node "${w.node}" declared in spec.wheels.${corner}.node not found in exported GLB.`)
      }
    }
    if (pivots.fl && pivots.fr && pivots.rl && pivots.rr) {
      const frontX = (pivots.fl[0] + pivots.fr[0]) * 0.5
      const rearX = (pivots.rl[0] + pivots.rr[0]) * 0.5
      if (frontX <= rearX + 1.0) {
        errors.push(`Invalid wheel pivots: front axle X (${frontX.toFixed(3)} m) must be > 1.0 m ahead of rear axle X (${rearX.toFixed(3)} m).`)
      }
      if (Math.abs(pivots.fl[2] + pivots.fr[2]) > 0.05) {
        warnings.push(`Front wheel track is asymmetric by ${(Math.abs(pivots.fl[2] + pivots.fr[2]) * 1000).toFixed(1)} mm.`)
      }
      if (Math.abs(pivots.rl[2] + pivots.rr[2]) > 0.05) {
        warnings.push(`Rear wheel track is asymmetric by ${(Math.abs(pivots.rl[2] + pivots.rr[2]) * 1000).toFixed(1)} mm.`)
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors, warnings, normalized: null }
  }

  const thresholds = { ...DEFAULT_DRIVER_THRESHOLDS, ...(rawSpec.thresholds ?? {}) }
  const normalizedAccelStrokes = Array.isArray(pedals.accelerator.strokes) && pedals.accelerator.strokes.length
    ? [...new Set([0, ...pedals.accelerator.strokes.map(Number)])].sort((a, b) => a - b)
    : [...DEFAULT_THROTTLE_STROKES]
  const normalizedBrakeStrokes = Array.isArray(pedals.brake.strokes) && pedals.brake.strokes.length
    ? [...new Set([0, ...pedals.brake.strokes.map(Number)])].sort((a, b) => a - b)
    : [...DEFAULT_BRAKE_STROKES]

  // Each selector was made above: a missing or empty one is an error, and those have returned.
  const normalized: RigSpec = {
    id: String(rawSpec.id ?? 'sculpted_car'),
    axes: { ...axes },
    fit: typeof rawSpec.fit === 'number' && Number.isFinite(rawSpec.fit) && rawSpec.fit > 0 ? rawSpec.fit : 1,
    driver: {
      seatHip: [...seatHip],
      animOrigin: [...animOrigin],
      eye: isVec3(driver.eye) ? [...driver.eye] : [seatHip[0] - 0.14, seatHip[1] + 0.64, seatHip[2]],
      explicitHeadTop: isVec3(driver.headTop) ? [...driver.headTop] : null,
      ankles: leftAnkle && rightAnkle ? { left: [...leftAnkle], right: [...rightAnkle] } : null,
      shoePitch: [
        Number(driver.shoePitch?.[0] ?? driver.shoePitch?.left ?? 0),
        Number(driver.shoePitch?.[1] ?? driver.shoePitch?.right ?? 0),
      ],
      shoeSizeMeters: isVec3(driver.shoeSizeMeters) ? [...driver.shoeSizeMeters] : [...DEFAULT_SHOE_SIZE_M],
      handOffsetMeters: isVec3(driver.handOffsetMeters) ? [...driver.handOffsetMeters] : [0, 0, 0],
      throttleFollowRad: Number(driver.throttleFollowRad ?? 0),
      throttleAnkleShiftMeters: isVec3(driver.throttleAnkleShiftMeters) ? [...driver.throttleAnkleShiftMeters] : [0, 0, 0],
      cabinHeightMeters: Number(driver.cabinHeightMeters ?? 1.12),
      cabinHalfWidthMeters: Number(driver.cabinHalfWidthMeters ?? 0.35),
      useArmIk: driver.useArmIk !== false,
      characterChr: typeof driver.characterChr === 'string' ? driver.characterChr : null,
      donorChr: typeof driver.donorChr === 'string' ? driver.donorChr : null,
      rig: driver.rig
        ? {
            leftHandOffset: [...driver.rig.leftHandOffset],
            rightHandOffset: [...driver.rig.rightHandOffset],
            leftAnkleOffset: [...driver.rig.leftAnkleOffset],
            rightAnkleOffset: [...driver.rig.rightAnkleOffset],
            headTopOffset: [...driver.rig.headTopOffset],
          }
        : null,
    },
    steering: {
      node: steering.node ?? null,
      pivot: [...steering.pivot],
      axis: unit3(steering.axis),
      radiusMeters: Number(steering.radiusMeters),
      gripOffsetMeters: Number(steering.gripOffsetMeters ?? 0),
      gripAngleRad: Number(steering.gripAngleRad ?? 0.25),
      checkTurnAngles: Array.isArray(steering.checkTurnAngles) && steering.checkTurnAngles.length
        ? steering.checkTurnAngles.map(Number)
        : [...DEFAULT_STEER_CHECK_ANGLES],
      selector: steeringSel!,
    },
    pedals: {
      accelerator: {
        node: pedals.accelerator.node ?? null,
        pivot: [...pedals.accelerator.pivot],
        axis: unit3(pedals.accelerator.axis),
        maxTravelRad: Number(pedals.accelerator.maxTravelRad),
        strokes: normalizedAccelStrokes,
        selector: pedalSels.accelerator!,
      },
      brake: {
        node: pedals.brake.node ?? null,
        pivot: [...pedals.brake.pivot],
        axis: unit3(pedals.brake.axis),
        maxTravelRad: Number(pedals.brake.maxTravelRad),
        strokes: normalizedBrakeStrokes,
        selector: pedalSels.brake!,
      },
      footrest: pedalSels.footrest ? { selector: pedalSels.footrest } : null,
    },
    roof: {
      selector: roofSel!,
    },
    doors: {
      fl: { node: doors.fl.node ?? 'Door_FL', pivot: [...doors.fl.pivot], axis: unit3(doors.fl.axis), openRadians: Number(doors.fl.openRadians) },
      fr: { node: doors.fr.node ?? 'Door_FR', pivot: [...doors.fr.pivot], axis: unit3(doors.fr.axis), openRadians: Number(doors.fr.openRadians) },
    },
    wheels: {
      fl: { node: wheels.fl.node ?? 'Wheel_FL', pivot: [...(wheels.fl.pivot ?? wheels.fl.hub)], radiusMeters: Number(wheels.fl.radiusMeters) },
      fr: { node: wheels.fr.node ?? 'Wheel_FR', pivot: [...(wheels.fr.pivot ?? wheels.fr.hub)], radiusMeters: Number(wheels.fr.radiusMeters) },
      rl: { node: wheels.rl.node ?? 'Wheel_RL', pivot: [...(wheels.rl.pivot ?? wheels.rl.hub)], radiusMeters: Number(wheels.rl.radiusMeters) },
      rr: { node: wheels.rr.node ?? 'Wheel_RR', pivot: [...(wheels.rr.pivot ?? wheels.rr.hub)], radiusMeters: Number(wheels.rr.radiusMeters) },
    },
    thresholds,
  }
  return { ok: true, errors, warnings, normalized }
}

// ── Driver-vs-Exported-GLB-Triangle Fit Checker ───────────────────────────────

export function matchTriangles(triangles: readonly GlbTri[], selector: Partial<TriSelector>): GlbTri[] {
  if (!isNonEmptySelector(selector)) {
    throw new Error(`Invalid empty triangle selector: ${JSON.stringify(selector)}`)
  }
  const nodeSet = new Set(selector.nodes)
  const matSet = new Set(selector.materials)
  const nodeRe = selector.nodePattern ? new RegExp(selector.nodePattern) : null
  const matRe = selector.materialPattern ? new RegExp(selector.materialPattern) : null
  const box = selector.boxMeters

  return triangles.filter((t) => {
    if (nodeSet.size > 0 || nodeRe) {
      const pathParts = t.nodePath.split('/')
      const nodeOk =
        nodeSet.has(t.nodeName) ||
        nodeSet.has(t.meshName) ||
        pathParts.some((seg) => nodeSet.has(seg)) ||
        (nodeRe && (nodeRe.test(t.nodeName) || nodeRe.test(t.nodePath)))
      if (!nodeOk) return false
    }
    if (matSet.size > 0 || matRe) {
      const matOk = matSet.has(t.materialName) || (matRe && matRe.test(t.materialName))
      if (!matOk) return false
    }
    if (box) {
      const [bLo, bHi] = box
      if (t.hi[0] < bLo[0] || t.lo[0] > bHi[0] || t.hi[1] < bLo[1] || t.lo[1] > bHi[1] || t.hi[2] < bLo[2] || t.lo[2] > bHi[2]) {
        return false
      }
    }
    return true
  })
}

/** Builds a closed 12-triangle oriented 3D box mesh (used for explicit synthetic test rigs). */
function buildBoxTris(center: Vec3, halfExtents: Vec3, rotAxis: Vec3 = [0, 0, 1], rotAngle = 0, pivot = center): Tri[] {
  const [hx, hy, hz] = halfExtents
  const raw = [
    [center[0] - hx, center[1] - hy, center[2] - hz],
    [center[0] + hx, center[1] - hy, center[2] - hz],
    [center[0] + hx, center[1] + hy, center[2] - hz],
    [center[0] - hx, center[1] + hy, center[2] - hz],
    [center[0] - hx, center[1] - hy, center[2] + hz],
    [center[0] + hx, center[1] - hy, center[2] + hz],
    [center[0] + hx, center[1] + hy, center[2] + hz],
    [center[0] - hx, center[1] + hy, center[2] + hz],
  ]
  const v = Math.abs(rotAngle) > 1e-12
    ? raw.map((p) => rotatePointAroundAxis(p, pivot, rotAxis, rotAngle))
    : raw
  const faces = [
    [0, 2, 1], [0, 3, 2],
    [4, 5, 6], [4, 6, 7],
    [0, 1, 5], [0, 5, 4],
    [2, 3, 7], [2, 7, 6],
    [0, 4, 7], [0, 7, 3],
    [1, 2, 6], [1, 6, 5],
  ]
  return faces.map(([a, b, c]) => makeTri([v[a], v[b], v[c]]))
}

/**
 * Builds an articulated shoe mesh anchored strictly at `ankle` (heel behind/below ankle, toe forward along +X),
 * pitched around lateral +Z axis by `pitchRad`.
 */
export function buildDriverShoeMesh(ankle: Vec3, pitchRad: number, sizeMeters: Vec3 = DEFAULT_SHOE_SIZE_M): Tri[] {
  const [lenM, heightM, widthM] = sizeMeters
  const center = [
    ankle[0] + (lenM * 0.5 - 0.06),
    ankle[1] - (0.075 - heightM * 0.5),
    ankle[2],
  ]
  return buildBoxTris(center, [lenM * 0.5, heightM * 0.5, widthM * 0.5], [0, 0, 1], pitchRad, ankle)
}

/** Computes canonical 9-and-3 steering grip targets in vehicle meters on the steering rim plane. */
export function steeringGripPoints(steering: Pick<RigSpec['steering'], 'pivot' | 'axis' | 'radiusMeters' | 'gripOffsetMeters' | 'gripAngleRad'>, steerAngleRad = 0): Sides<number[]> {
  const axis = unit3(steering.axis)
  let refUp = [0, 1, 0]
  if (Math.abs(dot3(axis, refUp)) > 0.95) refUp = [1, 0, 0]
  let sideDir = unit3(cross3(axis, refUp))
  if (sideDir[2] < 0) sideDir = scale3(sideDir, -1) // +Z is vehicle right
  const upDir = unit3(cross3(sideDir, axis))
  const rimCenter = add3(steering.pivot, scale3(axis, steering.gripOffsetMeters))
  const r = steering.radiusMeters
  const a = steering.gripAngleRad
  const baseRight = add3(rimCenter, add3(scale3(sideDir, Math.cos(a) * r), scale3(upDir, Math.sin(a) * r)))
  const baseLeft = add3(rimCenter, add3(scale3(sideDir, -Math.cos(a) * r), scale3(upDir, Math.sin(a) * r)))
  return {
    left: rotatePointAroundAxis(baseLeft, steering.pivot, axis, steerAngleRad),
    right: rotatePointAroundAxis(baseRight, steering.pivot, axis, steerAngleRad),
  }
}

/**
 * Evaluates a synthetic rig pose strictly from `animOrigin + rig joint offsets` (NEVER from steering.pivot).
 */
function evaluateSyntheticRigPose(spec: RigSpec, steerAngleRad = 0): DriverPose {
  const o = spec.driver.animOrigin
  const r = spec.driver.rig! // (`runDriverFitCheck` comes here only for a spec with a rig.)
  const handHalf = [0.022, 0.022, 0.022]
  const baseLeftHand = add3(add3(o, r.leftHandOffset), spec.driver.handOffsetMeters)
  const baseRightHand = add3(add3(o, r.rightHandOffset), spec.driver.handOffsetMeters)
  // Rotate hands around their own neutral midpoint (still anchored strictly to animOrigin, never steering.pivot!)
  const handsMid = scale3(add3(baseLeftHand, baseRightHand), 0.5)
  const leftHandCenter = rotatePointAroundAxis(baseLeftHand, handsMid, spec.steering.axis, steerAngleRad)
  const rightHandCenter = rotatePointAroundAxis(baseRightHand, handsMid, spec.steering.axis, steerAngleRad)
  const leftAnkle = add3(o, r.leftAnkleOffset)
  const rightAnkle = add3(o, r.rightAnkleOffset)
  const headTop = add3(o, r.headTopOffset)
  const headCenter = [headTop[0], headTop[1] - 0.085, headTop[2]]
  return {
    source: 'synthetic-rig',
    hipCenter: [...o],
    headTop,
    headTris: buildBoxTris(headCenter, [0.09, 0.085, 0.075]),
    leftHandTris: buildBoxTris(leftHandCenter, handHalf),
    rightHandTris: buildBoxTris(rightHandCenter, handHalf),
    buildShoes(stroke = 0) {
      const throttlePitchDelta = stroke * spec.driver.throttleFollowRad
      const throttleShift = scale3(spec.driver.throttleAnkleShiftMeters, stroke)
      const activeRightAnkle = add3(rightAnkle, throttleShift)
      return {
        leftShoeTris: buildDriverShoeMesh(leftAnkle, spec.driver.shoePitch[0], spec.driver.shoeSizeMeters),
        rightShoeTris: buildDriverShoeMesh(activeRightAnkle, spec.driver.shoePitch[1] + throttlePitchDelta, spec.driver.shoeSizeMeters),
      }
    },
  }
}

/**
 * Evaluates exact skinned driver geometry (from `animOrigin` via real repo `.chr` animation + IK,
 * or explicit `driver.rig` offsets relative to `animOrigin`) against exported GLB triangles.
 * Hard-fails if any required part (steering rim, accelerator, brake, roof) matches 0 triangles.
 */
export function runDriverFitCheck(glbBytes: Uint8Array, rawSpec: RigSpecInput): DriverFitReport {
  const glbData = readGlbTriangles(glbBytes)
  const specCheck = validateRigSpec(rawSpec, glbData)
  if (!specCheck.ok) {
    return {
      ok: false,
      specValid: false,
      source: null,
      specErrors: specCheck.errors,
      specWarnings: specCheck.warnings,
      matchedTriangles: { steeringRim: 0, accelerator: 0, brake: 0, roof: 0, footrest: 0 },
      metricsMm: null,
      poses: [],
      failures: specCheck.errors.map((message) => ({ code: 'SPEC_INVALID', message })),
    }
  }
  const spec = specCheck.normalized
  const th = spec.thresholds

  const rimTris = matchTriangles(glbData.triangles, spec.steering.selector)
  const accelTris = matchTriangles(glbData.triangles, spec.pedals.accelerator.selector)
  const brakeTris = matchTriangles(glbData.triangles, spec.pedals.brake.selector)
  const roofTris = matchTriangles(glbData.triangles, spec.roof.selector)
  const footrestTris = spec.pedals.footrest ? matchTriangles(glbData.triangles, spec.pedals.footrest.selector) : []

  const matchedTriangles = {
    steeringRim: rimTris.length,
    accelerator: accelTris.length,
    brake: brakeTris.length,
    roof: roofTris.length,
    footrest: footrestTris.length,
  }

  const failures: FitFailure[] = []
  const sampleNodes = [...new Set(glbData.nodeNames)].slice(0, 12).join(', ')
  const sampleMats = [...new Set(glbData.materialNames)].slice(0, 12).join(', ')
  const checkNonEmpty = (part: string, count: number, selector: TriSelector) => {
    if (count === 0) {
      failures.push({
        code: 'ZERO_TRIANGLES_MATCHED',
        part,
        selector,
        message:
          `Zero GLB triangles matched for "${part}" (selector=${JSON.stringify(selector)}). ` +
          `Exported GLB nodes include [${sampleNodes}]; materials include [${sampleMats}]. ` +
          `Fix the rig spec selector or export the missing "${part}" geometry.`,
      })
    }
  }
  checkNonEmpty('steeringRim', rimTris.length, spec.steering.selector)
  checkNonEmpty('accelerator', accelTris.length, spec.pedals.accelerator.selector)
  checkNonEmpty('brake', brakeTris.length, spec.pedals.brake.selector)
  checkNonEmpty('roof', roofTris.length, spec.roof.selector)
  if (spec.pedals.footrest) checkNonEmpty('footrest', footrestTris.length, spec.pedals.footrest.selector)

  if (failures.length > 0) {
    return {
      ok: false,
      specValid: true,
      source: null,
      specErrors: [],
      specWarnings: specCheck.warnings,
      matchedTriangles,
      metricsMm: null,
      poses: [],
      failures,
    }
  }

  const poses: FitPose[] = []
  const evalPose = (steerAngle: number) =>
    spec.driver.rig
      ? evaluateSyntheticRigPose(spec, steerAngle)
      : evaluateSkinnedChrPose(spec, steeringGripPoints(spec.steering, steerAngle))

  // Neutral pose evaluated strictly from `animOrigin` (used for pedals & headroom).
  const neutralPose = evalPose(0)
  const poseSource = neutralPose.source

  // 1. Steering hand-to-rim distance across steering angles (real skinned hands vs rotated rim triangles).
  let leftHandMaxMm = 0
  let rightHandMaxMm = 0
  for (const steerAngle of spec.steering.checkTurnAngles) {
    const pose = Math.abs(steerAngle) < 1e-9 ? neutralPose : evalPose(steerAngle)
    const rotatedRim = rimTris.map((t) => rotateTriAroundAxis(t, spec.steering.pivot, spec.steering.axis, steerAngle))
    const rimBvh = buildBvh(rotatedRim)
    const leftDistMm = bvhMeshContact(rimBvh, pose.leftHandTris).minDistM * 1000
    const rightDistMm = bvhMeshContact(rimBvh, pose.rightHandTris).minDistM * 1000
    if (leftDistMm > leftHandMaxMm) leftHandMaxMm = leftDistMm
    if (rightDistMm > rightHandMaxMm) rightHandMaxMm = rightDistMm
    poses.push({
      kind: 'steering',
      steerAngleRad: steerAngle,
      leftHandToRimMm: Number(leftDistMm.toFixed(3)),
      rightHandToRimMm: Number(rightDistMm.toFixed(3)),
    })
    if (leftDistMm > th.maxHandToRimMm) {
      failures.push({
        code: 'HAND_OFF_RIM',
        side: 'left',
        steerAngleRad: steerAngle,
        distanceMm: Number(leftDistMm.toFixed(3)),
        limitMm: th.maxHandToRimMm,
        message: `Left hand is ${leftDistMm.toFixed(2)} mm from steering rim at ${steerAngle.toFixed(2)} rad (limit <= ${th.maxHandToRimMm} mm).`,
      })
    }
    if (rightDistMm > th.maxHandToRimMm) {
      failures.push({
        code: 'HAND_OFF_RIM',
        side: 'right',
        steerAngleRad: steerAngle,
        distanceMm: Number(rightDistMm.toFixed(3)),
        limitMm: th.maxHandToRimMm,
        message: `Right hand is ${rightDistMm.toFixed(2)} mm from steering rim at ${steerAngle.toFixed(2)} rad (limit <= ${th.maxHandToRimMm} mm).`,
      })
    }
  }

  // 2. Shoe-to-pedal clearance, reach, & exact triangle-triangle penetration across rotated pedal strokes.
  // Note: `spec.pedals.accelerator.strokes` always includes rest stroke `0` so reach cannot be bypassed.
  const restShoes = neutralPose.buildShoes(0)
  let rightAccelMinMm = Infinity
  let rightAccelMaxMm = 0
  let rightAccelMaxPenMm = 0
  let shoeMaxPenMm = 0

  for (const stroke of spec.pedals.accelerator.strokes) {
    const angle = stroke * spec.pedals.accelerator.maxTravelRad
    const rotAccel = accelTris.map((t) => rotateTriAroundAxis(t, spec.pedals.accelerator.pivot, spec.pedals.accelerator.axis, angle))
    const accelBvh = buildBvh(rotAccel)
    const { leftShoeTris, rightShoeTris } = stroke === 0
      ? restShoes
      : neutralPose.buildShoes(stroke)
    const rightRes = bvhMeshContact(accelBvh, rightShoeTris)
    const leftRes = bvhMeshContact(accelBvh, leftShoeTris)
    const rDistMm = rightRes.minDistM * 1000
    const rPenMm = rightRes.maxPenetrationM * 1000
    const lPenMm = leftRes.maxPenetrationM * 1000
    if (rDistMm < rightAccelMinMm) rightAccelMinMm = rDistMm
    if (rDistMm > rightAccelMaxMm) rightAccelMaxMm = rDistMm
    if (rPenMm > rightAccelMaxPenMm) rightAccelMaxPenMm = rPenMm
    shoeMaxPenMm = Math.max(shoeMaxPenMm, rPenMm, lPenMm)
    poses.push({
      kind: 'accelerator',
      stroke,
      pedalAngleRad: Number(angle.toFixed(4)),
      rightClearanceMm: Number(rDistMm.toFixed(3)),
      rightHitPairs: rightRes.hitPairs,
      rightPenetrationMm: Number(rPenMm.toFixed(3)),
      leftHitPairs: leftRes.hitPairs,
      leftPenetrationMm: Number(lPenMm.toFixed(3)),
    })
    if (rightRes.hitPairs > 0 || rDistMm < th.minPedalClearanceMm) {
      failures.push({
        code: 'SHOE_PEDAL_PENETRATION',
        side: 'right',
        pedal: 'accelerator',
        stroke,
        hitPairs: rightRes.hitPairs,
        penetrationMm: Number(rPenMm.toFixed(3)),
        clearanceMm: Number(rDistMm.toFixed(3)),
        message:
          `Right shoe intersects/clips rotated accelerator pedal at stroke=${stroke} ` +
          `(hitPairs=${rightRes.hitPairs}, penetration=${rPenMm.toFixed(2)} mm, clearance=${rDistMm.toFixed(2)} mm < ${th.minPedalClearanceMm} mm).`,
      })
    }
    if (leftRes.hitPairs > 0) {
      failures.push({
        code: 'SHOE_PEDAL_PENETRATION',
        side: 'left',
        pedal: 'accelerator',
        stroke,
        hitPairs: leftRes.hitPairs,
        penetrationMm: Number(lPenMm.toFixed(3)),
        message: `Left shoe intersects accelerator pedal at stroke=${stroke} (hitPairs=${leftRes.hitPairs}, penetration=${lPenMm.toFixed(2)} mm).`,
      })
    }
    if (rDistMm > th.maxPedalReachMm) {
      failures.push({
        code: 'SHOE_PEDAL_UNREACHABLE',
        side: 'right',
        pedal: 'accelerator',
        stroke,
        clearanceMm: Number(rDistMm.toFixed(3)),
        limitMm: th.maxPedalReachMm,
        message: `Right shoe at stroke=${stroke} is ${rDistMm.toFixed(2)} mm away from accelerator pedal (limit <= ${th.maxPedalReachMm} mm).`,
      })
    }
  }

  let rightBrakeMinMm = Infinity
  let leftBrakeMinMm = Infinity
  for (const stroke of spec.pedals.brake.strokes) {
    const angle = stroke * spec.pedals.brake.maxTravelRad
    const rotBrake = brakeTris.map((t) => rotateTriAroundAxis(t, spec.pedals.brake.pivot, spec.pedals.brake.axis, angle))
    const brakeBvh = buildBvh(rotBrake)
    const rRes = bvhMeshContact(brakeBvh, restShoes.rightShoeTris)
    const lRes = bvhMeshContact(brakeBvh, restShoes.leftShoeTris)
    const rDistMm = rRes.minDistM * 1000
    const lDistMm = lRes.minDistM * 1000
    const rPenMm = rRes.maxPenetrationM * 1000
    const lPenMm = lRes.maxPenetrationM * 1000
    if (rDistMm < rightBrakeMinMm) rightBrakeMinMm = rDistMm
    if (lDistMm < leftBrakeMinMm) leftBrakeMinMm = lDistMm
    shoeMaxPenMm = Math.max(shoeMaxPenMm, rPenMm, lPenMm)
    poses.push({
      kind: 'brake',
      stroke,
      pedalAngleRad: Number(angle.toFixed(4)),
      rightClearanceMm: Number(rDistMm.toFixed(3)),
      rightHitPairs: rRes.hitPairs,
      rightPenetrationMm: Number(rPenMm.toFixed(3)),
      leftClearanceMm: Number(lDistMm.toFixed(3)),
      leftHitPairs: lRes.hitPairs,
      leftPenetrationMm: Number(lPenMm.toFixed(3)),
    })
    if (rRes.hitPairs > 0) {
      failures.push({
        code: 'SHOE_PEDAL_PENETRATION',
        side: 'right',
        pedal: 'brake',
        stroke,
        hitPairs: rRes.hitPairs,
        penetrationMm: Number(rPenMm.toFixed(3)),
        message: `Right shoe intersects brake pedal at stroke=${stroke} (hitPairs=${rRes.hitPairs}, penetration=${rPenMm.toFixed(2)} mm).`,
      })
    }
    if (lRes.hitPairs > 0) {
      failures.push({
        code: 'SHOE_PEDAL_PENETRATION',
        side: 'left',
        pedal: 'brake',
        stroke,
        hitPairs: lRes.hitPairs,
        penetrationMm: Number(lPenMm.toFixed(3)),
        message: `Left shoe intersects brake pedal at stroke=${stroke} (hitPairs=${lRes.hitPairs}, penetration=${lPenMm.toFixed(2)} mm).`,
      })
    }
  }

  if (footrestTris.length > 0) {
    const restBvh = buildBvh(footrestTris)
    const lRes = bvhMeshContact(restBvh, restShoes.leftShoeTris)
    const lPenMm = lRes.maxPenetrationM * 1000
    shoeMaxPenMm = Math.max(shoeMaxPenMm, lPenMm)
    if (lRes.hitPairs > 0) {
      failures.push({
        code: 'SHOE_FOOTREST_PENETRATION',
        side: 'left',
        hitPairs: lRes.hitPairs,
        penetrationMm: Number(lPenMm.toFixed(3)),
        message: `Left shoe intersects footrest (hitPairs=${lRes.hitPairs}, penetration=${lPenMm.toFixed(2)} mm).`,
      })
    }
  }

  // 3. Head-to-roof clearance via exact vertical (+Y) ray-triangle intersection against exported roof triangles.
  // Evaluates the real skinned head crown from `animOrigin` AND any explicit `driver.headTop` datum (both must pass).
  const roofBvh = buildBvh(roofTris)
  const headMeshRes = bvhMeshContact(roofBvh, neutralPose.headTris)
  const headChecks: { label: string; pt: Vec3 }[] = [{ label: 'skinned', pt: neutralPose.headTop }]
  if (spec.driver.explicitHeadTop) {
    headChecks.push({ label: 'spec.driver.headTop', pt: spec.driver.explicitHeadTop })
  }

  let worstVerticalMm = Infinity
  let worstRoofDistMm = Infinity
  for (const hc of headChecks) {
    const ray = measureHeadroomVertical(hc.pt, roofTris)
    const dist3dMm = bvhPointMinDist(roofBvh, hc.pt) * 1000
    poses.push({
      kind: 'headroom',
      source: hc.label,
      headTopMeters: hc.pt.map((v: number) => Number(v.toFixed(4))),
      coveredByRoof: ray.covered,
      penetrated: ray.penetrated,
      roofYMeters: ray.roofYM !== null ? Number(ray.roofYM.toFixed(4)) : null,
      headToRoofVerticalMm: ray.clearanceMm !== null ? Number(ray.clearanceMm.toFixed(3)) : null,
      headToRoof3dMm: Number(dist3dMm.toFixed(3)),
      headHitPairs: hc.label === 'skinned' ? headMeshRes.hitPairs : 0,
    })
    if (!ray.covered) {
      worstVerticalMm = Math.min(worstVerticalMm, -Infinity)
      failures.push({
        code: 'HEAD_ROOF_OUTSIDE_FOOTPRINT',
        source: hc.label,
        headTopMeters: hc.pt,
        message:
          `Head crown (${hc.label} at [${hc.pt.map((v: number) => v.toFixed(3)).join(', ')}]) lies outside the exported roof ` +
          `horizontal (X, Z) footprint — 0 roof triangles cover it vertically.`,
      })
      continue
    }
    worstVerticalMm = Math.min(worstVerticalMm, ray.clearanceMm)
    worstRoofDistMm = Math.min(worstRoofDistMm, dist3dMm)
    if (ray.penetrated || ray.clearanceMm <= 0) {
      failures.push({
        code: 'HEAD_ROOF_PENETRATION',
        source: hc.label,
        headTopMeters: hc.pt,
        roofYMeters: Number(ray.roofYM.toFixed(4)),
        headToRoofVerticalMm: Number(ray.clearanceMm.toFixed(3)),
        message:
          `Head crown (${hc.label} at Y=${hc.pt[1].toFixed(3)} m) penetrates/pokes through roof ` +
          `(roof Y=${ray.roofYM.toFixed(3)} m, vertical clearance=${ray.clearanceMm.toFixed(2)} mm).`,
      })
    } else if (ray.clearanceMm < th.minHeadroomMm) {
      failures.push({
        code: 'HEAD_ROOF_CLEARANCE',
        source: hc.label,
        headTopMeters: hc.pt,
        roofYMeters: Number(ray.roofYM.toFixed(4)),
        headToRoofVerticalMm: Number(ray.clearanceMm.toFixed(3)),
        limitMm: th.minHeadroomMm,
        message:
          `Insufficient head-to-roof vertical clearance (${hc.label}): ${ray.clearanceMm.toFixed(2)} mm < ${th.minHeadroomMm} mm.`,
      })
    }
  }
  if (headMeshRes.hitPairs > 0 && !failures.some((f) => f.code === 'HEAD_ROOF_PENETRATION')) {
    failures.push({
      code: 'HEAD_ROOF_PENETRATION',
      source: 'skinned',
      hitPairs: headMeshRes.hitPairs,
      message: `Skinned head mesh intersects exported roof triangles (hitPairs=${headMeshRes.hitPairs}).`,
    })
  }

  return {
    ok: failures.length === 0,
    specValid: true,
    source: poseSource,
    specErrors: [],
    specWarnings: specCheck.warnings,
    matchedTriangles,
    metricsMm: {
      leftHandToRimMaxMm: Number(leftHandMaxMm.toFixed(3)),
      rightHandToRimMaxMm: Number(rightHandMaxMm.toFixed(3)),
      rightShoeToAcceleratorMinMm: Number(rightAccelMinMm.toFixed(3)),
      rightShoeToAcceleratorMaxMm: Number(rightAccelMaxMm.toFixed(3)),
      rightShoeToAcceleratorMaxPenetrationMm: Number(rightAccelMaxPenMm.toFixed(3)),
      rightShoeToBrakeMinMm: Number(rightBrakeMinMm.toFixed(3)),
      leftShoeToBrakeMinMm: Number(leftBrakeMinMm.toFixed(3)),
      shoeMaxPenetrationMm: Number(shoeMaxPenMm.toFixed(3)),
      headToRoofClearanceMm: Number.isFinite(worstRoofDistMm) ? Number(worstRoofDistMm.toFixed(3)) : null,
      headToRoofVerticalMm: Number.isFinite(worstVerticalMm) ? Number(worstVerticalMm.toFixed(3)) : null,
    },
    poses,
    failures,
  }
}

// ── Package Resolution & Capture Plans ────────────────────────────────────────

export function resolveFullPackage(targetPath: string): SculptPackage {
  const abs = resolve(targetPath)
  if (!existsSync(abs)) throw new Error(`Package or GLB not found: ${abs}`)
  const st = statSync(abs)
  if (st.isFile()) {
    if (extname(abs).toLowerCase() !== '.glb') {
      throw new Error(`Expected a .glb file or sculpted package directory, got: ${abs}`)
    }
    const id = basename(abs, '.glb').replace(/_hi$/i, '').replace(/[^a-z0-9_-]/gi, '_') || 'sculpted_car'
    return { kind: 'glb', id, hiPath: abs, basePath: null, understructurePath: null, corePath: null }
  }
  const files = readdirSync(abs)
  const findFirst = (preds: ((f: string) => boolean)[]) => {
    for (const p of preds) {
      const hit = files.find(p)
      if (hit) return join(abs, hit)
    }
    return null
  }
  const hiPath = findFirst([
    (f: string) => /_hi\.glb$/i.test(f),
    (f: string) => /^L0\.glb$/i.test(f),
    (f: string) => /^car\.glb$/i.test(f),
    (f: string) => /\.glb$/i.test(f) && !/understructure|L[1-4]\.glb/i.test(f),
  ])
  if (!hiPath) {
    throw new Error(`No L0/hero .glb (*_hi.glb, L0.glb, or car.glb) found in directory: ${abs}`)
  }
  const basePath = findFirst([(f: string) => /_base\.vlod$/i.test(f), (f: string) => /\.vlod$/i.test(f)])
  const understructurePath = findFirst([(f: string) => /_understructure\.glb$/i.test(f), (f: string) => /^understructure\.glb$/i.test(f)])
  const id = basename(hiPath, '.glb').replace(/_hi$/i, '').replace(/[^a-z0-9_-]/gi, '_') || 'sculpted_car'
  const corePath = findFirst([(f: string) => f === `${id}.json`, (f: string) => f === 'car-core.json'])
  return { kind: 'dir', id, hiPath, basePath, understructurePath, corePath }
}

/** Builds deterministic camera & lighting shot plan for Gate 1 (exterior master review). */
export function buildGate1Plan(bounds: ModelBounds, { paint = 'mirror' }: { paint?: string } = {}): Gate1Plan {
  const L = Math.max(2.5, bounds?.size?.[0] || 4.7)
  const H = Math.max(1.0, bounds?.size?.[1] || 1.45)
  const W = Math.max(1.4, bounds?.size?.[2] || 2.0)
  const halfL = L * 0.5
  const halfW = W * 0.5
  return {
    mode: 'gate1',
    paint,
    shots: [
      {
        name: 'gate1-front34',
        file: 'gate1-front34.png',
        env: 'city',
        hour: 13.5,
        light: 'sunlight',
        atRel: [halfL + 3.1, H * 0.85, -(halfW + 2.6)],
        lookRel: [0.2, H * 0.44, 0],
        fov: 38,
        doors: [0, 0],
        lamps: { head: 0, brake: 0, reverse: 0 },
      },
      {
        name: 'gate1-side-flank',
        file: 'gate1-side-flank.png',
        env: 'city',
        hour: 13.5,
        light: 'sunlight',
        atRel: [-0.25, H * 0.64, -(halfW + 3.6)],
        lookRel: [0.0, H * 0.45, -halfW * 0.4],
        fov: 50,
        doors: [0, 0],
        lamps: { head: 0, brake: 0, reverse: 0 },
      },
      {
        name: 'gate1-rear34',
        file: 'gate1-rear34.png',
        env: 'city',
        hour: 13.5,
        light: 'sunlight',
        atRel: [-(halfL + 3.1), H * 0.88, -(halfW + 2.5)],
        lookRel: [-0.2, H * 0.45, 0],
        fov: 38,
        doors: [0, 0],
        lamps: { head: 0, brake: 0, reverse: 0 },
      },
      {
        name: 'gate1-rear-shoulder',
        file: 'gate1-rear-shoulder.png',
        env: 'city',
        hour: 13.5,
        light: 'sunlight',
        atRel: [-(halfL + 1.85), H * 1.15, -(halfW + 1.45)],
        lookRel: [0.15, H * 0.50, -halfW * 0.35],
        fov: 36,
        doors: [0, 0],
        lamps: { head: 0, brake: 0, reverse: 0 },
      },
      {
        name: 'gate1-swatch',
        file: 'gate1-swatch.png',
        env: 'podium',
        hour: 12.5,
        light: 'overcast',
        atRel: [halfL + 3.1, H * 0.85, -(halfW + 2.6)],
        lookRel: [0.1, H * 0.44, 0],
        fov: 38,
        doors: [0, 0],
        lamps: { head: 0, brake: 0, reverse: 0 },
      },
    ],
  }
}

/** Builds deterministic camera & lighting shot plan for Full Verify (SF daylight + night by default). */
export function buildFullPlan(bounds: ModelBounds, spec: RigSpec | null, { night = true }: { night?: boolean } = {}): FullPlan {
  const L = Math.max(2.5, bounds?.size?.[0] || 4.7)
  const H = Math.max(1.0, bounds?.size?.[1] || 1.45)
  const W = Math.max(1.4, bounds?.size?.[2] || 2.0)
  const halfL = L * 0.5
  const halfW = W * 0.5
  const eye = spec?.driver?.eye ?? [-0.15, H * 0.76, -0.38]
  const openRad = spec?.doors?.fl?.openRadians ?? 1.05
  const shots: CaptureShot[] = [
    {
      name: 'tier-L0',
      file: 'tier-L0.png',
      env: 'city',
      hour: 13.5,
      light: 'sunlight',
      atRel: [halfL + 3.2, H * 0.85, -(halfW + 2.6)],
      lookRel: [0, H * 0.45, 0],
      fov: 38,
      doors: [0, 0],
      lamps: { head: 0, brake: 0, reverse: 0 },
    },
    {
      name: 'detail-side',
      file: 'detail-side.png',
      env: 'city',
      hour: 13.5,
      light: 'sunlight',
      atRel: [0.0, H * 0.58, -(halfW + 3.5)],
      lookRel: [0.0, H * 0.44, -halfW * 0.4],
      fov: 46,
      doors: [0, 0],
      lamps: { head: 0, brake: 0, reverse: 0 },
    },
    {
      name: 'detail-rear',
      file: 'detail-rear.png',
      env: 'city',
      hour: 13.5,
      light: 'sunlight',
      atRel: [-(halfL + 2.2), H * 0.72, -(halfW + 1.5)],
      lookRel: [-halfL * 0.75, H * 0.44, 0],
      fov: 38,
      doors: [0, 0],
      lamps: { head: 0, brake: 0, reverse: 0 },
    },
    {
      name: 'cabin-driving',
      file: 'cabin-driving.png',
      env: 'city',
      hour: 13.5,
      light: 'sunlight',
      atRel: [eye[0] - 0.14, eye[1], eye[2]],
      lookRel: [eye[0] + 1.4, eye[1] - 0.16, eye[2] + 0.04],
      fov: 66,
      doors: [0, 0],
      lamps: { head: 0, brake: 0, reverse: 0 },
    },
    {
      name: 'driver-door-full',
      file: 'driver-door-full.png',
      env: 'city',
      hour: 13.5,
      light: 'sunlight',
      atRel: [-0.55, H * 0.92, -(halfW + 2.35)],
      lookRel: [0.15, H * 0.46, -0.15],
      fov: 44,
      doors: [openRad, 0],
      lamps: { head: 0, brake: 0, reverse: 0 },
    },
    {
      name: 'detail-window',
      file: 'detail-window.png',
      env: 'city',
      hour: 13.5,
      light: 'sunlight',
      atRel: [-0.15, H * 1.12, -(halfW + 1.05)],
      lookRel: [0.15, H * 0.48, 0.15],
      fov: 52,
      doors: [0, 0],
      lamps: { head: 0, brake: 0, reverse: 0 },
    },
  ]
  if (night) {
    shots.push(
      {
        name: 'night-front',
        file: 'night-front.png',
        env: 'city',
        hour: 22.5,
        light: 'street-night',
        atRel: [halfL + 3.5, H * 0.82, -(halfW + 2.1)],
        lookRel: [0.5, H * 0.42, 0],
        fov: 42,
        doors: [0, 0],
        lamps: { head: 1.0, brake: 0, reverse: 0 },
      },
      {
        name: 'night-rear',
        file: 'night-rear.png',
        env: 'city',
        hour: 22.5,
        light: 'street-night',
        atRel: [-(halfL + 3.3), H * 0.82, -(halfW + 1.9)],
        lookRel: [-0.5, H * 0.42, 0],
        fov: 42,
        doors: [0, 0],
        lamps: { head: 0.6, brake: 1.0, reverse: 0 },
      },
      {
        name: 'night-cabin',
        file: 'night-cabin.png',
        env: 'city',
        hour: 22.5,
        light: 'street-night',
        atRel: [eye[0] - 0.14, eye[1], eye[2]],
        lookRel: [eye[0] + 1.4, eye[1] - 0.16, eye[2] + 0.04],
        fov: 66,
        doors: [0, 0],
        lamps: { head: 1.0, brake: 0, reverse: 0 },
      },
    )
  }
  return { mode: 'full', night, shots }
}

// ── Repo Workbench WebGPU Capture Driver (Zero Private Engine Forks) ──────────

function buildStageCore(bounds: ModelBounds, name: string, spec: RigSpec | null = null) {
  const len = Math.max(24, Math.min(80, Math.round((bounds?.size?.[0] || 4.8) * 10)))
  const tall = Math.max(10, Math.min(36, Math.round((bounds?.size?.[1] || 1.5) * 10)))
  const wide = Math.max(14, Math.min(32, Math.round((bounds?.size?.[2] || 2.1) * 10)))
  const feet = [
    { at: [len * 0.22, 3, 2.5], reach: 6, steers: false, drives: true },
    { at: [len * 0.22, 3, wide - 2.5], reach: 6, steers: false, drives: true },
    { at: [len * 0.78, 3, 2.5], reach: 6, steers: true, drives: false },
    { at: [len * 0.78, 3, wide - 2.5], reach: 6, steers: true, drives: false },
  ]
  const seatM = spec?.driver?.seatHip
  const eyeM = spec?.driver?.eye
  const toCell = (v: Vec3) => [len * 0.5 + v[0] * 10, Math.max(1, v[1] * 10), wide * 0.5 + v[2] * 10]
  return {
    name,
    controls: 'drive',
    size: [len, tall, wide],
    motor: { front: 0, grip: 1.3, power: 110, top: 480, steer: 0.56, hover: 0, lift: 0, upright: 0, turns: 0, jump: 0, tough: 420, feet },
    seats: [seatM ? toCell(seatM) : [len * 0.5, tall * 0.4, wide * 0.32]],
    eye: eyeM ? toCell(eyeM) : [len * 0.5, tall * 0.72, wide * 0.32],
    body: { palette: [8], runs: encodeUniformRuns(len * tall * wide) },
  }
}

async function callStudioJson(url: string, secret: string, body: Record<string, unknown>): Promise<StudioAnswer | null> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Connection: 'close',
      ...(secret ? { 'X-Studio-Secret': secret } : {}),
    },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  let parsed: StudioAnswer | null = null
  try { parsed = JSON.parse(text) } catch { /* non-json */ }
  if (!res.ok || (parsed && parsed.ok === false)) {
    throw new Error(parsed?.error || `HTTP ${res.status} from ${url}: ${text.slice(0, 300)}`)
  }
  return parsed
}

async function invokeStudioTool(st: DaemonState, toolName: string, toolArgs: Record<string, unknown> = {}): Promise<StageStatus | null> {
  const res = await callStudioJson(`${st.studioUrl}/studio/api/game/invoke`, st.secret, {
    sessionId: st.sessionId,
    agentId: 'workbench-cli',
    access: toolName.endsWith('_pick') || toolName.endsWith('_status') ? 'observe' : 'act',
    op: 'extensionTool',
    timeoutMs: 90_000,
    params: { name: toolName, args: toolArgs },
  })
  return res!.result as StageStatus | null // (The page's own tool: see `StageStatus`. The bridge always answers in JSON.)
}

async function invokeStudioOp<O extends keyof OpAnswers>(st: DaemonState, op: O, params: Record<string, unknown> = {}, access: 'observe' | 'act' = 'observe'): Promise<OpAnswers[O]> {
  const res = await callStudioJson(`${st.studioUrl}/studio/api/game/invoke`, st.secret, {
    sessionId: st.sessionId,
    agentId: 'workbench-cli',
    access,
    op,
    timeoutMs: 90_000,
    params,
  })
  return res!.result as OpAnswers[O] // (The page's own op: see `OpAnswers`.)
}

async function startIsolatedWorkbench({ scratchDir, viewport = '1280,720' }: { scratchDir: string; viewport?: string }): Promise<IsolatedWorkbench> {
  const wbDir = join(scratchDir, 'assets')
  const statePath = join(scratchDir, 'daemon.json')
  const logPath = join(scratchDir, 'daemon.log')
  mkdirSync(wbDir, { recursive: true })
  const outFd = openSync(logPath, 'w')
  let child: ChildProcess
  try {
    child = spawn(
      process.execPath,
      [
        WORKBENCH_SCRIPT,
        'serve',
        '--workbench-dir', wbDir,
        '--viewport', String(viewport),
        '--idle', '900',
        '--state', statePath,
      ],
      {
        cwd: REPO_ROOT,
        detached: true,
        stdio: ['ignore', outFd, outFd],
      },
    )
  } finally {
    closeSync(outFd)
  }
  const waitMs = Number(process.env.VW_SF_VERIFY_START_MS ?? 120_000)
  const deadline = Date.now() + waitMs
  let exited = false
  child.once('exit', () => { exited = true })
  while (Date.now() < deadline && !exited) {
    if (existsSync(statePath)) {
      try {
        const st: DaemonState = JSON.parse(readFileSync(statePath, 'utf8')) // (The daemon started above wrote it.)
        if (st?.sessionId && st?.studioUrl) return { st, pid: child.pid, statePath, logPath, wbDir }
      } catch { /* still writing */ }
    }
    await new Promise((r) => setTimeout(r, 250))
  }
  await stopStartedDaemon(child.pid, statePath)
  const tail = existsSync(logPath) ? readFileSync(logPath, 'utf8').slice(-1000) : ''
  throw new Error(
    `Isolated repo workbench failed to start within ${Math.round(waitMs / 1000)} s (log: ${logPath}).\n${tail}`,
  )
}

export function assertRepoRendererReady(engineRoot = ENGINE_ROOT) {
  const coreWasm = join(engineRoot, 'page', 'core.wasm')
  if (!existsSync(coreWasm)) {
    throw new Error(
      `Missing ${coreWasm}: the repo WebGPU renderer cannot boot without core.wasm. ` +
      `Build it once in this checkout with: npm --prefix engine run core`,
    )
  }
}

async function queryRenderProbe(st: DaemonState): Promise<RenderProbe | null> {
  const readProbe = async () => {
    const res = await invokeStudioOp(
      st,
      'eval',
      {
        expression: `(async () => {
          const eng = globalThis.engine ?? null;
          const wb = eng?.workbench?.status?.() ?? null;
          const sc = (await eng?.sculpted?.()) ?? null;
          const ep = eng?.envProbe?.stats?.() ?? null;
          return {
            environment: wb?.environment ?? null,
            renderer: wb?.asset?.renderer ?? null,
            sculpted: sc ? {
              on: Boolean(sc.on),
              loaded: Boolean(sc.loaded),
              hiReady: Boolean(sc.hiReady),
              draws: Number(sc.draws ?? 0),
              triangles: Number(sc.triangles ?? 0),
              name: sc.name ?? null,
            } : null,
            envProbe: ep ? {
              active: Boolean(ep.active),
              warmed: Boolean(ep.warmed),
              size: ep.size,
              mips: ep.mips,
              warmups: ep.warmups,
              faceUpdates: ep.faceUpdates,
              lastTraceFaces: ep.lastTraceFaces,
            } : null,
          };
        })()`,
        awaitPromise: true,
      },
      'observe',
    )
    return (res?.value ?? null) as RenderProbe | null // (What the expression above builds.)
  }
  let probe = await readProbe()
  // Allow up to ~20 animation frames for sculptedView draw & city envProbe warmup after switching to env=city.
  for (let attempt = 0; attempt < 10 && (!probe?.sculpted?.hiReady || (probe?.envProbe && !probe.envProbe.warmed)); attempt++) {
    await invokeStudioOp(
      st,
      'eval',
      { expression: 'new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))', awaitPromise: true },
      'observe',
    )
    probe = await readProbe()
  }
  return probe
}

async function captureShotsInRepoRenderer({
  stagedGlbBytes,
  stagedGlbSha256,
  baseVlodPath = null,
  understructurePath = null,
  stageName,
  bounds,
  spec = null,
  fit = 1,
  shots,
  outDir,
  viewport = '1280,720',
}: CaptureRequest): Promise<CaptureResult> {
  assertRepoRendererReady()
  const cacheBase = join(homedir(), '.cache', 'vw-sf-verify')
  mkdirSync(cacheBase, { recursive: true })
  const scratchDir = join(cacheBase, `run-${process.pid}-${randomBytes(4).toString('hex')}`)
  mkdirSync(scratchDir, { recursive: true })

  let daemon: IsolatedWorkbench | null = null
  const frames: CapturedFrame[] = []
  let renderProbe: RenderProbe | null = null
  let sessionErrors: SessionErrors = {
    ok: true,
    pageErrors: 0,
    consoleErrors: 0,
    httpErrors: 0,
    gpuFaults: 0,
    failures: [],
  }

  try {
    daemon = await startIsolatedWorkbench({ scratchDir, viewport })
    const { st, wbDir } = daemon
    const sculptedDir = join(wbDir, 'sculpted')
    mkdirSync(sculptedDir, { recursive: true })

    const safeName = String(stageName).replace(/[^a-z0-9_-]/gi, '_').slice(0, 60) || 'sfverify_car'
    writeFileSync(join(sculptedDir, `${safeName}_hi.glb`), stagedGlbBytes)
    if (baseVlodPath && existsSync(baseVlodPath)) {
      copyFileSync(baseVlodPath, join(sculptedDir, `${safeName}_base.vlod`))
    }
    let underSha: string | null = null
    if (understructurePath && existsSync(understructurePath)) {
      const uBuf = readFileSync(understructurePath)
      underSha = sha256Buffer(uBuf)
      writeFileSync(join(sculptedDir, `${safeName}_understructure.glb`), uBuf)
    }

    const coreDoc = buildStageCore(bounds, safeName, spec)
    writeFileSync(join(wbDir, `${safeName}.json`), JSON.stringify(coreDoc))

    await invokeStudioTool(st, 'game_ext_workbench_load', {
      url: `/workbench/asset/${safeName}.json?t=${Date.now()}`,
      type: 'vehicle',
      id: safeName,
      hotSwap: false,
    })

    const sculptedParams = {
      on: true,
      name: safeName,
      base: `/workbench/asset/sculpted/${safeName}_base.vlod`,
      hi: `/workbench/asset/sculpted/${safeName}_hi.glb`,
      hiSha256: stagedGlbSha256,
      ...(underSha ? { understructure: `/workbench/asset/sculpted/${safeName}_understructure.glb`, understructureSha256: underSha } : {}),
      fit,
      reload: true,
    }
    await invokeStudioTool(st, 'game_ext_workbench_action', {
      action: 'setSculptedDisplay',
      params: sculptedParams,
    })
    const initialStatus = await invokeStudioTool(st, 'game_ext_workbench_status', {})
    if (initialStatus?.asset?.renderer !== 'sculpted') {
      throw new Error(`Expected sculpted renderer active, got: ${JSON.stringify(initialStatus?.asset)}`)
    }

    mkdirSync(outDir, { recursive: true })

    for (const shot of shots) {
      const envStatus = await invokeStudioTool(st, 'game_ext_workbench_stage_shot', {
        env: shot.env,
        hour: shot.hour,
        light: shot.light,
      })
      const originCells = envStatus?.asset?.origin ?? initialStatus?.asset?.origin ?? [0, 0, 0]
      const boundsM = envStatus?.asset?.boundsM ?? bounds?.size ?? [4.8, 1.5, 2.0]
      const baseX = originCells[0] / 10
      const baseFloorY = originCells[1] / 10 - boundsM[1] * 0.5
      const baseZ = originCells[2] / 10

      const at = [baseX + shot.atRel[0], baseFloorY + shot.atRel[1], baseZ + shot.atRel[2]]
      const lookAt = [baseX + shot.lookRel[0], baseFloorY + shot.lookRel[1], baseZ + shot.lookRel[2]]

      await invokeStudioTool(st, 'game_ext_workbench_action', {
        action: 'setLamps',
        params: shot.lamps ?? { head: 0, brake: 0, reverse: 0 },
      })
      if (shot.doors) {
        const [left, right] = shot.doors
        if (left > 0 || right > 0) {
          await invokeStudioTool(st, 'game_ext_workbench_action', {
            action: 'setDoors',
            params: { left, right },
          })
        } else {
          await invokeStudioTool(st, 'game_ext_workbench_action', {
            action: 'setDoors',
            params: { left: 0, right: 0 },
          }).catch(() => {})
        }
      }
      await invokeStudioTool(st, 'game_ext_workbench_stage_shot', {
        at,
        lookAt,
        fov: shot.fov,
      })

      // Verify SF street environment, sculpted WebGPU draw readiness, and envProbe warmup state before capturing.
      if (shot.env === 'city' && renderProbe === null) {
        renderProbe = await queryRenderProbe(st)
      }

      const captureFrame = () => invokeStudioOp(st, 'frame', { mode: 'color' }, 'observe')
      const frame = await captureFrame().catch((err) => {
        if (err?.cause?.code !== 'UND_ERR_SOCKET') throw err
        return captureFrame()
      })
      const b64 = String(frame?.imageBase64 ?? '').replace(/^data:image\/png;base64,/, '')
      if (!b64) throw new Error(`Empty frame returned for shot "${shot.name}"`)
      const pngBuf = Buffer.from(b64, 'base64')
      const luma = assertNonBlankFrame(pngBuf, { shotName: shot.name })
      const outPath = join(outDir, shot.file)
      writeFileSync(outPath, pngBuf)
      frames.push({
        name: shot.name,
        file: shot.file,
        path: outPath,
        width: frame.width,
        height: frame.height,
        bytes: pngBuf.byteLength,
        sha256: sha256Buffer(pngBuf),
        env: shot.env,
        hour: shot.hour,
        light: shot.light,
        luma,
      })
    }

    const assertRes = await invokeStudioOp(
      st,
      'assert',
      {
        noGpuFaults: true,
        noCriticalAnomalies: true,
        noPageErrors: true,
        noConsoleErrors: true,
        noHttpErrors: true,
      },
      'observe',
    )
    try {
      const checked = assertZeroSessionErrors(assertRes, `sf-verify:${stageName}`)
      sessionErrors = {
        ok: true,
        pageErrors: checked.pageErrors,
        consoleErrors: checked.consoleErrors,
        httpErrors: checked.httpErrors,
        gpuFaults: assertRes?.status?.gpuFaults?.length ?? 0,
        failures: [],
      }
    } catch (err) {
      const payload: SessionCheckPayload = (err as SessionCheckError)?.payload ?? {}
      const diag: Partial<NonNullable<SessionAssert['diagnostics']>> = payload.diagnostics ?? {}
      sessionErrors = {
        ok: false,
        pageErrors: diag.pageErrors ?? 0,
        consoleErrors: diag.consoleErrors ?? 0,
        httpErrors: diag.httpErrors ?? 0,
        gpuFaults: payload.gpuFaults?.length ?? 0,
        failures: payload.failures ?? [(err as Error).message],
      }
    }
  } finally {
    if (daemon) {
      await stopStartedDaemon(daemon.pid, daemon.statePath).catch(() => {})
    }
    rmSync(scratchDir, { recursive: true, force: true })
  }

  return { frames, sessionErrors, renderProbe }
}

// ── CLI Parsing & Heavy Queue Forwarding ──────────────────────────────────────

export function formatUsage() {
  return [
    'Usage: node engine/factory/sculpt/sf-verify.ts <mode> [options]',
    '',
    'Modes:',
    '  --gate1 <exterior.glb> --out <dir> [--paint mirror|silver|authored]',
    '      Load a bare exterior master GLB in the repo SF/workbench renderer,',
    '      capture 4 SF daylight street frames + 1 neutral studio swatch frame,',
    '      verify SF street envProbe warmup, and write gate1-report.json.',
    '      Default --paint: mirror.',
    '',
    '  --full <package-dir-or-glb> --spec <rig.json> --out <dir> [--day-only] [--skip-gpu]',
    '      Validate rig spec, run exact skinned-driver-vs-exported-GLB-triangle fit',
    '      checks (hard-failing on zero matched triangles or pedal/roof collisions),',
    '      capture SF daylight + night verification frames by default (opt out with',
    '      --day-only), and write sf-verify-report.json.',
    '',
    '  --check-driver [<glb-or-pkg>] --spec <rig.json> [--out <dir>]',
    '      Run offline rig spec + skinned GLB-triangle driver-fit checks only (no GPU).',
    '',
    'Options:',
    '  --paint <mirror|silver|authored>   Exterior check coat (Gate 1 default: mirror)',
    '  --spec <rig.json>                  Rig/delivery JSON spec (required for --full / --check-driver)',
    '  --out <dir>                        Output directory for PNG frames and JSON report',
    '  --day-only                         Skip SF night lamp & cabin captures in --full',
    '  --night                            Include SF night captures in --full (default; kept as alias)',
    '  --skip-gpu                         Skip WebGPU browser captures in --full (disallowed with --gate1)',
    '  --dry-run                          Validate inputs, compute hashes & capture plan without GPU',
    '  --no-queue                         Run directly without routing through node engine/heavy.mjs gpu',
    '  --viewport <W,H>                   Capture viewport size (default: 1280,720)',
    '  -h, --help                         Show this help text',
    '',
    'Exit codes: 0 = pass, 1 = verification/fit/WebGPU finding, 2 = usage or input error.',
  ].join('\n')
}

export function parseSfVerifyArgs(argv = process.argv.slice(2)): SfVerifyOptions {
  const opts: SfVerifyOptions = {
    mode: null,
    gate1: null,
    full: null,
    checkDriver: false,
    checkDriverTarget: null,
    spec: null,
    out: null,
    paint: null,
    night: null,
    dayOnly: false,
    skipGpu: false,
    dryRun: false,
    noQueue: false,
    viewport: '1280,720',
    help: false,
  }
  const valueOf = (i: number, flagName: string) => {
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) {
      throw new Error(`Flag ${flagName} requires a value. Run with --help for usage.`)
    }
    return next
  }
  const positionals: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '-h' || a === '--help') { opts.help = true; continue }
    if (a === '--night') { opts.night = true; continue }
    if (a === '--day-only') { opts.dayOnly = true; continue }
    if (a === '--skip-gpu') { opts.skipGpu = true; continue }
    if (a === '--dry-run') { opts.dryRun = true; continue }
    if (a === '--no-queue') { opts.noQueue = true; continue }
    if (a === '--check-driver') {
      opts.checkDriver = true
      if (argv[i + 1] && !argv[i + 1].startsWith('--')) opts.checkDriverTarget = argv[++i]
      continue
    }
    if (a.startsWith('--gate1=')) { opts.gate1 = a.slice(8); continue }
    if (a === '--gate1') { opts.gate1 = valueOf(i++, '--gate1'); continue }
    if (a.startsWith('--full=')) { opts.full = a.slice(7); continue }
    if (a === '--full') { opts.full = valueOf(i++, '--full'); continue }
    if (a.startsWith('--spec=')) { opts.spec = a.slice(7); continue }
    if (a === '--spec') { opts.spec = valueOf(i++, '--spec'); continue }
    if (a.startsWith('--out=')) { opts.out = a.slice(6); continue }
    if (a === '--out') { opts.out = valueOf(i++, '--out'); continue }
    if (a.startsWith('--paint=')) { opts.paint = a.slice(8); continue }
    if (a === '--paint') { opts.paint = valueOf(i++, '--paint'); continue }
    if (a.startsWith('--viewport=')) { opts.viewport = a.slice(11); continue }
    if (a === '--viewport') { opts.viewport = valueOf(i++, '--viewport'); continue }
    if (a.startsWith('-')) throw new Error(`Unknown option "${a}". Run with --help for usage.`)
    positionals.push(a)
  }

  if (opts.help) return opts
  if (positionals.length > 0) {
    throw new Error(`Unexpected positional argument(s): ${positionals.join(', ')}. Use --gate1, --full, or --check-driver.`)
  }
  if (opts.night === true && opts.dayOnly) {
    throw new Error('Cannot combine --night and --day-only.')
  }
  if (opts.gate1 && opts.full) {
    throw new Error('Choose either --gate1 or --full, not both.')
  }
  if (opts.gate1) {
    if (opts.skipGpu) {
      throw new Error('--skip-gpu cannot be combined with --gate1 (Gate 1 is a WebGPU visual gate; use --dry-run to inspect the plan).')
    }
    if (opts.checkDriver) {
      throw new Error('--check-driver cannot be combined with --gate1 (bare exterior masters have no cabin; use --full or --check-driver alone).')
    }
    opts.mode = 'gate1'
    opts.paint = opts.paint ?? 'mirror'
    opts.night = false
    if (!VALID_PAINTS.includes(opts.paint)) {
      throw new Error(`Invalid --paint "${opts.paint}". Expected one of: ${VALID_PAINTS.join(', ')}.`)
    }
    if (!opts.out && !opts.dryRun) {
      throw new Error('--gate1 requires --out <dir> (or pass --dry-run to inspect the plan without writing frames).')
    }
  } else if (opts.full) {
    opts.mode = 'full'
    opts.paint = opts.paint ?? 'authored'
    opts.night = !opts.dayOnly
    if (!VALID_PAINTS.includes(opts.paint)) {
      throw new Error(`Invalid --paint "${opts.paint}". Expected one of: ${VALID_PAINTS.join(', ')}.`)
    }
    if (!opts.spec) throw new Error('--full requires --spec <rig.json>.')
    if (!opts.out && !opts.dryRun && !opts.checkDriver) {
      throw new Error('--full requires --out <dir> (or pass --dry-run / --check-driver).')
    }
  } else if (opts.checkDriver) {
    opts.mode = 'check-driver'
    opts.night = false
    if (!opts.checkDriverTarget) throw new Error('--check-driver requires a <glb-or-pkg> path (or combine with --full <path>).')
    if (!opts.spec) throw new Error('--check-driver requires --spec <rig.json>.')
  } else {
    throw new Error('Specify a mode: --gate1 <exterior.glb>, --full <pkg-or-glb>, or --check-driver <glb-or-pkg>.')
  }

  const vpParts = String(opts.viewport).split(',').map(Number)
  if (vpParts.length !== 2 || vpParts.some((n) => !Number.isInteger(n) || n < 320 || n > 3840)) {
    throw new Error(`Invalid --viewport "${opts.viewport}". Expected W,H integers in 320..3840 (e.g. 1280,720).`)
  }
  return opts
}

/** Single source of truth for whether a parsed CLI invocation executes WebGPU browser capture. */
export function needsGpu(opts: Pick<SfVerifyOptions, 'mode' | 'dryRun' | 'skipGpu' | 'checkDriver'> | null): boolean {
  if (!opts || opts.dryRun) return false
  if (opts.mode === 'gate1') return true
  if (opts.mode === 'full') return !opts.skipGpu && !opts.checkDriver
  return false
}

export function shouldRouteThroughHeavyQueue(opts: SfVerifyOptions, env = process.env): boolean {
  if (!needsGpu(opts) || opts.noQueue) return false
  if (env.ENGINE_TURN || env.VW_WORKBENCH_STATE || env.VW_IN_HEAVY_QUEUE === '1') return false
  return true
}

const PATH_FLAGS = new Set(['--gate1', '--full', '--spec', '--out'])

/** Resolves all CLI file/directory paths relative to `cwd` before forwarding to `heavy.mjs` (which runs in REPO_ROOT). */
export function buildHeavyForwardArgs(rawArgv: string[], mode: SfVerifyOptions['mode'], cwd = process.cwd()) {
  const resolved: string[] = []
  for (let i = 0; i < rawArgv.length; i++) {
    const a = rawArgv[i]
    if (a === '--no-queue') continue
    if (PATH_FLAGS.has(a) && rawArgv[i + 1] !== undefined) {
      resolved.push(a, resolve(cwd, rawArgv[++i]))
      continue
    }
    if (a === '--check-driver' && rawArgv[i + 1] !== undefined && !rawArgv[i + 1].startsWith('--')) {
      resolved.push(a, resolve(cwd, rawArgv[++i]))
      continue
    }
    const eqIdx = a.indexOf('=')
    if (eqIdx > 0 && PATH_FLAGS.has(a.slice(0, eqIdx))) {
      resolved.push(`${a.slice(0, eqIdx)}=${resolve(cwd, a.slice(eqIdx + 1))}`)
      continue
    }
    resolved.push(a)
  }
  return [
    HEAVY_SCRIPT,
    'gpu',
    '--label', `sf-verify-${mode}`,
    '--',
    process.execPath,
    fileURLToPath(import.meta.url),
    ...resolved,
    '--no-queue',
  ]
}

function forwardToHeavyQueue(rawArgv: string[], mode: SfVerifyOptions['mode']) {
  const args = buildHeavyForwardArgs(rawArgv, mode, process.cwd())
  const res = spawnSync(process.execPath, args, {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    env: { ...process.env, VW_IN_HEAVY_QUEUE: '1' },
  })
  return res.status ?? 1
}

// ── Mode Runners ──────────────────────────────────────────────────────────────

async function inspectGlbGeometry(glbBytes: NonSharedBuffer, name: string, tierKind: SculptedTierKind = 'hero'): Promise<GlbGeometry> {
  const info = inspectSculptedGlbFile(name, glbBytes)
  const manifest = getSculptedCarManifest(name) ?? defaultSculptedCarManifest(name, 1)
  const ab = glbBytes.buffer.slice(glbBytes.byteOffset, glbBytes.byteOffset + glbBytes.byteLength)
  const decoded = await decodeSculptedGlb(ab, {
    materials: manifest.materials,
    rig: manifest.rig,
    display: manifest.display,
    tierKind,
    strictRig: false,
    expectedWheelbaseMeters: undefined,
  })
  const f32 = new Float32Array(decoded.geo)
  const lo = [Infinity, Infinity, Infinity]
  const hi = [-Infinity, -Infinity, -Infinity]
  const strideF32 = SCULPTED_VERTEX_STRIDE / 4
  for (let i = 0; i < decoded.info.vertices; i++) {
    const o = i * strideF32
    for (let d = 0; d < 3; d++) {
      const v = f32[o + d]
      if (v < lo[d]) lo[d] = v
      if (v > hi[d]) hi[d] = v
    }
  }
  return {
    fileSha256: info.sha256,
    bytes: glbBytes.byteLength,
    vertices: decoded.info.vertices,
    triangles: decoded.info.triangles,
    materials: decoded.info.materials,
    textures: decoded.info.textures,
    wheelbaseMeters: decoded.info.wheelbaseMeters,
    bounds: {
      min: lo.map((v) => Number(v.toFixed(4))),
      max: hi.map((v) => Number(v.toFixed(4))),
      size: hi.map((v, d) => Number((v - lo[d]).toFixed(4))),
    },
  }
}

export async function runGate1(opts: Gate1Options): Promise<Gate1Report> {
  const inputPath = resolve(opts.gate1)
  if (!existsSync(inputPath) || !statSync(inputPath).isFile()) {
    throw new Error(`Gate 1 input GLB not found: ${inputPath}`)
  }
  const rawBytes = readFileSync(inputPath)
  const inputSha256 = sha256Buffer(rawBytes)
  const baseName = basename(inputPath, extname(inputPath)).replace(/[^a-z0-9_-]/gi, '_') || 'gate1_car'
  const geom = await inspectGlbGeometry(rawBytes, baseName, 'coarse')
  const patched = patchGlbPaintCoat(rawBytes, opts.paint)
  const plan = buildGate1Plan(geom.bounds, { paint: opts.paint })

  const baseReport: Gate1Report = {
    mode: 'gate1',
    dryRun: opts.dryRun,
    ok: true,
    paint: opts.paint,
    input: { path: inputPath, bytes: rawBytes.byteLength, sha256: inputSha256 },
    staged: {
      sha256: patched.sha256,
      bytes: patched.bytes.byteLength,
      patchedMaterials: patched.patchedMaterials,
    },
    geometry: geom,
    plan,
    renderProbe: null,
    frames: [],
    sessionErrors: null,
    findings: [],
    warnings: [],
    git: gitStamp(REPO_ROOT),
    timestamp: new Date().toISOString(),
  }

  if (!needsGpu(opts)) {
    if (opts.out) writeJsonAtomic(join(resolve(opts.out), 'gate1-report.json'), baseReport)
    return baseReport
  }

  const outDir = resolve(opts.out!) // (Only a dry run goes without `--out`, and it has returned.)
  mkdirSync(outDir, { recursive: true })
  const stageName = `sfv_g1_${baseName}`.slice(0, 48)
  const { frames, sessionErrors, renderProbe } = await captureShotsInRepoRenderer({
    stagedGlbBytes: patched.bytes,
    stagedGlbSha256: patched.sha256,
    stageName,
    bounds: geom.bounds,
    fit: 1,
    shots: plan.shots,
    outDir,
    viewport: opts.viewport,
  })

  const findings: Finding[] = []
  const warnings: ProbeWarning[] = []
  if (frames.length !== plan.shots.length) {
    findings.push({ code: 'MISSING_FRAME', message: `Captured ${frames.length}/${plan.shots.length} Gate 1 frames.` })
  }
  if (!renderProbe || renderProbe.environment !== 'city') {
    findings.push({
      code: 'CITY_ENV_NOT_ACTIVE',
      renderProbe,
      message: `Expected SF street environment "city" during capture, got ${JSON.stringify(renderProbe?.environment ?? null)}.`,
    })
  }
  if (!renderProbe?.sculpted?.hiReady || !(renderProbe?.sculpted?.draws > 0) || !(renderProbe?.sculpted?.triangles > 0)) {
    findings.push({
      code: 'SCULPTED_RENDER_NOT_READY',
      renderProbe,
      message: `Sculpted WebGPU renderer did not draw a frame (sculpted=${JSON.stringify(renderProbe?.sculpted ?? null)}).`,
    })
  }
  if (!renderProbe?.envProbe?.warmed || !(renderProbe?.envProbe?.faceUpdates > 0)) {
    warnings.push({
      code: 'ENV_PROBE_UNWARMED_ON_WORKBENCH',
      envProbe: renderProbe?.envProbe ?? null,
      message:
        'SF street cubemap envProbe reported warmed=false / faceUpdates=0 on standalone sculptedView ' +
        '(upstream stage-boot.ts / frame-overlays.ts do not yet anchor envProbe to standalone sculptedView; reflections use sky LUT).',
    })
  }
  if (!sessionErrors.ok) {
    for (const msg of sessionErrors.failures) findings.push({ code: 'WEBGPU_OR_CONSOLE_ERROR', message: msg })
  }

  const report: Gate1Report = {
    ...baseReport,
    ok: findings.length === 0,
    renderProbe,
    frames,
    sessionErrors,
    findings,
    warnings,
  }
  writeJsonAtomic(join(outDir, 'gate1-report.json'), report)
  return report
}

export async function runFullVerify(opts: FullOptions): Promise<FullReport> {
  const target = opts.mode === 'check-driver' ? opts.checkDriverTarget : opts.full
  const pkg = resolveFullPackage(target!) // (Each mode is refused without its path.)
  const specPath = resolve(opts.spec)
  if (!existsSync(specPath) || !statSync(specPath).isFile()) {
    throw new Error(`Rig spec JSON not found: ${specPath}`)
  }
  const specBytes = readFileSync(specPath)
  const specSha256 = sha256Buffer(specBytes)
  const rawSpec: RigSpecInput = JSON.parse(specBytes.toString('utf8'))

  const hiBytes = readFileSync(pkg.hiPath)
  const hiSha256 = sha256Buffer(hiBytes)
  const geom = await inspectGlbGeometry(hiBytes, pkg.id, 'hero')

  let vlodInfo: VlodInfo | null = null
  if (pkg.basePath) {
    const vlodBytes = readFileSync(pkg.basePath)
    vlodInfo = inspectVlodFile(basename(pkg.basePath), vlodBytes)
  }

  const driverFit = runDriverFitCheck(hiBytes, rawSpec)
  const normalizedSpec = validateRigSpec(rawSpec).normalized
  const plan = buildFullPlan(geom.bounds, normalizedSpec, { night: opts.night })
  const gpuRequested = needsGpu(opts)

  const findings: Finding[] = [...driverFit.failures]
  const warnings: ProbeWarning[] = []
  let frames: CapturedFrame[] = []
  let sessionErrors: SessionErrors | null = null
  let renderProbe: RenderProbe | null = null

  if (gpuRequested) {
    const outDir = resolve(opts.out!) // (Only a run without the GPU goes without `--out`.)
    mkdirSync(outDir, { recursive: true })
    const patched = patchGlbPaintCoat(hiBytes, opts.paint ?? 'authored')
    const captureRes = await captureShotsInRepoRenderer({
      stagedGlbBytes: patched.bytes,
      stagedGlbSha256: patched.sha256,
      baseVlodPath: pkg.basePath,
      understructurePath: pkg.understructurePath,
      stageName: pkg.id,
      bounds: geom.bounds,
      spec: normalizedSpec,
      fit: normalizedSpec?.fit ?? 1,
      shots: plan.shots,
      outDir,
      viewport: opts.viewport,
    })
    frames = captureRes.frames
    sessionErrors = captureRes.sessionErrors
    renderProbe = captureRes.renderProbe
    if (frames.length !== plan.shots.length) {
      findings.push({ code: 'MISSING_FRAME', message: `Captured ${frames.length}/${plan.shots.length} SF verification frames.` })
    }
    if (!renderProbe || renderProbe.environment !== 'city') {
      findings.push({
        code: 'CITY_ENV_NOT_ACTIVE',
        renderProbe,
        message: `Expected SF street environment "city" during capture, got ${JSON.stringify(renderProbe?.environment ?? null)}.`,
      })
    }
    if (!renderProbe?.sculpted?.hiReady || !(renderProbe?.sculpted?.draws > 0) || !(renderProbe?.sculpted?.triangles > 0)) {
      findings.push({
        code: 'SCULPTED_RENDER_NOT_READY',
        renderProbe,
        message: `Sculpted WebGPU renderer did not draw a frame (sculpted=${JSON.stringify(renderProbe?.sculpted ?? null)}).`,
      })
    }
    if (!renderProbe?.envProbe?.warmed || !(renderProbe?.envProbe?.faceUpdates > 0)) {
      warnings.push({
        code: 'ENV_PROBE_UNWARMED_ON_WORKBENCH',
        envProbe: renderProbe?.envProbe ?? null,
        message:
          'SF street cubemap envProbe reported warmed=false / faceUpdates=0 on standalone sculptedView ' +
          '(upstream stage-boot.ts / frame-overlays.ts do not yet anchor envProbe to standalone sculptedView; reflections use sky LUT).',
      })
    }
    if (!sessionErrors.ok) {
      for (const msg of sessionErrors.failures) findings.push({ code: 'WEBGPU_OR_CONSOLE_ERROR', message: msg })
    }
  }

  const report: FullReport = {
    mode: opts.mode,
    dryRun: opts.dryRun,
    gpuExecuted: gpuRequested,
    ok: findings.length === 0,
    inputs: {
      hi: { path: pkg.hiPath, bytes: hiBytes.byteLength, sha256: hiSha256 },
      baseVlod: pkg.basePath ? { path: pkg.basePath, sha256: vlodInfo?.sha256 ?? null, tiers: vlodInfo?.tiers ?? [] } : null,
      understructure: pkg.understructurePath ? { path: pkg.understructurePath, sha256: sha256File(pkg.understructurePath) } : null,
      spec: { path: specPath, sha256: specSha256 },
    },
    geometry: geom,
    driverFit,
    plan,
    renderProbe,
    frames,
    sessionErrors,
    findings,
    warnings,
    git: gitStamp(REPO_ROOT),
    timestamp: new Date().toISOString(),
  }

  if (opts.out) {
    writeJsonAtomic(join(resolve(opts.out), 'sf-verify-report.json'), report)
  }
  return report
}

// ── Main Entrypoint ───────────────────────────────────────────────────────────

async function main() {
  const rawArgv = process.argv.slice(2)
  let opts: SfVerifyOptions
  try {
    opts = parseSfVerifyArgs(rawArgv)
  } catch (err) {
    console.error(`sf-verify error: ${(err as Error).message}`)
    process.exitCode = 2
    return
  }
  if (opts.help) {
    console.log(formatUsage())
    return
  }
  if (shouldRouteThroughHeavyQueue(opts)) {
    process.exitCode = forwardToHeavyQueue(rawArgv, opts.mode)
    return
  }

  const report = opts.mode === 'gate1'
    ? await runGate1(opts as Gate1Options) // `parseSfVerifyArgs` refuses either mode without what it needs.
    : await runFullVerify(opts as FullOptions)

  console.log(JSON.stringify({
    mode: report.mode,
    ok: report.ok,
    dryRun: report.dryRun,
    frames: report.frames?.length ?? 0,
    findings: report.findings?.length ?? 0,
    ...(report.renderProbe ? { renderProbe: report.renderProbe } : {}),
    ...(report.warnings?.length ? { warnings: report.warnings.length } : {}),
    ...(report.driverFit ? { driverFitOk: report.driverFit.ok, driverSource: report.driverFit.source, matchedTriangles: report.driverFit.matchedTriangles, metricsMm: report.driverFit.metricsMm } : {}),
    ...(opts.out ? { reportPath: join(resolve(opts.out), report.mode === 'gate1' ? 'gate1-report.json' : 'sf-verify-report.json') } : {}),
  }, null, 2))

  if (!report.ok) {
    for (const f of report.findings ?? []) {
      console.error(`FAIL [${f.code}]: ${f.message}`)
    }
    process.exitCode = 1
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`sf-verify error: ${err instanceof Error ? err.message : String(err)}`)
    process.exitCode = 2
  })
}
