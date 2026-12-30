#!/usr/bin/env node
// Unit tests + CLI dispatch tests + live RTX 4090 ISA smoke test for
// Unified Perf CLI (`cli.mjs`) & Counterfactual Pareto Ceiling Scanner (`ceilings*.mjs`) (#2862).
//
// Run: node engine/perf/ceilings.test.mjs

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CEILINGS_SCHEMA, DEFAULT_TARGETS, formatCeilings, fuseCeilings, mergeTargets } from './ceilings-lib.mjs'
import { scanCeilings } from './ceilings.mjs'
import { formatHelp, runCli, SUBCOMMANDS } from './cli.mjs'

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
    gpu: { source: 'frames', readings: 400, meanMs: 15.2, worstMs: 18.0, passes: [{ name: 'march-shade', meanMs: 9.2, worstMs: 10.5, onsetDeltaMs: 0.3 }] },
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

  // Every opportunity has required fields and valid confidence + nextCommand
  const validConfidence = new Set(['measured-ablation', 'causal-trace', 'retention-delta', 'isa-static', 'tape-replay'])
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
    assert.ok(o.nextCommand.startsWith('node engine/perf/cli.mjs '), `bad nextCommand: ${o.nextCommand}`)
    if (i > 0) {
      assert.ok(o.rankScore <= report.opportunities[i - 1].rankScore, 'opportunities must be sorted descending by rankScore')
    }
  }

  // GPU ablation: autopsy gpu meanMs = 15.2 ms -> gap to 82 fps (12.20) is 3.00 ms.
  // no-USE_GTAO saves 2.3 ms -> 76.7% of 82 fps gap.
  assert.equal(report.targetGaps.gpu.currentMs, 15.2)
  assert.equal(report.targetGaps.gpu.gapTo82Ms, 3)
  const gtao = report.leaderboards.gpuAblation.find((o) => o.target === 'march-shade/no-USE_GTAO')
  assert.ok(gtao)
  assert.equal(gtao.ceilingValue, 2.3)
  assert.equal(gtao.pctOfGap, 76.7)
  assert.equal(gtao.confidence, 'measured-ablation')
  assert.match(gtao.caveat, /ablations overlap/)

  // #2646 0.4 ms shader floor: no-USE_BRICK_SURFACE (0.25 ms) and no-USE_FOLIAGE_WARP (0.15 ms) must be in skippedOrLowValue
  assert.equal(report.opportunities.some((o) => o.target.includes('USE_BRICK_SURFACE')), false)
  assert.equal(report.opportunities.some((o) => o.target.includes('USE_FOLIAGE_WARP')), false)
  const skippedBrick = report.skippedOrLowValue.find((s) => s.target === 'march-shade/no-USE_BRICK_SURFACE')
  assert.ok(skippedBrick)
  assert.match(skippedBrick.reason, /#2646/)

  // ISA: marchShade:day (168 regs, 416B lmem, <=25% occ) ranks ahead of marchVis:cs_vis (168 regs, 0B lmem), puffs skipped
  assert.equal(report.leaderboards.gpuIsa.length, 2)
  assert.equal(report.leaderboards.gpuIsa[0].target, 'marchShade:day')
  assert.equal(report.leaderboards.gpuIsa[0].details.localMemoryBytes, 416)
  assert.equal(report.leaderboards.gpuIsa[1].target, 'marchVis:cs_vis')
  assert.ok(report.skippedOrLowValue.some((s) => s.target === 'puffs' && s.domain === 'gpu-isa'))

  // Autopsy: mean onset gap = 26.67 ms -> gapTo60Ms = 10.0 ms; flushSectorUploads +7.2 ms -> 72.0% of gap, missClass cpu-prev-carryover
  const flush = report.leaderboards.cpuAutopsy.find((o) => o.details.name === 'flushSectorUploads')
  assert.ok(flush)
  assert.equal(flush.pctOfGap, 72)
  assert.equal(flush.missClass, 'cpu-prev-carryover')
  const workerMsg = report.leaderboards.cpuAutopsy.find((o) => o.details.name === 'onWorkerMessage')
  assert.ok(workerMsg)
  assert.equal(workerMsg.missClass, 'off-tick-async')
  assert.ok(report.skippedOrLowValue.some((s) => s.id === 'autopsy:byOwner:minorHudTick'))

  // Memory: peak 1840 MiB -> gapToCampaignMiB = 200 MiB; bay:readCooked 220 MiB -> 110% of gap.
  // unattributed (190 MiB) MUST be excluded from opportunities and surfaced in diagnosticGaps!
  assert.equal(report.opportunities.some((o) => o.target.includes('unattributed')), false)
  const unattrGap = report.diagnosticGaps.find((d) => d.kind === 'unattributed-memory')
  assert.ok(unattrGap)
  assert.equal(unattrGap.value, 190)
  const readCooked = report.leaderboards.memory.find((o) => o.details.tag === 'bay:readCooked')
  assert.ok(readCooked)
  assert.equal(readCooked.pctOfGap, 110)
  const leak = report.leaderboards.memory.find((o) => o.domain === 'memory-leak')
  assert.ok(leak)
  assert.equal(leak.details.tag, 'debris:meshCache')
  assert.equal(leak.ceilingValue, 18)
  assert.ok(report.skippedOrLowValue.some((s) => s.id === 'mem:leak:audio:oscTemp'))

  // Tape: worst export max 18.33 ms -> gapToTickMs = 10.0 ms; bodies_blast spike 18.33 ms, bodies_advance p95 9.5 ms, bodies_words skipped
  const blast = report.leaderboards.workerTape.find((o) => o.target === 'bodies_blast')
  assert.ok(blast)
  assert.equal(blast.ceilingValue, 18.33)
  assert.equal(blast.confidence, 'tape-replay')
  assert.ok(report.skippedOrLowValue.some((s) => s.id === 'tape:bodies_words'))

  // Markdown formatting renders all sections cleanly
  const md = formatCeilings(report)
  assert.match(md, /# Perf Lab Counterfactual Pareto Ceilings — NVIDIA GeForce RTX 4090/)
  assert.match(md, /## Target Gap Accounting/)
  assert.match(md, /## Unified Pareto Frontier/)
  assert.match(md, /## Diagnostic Gaps/)
  assert.match(md, /## Skipped \/ Low-Value/)
})

await test('partial-input fusion works cleanly with only isa + autopsy and custom targets', () => {
  const report = fuseCeilings({
    isa: makeIsaFixture(),
    autopsy: makeAutopsyFixture(),
    targets: { frame60Ms: 11.11 },
  })
  assert.deepEqual(report.domainsAnalyzed, ['cpu-autopsy', 'gpu-isa'])
  assert.equal(report.targets.frame60Ms, 11.11)
  assert.equal(report.targets.gpu82Ms, DEFAULT_TARGETS.gpu82Ms)
  assert.equal(report.leaderboards.gpuAblation.length, 0)
  assert.equal(report.leaderboards.memory.length, 0)
  assert.equal(report.leaderboards.workerTape.length, 0)
  assert.ok(report.leaderboards.cpuAutopsy.length > 0)
  assert.ok(report.leaderboards.gpuIsa.length === 2)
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

  const gpuAutopsy = makeAutopsyFixture()
  gpuAutopsy.diagnosis.class = 'gpu-bound'
  gpuAutopsy.byOwner = []
  gpuAutopsy.byCaller = []
  gpuAutopsy.gpu = { source: 'frames', readings: 400, meanMs: 17.5, worstMs: 24, passes: [{ name: 'march-shade', meanMs: 11.2, worstMs: 15.0, onsetDeltaMs: 4.4 }] }
  const gpuRep = fuseCeilings({ autopsy: gpuAutopsy })
  assert.ok(gpuRep.opportunities.some((o) => o.missClass === 'gpu-bound' && o.target === 'gpu:march-shade' && o.ceilingValue === 4.4))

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

await test('cli.mjs --help / -h / help exits 0 and lists all 8 subcommands', () => {
  for (const arg of ['--help', '-h', 'help']) {
    const res = spawnSync(process.execPath, [CLI, arg], { cwd: REPO_ROOT, encoding: 'utf8' })
    assert.equal(res.status, 0, `${arg} should exit 0`)
    for (const sub of SUBCOMMANDS) {
      assert.ok(res.stdout.includes(sub.name), `help output missing subcommand ${sub.name}`)
    }
  }
  assert.match(formatHelp(), /npm --prefix engine run perf --/)
})

await test('cli.mjs unknown subcommand exits 2 with actual value, valid list, and --help hint', () => {
  const res = spawnSync(process.execPath, [CLI, 'bogus-cmd'], { cwd: REPO_ROOT, encoding: 'utf8' })
  assert.equal(res.status, 2)
  assert.match(res.stderr, /bogus-cmd/)
  assert.match(res.stderr, /isa, frame, autopsy, symbols, mem, tape, ab, ceilings, help/)
  assert.match(res.stderr, /--help/)
})

await test('cli.mjs preserves child exit code faithfully via mocked spawn', () => {
  const out = { text: '', write(s) { this.text += s } }
  const err = { text: '', write(s) { this.text += s } }
  const code = runCli(['ab', 'judge', 'x.json'], {
    spawn: () => ({ status: 2 }),
    stdout: out,
    stderr: err,
  })
  assert.equal(code, 2)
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

await test('ceilings.mjs unknown command exits 2 and empty fuse exits non-zero', () => {
  const bad = spawnSync(process.execPath, [CEILINGS_CLI, 'nope'], { cwd: REPO_ROOT, encoding: 'utf8' })
  assert.equal(bad.status, 2)
  const emptyFuse = spawnSync(process.execPath, [CEILINGS_CLI, 'fuse'], { cwd: REPO_ROOT, encoding: 'utf8' })
  assert.notEqual(emptyFuse.status, 0)
  assert.match(emptyFuse.stderr, /requires at least one domain input/)
})

console.log('=== Live RTX 4090 Smoke Test: scanCeilings({ isa: true }) ===')

let hasVulkanIsa = false
try {
  const { findNaga, listDevices } = await import('./shader-isa.mjs')
  findNaga()
  const devs = listDevices()
  hasVulkanIsa = Array.isArray(devs?.devices) && devs.devices.some((d) => d.pipelineExecutableProperties)
} catch {
  hasVulkanIsa = false
}

await test('scanCeilings({ isa: true }) surfaces marchVis and marchShade register/occupancy ceilings cleanly', async () => {
  if (!hasVulkanIsa) return 'skip'
  const t0 = performance.now()
  const report = await scanCeilings({ isa: true })
  const elapsedMs = performance.now() - t0

  assert.equal(report.schema, CEILINGS_SCHEMA)
  assert.deepEqual(report.domainsAnalyzed, ['gpu-isa'])
  assert.ok(elapsedMs < 15_000, `live --isa scan took ${elapsedMs.toFixed(1)} ms (expected < 15000 ms)`)

  const visOpp = report.opportunities.find((o) => o.details?.pass === 'marchVis')
  const shadeOpp = report.opportunities.find((o) => o.details?.pass === 'marchShade')
  assert.ok(visOpp, 'expected marchVis register/occupancy ceiling in live ISA scan')
  assert.ok(shadeOpp, 'expected marchShade register/occupancy ceiling in live ISA scan')
  assert.ok(visOpp.details.registers >= 128 || visOpp.details.estimatedOccupancyPct <= 25)
  assert.ok(shadeOpp.details.registers >= 128 || shadeOpp.details.localMemoryBytes > 0 || shadeOpp.details.estimatedOccupancyPct <= 25)
  assert.equal(visOpp.confidence, 'isa-static')
  assert.equal(shadeOpp.confidence, 'isa-static')
  assert.ok(report.scanMeta.durationMs < 15_000)
})

console.log(`\nResults: ${passed} passed, ${skipped} skipped, ${failed} failed`)
if (failed > 0) process.exit(1)
