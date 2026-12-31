// node engine/perf/look-dev.test.ts --unit
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createContext, runInContext } from 'node:vm'
import { crc32, deflateSync } from 'node:zlib'
import {
  buildContactSheet,
  buildReferenceContactSheet,
  compareRgbaImages,
  decodePng,
  encodePng,
  findWorstDiffRegions,
  fitImageToPanel,
  LOOK_DEV_SHOTS,
  summarizeImageTone,
} from './look-dev.ts'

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

test('default p95 gate tolerates a single outlier and --max-delta-e can fail it explicitly', t => {
  const dir = temporary(t), a = join(dir, 'a.png'), b = join(dir, 'b.png')
  const args = ['compare', '--base', a, '--cand', b]
  const image = solid(128, 128)
  writeFileSync(a, encodePng(image, 128, 128))
  image.fill(255, 0, 4)
  writeFileSync(b, encodePng(image, 128, 128))
  const result = cli(...args, '--json')
  assert.equal(result.status, 0, result.stderr)
  const row = JSON.parse(result.stdout).shots[0]
  assert.equal(row.threshold.maxDeltaEP95, 2.3)
  assert.equal(row.p95PerceptualErr, 0)
  assert.ok(row.maxDeltaE > 99)
  assert.equal(row.pctOverThreshold, 100 / 16384)
  assert.match(cli(...args).stdout, /pctOverThreshold=/)
  assert.equal(cli(...args, '--max-delta-e', '3').status, 1)
  assert.equal(cli(...args, '--max-delta-e', '-1').status, 2)
  assert.equal(cli(...args, '--overlay').status, 2)
  image.fill(255, 0, 4 * 1024)
  writeFileSync(b, encodePng(image, 128, 128))
  assert.equal(cli(...args, '--min-ssim', '0').status, 1)
})

test('each shot is held to the noise measured for it, and both flags still override that', t => {
  // The worst p95 ΔE and SSIM between captures of one build on an RTX 4090.
  const noise: Record<string, [number, number]> = {
    'clay-noon': [1.686, .983949], 'clay-golden': [2.036, .984728], 'clay-night': [2.113, .989333], 'clay-rain': [3.058, .981636],
    'clay-headlights': [2.255, .986944], 'bay-underwater': [0, 1], 'tower-rubble': [3.341, .970919],
  }
  for (const { name, threshold: { maxDeltaEP95, minSsim } } of LOOK_DEV_SHOTS) {
    const [p95, ssim] = noise[name]
    assert.ok(maxDeltaEP95 > p95 && maxDeltaEP95 <= Math.max(.5, 1.35 * p95), name + ' p95')
    assert.ok(minSsim < ssim && 1 - minSsim <= Math.max(.00101, 1.35 * (1 - ssim)), name + ' SSIM')
  }

  // One tenth of the picture is a little brighter: noise in the rubble, a change under water.
  const dir = temporary(t), a = join(dir, 'a'), b = join(dir, 'b')
  mkdirSync(a); mkdirSync(b)
  const base = solid(80, 80, 120), cand = Buffer.from(base)
  cand.fill(solid(80, 8, 127), 0, 4 * 80 * 8)
  for (const { name } of LOOK_DEV_SHOTS) {
    writeFileSync(join(a, name + '.png'), encodePng(base, 80, 80))
    writeFileSync(join(b, name + '.png'), encodePng(cand, 80, 80))
  }
  const args = ['compare', '--base', a, '--cand', b, '--json']
  const passed = (...more: string[]) => {
    const { shots } = JSON.parse(cli(...args, ...more).stdout)
    return shots.filter((s: { pass: boolean }) => s.pass).map((s: { name: string }) => s.name)
  }
  const { status, stdout } = cli(...args)
  assert.equal(status, 1)
  for (const { name, threshold } of JSON.parse(stdout).shots) assert.deepEqual(threshold, LOOK_DEV_SHOTS.find(s => s.name === name)?.threshold)
  assert.deepEqual(passed(), ['clay-headlights', 'clay-rain', 'tower-rubble'])
  assert.equal(passed('--max-err', '3').length, 7)
  assert.equal(passed('--max-err', '1').length, 0)
  assert.equal(passed('--max-err', '3', '--min-ssim', '1').length, 0)
  assert.equal(passed('--max-err', '3', '--max-delta-e', '1').length, 0)
})

// Substitute only the page/kit boundary. Run the page functions in a fresh JS context,
// including a fake frame clock, so a missing turn, wrong server or premature shot fails.
function fakeCaptureKit() {
  let locked = false, server = false
  async function turn() {
    locked = true
    return () => { assert.equal(server, false); locked = false }
  }
  function serve(mode: string) {
    assert.ok(locked)
    assert.equal(mode, process.argv.includes('--overlay') ? 'overlay' : 'static')
    server = true
    return { url: 'http://fixture', stop() { server = false } }
  }
  let pageNumber = 0
  function newPage() {
    const headlights = pageNumber++ === 0, fault = headlights ? '' : process.env.FAULT
    let booting = true, closed = false
    const body = { lamps: [0, 0, 0, 0] }, car = { id: 9, motor: { front: 0 }, parked: true }
    type Place = { x: number; y: number; z: number; yaw: number }
    let mark: Place | undefined, epoch = 0, time = 0, wall = 0, frame = 0, drawnAt = 0, ready = false
    // Steps since the blow. The heap falls for a while, then sleeps where it lies.
    let fallen = -1, unanswered = 0, stuck = false
    // Then one sign of unrest at a time comes back for one step, every 20 steps: too
    // often for 25 calm frames in a row, unless one of the signs goes unread.
    const signs = ['spoiled', 'undrawn', 'stale', 'wanted', 'shade', 'dropping', 'burning', 'settling', 'bodies']
    const restless = (sign: string) => !fault && fallen === 40 + 20 * signs.indexOf(sign)
    const painted: ((fresh: boolean) => void)[] = []
    const lights = {
      recordVehicleEmitters: false,
      vehicleEmitters: () => mark && body.lamps[2] ? [{ role: 'head', base: [mark.x, mark.y, mark.z] }] : [],
    }
    const engine = {
      seen: { whole: 1 }, pose: { yaw: 0 }, ground: () => 8, feet: () => 80, me: { walk() {} }, tempo: { rate: 1 },
      runtime: { services: { env: { started: 0 } },
        clock: { worldCursor: 13, simTime: 17.3, setEpoch(value: number) {
          epoch = value
          // Minute 15: the picture is about to be prepared.
          if (fallen >= 0 && epoch + 13 === 1800000900) assert.ok(fallen >= 225, `the rubble was taken for settled after ${fallen} steps`)
        } } },
      march: { localLights: lights, shadeDrawn: { wanted: true }, sun: { undrawn: 0, spoiled: 0 } },
      world: { noteTeleport() {}, stats: { wanted: 0, stale: 0 } },
      settling: 0, dropping: 0, bodies: 0, burning: 0, resting: false, drawnFrames: () => frame,
      carSummon: { remake(spec: { model: string }, at: Place) {
        assert.equal(spec.model, 'valor_duelist')
        assert.ok(Math.abs(Math.hypot(at.x - 519925, at.z - 668910) - 100) < 1)
        assert.ok(Math.cos(at.yaw - engine.pose.yaw) < -.99)
        mark = at
        return car
      } },
      alive: {
        pieces() { assert.ok(ready); return { body, worn: [] } },
        things: [car],
        heroStatus() { ready = true; return { status: 'ready' } },
      },
      blast(_radius: number, spark: boolean) {
        assert.equal(spark, false, 'a fire in the shops burns for minutes')
        engine.settling = 1
        fallen = 0
        return Promise.resolve([1, 2, 3])
      },
    }
    // Answers a tick a little later, like the physics worker, and only then moves the rubble.
    class Worker {
      heard: ((event: { data: { step: boolean } }) => void)[] = []
      addEventListener(_type: string, listener: (event: { data: { step: boolean } }) => void) { this.heard.push(listener) }
      postMessage(message: object) {
        assert.ok('tick' in message)
        unanswered++
        if (fault === 'silent' && fallen > 10) { stuck = true; return }
        setImmediate(() => setImmediate(() => {
          unanswered--
          if (fallen >= 0) {
            fallen++
            engine.settling = fallen < 4 || restless('settling') ? 1 : 0
            engine.dropping = fallen < 4 ? 0 : restless('dropping') ? 15 : 14
            engine.bodies = fallen >= 4 && (fallen < 30 || fault || restless('bodies')) ? 3 : 0
            engine.burning = restless('burning') ? 1 : 0
            engine.march.sun = { undrawn: restless('undrawn') ? 1 : 0, spoiled: restless('spoiled') ? 1 : 0 }
            engine.march.shadeDrawn.wanted = !restless('shade')
            engine.world.stats = { wanted: restless('wanted') ? 1 : 0, stale: restless('stale') ? 1 : 0 }
          }
          for (const listener of this.heard) listener({ data: { step: true } })
        }))
      }
    }
    const physics = new Worker()
    const performance = { now: () => time }
    const context = createContext({ engine, performance, Worker, localStorage: { setItem() {} },
      Date: { now: () => wall }, clearTimeout,
      setTimeout(fn: () => void, ms: number) {
        assert.ok(ms > 10000, 'gave up before the page would')
        return setTimeout(fn, stuck ? 0 : ms)
      },
      document: { documentElement: { dataset: {} } },
      __vwMirrorFlush: () => new Promise<boolean>(resolve => painted.push(resolve)),
      requestAnimationFrame(fn: (ms: number) => void) {
        if (fault === 'no-frame' && fallen > 10) { stuck = true; return 0 }
        return setImmediate(() => { time += 37; fn(time) })
      },
      cancelAnimationFrame: clearImmediate })
    // Like the page's frame pacer, skip every third refresh unless frames are at least 33 ms apart.
    let refreshes = 0, last = 0
    function loop(at = 0) {
      if (closed) return
      context.requestAnimationFrame(loop)
      const long = at - last > 33
      last = at
      if (engine.resting || (!long && ++refreshes % 3 === 0)) return
      // The first frame after the blow may still run by itself.
      if (fallen > 2) assert.equal(unanswered, 0, 'a frame was let go before the physics worker answered')
      if (fault === 'throws' && fallen > 10) throw Error('the frame broke')
      frame++
      if (fault === 'restless') wall += 1000
      drawnAt = context.performance.now()
      engine.runtime.clock.simTime += .04 * engine.tempo.rate
      if (!unanswered) physics.postMessage({ tick: 1 })
      for (const resolve of painted.splice(0)) resolve(true)
    }
    function run(fn: CallableFunction, arg?: unknown): unknown {
      const script: unknown = runInContext('(' + fn.toString() + ')', context)
      assert.ok(typeof script === 'function')
      return script(arg)
    }
    return {
      on() {}, addInitScript: run, addStyleTag() {}, async evaluate(fn: CallableFunction, arg?: unknown) { return run(fn, arg) }, close() { closed = true },
      goto(url: string) {
        const query = new URL(url).searchParams
        assert.equal(query.get('street'), '0')
        assert.equal(query.get('hwui'), '0', 'the HUD plates are drawn on the canvas, where no style hides them')
        loop()
      },
      settle() { assert.equal(fallen, -1) },
      waitForFunction(fn: CallableFunction, arg: unknown) {
        if (booting) {
          booting = false
          const summon = engine.carSummon
          Reflect.deleteProperty(engine, 'carSummon')
          assert.equal(Boolean(run(fn, arg)), !headlights)
          engine.carSummon = summon
        }
        assert.ok(run(fn, arg))
      },
      verify() {
        assert.ok(locked && server)
        assert.equal(epoch + 13, 1800001200)
        assert.equal(engine.tempo.rate, 0)
        assert.ok(engine.resting)
        // The last pin, then 64 frames of 40 ms, ending where the noise of a frame repeats.
        assert.ok(Math.abs(drawnAt - 1202560) < .01)
        assert.equal(frame % 64, 0)
        assert.ok(Math.abs(engine.runtime.clock.simTime - 300) < 1e-6)
        if (!headlights) {
          assert.equal(engine.dropping, 14)
        } else {
          assert.equal(fallen, -1)
          assert.ok(mark && lights.recordVehicleEmitters && !car.parked)
          body.lamps = [0, 0, 0, 0]
          assert.equal(body.lamps[2], 1)
        }
      },
    }
  }
  return {
    here: 'checkout', turn, plain: () => serve('static'), overlay: () => serve('overlay'),
    mirrorPage() {}, settleStreet(page: ReturnType<typeof newPage>) { page.settle() },
    launchChrome() {
      assert.ok(locked && server)
      return { close() {}, newContext() {
        const page = newPage()
        return { close: page.close, newPage: () => page }
      } }
    },
    shotBuffer(page: ReturnType<typeof newPage>) {
      page.verify()
      assert.ok(process.env.PNG)
      return Buffer.from(process.env.PNG, 'base64')
    },
  }
}

const captureKit = `
import assert from 'node:assert/strict'
import { createContext, runInContext } from 'node:vm'
export const { here, turn, plain, overlay, mirrorPage, settleStreet, launchChrome, shotBuffer } = (${fakeCaptureKit.toString()})()
`

function simulatedCapture(dir: string, overlay: boolean, fault = '', current: { release?: string } = { release: 'test-release' }) {
  const dist = join(dir, 'dist'), out = join(dir, 'shots')
  mkdirSync(join(dist, 'sf'), { recursive: true })
  writeFileSync(join(dist, 'sf/current.json'), JSON.stringify(current))
  writeFileSync(join(dist, 'sf/index.html'), '<script type="application/json" id="realm">{"commit":"abc123456789"}</script>')
  const hooks = `import { registerHooks } from 'node:module'
    registerHooks({resolve(s, context, next) {
      if (s.includes('playwright')) process.exit(99)
      if (['../test/kit.mjs','../test/sf-overlay.mjs','../player/serve.ts','../test/lib/mirror.ts','../sf/street-frame.ts'].includes(s))
        return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(${JSON.stringify(captureKit)}) }
      return next(s, context)
    }})`
  const result = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(hooks),
    join(import.meta.dirname, 'look-dev.ts'), 'capture', '--dist', dist, '--out', out, '--shots', 'clay-headlights,tower-rubble',
    ...(overlay ? ['--overlay', '--json'] : [])], { encoding: 'utf8', timeout: 10000,
    env: { ...process.env, OUT: out, FAULT: fault, PNG: encodePng(solid(1, 1), 1, 1).toString('base64') } })
  return { result, out, dist }
}

test('static capture takes a turn, stages the lamps and persists the first image before a failed rubble wait', t => {
  const { result, out, dist } = simulatedCapture(temporary(t), false, 'restless')
  assert.equal(result.status, 2)
  // The message names the shot, what it waited for and the counters that did not come to rest.
  assert.match(result.stderr, /tower-rubble: waiting for the rubble to rest: .*Timeout 90000ms exceeded/)
  assert.match(result.stderr, /"settling":0,"dropping":14,"bodies":3,"burning":0/)
  assert.equal(result.stdout.trim(), join(out, 'clay-headlights.png'))
  assert.equal(decodePng(readFileSync(join(out, 'clay-headlights.png'))).width, 1)
  const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'))
  assert.equal(manifest.commit, 'abc123456789')
  assert.equal(manifest.dist, dist)
  assert.equal(manifest.release, 'test-release')
  assert.equal(manifest.overlay, false)
  assert.deepEqual(manifest.paths, [join(out, 'clay-headlights.png')])
})

test('overlay capture steps past the physics replies until the rubble sleeps, though some always lies loose', t => {
  const { result, out } = simulatedCapture(temporary(t), true)
  assert.equal(result.status, 0, result.stderr)
  const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'))
  assert.equal(manifest.release, 'test-release')
  assert.equal(manifest.overlay, true)
  assert.match(manifest.commit, /^[0-9a-f]{40}$/)
  assert.deepEqual(manifest.paths, [join(out, 'clay-headlights.png'), join(out, 'tower-rubble.png')])
  assert.deepEqual(JSON.parse(result.stdout), manifest)
})

test('a frame that throws, never comes or gets no physics answer ends the shot with its name and step', t => {
  for (const [fault, message] of [['throws', 'the frame broke'], ['no-frame', 'No animation frame came in 20 s'],
    ['silent', 'The physics worker did not answer in 20 s']]) {
    const { result, out } = simulatedCapture(temporary(t), false, fault)
    assert.equal(result.status, 2, fault + ': ' + result.stderr)
    assert.match(result.stderr, new RegExp('tower-rubble: waiting for the rubble to rest: .*' + message + ' \\(engine .*"bodies":3'))
    assert.equal(existsSync(join(out, 'tower-rubble.png')), false)
  }
})

test('an unstamped release stays unknown even when the build has a commit', t => {
  const { result, out } = simulatedCapture(temporary(t), false, '', {})
  assert.equal(result.status, 0, result.stderr)
  const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'))
  assert.equal(manifest.release, null)
  assert.equal(manifest.commit, 'abc123456789')
})

test('capture removes stale shot PNGs and manifest before starting a new run', t => {
  const dir = temporary(t), out = join(dir, 'shots')
  mkdirSync(out, { recursive: true })
  const stalePng = encodePng(solid(2, 2, 200), 2, 2)
  writeFileSync(join(out, 'clay-headlights.png'), stalePng)
  writeFileSync(join(out, 'tower-rubble.png'), stalePng)
  writeFileSync(join(out, 'manifest.json'), JSON.stringify({ stale: true }))
  // Simulated run succeeds on clay-headlights (1x1) and fails on tower-rubble.
  // Pre-existing stale tower-rubble.png must be gone rather than looking current!
  const { result } = simulatedCapture(dir, false, 'restless')
  assert.equal(result.status, 2)
  assert.equal(existsSync(join(out, 'tower-rubble.png')), false)
  assert.equal(decodePng(readFileSync(join(out, 'clay-headlights.png'))).width, 1)
  const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'))
  assert.equal('stale' in manifest, false)
  assert.deepEqual(manifest.paths, [join(out, 'clay-headlights.png')])
})

test('fitImageToPanel preserves aspect ratio with letterbox bars across 4:3 and 16:9 panels', () => {
  const photo43 = solid(16, 12, 220)
  const fitted = fitImageToPanel(photo43, 16, 12, 32, 18)
  // 4:3 scaled into 32x18 -> 24x18 centered at x=4..27; columns 0..3 and 28..31 are letterbox bg (18,20,24)
  assert.equal(fitted[0], 18)
  assert.equal(fitted[4 * 4], 220)
  assert.equal(fitted[27 * 4], 220)
  assert.equal(fitted[28 * 4], 18)
  const tone = summarizeImageTone(photo43, 16, 12)
  assert.ok(Math.abs(tone.meanLuma - 220 / 255) < 0.005)
})

test('reference subcommand and compare --reference build aspect-preserving contact sheets and reject missing/empty photo dirs', t => {
  const dir = temporary(t)
  const renders = join(dir, 'renders'), cand = join(dir, 'cand'), photos = join(dir, 'photos')
  mkdirSync(renders); mkdirSync(cand); mkdirSync(photos)

  // 16:9 render vs 4:3 real reference photo (different resolutions and aspect ratios)
  const render169 = solid(32, 18, 120)
  const cand169 = solid(32, 18, 122)
  const photo43 = solid(40, 30, 160)
  writeFileSync(join(renders, 'clay-noon.png'), encodePng(render169, 32, 18))
  writeFileSync(join(cand, 'clay-noon.png'), encodePng(cand169, 32, 18))
  writeFileSync(join(photos, 'clay-noon.png'), encodePng(photo43, 40, 30))

  // Standalone `reference` subcommand -> [Render | Photo]
  const refSheet = join(dir, 'ref-sheet.png')
  const refRes = cli('reference', '--renders', renders, '--photos', photos, '--out', refSheet, '--json')
  assert.equal(refRes.status, 0, refRes.stderr)
  const refJson = JSON.parse(refRes.stdout)
  assert.equal(refJson.pairs.length, 1)
  assert.equal(refJson.pairs[0].name, 'clay-noon')
  assert.ok(refJson.pairs[0].deltaMeanLuma < 0)
  const decodedRef = decodePng(readFileSync(refSheet))
  // pad=8, gap=8, 2 panels of 32x18 -> width = 16 + 64 + 8 = 88, height = 16 + 18 = 34
  assert.equal(decodedRef.width, 88)
  assert.equal(decodedRef.height, 34)
  // Left panel pixel (8, 8) is render (120); right panel center pixel (8 + 32 + 8 + 16, 8 + 9) is photo (160)
  assert.equal(decodedRef.rgba[(8 * 88 + 8) * 4], 120)
  assert.equal(decodedRef.rgba[(17 * 88 + 64) * 4], 160)

  // `compare --reference` preserves `--contact-sheet` (native diff-crop triptych) AND writes `--reference-sheet` ([Base | Cand | Photo])!
  const diffSheet = join(dir, 'diff-sheet.png')
  const cmpRefSheet = join(dir, 'cmp-ref-sheet.png')
  const cmpRes = cli(
    'compare', '--base', renders, '--cand', cand, '--reference', photos,
    '--contact-sheet', diffSheet, '--reference-sheet', cmpRefSheet, '--json',
  )
  assert.equal(cmpRes.status, 0, cmpRes.stderr)
  const cmpJson = JSON.parse(cmpRes.stdout)
  assert.equal(cmpJson.pass, true)
  assert.ok(cmpJson.shots[0].reference)
  assert.equal(cmpJson.shots[0].reference.photoTone.width, 40)
  // Native diff-crop sheet keeps 3 * 32 = 96 width, 18 height (no letterbox pad)
  const decodedDiff = decodePng(readFileSync(diffSheet))
  assert.equal(decodedDiff.width, 96)
  assert.equal(decodedDiff.height, 18)
  // Reference sheet has 3 panels of 32x18 + pad=8, gap=8 -> width = 16 + 96 + 16 = 128, height = 34
  const decodedCmp = decodePng(readFileSync(cmpRefSheet))
  assert.equal(decodedCmp.width, 128)
  assert.equal(decodedCmp.height, 34)
  // --reference-sheet without --reference exits 2
  assert.equal(cli('compare', '--base', renders, '--cand', cand, '--reference-sheet', cmpRefSheet).status, 2)

  // Overwrite protection via symlink, hardlink, and <photos>/manifest.json MUST exit 2 without touching inputs!
  const manifestPath = join(photos, 'manifest.json')
  const manifestBody = JSON.stringify({ shots: { 'clay-noon': 'clay-noon.png' } })
  writeFileSync(manifestPath, manifestBody)
  const photoSym = join(dir, 'photo-symlink.png')
  const photoHard = join(dir, 'photo-hardlink.png')
  symlinkSync(join(photos, 'clay-noon.png'), photoSym)
  linkSync(join(photos, 'clay-noon.png'), photoHard)
  for (const target of [manifestPath, photoSym, photoHard]) {
    const res = cli('reference', '--renders', renders, '--photos', photos, '--out', target)
    assert.equal(res.status, 2, `expected exit 2 overwriting ${target}`)
    assert.match(res.stderr, /overwrite input/)
  }
  assert.equal(readFileSync(manifestPath, 'utf8'), manifestBody)

  // Invalid PNG file error includes the offending filename
  const corruptDir = join(dir, 'corrupt-photos')
  mkdirSync(corruptDir)
  writeFileSync(join(corruptDir, 'clay-noon.png'), Buffer.from('not-a-png'))
  const corruptRes = cli('reference', '--renders', renders, '--photos', corruptDir, '--out', refSheet)
  assert.equal(corruptRes.status, 2)
  assert.match(corruptRes.stderr, /clay-noon\.png/)
  assert.match(corruptRes.stderr, /Invalid PNG signature/)

  // Direct buildReferenceContactSheet helper sanity
  const helperPng = buildReferenceContactSheet([{
    name: 'pair',
    panels: [{ rgba: render169, width: 32, height: 18 }, { rgba: photo43, width: 40, height: 30 }],
  }], { panelWidth: 24, panelHeight: 16, gap: 4, pad: 2 })
  const helperDecoded = decodePng(helperPng)
  assert.equal(helperDecoded.width, 56)
  assert.equal(helperDecoded.height, 20)

  // Missing or empty photo directory fails with exit 2
  const emptyDir = join(dir, 'empty-photos')
  mkdirSync(emptyDir)
  assert.equal(cli('reference', '--renders', renders, '--photos', emptyDir, '--out', refSheet).status, 2)
  assert.equal(cli('reference', '--renders', renders, '--photos', join(dir, 'missing-photos'), '--out', refSheet).status, 2)
  // Non-PNG-only photo dir gives clear error and exits 2
  const jpgDir = join(dir, 'jpg-photos')
  mkdirSync(jpgDir)
  writeFileSync(join(jpgDir, 'clay-noon.jpg'), Buffer.from([0xff, 0xd8, 0xff]))
  const jpgRes = cli('reference', '--renders', renders, '--photos', jpgDir, '--out', refSheet)
  assert.equal(jpgRes.status, 2)
  assert.match(jpgRes.stderr, /non-PNG/i)
})
