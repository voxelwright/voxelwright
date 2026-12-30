// node engine/perf/frame-lab.test.mjs [--unit]
// Live proof uses the kit's GPU turn for SF startup and all turns for timestamp measurements.
import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { crc32, inflateSync } from 'node:zlib'
import { abba, comparePixels, encodePNG, matrixFor, pairedStats, replaceWGSL, runMatrix } from './frame-lab-lib.mjs'
import { withFrame } from './frame-lab.mjs'

const bytes = array => new Uint8Array(array.buffer)
test('ABBA pairs adjacent runs in either order and reports paired savings', () => {
  assert.deepEqual(abba(2), ['base', 'cand', 'cand', 'base'])
  assert.throws(() => abba(3))
  const samplesMs = [9, 3, 20, 21, 8, 9, 1, 3]
  assert.deepEqual(pairedStats(samplesMs), { baseMs: 8.5, candMs: 6, medianSavedMs: 1.5, minSavedMs: -1, maxSavedMs: 6, pairs: 4, samplesMs })
  assert.throws(() => pairedStats([0, 1, -1, 2]))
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

if (!process.argv.includes('--unit')) test('SF GPU timestamps and oracle on a single frozen march-shade pass', async () => {
  await withFrame({ pass: 'march-shade', size: '640x360' }, async (frame, measure) => {
    const same = await measure({ name: 'unchanged' }, 16)
    const changed = await measure({ name: 'magenta', replace: [['max(col, vec3f(0.0)), outAlpha', 'vec3f(1.0, 0.0, 1.0), outAlpha']] }, 16)
    for (const row of [same, changed]) {
      const { name, baseMs, candMs, medianSavedMs, differingPixels, totalPixels, bitExact } = row
      console.log(JSON.stringify({ adapter: frame.adapter, name, baseMs, candMs, medianSavedMs, differingPixels, totalPixels, bitExact, color: row.outputs[0] }))
      assert.ok(baseMs > 0 && candMs > 0)
      assert.equal(row.samplesMs.length, 32)
      assert.equal(row.passTimings[0].label, 'march-shade')
      assert.deepEqual(row.passTimings[0].samplesMs, row.samplesMs)
    }
    assert.equal(same.bitExact, true)
    assert.equal(same.differingPixels, 0)
    assert.ok(Math.abs(same.medianSavedMs) < Math.max(0.05, same.baseMs * 0.1))
    assert.equal(changed.bitExact, false)
    assert.ok(changed.outputs[0].differingPixels > 0 && changed.outputs[0].maxDeltaE > 0)
    assert.ok(changed.samplesMs.some((ms, i, all) => i % 2 && ms !== all[i-1]))
  })
})
