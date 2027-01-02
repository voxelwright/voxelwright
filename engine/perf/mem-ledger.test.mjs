#!/usr/bin/env node
// Unit tests, browser worker CDP test, and live SF smoke test for Unified Tagged Allocation Ledger (#2862).
//
// Usage:
//   node engine/perf/mem-ledger.test.mjs                 # unit + browser worker test + live SF smoke
//   node engine/perf/mem-ledger.test.mjs --unit          # pure unit tests only (no browser/GPU); also --unit-only
//   node engine/perf/mem-ledger.test.mjs --profile phone # run live SF smoke on phone profile

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

import { BUDGET } from '../test/phone-memory.mjs'
import {
  CAMPAIGN_TARGET_MIB,
  DEFAULT_THRESHOLD_BYTES,
  IOS_HARD_LIMIT_MIB,
  MB,
  PHONE_BUDGET_MIB,
  computePeakDropAttribution,
  estimateTextureBytes,
  normalizeOwnerTag,
  parseThresholdBytes,
  probeInitScript,
  sanitizePathSegment,
  summarizeTimeline,
} from './mem-ledger-probe.mjs'
import {
  analyzeTimeline,
  combineSampleBytes,
  formatReport,
  resolveCaptureOptions,
  resolveDistDir,
  runLedgerCapture,
  sanitizeUrlForMeta,
} from './mem-ledger.mjs'

const hereDir = resolve(fileURLToPath(new URL('.', import.meta.url)))
const unitFlag = process.argv.some((a) => a === '--unit' || a === '--unit-only')
const unitOnly = unitFlag || process.env.VW_HEAVY_CLASS === 'cpu'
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

await test('budget constants match single-owner BUDGET in phone-memory.mjs', () => {
  assert.equal(PHONE_BUDGET_MIB, BUDGET.total)
  assert.equal(IOS_HARD_LIMIT_MIB, BUDGET.iphoneHardLimit)
  assert.equal(CAMPAIGN_TARGET_MIB, 1640)
})

await test('demolition routes (tower/shops) default to 50 rockets and 30s recovery while remaining overridable', () => {
  const tower = resolveCaptureOptions({ profile: 'phone', route: 'tower' })
  assert.equal(tower.rockets, 50)
  assert.equal(tower.recovery, 30)
  assert.equal(tower.seconds, 25)

  const shops = resolveCaptureOptions({ profile: 'phone', route: 'shops' })
  assert.equal(shops.rockets, 50)
  assert.equal(shops.recovery, 30)

  const clay = resolveCaptureOptions({ profile: 'phone', route: 'clay' })
  assert.equal(clay.rockets, 0)
  assert.equal(clay.recovery, 15)

  const def = resolveCaptureOptions({})
  assert.equal(def.rockets, 0)
  assert.equal(def.recovery, 15)

  const overridden = resolveCaptureOptions({ route: 'tower', seconds: 8, recovery: 2, rockets: 5 })
  assert.equal(overridden.seconds, 8)
  assert.equal(overridden.recovery, 2)
  assert.equal(overridden.rockets, 5)

  assert.throws(() => resolveCaptureOptions({ route: 'tower', rockets: -1 }), /invalid rockets/)
  assert.throws(() => resolveCaptureOptions({ route: 'tower', rockets: 1.5 }), /invalid rockets/)

  const badCli = spawnSync(process.execPath, [join(hereDir, 'mem-ledger.mjs'), 'run', '--route', 'tower', '--rockets=-1'], { encoding: 'utf8' })
  assert.equal(badCli.status, 2)
  assert.match(badCli.stderr, /invalid rockets/)

  const reportText = formatReport(analyzeTimeline({
    meta: { profile: 'phone', route: 'tower', rockets: 50, rocketsFired: 50, blasts: 48, recoverySeconds: 30 },
    samples: [{ tS: 0, totalBytes: 500 * MB, ledger: { totalLiveBytes: 500 * MB, categories: {}, tags: [] } }],
  }))
  assert.match(reportText, /rockets=50\/50/)
  assert.match(reportText, /blasts=48/)
  assert.match(reportText, /recovery=30s/)

  // Short-volley demolition runs (e.g. 4/50 fired) MUST be marked INCOMPLETE and NEVER PASS.
  const shortVolley = analyzeTimeline({
    meta: { profile: 'phone', route: 'tower', rockets: 50, rocketsFired: 4, blasts: 4, recoverySeconds: 30 },
    samples: [{ tS: 0, totalBytes: 500 * MB, ledger: { totalLiveBytes: 500 * MB, categories: {}, tags: [] } }],
  })
  assert.equal(shortVolley.budget.incompleteTotals, true)
  assert.equal(shortVolley.budget.phoneBudget.pass, null)
  assert.equal(shortVolley.budget.campaignTarget.pass, null)
  const shortText = formatReport(shortVolley)
  assert.match(shortText, /\[INCOMPLETE\]/)
  assert.match(shortText, /fired 4\/50 rockets/)
  assert.doesNotMatch(shortText, /\[PASS\]/)
})

await test('mem-ledger and demolition-memory resolve explicit --dist against caller cwd and fail closed when sf/index.html is missing (#2883)', async () => {
  const callerDir = mkdtempSync(join(tmpdir(), 'vw-dist-cwd-'))
  try {
    const builtDist = join(callerDir, 'engine', 'dist-sf')
    mkdirSync(join(builtDist, 'sf'), { recursive: true })
    writeFileSync(join(builtDist, 'sf', 'index.html'), '<!doctype html>')

    // Repo-root-relative `--dist engine/dist-sf` resolves against caller cwd, NOT engine/engine/dist-sf.
    const fakeEngineDir = join(callerDir, 'engine')
    assert.equal(resolveDistDir('engine/dist-sf', { cwd: callerDir, engineDir: fakeEngineDir }), builtDist)
    assert.equal(resolveDistDir(undefined, { cwd: callerDir, engineDir: fakeEngineDir }), join(fakeEngineDir, 'dist-sf'))

    // Explicit --dist lacking sf/index.html fails closed (never falls back to /city) before creating --out.
    const emptyDir = join(callerDir, 'empty-dist')
    mkdirSync(emptyDir, { recursive: true })
    assert.throws(
      () => resolveDistDir('empty-dist', { cwd: callerDir, engineDir: fakeEngineDir }),
      new RegExp(`--dist "empty-dist" is not a built SF folder \\(expected ${join(emptyDir, 'sf', 'index.html').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)`),
    )
    assert.throws(() => resolveDistDir('   ', { cwd: callerDir }), /--dist requires a built SF folder/)

    const outDir = join(callerDir, 'should-not-create')
    await assert.rejects(
      () => runLedgerCapture({ dist: emptyDir, out: outDir }),
      /--dist .* is not a built SF folder/,
    )
    assert.equal(existsSync(outDir), false)

    // CLI fail-closed check for mem-ledger.mjs run --dist <missing> (resolves relative to callerDir).
    const memBad = spawnSync(
      process.execPath,
      [join(hereDir, 'mem-ledger.mjs'), 'run', '--dist', 'empty-dist', '--out', outDir],
      { cwd: callerDir, encoding: 'utf8' },
    )
    assert.equal(memBad.status, 2, memBad.stderr)
    assert.match(memBad.stderr, /--dist "empty-dist" is not a built SF folder/)
    assert.ok(memBad.stderr.includes(join(emptyDir, 'sf', 'index.html')), memBad.stderr)
    assert.equal(existsSync(outDir), false)

    // CLI fail-closed check for demolition-memory.mjs --dist <missing> and empty --dist=.
    const demoScript = resolve(hereDir, '..', 'test', 'demolition-memory.mjs')
    const demoBad = spawnSync(
      process.execPath,
      [demoScript, '--scene', 'tower', '--dist', 'empty-dist'],
      { cwd: callerDir, encoding: 'utf8' },
    )
    assert.equal(demoBad.status, 2, demoBad.stderr)
    assert.match(demoBad.stderr, /--dist "empty-dist" is not a built SF folder/)
    assert.ok(demoBad.stderr.includes(join(emptyDir, 'sf', 'index.html')), demoBad.stderr)

    const demoEmpty = spawnSync(
      process.execPath,
      [demoScript, '--scene', 'tower', '--dist='],
      { cwd: callerDir, encoding: 'utf8' },
    )
    assert.equal(demoEmpty.status, 2, demoEmpty.stderr)
    assert.match(demoEmpty.stderr, /--dist requires a built SF folder/)
  } finally {
    rmSync(callerDir, { recursive: true, force: true })
  }
})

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

await test('Node AND browser tag sanitizers never leak usernames, hosts, blob URLs, or full paths', () => {
  const forbidden = /\/home\/|\/Users\/|\/var\/|\/run\/media\/|C:\\|pasha_knz|alice|bob|supersecret|ghp_123456|private\.host\.dev|file:\/\/|550e8400/i

  const dangerousStacks = [
    'Error\n    at secretFn (file:///home/pasha_knz/.t3/worktrees/voxelwright/secret/custom-loader.mjs:44:9)',
    'Error\n    at parse (/Users/alice/private-repo/scratch/foo.js:12:4)',
    'Error\n    at mount (/var/home/alice/foo.js:17:3)',
    'Error\n    at media (/run/media/alice/x.js:21:5)',
    'Error\n    at decode (C:\\Users\\bob\\Desktop\\keys\\bar.ts:88:2)',
    'Error\n    at grab (https://user:supersecret@private.host.dev:8443/sf/tiles/foo.mjs?token=ghp_123456#frag:19:3)',
    'Error\n    at blobFn (blob:https://private.host.dev/550e8400-e29b-41d4-a716-446655440000:10:2)',
  ]
  for (const st of dangerousStacks) {
    const tag = normalizeOwnerTag(st, { category: 'jsBacking' })
    assert.ok(tag.length > 0 && tag !== 'unknown', `expected non-empty fallback tag, got "${tag}"`)
    assert.doesNotMatch(tag, forbidden, `Node stack tag leaked sensitive data: "${tag}"`)
  }

  const dangerousLabels = [
    'cache /home/pasha_knz/x',
    'disk /var/home/alice/foo.js',
    'usb /run/media/alice/x.js',
    'blob:https://private.host.dev/550e8400-e29b-41d4-a716-446655440000',
    'win C:\\Users\\bob\\secret\\buf.bin',
  ]
  for (const label of dangerousLabels) {
    const tag = normalizeOwnerTag('', { category: 'gpuBuffer', label })
    assert.doesNotMatch(tag, forbidden, `Node label tag leaked sensitive data: "${tag}"`)
  }

  assert.equal(sanitizePathSegment('blob:https://private.host.dev/550e8400-e29b-41d4-a716-446655440000'), 'blob')
  assert.equal(sanitizeUrlForMeta('https://user:supersecret@private.host.dev:8443/sf/index.html?token=ghp_123456#top'), 'https://private.host.dev:8443/sf/index.html')

  // Verify browser copy inside probeInitScript produces identical privacy guarantees.
  class MockBuf { constructor(d) { this.d = d } destroy() {} }
  class MockDev { createBuffer(d) { return new MockBuf(d) } createTexture(d) { return new MockBuf(d) } }
  const sandbox = {
    console,
    performance: { now: () => 0 },
    GPUDevice: MockDev,
    GPUBuffer: MockBuf,
    GPUTexture: MockBuf,
    WeakRef,
    FinalizationRegistry,
  }
  vm.createContext(sandbox)
  vm.runInContext(probeInitScript({ thresholdBytes: DEFAULT_THRESHOLD_BYTES }), sandbox)
  const snap = vm.runInContext(`(() => {
    const dev = new GPUDevice();
    const keep = [
      dev.createBuffer({ size: 128 * 1024, usage: 1, label: 'cache /home/pasha_knz/x' }),
      dev.createBuffer({ size: 128 * 1024, usage: 1, label: 'disk /var/home/alice/foo.js' }),
      dev.createBuffer({ size: 128 * 1024, usage: 1, label: 'usb /run/media/alice/x.js' }),
      dev.createBuffer({ size: 128 * 1024, usage: 1, label: 'blob:https://private.host.dev/550e8400-e29b-41d4-a716-446655440000' }),
    ];
    globalThis.__keep = keep;
    return globalThis.__vwMemLedger.snapshot();
  })()`, sandbox)
  assert.ok(snap.tags.length >= 4)
  for (const t of snap.tags) {
    assert.doesNotMatch(t.tag, forbidden, `Browser tag leaked sensitive data: "${t.tag}"`)
  }
})

await test('estimateTextureBytes handles standard, 16-bit unorm, mipmapped, 3D, MSAA, and compressed formats', () => {
  assert.equal(estimateTextureBytes({ size: [1024, 1024], format: 'rgba8unorm' }), 1024 * 1024 * 4)
  assert.equal(estimateTextureBytes({ size: [256, 256], format: 'r16unorm' }), 256 * 256 * 2)
  assert.equal(estimateTextureBytes({ size: [256, 256], format: 'rgba16unorm' }), 256 * 256 * 8)
  assert.equal(estimateTextureBytes({ size: { width: 512, height: 512, depthOrArrayLayers: 4 }, format: 'rgba16float' }), 512 * 512 * 4 * 8)
  assert.equal(estimateTextureBytes({ size: [64, 64], format: 'rgba8unorm', mipLevelCount: 2 }), 20480)
  assert.equal(estimateTextureBytes({ size: [16, 16], format: 'bc7-rgba-unorm' }), 256)
  assert.equal(estimateTextureBytes({ size: [100, 100], format: 'depth32float', sampleCount: 4 }), 100 * 100 * 4 * 4)
})

await test('probeInitScript tracks JS/Blob/Worker/Wasm/GPU, sub-threshold GPU bucket, canvas, and clone deduplication', async () => {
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
    document: { querySelectorAll: () => [{ width: 100, height: 100 }] }, // 40,000 bytes canvas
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
    const small = new ArrayBuffer(32 * 1024);
    const ab1 = new ArrayBuffer(128 * 1024);
    const viewOnAb1 = new Uint8Array(ab1);
    const ta2 = new Uint8Array(256 * 1024);

    // Blob + Response.arrayBuffer
    const blob = new Blob([new Uint8Array(128 * 1024)]);
    const resp = new Response(192 * 1024, 'http://127.0.0.1:5740/sf/tiles/t12.bay');
    const respBuf = await resp.arrayBuffer();

    // Worker postMessage with two views onto the SAME backing buffer + a SharedArrayBuffer (must count backing once, SAB 0).
    const worker = new Worker('http://127.0.0.1:5740/page/worker.ts');
    const sharedBacked = new ArrayBuffer(100 * 1024);
    const sab = new SharedArrayBuffer(512 * 1024);
    const v1 = new Uint8Array(sharedBacked, 0, 50 * 1024);
    const v2 = new Uint8Array(sharedBacked, 50 * 1024, 50 * 1024);
    worker.postMessage({ v1, v2, sab });

    // WebAssembly.Memory (initial 2 pages + grow 3 pages = 5 pages = 320 KiB)
    const mem = new WebAssembly.Memory({ initial: 2, maximum: 16 });
    mem.grow(3);

    // WebGPU buffers & textures including sub-threshold (8 KiB) bucket + destroy reclamation
    const dev = new GPUDevice();
    const gBufSmall = dev.createBuffer({ size: 8 * 1024, usage: 0x40, label: 'uniform-small' });
    const gBufLive = dev.createBuffer({ size: 512 * 1024, usage: 0x80, label: 'march-pool' });
    const gBufTemp = dev.createBuffer({ size: 1024 * 1024, usage: 0x80, label: 'scratch-upload' });
    const gTexLive = dev.createTexture({ size: [256, 256], format: 'rgba8unorm', usage: 0x10, label: 'gbuffer' });
    const gTexTemp = dev.createTexture({ size: [512, 512], format: 'rgba8unorm', usage: 0x10, label: 'temp-rt' });

    const beforeDestroy = globalThis.__vwMemLedger.snapshot();
    gBufTemp.destroy();
    gTexTemp.destroy();
    const afterDestroy = globalThis.__vwMemLedger.snapshot();

    globalThis.__keep = [small, ab1, viewOnAb1, ta2, blob, respBuf, worker, sharedBacked, sab, mem, gBufSmall, gBufLive, gTexLive];
    return { beforeDestroy, afterDestroy };
  })()`, sandbox)

  const b = snap.beforeDestroy
  const a = snap.afterDestroy

  // GPU buffer accounting includes 8 KiB sub-threshold bucket cleanly
  assert.equal(b.categories.gpuBuffer.liveBytes, (512 + 1024 + 8) * 1024)
  assert.equal(a.categories.gpuBuffer.liveBytes, (512 + 8) * 1024)
  assert.equal(a.categories.gpuBuffer.subThresholdBytes, 8 * 1024)
  assert.equal(a.categories.gpuBuffer.destroyedCount, 1)
  assert.ok(a.tags.some((t) => t.tag === 'gpu:buffer:<sub-threshold>' && t.liveBytes === 8 * 1024))

  // GPU texture reclamation
  assert.equal(b.categories.gpuTexture.liveBytes, 1280 * 1024)
  assert.equal(a.categories.gpuTexture.liveBytes, 256 * 1024)
  assert.equal(a.categories.gpuTexture.destroyedCount, 1)

  // Canvas counted in totalLiveBytes; Blob tracked separately
  assert.equal(a.canvasBytes, 40_000)
  assert.equal(a.blobLiveBytes, 128 * 1024)
  assert.equal(
    a.totalLiveBytes,
    a.categories.jsBacking.liveBytes + a.categories.wasm.liveBytes + a.categories.gpuBuffer.liveBytes + a.categories.gpuTexture.liveBytes + a.canvasBytes
  )

  // Clone estimation counted 100 KiB backing buffer ONCE and SharedArrayBuffer as 0
  assert.equal(a.categories.workerTransfer.cloneBytes, 100 * 1024)
  assert.equal(a.categories.wasm.liveBytes, 5 * 65536)
  assert.ok(a.tags.some((t) => t.tag === 'fetch:tiles'))
})

await test('BLOCKER #2 regression: 10 sequential 40 MiB transfers produce peak ~40 MiB, not 400 MiB', () => {
  class MockWorker {
    constructor(url) { this.url = url }
    addEventListener() {}
    postMessage(_msg, _transfer) {}
  }
  class MockMessagePort {
    postMessage(_msg, _transfer) {}
  }
  let nativeTransfer = null
  const sandbox = {
    console,
    performance: { now: () => 0 },
    Worker: MockWorker,
    MessagePort: MockMessagePort,
    structuredClone: (v, opts) => {
      for (const b of opts?.transfer ?? []) {
        if (nativeTransfer) nativeTransfer.call(b)
      }
      return v
    },
    WeakRef,
    FinalizationRegistry,
  }
  vm.createContext(sandbox)
  nativeTransfer = vm.runInContext('ArrayBuffer.prototype.transfer', sandbox)
  vm.runInContext(probeInitScript({ thresholdBytes: DEFAULT_THRESHOLD_BYTES }), sandbox)

  const snap = vm.runInContext(`(() => {
    const w = new Worker('http://127.0.0.1:5740/page/worker.ts');
    const port = new MessagePort();
    const SIZE = 40 * 1024 * 1024;
    for (let i = 0; i < 10; i++) {
      const buf = new ArrayBuffer(SIZE);
      if (i % 3 === 0) w.postMessage({ buf }, [buf]);
      else if (i % 3 === 1) port.postMessage({ buf }, { transfer: [buf] });
      else structuredClone({ buf }, { transfer: [buf] });
    }
    // Also exercise ArrayBuffer.prototype.transfer() if supported by runtime.
    if (typeof ArrayBuffer.prototype.transfer === 'function') {
      let cur = new ArrayBuffer(SIZE);
      for (let i = 0; i < 4; i++) cur = cur.transfer();
      w.postMessage({ cur }, [cur]);
    }
    return globalThis.__vwMemLedger.snapshot();
  })()`, sandbox)

  assert.equal(snap.categories.jsBacking.liveBytes, 0, `expected 0 liveBytes after transfers, got ${snap.categories.jsBacking.liveBytes}`)
  assert.equal(snap.categories.jsBacking.peakBytes, 40 * MB, `expected peak 40 MiB, got ${(snap.categories.jsBacking.peakBytes / MB).toFixed(1)} MiB`)
  assert.equal(snap.totalPeakBytes, 40 * MB, `expected totalPeakBytes 40 MiB, got ${(snap.totalPeakBytes / MB).toFixed(1)} MiB`)
  assert.ok(snap.categories.jsBacking.cumulativeBytes >= 400 * MB, `expected >= 400 MiB cumulative, got ${snap.categories.jsBacking.cumulativeBytes}`)
})

await test('BLOCKER #3 regression: invalid/empty timelines and malformed thresholds fail loudly', () => {
  assert.throws(() => parseThresholdBytes('64k'), /invalid thresholdBytes/)
  assert.throws(() => parseThresholdBytes(-1), /invalid thresholdBytes/)
  assert.throws(() => parseThresholdBytes(Number.NaN), /invalid thresholdBytes/)
  assert.throws(() => probeInitScript({ thresholdBytes: '64k' }), /invalid thresholdBytes/)

  assert.throws(() => analyzeTimeline({}), /missing "samples"/)
  assert.throws(() => analyzeTimeline({ foo: 1 }), /missing "samples"/)
  assert.throws(() => analyzeTimeline({ samples: [] }), /empty/)
  assert.throws(() => analyzeTimeline({ samples: [{}] }), /finite memory total/)

  const dir = mkdtempSync(join(tmpdir(), 'vw-mem-ledger-bad-'))
  try {
    const badPath = join(dir, 'bad.json')
    writeFileSync(badPath, JSON.stringify({ foo: 1 }))
    const rBad = spawnSync(process.execPath, [join(hereDir, 'mem-ledger.mjs'), 'analyze', badPath], { encoding: 'utf8' })
    assert.equal(rBad.status, 2, `expected exit 2 for bad timeline, got ${rBad.status} (stdout: ${rBad.stdout})`)
    assert.doesNotMatch(rBad.stdout, /PASS/)

    const emptyPath = join(dir, 'empty.json')
    writeFileSync(emptyPath, JSON.stringify({ samples: [] }))
    const rEmpty = spawnSync(process.execPath, [join(hereDir, 'mem-ledger.mjs'), 'analyze', emptyPath], { encoding: 'utf8' })
    assert.equal(rEmpty.status, 2, `expected exit 2 for empty timeline, got ${rEmpty.status}`)

    const rThresh = spawnSync(process.execPath, [join(hereDir, 'mem-ledger.mjs'), 'run', '--threshold', '64k'], { encoding: 'utf8' })
    assert.equal(rThresh.status, 2, `expected exit 2 for --threshold 64k, got ${rThresh.status}`)

    const rUnknown = spawnSync(process.execPath, [join(hereDir, 'mem-ledger.mjs'), 'run', '--not-a-real-flag'], { encoding: 'utf8' })
    assert.equal(rUnknown.status, 2, `expected exit 2 for unknown flag, got ${rUnknown.status}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('BLOCKER #1 formula: combineSampleBytes adds worker backing cleanly without clamping against main ledger', () => {
  const ledger = {
    canvasBytes: 10 * MB,
    blobLiveBytes: 25 * MB,
    totalLiveBytes: (50 + 100 + 200 + 10) * MB,
    categories: {
      wasm: { liveBytes: 50 * MB },
      jsBacking: { liveBytes: 100 * MB },
      blob: { liveBytes: 25 * MB },
      gpuBuffer: { liveBytes: 150 * MB },
      gpuTexture: { liveBytes: 50 * MB },
    },
  }
  const cdp = {
    jsUsedBytes: 20 * MB,
    jsBackingBytes: 80 * MB,        // smaller than ledger page jsBacking (100 MiB) -> max = 100 MiB
    workerJsUsedBytes: 15 * MB,
    workerJsBackingBytes: 40 * MB,  // must be ADDED on top of 100 MiB -> 140 MiB backing total!
    workerWasmBytes: 30 * MB,       // added on top of 50 MiB -> 80 MiB wasm total!
  }
  const combined = combineSampleBytes(ledger, cdp)
  // total = wasm(80) + jsUsed(35) + jsBacking(100 + 40) + gpu(200) + canvas(10) = 465 MiB (Blob 25 MiB separate!)
  assert.equal(combined.totalBytes, 465 * MB)
  assert.equal(combined.blobBytes, 25 * MB)
  assert.equal(combined.canvasBytes, 10 * MB)
})

await test('peak-vs-trough attribution ranks 450 MiB bay:readCooked #1 and reports unattributed residual', () => {
  const makeSnap = (tS, readCookedMiB, otherTransientMiB, extraUnattributedMiB = 0) => {
    const gpuPool = 180 * MB
    const wasmLin = 90 * MB
    const rcBytes = readCookedMiB * MB
    const otBytes = otherTransientMiB * MB
    const extraBytes = extraUnattributedMiB * MB
    const total = gpuPool + wasmLin + rcBytes + otBytes + extraBytes
    return {
      tS,
      totalBytes: total,
      ledger: {
        totalLiveBytes: total - extraBytes,
        totalPeakBytes: total - extraBytes,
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
    const unattr = t >= 6 && t <= 9 ? 40 : 0
    timeline.push(makeSnap(t, spike, minor, unattr))
  }

  const drop = computePeakDropAttribution(timeline)
  assert.equal(drop.peak.totalMiB, 790)
  assert.equal(drop.trough.totalMiB, 270)
  assert.equal(drop.dropMiB, 520)
  assert.equal(drop.unattributedMiB, 40)
  assert.equal(drop.attributions[0].tag, 'bay:readCooked')
  assert.equal(drop.attributions[0].transientMiB, 450)
  assert.equal(drop.attributions[1].tag, 'packs:withHouses')
  assert.equal(drop.attributions[1].transientMiB, 30)
  const unattrRow = drop.attributions.find((r) => r.tag === 'unattributed')
  assert.ok(unattrRow, 'expected explicit unattributed row')
  assert.equal(unattrRow.transientMiB, 40)
})

await test('steady-state leak fit drops warm-up within one phase and separates one-off step growth', () => {
  const timeline = []
  // Boot phase (0..4s) should not pollute active phase fit.
  for (let t = 0; t < 5; t++) {
    timeline.push({
      tS: t,
      phase: 'boot',
      totalBytes: (t * 20) * MB,
      ledger: { totalLiveBytes: (t * 20) * MB, categories: {}, tags: [] },
    })
  }
  // Active phase (5..35s): leaky tag climbs +0.5 MiB/s (+30 MiB/min); step tag jumps once by +50 MiB at t=20s then stays flat.
  for (let t = 5; t <= 35; t++) {
    const leakBytes = Math.round((10 + (t - 5) * 0.5) * MB)
    const stepBytes = (t >= 20 ? 50 : 0) * MB
    const flatBytes = 100 * MB
    timeline.push({
      tS: t,
      phase: 'active',
      totalBytes: leakBytes + stepBytes + flatBytes,
      ledger: {
        totalLiveBytes: leakBytes + stepBytes + flatBytes,
        categories: {},
        tags: [
          { tag: 'bay:tileCache', category: 'jsBacking', liveBytes: leakBytes, peakBytes: leakBytes, cumulativeBytes: leakBytes, activeCount: t },
          { tag: 'gpu:buffer:one-off-atlas', category: 'gpuBuffer', liveBytes: stepBytes, peakBytes: stepBytes, cumulativeBytes: stepBytes, activeCount: t >= 20 ? 1 : 0 },
          { tag: 'gpu:buffer:static', category: 'gpuBuffer', liveBytes: flatBytes, peakBytes: flatBytes, cumulativeBytes: flatBytes, activeCount: 1 },
        ],
      },
    })
  }

  const summary = summarizeTimeline(timeline)
  assert.equal(summary.leakFitWindow.phase, 'active')
  assert.ok(summary.leakFitWindow.warmupDropped >= 1)
  assert.equal(summary.steadyStateLeaks.length, 1)
  assert.equal(summary.steadyStateLeaks[0].tag, 'bay:tileCache')
  assert.equal(summary.steadyStateLeaks[0].monotonic, true)
  assert.equal(summary.steadyStateLeaks[0].growthKind, 'monotonic')
  assert.ok(Math.abs(summary.steadyStateLeaks[0].slopeMiBPerMin - 30) < 0.2)

  // One-off +50 MiB jump separated into stepGrowthTags, not steadyStateLeaks.
  assert.equal(summary.stepGrowthTags.length, 1)
  assert.equal(summary.stepGrowthTags[0].tag, 'gpu:buffer:one-off-atlas')
  assert.equal(summary.stepGrowthTags[0].growthKind, 'step')
})

await test('dual budget verdict checks 1640/1200/2048 MiB and marks incompleteTotals as INCOMPLETE', () => {
  const sampleAt = (mib, meta = {}) => ({
    meta,
    samples: [{ tS: 0, totalBytes: mib * MB, ledger: { totalLiveBytes: mib * MB, categories: {}, tags: [] } }],
  })

  const low = summarizeTimeline(sampleAt(1100))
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

  const incomplete = analyzeTimeline(sampleAt(500, { incompleteTotals: true }))
  assert.equal(incomplete.budget.incompleteTotals, true)
  assert.equal(incomplete.budget.phoneBudget.pass, null)
  assert.equal(incomplete.budget.campaignTarget.pass, null)
  const report = formatReport(incomplete)
  assert.match(report, /\[INCOMPLETE\]/)
  assert.doesNotMatch(report, /\[PASS\]/)
})

await test('CLI analyze subcommand parses valid timeline JSON and prints valid JSON report', () => {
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

    const text = formatReport(analyzeTimeline(fixture))
    assert.match(text, /1640 MiB/)
    assert.match(text, /1200 MiB/)
    assert.match(text, /bay:readCooked/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── Browser Tests (real Worker CDP + Live SF smoke) ─────────────────────────────────────────────────────────
if (unitOnly && !unitFlag) console.log('  skip live browser and SF smoke: VW_HEAVY_CLASS=cpu (run under heavy.ts gpu)')
if (!unitOnly) {
  console.log('\n=== Browser Worker CDP Test (Blocker #1 regression) ===')
  await test('raw flattened CDP client measures real Worker JS backing + WebAssembly.Memory accurately', async () => {
    const workerScript = `
      const backing = new Uint8Array(16 * 1024 * 1024);
      for (let i = 0; i < backing.length; i += 4096) backing[i] = (i & 0xff) | 1;
      const wasmMem = new WebAssembly.Memory({ initial: 64, maximum: 128 }); // 4 MiB
      new Uint8Array(wasmMem.buffer)[0] = 42;
      globalThis.__hold = { backing, wasmMem };
      self.postMessage({ ready: true, backingBytes: backing.byteLength, wasmBytes: wasmMem.buffer.byteLength });
    `
    const html = `<!doctype html><meta charset="utf-8"><title>worker-cdp-test</title><script>
      const w = new Worker('/test-worker.js');
      w.onmessage = (ev) => { globalThis.__workerReady = ev.data; };
    </script>`

    const server = createServer((req, res) => {
      if (req.url === '/test-worker.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' })
        res.end(workerScript)
      } else {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(html)
      }
    })
    await new Promise((ok, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', ok) })
    const { port } = server.address()
    try {
      const { timeline, analysis, errors, cdpErrors } = await runLedgerCapture({
        profile: 'desktop',
        url: `http://127.0.0.1:${port}/`,
        waitForEngine: false,
        seconds: 2,
        recovery: 0,
        sampleIntervalMs: 500,
        quiet: true,
      })

      assert.equal(errors.length, 0, `unexpected page errors: ${errors.join(' | ')}`)
      assert.equal(cdpErrors.length, 0, `unexpected CDP errors: ${cdpErrors.join(' | ')}`)
      assert.equal(analysis.budget.incompleteTotals, false, 'expected complete worker CDP coverage')

      const maxWorkerCount = Math.max(0, ...timeline.samples.map((s) => s.cdp?.workerCount ?? 0))
      const maxWorkerWasm = Math.max(0, ...timeline.samples.map((s) => s.cdp?.workerWasmBytes ?? 0))
      const maxWorkerJs = Math.max(0, ...timeline.samples.map((s) => (s.cdp?.workerJsUsedBytes ?? 0) + (s.cdp?.workerJsBackingBytes ?? 0)))

      assert.ok(maxWorkerCount >= 1, `expected workerCount >= 1, got ${maxWorkerCount}`)
      assert.ok(maxWorkerWasm >= 4 * MB, `expected workerWasmBytes >= 4 MiB, got ${(maxWorkerWasm / MB).toFixed(2)} MiB`)
      assert.ok(maxWorkerJs >= 15 * MB, `expected worker JS+backing >= 15 MiB, got ${(maxWorkerJs / MB).toFixed(2)} MiB`)
      console.log(`       measured workerCount=${maxWorkerCount}, workerJs=${(maxWorkerJs / MB).toFixed(1)} MiB, workerWasm=${(maxWorkerWasm / MB).toFixed(1)} MiB`)
    } finally {
      server.close()
    }
  })

  console.log(`\n=== Live SF Smoke Test (profile=${smokeProfile}, route=clay, 8s active + 3s recovery) ===`)
  await test('live SF smoke captures boot+active+recovery, real workers, jsBacking, wasm, gpuBuffer, gpuTexture with zero errors', async () => {
    const { timeline, analysis, errors, cdpErrors } = await runLedgerCapture({
      profile: smokeProfile,
      route: 'clay',
      seconds: 8,
      recovery: 3,
      thresholdBytes: DEFAULT_THRESHOLD_BYTES,
    })

    console.log('\n' + formatReport(analysis) + '\n')

    assert.equal(errors.length, 0, `expected zero page errors, got ${errors.length}: ${errors.join(' | ')}`)
    assert.equal(cdpErrors.length, 0, `expected zero CDP errors, got ${cdpErrors.length}: ${cdpErrors.join(' | ')}`)
    assert.ok(timeline.samples.length >= 6, `expected >= 6 samples, got ${timeline.samples.length}`)
    assert.ok(timeline.meta.code === 'source' || timeline.meta.code === 'built', `unexpected meta.code=${timeline.meta.code}`)
    assert.equal(timeline.meta.recoverySeconds, 3)
    assert.equal(timeline.meta.rocketsFired, 0)
    assert.equal(timeline.meta.blasts, 0)

    const maxWorkerCount = Math.max(0, ...timeline.samples.map((s) => s.cdp?.workerCount ?? 0))
    const maxWorkerWasm = Math.max(0, ...timeline.samples.map((s) => s.cdp?.workerWasmBytes ?? 0))
    assert.ok(maxWorkerCount >= 1, `expected live SF workerCount >= 1 via raw CDP, got ${maxWorkerCount}`)
    assert.ok(maxWorkerWasm > 0, `expected live SF workerWasmBytes > 0 via raw CDP, got ${maxWorkerWasm}`)

    assert.ok(analysis.categories.jsBacking.peakMiB > 0 || analysis.categories.jsBacking.cumulativeMiB > 0)
    assert.ok(analysis.categories.wasm.peakMiB > 0)
    assert.ok(analysis.categories.gpuBuffer.peakMiB > 0)
    assert.ok(analysis.categories.gpuTexture.peakMiB > 0)
    assert.ok(analysis.topTagsByPeak.length >= 5)

    const forbidden = /\/home\/|\/Users\/|\/var\/|\/run\/media\/|C:\\|file:\/\/|pasha_knz/i
    assert.doesNotMatch(JSON.stringify(timeline.meta), forbidden, `timeline.meta leaked local path: ${JSON.stringify(timeline.meta)}`)
    for (const row of analysis.topTagsByPeak) {
      assert.doesNotMatch(row.tag, forbidden, `tag leaked local path: ${row.tag}`)
    }
    console.log(`       live SF CDP workers: maxCount=${maxWorkerCount}, maxWorkerWasm=${(maxWorkerWasm / MB).toFixed(1)} MiB, code=${timeline.meta.code}`)
  })

  console.log(`\n=== Live SF Demolition Smoke Test (profile=${smokeProfile}, route=tower, 3 rockets + 2s recovery) ===`)
  await test('live SF tower route enters city cleanly and fires exact engine-counted rockets', async () => {
    const { timeline, analysis, errors, cdpErrors } = await runLedgerCapture({
      profile: smokeProfile,
      route: 'tower',
      seconds: 4,
      rockets: 3,
      recovery: 2,
      thresholdBytes: DEFAULT_THRESHOLD_BYTES,
    })
    assert.equal(errors.length, 0, `expected zero page errors, got ${errors.length}: ${errors.join(' | ')}`)
    assert.equal(cdpErrors.length, 0, `expected zero CDP errors, got ${cdpErrors.length}: ${cdpErrors.join(' | ')}`)
    assert.equal(timeline.meta.rockets, 3)
    assert.equal(timeline.meta.rocketsFired, 3, `expected 3 engine-counted rockets, got ${timeline.meta.rocketsFired}`)
    assert.ok(timeline.meta.blasts >= 1, `expected >= 1 rocket blast, got ${timeline.meta.blasts}`)
    assert.equal(timeline.meta.recoverySeconds, 2)
    assert.equal(timeline.meta.incompleteReason, undefined, `unexpected incompleteReason: ${timeline.meta.incompleteReason}`)
    assert.ok(timeline.samples.some((s) => s.phase === 'active' && !s.incomplete), 'expected complete active samples')
    console.log(`       tower smoke: fired=${timeline.meta.rocketsFired}/${timeline.meta.rockets}, blasts=${timeline.meta.blasts}, peak=${analysis.peak.totalMiB.toFixed(1)} MiB`)
  })
}

console.log(`\nmem-ledger.test.mjs: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
