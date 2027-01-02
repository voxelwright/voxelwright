// node engine/perf/frame-lab.test.mjs [--unit]
// --unit, or a heavy.ts cpu slot, leaves out the live proof. Live proof uses the kit's GPU turn for SF startup and all turns for timestamp measurements.
import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { crc32, inflateSync } from 'node:zlib'
import { abba, checked, clockDriftWarning, comparePixels, decodeBufferU32Diff, encodePNG, extractPipelineStages, initScript, isIndirectArgsBuffer, matchCandidatePipeline, matrixFor, pairedStats, pixelFormat,
  readyForCapture, renderTargets, replaceWGSL, replayUsage, runMatrix, timestampBatchSize, validateMatrix } from './frame-lab-lib.mjs'
import { defaultSizeForView, detectStaleCoreWasm, detectStaleLinkedDist, formatIndirectArgs, formatPassTimings, inspectReport, main, markdown, readLiveMarchRuntimeInPage, readLiveStepsGridInPage, readLiveVisPixelInPage, readLiveWorklistStatsInPage, resolveCandidateBenchVariant, validateBenchCandidateOptions, VIEWS, withFrame, wrapFrameError } from './frame-lab.mjs'
import { createOverlayCoreWasmHandler, extractPuffsCandidatePipelines, extractWorktreeCandidate, flattenCapturedPasses, normalizeLiveMarchRuntime } from './cand-extract.ts'
import { runInNewContext } from 'node:vm'
import { decodeTexelColor } from './frame-debug.ts'

const FRAME_LAB_CLI = fileURLToPath(new URL('./frame-lab.mjs', import.meta.url))
const PERF_CLI = fileURLToPath(new URL('./cli.mjs', import.meta.url))

const bytes = array => new Uint8Array(array.buffer)
test('ABBA pairs adjacent runs in either order and reports paired savings', () => {
  assert.deepEqual(abba(2), ['base', 'cand', 'cand', 'base'])
  assert.throws(() => abba(3))
  const samplesMs = [9, 3, 20, 21, 8, 9, 1, 3]
  assert.deepEqual(pairedStats(samplesMs), { baseMs: 8.5, candMs: 6, medianSavedMs: 1.5, savedPct: 150 / 8.5, minSavedMs: -1, maxSavedMs: 6, pairs: 4, samplesMs })
  assert.throws(() => pairedStats([0, 1, -1, 2]))
})
test('complete timestamp blocks, relative gains and baseline drift warnings', () => {
  assert.equal(timestampBatchSize(2), 32)
  assert.equal(timestampBatchSize(300), 24)
  assert.throws(() => timestampBatchSize(2050), /complete ABBA/)
  const row = { name: 'test', differingPixels: 0, totalPixels: 1, ...pairedStats([4, 3, 3, 4]) }
  assert.equal(row.savedPct, 25)
  assert.equal(pairedStats([0, 1, 1, 0]).savedPct, null)
  assert.equal(clockDriftWarning([row, { baseMs: 4.2 }]), null)
  assert.match(clockDriftWarning([row, { baseMs: 4.5 }]), /10%/)
  assert.match(markdown([row, { ...row, baseMs: 12 }]), /unreliable/)
  assert.match(clockDriftWarning([{ ...row, warmup: { stable: false } }]), /warmup/)
})
test('capture waits for the requested shader and both pending compile counters', async () => {
  const pipelines = { loaderDismissed: true, upgradesPending: 0, playCompilesPending: 0 }
  const engine = { pipelines, world: { stats: { ready: 1, wanted: 0, stale: 0 } }, far: { whole: true },
    march: { glassReady: true, shadeDrawn: { wanted: true } } }
  assert.equal(readyForCapture(engine, false), true)
  for (const key of ['upgradesPending', 'playCompilesPending']) {
    pipelines[key] = 1
    assert.equal(readyForCapture(engine, false), false)
    pipelines[key] = 0
  }
  engine.march.shadeDrawn.wanted = false
  assert.equal(readyForCapture(engine, false), false)
  assert.throws(() => readyForCapture(null, true), /worker failed/)
  await assert.rejects(withFrame({ at: '10,,20' }), /coordinates/)
})
test('snapshot usage keeps mapped buffers legal and covers plain copy destinations', () => {
  const B = { STORAGE: 1, COPY_SRC: 2, COPY_DST: 4, MAP_READ: 8, MAP_WRITE: 16 }
  assert.equal(replayUsage(B.STORAGE, B), B.STORAGE | B.COPY_SRC | B.COPY_DST)
  assert.equal(replayUsage(B.COPY_DST, B), B.COPY_SRC | B.COPY_DST)
  for (const usage of [B.MAP_READ | B.COPY_DST, B.MAP_WRITE | B.COPY_SRC]) assert.equal(replayUsage(usage, B), usage)
})
test('only stored, writable depth or stencil and resolved color are read back', () => {
  const targets = ds => renderTargets({ colorAttachments: [null, { view: 1, resolveTarget: 2 }], depthStencilAttachment: { view: 3, ...ds } })
  assert.deepEqual(targets({ depthReadOnly: true }), [2])
  assert.deepEqual(targets({ depthStoreOp: 'discard' }), [2])
  assert.deepEqual(targets({ depthStoreOp: 'store' }), [2, 3])
  assert.deepEqual(targets({ depthReadOnly: true, stencilStoreOp: 'store' }), [2, 3])
})
test('all scopes unwind in reverse order and retain original shader diagnostics', async () => {
  const stack = [], popped = []
  const device = {
    pushErrorScope: scope => stack.push(scope),
    popErrorScope() {
      const scope = stack.pop()
      popped.push(scope)
      if (scope === 'out-of-memory') throw Error('failed pop')
      return Promise.resolve({ message: 'device fault' })
    },
  }
  const shaderError = Error('12:9 WGSL syntax error')
  await assert.rejects(checked(device, () => { throw shaderError }), error => {
    assert.equal(error, shaderError)
    assert.match(error.message, /^12:9 WGSL syntax error/)
    assert.match(error.message, /out-of-memory — failed pop/)
    assert.match(error.message, /validation — device fault/)
    return true
  })
  assert.deepEqual(popped, ['internal', 'out-of-memory', 'validation'])
  assert.equal(stack.length, 0)
  await assert.rejects(checked(device, () => 42), /internal — device fault/)
  device.popErrorScope = () => { stack.pop(); return null }
  const result = checked(device, () => 42)
  assert.equal(stack.length, 0)
  assert.equal(await result, 42)
  assert.equal(stack.length, 0)
})
test('non-finite HDR changes invalidate perceptual metrics and missing half support fails explicitly', () => {
  const pixel = value => Float16Array.of(value, 1, 1, 1)
  for (const [a, b] of [[1, NaN], [1, Infinity], [-Infinity, Infinity]]) {
    const { metrics } = comparePixels('rgba16float', pixel(a), pixel(b), 1)
    assert.equal(metrics.nonFiniteDiffs, 1)
    assert.equal(metrics.bitExact, false)
    for (const key of ['meanAbsDiff', 'maxChannelDiff', 'p99DeltaE', 'maxDeltaE']) assert.equal(metrics[key], null)
  }
  const original = globalThis.Float16Array
  try {
    globalThis.Float16Array = undefined
    assert.throws(() => pixelFormat('rgba16float'), /requires Float16Array/)
  } finally { globalThis.Float16Array = original }
})
test('visibility compares whole pixels, full u32 range and float bits', () => {
  const a = new Uint8Array(32), b = bytes(Uint32Array.of(0xffffffff, 1, 1, 1, 0, 0, 0, 0))
  const { metrics } = comparePixels('rgba32uint', a, b, 2)
  assert.equal(metrics.differingPixels, 1)
  assert.equal(metrics.totalPixels, 2)
  assert.equal(metrics.maxChannelDiff, 0xffffffff)
  assert.equal(comparePixels('rg32uint', b, b, 2).metrics.bitExact, true)
  const words = Uint32Array.of(1, 0, 0, 2)
  assert.equal(comparePixels('rg32uint', new ArrayBuffer(16), words, 2).metrics.differingPixels, 2)
  assert.equal(comparePixels('rgba32float', a, bytes(Float32Array.of(-0, 0, 0, 0, 0, 0, 0, 0)), 2).metrics.bitExact, false)
  assert.throws(() => comparePixels('rgba32uint', a, b.subarray(4), 2))
})
test('D65 black to white, p99 with a sparse outlier, BGRA and float colour', () => {
  const a = new Uint8Array(400), b = a.slice()
  b.fill(255, 0, 3)
  const { metrics } = comparePixels('rgba8unorm', a, b, 10)
  assert.equal(metrics.differingPixels, 1)
  assert.equal(metrics.meanAbsDiff, 765 / 400)
  assert.equal(metrics.p99DeltaE, 0)
  assert.ok(Math.abs(metrics.maxDeltaE - 100) < 0.01)
  const red = comparePixels('bgra8unorm', a, Uint8Array.from(a, (_, i) => i === 2 ? 255 : 0), 10, true)
  assert.deepEqual([...red.rgb.slice(30, 33)], [255, 0, 0])
  const hdr = comparePixels('rgba16float', new Uint8Array(8), bytes(Float16Array.of(1, 1, 1, 0)), 1)
  const packed = comparePixels('rg11b10ufloat', new Uint8Array(4), bytes(Uint32Array.of(15<<6 | 15<<17 | 15<<27)), 1)
  assert.ok(hdr.metrics.maxDeltaE > 75)
  assert.equal(packed.metrics.maxDeltaE, hdr.metrics.maxDeltaE)
})
test('PNG has valid checksums, triptych dimensions and filter bytes', () => {
  const { rgb } = comparePixels('rgba8unorm', new Uint8Array(8), new Uint8Array(8).fill(255), 1, true)
  const png = encodePNG(3, 2, rgb)
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  assert.equal(png.readUInt32BE(16), 3)
  assert.equal(png.readUInt32BE(20), 2)
  const chunks = {}
  for (let i = 8; i < png.length;) {
    const end = i + 8 + png.readUInt32BE(i)
    assert.equal(png.readUInt32BE(end), crc32(png.subarray(i + 4, end)))
    chunks[png.toString('ascii', i+4, i+8)] = png.subarray(i+8, end)
    i = end + 4
  }
  assert.deepEqual([...inflateSync(chunks.IDAT)], [0, ...rgb.slice(0, 9), 0, ...rgb.slice(9)])
  assert.equal(chunks.IEND.length, 0)
})
test('WGSL edits are literal and reject empty, stale or identical replacements', () => {
  assert.equal(replaceWGSL('a+b a+b', [['a+b', '$&']]), '$& $&')
  for (const pair of [['', 'b'], ['dead', ''], ['a', 'a']]) assert.throws(() => replaceWGSL('a', [pair]))
  assert.deepEqual(matrixFor('vis-lobes', [{ pipelines: [{ constants: { MIRRORS: 1, FAR_MODEL: 0 } }] }]),
    [{ name: 'unchanged' }, { name: 'no-MIRRORS', constants: { MIRRORS: 0 } }])
})

test('matrix validates first and measures serially in input order, sorting by paired savings', async () => {
  const measured = []
  const rows = await runMatrix([{ name: 'slow' }, { name: 'fast' }], async ({ name }) => {
    measured.push(name)
    return { name, medianSavedMs: name === 'fast' ? 1 : -1 }
  })
  assert.deepEqual(measured, ['slow', 'fast'])
  assert.deepEqual(rows.map(r => r.name), ['fast', 'slow'])
  await assert.rejects(runMatrix([{ name: 'one' }, { name: 'one' }]), /unique/)
  await assert.rejects(runMatrix([{ name: 'bad', constant: { FOO: 1 } }]), /Unknown edit/)
  await assert.rejects(runMatrix([{ name: 'bad', constants: { FOO: NaN } }]), /numeric/)
})

test('view presets default to true desktop/ultrawide resolutions and reject unknown views', () => {
  assert.equal(defaultSizeForView('clay-wide'), '3384x1289')
  assert.equal(defaultSizeForView('clay-calm'), '1920x1080')
  assert.equal(defaultSizeForView('tower'), '1920x1080')
  assert.equal(defaultSizeForView(), '1920x1080')
  assert.equal(VIEWS['clay-wide'].size, '3384x1289')
  assert.throws(() => defaultSizeForView('nope'), /Unknown view/)
})

test('detectStaleLinkedDist checks engine/sf and engine/bay (never engine/page) and detectStaleCoreWasm checks engine/core vs core.wasm', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-frame-stale-'))
  try {
    const sharedDist = join(dir, 'shared-dist')
    const engineDir = join(dir, 'engine')
    mkdirSync(join(sharedDist, 'sf'), { recursive: true })
    mkdirSync(join(engineDir, 'page'), { recursive: true })
    const indexFile = join(sharedDist, 'sf', 'index.html')
    const wasmFile = join(engineDir, 'page', 'core.wasm')
    writeFileSync(indexFile, '<!doctype html>')
    writeFileSync(wasmFile, Buffer.from([0, 97, 115, 109]))
    const oldSec = Math.floor(Date.UTC(2026, 11, 2) / 1000)
    utimesSync(indexFile, oldSec, oldSec)
    utimesSync(wasmFile, oldSec, oldSec)
    symlinkSync(sharedDist, join(engineDir, 'dist-sf'), 'dir')

    // Verify dist staleness ONLY queries sf & bay (never page, which overlay() serves live!).
    const seenPaths = []
    const cleanSpawn = (_cmd, args) => {
      const idx = args.indexOf('--')
      if (idx >= 0) seenPaths.push(args.slice(idx + 1))
      return { status: 0, stdout: args.includes('log') ? `${oldSec - 60}\n` : '' }
    }
    assert.equal(detectStaleLinkedDist({ engineDir, envDist: '', spawn: cleanSpawn }), null)
    assert.ok(seenPaths.length > 0 && seenPaths.every((p) => p.includes('sf') && p.includes('bay') && !p.includes('page')))

    const dirtySfSpawn = (_cmd, args) => ({
      status: 0,
      stdout: args.includes('status') ? ' M sf/build.ts\n' : `${oldSec - 60}\n`,
    })
    const dirtyWarn = detectStaleLinkedDist({ engineDir, envDist: '', spawn: dirtySfSpawn })
    assert.match(dirtyWarn, /uncommitted edits in engine\/sf\/ or engine\/bay\//)
    assert.match(dirtyWarn, /node engine\/sf\/build\.ts --fast --out <dir>/)
    assert.match(dirtyWarn, /--dist <dir>/)

    const newerCommitSpawn = (_cmd, args) => ({
      status: 0,
      stdout: args.includes('log') ? `${oldSec + 86400}\n` : '',
    })
    const commitWarn = detectStaleLinkedDist({ engineDir, envDist: '', spawn: newerCommitSpawn })
    assert.match(commitWarn, /commits in engine\/sf\/ or engine\/bay\/ newer than 2026-12-02/)

    // Explicit --dist or ENGINE_SF_DIST suppresses the symlink dist warning.
    assert.equal(detectStaleLinkedDist({ distArg: sharedDist, engineDir, envDist: '', spawn: dirtySfSpawn }), null)
    assert.equal(detectStaleLinkedDist({ envDist: sharedDist, engineDir, spawn: dirtySfSpawn }), null)

    // Core wasm staleness checks engine/core/ vs engine/page/core.wasm even with custom dist!
    const corePaths = []
    const cleanCoreSpawn = (_cmd, args) => {
      const idx = args.indexOf('--')
      if (idx >= 0) corePaths.push(args.slice(idx + 1))
      return { status: 0, stdout: args.includes('log') ? `${oldSec - 60}\n` : '' }
    }
    assert.equal(detectStaleCoreWasm({ engineDir, spawn: cleanCoreSpawn }), null)
    assert.ok(corePaths.length > 0 && corePaths.every((p) => p.length === 1 && p[0] === 'core'))

    const dirtyCoreSpawn = (_cmd, args) => ({
      status: 0,
      stdout: args.includes('status') ? ' M core/src/lib.rs\n' : `${oldSec - 60}\n`,
    })
    const dirtyCoreWarn = detectStaleCoreWasm({ engineDir, spawn: dirtyCoreSpawn })
    assert.match(dirtyCoreWarn, /engine\/page\/core\.wasm is stale.*uncommitted edits in engine\/core\//)
    assert.match(dirtyCoreWarn, /npm --prefix engine run core -- --release/)

    const newerCoreCommitWarn = detectStaleCoreWasm({ engineDir, spawn: newerCommitSpawn })
    assert.match(newerCoreCommitWarn, /commits in engine\/core\/ newer than 2026-12-02/)

    // Non-git directory / throwing git command never throws.
    const nonGitSpawn = () => ({ status: 128, stdout: '' })
    assert.equal(detectStaleLinkedDist({ engineDir, envDist: '', spawn: nonGitSpawn }), null)
    assert.equal(detectStaleCoreWasm({ engineDir, spawn: nonGitSpawn }), null)
    const throwingSpawn = () => { throw new Error('ENOENT') }
    assert.equal(detectStaleLinkedDist({ engineDir, envDist: '', spawn: throwingSpawn }), null)
    assert.equal(detectStaleCoreWasm({ engineDir, spawn: throwingSpawn }), null)

    // Regular (non-symlink) dist-sf directory produces no dist warning.
    const localEngine = join(dir, 'local-engine')
    mkdirSync(join(localEngine, 'dist-sf', 'sf'), { recursive: true })
    writeFileSync(join(localEngine, 'dist-sf', 'sf', 'index.html'), '<!doctype html>')
    assert.equal(detectStaleLinkedDist({ engineDir: localEngine, envDist: '', spawn: dirtySfSpawn }), null)
    assert.equal(detectStaleCoreWasm({ engineDir: localEngine, spawn: dirtyCoreSpawn }), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('markdown default parity and --passes per-subpass formatting with escaping and missing-number guards', () => {
  const rowWithPasses = {
    name: 'no-MIRRORS',
    differingPixels: 42,
    totalPixels: 1000,
    ...pairedStats([4.0, 3.0, 3.0, 4.0]),
    passTimings: [
      { label: 'march-vis-coarse', baseMs: 1.25, candMs: 0.95, medianSavedMs: 0.3, minSavedMs: 0.25, maxSavedMs: 0.35 },
      { label: 'march-vis|edges\r\npass', baseMs: 2.75, candMs: NaN, medianSavedMs: undefined, minSavedMs: -0.1, maxSavedMs: Infinity },
      { label: '', baseMs: 0.1, candMs: 0.1, medianSavedMs: 0, minSavedMs: 0, maxSavedMs: 0 },
    ],
  }
  const rowWithoutPasses = {
    name: 'unchanged',
    differingPixels: 0,
    totalPixels: 1000,
    ...pairedStats([4.0, 4.0, 4.0, 4.0]),
    passTimings: [],
  }
  const rows = [rowWithPasses, rowWithoutPasses]

  // Default markdown(rows) is 100% byte-identical and omits subpass tables even when passTimings exist.
  const expectedDefault = [
    '| Variant | Base ms | Candidate ms | Median saved ms | Min saved | Max saved | Saved % | Differing / total |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    '| no-MIRRORS | 4.0000 | 3.0000 | 1.0000 | 1.0000 | 1.0000 | 25.00 | 42 / 1000 |',
    '| unchanged | 4.0000 | 4.0000 | 0.0000 | 0.0000 | 0.0000 | 0.00 | 0 / 1000 |',
  ].join('\n')
  assert.equal(markdown(rows), expectedDefault)
  assert.equal(markdown(rows, { passes: false }), expectedDefault)

  // formatPassTimings renders only rows with non-empty passTimings, escaping pipes/CR/LF and handling non-finite values.
  const sub = formatPassTimings(rows)
  assert.ok(sub.includes('### Subpass timings: no-MIRRORS'))
  assert.equal(sub.includes('### Subpass timings: unchanged'), false)
  assert.ok(sub.includes('| Subpass | Base ms | Candidate ms | Median saved ms | Min saved | Max saved |'))
  assert.ok(sub.includes('| march-vis-coarse | 1.2500 | 0.9500 | 0.3000 | 0.2500 | 0.3500 |'))
  assert.ok(sub.includes('| march-vis\\|edges pass | 2.7500 | n/a | n/a | -0.1000 | n/a |'))
  assert.ok(sub.includes('| (unlabelled) | 0.1000 | 0.1000 | 0.0000 | 0.0000 | 0.0000 |'))

  const withPasses = markdown(rows, { passes: true })
  assert.equal(withPasses, expectedDefault + '\n\n' + sub)

  // Rows without any passTimings produce identical output with passes: true.
  assert.equal(markdown([rowWithoutPasses], { passes: true }), markdown([rowWithoutPasses]))

  // Default markdown(rows) preserves LF/CR/CRLF in variant names byte-identically to origin/main,
  // while formatPassTimings sanitizes CR/LF inside subpass headings and labels.
  const crlfRows = [
    {
      name: 'a\nb',
      differingPixels: 1,
      totalPixels: 10,
      ...pairedStats([4.0, 3.0, 3.0, 4.0]),
      passTimings: [{ label: 'sub\npass', baseMs: 1, candMs: 0.5, medianSavedMs: 0.5, minSavedMs: 0.5, maxSavedMs: 0.5 }],
    },
    {
      name: 'c\rd',
      differingPixels: 0,
      totalPixels: 10,
      ...pairedStats([4.0, 4.0, 4.0, 4.0]),
      passTimings: [{ label: 'sub\rpass', baseMs: 1, candMs: 1, medianSavedMs: 0, minSavedMs: 0, maxSavedMs: 0 }],
    },
    {
      name: 'e\r\nf|g',
      differingPixels: 2,
      totalPixels: 10,
      ...pairedStats([4.0, 3.5, 3.5, 4.0]),
      passTimings: [{ label: 'sub\r\npass|x', baseMs: 1, candMs: 0.8, medianSavedMs: 0.2, minSavedMs: 0.2, maxSavedMs: 0.2 }],
    },
  ]
  const expectedCrlfDefault = [
    '| Variant | Base ms | Candidate ms | Median saved ms | Min saved | Max saved | Saved % | Differing / total |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    '| a\nb | 4.0000 | 3.0000 | 1.0000 | 1.0000 | 1.0000 | 25.00 | 1 / 10 |',
    '| c\rd | 4.0000 | 4.0000 | 0.0000 | 0.0000 | 0.0000 | 0.00 | 0 / 10 |',
    '| e\r\nf\\|g | 4.0000 | 3.5000 | 0.5000 | 0.5000 | 0.5000 | 12.50 | 2 / 10 |',
  ].join('\n')
  assert.equal(markdown(crlfRows), expectedCrlfDefault)
  assert.equal(markdown(crlfRows, { passes: false }), expectedCrlfDefault)
  const crlfSub = formatPassTimings(crlfRows)
  assert.ok(crlfSub.includes('### Subpass timings: a b'))
  assert.ok(crlfSub.includes('### Subpass timings: c d'))
  assert.ok(crlfSub.includes('### Subpass timings: e f|g'))
  assert.ok(crlfSub.includes('| sub pass |'))
  assert.ok(crlfSub.includes('| sub pass\\|x |'))
})

test('offline frame-lab inspect handles ablate/raw-frame and single-row bench JSON plus error paths', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-frame-inspect-'))
  try {
    const ablateRow = {
      name: 'no-FAR_MODEL',
      pairs: 2,
      baseMs: 5.0,
      candMs: 4.1,
      medianSavedMs: 0.9,
      savedPct: 18.0,
      minSavedMs: 0.8,
      maxSavedMs: 1.0,
      differingPixels: 120,
      totalPixels: 10000,
      passTimings: [
        { label: 'march-vis-coarse', baseMs: 1.0, candMs: 0.85, medianSavedMs: 0.15, minSavedMs: 0.1, maxSavedMs: 0.2 },
        { label: 'march-vis-edges', baseMs: 3.0, candMs: 2.3, medianSavedMs: 0.7, minSavedMs: 0.65, maxSavedMs: 0.75 },
      ],
    }
    const ablateReport = {
      frame: { view: 'clay-wide', width: 3384, height: 1289, passes: [{ label: 'march-vis-coarse' }] },
      clockDriftWarning: null,
      staleDistWarning: null,
      staleCoreWarning: null,
      rows: [ablateRow],
      markdown: markdown([ablateRow]),
    }
    const ablateFile = join(dir, 'raw-frame-vis.json')
    writeFileSync(ablateFile, JSON.stringify(ablateReport, null, 2))

    const benchReport = {
      frame: { view: 'clay-calm', width: 1920, height: 1080, passes: [{ label: 'march-shade' }] },
      clockDriftWarning: null,
      name: 'candidate',
      pairs: 2,
      baseMs: 3.8,
      candMs: 3.4,
      medianSavedMs: 0.4,
      savedPct: 10.5263,
      minSavedMs: 0.35,
      maxSavedMs: 0.45,
      differingPixels: 0,
      totalPixels: 2073600,
      passTimings: [
        { label: 'march-shade', baseMs: 3.8, candMs: 3.4, medianSavedMs: 0.4, minSavedMs: 0.35, maxSavedMs: 0.45 },
      ],
      outputs: [],
    }
    const benchFile = join(dir, 'bench-shade.json')
    writeFileSync(benchFile, JSON.stringify(benchReport, null, 2))

    // Subprocess: ablate default & --passes & --json
    const ablateDefault = spawnSync(process.execPath, [FRAME_LAB_CLI, 'inspect', ablateFile], { encoding: 'utf8' })
    assert.equal(ablateDefault.status, 0, ablateDefault.stderr)
    assert.equal(ablateDefault.stdout.trim(), markdown([ablateRow]))
    assert.equal(ablateDefault.stdout.includes('### Subpass timings:'), false)

    const ablatePasses = spawnSync(process.execPath, [FRAME_LAB_CLI, 'inspect', ablateFile, '--passes'], { encoding: 'utf8' })
    assert.equal(ablatePasses.status, 0, ablatePasses.stderr)
    assert.equal(ablatePasses.stdout.trim(), markdown([ablateRow], { passes: true }))
    assert.match(ablatePasses.stdout, /### Subpass timings: no-FAR_MODEL/)
    assert.match(ablatePasses.stdout, /\| march-vis-edges \| 3\.0000 \| 2\.3000 \| 0\.7000 \| 0\.6500 \| 0\.7500 \|/)

    const ablateJson = spawnSync(process.execPath, [PERF_CLI, 'frame', 'inspect', ablateFile, '--passes', '--json'], { encoding: 'utf8' })
    assert.equal(ablateJson.status, 0, ablateJson.stderr)
    const parsedAblate = JSON.parse(ablateJson.stdout)
    assert.equal(parsedAblate.kind, 'ablate')
    assert.equal(parsedAblate.rows.length, 1)
    assert.match(parsedAblate.markdown, /### Subpass timings: no-FAR_MODEL/)

    // Subprocess: single-row bench report
    const benchPasses = spawnSync(process.execPath, [FRAME_LAB_CLI, 'inspect', benchFile, '--passes'], { encoding: 'utf8' })
    assert.equal(benchPasses.status, 0, benchPasses.stderr)
    assert.match(benchPasses.stdout, /\| candidate \| 3\.8000 \| 3\.4000 \| 0\.4000 \|/)
    assert.match(benchPasses.stdout, /### Subpass timings: candidate/)
    assert.match(benchPasses.stdout, /\| march-shade \| 3\.8000 \| 3\.4000 \| 0\.4000 \|/)

    const benchJson = JSON.parse(await inspectReport(benchFile, { json: true }))
    assert.equal(benchJson.kind, 'bench')
    assert.equal(benchJson.rows.length, 1)
    assert.equal(benchJson.rows[0].name, 'candidate')

    // Error handling: missing file, directory, invalid JSON, wrong schema, empty rows, bad flags
    const missing = spawnSync(process.execPath, [FRAME_LAB_CLI, 'inspect', join(dir, 'nope.json')], { encoding: 'utf8' })
    assert.notEqual(missing.status, 0)
    assert.match(missing.stderr, /not found/)

    const dirErr = spawnSync(process.execPath, [FRAME_LAB_CLI, 'inspect', dir], { encoding: 'utf8' })
    assert.notEqual(dirErr.status, 0)
    assert.match(dirErr.stderr, /got a directory/)

    const badJsonFile = join(dir, 'broken.json')
    writeFileSync(badJsonFile, '{not valid json')
    const badJson = spawnSync(process.execPath, [FRAME_LAB_CLI, 'inspect', badJsonFile], { encoding: 'utf8' })
    assert.notEqual(badJson.status, 0)
    assert.match(badJson.stderr, /not valid JSON/)

    const emptyRowsFile = join(dir, 'empty.json')
    writeFileSync(emptyRowsFile, JSON.stringify({ rows: [] }))
    const emptyRows = spawnSync(process.execPath, [FRAME_LAB_CLI, 'inspect', emptyRowsFile], { encoding: 'utf8' })
    assert.notEqual(emptyRows.status, 0)
    assert.match(emptyRows.stderr, /empty "rows"/)

    const wrongShapeFile = join(dir, 'wrong.json')
    writeFileSync(wrongShapeFile, JSON.stringify({ hello: 'world' }))
    const wrongShape = spawnSync(process.execPath, [FRAME_LAB_CLI, 'inspect', wrongShapeFile], { encoding: 'utf8' })
    assert.notEqual(wrongShape.status, 0)
    assert.match(wrongShape.stderr, /not a frame-lab report/)

    // Incomplete bench and ablation rows missing required timing or pixel fields must be rejected.
    const incompleteBenchFile = join(dir, 'incomplete-bench.json')
    writeFileSync(incompleteBenchFile, JSON.stringify({ name: 'x', baseMs: 2 }))
    const incompleteBench = spawnSync(process.execPath, [FRAME_LAB_CLI, 'inspect', incompleteBenchFile], { encoding: 'utf8' })
    assert.notEqual(incompleteBench.status, 0)
    assert.match(incompleteBench.stderr, /not a frame-lab report/)

    const incompleteAblateFile = join(dir, 'incomplete-ablate.json')
    writeFileSync(incompleteAblateFile, JSON.stringify({ rows: [{ name: 'x', baseMs: 2 }] }))
    const incompleteAblate = spawnSync(process.execPath, [FRAME_LAB_CLI, 'inspect', incompleteAblateFile], { encoding: 'utf8' })
    assert.notEqual(incompleteAblate.status, 0)
    assert.match(incompleteAblate.stderr, /invalid row entries/)

    const negativePixelsFile = join(dir, 'negative-pixels.json')
    writeFileSync(negativePixelsFile, JSON.stringify({
      name: 'x', baseMs: 2, candMs: 1.5, medianSavedMs: 0.5, minSavedMs: 0.4, maxSavedMs: 0.6,
      differingPixels: -1, totalPixels: 100,
    }))
    const negativePixels = spawnSync(process.execPath, [FRAME_LAB_CLI, 'inspect', negativePixelsFile], { encoding: 'utf8' })
    assert.notEqual(negativePixels.status, 0)
    assert.match(negativePixels.stderr, /not a frame-lab report/)

    await assert.rejects(main(['inspect']), /single report JSON file path/)
    await assert.rejects(main(['inspect', ablateFile, '--view', 'clay-wide']), /inspect is offline/)
    await assert.rejects(main(['inspect', ablateFile, '--view=']), /inspect is offline/)
    await assert.rejects(main(['inspect', ablateFile, '--iters=']), /inspect is offline/)
    await assert.rejects(main(['list', '--passes']), /list takes view options only/)

    // Offline isolation: importing frame-lab.mjs and running inspect must NEVER load kit.mjs, sf-overlay.mjs, or player/serve.ts
    // and must NOT register process exit handlers (e.g. kit.mjs GPU-turn cleanup).
    const isolationProbe = spawnSync(process.execPath, [
      '--input-type=module',
      '-e',
      `
        import assert from 'node:assert/strict'
        import { registerHooks } from 'node:module'
        import { pathToFileURL } from 'node:url'
        const loaded = []
        registerHooks({
          resolve(specifier, context, nextResolve) {
            const res = nextResolve(specifier, context)
            loaded.push(res.url)
            return res
          },
        })
        const beforeExit = process.listeners('exit').length
        const mod = await import(pathToFileURL(process.argv[1]).href)
        const out = await mod.main(['inspect', process.argv[2], '--passes'])
        assert.match(out, /Subpass timings: no-FAR_MODEL/)
        assert.equal(process.listeners('exit').length, beforeExit, 'inspect must not register process exit handlers')
        for (const forbidden of ['/test/kit.mjs', '/test/sf-overlay.mjs', '/player/serve.ts']) {
          assert.equal(loaded.some(u => u.includes(forbidden)), false, 'inspect must not import ' + forbidden)
        }
      `,
      FRAME_LAB_CLI,
      ablateFile,
    ], { encoding: 'utf8' })
    assert.equal(isolationProbe.status, 0, isolationProbe.stderr)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('frame-lab pixel, stats, and heatmap validate CLI arguments offline with exit code 2 without launching Chrome/GPU', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-frame-debug-cli-'))
  try {
    const run = args => {
      const start = performance.now()
      const res = spawnSync(process.execPath, [FRAME_LAB_CLI, ...args], { encoding: 'utf8', timeout: 5_000 })
      return { ...res, elapsedMs: performance.now() - start }
    }

    // --help documents pixel, stats, and heatmap cleanly
    const help = run(['--help'])
    assert.equal(help.status, 0, help.stderr)
    assert.match(help.stdout, /\bpixel\b/)
    assert.match(help.stdout, /\bstats\b/)
    assert.match(help.stdout, /\bheatmap\b/)
    assert.match(help.stdout, /--at-px X,Y/)
    assert.match(help.stdout, /--worst-diff/)
    assert.match(help.stdout, /--kind bucket\|steps\|overdraw\|diff/)

    // pixel bad flags -> exit 2 in < 1s
    const pixelCases = [
      [['pixel'], /exactly one of --at-px X,Y or --worst-diff/],
      [['pixel', '--at-px', '10,10', '--worst-diff', '--const', 'MIRRORS=0'], /exactly one of --at-px X,Y or --worst-diff/],
      [['pixel', '--at-px=-1,5'], /Invalid --at-px/],
      [['pixel', '--at-px', '-1,5'], /ambiguous|Invalid --at-px/],
      [['pixel', '--at-px', '1.5,5'], /Invalid --at-px/],
      [['pixel', '--at-px', '1920,0', '--view', 'clay-calm'], /out of bounds/],
      [['pixel', '--at-px', '0,1080', '--view', 'clay-calm'], /out of bounds/],
      [['pixel', '--at-px', '960,540', '--view', 'clay-calm', '--scale', '0.5'], /out of bounds/],
      [['pixel', '--worst-diff'], /--worst-diff requires a candidate edit/],
      [['pixel', '--worst-diff', '--const', 'MIRRORS=notanumber'], /numeric/],
      [['pixel', '--at-px', '0,0', '--pass', 'march-shade'], /pixel --pass requires a candidate edit/],
      [['pixel', '--at-px', '0,0', '--view', 'no-such-view'], /Unknown view/],
      [['pixel', '--at-px', '0,0', '--preset', 'shade-flags'], /pixel only accepts/],
      [['pixel', '--at-px', '0,0', '--bogus-flag'], /Unknown option/],
      [['pixel', 'extra', '--at-px', '0,0'], /no extra positional/],
    ]
    for (const [args, pattern] of pixelCases) {
      const res = run(args)
      assert.equal(res.status, 2, `${args.join(' ')} expected exit 2, got ${res.status} (stderr: ${res.stderr})`)
      assert.match(res.stderr, pattern)
      assert.ok(res.elapsedMs < 3000, `${args.join(' ')} took ${res.elapsedMs.toFixed(0)}ms`)
    }

    // stats bad flags -> exit 2 in < 1s
    const statsCases = [
      [['stats', '--view', 'no-such-view'], /Unknown view/],
      [['stats', '--preset', 'shade-flags'], /stats only accepts/],
      [['stats', '--pass', 'march-shade'], /stats only accepts/],
      [['stats', '--kind', 'bucket'], /stats only accepts/],
      [['stats', '--out', dir], /got a directory/],
      [['stats', 'extra'], /no extra positional/],
      [['stats', '--bogus-flag'], /Unknown option/],
    ]
    for (const [args, pattern] of statsCases) {
      const res = run(args)
      assert.equal(res.status, 2, `${args.join(' ')} expected exit 2, got ${res.status} (stderr: ${res.stderr})`)
      assert.match(res.stderr, pattern)
      assert.ok(res.elapsedMs < 3000, `${args.join(' ')} took ${res.elapsedMs.toFixed(0)}ms`)
    }

    // heatmap bad flags -> exit 2 in < 1s
    const outPng = join(dir, 'out.png')
    const blockerFile = join(dir, 'not-a-dir')
    writeFileSync(blockerFile, 'x')
    const heatmapCases = [
      [['heatmap'], /Provide --kind/],
      [['heatmap', '--kind', 'invalid', '--out', outPng], /Provide --kind/],
      [['heatmap', '--kind', 'bucket'], /Provide --out/],
      [['heatmap', '--kind', 'bucket', '--out', dir], /got a directory/],
      [['heatmap', '--kind', 'bucket', '--out', join(blockerFile, 'out.png')], /not a directory/],
      [['heatmap', '--kind', 'bucket', '--out', outPng, '--max', '10'], /not --kind bucket/],
      [['heatmap', '--kind', 'diff', '--out', outPng], /requires a candidate edit/],
      [['heatmap', '--kind', 'bucket', '--out', outPng, '--const', 'MIRRORS=0'], /only valid with heatmap --kind diff/],
      [['heatmap', '--kind', 'steps', '--out', outPng, '--max', '0'], /positive finite number/],
      [['heatmap', '--kind', 'overdraw', '--out', outPng, '--view', 'nope'], /Unknown view/],
      [['heatmap', '--kind', 'bucket', '--out', outPng, '--bogus-flag'], /Unknown option/],
    ]
    for (const [args, pattern] of heatmapCases) {
      const res = run(args)
      assert.equal(res.status, 2, `${args.join(' ')} expected exit 2, got ${res.status} (stderr: ${res.stderr})`)
      assert.match(res.stderr, pattern)
      assert.ok(res.elapsedMs < 3000, `${args.join(' ')} took ${res.elapsedMs.toFixed(0)}ms`)
    }

    // Offline isolation: rejecting pixel/stats/heatmap args must NEVER import kit.mjs, sf-overlay.mjs, or player/serve.ts
    const isolationProbe = spawnSync(process.execPath, [
      '--input-type=module',
      '-e',
      `
        import assert from 'node:assert/strict'
        import { registerHooks } from 'node:module'
        import { pathToFileURL } from 'node:url'
        const loaded = []
        registerHooks({
          resolve(specifier, context, nextResolve) {
            const res = nextResolve(specifier, context)
            loaded.push(res.url)
            return res
          },
        })
        const beforeExit = process.listeners('exit').length
        const mod = await import(pathToFileURL(process.argv[1]).href)
        for (const bad of [['pixel', '--at-px=-1,0'], ['stats', '--view', 'nope'], ['heatmap', '--kind', 'bogus', '--out', '/tmp/a.png']]) {
          await assert.rejects(mod.main(bad), err => err.exitCode === 2)
        }
        assert.equal(process.listeners('exit').length, beforeExit)
        for (const forbidden of ['/test/kit.mjs', '/test/sf-overlay.mjs', '/player/serve.ts']) {
          assert.equal(loaded.some(u => u.includes(forbidden)), false, 'debug arg validation must not import ' + forbidden)
        }
      `,
      FRAME_LAB_CLI,
    ], { encoding: 'utf8' })
    assert.equal(isolationProbe.status, 0, isolationProbe.stderr)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fake-march offline proofs verify Blocker 1 (steps Target & resting), Blocker 2 (shadeDrawn-first & BGRA/HDR readback, never marchShot), and worklist stats', async () => {
  const makeFakeDevice = ({ onCopyTex, onCopyBuf }) => {
    const buffers = []
    const textures = []
    return {
      buffers,
      textures,
      createBuffer(desc) {
        const data = new ArrayBuffer(desc.size)
        const buf = {
          desc,
          data,
          mapped: false,
          destroyed: false,
          async mapAsync() { buf.mapped = true },
          getMappedRange() { return data },
          unmap() { buf.mapped = false },
          destroy() { buf.destroyed = true },
        }
        buffers.push(buf)
        return buf
      },
      createTexture(desc) {
        const tex = {
          desc,
          label: desc.label,
          width: desc.size[0],
          height: desc.size[1],
          format: desc.format,
          destroyed: false,
          createView() { return { __viewOf: tex, format: desc.format } },
          destroy() { tex.destroyed = true },
        }
        textures.push(tex)
        return tex
      },
      createCommandEncoder() {
        const ops = []
        return {
          copyTextureToBuffer(src, dst, size) { ops.push({ kind: 'tex2buf', src, dst, size }) },
          copyBufferToBuffer(src, srcOff, dst, dstOff, size) { ops.push({ kind: 'buf2buf', src, srcOff, dst, dstOff, size }) },
          finish() { return { ops } },
        }
      },
      queue: {
        submit(cmds) {
          for (const cmd of cmds) {
            for (const op of cmd.ops) {
              if (op.kind === 'tex2buf') onCopyTex(op)
              else if (op.kind === 'buf2buf') onCopyBuf(op)
            }
          }
        },
      },
    }
  }

  // 1. Blocker 1: readLiveStepsGridInPage passes Target={ color, depth, size, ... }, pauses e.resting, restores in finally, decodes r + g*256
  let seenTarget = null
  let restingDuringDraw = null
  let countAsDrawnDuringDraw = null
  let drawFlags = null
  const visW = 4, visH = 2
  const stepsDevice = makeFakeDevice({
    onCopyTex({ src, dst }) {
      assert.equal(src.texture.label, 'frame-lab-steps-target')
      const out = new Uint8Array(dst.buffer.data)
      // Write step counts: row 0 -> [1, 300, 10, 515], row 1 -> [0, 42, 256, 7]
      const vals = [1, 300, 10, 515, 0, 42, 256, 7]
      for (let y = 0; y < visH; y++) {
        for (let x = 0; x < visW; x++) {
          const v = vals[y * visW + x]
          const o = y * dst.bytesPerRow + x * 4
          out[o] = v & 255
          out[o + 1] = v >>> 8
          out[o + 2] = 0
          out[o + 3] = 255
        }
      }
    },
    onCopyBuf() {},
  })
  const stepsEngine = {
    resting: false,
    flags: 1 | 2 | 4 | 16, // SHADOWS | MIRRORS | HEAT | PICK
    gpu: { device: stepsDevice },
    view: () => ({ eye: [0, 0, 0] }),
    march: {
      countAsDrawn: false,
      vis1Texture: { width: visW, height: visH },
      draw(_enc, target, _v, flags) {
        seenTarget = target
        restingDuringDraw = stepsEngine.resting
        countAsDrawnDuringDraw = stepsEngine.march.countAsDrawn
        drawFlags = flags
      },
    },
  }
  const stepsRaw = await readLiveStepsGridInPage(stepsEngine)
  assert.ok(seenTarget && seenTarget.color && seenTarget.depth, 'Target must have color and depth GPUTextureViews')
  assert.equal(seenTarget.color.__viewOf.label, 'frame-lab-steps-target')
  assert.equal(seenTarget.depth.__viewOf.label, 'frame-lab-steps-depth')
  assert.deepEqual(seenTarget.size, [visW, visH])
  assert.equal(seenTarget.format, 'rgba8unorm')
  assert.equal(restingDuringDraw, true, 'e.resting must be true during COUNT draw')
  assert.equal(countAsDrawnDuringDraw, true, 'countAsDrawn must be true during COUNT draw')
  assert.equal(drawFlags, (1 | 2) | 8, 'HEAT and PICK cleared, COUNT (8) set')
  assert.equal(stepsEngine.resting, false, 'e.resting must be restored in finally')
  assert.equal(stepsEngine.march.countAsDrawn, false, 'countAsDrawn must be restored in finally')
  assert.equal(stepsDevice.buffers.every(b => b.destroyed), true)
  assert.equal(stepsDevice.textures.every(t => t.destroyed), true)
  const stepsBuf = Buffer.from(stepsRaw.stepsB64, 'base64')
  const decodedSteps = new Uint16Array(stepsBuf.buffer, stepsBuf.byteOffset, stepsBuf.byteLength / 2)
  assert.deepEqual([...decodedSteps], [1, 300, 10, 515, 0, 42, 256, 7])

  // Verify e.resting & countAsDrawn restore even when m.draw throws, and missing m.draw fails loudly (no vis1.w fallback).
  stepsEngine.march.draw = () => { throw Error('synthetic draw failure') }
  await assert.rejects(readLiveStepsGridInPage(stepsEngine), /synthetic draw failure/)
  assert.equal(stepsEngine.resting, false)
  assert.equal(stepsEngine.march.countAsDrawn, false)
  stepsEngine.march.draw = undefined
  await assert.rejects(readLiveStepsGridInPage(stepsEngine), /requires engine\.march\.draw/)

  // 2. Blocker 2: readLiveVisPixelInPage snapshots shadeDrawn BEFORE draw, NEVER calls marchShot, reads full-size BGRA target and decodes RGB
  let pixelDrawTarget = null
  let pixelDrawFlags = null
  let pixelRestingDuringDraw = null
  const vis0Tex = { label: 'march-vis0', width: 32, height: 32 }
  const vis1Tex = { label: 'march-vis1', width: 32, height: 32 }
  const tileGridBuf = { label: 'tile-grid', size: 16 }
  const pixelDevice = makeFakeDevice({
    onCopyTex({ src, dst }) {
      if (src.texture === vis0Tex) {
        new Uint32Array(dst.buffer.data, dst.offset ?? 0, 4).set([1, 2, 3, 0x0180000b])
      } else if (src.texture === vis1Tex) {
        new Float32Array(dst.buffer.data, dst.offset ?? 0, 4).set([15.5, 4.25, 0, 0.06])
      } else if (src.texture.label === 'frame-lab-pixel-color-target') {
        assert.deepEqual(src.origin, [20, 18], 'must copy exact full-res (x, y) texel')
        // BGRA8 bytes: B=10, G=120, R=240, A=255
        new Uint8Array(dst.buffer.data, dst.offset ?? 0, 4).set([10, 120, 240, 255])
      }
    },
    onCopyBuf({ src, srcOff, dst }) {
      if (src === tileGridBuf) {
        // (20, 18) -> tile (1, 1) in 2x2 grid -> idx 3 -> offset 12
        assert.equal(srcOff, 12)
        new Uint32Array(dst.data, 0, 1).set([4])
      }
    },
  })
  const pixelEngine = {
    resting: false,
    flags: 3, // SHADOWS | MIRRORS
    gpu: { device: pixelDevice, format: 'bgra8unorm', sceneFormat: undefined },
    view: () => ({ eye: [0, 0, 0] }),
    marchShot() { throw Error('marchShot must NEVER be called by frame pixel!') },
    march: {
      vis0Texture: vis0Tex,
      vis1Texture: vis1Tex,
      tileGridBuf,
      tileGrid: [2, 2],
      shadeDrawn: { key: 'day:mirrors:tiled', tiled: true, wanted: true, mirrors: true, localLights: false },
      draw(_enc, target, _v, flags) {
        pixelDrawTarget = target
        pixelDrawFlags = flags
        pixelRestingDuringDraw = pixelEngine.resting
        // Simulate a draw mutating shadeDrawn after snapshot: must NOT corrupt captured shadeDrawn!
        pixelEngine.march.shadeDrawn = { key: 'corrupted', tiled: false, wanted: false, mirrors: false, localLights: false }
      },
    },
  }
  const pxRes = await readLiveVisPixelInPage({ x: 20, y: 18, readColor: true }, pixelEngine)
  assert.equal(pxRes.shadeDrawn.key, 'day:mirrors:tiled', 'shadeDrawn must be read BEFORE color draw')
  assert.equal(pxRes.shadeDrawn.mirrors, true, 'live mirrors flag preserved even if color draw mutates shadeDrawn')
  assert.equal(pxRes.tileBucket, 4)
  assert.deepEqual(pixelDrawTarget.size, [32, 32], 'color draw uses full visW x visH resolution, not 640x360')
  assert.equal(pixelDrawFlags, 3, 'color draw preserves live e.flags')
  assert.equal(pixelRestingDuringDraw, true)
  assert.equal(pixelEngine.resting, false)
  assert.equal(pxRes.colorFormat, 'bgra8unorm')
  assert.deepEqual(decodeTexelColor(pxRes.rawColorBytes, pxRes.colorFormat).rgba, [240, 120, 10, 255])

  // 3. readLiveWorklistStatsInPage degrades cleanly when optional helpers are absent
  const statsRes = await readLiveWorklistStatsInPage({
    march: {
      shadeDrawn: { key: 'k', tiled: false, wanted: true, mirrors: false, localLights: false },
      vis0Texture: { width: 1920, height: 1080 },
      sparseVis: false,
      splitRefl: false,
      reflRan: false,
      tileListsRan: false,
    },
  })
  assert.equal(statsRes.tiles, null)
  assert.equal(statsRes.edges, null)
  assert.equal(statsRes.refl, null)
  assert.equal(statsRes.tileListsRan, false)
})

test('summary() in initScript embeds stages[] for compute and render pipelines and compile() swaps candidate stages/modules', async () => {
  // 1. Direct helper checks for extractPipelineStages + matchCandidatePipeline + validateMatrix
  const computeMod = { label: 'march-vis' }
  const shadeMod = { label: 'march-shade' }
  const modMap = new WeakMap([
    [computeMod, { label: 'march-vis', code: '@compute @workgroup_size(8,8) fn cs_vis_coarse() {}' }],
    [shadeMod, { label: 'march-shade', code: '@vertex fn vs() -> @builtin(position) vec4f { return vec4f(0); } @fragment fn fs() -> @location(0) vec4f { return vec4f(1); }' }],
  ])
  const compStages = extractPipelineStages(
    { compute: { module: computeMod, entryPoint: 'cs_vis_coarse', constants: { MIRRORS: 1, FAR_LATER: 1 } } },
    m => modMap.get(m),
  )
  assert.deepEqual(compStages, [{
    stage: 'compute',
    entryPoint: 'cs_vis_coarse',
    code: '@compute @workgroup_size(8,8) fn cs_vis_coarse() {}',
    constants: { MIRRORS: 1, FAR_LATER: 1 },
  }])
  const rendStages = extractPipelineStages(
    {
      vertex: { module: shadeMod, entryPoint: 'vs' },
      fragment: { module: shadeMod, entryPoint: 'fs', constants: { USE_GI: 1 } },
    },
    m => modMap.get(m),
  )
  assert.equal(rendStages.length, 2)
  assert.equal(rendStages[0].stage, 'vertex')
  assert.equal(rendStages[0].entryPoint, 'vs')
  assert.deepEqual(rendStages[0].constants, {})
  assert.equal(rendStages[1].stage, 'fragment')
  assert.equal(rendStages[1].entryPoint, 'fs')
  assert.deepEqual(rendStages[1].constants, { USE_GI: 1 })
  assert.equal(rendStages[0].code, rendStages[1].code)

  const matched = matchCandidatePipeline(
    { label: 'march-shade day', shaders: ['march-shade'], stages: rendStages },
    [
      { label: 'march-shade night', shaders: ['march-shade'], stages: rendStages },
      { label: 'march-shade day', shaders: ['march-shade'], stages: rendStages },
    ],
  )
  assert.equal(matched?.label, 'march-shade day')
  assert.equal(validateMatrix([{ name: 'cand-overlay', shaderModules: { 'march-shade': 'fn x() {}' } }])[0].name, 'cand-overlay')
  assert.equal(validateMatrix([{ name: 'cand-dist', pipelineStages: [{ label: 'p', stages: compStages }] }])[0].name, 'cand-dist')
  assert.throws(() => validateMatrix([{ name: 'bad', shaderModules: { 'march-shade': 123 } }]), /shaderModules/)
  assert.throws(() => validateMatrix([{ name: 'bad', pipelineStages: ['nope'] }]), /pipelineStages/)

  // 2. End-to-end execution of initScript in a fake WebGPU context verifying summary() emits exact stages[]
  class FakeGPUBuffer {
    constructor(desc) { this.size = desc.size; this.usage = desc.usage; this.label = desc.label ?? '' }
    destroy() {}
  }
  class FakeGPUTexture {
    constructor(desc) {
      this.label = desc.label ?? ''
      this.width = desc.size[0]
      this.height = desc.size[1]
      this.depthOrArrayLayers = 1
      this.format = desc.format
      this.sampleCount = desc.sampleCount ?? 1
      this.mipLevelCount = 1
      this.dimension = '2d'
      this.usage = desc.usage
    }
    createView() { return { __tex: this } }
    destroy() {}
  }
  class FakeGPUCanvasContext {
    getCurrentTexture() { return new FakeGPUTexture({ label: 'swapchain', size: [4, 4], format: 'bgra8unorm', usage: 0x10 }) }
  }
  class FakeGPUAdapter {
    constructor() { this.features = new Set(['timestamp-query']) }
    async requestDevice(desc) { return new FakeGPUDevice(desc) }
  }
  class FakeGPUQueue {
    submit() {}
    writeBuffer() {}
    writeTexture() {}
    copyExternalImageToTexture() {}
  }
  class FakeGPUDevice {
    constructor() {
      this.features = new Set(['timestamp-query'])
      this.queue = new FakeGPUQueue()
    }
    pushErrorScope() {}
    async popErrorScope() { return null }
    createShaderModule(desc) { return { label: desc.label ?? '', code: desc.code, async getCompilationInfo() { return { messages: [] } } } }
    createComputePipeline(desc) { return { label: desc.label ?? '' } }
    createRenderPipeline(desc) { return { label: desc.label ?? '' } }
    async createComputePipelineAsync(desc) { return { label: desc.label ?? '' } }
    async createRenderPipelineAsync(desc) { return { label: desc.label ?? '' } }
    createBindGroupLayout(desc) { return { label: desc.label ?? '' } }
    createBindGroup(desc) { return { label: desc.label ?? '' } }
    createBuffer(desc) { return new FakeGPUBuffer(desc) }
    createTexture(desc) { return new FakeGPUTexture(desc) }
    createCommandEncoder() {
      return {
        beginComputePass() { return { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} } },
        beginRenderPass() { return { setPipeline() {}, setBindGroup() {}, draw() {}, end() {} } },
        copyBufferToBuffer() {},
        copyTextureToTexture() {},
        finish() { return {} },
      }
    }
  }
  const rafQueue = []
  const sandbox = {
    GPUDevice: FakeGPUDevice,
    GPUAdapter: FakeGPUAdapter,
    GPUQueue: FakeGPUQueue,
    GPUCanvasContext: FakeGPUCanvasContext,
    GPUTexture: FakeGPUTexture,
    GPUBuffer: FakeGPUBuffer,
    GPUBufferUsage: { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, STORAGE: 128, QUERY_RESOLVE: 512 },
    GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, RENDER_ATTACHMENT: 16, STORAGE_BINDING: 8 },
    GPUMapMode: { READ: 1 },
    requestAnimationFrame: fn => { rafQueue.push(fn); return rafQueue.length },
    setTimeout,
    clearTimeout,
    performance,
    window: {},
    document: { documentElement: { dataset: {} } },
  }
  sandbox.globalThis = sandbox
  sandbox.window.requestAnimationFrame = sandbox.requestAnimationFrame
  runInNewContext(initScript, sandbox)

  const device = new FakeGPUDevice()
  const visWgsl = 'override MIRRORS: u32 = 1u;\n@compute @workgroup_size(8,8) fn cs_vis_coarse() {}'
  const shadeWgsl = 'override USE_GI: u32 = 1u;\n@vertex fn vs() -> @builtin(position) vec4f { return vec4f(0); }\n@fragment fn fs() -> @location(0) vec4f { return vec4f(1); }'
  const visMod = device.createShaderModule({ label: 'march-vis', code: visWgsl })
  const shadeModGpu = device.createShaderModule({ label: 'march-shade', code: shadeWgsl })
  const visPipe = await device.createComputePipelineAsync({
    label: 'march-vis-coarse far',
    compute: { module: visMod, entryPoint: 'cs_vis_coarse', constants: { MIRRORS: 1, FAR_MODEL: 1 } },
  })
  const shadePipe = await device.createRenderPipelineAsync({
    label: 'march-shade day',
    vertex: { module: shadeModGpu, entryPoint: 'vs' },
    fragment: { module: shadeModGpu, entryPoint: 'fs', constants: { USE_GI: 1 } },
  })
  const visBgl = device.createBindGroupLayout({
    entries: [{ binding: 0, storageTexture: { access: 'write-only', format: 'rgba32uint' } }],
  })
  const visOut = device.createTexture({ label: 'march-vis0', size: [4, 4], format: 'rgba32uint', usage: 8 })
  const visBg = device.createBindGroup({ layout: visBgl, entries: [{ binding: 0, resource: visOut.createView() }] })
  const shadeOut = device.createTexture({ label: 'scene-hdr', size: [4, 4], format: 'rgba16float', usage: 16 })

  // Arm list capture (label = undefined) to inspect BOTH compute + render pass summaries in one frame
  const capturePromise = sandbox.window.frameLab.capture(undefined)
  const enc = device.createCommandEncoder()
  const cp = enc.beginComputePass({ label: 'march-vis-coarse' })
  cp.setPipeline(visPipe)
  cp.setBindGroup(0, visBg)
  cp.dispatchWorkgroups(1, 1, 1)
  cp.end()
  const rp = enc.beginRenderPass({ label: 'march-shade', colorAttachments: [{ view: shadeOut.createView() }] })
  rp.setPipeline(shadePipe)
  rp.draw(3)
  rp.end()
  device.queue.submit([enc.finish()])
  while (rafQueue.length) rafQueue.shift()(16)

  const passes = await capturePromise
  assert.equal(passes.length, 2)
  // Verify exact JSON round-trip and backwards-compatible fields + new stages[]
  const roundTripped = JSON.parse(JSON.stringify(passes))
  const visSummary = roundTripped[0]
  assert.equal(visSummary.label, 'march-vis-coarse')
  assert.equal(visSummary.dispatches, 1)
  assert.deepEqual(visSummary.pipelines[0].shaders, ['march-vis'])
  assert.deepEqual(visSummary.pipelines[0].entries, ['cs_vis_coarse'])
  assert.deepEqual(visSummary.pipelines[0].constants, { MIRRORS: 1, FAR_MODEL: 1 })
  assert.deepEqual(visSummary.pipelines[0].stages, [{
    stage: 'compute',
    entryPoint: 'cs_vis_coarse',
    code: visWgsl,
    constants: { MIRRORS: 1, FAR_MODEL: 1 },
  }])

  const shadeSummary = roundTripped[1]
  assert.equal(shadeSummary.label, 'march-shade')
  assert.equal(shadeSummary.draws, 1)
  assert.deepEqual(shadeSummary.pipelines[0].shaders, ['march-shade'])
  assert.deepEqual(shadeSummary.pipelines[0].entries, ['vs', 'fs'])
  assert.deepEqual(shadeSummary.pipelines[0].constants, { USE_GI: 1 })
  assert.deepEqual(shadeSummary.pipelines[0].stages, [
    { stage: 'vertex', entryPoint: 'vs', code: shadeWgsl, constants: {} },
    { stage: 'fragment', entryPoint: 'fs', code: shadeWgsl, constants: { USE_GI: 1 } },
  ])

  // 3. Blocker 1 regression: reject incompatible stage types (compute vs render, missing vertex/code) and apply candidate entryPoint
  assert.equal(
    matchCandidatePipeline(
      { label: 'march-vis-coarse far', shaders: ['march-vis'], stages: compStages },
      [{ label: 'march-vis-coarse far', shaders: ['march-vis'], stages: [{ stage: 'fragment', entryPoint: 'fs', code: 'fn fs(){}', constants: {} }] }],
    ),
    null,
    'label-only match with incompatible compute vs fragment stage must be rejected',
  )
  assert.equal(
    matchCandidatePipeline(
      { label: 'march-shade day', shaders: ['march-shade'], stages: rendStages },
      [{ label: 'march-shade day', shaders: ['march-shade'], stages: [{ stage: 'fragment', entryPoint: 'fs', code: 'fn fs(){}', constants: {} }] }],
    ),
    null,
    'render candidate missing vertex stage must not match a vertex+fragment render pipeline',
  )

  // Freeze march-vis-coarse pass on a second fake device to verify compile() entryPoint swap, incompatibility rejection, and zero unhandled rejections
  const compiledDescs = []
  let failComputeBuilds = false
  class BenchFakeDevice extends FakeGPUDevice {
    async createComputePipelineAsync(desc) {
      compiledDescs.push(desc)
      if (failComputeBuilds) throw new Error('synthetic pipeline build reject')
      return { label: desc.label ?? '' }
    }
    createQuerySet() { return { destroy() {} } }
  }
  const benchDevice = new BenchFakeDevice()
  const vMod = benchDevice.createShaderModule({ label: 'march-vis', code: visWgsl })
  const vPipe = await benchDevice.createComputePipelineAsync({
    label: 'march-vis-coarse far',
    compute: { module: vMod, entryPoint: 'cs_vis_coarse', constants: { MIRRORS: 1 } },
  })
  const vPipe2 = await benchDevice.createComputePipelineAsync({
    label: 'march-vis-edges far',
    compute: { module: vMod, entryPoint: 'cs_vis_edges', constants: { MIRRORS: 1 } },
  })
  compiledDescs.length = 0
  const vBgl = benchDevice.createBindGroupLayout({
    entries: [{ binding: 0, storageTexture: { access: 'write-only', format: 'rgba32uint' } }],
  })
  const vOut = benchDevice.createTexture({ label: 'march-vis0', size: [2, 2], format: 'rgba32uint', usage: 8 })
  const vBg = benchDevice.createBindGroup({ layout: vBgl, entries: [{ binding: 0, resource: vOut.createView() }] })
  const sandbox2 = {
    GPUDevice: BenchFakeDevice,
    GPUAdapter: FakeGPUAdapter,
    GPUQueue: FakeGPUQueue,
    GPUCanvasContext: FakeGPUCanvasContext,
    GPUTexture: FakeGPUTexture,
    GPUBuffer: FakeGPUBuffer,
    GPUBufferUsage: { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, STORAGE: 128, QUERY_RESOLVE: 512 },
    GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, RENDER_ATTACHMENT: 16, STORAGE_BINDING: 8 },
    GPUMapMode: { READ: 1 },
    requestAnimationFrame: fn => { rafQueue.push(fn); return rafQueue.length },
    setTimeout,
    clearTimeout,
    performance,
    window: {},
    document: { documentElement: { dataset: {} } },
  }
  sandbox2.globalThis = sandbox2
  sandbox2.window.requestAnimationFrame = sandbox2.requestAnimationFrame
  runInNewContext(initScript, sandbox2)
  const benchDev2 = new BenchFakeDevice()
  const vMod2 = benchDev2.createShaderModule({ label: 'march-vis', code: visWgsl })
  const p1 = await benchDev2.createComputePipelineAsync({
    label: 'march-vis-coarse far',
    compute: { module: vMod2, entryPoint: 'cs_vis_coarse', constants: { MIRRORS: 1 } },
  })
  const p2 = await benchDev2.createComputePipelineAsync({
    label: 'march-vis-edges far',
    compute: { module: vMod2, entryPoint: 'cs_vis_edges', constants: { MIRRORS: 1 } },
  })
  compiledDescs.length = 0
  const bgl2 = benchDev2.createBindGroupLayout({
    entries: [{ binding: 0, storageTexture: { access: 'write-only', format: 'rgba32uint' } }],
  })
  const out2 = benchDev2.createTexture({ label: 'march-vis0', size: [2, 2], format: 'rgba32uint', usage: 8 })
  const bg2 = benchDev2.createBindGroup({ layout: bgl2, entries: [{ binding: 0, resource: out2.createView() }] })
  const freezePromise = sandbox2.window.frameLab.capture('march-vis-coarse')
  const enc2 = benchDev2.createCommandEncoder()
  const cp2 = enc2.beginComputePass({ label: 'march-vis-coarse' })
  cp2.setPipeline(p1)
  cp2.setBindGroup(0, bg2)
  cp2.dispatchWorkgroups(1, 1, 1)
  cp2.setPipeline(p2)
  cp2.dispatchWorkgroups(1, 1, 1)
  cp2.end()
  benchDev2.queue.submit([enc2.finish()])
  await freezePromise

  // Incompatible candidate (wrong stage type) must fail loudly instead of silently returning zero swaps
  await assert.rejects(
    sandbox2.window.frameLab.bench({
      variant: {
        name: 'incompat',
        pipelineStages: [{ label: 'march-vis-coarse far', shaders: ['march-vis'], stages: [{ stage: 'fragment', entryPoint: 'fs', code: 'fn fs(){}', constants: {} }] }],
      },
      order: abba(2),
      preview: false,
    }),
    /No compatible candidate pipeline matched/,
  )

  // Candidate with renamed entryPoint compiles using the candidate's entryPoint (not the base cs_vis_coarse!)
  failComputeBuilds = true
  const unhandled = []
  const onUnhandled = reason => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  try {
    await assert.rejects(
      sandbox2.window.frameLab.bench({
        variant: {
          name: 'renamed-entry',
          pipelineStages: [
            { label: 'march-vis-coarse far', shaders: ['march-vis'], stages: [{ stage: 'compute', entryPoint: 'cs_vis_coarse_v2', code: '@compute @workgroup_size(8,8) fn cs_vis_coarse_v2() {}', constants: { MIRRORS: 0 } }] },
            { label: 'march-vis-edges far', shaders: ['march-vis'], stages: [{ stage: 'compute', entryPoint: 'cs_vis_edges_v2', code: '@compute @workgroup_size(8,8) fn cs_vis_edges_v2() {}', constants: { MIRRORS: 0 } }] },
          ],
        },
        order: abba(2),
        preview: false,
      }),
      /synthetic pipeline build reject/,
    )
    await new Promise(r => setTimeout(r, 10))
  } finally {
    process.off('unhandledRejection', onUnhandled)
    failComputeBuilds = false
  }
  assert.equal(unhandled.length, 0, 'multiple rejecting pipeline builds must produce zero unhandled rejections')
  assert.equal(compiledDescs.length, 2)
  assert.equal(compiledDescs[0].compute.entryPoint, 'cs_vis_coarse_v2')
  assert.equal(compiledDescs[1].compute.entryPoint, 'cs_vis_edges_v2')

  // Round-2 Blocker 1 regression: 6-bucket tiledShadeDesc matching disambiguates by TILE_BUCKET,
  // handles GTAO label suffix differences, and rejects missing/ambiguous buckets instead of collapsing onto bucket 0!
  const bucketNames = ['fallback', 'sky', 'ground', 'wall', 'soft', 'surveyed']
  const makeTiledPipe = (prefix, bucket, extraFragConsts = {}, codeTag = 'base') => ({
    label: `${prefix} tile:${bucketNames[bucket]}`,
    shaders: ['march-shade'],
    stages: [
      { stage: 'vertex', entryPoint: 'vsTile', code: `// vs ${codeTag} b${bucket}`, constants: { TILE_BUCKET: bucket } },
      { stage: 'fragment', entryPoint: 'fs', code: `// fs ${codeTag} b${bucket}`, constants: { CLASS: bucket, ...extraFragConsts } },
    ],
  })
  const base6 = bucketNames.map((_, b) => makeTiledPipe('march-shade day GTAO', b, { USE_GTAO: 1 }, 'base'))
  const cand6NoGtao = bucketNames.map((_, b) => makeTiledPipe('march-shade day', b, { USE_GTAO: 0 }, 'cand'))
  for (let b = 0; b < 6; b++) {
    const matched = matchCandidatePipeline(base6[b], cand6NoGtao)
    assert.ok(matched, `bucket ${b} (${bucketNames[b]}) should match despite GTAO label suffix difference`)
    assert.equal(matched.stages[0].constants.TILE_BUCKET, b)
    assert.equal(matched.stages[1].code, `// fs cand b${b}`)
  }

  // Missing surveyed bucket (only 5 buckets in candidate) must return null for bucket 5 — NEVER bucket 0!
  const cand5MissingSurveyed = cand6NoGtao.slice(0, 5)
  for (let b = 0; b < 5; b++) {
    assert.equal(matchCandidatePipeline(base6[b], cand5MissingSurveyed)?.stages[0].constants.TILE_BUCKET, b)
  }
  assert.equal(matchCandidatePipeline(base6[5], cand5MissingSurveyed), null, 'missing surveyed bucket must not collapse onto bucket 0')

  // Ambiguous duplicate candidates (two distinct candidates with same stageSig, shader, and constants) must return null
  const dupCandA = { label: 'custom-a', shaders: ['custom'], stages: [{ stage: 'compute', entryPoint: 'cs', code: '// a', constants: { K: 1 } }] }
  const dupCandB = { label: 'custom-b', shaders: ['custom'], stages: [{ stage: 'compute', entryPoint: 'cs', code: '// b', constants: { K: 1 } }] }
  const baseCustom = { label: 'custom-base', shaders: ['custom'], stages: [{ stage: 'compute', entryPoint: 'cs', code: '// base', constants: { K: 1 } }] }
  assert.equal(matchCandidatePipeline(baseCustom, [dupCandA, dupCandB]), null, 'ambiguous candidates must be rejected')

  // Incomplete candidate match in compile() (5 of 6 tiled buckets matched, bucket 5 missing) must fail loudly!
  const sandbox3 = {
    GPUDevice: BenchFakeDevice,
    GPUAdapter: FakeGPUAdapter,
    GPUQueue: FakeGPUQueue,
    GPUCanvasContext: FakeGPUCanvasContext,
    GPUTexture: FakeGPUTexture,
    GPUBuffer: FakeGPUBuffer,
    GPUBufferUsage: { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, STORAGE: 128, QUERY_RESOLVE: 512 },
    GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, RENDER_ATTACHMENT: 16, STORAGE_BINDING: 8 },
    GPUMapMode: { READ: 1 },
    requestAnimationFrame: fn => { rafQueue.push(fn); return rafQueue.length },
    setTimeout,
    clearTimeout,
    performance,
    window: {},
    document: { documentElement: { dataset: {} } },
  }
  sandbox3.globalThis = sandbox3
  sandbox3.window.requestAnimationFrame = sandbox3.requestAnimationFrame
  runInNewContext(initScript, sandbox3)
  const benchDev3 = new BenchFakeDevice()
  const shadeMod3 = benchDev3.createShaderModule({ label: 'march-shade', code: '@vertex fn vsTile(){} @fragment fn fs(){}' })
  const tiledPipes3 = []
  for (let b = 0; b < 6; b++) {
    tiledPipes3.push(await benchDev3.createRenderPipelineAsync({
      label: `march-shade day GTAO tile:${bucketNames[b]}`,
      vertex: { module: shadeMod3, entryPoint: 'vsTile', constants: { TILE_BUCKET: b } },
      fragment: { module: shadeMod3, entryPoint: 'fs', constants: { CLASS: b, USE_GTAO: 1 } },
    }))
  }
  const colorTex3 = benchDev3.createTexture({ label: 'scene-color', size: [2, 2], format: 'rgba16float', usage: 16 })
  const freezeTiled = sandbox3.window.frameLab.capture('march-shade')
  const enc3 = benchDev3.createCommandEncoder()
  const rp3 = enc3.beginRenderPass({ label: 'march-shade', colorAttachments: [{ view: colorTex3.createView(), loadOp: 'clear', storeOp: 'store' }] })
  for (const tp of tiledPipes3) {
    rp3.setPipeline(tp)
    rp3.draw(6, 1)
  }
  rp3.end()
  benchDev3.queue.submit([enc3.finish()])
  await freezeTiled

  await assert.rejects(
    sandbox3.window.frameLab.bench({
      variant: { name: 'missing-surveyed', pipelineStages: cand5MissingSurveyed },
      order: abba(2),
      preview: false,
    }),
    /Incomplete or ambiguous candidate pipeline match.*tile:surveyed/,
  )
})

test('frame bench --cand-overlay and --cand-dist validate CLI args offline (exit 2) and resolve worktree/dist candidates', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-frame-cand-'))
  try {
    const baseDist = join(dir, 'base-dist')
    const candDist = join(dir, 'cand-dist')
    const brokenDist = join(dir, 'broken-dist')
    mkdirSync(join(baseDist, 'sf'), { recursive: true })
    mkdirSync(join(candDist, 'sf'), { recursive: true })
    mkdirSync(brokenDist, { recursive: true })
    writeFileSync(join(baseDist, 'sf', 'index.html'), '<!doctype html>')
    writeFileSync(join(candDist, 'sf', 'index.html'), '<!doctype html>')

    const run = args => {
      const start = performance.now()
      const res = spawnSync(process.execPath, [FRAME_LAB_CLI, ...args], { encoding: 'utf8', timeout: 5_000 })
      return { ...res, elapsedMs: performance.now() - start }
    }

    const help = run(['--help'])
    assert.equal(help.status, 0, help.stderr)
    assert.match(help.stdout, /--cand-overlay/)
    assert.match(help.stdout, /--cand-dist <dir>/)

    const badCases = [
      [['bench', '--pass', 'march-shade', '--dist', baseDist, '--cand-overlay', '--cand-dist', candDist], /at most one of --cand-overlay or --cand-dist/],
      [['bench', '--pass', 'march-shade', '--dist', baseDist, '--cand-overlay', '--replace', 'a=b'], /cannot be combined with --wgsl, --replace, or --patch/],
      [['bench', '--pass', 'march-shade', '--dist', baseDist, '--cand-dist', candDist, '--replace', 'a=b'], /cannot be combined with --wgsl, --replace, or --patch/],
      [['bench', '--pass', 'march-shade', '--dist', baseDist, '--cand-dist', candDist, '--wgsl', 'foo.wgsl'], /cannot be combined with --wgsl, --replace, or --patch/],
      [['bench', '--pass', 'march-shade', '--dist', baseDist, '--cand-dist', join(dir, 'missing-dist')], /does not exist/],
      [['bench', '--pass', 'march-shade', '--dist', baseDist, '--cand-dist', brokenDist], /missing .*sf\/index\.html/],
      [['bench', '--pass', 'march-shade', '--dist', brokenDist, '--cand-overlay'], /missing .*sf\/index\.html/],
      [['bench', '--pass', 'march-shade', '--dist', baseDist, '--cand-overlay', '--const', 'MIRRORS=nope'], /Invalid --const/],
      [['bench', '--pass', 'march-shade', '--cand-dist'], /argument missing|Expected a directory/],
      [['list', '--cand-overlay'], /only valid for bench/],
      [['ablate', '--pass', 'march-shade', '--preset', 'shade-flags', '--cand-dist', candDist], /only valid for bench/],
      [['pixel', '--at-px', '0,0', '--cand-overlay'], /pixel only accepts/],
      [['stats', '--cand-dist', candDist], /stats only accepts/],
      [['heatmap', '--kind', 'bucket', '--out', join(dir, 'h.png'), '--cand-overlay'], /heatmap only accepts/],
    ]
    for (const [args, pattern] of badCases) {
      const res = run(args)
      assert.equal(res.status, 2, `${args.join(' ')} expected exit 2, got ${res.status} (stderr: ${res.stderr})`)
      assert.match(res.stderr, pattern)
      assert.ok(res.elapsedMs < 3000)
    }

    // Valid option combos return normalized mode + resolved paths
    const validOverlay = validateBenchCandidateOptions({ dist: baseDist, 'cand-overlay': true, replace: [], const: [] })
    assert.deepEqual(validOverlay, { mode: 'cand-overlay', baseDist, candDist: null })
    const validDist = validateBenchCandidateOptions({ dist: baseDist, 'cand-dist': candDist, replace: [], const: [] })
    assert.deepEqual(validDist, { mode: 'cand-dist', baseDist, candDist })

    // readLiveMarchRuntimeInPage + normalizeLiveMarchRuntime
    const snap = readLiveMarchRuntimeInPage({
      world: { stride: 1024, levels: [{ grid: [16, 8, 16] }], options: { grid: [16, 8, 16], bricks: true, surveyedWalls: true, fine: 0, fineSun: false } },
      gpu: { canF16: true },
      march: { canGroundTrails: true, behind: false },
    })
    const norm = normalizeLiveMarchRuntime(snap)
    assert.equal(norm.world.stride, 1024)
    assert.equal(norm.canF16, true)

    // 1. --cand-overlay direct worktree extraction for march-shade + march-vis (zero browser capture needed!)
    let fallbackCalled = false
    const directRes = await resolveCandidateBenchVariant({
      mode: 'cand-overlay',
      baseDist,
      candDist: null,
      basePasses: [
        { label: 'march-shade', pipelines: [{ label: 'march-shade day', shaders: ['march-shade'] }] },
        { label: 'march-vis-coarse', pipelines: [{ label: 'march-vis-coarse', shaders: ['march-vis'] }] },
      ],
      runtime: norm,
      constants: { USE_GI: 0 },
      captureCandidatePasses: async () => { fallbackCalled = true; return [] },
    })
    assert.equal(fallbackCalled, false, 'march-shade and march-vis should extract directly from live worktree without second browser capture')
    assert.equal(directRes.name, 'cand-overlay')
    assert.ok(typeof directRes.shaderModules['march-shade'] === 'string' && directRes.shaderModules['march-shade'].includes('@fragment'))
    assert.ok(typeof directRes.shaderModules['march-vis'] === 'string' && directRes.shaderModules['march-vis'].includes('cs_vis_coarse'))
    assert.deepEqual(directRes.constants, { USE_GI: 0 })

    // 2. --cand-overlay falls back to overlay browser capture when pass has uncovered custom shaders (e.g. far/gtao)
    const overlayCaptureCalls = []
    const fallbackRes = await resolveCandidateBenchVariant({
      mode: 'cand-overlay',
      baseDist,
      candDist: null,
      basePasses: [{ label: 'gtao-main', pipelines: [{ label: 'gtao-pipe', shaders: ['gtao'] }] }],
      runtime: norm,
      captureCandidatePasses: async (req) => {
        overlayCaptureCalls.push(req)
        return [{
          label: 'gtao-main',
          pipelines: [{
            label: 'gtao-pipe',
            shaders: ['gtao'],
            stages: [{ stage: 'compute', entryPoint: 'cs_gtao', code: '@compute @workgroup_size(8,8) fn cs_gtao() {}', constants: { RADIUS: 4 } }],
          }],
        }]
      },
    })
    assert.deepEqual(overlayCaptureCalls, [{ distDir: baseDist, useOverlay: true }])
    assert.equal(fallbackRes.pipelineStages.length, 1)
    assert.equal(fallbackRes.pipelineStages[0].label, 'gtao-pipe')
    assert.equal(fallbackRes.pipelineStages[0].stages[0].entryPoint, 'cs_gtao')

    // 3. --cand-dist captures candidate stages from second built dist (useOverlay: false) and preserves constants
    const distCaptureCalls = []
    const candDistRes = await resolveCandidateBenchVariant({
      mode: 'cand-dist',
      baseDist,
      candDist,
      basePasses: [{ label: 'march-shade', pipelines: [{ label: 'march-shade day', shaders: ['march-shade'] }] }],
      runtime: norm,
      constants: { MIRRORS: 0 },
      captureCandidatePasses: async (req) => {
        distCaptureCalls.push(req)
        return [{
          label: 'march-shade',
          pipelines: [{
            label: 'march-shade day',
            shaders: ['march-shade'],
            stages: [
              { stage: 'vertex', entryPoint: 'vs', code: '// cand vs', constants: {} },
              { stage: 'fragment', entryPoint: 'fs', code: '// cand fs', constants: { USE_GI: 1 } },
            ],
          }],
        }]
      },
    })
    assert.deepEqual(distCaptureCalls, [{ distDir: candDist, useOverlay: false }])
    assert.equal(candDistRes.name, 'cand-dist')
    assert.equal(candDistRes.pipelineStages.length, 1)
    assert.equal(candDistRes.pipelineStages[0].stages[1].code, '// cand fs')
    assert.deepEqual(candDistRes.constants, { MIRRORS: 0 })

    // flattenCapturedPasses deduplicates identical pipeline entries (even with reordered constants keys)
    // while keeping distinct pipelines that share label/entryPoint but differ in constants (e.g. FAST_SHADE 0 vs 1) or WGSL!
    const flat = flattenCapturedPasses([
      { label: 'p1', pipelines: [{ label: 'dup', shaders: ['s'], stages: [{ stage: 'compute', entryPoint: 'main', code: 'x', constants: { A: 1, B: 2 } }] }] },
      { label: 'p2', pipelines: [{ label: 'dup', shaders: ['s'], stages: [{ stage: 'compute', entryPoint: 'main', code: 'x', constants: { B: 2, A: 1 } }] }] },
    ])
    assert.equal(flat.length, 1)

    // Regression: two tiledShadeDesc pipelines with identical label & entryPoint but distinct FAST_SHADE (0 vs 1)
    // (or distinct WGSL) must BOTH survive resolveCandidateBenchVariant() and match their corresponding base pipeline!
    const sharedTileLabel = 'march-shade day tile:wall'
    const baseFast0 = {
      label: sharedTileLabel,
      shaders: ['march-shade'],
      stages: [
        { stage: 'vertex', entryPoint: 'vsTile', code: '// base vs', constants: { TILE_BUCKET: 3 } },
        { stage: 'fragment', entryPoint: 'fs', code: '// base fs', constants: { CLASS: 3, FAST_SHADE: 0 } },
      ],
    }
    const baseFast1 = {
      label: sharedTileLabel,
      shaders: ['march-shade'],
      stages: [
        { stage: 'vertex', entryPoint: 'vsTile', code: '// base vs', constants: { TILE_BUCKET: 3 } },
        { stage: 'fragment', entryPoint: 'fs', code: '// base fs', constants: { CLASS: 3, FAST_SHADE: 1 } },
      ],
    }
    const fastShadeVariant = await resolveCandidateBenchVariant({
      mode: 'cand-dist',
      baseDist,
      candDist,
      basePasses: [{ label: 'march-shade', pipelines: [baseFast0, baseFast1] }],
      runtime: norm,
      captureCandidatePasses: async () => [{
        label: 'march-shade',
        pipelines: [
          {
            label: sharedTileLabel,
            shaders: ['march-shade'],
            stages: [
              { stage: 'vertex', entryPoint: 'vsTile', code: '// cand vs', constants: { TILE_BUCKET: 3 } },
              { stage: 'fragment', entryPoint: 'fs', code: '// cand fs fast0', constants: { CLASS: 3, FAST_SHADE: 0 } },
            ],
          },
          {
            label: sharedTileLabel,
            shaders: ['march-shade'],
            stages: [
              { stage: 'vertex', entryPoint: 'vsTile', code: '// cand vs', constants: { TILE_BUCKET: 3 } },
              { stage: 'fragment', entryPoint: 'fs', code: '// cand fs fast1', constants: { CLASS: 3, FAST_SHADE: 1 } },
            ],
          },
        ],
      }],
    })
    assert.equal(fastShadeVariant.pipelineStages.length, 2, 'FAST_SHADE 0 and 1 variants must not collapse during deduplication')
    assert.equal(matchCandidatePipeline(baseFast0, fastShadeVariant.pipelineStages)?.stages[1].code, '// cand fs fast0')
    assert.equal(matchCandidatePipeline(baseFast1, fastShadeVariant.pipelineStages)?.stages[1].code, '// cand fs fast1')
    // Same label, entryPoint, and constants but distinct WGSL must also stay distinct
    const distinctWgslFlat = flattenCapturedPasses([{
      label: 'p',
      pipelines: [
        { label: 'same', shaders: ['s'], stages: [{ stage: 'compute', entryPoint: 'cs', code: '// v1', constants: { K: 1 } }] },
        { label: 'same', shaders: ['s'], stages: [{ stage: 'compute', entryPoint: 'cs', code: '// v2', constants: { K: 1 } }] },
      ],
    }])
    assert.equal(distinctWgslFlat.length, 2)

    // extractWorktreeCandidate reports uncovered shaders accurately, including TAA (which depends on live viewport/config)
    const partial = await extractWorktreeCandidate({
      basePasses: [
        { label: 'custom', pipelines: [{ label: 'custom', shaders: ['unknown-pass'] }] },
        { label: 'taa-resolve', pipelines: [{ label: 'taa', shaders: ['taa'] }] },
      ],
      runtime: norm,
    })
    assert.deepEqual(partial.uncoveredShaders, ['taa', 'unknown-pass'])

    // Blocker 2 regression: direct puffs extraction captures BOTH vertex and fragment stages on every render pipeline
    const puffsPipelines = await extractPuffsCandidatePipelines('rgba16float')
    assert.ok(puffsPipelines.length > 0, 'expected puffs pipelines')
    const puffsRenderPipelines = puffsPipelines.filter(p => p.stages.some(s => s.stage === 'fragment'))
    assert.ok(puffsRenderPipelines.length > 0, 'expected puffs render pipelines')
    for (const rp of puffsRenderPipelines) {
      const vs = rp.stages.find(s => s.stage === 'vertex')
      const fs = rp.stages.find(s => s.stage === 'fragment')
      assert.ok(vs && typeof vs.code === 'string' && vs.code.includes('@vertex'), `puffs pipeline "${rp.label}" must include vertex stage WGSL`)
      assert.ok(fs && typeof fs.code === 'string' && fs.code.includes('@fragment'), `puffs pipeline "${rp.label}" must include fragment stage WGSL`)
    }

    // Blocker 3 regression: overlay core.wasm fallback aliases bundled assets/core-*.wasm or fails fast with exit 2
    const fakeCodeDir = join(dir, 'fake-code')
    mkdirSync(join(fakeCodeDir, 'page'), { recursive: true })
    // Missing everywhere -> exit 2 with actionable build hint
    let missingWasmErr = null
    try {
      createOverlayCoreWasmHandler({ distDir: baseDist, codeDir: fakeCodeDir })
    } catch (err) {
      missingWasmErr = err
    }
    assert.ok(missingWasmErr, 'expected missing core.wasm error')
    assert.equal(missingWasmErr.exitCode, 2)
    assert.match(missingWasmErr.message, /core\.wasm/)
    assert.match(missingWasmErr.message, /npm --prefix engine run core/)

    // Round-2 Blocker 3 regression: wrapFrameError (used by withFrame) preserves exitCode: 2!
    const wrappedUsage = wrapFrameError(missingWasmErr, ['console warning'])
    assert.equal(wrappedUsage.exitCode, 2, 'withFrame error wrapper must preserve exitCode 2')
    assert.equal(wrappedUsage.cause, missingWasmErr)
    assert.match(wrappedUsage.message, /core\.wasm/)
    assert.match(wrappedUsage.message, /console warning/)
    const wrappedGeneric = wrapFrameError(new Error('plain failure'), [])
    assert.equal(wrappedGeneric.exitCode, undefined)
    // Present as bundled assets/core-deadbeef.wasm -> handler serves 200 application/wasm for /page/core.wasm
    const wasmBytes = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])
    mkdirSync(join(baseDist, 'assets'), { recursive: true })
    writeFileSync(join(baseDist, 'assets', 'core-deadbeef.wasm'), wasmBytes)
    const handler = createOverlayCoreWasmHandler({ distDir: baseDist, codeDir: fakeCodeDir })
    assert.equal(typeof handler, 'function')
    let servedStatus = 0, servedHeaders = {}, servedBody = null
    const handled = handler(
      { method: 'GET', url: '/page/core.wasm?v=1' },
      {
        writeHead(status, headers) { servedStatus = status; servedHeaders = headers },
        end(body) { servedBody = body },
      },
    )
    assert.equal(handled, true)
    assert.equal(servedStatus, 200)
    assert.equal(servedHeaders['Content-Type'], 'application/wasm')
    assert.deepEqual(servedBody, wasmBytes)
    assert.equal(handler({ method: 'GET', url: '/page/other.js' }, {}), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('indirect-args and small buffer u32 readback, formatting, and inspect compatibility', async () => {
  // 1. Buffer detection rules
  assert.equal(isIndirectArgsBuffer('march-vis-edge-args', 16), true)
  assert.equal(isIndirectArgsBuffer('march-vis-refl-args', 64), true)
  assert.equal(isIndirectArgsBuffer('march-shade-tile-args', 96), true)
  assert.equal(isIndirectArgsBuffer('far cull args', 512), true)
  assert.equal(isIndirectArgsBuffer('tile draw indirect', 512), true)
  assert.equal(isIndirectArgsBuffer('edge count', 512), true)
  assert.equal(isIndirectArgsBuffer('tile_counts', 512), true)
  assert.equal(isIndirectArgsBuffer('edge-count', 512), true)
  assert.equal(isIndirectArgsBuffer('indirect', 1024), true)
  assert.equal(isIndirectArgsBuffer('draw-indirect', 512), true)
  assert.equal(isIndirectArgsBuffer('small-meta', 256), true)
  assert.equal(isIndirectArgsBuffer('', 16), true)
  assert.equal(isIndirectArgsBuffer('march-vis-edge-list', 1024), false)
  assert.equal(isIndirectArgsBuffer('scene-uniforms', 512), false)
  assert.equal(isIndirectArgsBuffer('tiny-unaligned', 6), false)
  assert.equal(isIndirectArgsBuffer('zero-args', 0), false)

  // 2. Little-endian u32 decoding (24-word tile-args untruncated, 36-word buffer differing only at word 34, unaligned Uint8Array slice)
  const tileBase = new Uint32Array(24).fill(1)
  const tileCand = new Uint32Array(24).fill(1)
  tileCand[23] = 99
  const tileDecoded = decodeBufferU32Diff(tileBase, tileCand)
  assert.equal(tileDecoded.baseU32.length, 24)
  assert.equal(tileDecoded.deltaU32[23], 98)
  assert.equal('truncated' in tileDecoded, false)

  const rawBase = new Uint8Array(2 + 144) // 36 words
  const rawCand = new Uint8Array(2 + 144)
  const dvBase = new DataView(rawBase.buffer, 2, 144)
  const dvCand = new DataView(rawCand.buffer, 2, 144)
  for (let i = 0; i < 36; i++) {
    const val = i === 0 ? 0xfffffff0 : i * 10
    dvBase.setUint32(i * 4, val, true)
    dvCand.setUint32(i * 4, i === 34 ? val + 7 : val, true)
  }
  const decoded36 = decodeBufferU32Diff(rawBase.subarray(2), rawCand.subarray(2))
  assert.equal(decoded36.baseU32.length, 32)
  assert.equal(decoded36.candU32.length, 32)
  assert.equal(decoded36.deltaU32.length, 32)
  assert.equal(decoded36.totalWords, 36)
  assert.equal(decoded36.truncated, true)
  assert.equal(decoded36.baseU32[0], 0xfffffff0)
  assert.equal(decoded36.deltaU32.every(d => d === 0), true)

  // 3. End-to-end initScript bench() readback with fake WebGPU buffers and texture
  const B = { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, STORAGE: 128, QUERY_RESOLVE: 512 }
  const T = { COPY_SRC: 1, COPY_DST: 2, RENDER_ATTACHMENT: 16, STORAGE_BINDING: 8 }
  class FakeGPUBuffer {
    constructor(desc) {
      this.size = desc.size
      this.usage = desc.usage
      this.label = desc.label ?? ''
      this.bytes = new Uint8Array(desc.size)
    }
    async mapAsync() {}
    getMappedRange() { return this.bytes.buffer.slice(0) }
    unmap() {}
    destroy() {}
  }
  class FakeGPUTexture {
    constructor(desc) {
      this.label = desc.label ?? ''
      this.width = desc.size[0]
      this.height = desc.size[1]
      this.depthOrArrayLayers = 1
      this.format = desc.format
      this.sampleCount = desc.sampleCount ?? 1
      this.mipLevelCount = 1
      this.dimension = '2d'
      this.usage = desc.usage
    }
    createView() { return { __tex: this } }
    destroy() {}
  }
  class FakeGPUCanvasContext {
    getCurrentTexture() { return new FakeGPUTexture({ label: 'swapchain', size: [2, 2], format: 'bgra8unorm', usage: T.RENDER_ATTACHMENT }) }
  }
  class FakeGPUAdapter {
    constructor() { this.features = new Set(['timestamp-query']) }
    async requestDevice(desc) { return new FakeGPUDevice(desc) }
  }
  let basePipeObj, candPipeObj
  let argsBuf, smallBuf, largeIndirectBuf, bigListBuf, visTex
  const writeU32 = (buf, words) => {
    const dv = new DataView(buf.bytes.buffer)
    words.forEach((w, i) => dv.setUint32(i * 4, w, true))
  }
  class FakeGPUQueue {
    submit(cmds) {
      for (const cmd of cmds) {
        let activePipe = null
        let tsNs = 1_000_000n
        for (const op of cmd.ops ?? []) {
          if (op.kind === 'pass') {
            if (op.timestampWrites) {
              const q = op.timestampWrites.querySet
              q.values[op.timestampWrites.beginningOfPassWriteIndex] = tsNs
              tsNs += 500_000n
              q.values[op.timestampWrites.endOfPassWriteIndex] = tsNs
            }
            for (const c of op.calls) {
              if (c.key === 'setPipeline') activePipe = c.args[0]
              if (c.key === 'dispatchWorkgroups') {
                const isCand = activePipe === candPipeObj
                writeU32(argsBuf, isCand ? [1692, 162, 1, 1412010] : [1692, 162, 1, 1984221])
                writeU32(smallBuf, isCand ? [10, 20, 30, 40] : [10, 20, 30, 40])
                writeU32(largeIndirectBuf, Array.from({ length: 36 }, (_, k) => isCand && k === 34 ? 999 : k))
                writeU32(bigListBuf, [isCand ? 2 : 1])
              }
            }
          } else if (op.kind === 'copyBuf') {
            op.dst.bytes.set(op.src.bytes.subarray(op.srcOff, op.srcOff + op.size), op.dstOff)
          } else if (op.kind === 'resolveQuery') {
            const view = new BigUint64Array(op.dst.bytes.buffer, op.dstOff, op.count)
            for (let k = 0; k < op.count; k++) view[k] = op.query.values[op.first + k] ?? 0n
          }
        }
      }
    }
    writeBuffer() {}
    writeTexture() {}
    copyExternalImageToTexture() {}
  }
  class FakeGPUDevice {
    constructor() {
      this.features = new Set(['timestamp-query'])
      this.queue = new FakeGPUQueue()
    }
    pushErrorScope() {}
    async popErrorScope() { return null }
    createShaderModule(desc) { return { label: desc.label ?? '', code: desc.code, async getCompilationInfo() { return { messages: [] } } } }
    createComputePipeline(desc) { return { label: desc.label ?? '' } }
    createRenderPipeline(desc) { return { label: desc.label ?? '' } }
    async createComputePipelineAsync(desc) {
      const pipe = { label: desc.label ?? '', code: desc.compute?.module?.code }
      if (desc.compute?.module?.code?.includes('// cand')) candPipeObj = pipe
      else basePipeObj = pipe
      return pipe
    }
    async createRenderPipelineAsync(desc) { return { label: desc.label ?? '' } }
    createBindGroupLayout(desc) { return { label: desc.label ?? '' } }
    createBindGroup(desc) { return { label: desc.label ?? '' } }
    createBuffer(desc) { return new FakeGPUBuffer(desc) }
    createTexture(desc) { return new FakeGPUTexture(desc) }
    createQuerySet(desc) { return { values: new Array(desc.count).fill(0n), destroy() {} } }
    createCommandEncoder() {
      const ops = []
      return {
        beginComputePass(desc = {}) {
          const calls = []
          const passOp = { kind: 'pass', timestampWrites: desc.timestampWrites, calls }
          ops.push(passOp)
          return {
            setPipeline(p) { calls.push({ key: 'setPipeline', args: [p] }) },
            setBindGroup() {},
            dispatchWorkgroups(...a) { calls.push({ key: 'dispatchWorkgroups', args: a }) },
            end() {},
          }
        },
        beginRenderPass() { return { setPipeline() {}, setBindGroup() {}, draw() {}, end() {} } },
        copyBufferToBuffer(src, srcOff, dst, dstOff, size) { ops.push({ kind: 'copyBuf', src, srcOff, dst, dstOff, size }) },
        copyTextureToBuffer() {},
        copyTextureToTexture() {},
        resolveQuerySet(query, first, count, dst, dstOff) { ops.push({ kind: 'resolveQuery', query, first, count, dst, dstOff }) },
        finish() { return { ops } },
      }
    }
  }
  let fakeNow = 0
  const sandbox = {
    GPUDevice: FakeGPUDevice,
    GPUAdapter: FakeGPUAdapter,
    GPUQueue: FakeGPUQueue,
    GPUCanvasContext: FakeGPUCanvasContext,
    GPUTexture: FakeGPUTexture,
    GPUBuffer: FakeGPUBuffer,
    GPUBufferUsage: B,
    GPUTextureUsage: T,
    GPUMapMode: { READ: 1 },
    requestAnimationFrame: () => 0,
    setTimeout,
    clearTimeout,
    performance: { now: () => (fakeNow += 200) },
    window: {},
    document: { documentElement: { dataset: {} } },
  }
  sandbox.globalThis = sandbox
  sandbox.window.requestAnimationFrame = sandbox.requestAnimationFrame
  runInNewContext(initScript, sandbox)

  const device = new FakeGPUDevice()
  const mod = device.createShaderModule({ label: 'march-vis', code: '@compute @workgroup_size(8,8) fn cs_vis_edges() {}' })
  const pipe = await device.createComputePipelineAsync({ label: 'march-vis-edges', compute: { module: mod, entryPoint: 'cs_vis_edges' } })
  argsBuf = device.createBuffer({ label: 'march-vis-edge-args', size: 16, usage: B.STORAGE })
  smallBuf = device.createBuffer({ label: 'small-meta', size: 16, usage: B.STORAGE })
  largeIndirectBuf = device.createBuffer({ label: 'tile-indirect', size: 144, usage: B.STORAGE })
  bigListBuf = device.createBuffer({ label: 'march-vis-edge-list', size: 1024, usage: B.STORAGE })
  visTex = device.createTexture({ label: 'vis-counts', size: [2, 2], format: 'rgba32uint', usage: T.STORAGE_BINDING })
  const bgl = device.createBindGroupLayout({
    entries: [
      { binding: 0, buffer: { type: 'storage' } },
      { binding: 1, buffer: { type: 'storage' } },
      { binding: 2, buffer: { type: 'storage' } },
      { binding: 3, buffer: { type: 'storage' } },
      { binding: 4, storageTexture: { access: 'write-only', format: 'rgba32uint' } },
    ],
  })
  const bg = device.createBindGroup({
    layout: bgl,
    entries: [
      { binding: 0, resource: { buffer: argsBuf } },
      { binding: 1, resource: { buffer: smallBuf } },
      { binding: 2, resource: { buffer: largeIndirectBuf } },
      { binding: 3, resource: { buffer: bigListBuf } },
      { binding: 4, resource: visTex.createView() },
    ],
  })
  const freezeP = sandbox.window.frameLab.capture('march-vis-edges')
  const enc = device.createCommandEncoder()
  const cp = enc.beginComputePass({ label: 'march-vis-edges' })
  cp.setPipeline(pipe)
  cp.setBindGroup(0, bg)
  cp.dispatchWorkgroups(1, 1, 1)
  cp.end()
  device.queue.submit([enc.finish()])
  await freezeP

  const res = await sandbox.window.frameLab.bench({
    variant: { name: 'cand', wgsl: '// cand\n@compute @workgroup_size(8,8) fn cs_vis_edges() {}' },
    order: abba(2),
    preview: false,
  })
  const byLabel = Object.fromEntries(structuredClone(res.diffs).map(d => [d.label, d]))
  assert.deepEqual(byLabel['march-vis-edge-args'].baseU32, [1692, 162, 1, 1984221])
  assert.deepEqual(byLabel['march-vis-edge-args'].candU32, [1692, 162, 1, 1412010])
  assert.deepEqual(byLabel['march-vis-edge-args'].deltaU32, [0, 0, 0, -572211])
  assert.equal(byLabel['march-vis-edge-args'].scratch, false)
  assert.equal(byLabel['march-vis-edge-args'].differingPixels, 1)

  assert.deepEqual(byLabel['small-meta'].baseU32, [10, 20, 30, 40])
  assert.deepEqual(byLabel['small-meta'].candU32, [10, 20, 30, 40])
  assert.deepEqual(byLabel['small-meta'].deltaU32, [0, 0, 0, 0])

  assert.equal(byLabel['tile-indirect'].baseU32.length, 32)
  assert.equal(byLabel['tile-indirect'].totalWords, 36)
  assert.equal(byLabel['tile-indirect'].truncated, true)
  assert.equal(byLabel['tile-indirect'].bitExact, false)
  assert.equal(byLabel['tile-indirect'].differingPixels, 1)
  assert.equal(byLabel['tile-indirect'].deltaU32.every(d => d === 0), true)

  // Truncated 36-word buffer differing only at word 34 must NOT falsely print (unchanged)
  const tailDiffFormatted = formatIndirectArgs([{ name: 'cand', outputs: [byLabel['tile-indirect']] }])
  assert.equal(tailDiffFormatted.includes('(unchanged)'), false, 'diff past word cap must never print (unchanged)')
  assert.match(tailDiffFormatted, /\.\.\. \+4 words/)
  assert.match(tailDiffFormatted, /\(first 32 words unchanged; 1 word differs\)/)

  // Truncated buffer differing both in prefix and past prefix notes hidden differing words
  const mixedTruncFormatted = formatIndirectArgs([{
    name: 'cand',
    outputs: [{
      label: 'mixed-args',
      bitExact: false,
      differingPixels: 3,
      baseU32: [1, 2],
      candU32: [1, 4],
      deltaU32: [0, 2],
      totalWords: 36,
      truncated: true,
    }],
  }])
  assert.match(mixedTruncFormatted, /\.\.\. \+34 words/)
  assert.match(mixedTruncFormatted, /\(w1: \+2 \/ \+100\.0%; \+2 more words differ\)/)

  // Truncated buffer that IS bitExact=true may still print (unchanged) with truncation marker
  const exactTruncFormatted = formatIndirectArgs([{
    name: 'cand',
    outputs: [{
      label: 'exact-args',
      bitExact: true,
      differingPixels: 0,
      baseU32: [1, 2],
      candU32: [1, 2],
      deltaU32: [0, 0],
      totalWords: 36,
      truncated: true,
    }],
  }])
  assert.match(exactTruncFormatted, /\.\.\. \+34 words/)
  assert.match(exactTruncFormatted, /\(unchanged\)$/)

  assert.equal('baseU32' in byLabel['march-vis-edge-list'], false, 'large non-args buffer must not emit baseU32')
  assert.equal(byLabel['march-vis-edge-list'].scratch, true)
  assert.equal('baseU32' in byLabel['vis-counts'], false, 'texture output must not emit baseU32 even if label ends with counts')

  // 4. Human formatting (single-row bench, multi-row ablate, edge cases) + inspect compatibility
  const benchRow = {
    name: 'candidate',
    differingPixels: 1,
    totalPixels: 20,
    ...pairedStats([4.0, 3.0, 3.0, 4.0]),
    outputs: [
      {
        label: 'march-vis-edge-args',
        scratch: false,
        bitExact: false,
        baseU32: [1692, 162, 1, 1984221],
        candU32: [1692, 162, 1, 1412010],
        deltaU32: [0, 0, 0, -572211],
      },
      {
        label: 'march-vis-refl-args',
        scratch: false,
        bitExact: false,
        baseU32: [0, 1000],
        candU32: [5, 2500],
        deltaU32: [5, 1500],
      },
      {
        label: 'small-meta',
        scratch: false,
        bitExact: true,
        baseU32: [10, 20],
        candU32: [10, 20],
        deltaU32: [0, 0],
      },
      { label: 'march-vis0', scratch: false, bitExact: true },
    ],
  }
  const singleFormatted = formatIndirectArgs([benchRow])
  assert.equal(singleFormatted, [
    '### Work-list / indirect args',
    '- march-vis-edge-args: [1692, 162, 1, 1984221] -> [1692, 162, 1, 1412010] (w3: -572,211 / -28.8%)',
    '- march-vis-refl-args: [0, 1000] -> [5, 2500] (w0: +5 / n/a, w1: +1,500 / +150.0%)',
    '- small-meta: [10, 20] -> [10, 20] (unchanged)',
  ].join('\n'))
  assert.ok(markdown([benchRow]).includes(singleFormatted))

  const ablateRows = [
    benchRow,
    { name: 'no-args-variant', differingPixels: 0, totalPixels: 20, ...pairedStats([4.0, 4.0, 4.0, 4.0]), outputs: [{ label: 'march-vis0', bitExact: true }] },
  ]
  const multiFormatted = formatIndirectArgs(ablateRows)
  assert.match(multiFormatted, /^### Work-list \/ indirect args: candidate\n/)
  assert.equal(multiFormatted.includes('no-args-variant'), false, 'row without baseU32 outputs must be omitted')

  // Saved bench + ablate JSON reports render indirect args seamlessly in `frame-lab inspect`
  const dir = mkdtempSync(join(tmpdir(), 'vw-frame-args-inspect-'))
  try {
    const benchFile = join(dir, 'bench-args.json')
    writeFileSync(benchFile, JSON.stringify({ frame: { view: 'clay-calm' }, ...benchRow }, null, 2))
    const inspectedBench = await inspectReport(benchFile)
    assert.ok(inspectedBench.includes('### Work-list / indirect args'))
    assert.ok(inspectedBench.includes('march-vis-edge-args: [1692, 162, 1, 1984221] -> [1692, 162, 1, 1412010] (w3: -572,211 / -28.8%)'))

    const ablateFile = join(dir, 'ablate-args.json')
    writeFileSync(ablateFile, JSON.stringify({ frame: { view: 'clay-calm' }, rows: ablateRows }, null, 2))
    const inspectedJson = JSON.parse(await inspectReport(ablateFile, { json: true }))
    assert.equal(inspectedJson.kind, 'ablate')
    assert.ok(inspectedJson.markdown.includes('### Work-list / indirect args: candidate'))
    assert.deepEqual(inspectedJson.rows[0].outputs[0].deltaU32, [0, 0, 0, -572211])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

if (!process.argv.includes('--unit')) test('SF GPU timestamps and oracle on a single frozen march-shade pass', { skip: process.env.VW_HEAVY_CLASS === 'cpu' && 'VW_HEAVY_CLASS=cpu (run under heavy.ts gpu)' }, async () => {
  await withFrame({ pass: 'march-shade', size: '640x360' }, async (frame, measure) => {
    assert.equal(frame.upgradesPending, 0)
    assert.equal(frame.playCompilesPending, 0)
    const same = await measure({ name: 'unchanged' }, 16)
    const changed = await measure({ name: 'magenta', replace: [['max(col, vec3f(0.0)), outAlpha', 'vec3f(1.0, 0.0, 1.0), outAlpha']] }, 16)
    for (const row of [same, changed]) {
      const { name, baseMs, candMs, medianSavedMs, differingPixels, totalPixels, bitExact } = row
      console.log(JSON.stringify({ adapter: frame.adapter, tiled: frame.tiled, warmup: row.warmup, savedPct: row.savedPct, name, baseMs, candMs, medianSavedMs, differingPixels, totalPixels, bitExact, color: row.outputs[0] }))
      assert.ok(baseMs > 0 && candMs > 0)
      assert.equal(row.samplesMs.length, 32)
      assert.equal(row.passTimings[0].label, 'march-shade')
      assert.deepEqual(row.passTimings[0].samplesMs, row.samplesMs)
    }
    await assert.rejects(measure({ name: 'invalid', wgsl: 'fn broken(' }, 2), /1:\d+ /)
    assert.equal(clockDriftWarning([same, changed]), null)
    assert.equal(same.bitExact, true)
    assert.equal(same.differingPixels, 0)
    assert.ok(Math.abs(same.medianSavedMs) < Math.max(0.05, same.baseMs * 0.1))
    assert.equal(changed.bitExact, false)
    assert.ok(changed.outputs[0].differingPixels > 0 && changed.outputs[0].maxDeltaE > 0)
    assert.ok(changed.samplesMs.some((ms, i, all) => i % 2 && ms !== all[i-1]))
  })
})
