// Pure Counterfactual Pareto Ceiling Scanner synthesis, ranking, target gap accounting,
// and Markdown/JSON formatting (#2862). Zero I/O and no browser or GPU: shader-isa.mjs only lends its pass names.

import { ENGINE_PASSES } from './shader-isa.mjs'

export const CEILINGS_SCHEMA = 'vw-perf-ceilings/v1'

export const DEFAULT_TARGETS = Object.freeze({
  gpu82Ms: 12.20,          // Owner 82 fps stop (1000 / 82)
  gpu165Ms: 6.06,          // Desktop 165 fps Clay St Ultra target (1000 / 165)
  frame60Ms: 16.67,        // 60 fps zero-gap frame budget (1000 / 60)
  phoneCampaignMiB: 1640,  // Phone campaign target MiB (mem-ledger CAMPAIGN_TARGET_MIB)
  phoneBudgetMiB: 1200,    // Phone memory budget MiB (phone-memory.mjs BUDGET.total)
  workerTickMs: 8.33,      // 120 Hz / half-60Hz worker tick ceiling
})

export const DEFAULT_THRESHOLDS = Object.freeze({
  shaderMinSavedMs: 0.4,       // #2646: keep GPU perf changes only when >= 0.4 ms on RTX 4090 Ultra
  isaMaxOccupancyPct: 25,      // Flag SM occupancy <= 25%
  isaMinRegisters: 128,        // Flag register pressure >= 128 regs/thread
  isaTargetOccupancyPct: 50,   // Healthy desktop shader occupancy reference (6/12 warps)
  autopsyMinCausalMs: 1.0,     // Matches CAUSE_MS = 1 ms in autopsy-lib.mjs
  memMinTransientMiB: 5.0,     // Minimum transient drop to treat as high-leverage
  memMinLeakSlopeMiBPerMin: 0.5,
  tapeMinImpactMs: 0.5,        // Minimum Wasm export p95/max to surface
})

export const CONFIDENCE_WEIGHTS = Object.freeze({
  'measured-ablation': 1.0,
  'causal-trace': 0.95,
  'retention-delta': 0.95,
  'tape-replay': 0.9,
  'gpu-level': 0.8,
  'isa-static': 0.65,
  'inconclusive-ablation': 0.45,
})

// Denominator floors prevent cliffs when a metric barely exceeds its target (e.g. 1641 vs 1640 MiB).
const MEM_MIN_GAP_DENOM_MIB = 100
const GPU_MIN_GAP_DENOM_MS = 1.0
const FRAME_MIN_GAP_DENOM_MS = 2.0

const LOAD_EXPORT_RE = /(?:^|_)(?:load|init|marks|furniture|boot|setup|seed|reset|alloc|budget)(?:_|$)/i

const round1 = (n) => Math.round(n * 10) / 10
const round2 = (n) => Math.round(n * 100) / 100
const round3 = (n) => Math.round(n * 1000) / 1000
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const finite = (v) => typeof v === 'number' && Number.isFinite(v)

/** Validates and merges partial target overrides onto `DEFAULT_TARGETS`. */
export function mergeTargets(overrides) {
  if (overrides === undefined || overrides === null) return { ...DEFAULT_TARGETS }
  if (!isPlainObject(overrides)) {
    throw new Error(`targets must be a plain object, got ${Array.isArray(overrides) ? 'array' : typeof overrides}`)
  }
  const merged = { ...DEFAULT_TARGETS }
  const validKeys = Object.keys(DEFAULT_TARGETS)
  for (const [k, v] of Object.entries(overrides)) {
    if (!Object.hasOwn(DEFAULT_TARGETS, k)) {
      throw new Error(`unknown target key ${JSON.stringify(k)}; valid keys: ${validKeys.join(', ')}`)
    }
    if (!finite(v) || v <= 0) {
      throw new Error(`target ${k} must be a positive finite number, got ${JSON.stringify(v)}`)
    }
    merged[k] = v
  }
  return merged
}

/** Validates and merges partial threshold overrides onto `DEFAULT_THRESHOLDS`. */
export function mergeThresholds(overrides) {
  if (overrides === undefined || overrides === null) return { ...DEFAULT_THRESHOLDS }
  if (!isPlainObject(overrides)) {
    throw new Error(`thresholds must be a plain object, got ${Array.isArray(overrides) ? 'array' : typeof overrides}`)
  }
  const merged = { ...DEFAULT_THRESHOLDS }
  const validKeys = Object.keys(DEFAULT_THRESHOLDS)
  for (const [k, v] of Object.entries(overrides)) {
    if (!Object.hasOwn(DEFAULT_THRESHOLDS, k)) {
      throw new Error(`unknown threshold key ${JSON.stringify(k)}; valid keys: ${validKeys.join(', ')}`)
    }
    if (!finite(v) || v < 0) {
      throw new Error(`threshold ${k} must be a non-negative finite number, got ${JSON.stringify(v)}`)
    }
    merged[k] = v
  }
  return merged
}

// ── Shared nextCommand helpers ───────────────────────────────────────────────

/** Formats view/size/scale/pose flags preserved from a frame-lab capture. */
function formatFrameViewFlags(frame = {}) {
  const parts = []
  const view = typeof frame.view === 'string' && frame.view.trim() ? frame.view.trim() : null
  if (view) {
    parts.push(`--view ${view}`)
  } else if (isPlainObject(frame.pose) && finite(frame.pose.x) && finite(frame.pose.y) && finite(frame.pose.z)) {
    parts.push(`--at ${round2(frame.pose.x)},${round2(frame.pose.y)},${round2(frame.pose.z)}`)
    if (finite(frame.pose.yaw) && finite(frame.pose.pitch)) {
      const yawDeg = round2((frame.pose.yaw * 180) / Math.PI)
      const pitchDeg = round2((frame.pose.pitch * 180) / Math.PI)
      parts.push(`--look ${yawDeg},${pitchDeg}`)
    }
  } else {
    parts.push('--view clay-wide')
  }
  if (Number.isInteger(frame.width) && Number.isInteger(frame.height) && frame.width > 0 && frame.height > 0) {
    parts.push(`--size ${frame.width}x${frame.height}`)
  }
  if (finite(frame.scale) && frame.scale > 0 && frame.scale <= 1 && frame.scale !== 1) {
    parts.push(`--scale ${frame.scale}`)
  }
  return parts.join(' ')
}

/**
 * Maps an engine GPU pass name (either `GPU_PASS_KEYS` like `marchVis`/`marchShade` or
 * `frame-lab` pass labels like `march-vis`/`march-shade`) to a valid `frame` CLI command.
 * Every `frame ablate` command includes a valid `--preset`; non-preset passes emit `frame list`.
 */
export function framePassNextCommand(passName, { frame = {}, iters = 32 } = {}) {
  const viewFlags = formatFrameViewFlags(frame)
  const raw = String(passName ?? '').trim()
  if (raw === 'marchVis' || raw === 'march-vis') {
    return `node engine/perf/cli.mjs frame ablate --pass march-vis --preset vis-lobes ${viewFlags} --iters ${iters} --json`
  }
  if (raw.startsWith('march-vis-')) {
    if (raw === 'march-vis-walls' || raw === 'march-vis-near') {
      return `node engine/perf/cli.mjs frame bench --pass ${raw} ${viewFlags} --iters ${iters} --json`
    }
    return `node engine/perf/cli.mjs frame ablate --pass ${raw} --preset vis-lobes ${viewFlags} --iters ${iters} --json`
  }
  if (raw === 'marchShade' || raw === 'march-shade') {
    return `node engine/perf/cli.mjs frame ablate --pass march-shade --preset shade-flags ${viewFlags} --iters ${iters} --json`
  }
  return `node engine/perf/cli.mjs frame list ${viewFlags} --json`
}

// ── Domain extractors ────────────────────────────────────────────────────────

function inferPassGroup(report) {
  if (typeof report.pass === 'string' && report.pass.trim()) return report.pass.trim()
  const labels = (report.frame?.passes ?? []).map((p) => p?.label).filter(Boolean)
  if (!labels.length) return 'frame'
  if (labels.every((l) => l.startsWith('march-vis'))) return 'march-vis'
  return labels[0]
}

function normalizeFrameReports(frameAblations) {
  const list = Array.isArray(frameAblations) ? frameAblations : [frameAblations]
  if (!list.length) return []
  return list.map((rep, idx) => {
    if (!isPlainObject(rep)) {
      throw new Error(`frameAblations[${idx}] must be a frame-lab JSON object, got ${rep === null ? 'null' : typeof rep}`)
    }
    let rows
    if (Array.isArray(rep.rows)) {
      rows = rep.rows
    } else if (finite(rep.medianSavedMs) && typeof rep.name === 'string') {
      rows = [rep]
    } else {
      throw new Error(`frameAblations[${idx}] is missing a 'rows' array or single-variant 'medianSavedMs' (expected output of frame-lab.mjs --json)`)
    }
    for (const [rIdx, r] of rows.entries()) {
      if (!isPlainObject(r) || typeof r.name !== 'string' || !finite(r.medianSavedMs) || !finite(r.baseMs)) {
        throw new Error(`frameAblations[${idx}].rows[${rIdx}] must have string 'name' and finite 'baseMs'/'medianSavedMs'`)
      }
    }
    const passLabel = inferPassGroup(rep)
    const frameMeta = isPlainObject(rep.frame) ? rep.frame : {}
    const view = typeof frameMeta.view === 'string' && frameMeta.view.trim() ? frameMeta.view.trim() : 'clay-wide'
    const baseMs = rows.length ? Math.max(...rows.map((r) => r.baseMs)) : 0
    const controlRow = rows.find((r) => r.name === 'unchanged' || r.name === 'base') ?? null
    const controlNoiseMs = controlRow ? round3(Math.abs(controlRow.medianSavedMs)) : 0
    return {
      passLabel,
      view,
      frame: frameMeta,
      baseMs,
      controlNoiseMs,
      clockDriftWarning: rep.clockDriftWarning ?? null,
      staleDistWarning: rep.staleDistWarning ?? frameMeta.staleDistWarning ?? null,
      staleCoreWarning: rep.staleCoreWarning ?? frameMeta.staleCoreWarning ?? null,
      rows,
    }
  })
}

function extractFrameAblations({ reports, autopsyGpuMeanMs, targets, thresholds }) {
  const opportunities = []
  const skippedOrLowValue = []
  const diagnosticGaps = []
  const warnings = []

  const hasFullFrameGpu = finite(autopsyGpuMeanMs) && autopsyGpuMeanMs > 0
  const isPartialPasses = !hasFullFrameGpu
  const controlNoiseLimit = round3(thresholds.shaderMinSavedMs * 0.5)

  // Estimate current GPU ms: prefer full-frame GPU mean from autopsy if available,
  // otherwise sum distinct measured pass baselines from frame-lab (a strict lower bound).
  const passBaselines = new Map()
  const frameResolutions = new Set()
  for (const rep of reports) {
    passBaselines.set(rep.passLabel, Math.max(passBaselines.get(rep.passLabel) ?? 0, rep.baseMs))
    if (Number.isInteger(rep.frame.width) && Number.isInteger(rep.frame.height)) {
      frameResolutions.add(`${rep.frame.width}x${rep.frame.height}@${rep.frame.scale ?? 1}`)
    }
    if (rep.staleDistWarning) {
      warnings.push(`frame-lab (${rep.passLabel} @ ${rep.view}): ${rep.staleDistWarning}`)
    }
    if (rep.staleCoreWarning) {
      warnings.push(`frame-lab (${rep.passLabel} @ ${rep.view}): ${rep.staleCoreWarning}`)
    }
    if (rep.clockDriftWarning) {
      warnings.push(`frame-lab (${rep.passLabel} @ ${rep.view}): ${rep.clockDriftWarning}`)
      diagnosticGaps.push({
        domain: 'gpu-ablation',
        target: `${rep.passLabel}@${rep.view}`,
        kind: 'clock-drift',
        summary: rep.clockDriftWarning,
        nextCommand: framePassNextCommand(rep.passLabel, { frame: rep.frame }),
      })
    }
    if (rep.controlNoiseMs >= controlNoiseLimit) {
      const msg = `unchanged control drifted by ${rep.controlNoiseMs} ms (approaching ${thresholds.shaderMinSavedMs} ms floor); rerun alone`
      warnings.push(`frame-lab (${rep.passLabel} @ ${rep.view}): ${msg}`)
      diagnosticGaps.push({
        domain: 'gpu-ablation',
        target: `${rep.passLabel}@${rep.view}`,
        kind: 'noisy-control',
        value: rep.controlNoiseMs,
        unit: 'ms',
        summary: msg,
        nextCommand: framePassNextCommand(rep.passLabel, { frame: rep.frame }),
      })
    }
  }
  if (hasFullFrameGpu && frameResolutions.size) {
    warnings.push(
      `frame-lab (${[...frameResolutions].join(', ')}) combined with autopsy full-frame GPU mean (${round2(autopsyGpuMeanMs)} ms): verify both runs used matching viewport/scale`,
    )
  }

  const measuredPassesMs = round3([...passBaselines.values()].reduce((a, b) => a + b, 0))
  const currentGpuMs = hasFullFrameGpu ? round3(autopsyGpuMeanMs) : measuredPassesMs

  // Partial pass sums are a lower bound: only report over-target gaps when the partial sum itself
  // already exceeds a target; otherwise emit null gaps and status 'partial-passes'.
  let gapTo82Ms
  let gapTo165Ms
  let status
  if (isPartialPasses) {
    gapTo82Ms = measuredPassesMs > targets.gpu82Ms ? round3(measuredPassesMs - targets.gpu82Ms) : null
    gapTo165Ms = measuredPassesMs > targets.gpu165Ms ? round3(measuredPassesMs - targets.gpu165Ms) : null
    status = gapTo82Ms !== null ? 'over-82fps' : gapTo165Ms !== null ? 'over-165fps' : 'partial-passes'
  } else {
    gapTo82Ms = round3(Math.max(0, currentGpuMs - targets.gpu82Ms))
    gapTo165Ms = round3(Math.max(0, currentGpuMs - targets.gpu165Ms))
    status = gapTo82Ms > 0 ? 'over-82fps' : gapTo165Ms > 0 ? 'over-165fps' : 'within-165fps'
  }

  const activeGapMs = (gapTo82Ms ?? 0) > 0 ? gapTo82Ms : (gapTo165Ms ?? 0)
  const activeTargetName = (gapTo82Ms ?? 0) > 0 ? 'gpu82Ms' : 'gpu165Ms'
  const activeTargetMs = (gapTo82Ms ?? 0) > 0 ? targets.gpu82Ms : targets.gpu165Ms
  const gapBasis = activeGapMs > 0 ? 'target-gap' : 'budget-share'
  const denomMs = activeGapMs > 0 ? Math.max(activeGapMs, GPU_MIN_GAP_DENOM_MS) : targets.gpu165Ms

  for (const rep of reports) {
    const unreliable = Boolean(rep.clockDriftWarning) || rep.controlNoiseMs >= controlNoiseLimit
    const viewFlags = formatFrameViewFlags(rep.frame)
    for (const row of rep.rows) {
      if (row.name === 'unchanged' || row.name === 'base') continue
      const savedMs = round3(row.medianSavedMs)
      const pctOfGap = round1((savedMs / denomMs) * 100)
      const flagMatch = /^no-([A-Z0-9_]+)$/.exec(row.name)
      const nextCommand = flagMatch
        ? `node engine/perf/cli.mjs frame bench --pass ${rep.passLabel} ${viewFlags} --const ${flagMatch[1]}=0 --iters 32 --json`
        : `node engine/perf/cli.mjs frame bench --pass ${rep.passLabel} ${viewFlags} --iters 32 --json`
      const id = `frame:${rep.passLabel}:${rep.view}:${row.name}`

      if (savedMs < thresholds.shaderMinSavedMs) {
        skippedOrLowValue.push({
          id,
          domain: 'gpu-ablation',
          target: `${rep.passLabel}/${row.name}`,
          value: savedMs,
          unit: 'ms',
          ...(unreliable ? { inconclusive: true } : {}),
          reason: unreliable
            ? `inconclusive (${savedMs} ms measured under clock drift or ${rep.controlNoiseMs} ms unchanged-control noise — rerun alone)`
            : savedMs <= 0
              ? `no GPU savings (${savedMs} ms <= 0 ms)`
              : `below #2646 shader keep floor (${savedMs} ms < ${thresholds.shaderMinSavedMs} ms)`,
        })
        continue
      }

      const caveats = ['ablations overlap — upper bound only']
      if (row.bitExact === false && finite(row.differingPixels) && finite(row.totalPixels) && row.totalPixels > 0) {
        const diffPct = round1((row.differingPixels / row.totalPixels) * 100)
        caveats.push(`changes ${diffPct}% of output pixels (requires cheaper approximation or quality trade)`)
      }
      if (hasFullFrameGpu && Number.isInteger(rep.frame.width) && Number.isInteger(rep.frame.height)) {
        caveats.push(`frame-lab resolution ${rep.frame.width}x${rep.frame.height}@${rep.frame.scale ?? 1} vs autopsy GPU mean`)
      }
      if (unreliable) {
        caveats.push(
          rep.clockDriftWarning
            ? 'inconclusive: baseline clock drift warning — rerun alone'
            : `inconclusive: unchanged control drifted ${rep.controlNoiseMs} ms — rerun alone`,
        )
      }

      opportunities.push({
        id,
        domain: 'gpu-ablation',
        target: `${rep.passLabel}/${row.name}`,
        ceilingValue: savedMs,
        unit: 'ms',
        pctOfGap,
        targetGap: activeTargetName,
        gapBasis,
        confidence: unreliable ? 'inconclusive-ablation' : 'measured-ablation',
        ...(unreliable ? { inconclusive: true } : {}),
        caveat: caveats.join('; '),
        nextCommand,
        _gapActive: activeGapMs > 0,
        _normalizedImpact: Math.min(100, Math.max(0, pctOfGap)),
        details: {
          pass: rep.passLabel,
          variant: row.name,
          view: rep.view,
          baseMs: round3(row.baseMs),
          candMs: finite(row.candMs) ? round3(row.candMs) : round3(row.baseMs - savedMs),
          savedPct: finite(row.savedPct) ? round2(row.savedPct) : (row.baseMs > 0 ? round2((savedMs / row.baseMs) * 100) : null),
          minSavedMs: finite(row.minSavedMs) ? round3(row.minSavedMs) : null,
          maxSavedMs: finite(row.maxSavedMs) ? round3(row.maxSavedMs) : null,
          bitExact: row.bitExact ?? null,
          differingPixels: row.differingPixels ?? null,
          totalPixels: row.totalPixels ?? null,
          controlNoiseMs: rep.controlNoiseMs,
          inconclusive: unreliable,
          pctOf82Gap: gapTo82Ms !== null && gapTo82Ms > 0 ? round1((savedMs / Math.max(gapTo82Ms, GPU_MIN_GAP_DENOM_MS)) * 100) : null,
          pctOf165Gap: gapTo165Ms !== null && gapTo165Ms > 0 ? round1((savedMs / Math.max(gapTo165Ms, GPU_MIN_GAP_DENOM_MS)) * 100) : null,
        },
      })
    }
  }

  return {
    opportunities,
    skippedOrLowValue,
    diagnosticGaps,
    warnings,
    gapSummary: {
      currentMs: currentGpuMs,
      measuredPassesMs,
      isPartialPasses,
      source: hasFullFrameGpu ? 'autopsy-gpu' : 'frame-lab-passes',
      gpu82Ms: targets.gpu82Ms,
      gapTo82Ms,
      gpu165Ms: targets.gpu165Ms,
      gapTo165Ms,
      activeTarget: activeTargetName,
      activeTargetMs,
      status,
    },
  }
}

/** Flattens any `shader-isa.mjs --json` output shape into a uniform array of shader entries. */
function flattenIsaReports(isa) {
  const out = []
  const visit = (node, passHint = null, captureHint = null) => {
    if (Array.isArray(node)) {
      if (!node.length) throw new Error('isa array cannot be empty')
      for (const item of node) visit(item, passHint, captureHint)
      return
    }
    if (!isPlainObject(node)) {
      throw new Error(`isa input must be a shader-isa JSON object or array, got ${node === null ? 'null' : typeof node}`)
    }
    // A `--from-frame` report names its capture once, beside its pipelines.
    const capture = typeof node.frame?.file === 'string' && node.frame.file ? node.frame.file : captureHint
    if (node.pass === 'all' && isPlainObject(node.passes)) {
      for (const [passName, sub] of Object.entries(node.passes)) {
        visit(sub, passName, capture)
      }
      return
    }
    if (Array.isArray(node.pipelines)) {
      const pName = node.pass ?? passHint ?? 'shader'
      for (const pipe of node.pipelines) visit(pipe, pName, capture)
      return
    }
    const exec = isPlainObject(node.primary)
      ? node.primary
      : (Array.isArray(node.executables) && isPlainObject(node.executables[0]) ? node.executables[0] : null)
    if (!exec) {
      throw new Error(`isa entry ${JSON.stringify(node.label ?? node.source ?? passHint ?? 'unknown')} is missing 'primary' / 'executables' (expected output of shader-isa.mjs --json)`)
    }
    out.push({
      pass: node.pass ?? passHint ?? (typeof node.source === 'string' && node.source.includes('/') ? node.source.split('/')[0] : 'shader'),
      label: node.label ?? node.source ?? `${passHint ?? 'shader'}:${node.entryPoint ?? exec.name ?? 'main'}`,
      role: node.role ?? null,
      source: node.source ?? node.label ?? 'unknown',
      stage: node.stage ?? exec.stages ?? 'unknown',
      entryPoint: node.entryPoint ?? exec.name ?? 'unknown',
      device: node.device ?? 'unknown',
      driver: node.driver ?? 'unknown',
      capture,
      exec,
    })
  }
  visit(isa)
  return out
}

function marchVisPassLabel(entry) {
  const label = String(entry.label ?? '')
  if (label.endsWith(':panes')) return 'march-vis-panes'
  switch (entry.entryPoint) {
    case 'cs_vis_coarse': return 'march-vis-coarse'
    case 'cs_vis_edges': return 'march-vis-edges'
    case 'cs_vis_flat': return 'march-vis-flat'
    case 'cs_vis_near': return 'march-vis-near'
    case 'cs_vis_walls': return 'march-vis-walls'
    default: return 'march-vis'
  }
}

/** One argument of a command to paste into a POSIX shell. */
function shellArg(value) {
  const text = String(value)
  return /^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`
}

function isaNextCommand(entry) {
  if (entry.pass === 'marchVis') {
    return framePassNextCommand(marchVisPassLabel(entry))
  }
  if (entry.pass === 'marchShade') {
    return framePassNextCommand(entry.pass)
  }
  // `frame` is not an engine pass: its pipelines come from a saved capture, which has the constants they ran with.
  if (entry.pass === 'frame' && entry.capture) {
    // Without a stage, shader-isa inspects a render pipeline's fragment stage alone.
    const stage = ['compute', 'fragment', 'vertex'].includes(entry.stage) ? ` --stage ${entry.stage}` : ''
    return `node engine/perf/cli.mjs isa --from-frame ${shellArg(entry.capture)} --pipeline ${shellArg(entry.label)}${stage} --json`
  }
  // shader-isa names a report of an engine pass `<pass>/<pipeline label>`; a report of a file has its path there.
  if (ENGINE_PASSES.includes(entry.pass) && entry.source === `${entry.pass}/${entry.label}`) {
    return `node engine/perf/cli.mjs isa --pass ${entry.pass} --pipeline ${shellArg(entry.label)} --json`
  }
  return `node engine/perf/cli.mjs isa --pass all --json`
}

function extractIsa({ isa, thresholds }) {
  const entries = flattenIsaReports(isa)
  const livePasses = new Set(entries.filter((e) => e.role === 'live').map((e) => e.pass))
  const opportunities = []
  const skippedOrLowValue = []
  let device = 'unknown'
  let driver = 'unknown'
  let spillingCount = 0
  let localMemoryCount = 0
  let lowOccupancyCount = 0

  for (const entry of entries) {
    if (entry.device && entry.device !== 'unknown') {
      device = entry.device
      driver = entry.driver
    }
    const e = entry.exec
    const registers = finite(e.registers) ? e.registers : (finite(e.vgprs) ? e.vgprs : null)
    const localMemoryBytes = finite(e.localMemoryBytes) ? e.localMemoryBytes : 0
    const spillCount = finite(e.spillCount) ? e.spillCount : 0
    const occPct = finite(e.occupancyPct) ? e.occupancyPct : (finite(e.estimatedOccupancyPct) ? e.estimatedOccupancyPct : null)
    const instructionCount = finite(e.instructionCount) ? e.instructionCount : null
    const binarySizeBytes = finite(e.binarySizeBytes) ? e.binarySizeBytes : null

    const isFallback = entry.role === 'fallback' || (entry.pass === 'marchVis' && entry.entryPoint === 'cs_vis' && entry.role !== 'live' && livePasses.has('marchVis'))
    if (isFallback && livePasses.has(entry.pass)) {
      skippedOrLowValue.push({
        id: `isa:${entry.label}`,
        domain: 'gpu-isa',
        target: entry.label,
        value: registers ?? 0,
        unit: 'regs',
        role: 'fallback',
        reason: `fallback entry (${registers ?? 'n/a'} regs, ${localMemoryBytes} B lmem, ${occPct !== null ? `<=${occPct}% occ` : 'occ n/a'}) — superseded by live ${entry.pass} entries`,
      })
      continue
    }

    const lowOcc = occPct !== null && occPct <= thresholds.isaMaxOccupancyPct
    const highRegs = registers !== null && registers >= thresholds.isaMinRegisters
    const hasSpills = spillCount > 0
    const usesLocalMemory = localMemoryBytes > 0

    if (lowOcc) lowOccupancyCount++
    if (hasSpills) spillingCount++
    if (usesLocalMemory) localMemoryCount++

    if (!lowOcc && !highRegs && !hasSpills && !usesLocalMemory) {
      skippedOrLowValue.push({
        id: `isa:${entry.label}`,
        domain: 'gpu-isa',
        target: entry.label,
        value: registers ?? 0,
        unit: 'regs',
        ...(entry.role ? { role: entry.role } : {}),
        reason: `healthy shader ISA (${registers ?? 'n/a'} regs, ${localMemoryBytes} B lmem, ${occPct !== null ? `<=${occPct}% occ` : 'occ n/a'})`,
      })
      continue
    }

    const occDeficitPct = occPct !== null ? round1(Math.max(0, thresholds.isaTargetOccupancyPct - occPct)) : 0
    const regExcess = registers !== null ? Math.max(0, registers - thresholds.isaMinRegisters) : 0
    const lmemScore = (usesLocalMemory ? Math.min(35, 15 + Math.log2(1 + localMemoryBytes) * 2.5) : 0) +
      (hasSpills ? Math.min(35, 15 + spillCount * 2) : 0)
    const normalizedImpact = Math.min(
      100,
      round1(occDeficitPct * 2 + Math.min(35, lmemScore) + Math.min(15, regExcess * 0.25)),
    )

    // Choose the clearest ceiling metric without fabricating milliseconds from static ISA.
    let ceilingValue
    let unit
    if ((hasSpills || usesLocalMemory) && !lowOcc) {
      ceilingValue = hasSpills ? spillCount : localMemoryBytes
      unit = hasSpills ? 'spills' : 'B lmem'
    } else if (occDeficitPct > 0) {
      ceilingValue = occDeficitPct
      unit = 'occ% to 50%'
    } else {
      ceilingValue = registers
      unit = 'regs'
    }

    const reasons = []
    if (registers !== null) reasons.push(`${registers} regs`)
    if (usesLocalMemory) reasons.push(`${localMemoryBytes} B localMem`)
    if (hasSpills) reasons.push(`${spillCount} spills`)
    if (occPct !== null) reasons.push(`<=${occPct}% est occ`)
    if (instructionCount !== null) reasons.push(`~${Math.round(instructionCount)} instr`)

    const lmemNote = usesLocalMemory && !hasSpills
      ? ' (localMem includes indexed private arrays as well as possible spills)'
      : ''
    const rolePrefix = entry.role === 'fallback' ? '[fallback] ' : ''
    const caveat =
      `${rolePrefix}static Vulkan ISA (${reasons.join(', ')})${lmemNote} — register-only upper bound; verify actual ms savings with frame-lab before shipping`

    opportunities.push({
      id: `isa:${entry.label}`,
      domain: 'gpu-isa',
      target: entry.label,
      ...(entry.role ? { role: entry.role } : {}),
      ceilingValue,
      unit,
      pctOfGap: null,
      targetGap: 'isa-occupancy-lmem',
      gapBasis: 'static-isa',
      confidence: 'isa-static',
      caveat,
      nextCommand: isaNextCommand(entry),
      _gapActive: true,
      _normalizedImpact: normalizedImpact,
      details: {
        pass: entry.pass,
        label: entry.label,
        role: entry.role,
        stage: entry.stage,
        entryPoint: entry.entryPoint,
        device: entry.device,
        driver: entry.driver,
        registers,
        localMemoryBytes,
        spillCount: e.spillCount ?? null,
        occupancyPct: e.occupancyPct ?? null,
        estimatedOccupancyPct: e.estimatedOccupancyPct ?? null,
        occupancyDeficitTo50Pct: occDeficitPct,
        instructionCount,
        instructionCountSource: e.instructionCountSource ?? null,
        binarySizeBytes,
        sharedMemoryBytes: e.sharedMemoryBytes ?? null,
        flags: { lowOccupancy: lowOcc, highRegisters: highRegs, spills: hasSpills, usesLocalMemory },
      },
    })
  }

  const status = spillingCount > 0
    ? 'spilling'
    : localMemoryCount > 0
      ? 'uses-local-memory'
      : lowOccupancyCount > 0
        ? 'low-occupancy'
        : opportunities.length > 0
          ? 'high-registers'
          : 'healthy'

  return {
    opportunities,
    skippedOrLowValue,
    gapSummary: {
      device,
      driver,
      inspectedCount: entries.length,
      flaggedCount: opportunities.length,
      spillingCount,
      localMemoryCount,
      lowOccupancyCount,
      status,
    },
  }
}

function classifyAutopsyRow(row, stampPhase, fallbackClass) {
  if (row.kind === 'gc') return 'gc-stall'
  const candidates = [
    ['cpu-prev-carryover', row.prevFrameDeltaMs ?? 0],
    ['off-tick-async', row.betweenDeltaMs ?? 0],
    ['cpu-on-frame', (stampPhase ?? 0) * (row.onsetDeltaMs ?? 0)],
  ].sort((a, b) => b[1] - a[1])
  if (candidates[0][1] > 0) return candidates[0][0]
  return fallbackClass
}

function buildAutopsyNextCommand(autopsy) {
  const traceHint = autopsy.files?.frames
    ? autopsy.files.frames.replace(/\/frames\.json$/, '')
    : '<traceDir>'
  const parts = [`node engine/perf/cli.mjs autopsy ${traceHint}`]
  if (autopsy.files?.capture && autopsy.files.capture !== autopsy.files.frames) {
    parts.push(`--capture ${autopsy.files.capture}`)
  }
  if (autopsy.symbols?.file) {
    parts.push(`--symbols ${autopsy.symbols.file}`)
  }
  parts.push('--top 15 --json')
  return parts.join(' ')
}

function extractAutopsy({ autopsy, targets, thresholds }) {
  if (!isPlainObject(autopsy) || !isPlainObject(autopsy.diagnosis) || !isPlainObject(autopsy.frames)) {
    throw new Error(`autopsy input must be an autopsy.mjs --json report with 'diagnosis' and 'frames'`)
  }
  const opportunities = []
  const gpuLevelOpportunities = []
  const skippedOrLowValue = []
  const diagnosticGaps = []
  const warnings = Array.isArray(autopsy.warnings) ? autopsy.warnings.map((w) => `autopsy: ${w}`) : []

  const diag = autopsy.diagnosis
  const diagClass = diag.primary ?? diag.class ?? 'unattributed'
  const stampPhase = finite(autopsy.clock?.stampPhase) ? autopsy.clock.stampPhase : 0
  const onsets = Array.isArray(autopsy.onsets) ? autopsy.onsets : []
  const meanOnsetGapMs = onsets.length
    ? round2(onsets.reduce((a, o) => a + (Number(o.gapMs) || 0), 0) / onsets.length)
    : 0
  const worstOnsetGapMs = onsets.length
    ? round2(Math.max(...onsets.map((o) => Number(o.gapMs) || 0)))
    : 0
  const lateCount = Number(autopsy.frames.late) || 0
  const hasMisses = lateCount > 0 && diagClass !== 'no-misses'
  const gapTo60Ms = hasMisses
    ? round2(Math.max(0, (meanOnsetGapMs || autopsy.options?.thresholdMs || targets.frame60Ms) - targets.frame60Ms))
    : 0
  const denomMs = gapTo60Ms > 0 ? Math.max(gapTo60Ms, FRAME_MIN_GAP_DENOM_MS) : targets.frame60Ms
  const gapBasis = gapTo60Ms > 0 ? 'target-gap' : 'budget-share'

  const nextCommand = buildAutopsyNextCommand(autopsy)

  const culpritMeta = new Map((diag.culprits ?? []).map((c) => [`${c.name}\u0000${c.fileLine ?? ''}`, c]))
  const byOwner = Array.isArray(autopsy.byOwner) ? autopsy.byOwner : []
  const byCaller = Array.isArray(autopsy.byCaller) ? autopsy.byCaller : []
  const bySelf = Array.isArray(autopsy.bySelf) ? autopsy.bySelf : []
  const seenNames = new Set()
  const seenGapTargets = new Set()

  const addRow = (row, tableName, extraCaveat = null) => {
    const score = finite(row.combinedCausalScore) ? round3(row.combinedCausalScore) : 0
    const missClass = classifyAutopsyRow(row, stampPhase, diagClass)
    const label = row.fileLine ? `${row.name} (${row.fileLine})` : row.name

    // Route unsampled `(no sample)` and browser `(program)` outside the directly fixable frontier.
    if (row.kind === 'unknown' || row.kind === 'browser') {
      const gapKey = `${row.kind}:${row.name}`
      if (score >= thresholds.autopsyMinCausalMs && !seenGapTargets.has(gapKey)) {
        seenGapTargets.add(gapKey)
        diagnosticGaps.push({
          domain: 'cpu-autopsy',
          target: label,
          kind: row.kind === 'unknown' ? 'unattributed-cpu' : 'browser-overhead',
          value: score,
          unit: 'ms',
          pctOfGap: round1((score / denomMs) * 100),
          summary: row.kind === 'unknown'
            ? `+${score} ms of late-frame onset time was unsampled (${row.name}) — profiler itself was stalled; excluded from fixable JS/Wasm frontier`
            : `+${score} ms in browser/driver overhead (${label}) — not a directly fixable JS/Wasm function; inspect GPU queue/compositor submissions`,
          nextCommand,
        })
      }
      return false
    }

    if (score < thresholds.autopsyMinCausalMs) {
      skippedOrLowValue.push({
        id: `autopsy:${tableName}:${row.name}`,
        domain: 'cpu-autopsy',
        target: label,
        value: score,
        unit: 'ms',
        reason: `below causal onset floor (${score} ms < ${thresholds.autopsyMinCausalMs} ms, mean ${round2(row.meanMs ?? 0)} ms)`,
      })
      return true
    }

    const pctOfGap = round1((score / denomMs) * 100)
    const meta = culpritMeta.get(`${row.name}\u0000${row.fileLine ?? ''}`)
    const hotspotText = meta?.hotspot ? `; hotspot in ${meta.hotspot.name} (+${meta.hotspot.combinedCausalScore} ms)` : ''
    const deltaParts = []
    if (finite(row.prevFrameDeltaMs) && row.prevFrameDeltaMs >= 0.5) deltaParts.push(`prev +${round2(row.prevFrameDeltaMs)} ms`)
    if (finite(row.betweenDeltaMs) && row.betweenDeltaMs >= 0.5) deltaParts.push(`between +${round2(row.betweenDeltaMs)} ms`)
    if (finite(row.onsetDeltaMs) && row.onsetDeltaMs >= 0.5) deltaParts.push(`onset +${round2(row.onsetDeltaMs)} ms`)
    const caveat = [
      `missClass=${missClass} (${deltaParts.join(', ') || `causal +${score} ms`}${hotspotText})`,
      ...(extraCaveat ? [extraCaveat] : []),
    ].join('; ')

    opportunities.push({
      id: `autopsy:${tableName}:${row.name}`,
      domain: 'cpu-autopsy',
      target: label,
      ceilingValue: score,
      unit: 'ms',
      pctOfGap,
      targetGap: 'frame60Ms',
      gapBasis,
      confidence: 'causal-trace',
      missClass,
      caveat,
      nextCommand,
      _gapActive: hasMisses,
      _normalizedImpact: Math.min(100, Math.max(0, pctOfGap)),
      details: {
        table: tableName,
        name: row.name,
        fileLine: row.fileLine ?? '',
        kind: row.kind ?? 'unknown',
        missClass,
        diagnosisClass: diagClass,
        combinedCausalScore: score,
        onsetDeltaMs: row.onsetDeltaMs ?? 0,
        prevFrameDeltaMs: row.prevFrameDeltaMs ?? 0,
        betweenDeltaMs: row.betweenDeltaMs ?? 0,
        meanMs: row.meanMs ?? 0,
        p95Ms: row.p95Ms ?? 0,
        worstMs: row.worstMs ?? 0,
        spikeCount: row.spikeCount ?? 0,
        hotspot: meta?.hotspot ?? null,
      },
    })
    seenNames.add(row.name)
    return true
  }

  let ownerChecked = 0
  for (const row of byOwner) {
    const counted = addRow(row, 'byOwner')
    if (counted) ownerChecked++
    if (ownerChecked >= 5) break
  }
  // Promote top Wasm call-site entries from byCaller if they add distinct insight above floor.
  for (const row of byCaller.slice(0, 3)) {
    if (!seenNames.has(row.name) && (row.combinedCausalScore ?? 0) >= thresholds.autopsyMinCausalMs) {
      addRow(row, 'byCaller', 'wasm call-site attribution (may overlap with byOwner parent)')
    }
  }
  // If byOwner had nothing above threshold, inspect top bySelf entries.
  if (!opportunities.length) {
    let selfChecked = 0
    for (const row of bySelf) {
      if (seenNames.has(row.name)) continue
      const counted = addRow(row, 'bySelf')
      if (counted) selfChecked++
      if (selfChecked >= 3) break
    }
  }

  // Surface explicit gc-stall delta if GC caused misses but wasn't listed as a row.
  const gcDelta = diag.deltas?.['gc-stall'] ?? 0
  if (diagClass === 'gc-stall' && gcDelta >= thresholds.autopsyMinCausalMs && !opportunities.some((o) => o.missClass === 'gc-stall')) {
    const pctOfGap = round1((gcDelta / denomMs) * 100)
    opportunities.push({
      id: 'autopsy:gc-stall',
      domain: 'cpu-autopsy',
      target: '(garbage collector)',
      ceilingValue: round3(gcDelta),
      unit: 'ms',
      pctOfGap,
      targetGap: 'frame60Ms',
      gapBasis,
      confidence: 'causal-trace',
      missClass: 'gc-stall',
      caveat: `missClass=gc-stall (+${round2(gcDelta)} ms collector pause before late frames); trace allocation churn with mem-ledger`,
      nextCommand: 'node engine/perf/cli.mjs mem run --profile desktop --route clay --json',
      _gapActive: hasMisses,
      _normalizedImpact: Math.min(100, Math.max(0, pctOfGap)),
      details: { diagnosisClass: diagClass, missClass: 'gc-stall', gcDeltaMs: gcDelta },
    })
  }

  // Surface GPU passes from autopsy cleanly:
  // - Per-frame onsetDeltaMs !== null: causal trace against frame60Ms when >= floor
  // - Sampled level only (onsetDeltaMs === null / source === 'samples'): confidence 'gpu-level',
  //   compared against GPU 82/165 fps target (never CPU pacing gap), and missClass='gpu-bound'
  //   ONLY when diagnosis is actually 'gpu-bound'.
  if (autopsy.gpu && Array.isArray(autopsy.gpu.passes) && (diagClass === 'gpu-bound' || (autopsy.gpu.meanMs ?? 0) > targets.gpu82Ms)) {
    const gpuTotalMean = finite(autopsy.gpu.meanMs) ? autopsy.gpu.meanMs : 0
    const gpuGap82 = round3(Math.max(0, gpuTotalMean - targets.gpu82Ms))
    const gpuGap165 = round3(Math.max(0, gpuTotalMean - targets.gpu165Ms))
    const gpuActiveGap = gpuGap82 > 0 ? gpuGap82 : gpuGap165
    const gpuTargetName = gpuGap82 > 0 ? 'gpu82Ms' : 'gpu165Ms'
    const gpuDenomMs = gpuActiveGap > 0 ? Math.max(gpuActiveGap, GPU_MIN_GAP_DENOM_MS) : targets.gpu165Ms
    const gpuGapBasis = gpuActiveGap > 0 ? 'target-gap' : 'budget-share'

    const sortedPasses = [...autopsy.gpu.passes]
      .filter((p) => finite(p.onsetDeltaMs) ? p.onsetDeltaMs >= thresholds.autopsyMinCausalMs : (p.meanMs ?? 0) >= 1.0)
      .sort((a, b) => (b.onsetDeltaMs ?? b.meanMs ?? 0) - (a.onsetDeltaMs ?? a.meanMs ?? 0))

    for (const pass of sortedPasses.slice(0, 3)) {
      const hasCausalOnset = finite(pass.onsetDeltaMs) && pass.onsetDeltaMs >= thresholds.autopsyMinCausalMs
      const passNextCmd = framePassNextCommand(pass.name)
      const missClass = diagClass === 'gpu-bound' ? 'gpu-bound' : null

      if (hasCausalOnset) {
        const val = round3(pass.onsetDeltaMs)
        const pctOfGap = round1((val / denomMs) * 100)
        opportunities.push({
          id: `autopsy:gpu:${pass.name}`,
          domain: 'cpu-autopsy',
          target: `gpu:${pass.name}`,
          ceilingValue: val,
          unit: 'ms',
          pctOfGap,
          targetGap: 'frame60Ms',
          gapBasis,
          confidence: 'causal-trace',
          missClass: missClass ?? 'gpu-bound',
          caveat: `missClass=${missClass ?? 'gpu-bound'} (pass onset +${pass.onsetDeltaMs} ms, mean ${pass.meanMs} ms, worst ${pass.worstMs} ms); verify true pass cost with frame-lab ablation`,
          nextCommand: passNextCmd,
          _gapActive: hasMisses || gpuTotalMean > targets.gpu82Ms,
          _normalizedImpact: Math.min(100, Math.max(0, pctOfGap)),
          details: {
            pass: pass.name,
            gpuSource: autopsy.gpu.source ?? 'frames',
            meanMs: pass.meanMs,
            worstMs: pass.worstMs,
            onsetDeltaMs: pass.onsetDeltaMs,
            missClass: missClass ?? 'gpu-bound',
          },
        })
      } else {
        const val = round3(pass.meanMs)
        const pctOfGap = round1((val / gpuDenomMs) * 100)
        const opp = {
          id: `autopsy:gpu-level:${pass.name}`,
          domain: 'gpu-level',
          target: `gpu:${pass.name}`,
          ceilingValue: val,
          unit: 'ms',
          pctOfGap,
          targetGap: gpuTargetName,
          gapBasis: gpuGapBasis,
          confidence: 'gpu-level',
          missClass,
          caveat: `sampled GPU pass level (${autopsy.gpu.readings ?? 0} readings, not tied to late-frame onsets; mean ${pass.meanMs} ms, worst ${pass.worstMs} ms; frame diagnosis=${diagClass}); verify true pass cost with frame-lab`,
          nextCommand: passNextCmd,
          _gapActive: gpuActiveGap > 0,
          _normalizedImpact: Math.min(100, Math.max(0, pctOfGap)),
          details: {
            pass: pass.name,
            gpuSource: autopsy.gpu.source ?? 'samples',
            meanMs: pass.meanMs,
            worstMs: pass.worstMs,
            onsetDeltaMs: null,
            diagnosisClass: diagClass,
            missClass,
          },
        }
        gpuLevelOpportunities.push(opp)
      }
    }
  }

  if (diagClass === 'unattributed' && hasMisses) {
    diagnosticGaps.push({
      domain: 'cpu-autopsy',
      target: 'unattributed-frame-misses',
      kind: 'unattributed-misses',
      value: lateCount,
      unit: 'late frames',
      summary: diag.summary ?? `${lateCount} late frames without a >=1 ms JS/Wasm CPU onset delta (idle delta ${diag.idleDeltaMs ?? 0} ms)`,
      nextCommand,
    })
  }

  return {
    opportunities,
    gpuLevelOpportunities,
    skippedOrLowValue,
    diagnosticGaps,
    warnings,
    gpuMeanMs: finite(autopsy.gpu?.meanMs) ? autopsy.gpu.meanMs : null,
    gapSummary: {
      frameCount: Number(autopsy.frames.count) || 0,
      lateFrames: lateCount,
      onsets: Number(autopsy.frames.onsets) || 0,
      compared: Number(autopsy.frames.compared) || 0,
      meanOnsetGapMs,
      worstOnsetGapMs,
      frame60Ms: targets.frame60Ms,
      gapTo60Ms,
      diagnosisClass: diagClass,
      classCounts: diag.classCounts ?? {},
      status: !hasMisses ? 'zero-gap' : diagClass,
    },
  }
}

function extractMemLedger({ memLedger, targets, thresholds }) {
  const report = isPlainObject(memLedger) && isPlainObject(memLedger.analysis) ? memLedger.analysis : memLedger
  if (!isPlainObject(report) || !isPlainObject(report.peak) || !finite(report.peak.totalMiB)) {
    throw new Error(`memLedger input must be a mem-ledger analysis JSON with 'peak.totalMiB' (expected output of mem-ledger.mjs analyze --json or run --json)`)
  }
  const opportunities = []
  const skippedOrLowValue = []
  const diagnosticGaps = []
  const warnings = []

  const profile = typeof report.meta?.profile === 'string' ? report.meta.profile : 'phone'
  const isDesktopProfile = profile === 'desktop'

  const peakMiB = round2(report.peak.totalMiB)
  const troughMiB = finite(report.trough?.totalMiB) ? round2(report.trough.totalMiB) : peakMiB
  const dropMiB = finite(report.dropMiB) ? round2(report.dropMiB) : round2(Math.max(0, peakMiB - troughMiB))
  const unattributedDropMiB = finite(report.unattributedDropMiB) ? round2(report.unattributedDropMiB) : 0

  let gapToCampaignMiB = null
  let gapToBudgetMiB = null
  let activeGapMiB = 0
  let activeTargetName = null
  let gapBasis
  let denomMiB
  let status

  if (isDesktopProfile) {
    warnings.push(
      `mem-ledger: desktop profile capture (peak ${peakMiB} MiB) — not judged against phone ${targets.phoneCampaignMiB}/${targets.phoneBudgetMiB} MiB limits`,
    )
    gapBasis = 'peak-share'
    denomMiB = Math.max(peakMiB, MEM_MIN_GAP_DENOM_MIB)
    status = 'desktop-profile'
  } else {
    gapToCampaignMiB = round2(Math.max(0, peakMiB - targets.phoneCampaignMiB))
    gapToBudgetMiB = round2(Math.max(0, peakMiB - targets.phoneBudgetMiB))
    activeGapMiB = gapToCampaignMiB > 0 ? gapToCampaignMiB : gapToBudgetMiB
    activeTargetName = gapToCampaignMiB > 0 ? 'phoneCampaignMiB' : 'phoneBudgetMiB'
    gapBasis = activeGapMiB > 0 ? 'target-gap' : 'budget-share'
    denomMiB = activeGapMiB > 0 ? Math.max(activeGapMiB, MEM_MIN_GAP_DENOM_MIB) : targets.phoneBudgetMiB
    status = gapToCampaignMiB > 0 ? 'over-campaign-1640' : gapToBudgetMiB > 0 ? 'over-budget-1200' : 'within-budget'
  }

  const profileFlag = isDesktopProfile ? 'desktop' : 'phone'
  const routeFlag = report.meta?.route && report.meta.route !== 'default' ? ` --route ${report.meta.route}` : (isDesktopProfile ? '' : ' --route tower')

  if (report.budget?.incompleteTotals) {
    warnings.push('mem-ledger: worker CDP coverage was incomplete on one or more samples; peak totals may undercount worker memory')
    diagnosticGaps.push({
      domain: 'memory',
      target: 'incomplete-worker-cdp',
      kind: 'incomplete-coverage',
      summary: 'Worker CDP coverage was incomplete on at least one sample',
      nextCommand: `node engine/perf/cli.mjs mem run --profile ${profileFlag}${routeFlag} --json`,
    })
  }

  let sawUnattributedRow = false
  for (const row of report.transientAttribution ?? []) {
    if (!isPlainObject(row) || typeof row.tag !== 'string') continue
    const tMiB = round2(Number(row.transientMiB) || 0)
    if (row.tag === 'unattributed' || row.category === 'unattributed') {
      sawUnattributedRow = true
      if (Math.abs(tMiB) >= 0.05) {
        diagnosticGaps.push({
          domain: 'memory',
          target: 'unattributed-transient-drop',
          kind: 'unattributed-memory',
          value: tMiB,
          unit: 'MiB',
          pctOfGap: round1((Math.abs(tMiB) / denomMiB) * 100),
          summary: `${tMiB} MiB of the ${dropMiB} MiB peak-vs-trough drop is unattributed by JS/WebGPU tags (likely sub-threshold allocs, V8 heap, or worker native buffers) — excluded from direct code fixes`,
          nextCommand: `node engine/perf/cli.mjs mem run --profile ${profileFlag}${routeFlag} --threshold 16384 --json`,
        })
      }
      continue
    }
    if (tMiB < thresholds.memMinTransientMiB) {
      skippedOrLowValue.push({
        id: `mem:transient:${row.tag}`,
        domain: 'memory-transient',
        target: `${row.tag} (${row.category ?? 'unknown'})`,
        value: tMiB,
        unit: 'MiB',
        reason: `below transient drop floor (${tMiB} MiB < ${thresholds.memMinTransientMiB} MiB)`,
      })
      continue
    }
    const pctOfGap = round1((tMiB / denomMiB) * 100)
    const desktopSuffix = isDesktopProfile ? '; desktop profile (phone limits N/A)' : ''
    opportunities.push({
      id: `mem:transient:${row.tag}`,
      domain: 'memory-transient',
      target: `${row.tag} (${row.category ?? 'unknown'})`,
      ceilingValue: tMiB,
      unit: 'MiB',
      pctOfGap,
      targetGap: activeTargetName ?? 'desktop-peak',
      gapBasis,
      confidence: 'retention-delta',
      caveat: `transient peak-vs-trough drop (peak ${round2(row.peakMiB ?? tMiB)} -> trough ${round2(row.troughMiB ?? 0)} MiB, held ${round1(row.retentionDurationS ?? 0)}s); releasing earlier lowers high-water mark${desktopSuffix}`,
      nextCommand: `node engine/perf/cli.mjs mem run --profile ${profileFlag}${routeFlag} --json`,
      _gapActive: !isDesktopProfile && activeGapMiB > 0,
      _normalizedImpact: Math.min(100, Math.max(0, pctOfGap)),
      details: {
        profile,
        tag: row.tag,
        category: row.category ?? 'unknown',
        peakMiB: round2(row.peakMiB ?? 0),
        troughMiB: round2(row.troughMiB ?? 0),
        transientMiB: tMiB,
        retentionDurationS: round2(row.retentionDurationS ?? 0),
        cumulativeAllocMiB: round2(row.cumulativeAllocMiB ?? 0),
      },
    })
  }

  if (!sawUnattributedRow && Math.abs(unattributedDropMiB) >= thresholds.memMinTransientMiB) {
    diagnosticGaps.push({
      domain: 'memory',
      target: 'unattributed-transient-drop',
      kind: 'unattributed-memory',
      value: unattributedDropMiB,
      unit: 'MiB',
      pctOfGap: round1((Math.abs(unattributedDropMiB) / denomMiB) * 100),
      summary: `${unattributedDropMiB} MiB of the ${dropMiB} MiB peak-vs-trough drop is unattributed — excluded from direct code fixes`,
      nextCommand: `node engine/perf/cli.mjs mem run --profile ${profileFlag}${routeFlag} --threshold 16384 --json`,
    })
  }

  for (const row of report.steadyStateLeaks ?? []) {
    if (!isPlainObject(row) || typeof row.tag !== 'string') continue
    const slope = round2(Number(row.slopeMiBPerMin) || 0)
    const isMonotonic = row.monotonic === true || row.growthKind === 'monotonic'
    if (!isMonotonic) {
      skippedOrLowValue.push({
        id: `mem:leak:${row.tag}`,
        domain: 'memory-leak',
        target: `${row.tag} (${row.category ?? 'unknown'})`,
        value: slope,
        unit: 'MiB/min',
        reason: `non-monotonic growth (${row.growthKind ?? 'noisy'}, R²=${row.r2 ?? 0})`,
      })
      continue
    }
    if (slope < thresholds.memMinLeakSlopeMiBPerMin) {
      skippedOrLowValue.push({
        id: `mem:leak:${row.tag}`,
        domain: 'memory-leak',
        target: `${row.tag} (${row.category ?? 'unknown'})`,
        value: slope,
        unit: 'MiB/min',
        reason: `below leak slope floor (${slope} < ${thresholds.memMinLeakSlopeMiBPerMin} MiB/min)`,
      })
      continue
    }
    const projected10mMiB = round2(slope * 10)
    const pctOfGap = round1((projected10mMiB / denomMiB) * 100)
    opportunities.push({
      id: `mem:leak:${row.tag}`,
      domain: 'memory-leak',
      target: `${row.tag} (${row.category ?? 'unknown'})`,
      ceilingValue: slope,
      unit: 'MiB/min',
      pctOfGap,
      targetGap: activeTargetName ?? 'desktop-peak',
      gapBasis: isDesktopProfile ? '10min-leak-vs-peak' : (activeGapMiB > 0 ? '10min-leak-vs-gap' : '10min-leak-vs-budget'),
      confidence: 'retention-delta',
      caveat: `monotonic steady-state leak in '${row.phase ?? 'active'}' phase (R²=${row.r2 ?? 0}, +${round2(row.deltaMiB ?? 0)} MiB observed; ~${projected10mMiB} MiB over 10 min)`,
      nextCommand: `node engine/perf/cli.mjs mem run --profile ${profileFlag}${routeFlag} --seconds 45 --recovery 30 --json`,
      _gapActive: true, // A monotonic leak will eventually exhaust any budget
      _normalizedImpact: Math.min(100, Math.max(25, pctOfGap)),
      details: {
        profile,
        tag: row.tag,
        category: row.category ?? 'unknown',
        phase: row.phase ?? 'active',
        startMiB: row.startMiB ?? 0,
        endMiB: row.endMiB ?? 0,
        deltaMiB: row.deltaMiB ?? 0,
        slopeMiBPerMin: slope,
        projected10mMiB,
        r2: row.r2 ?? 0,
        monotonic: true,
      },
    })
  }

  return {
    opportunities,
    skippedOrLowValue,
    diagnosticGaps,
    warnings,
    gapSummary: {
      profile,
      peakMiB,
      troughMiB,
      dropMiB,
      unattributedDropMiB,
      phoneCampaignMiB: isDesktopProfile ? null : targets.phoneCampaignMiB,
      gapToCampaignMiB,
      phoneBudgetMiB: isDesktopProfile ? null : targets.phoneBudgetMiB,
      gapToBudgetMiB,
      activeTarget: activeTargetName,
      status,
    },
  }
}

function isLoadPhaseExport(exportName, count) {
  return count <= 2 || LOAD_EXPORT_RE.test(exportName)
}

function extractTape({ tape, targets, thresholds }) {
  if (!isPlainObject(tape)) {
    throw new Error(`tape input must be a tape.mjs --json report object, got ${tape === null ? 'null' : typeof tape}`)
  }
  const side = isPlainObject(tape.wasm)
    ? tape.wasm
    : (isPlainObject(tape.cand) ? tape.cand : (isPlainObject(tape.base) ? tape.base : (isPlainObject(tape.perExport) ? tape : null)))
  if (!side || !isPlainObject(side.perExport)) {
    throw new Error(`tape input is missing 'wasm.perExport' (expected output of tape.mjs bench/verify --json)`)
  }

  const opportunities = []
  const skippedOrLowValue = []
  const warnings = []
  if (side.ok === false || (side.mismatches ?? 0) > 0) {
    if (side.warmupFailure) {
      const w = side.warmupFailure
      warnings.push(`tape: warmup failed at call #${w.index} ${w.name} (${w.field}: expected ${w.expected}, got ${w.actual})`)
    } else if (side.firstDivergence && !(side.mismatches > 0)) {
      const d = side.firstDivergence
      warnings.push(`tape: replay diverged at call #${d.index} ${d.name} (${d.field}: expected ${d.expected}, got ${d.actual})`)
    } else {
      const detail = side.firstDivergence
        ? ` (first divergence at call #${side.firstDivergence.index} ${side.firstDivergence.name}: ${side.firstDivergence.field})`
        : ''
      warnings.push(`tape: ${side.mismatches ?? 0} determinism mismatch(es) recorded during replay${detail}`)
    }
  }

  const overMs = side.overMs ?? {}
  const over833 = Number(overMs['8.33'] ?? overMs[8.33] ?? 0)
  const over1667 = Number(overMs['16.67'] ?? overMs[16.67] ?? 0)
  const over25 = Number(overMs['25'] ?? overMs[25] ?? 0)
  const overallP95 = finite(side.calls?.p95Ms) ? round3(side.calls.p95Ms) : 0
  const overallMax = finite(side.calls?.maxMs) ? round3(side.calls.maxMs) : 0
  const peakWasmMiB = finite(side.peakMiB) ? round2(side.peakMiB) : 0

  const exportEntries = Object.entries(side.perExport).filter(([, st]) => isPlainObject(st))
  const gameplayExports = exportEntries.filter(([name, st]) => !isLoadPhaseExport(name, Number(st.count) || 0))
  const worstGameplayMs = gameplayExports.length
    ? Math.max(...gameplayExports.map(([, st]) => Math.max(Number(st.p95Ms) || 0, Number(st.maxMs) || 0)))
    : (exportEntries.length ? Math.max(...exportEntries.map(([, st]) => Math.max(Number(st.p95Ms) || 0, Number(st.maxMs) || 0))) : overallMax)
  const gapToTickMs = round3(Math.max(0, worstGameplayMs - targets.workerTickMs))
  // Floor the overshoot denominator at workerTickMs so a tiny overshoot (e.g. 8.53 vs 8.33 ms)
  // never creates a denominator cliff.
  const overTickDenomMs = Math.max(gapToTickMs, targets.workerTickMs)

  for (const [exportName, st] of exportEntries) {
    const p95Ms = round3(Number(st.p95Ms) || 0)
    const maxMs = round3(Number(st.maxMs) || 0)
    const totalMs = round3(Number(st.totalMs) || 0)
    const count = Number(st.count) || 0
    const phase = isLoadPhaseExport(exportName, count) ? 'load' : 'gameplay'
    const spikeDominated = maxMs >= targets.workerTickMs && maxMs > p95Ms * 1.25
    const ceilingMs = spikeDominated ? maxMs : p95Ms

    if (ceilingMs < thresholds.tapeMinImpactMs && maxMs < targets.workerTickMs) {
      skippedOrLowValue.push({
        id: `tape:${exportName}`,
        domain: 'worker-tape',
        target: exportName,
        value: ceilingMs,
        unit: 'ms',
        reason: `below worker export floor (p95 ${p95Ms} ms, max ${maxMs} ms < ${thresholds.tapeMinImpactMs} ms)`,
      })
      continue
    }

    // Per-export gap check: only exports whose OWN p95/max exceeds workerTickMs (during gameplay)
    // are active tick-gap blockers; exports under the tick use budget-share against workerTickMs.
    const exportOverTick = maxMs > targets.workerTickMs || p95Ms > targets.workerTickMs
    const isActiveTickBlocker = phase === 'gameplay' && exportOverTick
    const denomMs = isActiveTickBlocker ? overTickDenomMs : targets.workerTickMs
    const gapBasis = phase === 'load'
      ? 'load-phase'
      : (isActiveTickBlocker ? 'target-gap' : 'budget-share')
    const pctOfGap = round1((ceilingMs / denomMs) * 100)

    const phasePrefix = phase === 'load'
      ? `one-time/load-phase export (${count} call${count === 1 ? '' : 's'}, separated from steady gameplay ticks)`
      : (spikeDominated ? `worker spike export` : `worker tail export`)
    const caveat = `${phasePrefix} (max ${maxMs} ms, p95 ${p95Ms} ms across ${count} calls, total ${totalMs} ms; tape peak ${peakWasmMiB} MiB)`

    opportunities.push({
      id: `tape:${exportName}`,
      domain: 'worker-tape',
      target: exportName,
      ceilingValue: ceilingMs,
      unit: 'ms',
      pctOfGap,
      targetGap: 'workerTickMs',
      gapBasis,
      confidence: 'tape-replay',
      phase,
      caveat,
      nextCommand: 'node engine/perf/cli.mjs tape bench <tape> --wasm engine/page/core.wasm --reps 3 --json',
      _gapActive: isActiveTickBlocker,
      _normalizedImpact: Math.min(100, Math.max(0, pctOfGap)),
      details: {
        exportName,
        phase,
        count,
        totalMs,
        meanMs: round3(Number(st.meanMs) || 0),
        p50Ms: round3(Number(st.p50Ms) || 0),
        p95Ms,
        p99Ms: round3(Number(st.p99Ms) || 0),
        maxMs,
        spikeDominated,
        exportOverTick,
        peakWasmMiB,
        over8_33Ms: over833,
        over16_67Ms: over1667,
        over25Ms: over25,
      },
    })
  }

  return {
    opportunities,
    skippedOrLowValue,
    warnings,
    gapSummary: {
      p95Ms: overallP95,
      maxMs: overallMax,
      peakWasmMiB,
      totalCpuMs: finite(side.totalCpuMs) ? round2(side.totalCpuMs) : 0,
      over8_33Ms: over833,
      over16_67Ms: over1667,
      over25Ms: over25,
      workerTickMs: targets.workerTickMs,
      gapToTickMs,
      status: over25 > 0 ? 'stalls-over-25ms' : over1667 > 0 ? 'over-16.67ms' : over833 > 0 || gapToTickMs > 0 ? 'over-8.33ms' : 'within-tick',
    },
  }
}

// ── Unified Pareto Fusion ────────────────────────────────────────────────────

function scoreAndStrip(opp) {
  const weight = CONFIDENCE_WEIGHTS[opp.confidence] ?? 0.7
  const urgency = opp._gapActive ? 1.0 : 0.55
  const rankScore = round2(opp._normalizedImpact * weight * urgency)
  const { _gapActive, _normalizedImpact, ...clean } = opp
  return { ...clean, gapActive: _gapActive, rankScore }
}

function sortOpportunities(list) {
  return [...list].sort(
    (a, b) =>
      (b.rankScore - a.rankScore) ||
      ((b.pctOfGap ?? -1) - (a.pctOfGap ?? -1)) ||
      (b.ceilingValue - a.ceilingValue) ||
      a.id.localeCompare(b.id),
  )
}

/**
 * Pure multi-domain counterfactual Pareto frontier synthesizer.
 * Accepts any non-empty subset of `{ isa, frameAblations, autopsy, memLedger, tape }` plus optional
 * `targets` and `thresholds` overrides.
 */
export function fuseCeilings(input) {
  if (!isPlainObject(input)) {
    throw new Error(`fuseCeilings expects an input object, got ${input === null ? 'null' : Array.isArray(input) ? 'array' : typeof input}`)
  }
  const targets = mergeTargets(input.targets)
  const thresholds = mergeThresholds(input.thresholds)

  const hasIsa = input.isa !== undefined && input.isa !== null
  const frameReports = input.frameAblations !== undefined && input.frameAblations !== null
    ? normalizeFrameReports(input.frameAblations)
    : []
  const hasFrame = frameReports.length > 0
  const hasAutopsy = input.autopsy !== undefined && input.autopsy !== null
  const hasMem = input.memLedger !== undefined && input.memLedger !== null
  const hasTape = input.tape !== undefined && input.tape !== null

  if (!hasIsa && !hasFrame && !hasAutopsy && !hasMem && !hasTape) {
    throw new Error(
      'fuseCeilings requires at least one domain input (isa, frameAblations, autopsy, memLedger, or tape).',
    )
  }

  const domainsAnalyzed = []
  const allOpps = []
  const skippedOrLowValue = []
  const diagnosticGaps = []
  const warnings = []
  const targetGaps = {}
  const leaderboards = {
    gpuAblation: [],
    gpuLevel: [],
    gpuIsa: [],
    cpuAutopsy: [],
    memory: [],
    workerTape: [],
  }

  let autopsyResult = null
  if (hasAutopsy) {
    domainsAnalyzed.push('cpu-autopsy')
    autopsyResult = extractAutopsy({ autopsy: input.autopsy, targets, thresholds })
    const scoredCpu = sortOpportunities(autopsyResult.opportunities.map(scoreAndStrip))
    const scoredGpuLevel = sortOpportunities(autopsyResult.gpuLevelOpportunities.map(scoreAndStrip))
    leaderboards.cpuAutopsy = scoredCpu
    leaderboards.gpuLevel = scoredGpuLevel
    allOpps.push(...scoredCpu, ...scoredGpuLevel)
    skippedOrLowValue.push(...autopsyResult.skippedOrLowValue)
    diagnosticGaps.push(...autopsyResult.diagnosticGaps)
    warnings.push(...autopsyResult.warnings)
    targetGaps.frame = autopsyResult.gapSummary
  }

  if (hasFrame) {
    domainsAnalyzed.push('gpu-ablation')
    const frameRes = extractFrameAblations({
      reports: frameReports,
      autopsyGpuMeanMs: autopsyResult?.gpuMeanMs ?? null,
      targets,
      thresholds,
    })
    const scored = sortOpportunities(frameRes.opportunities.map(scoreAndStrip))
    leaderboards.gpuAblation = scored
    allOpps.push(...scored)
    skippedOrLowValue.push(...frameRes.skippedOrLowValue)
    diagnosticGaps.push(...frameRes.diagnosticGaps)
    warnings.push(...frameRes.warnings)
    targetGaps.gpu = frameRes.gapSummary
  }

  if (hasIsa) {
    domainsAnalyzed.push('gpu-isa')
    const isaRes = extractIsa({ isa: input.isa, thresholds })
    const scored = sortOpportunities(isaRes.opportunities.map(scoreAndStrip))
    leaderboards.gpuIsa = scored
    allOpps.push(...scored)
    skippedOrLowValue.push(...isaRes.skippedOrLowValue)
    targetGaps.isa = isaRes.gapSummary
  }

  if (hasMem) {
    domainsAnalyzed.push('memory')
    const memRes = extractMemLedger({ memLedger: input.memLedger, targets, thresholds })
    const scored = sortOpportunities(memRes.opportunities.map(scoreAndStrip))
    leaderboards.memory = scored
    allOpps.push(...scored)
    skippedOrLowValue.push(...memRes.skippedOrLowValue)
    diagnosticGaps.push(...memRes.diagnosticGaps)
    warnings.push(...memRes.warnings)
    targetGaps.memory = memRes.gapSummary
  }

  if (hasTape) {
    domainsAnalyzed.push('worker-tape')
    const tapeRes = extractTape({ tape: input.tape, targets, thresholds })
    const scored = sortOpportunities(tapeRes.opportunities.map(scoreAndStrip))
    leaderboards.workerTape = scored
    allOpps.push(...scored)
    skippedOrLowValue.push(...tapeRes.skippedOrLowValue)
    warnings.push(...tapeRes.warnings)
    targetGaps.worker = tapeRes.gapSummary
  }

  const opportunities = sortOpportunities(allOpps).map((o, idx) => ({ rank: idx + 1, ...o }))

  return {
    schema: CEILINGS_SCHEMA,
    domainsAnalyzed,
    targets,
    thresholds,
    targetGaps,
    opportunities,
    leaderboards,
    skippedOrLowValue,
    diagnosticGaps,
    warnings,
  }
}

// ── Markdown formatting ──────────────────────────────────────────────────────

const esc = (s) => String(s ?? '').replaceAll('|', '\\|')
const fmtGapMs = (v) => (v === null ? 'n/a (partial)' : `+${v} ms`)

/** Formats a `fuseCeilings` report as concise, copy-pasteable GitHub-flavored Markdown. */
export function formatCeilings(report) {
  const lines = []
  const isaInfo = report.targetGaps?.isa
  const deviceSuffix = isaInfo?.device && isaInfo.device !== 'unknown'
    ? ` — ${isaInfo.device} (${isaInfo.driver})`
    : ''
  lines.push(`# Perf Lab Counterfactual Pareto Ceilings${deviceSuffix}`)
  lines.push('')
  lines.push(`Domains analyzed: \`${report.domainsAnalyzed.join('`, `')}\` | Ranked opportunities: **${report.opportunities.length}** | Skipped/low-value: **${report.skippedOrLowValue.length}**`)

  // Target gap table
  const gapRows = []
  const g = report.targetGaps ?? {}
  if (g.gpu) {
    gapRows.push([
      'GPU frame/pass',
      `${g.gpu.currentMs} ms (${g.gpu.source}${g.gpu.isPartialPasses ? ', lower bound' : ''})`,
      `${g.gpu.gpu82Ms} ms (82 fps) / ${g.gpu.gpu165Ms} ms (165 fps)`,
      `${fmtGapMs(g.gpu.gapTo82Ms)} / ${fmtGapMs(g.gpu.gapTo165Ms)}`,
      g.gpu.status,
    ])
  }
  if (g.isa) {
    gapRows.push([
      'GPU shader ISA',
      `${g.isa.flaggedCount}/${g.isa.inspectedCount} flagged (${g.isa.spillingCount} spilling, ${g.isa.localMemoryCount} local-mem, ${g.isa.lowOccupancyCount} <=25% occ)`,
      `<=128 regs, 0 B lmem, >=50% occ`,
      `${g.isa.flaggedCount} pass(es)`,
      g.isa.status,
    ])
  }
  if (g.frame) {
    gapRows.push([
      'CPU/frame pacing',
      `${g.frame.lateFrames}/${g.frame.frameCount} late (mean onset ${g.frame.meanOnsetGapMs} ms, worst ${g.frame.worstOnsetGapMs} ms)`,
      `${g.frame.frame60Ms} ms (60 fps)`,
      `+${g.frame.gapTo60Ms} ms`,
      g.frame.status,
    ])
  }
  if (g.memory) {
    const isDesktop = g.memory.profile === 'desktop'
    gapRows.push([
      'Memory peak',
      `${g.memory.peakMiB} MiB (trough ${g.memory.troughMiB} MiB, drop ${g.memory.dropMiB} MiB)`,
      isDesktop ? 'desktop (phone limits N/A)' : `${g.memory.phoneCampaignMiB} MiB / ${g.memory.phoneBudgetMiB} MiB`,
      isDesktop ? 'n/a (desktop)' : `+${g.memory.gapToCampaignMiB} / +${g.memory.gapToBudgetMiB} MiB`,
      g.memory.status,
    ])
  }
  if (g.worker) {
    gapRows.push([
      'Worker Wasm tape',
      `p95 ${g.worker.p95Ms} ms, max ${g.worker.maxMs} ms (${g.worker.over8_33Ms} >8.33ms, peak ${g.worker.peakWasmMiB} MiB)`,
      `${g.worker.workerTickMs} ms (120 Hz tick)`,
      `+${g.worker.gapToTickMs} ms`,
      g.worker.status,
    ])
  }

  if (gapRows.length) {
    lines.push('')
    lines.push('## Target Gap Accounting')
    lines.push('')
    lines.push('| Domain | Current | Target | Gap | Status |')
    lines.push('| --- | --- | --- | --- | --- |')
    for (const r of gapRows) {
      lines.push(`| ${r.map(esc).join(' | ')} |`)
    }
  }

  lines.push('')
  lines.push('## Unified Pareto Frontier')
  lines.push('')
  if (!report.opportunities.length) {
    lines.push('_No high-leverage ceiling opportunities above thresholds._')
  } else {
    lines.push('| # | Domain | Target | Ceiling | % of Gap | Confidence | Caveat | Next Command |')
    lines.push('| ---: | --- | --- | ---: | ---: | --- | --- | --- |')
    for (const o of report.opportunities) {
      const gapCell = o.pctOfGap === null ? 'n/a (static)' : `${o.pctOfGap.toFixed(1)}%`
      lines.push(
        `| ${o.rank} | ${esc(o.domain)} | ${esc(o.target)} | ${o.ceilingValue} ${esc(o.unit)} | ${gapCell} | ${esc(o.confidence)} | ${esc(o.caveat)} | \`${esc(o.nextCommand)}\` |`,
      )
    }
  }

  if (report.diagnosticGaps?.length) {
    lines.push('')
    lines.push('## Diagnostic Gaps (Excluded from Direct Code Fixes)')
    lines.push('')
    for (const d of report.diagnosticGaps) {
      const valText = d.value !== undefined ? ` (${d.value} ${d.unit ?? ''})` : ''
      lines.push(`- **${d.domain} / ${d.target}**${valText}: ${d.summary}`)
      if (d.nextCommand) lines.push(`  - Next: \`${d.nextCommand}\``)
    }
  }

  if (report.skippedOrLowValue?.length) {
    lines.push('')
    lines.push('## Skipped / Low-Value (Do Not Chase First)')
    lines.push('')
    for (const s of report.skippedOrLowValue.slice(0, 15)) {
      lines.push(`- \`${s.domain}\` **${s.target}** (${s.value} ${s.unit}): ${s.reason}`)
    }
    if (report.skippedOrLowValue.length > 15) {
      lines.push(`- _...and ${report.skippedOrLowValue.length - 15} more below threshold._`)
    }
  }

  if (report.warnings?.length) {
    lines.push('')
    lines.push('## Warnings')
    lines.push('')
    for (const w of report.warnings) lines.push(`- ${w}`)
  }

  return lines.join('\n')
}
