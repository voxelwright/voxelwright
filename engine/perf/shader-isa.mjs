#!/usr/bin/env node
// Native Vulkan shader ISA / register / spill / occupancy inspector CLI & ESM library (#2862).
//
// Compiles WGSL / .vxshader / real Voxelwright engine passes to SPIR-V via `naga`, then runs
// the native C++17 `vk-shader-isa` binary against Vulkan `VK_KHR_pipeline_executable_properties`
// (RTX 4090 NVIDIA driver or Intel Mesa ANV) with zero browser launch.
//
// Interpreting numbers:
//   - naga vs Chrome's Tint: compiles WGSL via `naga` (default bounds checking), whereas Chrome
//     WebGPU uses Dawn/Tint (with WebGPU robustness). Treat numbers as fast A/B deltas and
//     regression indicators rather than exact browser ISA parity.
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
//   node engine/perf/shader-isa.mjs --wgsl <path> [--stage compute|fragment|vertex] [--entry <name>] [--override K=V] [--json]
//   node engine/perf/shader-isa.mjs --vxshader <path> [--stage fragment|compute] [--json]
//   node engine/perf/shader-isa.mjs --pass <marchVis|marchShade|taa|puffs|all> [--pipeline <name>] [--entry <name>] [--json]
//   node engine/perf/shader-isa.mjs --diff <before.wgsl> <after.wgsl> [--stage ...] [--entry ...] [--json]
//   node engine/perf/shader-isa.mjs --list-devices [--json]
// Every mode also takes --out <file>: the --json payload goes to the file, the summary (or --json) still to stdout.

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureBinary } from './vk-shader-isa/build.mjs'

export { ensureBinary }

export const ENGINE_PASSES = ['marchVis', 'marchShade', 'taa', 'puffs']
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

// ── WGSL override materialization ────────────────────────────────────────────

const OVERRIDE_DECL_RE = /^(\s*)(?:@id\(\d+\)\s+)?override\s+(\w+)(?:\s*:\s*([^=;]+?))?(?:\s*=\s*([^;]+?))?\s*;/gm

/** Returns the set of WGSL `override` constant names declared in `wgsl`. */
export function listDeclaredOverrides(wgsl) {
  const names = new Set()
  for (const m of wgsl.matchAll(OVERRIDE_DECL_RE)) names.add(m[2])
  return names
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
  const declared = listDeclaredOverrides(wgsl)
  if (!allowUnknown) {
    const unknown = Object.keys(overrides).filter((k) => !declared.has(k))
    if (unknown.length) {
      const list = [...declared].sort()
      throw new Error(
        `Undeclared WGSL override(s): ${unknown.join(', ')}. ` +
        (list.length ? `Declared overrides: ${list.join(', ')}` : 'This shader declares no overrides.'),
      )
    }
  }

  return wgsl.replace(
    OVERRIDE_DECL_RE,
    (_, indent, name, type, def) => {
      const t = type?.trim()
      const hasOverride = Object.hasOwn(overrides, name)
      let val = hasOverride ? overrides[name] : undefined
      if (val !== undefined) {
        if (t === 'bool' || (t === undefined && (def?.trim() === 'true' || def?.trim() === 'false'))) {
          val = (val === true || val === 1 || val === '1' || val === 'true') ? 'true' : 'false'
        } else if (t === 'u32') {
          val = `${Math.trunc(Number(val))}u`
        } else if (t === 'i32') {
          val = `${Math.trunc(Number(val))}i`
        } else if (t === 'f32' || t === 'f16') {
          const s = String(Number(val))
          val = (s.includes('.') || s.includes('e') || s.includes('E')) ? s : `${s}.0`
          if (t === 'f16') val += 'h'
        } else {
          val = String(val)
        }
      } else if (def !== undefined) {
        val = def.trim()
      } else {
        throw new Error(`WGSL override '${name}' has no default; pass --override ${name}=<value>`)
      }
      return `${indent}const ${name}${t ? `: ${t}` : ''} = ${val};`
    },
  )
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
    },
    deltas,
    statisticsDeltas,
    regressed: verdict === 'regressed',
    improved: verdict === 'improved',
    mixed: verdict === 'mixed',
  }
}

// ── Native inspection pipeline ───────────────────────────────────────────────

/** Lists Vulkan physical devices visible to `vk-shader-isa`. */
export function listDevices({ binaryPath } = {}) {
  const bin = binaryPath ?? ensureBinary()
  const res = spawnSync(bin, ['--list-devices'], { encoding: 'utf8', timeout: 15_000 })
  if (res.status !== 0) {
    const sig = res.signal ? ` (signal ${res.signal})` : ''
    throw new Error(`vk-shader-isa --list-devices failed (exit ${res.status}${sig}): ${(res.stderr || res.stdout || '').trim()}`)
  }
  return JSON.parse(res.stdout)
}

/** Runs `vk-shader-isa` on a SPIR-V file path. */
export function inspectSpirv(spvPath, opts = {}) {
  if (opts.validateSpirv) {
    const spirvVal = findSpirvVal()
    if (spirvVal) {
      const val = spawnSync(spirvVal, [spvPath], { encoding: 'utf8', timeout: 30_000 })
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
  if (opts.dumpIr) args.push('--dump-ir')

  const t0 = performance.now()
  const res = spawnSync(bin, args, { encoding: 'utf8', timeout: opts.timeoutMs ?? 120_000, maxBuffer: 32 * 1024 * 1024 })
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
  return {
    source: opts.sourceLabel ?? spvPath,
    ...parsed,
    timingMs: { nagaMs: 0, vulkanMs, totalMs: vulkanMs },
  }
}

/**
 * Compiles WGSL (file path or source string) via `naga` to SPIR-V and inspects it on Vulkan.
 */
export function inspectWgsl(sourceOrPath, opts = {}) {
  const isPath = opts.isFile ?? (
    typeof sourceOrPath === 'string' &&
    !sourceOrPath.includes('\n') &&
    sourceOrPath.length < 512 &&
    existsSync(sourceOrPath)
  )
  const rawWgsl = isPath ? readFileSync(sourceOrPath, 'utf8') : String(sourceOrPath)
  const sourceLabel = opts.sourceLabel ?? (isPath ? resolve(sourceOrPath) : '<inline-wgsl>')
  const wgsl = opts.materializeOverrides === false
    ? rawWgsl
    : materializeOverrides(rawWgsl, opts.overrides ?? {}, { allowUnknown: !!opts.allowUnknownOverrides })

  const nagaBin = opts.nagaPath ?? findNaga()
  const bin = opts.binaryPath ?? ensureBinary()

  const dir = mkdtempSync(join(tmpdir(), 'vw-shader-isa-'))
  try {
    const wgslPath = join(dir, 'shader.wgsl')
    const spvPath = join(dir, 'shader.spv')
    writeFileSync(wgslPath, wgsl)

    const nagaArgs = ['--spirv-version', opts.spirvVersion ?? '1.5']
    if (opts.entryPoint) nagaArgs.push('--entry-point', opts.entryPoint)
    nagaArgs.push(wgslPath, spvPath)

    const t0 = performance.now()
    const nagaRes = spawnSync(nagaBin, nagaArgs, { encoding: 'utf8', timeout: 60_000 })
    const nagaMs = Number((performance.now() - t0).toFixed(1))
    if (nagaRes.error) {
      throw new Error(`Failed to run naga (${nagaBin}): ${nagaRes.error.message}`)
    }
    if (nagaRes.status !== 0) {
      const sig = nagaRes.signal ? ` (signal ${nagaRes.signal})` : ''
      throw new Error(
        `naga WGSL->SPIR-V compilation failed for ${sourceLabel} (exit ${nagaRes.status}${sig}):\n` +
        `${(nagaRes.stderr || nagaRes.stdout || '').trim()}`,
      )
    }

    const report = inspectSpirv(spvPath, {
      ...opts,
      validateSpirv: false,
      binaryPath: bin,
      sourceLabel,
    })
    return {
      ...report,
      timingMs: {
        nagaMs,
        vulkanMs: report.timingMs.vulkanMs,
        totalMs: Number((nagaMs + report.timingMs.vulkanMs).toFixed(1)),
      },
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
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

/**
 * Compiles a `.vxshader` file (supporting relative imports via bundle.ts) into WGSL -> SPIR-V -> Vulkan ISA stats.
 */
export async function inspectVxShader(vxPath, opts = {}) {
  const absPath = resolve(vxPath)
  if (!existsSync(absPath)) {
    throw new Error(`Cannot find .vxshader file: ${absPath}`)
  }
  const stage = opts.stage === 'compute' ? 'compute' : 'fragment'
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

  const wrappedWgsl = wrapVxShaderWgsl(compiled.ir, compiled.wgsl, stage)
  const report = inspectWgsl(wrappedWgsl, {
    ...opts,
    isFile: false,
    stage,
    entryPoint: stage === 'compute' ? 'cs_vx' : 'fs_vx',
    sourceLabel: absPath,
  })
  return {
    ...report,
    vxShader: {
      name: compiled.ir.name,
      inputs: compiled.ir.inputs.map((i) => `${i.name}:${i.type}`),
      params: compiled.ir.params.map((p) => `${p.name}:${p.type}`),
      outputs: compiled.ir.outputs.map((o) => `${o.name}:${o.type}`),
    },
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

function createRecordingDevice() {
  installWebGpuGlobals()
  const pipelines = []
  const stub = (extra = {}) => ({ destroy() {}, createView() { return {} }, ...extra })
  const recordCompute = (d) => {
    pipelines.push({
      label: d.label || d.compute.entryPoint || 'compute',
      stage: 'compute',
      entryPoint: d.compute.entryPoint,
      overrides: d.compute.constants ?? {},
      wgsl: d.compute.module.__wgsl,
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
    })
    return stub()
  }
  const device = {
    features: new Set(['shader-f16', 'float32-filterable', 'rg11b10ufloat-renderable', 'timestamp-query', 'subgroups']),
    limits: { maxStorageBufferBindingSize: 1 << 30, maxBufferSize: 1 << 30, maxTextureDimension2D: 8192 },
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
  return { device, pipelines }
}

const DEFAULT_CITY_WORLD = {
  stride: 1024,
  levels: Array.from({ length: 6 }, () => ({ grid: [16, 8, 16] })),
  options: { grid: [16, 8, 16], fine: 0, bricks: true, surveyedWalls: true, fineSun: false },
}

async function buildStubMarchState({ useF16 = true, liveSun = false } = {}) {
  const [{ MarchState }, { QUALITY_SPECS }] = await Promise.all([
    import('../page/march/state.ts'),
    import('../page/perf-mode.ts'),
  ])
  const q = QUALITY_SPECS.med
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
  st.liveSun = liveSun
  st.shadeExtraConstants = {}
  st.visExtraConstants = {}
  st.world = DEFAULT_CITY_WORLD
  return { st, q }
}

/**
 * Extracts real engine WGSL + entry points + specialization overrides directly from
 * `engine/page/*` modules without launching a browser.
 */
export async function extractEnginePassShaders(passName, opts = {}) {
  if (passName === 'marchVis') {
    if (opts.pipeline) {
      throw new Error(
        `--pipeline '${opts.pipeline}' is not supported for pass 'marchVis'. ` +
        `Use --entry <name> instead (${MARCH_VIS_ENTRIES.join(', ')}).`,
      )
    }
    let selectedSpecs
    if (opts.entryPoint) {
      if (!MARCH_VIS_ENTRIES.includes(opts.entryPoint)) {
        throw new Error(`Unknown marchVis entry '${opts.entryPoint}'. Valid entries: ${MARCH_VIS_ENTRIES.join(', ')}.`)
      }
      selectedSpecs = [MARCH_VIS_SPECS.find((s) => s.entryPoint === opts.entryPoint)]
    } else {
      selectedSpecs = MARCH_VIS_SPECS
    }
    const [
      { visCode },
      { visCoarseDesc, visDesc, visEdgeDesc, visFlatDesc },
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
    const stubSt = { farWallsEnabled: true, nearLaterEnabled: true, panesLaterEnabled: true, visExtraConstants: {} }
    const stubMod = {}
    const defaultsForSpec = (spec) => {
      switch (spec.kind) {
        case 'coarse': return { ...visCoarseDesc(stubSt, stubMod, true, true, false, true).compute.constants }
        case 'edges': return { ...visEdgeDesc(stubSt, stubMod, true, true, false, true, false).compute.constants }
        case 'panes': return { ...visEdgeDesc(stubSt, stubMod, true, true, false, true, true).compute.constants }
        case 'flat': return { ...visFlatDesc(stubSt, stubMod, true, true, false, true).compute.constants }
        case 'near': return { MIRRORS: 0, FAR_MODEL: 0, UNDERWATER: 0, USE_FOLIAGE_WARP: 0, WARP_LATER: 0, PANES_LATER: 0, FAR_LATER: 1, NEAR_LATER: 0, FAR_PASS: 0 }
        case 'walls': return { MIRRORS: 0, FAR_MODEL: 0, UNDERWATER: 0, USE_FOLIAGE_WARP: 0, FAR_PASS: 1 }
        default: return { ...visDesc(stubSt, stubMod, true, true, false, true).compute.constants }
      }
    }
    return selectedSpecs.map((spec) => ({
      label: spec.label,
      role: spec.role,
      stage: 'compute',
      entryPoint: spec.entryPoint,
      overrides: { ...defaultsForSpec(spec), ...(opts.overrides ?? {}) },
      wgsl,
    }))
  }

  if (passName === 'marchShade') {
    const entry = opts.entryPoint || 'fs'
    if (!MARCH_SHADE_ENTRIES.includes(entry)) {
      throw new Error(`Unknown marchShade entry '${entry}'. Valid entries: ${MARCH_SHADE_ENTRIES.join(', ')}.`)
    }
    const variantSel = opts.pipeline || 'all'
    const variants = variantSel === 'all'
      ? MARCH_SHADE_VARIANTS
      : MARCH_SHADE_VARIANTS.includes(variantSel)
        ? [variantSel]
        : null
    if (!variants) {
      throw new Error(
        `Unknown marchShade variant --pipeline '${variantSel}'. ` +
        `Valid variants: ${MARCH_SHADE_VARIANTS.join(', ')}, all.`,
      )
    }

    const [
      { shadeCode },
      { shadeVariant, shadeConstants },
      { GLOBALS, SCREEN, lightWgsl, GLASS, AIR, NOISE, FOG, sunlitText },
      { PAINT, AUTOTILE, NIGHT_WALL, LANDMARK_LIGHT, LEAF_NIGHT },
      { PANE_LIGHT, LIT_LETTERS, EDITS, TRIES, THROUGH },
      { SUN_AROUND, SUN_SIDE, SUN_TILE },
      { WATER_CAUSTICS_WGSL, waterCausticsBinding },
    ] = await Promise.all([
      import('../page/march-shade.ts'),
      import('../page/march/pipelines.ts'),
      import('../page/march/wgsl-lib.ts'),
      import('../page/march/materials.ts'),
      import('../page/march/config.ts'),
      import('../page/sun.ts'),
      import('../page/water.ts'),
    ])
    const useF16 = opts.f16 ?? true
    const shadeDeps = {
      GLOBALS, SCREEN, LIGHT: lightWgsl(useF16), GLASS, PAINT: PAINT + AUTOTILE, AIR, NOISE,
      NIGHT_WALL, LANDMARK_LIGHT, LEAF_NIGHT, FOG, sunlitText,
      PANE_LIGHT, LIT_LETTERS, EDITS, TRIES, THROUGH,
      SUN_AROUND, SUN_SIDE, SUN_TILE,
      WATER_CAUSTICS_WGSL,
      WATER_CAUSTICS_BINDING: waterCausticsBinding(3, 8),
    }
    const wgsl = shadeCode(DEFAULT_CITY_WORLD, shadeDeps, useF16, false, true)
    const stage = entry === 'fs' ? 'fragment' : 'vertex'

    const specs = []
    for (const vName of variants) {
      const isNight = vName === 'night'
      const liveSun = vName === 'live-sun'
      const { st, q } = await buildStubMarchState({ useF16, liveSun })
      const s = shadeVariant(st, {
        mirrors: !!q.mirrors,
        night: isNight,
        useGtao: !!q.gtao,
        useCluster: isNight,
        occ: isNight,
        useGi: isNight && !!q.gi,
      })
      const baseConsts = shadeConstants(st, s)
      specs.push({
        label: `marchShade:${vName}${entry === 'fs' ? '' : `:${entry}`}`,
        stage,
        entryPoint: entry,
        overrides: { ...baseConsts, ...(opts.overrides ?? {}) },
        wgsl,
      })
    }
    return specs
  }

  if (passName === 'taa') {
    const { device, pipelines } = createRecordingDevice()
    const { createTaa } = await import('../page/taa.ts')
    await createTaa(device, [1920, 1080], {})
    if (opts.entryPoint) {
      throw new Error(
        `--entry '${opts.entryPoint}' is not supported for pass 'taa'. ` +
        `Use --pipeline <name> instead (${pipelines.map((p) => p.label).join(', ')}).`,
      )
    }
    let list = pipelines
    if (opts.pipeline && opts.pipeline !== 'all') {
      list = list.filter((p) => p.label === opts.pipeline)
      if (!list.length) {
        throw new Error(`Unknown taa pipeline '${opts.pipeline}'. Available: ${pipelines.map((p) => p.label).join(', ')}.`)
      }
    }
    return list.map((p) => ({ ...p, overrides: { ...p.overrides, ...(opts.overrides ?? {}) } }))
  }

  if (passName === 'puffs') {
    const { device, pipelines } = createRecordingDevice()
    const { puffs } = await import('../page/puffs.ts')
    await puffs(device, 'rgba16float')
    if (opts.entryPoint) {
      throw new Error(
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
        throw new Error(`Unknown puffs pipeline '${opts.pipeline}'. Available: ${pipelines.map((p) => p.label).join(', ')}.`)
      }
    } else {
      // Default to the two canonical smoke shaders matching engine/test/shader-isa.mjs.
      list = list.filter((p) => p.label === 'puffs' || p.label === 'puffs-react')
    }
    return list.map((p) => ({ ...p, overrides: { ...p.overrides, ...(opts.overrides ?? {}) } }))
  }

  throw new Error(`Unknown engine pass '${passName}'. Expected one of: ${ENGINE_PASSES.join(', ')}, all.`)
}

/**
 * Inspects one engine pass (`marchVis`, `marchShade`, `taa`, `puffs`) or `'all'` on Vulkan.
 */
export async function inspectEnginePass(passName, opts = {}) {
  if (passName === 'all') {
    if (opts.pipeline || opts.entryPoint) {
      throw new Error(
        `--pipeline and --entry cannot be combined with --pass all; target a single pass (${ENGINE_PASSES.join(', ')}).`,
      )
    }
    const userOverrides = opts.overrides ?? {}
    const extracted = {}
    const unionDeclared = new Set()
    for (const name of ENGINE_PASSES) {
      const specs = await extractEnginePassShaders(name, { ...opts, overrides: {} })
      extracted[name] = specs
      for (const spec of specs) {
        for (const k of listDeclaredOverrides(spec.wgsl)) unionDeclared.add(k)
      }
    }
    const unknown = Object.keys(userOverrides).filter((k) => !unionDeclared.has(k))
    if (unknown.length) {
      throw new Error(
        `Undeclared WGSL override(s) for --pass all: ${unknown.join(', ')}. ` +
        `Declared across engine passes: ${[...unionDeclared].sort().join(', ')}`,
      )
    }

    const passes = {}
    let totalMs = 0
    let device = 'unknown'
    let driver = 'unknown'
    for (const name of ENGINE_PASSES) {
      const passSpecs = extracted[name].map((spec) => {
        const declared = listDeclaredOverrides(spec.wgsl)
        const matchingUser = Object.fromEntries(
          Object.entries(userOverrides).filter(([k]) => declared.has(k)),
        )
        return { ...spec, overrides: { ...spec.overrides, ...matchingUser } }
      })
      const r = inspectExtractedPassSpecs(name, passSpecs, opts)
      passes[name] = r
      totalMs += r.timingMs?.totalMs ?? 0
      if (r.device && r.device !== 'unknown') { device = r.device; driver = r.driver }
    }
    return {
      pass: 'all',
      device,
      driver,
      passes,
      timingMs: { totalMs: Number(totalMs.toFixed(1)) },
    }
  }

  const specs = await extractEnginePassShaders(passName, opts)
  return inspectExtractedPassSpecs(passName, specs, opts)
}

function inspectExtractedPassSpecs(passName, specs, opts) {
  const results = []
  let totalNagaMs = 0
  let totalVulkanMs = 0
  for (const spec of specs) {
    const r = inspectWgsl(spec.wgsl, {
      ...opts,
      isFile: false,
      stage: spec.stage,
      entryPoint: spec.entryPoint,
      overrides: spec.overrides,
      sourceLabel: `${passName}/${spec.label}`,
    })
    totalNagaMs += r.timingMs.nagaMs
    totalVulkanMs += r.timingMs.vulkanMs
    results.push({ label: spec.label, ...(spec.role ? { role: spec.role } : {}), overrides: spec.overrides, ...r })
  }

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
    pipelines: results,
    timingMs: {
      nagaMs: Number(totalNagaMs.toFixed(1)),
      vulkanMs: Number(totalVulkanMs.toFixed(1)),
      totalMs: Number((totalNagaMs + totalVulkanMs).toFixed(1)),
    },
  }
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

export function formatReport(report) {
  if (report.pass === 'all') {
    return Object.entries(report.passes).map(([, p]) => formatReport(p)).join('\n\n')
  }
  if (Array.isArray(report.pipelines) && report.pipelines.length > 1) {
    const head = `${report.pass} on ${report.device} (${report.driver}) [${report.timingMs.totalMs} ms]`
    const rows = report.pipelines.map((p) => {
      const e = p.primary ?? {}
      const spillPart = e.spillCount !== null ? `spills=${e.spillCount}` : `lmem=${fmtNum(e.localMemoryBytes, 'B')}`
      const occPart = e.occupancyPct !== null ? `occ=${e.occupancyPct}%` : `occ<=${fmtNum(e.estimatedOccupancyPct, '%')}`
      const rolePart = p.role ? ` [${p.role}]` : ''
      return `  ${(p.label + rolePart).padEnd(32)} ${p.stage.padEnd(8)} regs=${fmtNum(e.registers).padEnd(4)} ${spillPart.padEnd(10)} instr=${fmtInstr(e.instructionCount, e.instructionCountSource).padEnd(12)} ${occPart.padEnd(11)} (${p.timingMs.totalMs} ms)`
    })
    return [head, ...rows].join('\n')
  }
  const e = report.primary ?? {}
  const occText = e.occupancyPct !== null
    ? `${e.occupancyPct}%`
    : `<=${fmtNum(e.estimatedOccupancyPct, '%')} (reg-only est)`
  const spillLine = e.spillCount !== null ? `  spills=${e.spillCount}` : ''
  const roleTag = report.role ? ` (${report.role})` : ''
  const lines = [
    `${report.source}${roleTag} [${report.stage}:${report.entryPoint}] on ${report.device} (${report.driver})`,
    `  registers=${fmtNum(e.registers)}  localMem=${fmtNum(e.localMemoryBytes, 'B')}${spillLine}  stack=${fmtNum(e.stackBytes, 'B')}  shared=${fmtNum(e.sharedMemoryBytes, 'B')}`,
    `  instructions=${fmtInstr(e.instructionCount, e.instructionCountSource)}  binarySize=${fmtNum(e.binarySizeBytes, 'B')}  subgroup=${fmtNum(e.subgroupSize)}  occupancy=${occText}`,
    `  bindings=${report.reflectedBindings}  time=${report.timingMs?.totalMs ?? 0} ms (naga ${report.timingMs?.nagaMs ?? 0} ms, vk ${report.timingMs?.vulkanMs ?? 0} ms)`,
  ]
  return lines.join('\n')
}

export function formatDiff(diff) {
  const d = diff.deltas
  const status = diff.verdict.toUpperCase()
  const lines = [
    `ISA diff (${status}) on ${diff.device} (${diff.driver})`,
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
  ]
  return lines.join('\n')
}

// ── CLI entry point ──────────────────────────────────────────────────────────

export function parseCli(argv) {
  const opts = { overrides: {}, json: false, dumpIr: false, listDevices: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const need = (flag) => {
      if (i + 1 >= argv.length) throw new Error(`Missing argument for ${flag}`)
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
    else if (a === '--override') {
      const kv = need(a)
      const eq = kv.indexOf('=')
      if (eq < 1) throw new Error(`Invalid --override '${kv}' (expected NAME=VALUE)`)
      opts.overrides[kv.slice(0, eq)] = kv.slice(eq + 1)
    }
    else if (a === '--out' || a.startsWith('--out=')) {
      const file = a === '--out' ? argv[++i] : a.slice('--out='.length)
      // A flag here means the path was forgotten: `--out --json` must not write a file called --json.
      if (!file?.trim() || (a === '--out' && file.startsWith('-'))) throw new Error('Missing file path for --out')
      opts.out = file
    }
    else if (a === '--dump-ir') opts.dumpIr = true
    else if (a === '--list-devices') opts.listDevices = true
    else if (a === '--json') opts.json = true
    else if (a === '-h' || a === '--help') opts.help = true
    else throw new Error(`Unknown CLI argument: ${a}`)
  }
  return opts
}

/** Saves the JSON payload when `--out` is given, and returns what stdout gets: that JSON, or the summary. */
export function emitResult(result, text, { json = false, out } = {}) {
  const payload = JSON.stringify(result, null, 2) + '\n'
  if (out) {
    mkdirSync(dirname(out), { recursive: true })
    writeFileSync(out, payload)
  }
  return json ? payload : text + '\n'
}

async function inspectAnyPath(filePath, opts) {
  const ext = extname(filePath).toLowerCase()
  if (ext === '.spv') return inspectSpirv(filePath, { ...opts, validateSpirv: true })
  if (ext === '.vxshader') return inspectVxShader(filePath, opts)
  return inspectWgsl(filePath, { ...opts, isFile: true })
}

async function main() {
  const opts = parseCli(process.argv.slice(2))
  if (opts.help || (!opts.wgsl && !opts.vxshader && !opts.spv && !opts.pass && !opts.diff && !opts.listDevices)) {
    console.log([
      'Usage: node engine/perf/shader-isa.mjs [mode] [options]',
      '',
      'Modes:',
      '  --wgsl <path>                  Inspect a WGSL shader file',
      '  --vxshader <path>              Compile and inspect a .vxshader file',
      '  --spv <path>                   Inspect a precompiled SPIR-V binary (runs spirv-val if available)',
      '  --pass <marchVis|marchShade|taa|puffs|all>  Inspect real engine WGSL without a browser',
      '  --diff <before> <after>        Compare register, local-memory, and instruction deltas',
      '  --list-devices                 List Vulkan devices and extension support',
      '',
      'Options:',
      '  --stage <compute|fragment|vertex>  Target shader stage',
      '  --entry <name>                     Target entry point (marchVis, marchShade, --wgsl, --spv)',
      '  --pipeline <name|all>              Variant/sub-pipeline (marchShade: day|night|live-sun|all; taa/puffs: pipeline name)',
      '  --override <NAME=VALUE>            Specialize WGSL override constant (repeatable)',
      '  --device <substr|index>            Select Vulkan GPU (default: discrete NVIDIA)',
      '  --layout <layout.json>             Override automatic SPIR-V descriptor reflection',
      '  --dump-ir                          Query driver internal representations',
      '  --json                             Emit strict JSON to stdout',
      '  --out <file>                       Also save that JSON to a file; without --json, stdout keeps the summary',
    ].join('\n'))
    process.exit(opts.help ? 0 : 2)
  }

  let out
  let text
  if (opts.listDevices) {
    out = listDevices()
    text = out.devices.map((d) => `[${d.index}] ${d.name} (${d.driverName} ${d.driverInfo}) execProps=${d.pipelineExecutableProperties}`).join('\n')
  } else if (opts.diff) {
    const before = await inspectAnyPath(opts.diff[0], opts)
    const after = await inspectAnyPath(opts.diff[1], opts)
    out = diffIsa(before, after)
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

  process.stdout.write(emitResult(out, text, opts))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`shader-isa: ${err.message}`)
    process.exit(1)
  })
}
