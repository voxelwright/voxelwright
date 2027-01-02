#!/usr/bin/env node
// Unit tests + regression tests for PR #2869 review findings (#1-#16) + CLI dispatch tests +
// live RTX 4090 ISA smoke test for Unified Perf CLI (`cli.mjs`) & Pareto Ceiling Scanner (`ceilings*.mjs`) (#2862).
//
// Run: node engine/perf/ceilings.test.mjs [--unit]   (--unit, or a heavy.ts cpu slot: skips the live Vulkan --isa scan)

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CEILINGS_SCHEMA,
  DEFAULT_TARGETS,
  formatCeilings,
  framePassNextCommand,
  fuseCeilings,
  mergeTargets,
} from './ceilings-lib.mjs'
import { buildFrameLabAblateArgs, fuseFiles, parseCliArgs, scanCeilings, validateOutDir } from './ceilings.mjs'
import { formatHelp, resolveChildCwd, runCli, SUBCOMMANDS } from './cli.mjs'
import { ENGINE_PASSES, extractEnginePassShaders, inspectFromFrame } from './shader-isa.mjs'
import { SYMBOLS_FORMAT, SYMBOLS_VERSION } from './wasm-symbols.mjs'
import { MARK_NAME } from '../test/play-trace.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = dirname(dirname(HERE))
const CLI = join(HERE, 'cli.mjs')
const CEILINGS_CLI = join(HERE, 'ceilings.mjs')

let passed = 0
let skipped = 0
let failed = 0

async function test(name, fn) {
  const t0 = performance.now()
  try {
    const res = await fn()
    const ms = (performance.now() - t0).toFixed(1)
    if (res === 'skip') {
      skipped++
      console.log(`  skip  ${name} (${ms} ms)`)
    } else {
      passed++
      console.log(`  ok    ${name} (${ms} ms)`)
    }
  } catch (err) {
    failed++
    console.error(`  FAIL  ${name}`)
    console.error(`        ${err?.stack || err}`)
  }
}

/** Validates that every emitted `nextCommand` obeys real CLI syntax of its target Perf Lab tool. */
function assertValidNextCommand(cmd) {
  assert.equal(typeof cmd, 'string')
  assert.ok(cmd.startsWith('node engine/perf/cli.mjs '), `bad nextCommand prefix: ${cmd}`)
  const tokens = cmd.slice('node engine/perf/cli.mjs '.length).trim().split(/\s+/)
  const sub = tokens[0]
  if (sub === 'frame') {
    const action = tokens[1]
    assert.ok(['list', 'bench', 'ablate'].includes(action), `invalid frame action in: ${cmd}`)
    if (action === 'ablate') {
      assert.ok(tokens.includes('--pass'), `frame ablate missing --pass: ${cmd}`)
      assert.ok(tokens.includes('--preset') || tokens.includes('--matrix'), `frame ablate missing --preset/--matrix: ${cmd}`)
      const passArg = tokens[tokens.indexOf('--pass') + 1]
      assert.ok(!/^(marchVis|marchShade)$/.test(passArg), `frame ablate used GPU_PASS_KEYS camelCase '${passArg}' instead of frame-lab label: ${cmd}`)
    }
    if (action === 'list') {
      assert.equal(tokens.includes('--pass'), false, `frame list rejects --pass: ${cmd}`)
      assert.equal(tokens.includes('--iters'), false, `frame list rejects --iters: ${cmd}`)
    }
  }
}

// ── Synthetic realistic Wave 1 fixtures matching exact tool JSON schemas ─────

function makeIsaFixture() {
  return {
    pass: 'all',
    device: 'NVIDIA GeForce RTX 4090',
    driver: 'NVIDIA 620.85.02',
    passes: {
      marchVis: {
        pass: 'marchVis',
        label: 'marchVis:cs_vis',
        source: 'marchVis/marchVis:cs_vis',
        device: 'NVIDIA GeForce RTX 4090',
        driver: 'NVIDIA 620.85.02',
        stage: 'compute',
        entryPoint: 'cs_vis',
        primary: {
          name: 'CS',
          stages: 'compute',
          subgroupSize: 32,
          registers: 168,
          vgprs: 168,
          localMemoryBytes: 0,
          spillCount: null,
          instructionCount: 45544,
          instructionCountSource: 'binarySize/16',
          binarySizeBytes: 728704,
          occupancyPct: null,
          estimatedOccupancyPct: 25,
        },
      },
      marchShade: {
        pass: 'marchShade',
        label: 'marchShade:day',
        source: 'marchShade/marchShade:day',
        device: 'NVIDIA GeForce RTX 4090',
        driver: 'NVIDIA 620.85.02',
        stage: 'fragment',
        entryPoint: 'fs',
        primary: {
          name: 'FS',
          stages: 'fragment',
          subgroupSize: 32,
          registers: 168,
          vgprs: 168,
          localMemoryBytes: 416,
          spillCount: null,
          instructionCount: 68248,
          instructionCountSource: 'binarySize/16',
          binarySizeBytes: 1091968,
          occupancyPct: null,
          estimatedOccupancyPct: 25,
        },
      },
      puffs: {
        pass: 'puffs',
        device: 'NVIDIA GeForce RTX 4090',
        driver: 'NVIDIA 620.85.02',
        pipelines: [
          {
            label: 'puffs',
            source: 'puffs/puffs',
            device: 'NVIDIA GeForce RTX 4090',
            driver: 'NVIDIA 620.85.02',
            stage: 'fragment',
            entryPoint: 'fs',
            primary: {
              name: 'FS',
              stages: 'fragment',
              registers: 47,
              localMemoryBytes: 0,
              spillCount: null,
              instructionCount: 1000,
              estimatedOccupancyPct: 83.3,
            },
          },
        ],
      },
    },
  }
}

function makeFrameAblationFixtures() {
  return [
    {
      frame: {
        view: 'clay-wide',
        width: 1280,
        height: 720,
        scale: 1,
        passes: [{ label: 'march-shade' }],
      },
      clockDriftWarning: null,
      rows: [
        { name: 'unchanged', baseMs: 9.2, candMs: 9.2, medianSavedMs: 0.0, savedPct: 0, bitExact: true, differingPixels: 0, totalPixels: 921600 },
        { name: 'no-USE_GTAO', baseMs: 9.2, candMs: 6.9, medianSavedMs: 2.3, savedPct: 25.0, minSavedMs: 2.1, maxSavedMs: 2.5, bitExact: false, differingPixels: 810000, totalPixels: 921600 },
        { name: 'no-USE_VOL_CLOUDS', baseMs: 9.2, candMs: 8.1, medianSavedMs: 1.1, savedPct: 11.96, minSavedMs: 1.0, maxSavedMs: 1.2, bitExact: false, differingPixels: 240000, totalPixels: 921600 },
        { name: 'no-USE_BRICK_SURFACE', baseMs: 9.2, candMs: 8.95, medianSavedMs: 0.25, savedPct: 2.72, minSavedMs: 0.2, maxSavedMs: 0.3, bitExact: false, differingPixels: 120000, totalPixels: 921600 },
      ],
    },
    {
      frame: {
        view: 'clay-wide',
        width: 1280,
        height: 720,
        scale: 1,
        passes: [{ label: 'march-vis-coarse' }, { label: 'march-vis-walls' }],
      },
      clockDriftWarning: null,
      rows: [
        { name: 'unchanged', baseMs: 6.0, candMs: 6.0, medianSavedMs: 0.0, savedPct: 0, bitExact: true, differingPixels: 0, totalPixels: 921600 },
        { name: 'no-MIRRORS', baseMs: 6.0, candMs: 4.5, medianSavedMs: 1.5, savedPct: 25.0, minSavedMs: 1.4, maxSavedMs: 1.6, bitExact: false, differingPixels: 50000, totalPixels: 921600 },
        { name: 'no-USE_FOLIAGE_WARP', baseMs: 6.0, candMs: 5.85, medianSavedMs: 0.15, savedPct: 2.5, minSavedMs: 0.1, maxSavedMs: 0.2, bitExact: false, differingPixels: 12000, totalPixels: 921600 },
      ],
    },
  ]
}

function makeAutopsyFixture() {
  return {
    format: 'voxelwright-autopsy',
    version: 1,
    options: { thresholdMs: 25, onTimeFrames: 4, controlWindow: 40, top: 15, frameRoot: null },
    clock: { syncMs: 0.12, stampPhase: 0, sampleMs: 0.25 },
    frameRoot: ['frame games/voxels-world/places/sf/main/frame-loop.ts:100'],
    frames: { count: 400, late: 9, onsets: 6, compared: 6 },
    work: {
      onFrameMs: { meanMs: 4.2, p95Ms: 8.5, worstMs: 19.2 },
      betweenMs: { meanMs: 1.0, p95Ms: 2.5, worstMs: 9.4 },
      gcMs: { meanMs: 0.1, p95Ms: 0.3, worstMs: 2.1 },
      wasmMs: { meanMs: 1.5, p95Ms: 3.1, worstMs: 8.0 },
      idleMs: { meanMs: 8.0, p95Ms: 12.0, worstMs: 14.0 },
      unknownMs: { meanMs: 0.0, p95Ms: 0.0, worstMs: 0.0 },
    },
    diagnosis: {
      class: 'cpu-prev-carryover',
      summary: 'the callback of the frame before ran long (+8.5 ms) and pushed the late frame back',
      deltas: { 'cpu-on-frame': 0.0, 'cpu-prev-carryover': 8.5, 'off-tick-async': 1.4, 'gc-stall': 0.2, 'gpu-bound': 0.3 },
      idleDeltaMs: -2.0,
      classCounts: { 'cpu-prev-carryover': 5, 'off-tick-async': 1 },
      culprits: [
        {
          name: 'flushSectorUploads',
          fileLine: 'engine/page/world.ts:412',
          combinedCausalScore: 7.2,
          where: 'prev-frame',
          hotspot: { name: 'uploadTile', fileLine: 'engine/page/sector-upload.ts:88', combinedCausalScore: 5.1 },
        },
      ],
    },
    byOwner: [
      { name: 'flushSectorUploads', fileLine: 'engine/page/world.ts:412', kind: 'js', meanMs: 1.4, p95Ms: 4.2, worstMs: 12.0, onsetDeltaMs: 0.1, prevFrameDeltaMs: 7.2, betweenDeltaMs: 0.0, combinedCausalScore: 7.2, spikeCount: 6 },
      { name: 'onWorkerMessage', fileLine: 'engine/page/world.ts:290', kind: 'js', meanMs: 0.5, p95Ms: 1.2, worstMs: 4.5, onsetDeltaMs: 0.0, prevFrameDeltaMs: 0.1, betweenDeltaMs: 1.4, combinedCausalScore: 1.5, spikeCount: 3 },
      { name: 'minorHudTick', fileLine: 'engine/page/hud.ts:44', kind: 'js', meanMs: 0.2, p95Ms: 0.4, worstMs: 0.8, onsetDeltaMs: 0.0, prevFrameDeltaMs: 0.3, betweenDeltaMs: 0.0, combinedCausalScore: 0.3, spikeCount: 0 },
    ],
    byCaller: [
      { name: 'flushSectorUploads → core_unpack_sector', fileLine: 'engine/page/world.ts:418', kind: 'wasm', meanMs: 0.9, p95Ms: 2.1, worstMs: 6.4, onsetDeltaMs: 0.0, prevFrameDeltaMs: 3.1, betweenDeltaMs: 0.0, combinedCausalScore: 3.1, spikeCount: 5 },
    ],
    bySelf: [],
    // Uses real GPU_PASS_KEYS (`marchShade`, `marchVis`)
    gpu: { source: 'frames', readings: 400, meanMs: 15.2, worstMs: 18.0, passes: [{ name: 'marchShade', meanMs: 9.2, worstMs: 10.5, onsetDeltaMs: 0.3 }] },
    onsets: [
      { frame: 50, atMs: 800, gapMs: 26.67, controls: [45, 55], class: 'cpu-prev-carryover', deltas: {} },
      { frame: 120, atMs: 1950, gapMs: 26.67, controls: [115, 125], class: 'cpu-prev-carryover', deltas: {} },
    ],
    warnings: [],
  }
}

function makeMemLedgerFixture() {
  return {
    schema: 'vw-mem-ledger/v1',
    meta: { profile: 'phone', route: 'tower' },
    sampleCount: 40,
    durationS: 40,
    peak: { index: 18, tS: 18, totalBytes: 1840 * 1048576, totalMiB: 1840 },
    trough: { index: 35, tS: 35, totalBytes: 1320 * 1048576, totalMiB: 1320 },
    dropBytes: 520 * 1048576,
    dropMiB: 520,
    unattributedDropBytes: 190 * 1048576,
    unattributedDropMiB: 190,
    transientAttribution: [
      { tag: 'bay:readCooked', category: 'jsBacking', peakMiB: 280, troughMiB: 60, transientMiB: 220, retentionDurationS: 14, cumulativeAllocMiB: 620 },
      { tag: 'march:stagingUpload', category: 'gpuBuffer', peakMiB: 120, troughMiB: 10, transientMiB: 110, retentionDurationS: 9, cumulativeAllocMiB: 240 },
      { tag: 'hud:tinyScratch', category: 'jsBacking', peakMiB: 3, troughMiB: 1, transientMiB: 2, retentionDurationS: 1, cumulativeAllocMiB: 8 },
      { tag: 'unattributed', category: 'unattributed', peakMiB: 190, troughMiB: 0, transientMiB: 190, retentionDurationS: 0, cumulativeAllocMiB: 0 },
    ],
    steadyStateLeaks: [
      { tag: 'debris:meshCache', category: 'gpuBuffer', phase: 'active', startMiB: 40, endMiB: 62, deltaMiB: 22, slopeMiBPerMin: 18.0, r2: 0.96, monotonic: true, growthKind: 'monotonic' },
      { tag: 'audio:oscTemp', category: 'jsBacking', phase: 'active', startMiB: 4, endMiB: 6, deltaMiB: 2, slopeMiBPerMin: 2.0, r2: 0.25, monotonic: false, growthKind: 'noisy' },
    ],
    budget: {
      incompleteTotals: false,
      campaignTarget: { limitMiB: 1640, peakMiB: 1840, headroomMiB: -200, pass: false },
      phoneBudget: { limitMiB: 1200, peakMiB: 1840, headroomMiB: -640, pass: false },
      iosHardLimit: { limitMiB: 2048, peakMiB: 1840, headroomMiB: 208, pass: true },
    },
  }
}

function makeTapeFixture() {
  return {
    ok: true,
    recordedBuild: { sha256: '0123456789ab', bytes: 800000 },
    reps: 1,
    warmup: 1,
    order: ['wasm'],
    audio: null,
    wasm: {
      ok: true,
      build: { sha256: '0123456789ab', bytes: 800000 },
      mismatches: 0,
      peakMiB: 112.5,
      totalCpuMs: 510.4,
      calls: { count: 900, totalMs: 490, meanMs: 0.54, p50Ms: 0.3, p95Ms: 6.2, p99Ms: 11.4, maxMs: 18.33 },
      overMs: { 8.33: 12, 16.67: 2, 25: 0 },
      perExport: {
        bodies_advance: { count: 600, totalMs: 360, meanMs: 0.6, p50Ms: 0.45, p95Ms: 9.5, p99Ms: 12.0, maxMs: 14.0 },
        bodies_blast: { count: 8, totalMs: 95, meanMs: 11.8, p50Ms: 10.2, p95Ms: 11.0, p99Ms: 18.33, maxMs: 18.33 },
        bodies_words: { count: 292, totalMs: 4.5, meanMs: 0.015, p50Ms: 0.01, p95Ms: 0.04, p99Ms: 0.08, maxMs: 0.12 },
      },
    },
  }
}

/** Writes a trace `runAutopsy` can read: every frame calls `callFrame` for 4 ms, or for 30 ms (and one refresh late) on `slow` frames. */
function writeTraceFixture(traceDir, callFrame, { frames = 10, slow = [] } = {}) {
  const nodes = [
    { id: 1, callFrame: { functionName: '(root)', url: '', lineNumber: -1, columnNumber: -1 }, children: [2, 3, 4] },
    { id: 2, callFrame: { functionName: '(idle)', url: '', lineNumber: -1, columnNumber: -1 }, children: [] },
    { id: 3, callFrame: { functionName: MARK_NAME, url: '', lineNumber: 0, columnNumber: 0 }, children: [] },
    { id: 4, callFrame: { functionName: 'frame', url: 'http://127.0.0.1/engine/page/loop.ts', lineNumber: 9, columnNumber: 0 }, children: [5] },
    { id: 5, callFrame, children: [] },
  ]
  const STEP = 0.5
  const REFRESH = 1000 / 60
  const ticks = []
  const work = [[3, 20, 44]]
  let t = 100
  for (let i = 0; i < frames; i++) {
    const isSlow = slow.includes(i)
    ticks.push(t)
    work.push([5, t, t + (isSlow ? 30 : 4)])
    t += isSlow ? 2 * REFRESH : REFRESH
  }
  const last = t + 40
  work.push([3, last, last + 24])
  const samples = []
  const timeDeltas = []
  for (let now = 0, w = 0; now < last + 30; now += STEP) {
    while (w < work.length && work[w][2] <= now) w++
    const id = w < work.length && now >= work[w][1] ? work[w][0] : 2
    samples.push(id)
    timeDeltas.push(STEP * 1000)
  }
  mkdirSync(traceDir, { recursive: true })
  writeFileSync(join(traceDir, 'play.cpuprofile'), JSON.stringify({ nodes, samples, timeDeltas, startTime: (5000 - STEP) * 1000, endTime: 0 }))
  writeFileSync(join(traceDir, 'frames.json'), JSON.stringify({ ticks, marks: [[20, 44], [last, last + 24]] }))
}

console.log('=== Unit Tests: ceilings-lib.mjs ===')

await test('fuseCeilings across all 5 domains ranks Pareto frontier, computes pctOfGap, and filters low-value items', () => {
  const report = fuseCeilings({
    isa: makeIsaFixture(),
    frameAblations: makeFrameAblationFixtures(),
    autopsy: makeAutopsyFixture(),
    memLedger: makeMemLedgerFixture(),
    tape: makeTapeFixture(),
  })

  assert.equal(report.schema, CEILINGS_SCHEMA)
  assert.deepEqual(report.domainsAnalyzed, ['cpu-autopsy', 'gpu-ablation', 'gpu-isa', 'memory', 'worker-tape'])
  assert.deepEqual(report.targets, DEFAULT_TARGETS)

  const validConfidence = new Set([
    'measured-ablation', 'causal-trace', 'retention-delta', 'isa-static',
    'tape-replay', 'gpu-level', 'inconclusive-ablation',
  ])
  assert.ok(report.opportunities.length >= 10)
  for (let i = 0; i < report.opportunities.length; i++) {
    const o = report.opportunities[i]
    assert.equal(o.rank, i + 1)
    assert.equal(typeof o.domain, 'string')
    assert.equal(typeof o.target, 'string')
    assert.equal(typeof o.ceilingValue, 'number')
    assert.equal(typeof o.unit, 'string')
    assert.ok(validConfidence.has(o.confidence), `unexpected confidence: ${o.confidence}`)
    assert.equal(typeof o.caveat, 'string')
    assertValidNextCommand(o.nextCommand)
    if (i > 0) {
      assert.ok(o.rankScore <= report.opportunities[i - 1].rankScore, 'opportunities must be sorted descending by rankScore')
    }
  }
  for (const d of report.diagnosticGaps) {
    if (d.nextCommand) assertValidNextCommand(d.nextCommand)
  }
  const leak = report.opportunities.find((o) => o.id === 'mem:leak:debris:meshCache')
  assert.match(leak.nextCommand, /mem run .*--seconds 45 --recovery 30 --json$/)

  // GPU ablation: autopsy gpu meanMs = 15.2 ms -> gap to 82 fps (12.20) is 3.00 ms.
  assert.equal(report.targetGaps.gpu.currentMs, 15.2)
  assert.equal(report.targetGaps.gpu.gapTo82Ms, 3)
  const gtao = report.leaderboards.gpuAblation.find((o) => o.target === 'march-shade/no-USE_GTAO')
  assert.ok(gtao)
  assert.equal(gtao.id, 'frame:march-shade:clay-wide:no-USE_GTAO')
  assert.equal(gtao.ceilingValue, 2.3)
  assert.equal(gtao.pctOfGap, 76.7)
  assert.equal(gtao.confidence, 'measured-ablation')
  assert.match(gtao.caveat, /ablations overlap/)
  // Resolution caveat when combining frame-lab with autopsy GPU mean (#12)
  assert.match(gtao.caveat, /1280x720@1 vs autopsy GPU mean/)

  // #2646 0.4 ms shader floor
  assert.equal(report.opportunities.some((o) => o.target.includes('USE_BRICK_SURFACE')), false)
  assert.equal(report.opportunities.some((o) => o.target.includes('USE_FOLIAGE_WARP')), false)
  const skippedBrick = report.skippedOrLowValue.find((s) => s.target === 'march-shade/no-USE_BRICK_SURFACE')
  assert.ok(skippedBrick)
  assert.match(skippedBrick.reason, /#2646/)

  // ISA: NVIDIA localMemoryBytes=416 with spillCount=null -> status 'uses-local-memory', NOT 'spilling' (#10)
  assert.equal(report.targetGaps.isa.spillingCount, 0)
  assert.equal(report.targetGaps.isa.localMemoryCount, 1)
  assert.equal(report.targetGaps.isa.status, 'uses-local-memory')
  assert.equal(report.leaderboards.gpuIsa.length, 2)
  assert.equal(report.leaderboards.gpuIsa[0].target, 'marchShade:day')
  assert.equal(report.leaderboards.gpuIsa[0].details.flags.spills, false)
  assert.equal(report.leaderboards.gpuIsa[0].details.flags.usesLocalMemory, true)
  assert.equal(report.leaderboards.gpuIsa[1].target, 'marchVis:cs_vis')

  // Autopsy
  const flush = report.leaderboards.cpuAutopsy.find((o) => o.details.name === 'flushSectorUploads')
  assert.ok(flush)
  assert.equal(flush.pctOfGap, 72)
  assert.equal(flush.missClass, 'cpu-prev-carryover')

  // Memory
  assert.equal(report.opportunities.some((o) => o.target.includes('unattributed')), false)
  const unattrGap = report.diagnosticGaps.find((d) => d.kind === 'unattributed-memory')
  assert.ok(unattrGap)
  assert.equal(unattrGap.value, 190)

  // Tape
  const blast = report.leaderboards.workerTape.find((o) => o.target === 'bodies_blast')
  assert.ok(blast)
  assert.equal(blast.ceilingValue, 18.33)
  assert.equal(blast.phase, 'gameplay')

  // Markdown formatting renders cleanly
  const md = formatCeilings(report)
  assert.match(md, /# Perf Lab Counterfactual Pareto Ceilings — NVIDIA GeForce RTX 4090/)
  assert.match(md, /uses-local-memory/)
})

console.log('=== Regression Tests: PR #2869 Blockers #1–#6 & Suggestions #7–#16 ===')

await test('[Blocker #1] shared framePassNextCommand maps GPU_PASS_KEYS and non-preset passes to valid commands', () => {
  assert.equal(
    framePassNextCommand('marchVis', { frame: { view: 'clay-calm', width: 1920, height: 1080, scale: 0.8 } }),
    'node engine/perf/cli.mjs frame ablate --pass march-vis --preset vis-lobes --view clay-calm --size 1920x1080 --scale 0.8 --iters 32 --json',
  )
  assert.equal(
    framePassNextCommand('marchShade'),
    'node engine/perf/cli.mjs frame ablate --pass march-shade --preset shade-flags --view clay-wide --iters 32 --json',
  )
  assert.equal(
    framePassNextCommand('taa', { frame: { view: 'tower' } }),
    'node engine/perf/cli.mjs frame list --view tower --json',
  )
  assert.equal(
    framePassNextCommand('volClouds'),
    'node engine/perf/cli.mjs frame list --view clay-wide --json',
  )

  // Autopsy with real GPU_PASS_KEYS (`marchVis`, `marchShade`, `gtao`) + clock-drift frame-lab
  const gpuAutopsy = makeAutopsyFixture()
  gpuAutopsy.diagnosis.class = 'gpu-bound'
  gpuAutopsy.byOwner = []
  gpuAutopsy.byCaller = []
  gpuAutopsy.gpu = {
    source: 'frames',
    readings: 200,
    meanMs: 18.2,
    worstMs: 24.0,
    passes: [
      { name: 'marchShade', meanMs: 9.0, worstMs: 12.0, onsetDeltaMs: 3.2 },
      { name: 'marchVis', meanMs: 5.5, worstMs: 7.0, onsetDeltaMs: 2.1 },
      { name: 'gtao', meanMs: 2.2, worstMs: 3.0, onsetDeltaMs: 1.4 },
    ],
  }
  const driftedFrame = {
    frame: { view: 'tower', width: 1920, height: 1080, scale: 0.75, passes: [{ label: 'march-shade' }] },
    clockDriftWarning: 'Baseline drift exceeds 10%',
    rows: [
      { name: 'unchanged', baseMs: 4.0, candMs: 4.0, medianSavedMs: 0.05 },
      { name: 'no-USE_GTAO', baseMs: 4.0, candMs: 3.1, medianSavedMs: 0.9 },
    ],
  }
  const report = fuseCeilings({ autopsy: gpuAutopsy, frameAblations: [driftedFrame] })
  for (const o of report.opportunities) assertValidNextCommand(o.nextCommand)
  for (const d of report.diagnosticGaps) if (d.nextCommand) assertValidNextCommand(d.nextCommand)

  const shadeOpp = report.opportunities.find((o) => o.target === 'gpu:marchShade')
  assert.match(shadeOpp.nextCommand, /--pass march-shade --preset shade-flags/)
  const visOpp = report.opportunities.find((o) => o.target === 'gpu:marchVis')
  assert.match(visOpp.nextCommand, /--pass march-vis --preset vis-lobes/)
  const gtaoOpp = report.opportunities.find((o) => o.target === 'gpu:gtao')
  assert.match(gtaoOpp.nextCommand, /frame list --view clay-wide --json/)
  const driftGap = report.diagnosticGaps.find((d) => d.kind === 'clock-drift')
  assert.match(driftGap.nextCommand, /--pass march-shade --preset shade-flags --view tower --size 1920x1080 --scale 0.75/)
})

await test('[Blocker #2] partial GPU pass sum reports partial-passes with null gaps instead of within-165fps', () => {
  const singlePass = {
    frame: { view: 'clay-calm', width: 1280, height: 720, scale: 1, passes: [{ label: 'march-vis-coarse' }] },
    clockDriftWarning: null,
    rows: [
      { name: 'unchanged', baseMs: 1.32, candMs: 1.32, medianSavedMs: 0.0 },
      { name: 'no-MIRRORS', baseMs: 1.32, candMs: 0.72, medianSavedMs: 0.6 },
    ],
  }
  const report = fuseCeilings({ frameAblations: [singlePass] })
  assert.equal(report.targetGaps.gpu.source, 'frame-lab-passes')
  assert.equal(report.targetGaps.gpu.isPartialPasses, true)
  assert.equal(report.targetGaps.gpu.status, 'partial-passes')
  assert.equal(report.targetGaps.gpu.gapTo82Ms, null)
  assert.equal(report.targetGaps.gpu.gapTo165Ms, null)
  const md = formatCeilings(report)
  assert.match(md, /partial-passes/)
  assert.match(md, /n\/a \(partial\)/)
  assert.equal(md.includes('within-165fps'), false)

  // If a partial pass ALONE already exceeds 6.06 ms, it reports over-165fps while keeping gapTo82Ms null
  const heavySinglePass = {
    frame: { view: 'clay-wide', width: 1280, height: 720, scale: 1, passes: [{ label: 'march-shade' }] },
    clockDriftWarning: null,
    rows: [
      { name: 'unchanged', baseMs: 8.5, candMs: 8.5, medianSavedMs: 0.0 },
      { name: 'no-USE_GTAO', baseMs: 8.5, candMs: 6.5, medianSavedMs: 2.0 },
    ],
  }
  const heavyRep = fuseCeilings({ frameAblations: [heavySinglePass] })
  assert.equal(heavyRep.targetGaps.gpu.status, 'over-165fps')
  assert.equal(heavyRep.targetGaps.gpu.gapTo82Ms, null)
  assert.equal(heavyRep.targetGaps.gpu.gapTo165Ms, 2.44)
})

await test('[Blocker #3] unsampled (no sample) and browser (program) route to diagnosticGaps, not fixable frontier', () => {
  const aut = makeAutopsyFixture()
  aut.byOwner = [
    { name: '(no sample)', fileLine: '', kind: 'unknown', meanMs: 0.4, p95Ms: 1.0, worstMs: 14.0, onsetDeltaMs: 0, prevFrameDeltaMs: 6.8, betweenDeltaMs: 0, combinedCausalScore: 6.8, spikeCount: 5 },
    { name: '(program)', fileLine: '', kind: 'browser', meanMs: 1.2, p95Ms: 2.5, worstMs: 9.0, onsetDeltaMs: 0, prevFrameDeltaMs: 4.1, betweenDeltaMs: 0, combinedCausalScore: 4.1, spikeCount: 4 },
    { name: 'realJsHotspot', fileLine: 'engine/page/world.ts:500', kind: 'js', meanMs: 1.0, p95Ms: 2.0, worstMs: 7.0, onsetDeltaMs: 0, prevFrameDeltaMs: 3.5, betweenDeltaMs: 0, combinedCausalScore: 3.5, spikeCount: 3 },
  ]
  aut.byCaller = []
  const report = fuseCeilings({ autopsy: aut })
  assert.equal(report.opportunities.some((o) => o.target.includes('(no sample)')), false)
  assert.equal(report.opportunities.some((o) => o.target.includes('(program)')), false)
  assert.ok(report.opportunities.some((o) => o.target.includes('realJsHotspot')))

  const cpuGap = report.diagnosticGaps.find((d) => d.kind === 'unattributed-cpu')
  assert.ok(cpuGap)
  assert.equal(cpuGap.value, 6.8)
  const browserGap = report.diagnosticGaps.find((d) => d.kind === 'browser-overhead')
  assert.ok(browserGap)
  assert.equal(browserGap.value, 4.1)
})

await test('[Blocker #4] autopsy sampled GPU (source: samples, onsetDeltaMs: null) uses gpu-level confidence and GPU target', () => {
  const aut = makeAutopsyFixture()
  aut.diagnosis.class = 'cpu-prev-carryover'
  aut.gpu = {
    source: 'samples',
    readings: 24,
    meanMs: 16.2, // 4.0 ms over gpu82Ms (12.20)
    worstMs: 19.5,
    passes: [
      { name: 'marchShade', meanMs: 8.0, worstMs: 9.5, onsetDeltaMs: null },
      { name: 'marchVis', meanMs: 4.2, worstMs: 5.1, onsetDeltaMs: null },
    ],
  }
  const report = fuseCeilings({ autopsy: aut })
  const shadeGpu = report.opportunities.find((o) => o.id === 'autopsy:gpu-level:marchShade')
  assert.ok(shadeGpu, 'expected sampled GPU pass in opportunities')
  assert.equal(shadeGpu.confidence, 'gpu-level')
  assert.equal(shadeGpu.domain, 'gpu-level')
  assert.equal(shadeGpu.targetGap, 'gpu82Ms')
  // 8.0 ms / (16.2 - 12.2 = 4.0 ms) = 200.0%
  assert.equal(shadeGpu.pctOfGap, 200)
  // Must NOT claim missClass='gpu-bound' when diagnosis is 'cpu-prev-carryover'!
  assert.equal(shadeGpu.missClass, null)
  assertValidNextCommand(shadeGpu.nextCommand)
  assert.equal(report.leaderboards.gpuLevel.length, 2)
})

await test('[Blocker #5] tape & memory denominator cliffs do not distort rankings', () => {
  // Tape cliff: one export barely exceeds 8.33 ms (8.53 ms -> 0.20 ms overshoot), while a 0.7 ms
  // export is well under 8.33 ms. A 2.3 ms shader ablation MUST easily outrank the 0.7 ms export!
  const cliffTape = {
    ok: true,
    wasm: {
      ok: true,
      mismatches: 0,
      peakMiB: 80,
      totalCpuMs: 200,
      calls: { count: 500, totalMs: 190, meanMs: 0.38, p50Ms: 0.2, p95Ms: 2.0, p99Ms: 5.0, maxMs: 8.53 },
      overMs: { 8.33: 1, 16.67: 0, 25: 0 },
      perExport: {
        bodies_advance: { count: 400, totalMs: 150, meanMs: 0.37, p50Ms: 0.3, p95Ms: 2.1, p99Ms: 4.5, maxMs: 8.53 },
        tiny_helper: { count: 100, totalMs: 40, meanMs: 0.4, p50Ms: 0.35, p95Ms: 0.7, p99Ms: 0.75, maxMs: 0.8 },
      },
    },
  }
  const rep = fuseCeilings({
    frameAblations: makeFrameAblationFixtures(),
    autopsy: makeAutopsyFixture(),
    tape: cliffTape,
  })
  const helper = rep.leaderboards.workerTape.find((o) => o.target === 'tiny_helper')
  assert.ok(helper)
  assert.equal(helper.gapActive, false)
  assert.equal(helper.gapBasis, 'budget-share')
  assert.ok(helper.pctOfGap < 10, `expected tiny_helper pctOfGap < 10%, got ${helper.pctOfGap}%`)
  assert.ok(helper.rankScore < 10, `expected tiny_helper rankScore < 10, got ${helper.rankScore}`)
  const gtao = rep.leaderboards.gpuAblation.find((o) => o.target === 'march-shade/no-USE_GTAO')
  assert.ok(gtao.rankScore > helper.rankScore * 5, '2.3 ms shader saving must easily outrank 0.7 ms helper')

  // Memory cliff: 1641 MiB (1 MiB over 1640) vs 1639 MiB (439 MiB over 1200) must have no 600% cliff!
  const mem1641 = makeMemLedgerFixture()
  mem1641.peak.totalMiB = 1641
  mem1641.transientAttribution = [
    { tag: 'bay:small', category: 'jsBacking', peakMiB: 20, troughMiB: 14, transientMiB: 6, retentionDurationS: 2, cumulativeAllocMiB: 30 },
  ]
  mem1641.steadyStateLeaks = []
  const memRep = fuseCeilings({ memLedger: mem1641 })
  const smallOpp = memRep.leaderboards.memory[0]
  assert.equal(smallOpp.pctOfGap, 6, `6 MiB with >=100 MiB floor should be 6%, got ${smallOpp.pctOfGap}%`)
})

await test('[Suggestions #8, #11, #12, #13, #14, #15] inconclusive drift, tape load phase & warmup failure, desktop mem, multi-view IDs, autopsy flags', () => {
  // #8: noisy unchanged control (>= 0.2 ms) marks rows inconclusive
  const noisyFrame = {
    frame: { view: 'clay-calm', width: 1280, height: 720, scale: 1, passes: [{ label: 'march-shade' }] },
    clockDriftWarning: null,
    rows: [
      { name: 'unchanged', baseMs: 5.0, candMs: 4.75, medianSavedMs: 0.25 },
      { name: 'no-USE_GTAO', baseMs: 5.0, candMs: 4.1, medianSavedMs: 0.9 },
      { name: 'no-USE_VOL_CLOUDS', baseMs: 5.0, candMs: 4.8, medianSavedMs: 0.2 },
    ],
  }
  const noisyRep = fuseCeilings({ frameAblations: [noisyFrame] })
  assert.ok(noisyRep.diagnosticGaps.some((d) => d.kind === 'noisy-control'))
  const incOpp = noisyRep.leaderboards.gpuAblation[0]
  assert.equal(incOpp.confidence, 'inconclusive-ablation')
  assert.equal(incOpp.inconclusive, true)
  const incSkip = noisyRep.skippedOrLowValue.find((s) => s.target === 'march-shade/no-USE_VOL_CLOUDS')
  assert.equal(incSkip.inconclusive, true)
  assert.match(incSkip.reason, /inconclusive/)

  // #15: different views produce distinct opportunity IDs
  const twoViews = fuseCeilings({
    frameAblations: [
      { frame: { view: 'clay-calm', passes: [{ label: 'march-shade' }] }, rows: [{ name: 'no-USE_GTAO', baseMs: 5, medianSavedMs: 1.0 }] },
      { frame: { view: 'clay-wide', passes: [{ label: 'march-shade' }] }, rows: [{ name: 'no-USE_GTAO', baseMs: 7, medianSavedMs: 1.8 }] },
    ],
  })
  const ids = new Set(twoViews.leaderboards.gpuAblation.map((o) => o.id))
  assert.equal(ids.size, 2)
  assert.ok(ids.has('frame:march-shade:clay-calm:no-USE_GTAO'))
  assert.ok(ids.has('frame:march-shade:clay-wide:no-USE_GTAO'))

  // #11 & #14: tape load-phase separation + zero-mismatch warmup failure wording
  const loadTape = {
    ok: false,
    wasm: {
      ok: false,
      mismatches: 0,
      warmupFailure: { index: 4, name: 'bay_load_marks', field: 'return', expected: 1, actual: 0 },
      firstDivergence: { index: 4, name: 'bay_load_marks', field: 'return', expected: 1, actual: 0 },
      peakMiB: 90,
      totalCpuMs: 120,
      calls: { count: 100, totalMs: 100, meanMs: 1, p50Ms: 0.5, p95Ms: 2.0, p99Ms: 12.0, maxMs: 15.0 },
      overMs: { 8.33: 1, 16.67: 0, 25: 0 },
      perExport: {
        bay_load_marks: { count: 1, totalMs: 15.0, meanMs: 15.0, p50Ms: 15.0, p95Ms: 15.0, p99Ms: 15.0, maxMs: 15.0 },
        bodies_advance: { count: 99, totalMs: 85.0, meanMs: 0.85, p50Ms: 0.7, p95Ms: 2.0, p99Ms: 3.0, maxMs: 4.0 },
      },
    },
  }
  const tapeRep = fuseCeilings({ tape: loadTape })
  assert.ok(tapeRep.warnings.some((w) => /warmup failed at call #4 bay_load_marks/.test(w)))
  assert.equal(tapeRep.warnings.some((w) => /0 determinism mismatch/.test(w)), false)
  const loadOpp = tapeRep.leaderboards.workerTape.find((o) => o.target === 'bay_load_marks')
  assert.equal(loadOpp.phase, 'load')
  assert.equal(loadOpp.gapActive, false)
  assert.equal(loadOpp.gapBasis, 'load-phase')

  // #13: desktop memory profile is not judged against phone 1640/1200 MiB limits
  const deskMem = makeMemLedgerFixture()
  deskMem.meta = { profile: 'desktop', route: 'clay' }
  deskMem.steadyStateLeaks = []
  const deskRep = fuseCeilings({ memLedger: deskMem })
  assert.equal(deskRep.targetGaps.memory.status, 'desktop-profile')
  assert.equal(deskRep.targetGaps.memory.gapToCampaignMiB, null)
  assert.equal(deskRep.targetGaps.memory.gapToBudgetMiB, null)
  assert.equal(deskRep.leaderboards.memory[0].gapActive, false)
  assert.match(formatCeilings(deskRep), /desktop \(phone limits N\/A\)/)

  // #12: autopsy preserves --capture and --symbols in nextCommand
  const symAut = makeAutopsyFixture()
  symAut.files = { frames: '/tmp/run/frames.json', capture: '/tmp/run/capture.json', profile: '/tmp/run/play.cpuprofile' }
  symAut.symbols = { file: '/tmp/core.symbols.json', profiled: '10 / 10', bodies: '10 / 10' }
  const symRep = fuseCeilings({ autopsy: symAut })
  assert.match(symRep.leaderboards.cpuAutopsy[0].nextCommand, /--capture \/tmp\/run\/capture\.json --symbols \/tmp\/core\.symbols\.json/)
})

await test('autopsy tags gc-stall, cpu-on-frame, gpu-bound, and unattributed misses cleanly', () => {
  const gcAutopsy = makeAutopsyFixture()
  gcAutopsy.diagnosis = {
    class: 'gc-stall',
    summary: 'the garbage collector stopped the page (+6.5 ms)',
    deltas: { 'cpu-on-frame': 0, 'cpu-prev-carryover': 0, 'off-tick-async': 0, 'gc-stall': 6.5 },
    idleDeltaMs: 0,
    classCounts: { 'gc-stall': 4 },
    culprits: [],
  }
  gcAutopsy.byOwner = []
  gcAutopsy.byCaller = []
  const gcRep = fuseCeilings({ autopsy: gcAutopsy })
  assert.ok(gcRep.opportunities.some((o) => o.missClass === 'gc-stall' && o.ceilingValue === 6.5))

  const onFrameAutopsy = makeAutopsyFixture()
  onFrameAutopsy.clock.stampPhase = 1
  onFrameAutopsy.diagnosis.class = 'cpu-on-frame'
  onFrameAutopsy.byOwner = [
    { name: 'drawWorld', fileLine: 'engine/page/world.ts:90', kind: 'js', meanMs: 3, p95Ms: 6, worstMs: 12, onsetDeltaMs: 5.5, prevFrameDeltaMs: 0.1, betweenDeltaMs: 0, combinedCausalScore: 5.6, spikeCount: 4 },
  ]
  onFrameAutopsy.byCaller = []
  const onFrameRep = fuseCeilings({ autopsy: onFrameAutopsy })
  assert.equal(onFrameRep.leaderboards.cpuAutopsy[0].missClass, 'cpu-on-frame')

  const unattrAutopsy = makeAutopsyFixture()
  unattrAutopsy.diagnosis = { class: 'unattributed', summary: 'no CPU delta', deltas: {}, idleDeltaMs: 5.2, classCounts: {}, culprits: [] }
  unattrAutopsy.byOwner = []
  unattrAutopsy.byCaller = []
  unattrAutopsy.gpu = null
  const unattrRep = fuseCeilings({ autopsy: unattrAutopsy })
  assert.ok(unattrRep.diagnosticGaps.some((d) => d.kind === 'unattributed-misses'))
})

await test('empty and invalid inputs throw clear descriptive errors', () => {
  assert.throws(() => fuseCeilings(), /expects an input object/)
  assert.throws(() => fuseCeilings({}), /requires at least one domain input/)
  assert.throws(() => fuseCeilings({ frameAblations: [] }), /requires at least one domain input/)
  assert.throws(() => fuseCeilings({ isa: 'bad' }), /isa input must be/)
  assert.throws(() => fuseCeilings({ frameAblations: [{ nope: 1 }] }), /missing a 'rows' array/)
  assert.throws(() => fuseCeilings({ autopsy: { wrong: true } }), /autopsy input must be/)
  assert.throws(() => fuseCeilings({ memLedger: { wrong: true } }), /memLedger input must be/)
  assert.throws(() => fuseCeilings({ tape: { wrong: true } }), /missing 'wasm\.perExport'/)
  assert.throws(() => mergeTargets({ badKey: 10 }), /unknown target key/)
  assert.throws(() => mergeTargets({ gpu82Ms: -5 }), /positive finite number/)
})

console.log('=== Unit Tests: cli.mjs & ceilings.mjs CLI ===')

await test('cli.mjs --help / -h / help exits 0, lists all 22 subcommands, and documents -s flag (#16)', () => {
  assert.deepEqual(SUBCOMMANDS.map((s) => s.name),
    ['isa', 'frame', 'autopsy', 'symbols', 'mem', 'tape', 'ab', 'ceilings', 'damage', 'sim-lab', 'sim-gate', 'audio-track', 'readiness',
      'timeline', 'gpu-counters', 'look-dev', 'shader-audit', 'mobile-telemetry', 'shader-lint', 'roofline', 'shader-qa', 'liveness'])
  for (const arg of ['--help', '-h', 'help']) {
    const res = spawnSync(process.execPath, [CLI, arg], { cwd: REPO_ROOT, encoding: 'utf8' })
    assert.equal(res.status, 0, `${arg} should exit 0`)
    for (const sub of SUBCOMMANDS) {
      assert.ok(res.stdout.split('\n').some((line) => line.trim().replace(/ +/, ' ') === `${sub.name} ${sub.summary}`), `help output missing subcommand ${sub.name}`)
    }
  }
  assert.match(formatHelp(), /npm --prefix engine run -s perf --/)
})

await test('cli.mjs <subcommand> --help and -h print that script usage and exits 0 for every subcommand (#2872)', () => {
  for (const { name, script } of SUBCOMMANDS) {
    for (const flag of ['--help', '-h']) {
      const res = spawnSync(process.execPath, [CLI, name, flag], { cwd: REPO_ROOT, encoding: 'utf8' })
      assert.equal(res.status, 0, `${name} ${flag} exited ${res.status}: ${res.stderr}`)
      assert.ok(res.stdout.includes(`engine/perf/${script}`), `${name} ${flag} does not show ${script} usage:\n${res.stdout}`)
    }
  }
})

await test('cli.mjs unknown subcommand exits 2 with actual value, valid list, and --help hint', () => {
  const res = spawnSync(process.execPath, [CLI, 'bogus-cmd'], { cwd: REPO_ROOT, encoding: 'utf8' })
  assert.equal(res.status, 2)
  assert.match(res.stderr, /bogus-cmd/)
  assert.match(res.stderr, /isa, frame, autopsy, symbols, mem, tape, ab, ceilings, damage, sim-lab, sim-gate, audio-track, readiness, timeline, gpu-counters, look-dev, shader-audit, mobile-telemetry, shader-lint, roofline, shader-qa, liveness, help/)
  assert.match(res.stderr, /--help/)
})

await test('[Blocker #6 & #2883] cli.mjs gates INIT_CWD on npm perf + absolute existing directory and resolves repo-relative autopsy/symbols paths under npm --prefix engine run -s perf', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-init-cwd-'))
  try {
    const fileInDir = join(dir, 'not-a-dir.txt')
    writeFileSync(fileInDir, 'hi')

    // Unit checks for resolveChildCwd: only npm_lifecycle_event === 'perf' + absolute existing directory
    // overrides fallbackCwd; direct calls (no lifecycle event), foreign lifecycle events, relative paths,
    // missing/empty/file paths all preserve fallbackCwd.
    assert.equal(resolveChildCwd({ npm_lifecycle_event: 'perf', INIT_CWD: dir }, '/repo/engine'), dir)
    assert.equal(resolveChildCwd({ INIT_CWD: dir }, '/repo/engine'), '/repo/engine')
    assert.equal(resolveChildCwd({ npm_lifecycle_event: 'check', INIT_CWD: dir }, '/repo/engine'), '/repo/engine')
    assert.equal(resolveChildCwd({ npm_lifecycle_event: 'perf', INIT_CWD: '.' }, '/repo/engine'), '/repo/engine')
    assert.equal(resolveChildCwd({ npm_lifecycle_event: 'perf', INIT_CWD: 'engine' }, '/repo/engine'), '/repo/engine')
    assert.equal(resolveChildCwd({ npm_lifecycle_event: 'perf', INIT_CWD: join(dir, 'does-not-exist') }, '/repo/engine'), '/repo/engine')
    assert.equal(resolveChildCwd({ npm_lifecycle_event: 'perf', INIT_CWD: fileInDir }, '/repo/engine'), '/repo/engine')
    assert.equal(resolveChildCwd({ npm_lifecycle_event: 'perf', INIT_CWD: '   ' }, '/repo/engine'), '/repo/engine')
    assert.equal(resolveChildCwd({}, '/repo/engine'), '/repo/engine')

    // End-to-end 1: direct cli.mjs call with leftover INIT_CWD (no npm_lifecycle_event) keeps its own cwd,
    // while npm_lifecycle_event=perf + absolute existing INIT_CWD overrides engine/ cwd.
    mkdirSync(join(dir, 'sub'), { recursive: true })
    writeFileSync(join(dir, 'sub', 'isa.json'), JSON.stringify(makeIsaFixture()))
    const cleanEnv = { ...process.env }
    delete cleanEnv.npm_lifecycle_event
    const directRes = spawnSync(
      process.execPath,
      [CLI, 'ceilings', 'fuse', '--isa', 'sub/isa.json', '--json'],
      {
        cwd: dir,
        env: { ...cleanEnv, INIT_CWD: join(REPO_ROOT, 'engine') },
        encoding: 'utf8',
      },
    )
    assert.equal(directRes.status, 0, directRes.stderr)
    const parsedDirect = JSON.parse(directRes.stdout)
    assert.equal(parsedDirect.schema, CEILINGS_SCHEMA)
    assert.deepEqual(parsedDirect.domainsAnalyzed, ['gpu-isa'])

    const perfEnvRes = spawnSync(
      process.execPath,
      [CLI, 'ceilings', 'fuse', '--isa', 'sub/isa.json', '--json'],
      {
        cwd: join(REPO_ROOT, 'engine'),
        env: { ...cleanEnv, npm_lifecycle_event: 'perf', INIT_CWD: dir },
        encoding: 'utf8',
      },
    )
    assert.equal(perfEnvRes.status, 0, perfEnvRes.stderr)
    const parsedIsa = JSON.parse(perfEnvRes.stdout)
    assert.equal(parsedIsa.schema, CEILINGS_SCHEMA)
    assert.deepEqual(parsedIsa.domainsAnalyzed, ['gpu-isa'])

    // End-to-end 2: real `npm --prefix <engine> run -s perf -- autopsy <rel-trace> --symbols engine/page/core.symbols.json --json`
    // run from `dir`, proving repo-root-relative paths resolve cleanly without needing $PWD/.
    const traceDir = join(dir, 'traces', 'run.trace')
    const symDir = join(dir, 'engine', 'page')
    mkdirSync(symDir, { recursive: true })

    // A minimal 10-frame trace with clock marks and one wasm-function[2] frame.
    writeTraceFixture(traceDir, { functionName: 'wasm-function[2]', url: 'http://127.0.0.1/core.wasm', lineNumber: 0, columnNumber: 64 })
    writeFileSync(
      join(symDir, 'core.symbols.json'),
      JSON.stringify({
        format: SYMBOLS_FORMAT,
        version: SYMBOLS_VERSION,
        source: 'core.wasm',
        sha256: '0'.repeat(64),
        importedFunctions: 2,
        total: 1,
        named: 1,
        verified: null,
        functions: [
          {
            index: 2,
            offset: 64,
            size: 40,
            hash: 'a'.repeat(64),
            name: 'village_core::bay::query::heroes_at',
            full: 'village_core::bay::query::heroes_at',
            raw: 'heroes_at',
          },
        ],
      }),
    )

    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm'
    const npmRes = spawnSync(
      npmCmd,
      ['--prefix', join(REPO_ROOT, 'engine'), 'run', '-s', 'perf', '--', 'autopsy', 'traces/run.trace', '--symbols', 'engine/page/core.symbols.json', '--inclusive', '--json'],
      { cwd: dir, encoding: 'utf8' },
    )
    assert.equal(npmRes.status, 0, `npm run -s perf autopsy failed:\nstdout: ${npmRes.stdout}\nstderr: ${npmRes.stderr}`)
    const autopsyReport = JSON.parse(npmRes.stdout)
    assert.equal(autopsyReport.format, 'voxelwright-autopsy')
    assert.equal(autopsyReport.symbols.file, 'engine/page/core.symbols.json')
    assert.equal(autopsyReport.symbols.profiled, '1 / 1')
    assert.ok(
      autopsyReport.profileSummary.topSelf.some((r) => r.name === 'village_core::bay::query::heroes_at'),
      'expected symbolized wasm function name from caller-relative --symbols path',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('[Suggestion #9] cli.mjs async spawn preserves exit codes and 128 + signalCode on signal termination', async () => {
  const out = { text: '', write(s) { this.text += s } }
  const err = { text: '', write(s) { this.text += s } }

  const exitCode = await runCli(['ab', 'judge', 'x.json'], {
    spawn: () => {
      const ee = new EventEmitter()
      ee.kill = () => {}
      queueMicrotask(() => ee.emit('exit', 2, null))
      return ee
    },
    stdout: out,
    stderr: err,
  })
  assert.equal(exitCode, 2)

  const sigCode = await runCli(['ab', 'judge', 'x.json'], {
    spawn: () => {
      const ee = new EventEmitter()
      ee.kill = () => {}
      queueMicrotask(() => ee.emit('exit', null, 'SIGTERM'))
      return ee
    },
    stdout: out,
    stderr: err,
  })
  assert.equal(sigCode, 143) // 128 + 15 (SIGTERM)
})

await test('[Suggestion #7] scanCeilings validates bad targets and missing files upfront before running GPU/ISA probes', async () => {
  const t0 = performance.now()
  await assert.rejects(
    () => scanCeilings({ isa: true, targets: '{"badTarget": 5}' }),
    /unknown target key/,
  )
  await assert.rejects(
    () => scanCeilings({ isa: true, mem: '/tmp/definitely-does-not-exist-vw-999.json' }),
    /--mem file not found/,
  )
  await assert.rejects(
    () => scanCeilings({ isa: true, autopsy: '/tmp/definitely-does-not-exist-vw-999' }),
    /--autopsy path not found/,
  )
  // Upfront validation must fail in < 200 ms without ever running shader-isa!
  assert.ok(performance.now() - t0 < 500, 'upfront validation should fail immediately before launching ISA')
})

await test('cli.mjs dispatches ab presets --json and ceilings fuse --json end-to-end', () => {
  const abRes = spawnSync(process.execPath, [CLI, 'ab', 'presets', '--json'], { cwd: REPO_ROOT, encoding: 'utf8' })
  assert.equal(abRes.status, 0, abRes.stderr)
  const presets = JSON.parse(abRes.stdout)
  assert.ok(Array.isArray(presets) && presets.length >= 1)

  const dir = mkdtempSync(join(tmpdir(), 'vw-ceilings-test-'))
  try {
    const isaFile = join(dir, 'isa.json')
    const memFile = join(dir, 'mem.json')
    const outDir = join(dir, 'out')
    writeFileSync(isaFile, JSON.stringify(makeIsaFixture()))
    writeFileSync(memFile, JSON.stringify(makeMemLedgerFixture()))

    const fuseRes = spawnSync(
      process.execPath,
      [CLI, 'ceilings', 'fuse', '--isa', isaFile, '--mem', memFile, '--out', outDir, '--json'],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    )
    assert.equal(fuseRes.status, 0, fuseRes.stderr)
    const parsed = JSON.parse(fuseRes.stdout)
    assert.equal(parsed.schema, CEILINGS_SCHEMA)
    assert.deepEqual(parsed.domainsAnalyzed, ['gpu-isa', 'memory'])
    assert.ok(existsSync(join(outDir, 'ceilings.json')))
    assert.ok(existsSync(join(outDir, 'ceilings.md')))
    assert.match(readFileSync(join(outDir, 'ceilings.md'), 'utf8'), /bay:readCooked/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('ceilings.mjs --out guard rejects file paths and existing files upfront (exit 2) while allowing valid and legacy directories (#2883)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-ceilings-out-guard-'))
  try {
    // Pure validator checks
    for (const empty of ['', '   ']) {
      assert.throws(() => validateOutDir(empty), (err) => err.exitCode === 2 && /non-empty directory path/.test(err.message))
    }
    const jsonOut = join(dir, 'ceilings-base.json')
    const mdOut = join(dir, 'report.md')
    const txtOut = join(dir, 'summary.TXT')
    const stackedOut = join(dir, 'foo.md.json')
    const dotSlashOut = `${dir}/foo.json/.`
    const relDotSlashOut = 'foo.json/.'
    const spaceExtOut = join(dir, ' .json')
    const relSpaceExtOut = ' .json'
    const relNestedSpaceOut = 'nested/ .json'
    for (const [badInput, expectedSuggestion] of [
      [jsonOut, join(dir, 'ceilings-base')],
      [mdOut, join(dir, 'report')],
      [txtOut, join(dir, 'summary')],
      [stackedOut, join(dir, 'foo')],
      [dotSlashOut, join(dir, 'foo')],
      [relDotSlashOut, 'foo'],
      [spaceExtOut, join(dir, 'ceilings')],
      [relSpaceExtOut, 'ceilings'],
      [relNestedSpaceOut, join('nested', 'ceilings')],
    ]) {
      let thrown = null
      try {
        validateOutDir(badInput)
      } catch (err) {
        thrown = err
      }
      assert.ok(thrown, `expected validateOutDir(${JSON.stringify(badInput)}) to throw`)
      assert.equal(thrown.exitCode, 2)
      assert.match(thrown.message, /not a file path/)
      assert.ok(
        thrown.message.includes(`--out "${expectedSuggestion}"`),
        `expected suggestion --out "${expectedSuggestion}" in: ${thrown.message}`,
      )
      // Every suggested directory must itself pass validateOutDir!
      assert.doesNotThrow(() => validateOutDir(expectedSuggestion), `suggested --out "${expectedSuggestion}" must itself be valid`)
    }

    // Existing regular file rejected with exitCode 2
    const existingFile = join(dir, 'already-a-file')
    writeFileSync(existingFile, 'hello')
    assert.throws(
      () => validateOutDir(existingFile),
      (err) => err.exitCode === 2 && /not an existing file/.test(err.message),
    )

    // Existing legacy directory ending in .json is allowed
    const legacyDir = join(dir, 'legacy-ceilings.json')
    mkdirSync(legacyDir)
    assert.equal(validateOutDir(legacyDir), legacyDir)

    // Valid non-existent directory path passes without creating it
    const freshDir = join(dir, 'fresh-out')
    assert.equal(validateOutDir(freshDir), freshDir)
    assert.equal(existsSync(freshDir), false)

    // scanCeilings fails fast BEFORE spawning any GPU/frame-lab process and creates no folder
    let spawned = false
    await assert.rejects(
      () => scanCeilings({ frameVis: true, out: jsonOut, _spawn: () => { spawned = true; throw Error('should not spawn') } }),
      (err) => err.exitCode === 2 && /not a file path/.test(err.message),
    )
    assert.equal(spawned, false)
    assert.equal(existsSync(jsonOut), false)

    // fuseFiles fails fast BEFORE reading input files and creates no folder
    assert.throws(
      () => fuseFiles({ isa: join(dir, 'missing-isa.json'), out: mdOut }),
      (err) => err.exitCode === 2 && /not a file path/.test(err.message),
    )
    assert.equal(existsSync(mdOut), false)

    // CLI subprocess checks: scan --isa --out foo.json / foo.md exit 2 without creating dir or running ISA
    const isaFile = join(dir, 'isa.json')
    writeFileSync(isaFile, JSON.stringify(makeIsaFixture()))

    for (const [badOut, expectedSuggestion] of [
      [jsonOut, join(dir, 'ceilings-base')],
      [mdOut, join(dir, 'report')],
    ]) {
      const res = spawnSync(process.execPath, [CEILINGS_CLI, 'scan', '--isa', '--out', badOut], { cwd: REPO_ROOT, encoding: 'utf8' })
      assert.equal(res.status, 2, `expected exit 2 for --out ${badOut}, got ${res.status}: ${res.stderr}`)
      assert.match(res.stderr, /--out expects a directory/)
      assert.ok(res.stderr.includes(`--out "${expectedSuggestion}"`), `missing suggestion in stderr: ${res.stderr}`)
      assert.equal(existsSync(badOut), false, `must not create directory ${badOut}`)
    }

    const fileRes = spawnSync(
      process.execPath,
      [CEILINGS_CLI, 'fuse', '--isa', isaFile, '--out', existingFile],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    )
    assert.equal(fileRes.status, 2, `expected exit 2 for existing file --out, got ${fileRes.status}: ${fileRes.stderr}`)
    assert.match(fileRes.stderr, /not an existing file/)

    // Valid directory and existing legacy .json directory both work cleanly via CLI
    for (const okOut of [freshDir, legacyDir]) {
      const okRes = spawnSync(
        process.execPath,
        [CEILINGS_CLI, 'fuse', '--isa', isaFile, '--out', okOut, '--json'],
        { cwd: REPO_ROOT, encoding: 'utf8' },
      )
      assert.equal(okRes.status, 0, okRes.stderr)
      assert.ok(existsSync(join(okOut, 'ceilings.json')))
      assert.ok(existsSync(join(okOut, 'ceilings.md')))
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('ceilings.mjs unknown command exits 2 and empty fuse exits non-zero', () => {
  const bad = spawnSync(process.execPath, [CEILINGS_CLI, 'nope'], { cwd: REPO_ROOT, encoding: 'utf8' })
  assert.equal(bad.status, 2)
  const emptyFuse = spawnSync(process.execPath, [CEILINGS_CLI, 'fuse'], { cwd: REPO_ROOT, encoding: 'utf8' })
  assert.notEqual(emptyFuse.status, 0)
  assert.match(emptyFuse.stderr, /requires at least one domain input/)
})

await test('ceilings.mjs scan parses and forwards --size and --dist to frame-lab.mjs and validates them upfront', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-ceilings-dist-'))
  try {
    const parsed = parseCliArgs(['scan', '--frame-vis', '--size', '1920x1080', '--dist', dir])
    assert.equal(parsed.command, 'scan')
    assert.equal(parsed.opts.size, '1920x1080')
    assert.equal(parsed.opts.dist, dir)

    const defaultArgs = buildFrameLabAblateArgs({ pass: 'march-vis', preset: 'vis-lobes' })
    assert.ok(defaultArgs.includes('--view'))
    assert.equal(defaultArgs[defaultArgs.indexOf('--view') + 1], 'clay-wide')
    assert.equal(defaultArgs.includes('--size'), false)
    assert.equal(defaultArgs.includes('--dist'), false)

    const forwardedArgs = buildFrameLabAblateArgs({ pass: 'march-shade', preset: 'shade-flags', size: '1920x1080', dist: dir })
    assert.equal(forwardedArgs[forwardedArgs.indexOf('--size') + 1], '1920x1080')
    assert.equal(forwardedArgs[forwardedArgs.indexOf('--dist') + 1], dir)

    await assert.rejects(() => scanCeilings({ frameVis: true, size: 'bogus' }), /--size must be WxH/)
    await assert.rejects(() => scanCeilings({ frameVis: true, dist: join(dir, 'nope') }), /--dist path not found/)

    // Verify scanCeilings actually passes --size and --dist to the spawned frame-lab process.
    const seenArgs = []
    const mockSpawn = (_exe, args) => {
      seenArgs.push(args)
      const ee = new EventEmitter()
      ee.stdout = new EventEmitter()
      ee.kill = () => {}
      const fakeOut = JSON.stringify({
        frame: { view: 'clay-wide', width: 1920, height: 1080, scale: 1, passes: [{ label: 'march-vis-coarse' }] },
        clockDriftWarning: null,
        rows: [
          { name: 'unchanged', baseMs: 4.0, candMs: 4.0, medianSavedMs: 0.0, savedPct: 0 },
          { name: 'no-MIRRORS', baseMs: 4.0, candMs: 3.0, medianSavedMs: 1.0, savedPct: 25 },
        ],
      })
      queueMicrotask(() => {
        ee.stdout.emit('data', Buffer.from(fakeOut))
        ee.emit('close', 0, null)
      })
      return ee
    }
    const report = await scanCeilings({ frameVis: true, size: '1920x1080', dist: dir, _spawn: mockSpawn })
    assert.equal(seenArgs.length, 1)
    assert.equal(seenArgs[0][seenArgs[0].indexOf('--view') + 1], 'clay-wide')
    assert.equal(seenArgs[0][seenArgs[0].indexOf('--size') + 1], '1920x1080')
    assert.equal(seenArgs[0][seenArgs[0].indexOf('--dist') + 1], dir)
    assert.equal(report.leaderboards.gpuAblation[0].target, 'march-vis/no-MIRRORS')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('scanCeilings forwards --dist to the autopsy, so minified bundle culprits get snippets and no "pass --dist" warning (#3004)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-ceilings-autopsy-dist-'))
  try {
    const dist = join(dir, 'dist-sf'), trace = join(dir, 'run.trace'), out = join(dir, 'out')
    const script = 'assets/c-chunk-869f9fc7.js', code = 'const a=1;function Ve(){for(let i=0;i<9;i++);return a}'
    mkdirSync(join(dist, 'assets'), { recursive: true })
    writeFileSync(join(dist, script), code)
    const callFrame = { functionName: 'Ve', url: `http://127.0.0.1:4173/${script}`, lineNumber: 0, columnNumber: code.indexOf('Ve(){') }
    writeTraceFixture(trace, callFrame, { frames: 40, slow: [14, 28] })
    const scan = async (options) => {
      await scanCeilings({ autopsy: trace, out, ...options })
      const raw = JSON.parse(readFileSync(join(out, 'raw-autopsy.json'), 'utf8'))
      const { culprits } = raw.diagnosis
      return { raw, hints: raw.warnings.filter((w) => w.includes('--dist')), snippets: culprits.flatMap((c) => [c.snippet, c.hotspot?.snippet]).filter(Boolean) }
    }

    // The same trace without --dist does hint: the silence below comes from the forwarded folder.
    const without = await scan({})
    assert.equal('dist' in without.raw.files, false)
    assert.deepEqual(without.snippets, [])
    assert.equal(without.hints.length, 1)
    assert.match(without.hints[0], /pass --dist/)

    const given = await scan({ dist })
    assert.equal(given.raw.files.dist, dist)
    assert.deepEqual(given.hints, [])
    assert.ok(given.snippets.some((s) => s.includes('▸Ve(){for(let i=0')), `expected a snippet of the bundle, got ${JSON.stringify(given.snippets)}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('a heavy shader of any engine pass points back at that pass and pipeline, and --isa-pass takes them all (#2883)', async () => {
  const heavy = (pass, label, source = `${pass}/${label}`) => ({ pass, label, source, stage: 'compute', entryPoint: 'main',
    primary: { registers: 200, localMemoryBytes: 64, estimatedOccupancyPct: 12.5 } })
  const next = (isa) => fuseCeilings({ isa }).opportunities[0].nextCommand
  assert.equal(next(heavy('gi', 'gi-trace')), 'node engine/perf/cli.mjs isa --pass gi --pipeline gi-trace --json')
  assert.equal(next(heavy('far', 'far cull draws')), "node engine/perf/cli.mjs isa --pass far --pipeline 'far cull draws' --json")
  assert.equal(next(heavy('shader', 'main', '/tmp/a.wgsl')), 'node engine/perf/cli.mjs isa --pass all --json')
  assert.equal(next(heavy('glow', "it's $(x)")), "node engine/perf/cli.mjs isa --pass glow --pipeline 'it'\\''s $(x)' --json")
  const help = spawnSync(process.execPath, [CEILINGS_CLI, '--help'], { encoding: 'utf8' }).stdout
  assert.ok(help.includes(ENGINE_PASSES.join(', ')), help)
  await assert.rejects(scanCeilings({ isa: true, isaPass: 'water' }), /unknown --isa-pass "water"; expected one of: all, .*pagedCascadeMips/)
})

await test('a heavy shader of a --from-frame report points back at its capture, never at a pass called frame (#2883)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-ceilings frame-'))
  try {
    // A real report of the real tool: only the driver's part is faked.
    const file = join(dir, 'frame.json')
    const code = '@compute @workgroup_size(1) fn main() {}'
    const pipe = (label) => ({ label, shaders: [label], entries: ['main'], constants: {}, stages: [{ stage: 'compute', entryPoint: 'main', code, constants: {} }] })
    const heavy = { registers: 200, localMemoryBytes: 64, estimatedOccupancyPct: 12.5 }
    const inspectWgsl = async (_wgsl, { stage, entryPoint }) => ({ stage, entryPoint, primary: heavy, executables: [heavy] })
    for (const labels of [['march-shade'], ['march-shade', "far (it's cull)"]]) {
      writeFileSync(file, JSON.stringify({ passes: labels.map((label) => ({ label, dispatches: 1, draws: 0, pipelines: [pipe(label)] })) }))
      const isa = JSON.parse(JSON.stringify(await inspectFromFrame(file, { inspectWgsl })))
      const commands = fuseCeilings({ isa }).opportunities.map((o) => o.nextCommand).sort()
      assert.deepEqual(commands, labels.map((label) =>
        `node engine/perf/cli.mjs isa --from-frame '${file}' --pipeline ${label === 'march-shade' ? label : "'far (it'\\''s cull)'"} --stage compute --json`).sort())
    }
    // A render pipeline has two stages, and the command of each inspects that one.
    const both = '@vertex fn vs() -> @builtin(position) vec4f { return vec4f(); }\n@fragment fn fs() -> @location(0) vec4f { return vec4f(); }'
    writeFileSync(file, JSON.stringify({ passes: [{ label: 'puffs', dispatches: 0, draws: 1, pipelines: [{ label: 'puffs', shaders: ['puffs'], entries: ['vs', 'fs'], constants: {},
      stages: [['vertex', 'vs'], ['fragment', 'fs']].map(([stage, entryPoint]) => ({ stage, entryPoint, code: both, constants: {} })) }] }] }))
    for (const [stage, entryPoint] of [['vertex', 'vs'], ['fragment', 'fs']]) {
      const isa = await inspectFromFrame(file, { inspectWgsl, stage })
      const command = fuseCeilings({ isa }).opportunities[0].nextCommand
      assert.equal(command, `node engine/perf/cli.mjs isa --from-frame '${file}' --pipeline puffs --stage ${stage} --json`)
      assert.equal((await inspectFromFrame(file, { inspectWgsl, pipeline: 'puffs', stage: /--stage (\w+)/.exec(command)[1] })).entryPoint, entryPoint)
    }
    // A report that does not know its stage asks for none.
    const vague = { ...await inspectFromFrame(file, { inspectWgsl }), stage: 'unknown' }
    assert.equal(fuseCeilings({ isa: vague }).opportunities[0].nextCommand, `node engine/perf/cli.mjs isa --from-frame '${file}' --pipeline puffs --json`)
    // Without its capture there is nothing to point at, and `--pass frame` would be refused.
    const bare = { pass: 'frame', label: 'march-shade', source: 'frame/march-shade', stage: 'compute', entryPoint: 'main', primary: heavy }
    assert.equal(fuseCeilings({ isa: bare }).opportunities[0].nextCommand, 'node engine/perf/cli.mjs isa --pass all --json')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('extractIsa ranks all live marchVis entries with per-entry nextCommand and moves fallback cs_vis to skippedOrLowValue', () => {
  const mkPipe = (entryPoint, role, regs, occ, labelOverride) => ({
    label: labelOverride ?? `marchVis:${entryPoint}`,
    role,
    source: `marchVis/${labelOverride ?? `marchVis:${entryPoint}`}`,
    device: 'NVIDIA GeForce RTX 4090',
    driver: 'NVIDIA 620.85.02',
    stage: 'compute',
    entryPoint,
    primary: {
      name: 'CS',
      stages: 'compute',
      subgroupSize: 32,
      registers: regs,
      vgprs: regs,
      localMemoryBytes: 0,
      spillCount: null,
      instructionCount: 10000,
      instructionCountSource: 'binarySize/16',
      binarySizeBytes: 160000,
      occupancyPct: null,
      estimatedOccupancyPct: occ,
    },
  })
  const multiVisIsa = {
    pass: 'marchVis',
    device: 'NVIDIA GeForce RTX 4090',
    driver: 'NVIDIA 620.85.02',
    pipelines: [
      mkPipe('cs_vis_coarse', 'live', 168, 25),
      mkPipe('cs_vis_edges', 'live', 168, 25),
      mkPipe('cs_vis_edges', 'live', 128, 33.3, 'marchVis:cs_vis_edges:panes'),
      mkPipe('cs_vis_flat', 'live', 128, 33.3),
      mkPipe('cs_vis_near', 'live', 128, 33.3),
      mkPipe('cs_vis_walls', 'live', 128, 33.3),
      mkPipe('cs_vis', 'fallback', 168, 25),
    ],
  }
  const rep = fuseCeilings({ isa: multiVisIsa })
  const byTarget = Object.fromEntries(rep.leaderboards.gpuIsa.map((o) => [o.target, o]))
  assert.ok(byTarget['marchVis:cs_vis_coarse'])
  assert.ok(byTarget['marchVis:cs_vis_edges'])
  assert.ok(byTarget['marchVis:cs_vis_edges:panes'])
  assert.ok(byTarget['marchVis:cs_vis_flat'])
  assert.ok(byTarget['marchVis:cs_vis_near'])
  assert.ok(byTarget['marchVis:cs_vis_walls'])
  assert.equal(Boolean(byTarget['marchVis:cs_vis']), false, 'fallback cs_vis should not clutter Pareto rows when live entries are present')
  for (const o of rep.leaderboards.gpuIsa) {
    assert.equal(o.details.role, 'live')
    assertValidNextCommand(o.nextCommand)
  }
  // Each live marchVis entry maps to its own specific pass label instead of collapsing to march-vis.
  assert.match(byTarget['marchVis:cs_vis_coarse'].nextCommand, /--pass march-vis-coarse --preset vis-lobes/)
  assert.match(byTarget['marchVis:cs_vis_edges'].nextCommand, /--pass march-vis-edges --preset vis-lobes/)
  assert.match(byTarget['marchVis:cs_vis_edges:panes'].nextCommand, /--pass march-vis-panes --preset vis-lobes/)
  assert.match(byTarget['marchVis:cs_vis_flat'].nextCommand, /--pass march-vis-flat --preset vis-lobes/)
  assert.match(byTarget['marchVis:cs_vis_near'].nextCommand, /frame bench --pass march-vis-near/)
  assert.match(byTarget['marchVis:cs_vis_walls'].nextCommand, /frame bench --pass march-vis-walls/)

  const skippedFallback = rep.skippedOrLowValue.find((s) => s.target === 'marchVis:cs_vis')
  assert.ok(skippedFallback, 'expected fallback cs_vis in skippedOrLowValue')
  assert.equal(skippedFallback.role, 'fallback')
  assert.match(skippedFallback.reason, /fallback entry.*superseded by live marchVis/)

  // When ONLY fallback cs_vis is inspected, it remains in opportunities clearly tagged as fallback.
  const fallbackOnly = fuseCeilings({ isa: { pass: 'marchVis', ...mkPipe('cs_vis', 'fallback', 168, 25) } })
  assert.equal(fallbackOnly.leaderboards.gpuIsa.length, 1)
  assert.equal(fallbackOnly.leaderboards.gpuIsa[0].details.role, 'fallback')
  assert.match(fallbackOnly.leaderboards.gpuIsa[0].caveat, /\[fallback\]/)
})

console.log('=== Live RTX 4090 Smoke Test: scanCeilings({ isa: true }) ===')

let hasVulkanIsa = false
if (process.argv.includes('--unit')) { /* Skipped below. */ } else if (process.env.VW_HEAVY_CLASS === 'cpu') {
  console.log('  skip  live Vulkan --isa scan: VW_HEAVY_CLASS=cpu (run under heavy.ts gpu)')
} else try {
  const { findNaga, listDevices } = await import('./shader-isa.mjs')
  findNaga()
  const devs = listDevices()
  hasVulkanIsa = Array.isArray(devs?.devices) && devs.devices.some((d) => d.pipelineExecutableProperties)
} catch {
  hasVulkanIsa = false
}

await test('scanCeilings({ isa: true, out }) surfaces marchVis/marchShade ceilings and persists raw-isa.json', async () => {
  if (!hasVulkanIsa) return 'skip'
  const dir = mkdtempSync(join(tmpdir(), 'vw-ceilings-live-'))
  try {
    const t0 = performance.now()
    const report = await scanCeilings({ isa: true, out: dir })
    const elapsedMs = performance.now() - t0

    assert.equal(report.schema, CEILINGS_SCHEMA)
    assert.deepEqual(report.domainsAnalyzed, ['gpu-isa'])
    assert.ok(elapsedMs < 45_000, `live --isa scan took ${elapsedMs.toFixed(1)} ms (expected < 45000 ms)`)
    assert.ok(existsSync(join(dir, 'raw-isa.json')))
    assert.ok(existsSync(join(dir, 'ceilings.json')))
    assert.ok(existsSync(join(dir, 'ceilings.md')))

    // raw-isa.json covers every marchVis pipeline the engine has (live incl. panes + fallback) and all 3 marchShade variants.
    const rawIsa = JSON.parse(readFileSync(join(dir, 'raw-isa.json'), 'utf8'))
    const expectedVis = (await extractEnginePassShaders('marchVis')).length
    assert.ok(expectedVis >= 6, `expected at least 6 marchVis pipelines, got ${expectedVis}`)
    assert.equal(rawIsa.passes.marchVis.pipelines.length, expectedVis)
    assert.equal(rawIsa.passes.marchShade.pipelines.length, 3)

    // NVIDIA localMemoryBytes should be labeled uses-local-memory, not spilling (#10)
    assert.equal(report.targetGaps.isa.status, 'uses-local-memory')
    assert.equal(report.targetGaps.isa.spillingCount, 0)
    assert.ok(report.targetGaps.isa.localMemoryCount >= 1)

    const visOpps = report.opportunities.filter((o) => o.details?.pass === 'marchVis')
    const shadeOpp = report.opportunities.find((o) => o.details?.pass === 'marchShade')
    assert.ok(visOpps.length >= 2, `expected live marchVis ceilings, got ${visOpps.length}`)
    assert.ok(visOpps.every((o) => o.details.role === 'live'), 'only live marchVis entries should rank in top Pareto rows')
    assert.ok(visOpps.some((o) => o.target === 'marchVis:cs_vis_edges:panes' && /--pass march-vis-panes/.test(o.nextCommand)))
    assert.ok(visOpps.some((o) => o.target === 'marchVis:cs_vis_walls' && /--pass march-vis-walls/.test(o.nextCommand)))
    assert.ok(report.skippedOrLowValue.some((s) => s.target === 'marchVis:cs_vis' && s.role === 'fallback'))
    assert.ok(shadeOpp, 'expected marchShade register/occupancy ceiling in live ISA scan')
    assertValidNextCommand(visOpps[0].nextCommand)
    assertValidNextCommand(shadeOpp.nextCommand)
    assert.equal(visOpps[0].confidence, 'isa-static')
    assert.equal(shadeOpp.confidence, 'isa-static')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

console.log(`\nResults: ${passed} passed, ${skipped} skipped, ${failed} failed`)
if (failed > 0) process.exit(1)
