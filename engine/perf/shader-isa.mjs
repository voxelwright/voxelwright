#!/usr/bin/env node
// Native Vulkan shader ISA / register / spill / occupancy inspector CLI & ESM library (#2862).
//
// Compiles WGSL / .vxshader / real Voxelwright engine passes to SPIR-V via `naga` (or Dawn's `tint`), then runs
// the native C++17 `vk-shader-isa` binary against Vulkan `VK_KHR_pipeline_executable_properties`
// (RTX 4090 NVIDIA driver or Intel Mesa ANV) with zero browser launch.
//
// Interpreting numbers:
//   - naga vs Chrome's Tint: compiles WGSL via `naga` by default (no bounds checks), whereas Chrome
//     WebGPU uses Dawn/Tint (with WebGPU robustness). Treat naga's numbers as fast A/B deltas and
//     regression indicators rather than exact browser ISA parity. `--compiler tint` lowers with Chrome's
//     compiler instead, at the CLI's own defaults, not with the workarounds Dawn picks for one driver.
//     `--compiler auto` takes tint if there is one, else naga. Reports say which one ran, and which build.
//     Tint is found in TINT_BIN, ~/.local/bin, ~/.cargo/bin or PATH.
//   - instructionCountSource: Intel Mesa reports exact driver `Instructions` (`'driver'`);
//     NVIDIA reports `Binary Size` in bytes, so SM 8.x/8.9 fixed 128-bit SASS instructions are
//     derived as `binarySize / 16` (`'binarySize/16'`, printed as `~N (est)`).
//   - localMemoryBytes vs spillCount: on NVIDIA, `localMemoryBytes` is per-thread local memory
//     (low 32 bits of `Local Memory Size`, including indexed private arrays and spills); on Intel
//     Mesa, `spillCount` is the spill-op count (`Spills`) and `localMemoryBytes` is `Scratch Memory Size`.
//   - estimatedOccupancyPct: register-only upper bound for NVIDIA Ampere/Ada (SM 8.6/8.9:
//     16,384 regs / 12 warps per sub-partition, 256-reg warp granularity). Ignores shared memory,
//     workgroup-size/barrier limits, and local-memory spill overhead.
//
// Usage:
//   node engine/perf/shader-isa.mjs --wgsl <path> [--stage compute|fragment|vertex] [--entry <name>] [--override|--const K=V] [--replace 'old=new'] [--matrix variants.json] [--json]
//   node engine/perf/shader-isa.mjs --vxshader <path> [--stage fragment|compute] [--override|--const K=V] [--replace 'old=new'] [--matrix variants.json] [--json]
//   node engine/perf/shader-isa.mjs --pass <name|all> [--pipeline <name>] [--entry <name>] [--override|--const K=V] [--replace 'old=new'] [--matrix variants.json] [--json]
//   node engine/perf/shader-isa.mjs --from-frame <frame-lab.json> [--pipeline <substr>] [--entry <name>] [--stage ...] [--override|--const K=V] [--replace 'old=new'] [--matrix variants.json] [--json]
//   node engine/perf/shader-isa.mjs --diff <before.wgsl> <after.wgsl> [--stage ...] [--entry ...] [--override|--const K=V] [--replace 'old=new'] [--json]
//   node engine/perf/shader-isa.mjs --compare-compilers (--wgsl <path>|--vxshader <path>|--pass <name|all>|--from-frame <json>) [--json]
//   node engine/perf/shader-isa.mjs --list-devices [--json]
// Every mode that compiles takes --compiler naga|tint|auto. --compare-compilers compiles with both and asks no GPU.
// Pass names: ENGINE_PASSES below. `all` is the four of CORE_ENGINE_PASSES, so that saved `all` reports stay comparable.
// `--pass marchShadeTiled` (ON_DEMAND_ENGINE_PASSES) is the six tiled buckets of the live city's shading, by day and by night.
// --dump-wgsl <dir> saves the WGSL of a target instead of compiling it. --ablate-fns [a,b] stubs one function at a time and
// ranks them by what the driver saves. --jobs <N> compiles that many shaders at once.
// Every mode that compiles takes --analyze-ir: spills, instruction mix and hot blocks from the driver's IR (sass-analyze.ts).
// Every mode also takes --out <file>: the --json payload goes to the file, the summary (or --json) still to stdout.

import { execFile, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { cpus, homedir, tmpdir } from 'node:os'
import { basename, delimiter, dirname, extname, isAbsolute, join, parse, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { analyzeExecutableIr, formatIrAnalysis, stripWgslComments } from './sass-analyze.ts'
import { binaryPathFor, ensureBinary } from './vk-shader-isa/build.mjs'

export { ensureBinary }

/** What `--pass all` inspects. The others are asked for by name: together they are some eighty more compiles. */
export const CORE_ENGINE_PASSES = Object.freeze(['marchVis', 'marchShade', 'taa', 'puffs'])
/** Every pass `--pass <name>` takes. Kebab case works too: `froxel-fog` is `froxelFog`. */
export const ENGINE_PASSES = Object.freeze([
  ...CORE_ENGINE_PASSES, 'marchRefl', 'far', 'gi', 'gtao', 'froxelFog', 'glow', 'pagedCascadeMips',
])
/**
 * Passes that `--pass` takes too, but that the tools which go through every pass (Studio, lint, audit) do not: their
 * shaders are those of a pass in ENGINE_PASSES with other constants.
 */
export const ON_DEMAND_ENGINE_PASSES = Object.freeze(['marchShadeTiled'])
const PASS_NAMES = Object.freeze([...ENGINE_PASSES, ...ON_DEMAND_ENGINE_PASSES])
export const MARCH_VIS_LIVE_ENTRIES = ['cs_vis_coarse', 'cs_vis_edges', 'cs_vis_flat', 'cs_vis_near', 'cs_vis_walls']
export const MARCH_VIS_ENTRIES = [...MARCH_VIS_LIVE_ENTRIES, 'cs_vis']
export const MARCH_VIS_LIVE_SPECS = Object.freeze([
  Object.freeze({ label: 'marchVis:cs_vis_coarse', entryPoint: 'cs_vis_coarse', role: 'live', kind: 'coarse' }),
  Object.freeze({ label: 'marchVis:cs_vis_edges', entryPoint: 'cs_vis_edges', role: 'live', kind: 'edges' }),
  Object.freeze({ label: 'marchVis:cs_vis_edges:panes', entryPoint: 'cs_vis_edges', role: 'live', kind: 'panes' }),
  Object.freeze({ label: 'marchVis:cs_vis_flat', entryPoint: 'cs_vis_flat', role: 'live', kind: 'flat' }),
  Object.freeze({ label: 'marchVis:cs_vis_near', entryPoint: 'cs_vis_near', role: 'live', kind: 'near' }),
  Object.freeze({ label: 'marchVis:cs_vis_walls', entryPoint: 'cs_vis_walls', role: 'live', kind: 'walls' }),
])
export const MARCH_VIS_SPECS = Object.freeze([
  ...MARCH_VIS_LIVE_SPECS,
  Object.freeze({ label: 'marchVis:cs_vis', entryPoint: 'cs_vis', role: 'fallback', kind: 'fallback' }),
])
export const MARCH_SHADE_VARIANTS = ['day', 'night', 'live-sun']
export const MARCH_SHADE_ENTRIES = ['fs', 'vs', 'vsTile']
const MARCH_SHADE_TILED_ENTRIES = ['fs', 'vsTile']

const NVIDIA_VENDOR_ID = 0x10de

// ── Tool discovery ───────────────────────────────────────────────────────────

function findInPath(exe) {
  const pathDirs = (process.env.PATH || '').split(process.platform === 'win32' ? ';' : ':').filter(Boolean)
  for (const dir of pathDirs) {
    const p = join(dir, exe)
    if (existsSync(p)) return p
  }
  return null
}

// ── Running tools, one at a time or several at once ──────────────────────────

/**
 * `spawnSync` without blocking: the same `{ status, signal, stdout, stderr, error }`. Like it, this throws only for
 * arguments that Node refuses.
 */
function spawnAsync(bin, args, opts) {
  return new Promise((done, refuse) => {
    const finished = (err, stdout, stderr) => {
      // An exit code is a number. A string is the name of a failure to start, or of output that was too long.
      const failed = err && (typeof err.code === 'string' || (err.killed && opts.timeout))
      const error = failed ? (typeof err.code === 'string' ? err : new Error(`timed out after ${opts.timeout} ms`)) : undefined
      done({ status: err ? (typeof err.code === 'number' ? err.code : null) : 0, signal: err?.signal ?? null, stdout, stderr, error })
    }
    try {
      execFile(bin, args, opts, finished)
    } catch (err) {
      // Some failures to start, such as arguments that are too long (E2BIG), are thrown and not handed to the callback.
      if (err?.syscall) finished(err, '', '')
      else refuse(err)
    }
  })
}

/**
 * The compile and inspect steps are generators that yield `[bin, args, options]` for each tool they need and are handed
 * what it returned, so that one body serves the blocking calls and the ones that run side by side. If a tool cannot be
 * asked at all, the error is thrown where the steps wait, so that they remove their temporary folders.
 */
function runStepsSync(steps) {
  let step = steps.next()
  while (!step.done) {
    let result
    try { result = spawnSync(...step.value) } catch (err) { step = steps.throw(err); continue }
    step = steps.next(result)
  }
  return step.value
}

async function runSteps(steps) {
  let step = steps.next()
  while (!step.done) {
    let result
    try { result = await spawnAsync(...step.value) } catch (err) { step = steps.throw(err); continue }
    step = steps.next(result)
  }
  return step.value
}

export const MAX_JOBS = 16

/** Checks a `--jobs` value: a whole number from 1 to MAX_JOBS. */
export function parseJobs(value) {
  const jobs = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  if (!Number.isInteger(jobs) || jobs < 1 || jobs > MAX_JOBS) {
    throw usageError(`Invalid --jobs '${value ?? ''}' (expected a whole number from 1 to ${MAX_JOBS})`)
  }
  return jobs
}

/** How many of `count` variants to compile at once when nobody said. */
const sweepJobs = (jobs, count) => (jobs !== undefined ? parseJobs(jobs) : count > 1 ? Math.min(6, cpus().length) : 1)

/**
 * `fn(item, index)` for every item, at most `jobs` at once, results in the order of the items. After a failure nothing
 * new starts; what is running is waited for, so that it cleans up, and the first failure by position is thrown.
 */
export async function mapPool(items, jobs, fn) {
  const results = new Array(items.length)
  const failures = new Map()
  let next = 0
  await Promise.all(Array.from({ length: Math.min(jobs, items.length) }, async () => {
    while (next < items.length && !failures.size) {
      const i = next++
      try { results[i] = await fn(items[i], i) } catch (err) { failures.set(i, err) }
    }
  }))
  if (failures.size) throw failures.get(Math.min(...failures.keys()))
  return results
}

/** Finds the `naga` CLI executable in NAGA_BIN, PATH, or `~/.cargo/bin/naga`. */
export function findNaga() {
  const exe = process.platform === 'win32' ? 'naga.exe' : 'naga'
  if (process.env.NAGA_BIN && existsSync(process.env.NAGA_BIN)) return process.env.NAGA_BIN
  const onPath = findInPath(exe)
  if (onPath) return onPath
  const cargoBin = join(homedir(), '.cargo', 'bin', exe)
  if (existsSync(cargoBin)) return cargoBin
  throw new Error(
    `Could not find 'naga' CLI in NAGA_BIN, PATH, or ~/.cargo/bin/${exe}. ` +
    `Install naga-cli (cargo install naga-cli) or set NAGA_BIN=/path/to/naga.`,
  )
}

/** The path when it is a file this user may run, else null. */
function runnable(path) {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile() ? path : null
  } catch {
    return null
  }
}

/**
 * Finds Dawn's `tint` CLI in TINT_BIN, `~/.local/bin`, `~/.cargo/bin` or PATH; null when there is none. A TINT_BIN that
 * cannot be run gives null as well: another build in its place would be measured under the wrong name.
 */
export function findTint({ env = process.env, home = homedir() } = {}) {
  if (env.TINT_BIN) return runnable(env.TINT_BIN)
  const exe = process.platform === 'win32' ? 'tint.exe' : 'tint'
  const dirs = [join(home, '.local', 'bin'), join(home, '.cargo', 'bin'), ...(env.PATH || '').split(delimiter).filter(Boolean)]
  for (const dir of dirs) {
    const found = runnable(join(dir, exe))
    if (found) return found
  }
  return null
}

/** Finds `spirv-val` on PATH if installed (returns null if absent). */
export function findSpirvVal() {
  return findInPath(process.platform === 'win32' ? 'spirv-val.exe' : 'spirv-val')
}

// ── Native SPIR-V reflection (delegates to vk-shader-isa --reflect-only) ─────

/**
 * Reflects a SPIR-V file path or binary buffer using the native C++ parser
 * (`vk-shader-isa --reflect-only`, no Vulkan GPU required).
 * @param {string | Uint8Array | Uint32Array | ArrayBuffer} spvInput
 */
export function reflectSpirv(spvInput, opts = {}) {
  const bin = opts.binaryPath ?? ensureBinary()
  let tmpDir = null
  let spvPath
  try {
    if (typeof spvInput === 'string') {
      spvPath = spvInput
    } else {
      tmpDir = mkdtempSync(join(tmpdir(), 'vw-spv-reflect-'))
      spvPath = join(tmpDir, 'shader.spv')
      const bytes = spvInput instanceof Uint8Array
        ? spvInput
        : spvInput instanceof ArrayBuffer
          ? new Uint8Array(spvInput)
          : new Uint8Array(spvInput.buffer, spvInput.byteOffset, spvInput.byteLength)
      writeFileSync(spvPath, bytes)
    }

    const args = ['--reflect-only', '--spv', spvPath]
    if (opts.stage) args.push('--stage', opts.stage)
    if (opts.entryPoint) args.push('--entry', opts.entryPoint)
    if (opts.layoutPath) args.push('--layout', opts.layoutPath)

    const res = spawnSync(bin, args, { encoding: 'utf8', timeout: 15_000 })
    if (res.error) throw new Error(`Failed to run vk-shader-isa --reflect-only: ${res.error.message}`)
    if (res.status !== 0) {
      const sig = res.signal ? ` (signal ${res.signal})` : ''
      throw new Error(`vk-shader-isa --reflect-only failed (exit ${res.status}${sig}): ${(res.stderr || res.stdout || '').trim()}`)
    }
    return JSON.parse(res.stdout)
  } finally {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true })
  }
}

// ── Validation & WGSL replacements / override materialization ────────────────

function usageError(message) {
  const err = new Error(message)
  err.exitCode = 2
  return err
}

// ── Which slot of the heavy queue may ask Vulkan ─────────────────────────────

/** The ICD manifests of drivers that are not NVIDIA's: Intel's Mesa drivers, and the software ones. */
const NON_NVIDIA_ICD = /^(?:intel(?:_hasvk)?|lvp|lavapipe|(?:vk_)?swiftshader)(?:[_.-][^/\\:;]+)?\.json$/

/**
 * Whether these variables keep the Vulkan loader off the NVIDIA driver: every manifest they name is a known other one.
 * A folder may hold NVIDIA's too, so it does not count. As in the loader, VK_ICD_FILENAMES is read only without
 * VK_DRIVER_FILES. What VK_ADD_DRIVER_FILES adds must be as safe.
 */
export function isNonNvidiaVulkanEnv(env = process.env) {
  const entries = (list) => (list || '').split(delimiter).map((path) => path.trim()).filter(Boolean)
  // basename drops a separator at the end, which makes a path a folder.
  const safe = (path) => !/[/\\]$/.test(path) && !/nvidia/i.test(path) && NON_NVIDIA_ICD.test(basename(path).toLowerCase())
  const drivers = entries(env.VK_DRIVER_FILES || env.VK_ICD_FILENAMES)
  return drivers.length > 0 && [...drivers, ...entries(env.VK_ADD_DRIVER_FILES)].every(safe)
}

/**
 * Refuses to ask the NVIDIA driver from a CPU slot of the heavy queue (heavy.ts sets VW_HEAVY_CLASS): that slot counts
 * no GPU work, so the compiles would run beside someone else's measurement. kit.mjs's assertGpuSlot does it for browsers.
 */
export function assertVulkanSlot(what = 'Vulkan shader compilation', opts = {}) {
  const env = opts.env ?? process.env
  if (env.VW_HEAVY_CLASS !== 'cpu' || isNonNvidiaVulkanEnv(env)) return
  throw usageError(
    `refusing ${what} inside a heavy.ts cpu slot (VW_HEAVY_CLASS=cpu): submit via "node engine/heavy.ts gpu -- ..." ` +
    'or pin VK_DRIVER_FILES to a non-NVIDIA ICD (e.g. /usr/share/vulkan/icd.d/intel_icd.json) for offline Intel/software ISA',
  )
}

/** Where a path leads through its symlinks, or the path itself when nothing is there. */
function realPath(path) {
  try { return realpathSync(path) } catch { return resolve(path) }
}

/** Whether this is the native tool itself, and not a stand-in that a test passes. */
const usesRealVkBinary = (binaryPath) => binaryPath == null || realPath(binaryPath) === realPath(binaryPathFor())

/**
 * Judges a run of the native tool, and returns a copy of the caller's `env` to launch it with: what was judged is what
 * runs, though the caller's gives something else when read again. An `env` cannot take this process out of its slot.
 */
function judgedEnv(what, { binaryPath, env: given }) {
  const env = given ? { ...given } : undefined
  if (usesRealVkBinary(binaryPath)) {
    const slot = process.env.VW_HEAVY_CLASS === 'cpu' ? { VW_HEAVY_CLASS: 'cpu' } : {}
    assertVulkanSlot(what, { env: { ...(env ?? process.env), ...slot } })
  }
  return env
}

const spawnEnv = (env) => (env ? { env } : {})

const IDENT_RE = /^\w+$/
const FORBIDDEN_OVERRIDE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
/** A name, or the number of an `@id` as WebGPU writes it in `constants`. */
const isOverrideKey = (key) => (/^\d/.test(key) ? /^(0|[1-9]\d*)$/.test(key) && Number(key) <= 65535 : IDENT_RE.test(key) && !FORBIDDEN_OVERRIDE_KEYS.has(key))
const MATRIX_VARIANT_KEYS = new Set(['name', 'constants', 'overrides', 'replace', 'wgsl'])
const U32_MAX = 4294967295
const I32_MIN = -2147483648
const I32_MAX = 2147483647
const F32_MAX = 3.4028234663852886e38
const F16_MAX = 65504

/** Parses a CLI override/const value into a finite number or boolean. */
export function parseOverrideValue(raw, name, flag = '--override') {
  if (typeof raw === 'boolean') return raw
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) {
      throw usageError(`Invalid ${flag} value for '${name}': ${raw} (expected finite number or true/false)`)
    }
    return raw
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed === 'true') return true
    if (trimmed === 'false') return false
    if (trimmed !== '') {
      const num = Number(trimmed)
      if (Number.isFinite(num)) return num
    }
  }
  throw usageError(
    `Invalid ${flag} value for '${name}': ${JSON.stringify(raw)} (expected finite number or true/false)`,
  )
}

/** Parses `NAME=VALUE` for `--override` / `--const`. */
export function parseOverrideAssignment(arg, flag = '--override') {
  const eq = arg.indexOf('=')
  if (eq < 1) throw usageError(`Invalid ${flag} '${arg}' (expected NAME=VALUE)`)
  const name = arg.slice(0, eq)
  if (!isOverrideKey(name)) {
    throw usageError(`Invalid ${flag} name '${name}' (expected identifier or @id number)`)
  }
  const value = parseOverrideValue(arg.slice(eq + 1), name, flag)
  return [name, value]
}

/** Parses `<old>=<new>` for `--replace` (split on first `=`, matching frame-lab.mjs). */
export function parseReplaceAssignment(arg) {
  const eq = arg.indexOf('=')
  if (eq < 1) throw usageError(`Invalid --replace '${arg}' (expected <old>=<new> with nonempty <old>)`)
  const from = arg.slice(0, eq)
  const to = arg.slice(eq + 1)
  if (from === to) throw usageError(`Unchanged --replace '${arg}' (<old> and <new> are identical)`)
  return [from, to]
}

/**
 * Applies literal global WGSL string replacements `[old, new][]` (matching `frame-lab.mjs`).
 * Fails fast with exitCode 2 if any pair is invalid, unchanged, or `<old>` is missing from `wgsl`.
 */
export function applyWgslReplacements(wgsl, edits = []) {
  if (!edits || edits.length === 0) return String(wgsl)
  if (!Array.isArray(edits)) {
    throw usageError('Expected WGSL replacements to be an array of [old, new] pairs')
  }
  let out = String(wgsl)
  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i]
    if (!Array.isArray(edit) || edit.length !== 2 || typeof edit[0] !== 'string' || typeof edit[1] !== 'string' || !edit[0]) {
      throw usageError(`Expected [nonempty WGSL, replacement] at replace[${i}]`)
    }
    const [from, to] = edit
    if (from === to) throw usageError(`Unchanged WGSL replacement: ${JSON.stringify(from.slice(0, 100))}`)
    if (!out.includes(from)) throw usageError(`Missing WGSL text: ${from.slice(0, 100)}`)
    out = out.replaceAll(from, () => to)
  }
  return out
}

function validateOverrideMap(map, fieldName, variantName) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) {
    throw usageError(`Matrix variant '${variantName}': '${fieldName}' must be an object of { NAME: number|boolean }`)
  }
  const normalized = {}
  for (const [k, v] of Object.entries(map)) {
    if (!isOverrideKey(k)) {
      throw usageError(`Matrix variant '${variantName}': invalid override name '${k}' in '${fieldName}'`)
    }
    if (typeof v !== 'boolean' && (typeof v !== 'number' || !Number.isFinite(v))) {
      throw usageError(
        `Matrix variant '${variantName}': invalid value for '${k}' in '${fieldName}' ` +
        `(expected finite number or boolean, got ${v === null ? 'null' : typeof v}: ${JSON.stringify(v)})`,
      )
    }
    normalized[k] = v
  }
  return normalized
}

/**
 * Validates a `--matrix` variant list upfront before touching Vulkan or `naga`.
 * Accepts `frame-lab.mjs`-compatible entries: `{ name, constants?, overrides?, replace?, wgsl? }`.
 */
export function validateMatrix(variants) {
  if (!Array.isArray(variants) || variants.length === 0) {
    throw usageError('Matrix must be a non-empty array of variant objects')
  }
  const seenNames = new Set()
  const normalized = []
  for (let i = 0; i < variants.length; i++) {
    const v = variants[i]
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      throw usageError(`Matrix entry #${i} must be an object`)
    }
    if (typeof v.name !== 'string' || !v.name.trim()) {
      throw usageError(`Matrix entry #${i} is missing a non-empty string 'name'`)
    }
    const name = v.name
    if (seenNames.has(name)) {
      throw usageError(`Matrix has duplicate variant name '${name}'`)
    }
    seenNames.add(name)

    for (const k of Object.keys(v)) {
      if (!MATRIX_VARIANT_KEYS.has(k)) {
        throw usageError(
          `Matrix variant '${name}': unknown field '${k}' (allowed: name, constants, overrides, replace, wgsl)`,
        )
      }
    }

    const constants = v.constants !== undefined ? validateOverrideMap(v.constants, 'constants', name) : {}
    const overrides = v.overrides !== undefined ? validateOverrideMap(v.overrides, 'overrides', name) : {}

    let replace = []
    if (v.replace !== undefined) {
      if (!Array.isArray(v.replace)) {
        throw usageError(`Matrix variant '${name}': 'replace' must be an array of [old, new] string pairs`)
      }
      replace = v.replace.map((pair, j) => {
        if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || typeof pair[1] !== 'string' || !pair[0]) {
          throw usageError(`Matrix variant '${name}': replace[${j}] must be a [nonemptyString, string] pair`)
        }
        if (pair[0] === pair[1]) {
          throw usageError(`Matrix variant '${name}': replace[${j}] has identical old and new text`)
        }
        return [pair[0], pair[1]]
      })
    }

    let wgsl
    if (v.wgsl !== undefined) {
      if (typeof v.wgsl !== 'string' || !v.wgsl.length) {
        throw usageError(`Matrix variant '${name}': 'wgsl' must be a non-empty string`)
      }
      wgsl = v.wgsl
    }

    normalized.push({
      name,
      constants,
      overrides,
      replace,
      ...(wgsl !== undefined ? { wgsl } : {}),
    })
  }
  return normalized
}

/** Loads and validates a `--matrix` JSON (or `.mjs`/`.ts` default export) file upfront. */
export async function loadMatrixFile(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw usageError('Missing file path for --matrix')
  }
  const abs = resolve(filePath)
  let st
  try {
    st = statSync(abs)
  } catch {
    throw usageError(`Matrix file not found: ${abs}`)
  }
  if (st.isDirectory()) {
    throw usageError(`Expected a matrix JSON file, got a directory: ${abs}`)
  }
  let raw
  if (/\.(mjs|ts)$/.test(abs)) {
    try {
      raw = (await import(pathToFileURL(abs).href)).default
    } catch (err) {
      throw usageError(`Failed to load matrix module ${abs}: ${err.message}`)
    }
  } else {
    let text
    try {
      text = readFileSync(abs, 'utf8')
    } catch (err) {
      throw usageError(`Cannot read matrix file ${abs}: ${err.message}`)
    }
    try {
      raw = JSON.parse(text)
    } catch (err) {
      throw usageError(`Invalid JSON in matrix file ${abs}: ${err.message}`)
    }
  }
  return validateMatrix(raw)
}

const OVERRIDE_DECL_RE = /(?:@\s*id\s*\(([^;]*?)\)\s*)?(?<![\p{XID_Continue}])override\s+([\p{XID_Start}_]\p{XID_Continue}*)\s*(?::\s*([^=;]+?)\s*)?(?:=\s*([^;]+?)\s*)?;/gu

/** `wgsl` with spaces for comments, so that an index into one is an index into the other. */
function blankWgslComments(wgsl) {
  const lines = wgsl.split('\n')
  return stripWgslComments(wgsl).split('\n').map((line, i) => line.padEnd(lines[i].length)).join('\n')
}

/** The number in `@id(...)`, or null where it is an expression. */
function overrideId(text) {
  const literal = text?.trim().replace(/\s*,$/, '').match(/^(0x[\da-f]+|\d+)[iu]?$/i)
  return literal ? Number(literal[1]) : null
}

/**
 * The WGSL `override` declarations of `wgsl`, comments left out. `type` and `default` are the source text, null where
 * it has none; `id` is the number of an `@id`; `start` and `end` are where the declaration is, `@id` and `;` included.
 * @param {string} wgsl
 * @returns {{ name: string, id: number | null, type: string | null, default: string | null, start: number, end: number }[]}
 */
export function parseOverrideDecls(wgsl) {
  return [...blankWgslComments(wgsl).matchAll(OVERRIDE_DECL_RE)].map((m) => ({
    name: m[2], id: overrideId(m[1]), type: m[3] ?? null, default: m[4] ?? null, start: m.index, end: m.index + m[0].length,
  }))
}

/** What `constants` may call the overrides of `wgsl`: their names, and the numbers of those with an `@id`. */
export function listDeclaredOverrides(wgsl) {
  return new Set(parseOverrideDecls(wgsl).flatMap((d) => (d.id === null ? [d.name] : [d.name, String(d.id)])))
}

/**
 * One map of override values by name, later layers over earlier ones. A key may be the number of an `@id`; a layer that
 * gives one override by name and by number is a usage error. A key that nothing declares is kept.
 */
function mergeOverrides(decls, ...layers) {
  const names = new Map(decls.filter((d) => d.id !== null).map((d) => [String(d.id), d.name]))
  const merged = new Map()
  for (const layer of layers) {
    for (const [key, value] of Object.entries(layer ?? {})) {
      const name = names.get(key) ?? key
      if (name !== key && Object.hasOwn(layer, name)) throw usageError(`WGSL override '${name}' is given twice, by its name and as @id(${key})`)
      merged.set(name, value)
    }
  }
  return Object.fromEntries(merged)
}

/**
 * Replaces WGSL `override` declarations with concrete `const` values.
 * Avoids naga 31.0.1's buggy internal `process_overrides` pass on large uber-shaders
 * while faithfully specializing every override constant.
 *
 * Throws if:
 * - any supplied override key is not declared in `wgsl` (unless `allowUnknown: true`), or
 * - any declared `override` has no default value and was not supplied in `overrides`.
 */
export function materializeOverrides(wgsl, overrides = {}, { allowUnknown = false } = {}) {
  const decls = parseOverrideDecls(wgsl)
  const declared = new Set(decls.map((d) => d.name))
  const given = mergeOverrides(decls, overrides)
  if (!allowUnknown) {
    const unknown = Object.keys(given).filter((k) => !declared.has(k))
    if (unknown.length) {
      const list = [...declared].sort()
      throw usageError(
        `Undeclared WGSL override(s): ${unknown.join(', ')}. ` +
        (list.length ? `Declared overrides: ${list.join(', ')}` : 'This shader declares no overrides.'),
      )
    }
  }

  let out = ''
  let copied = 0
  for (const { name, type: t, default: def, start, end } of decls) {
    let val = Object.hasOwn(given, name) ? given[name] : undefined
    if (val !== undefined) {
      if (t === 'bool' || (t === null && (def === 'true' || def === 'false'))) {
        if (val === true || val === 1 || val === '1' || val === 'true') val = 'true'
        else if (val === false || val === 0 || val === '0' || val === 'false') val = 'false'
        else throw usageError(`Invalid boolean value for WGSL override '${name}': ${JSON.stringify(val)}`)
      } else if (t === 'u32') {
        const num = typeof val === 'boolean' ? (val ? 1 : 0) : Number(val)
        if (!Number.isFinite(num)) throw usageError(`Invalid u32 value for WGSL override '${name}': ${JSON.stringify(val)}`)
        const truncated = Math.trunc(num)
        if (num < 0 || truncated < 0 || truncated > U32_MAX) {
          throw usageError(`Out-of-range u32 value for WGSL override '${name}': ${JSON.stringify(val)} (expected 0..${U32_MAX})`)
        }
        val = `${truncated === 0 ? 0 : truncated}u`
      } else if (t === 'i32') {
        const num = typeof val === 'boolean' ? (val ? 1 : 0) : Number(val)
        if (!Number.isFinite(num)) throw usageError(`Invalid i32 value for WGSL override '${name}': ${JSON.stringify(val)}`)
        const truncated = Math.trunc(num)
        if (truncated < I32_MIN || truncated > I32_MAX) {
          throw usageError(`Out-of-range i32 value for WGSL override '${name}': ${JSON.stringify(val)} (expected ${I32_MIN}..${I32_MAX})`)
        }
        val = `${truncated === 0 ? 0 : truncated}i`
      } else if (t === 'f32' || t === 'f16') {
        const num = typeof val === 'boolean' ? (val ? 1 : 0) : Number(val)
        if (!Number.isFinite(num)) throw usageError(`Invalid ${t} value for WGSL override '${name}': ${JSON.stringify(val)}`)
        const maxAbs = t === 'f16' ? F16_MAX : F32_MAX
        if (Math.abs(num) > maxAbs) {
          throw usageError(`Out-of-range ${t} value for WGSL override '${name}': ${JSON.stringify(val)} (expected |v| <= ${maxAbs})`)
        }
        const s = String(num)
        val = (s.includes('.') || s.includes('e') || s.includes('E')) ? s : `${s}.0`
        if (t === 'f16') val += 'h'
      } else {
        val = String(val)
      }
    } else if (def !== null) {
      val = def
    } else {
      throw usageError(`WGSL override '${name}' has no default; pass --override ${name}=<value>`)
    }
    out += `${wgsl.slice(copied, start)}const ${name}${t ? `: ${t}` : ''} = ${val};`
    copied = end
  }
  return out + wgsl.slice(copied)
}

// ── Executable normalization & occupancy estimation ──────────────────────────

/**
 * Register-only theoretical SM warp occupancy upper bound (%) for NVIDIA Ampere/Ada GPUs
 * (SM 8.6/8.9, RTX 4090: 65,536 32-bit regs/SM = 16,384 per sub-partition, max 12 warps/sub-partition
 * = 48 warps/SM, 256-register allocation granularity per warp = 8 regs/thread).
 *
 * NOTE: This is strictly a register-file upper bound; it ignores shared-memory capacity,
 * workgroup-size / barrier limits, and local-memory spill overhead.
 * Returns null if hardware parameters are not applicable.
 */
export function estimateOccupancyPct({ registers, subgroupSize = 32, vendorId = NVIDIA_VENDOR_ID }) {
  if (vendorId !== NVIDIA_VENDOR_ID || subgroupSize !== 32) return null
  if (!Number.isFinite(registers) || registers <= 0) return null
  const alignedRegs = Math.max(8, Math.ceil(registers / 8) * 8)
  const regsPerWarp = alignedRegs * subgroupSize // 256-reg granularity
  const maxWarpsPerSubPartition = 12
  const regsPerSubPartition = 16384
  const activeWarps = Math.min(maxWarpsPerSubPartition, Math.floor(regsPerSubPartition / regsPerWarp))
  return Number(((activeWarps / maxWarpsPerSubPartition) * 100).toFixed(1))
}

/**
 * Normalizes an executable entry returned by `vk-shader-isa` and attaches `estimatedOccupancyPct`
 * (register-only upper bound) when the driver did not report `occupancyPct` directly.
 */
export function normalizeExecutable(exec, vendorId = NVIDIA_VENDOR_ID) {
  const stats = exec.statistics ?? {}
  let localMemoryBytes = exec.localMemoryBytes ?? null
  if (localMemoryBytes === null && typeof stats['Local Memory Size'] === 'number') {
    const raw = BigInt(Math.trunc(stats['Local Memory Size']))
    localMemoryBytes = vendorId === NVIDIA_VENDOR_ID && (raw >> 32n) !== 0n
      ? Number(raw & 0xffffffffn)
      : Number(raw)
  } else if (localMemoryBytes === null && typeof stats['Scratch Memory Size'] === 'number') {
    localMemoryBytes = stats['Scratch Memory Size']
  }

  const spillCount = exec.spillCount ?? (typeof stats['Spills'] === 'number' ? stats['Spills'] : null)
  // Do not conflate NVIDIA per-thread local memory (which includes indexed private arrays)
  // or Intel spill-op counts with byte-level spill counts.
  const spillBytes = exec.spillBytes ?? null

  const registers = exec.registers ?? exec.vgprs ?? (typeof stats['Register Count'] === 'number' ? stats['Register Count'] : null)
  const binarySizeBytes = exec.binarySizeBytes ?? (
    typeof stats['Binary Size'] === 'number'
      ? stats['Binary Size']
      : (typeof stats['Code size'] === 'number' ? stats['Code size'] : null)
  )

  let instructionCount = exec.instructionCount ?? null
  let instructionCountSource = exec.instructionCountSource ?? null
  if (instructionCount === null) {
    if (typeof stats['Instructions'] === 'number') {
      instructionCount = stats['Instructions']
      instructionCountSource = 'driver'
    } else if (vendorId === NVIDIA_VENDOR_ID && typeof binarySizeBytes === 'number') {
      instructionCount = binarySizeBytes / 16
      instructionCountSource = 'binarySize/16'
    }
  } else if (!instructionCountSource) {
    instructionCountSource = typeof stats['Instructions'] === 'number'
      ? 'driver'
      : (vendorId === NVIDIA_VENDOR_ID && typeof binarySizeBytes === 'number' ? 'binarySize/16' : 'driver')
  }

  const occupancyPct = exec.occupancyPct ?? null
  const estimatedOccupancyPct = occupancyPct ?? estimateOccupancyPct({
    registers,
    subgroupSize: exec.subgroupSize ?? 32,
    vendorId,
  })

  return {
    name: exec.name ?? 'shader',
    description: exec.description ?? '',
    stages: exec.stages ?? 'unknown',
    subgroupSize: exec.subgroupSize ?? null,
    registers,
    vgprs: registers,
    localMemoryBytes,
    spillCount,
    spillBytes,
    stackBytes: exec.stackBytes ?? (typeof stats['Stack Size'] === 'number' ? stats['Stack Size'] : null),
    sharedMemoryBytes: exec.sharedMemoryBytes ?? (
      typeof stats['Shared Memory Size'] === 'number'
        ? stats['Shared Memory Size']
        : (typeof stats['Workgroup Memory Size'] === 'number' ? stats['Workgroup Memory Size'] : null)
    ),
    binarySizeBytes,
    instructionCount,
    instructionCountSource,
    occupancyPct,
    estimatedOccupancyPct,
    statistics: stats,
    ...(exec.internalRepresentations ? { internalRepresentations: exec.internalRepresentations } : {}),
  }
}

/** Parses and normalizes raw JSON stdout produced by `vk-shader-isa`. */
export function parseVkShaderIsaOutput(stdoutText) {
  let raw
  try {
    raw = JSON.parse(stdoutText)
  } catch (err) {
    throw new Error(`Failed to parse vk-shader-isa JSON output: ${err.message}\nRaw stdout: ${stdoutText.slice(0, 400)}`)
  }
  const vendorId = raw.vendorId ?? 0
  const executables = (raw.executables ?? []).map((e) => normalizeExecutable(e, vendorId))
  let primary = null
  if (executables[0]) {
    // Omit raw IR blobs from `primary` so `--dump-ir --json` never duplicates large IR payloads.
    const { internalRepresentations: _omitIr, ...summary } = executables[0]
    primary = summary
  }
  return {
    device: raw.device ?? 'unknown',
    vendorId,
    driver: raw.driver ?? 'unknown',
    stage: raw.stage ?? 'unknown',
    entryPoint: raw.entryPoint ?? 'unknown',
    reflectedBindings: raw.reflectedBindings ?? 0,
    executables,
    primary,
  }
}

// ── Diffing ──────────────────────────────────────────────────────────────────

const DIFF_FIELDS = [
  'registers',
  'localMemoryBytes',
  'spillCount',
  'stackBytes',
  'sharedMemoryBytes',
  'binarySizeBytes',
  'instructionCount',
  'occupancyPct',
  'estimatedOccupancyPct',
]

function primaryExec(report) {
  if (!report) return null
  if (report.primary) return report.primary
  if (Array.isArray(report.executables) && report.executables.length) return report.executables[0]
  return report
}

/**
 * Computes structured before/after register, local memory, spill count, instruction,
 * and raw driver statistic deltas.
 * Verdict is `'unchanged' | 'improved' | 'regressed' | 'mixed'`.
 */
export function diffIsa(beforeReport, afterReport) {
  const b = primaryExec(beforeReport)
  const a = primaryExec(afterReport)
  if (!b || !a) {
    throw new Error('diffIsa requires both before and after reports with at least one executable.')
  }

  const deltas = {}
  for (const field of DIFF_FIELDS) {
    const bv = typeof b[field] === 'number' ? b[field] : null
    const av = typeof a[field] === 'number' ? a[field] : null
    const delta = bv !== null && av !== null ? Number((av - bv).toFixed(4)) : null
    const pct = bv !== null && av !== null && bv !== 0
      ? Number((((av - bv) / bv) * 100).toFixed(2))
      : null
    deltas[field] = { before: bv, after: av, delta, pct }
  }

  const bStats = b.statistics ?? {}
  const aStats = a.statistics ?? {}
  const allKeys = [...new Set([...Object.keys(bStats), ...Object.keys(aStats)])].sort()
  const statisticsDeltas = {}
  for (const k of allKeys) {
    const bv = bStats[k] ?? null
    const av = aStats[k] ?? null
    const delta = typeof bv === 'number' && typeof av === 'number' ? Number((av - bv).toFixed(4)) : null
    statisticsDeltas[k] = { before: bv, after: av, delta }
  }

  // Core lower-is-better shader cost metrics.
  const costDeltas = [
    deltas.registers.delta,
    deltas.localMemoryBytes.delta,
    deltas.spillCount.delta,
    deltas.instructionCount.delta,
  ].filter((d) => typeof d === 'number' && d !== 0)

  const anyWorse = costDeltas.some((d) => d > 0)
  const anyBetter = costDeltas.some((d) => d < 0)
  const verdict = anyWorse && anyBetter
    ? 'mixed'
    : anyWorse
      ? 'regressed'
      : anyBetter
        ? 'improved'
        : 'unchanged'

  return {
    device: afterReport.device ?? beforeReport.device ?? 'unknown',
    driver: afterReport.driver ?? beforeReport.driver ?? 'unknown',
    ...compilerOf(afterReport.compiler ? afterReport : beforeReport),
    verdict,
    before: {
      source: beforeReport.source ?? null,
      stage: beforeReport.stage ?? b.stages,
      entryPoint: beforeReport.entryPoint ?? b.name,
      registers: b.registers ?? null,
      localMemoryBytes: b.localMemoryBytes ?? null,
      spillCount: b.spillCount ?? null,
      instructionCount: b.instructionCount ?? null,
      instructionCountSource: b.instructionCountSource ?? null,
      binarySizeBytes: b.binarySizeBytes ?? null,
      estimatedOccupancyPct: b.estimatedOccupancyPct ?? null,
      ...(beforeReport.compilerDiagnostics ? { compilerDiagnostics: beforeReport.compilerDiagnostics } : {}),
    },
    after: {
      source: afterReport.source ?? null,
      stage: afterReport.stage ?? a.stages,
      entryPoint: afterReport.entryPoint ?? a.name,
      registers: a.registers ?? null,
      localMemoryBytes: a.localMemoryBytes ?? null,
      spillCount: a.spillCount ?? null,
      instructionCount: a.instructionCount ?? null,
      instructionCountSource: a.instructionCountSource ?? null,
      binarySizeBytes: a.binarySizeBytes ?? null,
      estimatedOccupancyPct: a.estimatedOccupancyPct ?? null,
      ...(afterReport.compilerDiagnostics ? { compilerDiagnostics: afterReport.compilerDiagnostics } : {}),
    },
    deltas,
    statisticsDeltas,
    regressed: verdict === 'regressed',
    improved: verdict === 'improved',
    mixed: verdict === 'mixed',
  }
}

// ── Native inspection pipeline ───────────────────────────────────────────────

export const COMPILERS = Object.freeze(['naga', 'tint'])
export const COMPILER_CHOICES = Object.freeze([...COMPILERS, 'auto'])

/** Checks a `--compiler` value. */
export function parseCompilerChoice(value) {
  if (!COMPILER_CHOICES.includes(value)) {
    throw usageError(`Unknown --compiler '${value ?? ''}'. Expected one of: ${COMPILER_CHOICES.join(', ')}.`)
  }
  return value
}

const compilerVersions = new Map()

/**
 * Which build a compiler is: what `naga --version` prints. Tint's CLI has no such flag, so its build is named by the
 * hash of the executable. Null when neither can be read.
 */
export function compilerVersionOf(compiler, bin) {
  const key = `${compiler}:${bin}`
  if (!compilerVersions.has(key)) {
    let version = null
    if (compiler === 'naga') {
      const res = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 15_000 })
      if (res.status === 0) version = res.stdout.trim().replace(/^naga\s+/, '').split('\n')[0] || null
    } else {
      try {
        version = `sha256:${createHash('sha256').update(readFileSync(bin)).digest('hex').slice(0, 12)}`
      } catch { /* Not readable, though it may still run. */ }
    }
    compilerVersions.set(key, version)
  }
  return compilerVersions.get(key)
}

function missingTint(env = process.env) {
  const why = env.TINT_BIN
    ? `TINT_BIN=${env.TINT_BIN} is not a file that can be run`
    : `Could not find Dawn's 'tint' CLI in TINT_BIN, ~/.local/bin, ~/.cargo/bin or PATH`
  return usageError(
    `${why}. Set TINT_BIN=/path/to/tint, or build it from a Dawn checkout (https://dawn.googlesource.com/dawn): ` +
    `cmake -B out/Release -DCMAKE_BUILD_TYPE=Release -DDAWN_FETCH_DEPENDENCIES=ON -DTINT_BUILD_CMD_TOOLS=ON -DTINT_BUILD_SPV_WRITER=ON && ` +
    `cmake --build out/Release --target tint_cmd_tint_cmd`,
  )
}

/**
 * The compiler for a `--compiler` choice: `{ compiler, compilerBin, compilerVersion }`, and `compilerRequested` for
 * `auto`, which takes Tint if there is one and else naga. A compiler that was named and is missing is a usage error
 * (exit code 2). `opts.nagaPath` and `opts.tintPath` skip the search.
 */
export function resolveCompiler(choice, opts = {}) {
  if (choice !== undefined) parseCompilerChoice(choice)
  const describe = (compiler, compilerBin) => ({
    compiler, compilerBin, compilerVersion: compilerVersionOf(compiler, compilerBin),
    ...(choice === 'auto' ? { compilerRequested: 'auto' } : {}),
  })
  if (choice === 'tint' || choice === 'auto') {
    const tint = opts.tintPath ?? findTint()
    if (tint) return describe('tint', tint)
    if (choice === 'tint') throw missingTint()
  }
  let naga
  try {
    naga = opts.nagaPath ?? findNaga()
  } catch (err) {
    throw choice === undefined ? err : usageError(err.message)
  }
  return describe('naga', naga)
}

/** What a report says about the compiler that made it. Reports of `.spv` files have nothing to say. */
function compilerOf({ compiler, compilerVersion, compilerRequested } = {}) {
  if (!compiler) return {}
  return { compiler, compilerVersion: compilerVersion ?? null, ...(compilerRequested ? { compilerRequested } : {}) }
}

/** Refuses a named entry point that the module does not have, or has in another stage. */
function checkEntryPoint(wgsl, { entryPoint, stage, sourceLabel = '<inline-wgsl>' }) {
  if (!entryPoint) return
  const stages = entryStages(wgsl)
  const found = stages.get(entryPoint)
  if (!found) {
    const has = [...stages].map(([name, s]) => `${name} (${s})`).join(', ')
    throw usageError(`${sourceLabel} has no entry point '${entryPoint}'. It has: ${has || 'none'}`)
  }
  if (stage && stage !== found) throw usageError(`${sourceLabel}: entry point '${entryPoint}' is a ${found} shader, not ${stage}`)
}

const MAX_DIAGNOSTICS = 4000

/** What a compiler said about WGSL that it did compile, for a report: warnings, cut where they are very long. */
function diagnosticsOf(diagnostics) {
  if (!diagnostics) return {}
  const cut = diagnostics.length - MAX_DIAGNOSTICS
  return { compilerDiagnostics: cut > 0 ? `${diagnostics.slice(0, MAX_DIAGNOSTICS)}\n... (${cut} more characters)` : diagnostics }
}

/** One line on those warnings, for the text reports. */
function diagnosticLines({ compilerDiagnostics: said } = {}, who = 'compiler') {
  if (!said) return []
  const lines = said.split('\n').filter((l) => l.trim())
  return [`${who} warnings: ${lines[0].trim().slice(0, 200)}${lines.length > 1 ? ` (${lines.length} lines, --json has them)` : ''}`]
}

/** The one entry point to compile when none is named. Tint writes a file for one entry point only. */
function soleEntryPoint(wgsl, { entryPoint, stage, sourceLabel = '<inline-wgsl>' }) {
  if (entryPoint) {
    checkEntryPoint(wgsl, { entryPoint, stage, sourceLabel })
    return entryPoint
  }
  const found = [...entryStages(wgsl)].filter(([, s]) => !stage || s === stage).map(([name]) => name)
  if (found.length === 1) return found[0]
  throw usageError(found.length
    ? `${sourceLabel} has ${found.length} entry points (${found.join(', ')}), and Tint compiles one at a time. Name it with --entry.`
    : `${sourceLabel} has no ${stage ? `${stage} ` : ''}entry point for Tint to compile`)
}

/** The steps to run a compiler on WGSL in `opts.dir`, or in a folder of its own that is gone afterwards. */
function* compilerSteps(compiler, bin, wgsl, argsFor, { sourceLabel = '<inline-wgsl>', dir: givenDir, timeoutMs = 60_000 }) {
  const dir = givenDir ?? mkdtempSync(join(tmpdir(), 'vw-shader-isa-'))
  try {
    const wgslPath = join(dir, 'shader.wgsl')
    const spvPath = join(dir, 'shader.spv')
    rmSync(spvPath, { force: true })
    writeFileSync(wgslPath, wgsl)
    const t0 = performance.now()
    const res = yield [bin, argsFor(wgslPath, spvPath), { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 }]
    const compileMs = Number((performance.now() - t0).toFixed(2))
    if (res.error) {
      throw new Error(`Failed to run ${compiler} (${bin}): ${res.error.message}`)
    }
    const said = (res.stderr || res.stdout || '').trim()
    if (res.status !== 0) {
      const sig = res.signal ? ` (signal ${res.signal})` : ''
      throw new Error(`${compiler} WGSL->SPIR-V compilation failed for ${sourceLabel} (exit ${res.status}${sig}):\n${said}`)
    }
    if (!existsSync(spvPath)) throw new Error(`${compiler} (${bin}) wrote no SPIR-V for ${sourceLabel}${said ? `:\n${said}` : ''}`)
    return { compiler, spirv: readFileSync(spvPath), compileMs, diagnostics: (res.stderr || '').trim() }
  } finally {
    if (!givenDir) rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * Compiles WGSL to SPIR-V with naga: `{ compiler, spirv, compileMs, diagnostics }`. `opts.overrides` are written into
 * the source as constants (`opts.materializeOverrides: false` leaves it alone). With `opts.dir` the module stays there
 * as `shader.spv`. `opts.compact` drops what the entry point does not reach, as Tint always does.
 */
export function compileWgslWithNaga(wgsl, opts = {}) {
  return runStepsSync(nagaSteps(wgsl, opts))
}

function* nagaSteps(wgsl, opts) {
  const source = opts.materializeOverrides === false ? wgsl : materializeOverrides(wgsl, opts.overrides ?? {}, { allowUnknown: !!opts.allowUnknownOverrides })
  checkEntryPoint(source, opts)
  return yield* compilerSteps('naga', opts.nagaBin ?? findNaga(), source, (wgslPath, spvPath) => [
    '--spirv-version', opts.spirvVersion ?? '1.5',
    ...(opts.compact ? ['--compact'] : []),
    ...(opts.entryPoint ? ['--entry-point', opts.entryPoint] : []),
    wgslPath, spvPath,
  ], opts)
}

/**
 * Compiles one entry point of WGSL to SPIR-V with Dawn's Tint, as `compileWgslWithNaga` does. Without
 * `opts.entryPoint` the module must have one entry point (of `opts.stage`). `opts.nativeOverrides` hands the overrides
 * to Tint's own `--overrides`, as Dawn does, instead of writing them into the source. `opts.validate` has Tint check
 * its output with the SPIR-V validator it was built with.
 */
export function compileWgslWithTint(wgsl, opts = {}) {
  return runStepsSync(tintSteps(wgsl, opts))
}

function* tintSteps(wgsl, opts) {
  const tintBin = opts.tintBin ?? findTint()
  if (!tintBin) throw missingTint()
  // Also in native mode: it refuses undeclared names, values out of range, and required overrides without a value.
  const constant = opts.materializeOverrides === false ? wgsl : materializeOverrides(wgsl, opts.overrides ?? {}, { allowUnknown: !!opts.allowUnknownOverrides })
  const decls = parseOverrideDecls(wgsl)
  // Tint reads every value as a number.
  const native = opts.nativeOverrides
    ? Object.entries(mergeOverrides(decls, opts.overrides)).filter(([name]) => decls.some((d) => d.name === name)).map(([name, value]) => `${name}=${Number(value)}`)
    : []
  const entryPoint = soleEntryPoint(wgsl, opts)
  return yield* compilerSteps('tint', tintBin, opts.nativeOverrides ? wgsl : constant, (wgslPath, spvPath) => [
    '--format', 'spirv', '--entry-point', entryPoint,
    ...(native.length ? ['--overrides', native.join(',')] : []),
    ...(opts.validate ? ['--validate'] : []),
    '-o', spvPath, wgslPath,
  ], opts)
}

/** `OpSource`, `OpName`, `OpLine` and the like: what a compiler says about the source, not code. */
const SPIRV_DEBUG_OPS = new Set([2, 3, 4, 5, 6, 7, 8, 317, 330])

/** Sizes of a SPIR-V module, read from its instruction stream. `bodyInstructions` are those inside functions. */
export function spirvStats(spirv) {
  const view = new DataView(spirv.buffer, spirv.byteOffset, spirv.byteLength)
  if (spirv.byteLength < 20 || spirv.byteLength % 4 || view.getUint32(0, true) !== 0x07230203) throw new Error('not a valid SPIR-V binary')
  const version = view.getUint32(4, true)
  const stats = { binaryBytes: spirv.byteLength, instructions: 0, bodyInstructions: 0, functions: 0, blocks: 0, variables: 0, debugInstructions: 0 }
  let inBody = false
  for (let at = 20; at < spirv.byteLength;) {
    const word = view.getUint32(at, true)
    const op = word & 0xffff
    const size = (word >>> 16) * 4
    if (!size || at + size > spirv.byteLength) throw new Error(`not a valid SPIR-V binary: bad instruction length at byte ${at}`)
    if (op === 54) { stats.functions++; inBody = true } // OpFunction
    if (op === 248) stats.blocks++ // OpLabel
    if (op === 59) stats.variables++ // OpVariable
    if (SPIRV_DEBUG_OPS.has(op)) stats.debugInstructions++
    if (inBody) stats.bodyInstructions++
    if (op === 56) inBody = false // OpFunctionEnd
    stats.instructions++
    at += size
  }
  return { spirvVersion: `${(version >>> 16) & 0xff}.${(version >>> 8) & 0xff}`, ...stats }
}

/** Lists Vulkan physical devices visible to `vk-shader-isa`. */
export function listDevices({ binaryPath, env: given } = {}) {
  const env = judgedEnv('vk-shader-isa --list-devices', { binaryPath, env: given })
  const bin = binaryPath ?? ensureBinary()
  const res = spawnSync(bin, ['--list-devices'], { encoding: 'utf8', timeout: 15_000, ...spawnEnv(env) })
  if (res.status !== 0) {
    const sig = res.signal ? ` (signal ${res.signal})` : ''
    throw new Error(`vk-shader-isa --list-devices failed (exit ${res.status}${sig}): ${(res.stderr || res.stdout || '').trim()}`)
  }
  return JSON.parse(res.stdout)
}

/**
 * With `analyzeIr`, reads each executable's IR (sass-analyze.ts) and attaches it as `irAnalysis`. An executable that
 * already has one keeps it. A driver that returned no text gives `{ available: false, reason }`, not zero spills.
 */
function withIrAnalysis(report, opts, wgsl) {
  if (!opts.analyzeIr || !Array.isArray(report?.executables)) return report
  return {
    ...report,
    executables: report.executables.map((e) => (
      e.irAnalysis ? e : { ...e, irAnalysis: analyzeExecutableIr(e, { wgsl, entryPoint: opts.entryPoint ?? report.entryPoint }) }
    )),
  }
}

/** The WGSL inspector of these options. An injected one gets its reports analysed as the native one does. */
function wgslInspector(opts) {
  if (!opts.inspectWgsl) return inspectWgslAsync
  return async (wgsl, o) => withIrAnalysis(await opts.inspectWgsl(wgsl, o.analyzeIr ? { ...o, dumpIr: true } : o), o, wgsl)
}

/** Runs `vk-shader-isa` on a SPIR-V file path. */
export function inspectSpirv(spvPath, opts = {}) {
  return runStepsSync(spirvSteps(spvPath, opts))
}

function* spirvSteps(spvPath, opts) {
  const env = judgedEnv('Vulkan shader compilation', opts)
  if (opts.validateSpirv) {
    const spirvVal = findSpirvVal()
    if (spirvVal) {
      const val = yield [spirvVal, [spvPath], { encoding: 'utf8', timeout: 30_000 }]
      if (val.status !== 0) {
        throw new Error(
          `spirv-val rejected ${spvPath} (exit ${val.status}):\n${(val.stderr || val.stdout || '').trim()}`,
        )
      }
    }
  }

  const bin = opts.binaryPath ?? ensureBinary()
  const args = ['--spv', spvPath]
  if (opts.stage) args.push('--stage', opts.stage)
  if (opts.entryPoint) args.push('--entry', opts.entryPoint)
  if (opts.device) args.push('--device', String(opts.device))
  if (opts.layoutPath) args.push('--layout', opts.layoutPath)
  if (opts.dumpIr || opts.analyzeIr) args.push('--dump-ir')

  const t0 = performance.now()
  const res = yield [bin, args, { encoding: 'utf8', timeout: opts.timeoutMs ?? 120_000, maxBuffer: 32 * 1024 * 1024, ...spawnEnv(env) }]
  const vulkanMs = Number((performance.now() - t0).toFixed(1))
  if (res.error) {
    throw new Error(`Failed to execute vk-shader-isa at ${bin}: ${res.error.message}`)
  }
  if (res.status !== 0) {
    const why = res.signal ? `terminated by signal ${res.signal}` : `exited ${res.status}`
    const detail = (res.stderr || res.stdout || '').trim()
    throw new Error(
      `vk-shader-isa ${why} for ${spvPath}` +
      (detail ? `:\n${detail}` : '') +
      `\nHint: validate the SPIR-V module with 'spirv-val ${spvPath}' if the driver rejected or crashed on it.`,
    )
  }
  const parsed = parseVkShaderIsaOutput(res.stdout)
  return withIrAnalysis({
    source: opts.sourceLabel ?? spvPath,
    ...parsed,
    timingMs: { nagaMs: 0, vulkanMs, totalMs: vulkanMs },
  }, opts, opts.irWgsl)
}

/**
 * Compiles WGSL (file path or source string) to SPIR-V and inspects it on Vulkan. `opts.compiler` is `naga` (the
 * default), `tint` or `auto`; the report names the one that ran.
 */
export function inspectWgsl(sourceOrPath, opts = {}) {
  return runStepsSync(wgslSteps(sourceOrPath, opts))
}

/** `inspectWgsl` without blocking, so that several can run at once. Each call works in a temporary folder of its own. */
export async function inspectWgslAsync(sourceOrPath, opts = {}) {
  return runSteps(wgslSteps(sourceOrPath, opts))
}

function* wgslSteps(sourceOrPath, opts) {
  const isPath = opts.isFile ?? (
    typeof sourceOrPath === 'string' &&
    !sourceOrPath.includes('\n') &&
    sourceOrPath.length < 512 &&
    existsSync(sourceOrPath)
  )
  const rawWgsl = isPath ? readFileSync(sourceOrPath, 'utf8') : String(sourceOrPath)
  const sourceLabel = opts.sourceLabel ?? (isPath ? resolve(sourceOrPath) : '<inline-wgsl>')
  const replacedWgsl = opts.replace?.length ? applyWgslReplacements(rawWgsl, opts.replace) : rawWgsl
  const wgsl = opts.materializeOverrides === false
    ? replacedWgsl
    : materializeOverrides(replacedWgsl, opts.overrides ?? {}, { allowUnknown: !!opts.allowUnknownOverrides })

  checkEntryPoint(wgsl, { ...opts, sourceLabel })

  const env = judgedEnv('Vulkan shader compilation', opts)
  // Before the native tool is built or a GPU is asked: a missing compiler is the caller's to fix.
  const found = resolveCompiler(opts.compiler, opts)
  const { compiler, compilerBin } = found
  const compile = compiler === 'tint' ? tintSteps : nagaSteps
  const entryPoint = compiler === 'tint' ? soleEntryPoint(wgsl, { ...opts, sourceLabel }) : opts.entryPoint
  const bin = opts.binaryPath ?? ensureBinary()

  const dir = mkdtempSync(join(tmpdir(), 'vw-shader-isa-'))
  try {
    const built = yield* compile(wgsl, {
      dir, sourceLabel, entryPoint, stage: opts.stage, spirvVersion: opts.spirvVersion, materializeOverrides: false,
      nagaBin: compilerBin, tintBin: compilerBin,
    })
    const compileMs = Number(built.compileMs.toFixed(1))

    const report = yield* spirvSteps(join(dir, 'shader.spv'), {
      ...opts,
      entryPoint,
      validateSpirv: false,
      binaryPath: bin,
      env,
      sourceLabel,
      irWgsl: wgsl,
    })
    return {
      ...report,
      ...compilerOf(found),
      ...diagnosticsOf(built.diagnostics),
      timingMs: sumTimings([{ [`${compiler}Ms`]: compileMs, vulkanMs: report.timingMs.vulkanMs }]),
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** Adds up the timings of reports. `tintMs` is there only when Tint ran, so that naga's reports stay as they were. */
function sumTimings(timings) {
  const sum = (key) => timings.reduce((n, t) => n + (t?.[key] ?? 0), 0)
  const round = (n) => Number(n.toFixed(1))
  const nagaMs = sum('nagaMs'), tintMs = sum('tintMs'), vulkanMs = sum('vulkanMs')
  return {
    nagaMs: round(nagaMs),
    ...(timings.some((t) => t?.tintMs !== undefined) ? { tintMs: round(tintMs) } : {}),
    vulkanMs: round(vulkanMs),
    totalMs: round(nagaMs + tintMs + vulkanMs),
  }
}

// ── .vxshader compilation & WGSL harness wrapper ─────────────────────────────

function toPascal(snake) {
  return snake.split(/[^a-zA-Z0-9]+/).filter(Boolean).map((p) => p[0].toUpperCase() + p.slice(1)).join('')
}

function loadVxBundleFiles(entryPath) {
  const rootDir = dirname(resolve(entryPath))
  const entryName = resolve(entryPath).slice(rootDir.length + 1).replaceAll('\\', '/')
  const files = new Map()
  const queue = [entryName]
  while (queue.length) {
    const rel = queue.shift()
    if (files.has(rel)) continue
    const abs = resolve(rootDir, rel)
    if (!existsSync(abs)) continue
    const src = readFileSync(abs, 'utf8')
    files.set(rel, src)
    for (const m of src.matchAll(/import\s+\w+\s+from\s+"([^"]+)"/g)) {
      const target = resolve(dirname(abs), m[1])
      if (target.startsWith(rootDir + '/')) {
        queue.push(target.slice(rootDir.length + 1).replaceAll('\\', '/'))
      }
    }
  }
  return { files, entryName }
}

/**
 * Wraps the WGSL library emitted by `engine/shader/compile.ts` into an executable
 * fragment or compute entry point so Vulkan compiles the full shader body with no dead-code removal.
 */
export function wrapVxShaderWgsl(ir, libraryWgsl, stage = 'fragment') {
  const pascal = toPascal(ir.name)
  const inType = `${pascal}In`
  const paramType = `${pascal}Params`
  const evalFn = `${ir.name}_eval`

  const readField = (field, slot) => {
    switch (field.type) {
      case 'float':
      case 'unit': return `vx_in[base + ${slot}u].x`
      case 'bool': return `(vx_in[base + ${slot}u].x > 0.5)`
      case 'vec2': return `vx_in[base + ${slot}u].xy`
      case 'vec3':
      case 'color': return `vx_in[base + ${slot}u].xyz`
      case 'vec4': return `vx_in[base + ${slot}u]`
      default: return `vx_in[base + ${slot}u].x`
    }
  }

  const outExpr = (field) => {
    const ref = `res.${field.name}`
    switch (field.type) {
      case 'float':
      case 'unit': return `vec4f(${ref}, 0.0, 0.0, 1.0)`
      case 'bool': return `vec4f(select(0.0, 1.0, ${ref}), 0.0, 0.0, 1.0)`
      case 'vec2': return `vec4f(${ref}, 0.0, 1.0)`
      case 'vec3':
      case 'color': return `vec4f(${ref}, 1.0)`
      case 'vec4': return ref
      default: return `vec4f(0.0)`
    }
  }

  const inArgs = ir.inputs.map((f, idx) => readField(f, idx)).join(', ')
  const hasParams = ir.params.length > 0
  const strideDecl = 'const VX_STRIDE: u32 = ' + Math.max(1, ir.inputs.length) + 'u;'
  const callExpr = hasParams ? `${evalFn}(${inType}(${inArgs}), vx_params)` : `${evalFn}(${inType}(${inArgs}))`
  const accumLines = ir.outputs.map((f, idx) => `  acc += ${outExpr(f)} * ${idx === 0 ? '1.0' : `0.${idx + 1}`};`).join('\n')

  const bindings = [
    strideDecl,
    `@group(0) @binding(0) var<storage, read> vx_in: array<vec4f>;`,
    ...(hasParams ? [`@group(0) @binding(1) var<uniform> vx_params: ${paramType};`] : []),
    ...(stage === 'compute' ? [`@group(0) @binding(2) var<storage, read_write> vx_out: array<vec4f>;`] : []),
  ].join('\n')

  if (stage === 'compute') {
    return `${libraryWgsl}\n${bindings}\n@compute @workgroup_size(64)\nfn cs_vx(@builtin(global_invocation_id) gid: vec3u) {\n  let base = gid.x * VX_STRIDE;\n  let res = ${callExpr};\n  var acc = vec4f(0.0);\n${accumLines}\n  vx_out[gid.x] = acc;\n}\n`
  }
  return `${libraryWgsl}\n${bindings}\n@fragment\nfn fs_vx(@builtin(position) pos: vec4f) -> @location(0) vec4f {\n  let base = (u32(pos.x) + u32(pos.y) * 1920u) * VX_STRIDE;\n  let res = ${callExpr};\n  var acc = vec4f(0.0);\n${accumLines}\n  return acc;\n}\n`
}

async function compileVxShaderSource(vxPath, rawStage) {
  const absPath = resolve(vxPath)
  if (!existsSync(absPath)) {
    throw usageError(`Cannot find .vxshader file: ${absPath}`)
  }
  if (statSync(absPath).isDirectory()) {
    throw usageError(`Expected a .vxshader file, got a directory: ${absPath}`)
  }
  const stage = rawStage === 'compute' ? 'compute' : 'fragment'
  const src = readFileSync(absPath, 'utf8')

  let compiled
  if (/\bimport\s+\w+\s+from\s+"/.test(src)) {
    const { shaderBundle } = await import('../shader/bundle.ts')
    const { files, entryName } = loadVxBundleFiles(absPath)
    compiled = shaderBundle(files).compile(entryName, stage)
  } else {
    const { compileShader } = await import('../shader/compile.ts')
    compiled = compileShader(src, stage)
  }
  if (!compiled.ok || !compiled.wgsl || !compiled.ir) {
    const msgs = (compiled.diagnostics ?? []).map((d) => `${d.code}: ${d.message}`).join('; ')
    throw new Error(`Failed to compile .vxshader '${absPath}': ${msgs || 'unknown error'}`)
  }

  return {
    absPath,
    stage,
    entryPoint: stage === 'compute' ? 'cs_vx' : 'fs_vx',
    wrappedWgsl: wrapVxShaderWgsl(compiled.ir, compiled.wgsl, stage),
    vxShader: {
      name: compiled.ir.name,
      inputs: compiled.ir.inputs.map((i) => `${i.name}:${i.type}`),
      params: compiled.ir.params.map((p) => `${p.name}:${p.type}`),
      outputs: compiled.ir.outputs.map((o) => `${o.name}:${o.type}`),
    },
  }
}

/**
 * Compiles a `.vxshader` file (supporting relative imports via bundle.ts) into WGSL -> SPIR-V -> Vulkan ISA stats.
 */
export async function inspectVxShader(vxPath, opts = {}) {
  const { absPath, stage, entryPoint, wrappedWgsl, vxShader } = await compileVxShaderSource(vxPath, opts.stage)
  const runInspect = wgslInspector(opts)
  const report = await runInspect(wrappedWgsl, {
    ...opts,
    isFile: false,
    stage,
    entryPoint,
    sourceLabel: absPath,
  })
  return {
    ...report,
    vxShader,
  }
}

// ── Engine pass WGSL extraction (browser-free) ───────────────────────────────

function installWebGpuGlobals() {
  globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
  globalThis.GPUBufferUsage ??= {
    MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16,
    VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512,
  }
  globalThis.GPUTextureUsage ??= {
    COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16,
  }
  globalThis.GPUColorWrite ??= { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 }
  globalThis.GPUMapMode ??= { READ: 1, WRITE: 2 }
}

/** What a pipeline fixes besides its shader. Two that differ here are different pipelines, whatever their shaders. */
function pipelineState(d) {
  const plain = (v) => JSON.stringify(v, (_, x) => (x?.__wgsl !== undefined ? createHash('sha256').update(x.__wgsl).digest('hex').slice(0, 16) : x))
  if (d.compute) return plain([d.layout])
  const { targets } = d.fragment ?? {}
  return plain([d.layout, d.vertex, targets, d.primitive, d.depthStencil, d.multisample])
}

async function createRecordingDevice({ behindLoader = false } = {}) {
  installWebGpuGlobals()
  const { getPipelineRegistrySnapshot, markLoaderDismissed, onLatePipelineCompile } = await import('../page/pipeline-registry.ts')
  const pipelines = []
  const stub = (extra = {}) => ({ destroy() {}, createView() { return {} }, ...extra })
  const recordCompute = (d) => {
    pipelines.push({
      label: d.label || d.compute.entryPoint || 'compute',
      stage: 'compute',
      entryPoint: d.compute.entryPoint,
      overrides: d.compute.constants ?? {},
      wgsl: d.compute.module.__wgsl,
      shader: d.compute.module.__label,
      state: pipelineState(d),
      autoLayout: d.layout === 'auto',
    })
    return stub()
  }
  const recordRender = (d) => {
    const targetStage = d.fragment ? 'fragment' : 'vertex'
    const stageDesc = d.fragment ?? d.vertex
    pipelines.push({
      label: d.label || stageDesc.entryPoint || targetStage,
      stage: targetStage,
      entryPoint: stageDesc.entryPoint,
      overrides: stageDesc.constants ?? {},
      wgsl: stageDesc.module.__wgsl,
      shader: stageDesc.module.__label,
      state: pipelineState(d),
      autoLayout: d.layout === 'auto',
      ...(d.vertex?.constants ? { vertexConstants: d.vertex.constants } : {}),
    })
    return stub()
  }
  const device = {
    features: new Set(['shader-f16', 'float32-filterable', 'rg11b10ufloat-renderable', 'timestamp-query', 'subgroups']),
    limits: { maxStorageBufferBindingSize: 1 << 30, maxBufferSize: 1 << 30, maxTextureDimension2D: 8192, minUniformBufferOffsetAlignment: 256 },
    queue: { writeBuffer() {}, writeTexture() {}, submit() {}, onSubmittedWorkDone: async () => {} },
    createShaderModule(desc) {
      return { __wgsl: desc.code, __label: desc.label, getCompilationInfo: async () => ({ messages: [] }) }
    },
    createBindGroupLayout(d) { return { __bgl: d } },
    createPipelineLayout(d) { return { __pl: d } },
    createBindGroup(d) { return { __bg: d } },
    createBuffer(d) { return stub({ size: d.size, getMappedRange: () => new ArrayBuffer(d.size), unmap() {} }) },
    createTexture(d) { return stub({ size: d.size }) },
    createSampler(d) { return stub() },
    createComputePipeline: recordCompute,
    createComputePipelineAsync: async (d) => recordCompute(d),
    createRenderPipeline: recordRender,
    createRenderPipelineAsync: async (d) => recordRender(d),
  }
  // The registry names the warm phase of a pipeline only when it is made after the loader, and then not of the phases
  // that may be late. If all of those that it leaves out are in one phase, that is the phase of the rest.
  const phases = new Map()
  if (!behindLoader) markLoaderDismissed(device)
  onLatePipelineCompile(device, (e) => { phases.set(e.label, e.warmPhase) })
  /** The recorded pipelines, each with the `warmPhase` the page registered it with, or null when that is not known. */
  const registered = async () => {
    await new Promise((done) => { setImmediate(done) })
    const { byPhase } = getPipelineRegistrySnapshot(device)
    const silent = ['upgrade', 'idle', 'studio'].filter((phase) => byPhase[phase] > 0)
    const rest = silent.length === 1 ? silent[0] : null
    return pipelines.map((p) => ({ ...p, warmPhase: phases.get(p.label) ?? rest }))
  }
  return { device, pipelines, registered }
}

const DEFAULT_CITY_WORLD = {
  stride: 1024,
  levels: Array.from({ length: 6 }, () => ({ grid: [16, 8, 16] })),
  options: { grid: [16, 8, 16], fine: 0, bricks: true, surveyedWalls: true, fineSun: false },
}

// Record one march registration at a time. The page only schedules upgrades behind the loader,
// where the late-compile observer is silent, so read the change in the registry's own counts.
async function marchRecorder() {
  const { device, pipelines } = await createRecordingDevice({ behindLoader: true })
  const { DEFAULT_MAX_CONCURRENT_ASYNC_COMPILES, initPipelineRegistry, getPipelineRegistrySnapshot, WARM_PHASES } = await import('../page/pipeline-registry.ts')
  // Leave one slot for upgrades beside the slots the loader reserves for boot.
  initPipelineRegistry(device, { upgrades: true, maxConcurrentCompiles: DEFAULT_MAX_CONCURRENT_ASYNC_COMPILES + 1 })
  const record = async (label, make) => {
    const before = getPipelineRegistrySnapshot(device).byPhase
    await make()
    // warmShade queues the compile without waiting for it.
    await new Promise((done) => setImmediate(done))
    const after = getPipelineRegistrySnapshot(device).byPhase
    if (pipelines.length !== 1) throw new Error(`${label}: expected one march pipeline, recorded ${pipelines.length}`)
    const warmPhase = WARM_PHASES.find((phase) => after[phase] > before[phase])
    return { ...pipelines.pop(), label, warmPhase }
  }
  return { device, record, pipelines }
}

async function buildStubMarchState({ useF16 = true, tier = 'med' } = {}) {
  const [{ MarchState }, { QUALITY_SPECS }] = await Promise.all([
    import('../page/march/state.ts'),
    import('../page/perf-mode.ts'),
  ])
  const q = QUALITY_SPECS[tier]
  const st = new MarchState()
  st.format = 'rgba16float'
  st.hasCompute = true
  st.behind = false
  st.isPhone = false
  st.inlineRefl = true
  st.canF16 = useF16
  st.canGroundTrails = true
  st.maps = true
  st.gtaoWanted = !!q.gtao
  st.giOn = !!q.gi
  st.fastShadeOn = !!q.fastShade
  st.autotileOn = !q.fastShade && !!q.autotile
  st.splitReflOn = false
  st.brickSurfaceEnabled = true
  st.groundTrailsEnabled = true
  st.foliageShadeEnabled = true
  st.foliageWarpEnabled = true
  st.upperWindowEnabled = true
  st.layeredAsphaltEnabled = true
  st.podiumBoot = false
  st.shadeExtraConstants = {}
  st.visExtraConstants = {}
  st.world = DEFAULT_CITY_WORLD
  return { st, q }
}

/**
 * Passes whose own `engine/page` code makes their pipelines on a recording device, with the options the page gives it,
 * so labels, entry points, constants and WGSL are the game's own. `gi/sample.ts` makes no pipeline: it is WGSL that the
 * recorded GI passes include.
 */
const RECORDED_PASSES = {
  async pagedCascadeMips(device) {
    const { GpuCascadeMips } = await import('../page/paged-cascade-mips.ts')
    await new GpuCascadeMips(device, 0, 1024).whenWarm()
  },
  async gtao(device) {
    const { createGtao, createContactShadowPass } = await import('../page/gtao.ts')
    await createGtao(device, [1920, 1080], { halfRes: true, temporal: true, visInput: true, skipPrivateRaw: true })
    await createContactShadowPass(device, 'rgba16float').warm()
  },
  async froxelFog(device) {
    const { createFroxelFog } = await import('../page/froxel-fog.ts')
    await createFroxelFog(device)
  },
  async gi(device) {
    const { createVoxelGI } = await import('../page/gi.ts')
    await createVoxelGI(device)
  },
  async glow(device, { f16 }) {
    const { glow } = await import('../page/glow.ts')
    const pass = await glow({ device, format: 'bgra8unorm', canF16: f16 })
    await pass.warmFirst5m()
    // These two report a failed build by returning false.
    if (!await pass.warmFx() || !await pass.warmLook()) throw new Error("glow's effect or look pipelines could not be built")
  },
  async far(device, { pipelines }) {
    const { far } = await import('../page/far.ts')
    // The model resolves its tiles against the page's address. Other modules ask whether there is a page, so it goes again.
    const bare = globalThis.location === undefined
    if (bare) globalThis.location = new URL('https://recorded.invalid/')
    try {
      // One empty tile: enough for the model to make its pipelines, with nothing to fetch.
      await far(device, 'rgba16float', () => null, 'https://recorded.invalid/', { size: 1, bands: [], lods: [], tiles: { '0_0': [] } })
    } finally {
      if (bare) delete globalThis.location
    }
    // It makes the culling pipelines, and those that draw what the culling left, behind its own back.
    for (let turn = 0; turn < 1000 && pipelines.filter((p) => p.label.endsWith(' shown')).length < 8; turn++) {
      await new Promise((done) => { setImmediate(done) })
    }
    if (!pipelines.some((p) => p.label.endsWith(' shown'))) throw new Error("the far model's culled pipelines were not made")
  },
  async marchRefl(device, { f16 }) {
    const [{ reflCode }, lib, { LANDMARK_LIGHT }, { PANE_LIGHT, LIT_LETTERS, EDITS, TRIES }, pipes, { makeLampTiles }] = await Promise.all([
      import('../page/march-trace/refl.ts'), import('../page/march/wgsl-lib.ts'), import('../page/march/materials.ts'),
      import('../page/march/config.ts'), import('../page/march/pipelines.ts'), import('../page/march-shade/lamp-tiles.ts'),
    ])
    const { GLOBALS, GLASS, AIR, NOISE, sunlitText, lightWgsl } = lib
    const code = reflCode(DEFAULT_CITY_WORLD, {
      GLOBALS, LIGHT: lightWgsl(f16), GLASS, AIR, NOISE, LANDMARK_LIGHT, sunlitText, PANE_LIGHT, LIT_LETTERS, EDITS, TRIES,
    }, f16)
    const module = device.createShaderModule({ label: 'march-refl', code })
    const st = { device, hasCompute: true, reflExtraConstants: {} }
    await Promise.all([
      pipes.makeReflClassifyPipeline(st, module), pipes.makeTileSpansPipeline(st, module),
      pipes.makeReflTracePipeline(st, module, false), pipes.makeReflTracePipeline(st, module, true),
      pipes.makeReflDenoisePipeline(st, module),
      pipes.makeEnvProbePipeline(st, module, false), pipes.makeEnvProbePipeline(st, module, true),
      makeLampTiles(device, device.createBindGroupLayout({ entries: [] })),
    ])
  },
}

async function extractRecordedPass(passName, opts) {
  const { device, pipelines: recorded, registered } = await createRecordingDevice()
  await RECORDED_PASSES[passName](device, { f16: opts.f16 ?? true, pipelines: recorded })
  const pipelines = await registered()
  const list = pipelines.filter((p) => (!opts.pipeline || opts.pipeline === 'all' || p.label === opts.pipeline)
    && (!opts.entryPoint || p.entryPoint === opts.entryPoint))
  if (!list.length) {
    const asked = [opts.pipeline && `--pipeline '${opts.pipeline}'`, opts.entryPoint && `--entry '${opts.entryPoint}'`].filter(Boolean).join(' ')
    throw usageError(`No ${passName} pipeline matches ${asked}. Available: ${pipelines.map((p) => `${p.label} (${p.entryPoint})`).join(', ')}.`)
  }
  return list.map((p) => ({ ...p, overrides: { ...p.overrides, ...(opts.overrides ?? {}) } }))
}

/** The name in ENGINE_PASSES or ON_DEMAND_ENGINE_PASSES for `froxel-fog` or `froxelFog`. A name that is not there comes back as it was. */
export function enginePassName(name) {
  const camel = String(name).replace(/-([a-z])/g, (_, c) => c.toUpperCase())
  return PASS_NAMES.includes(camel) ? camel : name
}

/** The shading module of the city, which the whole-screen pipelines and the tiled ones share. */
async function marchShadeWgsl(useF16) {
  const [
    { shadeCode },
    { GLOBALS, SCREEN, lightWgsl, GLASS, AIR, NOISE, FOG, sunlitText },
    { PAINT, AUTOTILE, NIGHT_WALL, LANDMARK_LIGHT, LEAF_NIGHT },
    { PANE_LIGHT, LIT_LETTERS, EDITS, TRIES, THROUGH },
    { SUN_AROUND, SUN_SIDE, SUN_TILE },
    { WATER_CAUSTICS_WGSL, waterCausticsBinding },
  ] = await Promise.all([
    import('../page/march-shade.ts'),
    import('../page/march/wgsl-lib.ts'),
    import('../page/march/materials.ts'),
    import('../page/march/config.ts'),
    import('../page/sun.ts'),
    import('../page/water.ts'),
  ])
  const shadeDeps = {
    GLOBALS, SCREEN, LIGHT: lightWgsl(useF16), GLASS, PAINT: PAINT + AUTOTILE, AIR, NOISE,
    NIGHT_WALL, LANDMARK_LIGHT, LEAF_NIGHT, FOG, sunlitText,
    PANE_LIGHT, LIT_LETTERS, EDITS, TRIES, THROUGH,
    SUN_AROUND, SUN_SIDE, SUN_TILE,
    WATER_CAUSTICS_WGSL,
    WATER_CAUSTICS_BINDING: waterCausticsBinding(3, 8),
  }
  return shadeCode(DEFAULT_CITY_WORLD, shadeDeps, useF16, false, true)
}

/**
 * The tiled shading pipelines of the live city: six buckets by day and by night. The page's own `warmClassPipelines`
 * makes them, for the settings of the `high` tier once its lights, GI and reflections are up, so the variants, the
 * constants and the buckets are whatever the page decides.
 */
async function extractTiledShade(opts) {
  const entry = opts.entryPoint || 'fs'
  if (!MARCH_SHADE_TILED_ENTRIES.includes(entry)) {
    throw usageError(`Unknown marchShadeTiled entry '${entry}'. Valid entries: ${MARCH_SHADE_TILED_ENTRIES.join(', ')}.`)
  }
  const [{ shadeVariant, warmClassPipelines }, { SHADE_TILE_BUCKETS, SHADE_TILE_BUCKET_NAMES }] = await Promise.all([
    import('../page/march/pipelines.ts'), import('../page/march-shade/tile-lists.ts'),
  ])
  const useF16 = opts.f16 ?? true
  const { device, pipelines: recorded } = await marchRecorder()
  const { st, q } = await buildStubMarchState({ useF16, tier: 'high' })
  Object.assign(st, {
    device, tileListsOn: true, splitReflOn: !!q.splitRefl, clusterExpected: true, restirExpected: !!q.restir,
    shadeClassCompileByVariant: new Map(),
    shadeModNow: device.createShaderModule({ label: 'march-shade', code: await marchShadeWgsl(useF16) }),
  })
  // The day variant on screen. The page adds its night neighbour itself.
  warmClassPipelines(st, shadeVariant(st, { mirrors: !!q.mirrors, useGtao: !!q.gtao, useGi: !!q.gi, useSplitRefl: !!q.splitRefl }))
  const sets = st.shadeClassPipelines
  for (let turn = 0; turn < 1000 && [...sets.keys()].some((key) => sets.status(key) === 'warming'); turn++) {
    await new Promise((done) => { setImmediate(done) })
  }
  const ready = [...sets.keys()].filter((key) => sets.has(key))
  // It also queues the lamp tile dispatches (`march-shade/lamp-tiles.ts`), which draw no bucket. `marchRefl` reports those.
  const pipelines = recorded.filter((p) => p.vertexConstants?.TILE_BUCKET !== undefined)
  if (ready.length !== 2 || pipelines.length !== 2 * SHADE_TILE_BUCKETS) {
    throw new Error(`expected a day and a night set of ${SHADE_TILE_BUCKETS} tiled shading pipelines, the page made ${pipelines.length} in ${ready.length} sets`)
  }
  const all = pipelines.map(({ vertexConstants, ...p }) => {
    const time = p.overrides.NIGHT ? 'night' : 'day'
    const bucket = SHADE_TILE_BUCKET_NAMES[vertexConstants.TILE_BUCKET]
    const stage = entry === 'fs' ? {} : { stage: 'vertex', entryPoint: entry, overrides: vertexConstants }
    // `upgrade` is the only phase that warmClassPipelines registers with.
    return { ...p, ...stage, time, bucket, label: `marchShadeTiled:${time}:${bucket}${entry === 'fs' ? '' : `:${entry}`}`, warmPhase: 'upgrade' }
  })
  const asked = opts.pipeline ?? 'all'
  const list = all.filter((p) => asked === 'all' || [p.time, p.bucket, `${p.time}:${p.bucket}`, p.label].includes(asked))
  if (!list.length) {
    throw usageError(`Unknown marchShadeTiled --pipeline '${asked}'. Valid: day, night, ${SHADE_TILE_BUCKET_NAMES.join(', ')}, <day|night>:<bucket>, all.`)
  }
  return list.map(({ time: _time, bucket: _bucket, ...p }) => ({ ...p, overrides: { ...p.overrides, ...opts.overrides } }))
}

/**
 * Extracts real engine WGSL + entry points + specialization overrides directly from
 * `engine/page/*` modules without launching a browser.
 */
export async function extractEnginePassShaders(name, opts = {}) {
  const passName = enginePassName(name)
  if (Object.hasOwn(RECORDED_PASSES, passName)) return extractRecordedPass(passName, opts)
  if (passName === 'marchShadeTiled') return extractTiledShade(opts)
  if (passName === 'marchVis') {
    if (opts.pipeline) {
      throw usageError(
        `--pipeline '${opts.pipeline}' is not supported for pass 'marchVis'. ` +
        `Use --entry <name> instead (${MARCH_VIS_ENTRIES.join(', ')}).`,
      )
    }
    let selectedSpecs
    if (opts.entryPoint) {
      if (!MARCH_VIS_ENTRIES.includes(opts.entryPoint)) {
        throw usageError(`Unknown marchVis entry '${opts.entryPoint}'. Valid entries: ${MARCH_VIS_ENTRIES.join(', ')}.`)
      }
      selectedSpecs = [MARCH_VIS_SPECS.find((s) => s.entryPoint === opts.entryPoint)]
    } else {
      selectedSpecs = MARCH_VIS_SPECS
    }
    const [
      { visCode },
      march,
      { GLOBALS, HANDOVER, EDITED, GLASS },
      { LIT_LETTERS, EDITS, TRIES, THROUGH, PANES },
    ] = await Promise.all([
      import('../page/march-trace.ts'),
      import('../page/march/pipelines.ts'),
      import('../page/march/wgsl-lib.ts'),
      import('../page/march/config.ts'),
    ])
    const traceDeps = { GLOBALS, HANDOVER, EDITED, GLASS, LIT_LETTERS, EDITS, TRIES, THROUGH, PANES }
    const wgsl = visCode(DEFAULT_CITY_WORLD, traceDeps, false)
    // Match live desktop SF pipelines in engine/page/march/pipelines.ts (mirrors=true, far=true, isUnder=false, foliageWarp=true).
    const { device, record } = await marchRecorder()
    const st = { device, hasCompute: true, farWallsEnabled: true, nearLaterEnabled: true, panesLaterEnabled: true, visExtraConstants: {} }
    const mod = device.createShaderModule({ label: 'march-vis', code: wgsl })
    const makers = {
      coarse: march.makeVisCoarsePipeline, edges: march.makeVisEdgePipeline, panes: march.makeVisPanesPipeline,
      flat: march.makeVisFlatPipeline, near: march.makeVisNearPipeline, walls: march.makeVisWallsPipeline,
      fallback: march.makeVisPipeline,
    }
    const specs = []
    for (const spec of selectedSpecs) {
      const pipeline = await record(spec.label, () => makers[spec.kind](st, mod, true, true, false, true))
      specs.push({ ...pipeline, role: spec.role, overrides: { ...pipeline.overrides, ...opts.overrides } })
    }
    return specs
  }

  if (passName === 'marchShade') {
    const entry = opts.entryPoint || 'fs'
    if (!MARCH_SHADE_ENTRIES.includes(entry)) {
      throw usageError(`Unknown marchShade entry '${entry}'. Valid entries: ${MARCH_SHADE_ENTRIES.join(', ')}.`)
    }
    const variantSel = opts.pipeline || 'all'
    const variants = variantSel === 'all'
      ? MARCH_SHADE_VARIANTS
      : MARCH_SHADE_VARIANTS.includes(variantSel)
        ? [variantSel]
        : null
    if (!variants) {
      throw usageError(
        `Unknown marchShade variant --pipeline '${variantSel}'. ` +
        `Valid variants: ${MARCH_SHADE_VARIANTS.join(', ')}, all.`,
      )
    }

    const { shading, warmShade } = await import('../page/march/pipelines.ts')
    const useF16 = opts.f16 ?? true
    const wgsl = await marchShadeWgsl(useF16)
    const stage = entry === 'fs' ? 'fragment' : 'vertex'

    // A daytime desktop opening boots the mirror pipeline. It stands in for the night
    // and moving-sun variants while the page warms them, even when inspecting just one.
    const { device, record } = await marchRecorder()
    const { st, q } = await buildStubMarchState({ useF16 })
    st.device = device
    st.shadeModNow = device.createShaderModule({ label: 'march-shade', code: wgsl })
    const day = await record('marchShade:day', async () => {
      const [mirrors] = await shading(st, st.shadeModNow, false, !!q.gtao, false, true)
      st.initMirrors = mirrors
    })
    const specs = []
    for (const vName of variants) {
      const night = vName === 'night'
      st.liveSun = vName === 'live-sun'
      const pipeline = vName === 'day' ? day : await record(`marchShade:${vName}`, () => warmShade(st, {
        mirrors: !!q.mirrors, night, useGtao: !!q.gtao, useCluster: night, occ: night, useGi: night && !!q.gi,
      }))
      specs.push({
        ...pipeline, label: `${pipeline.label}${entry === 'fs' ? '' : `:${entry}`}`, stage, entryPoint: entry,
        overrides: { ...pipeline.overrides, ...opts.overrides },
      })
    }
    return specs
  }

  if (passName === 'taa') {
    const { device, registered } = await createRecordingDevice()
    const { createTaa } = await import('../page/taa.ts')
    await createTaa(device, [1920, 1080], {})
    const pipelines = await registered()
    if (opts.entryPoint) {
      throw usageError(
        `--entry '${opts.entryPoint}' is not supported for pass 'taa'. ` +
        `Use --pipeline <name> instead (${pipelines.map((p) => p.label).join(', ')}).`,
      )
    }
    let list = pipelines
    if (opts.pipeline && opts.pipeline !== 'all') {
      list = list.filter((p) => p.label === opts.pipeline)
      if (!list.length) {
        throw usageError(`Unknown taa pipeline '${opts.pipeline}'. Available: ${pipelines.map((p) => p.label).join(', ')}.`)
      }
    }
    return list.map((p) => ({ ...p, overrides: { ...p.overrides, ...(opts.overrides ?? {}) } }))
  }

  if (passName === 'puffs') {
    const { device, registered } = await createRecordingDevice()
    const { puffs } = await import('../page/puffs.ts')
    await puffs(device, 'rgba16float')
    const pipelines = await registered()
    if (opts.entryPoint) {
      throw usageError(
        `--entry '${opts.entryPoint}' is not supported for pass 'puffs'. ` +
        `Use --pipeline <name> instead (${pipelines.map((p) => p.label).join(', ')}).`,
      )
    }
    let list = pipelines
    if (opts.pipeline === 'all') {
      // Keep every captured pipeline.
    } else if (opts.pipeline) {
      list = list.filter((p) => p.label === opts.pipeline)
      if (!list.length) {
        throw usageError(`Unknown puffs pipeline '${opts.pipeline}'. Available: ${pipelines.map((p) => p.label).join(', ')}.`)
      }
    } else {
      // Default to the two canonical smoke shaders matching engine/test/shader-isa.mjs.
      list = list.filter((p) => p.label === 'puffs' || p.label === 'puffs-react')
    }
    return list.map((p) => ({ ...p, overrides: { ...p.overrides, ...(opts.overrides ?? {}) } }))
  }

  throw usageError(`Unknown engine pass '${passName}'. Expected one of: ${PASS_NAMES.join(', ')}, all.`)
}

/**
 * Inspects one engine pass (a name of ENGINE_PASSES or ON_DEMAND_ENGINE_PASSES), or `'all'` for those of CORE_ENGINE_PASSES, on Vulkan.
 */
export async function inspectEnginePass(name, opts = {}) {
  const passName = enginePassName(name)
  if (passName === 'all') {
    if (opts.pipeline || opts.entryPoint) {
      throw usageError(
        `--pipeline and --entry cannot be combined with --pass all; target a single pass (${PASS_NAMES.join(', ')}).`,
      )
    }
    const preparedPasses = await prepareCorePasses(opts)
    const passes = {}
    let totalMs = 0
    let device = 'unknown'
    let driver = 'unknown'
    let compiler = {}
    for (const name of CORE_ENGINE_PASSES) {
      const r = await inspectExtractedPassSpecs(name, preparedPasses[name], opts)
      passes[name] = r
      totalMs += r.timingMs?.totalMs ?? 0
      if (r.device && r.device !== 'unknown') { device = r.device; driver = r.driver }
      compiler = compilerOf(r)
    }
    return {
      pass: 'all',
      device,
      driver,
      ...compiler,
      passes,
      timingMs: { totalMs: Number(totalMs.toFixed(1)) },
    }
  }

  const specs = await extractEnginePassShaders(passName, opts)
  return inspectExtractedPassSpecs(passName, specs, opts)
}

/** The specs of every core pass, for `--pass all`: overrides go to the shaders that declare them, and one that none does is an error. */
async function prepareCorePasses(opts) {
  const userOverrides = opts.overrides ?? {}
  const extracted = {}
  const unionDeclared = new Set()
  for (const name of CORE_ENGINE_PASSES) {
    const specs = await extractEnginePassShaders(name, { ...opts, overrides: {} })
    extracted[name] = specs
    for (const spec of specs) {
      const replaced = opts.replace?.length ? applyWgslReplacements(spec.wgsl, opts.replace) : spec.wgsl
      for (const k of listDeclaredOverrides(replaced)) unionDeclared.add(k)
    }
  }
  const unknown = Object.keys(userOverrides).filter((k) => !unionDeclared.has(k))
  if (unknown.length) {
    throw usageError(
      `Undeclared WGSL override(s) for --pass all: ${unknown.join(', ')}. ` +
      `Declared across engine passes: ${[...unionDeclared].sort().join(', ')}`,
    )
  }

  // Preflight overrides & replacements across ALL passes before inspecting the first one.
  const preparedPasses = {}
  for (const name of CORE_ENGINE_PASSES) {
    preparedPasses[name] = extracted[name].map((spec) => {
      const replaced = opts.replace?.length ? applyWgslReplacements(spec.wgsl, opts.replace) : spec.wgsl
      const declared = listDeclaredOverrides(replaced)
      const matchingUser = Object.fromEntries(
        Object.entries(userOverrides).filter(([k]) => declared.has(k)),
      )
      const merged = { ...spec.overrides, ...matchingUser }
      if (opts.materializeOverrides !== false) {
        materializeOverrides(replaced, merged, { allowUnknown: !!opts.allowUnknownOverrides })
      }
      return { ...spec, overrides: merged }
    })
  }
  return preparedPasses
}

async function inspectExtractedPassSpecs(passName, specs, opts) {
  // Preflight replacements and overrides across ALL matched pipelines before compiling the first one.
  for (const spec of specs) {
    const replaced = opts.replace?.length ? applyWgslReplacements(spec.wgsl, opts.replace) : spec.wgsl
    if (opts.materializeOverrides !== false) {
      materializeOverrides(replaced, spec.overrides ?? {}, { allowUnknown: !!opts.allowUnknownOverrides })
    }
    checkEntryPoint(replaced, { ...spec, sourceLabel: `${passName}/${spec.label}` })
  }
  const runInspect = wgslInspector(opts)
  const results = await mapPool(specs, parseJobs(opts.jobs ?? 1), async (spec) => {
    const r = await runInspect(spec.wgsl, {
      ...opts,
      isFile: false,
      stage: spec.stage,
      entryPoint: spec.entryPoint,
      overrides: spec.overrides,
      sourceLabel: `${passName}/${spec.label}`,
    })
    return { label: spec.label, ...(spec.role ? { role: spec.role } : {}), overrides: spec.overrides, ...r }
  })

  const first = results[0]
  if (results.length === 1) {
    return {
      pass: passName,
      ...first,
    }
  }
  return {
    pass: passName,
    device: first?.device ?? 'unknown',
    vendorId: first?.vendorId ?? 0,
    driver: first?.driver ?? 'unknown',
    ...compilerOf(first),
    pipelines: results,
    timingMs: sumTimings(results.map((r) => r.timingMs)),
  }
}

// ── Pipelines of a saved frame-lab capture ───────────────────────────────────

const STAGES = ['compute', 'fragment', 'vertex']

/** Entry point name to stage, for every entry point the WGSL declares. */
export function entryStages(wgsl) {
  const found = new Map()
  for (const m of stripWgslComments(wgsl).matchAll(/@\s*(compute|fragment|vertex)\b[^{};]*?\bfn\s+([\p{XID_Start}_]\p{XID_Continue}*)/gu)) found.set(m[2], m[1])
  return found
}

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
const wgslOf = (o) => [o.code, o.wgsl].find((v) => typeof v === 'string' && v.trim())

/** Start of a shader module, frame pass or pipeline label to the engine pass that makes it. The first match counts. */
const CAPTURE_LABELS = [
  [/^march-(refl|env-probe|shade-tile-spans|lamp-tiles|lamp-spans)\b/, 'marchRefl'], [/^march-?shade\b/i, 'marchShade'], [/^march-?vis\b/i, 'marchVis'],
  [/^(taa|fsr)\b/, 'taa'], [/^(puffs?|billows|flame-tongues)\b/, 'puffs'], [/^paged-cascade-mips\b/, 'pagedCascadeMips'], [/^(far|hiz-spd)\b/, 'far'],
  [/^gi\b/, 'gi'], [/^(gtao|contact-shadow)\b/, 'gtao'], [/^froxel\b/, 'froxelFog'], [/^glow\b/, 'glow'],
]

/**
 * The engine pass that makes what the page calls `label` (a pipeline, shader module or frame pass), or null.
 * @param {string | undefined} label
 * @returns {string | null}
 */
export function enginePassOfLabel(label) {
  return CAPTURE_LABELS.find(([re]) => re.test(label ?? ''))?.[1] ?? null
}

/**
 * Finds the source of captured pipelines that were saved without it, as frame-lab does today, in this checkout's engine
 * passes. The answer is a function of the pipeline, its frame pass's label and an entry point; it gives
 * `{ wgsl, enginePass }`, or `{ missing }` with the reason.
 */
function checkoutSources() {
  const passes = new Map()
  const load = (name) => {
    if (!passes.has(name)) {
      passes.set(name, extractEnginePassShaders(name, name === 'puffs' ? { pipeline: 'all' } : {}).then(
        (specs) => ({ specs: specs.map((s) => ({ ...s, entries: entryStages(s.wgsl) })) }),
        (err) => ({ error: err.message }),
      ))
    }
    return passes.get(name)
  }
  return async (pipe, framePass, entryPoint) => {
    const shaders = (Array.isArray(pipe.shaders) ? pipe.shaders : []).filter((s) => typeof s === 'string' && s)
    const names = new Set([...shaders, framePass, pipe.label].map(enginePassOfLabel).filter(Boolean))
    if (!names.size) return { missing: 'no engine pass here has such a label' }
    const reasons = []
    for (const name of names) {
      const { specs, error } = await load(name)
      if (error) { reasons.push(`${name} could not be extracted: ${error}`); continue }
      // Entry points such as `fs` are in many modules: the module's label, or else the pipeline's, says which is meant.
      let hits = specs.filter((s) => s.entries.has(entryPoint) && (!shaders.length || !s.shader || shaders.includes(s.shader)))
      if (hits.some((s) => s.label === pipe.label)) hits = hits.filter((s) => s.label === pipe.label)
      if (new Set(hits.map((s) => s.wgsl)).size === 1) return { wgsl: hits[0].wgsl, enginePass: name }
      reasons.push(hits.length
        ? `${name} has several shaders with '${entryPoint}'`
        : `${name} has no '${entryPoint}'${shaders.length ? ` in ${shaders.join(' or ')}` : ''}`)
    }
    return { missing: reasons.join('; ') }
  }
}

/**
 * The stages of one captured pipeline. A capture may hold a list `stages: [{ stage, entryPoint, code, constants }]`,
 * the stage's own fields on the pipeline (`stage`, `entryPoint`, `code`), or frame-lab's summary, which names `entries`
 * and merges the constants of all stages in one map. Source may be called `code` or `wgsl`; a pipeline with none gets
 * this checkout's from `sourceOf`.
 */
async function capturedStages(pipe, framePass, sourceOf) {
  const listed = Array.isArray(pipe.stages) && pipe.stages.every(isObject) && pipe.stages.length ? pipe.stages : null
  const entries = Array.isArray(pipe.entries) && pipe.entries.length ? pipe.entries : [undefined]
  const raw = listed ?? (pipe.entryPoint !== undefined ? [pipe] : entries.map((entryPoint) => ({ ...pipe, entryPoint })))
  const saved = raw.some((s) => wgslOf(s)) || wgslOf(pipe)
  return Promise.all(raw.map(async (s) => {
    const { missing, enginePass, ...found } = saved ? {} : await sourceOf(pipe, framePass, s.entryPoint)
    const wgsl = wgslOf(s) ?? wgslOf(pipe) ?? found.wgsl
    const declared = wgsl ? entryStages(wgsl) : new Map()
    const said = [s.stage, s.kind].find((v) => STAGES.includes(v))
    // WebGPU lets a pipeline leave the entry point out when its module has one for the stage.
    const only = [...declared].filter(([, stage]) => !said || stage === said)
    const entryPoint = s.entryPoint ?? (only.length === 1 ? only[0][0] : undefined)
    return { wgsl, entryPoint, stage: declared.get(entryPoint) ?? said, constants: s.constants ?? pipe.constants ?? {}, missing, enginePass }
  }))
}

/**
 * The constants of one stage: a merged map also holds the other stages', which this one's module does not declare. What
 * no stage declares is an error in a capture with its own source. Over this checkout's source it is `ignored`: the
 * capture may come from another version of the shader.
 */
function capturedConstants(label, stage, stages) {
  if (!isObject(stage.constants)) throw usageError(`Captured pipeline '${label}': 'constants' must be an object`)
  const own = listDeclaredOverrides(stage.wgsl)
  const kept = {}
  const ignored = []
  for (const [k, v] of Object.entries(stage.constants)) {
    if (typeof v !== 'boolean' && (typeof v !== 'number' || !Number.isFinite(v))) {
      throw usageError(`Captured pipeline '${label}': constant '${k}' is not a finite number or boolean: ${JSON.stringify(v)}`)
    }
    if (own.has(k)) kept[k] = v
    else if (!stages.some((s) => s !== stage && (!s.wgsl || listDeclaredOverrides(s.wgsl).has(k)))) {
      if (stage.enginePass) { ignored.push(k); continue }
      throw usageError(`Captured pipeline '${label}': its WGSL declares no override '${k}'. The capture's source and constants do not belong together.`)
    }
  }
  return { kept, ignored }
}

/**
 * The pipelines a saved frame-lab capture drew with (`list`, `bench` or `ablate --json`, or `raw-frame-*.json`), as
 * specs for the inspector: label, stage, entry point, the exact constants of the draw, WGSL. The same pipeline in
 * several passes is one spec that names them all.
 *
 * A pipeline saved without source gets this checkout's, from the engine pass its labels and entry point name; its spec
 * then has `enginePass` and `ignoredConstants`, the captured constants that source does not declare.
 *
 * `opts.pipeline` keeps the pipelines of the frame pass with exactly that label, as frame-lab's `--pass` does. If there
 * is none it keeps the pipelines whose label contains it, or else those of the frame passes whose label does.
 * `opts.entryPoint` and `opts.stage` keep one stage. Without those two a
 * render pipeline gives its fragment stage, as frame-lab edits that one. `opts.overrides` go over the captured
 * constants wherever they are declared, `opts.replace` counting. All failures are usage errors (exit code 2).
 */
export async function extractFrameCapturePipelines(json, opts = {}) {
  const where = opts.sourceLabel ?? 'the capture'
  const frame = isObject(json?.frame) ? json.frame : json
  if (!isObject(frame) || !Array.isArray(frame.passes)) {
    throw usageError(`No frame in ${where}: expected JSON from frame-lab.mjs list|bench|ablate --json, with frame.passes[].pipelines[]`)
  }

  const sourceOf = checkoutSources()
  const byKey = new Map()
  for (const pass of frame.passes) {
    for (const pipe of Array.isArray(pass?.pipelines) ? pass.pipelines : []) {
      if (!isObject(pipe)) throw usageError(`Invalid pipeline in pass '${pass.label ?? ''}' of ${where}: ${JSON.stringify(pipe)}`)
      const stages = await capturedStages(pipe, pass.label, sourceOf)
      const label = pipe.label || `${pass.label || 'unlabelled'}:${stages.at(-1).entryPoint ?? 'pipeline'}`
      for (const stage of stages) {
        const wgslHash = stage.wgsl ? createHash('sha256').update(stage.wgsl).digest('hex').slice(0, 16) : null
        const constants = Object.entries(stage.constants ?? {}).sort(([a], [b]) => (a < b ? -1 : 1))
        const key = JSON.stringify([label, stage.stage, stage.entryPoint, constants, wgslHash])
        const had = byKey.get(key)
        if (had) had.passes.add(pass.label || '(unlabelled)')
        else byKey.set(key, { name: label, stage, stages, wgslHash, passes: new Set([pass.label || '(unlabelled)']) })
      }
    }
  }
  const all = [...byKey.values()]
  if (!all.length) throw usageError(`No pipelines in ${where}: none of its ${frame.passes.length} passes drew with one`)

  // Two pipelines may share a label and differ in constants or source: number them, so that a filter can name one.
  const alike = Map.groupBy(all, (p) => JSON.stringify([p.name, p.stage.stage, p.stage.entryPoint]))
  for (const group of alike.values()) {
    group.forEach((p, i) => { p.label = group.length > 1 ? `${p.name} #${i + 1}` : p.name })
  }
  const primary = (p) => p.stage === (STAGES.map((s) => p.stages.find((x) => x.stage === s)).find(Boolean) ?? p.stages.at(-1))
  // The pipelines of the pass `march-shade` are labelled `march night …`, and a pipeline of another pass `march-shade-tile-spans`.
  const named = [
    (p) => p.passes.has(opts.pipeline),
    (p) => p.label.includes(opts.pipeline),
    (p) => [...p.passes].some((l) => l.includes(opts.pipeline)),
  ].find((test) => all.some(test))
  const matched = all.filter((p) => (!opts.pipeline || named?.(p))
    && (!opts.entryPoint || p.stage.entryPoint === opts.entryPoint)
    && (!opts.stage || p.stage.stage === opts.stage)
    && (opts.entryPoint || opts.stage || primary(p)))
  const names = (list) => {
    const said = [...new Set(list.map((p) => `${p.label} (${p.stage.entryPoint ?? 'no entry point'})`))]
    return said.slice(0, 40).join(', ') + (said.length > 40 ? `, and ${said.length - 40} more` : '')
  }
  if (!matched.length) {
    const asked = [opts.pipeline && `--pipeline '${opts.pipeline}'`, opts.entryPoint && `--entry '${opts.entryPoint}'`, opts.stage && `--stage '${opts.stage}'`].filter(Boolean).join(' ')
    throw usageError(`No pipeline in ${where} matches ${asked}. Captured: ${names(all)}`)
  }
  const bare = matched.filter((p) => !p.stage.wgsl)
  if (bare.length) {
    const usable = [...new Set(matched.filter((p) => p.stage.wgsl).flatMap((p) => [...p.passes]))]
    throw usageError(
      `No WGSL source in ${where} for ${bare.length} of ${matched.length} matched pipelines, and this checkout's engine passes ` +
      `(${ENGINE_PASSES.join(', ')}) do not have it either:\n` +
      [...Map.groupBy(bare, (p) => p.stage.missing ?? 'the capture has the source of its other stages only')].map(([why, list]) => `  ${why}: ${names(list)}`).join('\n') +
      '\nCapture again with a frame-lab that saves each stage\'s source (pipelines[].stages[].code), or keep pipelines that have one with --pipeline' +
      (usable.length ? `. Frame passes with source: ${usable.join(', ')}` : ''),
    )
  }
  for (const p of matched) {
    if (!p.stage.stage || !p.stage.entryPoint) {
      throw usageError(`Captured pipeline '${p.label}': its WGSL has no entry point '${p.stage.entryPoint ?? '(not named)'}'`)
    }
  }

  const asked = opts.overrides ?? {}
  const used = new Set()
  const specs = matched.map((p) => {
    const { kept, ignored } = capturedConstants(p.label, p.stage, p.stages)
    const source = opts.replace?.length ? applyWgslReplacements(p.stage.wgsl, opts.replace) : p.stage.wgsl
    const declared = listDeclaredOverrides(source)
    const over = Object.entries(asked).filter(([k]) => declared.has(k))
    for (const [k] of over) used.add(k)
    return {
      label: p.label, stage: p.stage.stage, entryPoint: p.stage.entryPoint, framePasses: [...p.passes], wgslHash: p.wgslHash,
      overrides: mergeOverrides(parseOverrideDecls(source), kept, Object.fromEntries(over)), wgsl: p.stage.wgsl,
      ...(p.stage.enginePass ? { enginePass: p.stage.enginePass, ignoredConstants: ignored } : {}),
    }
  })
  const unknown = Object.keys(asked).filter((k) => !used.has(k))
  if (unknown.length && !opts.allowUnknownOverrides) {
    throw usageError(`Undeclared WGSL override(s) in the matched pipelines of ${where}: ${unknown.join(', ')}`)
  }
  return specs
}

/** Reads a saved frame-lab capture. Everything wrong with the file is a usage error. */
function loadFrameCapture(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) throw usageError('Missing file path for --from-frame')
  const abs = resolve(filePath)
  let text
  try {
    text = readFileSync(abs, 'utf8')
  } catch (err) {
    throw usageError(`Cannot read frame capture ${abs}: ${err.code === 'ENOENT' ? 'no such file' : err.code === 'EISDIR' ? 'it is a directory' : err.message}`)
  }
  try {
    return { abs, json: JSON.parse(text) }
  } catch (err) {
    throw usageError(`Frame capture ${abs} is not valid JSON: ${err.message}`)
  }
}

/**
 * Inspects the pipelines of a saved frame-lab capture (`--from-frame`), with the constants they were drawn with. Takes
 * the filters of `extractFrameCapturePipelines`, CLI overrides and replacements, and `opts.matrix`, a list of variants
 * for one matched pipeline. `opts.inspectWgsl` replaces the native inspector.
 */
export async function inspectFromFrame(filePath, opts = {}) {
  const variants = opts.matrix === undefined ? null : validateMatrix(opts.matrix)
  const { abs, json } = loadFrameCapture(filePath)
  // A variant's constants may be declared only by its own replacements, so the matrix layers the CLI's itself. It also
  // makes the CLI's replacements, once the one pipeline is known: the others that match need not have the text.
  let specs = await extractFrameCapturePipelines(json, { ...opts, sourceLabel: abs, ...(variants ? { overrides: {}, replace: undefined } : {}) })
  const frame = { file: abs, pipelines: specs.map(({ wgsl: _, ...spec }) => spec) }
  if (!variants) {
    const report = await inspectExtractedPassSpecs('frame', specs, opts)
    const rows = report.pipelines ?? [report]
    rows.forEach((row, i) => {
      const { framePasses, wgslHash, enginePass, ignoredConstants } = specs[i]
      Object.assign(row, { framePasses, wgslHash, ...(enginePass ? { enginePass, ignoredConstants } : {}) })
    })
    return { ...report, mode: 'from-frame', frame }
  }
  if (specs.length > 1) {
    // `march-shade` may also be the start of other labels: the pipeline with exactly that label is the one meant.
    const exact = specs.filter((s) => s.label === opts.pipeline)
    if (exact.length !== 1) {
      throw usageError(
        `--matrix with --from-frame needs one pipeline, and ${specs.length} match: ` +
        `${specs.map((s) => `${s.label} (${s.entryPoint})`).join(', ')}. Name one with --pipeline and --entry.`,
      )
    }
    specs = exact
    frame.pipelines = frame.pipelines.filter((p) => p.label === exact[0].label)
  }
  const report = await inspectMatrix({ specs, kind: 'frame', source: `${abs} ${specs[0].label}` }, variants, { ...opts, pipeline: undefined, entryPoint: undefined })
  return { ...report, frame }
}

/**
 * Inspects a validated matrix of shader variants (`[{ name, constants?, overrides?, replace?, wgsl? }]`)
 * layered on top of a `--wgsl`, `--vxshader`, `--pass`, or pre-extracted `{ specs }` target.
 *
 * Validates the matrix and preflights all WGSL replacements and override materializations upfront
 * (failing fast with exitCode 2) before invoking `naga` / Vulkan for any variant.
 */
export async function inspectMatrix(target, variantsInput, opts = {}) {
  const variants = validateMatrix(variantsInput)
  const cliReplace = opts.replace ?? []
  if (cliReplace.length) {
    if (!Array.isArray(cliReplace)) {
      throw usageError('Expected opts.replace to be an array of [old, new] pairs')
    }
    for (let i = 0; i < cliReplace.length; i++) {
      const pair = cliReplace[i]
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || typeof pair[1] !== 'string' || !pair[0]) {
        throw usageError(`Expected [nonempty WGSL, replacement] at opts.replace[${i}]`)
      }
      if (pair[0] === pair[1]) {
        throw usageError(`Unchanged WGSL replacement at opts.replace[${i}]`)
      }
    }
  }

  let baseSpecs
  let targetMeta
  if (Array.isArray(target?.specs)) {
    if (!target.specs.length) throw usageError('inspectMatrix target.specs must be a non-empty array')
    baseSpecs = target.specs.map((s) => ({ ...s, overrides: { ...(s.overrides ?? {}) } }))
    targetMeta = { kind: target.kind ?? 'specs', ...(target.source ? { source: target.source } : {}), pipelines: baseSpecs.map((s) => s.label ?? 'shader') }
  } else if (target?.pass) {
    if (target.pass === 'all') {
      throw usageError(
        `--matrix cannot be combined with --pass all; target a single pass (${PASS_NAMES.join(', ')}).`,
      )
    }
    baseSpecs = await extractEnginePassShaders(target.pass, {
      pipeline: target.pipeline ?? opts.pipeline,
      entryPoint: target.entryPoint ?? opts.entryPoint,
      f16: target.f16 ?? opts.f16,
      overrides: {},
    })
    targetMeta = {
      kind: 'pass',
      pass: target.pass,
      pipelines: baseSpecs.map((s) => s.label),
    }
  } else if (target?.wgsl !== undefined) {
    const srcOrPath = target.wgsl
    const isPath = opts.isFile ?? (
      typeof srcOrPath === 'string' &&
      !srcOrPath.includes('\n') &&
      srcOrPath.length < 512 &&
      existsSync(srcOrPath)
    )
    if (opts.isFile === true) {
      if (!existsSync(srcOrPath)) throw usageError(`Cannot find WGSL file: ${resolve(srcOrPath)}`)
      if (statSync(srcOrPath).isDirectory()) throw usageError(`Expected a WGSL file, got a directory: ${resolve(srcOrPath)}`)
    }
    const rawWgsl = isPath ? readFileSync(srcOrPath, 'utf8') : String(srcOrPath)
    const label = opts.sourceLabel ?? (isPath ? resolve(srcOrPath) : '<inline-wgsl>')
    baseSpecs = [{
      label,
      stage: opts.stage,
      entryPoint: opts.entryPoint,
      overrides: {},
      wgsl: rawWgsl,
    }]
    targetMeta = { kind: 'wgsl', source: label, pipelines: [label] }
  } else if (target?.vxshader) {
    const { absPath, stage, entryPoint, wrappedWgsl, vxShader } = await compileVxShaderSource(target.vxshader, opts.stage)
    baseSpecs = [{
      label: absPath,
      stage,
      entryPoint,
      overrides: {},
      wgsl: wrappedWgsl,
      vxShader,
    }]
    targetMeta = { kind: 'vxshader', source: absPath, pipelines: [absPath] }
  } else {
    throw usageError('inspectMatrix requires target { wgsl }, { vxshader }, { pass }, or { specs }')
  }

  const multiBase = baseSpecs.length > 1
  const cliOverrides = opts.overrides ?? {}
  const plan = []
  for (const base of baseSpecs) {
    const baseLabel = base.label ?? 'shader'
    const baseFirstName = multiBase ? `${baseLabel}:${variants[0].name}` : variants[0].name
    for (let vi = 0; vi < variants.length; vi++) {
      const v = variants[vi]
      const displayName = multiBase ? `${baseLabel}:${v.name}` : v.name
      const effectiveReplace = [...cliReplace, ...v.replace]
      const rawSource = v.wgsl ?? base.wgsl
      let preparedWgsl
      let effectiveOverrides
      try {
        const replaced = effectiveReplace.length ? applyWgslReplacements(rawSource, effectiveReplace) : rawSource
        effectiveOverrides = mergeOverrides(parseOverrideDecls(replaced), base.overrides, cliOverrides, v.constants, v.overrides)
        preparedWgsl = opts.materializeOverrides === false
          ? replaced
          : materializeOverrides(replaced, effectiveOverrides, { allowUnknown: !!opts.allowUnknownOverrides })
        checkEntryPoint(preparedWgsl, { ...base, sourceLabel: baseLabel })
      } catch (err) {
        throw usageError(`Variant '${displayName}': ${err.message}`)
      }
      plan.push({
        base,
        baseLabel,
        variant: v,
        displayName,
        isBaseline: vi === 0,
        baselineName: baseFirstName,
        effectiveReplace,
        effectiveOverrides,
        preparedWgsl,
        sourceLabel: targetMeta.kind === 'pass'
          ? `${targetMeta.pass}/${baseLabel}:${v.name}`
          : `${baseLabel}:${v.name}`,
      })
    }
  }

  const runInspect = wgslInspector(opts)
  const rows = []
  const baselinesByBase = new Map()
  let device = 'unknown'
  let vendorId = 0
  let driver = 'unknown'
  let compiler = {}

  const reports = await mapPool(plan, sweepJobs(opts.jobs, variants.length), (item) => runInspect(item.preparedWgsl, {
    ...opts,
    isFile: false,
    materializeOverrides: false,
    replace: undefined,
    stage: item.base.stage,
    entryPoint: item.base.entryPoint,
    overrides: item.effectiveOverrides,
    sourceLabel: item.sourceLabel,
  }))
  for (const [i, item] of plan.entries()) {
    const r = reports[i]
    compiler = compilerOf(r)
    if (r.device && r.device !== 'unknown') {
      device = r.device
      vendorId = r.vendorId ?? vendorId
      driver = r.driver ?? driver
    }
    const e = primaryExec(r) ?? {}
    const binarySizeBytes = e.binarySizeBytes ?? null
    const binarySizeKB = typeof binarySizeBytes === 'number'
      ? Number((binarySizeBytes / 1024).toFixed(2))
      : null

    let deltas = null
    if (item.isBaseline) {
      baselinesByBase.set(item.baseLabel, r)
    } else {
      const baseReport = baselinesByBase.get(item.baseLabel)
      if (baseReport && primaryExec(baseReport) && primaryExec(r)) {
        const diff = diffIsa(baseReport, r)
        const baseBin = primaryExec(baseReport).binarySizeBytes ?? null
        deltas = {
          verdict: diff.verdict,
          registers: diff.deltas.registers.delta,
          localMemoryBytes: diff.deltas.localMemoryBytes.delta,
          spillCount: diff.deltas.spillCount.delta,
          instructionCount: diff.deltas.instructionCount.delta,
          binarySizeBytes: diff.deltas.binarySizeBytes.delta,
          binarySizeKB: (typeof binarySizeBytes === 'number' && typeof baseBin === 'number')
            ? Number(((binarySizeBytes - baseBin) / 1024).toFixed(2))
            : null,
          estimatedOccupancyPct: diff.deltas.estimatedOccupancyPct.delta,
        }
      }
    }

    rows.push({
      name: item.displayName,
      variantName: item.variant.name,
      baseLabel: item.baseLabel,
      baselineName: item.baselineName,
      isBaseline: item.isBaseline,
      label: `${item.baseLabel}:${item.variant.name}`,
      ...(item.base.role ? { role: item.base.role } : {}),
      ...(item.base.vxShader ? { vxShader: item.base.vxShader } : {}),
      source: r.source ?? item.sourceLabel,
      stage: r.stage ?? item.base.stage ?? 'unknown',
      entryPoint: r.entryPoint ?? item.base.entryPoint ?? 'unknown',
      overrides: item.effectiveOverrides,
      replaceCount: item.effectiveReplace.length,
      registers: e.registers ?? null,
      localMemoryBytes: e.localMemoryBytes ?? null,
      spillCount: e.spillCount ?? null,
      instructionCount: e.instructionCount ?? null,
      instructionCountSource: e.instructionCountSource ?? null,
      binarySizeBytes,
      binarySizeKB,
      occupancyPct: e.occupancyPct ?? null,
      estimatedOccupancyPct: e.estimatedOccupancyPct ?? null,
      deltas,
      device: r.device ?? device,
      vendorId: r.vendorId ?? vendorId,
      driver: r.driver ?? driver,
      reflectedBindings: r.reflectedBindings ?? 0,
      primary: r.primary ?? null,
      executables: r.executables ?? [],
      ...(r.compilerDiagnostics ? { compilerDiagnostics: r.compilerDiagnostics } : {}),
      timingMs: r.timingMs ?? { nagaMs: 0, vulkanMs: 0, totalMs: 0 },
    })
  }

  return {
    mode: 'matrix',
    target: targetMeta,
    device,
    vendorId,
    driver,
    ...compiler,
    baseline: variants[0].name,
    variants: rows,
    timingMs: sumTimings(rows.map((r) => r.timingMs)),
  }
}

// ── naga beside Tint ─────────────────────────────────────────────────────────

const COMPARED_FIELDS = ['binaryBytes', 'instructions', 'bodyInstructions', 'blocks', 'variables', 'functions']

function readShaderFile(path, kind) {
  const abs = resolve(path)
  if (!existsSync(abs)) throw usageError(`Cannot find ${kind} file: ${abs}`)
  if (statSync(abs).isDirectory()) throw usageError(`Expected a ${kind} file, got a directory: ${abs}`)
  return { abs, text: readFileSync(abs, 'utf8') }
}

/** The shaders that a `--compare-compilers`, `--dump-wgsl` or `--ablate-fns` command names, ready to compile. */
async function targetSpecs(opts) {
  if (opts.specs) return opts.specs
  if (opts.wgsl) {
    const { abs, text } = readShaderFile(opts.wgsl, 'WGSL')
    return [{ label: abs, stage: opts.stage, entryPoint: opts.entryPoint, overrides: opts.overrides, wgsl: text }]
  }
  if (opts.vxshader) {
    const { absPath, stage, entryPoint, wrappedWgsl } = await compileVxShaderSource(opts.vxshader, opts.stage)
    return [{ label: absPath, stage, entryPoint: opts.entryPoint ?? entryPoint, overrides: opts.overrides, wgsl: wrappedWgsl }]
  }
  if (opts.fromFrame) {
    const { abs, json } = loadFrameCapture(opts.fromFrame)
    return extractFrameCapturePipelines(json, { ...opts, sourceLabel: abs })
  }
  if (opts.pass !== 'all') return extractEnginePassShaders(opts.pass, opts)
  if (opts.pipeline || opts.entryPoint) {
    throw usageError(`--pipeline and --entry cannot be combined with --pass all; target a single pass (${PASS_NAMES.join(', ')}).`)
  }
  return Object.values(await prepareCorePasses(opts)).flat()
}

/** `{ naga, tint, delta, pct }` of each compared field, Tint against naga. */
function compareStats(naga, tint) {
  return Object.fromEntries(COMPARED_FIELDS.map((field) => {
    const delta = tint[field] - naga[field]
    return [field, { naga: naga[field], tint: tint[field], delta, pct: naga[field] ? Number(((delta / naga[field]) * 100).toFixed(2)) : null }]
  }))
}

/**
 * Compiles the same shaders with naga and Tint and compares the SPIR-V. No GPU is asked. The target is `opts.wgsl` or
 * `opts.vxshader` (paths), `opts.pass`, `opts.fromFrame` or `opts.specs`. naga runs with `--compact`, because Tint also
 * leaves out what the entry point does not reach. A compiler that is missing is a usage error that names it.
 */
export async function compareCompilers(opts = {}) {
  const tint = opts.tintPath ?? findTint()
  let naga = null
  try { naga = opts.nagaPath ?? findNaga() } catch { /* Named below. */ }
  if (!tint || !naga) {
    const missing = [!naga && 'naga', !tint && 'tint'].filter(Boolean)
    const how = [!naga && 'Install naga-cli (cargo install naga-cli) or set NAGA_BIN=/path/to/naga.', !tint && missingTint().message]
    throw usageError(`--compare-compilers needs naga and tint; missing: ${missing.join(', ')}. ${how.filter(Boolean).join(' ')}`)
  }
  const prepared = (await targetSpecs(opts)).map((spec) => {
    const replaced = opts.replace?.length ? applyWgslReplacements(spec.wgsl, opts.replace) : spec.wgsl
    const wgsl = materializeOverrides(replaced, spec.overrides ?? {}, { allowUnknown: !!opts.allowUnknownOverrides })
    const entryPoint = soleEntryPoint(wgsl, { entryPoint: spec.entryPoint, stage: spec.stage, sourceLabel: spec.label })
    return { label: spec.label, stage: spec.stage ?? entryStages(wgsl).get(entryPoint) ?? null, entryPoint, overrides: spec.overrides ?? {}, wgsl }
  })
  const pipelines = prepared.map(({ wgsl, ...spec }) => {
    const common = { entryPoint: spec.entryPoint, stage: spec.stage, sourceLabel: spec.label, materializeOverrides: false }
    const side = ({ spirv, compileMs, diagnostics }) => ({ ...spirvStats(spirv), compileMs, ...diagnosticsOf(diagnostics) })
    const byNaga = side(compileWgslWithNaga(wgsl, { ...common, nagaBin: naga, compact: true }))
    const byTint = side(compileWgslWithTint(wgsl, { ...common, tintBin: tint }))
    return { ...spec, naga: byNaga, tint: byTint, deltas: compareStats(byNaga, byTint) }
  })
  const total = (side) => Object.fromEntries(COMPARED_FIELDS.map((f) => [f, pipelines.reduce((n, p) => n + p[side][f], 0)]))
  return {
    mode: 'compare-compilers',
    compilers: {
      naga: { path: naga, version: compilerVersionOf('naga', naga) },
      tint: { path: tint, version: compilerVersionOf('tint', tint) },
    },
    pipelines,
    totals: compareStats(total('naga'), total('tint')),
    timingMs: sumTimings(pipelines.map((p) => ({ nagaMs: p.naga.compileMs, tintMs: p.tint.compileMs }))),
  }
}

// ── Saving the WGSL of a target ──────────────────────────────────────────────

/** The WGSL the inspector would compile for a spec: with the replacements made and the overrides written in as constants. */
function preparedWgsl(spec, opts) {
  const replaced = opts.replace?.length ? applyWgslReplacements(spec.wgsl, opts.replace) : spec.wgsl
  const wgsl = materializeOverrides(replaced, spec.overrides ?? {}, { allowUnknown: !!opts.allowUnknownOverrides })
  checkEntryPoint(wgsl, { entryPoint: spec.entryPoint, stage: spec.stage, sourceLabel: spec.label })
  return wgsl
}

/** A file name for a pipeline label. The label of a shader file is its path, of which the name is enough. */
function labelSlug(label) {
  const name = label.startsWith('/') ? basename(label, extname(label)) : label
  return name.replace(/[^\w.-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 120) || 'shader'
}

/**
 * Saves the WGSL of every shader that `opts` names (as `compareCompilers` takes them) as `<dir>/<slug>.wgsl`, and
 * `<dir>/manifest.json`, which is also what it returns. Nothing is compiled. The source is what the inspector would hand
 * to the compiler, so `--wgsl <file>` on it, with the `entryPoint` of its row, gives the numbers of the pipeline.
 * Everything is checked before the first write. The files that the target is read from, `opts.inputs` and `opts.out` are
 * never written over.
 */
export async function dumpWgsl(dir, opts = {}) {
  if (typeof dir !== 'string' || !dir.trim()) throw usageError('Missing folder path for --dump-wgsl')
  const abs = resolve(dir)
  if (existsSync(abs) && !statSync(abs).isDirectory()) throw usageError(`--dump-wgsl path is not a directory: ${abs}`)
  const taken = new Set()
  const shaders = (await targetSpecs(opts)).map((spec) => {
    const wgsl = preparedWgsl(spec, opts)
    const sole = [...entryStages(wgsl)].filter(([, stage]) => !spec.stage || stage === spec.stage)
    const entryPoint = spec.entryPoint ?? (sole.length === 1 ? sole[0][0] : null)
    const slug = labelSlug(spec.label)
    let file = `${slug}.wgsl`
    // Lower case: two names that differ in case alone are one file on some systems.
    for (let n = 2; taken.has(file.toLowerCase()); n++) file = `${slug}-${n}.wgsl`
    taken.add(file.toLowerCase())
    return {
      wgsl,
      row: {
        label: spec.label, stage: entryStages(wgsl).get(entryPoint) ?? spec.stage ?? null, entryPoint, overrides: spec.overrides ?? {},
        file, lines: wgsl.replace(/\n$/, '').split('\n').length, bytes: Buffer.byteLength(wgsl),
      },
    }
  })
  const manifest = { mode: 'dump-wgsl', dir: abs, pipelines: shaders.map((s) => s.row) }
  const files = [...shaders.map(({ row, wgsl }) => [join(abs, row.file), wgsl]), [join(abs, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`]]
  const inputs = [...inputFiles({ wgsl: opts.wgsl, vxshader: opts.vxshader, fromFrame: opts.fromFrame }), ...(opts.inputs ?? [])]
  for (const [path] of files) {
    if (existsSync(path) && statSync(path).isDirectory()) throw usageError(`--dump-wgsl cannot write ${path}: it is a directory`)
    const input = inputs.find((f) => f && isSameFile(path, f))
    if (input) throw usageError(`--dump-wgsl would overwrite an input file: ${input}`)
    if (opts.out && isSameFile(path, opts.out)) throw usageError(`--out and --dump-wgsl would both write ${path}`)
  }
  try {
    mkdirSync(abs, { recursive: true })
  } catch (err) {
    throw usageError(`Cannot create the --dump-wgsl folder ${abs}: ${err.message}`)
  }
  for (const [path, text] of files) writeFileSync(path, text)
  return manifest
}

function formatDump({ dir, pipelines }) {
  const width = Math.max(...pipelines.map((p) => p.file.length))
  return [
    `WGSL of ${pipelines.length} ${pipelines.length === 1 ? 'pipeline' : 'pipelines'} in ${dir} (manifest.json lists them; nothing was compiled)`,
    ...pipelines.map((p) => `  ${p.file.padEnd(width)}  ${`${p.stage ?? '?'}:${p.entryPoint ?? '?'}`}  ${p.lines} lines  ${fmtKiB(p.bytes)}`),
  ].join('\n')
}

// ── What each function costs ─────────────────────────────────────────────────

const WGSL_NAME = '[\\p{XID_Start}_]\\p{XID_Continue}*'
const WGSL_NAME_RE = new RegExp(`^${WGSL_NAME}$`, 'u')

/** Parses one `--ablate-fns` entry (`fnA` or `fnA+fnB`) into its validated, deduplicated member names. */
export function parseAblateEntry(raw) {
  if (typeof raw !== 'string') {
    throw usageError(`Invalid function name '${raw}' in --ablate-fns (expected fn1,fn2+fn3,...)`)
  }
  const trimmed = raw.trim()
  const parts = trimmed.split('+').map((p) => p.trim())
  for (const part of parts) {
    if (!WGSL_NAME_RE.test(part)) {
      const ctx = parts.length > 1 ? ` (in '${trimmed}')` : ''
      throw usageError(`Invalid function name '${part}'${ctx} in --ablate-fns (expected fn1,fn2+fn3,...)`)
    }
  }
  const members = [...new Set(parts)]
  return { name: members.join('+'), members }
}

/** Index of the bracket that closes the one at `open`, or -1. */
function closingBracket(code, open) {
  const left = code[open], right = left === '(' ? ')' : '}'
  let depth = 0
  for (let i = open; i < code.length; i++) {
    if (code[i] === left) depth++
    else if (code[i] === right && --depth === 0) return i
  }
  return -1
}

/** `code` without its attributes, whose arguments may hold brackets of their own: `@location(u32(0))`. */
function withoutAttributes(code) {
  let out = ''
  let at = 0
  for (const m of code.matchAll(new RegExp(`@\\s*${WGSL_NAME}\\s*`, 'gu'))) {
    if (m.index < at) continue
    out += code.slice(at, m.index)
    at = m.index + m[0].length
    const close = code[at] === '(' ? closingBracket(code, at) : -1
    if (close >= 0) at = close + 1
  }
  return out + code.slice(at)
}

/**
 * The functions of a WGSL module. `returns` is the return type without its attributes, null for none; `bodyStart` and
 * `bodyEnd` are where the body is, braces included; `lines` counts its lines that hold more than braces; `calls` names
 * the functions of the module that it calls.
 * @param {string} wgsl
 * @returns {{ name: string, returns: string | null, bodyStart: number, bodyEnd: number, lines: number, calls: string[] }[]}
 */
export function parseWgslFunctions(wgsl) {
  const code = blankWgslComments(wgsl)
  const found = []
  for (const m of code.matchAll(new RegExp(`(?<![\\p{XID_Continue}])fn\\s+(${WGSL_NAME})\\s*\\(`, 'gu'))) {
    const params = closingBracket(code, m.index + m[0].length - 1)
    const bodyStart = params < 0 ? -1 : code.indexOf('{', params)
    const close = bodyStart < 0 ? -1 : closingBracket(code, bodyStart)
    if (close < 0) throw usageError(`WGSL function '${m[1]}' has no end: its brackets do not match`)
    const returns = withoutAttributes(code.slice(params + 1, bodyStart)).replace(/^\s*->/, '').trim().replace(/\s+/g, ' ')
    const body = code.slice(bodyStart + 1, close)
    found.push({ name: m[1], returns: returns || null, bodyStart, bodyEnd: close + 1, lines: body.split('\n').filter((l) => /[^\s{};]/.test(l)).length, body })
  }
  const names = new Set(found.map((f) => f.name))
  const call = new RegExp(`(?<![\\p{XID_Continue}.])(${WGSL_NAME})\\s*\\(`, 'gu')
  return found.map(({ body, ...f }) => ({ ...f, calls: [...new Set([...body.matchAll(call)].map((c) => c[1]).filter((name) => names.has(name)))] }))
}

/** The names that `entryPoint` reaches through calls, itself included. */
export function reachableFunctions(functions, entryPoint) {
  const byName = new Map(functions.map((f) => [f.name, f]))
  const reached = new Set()
  const queue = [entryPoint]
  while (queue.length) {
    const f = byName.get(queue.pop())
    if (!f || reached.has(f.name)) continue
    reached.add(f.name)
    queue.push(...f.calls)
  }
  return reached
}

/**
 * `wgsl` with the bodies of all given functions replaced simultaneously: each returns a zero value of its type, or does
 * nothing. Edits are applied from highest byte offset to lowest so earlier offsets never shift.
 */
export function stubWgslFunctions(wgsl, fns) {
  if (!fns?.length) return wgsl
  const unique = [...new Map(fns.map((f) => [f.bodyStart, f])).values()]
    .sort((a, b) => b.bodyStart - a.bodyStart)
  for (let i = 1; i < unique.length; i++) {
    if (unique[i].bodyEnd > unique[i - 1].bodyStart) {
      throw usageError(`Cannot stub overlapping WGSL function bodies '${unique[i].name}' and '${unique[i - 1].name}'`)
    }
  }
  // A parameter, or the type itself, may have the name already.
  let local = '_ablate_r'
  for (let n = 2; wgsl.includes(local); n++) local = `_ablate_r${n}`
  let out = wgsl
  for (const { returns, bodyStart, bodyEnd } of unique) {
    const body = returns ? `{ var ${local}: ${returns}; return ${local}; }` : '{}'
    out = out.slice(0, bodyStart) + body + out.slice(bodyEnd)
  }
  return out
}

/** `wgsl` with the body of one of its functions replaced: it returns a zero value of its type, or does nothing. */
export function stubWgslFunction(wgsl, fn) {
  return stubWgslFunctions(wgsl, [fn])
}

/** The one shader of a target for `--ablate-fns`. */
function soleSpec(specs, opts) {
  // As with --matrix: `march-shade` may also be the start of other labels of a capture.
  const list = specs.length > 1 && opts.fromFrame ? specs.filter((s) => s.label === opts.pipeline) : specs
  if (list.length === 1) return list[0]
  throw usageError(
    `--ablate-fns needs one pipeline, and ${specs.length} match: ${specs.map((s) => `${s.label} (${s.entryPoint})`).join(', ')}. ` +
    'Name one with --pipeline or --entry.',
  )
}

const savedFirst = (...fields) => (a, b) => {
  for (const field of fields) {
    const d = (a.delta?.[field] ?? Infinity) - (b.delta?.[field] ?? Infinity)
    if (d) return d || 0
  }
  return 0
}
/** Most local memory saved first, then most registers. Deltas are variant less base, so a saving is negative. */
const bySpill = savedFirst('localMemoryBytes', 'registers', 'binarySizeBytes')
const byBinary = savedFirst('binarySizeBytes', 'localMemoryBytes', 'registers')

/**
 * What each function (or `+`-joined group of functions) of one shader costs: compiles it as it is, then once for each
 * entry with its listed function body/bodies replaced by stubs, and reports what registers, local memory and binary size
 * do. `opts` names the target as `compareCompilers` does. `opts.functions` lists single function names or `+`-joined
 * groups (`['fnA', 'fnB+fnC']`); without it, all single functions that the entry point reaches and that have at least
 * `opts.minLines` lines. A stub also takes away whatever only those functions called, and whatever only fed them, so the
 * savings overlap and do not add up. A variant that does not compile gets an `error`, and the rest go on.
 */
export async function ablateFunctions(opts = {}) {
  const minLines = opts.minLines ?? 1
  if (!Number.isInteger(minLines) || minLines < 1) throw usageError(`Invalid --min-lines '${minLines}' (expected a whole number from 1)`)
  if (opts.pass === 'all') throw usageError(`--ablate-fns cannot be combined with --pass all; target a single pass (${PASS_NAMES.join(', ')})`)
  if (opts.jobs !== undefined) parseJobs(opts.jobs)
  const spec = soleSpec(await targetSpecs(opts), opts)
  const wgsl = preparedWgsl(spec, opts)
  const stages = [...entryStages(wgsl)].filter(([, stage]) => !spec.stage || stage === spec.stage)
  if (!spec.entryPoint && stages.length !== 1) {
    throw usageError(`${spec.label} has ${stages.length} entry points${stages.length ? ` (${stages.map(([name]) => name).join(', ')}). Name one with --entry` : ''}`)
  }
  const entryPoint = spec.entryPoint ?? stages[0][0]

  const functions = parseWgslFunctions(wgsl)
  const reached = reachableFunctions(functions, entryPoint)
  let chosen
  if (opts.functions?.length) {
    const byName = new Map(functions.map((f) => [f.name, f]))
    const parsed = opts.functions.map((entry) => parseAblateEntry(entry))
    const allMembers = [...new Set(parsed.flatMap((p) => p.members))]
    const missing = allMembers.filter((name) => !byName.has(name))
    if (missing.length) throw usageError(`${spec.label} has no function ${missing.map((n) => `'${n}'`).join(', ')}. '${entryPoint}' reaches: ${[...reached].filter((n) => n !== entryPoint).sort().join(', ') || 'none'}`)
    if (allMembers.includes(entryPoint)) throw usageError(`--ablate-fns cannot stub '${entryPoint}': it is the entry point`)
    const unused = allMembers.filter((name) => !reached.has(name))
    if (unused.length) throw usageError(`Entry point '${entryPoint}' does not call ${unused.map((n) => `'${n}'`).join(', ')}, so a stub would change nothing`)
    const seenKeys = new Set()
    chosen = []
    for (const p of parsed) {
      const key = [...p.members].sort().join('+')
      if (seenKeys.has(key)) continue
      seenKeys.add(key)
      const fns = p.members.map((name) => byName.get(name))
      const lines = fns.reduce((sum, f) => sum + f.lines, 0)
      chosen.push({
        name: p.name,
        lines,
        fns,
        ...(p.members.length > 1 ? { members: p.members } : {}),
      })
    }
  } else {
    chosen = functions
      .filter((f) => f.name !== entryPoint && reached.has(f.name) && f.lines >= minLines)
      .map((f) => ({ name: f.name, lines: f.lines, fns: [f] }))
    if (!chosen.length) throw usageError(`Entry point '${entryPoint}' of ${spec.label} calls no function of ${minLines} or more lines`)
  }

  // Before saying what is coming. An injected inspector answers for itself.
  const env = opts.inspectWgsl ? opts.env : judgedEnv('Vulkan shader compilation', opts)
  const jobs = sweepJobs(opts.jobs, chosen.length + 1)
  // A large shader takes seconds for each function, so say what is coming.
  opts.log?.(`${spec.label}: compiling it and ${chosen.length} variants, ${jobs} at a time`)
  const runInspect = wgslInspector(opts)
  const t0 = performance.now()
  const [base, ...reports] = await mapPool([null, ...chosen], jobs, async (item) => {
    try {
      return await runInspect(item ? stubWgslFunctions(wgsl, item.fns) : wgsl, {
        ...opts, env, isFile: false, materializeOverrides: false, replace: undefined, overrides: {},
        stage: spec.stage, entryPoint, sourceLabel: item ? `${spec.label} without ${item.name}` : spec.label,
      })
    } catch (err) {
      // Without the base there is nothing to compare with.
      if (!item) throw err
      return { error: err.message }
    }
  })
  const wallMs = Number((performance.now() - t0).toFixed(1))

  const stats = (report) => {
    const e = primaryExec(report)
    return { registers: e?.registers ?? null, localMemoryBytes: e?.localMemoryBytes ?? null, binarySizeBytes: e?.binarySizeBytes ?? null }
  }
  const baseStats = stats(base)
  const less = (a, b) => (a === null || b === null ? null : a - b)
  const rows = chosen.map((item, i) => {
    const { error } = reports[i]
    const groupField = item.members ? { members: item.members } : {}
    if (error !== undefined) return { name: item.name, ...groupField, lines: item.lines, registers: null, localMemoryBytes: null, binarySizeBytes: null, delta: null, error }
    const now = stats(reports[i])
    const binarySizeBytes = less(now.binarySizeBytes, baseStats.binarySizeBytes)
    return {
      name: item.name, ...groupField, lines: item.lines, ...now,
      delta: {
        registers: less(now.registers, baseStats.registers), localMemoryBytes: less(now.localMemoryBytes, baseStats.localMemoryBytes),
        binarySizeBytes, binarySizeKB: binarySizeBytes === null ? null : Number((binarySizeBytes / 1024).toFixed(2)),
      },
    }
  })
  return {
    mode: 'ablate-fns',
    target: { label: spec.label, ...(opts.pass ? { pass: enginePassName(opts.pass) } : {}), stage: base.stage ?? spec.stage ?? null, entryPoint, overrides: spec.overrides ?? {} },
    device: base.device ?? 'unknown', vendorId: base.vendorId ?? 0, driver: base.driver ?? 'unknown', ...compilerOf(base),
    jobs,
    base: { ...baseStats, binarySizeKB: baseStats.binarySizeBytes === null ? null : Number((baseStats.binarySizeBytes / 1024).toFixed(2)) },
    functions: rows.sort(bySpill),
    // `timingMs` adds up the compiles, `wallMs` is how long they took side by side.
    timingMs: sumTimings([base, ...reports].map((r) => r.timingMs)), wallMs,
  }
}

const ABLATE_ROWS = 15

export function formatAblation(report) {
  const { base, target } = report
  const measured = report.functions.filter((f) => f.delta)
  const failed = report.functions.filter((f) => !f.delta)
  const table = (title, order) => {
    const rows = [...measured].sort(order).slice(0, ABLATE_ROWS)
    if (!rows.length) return []
    const cells = [['Function', 'Lines', 'dLmem', 'dRegs', 'dBin'], ...rows.map((f) => [
      f.name, String(f.lines), fmtSigned(f.delta.localMemoryBytes, 'B'), fmtSigned(f.delta.registers), f.delta.binarySizeBytes === null ? 'n/a' : `${f.delta.binarySizeBytes > 0 ? '+' : ''}${fmtKiB(f.delta.binarySizeBytes)}`,
    ])]
    const widths = cells[0].map((_, col) => Math.max(...cells.map((r) => r[col].length)))
    const more = measured.length - rows.length
    return ['', `  ${title}`, ...cells.map((r) => `    ${r.map((c, col) => (col ? c.padStart(widths[col]) : c.padEnd(widths[col]))).join('  ')}`),
      ...(more ? [`    ... and ${more} more (--json has all)`] : [])]
  }
  const hasGroups = report.functions.some((f) => Array.isArray(f.members) && f.members.length > 1)
  const countText = hasGroups
    ? `${report.functions.length} ${report.functions.length === 1 ? 'variant' : 'variants'} (single functions and + groups), each stubbed in turn`
    : `${report.functions.length} ${report.functions.length === 1 ? 'function' : 'functions'}, each with its body stubbed in turn`
  return [
    `Function ablation of ${target.label} [${target.stage}:${target.entryPoint}] on ${report.device} (${report.driver})${viaCompiler(report)}`,
    `  base: regs=${fmtNum(base.registers)}  lmem=${fmtNum(base.localMemoryBytes, 'B')}  bin=${fmtKiB(base.binarySizeBytes)}`,
    `  ${countText} (jobs=${report.jobs}, ${(report.wallMs / 1000).toFixed(1)} s). Negative is what the shader saves without it.`,
    ...table('Top spill / VGPR movers', bySpill),
    ...table('Top binary size movers', byBinary),
    ...(failed.length ? ['', `  Did not compile (${failed.length}):`, ...failed.map((f) => `    ${f.name}: ${f.error.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 2).join(' ').slice(0, 240)}`)] : []),
  ].join('\n')
}

// ── Human-readable formatting ────────────────────────────────────────────────

function fmtNum(v, unit = '') {
  if (v === null || v === undefined) return 'n/a'
  return `${v}${unit}`
}

function fmtSigned(d, unit = '') {
  if (d === null || d === undefined) return 'n/a'
  const sign = d > 0 ? '+' : ''
  return `${sign}${d}${unit}`
}

function fmtInstr(count, source) {
  if (count === null || count === undefined) return 'n/a'
  return source === 'binarySize/16' ? `~${count} (est)` : String(count)
}

function fmtKB(bytes) {
  if (bytes === null || bytes === undefined) return 'n/a'
  return `${(bytes / 1024).toFixed(1)} KB`
}

/** Kibibytes for the ISA summaries: how much of the instruction cache a shader fills. */
function fmtKiB(bytes) {
  return bytes === null || bytes === undefined ? 'n/a' : `${(bytes / 1024).toFixed(1)}KiB`
}

function fmtSignedKB(deltaBytes) {
  if (deltaBytes === null || deltaBytes === undefined) return 'n/a'
  if (deltaBytes !== 0 && Math.abs(deltaBytes) < 102) {
    return `${deltaBytes > 0 ? '+' : ''}${deltaBytes} B`
  }
  const kb = (deltaBytes / 1024).toFixed(1)
  return deltaBytes > 0 ? `+${kb} KB` : `${kb} KB`
}

export function formatCompilerComparison(report) {
  const { naga, tint } = report.compilers
  const cell = (d) => `${d.naga} -> ${d.tint} (${fmtSigned(d.pct, '%')})`
  const rows = [...report.pipelines, ...(report.pipelines.length > 1 ? [{ label: 'total', deltas: report.totals }] : [])]
    .map(({ label, deltas: d }) => [label, cell(d.binaryBytes), cell(d.bodyInstructions), cell(d.blocks), cell(d.variables)])
  const table = [['Shader', 'SPIR-V bytes', 'Body instr', 'Blocks', 'Vars'], ...rows]
  const widths = table[0].map((_, col) => Math.max(...table.map((r) => r[col].length)))
  return [
    `SPIR-V of naga ${naga.version ?? ''} -> tint ${tint.version ?? ''} (compile ${report.timingMs.nagaMs} -> ${report.timingMs.tintMs} ms, no GPU)`,
    ...table.map((r) => `  ${r.map((c, col) => c.padEnd(widths[col])).join('  ').trimEnd()}`),
    '  Tint clamps indices for WebGPU robustness and naga here does not, so more code from Tint is expected.',
    ...report.pipelines.flatMap((p) => COMPILERS.flatMap((name) => diagnosticLines(p[name], name)).map((l) => `  ${p.label}: ${l}`)),
  ].join('\n')
}

/** One line for each analysed executable, for the tables. A report of one shader prints the whole analysis. */
function irSummary(report) {
  return (report.executables ?? []).filter((e) => e.irAnalysis).map(({ name, irAnalysis: a }) => {
    if (!a.available) return `IR [${name}]: ${a.reason}`
    const hot = a.hotBlocks[0]
    return `IR [${name}]: ${a.spills.total} local-memory ops of ${a.totalInstructions} (${a.spills.densityPct}%), ` +
      `tex ${a.mix.tex}, global ${a.mix.globalMem}, control ${a.mix.control}` +
      (hot ? `, hottest ${hot.label} ${hot.spillOps}/${hot.instructions}` : '')
  })
}

/** ` via naga 31.0.1`, or nothing for a report that names no compiler. */
function viaCompiler({ compiler, compilerVersion, compilerRequested }) {
  if (!compiler) return ''
  const fellBack = compilerRequested === 'auto' && compiler === 'naga' ? ' (auto: no tint found)' : ''
  return ` via ${compiler}${compilerVersion ? ` ${compilerVersion}` : ''}${fellBack}`
}

export function formatMatrixReport(report) {
  const rows = report.variants ?? []
  const targetDesc = report.target?.kind === 'pass'
    ? (report.target.pipelines?.length === 1 ? report.target.pipelines[0] : report.target.pass)
    : (report.target?.source ?? 'shader')
  const multiBase = (report.target?.pipelines?.length ?? 1) > 1
  const baselineNote = multiBase
    ? `Baseline: first variant per pipeline (${report.baseline})`
    : `Baseline: ${report.baseline}`
  const hasSpills = rows.some((r) => r.spillCount !== null && r.spillCount !== undefined)

  const headers = [
    'Variant',
    'Regs', 'dRegs',
    'LocalMem', 'dLocalMem',
    ...(hasSpills ? ['Spills', 'dSpills'] : []),
    'Instr', 'dInstr',
    'BinSize', 'dBinSize',
    'Occ<=', 'dOcc',
  ]
  const rightAlign = new Set(headers.slice(1))

  const tableRows = rows.map((r) => {
    const d = r.deltas
    const dash = r.isBaseline || !d
    const occVal = r.occupancyPct !== null && r.occupancyPct !== undefined
      ? fmtNum(r.occupancyPct, '%')
      : fmtNum(r.estimatedOccupancyPct, '%')
    return [
      r.name,
      fmtNum(r.registers),
      dash ? '-' : fmtSigned(d.registers),
      fmtNum(r.localMemoryBytes, 'B'),
      dash ? '-' : fmtSigned(d.localMemoryBytes, 'B'),
      ...(hasSpills ? [fmtNum(r.spillCount), dash ? '-' : fmtSigned(d.spillCount)] : []),
      fmtInstr(r.instructionCount, r.instructionCountSource),
      dash ? '-' : fmtSigned(d.instructionCount),
      fmtKB(r.binarySizeBytes),
      dash ? '-' : fmtSignedKB(d.binarySizeBytes),
      occVal,
      dash ? '-' : fmtSigned(d.estimatedOccupancyPct, '%'),
    ]
  })

  const widths = headers.map((h, col) => Math.max(h.length, ...tableRows.map((row) => row[col].length)))
  const fmtRow = (cells) => '  ' + cells.map((c, col) => (
    rightAlign.has(headers[col]) ? c.padStart(widths[col]) : c.padEnd(widths[col])
  )).join('  ')

  const irLines = rows.flatMap((r) => [...irSummary(r), ...diagnosticLines(r)].map((l) => `  ${r.name}: ${l}`))
  const sep = '  ' + widths.map((w) => '-'.repeat(w)).join('  ')
  const head = `ISA matrix (${targetDesc}) on ${report.device} (${report.driver})${viaCompiler(report)} [${report.timingMs?.totalMs ?? 0} ms]`
  return [head, `  ${baselineNote}`, fmtRow(headers), sep, ...tableRows.map(fmtRow), ...irLines].join('\n')
}

/** What the reader of a `--from-frame` report has to know about source that the capture did not have. */
function frameNotes(frame) {
  const resolved = (frame?.pipelines ?? []).filter((p) => p.enginePass)
  if (!resolved.length) return []
  const ignored = [...new Set(resolved.flatMap((p) => p.ignoredConstants))]
  return [
    `  Source: this checkout's ${[...new Set(resolved.map((p) => p.enginePass))].join(', ')}, as the capture has none for ${resolved.length} of ${frame.pipelines.length} pipelines`,
    ...(ignored.length ? [`  Ignored captured constants that this source does not declare: ${ignored.join(', ')}`] : []),
  ]
}

export function formatReport(report) {
  return [formatIsa(report), ...frameNotes(report.frame)].join('\n')
}

function formatIsa(report) {
  if (report.mode === 'matrix' && Array.isArray(report.variants)) {
    return formatMatrixReport(report)
  }
  if (report.mode === 'compare-compilers') return formatCompilerComparison(report)
  if (report.mode === 'ablate-fns') return formatAblation(report)
  if (report.mode === 'dump-wgsl') return formatDump(report)
  if (report.pass === 'all') {
    return Object.entries(report.passes).map(([, p]) => formatReport(p)).join('\n\n')
  }
  if (Array.isArray(report.pipelines) && report.pipelines.length > 1) {
    const head = `${report.pass} on ${report.device} (${report.driver})${viaCompiler(report)} [${report.timingMs.totalMs} ms]`
    const width = Math.max(32, ...report.pipelines.map((p) => p.label.length + (p.role ? p.role.length + 3 : 0)))
    const rows = report.pipelines.map((p) => {
      const e = p.primary ?? {}
      const spillPart = e.spillCount !== null ? `spills=${e.spillCount}` : `lmem=${fmtNum(e.localMemoryBytes, 'B')}`
      const occPart = e.occupancyPct !== null ? `occ=${e.occupancyPct}%` : `occ<=${fmtNum(e.estimatedOccupancyPct, '%')}`
      const rolePart = p.role ? ` [${p.role}]` : ''
      return `  ${(p.label + rolePart).padEnd(width)} ${p.stage.padEnd(8)} regs=${fmtNum(e.registers).padEnd(4)} ${spillPart.padEnd(10)} instr=${fmtInstr(e.instructionCount, e.instructionCountSource).padEnd(12)} bin=${fmtKiB(e.binarySizeBytes).padEnd(9)} ${occPart.padEnd(11)} (${p.timingMs.totalMs} ms)`
    })
    const irLines = report.pipelines.flatMap((p) => [...irSummary(p), ...diagnosticLines(p)].map((l) => `  ${p.label}: ${l}`))
    return [head, ...rows, ...irLines].join('\n')
  }
  const e = report.primary ?? {}
  const occText = e.occupancyPct !== null
    ? `${e.occupancyPct}%`
    : `<=${fmtNum(e.estimatedOccupancyPct, '%')} (reg-only est)`
  const spillLine = e.spillCount !== null ? `  spills=${e.spillCount}` : ''
  const roleTag = report.role ? ` (${report.role})` : ''
  const lines = [
    `${report.source}${roleTag} [${report.stage}:${report.entryPoint}] on ${report.device} (${report.driver})${viaCompiler(report)}`,
    `  registers=${fmtNum(e.registers)}  localMem=${fmtNum(e.localMemoryBytes, 'B')}${spillLine}  stack=${fmtNum(e.stackBytes, 'B')}  shared=${fmtNum(e.sharedMemoryBytes, 'B')}`,
    `  instructions=${fmtInstr(e.instructionCount, e.instructionCountSource)}  binarySize=${typeof e.binarySizeBytes === 'number' ? `${e.binarySizeBytes}B (${fmtKiB(e.binarySizeBytes)})` : 'n/a'}  subgroup=${fmtNum(e.subgroupSize)}  occupancy=${occText}`,
    `  bindings=${report.reflectedBindings}  time=${report.timingMs?.totalMs ?? 0} ms (${report.compiler ?? 'naga'} ${report.timingMs?.[`${report.compiler ?? 'naga'}Ms`] ?? 0} ms, vk ${report.timingMs?.vulkanMs ?? 0} ms)`,
  ]
  lines.push(...diagnosticLines(report).map((l) => `  ${l}`))
  for (const { name, irAnalysis } of report.executables ?? []) {
    if (irAnalysis) lines.push(`  IR [${name}]`, ...formatIrAnalysis(irAnalysis).split('\n').map((l) => `    ${l}`))
  }
  return lines.join('\n')
}

export function formatDiff(diff) {
  const d = diff.deltas
  const status = diff.verdict.toUpperCase()
  const lines = [
    `ISA diff (${status}) on ${diff.device} (${diff.driver})${viaCompiler(diff)}`,
    `  before: ${diff.before.source} [${diff.before.stage}:${diff.before.entryPoint}]`,
    `  after:  ${diff.after.source} [${diff.after.stage}:${diff.after.entryPoint}]`,
    `  registers:    ${fmtNum(d.registers.before)} -> ${fmtNum(d.registers.after)} (${fmtSigned(d.registers.delta)}${d.registers.pct !== null ? `, ${fmtSigned(d.registers.pct, '%')}` : ''})`,
    `  localMem:     ${fmtNum(d.localMemoryBytes.before, 'B')} -> ${fmtNum(d.localMemoryBytes.after, 'B')} (${fmtSigned(d.localMemoryBytes.delta, 'B')})`,
    ...(d.spillCount.before !== null || d.spillCount.after !== null
      ? [`  spillCount:   ${fmtNum(d.spillCount.before)} -> ${fmtNum(d.spillCount.after)} (${fmtSigned(d.spillCount.delta)})`]
      : []),
    `  instructions: ${fmtInstr(d.instructionCount.before, diff.before.instructionCountSource)} -> ${fmtInstr(d.instructionCount.after, diff.after.instructionCountSource)} (${fmtSigned(d.instructionCount.delta)}${d.instructionCount.pct !== null ? `, ${fmtSigned(d.instructionCount.pct, '%')}` : ''})`,
    `  binarySize:   ${fmtNum(d.binarySizeBytes.before, 'B')} -> ${fmtNum(d.binarySizeBytes.after, 'B')} (${fmtSigned(d.binarySizeBytes.delta, 'B')})`,
    `  occupancy<=:  ${fmtNum(d.estimatedOccupancyPct.before, '%')} -> ${fmtNum(d.estimatedOccupancyPct.after, '%')} (${fmtSigned(d.estimatedOccupancyPct.delta, '%')}, reg-only est)`,
    ...[['before', diff.before], ['after', diff.after]].flatMap(([side, r]) => [...irSummary(r), ...diagnosticLines(r)].map((l) => `  ${side}: ${l}`)),
  ]
  return lines.join('\n')
}

// ── CLI entry point ──────────────────────────────────────────────────────────

export function parseCli(argv) {
  const opts = { overrides: {}, replace: [], json: false, dumpIr: false, listDevices: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const need = (flag, isUsage = false) => {
      if (i + 1 >= argv.length) {
        const msg = `Missing argument for ${flag}`
        throw isUsage ? usageError(msg) : new Error(msg)
      }
      return argv[++i]
    }
    if (a === '--wgsl') opts.wgsl = need(a)
    else if (a === '--vxshader') opts.vxshader = need(a)
    else if (a === '--spv') opts.spv = need(a)
    else if (a === '--pass') opts.pass = need(a)
    else if (a === '--pipeline') opts.pipeline = need(a)
    else if (a === '--diff') opts.diff = [need(a), need(a)]
    else if (a === '--stage') opts.stage = need(a)
    else if (a === '--entry') opts.entryPoint = need(a)
    else if (a === '--device') opts.device = need(a)
    else if (a === '--layout') opts.layoutPath = need(a)
    else if (a === '--override' || a.startsWith('--override=') || a === '--const' || a.startsWith('--const=')) {
      const flag = a.startsWith('--const') ? '--const' : '--override'
      const kv = a === flag ? need(flag, true) : a.slice(flag.length + 1)
      const [k, v] = parseOverrideAssignment(kv, flag)
      opts.overrides[k] = v
    }
    else if (a === '--replace' || a.startsWith('--replace=')) {
      const pair = a === '--replace' ? need('--replace', true) : a.slice('--replace='.length)
      opts.replace.push(parseReplaceAssignment(pair))
    }
    else if (a === '--matrix' || a.startsWith('--matrix=')) {
      const file = a === '--matrix' ? argv[++i] : a.slice('--matrix='.length)
      if (!file?.trim() || (a === '--matrix' && file.startsWith('-'))) {
        throw usageError('Missing file path for --matrix')
      }
      opts.matrix = file
    }
    else if (a === '--from-frame' || a.startsWith('--from-frame=')) {
      const file = a === '--from-frame' ? argv[++i] : a.slice('--from-frame='.length)
      if (!file?.trim() || (a === '--from-frame' && file.startsWith('-'))) throw usageError('Missing file path for --from-frame')
      opts.fromFrame = file
    }
    else if (a === '--out' || a.startsWith('--out=')) {
      const file = a === '--out' ? argv[++i] : a.slice('--out='.length)
      // A flag here means the path was forgotten: `--out --json` must not write a file called --json.
      if (!file?.trim() || (a === '--out' && file.startsWith('-'))) throw new Error('Missing file path for --out')
      opts.out = file
    }
    else if (a === '--compiler' || a.startsWith('--compiler=')) {
      opts.compiler = parseCompilerChoice(a === '--compiler' ? argv[++i] : a.slice('--compiler='.length))
    }
    else if (a === '--jobs' || a.startsWith('--jobs=')) opts.jobs = parseJobs(a === '--jobs' ? argv[++i] : a.slice('--jobs='.length))
    else if (a === '--dump-wgsl' || a.startsWith('--dump-wgsl=')) {
      const dir = a === '--dump-wgsl' ? argv[++i] : a.slice('--dump-wgsl='.length)
      if (!dir?.trim() || (a === '--dump-wgsl' && dir.startsWith('-'))) throw usageError('Missing folder path for --dump-wgsl')
      opts.dumpWgsl = dir
    }
    else if (a === '--ablate-fns' || a.startsWith('--ablate-fns=')) {
      // The names are optional: without them every function that the entry point reaches is tried.
      const said = a !== '--ablate-fns' ? a.slice('--ablate-fns='.length) : argv[i + 1] === undefined || argv[i + 1].startsWith('-') ? undefined : argv[++i]
      const names = said === undefined ? [] : said.split(',').map((entry) => parseAblateEntry(entry).name)
      opts.ablateFns = true
      opts.functions = names
    }
    else if (a === '--min-lines' || a.startsWith('--min-lines=')) {
      const said = a === '--min-lines' ? argv[++i] : a.slice('--min-lines='.length)
      if (!/^[1-9]\d*$/.test(said ?? '')) throw usageError(`Invalid --min-lines '${said ?? ''}' (expected a whole number from 1)`)
      opts.minLines = Number(said)
    }
    else if (a === '--compare-compilers') opts.compareCompilers = true
    else if (a === '--dump-ir') opts.dumpIr = true
    else if (a === '--analyze-ir') opts.analyzeIr = opts.dumpIr = true
    else if (a === '--list-devices') opts.listDevices = true
    else if (a === '--json') opts.json = true
    else if (a === '-h' || a === '--help') opts.help = true
    else throw new Error(`Unknown CLI argument: ${a}`)
  }
  return opts
}

/**
 * Where a write to `path` would land, links followed, whether or not the file or its folders are there yet. It goes part
 * by part, as the system does: a `..` in the target of a link leaves the folder that the parts before it really lead to,
 * so `link/../a` is not `a` beside `link`.
 */
function landingPath(path) {
  const abs = resolve(path)
  let at = parse(abs).root
  const parts = abs.slice(at.length).split(sep)
  let links = 0
  while (parts.length) {
    const part = parts.shift()
    if (!part || part === '.') continue
    if (part === '..') { at = dirname(at); continue }
    const here = join(at, part)
    let to
    try { to = readlinkSync(here) } catch { at = here; continue } // Not a link, or not there.
    if (++links > 40) return abs // Links that go round lead nowhere.
    if (isAbsolute(to)) at = parse(to).root
    parts.unshift(...to.slice(isAbsolute(to) ? at.length : 0).split(sep))
  }
  return at
}

/**
 * Whether two paths name one file: the same path once `..` is resolved, or the same file through a link, also when the
 * file is not there yet. Each path is looked up as written and resolved, as readers do either: `absent/../a.wgsl` is a
 * file only once it is resolved.
 */
function isSameFile(a, b) {
  if (resolve(a) === resolve(b) || landingPath(a) === landingPath(b)) return true
  const [x, y] = [a, b].map((path) => [path, resolve(path)].map((p) => statSync(p, { throwIfNoEntry: false })).filter(Boolean))
  return x.some((i) => y.some((j) => i.dev === j.dev && i.ino === j.ino))
}

/**
 * Validates an `--out` file path upfront: no existing directory, no parent that is a file, and none of the files in
 * `inputs`. Returns the absolute path to write.
 * @param {string} outPath
 * @param {readonly (string | undefined)[]} [inputs]
 * @returns {string}
 */
export function validateOutPath(outPath, inputs = []) {
  if (typeof outPath !== 'string' || !outPath.trim()) {
    throw usageError('Missing file path for --out')
  }
  const abs = resolve(outPath)
  if (existsSync(abs) && statSync(abs).isDirectory()) {
    throw usageError(`--out path is an existing directory: ${abs}`)
  }
  let cur = dirname(abs)
  while (true) {
    if (existsSync(cur)) {
      if (!statSync(cur).isDirectory()) {
        throw usageError(`--out parent path is not a directory: ${cur}`)
      }
      break
    }
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  for (const input of inputs) {
    if (input && isSameFile(abs, input)) throw usageError(`--out would overwrite an input file: ${input}`)
  }
  return abs
}

/**
 * Writes an `--out` file, making its folders. The path is the one that was checked, with `..` resolved, and the inputs
 * are checked again right before the write: files and links may have changed since the start.
 * @param {string} out
 * @param {string} payload
 * @param {readonly (string | undefined)[]} [inputs]
 */
export function writeOutPayload(out, payload, inputs = []) {
  mkdirSync(dirname(validateOutPath(out, inputs)), { recursive: true })
  writeFileSync(validateOutPath(out, inputs), payload)
}

/** Every file that a command reads, the imports of a .vxshader included. */
function inputFiles(opts) {
  const named = [opts.wgsl, opts.vxshader, opts.spv, ...(opts.diff ?? []), opts.fromFrame, opts.matrix, opts.layoutPath].filter(Boolean)
  return named.flatMap((path) => {
    if (extname(path) !== '.vxshader' || !statSync(resolve(path), { throwIfNoEntry: false })?.isFile()) return [path]
    return [path, ...[...loadVxBundleFiles(path).files.keys()].map((rel) => join(dirname(resolve(path)), rel))]
  })
}

/** Saves the JSON payload when `--out` is given, and returns what stdout gets: that JSON, or the summary. */
export function emitResult(result, text, { json = false, out } = {}) {
  const payload = JSON.stringify(result, null, 2) + '\n'
  if (out) writeOutPayload(out, payload)
  return json ? payload : text + '\n'
}

/**
 * Compares two shader files (`--diff <before> <after>`).
 * Rejects `--replace`/`--const`/`--override` when either operand is `.spv`, and preflights
 * both WGSL/vxshader operands before invoking `naga` or Vulkan on either.
 */
export async function inspectDiff(beforePath, afterPath, opts = {}) {
  const hasOverrides = Object.keys(opts.overrides ?? {}).length > 0
  const hasReplace = (opts.replace?.length ?? 0) > 0
  const isBeforeSpv = extname(beforePath).toLowerCase() === '.spv'
  const isAfterSpv = extname(afterPath).toLowerCase() === '.spv'
  if (isBeforeSpv || isAfterSpv) {
    if (hasReplace) {
      throw usageError('--replace cannot be combined with .spv inputs in --diff')
    }
    if (hasOverrides) {
      throw usageError('--override/--const cannot be combined with .spv inputs in --diff')
    }
  }

  const prepared = []
  for (const filePath of [beforePath, afterPath]) {
    const ext = extname(filePath).toLowerCase()
    if (ext === '.spv') {
      const abs = resolve(filePath)
      if (!existsSync(abs)) throw usageError(`Cannot find SPIR-V file: ${abs}`)
      if (statSync(abs).isDirectory()) throw usageError(`Expected a SPIR-V file, got a directory: ${abs}`)
      prepared.push({ kind: 'spv', filePath })
    } else if (ext === '.vxshader') {
      const compiled = await compileVxShaderSource(filePath, opts.stage)
      const replaced = hasReplace ? applyWgslReplacements(compiled.wrappedWgsl, opts.replace) : compiled.wrappedWgsl
      const wgsl = opts.materializeOverrides === false
        ? replaced
        : materializeOverrides(replaced, opts.overrides ?? {}, { allowUnknown: !!opts.allowUnknownOverrides })
      prepared.push({ kind: 'vxshader', compiled, wgsl })
    } else {
      const abs = resolve(filePath)
      if (!existsSync(abs)) throw usageError(`Cannot find WGSL file: ${abs}`)
      if (statSync(abs).isDirectory()) throw usageError(`Expected a WGSL file, got a directory: ${abs}`)
      const rawWgsl = readFileSync(abs, 'utf8')
      const replaced = hasReplace ? applyWgslReplacements(rawWgsl, opts.replace) : rawWgsl
      const wgsl = opts.materializeOverrides === false
        ? replaced
        : materializeOverrides(replaced, opts.overrides ?? {}, { allowUnknown: !!opts.allowUnknownOverrides })
      checkEntryPoint(wgsl, { ...opts, sourceLabel: abs })
      prepared.push({ kind: 'wgsl', abs, wgsl })
    }
  }

  const runInspect = wgslInspector(opts)
  const runSpirv = opts.inspectSpirv ?? inspectSpirv
  const reports = []
  for (const item of prepared) {
    if (item.kind === 'spv') {
      reports.push(await runSpirv(item.filePath, { ...opts, validateSpirv: true }))
    } else if (item.kind === 'vxshader') {
      const r = await runInspect(item.wgsl, {
        ...opts,
        isFile: false,
        materializeOverrides: false,
        replace: undefined,
        stage: item.compiled.stage,
        entryPoint: item.compiled.entryPoint,
        sourceLabel: item.compiled.absPath,
      })
      reports.push({ ...r, vxShader: item.compiled.vxShader })
    } else {
      reports.push(await runInspect(item.wgsl, {
        ...opts,
        isFile: false,
        materializeOverrides: false,
        replace: undefined,
        sourceLabel: item.abs,
      }))
    }
  }

  const diff = diffIsa(reports[0], reports[1])
  if (opts.analyzeIr) {
    const analysed = (r) => (r.executables ?? []).map(({ name, irAnalysis }) => ({ name, irAnalysis }))
    diff.before.executables = analysed(reports[0])
    diff.after.executables = analysed(reports[1])
  }
  return diff
}

async function main() {
  const opts = parseCli(process.argv.slice(2))
  if (opts.help || (!opts.wgsl && !opts.vxshader && !opts.spv && !opts.pass && !opts.diff && !opts.fromFrame && !opts.listDevices && !opts.compareCompilers && !opts.dumpWgsl && !opts.ablateFns)) {
    console.log([
      'Usage: node engine/perf/shader-isa.mjs [mode] [options]',
      '',
      'Modes:',
      '  --wgsl <path>                  Inspect a WGSL shader file',
      '  --vxshader <path>              Compile and inspect a .vxshader file',
      '  --spv <path>                   Inspect a precompiled SPIR-V binary (runs spirv-val if available)',
      '  --pass <name|all>              Inspect real engine WGSL without a browser. Names:',
      `                                 ${ENGINE_PASSES.join(', ')}`,
      `                                 all: ${CORE_ENGINE_PASSES.join(', ')}`,
      `                                 only here: ${ON_DEMAND_ENGINE_PASSES.join(', ')} (the live city's six tile buckets, day and night)`,
      '  --from-frame <frame-lab.json>  Inspect the pipelines a saved frame-lab capture drew with, with their constants',
      '                                 (source from this checkout when the capture has none)',
      '  --diff <before> <after>        Compare register, local-memory, and instruction deltas',
      '  --compare-compilers            Compile a --wgsl, --vxshader, --pass or --from-frame target with naga and tint,',
      '                                 and compare the SPIR-V: instructions, blocks, variables, bytes (no GPU)',
      '  --dump-wgsl <dir>              Save the WGSL of a --wgsl, --vxshader, --pass or --from-frame target, with the constants and',
      '                                 replacements in it, as <dir>/<label>.wgsl and <dir>/manifest.json. Compiles nothing, asks no GPU',
      '  --ablate-fns [fn1,fn2+fn3,...] Stub one function (or a +-joined group together) at a time in one pipeline of such a target, and rank by',
      '                                 the local memory, registers and binary size saved. Without names: all that the entry point reaches',
      '  --list-devices                 List Vulkan devices and extension support',
      '',
      'Options:',
      '  --stage <compute|fragment|vertex>  Target shader stage (--from-frame: keep this stage)',
      '  --entry <name>                     Target entry point (every --pass but taa and puffs, --from-frame, --wgsl, --spv)',
      '  --pipeline <name|all>              Variant/sub-pipeline (marchShade: day|night|live-sun|all; marchShadeTiled: day|night|<bucket>|day:<bucket>; other passes: pipeline name; --from-frame: a frame pass, or part of a label)',
      '  --override <NAME=VALUE>            Specialize WGSL override constant, by name or @id number (repeatable; layers on top of pass defaults)',
      '  --const <NAME=VALUE>               Alias for --override (repeatable; matches frame-lab.mjs)',
      '  --replace <old=new>                Literal global WGSL replacement split on first = (repeatable; fails fast if missing)',
      '  --matrix <variants.json>           Compare an array of { name, constants?, overrides?, replace? } variants (frame-lab.mjs compatible)',
      '  --min-lines <N>                    --ablate-fns without names: only functions of N or more lines (default 1)',
      `  --jobs <N>                         Compile up to N shaders at once, 1 to ${MAX_JOBS} (default 1; --matrix and --ablate-fns: 6, or fewer on fewer cores)`,
      '  --compiler <naga|tint|auto>        WGSL compiler (default naga). tint is the one in Chrome: TINT_BIN, ~/.local/bin, ~/.cargo/bin, PATH.',
      '                                     auto: tint if there is one, else naga. The report names the one that ran',
      '  --device <substr|index>            Select Vulkan GPU (default: discrete NVIDIA)',
      '  --layout <layout.json>             Override automatic SPIR-V descriptor reflection',
      '  --dump-ir                          Query driver internal representations',
      '  --analyze-ir                       Count spills and instruction kinds in that IR and find its hot blocks (implies --dump-ir)',
      '  --json                             Emit strict JSON to stdout',
      '  --out <file>                       Also save that JSON to a file; without --json, stdout keeps the summary',
    ].join('\n'))
    process.exit(opts.help ? 0 : 2)
  }

  const inputs = opts.out || opts.dumpWgsl ? inputFiles(opts) : []
  if (opts.out) validateOutPath(opts.out, inputs)

  const hasOverrides = Object.keys(opts.overrides).length > 0
  if (opts.replace.length && (opts.listDevices || opts.spv)) {
    throw usageError('--replace cannot be combined with --spv or --list-devices')
  }
  if (hasOverrides && (opts.listDevices || opts.spv)) {
    throw usageError('--override/--const cannot be combined with --spv or --list-devices')
  }

  if (opts.analyzeIr && opts.listDevices) throw usageError('--analyze-ir cannot be combined with --list-devices')
  if (opts.fromFrame && (opts.wgsl || opts.vxshader || opts.spv || opts.pass || opts.diff || opts.listDevices)) {
    throw usageError('--from-frame cannot be combined with --wgsl, --vxshader, --spv, --pass, --diff or --list-devices')
  }

  if (opts.compiler !== undefined) {
    if (opts.spv || opts.listDevices) throw usageError('--compiler cannot be combined with --spv or --list-devices, which compile nothing')
    if (opts.compareCompilers) throw usageError('--compiler cannot be combined with --compare-compilers, which runs both')
    if (!opts.dumpWgsl) assertVulkanSlot()
    resolveCompiler(opts.compiler)
  }
  if (opts.compareCompilers) {
    if (!(opts.wgsl || opts.vxshader || opts.pass || opts.fromFrame) || opts.spv || opts.diff || opts.listDevices || opts.matrix) {
      throw usageError('--compare-compilers needs --wgsl, --vxshader, --pass or --from-frame, and no --spv, --diff, --matrix or --list-devices')
    }
    if (opts.dumpIr || opts.device || opts.layoutPath) {
      throw usageError('--compare-compilers asks no GPU: drop --dump-ir, --analyze-ir, --device and --layout')
    }
  }

  const targets = [opts.wgsl, opts.vxshader, opts.pass, opts.fromFrame].filter(Boolean).length
  for (const [flag, on] of [['--dump-wgsl', opts.dumpWgsl], ['--ablate-fns', opts.ablateFns]]) {
    if (on && (targets !== 1 || opts.spv || opts.diff || opts.listDevices || opts.matrix || opts.compareCompilers)) {
      throw usageError(`${flag} needs one of --wgsl, --vxshader, --pass or --from-frame, and no --spv, --diff, --matrix, --compare-compilers or --list-devices`)
    }
  }
  if (opts.dumpWgsl && (opts.ablateFns || opts.compiler || opts.dumpIr || opts.device || opts.layoutPath || opts.jobs !== undefined)) {
    throw usageError('--dump-wgsl compiles nothing: drop --ablate-fns, --compiler, --dump-ir, --analyze-ir, --device, --layout and --jobs')
  }
  if (opts.ablateFns && opts.dumpIr) throw usageError('--ablate-fns reports statistics only: drop --dump-ir and --analyze-ir')
  if (opts.minLines !== undefined && (!opts.ablateFns || opts.functions.length)) throw usageError('--min-lines needs --ablate-fns without function names')
  if (opts.jobs !== undefined && (opts.spv || opts.diff || opts.listDevices || opts.compareCompilers)) {
    throw usageError('--jobs cannot be combined with --spv, --diff, --compare-compilers or --list-devices')
  }

  let out
  let text
  if (opts.dumpWgsl) {
    out = await dumpWgsl(opts.dumpWgsl, { ...opts, inputs })
    text = formatReport(out)
  } else if (opts.ablateFns) {
    out = await ablateFunctions({ ...opts, log: (line) => console.error(line) })
    text = formatReport(out)
  } else if (opts.compareCompilers) {
    out = await compareCompilers(opts)
    text = formatReport(out)
  } else if (opts.fromFrame) {
    out = await inspectFromFrame(opts.fromFrame, { ...opts, matrix: opts.matrix ? await loadMatrixFile(opts.matrix) : undefined })
    text = formatReport(out)
  } else if (opts.matrix) {
    if (opts.listDevices || opts.spv || opts.diff) {
      throw usageError('--matrix can only be combined with --wgsl, --vxshader, --from-frame, or --pass <name>')
    }
    if (opts.pass === 'all') {
      throw usageError(`--matrix cannot be combined with --pass all; target a single pass (${PASS_NAMES.join(', ')})`)
    }
    const variants = await loadMatrixFile(opts.matrix)
    const target = opts.wgsl
      ? { wgsl: opts.wgsl }
      : opts.vxshader
        ? { vxshader: opts.vxshader }
        : { pass: opts.pass, pipeline: opts.pipeline, entryPoint: opts.entryPoint }
    out = await inspectMatrix(target, variants, { ...opts, isFile: !!opts.wgsl })
    text = formatReport(out)
  } else if (opts.listDevices) {
    out = listDevices()
    text = out.devices.map((d) => `[${d.index}] ${d.name} (${d.driverName} ${d.driverInfo}) execProps=${d.pipelineExecutableProperties}`).join('\n')
  } else if (opts.diff) {
    out = await inspectDiff(opts.diff[0], opts.diff[1], opts)
    text = formatDiff(out)
  } else if (opts.wgsl) {
    out = inspectWgsl(opts.wgsl, { ...opts, isFile: true })
    text = formatReport(out)
  } else if (opts.vxshader) {
    out = await inspectVxShader(opts.vxshader, opts)
    text = formatReport(out)
  } else if (opts.spv) {
    out = inspectSpirv(opts.spv, { ...opts, validateSpirv: true })
    text = formatReport(out)
  } else if (opts.pass) {
    out = await inspectEnginePass(opts.pass, opts)
    text = formatReport(out)
  }

  const payload = JSON.stringify(out, null, 2) + '\n'
  process.stdout.write(opts.json ? payload : text + '\n')
  if (opts.out) writeOutPayload(opts.out, payload, inputs)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`shader-isa: ${err.message}`)
    process.exit(typeof err?.exitCode === 'number' ? err.exitCode : 1)
  })
}
