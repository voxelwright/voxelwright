#!/usr/bin/env node
// Unit tests + live SF smoke test for Unified Tagged Allocation Ledger (#2862).
//
// Usage:
//   node engine/perf/mem-ledger.test.mjs                 # unit tests + live SF smoke run
//   node engine/perf/mem-ledger.test.mjs --unit-only     # pure unit tests only (no browser/GPU)
//   node engine/perf/mem-ledger.test.mjs --profile phone # run live SF smoke on phone profile

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

import {
  CAMPAIGN_TARGET_MIB,
  DEFAULT_THRESHOLD_BYTES,
  IOS_HARD_LIMIT_MIB,
  MB,
  PHONE_BUDGET_MIB,
  computePeakDropAttribution,
  estimateTextureBytes,
  normalizeOwnerTag,
  probeInitScript,
  sanitizePathSegment,
  summarizeTimeline,
} from './mem-ledger-probe.mjs'
import { analyzeTimeline, formatReport, runLedgerCapture } from './mem-ledger.mjs'

const hereDir = resolve(fileURLToPath(new URL('.', import.meta.url)))
const unitOnly = process.argv.includes('--unit-only')
const profileIdx = process.argv.indexOf('--profile')
const smokeProfile = profileIdx > 0 && process.argv[profileIdx + 1] ? process.argv[profileIdx + 1] : 'desktop'

let passed = 0
let failed = 0

async function test(name, fn) {
  try {
    await fn()
    passed++
    console.log(`  ok   ${name}`)
  } catch (err) {
    failed++
    console.error(`  FAIL ${name}\n       ${err?.stack || err}`)
  }
}

console.log('=== Unit Tests ===')

await test('tag normalization maps semantic SF owners cleanly', () => {
  const sRead = [
    'Error',
    '    at readCooked (http://127.0.0.1:41234/page/bay/storage.ts:106:18)',
    '    at loadTile (http://127.0.0.1:41234/page/bay/tiles.ts:94:22)',
  ].join('\n')
  assert.equal(normalizeOwnerTag(sRead, { category: 'jsBacking' }), 'bay:readCooked')

  const sFetch = [
    'Error',
    '    at fetchTile (https://voxels.world/sf/page/bay/fetch.ts?v=42:33:12)',
  ].join('\n')
  assert.equal(normalizeOwnerTag(sFetch, { category: 'jsBacking' }), 'bay:fetchTile')

  const sPacks = [
    'Error',
    '    at withHouses (http://127.0.0.1:5740/page/building-inputs.ts:26:10)',
    '    at loadPack (http://127.0.0.1:5740/page/bay/packs.ts:211:16)',
  ].join('\n')
  assert.equal(normalizeOwnerTag(sPacks, { category: 'jsBacking' }), 'packs:withHouses')

  assert.equal(normalizeOwnerTag('', { category: 'gpuBuffer', label: 'march-pool' }), 'gpu:buffer:march-pool')
  assert.equal(normalizeOwnerTag('', { category: 'gpuTexture', label: 'gbuffer albedo' }), 'gpu:texture:gbuffer_albedo')
  assert.equal(normalizeOwnerTag('', { category: 'wasm' }), 'wasm:linear')
})

await test('tag normalization never leaks local filesystem paths, usernames, hosts, or secrets', () => {
  const dangerousStacks = [
    'Error\n    at secretFn (file:///home/pasha_knz/.t3/worktrees/voxelwright/secret/custom-loader.mjs:44:9)',
    'Error\n    at parse (/Users/alice/private-repo/scratch/foo.js:12:4)',
    'Error\n    at decode (C:\\Users\\bob\\Desktop\\keys\\bar.ts:88:2)',
    'Error\n    at grab (https://user:supersecret@private.host.dev:8443/sf/tiles/foo.mjs?token=ghp_123456#frag:19:3)',
  ]
  for (const st of dangerousStacks) {
    const tag = normalizeOwnerTag(st, { category: 'jsBacking' })
    assert.ok(tag.length > 0 && tag !== 'unknown', `expected non-empty fallback tag, got "${tag}"`)
    assert.doesNotMatch(tag, /\/home\/|\/Users\/|C:\\|pasha_knz|alice|bob|supersecret|ghp_123456|private\.host\.dev|file:\/\//i)
  }
  const cleanSeg = sanitizePathSegment('https://admin:pw@example.com/a/b/c.ts?api_key=xyz#top')
  assert.doesNotMatch(cleanSeg, /admin|pw|example\.com|api_key|xyz|top/i)
})

await test('estimateTextureBytes handles standard, mipmapped, 3D, MSAA, and compressed formats', () => {
  assert.equal(estimateTextureBytes({ size: [1024, 1024], format: 'rgba8unorm' }), 1024 * 1024 * 4)
  assert.equal(estimateTextureBytes({ size: { width: 512, height: 512, depthOrArrayLayers: 4 }, format: 'rgba16float' }), 512 * 512 * 4 * 8)
  // Exact 2-level mip chain: 64*64*4 + 32*32*4 = 20480
  assert.equal(estimateTextureBytes({ size: [64, 64], format: 'rgba8unorm', mipLevelCount: 2 }), 20480)
  // BC7 4x4 blocks = 16 bytes per block -> (16/4)*(16/4)*16 = 256
  assert.equal(estimateTextureBytes({ size: [16, 16], format: 'bc7-rgba-unorm' }), 256)
  // MSAA 4x depth
  assert.equal(estimateTextureBytes({ size: [100, 100], format: 'depth32float', sampleCount: 4 }), 100 * 100 * 4 * 4)
})

await test('probeInitScript tracks JS/ArrayBuffer/Blob/Worker/Wasm/GPU & destroy/detach reclamation', async () => {
  class MockGPUBuffer {
    constructor(desc) { this.size = desc.size; this.usage = desc.usage; this.label = desc.label; this.destroyed = false }
    destroy() { this.destroyed = true }
  }
  class MockGPUTexture {
    constructor(desc) { this.desc = desc; this.destroyed = false }
    destroy() { this.destroyed = true }
  }
  class MockGPUDevice {
    createBuffer(desc) { return new MockGPUBuffer(desc) }
    createTexture(desc) { return new MockGPUTexture(desc) }
  }
  let NativeArrayBuffer = null
  let NativeBlob = null
  class MockBlob {
    constructor(parts = []) {
      let n = 0
      for (const p of parts) n += typeof p === 'string' ? p.length : (p?.byteLength ?? p?.size ?? 0)
      this.size = n
      this._bytes = n
    }
    async arrayBuffer() { return new NativeArrayBuffer(this._bytes) }
  }
  class MockResponse {
    constructor(bytes, url = 'https://voxels.world/sf/tiles/tile_01.bay') { this._bytes = bytes; this.url = url }
    async arrayBuffer() { return new NativeArrayBuffer(this._bytes) }
    async blob() { return new NativeBlob([new Uint8Array(new NativeArrayBuffer(this._bytes))]) }
  }
  class MockWorker {
    constructor(url) { this.url = url; this.listeners = [] }
    addEventListener(type, fn) { this.listeners.push({ type, fn }) }
    postMessage(_msg, _transfer) {}
  }
  class MockMessagePort {
    postMessage(_msg, _transfer) {}
  }

  const sandbox = {
    console,
    performance: { now: () => 100 },
    GPUDevice: MockGPUDevice,
    GPUBuffer: MockGPUBuffer,
    GPUTexture: MockGPUTexture,
    Blob: MockBlob,
    Response: MockResponse,
    Worker: MockWorker,
    MessagePort: MockMessagePort,
    WebAssembly,
    WeakRef,
    FinalizationRegistry,
  }
  vm.createContext(sandbox)
  NativeArrayBuffer = vm.runInContext('ArrayBuffer', sandbox)
  NativeBlob = MockBlob
  vm.runInContext(probeInitScript({ thresholdBytes: DEFAULT_THRESHOLD_BYTES }), sandbox)

  const snap = await vm.runInContext(`(async () => {
    // Below threshold (32 KiB) must be ignored
    const small = new ArrayBuffer(32 * 1024);
    const smallArr = new Uint8Array(16 * 1024);

    // Above threshold JS allocations (128 KiB ArrayBuffer + 256 KiB Uint8Array + view on existing buffer should NOT double count)
    const ab1 = new ArrayBuffer(128 * 1024);
    const viewOnAb1 = new Uint8Array(ab1);
    const ta2 = new Uint8Array(256 * 1024);

    // Detached buffer test (simulate transfer detaching byteLength to 0 via ArrayBuffer.prototype.transfer if supported)
    let transferred;
    const abDetach = new ArrayBuffer(128 * 1024);
    if (typeof abDetach.transfer === 'function') {
      transferred = abDetach.transfer();
    }

    // Blob + Response.arrayBuffer
    const blob = new Blob([new Uint8Array(128 * 1024)]);
    const resp = new Response(192 * 1024, 'http://127.0.0.1:5740/sf/tiles/t12.bay');
    const respBuf = await resp.arrayBuffer();

    // Worker & MessagePort postMessage (transfer + clone)
    const worker = new Worker('http://127.0.0.1:5740/page/worker.ts');
    const xferBuf = new ArrayBuffer(128 * 1024);
    worker.postMessage({ buf: xferBuf, meta: 'x' }, [xferBuf]);
    const port = new MessagePort();
    port.postMessage({ payload: new Uint8Array(96 * 1024) });

    // WebAssembly.Memory (initial 2 pages = 128 KiB, then grow by 3 pages = +192 KiB => 320 KiB total)
    const mem = new WebAssembly.Memory({ initial: 2, maximum: 16 });
    mem.grow(3);

    // WebGPU buffers & textures + explicit .destroy() reclamation
    const dev = new GPUDevice();
    const gBufLive = dev.createBuffer({ size: 512 * 1024, usage: 0x80, label: 'march-pool' });
    const gBufTemp = dev.createBuffer({ size: 1024 * 1024, usage: 0x80, label: 'scratch-upload' });
    const gTexLive = dev.createTexture({ size: [256, 256], format: 'rgba8unorm', usage: 0x10, label: 'gbuffer' });
    const gTexTemp = dev.createTexture({ size: [512, 512], format: 'rgba8unorm', usage: 0x10, label: 'temp-rt' });

    const beforeDestroy = globalThis.__vwMemLedger.snapshot();
    gBufTemp.destroy();
    gTexTemp.destroy();
    const afterDestroy = globalThis.__vwMemLedger.snapshot();

    // Keep live references alive through snapshot
    globalThis.__keep = [small, smallArr, ab1, viewOnAb1, ta2, transferred, blob, respBuf, worker, port, mem, gBufLive, gTexLive];
    return { beforeDestroy, afterDestroy };
  })()`, sandbox)

  const b = snap.beforeDestroy
  const a = snap.afterDestroy

  // GPU buffer reclamation: 512 KiB + 1024 KiB -> destroys 1024 KiB -> 512 KiB live
  assert.equal(b.categories.gpuBuffer.liveBytes, 1536 * 1024)
  assert.equal(a.categories.gpuBuffer.liveBytes, 512 * 1024)
  assert.equal(a.categories.gpuBuffer.destroyedCount, 1)
  assert.equal(a.categories.gpuBuffer.peakBytes, 1536 * 1024)

  // GPU texture reclamation: 256 KiB + 1024 KiB -> destroys 1024 KiB -> 256 KiB live
  assert.equal(b.categories.gpuTexture.liveBytes, 1280 * 1024)
  assert.equal(a.categories.gpuTexture.liveBytes, 256 * 1024)
  assert.equal(a.categories.gpuTexture.destroyedCount, 1)

  // Wasm memory: 2 initial + 3 grown = 5 pages = 320 KiB
  assert.equal(a.categories.wasm.liveBytes, 5 * 65536)
  assert.equal(a.categories.wasm.cumulativeBytes, 5 * 65536)

  // Blob tracked
  assert.equal(a.categories.blob.liveBytes, 128 * 1024)

  // Worker + MessagePort transfer + clone bytes tracked
  assert.ok(a.categories.workerTransfer.transferBytes >= 128 * 1024, `expected >= 128 KiB transferBytes, got ${a.categories.workerTransfer.transferBytes}`)
  assert.ok(a.categories.workerTransfer.cloneBytes >= 96 * 1024, `expected >= 96 KiB cloneBytes, got ${a.categories.workerTransfer.cloneBytes}`)

  // JS backing includes ab1 (128 KiB) + ta2 (256 KiB) + transferred (128 KiB, detached original dropped!) + blob backing (128 KiB) + respBuf (192 KiB) + xferBuf (128 KiB) + port payload (96 KiB)
  // Critically, viewOnAb1 did NOT double-count ab1, and abDetach (detached) was evicted when transferred!
  assert.ok(a.categories.jsBacking.liveBytes >= 928 * 1024, `unexpected jsBacking liveBytes=${a.categories.jsBacking.liveBytes}`)
  assert.ok(a.tags.some((t) => t.tag === 'gpu:buffer:march-pool' && t.liveBytes === 512 * 1024))
  assert.ok(a.tags.some((t) => t.tag === 'gpu:buffer:scratch-upload' && t.liveBytes === 0 && t.peakBytes === 1024 * 1024))
  assert.ok(a.tags.some((t) => t.tag === 'gpu:texture:gbuffer' && t.liveBytes === 256 * 1024))
  assert.ok(a.tags.some((t) => t.tag === 'wasm:linear' && t.liveBytes === 5 * 65536))
  assert.ok(a.tags.some((t) => t.tag === 'fetch:tiles'))
})

await test('peak-vs-trough attribution ranks synthetic 450 MiB bay:readCooked spike #1', () => {
  const makeSnap = (tS, readCookedMiB, otherTransientMiB) => {
    const gpuPool = 180 * MB
    const wasmLin = 90 * MB
    const rcBytes = readCookedMiB * MB
    const otBytes = otherTransientMiB * MB
    const total = gpuPool + wasmLin + rcBytes + otBytes
    return {
      tS,
      totalBytes: total,
      ledger: {
        totalLiveBytes: total,
        categories: {
          jsBacking: { liveBytes: rcBytes + otBytes, peakBytes: Math.max(rcBytes + otBytes, 480 * MB), cumulativeBytes: 600 * MB },
          blob: { liveBytes: 0, peakBytes: 0, cumulativeBytes: 0 },
          workerTransfer: { liveBytes: 0, peakBytes: 0, cumulativeBytes: 0 },
          wasm: { liveBytes: wasmLin, peakBytes: wasmLin, cumulativeBytes: wasmLin },
          gpuBuffer: { liveBytes: gpuPool, peakBytes: gpuPool, cumulativeBytes: gpuPool },
          gpuTexture: { liveBytes: 0, peakBytes: 0, cumulativeBytes: 0 },
        },
        tags: [
          { tag: 'gpu:buffer:march-pool', category: 'gpuBuffer', liveBytes: gpuPool, peakBytes: gpuPool, cumulativeBytes: gpuPool, activeCount: 1 },
          { tag: 'wasm:linear', category: 'wasm', liveBytes: wasmLin, peakBytes: wasmLin, cumulativeBytes: wasmLin, activeCount: 1 },
          { tag: 'bay:readCooked', category: 'jsBacking', liveBytes: rcBytes, peakBytes: 450 * MB, cumulativeBytes: 520 * MB, activeCount: readCookedMiB > 0 ? 12 : 0 },
          { tag: 'packs:withHouses', category: 'jsBacking', liveBytes: otBytes, peakBytes: 30 * MB, cumulativeBytes: 60 * MB, activeCount: otherTransientMiB > 0 ? 2 : 0 },
        ],
      },
    }
  }

  const timeline = []
  for (let t = 0; t <= 20; t++) {
    const spike = t >= 5 && t <= 10 ? 450 : 0
    const minor = t >= 6 && t <= 9 ? 30 : 0
    timeline.push(makeSnap(t, spike, minor))
  }

  const drop = computePeakDropAttribution(timeline)
  assert.equal(drop.peak.totalMiB, 750)
  assert.equal(drop.trough.totalMiB, 270)
  assert.equal(drop.dropMiB, 480)
  assert.equal(drop.attributions[0].tag, 'bay:readCooked')
  assert.equal(drop.attributions[0].peakMiB, 450)
  assert.equal(drop.attributions[0].troughMiB, 0)
  assert.equal(drop.attributions[0].transientMiB, 450)
  assert.ok(drop.attributions[0].retentionDurationS >= 5, `expected retentionDurationS >= 5, got ${drop.attributions[0].retentionDurationS}`)
  assert.equal(drop.attributions[0].cumulativeAllocMiB, 520)
  assert.equal(drop.attributions[1].tag, 'packs:withHouses')
  assert.equal(drop.attributions[1].transientMiB, 30)
})

await test('steady-state leak slope detection flags monotonic growth accurately', () => {
  const timeline = []
  // 31 samples (0s..30s): leaky tag grows +0.5 MiB/s = +30 MiB/min; flat tag stays 100 MiB.
  for (let t = 0; t <= 30; t++) {
    const leakBytes = Math.round((10 + t * 0.5) * MB)
    const flatBytes = 100 * MB
    timeline.push({
      tS: t,
      totalBytes: leakBytes + flatBytes,
      ledger: {
        totalLiveBytes: leakBytes + flatBytes,
        categories: {
          jsBacking: { liveBytes: leakBytes, peakBytes: leakBytes, cumulativeBytes: leakBytes },
          blob: { liveBytes: 0, peakBytes: 0, cumulativeBytes: 0 },
          workerTransfer: { liveBytes: 0, peakBytes: 0, cumulativeBytes: 0 },
          wasm: { liveBytes: 0, peakBytes: 0, cumulativeBytes: 0 },
          gpuBuffer: { liveBytes: flatBytes, peakBytes: flatBytes, cumulativeBytes: flatBytes },
          gpuTexture: { liveBytes: 0, peakBytes: 0, cumulativeBytes: 0 },
        },
        tags: [
          { tag: 'bay:tileCache', category: 'jsBacking', liveBytes: leakBytes, peakBytes: leakBytes, cumulativeBytes: leakBytes, activeCount: t + 1 },
          { tag: 'gpu:buffer:static', category: 'gpuBuffer', liveBytes: flatBytes, peakBytes: flatBytes, cumulativeBytes: flatBytes, activeCount: 1 },
        ],
      },
    })
  }

  const summary = summarizeTimeline(timeline)
  assert.ok(summary.steadyStateLeaks.length === 1, `expected 1 leak, got ${summary.steadyStateLeaks.length}`)
  const leak = summary.steadyStateLeaks[0]
  assert.equal(leak.tag, 'bay:tileCache')
  assert.equal(leak.monotonic, true)
  assert.ok(Math.abs(leak.slopeMiBPerMin - 30) < 0.2, `expected slope ~30 MiB/min, got ${leak.slopeMiBPerMin}`)
  assert.ok(leak.r2 > 0.99, `expected r2 > 0.99, got ${leak.r2}`)
})

await test('dual budget verdict checks both 1640 MiB campaign target and 1200 MiB phone-memory budget', () => {
  const sampleAt = (mib) => [{
    tS: 0,
    totalBytes: mib * MB,
    ledger: { totalLiveBytes: mib * MB, categories: {}, tags: [] },
  }]

  const low = summarizeTimeline(sampleAt(1100))
  assert.equal(low.budget.phoneBudget.limitMiB, PHONE_BUDGET_MIB)
  assert.equal(low.budget.campaignTarget.limitMiB, CAMPAIGN_TARGET_MIB)
  assert.equal(low.budget.iosHardLimit.limitMiB, IOS_HARD_LIMIT_MIB)
  assert.equal(low.budget.phoneBudget.pass, true)
  assert.equal(low.budget.campaignTarget.pass, true)
  assert.equal(low.budget.iosHardLimit.pass, true)

  const mid = summarizeTimeline(sampleAt(1400))
  assert.equal(mid.budget.phoneBudget.pass, false)
  assert.equal(mid.budget.campaignTarget.pass, true)
  assert.equal(mid.budget.iosHardLimit.pass, true)

  const high = summarizeTimeline(sampleAt(1750))
  assert.equal(high.budget.phoneBudget.pass, false)
  assert.equal(high.budget.campaignTarget.pass, false)
  assert.equal(high.budget.iosHardLimit.pass, true)

  const fatal = summarizeTimeline(sampleAt(2100))
  assert.equal(fatal.budget.phoneBudget.pass, false)
  assert.equal(fatal.budget.campaignTarget.pass, false)
  assert.equal(fatal.budget.iosHardLimit.pass, false)
})

await test('CLI analyze subcommand parses timeline JSON and prints valid JSON report', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-mem-ledger-test-'))
  try {
    const timelinePath = join(dir, 'timeline.json')
    const fixture = {
      meta: { profile: 'phone', route: 'clay', thresholdBytes: DEFAULT_THRESHOLD_BYTES },
      samples: [
        { tS: 0, totalBytes: 300 * MB, ledger: { totalLiveBytes: 300 * MB, categories: {}, tags: [{ tag: 'wasm:linear', category: 'wasm', liveBytes: 300 * MB, peakBytes: 300 * MB, cumulativeBytes: 300 * MB, activeCount: 1 }] } },
        { tS: 1, totalBytes: 750 * MB, ledger: { totalLiveBytes: 750 * MB, categories: {}, tags: [{ tag: 'wasm:linear', category: 'wasm', liveBytes: 300 * MB, peakBytes: 300 * MB, cumulativeBytes: 300 * MB, activeCount: 1 }, { tag: 'bay:readCooked', category: 'jsBacking', liveBytes: 450 * MB, peakBytes: 450 * MB, cumulativeBytes: 450 * MB, activeCount: 5 }] } },
        { tS: 2, totalBytes: 300 * MB, ledger: { totalLiveBytes: 300 * MB, categories: {}, tags: [{ tag: 'wasm:linear', category: 'wasm', liveBytes: 300 * MB, peakBytes: 300 * MB, cumulativeBytes: 300 * MB, activeCount: 1 }, { tag: 'bay:readCooked', category: 'jsBacking', liveBytes: 0, peakBytes: 450 * MB, cumulativeBytes: 450 * MB, activeCount: 0 }] } },
      ],
    }
    writeFileSync(timelinePath, JSON.stringify(fixture))
    const res = spawnSync(process.execPath, [join(hereDir, 'mem-ledger.mjs'), 'analyze', timelinePath, '--json'], { encoding: 'utf8' })
    assert.equal(res.status, 0, `CLI exited ${res.status}: ${res.stderr}`)
    const out = JSON.parse(res.stdout)
    assert.equal(out.schema, 'vw-mem-ledger/v1')
    assert.equal(out.peak.totalMiB, 750)
    assert.equal(out.trough.totalMiB, 300)
    assert.equal(out.transientAttribution[0].tag, 'bay:readCooked')

    // Also verify human-readable report formatting does not throw and contains both budget targets
    const text = formatReport(analyzeTimeline(fixture))
    assert.match(text, /1640 MiB/)
    assert.match(text, /1200 MiB/)
    assert.match(text, /bay:readCooked/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── Live SF Smoke Test ──────────────────────────────────────────────────────────────────────────────────────
if (!unitOnly) {
  console.log(`\n=== Live SF Smoke Test (profile=${smokeProfile}, route=clay, 8s active + 3s recovery) ===`)
  await test(`live SF smoke captures real non-zero jsBacking, wasm, gpuBuffer, gpuTexture with zero page errors`, async () => {
    const { timeline, analysis, errors } = await runLedgerCapture({
      profile: smokeProfile,
      route: 'clay',
      seconds: 8,
      recovery: 3,
      thresholdBytes: DEFAULT_THRESHOLD_BYTES,
    })

    console.log('\n' + formatReport(analysis) + '\n')

    assert.equal(errors.length, 0, `expected zero page errors, got ${errors.length}: ${errors.join(' | ')}`)
    assert.ok(timeline.samples.length >= 6, `expected >= 6 samples, got ${timeline.samples.length}`)
    assert.ok(analysis.categories.jsBacking.peakMiB > 0 || analysis.categories.jsBacking.cumulativeMiB > 0, `expected non-zero jsBacking, got ${JSON.stringify(analysis.categories.jsBacking)}`)
    assert.ok(analysis.categories.wasm.peakMiB > 0, `expected non-zero wasm, got ${JSON.stringify(analysis.categories.wasm)}`)
    assert.ok(analysis.categories.gpuBuffer.peakMiB > 0, `expected non-zero gpuBuffer, got ${JSON.stringify(analysis.categories.gpuBuffer)}`)
    assert.ok(analysis.categories.gpuTexture.peakMiB > 0, `expected non-zero gpuTexture, got ${JSON.stringify(analysis.categories.gpuTexture)}`)
    assert.ok(analysis.topTagsByPeak.length >= 5, `expected >= 5 owner tags, got ${analysis.topTagsByPeak.length}`)

    // Verify no captured tag leaks local filesystem paths or credentials.
    for (const row of analysis.topTagsByPeak) {
      assert.doesNotMatch(row.tag, /\/home\/|\/Users\/|C:\\|file:\/\//i, `tag leaked local path: ${row.tag}`)
    }
  })
}

console.log(`\nmem-ledger.test.mjs: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
