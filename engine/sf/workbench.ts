#!/usr/bin/env node
// Warm Asset Workbench CLI daemon & client (#584, #630):
// Keeps one headless WebGPU Chrome `?stage=workbench` session + Studio Bridge + `serve.mjs` warm
// using worktree-scoped state/assets (`<worktree>/.voxelwright/workbench/`), with:
//   - Rich Pixel-to-Cause single-pixel & box shader inspector (`pick`)
//   - Live hot-swappable shader uniform knobs (`knobs`) & fast cropped sweeps (`sweep`)
//   - Targeted crops (`--crop`) & automatic 3-panel before|after|4x-diff PNGs (`--baseline`)
//   - One bulletproof CLI entry (`run` / `check`) with auto-start, auto-reload, and loud error checks.
import { spawn, spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, extname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ConsoleError, DiagnosticsReport, HttpFailure } from '../studio/game-hub.ts'
import type { EnvProbeStats } from '../page/env-probe.ts'
import type { AssetBoxPickResult, AssetPickResult } from '../page/workbench.ts'
import type { WorkbenchKnobs } from '../page/workbench-knobs.ts'
import type { StudioLightingPatch } from '../page/workbench-lights.ts'
import { strobeMask, strobePhase, type ShotCamera, type StrobePhase } from '../page/workbench-camera.ts'
import { capturePinProblems } from './capture-pins.ts'
import { readPng, writePng } from './detail.ts'
import { inspectSculptedGlbFile, inspectVlodFile } from './vlod-read.ts'
import type { Bytes, CoarseRuns, Picture, Vec3 } from './shapes.ts'
import {
  DEFAULT_HERO_GLB,
  WORKBENCH_SUITES,
  resolveShotRoiCrops,
  resolveWorkbenchShot,
  resolveWorkbenchSuite,
  type ResolvedSuite,
  type ShotSpec,
} from './workbench-suites.ts'
import { HERO_VEHICLES, heroBakeOptions, heroVehicle } from './hero-vehicles.ts'
import { amberGate, amberOver } from './lamp-look.ts'

const here = dirname(fileURLToPath(import.meta.url))

type Rect = { x: number; y: number; w: number; h: number }
export interface GitStamp { sha: string | null; dirty: boolean | null }

// ── What the page answers ──
// The page is this checkout's own (`game_ext_workbench_*` in page/studio/workbench-ext.ts, the ops in
// page/studio/agent-bridge.ts). Its answers come through the Studio bridge as JSON and are taken for these shapes.

/** The staged asset, as the page's workbench says it (page/workbench.ts `status`). A sculpted car may say no paints. */
export interface StagedAsset {
  type?: string
  id?: string
  /** Which of `variants` it wears. */
  variant?: number
  variants?: readonly string[]
  renderer?: string
  heroMesh?: unknown
  [more: string]: unknown
}
interface StageStatus {
  environment?: string
  debugView?: string
  lighting?: { preset?: string }
  asset?: StagedAsset | null
  /** After `stage_shot` only. */
  staged?: { envChanged: boolean; skippedPristine: boolean; seatSettled: boolean | null; seatEyeDelta: number | null }
  [more: string]: unknown
}
/** What each of the page's workbench tools answers. */
interface ToolAnswers {
  game_ext_workbench_status: StageStatus | null
  game_ext_workbench_load: StageStatus | null
  game_ext_workbench_env: StageStatus | null
  game_ext_workbench_lighting: StageStatus | null
  game_ext_workbench_camera: StageStatus | null
  game_ext_workbench_stage_shot: StageStatus | null
  game_ext_workbench_debug_view: { debugView: string } | null
  game_ext_workbench_knobs: { ok: true; action: string; knobs: WorkbenchKnobs } | null
  game_ext_workbench_pick: AssetPickResult | AssetBoxPickResult | null
  /** By the action: most say whether it was done. */
  game_ext_workbench_action: { ok?: boolean; [more: string]: unknown } | null
}
/** What each op of the bridge answers. */
interface OpAnswers {
  assert: SessionAssert | null
  /** `value` is whatever the expression gave, as JSON. */
  eval: { value?: unknown } | null
  frame: { mode: string; width: number; height: number; imageBase64?: string }
  waitFor: unknown
}
/** The answer of the bridge's `assert`, as much as is read of it. */
export interface SessionAssert {
  passed?: boolean
  failures?: string[]
  /** Left out for a live tab, whose errors nobody counts. */
  diagnostics?: DiagnosticsReport | null
  status?: { gpuFaults?: unknown[]; anomalies?: { criticalCount?: number } }
}
/** The camera a frame was taken with and the screen it was taken on (`engine.shotCamera()`). */
interface FrameCamera extends Required<ShotCamera> { driveFov: number; lampPhases: number | null; viewport: number[]; dpr: number; canvas: number[] }

// ── The daemon ──

/** The display a sculpted car was put on with (`setSculptedDisplay`). */
interface SculptedDisplay {
  on: boolean
  name: string
  base: string
  baseSha256: string
  hi: string
  hiSha256: string
  understructure?: string
  understructureSha256?: string
  fit?: number
  reload: boolean
}
/** The daemon's private state file, which `cmdServe` writes. `secret` lets one drive the page: it is never printed. */
export interface DaemonState {
  version: number
  pid: number
  serverPid?: number
  worktreeRoot?: string
  serverUrl: string
  studioUrl: string
  secret: string
  sessionId: string
  workbenchDir: string
  viewport?: number[]
  startedAt?: string
  lastReloadAt?: number
  /** A daemon from before these two were recorded counts as stale. */
  daemonSourceMtime?: number
  startedMs?: number
  /** What was loaded last, for a reload to put back. */
  lastLoad?: { file: string; type?: string; id?: string; variant?: string | number; provenanceUrl?: string; sculpted?: SculptedDisplay }
  /** Where a daemon started from here writes its log. */
  logPath?: string
}
interface StartingMarker { pid: number; startedMs: number }

// ── What the commands are asked ──
// Each command takes its options from another command, or from a step of a `batch` file, and what those leave out from
// the command line. A batch file is somebody's JSON: a step is taken for its command's options as it is.

interface CommandOptions { st?: DaemonState; /** Prints nothing. */ quiet?: boolean }
interface LoadOptions extends CommandOptions {
  file?: string
  url?: string
  id?: string
  type?: string
  variant?: string | number
  provenanceUrl?: string
  hotSwap?: boolean
  sculpted?: boolean
  hi?: string
  understructure?: string
  core?: string
  /** Refused: these packs were retired. */
  husk?: unknown
}
interface ReloadOptions { wait?: boolean; restore?: boolean; timeoutMs?: number; quiet?: boolean }
interface ShotOptions extends CommandOptions, ShotSpec {
  out?: string
  name?: string
  shotName?: string
  /** The hero the shot is of, for its crops. */
  assetId?: string
  rigYawDeg?: number
  crashMode?: string
  lamps?: string | number[]
  /** `left,right` in radians. */
  doors?: string | number[]
  crops?: boolean
  cropsDir?: string
  deferContactSheet?: boolean
  returnRoiTiles?: boolean
  baseline?: string
}
interface PickOptions extends CommandOptions { box?: string | number[]; grid?: number; u?: number; v?: number }
type KnobPatch = Record<string, unknown>
interface KnobOptions extends CommandOptions { reset?: boolean; get?: boolean; patch?: KnobPatch; raw?: string | KnobPatch }
interface SweepOptions { knob?: string; values?: string | (string | number)[]; shot?: string; out?: string; crop?: string }
interface StateOptions extends CommandOptions { action?: string; params?: Record<string, unknown> }
interface MaskOptions {
  rebake?: boolean
  swap?: boolean
  maskDir?: string
  view?: string
  /** `rect`, `circle`, `polygon` or `flood`. */
  op?: string
  cls?: string | number
  rect?: number[]
  circle?: number[]
  polygon?: number[][]
  points?: number[][]
  seed?: number[]
  start?: number[]
}
interface LightOptions extends CommandOptions {
  preset?: string
  rigYawDeg?: number
  sunAzimuthDeg?: number
  sunElevationDeg?: number
  floorGloss?: number
  darkBackdrop?: number
  overcast?: number
  fog?: number
  hour?: number
}
interface EnvOptions extends CommandOptions { environment?: string }
/** A step of a batch file: which command, and its options. */
type BatchStep =
  | { op: 'reload' } & ReloadOptions
  | { op: 'bake' }
  | { op: 'load' } & LoadOptions
  | { op: 'shot' } & ShotOptions
  | { op: 'pick' } & PickOptions
  | { op: 'knobs'; reset?: boolean; get?: boolean; patch?: KnobPatch; [knob: string]: unknown }
  | { op: 'state' | 'action' } & StateOptions
  | { op: 'mask' } & MaskOptions
  | { op: 'debug'; mode?: string }
  | { op: 'camera'; preset?: string; at?: number[]; look?: number[]; lookAt?: number[]; fov?: number }
  | { op: 'lighting' | 'light' } & StudioLightingPatch
  | { op: 'env'; environment?: string }

// ── What a run writes ──

export interface ImageLuma { min: number; max: number; mean: number; pctAbove5: number }
/** A picture on a contact sheet, under its label. */
export interface SheetTile { label: string; img: Picture }
/** A crop of a shot, as it was written. */
export interface RoiTile extends SheetTile { roi: string; shot: string; rect: Rect; scale: number; size: number[]; path: string }
/** How a shot differs from its baseline. */
interface ShotDiff { baseline: string; mae: number; rmse: number; changedPixels: number; changedPct: number; changedBbox: number[] | null; diffPath: string | null }
/** What a shot's record in `manifest.json` says of how it was taken. */
export interface ShotInfo {
  ok: true
  out: string
  /** The debug view, `color` for none. */
  mode: string
  crashMode: string
  strobe: { phase: StrobePhase; mask: number }
  preset?: string
  variant?: string | number
  paint?: number[]
  camera: FrameCamera | null
  seatSettled?: boolean
  seatEyeDelta?: number
  /** Only when the car was struck. */
  crash?: { impacts?: number; [more: string]: unknown }
  size: number[]
  luma: ImageLuma
  crop?: Rect
  /** Each crop's picture, by its name. */
  crops?: Record<string, string>
  contactSheet?: string
  diff?: ShotDiff
  envProbe?: EnvProbeStats
  /** How long it took, from staging to the last reading. */
  ms: number
  /** For the run that asked, and not written. */
  _roiTiles?: RoiTile[]
  _stagedAsset?: StagedAsset | null
}
interface SessionHealth { ok: true; consoleErrors: number; pageErrors: number; httpErrors: number; gpuFaults: number; criticalAnomalies: number }
/** A shot of a run in its manifest. (`heroMesh` is read for the run's own, and no shot has one.) */
export interface RunShot extends Omit<ShotInfo, '_roiTiles' | '_stagedAsset'> { name: string; health: SessionHealth; renderer?: string; heroMesh?: unknown }
/** A run's `manifest.json`. */
export interface RunManifest {
  ok: boolean
  git: GitStamp
  suite: string
  assetId: string
  assetPath: string
  outDir: string
  autoStarted: boolean
  autoReloaded: boolean
  baked: false
  renderer?: string
  heroMesh: unknown
  shotCount: number
  crops?: Record<string, string>
  contactSheet?: string | null
  refCompare?: string
  refComparePairs?: number
  scorecard?: ScorecardInfo
  totalMs: number
  shots: RunShot[]
}
/** The output gates' scorecard: how many gates gave each status, and where it was written. */
interface ScorecardInfo { counts: Record<string, number>; exit: number; json: string; text: string }
/** Where a shot of a run stands beside its reference photograph. */
interface RefCompare { path: string | null; width?: number; height?: number; pairs: { name: string; ref: string; rendered: string }[] }

/**
 * The commit a workbench run was made from and whether its tree had changes (`git status --porcelain`), read in this
 * checkout (never the caller's cwd), so a manifest says what made its frames. `sha` null outside a git checkout.
 */
export function gitStamp(cwd = here): GitStamp {
  const git = (...args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8' })
  const head = git('rev-parse', 'HEAD')
  if (head.status !== 0) return { sha: null, dirty: null }
  const status = git('status', '--porcelain')
  return { sha: head.stdout.trim(), dirty: status.status === 0 ? status.stdout.trim().length > 0 : null }
}
export const ENGINE_ROOT = resolve(here, '..')
export const WORKTREE_ROOT = resolve(ENGINE_ROOT, '..')
export const WORKBENCH_ROOT = join(WORKTREE_ROOT, '.voxelwright', 'workbench')
export const DEFAULT_STATE = join(WORKBENCH_ROOT, 'daemon.json')
export const DEFAULT_LOG = join(WORKBENCH_ROOT, 'daemon.log')
export const DEFAULT_ASSETS_DIR = join(WORKBENCH_ROOT, 'assets')
export const DEFAULT_RENDERS_DIR = join(WORKBENCH_ROOT, 'renders')
/** The Richter K3 (`suv`) bake pose (#696); every hero's own is its sf/hero-vehicles.ts entry's `pose`. */
/** The pose a source that is no hero is baked and oracled in: the Richter K3's. */
export const DEFAULT_HERO_POSE = HERO_VEHICLES.suv.pose
/** Under ~/.cache, not /tmp: /tmp is a 16 GB tmpfs that heavy jobs filled (#584). */

const BOOL_FLAGS = new Set([
  'detached',
  'offline',
  'keep',
  'swap',
  'no-cache',
  'no-provenance',
  'unlocked',
  'help',
  'wait',
  'restore',
  'reset',
  'get',
  'bake',
  'bake-hero',
  'hero-only',
  'crops',
  'no-reload',
  'static',
  'primary-only',
  'allow-blank',
  'sculpted',
])

export function parseWorkbenchArgs(argv = process.argv.slice(2)) {
  const args = [...argv]
  // (`undefined as T`: T is `undefined` in a call that gives no fallback.)
  const flag = <T extends string | undefined = undefined>(name: string, fallback: T = undefined as T): string | T => {
    const eq = args.find((a) => a.startsWith(`--${name}=`))
    if (eq) return eq.slice(name.length + 3)
    const i = args.indexOf(`--${name}`)
    return i >= 0 && args[i + 1] !== undefined && !args[i + 1].startsWith('--') ? args[i + 1] : fallback
  }
  const hasFlag = (name: string) => args.includes(`--${name}`)
  // VW_WORKBENCH_STATE: the heavy queue (engine/heavy.mjs) gives every job a state file of its own, so a job never
  // reuses a daemon another job or lane started, from other code.
  const statePath = resolve(flag('state', process.env.VW_WORKBENCH_STATE || DEFAULT_STATE))
  const positionals: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a.startsWith('--')) {
      if (!a.includes('=') && args[i + 1] !== undefined && !args[i + 1].startsWith('--') && !BOOL_FLAGS.has(a.slice(2))) i++
      continue
    }
    positionals.push(a)
  }
  return { args, cmd: positionals[0], positionals, flag, hasFlag, statePath }
}

export function formatUsage() {
  return [
    'Usage: node engine/sf/workbench.ts <command> [args]',
    '  run <suite|spec.json> [--out <dir>] [--shots s1,s2] [--glb <glb>] [--baseline <dir>] [--crop u0,v0,u1,v1|px:x,y,w,h] [--crops] [--refs <dir>] [--knobs <json|@file>] [--no-reload] [--allow-blank] [--oracle <dir>|--no-oracle] [--no-gates] [--strict] [--keep]  (an <id>-all suite ends with the diff oracle and the gates\' scorecard; it fails the run only on a blocking gate, `--strict` on any)',
    '  check [--static] [--no-reload] [--state <file>]',
    '  serve [--port 0] [--workbench-dir <dir>] [--viewport 1280,720] [--quality high] [--idle 1800] [--detached] [--state <file>] [--log <file>]',
    '  reload [--wait] [--restore] [--timeout <ms>] [--state <file>]',
    '  load <fileOrUrl> [--id <id>] [--type vehicle|piece] [--variant <v>] [--core <car-core.json>] [--hi <car_hi.glb>] [--understructure <under.glb>]',
    '  shot <out.png> [--preset <name>] [--debug beauty|role|material|atlas|normal|deform] [--light <preset>] [--rig-yaw <deg>] [--env podium|city] [--hour <h>] [--scenario <name>] [--variant <v>] [--crop u0,v0,u1,v1|px:x,y,w,h] [--crops] [--baseline <dir|png>] [--probe-size 64|128|256] [--crash-mode field] [--strobe off|red|blue|both] [--paint r,g,b] [--lamps head,brake] [--doors leftRad,rightRad] [--allow-blank]',
    '  knobs [<json|@file>|--reset|--get]',
    '  sweep --knob <name> --values v1,v2,v3 --shot <shotName> [--crop u0,v0,u1,v1|px:x,y,w,h] --out <dir>',
    '  light <preset|json> [--rig-yaw <deg>] [--sun-az <deg>] [--sun-el <deg>] [--gloss <0..1>] [--void <0..1>] [--overcast <0..1>]',
    '  env <podium|city>',
    '  pick [u] [v] | pick --box u0,v0,u1,v1 [--grid 5]',
    '  state <action> [jsonParams]',
    '  mask <maskDir> <view> <op> --class <cls> [--rect x,y,w,h] [--circle cx,cy,r] [--points x,y;...] [--start x,y]',
    '  inspect <car.json> [--atlas-out <dir>] [--bg r,g,b]',
    '  batch <spec.json>',
    '  stop [--state <file>]',
  ].join('\n')
}

export function buildReloadUrl(currentHref: string, st: Pick<DaemonState, 'serverUrl' | 'studioUrl' | 'secret' | 'sessionId'>, nonce = Date.now()) {
  const fallback = `${st.serverUrl}/city?seat=1&scale=1&studio=1&headless=1&fly=0&stage=workbench&people=0&fire=0&hour=12.5`
  let url: URL
  try {
    url = typeof currentHref === 'string' && /^https?:\/\//.test(currentHref) ? new URL(currentHref) : new URL(fallback)
  } catch {
    url = new URL(fallback)
  }
  url.searchParams.set('studio', '1')
  url.searchParams.set('headless', '1')
  url.searchParams.set('stage', 'workbench')
  url.searchParams.set('_r', String(nonce))
  url.hash = new URLSearchParams({
    studio: st.studioUrl,
    secret: st.secret,
    session: st.sessionId,
  }).toString()
  return url.toString()
}

/** Parses `--crop u0,v0,u1,v1` (normalized 0..1) or `--crop px:x,y,w,h` into an integer pixel rectangle. */
export function parseCropRect(spec: string | null | undefined, width: number, height: number): Rect | null {
  if (!spec) return null
  const raw = String(spec).trim()
  if (!raw) return null
  if (raw.startsWith('px:')) {
    const parts = raw.slice(3).split(',').map(Number)
    if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
      throw new Error(`Invalid pixel crop "${spec}". Expected px:x,y,w,h`)
    }
    const x = Math.max(0, Math.min(width - 1, Math.floor(parts[0])))
    const y = Math.max(0, Math.min(height - 1, Math.floor(parts[1])))
    const w = Math.max(1, Math.min(width - x, Math.round(parts[2])))
    const h = Math.max(1, Math.min(height - y, Math.round(parts[3])))
    return { x, y, w, h }
  }
  const parts = raw.split(',').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
    throw new Error(`Invalid normalized crop "${spec}". Expected u0,v0,u1,v1 (0..1) or px:x,y,w,h`)
  }
  const u0 = Math.max(0, Math.min(1, Math.min(parts[0], parts[2])))
  const v0 = Math.max(0, Math.min(1, Math.min(parts[1], parts[3])))
  const u1 = Math.max(0, Math.min(1, Math.max(parts[0], parts[2])))
  const v1 = Math.max(0, Math.min(1, Math.max(parts[1], parts[3])))
  const x = Math.max(0, Math.min(width - 1, Math.floor(u0 * width)))
  const y = Math.max(0, Math.min(height - 1, Math.floor(v0 * height)))
  const x1 = Math.max(x + 1, Math.min(width, Math.ceil(u1 * width)))
  const y1 = Math.max(y + 1, Math.min(height, Math.ceil(v1 * height)))
  return { x, y, w: x1 - x, h: y1 - y }
}

/** Extracts an RGBA sub-rectangle from a decoded PNG `{ width, height, data }`. */
export function cropRgbaImage(img: Picture, rect: Rect | null): Picture {
  if (!rect) return img
  const { x, y, w, h } = rect
  const out = new Uint8Array(w * h * 4)
  for (let row = 0; row < h; row++) {
    const srcOff = ((y + row) * img.width + x) * 4
    out.set(img.data.subarray(srcOff, srcOff + w * 4), row * w * 4)
  }
  return { width: w, height: h, data: out }
}

/** Exact integer nearest-neighbor magnification (`scale >= 1`) with zero blurring/interpolation. */
export function upscaleNearestRgba(img: Picture, scale = 4): Picture {
  const s = Math.max(1, Math.round(Number(scale) || 1))
  if (s === 1) return { width: img.width, height: img.height, data: Uint8Array.from(img.data) }
  const outW = img.width * s
  const outH = img.height * s
  const out = new Uint8Array(outW * outH * 4)
  const src = img.data
  for (let y = 0; y < img.height; y++) {
    const rowOut = new Uint8Array(outW * 4)
    for (let x = 0; x < img.width; x++) {
      const si = (y * img.width + x) * 4
      const r = src[si], g = src[si + 1], b = src[si + 2], a = src[si + 3]
      const base = x * s * 4
      for (let k = 0; k < s; k++) {
        const di = base + k * 4
        rowOut[di] = r; rowOut[di + 1] = g; rowOut[di + 2] = b; rowOut[di + 3] = a
      }
    }
    for (let dy = 0; dy < s; dy++) {
      out.set(rowOut, (y * s + dy) * outW * 4)
    }
  }
  return { width: outW, height: outH, data: out }
}

/** Each letter's seven rows of five dots. */
const FONT_5X7: Readonly<Record<string, readonly string[]>> = {
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  C: ['01111', '10000', '10000', '10000', '10000', '10000', '01111'],
  D: ['11110', '10001', '10001', '10001', '10001', '10001', '11110'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  G: ['01111', '10000', '10000', '10111', '10001', '10001', '01110'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['01110', '00100', '00100', '00100', '00100', '00100', '01110'],
  J: ['00111', '00010', '00010', '00010', '10010', '10010', '01100'],
  K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  Q: ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  W: ['10001', '10001', '10001', '10101', '10101', '11011', '10001'],
  X: ['10001', '10001', '01010', '00100', '01010', '10001', '10001'],
  Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
  Z: ['11111', '00001', '00010', '00100', '01000', '10000', '11111'],
  0: ['01110', '10011', '10101', '10101', '11001', '10001', '01110'],
  1: ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  2: ['01110', '10001', '00001', '00110', '01000', '10000', '11111'],
  3: ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  4: ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  5: ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  6: ['01110', '10000', '11110', '10001', '10001', '10001', '01110'],
  7: ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  8: ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  9: ['01110', '10001', '10001', '01111', '00001', '00001', '01110'],
  '-': ['00000', '00000', '00000', '11111', '00000', '00000', '00000'],
  '_': ['00000', '00000', '00000', '00000', '00000', '00000', '11111'],
  ':': ['00000', '00100', '00100', '00000', '00100', '00100', '00000'],
  '.': ['00000', '00000', '00000', '00000', '00000', '00100', '00100'],
  '/': ['00001', '00010', '00010', '00100', '01000', '01000', '10000'],
  '(': ['00010', '00100', '01000', '01000', '01000', '00100', '00010'],
  ')': ['01000', '00100', '00010', '00010', '00010', '00100', '01000'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
}

export function drawBitmapText(buf: Uint8Array, W: number, H: number, x0: number, y0: number, text: string, color = [242, 246, 255], scale = 2) {
  const s = Math.max(1, scale | 0)
  let cx = x0
  const up = String(text ?? '').toUpperCase()
  for (let i = 0; i < up.length; i++) {
    const glyph = FONT_5X7[up[i]] ?? FONT_5X7[' ']
    for (let gy = 0; gy < 7; gy++) {
      const row = glyph[gy]
      for (let gx = 0; gx < 5; gx++) {
        if (row[gx] !== '1') continue
        for (let dy = 0; dy < s; dy++) {
          const py = y0 + gy * s + dy
          if (py < 0 || py >= H) continue
          for (let dx = 0; dx < s; dx++) {
            const px = cx + gx * s + dx
            if (px < 0 || px >= W) continue
            const o = (py * W + px) * 4
            buf[o] = color[0]; buf[o + 1] = color[1]; buf[o + 2] = color[2]; buf[o + 3] = 255
          }
        }
      }
    }
    cx += 6 * s
  }
}

/**
 * Builds a labeled, bordered RGBA contact sheet from an array of `{ label, img: { width, height, data } }` tiles
 * with zero resampling/blurring (every tile pixel is copied verbatim).
 */
export function buildContactSheetRgba(tiles: readonly SheetTile[], { cols, gap = 16, pad = 16, headerH = 28, border = 2 }: { cols?: number; gap?: number; pad?: number; headerH?: number; border?: number } = {}): Picture | null {
  if (!Array.isArray(tiles) || !tiles.length) return null
  const numCols = Math.max(1, cols ?? (tiles.length === 1 ? 1 : tiles.length <= 4 ? 2 : 3))
  const rows: SheetTile[][] = []
  for (let i = 0; i < tiles.length; i += numCols) {
    rows.push(tiles.slice(i, i + numCols))
  }
  const rowMetrics = rows.map((row) => {
    const totalW = row.reduce((sum, t) => sum + t.img.width + border * 2, 0) + gap * Math.max(0, row.length - 1)
    const maxH = row.reduce((m, t) => Math.max(m, t.img.height + headerH + border * 2), 0)
    return { totalW, maxH }
  })
  const sheetW = pad * 2 + rowMetrics.reduce((m, r) => Math.max(m, r.totalW), 0)
  const sheetH = pad * 2 + rowMetrics.reduce((s, r) => s + r.maxH, 0) + gap * Math.max(0, rows.length - 1)
  const out = new Uint8Array(sheetW * sheetH * 4)
  // Dark neutral studio slate background.
  for (let i = 0; i < sheetW * sheetH; i++) {
    const o = i * 4
    out[o] = 18; out[o + 1] = 20; out[o + 2] = 26; out[o + 3] = 255
  }

  const fillRect = (rx: number, ry: number, rw: number, rh: number, rgb: number[]) => {
    const x0 = Math.max(0, rx), y0 = Math.max(0, ry)
    const x1 = Math.min(sheetW, rx + rw), y1 = Math.min(sheetH, ry + rh)
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const o = (y * sheetW + x) * 4
        out[o] = rgb[0]; out[o + 1] = rgb[1]; out[o + 2] = rgb[2]; out[o + 3] = 255
      }
    }
  }

  let curY = pad
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r]
    let curX = pad
    for (const tile of row) {
      const boxW = tile.img.width + border * 2
      const boxH = tile.img.height + headerH + border * 2
      // Crisp 2px border frame + dark header bar.
      fillRect(curX, curY, boxW, boxH, [72, 82, 100])
      fillRect(curX + border, curY + border, tile.img.width, headerH, [28, 32, 42])
      drawBitmapText(out, sheetW, sheetH, curX + border + 8, curY + border + Math.max(2, Math.floor((headerH - 14) / 2)), tile.label, [242, 246, 255], 2)
      const imgX = curX + border
      const imgY = curY + border + headerH
      for (let y = 0; y < tile.img.height; y++) {
        const srcOff = y * tile.img.width * 4
        const dstOff = ((imgY + y) * sheetW + imgX) * 4
        out.set(tile.img.data.subarray(srcOff, srcOff + tile.img.width * 4), dstOff)
      }
      curX += boxW + gap
    }
    curY += rowMetrics[r].maxH + gap
  }
  return { width: sheetW, height: sheetH, data: out }
}

/**
 * Extracts hero `assetId`'s crops of `shotName` (its entry's `workbench.crops`), upscales each 4x with exact
 * nearest-neighbor, writes `<cropsDir>/<roi>.png`, and returns generated tile metadata + RGBA buffers.
 */
export function extractAndWriteShotRoiCrops(decodedImg: Picture, assetId: string, shotName: string, cropsDir: string): RoiTile[] {
  const rois = resolveShotRoiCrops(assetId, shotName, decodedImg.width, decodedImg.height)
  if (!rois.length) return []
  mkdirSync(cropsDir, { recursive: true })
  const tiles: RoiTile[] = []
  for (const r of rois) {
    const cropped = cropRgbaImage(decodedImg, r)
    const up = upscaleNearestRgba(cropped, r.scale)
    const outPath = join(cropsDir, `${r.roi}.png`)
    writeFileSync(outPath, writePng(up.width, up.height, up.data))
    tiles.push({
      roi: r.roi,
      shot: shotName,
      rect: { x: r.x, y: r.y, w: r.w, h: r.h },
      scale: r.scale,
      size: [up.width, up.height],
      path: outPath,
      label: `${r.roi} (${r.scale}x)`,
      img: up,
    })
  }
  return tiles
}

/** Decodes a local `.png` or `.jpg`/`.jpeg` file into `{ width, height, data }` (RGBA Uint8Array) with zero network calls. */
export function decodeImageFileRgba(filePath: string): Picture {
  const abs = resolve(filePath)
  if (!existsSync(abs)) throw new Error(`Reference image not found: ${abs}`)
  const ext = extname(abs).toLowerCase()
  if (ext === '.png') return readPng(readFileSync(abs))
  if (ext === '.jpg' || ext === '.jpeg') {
    const dj = spawnSync('djpeg', ['-rgb', abs], { maxBuffer: 64 * 1024 * 1024 })
    if (dj.status === 0 && dj.stdout && dj.stdout.length > 16) {
      const buf = dj.stdout
      let i = 0
      const nextToken = () => {
        while (i < buf.length) {
          const c = buf[i]
          if (c === 35) { while (i < buf.length && buf[i] !== 10) i++; continue } // '#' comment
          if (c <= 32) { i++; continue }
          break
        }
        const start = i
        while (i < buf.length && buf[i] > 32 && buf[i] !== 35) i++
        return buf.subarray(start, i).toString('ascii')
      }
      const magic = nextToken()
      const width = Number(nextToken())
      const height = Number(nextToken())
      const maxVal = Number(nextToken())
      if (magic === 'P6' && width > 0 && height > 0 && maxVal === 255) {
        if (i < buf.length && buf[i] <= 32) i++
        const rgbLen = width * height * 3
        if (buf.length - i >= rgbLen) {
          const data = new Uint8Array(width * height * 4)
          for (let p = 0, s = i, d = 0; p < width * height; p++, s += 3, d += 4) {
            data[d] = buf[s]; data[d + 1] = buf[s + 1]; data[d + 2] = buf[s + 2]; data[d + 3] = 255
          }
          return { width, height, data }
        }
      }
    }
    const ff = spawnSync('ffmpeg', ['-v', 'error', '-i', abs, '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', '-'], { maxBuffer: 64 * 1024 * 1024 })
    if (ff.status === 0 && ff.stdout && ff.stdout.length > 16) {
      return readPng(ff.stdout)
    }
    throw new Error(`Failed to decode JPEG reference "${abs}" (tried djpeg and ffmpeg)`)
  }
  throw new Error(`Unsupported reference image extension "${ext}" for ${abs}`)
}

/** Scales an RGBA image cleanly with bilinear filtering to fit aspect-preserved inside `boxW x boxH`. */
export function fitImageIntoBoxRgba(img: Picture, boxW: number, boxH: number, bgRgb = [16, 18, 24]): Picture {
  const out = new Uint8Array(boxW * boxH * 4)
  for (let i = 0; i < boxW * boxH; i++) {
    const o = i * 4
    out[o] = bgRgb[0]; out[o + 1] = bgRgb[1]; out[o + 2] = bgRgb[2]; out[o + 3] = 255
  }
  const scale = Math.min(boxW / Math.max(1, img.width), boxH / Math.max(1, img.height))
  const dstW = Math.max(1, Math.min(boxW, Math.round(img.width * scale)))
  const dstH = Math.max(1, Math.min(boxH, Math.round(img.height * scale)))
  const offX = Math.floor((boxW - dstW) / 2)
  const offY = Math.floor((boxH - dstH) / 2)
  const src = img.data
  const sw = img.width
  const sh = img.height
  for (let y = 0; y < dstH; y++) {
    const fy = (y + 0.5) * sh / dstH - 0.5
    const y0 = Math.max(0, Math.min(sh - 1, Math.floor(fy)))
    const y1 = Math.max(0, Math.min(sh - 1, y0 + 1))
    const ty = Math.max(0, Math.min(1, fy - y0))
    for (let x = 0; x < dstW; x++) {
      const fx = (x + 0.5) * sw / dstW - 0.5
      const x0 = Math.max(0, Math.min(sw - 1, Math.floor(fx)))
      const x1 = Math.max(0, Math.min(sw - 1, x0 + 1))
      const tx = Math.max(0, Math.min(1, fx - x0))
      const i00 = (y0 * sw + x0) * 4
      const i10 = (y0 * sw + x1) * 4
      const i01 = (y1 * sw + x0) * 4
      const i11 = (y1 * sw + x1) * 4
      const w00 = (1 - tx) * (1 - ty), w10 = tx * (1 - ty), w01 = (1 - tx) * ty, w11 = tx * ty
      const d = ((offY + y) * boxW + (offX + x)) * 4
      out[d] = Math.round(src[i00] * w00 + src[i10] * w10 + src[i01] * w01 + src[i11] * w11)
      out[d + 1] = Math.round(src[i00 + 1] * w00 + src[i10 + 1] * w10 + src[i01 + 1] * w01 + src[i11 + 1] * w11)
      out[d + 2] = Math.round(src[i00 + 2] * w00 + src[i10 + 2] * w10 + src[i01 + 2] * w01 + src[i11 + 2] * w11)
      out[d + 3] = 255
    }
  }
  return { width: boxW, height: boxH, data: out }
}

/** A shot and its reference photograph. */
export interface RefPair { name: string; refLabel?: string; refImg: Picture; renderedImg: Picture }

/**
 * Builds a 2-column side-by-side (`REFERENCE | RENDERED`) comparison sheet RGBA image.
 * Each pair is `{ name, refLabel, refImg, renderedImg }`.
 */
export function buildRefCompareRgba(pairs: readonly RefPair[], { cellW = 640, cellH = 360, gap = 14, pad = 16, headerH = 28, border = 2 } = {}): Picture | null {
  if (!Array.isArray(pairs) || !pairs.length) return null
  const tiles: SheetTile[] = []
  for (const pair of pairs) {
    tiles.push({
      label: `REF ${pair.name}`,
      img: fitImageIntoBoxRgba(pair.refImg, cellW, cellH),
    })
    tiles.push({
      label: `RENDER ${pair.name}`,
      img: fitImageIntoBoxRgba(pair.renderedImg, cellW, cellH),
    })
  }
  return buildContactSheetRgba(tiles, { cols: 2, gap, pad, headerH, border })
}

/**
 * Reads `<refsDir>/manifest.json`, pairs matched rendered full shots and 4x focal crops against
 * their reference photos, and writes `<cropsDir>/ref-compare.png`.
 */
export function generateRefCompareFromDir(refsDir: string, outDir: string, cropsDir = join(outDir, 'crops')): RefCompare {
  const absRefs = resolve(refsDir)
  const manifestPath = join(absRefs, 'manifest.json')
  if (!existsSync(manifestPath)) {
    throw new Error(`Reference manifest not found: ${manifestPath}`)
  }
  // The reference pack's own list, written by hand: a shot's photograph, or an entry that names its `primary` one.
  const manifest: { refs?: Record<string, string | { primary?: string } | null> } | null = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const refs = manifest?.refs
  if (!refs || typeof refs !== 'object') {
    throw new Error(`Invalid reference manifest (missing refs map): ${manifestPath}`)
  }
  const pairs: RefPair[] = []
  const matched: { name: string; ref: string; rendered: string }[] = []
  for (const [name, entry] of Object.entries(refs)) {
    const relRef = typeof entry === 'string' ? entry : entry?.primary
    if (!relRef) continue
    const refPath = resolve(absRefs, relRef)
    if (!existsSync(refPath)) continue
    // Prefer 4x focal crop if it exists, otherwise match full rendered shot PNG.
    const cropCandidate = join(cropsDir, `${name}.png`)
    const shotCandidate = join(outDir, `${name}.png`)
    const renderedPath = existsSync(cropCandidate) ? cropCandidate : existsSync(shotCandidate) ? shotCandidate : null
    if (!renderedPath) continue
    const refImg = decodeImageFileRgba(refPath)
    const renderedImg = readPng(readFileSync(renderedPath))
    pairs.push({ name, refLabel: relRef, refImg, renderedImg })
    matched.push({ name, ref: refPath, rendered: renderedPath })
  }
  if (!pairs.length) return { path: null, pairs: [] }
  const sheet = buildRefCompareRgba(pairs)
  if (!sheet) return { path: null, pairs: [] }
  mkdirSync(cropsDir, { recursive: true })
  const outPath = join(cropsDir, 'ref-compare.png')
  writeFileSync(outPath, writePng(sheet.width, sheet.height, sheet.data))
  return { path: outPath, width: sheet.width, height: sheet.height, pairs: matched }
}

/** How two pictures of one size differ. */
export interface PictureDiff { mae: number; rmse: number; changedPixels: number; totalPixels: number; changedPct: number; /** Left, top, right, bottom. */ changedBbox: number[] | null; /** Null when nothing differs. */ diffPng: Bytes | null }

/**
 * Computes MAE, RMSE, changed-pixel %, changed bbox, and a side-by-side 3-panel
 * `before | after | 4x-amplified-diff` PNG buffer when two images differ.
 */
export function compareAndBuildDiffPng(beforeImg: Picture, afterImg: Picture, { threshold = 2, amplify = 4 } = {}): PictureDiff {
  if (beforeImg.width !== afterImg.width || beforeImg.height !== afterImg.height) {
    throw new Error(`Diff image dimensions differ: baseline ${beforeImg.width}x${beforeImg.height} vs after ${afterImg.width}x${afterImg.height}`)
  }
  const w = afterImg.width
  const h = afterImg.height
  const total = w * h
  let sumAbs = 0
  let sumSq = 0
  let changedPixels = 0
  let minX = w, minY = h, maxX = -1, maxY = -1

  const gap = 2
  const outW = w * 3 + gap * 2
  const out = new Uint8Array(outW * h * 4)
  // Fill dark divider strips.
  for (let y = 0; y < h; y++) {
    for (const gx of [w, w + 1, w * 2 + gap, w * 2 + gap + 1]) {
      const o = (y * outW + gx) * 4
      out[o] = 24; out[o + 1] = 28; out[o + 2] = 36; out[o + 3] = 255
    }
  }

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4
      const br = beforeImg.data[i], bg = beforeImg.data[i + 1], bb = beforeImg.data[i + 2]
      const ar = afterImg.data[i], ag = afterImg.data[i + 1], ab = afterImg.data[i + 2]
      const dr = Math.abs(ar - br)
      const dg = Math.abs(ag - bg)
      const db = Math.abs(ab - bb)
      sumAbs += dr + dg + db
      sumSq += dr * dr + dg * dg + db * db
      if (Math.max(dr, dg, db) > threshold) {
        changedPixels++
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
      // Panel 1: before
      const o1 = (y * outW + x) * 4
      out[o1] = br; out[o1 + 1] = bg; out[o1 + 2] = bb; out[o1 + 3] = 255
      // Panel 2: after
      const o2 = (y * outW + w + gap + x) * 4
      out[o2] = ar; out[o2 + 1] = ag; out[o2 + 2] = ab; out[o2 + 3] = 255
      // Panel 3: 4x amplified RGB diff
      const o3 = (y * outW + (w + gap) * 2 + x) * 4
      out[o3] = Math.min(255, dr * amplify)
      out[o3 + 1] = Math.min(255, dg * amplify)
      out[o3 + 2] = Math.min(255, db * amplify)
      out[o3 + 3] = 255
    }
  }

  const mae = Number((sumAbs / Math.max(1, total * 3)).toFixed(4))
  const rmse = Number(Math.sqrt(sumSq / Math.max(1, total * 3)).toFixed(4))
  const changedPct = Number(((changedPixels / Math.max(1, total)) * 100).toFixed(3))
  const changedBbox = maxX >= minX && maxY >= minY ? [minX, minY, maxX, maxY] : null
  const diffPng = changedPixels > 0 || mae > 0 ? writePng(outW, h, out) : null
  return { mae, rmse, changedPixels, totalPixels: total, changedPct, changedBbox, diffPng }
}

/** Parses a JSON string or `@path/to/file.json` argument. */
export function loadJsonArg(raw: string): unknown {
  const str = String(raw ?? '').trim()
  if (!str) throw new Error('expected JSON string or @file path')
  if (str.startsWith('@')) {
    const file = resolve(str.slice(1))
    if (!existsSync(file)) throw new Error(`JSON file not found: ${file}`)
    return JSON.parse(readFileSync(file, 'utf8'))
  }
  return JSON.parse(str)
}

const PAGE_SOURCE_EXTS = ['.ts', '.mjs', '.js', '.wasm', '.html', '.css']

/** Returns newest mtime (ms) of any page source (`.ts`, `.mjs`, `.js`, `.wasm`, `.html`, `.css`) under `engine/page/`. */
export function latestPageSourceMtimeMs(pageDir = join(ENGINE_ROOT, 'page')) {
  let newest = 0
  const walk = (dir: string) => {
    if (!existsSync(dir)) return
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, ent.name)
      if (ent.isDirectory()) {
        walk(p)
      } else if (ent.isFile() && PAGE_SOURCE_EXTS.some((ext) => ent.name.endsWith(ext))) {
        try {
          const m = statSync(p).mtimeMs
          if (m > newest) newest = m
        } catch { /* ignore transient file */ }
      }
    }
  }
  walk(pageDir)
  return Math.floor(newest)
}

/** Returns newest mtime (ms) of the daemon's own code: `engine/serve.mjs`, every module of `engine/sf` (the workbench
 * and the bake it runs in-process: hero-atlas, bake-mesh and the rest) and every car's cut spec in `engine/sf/cars`. A daemon started before the newest of these
 * holds stale handlers or bakes with stale code and must restart; a page reload cannot refresh it. */
export function latestDaemonSourceMtimeMs(engineDir = ENGINE_ROOT) {
  let newest = 0
  const files = ['serve', 'http-util'].flatMap((name) => [join(engineDir, `${name}.mjs`), join(engineDir, `${name}.ts`)])
  const serveDir = join(engineDir, 'serve')
  if (existsSync(serveDir)) {
    try {
      for (const name of readdirSync(serveDir)) if (/\.(mjs|ts)$/.test(name)) files.push(join(serveDir, name))
    } catch { /* missing, or not a directory */ }
  }
  const sfDir = join(engineDir, 'sf')
  if (existsSync(sfDir)) {
    // Each car's cut spec (sf/cars/*.mjs) is bake code too.
    for (const dir of [sfDir, join(sfDir, 'cars')]) {
      let names: string[] = []
      try { names = readdirSync(dir) } catch { continue /* missing, or not a directory */ }
      for (const name of names) if (/\.(mjs|ts)$/.test(name)) files.push(join(dir, name))
    }
  }
  for (const p of files) {
    try {
      const m = statSync(p).mtimeMs
      if (m > newest) newest = m
    } catch { /* missing or transient file */ }
  }
  return Math.floor(newest)
}

/** A failed check, with what it saw: `payload` is the same as its message says, for a caller to read. */
interface WorkbenchError extends Error { luma?: ImageLuma; payload?: Record<string, unknown> }

/** Computes Rec. 709 pixel luma stats (`min`, `max`, `mean`, `pctAbove5`) for a decoded RGBA image or PNG buffer. */
export function computeImageLumaStats(imgOrPng: Uint8Array | Picture): ImageLuma {
  const img = Buffer.isBuffer(imgOrPng) || imgOrPng instanceof Uint8Array
    ? readPng(imgOrPng)
    : imgOrPng
  if (!img || !img.data || !(img.width > 0) || !(img.height > 0)) {
    throw new Error('computeImageLumaStats requires a non-empty decoded RGBA image or PNG buffer')
  }
  const total = img.width * img.height
  let min = 255
  let max = 0
  let sum = 0
  let above5 = 0
  const data = img.data
  for (let i = 0; i < total; i++) {
    const o = i * 4
    const l = 0.2126 * data[o] + 0.7152 * data[o + 1] + 0.0722 * data[o + 2]
    if (l < min) min = l
    if (l > max) max = l
    sum += l
    if (l > 5) above5++
  }
  return {
    min: Number(min.toFixed(2)),
    max: Number(max.toFixed(2)),
    mean: Number((sum / total).toFixed(2)),
    pctAbove5: Number(((above5 / total) * 100).toFixed(2)),
  }
}

/**
 * Guards every captured workbench PNG against blank or degenerate flat frames (`max <= 4` or `max - min <= 2`).
 * Throws loudly with shot name and pixel luma stats unless `allowBlank` is explicitly true.
 */
export function assertNonBlankFrame(imgOrPng: Uint8Array | Picture, { shotName = 'shot', allowBlank = false }: { shotName?: string; allowBlank?: boolean } = {}): ImageLuma {
  const luma = computeImageLumaStats(imgOrPng)
  if (!allowBlank && (luma.max <= 4 || luma.max - luma.min <= 2)) {
    const reason = luma.max <= 4
      ? `max luma ${luma.max} <= 4 (blank/black frame)`
      : `luma range ${(luma.max - luma.min).toFixed(2)} <= 2 (flat/degenerate frame)`
    const payload = {
      ok: false,
      shot: shotName,
      reason,
      luma,
    }
    const err: WorkbenchError = new Error(
      `Workbench blank-frame guard failed for "${shotName}": ${reason} `
      + `(min=${luma.min}, max=${luma.max}, mean=${luma.mean}, pctAbove5=${luma.pctAbove5}%)`,
    )
    err.luma = luma
    err.payload = payload
    throw err
  }
  return luma
}

/** Validates a `game-hub` `assert` response and throws loudly with full JSON diagnostics on any browser/HTTP/WebGPU error. */
export function assertZeroSessionErrors(assertRes: SessionAssert | null | undefined, context = 'workbench'): SessionHealth {
  const diag = assertRes?.diagnostics ?? null
  let failures = Array.isArray(assertRes?.failures) ? [...assertRes.failures] : []
  // The dev server does not serve the kit (production does): a page module's optional kit import (podium-ui.ts,
  // garage-ui.ts, realm-ui.ts, ...; each catches it) 404s there. When every console and HTTP error is one of those
  // and nothing else went wrong, it is not a fault of the capture (#584). Any other error still fails it.
  const recentConsole = diag?.recent?.consoleErrors ?? [], recentHttp = diag?.recent?.httpErrors ?? []
  const kitMiss = (e: ConsoleError | HttpFailure) => { try { return new URL(e.url!).pathname.startsWith('/kit/') } catch { return false } }
  const kitOnly = Boolean(diag && !(diag.pageErrors > 0) && recentConsole.length + recentHttp.length > 0
    && (diag.consoleErrors ?? 0) === recentConsole.length && (diag.httpErrors ?? 0) === recentHttp.length
    && recentConsole.every(kitMiss) && recentHttp.every(kitMiss))
  if (kitOnly) {
    failures = failures.filter((f) => !/console error|failed request/i.test(f))
    diag!.consoleErrors = 0
    diag!.httpErrors = 0
  }
  if (diag) {
    if ((diag.pageErrors ?? 0) > 0 && !failures.some((f) => /page error/i.test(f))) {
      failures.push(`pageErrors=${diag.pageErrors}: ${(diag.recent?.pageErrors ?? []).map((e) => e.message).join(' | ')}`)
    }
    if ((diag.consoleErrors ?? 0) > 0 && !failures.some((f) => /console error/i.test(f))) {
      failures.push(`consoleErrors=${diag.consoleErrors}: ${(diag.recent?.consoleErrors ?? []).map((e) => e.text).join(' | ')}`)
    }
    if ((diag.httpErrors ?? 0) > 0 && !failures.some((f) => /failed request|http/i.test(f))) {
      failures.push(`httpErrors=${diag.httpErrors}: ${(diag.recent?.httpErrors ?? []).map((e) => `${e.status} ${e.url}`).join(' | ')}`)
    }
  }
  const passed = (assertRes?.passed !== false || kitOnly) && failures.length === 0
  if (!passed) {
    const payload = {
      ok: false,
      context,
      failures,
      diagnostics: diag,
      gpuFaults: assertRes?.status?.gpuFaults ?? undefined,
    }
    const err: WorkbenchError = new Error(`Workbench error check failed (${context}): ${failures.join(' ; ')}\n${JSON.stringify(payload, null, 2)}`)
    err.payload = payload
    throw err
  }
  return {
    ok: true,
    consoleErrors: diag?.consoleErrors ?? 0,
    pageErrors: diag?.pageErrors ?? 0,
    httpErrors: diag?.httpErrors ?? 0,
    gpuFaults: assertRes?.status?.gpuFaults?.length ?? 0,
    criticalAnomalies: assertRes?.status?.anomalies?.criticalCount ?? 0,
  }
}

let { args, cmd, positionals, flag, hasFlag, statePath } = parseWorkbenchArgs()

function readDaemonState(path = statePath): DaemonState {
  if (!existsSync(path)) {
    throw new Error(`Workbench daemon not running (missing ${path}). Start with: node engine/sf/workbench.ts serve --detached`)
  }
  const st: DaemonState = JSON.parse(readFileSync(path, 'utf8')) // (`writeDaemonState` wrote it.)
  try { process.kill(st.pid, 0) } catch { throw new Error(`Workbench daemon PID ${st.pid} is not running (${path})`) }
  return st
}

function writeDaemonState(st: DaemonState, path = statePath) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(st, null, 2), { mode: 0o600 })
}

/** A daemon's log: the worktree's default beside the default state file, else beside its own state file (a heavy-queue job's). */
const logBeside = (path: string) => (path === DEFAULT_STATE ? DEFAULT_LOG : path.replace(/(\.json)?$/, '.log'))
const pidAlive = (pid: number | undefined): pid is number => {
  if (!Number.isInteger(pid) || pid! <= 0) return false
  try { process.kill(pid!, 0); return true } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM' }
}
/**
 * The marker beside a daemon's state file while it starts: `{ pid, startedMs }`, written as it is spawned and removed
 * once its state file is written (or it ends). A daemon waits for a GPU turn before it writes its state, sometimes for
 * many minutes, and until #584 a `run` started meanwhile saw no daemon and started a second one, which waited behind
 * the first and timed out.
 */
export const startingPath = (path = statePath) => `${path}.starting`
/** The daemon still starting for state file `path`, or null; a marker its process outlived is removed. */
export function startingDaemon(path = statePath): StartingMarker | null {
  let marker: StartingMarker | null = null
  try { marker = JSON.parse(readFileSync(startingPath(path), 'utf8')) } catch { return null }
  if (pidAlive(marker?.pid)) return marker
  rmSync(startingPath(path), { force: true })
  return null
}
const writeStarting = (pid: number | undefined, path = statePath) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(startingPath(path), JSON.stringify({ pid, startedMs: Date.now() }))
}
/** Removes the starting marker only while it is `pid`'s, so a later daemon's marker is never taken away. */
const clearStarting = (pid: number | undefined, path = statePath) => {
  try { if (JSON.parse(readFileSync(startingPath(path), 'utf8'))?.pid === pid) rmSync(startingPath(path), { force: true }) } catch { /* none */ }
}
/**
 * Stops a daemon that `startDetachedDaemon` spawned and that never came up: its whole process group (it was spawned
 * detached, so it leads one, and its serve.mjs is in it), by that process number, TERM then KILL.
 */
export async function stopStartedDaemon(pid: number | undefined, path = statePath, { graceMs = 3000 } = {}) {
  const signal = (sig: NodeJS.Signals) => { try { process.kill(-pid!, sig) } catch { try { process.kill(pid!, sig) } catch { /* gone */ } } }
  signal('SIGTERM')
  const until = Date.now() + graceMs
  while (Date.now() < until && pidAlive(pid)) await new Promise((r) => setTimeout(r, 100))
  signal('SIGKILL')
  clearStarting(pid, path)
}

/** An answer of the bridge or of the daemon's server: `ok: false` and `error` when it was refused. */
interface JsonAnswer { ok?: boolean; error?: string; result?: unknown; [more: string]: unknown }

async function callJson(url: string, secret: string | null, body: Record<string, unknown>): Promise<JsonAnswer | null> {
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
  let parsed: JsonAnswer | null = null
  try { parsed = JSON.parse(text) } catch { /* non-json */ }
  if (!res.ok || (parsed && parsed.ok === false)) {
    throw new Error(parsed?.error || `HTTP ${res.status} from ${url}: ${text.slice(0, 300)}`)
  }
  return parsed
}

async function invokeTool<N extends keyof ToolAnswers>(st: DaemonState, toolName: N, toolArgs: object = {}): Promise<ToolAnswers[N]> {
  const res = await callJson(`${st.studioUrl}/studio/api/game/invoke`, st.secret, {
    sessionId: st.sessionId,
    agentId: 'workbench-cli',
    access: toolName.endsWith('_pick') || toolName.endsWith('_status') ? 'observe' : 'act',
    op: 'extensionTool',
    // Changing environments, staging shots, or loading assets remakes sectors/reloads before the tool completes.
    ...(toolName.endsWith('_env') || toolName.endsWith('_action') || toolName.endsWith('_load') || toolName.endsWith('_stage_shot') ? { timeoutMs: 90_000 } : {}),
    params: { name: toolName, args: toolArgs },
  })
  return res!.result as ToolAnswers[N] // (The page's own tool: see `ToolAnswers`. The bridge always answers in JSON.)
}

async function invokeOp<O extends keyof OpAnswers>(st: DaemonState, op: O, params: Record<string, unknown> = {}, access: 'observe' | 'act' = 'observe'): Promise<OpAnswers[O]> {
  const res = await callJson(`${st.studioUrl}/studio/api/game/invoke`, st.secret, {
    sessionId: st.sessionId,
    agentId: 'workbench-cli',
    access,
    op,
    params,
  })
  return res!.result as OpAnswers[O] // (The page's own op: see `OpAnswers`.)
}

async function checkSessionHealth(st: DaemonState, context = 'workbench') {
  const assertRes = await invokeOp(st, 'assert', {
    noGpuFaults: true,
    noCriticalAnomalies: true,
    noPageErrors: true,
    noConsoleErrors: true,
    noHttpErrors: true,
  }, 'observe')
  return assertZeroSessionErrors(assertRes, context)
}

/** A file beside a baked record, named by its bytes. */
interface Sidecar { sha256: string; url: string }
/** What is read of a baked record: its sidecars, which `stageLocalAsset` checks. */
interface BakedSidecars { heroMesh?: Sidecar; heroSubMeshes?: ({ descriptor?: Sidecar } | null)[]; heroLod1?: Sidecar; heroSurfaceMask?: Sidecar }

function stageLocalAsset(st: { workbenchDir: string }, fileOrUrl: string): { assetUrl: string; provenanceUrl: string | undefined } {
  if (/^https?:\/\//.test(fileOrUrl) || (fileOrUrl.startsWith('/') && !existsSync(fileOrUrl))) {
    return { assetUrl: fileOrUrl, provenanceUrl: undefined }
  }
  const abs = resolve(fileOrUrl)
  if (!existsSync(abs)) throw new Error(`asset file not found: ${abs}`)
  const { heroMesh, heroSubMeshes, heroLod1, heroSurfaceMask }: BakedSidecars = JSON.parse(readFileSync(abs, 'utf8'))
  const sidecarOk = (d: Sidecar | undefined) => d && /^[\da-f]{64}$/.test(d.sha256) && d.url === `${d.sha256}.hms` && existsSync(join(dirname(abs), d.url))
  if (heroMesh !== undefined && !sidecarOk(heroMesh)) {
    throw new Error(`Invalid or missing heroMesh sidecar for ${abs}`)
  }
  if (heroLod1 !== undefined && !sidecarOk(heroLod1)) throw new Error(`Invalid or missing heroLod1 sidecar for ${abs}`)
  const maskOk = (d: Sidecar) => d && /^[\da-f]{64}$/.test(d.sha256) && d.url === `${d.sha256}.png` && existsSync(join(dirname(abs), d.url))
  if (heroSurfaceMask !== undefined && !maskOk(heroSurfaceMask)) throw new Error(`Invalid or missing heroSurfaceMask sidecar for ${abs}`)
  const subSidecars = (Array.isArray(heroSubMeshes) ? heroSubMeshes : []).map((sub) => sub?.descriptor)
  if (subSidecars.some((d) => !sidecarOk(d))) throw new Error(`Invalid or missing heroSubMeshes sidecar for ${abs}`)
  const wbDir = resolve(st.workbenchDir)
  mkdirSync(wbDir, { recursive: true })
  const rel = relative(wbDir, abs)
  let targetRel = rel
  if (rel.startsWith('..') || !rel || rel.startsWith('/')) {
    const file = basename(abs)
    const dst = join(wbDir, file)
    for (const d of [heroMesh, heroLod1, heroSurfaceMask, ...subSidecars]) if (d) copyFileSync(join(dirname(abs), d.url), join(wbDir, d.url))
    copyFileSync(abs, dst)
    const stemSrc = abs.replace(/\.json$/, '')
    const stemDst = dst.replace(/\.json$/, '')
    for (const ext of ['.prov.json', '.prov.bin']) {
      if (existsSync(stemSrc + ext)) copyFileSync(stemSrc + ext, stemDst + ext)
    }
    targetRel = file
  }
  const urlPath = `/workbench/asset/${targetRel.replace(/\\/g, '/')}?t=${Date.now()}`
  const stem = abs.replace(/\.json$/, '')
  const hasProv = existsSync(`${stem}.prov.json`) && existsSync(`${stem}.prov.bin`)
  return { assetUrl: urlPath, provenanceUrl: hasProv ? `/workbench/asset/${targetRel.replace(/\\/g, '/')}` : '' }
}

/** How to start a daemon: `viewport` is `width,height`, `idle` the seconds until it stops by itself. */
interface DaemonStart { workbenchDir?: string; viewport?: string | number[]; idle?: string; logPath?: string; targetStatePath?: string }

async function startDetachedDaemon({ workbenchDir = DEFAULT_ASSETS_DIR, viewport = '1280,720', idle = '3600', logPath = DEFAULT_LOG, targetStatePath = statePath }: DaemonStart = {}): Promise<DaemonState> {
  mkdirSync(dirname(targetStatePath), { recursive: true })
  mkdirSync(dirname(logPath), { recursive: true })
  mkdirSync(workbenchDir, { recursive: true })
  if (existsSync(targetStatePath)) rmSync(targetStatePath, { force: true })
  const outFd = openSync(logPath, 'w')
  const child = spawn(
    process.execPath,
    [
      fileURLToPath(import.meta.url),
      'serve',
      '--workbench-dir', workbenchDir,
      '--viewport', String(viewport),
      ...(flag('quality') ? ['--quality', flag('quality')!] : []),
      '--idle', String(idle),
      '--state', targetStatePath,
    ],
    {
      cwd: WORKTREE_ROOT,
      detached: true,
      stdio: ['ignore', outFd, outFd],
    },
  )
  child.unref()
  writeStarting(child.pid, targetStatePath)
  // VW_WORKBENCH_START_MS: how long to wait for it (the heavy queue holds a GPU turn for it, so 90 s is plenty there).
  const waitMs = Number(process.env.VW_WORKBENCH_START_MS ?? 90_000)
  const deadline = Date.now() + waitMs
  // Stopped while it waits (a lane's shell timing out), it stops the daemon it spawned too.
  const onSignal = (sig: NodeJS.Signals) => { void stopStartedDaemon(child.pid, targetStatePath).finally(() => process.exit(sig === 'SIGINT' ? 130 : 143)) }
  process.once('SIGTERM', onSignal)
  process.once('SIGINT', onSignal)
  try {
    while (Date.now() < deadline && pidAlive(child.pid)) {
      if (existsSync(targetStatePath)) {
        try {
          const st = readDaemonState(targetStatePath)
          if (st.sessionId) return { ...st, logPath }
        } catch { /* still starting */ }
      }
      await new Promise((r) => setTimeout(r, 250))
    }
  } finally {
    process.off('SIGTERM', onSignal)
    process.off('SIGINT', onSignal)
  }
  // Never leave it behind (#584): one given up on here went on waiting for a GPU turn, took it, and held it idle.
  const ended = !pidAlive(child.pid)
  await stopStartedDaemon(child.pid, targetStatePath)
  const tail = existsSync(logPath) ? readFileSync(logPath, 'utf8').slice(-800) : ''
  throw new Error(`${ended ? 'The detached workbench daemon ended before it came up' : `Timed out after ${Math.round(waitMs / 1000)} s waiting for the detached workbench daemon (pid ${child.pid}, stopped)`}; check ${logPath}. ` +
    `A daemon waits for one of the machine's GPU turns: capture through the heavy queue (node engine/heavy.mjs capture ...), which takes the turn first.\n${tail}`)
}

/**
 * Whether daemon `st` would bake with code older than this checkout's: its own modules (`daemonCodeStale`), or the page
 * modules and core Wasm the bake imports (sf/bake-mesh.mjs loads page/fine-core.ts, voxel-shell.ts and the rest), which
 * a page reload does not refresh in the daemon's process. `startedMs` is when the daemon began loading; a daemon from
 * before it was recorded counts as stale.
 */
export const daemonBakeStale = (st: Pick<DaemonState, 'startedMs' | 'daemonSourceMtime'> | null | undefined, engineDir = ENGINE_ROOT) =>
  daemonCodeStale(st, engineDir) || latestPageSourceMtimeMs(join(engineDir, 'page')) > Number(st?.startedMs ?? 0)

/**
 * Whether daemon `st` started before its own bake code last changed (serve.mjs, and the modules of sf/ and sf/cars/): it bakes
 * in-process with the modules it loaded, so it would bake the old code, a cut spec edit included.
 */
export const daemonCodeStale = (st: Pick<DaemonState, 'daemonSourceMtime'> | null | undefined, engineDir = ENGINE_ROOT) => latestDaemonSourceMtimeMs(engineDir) > Number(st?.daemonSourceMtime ?? 0)

interface HealthyDaemon { st: DaemonState; autoStarted: boolean; autoReloaded: boolean }

async function ensureDaemonHealthy({ noReload = false, restoreOnReload = false }: { noReload?: boolean; restoreOnReload?: boolean } = {}): Promise<HealthyDaemon> {
  let st: DaemonState | null = null
  let autoStarted = false
  let autoReloaded = false

  const refuseIfStarting = () => {
    const starting = startingDaemon(statePath)
    if (!starting) return
    throw new Error(`A workbench daemon (pid ${starting.pid}) for ${statePath} has been starting for ${Math.round((Date.now() - starting.startedMs) / 1000)} s ` +
      '(it waits for a GPU turn, then its page); a second one would only wait behind it. Wait for its state file, stop it ' +
      `(node engine/sf/workbench.ts stop${statePath === DEFAULT_STATE ? '' : ` --state ${statePath}`}), or capture through the heavy queue (node engine/heavy.mjs capture ...).`)
  }
  if (!existsSync(statePath)) refuseIfStarting()

  if (existsSync(statePath)) {
    try {
      const cand = readDaemonState(statePath)
      const sameWorktree = !cand.worktreeRoot || resolve(cand.worktreeRoot) === WORKTREE_ROOT
      if (sameWorktree) {
        const status = await invokeTool(cand, 'game_ext_workbench_status', {})
        if (status) st = cand
      } else {
        // Stale daemon pointing to another worktree: stop cleanly.
        try { process.kill(cand.pid, 'SIGTERM') } catch { /* already gone */ }
        rmSync(statePath, { force: true })
      }
    } catch {
      try {
        const dead: DaemonState | null = JSON.parse(readFileSync(statePath, 'utf8'))
        if (dead?.pid) process.kill(dead.pid, 'SIGTERM')
      } catch { /* ignore */ }
      rmSync(statePath, { force: true })
    }
  }

  if (!st) {
    // Again here: a dead daemon's state file, just cleared, can sit beside a new daemon still starting.
    refuseIfStarting()
    st = await startDetachedDaemon({
      workbenchDir: resolve(flag('workbench-dir', DEFAULT_ASSETS_DIR)),
      viewport: flag('viewport', '1280,720'),
      idle: flag('idle', '3600'),
      logPath: resolve(flag('log', logBeside(statePath))),
      targetStatePath: statePath,
    })
    autoStarted = true
  }

  if (!autoStarted && !noReload && daemonCodeStale(st)) {
    // The daemon's own code (serve.mjs, workbench*.ts) changed since it started: a page reload cannot
    // refresh its handlers, so restart it cleanly.
    await stopDaemonProcess(st)
    st = await startDetachedDaemon({
      workbenchDir: resolve(st.workbenchDir ?? flag('workbench-dir', DEFAULT_ASSETS_DIR)),
      viewport: st.viewport ?? flag('viewport', '1280,720'),
      idle: flag('idle', '3600'),
      logPath: resolve(flag('log', logBeside(statePath))),
      targetStatePath: statePath,
    })
    autoStarted = true
  }

  if (!autoStarted && !noReload) {
    const newestSrc = latestPageSourceMtimeMs()
    const lastReloadAt = Number(st.lastReloadAt ?? Date.parse(st.startedAt ?? '') ?? 0)
    if (newestSrc > lastReloadAt) {
      await cmdReload({ wait: true, restore: restoreOnReload, quiet: true })
      st = readDaemonState(statePath)
      autoReloaded = true
    }
  }

  return { st, autoStarted, autoReloaded }
}

// The local bridge credential belongs only in the private state file.
export function serveSummary(state: DaemonState): Omit<DaemonState, 'secret'> & { ok: true } {
  const { secret, ...summary } = state
  return { ok: true, ...summary }
}

async function cmdServe(): Promise<DaemonState | undefined> {
  if (hasFlag('detached')) {
    const logPath = resolve(flag('log', logBeside(statePath)))
    const workbenchDir = resolve(flag('workbench-dir', DEFAULT_ASSETS_DIR))
    const st = await startDetachedDaemon({
      workbenchDir,
      viewport: flag('viewport', '1280,720'),
      idle: flag('idle', '1800'),
      logPath,
      targetStatePath: statePath,
    })
    console.log(JSON.stringify(serveSummary(st), null, 2))
    return st
  }

  const port = Number(flag('port', '0'))
  // Snapshot the daemon's own source mtime as it loads, so ensureDaemonHealthy can tell a stale daemon, and when it
  // began loading, so a bake can tell page modules changed since (daemonBakeStale).
  const startedMs = Date.now()
  const daemonSourceMtime = latestDaemonSourceMtimeMs()
  writeStarting(process.pid, statePath)
  process.once('exit', () => clearStarting(process.pid, statePath))
  const workbenchDir = resolve(flag('workbench-dir', DEFAULT_ASSETS_DIR))
  const idleSec = Math.max(30, Number(flag('idle', '1800')))
  const vpRaw = flag('viewport', '1280,720').split(',').map(Number)
  const viewport = vpRaw.length === 2 && vpRaw.every((n) => n > 0) ? vpRaw : [1280, 720]
  mkdirSync(workbenchDir, { recursive: true })

  const srv = await new Promise<{ url: string; process: import('node:child_process').ChildProcessByStdio<null, import('node:stream').Readable, import('node:stream').Readable> }>((resolveStart, rejectStart) => {
    const child = spawn(process.execPath, ['serve.mjs', '--port', String(port), '--workbench', '--workbench-dir', workbenchDir], {
      cwd: ENGINE_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let done = false
    const timer = setTimeout(() => {
      if (!done) { done = true; child.kill('SIGTERM'); rejectStart(new Error(`serve.mjs timed out: ${out.slice(0, 250)}`)) }
    }, 15_000)
    const onData = (chunk: Buffer) => {
      out += chunk.toString('utf8')
      const m = /(http:\/\/127\.0\.0\.1:\d+)/.exec(out)
      if (m && !done) {
        done = true
        clearTimeout(timer)
        resolveStart({ url: m[1], process: child })
      }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.once('exit', (code) => {
      if (!done) { done = true; clearTimeout(timer); rejectStart(new Error(`serve.mjs exited ${code}: ${out.slice(0, 300)}`)) }
    })
  })

  const { createStudioBridge }: typeof import('../studio/bridge.ts') = await import(join(ENGINE_ROOT, 'studio', 'bridge.ts'))
  const bridge = await createStudioBridge({
    port: 0,
    gameUrl: srv.url,
    writeRuntimeState: false,
    autoConnectT3: false,
    say: (m) => console.log(`[workbench] ${m}`),
  })

  let closing = false
  const shutdown = async () => {
    if (closing) return
    closing = true
    try { if (existsSync(statePath)) rmSync(statePath, { force: true }) } catch { /* ignore */ }
    clearStarting(process.pid, statePath)
    await bridge.close().catch(() => {})
    if (srv.process.exitCode === null) srv.process.kill('SIGTERM')
    setTimeout(() => process.exit(0), 250).unref?.()
  }
  process.once('SIGINT', () => void shutdown())
  process.once('SIGTERM', () => void shutdown())

  const session = await bridge.hub.spawnHeadless({
    agentId: 'workbench-cli',
    realm: 'workbench',
    url: `${srv.url}/city?seat=1&scale=1${flag('quality') ? '&tier=desktop&quality=' + encodeURIComponent(flag('quality')!) : ''}`,
    device: 'desktop',
    viewport,
    timeoutMs: 60_000,
  })

  const nowMs = Date.now()
  const state: DaemonState = {
    version: 2,
    pid: process.pid,
    serverPid: srv.process.pid,
    worktreeRoot: WORKTREE_ROOT,
    serverUrl: srv.url,
    studioUrl: bridge.url,
    secret: bridge.secret,
    sessionId: session.sessionId,
    workbenchDir,
    viewport,
    startedAt: new Date(nowMs).toISOString(),
    lastReloadAt: nowMs,
    daemonSourceMtime,
    startedMs,
  }
  writeDaemonState(state, statePath)
  clearStarting(process.pid, statePath)
  console.log(JSON.stringify(serveSummary(state), null, 2))

  const idleTimer = setTimeout(() => {
    console.log(`[workbench] idle limit (${idleSec}s) reached, stopping`)
    void shutdown()
  }, idleSec * 1000)
  idleTimer.unref?.()
}

async function stopDaemonProcess(st: DaemonState) {
  try { process.kill(st.pid, 'SIGTERM') } catch { /* already gone */ }
  const until = Date.now() + 4000
  while (Date.now() < until) {
    try { process.kill(st.pid, 0) } catch { break }
    await new Promise((r) => setTimeout(r, 100))
  }
  // A daemon still up after its SIGTERM wait would be orphaned once its state file goes, holding a GPU turn idle
  // (#584: a foreground `serve` outlived it): kill it and its server outright.
  for (const pid of [st.pid, st.serverPid]) {
    try { process.kill(pid!, 0); process.kill(pid!, 'SIGKILL') } catch { /* gone */ }
  }
  rmSync(statePath, { force: true })
}

async function cmdStop() {
  if (!existsSync(statePath)) {
    const starting = startingDaemon(statePath)
    if (!starting) { console.log('workbench daemon not running'); return }
    // Still waiting for its GPU turn or page: stopped by its own process number (and its group, if it leads one).
    await stopStartedDaemon(starting.pid, statePath)
    console.log(JSON.stringify({ ok: true, stoppedPid: starting.pid, starting: true }))
    return
  }
  const st: DaemonState = JSON.parse(readFileSync(statePath, 'utf8'))
  await stopDaemonProcess(st)
  console.log(JSON.stringify({ ok: true, stoppedPid: st.pid }))
}

/**
 * Oldest Node the bake runs on. The hero modules call `Math.f16round` (Node 24+); on Colab's Node 22 the bake
 * crashed minutes in, inside hero-cabin.mjs (#584), so `bake` refuses up front and names the version.
 */
export const BAKE_NODE_MAJOR = 24
/** Why this Node cannot bake, or null when it can. */
export function bakeNodeProblem(version = process.versions.node, f16round: unknown = Math.f16round): string | null {
  if (Number(String(version).split('.')[0]) >= BAKE_NODE_MAJOR && typeof f16round === 'function') return null
  return `workbench bake needs Node ${BAKE_NODE_MAJOR} or newer (it uses Math.f16round); this is Node ${version}. Install Node ${BAKE_NODE_MAJOR}+ and run it again.`
}

// (A batch step gives itself, and it is not looked at.)
async function cmdBake(step?: BatchStep): Promise<never>
async function cmdBake() {
  const nodeProblem = bakeNodeProblem()
  if (nodeProblem) throw new Error(nodeProblem)
  throw new Error('workbench bake (Gen 2 HMS1 bake-mesh) is retired (#1601); use the Blender sculpt workflow (engine/factory/sculpt/) and HSK1 packs')
}

/** Minimal vehicle core record derived from an HSK1 `.bin` header so the workbench stages its dimensions and presets. */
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

/** A foot of the stage's stand-in car, in cells. */
interface StageFoot { at: Vec3; reach: number; steers: boolean; drives: boolean }
/** What a sculpted car without a record of its own is staged by: a car's record with nothing in its cells. */
export interface SculptedStageCore {
  name: string
  controls: string
  size: Vec3
  motor: { front: number; grip: number; power: number; top: number; steer: number; hover: number; lift: number; upright: number; turns: number; jump: number; tough: number; feet: StageFoot[] }
  seats: Vec3[]
  eye: Vec3
  body: CoarseRuns
}

export function buildSculptedStageCore(vlodPath: string, id = 'sculpted'): SculptedStageCore {
  const info = inspectVlodFile(basename(vlodPath), readFileSync(vlodPath))
  const [len, tall, wide] = [48, 16, 21]
  const feet: StageFoot[] = [
    { at: [len * 0.22, 3, 2.5], reach: 6, steers: false, drives: true },
    { at: [len * 0.22, 3, wide - 2.5], reach: 6, steers: false, drives: true },
    { at: [len * 0.78, 3, 2.5], reach: 6, steers: true, drives: false },
    { at: [len * 0.78, 3, wide - 2.5], reach: 6, steers: true, drives: false },
  ]
  return {
    name: info.name || id,
    controls: 'drive',
    size: [len, tall, wide],
    motor: { front: 0, grip: 1.3, power: 110, top: 480, steer: 0.56, hover: 0, lift: 0, upright: 0, turns: 0, jump: 0, tough: 420, feet },
    seats: [[len * 0.5, tall * 0.4, wide * 0.32]],
    eye: [len * 0.5, tall * 0.72, wide * 0.32],
    body: { palette: [0], runs: encodeUniformRuns(len * tall * wide) },
  }
}

async function cmdLoad(opts: LoadOptions = {}) {
  const st = opts.st ?? readDaemonState()
  const target = opts.file ?? opts.url ?? positionals[1]
  if (!target) throw new Error('load requires <fileOrUrl>')
  const id = opts.id ?? flag('id')
  const ext = extname(target.split('?')[0]).toLowerCase()
  const isSculpted = ext === '.vlod' || Boolean(opts.sculpted ?? hasFlag('sculpted'))
  if (isSculpted) {
    const absVlod = resolve(target)
    if (!existsSync(absVlod)) throw new Error(`sculpted base pack not found: ${absVlod}`)
    const sculptedName = String(id || basename(absVlod, '.vlod').replace(/_base$/i, '')).replace(/[^a-z0-9_-]/gi, '-')
    const baseInfo = inspectVlodFile(`${sculptedName}_base.vlod`, readFileSync(absVlod))
    const explicitHi = opts.hi ?? flag('hi')
    if (explicitHi && !existsSync(resolve(explicitHi))) throw new Error(`--hi file not found: ${resolve(explicitHi)}`)
    const absHi = explicitHi
      ? resolve(explicitHi)
      : [join(dirname(absVlod), `${sculptedName}_hi.glb`), join(dirname(absVlod), 'hi.glb')].find((p) => existsSync(p))
    if (!absHi) throw new Error(`missing L0 GLB (${sculptedName}_hi.glb): pass --hi <file.glb>`)
    const hiInfo = inspectSculptedGlbFile(`${sculptedName}_hi.glb`, readFileSync(absHi))
    const explicitUnder = opts.understructure ?? flag('understructure')
    if (explicitUnder && !existsSync(resolve(explicitUnder))) throw new Error(`--understructure file not found: ${resolve(explicitUnder)}`)
    const absUnder = explicitUnder
      ? resolve(explicitUnder)
      : [join(dirname(absVlod), `${sculptedName}_understructure.glb`), join(dirname(absVlod), 'understructure.glb')].find((p) => existsSync(p))
    const underInfo = absUnder ? inspectSculptedGlbFile(`${sculptedName}_understructure.glb`, readFileSync(absUnder)) : null
    const wbDir = resolve(st.workbenchDir)
    mkdirSync(join(wbDir, 'sculpted'), { recursive: true })
    copyFileSync(absVlod, join(wbDir, 'sculpted', `${sculptedName}_base.vlod`))
    copyFileSync(absHi, join(wbDir, 'sculpted', `${sculptedName}_hi.glb`))
    if (absUnder) copyFileSync(absUnder, join(wbDir, 'sculpted', `${sculptedName}_understructure.glb`))
    const explicitCore = opts.core ?? flag('core')
    if (explicitCore && !existsSync(resolve(explicitCore))) throw new Error(`--core file not found: ${resolve(explicitCore)}`)
    const sideCore = explicitCore
      ? resolve(explicitCore)
      : [join(dirname(absVlod), `${sculptedName}.json`), join(dirname(absVlod), 'car-core.json')].find((p) => existsSync(p))
    const coreDest = join(wbDir, `${sculptedName}.json`)
    let coreFit: number | undefined
    if (sideCore) {
      const core: { sculpted?: { fit?: unknown }; drive?: object } = JSON.parse(readFileSync(resolve(sideCore), 'utf8')) // (A car's record; the page checks the rest.)
      if (typeof core?.sculpted?.fit === 'number' && Number.isFinite(core.sculpted.fit) && core.sculpted.fit > 0) {
        coreFit = core.sculpted.fit
      }
      if (core.drive) writeFileSync(coreDest, JSON.stringify({ ...core, ...core.drive }))
      else copyFileSync(resolve(sideCore), coreDest)
    } else {
      writeFileSync(coreDest, JSON.stringify(buildSculptedStageCore(absVlod, sculptedName)))
    }
    const out = await invokeTool(st, 'game_ext_workbench_load', {
      url: `/workbench/asset/${sculptedName}.json?t=${Date.now()}`,
      type: 'vehicle',
      id: sculptedName,
      hotSwap: false,
    })
    let manifestFit = coreFit
    const sideManifest = join(dirname(absVlod), 'vlod-manifest.json')
    if (existsSync(sideManifest)) {
      try {
        const mf: { fit?: unknown } | null = JSON.parse(readFileSync(sideManifest, 'utf8'))
        if (typeof mf?.fit === 'number' && Number.isFinite(mf.fit) && mf.fit > 0) manifestFit = mf.fit
      } catch { /* ignore malformed side manifest */ }
    }
    const sculptedParams: SculptedDisplay = {
      on: true,
      name: sculptedName,
      base: `/workbench/asset/sculpted/${sculptedName}_base.vlod`,
      baseSha256: baseInfo.sha256,
      hi: `/workbench/asset/sculpted/${sculptedName}_hi.glb`,
      hiSha256: hiInfo.sha256,
      ...(underInfo ? { understructure: `/workbench/asset/sculpted/${sculptedName}_understructure.glb`, understructureSha256: underInfo.sha256 } : {}),
      ...(manifestFit !== undefined ? { fit: manifestFit } : {}),
      reload: true,
    }
    await invokeTool(st, 'game_ext_workbench_action', { action: 'setSculptedDisplay', params: sculptedParams })
    const status = await invokeTool(st, 'game_ext_workbench_status', {})
    try {
      writeDaemonState({ ...st, lastLoad: { file: coreDest, type: 'vehicle', id: sculptedName, sculpted: sculptedParams } })
    } catch { /* ignore state persistence failures */ }
    const res = { ...out, sculpted: sculptedName, asset: status?.asset ?? out?.asset }
    if (!opts.quiet) console.log(JSON.stringify(res, null, 2))
    return res
  }
  if (ext === '.bin' || opts.husk || hasFlag('husk')) {
    throw new Error('HSK1 husk packs were retired (#2239); load a sculpted .vlod car instead')
  }
  const curStatus = await invokeTool(st, 'game_ext_workbench_status', {}).catch(() => null)
  if (curStatus?.asset?.renderer === 'sculpted') {
    await invokeTool(st, 'game_ext_workbench_action', { action: 'setSculptedDisplay', params: { on: false } }).catch(() => null)
  }
  const staged = stageLocalAsset(st, target)
  const type = opts.type ?? flag('type')
  const variant = opts.variant ?? flag('variant')
  const provenanceUrl = opts.provenanceUrl ?? flag('provenance') ?? staged.provenanceUrl
  const out = await invokeTool(st, 'game_ext_workbench_load', {
    url: staged.assetUrl,
    ...(provenanceUrl !== undefined ? { provenanceUrl } : {}),
    ...(type ? { type } : {}),
    ...(id ? { id } : {}),
    ...(variant !== undefined ? { variant } : {}),
    hotSwap: opts.hotSwap !== false,
  })
  try {
    writeDaemonState({
      ...st,
      lastLoad: {
        file: target,
        ...(type ? { type } : {}),
        ...(id ? { id } : {}),
        ...(variant !== undefined ? { variant } : {}),
        ...(opts.provenanceUrl ?? flag('provenance') ? { provenanceUrl: opts.provenanceUrl ?? flag('provenance') } : {}),
      },
    })
  } catch { /* ignore state persistence failures */ }
  if (!opts.quiet) console.log(JSON.stringify(out, null, 2))
  return out
}

async function cmdReload(opts: ReloadOptions = {}) {
  const st = readDaemonState()
  const t0 = performance.now()
  const timeoutMs = Math.max(5_000, Number(opts.timeoutMs ?? flag('timeout', '45000')))
  const waitSettled = Boolean(opts.wait ?? hasFlag('wait'))
  const restore = Boolean(opts.restore ?? hasFlag('restore'))

  let prevStatus: StageStatus | null = null
  try { prevStatus = await invokeTool(st, 'game_ext_workbench_status', {}) } catch { /* page may be recovering */ }

  let currentHref = ''
  try {
    const hrefRes = await invokeOp(st, 'eval', { expression: 'location.href', awaitPromise: false }, 'observe')
    if (typeof hrefRes?.value === 'string') currentHref = hrefRes.value
  } catch { /* fallback to serverUrl */ }

  const nextUrl = buildReloadUrl(currentHref, st, Date.now())
  const epoch = `reload_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  await invokeOp(st, 'eval', {
    expression: `(() => { globalThis.__vwWorkbenchReloadEpoch = ${JSON.stringify(epoch)}; setTimeout(() => { location.replace(${JSON.stringify(nextUrl)}); }, 10); return true; })()`,
    awaitPromise: false,
  }, 'act')

  const deadline = Date.now() + timeoutMs
  await new Promise((r) => setTimeout(r, 120))
  let status: StageStatus | null = null
  while (Date.now() < deadline) {
    try {
      const probe = await invokeOp(st, 'eval', {
        expression: '({ epoch: globalThis.__vwWorkbenchReloadEpoch ?? null, ready: Boolean(globalThis.__workbench || globalThis.engine?.workbench), readyState: document.readyState })',
        awaitPromise: false,
      }, 'observe')
      const val = probe?.value as { epoch: string | null; ready: boolean } | null | undefined // (What the expression above makes.)
      if (val && val.epoch !== epoch && val.ready) {
        status = await invokeTool(st, 'game_ext_workbench_status', {})
        if (status) break
      }
    } catch { /* navigating or reconnecting WebSocket */ }
    await new Promise((r) => setTimeout(r, 120))
  }
  if (!status) {
    throw new Error(`Timed out after ${timeoutMs} ms waiting for workbench page reload (session ${st.sessionId})`)
  }

  if (waitSettled) {
    await invokeOp(st, 'waitFor', { settled: true, timeoutMs: Math.max(2_000, deadline - Date.now()) }, 'observe').catch(() => null)
  }

  let restored = false
  if (restore) {
    if (prevStatus?.environment && prevStatus.environment !== status.environment) {
      await invokeTool(st, 'game_ext_workbench_env', { environment: prevStatus.environment }).catch(() => null)
    }
    if (prevStatus?.lighting?.preset) {
      await invokeTool(st, 'game_ext_workbench_lighting', { preset: prevStatus.lighting.preset }).catch(() => null)
    }
    if (st.lastLoad?.file) {
      const staged = stageLocalAsset(st, st.lastLoad.file)
      const reloadProv = st.lastLoad.provenanceUrl !== undefined ? st.lastLoad.provenanceUrl : staged.provenanceUrl
      const variant = st.lastLoad.sculpted
        ? undefined
        : (prevStatus?.asset?.variant !== undefined ? prevStatus.asset.variant : st.lastLoad.variant)
      const loadArgs = {
        url: staged.assetUrl,
        ...(reloadProv !== undefined ? { provenanceUrl: reloadProv } : {}),
        ...(st.lastLoad.type ? { type: st.lastLoad.type } : {}),
        ...(st.lastLoad.id ? { id: st.lastLoad.id } : {}),
        ...(variant !== undefined ? { variant } : {}),
        hotSwap: false,
      }
      await invokeTool(st, 'game_ext_workbench_load', loadArgs)
      if (st.lastLoad.sculpted) {
        await invokeTool(st, 'game_ext_workbench_action', {
          action: 'setSculptedDisplay',
          params: { ...st.lastLoad.sculpted, on: true, reload: true },
        })
      }
      status = await invokeTool(st, 'game_ext_workbench_status', {})
      restored = true
    }
  }

  const nowMs = Date.now()
  try {
    writeDaemonState({ ...st, lastReloadAt: nowMs })
  } catch { /* ignore */ }

  const out = {
    ok: true,
    reloadedMs: Math.round(performance.now() - t0),
    sessionId: st.sessionId,
    waited: waitSettled,
    restored,
    previousAsset: prevStatus?.asset?.id ?? null,
    asset: status?.asset?.id ?? null,
    environment: status?.environment ?? null,
    debugView: status?.debugView ?? null,
    lastReloadAt: nowMs,
  }
  if (!opts.quiet) console.log(JSON.stringify(out, null, 2))
  return out
}

function resolveBaselinePng(baselineArg: string, shotFileName: string): string | null {
  if (!baselineArg) return null
  const abs = resolve(baselineArg)
  if (!existsSync(abs)) throw new Error(`baseline path not found: ${abs}`)
  const st = statSync(abs)
  if (st.isFile()) return abs
  const cand = join(abs, shotFileName)
  return existsSync(cand) ? cand : null
}

/** Throws unless the staged asset wears the paint a shot asked for (`variant`, a name or an index): a later staging
 * step (an environment switch reloads the asset) must never silently repaint the car before the frame (#584). */
export function assertStagedVariant(asset: StagedAsset | null | undefined, variant: string | number | undefined): void {
  if (variant === undefined) return
  // A shot that names a paint the staged asset cannot show fails too: a car with no variants, or an index past them,
  // would otherwise be photographed in some other paint.
  if (!asset) throw new Error(`shot asked for variant ${JSON.stringify(variant)}, but the page reported no staged asset`)
  const variants = Array.isArray(asset.variants) ? asset.variants : []
  if (!variants.length) throw new Error(`shot asked for variant ${JSON.stringify(variant)}, but the staged asset has no paint variants`)
  const want = typeof variant === 'number' ? variant : variants.indexOf(String(variant))
  if (!Number.isInteger(want) || want < 0 || want >= variants.length) throw new Error(`unknown variant ${JSON.stringify(variant)} (asset has ${variants.join(', ')})`)
  if (asset.variant !== want) {
    throw new Error(`shot staged variant ${JSON.stringify(asset.variants![asset.variant!] ?? asset.variant)}, asked for ${JSON.stringify(asset.variants![want])}`)
  }
}

/** What `game_ext_workbench_stage_shot` is given. */
type StageArgs = Pick<ShotSpec, 'variant' | 'env' | 'scenario' | 'light' | 'hour' | 'fog' | 'rain' | 'preset' | 'at' | 'look' | 'fov'> & { rigYawDeg?: number }

async function stageShotWithFallback(st: DaemonState, stageArgs: StageArgs): Promise<StageStatus | null> {
  const keys = Object.keys(stageArgs)
  if (!keys.length) return null
  try {
    return await invokeTool(st, 'game_ext_workbench_stage_shot', stageArgs)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (!/unknown.*tool|not found|unsupported|invalid.*tool/i.test(msg)) throw err
    // Graceful fallback for older pages without `game_ext_workbench_stage_shot`.
    if (stageArgs.variant !== undefined) {
      await invokeOp(st, 'eval', { expression: `engine.workbench.setVariant(${JSON.stringify(stageArgs.variant)})` }, 'act')
    }
    if (stageArgs.env) {
      const cur = await invokeTool(st, 'game_ext_workbench_status', {})
      if (cur?.environment !== stageArgs.env) {
        await invokeTool(st, 'game_ext_workbench_env', { environment: stageArgs.env })
      }
    }
    if (stageArgs.scenario) {
      await invokeTool(st, 'game_ext_workbench_action', { action: 'stageScenario', params: { scenario: stageArgs.scenario } })
    }
    if (stageArgs.light || stageArgs.rigYawDeg !== undefined || stageArgs.hour !== undefined) {
      await invokeTool(st, 'game_ext_workbench_lighting', {
        ...(stageArgs.light ? { preset: stageArgs.light } : {}),
        ...(stageArgs.rigYawDeg !== undefined ? { rigYawDeg: stageArgs.rigYawDeg } : {}),
        ...(stageArgs.hour !== undefined ? { hour: stageArgs.hour } : {}),
      })
    }
    if (stageArgs.preset || stageArgs.at || stageArgs.look || stageArgs.fov !== undefined) {
      await invokeTool(st, 'game_ext_workbench_camera', {
        ...(stageArgs.preset ? { preset: stageArgs.preset } : {}),
        ...(stageArgs.at ? { at: stageArgs.at } : {}),
        ...(stageArgs.look ? { look: stageArgs.look } : {}),
        ...(stageArgs.fov !== undefined ? { fov: stageArgs.fov } : {}),
      })
    }
    // What the page now stages, so the shot can check its paint as on the one-call path.
    return await invokeTool(st, 'game_ext_workbench_status', {})
  }
}

/** A shot's `paint`, `r,g,b` or `[r, g, b]` in linear 0..1, or null for none; anything else throws. */
export function parsePaint(raw: string | readonly unknown[] | null | undefined): number[] | null {
  if (raw === undefined || raw === null) return null
  const parts = Array.isArray(raw) ? raw : String(raw).split(',')
  // An empty or missing channel is no 0: `,,` and [null, null, null] are malformed, not black.
  const rgb = parts.map((v) => (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '') ? Number(v) : NaN))
  if (rgb.length !== 3 || rgb.some((v) => !Number.isFinite(v) || v < 0 || v > 1)) throw new Error(`--paint must be r,g,b in linear 0..1 (got ${JSON.stringify(raw)})`)
  return rgb
}

/** A shot's `lamps`, `head,brake` or `[head, brake]` (head 0..2, brake 0..1.5), or null for none. */
export function parseLamps(raw: string | readonly unknown[] | null | undefined): { head: number; brake: number } | null {
  if (raw === undefined || raw === null) return null
  const parts = Array.isArray(raw) ? raw : String(raw).split(',')
  if (parts.length < 1 || parts.length > 2) throw new Error(`--lamps must be head[,brake] (got ${JSON.stringify(raw)})`)
  const vals = parts.map((v) => (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '') ? Number(v) : NaN))
  if (vals.some((v) => !Number.isFinite(v) || v < 0 || v > 4)) throw new Error(`--lamps values must be 0..4 (got ${JSON.stringify(raw)})`)
  return { head: vals[0], brake: vals[1] ?? 0 }
}

async function cmdShot(opts: ShotOptions = {}): Promise<ShotInfo> {
  const st = opts.st ?? readDaemonState()
  const outFile = resolve(opts.out ?? positionals[1] ?? '')
  if (!outFile) throw new Error('shot requires <out.png>')
  const t0 = performance.now()
  const variant = opts.variant ?? flag('variant')
  const env = opts.env ?? flag('env')
  const scenario = opts.scenario ?? flag('scenario')
  const lightPreset = opts.light ?? flag('light')
  const rigYaw = opts.rigYawDeg ?? flag('rig-yaw')
  const hour = opts.hour ?? flag('hour')
  const fogVal = opts.fog ?? flag('fog')
  const rainVal = opts.rain ?? flag('rain')
  const SCENARIO_DEFAULT_PRESET: Readonly<Record<string, string>> = {
    'night-front': 'night-front',
    'night-braking': 'night-braking',
    'sliced-engine': 'engine-bay',
    'crashed-fl': 'close-front-left',
    wreck: 'wreck-front',
    'driver-seat': 'seat',
  }
  const preset = opts.preset ?? flag('preset') ?? (scenario && !opts.at && !flag('at') && !opts.look && !flag('look') ? SCENARIO_DEFAULT_PRESET[scenario] : undefined)
  const atRaw = opts.at ?? flag('at')
  const lookRaw = opts.look ?? flag('look')
  const fov = opts.fov ?? flag('fov')
  const stageArgs: StageArgs = {
    ...(variant !== undefined ? { variant } : {}),
    ...(env ? { env } : {}),
    ...(scenario ? { scenario } : {}),
    ...(lightPreset ? { light: lightPreset } : {}),
    ...(rigYaw !== undefined ? { rigYawDeg: Number(rigYaw) } : {}),
    ...(hour !== undefined ? { hour: Number(hour) } : {}),
    ...(fogVal !== undefined ? { fog: Number(fogVal) } : {}),
    ...(rainVal !== undefined ? { rain: Number(rainVal) } : {}),
    ...(preset ? { preset } : {}),
    ...(atRaw ? { at: Array.isArray(atRaw) ? atRaw : String(atRaw).split(',').map(Number) } : {}),
    ...(lookRaw ? { look: Array.isArray(lookRaw) ? lookRaw : String(lookRaw).split(',').map(Number) } : {}),
    ...(fov !== undefined ? { fov: Number(fov) } : {}),
  }
  // Env-probe cubemap face size (#584): rebuilt on the page, swapped in and warmed on the next frame.
  const probeSizeRaw = opts.probeSize ?? flag('probe-size')
  let envProbeSize: number | null = null
  if (probeSizeRaw !== undefined) {
    const n = Number(probeSizeRaw)
    if (![64, 128, 256].includes(n)) throw new Error(`--probe-size must be 64, 128 or 256 (got ${probeSizeRaw})`)
    const set = await invokeOp(st, 'eval', { expression: `engine.setEnvProbeSize(${n})`, awaitPromise: true }, 'act')
    if (set?.value !== n) throw new Error(`engine.setEnvProbeSize(${n}) returned ${JSON.stringify(set?.value)} (no env probe on this page?)`)
    envProbeSize = n
  }
  // Crash shape (#584): set on every shot, so a warm page never carries the last shot's mode into an A/B.
  const crashMode = String(opts.crashMode ?? flag('crash-mode') ?? 'field')
  if (crashMode !== 'field') throw new Error(`--crash-mode must be field (legacy 6-dent mode removed in #1147; got ${crashMode})`)
  const crashSet = await invokeOp(st, 'eval', { expression: `engine.setCrashMode(${JSON.stringify(crashMode)})` }, 'act')
  if (crashSet?.value !== crashMode) throw new Error(`engine.setCrashMode(${crashMode}) returned ${JSON.stringify(crashSet?.value)} (reload the page?)`)
  // The strobes (#584), pinned on every shot like the two above: the page draws this mask, never the clock's, so a
  // frame does not depend on when it was taken. A spec that names none pins them dark.
  const strobe = strobePhase(opts.strobe ?? flag('strobe'))
  const lampMask = strobeMask(strobe)
  const lampSet = await invokeOp(st, 'eval', { expression: `engine.setLampPhases(${lampMask})` }, 'act')
  if (lampSet?.value !== lampMask) throw new Error(`engine.setLampPhases(${lampMask}) returned ${JSON.stringify(lampSet?.value)} (reload the page?)`)
  const stagedStatus = await stageShotWithFallback(st, stageArgs)
  assertStagedVariant(stagedStatus?.asset, variant)
  // A paint colour over the staged variant (#938), linear RGB 0..1: the tint a Valet car spawns with. Set after the
  // variant (staging a variant writes the tint), and put back on every other shot of a hero, like the pins above.
  // `--paint` with no colour after it is a mistake, not a shot in the staged paint.
  if (opts.paint === undefined && hasFlag('paint') && flag('paint') === undefined) throw new Error('--paint needs r,g,b in linear 0..1')
  const paint = parsePaint(opts.paint ?? flag('paint'))
  if (opts.lamps === undefined && hasFlag('lamps') && flag('lamps') === undefined) throw new Error('--lamps needs head[,brake]')
  const lamps = parseLamps(opts.lamps ?? flag('lamps'))
  // A shot that stages nothing gets no status back: ask for it, so its hero's paint is put back all the same.
  const renderer = (stagedStatus ?? await invokeTool(st, 'game_ext_workbench_status', {}))?.asset?.renderer
  const isMeshRenderer = renderer === 'sculpted'
  if (paint || isMeshRenderer) {
    const painted = await invokeTool(st, 'game_ext_workbench_action', { action: 'setPaint', params: paint ? { colour: paint, material: null } : { reset: true } })
    if (paint && !painted?.ok) throw new Error(`setPaint ${JSON.stringify(paint)} painted nothing: ${JSON.stringify(painted)}`)
  }
  if (lamps || isMeshRenderer) {
    await invokeTool(st, 'game_ext_workbench_action', { action: 'setLamps', params: lamps ?? { head: 0, brake: 0 } })
  }
  if (isMeshRenderer || hasFlag('doors') || opts.doors !== undefined) {
    const angles = opts.doors ?? flag('doors', hasFlag('doors') ? '' : '0,0')
    const pair = String(angles).split(',')
    if (pair.length !== 2 || pair.some(v => !v.trim() || !Number.isFinite(Number(v)))) throw new Error('--doors needs leftRad,rightRad')
    const [left, right] = pair.map(Number)
    const result = await invokeTool(st, 'game_ext_workbench_action', { action: 'setDoors', params: { left, right } })
    if (!result?.ok) throw new Error('Could not pose front doors')
  }
  const mode = opts.debug ?? flag('debug', 'color')
  const capture = () => invokeOp(st, 'frame', { mode }, 'observe')
  const frame = await capture().catch(error => {
    // Retake a read-only frame if the bridge closed the transport mid-PNG.
    // The staging operations above may mutate the car and are never replayed.
    if (error?.cause?.code !== 'UND_ERR_SOCKET') throw error
    return capture()
  })
  const b64 = String(frame.imageBase64 ?? '').replace(/^data:image\/png;base64,/, '')
  if (!b64) throw new Error('empty image from warm workbench session')

  let pngBuf = Buffer.from(b64, 'base64')
  let outSize = [frame.width, frame.height]
  const cropSpec = opts.crop ?? flag('crop')
  let cropRect: Rect | null = null
  const fullDecoded = readPng(pngBuf)
  let afterDecoded = fullDecoded
  if (cropSpec) {
    cropRect = parseCropRect(cropSpec, afterDecoded.width, afterDecoded.height)
    afterDecoded = cropRgbaImage(afterDecoded, cropRect)
    pngBuf = writePng(afterDecoded.width, afterDecoded.height, afterDecoded.data)
    outSize = [afterDecoded.width, afterDecoded.height]
  }

  mkdirSync(dirname(outFile), { recursive: true })
  writeFileSync(outFile, pngBuf)

  const shotName = opts.shotName ?? opts.name ?? basename(outFile, extname(outFile))
  const allowBlank = Boolean(opts.allowBlank ?? hasFlag('allow-blank'))
  const luma = assertNonBlankFrame(afterDecoded, { shotName, allowBlank })

  const wantAutoCrops = Boolean(opts.crops ?? hasFlag('crops'))
  let roiTiles: RoiTile[] = []
  let cropsMap: Record<string, string> | null = null
  let contactSheetPath: string | null = null
  if (wantAutoCrops) {
    const cropsDir = resolve(opts.cropsDir ?? join(dirname(outFile), 'crops'))
    const assetId = opts.assetId ?? flag('id')
    if (!assetId) throw new Error(`--crops for "${shotName}" needs the hero it was taken of (--id <id>): crops are per car`)
    roiTiles = extractAndWriteShotRoiCrops(fullDecoded, assetId, shotName, cropsDir)
    // A car whose lamps draw no amber is warned about an amber headlamp crop (#584); the scorecard's lamp-amber gate
    // is the result, so the run goes on and writes it.
    for (const tile of roiTiles) {
      const share = amberGate(assetId, tile.roi, tile.img)
      if (amberOver(share)) console.error(`warning: hero "${assetId}" crop ${tile.roi} draws ${(share! * 100).toFixed(2)}% amber; its lamps (sf/hero-vehicles.ts) have no brow and white side lenses (the lamp-amber gate reports it)`)
    }
    if (roiTiles.length) {
      cropsMap = Object.fromEntries(roiTiles.map((t) => [t.roi, t.path]))
      if (!opts.deferContactSheet) {
        const sheet = buildContactSheetRgba(roiTiles)
        if (sheet) {
          contactSheetPath = join(cropsDir, 'contact-sheet.png')
          writeFileSync(contactSheetPath, writePng(sheet.width, sheet.height, sheet.data))
        }
      }
    }
  }

  const baselineArg = opts.baseline ?? flag('baseline')
  let diffInfo: ShotDiff | null = null
  if (baselineArg) {
    const basePngPath = resolveBaselinePng(baselineArg, basename(outFile))
    if (basePngPath) {
      let baseImg = readPng(readFileSync(basePngPath))
      const afterImg = afterDecoded
      if (cropRect && baseImg.width === frame.width && baseImg.height === frame.height) {
        baseImg = cropRgbaImage(baseImg, cropRect)
      }
      const cmp = compareAndBuildDiffPng(baseImg, afterImg)
      let diffPath: string | null = null
      if (cmp.diffPng) {
        const ext = extname(outFile) || '.png'
        diffPath = `${outFile.slice(0, outFile.length - ext.length)}.diff.png`
        writeFileSync(diffPath, cmp.diffPng)
      }
      diffInfo = {
        baseline: basePngPath,
        mae: cmp.mae,
        rmse: cmp.rmse,
        changedPixels: cmp.changedPixels,
        changedPct: cmp.changedPct,
        changedBbox: cmp.changedBbox,
        diffPath,
      }
    }
  }

  // Prove the capture used the asked probe: the page's own stats, read after the frame.
  let envProbe: EnvProbeStats | null = null
  if (envProbeSize) {
    envProbe = ((await invokeOp(st, 'eval', { expression: 'engine.envProbe.stats()', awaitPromise: false }, 'observe'))?.value ?? null) as EnvProbeStats | null
    if (envProbe?.size !== envProbeSize || !envProbe?.warmed) throw new Error(`env probe is ${JSON.stringify(envProbe)} after asking for ${envProbeSize}`)
  }

  // The camera the frame was taken with and the screen it was taken on (#584): a shot depends on the car and its spec
  // alone, and this is what a run on another host is compared with (sf/pose-diff.ts).
  const camera = ((await invokeOp(st, 'eval', { expression: 'engine.shotCamera()', awaitPromise: false }, 'observe').catch(() => null))?.value ?? null) as FrameCamera | null
  // What the frame drew of the crash: the page's own record of its last grid.
  const crash = ((await invokeOp(st, 'eval', { expression: 'engine.crash.status()', awaitPromise: false }, 'observe'))?.value ?? null) as ShotInfo['crash'] | null
  const ms = Math.round(performance.now() - t0)
  const info: ShotInfo = {
    ok: true,
    out: outFile,
    mode: frame.mode,
    crashMode,
    strobe: { phase: strobe, mask: lampMask },
    ...(preset ? { preset } : {}),
    ...(variant !== undefined ? { variant: typeof variant === 'number' ? stagedStatus?.asset?.variants?.[variant] ?? variant : variant } : {}),
    ...(paint ? { paint } : {}),
    camera,
    ...(stagedStatus?.staged?.seatSettled !== undefined && stagedStatus.staged.seatSettled !== null ? { seatSettled: stagedStatus.staged.seatSettled } : {}),
    ...(typeof stagedStatus?.staged?.seatEyeDelta === 'number' ? { seatEyeDelta: stagedStatus.staged.seatEyeDelta } : {}),
    ...(crash?.impacts ? { crash } : {}),
    size: outSize,
    luma,
    ...(cropRect ? { crop: cropRect } : {}),
    ...(cropsMap ? { crops: cropsMap } : {}),
    ...(contactSheetPath ? { contactSheet: contactSheetPath } : {}),
    ...(diffInfo ? { diff: diffInfo } : {}),
    ...(envProbe ? { envProbe } : {}),
    ...(opts.returnRoiTiles ? { _roiTiles: roiTiles, _stagedAsset: stagedStatus?.asset ?? null } : {}),
    ms,
  }
  if (!opts.quiet) console.log(JSON.stringify(info))
  return info
}

async function cmdPick(opts: PickOptions = {}) {
  const st = opts.st ?? readDaemonState()
  const boxRaw = opts.box ?? flag('box')
  let toolArgs: { box?: number[]; grid?: number; u?: number; v?: number }
  if (boxRaw) {
    const coords = Array.isArray(boxRaw) ? boxRaw.map(Number) : String(boxRaw).split(',').map(Number)
    if (coords.length !== 4 || coords.some((n) => !Number.isFinite(n))) {
      throw new Error(`Invalid --box "${boxRaw}". Expected u0,v0,u1,v1`)
    }
    const grid = Number(opts.grid ?? flag('grid', '5'))
    toolArgs = { box: coords, grid }
  } else {
    const u = Number(opts.u ?? positionals[1] ?? 0.5)
    const v = Number(opts.v ?? positionals[2] ?? 0.5)
    toolArgs = { u, v }
  }
  const res = await invokeTool(st, 'game_ext_workbench_pick', toolArgs)
  if (!opts.quiet) console.log(JSON.stringify(res, null, 2))
  return res
}

async function cmdKnobs(opts: KnobOptions = {}) {
  const st = opts.st ?? readDaemonState()
  const reset = Boolean(opts.reset ?? hasFlag('reset'))
  const getOnly = Boolean(opts.get ?? hasFlag('get'))
  let payload: { action: 'reset' | 'get' | 'patch'; reset?: true; patch?: unknown }
  if (reset) {
    payload = { action: 'reset', reset: true }
  } else if (getOnly) {
    payload = { action: 'get' }
  } else if (opts.patch && typeof opts.patch === 'object') {
    payload = { action: 'patch', patch: opts.patch }
  } else {
    const raw = opts.raw ?? positionals[1]
    if (!raw) {
      payload = { action: 'get' }
    } else {
      const parsed = typeof raw === 'string' ? loadJsonArg(raw) : raw
      payload = { action: 'patch', patch: parsed }
    }
  }
  const res = await invokeTool(st, 'game_ext_workbench_knobs', payload)
  if (!opts.quiet) console.log(JSON.stringify(res, null, 2))
  return res
}

async function cmdSweep(opts: SweepOptions = {}) {
  const knob = String(opts.knob ?? flag('knob', '')).trim()
  const valuesRaw = opts.values ?? flag('values', '')
  const shotName = String(opts.shot ?? flag('shot', 'podium-white-3q')).trim()
  const outDir = resolve(opts.out ?? flag('out', join(DEFAULT_RENDERS_DIR, `sweep-${knob || 'knob'}-${Date.now()}`)))
  const cropSpec = opts.crop ?? flag('crop')
  if (!knob) throw new Error('sweep requires --knob <name>')
  const values = (Array.isArray(valuesRaw) ? valuesRaw : String(valuesRaw).split(','))
    .map((s) => Number(String(s).trim()))
    .filter((n) => Number.isFinite(n))
  if (!values.length) throw new Error('sweep requires --values v1,v2,...')

  const { st } = await ensureDaemonHealthy({ noReload: hasFlag('no-reload'), restoreOnReload: true })
  // Ensure canonical asset is loaded if stage is currently empty.
  const status = await invokeTool(st, 'game_ext_workbench_status', {})
  if (!status?.asset) {
    const defaultAsset = join(st.workbenchDir ?? DEFAULT_ASSETS_DIR, 'suv.json')
    if (!existsSync(defaultAsset)) {
      throw new Error(`No asset loaded and ${defaultAsset} not found. Load an existing asset with node engine/sf/workbench.ts load <fileOrUrl>.`)
    }
    await cmdLoad({ st, file: defaultAsset, id: 'suv', hotSwap: false, quiet: true })
  }

  let shotSpec: ShotSpec & { name: string }
  try {
    shotSpec = resolveWorkbenchShot(shotName)
  } catch {
    shotSpec = { name: shotName, preset: shotName }
  }

  mkdirSync(outDir, { recursive: true })
  const t0 = performance.now()
  const results: (ShotInfo & { value: number })[] = []
  try {
    // Stage shot environment/scenario/lighting/camera once in one batched call before sweeping knob values.
    await stageShotWithFallback(st, {
      ...(shotSpec.env ? { env: shotSpec.env } : {}),
      ...(shotSpec.scenario ? { scenario: shotSpec.scenario } : {}),
      ...(shotSpec.light ? { light: shotSpec.light } : {}),
      ...(shotSpec.hour !== undefined ? { hour: Number(shotSpec.hour) } : {}),
      ...(shotSpec.preset ? { preset: shotSpec.preset } : {}),
    })

    let baselinePath: string | null = null
    for (let i = 0; i < values.length; i++) {
      const val = values[i]
      await cmdKnobs({ st, patch: { [knob]: val }, quiet: true })
      const valTag = String(val).replace(/[^a-zA-Z0-9._-]+/g, '_')
      const outFile = join(outDir, `${shotSpec.name}-${knob}-${valTag}.png`)
      const info = await cmdShot({
        st,
        out: outFile,
        crop: cropSpec,
        ...(baselinePath ? { baseline: baselinePath } : {}),
        quiet: true,
      })
      if (i === 0) baselinePath = outFile
      await checkSessionHealth(st, `sweep:${knob}=${val}`)
      results.push({ value: val, ...info })
    }
  } finally {
    await cmdKnobs({ st, reset: true, quiet: true }).catch(() => {})
  }

  const summary = {
    ok: true,
    git: gitStamp(),
    knob,
    shot: shotSpec.name,
    crop: cropSpec ?? null,
    outDir,
    totalMs: Math.round(performance.now() - t0),
    results,
  }
  writeFileSync(join(outDir, 'sweep.json'), JSON.stringify(summary, null, 2))
  console.log(JSON.stringify(summary, null, 2))
  return summary
}

/** A baked car's seams, as sf/trim-guard.ts finds them. */
interface SeamAudit { asset: string; ok: boolean; counts: Record<string, number>; summary: string }

async function cmdCheck() {
  const t0 = performance.now()
  const noStart = hasFlag('no-start')
  const { st, autoStarted, autoReloaded } = noStart
    ? { st: readDaemonState(), autoStarted: false, autoReloaded: false }
    : await ensureDaemonHealthy({
      noReload: hasFlag('no-reload'),
      restoreOnReload: true,
    })
  const health = await checkSessionHealth(st, 'check')
  const asset = (await invokeTool(st, 'game_ext_workbench_status', {}))?.asset

  let staticChecks: { typecheck: 'ok'; seamAudit: SeamAudit | null } | null = null
  if (hasFlag('static')) {
    const tsc = spawnSync('npm', ['--prefix', ENGINE_ROOT, 'run', 'typecheck'], { encoding: 'utf8' })
    if (tsc.status !== 0) {
      throw new Error(`Static typecheck failed (exit ${tsc.status}):\n${tsc.stdout}\n${tsc.stderr}`)
    }
    const suvPath = join(st.workbenchDir ?? DEFAULT_ASSETS_DIR, 'suv.json')
    let seamAudit: SeamAudit | null = null
    if (existsSync(suvPath)) {
      const { auditBakedCarSeams }: typeof import('./trim-guard.ts') = await import(join(here, 'trim-guard.ts'))
      const report = auditBakedCarSeams(JSON.parse(readFileSync(suvPath, 'utf8')))
      seamAudit = { asset: suvPath, ok: report.ok, counts: report.counts, summary: report.summary }
    }
    staticChecks = { typecheck: 'ok', seamAudit }
  }

  const out = {
    ok: true,
    worktreeRoot: WORKTREE_ROOT,
    statePath,
    workbenchDir: st.workbenchDir,
    sessionId: st.sessionId,
    autoStarted,
    autoReloaded,
    health,
    ...(staticChecks ? { staticChecks } : {}),
    renderer: asset?.renderer ?? null,
    heroMesh: asset?.heroMesh ?? null,
    ms: Math.round(performance.now() - t0),
  }
  console.log(JSON.stringify(out, null, 2))
  return out
}

async function cmdRun() {
  const t0 = performance.now()
  const suiteArg = positionals[1] ?? 'richter-all'
  const shotFilter = flag('shots')
  const resolved = resolveWorkbenchSuite(suiteArg, shotFilter)
  const outDir = resolve(flag('out', join(DEFAULT_RENDERS_DIR, `${resolved.suite}-${Date.now()}`)))
  if (hasFlag('bake') || hasFlag('bake-hero')) return cmdBake()
  const wantAutoCrops = hasFlag('crops')
  const refsArg = flag('refs')
  const glbPath = resolve(flag('glb', resolved.glb || DEFAULT_HERO_GLB))
  const baselineArg = flag('baseline')
  const cropSpec = flag('crop')
  const knobsArg = flag('knobs')
  const noReload = hasFlag('no-reload')

  const { st, autoStarted, autoReloaded } = await ensureDaemonHealthy({ noReload, restoreOnReload: false })
  // A daemon this run started is stopped when it ends, however it ends (#584: idle daemons held both GPU turns and
  // starved other lanes' captures); `--keep` leaves it warm for the next run.
  try {
    return await runWith(st, { t0, resolved, outDir, wantAutoCrops, refsArg, glbPath, baselineArg, cropSpec, knobsArg, autoStarted, autoReloaded })
  } finally {
    if (autoStarted && !hasFlag('keep')) {
      let live = st
      try { live = JSON.parse(readFileSync(statePath, 'utf8')) } catch { /* gone already */ }
      await stopDaemonProcess(live)
      console.error(`workbench: stopped the daemon this run started (pid ${live.pid}); --keep leaves it running`)
    }
  }
}

/** A car's scorecard, as much as is read here. */
interface Scorecard { counts: Record<string, number>; exit: number }
/** What is used of sf/gates/run.ts: a directory it is not given leaves the gates that read it unmeasured. */
interface GateRunner {
  runGates(asked: { id: string; bakeDir?: string | null; captureDir?: string | null; oracleDir?: string | null; strict?: boolean }): Promise<Scorecard>
  writeScorecard(outDir: string, card: Scorecard): { json: string; text: string }
  scorecardText(card: Scorecard): string
}

/** What `cmdRun` read off the command line, and the daemon it found. */
interface RunSetup {
  t0: number
  resolved: ResolvedSuite
  outDir: string
  wantAutoCrops: boolean
  refsArg: string | undefined
  glbPath: string
  baselineArg: string | undefined
  cropSpec: string | undefined
  knobsArg: string | undefined
  autoStarted: boolean
  autoReloaded: boolean
}

async function runWith(st: DaemonState, { t0, resolved, outDir, wantAutoCrops, refsArg, glbPath, baselineArg, cropSpec, knobsArg, autoStarted, autoReloaded }: RunSetup): Promise<RunManifest> {
  const assetDir = resolve(st.workbenchDir ?? DEFAULT_ASSETS_DIR)
  const assetPath = join(assetDir, `${resolved.assetId}.json`)
  const provJsonPath = join(assetDir, `${resolved.assetId}.prov.json`)
  const provBinPath = join(assetDir, `${resolved.assetId}.prov.bin`)

  if (!existsSync(assetPath)) throw new Error(`Suite needs an existing asset at ${assetPath}.`)
  const allowBlankRun = hasFlag('allow-blank')
  const firstEnv = resolved.shots[0]?.env
  if (firstEnv) {
    const activeEnv = (await invokeTool(st, 'game_ext_workbench_status', {}))?.environment ?? 'podium'
    if (firstEnv !== activeEnv) {
      await invokeTool(st, 'game_ext_workbench_env', { environment: firstEnv })
    }
  }

  await cmdLoad({ st, file: assetPath, id: resolved.assetId, hotSwap: false, quiet: true })

  if (knobsArg) {
    await cmdKnobs({ st, patch: loadJsonArg(knobsArg) as KnobPatch, quiet: true })
  }

  mkdirSync(outDir, { recursive: true })
  const cropsDir = join(outDir, 'crops')
  const allRoiTiles: RoiTile[] = []
  const allCropsMap: Record<string, string> = {}
  let contactSheetPath: string | null = null
  let refCompareInfo: RefCompare | null = null
  let scorecardInfo: ScorecardInfo | null = null
  const rendered: RunShot[] = []
  const saveRun = () => {
    const manifest: RunManifest = {
      ok: rendered.length === resolved.shots.length,
      git: gitStamp(),
      suite: resolved.suite,
      assetId: resolved.assetId,
      assetPath,
      outDir,
      autoStarted,
      autoReloaded,
      baked: false,
      renderer: rendered[0]?.renderer,
      heroMesh: rendered[0]?.heroMesh ?? null,
      shotCount: rendered.length,
      ...(wantAutoCrops ? { crops: allCropsMap, contactSheet: contactSheetPath } : {}),
      ...(refCompareInfo?.path ? { refCompare: refCompareInfo.path, refComparePairs: refCompareInfo.pairs.length } : {}),
      ...(scorecardInfo ? { scorecard: scorecardInfo } : {}),
      totalMs: Math.round(performance.now() - t0),
      shots: rendered,
    }
    writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2))
    return manifest
  }
  saveRun()
  // Isolate paint variants across sequential suite shots: shots that omit `variant`
  // reset cleanly to `'white'` (or the asset's default variant) instead of inheriting
  // an adjacent black/navy/green shot's paint.
  let suiteDefaultVariant: string | undefined
  try {
    const cur = await invokeTool(st, 'game_ext_workbench_status', {})
    const vars = cur?.asset?.variants
    if (Array.isArray(vars) && vars.length) {
      suiteDefaultVariant = vars.includes('white') ? 'white' : vars[0]
    }
  } catch { /* non-variant asset */ }
  for (const shot of resolved.shots) {
    const outFile = join(outDir, `${shot.name}.png`)
    const { _roiTiles, _stagedAsset, ...info } = await cmdShot({
      st,
      out: outFile,
      shotName: shot.name,
      assetId: resolved.assetId,
      allowBlank: shot.allowBlank ?? allowBlankRun,
      env: shot.env,
      light: shot.light,
      hour: shot.hour,
      fog: shot.fog,
      rain: shot.rain,
      scenario: shot.scenario,
      preset: shot.preset,
      at: shot.at,
      look: shot.look,
      fov: shot.fov,
      variant: shot.variant ?? suiteDefaultVariant,
      paint: shot.paint,
      strobe: shot.strobe,
      probeSize: shot.probeSize,
      debug: shot.debug,
      crop: shot.crop ?? cropSpec,
      crops: wantAutoCrops,
      cropsDir,
      deferContactSheet: true,
      returnRoiTiles: true,
      baseline: baselineArg,
      quiet: true,
    })
    if (Array.isArray(_roiTiles) && _roiTiles.length) {
      for (const t of _roiTiles) {
        allRoiTiles.push(t)
        allCropsMap[t.roi] = t.path
      }
    }
    const health = await checkSessionHealth(st, `run:${shot.name}`)
    const asset = _stagedAsset ?? (await invokeTool(st, 'game_ext_workbench_status', {}))?.asset
    rendered.push({ name: shot.name, ...info, health, renderer: asset?.renderer })
    saveRun()
    console.error(`Captured ${shot.name} (${rendered.length}/${resolved.shots.length})`)
  }

  // Let the page's strobes follow the clock again for whoever uses it next.
  await invokeOp(st, 'eval', { expression: 'engine.setLampPhases(null)' }, 'act').catch(() => null)

  if (wantAutoCrops && allRoiTiles.length) {
    const sheet = buildContactSheetRgba(allRoiTiles)
    if (sheet) {
      mkdirSync(cropsDir, { recursive: true })
      contactSheetPath = join(cropsDir, 'contact-sheet.png')
      writeFileSync(contactSheetPath, writePng(sheet.width, sheet.height, sheet.data))
    }
  }

  if (refsArg) {
    refCompareInfo = generateRefCompareFromDir(refsArg, outDir, cropsDir)
  }

  // Every `<id>-all` run ends with the output gates' scorecard (#584). The diff oracle that fed some of them was
  // retired with the Gen 2 bake (#1601), so those gates read `--oracle <dir>` or stay unmeasured; `--no-gates` skips all.
  if (/-all$/.test(resolved.suite) && !hasFlag('no-gates')) {
    const oracleDir = flag('oracle') ? resolve(flag('oracle')!) : null
    const { runGates, writeScorecard, scorecardText } = await import('./gates/run.ts') as GateRunner
    const card = await runGates({ id: resolved.assetId, bakeDir: assetDir, captureDir: outDir, oracleDir, strict: hasFlag('strict') })
    scorecardInfo = { ...writeScorecard(outDir, card), counts: card.counts, exit: card.exit }
    console.error(scorecardText(card))
    process.exitCode = card.exit
  }

  const manifest = saveRun()
  // A run whose manifest does not say how its strobes and seat eye were pinned fails (sf/capture-pins.ts).
  const pinProblems = capturePinProblems(manifest, { id: resolved.assetId })
  if (pinProblems.length) {
    console.error(`capture pins: ${pinProblems.join('; ')}`)
    process.exitCode = 1
  }
  console.log(JSON.stringify(manifest, null, 2))
  return manifest
}

async function cmdState(opts: StateOptions = {}) {
  const st = opts.st ?? readDaemonState()
  const action = opts.action ?? positionals[1]
  if (!action) throw new Error('state requires <action> [jsonParams]')
  const params = opts.params ?? (positionals[2] ? JSON.parse(positionals[2]) : {})
  const res = await invokeTool(st, 'game_ext_workbench_action', { action, params })
  console.log(JSON.stringify(res, null, 2))
  return res
}

async function cmdMask(opts: MaskOptions = {}) {
  if (opts.rebake || opts.swap || hasFlag('swap') || flag('glb')) return cmdBake()
  const maskDir = resolve(opts.maskDir ?? positionals[1] ?? '')
  const view = opts.view ?? positionals[2]
  const op = opts.op ?? positionals[3]
  const cls = opts.cls ?? flag('class')
  if (!maskDir || !view || !op || cls === undefined) {
    throw new Error('mask requires <maskDir> <view> <op> --class <cls>')
  }
  const parseNums = (s: string | undefined) => String(s).split(',').map(Number)
  const parsePts = (s: string | undefined) => String(s).split(';').filter(Boolean).map((p) => p.split(',').map(Number))
  const body = {
    maskDir,
    view,
    op,
    cls: /^\d+$/.test(String(cls)) ? Number(cls) : String(cls),
    ...(opts.rect ?? flag('rect') ? { rect: opts.rect ?? parseNums(flag('rect')) } : {}),
    ...(opts.circle ?? flag('circle') ? { circle: opts.circle ?? parseNums(flag('circle')) } : {}),
    ...(opts.polygon ?? opts.points ?? flag('points') ? { polygon: opts.polygon ?? opts.points ?? parsePts(flag('points')) } : {}),
    ...(opts.seed ?? opts.start ?? flag('start') ? { seed: opts.seed ?? opts.start ?? parseNums(flag('start')) } : {}),
  }

  let running: DaemonState | null = null
  try { running = readDaemonState() } catch { /* offline mask fallback */ }
  if (running) {
    const res = await callJson(`${running.serverUrl}/workbench/mask`, null, body)
    console.log(JSON.stringify(res, null, 2))
    return res
  }

  const { patchSemanticMask }: typeof import('./asset-masks.ts') = await import(join(here, 'asset-masks.ts'))
  const res: object = patchSemanticMask(maskDir, body)
  console.log(JSON.stringify({ ok: true, ...res }, null, 2))
  return res
}

async function cmdLight(opts: LightOptions = {}) {
  const st = opts.st ?? readDaemonState()
  const raw = opts.preset ?? positionals[1]
  let patch: Omit<StudioLightingPatch, 'preset'> & { preset?: string } = {}
  if (raw) {
    if (typeof raw === 'string' && raw.trim().startsWith('{')) patch = JSON.parse(raw)
    else patch = { preset: raw }
  }
  const rigYaw = opts.rigYawDeg ?? flag('rig-yaw')
  const sunAz = opts.sunAzimuthDeg ?? flag('sun-az')
  const sunEl = opts.sunElevationDeg ?? flag('sun-el')
  const gloss = opts.floorGloss ?? flag('gloss')
  const darkVoid = opts.darkBackdrop ?? flag('void')
  const overcast = opts.overcast ?? flag('overcast')
  const fogVal = opts.fog ?? flag('fog')
  const hour = opts.hour ?? flag('hour')
  if (rigYaw !== undefined) patch.rigYawDeg = Number(rigYaw)
  if (sunAz !== undefined) patch.sunAzimuthDeg = Number(sunAz)
  if (sunEl !== undefined) patch.sunElevationDeg = Number(sunEl)
  if (gloss !== undefined) patch.floorGloss = Number(gloss)
  if (darkVoid !== undefined) { patch.darkBackdrop = Number(darkVoid); patch.envDim = Number(darkVoid) }
  if (overcast !== undefined) patch.overcast = Number(overcast)
  if (fogVal !== undefined) patch.fog = Number(fogVal)
  if (hour !== undefined) patch.hour = Number(hour)
  const res = await invokeTool(st, 'game_ext_workbench_lighting', patch)
  console.log(JSON.stringify(res, null, 2))
  return res
}

async function cmdEnv(opts: EnvOptions = {}) {
  const st = opts.st ?? readDaemonState()
  const environment = opts.environment ?? positionals[1] ?? 'podium'
  const res = await invokeTool(st, 'game_ext_workbench_env', { environment })
  console.log(JSON.stringify(res, null, 2))
  return res
}

async function cmdBatch() {
  const specFile = resolve(positionals[1] ?? '')
  if (!specFile || !existsSync(specFile)) throw new Error('batch requires an existing <spec.json>')
  const steps: BatchStep[] = JSON.parse(readFileSync(specFile, 'utf8'))
  if (!Array.isArray(steps)) throw new Error('batch spec must be a JSON array')
  for (const step of steps) {
    switch (step.op) {
      case 'reload': await cmdReload(step); break
      case 'bake': await cmdBake(step); break
      case 'load': await cmdLoad(step); break
      case 'shot': await cmdShot(step); break
      case 'pick': await cmdPick(step); break
      case 'knobs': {
        const { op: _op, reset, get, patch, ...direct } = step
        await cmdKnobs({
          reset: Boolean(reset),
          get: Boolean(get),
          patch: patch ?? (Object.keys(direct).length ? direct : undefined),
        })
        break
      }
      case 'state': case 'action': await cmdState(step); break
      case 'mask': await cmdMask(step); break
      case 'debug': {
        const st = readDaemonState()
        await invokeTool(st, 'game_ext_workbench_debug_view', { mode: step.mode })
        break
      }
      case 'camera': {
        const st = readDaemonState()
        await invokeTool(st, 'game_ext_workbench_camera', step)
        break
      }
      case 'lighting': case 'light': {
        const st = readDaemonState()
        const { op: _op, ...patch } = step
        await invokeTool(st, 'game_ext_workbench_lighting', patch)
        break
      }
      case 'env': {
        const st = readDaemonState()
        await invokeTool(st, 'game_ext_workbench_env', { environment: step.environment ?? 'podium' })
        break
      }
      default:
        throw new Error(`unknown batch step op "${(step as { op: unknown }).op}"`)
    }
  }
}

/** Evaluates an expression on the warm page and returns its value, with room for long GPU work. */
async function evalPage(st: DaemonState, expression: string, timeoutMs = 180_000): Promise<unknown> {
  const res = await callJson(`${st.studioUrl}/studio/api/game/invoke`, st.secret, {
    sessionId: st.sessionId, agentId: 'workbench-cli', access: 'act', op: 'eval', timeoutMs,
    params: { expression, awaitPromise: true },
  })
  return (res!.result as OpAnswers['eval'])?.value
}

/** What is read of a baked car's record. */
interface InspectedCar { id?: string; looks?: { size: Vec3; surface?: string; palette?: unknown[] }[]; detail?: { /** Base64. */ png?: string }; variants?: { name: string }[] }

async function cmdInspect() {
  const carPath = resolve(positionals[1] ?? '')
  if (!carPath || !existsSync(carPath)) throw new Error('inspect requires an existing <car.json>')
  const { DETAIL_SIZE }: typeof import('./detail.ts') = await import(join(here, 'detail.ts'))
  const { decodeSurface }: typeof import('../page/fine.ts') = await import(join(ENGINE_ROOT, 'page', 'fine.ts'))
  const car: InspectedCar = JSON.parse(readFileSync(carPath, 'utf8'))
  const look = car.looks?.[0]
  if (!look) throw new Error(`${carPath} has no looks[0]`)
  const [w, h, d] = look.size
  const surf = look.surface ? decodeSurface(look.surface) : new Uint32Array(0)
  const outDir = flag('atlas-out')
  const bg = (flag('bg', '195,180,150')).split(',').map(Number)
  const written: string[] = []
  if (outDir && car.detail?.png) {
    mkdirSync(resolve(outDir), { recursive: true })
    const png = readPng(Buffer.from(car.detail.png, 'base64'))
    const slots = { right: [0, 0, w * 4, h * 4], left: [0, 328, w * 4, h * 4], top: [0, 656, w * 4, d * 4], front: [1032, 0, d * 4, h * 4], rear: [1032, 328, d * 4, h * 4] }
    for (const [name, [sx, sy, sw, sh]] of Object.entries(slots)) {
      const out = new Uint8Array(sw * sh * 4)
      for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
        const so = ((sy + (sh - 1 - y)) * DETAIL_SIZE[0] + sx + x) * 4
        const doff = (y * sw + x) * 4
        const a = png.data[so + 3] / 255
        out[doff] = Math.round(png.data[so] * a + bg[0] * (1 - a))
        out[doff + 1] = Math.round(png.data[so + 1] * a + bg[1] * (1 - a))
        out[doff + 2] = Math.round(png.data[so + 2] * a + bg[2] * (1 - a))
        out[doff + 3] = 255
      }
      const p = join(resolve(outDir), `atlas-${name}.png`)
      writeFileSync(p, writePng(sw, sh, out))
      written.push(p)
    }
  }
  console.log(JSON.stringify({ ok: true, id: car.id ?? basename(carPath, '.json'), size: [w, h, d], paletteCount: look.palette?.length ?? 0, surfaceCorners: surf.length >>> 1, variants: (car.variants ?? []).map((v) => v.name), written }, null, 2))
}

async function main() {
  if (!cmd || hasFlag('help')) {
    console.log(formatUsage())
    process.exit(hasFlag('help') ? 0 : 1)
  }
  switch (cmd) {
    case 'run': await cmdRun(); break
    case 'check': await cmdCheck(); break
    case 'serve': await cmdServe(); break
    case 'stop': await cmdStop(); break
    case 'reload': await cmdReload(); break
    case 'bake': await cmdBake(); break
    case 'load': await cmdLoad(); break
    case 'shot': await cmdShot(); break
    case 'knobs': await cmdKnobs(); break
    case 'sweep': await cmdSweep(); break
    case 'light': await cmdLight(); break
    case 'env': await cmdEnv(); break
    case 'pick': await cmdPick(); break
    case 'state': await cmdState(); break
    case 'mask': await cmdMask(); break
    case 'inspect': await cmdInspect(); break
    case 'batch': await cmdBatch(); break
    default:
      throw new Error(`unknown command "${cmd}". Run with --help for usage.`)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
