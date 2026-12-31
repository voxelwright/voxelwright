// node engine/perf/look-dev.test.ts --unit
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import { buildContactSheet, compareRgbaImages, decodePng, encodePng, findWorstDiffRegions, LOOK_DEV_SHOTS } from './look-dev.ts'

function solid(width: number, height: number, gray = 0) {
  return Buffer.alloc(width * height * 4, Buffer.from([gray, gray, gray, 255]))
}

test('PNG round trip preserves all RGBA bytes and rejects corrupt or incomplete chunks', () => {
  const rgba = Buffer.from(Array.from({ length: 11 * 7 * 4 }, (_, k) => 91 * k % 256))
  const png = encodePng(rgba, 11, 7)
  assert.deepEqual(decodePng(png), { width: 11, height: 7, rgba })
  assert.throws(() => decodePng(png.subarray(0, -1)), /Incomplete/)
  png[43] ^= 1
  assert.throws(() => decodePng(png), /Damaged/)
  assert.throws(() => encodePng(rgba, 0, 1), /size/)
})

// Independent 2x5 RGB fixture. Pixel pairs after unfiltering are
// [10,20,30;40,50,60], then both pixels increase by ten each row.
function rgbFixture() {
  const png = encodePng(solid(2, 5), 2, 5)
  png[25] = 2
  png.writeUInt32BE(crc32(png.subarray(12, 29)), 29)
  const compressed = deflateSync(Buffer.from([
    0, 10, 20, 30, 40, 50, 60,
    1, 20, 30, 40, 30, 30, 30,
    2, 10, 10, 10, 10, 10, 10,
    3, 25, 30, 35, 20, 20, 20,
    4, 10, 10, 10, 10, 10, 10,
  ]))
  const data = Buffer.concat([Buffer.alloc(4), Buffer.from('IDAT'), compressed, Buffer.alloc(4)])
  data.writeUInt32BE(compressed.length)
  data.writeUInt32BE(crc32(data.subarray(4, -4)), data.length - 4)
  return Buffer.concat([png.subarray(0, 33), data, png.subarray(-12)])
}

test('None, Sub, Up, Average and Paeth RGB rows expand to opaque RGBA and reencode losslessly', () => {
  const image = decodePng(rgbFixture())
  const expected = Buffer.from([0, 10, 20, 30, 40].flatMap(d => [10+d, 20+d, 30+d, 255, 40+d, 50+d, 60+d, 255]))
  assert.deepEqual(image.rgba, expected)
  assert.deepEqual(decodePng(encodePng(image.rgba, 2, 5)), image)
})

test('identical partial SSIM blocks score one with infinite PSNR and no crops', () => {
  const a = solid(9, 11, 112)
  const stats = compareRgbaImages(a, a, 9, 11)
  assert.equal(stats.ssim, 1)
  assert.equal(stats.minBlockSsim, 1)
  assert.equal(stats.psnrDb, Infinity)
  assert.equal(stats.differingPixels, 0)
  assert.equal(stats.maxPerceptualErr, 0)
  assert.deepEqual(findWorstDiffRegions(stats.errMap, 9, 11), [])
})

test('black to white has ΔE 100, zero dB PSNR, and near-zero SSIM', () => {
  const stats = compareRgbaImages(solid(8, 8), solid(8, 8, 255), 8, 8)
  assert.ok(Math.abs(stats.meanPerceptualErr - 100) < .001)
  assert.ok(Math.abs(stats.p95PerceptualErr - 100) < .001)
  assert.equal(stats.psnrDb, 0)
  assert.equal(stats.maeRgb, 255)
  assert.equal(stats.pctAboveThreshold, 100)
  assert.ok(stats.ssim < .001 && stats.ssim >= 0)
})

test('Lab detects chromatic change at nearly equal luminance and applies the chosen threshold', () => {
  const a = Buffer.from([255, 0, 0, 255]), b = Buffer.from([0, 76, 0, 255])
  const stats = compareRgbaImages(a, b, 1, 1, { threshold: 200 })
  assert.ok(stats.ssim > .999)
  // Independent D65 Lab samples (53.23,80.11,67.22) and (27.21,-35.90,34.59).
  assert.ok(Math.abs(stats.meanPerceptualErr - 123.29) < .05)
  assert.equal(stats.pctAboveThreshold, 0)
  assert.equal(stats.maxAbsChannel, 255)
  assert.equal(stats.maeRgb, 331 / 3)
})

test('one-pixel stripe shift loses structural similarity', () => {
  const a = solid(16, 8), b = solid(16, 8)
  for (let i = 0; i < a.length; i += 8) { a.fill(255, i, i + 3); b.fill(255, i + 4, i + 7) }
  const stats = compareRgbaImages(a, b, 16, 8)
  assert.equal(stats.ssim, 0)
  assert.equal(stats.differingPixels, 128)
})

test('edge defects lower the worst block and are localized in descending non-overlapping crops', () => {
  const a = solid(25, 17), b = Buffer.from(a)
  for (let y = 13; y < 17; y++) b.fill(255, 4 * (25 * y + 21), 4 * (25 * y + 25))
  b[0] = 32
  const stats = compareRgbaImages(a, b, 25, 17)
  assert.equal(stats.differingPixels, 17)
  assert.equal(stats.p95PerceptualErr, 0)
  assert.ok(stats.minBlockSsim < stats.ssim && stats.ssim < 1)
  const crops = findWorstDiffRegions(stats.errMap, 25, 17, { cropSize: 4, maxCrops: 3 })
  assert.deepEqual(crops, [{ x: 21, y: 13, w: 4, h: 4 }, { x: 0, y: 0, w: 4, h: 4 }])
  assert.deepEqual(findWorstDiffRegions(stats.errMap, 25, 17, { cropSize: 4, maxCrops: 1 }), crops.slice(0, 1))
})

test('contact sheet keeps native crop pixels in base, candidate, amplified diff order', () => {
  const pair = { base: solid(4, 3), cand: solid(4, 3, 10), width: 4, height: 3 }
  const { rgba, width, height } = decodePng(buildContactSheet([pair, pair]))
  assert.equal(width, 12)
  assert.equal(height, 6)
  assert.deepEqual(rgba.subarray(0, 16), pair.base.subarray(0, 16))
  assert.deepEqual(rgba.subarray(16, 32), pair.cand.subarray(0, 16))
  assert.ok(rgba[32] > 10)
  assert.equal(rgba[35], 255)
})

function temporary(t: TestContext) {
  const path = mkdtempSync(join(tmpdir(), 'look-dev-test-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}

// Reject browser dependencies at resolution time, including transitive imports.
const guard = `import { registerHooks } from 'node:module'
registerHooks({resolve(specifier, context, next) {
  if (/playwright|test\\/(kit|sf-overlay)\\.mjs|lib\\/mirror\\.ts/.test(specifier)) process.exit(99)
  return next(specifier, context)
}})`

function cli(...args: string[]) {
  return spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(guard),
    join(import.meta.dirname, 'look-dev.ts'), ...args], { encoding: 'utf8' })
}

test('CLI list exposes seven presets and filters them without importing the browser kit', () => {
  assert.equal(LOOK_DEV_SHOTS.length, 7)
  const listed = cli('list', '--json', '--shots', 'clay-night,bay-underwater')
  assert.equal(listed.status, 0, listed.stderr)
  assert.deepEqual(JSON.parse(listed.stdout), [LOOK_DEV_SHOTS[2], LOOK_DEV_SHOTS[5]])
  assert.equal(cli('-h').status, 0)
})

test('offline single PNG CLI emits PASS, FAIL with artifacts, and honors both limits', t => {
  const dir = temporary(t), base = join(dir, 'base.png'), cand = join(dir, 'cand.png')
  const out = join(dir, 'out', 'report.json'), sheet = join(dir, 'sheet.png')
  const args = ['compare', '--base', base, '--cand', cand, '--json']
  writeFileSync(base, encodePng(solid(8, 8), 8, 8))
  writeFileSync(cand, readFileSync(base))
  const pass = cli(...args, '--contact-sheet', sheet)
  assert.equal(pass.status, 0, pass.stderr)
  assert.equal(JSON.parse(pass.stdout).pass, true)
  assert.equal(decodePng(readFileSync(sheet)).width, 24)
  writeFileSync(cand, encodePng(solid(8, 8, 255), 8, 8))
  const fail = cli(...args, '--out', out, '--contact-sheet', sheet)
  assert.equal(fail.status, 1, fail.stderr)
  assert.equal(readFileSync(out, 'utf8'), fail.stdout)
  assert.equal(JSON.parse(fail.stdout).shots[0].differingPixels, 64)
  assert.equal(decodePng(readFileSync(sheet)).rgba[8 * 4], 255)
  assert.equal(cli(...args, '--max-err', '110').status, 1)
  assert.equal(cli(...args, '--min-ssim', '0').status, 1)
  assert.equal(cli(...args, '--max-err', '110', '--min-ssim', '0').status, 0)
})

test('directory CLI requires matching PNG pairs and supports a shot subset', t => {
  const dir = temporary(t), a = join(dir, 'a'), b = join(dir, 'b')
  mkdirSync(a); mkdirSync(b)
  const args = ['compare', '--base', a, '--cand', b]
  assert.equal(cli(...args).status, 2)
  const png = encodePng(solid(1, 1), 1, 1)
  for (const folder of [a, b]) writeFileSync(join(folder, 'clay-noon.png'), png)
  writeFileSync(join(a, 'other.png'), png)
  assert.equal(cli(...args).status, 2)
  assert.equal(cli(...args, '--shots', 'clay-noon').status, 0)
  writeFileSync(join(b, 'other.png'), png)
  const all = cli(...args, '--json')
  assert.equal(all.status, 0)
  assert.equal(JSON.parse(all.stdout).shots.length, 2)
})

test('bad CLI paths, flags, thresholds, and shot names fail with exit 2 before capture', () => {
  for (const args of [['compare'], ['list', '--shots', 'no-such-shot'], ['compare', '--min-ssim', '2', '--base', 'a', '--cand', 'b'],
    ['capture', '--dist', 'missing'], ['list', '--base', 'x'], ['compare', '--base', 'missing', '--cand', 'b']]) {
    assert.equal(cli(...args).status, 2, args.join(' '))
  }
})
